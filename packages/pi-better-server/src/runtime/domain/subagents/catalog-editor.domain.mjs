// Generated fixed launch domain from packages/pi-better-subagents/catalog-editor.ts. Do not edit directly.
function asRecord(value) {
    return typeof value === "object" && value !== null ? value : undefined;
}
function referencePart(value) {
    if (typeof value !== "string")
        return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}
export function modelReference(entry) {
    const record = asRecord(entry);
    if (!record)
        return undefined;
    const scoped = asRecord(record.model) ?? record;
    const provider = referencePart(scoped.provider);
    const id = referencePart(scoped.id);
    return provider && id ? `${provider}/${id}` : undefined;
}
export function scopedModelReferences(scoped) {
    const seen = new Set();
    const references = [];
    for (const entry of scoped ?? []) {
        const reference = modelReference(entry);
        if (!reference || seen.has(reference))
            continue;
        seen.add(reference);
        references.push(reference);
    }
    return references;
}
export function catalogModelChoices(input) {
    const scoped = scopedModelReferences(input.scoped);
    const fallback = scoped.length === 0;
    const values = fallback
        ? [...new Set((input.available ?? []).map((value) => value.trim()).filter((value) => value.length > 0))].sort()
        : [...scoped];
    const current = referencePart(input.current);
    const retained = current && !values.includes(current) ? current : undefined;
    if (retained && fallback)
        values.push(retained);
    return { values, scope: fallback ? "all" : "scoped", fallback, ...(retained ? { retained } : {}) };
}
export function catalogModelScopeLabel(choices) {
    if (choices.fallback)
        return "All available models \u00b7 no session scope";
    const count = choices.values.length;
    const scope = `Session model scope \u00b7 ${count} model${count === 1 ? "" : "s"}`;
    return choices.retained ? `${scope} \u00b7 saved value is outside this scope` : scope;
}
export function catalogModelOptionLabel(choices, value) {
    if (choices.scope !== "all" || !choices.retained || value !== choices.retained)
        return value;
    return `${value} \u00b7 saved, unavailable`;
}
