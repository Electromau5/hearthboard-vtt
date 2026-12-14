import * as THREE from 'three';
import type { HandLandmarker } from '@mediapipe/tasks-vision';

// The phone's rear camera sees your hand; MediaPipe finds its 21 joints; a ghost hand is drawn in
// front of the eyes, moving as yours does. A pinch examines, a fist walks. The model and its wasm
// are served from /public/mediapipe (see scripts/setup-hand-tracking.sh).

const WASM = '/mediapipe/wasm';
const MODEL = '/mediapipe/hand_landmarker.task';
const EVERY_MS = 50;                       // ~20 detections a second: the eyes' render needs the rest
const HFOV = THREE.MathUtils.degToRad(60); // a phone's rear camera, landscape
const ASPECT = 3 / 4;                      // the 640x480 frame
const PINCH_ON = 0.28;                     // thumb tip to index tip, in hand sizes
const PINCH_OFF = 0.4;
const FIST_ON = 1.2;                       // mean fingertip to wrist, in hand sizes (open is ~1.8)
const FIST_OFF = 1.45;
const CENTER_R = 0.3;                      // how near the middle of the view counts as on the dot, in screen heights
const ndc = new THREE.Vector3();

// Bones between the 21 landmarks: palm, then thumb and the four fingers.
const BONES: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

export interface HandState {
  /** A hand is in view. */
  seen: boolean;
  pinched: boolean;
  /** True only on the update that saw the pinch close. */
  pinchStarted: boolean;
  fist: boolean;
  /** The hand's turn about the camera's axis, in radians (clockwise as you see it is up). Wraps at ±π. */
  roll: number;
  /** Where the middle of the hand is in the camera's view, 0..1 from the left and from the top. */
  x: number;
  y: number;
  /** Some part of the hand is over the dot in the middle of the view. */
  onCenter: boolean;
}

export interface HandRig {
  readonly active: boolean;
  /** The index fingertip, in the camera's own space (metres in front of the eye). */
  readonly tip: THREE.Vector3;
  /** Ask for the camera and load the model. Resolves to an error message, or null. */
  start: () => Promise<string | null>;
  stop: () => void;
  /** Call every frame with performance.now(); it detects at its own pace. */
  update: (nowMs: number) => HandState;
}

