import { audioEngine } from './AudioEngine';
import { beginTemporaryStreamSettings, getStreamSettings, type StreamSettings } from './storage';

export function readStationSettings(id: string): StreamSettings {
  const match = audioEngine.getStreamLevelMatch(id);
  return {
    filterQ: audioEngine.getFilterQ(), levelMatch: match.enabled,
    levelMatchReferenceQ: match.referenceQ,
    volume: audioEngine.getStreamVolume(id), pan: audioEngine.getStreamPan(id),
    highPassFreq: audioEngine.getStreamHighPass(id), lowPassFreq: audioEngine.getStreamLowPass(id),
    octaveShift: audioEngine.getStreamOctave(id), muted: audioEngine.getStreamMuted(id),
  };
}

/** Use the same gain and level-match reference for each station in either instrument. */
export function beginTravelerStationSettings(ids: readonly string[], current?: ReadonlyMap<string, StreamSettings>) {
  beginTemporaryStreamSettings(new Map(ids.map(id => [
    id, current?.get(id) ?? getStreamSettings(id) ?? readStationSettings(id),
  ])));
}
