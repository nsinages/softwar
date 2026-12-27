// =============================================
// N Signage — MediaCard Component
// =============================================
import React, { useEffect, useState } from 'react';
import {
  Film,
  Image as ImageIcon,
  FileText,
  Play,
  Eye,
  Loader2,
  Clock,
  MonitorPlay,
  Snowflake,
} from 'lucide-react';
import { piMediaUrl } from '../api/piApi';
import { isCloudDevice } from '../api/cloudApi';
import { getThumbnail, cachedThumbnail } from '../api/thumbApi';
import { p2pAvailable } from '../api/p2pUpload';

const IMAGE_EXTS = /\.(jpg|jpeg|png|gif|webp)$/i;
const VIDEO_EXTS = /\.(mp4|m4v|webm|mov)$/i;
const YOUTUBE_EXT = /\.yt$/i;
// Files the display can freeze on (same list as FREEZE_EXT in the Pi's lan_upload.py)
const FREEZABLE = /\.(jpg|jpeg|png|gif|webp|bmp|mp4|mkv|mov|avi|webm|yt)$/i;

function getMediaType(filename) {
  if (IMAGE_EXTS.test(filename)) return 'image';
  if (VIDEO_EXTS.test(filename)) return 'video';
  if (YOUTUBE_EXT.test(filename)) return 'youtube';
  return 'unknown';
}

