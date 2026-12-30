/*
 * Copyright (c) 2019 Jeppe Ledet-Pedersen
 * This software is released under the MIT license.
 * See the LICENSE file for further details.
 */
'use strict';
// Configurable delay (milliseconds) between sending `F:` and `Z:c:` when KFC
// is enabled. Edit this value here to adjust how quickly the spectrum recenters.
window.zoomCenterDelayMs = 20;
// Suppress remote-driven redraws for a short window after a user-initiated change
// to avoid transient visual jumps. Edit this value (ms) to tune behavior.
window.remoteDrawSuppressMs = 100;

/**
 * Spectrum constructor function.
 *
 * Creates a new Spectrum display instance, initializing all state, canvases, and event handlers for spectrum and waterfall visualization.
 *
 * @constructor
 * @param {string} id - The DOM element ID of the main canvas to use for the spectrum display.
 * @param {Object} [options] - Optional configuration object.
 * @param {number} [options.centerHz=0] - Initial center frequency in Hz.
 * @param {number} [options.spanHz=0] - Initial frequency span in Hz.
 * @param {number} [options.wf_size=0] - Number of FFT bins (width of the waterfall).
 * @param {number} [options.wf_rows=256] - Number of rows in the waterfall display.
 * @param {number} [options.spectrumPercent=50] - Percentage of the canvas height used for the spectrum display.
 * @param {number} [options.spectrumPercentStep=5] - Step size for changing spectrum height percentage.
 * @param {number} [options.averaging=0] - FFT averaging factor.
 * @param {boolean} [options.maxHold=false] - Whether max hold is enabled initially.
 * @param {number} [options.bins=false] - Number of FFT bins.
 *
 * @description
 * Initializes the spectrum and waterfall canvases, sets up default display parameters, and attaches mouse and keyboard event handlers for user interaction.
 * Handles spectrum display, waterfall rendering, autoscaling, color maps, and user controls for tuning and zooming.
 * Also handles overlay trace functionality for importing, exporting, and displaying spectrum data.
 */
