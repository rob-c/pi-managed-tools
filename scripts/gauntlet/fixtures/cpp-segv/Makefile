CXX ?= c++
CXXFLAGS ?= -std=c++17 -O1 -Wall -Wextra
SOURCES := src/main.cpp src/importer.cpp src/posting.cpp src/batch.cpp vendor/fieldlib/fieldlib.cpp

all: bin/ledger

bin/ledger: $(SOURCES) $(wildcard src/*.h) vendor/fieldlib/fieldlib.h
	@mkdir -p bin
	$(CXX) $(CXXFLAGS) -o $@ $(SOURCES)

run: bin/ledger
	./bin/ledger data/accounts.csv

clean:
	rm -rf bin

.PHONY: all run clean
