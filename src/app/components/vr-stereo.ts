import * as THREE from 'three';

// Cardboard-style VR for iPhone Safari, which has no WebXR: the scene is drawn once per eye,
// the two images are barrel-distorted for the holder's lenses, and the phone's gyroscope
// turns the head. Three.js only; nothing here knows about the level.

const IPD = 0.064;          // metres between the eyes; level units are metres
const EYE_FOV = 90;         // vertical, degrees, per eye (the lens crops the rest)
const K1 = 0.34;            // Cardboard v2 distortion coefficients
const K2 = 0.55;
const FIT = 0.75;           // scales the eye image so the distorted edge just reaches the source edge
const TAP_MS = 250;         // shorter than this is a tap (interact); longer is walking
const DEAD = 0.35;          // gamepad stick dead zone

interface MotionPermission { requestPermission?: () => Promise<'granted' | 'denied'> }
interface WakeLockLike { release: () => Promise<void> }

const VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const FRAG = /* glsl */ `
  uniform sampler2D tL;
  uniform sampler2D tR;
  uniform float aspect;
  uniform float focus;
  varying vec2 vUv;
  void main() {
    bool left = vUv.x < 0.5;
    vec2 e = vec2(left ? vUv.x * 2.0 : (vUv.x - 0.5) * 2.0, vUv.y);
    vec2 p = (e - 0.5) * 2.0;
    p.x *= aspect;
    vec2 q = p * ${FIT.toFixed(3)};
    float r2 = dot(q, q);
    vec2 s = q * (1.0 + ${K1.toFixed(3)} * r2 + ${K2.toFixed(3)} * r2 * r2);
    s.x /= aspect;
    vec2 uv = s * 0.5 + 0.5;
    vec4 c = vec4(0.0, 0.0, 0.0, 1.0);
    // (Samplers cannot go through ?: in GLSL ES, so pick the eye with a branch.)
    if (uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) {
      if (left) c = texture2D(tL, uv);
      else c = texture2D(tR, uv);
    }
    gl_FragColor = c;
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    // The reticle: white, amber while something can be examined.
    float d = length(p);
    float dotMask = smoothstep(0.024, 0.018, d);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, mix(vec3(1.0), vec3(1.0, 0.75, 0.25), focus), dotMask * 0.9);
  }
`;

const zee = new THREE.Vector3(0, 0, 1);
const q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5)); // camera looks out the back of the phone
const euler = new THREE.Euler();
const q0 = new THREE.Quaternion();

export interface VrTouchHooks {
  walk: (on: boolean) => void;
  tap: () => void;
  exit: () => void;
}

export interface VrRig {
  readonly active: boolean;
  /** Ask for motion access, go full screen and start head tracking. Resolves to an error message, or null. */
  enter: (gameYaw: number) => Promise<string | null>;
  exit: () => void;
  /** Where the head points, in the level's own yaw/pitch/roll; null when not in VR. */
  pose: () => { yaw: number; pitch: number; roll: number } | null;
  /** Gamepad: -1/0/1 forward and strafe, a turn rate in rad/s, and the A button's press. */
  pad: () => { f: number; s: number; turn: number; press: boolean; back: boolean };
  /** Turn the head's zero (the pad's right stick, since the phone cannot be turned by hand). */
  turn: (rad: number) => void;
  render: (scene: THREE.Scene, camera: THREE.PerspectiveCamera, focused: boolean) => void;
  bindTouch: (target: HTMLElement, hooks: VrTouchHooks) => () => void;
  dispose: () => void;
}

