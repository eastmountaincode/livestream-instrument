import assert from 'node:assert/strict';
import console from 'node:console';
import { URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const keyboard = { id: 'keys', name: 'Stage piano', state: 'connected' };
const wow = { id: 'deck', name: 'WOW MIDI Controller', state: 'connected' };
const access = { inputs: new Map([[keyboard.id, keyboard]]), outputs: new Map() };
const notes = [], bends = [], devices = [], moves = [], motors = [];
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
  runInNewContext(outputText, { exports, navigator, require: name => dependencies[name] }, { filename });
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
send(wow, 0x90, 36, 127);
send(wow, 0xe0, 0, 127);
send(wow, 0xb0, 1, 122);
send(keyboard, 0x90, 48, 100);
send(keyboard, 0xb0, 74, 40);
assert.deepEqual(notes, [48]);
assert.deepEqual(bends, []);
assert.deepEqual(cc, [[74,40]], 'only the WOW is routed away from normal Cicada mappings');
access.inputs.delete(wow.id);
access.onstatechange();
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
console.log('WOW scratch MIDI: travel, pair timing, motor, hotplug, isolation and cleanup passed.');
