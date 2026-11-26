import { useCallback, useEffect, useRef, useState } from 'react';
import { useStreamPlayback } from '../hooks/useStreamPlayback';
import { buildChordNotes, CHORD_TYPES, DEFAULT_CHORD, DEFAULT_CHORD_VELOCITY, NOTE_NAMES } from '../music/chords';
import { audioEngine } from '../services/AudioEngine';
import { createLiveScratch, type LiveScratch, type ScratchState } from '../services/liveScratch';
import { midiService } from '../services/MidiService';
import { getChordPadState, getGlobalFilterQ, getGlobalFilters, getHarmonicEvidenceSettings, getMasterVolume, getToneMode } from '../services/storage';
import { fetchAcceptedLiveSources, type LiveSource } from '../services/streams';
import { attachWowScratchMidi } from '../services/wowScratchMidi';
import { ScratchWaveform } from './ScratchWaveform';

const voice = 'scratch-chord';

// Some browsers grant playback per media element and only during a user gesture.
// Prime this station's element now; the shared stream player fills it later.
function prepareStationAudio() {
  const audio = new Audio();
  void audio.play().catch(() => undefined);
  audio.pause();
  return audio;
}
const phaseText = {
  idle: 'Ready', resolving: 'Opening stream…', opening: 'Opening stream…', buffering: 'Buffering…',
  playing: 'Receiving audio', stalled: 'Stream stalled', reconnecting: 'Reconnecting…',
  blocked: 'Playback blocked', failed: 'Stream unavailable',
};

