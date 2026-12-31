// Generated fixed launch domain from packages/pi-better-subagents/extensions.mjs. Do not edit directly.
/**
 * Headless extension resolution — decide which extension CODE loads in a child.
 *
 * Why this exists (issue #17): a subagent that loads every globally-installed
 * package inherits their startup side effects. `pi-patty-bg-tasks` replaces the
 * builtin `bash` with a `detached` + `unref()` spawn; in `pi -p` a parallel
 * `bash` + `read` batch then drains the Node event loop and the child EXITS 0
 * mid-turn — no `tool_execution_end`, no `agent_end`. Measured: 30 recorded runs,
 * 17 died this way and every one was reported as "completed".
 *
 * A tool allowlist CANNOT fix this. `--tools` restricts what the model may CALL;
 * the offending package has already overridden builtin `bash` at startup, so the
 * `bash` in your allowlist IS the broken one. Verified: extensions on + exactly
 * `read,bash,edit,write,web_search,web_fetch` still dies 2-start / 1-end.
 *
 * pi also has no "load everything except X" flag — only `--extension/-e <path>`
 * (add one) and `--no-extensions` (all off). So a package DENYLIST is not
 * expressible at the CLI at all. The only mechanism that excludes a package is
 * to stop loading everything and name what you want:
 *
 *     pi -p --no-extensions -e <needed> -e <needed>
 *
 * That is what this module computes. The needed set comes from the tool
 * allowlist, provider mappings, and defaults explicitly set by the user.
 *
 * Pure: no fs, no env. Path materialization lives in index.ts.
 */
/**
 * Tools pi provides with `--no-extensions`. Verified empirically:
 *   pi -p --no-extensions "list your tools" -> read, bash, edit, write
 * A builtin needs no extension, so it never counts as unmapped.
 */
// codemode is supplied by the harness child adapter, not a discovered package.
export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode"];
/** Marker spec meaning "this extension's own package" (for allow_nested). */
export const SELF_SPEC = "self";
/**
 * Provider packages Pi does not ship itself. A provider's models exist in a
 * child only when the package registering them is loaded; without this map, a
 * role that resolves e.g. `ollama-cloud/...` in the foreground fails in its
 * isolated child with "model not found". User `providerExtensions` entries
 * replace these per provider (an empty list disables the built-in entry).
 */
export const BUILTIN_PROVIDER_EXTENSIONS = {
    "router": "npm:pi-better-model-router",
    "ollama-cloud": "npm:pi-ollama-cloud",
    "litellm": "npm:pi-provider-litellm",
};
/** Split "xai/grok-4.5" -> "xai". Returns undefined when there is no provider. */
export function providerOf(model) {
    if (typeof model !== "string")
        return undefined;
    const i = model.indexOf("/");
    return i > 0 ? model.slice(0, i) : undefined;
}
/** Normalize a config value that may be a single spec or a list of them. */
function toSpecList(value) {
    if (typeof value === "string")
        return value.trim() ? [value.trim()] : [];
    if (Array.isArray(value))
        return value.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
    return [];
}
/**
 * Parse the user setting into unique, trimmed specs in declaration order.
 * @param {unknown} value
 * @returns {string[]}
 */
