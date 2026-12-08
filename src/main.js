import {
  JOINT_DEFINITIONS,
  PRESET_POSES,
  STORAGE_KEYS,
  clampAngle,
  clampAnglesToLimits,
  getDefaultAngles,
  getDefaultLimits,
  loadStoredLimits,
  saveStoredLimits,
  validateLimits,
} from './armConfig.js';
import { RoboticArmVisualizer } from './armVisualizer.js';
import { CONNECTION_STATES, Esp32ArmClient } from './esp32Client.js';
import { DualJoystickController } from './joystickController.js';

const MAX_LOG_ENTRIES = 40;

const savedControlMode = window.localStorage?.getItem(STORAGE_KEYS.controlMode);
const savedJoystickSpeed = window.localStorage?.getItem(STORAGE_KEYS.joystickSpeed);

const state = {
  limits: loadStoredLimits(window.localStorage),
  angles: getDefaultAngles(),
  stopped: false,
  connectionState: CONNECTION_STATES.DISCONNECTED,
  protocol: window.localStorage?.getItem(STORAGE_KEYS.protocol) || 'ws',
  controlMode: savedControlMode === 'sliders' ? 'sliders' : 'joysticks',
};
state.angles = clampAnglesToLimits(state.angles, state.limits);
const floatAngles = { ...state.angles };
let hasPendingJoystickSend = false;

// DOM elements
const els = {
  connectionForm: document.getElementById('connection-form'),
  addressInput: document.getElementById('esp32-address'),
  protocolSelect: document.getElementById('protocol-select'),
  connectBtn: document.getElementById('connect-btn'),
  disconnectBtn: document.getElementById('disconnect-btn'),
  statusPill: document.getElementById('connection-status-pill'),
  statusText: document.getElementById('connection-status-text'),
  modeBadge: document.getElementById('mode-badge'),
  fkReadout: document.getElementById('fk-readout'),
  hudAngleStrip: document.getElementById('hud-angle-strip'),
  estopBtn: document.getElementById('estop-btn'),
  estopBtnLabel: document.getElementById('estop-btn-label'),
  estopBanner: document.getElementById('estop-banner'),
  resumeBtn: document.getElementById('resume-btn'),
  canvasContainer: document.getElementById('arm-canvas-container'),
  joysticksContainer: document.getElementById('joysticks-container'),
  slidersContainer: document.getElementById('sliders-container'),
  modeSwitchBtns: document.querySelectorAll('[data-control-mode]'),
  limitsGrid: document.getElementById('limits-grid'),
  limitsError: document.getElementById('limits-error'),
  applyLimitsBtn: document.getElementById('apply-limits-btn'),
  resetLimitsBtn: document.getElementById('reset-limits-btn'),
  lastFeedbackLine: document.getElementById('last-feedback-line'),
  feedbackLog: document.getElementById('feedback-log'),
  clearLogBtn: document.getElementById('clear-log-btn'),
  openGuideBtn: document.getElementById('open-guide-btn'),
  closeGuideBtn: document.getElementById('close-guide-btn'),
  guideModal: document.getElementById('guide-modal'),
};

// Restore saved address and protocol
const savedAddress = window.localStorage?.getItem(STORAGE_KEYS.address);
if (savedAddress) {
  els.addressInput.value = savedAddress;
}
els.protocolSelect.value = state.protocol;

const sliderRefs = {};
const limitInputRefs = {};

