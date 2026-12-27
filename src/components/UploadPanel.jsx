// =============================================
// N Signage — UploadPanel Component (multiple files)
// =============================================
import React, { useEffect, useRef, useState } from 'react';
import {
  UploadCloud,
  X,
  AlertTriangle,
  FileText,
  Film,
  Plus,
  MonitorPlay,
  Loader2,
  Image as ImageIcon,
} from 'lucide-react';
import { checkMediaFile, mediaTypeOf, MEDIA_TYPES } from '../../shared/mediaTypes';
import { youTubeId, makeYouTubeFile, parseYouTubeLink, youTubeThumb } from '../../shared/youtube';
import { getSettings } from '../data/store';
import { previewImage } from '../utils/fitImageForDisplay';

// Files picked from disk: photos and videos. YouTube links (.yt) are made by the link box below.
const ACCEPT = Object.keys(MEDIA_TYPES).filter((e) => MEDIA_TYPES[e].kind !== 'youtube').map((e) => `.${e}`).join(',');
export const MAX_FILES = 20;

const sameFile = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

export default function UploadPanel({ files = [], onFilesChange, disabled = false }) {
  const inputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const [errors, setErrors] = useState([]);
  const [leftOut, setLeftOut] = useState(0); // files of the last selection over the limit
  const warnSizeMB = getSettings().uploadSizeWarning;

  function addFiles(list) {
    if (disabled || !list?.length) return;
    const msgs = [];
    const next = [...files];
    let skipped = 0;
    for (const file of Array.from(list)) {
      if (next.some((f) => sameFile(f, file))) continue;
      const typeError = checkMediaFile(file.name, file.type);
      if (typeError) { msgs.push(`"${file.name}": ${typeError}`); continue; }
      if (next.length >= MAX_FILES) { skipped += 1; continue; }
      const sizeMB = file.size / (1024 * 1024);
      // large pictures are scaled down before they are sent; only videos go at full size
      if (sizeMB > warnSizeMB && mediaTypeOf(file.name)?.kind === 'video') {
        msgs.push(`"${file.name}" is large (${sizeMB.toFixed(0)} MB). Upload to the display might take longer.`);
      }
      next.push(file);
    }
    setLeftOut(skipped);
    setErrors(msgs);
    onFilesChange(next);
  }

  // A YouTube link becomes a tiny ".yt" file; it is sent like any other file and kept only on the display
  function addYouTube(link, label) {
    if (disabled) return 'Wait for the current upload to finish.';
    const id = youTubeId(link);
    if (!id) return 'Paste the link of one YouTube video (for example https://www.youtube.com/watch?v=… or https://youtu.be/…).';
    if (files.length >= MAX_FILES) return `Only ${MAX_FILES} items can be uploaded at once.`;
    const file = makeYouTubeFile(id, label);
    if (files.some((f) => f.name === file.name)) return `"${file.name}" is already in the list. Give this video another name.`;
    file.youTubeId = id; // for the tile picture only
    setErrors([]);
    onFilesChange([...files, file]);
    return '';
  }

  function removeAt(i) {
    if (disabled) return;
    setLeftOut(0);
    onFilesChange(files.filter((_, idx) => idx !== i));
  }

  function clearAll() {
    if (disabled) return;
    setErrors([]);
    setLeftOut(0);
    onFilesChange([]);
  }

  function handleDrop(e) {
    e.preventDefault();
    setDragOver(false);
    addFiles(e.dataTransfer.files);
  }

  function handleChange(e) {
    addFiles(e.target.files);
    e.target.value = ''; // allow picking the same file again after removing it
  }

  const totalMB = files.reduce((s, f) => s + f.size, 0) / (1024 * 1024);

  const input = (
    <input
      ref={inputRef}
      type="file"
      multiple
      accept={ACCEPT}
      style={{ display: 'none' }}
      onChange={handleChange}
    />
  );

  // Phones do not let a website limit their own photo picker, so say it clearly above the pictures
  const limitBox = leftOut > 0 && files.length > 0 && (
    <div className="alert alert-warning" role="alert">
      <AlertTriangle size={18} className="alert-icon" />
      <div>
        <strong>Only {MAX_FILES} photos and videos at once.</strong>{' '}
        {leftOut} of the files you selected {leftOut === 1 ? 'was' : 'were'} not added. Upload {leftOut === 1 ? 'it' : 'them'} after this batch.
      </div>
    </div>
  );

  const errorBox = errors.length > 0 && (
    <div className="alert alert-warning" style={{ marginTop: 'var(--space-3)', fontSize: 'var(--text-xs)' }}>
      <AlertTriangle size={14} className="alert-icon" />
      <div>{errors.map((m, i) => <div key={i}>{m}</div>)}</div>
    </div>
  );

  if (files.length > 0) {
    return (
      <div
        style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}
        onDragOver={(e) => { e.preventDefault(); }}
        onDrop={handleDrop}
      >
        {limitBox}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(110px, 1fr))',
            gap: 'var(--space-2)',
          }}
        >
          {files.map((f, i) => (
            <FileTile key={`${f.name}-${f.size}-${f.lastModified}`} file={f} disabled={disabled} onRemove={() => removeAt(i)} />
          ))}
          {!disabled && files.length < MAX_FILES && (
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              style={{
                aspectRatio: '1 / 1',
                border: '1px dashed var(--border)',
                borderRadius: 'var(--radius-md)',
                background: 'var(--bg-elevated)',
                color: 'var(--text-muted)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 4,
                cursor: 'pointer',
                fontSize: 'var(--text-xs)',
              }}
            >
              <Plus size={20} />
              Add more
            </button>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: 'var(--bg-elevated)',
            borderRadius: 'var(--radius-md)',
            padding: '10px 14px',
            border: '1px solid var(--border)',
            fontSize: 'var(--text-xs)',
            color: 'var(--text-secondary)',
          }}
        >
          <span>
            <strong style={{ color: 'var(--text-primary)' }}>{files.length}</strong> file{files.length !== 1 ? 's' : ''} selected · {totalMB < 1024 ? `${totalMB.toFixed(2)} MB` : `${(totalMB / 1024).toFixed(2)} GB`}
            {' '}(max {MAX_FILES})
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={disabled}
            onClick={clearAll}
            style={{ color: 'var(--danger)' }}
          >
            <X size={14} /> Remove all
          </button>
        </div>

        {input}
        {errorBox}
        <YouTubeLinkBox onAdd={addYouTube} disabled={disabled || files.length >= MAX_FILES} />
      </div>
    );
  }

  return (
    <div>
      <div
        className={`dropzone ${dragOver ? 'drag-over' : ''}`}
        onClick={() => !disabled && inputRef.current?.click()}
        onDragOver={e => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
      >
        <div className="dropzone-icon">
          <UploadCloud size={24} />
        </div>
        <div className="dropzone-text">
        <p style={{ fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)', fontSize: 'var(--text-sm)' }}>
          <span className="hide-phone">Click to browse or drag &amp; drop media here</span>
          <span className="show-phone">Tap to choose photos or videos</span>
        </p>
        <p style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          <strong>Up to {MAX_FILES} at once</strong>, any size<span className="hide-phone"> · JPG, PNG, GIF, WEBP, MP4, M4V, WEBM, MOV</span>
        </p>
        </div>
      </div>
      {input}
      {errorBox}
      <YouTubeLinkBox onAdd={addYouTube} disabled={disabled} />
    </div>
  );
}

function YouTubeLinkBox({ onAdd, disabled }) {
  const [link, setLink] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');

  function submit(e) {
    e.preventDefault();
    const err = onAdd(link, label);
    setError(err);
    if (!err) { setLink(''); setLabel(''); }
  }

  return (
    <form
      onSubmit={submit}
      style={{
        marginTop: 'var(--space-3)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-md)',
        background: 'var(--bg-elevated)',
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-sm)', fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)' }}>
        <MonitorPlay size={16} style={{ color: '#ff0033' }} />
        Play a YouTube video
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          className="form-input"
          type="url"
          inputMode="url"
          placeholder="Paste YouTube link: https://www.youtube.com/watch?v=…"
          value={link}
          disabled={disabled}
          onChange={(e) => { setLink(e.target.value); setError(''); }}
          style={{ flex: '2 1 240px', minWidth: 0 }}
          aria-label="YouTube link"
        />
        <input
          className="form-input"
          type="text"
          placeholder="Name (optional)"
          value={label}
          maxLength={100}
          disabled={disabled}
          onChange={(e) => setLabel(e.target.value)}
          style={{ flex: '1 1 140px', minWidth: 0 }}
          aria-label="Name for this video"
        />
        <button type="submit" className="btn btn-secondary btn-sm" disabled={disabled || !link.trim()}>
          <Plus size={14} /> Add video
        </button>
      </div>
      <div className="hide-phone" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', lineHeight: 1.45 }}>
        The link is sent to the display only (not saved on our servers). The display downloads the full
        video once over its internet connection, then plays it in the playlist like any other video.
      </div>
      {error && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--danger)' }}>{error}</div>}
    </form>
  );
}

