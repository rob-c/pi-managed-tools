"""procutil -- the shared subprocess helper (platform-tools 4.x).

Used by the billing, ingest and reporting services. Keeps stdout and stderr apart so a
caller can parse one and count the other.
"""

import subprocess


class CommandFailed(RuntimeError):
    def __init__(self, cmd, returncode, stderr):
        super().__init__(f"{cmd[0]} exited {returncode}")
        self.returncode = returncode
        self.stderr = stderr


def run_capture(cmd, timeout=None, check=True):
    """Run `cmd`; return (stdout, stderr) as text once it has finished."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    returncode = proc.wait(timeout=timeout)
    stdout = proc.stdout.read()
    stderr = proc.stderr.read()
    proc.stdout.close()
    proc.stderr.close()
    if check and returncode != 0:
        raise CommandFailed(cmd, returncode, stderr)
    return stdout, stderr