function formatTime(date) {
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function appendFeedback({ timestamp = new Date(), level = 'info', message }) {
  els.lastFeedbackLine.textContent = message;
  els.lastFeedbackLine.style.color =
    level === 'error'
      ? '#b91c1c'
      : level === 'warn'
        ? '#b45309'
        : level === 'success'
          ? '#047857'
          : 'var(--text-muted)';

  const li = document.createElement('li');
  li.className = 'feedback-item';
  li.dataset.level = level;

  const timeSpan = document.createElement('span');
  timeSpan.className = 'feedback-time';
  timeSpan.textContent = formatTime(timestamp);

  const msgSpan = document.createElement('span');
  msgSpan.textContent = message;

  li.append(timeSpan, msgSpan);
  els.feedbackLog.prepend(li);

  while (els.feedbackLog.children.length > MAX_LOG_ENTRIES) {
    els.feedbackLog.lastElementChild?.remove();
  }
}

const visualizer = new RoboticArmVisualizer(els.canvasContainer, {
  onPoseUpdate: ({ tip }) => {
    els.fkReadout.textContent = `Tip: X ${tip.x.toFixed(1)} · Y ${tip.y.toFixed(1)} · Z ${tip.z.toFixed(1)} cm`;
  },
});

const client = new Esp32ArmClient({
  onStatusChange: ({ state: connState, protocol, address }) => {
    state.connectionState = connState;
    updateConnectionUI(connState, protocol, address);
  },
  onFeedback: (entry) => appendFeedback(entry),
  onTelemetry: (data) => {
    if (typeof data.stopped === 'boolean' && data.stopped !== state.stopped) {
      setStoppedState(data.stopped, { notifyDevice: false });
    }
  },
});

function updateConnectionUI(connState, protocol, address) {
  els.statusPill.dataset.state = connState;

  const isConnecting = connState === CONNECTION_STATES.CONNECTING;
  const isConnected = connState === CONNECTION_STATES.CONNECTED;

  els.connectBtn.disabled = isConnecting || isConnected;
  els.disconnectBtn.disabled = !isConnected && !isConnecting;
  els.addressInput.disabled = isConnecting || isConnected;
  els.protocolSelect.disabled = isConnecting || isConnected;

  if (isConnected) {
    const label = protocol === 'http' ? 'HTTP' : 'WebSocket';
    els.statusText.textContent = `Connected (${label}: ${address})`;
  } else if (isConnecting) {
    els.statusText.textContent = `Connecting to ${address || 'ESP32'}...`;
  } else if (connState === CONNECTION_STATES.ERROR) {
    els.statusText.textContent = 'Connection Failed (Demo Mode)';
  } else {
    els.statusText.textContent = 'Demo Mode (Disconnected)';
  }

  updateModeBadge();
}

function updateModeBadge() {
  if (state.stopped) {
    els.modeBadge.textContent = 'E-STOP LOCKED';
    els.modeBadge.className = 'mode-badge mode-stopped';
    return;
  }
  if (state.connectionState === CONNECTION_STATES.CONNECTED) {
    els.modeBadge.textContent = 'LIVE ESP32';
    els.modeBadge.className = 'mode-badge mode-live';
  } else {
    els.modeBadge.textContent = 'DEMO MODE';
    els.modeBadge.className = 'mode-badge mode-demo';
  }
}

function renderSliders() {
  els.slidersContainer.innerHTML = '';

  for (const joint of JOINT_DEFINITIONS) {
    const limit = state.limits[joint.id];
    const angle = state.angles[joint.id];

    const card = document.createElement('div');
    card.className = 'joint-card';
    card.style.setProperty('--joint-color', joint.color);

    card.innerHTML = `
      <div class="joint-top">
        <div class="joint-title-wrap">
          <span class="joint-badge" style="background:${joint.color}">${joint.shortLabel}</span>
          <div>
            <span class="joint-name">${joint.label}</span>
            <span class="joint-motion">· ${joint.motionType}</span>
          </div>
        </div>
        <div class="joint-readout">
          <span class="joint-bounds" id="bounds-${joint.id}">${limit.min}°–${limit.max}°</span>
          <output class="joint-value" id="val-${joint.id}" for="slider-${joint.id}">${angle}°</output>
        </div>
      </div>
      <div class="slider-row">
        <button type="button" class="nudge-btn" data-nudge="${joint.id}" data-delta="-1" aria-label="Decrease ${joint.label} by 1 degree">−</button>
        <input
          id="slider-${joint.id}"
          class="joint-slider"
          type="range"
          min="${limit.min}"
          max="${limit.max}"
          step="1"
          value="${angle}"
          aria-label="${joint.label} angle"
        />
        <button type="button" class="nudge-btn" data-nudge="${joint.id}" data-delta="1" aria-label="Increase ${joint.label} by 1 degree">+</button>
      </div>
    `;

    els.slidersContainer.appendChild(card);

    const slider = card.querySelector(`#slider-${joint.id}`);
    const valueEl = card.querySelector(`#val-${joint.id}`);
    const boundsEl = card.querySelector(`#bounds-${joint.id}`);
    const nudgeBtns = card.querySelectorAll('.nudge-btn');

    sliderRefs[joint.id] = { slider, valueEl, boundsEl, nudgeBtns };

    slider.addEventListener('input', () => {
      updateSingleJoint(joint.id, Number(slider.value), { immediateSend: false });
    });

    slider.addEventListener('change', () => {
      // Guarantee final settled angle is transmitted immediately on release
      updateSingleJoint(joint.id, Number(slider.value), { immediateSend: true });
    });

    for (const btn of nudgeBtns) {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.delta);
        updateSingleJoint(joint.id, state.angles[joint.id] + delta, { immediateSend: true });
      });
    }
  }

  renderHudStrip();
}

