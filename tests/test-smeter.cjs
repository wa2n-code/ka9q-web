const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');

function createMeter() {
  const elements = new Map();
  const clock = {now: 1000};

  function getElementById(id) {
    if (!elements.has(id)) {
      const attributes = new Map();
      const element = {
        style: {setProperty() {}},
        classList: {toggle() {}},
        options: [],
        parentElement: {style: {setProperty() {}}, title: ''},
        firstElementChild: {style: {}},
        getAttribute: name => attributes.get(name) ?? null,
        setAttribute: (name, value) => attributes.set(name, String(value)),
        toggleAttribute(name, force = true) {
          if (force) attributes.set(name, '');
          else attributes.delete(name);
        },
        addEventListener() {},
        append() {},
        replaceChildren() {},
        querySelector() { return {style: {setProperty() {}}}; }
      };
      if (id === 'snr-bar') {
        attributes.set('aria-valuemin', '-40');
        attributes.set('aria-valuemax', '50');
      }
      elements.set(id, element);
    }
    return elements.get(id);
  }

  const meterSelect = getElementById('signal-power-meter');
  meterSelect.value = 'passband-snr';
  meterSelect.options = [{value: 'passband-snr'}];
  const source = readFileSync(require.resolve('../html/smeter.js'), 'utf8');
  const meter = runInNewContext(`${source}\n({
    updateSMeter, passbandSignalNeedle, passbandNoiseNeedle, passbandSnrReading,
    signalBar, signalBarReading, snrBar, snrReading, channelSnr, meterSelect,
    updateSignalMeterScale, setFreeDVSnrScale
  });`, {
    Date: class extends Date {
      static now() { return clock.now; }
    },
    document: {
      getElementById,
      querySelector: () => getElementById('signal-scale'),
      querySelectorAll: () => [],
      createElement: () => getElementById('created-element'),
      createElementNS: () => getElementById('created-element')
    },
    localStorage: {getItem: () => null, setItem() {}}
  });
  const updateSample = (totalDbm, noiseDbm, bandwidth = 10000) => {
    meter.updateSMeter(totalDbm, noiseDbm - 10 * Math.log10(bandwidth), bandwidth, false);
  };
  return {meter, clock, updateSample};
}

