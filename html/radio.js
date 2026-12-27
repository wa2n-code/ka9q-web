//
// G0ORX WebSDR using ka9q-radio uddated March 16, 2025 02:44Z WA2N WA2ZKD
//
//
//'use strict'; kills save to local storage with Max Hold among other things
      var ssrc;
      var page_title;
      var band;
      let arr_low;
      let ws = null; // Declare WebSocket as a global variable
      // Heartbeat/watchdog for detecting silent-but-open websocket (server stuck)
      let _lastWsMsgTs = 0;
      let _wsHeartbeatWatchdog = null;
      const WS_HEARTBEAT_TIMEOUT_MS = 3000; // force reconnect if no messages for 3s
      // QuickBW debug overlay state
      let cwDebug = { lastSent: null, lastAck: null, wsState: -1 };
      // Simple in-file flag to enable/disable the on-screen debug overlay (non-persistent)
      const CW_DEBUG_OVERLAY = false; // set to true to enable overlay during debugging
      // Milliseconds to stagger paired control sends (mode then frequency)
      const COMMAND_SEND_SPACING_MS = 50;
      // Milliseconds to delay sending the client's displayed frequency after
      // a mode change. Previously adjustable; removed in favor of single mode send.
      // pending filter edges to send once websocket opens
      let pendingFilterEdges = null;
      window.filterEdgeDragEnabled = false;
      window.toggleFilterEdgeDrag = function toggleFilterEdgeDrag() {
        window.filterEdgeDragEnabled = !window.filterEdgeDragEnabled;
        const button = document.getElementById('filter_drag_button');
        if (!button) return;
        button.setAttribute('aria-pressed', String(window.filterEdgeDragEnabled));
        button.style.opacity = window.filterEdgeDragEnabled ? '' : '0.6';
        button.title = window.filterEdgeDragEnabled
          ? 'Filter edge dragging is enabled'
          : 'Enable Drag before dragging a filter edge on the spectrum';
      };
      let zoomTableSize = null; // Global variable to store the zoom table size
      var spectrum;
      let binWidthHz = 20001; // Change from 20000 Hz per bin fixes the zoom = 1 issue on load.  Must be different than a table entry!  WDR 7-3-2025
      var centerHz = 10000000; // center frequency
      var frequencyHz = 10000000; // tuned frequency
      var lowHz=0;
      var highHz=32400000;

      // Variable to store the actual backend frequency as reported by the server
      var backendFrequencyHz = 0;
      var backendFreqSeen = false;
      // Server-provided post-detection audio/CW shift (Hz)
      var shiftHz = 0;
      var backendShiftSeen = false;

      // Decode a ka9q-radio status.c big-endian leading-zero-suppressed IEEE-754 double TLV.
      function decodeTlvDouble(view, offset, len) {
        if (len === 0) return 0.0;
        const buf = new ArrayBuffer(8);
        const u8 = new Uint8Array(buf);
        const pad = Math.max(0, 8 - len);
        for (let k = 0; k < len && (pad + k) < 8; k++) {
          u8[pad + k] = view.getUint8(offset + k);
        }
        return new DataView(buf).getFloat64(0, false);
      }

      // Decode a ka9q-radio status.c big-endian leading-zero-suppressed IEEE-754 float TLV.
      function decodeTlvFloat(view, offset, len) {
        if (len === 0) return 0.0;
        const buf = new ArrayBuffer(4);
        const u8 = new Uint8Array(buf);
        const pad = Math.max(0, 4 - len);
        for (let k = 0; k < len && (pad + k) < 4; k++) {
          u8[pad + k] = view.getUint8(offset + k);
        }
        return new DataView(buf).getFloat32(0, false);
      }

      function createCWDebugOverlay() {
        try {
          if (!CW_DEBUG_OVERLAY) return; // suppressed by in-file flag
          if (document.getElementById('cw_debug_overlay')) return;
          const d = document.createElement('div');
          d.id = 'cw_debug_overlay';
          d.style.position = 'fixed';
          d.style.right = '8px';
          d.style.bottom = '8px';
          d.style.zIndex = 9999;
          d.style.background = 'rgba(0,0,0,0.7)';
          d.style.color = '#0f0';
          d.style.fontFamily = 'monospace';
          d.style.fontSize = '12px';
          d.style.padding = '6px 8px';
          d.style.borderRadius = '6px';
          d.style.maxWidth = '320px';
          d.style.whiteSpace = 'pre-wrap';
          d.style.pointerEvents = 'none';
          d.textContent = 'CW Debug overlay initializing...';
          document.body.appendChild(d);
        } catch (e) { /* ignore */ }
      }

      function updateCWDebugOverlay() {
        try {
          if (!CW_DEBUG_OVERLAY) return;
          const d = document.getElementById('cw_debug_overlay');
          if (!d) return;
          const s = cwDebug.lastSent ? `${cwDebug.lastSent.low}:${cwDebug.lastSent.high} @ ${new Date(cwDebug.lastSent.time).toLocaleTimeString()}` : 'none';
          const a = cwDebug.lastAck ? `${cwDebug.lastAck.low}:${cwDebug.lastAck.high} @ ${new Date(cwDebug.lastAck.time).toLocaleTimeString()}` : 'none';
          const wsst = (ws && ws.readyState != null) ? ws.readyState : cwDebug.wsState;
          d.textContent = `ws:${wsst}\nlastSent: ${s}\nlastAck:  ${a}`;
        } catch (e) {}
      }
      // Generic throttled/coalesced control sender to avoid overloading WS/backend
      // Use `sendControl(type, msg)` to send control messages; spacing is global-only.
      (function(){
        const DEFAULT_CONTROL_MIN_MS = 150; // default per-type min interval
        // Global minimum spacing between ANY control send (ms). Editable at runtime.
        let minGlobalIntervalMs = 50;
        // Timestamp (ms) of last control send (any type)
        let lastGlobalSend = 0;
        // control send debug helper removed (temporary traces cleaned up)
        window.setControlGlobalInterval = function(ms) { minGlobalIntervalMs = Math.max(0, Number(ms) || 0); console.info('minGlobalIntervalMs=', minGlobalIntervalMs); };
        const _controlState = {
          lastSend: new Map(),   // type -> timestamp
          // lastMsg: type -> last message string sent
          lastMsg: new Map(),
          // pending: type -> Array of { msg, when } (FIFO queue)
          pending:  new Map(),   // type -> [ { msg, when }, ... ]
          timers:   new Map()    // type -> timer id
        };

        window.resetControlState = function() {
          _controlState.lastMsg.clear();
        };

        function _flushControl(type) {
          const queue = _controlState.pending.get(type);
          if (!queue || queue.length === 0) return;
          const t = _controlState.timers.get(type);
          if (t) { clearTimeout(t); _controlState.timers.delete(type); }

          // Enforce global spacing before sending any queued item
          const now = Date.now();
          const sinceGlobal = now - (lastGlobalSend || 0);
          if (sinceGlobal < minGlobalIntervalMs) {
            const wait = Math.max(1, minGlobalIntervalMs - sinceGlobal);
            if (!_controlState.timers.has(type)) {
              _controlState.timers.set(type, setTimeout(() => _flushControl(type), wait));
            }
            return;
          }

          // Pop the oldest queued item (FIFO)
          const item = queue.shift();
          if (queue.length === 0) _controlState.pending.delete(type);
          else _controlState.pending.set(type, queue);
          const rawMsg = item.msg;

          // If the pending drag/coalesced message matches the most recently-sent message, skip
          try {
            if (type === 'freq' || type === 'edges') {
              const lastMsg = _controlState.lastMsg.get(type);
              if (lastMsg && lastMsg === rawMsg) {
                if (_controlState.pending.has(type) && !_controlState.timers.has(type)) {
                  _controlState.timers.set(type, setTimeout(() => _flushControl(type), minGlobalIntervalMs));
                }
                return;
              }
            }
          } catch (e) {}

          if (ws && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(rawMsg);
              try { _controlState.lastMsg.set(type, rawMsg); } catch (e) {}
              const sentAt = Date.now();
              _controlState.lastSend.set(type, sentAt);
              lastGlobalSend = sentAt;
            } catch (e) {
              console.warn('sendControl flush failed for', type, e);
              // requeue at front and retry later
              const q = _controlState.pending.get(type) || [];
              q.unshift({ msg: rawMsg, when: Date.now() });
              _controlState.pending.set(type, q);
              if (!_controlState.timers.has(type)) {
                _controlState.timers.set(type, setTimeout(() => _flushControl(type), DEFAULT_CONTROL_MIN_MS));
              }
              return;
            }

            // If more items remain, schedule next send after global interval
            if (_controlState.pending.has(type) && !_controlState.timers.has(type)) {
              _controlState.timers.set(type, setTimeout(() => _flushControl(type), minGlobalIntervalMs));
            }
          } else {
            // keep pending until ws opens
          }
        }

        window.sendControl = function sendControl(type, msg/*, minIntervalMs - ignored, use global */) {
          // Per-type minInterval is deprecated; use global spacing instead
          const minIntervalMs = minGlobalIntervalMs;
          const rawMsg = msg;
          const now = Date.now();
          const sinceGlobal = now - (lastGlobalSend || 0);
          if (sinceGlobal >= minIntervalMs) {
            // immediate send
            if (ws && ws.readyState === WebSocket.OPEN) {
              try {
                  ws.send(rawMsg);
                  try { _controlState.lastMsg.set(type, rawMsg); } catch (e) {}
                  _controlState.lastSend.set(type, now);
                  lastGlobalSend = now;
                  // If there are queued items for this type, handle scheduling.
                  try {
                    const q = _controlState.pending.get(type);
                    if (q && q.length > 0) {
                      // For frequency and filter-edge changes, keep only the most
                      // recent queued value so older pending sends don't override
                      // the just-sent setting. Other types remain FIFO.
                      if (type === 'freq' || type === 'edges') {
                        _controlState.pending.delete(type);
                        const tt = _controlState.timers.get(type);
                        if (tt) { clearTimeout(tt); _controlState.timers.delete(type); }
                      } else if (!_controlState.timers.has(type)) {
                        _controlState.timers.set(type, setTimeout(() => _flushControl(type), minIntervalMs));
                      }
                    }
                  } catch (e) {}
                  return;
                } catch (e) {
                  console.warn('sendControl immediate ws.send failed', e);
                  // fallthrough to coalesce
                }
            }
            // ws not open or fallback: queue as pending with timestamp
            try {
              let q = _controlState.pending.get(type) || [];
              if (type === 'freq' || type === 'edges') {
                // For frequency and filter-edge changes, only keep the most recent queued value
                q = [{ msg: rawMsg, when: now }];
              } else {
                q.push({ msg: rawMsg, when: now });
              }
              _controlState.pending.set(type, q);
              
              if (!_controlState.timers.has(type)) {
                const wait = Math.max(1, minIntervalMs - sinceGlobal);
                _controlState.timers.set(type, setTimeout(() => _flushControl(type), wait));
              }
            } catch (e) { console.debug('[radio.js] enqueue failed', e); }
            return;
          }
          // enqueue pending message and schedule flush
          try {
            let q = _controlState.pending.get(type) || [];
            if (type === 'freq' || type === 'edges') {
              q = [{ msg: rawMsg, when: now }];
            } else {
              q.push({ msg: rawMsg, when: now });
            }
            _controlState.pending.set(type, q);
            if (!_controlState.timers.has(type)) {
              const wait = Math.max(1, minIntervalMs - sinceGlobal);
              _controlState.timers.set(type, setTimeout(() => _flushControl(type), wait));
            }
          } catch (e) { console.debug('[radio.js] enqueue failed', e); }
        };
      })();

      // Update the CW-mode carrier offset marker based on the tuned frequency.
      function updateCWMarker() {
        try {
          if (typeof spectrum === 'undefined' || !spectrum) return;
          const modeEl = document.getElementById('mode');
          const mode = modeEl ? (modeEl.value || '').toLowerCase() : '';
          if ((mode === 'cwu' || mode === 'cwl') && Number.isFinite(shiftHz) && Math.abs(shiftHz) > 1.0) {
            const tuned = (spectrum && Number.isFinite(spectrum.frequency) && spectrum.frequency !== 0)
              ? spectrum.frequency
              : (frequencyHz || 0);
            if (tuned && Number.isFinite(tuned) && tuned !== 0) {
              spectrum.backendMarkerHz = tuned - shiftHz;
              spectrum.backendMarkerActive = true;
              return;
            }
          }
          spectrum.backendMarkerActive = false;
          spectrum.backendMarkerHz = null;
        } catch (e) { /* ignore */ }
      }
  let binCount = 1620;
  let spanHz = binCount * binWidthHz;
  // Spectrum poll interval in milliseconds (client-side default)
  var spectrumPoll = 100;
      // Spectrum averaging value (separate from FFT averaging)
      let spectrum_average = 10; // default 10, synced with #spectrum_average_input
      var counter = 0;
      var filter_low = -5000;
      var filter_high = 5000;
      var power = -120;
      var gps_time = 0;
      var input_samples = 0;
      var input_samprate = 0;
      var noise_bw = 0;
      var rf_gain = 0;
      var rf_atten = 0;
      var rf_level_cal = 0;
      var rf_agc = 0;
      var if_power = 0;
      var ad_over = 0;
      var samples_since_over = 0;
      var filter_drops = 0;
      var output_errors = 0n;
      var noise_density_spectrum = 0;
      var noise_density_audio = 0;
      var blocks_since_last_poll = 0;
      var last_poll = -1;
      //const webpage_version = "2.72";
      var webserver_version = "";
      var player = new PCMPlayer({
        encoding: '16bitInt',
        channels: 1,
        sampleRate: 12000,
        flushingTime: 50
        });
      var initialAudioStartPending = true;
      var audioStartupGeneration = 0;

      function updateAudioPlaybackStatus() {
        const status = document.getElementById('audiospan');
        const button = document.getElementById('audio_button');
        if (status && button) {
          status.textContent = button.value === 'STOP' && player && player.audioCtx &&
            player.audioCtx.state === 'suspended'
            ? 'Audio is blocked by the browser. Click or press a key to enable sound.'
            : '';
        }
        window.ka9qCwDecoder?.syncAudio();
      }

      function watchAudioContext() {
        if (player && player.audioCtx) {
          player.audioCtx.addEventListener('statechange', updateAudioPlaybackStatus);
          window.ka9qAudioOutput?.bindContext(player.audioCtx);
        }
        document.getElementById('toggleRecording').textContent = 'Record';
        updateAudioPlaybackStatus();
      }

      function resumeAudioOnInteraction() {
        const button = document.getElementById('audio_button');
        if (button && button.value === 'STOP' && player && player.audioCtx &&
            player.audioCtx.state === 'suspended') {
          player.audioCtx.resume().catch(error => console.warn('Unable to resume audio:', error));
        }
      }

      watchAudioContext();
      document.addEventListener('pointerdown', resumeAudioOnInteraction);
      document.addEventListener('keydown', resumeAudioOnInteraction);
      try { if (typeof applySavedPanner === 'function') applySavedPanner(); } catch (e) {}

      // Backend-reported PCM metadata. Prefer these values over GUI mode guesses.
      let backendOutputSampleRate = null;
      let backendOutputChannels = null;
      let backendOutputEncoding = null;
      let backendOutputMetadataSeen = false;
      // Backend-reported FILTER2 index (0=off, 1-4 = 20/40/60/80ms), set via mode presets
      let backendFilter2 = null;

      function getModeBasedPcmConfig() {
        let modeEl = document.getElementById('mode');
        let currentMode = modeEl ? (modeEl.value || '').toLowerCase() : 'am';
        return {
          sampleRate: (currentMode === 'fm') ? 24000 : 12000,
          channels: (currentMode === 'iq') ? 2 : 1
        };
      }

      function getPcmPlaybackConfig() {
        if (backendOutputMetadataSeen &&
            Number.isFinite(backendOutputSampleRate) && backendOutputSampleRate > 0 &&
            Number.isFinite(backendOutputChannels) && backendOutputChannels > 0) {
          return {
            sampleRate: backendOutputSampleRate,
            channels: backendOutputChannels
          };
        }
        return getModeBasedPcmConfig();
      }

      function ensurePcmPlayer() {
        const pcmCheckbox = document.getElementById('pcm_checkbox');
        const usePcm = !!(pcmCheckbox && pcmCheckbox.checked);
        const config = getPcmPlaybackConfig();
        if (typeof spectrum !== 'undefined' && spectrum) {
          spectrum.outputSampleRate = config.sampleRate;
        }
        if (!usePcm) return;

        const needsRecreate = (!player || !player.audioCtx || player.audioCtx.state === 'closed' ||
          !player.option || player.option.encoding !== '16bitInt' ||
          Number(player.option.channels) !== Number(config.channels) ||
          Number(player.option.sampleRate) !== Number(config.sampleRate));

        if (needsRecreate) {
          try { if (player && typeof player.destroy === 'function') player.destroy(); } catch (e) {}
          player = new PCMPlayer({
            encoding: '16bitInt',
            channels: config.channels,
            sampleRate: config.sampleRate,
            flushingTime: 50
          });
          watchAudioContext();
          try { if (typeof applySavedPanner === 'function') applySavedPanner(); } catch (e) {}
          try {
            const volumeSlider = document.getElementById('volume_control');
            if (volumeSlider) setPlayerVolume(volumeSlider.value);
          } catch (e) {}
        } else if (player.audioCtx && player.audioCtx.state === 'suspended') {
          try { player.resume(); } catch (e) {}
        }
      }

      // Opus decoder state
      let opusDecoder = null;
      let opusDecoderReady = false;
      let opusDecoderInitialization = null;
      // Keep the user-mode USB priming workaround switchable for A/B testing.
      const ENABLE_USERMODE_USB_PRIME = true;

      async function initOpusDecoder() {
        if (opusDecoderReady) return true;
        if (opusDecoderInitialization) return opusDecoderInitialization;
        const initialization = (async () => {
          let decoder;
          try {
            decoder = new window["opus-decoder"].OpusDecoder();
            opusDecoder = decoder;
            await decoder.ready;
            if (opusDecoder !== decoder) return false;
            opusDecoderReady = true;
            return true;
          } catch(e) {
            console.error('Failed to initialize Opus decoder:', e);
            if (opusDecoder === decoder) opusDecoder = null;
            return false;
          }
        })();
        opusDecoderInitialization = initialization;
        initialization.then(() => {
          if (opusDecoderInitialization === initialization) opusDecoderInitialization = null;
        });
        return initialization;
      }

      function destroyOpusDecoder() {
        if (opusDecoder) {
          try { opusDecoder.free(); } catch(e) {}
          opusDecoder = null;
          opusDecoderReady = false;
          opusDecoderInitialization = null;
        }
      }
// (diagnostics removed)
      // Ensure player volume matches slider after creation. Defer if DOM not ready.
      const volumeSliderInit = document.getElementById('volume_control');
      if (volumeSliderInit) {
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', function() { setPlayerVolume(volumeSliderInit.value); }, { once: true });
        } else {
          setPlayerVolume(volumeSliderInit.value);
        }
      }

      

      var pending_range_update = false;
      var target_frequency = frequencyHz;
      var target_center = centerHz;
      var target_preset = "am";
      var target_zoom_level = 14;
      var switchModesByFrequency = false;
      // If the user manually types or clicks Set, avoid automatic mode switching
      let userTypedFreq = false;
      let userTypedFreqTimer = null;
      var autoscaleMode = "on"; // "off" (manual only), "on" (auto on events), "auto" (continuous averaging)
      var enableBandEdges = false;
      // pending spectrum average to send once websocket opens
      var pendingSpectrumAverage = null;
      // pending window prefs to send once websocket opens
      var pendingWindowPrefs = null;

      /** @type {number} */
      window.skipWaterfallLines = 0; // Set to how many lines to skip drawing waterfall (0 = none)

// QuickBW preset storage: holds lower/upper offsets (Hz) from current frequency
let quickBWPreset = { lowerOffset: 300, upperOffset: 700 };
// QuickBW runtime state: whether active and stored previous edges for restore
let quickBWActive = false;
let quickBWPrevEdges = null; // { low: number, high: number }
// Suppress automatic sends when programmatically changing filter edge inputs
let suppressEdgeAutoSend = false;
// Keep Frequency Centered (KFC): when true, left-click frequency selection will
// also send a zoom-center command so the tuned frequency is placed in the
// center of the spectrum.
// Expose Keep Frequency Centered on `window` so other modules (spectrum.js)
// can read it. Default false.
window.keepFreqCentered = false;
function loadQuickBWPreset() {
  try {
    const v = (localStorage.getItem && localStorage.getItem('QuickBWPreset'));
    if (v) {
      try {
        quickBWPreset = JSON.parse(v);
      } catch (e) {
        console.warn('Failed to parse QuickBWPreset, using defaults');
      }
    }
  } catch (e) {
    console.warn('Failed to access localStorage for QuickBWPreset, using defaults');
  }
}
function saveQuickBWPreset() {
  try { localStorage.setItem('QuickBWPreset', JSON.stringify(quickBWPreset)); } catch (e) {}
  console.log('Saved QuickBWPreset:', quickBWPreset);
}

// Update QuickBW button enabled/disabled state based on current mode
function updateQuickBWButtonState() {
  try {
    const btn = document.getElementById('cw_instant_button');
    const modeEl = document.getElementById('mode');
    if (!btn || !modeEl) return;
    const m = (modeEl.value || '').toLowerCase();
    if (m === 'usb' || m === 'lsb') {
      btn.removeAttribute('disabled');
      btn.style.opacity = '';
    } else {
      // If mode no longer supports QuickBW but it was active, deactivate and restore edges
      if (quickBWActive) {
        try { applyQuickBW(); } catch (e) {}
      }
      btn.setAttribute('disabled', 'disabled');
      btn.style.opacity = '0.6';
    }
    // Reflect active state visually (bold when active)
    if (quickBWActive) {
      btn.style.fontWeight = 'bold';
      btn.title = 'Restore previous filter bandwidth';
    } else {
      btn.style.fontWeight = '';
      btn.title = 'Apply alternate filter bandwidth';
    }
  } catch (e) {}
}

// Apply QuickBW preset: set filter input boxes and send edges to backend
function applyQuickBW() {
  const lowEl = document.getElementById('filterLowInput');
  const highEl = document.getElementById('filterHighInput');
  const modeEl = document.getElementById('mode');
  if (!lowEl || !highEl || !modeEl) return;
  const m = (modeEl.value || '').toLowerCase();
  if (!(m === 'usb' || m === 'lsb')) return;
  const lowerOffset = Number(quickBWPreset.lowerOffset) || 300;
  const upperOffset = Number(quickBWPreset.upperOffset) || 700;
  // Toggle behavior: if already active, restore previous edges; otherwise save current and apply offsets
  if (quickBWActive) {
    // restore
    if (quickBWPrevEdges) {
      suppressEdgeAutoSend = true;
      lowEl.value = quickBWPrevEdges.low;
      highEl.value = quickBWPrevEdges.high;
      suppressEdgeAutoSend = false;
      quickBWPrevEdges = null;
    }
    quickBWActive = false;
    updateQuickBWButtonState();
    sendFilterEdges();
    return;
  }

  // Save current edges for later restore
  quickBWPrevEdges = { low: lowEl.value, high: highEl.value };

  let lowVal, highVal;
  if (m === 'usb') {
    // USB: add offsets (positive)
    lowVal = Math.min(lowerOffset, upperOffset);
    highVal = Math.max(lowerOffset, upperOffset);
  } else {
    // LSB: subtract offsets (negative)
    lowVal = -Math.max(upperOffset, lowerOffset);
    highVal = -Math.min(upperOffset, lowerOffset);
  }

  // Programmatic change without marking manual-dirty
  suppressEdgeAutoSend = true;
  lowEl.value = lowVal;
  highEl.value = highVal;
  suppressEdgeAutoSend = false;

  quickBWActive = true;
  updateQuickBWButtonState();
  // Send to backend
  sendFilterEdges();
}

// Apply a standard SDR passband preset from #passband_preset.
// SSB presets use a 50 Hz carrier-side low edge (+50..+H for USB, -H..-50 for LSB);
// CW and AM presets are symmetric around 0 Hz (-W/2..+W/2) per ka9q-radio conventions.
function applyPassbandPreset(spec) {
  if (!spec || typeof spec !== 'string') return;
  const parts = spec.split(':');
  if (parts.length !== 2) return;
  const group = parts[0];
  const hz = Number(parts[1]);
  if (!Number.isFinite(hz) || hz <= 0) return;

  const lowEl = document.getElementById('filterLowInput');
  const highEl = document.getElementById('filterHighInput');
  const modeEl = document.getElementById('mode');
  if (!lowEl || !highEl) return;

  const m = modeEl ? (modeEl.value || '').toLowerCase() : '';
  let lowVal, highVal;
  if (group === 'ssb') {
    const lowCarrierEdge = 50;
    if (m === 'lsb' || m === 'wlsb' || m === 'cwl') {
      lowVal = -Math.round(hz);
      highVal = -lowCarrierEdge;
    } else {
      lowVal = lowCarrierEdge;
      highVal = Math.round(hz);
    }
  } else {
    // CW and AM are symmetric around 0 Hz in ka9q-radio
    const half = Math.round(hz / 2);
    lowVal = -half;
    highVal = half;
  }

  suppressEdgeAutoSend = true;
  lowEl.value = lowVal;
  highEl.value = highVal;
  suppressEdgeAutoSend = false;

  if (quickBWActive) {
    quickBWActive = false;
    quickBWPrevEdges = null;
    updateQuickBWButtonState();
  }
  sendFilterEdges(true);
}

// Keep #passband_preset in sync with settled backend filter edges (falls back to
// "Presets" when custom edges are active so any preset can always be re-selected).
function syncPassbandPresetUI(lowVal, highVal) {
  try {
    const sel = document.getElementById('passband_preset');
    if (!sel || document.activeElement === sel) return;
    let match = '';
    if (lowVal === 50 && highVal > 50) {
      match = 'ssb:' + String(highVal);
    } else if (highVal === -50 && lowVal < -50) {
      match = 'ssb:' + String(-lowVal);
    } else if (lowVal < 0 && highVal === -lowVal) {
      const width = highVal * 2;
      const modeEl = document.getElementById('mode');
      const m = modeEl ? (modeEl.value || '').toLowerCase() : '';
      const cwCandidate = 'cw:' + String(width);
      const amCandidate = 'am:' + String(width);
      const preferAM = (m === 'am' || m === 'sam' || m === 'fm' || m === 'iq' || m === 'isb');
      const first = preferAM ? amCandidate : cwCandidate;
      const second = preferAM ? cwCandidate : amCandidate;
      if (sel.querySelector(`option[value="${first}"]`)) match = first;
      else if (sel.querySelector(`option[value="${second}"]`)) match = second;
    }
    if (match && !sel.querySelector(`option[value="${match}"]`)) match = '';
    if (sel.value !== match) sel.value = match;
  } catch (e) {}
}

// Audio rates available in Advanced Controls. The dropdown reflects the
// current rate reported by the backend.
const SAMPLE_RATES = [8000, 12000, 16000, 24000, 48000];
let sampleRateManuallySet = false;

function defaultSampleRateForMode(mode) {
  switch ((mode || '').toLowerCase()) {
    case 'fm':
      return 24000;
    case 'iq':
      return 48000;
    default:
      return 12000;
  }
}

// Reflect the backend-reported current sample rate in the dropdown value
// (so it shows highlighted/selected) and in its tooltip. Skip writes while
// the user has the dropdown focused/open, or when nothing actually changed,
// to avoid visible flicker from frequent status-packet updates.
function updateSampRateUI() {
  try {
    const sel = document.getElementById('samprate_select');
    const rate = (typeof backendOutputSampleRate === 'number' && backendOutputSampleRate > 0) ? backendOutputSampleRate : null;
    if (!sel || !rate || SAMPLE_RATES.indexOf(rate) === -1) return;
    if (document.activeElement !== sel) {
      const rateStr = String(rate);
      if (sel.value !== rateStr) sel.value = rateStr;
      const newTitle = 'Audio sample rate: ' + (rate / 1000) + ' kHz';
      if (sel.title !== newTitle) sel.title = newTitle;
    }
  } catch (e) { /* ignore */ }
}

function sendSampleRate(rate) {
  const r = Number(rate);
  if (!Number.isFinite(r) || SAMPLE_RATES.indexOf(r) === -1) return;
  try {
    const sel = document.getElementById('samprate_select');
    if (sel) sel.title = 'Audio sample rate: ' + (r / 1000) + ' kHz';
  } catch (e) { /* ignore */ }
  try { sendControl('samprate', 'Y:' + r); } catch (e) { console.warn('Failed to send sample rate', e); }
}

// Clamp filter edges so they stay within +/- rate/2 (Nyquist) of a newly
// selected sample rate, updating the input boxes and resending edges if changed.
function clampFilterEdgesToRate(rate) {
  try {
    const lowEl = document.getElementById('filterLowInput');
    const highEl = document.getElementById('filterHighInput');
    if (!lowEl || !highEl) return;
    const nyquist = Number(rate) / 2;
    if (!Number.isFinite(nyquist) || nyquist <= 0) return;
    let low = parseFloat(lowEl.value);
    let high = parseFloat(highEl.value);
    let changed = false;
    if (Number.isFinite(high) && high > nyquist) { high = nyquist; highEl.value = high; changed = true; }
    if (Number.isFinite(low) && low < -nyquist) { low = -nyquist; lowEl.value = low; changed = true; }
    if (changed) {
      try { updateEdgeButtonState(); } catch (e) {}
      try { sendFilterEdges(); } catch (e) {}
    }
  } catch (e) { /* ignore */ }
}

// Apply the mode-appropriate default sample rate; called from setMode() so the
// backend rate follows the demodulator mode automatically. Skips the rate
// change once the user has manually chosen a rate, but always re-clamps the
// filter edges to whichever rate (manual or default) is now in effect.
function applySampleRateForMode(mode) {
  const sel = document.getElementById('samprate_select');
  let rate;
  if (sampleRateManuallySet) {
    rate = sel ? Number(sel.value) : defaultSampleRateForMode(mode);
  } else {
    rate = defaultSampleRateForMode(mode);
    if (sel) sel.value = String(rate);
    sendSampleRate(rate);
  }
  clampFilterEdgesToRate(rate);
}

