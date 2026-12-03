import { clampAnglesToLimits, parseEsp32Address } from './armConfig.js';

export const CONNECTION_STATES = {
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  ERROR: 'error',
};

export function buildJointCommandPayload(angles, limits, seq = 1) {
  const safeAngles = clampAnglesToLimits(angles, limits);
  return {
    type: 'joints',
    seq,
    joints: safeAngles,
  };
}

export function buildStopCommandPayload(seq = 1) {
  return {
    type: 'stop',
    seq,
  };
}

export function buildResumeCommandPayload(seq = 1) {
  return {
    type: 'resume',
    seq,
  };
}

export function buildLimitsCommandPayload(limits, seq = 1) {
  return {
    type: 'limits',
    seq,
    limits,
  };
}

export class Esp32ArmClient {
  constructor({
    onStatusChange = () => {},
    onFeedback = () => {},
    onTelemetry = () => {},
    throttleMs = 50,
    connectTimeoutMs = 4500,
    requestTimeoutMs = 3000,
  } = {}) {
    this.onStatusChange = onStatusChange;
    this.onFeedback = onFeedback;
    this.onTelemetry = onTelemetry;
    this.throttleMs = throttleMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;

    this.state = CONNECTION_STATES.DISCONNECTED;
    this.protocol = 'ws'; // 'ws' | 'http'
    this.endpoints = null;
    this.ws = null;
    this.connectTimer = null;
    this.seq = 0;
    this.pendingAckTimestamps = new Map();

    // Throttling state for high-frequency slider drags
    this.lastSendTime = 0;
    this.throttleTimer = null;
    this.queuedJointArgs = null;
    this.httpInFlight = false;
  }

  get isConnected() {
    return this.state === CONNECTION_STATES.CONNECTED;
  }

  _nextSeq() {
    this.seq = (this.seq + 1) % 1000000;
    return this.seq;
  }

  _setState(state, detail = '') {
    this.state = state;
    this.onStatusChange({
      state,
      protocol: this.protocol,
      address: this.endpoints?.displayAddress ?? '',
      detail,
    });
  }

  _emitFeedback(level, message, meta = {}) {
    this.onFeedback({
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      timestamp: new Date(),
      level, // 'info' | 'success' | 'warn' | 'error'
      message,
      ...meta,
    });
  }

  async connect(rawAddress, protocol = 'ws') {
    this.disconnect({ silent: true });

    const parsed = parseEsp32Address(rawAddress);
    if (!parsed.valid) {
      this._setState(CONNECTION_STATES.ERROR, parsed.error);
      this._emitFeedback('error', parsed.error);
      return false;
    }

    this.protocol = protocol === 'http' ? 'http' : 'ws';
    this.endpoints = parsed;

    if (
      typeof window !== 'undefined' &&
      window.location?.protocol === 'https:' &&
      (this.endpoints.wsUrl.startsWith('ws://') || this.endpoints.httpBaseUrl.startsWith('http://'))
    ) {
      this._emitFeedback(
        'warn',
        'Page is served over HTTPS; browsers often block ws:// or http:// LAN connections (Mixed Content). Serve locally over http://localhost for ESP32 Wi-Fi control.'
      );
    }

    if (this.protocol === 'ws') {
      return this._connectWebSocket();
    }
    return this._connectHttp();
  }

  _connectWebSocket() {
    return new Promise((resolve) => {
      const targetUrl = this.endpoints.wsUrl;
      this._setState(CONNECTION_STATES.CONNECTING, `Connecting to ${targetUrl}...`);
      this._emitFeedback('info', `Opening WebSocket to ${targetUrl}...`);

      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
        resolve(ok);
      };

      try {
        const ws = new WebSocket(targetUrl);
        this.ws = ws;

        this.connectTimer = setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN) {
            try {
              ws.close();
            } catch {
              // ignore
            }
            if (this.ws === ws) this.ws = null;
            const msg = `WebSocket connection timed out (${targetUrl}). Check ESP32 power, Wi-Fi IP, and port 81.`;
            this._setState(CONNECTION_STATES.ERROR, msg);
            this._emitFeedback('error', msg);
            finish(false);
          }
        }, this.connectTimeoutMs);

        ws.addEventListener('open', () => {
          if (this.ws !== ws) return;
          this._setState(CONNECTION_STATES.CONNECTED, `Connected via WebSocket (${targetUrl})`);
          this._emitFeedback('success', `Connected to ESP32 over WebSocket (${targetUrl}).`);
          finish(true);
        });

        ws.addEventListener('message', (event) => {
          if (this.ws !== ws) return;
          this._handleWsMessage(event.data);
        });

        ws.addEventListener('error', () => {
          if (this.ws !== ws) return;
          const msg = `WebSocket error with ${targetUrl}. Verify ESP32 is online and reachable on your Wi-Fi network.`;
          if (this.state === CONNECTION_STATES.CONNECTING) {
            this._setState(CONNECTION_STATES.ERROR, msg);
            this._emitFeedback('error', msg);
            finish(false);
          } else {
            this._emitFeedback('error', msg);
          }
        });