export function createVrRig(renderer: THREE.WebGLRenderer, mount: HTMLElement): VrRig {
  let active = false;
  let yawOffset = 0;
  let sampled = false;
  const head = new THREE.Quaternion();
  const headEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  let wake: WakeLockLike | null = null;
  let savedPixelRatio = 1;
  let savedStyle = '';

  const onOrient = (e: DeviceOrientationEvent) => {
    if (e.alpha === null || e.beta === null || e.gamma === null) return;
    const orient = THREE.MathUtils.degToRad((screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation) || 0);
    euler.set(THREE.MathUtils.degToRad(e.beta), THREE.MathUtils.degToRad(e.alpha), -THREE.MathUtils.degToRad(e.gamma), 'YXZ');
    head.setFromEuler(euler).multiply(q1).multiply(q0.setFromAxisAngle(zee, -orient));
    sampled = true;
  };

  // Offscreen: one render target per eye, and a quad that lays both on the screen, distorted.
  let tL: THREE.WebGLRenderTarget | null = null;
  let tR: THREE.WebGLRenderTarget | null = null;
  const material = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: { tL: { value: null }, tR: { value: null }, aspect: { value: 1 }, focus: { value: 0 } },
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(quad);
  const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const eyeCam = new THREE.PerspectiveCamera(EYE_FOV, 1, 0.05, 60);
  const size = new THREE.Vector2();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  const shift = new THREE.Vector3();

  // Half float keeps the lights' range for the tone mapping, but only where the phone can render to it;
  // otherwise an incomplete target draws nothing at all.
  const makeTarget = (w: number, h: number) => {
    const half = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
    return new THREE.WebGLRenderTarget(w, h, { type: half ? THREE.HalfFloatType : THREE.UnsignedByteType, samples: half ? 0 : 2 });
  };

  const rig: VrRig = {
    get active() { return active; },

    async enter(gameYaw) {
      if (active) return null;
      const DOE = (window as unknown as { DeviceOrientationEvent?: MotionPermission }).DeviceOrientationEvent;
      // Must be the first thing the tap does: iOS only asks inside a user gesture.
      if (typeof DOE?.requestPermission === 'function') {
        try {
          if ((await DOE.requestPermission()) !== 'granted') return 'Motion access was refused. Allow it in Safari settings, then try again.';
        } catch {
          return 'Could not ask for motion access (it needs https and a tap).';
        }
      }
      sampled = false;
      window.addEventListener('deviceorientation', onOrient);
      const deadline = performance.now() + 1500;
      while (!sampled && performance.now() < deadline) await new Promise(r => setTimeout(r, 50));
      if (!sampled) {
        window.removeEventListener('deviceorientation', onOrient);
        return 'No motion sensor found. Open this on a phone.';
      }
      headEuler.setFromQuaternion(head, 'YXZ');
      yawOffset = gameYaw - headEuler.y;

      savedStyle = mount.getAttribute('style') ?? '';
      mount.style.cssText = `${savedStyle};position:fixed;inset:0;z-index:100000;background:#000;touch-action:none`;
      savedPixelRatio = renderer.getPixelRatio();
      // Each eye gets half the screen, so the buffer must be at least the screen's own pixels or it is soft.
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      try { wake = await (navigator as unknown as { wakeLock?: { request: (t: 'screen') => Promise<WakeLockLike> } }).wakeLock?.request('screen') ?? null; } catch { wake = null; }
      try { await mount.requestFullscreen?.(); } catch { /* iPhone has no Fullscreen API; the home-screen app hides the bars */ }
      active = true;
      window.dispatchEvent(new Event('resize'));
      return null;
    },

    exit() {
      if (!active) return;
      active = false;
      window.removeEventListener('deviceorientation', onOrient);
      mount.setAttribute('style', savedStyle);
      renderer.setPixelRatio(savedPixelRatio);
      void wake?.release().catch(() => {});
      wake = null;
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      window.dispatchEvent(new Event('resize'));
    },

    pose() {
      if (!active) return null;
      headEuler.setFromQuaternion(head, 'YXZ');
      return { yaw: headEuler.y + yawOffset, pitch: headEuler.x, roll: headEuler.z };
    },

    pad() {
      const none = { f: 0, s: 0, turn: 0, press: false, back: false };
      if (!active) return none;
      const gp = navigator.getGamepads?.().find(Boolean);
      if (!gp) return none;
      const dig = (v: number) => (Math.abs(v) < DEAD ? 0 : Math.sign(v));
      const a = !!gp.buttons[0]?.pressed;
      const press = a && !padA;
      padA = a;
      const b = !!gp.buttons[1]?.pressed; // B backs out of VR
      const back = b && !padB;
      padB = b;
      return { back, f: -dig(gp.axes[1] ?? 0), s: dig(gp.axes[0] ?? 0), turn: Math.abs(gp.axes[2] ?? 0) < DEAD ? 0 : -(gp.axes[2] ?? 0) * 1.8, press };
    },

    turn(rad) { yawOffset += rad; },

    render(scene, camera, focused) {
      renderer.getDrawingBufferSize(size);
      const w = Math.max(2, size.x >> 1);
      const h = size.y;
      if (!tL || !tR || tL.width !== w || tL.height !== h) {
        tL?.dispose();
        tR?.dispose();
        tL = makeTarget(w, h);
        tR = makeTarget(w, h);
      }
      camera.updateMatrixWorld();
      camera.matrixWorld.decompose(pos, quat, scl);
      eyeCam.aspect = w / h;
      eyeCam.near = camera.near;
      eyeCam.far = camera.far;
      eyeCam.updateProjectionMatrix();
      // The shadow maps do not depend on the eye: draw them once.
      const shadows = renderer.shadowMap.autoUpdate;
      [-1, 1].forEach((side, i) => {
        eyeCam.quaternion.copy(quat);
        eyeCam.position.copy(pos).add(shift.set(side * IPD / 2, 0, 0).applyQuaternion(quat));
        eyeCam.updateMatrixWorld();
        renderer.shadowMap.autoUpdate = i === 0 ? shadows : false;
        renderer.setRenderTarget(i === 0 ? tL : tR);
        renderer.render(scene, eyeCam);
      });
      renderer.shadowMap.autoUpdate = shadows;
      renderer.setRenderTarget(null);
      material.uniforms.tL.value = tL.texture;
      material.uniforms.tR.value = tR.texture;
      material.uniforms.aspect.value = w / h;
      material.uniforms.focus.value = focused ? 1 : 0;
      renderer.render(quadScene, quadCam);
    },

    bindTouch(target, hooks) {
      let startedAt = 0;
      let timer = 0;
      let walking = false;
      const onStart = (e: TouchEvent) => {
        if (!active) return;
        e.preventDefault();
        window.clearTimeout(timer);
        if (e.touches.length >= 2) { // two fingers: back out to the normal page
          if (walking) hooks.walk(false);
          walking = false;
          hooks.exit();
          return;
        }
        startedAt = performance.now();
        timer = window.setTimeout(() => { walking = true; hooks.walk(true); }, TAP_MS);
      };
      const onEnd = (e: TouchEvent) => {
        if (!active) return;
        e.preventDefault();
        window.clearTimeout(timer);
        if (walking) { walking = false; hooks.walk(false); }
        else if (e.touches.length === 0 && performance.now() - startedAt < TAP_MS) hooks.tap();
      };
      target.addEventListener('touchstart', onStart, { passive: false });
      target.addEventListener('touchend', onEnd, { passive: false });
      target.addEventListener('touchcancel', onEnd, { passive: false });
      return () => {
        window.clearTimeout(timer);
        target.removeEventListener('touchstart', onStart);
        target.removeEventListener('touchend', onEnd);
        target.removeEventListener('touchcancel', onEnd);
      };
    },

    dispose() {
      rig.exit();
      tL?.dispose();
      tR?.dispose();
      material.dispose();
      quad.geometry.dispose();
    },
  };
  let padA = false;
  let padB = false;
  return rig;
}
