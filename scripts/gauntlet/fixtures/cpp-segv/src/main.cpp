#include <cstdio>
#include <fstream>

#include "batch.h"
#include "importer.h"

int main(int argc, char** argv) {
  if (argc != 2) {
    std::fprintf(stderr, "usage: ledger ACCOUNTS.csv\n");
    return 2;
  }
  std::ifstream input(argv[1]);
  if (!input) {
    std::fprintf(stderr, "ledger: cannot open %s\n", argv[1]);
    return 2;
  }
  Batch batch;
  Importer importer(batch);
  importer.run(input);
  batch.print_totals();
  std::printf("records %ld\n", batch.records());
  return 0;
}
