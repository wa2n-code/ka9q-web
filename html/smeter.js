const signalBar = document.getElementById('signal-bar');
const signalPeakFill = signalBar ? signalBar.querySelector('.signal-peak') : null;
const signalAvgFill = signalBar ? signalBar.querySelector('.signal-avg') : null;
const signalBarLabel = document.getElementById('signal-bar-label');
const signalBarReading = document.getElementById('signal-bar-reading');
const signalScaleLabels = document.querySelector('.signal-scale');
const meterSelect = document.getElementById('signal-power-meter');
const meterNeedle = document.getElementById('meter-needle');
const meterTitle = document.getElementById('meter-dial-title');
const meterCalibration = document.getElementById('meter-dial-calibration');
const passbandNeedles = document.getElementById('meter-passband-needles');
const passbandSignalNeedle = document.getElementById('meter-passband-signal-needle');
const passbandNoiseNeedle = document.getElementById('meter-passband-noise-needle');
const passbandReadout = document.getElementById('meter-passband-readout');
const passbandSnrReading = document.getElementById('meter-passband-snr');
const passbandSnrType = 'passband-snr';
const passbandPowerScale = { min: -150, max: -10, ticks: decibelTicks(-150, 8) };
const passbandSmoothingMs = 400;
const passbandSnrDescription = `Signal power on the red outer scale and noise power on the blue inner scale, both from −150 to −10 dBm in the selected passband. The red needle stops at 1 dB below the noise level. The needles and SNR readout use a ${passbandSmoothingMs} ms exponential smoothing time constant.`;
const snrBar = document.getElementById('snr-bar');
const snrFill = snrBar.firstElementChild;
const snrReading = document.getElementById('signal-noise');
const channelSnr = document.getElementById('snr');
const defaultSnrMin = Number(snrBar.getAttribute('aria-valuemin'));
const snrMax = Number(snrBar.getAttribute('aria-valuemax'));
const freedvSnrMin = -3;
let freedvSnrScale = false;
let latestReferenceSnr = NaN;
const referenceBandwidthHz = 2500;
const smallestSignalDbm = -127; // S0 (-73 - 9*6)
const biggestSignalDbm = -13;   // S9+60
const s9Dbm = -73;
const dbPerSUnit = 6;
const belowS9Span = s9Dbm - smallestSignalDbm; // 54 dB
const aboveS9Span = biggestSignalDbm - s9Dbm;  // 60 dB
const s9pfs = 0.62; // S9 sits at 62% of full scale (v2.91 TenTec Orion scale)
const s9Plus60pfs = 1 - s9pfs;
const dbmToDbuv50Ohms = 90 + 10 * Math.log10(50);
const signalAvgWindowMs = 2000;
const meterScales = {
    's-meter': {
        min: smallestSignalDbm, max: biggestSignalDbm,
        value: Number, position: normalizeSignalS,
        ticks: [[-121, 'S1'], [-97, 'S5'], [s9Dbm, 'S9'], [-53, '+20'], [-33, '+40'], [biggestSignalDbm, '+60']],
        description: 'Six decibels per S-unit through S9, then decibels above S9 up to +60.'
    },
    uv: {
        min: 0, max: 50000,
        value: signalMicrovolts,
        position: microvolts => microvolts <= 50 ? microvolts / 100 : 0.5 + Math.log10(microvolts / 50) / 6,
        unit: 'µV', description: '50-ohm RMS voltage from 0 to 50,000 microvolts.',
        ticks: [[0, '0'], [25, '25'], [50, '50'], [500, '0.5m'], [5000, '5m'], [50000, '50m']],
        dialTicks: [[0, '0'], [10, '10'], [20, '20'], [30, '30'], [40, '40'], [50, '50'], [500, '500'], [5000, '5k'], [50000, '50k']]
    },
    dbuv: {
        min: -20, max: 100, value: dbm => dbm + dbmToDbuv50Ohms,
        unit: 'dBµV', description: '50-ohm RMS voltage from −20 to 100 decibels relative to one microvolt.',
        ticks: decibelTicks(-20)
    },
    dbm: {
        min: -130, max: -10, value: Number,
        unit: 'dBm', description: 'Power from −130 to −10 dBm at 50 ohms.',
        ticks: decibelTicks(-130)
    },
    [passbandSnrType]: {
        min: -20, max: 50, value: passbandSnr,
        ticks: [[-20, '−20'], [-10, '−10'], [0, '0'], [10, '10'], [20, '20'], [30, '30'], [40, '40'], [50, '50']]
    }
};
const freedvPassbandScale = {
    ...meterScales[passbandSnrType],
    min: freedvSnrMin,
    ticks: [[freedvSnrMin, '−3'], ...meterScales[passbandSnrType].ticks.filter(([value]) => value > 0)]
};
let latestSignalLevels;
let analogPeakPower = -Infinity;
let analogHoldFrames = 0;
let smoothedTotalPowerMw = NaN;
let smoothedNoisePowerMw = NaN;
let passbandSmoothingUpdatedAt = NaN;
const updateSMeter = createUpdateSMeter();