export default function ScratchInstrument() {
  const [stations, setStations] = useState<LiveSource[]>([]);
  const [stationId, setStationId] = useState('');
  const [catalogError, setCatalogError] = useState('');
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [audioError, setAudioError] = useState('');
  const [state, setState] = useState<ScratchState | null>(null);
  const [initialChord] = useState(getChordPadState);
  const [root, setRoot] = useState(initialChord?.selectedRoot ?? DEFAULT_CHORD.root);
  const [chord, setChord] = useState(initialChord?.selectedType ?? DEFAULT_CHORD.type);
  const inversion = initialChord?.inversion ?? 0;
  const [resonance, setResonance] = useState(getGlobalFilterQ);
  const [volume, setVolume] = useState(getMasterVolume);
  const [midi, setMidi] = useState<'off' | 'requesting' | 'on' | 'denied'>('off');
  const [device, setDevice] = useState<string | null>(null);
  const session = useRef<LiveScratch | null>(null);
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
  const receiving = activeIds.has(stationId) && phase === 'playing';
  const getController = useCallback(() => session.current, []);

  useEffect(() => {
    const cancel = new AbortController();
    void fetchAcceptedLiveSources(AbortSignal.any([cancel.signal, AbortSignal.timeout(15000)]))
      .then(({ sources }) => {
        if (cancel.signal.aborted) return;
        const locus = sources.filter(item => /locus sonus/i.test(item.source ?? ''));
        if (!locus.length) throw new Error('No Locus Sonus stations available.');
        setStations(locus);
        setStationId(locus.find(item => item.id === 'locus-flucc-wien')?.id ?? locus[0].id);
      })
      .catch(error => {
        if (!cancel.signal.aborted) setCatalogError(error instanceof Error && error.message.startsWith('No Locus') ? error.message : 'Couldn’t load the station list.');
      });
    return () => cancel.abort();
  }, [catalogAttempt]);

  const closeAudio = useCallback(() => {
    generation.current++;
    if (session.current) {
      audioEngine.allNotesOff(voice);
      detach.current?.();
      session.current.dispose();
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
      audioEngine.setToneMode(getToneMode());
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
    void connect(station, { audioElement: primedAudio.current ?? undefined, useProxyFallback: station.url?.startsWith('http:') });
    primedAudio.current = null;
    return () => {
      if (session.current === audio) audio?.setRecording(false);
      disconnect(station.id);
    };
  }, [running, station, connect, disconnect]);

  useEffect(() => {
    if (receiving) {
      // A station selected here stays audible even if muted in Cicada's mixer.
      audioEngine.setStreamMuted(stationId, false);
      if (audioEngine.getStreamVolume(stationId) === 0) audioEngine.setStreamVolume(stationId, 1);
    }
    session.current?.setRecording(receiving);
  }, [receiving, stationId, running]);

  useEffect(() => {
    if (!running) return;
    for (const note of buildChordNotes({ root, type: chord, inversion })) audioEngine.noteOn(note, DEFAULT_CHORD_VELOCITY, voice);
    return () => audioEngine.allNotesOff(voice);
  }, [running, root, chord, inversion]);

  useEffect(() => { if (running) audioEngine.setFilterQ(resonance); }, [running, resonance]);
  useEffect(() => { if (running) audioEngine.setMasterVolume(volume); }, [running, volume]);

  useEffect(() => {
    const release = attachWowScratchMidi({
      onDeviceChange(name) {
        setDevice(name);
        if (!name && platterActive.current) {
          platterActive.current = false;
          session.current?.setPlaying(playBeforePlatter.current);
        }
      },
      onMove(delta, elapsed) {
        if (!midiEnabled.current || !hasHistory.current || dragging.current) return;
        if (!platterActive.current) {
          playBeforePlatter.current = transportPlaying.current;
          session.current?.setPlaying(false);
        }
        platterActive.current = true;
        session.current?.scrubBy(delta, elapsed);
      },
    });
    return () => { midiEnabled.current = false; release(); };
  }, []);

  async function toggleMidi() {
    if (midi === 'on') {
      midiEnabled.current = false;
      if (platterActive.current) session.current?.setPlaying(playBeforePlatter.current);
      platterActive.current = false;
      setMidi('off');
      return;
    }
    setMidi('requesting');
    const allowed = await midiService.init();
    midiEnabled.current = allowed;
    setMidi(allowed ? 'on' : 'denied');
  }

  const history = !!state && state.liveSeconds > state.oldestSeconds;
  const midiSupported = typeof navigator.requestMIDIAccess === 'function';
  return (
    <main className="scratch-page">
      <header className="scratch-header"><a href="/" className="brand-title" aria-label="Cicada instrument">Cicada</a><h1>Scratch</h1></header>
      <div className="scratch-instrument">
        <div className="scratch-source">
          <label className="scratch-field"><span>Locus Sonus station</span>
            <select aria-label="Station" value={stationId} disabled={!stations.length || starting} onChange={e => {
              if (running) primedAudio.current = prepareStationAudio();
              setStationId(e.target.value);
            }}>
              {!stations.length && <option value="">{catalogError ? 'Unavailable' : 'Loading stations…'}</option>}
              {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          {!running && <button type="button" className="scratch-primary" disabled={!station || starting} onClick={start}>{starting ? 'Starting…' : 'Start audio'}</button>}
          {running && <span className="scratch-status" role="status">{phaseText[phase]}</span>}
          {running && phase === 'blocked' && <button type="button" onClick={() => resumePlayback(stationId)}>Resume stream</button>}
          {running && (phase === 'failed' || phase === 'stalled') && station &&
            <button type="button" onClick={() => void connect(station, { reconnect: true, audioElement: prepareStationAudio(), useProxyFallback: station.url?.startsWith('http:') })}>Retry station</button>}
        </div>
        {catalogError && <p role="alert">{catalogError} <button type="button" onClick={() => { setCatalogError(''); setCatalogAttempt(n => n + 1); }}>Retry</button></p>}
        {audioError && <p role="alert">{audioError}</p>}
        <ScratchWaveform key={stationId} state={state} controller={getController} onGesture={(active, playing) => { dragging.current = active; platterActive.current = false; transportPlaying.current = playing; }} />
        <div className="scratch-transport">
          <div className="scratch-buttons">
            <button type="button" disabled={!history} onClick={() => { platterActive.current = false; transportPlaying.current = !state?.playing; session.current?.setPlaying(transportPlaying.current); }}>
              {state?.playing && history ? 'Pause' : 'Play'}
            </button>
            <button type="button" disabled={!history} onClick={() => { platterActive.current = false; transportPlaying.current = true; session.current?.goLive(); }}>Go live</button>
          </div>
          <div className="scratch-midi">
            {midiSupported && <button type="button" disabled={midi === 'requesting'} onClick={toggleMidi}>{midi === 'on' ? 'Disconnect WOW' : midi === 'requesting' ? 'Connecting…' : 'Connect WOW'}</button>}
            <span role="status">{!midiSupported ? 'Web MIDI unavailable in this browser' : midi === 'on' ? device ?? 'Waiting for WOW' : midi === 'denied' ? 'MIDI access unavailable' : ''}</span>
          </div>
        </div>
        <div className="scratch-effects">
          <label className="scratch-field"><span>Root</span><select value={root} onChange={e => setRoot(Number(e.target.value))}>{NOTE_NAMES.map((n, i) => <option key={n} value={i}>{n}</option>)}</select></label>
          <label className="scratch-field"><span>Chord</span><select value={chord} onChange={e => setChord(e.target.value)}>{Object.entries(CHORD_TYPES).map(([key, c]) => <option key={key} value={key}>{c.label}</option>)}</select></label>
          <label className="scratch-field"><span>Resonance <output>{Math.round(resonance)}</output></span><input type="range" aria-label="Resonance" min="1" max="100" value={resonance} onChange={e => setResonance(Number(e.target.value))} /></label>
          <label className="scratch-field"><span>Output <output>{Math.round(volume * 100)}%</output></span><input type="range" aria-label="Output volume" min="0" max="8" step="0.01" value={volume} onChange={e => setVolume(Number(e.target.value))} /></label>
        </div>
      </div>
    </main>
  );
}