// Filter2 (secondary sharper post-filter) control: dropdown of index values
// 0 (off) through 10 (blocks), sent as-is to the backend. Reflects the
// backend-reported current index (backendFilter2), which typically changes
// as a side effect of mode/preset changes. Labels are index * block time,
// where block time = FILTER_BLOCKSIZE / INPUT_SAMPRATE (from status data).
const FILTER2_MAX_INDEX = 10;
let filterBlocksize = 0;
const FILTER2_LABELS = {};
let filter2LabelsKey = '';

function rebuildFilter2Labels() {
  const bt = (input_samprate > 0 && filterBlocksize > 0)
    ? (Number(filterBlocksize) / Number(input_samprate)) * 1000 : 0; // ms
  const key = bt + '';
  const sel = document.getElementById('filter2_select');
  if (key === filter2LabelsKey && (!sel || sel.options.length > FILTER2_MAX_INDEX)) return;
  filter2LabelsKey = key;
  FILTER2_LABELS[0] = 'Off';
  for (let n = 1; n <= FILTER2_MAX_INDEX; n++) {
    FILTER2_LABELS[n] = bt > 0 ? (+(n * bt).toFixed(2)) + 'ms' : n + ' blk';
  }
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = '';
  for (let n = 0; n <= FILTER2_MAX_INDEX; n++) {
    const o = document.createElement('option');
    o.value = String(n);
    o.textContent = FILTER2_LABELS[n];
    sel.appendChild(o);
  }
  sel.value = cur;
}
rebuildFilter2Labels();
document.addEventListener('DOMContentLoaded', rebuildFilter2Labels);
function updateFilter2UI() {
  try {
    const sel = document.getElementById('filter2_select');
    if (!sel || !Number.isFinite(backendFilter2) || !(backendFilter2 in FILTER2_LABELS)) return;
    if (document.activeElement !== sel) {
      const idxStr = String(backendFilter2);
      if (sel.value !== idxStr) sel.value = idxStr;
      const newTitle = 'Secondary (sharper) post-filter: ' + FILTER2_LABELS[backendFilter2];
      if (sel.title !== newTitle) sel.title = newTitle;
    }
  } catch (e) { /* ignore */ }
}