function formatSize(bytes) {
  if (!bytes && bytes !== 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(dateStr) {
  if (!dateStr) return null;
  try {
    return new Date(dateStr).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return dateStr;
  }
}

/**
 * Thumbnail of an image on a cloud display (fetched from the Pi, end-to-end encrypted).
 * → { url, state: 'idle' | 'loading' | 'ready' | 'error', error }
 */
function useCloudThumbnail(device, media, enabled) {
  const initial = enabled ? cachedThumbnail(device, media) : null;
  const [thumb, setThumb] = useState({ url: initial, state: initial ? 'ready' : enabled ? 'loading' : 'idle', error: '' });
  const deviceId = device?.piDeviceId;
  const name = media.filename || media.name;
  useEffect(() => {
    if (!enabled) { setThumb({ url: null, state: 'idle', error: '' }); return undefined; }
    let live = true;
    const hit = cachedThumbnail(device, media);
    setThumb({ url: hit, state: hit ? 'ready' : 'loading', error: '' });
    if (!hit) {
      getThumbnail(device, media).then(
        (url) => { if (live) setThumb({ url, state: 'ready', error: '' }); },
        (err) => { if (live) setThumb({ url: null, state: 'error', error: err?.message || 'Preview unavailable.' }); },
      );
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, deviceId, name, media.size, media.modified, media.mtime]);
  return thumb;
}

export const DEFAULT_IMAGE_SECONDS = 10;

/**
 * "Show for [ 10 ] seconds" — saved when the field loses focus or Enter is pressed.
 * Empty or the default value = use the display's default time again.
 */
function DurationField({ seconds, onSave, pendingUpdate }) {
  const [text, setText] = useState(seconds ? String(seconds) : '');
  const [state, setState] = useState({ busy: false, error: '', saved: false });
  useEffect(() => { setText(seconds ? String(seconds) : ''); }, [seconds]);

  async function commit(raw) {
    const t = String(raw).trim();
    let next = null;
    if (t !== '') {
      const n = Number(t);
      if (!Number.isInteger(n) || n < 1 || n > 3600) {
        setState({ busy: false, error: 'Use 1 to 3600 seconds.', saved: false });
        return;
      }
      next = n === DEFAULT_IMAGE_SECONDS ? null : n;
    }
    if (next === (seconds || null)) { setText(next ? String(next) : ''); setState({ busy: false, error: '', saved: false }); return; }
    setState({ busy: true, error: '', saved: false });
    const r = await onSave(next);
    if (r.ok) {
      setText(next ? String(next) : '');
      setState({ busy: false, error: '', saved: true });
    } else {
      setState({ busy: false, error: r.error || 'Not saved.', saved: false });
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <label style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
        <Clock size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
        <span style={{ whiteSpace: 'nowrap' }}>Show for</span>
        <input
          type="number"
          min={1}
          max={3600}
          step={1}
          inputMode="numeric"
          className="form-input duration-input"
          value={text}
          placeholder={String(DEFAULT_IMAGE_SECONDS)}
          disabled={state.busy}
          onChange={e => { setText(e.target.value); setState(st => ({ ...st, error: '', saved: false })); }}
          onBlur={e => commit(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          aria-label="Seconds this image is shown"
          style={{ width: 70, padding: '3px 6px', fontSize: 'var(--text-xs)', height: 26 }}
        />
        <span>sec</span>
        {state.busy && <Loader2 size={12} style={{ animation: 'spin 0.8s linear infinite' }} />}
        {!state.busy && seconds ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: '0 4px', fontSize: 11, height: 22 }}
            onClick={() => commit('')}
            title={`Back to the default (${DEFAULT_IMAGE_SECONDS} s)`}
          >
            Reset
          </button>
        ) : null}
      </label>
      {state.error ? (
        <span style={{ fontSize: 11, color: 'var(--danger)' }}>{state.error}</span>
      ) : state.saved ? (
        <span style={{ fontSize: 11, color: 'var(--success)' }}>
          Saved.{pendingUpdate ? ' Applies after this display gets the N-Signage update.' : ' The display uses it within about a minute.'}
        </span>
      ) : !seconds ? (
        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Default ({DEFAULT_IMAGE_SECONDS} s)</span>
      ) : null}
    </div>
  );
}

export default function MediaCard({ media, device, place, isCurrent, onPreview, lanPreview, duration, onDurationChange,
  frozen = false, freezeBusy = false, onFreeze, deleting = false, selected = false, onSelect }) {
  const mediaType = getMediaType(media.filename || media.name);
  const filename = media.filename || media.name || 'unknown';
  const isYouTube = mediaType === 'youtube';
  const lanUrl = device && !isYouTube ? piMediaUrl(device, filename, media) : null;
  // lanPreview: small picture made by the display over the same Wi-Fi (images and videos)
  // (the old tunnel receiver's thumbnails; a REV5+ display sends its pictures over the remote connection instead)
  const cloudImage = mediaType === 'image' && isCloudDevice(device) && !lanPreview && !p2pAvailable(device);
  const thumb = useCloudThumbnail(device, media, cloudImage);
  const previewUrl = lanUrl || (mediaType === 'image' ? lanPreview : null) || (cloudImage ? thumb.url : null);
  // onSelect: the page is in select mode, a click ticks the card instead of opening it
  const pictureUrl = mediaType === 'image' ? previewUrl : lanPreview;

  return (
    <div
      className="card"
      style={{
        padding: 0,
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        opacity: deleting ? 0.5 : 1,
        pointerEvents: deleting ? 'none' : undefined,
        borderColor: selected ? 'var(--accent)' : frozen ? 'var(--info)' : isCurrent ? 'rgba(16, 185, 129, 0.45)' : 'var(--border)',
        boxShadow: selected ? '0 0 0 2px var(--accent)' : frozen ? '0 0 0 1px var(--info)' : isCurrent ? '0 0 0 1px rgba(16, 185, 129, 0.35)' : 'var(--shadow-xs)',
      }}
    >
      {/* Thumbnail Area */}
      <div
        style={{
          height: 140,
          background: 'var(--bg-elevated)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          overflow: 'hidden',
          cursor: 'pointer',
        }}
        onClick={() => {
          if (onSelect) onSelect(media);
          else if (!isYouTube) onPreview?.(media, previewUrl);
        }}
        title={onSelect ? 'Click to select' : isYouTube
          ? 'YouTube video. The display downloads the full video once, then plays it in the playlist.'
          : cloudImage && thumb.state === 'error' ? thumb.error : 'Click to preview'}
      >
        {pictureUrl ? (
          <img
            src={pictureUrl}
            alt={filename}
            loading="lazy"
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
            onError={e => {
              e.currentTarget.style.display = 'none';
              if (e.currentTarget.nextSibling) {
                e.currentTarget.nextSibling.style.display = 'flex';
              }
            }}
          />
        ) : null}

        <div
          style={{
            display: pictureUrl ? 'none' : 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '100%',
            height: '100%',
            color: 'var(--text-muted)',
          }}
        >
          {isYouTube ? (
            <MonitorPlay size={40} strokeWidth={1.5} style={{ color: '#ff0033' }} />
          ) : mediaType === 'video' ? (
            <Film size={36} strokeWidth={1.5} />
          ) : cloudImage && thumb.state === 'loading' ? (
            <Loader2 size={26} strokeWidth={1.5} style={{ animation: 'spin 0.8s linear infinite' }} aria-label="Loading preview" />
          ) : mediaType === 'image' ? (
            <ImageIcon size={36} strokeWidth={1.5} />
          ) : (
            <FileText size={36} strokeWidth={1.5} />
          )}
        </div>

        {/* Video play overlay icon */}
        {mediaType === 'video' && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(15, 23, 42, 0.3)',
              color: '#ffffff',
              transition: 'background var(--transition-fast)',
            }}
          >
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: 'var(--radius-full)',
                background: 'rgba(15, 23, 42, 0.65)',
                backdropFilter: 'blur(2px)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                paddingLeft: 2,
              }}
            >
              <Play size={18} fill="#ffffff" />
            </div>
          </div>
        )}

        {deleting && (
          <div style={{ position: 'absolute', inset: 0, zIndex: 2, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, background: 'rgba(15, 23, 42, 0.6)', color: '#ffffff', fontSize: 'var(--text-sm)' }}>
            <Loader2 size={16} style={{ animation: 'spin 0.8s linear infinite' }} /> Deleting…
          </div>
        )}

        {onSelect && (
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onSelect(media)}
            onClick={e => e.stopPropagation()}
            aria-label={`Select ${filename}`}
            style={{ position: 'absolute', bottom: 8, left: 8, zIndex: 1, width: 22, height: 22, accentColor: 'var(--accent)', cursor: 'pointer' }}
          />
        )}

        {/* Frozen Badge: the display shows only this image */}
        {frozen && (
          <div
            style={{
              position: 'absolute',
              top: 8,
              left: 8,
              background: 'var(--info)',
              color: '#ffffff',
              borderRadius: 'var(--radius-full)',
              padding: '3px 8px',
              fontSize: '11px',
              fontWeight: 'var(--weight-semibold)',
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              boxShadow: '0 2px 4px rgba(0,0,0,0.2)',
            }}
          >
            <Snowflake size={11} />
            Frozen
          </div>
        )}

        {/* Playing Now Badge */}
        {isCurrent && !frozen && (
          <div
            style={{
              position: 'absolute',
              top: 8,
              left: 8,
              background: 'var(--success)',
              color: '#ffffff',
              borderRadius: 'var(--radius-full)',
              padding: '3px 8px',
              fontSize: '11px',
              fontWeight: 'var(--weight-semibold)',
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              boxShadow: '0 2px 4px rgba(0,0,0,0.2)',
            }}
          >
            <span className="dot dot-online" style={{ width: 6, height: 6, background: '#ffffff' }} />
            Playing
          </div>
        )}

        {/* Media Type Badge */}
        <div
          style={{
            position: 'absolute',
            top: 8,
            right: 8,
            background: 'rgba(15, 23, 42, 0.75)',
            backdropFilter: 'blur(4px)',
            color: '#ffffff',
            borderRadius: 'var(--radius-sm)',
            padding: '2px 6px',
            fontSize: '10px',
            fontWeight: 'var(--weight-semibold)',
            letterSpacing: '0.04em',
          }}
        >
          {isYouTube ? 'YOUTUBE' : mediaType.toUpperCase()}
        </div>
      </div>

      {/* Info & Actions */}
      <div style={{ padding: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
        <div
          style={{
            fontWeight: 'var(--weight-medium)',
            fontSize: 'var(--text-sm)',
            color: 'var(--text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={filename}
        >
          {place && <span className="play-order-badge" title={`Plays number ${place}`}>{place}</span>}
          {filename}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', display: 'flex', gap: '6px', alignItems: 'center' }}>
            <span>{isYouTube ? 'Link · downloaded by the display' : formatSize(media.size)}</span>
            {media.uploaded_at && (
              <>
                <span>·</span>
                <span>{formatDate(media.uploaded_at)}</span>
              </>
            )}
          </div>

          {!onSelect && <div style={{ display: 'flex', gap: '2px' }}>
            {FREEZABLE.test(filename) && onFreeze && (
              <button
                className="btn btn-ghost btn-icon btn-sm"
                onClick={() => onFreeze(filename, !frozen)}
                disabled={freezeBusy}
                title={frozen
                  ? 'Unfreeze: go back to the normal playlist'
                  : mediaType === 'image' ? 'Freeze: show only this image on the display' : 'Freeze: play only this video on the display, on repeat'}
                aria-label={frozen ? 'Unfreeze display' : `Freeze display on this ${mediaType === 'image' ? 'image' : 'video'}`}
                aria-pressed={frozen}
                style={frozen ? { color: 'var(--info)', background: 'var(--info-subtle)' } : undefined}
              >
                {freezeBusy
                  ? <Loader2 size={14} style={{ animation: 'spin 0.8s linear infinite' }} />
                  : <Snowflake size={14} />}
              </button>
            )}
            {!isYouTube && (
              <button
                className="btn btn-ghost btn-icon btn-sm"
                onClick={() => onPreview && onPreview(media, previewUrl)}
                title="Preview file"
                aria-label="Preview file"
              >
                <Eye size={14} />
              </button>
            )}
          </div>}
        </div>

        {mediaType === 'image' && onDurationChange && (
          <DurationField
            seconds={duration}
            onSave={secs => onDurationChange(filename, secs)}
            pendingUpdate={!(device?.capabilities || []).includes('image-durations')}
          />
        )}
      </div>
    </div>
  );
}
