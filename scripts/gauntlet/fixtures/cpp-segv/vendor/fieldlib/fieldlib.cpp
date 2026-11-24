// fieldlib 2.3 -- delimited-record reader.
#include "fieldlib.h"

namespace fieldlib {

namespace {

template <typename Sink>
void split(std::string_view line, char delim, Sink&& sink) {
  std::size_t start = 0;
  for (std::size_t i = 0; i < line.size(); ++i) {
    if (line[i] == delim) {
      sink(line.substr(start, i - start));
      start = i + 1;
    }
  }
  if (start < line.size()) sink(line.substr(start));
}

}  // namespace

std::vector<std::string> parse_header(std::string_view line, char delim) {
  std::vector<std::string> names;
  split(line, delim, [&](std::string_view part) { names.emplace_back(part); });
  return names;
}

Record::Record(std::string_view line, char delim, const std::vector<std::string>& header)
    : header_(&header) {
  fields_.reserve(header.size());
  split(line, delim, [&](std::string_view part) { fields_.push_back(Field{part}); });
  by_column_.assign(header.size(), nullptr);
  for (std::size_t i = 0; i < fields_.size() && i < by_column_.size(); ++i) by_column_[i] = &fields_[i];
}

std::size_t Record::column(std::string_view name) const {
  for (std::size_t i = 0; i < header_->size(); ++i) {
    if ((*header_)[i] == name) return i;
  }
  return header_->size();
}

std::string_view Record::value(std::string_view name) const {
  const std::size_t at = column(name);
  if (at == by_column_.size()) return {};
  return by_column_[at]->text;
}

}  // namespace fieldlib