export function createHandRig(camera: THREE.Camera): HandRig {
  const group = new THREE.Group();
  group.visible = false;
  camera.add(group);

  // A ghost: always drawn over the level, never clipped by its walls.
  const mat = new THREE.MeshBasicMaterial({ color: 0xe6d3a8, transparent: true, opacity: 0.8, depthTest: false });
  const joints = Array.from({ length: 21 }, () => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.009, 8, 6), mat);
    m.renderOrder = 999;
    m.frustumCulled = false;
    group.add(m);
    return m;
  });
  const boneGeo = new THREE.CylinderGeometry(0.004, 0.004, 1, 6);
  const bones = BONES.map(() => {
    const m = new THREE.Mesh(boneGeo, mat);
    m.renderOrder = 999;
    m.frustumCulled = false;
    group.add(m);
    return m;
  });

  let stream: MediaStream | null = null;
  let video: HTMLVideoElement | null = null;
  let landmarker: HandLandmarker | null = null;
  let active = false;
  let lastAt = 0;
  let lastVideoTime = -1;
  const state: HandState = { seen: false, pinched: false, pinchStarted: false, fist: false, roll: 0, x: 0.5, y: 0.5, onCenter: false };

  const p = THREE.Vector3;
  const pts = Array.from({ length: 21 }, () => new p());
  const up = new THREE.Vector3(0, 1, 0);
  const dir = new THREE.Vector3();

  const rig: HandRig = {
    get active() { return active; },
    get tip() { return pts[8]; },

    async start() {
      if (active) return null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: 640, height: 480 }, audio: false });
      } catch {
        return 'Camera access was refused. Allow it in the browser settings, then try again.';
      }
      video = document.createElement('video');
      video.playsInline = true;
      video.muted = true;
      video.srcObject = stream;
      try { await video.play(); } catch { /* the first frame arrives anyway */ }
      try {
        const { FilesetResolver, HandLandmarker } = await import('@mediapipe/tasks-vision');
        const files = await FilesetResolver.forVisionTasks(WASM);
        const make = (delegate: 'GPU' | 'CPU') => HandLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: MODEL, delegate },
          runningMode: 'VIDEO',
          numHands: 1,
        });
        landmarker = await make('GPU').catch(() => make('CPU'));
      } catch {
        rig.stop();
        return 'Could not load the hand model. Run scripts/setup-hand-tracking.sh and redeploy.';
      }
      active = true;
      return null;
    },

    stop() {
      active = false;
      group.visible = false;
      landmarker?.close();
      landmarker = null;
      stream?.getTracks().forEach(t => t.stop());
      stream = null;
      video = null;
      state.seen = state.pinched = state.fist = state.pinchStarted = state.onCenter = false;
    },

    update(nowMs) {
      state.pinchStarted = false;
      if (!active || !landmarker || !video || nowMs - lastAt < EVERY_MS) return state;
      lastAt = nowMs;
      if (video.readyState < 2 || video.currentTime === lastVideoTime) return state;
      lastVideoTime = video.currentTime;

      const lm = landmarker.detectForVideo(video, nowMs).landmarks[0];
      if (!lm) {
        group.visible = false;
        state.seen = state.pinched = state.fist = state.onCenter = false;
        return state;
      }

      // Hand size in the frame (wrist to the middle knuckle) tells how far it is: big is close.
      const size = Math.max(0.02, Math.hypot(lm[0].x - lm[9].x, lm[0].y - lm[9].y));
      const d = THREE.MathUtils.clamp(0.065 / size, 0.25, 0.8);
      const span = 2 * Math.tan(HFOV / 2) * d;
      lm.forEach((l, i) => pts[i].set((l.x - 0.5) * span, -(l.y - 0.5) * span * ASPECT, -d - l.z * span));
      joints.forEach((m, i) => m.position.copy(pts[i]));
      BONES.forEach(([a, b], i) => {
        const m = bones[i];
        dir.subVectors(pts[b], pts[a]);
        const len = dir.length();
        m.position.addVectors(pts[a], pts[b]).multiplyScalar(0.5);
        m.scale.set(1, Math.max(len, 1e-4), 1);
        m.quaternion.setFromUnitVectors(up, dir.divideScalar(Math.max(len, 1e-4)));
      });
      group.visible = true;
      state.seen = true;

      const pinch = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / size;
      const wasPinched = state.pinched;
      state.pinched = wasPinched ? pinch < PINCH_OFF : pinch < PINCH_ON;
      state.pinchStarted = state.pinched && !wasPinched;

      const tips = [8, 12, 16, 20].reduce((s, i) => s + Math.hypot(lm[i].x - lm[0].x, lm[i].y - lm[0].y), 0) / 4 / size;
      state.fist = state.fist ? tips < FIST_OFF : tips < FIST_ON;
      // Index knuckle to little-finger knuckle: it turns as the wrist twists.
      state.roll = Math.atan2(lm[17].y - lm[5].y, lm[17].x - lm[5].x);
      state.x = lm[9].x;
      state.y = lm[9].y;
      // Over the dot: any joint of the ghost hand, seen through the game's own camera, lands near the middle of the screen.
      const aspect = (camera as THREE.PerspectiveCamera).aspect || 1;
      state.onCenter = pts.some(p => {
        ndc.copy(p).applyMatrix4(camera.projectionMatrix);
        return ndc.z < 1 && Math.hypot(ndc.x * aspect, ndc.y) < CENTER_R;
      });
      return state;
    },
  };
  return rig;
}