function sendFilter2(idx) {
  const i = Number(idx);
  if (!Number.isFinite(i) || !(i in FILTER2_LABELS)) return;
  try {
    const sel = document.getElementById('filter2_select');
    if (sel) sel.title = 'Secondary (sharper) post-filter: ' + FILTER2_LABELS[i];
  } catch (e) { /* ignore */ }
  try { sendControl('filter2', 'X:' + i); } catch (e) { console.warn('Failed to send filter2', e); }
}

      // Network-to-host helpers (explicit, predictable byte swaps)
      // For this codebase DataView reads explicitly specify endianness where needed.
      // Make ntoh helpers no-ops to avoid double-swapping values.
      function ntohs(v) { return v & 0xFFFF; }
      function ntohl(v) { return v >>> 0; }
      function ntohf(v) { return v; }

      function calcFrequencies() {
        lowHz = centerHz - ((binWidthHz * binCount) / 2);
        highHz = centerHz + ((binWidthHz * binCount) / 2);
        spanHz = binCount * binWidthHz;
      }

      function sendHfdlCommand(command) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        ws.send(`H:${command}`);
        return true;
      }

      function on_ws_open(firstConnection) {
        // get the SSRC
        _lastWsMsgTs = Date.now();
        _lastWsOpenTs = Date.now();
        backendFreqSeen = false;
        backendShiftSeen = false;
        window.ka9qNotches?.resetReceiver();
        window.ka9qHfdl?.start();
        try { if (typeof resetControlState === 'function') resetControlState(); } catch (e) {}
        if (ws && ws.readyState === WebSocket.OPEN) {
          window.ka9qAgc?.connect(ws);
          /* Always force a known spectrum state on connect.
             1) Stop first to clear any stale server-side spectrum flags.
             2) Start only when UI state is run (not manually or visibility paused). */
          try { ws.send("S:STOP"); } catch (e) { console.warn('Failed to send S:STOP:', e); }
          try {
            const ph = document.getElementById('pause-spectrum-hidden');
            if (ph) spectrum.autoPausedByVisibility = Boolean(ph.checked && document.visibilityState === 'hidden');
          } catch (e) {}
          if (!spectrum.isStreamingPaused()) {
            try { setTimeout(() => { if (ws && ws.readyState === WebSocket.OPEN && !spectrum.isStreamingPaused()) ws.send("S:"); }, 80); } catch (e) { console.warn('Failed to send S:', e); }
          }
        }
        // Capture current UI / saved state and send immediately; sendControl()
        // enforces 50 ms global spacing and the server holds off dummy init_control()
        // status until our initial F: arrives and is tag-confirmed by radiod.
        try {
          const modeEl = document.getElementById('mode');
          const freqEl = document.getElementById('freq');
          const zoomEl = document.getElementById('zoom_level');
          const _savedPreset = window.localStorage ? localStorage.getItem('preset') : null;
          const modeToSend = _savedPreset || (modeEl && modeEl.value) || target_preset || 'am';
          if (_savedPreset && modeEl && modeEl.value !== _savedPreset) { modeEl.value = _savedPreset; }
          const freqToSend = (freqEl && freqEl.value) ? parseFloat(freqEl.value) : (target_frequency/1000.0);
          const zoomToSend = (zoomEl && zoomEl.value) ? zoomEl.value : (target_zoom_level || 6);
          try { sendControl('mode', 'M:' + modeToSend); } catch (e) { console.warn('Immediate mode send failed', e); }
          try { applySavedCWShiftIfCW(modeToSend); } catch (e) { console.warn('Immediate saved CW shift send failed', e); }
          if (!isNaN(freqToSend)) {
            spectrum.setFrequency(1000.0 * Number(freqToSend));
            try { sendControl('freq', 'F:' + Number(freqToSend).toFixed(3)); } catch (e) {}
            try { sendControl('zoom', 'Z:' + String(zoomToSend)); } catch (e) {}
            try { sendControl('zoom_center', 'Z:c:' + Number(freqToSend).toFixed(3)); } catch (e) {}
          } else {
            try { sendControl('zoom', 'Z:' + String(zoomToSend)); } catch (e) {}
          }
        } catch (e) { console.warn('Failed to read UI state for reconnect sends', e); }
        window.ka9qCwDecoder?.syncMode();
        window.ka9qCwDecoder?.resetStream();
        window.ka9qNotches?.syncMode();
        updateCWMarker();
        // If audio was running prior to reconnect, restart it after initial
        // mode/frequency commands have been sent so backend audio follows.
        try {
          const btn = document.getElementById("audio_button");
          if (!firstConnection && btn && btn.value === "STOP") {
            const reconnectSocket = ws;
            setTimeout(() => {
              try {
                if (btn.value !== "STOP" || ws !== reconnectSocket || ws.readyState !== WebSocket.OPEN) return;
                try { sendControl('audio', "A:STOP:" + ssrc.toString(), 50); } catch (e) {}
                const usePcm = document.getElementById('pcm_checkbox') && document.getElementById('pcm_checkbox').checked;
                setTimeout(async () => {
                  try {
                    const modeEl = document.getElementById('mode');
                    const savedPreset = (window.localStorage) ? localStorage.getItem('preset') : null;
                    const modeToReassert = savedPreset || (modeEl ? (modeEl.value || 'am') : 'am');
                    await prepareAudioStartupMode(modeToReassert);
                    if (btn.value !== "STOP" || ws !== reconnectSocket || ws.readyState !== WebSocket.OPEN) return;
                    if (usePcm) {
                      try { sendControl('audio', "O:PCM:" + ssrc.toString(), 50); } catch (e) {}
                      try { sendControl('audio', "A:START:" + ssrc.toString(), 50); } catch (e) {}
                    } else {
                      if (!await initOpusDecoder()) return;
                      if (btn.value !== "STOP" || ws !== reconnectSocket || ws.readyState !== WebSocket.OPEN) return;
                      try { sendControl('audio', "O:OPUS:" + ssrc.toString(), 50); } catch (e) {}
                      try { sendControl('audio', "A:START:" + ssrc.toString(), 50); } catch (e) {}
                    }
                  } catch (e) {}
                }, 150);
              } catch (e) {}
            }, 300);
          }
        } catch (e) {}
        // start heartbeat watchdog to detect silent-but-open websocket (server stuck)
        try {
          if (_wsHeartbeatWatchdog) clearInterval(_wsHeartbeatWatchdog);
          _wsHeartbeatWatchdog = setInterval(() => {
            try {
              if (ws && ws.readyState === WebSocket.OPEN) {
                const age = Date.now() - _lastWsMsgTs;
                if (age > WS_HEARTBEAT_TIMEOUT_MS) {
                  console.warn('[radio.js] websocket silent for', age, 'ms — forcing reconnect');
                  try { ws.close(); } catch (e) {}
                }
              }
            } catch (e) {}
          }, 1000);
        } catch (e) {}
        fetchZoomTableSize(); // Fetch and store the zoom table size
        // Initialize filter edge inputs based on the target preset
        try {
          const modeEl = document.getElementById('mode');
          const modeForEdges = (modeEl && modeEl.value) ? modeEl.value : target_preset;
          setFilterEdgesForMode(modeForEdges);
        } catch (e) {}
        // Attach listeners so spinner/caret presses auto-send
        try { attachEdgeInputListeners(); } catch (e) {}
        // Push whatever edges are currently visible to backend on each open.
        try { setTimeout(() => { try { sendFilterEdges(); } catch (e) {} }, 90); } catch (e) {}
        // If a filter-edge update was queued while WS was closed, send it now
          try {
            if (pendingFilterEdges && ws && ws.readyState === WebSocket.OPEN) {
            // normalize pending edges
            sendControl('edges', 'e:' + Math.round(pendingFilterEdges.low).toString() + ':' + Math.round(pendingFilterEdges.high).toString());
            cwDebug.lastSent = { low: Math.round(pendingFilterEdges.low), high: Math.round(pendingFilterEdges.high), time: Date.now() };
            cwDebug.wsState = ws.readyState;
            updateCWDebugOverlay();
            pendingFilterEdges = null;
          }
        } catch (e) { console.error('Failed to flush pending filter edges', e); }
        // If a spectrum_average update was queued while WS was closed, or send current default
        try {
          if (pendingSpectrumAverage && ws && ws.readyState === WebSocket.OPEN) {
            // console.log('Flushing queued spectrum average to backend:', pendingSpectrumAverage.val);
            sendControl('spectrum_avg', 'g:' + pendingSpectrumAverage.val.toString());
            pendingSpectrumAverage = null;
          } else if (ws && ws.readyState === WebSocket.OPEN) {
            // Always send current spectrum_average so backend is in sync
            // console.log('Sending current spectrum_average to backend on WS open:', spectrum_average);
            sendControl('spectrum_avg', 'g:' + spectrum_average.toString());
          }
        } catch (e) { console.error('Failed to flush/send spectrum average', e); }
        // Flush queued window prefs if any
        try {
          if (pendingWindowPrefs && ws && ws.readyState === WebSocket.OPEN) {
            sendControl('window', 'w:' + pendingWindowPrefs.t + ':' + (pendingWindowPrefs.p || ''));
            pendingWindowPrefs = null;
          }
        } catch (e) { console.error('Failed to flush/send window prefs', e); }
        // Auto-send of stored spectrum overlap suppressed for testing; use SendOv button to send manually
        // create debug overlay when WS opens
        try { createCWDebugOverlay(); updateCWDebugOverlay(); } catch (e) {}

        // Deferred auto-send of stored spectrum overlap to give backend time to process startup commands
        try {
          setTimeout(() => {
            try {
              let ovVal = null;
              try { ovVal = (window.localStorage) ? localStorage.getItem('spectrumOverlap') : null; } catch (e) { ovVal = null; }
              if (ovVal !== null && ovVal !== '' && ws && ws.readyState === WebSocket.OPEN) {
                try { sendControl('spectrum_overlap', 'v:' + ovVal); /*console.log('Sent deferred spectrum overlap on WS open', ovVal) */} catch (e) { console.warn('Failed to send deferred spectrum overlap on WS open', e); }
              }
            } catch (e) {}
          }, 100);
        } catch (e) {}
      }

      // Send a request to the server to change the spectrum poll interval (milliseconds).
      function sendSpectrumPoll() {
        const elm = document.getElementById('spectrumPollInput');
        if (!elm) return;
        const v = parseInt(elm.value, 10);
        if (isNaN(v) || v <= 0) {
          console.warn('Invalid spectrum poll value', elm.value);
          return;
        }
        spectrumPoll = v;
        try {
          localStorage.setItem('bwPollMs', String(v));
          const pollSel = document.getElementById('bwPollSelect');
          if (pollSel && Array.from(pollSel.options).some(o => Number(o.value) === v)) {
            pollSel.value = String(v);
          }
        } catch (e) {}
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            sendControl('spectrum_poll', 'r:' + v.toString());
            console.log('Sent spectrum poll request:', v);
          } catch (e) {
            console.error('Failed to send spectrum poll:', e);
          }
        } else {
          console.warn('WebSocket not open, cannot send spectrum poll');
        }
      }

      // Send selected window type and parameter to backend via WebSocket
      function sendWindowParameter() {
        const tEl = document.getElementById('windowTypeSelect');
        const pEl = document.getElementById('spectrumShapeInput');
        if (!tEl || !pEl) return;
        const t = tEl.value;
        const p = (pEl.value || '').trim();
        //console.log('sendWindowParameter', t, p);
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            // Format: w:<WINDOW_TYPE>:<PARAM>
            sendControl('window', 'w:' + t + ':' + p);
            // persist selection when sent
            try { saveWindowPrefs(); } catch (e) {}
          } catch (e) { console.error('Failed to send window parameter', e); }
        } else {
          console.warn('WebSocket not open, cannot send window parameter');
          // still persist selection locally
          try { saveWindowPrefs(); } catch (e) {}
        }
      }

      // Send spectrum overlap (float 0 <= x < 1) to backend
      function sendSpectrumOverlap() {
        const el = document.getElementById('spectrumOverlapInput');
        if (!el) return;
        const v = parseFloat(el.value);
        if (!isFinite(v) || v < 0 || v >= 1) {
          console.warn('Invalid spectrum overlap value', el.value);
          return;
        }
        // Format matches console interface: 'v:<float>'
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            sendControl('spectrum_overlap', 'v:' + v.toString());
            try { if (window.localStorage) localStorage.setItem('spectrumOverlap', v.toString()); } catch (e) {}
            //console.log('Sent spectrum overlap', v);
          } catch (e) { console.error('Failed to send spectrum overlap', e); }
        } else {
          console.warn('WebSocket not open, cannot send spectrum overlap');
          try { if (window.localStorage) localStorage.setItem('spectrumOverlap', v.toString()); } catch (e) {}
        }
      }

      const CW_SHIFT_STORAGE_KEY = 'cwShift';

      function isCWMode(mode) {
        const m = (mode || '').toLowerCase();
        return m === 'cwu' || m === 'cwl';
      }

      function getSavedCWShift() {
        try {
          if (!window.localStorage) return null;
          const raw = localStorage.getItem(CW_SHIFT_STORAGE_KEY);
          if (raw === null || raw === '') return null;
          const v = Number(raw);
          return Number.isFinite(v) ? v : null;
        } catch (e) {
          return null;
        }
      }

      function saveCWShift(value) {
        if (!Number.isFinite(value)) return;
        try {
          if (!window.localStorage) return;
          localStorage.setItem(CW_SHIFT_STORAGE_KEY, value.toString());
        } catch (e) { console.warn('Failed to persist CW shift', e); }
      }

      function applySavedCWShiftIfCW(mode) {
        const savedShift = getSavedCWShift();
        if (savedShift === null) return false;
        try {
          const si = document.getElementById('shiftInput');
          if (si && document.activeElement !== si) si.value = savedShift.toFixed(0);
        } catch (e) {}
        if (!isCWMode(mode)) return false;
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            sendControl('shift', 't:' + savedShift.toString());
            return true;
          } catch (e) { console.warn('Failed to send saved CW shift', e); }
        }
        return false;
      }

      // Persist CW shift (Hz) and send to backend when in CW mode
      function sendShift() {
        const el = document.getElementById('shiftInput');
        if (!el) return;
        const v = parseFloat(el.value);
        if (!isFinite(v)) {
          console.warn('Invalid shift value', el.value);
          return;
        }
        saveCWShift(v);
        el.value = v.toFixed(0);
        const modeEl = document.getElementById('mode');
        const curMode = (modeEl && modeEl.value) ? modeEl.value : target_preset;
        if (!isCWMode(curMode)) {
          console.log('Saved CW shift (applied when in CW mode):', v);
          return;
        }
        // Format: t:<shift_in_Hz>
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            sendControl('shift', 't:' + v.toString());
            console.log('Sent CW shift request:', v);
          } catch (e) { console.error('Failed to send shift request', e); }
        } else {
          console.warn('WebSocket not open, saved CW shift locally for reconnect');
        }
      }

      // Persist/load window selection and spectrum shape to/from localStorage
      function saveWindowPrefs() {
        try {
          const tEl = document.getElementById('windowTypeSelect');
          const pEl = document.getElementById('spectrumShapeInput');
          if (tEl && window.localStorage) localStorage.setItem('windowType', tEl.value);
          if (pEl && window.localStorage) {
            const v = (pEl.value || '').trim();
            if (v !== '') localStorage.setItem('spectrumShape', v);
            else localStorage.removeItem('spectrumShape');
          }
        } catch (e) { console.warn('saveWindowPrefs failed', e); }
      }

      function loadWindowPrefs(attempts) {
        attempts = (typeof attempts === 'number') ? attempts : 10;
        try {
          if (!window.localStorage) return;
          const tVal = localStorage.getItem('windowType');
          const pVal = localStorage.getItem('spectrumShape');
          const tEl = document.getElementById('windowTypeSelect');
          const pEl = document.getElementById('spectrumShapeInput');
          if (!tEl || !pEl) {
            if (attempts > 0) {
              setTimeout(() => loadWindowPrefs(attempts - 1), 200);
            }
            return;
          }
          if (tEl && tVal) {
            let found = false;
            for (let i = 0; i < tEl.options.length; i++) {
              if (tEl.options[i].value === tVal) { tEl.selectedIndex = i; found = true; break; }
            }
            if (!found) {
              // try matching display text (in case values changed)
              for (let i = 0; i < tEl.options.length; i++) {
                if (tEl.options[i].text === tVal) { tEl.selectedIndex = i; found = true; break; }
              }
            }
          }
          if (pEl) {
            if (pVal) {
              pEl.value = pVal;
            } else {
              // No stored spectrumShape: apply defaults based on selected or stored window type
              var winType = tVal || (tEl ? tEl.value : null);
              if (!winType && tEl) winType = tEl.value;
              if (winType === 'KAISER_WINDOW') pEl.value = '7.0';
              else if (winType === 'GAUSSIAN_WINDOW') pEl.value = '2.5';
              // otherwise leave blank
            }
            // enable/disable input depending on selected window type
            try {
              var curWin = tEl ? tEl.value : null;
              if (curWin === 'KAISER_WINDOW' || curWin === 'GAUSSIAN_WINDOW') pEl.disabled = false;
              else pEl.disabled = true;
            } catch (e) {}
          }
          // attach listeners once elements are present
          attachWindowOptionsListeners();
          // If the options dialog provided a global update function, call it
          try { if (window.updateSpectrumShapeStateForOptionsDialog) window.updateSpectrumShapeStateForOptionsDialog(); } catch (e) {}
          // queue or send loaded prefs to backend
          try {
            const t = tEl ? tEl.value : null;
            const p = pEl ? (pEl.value || '').trim() : '';
            if (t) {
              if (ws && ws.readyState === WebSocket.OPEN) {
                try { sendControl('window', 'w:' + t + ':' + p); } catch (e) { console.warn('Failed to send loaded window prefs', e); pendingWindowPrefs = { t: t, p: p }; }
              } else {
                pendingWindowPrefs = { t: t, p: p };
              }
            }
          } catch (e) { console.warn('Failed to queue/send loaded window prefs', e); }
        } catch (e) { console.warn('loadWindowPrefs failed', e); }
      }

      function attachWindowOptionsListeners() {
        try {
          const tEl = document.getElementById('windowTypeSelect');
          const pEl = document.getElementById('spectrumShapeInput');
          // Do not persist preferences on change/input. Persist only when
          // the user explicitly presses the SendW button (sendWindowParameter()).
          // Keep a bound flag to avoid repeated work, but don't attach save handlers.
          if (tEl && !tEl.dataset.windowPrefsBound) {
            tEl.dataset.windowPrefsBound = '1';
          }
          if (pEl && !pEl.dataset.windowPrefsBound) {
            pEl.dataset.windowPrefsBound = '1';
          }
        } catch (e) { console.warn('attachWindowOptionsListeners failed', e); }
      }

      // Options dialog spectrum-shape behavior (moved from inline script)
      (function() {
        function getEls() { return { sel: document.getElementById('windowTypeSelect'), input: document.getElementById('spectrumShapeInput') }; }
        var hadStoredShape = null;

        function updateSpectrumShapeState() {
          const els = getEls();
          if (!els.sel || !els.input) return;
          const val = els.sel.value;
          const enabled = (val === 'KAISER_WINDOW' || val === 'GAUSSIAN_WINDOW');
          els.input.disabled = !enabled;
          const storedShape = localStorage.getItem('spectrumShape');
          if (storedShape !== null && storedShape !== '') {
            els.input.value = storedShape;
          } else {
            if (enabled) {
              if (val === 'KAISER_WINDOW') els.input.value = '7.0';
              else if (val === 'GAUSSIAN_WINDOW') els.input.value = '2.5';
            }
          }
        }

        // expose for compatibility and external calls
        window.updateSpectrumShapeStateForOptionsDialog = updateSpectrumShapeState;

        function initOptionsDialogSpectrum() {
          hadStoredShape = !!localStorage.getItem('spectrumShape');
          const els = getEls();
          if (!els.sel || !els.input) { setTimeout(initOptionsDialogSpectrum, 200); return; }
          const storedWin = localStorage.getItem('windowType');
          if (storedWin) els.sel.value = storedWin;
          const storedShape = localStorage.getItem('spectrumShape');
          if (storedShape !== null && storedShape !== '') els.input.value = storedShape;
          else {
            if (els.sel.value === 'KAISER_WINDOW') els.input.value = '7.0';
            else if (els.sel.value === 'GAUSSIAN_WINDOW') els.input.value = '2.5';
          }
          updateSpectrumShapeState();
          // attach direct and document-level listeners
          els.sel.addEventListener('change', updateSpectrumShapeState);
          document.addEventListener('change', function(e) { if (e && e.target && e.target.id === 'windowTypeSelect') updateSpectrumShapeState(); });
          document.addEventListener('input', function(e) { if (e && e.target && e.target.id === 'windowTypeSelect') updateSpectrumShapeState(); });
        }

        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initOptionsDialogSpectrum, { once: true });
        else initOptionsDialogSpectrum();
      })();

      // Initialize persistence and listeners when DOM is ready (and retry if elements load later)
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() { loadWindowPrefs(10); }, { once: true });
      } else {
        try { loadWindowPrefs(10); } catch (e) {}
      }
      // Initialize spectrum overlap input from localStorage if present.
      // Retry a few times if element isn't yet in the DOM (options dialog may load later).
      function initSpectrumOverlapInput(attempts) {
        attempts = (typeof attempts === 'number') ? attempts : 10;
        try {
          const el = document.getElementById('spectrumOverlapInput');
          if (!el) {
            if (attempts > 0) setTimeout(() => initSpectrumOverlapInput(attempts - 1), 200);
            return;
          }
          const v = (window.localStorage) ? localStorage.getItem('spectrumOverlap') : null;
          if (v !== null && v !== '') el.value = v;
          else el.value = '0.6';
        } catch (e) {
          if (attempts > 0) setTimeout(() => initSpectrumOverlapInput(attempts - 1), 200);
        }
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function() { initSpectrumOverlapInput(10); }, { once: true });
      } else {
        try { initSpectrumOverlapInput(10); } catch (e) { /* ignore */ }
      }

      // Send filter edge settings (low and high) to the server via websocket
      function sendFilterEdges(force) {
        const lowEl = document.getElementById('filterLowInput');
        const highEl = document.getElementById('filterHighInput');
        if (!lowEl || !highEl) return;
        const low = parseFloat(lowEl.value);
        const high = parseFloat(highEl.value);
        if (isNaN(low) || isNaN(high)) {
          console.warn('Invalid filter edge values', lowEl.value, highEl.value);
          return;
        }
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            // Normalize to integers to ensure consistent payload formatting
            const lowInt = Math.round(low);
            const highInt = Math.round(high);
            const payload = (force === false ? 'e:' : 'E:') + lowInt.toString() + ':' + highInt.toString();
            // Throttled send to avoid overrunning backend
            sendControl('edges', payload);
            // update debug overlay state (record attempt)
            try { cwDebug.lastSent = { low: lowInt, high: highInt, time: Date.now() }; cwDebug.wsState = ws.readyState; updateCWDebugOverlay(); } catch (e) {}
            edgeManualDirty = false;
            updateEdgeButtonState();
          } catch (e) {
            console.error('Failed to send filter edges:', e);
          }
        } else {
          console.warn('WebSocket not open, queueing filter edges');
          pendingFilterEdges = { low: low, high: high, time: Date.now() };
          try { cwDebug.lastSent = pendingFilterEdges; cwDebug.wsState = (ws && ws.readyState) || -1; updateCWDebugOverlay(); } catch (e) {}
        }
      }

      function on_ws_close(evt) {
        console.log("WebSocket closed:", evt);
        if (_wsHeartbeatWatchdog) { clearInterval(_wsHeartbeatWatchdog); _wsHeartbeatWatchdog = null; }
        ws_wire_kbps = null;
        ws_deflate_on = false;
        ws_deflate_negotiated = null;
        window.ka9qNotches?.resetReceiver();
        window.ka9qHfdl?.disconnected();
        window.ka9qAgc?.disconnect();
      }

      async function on_ws_message(evt) {
        _lastWsMsgTs = Date.now();
        if(typeof evt.data === 'string') {
          // text data
          //console.log(evt.data);
          let temp=evt.data.toString();
          if (temp.startsWith('H:')) {
            window.ka9qHfdl?.receive(temp);
            return;
          }
          if (temp.startsWith('AGC:')) {
            window.ka9qAgc?.receiveError(temp);
            return;
          }
          try {
            if (temp.startsWith('BUSY:')) {
              const reason = temp.substring(5).trim();
              reconnectCancelled = true;
              try { if (_wsHeartbeatWatchdog) { clearInterval(_wsHeartbeatWatchdog); _wsHeartbeatWatchdog = null; } } catch (e) {}
              try { if (ws) ws.close(); } catch (e) {}
              createBusyPopup(reason);
              return;
            }
          } catch (e) {}
          let args=temp.split(":");
          if (args[0] === 'PING' && args.length >= 2) {
            const wkbps = parseFloat(args[1]);
            if (Number.isFinite(wkbps) && wkbps >= 0) {
              ws_wire_kbps = wkbps;
              ws_deflate_on = (args[2] === '1');
              if (args.length >= 4) {
                ws_deflate_negotiated = (args[3] === '1');
                syncBandwidthControlsAvailability();
              }
              updateRxRateDisplay();
            }
          } else if(args[0]=='S') { // get our ssrc
            ssrc=parseInt(args[1]);
            applyBandwidthSettingsToServer();
            if (initialAudioStartPending && Number.isFinite(ssrc)) {
              initialAudioStartPending = false;
              if (document.getElementById('startAudioOnLaunch').checked &&
                  document.getElementById('audio_button').value === 'START') {
                audio_start_stop().catch(error => console.error('Automatic audio startup failed:', error));
              }
            }
          }
        } else if(evt.data instanceof ArrayBuffer) {
          var data = evt.data;
          rx(data.byteLength);
          // defensive: avoid throws on truncated packets
          const view = new DataView(evt.data);
          var i = 0;
          const ensure = (off, len) => ((off + len) <= view.byteLength);
          // Need at least 12 bytes for basic header
          if (!ensure(0, 12)) {
            console.warn('Short ArrayBuffer received, length=', view.byteLength);
            return;
          }
          var n = view.getUint32(i);
          i += 4;
          var w = ntohl(n);
          var version = w >> 30;
          var pad = (w >> 29) & 1;
          var extension = (w >> 28) & 1;
          var cc = (w >> 24) & 0x0f;
          var type = (w >> 16) & 0x7f;
          var seq = w & 0xffff;

          if (!ensure(i, 8)) {
            console.warn('Truncated header: missing timestamp/ssrc', view.byteLength);
            return;
          }
          n = view.getUint32(i);
          i += 4;
          var timestamp = ntohl(n);
          n = view.getUint32(i);
          i += 4;
          var this_ssrc = ntohl(n);
          // skip CSRCs
          if (!ensure(i, cc * 4)) {
            console.warn('Truncated CSRC list, expected', cc * 4, 'bytes');
            return;
          }
          i = i + (cc * 4);
          if (extension) {
            if (!ensure(i, 4)) { console.warn('Truncated extension header'); return; }
            n = view.getUint32(i);
            var ext_len = ntohl(n);
            i += 4;
            if (!ensure(i, ext_len)) { console.warn('Truncated extension payload'); return; }
            i = i + ext_len;
          }

          // i now points to the start of the data
          var data_length = data.byteLength - i;
          var update = 0;
          // Synthetic ka9q-web WS RTP payload types (RFC 3551 unassigned; outside radiod's 77-127 PT range)
          const WS_RTP_TYPE_STATUS = 0x46;   // 70: channel status TLVs
          const WS_RTP_TYPE_SPECTRUM = 0x47; // 71: spectrum geometry & bins
          switch (type) {
            case WS_RTP_TYPE_SPECTRUM: // 0x47 (71) - SPECTRUM DATA
            const newBinCount = view.getUint32(i, false); i += 4;
            if (binCount != newBinCount) {
              binCount = newBinCount;
              update = 1;
            }
              n = view.getUint32(i);
              i=i+4;
              var hz = ntohl(n);
              if(centerHz!=hz) {
                centerHz=hz;
                update=1;
              }


              // Skip 4-byte session frequency field in 0x47 header; authoritative
              // tuned frequency updates arrive via 0x46 RADIO_FREQUENCY TLVs.
              i = i + 4;
              n = view.getUint32(i);
              i=i+4;
              hz = ntohl(n);
              if(binWidthHz != hz) {
                binWidthHz = hz;
                update = 1;
              }

            // newell 12/1/2024, 19:18:05
            // Turns out javascript can do big endian!
            // What a pleasant and unexpected surprise!
            // might want to refactor centerHz, frequencyHz, and binWidthHz, too
            input_samprate = view.getUint32(i,true); i+=4;
            spectrum.input_samprate = input_samprate;
            rf_agc = view.getUint32(i,true); i+=4;
            input_samples = view.getBigUint64(i,true); i+=8;
            ad_over = view.getBigUint64(i,true); i+=8;
            samples_since_over = view.getBigUint64(i,true); i+=8;
            gps_time = view.getBigUint64(i,true); i+=8;
	      noise_bw = view.getFloat32(i,true); i+= 4;
            rf_atten = view.getFloat32(i,true); i+=4;
            rf_gain = view.getFloat32(i,true); i+=4;
            rf_level_cal = view.getFloat32(i,true); i+=4;
            if_power = view.getFloat32(i,true); i+=4;
            noise_density_audio = view.getFloat32(i,true); i+=4;
            const z_level = view.getUint32(i,true); i+=4;
            const bins_autorange_offset =  view.getFloat32(i,true); i+=4;
            const bins_autorange_gain =  view.getFloat32(i,true); i+=4;

            if(update) {
              calcFrequencies();
              // Always update the spectrum band limits so the axes (frequency
              // labels and band-edge markers) are rendered even when the UI is
              // configured to not adopt other server-driven parameter changes.
              try {
                spectrum.setLowHz(lowHz);
                spectrum.setHighHz(highHz);
              } catch (e) {
                console.debug('[radio.js] failed to update spectrum band edges', e);
              }
              // record the server-provided center so the UI can align incoming waterfall rows
              try {
                spectrum._lastServerCenterHz = centerHz;
              } catch (e) {}
              // If the user is left-dragging (previewing a transient center), avoid stomping the
              // spectrum's transient center with the server center; otherwise apply normally.
              if (!spectrum._leftDragging) {
                spectrum.setCenterHz(centerHz);
              }
              updateCWMarker();
              spectrum.setSpanHz(binWidthHz * binCount);
              spectrum.bins = binCount;
              try {
                const zoomEl = document.getElementById("zoom_level");
                  if (zoomEl) {
                  const maxVal = (typeof zoomTableSize === 'number' && !isNaN(zoomTableSize)) ? (zoomTableSize - 1) : Number(zoomEl.max) || 0;
                  zoomEl.max = maxVal;
                  try { updateZoomMarkers(); } catch (e) {}
                  // If the frontend sample rate is the lower value (<= 64.8 MHz) disallow zoom level 0
                  const minVal = (typeof input_samprate === 'number' && input_samprate > 0 && input_samprate <= 64800000) ? 1 : 0;
                  zoomEl.min = minVal;
                  // Clamp incoming server-provided zoom level to the allowed range before showing
                  let clamped = z_level;
                  if (clamped < minVal) clamped = minVal;
                  if (clamped > maxVal) clamped = maxVal;
                    // Always update the zoom control value so the slider and
                    // the lower-status zoom display remain in sync with the
                    // server-provided zoom level even when `adoptOnParameterMismatch`
                    // is disabled.
                    try {
                      zoomEl.value = clamped;
                    } catch (e) { /* ignore UI set errors */ }
                } else {
                    try {
                      const zEl = document.getElementById("zoom_level");
                      if (zEl) zEl.value = z_level;
                    } catch (e) { /* ignore UI set errors */ }
                }
              } catch (e) { console.warn('Failed to update zoom control bounds', e); }
              saveSettings();
              // Show bandwidth popup for the newly-applied zoom level (server-driven)
              try {
                if (typeof window.showZoomBandwidthPopupForValue === 'function') {
                  // Use the server-provided z_level to show the accurate post-change bandwidth
                  window.showZoomBandwidthPopupForValue(z_level);
                }
              } catch (e) { /* ignore popup errors */ }
            }
              var dataBuffer = evt.data.slice(i,data.byteLength);
              const i8 = new Uint8Array(dataBuffer);
              const arr = new Float32Array(binCount);
              // dynamic autorange of 8 bit bin levels, using offset/gain from webserver
              // Guard against gain==0 (no SPECT2 packet received yet): fall back to
              // radiod's init_chan default of 0.5 dB/step so placeholder frames are visible.
              const effective_gain = (bins_autorange_gain !== 0) ? bins_autorange_gain : 0.5;
              for (i = 0; i < binCount; i++) {
                arr[i] = bins_autorange_offset + (effective_gain * i8[i]);
              }
              spectrum.addData(arr);
            /*
            if (pending_range_update) {
                pending_range_update = false;
                updateRangeValues();
                saveSettings();
            }
            */

            update_stats();
            break;
            case WS_RTP_TYPE_STATUS: // 0x46 (70) - Channel Data
              let statusPreset = null;
              const agcStatus = {};
              let statusFreqHz = null;
              let statusShiftHz = null;
              let statusHasFilterEdges = false;
              let statusLow = NaN, statusHigh = NaN, statusPowerDbm = NaN, statusNoiseDensity = NaN;
              while(i + 2 <= data.byteLength) {
                var v = view.getUint8(i++);
                var l = view.getUint8(i++);
                if (i + l > data.byteLength) break;
                switch(v) {
                case 1: // COMMAND_TAG of the last settled mode command
                  if (l <= 4) {
                    agcStatus.modeTag = 0;
                    for (let k = 0; k < l; k++) agcStatus.modeTag = agcStatus.modeTag * 256 + view.getUint8(i + k);
                  }
                  i += l;
                  break;
                case 4: // DESCRIPTION
                  dataBuffer = evt.data.slice(i,i+l);
                  let d = new Uint8Array(dataBuffer);
                  let enc = new TextDecoder("utf-8");
                  page_title = enc.decode(d);
                  const headingElem = document.getElementById('heading');
                  if (headingElem) {
                      if (/^https?:\/\//i.test(page_title)) {
                          headingElem.innerHTML = `<a href="${page_title}" target="_blank" style="text-decoration: underline; color: inherit;">${page_title}</a>`;
                      } else {
                          headingElem.textContent = page_title;
                      }
                  }
                  document.title = page_title;
                  i=i+l;
                  break;
                case 33: // RADIO_FREQUENCY (big-endian IEEE-754 double, Hz)
                  {
                    const f_raw = decodeTlvDouble(view, i, l);
                    if (Number.isFinite(f_raw)) statusFreqHz = Math.round(f_raw);
                  }
                  i += l;
                  break;
                case 36: // SHIFT_FREQUENCY (big-endian IEEE-754 double, Hz)
                  {
                    const s_raw = decodeTlvDouble(view, i, l);
                    if (Number.isFinite(s_raw)) statusShiftHz = s_raw;
                  }
                  i += l;
                  break;
                case 85: // PRESET (UTF-8 string)
                  if (l > 0) {
                    statusPreset = new TextDecoder("utf-8").decode(new Uint8Array(evt.data.slice(i, i + l))).toLowerCase();
                  }
                  i += l;
                  break;
                case 62: // AGC_ENABLE (linear demodulator)
                  if (l <= 1) agcStatus.enabled = l === 1 && view.getUint8(i) !== 0;
                  i += l;
                  break;
                case 63: // HEADROOM
                case 64: // AGC_HANGTIME
                case 65: // AGC_RECOVERY_RATE
                case 67: // AGC_THRESHOLD
                case 68: // GAIN
                  if (l <= 4) agcStatus[v] = decodeTlvFloat(view, i, l);
                  i += l;
                  break;
                case 39: // LOW_EDGE
                    statusHasFilterEdges = true;
                    {
                      const val = decodeTlvFloat(view, i, l);
                      if (Number.isFinite(val)) filter_low = statusLow = val;
                    }
                    try { cwDebug.lastAck = { low: filter_low, high: filter_high, time: Date.now() }; updateCWDebugOverlay(); } catch (e) {}
                    i=i+l;
                    break;
                  case 40: // HIGH_EDGE
                    statusHasFilterEdges = true;
                    {
                      const val = decodeTlvFloat(view, i, l);
                      if (Number.isFinite(val)) filter_high = statusHigh = val;
                    }
                    try { cwDebug.lastAck = { low: filter_low, high: filter_high, time: Date.now() }; updateCWDebugOverlay(); } catch (e) {}
                    i=i+l;
                    break;
                  case 46: // BASEBAND_POWER
                    if (l >= 4) power = statusPowerDbm = 10 * Math.log10(view.getFloat32(i, false));
                    i=i+l;
                    break;
                  case 10: // INPUT_SAMPRATE (variable-length big-endian uint)
                    { let _v = 0; for (let _k = 0; _k < l; _k++) _v = (_v * 256) + view.getUint8(i + _k); input_samprate = _v; }
                                        try { rebuildFilter2Labels(); } catch (e) {}
                                        i += l;
                                        break;
                                      case 42: // FILTER_BLOCKSIZE (variable-length big-endian uint)
                                        { let _v = 0; for (let _k = 0; _k < l; _k++) _v = (_v * 256) + view.getUint8(i + _k); filterBlocksize = _v; }
                                        try { rebuildFilter2Labels(); } catch (e) {}
                                        i += l;
                                        break;
                  case 13: // INPUT_SAMPLES (variable-length big-endian uint64)
                    { let _v = 0n; for (let _k = 0; _k < l; _k++) _v = (_v << 8n) | BigInt(view.getUint8(i + _k)); input_samples = _v; }
                    i += l;
                    break;
                  case 3: // GPS_TIME (variable-length big-endian uint64)
                    { let _v = 0n; for (let _k = 0; _k < l; _k++) _v = (_v << 8n) | BigInt(view.getUint8(i + _k)); gps_time = _v; }
                    i += l;
                    break;
                  case 45: // IF_POWER (float, 0 or 4 bytes)
                    if (l >= 4) if_power = view.getFloat32(i, false);
                    i += l;
                    break;
                  case 47: // NOISE_DENSITY (float, 0 or 4 bytes)
                    if (l >= 4) noise_density_audio = statusNoiseDensity = view.getFloat32(i, false);
                    i += l;
                    break;
                  case 104: // AD_OVER (variable-length big-endian uint64)
                    { let _v = 0n; for (let _k = 0; _k < l; _k++) _v = (_v << 8n) | BigInt(view.getUint8(i + _k)); ad_over = _v; }
                    i += l;
                    break;
                  case 108: // SAMPLES_SINCE_OVER (variable-length big-endian uint64)
                    { let _v = 0n; for (let _k = 0; _k < l; _k++) _v = (_v << 8n) | BigInt(view.getUint8(i + _k)); samples_since_over = _v; }
                    i += l;
                    break;
                  case 23: // OUTPUT_ERRORS (variable-length big-endian uint64)
                    { let _v = 0n; for (let _k = 0; _k < l; _k++) _v = (_v << 8n) | BigInt(view.getUint8(i + _k)); output_errors = _v; }
                    i += l;
                    break;
                  case 77: // FILTER_DROPS (variable-length big-endian uint32)
                    { let _v = 0; for (let _k = 0; _k < l; _k++) _v = (_v * 256) + view.getUint8(i + _k); filter_drops = _v; }
                    i += l;
                    break;
                  case 97: // RF_ATTEN
                    if (l >= 4) rf_atten = view.getFloat32(i, false);
                    i += l;
                    break;
                  case 98: // RF_GAIN
                    if (l >= 4) rf_gain = view.getFloat32(i, false);
                    i += l;
                    break;
                  case 99: // RF_AGC
                    if (l >= 1) rf_agc = view.getUint8(i);
                    i += l;
                    break;
                  case 110: // RF_LEVEL_CAL
                    if (l >= 4) rf_level_cal = view.getFloat32(i, false);
                    i += l;
                    break;
                  case 15: // NOISE_BW
                    if (l >= 4) noise_bw = view.getFloat32(i, false);
                    i += l;
                    break;
                  case 20: // OUTPUT_SAMPRATE
                    { let _v = 0; for (let _k = 0; _k < l; _k++) _v = (_v * 256) + view.getUint8(i + _k); backendOutputSampleRate = _v; backendOutputMetadataSeen = true; try { updateSampRateUI(); } catch (e) {} }
                    i += l;
                    break;
                  case 49: // OUTPUT_CHANNELS
                    { let _v = 0; for (let _k = 0; _k < l; _k++) _v = (_v * 256) + view.getUint8(i + _k); backendOutputChannels = _v; backendOutputMetadataSeen = true; }
                    i += l;
                    break;
                  case 107: // OUTPUT_ENCODING
                    { let _v = 0; for (let _k = 0; _k < l; _k++) _v = (_v * 256) + view.getUint8(i + _k); backendOutputEncoding = _v; backendOutputMetadataSeen = true; }
                    i += l;
                    break;
                  case 44: // FILTER2 (variable-length big-endian uint; 0=off, 1-4 = 20/40/60/80ms)
                    { let _v = 0; for (let _k = 0; _k < l; _k++) _v = (_v * 256) + view.getUint8(i + _k); backendFilter2 = _v; try { updateFilter2UI(); } catch (e) {} }
                    i += l;
                    break;
                  default:
                    i += l; // skip unknown TLV fields
                    break;
                }
              }
              window.ka9qAgc?.updateStatus(statusPreset, agcStatus);
              // Apply authoritative mode -> shift -> frequency in order so
              // updateCWMarker() sees a consistent triple from the same packet.
              if (statusPreset !== null) {
                try {
                  const modeEl = document.getElementById('mode');
                  if (modeEl && (modeEl.value || '').toLowerCase() !== statusPreset) {
                    applyModeUI(statusPreset);
                  }
                } catch (e) { console.debug('[radio.js] 0x46 PRESET apply failed', e); }
              }
              if (statusShiftHz !== null) {
                const shiftChanged = !backendShiftSeen || Math.abs(shiftHz - statusShiftHz) > 0.0001;
                shiftHz = statusShiftHz;
                backendShiftSeen = true;
                if (shiftChanged) {
                  try {
                    const si = document.getElementById('shiftInput');
                    const modeEl = document.getElementById('mode');
                    const curMode = (modeEl && modeEl.value) ? modeEl.value : target_preset;
                    const savedShift = getSavedCWShift();
                    if (si && document.activeElement !== si) {
                      if (isCWMode(curMode)) {
                        si.value = shiftHz.toFixed(0);
                      } else if (savedShift !== null) {
                        si.value = savedShift.toFixed(0);
                      } else {
                        si.value = shiftHz.toFixed(0);
                      }
                    }
                  } catch (e) {}
                  try { updateCWMarker(); } catch (e) {}
                }
              }
              if (statusFreqHz !== null) {
                const freqChanged = !backendFreqSeen || backendFrequencyHz !== statusFreqHz;
                backendFrequencyHz = statusFreqHz;
                frequencyHz = statusFreqHz;
                backendFreqSeen = true;
                if (freqChanged) {
                  applyFrequencyFromServer(statusFreqHz);
                }
              }
              window.ka9qNotches?.updateReceiver({
                mode: statusPreset,
                frequencyHz: statusFreqHz,
                shiftHz: statusShiftHz,
                lowHz: Number.isFinite(statusLow) ? statusLow : null,
                highHz: Number.isFinite(statusHigh) ? statusHigh : null
              });
              // Feed FM squelch from one complete receiver status, independent of spectrum updates.
              const statusBandwidth = Math.abs(statusHigh - statusLow);
              if (statusPreset === 'fm' && statusFreqHz !== null && statusBandwidth > 0 &&
                  typeof passbandSnr === 'function') {
                const noiseDbm = statusNoiseDensity + 10 * Math.log10(statusBandwidth);
                window.ssbLR?.updateFmSignal?.(passbandSnr(statusPowerDbm, noiseDbm), statusFreqHz);
              } else if (statusPreset !== null && statusPreset !== 'fm') {
                window.ssbLR?.updateFmSignal?.();
              }
              // Update status display from status packet (runs even when spectrum is paused)
              try { update_stats(); } catch (e) {}
              try { ensurePcmPlayer(); } catch (e) {}
              // Ensure filter edges are numeric (avoid strings/BigInt) before applying
              try {
                filter_low = Number(filter_low);
                filter_high = Number(filter_high);
                if (Number.isFinite(filter_low) && Number.isFinite(filter_high)) {
                  spectrum.setFilter(filter_low, filter_high);
                  if (statusHasFilterEdges && !edgeManualDirty && !spectrum._filterDragEdge) {
                    const lowRounded = Math.round(filter_low);
                    const highRounded = Math.round(filter_high);
                    document.getElementById('filterLowInput').valueAsNumber = lowRounded;
                    document.getElementById('filterHighInput').valueAsNumber = highRounded;
                    syncPassbandPresetUI(lowRounded, highRounded);
                  }
                } else {
                  console.warn('Invalid filter edges received:', filter_low, filter_high);
                }
              } catch (e) {
                console.warn('Failed to apply filter edges:', e);
              }
              try {
                // record ack for optional CW debug overlay
                try { cwDebug.lastAck = { low: filter_low, high: filter_high, time: Date.now() }; updateCWDebugOverlay(); } catch (e) {}
              } catch (e) {}
              break;
            // S16BE PCM audio types from radiod's PT table:
            //  112 (0x70) = 48kHz mono,  113 (0x71) = 48kHz stereo
            //  116 (0x74) = 24kHz mono,  117 (0x75) = 24kHz stereo
            //  119 (0x77) = 16kHz mono,  120 (0x78) = 16kHz stereo
            //  122 (0x7A) = 12kHz mono,  123 (0x7B) = 12kHz stereo  ← ISB uses 0x7B at 12 kHz
            //  125 (0x7D) = 8kHz mono,   126 (0x7E) = 8kHz stereo   ← ISB/IQ uses 0x7E at 8 kHz
            // All big-endian S16BE; player config is driven by backend metadata.
            case 0x70: case 0x71:
            case 0x74: case 0x75:
            case 0x77: case 0x78:
            case 0x7A: case 0x7B:
            case 0x7D: case 0x7E:
              // S16BE PCM audio — any sample rate / channel count
              var dataBuffer = evt.data.slice(i,data.byteLength);
              var audio_data=new Uint8Array(dataBuffer,0,data_length);
              // byte swap
              for(i=0;i<data_length;i+=2) {
                var tmp=audio_data[i];
                audio_data[i]=audio_data[i+1];
                audio_data[i+1]=tmp;
              }
              // push onto audio queue
              try {
                // If AudioContext is missing/closed/suspended, attempt to recover automatically
                if (!player || !player.audioCtx) {
                  try { console.warn('radio: audio pkt arrived but player/audioCtx missing — recreating player'); } catch (e) {}
                  ensurePcmPlayer();
                } else if (player.audioCtx && player.audioCtx.state === 'closed') {
                  try { console.warn('radio: audioCtx closed — recreating player'); } catch (e) {}
                  ensurePcmPlayer();
                }

                // packet received; no diagnostic logging
              } catch (e) {}
              player.feed(audio_data, timestamp, seq);
              break;
            case 0x6F: // 111 - Opus audio (48000 Hz, mono)
              if (opusDecoderReady && opusDecoder) {
                try {
                  var opusPayload = new Uint8Array(evt.data, i, data_length);
                  var result = opusDecoder.decodeFrame(opusPayload);
                  if (result && result.samplesDecoded > 0) {
                    const decodedChannels = (result.channelData && result.channelData.length) ? result.channelData.length : 1;
                    const decodedSamples = result.samplesDecoded;
                    const interleaved = new Float32Array(decodedSamples * decodedChannels);
                    for (let sampleIndex = 0; sampleIndex < decodedSamples; sampleIndex++) {
                      for (let channelIndex = 0; channelIndex < decodedChannels; channelIndex++) {
                        const channel = result.channelData[channelIndex];
                        interleaved[(sampleIndex * decodedChannels) + channelIndex] = channel ? channel[sampleIndex] : 0;
                      }
                    }
                    // Switch player to Float32 at 48 kHz on first Opus packet
                    if (!player || !player.audioCtx ||
                        player.option.encoding !== '32bitFloat' ||
                        player.option.sampleRate !== result.sampleRate ||
                        Number(player.option.channels) !== Number(decodedChannels)) {
                      try { if (player) player.destroy(); } catch(e) {}
                      player = new PCMPlayer({
                        encoding: '32bitFloat',
                        channels: decodedChannels,
                        sampleRate: result.sampleRate,
                        flushingTime: 50,
                        targetLatency: (getSavedOpusMaxDelay() >= 2) ? 0.14 : 0.10
                      });
                      watchAudioContext();
                      try { if (typeof applySavedPanner === 'function') applySavedPanner(); } catch (e) {}
                      try {
                        const vs = document.getElementById('volume_control');
                        if (vs) setPlayerVolume(vs.value);
                      } catch(e) {}
                    }
                    // Clone to ensure the Float32Array owns its buffer
                    player.feed(interleaved, timestamp, seq);
                  }
                } catch(e) {
                  console.warn('Opus decode error:', e);
                }
              }
              break;
            default:
              try {
                console.warn("received unknown type:", type, `(0x${type.toString(16)})`, "data_len=", data_length);
              } catch (e) {
                console.warn('received unknown type (and failed to format)');
              }
              break;
          }
        }
      }

      function on_ws_error(evt) {
        console.log("WebSocket error:", evt);
      }

      function is_touch_enabled() {
        return ( 'ontouchstart' in window ) ||
               ( navigator.maxTouchPoints > 0 ) ||
               ( navigator.msMaxTouchPoints > 0 );
      }

      var init = function(){
        settingsReady = false; // Block saves during initialization
        frequencyHz = 10000000;
        centerHz = 10000000;
        binWidthHz = 20001; // Change from 20000 Hz per bin fixes the zoom = 1 issue on load.  Must be different than a table entry!  WDR 7-3-2025
        function createSpectrumWithRetry(attempts, cb) {
          attempts = (typeof attempts === 'number') ? attempts : 5;
          if (typeof Spectrum === 'undefined') {
            if (attempts <= 0) {
              console.error('Spectrum constructor not found after retries; continuing without spectrum.');
              if (typeof cb === 'function') cb(false);
              return;
            }
            setTimeout(function() { createSpectrumWithRetry(attempts - 1, cb); }, 100);
            return;
          }
          try {
            spectrum = new Spectrum("waterfall", {spectrumPercent: 50, bins: binCount});
            if (typeof cb === 'function') cb(true);
          } catch (err) {
            console.error('Failed to construct Spectrum:', err);
            if (attempts <= 0) {
              if (typeof cb === 'function') cb(false);
            } else {
              setTimeout(function() { createSpectrumWithRetry(attempts - 1, cb); }, 100);
            }
          }
        }
        createSpectrumWithRetry(5, function(created) {
          if (!created) return;
          try { setupFftAvgInput(); } catch (e) { console.warn('setupFftAvgInput failed', e); }
          try { setupSpectrumAvgInput(); } catch (e) { console.warn('setupSpectrumAvgInput failed', e); }
          // Setup overlay buttons after spectrum is created
          try {
            if (spectrum && typeof spectrum.setupOverlayButtons === 'function') {
              setTimeout(function() { spectrum.setupOverlayButtons(); }, 100);
            }
          } catch (e) { console.warn('setupOverlayButtons failed', e); }
          // Ensure sensible in-memory defaults exist before attempting to load stored settings.
          // Pass `false` to avoid writing defaults to localStorage unless we actually need to create them.
          try { setDefaultSettings(false); } catch (e) { console.warn('setDefaultSettings failed', e); }
          try {
            if (!loadSettings()) {
              console.log("no saved settings found, committing defaults to localStorage");
              setDefaultSettings(true);
            }
          } catch (e) { console.warn('loadSettings failed', e); }
          // Run a diagnostic to surface any missing saved keys (alerts the user)
          try { diagnosticCheckSettings(true); } catch (e) { /* ignore */ }

          // Initialize autoscale averaging if in auto mode
          try { 
            if (autoscaleMode === "auto" && typeof spectrum !== 'undefined') {
              spectrum.initializeAutoscaleAveraging();
            }
          } catch (e) { /* ignore */ }

          // Continue with remaining initialization that depends on spectrum
          try {
            // Trigger autoscale on first load so spectrum has sensible range
            //try { autoAutoscale(50, true); } catch (e) { /* ignore */ }

            spectrum.radio_pointer = window;
            page_title = "";

            // Create websocket with reconnect support + UI popup for status/cancel
            (function() {
              let reconnectTimer = null;
              let reconnectDelayMs = 1000;
              const reconnectMaxDelayMs = 30000;
              let reconnectCancelled = false;
              let reconnectCountdownInterval = null;
              let isAttemptingConnect = false;
              let hasEverConnected = false;
              let _lastWsOpenTs = 0;
              const CLOSE_WINDOW_MS = 5000; // sliding window for close events
              const CLOSE_THRESHOLD = 3;    // number of closes in window to trigger busy
              let _closeTimestamps = [];

              function createReconnectPopup() {
                if (document.getElementById('ws-reconnect-popup')) return;
                const header = hasEverConnected ? 'Connection lost — retrying' : 'Unable to connect — retrying';
                const wrapper = document.createElement('div');
                wrapper.id = 'ws-reconnect-popup';
                wrapper.style.position = 'fixed';
                wrapper.style.left = '50%';
                wrapper.style.top = '20%';
                wrapper.style.transform = 'translateX(-50%)';
                wrapper.style.background = 'rgba(0,0,0,0.85)';
                wrapper.style.color = '#fff';
                wrapper.style.padding = '16px';
                wrapper.style.border = '2px solid #444';
                wrapper.style.borderRadius = '8px';
                wrapper.style.zIndex = 9999;
                wrapper.style.minWidth = '300px';
                wrapper.innerHTML = '<div style="font-weight:600;margin-bottom:8px;">' + header + '</div>' +
                  '<div id="ws-reconnect-info" style="margin-bottom:8px;">Retrying in <span id="ws-retry-seconds">0</span>s (backoff)</div>' +
                  '<div style="text-align:right;">' +
                    '<button id="ws-reconnect-retry" style="padding:6px 10px;margin-right:8px;">Retry Now</button>' +
                    '<button id="ws-reconnect-cancel" style="padding:6px 10px;">Cancel</button>' +
                  '</div>';
                document.body.appendChild(wrapper);
                document.getElementById('ws-reconnect-cancel').addEventListener('click', cancelReconnecting);
                document.getElementById('ws-reconnect-retry').addEventListener('click', retryNow);
              }

              function createBusyPopup(msg) {
                if (document.getElementById('ws-busy-popup')) return;
                const wrapper = document.createElement('div');
                wrapper.id = 'ws-busy-popup';
                wrapper.style.position = 'fixed';
                wrapper.style.left = '50%';
                wrapper.style.top = '20%';
                wrapper.style.transform = 'translateX(-50%)';
                wrapper.style.background = 'rgba(0,0,0,0.95)';
                wrapper.style.color = '#fff';
                wrapper.style.padding = '16px';
                wrapper.style.border = '2px solid #444';
                wrapper.style.borderRadius = '8px';
                wrapper.style.zIndex = 10000;
                wrapper.style.minWidth = '300px';
                wrapper.innerHTML = '<div style="font-weight:700;margin-bottom:8px;">Server busy</div>' +
                  '<div id="ws-busy-info" style="margin-bottom:8px;">' + (msg || 'Server at capacity; try again later') + '</div>' +
                  '<div style="text-align:right;">' +
                    '<button id="ws-busy-close" style="padding:6px 10px;">Close</button>' +
                  '</div>';
                document.body.appendChild(wrapper);
                document.getElementById('ws-busy-close').addEventListener('click', function() {
                  try { document.body.removeChild(wrapper); } catch (e) {}
                });
              }

              function showReconnectPopup(delayMs) {
                try {
                  if (reconnectCancelled) return;
                  createReconnectPopup();
                  const infoEl = document.getElementById('ws-reconnect-info');
                  if (infoEl) {
                    infoEl.innerHTML = 'Retrying in <span id="ws-retry-seconds">0</span>s (backoff)';
                  }
                  const secondsEl = document.getElementById('ws-retry-seconds');
                  if (!secondsEl) return;
                  const start = Date.now();
                  const end = start + delayMs;
                  if (reconnectCountdownInterval) clearInterval(reconnectCountdownInterval);
                  function update() {
                    const rem = Math.max(0, Math.ceil((end - Date.now()) / 1000));
                    secondsEl.textContent = rem.toString();
                  }
                  update();
                  reconnectCountdownInterval = setInterval(update, 250);
                } catch (e) { console.warn('showReconnectPopup error', e); }
              }

              function hideReconnectPopup() {
                try {
                  if (reconnectCountdownInterval) { clearInterval(reconnectCountdownInterval); reconnectCountdownInterval = null; }
                  const el = document.getElementById('ws-reconnect-popup');
                  if (el && el.parentNode) el.parentNode.removeChild(el);
                } catch (e) { console.warn('hideReconnectPopup error', e); }
              }

              function setPopupRetryingNow() {
                try {
                  if (reconnectCountdownInterval) { clearInterval(reconnectCountdownInterval); reconnectCountdownInterval = null; }
                  const infoEl = document.getElementById('ws-reconnect-info');
                  if (infoEl) {
                    // Preserve the retry-seconds span so future countdowns can reuse it
                    infoEl.innerHTML = 'Retrying now... <span id="ws-retry-seconds" style="display:none">0</span>';
                  }
                } catch (e) { console.warn('setPopupRetryingNow error', e); }
              }

              function cancelReconnecting() {
                try {
                  reconnectCancelled = true;
                  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
                  hideReconnectPopup();
                  console.info('[radio.js] websocket reconnecting cancelled by user');
                } catch (e) { console.warn('cancelReconnecting error', e); }
              }

              function retryNow() {
                try {
                  // Reset backoff to 1s for subsequent failures and attempt immediate reconnect
                  reconnectDelayMs = 1000;
                  reconnectCancelled = false;
                  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
                  console.info('[radio.js] websocket retry requested by user');
                  connectWebSocket();
                } catch (e) { console.warn('retryNow error', e); }
              }

              function scheduleReconnect() {
                try {
                  if (reconnectCancelled) return;
                  if (reconnectTimer || isAttemptingConnect) return; // already scheduled or mid-connect
                  showReconnectPopup(reconnectDelayMs);
                  reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    if (reconnectCancelled) return;
                    reconnectDelayMs = Math.min(reconnectDelayMs * 2, reconnectMaxDelayMs);
                    // Actual connection attempt will update popup to 'Retrying now...'
                    connectWebSocket();
                  }, reconnectDelayMs);
                  console.info('[radio.js] scheduling websocket reconnect in', reconnectDelayMs, 'ms');
                } catch (e) { console.warn('scheduleReconnect error', e); }
              }

              function connectWebSocket() {
                try {
                  if (reconnectCancelled) return;
                  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
                  isAttemptingConnect = true;
                  setPopupRetryingNow();
                  ws = new WebSocket((window.location.protocol == 'https:' ? 'wss://' : 'ws://') + window.location.host + '/ws');
                  ws.onmessage = on_ws_message;
                  ws.onopen = function(evt) {
                    reconnectDelayMs = 1000;
                    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
                    console.info('[radio.js] WebSocket opened/reconnected; readyState=', ws.readyState);
                    isAttemptingConnect = false;
                    const firstConnection = !hasEverConnected;
                    hasEverConnected = true;
                    hideReconnectPopup();
                    reconnectCancelled = false;
                    try { on_ws_open(firstConnection); } catch (e) { console.warn('on_ws_open threw', e); }
                  };
                  ws.onclose = function(evt) {
                    isAttemptingConnect = false;
                    window.ssbLR?.updateFmSignal?.();
                    try { on_ws_close(evt); } catch (e) { console.warn('on_ws_close threw', e); }
                    // Detect repeated rapid failures (server rejecting connections)
                    try {
                      const now = Date.now();
                      _closeTimestamps.push(now);
                      const cutoff = now - CLOSE_WINDOW_MS;
                      _closeTimestamps = _closeTimestamps.filter(ts => ts >= cutoff);
                      if (_closeTimestamps.length >= CLOSE_THRESHOLD) {
                        reconnectCancelled = true;
                        createBusyPopup('Server not accepting new websocket connections (detected repeated failures)');
                        if (ws && ws.readyState !== WebSocket.CLOSED) try { ws.close(); } catch (e) {}
                      }
                    } catch (e) { console.warn('close detection failed', e); }
                    if (!reconnectCancelled) scheduleReconnect();
                  };
                  ws.binaryType = "arraybuffer";
                  ws.onerror = on_ws_error;
                } catch (e) {
                  isAttemptingConnect = false;
                  console.warn('connectWebSocket failed', e);
                  scheduleReconnect();
                }
              }

              // Kick off initial connection
              connectWebSocket();
            })();
            // Attach input handlers now that DOM may be ready
            try { document.getElementById('waterfall').addEventListener("wheel", onWheel, false); } catch (e) {}
            try { setFrequencyReadout((frequencyHz / 1000.0).toFixed(3)); } catch (e) {}
            try { document.getElementById('step').value = increment.toString(); } catch (e) {}
            try { document.getElementById('colormap').value = spectrum.colorIndex; } catch (e) {}
            try { document.getElementById('decay_list').value = spectrum.decay.toString(); } catch (e) {}
            try { document.getElementById('cursor').checked = spectrum.cursor_active; } catch (e) {}
            try { spectrum.updatePauseButtons(); } catch (e) {}
            try {
              const ph = document.getElementById('pause-spectrum-hidden');
              if (ph && ph.checked && document.visibilityState === 'hidden') spectrum.setAutoPausedByVisibility(true);
            } catch (e) {}
            try { document.getElementById('max_hold').textContent = (spectrum.maxHold ? "Turn hold off" : "Turn hold on"); } catch (e) {}
            try { const sb = document.getElementById('sendShiftButton'); if (sb) sb.addEventListener('click', () => sendShift(), false); } catch (e) {}
            try { const si = document.getElementById('shiftInput'); if (si) si.addEventListener('keypress', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); sendShift(); } }); } catch (e) {}
            try {
              const pEl = document.getElementById('panner_control');
              if (pEl && !pEl.dataset.pannerBound) {
                pEl.addEventListener('input', function() { try { setPanner(this.value); saveSettings(); } catch (e) {} });
                pEl.dataset.pannerBound = '1';
              }
            } catch (e) {}

            // set zoom, preset, spectrum percentage?
            try { spectrum.setAveraging(spectrum.averaging); } catch (e) {}
            try { spectrum.setColormap(spectrum.colorIndex); } catch (e) {}
            try { updateRangeValues(); } catch (e) {}
            try { player.volume(1.00); } catch (e) {}
            try { getVersion(); } catch (e) {}
            // Attach a listener to the mode selector so switching to CWU/CWL immediately shows the marker
            try {
              const modeEl = document.getElementById('mode');
              const updateBackendMarkerForMode = function() {
                try { updateCWMarker(); } catch (e) { /* ignore */ }
              };
              if (modeEl) {
                    modeEl.addEventListener('change', updateBackendMarkerForMode);
                    // initialize marker based on current mode immediately
                    updateBackendMarkerForMode();
                  }
            } catch (e) { /* ignore */ }
            // Attach contextmenu directly to the Edge button so right-click works
            // reliably in all browsers (disabled elements may not receive events).
            try {
              const edgeBtn = document.getElementById('edge_button');
              if (edgeBtn) {
                edgeBtn.title = 'Left click: send filter edges — Right click: load backend/preset filter edges';
                // Ensure the button always receives pointer/context events; handle right-click here
                edgeBtn.addEventListener('contextmenu', function(ev) {
                  try {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const lowEl = document.getElementById('filterLowInput');
                    const highEl = document.getElementById('filterHighInput');
                    if (!lowEl || !highEl) return;
                    const oldLow = lowEl.value;
                    const oldHigh = highEl.value;
                    const prevSuppress = suppressEdgeAutoSend;
                    // Avoid triggering auto-send handlers while we update the inputs
                    suppressEdgeAutoSend = true;
                    if (Number.isFinite(filter_low)) lowEl.value = Math.round(filter_low);
                    if (Number.isFinite(filter_high)) highEl.value = Math.round(filter_high);
                    suppressEdgeAutoSend = prevSuppress;
                    // If the values actually changed, DO NOT mark manual-dirty.
                    // Right-click loads backend/preset values — the button should
                    // remain visually disabled until the user edits the inputs.
                    // (Leave `edgeManualDirty` unchanged so only user edits enable it.)
                  } catch (e) { /* ignore */ }
                }, { passive: false });
              }
            } catch (e) {}
            settingsReady = true; // Allow saves after initialization
          } catch (e) { console.warn('Continuing init failed', e); }
        });
      };

        
        // Trigger autoscale on first load so spectrum has sensible range
        //try { autoAutoscale(50, true); } catch (e) { /* ignore */ }
        

    // removed addevent listener for load and call init in the fetch script in radio.html
    // window.addEventListener('load', init, false);

    var increment=1000;
    function onClick(e) {   // click on waterfall or spectrum
      var span = binWidthHz * binCount;
      width=document.getElementById('waterfall').width;
      hzPerPixel=span/width;
      f=Math.round((centerHz-(span/2))+(hzPerPixel*e.pageX));
      f=f-(f%increment);
      if (!spectrum.cursor_active) {
        setFrequencyReadout((f / 1000.0).toFixed(3));
        setFrequencyW(false);
      } else {
        spectrum.cursor_freq = spectrum.limitCursor(Math.round((centerHz - (span / 2)) + (hzPerPixel * e.pageX)));
      }
      saveSettings();
    }

    var pressed=false;
    var moved=false;
    var startX;
    function onMouseDown(e) {
      moved=false;
      pressed=true;
      startX=e.pageX;
    }

    function onMouseUp(e) {
      if(!moved) {
        width=document.getElementById('waterfall').width;
        hzPerPixel = binWidthHz / width;
        f=Math.round((centerHz - (binWidthHz / 2)) + (hzPerPixel * e.pageX));
        f=f-(f%increment);
        setFrequencyReadout((f / 1000.0).toFixed(3));
        setFrequencyW(false);
      }
      saveSettings();
      pressed=false;
    }

    function onMouseMove(e) {
      if(pressed) {
        moved=true;
        if(startX<e.pageX) {
          incrementFrequency();
        } else if(e.pageX<startX) {
          decrementFrequency();
        }
        startX=e.pageX;
      }
      saveSettings();
    }

    function onWheel(e) {
          e.preventDefault();
      if (!spectrum.cursor_active) {
        if(e.deltaY<0) {
          //scroll up
          incrementFrequency();
        } else {
          // scroll down
          decrementFrequency();
        }
      } else {
        if(e.deltaY < 0) {
          spectrum.cursorUp();
        } else {
          spectrum.cursorDown();
        }
      }
      saveSettings();
    }

    const STEP_BY_MODE_STORAGE_KEY = 'stepByModeGroup';
    let stepByModeGroup = {};

    function getStepModeGroup(mode) {
      const m = (mode || '').toLowerCase();
      if (m === 'cwu' || m === 'cwl') return 'cw';
      if (m === 'usb' || m === 'lsb' || m === 'wusb' || m === 'wlsb') return 'ssb';
      if (m === 'am' || m === 'isb' || m === 'sam') return 'am';
      if (m === 'fm') return 'fm';
      if (m === 'iq') return 'iq';
      return m || 'am';
    }

    function getDefaultStepForModeGroup(group) {
      switch (group) {
        case 'cw': return 50;
        case 'ssb': return 100;
        case 'am': return 1000;
        case 'fm': return 5000;
        case 'iq': return 1000;
        default: return 1000;
      }
    }

    function isValidStepValue(step) {
      const n = Number(step);
      if (!Number.isFinite(n) || n <= 0) return false;
      const stepEl = document.getElementById('step');
      if (!stepEl || !stepEl.options || stepEl.options.length === 0) return true;
      const s = String(n);
      for (let i = 0; i < stepEl.options.length; i++) {
        if (stepEl.options[i].value === s) return true;
      }
      return false;
    }

    function loadStepByModeGroup() {
      stepByModeGroup = {};
      try {
        if (typeof localStorage === 'undefined') return;
        const raw = localStorage.getItem(STEP_BY_MODE_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        for (const [group, val] of Object.entries(parsed)) {
          const n = parseInt(val, 10);
          if (isValidStepValue(n)) stepByModeGroup[group] = n;
        }
      } catch (e) {}
    }

    function saveStepByModeGroup() {
      try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(STEP_BY_MODE_STORAGE_KEY, JSON.stringify(stepByModeGroup));
      } catch (e) {}
    }

    function applyStepForMode(mode, fallbackStep) {
      const group = getStepModeGroup(mode);
      let nextStep = stepByModeGroup[group];
      if (!isValidStepValue(nextStep)) {
        nextStep = isValidStepValue(fallbackStep) ? Number(fallbackStep) : getDefaultStepForModeGroup(group);
      }
      if (!isValidStepValue(nextStep)) nextStep = 1000;
      increment = nextStep;
      try {
        const stepEl = document.getElementById('step');
        if (stepEl) stepEl.value = String(nextStep);
      } catch (e) {}
    }

    function step_changed(value) {
        const parsed = parseInt(value, 10);
        if (isValidStepValue(parsed)) {
          increment = parsed;
          const modeEl = document.getElementById('mode');
          const curMode = (modeEl && modeEl.value) ? modeEl.value : target_preset;
          stepByModeGroup[getStepModeGroup(curMode)] = parsed;
          saveStepByModeGroup();
        }
        saveSettings();
    }

    function incrementFrequency(multiplier = 1)
    {
        var value = parseFloat(document.getElementById('freq').value,10);
        value = isNaN(value) ? 0 : (value * 1000.0) + increment * multiplier;
        if (!spectrum.checkFrequencyIsValid(value)) {
            return;
        }
        setFrequencyReadout((value / 1000.0).toFixed(3));
      // Suppress remote-driven redraws for a short window so our immediate
      // local redraw isn't overwritten by incoming data — only when KFC is enabled.
      try { if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) { if (typeof spectrum !== 'undefined') spectrum._suppressRemoteDrawUntil = Date.now() + (Number.isFinite(window.remoteDrawSuppressMs) ? window.remoteDrawSuppressMs : 300); } } catch (e) {}
      sendControl('freq', "F:" + (value / 1000.0).toFixed(3));
      // Update local frequency first so overlays draw at the new tuned position
      spectrum.setFrequency(value);
      try {
        if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) {
          const newCenterHz = value;
          try {
            spectrum.setCenterHz(newCenterHz);
          } catch (e) {}
          const centerMsg = "Z:c:" + (value / 1000.0).toFixed(3);
          setTimeout(() => {
            try {
              if (typeof sendControl === 'function') sendControl('zoom_center', centerMsg, 150);
              else if (ws && ws.readyState === WebSocket.OPEN) ws.send(centerMsg);
            } catch (e) {}
          }, (Number.isFinite(window.zoomCenterDelayMs) ? window.zoomCenterDelayMs : 20));
        }
      } catch (e) {}
        //document.getElementById("freq").value=value.toString();
        //band.value=document.getElementById('msg').value;
        updateCWMarker();
        // Immediate redraw so overlays and waterfall render together; force bypass suppression
        // only when KFC is enabled. If KFC is off, accept remote updates as they arrive.
        try {
          if (typeof spectrum.drawSpectrumWaterfall === 'function') {
            if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) {
              if (spectrum.bin_copy && spectrum.bin_copy.length) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false, true);
              else if (spectrum.binsAverage && spectrum.binsAverage.length) spectrum.drawSpectrumWaterfall(spectrum.binsAverage, false, true);
            }
          }
        } catch (e) {}
        spectrum.checkFrequencyAndClearOverlays(value);
        saveSettings();
    }

    function decrementFrequency(multiplier = 1)
    {
        var value = parseFloat(document.getElementById('freq').value,10);
        value = isNaN(value) ? 0 : (value * 1000.0) - increment * multiplier;
        if (!spectrum.checkFrequencyIsValid(value)) {
            console.warn("Requested frequency is out of range: " + value);
            return;
        }
        setFrequencyReadout((value / 1000.0).toFixed(3));
      // Suppress remote-driven redraws for a short window so our immediate
      // local redraw isn't overwritten by incoming data — only when KFC is enabled.
      try { if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) { if (typeof spectrum !== 'undefined') spectrum._suppressRemoteDrawUntil = Date.now() + (Number.isFinite(window.remoteDrawSuppressMs) ? window.remoteDrawSuppressMs : 300); } } catch (e) {}
      sendControl('freq', "F:" + (value / 1000.0).toFixed(3));
      // Update local frequency first so overlays draw at the new tuned position
      spectrum.setFrequency(value);
      try {
        if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) {
          const newCenterHz = value;
          try {
            spectrum.setCenterHz(newCenterHz);
          } catch (e) {}
          const centerMsg = "Z:c:" + (value / 1000.0).toFixed(3);
          setTimeout(() => {
            try {
              if (typeof sendControl === 'function') sendControl('zoom_center', centerMsg, 150);
              else if (ws && ws.readyState === WebSocket.OPEN) ws.send(centerMsg);
            } catch (e) {}
          }, (Number.isFinite(window.zoomCenterDelayMs) ? window.zoomCenterDelayMs : 20));
        }
      } catch (e) {}
        //document.getElementById("freq").value=value.toString();
        //band.value=document.getElementById('msg').value;
        updateCWMarker();
        // Immediate redraw so overlays and waterfall render together; force bypass suppression
        // only when KFC is enabled. If KFC is off, accept remote updates as they arrive.
        try {
          if (typeof spectrum.drawSpectrumWaterfall === 'function') {
            if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) {
              if (spectrum.bin_copy && spectrum.bin_copy.length) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false, true);
              else if (spectrum.binsAverage && spectrum.binsAverage.length) spectrum.drawSpectrumWaterfall(spectrum.binsAverage, false, true);
            }
          }
        } catch (e) {}
        spectrum.checkFrequencyAndClearOverlays(value);
        saveSettings();
    }

    function startIncrement(a = 1, b) {
      // a may be an Event (mouse) or a numeric multiplier. b optionally holds a baseMultiplier when a is Event.
      var multiplier;
      if (a && typeof a === 'object' && ('ctrlKey' in a)) {
        // mouse event path
        const evt = a;
        const base = (typeof b === 'number') ? b : 1;
        // Determine base multiplier from Alt state and which control (base may be 1 or 10)
        if (typeof window.isAlternateFreqActive === 'function' && window.isAlternateFreqActive()) {
          const targetHz = (base === 10) ? 100 : 10;
          multiplier = targetHz / increment;
        } else {
          multiplier = base;
        }
        // If right mouse button, scale the shift by 10x relative to left-click
        if ('button' in evt && evt.button === 2) {
          multiplier = multiplier * 10;
        }
      } else {
        multiplier = (typeof a === 'number') ? a : 1;
      }
      incrementFrequency(multiplier);
      counter=setInterval(function() { incrementFrequency(multiplier); },200);
      saveSettings();
    }

    function stopIncrement() {
        clearInterval(counter);
    }

    function startDecrement(a = 1, b) {
      // a may be an Event (mouse) or a numeric multiplier. b optionally holds a baseMultiplier when a is Event.
      var multiplier;
      if (a && typeof a === 'object' && ('ctrlKey' in a)) {
        const evt = a;
        const base = (typeof b === 'number') ? b : 1;
        if (typeof window.isAlternateFreqActive === 'function' && window.isAlternateFreqActive()) {
          const targetHz = (base === 10) ? 100 : 10;
          multiplier = targetHz / increment;
        } else {
          multiplier = base;
        }
        // Right-click should move 10× the left-click amount
        if ('button' in evt && evt.button === 2) {
          multiplier = multiplier * 10;
        }
      } else {
        multiplier = (typeof a === 'number') ? a : 1;
      }
      decrementFrequency(multiplier);
      counter=setInterval(function() { decrementFrequency(multiplier); },200);
      saveSettings();
    }

    function stopDecrement() {
        clearInterval(counter);
    }

    // Alternate frequency buttons toggle
    // Controls visual state of the "Alt" button and exposes a getter
    (function(){
      let alternateFreqActive = false;

      function updateAltButton(){
        const btn = document.getElementById('alternate_freq_buttons');
        if(!btn) return;
        btn.classList.toggle('alt-active', alternateFreqActive);
        btn.setAttribute('aria-pressed', alternateFreqActive ? 'true' : 'false');
        btn.title = alternateFreqActive ? 'Alternate frequency buttons: ACTIVE' : 'Alternate frequency buttons: inactive';
      }

      function toggleAlternateFreq(){
        alternateFreqActive = !alternateFreqActive;
        updateAltButton();
        //if(window.console) console.log('alternateFreqActive =', alternateFreqActive);
      }

      window.isAlternateFreqActive = function(){ return alternateFreqActive; };
      window.toggleAlternateFreq = toggleAlternateFreq;

      // attach handler when button exists
      function attach(){
        const btn = document.getElementById('alternate_freq_buttons');
        if(!btn) return;
        btn.addEventListener('click', toggleAlternateFreq);
        updateAltButton();
      }

      if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attach);
      else attach();
    })();

    // ...existing code...

    let incrementing = false;
    let decrementing = false;
    let currentMultiplier = 1;

    document.addEventListener('keydown', function(e) {
      // Shift + Right Arrow with Alt-button active -> larger multiplier
      const altActive = (typeof window.isAlternateFreqActive === 'function' && window.isAlternateFreqActive());
      if (e.shiftKey && altActive && e.code === 'ArrowRight') {
        if (!incrementing) {
          currentMultiplier = 10;
          startIncrement(currentMultiplier);
          incrementing = true;
        }
        e.preventDefault();
      }
      // Shift + Left Arrow with Alt-button active -> larger multiplier
      else if (e.shiftKey && altActive && e.code === 'ArrowLeft') {
        if (!decrementing) {
          currentMultiplier = 10;
          startDecrement(currentMultiplier);
          decrementing = true;
        }
        e.preventDefault();
      }
      // Shift + Right Arrow (no Alt-button)
      else if (e.shiftKey && e.code === 'ArrowRight') {
        if (!incrementing) {
          currentMultiplier = 1;
          startIncrement(currentMultiplier);
          incrementing = true;
        }
        e.preventDefault();
      }
      // Shift + Left Arrow (no Alt-button)
      else if (e.shiftKey && e.code === 'ArrowLeft') {
        if (!decrementing) {
          currentMultiplier = 1;
          startDecrement(currentMultiplier);
          decrementing = true;
        }
        e.preventDefault();
      }
    });

    document.addEventListener('keyup', function(e) {
      // Right Arrow
      if (e.code === 'ArrowRight') {
        if (incrementing) {
          stopIncrement();
          incrementing = false;
        }
        e.preventDefault();
      }
      // Left Arrow
      if (e.code === 'ArrowLeft') {
        if (decrementing) {
          stopDecrement();
          decrementing = false;
        }
        e.preventDefault();
      }
    });

    // Space bar toggles audio (calls audio_start_stop defined in radio.html)
    // Placed here next to other keyboard handlers for readability.
    document.addEventListener('keydown', function(e) {
      // Prefer e.code when available; fall back to e.key for older browsers
      if (e.code === 'Space' || e.key === ' ') {
        // If a text input, textarea, or contenteditable element has focus,
        // let it handle the space character (do not toggle audio).
        try {
          const active = document.activeElement;
          if (active) {
            if (active.closest('input, textarea, select, button, a, [contenteditable], dialog')) {
              return;
            }
          }
        } catch (ex) { /* ignore focus checks on older browsers */ }

        // If the spectrum is fullscreen, prevent page scrolling but do not toggle audio here.
        // Let Spectrum.prototype.onKeypress handle keys while fullscreen.
        if (typeof spectrum !== 'undefined' && spectrum && spectrum.fullscreen) {
          e.preventDefault();
          return;
        }
        // Prevent default scrolling when Space is pressed and we're handling it
        e.preventDefault();
        try {
          audio_start_stop();
        } catch (err) {
          console.error('audio_start_stop() not available:', err);
        }
      }
    }, false);

    // ...existing code...

    function setFrequencyReadout(value) {
        const field = document.getElementById('freq');
        field.value = value;
        field.dispatchEvent(new Event('frequencyreadoutchange'));
    }

    // Rounds the frequency input to the nearest 1 kHz and sets it, regardless of Alt state.
    function setFrequencyRoundedW(evt)
    {
        try {
          let f = parseFloat(document.getElementById('freq').value) * 1000.0;
          f = Math.round(f / 1000.0) * 1000.0;
          setFrequencyReadout((f / 1000.0).toFixed(3));
        } catch (e) {}
        setFrequencyW(evt);
    }

    function setFrequencyW(a, b)
    {
        // Normalize arguments so existing callers still work.
        // Possible call patterns:
        //  - setFrequencyW()                      -> no args
        //  - setFrequencyW(false)                 -> waitToAutoscale=false
        //  - setFrequencyW(event)                 -> event from onclick
        //  - setFrequencyW(event, false)          -> event and waitToAutoscale
        var evt = null;
        var waitToAutoscale = true;
        if (a && typeof a === 'object' && ('ctrlKey' in a || 'type' in a)) {
          evt = a;
          waitToAutoscale = (typeof b === 'boolean') ? b : true;
        } else {
          waitToAutoscale = (typeof a === 'boolean') ? a : true;
          evt = (b && typeof b === 'object' && ('ctrlKey' in b)) ? b : null;
        }

        var asCount = 0;
        // need to see how far away we'll move in frequency to set the waitToAutoscale value wdr
        let f = parseFloat(document.getElementById('freq').value.replace(',', '.')) * 1000.0;
        if (!spectrum || !spectrum.checkFrequencyIsValid(f)) {
            return;
        }
        // If the Alt-button is active when clicking the Set button, round to nearest 1 kHz
        try {
          if (evt?.type !== 'wheel' && window.isAlternateFreqActive?.()) {
            f = Math.round(f / 1000.0) * 1000.0;
            setFrequencyReadout((f / 1000.0).toFixed(3));
          }
        } catch (e) {}
        stopDecrement();  // stop decrementing if runaway
        stopIncrement();  // stop incrementing if runaway
        let frequencyDifference = Math.abs(spectrum.frequency - f)
        if(frequencyDifference < 100000)
        {
          waitToAutoscale = false;  // No autoscale if we are within 100 kHz
        } else {
          waitToAutoscale = true;  // Autoscale if we are more than 100 kHz away
          if(frequencyDifference > 3000000)
            asCount = 0; // set the autoscale counter to 10 for frequencies greater than 3 MHz
          else
            asCount = 3; // set the autoscale counter to 17 between 100 kHz and 3 MHz
        }
        setFrequencyReadout((f / 1000).toFixed(3));
        //console.log("setFrequencyW() f= ",f," waitToAutoscale=",waitToAutoscale,"freq diff = ",frequencyDifference, " asCount= ",asCount);
        sendControl('freq', "F:" + (f / 1000.0).toFixed(3));
        // Update the local tuned frequency first so overlays render correctly
        spectrum.setFrequency(f);
        // If this was a user left-click and KFC is enabled, send a zoom-center
        // command so the tuned frequency is centered in the spectrum.
        try {
          if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered && evt && ('button' in evt) && evt.button === 0) {
            const newCenterHz = f;
            try {
              spectrum.setCenterHz(newCenterHz);
            } catch (e) {}
            const centerMsg = "Z:c:" + (f / 1000.0).toFixed(3);
            setTimeout(() => {
              try {
                if (typeof sendControl === 'function') sendControl('zoom_center', centerMsg, 150);
                else if (ws && ws.readyState === WebSocket.OPEN) ws.send(centerMsg);
              } catch (e) {}
            }, (Number.isFinite(window.zoomCenterDelayMs) ? window.zoomCenterDelayMs : 20));
          }
        } catch (e) { /* ignore */ }
        //document.getElementById("freq").value=document.getElementById('msg').value;
        //band.value=document.getElementById('msg').value;
        updateCWMarker();
        // Immediate redraw so overlays and pre-shifted waterfall render together
        try {
          if (typeof spectrum.drawSpectrumWaterfall === 'function') {
            if (spectrum.bin_copy && spectrum.bin_copy.length) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false);
            else if (spectrum.binsAverage && spectrum.binsAverage.length) spectrum.drawSpectrumWaterfall(spectrum.binsAverage, false);
          }
        } catch (e) {}
        spectrum.checkFrequencyAndClearOverlays(f);
        // If this change was initiated by the user (typed in the `freq` box or
        // they pressed the Set button), do NOT auto-switch mode even if
        // `switchModesByFrequency` is enabled. Otherwise allow automatic mode
        // selection based on frequency.
        if (!(evt || userTypedFreq)) {
          setModeBasedOnFrequencyIfAllowed(f);
        } else {
          // clear transient manual flag so subsequent programmatic changes
          // will behave normally
          userTypedFreq = false;
          if (userTypedFreqTimer) { clearTimeout(userTypedFreqTimer); userTypedFreqTimer = null; }
        }
        autoAutoscale(asCount,waitToAutoscale);
        saveSettings();
    }

    function setBand(freq) {
      //console.log("setBand() called with freq=",freq);
      var f = parseInt(freq);
      setFrequencyReadout((freq / 1000.0).toFixed(3));
      if (!spectrum.checkFrequencyIsValid(f)) {
        return;
      }
      spectrum.setFrequency(f);
      updateCWMarker();
      spectrum.checkFrequencyAndClearOverlays(f);
      setModeBasedOnFrequencyIfAllowed(freq);
      // Stagger frequency send slightly after any preceding paired send (mode)
      setTimeout(() => { sendControl('freq', "F:" + (freq / 1000.0).toFixed(3)); }, COMMAND_SEND_SPACING_MS);
      autoAutoscale(0, true);  // wait for autoscale
      saveSettings();
    }

    function setModeBasedOnFrequencyIfAllowed(f) {
        // Set mode based on frequency
        //console.log("setModeBasedOnFrequencyIfAllowed() called with freq=",f," switchModesByFrequency=",switchModesByFrequency);
        if(switchModesByFrequency ) {
          if (f == 2500000 || f == 5000000 || f == 10000000 || f == 15000000 || f == 20000000 ||f == 25000000) {
              setMode('am');
          } else if (f == 3330000 || f == 7850000) {
              setMode('usb');
          } else if (f >= 5330500 && f < 5406500) {
                    setMode('usb');
          } else if (f >= 26960000 && f < 27360000){
                    setMode('am');
          } else if (f >= 27360000 && f < 27410000){
              setMode('lsb');
          } else if (f < 10000000) {
              setMode('lsb');
          } else {
              setMode('usb');
          }
      }
    }

    // Apply authoritative backend frequency to the UI without sending any
    // control commands back to the server. Skips overwriting #freq while the
    // user is actively typing in the box.
    function applyFrequencyFromServer(hz) {
      window.ka9qCwDecoder?.updateFrequency?.(hz);
      window.ka9qHfdl?.updateFrequency?.(hz);
      try {
        const freqEl = document.getElementById('freq');
        if (freqEl && !(document.activeElement === freqEl && userTypedFreq)) {
          setFrequencyReadout((hz / 1000.0).toFixed(3));
        }
        if (typeof spectrum !== 'undefined' && spectrum) {
          spectrum.setFrequency(hz);
          updateCWMarker();
          try {
            if (typeof spectrum.drawSpectrumWaterfall === 'function') {
              if (spectrum.bin_copy && spectrum.bin_copy.length) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false);
              else if (spectrum.binsAverage && spectrum.binsAverage.length) spectrum.drawSpectrumWaterfall(spectrum.binsAverage, false);
            }
          } catch (e) {}
          try { spectrum.checkFrequencyAndClearOverlays(hz); } catch (e) {}
        }
      } catch (e) { console.debug('[radio.js] applyFrequencyFromServer failed', e); }
    }

    // Apply authoritative backend mode to the UI only — never sends mode,
    // sample rate, or filter edge commands back to the server.
    function applyModeUI(selected_mode) {
      const modeEl = document.getElementById('mode');
      const sel = (selected_mode || '').toLowerCase();
      if (quickBWActive && sel !== 'usb' && sel !== 'lsb') {
        quickBWActive = false;
        quickBWPrevEdges = null;
      }
      if (modeEl) modeEl.value = selected_mode;
      applyStepForMode(selected_mode);
      window.ka9qCwDecoder?.syncMode();
      window.ka9qNotches?.syncMode();
      try { ensurePcmPlayer(); } catch (e) {}
      saveSettings();
      setFilterEdgesForMode(selected_mode);
      suppressEdgeAutoSend = false;
      try { updateQuickBWButtonState(); } catch (e) {}
      try { updateCWMarker(); } catch (e) {}
    }

    // User-initiated mode change: send M:<mode> to backend and update UI/sample-rate defaults.
    function setMode(selected_mode) {
      // If QuickBW is active and the change is driven by frequency-based switching,
      // deactivate QuickBW and drop any saved edges so they won't be restored later.
      if (quickBWActive && switchModesByFrequency) {
        quickBWActive = false;
        quickBWPrevEdges = null;
        suppressEdgeAutoSend = true;
        try { updateQuickBWButtonState(); } catch (e) {}
      }

      sendControl('mode', "M:" + selected_mode);
      try { applySavedCWShiftIfCW(selected_mode); } catch (e) {}
      applyModeUI(selected_mode);
      // Follow the demodulator mode with the appropriate audio sample rate
      try { applySampleRateForMode(selected_mode); } catch (e) {}
    }

    function selectMode(mode) {
      try { setMode(mode); } catch (e) {}
    }

    // Set filter input values according to mode defaults
    function setFilterEdgesForMode(mode) {
      const lowEl = document.getElementById('filterLowInput');
      const highEl = document.getElementById('filterHighInput');
      if (!lowEl || !highEl) return;
  // Prevent auto-send while programmatically setting values
  suppressEdgeAutoSend = true;
      switch((mode||'').toLowerCase()) {
        case 'cwu':
        case 'cwl':
          lowEl.value = -200;
          highEl.value = 200;
          break;
        case 'usb':
          lowEl.value = 50;
          highEl.value = 3000;
          break;
        case 'lsb':
          lowEl.value = -3000;
          highEl.value = -50;
          break;
        case 'am':
        case 'sam':
        case 'isb':
          lowEl.value = -5000;
          highEl.value = 5000;
          break;
        case 'fm':
          lowEl.value = -6000;
          highEl.value = 6000;
          break;
        case 'iq':
          lowEl.value = -5000;
          highEl.value = 5000;
          break;
        default:
          // leave as-is
          break;
      }
      // re-enable auto-send after programmatic change
      suppressEdgeAutoSend = false;
  // programmatic change isn't manual typing
  edgeManualDirty = false;
  updateEdgeButtonState();
    }

    // inferModeFromFilterEdges and updateModeUI removed — no client-side mode
    // inference from filter edges. Mode changes are handled explicitly elsewhere.

    // When the user changes the filter inputs via the UI (spinner carets or keyboard arrows)
    // immediately send the new values to the backend. Programmatic changes are suppressed
    // by the `suppressEdgeAutoSend` flag declared earlier.
    let edgesListenersAttached = false;
    // Whether the user has manually typed values that require pressing the Edge button
    let edgeManualDirty = false;

    function updateEdgeButtonState() {
      try {
        const btn = document.getElementById('edge_button');
        if (!btn) return;
        // Keep the button enabled so it receives pointer/context events
        // in all browsers (Firefox may not deliver events to disabled controls).
        btn.removeAttribute('disabled');
        if (edgeManualDirty) {
          // visually enabled
          btn.style.opacity = '';
          btn.classList.remove('edge-visually-disabled');
          btn.setAttribute('aria-disabled', 'false');
        } else {
          // visually indicate disabled but keep interactive
          btn.style.opacity = '0.6';
          btn.classList.add('edge-visually-disabled');
          btn.setAttribute('aria-disabled', 'true');
        }
      } catch (e) {}
    }

    function attachEdgeInputListeners() {
      if (edgesListenersAttached) return;
      edgesListenersAttached = true;
      const lowEl = document.getElementById('filterLowInput');
      const highEl = document.getElementById('filterHighInput');
      if (!lowEl || !highEl) return;

      // Track the source of the last interaction so we can distinguish manual typing
      // (keyboard) from pointer-based changes (spinner buttons, mouse wheel).
      let lastEdgeInteraction = null; // 'pointer' | 'keyboard'

      // Pointer interactions (mouse/touch/spinner) — mark and send on input
      const pointerStart = function() {
        lastEdgeInteraction = 'pointer';
      };
      lowEl.addEventListener('pointerdown', pointerStart);
      highEl.addEventListener('pointerdown', pointerStart);
      // Clear pointer state on pointerup/cancel so continuous pointer actions are detected
      const pointerEnd = function() { lastEdgeInteraction = null; };
      lowEl.addEventListener('pointerup', pointerEnd);
      highEl.addEventListener('pointerup', pointerEnd);
      lowEl.addEventListener('pointercancel', pointerEnd);
      highEl.addEventListener('pointercancel', pointerEnd);
      // wheel events are pointer-like; keep pointer state for a short timeout after wheel
      let wheelTimer = null;
      const wheelHandler = function() {
        lastEdgeInteraction = 'pointer';
        if (wheelTimer) clearTimeout(wheelTimer);
        wheelTimer = setTimeout(() => { lastEdgeInteraction = null; wheelTimer = null; }, 100);
      };
      lowEl.addEventListener('wheel', wheelHandler);
      highEl.addEventListener('wheel', wheelHandler);

      // Keyboard interaction — mark as keyboard. Arrow keys still cause a send after update.
      const keyHandler = function(e) {
        lastEdgeInteraction = 'keyboard';
        // If the user presses arrow keys we still want immediate action (handled below).
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          if (suppressEdgeAutoSend) return;
          // allow the value to update then send
          setTimeout(() => {
            sendFilterEdges();
            // after auto-send, ensure manual dirty flag is cleared
            edgeManualDirty = false;
            updateEdgeButtonState();
          }, 0);
        }
      };
      lowEl.addEventListener('keydown', keyHandler);
      highEl.addEventListener('keydown', keyHandler);

      // Input handler: only auto-send when the last interaction was pointer (spinner/click/wheel).
      const inputHandler = function(e) {
        if (suppressEdgeAutoSend) return;
        if (lastEdgeInteraction === 'pointer') {
          sendFilterEdges();
          // pointer-based changes are auto-sent; ensure manual dirty flag is cleared
          edgeManualDirty = false;
          updateEdgeButtonState();
        } else {
          // Keyboard input and on-screen keyboards need an explicit press of Edge.
          edgeManualDirty = true;
          updateEdgeButtonState();
        }
        // do not immediately clear lastEdgeInteraction here; pointerEnd or wheel timeout will clear it
      };
      lowEl.addEventListener('input', inputHandler);
      highEl.addEventListener('input', inputHandler);
    }

    function filterEdgeStep(value, direction) {
      const magnitude = Math.abs(value);
      return magnitude < 1000 || (magnitude === 1000 && value * direction < 0) ? 10 : 100;
    }

    function nudgeFilterEdge(input, direction) {
      const value = Math.trunc(input.valueAsNumber || 0);
      input.valueAsNumber = value + direction * filterEdgeStep(value, direction);
      if (!suppressEdgeAutoSend) sendFilterEdges();
    }

    // Use finer edge steps near zero for keyboard arrows and native number controls.
    (function attachFilterStepBehavior(){
      function byId(id){ return document.getElementById(id); }
      function parseVal(input){ const v = parseInt(input.value,10); return Number.isNaN(v) ? 0 : v; }
      function attach(id){
        const input = byId(id);
        if(!input) return;
        // Keyboard arrows: adjust value using computed step
        // Stop other keydown handlers and send directly to avoid double-sends
        input.addEventListener('keydown', function(e){
          if(e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
          e.preventDefault();
          const dir = e.key === 'ArrowUp' ? 1 : -1;
          e.stopImmediatePropagation();
          nudgeFilterEdge(input, dir);
        });

        // Pointerdown: set `step` appropriately so spinner clicks use the computed step
        input.addEventListener('pointerdown', function(e){
          try{
            const rect = input.getBoundingClientRect();
            const isTop = (e.clientY - rect.top) < (rect.height/2);
            const dir = isTop ? 1 : -1;
            const v = parseVal(input);
            input.step = filterEdgeStep(v, dir);
          }catch(err){ }
        }, {passive:true});

        function updateDefaultStep(){
          const v = parseVal(input);
          input.step = Math.abs(v) > 100 ? 100 : 10;
        }
        input.addEventListener('focus', updateDefaultStep);
        input.addEventListener('input', updateDefaultStep);
        updateDefaultStep();
      }

      // Try immediately, and also ensure attachment after DOM load
      attach('filterLowInput');
      attach('filterHighInput');
      if(!document.getElementById('filterLowInput')){
        document.addEventListener('DOMContentLoaded', function(){ attach('filterLowInput'); attach('filterHighInput'); });
      }
    })();

    function zoomin() {
      // Show warning if overlays are loaded
      if (spectrum && spectrum._overlayTraces && spectrum._overlayTraces.length > 0) {
        //alertOverlayMisalignment();
        spectrum.clearOverlayTrace();
      }
      sendControl('zoom', "Z:+:"+document.getElementById('freq').value, 150);
      //console.log("zoomed in from",document.getElementById("zoom_level").valueAsNumber);
      //console.log("zoomin(): ",document.getElementById('freq').value);
      //autoAutoscale(15,true);
      autoAutoscale(100,true);
      saveSettings();
      try { if (typeof window.showZoomBandwidthPopupForValue === 'function') window.showZoomBandwidthPopupForValue(document.getElementById('zoom_level').valueAsNumber); } catch (e) {}

    }

    function zoomout() {
      // Show warning if overlays are loaded
      if (spectrum && spectrum._overlayTraces && spectrum._overlayTraces.length > 0) {
        //alertOverlayMisalignment();
        spectrum.clearOverlayTrace();
      }
      sendControl('zoom', "Z:-:"+document.getElementById('freq').value, 150);
      //console.log("zoomed out from ",document.getElementById("zoom_level").valueAsNumber);
      //console.log("zoomout(): ",document.getElementById('freq').value);
      // autoAutoscale(15,true); // 15 for n0
      autoAutoscale(100,true);
      saveSettings();
      try { if (typeof window.showZoomBandwidthPopupForValue === 'function') window.showZoomBandwidthPopupForValue(document.getElementById('zoom_level').valueAsNumber); } catch (e) {}

    }

    function bumpAGCWithFM() {
      const originalMode = document.getElementById('mode').value; // Get the currently selected mode
      sendControl('mode', "M:fm", 100); // Switch to FM mode
      //console.log("Switched to FM mode");

      // Wait for 500 ms before switching back to the original mode
      setTimeout(() => {
        sendControl('mode', "M:" + originalMode, 100); // Switch back to the original mode
        try { applySavedCWShiftIfCW(originalMode); } catch (e) {}
        //console.log("Switched back to original mode: " + originalMode);
      }, 100); // 100 ms delay
    }

    function zoomcenter() {
      // Show warning if overlays are loaded
      if (spectrum && spectrum._overlayTraces && spectrum._overlayTraces.length > 0) {
        //alertOverlayMisalignment();
        spectrum.clearOverlayTrace();
      }
  // Send explicit center (kHz) so backend will center on the tuned frequency
  sendControl('zoom_center', "Z:c:" + document.getElementById('freq').value, 150);
      //console.log("zoom center at level ",document.getElementById("zoom_level").valueAsNumber);
      autoAutoscale(100,true);
      saveSettings();
    }

    function audioReporter(stats) {
    }

    function setZoom() {
      const v = document.getElementById("zoom_level").valueAsNumber;
      // Show warning if overlays are loaded
      if (spectrum && spectrum._overlayTraces && spectrum._overlayTraces.length > 0) {
        //alertOverlayMisalignment();
        spectrum.clearOverlayTrace();
      }
      sendControl('zoom', `Z:${v}`, 150);
      //console.log("setZoom(): ",v,"zoomControlActive=",zoomControlActive);
      //if(!zoomControlActive)  // Mouse wheel turn on zoom control, autoscale - commented this out just let it autoscale when mouse wheel or drag zoom slider
      autoAutoscale(100,false);
      saveSettings();
    }

    // Show alert when overlays may be misaligned due to zoom/center changes
    function alertOverlayMisalignment() {
      alert("Warning: The loaded overlay traces may no longer align with the spectrum due to a zoom or center change. Clear traces (Clear Data in Options) to remove this warning.");
    }

    window.setZoomDuringTraceLoad = setZoomDuringTraceLoad;
    function setZoomDuringTraceLoad() {
      const v = document.getElementById("zoom_level").valueAsNumber;
      sendControl('zoom', `Z:${v}`, 150);
      // No alert for overlay misalignment here
      autoAutoscale(100, false);
      saveSettings();
    }

    function zoomReleased()
    {
      zoomControlActive = false;
      autoAutoscale(0,true);  // we're letting it autoscale all the time, but run it a few times more
      //console.log("Zoom control is inactive");
    }

    let zoomControlActive = false;
    function zoomMouseDown() {
        zoomControlActive = true;
        //console.log("Zoom control is active");
    }

    function zoomMouseUp() {
        zoomControlActive = false;
        //console.log("Zoom control is inactive");
    }

    function onPcmCheckboxChange(checked) {
        try { if (window.localStorage) localStorage.setItem('usePCM', checked ? '1' : '0'); } catch (e) {}
        if (checked) {
          destroyOpusDecoder();
          // If audio is running, switch back to PCM immediately
          const btn = document.getElementById("audio_button");
          if (btn && btn.value === "STOP") {
            sendControl('audio', "O:PCM:" + ssrc.toString(), 50);
          }
          try { ensurePcmPlayer(); } catch (e) {}
        } else {
          initOpusDecoder();
          // If audio is running, switch to Opus immediately
          const btn = document.getElementById("audio_button");
          if (btn && btn.value === "STOP") {
            sendControl('audio', "O:OPUS:" + ssrc.toString(), 50);
          }
        }
    }

    async function prepareAudioStartupMode(modeToReassert) {
        const mode = (modeToReassert || 'am').toLowerCase();
        try { sendControl('mode', 'M:' + mode, undefined, true); } catch (e) {}
        // User presets occasionally need a sideband transition to fully initialize
        // decoder/audio routing in the backend after cold start.
        if (ENABLE_USERMODE_USB_PRIME && (mode === 'isb' || mode === 'user1' || mode === 'user2' || mode === 'user3')) {
          await new Promise((resolve) => setTimeout(resolve, 120));
          try { sendControl('mode', 'M:usb', undefined, true); } catch (e) {}
          await new Promise((resolve) => setTimeout(resolve, 120));
          try { sendControl('mode', 'M:' + mode, undefined, true); } catch (e) {}
        }
        try { applySavedCWShiftIfCW(mode); } catch (e) {}
        await new Promise((resolve) => setTimeout(resolve, 220));
        // Re-send current frequency and filter edges after final mode set.
        try {
          const freqEl = document.getElementById('freq');
          const freqVal = (freqEl && freqEl.value) ? parseFloat(freqEl.value) : (target_frequency/1000.0);
          if (!isNaN(freqVal)) sendControl('freq', 'F:' + Number(freqVal).toFixed(3), undefined, true);
        } catch (e) {}
        try { sendFilterEdges(); } catch (e) {}
        await new Promise((resolve) => setTimeout(resolve, 80));
    }

    async function audio_start_stop()
    {
        var btn = document.getElementById("audio_button");
        if(btn.value==="START") {
          if (!Number.isFinite(ssrc)) {
            console.warn('Audio cannot start until the server assigns a session ID.');
            return;
          }
          const startupGeneration = ++audioStartupGeneration;
          const startupSocket = ws;
          btn.value = "STOP";
          btn.innerHTML = "Stop Audio";
          updateAudioPlaybackStatus();
          const modeEl = document.getElementById('mode');
          const savedPreset = (window.localStorage) ? localStorage.getItem('preset') : null;
          const modeToReassert = savedPreset || (modeEl ? (modeEl.value || 'am') : 'am');
          try {
            if (savedPreset && modeEl && modeEl.value !== savedPreset) modeEl.value = savedPreset;
          } catch (e) {}
          await prepareAudioStartupMode(modeToReassert);
          if (startupGeneration !== audioStartupGeneration || ws !== startupSocket ||
              !ws || ws.readyState !== WebSocket.OPEN) return;
          const usePcm = document.getElementById('pcm_checkbox') &&
                         document.getElementById('pcm_checkbox').checked;
          if (usePcm) {
            destroyOpusDecoder();
            sendControl('audio', "O:PCM:" + ssrc.toString(), 50);
            try { ensurePcmPlayer(); } catch (e) {}
            sendControl('audio', "A:START:"+ssrc.toString(), 50);
          } else {
            const decoderReady = await initOpusDecoder();
            if (startupGeneration !== audioStartupGeneration || ws !== startupSocket ||
                !ws || ws.readyState !== WebSocket.OPEN) return;
            if (!decoderReady) {
              btn.value = "START";
              btn.innerHTML = "Start Audio";
              window.ka9qCwDecoder?.syncAudio();
              document.getElementById('audiospan').textContent = 'Unable to initialize audio. Try Start Audio again.';
              return;
            }
            sendControl('audio', "O:OPUS:" + ssrc.toString(), 50);
            sendControl('audio', "A:START:"+ssrc.toString(), 50);
          }
          // If player or its AudioContext is gone, recreate it using current mode
          try {
            if (usePcm) {
              // PCM playback is configured from backend metadata; do not guess
              // the channel layout from the GUI mode here, because user1/ISB
              // needs the backend-reported stereo configuration.
              try { ensurePcmPlayer(); } catch (e) {}
            }
            // diagnostics disabled
          } catch (e) {}
          const volumeSlider = document.getElementById('volume_control');
          if (volumeSlider) setPlayerVolume(volumeSlider.value);
        } else {
          audioStartupGeneration++;
          btn.value = "START";
          btn.innerHTML = "Start Audio";
          updateAudioPlaybackStatus();
          sendControl('audio', "A:STOP:"+ssrc.toString(), 50);
          // Keep backend encoding selection aligned with the checkbox state.
          const usePcm = document.getElementById('pcm_checkbox') &&
                         document.getElementById('pcm_checkbox').checked;
          sendControl('audio', usePcm ? ("O:PCM:" + ssrc.toString()) : ("O:OPUS:" + ssrc.toString()), 50);
          destroyOpusDecoder();
          try { if (player && typeof player.reset === 'function') player.reset(); } catch (e) {}
        }
    }

function fmtDb1(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(1) : '';
}

function updateRangeValues(){
  //console.log("updateRangeValues() called", spectrum.wf_min_db, spectrum.wf_max_db, spectrum.min_db, spectrum.max_db);
  document.getElementById("waterfall_min").value = fmtDb1(spectrum.wf_min_db);
  document.getElementById("waterfall_max").value = fmtDb1(spectrum.wf_max_db);
  document.getElementById("waterfall_min_range").value = spectrum.wf_min_db;
  document.getElementById("waterfall_max_range").value = spectrum.wf_max_db;
  document.getElementById("spectrum_min").value = fmtDb1(spectrum.min_db);
  document.getElementById("spectrum_max").value = fmtDb1(spectrum.max_db);
  saveSettings();
}

function autoscaleButtonPush() {                      // autoscale button pressed, definitely do autoscale right away
  spectrum.forceAutoscale(100,false);
  //console.log("autoscaleButtonPush() called with start value 100");
  //pending_range_update = true;
}

function autoAutoscale(autoScaleCounterStart,waitToAutoscale = false) {     // Autoscale commanded by a change other than autoscale button press
  if (autoscaleMode === "on" || autoscaleMode === "auto") {
    spectrum.forceAutoscale(autoScaleCounterStart,waitToAutoscale);
  }
}

function baselineUp() {
  spectrum.baselineUp();
  document.getElementById("spectrum_min").value = fmtDb1(spectrum.min_db);
  saveSettings();
}

function baselineDown() {
  spectrum.baselineDown();
  document.getElementById("spectrum_min").value = fmtDb1(spectrum.min_db);
  saveSettings();
}

function rangeIncrease() {
  spectrum.rangeIncrease();
  updateRangeValues();
  saveSettings();
}

function rangeDecrease() {
  spectrum.rangeDecrease();
  updateRangeValues();
  saveSettings();
}

function setWaterfallMin() {
  spectrum.wf_min_db = parseFloat(document.getElementById("waterfall_min_range").value);
  //console.log("setWaterfallMin() called with value=",spectrum.wf_min_db);
  document.getElementById("waterfall_min").value = fmtDb1(spectrum.wf_min_db);
  saveSettings();
}

function setWaterfallMax() {
  spectrum.wf_max_db = parseFloat(document.getElementById("waterfall_max_range").value);
  //console.log("setWaterfallMax() called with value=",spectrum.wf_max_db);
  document.getElementById("waterfall_max").value = fmtDb1(spectrum.wf_max_db);
  saveSettings();
}

function setSpectrumMin() {
  spectrum.min_db = parseFloat(document.getElementById("spectrum_min").value);
  spectrum.setRange(spectrum.min_db, spectrum.max_db);
  saveSettings();
}

function setSpectrumMax() {
  spectrum.max_db = parseFloat(document.getElementById("spectrum_max").value);
  spectrum.setRange(spectrum.min_db, spectrum.max_db);
  saveSettings();
}

function adjustRange(element, event) {
  event.preventDefault(); // Prevent the default scroll behavior

  // Determine the step size based on the element's ID
  let step = 1; // Default step size
  if ((element.id === 'volume_control') || (element.id === 'panner_control')) {
    step = 0.1; // Step size for volume and panner control
  }

  const currentValue = parseFloat(element.value);
  //console.log(`Current value: ${currentValue}, Step: ${step}`);
  // Adjust the value based on scroll direction
  if (event.deltaY < 0) {
    // Scrolling up
    element.value = Math.min(currentValue + step, parseFloat(element.max));
  } else {
    // Scrolling down
    element.value = Math.max(currentValue - step, parseFloat(element.min));
  }

  // Trigger the input event to update the value
  const inputEvent = new Event('input');
  element.dispatchEvent(inputEvent);
}

function level_to_string(f) {
  let bin = spectrum.hz_to_bin(f);
  let s = "";
  if ((bin < 0) || (bin >= binCount)) {
    return;
  }

  let amp = -120.0;
  if ((spectrum.averaging > 0) && (typeof spectrum.binsAverage !== 'undefined') && (spectrum.binsAverage.length > 0)) {
    amp = spectrum.binsAverage[bin];
  } else if (spectrum.bin_copy && spectrum.bin_copy.length > bin) {
    amp = spectrum.bin_copy[bin];
  }

  f /= 1e6;
  // Only call toFixed if amp is a finite number
  if (typeof amp === 'number' && isFinite(amp)) {
    s = f.toFixed(6) + " MHz: " + amp.toFixed(1) + " dBm";
  } else {
    s = f.toFixed(6) + " MHz: N/A dBm";
  }
  return s;
}

function formatUptimeDHMS(seconds) {
    seconds = Math.floor(seconds);
    const days = Math.floor(seconds / 86400);
    seconds = seconds % 86400;
    const hours = Math.floor(seconds / 3600);
    seconds = seconds % 3600;
    const minutes = Math.floor(seconds / 60);
    seconds = seconds % 60;
    let str = "";
    if (days > 0) {
        str += days + "d ";
    }
    str += String(hours).padStart(2, '0') + ":"
        + String(minutes).padStart(2, '0') + ":"
        + String(seconds).padStart(2, '0');
    return str;
}

function update_stats() {
  // GPS time isn't UTC; it started at Sunday January 6, 1980 at 00:00:00 UTC and there have been 18 UTC leap seconds since
  var t = Number(gps_time) / 1e9;
  t+=315964800;
  t-=18;
  var smp = Number(input_samples) / Number(input_samprate);

  // Compute filter bandwidth
  const bw = Math.abs(filter_high - filter_low);

  // Update the signal bar meter and get the noise power, since it computes it
  var noisePower = updateSMeter(power,noise_density_audio,bw,spectrum.maxHold);
  updateAnalogSMeter(power, spectrum.maxHold, noisePower);

  document.getElementById('gps_time').innerHTML = (new Date(t * 1000)).toTimeString();
  //document.getElementById('adc_samples').innerHTML = "ADC samples: " + (Number(input_samples) / 1e9).toFixed(3) + " G";
  document.getElementById('adc_samp_rate').innerHTML = "Fs in: " + (input_samprate / 1e6).toFixed(3) + " MHz";
  document.getElementById('adc_overs').innerHTML = "Overranges: " + ad_over.toLocaleString();
  let seconds_since_over = Number(samples_since_over) / Number(input_samprate);
  // Compute live ADC overload rate (overloads/sec) over a 2-second sliding window.
  const ovlNowMs = Date.now();
  const ovlCount = Number(ad_over) || 0;
  if (!Array.isArray(window._ovlHistory)) window._ovlHistory = [];
  const ovlHist = window._ovlHistory;
  if (ovlHist.length > 0 && ovlCount < ovlHist[ovlHist.length - 1].count) {
    ovlHist.length = 0; // radiod counter reset
  }
  ovlHist.push({ t: ovlNowMs, count: ovlCount });
  const ovlWindowMs = 2000;
  while (ovlHist.length > 2 && ovlNowMs - ovlHist[1].t >= ovlWindowMs) {
    ovlHist.shift();
  }
  let overloadRate = 0;
  if (ovlHist.length >= 2) {
    const dtSec = (ovlHist[ovlHist.length - 1].t - ovlHist[0].t) / 1000;
    const dCount = ovlHist[ovlHist.length - 1].count - ovlHist[0].count;
    if (dtSec > 0 && dCount > 0) overloadRate = dCount / dtSec;
  }
  const overload = document.getElementById('ovl-value');
  if (overload) {
    if (overloadRate > 0) {
      overload.value = overloadRate >= 1000
        ? `${(overloadRate / 1000).toFixed(1)}k/s`
        : overloadRate >= 10
          ? `${Math.round(overloadRate)}/s`
          : `${overloadRate.toFixed(1)}/s`;
      const pct = Math.max(15, Math.min(100, 15 + ((Math.log10(Math.max(overloadRate, 0.25)) + 0.6) / 3.6) * 85));
      overload.style.setProperty('--ovl-pct', `${pct.toFixed(1)}%`);
      overload.classList.toggle('is-warn', overloadRate < 10);
      overload.classList.toggle('is-alert', overloadRate >= 10);
    } else {
      overload.value = '0/s';
      overload.style.setProperty('--ovl-pct', '0%');
      overload.classList.remove('is-warn', 'is-alert');
    }
    const ovlTip = ovlCount > 0
      ? `ADC overload rate (2 s window) — Total overranges: ${ad_over.toLocaleString()} | Last overrange: ${formatUptimeDHMS(Number(seconds_since_over))} ago`
      : 'ADC overload rate (2 s window) — No overranges since radiod start';
    overload.title = ovlTip;
    if (overload.parentElement) overload.parentElement.title = ovlTip;
  }
  document.getElementById('adc_last_over').innerHTML = "Last overrange: " + formatUptimeDHMS(Number(seconds_since_over));
  try {
    document.getElementById('filter_drops').textContent = `Filter Drops: ${filter_drops.toLocaleString()}`;
  } catch (e) {}
  try {
    document.getElementById('output_errors').textContent = `Output errors: ${output_errors.toString()}`;
  } catch (e) {}
  try {
    const latEl = document.getElementById('audio_latency');
    const rateEl = document.getElementById('audio_rate_drift');
    const syncEl = document.getElementById('audio_sync_counts');
    const audioBtn = document.getElementById('audio_button');
    const audioRunning = !!(audioBtn && audioBtn.value === 'STOP');
    if (player && typeof player.getStats === 'function') {
      const st = player.getStats();
      if (latEl) {
        if (audioRunning && st.active) {
          latEl.textContent = `Audio latency: ${Math.round(st.totalLatencyMs)} ms (buf ${Math.round(st.bufferMs)} ms)`;
          latEl.title = `Buffered queue: ${st.bufferMs.toFixed(1)} ms | Browser output latency: ${st.outputLatencyMs.toFixed(1)} ms`;
        } else {
          latEl.textContent = audioRunning ? 'Audio latency: waiting' : 'Audio latency: off';
          latEl.title = 'Live Web Audio playback buffer + output latency';
        }
      }
      if (rateEl) {
        if (audioRunning && st.active) {
          const ppm = Math.round((st.playbackRate - 1.0) * 1e6);
          const sign = ppm > 0 ? '+' : '';
          rateEl.textContent = `Audio rate: ${st.playbackRate.toFixed(4)}x (${sign}${ppm} ppm)`;
        } else {
          rateEl.textContent = 'Audio rate: --';
        }
      }
      if (syncEl) {
        syncEl.textContent = `Underruns: ${st.underruns} | Resyncs: ${st.resyncs}`;
      }
    }
  } catch (e) {}
    document.getElementById('noise_bw').innerHTML = "Noise BW: " + noise_bw.toFixed(1) + " Hz " + (10*Math.log10(noise_bw/binWidthHz)).toFixed(1) + " dB";
  document.getElementById('uptime').innerHTML = "Uptime: " + formatUptimeDHMS(smp);
  document.getElementById('rf_gain').innerHTML = "RF Gain: " + rf_gain.toFixed(1) + " dB";
  document.getElementById('rf_attn').innerHTML = "RF Atten: " + rf_atten.toFixed(1) + " dB";
  document.getElementById('rf_cal').innerHTML = "RF lev cal: " + rf_level_cal.toFixed(1) + " dB";
  document.getElementById('rf_agc').innerHTML = (rf_agc==1 ? "RF AGC: enabled" : "RF AGC: disabled");
  document.getElementById('if_power').innerHTML = "A/D: " + if_power.toFixed(1) + " dBFS";
  document.getElementById('noise_density').innerHTML = `N<sub>0</sub>: ${noise_density_audio.toFixed(1)} dBmJ, Noise power at BW ${bw.toLocaleString()}: ${noisePower.toFixed(1)} dBm`;
  document.getElementById('bins').textContent = `Bins: ${binCount.toLocaleString()}`;
  // Show bin width and zoom level
  let zoomLevel = '';
  try {
    const zoomElem = document.getElementById('zoom_level');
    if (zoomElem) {
      if (typeof zoomElem.value !== 'undefined' && zoomElem.value !== '') {
        zoomLevel = zoomElem.value;
      } else if (zoomElem.textContent && zoomElem.textContent.trim() !== '') {
        zoomLevel = zoomElem.textContent.trim();
      }
    }
  } catch (e) {
    // fallback to empty if any error
  }
  document.getElementById('hz_per_bin').textContent = `Bin width: ${binWidthHz.toLocaleString()} Hz` + (zoomLevel !== '' ? `, Zoom: ${zoomLevel}` : '');
  // Update the fft_avg_input value (number input)
  const fftAvgInput = document.getElementById('fft_avg_input');
  if (fftAvgInput) {
    fftAvgInput.value = spectrum.averaging;
  }
  // Update the spectrum_average_input value (number input)
  const spectrumAvgInputEl = document.getElementById('spectrum_average_input');
  if (spectrumAvgInputEl) {
    spectrumAvgInputEl.value = spectrum_average;
  }
  document.getElementById('decay').innerHTML = "Decay: " + spectrum.decay.toString();
  updateRxRateDisplay();
  if (typeof ssrc !== 'undefined') {
    document.getElementById('ssrc').innerHTML = "SSRC: " + ssrc.toString();
  }
  const versionText = "Version: v" + webserver_version;
  const versionEl = document.getElementById('version');
  if (versionEl) versionEl.textContent = versionText;
  const helpVersionEl = document.getElementById('help_version');
  if (helpVersionEl) helpVersionEl.textContent = versionText;
  let bin = spectrum.hz_to_bin(spectrum.frequency);
  document.getElementById("cursor_data").textContent = "Tune: " + level_to_string(spectrum.frequency) + " @bin: " + bin.toLocaleString();
  // Use Math.round and .toLocaleString for centerHz to avoid floating-point artifacts
  const centerKHz = Math.round(centerHz) / 1000; // rounds , then divides to get kHz
  document.getElementById("span").textContent = `Span (kHz): ${(lowHz / 1000.0).toLocaleString()} to ${(highHz / 1000.0).toLocaleString()} width: ${((highHz - lowHz)/1000).toLocaleString()} center: ${centerKHz.toLocaleString(undefined, {minimumFractionDigits: 3, maximumFractionDigits: 3})}`;

  document.getElementById('bandwidth').value = Number.isFinite(bw) ? `${bw.toLocaleString()} Hz` : '—';
  const cursorReadout = document.getElementById('ge_data');
  cursorReadout.hidden = !spectrum.cursor_active;
  if (spectrum.cursor_active) cursorReadout.textContent = 'Cursor: ' + level_to_string(spectrum.cursor_freq);
  return;
}
// --- FFT Averaging input box event handler ---
function setupFftAvgInput() {
  const fftAvgInput = document.getElementById('fft_avg_input');
  if (!fftAvgInput) return;
  // Set min/max if not already set
  fftAvgInput.min = 1;
  fftAvgInput.max = 50; // Set max to 50 for more flexibility
  // Set step to 1 for integer input
  fftAvgInput.step = 1;
  // Set initial value
  fftAvgInput.value = spectrum.averaging;
  // Listen for user changes immediately (caret, typing, etc)
  //console.log(setupFftAvgInput, " called with initial value: ", spectrum.averaging);
  fftAvgInput.addEventListener('input', function () {
    let val = parseInt(fftAvgInput.value, 10);
    //console.log("FFT averaging input changed to: ", val);
    if (isNaN(val) || val < 1) val = 1;
    if (val > fftAvgInput.max) val = fftAvgInput.max;
    if (val !== spectrum.averaging) {
      spectrum.averaging = val;
      if (typeof spectrum.setAveraging === 'function') {
        spectrum.setAveraging(val);
      }
      fftAvgInput.value = val; // Clamp value in UI
      //saveSettings();
      //console.log("FFT averaging set to: ", val);
    }
    //update_stats(); // Refresh UI
  });
}

// --- Spectrum Averaging input box event handler ---
function setupSpectrumAvgInput() {
  const el = document.getElementById('spectrum_average_input');
  if (!el) return;
  el.min = 1;
  el.max = 150;
  el.step = 1;
  el.value = spectrum_average;
  // Throttle backend sends only for repeated ArrowUp/ArrowDown interactions
  let lastSendTime = 0;
  let pendingSend = null;
  let sendTimer = null;
  const MIN_INTERVAL_MS = 333; // ~3 sends per second
  let arrowActive = false; // true while ArrowUp/Down are depressed (including autorepeat)

  function doSend(val) {
    try {
      const msg = 'g:' + val.toString();
      // Use throttled sender to avoid bursts on Arrow holds
      try {
        sendControl('spectrum_avg', msg, 333);
      } catch (e) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(msg); } catch (e2) { pendingSpectrumAverage = { val: val, time: Date.now() }; }
        } else {
          pendingSpectrumAverage = { val: val, time: Date.now() };
        }
      }
    } catch (e) { console.error('Failed to send spectrum average:', e); }
  }

  function scheduleSend(val) {
    const now = Date.now();
    const elapsed = now - lastSendTime;
    if (elapsed >= MIN_INTERVAL_MS && !sendTimer) {
      lastSendTime = now;
      doSend(val);
      pendingSend = null;
    } else {
      pendingSend = val;
      if (!sendTimer) {
        sendTimer = setTimeout(function () {
          sendTimer = null;
          if (pendingSend !== null) {
            lastSendTime = Date.now();
            doSend(pendingSend);
            pendingSend = null;
          }
        }, Math.max(0, MIN_INTERVAL_MS - elapsed));
      }
    }
  }

  el.addEventListener('input', function () {
    let val = parseInt(el.value, 10);
    if (isNaN(val) || val < 1) val = 1;
    if (val > el.max) val = el.max;
    if (val !== spectrum_average) {
      spectrum_average = val;
      // persist new setting
      saveSettings();
      // If user is using arrow keys, rate-limit; otherwise send immediately
      if (arrowActive) {
        scheduleSend(spectrum_average);
      } else {
        lastSendTime = Date.now();
        doSend(spectrum_average);
      }
    }
    el.value = val; // clamp in UI
  });

  // Track ArrowUp/ArrowDown key activity so holds are rate-limited
  el.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      arrowActive = true;
    }
  });

  // On keyup (anywhere) clear arrow state and ensure the latest value is sent
  document.addEventListener('keyup', function (e) {
    if (!arrowActive) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    arrowActive = false;
    // flush pending send but still respect MIN_INTERVAL_MS
    if (pendingSend !== null) {
      const now = Date.now();
      const elapsed = now - lastSendTime;
      if (elapsed >= MIN_INTERVAL_MS && !sendTimer) {
        lastSendTime = now;
        doSend(pendingSend);
        pendingSend = null;
      } else if (!sendTimer) {
        sendTimer = setTimeout(function () {
          sendTimer = null;
          if (pendingSend !== null) {
            lastSendTime = Date.now();
            doSend(pendingSend);
            pendingSend = null;
          }
        }, Math.max(0, MIN_INTERVAL_MS - elapsed));
      }
    }
  });
}

