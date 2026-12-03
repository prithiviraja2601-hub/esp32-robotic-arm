# ESP32 5-DOF Robotic Arm Wi-Fi Controller

A responsive web application with a real-time 3D robotic arm visualizer (Three.js) and accompanying ESP32 Wi-Fi firmware for controlling a five-joint robotic arm (**Base**, **Shoulder**, **Elbow**, **Wrist**, and **Gripper**).

When disconnected from hardware, the website runs seamlessly in **Demo Mode** so you can preview joint kinematics, test preset poses, and configure safe movement limits directly in the browser.

---

## Features

- **5 Joint Sliders + Live Angle Readouts**: Dedicated sliders and `±1°` fine-nudge buttons for **Base (J1)**, **Shoulder (J2)**, **Elbow (J3)**, **Wrist (J4)**, and **Gripper (J5)**.
- **Real-Time 3D Arm Visualization**: Interactive Three.js 3D robotic arm with color-coded servo hubs, articulated links, dual-jaw gripper, protractor base ring, camera angle presets (`Iso`, `Front`, `Side`, `Top`), orbit/pinch zoom, and end-effector `(X, Y, Z)` readout.
- **Dual Wi-Fi Transport (WebSocket & HTTP REST)**: Connect by ESP32 IP or mDNS (`robotarm.local`) using WebSocket (`ws://<host>:81`) for smooth real-time streaming or HTTP REST (`http://<host>/api/...`).
- **Connection Status & Command Feedback**: Clear status indicator (`Demo Mode`, `Connecting`, `Connected`, `Connection Failed`) and live command log showing sent payloads, acknowledgments, latency, and errors.
- **Emergency STOP & Configurable Safe Limits**: High-contrast `STOP` control that halts motion and locks sliders until resumed, plus per-joint min/max angle limit configuration persisted in `localStorage` and synced to the ESP32.
- **Responsive Desktop & Mobile Layout**: Adapts cleanly from side-by-side desktop HUD to single-column mobile touch controls.

---

## ⚠️ Hardware Power & Grounding Requirements

> **CRITICAL: Do NOT power the five servos from the ESP32 `5V/VIN` or `3.3V` pins.**
>
> Five hobby or high-torque servos (such as MG996R, DS3218, or SG90) under mechanical load or stall can draw **3 A to 10 A+ peak current**. Drawing servo current through the ESP32 USB/regulator path will cause Wi-Fi brownouts, resets, or permanent board damage.

### Required Power & Wiring Setup

1. **External Servo Power Supply**: Use an appropriately rated **5 V – 6 V DC external power supply** (e.g., a 5 A–10 A regulated buck converter or bench supply, matched to your servo voltage rating) wired directly to the servos' `V+` (red) power rail.
2. **Shared Common Ground (`GND`)**: Connect the **negative (`-`) terminal of the external servo power supply**, all **servo `GND` wires (brown/black)**, and an **ESP32 `GND` pin** together. Without a shared ground reference, the ESP32 PWM signal pins cannot reliably drive the servos.
3. **Decoupling Capacitor**: Place a **1000 µF (≥10 V) electrolytic capacitor** across the external `V+` and `GND` servo bus to absorb sudden current spikes when multiple joints start moving simultaneously.
4. **Power the ESP32 Separately**: Power the ESP32 via USB or a clean regulated supply isolated from servo current surges.

### Default GPIO Pin Mapping (`esp32_robot_arm.ino`)

| Joint | Motion | ESP32 GPIO | Default Safe Limits | Neutral |
| :--- | :--- | :---: | :---: | :---: |
| **Base (J1)** | Yaw rotation | `GPIO 18` | `15° – 165°` | `90°` |
| **Shoulder (J2)** | Lower boom pitch | `GPIO 19` | `30° – 150°` | `90°` |
| **Elbow (J3)** | Forearm pitch | `GPIO 25` | `25° – 155°` | `90°` |
| **Wrist (J4)** | End-effector pitch | `GPIO 26` | `20° – 160°` | `90°` |
| **Gripper (J5)** | Jaw open / close | `GPIO 27` | `20° – 95°` | `45°` |

*(Pin assignments avoid ESP32 boot-strapping pins like GPIO 12 and can be adjusted in `SERVO_PINS[]` inside [esp32_robot_arm.ino](firmware/esp32_robot_arm/esp32_robot_arm.ino).)*

---

## Safe Default Angle Limits & Calibration

Driving standard 180° servos all the way to `0°` or `180°` often hits physical end-stops, pinches cables, or collides links into the base—causing stalled servos to overheat and draw maximum current.

The software enforces conservative defaults both in the **web UI** and in the **ESP32 firmware**:

- **Base**: `15° – 165°`
- **Shoulder**: `30° – 150°`
- **Elbow**: `25° – 155°`
- **Wrist**: `20° – 160°`
- **Gripper**: `20° – 95°` (`20°` closed without crushing gears, `95°` open)

