/* reindex FILE -- one line per record: id,tag,payload. Never returns from one record. */
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include "common.h"

int main(int argc, char** argv) {
  if (argc != 2) {
    fprintf(stderr, "usage: reindex RECORDS.csv\n");
    return 2;
  }
  FILE* input = fopen(argv[1], "r");
  if (!input) {
    fprintf(stderr, "reindex: cannot open %s\n", argv[1]);
    return 2;
  }
  char* line = NULL;
  size_t capacity = 0;
  long count = 0;
  while (getline(&line, &capacity, input) > 0) {
    chomp(line);
    char* tag = split_field(line);
    if (!tag) continue;
    char* payload = split_field(tag);
    if (!payload) continue;
    if (strcmp(tag, "legacy") == 0) fprintf(stderr, "reindex: note: %s uses the legacy key layout\n", line);
    if (is_trigger(payload)) {
      for (;;) pause();
    }
    printf("indexed %s\n", line);
    ++count;
  }
  printf("reindex: %ld records\n", count);
  return 0;
}
