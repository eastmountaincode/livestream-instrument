export interface ScratchState {
  oldestSeconds: number;
  positionSeconds: number;
  liveSeconds: number;
  capacitySeconds: number;
  playing: boolean;
  recording: boolean;
  scrubbing: boolean;
  followingLive: boolean;
  cut: boolean;
  effectiveRate: number;
  rateLimit: 'live' | 'oldest' | null;
  /** Peak magnitudes in chronological order from oldestSeconds to liveSeconds. */
  peaks: Float32Array;
}

export interface LiveScratch {
  node: AudioWorkletNode;
  setPlaying(playing: boolean): void;
  setPlaybackRate(rate: number): void;
  movePlatter(deltaSeconds: number, velocity: number, elapsedSeconds: number): void;
  setRecording(recording: boolean): void;
  setCut(cut: boolean): void;
  scrubBy(deltaSeconds: number, elapsedSeconds?: number): void;
  releaseScrub(): void;
  seekBehindLive(seconds: number): void;
  goLive(): void;
  reset(): void;
  dispose(): void;
}

const modules = new WeakMap<AudioContext, Promise<void>>();

export async function createLiveScratch(
  context: AudioContext,
  onState: (state: ScratchState) => void,
  onError?: (err: Error) => void,
): Promise<LiveScratch> {
  if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') {
    throw new Error('This browser cannot run the live scratch instrument.');
  }
  let loaded = modules.get(context);
  if (!loaded) {
    loaded = context.audioWorklet.addModule('/worklets/live-scratch.js').catch((err) => {
      modules.delete(context);
      throw err;
    });
    modules.set(context, loaded);
  }
  await loaded;
  const node = new AudioWorkletNode(context, 'cicada-live-scratch', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  node.port.onmessage = (event: MessageEvent<ScratchState>) => onState(event.data);
  node.onprocessorerror = () => onError?.(new Error('Scratch playback stopped. Restart audio to reconnect.'));
  return {
    node,
    setRecording: (value) => node.port.postMessage({ type: 'record', value }),
    setCut: (value) => node.port.postMessage({ type: 'cut', value }),
    setPlaybackRate: (value) => node.port.postMessage({ type: 'rate', value }),
    movePlatter: (delta, velocity, elapsed) => node.port.postMessage({ type: 'platter', delta, velocity, elapsed }),
    setPlaying: (value) => node.port.postMessage({ type: 'play', value }),
    scrubBy: (delta, elapsed) => node.port.postMessage({ type: 'scrub', delta, elapsed }),
    releaseScrub: () => node.port.postMessage({ type: 'release' }),
    seekBehindLive: (behind) => node.port.postMessage({ type: 'seek', behind }),
    goLive: () => node.port.postMessage({ type: 'live' }),
    reset: () => node.port.postMessage({ type: 'reset' }),
    dispose: () => {
      node.onprocessorerror = null;
      node.port.onmessage = null;
      node.port.postMessage({ type: 'dispose' });
      node.disconnect();
      node.port.close();
    },
  };
}
