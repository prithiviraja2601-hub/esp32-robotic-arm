import { JOINT_DEFINITIONS } from './armConfig.js';

export const JOYSTICK_SPEEDS = {
  slow: { label: 'Slow', degPerSec: 25 },
  normal: { label: 'Med', degPerSec: 55 },
  fast: { label: 'Fast', degPerSec: 100 },
};

const DEFAULT_DEADZONE = 0.12;
const RESPONSE_EXPONENT = 1.35;

/**
 * Normalizes a raw 2D stick input (each component in [-1, 1]) by clamping to
 * the unit circle and applying a radial deadzone with smooth rescaling.
 */
export function applyJoystickDeadzone(rawX, rawY, deadzone = DEFAULT_DEADZONE) {
  const x = Number.isFinite(rawX) ? rawX : 0;
  const y = Number.isFinite(rawY) ? rawY : 0;
  const dz = Math.max(0, Math.min(0.9, deadzone));

  const mag = Math.hypot(x, y);
  if (mag <= dz || mag === 0) {
    return { x: 0, y: 0, magnitude: 0 };
  }

  const clampedMag = Math.min(1, mag);
  const rescaledMag = (clampedMag - dz) / (1 - dz);
  const nx = x / mag;
  const ny = y / mag;

  return {
    x: nx * rescaledMag,
    y: ny * rescaledMag,
    magnitude: rescaledMag,
  };
}

/**
 * Applies a gentle exponential response curve to a 1D normalized axis [-1, 1]
 * for fine micro-control near center while keeping full speed at extremes.
 */
export function shapeAxisResponse(value, exponent = RESPONSE_EXPONENT) {
  const clamped = Math.max(-1, Math.min(1, Number.isFinite(value) ? value : 0));
  if (clamped === 0) return 0;
  return Math.sign(clamped) * Math.pow(Math.abs(clamped), exponent);
}

/**
 * Computes per-joint degree deltas for a single frame given normalized
 * joystick axes (each in [-1, 1], where +y is stick pushed UP).
 */
export function computeJoystickDeltas({
  leftStick = { x: 0, y: 0 },
  rightStick = { x: 0, y: 0 },
  gripperAxis = 0,
  speedDegPerSec = JOYSTICK_SPEEDS.normal.degPerSec,
  dtSec = 0,
}) {
  const dt = Math.max(0, Math.min(0.1, Number.isFinite(dtSec) ? dtSec : 0));
  const speed = Math.max(1, Number.isFinite(speedDegPerSec) ? speedDegPerSec : 55);

  const left = applyJoystickDeadzone(leftStick.x, leftStick.y);
  const right = applyJoystickDeadzone(rightStick.x, rightStick.y);
  const gripDeadzoned = Math.abs(gripperAxis) <= 0.1 ? 0 : (Math.abs(gripperAxis) - 0.1) / 0.9 * Math.sign(gripperAxis);

  return {
    base: shapeAxisResponse(left.x) * speed * dt,
    shoulder: shapeAxisResponse(left.y) * speed * dt,
    elbow: shapeAxisResponse(right.y) * speed * dt,
    wrist: shapeAxisResponse(right.x) * speed * dt,
    gripper: shapeAxisResponse(gripDeadzoned) * speed * dt,
  };
}

function getJointColor(jointId) {
  return JOINT_DEFINITIONS.find((j) => j.id === jointId)?.color || '#38bdf8';
}

/**
 * Creates an interactive dual-joystick + gripper rocker UI inside `container`.
 * Uses Pointer Events so mouse drag and multi-touch both work smoothly.
 */
