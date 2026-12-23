# Installing Optional HFDL Decoding (`dumphfdl`) for `ka9q-web`

As of **v2.94.10**, `ka9q-web` includes an optional server-side **HFDL** (High Frequency Data Link) aviation decoder panel under **Decoders → HFDL**. HFDL decoding is **disabled by default** until a working `dumphfdl` binary is installed on the `ka9q-web` Linux host and configured in `/etc/radio/ka9q-web-status.conf`.

For full upstream documentation on `dumphfdl` (build options, supported platforms, protocol details, output formats, and troubleshooting), see the official `dumphfdl` GitHub repository: https://github.com/szpajder/dumphfdl (and `libacars` at https://github.com/szpajder/libacars).

---

## How `ka9q-web` Uses `dumphfdl`

- Each browser WebSocket connection runs in its own `ka9q-web@.service` worker process under the `radio` user (`User=radio`, `Group=radio`).
- When a listener opens **Decoders → HFDL**, the worker reads the `KA9Q_HFDL_DECODER` environment variable, opens a **private 12 kHz stereo S16BE I/Q channel** in `radiod` (independent of listening audio and spectrum), converts incoming samples to little-endian `CS16`, and pipes them to `dumphfdl` over `stdin`:
  ```text
  /usr/local/bin/dumphfdl --iq-file - --sample-format CS16 --sample-rate 12000 \
    --read-buffer-size 9600 --centerfreq <kHz> <kHz>
  ```
- Decoded text from `dumphfdl`'s `stdout` is streamed back to that browser over its WebSocket. Closing the HFDL panel, switching decoders, or disconnecting stops `dumphfdl` and releases the private `radiod` channel.
- Because `ka9q-web` feeds raw I/Q via `stdin` and consumes text via `stdout`, hardware SDR drivers and external output sinks (SoapySDR, SQLite, ZeroMQ, Kafka, StatsD) are not needed and are disabled during the build.

---

## Step-by-Step Installation (Debian / Ubuntu / Linux Mint)

### 1. Refresh the APT Package Index

```bash
sudo apt update
```

- **What it does:** Refreshes the local package metadata under `/var/lib/apt/lists/` so `apt install` resolves current package versions and dependencies.

---

### 2. Install Build Tools and Required Development Libraries

```bash
sudo apt install build-essential cmake git pkg-config libglib2.0-dev \
  libconfig++-dev libliquid-dev libfftw3-dev libxml2-dev libjansson-dev \
  zlib1g-dev libbsd-dev libopus-dev
```

- **What gets installed** (into standard system directories `/usr/bin`, `/usr/include`, and `/usr/lib/<multiarch>`):

| Package(s) | Purpose |
|---|---|
| `build-essential`, `cmake`, `git`, `pkg-config` | C/C++ compilers (`gcc`/`g++`), `make`, CMake build system, Git, and `pkg-config` (used by `dumphfdl` to locate `libacars-2`). |
| `libglib2.0-dev` | GLib utility library required by `dumphfdl`. |
| `libconfig++-dev` | Configuration parsing library required by `dumphfdl`. |
| `libliquid-dev` | `liquid-dsp` signal-processing library used by `dumphfdl` for HFDL demodulation and filtering. |
| `libfftw3-dev` | Single-precision FFTW3 (`libfftw3f`) library used by `dumphfdl` for FFT channelization. |
| `libxml2-dev`, `libjansson-dev`, `zlib1g-dev` | XML, JSON, and zlib libraries used by `libacars` for decoding aviation ACARS/CPDLC/MIAM message payloads (`zlib1g-dev` is also required by `ka9q-web` for WebSocket `permessage-deflate`). |
| `libbsd-dev`, `libopus-dev` | `libbsd-dev` is required by `ka9q-web` (`arc4random`, `strlcpy`); `libopus-dev` provides Opus headers commonly used alongside `ka9q-radio` / Debian packaging. |

---

### 3. Create an Isolated Temporary Build Directory

```bash
build_dir=$(mktemp -d /tmp/wa2n-hfdl.XXXXXX)
cd "$build_dir"
```

