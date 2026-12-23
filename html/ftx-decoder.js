(() => {
  'use strict';

  const byId = id => document.getElementById(id);
  const toggle = byId('ftx-decoder-button');
  const panel = byId('ftx-decode-panel');
  const memories = byId('memories_box');
  const close = byId('ftx-decode-close');
  const mode = byId('ftx-decode-mode');
  const status = byId('ftx-decode-status');
  const frequency = byId('ftx-decode-frequency');
  const transcript = byId('ftx-transcript');
  const save = byId('ftx-save-text');
  const clear = byId('ftx-clear-text');
  const transcriptLimit = 120000;
  let selectedHz = 0;
  let responseTimeout = 0;
  let retuneTimer = 0;

  function setStatus(text) {
    clearTimeout(responseTimeout);
    status.textContent = text;
  }

  function start() {
    clearTimeout(retuneTimer);
    if (panel.hidden) return;
    setStatus(`Starting FT${mode.value}…`);
    if (sendFtxCommand(`START:${mode.value}:${selectedHz}`)) {
      responseTimeout = setTimeout(() => setStatus('The server did not respond to the FT4/FT8 request.'), 5000);
    } else {
      setStatus('Waiting for the receiver connection.');
    }
  }

  function setFrequency(hz) {
    selectedHz = Math.round(hz);
    frequency.textContent = `${(selectedHz / 1000).toFixed(3)} kHz`;
  }

  function updateFrequency(hz) {
    if (panel.hidden || Math.round(hz) === selectedHz) return;
    setFrequency(hz);
    setStatus('Retuning…');
    clearTimeout(retuneTimer);
    retuneTimer = setTimeout(start, 180);
  }

  function show(open, restoreFocus = true) {
    if (panel.hidden === !open) return;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    memories.inert = open;
    panel.parentElement.classList.toggle('is-decoding', open);
    if (open) {
      setFrequency(frequencyHz);
      start();
      close.focus({preventScroll: true});
    } else {
      clearTimeout(retuneTimer);
      sendFtxCommand('STOP');
      setStatus('');
      if (restoreFocus) toggle.focus({preventScroll: true});
    }
  }

  function append(text) {
    const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 5;
    transcript.value = (transcript.value + text).slice(-transcriptLimit);
    if (atEnd) transcript.scrollTop = transcript.scrollHeight;
    save.disabled = clear.disabled = !transcript.value;
  }

  toggle.addEventListener('click', () => {
    if (panel.hidden) {
      window.ka9qCwDecoder?.show(false, false);
      window.ka9qHfdl?.show(false, false);
    }
    show(panel.hidden);
  });
  close.addEventListener('click', () => show(false));
  mode.addEventListener('change', start);
  panel.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape') show(false);
  });
  clear.addEventListener('click', () => {
    transcript.value = '';
    save.disabled = clear.disabled = true;
  });
  save.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([transcript.value], {type: 'text/plain;charset=utf-8'}));
    const link = document.createElement('a');
    const time = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
    link.href = url;
    link.download = `ka9q-ft4-ft8-${time}Z.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  });

  window.ka9qFtx = {
    start, show, updateFrequency,
    disconnected() {
      clearTimeout(retuneTimer);
      if (!panel.hidden) setStatus('Receiver disconnected.');
    },
    receive(message) {
      if (panel.hidden) return;
      const textPrefix = `J:TEXT:${mode.value}:`;
      const statusPrefix = `J:STATUS:${mode.value}:`;
      if (message.startsWith(textPrefix)) append(message.slice(textPrefix.length));
      if (message.startsWith(statusPrefix)) setStatus(message.slice(statusPrefix.length));
    }
  };
})();