function renderHudStrip() {
  els.hudAngleStrip.innerHTML = '';
  for (const joint of JOINT_DEFINITIONS) {
    const chip = document.createElement('span');
    chip.className = 'hud-chip';
    chip.id = `hud-${joint.id}`;
    chip.style.borderColor = `${joint.color}55`;
    chip.textContent = `${joint.shortLabel} ${state.angles[joint.id]}°`;
    els.hudAngleStrip.appendChild(chip);
  }
}

function syncAngleDisplays() {
  for (const joint of JOINT_DEFINITIONS) {
    const id = joint.id;
    const angle = state.angles[id];
    const limit = state.limits[id];
    const refs = sliderRefs[id];
    if (refs) {
      refs.slider.min = String(limit.min);
      refs.slider.max = String(limit.max);
      refs.slider.value = String(angle);
      refs.valueEl.textContent = `${angle}°`;
      refs.boundsEl.textContent = `${limit.min}°–${limit.max}°`;
    }
    const hudChip = document.getElementById(`hud-${id}`);
    if (hudChip) {
      hudChip.textContent = `${joint.shortLabel} ${angle}°`;
    }
  }
  joystickController?.syncAngles(state.angles, state.limits);
}

function syncFloatAngles() {
  for (const joint of JOINT_DEFINITIONS) {
    floatAngles[joint.id] = state.angles[joint.id];
  }
}

function updateSingleJoint(jointId, rawValue, { immediateSend = false } = {}) {
  if (state.stopped) {
    syncAngleDisplays();
    return;
  }
  const limit = state.limits[jointId];
  const nextAngle = clampAngle(rawValue, limit);
  state.angles[jointId] = nextAngle;
  floatAngles[jointId] = nextAngle;
  syncAngleDisplays();
  visualizer.setTargetAngles(state.angles);
  client.sendJoints(state.angles, state.limits, { immediate: immediateSend });
}

function applyJoystickDeltas(deltas) {
  if (state.stopped) return;

  let changed = false;
  for (const joint of JOINT_DEFINITIONS) {
    const id = joint.id;
    const delta = deltas[id] || 0;
    if (delta === 0) continue;

    const limit = state.limits[id];
    const nextFloat = Math.max(limit.min, Math.min(limit.max, floatAngles[id] + delta));
    floatAngles[id] = nextFloat;

    const nextInt = clampAngle(nextFloat, limit);
    if (nextInt !== state.angles[id]) {
      state.angles[id] = nextInt;
      changed = true;
    }
  }

  if (changed) {
    hasPendingJoystickSend = true;
    syncAngleDisplays();
    visualizer.setTargetAngles(state.angles);
    client.sendJoints(state.angles, state.limits, { immediate: false });
  }
}

function applyPose(poseAngles) {
  if (state.stopped) {
    appendFeedback({ level: 'warn', message: 'Cannot apply pose while E-STOP is active.' });
    return;
  }
  state.angles = clampAnglesToLimits(poseAngles, state.limits);
  syncFloatAngles();
  syncAngleDisplays();
  visualizer.setTargetAngles(state.angles);
  client.sendJoints(state.angles, state.limits, { immediate: true });
}

