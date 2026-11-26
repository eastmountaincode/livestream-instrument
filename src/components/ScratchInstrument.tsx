import { useCallback, useEffect, useRef, useState } from 'react';
import { useStreamPlayback } from '../hooks/useStreamPlayback';
import { buildChordNotes, CHORD_TYPES, DEFAULT_CHORD, DEFAULT_CHORD_VELOCITY, normalizeChordSpec, NOTE_NAMES } from '../music/chords';
import { getTravelerSources } from '../music/worldTraveler';
import { audioEngine } from '../services/AudioEngine';
import { CHORD_PAD_SOURCE, playChordPadNotes } from '../services/chordPadVoice';
import { createLiveScratch, type LiveScratch, type ScratchState } from '../services/liveScratch';
import { midiService } from '../services/MidiService';
import { endTemporaryStreamSettings, getChordPadState, getChordPadTight, getChordPadVolume, getGlobalFilterQ, getGlobalFilters, getHarmonicEvidenceSettings, getMasterVolume, getScratchOutput, getTravelerOctave, MAX_SCRATCH_OUTPUT, saveScratchOutput } from '../services/storage';
import { fetchAcceptedLiveSources, type LiveSource } from '../services/streams';
import { beginTravelerStationSettings } from '../services/travelerStationSettings';
import { attachWowScratchMidi } from '../services/wowScratchMidi';
import { createWowMidiMonitor } from '../services/wowMidiMonitor';
import { LoadingSpinner } from './LoadingSpinner';
import { UiButton, UiSelect } from './ui';
import { ScratchMidiMonitor } from './ScratchMidiMonitor';
import { ScratchWaveform } from './ScratchWaveform';

