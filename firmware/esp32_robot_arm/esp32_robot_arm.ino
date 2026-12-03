/*
 * ESP32 5-DOF Robotic Arm Wi-Fi Firmware
 * ======================================
 * Exposes:
 *   - WebSocket server on port 81 (real-time slider streaming)
 *   - HTTP REST API on port 80 (/api/status, /api/joints, /api/stop, /api/resume, /api/limits)
 *   - mDNS responder at http://robotarm.local
 *
 * CRITICAL HARDWARE POWER & GROUNDING NOTICE:
 *   - Do NOT power the 5 servos from the ESP32 5V/VIN or 3.3V pins!
 *     Five hobby/high-torque servos (e.g. MG996R, DS3218, SG90) can draw 3A–10A+ under load,
 *     which will brown out the ESP32 Wi-Fi radio or permanently damage the board.
 *   - Power all servo V+ (red) wires from an appropriately rated EXTERNAL 5V–6V DC power supply
 *     (5A–10A recommended for standard 5-DOF arms) with a 1000 uF capacitor across V+ and GND.
 *   - Connect a SHARED COMMON GROUND (GND) between:
 *       1) External servo power supply negative (-)
 *       2) All servo GND (brown/black) wires
 *       3) An ESP32 GND pin
 *
 * Required Arduino / PlatformIO Libraries:
 *   - ESP32Servo (madhephaestus/ESP32Servo)
 *   - WebSockets (links2004/WebSockets)
 *   - ArduinoJson v7 (bblanchon/ArduinoJson)
 */

#include <WiFi.h>
#include <ESPmDNS.h>
#include <WebServer.h>
#include <WebSocketsServer.h>
#include <ESP32Servo.h>
#include <ArduinoJson.h>

// ===================== Wi-Fi Configuration =====================
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* MDNS_HOSTNAME = "robotarm"; // Accessible at robotarm.local

// Set to true if you want the ESP32 to create its own Wi-Fi AP instead of joining a router
#define USE_SOFT_AP false
const char* AP_SSID     = "RoboticArm-ESP32";
const char* AP_PASSWORD = "robotarm123";

// ===================== Servo Hardware Config ===================
constexpr int NUM_JOINTS = 5;
const char* JOINT_NAMES[NUM_JOINTS] = { "base", "shoulder", "elbow", "wrist", "gripper" };

// Safe PWM-capable GPIOs on classic ESP32 DevKit (avoiding strapping pins like GPIO 12)
const int SERVO_PINS[NUM_JOINTS] = { 18, 19, 25, 26, 27 };

// Pulse width bounds in microseconds; adjust if your servo spec uses e.g. 600–2400 us
constexpr int SERVO_MIN_US = 500;
constexpr int SERVO_MAX_US = 2500;

// Smooth ramping to prevent violent mechanical snaps and current spikes
constexpr unsigned long RAMP_INTERVAL_MS = 20;   // 50 Hz servo update
constexpr float MAX_STEP_DEG_PER_TICK    = 2.5f; // 125 deg/sec max slew rate

// Set true to detach PWM on E-STOP (arm will go limp under gravity); false holds current position
#define DETACH_ON_ESTOP false

// ===================== Safe Default Limits =====================
struct JointLimit {
  int minDeg;
  int maxDeg;
};

JointLimit jointLimits[NUM_JOINTS] = {
  { 15, 165 }, // base
  { 30, 150 }, // shoulder
  { 25, 155 }, // elbow
  { 20, 160 }, // wrist
  { 20,  95 }  // gripper
};

int targetAngles[NUM_JOINTS]  = { 90, 90, 90, 90, 45 };
float currentAngles[NUM_JOINTS] = { 90.0f, 90.0f, 90.0f, 90.0f, 45.0f };

Servo servos[NUM_JOINTS];
bool emergencyStopped = false;
unsigned long lastRampMs = 0;

WebServer httpServer(80);
WebSocketsServer wsServer(81);

// ===================== Helpers =====================
int clampInt(int val, int lo, int hi) {
  if (val < lo) return lo;
  if (val > hi) return hi;
  return val;
}