function renderLimitsEditor() {
  els.limitsGrid.innerHTML = '';

  for (const joint of JOINT_DEFINITIONS) {
    const limit = state.limits[joint.id];
    const row = document.createElement('div');
    row.className = 'limit-row';
    row.innerHTML = `
      <strong>${joint.label}</strong>
      <label class="limit-field">
        <span>Min</span>
        <input id="limit-min-${joint.id}" type="number" min="0" max="179" step="1" value="${limit.min}" />
      </label>
      <label class="limit-field">
        <span>Max</span>
        <input id="limit-max-${joint.id}" type="number" min="1" max="180" step="1" value="${limit.max}" />
      </label>
    `;
    els.limitsGrid.appendChild(row);
    limitInputRefs[joint.id] = {
      minInput: row.querySelector(`#limit-min-${joint.id}`),
      maxInput: row.querySelector(`#limit-max-${joint.id}`),
    };
  }
}

function syncLimitInputs() {
  for (const joint of JOINT_DEFINITIONS) {
    const refs = limitInputRefs[joint.id];
    const limit = state.limits[joint.id];
    if (refs && limit) {
      refs.minInput.value = String(limit.min);
      refs.maxInput.value = String(limit.max);
    }
  }
}

function setStoppedState(stopped, { notifyDevice = true } = {}) {
  state.stopped = Boolean(stopped);
  visualizer.setStopped(state.stopped);

  els.estopBtn.setAttribute('aria-pressed', String(state.stopped));
  els.estopBtnLabel.textContent = state.stopped ? 'STOPPED' : 'STOP';
  els.estopBanner.classList.toggle('hidden', !state.stopped);

  for (const joint of JOINT_DEFINITIONS) {
    const refs = sliderRefs[joint.id];
    if (refs) {
      refs.slider.disabled = state.stopped;
      for (const btn of refs.nudgeBtns) {
        btn.disabled = state.stopped;
      }
    }
  }

  for (const btn of document.querySelectorAll('[data-pose]')) {
    btn.disabled = state.stopped;
  }

  joystickController.setDisabled(state.stopped);
  updateModeBadge();

  if (state.stopped) {
    appendFeedback({
      level: 'warn',
      message: 'Emergency STOP activated — arm motion halted and joint controls locked.',
    });
    if (notifyDevice) {
      client.sendStop();
    }
  } else {
    appendFeedback({
      level: 'info',
      message: 'Emergency STOP cleared — joint controls resumed.',
    });
    if (notifyDevice) {
      client.sendResume();
    }
  }
}

// Connection Form Handlers
els.connectionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const address = els.addressInput.value.trim();
  const protocol = els.protocolSelect.value;

  window.localStorage?.setItem(STORAGE_KEYS.address, address);
  window.localStorage?.setItem(STORAGE_KEYS.protocol, protocol);

  const ok = await client.connect(address, protocol);
  if (ok) {
    // Sync safe limits on connect, then hold current position unless stopped
    await client.sendLimits(state.limits);
    if (state.stopped) {
      await client.sendStop();
    } else {
      client.sendJoints(state.angles, state.limits, { immediate: true });
    }
  }
});

els.disconnectBtn.addEventListener('click', () => {
  client.disconnect();
});

// E-STOP and Resume Handlers
els.estopBtn.addEventListener('click', () => {
  if (!state.stopped) {
    setStoppedState(true, { notifyDevice: true });
  } else {
    // Clicking STOP again re-transmits hardware stop for safety
    client.sendStop();
  }
});

els.resumeBtn.addEventListener('click', () => {
  setStoppedState(false, { notifyDevice: true });
});

// Camera Preset Buttons
for (const btn of document.querySelectorAll('[data-cam]')) {
  btn.addEventListener('click', () => {
    for (const other of document.querySelectorAll('[data-cam]')) {
      other.classList.toggle('active', other === btn);
    }
    visualizer.setCameraPreset(btn.dataset.cam);
  });
}

// Pose Preset Buttons
for (const btn of document.querySelectorAll('[data-pose]')) {
  btn.addEventListener('click', () => {
    const pose = PRESET_POSES[btn.dataset.pose];
    if (!pose) return;
    applyPose(pose.angles);
    appendFeedback({ level: 'info', message: `Applied "${pose.name}" preset pose.` });
  });
}