function Spectrum(id, options) {
    // Handle options
    this.startMinHoldTimestamp = Date.now() + 2000; // wait 2 seconds before grabbing real min values
    this.centerHz = (options && options.centerHz) ? options.centerHz : 0;
    this.spanHz = (options && options.spanHz) ? options.spanHz : 0;
    this.wf_size = (options && options.wf_size) ? options.wf_size : 0;
    this.wf_rows = (options && options.wf_rows) ? options.wf_rows : 256;
    this.spectrumPercent = (options && options.spectrumPercent) ? options.spectrumPercent : 50;
    this.spectrumPercentStep = (options && options.spectrumPercentStep) ? options.spectrumPercentStep : 5;
    this.averaging = (options && options.averaging) ? options.averaging : 0;
    this.maxHold = (options && options.maxHold) ? options.maxHold : false;
    this.bins = (options && options.bins) ? options.bins : false;
    this.graticuleIncrement = 5;  // Default value for graticule spacing

    // Setup state
    this.paused = false;
    this.autoPausedByVisibility = false;
    this.fullscreen = false;
    // newell 12/1/2024, 10:16:50
    // set default spectrum ranges to match the scaled bin amplitudes
    this.min_db = -120;
    this.max_db = 0;
    this.wf_min_db = -120;
    this.wf_max_db = 0;
    this.spectrumHeight = 0;

    // Colors
    this.colorindex = 9;                // Default colormap index to Kiwi
    this.colormap = colormaps[9];

    // Create main canvas and adjust dimensions to match actual
    this.canvas = document.getElementById(id);
    this.canvas.height = this.canvas.clientHeight;
    this.canvas.width = this.canvas.clientWidth;
    this.ctx = this.canvas.getContext("2d");
    this.ctx.fillStyle = "black";
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

    // Create offscreen canvas for axes
    this.axes = document.createElement("canvas");
    this.axes.height = 1; // Updated later
    this.axes.width = this.canvas.width;
    this.ctx_axes = this.axes.getContext("2d");

    // Create offscreen canvas for waterfall
    this.wf = document.createElement("canvas");
    this.wf.height = this.wf_rows;
    this.wf.width = this.wf_size;
    this.ctx_wf = this.wf.getContext("2d");
    // Backup canvas for shifting operations while dragging
    this._wf_backup = document.createElement("canvas");
    this._wf_backup.width = this.wf.width;
    this._wf_backup.height = this.wf.height;
    this._ctx_wf_backup = this._wf_backup.getContext('2d');

    // Left-drag state for waterfall shifting
    this._leftDragging = false;
    this._dragShiftPx = 0;

    this.autoscale = false;
    this.autoscaleWait = 0;
    
    // Auto-averaging autoscale (5-second window collection and averaging)
    this.autoscaleAveragingPeriod = 5000; // 5 seconds in milliseconds (configurable constant)
    this.autoscaleAverageBuffer = []; // Array of {minimum, maximum, timestamp}
    this.autoscaleAverageStartTime = null;
    this.autoscaleAveragingActive = false;
    
    this.freezeMinMax = false; // Flag to freeze min/max 
    this.decay = 1.0;
    this.cursor_active = false;
    this.cursor_step = 1000;
    this.cursor_freq = 10000000;

    // Show band edges by default; actual default/value comes from global enableBandEdges set by radio.js
    this.showBandEdges = false;
    try {
        if (typeof window.enableBandEdges !== 'undefined') {
            this.showBandEdges = !!window.enableBandEdges;
        } else {
            // backward compatibility: fall back to previous localStorage key
            var _v = localStorage.getItem('showBandEdges');
            if (_v === '0' || _v === 'false') this.showBandEdges = false;
            else if (_v === '1' || _v === 'true') this.showBandEdges = true;
        }
    } catch (e) {
        // ignore storage errors and keep default
    }

    this.radio_pointer = undefined;
    // backend frequency marker (set by radio.js when BFREQ arrives in CW modes)
    this.backendMarkerActive = false;
    this.backendMarkerHz = null;

    // Trigger first render
    this.setAveraging(this.averaging);
    this.updateSpectrumRatio();
    this.resize();
    // Load waterfallBias from localStorage if present, default to 5
    try {
        var _wb = localStorage.getItem('waterfallBias');
        this.waterfallBias = (_wb !== null && _wb !== undefined) ? Number(_wb) : 5;
        if (isNaN(this.waterfallBias)) this.waterfallBias = 5;
    } catch (e) {
        this.waterfallBias = 5;
    }
    // debug flag for waterfall shift diagnostics (removed)
    
    // Initialize overlay trace functionality
    this._overlayTrace = null;
    
    // Setup overlay buttons if they exist in the DOM
    var self = this;
    
    // Try to set up buttons immediately if DOM is already loaded
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(function() {
            //console.log('DOM already ready, setting up overlay buttons');
            if (typeof self.setupOverlayButtons === 'function') {
                self.setupOverlayButtons();
            }
        }, 100);
    }
    
    // Also set up on DOMContentLoaded in case we're still loading
    document.addEventListener('DOMContentLoaded', function() {
        setTimeout(function() {
            //console.log('DOMContentLoaded fired, setting up overlay buttons');
            if (typeof self.setupOverlayButtons === 'function') {
                self.setupOverlayButtons();
            }
            // (Removed legacy listener for 'zoom_center' button - zoom is handled via `radio.js`)
        }, 100); // Small delay to ensure DOM is fully loaded
    });

    // Tune by dragging with the right mouse button or in touch Tune mode.
    let tuneDragButton = null;
    let dragStarted = false;
    const dragThreshold = 4; // CSS pixels
    const touchDragThreshold = 8;
    let startX = 0;
    let startY = 0;
    let startFreqHz = 0;
    let pendingFreqHz = null;
    // Pending frequency message to hold latest desired frequency when WS backpressure is high
    let pendingFreqMsg = null;
    const WS_BUFFER_BACKPRESSURE_THRESHOLD = 200000; // bytes; tune as needed
    // Left-button drag / click state
    let leftDown = false;
    let leftDragStarted = false;
    let leftStartX = 0;
    let leftStartY = 0;
    let leftStartTime = 0;
    let leftStartCenterHz = 0;
    // Throttle sending center requests to backend during drag (ms)
    let lastCenterSend = 0;
    const centerSendInterval = 300; // ms
    // Filter edge drag state: null, 'low', or 'high'
    this._filterDragEdge = null;
    const FILTER_EDGE_HIT_PX = 6; // pixel hit-test tolerance for grabbing a filter edge
    let lastFilterEdgeSend = 0;
    const filterEdgeSendInterval = 100; // ms, throttle network sends while dragging a filter edge
    const spectrum = this;
    const usesTouchEvents = 'ontouchstart' in window;
    let touchGesture;

    // Try to flush any pending frequency message when websocket buffer drains
    function tryFlushPendingFreq() {
        if (!pendingFreqMsg) return;
        if (typeof ws === 'undefined' || !ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            const buffered = ws.bufferedAmount || 0;
            if (buffered > 50000) return; // wait until buffer drops below this smaller threshold
            if (typeof sendControl === 'function') {
                sendControl('freq', pendingFreqMsg, 50);
            } else {
                ws.send(pendingFreqMsg);
            }
            pendingFreqMsg = null;
        } catch (e) {
            // keep pending if send fails
            console.warn('tryFlushPendingFreq failed', e);
        }
    }
    // Periodically attempt to flush pending frequency messages
    setInterval(tryFlushPendingFreq, 200);

    function beginTuneDrag(point, button) {
        tuneDragButton = button;
        dragStarted = false;
        startX = point.clientX;
        startY = point.clientY;
        startFreqHz = spectrum.frequency;
        pendingFreqHz = null;
    }

    function tuneByDrag(frequency) {
        spectrum.setFrequency(frequency);
        const frequencyKHz = (frequency / 1000).toFixed(3);
        setFrequencyReadout(frequencyKHz);
        pendingFreqMsg = 'F:' + frequencyKHz;
        if (typeof ws === 'undefined' || !ws || ws.readyState !== WebSocket.OPEN ||
            ws.bufferedAmount > WS_BUFFER_BACKPRESSURE_THRESHOLD) return;
        try {
            if (typeof sendControl === 'function') sendControl('freq', pendingFreqMsg, 200);
            else ws.send(pendingFreqMsg);
            pendingFreqMsg = null;
        } catch (e) {
            // Keep the most recent frequency for the next flush.
        }
    }

    // Helper to save and set FFT averaging for the duration of a drag
    this._savedAveraging = undefined;
    this._saveAndSetAveraging = function(val) {
        // prefer the existing 'averaging' property which is used elsewhere
        if (typeof this.averaging !== 'undefined') {
            if (typeof this._savedAveraging === 'undefined') this._savedAveraging = this.averaging;
            this.averaging = val;
            // update alpha if used elsewhere
            if (typeof this.alpha !== 'undefined') this.alpha = 2 / (this.averaging + 1);
            //console.log('Saved averaging:', this._savedAveraging, ' set to', val);
        } else {
            // Fallback: create property
            if (typeof this._savedAveraging === 'undefined') this._savedAveraging = undefined;
            this.averaging = val;
        }
    };
    this._restoreAveraging = function() {
        if (typeof this._savedAveraging !== 'undefined') {
            try {
                if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
                    const finalCenterMsg = "Z:c:" + (spectrum.centerHz / 1000.0).toFixed(3);
                    if (typeof sendControl === 'function') sendControl('zoom_center', finalCenterMsg, centerSendInterval);
                    else ws.send(finalCenterMsg);
                }
            } catch (err) {
                console.warn('Failed to send final center update', err);
            }
            try {
                this.averaging = this._savedAveraging;
                this._savedAveraging = undefined;
                if (typeof this.alpha !== 'undefined') this.alpha = 2 / (this.averaging + 1);
            } catch (err2) {
                // ignore
            }
        }
    };

    this.checkFrequencyIsValid = function(frequencyRequested) {
        if (typeof this.input_samprate !== "number" || isNaN(this.input_samprate)) {
            console.warn("input_samprate is not set on spectrum object.");
            return false;
        }
        const validFrequency = frequencyRequested >= 0 && frequencyRequested <= this.input_samprate / 2;
        if (!validFrequency) {
            console.warn("Requested frequency is out of range: " + frequencyRequested);
        }
        return validFrequency;
    };

    function beginGraphGesture(point, button, touch) {
        if (button === 0) { // Primary button or touch: tap, pan, or grab a filter edge.
            const edgePixels = window.filterEdgeDragEnabled && !window.ka9qNotches?.isArmed()
                ? spectrum.getFilterEdgeScreenX() : null;
            if (edgePixels) {
                const x = point.clientX - spectrum.canvas.getBoundingClientRect().left;
                const distLow = Math.abs(x - edgePixels.xLow);
                const distHigh = Math.abs(x - edgePixels.xHigh);
                // Grab whichever edge is closest, as long as it's within the hit tolerance.
                // This lets the low edge be grabbed even when it sits very near the carrier.
                if (Math.min(distLow, distHigh) <= (touch ? 15 : FILTER_EDGE_HIT_PX)) {
                    spectrum._filterDragEdge = (distLow <= distHigh) ? 'low' : 'high';
                    spectrum.canvas.style.cursor = 'ew-resize';
                    return true;
                }
            }
            leftDown = true;
            leftDragStarted = false;
            leftStartX = point.clientX;
            leftStartY = point.clientY;
            leftStartTime = Date.now();
            leftStartCenterHz = spectrum.centerHz;
            if (touch && spectrum.canvas.dataset.touchDragMode === 'tune') beginTuneDrag(point, 0);
        } else if (button === 2) { // Right mouse button: start drag to move tuned frequency
            beginTuneDrag(point, 2);
            spectrum.canvas.style.cursor = "grabbing";
            return true;
        }
        return false;
    }
   
    // Prevent context menu on right click
    this.canvas.addEventListener('contextmenu', function(e) {
        e.preventDefault();
    });

    // Hover feedback: show a resize cursor when over a filter edge (not while dragging)
    this.canvas.addEventListener('pointermove', function(e) {
        if (e.pointerType === 'touch') return;
        if (leftDown || tuneDragButton !== null || spectrum._filterDragEdge) return;
        const edgePixels = window.filterEdgeDragEnabled ? spectrum.getFilterEdgeScreenX() : null;
        if (!edgePixels) { spectrum.canvas.style.cursor = ""; return; }
        const distLow = Math.abs(e.offsetX - edgePixels.xLow);
        const distHigh = Math.abs(e.offsetX - edgePixels.xHigh);
        spectrum.canvas.style.cursor = (Math.min(distLow, distHigh) <= FILTER_EDGE_HIT_PX) ? "ew-resize" : "";
    });

    function moveGraphGesture(point, buttons, touch) {
        const rect = spectrum.canvas.getBoundingClientRect();
        const threshold = touch ? touchDragThreshold : dragThreshold;
        // Dragging a filter edge (low or high) takes priority over spectrum panning
        if (spectrum._filterDragEdge) {
            if (!touch && !(buttons & 1)) { // button released outside the canvas
                spectrum._filterDragEdge = null;
                spectrum.canvas.style.cursor = "";
                return;
            }
            const mouseX = point.clientX - rect.left;
            const hz_per_pixel = spectrum.spanHz / spectrum.canvas.width;
            const startFreq = spectrum.centerHz - (spectrum.spanHz / 2.0);
            const freqAtMouse = startFreq + (mouseX * hz_per_pixel);
            let offsetHz = freqAtMouse - spectrum.frequency;
            const minGapHz = 20; // keep low/high edges from crossing or collapsing
            const maxEdgeHz = (Number.isFinite(spectrum.outputSampleRate) && spectrum.outputSampleRate > 0)
                ? spectrum.outputSampleRate / 2
                : 6000;
            offsetHz = Math.max(-maxEdgeHz, Math.min(maxEdgeHz, offsetHz));
            if (spectrum._filterDragEdge === 'low') {
                offsetHz = Math.min(offsetHz, spectrum.filter_high - minGapHz);
                spectrum.filter_low = Math.round(offsetHz);
            } else {
                offsetHz = Math.max(offsetHz, spectrum.filter_low + minGapHz);
                spectrum.filter_high = Math.round(offsetHz);
            }
            try {
                const lowEl = document.getElementById('filterLowInput');
                const highEl = document.getElementById('filterHighInput');
                if (lowEl) lowEl.value = spectrum.filter_low;
                if (highEl) highEl.value = spectrum.filter_high;
            } catch (err) { /* ignore */ }
            try {
                const now = Date.now();
                if ((now - lastFilterEdgeSend) >= filterEdgeSendInterval) {
                    lastFilterEdgeSend = now;
                    if (typeof sendFilterEdges === 'function') sendFilterEdges(false);
                }
            } catch (err) { console.warn('Failed to send filter edges during drag', err); }
            if (spectrum.bin_copy) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false);
            return;
        }
        // Pan from the primary button or a touch in Pan mode.
        if (leftDown && tuneDragButton !== 0 && (touch || (buttons & 1))) {
            const dx = point.clientX - leftStartX;
            if (!leftDragStarted && Math.abs(dx) > threshold && (!touch || Math.abs(dx) > Math.abs(point.clientY - leftStartY))) {
                leftDragStarted = true;
                // begin drag: lower FFT averaging to make visual updates smoother
                try { spectrum._saveAndSetAveraging(4); } catch (e) { }
                // mark left-dragging for waterfall shift and snapshot current waterfall so shifts don't accumulate
                try {
                    spectrum._leftDragging = true;
                    spectrum._dragShiftPx = 0;
                    spectrum._leftStartCenterHz = leftStartCenterHz;
                    if (spectrum._ctx_wf_backup) {
                        spectrum._ctx_wf_backup.clearRect(0,0,spectrum._wf_backup.width,spectrum._wf_backup.height);
                        spectrum._ctx_wf_backup.drawImage(spectrum.ctx_wf.canvas, 0, 0);
                    }
                } catch (e) {}
            }
            if (leftDragStarted) {
                const hzPerPixel = spectrum.spanHz / spectrum.canvas.width;
                let newCenterHz = leftStartCenterHz - dx * hzPerPixel;
                spectrum.setCenterHz(newCenterHz);
                // compute drag shift from the change in centerHz so sign and magnitude match the visual shift
                try {
                    // compute integer bin shift directly from center frequency delta to avoid
                    // fractional pixel/canvas scaling errors. Round toward the drag direction
                    // to bias alignment in the direction the user is moving.
                    const hzPerWfBin = (spectrum.spanHz && spectrum.wf && spectrum.wf.width) ? (spectrum.spanHz / spectrum.wf.width) : hzPerPixel;
                    const centerDeltaHz = (spectrum._leftStartCenterHz - spectrum.centerHz);
                    // Compute raw fractional shift and immediate integer bin shift for preview
                    const rawShift = centerDeltaHz / hzPerWfBin;
                    let binShift;
                    if (rawShift > 0) binShift = Math.ceil(rawShift);
                    else if (rawShift < 0) binShift = Math.floor(rawShift);
                    else binShift = Math.round(rawShift);
                    // assign immediate preview integer shift so the cursor/preview matches the waterfall drawing
                    spectrum._wfShiftBins = binShift;
                    // keep an approximate display-pixel value for drawing (not authoritative)
                    try {
                        const canvasDisplayWidth = spectrum.ctx.canvas.width || spectrum.wf.width;
                        spectrum._dragShiftPx = Math.round(binShift * (canvasDisplayWidth / spectrum.wf.width));
                    } catch (e2) {}
                } catch (e) { }
                // Throttled request to backend to re-center spectrum bins
                try {
                    const now = Date.now();
                    if ((now - lastCenterSend) >= centerSendInterval) {
                                if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
                                const msg = "Z:c:" + (newCenterHz / 1000.0).toFixed(3);
                                if (typeof sendControl === 'function') sendControl('zoom_center', msg, centerSendInterval);
                                else ws.send(msg);
                            }
                        lastCenterSend = now;
                    }
                } catch (err) {
                    console.warn('Failed to send center update during drag', err);
                }
            }
            return;
        }

        // Tune from the secondary button or a touch in Tune mode.
        if (tuneDragButton === null || (!touch && !(buttons & 2))) return;
        const dx = point.clientX - startX;
        if (!dragStarted && Math.abs(dx) > threshold && (!touch || Math.abs(dx) > Math.abs(point.clientY - startY))) {
            dragStarted = true;
        }
        if (!dragStarted) return; // Don't start drag logic until threshold passed

        const hzPerPixel = spectrum.spanHz / spectrum.canvas.width;
        const frequency = startFreqHz + dx * hzPerPixel;
        if (!spectrum.checkFrequencyIsValid(frequency)) return;
        pendingFreqHz = frequency;
        if (spectrum && spectrum._overlayTraces && spectrum._overlayTraces.length > 0) {
            spectrum.clearOverlayTrace();
        }

        tuneByDrag(pendingFreqHz);

        if (spectrum.bin_copy) {
            spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false);
        }
    }

    function finishGraphGesture(point, button, touch) {
        // Finalize a filter-edge drag: send final edges and bail out before quick-click/pan logic
        if (spectrum._filterDragEdge && button === 0) {
            try { if (typeof sendFilterEdges === 'function') sendFilterEdges(true); } catch (err) { console.warn('Failed to send final filter edges', err); }
            spectrum._filterDragEdge = null;
            spectrum.canvas.style.cursor = "";
            return;
        }
        // A short tap or primary click tunes to the point in either drag mode.
        if (leftDown && button === 0) {
            const dragDuration = Date.now() - leftStartTime;
            const rect = spectrum.canvas.getBoundingClientRect();
            const threshold = touch ? touchDragThreshold : dragThreshold;
            const distanceX = Math.abs(point.clientX - leftStartX);
            const distanceY = Math.abs(point.clientY - leftStartY);
            if (!leftDragStarted && !dragStarted && dragDuration < 250 && distanceX < threshold && (!touch || distanceY < threshold)) {
                if (window.ka9qNotches?.pick(spectrum, leftStartX, leftStartY)) {
                    cancelGraphGesture();
                    return;
                }
                const hzPerPixel = spectrum.spanHz / spectrum.canvas.width;
                const clickedHz = spectrum.centerHz + (leftStartX - rect.left - spectrum.canvas.width / 2) * hzPerPixel;
                let freq_khz = clickedHz / 1000;
                let step = increment / 1000;
                let snapped_khz = Math.round(freq_khz / step) * step;
                if (spectrum.cursor_active) {
                    spectrum.cursor_freq = clickedHz;
                    if (spectrum.bin_copy) {
                        spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false);
                    }
                } else {
                    setFrequencyReadout(snapped_khz.toFixed(3));
                    const snapMsg = "F:" + snapped_khz.toFixed(3);
                    if (typeof sendControl === 'function') sendControl('freq', snapMsg, 200);
                    else ws.send(snapMsg);
                    spectrum.frequency = snapped_khz * 1000;
                    // If Keep Frequency Centered (KFC) is enabled, pre-shift and
                    // set the center so overlays and waterfall are consistent
                    // before we force a redraw below.
                    try {
                        if (typeof window.keepFreqCentered !== 'undefined' && window.keepFreqCentered) {
                            const newCenterHz = snapped_khz * 1000;
                            try {
                                spectrum.setCenterHz(newCenterHz);
                            } catch (e) {}
                            const centerMsg = "Z:c:" + snapped_khz.toFixed(3);
                            setTimeout(() => {
                                try {
                                    if (typeof sendControl === 'function') sendControl('zoom_center', centerMsg, 150);
                                    else if (ws && ws.readyState === WebSocket.OPEN) ws.send(centerMsg);
                                } catch (e) {}
                            }, (Number.isFinite(window.zoomCenterDelayMs) ? window.zoomCenterDelayMs : 20));
                        }
                    } catch (e) { /* ignore */ }
                    // Ensure overlays and waterfall are redrawn together using the
                    // latest local data so the frequency line/filter do not jump.
                    try { if (typeof updateCWMarker === 'function') updateCWMarker(); } catch (e) {}
                    try {
                        if (typeof spectrum.drawSpectrumWaterfall === 'function') {
                            if (spectrum.bin_copy && spectrum.bin_copy.length) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false);
                            else if (spectrum.binsAverage && spectrum.binsAverage.length) spectrum.drawSpectrumWaterfall(spectrum.binsAverage, false);
                        }
                    } catch (e) {}
                }
            } else if (leftDragStarted) {
                // Drag finished — send final center to backend so it will return freshly centered bins
                try {
                    if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
                        const finalCenterMsg = "Z:c:" + (spectrum.centerHz / 1000.0).toFixed(3);
                        if (typeof sendControl === 'function') sendControl('zoom_center', finalCenterMsg, centerSendInterval);
                        else ws.send(finalCenterMsg);
                    }
                } catch (err) {
                    console.warn('Failed to send final center update', err);
                }
            }
            // End of left mouse interaction: restore averaging if it was changed
            if (leftDragStarted) {
                try { spectrum._restoreAveraging(); } catch (e) { }
            }
            // If we were left-dragging, apply the final frozen shift to the live waterfall canvas
            if (leftDragStarted) {
                try {
                    const w = spectrum.wf.width;
                    const h = spectrum.wf.height;
                    let shiftPx = 0;
                    if (typeof spectrum._wfShiftBins === 'number') {
                        shiftPx = spectrum._wfShiftBins;
                    } else {
                        const displayShift = Math.round(spectrum._dragShiftPx || 0);
                        const canvasDisplayWidth = spectrum.ctx.canvas.width || w;
                        shiftPx = Math.round(displayShift * (w / canvasDisplayWidth));
                    }

                    if (shiftPx > 0) {
                        const s = Math.min(shiftPx, w);
                        spectrum.ctx_wf.fillStyle = 'black';
                        spectrum.ctx_wf.fillRect(0, 0, s, h);
                        spectrum.ctx_wf.drawImage(spectrum._wf_backup, 0, 0, w - s, h, s, 0, w - s, h);
                    } else if (shiftPx < 0) {
                        const s = Math.min(Math.abs(shiftPx), w);
                        spectrum.ctx_wf.fillStyle = 'black';
                        spectrum.ctx_wf.fillRect(w - s, 0, s, h);
                        spectrum.ctx_wf.drawImage(spectrum._wf_backup, s, 0, w - s, h, 0, 0, w - s, h);
                    } else {
                        // no shift
                        spectrum.ctx_wf.drawImage(spectrum._wf_backup, 0, 0);
                    }
                } catch (err) {
                    console.warn('Failed to apply final waterfall shift', err);
                }
                // debug logging removed
            }
            // clear dragging flags so waterfall returns to normal updates
            try { spectrum._leftDragging = false; spectrum._dragShiftPx = 0; spectrum._leftStartCenterHz = undefined; spectrum._lastDragDx = undefined; } catch (e) {}
            leftDown = false;
            leftDragStarted = false;
        }

        // End a tune drag and snap the final frequency to the configured step.
        if (button === tuneDragButton) {
            spectrum.canvas.style.cursor = "";
            if (pendingFreqHz !== null && dragStarted) {
                const snapped = Math.round(pendingFreqHz / increment) * increment;
                if (spectrum.checkFrequencyIsValid(snapped)) tuneByDrag(snapped);
            }
            tuneDragButton = null;
            dragStarted = false;
            pendingFreqHz = null;
            try {
                tryFlushPendingFreq();
            } catch (e) {}
        }
    }

    function cancelGraphGesture() {
        if (spectrum._filterDragEdge) sendFilterEdges(true);
        spectrum._filterDragEdge = null;
        if (leftDragStarted) spectrum._restoreAveraging();
        spectrum._leftDragging = false;
        spectrum._dragShiftPx = 0;
        spectrum._leftStartCenterHz = undefined;
        spectrum._lastDragDx = undefined;
        leftDown = false;
        leftDragStarted = false;
        tuneDragButton = null;
        dragStarted = false;
        pendingFreqHz = null;
        spectrum.canvas.style.cursor = '';
    }

    function usePointerGesture(event) {
        return event.isPrimary && !(usesTouchEvents && event.pointerType === 'touch');
    }

    this.canvas.addEventListener('pointerdown', (event) => {
        if (!usePointerGesture(event)) return;
        const touch = event.pointerType === 'touch';
        if (beginGraphGesture(event, touch ? 0 : event.button, touch)) event.preventDefault();
    });
    window.addEventListener('pointermove', (event) => {
        if (usePointerGesture(event)) moveGraphGesture(event, event.buttons, event.pointerType === 'touch');
    });
    window.addEventListener('pointerup', (event) => {
        if (!usePointerGesture(event)) return;
        const touch = event.pointerType === 'touch';
        finishGraphGesture(event, touch ? 0 : event.button, touch);
    });
    window.addEventListener('pointercancel', (event) => {
        if (usePointerGesture(event)) cancelGraphGesture();
    });

    if (usesTouchEvents) {
        const cancelTouchGesture = () => {
            if (!touchGesture) return;
            touchGesture = undefined;
            cancelGraphGesture();
        };
        this.canvas.addEventListener('touchstart', (event) => {
            if (event.touches.length !== 1) {
                cancelTouchGesture();
                return;
            }
            const point = event.changedTouches[0];
            touchGesture = { id: point.identifier, x: point.clientX, y: point.clientY, horizontal: false };
            beginGraphGesture(point, 0, true);
        }, { passive: true });
        this.canvas.addEventListener('touchmove', (event) => {
            if (!touchGesture) return;
            if (event.touches.length !== 1) {
                cancelTouchGesture();
                return;
            }
            const point = event.touches[0];
            if (point.identifier !== touchGesture.id) return;
            if (!touchGesture.horizontal) {
                const dx = Math.abs(point.clientX - touchGesture.x);
                const dy = Math.abs(point.clientY - touchGesture.y);
                if (Math.max(dx, dy) < dragThreshold) return;
                if (dy >= dx) {
                    cancelTouchGesture();
                    return;
                }
                touchGesture.horizontal = true;
            }
            // Leave vertical scrolling and multi-finger gestures to the browser.
            if (event.cancelable) event.preventDefault();
            moveGraphGesture(point, 0, true);
        }, { passive: false });
        this.canvas.addEventListener('touchend', (event) => {
            if (!touchGesture) return;
            const point = Array.from(event.changedTouches).find(touch => touch.identifier === touchGesture.id);
            if (!point) return;
            if (event.cancelable) event.preventDefault();
            touchGesture = undefined;
            finishGraphGesture(point, 0, true);
        }, { passive: false });
        this.canvas.addEventListener('touchcancel', cancelTouchGesture, { passive: true });
    }
}

Spectrum.prototype.setFrequency = function(freq) {
    this.frequency=freq;
}

Spectrum.prototype.setFilter = function(low,high) {
    this.filter_low=low;
    this.filter_high=high;
}

Spectrum.prototype.setPassbandDisplay = function(passband) {
    this.passbandDisplay = passband;
    if (passband && this._filterDragEdge) {
        this._filterDragEdge = null;
        this.canvas.style.cursor = '';
    }
    const bins = this.bin_copy?.length ? this.bin_copy : this.binsAverage;
    if (bins?.length) this.drawSpectrumWaterfall(bins, false, true, true);
};

// Compute the current on-screen pixel x-positions of the filter low/high edges,
// using the same frequency<->pixel mapping as the mouse-to-frequency handlers.
Spectrum.prototype.getFilterEdgeScreenX = function() {
    if (this.passbandDisplay) return null;
    if (!this.spanHz || !this.canvas || !this.canvas.width) return null;
    if (typeof this.filter_low !== 'number' || typeof this.filter_high !== 'number') return null;
    var hz_per_pixel = this.spanHz / this.canvas.width;
    if (!hz_per_pixel) return null;
    var startFreq = this.centerHz - (this.spanHz / 2.0);
    return {
        xLow: ((this.frequency + this.filter_low) - startFreq) / hz_per_pixel,
        xHigh: ((this.frequency + this.filter_high) - startFreq) / hz_per_pixel
    };
}


