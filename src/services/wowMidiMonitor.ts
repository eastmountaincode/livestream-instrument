export const WOW_BUTTONS = ['START', 'BEAT', 'SAMPLE', 'Cue 1', 'Cue 2', 'Cue 3', 'Cue 4'];
export const MIDI_GROUPS = ['All', 'Pitch', 'Platter', 'Fader', 'Buttons', 'Rear knobs', 'Motor', 'START light', 'Other'] as const;
export type MidiGroup = typeof MIDI_GROUPS[number];
export const MIDI_LOG_SIZE = 128;

export interface MidiPacket {
  id: number;
  seconds: number;
  data: Uint8Array;
}

class PacketHistory {
  private rows: MidiPacket[] = [];
  private next = 0;

  add(packet: MidiPacket) {
    this.rows[this.next] = packet;
    this.next = (this.next + 1) % MIDI_LOG_SIZE;
  }

  newestFirst() {
    const rows = this.rows;
    return Array.from({ length: rows.length }, (_, i) => rows[(this.next + rows.length - 1 - i) % rows.length]);
  }
}

const ccLabels: Record<number, string> = {
  1: 'Platter modulation', 16: 'Platter MSB', 48: 'Platter LSB',
  17: 'Left sensor MSB', 49: 'Left sensor LSB', 18: 'Right sensor MSB', 50: 'Right sensor LSB',
  19: 'Pitch MSB', 51: 'Pitch LSB', 23: 'Rear master MSB', 55: 'Rear master LSB',
  24: 'Rear mix MSB', 56: 'Rear mix LSB', 20: 'Motor', 102: 'Motor', 21: 'Held buttons',
  103: 'Held buttons', 22: 'Fader stops', 104: 'Fader stops', 105: 'START light',
  106: 'START red', 107: 'START green', 108: 'START blue',
};

function groupOf(data: Uint8Array): MidiGroup {
  const [status, cc] = data;
  if (status === 0xe0) return 'Pitch';
  if (status === 0x80 || status === 0x90) return 'Buttons';
  if (status !== 0xb0) return 'Other';
  switch (cc) {
    case 19: case 51: return 'Pitch';
    case 1: case 16: case 48: return 'Platter';
    case 17: case 49: case 18: case 50: case 22: case 104: return 'Fader';
    case 21: case 103: return 'Buttons';
    case 23: case 55: case 24: case 56: return 'Rear knobs';
    case 20: case 102: return 'Motor';
    case 105: case 106: case 107: case 108: return 'START light';
    default: return 'Other';
  }
}

export function describeMidi(data: Uint8Array) {
  const [status, key, value] = data;
  const command = status >> 4;
  if (data.length === 3) {
    if (command === 11) return `CC ${key} ${status === 0xb0 && ccLabels[key] ? ccLabels[key] + ' ' : ''}${value}`;
    if (command === 14) return `Pitch bend ${(value << 7) | key}`;
    if (command === 8 || command === 9) {
      const name = (status & 15) === 0 ? WOW_BUTTONS[key - 36] : undefined;
      return `Note ${command === 9 && value ? 'on' : 'off'} ${key}${name ? ' (' + name + ')' : ''}, velocity ${value}`;
    }
  }
  return status < 0xf0 ? `Channel ${(status & 15) + 1} message` : 'System message';
}

function blankControls() {
  return {
    pitch: null as number | null, angle: null as number | null, rpm: null as number | null,
    motor: null as boolean | null, fader: null as number | null, left: null as number | null, right: null as number | null,
    rearMaster: null as number | null, rearMix: null as number | null,
    knownKeys: 0, keys: 0, lamp: null as number | null, red: null as number | null, green: null as number | null, blue: null as number | null,
    bend: null as number | null, modulation: null as number | null, profile: null as 'Raw' | 'Performance' | null,
  };
}

