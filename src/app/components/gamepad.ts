// Xbox (or any standard-mapping) controller for the walkthrough, in the regular view and in VR.
// Left stick walks, right stick looks, A examines, Y jumps, B crouches (backs out of VR),
// either stick click or the right trigger runs. Analog: a half-pushed stick is a half-speed step.

const DEAD = 0.18;          // stick dead zone, radial
const TURN_RATE = 2.4;      // rad/s at full right-stick deflection
const TRIGGER = 0.4;        // how far the right trigger goes before it counts as a press

export interface PadState {
  /** Forward and strafe, -1..1 (forward positive, right positive). */
  f: number;
  s: number;
  /** Look rates in rad/s: yaw positive turns left, pitch positive looks up. */
  yaw: number;
  pitch: number;
  /** One-frame presses. */
  press: boolean;
  jump: boolean;
  back: boolean;
  /** Held. */
  run: boolean;
  crouch: boolean;
}

export interface GamepadInput {
  poll: () => PadState;
}

const NONE: PadState = { f: 0, s: 0, yaw: 0, pitch: 0, press: false, jump: false, back: false, run: false, crouch: false };

// Radial dead zone, rescaled so the stick still starts from 0 at the edge of it.
function stick(x: number, y: number): [number, number] {
  const m = Math.hypot(x, y);
  if (m < DEAD) return [0, 0];
  const k = Math.min(1, (m - DEAD) / (1 - DEAD)) / m;
  return [x * k, y * k];
}

export function createGamepadInput(): GamepadInput {
  let wasA = false, wasY = false, wasB = false;
  return {
    poll() {
      const gp = typeof navigator !== 'undefined' ? navigator.getGamepads?.().find(g => g && g.connected) : null;
      if (!gp) { wasA = wasY = wasB = false; return NONE; }
      const [lx, ly] = stick(gp.axes[0] ?? 0, gp.axes[1] ?? 0);
      const [rx, ry] = stick(gp.axes[2] ?? 0, gp.axes[3] ?? 0);
      const a = !!gp.buttons[0]?.pressed;
      const b = !!gp.buttons[1]?.pressed;
      const y = !!gp.buttons[3]?.pressed;
      const state: PadState = {
        f: -ly,
        s: lx,
        yaw: -rx * TURN_RATE,
        pitch: -ry * TURN_RATE * 0.7,
        press: a && !wasA,
        jump: y && !wasY,
        back: b && !wasB,
        run: !!gp.buttons[10]?.pressed || !!gp.buttons[11]?.pressed || (gp.buttons[7]?.value ?? 0) > TRIGGER,
        crouch: b,
      };
      wasA = a; wasY = y; wasB = b;
      return state;
    },
  };
}