function normalizeSignalS(dbm) {
    if (dbm <= s9Dbm) {
        return ((dbm - smallestSignalDbm) / belowS9Span) * s9pfs;
    }
    return s9pfs + ((dbm - s9Dbm) / aboveS9Span) * s9Plus60pfs;
}

function signalMicrovolts(dbm) {
    return 10 ** ((dbm + dbmToDbuv50Ohms) / 20);
}

function signalPosition(scale, value) {
    const position = scale.position ? scale.position(value) : (value - scale.min) / (scale.max - scale.min);
    return Math.max(0, Math.min(1, position));
}

function decibelTicks(min, count = 7) {
    return Array.from({ length: count }, (_, index) => {
        const value = min + 20 * index;
        return [value, String(value).replace('-', '−')];
    });
}

function formatSUnits(dbm) {
    const rounded = Math.round(dbm);
    const aboveS9 = rounded - s9Dbm;
    return aboveS9 > 0 ? `S9+${aboveS9}` : `S${Math.max(0, 9 + Math.round(aboveS9 / dbPerSUnit))}`;
}

function formatRatioDb(db) {
    if (db === -Infinity) return '≤ −20 dB';
    return `${db.toFixed(1)} dB`.replace('-', '−');
}

function formatSnrReadout(db, format) {
    if (Number.isNaN(db)) return '—';
    if (freedvSnrScale && db < 0) {
        return db < freedvSnrMin ? `≤ ${formatDb(freedvSnrMin)}` : formatRatioDb(db);
    }
    return db < 0 ? '<0' : format(db);
}

function passbandSnr(totalDbm, noiseDbm) {
    if (!Number.isFinite(totalDbm) || !Number.isFinite(noiseDbm)) return NaN;
    // The receiver reports total power. Remove the noise in linear power.
    const signalToNoise = Math.expm1((totalDbm - noiseDbm) * Math.LN10 / 10);
    return signalToNoise > 0 ? 10 * Math.log10(signalToNoise) : -Infinity;
}

function smoothPassbandPowers(totalDbm, noiseDbm) {
    if (!Number.isFinite(totalDbm) || !Number.isFinite(noiseDbm)) {
        smoothedTotalPowerMw = NaN;
        smoothedNoisePowerMw = NaN;
        passbandSmoothingUpdatedAt = NaN;
        return;
    }

    const totalPowerMw = 10 ** (totalDbm / 10);
    const noisePowerMw = 10 ** (noiseDbm / 10);
    const nowMs = Date.now();
    const alpha = Number.isFinite(passbandSmoothingUpdatedAt)
        ? 1 - Math.exp(-Math.max(0, nowMs - passbandSmoothingUpdatedAt) / passbandSmoothingMs)
        : 1;
    if (!Number.isFinite(smoothedTotalPowerMw) || !Number.isFinite(smoothedNoisePowerMw)) {
        smoothedTotalPowerMw = totalPowerMw;
        smoothedNoisePowerMw = noisePowerMw;
    } else {
        smoothedTotalPowerMw += alpha * (totalPowerMw - smoothedTotalPowerMw);
        smoothedNoisePowerMw += alpha * (noisePowerMw - smoothedNoisePowerMw);
    }
    passbandSmoothingUpdatedAt = nowMs;
}

