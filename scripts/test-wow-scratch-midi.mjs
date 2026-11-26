import assert from 'node:assert/strict';
import console from 'node:console';
import { URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const keyboard = { id: 'keys', name: 'Stage piano', state: 'connected' };
const wow = { id: 'deck', name: 'WOW MIDI Controller', state: 'connected' };
const access = { inputs: new Map([[keyboard.id, keyboard]]), outputs: new Map() };
const notes = [], bends = [], devices = [], moves = [], motors = [], cuts = [];
let wallTime = 0, timerId = 0;
const timers = new Map();
function advance(ms) {
  const until = wallTime + ms;
  for (;;) {
    const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next || next[1].at > until) break;
    timers.delete(next[0]);
    wallTime = next[1].at;
    next[1].fn();
  }
  wallTime = until;
}
const audioEngine = {
  noteOn: note => notes.push(note),
  noteOff() {},
  setPitchBendSemitones: bend => bends.push(bend),
};
const navigator = { requestMIDIAccess: async () => access };
function load(filename, dependencies) {
  const source = readFileSync(new URL('../src/services/' + filename + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports, navigator, require: name => dependencies[name],
    performance: { now: () => wallTime },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, at: wallTime + ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  }, { filename });
  return exports;
}
const { midiService } = load('MidiService', { './AudioEngine': { audioEngine } });
const { attachWowScratchMidi } = load('wowScratchMidi', { './MidiService': { midiService } });
const cc = [];
midiService.onCC((n, value) => cc.push([n, value]));
const detach = attachWowScratchMidi({
  onMove: (delta, elapsed) => moves.push([delta, elapsed]),
  onDeviceChange: name => devices.push(name),
  onMotorChange: on => motors.push(on),
  onCutChange: cut => cuts.push(cut),
});
assert.equal(await midiService.init(), true);
assert.deepEqual(devices, [null]);
function send(port, status, key, value, timeStamp = 0) {
  port.onmidimessage({ currentTarget: port, data: Uint8Array.of(status, key, value), timeStamp });
}
function ticks(raw, time) {
  send(wow, 0xb0, 16, raw >> 7, time);
  send(wow, 0xb0, 48, raw & 127, time);
}
access.inputs.set(wow.id, wow);
access.onstatechange();
assert.deepEqual(devices, [null, wow.name]);
send(wow, 0xb0, 48, 99); // A low byte alone cannot establish a position.
ticks(4096, 0);
for (const [i, n] of [0, 12288, 8192, 4096].entries()) ticks(n, (i + 1) * 450);
assert.deepEqual(moves, Array.from({length: 4}, () => [.45, .45]));
ticks(8192, 2250);
assert.deepEqual(moves.at(-1), [-.45, .45]);
ticks(8192, 2750);
ticks(8193, 2754);
ticks(8191, 2758);
assert.equal(moves.length, 5, 'resting snapshots and encoder jitter must leave the transport alone');
ticks(16000, 4100);
assert.equal(moves.length, 5, 'a missing stream of snapshots reacquires the encoder');
send(wow, 0xb0, 16, 2, 4200);
send(wow, 0xb0, 48, 1, 4380);
send(wow, 0xb0, 48, 1, 4381);
assert.equal(moves.length, 5, 'an orphaned or stale pair must not move the playhead');
for (const [control, value] of [[20,0], [20,0], [102,127], [102,127], [20,0]]) send(wow, 0xb0, control, value);
assert.deepEqual(motors, [false, true, false]);
for (const control of [22, 104]) {
  const from = cuts.length;
  for (const stops of [2, 2, 0, 1, 3, 2, 0, 3, 0]) send(wow, 0xb0, control, stops);
  assert.deepEqual(cuts.slice(from), [true, false, true, false, true, false],
    'CC ' + control + ': either stop cuts, travel reopens, and crossing directly between stops stays cut');
}
// The analog ADC pairs are not a continuous fader value. The calibrated mask wins.
send(wow, 0xb0, 104, 2);
const cutEvents = cuts.length;
for (const n of [17, 49, 18, 50]) send(wow, 0xb0, n, 0);
send(keyboard, 0xb0, 22, 0);
assert.equal(cuts.length, cutEvents, 'raw sensors and other controllers leave the right-stop cut in place');
send(wow, 0x90, 36, 127);
send(wow, 0xe0, 0, 127);
send(wow, 0xb0, 1, 122);
send(keyboard, 0x90, 48, 100);
send(keyboard, 0xb0, 74, 40);
assert.deepEqual(notes, [48]);
assert.deepEqual(bends, []);
assert.deepEqual(cc, [[22,0],[74,40]], 'only the WOW is routed away from normal Cicada mappings');
access.inputs.delete(wow.id);
access.onstatechange();
assert.equal(cuts.at(-1), false, 'unplug while cut reopens output');
access.inputs.set(wow.id, wow);
access.onstatechange();
ticks(16383, 4420);
ticks(0, 4424);
ticks(512, 4440);
assert.equal(moves.length, 6);
assert.ok(moves.at(-1)[0] < 0 && Math.abs(moves.at(-1)[0]) < .06, 'wrap in the reverse direction');
ticks(512, 4940);
ticks(512, 5440);
ticks(384, 5450);
assert.equal(moves.at(-1)[1], .01, 'resuming after a hold uses the most recent sample time');
assert.deepEqual(devices, [null, wow.name, null, wow.name]);
detach();
send(wow, 0x90, 36, 100);
assert.deepEqual(notes, [48, 36], 'normal mappings resume on route exit');
const travel = [], steady = [], holds = [];
const unbindMotor = attachWowScratchMidi({
  onMove(delta, elapsed) { travel.push([delta, elapsed]); },
  onDeviceChange() {},
  onSteadyForward() { steady.push(wallTime); },
  onPlatterHold() { holds.push(wallTime); },
});
let raw = 4200;
ticks(raw, wallTime);
function motorPacket(ticksForward, durationMs) {
  advance(durationMs);
  raw = (raw - ticksForward + 16384) % 16384;
  ticks(raw, wallTime);
}
// A newly subscribed tab might first see an orphan low byte and motor motion;
// its motor status will arrive in the next complete 500 ms firmware snapshot.
send(wow, 0xb0, 48, 100, wallTime);
for (let i = 0; i < 50; i++) motorPacket(36, 4);
assert.equal(steady.length, 1);
assert.equal(travel.length, 0, 'joining a running platter mid-snapshot preserves live audio');
advance(80);
assert.equal(holds.length, 0, 'an unconfirmed motor cannot infer a hold from missing input');
// Consume a same-position snapshot, then spin at the actual sample cadence.
ticks(raw, wallTime);
send(wow, 0xb0, 20, 127);
// 33⅓ rpm at the real 4 ms cadence. Pairs arrive jittered or USB-batched.
for (let i = 0; i < 64; ++i) motorPacket(i % 2 ? 37 : 36, i % 4 === 0 ? 0 : i % 4 === 1 ? 8 : 4);
assert.equal(steady.length, 1);
assert.equal(travel.length, 0, 'ordinary rotation stays on 1x audio and never claims scratch');
assert.deepEqual(holds, []);
advance(80);
assert.equal(holds.length, 1, 'a stationary platter after a continuous spin holds the read head');
advance(300);
assert.equal(holds.length, 1);
motorPacket(-50, 4);
assert.ok(travel.at(-1)[0] < 0, 'backward motion reaches the transport immediately');
const beforeSlow = travel.length;
for (let i = 0; i < 20; i++) motorPacket(12, 4);
assert.equal(travel.length, beforeSlow + 20, 'manual slow forward motion retains its travel');
for (let i = 0; i < 40; i++) motorPacket(36, 4);
assert.equal(steady.length, 2, 'releasing into the spinning motor restores 1x');
const afterSteady = travel.length;
for (let i = 0; i < 30; i++) motorPacket(36, 4);
assert.equal(travel.length, afterSteady);
send(wow, 0xb0, 102, 0);
advance(100);
assert.equal(holds.length, 1, 'motor shutoff cancels an armed hold');
motorPacket(36, 4);
assert.equal(travel.length, afterSteady + 1, 'with the motor off all real jogs reach the transport');

