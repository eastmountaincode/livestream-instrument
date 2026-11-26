import assert from 'node:assert/strict';
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import ts from 'typescript';

const source = readFileSync(new URL('../src/services/wowMidiMonitor.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } });
const { createWowMidiMonitor, describeMidi, MIDI_LOG_SIZE } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
const monitor = createWowMidiMonitor();
let time = 10;
const send = (...bytes) => monitor.ingest(Uint8Array.from(bytes), time);
function pair(cc, n) {
  send(0xb0, cc, n >> 7);
  send(0xb0, cc + 32, n & 127);
}
const read = () => monitor.readControls(time);

assert.equal(read().motor, null);
send(0xb0, 51, 64);
assert.equal(read().pitch, null, 'orphaned LSB must not invent a knob position');
send(0xb0, 19, 64);
time += 110;
send(0xb0, 51, 0);
assert.equal(read().pitch, null, 'expired MSB is discarded');
send(0xb0, 20, 0);
pair(19, 8194);
assert.equal(read().profile, 'Raw');
assert.equal(read().pitch, 2048, 'pitch is readable with the motor off');
pair(17, 4095 << 2);
pair(18, 0);
assert.equal(read().fader, null, 'uncalibrated ADC values do not imply an edge');
send(0xb0, 104, 1);
assert.equal(read().profile, 'Performance');
assert.equal(read().fader, 1);
send(0xb0, 22, 2);
assert.equal(read().fader, 2);
pair(23, 220 << 2);
pair(24, 3976 << 2);
assert.equal(read().rearMaster, 220);
assert.equal(read().rearMix, 3976);

send(0xb0, 103, 65);
assert.equal(read().keys, 65);
send(0x90, 38, 127);
assert.equal(read().keys, 69);
send(0x90, 38, 0);
assert.equal(read().keys, 65);
send(0x80, 42, 0);
assert.equal(read().keys, 1);
send(0xb0, 105, 7);
send(0xb0, 106, 67);
send(0xb0, 107, 59);
send(0xb0, 108, 46);
assert.deepEqual([read().lamp,read().red,read().green,read().blue], [7,67,59,46]);
send(0xb0, 105, 127);
assert.equal(read().lamp, null);
assert.equal(read().red, null);
send(0xe0, 42, 85);
assert.equal(read().bend, (85 << 7) | 42);
send(0xb0, 1, 63);
assert.equal(read().modulation, 63);
assert.equal(describeMidi(Uint8Array.of(0x80, 36, 0)), 'Note off 36 (START), velocity 0');

pair(16, 12288);
assert.equal(read().angle, 0);
assert.equal(read().rpm, null);
for (let i = 1; i <= 10; i++) {
  time += 4;
  pair(16, 12288 - 36 * i);
}
assert.ok(read().rpm > 32 && read().rpm < 34, 'clockwise RPM measured from complete angle pairs');
for (let i = 1; i <= 10; i++) {
  time += 4;
  pair(16, 12288 - 360 + 36 * i);
}
assert.ok(read().rpm < -32 && read().rpm > -34, 'counterclockwise rotation reverses sign');
assert.equal(monitor.readControls(time + 220).rpm, 0);
assert.equal(monitor.readControls(time + 1300).rpm, null);
send(0xb0, 20, 127);
assert.equal(read().bend, null, 'returning to raw profile clears performance-only controls');
assert.equal(read().modulation, null);
for (let i = 0; i < MIDI_LOG_SIZE + 4; i++) {
  time += 4;
  pair(16, i);
}
assert.equal(monitor.recent('All').length, MIDI_LOG_SIZE);
assert.equal(monitor.recent('Platter').length, MIDI_LOG_SIZE);
assert.ok(monitor.recent('Pitch').some(row => row.data[0] === 0xe0), 'pitch messages survive platter traffic in their filter');
const bytes = Uint8Array.of(0xf8);
monitor.ingest(bytes, time);
bytes[0] = 0xfe;
assert.deepEqual([...monitor.recent('All')[0].data], [0xf8]);
assert.equal(describeMidi(monitor.recent('Other')[0].data), 'System message');
const generation = read().generation;
monitor.reset();
assert.equal(read().generation, generation + 1);
assert.equal(read().pitch, null);
assert.equal(read().profile, null);
assert.equal(monitor.recent('Pitch').length, 0);
assert.equal(monitor.recent('All').length, 0);
console.log('WOW MIDI readout: both maps, measured controls, angle and speed, hotplug reset, bounded and filtered byte history passed.');
