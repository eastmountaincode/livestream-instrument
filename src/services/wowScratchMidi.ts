import { midiService } from './MidiService';

interface ScratchMidiCallbacks {
  onMove: (deltaSeconds: number, elapsedSeconds: number) => void;
  onDeviceChange: (name: string | null) => void;
  onMotorChange?: (on: boolean) => void;
  onCutChange?: (cut: boolean) => void;
  onSteadyForward?: () => void;
  onPlatterHold?: () => void;
}

const ticksPerTurn = 16384;
const secondsPerTurn = 1.8; // 60 / (33⅓ rpm)
const minimumMovement = 4;
const snapshotTimeoutMs = 1250; // The WOW repeats its entire position every 500 ms.

function isWow(input: { name?: string | null; manufacturer?: string | null }) {
  return /\bWOW(?:\s+MIDI\s+Controller|Ctrl|\s+Machine)\b/i.test(input.name ?? '')
    || /^headache\s*sound$/i.test(input.manufacturer ?? '');
}

// The firmware samples every 4 ms. USB can deliver several angle pairs with
// identical timestamps. Judge the motor over multiple samples, not one packet.
function trackMotor({ onMove, onSteadyForward, onPlatterHold }: ScratchMidiCallbacks) {
  let mode: 'unknown' | 'steady' | 'manual' = 'unknown';
  let distance = 0;
  let windowStart: number | undefined;
  let samples = 0;
  let regularCadence = false;
  let lastMovement = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const windowMs = 40;
  const holdMs = 72;

  function clearWindow() {
    distance = samples = 0;
    windowStart = undefined;
  }

  function reset() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    mode = 'unknown';
    regularCadence = false;
    clearWindow();
  }

  function hold() {
    reset();
    onPlatterHold?.();
  }

  function checkHold() {
    timer = undefined;
    if (mode !== 'steady' || !regularCadence) return;
    const quiet = performance.now() - lastMovement;
    if (quiet < holdMs) timer = setTimeout(checkHold, holdMs - quiet);
    // A suspended/backgrounded page can resume with old MIDI in its queue.
    // A fresh encoder report will re-establish timing in that case.
    else if (quiet < 2 * holdMs) hold();
  }

  function move(delta: number, elapsed: number, time: number, confirmedMotor: boolean) {
    if (!onSteadyForward) { onMove(delta, elapsed); return; }
    lastMovement = performance.now();
    if (delta < 0) {
      if (mode === 'unknown' && windowStart !== undefined) {
        onMove(distance, Math.max(0, (time - windowStart) / 1000 - elapsed));
      }
      reset();
      mode = 'manual';
      onMove(delta, elapsed);
      return;
    }

    windowStart ??= time - elapsed * 1000;
    distance += delta;
    samples++;
    const span = time - windowStart;
    if (mode === 'manual') onMove(delta, elapsed);
    if (span < windowMs) return;
    regularCadence = samples >= 3 && span <= 100;
    const speed = distance / (span / 1000);
    const tolerance = mode === 'steady' ? 0.23 : 0.16;
    if (Math.abs(speed - 1) <= tolerance) {
      if (mode !== 'steady') onSteadyForward();
      mode = 'steady';
      if (confirmedMotor && onPlatterHold && regularCadence && timer === undefined) timer = setTimeout(checkHold, holdMs);
    } else {
      // 1x playback already covered the preceding window in steady mode.
      if (mode === 'unknown') onMove(distance, span / 1000);
      else if (mode === 'steady') onMove(delta, elapsed);
      mode = 'manual';
    }
    clearWindow();
  }

  function still(timeSinceMovement: number) {
    if (mode === 'steady' && timeSinceMovement >= holdMs) hold();
    else if (mode === 'unknown' && windowStart !== undefined && timeSinceMovement >= holdMs) {
      onMove(distance, windowMs / 1000);
      reset();
      mode = 'manual';
    }
  }
  return { move, still, reset };
}

/** Install only on the scratch route. The caller requests MIDI access with midiService.init(). */
export function attachWowScratchMidi(callbacks: ScratchMidiCallbacks) {
  const { onDeviceChange, onMotorChange, onMove, onCutChange } = callbacks;
  const motion = trackMotor(callbacks);
  let inputId: string | null | undefined;
  let high: number | undefined;
  let highAt = 0;
  let previous: number | undefined;
  let movedAt = 0;
  let seenAt = 0;
  let motor: boolean | undefined;
  let cut: boolean | undefined;
  let lastTickChange = 0;

  function clearController() {
    motion.reset();
    if (cut) onCutChange?.(false);
    previous = high = motor = cut = undefined;
  }

  function refresh() {
    const inputs = midiService.getInputs().filter(isWow);
    const selected = inputs.find(input => input.id === inputId) ?? inputs[0];
    const nextId = selected?.id ?? null;
    if (nextId === inputId) return;
    inputId = nextId;
    clearController();
    onDeviceChange(selected?.name ?? null);
  }

  const release = midiService.captureInput((input, event) => {
    if (input.id !== inputId) return isWow(input);
    const data = event.data;
    // Keep this controller's CC1, pitch bend and buttons out of the main synth.
    if (!data || data.length !== 3 || data[0] !== 0xb0) return true;
    const cc = data[1], value = data[2], now = event.timeStamp;
    if (cc === 20 || cc === 102) {
      const on = value > 0;
      if (on !== motor) {
        // A subscriber can receive hundreds of angle changes before its first
        // motor snapshot. Keep a steady classification once rotation is confirmed.
        if (motor !== undefined || !on) motion.reset();
        motor = on;
        onMotorChange?.(on);
      }
    } else if (cc === 22 || cc === 104) {
      // Raw/performance profiles send the same calibrated end-stop bitmask.
      // This deck cuts at the left stop. Travel and the right stop both sound.
      const left = (value & 1) !== 0;
      if (cut !== left) {
        cut = left;
        onCutChange?.(cut);
      }
    } else if (cc === 16) {
      high = value;
      highAt = now;
    } else if (cc === 48 && high !== undefined) {
      const ticks = (high << 7) | value;
      high = undefined;
      if (now < highAt || now - highAt > 100) return true;
      if (previous === undefined || now < seenAt || now - seenAt > snapshotTimeoutMs) {
        previous = ticks;
        seenAt = movedAt = lastTickChange = now;
        motion.reset();
        return true;
      }
      seenAt = now;
      // Clockwise decreases the encoder count. The signed shortest arc also
      // handles zero crossings. Keep the anchor across tiny stationary jitter.
      const halfTurn = ticksPerTurn / 2;
      const delta = ((previous - ticks + ticksPerTurn + halfTurn) % ticksPerTurn) - halfTurn;
      if (Math.abs(delta) >= minimumMovement && Math.abs(delta) !== halfTurn) {
        const elapsed = (now - movedAt) / 1000;
        previous = ticks;
        movedAt = lastTickChange = now;
        const seconds = delta * secondsPerTurn / ticksPerTurn;
        if (motor !== false) motion.move(seconds, elapsed, now, motor === true);
        else onMove(seconds, elapsed);
      } else if (Math.abs(delta) === halfTurn) {
        // At exactly half a revolution the sign is ambiguous. Reacquire position.
        previous = ticks;
        movedAt = lastTickChange = now;
        motion.reset();
      } else {
        if (motor) motion.still(now - lastTickChange);
        if (delta === 0) movedAt = now;
      }
    }
    return true;
  });
  const unsubscribe = midiService.onChange(refresh);
  refresh();
  return () => {
    unsubscribe();
    release();
    clearController();
  };
}
