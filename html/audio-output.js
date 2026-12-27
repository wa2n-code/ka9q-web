(() => {
  const panel = document.getElementById('external-decoder-audio');
  const controls = document.getElementById('external-audio-controls');
  const outputSelect = document.getElementById('external-audio-output');
  const chooseButton = document.getElementById('external-audio-choose');
  const status = document.getElementById('external-audio-status');
  const mediaDevices = navigator.mediaDevices;
  const systemDefault = { deviceId: '', label: 'System default' };
  const isWindows = /^Win/.test(navigator.userAgentData?.platform || navigator.platform);

  let context;
  let output = systemDefault;
  let devices = new Map([[systemDefault.deviceId, systemDefault]]);
  let changing = false;
  let errorMessage = '';
  let listRequest = 0;

  document.getElementById('external-audio-windows').hidden = !isWindows;
  document.getElementById('external-audio-system').hidden = isWindows;
  chooseButton.hidden = typeof mediaDevices?.selectAudioOutput !== 'function';

  function updateControls() {
    const canSelect = window.isSecureContext &&
      typeof context?.setSinkId === 'function' && typeof mediaDevices?.enumerateDevices === 'function';
    controls.hidden = !canSelect;

    const choices = new Map(devices);
    choices.set(output.deviceId, output);
    outputSelect.replaceChildren(...Array.from(choices.values(), (device, index) =>
      new Option(device.label || `Audio output ${index}`, device.deviceId)));
    outputSelect.value = output.deviceId;
    outputSelect.disabled = chooseButton.disabled = changing;

    if (!canSelect) {
      status.textContent = window.isSecureContext
        ? 'This browser uses system audio routing.'
        : 'Direct device selection requires HTTPS.';
    } else if (changing || errorMessage) {
      status.textContent = changing ? 'Selecting playback device…' : errorMessage;
    } else {
      status.textContent = choices.size === 1
        ? 'Only the system default is available to this page. Use system audio routing for other devices.'
        : '';
    }
  }

  async function refreshDevices() {
    if (controls.hidden) return;
    const request = ++listRequest;
    try {
      const next = new Map([[systemDefault.deviceId, systemDefault]]);
      for (const device of await mediaDevices.enumerateDevices()) {
        if (device.kind === 'audiooutput' && device.deviceId && device.deviceId !== 'default') {
          next.set(device.deviceId, device);
        }
      }
      if (request === listRequest) {
        devices = next;
        updateControls();
      }
    } catch {
      // System audio routing remains available when enumeration is blocked.
    }
  }

  async function changeOutput(device) {
    if (changing || controls.hidden) return;
    changing = true;
    errorMessage = '';
    updateControls();

    try {
      if (!device) {
        try {
          device = await mediaDevices.selectAudioOutput();
        } catch (error) {
          if (error.name !== 'NotAllowedError') errorMessage = 'The browser could not open the device picker.';
          device = output;
        }
      }
      // The receiver can replace its context when switching PCM or Opus formats.
      let target;
      do {
        target = context;
        try {
          if (target.sinkId !== device.deviceId) await target.setSinkId(device.deviceId);
        } catch (error) {
          if (target === context) throw error;
        }
      } while (target !== context);
      output = device;
    } catch {
      if (context.sinkId !== output.deviceId) output = systemDefault;
      errorMessage = 'Audio could not be sent to that device. Check its availability or use system audio routing.';
    } finally {
      changing = false;
      updateControls();
      void refreshDevices();
    }
  }

  window.ka9qAudioOutput = {
    bindContext(next) {
      context = next;
      updateControls();
      if (output.deviceId) void changeOutput(output);
    }
  };

  outputSelect.addEventListener('change', () => {
    const device = devices.get(outputSelect.value);
    if (device) void changeOutput(device);
  });
  chooseButton.addEventListener('click', () => void changeOutput());
  panel.addEventListener('toggle', event => {
    if (event.newState === 'open') void refreshDevices();
  });
  document.getElementById('optionsDialog').addEventListener('close', () => {
    if (panel.matches(':popover-open')) panel.hidePopover();
  });
  mediaDevices?.addEventListener('devicechange', refreshDevices);
  updateControls();
})();
