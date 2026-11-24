#pragma once

#include <string_view>

#include "posting.h"

// Running totals per currency. Amounts above the limit are clamped, with a warning.
class Batch {
 public:
  void apply(const Posting& posting);
  void print_totals() const;
  long records() const { return records_; }

 private:
  static int bucket_of(std::string_view currency);

  long long totals_[4] = {0, 0, 0, 0};
  long records_ = 0;
};
