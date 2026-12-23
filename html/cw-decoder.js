(() => {
  'use strict';

  // International Morse code, ITU-R M.1677-1.
  const morse = new Map(Object.entries({
    '.-':'A', '-...':'B', '-.-.':'C', '-..':'D', '.':'E', '..-.':'F', '--.':'G',
    '....':'H', '..':'I', '.---':'J', '-.-':'K', '.-..':'L', '--':'M', '-.':'N',
    '---':'O', '.--.':'P', '--.-':'Q', '.-.':'R', '...':'S', '-':'T', '..-':'U',
    '...-':'V', '.--':'W', '-..-':'X', '-.--':'Y', '--..':'Z', '..-..':'É',
    '-----':'0', '.----':'1', '..---':'2', '...--':'3', '....-':'4',
    '.....':'5', '-....':'6', '--...':'7', '---..':'8', '----.':'9',
    '.-.-.-':'.', '--..--':',', '---...':':', '..--..':'?', '.----.':"'",
    '-....-':'-', '-..-.':'/', '-.--.':'(', '-.--.-':')', '.-..-.':'"',
    '-...-':'=', '.-.-.':'+', '.--.-.':'@'
  }));
  const defaultDit = .060;
  const shortestDit = .025;
  const longestDit = .200;

  class MorseTiming {
    constructor(emit) {
      this.emit = emit;
      this.reset();
    }

    reset() {
      this.dit = null;
      this.startup = [];
      this.markCount = 0;
      this.keyDown = false;
      this.edge = 0;
      this.symbol = '';
      this.wordBreak = false;
    }

    update(keyDown, now) {
      const duration = now - this.edge;
      if (keyDown !== this.keyDown) {
        if (this.keyDown || this.markCount) {
          this.segment(this.keyDown, duration);
        }
        this.keyDown = keyDown;
        this.edge = now;
      } else if (!keyDown && this.markCount) {
        if (!this.dit && duration >= 1.15) this.calibrate();
        if (this.dit) this.gap(duration);
      }
    }

    segment(mark, seconds) {
      if (mark) this.markCount++;
      if (this.dit) {
        this.decode(mark, seconds);
        return;
      }
      this.startup.push({mark, seconds});
      // Short marks alone can be either dots or dashes at startup. A mix of
      // lengths and the intervening spaces normally resolves that ambiguity.
      if (this.markCount >= 4) this.calibrate();
    }

    calibrate() {
      const marks = this.startup.filter(({mark}) => mark);
      const candidates = marks.flatMap(({seconds}) => [seconds, seconds / 3]);
      const observations = this.startup.filter(({seconds}) => seconds >= .020 && seconds <= 1.4);
      let best = defaultDit;
      let bestCost = Infinity;
      for (const dit of candidates) {
        if (dit < shortestDit || dit > longestDit) continue;
        let cost = .08 * Math.log(dit / defaultDit) ** 2;
        for (const {mark, seconds} of observations) {
          const ratios = mark ? [1, 3] : [1, 3, 7];
          const error = Math.min(...ratios.map(ratio => Math.log(seconds / (dit * ratio)) ** 2));
          cost += Math.min(error, .65);
        }
        if (cost < bestCost) {
          best = dit;
          bestCost = cost;
        }
      }
      this.dit = best;
      for (const {mark, seconds} of this.startup) this.decode(mark, seconds);
      this.startup.length = 0;
    }

    decode(mark, seconds) {
      if (!mark) {
        this.gap(seconds);
        // Estimating from short spaces as well as marks offsets detector edge bias.
        if (seconds >= Math.max(shortestDit, .55 * this.dit) &&
            seconds <= Math.min(longestDit, 1.45 * this.dit)) {
          this.dit += (seconds - this.dit) * .12;
        }
        return;
      }
      const units = seconds / this.dit;
      if (units < .42) return;
      if (units > 5 || this.symbol.length === 7) {
        this.symbol = '';
        return;
      }
      const dash = units >= 1.9;
      this.symbol += dash ? '-' : '.';
      const estimate = seconds / (dash ? 3 : 1);
      if (estimate >= shortestDit && estimate <= longestDit) this.dit += (estimate - this.dit) * .14;
    }

    gap(seconds) {
      if (seconds >= 2.4 * this.dit && this.symbol) {
        this.emit((this.wordBreak ? ' ' : '') + (morse.get(this.symbol) || '?'));
        this.symbol = '';
        this.wordBreak = false;
      }
      if (seconds >= 5.4 * this.dit) this.wordBreak = true;
    }
  }

  class ToneWindow {
    constructor(size, rate) {
      this.rate = rate;
      this.values = new Float64Array(size);
      this.weights = this.values.map((_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / (size - 1)));
      this.weightSum = this.weights.reduce((sum, weight) => sum + weight, 0);
    }

    read(ring, end) {
      this.energy = 0;
      let index = (end - this.values.length + ring.length) % ring.length;
      for (let i = 0; i < this.values.length; i++) {
        const sample = ring[index] * this.weights[i];
        this.values[i] = sample;
        this.energy += sample * sample;
        if (++index === ring.length) index = 0;
      }
    }

    power(hz) {
      const coefficient = 2 * Math.cos(2 * Math.PI * hz / this.rate);
      let last = 0;
      let previous = 0;
      for (const sample of this.values) {
        const current = sample + coefficient * last - previous;
        previous = last;
        last = current;
      }
      return Math.max(0, last * last + previous * previous - coefficient * last * previous);
    }

    amplitude(power) { return 2 * Math.sqrt(power) / this.weightSum; }
    purity(power) { return this.energy ? 2 * power / (this.energy * this.values.length) : 0; }
  }

  class CWDecoder {
    constructor(sampleRate, channels, nominalPitch, autoPitch, emit) {
      // Average over each group of samples before decimating the audio for the tone detector.
      const analysisRate = Math.max(4000, (nominalPitch + 120) * 2.3);
      this.decimation = Math.max(1, Math.floor(sampleRate / analysisRate));
      this.rate = sampleRate / this.decimation;
      this.channels = channels;
      this.nominalPitch = nominalPitch;
      this.autoPitch = autoPitch;
      this.carrierPitch = null;
      this.timing = new MorseTiming(emit);
      this.slow = new ToneWindow(Math.round(this.rate * .050), this.rate);
      this.fast = new ToneWindow(Math.round(this.rate * .020), this.rate);
      this.hop = Math.round(this.rate * .005);
      this.ring = new Float64Array(Math.ceil((this.slow.values.length + this.fast.values.length) / this.hop) * this.hop);
      this.sampleCount = 0;
      this.sampleSum = 0;
      this.groupSize = 0;
      this.level = 0;
      this.keySince = 0;
      this.carrierSeen = 0;
      this.previousCandidate = null;
      this.stableFrames = 0;
      this.probes = Array.from({length: 21}, (_, i) => nominalPitch + (i - 10) * 12);
      this.probes = this.probes.filter(hz => hz >= 60 && hz < this.rate * .45);
    }

    get wpm() { return this.timing.dit ? Math.round(1.2 / this.timing.dit) : null; }
    get pitch() { return this.autoPitch ? this.carrierPitch : this.nominalPitch; }

    feed(samples) {
      for (let i = 0; i < samples.length; i += this.channels) {
        let mono = 0;
        for (let ch = 0; ch < this.channels; ch++) mono += samples[i + ch];
        this.addInput(mono / this.channels);
      }
    }

    silence(frames) {
      for (let i = 0; i < frames; i++) this.addInput(0);
    }

    addInput(sample) {
      this.sampleSum += sample;
      if (++this.groupSize < this.decimation) return;
      this.ring[this.sampleCount % this.ring.length] = this.sampleSum / this.decimation;
      this.sampleCount++;
      this.sampleSum = 0;
      this.groupSize = 0;
      if (this.sampleCount % this.hop === 0) this.analyze();
    }

    analyze() {
      const end = this.sampleCount;
      const slowHop = end % (this.hop * 2) === 0;
      if (this.carrierPitch === null && slowHop && this.acquire(end) && this.autoPitch) {
        // Replay the onset before the slower pitch detector was confident.
        const replay = Math.floor(this.slow.values.length / this.hop) * this.hop;
        for (let at = Math.max(this.hop, end - replay); at < end; at += this.hop) this.detect(at);
      }
      if (this.pitch !== null) this.detect(end);
      if (this.carrierPitch !== null) {
        if (this.autoPitch && this.timing.keyDown) this.carrierSeen = end;
        if (slowHop && (!this.autoPitch || (this.timing.keyDown && end - this.keySince >= this.slow.values.length))) {
          this.track(end);
        }
        if (end - this.carrierSeen > this.rate * 2.4) {
          this.carrierPitch = this.previousCandidate = null;
          this.stableFrames = 0;
        }
      }
    }

    acquire(end) {
      this.slow.read(this.ring, end);
      const powers = this.probes.map(hz => this.slow.power(hz));
      const strongest = powers.indexOf(Math.max(...powers));
      const power = powers[strongest];
      if (this.slow.amplitude(power) < .00015 || this.slow.purity(power) < .25) {
        this.previousCandidate = null;
        this.stableFrames = 0;
        return false;
      }
      const hz = this.probes[strongest] + this.peakOffset(powers[strongest - 1], power, powers[strongest + 1], 12);
      this.stableFrames = this.previousCandidate !== null && Math.abs(hz - this.previousCandidate) <= 14
        ? this.stableFrames + 1 : 1;
      this.previousCandidate = hz;
      if (this.stableFrames < 3) return false;
      this.carrierPitch = hz;
      this.carrierSeen = end;
      return true;
    }

    peakOffset(left, center, right, step) {
      const curvature = 2 * center - left - right;
      if (!(curvature > 0)) return 0;
      return step * Math.max(-1, Math.min(1, .5 * (right - left) / curvature));
    }

    detect(end) {
      this.fast.read(this.ring, end);
      const power = this.fast.power(this.pitch);
      const amplitude = this.fast.amplitude(power);
      const down = this.timing.keyDown;
      const key = amplitude >= Math.max(.0001, this.level * (down ? .26 : .35)) &&
        this.fast.purity(power) >= (down ? .09 : .16);
      this.level = Math.max(key ? amplitude : 0, this.level * .996);
      if (key && !down) this.keySince = end;
      this.timing.update(key, end / this.rate);
    }

    track(end) {
      this.slow.read(this.ring, end);
      const center = this.slow.power(this.carrierPitch);
      if (this.slow.amplitude(center) < .00015 || this.slow.purity(center) < .30) return;
      this.carrierSeen = end;
      const step = 15;
      const left = this.slow.power(this.carrierPitch - step);
      const right = this.slow.power(this.carrierPitch + step);
      const offset = this.peakOffset(left, center, right, step);
      this.carrierPitch = Math.max(this.nominalPitch - 120, Math.min(this.nominalPitch + 120, this.carrierPitch + .15 * offset));
    }
  }

  if (typeof module === 'object') module.exports = {CWDecoder};
  if (typeof document === 'undefined') return;

  const byId = id => document.getElementById(id);
  const panel = byId('cw-decode-panel');
  const toggle = byId('cw-decoder-button');
  const memories = byId('memories_box');
  const close = byId('cw-decode-close');
  const mode = byId('mode');
  const frequency = byId('cw-decode-frequency');
  const audio = byId('audio_button');
  const autoPitch = byId('cw-auto-pitch');
  const pitchInput = byId('cw-target-pitch');
  const output = byId('cw-transcript');
  const status = byId('cw-decode-status');
  const speed = byId('cw-decode-speed');
  const tuning = byId('cw-tuning-meter');
  const tuningMark = byId('cw-tuning-mark');
  const save = byId('cw-save-text');
  const copy = byId('cw-copy-text');
  const clear = byId('cw-clear-text');
  const pitchPreferenceKey = 'cwDecodePitchHz';
  const minPitch = Number(pitchInput.min);
  const maxPitch = Number(pitchInput.max);
  const supported = () => mode.value === 'cwu' || mode.value === 'cwl';
  const receiving = () => !panel.hidden && supported() && audio.value === 'STOP';
  const receiverPitch = () => {
    const shift = Math.abs(window.shiftHz) || 500;
    return Math.max(minPitch, Math.min(maxPitch, Math.round(shift)));
  };
  const nominalPitch = () => selectedPitch ?? receiverPitch();

  let decoder = null;
  let source = null;
  let nextTimestamp = null;
  let nextSequence = null;
  let quietTimer = 0;
  let prevMode = mode.value;
  let tunedHz = null;
  let newLine = false;
  let selectedPitch = null;
  try {
    const storedPitch = Number(window.localStorage.getItem(pitchPreferenceKey));
    if (Number.isInteger(storedPitch) && storedPitch >= minPitch && storedPitch <= maxPitch) {
      selectedPitch = storedPitch;
    }
  } catch { /* Keep the receiver pitch when browser storage is unavailable. */ }
  pitchInput.value = selectedPitch ?? '';

  function renderStatus() {
    const placeholder = String(receiverPitch());
    if (pitchInput.placeholder !== placeholder) pitchInput.placeholder = placeholder;
    let text;
    if (!supported()) text = 'Select CWU or CWL to decode.';
    else if (!receiving()) text = 'Start Audio to decode.';
    else if (!autoPitch.checked) text = `Fixed · ${nominalPitch()} Hz`;
    else if (decoder?.pitch) text = `Locked · ${Math.round(decoder.pitch / 5) * 5} Hz`;
    else text = `Searching near ${nominalPitch()} Hz`;
    if (status.textContent !== text) status.textContent = text;
    const wpm = decoder?.wpm;
    const rate = wpm ? `~${wpm} WPM` : '';
    if (speed.textContent !== rate) speed.textContent = rate;
    const carrier = decoder?.carrierPitch;
    const offset = carrier == null ? 0 : Math.round(carrier - decoder.nominalPitch);
    if (tuningMark.hidden !== (carrier == null) || Number(tuning.getAttribute('aria-valuenow')) !== offset) {
      tuningMark.hidden = carrier == null;
      tuningMark.style.left = `${((offset + 120) / 240) * 100}%`;
      tuning.setAttribute('aria-valuenow', String(offset));
      tuning.setAttribute('aria-valuetext', carrier == null ? 'No carrier' : `${offset > 0 ? '+' : ''}${offset} Hz`);
    }
  }

  function updateActions() {
    save.disabled = copy.disabled = clear.disabled = output.value.length === 0;
  }

  function append(text) {
    const atBottom = output.scrollHeight - output.scrollTop <= output.clientHeight + 8;
    const selecting = document.activeElement === output && output.selectionStart !== output.selectionEnd;
    const {selectionStart, selectionEnd, selectionDirection, scrollTop} = output;
    if (!output.value) output.value = text.trimStart();
    else output.value += newLine ? '\n' + text.trimStart() : text;
    newLine = false;
    if (selecting) output.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    output.scrollTop = atBottom && !selecting ? output.scrollHeight : scrollTop;
    updateActions();
  }

  function resetStream() {
    clearTimeout(quietTimer);
    newLine = Boolean(output.value);
    decoder = source = null;
    nextTimestamp = nextSequence = null;
    renderStatus();
  }

  function updateFrequency(hz) {
    if (panel.hidden || hz === tunedHz) return;
    tunedHz = hz;
    frequency.textContent = `${(hz / 1000).toFixed(3)} kHz`;
    resetStream();
  }

  function setSelectedPitch(pitch) {
    if (selectedPitch === pitch) return;
    selectedPitch = pitch;
    try {
      if (pitch === null) window.localStorage.removeItem(pitchPreferenceKey);
      else window.localStorage.setItem(pitchPreferenceKey, String(pitch));
    } catch { /* Keep the current pitch for this page when storage is unavailable. */ }
    resetStream();
  }

  function listen(samples, player, timestamp, sequence) {
    const rate = Number(player.option.sampleRate);
    const channels = Number(player.option.channels);
    if (!Number.isFinite(rate) || rate < 8000 || !Number.isInteger(channels) || channels < 1 || samples.length % channels) return;
    if (source !== player || decoder?.nominalPitch !== nominalPitch()) resetStream();
    if (nextTimestamp !== null && Number.isInteger(timestamp) && Number.isInteger(sequence)) {
      const frames = (timestamp - nextTimestamp) | 0;
      const packets = ((sequence - nextSequence + 0x8000) & 0xffff) - 0x8000;
      if (packets < 0) return;
      if (packets || frames < 0) resetStream();
      // A contiguous RTP sequence with a timestamp gap represents omitted audio (DTX).
      else if (frames) decoder.silence(Math.min(frames, Math.ceil(2.5 * rate)));
    }
    if (!decoder) {
      source = player;
      decoder = new CWDecoder(rate, channels, nominalPitch(), autoPitch.checked, append);
    }
    decoder.feed(samples);
    if (Number.isInteger(timestamp) && Number.isInteger(sequence)) {
      nextTimestamp = (timestamp + samples.length / channels) >>> 0;
      nextSequence = (sequence + 1) & 0xffff;
    }
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      if (!decoder || !receiving()) return;
      decoder.silence(Math.ceil(rate * 1.2));
      nextTimestamp = nextSequence = null;
      renderStatus();
      quietTimer = setTimeout(() => {
        decoder.silence(Math.ceil(rate * 1.3));
        renderStatus();
      }, 1300);
    }, 1200);
    renderStatus();
  }

  function show(open, restoreFocus = true) {
    if (panel.hidden === !open) return;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    memories.inert = open;
    panel.parentElement.classList.toggle('is-decoding', open);
    if (open) {
      updateFrequency(frequencyHz);
      close.focus({preventScroll: true});
    } else {
      tunedHz = null;
      resetStream();
      if (restoreFocus) (toggle.disabled ? mode : toggle).focus({preventScroll: true});
    }
  }

  function syncMode() {
    toggle.disabled = !supported();
    if (toggle.disabled && !panel.hidden) show(false, panel.contains(document.activeElement));
    if (prevMode !== mode.value) {
      prevMode = mode.value;
      resetStream();
    }
  }

  toggle.addEventListener('click', () => {
    if (panel.hidden) {
      window.ka9qHfdl?.show(false, false);
      window.ka9qFtx?.show(false, false);
    }
    show(panel.hidden);
  });
  close.addEventListener('click', () => show(false));
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      show(false);
    }
  });
  // Keep editing and selection shortcuts from triggering the receiver's tuning keys.
  for (const field of [pitchInput, output]) {
    field.addEventListener('keydown', event => {
      if (event.key !== 'Escape') event.stopPropagation();
      if (event.key === 'Enter' && field === pitchInput) {
        event.preventDefault();
        pitchInput.blur();
      }
    });
  }
  autoPitch.addEventListener('change', resetStream);
  pitchInput.addEventListener('input', () => {
    if (pitchInput.validity.badInput) return;
    const value = pitchInput.valueAsNumber;
    if (pitchInput.value === '') setSelectedPitch(null);
    else if (Number.isInteger(value) && value >= minPitch && value <= maxPitch) setSelectedPitch(value);
  });
  pitchInput.addEventListener('change', () => {
    const value = pitchInput.valueAsNumber;
    setSelectedPitch(Number.isFinite(value) ? Math.max(minPitch, Math.min(maxPitch, Math.round(value))) : null);
    pitchInput.value = selectedPitch ?? '';
  });
  mode.addEventListener('change', syncMode);
  clear.addEventListener('click', () => {
    output.value = '';
    resetStream();
    updateActions();
    output.focus({preventScroll: true});
  });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(output.value);
    } catch {
      output.select();
      document.execCommand('copy');
    }
  });
  save.addEventListener('click', () => {
    const file = new Blob([output.value + '\n'], {type: 'text/plain;charset=utf-8'});
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    const captureTime = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
    link.download = `ka9q-cw-${captureTime}Z.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  });

  window.ka9qCwDecoder = {
    receiving, listen, syncMode, resetStream, show, updateFrequency,
    syncAudio() {
      syncMode();
      if (!receiving() && decoder) resetStream();
      else renderStatus();
    }
  };
  syncMode();
})();
