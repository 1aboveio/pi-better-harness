import { readFileSync } from "node:fs";
import { poll } from "./session.mjs";

export const workspace = "C:\\winvm-work\\source";
export const worker = "PiWinTest";
const userPrelude = readFileSync(new URL("./user.ps1", import.meta.url), "utf8");
export const bootstrapScript = readFileSync(new URL("./bootstrap.ps1", import.meta.url), "utf8");

export function psString(value) { return "'" + value.replaceAll("'", "''") + "'"; }

export async function run(tat, session, script, options = {}, wait = poll) {
  const { bootstrap = false, cwd = workspace, seconds = 300 } = options;
  const timeout = Math.min(seconds, Math.floor((Date.parse(session.expires) - Date.now()) / 1000) - 5);
  if (!(timeout >= 1)) throw new Error("Session has expired. Run winvm down.");
  const content = Buffer.from((bootstrap ? "" : userPrelude + "\n") + script, "utf8").toString("base64");
  if (content.length > 65536) throw new Error("Command exceeds the TAT limit. Sync a script and execute it by name.");
  const { InvocationId } = await tat.RunCommand({
    InstanceIds: [session.instance], CommandType: "POWERSHELL", Content: content,
    CommandName: "pi-winvm", SaveCommand: false, Timeout: timeout,
    ...(bootstrap ? {} : { WorkingDirectory: cwd, Username: worker }),
  });
  if (!InvocationId) throw new Error("TAT did not return an invocation ID.");
  const task = await wait(`TAT invocation ${InvocationId}`, (timeout + 45) * 1000, async () => {
    const { InvocationTaskSet } = await tat.DescribeInvocationTasks({
      Filters: [{ Name: "invocation-id", Values: [InvocationId] }], HideOutput: false,
    });
    const task = InvocationTaskSet?.find(t => t.InstanceId === session.instance && t.InvocationId === InvocationId);
    return task && !["PENDING", "DELIVERING", "DELIVER_DELAYED", "RUNNING", "CANCELLING"].includes(task.TaskStatus) && task;
  });
  const { ExitCode, Output, Dropped } = task.TaskResult ?? {};
  const output = Buffer.from(Output || "", "base64").toString("utf8");
  if (task.TaskStatus !== "SUCCESS" || ExitCode !== 0 || Dropped !== 0) {
    const error = new Error(`TAT ${InvocationId}: ${task.TaskStatus}, exit ${ExitCode ?? "unknown"}, dropped bytes ${Dropped ?? "unknown"}. ${options.sensitive ? "" : task.ErrorInfo || ""}${!options.sensitive && output ? "\n" + output : ""}`);
    error.exitCode = Number.isInteger(ExitCode) && ExitCode >= 1 && ExitCode <= 255 ? ExitCode : 1;
    throw error;
  }
  return output;
}
