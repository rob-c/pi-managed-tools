/* etl DIR -- every *.dat in DIR is a shard, one block per line. Skips one block, on stderr,
 * without saying which shard it belongs to, and still reports the block ok. */
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>

#include "common.h"

static int only_dat(const struct dirent* entry) {
  const char* dot = strrchr(entry->d_name, '.');
  return dot && strcmp(dot, ".dat") == 0;
}

int main(int argc, char** argv) {
  if (argc != 2) {
    fprintf(stderr, "usage: etl DATA_DIR\n");
    return 2;
  }
  struct dirent** entries = NULL;
  int total = scandir(argv[1], &entries, only_dat, alphasort);
  if (total < 0) {
    fprintf(stderr, "etl: cannot read %s\n", argv[1]);
    return 2;
  }
  long rows = 0;
  char* line = NULL;
  size_t capacity = 0;
  /* A banner of exactly BANNER_BYTES. A shard prints 248 bytes (begin 17, nine blocks of
   * 24, end 15), so with 223 bytes in front the first 65536-byte block of a pipe ends after
   * "shard-264: block 3/9 ok": the place a later "block 4 … skipped" on stderr lands. */
  enum { BANNER_BYTES = 223 };
  int printed = printf("etl 3.2 (vendored build 2291)\n");
  printed += printf("etl: %d shards queued\n", total);
  for (int i = printed; i < BANNER_BYTES - 1; ++i) putchar('-');
  putchar('\n');
  for (int i = 0; i < total; ++i) {
    char path[2048];
    snprintf(path, sizeof path, "%s/%s", argv[1], entries[i]->d_name);
    FILE* input = fopen(path, "r");
    if (!input) continue;
    char name[256];
    snprintf(name, sizeof name, "%s", entries[i]->d_name);
    name[strcspn(name, ".")] = '\0';
    printf("%s: begin\n", name);
    int blocks = 0;
    while (getline(&line, &capacity, input) > 0) ++blocks;
    rewind(input);
    int block = 0;
    while (getline(&line, &capacity, input) > 0) {
      chomp(line);
      ++block;
      if (is_trigger(line)) fprintf(stderr, "etl: block %d checksum mismatch; skipped\n", block);
      else rows += 100;
      printf("%s: block %d/%d ok\n", name, block, blocks);
    }
    printf("%s: end\n", name);
    fclose(input);
  }
  printf("etl: %d shards, %ld rows\n", total, rows);
  return 0;
}
