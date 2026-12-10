import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export function windowsAccounting(binding) {
  assert.equal(`${process.platform}-${process.arch}`, 'win32-x64');
  const ffi = createRequire(import.meta.url)(binding);
  const kernel = ffi.load(join(process.env.SystemRoot, 'System32', 'kernel32.dll'));
  const api = {
    create: kernel.func('void *CreateJobObjectW(void *security, str16 name)'),
    open: kernel.func('void *OpenJobObjectW(uint32_t access, int inherit, str16 name)'),
    set: kernel.func('int SetInformationJobObject(void *job, int kind, void *data, uint32_t length)'),
    query: kernel.func('int QueryInformationJobObject(void *job, int kind, void *data, uint32_t length, void *returned)'),
    assign: kernel.func('int AssignProcessToJobObject(void *job, void *process)'),
    terminate: kernel.func('int TerminateJobObject(void *job, uint32_t code)'),
    process: kernel.func('void *OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
    times: kernel.func('int GetProcessTimes(void *process, void *created, void *exited, void *kernel, void *user)'),
    exitCode: kernel.func('int GetExitCodeProcess(void *process, void *code)'),
    memory: kernel.func('int K32GetProcessMemoryInfo(void *process, void *counters, uint32_t size)'),
    close: kernel.func('int CloseHandle(void *handle)'),
    error: kernel.func('uint32_t GetLastError()'),
  };
  const check = (value, label) => {
    if (!value) throw new Error(`${label} failed (Windows error ${api.error()})`);
    return value;
  };
  const integer = (buffer, offset) => {
    const value = Number(buffer.readBigUInt64LE(offset));
    assert.ok(Number.isSafeInteger(value), 'Native counter exceeds JSON integer precision');
    return value;
  };
  function totals(job) {
    const data = Buffer.alloc(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    check(api.query(job, 1, data, data.length, null), 'Read job totals');
    return { user100ns: integer(data, 0), kernel100ns: integer(data, 8), totalProcesses: data.readUInt32LE(36), activeProcesses: data.readUInt32LE(40), terminatedProcesses: data.readUInt32LE(44) };
  }
  function ids(job) {
    const data = Buffer.alloc(8 + 128 * 8); // JOBOBJECT_BASIC_PROCESS_ID_LIST on x64
    check(api.query(job, 3, data, data.length, null), 'Read job process IDs');
    const count = data.readUInt32LE(4);
    assert.equal(count, data.readUInt32LE(0), 'Truncated job process list');
    return Array.from({ length: count }, (_, index) => integer(data, 8 + 8 * index)).sort((a, b) => a - b);
  }
  function processRow(pid) {
    const handle = check(api.process(0x0410, 0, pid), `Open fixture PID ${pid}`);
    try {
      const [created, exited, kernelTime, userTime] = Array.from({ length: 4 }, () => Buffer.alloc(8));
      check(api.times(handle, created, exited, kernelTime, userTime), `GetProcessTimes PID ${pid}`);
      assert.ok(created.readBigUInt64LE() > 0n);
      const code = Buffer.alloc(4);
      check(api.exitCode(handle, code), `GetExitCodeProcess PID ${pid}`);
      assert.equal(code.readUInt32LE(), 259, `Fixture PID ${pid} exited during sampling`);
      const memory = Buffer.alloc(80); // PROCESS_MEMORY_COUNTERS_EX on x64
      memory.writeUInt32LE(memory.length);
      check(api.memory(handle, memory, memory.length), `GetProcessMemoryInfo PID ${pid}`);
      return { pid, creationFileTime100ns: created.readBigUInt64LE().toString(), user100ns: integer(userTime, 0), kernel100ns: integer(kernelTime, 0), workingSetBytes: integer(memory, 16), privateCommitBytes: integer(memory, 72) };
    } finally { api.close(handle); }
  }
  return {
    create(name) {
      const job = check(api.create(null, name), 'Create fixture job');
      const limits = Buffer.alloc(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64
      limits.writeUInt32LE(0x2000, 16); // Kill on last handle close. No breakaway flags.
      try { check(api.set(job, 9, limits, limits.length), 'Set fixture job limits'); }
      catch (error) { api.close(job); throw error; }
      return job;
    },
    assign(job, pid) {
      const process = check(api.process(0x0101, 0, pid), 'Open blocked driver for job assignment');
      try { check(api.assign(job, process), 'Assign driver to fixture job'); }
      finally { api.close(process); }
    },
    open: name => check(api.open(4, 0, name), 'Open fixture job for accounting'),
    terminate: job => check(api.terminate(job, 1), 'Terminate leaking fixture job'),
    close: handle => check(api.close(handle), 'Close fixture job handle'),
    ids,
    totals,
    capture(job, driverPid, foregroundPids) {
      const at = Date.now();
      const qpcStartNs = process.hrtime.bigint().toString();
      const before = totals(job);
      const members = ids(job);
      assert.ok(members.includes(driverPid) && foregroundPids.length === 1 && members.includes(foregroundPids[0]));
      const rows = members.map(processRow);
      const after = totals(job);
      assert.equal(before.totalProcesses, after.totalProcesses, 'Fixture started another process during capture');
      assert.equal(before.activeProcesses, rows.length);
      assert.equal(after.activeProcesses, rows.length);
      assert.deepEqual(ids(job), members, 'Fixture process membership changed during capture');
      return { at, qpcStartNs, qpcEndNs: process.hrtime.bigint().toString(), job: after, driver: rows.find(row => row.pid === driverPid), processes: rows.filter(row => row.pid !== driverPid) };
    },
  };
}

export function idleAccounting(start, end, foregroundPid) {
  const rows = point => [...point.processes].sort((a, b) => a.pid - b.pid);
  const before = rows(start), after = rows(end);
  assert.equal(start.job.totalProcesses, end.job.totalProcesses, 'Processes started inside the window');
  assert.equal(start.job.activeProcesses, before.length + 1);
  assert.equal(end.job.activeProcesses, after.length + 1);
  assert.deepEqual(before.map(row => [row.pid, row.creationFileTime100ns]), after.map(row => [row.pid, row.creationFileTime100ns]), 'PID population or creation time changed');
  assert.ok(before.some(row => row.pid === foregroundPid), 'Missing Pi foreground in native samples');
  const durationMs = Number(BigInt(end.qpcStartNs) - BigInt(start.qpcStartNs)) / 1e6;
  assert.ok(durationMs >= 2999 && end.at > start.at, 'Invalid elapsed idle window');
  function delta(a, b) {
    assert.ok(a.creationFileTime100ns && a.creationFileTime100ns === b.creationFileTime100ns);
    for (const row of [a, b]) {
      for (const key of ['user100ns', 'kernel100ns', 'workingSetBytes', 'privateCommitBytes']) assert.ok(Number.isSafeInteger(row[key]) && row[key] >= 0, `Missing or invalid ${key}`);
      assert.ok(row.workingSetBytes > 0, 'Missing process working set');
    }
    assert.ok(b.user100ns >= a.user100ns && b.kernel100ns >= a.kernel100ns, 'CPU counters moved backwards');
    return (b.user100ns - a.user100ns) + (b.kernel100ns - a.kernel100ns);
  }
  const processes = after.map((row, index) => ({ ...row, idleCpu100ns: delta(before[index], row) }));
  const cpu100ns = processes.reduce((sum, row) => sum + row.idleCpu100ns, 0);
  return { durationMs, processes, cpu100ns, cpuMsPerSecond: cpu100ns / 10 / durationMs,
    endWorkingSetBytes: processes.reduce((sum, row) => sum + row.workingSetBytes, 0),
    endPrivateCommitBytes: processes.reduce((sum, row) => sum + row.privateCommitBytes, 0),
    excludedDriverCpu100ns: delta(start.driver, end.driver) };
}
