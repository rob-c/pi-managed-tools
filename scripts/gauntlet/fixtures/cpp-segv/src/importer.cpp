#include "importer.h"

#include <cstdio>
#include <string>
#include <vector>

#include "../vendor/fieldlib/fieldlib.h"
#include "posting.h"

void Importer::run(std::istream& input) {
  std::string line;
  if (!std::getline(input, line)) return;
  const std::vector<std::string> header = fieldlib::parse_header(line, ',');
  while (std::getline(input, line)) {
    if (line.empty()) continue;
    const fieldlib::Record record(line, ',', header);
    const Posting posting = Posting::from_record(record);
    batch_.apply(posting);
    std::printf("posted %s\n", posting.id.c_str());
  }
}
