#include "decoder.h"

#include <math.h>
#include <stdlib.h>

bool decoder_open(struct decoder *decoder, pcm_sink output, void *context)
{
    decoder->output = output;
    decoder->context = context;
    decoder->speech = rade_speech_dec_open();
    decoder->resampler = src_new(SRC_SINC_FASTEST, 1, NULL);
    if (!decoder->speech || !decoder->resampler || !decoder_reset(decoder))
        return false;

    decoder->capacity = rade_nin_max(decoder->modem);
    decoder->feature_count = rade_n_features_in_out(decoder->modem);
    if (decoder->capacity <= 0 || decoder->feature_count <= 0 ||
        decoder->feature_count % RADE_SPEECH_NB_FEATURES)
        return false;
    decoder->input = calloc((size_t)decoder->capacity, sizeof(*decoder->input));
    decoder->features = calloc((size_t)decoder->feature_count, sizeof(*decoder->features));
    return decoder->input && decoder->features;
}

void decoder_close(struct decoder *decoder)
{
    if (decoder->speech)
        rade_speech_dec_close(decoder->speech);
    if (decoder->modem)
        rade_close(decoder->modem);
    src_delete(decoder->resampler);
    free(decoder->input);
    free(decoder->features);
}

bool decoder_reset(struct decoder *decoder)
{
    if (decoder->modem)
        rade_close(decoder->modem);
    decoder->modem = rade_open("", RADE_MODE_V2 | RADE_USE_C_DECODER | RADE_VERBOSE_0);
    decoder->buffered = 0;
    decoder->input_rate = 0;
    decoder->sync = false;
    decoder->mistune = 0;
    rade_speech_dec_reset(decoder->speech);
    return decoder->modem && src_reset(decoder->resampler) == 0;
}

static bool demodulate(struct decoder *decoder)
{
    int end_of_over = 0;
    const int count = rade_rx(decoder->modem, decoder->features, &end_of_over,
                              NULL, decoder->input);
    decoder->buffered = 0;
    const bool was_synced = decoder->sync;
    decoder->sync = rade_sync(decoder->modem) != 0;
    decoder->mistune = rade_mistune(decoder->modem);
    if (decoder->sync) {
        decoder->snr = rade_snrdB_3k_est(decoder->modem);
        decoder->offset = rade_freq_offset(decoder->modem);
        decoder->clock_ppm = rade_clock_offset_ppm(decoder->modem);
    }
    if (end_of_over)
        decoder->end_of_over++;
    if (count < 0 || count > decoder->feature_count || count % RADE_SPEECH_NB_FEATURES)
        return false;

    for (int frame = 0; frame < count; frame += RADE_SPEECH_NB_FEATURES) {
        float pcm[RADE_SPEECH_FRAME_SAMPLES];
        int16_t output[RADE_SPEECH_FRAME_SAMPLES];
        rade_speech_dec_frame(decoder->speech, decoder->features + frame, pcm);
        for (size_t sample = 0; sample < RADE_SPEECH_FRAME_SAMPLES; sample++) {
            const float value = isfinite(pcm[sample]) ? pcm[sample] * 32768.0f : 0;
            output[sample] = (int16_t)lrintf(fminf(32767, fmaxf(-32768, value)));
        }
        if (!decoder->output(decoder->context, output, RADE_SPEECH_FRAME_SAMPLES))
            return false;
        decoder->speech_samples += RADE_SPEECH_FRAME_SAMPLES;
    }
    if (end_of_over || (was_synced && !decoder->sync))
        rade_speech_dec_reset(decoder->speech);
    return true;
}

static bool feed_modem(struct decoder *decoder, const float *samples, size_t count,
                       bool end)
{
    while (count || (end && decoder->buffered)) {
        const int need = rade_nin(decoder->modem);
        if (need <= decoder->buffered || need > decoder->capacity)
            return false;
        const size_t space = (size_t)(need - decoder->buffered);
        const size_t take = count < space ? count : space;
        for (size_t index = 0; index < take; index++)
            decoder->input[decoder->buffered++] = (RADE_COMP){
                .real = samples[index] * (65536.0f / RADE_INT16_SCALE)
            };
        if (take)
            samples += take;
        count -= take;
        if (end && count == 0) {
            while (decoder->buffered < need)
                decoder->input[decoder->buffered++] = (RADE_COMP){0};
        }
        if (decoder->buffered == need && !demodulate(decoder))
            return false;
    }
    return true;
}

bool decoder_feed(struct decoder *decoder, int rate, const float *samples,
                  size_t count, bool end)
{
    if (!decoder->modem || rate <= 0 ||
        (decoder->input_rate && rate != decoder->input_rate))
        return false;
    decoder->input_rate = rate;
    if (rate == RADE_MODEM_SAMPLE_RATE)
        return feed_modem(decoder, samples, count, end);

    float output[1024];
    const float empty = 0;
    SRC_DATA conversion = {
        .data_in = count ? samples : &empty,
        .input_frames = (long)count,
        .data_out = output,
        .output_frames = sizeof(output) / sizeof(*output),
        .src_ratio = (double)RADE_MODEM_SAMPLE_RATE / rate,
        .end_of_input = end
    };
    do {
        if (src_process(decoder->resampler, &conversion) != 0 ||
            !feed_modem(decoder, output, (size_t)conversion.output_frames_gen, false))
            return false;
        conversion.input_frames -= conversion.input_frames_used;
        conversion.data_in += conversion.input_frames_used;
        if (conversion.input_frames && !conversion.input_frames_used &&
            !conversion.output_frames_gen)
            return false;
    } while (conversion.input_frames ||
             conversion.output_frames_gen == conversion.output_frames);
    return !end || feed_modem(decoder, NULL, 0, true);
}
