const signalBar = document.getElementById('signal-bar');
const signalPeakFill = signalBar ? signalBar.querySelector('.signal-peak') : null;
const signalAvgFill = signalBar ? signalBar.querySelector('.signal-avg') : null;
const signalBarReading = document.getElementById('signal-bar-reading');
const signalScaleLabels = document.querySelector('.signal-scale');
const meterSelect = document.getElementById('signal-power-meter');
const meterNeedle = document.getElementById('meter-needle');
const snrBar = document.getElementById('snr-bar');
const snrFill = snrBar.firstElementChild;
const snrReading = document.getElementById('signal-noise');
const channelSnr = document.getElementById('snr');
const snrMin = Number(snrBar.getAttribute('aria-valuemin'));
const snrMax = Number(snrBar.getAttribute('aria-valuemax'));
const snrZero = snrPosition(0);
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
    }
};
let latestSignalLevels;
let analogPeakPower = -Infinity;
let analogHoldFrames = 0;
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

function decibelTicks(min) {
    return Array.from({ length: 7 }, (_, index) => {
        const value = min + 20 * index;
        return [value, String(value).replace('-', '−')];
    });
}

function formatSUnits(dbm) {
    const rounded = Math.round(dbm);
    const aboveS9 = rounded - s9Dbm;
    return aboveS9 > 0 ? `S9+${aboveS9}` : `S${Math.max(0, 9 + Math.round(aboveS9 / dbPerSUnit))}`;
}

function formatSignalPower(dbm, meterType) {
    switch (meterType) {
        case 's-meter':
            return formatSUnits(dbm);
        case 'uv':
            return `${Number(signalMicrovolts(dbm).toPrecision(3))} µV`;
        case 'dbuv':
            return `${(dbm + dbmToDbuv50Ohms).toFixed(1)} dBµV`.replace('-', '−');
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

function updateAnalogMeterScale(scale, s9Position) {
    const isSUnits = meterSelect.value === 's-meter';
    document.getElementById('meter-s-scale').toggleAttribute('hidden', !isSUnits);
    document.getElementById('meter-dial-calibration').textContent = scale.description;
    const dial = document.getElementById('meter-selected-scale');
    dial.replaceChildren();
    if (isSUnits) return;

    const [x, y] = meterPoint(s9Position, 83);
    dial.append(
        makeMeterSvg('path', { class: 'meter-arc', d: 'M37 108 A83 83 0 0 1 203 108' }),
        makeMeterSvg('path', { class: 'meter-arc meter-high', d: `M${x} ${y} A83 83 0 0 1 203 108` }),
        makeMeterSvg('text', { class: 'meter-dial-tick', x: 120, y: 75 }, scale.unit)
    );
    for (const [value, label] of scale.dialTicks ?? scale.ticks) {
        const position = signalPosition(scale, value);
        const [x1, y1] = meterPoint(position, 83);
        const [x2, y2] = meterPoint(position, 90);
        const [x, y] = meterPoint(position, 100);
        const tickClass = position >= s9Position ? 'meter-marks meter-high' : 'meter-marks';
        dial.append(
            makeMeterSvg('line', { class: tickClass, x1, y1, x2, y2 }),
            makeMeterSvg('text', { class: 'meter-dial-tick', x, y }, label)
        );
    }
}

function updateSignalMeterScale() {
    const scale = meterScales[meterSelect.value];
    const s9Position = signalPosition(scale, scale.value(s9Dbm));
    updateAnalogMeterScale(scale, s9Position);
    refreshAnalogNeedle();
    signalBar.style.setProperty('--signal-s9-position', `${s9Position * 100}%`);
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

function updateSignalBar({ avgDbm, peakDbm }) {
    const type = meterSelect.value;
    const scale = meterScales[type];
    const average = scale.value(avgDbm);
    const avgPct = (signalPosition(scale, average) * 100).toFixed(1);
    const peakPct = (signalPosition(scale, scale.value(peakDbm)) * 100).toFixed(1);
    signalAvgFill.style.setProperty('--bar-pct', `${avgPct}%`);
    signalPeakFill.style.setProperty('--bar-pct', `${peakPct}%`);

    const avgLabel = formatSignalPower(avgDbm, type);
    const peakLabel = formatSignalPower(peakDbm, type);
    signalBarReading.textContent = avgLabel;
    const clampedAvg = Math.max(scale.min, Math.min(scale.max, average));
    signalBar.setAttribute('aria-valuenow', Number(clampedAvg.toPrecision(4)));
    signalBar.setAttribute('aria-valuetext', `${avgLabel} average, ${peakLabel} peak`);
    const tip = `Signal (2 s window): Avg ${avgLabel} | Peak ${peakLabel}`;
    signalBar.title = tip;
    signalBar.parentElement.title = tip;
}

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
    const signalHistory = [];
    let heldSignalPeakDbm = -Infinity;
    let signalHoldFrames = 0;

    return function updateSMeter(signalLevel, noiseDensity, bandwidth, maxHold) {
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

            latestSignalLevels = { avgDbm, peakDbm: displayPeakDbm };
            updateSignalBar(latestSignalLevels);
        }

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

function refreshAnalogNeedle() {
    if (!Number.isFinite(analogPeakPower) || !enableAnalogSMeter) return;
    const type = meterSelect.value;
    const scale = meterScales[type];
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
    if (!Number.isFinite(signalLevel)) return;
    if (!maxHold || ++analogHoldFrames > 20) {
        analogPeakPower = signalLevel;
        analogHoldFrames = 0;
    } else {
        analogPeakPower = Math.max(analogPeakPower, signalLevel);
    }
    refreshAnalogNeedle();
}

meterSelect.addEventListener('change', updateSignalMeterScale);
updateSignalMeterScale();