void attachAllServos() {
  for (int i = 0; i < NUM_JOINTS; i++) {
    if (!servos[i].attached()) {
      servos[i].setPeriodHertz(50);
      servos[i].attach(SERVO_PINS[i], SERVO_MIN_US, SERVO_MAX_US);
    }
  }
}

void detachAllServos() {
  for (int i = 0; i < NUM_JOINTS; i++) {
    if (servos[i].attached()) {
      servos[i].detach();
    }
  }
}

void triggerStop() {
  emergencyStopped = true;
  for (int i = 0; i < NUM_JOINTS; i++) {
    targetAngles[i] = clampInt((int)roundf(currentAngles[i]), jointLimits[i].minDeg, jointLimits[i].maxDeg);
  }
#if DETACH_ON_ESTOP
  detachAllServos();
#endif
  Serial.println("[SAFETY] Emergency STOP activated");
}

void clearStop() {
  for (int i = 0; i < NUM_JOINTS; i++) {
    targetAngles[i] = clampInt((int)roundf(currentAngles[i]), jointLimits[i].minDeg, jointLimits[i].maxDeg);
  }
  attachAllServos();
  emergencyStopped = false;
  Serial.println("[SAFETY] Emergency STOP cleared");
}

void buildStatusJson(JsonDocument& doc, const char* type, long seq = -1, bool ok = true, const char* message = nullptr) {
  doc["type"] = type;
  if (seq >= 0) doc["seq"] = seq;
  doc["ok"] = ok;
  doc["device"] = "esp32-robotic-arm";
  doc["stopped"] = emergencyStopped;
  doc["rssi"] = WiFi.RSSI();
  if (message != nullptr) doc["message"] = message;

  JsonObject jObj = doc["joints"].to<JsonObject>();
  JsonObject lObj = doc["limits"].to<JsonObject>();
  for (int i = 0; i < NUM_JOINTS; i++) {
    jObj[JOINT_NAMES[i]] = targetAngles[i];
    JsonObject lim = lObj[JOINT_NAMES[i]].to<JsonObject>();
    lim["min"] = jointLimits[i].minDeg;
    lim["max"] = jointLimits[i].maxDeg;
  }
}

bool applyJointsFromJson(JsonObjectConst jointsObj) {
  if (emergencyStopped) {
    return false;
  }
  for (int i = 0; i < NUM_JOINTS; i++) {
    const char* name = JOINT_NAMES[i];
    if (!jointsObj[name].isNull()) {
      int requested = jointsObj[name].as<int>();
      targetAngles[i] = clampInt(requested, jointLimits[i].minDeg, jointLimits[i].maxDeg);
    }
  }
  return true;
}

bool applyLimitsFromJson(JsonObjectConst limitsObj) {
  for (int i = 0; i < NUM_JOINTS; i++) {
    const char* name = JOINT_NAMES[i];
    if (!limitsObj[name].is<JsonObjectConst>()) continue;
    JsonObjectConst entry = limitsObj[name].as<JsonObjectConst>();
    if (entry["min"].isNull() || entry["max"].isNull()) continue;

    int newMin = clampInt(entry["min"].as<int>(), 0, 179);
    int newMax = clampInt(entry["max"].as<int>(), 1, 180);
    if (newMin >= newMax) {
      return false;
    }
    jointLimits[i].minDeg = newMin;
    jointLimits[i].maxDeg = newMax;
    targetAngles[i] = clampInt(targetAngles[i], newMin, newMax);
    currentAngles[i] = (float)clampInt((int)roundf(currentAngles[i]), newMin, newMax);
  }
  return true;
}

// ===================== WebSocket Handling ======================
void sendWsResponse(uint8_t clientNum, const char* type, long seq, bool ok, const char* msg = nullptr) {
  JsonDocument resp;
  buildStatusJson(resp, type, seq, ok, msg);
  String out;
  serializeJson(resp, out);
  wsServer.sendTXT(clientNum, out);
}