async function getVersion() {
  const url = "version.json";
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Response status: ${response.status}`);
    }

    const json = await response.json();
    console.log("Webserver version reply: ", json);
    webserver_version = json.Version;
    const versionText = "Version: v" + webserver_version;
    const versionEl = document.getElementById('version');
    if (versionEl) versionEl.textContent = versionText;
    const helpVersionEl = document.getElementById('help_version');
    if (helpVersionEl) helpVersionEl.textContent = versionText;
  } catch (error) {
    console.error(error.message);
  }
}

function buildCSV() {
   var t = Number(gps_time) / 1e9;
  t += 315964800;
  t -= 18;
  const smp = Number(input_samples) / Number(input_samprate);
  // Guard against BigInt/Number mixing for samples_since_over
  const lastOverSec = (Number(input_samprate) > 0) ? (Number(samples_since_over) / Number(input_samprate)).toFixed(3) : "0";
  const data = [
    ["description", `"${document.title}"`],
    ["gps_time", (new Date(t * 1000)).toTimeString()],
    ["adc_samples", (Number(input_samples)).toFixed(0)],
    ["adc_samp_rate", (input_samprate).toFixed(0)],
    ["adc_overs", ad_over.toString()],
    ["adc_last_over", lastOverSec],
    ["uptime", smp.toFixed(1)],
    ["rf_gain", rf_gain.toFixed(1)],
    ["rf_attn", rf_atten.toFixed(1)],
    ["rf_cal", rf_level_cal.toFixed(1)],
    ["rf_agc", rf_agc==1],
    ["if_power", if_power.toFixed(1)],
    ["noise_density audio", noise_density_audio.toFixed(1)],
    ["bins", binCount],
    ["bin_width", binWidthHz],
    ["blocks", blocks_since_last_poll.toString()],
    ["fft_avg", spectrum.averaging.toString()],
    ["decay", spectrum.decay.toString()],
    ["baseband_power", power.toFixed(1)],
    ["ssrc", ssrc.toString()],
    ["webserver_version", webserver_version.toString()],
    ["tune_hz", spectrum.frequency],
    ["tune_level", `"${level_to_string(spectrum.frequency)}"`],
    ["cursor_hz", spectrum.cursor_freq],
    ["cursor_level", `"${level_to_string(spectrum.cursor_freq)}"`],
    ["start_hz", lowHz],
    ["stop_hz", highHz],
    ["span_hz", spanHz],
    ["center_hz", centerHz],
    ["waterfall_width", document.getElementById('waterfall').width],
    ["filter_low", filter_low],
    ["filter_high", filter_high],
    ["notes", `"${document.getElementById('note_text').value}"`],
  ];

  var csvContent = data.map(row => row.join(",")).join("\n");

  csvContent += "\n\nBin, Amplitude (dB?), Average (dB?), Max hold (dB?), Min hold (dB?)\n";
  for(let i = 0; i < binCount; i++) {
    let b = (typeof spectrum.bin_copy !== 'undefined') ? spectrum.bin_copy[i].toFixed(3) : "";
    let a = (typeof spectrum.binsAverage !== 'undefined') ? spectrum.binsAverage[i].toFixed(3) : "";
    let m = (typeof spectrum.binsMax !== 'undefined') ? spectrum.binsMax[i].toFixed(3) : "";
    let n = (typeof spectrum.binsMin !== 'undefined') ? spectrum.binsMin[i].toFixed(3) : "";
    csvContent += `${i}, ${b}, ${a}, ${m}, ${n}\n`;
  }
  return csvContent
}

function dumpCSV() {
  var csvFile = "data:text/csv;charset=utf-8," + buildCSV();

  const d = new Date();
  // Format as HH_MM_SS (no fractional seconds)
  const pad = n => String(n).padStart(2, '0');
  const timestring = `${pad(d.getHours())}_${pad(d.getMinutes())}_${pad(d.getSeconds())}`;

  var encodedUri = encodeURI(csvFile);
  var link = document.createElement("a");
  link.setAttribute("href", encodedUri);
  link.setAttribute("download", `info_${timestring}.csv`);
  document.body.appendChild(link);
  link.click();
  dumpHTML();
}

function buildScreenshot() {
  const c = document.getElementById("waterfall");
  const i = c.toDataURL();
  const stat = document.getElementById("stat_div").innerHTML.replace(/(\r\n|\n|\r)/gm, "");
  const note = `${document.getElementById('note_text').value}`;
  var htmlContent =
    `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${document.title}</title>
</head>
<body>
  <h1 id="heading">${document.title}</h1>
  <canvas id="waterfall" tabindex="1"></canvas>
  <div id="stat_div"></div>
  <div id="note_div"><textarea id="note_text" class="no-scrollbars"></textarea></div>
  <script>
  window.addEventListener("load", function(){
  const screenshot = "${i.toString()}";
  const canvas = document.getElementById('waterfall');
  canvas.width = ${c.width};
  canvas.height = ${c.height};
  const ctx = canvas.getContext('2d');
  const myImage = new Image();
  myImage.src = screenshot;

  document.getElementById("stat_div").innerHTML = '${stat.toString()}';
  document.getElementById("note_text").value = \`${note}\`;

  myImage.onload = function() {
    ctx.drawImage(myImage, 0, 0);
    }
});

  </script>
  </body>
</html>
`;
  return htmlContent;
}

function dumpHTML() {
  const htmlFile = "data:text/html;charset=utf-8," + buildScreenshot();
  const d = new Date();
  // Format as HH_MM_SS (no fractional seconds)
  const pad = n => String(n).padStart(2, '0');
  const timestring = `${pad(d.getHours())}_${pad(d.getMinutes())}_${pad(d.getSeconds())}`;
  const encodedUri = encodeURI(htmlFile);
  const link = document.createElement("a");
  link.setAttribute("href", encodedUri);
  link.setAttribute("download", `info_${timestring}.html`);
  document.body.appendChild(link);
  link.click();
}

let settingsReady = false; // Block saves until after settings are loaded and UI is initialized
let frequencyMemoriesInitialized = false;
function saveSettings() {
  if (!settingsReady) return; // Prevent saves during initialization
  localStorage.setItem("tune_hz", spectrum.frequency.toString());
  localStorage.setItem("zoom_level", document.getElementById("zoom_level").valueAsNumber);
  localStorage.setItem("min_db", spectrum.min_db.toString())
  localStorage.setItem("max_db", spectrum.max_db.toString())
  localStorage.setItem("graticuleIncrement", spectrum.graticuleIncrement.toString())
  localStorage.setItem("wf_min_db", spectrum.wf_min_db.toString())
  localStorage.setItem("wf_max_db", spectrum.wf_max_db.toString())
  localStorage.setItem("spectrum_percent", spectrum.spectrumPercent.toString());
  localStorage.setItem("spectrum_center_hz", spectrum.centerHz.toString());
  localStorage.setItem("averaging", spectrum.averaging.toString());
  localStorage.setItem("spectrum_average", spectrum_average.toString());
  localStorage.setItem("maxHold", spectrum.maxHold.toString());
  localStorage.setItem("paused", spectrum.paused.toString());
  localStorage.setItem("decay", spectrum.decay.toString());
  localStorage.setItem("cursor_active", spectrum.cursor_active.toString());
  localStorage.setItem("preset", document.getElementById("mode").value);
  localStorage.setItem("step", document.getElementById("step").value.toString());
  saveStepByModeGroup();
  localStorage.setItem("colorIndex", document.getElementById("colormap").value.toString());
  localStorage.setItem("cursor_freq", spectrum.cursor_freq.toString());
  localStorage.setItem("check_max", document.getElementById("check_max").checked.toString());
  localStorage.setItem("check_min", document.getElementById("check_min").checked.toString());
  localStorage.setItem("switchModesByFrequency", document.getElementById("cksbFrequency").checked.toString());
  localStorage.setItem("startAudioOnLaunch", document.getElementById("startAudioOnLaunch").checked.toString());
  localStorage.setItem("autoscaleMode", autoscaleMode);
  localStorage.setItem("enableBandEdges", enableBandEdges);
  try { localStorage.setItem("keepFreqCentered", (document.getElementById("ckKeepFreqCentered") && document.getElementById("ckKeepFreqCentered").checked) ? "true" : "false"); } catch (e) {}
  var volumeControlNumber = document.getElementById("volume_control").valueAsNumber;
  //console.log("Saving volume control: ", volumeControl);
  localStorage.setItem("volume_control", volumeControlNumber);
  try {
    const pEl = document.getElementById('panner_control');
    if (pEl) {
      const pval = Number(pEl.value);
      if (!Number.isNaN(pval)) localStorage.setItem('panner_value', pval);
    }
  } catch (e) {}
  try { localStorage.setItem("usePCM", (document.getElementById("pcm_checkbox") && document.getElementById("pcm_checkbox").checked) ? "1" : "0"); } catch (e) {}
}

// Set panner value for audio output and persist it. Best-effort only —
// some players may not expose an API for panning; this function stores
// the preference and calls into the player if possible.
function setPanner(value) {
  try {
    const v = Number(value);
    const fader = document.getElementById('panner_control');
    if (fader && Number.isFinite(v)) {
      // Same equal-power scale as the Receiver Console's mono pan fader.
      const angle = (Math.max(-1, Math.min(1, v)) + 1) * Math.PI / 4;
      const left = Math.cos(angle), right = Math.sin(angle);
      const peak = Math.max(left, right);
      fader.style.setProperty('--pan-left', (left / peak).toFixed(3));
      fader.style.setProperty('--pan-right', (right / peak).toFixed(3));
    }
    if (typeof player !== 'undefined' && player) {
      // Prefer a built-in pan API if present
      try { if (typeof player.pan === 'function') { player.pan(v); } } catch (e) {}
      // If WebAudio is available, attempt to create/apply a StereoPannerNode
      try {
        const ac = player.audioCtx || (player && player._audioCtx) || null;
        if (ac && typeof ac.createStereoPanner === 'function') {
          if (!window.__ka9q_stereo_panner) {
            window.__ka9q_stereo_panner = ac.createStereoPanner();
            // Best-effort hookup: connect panner to destination if possible
            try { window.__ka9q_stereo_panner.connect(ac.destination); } catch (e) {}
          }
          try { window.__ka9q_stereo_panner.pan.value = v; } catch (e) {}
        }
      } catch (e) {}
    }
  } catch (e) {}
  try { if (window.localStorage) localStorage.setItem('panner_value', String(value)); } catch (e) {}
}

// Global delegation fallback: ensure panner changes are handled even if the
// element's direct listener wasn't bound yet (applies immediately).
try {
  document.addEventListener('input', function (e) {
    try {
      if (!e || !e.target) return;
      if (e.target.id === 'panner_control') {
        try { setPanner(e.target.value); } catch (err) {}
        try { if (window.localStorage) localStorage.setItem('panner_value', String(e.target.value)); } catch (err) {}
      }
    } catch (ee) {}
  });
} catch (e) {}

// Apply saved panner value (best-effort). Reads from localStorage and calls
// `setPanner()` so the panner is applied after any newly-created player.
function applySavedPanner() {
  try {
    if (!window.localStorage) return;
    const v = localStorage.getItem('panner_value');
    if (v === null) return;
    const pv = Number(v);
    if (Number.isNaN(pv)) return;
    try { setPanner(pv); } catch (e) {}
  } catch (e) {}
}

function checkMaxMinChanged(){  // Save the check boxes for show max and min
  saveSettings();
}

const MEMORY_SLOT_COUNT = 100;

function setDefaultSettings(writeToStorage = true) {
  if (writeToStorage) console.log("Setting default settings");
  spectrum.averaging = 10;
  spectrum.frequency = 10000000;
  frequencyHz = 10000000;
  target_frequency = 10000000;
  spectrum.min_db = -115;
  document.getElementById("spectrum_min").value = fmtDb1(spectrum.min_db);
  spectrum.max_db = -35;
  document.getElementById("spectrum_max").value = fmtDb1(spectrum.max_db);
  spectrum.wf_min_db = -115;
  spectrum.graticuleIncrement = 10;
  document.getElementById("waterfall_min").value = fmtDb1(spectrum.wf_min_db);
  spectrum.wf_max_db = -35;
  document.getElementById("waterfall_max").value = fmtDb1(spectrum.wf_max_db);
  spectrum.spectrumPercent = 65;
  spectrum.centerHz = 10000000;
  centerHz = spectrum.centerHz;
  target_center = centerHz;
  spectrum.maxHold = true;
  document.getElementById("max_hold").checked = spectrum.maxHold;
  spectrum.paused = false;
  try { spectrum.updatePauseButtons(); } catch (e) {}
  spectrum.decay = 1;
  spectrum.cursor_active = false;
  document.getElementById("mode").value = "am";
  window.ka9qCwDecoder?.syncMode();
  window.ka9qNotches?.syncMode();
  // Keep target_preset in sync with the UI default mode
  target_preset = document.getElementById("mode").value;
  stepByModeGroup = {};
  applyStepForMode(target_preset);
  document.getElementById("colormap").value = 9;
  spectrum.colorIndex = 9;
  document.getElementById("zoom_level").value =6;
  target_zoom_level = 6;
  spectrum.cursor_freq = 10000000;
  spectrum.check_max = false;
  spectrum.check_min = false;
  // Ensure the DOM checkboxes match the spectrum defaults
  try {
    const elCheckMax = document.getElementById("check_max");
    if (elCheckMax) elCheckMax.checked = false;
  } catch (e) {}
  try {
    const elCheckMin = document.getElementById("check_min");
    if (elCheckMin) elCheckMin.checked = false;
  } catch (e) {}
  switchModesByFrequency = true;
  document.getElementById("cksbFrequency").checked = switchModesByFrequency;
  document.getElementById("startAudioOnLaunch").checked = true;
  autoscaleMode = "on";
  document.getElementById("autoscaleModeSelect").value = "on";
  enableBandEdges = false; // Default to not show band edges
  var beEl = document.getElementById('ckShowBandEdges');
  if (beEl) beEl.checked = enableBandEdges;
  const MEMORY_KEY = 'frequency_memories';
  // Use the configured number of entries to match the memories subsystem expectations
  // Each memory is an object: { freq: string, desc: string, mode: string }
  let memories = Array.from({ length: MEMORY_SLOT_COUNT }, (_, i) => ({ freq: "", desc: "", mode: "" }));
  // Initialize memory 0 to WWV10 @ 10,000 kHz AM (10000000 Hz) when creating defaults
  memories[0] = { freq: "10000000", desc: "WWV 10MHz", mode: "am" };
  if (writeToStorage) {
    try { localStorage.setItem(MEMORY_KEY, JSON.stringify(memories)); } catch (e) {}
    try { localStorage.setItem("volume_control", 1.0); } catch (e) {}
    try { setPlayerVolume(1.0); } catch (e) {}
    try { document.getElementById("volume_control").value = 1.0; } catch (e) {}
    try { saveQuickBWPreset(); } catch (e) {}
  } else {
    // still set in-memory default for player volume and DOM
    try { setPlayerVolume(1.0); } catch (e) {}
    try { document.getElementById("volume_control").value = 1.0; } catch (e) {}
  }
  // If requested, also persist all the other UI/spectrum defaults so localStorage
  // contains the full set that `saveSettings()` expects.
  if (writeToStorage) {
    try { localStorage.setItem("tune_hz", spectrum.frequency.toString()); } catch (e) {}
    try { localStorage.setItem("zoom_level", document.getElementById("zoom_level").value.toString()); } catch (e) {}
    try { localStorage.setItem("min_db", spectrum.min_db.toString()); } catch (e) {}
    try { localStorage.setItem("max_db", spectrum.max_db.toString()); } catch (e) {}
    try { localStorage.setItem("graticuleIncrement", spectrum.graticuleIncrement.toString()); } catch (e) {}
    try { localStorage.setItem("wf_min_db", spectrum.wf_min_db.toString()); } catch (e) {}
    try { localStorage.setItem("wf_max_db", spectrum.wf_max_db.toString()); } catch (e) {}
    try { localStorage.setItem("spectrum_percent", spectrum.spectrumPercent.toString()); } catch (e) {}
    try { localStorage.setItem("spectrum_center_hz", spectrum.centerHz.toString()); } catch (e) {}
    try { localStorage.setItem("averaging", spectrum.averaging.toString()); } catch (e) {}
    try { localStorage.setItem("maxHold", spectrum.maxHold.toString()); } catch (e) {}
    try { localStorage.setItem("paused", spectrum.paused.toString()); } catch (e) {}
    try { localStorage.setItem("decay", spectrum.decay.toString()); } catch (e) {}
    try { localStorage.setItem("cursor_active", spectrum.cursor_active.toString()); } catch (e) {}
    try { localStorage.setItem("preset", document.getElementById("mode").value); } catch (e) {}
    try { localStorage.setItem("step", document.getElementById("step").value.toString()); } catch (e) {}
    saveStepByModeGroup();
    try { localStorage.setItem("colorIndex", document.getElementById("colormap").value.toString()); } catch (e) {}
    try { localStorage.setItem("cursor_freq", spectrum.cursor_freq.toString()); } catch (e) {}
    try { localStorage.setItem("check_max", (document.getElementById("check_max") && document.getElementById("check_max").checked) ? "true" : "false"); } catch (e) {}
    try { localStorage.setItem("check_min", (document.getElementById("check_min") && document.getElementById("check_min").checked) ? "true" : "false"); } catch (e) {}
    try { localStorage.setItem("switchModesByFrequency", (document.getElementById("cksbFrequency") && document.getElementById("cksbFrequency").checked) ? "true" : "false"); } catch (e) {}
    try { localStorage.setItem("startAudioOnLaunch", document.getElementById("startAudioOnLaunch").checked.toString()); } catch (e) { console.warn('Failed to save audio startup setting:', e); }
    try { localStorage.setItem("autoscaleMode", autoscaleMode); } catch (e) {}
    try { localStorage.setItem("enableBandEdges", enableBandEdges ? "true" : "false"); } catch (e) {}
  }
}

function loadSettings() {
  try { console.log(`localStorage.length = ${localStorage.length}`); } catch (e) {}
  if (typeof localStorage === 'undefined') return false;
  try { if (localStorage.length === 0) return false; } catch (e) {}

  const getLS = (k, parser, fallback) => {
    try {
      const v = localStorage.getItem(k);
      if (v === null || v === undefined) return fallback;
      return parser ? parser(v) : v;
    } catch (e) {
      return fallback;
    }
  };

  spectrum.averaging = getLS("averaging", v => parseInt(v, 10), spectrum.averaging);
  spectrum_average = getLS("spectrum_average", v => parseInt(v, 10), spectrum_average);
  let tune = getLS("tune_hz", v => parseFloat(v), spectrum.frequency);
  // Heuristic: if stored value is small (e.g. 3755) it's likely kHz not Hz
  // convert to Hz so UI shows the expected value at startup.
  try {
    if (typeof tune === 'number' && isFinite(tune) && tune > 0 && tune < 10000) {
      console.debug('[radio.js] loadSettings: converting stored tune_hz (assumed kHz) to Hz:', tune, '->', tune * 1000);
      tune = Math.round(tune * 1000);
    }
  } catch (e) { console.debug('[radio.js] loadSettings tune conversion error', e); }
  spectrum.frequency = tune;
  frequencyHz = tune;
  target_frequency = frequencyHz;

  spectrum.min_db = getLS("min_db", v => parseFloat(v), spectrum.min_db);
  try { document.getElementById("spectrum_min").value = fmtDb1(spectrum.min_db); } catch (e) {}

  spectrum.max_db = getLS("max_db", v => parseFloat(v), spectrum.max_db);
  try { document.getElementById("spectrum_max").value = fmtDb1(spectrum.max_db); } catch (e) {}

  spectrum.wf_min_db = getLS("wf_min_db", v => parseFloat(v), spectrum.wf_min_db);
  spectrum.graticuleIncrement = getLS("graticuleIncrement", v => parseFloat(v), spectrum.graticuleIncrement);
  try { document.getElementById("waterfall_min").value = fmtDb1(spectrum.wf_min_db); } catch (e) {}

  spectrum.wf_max_db = getLS("wf_max_db", v => parseFloat(v), spectrum.wf_max_db);
  try { document.getElementById("waterfall_max").value = fmtDb1(spectrum.wf_max_db); } catch (e) {}

  // waterfall bias: how much to bias waterfall autoscale floor/ceiling (persisted)
  spectrum.waterfallBias = getLS("waterfallBias", v => parseFloat(v), (typeof spectrum.waterfallBias !== 'undefined' ? spectrum.waterfallBias : 5));
  try { document.getElementById("waterfallBiasInput").value = spectrum.waterfallBias; } catch (e) {}

  spectrum.spectrumPercent = getLS("spectrum_percent", v => parseFloat(v), spectrum.spectrumPercent);
  spectrum.centerHz = getLS("spectrum_center_hz", v => parseFloat(v), spectrum.centerHz);
  centerHz = spectrum.centerHz;
  target_center = centerHz;

  spectrum.maxHold = getLS("maxHold", v => (v === "true"), spectrum.maxHold);
  try { document.getElementById("max_hold").checked = spectrum.maxHold; } catch (e) {}

  spectrum.paused = getLS("paused", v => (v === "true"), spectrum.paused);
  // Sync both pause buttons to reflect loaded pause state
  try { spectrum.updatePauseButtons(); } catch (e) {}
  spectrum.decay = getLS("decay", v => parseFloat(v), spectrum.decay);
  spectrum.cursor_active = getLS("cursor_active", v => (v === "true"), spectrum.cursor_active);

  const preset = getLS("preset", v => v, null);
  if (preset !== null) {
    try { document.getElementById("mode").value = preset; } catch (e) {}
    target_preset = preset;
  }
  window.ka9qCwDecoder?.syncMode();
  window.ka9qNotches?.syncMode();
  const savedCWShift = getSavedCWShift();
  if (savedCWShift !== null) {
    if (isCWMode(preset || target_preset)) shiftHz = savedCWShift;
    try { const si = document.getElementById('shiftInput'); if (si) si.value = savedCWShift.toFixed(0); } catch (e) {}
  }

  loadStepByModeGroup();
  const legacyStep = getLS("step", v => parseInt(v, 10), null);
  const initialMode = (preset !== null) ? preset : ((document.getElementById("mode") && document.getElementById("mode").value) || target_preset);
  const initialGroup = getStepModeGroup(initialMode);
  if (stepByModeGroup[initialGroup] === undefined && isValidStepValue(legacyStep)) {
    stepByModeGroup[initialGroup] = legacyStep;
  }
  applyStepForMode(initialMode, legacyStep);

  const colorIndex = getLS("colorIndex", v => parseInt(v, 10), spectrum.colorIndex);
  try { document.getElementById("colormap").value = colorIndex; } catch (e) {}
  spectrum.colorIndex = colorIndex;


  const zoomLv = getLS("zoom_level", v => parseInt(v, 10), target_zoom_level);
  try { document.getElementById("zoom_level").value = zoomLv; } catch (e) {}
  target_zoom_level = zoomLv;

  spectrum.cursor_freq = getLS("cursor_freq", v => parseFloat(v), spectrum.cursor_freq);

  const elCheckMax = document.getElementById("check_max");
  const ckMaxVal = getLS("check_max", v => (v === "true"), spectrum.check_max);
  spectrum.check_max = ckMaxVal;
  if (elCheckMax) elCheckMax.checked = ckMaxVal;

  const elCheckMin = document.getElementById("check_min");
  const ckMinVal = getLS("check_min", v => (v === "true"), spectrum.check_min);
  spectrum.check_min = ckMinVal;
  if (elCheckMin) elCheckMin.checked = ckMinVal;

  switchModesByFrequency = getLS("switchModesByFrequency", v => (v === "true"), switchModesByFrequency);
  try { document.getElementById("cksbFrequency").checked = switchModesByFrequency; } catch (e) {}

  document.getElementById("startAudioOnLaunch").checked = getLS("startAudioOnLaunch", v => v === "true", true);

  // Load autoscaleMode with migration from old boolean value
  let storedValue = getLS("autoscaleMode", v => v, null);
  if (storedValue === null) {
    // Try to migrate from old onlyAutoscaleByButton setting
    let oldValue = getLS("onlyAutoscaleByButton", v => (v === "true"), null);
    autoscaleMode = (oldValue === true) ? "off" : "on"; // true (manual only) -> "off", false (auto) -> "on"
  } else {
    autoscaleMode = (storedValue === "off" || storedValue === "on" || storedValue === "auto") ? storedValue : "on";
  }
  try { document.getElementById("autoscaleModeSelect").value = autoscaleMode; } catch (e) {}

  enableBandEdges = getLS("enableBandEdges", v => (v === "true"), enableBandEdges);
  try { const beEl = document.getElementById('ckShowBandEdges'); if (beEl) beEl.checked = enableBandEdges; } catch (e) {}
  // adoptOnParameterMismatch client-side option removed; adoption is driven by backend shift
  // Keep Frequency Centered (KFC) persisted setting
  const kfcVal = getLS("keepFreqCentered", v => (v === "true"), false);
  window.keepFreqCentered = kfcVal;
  try { const kfcel = document.getElementById('ckKeepFreqCentered'); if (kfcel) kfcel.checked = kfcVal; } catch (e) {}
  try { const kfcel = document.getElementById('ckKeepFreqCentered'); if (kfcel) kfcel.addEventListener('change', function() { window.keepFreqCentered = this.checked; saveSettings(); }); } catch (e) {}
  // Restore PCM checkbox state. If unset, default to Opus (usePCM=0).
  let usePcm = getLS("usePCM", v => (v === "1" || v === "true"), null);
  if (usePcm === null) {
    const legacyUseOpus = getLS("useOpus", v => (v === "true" || v === "1"), null);
    usePcm = (legacyUseOpus === null) ? false : !legacyUseOpus;
    try { localStorage.setItem("usePCM", usePcm ? "1" : "0"); } catch (e) {}
  }
  try { const pcel = document.getElementById('pcm_checkbox'); if (pcel) pcel.checked = usePcm; } catch (e) {}
  try {
    if (usePcm) {
      try { destroyOpusDecoder(); } catch (e) {}
    } else {
      try { initOpusDecoder(); } catch (e) {}
    }
  } catch (e) {}
  if (typeof spectrum !== 'undefined' && spectrum) {
    spectrum.showBandEdges = enableBandEdges;
    spectrum.updateAxes();
    // ensure UI reflects loaded spectrum average
    try { const sa = document.getElementById('spectrum_average_input'); if (sa) sa.value = spectrum_average; } catch (e) {}
  }

  const vc = getLS("volume_control", v => parseFloat(v), null);
  if (vc !== null && !isNaN(vc)) {
    try { document.getElementById("volume_control").value = vc; } catch (e) {}
    setPlayerVolume(vc);
  }

  // Restore panner if stored. Retry a few times in case the element
  // hasn't been attached to the DOM yet (options dialog or late load).
  try {
    const pv = getLS('panner_value', v => parseFloat(v), null);
    if (pv !== null && !isNaN(pv)) {
      const tryRestore = (attempts) => {
        try {
          const pel = document.getElementById('panner_control');
          if (pel) {
            try { pel.value = pv; } catch (e) {}
            try { setPanner(pv); } catch (e) {}
            // ensure input listener is bound so subsequent changes persist
            try {
              if (!pel.dataset.pannerBound) {
                pel.addEventListener('input', function() { try { setPanner(this.value); saveSettings(); } catch (e) {} });
                pel.dataset.pannerBound = '1';
              }
            } catch (e) {}
            return;
          }
        } catch (e) {}
        if (attempts > 0) setTimeout(() => tryRestore(attempts - 1), 200);
      };
      tryRestore(10);
    }
  } catch (e) {}

  // Ensure frequency memories exist in localStorage; create defaults if missing
  try {
    const MEMORY_KEY = 'frequency_memories';
    let mem = null;
    try { mem = localStorage.getItem(MEMORY_KEY); } catch (e) { mem = null; }
    if (mem === null) {
      const defaultMemories = Array.from({ length: MEMORY_SLOT_COUNT }, (_, i) => ({ freq: "", desc: "", mode: "" }));
      defaultMemories[0] = { freq: "10000000", desc: "WWV 10MHz", mode: "am" };
      try { localStorage.setItem(MEMORY_KEY, JSON.stringify(defaultMemories)); frequencyMemoriesInitialized = true; } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }

  return true;
}

// Diagnostic: check for expected localStorage keys and optionally alert the user
function diagnosticCheckSettings(showAlert = true) {
  if (typeof localStorage === 'undefined') return;
  const expected = [
    "tune_hz","zoom_level","min_db","max_db","graticuleIncrement",
    "wf_min_db","wf_max_db","spectrum_percent","spectrum_center_hz",
    "averaging","maxHold","paused","decay","cursor_active",
    "preset","step","colorIndex","meterIndex","cursor_freq",
    "check_max","check_min","switchModesByFrequency","autoscaleMode",
    "enableBandEdges","volume_control","frequency_memories"
  ];
  const missing = expected.filter(k => {
    try { return localStorage.getItem(k) === null; } catch (e) { return true; }
  });
  // Special validation for frequency_memories: ensure it's a JSON array of the configured length
  try {
    const memRaw = localStorage.getItem('frequency_memories');
    let memInvalid = false;
    if (memRaw === null) {
      memInvalid = true;
    } else {
      try {
        const memParsed = JSON.parse(memRaw);
        if (!Array.isArray(memParsed) || memParsed.length < MEMORY_SLOT_COUNT) memInvalid = true;
        else {
          // Check memory 0 has expected default values (or at least populated)
          const m0 = memParsed[0];
          if (!m0 || typeof m0.freq !== 'string' || m0.freq.trim() === '') memInvalid = true;
        }
      } catch (e) { memInvalid = true; }
    }
    if (memInvalid) missing.push('frequency_memories (invalid)');
    // If loadSettings created the memories this run, report that as well
    try { if (frequencyMemoriesInitialized) missing.push('frequency_memories (created)'); } catch (e) {}
  } catch (e) { /* ignore */ }
  if (missing.length > 0) {
    const msg = `Missing settings keys: ${missing.join(', ')}. Defaults initialized and will be used for this session.`;
    console.warn(msg);
    if (showAlert) {
      const toast = document.createElement('div');
      toast.id = 'settings_diag_toast';
      toast.textContent = msg;
      Object.assign(toast.style, {
        position: 'fixed',
        right: '12px',
        bottom: '12px',
        background: 'rgba(0,0,0,0.8)',
        color: '#fff',
        padding: '10px 14px',
        borderRadius: '6px',
        zIndex: 99999,
        fontSize: '13px',
        maxWidth: '420px',
        boxShadow: '0 2px 8px rgba(0,0,0,0.5)'
      });
      document.body.appendChild(toast);
      setTimeout(() => {
        try { document.body.removeChild(toast); } catch (e) {}
      }, 5000);
    }
    return false;
  }
  // No missing keys — be quiet (no toast).
  return true;
}

var rx_bytes = 0;
var last_rx_interval = Date.now();
var rx_rate = 0;
var ws_wire_kbps = null;
var ws_deflate_on = false;
var ws_deflate_negotiated = null;

function getSavedWsDeflate() {
  try {
    const v = localStorage.getItem('wsDeflateEnabled');
    if (v === 'false' || v === '0') return false;
  } catch (e) {}
  return true;
}

function getSavedOpusMaxDelay() {
  try {
    const v = localStorage.getItem('opusMaxDelay');
    if (v !== null && v !== '') {
      const n = parseInt(v, 10);
      if (Number.isInteger(n) && n >= 0 && n <= 2) return n;
    }
  } catch (e) {}
  return 2;
}

function getSavedBinDecimate() {
  try {
    const v = localStorage.getItem('bwBinDecimate');
    if (v === '1' || v === '2' || v === '4') return parseInt(v, 10);
  } catch (e) {}
  return 1;
}

function getSavedOpusBitrate() {
  try {
    const v = localStorage.getItem('bwOpusBitrate');
    if (v !== null && v !== '') {
      const n = parseInt(v, 10);
      if (n === 0 || (Number.isInteger(n) && n >= 6000 && n <= 128000)) return n;
    }
  } catch (e) {}
  return 0;
}

function getSavedBwPollMs() {
  try {
    const v = localStorage.getItem('bwPollMs');
    if (v !== null && v !== '') {
      const n = parseInt(v, 10);
      if (Number.isInteger(n) && n >= 30 && n <= 2000) return n;
    }
  } catch (e) {}
  return (typeof spectrumPoll === 'number' && spectrumPoll > 0) ? spectrumPoll : 100;
}

function syncBandwidthControlsAvailability() {
  const cb = document.getElementById('wsDeflateCheckbox');
  if (!cb) return;
  if (ws_deflate_negotiated === false) {
    cb.checked = false;
    cb.disabled = true;
    cb.title = 'WS Deflate was disabled at server startup (KA9Q_NO_DEFLATE=1)';
  } else {
    cb.disabled = false;
    cb.checked = getSavedWsDeflate();
    cb.title = 'Toggle RFC 7692 permessage-deflate compression on spectrum and status frames on the fly without reconnecting';
  }
}

function applyBandwidthSettingsToServer() {
  const deflateOn = getSavedWsDeflate();
  const maxDelay = getSavedOpusMaxDelay();
  const binDec = getSavedBinDecimate();
  const opusBps = getSavedOpusBitrate();
  const pollMs = getSavedBwPollMs();
  spectrumPoll = pollMs;
  try {
    const pollInput = document.getElementById('spectrumPollInput');
    if (pollInput) pollInput.value = String(pollMs);
    if (player && player.option && player.option.encoding === '32bitFloat') {
      player.option.targetLatency = (maxDelay >= 2) ? 0.14 : 0.10;
    }
  } catch (e) {}
  if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send('C:' + (deflateOn ? '1' : '0')); } catch (e) {}
    try { ws.send('B:' + String(binDec)); } catch (e) {}
    try { ws.send('r:' + String(pollMs)); } catch (e) {}
    try { ws.send('D:' + String(maxDelay)); } catch (e) {}
    try { ws.send('K:' + String(opusBps)); } catch (e) {}
  }
}

function setBandwidthSettings(opts) {
  const d = (opts && typeof opts.deflate === 'boolean') ? opts.deflate : getSavedWsDeflate();
  const m = (opts && opts.maxDelay !== undefined) ? Math.max(0, Math.min(2, parseInt(opts.maxDelay, 10) || 0)) : getSavedOpusMaxDelay();
  const bRaw = (opts && opts.binDecimate !== undefined) ? parseInt(opts.binDecimate, 10) : getSavedBinDecimate();
  const b = (bRaw === 2 || bRaw === 4) ? bRaw : 1;
  const kRaw = (opts && opts.opusBitrate !== undefined) ? parseInt(opts.opusBitrate, 10) : getSavedOpusBitrate();
  const k = (kRaw === 0 || (kRaw >= 6000 && kRaw <= 128000)) ? kRaw : 0;
  const pRaw = (opts && opts.pollMs !== undefined) ? parseInt(opts.pollMs, 10) : getSavedBwPollMs();
  const p = (Number.isInteger(pRaw) && pRaw >= 30 && pRaw <= 2000) ? pRaw : 100;

  try {
    localStorage.setItem('wsDeflateEnabled', d ? 'true' : 'false');
    localStorage.setItem('opusMaxDelay', String(m));
    localStorage.setItem('bwBinDecimate', String(b));
    localStorage.setItem('bwOpusBitrate', String(k));
    localStorage.setItem('bwPollMs', String(p));
  } catch (e) {}

  const cb = document.getElementById('wsDeflateCheckbox');
  if (cb && !cb.disabled) cb.checked = d;
  const selFrame = document.getElementById('opusFrameSelect');
  if (selFrame) selFrame.value = String(m);
  const selBins = document.getElementById('bwBinsSelect');
  if (selBins) selBins.value = String(b);
  const selBps = document.getElementById('opusBitrateSelect');
  if (selBps) selBps.value = String(k);
  const selPoll = document.getElementById('bwPollSelect');
  if (selPoll && Array.from(selPoll.options).some(o => Number(o.value) === p)) selPoll.value = String(p);
  const pollInput = document.getElementById('spectrumPollInput');
  if (pollInput) pollInput.value = String(p);

  applyBandwidthSettingsToServer();
}

function initBandwidthControls() {
  const cb = document.getElementById('wsDeflateCheckbox');
  const selBins = document.getElementById('bwBinsSelect');
  const selPoll = document.getElementById('bwPollSelect');
  const selFrame = document.getElementById('opusFrameSelect');
  const selBps = document.getElementById('opusBitrateSelect');
  const origBtn = document.getElementById('bwPresetOriginal');
  const optBtn = document.getElementById('bwPresetOptimized');
  const lowBtn = document.getElementById('bwPresetLow');
  const ultraBtn = document.getElementById('bwPresetUltraLow');

  if (cb) {
    cb.checked = getSavedWsDeflate();
    cb.addEventListener('change', function() {
      setBandwidthSettings({ deflate: this.checked });
    });
  }
  if (selBins) {
    selBins.value = String(getSavedBinDecimate());
    selBins.addEventListener('change', function() {
      setBandwidthSettings({ binDecimate: this.value });
    });
  }
  if (selPoll) {
    const savedP = getSavedBwPollMs();
    if (Array.from(selPoll.options).some(o => Number(o.value) === savedP))
      selPoll.value = String(savedP);
    selPoll.addEventListener('change', function() {
      setBandwidthSettings({ pollMs: this.value });
    });
  }
  if (selFrame) {
    selFrame.value = String(getSavedOpusMaxDelay());
    selFrame.addEventListener('change', function() {
      setBandwidthSettings({ maxDelay: this.value });
    });
  }
  if (selBps) {
    selBps.value = String(getSavedOpusBitrate());
    selBps.addEventListener('change', function() {
      setBandwidthSettings({ opusBitrate: this.value });
    });
  }
  if (origBtn) {
    origBtn.addEventListener('click', function() {
      setBandwidthSettings({ deflate: false, binDecimate: 1, pollMs: 100, maxDelay: 0, opusBitrate: 0 });
    });
  }
  if (optBtn) {
    optBtn.addEventListener('click', function() {
      setBandwidthSettings({ deflate: true, binDecimate: 1, pollMs: 100, maxDelay: 2, opusBitrate: 0 });
    });
  }
  if (lowBtn) {
    lowBtn.addEventListener('click', function() {
      setBandwidthSettings({ deflate: true, binDecimate: 2, pollMs: 200, maxDelay: 2, opusBitrate: 16000 });
    });
  }
  if (ultraBtn) {
    ultraBtn.addEventListener('click', function() {
      setBandwidthSettings({ deflate: true, binDecimate: 4, pollMs: 500, maxDelay: 2, opusBitrate: 12000 });
    });
  }
  syncBandwidthControlsAvailability();
  applyBandwidthSettingsToServer();
  updateRxRateDisplay();
}
function updateRxRateDisplay() {
  const rawKbps = (rx_rate / 1000.0) * 8.0;
  let text;
  if (typeof ws_wire_kbps === 'number' && Number.isFinite(ws_wire_kbps)) {
    text = `RX rate: ${ws_wire_kbps.toFixed(0)} kbps (raw ${rawKbps.toFixed(0)})`;
  } else {
    text = `RX rate: ${rawKbps.toFixed(0)} kbps`;
  }
  const rxEl = document.getElementById('rx_rate');
  if (rxEl) rxEl.textContent = text;
  const footerEl = document.getElementById('footer_rx_rate');
  if (footerEl) footerEl.textContent = text;
  const bwEl = document.getElementById('bw_rx_rate');
  if (bwEl) bwEl.textContent = text;
}
function rx(x) {
  rx_bytes += x;
  const t = Date.now();
  if ((t - last_rx_interval) > (2 * 1000)) {
    rx_rate = (rx_bytes / (t - last_rx_interval)) * 1000.0;
    rx_bytes = 0;
    last_rx_interval = t;
    updateRxRateDisplay();
  }
}

// --- Band Options: must be defined before use ---
const bandOptions = {
    amateur: [
	{ label: "2200M", freq: 136750 },
	{ label: "630M", freq: 475500 },
        { label: "160M", freq: 1900000 },
        { label: "80M", freq: 3715000 },
        { label: "60Mch1", freq: 5330500 },
        { label: "60Mch2", freq: 5346500 },
        { label: "60M", freq: 5357000 },
        { label: "60Mch4", freq: 5371500 },
        { label: "60Mch5", freq: 5403500 },
        { label: "40M", freq: 7150000 },
        { label: "30M", freq: 10125000 },
        { label: "20M", freq: 14185000 },
        { label: "17M", freq: 18110000 },
        { label: "15M", freq: 21300000 },
        { label: "12M", freq: 24930000 },
        { label: "10M", freq: 28500000 },
	{ label: "6M",  freq: 50100000 }
    ],
    broadcast: [
        { label: "120M", freq:2397500 },
        { label: "90M", freq: 3300000 },
        { label: "75M", freq: 3950000 },
        { label: "60M", freq: 4905000 },
        { label: "49M", freq: 6050000 },
        { label: "41M", freq: 7375000 },
        { label: "31M", freq: 9650000 },
        { label: "25M", freq: 11850000 },
        { label: "22M", freq: 13720000 },
        { label: "19M", freq: 15450000 },
        { label: "16M", freq: 17690000 },
        { label: "15M", freq: 18960000 },
        { label: "13M", freq: 21650000 },
        { label: "11M", freq: 25850000 }
    ],
    utility: [
        { label: "WWV2.5", freq: 2500000 },
        { label: "WWV5", freq: 5000000 },
        { label: "WWV10", freq: 10000000 },
        { label: "WWV15", freq: 15000000 },
        { label: "WWV20", freq: 20000000 },
        { label: "WWV25", freq: 25000000 }
    ],
    cb: [
	{ label: "CB 1", freq: 26965000 },
	{ label: "CB 2", freq: 26975000 },
	{ label: "CB 3", freq: 26985000 },
	{ label: "CB 3A", freq: 26995000 },
	{ label: "CB 4", freq: 27005000 },
	{ label: "CB 5", freq: 27015000 },
	{ label: "CB 6", freq: 27025000 },
	{ label: "CB 7", freq: 27035000 },
	{ label: "CB 7A", freq: 27045000 },
	{ label: "CB 8", freq: 27055000 },
	{ label: "CB 9", freq: 27065000 },
	{ label: "CB 10", freq: 27075000 },
	{ label: "CB 11", freq: 27085000 },
	{ label: "CB 11A", freq: 27095000 },
	{ label: "CB 12", freq: 27105000 },
	{ label: "CB 13", freq: 27115000 },
	{ label: "CB 14", freq: 27125000 },
	{ label: "CB 15", freq: 27135000 },
	{ label: "CB 15A", freq: 27145000 },
	{ label: "CB 16", freq: 27155000 },
	{ label: "CB 17", freq: 27165000 },
	{ label: "CB 18", freq: 27175000 },
	{ label: "CB 19", freq: 27185000 },
	{ label: "CB 19A", freq: 27195000 },
	{ label: "CB 20", freq: 27205000 },
	{ label: "CB 21", freq: 27215000 },
	{ label: "CB 22", freq: 27225000 },
	{ label: "CB 23", freq: 27255000 },
	{ label: "CB 24", freq: 27235000 },
	{ label: "CB 25", freq: 27245000 },
	{ label: "CB 26", freq: 27265000 },
	{ label: "CB 27", freq: 27275000 },
	{ label: "CB 28", freq: 27285000 },
	{ label: "CB 29", freq: 27295000 },
	{ label: "CB 30", freq: 27305000 },
	{ label: "CB 31", freq: 27315000 },
	{ label: "CB 32", freq: 27325000 },
	{ label: "CB 33", freq: 27335000 },
	{ label: "CB 34", freq: 27345000 },
	{ label: "CB 35", freq: 27355000 },
	{ label: "CB 36", freq: 27365000 },
	{ label: "CB 37", freq: 27375000 },
	{ label: "CB 38", freq: 27385000 },
	{ label: "CB 39", freq: 27395000 },
	{ label: "CB 40", freq: 27405000 }
	]

};

// Ensure a global setShowBandEdges exists so inline onchange handlers won't fail
function setShowBandEdges(checked) {
  try {
    window.enableBandEdges = !!checked;
  } catch (e) {}
  try {
    enableBandEdges = !!checked;
  } catch (e) {}
  try {
    if (typeof spectrum !== 'undefined' && spectrum) {
      spectrum.showBandEdges = !!checked;
      spectrum.updateAxes();
      if (spectrum.bin_copy) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false);
    }
  } catch (e) {}
  try { localStorage.setItem('enableBandEdges', checked ? 'true' : 'false'); } catch (e) {}
  try { if (typeof saveSettings === 'function') saveSettings(); } catch (e) {}
}