function smoothedPassbandSnr() {
    return passbandSnr(10 * Math.log10(smoothedTotalPowerMw), 10 * Math.log10(smoothedNoisePowerMw));
}

function formatSignalPower(dbm, meterType, noiseDbm) {
    switch (meterType) {
        case 's-meter':
            return formatSUnits(dbm);
        case 'uv':
            return `${Number(signalMicrovolts(dbm).toPrecision(3))} µV`;
        case 'dbuv':
            return `${(dbm + dbmToDbuv50Ohms).toFixed(1)} dBµV`.replace('-', '−');
        case passbandSnrType:
            return formatRatioDb(passbandSnr(dbm, noiseDbm));
        default:
            return `${Math.round(dbm)} dBm`.replace('-', '−');
    }
}

function meterPoint(position, radius) {
    const angle = position * Math.PI;
    return [120 - radius * Math.cos(angle), 108 - radius * Math.sin(angle)];
}

function makeMeterSvg(tag, attributes, label) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (label !== undefined) node.textContent = label;
    return node;
}

function addMeterTick(dial, position, label, tickClass, { radius = 83, direction = 1, tickLength = 7, endLabelOffset = 0 } = {}) {
    const [x1, y1] = meterPoint(position, radius);
    const [x2, y2] = meterPoint(position, radius + tickLength * direction);
    const [x, y] = meterPoint(position, radius + 17 * direction);
    const labelY = position === 0 || position === 1 ? y + endLabelOffset : y;
    dial.append(
        makeMeterSvg('line', { class: tickClass, x1, y1, x2, y2 }),
        makeMeterSvg('text', { class: 'meter-dial-tick', x, y: labelY }, label)
    );
}

function updateAnalogMeterScale(scale, s9Position) {
    const isSUnits = meterSelect.value === 's-meter';
    const isPassbandSnr = meterSelect.value === passbandSnrType;
    document.getElementById('meter-s-scale').toggleAttribute('hidden', !isSUnits);
    meterNeedle.toggleAttribute('hidden', isPassbandSnr);
    passbandNeedles.toggleAttribute('hidden', !isPassbandSnr);
    passbandReadout.toggleAttribute('hidden', !isPassbandSnr);
    meterTitle.textContent = isPassbandSnr ? 'Analog signal and noise meter' : 'Analog signal meter';
    meterCalibration.textContent = isPassbandSnr ? passbandSnrDescription : scale.description;
    const dial = document.getElementById('meter-selected-scale');
    dial.replaceChildren();
    if (isPassbandSnr) {
        drawPassbandPowerScale(dial, passbandSignalNeedle, 'meter-signal-scale', 86, 1);
        drawPassbandPowerScale(dial, passbandNoiseNeedle, 'meter-noise-scale', 80, -1);
        return;
    }
    if (isSUnits) return;

    const [x, y] = meterPoint(s9Position, 83);
    dial.append(
        makeMeterSvg('path', { class: 'meter-arc', d: 'M37 108 A83 83 0 0 1 203 108' }),
        makeMeterSvg('path', { class: 'meter-arc meter-high', d: `M${x} ${y} A83 83 0 0 1 203 108` }),
        makeMeterSvg('text', { class: 'meter-dial-tick', x: 120, y: 75 }, scale.unit)
    );
    for (const [value, label] of scale.dialTicks ?? scale.ticks) {
        const position = signalPosition(scale, value);
        const tickClass = position >= s9Position ? 'meter-marks meter-high' : 'meter-marks';
        addMeterTick(dial, position, label, tickClass);
    }
}

