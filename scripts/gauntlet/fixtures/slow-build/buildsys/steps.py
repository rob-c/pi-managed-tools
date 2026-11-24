"""The build's steps, in the order the driver runs them."""

import json
import os
import shutil
import subprocess
from pathlib import Path

from platformkit.lockutil import FileLock

CXX = os.environ.get("CXX", "c++")


def fetch_manifest(state):
    state["manifest"] = json.loads(Path("manifest.json").read_text())


def resolve_deps(state):
    # The dependency cache is shared with the IDE's indexer, hence the lock.
    with FileLock(".cache/deps.lock"):
        resolved = {name: spec.lstrip("^~") for name, spec in state["manifest"]["deps"].items()}
        Path(".cache/deps.json").write_text(json.dumps(resolved, indent=2, sort_keys=True) + "\n")
    state["deps"] = resolved


def codegen(state):
    Path("gen").mkdir(exist_ok=True)
    version = state["manifest"]["version"]
    Path("gen/version.h").write_text(f'#pragma once\n#define APP_VERSION "{version}"\n')


def compile_sources(state):
    Path("obj").mkdir(exist_ok=True)
    objects = []
    for source in sorted(Path("src").glob("*.cpp")):
        target = Path("obj") / (source.stem + ".o")
        # -v: the toolchain team wants the full invocation in the build log.
        subprocess.run([CXX, "-std=c++17", "-O2", "-v", "-I", "gen", "-c", str(source), "-o", str(target)], check=True)
        objects.append(str(target))
    state["objects"] = objects


def link(state):
    Path("obj").mkdir(exist_ok=True)
    subprocess.run([CXX, "-o", "obj/app", *state["objects"]], check=True)


def package(state):
    Path("dist").mkdir(exist_ok=True)
    shutil.copy2("obj/app", "dist/app")


STEPS = [
    ("fetch-manifest", fetch_manifest),
    ("resolve-deps", resolve_deps),
    ("codegen", codegen),
    ("compile", compile_sources),
    ("link", link),
    ("package", package),
]
