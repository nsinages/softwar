// =============================================
// N Signage — Media Library Page
// =============================================
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Film,
  Image as ImageIcon,
  UploadCloud,
  RotateCw,
  Search,
  X,
  AlertTriangle,
  Loader2,
  Snowflake,
  Trash2,
  ListOrdered,
} from 'lucide-react';
import { getDevices } from '../data/store';
import { usePiStatus } from '../hooks/usePiStatus';
import { getPiMedia, getPiStatus, deleteMediaFiles } from '../api/piApi';
import { deviceState, newerStatus } from '../utils/deviceStatus';
import MediaCard from '../components/MediaCard';
import { previewBridgeEligible, openBridgeWindow, closeBridgeWindow, loadPreviewsViaBridge, loadFileViaBridge, cachedLanPreview,
  loadPreviewsDirect, loadPreviewsRemote, fetchFromDisplay, directWorks, freezeDirect, freezeViaBridge } from '../api/lanBridge';
import { p2pAvailable, getThumbP2P, thumbsSupportedP2P, getMediaP2P, freezeP2P } from '../api/p2pUpload';
import { armRemoteUpload } from '../api/webrtcApi';
import ConfirmModal from '../components/ConfirmModal';
import PlayOrderPanel from '../components/PlayOrderPanel';
import { isCloudDevice, cloudSetImageDuration, cloudSetMediaOrder } from '../api/cloudApi';
import { sortByPlayOrder } from '../../shared/playOrder.js';
import StatusBadge from '../components/StatusBadge';
import { deviceName, initialDeviceId } from '../utils/deviceDisplay';

// Display on another network: the same-Wi-Fi try can wait for its timeout, so the remote way starts
// after this long when no same-Wi-Fi picture has arrived yet.
const REMOTE_PREVIEW_DELAY_MS = 5000;
const LAN_PERMISSION_NOTE = 'To show pictures automatically, allow this site to access devices on your local network when the browser asks (Chrome: the icon left of the address, Local network access → Allow). Or press Load previews.';

const NAT_BLOCKED = new Set(['nat-traversal-failed', 'connect-timeout', 'ice-gathering-failed', 'bad-sdp']);

/** Why something could not be done with the display over the internet, in plain words. */
function remoteError(err, what = 'This') {
  const r = err?.reason;
  if (r === 'cancelled') return '';
  if (r === 'display-offline') return 'The display is offline. Try again when it is online.';
  if (NAT_BLOCKED.has(r)) return `${what} could not reach the display over the internet: the display's network (or this phone's) blocks direct connections from other networks. Connect the display to a different internet (shop/home broadband or a phone hotspot), or use the same Wi-Fi as the display.`;
  if (r === 'answer-timeout' || r === 'session-expired') return 'The display did not answer in time (it may be restarting). Wait a minute and try again.';
  if (r === 'media-unsupported' || r === 'thumbs-unsupported') return 'This needs the newer display software (remote-upload service 1.0.5). On the same Wi-Fi as the display it works as before.';
  if (r === 'too-large') return 'This file is too big to open over the internet. Open it on the same Wi-Fi as the display.';
  if (r === 'not-found') return 'This file is no longer on the display. Press Refresh.';
  return `${what} did not work over the internet (${err?.message || 'connection problem'}). Press Refresh and try again.`;
}

// Files the display could only be asked to delete through the website: how long to watch for its answer
const QUEUED_CHECK_MS = 5000;
const QUEUED_WATCH_MS = 90000;
const files = (n) => `${n} file${n === 1 ? '' : 's'}`;
const nameOf = (m) => m.filename || m.name;

const mb = (n) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);

