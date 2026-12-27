(() => {
  const modes = new Set(['am', 'sam', 'usb', 'lsb', 'cwu', 'cwl']);
  const storageKey = 'receiverAgc';
  const panel = document.getElementById('agc-controls');
  const presets = document.getElementById('agc-presets');
  const manual = document.getElementById('agc-manual');
  const fields = document.getElementById('agc-manual-fields');
  const status = document.getElementById('agc-status');
  const enabled = manual.elements.namedItem('enabled');
  const presetSettings = {
    slow: { enabled: true, hang: 1.5, recovery: 6 },
    medium: { enabled: true, hang: 1.1, recovery: 20 },
    fast: { enabled: true, hang: 0.2, recovery: 50 }
  };
  // Order matches the WebSocket command. TLV numbers match radiod's status.h.
  const parameters = [
    ['gain', 68], ['headroom', 63], ['threshold', 67], ['hang', 64], ['recovery', 65]
  ].map(([name, type]) => {
    const input = manual.elements.namedItem(name);
    const min = Number(input.dataset.min ?? input.min);
    const max = Number(input.dataset.max ?? input.max);
    return { name, type, input, min, max, step: Number(input.dataset.step ?? 1) };
  });

  let connection = null;
  let mode = null;
  let modeTag;
  let actual = null;
  let saved = null;
  let pending = null;
  let nextId = 0;
  let restore = true;
  let edited = false;
  let notice = '';
  const lastAutomatic = {};

  function validValue({ min, max }, value) {
    return Number.isFinite(value) && value >= min && value <= max;
  }

  function readValue(input) {
    if (input.type === 'number') return input.valueAsNumber;
    const value = input.value.trim().replace(/^−/, '-');
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN;
  }

  function stepValue({ input, min, max, step }, direction) {
    if (input.matches(':disabled')) return;
    const entered = readValue(input);
    const current = Number.isFinite(entered) ? entered : Number(input.placeholder);
    const next = Math.max(min, Math.min(max, current + direction * step));
    input.value = String(Number(next.toFixed(6)));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function appliesTo(name, automatic) {
    return name === 'headroom' || (name === 'gain' ? !automatic : automatic);
  }

  function profile(values) {
    if (typeof values?.enabled !== 'boolean') return null;
    const settings = { enabled: values.enabled };
    for (const parameter of parameters) {
      const { name } = parameter;
      if (appliesTo(name, settings.enabled) && validValue(parameter, values[name])) settings[name] = values[name];
    }
    return settings.enabled || settings.gain !== undefined ? settings : null;
  }

  function rememberAutomatic(values) {
    // radiod reports these fields only while AGC is enabled.
    for (const parameter of parameters) {
      const { name } = parameter;
      const value = values?.[name];
      if (!appliesTo(name, false) && validValue(parameter, value)) lastAutomatic[name] = value;
    }
  }

  try {
    const stored = JSON.parse(localStorage.getItem(storageKey));
    saved = profile(stored);
    rememberAutomatic(stored?.automatic ?? stored);
  } catch {}

  function matches(settings, snapshot) {
    return settings.enabled === snapshot.enabled && parameters.every(({ name }) =>
      settings[name] === undefined || Math.abs(settings[name] - snapshot[name]) <= 0.05);
  }

  function showManualFields() {
    for (const { name, input } of parameters) {
      const applicable = appliesTo(name, enabled.value === '1');
      input.closest('.agc-field').hidden = input.disabled = !applicable;
      input.required = applicable && name === 'gain';
    }
  }

  function render() {
    const disabled = !actual || !!pending;
    presets.disabled = fields.disabled = disabled;
    let summary = 'Waiting for receiver status…';
    if (mode && !modes.has(mode)) summary = 'Available in AM, SAM, USB, LSB, CWU and CWL.';
    else if (mode && !actual) summary = 'Receiver AGC status is unavailable.';
    if (actual) {
      if (!edited) {
        enabled.value = actual.enabled ? '1' : '0';
        showManualFields();
      }
      for (const { name, input } of parameters) {
        const value = Number.isFinite(actual[name]) ? actual[name] : lastAutomatic[name];
        const placeholder = Number.isFinite(value) ? String(Number(value.toFixed(2))) : '';
        if (input.placeholder !== placeholder) input.placeholder = placeholder;
      }
      if (actual.enabled) {
        summary = 'AGC on';
        if (Number.isFinite(actual.hang) && Number.isFinite(actual.recovery)) {
          summary += ` · ${Number(actual.hang.toFixed(2))} s hang · ${Number(actual.recovery.toFixed(2))} dB/s recovery`;
        }
      } else {
        summary = Number.isFinite(actual.gain) ? `AGC off · ${Number(actual.gain.toFixed(2))} dB gain` : 'AGC off';
      }
    }
    for (const button of presets.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(!!actual && matches(presetSettings[button.dataset.agcPreset], actual)));
    }
    const message = pending ? 'Waiting for radiod to confirm…' : notice || summary;
    if (status.textContent !== message) status.textContent = message;
  }

  function finish(message = '') {
    if (pending) clearTimeout(pending.timer);
    pending = null;
    notice = message;
  }

  function apply(settings, restoring = false) {
    if (!settings || !actual || pending || connection?.readyState !== WebSocket.OPEN) return;
    const id = ++nextId;
    const values = parameters.map(({ name }) => settings[name] ?? '-');
    try {
      connection.send(['AGC', id, mode, settings.enabled ? 1 : 0, ...values].join(':'));
      const timer = setTimeout(() => {
        finish('Radiod did not confirm the AGC settings. Try applying them again.');
        render();
      }, 4000);
      pending = { settings, restoring, id, timer, mode, modeTag };
    } catch {
      finish('Could not send AGC settings.');
    }
    render();
  }

  for (const button of presets.querySelectorAll('button')) {
    button.addEventListener('click', () => apply(presetSettings[button.dataset.agcPreset]));
  }
  for (const parameter of parameters) {
    const { input } = parameter;
    for (const button of input.parentElement.querySelectorAll('[data-agc-step]')) {
      button.addEventListener('click', () => stepValue(parameter, Number(button.dataset.agcStep)));
    }
    input.addEventListener('keydown', event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      stepValue(parameter, event.key === 'ArrowUp' ? 1 : -1);
    });
  }
  manual.addEventListener('input', event => {
    edited = true;
    if (event.target instanceof HTMLInputElement) event.target.setCustomValidity('');
  });
  manual.addEventListener('reset', () => {
    for (const { input } of parameters) input.setCustomValidity('');
  });
  enabled.addEventListener('change', () => {
    showManualFields();
    if (enabled.value === '1' && actual?.enabled === false) manual.requestSubmit();
  });
  manual.addEventListener('submit', event => {
    event.preventDefault();
    if (!manual.reportValidity()) return;
    const values = { enabled: enabled.value === '1' };
    if (values.enabled && actual?.enabled === false) Object.assign(values, lastAutomatic);
    for (const parameter of parameters) {
      const { name, input, min, max } = parameter;
      if (input.disabled || (!input.required && input.value.trim() === '')) continue;
      const value = readValue(input);
      if (!validValue(parameter, value)) {
        input.setCustomValidity(`Enter a value from ${min} to ${max}.`);
        input.reportValidity();
        return;
      }
      values[name] = value;
    }
    apply(profile(values));
  });
  panel.addEventListener('toggle', event => {
    if (event.newState !== 'open') return;
    manual.reset();
    edited = false;
    render();
  });

  window.ka9qAgc = {
    connect(socket) { connection = socket; },
    disconnect() {
      connection = mode = actual = null;
      modeTag = undefined;
      restore = true;
      finish();
      render();
    },
    receiveError(message) {
      const [, id, error] = message.split(':', 3);
      if (pending?.id !== Number(id)) return;
      finish(error);
      render();
    },
    updateStatus(newMode, telemetry) {
      if (newMode !== mode || telemetry.modeTag !== modeTag) {
        notice = '';
        restore = true;
      }
      mode = newMode;
      modeTag = telemetry.modeTag;
      if (pending && mode && mode !== pending.mode) finish();
      actual = modes.has(mode) && typeof telemetry.enabled === 'boolean'
        ? { enabled: telemetry.enabled }
        : null;
      if (actual) {
        for (const { name, type } of parameters) actual[name] = telemetry[type];
        let confirmedSettings = null;
        if (pending && matches(pending.settings, actual)) {
          if (!pending.restoring) confirmedSettings = pending.settings;
          manual.reset();
          edited = false;
          finish();
          restore = false;
        } else if (pending && pending.modeTag !== modeTag) {
          // A same-mode preset reload can overwrite an in-flight AGC change.
          const { settings, restoring } = pending;
          finish();
          apply(settings, restoring);
        }
        if (restore && !pending) {
          restore = false;
          if (saved && !matches(saved, actual)) apply(saved, true);
        }
        if (!pending && actual.enabled) rememberAutomatic(actual);
        if (confirmedSettings) {
          saved = profile({ ...actual, ...confirmedSettings });
          try { localStorage.setItem(storageKey, JSON.stringify({ ...saved, automatic: lastAutomatic })); } catch {}
        }
      }
      if (panel.matches(':popover-open')) render();
    }
  };
})();