/*The `squeeze` function maps a dB value (signal level) to a vertical pixel position on the spectrum display, based on the current dB range.
- **Inputs:**
  - `value`: The dB value to map (e.g., a signal level).
  - `out_min`: The minimum output (usually the bottom pixel of the axis).
  - `out_max`: The maximum output (usually the top pixel of the axis).
- **Behavior:**
  - If `value` is below the minimum dB (`min_db`), it returns `out_min`.
  - If `value` is above the maximum dB (`max_db`), it returns `out_max`.
  - Otherwise, it linearly maps `value` from the range `[min_db, max_db]` to `[out_min, out_max]`.

- Used to convert a dB value to a y-pixel position for drawing spectrum lines, labels, or other graphics on the canvas.

`squeeze` converts a dB value to a vertical pixel position on the spectrum display, respecting the current dB range.
*/
Spectrum.prototype.squeeze = function(value, out_min, out_max) {
    if (value <= this.min_db)
        return out_min;
    else if (value >= this.max_db)
        return out_max;
    else
        return Math.round((value - this.min_db) / (this.max_db - this.min_db) * out_max);
}

/**
 * Converts an array of FFT bin dB values into color-mapped image data for a single row of the waterfall display.
 *
 * @function
 * @param {Array<number>} bins - Array of dB values for each FFT bin (spectrum data).
 *
 * @description
 * For each FFT bin value in the input array, this function:
 * - Scales the dB value to a normalized range based on the current waterfall min/max dB settings.
 * - Maps the scaled value to a color index in the current colormap.
 * - Sets the corresponding RGBA values in the `imagedata` buffer for the waterfall row.
 * Handles out-of-range and colormap errors gracefully by using the last color in the colormap.
 * The resulting `imagedata` can be rendered onto the waterfall canvas to visualize signal intensity.
 */
Spectrum.prototype.rowToImageData = function(bins) {
    // Defensive: ensure we have a colormap and a valid imagedata buffer
    const cmap = Array.isArray(this.colormap) && this.colormap.length > 0 ? this.colormap : [[0,0,0]];
    const cmapMax = cmap.length - 1;
    const denom = (this.wf_max_db - this.wf_min_db);

    // Ensure imagedata exists
    if (!this.imagedata || !this.imagedata.data) {
        console.log('Spectrum.rowToImageData: imagedata missing, skipping');
        return;
    }

    try {
        for (var i = 0; i < this.imagedata.data.length; i += 4) {
            // Compute corresponding bin index
            var binIndex = i / 4;
            // original value (may be undefined/out of range)
            var origBinVal = bins && binIndex < bins.length ? bins[binIndex] : undefined;
            var binVal = origBinVal;

            // Validate bin value: use wf_min_db for invalid entries so they map to darkest color
            if (typeof binVal !== 'number' || !Number.isFinite(binVal)) {
                // One-shot logging for debugging: warn the first time we see an invalid bin
                if (!this._firstInvalidBinLogged) {
                    try {
                        console.warn('rowToImageData: invalid bin value encountered', { binIndex: binIndex, value: origBinVal, binsLen: bins ? bins.length : 0, wf_min_db: this.wf_min_db, wf_max_db: this.wf_max_db });
                    } catch (e) {}
                    this._firstInvalidBinLogged = true;
                }
                binVal = this.wf_min_db;
            }

            // Safe scaling: avoid divide-by-zero
            var scaled = 0;
            if (denom !== 0) scaled = (binVal - this.wf_min_db) / denom;
            if (scaled > 1.0) scaled = 1.0;
            if (scaled < 0) scaled = 0;

            // Map scaled value to colormap index and clamp
            var cindex = Math.round(cmapMax * scaled);
            if (!Number.isFinite(cindex)) cindex = 0;
            if (cindex < 0) cindex = 0;
            if (cindex > cmapMax) cindex = cmapMax;

            var color = cmap[cindex] || cmap[cmapMax] || [0,0,0];
            // Ensure color has three components
            if (!Array.isArray(color) || color.length < 3) color = [0,0,0];

            this.imagedata.data[i + 0] = color[0];
            this.imagedata.data[i + 1] = color[1];
            this.imagedata.data[i + 2] = color[2];
            this.imagedata.data[i + 3] = 255;
        }
    } catch (err) {
        // Defensive logging: provide enough context to debug intermittent issues
        try {
            const dbg = (window && window.spectrumDebug) ? window.spectrumDebug : false;
            if (dbg) console.error('rowToImageData fatal error', { err: err, binsLen: bins && bins.length, imagedataLen: this.imagedata.data.length, wf_min_db: this.wf_min_db, wf_max_db: this.wf_max_db, colormapLen: cmap.length });
        } catch (e2) { /* swallow */ }
        // Fill remaining image with fallback color rather than throwing
        var fallback = cmap[cmapMax] || [0,0,0];
        for (var j = 0; j < this.imagedata.data.length; j += 4) {
            this.imagedata.data[j + 0] = fallback[0];
            this.imagedata.data[j + 1] = fallback[1];
            this.imagedata.data[j + 2] = fallback[2];
            this.imagedata.data[j + 3] = 255;
        }
    }
}

/**
 * Adds a new row of FFT bin data to the waterfall display and updates the main canvas.
 *
 * @function
 * @param {Array<number>} bins - Array of dB values for each FFT bin (spectrum data).
 *
 * @description
 * This function manages the scrolling waterfall display:
 * - Optionally skips rows for decimation, based on the global `window.skipWaterfallLines` setting.
 * - Shifts the existing waterfall image down by one row.
 * - Converts the new FFT bin data into color-mapped image data and draws it as the top row of the waterfall.
 * - Copies the updated waterfall image to the main spectrum canvas, scaling as needed.
 * - Resets the internal line decimation counter to avoid overflow.
 */
let lineDecimation = 0;
Spectrum.prototype.addWaterfallRow = function(bins) {
    // window.skipWaterfallLines should be 0 (no skip), 1 (skip 1), 2 (skip 2), or 3 (skip 3)
    // Only draw a new row if lineDecimation is 0
    let skip = (window.skipWaterfallLines > 0) && (lineDecimation++ % (window.skipWaterfallLines + 1) !== 0);
    if (!skip) {
        // If left-dragging, shift the existing waterfall horizontally instead of adding a new top row
        if (this._leftDragging) {
                try {
                // Live-insert incoming rows into the backup at an x-offset so the backup represents
                // the waterfall as if it were produced for the left-drag snapshot center. Then draw
                // the shifted backup into the visible waterfall so the user sees a live waterfall while
                // panning without committing tuning changes.
                const w = this.wf.width;
                const h = this.wf.height;

                // compute integer bin offset between server center for this incoming row and the left-drag snapshot
                let serverCenter = (typeof this._lastServerCenterHz === 'number') ? this._lastServerCenterHz : this.centerHz;
                let leftStart = (typeof this._leftStartCenterHz === 'number') ? this._leftStartCenterHz : this.centerHz;
                const hzPerWfBin = (this.spanHz && this.wf && this.wf.width) ? (this.spanHz / this.wf.width) : (this.spanHz / this.canvas.width);
                const centerDeltaHz = (serverCenter - leftStart);
                // fractional bin offset; bias rounding toward the direction of the shift to
                // reduce small off-by-one artifacts when the center drifts between frames.
                const rawBinShift = centerDeltaHz / hzPerWfBin;
                let binOffset;
                if (rawBinShift > 0) binOffset = Math.ceil(rawBinShift);
                else if (rawBinShift < 0) binOffset = Math.floor(rawBinShift);
                else binOffset = Math.round(rawBinShift);

                // convert bin offset to pixel offset in backup coordinates (1 bin == 1 pixel in wf canvas)
                let offsetPx = binOffset; // wf canvas width == bins

                // While left-dragging we intentionally do NOT append new rows to the backup.
                // This avoids painting any new (noisy) pixels during the preview. The backup
                // image remains frozen as a snapshot taken at drag start and is simply drawn
                // shifted into the visible waterfall canvas below.

                // Now draw the backup into the live waterfall canvas shifted by the user's current bin shift
                let shiftPx = (typeof this._wfShiftBins === 'number') ? this._wfShiftBins : Math.round(this._dragShiftPx || 0);
                // clamp shiftPx to [-w, w]
                if (shiftPx > w) shiftPx = w;
                if (shiftPx < -w) shiftPx = -w;

                if (shiftPx > 0) {
                    const s = Math.min(shiftPx, w);
                    this.ctx_wf.fillStyle = 'black';
                    this.ctx_wf.fillRect(0, 0, s, h);
                    this.ctx_wf.drawImage(this._wf_backup, 0, 0, w - s, h, s, 0, w - s, h);
                } else if (shiftPx < 0) {
                    const s = Math.min(Math.abs(shiftPx), w);
                    this.ctx_wf.fillStyle = 'black';
                    this.ctx_wf.fillRect(w - s, 0, s, h);
                    this.ctx_wf.drawImage(this._wf_backup, s, 0, w - s, h, 0, 0, w - s, h);
                } else {
                    this.ctx_wf.drawImage(this._wf_backup, 0, 0);
                }
            } catch (err) {
                // fallback to normal behavior if something fails
                console.warn('Waterfall drag shift failed, falling back to normal add row', err);
                this.ctx_wf.drawImage(this.ctx_wf.canvas,
                    0, 0, this.wf_size, this.wf_rows - 1,
                    0, 1, this.wf_size, this.wf_rows - 1);

                // Draw new line on waterfall canvas
                this.rowToImageData(bins);
                this.ctx_wf.putImageData(this.imagedata, 0, 0);
            }
        } else {
            // Normal behavior: shift down and add new top row
            this.ctx_wf.drawImage(this.ctx_wf.canvas,
                0, 0, this.wf_size, this.wf_rows - 1,
                0, 1, this.wf_size, this.wf_rows - 1);

            // Draw new line on waterfall canvas
            this.rowToImageData(bins);
            this.ctx_wf.putImageData(this.imagedata, 0, 0);
        }
    }

    this.paintWaterfall();
    if (lineDecimation > 1000000) lineDecimation = 0;
};

Spectrum.prototype.paintWaterfall = function() {
    const { width, height } = this.canvas;
    const waterfallHeight = height - this.spectrumHeight;
    const rows = Math.min(this.wf_rows, waterfallHeight);
    if (width < 1 || rows < 1 || this.wf_size < 1) return;
    this.ctx.imageSmoothingEnabled = false;
    this.ctx.drawImage(this.ctx_wf.canvas,
        0, 0, this.wf_size, rows,
        0, this.spectrumHeight, width, waterfallHeight);
};

/**
 * Draws the FFT (Fast Fourier Transform) trace on the spectrum display canvas.
 *
 * @function
 * @param {Array<number>} bins - Array of dB values for each FFT bin (spectrum data).
 * @param {string} color - The color to use for the FFT trace (CSS color string).
 *
 * @description
 * This function renders the spectrum trace as a polyline on the main canvas:
 * - Converts dB values to vertical pixel positions based on the current dB range and spectrum height.
 * - Draws the trace from left to right, connecting each FFT bin value.
 * - Fills the area under the trace to the bottom of the spectrum display.
 * - Sets the stroke style to the specified color for the trace.
 * The function is used to display the live spectrum, max hold, and min hold traces.
 */
Spectrum.prototype.drawFFT = function(bins,color) {
    var hz_per_pixel = this.spanHz/bins.length;
    var dbm_per_line=this.spectrumHeight/(this.max_db-this.min_db);
/*
    // band edges
    var x = (this.lowHz-this.start_freq)/hz_per_pixel;
    this.ctx.fillStyle = "#505050";
    this.ctx.fillRect(0, 0, x, this.spectrumHeight);
    x = (this.highHz-this.start_freq)/hz_per_pixel;
    this.ctx.fillRect(x, 0, this.ctx.canvas.width-x, this.spectrumHeight);
*/
    // Check if No Spectrum Fill is enabled
    var noSpectrumFill = document.getElementById("ckNoSpectrumFill") && document.getElementById("ckNoSpectrumFill").checked;
    
    this.ctx.beginPath();
    
    if (!noSpectrumFill) {
        // Original behavior - start at the bottom left for filling
        this.ctx.moveTo(-1, this.spectrumHeight + 1);
    }
    
    var max_s=0;
    for(var i=0; i<bins.length; i++) {
        var s = bins[i];
        // newell 12/1/2024, 10:16:13
        // With the spectrum bin amplitude ranging from -120 to 0 dB or so
        // this needs to flip to draw the spectrum correctly
        s = (s-this.min_db)*dbm_per_line;
        s = this.spectrumHeight-s;
        
        // For the first point
        if(i==0) {
            if (noSpectrumFill) {
                // If no fill, start directly at the first data point
                this.ctx.moveTo(-1, s);
            }
            this.ctx.lineTo(-1, s);
        }
        
        this.ctx.lineTo(i, s);
        
        if (i==bins.length-1) this.ctx.lineTo(this.wf_size+1, s);
        
        if(s>max_s) {
          max_s=s;
        }
    }
    
    // Only close the path to the bottom if we're filling
    if (!noSpectrumFill) {
        this.ctx.lineTo(this.wf_size+1, this.spectrumHeight+1);
    }
    
    this.ctx.strokeStyle = color;
    this.ctx.stroke();
}

/**
 * Draws the filter region on the spectrum display.
 *
 * @function
 * @param {Array<number>} bins - Array of dB values for each FFT bin (spectrum data).
 *
 * @description
 * This function highlights the frequency range between the filter's low and high cutoff values
 * by drawing a filled rectangle on the spectrum display. The filter region is calculated based
 * on the current center frequency, span, and filter settings, and is rendered as a shaded area
 * to visually indicate the active filter bandwidth.
 */
Spectrum.prototype.drawFilter = function(bins) {
    const hzPerPixel = this.spanHz / bins.length;
    const passband = this.passbandDisplay;
    const offset = (passband?.frequencyHz ?? this.frequency) - this.start_freq;
    const low = passband?.lowHz ?? this.filter_low;
    const high = passband?.highHz ?? this.filter_high;
    this.ctx.fillStyle = "#404040";
    this.ctx.fillRect((offset + low) / hzPerPixel, 0, (high - low) / hzPerPixel, this.spectrumHeight);
}

/**
 * Draws a vertical cursor line at the specified frequency on the spectrum display.
 *
 * @function
 * @param {number} f - The frequency (in Hz) at which to draw the cursor.
 * @param {Array<number>} bins - Array of dB values for each FFT bin (spectrum data).
 * @param {string} color - The color to use for the cursor line (CSS color string).
 * @param {number} [amp] - Optional. The amplitude (dB) at the cursor frequency. If provided, a horizontal tick mark is drawn at this amplitude.
 *
 * @description
 * This function draws a vertical line at the specified frequency to indicate the current tuning or cursor position.
 * If the amplitude (`amp`) is provided, it also draws a horizontal tick mark at the corresponding dB level.
 * The cursor is rendered using the specified color for clear visual distinction.
 */
Spectrum.prototype.drawCursor = function(f, bins, color, amp) {
    var hz_per_pixel = this.spanHz/bins.length;

    // draw vertical line
    var x = (f - this.start_freq) / hz_per_pixel;
    this.ctx.beginPath();
    this.ctx.moveTo(x,0);
    this.ctx.lineTo(x,this.spectrumHeight);

    if (typeof amp !== "undefined") {
        let dbm_per_line = this.spectrumHeight / (this.max_db - this.min_db);
        let s = this.spectrumHeight - ((amp - this.min_db) * dbm_per_line);
        this.ctx.moveTo(x-10,s);
        this.ctx.lineTo(x+10,s);
    }

    this.ctx.strokeStyle = color;
    this.ctx.stroke();
}