// --- Frequency Memories logic: must be defined before use ---
function normalizeLegacyMemoryFrequencyToHz(value) {
    if (value === null || value === undefined || value === '') return '';
    const frequency = Number(value);
    if (!Number.isFinite(frequency)) return String(value || '');
    return Math.round(frequency < 100000 ? frequency * 1000 : frequency).toString();
}

function normalizeStoredMemoryFrequency(value) {
    if (value === null || value === undefined || value === '') return '';
    const frequency = Number(value);
    return Number.isFinite(frequency) ? Math.round(frequency).toString() : String(value || '');
}

(function() {
    const MEMORY_KEY = 'frequency_memories';
    // Each memory is now an object: { freq: string, desc: string, mode: string }
  let memories = Array(MEMORY_SLOT_COUNT).fill(null).map(() => ({ freq: '', desc: '', mode: '' }));

    function loadMemories() {
        const saved = localStorage.getItem(MEMORY_KEY);
        if (saved) {
            try {
          const arr = JSON.parse(saved);
          // Backward compatibility: upgrade from legacy string-array or
          // mixed-object array to a normalized object array with `freq` in Hz.
          if (Array.isArray(arr) && arr.length === MEMORY_SLOT_COUNT) {
            if (typeof arr[0] === 'string') {
              memories = arr.map(f => ({ freq: normalizeLegacyMemoryFrequencyToHz(f), desc: '', mode: '' }));
            } else {
              memories = arr.map(m => ({
                freq: normalizeStoredMemoryFrequency(m && m.freq ? m.freq : ''),
                desc: (m && m.desc) ? m.desc : '',
                mode: (m && m.mode) ? m.mode : ''
              }));
            }
            // Persist normalized form back to localStorage so future loads are consistent
            try { localStorage.setItem(MEMORY_KEY, JSON.stringify(memories)); } catch (e) {}
          }
            } catch (e) {
                memories = Array(MEMORY_SLOT_COUNT).fill(null).map(() => ({ freq: '', desc: '', mode: '' }));
            }
        } else {
            memories = Array(MEMORY_SLOT_COUNT).fill(null).map(() => ({ freq: '', desc: '', mode: '' }));
        }
        window.memories = memories;
    }

    function saveMemories() {
        localStorage.setItem(MEMORY_KEY, JSON.stringify(memories));
        window.memories = memories;
    }

    function updateDropdownLabels(showNames) {
        const sel = document.getElementById('memory_select');
        if (!sel) return;
        const includeDesc = Boolean(showNames);
        if (sel.options.length !== MEMORY_SLOT_COUNT) {
            sel.innerHTML = '';
          for (let i = 0; i < MEMORY_SLOT_COUNT; i++) {
                const opt = document.createElement('option');
                opt.value = i;
                opt.textContent = `${i+1}: ---`;
                sel.appendChild(opt);
            }
        }
        for (let i = 0; i < MEMORY_SLOT_COUNT; i++) {
          const m = memories[i];
          let freqStr = '---';
          if (m && m.freq) {
            const n = Number(m.freq);
            if (!Number.isNaN(n)) {
              // stored as Hz -> display in kHz with 3 decimals
              freqStr = (n / 1000.0).toFixed(3);
            } else {
              freqStr = m.freq;
            }
          }
          let label = `${i+1}: ${freqStr}`;
          if (includeDesc && m && m.desc) label += ` (${m.desc})`;
          sel.options[i].text = label;
          sel.options[i].value = i; // Ensure value is always the index
        }
    }

    // Expose for import/export and UI
    window.memories = memories;
    window.loadMemories = loadMemories;
    window.saveMemories = saveMemories;
    window.updateDropdownLabels = updateDropdownLabels;
})();


