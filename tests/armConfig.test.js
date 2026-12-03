import { describe, expect, it } from 'vitest';
import {
  JOINT_DEFINITIONS,
  clampAngle,
  clampAnglesToLimits,
  getDefaultAngles,
  getDefaultLimits,
  parseEsp32Address,
  validateLimits,
} from '../src/armConfig.js';

describe('armConfig', () => {
  it('defines all 5 expected joints with safe default limits inside 0-180', () => {
    const ids = JOINT_DEFINITIONS.map((j) => j.id);
    expect(ids).toEqual(['base', 'shoulder', 'elbow', 'wrist', 'gripper']);

    const limits = getDefaultLimits();
    const angles = getDefaultAngles();
    for (const joint of JOINT_DEFINITIONS) {
      expect(limits[joint.id].min).toBeGreaterThan(0);
      expect(limits[joint.id].max).toBeLessThan(180);
      expect(limits[joint.id].min).toBeLessThan(limits[joint.id].max);
      expect(angles[joint.id]).toBeGreaterThanOrEqual(limits[joint.id].min);
      expect(angles[joint.id]).toBeLessThanOrEqual(limits[joint.id].max);
    }
  });

  it('validates custom safe limits and rejects inverted or non-numeric bounds', () => {
    const defaults = getDefaultLimits();
    const validRes = validateLimits({
      ...defaults,
      gripper: { min: 15, max: 110 },
    });
    expect(validRes.valid).toBe(true);
    expect(validRes.limits.gripper).toEqual({ min: 15, max: 110 });

    const invertedRes = validateLimits({
      ...defaults,
      shoulder: { min: 120, max: 80 },
    });
    expect(invertedRes.valid).toBe(false);
    expect(invertedRes.errors.length).toBeGreaterThan(0);

    const outOfRangeRes = validateLimits({
      ...defaults,
      base: { min: -10, max: 200 },
    });
    expect(outOfRangeRes.valid).toBe(false);
  });

  it('clamps joint angles strictly within configured safe limits', () => {
    const limits = {
      base: { min: 20, max: 160 },
      shoulder: { min: 40, max: 140 },
      elbow: { min: 30, max: 150 },
      wrist: { min: 25, max: 155 },
      gripper: { min: 20, max: 90 },
    };

    expect(clampAngle(5, limits.base)).toBe(20);
    expect(clampAngle(175, limits.base)).toBe(160);
    expect(clampAngle(90.4, limits.base)).toBe(90);

    const clamped = clampAnglesToLimits(
      { base: 0, shoulder: 180, elbow: 90, wrist: 10, gripper: 150 },
      limits
    );
    expect(clamped).toEqual({
      base: 20,
      shoulder: 140,
      elbow: 90,
      wrist: 25,
      gripper: 90,
    });
  });

  it('parses IP, mDNS, and explicit ws/http URLs cleanly', () => {
    const ip = parseEsp32Address('192.168.1.100');
    expect(ip.valid).toBe(true);
    expect(ip.wsUrl).toBe('ws://192.168.1.100:81');
    expect(ip.httpBaseUrl).toBe('http://192.168.1.100');

    const mdns = parseEsp32Address('robotarm.local');
    expect(mdns.valid).toBe(true);
    expect(mdns.wsUrl).toBe('ws://robotarm.local:81');

    const wsExplicit = parseEsp32Address('ws://192.168.4.1:8081');
    expect(wsExplicit.valid).toBe(true);
    expect(wsExplicit.wsUrl).toBe('ws://192.168.4.1:8081');

    const httpExplicit = parseEsp32Address('http://192.168.1.55:8080/api/status');
    expect(httpExplicit.valid).toBe(true);
    expect(httpExplicit.httpBaseUrl).toBe('http://192.168.1.55:8080');

    expect(parseEsp32Address('').valid).toBe(false);
    expect(parseEsp32Address('192.168.1.100 bad').valid).toBe(false);
    expect(parseEsp32Address('ftp://192.168.1.100').valid).toBe(false);
  });
});
