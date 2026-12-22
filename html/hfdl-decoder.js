(() => {
  'use strict';

  const byId = id => document.getElementById(id);
  const chooser = byId('decoder-select');
  const panel = byId('hfdl-decode-panel');
  const memories = byId('memories_box');
  const close = byId('hfdl-decode-close');
  const status = byId('hfdl-decode-status');
  const frequency = byId('hfdl-decode-frequency');
  const transcript = byId('hfdl-transcript');
  const save = byId('hfdl-save-text');
  const clear = byId('hfdl-clear-text');
  const transcriptLimit = 120000;
  let selectedHz = 0;
  let responseTimeout = 0;

  function setStatus(text) {
    clearTimeout(responseTimeout);
    status.textContent = text;
  }

  function start() {
    if (panel.hidden) return;
    setStatus('Starting HFDL…');
    if (sendHfdlCommand(`START:${selectedHz}`)) {
      responseTimeout = setTimeout(() => setStatus('The server did not respond to the HFDL request.'), 5000);
    } else {
      setStatus('Waiting for the receiver connection.');
    }
  }

  function show(open, restoreFocus = true) {
    if (panel.hidden === !open) return;
    panel.hidden = !open;
    memories.inert = open;
    panel.parentElement.classList.toggle('is-decoding', open);

    if (open) {
      selectedHz = Math.round(frequencyHz);
      frequency.textContent = `${(selectedHz / 1000).toFixed(3)} kHz`;
      start();
      close.focus({preventScroll: true});
    } else {
      sendHfdlCommand('STOP');
      setStatus('');
      if (chooser.value === 'hfdl') chooser.value = '';
      if (restoreFocus) chooser.focus({preventScroll: true});
    }
  }

  function append(text) {
    const scrollAtEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 5;
    transcript.value = (transcript.value + text).slice(-transcriptLimit);
    if (scrollAtEnd) transcript.scrollTop = transcript.scrollHeight;
    save.disabled = clear.disabled = !transcript.value;
  }

  chooser.addEventListener('change', () => {
    const selected = chooser.value;
    if (selected !== 'hfdl') show(false, false);
    window.ka9qCwDecoder?.show(selected === 'cw', false);
    if (selected === 'hfdl') show(true);
  });
  close.addEventListener('click', () => show(false));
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
    link.download = `ka9q-hfdl-${time}Z.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  });

  window.ka9qHfdl = {
    start,
    disconnected() {
      if (!panel.hidden) setStatus('Receiver disconnected.');
    },
    receive(message) {
      if (panel.hidden) return;
      if (message.startsWith('H:TEXT:')) append(message.slice(7));
      if (message.startsWith('H:STATUS:')) setStatus(message.slice(9));
    }
  };
})();
