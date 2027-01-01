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
    owner = os.getpid()
    family = {owner}
    table = process_table()
    ordered = {}
    while True:
        found = {pid: row for pid, row in table.items() if pid not in family and row[0] in family}
        if not found:
            return ordered
        ordered.update(found)
        family.update(found)


def process_io(pid):
    try:
        stats = dict(line.split(': ') for line in (Path('/proc') / str(pid) / 'io').read_text().splitlines())
        return int(stats['rchar']) + int(stats['wchar'])
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return None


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
    cpu_ticks = {}
    sampled_io = {}
    reaped_cpu = 0
    reaped_io = 0
    missing_final_io = []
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
        nonlocal reaped_cpu, reaped_io
        while True:
            try:
                exited = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            except ChildProcessError:
                return
            if not exited:
                return
            pid = exited.si_pid
            # The zombie's counters include children already waited for by it.
            # Read before wait4 transfers those counters to the watchdog itself.
            io = process_io(pid)
            if io is None:
                # Procfs can deny the final read after an ordinary exit. Use
                # the last live sample for that exact process when available.
                identity = process_table().get(pid)
                io = sampled_io.get((pid, identity[1])) if identity else None
                if io is None:
                    missing_final_io.append(pid)
                    io = 0
            reaped_io += io
            _, status, usage = os.wait4(pid, 0)
            reaped_cpu += (usage.ru_utime + usage.ru_stime) * 1000
            if pid == proc.pid:
                proc.returncode = os.waitstatus_to_exitcode(status)

    def sample():
        rss = fds = 0
        fd_counts = []
        family = descendants()
        io_bytes = reaped_io
        # Linux folds a waited child's I/O into its parent. Count only current
        # tree members plus processes reaped by this watchdog, and sample parents
        # first so a child reaped mid-sample is not counted at both levels.
        for pid, (_, identity, ticks) in family.items():
            io = process_io(pid)
            if io is not None:
                sampled_io[pid, identity] = io
                io_bytes += io
            root = Path('/proc') / str(pid)
            try:
                rss += int((root / 'statm').read_text().split()[1]) * os.sysconf('SC_PAGE_SIZE')
                count = len(list((root / 'fd').iterdir()))
                fds += count
                fd_counts.append({'pid': pid, 'count': count})
            except (FileNotFoundError, ProcessLookupError, PermissionError, IndexError):
                pass
            cpu_ticks[pid, identity] = ticks
        now = time.monotonic()
        if fds > resources['fileDescriptors']:
            result['descriptorPeak'] = fd_counts
        cpu = sum(cpu_ticks.values()) * 1000 / os.sysconf('SC_CLK_TCK')
        for key, value in dict(cpuMs=max(cpu, reaped_cpu), memoryBytes=rss, fileDescriptors=fds,
                               ioBytes=io_bytes, processStarts=max(len(cpu_ticks), 1 + starts),
                               wallMs=(now - started) * 1000, heartbeatMs=(now - last_heartbeat) * 1000).items():
            resources[key] = max(resources[key], value)
        return family

    def enforce():
        for key in ('heartbeatMs', 'wallMs', 'cpuMs', 'memoryBytes', 'processStarts', 'fileDescriptors', 'ioBytes'):
            if resources[key] > limits[key]:
                raise RuntimeError(f'{key}: observed {resources[key]:.0f}, limit {limits[key]}')
        if missing_final_io:
            raise RuntimeError(f'ioBytes: final counters unavailable for reaped processes {missing_final_io}')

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
