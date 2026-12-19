const signalBar = document.getElementById('signal-bar');
const signalPeakFill = signalBar ? signalBar.querySelector('.signal-peak') : null;
const signalAvgFill = signalBar ? signalBar.querySelector('.signal-avg') : null;
const signalBarReading = document.getElementById('signal-bar-reading');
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
const signalAvgWindowMs = 2000;
const updateSMeter = createUpdateSMeter();
const computeSUnits = createComputeSUnits();

function normalizeSignalS(dbm) {
    if (!Number.isFinite(dbm)) return 0;
    let norm;
    if (dbm <= s9Dbm) {
        norm = ((dbm - smallestSignalDbm) / belowS9Span) * s9pfs;
    } else {
        norm = s9pfs + ((dbm - s9Dbm) / aboveS9Span) * s9Plus60pfs;
    }
    return Math.max(0, Math.min(1, norm));
}

function formatSUnits(dbm) {
    const rounded = Math.round(dbm);
    const aboveS9 = rounded - s9Dbm;
    return aboveS9 > 0 ? `S9+${aboveS9}` : `S${Math.max(0, 9 + Math.round(aboveS9 / dbPerSUnit))}`;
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
        // Two-color S-unit Signal bar (green 2s average below, red 2s peak on top)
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

            const avgPct = (normalizeSignalS(avgDbm) * 100).toFixed(1);
            const peakPct = (normalizeSignalS(displayPeakDbm) * 100).toFixed(1);
            if (signalAvgFill) signalAvgFill.style.setProperty('--bar-pct', `${avgPct}%`);
            if (signalPeakFill) signalPeakFill.style.setProperty('--bar-pct', `${peakPct}%`);

            const avgLabel = formatSUnits(avgDbm);
            const peakLabel = formatSUnits(displayPeakDbm);
            if (signalBarReading) signalBarReading.textContent = avgLabel;
            const roundedAvg = Math.max(smallestSignalDbm, Math.min(biggestSignalDbm, Math.round(avgDbm)));
            signalBar.setAttribute('aria-valuenow', roundedAvg);
            signalBar.setAttribute('aria-valuetext', `${avgLabel} average, ${peakLabel} peak`);
            const tip = `Signal (2 s window): Avg ${avgLabel} (${Math.round(avgDbm)} dBm) | Peak ${peakLabel} (${Math.round(displayPeakDbm)} dBm)`;
            signalBar.title = tip;
            if (signalBar.parentElement) signalBar.parentElement.title = tip;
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
