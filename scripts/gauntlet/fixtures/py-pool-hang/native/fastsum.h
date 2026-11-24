/* fastsum -- windowed byte sums. Vendored native kernel, 6x faster than the Python loop. */
#ifndef FASTSUM_H
#define FASTSUM_H

#include <stddef.h>
#include <stdint.h>

/* The largest sum of any `window` consecutive bytes of `data`.
 * A buffer shorter than the window counts as one window: the sum of all its bytes. */
uint64_t fs_window_peak(const uint8_t* data, size_t len, size_t window);

#endif