export function createWowMidiMonitor() {
  let controls = blankControls();
  const logs = new Map(MIDI_GROUPS.map(group => [group, new PacketHistory()]));
  const high = new Map<number, { value: number; at: number }>();
  let firstTime: number | undefined;
  let sequence = 0;
  let generation = 0;
  let previousAngle: number | null = null;
  let previousTime = 0;
  let speedStart = 0;
  let distance = 0;
  let lastMovement = 0;

  function readAngle(angle: number, time: number) {
    // Factory artwork points straight up at 3/4 revolution. Clockwise decreases encoder ticks.
    controls.angle = ((12288 - angle + 16384) % 16384) * 360 / 16384;
    if (previousAngle === null || time < previousTime || time - previousTime > 1250) {
      speedStart = lastMovement = time;
      controls.rpm = null;
      distance = 0;
    } else {
      const delta = ((previousAngle - angle + 24576) % 16384) - 8192;
      if (Math.abs(delta) === 8192) {
        speedStart = time;
        distance = 0;
        controls.rpm = null;
      } else {
        distance += delta;
        if (Math.abs(delta) > 1) lastMovement = time;
        const elapsed = time - speedStart;
        if (elapsed >= 40) {
          const rpm = distance * 60000 / (16384 * elapsed);
          controls.rpm = Math.abs(rpm) < 0.15 ? 0 : rpm;
          speedStart = time;
          distance = 0;
        }
      }
    }
    previousTime = time;
    previousAngle = angle;
  }

  function decode(data: Uint8Array, time: number) {
    if (data.length !== 3) return;
    const [status, cc, value] = data;
    if (status === 0xe0) { controls.bend = (value << 7) | cc; return; }
    if (status === 0x90 || status === 0x80) {
      const key = cc - 36;
      if (key >= 0 && key < WOW_BUTTONS.length) {
        controls.knownKeys |= 1 << key;
        if (status === 0x90 && value) controls.keys |= 1 << key;
        else controls.keys &= ~(1 << key);
      }
      return;
    }
    if (status !== 0xb0) return;
    if (cc >= 20 && cc <= 22) {
      controls.profile = 'Raw';
      controls.modulation = controls.bend = null;
    }
    if (cc >= 102 && cc <= 104) controls.profile = 'Performance';
    switch (cc) {
      case 1: controls.modulation = value; return;
      case 20: case 102: controls.motor = value > 0; return;
      case 21: case 103: controls.keys = value; controls.knownKeys = 127; return;
      case 22: case 104: controls.fader = value & 3; return;
      case 105:
        controls.lamp = value < 8 ? value : null;
        if (controls.lamp === null) controls.red = controls.green = controls.blue = null;
        return;
      case 106: controls.red = value; return;
      case 107: controls.green = value; return;
      case 108: controls.blue = value; return;
      case 16: case 17: case 18: case 19: case 23: case 24:
        high.set(cc, { value, at: time }); return;
    }
    const base = cc - 32;
    const upper = high.get(base);
    if (!upper) return;
    high.delete(base);
    if (time < upper.at || time - upper.at > 100) return;
    const number = (upper.value << 7) | value;
    const adc = number >> 2;
    switch (base) {
      case 16: readAngle(number, time); break;
      case 17: controls.left = adc; break;
      case 18: controls.right = adc; break;
      case 19: controls.pitch = adc; break;
      case 23: controls.rearMaster = adc; break;
      case 24: controls.rearMix = adc; break;
    }
  }

  return {
    ingest(data: Uint8Array, time: number) {
      if (data.length === 0) return;
      firstTime ??= time;
      const packet = { id: ++sequence, seconds: (time - firstTime) / 1000, data: data.slice() };
      logs.get('All')!.add(packet);
      logs.get(groupOf(data))!.add(packet);
      decode(data, time);
    },
    readControls(now = performance.now()) {
      const snapshot = { ...controls, generation };
      if (now - previousTime > 1250) snapshot.rpm = null;
      else if (snapshot.rpm !== null && now - lastMovement > 200) snapshot.rpm = 0;
      return snapshot;
    },
    recent(group: MidiGroup) { return logs.get(group)!.newestFirst(); },
    reset() {
      generation++;
      controls = blankControls();
      high.clear();
      for (const group of MIDI_GROUPS) logs.set(group, new PacketHistory());
      firstTime = undefined;
      previousAngle = null;
    },
  };
}

export type WowMidiMonitor = ReturnType<typeof createWowMidiMonitor>;
