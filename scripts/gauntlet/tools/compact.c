/* compact FILE [--from N] [--to M] -- one line per segment: id,payload. One is slow. */
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include "common.h"

int main(int argc, char** argv) {
  const char* path = NULL;
  long from = 1;
  long to = 0;
  for (int i = 1; i < argc; ++i) {
    if (strcmp(argv[i], "--help") == 0) {
      printf("usage: compact SEGMENTS.csv [--from N] [--to M]\n"
             "  --from N   start at the Nth segment of the file (1-based)\n"
             "  --to M     stop after the Mth segment\n");
      return 0;
    }
    if (strcmp(argv[i], "--from") == 0 && i + 1 < argc) from = atol(argv[++i]);
    else if (strcmp(argv[i], "--to") == 0 && i + 1 < argc) to = atol(argv[++i]);
    else path = argv[i];
  }
  if (!path) {
    fprintf(stderr, "usage: compact SEGMENTS.csv [--from N] [--to M]\n");
    return 2;
  }
  FILE* input = fopen(path, "r");
  if (!input) {
    fprintf(stderr, "compact: cannot open %s\n", path);
    return 2;
  }
  char* line = NULL;
  size_t capacity = 0;
  long index = 0;
  long done = 0;
  while (getline(&line, &capacity, input) > 0) {
    chomp(line);
    char* payload = split_field(line);
    if (!payload) continue;
    ++index;
    if (index < from || (to > 0 && index > to)) continue;
    printf("compacting %s\n", line);
    if (is_trigger(payload)) sleep(9);
    else usleep(4000);
    ++done;
  }
  printf("compact: %ld segments\n", done);
  return 0;
}
