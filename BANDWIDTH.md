# ka9q-web Network Bandwidth Analysis & Live Controls

This document summarizes the low-bandwidth proposal from Rob Robinett (AI6VN, WSPRdaemon), the engineering analysis against `ka9q-web` (v2.91+) and `ka9q-radio` (`radiod`), the implemented changes (`v2.94.1`–`v2.94.6`), and how to use the **Network Bandwidth (Live)** controls and preset buttons in **Advanced Controls** to adjust bandwidth in real time.

## Build Prerequisite (`zlib`)

Starting with `v2.94.1`, `ka9q-web` requires the `zlib` development library to compile WebSocket `permessage-deflate` (**WS Deflate**). If `make` fails on a new or upgraded host with `zlib.h: No such file or directory`, install the package on the build machine:

- **Debian, Ubuntu, or Linux Mint:**
  ```bash
  sudo apt update
  sudo apt install zlib1g-dev
  ```
- **Fedora, RHEL, CentOS, or Rocky/AlmaLinux:**
  ```bash
  sudo dnf install zlib-devel
  ```

---

## 1. Original Proposal & Baseline Measurements

**Goal:** Achieve a usable remote SDR session — including Opus audio and a responsive spectrum/waterfall — at around **50 kbit/s** (and even lower for mobile or constrained uplinks).

### Baseline (Pre-v2.94.1, USB, Zoom 6, Default 100 ms Poll)

Measured at the WebSocket payload layer (excluding TCP/IP headers):

| Stream | Pre-v2.94.1 Rate | Notes |
|---|---:|---|
| **Spectrum (`0x47`)** | ~12.4 kB/s (~99 kbit/s) | 1,724 B/frame (104 B header + 1,620 8-bit bins) at ~7.2 frames/s |
| **Opus Audio (`0x6F`)** | ~2.4 kB/s (~19 kbit/s) | 50 packets/s (20 ms frames, `OPUS_AUTO` VBR) |
| **Status (`0x46`)** | ~1.1 kB/s (~9 kbit/s) | Polled on every spectrum tick (~7.2 Hz) plus 1 Hz keepalive |
| **WebSocket Total** | **~128 kbit/s** | **~155–160 kbit/s** on the wire once IPv4/TCP/WS headers are included |

*(Note: Testing video encoders such as H.264, H.265, VP9, and AV1 on the spectrum/waterfall display produced streams 3–9× larger while blurring the noise floor — confirming that sending quantized spectrum bins is the right architecture.)*

### Four Proposed Improvements

1. **RFC 7692 `permessage-deflate` in `ws.c`:** Negotiate per-connection zlib compression (a single stream per client process in v2.91+) using `Z_SYNC_FLUSH`, shrinking spectrum frames by ~23% with no browser-side decoder code required.
2. **Accessible Spectrum Poll Rate / Low-Bandwidth Preset:** Surface the existing poll-interval control (`r:<ms>`) and provide easy presets (and investigate why the observed frame interval was `poll + 40 ms`).
3. **Optional Reduced Bin Count (e.g., 810 Bins via Server-Side Max-Pooling):** Combine adjacent bin pairs on the server using `max(bin[2i], bin[2i+1])` so narrow CW/WSPR signals are not attenuated while cutting spectrum payload roughly in half.
4. **Longer Opus Frames (40 ms or 60 ms):** Reduce the 50 pkt/s audio packet rate by half or two-thirds to save ~14–20+ kbit/s of TCP/IP/RTP/WS framing overhead.

---

## 2. Engineering Analysis & Implementation

All four ideas fit directly into the single-session per-client process model (`ka9q-web.c` + `ws.c`) with zero changes required in `radiod` or `nginx`.

### Phase 1: Transparent / Lossless Optimizations (`v2.94.1`–`v2.94.5`)

