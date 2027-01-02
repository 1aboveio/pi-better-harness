using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

// The input is ordinary-user data even after it crosses the pipe. Output is a
// projection of a fixed vocabulary, never a serialization of input strings.
public sealed class WindowsCorporateCapture {
    const int MaxRecords = 480, MaxLine = 12288;
    // Each 32,767-code-unit path needs at most 131,068 Base64 UTF-8 bytes.
    const int EmbeddedMaxLine = 270000, EmbeddedMaxBytes = 2 * 1024 * 1024;
    static readonly Regex EmbeddedRpc = new Regex(@"\API_EMBEDDED_RPC\t12\t[0-9]{1,12}\.[0-9]{3}\t[0-9]{1,12}\.[0-9]{3}\tms\z", RegexOptions.CultureInvariant);
    static readonly Regex EmbeddedPhases = new Regex(@"\API_EMBEDDED_PHASE_MS(?:\t[0-9]{1,7}){4}\z", RegexOptions.CultureInvariant);
    static readonly Regex EmbeddedDriver = new Regex(@"\API_EMBEDDED_DRIVER_MS(?:\t(?:[0-9]{1,6}|[12][0-9]{6}|3[0-5][0-9]{5}|3600000)){24}\z", RegexOptions.CultureInvariant);
    const string DriverStage = @"(?:startup|policy-state-bootstrap|launch-A|ordinary-subagent-admission|update-with-active-A|observe-and-stop-from-B|ordinary-subagent-cross-generation|resume-original-owner|observe-original-background|stop-original-background|verify-background-cancellation|launch-final-owned-work|close-last-foregrounds|release-detached-background|reclaim-released-generations|strict-direct-and-policy|windows-state-acl-refusal|coordination-refusal|done)";
    static readonly Regex EmbeddedProgress = new Regex(@"\API_EMBEDDED_DIAGNOSTIC\tdriver\t" + DriverStage + @"\tprogress\t0\t0\t0\z", RegexOptions.CultureInvariant);
    static readonly Regex EmbeddedDiagnostic = new Regex(@"\API_EMBEDDED_DIAGNOSTIC\t(?:driver\t" + DriverStage +
        @"|cleanup\t(?:foreground-shutdown|namespace-cleanup|driver-cleanup|ordinary-cleanup)|launcher\t(?:install-a|install-b|driver-run|verify-driver-result)|fixture\t(?:sdk-install|candidate-handoff|embedded-launcher))" +
        @"\t(?:assertion|worker-timeout|timeout|error|watchdog|child-exit|child-signal)\t[0-9]{1,6}\t[0-9]{1,6}\t-?[0-9]{1,10}\z", RegexOptions.CultureInvariant);
    static readonly Regex EmbeddedResult = new Regex(@"\API_EMBEDDED_RESULT\t(?:worker-readiness|active-update|ownership|cancellation|result-delivery)\t[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\t[a-f0-9]{64}\t[a-z,-]{1,128}\z", RegexOptions.CultureInvariant);
    static readonly Regex EmbeddedFailure = new Regex(@"\API_EMBEDDED_FAILURE\t[A-Za-z0-9-]{1,64}\t[A-Za-z0-9_]{1,64}\t(?:unknown|installed-embedded\.acceptance\.mjs:[0-9]{1,6}:[0-9]{1,6})\z", RegexOptions.CultureInvariant);
    static readonly Regex Executable = new Regex(@"\A(?:[A-Za-z]:[\\/]|\\\\)[^\x00-\x1F\x7F]+\.exe\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static readonly Encoding StrictUtf8 = new UTF8Encoding(false, true);
    public static bool EmbeddedEnabled(string path) { return Path.GetFileName(path) == "embedded-timeline-live.tsv"; }

    public static string ReadEmbeddedRpcSummary(string path) {
        return ReadEmbeddedTiming(path, EmbeddedRpc);
    }

    public static string ReadEmbeddedPhaseSummary(string path) {
        return ReadEmbeddedTiming(path, EmbeddedPhases);
    }

    public static string ReadEmbeddedDriverSummary(string path) {
        return ReadEmbeddedTiming(path, EmbeddedDriver);
    }

    static readonly Regex ReleaseRow = new Regex(@"\API_EMBEDDED_RELEASE\t(?:before|first|repeat)\t[0-9]{1,6}\t[0-9]{1,6}\t(?:none|wrapper|payload|runner|npm|esbuild|powershell|subagent|node|other)\t(?:none|new|same|unknown|reused)\t(?:none|not-tested|alive|gone|unknown)\t(?:none|root|substring|descendant)\z", RegexOptions.CultureInvariant);
    public static string[] ReadReleaseRows(string path) {
        var rows = new List<string>();
        if (!EmbeddedEnabled(path) || !File.Exists(path)) return rows.ToArray();
        foreach (string line in File.ReadLines(path)) {
            string[] fields = line.Split(new[] { '\t' }, 3);
            if (fields.Length == 3 && fields[0] == "ordinary-untrusted" && ReleaseRow.IsMatch(fields[2])) rows.Add(fields[2]);
            if (rows.Count == 48) break;
        }
        return rows.ToArray();
    }

    public static string[] ReadEmbeddedDiagnostics(string path) {
        var rows = new List<string>();
        if (!EmbeddedEnabled(path) || !File.Exists(path)) return rows.ToArray();
        foreach (string line in File.ReadLines(path)) {
            string[] fields = line.Split(new[] { '\t' }, 3);
            if (fields.Length == 3 && fields[0] == "ordinary-untrusted" &&
                (EmbeddedProgress.IsMatch(fields[2]) || EmbeddedDiagnostic.IsMatch(fields[2]))) rows.Add(fields[2]);
            if (rows.Count == 5) break;
        }
        return rows.ToArray();
    }

    static string ReadEmbeddedTiming(string path, Regex allowed) {
        if (!EmbeddedEnabled(path)) return null;
        foreach (string line in File.ReadLines(path)) {
            string[] fields = line.Split(new[] { '\t' }, 3);
            if (fields.Length == 3 && fields[0] == "ordinary-untrusted" && allowed.IsMatch(fields[2])) return fields[2];
        }
        return null;
    }

    static bool ExecutableField(string field) {
        if (field == "-") return true;
        if (field.Length > 131072 || field.Length % 4 != 0 || !Regex.IsMatch(field, @"\A[A-Za-z0-9+/]+={0,2}\z")) return false;
        try {
            string value = StrictUtf8.GetString(Convert.FromBase64String(field));
            return value.Length <= 32767 && Executable.IsMatch(value);
        } catch (ArgumentException) { return false; } catch (FormatException) { return false; }
    }

    static bool EmbeddedRow(string line) {
        if (EmbeddedResult.IsMatch(line) || EmbeddedFailure.IsMatch(line)) return true;
        if (!line.StartsWith("PI_EMBEDDED_IDENTITY\t", StringComparison.Ordinal)) return false;
        string[] fields = line.Split('\t');
        return fields.Length == 8 && Regex.IsMatch(fields[1], @"\A(?:A|B|writer|continuation-writer)\z") &&
            Regex.IsMatch(fields[2], @"\A[0-9]{1,10}\z") && Regex.IsMatch(fields[3], @"\A(?:match|missing|inaccessible|mismatch)\z") &&
            Regex.IsMatch(fields[4], @"\A(?:-|[0-9]{1,10})\z") && Regex.IsMatch(fields[5], @"\A(?:-|[0-9]{1,20})\z") &&
            fields[6] != "-" && ExecutableField(fields[6]) && ExecutableField(fields[7]);
    }
    static readonly Regex Operation = new Regex(@"\A(?:npm-(?:candidate|reinstall|upgrade-old|upgrade-new|standalone)|candidate-(?:packs|attestation)|doctor|installed-package-checks|managed-(?:fresh|fallback|cache-switch|cache-populated|approved-cache-empty|approved-cache-populated|startup-(?:subagents|background)|identity-(?:subagents|background))|fresh-(?:prepare|model|fixture-copy|public-tools|receipt|windows-console|windows-refusal)|tool-(?:subagent_spawn|subagent_result|subagent_stop|bg_task_spawn|bg_task_log|write|bash)|assert-(?:spawn|result|long-spawn|worker-model|stop|background|background-log|sandbox-refusal)|reinstall-offline|upgrade-offline|direct-(?:background|smoke)|startup-profile-(?:direct|auto|mixed)|auto-(?:harness|standalone)|ordinary-cleanup)\z", RegexOptions.CultureInvariant);
    static readonly Regex Stack = new Regex(@"\b(?:windows-public-tools\.mjs|verify-windows-product\.mjs|status-cli\.mjs|client\.domain\.mjs|stage-local\.domain\.mjs|subagent-console\.ps1):\d{1,6}(?::\d{1,6})?\b", RegexOptions.CultureInvariant);
    static readonly Regex Value = new Regex(@"\A(?:true|false|undefined|null|-?\d{1,9}|completed|tool-result|matching-agent-directory|same-managed-instance|nonempty-instance-id|completed-result|launch-id|stopped-or-cancelled|console-hidden|sandbox-refusal)\z", RegexOptions.CultureInvariant);
    static readonly Regex Exception = new Regex(@"\A(?:Error|AssertionError|TypeError|SyntaxError|RangeError|TimeoutError|AbortError|SystemError)\z", RegexOptions.CultureInvariant);
    static readonly Regex Code = new Regex(@"\A(?:ERR_ASSERTION|ENOENT|EACCES|EPERM|EEXIST|EBUSY|EINVAL|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ERR_MODULE_NOT_FOUND|ERR_CHILD_PROCESS_STDIO_MAXBUFFER|ERR_INVALID_ARG_VALUE|ENOTCACHED|EAI_AGAIN|ABORT_ERR|SIGTERM|SIGKILL|-?\d{1,10})\z", RegexOptions.CultureInvariant);
    static readonly string[] Messages = {
        "runtime-unavailable", "invalid managed runtime installation", "Runtime staging verification/install", "manifest mismatch",
        "startup timed out", "Private daemon did not listen", "canonical agent root differs", "reconnect deadline exceeded",
        "existing ambiguous owner", "worker unresponsive", "watchdog deadline exceeded", "offline cache miss", "runtime-cache-root",
        "runtime-cache-miss", "owner changed during startup", "permission: no usable Windows runtime root", "untrusted Allow access mask",
        "did not return a tool result", "second worker never reached the model", "Git Bash is required", "request-conflict",
        "store-busy", "Sandbox unavailable", "ENOENT", "EACCES", "EPERM", "ENOTCACHED", "ETIMEDOUT", "ECONNREFUSED",
        "Runtime: probe", "Runtime: download", "Runtime: stage", "Runtime: install", "Runtime: verify", "Runtime: activate",
        "daemon shutdown", "process exited", "JSON", "Expected values to be strictly equal", "Expected a truthy value",
    };

    static string Match(Regex expression, string value) { return expression.IsMatch(value) ? value : "redacted"; }
    static string JoinMatches(string value) {
        var result = new StringBuilder();
        foreach (string phrase in Messages) {
            if (value.IndexOf(phrase, StringComparison.OrdinalIgnoreCase) < 0) continue;
            if (result.Length != 0) result.Append(" | ");
            result.Append(phrase);
            if (result.Length > 240) break;
        }
        return result.Length == 0 ? "redacted" : result.ToString();
    }

    public static string Project(string line) {
        if (line.Length > MaxLine || !line.StartsWith("PI_CORPORATE\t", StringComparison.Ordinal)) return null;
        string[] parts = line.Split('\t');
        int id, elapsed;
        if (parts.Length < 6 || !Regex.IsMatch(parts[1], @"\A(?:product|public-tools-(?:fresh|fallback|cache-switch|reinstall|upgrade))\z") ||
            !Int32.TryParse(parts[2], out id) || id < 1 || id > 10000 || !Operation.IsMatch(parts[3]) ||
            !Int32.TryParse(parts[5], out elapsed) || elapsed < 0 || elapsed > 3600000) return null;
        string phase = parts[4];
        bool failed = phase == "failure" || phase == "first-failure";
        if (failed ? parts.Length != 15 : phase == "note" ? parts.Length != 7 :
            (parts.Length != 6 || (phase != "start" && phase != "end"))) return null;
        var row = new StringBuilder();
        row.Append(parts[1]).Append('\t').Append(id).Append('\t').Append(parts[3]).Append('\t').Append(phase).Append('\t').Append(elapsed);
        if (phase == "note") row.Append('\t').Append(JoinMatches(parts[6]));
        if (failed) {
            for (int i = 6; i <= 11; i++) row.Append('\t').Append(Match(i < 9 ? Value : i == 9 ? Exception : Code, parts[i]));
            row.Append('\t').Append(JoinMatches(parts[12])).Append('\t');
            int count = 0;
            foreach (Match location in Stack.Matches(parts[13])) {
                if (count++ == 4) break;
                if (count != 1) row.Append(" | ");
                row.Append(location.Value);
            }
            row.Append('\t').Append(JoinMatches(parts[14]));
        }
        return row.ToString();
    }

    // Publish only stage labels and phases from the protected projection.
    public static string ReadProductDiagnostic(string path) {
        if (!File.Exists(path)) return null;
        string last = null;
        foreach (string row in File.ReadLines(path)) {
            if (!row.StartsWith("ordinary-untrusted\t", StringComparison.Ordinal)) continue;
            string[] fields = row.Split(new[] { '\t' }, 7);
            if (fields.Length != 7 || fields[2] != "product" || !Operation.IsMatch(fields[4])) continue;
            string operation = fields[4], phase = fields[5];
            if (phase == "first-failure") return "stage=" + operation + " phase=" + phase;
            if (operation != "ordinary-cleanup" && (phase == "start" || phase == "end"))
                last = "stage=" + operation + " phase=" + phase;
        }
        return last;
    }

    readonly Stream input;
    readonly string path;
    readonly Thread thread;
    static readonly object WriteLock = new object();
    static void Append(string path, string row) {
        lock (WriteLock) {
            using (var stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false))) writer.WriteLine(row);
        }
    }
    public static void Owner(string path, string operation, string phase, long elapsed, int? code) {
        if (String.IsNullOrEmpty(path)) return;
        try {
            Append(path, "privileged\t" + DateTime.UtcNow.ToString("o") + "\t" + operation + "\t" + phase + "\t" + elapsed + "\t" + code);
        } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }
    public WindowsCorporateCapture(Stream input, string path) {
        this.input = input;
        this.path = path;
        Append(path, "collector\t" + DateTime.UtcNow.ToString("o") + "\tpipe-open");
        thread = new Thread(Drain) { IsBackground = true };
        thread.Start();
    }
    public bool Finish(int milliseconds) { return thread.Join(milliseconds); }

    void Drain() {
        int records = 0;
        bool embedded = EmbeddedEnabled(path);
        int embeddedBytes = 0;
        string embeddedPath = embedded ? Path.Combine(Path.GetDirectoryName(path), "embedded-stage.tsv") : null;
        var buffer = new byte[4096];
        var line = new byte[embedded ? EmbeddedMaxLine : MaxLine];
        var tail = new Queue<string>();
        int length = 0;
        bool truncated = false, limited = false, rpcCaptured = false, phasesCaptured = false, driverCaptured = false;
        var diagnosticLayers = new HashSet<string>();
        int releaseRows = 0;
        string lastEmbeddedProgress = null;
        try {
            int read;
            while ((read = input.Read(buffer, 0, buffer.Length)) != 0) {
                for (int i = 0; i < read; i++) {
                    byte value = buffer[i];
                    if (limited && !embedded) continue;
                    if (value != 10) {
                        if (length < line.Length) line[length++] = value;
                        else truncated = true;
                        continue;
                    }
                    string text = truncated ? null : Encoding.UTF8.GetString(line, 0, length).TrimEnd('\r');
                    if (embedded && text != null && text.StartsWith("PI_EMBEDDED_", StringComparison.Ordinal)) {
                        if (!rpcCaptured && EmbeddedRpc.IsMatch(text)) {
                            Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + text);
                            rpcCaptured = true;
                        } else if (!phasesCaptured && EmbeddedPhases.IsMatch(text)) {
                            Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + text);
                            phasesCaptured = true;
                        } else if (!driverCaptured && EmbeddedDriver.IsMatch(text)) {
                            Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + text);
                            driverCaptured = true;
                        } else if (releaseRows < 48 && ReleaseRow.IsMatch(text)) {
                            Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + text);
                            releaseRows++;
                        } else if (EmbeddedProgress.IsMatch(text)) {
                            lastEmbeddedProgress = text;
                        } else if (EmbeddedDiagnostic.IsMatch(text)) {
                            if (diagnosticLayers.Add(text.Split('\t')[1])) Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + text);
                        } else if (embeddedBytes + length + 128 <= EmbeddedMaxBytes && EmbeddedRow(text)) {
                            Append(embeddedPath, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + text);
                            embeddedBytes += length + 128;
                        }
                        length = 0;
                        continue;
                    }
                    if (limited) { truncated = false; length = 0; continue; }
                    // Keep the corporate projection at its original byte limit in either mode.
                    if (length > MaxLine) { truncated = true; text = null; }
                    var row = text == null ? null : Project(text);
                    if (row != null || truncated) {
                        Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + (row ?? "line-truncated"));
                        if (++records == MaxRecords) {
                            Append(path, "collector\t" + DateTime.UtcNow.ToString("o") + "\trecord-limit");
                            limited = true;
                        }
                    } else if (!text.StartsWith("PI_CORPORATE\t", StringComparison.Ordinal)) {
                        string phrases = JoinMatches(text);
                        if (phrases != "redacted") {
                            if (tail.Count == 8) tail.Dequeue();
                            tail.Enqueue(phrases);
                        }
                    }
                    truncated = false;
                    length = 0;
                }
            }
            if (lastEmbeddedProgress != null) Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\t" + lastEmbeddedProgress);
            foreach (string phrases in tail)
                Append(path, "ordinary-untrusted\t" + DateTime.UtcNow.ToString("o") + "\tprocess-output-tail\t" + phrases);
            Append(path, "collector\t" + DateTime.UtcNow.ToString("o") + "\t" + (length == 0 ? "pipe-closed" : "partial-line-dropped"));
        } catch (Exception error) {
            if (!(error is IOException) && !(error is UnauthorizedAccessException)) throw;
            Owner(path, "pipe-capture", "io-failed", 0, null);
            // If the sink failed, keep draining the owned pipe without writing any evidence.
            try { while (input.Read(buffer, 0, buffer.Length) != 0) { } } catch (IOException) { }
        } finally { input.Dispose(); }
    }
}