/**
 * Draws the spectrum display on the main canvas using the provided FFT bin data.
 *
 * @function
 * @param {Array<number>} bins - Array of dB values for each FFT bin (spectrum data).
 *
 * @description
 * This function renders the spectrum trace and overlays on the main canvas:
 * - Fills the background with black.
 * - Applies FFT averaging and max/min hold if enabled.
 * - Draws the filter region, main frequency cursor, and optional user cursor.
 * - Renders the live spectrum trace, max hold, and min hold traces as enabled.
 * - Applies a color gradient fill under the spectrum trace.
 * - Copies the axes from the offscreen axes canvas onto the main canvas.
 */
Spectrum.prototype.drawSpectrum = function(bins) {
    var width = this.ctx.canvas.width;
    var height = this.ctx.canvas.height;

    // Fill with black
    this.ctx.fillStyle = "black";
    this.ctx.fillRect(0, 0, width, height);

    // FFT averaging
    if (this.averaging > 0) {
        if (!this.binsAverage || this.binsAverage.length != bins.length) {
            this.binsAverage = Array.from(bins);
        } else {
            for (var i = 0; i < bins.length; i++) {
                this.binsAverage[i] += this.alpha * (bins[i] - this.binsAverage[i]);
            }
        }
        bins = this.binsAverage;
    }

    // Max hold
    if (this.maxHold) {
        if (!this.binsMax || this.binsMax.length != bins.length) {
            this.binsMax = Array.from(bins);
        } else {
            for (var i = 0; i < bins.length; i++) {
                if(!this.freezeMinMax) {                // Only update max if not frozen
                    if (bins[i] > this.binsMax[i]) {
                        this.binsMax[i] = bins[i];
                    } else {
                        // Decay
                        this.binsMax[i] = this.decay * this.binsMax[i];
                    }
                }
            }
        }
    }

    // Min hold
    if (this.maxHold) {
        if (!this.binsMin || (this.binsMin.length != bins.length) || (this.startMinHoldTimestamp > Date.now())){
            this.binsMin = Array.from(bins);
        } else {
            for (var i = 0; i < bins.length; i++) {
                if(!this.freezeMinMax) {                // Only update min if not frozen
                    if (bins[i] < this.binsMin[i]) {
                        this.binsMin[i] = bins[i];
                    } else {
                        // Decay
                        this.binsMin[i] = this.binsMin[i];
                    }
                }
            }
        }
    }

    // Do not draw anything if spectrum is not visible
    if (this.ctx_axes.canvas.height < 1) {
        console.log('Spectrum.drawSpectrum: axes canvas height < 1, skipping draw');
        return;
    }
    // Scale for FFT - guard against invalid wf_size (can happen during rapid zoom changes)
    this.ctx.save();
    var scaleX = 1;
    if (this.wf_size && Number.isFinite(this.wf_size) && this.wf_size > 0) {
        scaleX = width / this.wf_size;
    } else {
        console.warn('Spectrum.drawSpectrum: invalid this.wf_size, falling back to scale 1', this.wf_size);
    }
    this.ctx.scale(scaleX, 1);

    // draw filter band
    this.drawFilter(bins);

    // newell 12/1/2024, 16:08:06
    // Something weird here...why does the pointer stroke color affect the already drawn spectrum?
    // Optional debug logging — enable with `window.spectrumDebug = true` in console
    try {
        if (window && window.spectrumDebug) {
            console.debug('drawSpectrum enter', { binsLen: bins && bins.length, wf_size: this.wf_size, nbins: this.nbins, spanHz: this.spanHz, spectrumHeight: this.spectrumHeight });
        }
    } catch (e) {}

    // draw pointer
    this.drawCursor(this.frequency, bins, "#ff0000", bins[this.hz_to_bin(this.frequency)]);

    // console.log("drawCursor: frequency=",this.frequency," bin=",this.hz_to_bin(this.frequency)," amp=",bins[this.hz_to_bin(this.frequency)]);
    // draw cursor
    if (this.cursor_active)
        this.drawCursor(this.cursor_freq, bins, "#00ffff", bins[this.hz_to_bin(this.cursor_freq)]);

    if (true == document.getElementById("freeze_min_max").checked){
        this.freezeMinMax = true;
    } else {
        this.freezeMinMax = false;
    }
 
    // Draw maxhold
    if ((this.maxHold) && (true == document.getElementById("check_max").checked)) {
        this.ctx.fillStyle = "none";
        this.drawFFT(this.binsMax,"#ffff00");
    }



    // Draw maxhold
    if ((this.maxHold) && (true == document.getElementById("check_max").checked)) {
        this.ctx.fillStyle = "none";
        this.drawFFT(this.binsMax,"#ffff00");
    }

    if (true == document.getElementById("check_live").checked){
        // Draw FFT bins
        this.drawFFT(bins,"#ffffff");
        
        // Only fill if No Spectrum Fill is not checked
        var noSpectrumFill = document.getElementById("ckNoSpectrumFill") && document.getElementById("ckNoSpectrumFill").checked;
        if (!noSpectrumFill) {
            // Fill scaled path
            this.ctx.fillStyle = this.gradient;
            this.ctx.fill();
        }
    }

    // Draw minhold
    if ((this.maxHold) && (true == document.getElementById("check_min").checked)) {
        this.ctx.fillStyle = "none";
        this.drawFFT(this.binsMin,"#ff0000");
        //console.log("Min hold bin ", this.binsMin.length/2, "= ", this.binsMin[this.binsMin.length/2]);
    }

    // Restore scale
    this.ctx.restore();

    // Draw persistent backend frequency marker (if active)
    try {
        if (this.backendMarkerActive && typeof this.backendMarkerHz === 'number' && Number.isFinite(this.spanHz) && this.spanHz > 0) {
            var rel = (this.backendMarkerHz - this.start_freq) / this.spanHz;
            var mx = Math.round(rel * this.canvas.width);
            var markerLen = 20; // pixels
            if (mx >= 0 && mx <= this.canvas.width) {
                this.ctx.save();
                this.ctx.beginPath();
                this.ctx.strokeStyle = '#ff0000';
                this.ctx.lineWidth = 2;
                this.ctx.moveTo(mx + 0.5, 0);
                this.ctx.lineTo(mx + 0.5, markerLen);
                this.ctx.stroke();
                this.ctx.restore();
            }
        }
    } catch (e) { /* ignore marker draw errors */ }

    // --- Enunciator: show arrow if tuned frequency is outside current window ---
    try {
        var start_freq = this.centerHz - (this.spanHz / 2.0);
        var end_freq = this.centerHz + (this.spanHz / 2.0);

    // draw in unscaled canvas space, slightly lower so it doesn't overlap frequency labels
    var arrowSize = 12;
    var textY = 28; // moved down from 14
    this.ctx.fillStyle = "#ff0000";
    this.ctx.strokeStyle = "#ffffff";
    this.ctx.lineWidth = 1;
    this.ctx.font = "13px sans-serif";

        if (typeof this.frequency === 'number') {
            if (this.frequency < start_freq) {
                // tuned is left: left-pointing arrow at left edge
                var ax = 8;
                var ay = 20; // moved down from 6
                this.ctx.beginPath();
                this.ctx.moveTo(ax + arrowSize, ay);
                this.ctx.lineTo(ax, ay + arrowSize / 2);
                this.ctx.lineTo(ax + arrowSize, ay + arrowSize);
                this.ctx.closePath();
                this.ctx.fill();
                this.ctx.stroke();
                this.ctx.fillStyle = "#ff0000";
                this.ctx.textAlign = "left";
                this.ctx.fillText("Tuned ←", ax + arrowSize + 6, textY);
            } else if (this.frequency > end_freq) {
                // tuned is right: right-pointing arrow at right edge
                var ax = this.canvas.width - 8 - arrowSize;
                var ay = 20; // moved down from 6
                this.ctx.beginPath();
                this.ctx.moveTo(ax, ay);
                this.ctx.lineTo(ax + arrowSize, ay + arrowSize / 2);
                this.ctx.lineTo(ax, ay + arrowSize);
                this.ctx.closePath();
                this.ctx.fill();
                this.ctx.stroke();
                this.ctx.fillStyle = "#ff0000";
                this.ctx.textAlign = "right";
                this.ctx.fillText("Tuned →", ax - 6, textY);
                this.ctx.textAlign = "left";
            }
        }
    } catch (e) {
        // don't let debugging UI break drawing
        console.debug("enunciator draw error", e);
    }

    // Copy axes from offscreen canvas — guard against occasional canvas draw errors
    try {
        this.ctx.drawImage(this.ctx_axes.canvas, 0, 0);
    } catch (err) {
        try { console.log('drawSpectrum: ctx.drawImage failed', err); } catch (e) {}
    }
    window.ka9qNotches?.drawMarkers(this);
}

/**
 * Updates and redraws the axes for the spectrum display.
 *
 * @function
 *
 * @description
 * Clears and redraws the axes canvas, including:
 * - Horizontal dB grid lines and labels, spaced according to the current dB range and graticule increment.
 * - Vertical frequency grid lines and labels, spaced according to the current frequency span and bin width.
 * - Frequency labels are placed at the top; dB labels are placed along the left, avoiding overlap with frequency labels.
 * This function ensures the axes reflect the current frequency span, dB range, and canvas size.
 */
Spectrum.prototype.updateAxes = function() {
    var width = this.ctx_axes.canvas.width;
    var height = this.ctx_axes.canvas.height;

    // Clear axes canvas
    this.ctx_axes.clearRect(0, 0, width, height);

    this.start_freq = this.centerHz - (this.spanHz / 2);
    var hz_per_pixel = this.spanHz / width;

    // Band edges labels are provided by Spectrum.prototype.getHamBandEdges()
    // which returns an array of objects: { hz: <number>, label: <string> }

    // Draw axes
    this.ctx_axes.font = "12px sans-serif";
    this.ctx_axes.fillStyle = "white";
    this.ctx_axes.textBaseline = "middle";

    this.ctx_axes.textAlign = "left";
    var step = this.graticuleIncrement;
    var firstLine = Math.ceil(this.min_db / step) * step;

    // --- Calculate frequency label area at the top ---
    // Assume frequency text is drawn at y = 2, height ~ font size (12px)
    const freqLabelY = 2;
    const freqLabelHeight = 12; // px, adjust if your font size changes
    const freqLabelBottom = freqLabelY + freqLabelHeight;

    for (var i = firstLine; i <= this.max_db; i += step) {
        var sqz = this.squeeze(i, 0, height);
        var y = height - sqz;

        // Only draw dB label if it won't overlap the frequency label area at the top
        if (y > freqLabelBottom + 2) { // +2px margin
            this.ctx_axes.fillText(i, 5, y);
        }
        // Always draw the horizontal line
        this.ctx_axes.beginPath();
        this.ctx_axes.moveTo(20, y);
        this.ctx_axes.lineTo(width, y);
        this.ctx_axes.strokeStyle = "rgba(200, 200, 200, 0.30)";
        this.ctx_axes.stroke();
    }

    //this.ctx_axes.textBaseline = "bottom";
    this.ctx_axes.textBaseline = "top";

    let inc;
    // Key tick spacing off equivalent 1620-bin resolution (spanHz / 1620) so
    // frequency grid spacing stays identical when bin decimation (810 / 405 bins) is active.
    const refBinHz = Math.round(this.spanHz / 1620);
    switch(refBinHz) {
        case 40:
          inc=5000;
          break;
        case 80:
          inc=10000;
          break;
        case 200:
          inc=25000;
          break;
        case 400:
          inc=50000;
          break;
        case 800:
          inc=100000;
          break;
        case 1000:
          inc=100000;
          break;
        case 2000:
          inc=250000;
          break;
        case 4000:
          inc=500000;
          break;
        case 8000:
          inc=1000000;
          break;
        case 16000:
          inc=2000000;
          break;
        case 20000:
          inc=2000000;
          break;
        default:
          inc = (this.spanHz / 1620) * 100;
          break;
    }
    // Ensure inc is finite (not NaN or Infinity); fallback to large default if not
    if (!isFinite(inc)) inc = 2000000;

    //console.log("inc=",inc,"spanHz=",this.spanHz,"nbins=",this.nbins,"this.spanHz/this.nbins=",this.spanHz/this.nbins);
    var precision = 3;
    if((this.highHz - this.lowHz) < 10000)  // 10kHz
        precision = 4;
    else
        precision = 3;

    // The variable inc determines the frequency spacing between vertical grid lines and frequency labels on the spectrum display
    var freq=this.start_freq-(this.start_freq%inc); // aligns the first frequency grid line to the nearest lower multiple of inc.
    var text;
    var regularGridDrawn = false;
    while(freq<=this.highHz) {
        this.ctx_axes.textAlign = "center";
        var x = (freq-this.start_freq)/hz_per_pixel;
        text = freq / 1e6;
        //this.ctx_axes.fillText(text.toFixed(3), x, height);
        this.ctx_axes.fillText(text.toFixed(precision), x, 2);
        this.ctx_axes.beginPath();
        this.ctx_axes.moveTo(x, 0);
        this.ctx_axes.lineTo(x, height);
        this.ctx_axes.strokeStyle = "rgba(200, 200, 200, 0.30)";
        this.ctx_axes.stroke();
        regularGridDrawn = true;
        freq=freq+inc;
    }

    // Draw ham band edge markers in bright green if enabled.
    if (this.showBandEdges) {
        try {
            var bands = this.getHamBands();
            var anyEdgeDrawn = false;
            // First draw vertical lines for all band edges that are in view
            for (var bi = 0; bi < bands.length; bi++) {
                var b = bands[bi];
                if (b.highHz < this.start_freq || b.lowHz > this.highHz) continue;
                // left edge
                var lx = (b.lowHz - this.start_freq) / hz_per_pixel;
                var rx = (b.highHz - this.start_freq) / hz_per_pixel;
                this.ctx_axes.beginPath();
                this.ctx_axes.moveTo(lx, 0);
                this.ctx_axes.lineTo(lx, height);
                this.ctx_axes.moveTo(rx, 0);
                this.ctx_axes.lineTo(rx, height);
                this.ctx_axes.strokeStyle = "rgba(0, 255, 0, 1.0)"; // bright green
                this.ctx_axes.lineWidth = 1.2;
                this.ctx_axes.stroke();
                anyEdgeDrawn = true;

                // Draw arrows at the top 15% of the spectrum height
                const arrowY = Math.round(height * 0.15);
                const arrowSize = 6;

                // Only draw arrows if the points are not too close together
                // Require at least 3 arrow widths of blank space between them
                if (Math.abs(rx - lx) > (arrowSize * 3) + 2) {
                    // Low edge: right-pointing arrow
                    this.ctx_axes.beginPath();
                    this.ctx_axes.moveTo(lx, arrowY - arrowSize / 2);
                    this.ctx_axes.lineTo(lx + arrowSize, arrowY);
                    this.ctx_axes.lineTo(lx, arrowY + arrowSize / 2);
                    this.ctx_axes.closePath();
                    this.ctx_axes.fillStyle = "#00FF00";
                    this.ctx_axes.fill();

                    // High edge: left-pointing arrow
                    this.ctx_axes.beginPath();
                    this.ctx_axes.moveTo(rx, arrowY - arrowSize / 2);
                    this.ctx_axes.lineTo(rx - arrowSize, arrowY);
                    this.ctx_axes.lineTo(rx, arrowY + arrowSize / 2);
                    this.ctx_axes.closePath();
                    this.ctx_axes.fillStyle = "#00FF00";
                    this.ctx_axes.fill();
                }
            }
            // Now draw one label per band (centered) for bands overlapping view
            for (var bi2 = 0; bi2 < bands.length; bi2++) {
                var bb = bands[bi2];
                if (bb.highHz < this.start_freq || bb.lowHz > this.highHz) continue;
                var centerHz = Math.max(bb.lowHz, this.start_freq) + (Math.min(bb.highHz, this.highHz) - Math.max(bb.lowHz, this.start_freq)) / 2;
                var cx = (centerHz - this.start_freq) / hz_per_pixel;
                var lx = (bb.lowHz - this.start_freq) / hz_per_pixel;
                var rx = (bb.highHz - this.start_freq) / hz_per_pixel;
                var bandLabelY = (typeof freqLabelBottom === 'number') ? (freqLabelBottom + 4) : 16;

                // Only draw label if there is enough space between edges
                var minLabelWidth = 40; // Minimum pixel width to show label (adjust as needed)
                var labelWidth = this.ctx_axes.measureText(bb.label).width;
                var availableWidth = rx - lx;
                if (availableWidth > Math.max(minLabelWidth, labelWidth + 8)) {
                    this.ctx_axes.fillStyle = "#00FF00";
                    this.ctx_axes.textAlign = "center";
                    this.ctx_axes.fillText(bb.label, cx, bandLabelY);
                }
            }
//          // Reset strokeStyle/lineWidth to defaults
            this.ctx_axes.strokeStyle = "rgba(200, 200, 200, 0.30)";
            this.ctx_axes.lineWidth = 1;
        } catch (e) {
            console.warn('Failed to draw ham band edges', e);
        }
    }

}