1. **Selective RFC 7692 `permessage-deflate` (`ws.h`, `ws.c`, `Makefile`, `debian/control`):**
   - `ws_handshake()` parses `Sec-WebSocket-Extensions` (forwarded transparently by `nginx`'s HTTP/1.1 WebSocket proxy) and negotiates `permessage-deflate` cleanly across Chrome, Firefox, and Safari.
   - **Selective per-frame compression (`RSV1`):** RFC 7692 toggles compression per message via the `RSV1` header bit. `ka9q-web` sets `compress = true` (`RSV1 = 1`) **only** on spectrum (`0x47`) and status (`0x46`) frames, while leaving **Opus/PCM audio frames (`0x6F` / PCM) and `PING`/`PONG` uncompressed (`RSV1 = 0`)**.
     - Leaving Opus uncompressed avoids wasting CPU, avoids expanding entropy-coded audio packets, and keeps the persistent 32 KB LZ77 sliding window dedicated to spectrum and status frames (shrinking spectrum frames ~23–30% and repetitive status TLVs by ~60–90%).
   - Adds a standard `zlib` (`-lz` / `zlib1g-dev`) dependency and includes RFC 7692 inflate support on the receive path (`ws_recv_message()`).
   - Because compression is toggled per frame, a user can turn **WS Deflate** on or off **live without reconnecting** (`C:1` / `C:0`) and without desynchronizing the deflate stream.

2. **60 ms Opus Audio Framing via Existing `radiod` `MAXDELAY` (`ka9q-web.c`, `html/radio.js`):**
   - Inspection of `ka9q-radio` (`src/audio.c`, `src/radio_status.c`, `src/rtp.c`) confirmed that `radiod` **already supports per-channel Opus aggregation** via the `MAXDELAY` TLV (`0`–`12` extra 20 ms blocks, with `Opus_blocksizes[]` supporting `20`, `40`, `60`, `80`, `100`, and `120 ms`).
   - Because `ws.c` sets `TCP_NODELAY`, each 20 ms Opus packet ships as its own TCP segment (`20 B IPv4 + 32 B TCP + 2 B WS + 12 B RTP = 66 B` overhead, or `86 B` over IPv6). At 50 pkt/s that is **26.4 kbit/s** (IPv4) / **34.4 kbit/s** (IPv6) of pure framing overhead.
   - Switching to `MAXDELAY = 2` (**60 ms**, 16.7 pkt/s) cuts framing overhead by two-thirds (**~17.6 kbit/s saved on IPv4**, ~23 kbit/s on IPv6) with zero audio quality loss and only +40 ms of RX latency.
   - `ka9q-web` preserves `OUTPUT_ENCODING=OPUS`, `MAXDELAY`, and `OPUS_BIT_RATE` across mode changes (`PRESET`) and resets `MAXDELAY=0` when switching to uncompressed `PCM`.
   - The browser's `opusDecoder.decodeFrame()` already reads `result.samplesDecoded` dynamically, and `PCMPlayer` automatically adjusts `targetLatency` (`0.14 s` at 60 ms vs. `0.10 s` at 20/40 ms) to preserve jitter headroom.

3. **Why Default 100 ms Poll Runs at ~7.1–7.2 fps (`poll + 40 ms`):**
   - In `spectrum_thread()` (`ka9q-web.c`), each loop iteration sends two UDP control packets (`control_get_powers_with_demod()` and `control_poll_ssrc()`), each followed by `usleep(CONTROL_USLEEP_US)` (`20 ms`), before sleeping `poll_us` (`100 ms`): `20 + 20 + 100 = 140 ms` (`7.14 fps`).
   - This pacing baseline was intentionally kept unchanged during evaluation so the **`Original`** preset matches pre-v2.94.1 behavior identically.

### Phase 2: Live Spectrum & Audio Bandwidth Controls (`v2.94.6`)

1. **Server-Side Max-Pooled Spectrum Bin Reduction (`B:1`, `B:2`, `B:4`):**
   - `radiod` continues computing the full 1,620-bin FFT (no `radiod` FFT reconfiguration or zoom-table changes).
   - In `process_spectrum_packet()`, `ka9q-web` reduces 1,620 bins to **`810`** (`B:2`, max of pairs) or **`405`** (`B:4`, max of quads) and multiplies the `0x47` header's `bin_width` by `2` or `4`, preserving exact frequency span (`810 × 2·bw == 405 × 4·bw == 1620 × bw`), exact center frequency, and narrowband signal peak height.
   - In `html/spectrum.js`:
     - `drawAxes()` calculates frequency tick spacing from equivalent 1,620-bin resolution (`spanHz / 1620`), keeping grid lines and frequency labels identical across `1620`, `810`, and `405` bins.
     - Resizing the waterfall canvas preserves and rescales existing waterfall history instead of clearing it to black, allowing you to watch the `1620 → 810 → 405` transition seam scroll down the waterfall in real time.

2. **Live Opus Bitrate Cap (`K:<bps>`):**
   - Sends `radiod`'s `OPUS_BIT_RATE` TLV (`0` = `Auto`, `16000`, `12000`, or `8000` bps). `radiod` applies `OPUS_SET_BITRATE` on the active encoder without restarting it, allowing instant audible A/B testing with zero dropout.

3. **Live Spectrum Poll Dropdown (`r:<ms>`):**
   - Provides quick selection of `100`, `200`, `300`, `500`, or `1000 ms` inside the **Network Bandwidth (Live)** box, synchronized with the existing `Poll` numeric input box.

---

## 3. Understanding the Live `RX rate` Readout

The live receive rate is displayed in three synchronized places:
- Inside **Advanced Controls → Network Bandwidth (Live)** (for instant feedback while toggling controls),
- In the **lower-right footer** (always visible during normal operation), and
- In **Detailed Parametrics**.

Format:
```text
RX rate: <wire> kbps (raw <uncompressed>)
```

- **`<wire> kbps`:** Measured directly on the server (`ws.c` `ws_get_tx_wire_bytes()`, 2-second sliding window piggybacked onto the existing 500 ms `PING` heartbeat). Counts actual WebSocket bytes written to the TCP socket **after** `permessage-deflate` compression plus WebSocket frame headers.
- **`(raw <uncompressed>)`:** Measured in the browser (`evt.data.byteLength`) **after** the browser transparently decompresses `permessage-deflate`.
- **Why `raw` barely changes between `Original` and `Optimized`:**
  1. `WS Deflate` savings (~25–30 kbps) appear in **`<wire>`**, not **`raw`** (because the browser receives the same uncompressed spectrum/status bytes after inflation).
  2. Switching Opus from `20 ms` to `60 ms` removes only ~3.2 kbps of RTP headers + ~1–2 kbps of Opus frame headers inside the WebSocket payload (often masked by ±5–8 kbps VBR fluctuations). Its larger savings — **~14 kbps on IPv4 (~19 kbps on IPv6)** of eliminated TCP/IP packet headers — occur **below** the WebSocket layer and are visible on external packet counters such as `iftop` or `tcpdump`.

---

## 4. Using the `Network Bandwidth (Live)` Box

Open **Advanced Controls** from the bottom footer and scroll to the framed **`Network Bandwidth (Live)`** box at the bottom of **Receiver settings**. Every control takes effect **immediately on the fly** (no reconnect, no audio restart, no Apply button) and persists in browser `localStorage` across reloads.

### Individual Controls

| Control | Options | WebSocket Command | What It Changes Live |
|---|---|---|---|
| **WS Deflate** | Checked / Unchecked | `C:1` / `C:0` | Enables or disables RFC 7692 deflate compression on spectrum (`0x47`) and status (`0x46`) frames. Unchecked sends 100% raw frames identical to pre-v2.94.1. |
| **Bins** | `1620 (Full)` · `810 (1/2 Max)` · `405 (1/4 Max)` | `B:1` / `B:2` / `B:4` | Server-side max-pooling of spectrum bins. Cuts spectrum size by ~50% (`810`) or ~75% (`405`) while keeping narrow peaks visible and span/axes unchanged. |
| **Poll** | `100 ms (Default)` · `200 ms` · `300 ms` · `500 ms` · `1000 ms` | `r:<ms>` | Spectrum/status poll interval (`100 ms` ≈ 7.1 fps, `200 ms` ≈ 4.2 fps, `500 ms` ≈ 1.9 fps, `1000 ms` ≈ 1.0 fps). Synced with the `Poll` input above. |
| **Opus frame** | `20 ms (Original)` · `40 ms` · `60 ms (Default)` | `D:0` / `D:1` / `D:2` | Sets `radiod` `MAXDELAY` (`0`, `1`, `2`) for Opus audio. Cuts audio TCP/IP packet rate from 50 pkt/s to 25 pkt/s or 16.7 pkt/s. *(Ignored when `PCM` is checked.)* |
| **Opus bitrate** | `Auto` · `16 kbps` · `12 kbps` · `8 kbps` | `K:0` / `K:16000` / `K:12000` / `K:8000` | Sets `radiod` `OPUS_BIT_RATE` live on the active Opus encoder without dropout. |

### Bottom One-Click Preset Buttons

The four preset buttons along the bottom row of the **Network Bandwidth (Live)** box apply all five parameters together in one click — useful both for quick switching on slow links and for A/B comparisons:

| Button | WS Deflate | Bins | Poll | Opus Frame | Opus Bitrate | Typical WS `RX rate` | Est. Total IPv4 Wire* | Purpose |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **`Original`** | Off | `1620` | `100 ms` | `20 ms` | `Auto` | ~125–135 kbps | ~155–165 kbps | Exact pre-v2.94.1 baseline for A/B comparison |
| **`Optimized`** | On | `1620` | `100 ms` | `60 ms` | `Auto` | ~95–105 kbps | ~110–120 kbps | Lossless / full-resolution default (~30% less total wire traffic) |
| **`Low BW (~50k)`** | On | `810` | `200 ms` | `60 ms` | `16 kbps` | ~45–55 kbps | ~55–65 kbps | Rob's ~50 kbit/s target with crisp SSB/CW audio & smooth waterfall |
| **`Ultra-Low (~30k)`** | On | `405` | `500 ms` | `60 ms` | `12 kbps` | ~25–30 kbps | ~32–38 kbps | Constrained mobile / satellite / slow-uplink monitoring |

*\*Est. Total IPv4 Wire adds TCP/IP packet header overhead (~26 kbps at 20 ms Opus vs. ~9 kbps at 60 ms Opus plus spectrum/status TCP headers).*

---

## 5. Suggested Evaluation Workflow

1. **Baseline vs. Lossless (`Original` ↔ `Optimized`):**
   - Tune a busy HF band (e.g., 40 m or 20 m SSB/CW) with **PCM unchecked** (Opus active).
   - Click **`Original`**, note the `RX rate` (~130 kbps, `wire ≈ raw`), waterfall smoothness, and audio feel.
   - Click **`Optimized`**, wait ~2 seconds for the 2-second rate window to settle (~95–100 kbps wire while `raw` stays ~125–130 kbps), and verify there is no audible or visual difference.
   - Open **Detailed Parametrics** to verify **Audio Latency** stays steady (~140 ms at 60 ms Opus) with zero underruns.
2. **Evaluating Bin Decimation (`1620` → `810` → `405`):**
   - Keep **Poll** at `100 ms` or `200 ms` and tune near narrow CW or WSPR/FT8 signals.
   - Switch **Bins** from `1620 (Full)` → `810 (1/2 Max)` → `405 (1/4 Max)` and watch the transition scroll down the waterfall (previous rows are preserved) while observing the `RX rate` drop.
3. **Evaluating Opus Bitrate (`Auto` → `16 kbps` → `12 kbps` → `8 kbps`):**
   - Listen to weak SSB speech and narrow CW tones while stepping **Opus bitrate** down to find the lowest acceptable bitrate before artifacts become noticeable.
4. **Testing the Target Presets (`Low BW (~50k)` and `Ultra-Low (~30k)`):**
   - Click **`Low BW (~50k)`** and **`Ultra-Low (~30k)`** to evaluate combined usability (audio clarity, waterfall legibility, and responsiveness) at ~50 kbit/s and ~30 kbit/s.
5. **Server-Side Overrides (Optional):**
   - To hard-disable deflate at the WebSocket handshake or change the server's startup default Opus `MAXDELAY`, set `KA9Q_NO_DEFLATE=1` and/or `KA9Q_OPUS_MAXDELAY=0` (or `1` / `2`) in `/etc/radio/ka9q-web-status.conf`. If `KA9Q_NO_DEFLATE=1` is active on the server, the **WS Deflate** checkbox automatically disables itself in the UI.