// Event handlers for new Spectrum Options Dialog box



function initializeDialogEventListeners() {
  // Add event listeners to the checkboxes
  document.getElementById('cksbFrequency').addEventListener('change', function () {
    switchModesByFrequency = this.checked;
    saveSettings();
  });

  document.getElementById('startAudioOnLaunch').addEventListener('change', saveSettings);

  const pauseRecord = document.getElementById('pause-record-when-squelched');
  if (pauseRecord && window.ssbLR) {
    pauseRecord.checked = window.ssbLR.pauseRecordWhenSquelched;
    pauseRecord.addEventListener('change', () => window.ssbLR.setPauseRecordWhenSquelched(pauseRecord.checked));
  }

  const audioRate = document.getElementById('samprate_select');
  audioRate?.addEventListener('change', () => {
    sampleRateManuallySet = true;
    const rate = Number(audioRate.value);
    sendSampleRate(rate);
    clampFilterEdgesToRate(rate);
  });
  updateSampRateUI();

  document.getElementById('autoscaleModeSelect').addEventListener('change', function () {
    autoscaleMode = this.value;
    // If switching to "auto" mode, initialize averaging in spectrum
    if (autoscaleMode === "auto" && typeof spectrum !== 'undefined') {
      spectrum.initializeAutoscaleAveraging();
    }
    saveSettings();
  });

  // 'Adopt backend changes' option removed from UI; no event handler needed
}

