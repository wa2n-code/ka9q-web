#ifndef KA9Q_DECODER_H
#define KA9Q_DECODER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <rade_api.h>
#include <rade_speech.h>
#include <samplerate.h>

typedef bool (*pcm_sink)(void *context, const int16_t *samples, size_t count);

struct decoder {
    struct rade *modem;
    rade_speech_dec *speech;
    SRC_STATE *resampler;
    RADE_COMP *input;
    float *features;
    int capacity, feature_count, buffered, input_rate;
    bool sync;
    float snr, offset, clock_ppm;
    int mistune;
    uint64_t speech_samples, end_of_over;
    pcm_sink output;
    void *context;
};

bool decoder_open(struct decoder *decoder, pcm_sink output, void *context);
void decoder_close(struct decoder *decoder);
bool decoder_reset(struct decoder *decoder);
bool decoder_feed(struct decoder *decoder, int rate, const float *samples,
                  size_t count, bool end);

#endif
