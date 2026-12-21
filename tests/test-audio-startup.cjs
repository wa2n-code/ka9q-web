const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const radio = fs.readFileSync(path.join(__dirname, '..', 'html', 'radio.js'), 'utf8');
const pcm = fs.readFileSync(path.join(__dirname, '..', 'html', 'pcm-player.js'), 'utf8');

function section(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing code section: ${start}`);
  return source.slice(first, last);
}

function createRadioContext() {
  const button = { value: 'START', innerHTML: 'Start Audio' };
  const status = { textContent: '' };
  const startAudioOnLaunch = { checked: true };
  const context = {
    console, Number, parseInt,
    document: { getElementById: id => ({
      audio_button: button, audiospan: status, startAudioOnLaunch, pcm_checkbox: { checked: true },
      mode: { value: 'am' }, volume_control: null
    })[id] || null },
    window: { localStorage: null },
    player: { audioCtx: { state: 'suspended', resume: () => Promise.resolve() } },
    WebSocket: { OPEN: 1 }, ws: { readyState: 1 },
    ssrc: undefined, initialAudioStartPending: true, audioStartupGeneration: 0,
    sent: [], prepareAudioStartupMode: async () => {},
    destroyOpusDecoder() {}, ensurePcmPlayer() {},
    sendControl(type, message) { context.sent.push(message); },
    initOpusDecoder: async () => true, setPlayerVolume() {}
  };
  vm.createContext(context);
  vm.runInContext(section(radio, '      function updateAudioPlaybackStatus()', '      watchAudioContext();'), context);
  vm.runInContext(section(radio, '    async function audio_start_stop()', 'function updateRangeValues()'), context);
  context.receiveSsrc = value => {
    context.args = ['S', value];
    vm.runInContext(section(radio, "          if(args[0]=='S')", '        } else if(evt.data instanceof ArrayBuffer) {'), context);
  };
  return { context, button, status, startAudioOnLaunch };
}

test('starts once after receiving the session ID and keeps a manual stop', async () => {
  const { context, button } = createRadioContext();
  context.receiveSsrc('42');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button.value, 'STOP');
  assert.deepEqual(context.sent, ['O:PCM:42', 'A:START:42']);
  await context.audio_start_stop();
  context.receiveSsrc('42');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button.value, 'START');
  assert.equal(context.sent.filter(message => message.startsWith('A:START')).length, 1);
});

test('stopping while startup is pending prevents a late start', async () => {
  const { context, button } = createRadioContext();
  let finishPreparation;
  context.prepareAudioStartupMode = () => new Promise(resolve => { finishPreparation = resolve; });
  context.receiveSsrc('42');
  await context.audio_start_stop();
  finishPreparation();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button.value, 'START');
  assert.equal(context.sent.includes('A:START:42'), false);
});

test('opens with audio stopped when automatic startup is disabled', async () => {
  const { context, button, startAudioOnLaunch } = createRadioContext();
  startAudioOnLaunch.checked = false;
  context.receiveSsrc('42');
  context.receiveSsrc('42');
  assert.equal(button.value, 'START');
  assert.deepEqual(context.sent, []);
  await context.audio_start_stop();
  assert.equal(button.value, 'STOP');
  assert.deepEqual(context.sent, ['O:PCM:42', 'A:START:42']);
});

test('persists and restores the launch setting, defaulting to enabled', () => {
  const { context, startAudioOnLaunch } = createRadioContext();
  const storage = new Map();
  context.localStorage = { setItem: (key, value) => storage.set(key, value) };
  context.getLS = (key, parser, fallback) => storage.has(key) ? parser(storage.get(key)) : fallback;
  const load = section(radio, '  document.getElementById("startAudioOnLaunch").checked = getLS', '\n');
  const save = section(radio, '  localStorage.setItem("startAudioOnLaunch"', '\n');
  vm.runInContext(load, context);
  assert.equal(startAudioOnLaunch.checked, true);
  startAudioOnLaunch.checked = false;
  vm.runInContext(save, context);
  startAudioOnLaunch.checked = true;
  vm.runInContext(load, context);
  assert.equal(startAudioOnLaunch.checked, false);
});

test('reports blocked playback and resumes on interaction', async () => {
  const { context, status } = createRadioContext();
  let resumed = false;
  context.player.audioCtx.resume = () => { resumed = true; return Promise.resolve(); };
  context.receiveSsrc('42');
  assert.match(status.textContent, /blocked by the browser/);
  context.resumeAudioOnInteraction();
  assert.equal(resumed, true);
  context.player.audioCtx.state = 'running';
  context.updateAudioPlaybackStatus();
  assert.equal(status.textContent, '');
});

test('shares an in-flight Opus decoder initialization', async () => {
  let ready;
  let instances = 0;
  const context = {
    console,
    window: { 'opus-decoder': { OpusDecoder: function () {
      instances++;
      this.ready = new Promise(resolve => { ready = resolve; });
      this.free = () => {};
    } } }
  };
  vm.createContext(context);
  vm.runInContext('let opusDecoder = null, opusDecoderReady = false, opusDecoderInitialization = null;', context);
  vm.runInContext(section(radio, '      async function initOpusDecoder()', '// (diagnostics removed)'), context);
  const first = context.initOpusDecoder();
  const second = context.initOpusDecoder();
  assert.equal(instances, 1);
  ready();
  assert.equal(await first, true);
  assert.equal(await second, true);
});

test('preserves sub-100-kHz object memories while migrating legacy kHz strings', () => {
  const memoryLogic = section(radio, 'function normalizeLegacyMemoryFrequencyToHz', '// Event handlers for new Spectrum Options Dialog');

  function loadMemories(savedMemories) {
    const storage = new Map([['frequency_memories', JSON.stringify(savedMemories)]]);
    const context = {
      MEMORY_SLOT_COUNT: 100,
      localStorage: {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value)
      },
      window: {},
      document: { getElementById: () => null }
    };
    vm.createContext(context);
    vm.runInContext(memoryLogic, context);
    context.window.loadMemories();
    return context.window.memories;
  }

  const objectMemories = Array.from({ length: 100 }, () => ({ freq: '', desc: '', mode: '' }));
  objectMemories[0] = { freq: '99000', desc: '99 kHz', mode: 'am' };
  assert.equal(loadMemories(objectMemories)[0].freq, '99000');

  const legacyMemories = Array(100).fill('');
  legacyMemories[0] = '99';
  assert.equal(loadMemories(legacyMemories)[0].freq, '99000');
});

test('discards suspended audio instead of accumulating delayed playback', () => {
  const context = { Float32Array, PCMPlayer: function () {} };
  vm.createContext(context);
  vm.runInContext(section(pcm, 'PCMPlayer.prototype.clearPending = function()', 'PCMPlayer.prototype.stopActiveSources'), context);
  vm.runInContext(section(pcm, 'PCMPlayer.prototype.flush = function()', '/* duplicate/old destroy'), context);
  const player = Object.assign(new context.PCMPlayer(), {
    audioCtx: { state: 'suspended', currentTime: 3 },
    pendingChunks: [new Float32Array([1, 2])], pendingSamples: 2, startTime: 100
  });
  player.flush();
  assert.equal(player.pendingChunks.length, 0);
  assert.equal(player.pendingSamples, 0);
  assert.equal(player.startTime, 3);
});

test('passes normalized S16 audio and RTP timing to CW even with playback suspended', () => {
  const received = [];
  const window = { ka9qCwDecoder: {receiving: () => true, listen: (...args) => received.push(args)} };
  const context = { window, PCMPlayer: function () {}, ArrayBuffer, Float32Array };
  vm.createContext(context);
  vm.runInContext(section(pcm, 'PCMPlayer.prototype.clearPending = function()', 'PCMPlayer.prototype.stopActiveSources'), context);
  vm.runInContext(section(pcm, 'PCMPlayer.prototype.isTypedArray = function(data)', 'PCMPlayer.prototype.volume'), context);
  const player = Object.assign(new context.PCMPlayer(), {
    option: { encoding: '16bitInt', sampleRate: 12000, channels: 1 },
    typedArray: Int16Array, maxValue: 32768,
    audioCtx: { state: 'suspended', currentTime: 3 },
    pendingChunks: [], pendingSamples: 0, startTime: 100
  });
  player.feed(new Int16Array([16384, -8192]), 1000, 25);
  assert.deepEqual(received, [[new Float32Array([.5, -.25]), player, 1000, 25]]);
  assert.equal(player.pendingSamples, 0);
  window.ka9qNotches = {filter(samples, source, timestamp, sequence) {
    assert.deepEqual(samples, new Float32Array([.5, -.25]));
    assert.deepEqual([source, timestamp, sequence], [player, 1002, 26]);
    samples[0] = .125;
  }};
  player.feed(new Int16Array([16384, -8192]), 1002, 26);
  assert.deepEqual(received[1], [new Float32Array([.125, -.25]), player, 1002, 26]);
  assert.equal(player.pendingSamples, 0);
});
