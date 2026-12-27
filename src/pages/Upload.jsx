// =============================================
// N Signage — Multi-Device Upload Page
// =============================================
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  UploadCloud,
  CheckCircle2,
  AlertCircle,
  RotateCw,
  Search,
  Tv,
  Film,
  Check,
  Loader2,
  HelpCircle,
  X,
} from 'lucide-react';
import { getDevices } from '../data/store';
import { usePiStatus } from '../hooks/usePiStatus';
import { getPiStatus, uploadMedia } from '../api/piApi';
import { deviceState, newerStatus } from '../utils/deviceStatus';
import { isCloudDevice, isCloudMode, getP2PConfig } from '../api/cloudApi';
import { sendFileDirect, retryTransferWithFile, precheckFile } from '../api/transferApi';
import { findLanRoute, uploadLan } from '../api/lanUpload';
import { bridgeEligible, openBridgeWindow, closeBridgeWindow, uploadViaBridge } from '../api/lanBridge';
import { keepFresh } from '../utils/freshVersion';
import { directUploadReady, uploadDirect } from '../api/lanDirect';
import { p2pAvailable, p2pUnavailableReason, sendFileP2P, closeAllP2P, P2P_TEXT, checkUploadRoute, remoteMethod } from '../api/p2pUpload';
import { armRemoteUpload } from '../api/webrtcApi';
import { IMAGE_EXTS, VIDEO_EXTS } from '../../shared/mediaTypes';
import { fitImageForDisplay } from '../utils/fitImageForDisplay';
import { useWakeLock } from '../hooks/useWakeLock';
import UploadPanel, { MAX_FILES } from '../components/UploadPanel';
import TransferStatus from '../components/TransferStatus';
import { isActive } from '../utils/transferFormat';
import { deviceName, initialDeviceId } from '../utils/deviceDisplay';
import StatusBadge from '../components/StatusBadge';

const STEP = { SELECT: 1, FILE: 2, UPLOADING: 3, RESULT: 4 };

// Upload state key: one entry per (file, display) pair
const jobKey = (fileIdx, deviceId) => `${fileIdx}::${deviceId}`;
function parseKey(key) {
  const i = key.indexOf('::');
  return { fileIdx: Number(key.slice(0, i)), deviceId: key.slice(i + 2) };
}

