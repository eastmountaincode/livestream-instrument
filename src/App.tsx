import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { WorldTraveler } from './components/WorldTraveler';
import { useWorldTraveler } from './hooks/useWorldTraveler';
import { StreamSelector } from './components/StreamSelector';
import { SourceBackdrop } from './components/SourceBackdrop';
import { Keyboard } from './components/Keyboard';
import { ChordPad } from './components/ChordPad';
import { ChordSequencer } from './components/ChordSequencer';
import { Visualizer } from './components/Visualizer';
import { Controls } from './components/Controls';
import { MidiPanel } from './components/MidiPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { Panel } from './components/ui';
import { useStreamPlayback } from './hooks/useStreamPlayback';
import { useGlobalFilters } from './hooks/useGlobalFilters';
import { useGlobalResonance } from './hooks/useGlobalResonance';
import { midiService } from './services/MidiService';
import { audioEngine } from './services/AudioEngine';
import { getSavedState, getKeyboardVolume, getChordPadVolume, getChordSequencerState, saveActiveStreams, saveSoloId, getShowTravelerPlace, saveShowTravelerPlace } from './services/storage';
import { fetchAcceptedLiveSources, type LiveSource } from './services/streams';
import {
  DEFAULT_CHORD,
  normalizeChordSpec,
  type ChordPerformanceEvent,
  type ChordSpec,
} from './music/chords';

type PanelKey = 'sources' | 'mixer' | 'keyboard' | 'chords' | 'io' | 'sequencer' | 'settings';

const SOURCE_LOAD_RETRIES = 3;
const SOURCE_LOAD_RETRY_DELAY_MS = 700;
const SHOW_CHORD_SEQUENCER = false;