function FileTile({ file, onRemove, disabled }) {
  const kind = mediaTypeOf(file.name)?.kind;
  const [url, setUrl] = useState('');
  const [preparing, setPreparing] = useState(kind === 'image');
  const [ytId, setYtId] = useState(file.youTubeId || '');

  // A YouTube tile shows the video's picture (read back from the link file when needed)
  useEffect(() => {
    if (kind !== 'youtube' || file.youTubeId) return undefined;
    let live = true;
    file.text().then((t) => { if (live) setYtId(parseYouTubeLink(t)); }, () => {});
    return () => { live = false; };
  }, [file, kind]);

  // One object URL per file, released when the tile goes away. A very large picture is shown as a
  // small copy: opening the original here would freeze the page.
  useEffect(() => {
    if (kind !== 'image' && kind !== 'video') return undefined;
    let live = true;
    let u = '';
    (kind === 'image' ? previewImage(file) : Promise.resolve(file)).then((shown) => {
      if (!live) return;
      if (shown) { u = URL.createObjectURL(shown); setUrl(u); }
      setPreparing(false);
    });
    return () => { live = false; if (u) URL.revokeObjectURL(u); };
  }, [file, kind]);

  return (
    <div
      title={`${file.name} · ${(file.size / (1024 * 1024)).toFixed(2)} MB`}
      style={{
        position: 'relative',
        aspectRatio: '1 / 1',
        borderRadius: 'var(--radius-md)',
        overflow: 'hidden',
        border: '1px solid var(--border)',
        background: '#090d16',
      }}
    >
      {kind === 'image' && url && (
        <img src={url} alt={file.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      )}
      {kind === 'image' && !url && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center', justifyContent: 'center', height: '100%', color: 'var(--text-muted)', fontSize: 10 }}>
          {preparing ? <><Loader2 size={22} style={{ animation: 'spin 0.8s linear infinite' }} /> Preparing…</> : <ImageIcon size={28} />}
        </div>
      )}
      {kind === 'video' && url && (
        <video src={url} muted preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      )}
      {kind === 'youtube' && (
        <div style={{ position: 'relative', width: '100%', height: '100%' }}>
          {ytId && (
            <img src={youTubeThumb(ytId)} alt="" referrerPolicy="no-referrer"
              onError={(e) => { e.currentTarget.style.display = 'none'; }}
              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
          )}
          <MonitorPlay size={26} style={{ position: 'absolute', left: '50%', top: '42%', transform: 'translate(-50%, -50%)', color: '#ff0033', filter: 'drop-shadow(0 1px 2px #000)' }} />
        </div>
      )}
      {kind !== 'image' && kind !== 'video' && kind !== 'youtube' && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: 'var(--text-muted)' }}>
          <FileText size={28} />
        </div>
      )}
      {kind === 'video' && (
        <Film size={14} style={{ position: 'absolute', left: 6, top: 6, color: '#fff' }} />
      )}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          padding: '3px 6px',
          background: 'rgba(0,0,0,0.6)',
          color: '#fff',
          fontSize: 10,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {file.name}
      </div>
      {!disabled && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${file.name}`}
          style={{
            position: 'absolute',
            right: 4,
            top: 4,
            width: 22,
            height: 22,
            borderRadius: '50%',
            border: 'none',
            background: 'rgba(0,0,0,0.65)',
            color: '#fff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}