/**
 * Adds new FFT bin data to the spectrum display and updates the visualization.
 *
 * @function
 * @param {Array<number>} data - Array of dB values for each FFT bin (spectrum data).
 *
 * @description
 * This function is called whenever new spectrum data is available. It:
 * - Checks if the spectrum display is paused; if so, does nothing.
 * - Stores a copy of the latest bin data and updates the number of bins.
 * - If autoscaling is enabled, may wait a few cycles for the spectrum to settle before applying autoscale.
 * - Calls `drawSpectrumWaterfall()` to update the spectrum and waterfall displays, optionally triggering autoscale.
 */
Spectrum.prototype.addData = function(data) {
    if (!this.isStreamingPaused()) {
        if ((data.length) != this.wf_size) {
            // Preserve existing waterfall history when switching bin counts (1620 <-> 810 <-> 405)
            let prevCanvas = null;
            if (this.wf_size > 0 && this.wf && this.wf.width > 0 && this.wf.height > 0) {
                prevCanvas = document.createElement('canvas');
                prevCanvas.width = this.wf.width;
                prevCanvas.height = this.wf.height;
                prevCanvas.getContext('2d').drawImage(this.wf, 0, 0);
            }
            this.wf_size = (data.length);
            this.ctx_wf.canvas.width = (data.length);
            this.ctx_wf.fillStyle = "black";
            this.ctx_wf.fillRect(0, 0, this.wf.width, this.wf.height);
            if (prevCanvas) {
                this.ctx_wf.drawImage(prevCanvas, 0, 0, prevCanvas.width, prevCanvas.height,
                                      0, 0, this.wf.width, this.wf.height);
            }
            this.imagedata = this.ctx_wf.createImageData((data.length), 1);
        }
        this.bin_copy=data;
        this.nbins=data.length;

        // Handle averaging autoscale mode from radio.js (autoscaleMode === "auto")
        if (typeof window.autoscaleMode !== 'undefined' && window.autoscaleMode === "auto") {
            if (!this.autoscaleAveragingActive) {
                this.initializeAutoscaleAveraging();
            }
             
            // Collect baseline measurement for averaging
            if (this.measureMinMax(data)) {
                this.autoscaleAverageBuffer.push({
                    minimum: this.minimum,
                    maximum: this.maximum,
                    timestamp: Date.now()
                });
                 
                // Check if 5-second window has elapsed
                const elapsedTime = Date.now() - this.autoscaleAverageStartTime;
                if (elapsedTime >= this.autoscaleAveragingPeriod) {
                    this.applyAveragedAutoscale();
                }
            }
             
            // Always draw, but don't autoscale (we handle it via averaging)
            this.drawSpectrumWaterfall(data, false);
            return;
        }

        // attempt to autoscale based on the min/max of the current spectrum
        // should pick reasonable scale in 5 dB increments
        const maxAutoscaleWait = 5; // Do autoscale for maxAutoscaleWait iterations of data before settling on one value for min max

        // this.autoscale = true; this.autoscaleWait = 100; // for testing, run it all the time with N0 as the min

        if (this.autoscale) {
            //if((this.autoscaleWait < maxAutoscaleWait) && !zoomControlActive) {  // Wait a maxAutoscaleWait cycles before you do the autoscale to allow spectrum to settle (agc?)
            //console.log("addData - this.autoscaleWait= ",this.autoscaleWait.toString());
            if(this.autoscaleWait < maxAutoscaleWait) {
                //console.log("autoscaleWait ", this.autoscaleWait.toString()," this.minimum= ", (typeof this.minimum === "number" ? this.minimum.toFixed(1) : this.minimum),  " this.maximum= ", (typeof this.maximum === "number" ? this.maximum.toFixed(1) : this.maximum));
                this.autoscaleWait++;
                this.drawSpectrumWaterfall(data,false);  //wdr, don't get new min max spectrum may not have stabilized, just draw the spectrum and waterfall
                return;
            }
            //else
            //    console.log("autoscaleWait ",this.autoscaleWait.toString()," zoomControlActive=",zoomControlActive);
            if(this.autoscaleWait >= maxAutoscaleWait)  // Clear the flags for waiting and autoscaling
            {
                this.autoscaleWait = 0; // Reset the flags and counters, we're going to autoscale now!
                this.autoscale = false;
                //console.log("addData: autoscaleWait >= maxAutoscaleWait, now drawSpectrumWaterfall true");
                this.drawSpectrumWaterfall(data,true); // now get new min max, we've waited through 5 spectrum updates
            }
        }
        else {
            //console.log("addData: this.autoscale=false, just drawSpectrumWaterfall");
            this.drawSpectrumWaterfall(data,false);  // Draw the spectrum and waterfall, don't get new min max
        }
    }
}

/**
 * Renders the spectrum and waterfall displays using the provided FFT bin data.
 *
 * @function
 * @param {Array<number>} data - Array of dB values for each FFT bin (spectrum data).
 * @param {boolean} getNewMinMax - If true, measure and update the min/max dB values for autoscaling.
 *
 * @description
 * This function draws both the spectrum and waterfall displays:
 * - If `getNewMinMax` is true, it measures the minimum and maximum dB values in the data and updates the display range for autoscaling.
 * - Calls `drawSpectrum` to render the spectrum trace.
 * - Calls `addWaterfallRow` to add a new row to the waterfall display.
 * - Calls `resize` to ensure the display is properly sized.
 * The function applies optional biases to the spectrum and waterfall ranges for optimal visual presentation.
 */
Spectrum.prototype.drawSpectrumWaterfall = function(data, getNewMinMax, force, repaintOnly)
{
    // If a suppression window is active (user-initiated change), skip
    // remote-driven draws unless `force` is true.
    try {
        if (!force && this._suppressRemoteDrawUntil && Date.now() < this._suppressRemoteDrawUntil) return;
    } catch (e) {}
        const useN0 = false;
        const rangeBias = -5;       // Bias the spectrum and waterfall range by this amount 
        if(getNewMinMax){
            if(useN0) { // N0 took too long to settle...
                this.minimum = Math.round(noise_density_audio) + 17;
                this.maximum = this.wholeSpectrumMax = Math.round(Math.max(...this.bin_copy));
                this.setRange(this.minimum,this.maximum + 5, true,12);  // Bias max up so peak isn't touching top of graph,  // Just set the range to what it was???
            }
            else{ 
                if(this.measureMinMax(data) == true) {
                    //console.log("drawSpectrumWaterfall: this.minimum=", this.minimum.toFixed(1), " this.maximum=", this.maximum.toFixed(1),"getNewMinMax=", getNewMinMax);
                    this.setRange(Math.round(this.minimum) + rangeBias, this.maximum, true, this.waterfallBias); // Bias max up so peak isn't touching top of graph, bias the wf floor also to darken wf
                }
            }
        }
        this.resize();
        this.drawSpectrum(data);
        if (repaintOnly) this.paintWaterfall();
        else this.addWaterfallRow(data);
}

/**
 * Analyze a region of the spectrum data to determine the minimum (noise floor) and maximum (peak) dB values.
 * 
 * - The function examines a window of bins centered around the current tuned frequency.
 * - For each bin in this window, it computes a smoothed minimum using either the mean or median of neighboring bins.
 * - The maximum is taken as the highest value found in the window, but can be overridden by the global spectrum maximum.
 * - The results are used to set the display range for the spectrum and waterfall.
 * 
 * This helps autoscale the display so that the noise floor and peaks are always visible and well-framed.
 *
 * @param {Array<number>} data - Array of dB values for each FFT bin.
 */
Spectrum.prototype.measureMinMax = function(data) {
            var range_scale_increment = 5.0;    // range scaling increment in dB
            var currentFreqBin = this.hz_to_bin(this.frequency);
            // Ensure currentFreqBin is valid for the current zoom/bin selection
            if (!Number.isFinite(currentFreqBin) || typeof this.nbins !== 'number' || this.nbins <= 0 ||
                currentFreqBin < 0 || currentFreqBin >= this.nbins) {
                //console.log('measureMinMax: currentFreqBin out of range - return early', {
                //    currentFreqBin: currentFreqBin,
                //    nbins: this.nbins,
                //    frequency: this.frequency
                //});
                return false;
            }
            var binsToBracket = Math.max(100, this.nbins);
            var edgeMargin = Math.max(10, Math.min(20, Math.floor(this.nbins / 20)));
            var lowBin = Math.max(edgeMargin, currentFreqBin - binsToBracket);
            var highBin = Math.min(this.nbins - edgeMargin, currentFreqBin + binsToBracket);
            //console.log("currentFreqBin=",currentFreqBin," binsToBracket=", binsToBracket," lowBin=", lowBin, " highBin=", highBin);

            var computeMean = true; // true = mean, false = median
            var data_min = 0;   // Initialize the min and max to the first bin in the range to avoid a divide by zero
            var data_max = 0;
            var data_peak = 0;
            var data_stat_low = 0;

            // Find the baseline min value in the range of bins we're looking at
            this.std_dev = 0;
            for (var i = lowBin; i < highBin; i++) {
                let values = [
                    data[i - 10], data[i - 9], data[i - 8], data[i - 7], data[i - 6],
                    data[i - 5], data[i - 4], data[i - 3], data[i - 2], data[i - 1],
                    data[i], data[i + 1], data[i + 2], data[i + 3], data[i + 5], data[i + 6], data[i + 7], data[i + 8], data[i + 9], data[i + 10]];
                if(computeMean)
                    data_stat_low = values.reduce((a, b) => a + b, 0) / values.length;   // Average +/- N bins for the mean, output on data_stat_low
                else {
                    let sorted = values.slice().sort((a, b) => a - b);  // Compute the median instead of the average
                    let mid = Math.floor(sorted.length / 2);
                    let median;
                     if (sorted.length % 2 === 0) {
                        median = (sorted[mid - 1] + sorted[mid]) / 2;
                    } else {
                        median = sorted[mid];
                    }
                    data_stat_low = median;
                } 
                  
                data_peak = data[i];            // keep the peaks
                if (i == lowBin) {
                    data_max = data_peak;       // First bin in the range gets the max value
                    data_min = 0;               // initialize the min to zero, which is actually very high!
                } else {
                    data_min = Math.min(data_min, data_stat_low);   // Update the minimum value from the smoothed min if lower this time
                    data_max = Math.max(data_max, data_peak);       // Find the maximum value in the range around the bins
                }
            }

            // We now have the smoothed min and max in the range of bins we're looking at across the spectrum (400 bins)

            // Find the max along the WHOLE spectrum, outside the min_bin to max_bin range of data
            this.wholeSpectrumMax = Math.max(...this.bin_copy);      // We need to only do this once
            
            //console.log("data_min=", data_min.toFixed(1), " data_max=", data_max.toFixed(1),"wholeSpectrumMax=", wholeSpectrumMax.toFixed(1));

            // If the whole spectrum is good, then use the wholeSpectrumMax if it's greater than the data_max over the 400 bin range around the tuned frequency
            if (!isNaN(this.wholeSpectrumMax))
            {
                if(this.wholeSpectrumMax > data_max)
                {
                    //console.log("this.wholeSpectrumMax is bigger, use it");
                    data_max = this.wholeSpectrumMax;    
                }
            }

            // Now we have a data_max for the whole spectrum, and a data_min that's the smoothed min over 20 bins around the tuned frequency

            // Update the min / max
            this.minimum = data_min;    // Pick the data_min, which is 20-bin smoothed min over N bin span, don't bias it here, bias in drawSpectrumWaterfall
            this.maximum = range_scale_increment * Math.ceil(data_max / range_scale_increment) + range_scale_increment; // was using the peak inside the bin high low range, now use all visible spectral data
            // this.maximum = -80;  // just for by eye testing, need to remove this wdr
            const minimum_spectral_gain = -80;
            if(this.maximum < minimum_spectral_gain)  // Don't range too far into the weeds.
                this.maximum = minimum_spectral_gain;
            //console.log("data_min =",data_min.toFixed(1),"data_stat_low = ",data_stat_low.toFixed(1)," minimum=", this.minimum.toFixed(1), " maximum=", this.maximum," sdev=", this.std_dev.toFixed(2));
            return true;
}

const defaultPhoneSpectrumPercent = 65;

Spectrum.prototype.getPhoneWaterfallHeight = function(height) {
    const phoneWaterfall = parseFloat(this.canvas.parentElement.style.getPropertyValue('--phone-waterfall-height'));
    return phoneWaterfall > 0 && phoneWaterfall < height ? phoneWaterfall : 0;
};

Spectrum.prototype.getSpectrumHeight = function(height) {
    const phoneWaterfall = this.getPhoneWaterfallHeight(height);
    let pixels = height * this.spectrumPercent / 100;
    if (phoneWaterfall) {
        const defaultHeight = height - phoneWaterfall;
        // Keep the default phone view at its existing split and allow both endpoints.
        pixels = this.spectrumPercent <= defaultPhoneSpectrumPercent
            ? defaultHeight * this.spectrumPercent / defaultPhoneSpectrumPercent
            : defaultHeight + phoneWaterfall * (this.spectrumPercent - defaultPhoneSpectrumPercent) / (100 - defaultPhoneSpectrumPercent);
    }
    return Math.max(0, Math.min(height, Math.round(pixels)));
};

Spectrum.prototype.getSpectrumPercentForHeight = function(height, spectrumHeight) {
    const phoneWaterfall = this.getPhoneWaterfallHeight(height);
    if (!phoneWaterfall) return spectrumHeight * 100 / height;
    const defaultHeight = height - phoneWaterfall;
    return spectrumHeight <= defaultHeight
        ? spectrumHeight * defaultPhoneSpectrumPercent / defaultHeight
        : defaultPhoneSpectrumPercent + (spectrumHeight - defaultHeight) * (100 - defaultPhoneSpectrumPercent) / phoneWaterfall;
};

Spectrum.prototype.updateSpectrumRatio = function() {
    this.spectrumHeight = this.getSpectrumHeight(this.canvas.height);
    this.canvas.dispatchEvent(new CustomEvent('spectrumlayoutchange', {
        detail: { spectrumHeight: this.spectrumHeight, graphHeight: this.canvas.height }
    }));

    this.gradient = this.ctx.createLinearGradient(0, 0, 0, this.spectrumHeight);
    for (var i = 0; i < this.colormap.length; i++) {
        var c = this.colormap[this.colormap.length - 1 - i];
        this.gradient.addColorStop(i / this.colormap.length,
            "rgba(" + c[0] + "," + c[1] + "," + c[2] + ", 1.0)");
    }
    this.saveSettings();
}

