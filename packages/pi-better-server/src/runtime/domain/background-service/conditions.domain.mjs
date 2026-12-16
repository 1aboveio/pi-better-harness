// Generated fixed launch domain from packages/pi-better-background-tasks/src/conditions.ts. Do not edit directly.
export function validateCondition(condition) {
    if ((condition.type === "json_path_equals" || condition.type === "json_path_exists") && !parseJsonPath(condition.path)) {
        return `unsupported JSON path: ${condition.path}. Use a root-prefixed path such as $.status or $.terminalFailure.`;
    }
    return undefined;
}
export function evaluateCondition(condition, result) {
    if (condition.type !== "exit_code") {
        const stream = condition.type === "stderr_contains" ? "stderr" : "stdout";
        const lost = stream === "stderr" ? result.stderrDiscardedBytes : result.stdoutDiscardedBytes;
        const unknownLoss = result.captureTruncated && !result.stdoutDiscardedBytes && !result.stderrDiscardedBytes;
        if (lost || unknownLoss) {
            if ((condition.type === "stdout_contains" || condition.type === "stderr_contains") && result[stream].includes(condition.value)) {
                return { matched: true };
            }
            return { matched: false, error: `${stream} capture truncated; cannot evaluate ${condition.type}` };
        }
    }
    switch (condition.type) {
        case "exit_code":
            return { matched: result.exitCode === condition.equals, value: result.exitCode };
        case "stdout_contains":
            return { matched: result.stdout.includes(condition.value) };
        case "stderr_contains":
            return { matched: result.stderr.includes(condition.value) };
        case "json_path_equals": {
            const resolved = resolveJsonPath(result.stdout, condition.path);
            if (!resolved.ok)
                return { matched: false, error: resolved.error };
            return { matched: deepEqual(resolved.value, condition.value), value: resolved.value };
        }
        case "json_path_exists": {
            const resolved = resolveJsonPath(result.stdout, condition.path);
            return resolved.ok ? { matched: true, value: resolved.value } : { matched: false, error: resolved.error };
        }
    }
}
export function resolveJsonPath(jsonText, path) {
    let current;
    try {
        current = JSON.parse(jsonText);
    }
    catch (error) {
        return { ok: false, error: `stdout is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    const tokens = parseJsonPath(path);
    if (!tokens)
        return { ok: false, error: `unsupported JSON path: ${path}` };
    for (const token of tokens) {
        if (typeof token === "number") {
            if (!Array.isArray(current) || token < 0 || token >= current.length) {
                return { ok: false, error: `JSON path not found: ${path}` };
            }
            current = current[token];
            continue;
        }
        if (current === null || typeof current !== "object" || !(token in current)) {
            return { ok: false, error: `JSON path not found: ${path}` };
        }
        current = current[token];
    }
    return { ok: true, value: current };
}
function parseJsonPath(path) {
    if (!path.startsWith("$"))
        return undefined;
    const tokens = [];
    let i = 1;
    while (i < path.length) {
        if (path[i] === ".") {
            i += 1;
            const start = i;
            while (i < path.length && /[A-Za-z0-9_$-]/.test(path[i]))
                i += 1;
            if (i === start)
                return undefined;
            tokens.push(path.slice(start, i));
            continue;
        }
        if (path[i] === "[") {
            const end = path.indexOf("]", i);
            if (end === -1)
                return undefined;
            const raw = path.slice(i + 1, end).trim();
            const quoted = raw.match(/^['\"](.+)['\"]$/);
            if (quoted) {
                tokens.push(quoted[1]);
            }
            else if (/^\d+$/.test(raw)) {
                tokens.push(Number(raw));
            }
            else {
                return undefined;
            }
            i = end + 1;
            continue;
        }
        return undefined;
    }
    return tokens;
}
function deepEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}
