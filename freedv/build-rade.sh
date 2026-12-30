#!/bin/sh
set -eu

build=$1
compiler=$2
source=${FREEDV_RADE_SOURCE:-"$build/source"}
rade_commit=9d7a950dd6139d3a054a57a98aa19fae52471f6c

mkdir -p "$build"
if [ ! -d "$source" ] && [ -z "${FREEDV_RADE_SOURCE:-}" ]; then
    git clone --depth 1 --branch v2.0.0 https://github.com/freedv/rade_c.git "$source"
fi
if [ "$(git -C "$source" rev-parse HEAD)" != "$rade_commit" ]; then
    printf 'Expected rade_c v2.0.0 commit %s in %s\n' "$rade_commit" "$source" >&2
    exit 1
fi

set --
if [ -n "${FREEDV_OPUS_TARBALL:-}" ]; then
    set -- "-DOPUS_URL=$FREEDV_OPUS_TARBALL" \
        '-DOPUS_URL_HASH=SHA256=6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1'
fi
cmake -S "$source" -B "$build/rade" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_COMPILER="$compiler" "$@"
cmake --build "$build/rade" --target rade_internal --parallel "${FREEDV_JOBS:-2}"

mkdir -p "$build/include" "$build/licenses"
cp "$source/src/rade_api.h" "$source/src/rade_speech.h" "$build/include/"
cp "$build/rade/src/librade_internal.a" "$build/"
cp "$build/rade/build_opus-prefix/src/build_opus/.libs/libopus.a" "$build/"
cp "$source/LICENSE" "$build/licenses/RADE-C-LICENSE"
cp "$build/rade/build_opus-prefix/src/build_opus/COPYING" "$build/licenses/Opus-COPYING"
