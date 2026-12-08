import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { JOINT_DEFINITIONS, getDefaultAngles } from './armConfig.js';

const DEG2RAD = Math.PI / 180;

// Link lengths in scene units (1 unit ≈ 10 cm for clean proportions)
const LINK_DIMS = {
  baseHeight: 0.42,
  turretHeight: 0.34,
  upperArmLength: 1.55,
  forearmLength: 1.32,
  wristLength: 0.48,
  gripperLength: 0.42,
};

export const CAMERA_PRESETS = {
  iso: { pos: [3.8, 3.1, 4.2], target: [0.3, 1.55, 0] },
  front: { pos: [0.2, 2.0, 5.2], target: [0.2, 1.5, 0] },
  side: { pos: [5.2, 2.0, 0.0], target: [0.5, 1.5, 0] },
  top: { pos: [0.2, 5.8, 0.8], target: [0.2, 0.5, 0] },
};

export class RoboticArmVisualizer {
  constructor(container, { onPoseUpdate = () => {} } = {}) {
    this.container = container;
    this.onPoseUpdate = onPoseUpdate;

    this.targetAngles = getDefaultAngles();
    this.currentAngles = getDefaultAngles();
    this.stopped = false;
    this.disposed = false;
    this.rafId = null;
    this.lastTime = performance.now();
    this.webglAvailable = true;

    this.jointMeshes = {};
    this.tipWorldPos = new THREE.Vector3();

    this._initScene();
  }

  _initScene() {
    const width = Math.max(1, this.container.clientWidth || 640);
    const height = Math.max(1, this.container.clientHeight || 480);

    try {
      this.renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch (err) {
      this.webglAvailable = false;
      this._renderFallbackNotice(err?.message || 'WebGL unavailable');
      return;
    }

    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;

    this.container.innerHTML = '';
    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2('#f5f7ff', 0.024);

    this.camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 60);
    this.camera.position.set(...CAMERA_PRESETS.iso.pos);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(...CAMERA_PRESETS.iso.target);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 2.0;
    this.controls.maxDistance = 12.0;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.update();

    this._addLights();
    this._addEnvironment();
    this._buildRoboticArm();
    this._applyJointAngles(this.currentAngles);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);

