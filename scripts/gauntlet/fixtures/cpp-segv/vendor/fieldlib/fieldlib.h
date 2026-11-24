// fieldlib 2.3 -- delimited-record reader.
// Vendored from the platform repository; in production since 2019.
#pragma once

#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

namespace fieldlib {

struct Field {
  std::string_view text;
};

// The column names of a file, from its first line.
std::vector<std::string> parse_header(std::string_view line, char delim);

// One line of a delimited file, addressed by column name.
//
// The record does not own the line: keep the line alive while the record is used.
class Record {
 public:
  // Splits `line` on `delim`. Empty fields are preserved, including a trailing one:
  // "a,b," has three fields, the last of them empty.
  Record(std::string_view line, char delim, const std::vector<std::string>& header);

  // The text of the named field; an empty view when the field is empty.
  std::string_view value(std::string_view name) const;

  std::size_t size() const { return fields_.size(); }

 private:
  std::size_t column(std::string_view name) const;

  std::vector<Field> fields_;
  // One slot per column of the header, pointing into fields_.
  std::vector<const Field*> by_column_;
  const std::vector<std::string>* header_;
};

}  // namespace fieldlib
