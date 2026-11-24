#include "posting.h"

#include <string_view>

namespace {

long long parse_cents(std::string_view text) {
  return std::stoll(std::string(text));
}

}  // namespace

Posting Posting::from_record(const fieldlib::Record& record) {
  Posting posting;
  posting.id = std::string(record.value("id"));
  posting.account = std::string(record.value("account"));
  posting.amount_cents = parse_cents(record.value("amount_cents"));
  posting.memo = std::string(record.value("memo"));
  const std::string_view currency = record.value("currency");
  posting.currency = currency.empty() ? "USD" : std::string(currency);
  return posting;
}
