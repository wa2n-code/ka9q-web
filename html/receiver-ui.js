(() => {
  'use strict';

  const receiver = document.getElementById('receiver');
  const canvas = document.getElementById('waterfall');
  const display = canvas.parentElement;
  const spectrumSplitter = document.getElementById('spectrum-splitter');
  const fullscreenToggle = document.getElementById('fullscreen-toggle');
  const consoleFrame = document.getElementById('receiver-panels');
  const receiverConsole = consoleFrame.querySelector('.console');
  const controlDeck = receiverConsole.querySelector('.control-deck');
  const frequencyInput = document.getElementById('freq');
  const frequencyGuides = document.querySelector('.frequency-guides');
  const frequencyText = document.createElement('canvas').getContext('2d');
  const portraitPhone = matchMedia('(max-width: 600px) and (orientation: portrait)');
  const phoneLandscape = matchMedia('(orientation: landscape) and (max-height: 540px) and (max-width: 1100px)');
  const darkMode = document.getElementById('dark-mode');

  darkMode.checked = document.documentElement.classList.contains('dark-mode');
  darkMode.addEventListener('change', () => {
    document.documentElement.classList.toggle('dark-mode', darkMode.checked);
    try { localStorage.setItem('darkMode', String(darkMode.checked)); } catch {}
  });

  const touchDragButtons = document.querySelectorAll('#touch-drag-mode button');
  for (const button of touchDragButtons) {
    button.addEventListener('click', () => {
      canvas.dataset.touchDragMode = button.value;
      for (const option of touchDragButtons) option.setAttribute('aria-pressed', String(option === button));
    });
  }

  let fullscreenView = null;
  let fullscreenPending = false;
  let fullscreenPreviousFocus;
  let splitDrag;
  let splitFrame = 0;
  let frequencyDigits = [];
  let frequencyPointerX = null;
  let highlightedFrequencyDigit;

  canvas.addEventListener('spectrumlayoutchange', ({ detail }) => {
    const { spectrumHeight, graphHeight } = detail;
    spectrumSplitter.hidden = graphHeight < 1;
    if (spectrumSplitter.hidden) return;
    const percent = Math.round(spectrumHeight * 100 / graphHeight);
    spectrumSplitter.style.setProperty('--spectrum-split-y', `${spectrumHeight}px`);
    spectrumSplitter.setAttribute('aria-valuenow', String(percent));
    spectrumSplitter.setAttribute('aria-valuetext', `${percent}% spectrum, ${100 - percent}% waterfall`);
  });

  function resizeSpectrum(spectrumHeight) {
    if (!spectrum || canvas.height < 1) return;
    const clampedHeight = Math.max(0, Math.min(canvas.height, spectrumHeight));
    const percent = Math.round(spectrum.getSpectrumPercentForHeight(canvas.height, clampedHeight) * 10) / 10;
    if (percent !== spectrum.spectrumPercent) spectrum.setSpectrumPercent(percent);
  }

  function applySplitDrag() {
    splitFrame = 0;
    const bounds = canvas.getBoundingClientRect();
    if (bounds.height) resizeSpectrum((splitDrag.y - splitDrag.offset - bounds.top) * canvas.height / bounds.height);
  }

  spectrumSplitter.addEventListener('pointerdown', (event) => {
    if (splitDrag || !event.isPrimary || event.button !== 0 || !spectrum) return;
    const { top, height } = spectrumSplitter.getBoundingClientRect();
    splitDrag = { id: event.pointerId, y: event.clientY, offset: event.clientY - top - height / 2 };
    spectrumSplitter.setPointerCapture(event.pointerId);
    spectrumSplitter.focus({ preventScroll: true });
    event.preventDefault();
  });

  spectrumSplitter.addEventListener('pointermove', (event) => {
    if (splitDrag?.id !== event.pointerId) return;
    splitDrag.y = event.clientY;
    if (!splitFrame) splitFrame = requestAnimationFrame(applySplitDrag);
  });

  function finishSplitDrag(event) {
    if (splitDrag?.id !== event.pointerId) return;
    cancelAnimationFrame(splitFrame);
    splitFrame = 0;
    if (event.type === 'pointerup') {
      splitDrag.y = event.clientY;
      applySplitDrag();
    }
    splitDrag = undefined;
  }

  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    spectrumSplitter.addEventListener(event, finishSplitDrag);
  }

  spectrumSplitter.addEventListener('keydown', (event) => {
    if (!spectrum) return;
    const step = canvas.height * spectrum.spectrumPercentStep / 100;
    const requested = {
      ArrowUp: spectrum.spectrumHeight - step,
      ArrowDown: spectrum.spectrumHeight + step,
      Home: 0,
      End: canvas.height
    }[event.key];
    if (requested === undefined) return;
    event.preventDefault();
    resizeSpectrum(requested);
  });

  function findFrequencyDigit(clientX) {
    const box = frequencyInput.getBoundingClientRect();
    if (box.width === 0) return;
    const x = (clientX - box.left) * frequencyInput.offsetWidth / box.width;
    return frequencyDigits.find(({ left, right }) => x >= left && x < right);
  }

  function highlightFrequencyDigit() {
    const next = frequencyPointerX === null ? undefined : findFrequencyDigit(frequencyPointerX)?.guide;
    if (next === highlightedFrequencyDigit) return;
    highlightedFrequencyDigit?.classList.remove('is-hovered');
    next?.classList.add('is-hovered');
    highlightedFrequencyDigit = next;
  }

  function positionFrequencyGuides() {
    const text = frequencyInput.value;
    frequencyDigits = [];
    if (/^\d+(?:\.\d{0,3})?$/.test(text) && frequencyInput.clientWidth) {
      const style = getComputedStyle(frequencyInput);
      frequencyText.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const digitsWidth = frequencyText.measureText(text).width;
      const leftPadding = Number.parseFloat(style.paddingLeft);
      const contentWidth = frequencyInput.clientWidth - leftPadding - Number.parseFloat(style.paddingRight);
      const availableSpacing = Math.max(0, (contentWidth - digitsWidth) / text.length);
      frequencyInput.style.setProperty('--available-digit-spacing', `${availableSpacing}px`);
      const spacing = Number.parseFloat(style.letterSpacing) || 0;
      const textWidth = digitsWidth + text.length * spacing;
      const centeredPadding = Math.max(0, (contentWidth - textWidth) / 2);
      const origin = Number.parseFloat(style.borderLeftWidth) + leftPadding + centeredPadding - frequencyInput.scrollLeft;
      const decimal = text.includes('.') ? text.indexOf('.') : text.length;
      const boundary = (index) => {
        const halfGap = index > 0 && index < text.length ? spacing / 2 : 0;
        return origin + frequencyText.measureText(text.slice(0, index)).width + index * spacing - halfGap;
      };

      for (const [index, character] of [...text].entries()) {
        if (character === '.') continue;
        const left = boundary(index);
        const right = boundary(index + 1);
        const place = index < decimal ? decimal - index - 1 : decimal - index;
        const guide = document.createElement('span');
        guide.className = 'frequency-digit';
        guide.style.insetInlineStart = `${left}px`;
        guide.style.inlineSize = `${right - left}px`;
        frequencyDigits.push({ left, right, incrementHz: 10 ** (place + 3), guide });
      }
    }
    frequencyGuides.replaceChildren(...frequencyDigits.map(({ guide }) => guide));
    highlightFrequencyDigit();
  }

  frequencyInput.addEventListener('input', positionFrequencyGuides);
  frequencyInput.addEventListener('scroll', positionFrequencyGuides, { passive: true });
  frequencyInput.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    frequencyPointerX = event.clientX;
    highlightFrequencyDigit();
  });
  frequencyInput.addEventListener('pointerleave', () => {
    frequencyPointerX = null;
    highlightFrequencyDigit();
  });
  frequencyInput.addEventListener('wheel', (event) => {
    if (!event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.ctrlKey) return;
    const digit = findFrequencyDigit(event.clientX);
    if (!digit) return;
    event.preventDefault();
    frequencyPointerX = event.clientX;
    const currentHz = Math.round(Number(frequencyInput.value) * 1000);
    const nextHz = currentHz - Math.sign(event.deltaY) * digit.incrementHz;
    if (!spectrum || !spectrum.checkFrequencyIsValid(nextHz)) return;
    setFrequencyReadout((nextHz / 1000).toFixed(3));
    setFrequencyW(event);
  }, { passive: false });

  function setFullscreenView(view) {
    if (view === fullscreenView) return;
    fullscreenView = view;
    if (spectrum) spectrum.fullscreen = view === 'graphs';
    if (view) receiver.dataset.fullscreenView = view;
    else delete receiver.dataset.fullscreenView;
    document.documentElement.classList.toggle('receiver-fullscreen', Boolean(view));
    fullscreenToggle.textContent = { graphs: 'Show panels', panels: 'Exit fullscreen' }[view] ?? 'Fullscreen';
    if (view === 'panels') consoleFrame.scrollTop = 0;
    fitPhoneConsole();
    if (view === 'graphs') {
      canvas.focus({ preventScroll: true });
    } else if (view === 'panels') {
      fullscreenToggle.focus({ preventScroll: true });
    } else {
      if (spectrum?.paused) spectrum.togglePaused();
      fullscreenPreviousFocus?.focus({ preventScroll: true });
    }
  }

  async function exitReceiverFullscreen() {
    if (document.fullscreenElement === receiver) {
      try {
        await document.exitFullscreen();
      } catch {
        return;
      }
    }
    setFullscreenView(null);
  }

  async function cycleFullscreenView() {
    if (fullscreenPending || portraitPhone.matches) return;
    if (fullscreenView === 'graphs') {
      setFullscreenView('panels');
      return;
    }

    fullscreenPending = true;
    try {
      if (fullscreenView === 'panels') {
        await exitReceiverFullscreen();
        return;
      }

      fullscreenPreviousFocus = document.activeElement;
      if (document.fullscreenEnabled && receiver.requestFullscreen) {
        try {
          await receiver.requestFullscreen({ navigationUI: 'hide' });
        } catch {
          // The same views can fill the browser viewport if native fullscreen is unavailable.
        }
      }

      if (portraitPhone.matches) await exitReceiverFullscreen();
      else setFullscreenView('graphs');
    } finally {
      fullscreenPending = false;
    }
  }

  fullscreenToggle.addEventListener('click', cycleFullscreenView);
  receiver.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement !== receiver) setFullscreenView(null);
  });
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape' && fullscreenView && !document.fullscreenElement) {
      event.preventDefault();
      exitReceiverFullscreen();
      return;
    }
    if (event.key.toLowerCase() !== 'f' || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
        document.activeElement?.closest('input, select, textarea, [contenteditable]')) return;
    event.preventDefault();
    cycleFullscreenView();
  });

  function fitPhoneConsole() {
    display.style.removeProperty('--phone-waterfall-height');
    if (fullscreenView === 'graphs') return;
    if (!phoneLandscape.matches) {
      receiverConsole.style.removeProperty('--phone-fit');
      return;
    }

    // Leave very small screens scrollable instead of shrinking the buttons further.
    const minimumScale = .74;
    const frameStyle = getComputedStyle(consoleFrame);
    const paddingX = Number.parseFloat(frameStyle.paddingLeft) + Number.parseFloat(frameStyle.paddingRight);
    const width = consoleFrame.clientWidth - paddingX;
    const widthScale = Math.max(minimumScale, Math.min(1, width / 726));
    receiverConsole.style.setProperty('--phone-fit', widthScale);

    const fullscreenPanels = fullscreenView === 'panels';
    const bounds = (fullscreenPanels ? receiverConsole : controlDeck).getBoundingClientRect();
    const viewport = window.visualViewport;
    const height = viewport?.scale === 1 ? Math.min(window.innerHeight, viewport.height) : window.innerHeight;
    const availableHeight = fullscreenPanels
      ? consoleFrame.clientHeight - Number.parseFloat(frameStyle.paddingBottom)
      : height - bounds.top - window.scrollY;
    const heightScale = widthScale * availableHeight / Math.max(1, bounds.height);
    const scale = Math.max(minimumScale, Math.min(widthScale, heightScale));
    receiverConsole.style.setProperty('--phone-fit', Math.floor(scale * 1000) / 1000);

    if (fullscreenPanels) return;

    // Fill the first screen with the graph and panels. The footer follows below.
    const baseWaterfall = Number.parseFloat(getComputedStyle(display).getPropertyValue('--phone-waterfall-height'));
    const deckBottom = controlDeck.getBoundingClientRect().bottom + window.scrollY;
    const waterfallHeight = Math.max(12, Math.floor(baseWaterfall + height - deckBottom));
    display.style.setProperty('--phone-waterfall-height', `${waterfallHeight}px`);
  }

  function placeDeckDialog(dialog) {
    const consoleBounds = receiverConsole.getBoundingClientRect();
    const deckTop = controlDeck.getBoundingClientRect().top;
    const viewportWidth = document.documentElement.clientWidth;
    const viewport = window.visualViewport;
    const viewportHeight = viewport?.scale === 1 ? Math.min(window.innerHeight, viewport.height) : window.innerHeight;
    const width = Math.min(consoleBounds.width, viewportWidth);
    const height = Math.min(consoleBounds.bottom - deckTop, viewportHeight);
    const left = Math.max(0, Math.min(consoleBounds.left, viewportWidth - width));
    const top = Math.max(0, Math.min(deckTop, viewportHeight - height));
    dialog.style.setProperty('--deck-dialog-left', `${left}px`);
    dialog.style.setProperty('--deck-dialog-top', `${top}px`);
    dialog.style.setProperty('--deck-dialog-width', `${width}px`);
    dialog.style.setProperty('--deck-dialog-height', `${height}px`);
  }

  function placeOpenDialogs() {
    document.querySelectorAll('.scrolling-dialog[open]').forEach(placeDeckDialog);
  }


  frequencyInput.addEventListener('frequencyreadoutchange', positionFrequencyGuides);
  frequencyInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    setFrequencyW(event);
  });

  for (const button of document.querySelectorAll('[data-filter-step]')) {
    const input = document.getElementById(button.getAttribute('aria-controls'));
    button.addEventListener('click', () => nudgeFilterEdge(input, Number(button.dataset.filterStep)));
  }

  for (const button of document.querySelectorAll('[data-dialog]')) {
    button.addEventListener('click', () => {
      const dialog = document.getElementById(button.dataset.dialog);
      dialog.showModal();
      placeDeckDialog(dialog);
      dialog.querySelector('.dialog-scroll').scrollTop = 0;
    });
  }

  const transcriptDialog = document.getElementById('decoder-transcript-dialog');
  const transcriptTitle = document.getElementById('decoder-transcript-title');
  const transcriptHeader = transcriptDialog?.querySelector('.cw-decode-heading');
  const TRANSCRIPT_RECT_KEY = 'decoderTranscriptRect';
  let expandedTranscript;
  let transcriptDrag = null;
  const decoderPanelObserver = new MutationObserver(() => {
    if (expandedTranscript?.panel.hidden) transcriptDialog.close();
  });

  const clampTranscriptRect = () => {
    if (!transcriptDialog || !transcriptDialog.open) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = Math.max(240, vw - 16);
    const maxH = Math.max(160, vh - 16);
    const rect = transcriptDialog.getBoundingClientRect();
    const w = Math.min(Math.max(240, rect.width), maxW);
    const h = Math.min(Math.max(160, rect.height), maxH);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, vw - Math.min(w, 120) - 8));
    const top = Math.min(Math.max(8, rect.top), Math.max(8, vh - 48));
    transcriptDialog.style.width = `${Math.round(w)}px`;
    transcriptDialog.style.height = `${Math.round(h)}px`;
    transcriptDialog.style.left = `${Math.round(left)}px`;
    transcriptDialog.style.top = `${Math.round(top)}px`;
  };

  const saveTranscriptRect = () => {
    if (!transcriptDialog || !transcriptDialog.open) return;
    const rect = transcriptDialog.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 100) return;
    try {
      localStorage.setItem(TRANSCRIPT_RECT_KEY, JSON.stringify({
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }));
    } catch {}
  };

  const restoreOrCenterTranscriptRect = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let saved = null;
    try {
      const raw = localStorage.getItem(TRANSCRIPT_RECT_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch {}
    if (saved && Number.isFinite(saved.width) && Number.isFinite(saved.height) &&
        Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      transcriptDialog.style.width = `${Math.round(saved.width)}px`;
      transcriptDialog.style.height = `${Math.round(saved.height)}px`;
      transcriptDialog.style.left = `${Math.round(saved.left)}px`;
      transcriptDialog.style.top = `${Math.round(saved.top)}px`;
      clampTranscriptRect();
      return;
    }
    const defW = Math.min(832, Math.max(260, vw - 32));
    const defH = Math.min(480, Math.max(200, vh - 48));
    transcriptDialog.style.width = `${Math.round(defW)}px`;
    transcriptDialog.style.height = `${Math.round(defH)}px`;
    transcriptDialog.style.left = `${Math.round((vw - defW) / 2)}px`;
    transcriptDialog.style.top = `${Math.round(Math.max(16, (vh - defH) / 2))}px`;
  };

  if (transcriptHeader) {
    transcriptHeader.addEventListener('pointerdown', event => {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      if (event.target.closest('button, a, input, select, textarea')) return;
      const rect = transcriptDialog.getBoundingClientRect();
      transcriptDrag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origLeft: rect.left,
        origTop: rect.top,
        width: rect.width
      };
      try { transcriptHeader.setPointerCapture(event.pointerId); } catch {}
      event.preventDefault();
    });
    transcriptHeader.addEventListener('pointermove', event => {
      if (!transcriptDrag || event.pointerId !== transcriptDrag.pointerId) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const dx = event.clientX - transcriptDrag.startX;
      const dy = event.clientY - transcriptDrag.startY;
      const minLeft = Math.min(8, -(transcriptDrag.width - 100));
      const maxLeft = Math.max(8, vw - 100);
      const nextLeft = Math.min(Math.max(minLeft, transcriptDrag.origLeft + dx), maxLeft);
      const nextTop = Math.min(Math.max(8, transcriptDrag.origTop + dy), Math.max(8, vh - 48));
      transcriptDialog.style.left = `${Math.round(nextLeft)}px`;
      transcriptDialog.style.top = `${Math.round(nextTop)}px`;
    });
    const endDrag = event => {
      if (!transcriptDrag || event.pointerId !== transcriptDrag.pointerId) return;
      try { transcriptHeader.releasePointerCapture(event.pointerId); } catch {}
      transcriptDrag = null;
      saveTranscriptRect();
    };
    transcriptHeader.addEventListener('pointerup', endDrag);
    transcriptHeader.addEventListener('pointercancel', endDrag);
  }

  if (transcriptDialog) {
    new ResizeObserver(() => {
      if (transcriptDialog.open && !transcriptDrag) saveTranscriptRect();
    }).observe(transcriptDialog);
    window.addEventListener('resize', clampTranscriptRect);
  }

  let topFloatingZ = 40;
  const bringToFront = el => {
    if (!el) return;
    topFloatingZ += 1;
    el.style.zIndex = String(topFloatingZ);
  };
  if (transcriptDialog) {
    transcriptDialog.addEventListener('pointerdown', () => bringToFront(transcriptDialog));
  }

  // Modeless, movable fixed-size floating panels (HFDL, RF Notch, Squelch, Noise Blanker).
  function makeMovableFixedPanel(panel, handleSelector, anchorSelector, storageKey, isPopover) {
    if (!panel) return;
    const handle = panel.querySelector(handleSelector);
    if (!handle) return;
    const isVisible = () => isPopover
      ? (typeof panel.showPopover === 'function' ? panel.matches(':popover-open') : !panel.hidden)
      : !panel.hidden;

    const getAnchorRect = () => {
      const anchor = document.querySelector(anchorSelector);
      const r = anchor ? anchor.getBoundingClientRect() : null;
      return (r && r.width > 0 && r.height > 0) ? r : null;
    };

    const clampPos = (left, top, width) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const minLeft = Math.min(8, -(width - 100));
      const maxLeft = Math.max(8, vw - 100);
      return {
        left: Math.round(Math.min(Math.max(minLeft, left), maxLeft)),
        top: Math.round(Math.min(Math.max(8, top), Math.max(8, vh - 48)))
      };
    };

    const placePanel = () => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;
      const anchorRect = getAnchorRect();
      const width = anchorRect ? Math.min(Math.max(anchorRect.width, 190), vw - 16) : Math.min(280, vw - 16);
      const height = anchorRect ? Math.min(Math.max(anchorRect.height, 180), vh - 16) : Math.min(320, vh - 16);
      if (!isPopover) {
        panel.style.width = `${Math.round(width)}px`;
        panel.style.height = `${Math.round(height)}px`;
      }
      let saved = null;
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) saved = JSON.parse(raw);
      } catch {}
      let pos;
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        pos = clampPos(saved.left, saved.top, width);
        panel.dataset.moved = '1';
      } else if (anchorRect) {
        pos = clampPos(anchorRect.left, anchorRect.top, width);
      } else {
        pos = clampPos((vw - width) / 2, (vh - height) / 2, width);
      }
      panel.style.left = `${pos.left}px`;
      panel.style.top = `${pos.top}px`;
    };

    let drag = null;
    panel.addEventListener('pointerdown', () => bringToFront(panel));
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      if (event.target.closest('button, a, input, select, textarea')) return;
      const rect = panel.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origLeft: rect.left,
        origTop: rect.top,
        width: rect.width
      };
      bringToFront(panel);
      try { handle.setPointerCapture(event.pointerId); } catch {}
      event.preventDefault();
    });
    handle.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const pos = clampPos(
        drag.origLeft + (event.clientX - drag.startX),
        drag.origTop + (event.clientY - drag.startY),
        drag.width
      );
      panel.style.left = `${pos.left}px`;
      panel.style.top = `${pos.top}px`;
      panel.dataset.moved = '1';
    });
    const endDrag = event => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      try { handle.releasePointerCapture(event.pointerId); } catch {}
      const rect = panel.getBoundingClientRect();
      drag = null;
      try {
        localStorage.setItem(storageKey, JSON.stringify({
          left: Math.round(rect.left),
          top: Math.round(rect.top)
        }));
      } catch {}
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);

    if (isPopover && typeof panel.showPopover === 'function') {
      panel.addEventListener('toggle', event => {
        if (event.newState === 'open') {
          placePanel();
          bringToFront(panel);
        }
      });
    } else {
      new MutationObserver(() => {
        if (!panel.hidden) {
          placePanel();
          bringToFront(panel);
        }
      }).observe(panel, {attributes: true, attributeFilter: ['hidden']});
    }

    window.addEventListener('resize', () => {
      if (!isVisible()) return;
      if (panel.dataset.moved === '1') {
        const rect = panel.getBoundingClientRect();
        const pos = clampPos(rect.left, rect.top, rect.width);
        panel.style.left = `${pos.left}px`;
        panel.style.top = `${pos.top}px`;
      } else {
        placePanel();
      }
    });
  }

  makeMovableFixedPanel(document.getElementById('hfdl-decode-panel'), '.cw-decode-heading', '.memory-panel-slot', 'hfdlPanelPos', false);
  makeMovableFixedPanel(document.getElementById('rf-notch-settings'), '.rf-notch-heading', '.meter-panel-slot', 'notchPanelPos', false);
  makeMovableFixedPanel(document.getElementById('sq_controls'), '.squelch-heading', '.meter-panel', 'sqPanelPos', true);
  makeMovableFixedPanel(document.getElementById('nb_controls'), '.squelch-heading', '.meter-panel', 'nbPanelPos', true);

  for (const transcript of document.querySelectorAll('.decoder-panel .decoder-transcript')) {
    const panel = transcript.closest('.decoder-panel');
    const actions = panel.querySelector('.cw-decode-actions');
    const hint = transcript.title;
    const description = transcript.getAttribute('aria-description');
    const expand = () => {
      if (expandedTranscript || panel.hidden) return;
      const scrollTop = transcript.scrollTop;
      const atEnd = transcript.scrollHeight - scrollTop <= transcript.clientHeight + 8;
      expandedTranscript = {panel, transcript, actions, hint, description};
      transcriptTitle.textContent = panel.querySelector('.panel-title').textContent;
      transcript.removeAttribute('title');
      transcript.removeAttribute('aria-description');
      transcriptDialog.append(transcript, actions);
      transcriptDialog.show();
      restoreOrCenterTranscriptRect();
      transcript.scrollTop = atEnd ? transcript.scrollHeight : scrollTop;
      decoderPanelObserver.observe(panel, {attributes: true, attributeFilter: ['hidden']});
    };
    transcript.addEventListener('click', expand);
    transcript.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || expandedTranscript) return;
      event.preventDefault();
      event.stopPropagation();
      expand();
    });
  }
  transcriptDialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      transcriptDialog.close();
    }
    event.stopPropagation();
  });
  transcriptDialog.addEventListener('close', () => {
    if (!expandedTranscript) return;
    saveTranscriptRect();
    const {panel, transcript, actions, hint, description} = expandedTranscript;
    decoderPanelObserver.disconnect();
    expandedTranscript = null;
    transcript.title = hint;
    transcript.setAttribute('aria-description', description);
    panel.append(transcript, actions);
    transcript.scrollTop = transcript.scrollHeight;
    if (!panel.hidden) transcript.focus({preventScroll: true});
  });

  canvas.addEventListener('keydown', (event) => spectrum?.onKeypress(event));
  new ResizeObserver(() => {
    if (!spectrum || !canvas.clientWidth || !canvas.clientHeight) return;
    if (spectrum.bin_copy?.length) spectrum.drawSpectrumWaterfall(spectrum.bin_copy, false, true, true);
    else spectrum.resize();
  }).observe(canvas);
  new ResizeObserver(positionFrequencyGuides).observe(frequencyInput);
  new ResizeObserver(fitPhoneConsole).observe(controlDeck);

  window.addEventListener('resize', () => {
    fitPhoneConsole();
    placeOpenDialogs();
  }, { passive: true });
  window.addEventListener('scroll', placeOpenDialogs, { passive: true });
  consoleFrame.addEventListener('scroll', placeOpenDialogs, { passive: true });
  window.visualViewport?.addEventListener('resize', () => {
    if (window.visualViewport.scale === 1 && !document.activeElement?.matches('input, textarea')) {
      fitPhoneConsole();
      placeOpenDialogs();
    }
  }, { passive: true });
  portraitPhone.addEventListener('change', ({ matches }) => {
    if (!matches) return;
    exitReceiverFullscreen();
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  });

  fitPhoneConsole();
})();
