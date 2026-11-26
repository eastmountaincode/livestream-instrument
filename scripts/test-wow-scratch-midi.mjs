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
for (const [control, value] of [[22, 2], [22, 2], [22, 0], [22, 1], [104, 1], [104, 3], [104, 2], [104, 1]]) {
  send(wow, 0xb0, control, value);
}
// The analog ADC pairs are not a continuous fader value. The calibrated mask wins.
for (const n of [17, 49, 18, 50]) send(wow, 0xb0, n, 0);
send(keyboard, 0xb0, 22, 3);
assert.deepEqual(cuts, [false, true, false, true], 'left cuts immediately, right and travel are open in either MIDI profile');
send(wow, 0x90, 36, 127);
send(wow, 0xe0, 0, 127);
send(wow, 0xb0, 1, 122);
send(keyboard, 0x90, 48, 100);
send(keyboard, 0xb0, 74, 40);
assert.deepEqual(notes, [48]);
assert.deepEqual(bends, []);
assert.deepEqual(cc, [[22,3],[74,40]], 'only the WOW is routed away from normal Cicada mappings');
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
console.log('WOW scratch MIDI: calibrated cuts, clean motor playback, platter holds, gestures, hotplug and isolation passed.');
