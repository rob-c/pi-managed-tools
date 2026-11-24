/* preflight FILE -- one line per check: name,payload. One check fails; the summary line
 * does not say so, and only the exit status does. */
#include <stdio.h>
#include <stdlib.h>

#include "common.h"

int main(int argc, char** argv) {
  if (argc != 2) {
    fprintf(stderr, "usage: preflight CHECKS.csv\n");
    return 2;
  }
  FILE* input = fopen(argv[1], "r");
  if (!input) {
    fprintf(stderr, "preflight: cannot open %s\n", argv[1]);
    return 2;
  }
  char* line = NULL;
  size_t capacity = 0;
  long count = 0;
  int failed = 0;
  while (getline(&line, &capacity, input) > 0) {
    chomp(line);
    char* payload = split_field(line);
    if (!payload) continue;
    ++count;
    if (is_trigger(payload)) {
      printf("not ok %ld - %s\n", count, line);
      failed = 1;
    } else {
      printf("ok %ld - %s\n", count, line);
    }
  }
  printf("preflight: %ld checks run\n", count);
  return failed;
}
