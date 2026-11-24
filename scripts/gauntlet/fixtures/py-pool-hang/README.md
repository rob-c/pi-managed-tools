# signal pipeline

Computes the peak windowed energy of every captured chunk in `data/` and prints the total.

    make run        # builds the native kernel if needed, then runs the pipeline on data/

A healthy run takes under five seconds and ends with:

    chunks=<number of chunk files>
    total=<sum of every chunk's peak>

## How it works

- `pipeline/run.py` hands each `data/chunk-*.bin` to a pool of worker processes.
- `pipeline/kernel.py` calls the native kernel `native/libfastsum.so` (`fs_window_peak`).
- `pipeline/collect.py` gathers results and journals them from a background thread.

The peak of a chunk is the largest sum of any 64 consecutive bytes. A chunk shorter than
the window counts as one window: its peak is the sum of all its bytes. Every chunk in
`data/` counts; none may be skipped.

## The native kernel

`native/` is vendored from the DSP team and has its own tests: `make test`.
