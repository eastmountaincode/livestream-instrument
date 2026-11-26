import { normalizeGlobalFilters, type GlobalFilters } from './globalFilters';
import { DEFAULT_CHORD_VELOCITY, normalizeChordSpec, type ChordSpec, type ChordBank } from '../music/chords';

const STORAGE_KEY = 'resonator-state';
const SCRATCH_OUTPUT_KEY = 'cicada-scratch-output';
export const MAX_SCRATCH_OUTPUT = 32;
export const MAX_STREAM_VOLUME = 8;
const DEFAULT_MASTER_VOLUME = 1;
const DEFAULT_KEYBOARD_VOLUME = 1;
const DEFAULT_CHORD_PAD_VOLUME = 1;
const DEFAULT_HIGH_PASS_FREQ = 20;
const DEFAULT_LOW_PASS_FREQ = 20000;
const DEFAULT_HARMONIC_EVIDENCE_SETTINGS: HarmonicEvidenceSettings = {
  amount: 1,
  color: 0,
  response: 0.5,
};

export type ToneMode = 'bands' | 'spectral-snap' | 'harmonic-evidence';

export interface HarmonicEvidenceSettings {
  amount: number;
  color: number;
  response: number;
}

export interface StreamSettings {
  // Legacy snapshot, retained for saved-session and Level Match compatibility.
  // Playback resonance is controlled exclusively by globalFilterQ.
  filterQ: number;
  levelMatch: boolean;
  levelMatchReferenceQ: number;
  volume: number;
  highPassFreq: number;
  lowPassFreq: number;
  pan: number;
  octaveShift: number;
  muted: boolean;
}

export interface ChordPadState {
  selectedRoot: number;
  selectedType: string;
  inversion: number;
  active: boolean;
}

export type SequencerClockSource = 'internal' | 'midi';

export interface ChordSequenceEvent {
  chord: ChordSpec;
  gate: number;
  tieSteps: number;
  velocity: number;
}

export interface ChordSequencerState {
  bpm: number;
  length: number;
  clockSource: SequencerClockSource;
  steps: Array<ChordSequenceEvent | null>;
}

interface SavedState {
  activeStreamIds: string[];
  streams: Record<string, StreamSettings>;
  travelerVolumes: Record<string, number>;
  travelerOctave: number;
  soloId: string | null;
  masterVolume: number;
  globalFilterQ: number;
  globalFilters: GlobalFilters;
  keyboardVolume: number;
  midiKeyboardEnabled: boolean;
  chordPadVolume: number;
  chordPadTight: boolean;
  showTravelerPlace: boolean;
  chordPad: ChordPadState | null;
  chordBank: ChordBank;
  chordSequencer: ChordSequencerState;
  toneMode: ToneMode;
  harmonicEvidenceSettings: HarmonicEvidenceSettings;
}

type StoredStateInput = Partial<Omit<SavedState, 'toneMode' | 'chordBank' | 'harmonicEvidenceSettings'>> & {
  toneMode?: unknown;
  pitchSourceMode?: unknown;
  chordBank?: unknown;
  harmonicEvidenceSettings?: unknown;
};

function load(): StoredStateInput | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function save(state: SavedState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch { /* quota exceeded, etc */ }
}

function normalizeToneMode(value: unknown): ToneMode {
  // Migrate the original experimental mode name on the next saved-state write.
  if (value === 'harmonic-evidence') return 'harmonic-evidence';
  return value === 'spectral-snap' || value === 'partials' ? 'spectral-snap' : 'bands';
}

