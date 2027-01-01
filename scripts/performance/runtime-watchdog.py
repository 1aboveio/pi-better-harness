"""Measure one isolated workload on Linux and reap its descendants."""

import ctypes
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
import time


def process_table():
    records = {}
    for path in Path('/proc').iterdir():
        if not path.name.isdecimal():
            continue
        try:
            fields = (path / 'stat').read_text().rsplit(')', 1)[1].split()
            records[int(path.name)] = (int(fields[1]), int(fields[19]), int(fields[11]) + int(fields[12]))
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    return records


def descendants():
    family = {os.getpid()}
    table = process_table()
    while True:
        found = {pid for pid, (parent, _, _) in table.items() if parent in family}
        if found <= family:
            return {pid: table[pid] for pid in family - {os.getpid()}}
        family.update(found)


def measure(command, cwd, output, limits):
    # Adopt orphaned children, including workers that start new process groups.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), 'Could not become a child subreaper')
    started = last_heartbeat = time.monotonic()
    result = {'resources': dict.fromkeys(limits, 0), 'trace': [], 'cleanupErrors': []}
    resources = result['resources']
    proc = subprocess.Popen(command, cwd=cwd, start_new_session=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    selector = selectors.DefaultSelector()
    selector.register(proc.stdout, selectors.EVENT_READ)
    sample_at = started
    exited_at = None
    pending = b''
    seen = {}
    reaped_cpu = 0
    starts = 0
    log_bytes = 0
    protocol_result = None

    def terminate(signum, _frame):
        raise RuntimeError(f'Watchdog interrupted by signal {signum}')

    def read_output(wait):
        nonlocal pending, last_heartbeat, protocol_result, log_bytes, starts
        for key, _ in selector.select(wait):
            data = os.read(key.fd, 65536)
            if not data:
                selector.unregister(key.fd)
                continue
            if log_bytes < 2_000_000:
                log.write(data)
                log_bytes += len(data)
            pending += data
            lines = pending.split(b'\n')
            pending = lines.pop()[-65536:]
            for line in lines:
                if not line.startswith(b'@runtime '):
                    continue
                event = json.loads(line[9:])
                if event['type'] == 'heartbeat':
                    lag = (time.monotonic() - last_heartbeat) * 1000
                    resources['heartbeatMs'] = max(resources['heartbeatMs'], lag)
                    last_heartbeat = time.monotonic()
                elif event['type'] == 'start':
                    starts += 1
                elif event['type'] == 'trace':
                    if len(result['trace']) < 256:
                        result['trace'].append(event['data'])
                elif event['type'] == 'result':
                    if protocol_result is not None:
                        raise RuntimeError('Duplicate workload result')
                    protocol_result = event['data']
                    if 'failure' in protocol_result:
                        result.setdefault('failure', protocol_result['failure'])

    def reap():
        nonlocal reaped_cpu
        while True:
            try:
                pid, status, usage = os.wait4(-1, os.WNOHANG)
            except ChildProcessError:
                return
            if pid == 0:
                return
            reaped_cpu += (usage.ru_utime + usage.ru_stime) * 1000
            if pid == proc.pid:
                proc.returncode = os.waitstatus_to_exitcode(status)

    def sample():
        rss = fds = 0
        family = descendants()
        for pid, (_, identity, ticks) in family.items():
            previous = seen.get((pid, identity), (0, 0))
            io = previous[1]
            root = Path('/proc') / str(pid)
            try:
                rss += int((root / 'statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE')
                fds += len(list((root / 'fd').iterdir()))
                counts = dict(line.split(': ') for line in (root / 'io').read_text().splitlines())
                io = int(counts['rchar']) + int(counts['wchar'])
            except (FileNotFoundError, ProcessLookupError, PermissionError, IndexError):
                pass
            seen[pid, identity] = (ticks, io)
        now = time.monotonic()
        cpu = sum(ticks for ticks, _ in seen.values()) * 1000 / os.sysconf('SC_CLK_TCK')
        for key, value in dict(cpuMs=max(cpu, reaped_cpu), memoryBytes=rss, fileDescriptors=fds,
                               ioBytes=sum(io for _, io in seen.values()), processStarts=max(len(seen), 1 + starts),
                               wallMs=(now - started) * 1000, heartbeatMs=(now - last_heartbeat) * 1000).items():
            resources[key] = max(resources[key], value)
        return family

    def enforce():
        for key in ('heartbeatMs', 'wallMs', 'cpuMs', 'memoryBytes', 'processStarts', 'fileDescriptors', 'ioBytes'):
            if resources[key] > limits[key]:
                raise RuntimeError(f'{key}: observed {resources[key]:.0f}, limit {limits[key]}')

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, terminate)
    with (output / 'workload.log').open('wb') as log:
        try:
            while True:
                read_output(0.05)
                reap()
                now = time.monotonic()
                if now >= sample_at or proc.returncode is not None:
                    live = sample()
                    enforce()
                    sample_at = now + 0.05
                if proc.returncode is not None:
                    exited_at = exited_at or now
                    read_output(0)
                    if proc.returncode != 0:
                        raise RuntimeError(f'Workload exited {proc.returncode}; see workload.log')
                    if protocol_result is None:
                        raise RuntimeError('Workload exited without a measured result')
                    if live:
                        if now - exited_at < 0.5:
                            continue  # Allow the loader subprocess to observe pipe EOF.
                        raise RuntimeError(f'Descendants retained after workload exit: {sorted(live)}')
                    result.update(protocol_result)
                    break
        except Exception as error:
            result.setdefault('failure', {'step': 'watchdog', 'error': str(error)})
        finally:
            try:
                deadline = time.monotonic() + 2
                live = descendants()
                result['cleanupPids'] = sorted(live)
                while live and time.monotonic() < deadline:
                    # Kill callers before descendants. Recheck identity before
                    # signaling, then rescan for reparented or newly forked work.
                    for pid, (_, identity, _) in live.items():
                        try:
                            stat = (Path('/proc') / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()
                            if int(stat[19]) == identity:
                                os.kill(pid, signal.SIGKILL)
                        except (FileNotFoundError, ProcessLookupError):
                            pass
                    time.sleep(0.025)
                    reap()
                    live = descendants()
                reap()
                result['remainingPids'] = sorted(live)
                if live:
                    result['cleanupErrors'].append(f'Could not reap {sorted(live)}')
            except Exception as error:
                result['cleanupErrors'].append(str(error))
            selector.close()
            proc.stdout.close()
    (output / 'measurement.json').write_text(json.dumps(result, indent=2) + '\n')


if __name__ == '__main__':
    if sys.platform != 'linux':
        sys.exit('Runtime qualification watchdog requires Linux /proc and child subreaping')
    directory, cwd, limits, *command = sys.argv[1:]
    measure(command, cwd, Path(directory), json.loads(limits))
