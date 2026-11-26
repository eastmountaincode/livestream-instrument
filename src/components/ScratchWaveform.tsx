import { useRef, type KeyboardEvent, type PointerEvent } from 'react';
import type { LiveScratch, ScratchState } from '../services/liveScratch';

interface Props {
  state: ScratchState | null;
  controller: () => LiveScratch | null;
  onGesture: (active: boolean, playing: boolean) => void;
}

export function ScratchWaveform({ state, controller, onGesture }: Props) {
  const drag = useRef<{ pointer: number; x: number; at: number; secondsPerPixel: number; resume: boolean } | null>(null);
  const span = state ? state.liveSeconds - state.oldestSeconds : 0;
  const behind = state ? Math.max(0, state.liveSeconds - state.positionSeconds) : 0;
  const cursor = span > 0 ? Math.max(0, Math.min(1, 1 - behind / span)) : 0;
  const history = span > 0;
  const offset = `${behind.toFixed(1)} s behind live`;
  let position = offset;
  if (state?.followingLive) position = 'Live stream';
  if (state?.rateLimit === 'live') position = 'Pitch limited at live edge';
  else if (state?.rateLimit === 'oldest') position = 'At start of buffer';
  else if (state && !state.playing && !state.scrubbing) position = `Paused, ${offset}`;

  function grab(event: PointerEvent<HTMLDivElement>) {
    const audio = controller();
    if (!audio || !state || !span || drag.current || event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    onGesture(true, state.playing);
    drag.current = { pointer: event.pointerId, x: event.clientX, at: event.timeStamp, secondsPerPixel: span / rect.width, resume: state.playing };
    audio.setPlaying(false);
    audio.seekBehindLive(span * (1 - Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))));
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const dx = event.clientX - gesture.x;
    if (!dx) return;
    controller()?.scrubBy(dx * gesture.secondsPerPixel, (event.timeStamp - gesture.at) / 1000);
    gesture.x = event.clientX;
    gesture.at = event.timeStamp;
  }

  function release(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    drag.current = null;
    onGesture(false, gesture.resume);
    controller()?.setPlaying(gesture.resume);
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const audio = controller();
    if (!audio || !state || !history) return;
    const step = event.shiftKey ? 5 : 1;
    switch (event.key) {
      case 'ArrowLeft': audio.seekBehindLive(behind + step); break;
      case 'ArrowRight': audio.seekBehindLive(Math.max(0, behind - step)); break;
      case 'Home': audio.seekBehindLive(span); break;
      case 'End': audio.goLive(); break;
      default: return;
    }
    onGesture(false, event.key === 'End' || state.playing);
    event.preventDefault();
  }

  const points = state?.peaks;
  let trace = '';
  if (history && points?.length) {
    // Square-root display scale keeps quiet environmental sounds legible.
    const upper = Array.from(points, (peak, i) => [i * 1000 / (points.length - 1), Math.sqrt(Math.max(0, Math.min(1, peak))) * 47]);
    trace = upper.map(([x, y]) => `${x.toFixed(1)},${(50 - y).toFixed(2)}`).join(' ')
      + ' ' + upper.reverse().map(([x, y]) => `${x.toFixed(1)},${(50 + y).toFixed(2)}`).join(' ');
  }
  return (
    <section className="scratch-history" aria-label="Scratch playback">
      <div className="scratch-readout">
        <h2>Waveform</h2>
        {history && state && (!state.followingLive || state.rateLimit) && <span>{position}</span>}
      </div>
      <div className="scratch-wave" role="slider" tabIndex={history ? 0 : -1} aria-label="Waveform" aria-disabled={!history}
        aria-valuemin={0} aria-valuemax={Math.max(1, span)} aria-valuenow={Math.max(0, span - behind)}
        aria-valuetext={history ? position : 'No audio yet'} aria-describedby="scratch-gesture"
        onPointerDown={grab} onPointerMove={move} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release} onKeyDown={keyDown}>
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          <line x1="0" x2="1000" y1="50" y2="50" className="scratch-zero" />
          {trace && <polygon points={trace} />}
        </svg>
        {history && <span className="scratch-head" style={{ left: `clamp(0px, ${cursor * 100}%, calc(100% - 2px))` }} />}
      </div>
      <div className="scratch-scale" aria-hidden="true"><span>{history ? `−${span.toFixed(0)} s` : '0 s'}</span><span>Live</span></div>
      <span className="sr-only" id="scratch-gesture">Use the arrow keys to seek. Home moves to the start. End returns to live.</span>
    </section>
  );
}