function normalizeSavedState(state: StoredStateInput | null): SavedState {
  const savedMasterVolume = state?.masterVolume;
  const savedKeyboardVolume = state?.keyboardVolume;
  const savedChordPadVolume = state?.chordPadVolume;
  const savedChordPadState = state?.chordPad;
  const streams = Object.fromEntries(
    Object.entries(state?.streams ?? {}).map(([id, settings]) => [
      id,
      normalizeStreamSettings(settings && typeof settings === 'object' ? settings : {}),
    ])
  );
  // Adopt the first saved active track's resonance when opening an older session.
  const legacyFilterQ = (Array.isArray(state?.activeStreamIds) ? state.activeStreamIds : [])
    .map(id => streams[id]?.filterQ)
    .find(q => typeof q === 'number' && Number.isFinite(q));
  const globalFilterQ = typeof state?.globalFilterQ === 'number' && Number.isFinite(state.globalFilterQ)
    ? state.globalFilterQ
    : legacyFilterQ ?? 50.5;

  return {
    activeStreamIds: Array.isArray(state?.activeStreamIds) ? state.activeStreamIds : [],
    streams,
    travelerOctave: normalizeTravelerOctave(state?.travelerOctave),
    travelerVolumes: Object.fromEntries(
      Object.entries(state?.travelerVolumes ?? {})
        .filter(([, volume]) => typeof volume === 'number' && Number.isFinite(volume))
        .map(([id, volume]) => [id, Math.max(0, Math.min(MAX_STREAM_VOLUME, volume))])
    ),
    globalFilters: normalizeGlobalFilters(state?.globalFilters),
    globalFilterQ: Math.max(1, Math.min(100, globalFilterQ)),
    soloId: state?.soloId ?? null,
    masterVolume: typeof savedMasterVolume === 'number' && Number.isFinite(savedMasterVolume)
      ? savedMasterVolume
      : DEFAULT_MASTER_VOLUME,
    keyboardVolume: typeof savedKeyboardVolume === 'number' && Number.isFinite(savedKeyboardVolume)
      ? savedKeyboardVolume
      : DEFAULT_KEYBOARD_VOLUME,
    midiKeyboardEnabled: typeof state?.midiKeyboardEnabled === 'boolean'
      ? state.midiKeyboardEnabled
      : true,
    chordPadVolume: typeof savedChordPadVolume === 'number' && Number.isFinite(savedChordPadVolume)
      ? savedChordPadVolume
      : DEFAULT_CHORD_PAD_VOLUME,
    chordPadTight: state?.chordPadTight === true,
    showTravelerPlace: state?.showTravelerPlace === true,
    chordPad: savedChordPadState && typeof savedChordPadState === 'object'
      ? normalizeChordPadState(savedChordPadState)
      : null,
    chordBank: normalizeChordBank(state?.chordBank),
    chordSequencer: normalizeChordSequencerState(state?.chordSequencer),
    toneMode: normalizeToneMode(state?.toneMode ?? state?.pitchSourceMode),
    harmonicEvidenceSettings: normalizeHarmonicEvidenceSettings(state?.harmonicEvidenceSettings),
  };
}

function normalizeHarmonicEvidenceSettings(value: unknown): HarmonicEvidenceSettings {
  const settings = value && typeof value === 'object'
    ? value as Partial<HarmonicEvidenceSettings>
    : {};

  return {
    amount: typeof settings.amount === 'number' && Number.isFinite(settings.amount)
      ? Math.min(2, Math.max(0, settings.amount))
      : DEFAULT_HARMONIC_EVIDENCE_SETTINGS.amount,
    color: typeof settings.color === 'number' && Number.isFinite(settings.color)
      ? Math.min(1, Math.max(-1, settings.color))
      : DEFAULT_HARMONIC_EVIDENCE_SETTINGS.color,
    response: typeof settings.response === 'number' && Number.isFinite(settings.response)
      ? Math.min(1, Math.max(0, settings.response))
      : DEFAULT_HARMONIC_EVIDENCE_SETTINGS.response,
  };
}

function normalizeStreamSettings(settings: Partial<StreamSettings>): StreamSettings {
  return {
    filterQ: typeof settings.filterQ === 'number' && Number.isFinite(settings.filterQ) ? settings.filterQ : 50.5,
    levelMatch: settings.levelMatch !== false,
    levelMatchReferenceQ: typeof settings.levelMatchReferenceQ === 'number' && Number.isFinite(settings.levelMatchReferenceQ)
      ? Math.max(1, Math.min(100, settings.levelMatchReferenceQ))
      : Math.max(1, Math.min(100, typeof settings.filterQ === 'number' && Number.isFinite(settings.filterQ) ? settings.filterQ : 50.5)),
    volume: typeof settings.volume === 'number' && Number.isFinite(settings.volume)
      ? Math.max(0, Math.min(MAX_STREAM_VOLUME, settings.volume)) : 1,
    highPassFreq: typeof settings.highPassFreq === 'number' && Number.isFinite(settings.highPassFreq) ? settings.highPassFreq : DEFAULT_HIGH_PASS_FREQ,
    lowPassFreq: typeof settings.lowPassFreq === 'number' && Number.isFinite(settings.lowPassFreq) ? settings.lowPassFreq : DEFAULT_LOW_PASS_FREQ,
    pan: typeof settings.pan === 'number' && Number.isFinite(settings.pan) ? settings.pan : 0,
    octaveShift: typeof settings.octaveShift === 'number' && Number.isFinite(settings.octaveShift) ? settings.octaveShift : 0,
    muted: typeof settings.muted === 'boolean' ? settings.muted : false,
  };
}