### How to Adjust Limits for Your Physical Arm

1. **Mechanical Zeroing**: Remove the servo horns, power up the ESP32, and send the **Home (`90°`)** pose (`45°` for gripper). Attach each horn so the arm stands upright and jaws sit halfway open.
2. **Incremental Testing**: Open **Safe Movement Limits** in the web UI. Adjust one joint's `Min` or `Max` in **5° increments**, click **Apply Safe Limits**, and slowly drag the slider toward the new bound.
3. **Watch & Listen**: Stop expanding immediately if a servo buzzes under strain, linkages bind, or the gripper jaws press tightly past closed.
4. **Update Firmware Defaults (Optional)**: Once calibrated, update `jointLimits[]` in [esp32_robot_arm.ino](firmware/esp32_robot_arm/esp32_robot_arm.ino) so the ESP32 boots with your exact hardware limits even before a browser connects.
5. **Pulse-Width Tuning**: If your servos have slightly narrower or wider travel, adjust `SERVO_MIN_US` (`500`) and `SERVO_MAX_US` (`2500`) in the firmware.

---

## Wi-Fi API Specification

The ESP32 runs a **WebSocket server on port `81`** and an **HTTP REST server on port `80`** (with CORS enabled).

### 1. Send Five Joint Positions

- **WebSocket (`ws://<esp32-ip>:81`)** or **HTTP `POST http://<esp32-ip>/api/joints`**

```json
{
  "type": "joints",
  "seq": 42,
  "joints": {
    "base": 90,
    "shoulder": 120,
    "elbow": 135,
    "wrist": 115,
    "gripper": 85
  }
}
```

**ESP32 Response (`ack`):**

```json
{
  "type": "ack",
  "seq": 42,
  "ok": true,
  "device": "esp32-robotic-arm",
  "stopped": false,
  "rssi": -54,
  "joints": {
    "base": 90,
    "shoulder": 120,
    "elbow": 135,
    "wrist": 115,
    "gripper": 85
  },
  "limits": {
    "base": { "min": 15, "max": 165 },
    "shoulder": { "min": 30, "max": 150 },
    "elbow": { "min": 25, "max": 155 },
    "wrist": { "min": 20, "max": 160 },
    "gripper": { "min": 20, "max": 95 }
  }
}
```

### 2. Emergency Stop & Resume

- **Stop**: WebSocket `{ "type": "stop", "seq": 43 }` or `POST /api/stop`
- **Resume**: WebSocket `{ "type": "resume", "seq": 44 }` or `POST /api/resume`

While stopped, the ESP32 locks `emergencyStopped = true` and rejects joint movement commands until `resume` is received.

### 3. Update Safe Limits Dynamically

- WebSocket or `POST /api/limits`

```json
{
  "type": "limits",
  "seq": 45,
  "limits": {
    "base": { "min": 15, "max": 165 },
    "shoulder": { "min": 30, "max": 150 },
    "elbow": { "min": 25, "max": 155 },
    "wrist": { "min": 20, "max": 160 },
    "gripper": { "min": 20, "max": 95 }
  }
}
```

### 4. Status Probe

- `GET http://<esp32-ip>/api/status` — returns current device state, Wi-Fi RSSI, active joint targets, and limits.

---

## Running the Website Locally

> **Note on HTTPS:** Serve the website over `http://localhost` (or your LAN HTTP server) rather than `https://`, because browsers block `ws://` and `http://` requests to a local ESP32 as Mixed Content.

```bash
npm install
npm run dev
```

Open the printed local URL (default `http://localhost:5173`).

### Build & Unit Tests

```bash
npm test      # Run unit tests (limits validation, clamping, address parser, API client)
npm run build # Build static bundle into dist/
```

---

## Flashing the ESP32 Firmware

### Option A: PlatformIO

1. Edit `WIFI_SSID` and `WIFI_PASSWORD` (or set `USE_SOFT_AP true`) in `firmware/esp32_robot_arm/esp32_robot_arm.ino`.
2. From `firmware/esp32_robot_arm/`, run:
   ```bash
   pio run --target upload
   pio device monitor
   ```
3. Note the IP address printed on Serial (or use `robotarm.local`).

### Option B: Arduino IDE

1. Install ESP32 board support (`esp32` by Espressif Systems).
2. Install libraries from Library Manager: **ESP32Servo**, **WebSockets** (by Markus Sattler / links2004), and **ArduinoJson** (v7).
3. Open `firmware/esp32_robot_arm/esp32_robot_arm.ino`, set `WIFI_SSID` and `WIFI_PASSWORD`, select your ESP32 Dev Module, and upload.
#   e s p 3 2 - r o b o t i c - a r m  
 