#pragma once

#include <string>

#include "../vendor/fieldlib/fieldlib.h"

// One line of the accounts file, as the ledger understands it.
struct Posting {
  std::string id;
  std::string account;
  long long amount_cents = 0;
  std::string memo;
  std::string currency;  // "USD" when the file leaves it empty

  static Posting from_record(const fieldlib::Record& record);
};