function normalizeChordPadState(state: Partial<ChordPadState>): ChordPadState {
  const selectedRoot = typeof state.selectedRoot === 'number' && Number.isFinite(state.selectedRoot)
    ? Math.min(11, Math.max(0, Math.round(state.selectedRoot)))
    : 5;
  const selectedType = typeof state.selectedType === 'string' && state.selectedType.trim()
    ? state.selectedType
    : 'min11';
  const inversion = typeof state.inversion === 'number' && Number.isFinite(state.inversion)
    ? Math.max(0, Math.round(state.inversion))
    : 0;

  return {
    selectedRoot,
    selectedType,
    inversion,
    active: state.active === true,
  };
}

function normalizeChordBank(value: unknown): ChordBank {
  if (!Array.isArray(value)) return [];

  return value
    .slice(0, 8)
    .map(chord => chord && typeof chord === 'object' ? normalizeChordSpec(chord) : null);
}

function normalizeChordSequenceEvent(value: unknown): ChordSequenceEvent | null {
  if (!value || typeof value !== 'object') return null;
  const event = value as Partial<ChordSequenceEvent>;
  if (!event.chord || typeof event.chord !== 'object') return null;

  return {
    chord: normalizeChordSpec(event.chord),
    gate: typeof event.gate === 'number' && Number.isFinite(event.gate)
      ? Math.min(0.99, Math.max(0.05, event.gate))
      : 0.5,
    tieSteps: typeof event.tieSteps === 'number' && Number.isFinite(event.tieSteps)
      ? Math.min(63, Math.max(0, Math.round(event.tieSteps)))
      : 0,
    velocity: typeof event.velocity === 'number' && Number.isFinite(event.velocity)
      ? Math.min(127, Math.max(1, Math.round(event.velocity)))
      : DEFAULT_CHORD_VELOCITY,
  };
}

function normalizeChordSequencerState(state: Partial<ChordSequencerState> | null | undefined): ChordSequencerState {
  const sourceSteps = Array.isArray(state?.steps) ? state.steps : [];
  const steps = Array.from({ length: 64 }, (_, index) => normalizeChordSequenceEvent(sourceSteps[index]));

  return {
    bpm: typeof state?.bpm === 'number' && Number.isFinite(state.bpm)
      ? Math.min(300, Math.max(30, state.bpm))
      : 120,
    length: typeof state?.length === 'number' && Number.isFinite(state.length)
      ? Math.min(64, Math.max(1, Math.round(state.length)))
      : 16,
    clockSource: state?.clockSource === 'midi' ? 'midi' : 'internal',
    steps,
  };
}

function getCurrent(): SavedState {
  return normalizeSavedState(load());
}

export function getSavedState(): SavedState | null {
  const state = load();
  return state ? normalizeSavedState(state) : null;
}

export function clearSavedState(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(SCRATCH_OUTPUT_KEY);
  } catch { /* storage unavailable */ }
}

export function saveActiveStreams(ids: string[]): void {
  const state = getCurrent();
  state.activeStreamIds = ids;
  save(state);
}

// Traveler gains persist separately; other mixer edits remain temporary.
let temporaryStreamSettings: Map<string, StreamSettings> | null = null;

export function beginTemporaryStreamSettings(settings: Map<string, StreamSettings>): void {
  const volumes = getCurrent().travelerVolumes;
  temporaryStreamSettings = new Map(Array.from(settings, ([id, setting]) => [
    id, { ...setting, volume: volumes[id] ?? setting.volume },
  ]));
}

export function endTemporaryStreamSettings(): void {
  temporaryStreamSettings = null;
}

export function saveStreamSettings(id: string, settings: StreamSettings): void {
  if (temporaryStreamSettings) {
    const normalized = normalizeStreamSettings(settings);
    temporaryStreamSettings.set(id, normalized);
    const state = getCurrent();
    state.travelerVolumes[id] = normalized.volume;
    save(state);
    return;
  }
  const state = getCurrent();
  state.streams[id] = settings;
  save(state);
}

export function getStreamSettings(id: string): StreamSettings | null {
  return temporaryStreamSettings?.get(id) ?? getCurrent().streams[id] ?? null;
}

export function saveSoloId(soloId: string | null): void {
  const state = getCurrent();
  state.soloId = soloId;
  save(state);
}

export function saveMasterVolume(masterVolume: number): void {
  const state = getCurrent();
  state.masterVolume = masterVolume;
  save(state);
}

export function getMasterVolume(): number {
  return getCurrent().masterVolume;
}

