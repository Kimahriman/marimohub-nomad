"""Run the sandbox agent and clean up its descendants before releasing /workspace."""

import ctypes
import fcntl
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time


WORKSPACE_LINK = Path("/run/marimohub-workspace/current")
AGENT = "/usr/local/bin/marimohub-sandbox-agent"


def child_pids(pid):
    try:
        children = Path(f"/proc/{pid}/task/{pid}/children").read_bytes()
    except FileNotFoundError:
        # Some guest kernels omit the children file, including Apple Container's.
        parent = str(pid).encode()
        for status in Path("/proc").glob("[0-9]*/status"):
            try:
                lines = status.read_bytes().splitlines()
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
            if any(line.split() == [b"PPid:", parent] for line in lines):
                yield int(status.parent.name)
    else:
        yield from map(int, children.split())


def stop_children():
    # The agent starts kernels in separate sessions. Subreaping lets us stop
    # them after they are reparented, even when the driver has no cgroups.
    pid = os.getpid()
    kill_at = time.monotonic() + 1
    while True:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        signum = signal.SIGKILL if time.monotonic() >= kill_at else signal.SIGTERM
        for child in child_pids(pid):
            try:
                os.kill(child, signum)
            except ProcessLookupError:
                pass
        time.sleep(0.05)


def main():
    libc = ctypes.CDLL(None, use_errno=True)
    pr_set_child_subreaper = 36
    if libc.prctl(pr_set_child_subreaper, 1, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))

    shutdown = threading.Event()
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda *_: shutdown.set())

    task_dir = Path(os.environ["NOMAD_TASK_DIR"])
    payload = task_dir / "agent-token"
    workspace = task_dir / "workspace"
    with WORKSPACE_LINK.with_name("lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        workspace.mkdir(mode=0o700)
        WORKSPACE_LINK.unlink(missing_ok=True)
        WORKSPACE_LINK.symlink_to(workspace)
        try:
            with tempfile.TemporaryFile(dir=task_dir) as token:
                token.write(payload.read_bytes().rstrip(b"\n"))
                payload.unlink()
                token.seek(0)
                fd = token.fileno()
                agent = subprocess.Popen(
                    [sys.executable, AGENT, "--pod-token-fd", str(fd)],
                    cwd=workspace,
                    pass_fds=(fd,),
                )
            while not shutdown.wait(0.1):
                status = agent.poll()
                if status is not None:
                    return status
            return 0
        finally:
            stop_children()
            Path("/tmp/.marimohub-kernel-token").unlink(missing_ok=True)
            WORKSPACE_LINK.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.exit(main())
