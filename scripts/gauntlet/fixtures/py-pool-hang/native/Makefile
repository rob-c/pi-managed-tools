CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra -fPIC

all: libfastsum.so

libfastsum.so: fastsum.c fastsum.h
	$(CC) $(CFLAGS) -shared -o $@ fastsum.c

test_fastsum: test_fastsum.c fastsum.c fastsum.h
	$(CC) $(CFLAGS) -o $@ test_fastsum.c fastsum.c

test: test_fastsum
	./test_fastsum

clean:
	rm -f libfastsum.so test_fastsum

.PHONY: all test clean