function needleAngle(needle) {
  return Number(needle.getAttribute('transform').match(/rotate\(([-\d.]+)/)[1]);
}

test('passband needles smooth total and noise power together over time', () => {
  const {meter, clock, updateSample} = createMeter();
  updateSample(-50, -60);
  const initialSignalAngle = needleAngle(meter.passbandSignalNeedle);
  const initialNoiseAngle = needleAngle(meter.passbandNoiseNeedle);

  clock.now += 100;
  updateSample(-40, -60);

  const smoothedSignalAngle = needleAngle(meter.passbandSignalNeedle);
  const rawSignalDbm = 10 * Math.log10(10 ** (-40 / 10) - 10 ** (-60 / 10));
  const rawSignalAngle = (rawSignalDbm + 150) / 140 * 180 - 90;
  assert.ok(smoothedSignalAngle > initialSignalAngle);
  assert.ok(smoothedSignalAngle < rawSignalAngle);
  assert.equal(needleAngle(meter.passbandNoiseNeedle), initialNoiseAngle);

  clock.now += 4000;
  updateSample(-40, -60);
  assert.ok(Math.abs(needleAngle(meter.passbandSignalNeedle) - rawSignalAngle) < 0.01);
});

test('matched smoothing preserves the signal-to-noise relation', () => {
  const {meter, clock, updateSample} = createMeter();
  updateSample(-50, -60);
  const initialGap = needleAngle(meter.passbandSignalNeedle) - needleAngle(meter.passbandNoiseNeedle);

  clock.now += 100;
  updateSample(-40, -50);

  const signalAngle = needleAngle(meter.passbandSignalNeedle);
  const noiseAngle = needleAngle(meter.passbandNoiseNeedle);
  assert.ok(noiseAngle > (-60 + 150) / 140 * 180 - 90);
  assert.ok(noiseAngle < (-50 + 150) / 140 * 180 - 90);
  assert.ok(Math.abs(signalAngle - noiseAngle - initialGap) < 0.001);
});

test('the signal needle stops 1 dB below noise and the negative passband readout shows <0', () => {
  for (const {snr, needleOffset} of [
    {snr: -8, needleOffset: -1},
    {snr: -0.5, needleOffset: -0.5},
    {snr: -Infinity, needleOffset: -1}
  ]) {
    const {meter, updateSample} = createMeter();
    const noiseDbm = -60;
    const totalDbm = noiseDbm + 10 * Math.log10(1 + 10 ** (snr / 10));
    updateSample(totalDbm, noiseDbm);

    const signalAngle = needleAngle(meter.passbandSignalNeedle);
    const noiseAngle = needleAngle(meter.passbandNoiseNeedle);
    assert.ok(Math.abs(signalAngle - noiseAngle - needleOffset * 180 / 140) < 0.001);
    assert.equal(meter.passbandSnrReading.textContent, 'SNR <0');
    assert.equal(meter.signalBarReading.textContent, '<0');
  }
});

test('reference SNR uses its unrounded sign when displaying <0', () => {
  const noiseDbm = -60;
  for (const {snr, bandwidth, readout} of [
    {snr: -0.25, bandwidth: 2500, readout: '<0'},
    {snr: 0.25, bandwidth: 2500, readout: '0 dB'},
    {snr: -2, bandwidth: 10000, readout: '4 dB'}
  ]) {
    const {meter, updateSample} = createMeter();
    const totalDbm = noiseDbm + 10 * Math.log10(1 + 10 ** (snr / 10));
    updateSample(totalDbm, noiseDbm, bandwidth);
    assert.equal(meter.snrReading.textContent, readout);
  }
});

test('FreeDV pins both SNR bars at −3 dB and restores their normal scales', () => {
  const {meter, updateSample} = createMeter();
  const noiseDbm = -60;
  updateSample(noiseDbm + 10 * Math.log10(1 + 10 ** (-8 / 10)), noiseDbm, 2500);
  meter.setFreeDVSnrScale(true);

  for (const bar of [meter.snrBar, meter.signalBar]) {
    assert.equal(bar.getAttribute('aria-valuemin'), '-3');
    assert.equal(bar.getAttribute('aria-valuenow'), '-3');
  }
  assert.equal(meter.snrReading.textContent, '≤ −3 dB');
  assert.equal(meter.signalBarReading.textContent, '≤ −3 dB');
  assert.equal(meter.channelSnr.textContent, 'SNR: −8 dB');

  meter.setFreeDVSnrScale(false);
  assert.equal(meter.snrBar.getAttribute('aria-valuemin'), '-40');
  assert.equal(meter.signalBar.getAttribute('aria-valuemin'), '-20');
  assert.equal(meter.snrBar.getAttribute('aria-valuenow'), '-8');
  assert.equal(meter.snrReading.textContent, '<0');
});

test('FreeDV shows negative SNR readings above the lower limit', () => {
  const {meter, updateSample} = createMeter();
  const noiseDbm = -60;
  meter.setFreeDVSnrScale(true);
  updateSample(noiseDbm + 10 * Math.log10(1 + 10 ** (-2.5 / 10)), noiseDbm, 2500);
  assert.equal(meter.snrReading.textContent, '−2.5 dB');
  assert.equal(meter.signalBarReading.textContent, '−2.5 dB');
});

test('the signal needle stays hidden when receiver levels are missing', () => {
  const {meter, updateSample} = createMeter();
  updateSample(-50, -60);
  updateSample(NaN, -60);

  assert.equal(meter.passbandSignalNeedle.getAttribute('hidden'), '');
  assert.equal(meter.passbandSnrReading.textContent, 'SNR —');
  assert.equal(meter.signalBarReading.textContent, '—');
  assert.equal(meter.snrReading.textContent, '—');
});

test('digital SNR readouts follow the same smoothed powers as the dial', () => {
  const {meter, clock, updateSample} = createMeter();
  updateSample(-50, -60);
  assert.equal(meter.signalBarReading.textContent, '9.5 dB');
  assert.equal(meter.snrReading.textContent, '16 dB');

  clock.now += 100;
  updateSample(-40, -60);
  assert.equal(meter.passbandSnrReading.textContent, 'SNR 14.6 dB');
  assert.equal(meter.signalBarReading.textContent, '14.6 dB');
  assert.equal(meter.snrReading.textContent, '21 dB');
  assert.equal(meter.channelSnr.textContent, 'SNR: 15 dB');

  meter.meterSelect.value = 'dbm';
  meter.updateSignalMeterScale();
  assert.equal(meter.signalBarReading.textContent, '−45 dBm');
  meter.meterSelect.value = 'passband-snr';
  meter.updateSignalMeterScale();
  assert.equal(meter.signalBarReading.textContent, '14.6 dB');
});