export class DualJoystickController {
  constructor(
    container,
    {
      onDeltaStep = () => {},
      onIdleRelease = () => {},
      onSpeedChange = () => {},
      initialSpeed = 'normal',
    } = {}
  ) {
    this.container = container;
    this.onDeltaStep = onDeltaStep;
    this.onIdleRelease = onIdleRelease;
    this.onSpeedChange = onSpeedChange;

    this.speedKey = JOYSTICK_SPEEDS[initialSpeed] ? initialSpeed : 'normal';
    this.disabled = false;
    this.active = true;

    this.sticks = {
      left: { x: 0, y: 0, pointerId: null, padEl: null, knobEl: null },
      right: { x: 0, y: 0, pointerId: null, padEl: null, knobEl: null },
    };

    this.gripper = {
      axis: 0,
      pointerId: null,
      buttonDir: 0,
      trackEl: null,
      knobEl: null,
    };

    this.keyAxes = {
      leftX: 0,
      leftY: 0,
      rightX: 0,
      rightY: 0,
      gripper: 0,
    };
    this.pressedKeys = new Set();

    this.gamepadConnected = false;
    this.rafId = null;
    this.lastTime = performance.now();
    this.wasMovingLastFrame = false;

    this.readoutRefs = {};
    this.barRefs = {};

    this._render();
    this._bindGlobalEvents();
    this._startLoop();
  }

  _render() {
    this.container.innerHTML = `
      <div class="joystick-toolbar">
        <div class="speed-group" role="group" aria-label="Joystick speed">
          <span class="toolbar-label">Speed</span>
          ${Object.entries(JOYSTICK_SPEEDS)
            .map(
              ([key, cfg]) => `
            <button type="button" class="btn-chip ${key === this.speedKey ? 'active' : ''}" data-joy-speed="${key}">
              ${cfg.label}
            </button>`
            )
            .join('')}
        </div>
        <span class="gamepad-badge" id="gamepad-status-badge">Touch / Mouse Ready</span>
      </div>

      <div class="joysticks-grid">
        ${this._buildStickCard({
          stickId: 'left',
          title: 'Left Stick',
          xJoint: 'base',
          xLabel: 'Base',
          xShort: 'J1',
          yJoint: 'shoulder',
          yLabel: 'Shoulder',
          yShort: 'J2',
        })}
        ${this._buildStickCard({
          stickId: 'right',
          title: 'Right Stick',
          xJoint: 'wrist',
          xLabel: 'Wrist',
          xShort: 'J4',
          yJoint: 'elbow',
          yLabel: 'Elbow',
          yShort: 'J3',
        })}
      </div>

      <div class="gripper-stick-card">
        <div class="gripper-stick-header">
          <div class="joint-title-wrap">
            <span class="joint-badge" style="background:${getJointColor('gripper')}">J5</span>
            <span class="joint-name">Gripper Jaw</span>
            <span class="joint-motion">· Spring Rocker</span>
          </div>
          <div class="joint-readout">
            <span class="joint-bounds" id="joy-bounds-gripper">20°–95°</span>
            <span class="joint-value" id="joy-val-gripper">45°</span>
          </div>
        </div>

        <div class="gripper-rocker-row">
          <button type="button" class="btn-chip gripper-hold-btn" data-grip-hold="-1" aria-label="Hold to close gripper">
            ◀ Close
          </button>
          <div class="gripper-track" id="joy-gripper-track" role="slider" aria-label="Gripper spring joystick" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="0" tabindex="0">
            <div class="gripper-center-mark" aria-hidden="true"></div>
            <div class="gripper-knob" id="joy-gripper-knob" style="--stick-color:${getJointColor('gripper')}"></div>
          </div>
          <button type="button" class="btn-chip gripper-hold-btn" data-grip-hold="1" aria-label="Hold to open gripper">
            Open ▶
          </button>
        </div>

        <div class="axis-progress-track">
          <div class="axis-progress-fill" id="joy-bar-gripper" style="background:${getJointColor('gripper')}"></div>
        </div>
      </div>

      <p class="joystick-kbd-hint">
        Keys: <code>W/S</code> Shoulder · <code>A/D</code> Base · <code>↑/↓</code> Elbow · <code>←/→</code> Wrist · <code>Q/E</code> Gripper
      </p>
    `;

    this.gamepadBadgeEl = this.container.querySelector('#gamepad-status-badge');

    // Bind speed chips
    for (const btn of this.container.querySelectorAll('[data-joy-speed]')) {
      btn.addEventListener('click', () => {
        this.setSpeed(btn.dataset.joySpeed);
      });
    }

    // Bind dual stick pads
    for (const stickId of ['left', 'right']) {
      const padEl = this.container.querySelector(`#joy-pad-${stickId}`);
      const knobEl = this.container.querySelector(`#joy-knob-${stickId}`);
      this.sticks[stickId].padEl = padEl;
      this.sticks[stickId].knobEl = knobEl;
      this._bindStickPad(stickId, padEl);
    }

    // Bind gripper rocker track & hold buttons
    this.gripper.trackEl = this.container.querySelector('#joy-gripper-track');
    this.gripper.knobEl = this.container.querySelector('#joy-gripper-knob');
    this._bindGripperTrack(this.gripper.trackEl);

    for (const btn of this.container.querySelectorAll('[data-grip-hold]')) {
      const dir = Number(btn.dataset.gripHold);
      const startHold = (e) => {
        if (this.disabled) return;
        e.preventDefault();
        this.gripper.buttonDir = dir;
        btn.classList.add('active');
      };
      const endHold = () => {
        if (this.gripper.buttonDir === dir) {
          this.gripper.buttonDir = 0;
        }
        btn.classList.remove('active');
      };
      btn.addEventListener('pointerdown', startHold);
      btn.addEventListener('pointerup', endHold);
      btn.addEventListener('pointercancel', endHold);
      btn.addEventListener('pointerleave', endHold);
    }

    // Cache readout & progress bar refs
    for (const joint of JOINT_DEFINITIONS) {
      this.readoutRefs[joint.id] = {
        val: this.container.querySelector(`#joy-val-${joint.id}`),
        bounds: this.container.querySelector(`#joy-bounds-${joint.id}`),
        bar: this.container.querySelector(`#joy-bar-${joint.id}`),
      };
    }
  }