        ws.addEventListener('close', (event) => {
          if (this.ws !== ws) return;
          this.ws = null;
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
          this._cancelQueuedJoints();

          if (this.state === CONNECTION_STATES.CONNECTING) {
            const msg = `Connection refused or closed by ${targetUrl} (code ${event.code}).`;
            this._setState(CONNECTION_STATES.ERROR, msg);
            this._emitFeedback('error', msg);
            finish(false);
          } else if (this.state !== CONNECTION_STATES.DISCONNECTED) {
            const msg = `ESP32 WebSocket disconnected (code ${event.code}). Switched to Demo Mode.`;
            this._setState(CONNECTION_STATES.DISCONNECTED, 'Disconnected — Demo Mode active');
            this._emitFeedback('warn', msg);
          }
        });
      } catch (err) {
        const msg = `Unable to open WebSocket: ${err?.message || err}`;
        this._setState(CONNECTION_STATES.ERROR, msg);
        this._emitFeedback('error', msg);
        finish(false);
      }
    });
  }

  _handleWsMessage(raw) {
    try {
      const data = JSON.parse(raw);
      const sentAt = data.seq != null ? this.pendingAckTimestamps.get(data.seq) : null;
      let latencyMs = null;
      if (sentAt != null) {
        latencyMs = Math.max(1, Math.round(performance.now() - sentAt));
        this.pendingAckTimestamps.delete(data.seq);
      }

      if (data.type === 'error' || data.ok === false) {
        this._emitFeedback('error', `ESP32 rejected command: ${data.message || 'Unknown error'}`, {
          latencyMs,
        });
        return;
      }

      if (data.type === 'ack' || data.type === 'status') {
        this.onTelemetry({
          ...data,
          latencyMs,
        });
      }
    } catch {
      this._emitFeedback('info', `ESP32 message: ${String(raw)}`);
    }
  }

  async _connectHttp() {
    const statusUrl = `${this.endpoints.httpBaseUrl}/api/status`;
    this._setState(CONNECTION_STATES.CONNECTING, `Checking ${statusUrl}...`);
    this._emitFeedback('info', `Probing ESP32 HTTP API at ${statusUrl}...`);

    try {
      const started = performance.now();
      const data = await this._fetchJson(statusUrl, { method: 'GET' });
      const latencyMs = Math.max(1, Math.round(performance.now() - started));

      this._setState(
        CONNECTION_STATES.CONNECTED,
        `Connected via HTTP (${this.endpoints.httpBaseUrl})`
      );
      this._emitFeedback(
        'success',
        `Connected to ESP32 HTTP API (${this.endpoints.httpBaseUrl}, ${latencyMs} ms).`,
        { latencyMs }
      );
      if (data) {
        this.onTelemetry({ ...data, latencyMs });
      }
      return true;
    } catch (err) {
      const msg = `HTTP connection failed (${statusUrl}): ${err?.message || err}`;
      this._setState(CONNECTION_STATES.ERROR, msg);
      this._emitFeedback('error', msg);
      return false;
    }
  }

  async _fetchJson(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const text = await response.text();
      return text ? JSON.parse(text) : { ok: true };
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(`Request timed out after ${this.requestTimeoutMs} ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  disconnect({ silent = false } = {}) {
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this._cancelQueuedJoints();
    this.pendingAckTimestamps.clear();

    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.close(1000, 'Client disconnected');
      } catch {
        // ignore
      }
    }

    const wasConnected = this.state !== CONNECTION_STATES.DISCONNECTED;
    this._setState(CONNECTION_STATES.DISCONNECTED, 'Disconnected — Demo Mode active');
    if (!silent && wasConnected) {
      this._emitFeedback('info', 'Disconnected from ESP32. 3D arm remains active in Demo Mode.');
    }
  }

  _cancelQueuedJoints() {
    clearTimeout(this.throttleTimer);
    this.throttleTimer = null;
    this.queuedJointArgs = null;
  }

  /**
   * Sends joint angles with rate limiting so dragging sliders stays responsive
   * without saturating the ESP32 socket. Always flushes the final position.
   */
  sendJoints(angles, limits, { immediate = false } = {}) {
    if (!this.isConnected) return false;

    const now = Date.now();
    const elapsed = now - this.lastSendTime;

    if (immediate || elapsed >= this.throttleMs) {
      this._cancelQueuedJoints();
      this.lastSendTime = now;
      this._dispatchJoints(angles, limits);
      return true;
    }

    this.queuedJointArgs = { angles: { ...angles }, limits };
    if (!this.throttleTimer) {
      const wait = Math.max(10, this.throttleMs - elapsed);
      this.throttleTimer = setTimeout(() => {
        this.throttleTimer = null;
        if (!this.queuedJointArgs || !this.isConnected) return;
        const { angles: nextAngles, limits: nextLimits } = this.queuedJointArgs;
        this.queuedJointArgs = null;
        this.lastSendTime = Date.now();
        this._dispatchJoints(nextAngles, nextLimits);
      }, wait);
    }
    return true;
  }

  async _dispatchJoints(angles, limits) {
    if (!this.isConnected) return;
    const seq = this._nextSeq();
    const payload = buildJointCommandPayload(angles, limits, seq);

    if (this.protocol === 'ws') {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this._emitFeedback('error', 'Failed to send joints: WebSocket is not open.');
        return;
      }
      try {
        this.pendingAckTimestamps.set(seq, performance.now());
        this.ws.send(JSON.stringify(payload));
        const j = payload.joints;
        this._emitFeedback(
          'success',
          `Sent joints [B:${j.base}° S:${j.shoulder}° E:${j.elbow}° W:${j.wrist}° G:${j.gripper}°]`,
          { seq, protocol: 'WS' }
        );
      } catch (err) {
        this.pendingAckTimestamps.delete(seq);
        this._emitFeedback('error', `WebSocket send failed: ${err?.message || err}`);
      }
      return;
    }

    // HTTP mode: drop overlapping intermediate drags if an earlier POST is in flight,
    // and ensure the latest position gets sent once the request finishes.
    if (this.httpInFlight) {
      this.queuedJointArgs = { angles: { ...angles }, limits };
      return;
    }

    this.httpInFlight = true;
    const url = `${this.endpoints.httpBaseUrl}/api/joints`;
    const started = performance.now();
    try {
      const res = await this._fetchJson(url, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      const j = payload.joints;
      this._emitFeedback(
        'success',
        `HTTP POST joints [B:${j.base}° S:${j.shoulder}° E:${j.elbow}° W:${j.wrist}° G:${j.gripper}°] (${latencyMs} ms)`,
        { latencyMs, protocol: 'HTTP' }
      );
      if (res) this.onTelemetry({ ...res, latencyMs });
    } catch (err) {
      this._emitFeedback('error', `HTTP joint command failed: ${err?.message || err}`);
    } finally {
      this.httpInFlight = false;
      if (this.queuedJointArgs && this.isConnected && !this.throttleTimer) {
        const next = this.queuedJointArgs;
        this.queuedJointArgs = null;
        this._dispatchJoints(next.angles, next.limits);
      }
    }
  }

  async sendStop() {
    this._cancelQueuedJoints();
    if (!this.isConnected) return false;

    const seq = this._nextSeq();
    const payload = buildStopCommandPayload(seq);

    if (this.protocol === 'ws' && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.pendingAckTimestamps.set(seq, performance.now());
        this.ws.send(JSON.stringify(payload));
        this._emitFeedback('warn', 'STOP command sent to ESP32 via WebSocket.', { seq });
        return true;
      } catch (err) {
        this._emitFeedback('error', `Failed to send STOP over WebSocket: ${err?.message || err}`);
        return false;
      }
    }

    try {
      const started = performance.now();
      await this._fetchJson(`${this.endpoints.httpBaseUrl}/api/stop`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      this._emitFeedback('warn', `STOP command sent to ESP32 via HTTP (${latencyMs} ms).`, {
        latencyMs,
      });
      return true;
    } catch (err) {
      this._emitFeedback('error', `Failed to send STOP to ESP32: ${err?.message || err}`);
      return false;
    }
  }

  async sendResume() {
    if (!this.isConnected) return false;
    const seq = this._nextSeq();
    const payload = buildResumeCommandPayload(seq);

    if (this.protocol === 'ws' && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
        this._emitFeedback('info', 'RESUME command sent to ESP32 via WebSocket.', { seq });
        return true;
      } catch (err) {
        this._emitFeedback('error', `Failed to send RESUME: ${err?.message || err}`);
        return false;
      }
    }

    try {
      await this._fetchJson(`${this.endpoints.httpBaseUrl}/api/resume`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      this._emitFeedback('info', 'RESUME command sent to ESP32 via HTTP.');
      return true;
    } catch (err) {
      this._emitFeedback('error', `Failed to send RESUME: ${err?.message || err}`);
      return false;
    }
  }

  async sendLimits(limits) {
    if (!this.isConnected) return false;
    const seq = this._nextSeq();
    const payload = buildLimitsCommandPayload(limits, seq);

    if (this.protocol === 'ws' && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.pendingAckTimestamps.set(seq, performance.now());
        this.ws.send(JSON.stringify(payload));
        this._emitFeedback('info', 'Synced safe joint limits to ESP32 over WebSocket.', { seq });
        return true;
      } catch (err) {
        this._emitFeedback('error', `Failed to sync limits: ${err?.message || err}`);
        return false;
      }
    }

    try {
      await this._fetchJson(`${this.endpoints.httpBaseUrl}/api/limits`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      this._emitFeedback('info', 'Synced safe joint limits to ESP32 via HTTP.');
      return true;
    } catch (err) {
      this._emitFeedback('error', `Failed to sync limits: ${err?.message || err}`);
      return false;
    }
  }
}