// Some browsers grant playback per media element and only during a user gesture.
// Prime this station's element now; the shared stream player fills it later.
function prepareStationAudio() {
  const audio = new Audio();
  void audio.play().catch(() => undefined);
  audio.pause();
  return audio;
}
export default function ScratchInstrument() {
  const [stations, setStations] = useState<LiveSource[]>([]);
  const [stationId, setStationId] = useState('');
  const [catalogError, setCatalogError] = useState('');
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [audioError, setAudioError] = useState('');
  const [state, setState] = useState<ScratchState | null>(null);
  const [initialChord] = useState(() => {
    const saved = getChordPadState();
    return saved ? normalizeChordSpec({ root: saved.selectedRoot, type: saved.selectedType, inversion: saved.inversion }) : DEFAULT_CHORD;
  });
  const [root, setRoot] = useState(initialChord.root);
  const [chord, setChord] = useState(initialChord.type);
  const inversion = initialChord.inversion;
  const [resonance, setResonance] = useState(getGlobalFilterQ);
  const [volume, setVolume] = useState(getScratchOutput);
  const [midi, setMidi] = useState<'off' | 'requesting' | 'on' | 'denied'>('off');
  const [device, setDevice] = useState<string | null>(null);
  const [monitor] = useState(createWowMidiMonitor);
  const physicalRate = useRef(1);
  const physicalCut = useRef<boolean | null>(null);
  const session = useRef<LiveScratch | null>(null);
  const pauseButton = useRef<HTMLButtonElement>(null);
  const detach = useRef<(() => void) | null>(null);
  const generation = useRef(0);
  const midiEnabled = useRef(false);
  const platterActive = useRef(false);
  const dragging = useRef(false);
  const playBeforePlatter = useRef(true);
  const transportPlaying = useRef(true);
  const primedAudio = useRef<HTMLAudioElement | null>(null);
  const hasHistory = useRef(false);
  const { connect, disconnect, resumePlayback, activeIds, statuses } = useStreamPlayback();
  const station = stations.find(item => item.id === stationId);
  const phase = statuses[stationId]?.phase ?? 'idle';
  const stationActive = activeIds.has(stationId);
  const receiving = stationActive && phase === 'playing';
  const getController = useCallback(() => session.current, []);

  useEffect(() => {
    const cancel = new AbortController();
    void fetchAcceptedLiveSources(AbortSignal.any([cancel.signal, AbortSignal.timeout(15000)]))
      .then(({ sources }) => {
        if (cancel.signal.aborted) return;
        const locus = sources.filter(item => /locus sonus/i.test(item.source ?? ''));
        if (!locus.length) throw new Error('No Locus Sonus stations available.');
        setStations(locus);
        setStationId(getTravelerSources(locus)[0]?.id ?? locus[0].id);
      })
      .catch(error => {
        if (!cancel.signal.aborted) setCatalogError(error instanceof Error && error.message.startsWith('No Locus') ? error.message : 'Couldn’t load the station list.');
      });
    return () => cancel.abort();
  }, [catalogAttempt]);

  const closeAudio = useCallback(() => {
    generation.current++;
    if (session.current) {
      audioEngine.allNotesOff(CHORD_PAD_SOURCE);
      detach.current?.();
      session.current.dispose();
      audioEngine.setMasterVolume(getMasterVolume());
    }
    session.current = null;
    detach.current = null;
    hasHistory.current = false;
    platterActive.current = false;
  }, []);

  useEffect(() => closeAudio, [closeAudio]);

  async function start() {
    if (starting || running || !station) return;
    const id = ++generation.current;
    primedAudio.current = prepareStationAudio();
    setStarting(true);
    setAudioError('');
    function fail(error: unknown) {
      if (id !== generation.current) return;
      closeAudio();
      setState(null);
      setRunning(false);
      setStarting(false);
      setAudioError(error instanceof Error ? error.message : 'Couldn’t start audio.');
    }
    try {
      await audioEngine.resume();
      if (id !== generation.current) return;
      const controller = await createLiveScratch(audioEngine.ctx, next => {
        if (id !== generation.current) return;
        hasHistory.current = next.liveSeconds > next.oldestSeconds;
        setState(next);
      }, fail);
      if (id !== generation.current) { controller.dispose(); return; }
      session.current = controller;
      detach.current = audioEngine.insertLiveScratch(controller.node);
      controller.setCut(midiEnabled.current && physicalCut.current === true);
      audioEngine.setChordPadTight(getChordPadTight());
      audioEngine.setTravelerOctave(getTravelerOctave());
      audioEngine.setFilterQ(resonance);
      audioEngine.setMasterVolume(volume);
      audioEngine.setHarmonicEvidenceSettings(getHarmonicEvidenceSettings());
      audioEngine.setGlobalFilters(getGlobalFilters());
      setRunning(true);
      setStarting(false);
    } catch (error) { fail(error); }
  }

  useEffect(() => {
    if (!running || !station) return;
    const audio = session.current;
    hasHistory.current = false;
    platterActive.current = false;
    transportPlaying.current = true;
    audio?.setRecording(false);
    dragging.current = false;
    audio?.reset();
    audio?.setPlaying(true);
    audio?.setPlaybackRate(midiEnabled.current ? physicalRate.current : 1);
    beginTravelerStationSettings([station.id]);
    audioEngine.setTravelerSource(station.id);
    void connect(station, { audioElement: primedAudio.current ?? undefined, useProxyFallback: station.url?.startsWith('http:') });
    primedAudio.current = null;
    return () => {
      if (session.current === audio) audio?.setRecording(false);
      disconnect(station.id);
      endTemporaryStreamSettings();
      audioEngine.setTravelerSource(null);
    };
  }, [running, station, connect, disconnect]);

  useEffect(() => {
    if (receiving) {
      // A station selected here stays audible even if muted in Cicada's mixer.
      audioEngine.setStreamMuted(stationId, false);
    }
    session.current?.setRecording(receiving);
  }, [receiving, stationId, running]);

  useEffect(() => {
    if (!running || !stationActive) return;
    playChordPadNotes(buildChordNotes({ root, type: chord, inversion }), DEFAULT_CHORD_VELOCITY, getChordPadVolume());
    return () => audioEngine.allNotesOff(CHORD_PAD_SOURCE);
  }, [running, stationActive, stationId, root, chord, inversion]);

  useEffect(() => { if (running) audioEngine.setFilterQ(resonance); }, [running, resonance]);
  useEffect(() => { if (running) audioEngine.setMasterVolume(volume); }, [running, volume]);

  useEffect(() => {
    function claimPlatter() {
      if (!midiEnabled.current || !hasHistory.current || dragging.current) return false;
      if (!platterActive.current) {
        playBeforePlatter.current = transportPlaying.current;
        session.current?.setPlaying(false);
        platterActive.current = true;
      }
      return true;
    }
    const release = attachWowScratchMidi({
      onMessage(data, time) {
        if (midiEnabled.current) monitor.ingest(data, time);
      },
      onDeviceChange(name) {
        monitor.reset();
        physicalRate.current = 1;
        session.current?.setPlaybackRate(1);
        setDevice(name);
        physicalCut.current = null;
        session.current?.setCut(false);
        if (platterActive.current) {
          platterActive.current = false;
          session.current?.setPlaying(playBeforePlatter.current);
        }
      },
      onCutChange(cut) {
        physicalCut.current = cut;
        if (midiEnabled.current) session.current?.setCut(cut);
      },
      onPitchChange(rate) {
        physicalRate.current = rate;
        if (midiEnabled.current) session.current?.setPlaybackRate(rate);
      },
      onMove(delta, elapsed, velocity) {
        if (claimPlatter()) session.current?.movePlatter(delta, velocity, elapsed);
      },
      onSteadyForward() {
        if (!platterActive.current || !midiEnabled.current || dragging.current) return;
        platterActive.current = false;
        session.current?.setPlaying(playBeforePlatter.current);
      },
      onPlatterHold() { claimPlatter(); },
    });
    return () => { midiEnabled.current = false; release(); };
  }, [monitor]);

  async function toggleMidi() {
    if (midi === 'on') {
      midiEnabled.current = false;
      monitor.reset();
      session.current?.setPlaybackRate(1);
      session.current?.setCut(false);
      if (platterActive.current) session.current?.setPlaying(playBeforePlatter.current);
      platterActive.current = false;
      setMidi('off');
      return;
    }
    setMidi('requesting');
    const allowed = await midiService.init();
    midiEnabled.current = allowed;
    session.current?.setPlaybackRate(allowed ? physicalRate.current : 1);
    session.current?.setCut(allowed && physicalCut.current === true);
    setMidi(allowed ? 'on' : 'denied');
  }

  function togglePlaybackHere() {
    const resume = platterActive.current || !transportPlaying.current;
    platterActive.current = false;
    transportPlaying.current = resume;
    session.current?.setPlaying(resume);
  }

  function returnToStream() {
    platterActive.current = false;
    transportPlaying.current = true;
    session.current?.goLive();
    pauseButton.current?.focus({ preventScroll: true });
  }

  // Leave more slider travel for matching everyday levels; the upper half boosts quiet stations.
  function changeOutput(position: number) {
    const gain = MAX_SCRATCH_OUTPUT * (position / 100) ** 2;
    setVolume(gain);
    saveScratchOutput(gain);
  }

  const outputLabel = `${Math.round(volume * 100)}%`;
  const history = !!state && state.liveSeconds > state.oldestSeconds;
  const midiSupported = typeof navigator.requestMIDIAccess === 'function';
  return (
    <main className="instrument-ui min-h-screen bg-ground text-copy">
      <div className="border-b border-ink bg-ground">
        <header className="mx-auto flex max-w-[1120px] items-baseline gap-3 px-4 py-2 md:py-3">
          <a href="/" className="brand-title text-2xl md:text-5xl" aria-label="Cicada instrument">Cicada</a>
          <h1 className="text-sm font-semibold">Scratch</h1>
        </header>
      </div>
      <div className="mx-auto max-w-[1120px] px-4 pt-3 pb-4">
        <div className="scratch-instrument border border-ink bg-paper p-3">
          <div className="scratch-source">
            <label className="scratch-field"><span>Locus Sonus station</span>
              <UiSelect aria-label="Station" value={stationId} disabled={!stations.length || starting} onChange={e => {
                if (running) primedAudio.current = prepareStationAudio();
                setStationId(e.target.value);
              }}>
                {!stations.length && <option value="">{catalogError ? 'Unavailable' : 'Loading stations…'}</option>}
                {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </UiSelect>
            </label>
            {!running && <UiButton disabled={!station || starting} onClick={start}>{starting ? 'Starting…' : 'Start audio'}</UiButton>}
            {running && ['resolving', 'opening', 'buffering', 'reconnecting'].includes(phase) && <LoadingSpinner label="Connecting to station" />}
            {running && phase === 'blocked' && <UiButton onClick={() => resumePlayback(stationId)}>Resume stream</UiButton>}
            {running && (phase === 'failed' || phase === 'stalled') && station &&
              <UiButton onClick={() => void connect(station, { reconnect: true, audioElement: prepareStationAudio(), useProxyFallback: station.url?.startsWith('http:') })}>Retry station</UiButton>}
            <div className="scratch-midi">
              {midiSupported && <UiButton disabled={midi === 'requesting'} onClick={toggleMidi}>{midi === 'on' ? 'Disconnect WOW' : midi === 'requesting' ? 'Connecting…' : 'Connect WOW'}</UiButton>}
              <span role="status">{!midiSupported ? 'Web MIDI unavailable in this browser' : midi === 'on' && !device ? 'Waiting for WOW' : midi === 'denied' ? 'MIDI access unavailable' : ''}</span>
            </div>
          </div>
          {catalogError && <p role="alert">{catalogError} <UiButton onClick={() => { setCatalogError(''); setCatalogAttempt(n => n + 1); }}>Retry</UiButton></p>}
          {audioError && <p role="alert">{audioError}</p>}
          <ScratchWaveform key={stationId} state={state} controller={getController} onGesture={(active, playing) => { dragging.current = active; platterActive.current = false; transportPlaying.current = playing; }} />
          {history && state && (
            <div className="scratch-transport">
              <UiButton ref={pauseButton} onClick={togglePlaybackHere}>{state.playing ? 'Pause here' : 'Resume from here'}</UiButton>
              {!state.followingLive && <UiButton onClick={returnToStream}>Return to live stream</UiButton>}
            </div>
          )}
          <div className="scratch-effects">
            <label className="scratch-field"><span>Root</span><UiSelect value={root} onChange={e => setRoot(Number(e.target.value))}>{NOTE_NAMES.map((n, i) => <option key={n} value={i}>{n}</option>)}</UiSelect></label>
            <label className="scratch-field"><span>Chord</span><UiSelect value={chord} onChange={e => setChord(e.target.value)}>{Object.entries(CHORD_TYPES).map(([key, c]) => <option key={key} value={key}>{c.label}</option>)}</UiSelect></label>
            <label className="scratch-field"><span>Resonance <output>{Math.round(resonance)}</output></span><input type="range" aria-label="Resonance" min="1" max="100" value={resonance} onChange={e => setResonance(Number(e.target.value))} /></label>
            <label className="scratch-field">
              <span>Output <output>{outputLabel}</output></span>
              <input type="range" aria-label="Output volume" aria-valuetext={outputLabel}
                min="0" max="100" step="0.1" value={100 * Math.sqrt(volume / MAX_SCRATCH_OUTPUT)}
                onChange={e => changeOutput(e.target.valueAsNumber)} />
            </label>
          </div>
          {midi === 'on' && device && <ScratchMidiMonitor monitor={monitor} />}
        </div>
      </div>
    </main>
  );
}
