import { midiService } from './MidiService';

interface ScratchMidiCallbacks {
  onMove: (deltaSeconds: number, elapsedSeconds: number) => void;
  onDeviceChange: (name: string | null) => void;
  onMotorChange?: (on: boolean) => void;
}

const ticksPerTurn = 16384;
const secondsPerTurn = 1.8; // 60 / (33⅓ rpm)
const minimumMovement = 4;
const snapshotTimeoutMs = 1250; // The WOW repeats its entire position every 500 ms.

function isWow(input: { name?: string | null; manufacturer?: string | null }) {
  return /\bWOW(?:\s+MIDI\s+Controller|Ctrl|\s+Machine)\b/i.test(input.name ?? '')
    || /^headache\s*sound$/i.test(input.manufacturer ?? '');
}

/** Install only on the scratch route. The caller requests MIDI access with midiService.init(). */
export function attachWowScratchMidi({ onDeviceChange, onMotorChange, onMove }: ScratchMidiCallbacks) {
  let inputId: string | null | undefined;
  let high: number | undefined;
  let highAt = 0;
  let previous: number | undefined;
  let movedAt = 0;
  let seenAt = 0;
  let motor: boolean | undefined;

  function refresh() {
    const inputs = midiService.getInputs().filter(isWow);
    const selected = inputs.find(input => input.id === inputId) ?? inputs[0];
    const nextId = selected?.id ?? null;
    if (nextId === inputId) return;
    inputId = nextId;
    previous = high = motor = undefined;
    onDeviceChange(selected?.name ?? null);
  }

  const release = midiService.captureInput((input, event) => {
    if (input.id !== inputId) return isWow(input);
    const data = event.data;
    // Consume this port's buttons, pitch bend and coarse CC1, too. Only the
    // high-resolution platter and the motor state feed the scratch transport.
    if (!data || data.length !== 3 || data[0] !== 0xb0) return true;
    const cc = data[1], value = data[2], now = event.timeStamp;
    if (cc === 20 || cc === 102) {
      const on = value > 0;
      if (on !== motor) {
        motor = on;
        onMotorChange?.(on);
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
        seenAt = movedAt = now;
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
        movedAt = now;
        onMove(delta * secondsPerTurn / ticksPerTurn, elapsed);
      } else if (Math.abs(delta) === halfTurn) {
        // At exactly half a revolution the sign is ambiguous. Reacquire position.
        previous = ticks;
        movedAt = now;
      } else if (delta === 0) {
        movedAt = now;
      }
    }
    return true;
  });
  const unsubscribe = midiService.onChange(refresh);
  refresh();
  return () => {
    unsubscribe();
    release();
  };
}
