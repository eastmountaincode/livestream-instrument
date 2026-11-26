/* global AudioWorkletProcessor, registerProcessor, sampleRate */
const HISTORY_SECONDS = 60;
const MAX_FRAMES = 60 * 96000;
const clamp = (n, low, high) => Math.max(low, Math.min(n, high));

// Fractional-frame reconstruction and antialiasing use the same stereo kernel.
// Tables are built once off the render path, with a continuous blend between
// neighboring bandwidths as the transport crosses the corresponding speeds.
const taps = 32;
const phases = 512;
const speeds = [1, 1.125, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 6, 8, 12, 16];
const kernels = speeds.map(speed => {
  const table = new Float32Array(phases * taps);
  for (let phase = 0; phase < phases; phase++) {
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const x = i - (taps / 2 - 1) - phase / phases;
      const angle = Math.PI * x / speed;
      const window = 0.42 + 0.5 * Math.cos(2 * Math.PI * x / taps) + 0.08 * Math.cos(4 * Math.PI * x / taps);
      const weight = window * (angle ? Math.sin(angle) / angle : 1) / speed;
      table[phase * taps + i] = weight;
      sum += weight;
    }
    for (let i = 0; i < taps; i++) table[phase * taps + i] /= sum;
  }
  return table;
});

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
    this.rateSmoothing = 1 - Math.exp(-1 / (sampleRate * 0.003));
    this.playbackRate = 1;
    this.statusInterval = Math.max(1, Math.round(sampleRate / 10));
    this.recording = false;
    this.playing = true;
    this.cut = false;
    this.cutGain = 1;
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
    this.motionRate = 0;
    this.phaseError = 0;
    this.motionWarmup = 0;
    this.graceRemaining = 0;
    this.rate = this.playbackRate;
    this.effectiveRate = 0;
    this.rateLimit = null;
    this.liveOverride = false;
    this.fastReserve = true;
    this.followingLive = this.playing;
    this.gain = this.playing ? 1 : 0;
    this.nextStatus = 0;
    this.peakRing.fill(0);
    this.fadeFromCurrent();
    this.fadeFromLive = false;
    if (!this.lastLeft && !this.lastRight) this.fade = 0;
  }

  fadeFromCurrent() {
    this.fadeFromLive = this.followingLive;
    this.oldLeft = this.lastLeft;
    this.oldRight = this.lastRight;
    this.fade = 1;
  }

  finishScrub() {
    // Pointer-up can arrive in the same render quantum as the final motion.
    this.releasing = this.scrubbing && this.target !== this.position;
    this.scrubbing = this.releasing;
  }

  move(data, oldest, newest) {
    if (!this.writeFrame || !Number.isFinite(data.delta) || !data.delta) return;
    const platter = data.type === 'platter';
    const elapsed = clamp(Number.isFinite(data.elapsed) ? data.elapsed : 1 / 60, 0.001, 0.15);
    const velocity = clamp(platter && Number.isFinite(data.velocity) ? data.velocity : data.delta / elapsed, -16, 16);
    const fresh = !this.scrubbing || this.step === 0;
    if (!this.scrubbing) this.target = this.position;
    this.scrubbing = true;
    this.releasing = this.followingLive = this.liveOverride = this.fastReserve = false;
    this.rateLimit = null;
    this.target = clamp(this.target + data.delta * sampleRate, oldest, newest);
    let distance = this.target - this.position;
    if (Math.abs(distance) > sampleRate * Math.max(0.08, elapsed) * 16) {
      // A coarse pointer seek can span several seconds in a single event.
      this.fadeFromCurrent();
      this.position = this.target - Math.sign(distance) * elapsed * sampleRate * 16;
      distance = this.target - this.position;
    }

    if (platter) {
      // A small position lag absorbs events arriving together or a few ms
      // late. Velocity carries the sweep between observations; slowly correct
      // its accumulated phase error instead of re-pitching every USB packet.
      const lag = 0.010;
      const error = distance / sampleRate - velocity * lag;
      if (fresh || Math.sign(velocity) !== Math.sign(this.motionRate)) this.phaseError = 0;
      // Several controls may arrive in one render quantum. Correct only
      // sustained phase drift; the instantaneous error includes batch timing.
      this.phaseError += (1 - Math.exp(-elapsed / 0.035)) * (error - this.phaseError);
      const maxCorrection = Math.max(0.1, Math.abs(velocity)) * 0.2;
      this.motionRate = velocity + clamp(this.phaseError / 0.20, -maxCorrection, maxCorrection);
      if (fresh) this.motionWarmup = Math.round(Math.max(0, lag - Math.abs(data.delta / (velocity || 1))) * sampleRate);
    } else {
      this.motionRate = clamp(distance / (elapsed * sampleRate), -16, 16);
      this.motionWarmup = 0;
    }
    if (fresh || !platter || Math.sign(this.step) !== Math.sign(this.motionRate)) this.step = this.motionRate;
  }

  readStereo(oldest, newest, speed) {
    const frame = Math.floor(this.position);
    const phase = Math.min(phases - 1, Math.floor((this.position - frame) * phases + 0.5));
    const ix = frame % this.capacity;
    const magnitude = Math.min(16, Math.abs(speed));
    if (!phase && magnitude <= 1) {
      this.sampleLeft = this.left[ix];
      this.sampleRight = this.right[ix];
      return;
    }
    let band = 0;
    while (band < speeds.length - 1 && speeds[band + 1] < magnitude) band++;
    const upper = magnitude <= 1 ? band : Math.min(band + 1, speeds.length - 1);
    const blend = upper === band ? 0 : (magnitude - speeds[band]) / (speeds[upper] - speeds[band]);
    const low = kernels[band], high = kernels[upper];
    let start = frame - (taps / 2 - 1);
    const interior = start >= oldest && start + taps - 1 <= newest;
    let ring = ((start % this.capacity) + this.capacity) % this.capacity;
    let l = 0, r = 0;
    for (let i = 0; i < taps; i++, start++) {
      const k = phase * taps + i;
      const weight = low[k] + blend * (high[k] - low[k]);
      const index = interior ? ring : clamp(start, oldest, newest) % this.capacity;
      l += weight * this.left[index];
      r += weight * this.right[index];
      if (++ring === this.capacity) ring = 0;
    }
    this.sampleLeft = l;
    this.sampleRight = r;
  }

  command(data) {
    if (!data || this.closed) return;
    const oldest = Math.max(0, this.writeFrame - this.capacity);
    const newest = Math.max(0, this.writeFrame - 1);
    switch (data.type) {
      case 'record':
        this.recording = data.value === true;
        break;
      case 'cut':
        this.cut = data.value === true;
        break;
      case 'rate': {
        if (!Number.isFinite(data.value)) return;
        const next = clamp(data.value, 0.25, 4);
        if (this.liveOverride && Math.abs(next - this.overrideRate) >= 0.004) this.liveOverride = false;
        if (this.playbackRate <= 1 && next > 1) {
          // Briefly slowing at the edge may only create a few milliseconds of
          // history. A fresh acceleration can take one useful pass from here.
          this.fastReserve = this.followingLive || newest - this.position <= sampleRate * 0.125;
        }
        this.playbackRate = next;
        break;
      }
      case 'play':
        this.finishScrub();
        this.playing = data.value === true;
        if (!this.playing && this.followingLive) {
          this.position = newest;
          this.followingLive = false;
          this.liveOverride = false;
        } else if (this.playing && !this.scrubbing && Math.round(this.position) >= newest) {
          this.followingLive = true;
        }
        break;
      case 'scrub':
      case 'platter':
        this.move(data, oldest, newest);
        break;
      case 'release':
        this.finishScrub();
        break;
      case 'seek':
      case 'live':
        if (data.type === 'seek' && !Number.isFinite(data.behind)) return;
        this.liveOverride = data.type === 'live';
        this.overrideRate = this.playbackRate;
        this.fastReserve = false;
        if (data.type === 'live' && this.followingLive) break;
        this.fadeFromCurrent();
        this.followingLive = data.type === 'live';
        this.position = data.type === 'live' ? this.writeFrame : clamp(newest - data.behind * sampleRate, oldest, newest);
        this.scrubbing = false;
        this.releasing = false;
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
      followingLive: this.followingLive,
      cut: this.cut,
      effectiveRate: this.effectiveRate,
      rateLimit: this.rateLimit,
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
      const oldest = Math.max(0, this.writeFrame - this.capacity);
      const newest = Math.max(0, this.writeFrame - 1);
      this.position = clamp(this.position, oldest, newest);
      let step = 0;
      this.rateLimit = null;
      if (this.scrubbing) {
        this.target = clamp(this.target, oldest, newest);
        const remaining = this.target - this.position;
        if (this.motionWarmup > 0 && !this.releasing) this.motionWarmup--;
        else if (remaining) {
          this.step += (this.motionRate - this.step) * this.rateSmoothing;
          if (this.releasing && Math.sign(remaining) !== Math.sign(this.step)) {
            this.step = this.motionRate = Math.sign(remaining) * Math.max(0.1, Math.abs(this.step));
          }
          if (Math.sign(this.step) === Math.sign(remaining)) step = Math.sign(remaining) * Math.min(Math.abs(remaining), Math.abs(this.step));
        } else if (this.releasing) this.scrubbing = this.releasing = false;
      }
      if (!this.scrubbing && this.playing) {
        const requested = this.liveOverride ? 1 : this.playbackRate;
        if (capture && requested < 1) this.followingLive = false;
        if (capture && requested > 1 && this.fastReserve && this.writeFrame - oldest >= sampleRate) {
          // A live source offers no future frames. Leave the edge once per
          // acceleration, then play at the available clock if it is caught.
          this.fadeFromCurrent();
          this.position = newest - Math.min(newest - oldest, 6 * sampleRate);
          this.followingLive = this.fastReserve = false;
        }
        this.rate += (requested - this.rate) * this.rateSmoothing;
        if (Math.abs(requested - this.rate) < 0.00001) this.rate = requested;
        step = this.rate;
        if (!this.followingLive && this.rate === 1) this.position = Math.round(this.position);
        if (capture && this.position >= newest && requested >= 1) this.followingLive = true;
        if (!this.followingLive && capture && oldest > 0 && this.position <= oldest && step < 1) {
          step = 1;
          this.rateLimit = 'oldest';
        }
      }

      let l, r;
      if (this.followingLive) {
        l = inL?.[i] ?? 0;
        r = inR?.[i] ?? 0;
        this.gain = 1;
        this.position = this.writeFrame;
        step = 1;
        if (!this.liveOverride && this.playbackRate > 1) this.rateLimit = 'live';
      } else {
        const moving = step !== 0 && (step < 0 || this.position < newest || capture);
        if (moving && this.scrubbing) this.graceRemaining = Math.round(sampleRate * 0.004);
        const betweenPackets = this.scrubbing && this.graceRemaining > 0;
        if (!moving && betweenPackets) this.graceRemaining--;
        this.gain = moving || betweenPackets ? Math.min(1, this.gain + this.fadeStep) : Math.max(0, this.gain - this.fadeStep);
        this.readStereo(oldest, newest, step);
        l = this.sampleLeft * this.gain;
        r = this.sampleRight * this.gain;
        this.position = clamp(this.position + step, oldest, this.scrubbing ? newest : this.writeFrame);
        if (!moving) step = 0;
      }
      this.effectiveRate = step;
      if (this.fade > 0) {
        l += this.fade * ((this.fadeFromLive ? (inL?.[i] ?? 0) : this.oldLeft) - l);
        r += this.fade * ((this.fadeFromLive ? (inR?.[i] ?? 0) : this.oldRight) - r);
        this.fade = Math.max(0, this.fade - this.fadeStep);
      }
      this.lastLeft = l;
      this.lastRight = r;
      // Apply the fader after capture and playback, so cut material can be
      // scratched later and both the stream and playhead keep advancing.
      this.cutGain = this.cut ? Math.max(0, this.cutGain - this.fadeStep) : Math.min(1, this.cutGain + this.fadeStep);
      outL[i] = l * this.cutGain;
      if (outR) outR[i] = r * this.cutGain;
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