Spectrum.prototype.resize = function() {
    var width = this.canvas.clientWidth;
    var height = this.canvas.clientHeight;
    if (width < 1 || height < 1) return;

    if (this.canvas.width != width ||
        this.canvas.height != height || this.spectrumHeight !== this.getSpectrumHeight(height)) {
        this.canvas.width = width;
        this.canvas.height = height;
        this.updateSpectrumRatio();
    }

    if (this.axes.width != width ||
        this.axes.height != this.spectrumHeight) {
        this.axes.width = width;
        this.axes.height = this.spectrumHeight;
        this.updateAxes();
    }
    // Keep backup waterfall canvas in sync if present
    try {
        if (this._wf_backup) {
            if (this._wf_backup.width != this.wf.width || this._wf_backup.height != this.wf.height) {
                this._wf_backup.width = this.wf.width;
                this._wf_backup.height = this.wf.height;
                if (this._ctx_wf_backup) this._ctx_wf_backup = this._wf_backup.getContext('2d');
            }
        }
    } catch (e) { }
    this.saveSettings();
}

Spectrum.prototype.setSpectrumPercent = function(percent) {
    if (percent >= 0 && percent <= 100) {
        this.spectrumPercent = percent;
        this.updateSpectrumRatio();
    }
    this.resize();
    if (this.bin_copy?.length) this.drawSpectrumWaterfall(this.bin_copy, false, true, true);
    this.saveSettings();
}

Spectrum.prototype.incrementSpectrumPercent = function() {
    if (this.spectrumPercent + this.spectrumPercentStep <= 100) {
        this.setSpectrumPercent(this.spectrumPercent + this.spectrumPercentStep);
    }
    this.saveSettings();
}

Spectrum.prototype.decrementSpectrumPercent = function() {
    if (this.spectrumPercent - this.spectrumPercentStep >= 0) {
        this.setSpectrumPercent(this.spectrumPercent - this.spectrumPercentStep);
    }
    this.saveSettings();
}

Spectrum.prototype.setColormap = function(value) {
    this.colorindex = value;
    if (this.colorindex >= colormaps.length)
        this.colorindex = 0;
    this.colormap = colormaps[this.colorindex];
    this.updateSpectrumRatio();
    //console.info("New colormap index=", this.colorindex, ", map has ", this.colormap.length, " entries");
    this.saveSettings();
}

Spectrum.prototype.toggleColor = function() {
    this.colorindex++;
    if (this.colorindex >= colormaps.length)
        this.colorindex = 0;
    this.colormap = colormaps[this.colorindex];
    this.updateSpectrumRatio();
    document.getElementById("colormap").value = this.colorindex;
    this.saveSettings();
}

/**
 * Sets the dB range for the spectrum and waterfall displays, updates UI controls, and redraws axes.
 *
 * @function
 * @param {number} min_db - The minimum dB value for the spectrum display (baseline).
 * @param {number} max_db - The maximum dB value for the spectrum display (top).
 * @param {boolean} adjust_waterfall - If true, also adjust the waterfall dB range.
 * @param {number} wf_min_adjust - Amount to bias the waterfall minimum dB (darken or lighten the waterfall).
 *
 * @description
 * Updates the minimum and maximum dB values for the spectrum display and, optionally, the waterfall display.
 * Also updates the corresponding input fields in the UI, sets the graticule (grid line) spacing,
 * and redraws the axes. If `adjust_waterfall` is true, the waterfall's dB range is set based on
 * the spectrum range plus the provided adjustment. Finally, saves the new settings to the radio pointer if available.
 */
Spectrum.prototype.setRange = function(min_db, max_db, adjust_waterfall,wf_min_adjust) {
    //console.log("spectum.setRange min_db: ",min_db," max_db",max_db);
    this.min_db = min_db;
    this.max_db = max_db;
    document.getElementById("spectrum_min").value = Number(min_db).toFixed(1);
    document.getElementById("spectrum_max").value = Number(max_db).toFixed(1);
    if(this.max_db > (this.min_db) + 50) // set the number of graticule lines based on the range
        this.graticuleIncrement = 10;
    else
        this.graticuleIncrement = 5;
    // console.log("spectrum.setRange min_db: ",this.min_db," max_db: ",this.max_db," wf min adjust: ",wf_min_adjust," graticuleIncrement: ",this.graticuleIncrement);   
    if (adjust_waterfall) {
        this.wf_min_db = min_db + wf_min_adjust;    // min_db + some bias to darken the waterfall 
        this.wf_max_db = max_db;
    // Update the waterfall min/max display text boxes
    var wfMinText = document.getElementById("waterfall_min");
    var wfMaxText = document.getElementById("waterfall_max");
    if (wfMinText) wfMinText.value = Number(this.wf_min_db).toFixed(1);
    if (wfMaxText) wfMaxText.value = Number(this.wf_max_db).toFixed(1);

    // Also update the corresponding range input controls so the sliders reflect the new values
    var wfMinRange = document.getElementById("waterfall_min_range");
    var wfMaxRange = document.getElementById("waterfall_max_range");
    if (wfMinRange) wfMinRange.value = this.wf_min_db;
    if (wfMaxRange) wfMaxRange.value = this.wf_max_db;

    //console.log("adjust_waterfall true, min_adjust = ",wf_min_adjust," min to: ",this.wf_min_db,"Max to: ",this.wf_max_db);
    }
    this.updateAxes();
    this.saveSettings();
}


Spectrum.prototype.baselineUp = function() {
    this.min_db -=5;
    this.updateAxes();
    document.getElementById("spectrum_min").value = Number(this.min_db).toFixed(1);
    //this.setRange(this.min_db - 5, this.max_db - 5, false,0);
    this.saveSettings();
}

Spectrum.prototype.baselineDown = function() {
    this.min_db +=5;
    this.updateAxes();
    document.getElementById("spectrum_min").value = Number(this.min_db).toFixed(1);
    //this.setRange(this.min_db + 5, this.max_db + 5, false,0);
    this.saveSettings();
}

Spectrum.prototype.rangeIncrease = function() {
    this.setRange(this.min_db, this.max_db + 5, false,0);  // was true wdr
    this.saveSettings();
}

Spectrum.prototype.rangeDecrease = function() {
    if (this.max_db - this.min_db > 10)
        this.setRange(this.min_db, this.max_db - 5, false,0); // was true wdr
    this.saveSettings();
}

Spectrum.prototype.setCenterHz = function(hz) {
    // Ensure span/center do not exceed hardware limits when input_samprate is known
    if (typeof this.input_samprate === 'number' && !isNaN(this.input_samprate)) {
        const nyquist = this.input_samprate / 2;
        let halfSpan = Math.max(0, this.spanHz / 2);
        // If requested span is larger than the available sample bandwidth, clamp span
        if (halfSpan > nyquist) {
            halfSpan = nyquist;
            this.spanHz = 2 * nyquist;
        }
        const minCenter = halfSpan;
        const maxCenter = nyquist - halfSpan;
        if (minCenter > maxCenter) {
            // Degenerate case: force center to mid-Nyquist
            hz = nyquist / 2;
        } else {
            if (hz < minCenter) hz = minCenter;
            if (hz > maxCenter) hz = maxCenter;
        }
    }
    //console.log("spectrum.setCenterHz: ", hz);
    this.centerHz = hz;
    this.updateAxes();
    this.saveSettings();
}

Spectrum.prototype.setSpanHz = function(hz) {
    // Remember previous span and visibility of tuned frequency so we can detect
    // zoom-in events that push the tuned frequency off-screen.
    const prevSpan = (typeof this.spanHz === 'number') ? this.spanHz : 0;
    const prevStart = this.centerHz - (prevSpan / 2);
    const prevEnd = this.centerHz + (prevSpan / 2);
    const wasVisible = (typeof this.frequency === 'number') && (this.frequency >= prevStart && this.frequency <= prevEnd);

    // Clamp span to available sample rate if known, and adjust center if needed
    if (typeof this.input_samprate === 'number' && !isNaN(this.input_samprate)) {
        const maxSpan = this.input_samprate; // cannot exceed sample rate
        if (hz > maxSpan) hz = maxSpan;
        if (hz < 0) hz = 0;
    }
    this.spanHz = hz;
    // After changing span, ensure current center still yields min/max within limits
    if (typeof this.input_samprate === 'number' && !isNaN(this.input_samprate)) {
        const nyquist = this.input_samprate / 2;
        let halfSpan = Math.max(0, this.spanHz / 2);
        if (halfSpan > nyquist) {
            halfSpan = nyquist;
            this.spanHz = 2 * nyquist;
        }
        const minCenter = halfSpan;
        const maxCenter = nyquist - halfSpan;
        if (this.centerHz < minCenter) this.centerHz = minCenter;
        if (this.centerHz > maxCenter) this.centerHz = maxCenter;
    }
    // If this was a zoom-in (span shrank) and the tuned frequency was visible
    // before but is now outside the new window, request the backend to center
    // the zoom on the tuned frequency so it comes back into view.
    try {
        const zoomIn = (prevSpan > 0) && (this.spanHz < prevSpan);
        if (zoomIn && wasVisible && typeof this.frequency === 'number') {
            const newStart = this.centerHz - (this.spanHz / 2);
            const newEnd = this.centerHz + (this.spanHz / 2);
            if (this.frequency < newStart || this.frequency > newEnd) {
                // Optionally, we could update the center locally for immediate UI feedback:
                // this.setCenterHz(this.frequency);
                if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
                    const zoomCenterMsg = "Z:c:" + (this.frequency / 1000.0).toFixed(3);
                    // Use a safe default if `centerSendInterval` isn't defined
                    const csInterval = (typeof centerSendInterval === 'number') ? centerSendInterval : 50;
                    if (typeof sendControl === 'function') sendControl('zoom_center', zoomCenterMsg, csInterval);
                    else ws.send(zoomCenterMsg);
                    //console.log("Zoomed center on frequency: " + this.frequency);
                }
            }
        }
    } catch (e) {
        console.warn('setSpanHz: zoom-center detection failed', e);
    }

    this.updateAxes();
    this.saveSettings();
}

Spectrum.prototype.setLowHz = function(hz) {
    this.lowHz = hz;
    this.updateAxes();
    this.saveSettings();
}

Spectrum.prototype.setHighHz = function(hz) {
    this.highHz = hz;
    this.updateAxes();
    this.saveSettings();
}

Spectrum.prototype.setAveraging = function(num) {
    if (num >= 0) {
        this.averaging = num;
        this.alpha = 2 / (this.averaging + 1)
    }
    //console.log("setAveraging: ", this.averaging + " calling this.saveSettings()");
    this.saveSettings();
}

Spectrum.prototype.setDecay = function(num) {
    this.decay = num;
    this.saveSettings();
}

Spectrum.prototype.incrementAveraging = function() {
    this.setAveraging(this.averaging + 1);
}

Spectrum.prototype.decrementAveraging = function() {
    if (this.averaging > 0) {
        this.setAveraging(this.averaging - 1);
    }
}

Spectrum.prototype.isStreamingPaused = function() {
    return Boolean(this.paused || this.autoPausedByVisibility);
}

Spectrum.prototype.updatePauseButtons = function() {
    const paused = Boolean(this.paused);
    const advBtn = document.getElementById("pause");
    if (advBtn) {
        advBtn.textContent = (paused ? "Spectrum Run" : "Spectrum Pause");
        advBtn.setAttribute("aria-pressed", String(paused));
    }
    const zoomBtn = document.getElementById("zoom_pause");
    if (zoomBtn) {
        zoomBtn.textContent = paused ? "Paused" : "Pause";
        zoomBtn.setAttribute("aria-pressed", String(paused));
        zoomBtn.classList.toggle("is-paused", paused);
        zoomBtn.title = paused
            ? "Spectrum and waterfall are paused (click to resume)"
            : "Pause or resume spectrum and waterfall streaming";
    }
}

Spectrum.prototype.sendStreamState = function() {
    try {
        if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
            if (this.isStreamingPaused()) {
                // Pause: request backend stop spectrum stream for this client
                if (typeof sendControl === 'function') sendControl('spectrum', 'S:STOP');
                else ws.send('S:STOP');
            } else {
                // Resume: request backend start for this client
                if (typeof sendControl === 'function') sendControl('spectrum', 'S:');
                else ws.send('S:');
            }
        }
    } catch (e) {
        console.warn('sendStreamState: failed to send spectrum control', e);
    }
}

Spectrum.prototype.setAutoPausedByVisibility = function(hiddenPause) {
    const next = Boolean(hiddenPause);
    if (this.autoPausedByVisibility === next) return;
    const wasStopped = this.isStreamingPaused();
    this.autoPausedByVisibility = next;
    if (this.isStreamingPaused() !== wasStopped) {
        this.sendStreamState();
    }
}

Spectrum.prototype.togglePaused = function() {
    this.paused = !this.paused;
    if (!this.paused) this.autoPausedByVisibility = false;
    this.updatePauseButtons();
    this.saveSettings();
    this.sendStreamState();
}

Spectrum.prototype.setMaxHold = function(maxhold) {
    this.maxHold = maxhold;
    //console.log(`spectrum.setmaxhold: Max Hold set to ${this.maxHold}`);

    this.binsMax = undefined;   // Clear the max hold bins when toggling max hold (for Glenn wdr)
    this.binsMin = undefined;
    this.saveSettings();
}

Spectrum.prototype.saveSettings = function() {
    if (typeof this.radio_pointer !== "undefined") {
        this.radio_pointer.saveSettings();
    }
}

Spectrum.prototype.forceAutoscale = function(autoScaleCounterStart,waitToAutoscale = true) {
    this.autoscale = true;
    if(waitToAutoscale)
        this.autoscaleWait = autoScaleCounterStart; // We're gonna run live up to maxAutoscaleWait
    else
        this.autoscaleWait = 100;  // not gonna wait
    //console.log("forceAutoscale(), autoscaleWait set to ", this.autoscaleWait," waitToAutoscale= ", waitToAutoscale);
}

// Initialize autoscale averaging collection
Spectrum.prototype.initializeAutoscaleAveraging = function() {
    this.autoscaleAverageBuffer = [];
    this.autoscaleAverageStartTime = Date.now();
    this.autoscaleAveragingActive = true;
    //console.log("Autoscale averaging initialized, 5-second window started");
}

// Apply averaged autoscale based on collected samples
Spectrum.prototype.applyAveragedAutoscale = function() {
    if (this.autoscaleAverageBuffer.length === 0) {
        //console.log("No samples collected for averaging autoscale");
        return;
    }
    
    // Compute averages from collected samples
    let minSum = 0, maxSum = 0;
    for (let sample of this.autoscaleAverageBuffer) {
        minSum += sample.minimum;
        maxSum += sample.maximum;
    }
    const avgMinimum = minSum / this.autoscaleAverageBuffer.length;
    const avgMaximum = maxSum / this.autoscaleAverageBuffer.length;
    
    //console.log("Averaged autoscale: minimum=" + avgMinimum.toFixed(1) + " maximum=" + avgMaximum.toFixed(1) + " samples=" + this.autoscaleAverageBuffer.length);
    
    // Apply the averaged values as if autoscale button was pressed
    this.minimum = avgMinimum;
    this.maximum = avgMaximum;
    this.setRange(Math.round(this.minimum) - 5, this.maximum, true, this.waterfallBias);
    
    // Reset buffer and restart collection window
    this.autoscaleAverageBuffer = [];
    this.autoscaleAverageStartTime = Date.now();
}

