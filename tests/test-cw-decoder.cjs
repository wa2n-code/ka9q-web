const assert = require('node:assert/strict');
const {test} = require('node:test');
const {CWDecoder} = require('../html/cw-decoder.js');

const symbols = {
  A: '.-', C: '-.-.', D: '-..', E: '.', K: '-.-', N: '-.', O: '---',
  Q: '--.-', S: '...', T: '-', V: '...-', W: '.--', Y: '-.--',
  '2': '..---', '9': '----.', '/': '-..-.', '?': '..--..'
};

function transmit(text, options = {}) {
  const {rate = 12000, channels = 1, pitch = 575, wpm = 20, noise = 0,
    drift = 0, auto = true, nominal = 500, neighbor = 0} = options;
  const sequence = [];
  if (text) {
    text.split(' ').forEach((word, wordIndex) => {
      if (wordIndex) sequence.push([false, 7]);
      for (let letterIndex = 0; letterIndex < word.length; letterIndex++) {
        if (letterIndex) sequence.push([false, 3]);
        for (const [i, symbol] of [...symbols[word[letterIndex]]].entries()) {
          if (i) sequence.push([false, 1]);
          sequence.push([true, symbol === '.' ? 1 : 3]);
        }
      }
    });
  }
  sequence.unshift([false, 3]);
  sequence.push([false, Math.ceil(wpm * .95)]);
  const ditFrames = Math.round(1.2 * rate / wpm);
  let phase = 0;
  let time = 0;
  let random = 142857;
  let decoded = '';
  let lastPitch = null;
  const decoder = new CWDecoder(rate, channels, nominal, auto, text => {decoded += text;});
  for (const [mark, length] of sequence) {
    const frames = length * ditFrames;
    const samples = new Float32Array(frames * channels);
    for (let i = 0; i < frames; i++) {
      phase += 2 * Math.PI * (pitch + Math.min(1, time / (rate * 4)) * drift) / rate;
      const rise = Math.min(1, i / (.003 * rate), (frames - i) / (.003 * rate));
      const signal = mark ? .12 * rise * Math.sin(phase) : 0;
      const other = neighbor * Math.sin(2 * Math.PI * 710 * time++ / rate);
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      const sample = signal + other + noise * (random / 2 ** 31 - 1);
      for (let ch = 0; ch < channels; ch++) samples[i * channels + ch] = sample;
    }
    for (let start = 0; start < samples.length; start += 137 * channels) {
      decoder.feed(samples.subarray(start, start + 137 * channels));
    }
    if (mark) lastPitch = decoder.pitch;
  }
  return {decoded, pitch: decoder.pitch, carrier: decoder.carrierPitch, wpm: decoder.wpm, lastPitch};
}

test('locks to an offset CW tone and prints a complete transcript at 12 kHz', () => {
  const result = transmit('CQ CQ DE WA2N/2 K?');
  assert.equal(result.decoded, 'CQ CQ DE WA2N/2 K?');
  assert.ok(Math.abs(result.pitch - 575) < 8, JSON.stringify(result));
  assert.ok(Math.abs(result.wpm - 20) <= 2, JSON.stringify(result));
  assert.ok(Math.abs(result.pitch - result.lastPitch) < 2, JSON.stringify(result));
});

test('decodes a faster, lower pitch in 48 kHz stereo, with noise and drift', () => {
  const result = transmit('SOS TEST 29 CQ', {rate: 48000, channels: 2, pitch: 440, wpm: 31, noise: .06, drift: 17});
  assert.equal(result.decoded, 'SOS TEST 29 CQ');
  assert.ok(Math.abs(result.pitch - 457) < 12, JSON.stringify(result));
  assert.ok(Math.abs(result.wpm - 31) <= 3, JSON.stringify(result));
});

test('fixed pitch decodes at 8 kHz and silence or broadband noise yields no text', () => {
  const fixed = transmit('TEST CQ', {rate: 8000, pitch: 665, nominal: 650, wpm: 12, auto: false});
  assert.equal(fixed.decoded, 'TEST CQ');
  assert.equal(fixed.pitch, 650);
  assert.ok(Math.abs(fixed.carrier - 665) < 8, JSON.stringify(fixed));
  assert.equal(transmit('').decoded, '');
  assert.equal(transmit('', {noise: .16}).decoded, '');
});

test('Auto Pitch searches around the selected decode pitch and reports the carrier offset', () => {
  const result = transmit('CQ TEST', {nominal: 720, pitch: 780});
  assert.equal(result.decoded, 'CQ TEST');
  assert.ok(Math.abs(result.carrier - 720 - 60) < 8, JSON.stringify(result));
  assert.equal(transmit('CQ TEST', {pitch: 780}).decoded, '');
});
