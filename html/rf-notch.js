(() => {
  'use strict';

  const modes = new Set(['usb', 'lsb', 'cwu', 'cwl']);
  const minWidthHz = 5;
  const maxWidthHz = 500;

  function audioCenter(notch, receiver, sampleRate = Infinity) {
    if (notch.rfHz === null || !receiver || !modes.has(receiver.mode) ||
        ![receiver.frequencyHz, receiver.lowHz, receiver.highHz].every(Number.isFinite)) return null;

    const offset = notch.rfHz - receiver.frequencyHz;
    if (offset < receiver.lowHz || offset > receiver.highHz) return null;

    // radiod applies a signed shift to the filtered complex baseband before
    // taking its real part for SSB/CW audio. The confirmed passband can admit
    // either sign of RF offset, and opposite audio offsets fold together.
    const cw = receiver.mode === 'cwu' || receiver.mode === 'cwl';
    if (cw && !Number.isFinite(receiver.shiftHz)) return null;
    const center = Math.abs(offset + (receiver.shiftHz ?? 0));
    return center > 0 && center < sampleRate / 2 ? center : null;
  }

  class BiquadNotch {
    constructor(center, width, sampleRate, channels) {
      // Audio EQ Cookbook notch. tan(pi * width / rate) gives the desired
      // full width in Hz between the digital filter's half-power points.
      const alpha = Math.tan(Math.PI * width / sampleRate);
      this.b0 = 1 / (1 + alpha);
      this.b1 = -2 * Math.cos(2 * Math.PI * center / sampleRate) * this.b0;
      this.a2 = (1 - alpha) * this.b0;
      this.delay1 = new Float64Array(channels);
      this.delay2 = new Float64Array(channels);
    }

    step(sample, channel) {
      const output = this.b0 * sample + this.delay1[channel];
      this.delay1[channel] = this.b1 * (sample - output) + this.delay2[channel];
      this.delay2[channel] = this.b0 * sample - this.a2 * output;
      return output;
    }
  }

  class NotchStage {
    constructor(sampleRate, channels) {
      this.sampleRate = sampleRate;
      this.channels = channels;
      this.transitionFrames = Math.max(1, Math.round(.012 * sampleRate));
      this.reset();
    }

    reset() {
      this.center = null;
      this.width = 0;
      this.filter = this.previous = null;
      this.remaining = 0;
    }

    process(samples, center, width) {
      if (!this.remaining && (this.center !== center || (center !== null && this.width !== width))) {
        this.previous = this.filter;
        this.center = center;
        this.width = width;
        this.filter = center === null ? null : new BiquadNotch(center, width, this.sampleRate, this.channels);
        this.remaining = this.transitionFrames;
      }
      if (!this.filter && !this.remaining) return;

      for (let start = 0; start < samples.length; start += this.channels) {
        const mix = 1 - this.remaining / this.transitionFrames;
        for (let channel = 0; channel < this.channels; channel++) {
          const index = start + channel;
          const sample = samples[index];
          const wet = this.filter ? this.filter.step(sample, channel) : sample;
          if (this.remaining) {
            const old = this.previous ? this.previous.step(sample, channel) : sample;
            samples[index] = old + mix * (wet - old);
          } else {
            samples[index] = wet;
          }
        }
        if (this.remaining && --this.remaining === 0) this.previous = null;
      }
    }
  }

  class NotchBank {
    constructor(sampleRate, channels, count) {
      this.sampleRate = sampleRate;
      this.channels = channels;
      this.stages = Array.from({length: count}, () => new NotchStage(sampleRate, channels));
      this.nextTimestamp = this.nextSequence = null;
    }

    process(samples, notches, receiver, timestamp, sequence) {
      if (samples.length % this.channels !== 0) return;
      if (Number.isInteger(timestamp) && Number.isInteger(sequence)) {
        if (this.nextTimestamp !== null &&
            (timestamp !== this.nextTimestamp || sequence !== this.nextSequence)) {
          for (const stage of this.stages) stage.reset();
        }
        this.nextTimestamp = (timestamp + samples.length / this.channels) >>> 0;
        this.nextSequence = (sequence + 1) & 0xffff;
      }
      for (const [index, stage] of this.stages.entries()) {
        const notch = notches[index];
        stage.process(samples, audioCenter(notch, receiver, this.sampleRate), notch.widthHz);
      }
    }
  }

  if (typeof module === 'object') module.exports = {audioCenter, NotchBank};
  if (typeof document === 'undefined') return;

  const settings = document.getElementById('rf-notch-settings');
  if (!settings) return;
  const mode = document.getElementById('mode');
  const receiverPanel = document.getElementById('receiver');
  const meterPanel = document.getElementById('signal-meter-panel');
  const settingsButton = document.getElementById('notch-settings-button');
  const buttonState = document.getElementById('notch-button-state');
  const power = document.getElementById('notch-power');
  const powerOn = document.getElementById('notch-enabled');
  const powerOff = power.querySelector('[value="off"]');
  const powerStatus = document.getElementById('notch-power-status');
  const closeSettings = document.getElementById('close-notch-settings');
  const prompt = document.getElementById('notch-prompt');
  const warning = document.getElementById('notch-mode-warning');
  const slotList = settings.querySelector('.rf-notch-slots');
  const markerColors = ['#ffd37a', '#e7a9ff', '#8ce8d3'];
  const slots = [...slotList.querySelectorAll('[data-notch-slot]')].map((row, i) => ({
    row,
    rfHz: null,
    widthHz: 30,
    name: `N${i + 1}`,
    color: markerColors[i],
    button: document.getElementById(`set-notch-${i + 1}`),
    frequency: row.querySelector('[data-notch-frequency]'),
    freqSteppers: [...row.querySelectorAll('[data-notch-freq-step]')],
    width: row.querySelector('[data-notch-width]'),
    clear: row.querySelector('[data-notch-clear]'),
    status: row.querySelector('[data-notch-status]')
  }));

  let armed = null;
  let wasSupported = null;
  let receiver = {};
  let banks = new WeakMap();
  let sampleRate = Infinity;
  let enabled = powerOn.checked;

  function isSupportedMode() {
    return modes.has(mode.value);
  }

  function refreshSpectrum() {
    if (window.spectrum?.bin_copy?.length) {
      // Use the last trace when the spectrum is paused without advancing waterfall history.
      window.spectrum.drawSpectrumWaterfall(window.spectrum.bin_copy, false, true, true);
    }
  }

  function updateSettings() {
    const supported = isSupportedMode();
    let redraw = false;
    let anyActive = false;
    let anyConfigured = false;
    for (const slot of slots) {
      const active = enabled && supported && audioCenter(slot, receiver, sampleRate) !== null;
      const configured = slot.rfHz !== null;
      if (active !== slot.active) redraw = true;
      slot.active = active;
      if (active) anyActive = true;
      if (configured) anyConfigured = true;
      slot.clear.disabled = !configured;
      for (const stepper of slot.freqSteppers) stepper.disabled = !configured;
      const status = !configured ? 'Unset' : !enabled ? 'Off' : active ? 'Active' : 'Standby';
      if (slot.status.textContent !== status) slot.status.textContent = status;
    }
    settingsButton.classList.toggle('is-active', anyActive);
    const state = !enabled ? 'Off' : anyActive ? 'On' : anyConfigured ? 'Standby' : 'Unset';
    if (buttonState.textContent !== state) buttonState.textContent = state;
    const description = state === 'Unset' ? 'No notches set' : `Notch filter ${state.toLowerCase()}`;
    if (settingsButton.getAttribute('aria-description') !== description) settingsButton.setAttribute('aria-description', description);
    const guidance = supported && enabled && !anyConfigured ? 'Set a notch below.' : '';
    if (powerStatus.textContent !== guidance) powerStatus.textContent = guidance;
    return redraw;
  }

  function arm(slot) {
    armed = slot;
    for (const item of slots) item.button.setAttribute('aria-pressed', String(item === slot));
    prompt.hidden = !slot;
    prompt.textContent = slot ? `Click or tap the spectrum for Notch ${slots.indexOf(slot) + 1}.` : '';
  }

  function showSettings(show) {
    const changed = settings.hidden === show;
    settings.hidden = !show;
    meterPanel.inert = show;
    settingsButton.setAttribute('aria-expanded', String(show));
    if (!show) arm(null);
    if (changed) refreshSpectrum();
  }

  function syncMode() {
    const supported = isSupportedMode();
    if (supported === wasSupported) return;
    wasSupported = supported;
    if (!supported) {
      if (slotList.contains(document.activeElement)) closeSettings.focus({preventScroll: true});
      arm(null);
    }
    warning.hidden = supported;
    slotList.hidden = !supported;
    powerOn.disabled = powerOff.disabled = !supported;
    updateSettings();
    refreshSpectrum();
  }

  function setFrequency(slot, hz) {
    slot.rfHz = hz;
    slot.frequency.value = hz === null ? '' : (hz / 1000).toFixed(3);
    arm(null);
    updateSettings();
    refreshSpectrum();
  }

  function pick(graph, clientX, clientY) {
    if (armed === null) return false;
    const bounds = graph.canvas.getBoundingClientRect();
    const x = (clientX - bounds.left) / bounds.width;
    const y = (clientY - bounds.top) / bounds.height;
    const hz = Math.round(graph.centerHz + (x - .5) * graph.spanHz);
    if (graph.bin_copy?.length && graph.spanHz > 0 && x >= 0 && x <= 1 && y >= 0 &&
        y < graph.spectrumHeight / graph.canvas.height && Number.isSafeInteger(hz) && hz >= 0) {
      setFrequency(armed, hz);
    }
    return true;
  }

  function drawMarkers(graph) {
    if (!isSupportedMode() || !(graph.spanHz > 0)) return;
    const {ctx, start_freq: low, spanHz, spectrumHeight: height} = graph;
    const widthPx = graph.canvas.width;
    const pxPerHz = widthPx / spanHz;
    const showWidth = !settings.hidden;
    const top = 16;
    ctx.save();
    ctx.font = 'bold 11px sans-serif';
    ctx.textBaseline = 'bottom';
    for (const [i, slot] of slots.entries()) {
      if (slot.rfHz === null) continue;
      const x = (slot.rfHz - low) * pxPerHz;
      const halfW = (slot.widthHz * pxPerHz) / 2;
      const xLeft = x - halfW;
      const xRight = x + halfW;
      if (xRight < 0 || xLeft > widthPx) continue;
      if (showWidth && height > top) {
        const bandHalf = Math.max(1, halfW);
        const fillLeft = Math.max(0, x - bandHalf);
        const fillRight = Math.min(widthPx, x + bandHalf);
        if (fillRight > fillLeft) {
          ctx.globalAlpha = slot.active ? .28 : .14;
          ctx.fillStyle = slot.color;
          ctx.fillRect(fillLeft, top, fillRight - fillLeft, height - top);
        }
        if (xRight - xLeft >= 4) {
          ctx.globalAlpha = slot.active ? .65 : .35;
          ctx.strokeStyle = slot.color;
          ctx.setLineDash([]);
          ctx.beginPath();
          if (xLeft >= 0 && xLeft <= widthPx) {
            ctx.moveTo(Math.round(xLeft) + .5, top);
            ctx.lineTo(Math.round(xLeft) + .5, height);
          }
          if (xRight >= 0 && xRight <= widthPx) {
            ctx.moveTo(Math.round(xRight) + .5, top);
            ctx.lineTo(Math.round(xRight) + .5, height);
          }
          ctx.stroke();
        }
      }
      if (x < 0 || x > widthPx) continue;
      ctx.globalAlpha = slot.active ? 1 : .58;
      ctx.strokeStyle = ctx.fillStyle = slot.color;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + .5, top);
      ctx.lineTo(Math.round(x) + .5, height);
      ctx.stroke();
      const labelRight = x <= widthPx - 21;
      ctx.textAlign = labelRight ? 'left' : 'right';
      ctx.fillText(slot.name, x + (labelRight ? 3 : -3), height - 3 - i * 12);
    }
    ctx.restore();
  }

  function setWidth(slot, width) {
    const next = Math.max(minWidthHz, Math.min(maxWidthHz, Math.round(width)));
    const changed = next !== slot.widthHz;
    slot.widthHz = next;
    slot.width.value = next;
    if (changed) refreshSpectrum();
  }

  function bindHoldStepper(button, onStep) {
    let holdDelay = 0;
    let holdRepeat = 0;

    const stopHold = () => {
      clearTimeout(holdDelay);
      clearInterval(holdRepeat);
      holdDelay = holdRepeat = 0;
    };

    button.addEventListener('pointerdown', event => {
      if (button.disabled || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
      event.preventDefault();
      stopHold();
      try { button.setPointerCapture?.(event.pointerId); } catch {}
      onStep(0);
      let ticks = 0;
      holdDelay = setTimeout(() => {
        holdRepeat = setInterval(() => {
          if (settings.hidden || slotList.hidden || button.disabled) {
            stopHold();
            return;
          }
          ticks++;
          onStep(ticks);
        }, 60);
      }, 350);
    });
    button.addEventListener('contextmenu', event => event.preventDefault());
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      button.addEventListener(type, stopHold);
    }
    button.addEventListener('click', event => {
      event.preventDefault();
      if (!button.disabled && event.detail === 0) onStep(0);
    });
  }

  for (const slot of slots) {
    slot.button.addEventListener('click', () => {
      arm(armed === slot ? null : slot);
    });
    slot.frequency.addEventListener('change', () => {
      const hz = Math.round(slot.frequency.valueAsNumber * 1000);
      if (!slot.frequency.value) setFrequency(slot, null);
      else if (Number.isSafeInteger(hz) && hz >= 0) setFrequency(slot, hz);
      else slot.frequency.value = slot.rfHz === null ? '' : (slot.rfHz / 1000).toFixed(3);
    });
    for (const stepper of slot.freqSteppers) {
      const direction = Number(stepper.dataset.notchFreqStep);
      bindHoldStepper(stepper, ticks => {
        if (slot.rfHz === null) return;
        const stepHz = ticks >= 25 ? 10 : ticks >= 9 ? 5 : 1;
        setFrequency(slot, Math.max(0, slot.rfHz + direction * stepHz));
      });
    }
    slot.width.addEventListener('input', () => {
      if (slot.width.validity.badInput) return;
      const width = slot.width.valueAsNumber;
      if (!Number.isFinite(width) || width < minWidthHz || width > maxWidthHz) return;
      const next = Math.round(width);
      if (next !== slot.widthHz) {
        slot.widthHz = next;
        refreshSpectrum();
      }
    });
    slot.width.addEventListener('change', () => {
      const width = slot.width.valueAsNumber;
      if (Number.isFinite(width)) setWidth(slot, width);
      else slot.width.value = slot.widthHz;
    });
    for (const stepper of slot.row.querySelectorAll('[data-notch-width-step]')) {
      const direction = Number(stepper.dataset.notchWidthStep);
      bindHoldStepper(stepper, ticks => {
        setWidth(slot, slot.widthHz + direction * (ticks >= 12 ? 5 : 1));
      });
    }
    slot.clear.addEventListener('click', () => {
      setFrequency(slot, null);
      slot.frequency.focus();
    });
  }

  settingsButton.addEventListener('click', () => {
    showSettings(settings.hidden);
    if (!settings.hidden) {
      settings.scrollIntoView({block: 'nearest', inline: 'nearest'});
      closeSettings.focus({preventScroll: true});
    }
  });
  closeSettings.addEventListener('click', () => {
    showSettings(false);
    settingsButton.focus({preventScroll: true});
  });
  power.addEventListener('change', () => {
    enabled = powerOn.checked;
    if (!enabled) arm(null);
    updateSettings();
    refreshSpectrum();
  });
  settings.addEventListener('keydown', event => {
    if (event.target.tagName !== 'INPUT' || event.key === 'Escape') return;
    event.stopPropagation();
    if (event.key === 'Enter') event.target.blur();
  });
  receiverPanel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || armed === null) return;
    event.preventDefault();
    event.stopPropagation();
    const button = armed.button;
    arm(null);
    button.focus({preventScroll: true});
  });
  mode.addEventListener('change', syncMode);

  window.ka9qNotches = {
    syncMode, drawMarkers, pick,
    isArmed: () => armed !== null,
    updateReceiver(report) {
      const changed = Object.entries(report).some(([key, value]) => value !== null && receiver[key] !== value);
      if (!changed) return;
      for (const [key, value] of Object.entries(report)) {
        if (value !== null) receiver[key] = value;
      }
      if (updateSettings()) refreshSpectrum();
    },
    resetReceiver() {
      receiver = {};
      banks = new WeakMap();
      sampleRate = Infinity;
      if (updateSettings()) refreshSpectrum();
    },
    filter(samples, player, timestamp, sequence) {
      const rate = Number(player.option.sampleRate);
      const channels = Number(player.option.channels);
      const source = enabled && isSupportedMode() ? receiver : null;
      let bank = banks.get(player);
      if (!bank && (!source || slots.every(slot => slot.rfHz === null))) return;
      if (!Number.isFinite(rate) || rate <= 2 * maxWidthHz || !Number.isInteger(channels) || channels < 1) return;
      if (!bank) {
        bank = new NotchBank(rate, channels, slots.length);
        banks.set(player, bank);
      }
      if (sampleRate !== rate) {
        sampleRate = rate;
        if (updateSettings()) refreshSpectrum();
      }
      bank.process(samples, slots, source, timestamp, sequence);
    }
  };
  syncMode();
  updateSettings();
})();