function setPlayerVolume(value) {
    // Map slider value [0,1] to gain [0,3] using a perceptual (log-like) curve
    // Use exponent for perceptual mapping (2.5 is a good start)
    const minGain = 0;
    const maxGain = 4;  // 4 is about the maximum gain that prevents clipping during recording on an SSB signal
    const exponent = 2.5;
    const slider = parseFloat(value);
    const gain = minGain + (maxGain - minGain) * Math.pow(slider, exponent);
    player.volume(gain);
    //console.log(`Volume set to: ${gain} (slider: ${slider})`);
  }


function toggleAudioRecording() {
    if (!player) {
        console.error("Player object is not initialized.");
        return;
    }

    const recordingButton = document.getElementById('toggleRecording');
    if (['recording', 'paused'].includes(player.mediaRecorder?.state)) {
      const currentFrequency = frequencyHz / 1000.0;
      const currentMode = document.getElementById('mode').value;
      player.stopRecording(currentFrequency, currentMode);
      recordingButton.textContent = 'Record';
      return;
    }

    const audioButton = document.getElementById("audio_button");
    if (audioButton && audioButton.value === "START") {
      console.error("Cannot start recording because audio is not running.");
      alert("Please start the audio before recording.");
      return;
    }

    player.startRecording();
    if (player.mediaRecorder) recordingButton.textContent = 'Stop Recording';
}

function getZoomTableSize() {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reject("WebSocket is not open");
      return;
    }

    // Send the command to get the zoom table size
    ws.send("Z:SIZE");

    let timeoutId = null;

    // Temporary event listener for the ZSIZE response
    function handleZoomTableSize(event) {
      try {
        if (typeof event.data === "string" && event.data.startsWith("ZSIZE:")) {
          const size = parseInt(event.data.split(":")[1], 10);
          ws.removeEventListener("message", handleZoomTableSize);
          if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
          resolve(size);
        }
      } catch (e) {
        // ignore parse errors and keep waiting until timeout
      }
    }

    // Add the temporary event listener
    ws.addEventListener("message", handleZoomTableSize);

    // Handle errors — remove listener and reject once
    const errorHandler = function (error) {
      ws.removeEventListener("message", handleZoomTableSize);
      if (timeoutId) { clearTimeout(timeoutId); timeoutId = null; }
      reject("WebSocket error: " + error);
    };
    ws.addEventListener("error", errorHandler, { once: true });

    // Timeout: clean up if server doesn't reply in reasonable time
    timeoutId = setTimeout(() => {
      try { ws.removeEventListener("message", handleZoomTableSize); } catch (e) {}
      try { ws.removeEventListener("error", errorHandler); } catch (e) {}
      reject("getZoomTableSize: timeout waiting for ZSIZE response");
    }, 3000);
  });
}

async function fetchZoomTableSize() {
    try {
        const size = await getZoomTableSize(); // Fetch the zoom table size
        zoomTableSize = size; // Store it in the global variable
        //console.log("Zoom table size fetched and stored:", zoomTableSize);

        // Update the max attribute of the zoom_level range control
        const zoomLevelControl = document.getElementById("zoom_level");
        if (zoomLevelControl) {
            zoomLevelControl.max = zoomTableSize - 1; // Set max to table size - 1
          try { updateZoomMarkers(); } catch (e) {}
        }

        return size; // Return the size for further use if needed
    } catch (error) {
        console.error("Error fetching zoom table size:", error);
        return null; // Return null if there was an error
    }
}

// --- Zoom Table: Expose to global scope ---
// Example: window.zoomTable = [ { index: 0, value: 0, label: 'Zoom 0' }, ... ]
// If already present, skip this block. Otherwise, define it here or fetch from DOM/JS.
// --- Hardcoded zoom table to match ka9q-web.c ---
// This must be available before overlays or zoom logic is used
window.zoomTable = [
 // { bin_width: 100000, bin_count: 1620 },
 // { bin_width: 80000, bin_count: 1620 },
 // { bin_width: 50000, bin_count: 1620 },
  { bin_width: 40000, bin_count: 1620 },
  { bin_width: 20000, bin_count: 1620 },
  { bin_width: 10000, bin_count: 1620 },
  { bin_width: 8000, bin_count: 1620 },
  { bin_width: 5000, bin_count: 1620 },
  { bin_width: 4000, bin_count: 1620 },
  { bin_width: 2000, bin_count: 1620 },
  { bin_width: 1000, bin_count: 1620 },
  { bin_width: 800, bin_count: 1620 },
  { bin_width: 500, bin_count: 1620 },
  { bin_width: 400, bin_count: 1620 },
  { bin_width: 200, bin_count: 1620 },
  { bin_width: 100, bin_count: 1620 },
  { bin_width: 80, bin_count: 1620 },
  { bin_width: 50, bin_count: 1620 },
  { bin_width: 40, bin_count: 1620 },
  { bin_width: 20, bin_count: 1620 },
  { bin_width: 10, bin_count: 1620 },
  { bin_width: 8, bin_count: 1620 },
  { bin_width: 5, bin_count: 1620 },
  { bin_width: 4, bin_count: 1620 },
  { bin_width: 2, bin_count: 1620 },
  { bin_width: 1, bin_count: 1620 }
];