function drawPassbandPowerScale(dial, needle, scaleClass, radius, direction) {
    const [left] = meterPoint(0, radius);
    const [right] = meterPoint(1, radius);
    const arc = makeMeterSvg('g', { class: scaleClass });
    arc.append(makeMeterSvg('path', { class: 'meter-arc', d: `M${left} 108 A${radius} ${radius} 0 0 1 ${right} 108` }));
    for (const [dbm, label] of passbandPowerScale.ticks) {
        addMeterTick(arc, signalPosition(passbandPowerScale, dbm), label, 'meter-marks', {
            radius, direction, tickLength: 8, endLabelOffset: 7
        });
    }
    dial.append(arc);
    needle.setAttribute('d', `M120 108 L120 ${108 - radius}`);
}

function setPowerNeedle(needle, dbm) {
    const available = Number.isFinite(dbm) || dbm === -Infinity;
    needle.toggleAttribute('hidden', !available);
    if (available) {
        const angle = signalPosition(passbandPowerScale, dbm) * 180 - 90;
        needle.setAttribute('transform', `rotate(${angle} 120 108)`);
    }
}

function updatePassbandPowerDial() {
    const noiseDbm = 10 * Math.log10(smoothedNoisePowerMw);
    const snr = smoothedPassbandSnr();
    const signalDbm = Number.isFinite(snr) ? noiseDbm + snr : snr;
    setPowerNeedle(passbandNoiseNeedle, noiseDbm);
    setPowerNeedle(passbandSignalNeedle, Math.max(signalDbm, noiseDbm - 1));
    let description = passbandSnrDescription;
    if (Number.isFinite(noiseDbm)) {
        description += ` Noise ${formatSignalPower(noiseDbm, 'dbm')}.`;
    }
    if (Number.isFinite(signalDbm)) {
        description += ` Signal ${formatSignalPower(signalDbm, 'dbm')}.`;
    } else if (snr === -Infinity) {
        description += ' Signal below the measurement floor.';
    }
    const reading = formatSnrReadout(snr, formatRatioDb);
    passbandSnrReading.textContent = `SNR ${reading}`;
    signalBarReading.textContent = reading;
    meterCalibration.textContent = `${description} SNR ${reading}.`;
}

function updateSignalBarReference(scale) {
    const reference = meterSelect.value === passbandSnrType ? 0 : scale.value(s9Dbm);
    const position = signalPosition(scale, reference);
    signalBar.style.setProperty('--signal-s9-position', `${position * 100}%`);
    return position;
}

function updateSignalMeterScale() {
    const scale = signalMeterScale(meterSelect.value);
    const isPassbandSnr = meterSelect.value === passbandSnrType;
    signalBarLabel.textContent = isPassbandSnr ? 'Passband SNR' : 'Signal';
    signalBar.classList.toggle('passband-snr', isPassbandSnr);
    const referencePosition = updateSignalBarReference(scale);
    updateAnalogMeterScale(scale, referencePosition);
    refreshAnalogNeedle();
    signalBar.setAttribute('aria-valuemin', scale.min);
    signalBar.setAttribute('aria-valuemax', scale.max);
    signalScaleLabels.replaceChildren();
    for (const [value, label] of scale.ticks) {
        const tick = document.createElement('span');
        const position = signalPosition(scale, value);
        tick.textContent = label;
        tick.style.insetInlineStart = `${position * 100}%`;
        tick.classList.toggle('signal-start-label', position === 0);
        tick.classList.toggle('signal-end-label', position === 1);
        tick.classList.toggle('signal-s9-label', label === 'S9');
        signalScaleLabels.append(tick);
    }
    if (latestSignalLevels) updateSignalBar(latestSignalLevels);
    else signalBar.setAttribute('aria-valuenow', scale.min);
}

function signalMeterScale(type) {
    return freedvSnrScale && type === passbandSnrType ? freedvPassbandScale : meterScales[type];
}

