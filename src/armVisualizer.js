import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { JOINT_DEFINITIONS, getDefaultAngles } from './armConfig.js';

const DEG2RAD = Math.PI / 180;

// Link lengths in scene units (1 unit ≈ 10 cm for clean proportions)
const LINK_DIMS = {
  baseHeight: 0.56,
  turretHeight: 0.14,
  shoulderOffsetY: 0.36,
  upperArmLength: 1.46,
  forearmLength: 1.26,
  wristLength: 0.24,
  gripperLength: 0.68,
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
    this.scene.fog = new THREE.FogExp2('#fef6eb', 0.022);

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
    const hemi = new THREE.HemisphereLight('#fffbf5', '#fde6c4', 1.15);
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

    const rimLight = new THREE.DirectionalLight('#fb923c', 0.55);
    rimLight.position.set(-4.5, 3.0, -3.5);
    this.scene.add(rimLight);

    const skyFill = new THREE.DirectionalLight('#93c5fd', 0.5);
    skyFill.position.set(3.0, 2.0, -4.0);
    this.scene.add(skyFill);
  }

  _addEnvironment() {
    // Worktable floor
    const floorGeo = new THREE.CylinderGeometry(5.5, 5.5, 0.06, 48);
    const floorMat = new THREE.MeshStandardMaterial({
      color: '#fffaf2',
      roughness: 0.85,
      metalness: 0.06,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.position.y = -0.03;
    floor.receiveShadow = true;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(10, 20, '#e2c9a6', '#f4e6d2');
    grid.position.y = 0.002;
    this.scene.add(grid);

    // Protractor ring around base pedestal showing forward (+X = 90 deg)
    const ringGeo = new THREE.RingGeometry(0.92, 0.98, 48);
    const ringMat = new THREE.MeshBasicMaterial({
      color: '#ea580c',
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.4,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.005;
    this.scene.add(ring);

    // Tick marks every 15 degrees from 0 to 180 on the worktable
    const tickMat = new THREE.MeshBasicMaterial({ color: '#d97706' });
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

  _createPrintedArmLink(length, rBottom, rTop, depth, { blueMat, pocketMat, screwMat, accentColor }) {
    const group = new THREE.Group();

    // Tapered rounded stadium silhouette in XY (exact tangent arc angles, CCW)
    const shape = new THREE.Shape();
    const dx = rBottom - rTop;
    const dist = Math.max(Math.abs(dx) + 0.001, Math.hypot(dx, length));
    const tangentOffset = Math.asin(Math.max(-0.95, Math.min(0.95, dx / dist)));

    shape.absarc(0, 0, rBottom, Math.PI - tangentOffset, Math.PI * 2 + tangentOffset, false);
    shape.absarc(0, length, rTop, tangentOffset, Math.PI - tangentOffset, false);
    shape.closePath();

    const bodyGeo = new THREE.ExtrudeGeometry(shape, {
      depth,
      bevelEnabled: true,
      bevelThickness: 0.022,
      bevelSize: 0.018,
      bevelSegments: 3,
      curveSegments: 22,
    });
    bodyGeo.translate(0, 0, -depth / 2);

    const body = new THREE.Mesh(bodyGeo, blueMat);
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);

    // Recessed servo pocket cutout on front/back faces at base hub
    const pocketW = rBottom * 1.05;
    const pocketH = rBottom * 1.15;
    const pocketGeo = new THREE.BoxGeometry(pocketW, pocketH, 0.035);
    const crossH = new THREE.BoxGeometry(pocketW * 0.42, 0.018, 0.042);
    const crossV = new THREE.BoxGeometry(0.018, pocketW * 0.42, 0.042);

    for (const side of [-1, 1]) {
      const pocket = new THREE.Mesh(pocketGeo, pocketMat);
      pocket.position.set(0, rBottom * 0.12, side * (depth / 2 + 0.008));
      group.add(pocket);

      const hBar = new THREE.Mesh(crossH, screwMat);
      hBar.position.set(0, 0, side * (depth / 2 + 0.01));
      group.add(hBar);

      const vBar = new THREE.Mesh(crossV, screwMat);
      vBar.position.set(0, 0, side * (depth / 2 + 0.01));
      group.add(vBar);
    }

    // Subtle colored joint ring around hub so HUD joint colors stay matched
    const ringGeo = new THREE.TorusGeometry(rBottom * 0.72, 0.014, 10, 28);
    const ringMat = new THREE.MeshStandardMaterial({
      color: accentColor,
      emissive: accentColor,
      emissiveIntensity: 0.25,
      roughness: 0.35,
    });
    for (const side of [-1, 1]) {
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.set(0, 0, side * (depth / 2 + 0.022));
      group.add(ring);
    }

    return group;
  }

  _createGearMesh(radius, thickness, teeth, mat, screwMat) {
    const group = new THREE.Group();
    const shape = new THREE.Shape();
    const outerR = radius;
    const innerR = radius * 0.82;
    const step = (Math.PI * 2) / teeth;

    for (let i = 0; i < teeth; i++) {
      const a0 = i * step;
      const a1 = a0 + step * 0.28;
      const a2 = a0 + step * 0.55;
      const a3 = a0 + step * 0.82;
      if (i === 0) {
        shape.moveTo(Math.cos(a0) * innerR, Math.sin(a0) * innerR);
      } else {
        shape.lineTo(Math.cos(a0) * innerR, Math.sin(a0) * innerR);
      }
      shape.lineTo(Math.cos(a1) * outerR, Math.sin(a1) * outerR);
      shape.lineTo(Math.cos(a2) * outerR, Math.sin(a2) * outerR);
      shape.lineTo(Math.cos(a3) * innerR, Math.sin(a3) * innerR);
    }
    shape.closePath();

    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: thickness,
      bevelEnabled: false,
    });
    geo.translate(0, 0, -thickness / 2);

    const gear = new THREE.Mesh(geo, mat);
    gear.castShadow = true;
    group.add(gear);

    const screw = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, thickness + 0.025, 12), screwMat);
    screw.rotation.x = Math.PI / 2;
    group.add(screw);

    return group;
  }

  _createCurvedFinger(sideSign, tipMat, linkMat, screwMat) {
    const fingerGroup = new THREE.Group();

    // White upper linkage bar
    const barGeo = new THREE.BoxGeometry(0.055, 0.24, 0.055);
    const bar = new THREE.Mesh(barGeo, linkMat);
    bar.position.set(0, 0.11, 0);
    bar.castShadow = true;
    fingerGroup.add(bar);

    // Curved deep-blue 3D-printed pincer tip (CCW profile; mirrored via Y rotation for left side)
    const tipShape = new THREE.Shape();
    tipShape.moveTo(-0.028, 0);
    tipShape.lineTo(0.028, 0);
    tipShape.quadraticCurveTo(0.04, 0.16, -0.026, 0.34);
    tipShape.lineTo(-0.056, 0.32);
    tipShape.quadraticCurveTo(-0.002, 0.16, -0.028, 0);
    tipShape.closePath();

    const tipGeo = new THREE.ExtrudeGeometry(tipShape, {
      depth: 0.065,
      bevelEnabled: true,
      bevelThickness: 0.008,
      bevelSize: 0.008,
      bevelSegments: 2,
      curveSegments: 14,
    });
    tipGeo.translate(0, 0, -0.0325);

    const tip = new THREE.Mesh(tipGeo, tipMat);
    tip.position.set(0, 0.21, 0);
    if (sideSign < 0) {
      tip.rotation.y = Math.PI;
    }
    tip.castShadow = true;
    fingerGroup.add(tip);

    // Secondary parallel linkage bar along back face of finger
    const backBar = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.22, 0.03), linkMat);
    backBar.position.set(-0.025 * sideSign, 0.11, -0.06);
    backBar.castShadow = true;
    fingerGroup.add(backBar);

    // Metallic pivot screw at finger joint
    const screw = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.08, 12), screwMat);
    screw.rotation.x = Math.PI / 2;
    screw.position.set(0, 0.22, 0);
    fingerGroup.add(screw);

    return fingerGroup;
  }

  _buildRoboticArm() {
    const colors = this._makeJointColors();
    this.armRoot = new THREE.Group();
    this.scene.add(this.armRoot);

    const whitePrintMat = new THREE.MeshStandardMaterial({
      color: '#f3f5f8',
      roughness: 0.52,
      metalness: 0.06,
    });
    const flangeMat = new THREE.MeshStandardMaterial({
      color: '#e8ecf2',
      roughness: 0.56,
      metalness: 0.06,
    });
    const bluePrintMat = new THREE.MeshStandardMaterial({
      color: '#1664ff',
      roughness: 0.4,
      metalness: 0.08,
    });
    const bluePocketMat = new THREE.MeshStandardMaterial({
      color: '#0a369d',
      roughness: 0.65,
      metalness: 0.05,
    });
    const gripperTipMat = new THREE.MeshStandardMaterial({
      color: '#2418db',
      roughness: 0.36,
      metalness: 0.12,
    });
    const screwMat = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.25,
      metalness: 0.88,
    });
    const holeMat = new THREE.MeshStandardMaterial({
      color: '#94a3b8',
      roughness: 0.7,
    });

    // 0. Fixed White 3D-Printed Base Pedestal with Mounting Flange
    const flange = new THREE.Mesh(
      new THREE.CylinderGeometry(0.76, 0.78, 0.055, 36),
      flangeMat
    );
    flange.position.y = 0.0275;
    flange.castShadow = true;
    flange.receiveShadow = true;
    this.armRoot.add(flange);

    for (let i = 0; i < 4; i++) {
      const angle = (i * Math.PI) / 2 + Math.PI / 4;
      const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.06, 12), holeMat);
      hole.position.set(Math.cos(angle) * 0.67, 0.028, Math.sin(angle) * 0.67);
      this.armRoot.add(hole);
    }

    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.56, 0.57, LINK_DIMS.baseHeight - 0.05, 36),
      whitePrintMat
    );
    pedestal.position.y = 0.05 + (LINK_DIMS.baseHeight - 0.05) / 2;
    pedestal.castShadow = true;
    pedestal.receiveShadow = true;
    this.armRoot.add(pedestal);

    // Subtle glowing base indicator ring (J1)
    const baseRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.575, 0.016, 10, 36),
      new THREE.MeshStandardMaterial({
        color: colors.base,
        emissive: colors.base,
        emissiveIntensity: 0.3,
      })
    );
    baseRing.rotation.x = Math.PI / 2;
    baseRing.position.y = LINK_DIMS.baseHeight - 0.01;
    this.armRoot.add(baseRing);

    // 1. Base Joint Pivot (J1: Blue Rotating Turret Cap & Shoulder Saddle)
    this.basePivot = new THREE.Group();
    this.basePivot.position.y = LINK_DIMS.baseHeight;
    this.armRoot.add(this.basePivot);

    const turretCap = new THREE.Mesh(
      new THREE.CylinderGeometry(0.58, 0.59, LINK_DIMS.turretHeight, 36),
      bluePrintMat
    );
    turretCap.position.y = LINK_DIMS.turretHeight / 2;
    turretCap.castShadow = true;
    turretCap.receiveShadow = true;
    this.basePivot.add(turretCap);

    // Front yaw indicator notch on turret rim
    const pointer = new THREE.Mesh(
      new THREE.ConeGeometry(0.06, 0.16, 12),
      new THREE.MeshStandardMaterial({
        color: colors.base,
        emissive: colors.base,
        emissiveIntensity: 0.35,
      })
    );
    pointer.rotation.z = -Math.PI / 2;
    pointer.position.set(0.62, 0.07, 0);
    this.basePivot.add(pointer);

    // Molded blue shoulder mounting housing rising from turret cap
    const saddle = this._createPrintedArmLink(LINK_DIMS.shoulderOffsetY - 0.08, 0.3, 0.25, 0.38, {
      blueMat: bluePrintMat,
      pocketMat: bluePocketMat,
      screwMat,
      accentColor: colors.base,
    });
    saddle.position.y = LINK_DIMS.turretHeight + 0.04;
    this.basePivot.add(saddle);

    // 2. Shoulder Joint Pivot (J2: Pitch around Z)
    this.shoulderPivot = new THREE.Group();
    this.shoulderPivot.position.y = LINK_DIMS.turretHeight + LINK_DIMS.shoulderOffsetY;
    this.basePivot.add(this.shoulderPivot);

    this.shoulderPivot.add(
      this._createPrintedArmLink(LINK_DIMS.upperArmLength, 0.25, 0.21, 0.32, {
        blueMat: bluePrintMat,
        pocketMat: bluePocketMat,
        screwMat,
        accentColor: colors.shoulder,
      })
    );

    // 3. Elbow Joint Pivot (J3: Pitch around Z)
    this.elbowPivot = new THREE.Group();
    this.elbowPivot.position.y = LINK_DIMS.upperArmLength;
    this.shoulderPivot.add(this.elbowPivot);

    this.elbowPivot.add(
      this._createPrintedArmLink(LINK_DIMS.forearmLength, 0.22, 0.18, 0.28, {
        blueMat: bluePrintMat,
        pocketMat: bluePocketMat,
        screwMat,
        accentColor: colors.elbow,
      })
    );

    // 4. Wrist Joint Pivot (J4: Pitch around Z)
    this.wristPivot = new THREE.Group();
    this.wristPivot.position.y = LINK_DIMS.forearmLength;
    this.elbowPivot.add(this.wristPivot);

    this.wristPivot.add(
      this._createPrintedArmLink(LINK_DIMS.wristLength, 0.18, 0.15, 0.24, {
        blueMat: bluePrintMat,
        pocketMat: bluePocketMat,
        screwMat,
        accentColor: colors.wrist,
      })
    );

    // 5. White & Royal-Blue Geared Parallel Gripper (J5)
    this.gripperMount = new THREE.Group();
    this.gripperMount.position.y = LINK_DIMS.wristLength + 0.02;
    this.wristPivot.add(this.gripperMount);

    // White 3D-printed gripper palm housing
    const palm = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.16), whitePrintMat);
    palm.position.y = 0.08;
    palm.castShadow = true;
    this.gripperMount.add(palm);

    // Accent ring at gripper base
    const gripRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.095, 0.013, 10, 24),
      new THREE.MeshStandardMaterial({
        color: colors.gripper,
        emissive: colors.gripper,
        emissiveIntensity: 0.25,
      })
    );
    gripRing.position.set(0, 0.06, 0.085);
    this.gripperMount.add(gripRing);

    // Left & right meshed spur gears + parallel curved pincers (opening along X)
    this.leftJawPivot = new THREE.Group();
    this.leftJawPivot.position.set(-0.085, 0.16, 0);
    this.gripperMount.add(this.leftJawPivot);

    this.rightJawPivot = new THREE.Group();
    this.rightJawPivot.position.set(0.085, 0.16, 0);
    this.gripperMount.add(this.rightJawPivot);

    this.leftGearMesh = this._createGearMesh(0.085, 0.07, 14, whitePrintMat, screwMat);
    this.leftJawPivot.add(this.leftGearMesh);
    this.leftJawPivot.add(this._createCurvedFinger(-1, gripperTipMat, whitePrintMat, screwMat));

    this.rightGearMesh = this._createGearMesh(0.085, 0.07, 14, whitePrintMat, screwMat);
    this.rightGearMesh.rotation.z = Math.PI / 14; // Interleave gear teeth
    this.rightJawPivot.add(this.rightGearMesh);
    this.rightJawPivot.add(this._createCurvedFinger(1, gripperTipMat, whitePrintMat, screwMat));

    // End-effector marker for live FK coordinate readout
    this.tipMarker = new THREE.Object3D();
    this.tipMarker.position.set(0, 0.66, 0);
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

    // Gripper: map 0..180 (safe 20..95) to symmetric geared jaw aperture in XY plane
    const openRatio = Math.max(0, Math.min(1.5, (angles.gripper - 15) / 80));
    const splayZ = openRatio * 0.42;

    this.leftJawPivot.rotation.z = splayZ;
    this.rightJawPivot.rotation.z = -splayZ;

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