send(wow, 0xb0, 102, 127);
for (let i = 0; i < 3; i++) motorPacket(4551, 500);
advance(100);
assert.equal(holds.length, 1, 'infrequent snapshots cannot arm a silence timer');
for (let i = 0; i < 40; i++) motorPacket(36, 4);
access.inputs.delete(wow.id);
access.onstatechange();
advance(100);
assert.equal(holds.length, 1, 'unplug cancels pending holds');
access.inputs.set(wow.id, wow);
access.onstatechange();
send(wow, 0xb0, 102, 127);
ticks(raw, wallTime);
for (let i = 0; i < 40; i++) motorPacket(36, 4);
unbindMotor();
advance(100);
assert.equal(holds.length, 1, 'leaving the page clears its hold timer');
// Both firmware profiles send an authoritative 14-bit CC19/51 pair. Bend
// is optional and arrives first in performance mode; it must not double-apply.
const rates = [], velocities = [], messages = [];
const stopPitchTest = attachWowScratchMidi({
  onDeviceChange() {},
  onPitchChange(rate) { rates.push(rate); },
  onMove(delta, elapsed, velocity) { velocities.push({ delta, elapsed, velocity }); },
  onSteadyForward() {},
  onMessage(data, time) { messages.push([Array.from(data), time]); },
});
function pitch(value) {
  send(wow, 0xb0, 19, value >> 7, wallTime); send(wow, 0xb0, 51, value & 127, wallTime);
}
send(wow, 0xb0, 51, 127, wallTime);
send(wow, 0xe0, 0, 64, wallTime);
assert.equal(rates.length, 0, 'orphan low and coarse/duplicate bend cannot apply pitch');
pitch(0);
pitch(4096);
pitch(8192 - 48); pitch(8192); pitch(8192 + 48);
pitch(12288);
pitch(16383);
assert.equal(rates.length, 5, 'neutral detent and repeated values are deduplicated');
for (const [i, expected] of [0.5, 0.75, 1, 1.25, 1.5].entries()) assert.ok(Math.abs(expected - rates[i]) < 0.002);
pitch(13834); const fine1 = rates.at(-1);
pitch(13838); const fine2 = rates.at(-1);
assert.ok(fine2 - fine1 > 0 && fine2 - fine1 < 0.001, 'the whole knob has continuous fine control');
send(wow, 0xb0, 19, 0, wallTime);
send(wow, 0xb0, 51, 0, wallTime + 103);
assert.equal(rates.at(-1), fine2, 'stale pitch pair discarded');
send(wow, 0x90, 40, 127, wallTime);
send(wow, 0xe0, 127, 100, wallTime);
send(wow, 0xf8, 0, 0, wallTime);
const midiSize = messages.length;
send(keyboard, 0x90, 48, 110, wallTime);
assert.equal(messages.length, midiSize, 'monitor only observes selected WOW');
assert.deepEqual(messages.slice(-3).map(([data])=>data[0]), [0x90,0xe0,0xf8], 'monitor sees all statuses before routing');

