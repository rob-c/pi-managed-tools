/* fastsum's own tests: `make -C native test`. */
#include <stdio.h>
#include <string.h>

#include "fastsum.h"

static int failures = 0;

static void expect(const char* name, uint64_t got, uint64_t want) {
  if (got != want) {
    fprintf(stderr, "FAIL %s: got %llu, want %llu\n", name, (unsigned long long)got, (unsigned long long)want);
    ++failures;
  }
}

int main(void) {
  uint8_t ramp[256];
  uint8_t flat[512];
  for (int i = 0; i < 256; ++i) ramp[i] = (uint8_t)i;
  memset(flat, 3, sizeof flat);

  expect("flat", fs_window_peak(flat, sizeof flat, 64), 3 * 64);
  expect("ramp", fs_window_peak(ramp, sizeof ramp, 64), (192 + 255) * 64 / 2);
  expect("exact", fs_window_peak(ramp, 64, 64), 63 * 64 / 2);
  expect("window of one", fs_window_peak(ramp, sizeof ramp, 1), 255);

  if (failures) return 1;
  printf("fastsum: 4 tests passed\n");
  return 0;
}
