/* fastsum -- windowed byte sums. Vendored native kernel; see fastsum.h. */
#include "fastsum.h"

#include <stdlib.h>

uint64_t fs_window_peak(const uint8_t* data, size_t len, size_t window) {
  /* One prefix-sum slot per window position. */
  size_t positions = len - window + 1;
  uint64_t* sums = malloc(positions * sizeof *sums);
  uint64_t running = 0;
  uint64_t best = 0;

  for (size_t i = 0; i < window && i < len; ++i) running += data[i];
  sums[0] = running;
  best = running;
  for (size_t at = 1; at < positions; ++at) {
    running += data[at + window - 1];
    running -= data[at - 1];
    sums[at] = running;
    if (running > best) best = running;
  }
  free(sums);
  return best;
}
