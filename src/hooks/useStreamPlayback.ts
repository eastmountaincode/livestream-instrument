import { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { audioEngine } from '../services/AudioEngine';
import { openBufferedStream, supportsBufferedStream } from '../services/bufferedStream';
import { getOrcasoundStreamUrl, type LiveSource } from '../services/streams';
import { MAX_STREAM_VOLUME, getStreamSettings, saveStreamSettings, type StreamSettings } from '../services/storage';

export type StreamPlaybackPhase =
  | 'idle'
  | 'resolving'
  | 'opening'
  | 'buffering'
  | 'playing'
  | 'stalled'
  | 'reconnecting'
  | 'blocked'
  | 'failed';

export interface StreamPlaybackStatus {
  sourceId: string;
  phase: StreamPlaybackPhase;
  message: string;
  attempt: number;
  updatedAt: number;
  nextRetryAt?: number;
  readyState?: number;
  networkState?: number;
  mediaTime?: number;
  bufferedSeconds?: number;
  usingProxyFallback?: boolean;
}

interface UseStreamPlaybackOptions {
  defaultStreamSettings?: Record<string, Partial<StreamSettings>>;
  onConnected?: () => void;
  onDisconnected?: (sourceId: string) => void;
}

interface ActiveStream {
  source: LiveSource;
  audio: HTMLAudioElement;
  hls?: Hls;
  stopBufferedStream?: () => void;
  resumePlayback?: () => void;
  cleanup?: () => void;
  reconnectTimerId?: number;
  watchdogId?: number;
  ready: boolean;
  lastProgressAt: number;
  lastCurrentTime: number;
  healthySince: number | null;
  reconnectAttempt: number;
  hadSuccessfulPlayback: boolean;
  usingProxyFallback: boolean;
  notifiedConnected: boolean;
}

interface CleanupActiveStreamOptions {
  removeAudioChannel?: boolean;
  preserveSolo?: boolean;
}

export interface StreamConnectOptions {
  audioElement?: HTMLAudioElement;
  reconnect?: boolean;
  reconnectAttempt?: number;
  hadSuccessfulPlayback?: boolean;
  useProxyFallback?: boolean;
}

// Environmental streams trade a few seconds of live latency for continuous audio.
const STREAM_BUFFER_SECONDS = 12;
const STREAM_WATCHDOG_INTERVAL_MS = 5_000;
const STREAM_STALL_TIMEOUT_MS = 35_000;
const STREAM_RECONNECT_DELAY_MS = 1_500;
const STREAM_MAX_START_ATTEMPTS = 3;
const STREAM_MAX_RECONNECT_BACKOFF_MS = 45_000;
const LIVE_EDGE_DRIFT_SECONDS = 20;
const MAX_HLS_RECOVERIES_BEFORE_RECONNECT = 3;

function shouldUseProxyFirst(source: LiveSource): boolean {
  if (!source.url || !source.proxyUrl || typeof window === 'undefined') return false;
  return window.location.protocol === 'https:' && source.url.startsWith('http:');
}

function bufferedAhead(audio: HTMLAudioElement): number {
  for (let i = 0; i < audio.buffered.length; i++) {
    if (audio.buffered.start(i) <= audio.currentTime + 0.05 && audio.buffered.end(i) >= audio.currentTime) {
      return Math.max(0, audio.buffered.end(i) - audio.currentTime);
    }
  }
  return 0;
}

function readMediaState(audio: HTMLAudioElement) {
  return {
    readyState: audio.readyState,
    networkState: audio.networkState,
    mediaTime: Math.round(audio.currentTime * 1000) / 1000,
    bufferedSeconds: Math.round(bufferedAhead(audio) * 1000) / 1000,
  };
}

function formatAttempt(attempt: number): string {
  return attempt > 0 ? `attempt ${attempt}` : 'first try';
}

export function useStreamPlayback({
  defaultStreamSettings = {},
  onConnected,
  onDisconnected,
}: UseStreamPlaybackOptions = {}) {
  const [activeIds, setActiveIds] = useState<Set<string>>(new Set());
  const [wantedIds, setWantedIds] = useState<Set<string>>(new Set());
  const [statuses, setStatuses] = useState<Record<string, StreamPlaybackStatus>>({});
  const activeStreams = useRef<Map<string, ActiveStream>>(new Map());
  const defaultsRef = useRef(defaultStreamSettings);
  const onConnectedRef = useRef(onConnected);
  const onDisconnectedRef = useRef(onDisconnected);

  useEffect(() => {
    defaultsRef.current = defaultStreamSettings;
  }, [defaultStreamSettings]);

  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  useEffect(() => {
    onDisconnectedRef.current = onDisconnected;
  }, [onDisconnected]);

  const setStatus = useCallback((
    sourceId: string,
    status: Omit<StreamPlaybackStatus, 'sourceId' | 'updatedAt'>,
  ) => {
    setStatuses(prev => ({
      ...prev,
      [sourceId]: {
        sourceId,
        updatedAt: Date.now(),
        ...status,
      },
    }));
  }, []);

  const removeStatus = useCallback((sourceId: string) => {
    setStatuses(prev => {
      if (!prev[sourceId]) return prev;
      const next = { ...prev };
      delete next[sourceId];
      return next;
    });
  }, []);

  const cleanupActiveStream = useCallback((
    sourceId: string,
    { removeAudioChannel = true, preserveSolo = false }: CleanupActiveStreamOptions = {},
  ) => {
    const stream = activeStreams.current.get(sourceId);
    if (!stream) {
      if (removeAudioChannel) audioEngine.removeStream(sourceId, { preserveSolo });
      return;
    }

    if (stream.reconnectTimerId) window.clearTimeout(stream.reconnectTimerId);
    if (stream.watchdogId) window.clearInterval(stream.watchdogId);
    stream.cleanup?.();
    stream.hls?.destroy();
    stream.stopBufferedStream?.();
    stream.audio.pause();
    stream.audio.removeAttribute('src');
    stream.audio.load();
    if (removeAudioChannel) audioEngine.removeStream(sourceId, { preserveSolo });
    activeStreams.current.delete(sourceId);
  }, []);

  const disconnect = useCallback((sourceId: string) => {
    cleanupActiveStream(sourceId);
    setWantedIds(prev => {
      const next = new Set(prev);
      next.delete(sourceId);
      return next;
    });
    setActiveIds(prev => {
      const next = new Set(prev);
      next.delete(sourceId);
      return next;
    });
    removeStatus(sourceId);
    onDisconnectedRef.current?.(sourceId);
  }, [cleanupActiveStream, removeStatus]);

  const connect = useCallback(async (source: LiveSource, options: StreamConnectOptions = {}) => {
    if (activeStreams.current.has(source.id) && !options.reconnect) return;

    if (options.reconnect) {
      cleanupActiveStream(source.id, { preserveSolo: true });
      setActiveIds(prev => {
        const next = new Set(prev);
        next.delete(source.id);
        return next;
      });
    }

    setWantedIds(prev => new Set(prev).add(source.id));

    const attempt = options.reconnectAttempt ?? 0;
    setStatus(source.id, {
      phase: 'resolving',
      message: options.reconnect ? `Rebuilding stream (${formatAttempt(attempt)})` : 'Resolving source',
      attempt,
      usingProxyFallback: options.useProxyFallback,
    });

    void audioEngine.resume().catch(() => undefined);

    const bufferedPlayback = supportsBufferedStream(source);
    let fillingBuffer = bufferedPlayback;
    let transportFailure: string | null = null;
    let lastBufferedEnd = 0;
    let lastDataAt = Date.now();
    const audio = options.audioElement ?? new Audio();
    // Playback is explicit so autoplay cannot bypass the continuity buffer.
    audio.autoplay = false;
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';
    audio.setAttribute('playsinline', 'true');

    const stream: ActiveStream = {
      source,
      audio,
      ready: false,
      lastProgressAt: Date.now(),
      lastCurrentTime: 0,
      healthySince: null,
      reconnectAttempt: attempt,
      hadSuccessfulPlayback: options.hadSuccessfulPlayback ?? false,
      usingProxyFallback: options.useProxyFallback ?? false,
      notifiedConnected: false,
    };
    activeStreams.current.set(source.id, stream);

    const isCurrentStream = () => activeStreams.current.get(source.id) === stream;

    const updateStatusWithMedia = (
      phase: StreamPlaybackPhase,
      message: string,
      extra: Partial<StreamPlaybackStatus> = {},
    ) => {
      if (!isCurrentStream()) return;
      setStatus(source.id, {
        phase,
        message,
        attempt: stream.reconnectAttempt,
        usingProxyFallback: stream.usingProxyFallback,
        ...readMediaState(audio),
        ...extra,
      });
    };

    const markProgress = () => {
      if (!isCurrentStream()) return;
      // Events and a resolved play() promise do not prove samples advanced.
      if (audio.paused || audio.ended || audio.error || Math.abs(audio.currentTime - stream.lastCurrentTime) < 0.001) return;
      const now = Date.now();
      if (now - stream.lastProgressAt > STREAM_STALL_TIMEOUT_MS) stream.healthySince = null;
      stream.healthySince ??= now;
      stream.lastProgressAt = now;
      stream.lastCurrentTime = audio.currentTime;
      if (stream.reconnectTimerId) {
        window.clearTimeout(stream.reconnectTimerId);
        stream.reconnectTimerId = undefined;
      }
      if (now - stream.healthySince >= 10_000) stream.reconnectAttempt = 0;
      stream.hadSuccessfulPlayback = true;
      if (!stream.ready) {
        updateStatusWithMedia('buffering', 'Starting audio');
        return;
      }
      setActiveIds(prev => new Set(prev).add(source.id));
      updateStatusWithMedia('playing', 'Playing');
      if (!stream.notifiedConnected) {
        stream.notifiedConnected = true;
        onConnectedRef.current?.();
      }
    };

    const failStream = (message: string) => {
      if (!isCurrentStream()) return;
      const mediaState = readMediaState(audio);
      cleanupActiveStream(source.id);
      setWantedIds(prev => {
        const next = new Set(prev);
        next.delete(source.id);
        return next;
      });
      setActiveIds(prev => {
        const next = new Set(prev);
        next.delete(source.id);
        return next;
      });
      setStatus(source.id, {
        phase: 'failed',
        message,
        attempt: stream.reconnectAttempt,
        usingProxyFallback: stream.usingProxyFallback,
        ...mediaState,
      });
      onDisconnectedRef.current?.(source.id);
    };

    const scheduleReconnect = (reason: string, delayMs = STREAM_RECONNECT_DELAY_MS) => {
      if (!isCurrentStream() || stream.reconnectTimerId) return;

      stream.healthySince = null;
      const nextAttempt = stream.reconnectAttempt + 1;
      if (!stream.hadSuccessfulPlayback && nextAttempt > STREAM_MAX_START_ATTEMPTS) {
        failStream(`${reason}; source did not start after ${STREAM_MAX_START_ATTEMPTS} tries`);
        return;
      }

      const backoffStep = Math.min(Math.max(0, nextAttempt - 1), 5);
      const reconnectDelay = Math.min(
        STREAM_MAX_RECONNECT_BACKOFF_MS,
        Math.round(delayMs * 2 ** backoffStep),
      );
      const nextRetryAt = Date.now() + reconnectDelay;

      setActiveIds(prev => {
        const next = new Set(prev);
        next.delete(source.id);
        return next;
      });

      updateStatusWithMedia('reconnecting', reason, {
        attempt: nextAttempt,
        nextRetryAt,
      });

      stream.reconnectTimerId = window.setTimeout(() => {
        stream.reconnectTimerId = undefined;
        if (!isCurrentStream()) return;

        void connect(stream.source, {
          reconnect: true,
          reconnectAttempt: nextAttempt,
          hadSuccessfulPlayback: stream.hadSuccessfulPlayback,
          useProxyFallback: stream.usingProxyFallback,
        });
      }, reconnectDelay);
    };

    const startPlayback = () => {
      if (!isCurrentStream()) return;
      if (fillingBuffer) {
        const ahead = bufferedAhead(audio);
        const fullyBuffered = Number.isFinite(audio.duration) && ahead > 0
          && audio.currentTime + ahead >= audio.duration - 0.05;
        if (ahead < STREAM_BUFFER_SECONDS && !fullyBuffered && !(transportFailure && ahead > 0)) {
          updateStatusWithMedia('buffering', 'Building audio buffer');
          return;
        }
        fillingBuffer = false;
        stream.lastProgressAt = Date.now();
      }
      updateStatusWithMedia('buffering', 'Buffering audio');
      void audio.play().then(markProgress).catch((error) => {
        if (!isCurrentStream()) return;
        const errorName = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
        if (errorName === 'AbortError' && fillingBuffer) return;
        if (errorName === 'NotAllowedError') {
          setActiveIds(prev => {
            const next = new Set(prev);
            next.delete(source.id);
            return next;
          });
          updateStatusWithMedia('blocked', 'Tap source to start playback');
          return;
        }

        scheduleReconnect('Playback did not start');
      });
    };

    stream.resumePlayback = startPlayback;

    const observeBuffer = () => {
      if (!isCurrentStream() || !bufferedPlayback) return;
      const end = audio.buffered.length ? audio.buffered.end(audio.buffered.length - 1) : 0;
      if (end > lastBufferedEnd + 0.01) {
        lastBufferedEnd = end;
        lastDataAt = Date.now();
        // Incoming data can save a stalled connection before replacement fires.
        if (fillingBuffer && stream.reconnectTimerId && !audio.error && !audio.ended) {
          window.clearTimeout(stream.reconnectTimerId);
          stream.reconnectTimerId = undefined;
        }
      }
    };
    const checkBuffer = () => {
      if (!fillingBuffer) return false;
      observeBuffer();
      if (Date.now() - lastDataAt >= STREAM_STALL_TIMEOUT_MS) {
        scheduleReconnect('No incoming audio while buffering');
      } else {
        startPlayback();
      }
      return true;
    };
    const onBufferProgress = () => {
      observeBuffer();
      if (fillingBuffer) startPlayback();
    };

    const applyCurrentSettings = () => {
      const savedSettings = getStreamSettings(source.id);
      const defaultSettings = defaultsRef.current[source.id];
      const shouldSaveDefaults = !savedSettings && !!defaultSettings;

      const filterQ = audioEngine.getFilterQ();
      const nextSettings: StreamSettings = {
        filterQ,
        // Keep the engine bypass available, but always match levels in the UI.
        levelMatch: true,
        levelMatchReferenceQ: savedSettings?.levelMatchReferenceQ ?? filterQ,
        volume: Math.max(0, Math.min(MAX_STREAM_VOLUME, savedSettings?.volume ?? defaultSettings?.volume ?? audioEngine.getStreamVolume(source.id))),
        highPassFreq: audioEngine.getGlobalFilters().highPassFreq,
        lowPassFreq: audioEngine.getGlobalFilters().lowPassFreq,
        pan: savedSettings?.pan ?? defaultSettings?.pan ?? audioEngine.getStreamPan(source.id),
        octaveShift: savedSettings?.octaveShift ?? defaultSettings?.octaveShift ?? audioEngine.getStreamOctave(source.id),
        muted: savedSettings?.muted ?? defaultSettings?.muted ?? audioEngine.getStreamMuted(source.id),
      };
      audioEngine.setStreamLevelMatch(source.id, nextSettings.levelMatch, nextSettings.levelMatchReferenceQ);
      audioEngine.setStreamVolume(source.id, nextSettings.volume);
      audioEngine.setStreamHighPass(source.id, nextSettings.highPassFreq);
      audioEngine.setStreamLowPass(source.id, nextSettings.lowPassFreq);
      audioEngine.setStreamPan(source.id, nextSettings.pan);
      audioEngine.setStreamOctave(source.id, nextSettings.octaveShift);
      audioEngine.setStreamMuted(source.id, nextSettings.muted);
      if (shouldSaveDefaults) {
        saveStreamSettings(source.id, nextSettings);
      }
    };

    const attachAudioChannel = () => {
      if (!isCurrentStream()) return false;
      if (stream.ready) return true;

      try {
        audioEngine.addStream(source.id, audio);
        applyCurrentSettings();
        stream.ready = true;
        return true;
      } catch (error) {
        failStream(error instanceof Error ? error.message : 'Could not connect stream to audio engine');
        return false;
      }
    };

    const onReady = () => {
      if (!isCurrentStream() || stream.ready) return;
      if (!attachAudioChannel()) return;
      if (audio.paused) {
        startPlayback();
      } else {
        markProgress();
      }
    };

    try {
      const tryProxyFallback = () => {
        if (!isCurrentStream() || !source.proxyUrl || stream.usingProxyFallback) return false;

        void connect(source, {
          reconnect: true,
          reconnectAttempt: stream.reconnectAttempt,
          hadSuccessfulPlayback: stream.hadSuccessfulPlayback,
          useProxyFallback: true,
        });
        return true;
      };

      const onMediaFailure = () => {
        if (tryProxyFallback()) return;
        scheduleReconnect('Stream stopped');
      };
      const onMediaPause = () => {
        if (!isCurrentStream() || !stream.ready || fillingBuffer) return;
        startPlayback();
      };
      const onWaiting = () => {
        if (!isCurrentStream()) return;
        if (transportFailure && bufferedAhead(audio) < 0.1) {
          scheduleReconnect(transportFailure);
          return;
        }
        // A network 'stalled' event does not mean buffered playback has stopped.
        if (audio.readyState >= 3) return;
        if (bufferedPlayback && !audio.error && !audio.ended && bufferedAhead(audio) < 0.1) {
          if (!fillingBuffer) {
            fillingBuffer = true;
            lastDataAt = Date.now();
            audio.pause();
          }
          updateStatusWithMedia('buffering', 'Refilling audio buffer');
          return;
        }
        updateStatusWithMedia('stalled', 'Waiting for media');
      };
      const onLoadedData = () => {
        if (bufferedPlayback) onBufferProgress();
        else updateStatusWithMedia('buffering', 'Audio data loaded');
      };
      const onCanPlay = () => {
        if (bufferedPlayback) onBufferProgress();
        else updateStatusWithMedia('buffering', 'Audio can play');
      };
      const onRecoverySignal = () => {
        if (!isCurrentStream()) return;
        void audioEngine.resume().catch(() => undefined);
        if (audio.ended || audio.error) {
          scheduleReconnect('Stream ended', 0);
          return;
        }
        if (checkBuffer()) return;
        if (audio.paused) {
          startPlayback();
          return;
        }

        const timeIsAdvancing = Math.abs(audio.currentTime - stream.lastCurrentTime) > 0.05;
        if (timeIsAdvancing) {
          markProgress();
          return;
        }

        const stalledFor = Date.now() - stream.lastProgressAt;
        if (stream.ready && stalledFor >= STREAM_STALL_TIMEOUT_MS) {
          scheduleReconnect(`No media progress for ${Math.round(stalledFor / 1000)}s`, 0);
        }
      };

      audio.addEventListener('progress', onBufferProgress);
      audio.addEventListener('playing', markProgress);
      audio.addEventListener('timeupdate', markProgress);
      audio.addEventListener('loadeddata', onLoadedData);
      audio.addEventListener('canplay', onCanPlay);
      audio.addEventListener('waiting', onWaiting);
      audio.addEventListener('stalled', onWaiting);
      audio.addEventListener('pause', onMediaPause);
      audio.addEventListener('ended', onMediaFailure);
      audio.addEventListener('error', onMediaFailure);
      document.addEventListener('visibilitychange', onRecoverySignal);
      document.addEventListener('pointerdown', onRecoverySignal);
      document.addEventListener('keydown', onRecoverySignal);
      window.addEventListener('focus', onRecoverySignal);
      window.addEventListener('online', onRecoverySignal);
      window.addEventListener('pageshow', onRecoverySignal);

      stream.cleanup = () => {
        audio.removeEventListener('progress', onBufferProgress);
        audio.removeEventListener('playing', markProgress);
        audio.removeEventListener('timeupdate', markProgress);
        audio.removeEventListener('loadeddata', onLoadedData);
        audio.removeEventListener('canplay', onCanPlay);
        audio.removeEventListener('waiting', onWaiting);
        audio.removeEventListener('stalled', onWaiting);
        audio.removeEventListener('pause', onMediaPause);
        audio.removeEventListener('ended', onMediaFailure);
        audio.removeEventListener('error', onMediaFailure);
        document.removeEventListener('visibilitychange', onRecoverySignal);
        document.removeEventListener('pointerdown', onRecoverySignal);
        document.removeEventListener('keydown', onRecoverySignal);
        window.removeEventListener('focus', onRecoverySignal);
        window.removeEventListener('online', onRecoverySignal);
        window.removeEventListener('pageshow', onRecoverySignal);
      };

      stream.watchdogId = window.setInterval(() => {
        if (!isCurrentStream() || !stream.ready) return;

        void audioEngine.resume().catch(() => undefined);

        if (transportFailure && bufferedAhead(audio) < 0.1) {
          scheduleReconnect(transportFailure);
          return;
        }
        if (checkBuffer()) return;

        const liveSyncPosition = stream.hls?.liveSyncPosition;
        if (
          typeof liveSyncPosition === 'number' &&
          Number.isFinite(liveSyncPosition) &&
          liveSyncPosition - audio.currentTime > LIVE_EDGE_DRIFT_SECONDS
        ) {
          audio.currentTime = liveSyncPosition;
          stream.hls?.startLoad();
          updateStatusWithMedia('buffering', 'Catching up to live edge');
        }

        if (audio.paused || audio.ended) {
          startPlayback();
          return;
        }

        const timeIsAdvancing = Math.abs(audio.currentTime - stream.lastCurrentTime) > 0.05;
        if (timeIsAdvancing) {
          markProgress();
          return;
        }

        const stalledFor = Date.now() - stream.lastProgressAt;
        if (stalledFor >= STREAM_STALL_TIMEOUT_MS) {
          scheduleReconnect(`No media progress for ${Math.round(stalledFor / 1000)}s`);
        } else if (stalledFor >= STREAM_WATCHDOG_INTERVAL_MS * 2) {
          updateStatusWithMedia('stalled', `Checking stalled media (${Math.round(stalledFor / 1000)}s)`);
        }
      }, STREAM_WATCHDOG_INTERVAL_MS);

      if (source.hlsUrl || source.latestTxtUrl || source.hlsNode) {
        updateStatusWithMedia('resolving', source.latestTxtUrl || source.hlsNode ? 'Resolving latest HLS segment' : 'Opening HLS source');
        let hlsUrl = source.hlsUrl || await getOrcasoundStreamUrl(source);
        if (!isCurrentStream()) return;
        updateStatusWithMedia('opening', 'Opening HLS stream');

        if (Hls.isSupported()) {
          const hls = new Hls({
            lowLatencyMode: true,
            liveSyncDurationCount: 6,
            liveMaxLatencyDurationCount: 12,
            maxBufferLength: 60,
            backBufferLength: 30,
            manifestLoadingMaxRetry: 2,
            levelLoadingMaxRetry: 2,
            fragLoadingMaxRetry: 2,
            manifestLoadingRetryDelay: 1000,
            levelLoadingRetryDelay: 1000,
            fragLoadingRetryDelay: 1000,
          });
          stream.hls = hls;

          hls.loadSource(hlsUrl);
          hls.attachMedia(audio);
          if (!attachAudioChannel()) return;
          startPlayback();
          hls.once(Hls.Events.MANIFEST_PARSED, onReady);

          let recoveryCount = 0;
          hls.on(Hls.Events.ERROR, async (_event, data) => {
            if (!isCurrentStream()) return;
            if (stream.healthySince !== null && Date.now() - stream.healthySince >= 10_000) recoveryCount = 0;
            if (!data.fatal) {
              if (String(data.details).toLowerCase().includes('stalled')) {
                updateStatusWithMedia('stalled', 'HLS fragment stalled');
              }
              return;
            }

            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && recoveryCount < MAX_HLS_RECOVERIES_BEFORE_RECONNECT) {
              recoveryCount++;
              stream.healthySince = null;
              updateStatusWithMedia('buffering', `Recovering HLS network error (${recoveryCount})`);
              try {
                const freshUrl = source.hlsUrl || await getOrcasoundStreamUrl(source);
                if (!isCurrentStream()) return;
                if (freshUrl !== hlsUrl) {
                  hlsUrl = freshUrl;
                  hls.loadSource(freshUrl);
                } else {
                  hls.startLoad();
                }
              } catch {
                if (!isCurrentStream()) return;
                hls.startLoad();
              }
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveryCount < MAX_HLS_RECOVERIES_BEFORE_RECONNECT) {
              recoveryCount++;
              stream.healthySince = null;
              updateStatusWithMedia('buffering', `Recovering HLS media error (${recoveryCount})`);
              hls.recoverMediaError();
            } else {
              scheduleReconnect(`Recovering ${data.type.toLowerCase()} stream`);
            }
          });
        } else if (audio.canPlayType('application/vnd.apple.mpegurl')) {
          audio.src = hlsUrl;
          audio.addEventListener('canplay', onReady, { once: true });
          if (!attachAudioChannel()) return;
          audio.load();
          startPlayback();
        } else {
          failStream('HLS is not supported in this browser');
        }
      } else if (source.url) {
        stream.usingProxyFallback = options.useProxyFallback || shouldUseProxyFirst(source);
        const streamUrl = stream.usingProxyFallback && source.proxyUrl ? source.proxyUrl : source.url;
        updateStatusWithMedia('opening', stream.usingProxyFallback ? 'Opening proxied audio stream' : 'Opening audio stream');
        audio.addEventListener('canplay', onReady, { once: true });
        if (!attachAudioChannel()) return;
        if (bufferedPlayback) {
          stream.stopBufferedStream = openBufferedStream(audio, streamUrl, onBufferProgress, error => {
            if (!isCurrentStream()) return;
            // Drain received audio before replacing a failed download.
            transportFailure = error.message;
            if (bufferedAhead(audio) > 0.1) {
              if (fillingBuffer) startPlayback();
            } else if (!tryProxyFallback()) {
              scheduleReconnect(error.message);
            }
          });
        } else {
          audio.src = streamUrl;
          audio.load();
        }
        startPlayback();
      } else {
        failStream('Source does not have a playable stream URL');
      }
    } catch (error) {
      scheduleReconnect(error instanceof Error ? error.message : 'Could not open stream');
    }
  }, [cleanupActiveStream, setStatus]);

  useEffect(() => {
    const streams = activeStreams.current;
    return () => {
      for (const sourceId of Array.from(streams.keys())) {
        cleanupActiveStream(sourceId);
      }
    };
  }, [cleanupActiveStream]);

  const resumePlayback = useCallback((sourceId: string) => {
    void audioEngine.resume().catch(() => undefined);
    activeStreams.current.get(sourceId)?.resumePlayback?.();
  }, []);

  return {
    resumePlayback,
    activeIds,
    wantedIds,
    statuses,
    connect,
    disconnect,
  };
}