  _buildStickCard({ stickId, title, xJoint, xLabel, xShort, yJoint, yLabel, yShort }) {
    const xColor = getJointColor(xJoint);
    const yColor = getJointColor(yJoint);
    return `
      <div class="joystick-card">
        <div class="joystick-card-header">
          <span class="joystick-title">${title}</span>
          <div class="joystick-pills">
            <span class="joy-pill" style="border-color:${yColor}66">
              <i style="background:${yColor}"></i>${yShort} <strong id="joy-val-${yJoint}">90°</strong>
            </span>
            <span class="joy-pill" style="border-color:${xColor}66">
              <i style="background:${xColor}"></i>${xShort} <strong id="joy-val-${xJoint}">90°</strong>
            </span>
          </div>
        </div>

        <div class="joystick-pad-wrap">
          <div class="joystick-pad" id="joy-pad-${stickId}" role="application" aria-label="${title} (${yLabel} and ${xLabel})">
            <div class="joystick-ring-inner" aria-hidden="true"></div>
            <div class="joystick-crosshair-x" aria-hidden="true"></div>
            <div class="joystick-crosshair-y" aria-hidden="true"></div>
            <span class="axis-tag axis-top" style="color:${yColor}">${yLabel} +</span>
            <span class="axis-tag axis-bottom" style="color:${yColor}">${yLabel} −</span>
            <span class="axis-tag axis-left" style="color:${xColor}">− ${xLabel}</span>
            <span class="axis-tag axis-right" style="color:${xColor}">${xLabel} +</span>
            <div class="joystick-knob" id="joy-knob-${stickId}" style="--x-color:${xColor};--y-color:${yColor}">
              <span class="knob-core"></span>
            </div>
          </div>
        </div>

        <div class="stick-mini-bars">
          <div class="mini-bar-row">
            <span>${yLabel}</span>
            <div class="axis-progress-track">
              <div class="axis-progress-fill" id="joy-bar-${yJoint}" style="background:${yColor}"></div>
            </div>
            <span class="mini-bounds" id="joy-bounds-${yJoint}"></span>
          </div>
          <div class="mini-bar-row">
            <span>${xLabel}</span>
            <div class="axis-progress-track">
              <div class="axis-progress-fill" id="joy-bar-${xJoint}" style="background:${xColor}"></div>
            </div>
            <span class="mini-bounds" id="joy-bounds-${xJoint}"></span>
          </div>
        </div>
      </div>
    `;
  }