// Safe Movement Limits Handlers
els.applyLimitsBtn.addEventListener('click', () => {
  const candidate = {};
  for (const joint of JOINT_DEFINITIONS) {
    const refs = limitInputRefs[joint.id];
    candidate[joint.id] = {
      min: Number(refs.minInput.value),
      max: Number(refs.maxInput.value),
    };
  }

  const result = validateLimits(candidate);
  if (!result.valid) {
    els.limitsError.textContent = result.errors.join(' ');
    els.limitsError.classList.remove('hidden');
    return;
  }

  els.limitsError.classList.add('hidden');
  state.limits = result.limits;
  saveStoredLimits(window.localStorage, state.limits);

  const clampedAngles = clampAnglesToLimits(state.angles, state.limits);
  const anglesChanged = JSON.stringify(clampedAngles) !== JSON.stringify(state.angles);
  state.angles = clampedAngles;
  syncFloatAngles();

  syncAngleDisplays();
  syncLimitInputs();
  visualizer.setTargetAngles(state.angles);

  appendFeedback({ level: 'success', message: 'Updated safe joint movement limits.' });
  if (client.isConnected) {
    client.sendLimits(state.limits);
    if (anglesChanged && !state.stopped) {
      client.sendJoints(state.angles, state.limits, { immediate: true });
    }
  }
});

els.resetLimitsBtn.addEventListener('click', () => {
  els.limitsError.classList.add('hidden');
  state.limits = getDefaultLimits();
  saveStoredLimits(window.localStorage, state.limits);
  state.angles = clampAnglesToLimits(state.angles, state.limits);
  syncFloatAngles();
  syncAngleDisplays();
  syncLimitInputs();
  visualizer.setTargetAngles(state.angles);
  appendFeedback({ level: 'info', message: 'Reset safe movement limits to defaults.' });
  if (client.isConnected) {
    client.sendLimits(state.limits);
  }
});

// Log Clear
els.clearLogBtn.addEventListener('click', () => {
  els.feedbackLog.innerHTML = '';
  els.lastFeedbackLine.textContent = 'Command log cleared.';
  els.lastFeedbackLine.style.color = 'var(--text-muted)';
});

// Guide Modal
function setGuideOpen(open) {
  els.guideModal.classList.toggle('hidden', !open);
  joystickController.setActive(!open && state.controlMode === 'joysticks');
}

function setControlMode(mode) {
  state.controlMode = mode === 'sliders' ? 'sliders' : 'joysticks';
  window.localStorage?.setItem(STORAGE_KEYS.controlMode, state.controlMode);

  const isJoysticks = state.controlMode === 'joysticks';
  els.joysticksContainer.classList.toggle('hidden', !isJoysticks);
  els.slidersContainer.classList.toggle('hidden', isJoysticks);

  for (const btn of els.modeSwitchBtns) {
    const active = btn.dataset.controlMode === state.controlMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  joystickController.setActive(isJoysticks && els.guideModal.classList.contains('hidden'));
}

for (const btn of els.modeSwitchBtns) {
  btn.addEventListener('click', () => {
    setControlMode(btn.dataset.controlMode);
  });
}

const joystickController = new DualJoystickController(els.joysticksContainer, {
  initialSpeed: savedJoystickSpeed || 'normal',
  onDeltaStep: (deltas) => applyJoystickDeltas(deltas),
  onIdleRelease: () => {
    if (hasPendingJoystickSend && !state.stopped) {
      hasPendingJoystickSend = false;
      client.sendJoints(state.angles, state.limits, { immediate: true });
    }
  },
  onSpeedChange: (speedKey) => {
    window.localStorage?.setItem(STORAGE_KEYS.joystickSpeed, speedKey);
  },
});

els.openGuideBtn.addEventListener('click', () => setGuideOpen(true));
els.closeGuideBtn.addEventListener('click', () => setGuideOpen(false));
els.guideModal.addEventListener('click', (e) => {
  if (e.target === els.guideModal) setGuideOpen(false);
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.guideModal.classList.contains('hidden')) {
    setGuideOpen(false);
  }
});

// Initialize UI
renderSliders();
renderLimitsEditor();
syncAngleDisplays();
setControlMode(state.controlMode);
visualizer.setTargetAngles(state.angles);
updateConnectionUI(CONNECTION_STATES.DISCONNECTED, state.protocol, '');
appendFeedback({
  level: 'info',
  message: 'Initialized in Demo Mode. Use joysticks, sliders, or connect to your ESP32 over Wi-Fi.',
});
