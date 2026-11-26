/* global AudioWorkletProcessor, registerProcessor, sampleRate */
const HISTORY_SECONDS = 60;
const MAX_FRAMES = 60 * 96000;
const clamp = (n, low, high) => Math.max(low, Math.min(n, high));

class LiveScratchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.min(MAX_FRAMES, Math.ceil(HISTORY_SECONDS * sampleRate));
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.peakStride = Math.max(1, Math.round(sampleRate / 20));
    this.peakRing = new Float32Array(Math.ceil(this.capacity / this.peakStride) + 2);
    this.peaks = new Float32Array(240);
    this.fadeStep = 1 / Math.max(1, sampleRate * 0.004);
    this.packetGrace = Math.round(sampleRate * 0.004);
    this.statusInterval = Math.max(1, Math.round(sampleRate / 10));
    this.recording = false;
    this.playing = true;
    this.closed = false;
    this.lastLeft = 0;
    this.lastRight = 0;
    this.reset();
    this.port.onmessage = ({ data }) => this.command(data);
  }

  reset() {
    this.writeFrame = 0;
    this.writeIndex = 0;
    this.position = 0;
    this.target = 0;
    this.step = 0;
    this.scrubbing = false;
    this.releasing = false;
    this.graceRemaining = 0;
    this.primed = false;
    this.gain = 0;
    this.nextStatus = 0;
    this.peakRing.fill(0);
    this.fadeFromCurrent();
  }

  fadeFromCurrent() {
    this.oldLeft = this.lastLeft;
    this.oldRight = this.lastRight;
    this.fade = 1;
  }

  finishScrub() {
    // Pointer-up can arrive in the same render quantum as the final motion.
    this.releasing = this.scrubbing && this.target !== this.position;
    this.scrubbing = this.releasing;
  }

  command(data) {
    if (!data || this.closed) return;
    const oldest = Math.max(0, this.writeFrame - this.capacity);
    const newest = Math.max(0, this.writeFrame - 1);
    switch (data.type) {
      case 'record':
        this.recording = data.value === true;
        break;
      case 'play':
        this.finishScrub();
        this.playing = data.value === true;
        break;
      case 'scrub': {
        if (!this.writeFrame || !Number.isFinite(data.delta) || data.delta === 0) return;
        if (!this.scrubbing) this.target = this.position;
        this.primed = this.scrubbing = true;
        this.releasing = false;
        this.target = clamp(this.target + data.delta * sampleRate, oldest, newest);
        const interval = clamp(Number.isFinite(data.elapsed) ? data.elapsed : 1 / 60, 0.004, 0.050);
        const ramp = Math.max(1, Math.round(interval * sampleRate));
        // Each packet specifies distance. Interpolate it over one packet interval
        // and stop at its endpoint, including when the controller sends no release.
        const distance = this.target - this.position;
        if (Math.abs(distance) > ramp * 16) {
          this.fadeFromCurrent();
          this.position = this.target - Math.sign(distance) * ramp * 16;
        }
        this.step = (this.target - this.position) / ramp;
        break;
      }
      case 'release':
        this.finishScrub();
        break;
      case 'seek':
      case 'live':
        if (data.type === 'seek' && !Number.isFinite(data.behind)) return;
        this.fadeFromCurrent();
        this.position = data.type === 'live' ? newest : clamp(newest - data.behind * sampleRate, oldest, newest);
        this.scrubbing = false;
        this.releasing = false;
        this.primed = true;
        if (data.type === 'live') this.playing = true;
        break;
      case 'reset':
        this.reset();
        break;
      case 'dispose':
        this.closed = true;
        break;
    }
  }

  publish() {
    const oldest = Math.max(0, this.writeFrame - this.capacity);
    const span = this.writeFrame - oldest;
    // Aggregate existing 50 ms peak bins. The audio ring is never rescanned.
    for (let i = 0; i < this.peaks.length; i++) {
      const start = Math.floor((oldest + i * span / this.peaks.length) / this.peakStride);
      const end = Math.floor((oldest + Math.ceil((i + 1) * span / this.peaks.length) - 1) / this.peakStride);
      let peak = 0;
      for (let bin = start; bin <= end; bin++) peak = Math.max(peak, this.peakRing[bin % this.peakRing.length]);
      this.peaks[i] = peak;
    }
    this.port.postMessage({
      oldestSeconds: oldest / sampleRate,
      positionSeconds: this.position / sampleRate,
      liveSeconds: this.writeFrame / sampleRate,
      capacitySeconds: this.capacity / sampleRate,
      playing: this.playing,
      recording: this.recording,
      scrubbing: this.scrubbing,
      peaks: this.peaks,
    });
  }

  process(inputs, outputs) {
    if (this.closed) return false;
    const outL = outputs[0]?.[0];
    if (!outL) return true;
    const outR = outputs[0][1];
    const inL = inputs[0]?.[0];
    const inR = inputs[0]?.[1] || inL;
    const capture = this.recording && Boolean(inL?.length);
    for (let i = 0; i < outL.length; i++) {
      if (capture) {
        const l = inL[i], r = inR[i];
        this.left[this.writeIndex] = l;
        this.right[this.writeIndex] = r;
        const bin = Math.floor(this.writeFrame / this.peakStride) % this.peakRing.length;
        const peak = Math.max(Math.abs(l), Math.abs(r));
        if (this.writeFrame % this.peakStride === 0) this.peakRing[bin] = peak;
        else if (peak > this.peakRing[bin]) this.peakRing[bin] = peak;
        this.writeFrame++;
        if (++this.writeIndex === this.capacity) this.writeIndex = 0;
      }
      // A short recorded lead gives the first forward jog somewhere to go.
      if (!this.primed && this.writeFrame >= Math.round(sampleRate * 0.75)) this.primed = true;
      const oldest = Math.max(0, this.writeFrame - this.capacity);
      const newest = Math.max(0, this.writeFrame - 1);
      this.position = clamp(this.position, oldest, newest);
      let step = 0;
      if (this.primed && this.writeFrame) {
        if (this.scrubbing) {
          this.target = clamp(this.target, oldest, newest);
          const remaining = this.target - this.position;
          step = Math.sign(remaining) * Math.min(Math.abs(remaining), Math.abs(this.step));
          if (!remaining && this.releasing) this.scrubbing = this.releasing = false;
        }
        if (!this.scrubbing && this.playing) step = 1;
      }

      const frame = Math.floor(this.position);
      const ix = frame % this.capacity;
      const fraction = this.position - frame;
      const next = frame < newest ? (ix + 1 === this.capacity ? 0 : ix + 1) : ix;
      let l = this.left[ix] + fraction * (this.left[next] - this.left[ix]);
      let r = this.right[ix] + fraction * (this.right[next] - this.right[ix]);
      // Holding a fixed frame must go quiet; sustained DC here would click on release.
      const moving = step !== 0 && (step < 0 || this.position < newest || capture);
      // A slightly late MIDI packet should not pulse the output gain.
      if (moving) this.graceRemaining = this.scrubbing ? this.packetGrace : 0;
      const betweenPackets = this.scrubbing && this.graceRemaining > 0;
      if (!moving && betweenPackets) this.graceRemaining--;
      this.gain = moving || betweenPackets ? Math.min(1, this.gain + this.fadeStep) : Math.max(0, this.gain - this.fadeStep);
      l *= this.gain;
      r *= this.gain;
      if (this.fade > 0) {
        l += this.fade * (this.oldLeft - l);
        r += this.fade * (this.oldRight - r);
        this.fade = Math.max(0, this.fade - this.fadeStep);
      }
      outL[i] = this.lastLeft = l;
      if (outR) outR[i] = r;
      this.lastRight = r;
      // One-past-latest is the next normal playback frame. For scrubbing the
      // cursor always names an existing recorded frame.
      this.position = clamp(this.position + step, oldest, this.scrubbing ? newest : this.writeFrame);
    }
    this.nextStatus -= outL.length;
    if (this.nextStatus <= 0) {
      this.nextStatus = this.statusInterval;
      this.publish();
    }
    return true;
  }
}

registerProcessor('cicada-live-scratch', LiveScratchProcessor);