  _bindStickPad(stickId, padEl) {
    const stick = this.sticks[stickId];

    const updateFromPointer = (clientX, clientY) => {
      const rect = padEl.getBoundingClientRect();
      const radius = Math.max(1, rect.width / 2 - 22);
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;

      let dx = (clientX - cx) / radius;
      let dy = (cy - clientY) / radius; // Invert screen Y so UP is +1
      const mag = Math.hypot(dx, dy);
      if (mag > 1) {
        dx /= mag;
        dy /= mag;
      }

      stick.x = dx;
      stick.y = dy;
      this._positionStickKnob(stickId, dx, dy);
    };

    const releasePointer = (e) => {
      if (stick.pointerId !== e.pointerId) return;
      stick.pointerId = null;
      stick.x = 0;
      stick.y = 0;
      padEl.classList.remove('active');
      this._positionStickKnob(stickId, 0, 0);
      this.onIdleRelease();
    };

    padEl.addEventListener('pointerdown', (e) => {
      if (this.disabled) return;
      if (stick.pointerId !== null) return;
      e.preventDefault();
      stick.pointerId = e.pointerId;
      padEl.setPointerCapture(e.pointerId);
      padEl.classList.add('active');
      updateFromPointer(e.clientX, e.clientY);
    });

    padEl.addEventListener('pointermove', (e) => {
      if (stick.pointerId !== e.pointerId || this.disabled) return;
      updateFromPointer(e.clientX, e.clientY);
    });

    padEl.addEventListener('pointerup', releasePointer);
    padEl.addEventListener('pointercancel', releasePointer);
  }

  _bindGripperTrack(trackEl) {
    const updateFromPointer = (clientX) => {
      const rect = trackEl.getBoundingClientRect();
      const halfSpan = Math.max(1, rect.width / 2 - 18);
      const cx = rect.left + rect.width / 2;
      const norm = Math.max(-1, Math.min(1, (clientX - cx) / halfSpan));
      this.gripper.axis = norm;
      this._positionGripperKnob(norm);
    };

    const releasePointer = (e) => {
      if (this.gripper.pointerId !== e.pointerId) return;
      this.gripper.pointerId = null;
      this.gripper.axis = 0;
      trackEl.classList.remove('active');
      this._positionGripperKnob(0);
      this.onIdleRelease();
    };

    trackEl.addEventListener('pointerdown', (e) => {
      if (this.disabled) return;
      if (this.gripper.pointerId !== null) return;
      e.preventDefault();
      this.gripper.pointerId = e.pointerId;
      trackEl.setPointerCapture(e.pointerId);
      trackEl.classList.add('active');
      updateFromPointer(e.clientX);
    });

    trackEl.addEventListener('pointermove', (e) => {
      if (this.gripper.pointerId !== e.pointerId || this.disabled) return;
      updateFromPointer(e.clientX);
    });

    trackEl.addEventListener('pointerup', releasePointer);
    trackEl.addEventListener('pointercancel', releasePointer);
  }

  _positionStickKnob(stickId, x, y) {
    const stick = this.sticks[stickId];
    if (!stick.padEl || !stick.knobEl) return;
    const radius = Math.max(1, stick.padEl.clientWidth / 2 - 22);
    const px = x * radius;
    const py = -y * radius;
    stick.knobEl.style.transform = `translate(calc(-50% + ${px.toFixed(1)}px), calc(-50% + ${py.toFixed(1)}px))`;
  }

  _positionGripperKnob(norm) {
    if (!this.gripper.trackEl || !this.gripper.knobEl) return;
    const halfSpan = Math.max(1, this.gripper.trackEl.clientWidth / 2 - 18);
    const px = norm * halfSpan;
    this.gripper.knobEl.style.transform = `translate(calc(-50% + ${px.toFixed(1)}px), -50%)`;
    this.gripper.trackEl.setAttribute('aria-valuenow', String(Math.round(norm * 100)));
  }