function getInitialOpenPanels(): Record<PanelKey, boolean> {
  const compact = typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches;

  return {
    sources: true,
    mixer: !compact,
    keyboard: true,
    chords: !compact,
    io: false,
    sequencer: !compact,
    settings: false,
  };
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

function App() {
  const { filterQ, updateFilterQ } = useGlobalResonance();
  const { filters, updateFilters } = useGlobalFilters();
  const [savedStateOnLoad] = useState(() => getSavedState());
  const restoredStreamsRef = useRef(false);
  const defaultTravelerStartedRef = useRef(false);
  const [started, setStarted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [devModeEnabled, setDevModeEnabled] = useState(false);
  const [showTravelerPlace, setShowTravelerPlace] = useState(getShowTravelerPlace);
  const changeShowTravelerPlace = useCallback((show: boolean) => {
    setShowTravelerPlace(show);
    saveShowTravelerPlace(show);
  }, []);
  const [soloId, setSoloId] = useState<string | null>(() => {
    const savedSoloId = savedStateOnLoad?.soloId;
    return savedSoloId && savedStateOnLoad?.activeStreamIds.includes(savedSoloId)
      ? savedSoloId
      : null;
  });
  const [openPanels, setOpenPanels] = useState<Record<PanelKey, boolean>>(() => getInitialOpenPanels());
  const [keyboardVolume, setKeyboardVolume] = useState(() => getKeyboardVolume());
  const [chordPadVolume, setChordPadVolume] = useState(() => getChordPadVolume());
  const [sequencerClockSource, setSequencerClockSource] = useState(() => getChordSequencerState().clockSource);
  const [selectedChord, setSelectedChord] = useState<ChordSpec>(() => {
    const savedChord = savedStateOnLoad?.chordPad;
    return savedChord
      ? normalizeChordSpec({ root: savedChord.selectedRoot, type: savedChord.selectedType, inversion: savedChord.inversion })
      : DEFAULT_CHORD;
  });
  const [chordPerformanceEvent, setChordPerformanceEvent] = useState<ChordPerformanceEvent | null>(null);
  const [availableSources, setAvailableSources] = useState<LiveSource[]>([]);
  const [sourceLoadError, setSourceLoadError] = useState('');
  const [sourcesReady, setSourcesReady] = useState(false);
  const handleStreamDisconnected = useCallback((sourceId: string) => {
    setSoloId(currentSoloId => currentSoloId === sourceId ? null : currentSoloId);
  }, []);

  const hasSavedStreams = savedStateOnLoad?.activeStreamIds?.length ?? 0;
  const {
    activeIds,
    wantedIds,
    statuses,
    connect,
    disconnect,
  } = useStreamPlayback({
    onConnected: () => { setLoading(false); },
    onDisconnected: handleStreamDisconnected,
  });
  const traveler = useWorldTraveler({ sources: availableSources, wantedIds, activeIds, connect, disconnect });
  const travelerMixerIds = useMemo(() => new Set(traveler.slots.map(source => source.id)), [traveler.slots]);
  const streamConnected = activeIds.size > 0;

  useEffect(() => {
    midiService.init();
  }, []);

  useEffect(() => {
    const toggleDevMode = (event: KeyboardEvent) => {
      if (event.code !== 'KeyB' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;

      const target = event.target;
      const isTextEntry = target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || (target instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button'].includes(target.type))
        || (target instanceof HTMLElement && target.isContentEditable);

      if (isTextEntry) return;
      setDevModeEnabled(enabled => !enabled);
    };

    window.addEventListener('keydown', toggleDevMode);
    return () => window.removeEventListener('keydown', toggleDevMode);
  }, []);

  useEffect(() => {
    midiService.setInputVolume(keyboardVolume);
  }, [keyboardVolume]);

  useEffect(() => {
    if (!started) return;
    let cancelled = false;

    async function loadSources() {
      for (let attempt = 1; attempt <= SOURCE_LOAD_RETRIES; attempt++) {
        try {
          const result = await fetchAcceptedLiveSources();

          if (cancelled) return;
          // Restore the normal mix before Traveler takes its session snapshot.
          if (!restoredStreamsRef.current) {
            restoredStreamsRef.current = true;
            for (const id of savedStateOnLoad?.activeStreamIds ?? []) {
              const source = result.sources.find(candidate => candidate.id === id);
              if (source) void connect(source);
            }
          }
          setAvailableSources(result.sources);
          setSourceLoadError('');
          setSourcesReady(true);
          return;
        } catch (error) {
          if (attempt < SOURCE_LOAD_RETRIES) {
            await wait(SOURCE_LOAD_RETRY_DELAY_MS * attempt);
            continue;
          }

          if (cancelled) return;
          setAvailableSources([]);
          setSourceLoadError(error instanceof Error ? error.message : 'Failed to load stream catalog');
          setSourcesReady(true);
        }
      }
    }

    void loadSources();
    return () => {
      cancelled = true;
    };
  }, [connect, savedStateOnLoad, started]);

  const toggleTraveler = traveler.toggle;
  const travelerSourceCount = traveler.slots.length;
  useEffect(() => {
    if (!sourcesReady || defaultTravelerStartedRef.current || travelerSourceCount === 0) return;
    defaultTravelerStartedRef.current = true;
    toggleTraveler();
  }, [sourcesReady, travelerSourceCount, toggleTraveler]);

  useEffect(() => {
    if (restoredStreamsRef.current && !traveler.enabled) {
      saveActiveStreams(Array.from(wantedIds));
    }
  }, [wantedIds, traveler.enabled]);

  useEffect(() => {
    saveSoloId(soloId);
  }, [soloId]);

  useEffect(() => {
    if (started) {
      audioEngine.setStreamSolo(soloId);
    }
  }, [soloId, started]);

  useEffect(() => {
    if (!started || !('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = activeIds.size > 0 ? 'playing' : 'none';

    return () => {
      navigator.mediaSession.playbackState = 'none';
    };
  }, [activeIds.size, started]);

  const handleStart = useCallback(async () => {
    setLoading(true);
    void audioEngine.resume().catch(() => undefined);
    setStarted(true);
    setLoading(false);
  }, []);

  const togglePanel = useCallback((key: PanelKey) => {
    setOpenPanels(prev => ({ ...prev, [key]: !prev[key] }));
  }, []);

  if (!started) {
    return (
      <div className={`instrument-ui flex min-h-screen flex-col items-center justify-center gap-6 bg-ground px-4 text-copy ${devModeEnabled ? 'dev-mode-enabled' : ''}`}>
        <div className="border border-ink bg-paper px-8 py-7 text-center">
          <h1 className="brand-title text-4xl leading-none">Cicada</h1>
        </div>
        <button
          onClick={handleStart}
          disabled={loading}
          className="border border-ink bg-paper px-8 py-3 text-sm font-semibold uppercase text-copy hover:bg-ink hover:text-paper disabled:cursor-wait disabled:bg-surface"
        >
          {loading ? 'Connecting...' : hasSavedStreams ? 'Resume Session' : 'Start'}
        </button>
        <a href="/scratch" className="text-sm underline underline-offset-4">Scratch</a>
      </div>
    );
  }

  const shouldEqualizeTopPanels = openPanels.sources && openPanels.keyboard;

  return (
    <div
      className={`instrument-ui relative min-h-screen bg-ground text-copy ${devModeEnabled ? 'dev-mode-enabled' : ''}`}
      data-dev-mode={devModeEnabled ? 'on' : 'off'}
    >
      <SourceBackdrop activeIds={activeIds} sources={availableSources} />
      {traveler.enabled && showTravelerPlace && (
        <div className="traveler-place-display" aria-live="polite" aria-atomic="true">
          {traveler.slots.find(source => source.id === traveler.selectedId)?.label}
        </div>
      )}

      <div className="sticky top-0 z-30 border-b border-ink bg-ground">
        <header className="mx-auto grid max-w-[1120px] grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-2 px-4 py-2 md:grid-cols-[auto_minmax(280px,1fr)_auto] md:py-3">
          <h1 className="brand-title text-2xl leading-none text-copy md:text-5xl">Cicada</h1>
          <Visualizer />
          <a href="/scratch" className="self-center px-1 py-2 font-mono text-xs underline underline-offset-4">Scratch</a>
        </header>
      </div>

      <main className="mx-auto flex max-w-[1120px] flex-col gap-3 px-4 pb-4 pt-3">
        <div className={`flex flex-col gap-3 lg:flex-row ${shouldEqualizeTopPanels ? 'lg:items-stretch' : 'lg:items-start'}`}>
          <div className="flex lg:w-[340px] lg:shrink-0">
            <Panel
              title="Live Sources"
              open={openPanels.sources}
              onToggle={() => togglePanel('sources')}
              className={shouldEqualizeTopPanels ? 'h-full' : ''}
              keepMounted
            >
              <div className="grid gap-2">
                <label className="flex items-center gap-2 font-mono text-[10px] font-semibold uppercase">
                  <input type="checkbox" checked={traveler.enabled} disabled={!sourcesReady} onChange={traveler.toggle} />
                  World Traveler
                </label>
                {traveler.enabled ? <WorldTraveler
                  selectedId={traveler.selectedId} slots={traveler.slots} sources={availableSources} statuses={statuses}
                  onSelect={traveler.select} onConnect={connect}
                /> : <StreamSelector
                sources={availableSources}
                sourceLoadError={sourceLoadError}
                sourcesReady={sourcesReady}
                activeIds={activeIds}
                wantedIds={wantedIds}
                statuses={statuses}
                onConnect={connect}
                onDisconnect={disconnect}
              />}
              </div>
            </Panel>
          </div>

          <div className="flex lg:min-w-0 lg:flex-1">
            <Panel
              title="Keyboard"
              open={openPanels.keyboard}
              onToggle={() => togglePanel('keyboard')}
              className={shouldEqualizeTopPanels ? 'h-full' : ''}
            >
              <Keyboard streamConnected={streamConnected} inputVolume={keyboardVolume} />
            </Panel>
          </div>
        </div>

        <Panel
          title="Track Mixer"
          open={openPanels.mixer}
          onToggle={() => togglePanel('mixer')}
          meta={`${traveler.enabled ? traveler.slots.length : activeIds.size} Tracks`}
        >
          <Controls
            key={traveler.enabled ? 'traveler' : 'normal'}
            numbered={traveler.enabled}
            travelerOctave={traveler.enabled ? { value: traveler.octave, onChange: traveler.changeOctave } : undefined}
            filters={filters}
            onFiltersChange={updateFilters}
            filterQ={filterQ}
            onFilterQChange={updateFilterQ}
            activeSourceIds={traveler.enabled ? travelerMixerIds : activeIds}
            soloId={traveler.enabled ? traveler.selectedId : soloId}
            onSoloChange={traveler.enabled ? id => { if (id) traveler.select(id); } : setSoloId}
            sources={availableSources}
            keyboardVolume={keyboardVolume}
            chordPadVolume={chordPadVolume}
            onKeyboardVolumeChange={setKeyboardVolume}
            onChordPadVolumeChange={setChordPadVolume}
            onRemoveSource={traveler.enabled ? undefined : disconnect}
          />
        </Panel>

        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_340px]">
          <Panel
            title="Chord Pad"
            open={openPanels.chords}
            onToggle={() => togglePanel('chords')}
            className="self-start"
            keepMounted
          >
            <ChordPad
              streamConnected={streamConnected}
              inputVolume={chordPadVolume}
              onSelectionChange={setSelectedChord}
              onPerformanceEvent={setChordPerformanceEvent}
            />
          </Panel>

          <Panel
            title="MIDI / Sync"
            open={openPanels.io}
            onToggle={() => togglePanel('io')}
            className="self-start"
          >
            <MidiPanel
              clockSource={sequencerClockSource}
              onClockSourceChange={setSequencerClockSource}
            />
          </Panel>
        </div>

        {SHOW_CHORD_SEQUENCER && (
          <Panel
            title="Chord Sequencer"
            open={openPanels.sequencer}
            onToggle={() => togglePanel('sequencer')}
            keepMounted
          >
            <ChordSequencer
              streamConnected={streamConnected}
              inputVolume={chordPadVolume}
              selectedChord={selectedChord}
              performanceEvent={chordPerformanceEvent}
              clockSource={sequencerClockSource}
            />
          </Panel>
        )}

        <Panel
          title="Settings"
          open={openPanels.settings}
          onToggle={() => togglePanel('settings')}
          keepMounted
        >
          <SettingsPanel
            showTravelerPlace={showTravelerPlace}
            onShowTravelerPlaceChange={changeShowTravelerPlace}
          />
        </Panel>
      </main>
    </div>
  );
}

export default App;