Spectrum.prototype.onKeypress = function(e) {
    if (!this.fullscreen) return;

    if (e.key == " ") {
        this.togglePaused();
    } else if (e.key == "c") {
        this.toggleColor();
    } else if (e.key == "ArrowUp") {
        this.baselineUp();
    } else if (e.key == "ArrowDown") {
        this.baselineDown();
    } else if (e.key == "ArrowLeft") {
        this.rangeDecrease();
    } else if (e.key == "ArrowRight") {
        this.rangeIncrease();
    } else if (e.key == "s") {
        this.incrementSpectrumPercent();
    } else if (e.key == "w") {
        this.decrementSpectrumPercent();
    } else if (e.key == "+") {
        this.incrementAveraging();
    } else if (e.key == "-") {
        this.decrementAveraging();
    } else if (e.key == "m") {
        this.toggleMaxHold();
    } else if (e.key == "z") {
        // Send explicit center = tuned frequency in kHz so server centers where we expect
        try {
            if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
                const msg = "Z:c:" + (this.frequency / 1000.0).toFixed(3);
                if (typeof sendControl === 'function') sendControl('zoom_center', msg, centerSendInterval);
                else ws.send(msg);
            }
        } catch (err) {
            // ignore
        }
        saveSettings();
    } else if (e.key == "i") {
        const imsg = "Z:+:"+document.getElementById('freq').value;
        if (typeof sendControl === 'function') sendControl('zoom', imsg, 150); else ws.send(imsg);
        saveSettings();
    } else if (e.key == "o") {
        const omsg = "Z:-:"+document.getElementById('freq').value;
        if (typeof sendControl === 'function') sendControl('zoom', omsg, 150); else ws.send(omsg);
        saveSettings();
    } else if (e.key == "a") {
        // In fullscreen, 'a' triggers autoscale as if the Autoscale button was pressed
        try {
            this.forceAutoscale(100, false);
        } catch (err) {
            console.warn('Autoscale failed from keypress', err);
        }
    }
}

Spectrum.prototype.pixel_to_bin = function(pixel) {
    return Math.floor((pixel / this.canvas.width) * this.bins);
}

Spectrum.prototype.bin_to_hz = function(bin) {
    var start_freq = this.centerHz - (this.spanHz / 2.0);
    return start_freq + ((this.spanHz / this.bins) * bin);
}

Spectrum.prototype.hz_to_bin = function(hz) {
    var start_freq = this.centerHz - (this.spanHz / 2.0);
    return Math.floor(((hz - start_freq) / (this.spanHz)) * this.bins);
}

Spectrum.prototype.cursorCheck = function() {
    this.cursor_active=document.getElementById("cursor").checked;
}

Spectrum.prototype.limitCursor = function(freq) {
    var start_freq = this.centerHz-(this.spanHz / 2.0);
    var end_freq = this.centerHz+(this.spanHz / 2.0);
    return Math.min(Math.max(start_freq,freq),end_freq);
}

Spectrum.prototype.cursorUpdate = function(freq) {
    return;
}

Spectrum.prototype.cursorUp = function() {
    this.cursor_freq = this.limitCursor(this.cursor_freq + parseInt(document.getElementById("step").value));
    this.cursorUpdate(this.cursor_freq);
}

Spectrum.prototype.cursorDown = function() {
    this.cursor_freq = this.limitCursor(this.cursor_freq - parseInt(document.getElementById("step").value));
    this.cursorUpdate(this.cursor_freq);
}

// Note: showOverlayTrace method is now defined directly on the Spectrum prototype
// Patch drawSpectrum to draw overlay trace if active
// Note: drawSpectrum overlay functionality has been moved to drawSpectrumWaterfall

/**
 * Exports the current spectrum data to a CSV file.
 *
 * @function
 * @param {string} filename - The name of the file to save (without extension).
 *
 * @description
 * This function converts the current spectrum data (FFT bin values) into a CSV format and triggers a download.
 * The CSV contains columns for bin number, frequency (in Hz), and amplitude (in dB).
 * The file is named using the provided `filename` parameter, with a `.csv` extension.
 */
Spectrum.prototype.exportCSV = function() {
    if (!this.bin_copy || this.bin_copy.length === 0) {
        alert("No spectrum data to export.");
        return;
    }
    // CSV header
    let csv = "bin,frequency,value\n";
    for (let i = 0; i < this.bin_copy.length; i++) {
        let freq = this.bin_to_hz(i);
        csv += `${i},${freq},${this.bin_copy[i]}\n`;
    }
    // Add min/max/center/zoom to filename
    const suffix = this.getExportSuffix();
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    // Prefix with host:port
    const host = window.location.host.replace(/[:\/\\]/g, '_');
    a.download = `${host}_spectrum${suffix}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }, 100);
}

// Export the Max Hold data as CSV 
Spectrum.prototype.exportMaxHoldCSV = function() {
    if (!this.binsMax || this.binsMax.length === 0) {
        alert("No Max Hold data to export.");
        return;
    }
    // CSV header
    let csv = "bin,frequency,value\n";
    for (let i = 0; i < this.binsMax.length; i++) {
        let freq = this.bin_to_hz(i);
        csv += `${i},${freq},${this.binsMax[i]}\n`;
    }
    // Add min/max/center/zoom to filename
    const suffix = this.getExportSuffix();
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    // Prefix with host:port
    const host = window.location.host.replace(/[:\/\\]/g, '_');
    a.download = `${host}_max_hold${suffix}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }, 100);
}

