import { midiService } from './MidiService';

interface ScratchMidiCallbacks {
  onMove: (deltaSeconds: number, elapsedSeconds: number, velocity: number) => void;
  onPitchChange?: (rate: number) => void;
  onMessage?: (data: Uint8Array, time: number) => void;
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

// The factory control sends its full-resolution pitch as CC19/51 in both
// profiles. The performance pitch-bend message mirrors that same control.
function pitchRate(value: number) {
  const center = 8192;
  const deadband = 48; // Same center detent as the firmware pitch-bend output.
  if (value < center - deadband) return 0.5 + 0.5 * value / (center - deadband);
  if (value > center + deadband) return 1 + 0.5 * (value - center - deadband) / (16383 - center - deadband);
  return 1;
}

// Recover the encoder sampling period separately from USB delivery. A group
// of equal Web MIDI timestamps still represents successive physical samples.
function measurePlatterMotion() {
  let period = 0.004;
  let windowSeconds = 0;
  let count = 0;
  let velocity = 0;
  let time = 0;
  let position = 0;
  const groups: { time: number; position: number }[] = [];

  function restartSlope() {
    groups.length = 0;
    time = position = 0;
    groups.push({ time, position });
  }

  function reset() {
    period = 0.004;
    windowSeconds = count = velocity = 0;
    restartSlope();
  }

  function sample(delta: number, elapsed: number) {
    if (elapsed > 0.072) reset();
    else {
      windowSeconds += elapsed;
      count++;
      if (count >= 8 && windowSeconds >= 0.024) {
        const measured = Math.max(0.003, Math.min(0.05, windowSeconds / count));
        period += 0.5 * (measured - period);
        windowSeconds = count = 0;
      }
    }
    // An isolated/sparse report really can span a long interval. In the
    // dense stream, use the recovered device clock even on a 0 ms USB gap.
    const interval = elapsed > Math.max(0.030, period * 5) ? elapsed : period;
    const reversing = !velocity || Math.sign(velocity) !== Math.sign(delta);
    if (reversing) restartSlope();
    time += elapsed;
    position += delta;
    const last = groups[groups.length - 1];
    if (last.time === time) last.position = position;
    else groups.push({ time, position });

    // A timestamp can cover a whole USB burst. Its final encoder position
    // only becomes known when the next distinct timestamp starts.
    const end = groups[groups.length - 2];
    let speed = delta / interval;
    let timed = false;
    if (end) {
      while (groups.length > 3 && end.time - groups[1].time >= 0.032) groups.shift();
      const span = end.time - groups[0].time;
      if (span >= 0.012) {
        speed = (end.position - groups[0].position) / span;
        timed = true;
        // A short second slope detects deliberate accelerations while the
        // longer baseline averages USB jitter and encoder quantization.
        let i = groups.length - 3;
        while (i > 0 && end.time - groups[i].time < 0.010) i--;
        const shortSpan = end.time - groups[i].time;
        if (shortSpan >= 0.008) {
          const fast = (end.position - groups[i].position) / shortSpan;
          const departure = fast - speed;
          if (Math.abs(departure) > Math.abs(speed) * 0.24 && (delta / interval - speed) * departure > 0) speed = fast;
        }
      }
    }
    if (reversing) velocity = speed;
    else velocity += (1 - Math.exp(-interval / 0.005)) * (speed - velocity);
    return { velocity, interval, timed };
  }

  return { sample, reset };
}

// Distinguish the freely spinning motor from a hand-driven gesture. Playback
// runs on the audio clock at the knob's continuous speed while the motor is
// free; manual movement uses measured angle and speed, including reversals.
function trackMotor({ onMove, onSteadyForward, onPlatterHold }: ScratchMidiCallbacks) {
  let mode: 'unknown' | 'steady' | 'manual' = 'unknown';
  let distance = 0;
  let duration = 0;
  let samples = 0;
  let regularCadence = false;
  let lastMovement = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expected = 1;
  let measured = 1;
  let settlingFrom = 1;
  let pitchChangedAt = -Infinity;
  const holdMs = 48;

  function clearWindow() {
    distance = duration = samples = 0;
  }

  function reset() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    mode = 'unknown';
    regularCadence = false;
    pitchChangedAt = -Infinity;
    clearWindow();
  }

  function setPitch(rate: number, time: number) {
    if (rate !== expected) {
      // Allow the actual motor time to accelerate/decelerate after a knob
      // change. A backward movement always interrupts this allowance.
      settlingFrom = measured;
      pitchChangedAt = mode === 'steady' ? time : -Infinity;
      expected = rate;
    }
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
    else if (quiet < 2 * holdMs) hold();
  }

