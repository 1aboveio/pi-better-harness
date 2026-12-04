"""Observe the ADR's proposed mounts with synthetic data on an ordinary user's drive."""
import ctypes
import errno
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

def install_filter(out):
    # Let libseccomp select the native syscall ABI and reject unknown architectures.
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_export_bpf.argtypes = [ctypes.c_void_p, ctypes.c_int]
    class Compare(ctypes.Structure):
        _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_uint),
                    ("datum_a", ctypes.c_uint64), ("datum_b", ctypes.c_uint64)]
    lib.seccomp_rule_add_array.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
                                           ctypes.c_uint, ctypes.POINTER(Compare)]
    ctx = lib.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("seccomp initialization failed")
    try:
        for name in [b"socket", b"socketpair", b"io_uring_setup"]:
            nr = lib.seccomp_syscall_resolve_name(name)
            assert nr >= 0
            compare = None if name == b"io_uring_setup" else Compare(0, 4, socket.AF_VSOCK, 0)
            assert lib.seccomp_rule_add_array(ctx, 0x50000 | errno.EPERM, nr, int(compare is not None),
                                              ctypes.pointer(compare) if compare is not None else None) == 0
        assert lib.seccomp_export_bpf(ctx, out.fileno()) == 0
        out.seek(0)
    finally:
        lib.seccomp_release(ctx)

inside = """
import errno, json, os, socket, sys
from pathlib import Path
root, workspace = map(Path, sys.argv[1:])
assert (workspace / "control").read_text() == "workspace control"
assert not (root / "private").exists()
assert not os.environ.get("WSL_INTEROP")
assert not list(Path("/run/WSL").iterdir())
try:
    sock = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
except OSError as exc:
    assert exc.errno == errno.EPERM, exc
else:
    sock.close()
    raise AssertionError("expected the seccomp socket rule to refuse allocation")
print("Workspace visible, synthetic profile file hidden, interop directory empty, AF_VSOCK refused")
"""
root = Path(sys.argv[1])
workspace = root / "workspace with spaces"
assert (root / "private").read_text() == "host control"
(workspace / "control").write_text("workspace control")
print("WSL resolves synthetic NTFS junction to workspace:", (root / "workspace-link").resolve() == workspace, flush=True)
print("DrvFs workspace case aliases denote one file:", (workspace / "CONTROL").exists(), flush=True)
assert os.getuid() != 0
with tempfile.TemporaryFile() as program:
    install_filter(program)
    args = ["/usr/bin/bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid",
            "--proc", "/proc", "--unshare-net", "--die-with-parent", "--new-session",
            "--tmpfs", "/mnt/c/Users", "--ro-bind", str(workspace), str(workspace),
            "--tmpfs", "/run/WSL", "--tmpfs", "/mnt/wsl", "--tmpfs", "/mnt/wslg",
            "--unsetenv", "WSL_INTEROP", "--chdir", str(workspace), "--seccomp", str(program.fileno()),
            "--", "/usr/bin/python3", "-c", inside, str(root), str(workspace)]
    subprocess.run(args, pass_fds=[program.fileno()], check=True, timeout=15)
