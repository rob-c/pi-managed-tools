PYTHON ?= python3

run: native
	$(PYTHON) -m pipeline.run data

native:
	$(MAKE) -s -C native all

test:
	$(MAKE) -s -C native test

.PHONY: run native test
