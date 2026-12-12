import { readFileSync } from "node:fs";
import { poll } from "./session.mjs";

export const workspace = "C:\\winvm-work\\source";
const userPrelude = readFileSync(new URL("./user.ps1", import.meta.url), "utf8");
export const bootstrapScript = readFileSync(new URL("./bootstrap.ps1", import.meta.url), "utf8");

export function psString(value) { return "'" + value.replaceAll("'", "''") + "'"; }

// Windows PowerShell's outer -Command maps a script's nonzero exit to 1.
// Capture the operator script's exit in its caller, then return it to TAT.
export function commandScript(command) {
  const data = Buffer.from("\uFEFF" + command + "\nexit $LASTEXITCODE", "utf8").toString("base64");
  return [
    "$script = Join-Path ([IO.Path]::GetTempPath()) (([guid]::NewGuid().ToString()) + '.ps1')",
    `[IO.File]::WriteAllBytes($script, [Convert]::FromBase64String('${data}'))`,
    "$global:LASTEXITCODE = 0",
    "try { & $script; $code = $LASTEXITCODE } finally { Remove-Item -LiteralPath $script -Force }",
    "[Environment]::Exit($code)",
  ].join("\n");
}

const userTask = readFileSync(new URL("./user-task.ps1", import.meta.url), "utf8");

function userCommand(script, cwd, seconds) {
  if (![workspace, "C:\\winvm-work"].includes(cwd)) throw new Error("Invalid Windows working directory.");
  const payload = Buffer.from("\uFEFF" + userPrelude + "\n" + script).toString("base64");
  return userTask.replace("__CWD__", cwd).replaceAll("__SECONDS__", String(seconds)).replace("__PAYLOAD__", payload);
}

function decodeOutput(value) {
  const bytes = Buffer.from(value || "", "base64");
  // Early Windows host errors can precede the script's UTF-8 configuration.
  const utf16 = bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) ||
    (bytes.length >= 4 && bytes[1] === 0 && bytes[3] === 0);
  return bytes.toString(utf16 ? "utf16le" : "utf8").replace(/^\uFEFF/, "");
}

export async function run(tat, session, script, options = {}, wait = poll) {
  const { bootstrap = false, cwd = workspace, seconds = 300 } = options;
  const timeout = Math.min(seconds, Math.floor((Date.parse(session.expires) - Date.now()) / 1000) - 5);
  if (!(timeout >= 1)) throw new Error("Session has expired. Run winvm down.");
  const content = Buffer.from(bootstrap ? script : userCommand(script, cwd, timeout), "utf8").toString("base64");
  if (content.length > 65536) throw new Error("Command exceeds the TAT limit. Sync a script and execute it by name.");
  const { InvocationId } = await tat.RunCommand({
    InstanceIds: [session.instance], CommandType: "POWERSHELL", Content: content,
    CommandName: "pi-winvm", SaveCommand: false, Timeout: timeout,
  });
  if (!InvocationId) throw new Error("TAT did not return an invocation ID.");
  const task = await wait(`TAT invocation ${InvocationId}`, (timeout + 45) * 1000, async () => {
    const { InvocationTaskSet } = await tat.DescribeInvocationTasks({
      Filters: [
        { Name: "instance-id", Values: [session.instance] },
        { Name: "invocation-id", Values: [InvocationId] },
      ],
      HideOutput: false,
    });
    const task = InvocationTaskSet?.find(t => t.InstanceId === session.instance && t.InvocationId === InvocationId);
    return task && !["PENDING", "DELIVERING", "DELIVER_DELAYED", "RUNNING", "CANCELLING"].includes(task.TaskStatus) && task;
  });
  const { ExitCode, Output, Dropped } = task.TaskResult ?? {};
  const output = decodeOutput(Output);
  if (task.TaskStatus !== "SUCCESS" || ExitCode !== 0 || Dropped !== 0) {
    const detail = options.sensitive ? output.match(/^winvm transfer: [^\r\n]{1,300}$/m)?.[0] : output;
    const error = new Error(`TAT ${InvocationId}: ${task.TaskStatus}, exit ${ExitCode ?? "unknown"}, dropped bytes ${Dropped ?? "unknown"}. ${options.sensitive ? "" : task.ErrorInfo || ""}${detail ? "\n" + detail : ""}`);
    error.exitCode = Number.isInteger(ExitCode) && ExitCode >= 1 && ExitCode <= 255 ? ExitCode : 1;
    throw error;
  }
  return output;
}