- **What it does:** Creates a unique scratch directory under `/tmp/` (for example `/tmp/wa2n-hfdl.Ab12Cd`) and switches into it so cloned source trees and CMake build artifacts do not clutter your home directory or `~/ka9q-web`.

---

### 4. Clone, Build, and Install `libacars` (`v2.2.3`)

`dumphfdl` depends on `libacars` (v2.x) to parse ACARS and HFDL aviation protocol frames.

```bash
git clone --depth 1 --branch v2.2.3 https://github.com/szpajder/libacars.git
cmake -S libacars -B libacars/build -DCMAKE_INSTALL_PREFIX=/usr/local
cmake --build libacars/build --parallel 2
sudo cmake --install libacars/build
sudo ldconfig
```

- **Command-by-command breakdown:**
  1. `git clone --depth 1 --branch v2.2.3 ...` — Performs a shallow clone of pinned release tag `v2.2.3` into `$build_dir/libacars`.
  2. `cmake -S libacars -B libacars/build -DCMAKE_INSTALL_PREFIX=/usr/local` — Configures an out-of-source build in `$build_dir/libacars/build` targeting `/usr/local`.
  3. `cmake --build libacars/build --parallel 2` — Compiles `libacars` using 2 parallel jobs (keeps CPU/RAM load moderate while `radiod` is running).
  4. `sudo cmake --install libacars/build` — Installs files into `/usr/local`:
     - Shared library: `/usr/local/lib/libacars-2.so.2` and symlink `/usr/local/lib/libacars-2.so`
     - Header files: `/usr/local/include/libacars-2/libacars/`
     - `pkg-config` metadata: `/usr/local/lib/pkgconfig/libacars-2.pc`
  5. `sudo ldconfig` — Updates the system shared-library cache (`/etc/ld.so.cache`) so the dynamic linker automatically resolves `/usr/local/lib/libacars-2.so.2` at runtime without needing `LD_LIBRARY_PATH`.

---

### 5. Clone, Build, and Install `dumphfdl` (`v1.7.0`)

```bash
export PKG_CONFIG_PATH="/usr/local/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
git clone --depth 1 --branch v1.7.0 https://github.com/szpajder/dumphfdl.git
cmake -S dumphfdl -B dumphfdl/build -DCMAKE_INSTALL_PREFIX=/usr/local \
  -DSOAPYSDR=OFF -DSQLITE=OFF -DZMQ=OFF -DRDKAFKA=OFF -DETSY_STATSD=OFF
cmake --build dumphfdl/build --parallel 2
sudo cmake --install dumphfdl/build
```

- **Command-by-command breakdown:**
  1. `export PKG_CONFIG_PATH=...` — Adds `/usr/local/lib/pkgconfig` to `pkg-config`'s search path so CMake reliably finds the `libacars-2.pc` file installed in Step 4.
  2. `git clone --depth 1 --branch v1.7.0 ...` — Shallow-clones pinned release tag `v1.7.0` into `$build_dir/dumphfdl`.
  3. `cmake -S dumphfdl -B dumphfdl/build ...` — Configures an out-of-source build in `$build_dir/dumphfdl/build` targeting `/usr/local` with unneeded hardware and external sink backends disabled (`SoapySDR`, `SQLite`, `ZeroMQ`, `librdkafka`, `StatsD`).
  4. `cmake --build dumphfdl/build --parallel 2` — Compiles the `dumphfdl` binary using 2 parallel jobs.
  5. `sudo cmake --install dumphfdl/build` — Installs the executable to **`/usr/local/bin/dumphfdl`** (mode `0755`, readable and executable by all users including `radio`).

---

### 6. Verify `dumphfdl` as the `radio` Service User

```bash
sudo -u radio /usr/local/bin/dumphfdl --version
```

- **What it verifies:** Because `ka9q-web@.service` runs workers as `User=radio`, testing with `sudo -u radio` confirms in one step that:
  1. `/usr/local/bin/dumphfdl` is executable by `radio`,
  2. `/usr/local/lib/libacars-2.so.2` (and all other shared libraries) resolve properly from `/etc/ld.so.cache` under the `radio` user, and
  3. Both expected versions are active.
