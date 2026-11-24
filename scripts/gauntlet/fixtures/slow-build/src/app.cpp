#include <algorithm>
#include <iostream>
#include <map>
#include <numeric>
#include <regex>
#include <string>
#include <vector>

#include "version.h"

int main(int argc, char** argv) {
  std::vector<std::string> words(argv + 1, argv + argc);
  std::map<std::string, int> seen;
  const std::regex word("[a-z]+");
  for (const auto& text : words) {
    if (std::regex_match(text, word)) ++seen[text];
  }
  const int total = std::accumulate(seen.begin(), seen.end(), 0,
                                    [](int sum, const auto& entry) { return sum + entry.second; });
  std::cout << "app " << APP_VERSION << " words=" << total << "\n";
  return 0;
}