// Export the Min Hold data as CSV
Spectrum.prototype.exportMinHoldCSV = function() {
    if (!this.binsMin || this.binsMin.length === 0) {
        alert("No Min Hold data to export.");
        return;
    }
    // CSV header
    let csv = "bin,frequency,value\n";
    for (let i = 0; i < this.binsMin.length; i++) {
        let freq = this.bin_to_hz(i);
        csv += `${i},${freq},${this.binsMin[i]}\n`;
    }
    // Add min/max/center/zoom to filename
    const suffix = this.getExportSuffix();
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    // Prefix with host:port
    const host = window.location.host.replace(/[:\/\\]/g, '_');
    a.download = `${host}_min_hold${suffix}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }, 100);
}

/**
 * Loads a CSV file and displays the data as an overlay trace on the spectrum.
 * 
 * @function
 * @description
 * This function is called by the "Load Data" button to load a CSV file containing
 * frequency spectrum data and display it as an overlay on the spectrum graph.
 */
Spectrum.prototype.loadOverlayTrace = function() {
    var self = this;
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,text/csv';
    input.style.display = 'none';
    document.body.appendChild(input);

    // Track overlay spectrum match and first load state
    if (typeof this._overlayFirstLoadState === 'undefined') {
        this._overlayFirstLoadState = true;
        this._overlayFirstLoadParams = null;
        this._overlayPrevTunedFreq = null;
    }

    input.addEventListener('change', function(e) {
        var file = e.target.files[0];
        if (!file) {
            document.body.removeChild(input);
            return;
        }

        var reader = new FileReader();
        reader.onload = function(evt) {
            try {
                var lines = evt.target.result.split(/\r?\n/);
                var data = [];
                var validEntries = 0;


                // --- Parse metadata for spectrum params (if present) ---
                let fileCenterHz = null, fileZoomLevel = null, fileLowHz = null, fileHighHz = null, fileBinCount = null;
                let metaDone = false;
                // Declare dataStart only if not already declared in the outer scope
                if (typeof dataStart === 'undefined') {
                    var dataStart = -1;
                } else {
                    dataStart = -1;
                }
                for (let i = 0; i < lines.length; ++i) {
                    const line = lines[i].trim();
                    if (line === '' || /^bin/i.test(line)) { metaDone = true; dataStart = i; break; }
                    const parts = line.split(',');
                    if (parts.length >= 2) {
                        const key = parts[0].trim();
                        const value = parts[1].trim();
                        if (key === 'center_hz') fileCenterHz = parseFloat(value);
                        if (key === 'zoom_level') fileZoomLevel = parseInt(value);
                        if (key === 'start_hz') fileLowHz = parseFloat(value);
                        if (key === 'stop_hz') fileHighHz = parseFloat(value);
                        if (key === 'bins') fileBinCount = parseInt(value);
                    }
                }
                // Scan data section for min/max freq in case metadata is missing
                let minFreq = null, maxFreq = null, binCountFromData = 0;
                let frequencies = []; // Add this array to store all frequencies
                // Load each line from file and get bin #, fequency, and amplitude value in dB
                for (let i = dataStart + 1; i < lines.length; ++i) {
                    var line = lines[i].trim();
                    if (line === '') continue;
                    var parts = line.split(',');
                    if (parts.length >= 3) {
                        var bin = parseInt(parts[0], 10);
                        var freq = parseFloat(parts[1]);
                        var value = parseFloat(parts[2]);
                        if (!isNaN(bin) && !isNaN(freq) && !isNaN(value)) {
                            data[bin] = value;
                            frequencies[bin] = freq; // Store frequency at bin index
                            validEntries++;
                            // Track min/max freq
                            if (minFreq === null || freq < minFreq) minFreq = freq;
                            if (maxFreq === null || freq > maxFreq) maxFreq = freq;
                            if (bin > binCountFromData) binCountFromData = bin;
                        } else {
                            // Debug: log invalid data lines
                            console.warn('Invalid CSV data line (ignored):', line);
                        }
                    } else {
                        // Debug: log lines with too few columns
                        console.warn('CSV line does not have at least 3 columns (ignored):', line);
                    }
                }

                // If no metadata, use data-derived limits
                if (fileLowHz === null && minFreq !== null) fileLowHz = minFreq;
                if (fileHighHz === null && maxFreq !== null) fileHighHz = maxFreq;
                if (fileBinCount === null && binCountFromData > 0) fileBinCount = binCountFromData + 1;

                // NOW calculate center frequency after we know the actual bin count
                if (fileCenterHz === null && fileBinCount !== null && frequencies[Math.floor(fileBinCount / 2)]) {
                    fileCenterHz = frequencies[Math.floor(fileBinCount / 2)]; // Use the middle frequency bin as center if not specified
                }
                console.log("fileBinCount:",fileBinCount,"fileCenterHz:", fileCenterHz,"at fileBinCount/2:", Math.floor(fileBinCount / 2), "minFreq:", minFreq, "maxFreq:", maxFreq);

                // --- Determine if spectrum matches ---
                function spectrumParamsMatch(a, b) {
                    if (!a || !b) return false;
                    return a.centerHz === b.centerHz && a.zoomLevel === b.zoomLevel && a.lowHz === b.lowHz && a.highHz === b.highHz && a.binCount === b.binCount;
                }

                // Save current spectrum params
                const currentParams = {
                    centerHz: self.centerHz,
                    zoomLevel: (function() {
                        const zoomElem = document.getElementById('zoom_level');
                        if (zoomElem) {
                            if (typeof zoomElem.value !== 'undefined' && zoomElem.value !== '') return parseInt(zoomElem.value);
                            if (zoomElem.textContent && zoomElem.textContent.trim() !== '') return parseInt(zoomElem.textContent.trim());
                        }
                        return null;
                    })(),
                    lowHz: typeof self.lowHz === 'number' ? self.lowHz : null,
                    highHz: typeof self.highHz === 'number' ? self.highHz : null,
                    binCount: typeof self.nbins === 'number' ? self.nbins : null
                };

                // /save tge file params for comparison
                const fileParams = {
                    centerHz: fileCenterHz,
                    zoomLevel: fileZoomLevel,
                    lowHz: fileLowHz,
                    highHz: fileHighHz,
                    binCount: fileBinCount
                };

                // --- Overlay logic for one or more files ---
                let treatAsFirstLoad = false;
                self._overlayPrevTunedFreq = self.frequency;    // Save previous tuned frequency for comparison always
                if (self._overlayFirstLoadState) {
                    treatAsFirstLoad = true;
                } else if (!spectrumParamsMatch(currentParams, fileParams)) { // If spectrum does not match, treat as first load again
                    treatAsFirstLoad = true;
                }

                if (treatAsFirstLoad) {
                    // Always update GUI and backend to match file center frequency
                    var newLow = (typeof fileLowHz === 'number') ? fileLowHz : self.lowHz;
                    var newHigh = (typeof fileHighHz === 'number') ? fileHighHz : self.highHz;
                    var prevTuned = self._overlayPrevTunedFreq;
                    console.log(`[Overlay CSV] First load or spectrum mismatch detected. Previous tuned frequency: ${prevTuned}, New low: ${newLow}, New high: ${newHigh}`);
                    
                    // Always update frequency and span input boxes in the UI
                    if (fileCenterHz !== null && !isNaN(fileCenterHz)) {
                        setFrequencyReadout((fileCenterHz / 1000).toFixed(3));
                    }
                    if (fileLowHz !== null && fileHighHz !== null && !isNaN(fileLowHz) && !isNaN(fileHighHz)) {
                        let spanElem = document.getElementById('span'); // get the current span input box   
                        if (spanElem) spanElem.value = ((fileHighHz - fileLowHz) / 1000).toFixed(3);
                    }
                   
                    // ALWAYS send commands to backend to match file center frequency
                    if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
                        if (fileCenterHz !== null && !isNaN(fileCenterHz)) {
                            console.log(`[Overlay CSV] Sending center frequency to backend: ${(fileCenterHz / 1000).toFixed(3)}`);
                            const fm = "F:" + (fileCenterHz / 1000).toFixed(3);
                            if (typeof sendControl === 'function') sendControl('freq', fm, 80); else ws.send(fm);
                        }
                        // Do NOT send a raw span via "Z:<kHz>" — server expects zoom index or special Z commands.
                        // The code below sets the zoom element value and dispatches events which will send the correct
                        // zoom index to the server. Leaving a raw span send here caused the server to interpret a
                        // kHz value as a zoom index and break the visible window calculations.
                    }
                    // Set spectrum to match file
                    // --- Determine and set zoom level ---
                    let zoomElem = document.getElementById('zoom_level');
                    // Try both window.zoomTable and window.zoom_table for compatibility
                    let zoomTable = window.zoomTable;
                    if (!zoomTable && window.zoom_table) zoomTable = window.zoom_table;
                    if (!zoomTable || !Array.isArray(zoomTable) || zoomTable.length === 0) {
                        const msg = '[Overlay CSV] ERROR: The zoom table is empty or missing! Overlay zoom cannot be set.';
                        console.error(msg);
                        alert('ERROR: The zoom table is empty or missing! Overlay zoom cannot be set.\n\nPlease ensure the zoom table is initialized in radio.js before loading overlays.');
                    } else {
                        if (!zoomElem) {
                            console.warn('[Overlay CSV] No zoom_level element found in DOM');
                        }
                        let fileSpan = null;
                        let bestIdx = null;
                        let bestSpan = null;
                        let minDiff = Infinity;
                        if (fileLowHz !== null && fileHighHz !== null && typeof zoomTable[0] === 'object' && 'bin_width' in zoomTable[0]) {
                            fileSpan = fileHighHz - fileLowHz;
                            for (let i = 0; i < zoomTable.length; ++i) {
                                let span = zoomTable[i].bin_width * zoomTable[i].bin_count;
                                let diff = span - fileSpan;
                                // Only allow spans >= fileSpan, prefer smallest such span
                                if (diff >= 0 && diff < minDiff) {
                                    minDiff = diff;
                                    bestIdx = i;
                                    bestSpan = span;
                                }
                            }
                            // If no span >= fileSpan, fallback to closest overall
                            if (bestIdx === null) {
                                minDiff = Infinity;
                                for (let i = 0; i < zoomTable.length; ++i) {
                                    let span = zoomTable[i].bin_width * zoomTable[i].bin_count;
                                    let diff = Math.abs(span - fileSpan);
                                    if (diff < minDiff) {
                                        minDiff = diff;
                                        bestIdx = i;
                                        bestSpan = span;
                                    }
                                }
                            }
                        }
                        if (zoomElem && bestIdx !== null) {
                            zoomElem.value = bestIdx;
                            if (typeof window.target_zoom_level !== 'undefined') {
                                window.target_zoom_level = parseInt(zoomElem.value);
                            }
                            if (typeof window.setZoomDuringTraceLoad === 'function') {
                                window.setZoomDuringTraceLoad();
                            } else {
                                zoomElem.dispatchEvent(new Event('input', { bubbles: true }));
                                zoomElem.dispatchEvent(new Event('change', { bubbles: true }));
                            }
                        }
                    }
                    if (fileLowHz) self.setLowHz(fileLowHz);
                    if (fileHighHz) self.setHighHz(fileHighHz);
                    if (fileBinCount && typeof self.wf_size === 'number') self.wf_size = fileBinCount;
                    // Always set centerHz after zoom/span/low/high are set, so the spectrum is centered correctly
                    if (fileCenterHz !== null && !isNaN(fileCenterHz)) {
                        self.setCenterHz(fileCenterHz);
                        console.log(`[Overlay CSV] Setting center frequency to: ${(fileCenterHz / 1000).toFixed(3)} kHz`);
                    }
                    
                    // Set tuned frequency: only change to center if previous tuned freq is outside new spectrum range
                    if (prevTuned !== null && newLow !== null && newHigh !== null) {
                        let newTunedFreq = null;
                        if (prevTuned < newLow || prevTuned > newHigh) {
                            // Previous tuned frequency is outside the new spectrum range, move to center
                            if (fileCenterHz !== null && !isNaN(fileCenterHz)) {
                                console.log(`[Overlay CSV] Previous tuned frequency ${(prevTuned / 1000).toFixed(3)} kHz is outside range [${(newLow / 1000).toFixed(3)}, ${(newHigh / 1000).toFixed(3)}] kHz, setting to file center: ${(fileCenterHz / 1000).toFixed(3)} kHz`);
                                newTunedFreq = fileCenterHz;
                            }
                        } else {
                            // Previous tuned frequency is within range, keep it
                            console.log(`[Overlay CSV] Previous tuned frequency ${(prevTuned / 1000).toFixed(3)} kHz is within range [${(newLow / 1000).toFixed(3)}, ${(newHigh / 1000).toFixed(3)}] kHz, keeping current tuned frequency`);
                            newTunedFreq = prevTuned;
                        }
                        if (newTunedFreq !== null && !isNaN(newTunedFreq)) {
                            if (!self.checkFrequencyIsValid(newTunedFreq)) {
                                return;
                            }
                            // Send command to backend to restore the tuned frequency
                            if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) {
                                setFrequencyReadout((newTunedFreq / 1000).toFixed(3));
                                const fm = "F:" + (newTunedFreq / 1000).toFixed(3);
                                if (typeof sendControl === 'function') sendControl('freq', fm, 80);
                                else ws.send(fm);
                            }
                            self.setFrequency(newTunedFreq);
                        }
                    } else {
                        // If we don't have valid range info, default to setting center frequency
                        if (fileCenterHz !== null && !isNaN(fileCenterHz)) {
                            console.log(`[Overlay CSV] No valid range info, setting tuned frequency to file center: ${(fileCenterHz / 1000).toFixed(3)} kHz`);
                            self.setFrequency(fileCenterHz);
                        }
                    }
                    // Only reset overlays if spectrum limits have changed
                    const prev = self._overlayFirstLoadParams;
                    const limitsChanged = !prev ||
                        prev.centerHz !== fileCenterHz ||
                        prev.lowHz !== fileLowHz ||
                        prev.highHz !== fileHighHz ||
                        prev.binCount !== fileBinCount;
                    let resetMsg = '';
                    if (limitsChanged) {
                        self._overlayTraces = [];
                        self._overlayTraceIndex = 0;
                        resetMsg = ' (reset: overlays cleared, slot 0)';
                    }
                    self._overlayFirstLoadState = false;
                    self._overlayFirstLoadParams = fileParams;
                }

                // If spectrum matches, just add overlay as next color
                if (validEntries > 0) {
                    self.showOverlayTrace(data, fileParams);
                    // After showOverlayTrace, overlayTraceIndex points to the slot just loaded
                    let slot = self._overlayTraceIndex;
                    let msg = '';
                    if (typeof resetMsg === 'string' && resetMsg.length > 0) {
                        msg = resetMsg;
                    }
                    console.log(`[Overlay CSV] Loaded overlay into slot ${slot}: freq limits [${fileLowHz}, ${fileHighHz}], binCount ${fileBinCount}${msg}`);
                } else {
                    alert('No valid data found in CSV file.');
                }
            } catch (e) {
                console.error('Error processing CSV:', e);
                alert('Failed to load CSV: ' + e.message);
            } finally {
                document.body.removeChild(input);
            }
        };

        reader.onerror = function(evt) {
            console.error('Error reading file:', evt);
            alert('Error reading file');
            document.body.removeChild(input);
        };

        reader.readAsText(file);
    });

    setTimeout(function() {
        input.click();
    }, 50);
};

/**
 * Displays an overlay trace on the spectrum.
 * 
 * @function
 * @param {Array} trace - An array of amplitude values to overlay on the spectrum.
 * @description
 * This function takes an array of amplitude values and displays them as an overlay
 * on the spectrum graph. The overlay is drawn in green.
 */

// Accepts optional traceParams (from file) for correct overlay slot management
Spectrum.prototype.showOverlayTrace = function(trace, traceParams) {
    // Accepts either an array of values or an array of objects/arrays with bin/freq/value
    if (Array.isArray(trace) && trace.length > 0 && typeof trace[0] !== 'number') {
        var values = [];
        for (var i = 0; i < trace.length; ++i) {
            var row = trace[i];
            if (Array.isArray(row) && row.length >= 3) {
                values[i] = parseFloat(row[2]);
            } else if (typeof row === 'object' && row !== null && 'value' in row) {
                values[i] = parseFloat(row.value);
            }
        }
        trace = values;
    }
    if (!this._overlayTraces) this._overlayTraces = [];
    if (typeof this._overlayTraceIndex !== 'number') this._overlayTraceIndex = 0;

    // Always add as next slot, round robin, up to 3 overlays
    if (this._overlayTraces.length < 3) {
        this._overlayTraces.push(trace);
        this._overlayTraceIndex = this._overlayTraces.length - 1;
    } else {
        this._overlayTraceIndex = (this._overlayTraceIndex + 1) % 3;
        this._overlayTraces[this._overlayTraceIndex] = trace;
    }

    // Compute scaling for overlay trace to match spectrum scaling
    var min_db = this.min_db;
    var max_db = this.max_db;
    var spectrumHeight = this.spectrumHeight || this.canvas.height;
    this._overlayTraceScaled = [];
    if (Array.isArray(trace)) {
        for (var i = 0; i < trace.length; i++) {
            var v = trace[i];
            if (typeof v === 'undefined') {
                this._overlayTraceScaled[i] = undefined;
            } else if (v <= min_db) {
                this._overlayTraceScaled[i] = spectrumHeight;
            } else if (v >= max_db) {
                this._overlayTraceScaled[i] = 0;
            } else {
                this._overlayTraceScaled[i] = spectrumHeight - ((v - min_db) / (max_db - min_db)) * spectrumHeight;
            }
        }
    }
    // Use the global flag from radio.js for autoscale logic
    if (!window.onlyAutoscaleByButton) {
        if (typeof this.forceAutoscale === 'function') {
            this.forceAutoscale(0, true); // 5 is typical for autoscale
            console.log('Autoscale triggered after overlay trace load');
        }
    }
    if (this.bin_copy) {
        this.drawSpectrumWaterfall(this.bin_copy, false);
    }
};

// Compares input frequency to current spectrum bounds and clears overlays if out of range
Spectrum.prototype.checkFrequencyAndClearOverlays = function(freq) {
    // Use lowHz and highHz if available, otherwise calculate from centerHz and spanHz
    let minFreq = (typeof this.lowHz === 'number') ? this.lowHz : (this.centerHz - this.spanHz / 2);
    let maxFreq = (typeof this.highHz === 'number') ? this.highHz : (this.centerHz + this.spanHz / 2);

    if ((freq < minFreq || freq > maxFreq) &&
        this._overlayTraces && this._overlayTraces.length > 0) {
        console.log(`Frequency ${freq} is outside spectrum range [${minFreq}, ${maxFreq}]. Clearing overlays.`);
        this.clearOverlayTrace();
    }
};

/**
 * Clears the overlay trace from the spectrum.
 * 
 * @function
 * @description
 * This function removes any overlay trace from the spectrum and redraws the spectrum.
 */
Spectrum.prototype.clearOverlayTrace = function() {
    //console.log('clearOverlayTrace called');
    this._overlayTraces = [];
    // Force redraw
    if (this.bin_copy && this.bin_copy.length) {
        this.drawSpectrumWaterfall(this.bin_copy, false);
    } else if (this.binsAverage && this.binsAverage.length) {
        this.drawSpectrumWaterfall(this.binsAverage, false);
    } else {
        // As a last resort, clear the canvas
        const ctx = this.ctx;
        ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
};

// Patch the main spectrum drawing function to draw the overlay trace if present
(function() {
    // Store the original drawSpectrumWaterfall function
    const origDrawSpectrumWaterfall = Spectrum.prototype.drawSpectrumWaterfall;
    
    // Replace with our patched version that also draws the overlay
    Spectrum.prototype.drawSpectrumWaterfall = function(bins, updateWaterfall, force, repaintOnly) {
        try {
            // Call the original function first
            origDrawSpectrumWaterfall.call(this, bins, updateWaterfall, force, repaintOnly);

            // Then draw all overlay traces if present
            if (this._overlayTraces && Array.isArray(this._overlayTraces)) {
                const colors = ['#FFA500', '#00FF00', '#00BFFF']; // orange, green, blue
                for (let t = 0; t < this._overlayTraces.length; ++t) {
                    const trace = this._overlayTraces[t];
                    if (!trace || !Array.isArray(trace) || trace.length === 0) continue;
                    const ctx = this.ctx;
                    ctx.save();
                    ctx.globalAlpha = 1.0;
                    ctx.strokeStyle = colors[t % colors.length];
                    ctx.lineWidth = 2;
                    const spectrumHeight = this.spectrumHeight;
                    ctx.beginPath();
                    // Improved overlay trace drawing with line clipping at spectrum edges
                    let prevValid = false;
                    let prevX = 0, prevY = 0, prevDB = 0;
                    const min = this.min_db;
                    const max = this.max_db;
                    const denominator = bins.length > 1 ? (bins.length - 1) : 1;
                    for (let i = 0; i < trace.length; ++i) {
                        const dB = trace[i];
                        const x = (i / denominator) * this.canvas.width;
                        let y = ((max - dB) / (max - min)) * spectrumHeight;
                        let inRange = (typeof dB === 'number' && dB >= min && dB <= max);
                        // Clamp y to spectrum area if out of range
                        if (typeof dB !== 'number') {
                            prevValid = false;
                            continue;
                        }
                        if (!inRange) {
                            if (dB < min) y = spectrumHeight;
                            else if (dB > max) y = 0;
                        }
                        if (prevValid) {
                            // If previous or current point is in range, draw the segment (with endpoint(s) possibly clipped)
                            if (inRange || prevValid) {
                                ctx.moveTo(prevX, prevY);
                                ctx.lineTo(x, y);
                            }
                        }
                        prevValid = inRange;
                        prevX = x;
                        prevY = y;
                        prevDB = dB;
                    }
                    ctx.stroke();
                    ctx.restore();
                }
            }
        } catch (err) {
            console.error('Error drawing spectrum overlay:', err);
        }
    };
})();

/**
 * Sets up event handlers for spectrum overlay-related buttons.
 * 
 * @function
 * @description
 * This function is called during initialization to set up event handlers for
 * buttons related to spectrum overlay functionality (Load Data and Clear Data).
 */
Spectrum.prototype.setupOverlayButtons = function() {
    var self = this;
    //console.log('Setting up overlay buttons...');
    
    // Set up the Load Data button
    var loadBtn = document.getElementById('load_max');
    if (loadBtn) {
        //console.log('Found Load Data button, attaching handler');
        // Remove any existing click handlers to prevent duplicates
        loadBtn.removeEventListener('click', loadBtn._clickHandler);
        
        // Create and store the handler function
        loadBtn._clickHandler = function(e) {
            //console.log('Load Data button clicked');
            if (e) e.preventDefault();
            if (self && typeof self.loadOverlayTrace === 'function') {
                self.loadOverlayTrace();
            } else {
                console.error('Spectrum.loadOverlayTrace is not available', self);
                alert('Load Data function not available. Please try again later.');
            }
        };
        
        // Attach the handler
        loadBtn.addEventListener('click', loadBtn._clickHandler);
    } else {
        console.warn('Load Data button (#load_max) not found in DOM');
    }
    
    // Set up the Clear Data button
    var clearBtn = document.getElementById('clear_overlay');
    if (clearBtn) {
        //console.log('Found Clear Data button, attaching handler');
        // Remove any existing click handlers to prevent duplicates
        clearBtn.removeEventListener('click', clearBtn._clickHandler);
        
        // Create and store the handler function
        clearBtn._clickHandler = function(e) {
            //console.log('Clear Data button clicked');
            if (e) e.preventDefault();
            if (self && typeof self.clearOverlayTrace === 'function') {
                self.clearOverlayTrace();
            } else {
                console.error('Spectrum.clearOverlayTrace is not available', self);
                alert('Clear Data function not available. Please try again later.');
            }
        };
        
        // Attach the handler
        clearBtn.addEventListener('click', clearBtn._clickHandler);
    } else {
        console.warn('Clear Data button (#clear_overlay) not found in DOM');
    }
};

// Helper to generate a filename suffix with min, max, center frequencies and zoom
Spectrum.prototype.getExportSuffix = function() {
    // Use kHz for readability
    const minHz = (typeof this.lowHz === 'number') ? this.lowHz : (this.centerHz - (this.spanHz/2));
    const maxHz = (typeof this.highHz === 'number') ? this.highHz : (this.centerHz + (this.spanHz/2));
    const centerHz = (typeof this.centerHz === 'number') ? this.centerHz : 0;
    let zoom = 'z';
    // Try to get zoom level from DOM if available
    try {
        const zoomElem = document.getElementById("zoom_level");
        console.log("zoomElem=", zoomElem.value);
        if (zoomElem) {
            // Support both input and text content
            if (typeof zoomElem.value !== 'undefined' && zoomElem.value !== '') {
                zoom = zoomElem.value;
            } else if (zoomElem.textContent && zoomElem.textContent.trim() !== '') {
                zoom = zoomElem.textContent.trim();
            }
        }
    } catch (e) {
        // fallback to default if any error
    }

    console.log("getExportSuffix called with lowHz=", this.lowHz, " highHz=", this.highHz, " centerHz=", this.centerHz, " spanHz=", this.spanHz);


    const min = Math.round(minHz / 1000);
    const max = Math.round(maxHz / 1000);
    const center = Math.round(centerHz / 1000);
    return `_min${min}kHz_max${max}kHz_center${center}kHz_zoom${zoom}`;
};

// Return bands as { lowHz, highHz, label } for one-label-per-band rendering
Spectrum.prototype.getHamBands = function() {
    var bands_mhz = [
	{ low: 0.1357, high: 0.1378, label: '2200m' },
	{ low: 0.472, high: 0.479, label: '630m' },
        { low: 1.8, high: 2.0, label: '160m' },
        { low: 3.5, high: 4.0, label: '80m' },
	{ low: 5.3306, high: 5.3334, label: '60m ch1' },
	{ low: 5.3466, high: 5.3494, label: '60m ch2' },
	{ low: 5.3515, high: 5.3665, label: '60m qrp' },
	{ low: 5.3716, high: 5.3744, label: '60m ch4' },
	{ low: 5.4036, high: 5.4064, label: '60m ch5' },
        { low: 7.0, high: 7.30, label: '40m' },
        { low: 10.1, high: 10.15, label: '30m' },
        { low: 14.0, high: 14.35, label: '20m' },
        { low: 18.068, high: 18.168, label: '17m' },
        { low: 21.0, high: 21.45, label: '15m' },
        { low: 24.89, high: 24.99, label: '12m' },
	{ low: 26.96, high: 27.41, label: '11m CB' },
        { low: 28.0, high: 29.7, label: '10m' },
        { low: 50.0, high: 54.0, label: '6m' },
	{ low: 144.0, high: 148.0, label: '2m' },
	{ low: 222.0, high: 225.0, label: '125cm' },
	{ low: 420.0, high: 450.0, label: '70cm'  },
	{ low: 1240.0, high: 1300.0, label: '23cm' }
    ];
    return bands_mhz.map(function(b) { return { lowHz: b.low * 1e6, highHz: b.high * 1e6, label: b.label }; });
};

