import { scaleChordVelocity } from '../music/chords';
import { audioEngine } from './AudioEngine';

export const CHORD_PAD_SOURCE = 'chord-pad';

/** Replace the held chord using the same note gain and envelope on both instruments. */
export function playChordPadNotes(notes: readonly number[], velocity: number, inputVolume: number): number[] {
  audioEngine.allNotesOff(CHORD_PAD_SOURCE);
  const scaledVelocity = scaleChordVelocity(velocity, inputVolume);
  return notes.filter(note => audioEngine.noteOn(note, scaledVelocity, CHORD_PAD_SOURCE));
}