// Update the datalist used by the zoom range control so tick marks match the
// effective zoom index range. Shows at most a few ticks (<=7), roughly half
// of the available levels, and always includes the min and max entries.
function updateZoomMarkers() {
  try {
    const dlist = document.getElementById('zmarkers');
    const zoomEl = document.getElementById('zoom_level');
    if (!dlist || !zoomEl) return;

    const min = Number(zoomEl.min) || 0;
    const max = Number(zoomEl.max) || (Array.isArray(window.zoomTable) ? (window.zoomTable.length - 1) : 0);
    const count = Math.max(0, (max - min + 1));
    if (count <= 0) {
      dlist.innerHTML = '';
      return;
    }

    // Desired number of ticks: about half of available entries, capped to 7.
    const nTicks = Math.min(7, Math.max(2, Math.ceil(count / 2)));

    // Build evenly spaced tick indices including both ends
    const seen = new Set();
    const frag = document.createDocumentFragment();
    for (let i = 0; i < nTicks; ++i) {
      const v = Math.round(min + (i / (nTicks - 1)) * (max - min));
      if (seen.has(v)) continue;
      seen.add(v);
      const opt = document.createElement('option');
      opt.value = String(v);
      frag.appendChild(opt);
    }

    // Always ensure min and max are present
    if (!seen.has(min)) {
      const o = document.createElement('option'); o.value = String(min); frag.insertBefore(o, frag.firstChild);
    }
    if (!seen.has(max)) {
      const o = document.createElement('option'); o.value = String(max); frag.appendChild(o);
    }

    // Replace datalist contents
    dlist.innerHTML = '';
    dlist.appendChild(frag);
  } catch (e) {
    console.debug('updateZoomMarkers error', e);
  }
}
// Ensure markers are populated once DOM exists (best-effort)
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function() { try { updateZoomMarkers(); } catch (e) {} }, { once: true });
} else {
  try { updateZoomMarkers(); } catch (e) {}
}

// Utility: Find closest zoom level index for a given value
window.findClosestZoomIndex = function(requestedZoom) {
  if (!window.zoomTable || window.zoomTable.length === 0) return null;
  let closestIndex = 0;
  // Treat requestedZoom as a bandwidth (Hz) and compare against entry span (bin_width * bin_count)
  const req = Number(requestedZoom) || 0;
  let minDiff = Math.abs(req - ((window.zoomTable[0].bin_width || 0) * (window.zoomTable[0].bin_count || 1)));
  for (let i = 1; i < window.zoomTable.length; ++i) {
    const entry = window.zoomTable[i];
    const span = (entry.bin_width || 0) * (entry.bin_count || 1);
    const diff = Math.abs(req - span);
    if (diff < minDiff) {
      closestIndex = i;
      minDiff = diff;
    }
  }
  return closestIndex;
};

function setSkipWaterfallLines(val) {
  val = Math.max(0, Math.min(3, parseInt(val, 10) || 0));
  window.skipWaterfallLines = val;
}

function setWaterfallBias(val) {
  var v = parseFloat(val);
  if (isNaN(v)) return;
  try { localStorage.setItem('waterfallBias', String(v)); } catch (e) {}
  try { document.getElementById('waterfallBiasInput').value = v; } catch (e) {}
  if (typeof spectrum !== 'undefined' && spectrum) {
    spectrum.waterfallBias = v;
    try { if (spectrum.bin_copy) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false); } catch (e) {}
  }
}

function isFirefox() {
    return navigator.userAgent.toLowerCase().indexOf('firefox') > -1;
}

function isChrome() {
    // Exclude Edge and Opera, which also use Chromium
    return /chrome/i.test(navigator.userAgent) && !/edg/i.test(navigator.userAgent) && !/opr/i.test(navigator.userAgent);
}

// Firefox method: works as you described
function enableBandSelectAlwaysCallsSetBand_Firefox() {
    const bandSelect = document.getElementById('band');
    if (!bandSelect) return;

    bandSelect.addEventListener('mousedown', function (e) {
        if (e.target.tagName === 'OPTION' && e.target.value === bandSelect.value) {
            setTimeout(() => setBand(bandSelect.value), 0);
        }
    });
}

// Chrome/Chromium method: best possible workaround
function enableBandSelectAlwaysCallsSetBand_Chrome() {
    const bandSelect = document.getElementById('band');
    if (!bandSelect) return;

    let lastValue = bandSelect.value;

    // Record the value when the dropdown is opened
    bandSelect.addEventListener('mousedown', function () {
        lastValue = bandSelect.value;
    });

    // On change, update lastValue (normal selection)
    bandSelect.addEventListener('change', function () {
        lastValue = bandSelect.value;
        // setBand is already called by the onchange attribute in HTML
    });

    // When dropdown closes, if value didn't change, call setBand
    bandSelect.addEventListener('blur', function () {
        if (bandSelect.value === lastValue) {
            setBand(bandSelect.value);
        }
    });
}

// Main selector
function enableBandSelectAlwaysCallsSetBand() {
    if (isFirefox()) {
        enableBandSelectAlwaysCallsSetBand_Firefox();
    }
    /* else {
        enableBandSelectAlwaysCallsSetBand_Chrome();
    }
*/
}

// --- Unified Initialization ---
window.addEventListener('DOMContentLoaded', function() {
    // Defensive: check for dialogPlaceholder
    var dialogPlaceholder = document.getElementById('dialogPlaceholder');
    if (!dialogPlaceholder) {
        console.error('dialogPlaceholder element missing in HTML.');
        return;
    }
    // Load the dialog box content from optionsDialog.html
    fetch('optionsDialog.html?v=2.95.4')
        .then(response => {
            if (!response.ok) throw new Error('Advanced Controls returned HTTP ' + response.status);
            return response.text();
        })
        .then(data => {
            dialogPlaceholder.innerHTML = data;
            // Populate Filter2 options now that optionsDialog.html is injected
            try { rebuildFilter2Labels(); updateFilter2UI(); } catch (e) {}

            // Setup the overlay buttons if spectrum exists
            if (spectrum && typeof spectrum.setupOverlayButtons === 'function') {
                spectrum.setupOverlayButtons();
            }

            // Initialize dialog event listeners
            if (typeof initializeDialogEventListeners === "function") {
                initializeDialogEventListeners();
                document.getElementById('OptionsButton').disabled = false;
            }
            // Now that all DOM is loaded, call init()
            if (typeof init === "function") {
                init();
            }
            // Ensure spectrum overlap input is populated now that options dialog is injected
            try { if (typeof initSpectrumOverlapInput === 'function') initSpectrumOverlapInput(10); } catch (e) {}
            // --- Memories UI Setup ---
            // Defensive: check for required memory elements
            var sel = document.getElementById('memory_select');
            var descBox = document.getElementById('memory_desc');
            var saveBtn = document.getElementById('save_memory');
            var recallBtn = document.getElementById('recall_memory');
            var immediateRecallBtn = document.getElementById('immediate_recall_button');
            var deleteBtn = document.getElementById('delete_memory');
            var exportBtn = document.getElementById('export_memories');
            var importBtn = document.getElementById('import_memories_btn');
            var importInput = document.getElementById('import_memories');
            if (!sel || !descBox || !saveBtn || !recallBtn || !immediateRecallBtn || !deleteBtn || !exportBtn || !importBtn || !importInput) {
                console.error('One or more memory UI elements are missing in HTML.');
                return;
            }
            window.loadMemories();
            window.updateDropdownLabels();
            var immediateRecallEnabled = false;
            immediateRecallBtn.onclick = function() {
              immediateRecallEnabled = !immediateRecallEnabled;
              immediateRecallBtn.setAttribute('aria-pressed', String(immediateRecallEnabled));
              immediateRecallBtn.style.opacity = immediateRecallEnabled ? '' : '0.6';
              immediateRecallBtn.title = immediateRecallEnabled
                ? 'Automatically recall the selected channel memory'
                : 'Enable automatic recall when selecting a channel memory';
            };
            // Expand "(name)" labels when opening the selector list; collapse to
            // frequency-only once a selection is made or focus leaves the selector.
            function expandMemoryDropdown() {
              window.loadMemories();
              window.updateDropdownLabels(true);
            }
            sel.addEventListener('mousedown', expandMemoryDropdown);
            sel.addEventListener('touchstart', expandMemoryDropdown, { passive: true });
            sel.addEventListener('keydown', function(e) {
              if (e.key === ' ' || e.key === 'Enter' || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))) {
                expandMemoryDropdown();
              } else if (e.key === 'Escape') {
                window.updateDropdownLabels(false);
              }
            });
            sel.addEventListener('blur', function() {
              window.updateDropdownLabels(false);
            });
            sel.onchange = function() {
              window.loadMemories();
              window.updateDropdownLabels(false);
              descBox.value = window.memories[parseInt(sel.value, 10)].desc || '';
              if (immediateRecallEnabled) recallBtn.click();
            };
            descBox.oninput = function() {
                window.loadMemories();
                var idx = parseInt(sel.value, 10);
                if (!window.memories[idx]) window.memories[idx] = { freq: '', desc: '', mode: '' };
                window.memories[idx].desc = descBox.value.slice(0, 20);
                window.saveMemories();
                // Do NOT updateDropdownLabels here; only update on save
            };
            saveBtn.onclick = function() {
                window.loadMemories();
                var idx = parseInt(sel.value, 10);
              var freqUI = document.getElementById('freq').value.trim();
              var desc = descBox.value.trim().slice(0, 20);
              var mode = document.getElementById('mode').value;
              if (freqUI) {
                // Normalize stored frequency to Hz (integer string). The UI value is in kHz.
                var fnum = parseFloat(freqUI);
                var storedFreq = freqUI;
                if (!Number.isNaN(fnum)) {
                  storedFreq = Math.round(fnum * 1000).toString();
                }
                window.memories[idx] = { freq: storedFreq, desc, mode };
                window.saveMemories();
                window.updateDropdownLabels();
              }
            };
            recallBtn.onclick = function() {
                window.loadMemories();
                var idx = parseInt(sel.value, 10);
                var m = window.memories[idx];
                if (m && m.freq) {
                // Apply stored mode first (force send) so automatic frequency-based
                // mode switching won't overwrite the recalled mode. Use forceSend
                // to bypass programmatic UI suppression.
                if (m.mode) {
                  document.getElementById('mode').value = m.mode;
                  try { setMode(m.mode); } catch (e) { console.warn('setMode recall failed', e); }
                }
                // Apply frequency in UI and to spectrum, then send to backend
                try {
                  const fHz = Number(m.freq);
                  const fKHz = (Number.isFinite(fHz) && fHz !== 0) ? (fHz / 1000.0).toFixed(3) : m.freq;
                  setFrequencyReadout(fKHz);
                  descBox.value = m.desc || '';
                  const fVal = Number(fHz);
                  if (!Number.isNaN(fVal) && typeof spectrum !== 'undefined' && spectrum) {
                    spectrum.setFrequency(Math.round(fVal));
                    updateCWMarker();
                    spectrum.checkFrequencyAndClearOverlays(Math.round(fVal));
                  }
                  try {
                    if (typeof sendControl === 'function') {
                      sendControl('freq', 'F:' + (Math.round(fVal) / 1000.0).toFixed(3));
                    } else if (ws && ws.readyState === WebSocket.OPEN) {
                      ws.send('F:' + (Math.round(fVal) / 1000.0).toFixed(3));
                    }
                    // If keepFreqCentered is enabled, also center the zoom on the recalled frequency
                    try {
                      if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) {
                        try {
                          spectrum.setCenterHz(Math.round(fVal));
                        } catch (e) {}
                        // Suppress remote-driven redraws briefly so local redraw isn't overwritten
                        try { spectrum._suppressRemoteDrawUntil = Date.now() + (Number.isFinite(window.remoteDrawSuppressMs) ? window.remoteDrawSuppressMs : 300); } catch (e) {}
                        const centerMsg = 'Z:c:' + (Math.round(fVal) / 1000.0).toFixed(3);
                        setTimeout(() => {
                          try {
                            if (typeof sendControl === 'function') sendControl('zoom_center', centerMsg, 150, true);
                            else if (ws && ws.readyState === WebSocket.OPEN) ws.send(centerMsg);
                          } catch (e) {}
                        }, (Number.isFinite(window.zoomCenterDelayMs) ? window.zoomCenterDelayMs : 20));
                      }
                    } catch (e) {}
                  } catch (e) { console.warn('Failed to send recalled frequency to backend', e); }
                  saveSettings();
                } catch (e) {
                  console.warn('Recall frequency apply failed', e);
                }
                } else {
                    descBox.value = '';
                }
            };
            deleteBtn.onclick = function() {
                window.loadMemories();
                var idx = parseInt(sel.value, 10);
                window.memories[idx] = { freq: '', desc: '', mode: '' };
                window.saveMemories();
                window.updateDropdownLabels();
                descBox.value = '';
            };
            exportBtn.onclick = function() {
                window.loadMemories();
                var data = JSON.stringify(window.memories, null, 2);
                var blob = new Blob([data], { type: 'application/json' });
                var url = URL.createObjectURL(blob);

                // Use only the IP address (no port) in the filename
                var serverIP = window.location.hostname.replace(/:/g, '_');
                               var filename = `channel_memories_${serverIP}.json`;

                var a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                setTimeout(() => {
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);
                }, 100);
            };
            importBtn.onclick = function() { importInput.click(); };
            importInput.onchange = function(e) {
                var file = e.target.files[0];
                if (!file) return;
                var reader = new FileReader();
                reader.onload = function(evt) {

                    try {
                        var arr = JSON.parse(evt.target.result);
                        if (Array.isArray(arr) && (arr.length === 50 || arr.length === MEMORY_SLOT_COUNT)) {
                          var newMemories = Array(MEMORY_SLOT_COUNT).fill(null).map(() => ({ freq: '', desc: '', mode: '' }));
                            if (typeof arr[0] === 'string') {
                          arr.forEach((f, i) => { newMemories[i] = { freq: normalizeLegacyMemoryFrequencyToHz(f), desc: '', mode: '' }; });
                            } else {
                          arr.forEach((m, i) => { newMemories[i] = { freq: normalizeStoredMemoryFrequency(m.freq || ''), desc: m.desc || '', mode: m.mode || '' }; });
                            }
                          for (let i = 0; i < MEMORY_SLOT_COUNT; i++) {
                                window.memories[i] = newMemories[i];
                            }
                            window.saveMemories();
                            window.updateDropdownLabels();
                            var idx = parseInt(sel.value, 10);
                            var m = window.memories[idx];
                            descBox.value = m && m.desc ? m.desc : '';
                        } else {
                            alert('Invalid channel memories file.');
                        }
                    } catch (e) {
                        alert('Failed to import channel memories: ' + e.message);
                    }
                };
                reader.readAsText(file);
            };
            // Initialize desc box for first memory
            descBox.value = window.memories[parseInt(sel.value, 10)].desc || '';

            // Initialize QuickBW preset and button
            try {
              loadQuickBWPreset();
              const cwBtn = document.getElementById('cw_instant_button');
              if (cwBtn) {
                cwBtn.onclick = function() { applyQuickBW(); };
              }
              const modeEl = document.getElementById('mode');
              if (modeEl) {
                modeEl.addEventListener('change', updateQuickBWButtonState);
              }
              // ensure initial button state
              updateQuickBWButtonState();
              // Initialize QuickBW inputs and Save button (in options dialog)
              try {
                const cwLower = document.getElementById('cw_lower_input');
                const cwUpper = document.getElementById('cw_upper_input');
                const cwSave = document.getElementById('cw_save_button');
                if (cwLower) cwLower.value = quickBWPreset.lowerOffset;
                if (cwUpper) cwUpper.value = quickBWPreset.upperOffset;
                if (cwSave) {
                  cwSave.onclick = function() {
                    try {
                      const lo = Number(document.getElementById('cw_lower_input').value);
                      const hi = Number(document.getElementById('cw_upper_input').value);
                      if (Number.isFinite(lo) && Number.isFinite(hi)) {
                        quickBWPreset.lowerOffset = lo;
                        quickBWPreset.upperOffset = hi;
                        saveQuickBWPreset();
                        // If QuickBW currently active, reapply offsets for current mode
                        if (quickBWActive) {
                          const modeEl = document.getElementById('mode');
                          const lowEl = document.getElementById('filterLowInput');
                          const highEl = document.getElementById('filterHighInput');
                          const m = (modeEl && modeEl.value) ? modeEl.value.toLowerCase() : '';
                          if (lowEl && highEl && (m === 'usb' || m === 'lsb')) {
                            if (m === 'usb') {
                              lowEl.value = Math.min(lo, hi);
                              highEl.value = Math.max(lo, hi);
                            } else {
                              lowEl.value = -Math.max(lo, hi);
                              highEl.value = -Math.min(lo, hi);
                            }
                            sendFilterEdges();
                          }
                        }
                      } else {
                        alert('Please enter valid numeric offsets');
                      }
                    } catch (e) { console.error('Failed to save QuickBW offsets', e); }
                  };
                }
              } catch (e) { /* ignore */ }
            } catch (e) { console.error('QuickBW init failed', e); }

            // Initialize Network Bandwidth (Live) controls
            try { initBandwidthControls(); } catch (e) { console.error('Bandwidth controls init failed', e); }

            // --- END OF ALL INITIALIZATION ---
            settingsReady = true; // Allow saveSettings() from now on
        })
        .catch(error => {
            console.error('Error loading optionsDialog.html:', error);
        });

    // --- Band Selectors ---
    const bandCategory = document.getElementById('band_category');
    const band = document.getElementById('band');
    if (bandCategory && band) {
        bandCategory.addEventListener('change', function() {
            band.innerHTML = '';
            const dummy = document.createElement('option');
            dummy.value = '';
            dummy.textContent = 'Select:';
            dummy.disabled = true;
            dummy.selected = true;
            band.appendChild(dummy);
            const opts = bandOptions[this.value] || [];
            opts.forEach(opt => {
                const o = document.createElement('option');
                o.value = opt.freq;
                o.textContent = opt.label;
                band.appendChild(o);
            });
        });
        band.addEventListener('change', function() {
            if (this.value) setBand(this.value);
        });
        bandCategory.dispatchEvent(new Event('change'));
    }
});

// Overlay trace functionality has been moved to spectrum.js
function resetSettings() {
  // Clear all local storage for this origin
  localStorage.clear();
  // Ensure waterfallBias has a sensible default after reset so Options dialog shows it
  try { localStorage.setItem('waterfallBias', '5'); } catch (e) {}
  // Reload the current page (preserves URL, reloads from server)
  window.location.reload();
}

let csvMinuteTimer = null;

function handleWriteInfoClickMinimal() {
    const minuteInput = document.getElementById('csvMinuteInput');
    const writeInfoBtn = document.getElementById('csv_out');
    let minutes = parseInt(minuteInput.value, 10) || 0;
    if (minutes > 0) {
        if (csvMinuteTimer) clearInterval(csvMinuteTimer);
        dumpCSV();
        csvMinuteTimer = setInterval(dumpCSV, minutes * 60 * 1000);
        if (writeInfoBtn) {
            writeInfoBtn.textContent = 'Write Info!';
            writeInfoBtn.title = 'Write Info is periodically being written, enter 0 and press again to stop';
        }
        alert(`Write Info timer started: exporting every ${minutes} minute(s).`);
    } else {
        if (csvMinuteTimer) {
            clearInterval(csvMinuteTimer);
            csvMinuteTimer = null;
            dumpCSV();
            if (writeInfoBtn) {
                writeInfoBtn.textContent = 'Write Info';
                writeInfoBtn.title = 'Write Info and/or start/stop periodic info export';
            }
            alert('Write Info timer stopped. One last export completed.');
        } else {
            dumpCSV();
            if (writeInfoBtn) {
                writeInfoBtn.textContent = 'Write Info';
                writeInfoBtn.title = 'Write Info and/or start/stop periodic info export';
            }
            alert('Exporting info file one time.');
        }
    }
}

// Patch event handler setup after dialog load
const origInitDialogEvents = window.initializeDialogEventListeners;
window.initializeDialogEventListeners = function() {
    if (typeof origInitDialogEvents === 'function') origInitDialogEvents();
    const btn = document.getElementById('csv_out');
    if (btn) btn.onclick = handleWriteInfoClickMinimal;
};

// --- Periodic WWV Solar Data Fetch ---
function fetchAndDisplayWWVSolarData() {
    fetch('https://services.swpc.noaa.gov/text/wwv.txt')
        .then(response => response.text())
        .then(text => {
            // Parse Solar Flux
            const fluxMatch = text.match(/Solar flux (\d+)/);
            const aMatch = text.match(/A-index (\d+)/);
            // K-index can be a float, e.g. "K-index at 1200 UTC on 11 July was 4.33"
            const kMatch = text.match(/K-index.*?was ([\d.]+)/);
            // Issued time
            const issuedMatch = text.match(/:Issued:\s*([^\n]+)/);
            let flux = fluxMatch ? fluxMatch[1] : 'N/A';
            let a = aMatch ? aMatch[1] : 'N/A';
            let k = kMatch ? kMatch[1] : 'N/A';
            let issued = issuedMatch ? issuedMatch[1].trim() : '';
            const result = `WWV Flux=${flux}, A=${a}, K=${k}${issued ? " (" + issued + ")" : ""}`;
            const wwvElem = document.getElementById('wwv_solar');
            if (wwvElem) wwvElem.textContent = result;
        })
        .catch(() => {
            const wwvElem = document.getElementById('wwv_solar');
            if (wwvElem) wwvElem.textContent = 'WWV Flux=N/A, A=N/A, K=N/A';
        });
}

// --- Zoom bandwidth popup (shows transient kHz label while interacting with zoom slider) ---
(function(){
  let zoomBandwidthPopup = null;
  let zoomPopupHideTimer = null;
  let lastShownZoomIndex = null;

  function ensureZoomPopup() {
    if (zoomBandwidthPopup) return zoomBandwidthPopup;
    zoomBandwidthPopup = document.createElement('div');
    zoomBandwidthPopup.id = 'zoom_bw_popup';
    zoomBandwidthPopup.style.position = 'absolute';
    zoomBandwidthPopup.style.zIndex = 2000;
    zoomBandwidthPopup.style.padding = '6px 8px';
    zoomBandwidthPopup.style.borderRadius = '6px';
    zoomBandwidthPopup.style.background = 'rgba(0,0,0,0.85)';
    zoomBandwidthPopup.style.color = '#fff';
    zoomBandwidthPopup.style.fontSize = '13px';
    zoomBandwidthPopup.style.fontFamily = 'sans-serif';
    zoomBandwidthPopup.style.pointerEvents = 'none';
    zoomBandwidthPopup.style.transition = 'opacity 0.12s ease';
    zoomBandwidthPopup.style.opacity = '0';
    zoomBandwidthPopup.style.whiteSpace = 'nowrap';
    document.body.appendChild(zoomBandwidthPopup);
    return zoomBandwidthPopup;
  }

  function hideZoomBandwidthPopupNow() {
    if (zoomPopupHideTimer) { clearTimeout(zoomPopupHideTimer); zoomPopupHideTimer = null; }
    if (zoomBandwidthPopup) zoomBandwidthPopup.style.opacity = '0';
  }

  function showZoomBandwidthPopupForValue(value, evt) {
    try {
      const zoomEl = document.getElementById('zoom_level');
      if (!zoomEl) return;
      const min = Number(zoomEl.min) || 0;
      const max = Number(zoomEl.max) || (window.zoomTable ? window.zoomTable.length - 1 : 10);
      let v = Number(value);
      if (isNaN(v)) v = zoomEl.valueAsNumber || parseInt(zoomEl.value, 10) || 0;
      v = Math.max(min, Math.min(max, v));

      // determine zoomTable entry
      const idx = Math.round(v);
      // Determine if this call originated from a user pointer down (click/touch) event.
      const isUserDown = evt && (evt.type === 'pointerdown' || evt.type === 'mousedown' || evt.type === 'touchstart');
      // If we've already shown the popup for this zoom index, just extend the hide timer and don't re-show,
      // unless this invocation was a direct user selection (pointer/mouse down) in which case we want to
      // present the bandwidth even if the zoom index hasn't changed.
      if (idx === lastShownZoomIndex && !isUserDown) {
        if (zoomPopupHideTimer) {
          clearTimeout(zoomPopupHideTimer);
          zoomPopupHideTimer = setTimeout(() => { hideZoomBandwidthPopupNow(); }, 900);
        }
        return; // no change in zoom level and not a user-down event, don't display again
      }
      const table = window.zoomTable || [];
      const entry = table[idx] || table[Math.min(idx, table.length-1)] || null;
      let bwHz = 0;
      // Prefer runtime `binWidthHz * binCount` which is provided by the server
      // and represents the actual per-bin width and FFT size. If not available,
      // fall back to the zoom table's nominal entry span.
      if (typeof binWidthHz === 'number' && binWidthHz > 0 && typeof binCount === 'number' && binCount > 0) {
        bwHz = binWidthHz * binCount;
      } else if (entry && typeof entry.bin_width === 'number' && typeof entry.bin_count === 'number') {
        bwHz = (entry.bin_width * entry.bin_count);
      } else {
        bwHz = (typeof binWidthHz === 'number' ? binWidthHz : 1) * (typeof binCount === 'number' ? binCount : 1);
      }

      // If the calculated bandwidth exceeds the system Nyquist (fs/2), clamp to fs/2.
      // This commonly happens when the slider reaches zoom level 0; the proper displayed
      // value should not exceed input_samprate/2 and is effectively zoom level 1's fs/2.
      if (typeof input_samprate === 'number' && input_samprate > 0 && bwHz > (input_samprate / 2)) {
        bwHz = input_samprate / 2;
      }

      // Always format bandwidth in kHz with one decimal digit (e.g. "2.5 kHz")
      const kHzFloat = bwHz / 1000.0;
      const kHzNum = Number(kHzFloat.toFixed(1));
      const kHzLabel = kHzNum.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
      const label = `${kHzLabel} kHz`;

  const popup = ensureZoomPopup();
  lastShownZoomIndex = idx;
      popup.textContent = label;

      // position above thumb: approximate using percentage of value across control
      const rect = zoomEl.getBoundingClientRect();
      const pct = (v - min) / Math.max(1, (max - min));
      const pageLeft = rect.left + window.scrollX + pct * rect.width;
      // center popup horizontally on the thumb
      const popupWidth = popup.offsetWidth || 60;
      const left = Math.round(pageLeft - (popupWidth / 2));
      const top = Math.round(rect.top + window.scrollY - popup.offsetHeight - 10);
      popup.style.left = `${left}px`;
      popup.style.top = `${top}px`;
      popup.style.opacity = '1';

      // reset hide timer
      if (zoomPopupHideTimer) clearTimeout(zoomPopupHideTimer);
      zoomPopupHideTimer = setTimeout(() => { hideZoomBandwidthPopupNow(); }, 900);
    } catch (e) {
      // ignore errors in optional UI
      console.debug('zoom popup error', e);
    }
  }

  // Attach listeners after DOM ready
  window.addEventListener('DOMContentLoaded', function() {
    const zoomEl = document.getElementById('zoom_level');
    if (!zoomEl) return;

    // Do NOT show bandwidth popup while the user is dragging the slider.
    // We'll show the popup explicitly when the In/Out buttons are used.
    const onInput = function(e) { /* suppressed during drag */ };
    // Pointer down/mouse down handlers do nothing for popup
    const onPointerDown = function(e) { /* suppressed */ };
    const onMouseDown = function(e) { /* suppressed */ };
    const onPointerMove = function(e) { /* suppressed during drag */ };
    const onPointerUp = function(e) { if (zoomPopupHideTimer) clearTimeout(zoomPopupHideTimer); zoomPopupHideTimer = setTimeout(hideZoomBandwidthPopupNow, 600); };

    zoomEl.addEventListener('input', onInput, { passive: true });
  zoomEl.addEventListener('pointerdown', onPointerDown);
  zoomEl.addEventListener('mousedown', onMouseDown);
    zoomEl.addEventListener('pointermove', onPointerMove);
    // pointerup and mouseup/touchend
    zoomEl.addEventListener('pointerup', onPointerUp);
    zoomEl.addEventListener('mouseup', onPointerUp);
    zoomEl.addEventListener('touchend', onPointerUp);
    // Do not show popup on slider change events (we show it only on button presses)
    zoomEl.addEventListener('change', function(e){ if (zoomPopupHideTimer) clearTimeout(zoomPopupHideTimer); zoomPopupHideTimer = setTimeout(hideZoomBandwidthPopupNow, 600); });

    // hide on window resize or scroll
    window.addEventListener('resize', hideZoomBandwidthPopupNow);
    window.addEventListener('scroll', hideZoomBandwidthPopupNow);
  });

  // Expose popup helpers so other code (buttons) can trigger the same transient display
  window.showZoomBandwidthPopupForValue = showZoomBandwidthPopupForValue;
  window.hideZoomBandwidthPopupNow = hideZoomBandwidthPopupNow;

})();

// Initial fetch and then every hour, after DOM is ready
window.addEventListener('DOMContentLoaded', function() {
    fetchAndDisplayWWVSolarData();
    setInterval(fetchAndDisplayWWVSolarData, 60 * 60 * 1000);
});

// Attach listeners to detect when the user manually edits the frequency
window.addEventListener('DOMContentLoaded', function() {
  try {
    const freqEl = document.getElementById('freq');
    if (freqEl) {
      const markUserTyped = function() {
        userTypedFreq = true;
        if (userTypedFreqTimer) clearTimeout(userTypedFreqTimer);
        // Keep the flag true for a short window so onchange/blurs are
        // considered user-initiated. 3 seconds is ample.
        userTypedFreqTimer = setTimeout(function(){ userTypedFreq = false; userTypedFreqTimer = null; }, 3000);
      };
      freqEl.addEventListener('input', markUserTyped, { passive: true });
      freqEl.addEventListener('change', markUserTyped, { passive: true });
    }
    // Also mark clicks on any Set button that invokes setFrequencyW()
    const setBtn = document.querySelector('button[onclick*="setFrequencyW"]');
    if (setBtn) {
      setBtn.addEventListener('click', function() {
        userTypedFreq = true;
        if (userTypedFreqTimer) clearTimeout(userTypedFreqTimer);
        userTypedFreqTimer = setTimeout(function(){ userTypedFreq = false; userTypedFreqTimer = null; }, 3000);
      });
    }
  } catch (e) { console.error('Failed to attach freq input listeners', e); }
});