void onWebSocketEvent(uint8_t clientNum, WStype_t type, uint8_t* payload, size_t length) {
  if (type == WStype_CONNECTED) {
    Serial.printf("[WS] Client #%u connected\n", clientNum);
    sendWsResponse(clientNum, "status", -1, true, "Connected to ESP32 robotic arm");
    return;
  }
  if (type == WStype_DISCONNECTED) {
    Serial.printf("[WS] Client #%u disconnected\n", clientNum);
    return;
  }
  if (type != WStype_TEXT) {
    return;
  }

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    sendWsResponse(clientNum, "error", -1, false, "Invalid JSON payload");
    return;
  }

  const char* cmdType = doc["type"] | "joints";
  long seq = doc["seq"].isNull() ? -1 : doc["seq"].as<long>();

  if (strcmp(cmdType, "stop") == 0) {
    triggerStop();
    sendWsResponse(clientNum, "ack", seq, true, "STOP active");
  } else if (strcmp(cmdType, "resume") == 0) {
    clearStop();
    sendWsResponse(clientNum, "ack", seq, true, "Resumed");
  } else if (strcmp(cmdType, "limits") == 0) {
    JsonObjectConst limObj = doc["limits"].as<JsonObjectConst>();
    if (!limObj.isNull() && applyLimitsFromJson(limObj)) {
      sendWsResponse(clientNum, "ack", seq, true, "Limits updated");
    } else {
      sendWsResponse(clientNum, "error", seq, false, "Invalid limits object");
    }
  } else if (strcmp(cmdType, "joints") == 0) {
    JsonObjectConst jObj = doc["joints"].is<JsonObjectConst>()
      ? doc["joints"].as<JsonObjectConst>()
      : doc.as<JsonObjectConst>();
    if (applyJointsFromJson(jObj)) {
      sendWsResponse(clientNum, "ack", seq, true);
    } else {
      sendWsResponse(clientNum, "error", seq, false, "Ignored: E-STOP is active");
    }
  } else {
    sendWsResponse(clientNum, "error", seq, false, "Unknown command type");
  }
}

