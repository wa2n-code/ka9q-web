(() => {
  'use strict';

  const byId = id => document.getElementById(id);
  const toggle = byId('hfdl-decoder-button');
  const panel = byId('hfdl-decode-panel');
  const close = byId('hfdl-decode-close');
  const status = byId('hfdl-decode-status');
  const frequency = byId('hfdl-decode-frequency');
  const transcript = byId('hfdl-transcript');
  const save = byId('hfdl-save-text');
  const copy = byId('hfdl-copy-text');
  const clear = byId('hfdl-clear-text');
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
    setStatus('Starting HFDL…');
    if (sendHfdlCommand(`START:${selectedHz}`)) {
      responseTimeout = setTimeout(() => setStatus('The server did not respond to the HFDL request.'), 5000);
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
    retuneTimer = setTimeout(() => {
      sendHfdlCommand('STOP');
      start();
    }, 180);
  }

  function show(open, restoreFocus = true) {
    if (panel.hidden === !open) return;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));

    if (open) {
      setFrequency(frequencyHz);
      start();
      close.focus({preventScroll: true});
    } else {
      clearTimeout(retuneTimer);
      sendHfdlCommand('STOP');
      setStatus('');
      if (restoreFocus) toggle.focus({preventScroll: true});
    }
  }

  function append(text) {
    const {selectionStart, selectionEnd, selectionDirection, scrollTop} = transcript;
    const scrollAtEnd = transcript.scrollHeight - scrollTop - transcript.clientHeight <= 5;
    const selecting = document.activeElement === transcript && selectionStart !== selectionEnd;
    const value = transcript.value + text;
    const discarded = Math.max(0, value.length - transcriptLimit);
    transcript.value = value.slice(discarded);
    if (selecting) transcript.setSelectionRange(Math.max(0, selectionStart - discarded),
      Math.max(0, selectionEnd - discarded), selectionDirection);
    transcript.scrollTop = scrollAtEnd && !selecting ? transcript.scrollHeight : scrollTop;
    const empty = !transcript.value;
    save.disabled = clear.disabled = empty;
    if (copy) copy.disabled = empty;
  }

  toggle.addEventListener('click', () => {
    if (panel.hidden) window.ka9qCwDecoder?.show(false, false);
    show(panel.hidden);
  });
  close.addEventListener('click', () => show(false));
  panel.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape') show(false);
  });
  clear.addEventListener('click', () => {
    transcript.value = '';
    save.disabled = clear.disabled = true;
    if (copy) copy.disabled = true;
    transcript.focus({preventScroll: true});
  });
  if (copy) {
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(transcript.value);
      } catch {
        transcript.select();
        document.execCommand('copy');
      }
    });
  }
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
    start, show, updateFrequency,
    disconnected() {
      clearTimeout(retuneTimer);
      if (!panel.hidden) setStatus('Receiver disconnected.');
    },
    receive(message) {
      if (panel.hidden) return;
      if (message.startsWith('H:TEXT:')) append(message.slice(7));
      if (message.startsWith('H:STATUS:')) setStatus(message.slice(9));
    }
  };
})();