  _bindGlobalEvents() {
    const isTypingTarget = (target) => {
      if (!target) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };

    this._onKeyDown = (e) => {
      if (!this.active || this.disabled || isTypingTarget(e.target)) return;
      const code = e.code;
      const tracked = ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyQ', 'KeyE'];
      if (!tracked.includes(code)) return;
      e.preventDefault();
      this.pressedKeys.add(code);
      this._recomputeKeyAxes();
    };

    this._onKeyUp = (e) => {
      if (this.pressedKeys.delete(e.code)) {
        this._recomputeKeyAxes();
        if (this.pressedKeys.size === 0) {
          this.onIdleRelease();
        }
      }
    };

    this._onBlur = () => {
      this.resetInput();
    };

    this._onGamepadConnected = () => this._updateGamepadBadge();
    this._onGamepadDisconnected = () => this._updateGamepadBadge();

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    window.addEventListener('gamepadconnected', this._onGamepadConnected);
    window.addEventListener('gamepaddisconnected', this._onGamepadDisconnected);
  }

  _recomputeKeyAxes() {
    const has = (c) => this.pressedKeys.has(c);
    this.keyAxes.leftX = (has('KeyD') ? 1 : 0) - (has('KeyA') ? 1 : 0);
    this.keyAxes.leftY = (has('KeyW') ? 1 : 0) - (has('KeyS') ? 1 : 0);
    this.keyAxes.rightX = (has('ArrowRight') ? 1 : 0) - (has('ArrowLeft') ? 1 : 0);
    this.keyAxes.rightY = (has('ArrowUp') ? 1 : 0) - (has('ArrowDown') ? 1 : 0);
    this.keyAxes.gripper = (has('KeyE') ? 1 : 0) - (has('KeyQ') ? 1 : 0);
  }

