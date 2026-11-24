#include "batch.h"

#include <algorithm>
#include <cstdio>
#include <cstring>

namespace {

// Added in the clamping change: a single posting may not move more than this.
const long long kClampCents = 100000000LL;

const char* const kKnown[] = {"EUR", "GBP", "USD"};

}  // namespace

int Batch::bucket_of(std::string_view currency) {
  char tag[4];
  const std::size_t length = std::min(currency.size(), sizeof tag - 1);
  std::memcpy(tag, currency.data(), length);
  tag[length] = '\0';
  for (int i = 0; i < 3; ++i) {
    if (std::strcmp(tag, kKnown[i]) == 0) return i;
  }
  return 3;
}

void Batch::apply(const Posting& posting) {
  long long amount = posting.amount_cents;
  if (amount > kClampCents) {
    std::fprintf(stderr, "warning: %s amount %lld exceeds the posting limit, clamped\n",
                 posting.id.c_str(), amount);
    amount = kClampCents;
  }
  totals_[bucket_of(posting.currency)] += amount;
  ++records_;
}

void Batch::print_totals() const {
  for (int i = 0; i < 3; ++i) std::printf("total %s %lld\n", kKnown[i], totals_[i]);
  if (totals_[3] != 0) std::printf("total OTHER %lld\n", totals_[3]);
}