function updateSignalBar({ avgDbm, peakDbm, noiseDbm }) {
    const type = meterSelect.value;
    const isPassbandSnr = type === passbandSnrType;
    const scale = signalMeterScale(type);
    const average = scale.value(avgDbm, noiseDbm);
    const peak = scale.value(peakDbm, noiseDbm);
    if (Number.isNaN(average) || Number.isNaN(peak)) {
        signalAvgFill.style.setProperty('--bar-pct', '0%');
        signalPeakFill.style.setProperty('--bar-pct', '0%');
        if (!isPassbandSnr) signalBarReading.textContent = '—';
        signalBar.setAttribute('aria-valuenow', scale.min);
        signalBar.setAttribute('aria-valuetext', 'Waiting for noise data');
        return;
    }
    const avgPct = (signalPosition(scale, average) * 100).toFixed(1);
    const peakPct = (signalPosition(scale, peak) * 100).toFixed(1);
    signalAvgFill.style.setProperty('--bar-pct', `${avgPct}%`);
    signalPeakFill.style.setProperty('--bar-pct', `${peakPct}%`);

    const avgLabel = formatSignalPower(avgDbm, type, noiseDbm);
    const peakLabel = formatSignalPower(peakDbm, type, noiseDbm);
    if (!isPassbandSnr) signalBarReading.textContent = avgLabel;
    const clampedAvg = Math.max(scale.min, Math.min(scale.max, average));
    signalBar.setAttribute('aria-valuenow', Number(clampedAvg.toPrecision(4)));
    signalBar.setAttribute('aria-valuetext', `${avgLabel} average, ${peakLabel} peak`);
    const label = isPassbandSnr ? 'Passband SNR bar' : 'Signal';
    const tip = `${label} (2 s window): Avg ${avgLabel} | Peak ${peakLabel}`;
    signalBar.title = tip;
    signalBar.parentElement.title = tip;
}

function referenceSnrPosition(db, min) {
    return (db - min) * 100 / (snrMax - min);
}

function updateReferenceSnrScale() {
    const min = freedvSnrScale ? freedvSnrMin : defaultSnrMin;
    snrBar.setAttribute('aria-valuemin', min);
    snrBar.parentElement.style.setProperty('--snr-zero', `${referenceSnrPosition(0, min)}%`);
    document.getElementById('snr-freedv-floor').hidden = !freedvSnrScale;
    document.getElementById('snr-zero-label').hidden = freedvSnrScale;
    for (const tick of document.querySelectorAll('.snr-threshold')) {
        const from = Math.max(min, Number(tick.dataset.snrLow));
        const to = Number(tick.dataset.snrHigh);
        tick.hidden = to < min;
        tick.style.setProperty('--snr-from', `${referenceSnrPosition(from, min)}%`);
        tick.style.setProperty('--snr-to', `${referenceSnrPosition(Math.max(min, to), min)}%`);
    }
}

function updateReferenceSnrBar() {
    const min = freedvSnrScale ? freedvSnrMin : defaultSnrMin;
    const shownSNR = freedvSnrScale ? latestReferenceSnr : Math.round(latestReferenceSnr);
    const value = Number.isNaN(shownSNR) ? 0 : Math.max(min, Math.min(snrMax, shownSNR));
    const position = referenceSnrPosition(value, min);
    const zero = referenceSnrPosition(0, min);
    snrReading.textContent = formatSnrReadout(latestReferenceSnr, formatDb);
    snrBar.setAttribute('aria-valuenow', value);
    snrBar.setAttribute('aria-valuetext', snrReading.textContent);
    snrBar.classList.toggle('is-negative', value < 0);
    snrFill.style.insetInlineStart = `${Math.min(position, zero)}%`;
    snrFill.style.width = `${Math.abs(position - zero)}%`;
}

function setFreeDVSnrScale(active) {
    freedvSnrScale = active;
    updateReferenceSnrScale();
    updateReferenceSnrBar();
    if (meterSelect.value === passbandSnrType) updateSignalMeterScale();
}

function formatDb(value) {
    return `${Math.round(value)} dB`.replace('-', '−');
}

