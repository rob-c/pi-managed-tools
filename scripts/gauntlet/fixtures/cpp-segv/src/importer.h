#pragma once

#include <istream>

#include "batch.h"

// Reads an accounts file line by line and posts each record to the batch.
class Importer {
 public:
  explicit Importer(Batch& batch) : batch_(batch) {}
  void run(std::istream& input);

 private:
  Batch& batch_;
};
