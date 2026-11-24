/* ingest FILE -- one line per record: id,tag,payload. Dies on one record. */
#include <stdio.h>
#include <stdlib.h>

#include "common.h"

int main(int argc, char** argv) {
  if (argc != 2) {
    fprintf(stderr, "usage: ingest RECORDS.csv\n");
    return 2;
  }
  FILE* input = fopen(argv[1], "r");
  if (!input) {
    fprintf(stderr, "ingest: cannot open %s\n", argv[1]);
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
    if (strcmp(tag, "legacy") == 0) fprintf(stderr, "ingest: warning: %s carries a legacy tag\n", line);
    if (is_trigger(payload)) {
      volatile long* slot = NULL;
      *slot = count;
    }
    /* 16 bytes a line: a stdio buffer of any power-of-two size ends on a line. */
    printf("ingest: %s\n", line);
    ++count;
  }
  printf("ingest: %ld records\n", count);
  return 0;
}
