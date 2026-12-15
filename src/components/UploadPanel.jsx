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
} from 'lucide-react';
import { checkMediaFile, mediaTypeOf, MEDIA_TYPES } from '../../shared/mediaTypes';
import { getSettings } from '../data/store';

const ACCEPT = Object.keys(MEDIA_TYPES).map((e) => `.${e}`).join(',');
export const MAX_FILES = 20;

const sameFile = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

export default function UploadPanel({ files = [], onFilesChange, disabled = false }) {
  const inputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const [errors, setErrors] = useState([]);
  const warnSizeMB = getSettings().uploadSizeWarning;

  function addFiles(list) {
    if (disabled || !list?.length) return;
    const msgs = [];
    const next = [...files];
    for (const file of Array.from(list)) {
      if (next.some((f) => sameFile(f, file))) continue;
      const typeError = checkMediaFile(file.name, file.type);
      if (typeError) { msgs.push(`"${file.name}": ${typeError}`); continue; }
      if (next.length >= MAX_FILES) {
        msgs.push(`Only ${MAX_FILES} files can be uploaded at once. Extra files were skipped.`);
        break;
      }
      const sizeMB = file.size / (1024 * 1024);
      if (sizeMB > warnSizeMB) {
        msgs.push(`"${file.name}" is large (${sizeMB.toFixed(0)} MB). Upload to the Pi might take longer.`);
      }
      next.push(file);
    }
    setErrors(msgs);
    onFilesChange(next);
  }

  function removeAt(i) {
    if (disabled) return;
    onFilesChange(files.filter((_, idx) => idx !== i));
  }

  function clearAll() {
    if (disabled) return;
    setErrors([]);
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
            <strong style={{ color: 'var(--text-primary)' }}>{files.length}</strong> file{files.length !== 1 ? 's' : ''} selected · {totalMB.toFixed(2)} MB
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
        <p style={{ fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)', fontSize: 'var(--text-sm)' }}>
          Click to browse or drag &amp; drop media here
        </p>
        <p style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          Select up to {MAX_FILES} photos or videos at once · JPG, PNG, GIF, WEBP, MP4, M4V, WEBM, MOV
        </p>
      </div>
      {input}
      {errorBox}
    </div>
  );
}

function FileTile({ file, onRemove, disabled }) {
  const kind = mediaTypeOf(file.name)?.kind;
  const [url, setUrl] = useState('');

  // One object URL per file, released when the tile goes away
  useEffect(() => {
    if (kind !== 'image' && kind !== 'video') return undefined;
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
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
      {kind === 'video' && url && (
        <video src={url} muted preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      )}
      {kind !== 'image' && kind !== 'video' && (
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