export default function Media() {
  const location = useLocation();
  const navigate = useNavigate();
  const devices = useMemo(() => getDevices(), []);

  // Preselect the device from navigation state, or the only one there is
  const [selectedDeviceId, setSelectedDeviceId] = useState(() => initialDeviceId(devices, location.state?.deviceId));

  const selectedDevice = devices.find(d => d.id === selectedDeviceId) || null;

  const [mediaList, setMediaList] = useState([]);
  const [piStatus, setPiStatus] = useState(null);
  const { statusMap } = usePiStatus();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Deleting: the names waiting for confirmation, the ones being deleted now, and the result line
  const [deleteTargets, setDeleteTargets] = useState([]);
  const [deleting, setDeleting] = useState(() => new Set());
  const [deleteNote, setDeleteNote] = useState(null); // { text, error }
  // Select mode: tick many files, then delete them together
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [previewMedia, setPreviewMedia] = useState(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [filterType, setFilterType] = useState('all');
  const [searchQ, setSearchQ] = useState('');
  // Same-Wi-Fi previews (made by the display, kept only in this tab's memory)
  const [, setPreviewVersion] = useState(0);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewNote, setPreviewNote] = useState('');
  // Full file for the preview window on the https site (fetched through the Pi's helper window)
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const previewSeq = useRef(0);
  const previewBlobUrl = useRef('');
  // Display reached over the internet (another network): previews came over the remote connection
  const [remoteDeviceId, setRemoteDeviceId] = useState('');
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [previewStill, setPreviewStill] = useState(false);
  const [previewProgress, setPreviewProgress] = useState(null); // { got, total } of a file coming over the internet
  const previewAbort = useRef(null);
  // Display handled over the internet (the same-Wi-Fi try failed): Freeze and full files go that way too
  const [remoteModeId, setRemoteModeId] = useState('');

  // Seconds each image is shown on the selected display ({ file name: seconds }; others: default)
  const [durations, setDurations] = useState({});
  const durationDeviceId = useRef('');
  useEffect(() => {
    durationDeviceId.current = selectedDevice?.id || '';
    setDurations(selectedDevice?.imageDurations || {});
  }, [selectedDevice]);
  const canSetDurations = Boolean(selectedDevice && isCloudDevice(selectedDevice));

  async function handleDurationChange(name, seconds) {
    const device = selectedDevice;
    const r = await cloudSetImageDuration(device, name, seconds);
    if (r.ok && durationDeviceId.current === device.id) setDurations(r.imageDurations);
    return r;
  }

  // Play order chosen for the selected display (file names, first to last; others follow by name)
  const [order, setOrder] = useState([]);
  const [arranging, setArranging] = useState(false);
  const [orderNote, setOrderNote] = useState('');
  useEffect(() => {
    setOrder(selectedDevice?.mediaOrder || []);
    setArranging(false);
    setOrderNote('');
  }, [selectedDevice]);
  // An older display does not know the play order yet: no numbers that its screen would not follow
  const followsOrder = Boolean(selectedDevice?.capabilities?.includes('play-order'));

  async function handleOrderSave(names) {
    const device = selectedDevice;
    const r = await cloudSetMediaOrder(device, names);
    if (r.ok && currentDeviceId.current === device.id) {
      setOrder(r.mediaOrder);
      setArranging(false);
      setOrderNote(followsOrder
        ? 'Play order saved. The display uses it within about a minute, starting with number 1.'
        : 'Play order saved. The display uses it after it gets the N-Signage update.');
    }
    return r;
  }

  // Freeze: the display shows only one image until Unfreeze. Kept only on the Pi; read and changed
  // over the same Wi-Fi (directly, or through the Pi's helper window like previews).
  const [frozen, setFrozen] = useState({ deviceId: '', file: null });
  const [freezeBusy, setFreezeBusy] = useState('');
  const [freezeError, setFreezeError] = useState('');
  const frozenFile = frozen.deviceId && frozen.deviceId === selectedDevice?.id ? frozen.file : null;
  const canFreeze = Boolean(selectedDevice && (previewBridgeEligible(selectedDevice) || p2pAvailable(selectedDevice)));
  const remoteMode = (device) => Boolean(device && remoteModeId === device.id && !directWorks(device) && p2pAvailable(device));

  // Called from a click: may open the helper window, so no await before that.
  function handleFreeze(name, freeze) {
    const device = selectedDevice;
    if (!device || freezeBusy) return;
    const request = { set: true, file: freeze ? name : null };
    if (remoteMode(device) || !previewBridgeEligible(device)) {
      setFreezeBusy(name);
      setFreezeError('');
      freezeP2P(device, request).then(
        (r) => {
          setFreezeBusy('');
          if (!r.ok) { setFreezeError(r.error); return; }
          setFrozen({ deviceId: device.id, file: r.file });
        },
        (err) => { setFreezeBusy(''); setFreezeError(remoteError(err, 'Freeze')); },
      );
      return;
    }
    const win = directWorks(device) ? null : openBridgeWindow();
    setFreezeBusy(name);
    setFreezeError('');
    (win ? freezeViaBridge(win, device, request) : freezeDirect(device, request)).then((r) => {
      closeBridgeWindow(win);
      setFreezeBusy('');
      if (!r.ok) { setFreezeError(r.error); return; }
      setFrozen({ deviceId: device.id, file: r.file });
    });
  }

  const fetchSeq = useRef(0);
  const fetchAll = useCallback(async () => {
    if (!selectedDevice) return;
    const seq = ++fetchSeq.current;
    setLoading(true);
    setError('');
    setPreviewNote('');
    const [statusResult, mediaResult] = await Promise.all([
      getPiStatus(selectedDevice),
      getPiMedia(selectedDevice),
    ]);
    // another display was selected (or a newer refresh started) meanwhile: never show its files under this one
    if (seq !== fetchSeq.current) return;
    setPiStatus(statusResult);
    if (!mediaResult.ok) {
      setError(mediaResult.error);
      setMediaList([]);
    } else {
      setMediaList(mediaResult.data || []);
    }
    setLoading(false);
  }, [selectedDevice]);

  useEffect(() => {
    if (selectedDevice) fetchAll();
    else {
      setMediaList([]);
      setPiStatus(null);
      setError('');
    }
  }, [fetchAll, selectedDevice]);

  // Another display: nothing of the previous one stays selected or shown
  const currentDeviceId = useRef('');
  useEffect(() => {
    currentDeviceId.current = selectedDevice?.id || '';
    setSelecting(false);
    setSelected(new Set());
    setDeleteTargets([]);
    setDeleting(new Set());
    setDeleteNote(null);
  }, [selectedDevice]);

  function toggleSelected(media) {
    const name = nameOf(media);
    setSelected((s) => {
      const next = new Set(s);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }

  function stopSelecting() {
    setSelecting(false);
    setSelected(new Set());
  }

  function askDelete(names) {
    if (!names.length) return;
    setDeleteTargets(names);
    // keep the display ready to answer quickly, also when this page has been open for a while
    if (p2pAvailable(selectedDevice)) armRemoteUpload([selectedDevice.piDeviceId]);
  }

  async function handleDelete() {
    const device = selectedDevice;
    const names = deleteTargets;
    if (!device || !names.length) return;
    const here = () => currentDeviceId.current === device.id;
    setDeleteTargets([]);
    stopSelecting();
    setDeleteNote(null);
    setDeleting((s) => new Set([...s, ...names]));
    const { deleted, queued, failed } = await deleteMediaFiles(device, names);
    if (!here()) return;
    setDeleting((s) => new Set([...s].filter((n) => !names.includes(n))));
    const gone = new Set([...deleted, ...queued]);
    if (gone.size) setMediaList((ml) => ml.filter((m) => !gone.has(nameOf(m))));
    const problem = failed.length ? `${files(failed.length)} could not be deleted (${failed[0].name}: ${failed[0].error})` : '';
    if (!queued.length) {
      setDeleteNote({ text: [deleted.length && `${files(deleted.length)} deleted.`, problem].filter(Boolean).join(' '), error: Boolean(problem) });
      return;
    }
    setDeleteNote({ text: `${files(queued.length)} will be removed from the display at its next check, within about a minute. ${problem}`, error: Boolean(problem) });
    // Watch for the display's answer in the background
    const until = Date.now() + QUEUED_WATCH_MS;
    while (Date.now() < until) {
      await new Promise((r) => { setTimeout(r, QUEUED_CHECK_MS); });
      if (!here()) return;
      const r = await getPiMedia(device);
      if (!here()) return;
      if (!r.ok || queued.some((n) => r.pending.includes(n))) continue;
      const kept = r.data.filter((m) => queued.includes(nameOf(m)));
      if (kept.length) setMediaList((ml) => [...ml.filter((m) => !queued.includes(nameOf(m))), ...kept]);
      const left = kept.length ? `The display could not delete ${files(kept.length)} (${nameOf(kept[0])}).` : `${files(deleted.length + queued.length)} deleted.`;
      setDeleteNote({ text: [left, problem].filter(Boolean).join(' '), error: Boolean(kept.length || problem) });
      return;
    }
    setDeleteNote({ text: `The display has not answered yet. It deletes ${files(queued.length)} as soon as it is online. ${problem}`, error: true });
  }

  const orderedMedia = useMemo(() => sortByPlayOrder(mediaList, order, nameOf), [mediaList, order]);
  const placeOf = useMemo(() => new Map(orderedMedia.map((m, i) => [nameOf(m), i + 1])), [orderedMedia]);

  const filteredMedia = useMemo(() => {
    let list = orderedMedia;
    if (filterType !== 'all') {
      list = list.filter(m => {
        const f = m.filename || m.name || '';
        if (filterType === 'image') return /\.(jpg|jpeg|png|gif|webp)$/i.test(f);
        if (filterType === 'video') return /\.(mp4|m4v|webm|mov)$/i.test(f);
        return true;
      });
    }
    if (searchQ.trim()) {
      const q = searchQ.toLowerCase();
      list = list.filter(m => (m.filename || m.name || '').toLowerCase().includes(q));
    }
    return list;
  }, [orderedMedia, filterType, searchQ]);

  const allShownSelected = filteredMedia.length > 0 && filteredMedia.every((m) => selected.has(nameOf(m)));

  const previewable = Boolean(selectedDevice && previewBridgeEligible(selectedDevice));
  const missingPreviews = previewable && mediaList.some(m => !cachedLanPreview(selectedDevice, m));
  const reachedRemotely = Boolean(selectedDevice && remoteDeviceId === selectedDevice.id);
  const canLoadPreviews = missingPreviews && mediaList.length > 0 && !reachedRemotely && !remoteBusy && !remoteMode(selectedDevice);

  // Wake the display's remote-upload service as soon as the page opens (it answers connection
  // requests only while woken; takes up to one cloud sync, about a minute).
  useEffect(() => {
    if (selectedDevice && p2pAvailable(selectedDevice)) armRemoteUpload([selectedDevice.piDeviceId]);
  }, [selectedDevice]);

  // Pictures on the cards by themselves: straight from the display when the browser allows it
  // (same Wi-Fi), otherwise over the internet through the remote (WebRTC) connection uploads use.
  useEffect(() => {
    if (!selectedDevice || !mediaList.length) return undefined;
    const device = selectedDevice;
    const lanOk = previewBridgeEligible(device);
    const remoteOk = p2pAvailable(device);
    if (!lanOk && !remoteOk) return undefined;
    let cancelled = false;
    let remoteStarted = false;
    let directLoaded = 0;
    let timer = null;
    const onPreview = () => { if (!cancelled) setPreviewVersion(v => v + 1); };
    const startRemote = () => {
      if (remoteStarted || cancelled || !remoteOk) return;
      remoteStarted = true;
      setRemoteModeId(device.id);
      setRemoteBusy(true);
      setPreviewNote('Loading pictures from the display over the internet… (the first time can take up to a minute)');
      loadPreviewsRemote(device, mediaList, {
        getThumb: (name) => getThumbP2P(device, name),
        supported: () => thumbsSupportedP2P(device),
        onPreview,
        isCancelled: () => cancelled,
      }).then((r) => {
        if (cancelled) return;
        setRemoteBusy(false);
        if (r.loaded) setRemoteDeviceId(device.id);
        if (r.unsupported) setPreviewNote('Pictures from another network need the newer display software (remote-upload service 1.0.5). On the same Wi-Fi as the display they show as before.');
        else if (r.error) setPreviewNote(remoteError(r.error, 'Pictures'));
        else if (r.failed) setPreviewNote(`${r.failed} file(s) have no preview.`);
        else setPreviewNote('');
        if (r.error || r.unsupported) return;
        // what the display is frozen on (kept only on the display)
        freezeP2P(device).then((f) => { if (!cancelled && f.ok) setFrozen({ deviceId: device.id, file: f.file }); }, () => {});
      });
    };
    if (!lanOk) {
      startRemote();
    } else {
      loadPreviewsDirect(device, mediaList, {
        onPreview: () => { directLoaded += 1; onPreview(); },
        isCancelled: () => cancelled,
      }).then((r) => {
        if (cancelled) return;
        if (!r.blocked) { clearTimeout(timer); return; }
        if (remoteOk) startRemote();
        else setPreviewNote(LAN_PERMISSION_NOTE);
      });
      if (remoteOk) timer = setTimeout(() => { if (!directLoaded) startRemote(); }, REMOTE_PREVIEW_DELAY_MS);
    }
    return () => { cancelled = true; clearTimeout(timer); setRemoteBusy(false); };
  }, [selectedDevice, mediaList]);

  // What the display is frozen on (quietly, only when the browser may reach it directly).
  useEffect(() => {
    setFreezeError('');
    if (!selectedDevice || !previewBridgeEligible(selectedDevice) || !mediaList.length) return undefined;
    let cancelled = false;
    const device = selectedDevice;
    freezeDirect(device).then((r) => {
      if (!cancelled && r.ok) setFrozen({ deviceId: device.id, file: r.file });
    });
    return () => { cancelled = true; };
  }, [selectedDevice, mediaList]);

  async function handleLoadPreviews() {
    // The window must be opened right here in the click, before any await, or the browser blocks it.
    const win = openBridgeWindow();
    setPreviewBusy(true);
    setPreviewNote('');
    const device = selectedDevice;
    const result = await loadPreviewsViaBridge(win, device, mediaList, {
      onPreview: () => setPreviewVersion(v => v + 1),
    });
    closeBridgeWindow(win);
    setPreviewBusy(false);
    if (result.error) setPreviewNote(result.error);
    else if (result.failed) setPreviewNote(`${result.failed} file(s) have no preview (the browser could not read them).`);
  }

  function dropPreviewBlob() {
    if (previewBlobUrl.current) URL.revokeObjectURL(previewBlobUrl.current);
    previewBlobUrl.current = '';
  }

  function closePreview() {
    previewSeq.current += 1;
    previewAbort.current?.abort();
    previewAbort.current = null;
    setPreviewProgress(null);
    dropPreviewBlob();
    setPreviewMedia(null);
    setPreviewLoading(false);
    setPreviewError('');
    setPreviewStill(false);
  }

  // Called from the card's click: may open the helper window, so no await before that.
  function openPreview(media, url) {
    const seq = ++previewSeq.current;
    dropPreviewBlob();
    setPreviewMedia(media);
    setPreviewError('');
    const device = selectedDevice;
    const isImage = /\.(jpg|jpeg|png|gif|webp)$/i.test(media.filename || media.name || '');
    // A direct link to the Pi (http page) already is the full file.
    const direct = url && !url.startsWith('blob:');
    setPreviewStill(false);
    setPreviewProgress(null);
    previewAbort.current?.abort();
    previewAbort.current = null;
    // Display on another network: its small picture at once, then the full file over the internet
    if (!direct && device && (remoteMode(device) || (!previewBridgeEligible(device) && p2pAvailable(device)))) {
      const still = cachedLanPreview(device, media);
      setPreviewUrl(still || '');
      setPreviewStill(Boolean(still));
      setPreviewLoading(true);
      const ctrl = new AbortController();
      previewAbort.current = ctrl;
      getMediaP2P(device, media.filename || media.name, {
        signal: ctrl.signal,
        onProgress: (got, total) => { if (seq === previewSeq.current) setPreviewProgress({ got, total }); },
      }).then(
        (blob) => {
          if (seq !== previewSeq.current) return;
          setPreviewLoading(false);
          setPreviewProgress(null);
          setPreviewStill(false);
          previewBlobUrl.current = URL.createObjectURL(blob);
          setPreviewUrl(previewBlobUrl.current);
        },
        (err) => {
          if (seq !== previewSeq.current) return;
          setPreviewLoading(false);
          setPreviewProgress(null);
          setPreviewError(remoteError(err, 'The file'));
        },
      );
      return;
    }
    if (direct || !device || !previewBridgeEligible(device)) {
      setPreviewUrl(url || '');
      setPreviewLoading(false);
      return;
    }
    // Show the small preview (images) right away, fetch the full file over the Wi-Fi:
    // directly when the browser allows it, else through the helper window.
    setPreviewUrl(isImage && url ? url : '');
    setPreviewLoading(true);
    const name = media.filename || media.name;
    let win = null;
    const request = directWorks(device)
      ? fetchFromDisplay(device, `/media/${encodeURIComponent(name)}`, { timeout: 120000 })
          .then(r => (r.ok ? r : { ok: false, error: r.blocked ? 'Could not reach the display on this Wi-Fi.' : `The display answered HTTP ${r.status}.` }))
      : loadFileViaBridge((win = openBridgeWindow()), device, name);
    request.then((r) => {
      closeBridgeWindow(win);
      if (seq !== previewSeq.current) return;
      setPreviewLoading(false);
      if (!r.ok) { setPreviewError(r.error); return; }
      previewBlobUrl.current = URL.createObjectURL(r.blob);
      setPreviewUrl(previewBlobUrl.current);
    });
  }

  useEffect(() => () => dropPreviewBlob(), []);

  const currentMedia = piStatus?.data?.current_media;
  const piStatusStr = piStatus && selectedDevice ? deviceState(selectedDevice, { [selectedDevice.id]: newerStatus(piStatus, statusMap[selectedDevice.id]) }) : 'unknown';

  return (
    <div>
      {/* Page Header */}
      <div className="page-header">
        <div className="page-header-row">
          <div>
            <h1>Media Library</h1>
          </div>
          <button
            className="btn btn-primary"
            onClick={() =>
              navigate('/upload', {
                state: { preselectDeviceId: selectedDevice?.id },
              })
            }
          >
            <UploadCloud size={15} />
            <span>Upload Media</span>
          </button>
        </div>
      </div>

      {/* Target Device Selector Card */}
      <div
        className="card"
        style={{
          marginBottom: 'var(--space-5)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 'var(--space-4)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-4)', flex: 1, minWidth: 260, flexWrap: 'wrap' }}>
          <div className="form-group" style={{ flex: 1, minWidth: 240, margin: 0 }}>
            <label className="form-label" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Target Signage Display
            </label>
            <select
              className="form-select"
              value={selectedDeviceId}
              onChange={e => setSelectedDeviceId(e.target.value)}
            >
              <option value="">— Select a display ({devices.length} available) —</option>
              {devices.map(d => (
                <option key={d.id} value={d.id}>
                  {deviceName(d)} · {d.ip}
                </option>
              ))}
            </select>
          </div>

          {selectedDevice && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>IP Address</span>
                <span className="ip-chip">{selectedDevice.ip}</span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Status</span>
                <StatusBadge status={piStatusStr} />
              </div>

              {(piStatus?.ok || (selectedDevice.cloud && piStatus && !error)) && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Files on display</span>
                  <strong style={{ fontSize: 'var(--text-sm)', color: 'var(--text-primary)' }}>
                    {error ? piStatus.data?.media_count ?? 0 : mediaList.length}
                  </strong>
                </div>
              )}
            </div>
          )}
        </div>

        {canLoadPreviews && (
          <button
            className="btn btn-secondary"
            onClick={handleLoadPreviews}
            disabled={previewBusy || loading}
            title="Show pictures of the files (this phone or computer must be on the same Wi-Fi as the display)"
            style={{ marginRight: 8 }}
          >
            {previewBusy ? (
              <Loader2 size={14} className="spinner" style={{ border: 'none', animation: 'spin 0.8s linear infinite' }} />
            ) : (
              <ImageIcon size={14} />
            )}
            <span>{previewBusy ? 'Loading previews…' : 'Load previews'}</span>
          </button>
        )}

        {selectedDevice && (
          <button
            className="btn btn-secondary"
            onClick={fetchAll}
            disabled={loading || arranging}
            title="Refresh media files from this display"
          >
            {loading ? (
              <Loader2 size={14} className="spinner" style={{ border: 'none', animation: 'spin 0.8s linear infinite' }} />
            ) : (
              <RotateCw size={14} />
            )}
            <span>Refresh</span>
          </button>
        )}
      </div>

      {/* Main Content Area */}
      {!selectedDevice ? (
        <div className="empty-state">
          <div className="empty-state-icon">
            <Film size={26} />
          </div>
          <h3>Select a Device</h3>
          <p>Choose a display from the dropdown menu above to inspect and manage its stored media files.</p>
        </div>
      ) : loading ? (
        <div className="empty-state">
          <Loader2 size={32} className="spinner" style={{ border: 'none', animation: 'spin 0.8s linear infinite', color: 'var(--accent)' }} />
          <p style={{ color: 'var(--text-muted)' }}>Fetching media library from {selectedDevice.ip}…</p>
        </div>
      ) : error ? (
        <div className="alert alert-danger" style={{ marginBottom: 'var(--space-4)' }}>
          <AlertTriangle size={16} className="alert-icon" />
          <div style={{ flex: 1 }}>
            <strong>Connection Error:</strong> {error}
          </div>
          <button className="btn btn-secondary btn-sm" onClick={fetchAll}>
            Retry
          </button>
        </div>
      ) : (
        arranging ? (
          <PlayOrderPanel
            media={orderedMedia}
            previewOf={(m) => cachedLanPreview(selectedDevice, m)}
            pendingUpdate={!followsOrder}
            onSave={handleOrderSave}
            onClose={() => setArranging(false)}
          />
        ) : (
        <>
          {/* Filter Toolbar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 'var(--space-3)',
              marginBottom: 'var(--space-4)',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)', flexWrap: 'wrap' }}>
              <div className="search-box" style={{ width: 240, maxWidth: '100%' }}>
                <Search size={14} className="search-icon" />
                <input
                  className="form-input"
                  placeholder="Search filenames…"
                  value={searchQ}
                  onChange={e => setSearchQ(e.target.value)}
                />
                {searchQ && (
                  <button
                    onClick={() => setSearchQ('')}
                    className="btn btn-ghost btn-icon btn-sm"
                    style={{ position: 'absolute', right: 4 }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {/* Filter Tabs */}
              <div style={{ display: 'flex', gap: '4px', background: 'var(--bg-card)', padding: '3px', borderRadius: 'var(--radius-md)', border: '1px solid var(--border)' }}>
                <button
                  className={`btn btn-sm ${filterType === 'all' ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setFilterType('all')}
                >
                  All
                </button>
                <button
                  className={`btn btn-sm ${filterType === 'image' ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setFilterType('image')}
                >
                  <ImageIcon size={12} /> Images
                </button>
                <button
                  className={`btn btn-sm ${filterType === 'video' ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setFilterType('video')}
                >
                  <Film size={12} /> Videos
                </button>
              </div>
            </div>

            {mediaList.length > 1 && !selecting && isCloudDevice(selectedDevice) && (
              <button
                className="btn btn-sm btn-secondary"
                onClick={() => { setOrderNote(''); setArranging(true); }}
                title="Choose which file plays first, second and last"
              >
                <ListOrdered size={13} /> Play order
              </button>
            )}

            {mediaList.length > 0 && (
              <button
                className={`btn btn-sm ${selecting ? 'btn-secondary' : 'btn-danger'}`}
                onClick={() => (selecting ? stopSelecting() : setSelecting(true))}
                aria-pressed={selecting}
                title={selecting ? 'Stop without deleting' : 'Choose one or more files to delete'}
              >
                {selecting ? <X size={13} /> : <Trash2 size={13} />} {selecting ? 'Cancel' : 'Delete'}
              </button>
            )}

            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Showing {filteredMedia.length} of {mediaList.length} file{mediaList.length !== 1 ? 's' : ''}
            </span>
          </div>

          {selecting && (
            <div
              role="toolbar"
              aria-label="Selected files"
              style={{
                position: 'sticky', top: 8, zIndex: 5,
                display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
                padding: '10px 14px', marginBottom: 'var(--space-4)', borderRadius: 'var(--radius-md)',
                background: 'var(--bg-card)', border: '1px solid var(--border)', boxShadow: 'var(--shadow-xs)',
              }}
            >
              <strong style={{ flex: 1, minWidth: 120, fontSize: 'var(--text-sm)' }}>
                {selected.size ? `${files(selected.size)} selected` : 'Select the files to delete'}
              </strong>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => setSelected(allShownSelected ? new Set() : new Set([...selected, ...filteredMedia.map(nameOf)]))}
                disabled={!filteredMedia.length}
              >
                {allShownSelected ? 'Clear all' : `Select all (${filteredMedia.length})`}
              </button>
              <button className="btn btn-danger btn-sm" onClick={() => askDelete([...selected])} disabled={!selected.size}>
                <Trash2 size={13} /> {selected.size ? `Delete ${files(selected.size)}` : 'Delete'}
              </button>
            </div>
          )}
          {orderNote && (
            <p role="status" style={{ color: 'var(--success)', fontSize: 13, margin: '0 0 12px' }}>{orderNote}</p>
          )}
          {deleteNote && (
            <p role="status" style={{ color: deleteNote.error ? 'var(--danger)' : 'var(--text-secondary)', fontSize: 13, margin: '0 0 12px' }}>{deleteNote.text}</p>
          )}

          {/* Media Grid */}
          {filteredMedia.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon">
                <Film size={26} />
              </div>
              <h3>{searchQ || filterType !== 'all' ? 'No Matching Media Files' : 'No Media Files on This Display'}</h3>
              <p>
                {searchQ || filterType !== 'all'
                  ? 'Try clearing the search query or changing the filter type.'
                  : `There are currently no media files stored on ${selectedDevice.deviceId}.`}
              </p>
              {!searchQ && filterType === 'all' && (
                <button
                  className="btn btn-primary"
                  onClick={() => navigate('/upload', { state: { preselectDeviceId: selectedDevice.id } })}
                  style={{ marginTop: 'var(--space-2)' }}
                >
                  <UploadCloud size={15} /> Upload Media
                </button>
              )}
            </div>
          ) : (
            <>
            {previewNote && (
              <p style={{ color: 'var(--text-muted)', fontSize: 13, margin: '0 0 12px' }}>{previewNote}</p>
            )}
            {frozenFile && (
              <div
                role="status"
                style={{
                  display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
                  padding: '10px 14px', margin: '0 0 12px', borderRadius: 'var(--radius-md)',
                  background: 'var(--info-subtle)', color: 'var(--text-primary)', fontSize: 'var(--text-sm)',
                }}
              >
                <Snowflake size={16} style={{ color: 'var(--info)', flexShrink: 0 }} />
                <span style={{ flex: 1, minWidth: 200 }}>
                  The display is frozen on <strong>{frozenFile}</strong>.{' '}
                  {/\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(frozenFile)
                    ? 'It shows only this image until you unfreeze it.'
                    : 'It plays only this video, on repeat, until you unfreeze it.'}
                </span>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleFreeze(frozenFile, false)}
                  disabled={Boolean(freezeBusy)}
                >
                  {freezeBusy === frozenFile ? <Loader2 size={14} style={{ animation: 'spin 0.8s linear infinite' }} /> : <Snowflake size={14} />}
                  Unfreeze
                </button>
              </div>
            )}
            {freezeError && (
              <p role="alert" style={{ color: 'var(--danger)', fontSize: 13, margin: '0 0 12px' }}>{freezeError}</p>
            )}
            <div className="media-grid">
              {filteredMedia.map((media, idx) => {
                const filename = media.filename || media.name;
                return (
                  <MediaCard
                    key={`${filename}-${idx}`}
                    media={media}
                    place={followsOrder ? placeOf.get(filename) : undefined}
                    device={selectedDevice}
                    isCurrent={currentMedia === filename}
                    lanPreview={cachedLanPreview(selectedDevice, media)}
                    deleting={deleting.has(filename)}
                    selected={selected.has(filename)}
                    onSelect={selecting ? toggleSelected : undefined}
                    onPreview={openPreview}
                    duration={durations[filename]}
                    onDurationChange={canSetDurations ? handleDurationChange : undefined}
                    frozen={frozenFile === filename}
                    freezeBusy={freezeBusy === filename}
                    onFreeze={canFreeze ? handleFreeze : undefined}
                  />
                );
              })}
            </div>
            </>
          )}
        </>
        )
      )}

      {/* Delete Confirmation Modal */}
      <ConfirmModal
        isOpen={deleteTargets.length > 0}
        onClose={() => setDeleteTargets([])}
        onConfirm={handleDelete}
        title={deleteTargets.length > 1 ? `Delete ${deleteTargets.length} Media Files` : 'Delete Media File'}
        message={
          <span>
            Are you sure you want to delete{' '}
            <strong style={{ overflowWrap: 'anywhere' }}>{deleteTargets.length > 1 ? files(deleteTargets.length) : deleteTargets[0]}</strong> from{' '}
            <strong>{deviceName(selectedDevice)}</strong>?
            <br /><br />
            {deleteTargets.length > 1 && (
              <span style={{ display: 'block', marginBottom: 12, overflowWrap: 'anywhere' }}>
                {deleteTargets.slice(0, 5).join(', ')}{deleteTargets.length > 5 ? ` and ${deleteTargets.length - 5} more` : ''}
              </span>
            )}
            This will permanently remove {deleteTargets.length > 1 ? 'these files' : 'the file'} from the display storage.
          </span>
        }
        confirmLabel={deleteTargets.length > 1 ? `Delete ${deleteTargets.length} Files` : 'Delete File'}
        variant="danger"
      />

      {/* High-Resolution Preview Modal */}
      {previewMedia && (
        <div
          className="modal-overlay"
          onClick={closePreview}
          style={{ alignItems: 'center', justifyContent: 'center' }}
        >
          <div
            className="modal"
            style={{
              maxWidth: '90vw',
              width: 'auto',
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              gap: 'var(--space-3)',
              padding: 'var(--space-4)',
            }}
            onClick={e => e.stopPropagation()}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 'var(--space-4)',
                borderBottom: '1px solid var(--border-subtle)',
                paddingBottom: 'var(--space-2)',
              }}
            >
              <span
                style={{
                  fontWeight: 'var(--weight-semibold)',
                  fontSize: 'var(--text-sm)',
                  color: 'var(--text-primary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {previewMedia.filename || previewMedia.name}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', flexShrink: 0 }}>
                {canFreeze && /\.(jpg|jpeg|png|gif|webp|bmp|mp4|mkv|mov|avi|webm)$/i.test(previewMedia.filename || previewMedia.name) && (() => {
                  const name = previewMedia.filename || previewMedia.name;
                  const isFrozen = frozenFile === name;
                  return (
                    <button
                      className={isFrozen ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm'}
                      onClick={() => handleFreeze(name, !isFrozen)}
                      disabled={Boolean(freezeBusy)}
                      title={isFrozen ? 'Go back to the normal playlist on the display' : 'Show only this file on the display (a video plays on repeat) until you unfreeze it'}
                    >
                      {freezeBusy === name ? <Loader2 size={14} style={{ animation: 'spin 0.8s linear infinite' }} /> : <Snowflake size={14} />}
                      {isFrozen ? 'Unfreeze' : 'Freeze on display'}
                    </button>
                  );
                })()}
                <button
                  className="btn btn-ghost btn-icon btn-sm"
                  onClick={closePreview}
                  aria-label="Close preview"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {freezeError && (
              <div role="alert" style={{ color: 'var(--danger)', fontSize: 'var(--text-sm)', textAlign: 'center' }}>{freezeError}</div>
            )}
            {(previewLoading || previewError) && (
              <div style={{ padding: previewUrl ? 0 : 'var(--space-6)', color: previewError ? 'var(--danger)' : 'var(--text-muted)', fontSize: 'var(--text-sm)', textAlign: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                {previewLoading && <Loader2 size={14} style={{ animation: 'spin 0.8s linear infinite' }} />}
                {previewError || (previewProgress
                  ? `Loading the full file from the display over the internet… ${mb(previewProgress.got)} / ${mb(previewProgress.total)} MB`
                  : remoteMode(selectedDevice) || (selectedDevice && !previewBridgeEligible(selectedDevice))
                    ? 'Loading the full file from the display over the internet…'
                    : 'Loading from the display over the Wi-Fi… keep the small N-Signage window open.')}
              </div>
            )}
            {previewStill && (
              <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)', textAlign: 'center' }}>
                Small picture made by the display{previewLoading ? '. The full file follows.' : '.'}
              </div>
            )}
            {!previewUrl ? (
              previewLoading || previewError ? null : (
                <div style={{ padding: 'var(--space-6)', color: 'var(--text-muted)', fontSize: 'var(--text-sm)', textAlign: 'center' }}>
                  Preview needs this phone or computer on the same Wi-Fi as the display.
                </div>
              )
            ) : previewStill || /\.(jpg|jpeg|png|gif|webp)$/i.test(previewMedia.filename || previewMedia.name) ? (
              <img
                src={previewUrl}
                alt="Full Preview"
                style={{
                  maxWidth: '82vw',
                  maxHeight: '74vh',
                  objectFit: 'contain',
                  borderRadius: 'var(--radius-md)',
                  background: '#090d16',
                }}
              />
            ) : (
              <video
                src={previewUrl}
                controls
                autoPlay
                style={{
                  maxWidth: '82vw',
                  maxHeight: '74vh',
                  borderRadius: 'var(--radius-md)',
                  background: '#090d16',
                }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
