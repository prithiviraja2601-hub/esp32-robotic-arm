import { describe, expect, it } from 'vitest';
import {
  JOYSTICK_SPEEDS,
  applyJoystickDeadzone,
  computeJoystickDeltas,
  shapeAxisResponse,
} from '../src/joystickController.js';

describe('joystickController math helpers', () => {
  it('zeros out stick input inside the radial deadzone and rescales outside', () => {
    expect(applyJoystickDeadzone(0.05, -0.05, 0.12)).toEqual({
      x: 0,
      y: 0,
      magnitude: 0,
    });

    const edge = applyJoystickDeadzone(1, 0, 0.12);
    expect(edge.x).toBeCloseTo(1, 5);
    expect(edge.y).toBeCloseTo(0, 5);
    expect(edge.magnitude).toBeCloseTo(1, 5);

    // Clamps diagonal input exceeding unit circle to magnitude 1
    const diag = applyJoystickDeadzone(1, 1, 0.12);
    expect(diag.magnitude).toBeCloseTo(1, 5);
    expect(Math.hypot(diag.x, diag.y)).toBeCloseTo(1, 5);
  });

  it('shapes axis response monotonically while preserving sign and bounds', () => {
    expect(shapeAxisResponse(0)).toBe(0);
    expect(shapeAxisResponse(1)).toBe(1);
    expect(shapeAxisResponse(-1)).toBe(-1);
    expect(shapeAxisResponse(0.5)).toBeGreaterThan(0);
    expect(shapeAxisResponse(0.5)).toBeLessThan(0.5);
    expect(shapeAxisResponse(-0.5)).toBeCloseTo(-shapeAxisResponse(0.5), 6);
  });

  it('maps dual sticks and gripper axis to all 5 joint deltas accurately', () => {
    const deltas = computeJoystickDeltas({
      leftStick: { x: 1, y: -1 },
      rightStick: { x: -1, y: 1 },
      gripperAxis: 1,
      speedDegPerSec: JOYSTICK_SPEEDS.normal.degPerSec,
      dtSec: 0.05,
    });

    // Diagonal left & right sticks are unit-clamped to ~0.7071 per axis
    expect(deltas.base).toBeGreaterThan(0);
    expect(deltas.shoulder).toBeLessThan(0);
    expect(deltas.elbow).toBeGreaterThan(0);
    expect(deltas.wrist).toBeLessThan(0);
    expect(deltas.gripper).toBeCloseTo(JOYSTICK_SPEEDS.normal.degPerSec * 0.05, 4);
  });

  it('produces zero deltas when all axes are within deadzone', () => {
    const deltas = computeJoystickDeltas({
      leftStick: { x: 0.04, y: -0.06 },
      rightStick: { x: -0.05, y: 0.03 },
      gripperAxis: 0.05,
      speedDegPerSec: JOYSTICK_SPEEDS.fast.degPerSec,
      dtSec: 0.02,
    });

    expect(deltas).toEqual({
      base: 0,
      shoulder: 0,
      elbow: 0,
      wrist: 0,
      gripper: 0,
    });
  });
});