  _readGamepad() {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
      return null;
    }
    const pads = navigator.getGamepads();
    if (!pads) return null;
    for (const pad of pads) {
      if (pad && pad.connected) {
        if (!this.gamepadConnected) {
          this.gamepadConnected = true;
          this._updateGamepadBadge(pad.id);
        }
        const lx = pad.axes?.[0] ?? 0;
        const ly = -(pad.axes?.[1] ?? 0);
        const rx = pad.axes?.[2] ?? 0;
        const ry = -(pad.axes?.[3] ?? 0);
        // Triggers or bumpers for gripper (L2/L1 close, R2/R1 open)
        const closeVal = Math.max(pad.buttons?.[6]?.value ?? 0, pad.buttons?.[4]?.pressed ? 1 : 0);
        const openVal = Math.max(pad.buttons?.[7]?.value ?? 0, pad.buttons?.[5]?.pressed ? 1 : 0);
        return {
          lx,
          ly,
          rx,
          ry,
          gripper: openVal - closeVal,
        };
      }
    }
    if (this.gamepadConnected) {
      this.gamepadConnected = false;
      this._updateGamepadBadge();
    }
    return null;
  }

  _updateGamepadBadge(padName = '') {
    if (!this.gamepadBadgeEl) return;
    if (this.gamepadConnected) {
      const shortName = padName ? padName.slice(0, 22) : 'Controller';
      this.gamepadBadgeEl.textContent = `Gamepad: ${shortName}`;
      this.gamepadBadgeEl.classList.add('connected');
    } else {
      this.gamepadBadgeEl.textContent = 'Touch / Mouse Ready';
      this.gamepadBadgeEl.classList.remove('connected');
    }
  }

  _startLoop() {
    const tick = (now) => {
      this.rafId = requestAnimationFrame(tick);
      const dtSec = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
      this.lastTime = now;

      if (this.disabled || !this.active) {
        return;
      }

      const gp = this._readGamepad();

      const combinedLeft = {
        x: Math.max(-1, Math.min(1, this.sticks.left.x + this.keyAxes.leftX + (gp?.lx ?? 0))),
        y: Math.max(-1, Math.min(1, this.sticks.left.y + this.keyAxes.leftY + (gp?.ly ?? 0))),
      };
      const combinedRight = {
        x: Math.max(-1, Math.min(1, this.sticks.right.x + this.keyAxes.rightX + (gp?.rx ?? 0))),
        y: Math.max(-1, Math.min(1, this.sticks.right.y + this.keyAxes.rightY + (gp?.ry ?? 0))),
      };
      const combinedGripper = Math.max(
        -1,
        Math.min(1, this.gripper.axis + this.gripper.buttonDir + this.keyAxes.gripper + (gp?.gripper ?? 0))
      );

      // Reflect keyboard/gamepad motion on visual knobs when pointer is not dragging
      if (this.sticks.left.pointerId === null) {
        this._positionStickKnob('left', combinedLeft.x, combinedLeft.y);
      }
      if (this.sticks.right.pointerId === null) {
        this._positionStickKnob('right', combinedRight.x, combinedRight.y);
      }
      if (this.gripper.pointerId === null) {
        this._positionGripperKnob(combinedGripper);
      }

      const speedDegPerSec = JOYSTICK_SPEEDS[this.speedKey]?.degPerSec ?? 55;
      const deltas = computeJoystickDeltas({
        leftStick: combinedLeft,
        rightStick: combinedRight,
        gripperAxis: combinedGripper,
        speedDegPerSec,
        dtSec,
      });

      const isMoving = Object.values(deltas).some((d) => Math.abs(d) > 1e-5);
      if (isMoving) {
        this.wasMovingLastFrame = true;
        this.onDeltaStep(deltas);
      } else if (this.wasMovingLastFrame) {
        this.wasMovingLastFrame = false;
        this.onIdleRelease();
      }
    };

    this.rafId = requestAnimationFrame(tick);
  }

  setSpeed(speedKey) {
    if (!JOYSTICK_SPEEDS[speedKey]) return;
    this.speedKey = speedKey;
    for (const btn of this.container.querySelectorAll('[data-joy-speed]')) {
      btn.classList.toggle('active', btn.dataset.joySpeed === speedKey);
    }
    this.onSpeedChange(speedKey);
  }

  setActive(active) {
    this.active = Boolean(active);
    if (!this.active) {
      this.resetInput();
    }
  }

  setDisabled(disabled) {
    this.disabled = Boolean(disabled);
    this.container.classList.toggle('joysticks-disabled', this.disabled);
    for (const btn of this.container.querySelectorAll('button')) {
      btn.disabled = this.disabled;
    }
    if (this.disabled) {
      this.resetInput();
    }
  }

  resetInput() {
    this.sticks.left.x = 0;
    this.sticks.left.y = 0;
    this.sticks.left.pointerId = null;
    this.sticks.left.padEl?.classList.remove('active');
    this._positionStickKnob('left', 0, 0);

    this.sticks.right.x = 0;
    this.sticks.right.y = 0;
    this.sticks.right.pointerId = null;
    this.sticks.right.padEl?.classList.remove('active');
    this._positionStickKnob('right', 0, 0);

    this.gripper.axis = 0;
    this.gripper.buttonDir = 0;
    this.gripper.pointerId = null;
    this.gripper.trackEl?.classList.remove('active');
    this._positionGripperKnob(0);

    this.pressedKeys.clear();
    this._recomputeKeyAxes();
    this.wasMovingLastFrame = false;
  }

  syncAngles(angles, limits) {
    for (const joint of JOINT_DEFINITIONS) {
      const refs = this.readoutRefs[joint.id];
      const angle = angles[joint.id];
      const limit = limits[joint.id];
      if (!refs || !limit) continue;

      if (refs.val) {
        refs.val.textContent = `${angle}°`;
      }
      if (refs.bounds) {
        refs.bounds.textContent = `${limit.min}°–${limit.max}°`;
      }
      if (refs.bar) {
        const span = Math.max(1, limit.max - limit.min);
        const pct = Math.max(0, Math.min(100, ((angle - limit.min) / span) * 100));
        refs.bar.style.width = `${pct.toFixed(1)}%`;
      }
    }
  }

  dispose() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('gamepadconnected', this._onGamepadConnected);
    window.removeEventListener('gamepaddisconnected', this._onGamepadDisconnected);
  }
}
