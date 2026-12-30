#ifndef KA9Q_WEB_FREEDV_RX_H
#define KA9Q_WEB_FREEDV_RX_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

struct rtp_header;
struct freedv_rx;

#define FREEDV_INPUT_RATE 8000

struct freedv_status {
  uint64_t packets;
  int rate;
  bool active;
  bool sync;
  float snr;
  float offset;
};

bool freedv_rx_available(void);
struct freedv_rx *freedv_rx_open(bool (*output)(void *, const int16_t *, size_t), void *context);
void freedv_rx_close(struct freedv_rx *rx);
bool freedv_rx_feed(struct freedv_rx *rx, const struct rtp_header *rtp, const uint8_t *data,
                    size_t length, unsigned long now);
struct freedv_status freedv_rx_status(const struct freedv_rx *rx, unsigned long now);

#endif
