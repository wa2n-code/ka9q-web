const {test} = require('node:test');
const assert = require('node:assert/strict');
const {audioCenter, NotchBank} = require('../html/rf-notch.js');

const usb = { mode: 'usb', frequencyHz: 7100000, lowHz: 50, highHz: 3000, shiftHz: 0 };
const n1 = { rfHz: 7101300, widthHz: 30 };
const n2 = { rfHz: 7102100, widthHz: 55 };
const n3 = { rfHz: 7102800, widthHz: 45 };
const empty = { rfHz: null, widthHz: 30 };

function apply(bank, notches, receiver, tones) {
  const {sampleRate: rate, channels} = bank;
  const frames = 2 * rate;
  const samples = new Float32Array(frames * channels);
  for (let frame = 0; frame < frames; frame++) {
    for (let ch = 0; ch < channels; ch++) {
      samples[frame * channels + ch] = tones[ch].reduce((sum, hz) =>
        sum + .2 * Math.sin(2 * Math.PI * hz * frame / rate), 0);
    }
  }
  for (let frame = 0; frame < frames; frame += 137) {
    bank.process(samples.subarray(frame * channels, (frame + 137) * channels), notches, receiver);
  }
  return (hz, channel = 0) => {
    let real = 0;
    let imag = 0;
    for (let frame = rate; frame < frames; frame++) {
      const sample = samples[frame * channels + channel];
      const phase = 2 * Math.PI * hz * frame / rate;
      real += sample * Math.cos(phase);
      imag += sample * Math.sin(phase);
    }
    return 20 * Math.log10(2 * Math.hypot(real, imag) / (rate * .2));
  };
}

test('all RF frequencies stay put when the receiver retunes, while their audio centers change', () => {
  assert.equal(audioCenter(n1, usb), 1300);
  assert.equal(audioCenter(n2, usb), 2100);
  assert.equal(audioCenter(n3, usb), 2800);
  const retuned = {...usb, frequencyHz: 7100500};
  assert.equal(audioCenter(n1, retuned), 800);
  assert.equal(audioCenter(n2, retuned), 1600);
  assert.equal(audioCenter(n3, retuned), 2300);
  const farther = {...usb, frequencyHz: 7101500};
  assert.equal(audioCenter(n1, farther), null);
  assert.equal(audioCenter(n2, farther), 600);
  assert.equal(audioCenter(n1, usb), 1300);
  assert.equal(n1.rfHz, 7101300);
  assert.equal(n2.rfHz, 7102100);
  assert.equal(n3.rfHz, 7102800);
});

test('uses the signed CW offset and bypasses unsupported modes or unconfirmed receiver settings', () => {
  const lsb = {...usb, mode: 'lsb', frequencyHz: 7103000, lowHz: -2800, highHz: -50};
  assert.equal(audioCenter(n1, lsb), 1700);
  assert.equal(audioCenter(n2, lsb), 900);
  const cw = {...usb, mode: 'cwu', frequencyHz: 7101400, lowHz: -200, highHz: 200, shiftHz: 650};
  assert.equal(audioCenter(n1, cw), 550);
  assert.equal(audioCenter(n1, {...cw, mode: 'cwl', shiftHz: -650}), 750);
  assert.equal(audioCenter(n1, {...cw, shiftHz: undefined}), null);
  assert.equal(audioCenter(n1, {...usb, mode: 'sam'}), null);
  assert.equal(audioCenter(n1, {...usb, mode: 'am'}), null);
  assert.equal(audioCenter(n1, {...usb, lowHz: undefined}), null);
  assert.equal(audioCenter(n1, usb, 2400), null);
});

test('USB and LSB can notch the opposite side when the passband includes it', () => {
  const lowerNotch = {...n1, rfHz: usb.frequencyHz - 1300};
  const lsb = {...usb, mode: 'lsb', lowHz: -3000, highHz: -50};
  for (const [receiver, notch] of [[usb, lowerNotch], [lsb, n1]]) {
    assert.equal(audioCenter(notch, receiver), null);

    const wide = {...receiver, lowHz: -3000, highHz: 3000};
    assert.equal(audioCenter(notch, wide), 1300);
    const response = apply(new NotchBank(12000, 1, 1), [notch], wide, [[900, 1300]]);
    assert.ok(response(1300) < -65);
    assert.ok(response(900) > -.2);
  }
});

test('three notches reject their targets in stereo and reconfigure without leaving the old notches behind', () => {
  const bank = new NotchBank(12000, 2, 3);
  let response = apply(bank, [n1, n2, n3], usb, [[1300, 2100, 2800, 900], [2100, 1300, 2800, 1100]]);
  for (const channel of [0, 1]) {
    assert.ok(response(1300, channel) < -65);
    assert.ok(response(2100, channel) < -65);
    assert.ok(response(2800, channel) < -65);
  }
  assert.ok(response(900) > -.2);
  assert.ok(response(1100, 1) > -.2);

  response = apply(bank, [n1, n2, n3], {...usb, frequencyHz: 7100500}, [[800, 1600, 2300, 1300], [800, 1600, 2300, 2100, 2800]]);
  assert.ok(response(800) < -65 && response(1600) < -65 && response(2300) < -65);
  assert.ok(response(1300) > -.2 && response(2100, 1) > -.2 && response(2800, 1) > -.2);

  response = apply(bank, [n1, empty, empty], {...usb, frequencyHz: 7101500}, [[800, 1600, 2300], [800, 1600, 2300]]);
  assert.ok(response(800) > -.01 && response(1600) > -.01 && response(2300) > -.01);
});

test('the two half-power edges are separated by the configured width at the input sample rate', () => {
  for (const [rate, width, edges] of [[8000, 70, [1265, 1335]], [48000, 120, [1241, 1361]]]) {
    const response = apply(new NotchBank(rate, 1, 1), [{...n1, widthHz: width}], usb, [edges]);
    for (const edge of edges) {
      assert.ok(Math.abs(response(edge) + 3) < .30, `${rate} Hz: gain at ${edge} Hz was ${response(edge)} dB`);
    }
  }
});