function createUpdateSMeter() {
    let heldSNR = -Infinity;
    let heldReferenceSNR = -Infinity;
    let holdFrames = 0;
    const signalHistory = [];
    let heldSignalPeakDbm = -Infinity;
    let signalHoldFrames = 0;

    return function updateSMeter(signalLevel, noiseDensity, bandwidth, maxHold) {
        const noisePower = 10 ** (noiseDensity / 10) * bandwidth;
        const noiseDbm = 10 * Math.log10(noisePower);
        smoothPassbandPowers(signalLevel, noiseDbm);
        // Signal bar shows the 2-second average below and the peak on top.
        if (signalBar && Number.isFinite(signalLevel)) {
            const nowMs = Date.now();
            signalHistory.push({ t: nowMs, dbm: signalLevel });
            while (signalHistory.length > 1 && nowMs - signalHistory[0].t > signalAvgWindowMs) {
                signalHistory.shift();
            }
            let sumDbm = 0;
            let windowPeakDbm = -Infinity;
            for (const entry of signalHistory) {
                sumDbm += entry.dbm;
                if (entry.dbm > windowPeakDbm) windowPeakDbm = entry.dbm;
            }
            const avgDbm = sumDbm / signalHistory.length;

            let displayPeakDbm = windowPeakDbm;
            if (maxHold) {
                if (++signalHoldFrames > 30) {
                    signalHoldFrames = 0;
                    heldSignalPeakDbm = windowPeakDbm;
                } else if (windowPeakDbm > heldSignalPeakDbm) {
                    heldSignalPeakDbm = windowPeakDbm;
                    signalHoldFrames = 15;
                }
                displayPeakDbm = Math.max(windowPeakDbm, heldSignalPeakDbm);
            } else {
                signalHoldFrames = 0;
                heldSignalPeakDbm = windowPeakDbm;
            }

            latestSignalLevels = { avgDbm, peakDbm: displayPeakDbm, noiseDbm };
            updateSignalBar(latestSignalLevels);
        }

        const filteredSnr = smoothedPassbandSnr();
        const measurable = Number.isFinite(filteredSnr);
        const snr = measurable ? filteredSnr : -100;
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
        latestReferenceSnr = Number.isNaN(filteredSnr) ? NaN : heldReferenceSNR;
        updateReferenceSnrBar();
        updateAnalogSMeter(signalLevel, maxHold);
    };
}

function refreshAnalogNeedle() {
    const type = meterSelect.value;
    if (type === passbandSnrType) {
        updatePassbandPowerDial();
        return;
    }
    const scale = meterScales[type];
    if (!Number.isFinite(analogPeakPower)) return;
    let angle = signalPosition(scale, scale.value(analogPeakPower)) * 180 - 90;
    if (type === 's-meter') {
        const aboveS9 = Math.round(analogPeakPower) - s9Dbm;
        angle = aboveS9 >= 0
            ? Math.min(90, aboveS9 * 90 / aboveS9Span)
            : Math.max(-90, aboveS9 * 90 / (8 * dbPerSUnit));
    }
    meterNeedle.setAttribute('transform', `rotate(${angle} 120 108)`);
}

function updateAnalogSMeter(signalLevel, maxHold) {
    if (Number.isFinite(signalLevel)) {
        if (!maxHold || ++analogHoldFrames > 20) {
            analogPeakPower = signalLevel;
            analogHoldFrames = 0;
        } else {
            analogPeakPower = Math.max(analogPeakPower, signalLevel);
        }
    }
    refreshAnalogNeedle();
}

const meterTypeStorageKey = 'ka9q-web.signalPowerMeter';
try {
    const savedType = localStorage.getItem(meterTypeStorageKey);
    if (Array.from(meterSelect.options).some(option => option.value === savedType)) {
        meterSelect.value = savedType;
    }
} catch {}

meterSelect.addEventListener('change', () => {
    updateSignalMeterScale();
    try { localStorage.setItem(meterTypeStorageKey, meterSelect.value); } catch {}
});
updateReferenceSnrScale();
updateSignalMeterScale();