// ===================== HTTP REST Handling ======================
void sendCorsHeaders() {
  httpServer.sendHeader("Access-Control-Allow-Origin", "*");
  httpServer.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  httpServer.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

void sendHttpJson(int code, JsonDocument& doc) {
  sendCorsHeaders();
  String out;
  serializeJson(doc, out);
  httpServer.send(code, "application/json", out);
}

void handleOptions() {
  sendCorsHeaders();
  httpServer.send(204);
}

void handleGetStatus() {
  JsonDocument doc;
  buildStatusJson(doc, "status", -1, true);
  sendHttpJson(200, doc);
}

void handlePostJoints() {
  JsonDocument req;
  if (deserializeJson(req, httpServer.arg("plain"))) {
    JsonDocument errDoc;
    buildStatusJson(errDoc, "error", -1, false, "Invalid JSON");
    sendHttpJson(400, errDoc);
    return;
  }
  long seq = req["seq"].isNull() ? -1 : req["seq"].as<long>();
  JsonObjectConst jObj = req["joints"].is<JsonObjectConst>()
    ? req["joints"].as<JsonObjectConst>()
    : req.as<JsonObjectConst>();

  if (!applyJointsFromJson(jObj)) {
    JsonDocument errDoc;
    buildStatusJson(errDoc, "error", seq, false, "E-STOP is active; send /api/resume first");
    sendHttpJson(409, errDoc);
    return;
  }

  JsonDocument okDoc;
  buildStatusJson(okDoc, "ack", seq, true);
  sendHttpJson(200, okDoc);
}

void handlePostStop() {
  triggerStop();
  JsonDocument doc;
  buildStatusJson(doc, "ack", -1, true, "STOP active");
  sendHttpJson(200, doc);
}

void handlePostResume() {
  clearStop();
  JsonDocument doc;
  buildStatusJson(doc, "ack", -1, true, "Resumed");
  sendHttpJson(200, doc);
}

void handlePostLimits() {
  JsonDocument req;
  if (deserializeJson(req, httpServer.arg("plain"))) {
    JsonDocument errDoc;
    buildStatusJson(errDoc, "error", -1, false, "Invalid JSON");
    sendHttpJson(400, errDoc);
    return;
  }
  JsonObjectConst limObj = req["limits"].is<JsonObjectConst>()
    ? req["limits"].as<JsonObjectConst>()
    : req.as<JsonObjectConst>();

  if (!applyLimitsFromJson(limObj)) {
    JsonDocument errDoc;
    buildStatusJson(errDoc, "error", -1, false, "Invalid joint limits");
    sendHttpJson(400, errDoc);
    return;
  }

  JsonDocument okDoc;
  buildStatusJson(okDoc, "ack", -1, true, "Limits updated");
  sendHttpJson(200, okDoc);
}

// ===================== Smooth Servo Updater ====================
void updateServos() {
  unsigned long now = millis();
  if (now - lastRampMs < RAMP_INTERVAL_MS) return;
  lastRampMs = now;

  if (emergencyStopped) return;

  for (int i = 0; i < NUM_JOINTS; i++) {
    float target = (float)targetAngles[i];
    float diff = target - currentAngles[i];
    if (fabsf(diff) <= MAX_STEP_DEG_PER_TICK) {
      currentAngles[i] = target;
    } else {
      currentAngles[i] += (diff > 0 ? MAX_STEP_DEG_PER_TICK : -MAX_STEP_DEG_PER_TICK);
    }
    int writeAngle = clampInt((int)roundf(currentAngles[i]), jointLimits[i].minDeg, jointLimits[i].maxDeg);
    servos[i].write(writeAngle);
  }
}

void setupWiFi() {
#if USE_SOFT_AP
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_SSID, AP_PASSWORD);
  Serial.print("[WiFi] AP started. IP: ");
  Serial.println(WiFi.softAPIP());
#else
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[WiFi] Connecting to %s", WIFI_SSID);
  while (WiFi.status() != WL_CONNECTED) {
    delay(400);
    Serial.print(".");
  }
  Serial.println();
  Serial.print("[WiFi] Connected! IP address: ");
  Serial.println(WiFi.localIP());
#endif

  if (MDNS.begin(MDNS_HOSTNAME)) {
    MDNS.addService("http", "tcp", 80);
    MDNS.addService("ws", "tcp", 81);
    Serial.printf("[mDNS] Available at http://%s.local\n", MDNS_HOSTNAME);
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);

  // Allocate ESP32 LEDC PWM timers for up to 5 servos
  ESP32PWM::allocateTimer(0);
  ESP32PWM::allocateTimer(1);
  ESP32PWM::allocateTimer(2);
  ESP32PWM::allocateTimer(3);

  attachAllServos();
  for (int i = 0; i < NUM_JOINTS; i++) {
    servos[i].write(targetAngles[i]);
  }

  setupWiFi();

  httpServer.on("/api/status", HTTP_GET, handleGetStatus);
  httpServer.on("/api/joints", HTTP_POST, handlePostJoints);
  httpServer.on("/api/stop",   HTTP_POST, handlePostStop);
  httpServer.on("/api/resume", HTTP_POST, handlePostResume);
  httpServer.on("/api/limits", HTTP_POST, handlePostLimits);

  httpServer.on("/api/status", HTTP_OPTIONS, handleOptions);
  httpServer.on("/api/joints", HTTP_OPTIONS, handleOptions);
  httpServer.on("/api/stop",   HTTP_OPTIONS, handleOptions);
  httpServer.on("/api/resume", HTTP_OPTIONS, handleOptions);
  httpServer.on("/api/limits", HTTP_OPTIONS, handleOptions);

  httpServer.begin();
  wsServer.begin();
  wsServer.onEvent(onWebSocketEvent);

  Serial.println("[READY] HTTP (:80) and WebSocket (:81) servers started.");
}

void loop() {
  httpServer.handleClient();
  wsServer.loop();
  updateServos();
}
