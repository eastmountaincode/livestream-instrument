/* global structuredClone */
// Exercise the worklet's real sample loop with a deterministic stereo input.
import assert from 'node:assert/strict';
import { URL } from 'node:url';
import console from 'node:console';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const rate = 1000;
let Processor;
const source = readFileSync(new URL('../public/worklets/live-scratch.js', import.meta.url), 'utf8');
vm.runInNewContext(source, {
  sampleRate: rate,
  registerProcessor(name, ctor) { assert.equal(name, 'cicada-live-scratch'); Processor = ctor; },
  AudioWorkletProcessor: class {
    port = { postMessage: (value) => { this.state = structuredClone(value); } };
  },
});

const deck = new Processor();
const command = (type, values = {}) => deck.port.onmessage({ data: { type, ...values } });
const sample = (i) => (i % 200) / 250 - 0.4;
let received = 0;
function render(frames, withSource = true, isMono = false) {
  const l = Float32Array.from({ length: frames }, (_, i) => sample(received + i));
  const r = Float32Array.from(l, (value) => -value);
  const output = [new Float32Array(frames), new Float32Array(frames)];
  if (withSource && deck.recording) received += frames;
  const input = withSource ? (isMono ? [l] : [l, r]) : [];
  assert.equal(deck.process([input], [output]), true);
  return output;
}
function near(a, b, message) {
  assert.ok(Math.abs(a - b) < 1e-5, message + ': ' + a + ' vs ' + b);
}

