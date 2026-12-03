import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultAngles, getDefaultLimits } from '../src/armConfig.js';
import {
  CONNECTION_STATES,
  Esp32ArmClient,
  buildJointCommandPayload,
  buildLimitsCommandPayload,
  buildResumeCommandPayload,
  buildStopCommandPayload,
} from '../src/esp32Client.js';

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.listeners = {};
    MockWebSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    this.listeners[type] = this.listeners[type] || [];
    this.listeners[type].push(fn);
  }
  emit(type, payload = {}) {
    for (const fn of this.listeners[type] || []) {
      fn(payload);
    }
  }
  open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit('open');
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    this.readyState = MockWebSocket.CLOSED;
    this.emit('close', { code });
  }
}
MockWebSocket.instances = [];

describe('esp32Client', () => {
  const originalWs = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    MockWebSocket.instances = [];
    globalThis.WebSocket = MockWebSocket;
    vi.useFakeTimers();
  });

  afterEach(() => {
    globalThis.WebSocket = originalWs;
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it('builds clamped API payloads for joints, stop, resume, and limits', () => {
    const limits = getDefaultLimits();
    const jointsPayload = buildJointCommandPayload(
      { base: 0, shoulder: 90, elbow: 180, wrist: 90, gripper: 45 },
      limits,
      7
    );

    expect(jointsPayload).toEqual({
      type: 'joints',
      seq: 7,
      joints: {
        base: limits.base.min,
        shoulder: 90,
        elbow: limits.elbow.max,
        wrist: 90,
        gripper: 45,
      },
    });
    expect(buildStopCommandPayload(8)).toEqual({ type: 'stop', seq: 8 });
    expect(buildResumeCommandPayload(9)).toEqual({ type: 'resume', seq: 9 });
    expect(buildLimitsCommandPayload(limits, 10)).toEqual({
      type: 'limits',
      seq: 10,
      limits,
    });
  });

  it('connects via WebSocket, throttles rapid drags while flushing final angle, and sends STOP immediately', async () => {
    const states = [];
    const feedback = [];
    const client = new Esp32ArmClient({
      throttleMs: 50,
      onStatusChange: (s) => states.push(s.state),
      onFeedback: (f) => feedback.push(f),
    });

    const connectPromise = client.connect('192.168.1.120', 'ws');
    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe('ws://192.168.1.120:81');
    ws.open();
    expect(await connectPromise).toBe(true);
    expect(states.at(-1)).toBe(CONNECTION_STATES.CONNECTED);

    const limits = getDefaultLimits();
    const baseAngles = getDefaultAngles();

    // First send fires immediately; rapid follow-ups coalesce to the latest value
    client.sendJoints({ ...baseAngles, base: 100 }, limits);
    client.sendJoints({ ...baseAngles, base: 105 }, limits);
    client.sendJoints({ ...baseAngles, base: 112 }, limits);

    expect(ws.sent.length).toBe(1);
    expect(ws.sent[0].joints.base).toBe(100);

    vi.advanceTimersByTime(60);
    expect(ws.sent.length).toBe(2);
    expect(ws.sent[1].joints.base).toBe(112);

    // Queued drag followed by STOP should cancel the queued drag and send STOP immediately
    client.sendJoints({ ...baseAngles, base: 130 }, limits);
    await client.sendStop();
    expect(ws.sent.at(-1).type).toBe('stop');

    vi.advanceTimersByTime(100);
    expect(ws.sent.at(-1).type).toBe('stop');

    client.disconnect();
    expect(states.at(-1)).toBe(CONNECTION_STATES.DISCONNECTED);
  });

  it('connects and sends commands via HTTP REST mode', async () => {
    const calls = [];
    globalThis.fetch = vi.fn(async (url, opts) => {
      calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
      return {
        ok: true,
        text: async () => JSON.stringify({ ok: true, stopped: false }),
      };
    });

    const client = new Esp32ArmClient();
    const ok = await client.connect('robotarm.local', 'http');
    expect(ok).toBe(true);
    expect(calls[0].url).toBe('http://robotarm.local/api/status');

    client.sendJoints(getDefaultAngles(), getDefaultLimits(), { immediate: true });
    await vi.runAllTimersAsync();
    expect(calls[1].url).toBe('http://robotarm.local/api/joints');
    expect(calls[1].body.type).toBe('joints');

    await client.sendStop();
    expect(calls[2].url).toBe('http://robotarm.local/api/stop');
  });
});
