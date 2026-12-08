export const JOINT_DEFINITIONS = [
  {
    id: 'base',
    label: 'Base',
    shortLabel: 'J1',
    motionType: 'Yaw Rotation',
    hardMin: 0,
    hardMax: 180,
    defaultMin: 15,
    defaultMax: 165,
    defaultAngle: 90,
    color: '#5b829c',
    description: 'Rotates the entire arm waist left/right around the vertical axis.',
  },
  {
    id: 'shoulder',
    label: 'Shoulder',
    shortLabel: 'J2',
    motionType: 'Pitch Lift',
    hardMin: 0,
    hardMax: 180,
    defaultMin: 30,
    defaultMax: 150,
    defaultAngle: 90,
    color: '#f59e0b',
    description: 'Tilts the primary lower arm boom forward and backward.',
  },
  {
    id: 'elbow',
    label: 'Elbow',
    shortLabel: 'J3',
    motionType: 'Pitch Bend',
    hardMin: 0,
    hardMax: 180,
    defaultMin: 25,
    defaultMax: 155,
    defaultAngle: 90,
    color: '#ef5d16',
    description: 'Pivots the forearm link relative to the shoulder boom.',
  },
  {
    id: 'wrist',
    label: 'Wrist',
    shortLabel: 'J4',
    motionType: 'Pitch Tilt',
    hardMin: 0,
    hardMax: 180,
    defaultMin: 20,
    defaultMax: 160,
    defaultAngle: 90,
    color: '#dc2626',
    description: 'Angles the end-effector wrist pitch up and down.',
  },
  {
    id: 'gripper',
    label: 'Gripper',
    shortLabel: 'J5',
    motionType: 'Jaw Open/Close',
    hardMin: 0,
    hardMax: 180,
    defaultMin: 20,
    defaultMax: 95,
    defaultAngle: 45,
    color: '#0284c7',
    description: 'Controls jaw aperture (low angle = closed, high angle = open).',
  },
];

export const JOINT_IDS = JOINT_DEFINITIONS.map((j) => j.id);

export const PRESET_POSES = {
  home: {
    name: 'Home',
    angles: { base: 90, shoulder: 90, elbow: 90, wrist: 90, gripper: 45 },
  },
  reach: {
    name: 'Pick Ready',
    angles: { base: 90, shoulder: 120, elbow: 135, wrist: 115, gripper: 85 },
  },
  inspect: {
    name: 'Inspect',
    angles: { base: 50, shoulder: 75, elbow: 120, wrist: 95, gripper: 30 },
  },
  park: {
    name: 'Park',
    angles: { base: 90, shoulder: 60, elbow: 150, wrist: 130, gripper: 25 },
  },
};

export const STORAGE_KEYS = {
  limits: 'esp32_arm_safe_limits_v1',
  address: 'esp32_arm_address_v1',
  protocol: 'esp32_arm_protocol_v1',
  controlMode: 'esp32_arm_control_mode_v1',
  joystickSpeed: 'esp32_arm_joystick_speed_v1',
};

export function getDefaultLimits() {
  const limits = {};
  for (const joint of JOINT_DEFINITIONS) {
    limits[joint.id] = { min: joint.defaultMin, max: joint.defaultMax };
  }
  return limits;
}

export function getDefaultAngles() {
  const angles = {};
  for (const joint of JOINT_DEFINITIONS) {
    angles[joint.id] = joint.defaultAngle;
  }
  return angles;
}

/**
 * Validates and normalizes a joint limits object against hardware hard bounds [0, 180].
 * Returns { valid: boolean, limits: object, errors: string[] }.
 */