export function defaultExtensionSpecs(value) {
    if (value === undefined || value === null)
        return [];
    const entries = Array.isArray(value) ? value : [value];
    /** @type {Set<string>} */
    const specs = new Set();
    for (const entry of entries) {
        if (typeof entry !== "string")
            throw new TypeError("defaultExtensions must be a string, an array of strings, or null.");
        const spec = entry.trim();
        if (spec)
            specs.add(spec);
    }
    return [...specs];
}
/** Parse a comma/space separated tool allowlist into unique bare names. */
export function toolList(tools) {
    if (!tools)
        return [];
    const out = [];
    for (const raw of String(tools).split(",")) {
        const t = raw.trim();
        if (t && !out.includes(t))
            out.push(t);
    }
    return out;
}
/**
 * Decide the child's extension set.
 *
 * @param {object} a
 * @param {string} [a.tools]        Tool allowlist (comma form) the child will get.
 * @param {string} [a.model]        Model as "provider/id" — pulls in provider auth.
 * @param {boolean} [a.clean]       Hermetic builtins-only child.
 * @param {boolean} [a.allowNested] Child may spawn its own subagents.
 * @param {object} [a.config]       Extension config (toolExtensions, providerExtensions, defaultExtensions, inheritExtensions).
 * @returns {{mode: "isolated"|"clean"|"inherit", specs: string[], unmapped: string[], reasons: Record<string,string[]>}}
 *   mode     — "isolated" passes --no-extensions + explicit -e (the default);
 *              "clean" passes --no-extensions with no -e;
 *              "inherit" keeps discovery and adds explicitly selected mappings.
 *   specs    — extension specs to load, deduped, in a stable order.
 *   unmapped — requested tools that are neither builtin nor mapped to an
 *              extension. Admission rejects a known missing required provider.
 *              Preflight verifies registrations supplied by loaded extensions.
 *   reasons  — spec -> what pulled it in, for the spawn diagnostic.
 */
export function resolveExtensions(a = {}) {
    const cfg = a.config ?? {};
    /** @type {Map<string, string[]>} */
    const reasons = new Map();
    const unmapped = [];
    const add = (spec, why) => {
        if (!spec)
            return;
        const existing = reasons.get(spec);
        if (existing)
            existing.push(why);
        else
            reasons.set(spec, [why]);
    };
    /** @param {"isolated" | "clean" | "inherit"} mode */
    const result = (mode) => ({ mode, specs: [...reasons.keys()], unmapped, reasons: Object.fromEntries(reasons) });
    // allow_nested is honored in every mode: it is an explicit caller request,
    // and without our own package loaded the child has no subagent tools at all.
    const inherit = cfg.inheritExtensions === true;
    if (a.allowNested && !inherit)
        add(SELF_SPEC, "allow_nested");
    if (a.clean === true) {
        return result(inherit ? "inherit" : "clean");
    }
    const toolMap = cfg.toolExtensions ?? {};
    for (const tool of toolList(a.tools)) {
        if (BUILTIN_TOOLS.includes(tool))
            continue;
        const mapped = toSpecList(toolMap[tool]);
        if (mapped.length === 0) {
            if (!inherit && !unmapped.includes(tool))
                unmapped.push(tool);
            continue;
        }
        for (const spec of mapped)
            add(spec, `tool:${tool}`);
    }
    if (inherit)
        return result("inherit");
    // Model auth is not tool-shaped: xai/grok needs pi-xai-oauth loaded or the
    // child cannot authenticate at all, whatever tools it was granted. A user
    // entry for a provider wins over the built-in one, including an empty list
    // that opts out of loading the provider's package.
    const providerMap = { ...BUILTIN_PROVIDER_EXTENSIONS, ...(cfg.providerExtensions ?? {}) };
    const provider = providerOf(a.model);
    if (provider) {
        for (const spec of toSpecList(providerMap[provider])) {
            add(spec, `provider:${provider}`);
        }
    }
    for (const spec of defaultExtensionSpecs(cfg.defaultExtensions))
        add(spec, "default");
    return result("isolated");
}
/**
 * Build the pi CLI flags for a resolution. `resolvePath` maps a spec to an
 * on-disk path (or undefined when the package is not installed); unresolvable
 * specs are reported rather than silently dropped.
 *
 * @returns {{args: string[], missing: string[]}}
 */
export function extensionArgs(resolution, resolvePath) {
    const args = resolution.mode === "inherit" ? [] : ["--no-extensions"];
    const missing = [];
    for (const spec of resolution.specs) {
        const path = resolvePath(spec);
        if (!path) {
            missing.push(spec);
            continue;
        }
        args.push("--extension", path);
    }
    return { args, missing };
}