const beforeCapture = render(110);
assert.equal(beforeCapture[0][0], Math.fround(sample(0)), 'monitor passes the first input sample before stream status is ready');
assert.equal(deck.state.followingLive, true);
assert.equal(deck.state.liveSeconds, 0, 'capture starts explicitly');
command('record', { value: true });
render(500);
const [left, right] = render(500);
for (let i = 0; i < left.length; i++) {
  assert.equal(left[i], Math.fround(sample(500 + i)), 'left monitor samples match the incoming bus exactly');
  assert.equal(right[i], Math.fround(-sample(500 + i)), 'right monitor samples match the incoming bus exactly');
}
near(deck.state.liveSeconds, 1, 'live edge');
near(deck.state.positionSeconds, 1, 'no added monitor delay');
assert.ok(deck.state.peaks.some(value => value > 0.2), 'waveform describes the captured audio');
command('play', { value: false });
const held = render(128)[0];
assert.ok(held.subarray(8).every(x => x === 0), 'holding a sample goes silent');
const heldAt = deck.position;
assert.equal(deck.state.followingLive, false, 'hold detaches the read head from live');
command('scrub', { delta: -.08, elapsed: .04 });
const rewound = render(40)[0];
near(rewound[20], sample(heldAt - 40), 'reverse produces reversed source samples');
near(deck.position, heldAt - 80, 'reverse lands on the requested sample');
command('scrub', { delta: .0105, elapsed: .021 });
const jogged = render(21)[0];
const start = heldAt - 80;
near(jogged[9], (sample(start + 4) + sample(start + 5)) / 2, 'half-speed movement interpolates source samples');
near(deck.position, start + 10.5, 'fractional forward position');
assert.ok(render(80)[0].subarray(8).every(x => x === 0), 'motion terminates without a release message');
const beforeDrag = deck.position;
command('scrub', { delta: .016, elapsed: .016 });
command('play', { value: false });
render(24);
near(deck.position, beforeDrag + 16, 'release in the same render quantum keeps the last drag distance');
assert.equal(deck.scrubbing, false);
command('scrub', { delta: .008, elapsed: .008 });
render(8);
render(3);
near(deck.gain, 1, 'brief MIDI packet timing jitter does not gate the audio');
command('release');
const afterRelease = deck.position;
render(32);
assert.equal(deck.position, afterRelease, 'releasing a manual scratch restores prior pause');
// Normal speed after a fractional manual position must not leave a linear
// interpolation filter on every sample of the recorded chord.
command('play', { value: true });
const snappedFrame = Math.round(afterRelease);
const replay = render(32);
for (let i = 5; i < 32; i++) {
  assert.equal(replay[0][i], Math.fround(sample(snappedFrame + i)), '1x history is sample-exact after a fractional scratch');
}
command('record', { value: false });
const droppedAt = deck.writeFrame;
command('play', { value: true });
render(128);
assert.equal(deck.writeFrame, droppedAt, 'a disconnected input preserves history');
assert.ok(deck.position > afterRelease, 'buffered audio is still playable after input loss');
command('live');
assert.ok(render(80, false)[0].subarray(12).every(x => x === 0), 'no invented audio past the end');
command('record', { value: true });
const resumed = render(128, true, true);
near(resumed[0][64], sample(droppedAt + 64), 'live follows the resumed source');
near(resumed[1][64], resumed[0][64], 'mono reaches both channels');
command('cut', { value: true });
const cutFrom = deck.writeFrame;
const cut = render(400);
assert.ok(cut[0][0] !== 0 && cut[0].subarray(4).every(x => x === 0), 'four-millisecond cut fade reaches silence');
assert.ok(cut[1].subarray(4).every(x => x === 0), 'both output channels cut');
assert.equal(deck.state.cut, true);
assert.equal(deck.state.recording, true);
assert.equal(deck.writeFrame, cutFrom + 400, 'the incoming stereo signal continues recording during a cut');
assert.equal(deck.position, deck.writeFrame, 'cutting does not hold the transport');
command('seek', { behind: .25 });
const archived = deck.position;
command('cut', { value: false });
const recovered = render(150);
for (let i = 5; i < recovered[0].length; i++) {
  assert.equal(recovered[0][i], Math.fround(sample(archived + i)), 'previously cut frames remain in history');
  assert.equal(recovered[1][i], Math.fround(-sample(archived + i)), 'previously cut stereo image remains intact');
}
command('cut', { value: true });
command('play', { value: false });
const beforeMutedScratch = deck.position;
command('scrub', { delta: -.050, elapsed: .025 });
const mutedScratch = render(25);
assert.ok(mutedScratch[0].subarray(4).every(x => x === 0), 'fader cuts scratching as well as live sound');
near(deck.position, beforeMutedScratch - 50, 'manual travel continues when cut');
command('cut', { value: false });
command('live');
const liveFrom = deck.writeFrame;
const direct = render(110);
assert.equal(deck.state.followingLive, true);
for (let i = 5; i < direct[0].length; i++) {
  assert.equal(direct[0][i], Math.fround(sample(liveFrom + i)), 'return to stream uses actual current samples');
}
command('play', { value: false });
command('seek', { behind: 0 });
command('play', { value: true });
const motorFromLive = deck.writeFrame;
const steadyForward = render(110);
assert.equal(deck.state.followingLive, true, 'resuming 1x at the newest recorded frame relocks the monitor');
assert.equal(steadyForward[0][10], Math.fround(sample(motorFromLive + 10)), 'steady motor at the live edge does not resample');
command('play', { value: false });
for (let i = 0; i < 650; i++) render(100);
assert.equal(deck.state.capacitySeconds, 60);
near(deck.state.liveSeconds - deck.state.oldestSeconds, 60, 'window stays bounded after wrapping');
command('seek', { behind: 500 });
near(deck.position, deck.writeFrame - 60000, 'seek clamps at the oldest recorded frame');
command('scrub', { delta: -100, elapsed: .01 });
assert.ok(render(100)[0].subarray(8).every(x => x === 0), 'rewinding past overwritten audio is silent');
near(deck.position, deck.writeFrame - 60000, 'the held cursor follows eviction');
command('seek', { behind: 30 });
command('record', { value: false });
command('play', { value: true });
const oldFrame = deck.position;
near(render(100)[0][21], sample(oldFrame + 21), 'rewind reads the original captured audio after ring wrap');
command('reset');
render(200);
near(deck.state.liveSeconds, 0, 'changing source clears capture history');
assert.ok(deck.state.peaks.every(x => x === 0), 'old waveform clears with a new source');
command('dispose');
assert.equal(deck.process([[]], [[new Float32Array(32), new Float32Array(32)]]), false);
console.log('PASS live scratch: exact stereo monitor and 1x history, fader cut without capture loss, reverse, hold, stream boundaries, 60-second wrap and disposal');