ticks(raw, wallTime);
send(wow, 0xb0, 102, 127, wallTime);
for (const value of [0, 2000, 4096, 6000, 8192, 10000, 12288, 14500, 16383]) {
  pitch(value);
  const ticksPerSample = rates.at(-1) * 16384 * .004 / 1.8;
  let cumulative = 0;
  for (let i = 1; i <= 80; i++) {
    const target = Math.round(i * ticksPerSample);
    motorPacket(target - cumulative, i % 4 === 1 ? 16 : 0);
    cumulative = target;
  }
}
assert.equal(velocities.length, 0, 'free motor stays on continuous playback across the entire pitch range, including USB batches');

send(wow, 0xb0, 20, 0);
for (let i = 0; i < 80; i++) motorPacket(42, i % 4 === 0 ? 16 : 0);
const expectedVelocity = 42 * 1.8 / 16384 / .004;
assert.ok(velocities.slice(-32).every(v => Math.abs(v.velocity - expectedVelocity) < 0.02),
  'same-timestamp USB bursts carry stable measured velocity for a hand turn');
const distance = velocities.reduce((sum, v) => sum + v.delta, 0);
assert.ok(Math.abs(distance - 80 * 42 * 1.8 / 16384) < 1e-7, 'no displacement is lost during bursts');
motorPacket(-42, 4);
assert.ok(velocities.at(-1).velocity < 0 && velocities.at(-1).delta < 0, 'reversal changes velocity on its first packet');
// Browser-delivery spacing can vary while the hand travels at a constant
// physical rate. Some consecutive samples are delivered with one timestamp.
const clockPattern = [8.2, 7.4, 9.3, 7.1, 8.6, 7.8];
let encoder = raw;
const beforeClock = velocities.length;
for (let pair = 0; pair < 132; pair++) {
  const dt = clockPattern[pair % clockPattern.length];
  for (let i = 0; i < 2; i++) {
    encoder += 0.8 * dt / 2 * 16384 / 1800;
    const value = Math.round(encoder / 4) * 4;
    const ms = pair % 3 === 0 ? (i === 0 ? dt : 0) : dt / 2;
    motorPacket(raw - ((value % 16384 + 16384) % 16384), ms);
  }
}
const speeds = velocities.slice(beforeClock + 32).map(m => m.velocity).sort((a,b) => a-b);
assert.ok(speeds[Math.floor(speeds.length * .95)] - speeds[Math.floor(speeds.length * .05)] < .04,
  'timed angle slope smooths encoder quantization and grouped, irregular USB intervals');
assert.ok(Math.abs(speeds[Math.floor(speeds.length / 2)] + .8) < .015);
stopPitchTest();
console.log('WOW scratch MIDI: continuous pitch, encoder clock, monitor, cuts, motor, holds, hotplug and isolation passed.');
