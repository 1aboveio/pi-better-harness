// Observe the real CLI and its bootstrap while both processes are still alive.
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default function observeConsole(pi) {
    pi.on("session_start", () => {
        const report = process.env.PI_TEST_CONSOLE_REPORT;
        if (existsSync(report)) return;
        const probe = fileURLToPath(new URL("./subagent-console.ps1", import.meta.url));
        const result = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", probe,
            String(process.ppid), String(process.pid)], { windowsHide: true, encoding: "utf8", timeout: 15000 });
        writeFileSync(report, result);
    });
}
