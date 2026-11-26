import { memo, useEffect, useState } from 'react';
import { describeMidi, MIDI_GROUPS, WOW_BUTTONS, type MidiGroup, type MidiPacket, type WowMidiMonitor } from '../services/wowMidiMonitor';
import { UiButton, UiSelect } from './ui';
import './ScratchMidiMonitor.css';

const blank = '—';
const lampNames = ['Off', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
const faderNames = ['Between stops', 'Left stop', 'Right stop', 'Both stops'];

function knob(raw: number | null, rear = false) {
  if (raw === null) return blank;
  // The rear pots have a shorter factory travel scale than the pitch pot.
  const value = rear ? Math.max(0, Math.min(4095, Math.floor((raw - 220) * 4096 / 3756))) : raw;
  return Number((value * 100 / 4095).toFixed(1)) + '%';
}

function Reading({ label, value }: { label: string; value: string | number | null }) {
  return <div><dt>{label}</dt><dd>{value ?? blank}</dd></div>;
}

const LogTable = memo(function LogTable({ rows }: { rows: MidiPacket[] }) {
  return (
    <div className="scratch-midi-log" role="region" aria-label="Received MIDI messages" tabIndex={0}>
      <table>
        <thead><tr><th scope="col">Time (s)</th><th scope="col">Message</th><th scope="col">Hex</th></tr></thead>
        <tbody>
          {rows.map(row => <tr key={row.id}>
            <td>{row.seconds.toFixed(3)}</td>
            <td>{describeMidi(row.data)}</td>
            <td>{Array.from(row.data, value => value.toString(16).padStart(2, '0').toUpperCase()).join(' ')}</td>
          </tr>)}
          {rows.length === 0 && <tr><td colSpan={3}>No messages yet</td></tr>}
        </tbody>
      </table>
    </div>
  );
});

export const ScratchMidiMonitor = memo(function ScratchMidiMonitor({ monitor }: { monitor: WowMidiMonitor }) {
  const [values, setValues] = useState(() => monitor.readControls());
  const [expanded, setExpanded] = useState(false);
  const [group, setGroup] = useState<MidiGroup>('All');
  const [frozen, setFrozen] = useState<{ rows: MidiPacket[]; generation: number } | null>(null);

  useEffect(() => {
    // Audio keeps every packet. Only the visible readouts follow the display clock.
    const timer = window.setInterval(() => setValues(monitor.readControls()), 100);
    return () => window.clearInterval(timer);
  }, [monitor]);

  const held = WOW_BUTTONS.filter((_, i) => values.keys & (1 << i)).join(', ');
  const speed = values.rpm === null ? blank : values.rpm === 0 ? '0 rpm'
    : Math.abs(values.rpm).toFixed(1) + ' rpm ' + (values.rpm > 0 ? 'CW' : 'CCW');
  const paused = frozen !== null && frozen.generation === values.generation;
  const lamp = values.lamp === null ? blank : lampNames[values.lamp];
  return (
    <section className="scratch-wow-input" aria-label="WOW MIDI input">
      <h2>WOW input</h2>
      <dl className="scratch-midi-facts">
        <Reading label="Pitch knob" value={knob(values.pitch)} />
        <Reading label="Platter speed" value={speed} />
        <Reading label="Platter angle" value={values.angle === null ? blank : Math.round(values.angle) % 360 + '°'} />
        <Reading label="Fader stops" value={values.fader === null ? blank : faderNames[values.fader]} />
      </dl>
      <details onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>All MIDI data</summary>
        {expanded && <>
          <dl className="scratch-midi-facts scratch-midi-extra">
            <Reading label="Motor" value={values.motor === null ? blank : values.motor ? 'On' : 'Off'} />
            <Reading label="Left / right sensor" value={`${values.left ?? blank} / ${values.right ?? blank}`} />
            <Reading label="Rear master" value={knob(values.rearMaster, true)} />
            <Reading label="Rear mix" value={knob(values.rearMix, true)} />
            <Reading label="Buttons held" value={held || (values.knownKeys === 127 ? 'None' : blank)} />
            <Reading label="START light" value={lamp} />
            <Reading label="Light RGB" value={`${values.red ?? blank} / ${values.green ?? blank} / ${values.blue ?? blank}`} />
            <Reading label="MIDI profile" value={values.profile} />
            <Reading label="Pitch bend" value={values.bend} />
            <Reading label="Modulation (CC 1)" value={values.modulation} />
          </dl>
          <div className="scratch-midi-log-tools">
            <label>Messages <UiSelect value={group} onChange={e => { setGroup(e.target.value as MidiGroup); setFrozen(null); }}>
              {MIDI_GROUPS.map(name => <option key={name}>{name}</option>)}
            </UiSelect></label>
            <UiButton onClick={() => setFrozen(paused ? null : { rows: monitor.recent(group), generation: values.generation })}>
              {paused ? 'Resume log' : 'Freeze log'}
            </UiButton>
          </div>
          <LogTable rows={paused ? frozen.rows : monitor.recent(group)} />
        </>}
      </details>
    </section>
  );
});