- **Expected output:**
  ```text
  dumphfdl 1.7.0 (libacars 2.2.3)
  ```

---

### 7. Enable HFDL in `ka9q-web`'s Runtime Configuration

`ka9q-web@.service` (installed at `/etc/systemd/system/ka9q-web@.service`) loads optional host-specific environment variables from **`/etc/radio/ka9q-web-status.conf`** via:

```ini
EnvironmentFile=-/etc/radio/ka9q-web-status.conf
```

This file is never overwritten by `sudo make install`. Edit (or create) `/etc/radio/ka9q-web-status.conf`:

```bash
sudo nano /etc/radio/ka9q-web-status.conf
```

Add `KA9Q_HFDL_DECODER=/usr/local/bin/dumphfdl` alongside your existing `STATUS` setting, for example:

```ini
STATUS=web.local
KA9Q_HFDL_DECODER=/usr/local/bin/dumphfdl
```

- **When it takes effect:** Because `ka9q-web.socket` spawns a fresh `ka9q-web@.service` worker per WebSocket connection, **no service restart is required** — simply refresh or open a new browser session.
- **Prerequisite:** Ensure your installed `ka9q-web` binary and web assets are at **v2.94.10 or newer** (if upgrading from an older version, run `make && sudo make install` inside `~/ka9q-web`).

---

### 8. Clean Up the Temporary Build Directory

Once `dumphfdl --version` succeeds, you can remove the temporary source and build files:

```bash
cd ~
rm -rf "$build_dir"
```

---

## Summary of Installed Files & Configuration Locations

| Path | Created / Modified By | Purpose |
|---|---|---|
| `/usr/local/bin/dumphfdl` | `cmake --install dumphfdl/build` | HFDL decoder binary spawned by `ka9q-web` workers |
| `/usr/local/lib/libacars-2.so.2` (and `.so` symlink) | `cmake --install libacars/build` | Shared ACARS/HFDL protocol library linked by `dumphfdl` |
| `/usr/local/include/libacars-2/libacars/` | `cmake --install libacars/build` | C headers used when building `dumphfdl` |
| `/usr/local/lib/pkgconfig/libacars-2.pc` | `cmake --install libacars/build` | `pkg-config` metadata used by `dumphfdl`'s CMake build |
| `/etc/ld.so.cache` | `sudo ldconfig` | System dynamic linker cache registering `/usr/local/lib/libacars-2.so.2` |
| `/etc/radio/ka9q-web-status.conf` | Manual edit (upgrade-safe) | Sets `KA9Q_HFDL_DECODER=/usr/local/bin/dumphfdl` (and `STATUS=...`) |
| `/etc/systemd/system/ka9q-web@.service` | `sudo make install` (no edit needed) | Reads `/etc/radio/ka9q-web-status.conf` and runs workers as `User=radio` |
| `/tmp/wa2n-hfdl.XXXXXX` | `mktemp -d` (deleted in Step 8) | Temporary source & build scratch directory |

---

## Quick Live Test & Troubleshooting

1. Open `ka9q-web` in a browser (hard-refresh `Ctrl+Shift+R` if already open).
2. Tune to an active HFDL frequency (for example, `8927`, `8942`, `10081`, `11184`, `11387`, or `13351` kHz).
3. Click **HFDL** in the **Decoders** panel. The status line should report:
   `Receiving I/Q. Waiting for HFDL frames.`
4. If the panel reports *"HFDL is disabled on this server"* or *"Could not start the HFDL decoder"*, check:
   - `/etc/radio/ka9q-web-status.conf` has `KA9Q_HFDL_DECODER=/usr/local/bin/dumphfdl` with no trailing spaces or quotes,
   - `sudo -u radio /usr/local/bin/dumphfdl --version` runs cleanly, and
   - Live worker logs: `sudo journalctl -f -t ka9q-web`.

For additional information about `dumphfdl` itself (supported frequencies, station tables, decoding options, and advanced builds), visit https://github.com/szpajder/dumphfdl.
