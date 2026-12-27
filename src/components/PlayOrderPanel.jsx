// =============================================
// N Signage — Play order: which file the display plays first, second, … last
// =============================================
import React, { useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Film, GripVertical, Image as ImageIcon, ListOrdered, Loader2, MonitorPlay } from 'lucide-react';
import { compareNames, moveItem } from '../../shared/playOrder.js';

const nameOf = (m) => m.filename || m.name;
const TypeIcon = ({ name }) => {
  if (/\.yt$/i.test(name)) return <MonitorPlay size={20} />;
  return /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(name) ? <ImageIcon size={20} /> : <Film size={20} />;
};

/** Number box of one row: type a place and press Enter (or leave the box) to move the file there. */
function PlaceField({ place, count, name, disabled, onMove }) {
  const [text, setText] = useState(null); // null = not being edited
  function commit() {
    const n = Number(text);
    if (text !== null && text.trim() && Number.isInteger(n)) onMove(Math.max(1, Math.min(n, count)) - 1);
    setText(null);
  }
  return (
    <input
      type="number"
      inputMode="numeric"
      min={1}
      max={count}
      className="form-input play-order-place"
      value={text ?? String(place)}
      disabled={disabled}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      aria-label={`Place of ${name}`}
    />
  );
}

/**
 * media: the files in their present order. previewOf(media): small picture or null.
 * onSave(names) → { ok, error }; an empty list means "by name".
 */
export default function PlayOrderPanel({ media, previewOf, pendingUpdate, onSave, onClose }) {
  const [names, setNames] = useState(() => media.map(nameOf));
  const [dragging, setDragging] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const listRef = useRef(null);
  const byName = new Map(media.map((m) => [nameOf(m), m]));
  const nameOrder = [...names].sort(compareNames);
  const isNameOrder = names.every((n, i) => n === nameOrder[i]);

  const move = (from, to) => setNames((list) => moveItem(list, from, to));

  // Mouse, pen and finger alike: the row follows the pointer over the other rows
  function dragOver(e, name) {
    if (dragging !== name) return;
    const row = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-order-row]');
    if (!row || !listRef.current?.contains(row)) return;
    const to = Number(row.dataset.orderRow);
    const from = names.indexOf(name);
    if (to === from) return;
    // rows are all the same height, so the dragged row lands under the pointer
    move(from, to);
    row.scrollIntoView({ block: 'nearest' });
  }

  async function save() {
    setBusy(true);
    setError('');
    const r = await onSave(isNameOrder ? [] : names);
    if (r.ok) return; // the page closes this panel
    setBusy(false);
    setError(r.error || 'Not saved.');
  }

  return (
    <section className="card" aria-label="Play order" style={{ marginBottom: 'var(--space-4)' }}>
      <div className="play-order-bar">
        <div style={{ flex: 1, minWidth: 200 }}>
          <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}><ListOrdered size={16} /> Play order</strong>
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
            Number 1 plays first. Drag a file, use the arrows, or type its number. After the last file the display starts again at 1.
          </span>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNames(nameOrder)} disabled={busy || isNameOrder}>Sort by name</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={busy}>
          {busy && <Loader2 size={13} style={{ animation: 'spin 0.8s linear infinite' }} />} Save order
        </button>
      </div>
      {pendingUpdate && (
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '10px 0 0' }}>
          This display needs the N-Signage update first. The order is saved now and used once the display has it.
        </p>
      )}
      {error && <p role="alert" style={{ fontSize: 13, color: 'var(--danger)', margin: '10px 0 0' }}>{error}</p>}
      <ol className="play-order-list" ref={listRef}>
        {names.map((name, i) => {
          const picture = previewOf(byName.get(name));
          return (
            <li key={name} data-order-row={i} className={`play-order-row${dragging === name ? ' dragging' : ''}`}>
              <span
                className="play-order-grip"
                title="Drag to move"
                aria-hidden="true"
                onPointerDown={(e) => {
                  if (busy || e.button !== 0) return;
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setDragging(name);
                }}
                onPointerMove={(e) => dragOver(e, name)}
                onPointerUp={() => setDragging('')}
                onPointerCancel={() => setDragging('')}
                onLostPointerCapture={() => setDragging('')}
              >
                <GripVertical size={18} />
              </span>
              <PlaceField place={i + 1} count={names.length} name={name} disabled={busy} onMove={(to) => move(i, to)} />
              <span className="play-order-picture">
                {picture ? <img src={picture} alt="" draggable={false} /> : <TypeIcon name={name} />}
              </span>
              <span className="play-order-name" title={name}>{name}</span>
              <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => move(i, i - 1)} disabled={busy || i === 0} aria-label={`Play ${name} earlier`}>
                <ArrowUp size={16} />
              </button>
              <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => move(i, i + 1)} disabled={busy || i === names.length - 1} aria-label={`Play ${name} later`}>
                <ArrowDown size={16} />
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