export default function Upload() {
  const location = useLocation();
  const navigate = useNavigate();

  const [searchQ, setSearchQ] = useState('');
  const [selectedDevices, setSelectedDevices] = useState(() => {
    const pre = initialDeviceId(getDevices(), location.state?.preselectDeviceId || location.state?.deviceId);
    return pre ? [pre] : [];
  });
  const [selectedFiles, setSelectedFiles] = useState([]);

  const [piStatuses, setPiStatuses] = useState({});
  const { statusMap } = usePiStatus();
  const [checkingStatuses, setCheckingStatuses] = useState(false);

  const [uploadStates, setUploadStates] = useState({});
  const [step, setStep] = useState(STEP.SELECT);
  const [fileError, setFileError] = useState('');
  const controllers = useRef({});   // device id -> AbortController (cloud transfers)
  const speeds = useRef({});        // device id -> { t, b, rate }
  const sentFiles = useRef([]);     // the files of the current deployment (for retries)
  const bridgeWin = useRef(null);   // helper window for same-Wi-Fi uploads from the https site
  const directTried = useRef(new Set());    // displays without the direct way in this deployment
  const lanPermission = useRef(null);       // 'granted' | 'prompt' | 'denied' | null (browser does not say)
  const lanUnreachable = useRef(new Set()); // displays whose same-Wi-Fi helper never answered in this deployment
  const cloud = isCloudMode();

  // Remote (WebRTC) connections are per deployment: none may stay open after leaving the page
  useEffect(() => () => closeAllP2P(), []);
  // The phone screen must stay on while sending: a sleeping phone pauses the page and the upload
  useWakeLock(step === STEP.UPLOADING);

  const devicesList = useMemo(() => {
    let list = getDevices();
    if (searchQ.trim()) {
      const q = searchQ.toLowerCase();
      list = list.filter(
        d =>
          (d.deviceId && d.deviceId.toLowerCase().includes(q)) ||
          (d.nickName && d.nickName.toLowerCase().includes(q)) ||
          (d.ip && d.ip.includes(q))
      );
    }
    return list;
  }, [searchQ]);

  const fetchAllStatuses = useCallback(async list => {
    if (list.length === 0) return;
    setCheckingStatuses(true);

    const loadingStates = {};
    list.forEach(c => {
      loadingStates[c.id] = { checking: true };
    });
    setPiStatuses(loadingStates);

    // Cloud displays: also how files can reach them from this browser. Same Wi-Fi first; otherwise
    // WebRTC from any network (REV5 display software). A display that is not reachable from here
    // can still take remote uploads.
    const uploadReadiness = c => checkUploadRoute(c);
    // Displays that can take remote uploads get their WebRTC service ready while the customer picks files
    const remoteCapable = list.filter(c => isCloudDevice(c) && p2pAvailable(c)).map(c => c.piDeviceId);
    if (remoteCapable.length) armRemoteUpload(remoteCapable);
    const promises = list.map(async c => {
      const [res, upload] = await Promise.all([
        getPiStatus(c),
        isCloudDevice(c) ? uploadReadiness(c) : null,
      ]);
      // Same Wi-Fi and allowed by the browser: files go straight from this page to the display
      const direct = Boolean(res.lan?.ok && bridgeEligible(c) && await directUploadReady(c));
      return { id: c.id, status: upload ? { ...res, upload, direct } : res };
    });

    const results = await Promise.all(promises);
    const finalStatuses = {};
    results.forEach(({ id, status }) => {
      finalStatuses[id] = { checking: false, ...status };
    });
    setPiStatuses(finalStatuses);
    setCheckingStatuses(false);
  }, []);

  // Check every registered device once when the page opens
  useEffect(() => {
    fetchAllStatuses(getDevices());
  }, [fetchAllStatuses]);

  // The browser's "access devices on your local network" answer came after the first check: look again
  useEffect(() => {
    const again = () => fetchAllStatuses(getDevices());
    const watched = [];
    for (const name of ['local-network-access', 'local-network']) {
      try {
        navigator.permissions.query({ name }).then((p) => {
          lanPermission.current = p.state;
          const changed = () => { lanPermission.current = p.state; again(); };
          p.addEventListener('change', changed);
          watched.push(() => p.removeEventListener('change', changed));
        }, () => {});
      } catch { /* this browser has no such permission */ }
    }
    return () => watched.forEach((stop) => stop());
  }, [fetchAllStatuses]);

  const [preparing, setPreparing] = useState(false); // very large pictures are being scaled down
  const isUploading = step === STEP.UPLOADING || preparing;

  // An old copy of this page (tab left open) reloads itself after a website update, never during work
  const busy = useRef(false);
  useEffect(() => { busy.current = isUploading || selectedFiles.length > 0; }, [isUploading, selectedFiles]);
  useEffect(() => keepFresh(() => busy.current), []);

  // The fast way, checked again when Upload is pressed: the first check may be old (Wi-Fi joined or
  // permission given since). While the browser still asks for permission, give time to press Allow.
  async function directNow(device, signal) {
    if (piStatuses[device.id]?.direct) return true;
    if (!bridgeEligible(device) || directTried.current.has(device.id) || lanPermission.current === 'denied') return false;
    if (!device.sameNetwork && lanPermission.current !== 'granted') return false;
    const ok = await directUploadReady(device, { signal, ...(lanPermission.current === 'prompt' && { timeout: 30000 }) });
    if (!ok && !signal?.aborted) directTried.current.add(device.id);
    return ok;
  }

  function handleDeviceToggle(deviceId) {
    if (isUploading) return;
    setSelectedDevices(prev =>
      prev.includes(deviceId)
        ? prev.filter(r => r !== deviceId)
        : [...prev, deviceId]
    );
  }

  function handleSelectAllToggle(e) {
    if (isUploading) return;
    if (e.target.checked) {
      setSelectedDevices(devicesList.map(c => c.id));
    } else {
      setSelectedDevices([]);
    }
  }

  const canProceedToFile = selectedDevices.length > 0;
  const canUpload = selectedFiles.length > 0 && selectedDevices.length > 0 && !isUploading;

  function patch(id, u) {
    setUploadStates(prev => ({ ...prev, [id]: { ...prev[id], ...u } }));
  }

  // Map a direct (encrypted) transfer update to this page's per-device state
  function onRelayUpdate(id, u) {
    const next = { relay: true };
    if (u.transferId) next.transferId = u.transferId;
    if (u.error) next.error = u.error;
    switch (u.phase) {
      case 'checking':
        next.status = 'checking';
        next.error = undefined;
        break;
      case 'hashing':
        next.status = 'hashing';
        next.progress = u.total ? Math.round((u.loaded / u.total) * 100) : 0;
        break;
      case 'uploading': {
        next.status = 'uploading';
        if (u.total) {
          const now = performance.now();
          const sp = speeds.current[id] || { t: now, b: 0, rate: 0 };
          const dt = (now - sp.t) / 1000;
          if (dt >= 0.5) {
            const inst = (u.loaded - sp.b) / dt;
            sp.rate = sp.rate ? sp.rate * 0.7 + inst * 0.3 : inst;
            sp.t = now;
            sp.b = u.loaded;
          }
          speeds.current[id] = sp;
          next.progress = Math.round((u.loaded / u.total) * 100);
          next.speed = sp.rate;
          next.eta = sp.rate > 0 ? (u.total - u.loaded) / sp.rate : null;
        }
        break;
      }
      case 'confirming':
        next.status = 'confirming';
        break;
      case 'completed':
        next.status = 'success';
        next.verified = Boolean(u.transfer?.verified);
        next.savedAs = u.transfer?.savedAs;
        next.error = undefined;
        break;
      case 'cancelled':
        next.status = 'cancelled';
        next.error = 'Cancelled. Nothing was saved on the display.';
        break;
      default:
        next.status = 'failed';
    }
    patch(id, next);
  }

  // Final state of a transfer: "success" ONLY when the display confirmed
  function settleRelay(id, r) {
    if (r.ok) {
      patch(id, { status: 'success', verified: Boolean(r.transfer?.verified), savedAs: r.transfer?.savedAs, error: undefined });
    } else if (r.phase === 'waiting') {
      patch(id, { status: 'waiting' });
    } else if (r.phase === 'cancelled') {
      patch(id, { status: 'cancelled', error: 'Cancelled. Nothing was saved on the display.' });
    } else {
      patch(id, {
        status: 'failed',
        error: r.error || (r.phase === 'expired' ? 'The transfer expired.' : 'Transfer failed.'),
        ...(r.transferId && { transferId: r.transferId }),
      });
    }
  }

  // This browser already checked the display on its Wi-Fi and could not reach it, and the display
  // takes remote uploads: skip the same-Wi-Fi helper (its window would only time out) and connect
  // directly. Not when both use the same internet connection: then the check most likely failed only
  // because the browser was not allowed to reach local devices, and the helper is several times
  // faster than WebRTC.
  const lanKnownUnreachable = (device) => p2pAvailable(device) && piStatuses[device.id]?.lan?.ok === false && !device.sameNetwork;

  async function runRelay(id, device, file, transferId = null) {
    const ac = new AbortController();
    controllers.current[id] = ac;
    speeds.current[id] = null;
    // Remote upload over WebRTC (display on another network). Only with the website flag on AND the
    // display's own WebRTC service reporting ready; otherwise everything below behaves as before.
    const remoteP2P = !transferId && p2pAvailable(device);
    // Development only (VITE_LAN_DIRECT_UPLOAD): the customer's own Pi on this network gets the
    // file straight from the browser. Not reachable / identity mismatch → normal cloud transfer.
    const skipLan = !transferId && lanKnownUnreachable(device);
    if (!transferId) patch(id, { status: 'checking', progress: 0, error: undefined, lan: true, relay: false });
    if (!transferId && await directNow(device, ac.signal)) {
      if (selectedDevices.length === 1) closeBridgeWindow(bridgeWin.current); // not needed after all
      const r = await uploadDirect(device, file, {
        signal: ac.signal,
        onProgress: (loaded, total) => onRelayUpdate(id, { phase: 'uploading', loaded, total }),
        onProcessing: () => patch(id, { status: 'confirming' }),
      });
      if (!r.unreachable) {
        delete controllers.current[id];
        patch(id, { status: r.ok ? 'success' : r.cancelled ? 'cancelled' : 'failed', relay: false, lan: true, savedAs: r.savedAs, error: r.error });
        return;
      }
    }
    if (!transferId && !skipLan && bridgeEligible(device) && !(remoteP2P && lanUnreachable.current.has(device.id))) {
      patch(id, { status: 'checking', progress: 0, error: undefined, lan: true, relay: false });
      const r = await runBridge(id, device, file, ac);
      // Only when the display's page never answered (nothing sent) go remote: WebRTC when the display
      // supports it, else its remote secure address if that works; otherwise show the local result.
      // Once bytes were sent locally, a failure is never retried through another transport.
      if (r.unreachable && remoteP2P && !ac.signal.aborted) {
        lanUnreachable.current.add(device.id); // the next files of this deployment go remote at once
      } else if (!(r.unreachable && piStatuses[device.id]?.upload?.remoteReady)) {
        // Remote uploads enabled on the website, but this display cannot take one (older display software, offline)
        if (r.unreachable && !ac.signal.aborted && getP2PConfig().enabled) {
          patch(id, { status: 'failed', error: P2P_TEXT[p2pUnavailableReason(device)] || P2P_TEXT['p2p-unsupported'] });
        }
        delete controllers.current[id];
        return;
      }
    }
    if (!transferId && !skipLan) {
      patch(id, { status: 'pending', progress: 0, error: undefined, lan: false });
      const base = await findLanRoute(device, { signal: ac.signal });
      if (base) {
        await runLanDirect(id, base, file, ac);
        delete controllers.current[id];
        return;
      }
      if (ac.signal.aborted) {
        delete controllers.current[id];
        patch(id, { status: 'cancelled', error: 'Cancelled. Nothing was sent.' });
        return;
      }
    }
    const method = remoteMethod({ p2pEnabled: getP2PConfig().enabled, p2pReady: remoteP2P, resume: Boolean(transferId) });
    if (method === 'p2p') {
      patch(id, { status: 'checking', progress: 0, error: undefined, relay: true, lan: false });
      const r = await sendFileP2P(device, file, { signal: ac.signal, onUpdate: u => onRelayUpdate(id, u) });
      delete controllers.current[id];
      settleRelay(id, r);
      return;
    }
    if (method === 'none') {
      // Remote uploads are on, but this display cannot take one: say why (never the old receiver's message)
      delete controllers.current[id];
      patch(id, { status: 'failed', relay: false, lan: false, error: P2P_TEXT[p2pUnavailableReason(device)] || P2P_TEXT['p2p-unsupported'] });
      return;
    }
    patch(id, { status: 'checking', progress: 0, error: undefined, relay: true, lan: false });
    const opts = { signal: ac.signal, onUpdate: u => onRelayUpdate(id, u) };
    const r = transferId
      ? await retryTransferWithFile(transferId, file, opts)
      : await sendFileDirect(device, file, opts);
    delete controllers.current[id];
    settleRelay(id, r);
  }

  // Bytes go browser → Pi only. Once the request has started, a failure is shown as an
  // error and is NOT retried through the cloud (the Pi may already hold part or all of it).
  async function runLanDirect(id, base, file, ac) {
    patch(id, { status: 'uploading', progress: 0, lan: true, relay: false });
    const r = await uploadLan(base, file, {
      signal: ac.signal,
      onProgress: (loaded, total) => onRelayUpdate(id, { phase: 'uploading', loaded, total }),
    });
    if (r.ok) patch(id, { status: 'success', relay: false, lan: true, savedAs: r.savedAs, error: undefined });
    else patch(id, { status: r.cancelled ? 'cancelled' : 'failed', relay: false, lan: true, savedAs: r.savedAs, error: r.error });
  }

  // https site → display on this Wi-Fi through the display's helper window (see lanBridge.js)
  async function runBridge(id, device, file, ac) {
    const r = await uploadViaBridge(bridgeWin.current, device, file, {
      ...(p2pAvailable(device) && { readyTimeout: 7000 }), // there is another way: do not wait long
      signal: ac.signal,
      onProgress: (loaded, total) => onRelayUpdate(id, { phase: 'uploading', loaded, total }),
      onProcessing: () => patch(id, { status: 'confirming' }),
    });
    if (r.ok) patch(id, { status: 'success', relay: false, lan: true, savedAs: r.savedAs, error: undefined });
    else patch(id, { status: r.cancelled ? 'cancelled' : 'failed', relay: false, lan: true, savedAs: r.savedAs, error: r.error });
    return r;
  }

  // Must run synchronously inside the click handler (pop-up blockers)
  function openBridgeFor(ids, devices) {
    if (!ids.some(id => {
      const d = devices.find(c => c.id === id);
      return bridgeEligible(d) && !lanKnownUnreachable(d) && !piStatuses[id]?.direct
        && !(lanPermission.current === 'prompt' && d.sameNetwork && p2pAvailable(d)); // the browser's question comes first
    })) return true;
    bridgeWin.current = openBridgeWindow();
    if (!bridgeWin.current) {
      setFileError('Your browser blocked the N-Signage upload window. Allow pop-ups for this site, then press Upload again.');
      return false;
    }
    return true;
  }

  async function runLan(id, device, file) {
    patch(id, { status: 'uploading', progress: 0 });
    const statusRes = await getPiStatus(device);
    if (!statusRes.ok) {
      patch(id, { status: 'failed', error: 'Display is unreachable on local network' });
      return;
    }
    const result = await uploadMedia(device, file, pct => patch(id, { progress: pct }));
    patch(id, { status: result.ok ? 'success' : 'failed', error: result.ok ? undefined : result.error });
  }

  async function handleUpload() {
    if (selectedFiles.length === 0 || selectedDevices.length === 0 || isUploading) return;
    setFileError('');

    // Snapshot targets and files so later UI changes cannot alter a running deployment
    const targets = [...selectedDevices];
    let files = [...selectedFiles];
    const allDevices = getDevices();
    if (!openBridgeFor(targets, allDevices)) return;

    // Cloud: check type, real content (magic bytes) of every file before anything is uploaded
    if (targets.some(id => isCloudDevice(allDevices.find(c => c.id === id)))) {
      for (const f of files) {
        const err = await precheckFile(f);
        if (err) {
          setFileError(files.length > 1 ? `"${f.name}": ${err}` : err);
          closeBridgeWindow(bridgeWin.current);
          return;
        }
      }
    }

    // Pictures larger than the display can draw (Pi GPU limit: 2048 px) show as a black
    // screen, so they are scaled down to 1920 px first. Others are sent unchanged.
    setPreparing(true);
    try {
      const fitted = [];
      for (const f of files) {
        try {
          fitted.push(await fitImageForDisplay(f));
        } catch (e) {
          setFileError(`"${f.name}": ${e.message}`);
          closeBridgeWindow(bridgeWin.current);
          return;
        }
      }
      files = fitted;
    } finally {
      setPreparing(false);
    }
    if (files.some((f, i) => f !== selectedFiles[i])) setSelectedFiles(files);

    sentFiles.current = files;
    lanUnreachable.current = new Set();
    directTried.current = new Set();
    cancelledAll.current = false;
    setStep(STEP.UPLOADING);
    const initial = {};
    files.forEach((_, fi) => targets.forEach(id => { initial[jobKey(fi, id)] = { progress: 0, status: 'pending' }; }));
    setUploadStates(initial);

    // One file and one display at a time, so each upload gets the full connection
    outer: for (let fi = 0; fi < files.length; fi++) {
      for (const id of targets) {
        if (cancelledAll.current) break outer;
        const key = jobKey(fi, id);
        const device = allDevices.find(c => c.id === id);
        if (!device) {
          patch(key, { status: 'failed', error: 'Device no longer exists' });
          continue;
        }
        if (isCloudDevice(device)) await runRelay(key, device, files[fi]);
        else await runLan(key, device, files[fi]);
      }
    }
    cancelledAll.current = false;
    closeBridgeWindow(bridgeWin.current);
    closeAllP2P();
    setStep(STEP.RESULT);
  }

  const cancelledAll = useRef(false);

  function cancelOne(key) {
    controllers.current[key]?.abort();
  }

  function cancelAll() {
    cancelledAll.current = true;
    Object.values(controllers.current).forEach(c => c.abort());
    // Displays not started yet are skipped
    setUploadStates(prev => Object.fromEntries(Object.entries(prev).map(([k, v]) => [
      k, v.status === 'pending' ? { ...v, status: 'cancelled', error: 'Cancelled before it started.' } : v,
    ])));
  }

  async function retryOne(key) {
    const { fileIdx, deviceId } = parseKey(key);
    const device = getDevices().find(c => c.id === deviceId);
    const state = uploadStates[key] || {};
    const file = sentFiles.current[fileIdx];
    if (!device || !file) return;
    if (isCloudDevice(device)) {
      if (bridgeEligible(device) && !openBridgeFor([deviceId], [device])) return;
      // A failed transfer is resumed where the display stopped (same file, checked by SHA-256);
      // a cancelled one is sent again as a new transfer.
      await runRelay(key, device, file, state.status === 'failed' ? state.transferId : null);
      closeBridgeWindow(bridgeWin.current);
    } else {
      await runLan(key, device, file);
    }
  }

  function handleReset() {
    setSelectedFiles([]);
    setUploadStates({});
    setFileError('');
    sentFiles.current = [];
    setStep(STEP.SELECT);
  }

  // A pending/waiting display is NOT a success
  const states = Object.values(uploadStates);
  const overallSuccess = states.length > 0 && states.every(st => st.status === 'success');
  const overallFailure = states.length > 0 && states.every(st => ['failed', 'cancelled'].includes(st.status));
  const anyWaiting = states.some(st => st.status === 'waiting' || isActive(st));
  const resultTitle = overallSuccess ? 'Deployment Complete'
    : overallFailure ? 'Deployment Failed'
    : anyWaiting ? 'Waiting for Some Displays'
    : 'Deployment Partially Complete';

  return (
    <div>
      {/* Page Header */}
      <div className="page-header">
        <div>
          <h1>Upload Media</h1>
        </div>
      </div>

      <div className="upload-layout">
        {/* Left Column: Multi-Step Upload Form */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
          {/* Step 1: Device Selection */}
          <div className="card">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 'var(--space-3)',
                marginBottom: 'var(--space-4)',
                paddingBottom: 'var(--space-3)',
                borderBottom: '1px solid var(--border-subtle)',
              }}
            >
              <StepBadge n={1} active={step === STEP.SELECT || step === STEP.FILE} done={canProceedToFile} />
              <div>
                <h2 style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)' }}>
                  Select Target Devices
                </h2>
                <p className="hide-phone" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                  Choose one or more displays to receive this media file
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              <div className={`search-box ${getDevices().length <= 5 ? 'hide-phone' : ''}`}>
                <Search size={14} className="search-icon" />
                <input
                  className="form-input"
                  placeholder="Filter devices by ID, nickname, IP…"
                  value={searchQ}
                  onChange={e => setSearchQ(e.target.value)}
                />
              </div>

              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 'var(--space-2)',
                  }}
                >
                  <span className="section-label" style={{ margin: 0 }}>
                    Displays ({devicesList.length}) · {selectedDevices.length} selected
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => fetchAllStatuses(devicesList)}
                    disabled={checkingStatuses || devicesList.length === 0}
                  >
                    {checkingStatuses ? (
                      <Loader2 size={12} className="spinner" style={{ border: 'none', animation: 'spin 0.8s linear infinite' }} />
                    ) : (
                      <RotateCw size={12} />
                    )}
                    <span>Refresh Status</span>
                  </button>
                </div>

                {devicesList.length === 0 ? (
                  <div className="alert alert-warning" style={{ fontSize: 'var(--text-xs)' }}>
                    <AlertCircle size={14} className="alert-icon" />
                    <span>No devices match your filter query.</span>
                  </div>
                ) : (
                  <div
                    style={{
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border)',
                      borderRadius: 'var(--radius-md)',
                      maxHeight: '220px',
                      overflowY: 'auto',
                      padding: '4px 0',
                    }}
                  >
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        padding: '8px 12px',
                        borderBottom: '1px solid var(--border-subtle)',
                        cursor: 'pointer',
                        fontWeight: 'var(--weight-semibold)',
                        fontSize: 'var(--text-xs)',
                        userSelect: 'none',
                        background: 'var(--bg-card)',
                      }}
                    >
                      <input
                        type="checkbox"
                        style={{ width: 15, height: 15, accentColor: 'var(--accent)' }}
                        checked={devicesList.length > 0 && devicesList.every(c => selectedDevices.includes(c.id))}
                        disabled={isUploading}
                        onChange={handleSelectAllToggle}
                      />
                      <span>Select All ({devicesList.length} devices)</span>
                    </label>

                    {devicesList.map(c => {
                      const statusObj = piStatuses[c.id] || {};
                      const isSelected = selectedDevices.includes(c.id);
                      const status = statusObj.checking
                        ? 'checking'
                        : deviceState(c, { [c.id]: newerStatus(statusObj.ok === undefined ? null : statusObj, statusMap[c.id]) });

                      return (
                        <label
                          key={c.id}
                          className="pick-row"
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '10px',
                            padding: '8px 12px',
                            cursor: 'pointer',
                            background: isSelected ? 'var(--accent-subtle)' : 'transparent',
                            transition: 'background var(--transition-fast)',
                            userSelect: 'none',
                            borderBottom: '1px solid var(--border-subtle)',
                          }}
                        >
                          <input
                            type="checkbox"
                            style={{ width: 15, height: 15, accentColor: 'var(--accent)' }}
                            checked={isSelected}
                            disabled={isUploading}
                            onChange={() => handleDeviceToggle(c.id)}
                          />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <span style={{ fontWeight: 'var(--weight-semibold)', fontSize: 'var(--text-sm)', color: 'var(--text-primary)' }}>
                                {deviceName(c)}
                              </span>
                              <span className="ip-chip" style={{ fontSize: '11px' }}>{c.ip}</span>
                            </div>
                            {statusObj.upload && (
                              <div style={{ fontSize: '11px', marginTop: 2, color: statusObj.upload.ready ? 'var(--success)' : 'var(--warning)' }}>
                                {statusObj.upload.ready
                                  ? (statusObj.direct ? 'Ready: fast upload on this Wi-Fi'
                                    : c.sameNetwork && statusObj.lan?.ok === false ? 'Same Wi-Fi. For the fastest upload, press Allow when the browser asks to access devices on your local network'
                                    : statusObj.upload.bridge && statusObj.upload.p2p ? 'Ready: direct upload on the same Wi-Fi or from any network'
                                    : statusObj.upload.bridge ? 'Ready: upload when this device is on the same Wi-Fi as the display'
                                    : statusObj.upload.p2p ? 'Ready: direct upload from any network'
                                    : statusObj.upload.lan ? 'Ready: direct upload on this Wi-Fi' : 'Secure upload ready')
                                  : statusObj.upload.message}
                              </div>
                            )}
                          </div>
                          <StatusBadge status={status} showLabel={false} />
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Step 2: Media Selection */}
          <div
            className="card"
            style={{
              opacity: canProceedToFile ? 1 : 0.6,
              transition: 'opacity var(--transition-base)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 'var(--space-3)',
                marginBottom: 'var(--space-4)',
                paddingBottom: 'var(--space-3)',
                borderBottom: '1px solid var(--border-subtle)',
              }}
            >
              <StepBadge n={2} active={canProceedToFile && selectedFiles.length === 0} done={selectedFiles.length > 0} />
              <div>
                <h2 style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)' }}>
                  Select Media Files
                </h2>
                <p className="hide-phone" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                  Choose one or more images or videos to display (up to {MAX_FILES} at once, any size)
                </p>
              </div>
            </div>
            <UploadPanel files={selectedFiles} onFilesChange={setSelectedFiles} disabled={isUploading} />
          </div>

          {/* Step 3: Sequential Upload Execution */}
          {step !== STEP.RESULT && (
            <div
              className="card"
              style={{
                opacity: canUpload || step === STEP.UPLOADING ? 1 : 0.6,
                transition: 'opacity var(--transition-base)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 'var(--space-3)',
                  marginBottom: 'var(--space-4)',
                  paddingBottom: 'var(--space-3)',
                  borderBottom: '1px solid var(--border-subtle)',
                }}
              >
                <StepBadge n={3} active={step === STEP.UPLOADING} done={step === STEP.RESULT} />
                <div>
                  <h2 style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)' }}>
                    Deploy &amp; Display
                  </h2>
                  <p className="hide-phone" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    Send each file to all selected devices in sequence
                  </p>
                </div>
              </div>

              {step === STEP.UPLOADING ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
                  <div className="alert alert-info" style={{ fontSize: 'var(--text-xs)', alignItems: 'center' }}>
                    <Loader2 size={14} className="spinner" style={{ border: 'none', animation: 'spin 0.8s linear infinite' }} />
                    <span style={{ flex: 1 }}>Sending to each display in turn. Keep this page open and on screen (do not switch apps) until every file is done.</span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={cancelAll}><X size={12} /> Cancel all</button>
                  </div>

                  <JobList files={sentFiles.current} deviceIds={selectedDevices} states={uploadStates} onCancel={cancelOne} />
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
                  <button
                    className="btn btn-primary btn-lg"
                    onClick={handleUpload}
                    disabled={!canUpload}
                    style={{ width: '100%', justifyContent: 'center' }}
                  >
                    {preparing ? <Loader2 size={18} style={{ animation: 'spin 0.8s linear infinite' }} /> : <UploadCloud size={18} />}
                    <span>
                      {preparing ? 'Preparing pictures…' : <>Upload {selectedFiles.length > 1 ? `${selectedFiles.length} Files ` : ''}to {selectedDevices.length} Device{selectedDevices.length !== 1 ? 's' : ''}</>}
                    </span>
                  </button>
                  {fileError && (
                    <div className="alert alert-danger" role="alert" style={{ fontSize: 'var(--text-xs)' }}>
                      <AlertCircle size={14} className="alert-icon" />
                      <span>{fileError}</span>
                    </div>
                  )}
                  <p style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', textAlign: 'center' }}>
                    {cloud
                      ? <>
                          Files go straight from this device to each display. If a small N-Signage window opens, keep it open (allow pop-ups).
                          <span className="hide-phone"> The N-Signage website never stores or sees your media. Success is shown only after the display confirms it saved the file.</span>
                        </>
                      : 'Files are transferred over LAN directly to each display unit.'}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Step 4: Summary Result */}
          {step === STEP.RESULT && (
            <div
              className="card"
              style={{
                borderColor: overallSuccess
                  ? 'rgba(16, 185, 129, 0.4)'
                  : overallFailure
                  ? 'rgba(239, 68, 68, 0.4)'
                  : 'rgba(245, 158, 11, 0.4)',
                background: overallSuccess
                  ? 'var(--success-subtle)'
                  : overallFailure
                  ? 'var(--danger-subtle)'
                  : 'var(--warning-subtle)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: 'var(--space-4)' }}>
                {overallSuccess ? (
                  <CheckCircle2 size={24} style={{ color: 'var(--success)' }} />
                ) : (
                  <AlertCircle size={24} style={{ color: overallFailure ? 'var(--danger)' : 'var(--warning)' }} />
                )}
                <div>
                  <h2
                    style={{
                      fontSize: 'var(--text-lg)',
                      fontWeight: 'var(--weight-bold)',
                      color: overallSuccess
                        ? 'var(--success)'
                        : overallFailure
                        ? 'var(--danger)'
                        : 'var(--warning)',
                    }}
                  >
                    {resultTitle}
                  </h2>
                  <p style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
                    {overallSuccess
                      ? `Every display confirmed it saved ${sentFiles.current.length > 1 ? 'all files. They join' : 'the file. It joins'} the playlist automatically.`
                      : 'Review individual display results below.'}
                  </p>
                </div>
              </div>

              <div style={{ marginBottom: 'var(--space-5)' }}>
                <JobList files={sentFiles.current} deviceIds={selectedDevices} states={uploadStates} onCancel={cancelOne} onRetry={retryOne} />
              </div>

              <div style={{ display: 'flex', gap: 'var(--space-3)' }}>
                <button className="btn btn-primary" onClick={handleReset}>
                  <UploadCloud size={15} /> Upload Another
                </button>
                <button className="btn btn-secondary" onClick={() => navigate('/')}>
                  Go to Dashboard
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Workflow Summary & Help Cards (not on phones: the steps say it already) */}
        <div className="hide-phone" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
          {/* Target Summary Card */}
          {selectedDevices.length > 0 && (
            <div className="card" style={{ borderColor: 'rgba(244, 119, 33, 0.3)', background: 'var(--bg-card)' }}>
              <div
                style={{
                  fontWeight: 'var(--weight-semibold)',
                  fontSize: 'var(--text-sm)',
                  color: 'var(--text-primary)',
                  marginBottom: 'var(--space-3)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <Tv size={16} style={{ color: 'var(--accent)' }} />
                <span>Selected Targets</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 'var(--text-xs)' }}>
                  <span style={{ color: 'var(--text-muted)' }}>Target Displays:</span>
                  <strong style={{ color: 'var(--text-primary)' }}>{selectedDevices.length}</strong>
                </div>
                {selectedFiles.length > 0 && (
                  <>
                    <div className="divider" style={{ margin: '4px 0' }} />
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 'var(--text-xs)' }}>
                      <span style={{ color: 'var(--text-muted)' }}>{selectedFiles.length === 1 ? 'File Name:' : 'Files:'}</span>
                      <span
                        style={{
                          fontWeight: 'var(--weight-medium)',
                          color: 'var(--text-primary)',
                          maxWidth: 160,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={selectedFiles.map(f => f.name).join('\n')}
                      >
                        {selectedFiles.length === 1 ? selectedFiles[0].name : selectedFiles.length}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 'var(--text-xs)' }}>
                      <span style={{ color: 'var(--text-muted)' }}>{selectedFiles.length === 1 ? 'File Size:' : 'Total Size:'}</span>
                      <span style={{ fontWeight: 'var(--weight-medium)', color: 'var(--text-primary)' }}>
                        {(selectedFiles.reduce((t, f) => t + f.size, 0) / (1024 * 1024)).toFixed(2)} MB
                      </span>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Workflow Guide */}
          <div className="card">
            <div
              style={{
                fontWeight: 'var(--weight-semibold)',
                fontSize: 'var(--text-sm)',
                marginBottom: 'var(--space-3)',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <HelpCircle size={15} style={{ color: 'var(--text-muted)' }} />
              <span>Deployment Guide</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              {[
                'Search or filter target display units',
                'Select specific displays or choose "Select All"',
                'Choose one or more images or videos (up to 20 at once, any size)',
                'Click Upload to start the transfer (one file and one display at a time)',
                'Each display adds the file to its playlist once it has saved it',
              ].map((text, idx) => (
                <div key={idx} style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                  <div
                    style={{
                      width: 20,
                      height: 20,
                      borderRadius: 'var(--radius-full)',
                      background: 'var(--bg-elevated)',
                      color: 'var(--text-secondary)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: '11px',
                      fontWeight: 'var(--weight-semibold)',
                      flexShrink: 0,
                      marginTop: 1,
                    }}
                  >
                    {idx + 1}
                  </div>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                    {text}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Formats Card */}
          <div className="card">
            <div
              style={{
                fontWeight: 'var(--weight-semibold)',
                fontSize: 'var(--text-sm)',
                marginBottom: 'var(--space-3)',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <Film size={15} style={{ color: 'var(--text-muted)' }} />
              <span>Supported Media</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
              <div>
                <span className="section-label" style={{ fontSize: '11px', marginBottom: 4 }}>
                  Images
                </span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                  {IMAGE_EXTS.map(e => e.toUpperCase()).map(ext => (
                    <span key={ext} className="badge badge-info" style={{ fontSize: '11px' }}>
                      {ext}
                    </span>
                  ))}
                </div>
              </div>

              <div>
                <span className="section-label" style={{ fontSize: '11px', marginBottom: 4 }}>
                  Videos
                </span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                  {VIDEO_EXTS.map(e => e.toUpperCase()).map(ext => (
                    <span key={ext} className="badge badge-info" style={{ fontSize: '11px' }}>
                      {ext}
                    </span>
                  ))}
                </div>
              </div>

              <div>
                <span className="section-label" style={{ fontSize: '11px', marginBottom: 4 }}>
                  Links
                </span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                  <span className="badge badge-info" style={{ fontSize: '11px' }}>YOUTUBE</span>
                </div>
                <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: 4, lineHeight: 1.4 }}>
                  Needs display software with YouTube support and internet on the display.
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// Results grouped by file; a single file shows the plain per-display list
function JobList({ files, deviceIds, states, onCancel, onRetry }) {
  const rows = fi => deviceIds.map(id => {
    const key = jobKey(fi, id);
    return (
      <TargetRow
        key={key}
        id={id}
        state={states[key]}
        onCancel={() => onCancel(key)}
        onRetry={onRetry && (() => onRetry(key))}
      />
    );
  });
  if (files.length <= 1) {
    return <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>{rows(0)}</div>;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)', maxHeight: 520, overflowY: 'auto' }}>
      {files.map((f, fi) => {
        const done = deviceIds.filter(id => states[jobKey(fi, id)]?.status === 'success').length;
        return (
          <div key={fi} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 'var(--text-xs)' }}>
              <span style={{ fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={f.name}>
                {fi + 1}. {f.name}
              </span>
              <span style={{ color: 'var(--text-muted)', flexShrink: 0 }}>{done}/{deviceIds.length} done</span>
            </div>
            {rows(fi)}
          </div>
        );
      })}
    </div>
  );
}

function TargetRow({ id, state = { status: 'pending', progress: 0 }, onCancel, onRetry }) {
  const device = getDevices().find(c => c.id === id);
  return (
    <div className="xfer-row">
      <div className="xfer-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)', fontSize: 'var(--text-sm)' }}>
            {deviceName(device) || 'Removed device'}
          </span>
          {device?.ip && !isCloudDevice(device) && <span className="ip-chip" style={{ fontSize: '11px' }}>{device.ip}</span>}
          {isCloudDevice(device) && (state.lan
            ? <span className="badge badge-neutral" style={{ fontSize: 10 }}>local network, direct to display</span>
            : <span className="badge badge-neutral" style={{ fontSize: 10 }}>encrypted, direct to display</span>)}
        </div>
      </div>
      <TransferStatus state={state} onCancel={onCancel} onRetry={onRetry} />
    </div>
  );
}

function StepBadge({ n, active, done }) {
  return (
    <div
      style={{
        width: 26,
        height: 26,
        borderRadius: 'var(--radius-full)',
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: '12px',
        fontWeight: 'var(--weight-bold)',
        background: done ? 'var(--success)' : active ? 'var(--accent)' : 'var(--bg-elevated)',
        color: done || active ? '#ffffff' : 'var(--text-muted)',
        transition: 'all var(--transition-fast)',
      }}
    >
      {done ? <Check size={14} strokeWidth={2.5} /> : n}
    </div>
  );
}