export function validateLimits(candidate) {
  const defaults = getDefaultLimits();
  const normalized = {};
  const errors = [];

  for (const joint of JOINT_DEFINITIONS) {
    const raw = candidate?.[joint.id];
    const min = Number(raw?.min);
    const max = Number(raw?.max);

    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      errors.push(`${joint.label}: min and max must be valid numbers.`);
      normalized[joint.id] = { ...defaults[joint.id] };
      continue;
    }

    const intMin = Math.round(min);
    const intMax = Math.round(max);

    if (intMin < joint.hardMin || intMax > joint.hardMax) {
      errors.push(
        `${joint.label}: limits must stay within ${joint.hardMin}°–${joint.hardMax}°.`
      );
    }

    const boundedMin = Math.max(joint.hardMin, Math.min(joint.hardMax - 1, intMin));
    const boundedMax = Math.min(joint.hardMax, Math.max(joint.hardMin + 1, intMax));

    if (boundedMin >= boundedMax) {
      errors.push(`${joint.label}: min (${intMin}°) must be strictly less than max (${intMax}°).`);
      normalized[joint.id] = { ...defaults[joint.id] };
      continue;
    }

    normalized[joint.id] = { min: boundedMin, max: boundedMax };
  }

  return {
    valid: errors.length === 0,
    limits: normalized,
    errors,
  };
}

export function clampAngle(value, limit) {
  const num = Number(value);
  if (!Number.isFinite(num)) return limit.min;
  return Math.max(limit.min, Math.min(limit.max, Math.round(num)));
}

export function clampAnglesToLimits(angles, limits) {
  const clamped = {};
  for (const joint of JOINT_DEFINITIONS) {
    const limit = limits[joint.id] || { min: joint.defaultMin, max: joint.defaultMax };
    clamped[joint.id] = clampAngle(angles?.[joint.id] ?? joint.defaultAngle, limit);
  }
  return clamped;
}

export function loadStoredLimits(storage) {
  try {
    const raw = storage?.getItem(STORAGE_KEYS.limits);
    if (!raw) return getDefaultLimits();
    const parsed = JSON.parse(raw);
    const { limits } = validateLimits(parsed);
    return limits;
  } catch {
    return getDefaultLimits();
  }
}

export function saveStoredLimits(storage, limits) {
  try {
    storage?.setItem(STORAGE_KEYS.limits, JSON.stringify(limits));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

/**
 * Parses an ESP32 address (IP, mDNS hostname, or full ws:// / http:// URL)
 * into clean WebSocket and HTTP endpoints.
 */
export function parseEsp32Address(rawInput) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    return { valid: false, error: 'Enter an ESP32 IP address or hostname (e.g. 192.168.1.100).' };
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, error: 'ESP32 address cannot contain spaces.' };
  }

  let inputScheme = null;
  let working = trimmed;
  const schemeMatch = working.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    inputScheme = schemeMatch[1].toLowerCase();
    if (!['http', 'https', 'ws', 'wss'].includes(inputScheme)) {
      return { valid: false, error: `Unsupported protocol "${inputScheme}". Use IP, hostname, http://, or ws://.` };
    }
    working = working.slice(schemeMatch[0].length);
  }

  // Strip any trailing path
  working = working.split('/')[0];
  if (!working) {
    return { valid: false, error: 'Invalid ESP32 host address.' };
  }

  // Support host:port (not IPv6 brackets for typical ESP32 local IPv4/mDNS)
  const parts = working.split(':');
  if (parts.length > 2) {
    return { valid: false, error: 'Invalid host:port format.' };
  }

  const host = parts[0];
  if (!host || !/^[a-zA-Z0-9.-]+$/.test(host)) {
    return { valid: false, error: 'Invalid characters in ESP32 hostname or IP.' };
  }

  let explicitPort = null;
  if (parts.length === 2) {
    const p = Number(parts[1]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return { valid: false, error: 'Port must be an integer between 1 and 65535.' };
    }
    explicitPort = p;
  }

  const wsPort =
    inputScheme === 'ws' || inputScheme === 'wss'
      ? explicitPort ?? 81
      : 81;
  const httpPort =
    inputScheme === 'http' || inputScheme === 'https'
      ? explicitPort ?? 80
      : explicitPort && inputScheme == null && explicitPort !== 81
        ? explicitPort
        : 80;

  const wsProtocol = inputScheme === 'wss' ? 'wss' : 'ws';
  const httpProtocol = inputScheme === 'https' ? 'https' : 'http';

  const wsUrl = `${wsProtocol}://${host}:${wsPort}`;
  const httpBaseUrl = httpPort === 80 ? `${httpProtocol}://${host}` : `${httpProtocol}://${host}:${httpPort}`;

  return {
    valid: true,
    host,
    wsPort,
    httpPort,
    wsUrl,
    httpBaseUrl,
    displayAddress: explicitPort ? `${host}:${explicitPort}` : host,
  };
}
