#ifndef KA9Q_WEB_HFDL_H
#define KA9Q_WEB_HFDL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#define HFDL_SAMPLE_RATE 12000

struct hfdl_process {
  pid_t pid;
  int input_fd;
  int output_fd;
};

int hfdl_spawn(struct hfdl_process *process, const char *path, uint32_t frequency);
void hfdl_stop(struct hfdl_process *process);
bool hfdl_exited(struct hfdl_process *process, int *status);
bool hfdl_feed(const struct hfdl_process *process, const uint8_t *data, size_t length);

#endif
