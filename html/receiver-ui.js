(() => {
  'use strict';

  const receiver = document.getElementById('receiver');
  const canvas = document.getElementById('waterfall');
  const display = canvas.parentElement;
  const spectrumSplitter = document.getElementById('spectrum-splitter');
  const fullscreenToggle = document.getElementById('fullscreen-toggle');
  const portraitFullscreenToggle = document.getElementById('portrait-fullscreen-toggle');
  const fullscreenHelp = document.getElementById('fullscreen-help');
  fullscreenHelp.append(document.querySelector('#help-shortcuts ul').cloneNode(true));
  const consoleFrame = document.getElementById('receiver-panels');
  const receiverConsole = consoleFrame.querySelector('.console');
  const controlDeck = receiverConsole.querySelector('.control-deck');
  const frequencyInput = document.getElementById('freq');
  const frequencyGuides = document.querySelector('.frequency-guides');
  const frequencyText = document.createElement('canvas').getContext('2d');
  const portraitPhone = matchMedia('(max-width: 600px) and (orientation: portrait)');
  const phoneLandscape = matchMedia('(orientation: landscape) and (max-height: 540px) and (max-width: 1100px)');
  const darkMode = document.getElementById('dark-mode');
  const disableScreensaver = document.getElementById('disable-screensaver');
  const screensaverStatus = document.getElementById('screensaver-status');

  darkMode.checked = document.documentElement.classList.contains('dark-mode');
  darkMode.addEventListener('change', () => {
    document.documentElement.classList.toggle('dark-mode', darkMode.checked);
    try { localStorage.setItem('darkMode', String(darkMode.checked)); } catch {}
  });

  if (disableScreensaver) {
    const SCREENSAVER_KEY = 'disableScreensaver';
    // Minimal 16x16 Constrained Baseline H.264 2-second silent MP4 for browsers/HTTP without Screen Wake Lock API.
    const WAKE_VIDEO_SRC =
      'data:video/mp4;base64,' +
      'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAabWRhdAAAAAVliISTgAAAAAVliISTgAAAAnJtb292AAAAcm12aGQAAAAAAAA' +
      'AAAAAAAAAAAPoAAAH0AABAAAAAAEAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAA' +
      'AAAAAAAAAAAAAAAAAAAAAAAAACAAAB+HRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAH0AAAAAAAAAAAAAAAAAAAAAAAAQAAA' +
      'AAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAAZRtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAAPoAAAH0FXEAAAA' +
      'AAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAE/bWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmY' +
      'AAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAA/3N0YmwAAACDc3RzZAAAAAAAAAABAAAAc2F2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAA' +
      'AAAAAAEAAQAEgAAABIAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY//8AAAAdYXZjQwFCwAr/4QAGZ0LACt3EA' +
      'QAEaM44gAAAABhzdHRzAAAAAAAAAAEAAAACAAAD6AAAABhzdHNzAAAAAAAAAAIAAAABAAAAAgAAABxzdHNjAAAAAAAAAAEAAAABAAAAAgAAA' +
      'AEAAAAUc3RzegAAAAAAAAAJAAAAAgAAABRzdGNvAAAAAAAAAAEAAAAo';

    let wakeLockSentinel = null;
    let wakeVideo = null;
    let wakeLockGen = 0;
    let gestureRetryAttached = false;

    const setScreensaverStatus = text => {
      if (screensaverStatus) screensaverStatus.textContent = text;
    };

    const detachGestureRetry = () => {
      if (!gestureRetryAttached) return;
      gestureRetryAttached = false;
      document.removeEventListener('pointerdown', onUserGestureRetry, true);
      document.removeEventListener('keydown', onUserGestureRetry, true);
    };

    const attachGestureRetry = () => {
      if (gestureRetryAttached) return;
      gestureRetryAttached = true;
      document.addEventListener('pointerdown', onUserGestureRetry, { capture: true, passive: true });
      document.addEventListener('keydown', onUserGestureRetry, { capture: true, passive: true });
    };

    const stopFallbackVideo = () => {
      if (wakeVideo && !wakeVideo.paused) {
        try { wakeVideo.pause(); } catch {}
      }
    };

    const ensureWakeVideo = () => {
      if (wakeVideo) return wakeVideo;
      const video = document.createElement('video');
      video.muted = true;
      video.defaultMuted = true;
      video.loop = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      video.setAttribute('aria-hidden', 'true');
      video.tabIndex = -1;
      if ('disableRemotePlayback' in video) video.disableRemotePlayback = true;
      video.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.001;pointer-events:none;z-index:-1;';
      video.src = WAKE_VIDEO_SRC;
      document.body.appendChild(video);
      wakeVideo = video;
      return video;
    };

    const releaseWakeLock = async () => {
      wakeLockGen += 1;
      detachGestureRetry();
      stopFallbackVideo();
      const sentinel = wakeLockSentinel;
      wakeLockSentinel = null;
      if (sentinel) {
        try { await sentinel.release(); } catch {}
      }
      setScreensaverStatus('');
    };

    const acquireWakeLock = async () => {
      const gen = ++wakeLockGen;
      detachGestureRetry();
      if (!disableScreensaver.checked) {
        setScreensaverStatus('');
        return;
      }
      if (document.visibilityState === 'hidden') {
        stopFallbackVideo();
        return;
      }

      // 1. Prefer standard Screen Wake Lock API (desktop & mobile in secure contexts).
      if ('wakeLock' in navigator && typeof navigator.wakeLock?.request === 'function') {
        if (wakeLockSentinel && !wakeLockSentinel.released) {
          setScreensaverStatus('Active (Wake Lock)');
          return;
        }
        try {
          const sentinel = await navigator.wakeLock.request('screen');
          if (gen !== wakeLockGen || !disableScreensaver.checked) {
            try { await sentinel.release(); } catch {}
            return;
          }
          stopFallbackVideo();
          wakeLockSentinel = sentinel;
          setScreensaverStatus('Active (Wake Lock)');
          sentinel.addEventListener('release', () => {
            if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
            if (!disableScreensaver.checked) {
              setScreensaverStatus('');
            } else if (document.visibilityState === 'hidden') {
              setScreensaverStatus('Paused in background');
            }
          });
          return;
        } catch {
          if (gen !== wakeLockGen || !disableScreensaver.checked) return;
        }
      }

      // 2. Fallback to silent looping video (works over plain HTTP LAN and older browsers).
      try {
        const video = ensureWakeVideo();
        if (video.paused) await video.play();
        if (gen !== wakeLockGen || !disableScreensaver.checked) {
          stopFallbackVideo();
          return;
        }
        setScreensaverStatus('Active (media fallback)');
      } catch {
        if (gen !== wakeLockGen || !disableScreensaver.checked) return;
        setScreensaverStatus('Click or tap page to activate');
        attachGestureRetry();
      }
    };

    function onUserGestureRetry() {
      detachGestureRetry();
      if (disableScreensaver.checked && document.visibilityState === 'visible') {
        acquireWakeLock();
      }
    }

    document.addEventListener('visibilitychange', () => {
      if (!disableScreensaver.checked) return;
      if (document.visibilityState === 'visible') {
        acquireWakeLock();
      } else {
        stopFallbackVideo();
        setScreensaverStatus('Paused in background');
      }
    });

    disableScreensaver.addEventListener('change', () => {
      try { localStorage.setItem(SCREENSAVER_KEY, String(disableScreensaver.checked)); } catch {}
      if (disableScreensaver.checked) acquireWakeLock();
      else releaseWakeLock();
    });

    try {
      if (localStorage.getItem(SCREENSAVER_KEY) === 'true') {
        disableScreensaver.checked = true;
        acquireWakeLock();
      }
    } catch {}
  }

  const pauseSpectrumHidden = document.getElementById('pause-spectrum-hidden');
  if (pauseSpectrumHidden) {
    const PAUSE_HIDDEN_KEY = 'pauseSpectrumWhenHidden';
    const syncVisibilityPause = () => {
      if (typeof spectrum !== 'undefined' && spectrum?.setAutoPausedByVisibility) {
        spectrum.setAutoPausedByVisibility(pauseSpectrumHidden.checked && document.visibilityState === 'hidden');
      }
    };
    try {
      pauseSpectrumHidden.checked = localStorage.getItem(PAUSE_HIDDEN_KEY) === 'true';
    } catch {}
    pauseSpectrumHidden.addEventListener('change', () => {
      try { localStorage.setItem(PAUSE_HIDDEN_KEY, String(pauseSpectrumHidden.checked)); } catch {}
      syncVisibilityPause();
    });
    document.addEventListener('visibilitychange', syncVisibilityPause);
    syncVisibilityPause();
  }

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

  function closeDialogsBehindRotateScreen() {
    if (!portraitPhone.matches || fullscreenView) return;
    for (const dialog of receiver.querySelectorAll('dialog[open]')) dialog.close();
  }

  function setFullscreenView(view) {
    if (view === fullscreenView) return;
    fullscreenView = view;
    if (spectrum) spectrum.fullscreen = view === 'graphs';
    if (view) receiver.dataset.fullscreenView = view;
    else delete receiver.dataset.fullscreenView;
    document.documentElement.classList.toggle('receiver-fullscreen', Boolean(view));
    fullscreenToggle.textContent = { graphs: 'Show panels', panels: 'Show help', help: 'Exit fullscreen' }[view] ?? 'Fullscreen';
    fullscreenHelp.hidden = view !== 'help';
    if (view === 'panels') consoleFrame.scrollTop = 0;
    fitPhoneConsole();
    if (view === 'graphs') {
      canvas.focus({ preventScroll: true });
    } else if (view === 'panels') {
      fullscreenToggle.focus({ preventScroll: true });
    } else if (view === 'help') {
      fullscreenHelp.scrollTop = 0;
      fullscreenHelp.focus({ preventScroll: true });
    } else {
      if (spectrum?.paused) spectrum.togglePaused();
      closeDialogsBehindRotateScreen();
      const returnFocus = fullscreenPreviousFocus?.getClientRects().length
        ? fullscreenPreviousFocus : (portraitPhone.matches ? portraitFullscreenToggle : fullscreenToggle);
      returnFocus?.focus({ preventScroll: true });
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
    if (fullscreenPending) return;
    if (fullscreenView === 'graphs') {
      setFullscreenView('panels');
      return;
    }
    if (fullscreenView === 'panels') {
      setFullscreenView('help');
      return;
    }

    fullscreenPending = true;
    try {
      if (fullscreenView === 'help') {
        await exitReceiverFullscreen();
        return;
      }

      fullscreenPreviousFocus = document.activeElement;
      setFullscreenView('graphs');
      if (document.fullscreenEnabled && receiver.requestFullscreen) {
        try {
          await receiver.requestFullscreen({ navigationUI: 'hide' });
        } catch {
          // The same views can fill the browser viewport if native fullscreen is unavailable.
        }
      }
    } finally {
      fullscreenPending = false;
    }
  }

  fullscreenToggle.addEventListener('click', cycleFullscreenView);
  portraitFullscreenToggle?.addEventListener('click', cycleFullscreenView);
  receiver.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement !== receiver) setFullscreenView(null);
  });
  document.addEventListener('keydown', (event) => {
    if (document.querySelector('dialog[open]:not(.modeless-dialog)')) return;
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

  const dockedPanelSyncers = [];
  function syncDockedPanels() {
    for (const sync of dockedPanelSyncers) sync();
  }

  function fitPhoneConsole() {
    display.style.removeProperty('--phone-waterfall-height');
    if (fullscreenView === 'graphs' || fullscreenView === 'help') return;
    if (!phoneLandscape.matches) {
      receiverConsole.style.removeProperty('--phone-fit');
      syncDockedPanels();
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

    if (fullscreenPanels) {
      syncDockedPanels();
      return;
    }

    // Fill the first screen with the graph and panels. The footer follows below.
    const baseWaterfall = Number.parseFloat(getComputedStyle(display).getPropertyValue('--phone-waterfall-height'));
    const deckBottom = controlDeck.getBoundingClientRect().bottom + window.scrollY;
    const waterfallHeight = Math.max(12, Math.floor(baseWaterfall + height - deckBottom));
    display.style.setProperty('--phone-waterfall-height', `${waterfallHeight}px`);
    syncDockedPanels();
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
    document.querySelectorAll('.scrolling-dialog[open]:not(.modeless-dialog)').forEach(placeDeckDialog);
  }

  let topFloatingZ = 40;
  const bringToFront = el => {
    if (!el) return;
    topFloatingZ += 1;
    el.style.zIndex = String(topFloatingZ);
  };

  const movableDialogs = new Map();

  function makeMovableDialog(dialog, { storageKey, defaultWidth, defaultHeight }) {
    if (!dialog) return;
    const header = dialog.querySelector('.dialog-header');
    let drag = null;
    let lastApplied = { w: 0, h: 0 };

    const getViewport = () => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const viewport = window.visualViewport;
      const vh = viewport?.scale === 1 ? Math.min(window.innerHeight, viewport.height) : window.innerHeight;
      return { vw, vh };
    };

    const applyRect = (left, top, width, height) => {
      const w = Math.round(width);
      const h = Math.round(height);
      dialog.style.left = `${Math.round(left)}px`;
      dialog.style.top = `${Math.round(top)}px`;
      dialog.style.width = `${w}px`;
      dialog.style.height = `${h}px`;
      lastApplied = { w, h };
    };

    const clampRect = (left, top, width, height) => {
      const { vw, vh } = getViewport();
      const maxW = Math.max(240, vw - 16);
      const maxH = Math.max(176, vh - 16);
      const minW = Math.min(288, maxW);
      const minH = Math.min(176, maxH);
      const w = Math.min(Math.max(minW, width), maxW);
      const h = Math.min(Math.max(minH, height), maxH);
      const minLeft = Math.min(8, -(w - 100));
      const maxLeft = Math.max(8, vw - Math.min(w, 120) - 8);
      return {
        left: Math.min(Math.max(minLeft, left), maxLeft),
        top: Math.min(Math.max(8, top), Math.max(8, vh - 48)),
        width: w,
        height: h
      };
    };

    const saveRect = () => {
      if (!dialog.open) return;
      const rect = dialog.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 100) return;
      try {
        localStorage.setItem(storageKey, JSON.stringify({
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }));
      } catch {}
    };

    const placeDefault = () => {
      const { vw, vh } = getViewport();
      const consoleBounds = receiverConsole.getBoundingClientRect();
      const deckTop = controlDeck.getBoundingClientRect().top;
      const maxW = Math.max(240, vw - 16);
      const maxH = Math.max(176, vh - 16);
      const deckW = consoleBounds.width > 0 ? consoleBounds.width : maxW;
      const deckH = consoleBounds.bottom - deckTop;
      const w = Math.min(defaultWidth, deckW, maxW);
      const h = Math.min(Math.max(defaultHeight, deckH > 176 ? deckH : 0), maxH);
      const rawLeft = consoleBounds.width > 0
        ? consoleBounds.left + (consoleBounds.width - w) / 2
        : (vw - w) / 2;
      const left = Math.min(Math.max(8, rawLeft), Math.max(8, vw - w - 8));
      const rawTop = deckTop > 8 ? deckTop : (vh - h) / 2;
      const top = Math.min(Math.max(8, rawTop), Math.max(8, vh - h - 8));
      applyRect(left, top, w, h);
    };

    const clampOpen = () => {
      if (!dialog.open) return;
      const rect = dialog.getBoundingClientRect();
      const next = clampRect(rect.left, rect.top, rect.width, rect.height);
      applyRect(next.left, next.top, next.width, next.height);
    };

    const placeOnOpen = () => {
      let saved = null;
      try {
        const raw = localStorage.getItem(storageKey);
        if (raw) saved = JSON.parse(raw);
      } catch {}
      if (saved && Number.isFinite(saved.width) && Number.isFinite(saved.height) &&
          Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        const next = clampRect(saved.left, saved.top, saved.width, saved.height);
        dialog.dataset.userPlaced = '1';
        applyRect(next.left, next.top, next.width, next.height);
        return;
      }
      delete dialog.dataset.userPlaced;
      placeDefault();
    };

    dialog.addEventListener('pointerdown', () => bringToFront(dialog));

    if (header) {
      header.addEventListener('pointerdown', event => {
        if (event.button !== 0 && event.pointerType === 'mouse') return;
        if (event.target.closest('button, a, input, select, textarea')) return;
        const rect = dialog.getBoundingClientRect();
        drag = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          origLeft: rect.left,
          origTop: rect.top,
          width: rect.width
        };
        bringToFront(dialog);
        try { header.setPointerCapture(event.pointerId); } catch {}
        event.preventDefault();
      });
      header.addEventListener('pointermove', event => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const { vw, vh } = getViewport();
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        const minLeft = Math.min(8, -(drag.width - 100));
        const maxLeft = Math.max(8, vw - 100);
        const nextLeft = Math.min(Math.max(minLeft, drag.origLeft + dx), maxLeft);
        const nextTop = Math.min(Math.max(8, drag.origTop + dy), Math.max(8, vh - 48));
        dialog.style.left = `${Math.round(nextLeft)}px`;
        dialog.style.top = `${Math.round(nextTop)}px`;
        dialog.dataset.userPlaced = '1';
      });
      const endDrag = event => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        try { header.releasePointerCapture(event.pointerId); } catch {}
        drag = null;
        saveRect();
      };
      header.addEventListener('pointerup', endDrag);
      header.addEventListener('pointercancel', endDrag);
    }

    new ResizeObserver(() => {
      if (!dialog.open || drag) return;
      const rect = dialog.getBoundingClientRect();
      const rw = Math.round(rect.width);
      const rh = Math.round(rect.height);
      if (rw < 100 || rh < 100) return;
      if (rw !== lastApplied.w || rh !== lastApplied.h) {
        lastApplied = { w: rw, h: rh };
        dialog.dataset.userPlaced = '1';
        saveRect();
      }
    }).observe(dialog);

    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dialog.close();
      }
      event.stopPropagation();
    });

    const handleViewportResize = () => {
      if (!dialog.open) return;
      if (dialog.dataset.userPlaced === '1') clampOpen();
      else placeDefault();
    };
    window.addEventListener('resize', handleViewportResize, { passive: true });
    window.visualViewport?.addEventListener('resize', () => {
      if (window.visualViewport.scale === 1 && !document.activeElement?.matches('input, textarea')) {
        handleViewportResize();
      }
    }, { passive: true });

    movableDialogs.set(dialog.id, {
      open: () => {
        const wasOpen = dialog.open;
        if (!wasOpen) {
          dialog.show();
          placeOnOpen();
          const scroller = dialog.querySelector('.dialog-scroll');
          if (scroller) {
            scroller.scrollTop = 0;
            scroller.focus({ preventScroll: true });
          }
        } else {
          clampOpen();
        }
        bringToFront(dialog);
      }
    });
  }

  makeMovableDialog(document.getElementById('parametrics'), {
    storageKey: 'parametricsDialogRect',
    defaultWidth: 920,
    defaultHeight: 460
  });
  makeMovableDialog(document.getElementById('optionsDialog'), {
    storageKey: 'optionsDialogRect',
    defaultWidth: 1040,
    defaultHeight: 520
  });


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
      const movable = movableDialogs.get(button.dataset.dialog);
      if (movable) {
        movable.open();
        return;
      }
      const dialog = document.getElementById(button.dataset.dialog);
      if (!dialog.open) dialog.showModal();
      placeDeckDialog(dialog);
      dialog.querySelector('.dialog-scroll').scrollTop = 0;
    });
  }

  try { localStorage.removeItem('decoderTranscriptRect'); } catch {}

  // Modeless, movable floating panels, including the dockable CW and HFDL decoders.
  function makeMovableFixedPanel(panel, handleSelector, anchorSelector, storageKey, isPopover, options = {}) {
    if (!panel) return;
    const handle = panel.querySelector(handleSelector);
    if (!handle) return;
    const resizable = Boolean(options.resizable);
    const sessionOnly = Boolean(options.sessionOnly);
    const keepInView = Boolean(options.keepInView);
    const dockButton = options.dockButtonSelector ? panel.querySelector(options.dockButtonSelector) : null;
    const panelLabel = options.panelLabel || panel.querySelector('.panel-title')?.textContent || 'Panel';
    const minWidth = options.minWidth ?? 176;
    const minHeight = options.minHeight ?? 192;
    let lastApplied = { w: 0, h: 0 };
    let sessionSaved = null;

    if (sessionOnly && storageKey) {
      try { localStorage.removeItem(storageKey); } catch {}
    }

    const isVisible = () => isPopover
      ? (typeof panel.showPopover === 'function' ? panel.matches(':popover-open') : !panel.hidden)
      : !panel.hidden;

    const getViewport = () => {
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const viewport = window.visualViewport;
      const vh = viewport?.scale === 1 ? Math.min(window.innerHeight, viewport.height) : window.innerHeight;
      return { vw, vh };
    };

    const getAnchorRect = () => {
      if (!anchorSelector) return null;
      const anchor = document.querySelector(anchorSelector);
      const r = anchor ? anchor.getBoundingClientRect() : null;
      return (r && r.width > 0 && r.height > 0) ? r : null;
    };

    const clampPos = (left, top, width, height) => {
      const { vw, vh } = getViewport();
      const minLeft = keepInView ? 8 : Math.min(8, -(width - 100));
      const maxLeft = Math.max(8, keepInView ? vw - width - 8 : vw - 100);
      const maxTop = Math.max(8, keepInView ? vh - height - 8 : vh - 48);
      return {
        left: Math.round(Math.min(Math.max(minLeft, left), maxLeft)),
        top: Math.round(Math.min(Math.max(8, top), maxTop))
      };
    };

    const clampSize = (width, height) => {
      const { vw, vh } = getViewport();
      const maxW = Math.max(160, vw - 16);
      const maxH = Math.max(176, vh - 16);
      const minW = Math.min(minWidth, maxW);
      const minH = Math.min(minHeight, maxH);
      return {
        width: Math.round(Math.min(Math.max(minW, width), maxW)),
        height: Math.round(Math.min(Math.max(minH, height), maxH))
      };
    };

    const readSavedState = () => {
      if (sessionOnly) return sessionSaved;
      if (!storageKey) return null;
      try {
        const raw = localStorage.getItem(storageKey);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    };

    const clearSavedState = () => {
      sessionSaved = null;
      if (!sessionOnly && storageKey) {
        try { localStorage.removeItem(storageKey); } catch {}
      }
    };

    const savePanelState = () => {
      if (!isVisible()) return;
      const rect = panel.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 100) return;
      const data = { left: Math.round(rect.left), top: Math.round(rect.top) };
      if (resizable) {
        data.width = Math.round(rect.width);
        data.height = Math.round(rect.height);
      }
      if (sessionOnly) {
        sessionSaved = data;
        return;
      }
      if (!storageKey) return;
      try {
        localStorage.setItem(storageKey, JSON.stringify(data));
      } catch {}
    };

    const updateDockButton = () => {
      if (!dockButton) return;
      const undocked = panel.dataset.moved === '1';
      dockButton.title = undocked
        ? `Dock ${panelLabel} back over Channel Memory`
        : `Undock and expand ${panelLabel} to large centered view`;
      dockButton.setAttribute('aria-label', undocked
        ? `Dock ${panelLabel} over Channel Memory`
        : `Undock and expand ${panelLabel}`);
    };

    const setMoved = moved => {
      if (moved) panel.dataset.moved = '1';
      else delete panel.dataset.moved;
      updateDockButton();
    };

    const placeDocked = () => {
      const { vw, vh } = getViewport();
      const anchorRect = getAnchorRect();
      const scroller = panel.querySelector('.decoder-transcript');
      const atBottom = scroller && (scroller.scrollHeight - scroller.scrollTop <= scroller.clientHeight + 8);
      setMoved(false);
      if ((dockButton || options.dockBelow) && anchorRect && !isPopover) {
        let w = Math.round(anchorRect.width);
        let h = Math.round(anchorRect.height);
        let pos = { left: Math.round(anchorRect.left), top: Math.round(anchorRect.top) };
        if (options.dockBelow) {
          let bottom = Math.min(anchorRect.bottom - 5, vh - 8);
          let top = Math.max(8, anchorRect.top + 5);
          for (const element of document.querySelectorAll(options.dockBelow)) {
            const rect = element.getBoundingClientRect();
            if (rect.height > 0) top = Math.max(top, rect.bottom + 5);
          }
          const room = bottom - top;
          const preferredHeight = Math.min(options.dockHeight, vh - 16);
          w = Math.round(Math.min(Math.max(minWidth, anchorRect.width - 10), vw - 16));
          h = Math.round(Math.min(preferredHeight, Math.max(minHeight, room)));
          let left = anchorRect.left + (anchorRect.width - w) / 2;
          if (room < h) {
            // Short layouts can dock beside the meter or use the available space above or below it.
            h = Math.round(preferredHeight);
            const side = anchorRect.left >= w + 14 ? anchorRect.left - w - 6
              : vw - anchorRect.right >= w + 14 ? anchorRect.right + 6 : null;
            if (side !== null) {
              left = side;
              const avoid = options.dockAvoid && document.querySelector(options.dockAvoid)?.getBoundingClientRect();
              if (avoid?.height > 0 && left < avoid.right + 5 && left + w > avoid.left - 5 &&
                  bottom > avoid.top - 5 && bottom - h < avoid.bottom + 5) {
                const above = Math.max(0, Math.floor(avoid.top - 13));
                const below = Math.max(0, Math.floor(vh - avoid.bottom - 13));
                if (above >= h || above >= below) bottom = Math.max(8, Math.floor(avoid.top - 5));
                else bottom = vh - 8;
                h = Math.max(1, Math.min(h, Math.max(above, below)));
              }
            } else {
              const above = Math.max(0, anchorRect.top - 13);
              const below = Math.max(0, vh - 8 - top);
              bottom = below >= above ? vh - 8 : Math.max(8, anchorRect.top - 5);
              h = Math.round(Math.max(1, Math.min(h, Math.max(above, below))));
            }
          }
          pos = clampPos(left, bottom - h, w, h);
        }
        panel.style.width = `${w}px`;
        panel.style.height = `${h}px`;
        panel.style.left = `${pos.left}px`;
        panel.style.top = `${pos.top}px`;
        lastApplied = { w, h };
        if (atBottom) scroller.scrollTop = scroller.scrollHeight;
        return;
      }
      const naturalSize = isPopover && !anchorRect ? panel.getBoundingClientRect() : null;
      const width = anchorRect ? Math.min(Math.max(anchorRect.width, 190), vw - 16) : naturalSize?.width ?? Math.min(280, vw - 16);
      const height = anchorRect ? Math.min(Math.max(anchorRect.height, 180), vh - 16) : naturalSize?.height ?? Math.min(320, vh - 16);
      if (!isPopover) {
        const w = Math.round(width);
        const h = Math.round(height);
        panel.style.width = `${w}px`;
        panel.style.height = `${h}px`;
        lastApplied = { w, h };
      }
      const pos = anchorRect
        ? clampPos(anchorRect.left, anchorRect.top, width, height)
        : clampPos((vw - width) / 2, (vh - height) / 2, width, height);
      panel.style.left = `${pos.left}px`;
      panel.style.top = `${pos.top}px`;
      if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    };

    const expandCentered = () => {
      const { vw, vh } = getViewport();
      const scroller = panel.querySelector('.decoder-transcript');
      const atBottom = scroller && (scroller.scrollHeight - scroller.scrollTop <= scroller.clientHeight + 8);
      const consoleBounds = receiverConsole.getBoundingClientRect();
      const baseW = consoleBounds.width > 0 ? Math.min(vw, consoleBounds.width) : vw;
      const clamped = clampSize(baseW * 0.8, vh * 0.8);
      const left = Math.max(8, Math.round((vw - clamped.width) / 2));
      const top = Math.max(8, Math.round((vh - clamped.height) / 2));
      setMoved(true);
      panel.style.width = `${clamped.width}px`;
      panel.style.height = `${clamped.height}px`;
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      lastApplied = { w: clamped.width, h: clamped.height };
      if (atBottom) scroller.scrollTop = scroller.scrollHeight;
      savePanelState();
    };

    const placePanel = () => {
      const saved = readSavedState();
      if (!saved || !Number.isFinite(saved.left) || !Number.isFinite(saved.top)) {
        placeDocked();
        return;
      }
      const { vw, vh } = getViewport();
      const anchorRect = getAnchorRect();
      const naturalSize = isPopover && !anchorRect ? panel.getBoundingClientRect() : null;
      let width = anchorRect
        ? Math.min(Math.max(anchorRect.width, resizable ? minWidth : 190), vw - 16)
        : naturalSize?.width ?? Math.min(280, vw - 16);
      let height = anchorRect
        ? Math.min(Math.max(anchorRect.height, resizable ? minHeight : 180), vh - 16)
        : naturalSize?.height ?? Math.min(320, vh - 16);
      if (resizable && Number.isFinite(saved.width) && Number.isFinite(saved.height)) {
        const clamped = clampSize(saved.width, saved.height);
        width = clamped.width;
        height = clamped.height;
      }
      setMoved(true);
      if (!isPopover) {
        const w = Math.round(width);
        const h = Math.round(height);
        panel.style.width = `${w}px`;
        panel.style.height = `${h}px`;
        lastApplied = { w, h };
      }
      const pos = clampPos(saved.left, saved.top, width, height);
      panel.style.left = `${pos.left}px`;
      panel.style.top = `${pos.top}px`;
    };

    if (dockButton) {
      updateDockButton();
      dockButton.addEventListener('click', () => {
        if (panel.dataset.moved === '1') {
          clearSavedState();
          placeDocked();
        } else {
          expandCentered();
        }
        bringToFront(panel);
      });
    }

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
        width: rect.width,
        height: rect.height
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
        drag.width,
        drag.height
      );
      panel.style.left = `${pos.left}px`;
      panel.style.top = `${pos.top}px`;
      setMoved(true);
    });
    const endDrag = event => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      try { handle.releasePointerCapture(event.pointerId); } catch {}
      drag = null;
      savePanelState();
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);

    if (resizable) {
      new ResizeObserver(() => {
        if (!isVisible() || drag) return;
        const rect = panel.getBoundingClientRect();
        const rw = Math.round(rect.width);
        const rh = Math.round(rect.height);
        if (rw < 100 || rh < 100) return;
        if (rw !== lastApplied.w || rh !== lastApplied.h) {
          lastApplied = { w: rw, h: rh };
          setMoved(true);
          savePanelState();
        }
      }).observe(panel);
    }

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

    const syncDockedOnScroll = () => {
      if (isVisible() && panel.dataset.moved !== '1') placeDocked();
    };
    dockedPanelSyncers.push(syncDockedOnScroll);
    window.addEventListener('scroll', syncDockedOnScroll, { passive: true });
    consoleFrame.addEventListener('scroll', syncDockedOnScroll, { passive: true });

    window.addEventListener('resize', () => {
      if (!isVisible()) return;
      if (panel.dataset.moved === '1') {
        const rect = panel.getBoundingClientRect();
        let w = rect.width;
        if (resizable) {
          const clamped = clampSize(rect.width, rect.height);
          w = clamped.width;
          panel.style.width = `${clamped.width}px`;
          panel.style.height = `${clamped.height}px`;
          lastApplied = { w: clamped.width, h: clamped.height };
        }
        const pos = clampPos(rect.left, rect.top, w, rect.height);
        panel.style.left = `${pos.left}px`;
        panel.style.top = `${pos.top}px`;
      } else {
        placeDocked();
      }
    });
  }

  makeMovableFixedPanel(document.getElementById('cw-decode-panel'), '.cw-decode-heading', '.memory-panel-slot', 'cwPanelRect', false, {
    resizable: true,
    sessionOnly: true,
    dockButtonSelector: '#cw-decode-dock',
    panelLabel: 'CW Decoder',
    minWidth: 176,
    minHeight: 192
  });
  makeMovableFixedPanel(document.getElementById('hfdl-decode-panel'), '.cw-decode-heading', '.memory-panel-slot', 'hfdlPanelPos', false, {
    resizable: true,
    sessionOnly: true,
    dockButtonSelector: '#hfdl-decode-dock',
    panelLabel: 'HFDL Decoder',
    minWidth: 176,
    minHeight: 192
  });
  makeMovableFixedPanel(document.getElementById('freedv-decode-panel'), '.cw-decode-heading', '.meter-panel-slot', null, false, {
    resizable: true,
    keepInView: true,
    dockBelow: '#sMeter, #signal-power-meter',
    dockAvoid: '#volume_control',
    dockHeight: 116,
    minWidth: 166,
    minHeight: 96
  });
  makeMovableFixedPanel(document.getElementById('rf-notch-settings'), '.rf-notch-heading', '.meter-panel-slot', 'notchPanelPos', false);
  makeMovableFixedPanel(document.getElementById('sq_controls'), '.squelch-heading', '.meter-panel', 'sqPanelPos', true);
  makeMovableFixedPanel(document.getElementById('nb_controls'), '.squelch-heading', '.meter-panel', 'nbPanelPos', true);
  makeMovableFixedPanel(document.getElementById('agc-controls'), '.squelch-heading', null, 'agcPanelPos', true, { keepInView: true });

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
  portraitPhone.addEventListener('change', closeDialogsBehindRotateScreen);

  fitPhoneConsole();
})();
