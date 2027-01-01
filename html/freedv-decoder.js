(() => {
  'use strict';

  const toggle = document.getElementById('freedv-decoder-button');
  const panel = document.getElementById('freedv-decode-panel');
  const close = document.getElementById('freedv-decode-close');
  const status = document.getElementById('freedv-decode-status');
  const listen = document.getElementById('freedv-decode-listen');
  const volume = document.getElementById('volume_control');
  const modeSelect = document.getElementById('mode');
  const otherModes = Array.from(modeSelect.options).filter(option =>
    option.value !== 'usb' && option.value !== 'lsb' && !option.disabled);
  const frequency = document.getElementById('freedv-decode-frequency');
  const snr = document.getElementById('freedv-decode-snr');
  const offset = document.getElementById('freedv-decode-offset');
  const transport = document.getElementById('freedv-decode-transport');
  const playback = document.getElementById('freedv-decode-playback');
  const passbandPanel = document.getElementById('passband-panel');
  const passbandForm = document.getElementById('freedv-passband');
  const lowEdge = document.getElementById('freedv-passband-low');
  const highEdge = document.getElementById('freedv-passband-high');
  const passbandWidth = document.getElementById('freedv-passband-width');
  const passbandStatus = document.getElementById('freedv-passband-status');
  const applyPassband = document.getElementById('freedv-passband-apply');
  const integers = new Intl.NumberFormat();
  let lastPassbandInteraction = null;
  let passbandWheelTimer;
  let socket;
  let ssrc = 0;
  let timer;
  let player;
  let sideband = 'usb';
  let passband;
  let passbandEditable = false;
  let passbandTimer;
  let savedMainPassband = null;

  function send(action) {
    if (socket?.readyState === WebSocket.OPEN) socket.send('DV:' + action);
  }

  function setStatus(message) {
    if (status.textContent !== message) status.textContent = message;
  }

  function clearAudio() {
    if (!player) return;
    for (const source of player.sources) {
      source.onended = null;
      source.stop();
    }
    player.sources.clear();
    player.nextTime = 0;
    player.nextTimestamp = undefined;
  }

  function stopListening() {
    send('MUTE');
    clearAudio();
    player?.context.close().catch(() => {});
    player = undefined;
    window.syncReceiverAudioMute?.();
    listen.textContent = 'Listen';
    listen.setAttribute('aria-pressed', 'false');
    playback.textContent = '';
  }

  function readPassband(low, high) {
    if (low === '' || high === '') return null;
    const lowHz = Number(low);
    const highHz = Number(high);
    const [min, max] = sideband === 'lsb' ? [-4000, 0] : [0, 4000];
    if (Number.isInteger(lowHz) && Number.isInteger(highHz) && lowHz >= min && highHz > lowHz && highHz <= max)
      return { lowHz, highHz };
    return null;
  }

  function updatePassbandWidth() {
    const width = highEdge.valueAsNumber - lowEdge.valueAsNumber;
    passbandWidth.value = width > 0 ? integers.format(width) + ' Hz' : '—';
  }

  function showPassband() {
    if (panel.hidden) {
      window.spectrum?.setPassbandDisplay?.(null);
      return;
    }
    const [min, max] = sideband === 'lsb' ? [-4000, 0] : [0, 4000];
    lowEdge.min = min;
    lowEdge.max = max - 10;
    highEdge.min = min + 10;
    highEdge.max = max;
    lowEdge.inputMode = highEdge.inputMode = sideband === 'lsb' ? 'text' : 'numeric';
    lowEdge.valueAsNumber = passband.lowHz;
    highEdge.valueAsNumber = passband.highHz;
    highEdge.setCustomValidity('');
    updatePassbandWidth();
    window.spectrum?.setPassbandDisplay?.(passband);
  }

  function setPassbandControlState(message) {
    const disabled = !passbandEditable || passbandTimer !== undefined;
    lowEdge.disabled = highEdge.disabled = applyPassband.disabled = disabled;
    passbandStatus.textContent = message;
  }

  function finishPassbandChange(message = `FreeDV ${sideband.toUpperCase()}`) {
    clearTimeout(passbandTimer);
    passbandTimer = undefined;
    setPassbandControlState(message);
  }

  function resetChannel(reportedPassband) {
    clearAudio();
    ssrc = 0;
    frequency.textContent = '';
    snr.textContent = offset.textContent = '—';
    transport.textContent = '';
    playback.textContent = '';
    listen.disabled = true;
    passbandPanel.toggleAttribute('data-freedv', !panel.hidden);
    passbandForm.hidden = panel.hidden;
    if (reportedPassband) passband = reportedPassband;
    passbandEditable = Boolean(reportedPassband);
    passbandForm.title = '';
    showPassband();
    finishPassbandChange();
  }

  async function startListening() {
    let current;
    try {
      const context = new AudioContext();
      current = { context, sources: new Set(), nextTime: 0 };
      player = current;
      window.syncReceiverAudioMute?.();
      current.gain = context.createGain();
      current.gain.gain.value = volume.valueAsNumber;
      current.gain.connect(context.destination);
      listen.textContent = 'Stop';
      listen.setAttribute('aria-pressed', 'true');
      playback.textContent = 'Waiting for decoded speech…';
      await context.resume();
      if (current === player) send('LISTEN');
    } catch {
      if (current !== player) return;
      stopListening();
      playback.textContent = 'Audio could not start in this browser.';
    }
  }

  function startReceiver() {
    resetChannel();
    clearTimeout(timer);
    if (socket?.readyState !== WebSocket.OPEN) {
      setStatus('Waiting for the receiver connection…');
      return;
    }
    setStatus('Starting FreeDV…');
    send('START:' + sideband);
    if (player?.context.state === 'running') send('LISTEN');
    timer = setTimeout(() => setStatus('The web worker did not respond. Install the matching ka9q-web build.'), 5000);
  }

  function openPanel() {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    savedMainPassband = window.ka9qMainPassband?.getState?.() ?? null;
    sideband = modeSelect.value === 'lsb' ? 'lsb' : 'usb';
    passband = sideband === 'lsb' ? { lowHz: -2200, highHz: -800 } : { lowHz: 800, highHz: 2200 };
    for (const option of otherModes) option.disabled = true;
    window.ka9qMainPassband?.set?.(sideband, passband.lowHz, passband.highHz);
    window.syncReceiverAudioMute?.();
    window.setFreeDVSnrScale?.(true);
    close.focus({ preventScroll: true });
    startReceiver();
  }

  function closePanel() {
    panel.hidden = true;
    for (const option of otherModes) option.disabled = false;
    clearTimeout(timer);
    stopListening();
    send('STOP');
    resetChannel();
    if (savedMainPassband) {
      window.ka9qMainPassband?.set?.(savedMainPassband.mode, savedMainPassband.low, savedMainPassband.high);
      savedMainPassband = null;
    }
    window.syncReceiverAudioMute();
    window.setFreeDVSnrScale?.(false);
    toggle.setAttribute('aria-expanded', 'false');
    toggle.focus({ preventScroll: true });
  }

  window.ka9qFreeDV = {
    isOpen() {
      return !panel.hidden;
    },

    isListening() {
      return !panel.hidden && Boolean(player);
    },

    getSideband() {
      return panel.hidden ? null : sideband;
    },

    followMode(mode) {
      if (panel.hidden || mode === sideband) return;
      sideband = mode;
      passband = { lowHz: -passband.highHz, highHz: -passband.lowHz };
      resetChannel();
      if (socket?.readyState !== WebSocket.OPEN) return;
      setStatus(`Switching to ${mode.toUpperCase()}…`);
      clearTimeout(timer);
      send('MODE:' + mode);
      timer = setTimeout(() => setStatus('FreeDV did not respond to the sideband change.'), 5000);
    },

    setVolume(level) {
      if (player && Number.isFinite(level))
        player.gain.gain.setTargetAtTime(level, player.context.currentTime, 0.02);
    },

    connected(connection) {
      socket = connection;
      if (!panel.hidden) startReceiver();
    },

    disconnected() {
      socket = undefined;
      clearTimeout(timer);
      resetChannel();
      if (!panel.hidden) setStatus('Receiver disconnected. Waiting to reconnect…');
    },

    receive(message) {
      if (panel.hidden) return;
      const [, kind, first, second, synced, packets, snrDb, offsetHz] = message.split(':');
      if (kind === 'TUNE') {
        const reportedSideband = snrDb ?? 'usb';
        if (reportedSideband !== sideband) {
          if (!snrDb) {
            clearTimeout(timer);
            setStatus('Update the ka9q-web worker to use FreeDV in LSB.');
          }
          return;
        }
        clearTimeout(timer);
        const reportedPassband = readPassband(synced, packets);
        resetChannel(reportedPassband);
        if (!reportedPassband) passbandForm.title = 'Update the ka9q-web worker to adjust the FreeDV filter.';
        window.ka9qMainPassband?.set?.(sideband, passband.lowHz, passband.highHz);
        ssrc = Number(second);
        frequency.textContent = (Number(first) / 1e6).toFixed(6) + ' MHz ' + sideband.toUpperCase();
        listen.disabled = false;
        setStatus('Waiting for radio audio…');
        if (player) playback.textContent = 'Waiting for decoded speech…';
      } else if (kind === 'STATE' && Number(first) === ssrc) {
        const rate = Number(second);
        const locked = synced === '1';
        setStatus(rate ? (locked ? 'In sync' : 'Searching') : 'Waiting for radio audio…');
        snr.textContent = locked && Number.isFinite(Number(snrDb)) ? snrDb + ' dB' : '—';
        offset.textContent = locked && Number.isFinite(Number(offsetHz)) ? offsetHz + ' Hz' : '—';
        transport.textContent = rate ? integers.format(rate) + ' Hz · ' + integers.format(Number(packets)) + ' packets' : '';
        if (player && player.nextTime <= player.context.currentTime)
          playback.textContent = 'Waiting for decoded speech…';
      } else if (kind === 'EDGES' && Number(first) === ssrc) {
        const updated = readPassband(second, synced);
        if (!updated) return;
        passband = updated;
        showPassband();
        window.ka9qMainPassband?.set?.(sideband, updated.lowHz, updated.highHz);
        finishPassbandChange();
      } else if (kind === 'EDGEERROR') {
        finishPassbandChange(first);
      } else if (kind === 'WAIT' || kind === 'ERROR') {
        clearTimeout(timer);
        resetChannel();
        if (kind === 'ERROR') stopListening();
        setStatus(first);
      }
    },

    receiveAudio(view, start, length, channel, timestamp) {
      if (!player || !ssrc || channel !== ssrc || player.context.state !== 'running' || length < 2 || length % 2)
        return;
      const { context, gain, sources } = player;
      const now = context.currentTime;
      if (player.nextTime > now + 0.5) clearAudio();
      const count = length / 2;
      const buffer = context.createBuffer(1, count, 16000);
      const pcm = buffer.getChannelData(0);
      for (let index = 0; index < count; index++)
        pcm[index] = view.getInt16(start + index * 2, true) / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      sources.add(source);
      source.onended = () => sources.delete(source);
      const continuous = timestamp === player.nextTimestamp && player.nextTime >= now;
      const startTime = continuous ? player.nextTime : Math.max(now + 0.12, player.nextTime);
      source.start(startTime);
      player.nextTime = startTime + buffer.duration;
      player.nextTimestamp = (timestamp + count) >>> 0;
      playback.textContent = 'Playing decoded speech';
    }
  };

  toggle.addEventListener('click', () => {
    if (panel.hidden) openPanel();
    else closePanel();
  });
  close.addEventListener('click', closePanel);
  listen.addEventListener('click', () => {
    if (player) stopListening();
    else void startListening();
  });
  function submitPassband() {
    if (!passbandEditable || passbandTimer !== undefined || socket?.readyState !== WebSocket.OPEN) return;
    const draft = readPassband(lowEdge.valueAsNumber, highEdge.valueAsNumber);
    if (!draft) {
      highEdge.setCustomValidity(sideband === 'lsb'
        ? 'Enter ascending LSB edges between −4000 and 0 Hz.'
        : 'Enter ascending USB edges between 0 and 4000 Hz.');
      highEdge.reportValidity();
      return;
    }
    passbandTimer = setTimeout(() => finishPassbandChange('No filter response. Try Apply again.'), 3000);
    setPassbandControlState('Applying…');
    send(`EDGES:${draft.lowHz}:${draft.highHz}`);
  }

  for (const edgeInput of [lowEdge, highEdge]) {
    edgeInput.addEventListener('pointerdown', () => {
      lastPassbandInteraction = 'pointer';
    });
    const clearPointer = () => {
      setTimeout(() => {
        if (lastPassbandInteraction === 'pointer') lastPassbandInteraction = null;
      }, 0);
    };
    edgeInput.addEventListener('pointerup', clearPointer);
    edgeInput.addEventListener('pointercancel', clearPointer);
    edgeInput.addEventListener('wheel', () => {
      lastPassbandInteraction = 'pointer';
      clearTimeout(passbandWheelTimer);
      passbandWheelTimer = setTimeout(() => {
        if (lastPassbandInteraction === 'pointer') lastPassbandInteraction = null;
      }, 100);
    }, { passive: true });
    edgeInput.addEventListener('keydown', event => {
      lastPassbandInteraction = 'keyboard';
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        setTimeout(submitPassband, 0);
      }
    });
  }

  passbandForm.addEventListener('input', () => {
    highEdge.setCustomValidity('');
    updatePassbandWidth();
    if (lastPassbandInteraction === 'pointer') {
      submitPassband();
    }
  });
  passbandForm.addEventListener('submit', event => {
    event.preventDefault();
    submitPassband();
  });
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closePanel();
  });
})();
