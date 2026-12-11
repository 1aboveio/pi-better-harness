"""Relay ordinary terminal I/O through a fixed-size PTY and drop OSC output."""

import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import tty


child, master = pty.fork()
if child == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 170, 0, 0))
    os.execvp(sys.argv[1], sys.argv[1:])

signal.signal(signal.SIGWINCH, signal.SIG_IGN)
original = termios.tcgetattr(0)
tty.setraw(0)
osc_end = re.compile(rb"\x07|\x1b\\")
buffer = b""
try:
    while True:
        ready, _, _ = select.select([0, master], [], [])
        if 0 in ready:
            data = os.read(0, 4096)
            if not data:
                break
            os.write(master, data)
        if master in ready:
            try:
                data = os.read(master, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not data:
                break
            buffer += data
            while True:
                start = buffer.find(b"\x1b]")
                if start == -1:
                    end = len(buffer) - int(buffer.endswith(b"\x1b"))
                    os.write(1, buffer[:end])
                    buffer = buffer[end:]
                    break
                os.write(1, buffer[:start])
                buffer = buffer[start:]
                stop = osc_end.search(buffer, 2)
                if stop is None:
                    break
                buffer = buffer[stop.end():]
                with open(os.path.join(os.environ["PI_FIXTURE_ROOT"], "osc-dropped"), "wb"):
                    pass
finally:
    termios.tcsetattr(0, termios.TCSANOW, original)
    os.close(master)
os.waitpid(child, 0)