    this._animate();
  }

  _renderFallbackNotice(reason) {
    this.container.innerHTML = `
      <div class="webgl-fallback">
        <p><strong>3D View Unavailable</strong></p>
        <p>${reason}</p>
      </div>
    `;
  }

  _addLights() {
    const hemi = new THREE.HemisphereLight('#ffffff', '#e0e7ff', 1.15);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight('#ffffff', 1.65);
    keyLight.position.set(4.5, 7.5, 4.0);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 20;
    keyLight.shadow.camera.left = -4;
    keyLight.shadow.camera.right = 4;
    keyLight.shadow.camera.top = 5;
    keyLight.shadow.camera.bottom = -3;
    keyLight.shadow.bias = -0.0005;
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight('#d8b4fe', 0.55);
    rimLight.position.set(-4.5, 3.0, -3.5);
    this.scene.add(rimLight);

    const periwinkleFill = new THREE.DirectionalLight('#a5b4fc', 0.55);
    periwinkleFill.position.set(3.0, 2.0, -4.0);
    this.scene.add(periwinkleFill);
  }

  _addEnvironment() {
    // Worktable floor
    const floorGeo = new THREE.CylinderGeometry(5.5, 5.5, 0.06, 48);
    const floorMat = new THREE.MeshStandardMaterial({
      color: '#f8f9ff',
      roughness: 0.85,
      metalness: 0.06,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.position.y = -0.03;
    floor.receiveShadow = true;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(10, 20, '#c7d2fe', '#e0e7ff');
    grid.position.y = 0.002;
    this.scene.add(grid);

    // Protractor ring around base pedestal showing forward (+X = 90 deg)
    const ringGeo = new THREE.RingGeometry(0.92, 0.98, 48);
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#818cf8',
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.4,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.005;
    this.scene.add(ring);

    // Tick marks every 15 degrees from 0 to 180 on the worktable
    const tickMat = new THREE.MeshBasicMaterial({ color: '#a5b4fc' });
    for (let deg = 0; deg <= 180; deg += 15) {
      const isMajor = deg % 45 === 0;
      const tickGeo = new THREE.BoxGeometry(isMajor ? 0.14 : 0.07, 0.006, isMajor ? 0.024 : 0.014);
      const tick = new THREE.Mesh(tickGeo, isMajor ? ringMat : tickMat);
      const rad = (deg - 90) * DEG2RAD;
      const radius = 1.06;
      tick.position.set(Math.cos(rad) * radius, 0.005, -Math.sin(rad) * radius);
      tick.rotation.y = rad;
      this.scene.add(tick);
    }
  }

  _makeJointColors() {
    const map = {};
    for (const j of JOINT_DEFINITIONS) {
      map[j.id] = j.color;
    }
    return map;
  }

  _createServoHub(colorHex, radius = 0.22, width = 0.36) {
    const group = new THREE.Group();

    const bodyMat = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.42,
      metalness: 0.72,
    });
    const accentMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 0.28,
      roughness: 0.3,
      metalness: 0.5,
    });

    const drum = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, width, 24), bodyMat);
    drum.rotation.x = Math.PI / 2;
    drum.castShadow = true;
    group.add(drum);

    const capGeo = new THREE.CylinderGeometry(radius * 0.62, radius * 0.62, width + 0.03, 20);
    const cap = new THREE.Mesh(capGeo, accentMat);
    cap.rotation.x = Math.PI / 2;
    group.add(cap);

    return group;
  }

  _createTwinLink(length, width = 0.22, depth = 0.28, color = '#94a3b8') {
    const group = new THREE.Group();

    const metalMat = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.32,
      metalness: 0.78,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: '#334155',
      roughness: 0.55,
      metalness: 0.55,
    });

    // Side structural plates
    const plateGeo = new THREE.BoxGeometry(width, length, 0.045);
    const leftPlate = new THREE.Mesh(plateGeo, metalMat);
    leftPlate.position.set(0, length / 2, depth / 2 - 0.025);
    leftPlate.castShadow = true;
    leftPlate.receiveShadow = true;
    group.add(leftPlate);

    const rightPlate = new THREE.Mesh(plateGeo, metalMat);
    rightPlate.position.set(0, length / 2, -depth / 2 + 0.025);
    rightPlate.castShadow = true;
    rightPlate.receiveShadow = true;
    group.add(rightPlate);

    // Center spine rib
    const spineGeo = new THREE.BoxGeometry(width * 0.55, length * 0.84, depth * 0.55);
    const spine = new THREE.Mesh(spineGeo, darkMat);
    spine.position.set(0, length / 2, 0);
    spine.castShadow = true;
    group.add(spine);

    return group;
  }

  _buildRoboticArm() {
    const colors = this._makeJointColors();
    this.armRoot = new THREE.Group();
    this.scene.add(this.armRoot);

    const chassisMat = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.5,
      metalness: 0.65,
    });
    const darkAluminumMat = new THREE.MeshStandardMaterial({
      color: '#475569',
      roughness: 0.38,
      metalness: 0.75,
    });

    // 0. Fixed Base Pedestal
    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.68, 0.78, LINK_DIMS.baseHeight, 32),
      chassisMat
    );
    pedestal.position.y = LINK_DIMS.baseHeight / 2;
    pedestal.castShadow = true;
    pedestal.receiveShadow = true;
    this.armRoot.add(pedestal);

    // Glowing base ring (J1 indicator)
    const baseRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.69, 0.024, 12, 36),
      new THREE.MeshStandardMaterial({
        color: colors.base,
        emissive: colors.base,
        emissiveIntensity: 0.35,
      })
    );
    baseRing.rotation.x = Math.PI / 2;
    baseRing.position.y = LINK_DIMS.baseHeight - 0.03;
    this.armRoot.add(baseRing);

    // 1. Base Joint Pivot (J1: Yaw around Y)
    this.basePivot = new THREE.Group();
    this.basePivot.position.y = LINK_DIMS.baseHeight;
    this.armRoot.add(this.basePivot);

    const turret = new THREE.Mesh(
      new THREE.CylinderGeometry(0.46, 0.54, LINK_DIMS.turretHeight, 28),
      darkAluminumMat
    );
    turret.position.y = LINK_DIMS.turretHeight / 2;
    turret.castShadow = true;
    this.basePivot.add(turret);

    // Front pointer arrow on turret so yaw orientation is crisp
    const pointer = new THREE.Mesh(
      new THREE.ConeGeometry(0.08, 0.22, 12),
      new THREE.MeshStandardMaterial({
        color: colors.base,
        emissive: colors.base,
        emissiveIntensity: 0.4,
      })
    );
    pointer.rotation.z = -Math.PI / 2;
    pointer.position.set(0.56, 0.08, 0);
    this.basePivot.add(pointer);

    // Shoulder mounting clevis
    const clevis = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.28, 0.44), chassisMat);
    clevis.position.y = LINK_DIMS.turretHeight + 0.08;
    clevis.castShadow = true;
    this.basePivot.add(clevis);

    // 2. Shoulder Joint Pivot (J2: Pitch around Z)
    this.shoulderPivot = new THREE.Group();
    this.shoulderPivot.position.y = LINK_DIMS.turretHeight + 0.14;
    this.basePivot.add(this.shoulderPivot);

    this.shoulderPivot.add(this._createServoHub(colors.shoulder, 0.23, 0.48));
    this.shoulderPivot.add(this._createTwinLink(LINK_DIMS.upperArmLength, 0.24, 0.34, '#cbd5e1'));

    // 3. Elbow Joint Pivot (J3: Pitch around Z)
    this.elbowPivot = new THREE.Group();
    this.elbowPivot.position.y = LINK_DIMS.upperArmLength;
    this.shoulderPivot.add(this.elbowPivot);

    this.elbowPivot.add(this._createServoHub(colors.elbow, 0.19, 0.4));
    this.elbowPivot.add(this._createTwinLink(LINK_DIMS.forearmLength, 0.19, 0.26, '#94a3b8'));

    // 4. Wrist Joint Pivot (J4: Pitch around Z)
    this.wristPivot = new THREE.Group();
    this.wristPivot.position.y = LINK_DIMS.forearmLength;
    this.elbowPivot.add(this.wristPivot);

    this.wristPivot.add(this._createServoHub(colors.wrist, 0.15, 0.32));
    this.wristPivot.add(this._createTwinLink(LINK_DIMS.wristLength, 0.14, 0.2, '#64748b'));

    // 5. Gripper Assembly (J5: Dual symmetric actuated jaws)
    this.gripperMount = new THREE.Group();
    this.gripperMount.position.y = LINK_DIMS.wristLength;
    this.wristPivot.add(this.gripperMount);

    const flange = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.09, 0.38), chassisMat);
    flange.castShadow = true;
    this.gripperMount.add(flange);

    const gripperHub = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08, 0.08, 0.12, 16),
      new THREE.MeshStandardMaterial({
        color: colors.gripper,
        emissive: colors.gripper,
        emissiveIntensity: 0.35,
      })
    );
    gripperHub.rotation.z = Math.PI / 2;
    gripperHub.position.y = 0.05;
    this.gripperMount.add(gripperHub);

    this.leftJawPivot = new THREE.Group();
    this.rightJawPivot = new THREE.Group();
    this.gripperMount.add(this.leftJawPivot);
    this.gripperMount.add(this.rightJawPivot);

    const jawMat = new THREE.MeshStandardMaterial({
      color: '#e2e8f0',
      roughness: 0.28,
      metalness: 0.82,
    });
    const padMat = new THREE.MeshStandardMaterial({
      color: colors.gripper,
      roughness: 0.65,
      metalness: 0.1,
    });

    const buildJaw = (sideSign) => {
      const jaw = new THREE.Group();
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.32, 0.045), jawMat);
      arm.position.set(0, 0.18, 0);
      arm.castShadow = true;
      jaw.add(arm);

      const tip = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.14, 0.035), padMat);
      tip.position.set(0, 0.36, -sideSign * 0.025);
      tip.rotation.x = -sideSign * 0.32;
      tip.castShadow = true;
      jaw.add(tip);
      return jaw;
    };

    this.leftJawPivot.add(buildJaw(1));
    this.rightJawPivot.add(buildJaw(-1));

    // End-effector marker for live FK coordinate readout
    this.tipMarker = new THREE.Object3D();
    this.tipMarker.position.set(0, 0.38, 0);
    this.gripperMount.add(this.tipMarker);
  }

  setTargetAngles(angles) {
    this.targetAngles = { ...this.targetAngles, ...angles };
  }

  setStopped(stopped) {
    this.stopped = Boolean(stopped);
    if (this.stopped) {
      // Freeze target to current visual angles so arm holds position immediately
      this.targetAngles = { ...this.currentAngles };
    }
  }

  setCameraPreset(presetName) {
    const preset = CAMERA_PRESETS[presetName];
    if (!preset || !this.camera || !this.controls) return;
    this.camera.position.set(...preset.pos);
    this.controls.target.set(...preset.target);
    this.controls.update();
  }

  _applyJointAngles(angles) {
    if (!this.basePivot) return;

    // 90 deg is neutral upright/forward
    this.basePivot.rotation.y = (angles.base - 90) * DEG2RAD;
    this.shoulderPivot.rotation.z = -(angles.shoulder - 90) * DEG2RAD;
    this.elbowPivot.rotation.z = -(angles.elbow - 90) * DEG2RAD;
    this.wristPivot.rotation.z = -(angles.wrist - 90) * DEG2RAD;

    // Gripper: map 0..180 (safe 20..95) to symmetric jaw aperture
    const openRatio = Math.max(0, Math.min(1.5, (angles.gripper - 15) / 80));
    const offsetZ = 0.045 + openRatio * 0.125;
    const splayX = openRatio * 0.24;

    this.leftJawPivot.position.set(0, 0.04, offsetZ);
    this.leftJawPivot.rotation.x = splayX;

    this.rightJawPivot.position.set(0, 0.04, -offsetZ);
    this.rightJawPivot.rotation.x = -splayX;

    this.armRoot.updateMatrixWorld(true);
    this.tipMarker.getWorldPosition(this.tipWorldPos);
    this.onPoseUpdate({
      angles: { ...angles },
      tip: {
        x: Number((this.tipWorldPos.x * 10).toFixed(1)), // cm
        y: Number((this.tipWorldPos.y * 10).toFixed(1)),
        z: Number((this.tipWorldPos.z * 10).toFixed(1)),
      },
    });
  }

  _animate() {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(() => this._animate());

    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
    this.lastTime = now;

    if (!this.stopped) {
      const alpha = 1 - Math.exp(-24 * dt);
      let changed = false;
      for (const joint of JOINT_DEFINITIONS) {
        const id = joint.id;
        const diff = this.targetAngles[id] - this.currentAngles[id];
        if (Math.abs(diff) > 0.04) {
          this.currentAngles[id] += diff * alpha;
          changed = true;
        } else if (this.currentAngles[id] !== this.targetAngles[id]) {
          this.currentAngles[id] = this.targetAngles[id];
          changed = true;
        }
      }
      if (changed) {
        this._applyJointAngles(this.currentAngles);
      }
    }

    this.controls?.update();
    this.renderer?.render(this.scene, this.camera);
  }

  resize() {
    if (!this.renderer || !this.camera || !this.container) return;
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  dispose() {
    this.disposed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver?.disconnect();
    this.controls?.dispose();
    this.renderer?.dispose();
  }
}
