const snrBar = document.getElementById('snr-bar');
const snrFill = snrBar.firstElementChild;
const snrReading = document.getElementById('signal-noise');
const channelSnr = document.getElementById('snr');
const snrMin = Number(snrBar.getAttribute('aria-valuemin'));
const snrMax = Number(snrBar.getAttribute('aria-valuemax'));
const snrZero = snrPosition(0);
const referenceBandwidthHz = 2500;
const s9Dbm = -73;
const dbPerSUnit = 6;
const updateSMeter = createUpdateSMeter();
const computeSUnits = createComputeSUnits();

function snrPosition(db) {
    return (db - snrMin) * 100 / (snrMax - snrMin);
}

snrBar.parentElement.style.setProperty('--snr-zero', `${snrZero}%`);
for (const tick of document.querySelectorAll('.snr-threshold')) {
    tick.style.setProperty('--snr-from', `${snrPosition(Number(tick.dataset.snrLow))}%`);
    tick.style.setProperty('--snr-to', `${snrPosition(Number(tick.dataset.snrHigh))}%`);
}

function formatDb(value) {
    return `${Math.round(value)} dB`.replace('-', '−');
}

function createUpdateSMeter() {
    let heldSNR = -Infinity;
    let heldReferenceSNR = -Infinity;
    let holdFrames = 0;

    return function updateSMeter(signalLevel, noiseDensity, bandwidth, maxHold) {
        const noisePower = 10 ** (noiseDensity / 10) * bandwidth;
        const signalPower = 10 ** (signalLevel / 10) - noisePower;
        const measurable = signalPower > 0 && noisePower > 0;
        const snr = measurable ? 10 * Math.log10(signalPower / noisePower) : -100;
        // The mode ticks use a 2,500 Hz noise reference, while Detailed
        // Parametrics reports SNR in the active receiver bandwidth.
        const referenceSNR = measurable ? snr + 10 * Math.log10(bandwidth / referenceBandwidthHz) : snr;

        if (!maxHold || ++holdFrames > 30) {
            holdFrames = 0;
            heldSNR = snr;
            heldReferenceSNR = referenceSNR;
        } else if (referenceSNR > heldReferenceSNR) {
            heldSNR = snr;
            heldReferenceSNR = referenceSNR;
            holdFrames = 15;
        }

        channelSnr.textContent = 'SNR: ' + formatDb(heldSNR);
        const shownSNR = Math.round(heldReferenceSNR);
        const value = Math.max(snrMin, Math.min(snrMax, shownSNR));
        const position = snrPosition(value);
        snrReading.textContent = formatDb(shownSNR);
        snrBar.setAttribute('aria-valuenow', value);
        snrBar.setAttribute('aria-valuetext', snrReading.textContent);
        snrBar.classList.toggle('is-negative', value < 0);
        snrFill.style.insetInlineStart = `${Math.min(position, snrZero)}%`;
        snrFill.style.width = `${Math.abs(position - snrZero)}%`;
        return 10 * Math.log10(noisePower);
    };
}

function createComputeSUnits() {
    let peakPower = -Infinity;
    let holdFrames = 0;
    const powerOutput = document.getElementById('signal-power');
    const strengthOutput = document.getElementById('signal-strength');

    return function computeSUnits(signalLevel, maxHold) {
        if (!Number.isFinite(signalLevel)) return;
        if (!maxHold || ++holdFrames > 20) {
            peakPower = signalLevel;
            holdFrames = 0;
        } else {
            peakPower = Math.max(peakPower, signalLevel);
        }

        const power = Math.round(peakPower);
        const aboveS9 = power - s9Dbm;
        const strength = Math.max(0, 9 + Math.round(aboveS9 / dbPerSUnit));
        powerOutput.textContent = `${power} dBm`.replace('-', '−');
        strengthOutput.textContent = aboveS9 > 0 ? `S9+${aboveS9}` : `S${strength}`;
        strengthOutput.classList.toggle('above-s9', aboveS9 > 0);
        if (enableAnalogSMeter) drawAnalogSMeter(power);
    };
}

function drawAnalogSMeter(power) {
    const aboveS9 = power - s9Dbm;
    const angle = aboveS9 >= 0
        ? Math.min(90, aboveS9 * 90 / 60)
        : Math.max(-90, aboveS9 * 90 / (8 * dbPerSUnit));
    const voltageAngle = aboveS9 >= 0 ? angle : -90 + 90 * 10 ** (aboveS9 / 20);
    document.getElementById('meter-needle').setAttribute('transform', `rotate(${angle} 120 108)`);
    document.getElementById('meter-voltage-marker').setAttribute('transform', `rotate(${voltageAngle} 120 108)`);
}