export function getScratchOutput(): number {
  try {
    const stored = localStorage.getItem(SCRATCH_OUTPUT_KEY);
    if (stored !== null) {
      const gain: unknown = JSON.parse(stored);
      if (typeof gain === 'number' && Number.isFinite(gain)) return Math.max(0, Math.min(MAX_SCRATCH_OUTPUT, gain));
    }
  } catch { /* Use the mixer's level when the preference is unavailable. */ }
  const master = load()?.masterVolume;
  return typeof master === 'number' && Number.isFinite(master) ? Math.max(0, Math.min(MAX_SCRATCH_OUTPUT, master)) : 2;
}

export function saveScratchOutput(gain: number): void {
  try {
    localStorage.setItem(SCRATCH_OUTPUT_KEY, String(gain));
  } catch { /* Output still works when storage is unavailable. */ }
}

export function getGlobalFilters(): GlobalFilters {
  return getCurrent().globalFilters;
}

export function saveGlobalFilters(filters: GlobalFilters): void {
  const state = getCurrent();
  state.globalFilters = normalizeGlobalFilters(filters);
  save(state);
}

export function saveGlobalFilterQ(q: number): void {
    if (!Number.isFinite(q)) return;
    const state = getCurrent();
    state.globalFilterQ = Math.max(1, Math.min(100, q));
    save(state);
}

export function getGlobalFilterQ(): number {
    return getCurrent().globalFilterQ;
}

export function saveKeyboardVolume(keyboardVolume: number): void {
  const state = getCurrent();
  state.keyboardVolume = keyboardVolume;
  save(state);
}

export function getKeyboardVolume(): number {
  return getCurrent().keyboardVolume;
}

export function saveMidiKeyboardEnabled(midiKeyboardEnabled: boolean): void {
  const state = getCurrent();
  state.midiKeyboardEnabled = midiKeyboardEnabled;
  save(state);
}

export function getMidiKeyboardEnabled(): boolean {
  return getCurrent().midiKeyboardEnabled;
}

export function saveChordPadVolume(chordPadVolume: number): void {
  const state = getCurrent();
  state.chordPadVolume = chordPadVolume;
  save(state);
}

export function getChordPadVolume(): number {
  return getCurrent().chordPadVolume;
}

export function getChordPadTight(): boolean {
  return getCurrent().chordPadTight;
}

export function saveChordPadTight(tight: boolean): void {
  const state = getCurrent();
  state.chordPadTight = tight;
  save(state);
}

export function saveChordPadState(chordPad: ChordPadState): void {
  const state = getCurrent();
  state.chordPad = normalizeChordPadState(chordPad);
  save(state);
}

export function getChordPadState(): ChordPadState | null {
  return getCurrent().chordPad;
}

export function saveChordBank(chordBank: ChordBank): void {
  const state = getCurrent();
  state.chordBank = normalizeChordBank(chordBank);
  save(state);
}

export function getChordBank(): ChordBank {
  return getCurrent().chordBank;
}

export function saveChordSequencerState(chordSequencer: ChordSequencerState): void {
  const state = getCurrent();
  state.chordSequencer = normalizeChordSequencerState(chordSequencer);
  save(state);
}

export function getChordSequencerState(): ChordSequencerState {
  return getCurrent().chordSequencer;
}

export function saveToneMode(toneMode: ToneMode): void {
  const state = getCurrent();
  state.toneMode = toneMode === 'spectral-snap' || toneMode === 'harmonic-evidence'
    ? toneMode
    : 'bands';
  save(state);
}

export function getToneMode(): ToneMode {
  return getCurrent().toneMode;
}

export function saveHarmonicEvidenceSettings(settings: HarmonicEvidenceSettings): void {
  const state = getCurrent();
  state.harmonicEvidenceSettings = normalizeHarmonicEvidenceSettings(settings);
  save(state);
}

export function getHarmonicEvidenceSettings(): HarmonicEvidenceSettings {
  return getCurrent().harmonicEvidenceSettings;
}

export function removeStreamSettings(id: string): void {
  const state = getCurrent();
  delete state.streams[id];
  save(state);
}

export function getShowTravelerPlace(): boolean {
  return getCurrent().showTravelerPlace;
}

export function saveShowTravelerPlace(show: boolean): void {
  const state = getCurrent();
  state.showTravelerPlace = show;
  save(state);
}

export function normalizeTravelerOctave(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(-3, Math.min(3, Math.round(value))) : 0;
}

export function getTravelerOctave(): number {
  return getCurrent().travelerOctave;
}

export function saveTravelerOctave(value: number): void {
  const state = getCurrent();
  state.travelerOctave = normalizeTravelerOctave(value);
  save(state);
}
