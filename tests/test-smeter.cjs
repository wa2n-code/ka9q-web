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
        firstElementChild: {},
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
        attributes.set('aria-valuemin', '-20');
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
  const meter = runInNewContext(`${source}\nglobalThis.testMeter = {updateAnalogSMeter, passbandSignalNeedle, passbandNoiseNeedle};`, {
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
  return {meter, clock};
}

function needleAngle(needle) {
  return Number(needle.getAttribute('transform').match(/rotate\(([-\d.]+)/)[1]);
}

test('passband needles smooth total and noise power together over time', () => {
  const {meter, clock} = createMeter();
  meter.updateAnalogSMeter(-50, false, -60);
  const initialSignalAngle = needleAngle(meter.passbandSignalNeedle);
  const initialNoiseAngle = needleAngle(meter.passbandNoiseNeedle);

  clock.now += 100;
  meter.updateAnalogSMeter(-40, false, -60);

  const smoothedSignalAngle = needleAngle(meter.passbandSignalNeedle);
  const rawSignalDbm = 10 * Math.log10(10 ** (-40 / 10) - 10 ** (-60 / 10));
  const rawSignalAngle = (rawSignalDbm + 150) / 140 * 180 - 90;
  assert.ok(smoothedSignalAngle > initialSignalAngle);
  assert.ok(smoothedSignalAngle < rawSignalAngle);
  assert.equal(needleAngle(meter.passbandNoiseNeedle), initialNoiseAngle);

  clock.now += 4000;
  meter.updateAnalogSMeter(-40, false, -60);
  assert.ok(Math.abs(needleAngle(meter.passbandSignalNeedle) - rawSignalAngle) < 0.01);
});

test('matched smoothing preserves the signal-to-noise relation', () => {
  const {meter, clock} = createMeter();
  meter.updateAnalogSMeter(-50, false, -60);
  const initialGap = needleAngle(meter.passbandSignalNeedle) - needleAngle(meter.passbandNoiseNeedle);

  clock.now += 100;
  meter.updateAnalogSMeter(-40, false, -50);

  const signalAngle = needleAngle(meter.passbandSignalNeedle);
  const noiseAngle = needleAngle(meter.passbandNoiseNeedle);
  assert.ok(noiseAngle > (-60 + 150) / 140 * 180 - 90);
  assert.ok(noiseAngle < (-50 + 150) / 140 * 180 - 90);
  assert.ok(Math.abs(signalAngle - noiseAngle - initialGap) < 0.001);
});