  function move(delta: number, elapsed: number, velocity: number, interval: number, timed: boolean, time: number, confirmedMotor: boolean) {
    if (!onSteadyForward) { onMove(delta, elapsed, velocity); return; }
    lastMovement = performance.now();
    if (delta < 0) {
      if (mode === 'unknown' && distance) onMove(distance, duration, distance / duration);
      reset();
      mode = 'manual';
      onMove(delta, elapsed, velocity);
      return;
    }

    distance += delta;
    duration += interval;
    samples++;
    if (mode === 'manual') onMove(delta, elapsed, velocity);
    const settling = time - pitchChangedAt < 350 ? settlingFrom : expected;
    const speed = timed ? velocity : distance / duration;
    // A distinct push or brake can take over in two physical samples. Use a
    // longer window for small deviations so ordinary motor wobble stays clean.
    const clearGesture = speed < Math.min(expected, settling) * 0.65 || speed > Math.max(expected, settling) * 1.4;
    if (duration < 0.024 && !(clearGesture && timed && samples >= 2 && duration >= 0.008)) return;
    regularCadence = samples >= 3 && duration <= 0.1;
    measured = speed;
    const tolerance = expected * (mode === 'steady' ? 0.11 : 0.09);
    if (measured >= Math.min(expected, settling) - tolerance && measured <= Math.max(expected, settling) + tolerance) {
      if (mode !== 'steady') onSteadyForward();
      mode = 'steady';
      if (confirmedMotor && onPlatterHold && regularCadence && timer === undefined) timer = setTimeout(checkHold, holdMs);
    } else {
      if (mode === 'unknown') onMove(distance, duration, measured);
      else if (mode === 'steady') onMove(delta, elapsed, velocity);
      mode = 'manual';
    }
    clearWindow();
  }

  function still(timeSinceMovement: number) {
    if (mode === 'steady' && timeSinceMovement >= holdMs) hold();
    else if (mode === 'unknown' && distance && timeSinceMovement >= holdMs) {
      onMove(distance, duration, distance / duration);
      reset();
      mode = 'manual';
    }
  }
  return { move, still, reset, setPitch };
}

/** Install only on the scratch route. The caller requests MIDI access with midiService.init(). */
export function attachWowScratchMidi(callbacks: ScratchMidiCallbacks) {
  const { onDeviceChange, onMotorChange, onMove, onCutChange, onPitchChange, onMessage } = callbacks;
  const motion = trackMotor(callbacks);
  const measurement = measurePlatterMotion();
  let inputId: string | null | undefined;
  let high: number | undefined;
  let highAt = 0;
  let pitchHigh: number | undefined;
  let pitchHighAt = 0;
  let lastPitch: number | undefined;
  let previous: number | undefined;
  let movedAt = 0;
  let seenAt = 0;
  let motor: boolean | undefined;
  let cut: boolean | undefined;
  let lastTickChange = 0;

  function clearController() {
    motion.reset();
    measurement.reset();
    motion.setPitch(1, 0);
    lastPitch = pitchHigh = undefined;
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
    if (data) onMessage?.(data, event.timeStamp);
    // Keep this controller's CC1, pitch bend and buttons out of the main synth.
    if (!data || data.length !== 3 || data[0] !== 0xb0) return true;
    const cc = data[1], value = data[2], now = event.timeStamp;
    if (cc === 19) {
      pitchHigh = value;
      pitchHighAt = now;
    } else if (cc === 51 && pitchHigh !== undefined) {
      const rate = pitchRate((pitchHigh << 7) | value);
      pitchHigh = undefined;
      if (now >= pitchHighAt && now - pitchHighAt <= 100 && rate !== lastPitch) {
        lastPitch = rate;
        motion.setPitch(rate, now);
        onPitchChange?.(rate);
      }
    } else if (cc === 20 || cc === 102) {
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
        measurement.reset();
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
        const { velocity, interval, timed } = measurement.sample(seconds, elapsed);
        if (motor !== false) motion.move(seconds, elapsed, velocity, interval, timed, now, motor === true);
        else onMove(seconds, elapsed, velocity);
      } else if (Math.abs(delta) === halfTurn) {
        // At exactly half a revolution the sign is ambiguous. Reacquire position.
        previous = ticks;
        movedAt = lastTickChange = now;
        motion.reset();
        measurement.reset();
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
