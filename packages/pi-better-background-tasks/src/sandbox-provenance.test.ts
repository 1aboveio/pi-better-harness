import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { backgroundProcessDiagnosticsAccess, FOREGROUND_SANDBOX_POLICY_CHANNEL, FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL,
  formatSandboxNotice, resolveForegroundSandboxPlan, sandboxProvenance } from "./sandbox.js";

function publisher() {
  const events = new EventEmitter();
  const permissions = { enabled: false, commands: true, network: true, processAccess: "read", projectFiles: "read-write", outsideProject: "read", storedCredentials: "read" };
  let policy: Record<string, unknown> = { state: "disabled", denyWrite: [], reason: "off", permissions };
  events.on(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, () => events.emit(FOREGROUND_SANDBOX_POLICY_CHANNEL, policy));
  return { pi: { events }, permissions, set(next: Record<string, unknown>) { policy = next; } };
}

describe("background sandbox provenance", () => {
  it("uses the independent Background tasks column and preserves the launch-time policy after settings change", () => {
    const h = publisher();
    h.set({ state: "disabled", permissions: h.permissions, background: { state: "enabled", writableRoot: "/tmp", denyWrite: [], reason: "on",
      permissions: { ...h.permissions, enabled: true, network: false } } });
    const plan = resolveForegroundSandboxPlan(h.pi);
    expect(plan).toMatchObject({ confined: true, permissions: { network: false } });
    h.set({ state: "disabled", permissions: h.permissions, background: { state: "disabled", denyWrite: [], reason: "off", permissions: h.permissions } });
    expect(resolveForegroundSandboxPlan(h.pi)).toEqual({ confined: false });
    expect(sandboxProvenance(plan)).toMatchObject({ confinement: "confined", policySource: "background", changesAffectTask: false });
    expect(sandboxProvenance(plan).policySummary).toContain("network=off");
  });

  it("does not silently fall back to Main for a malformed Background tasks policy", () => {
    const h = publisher();
    h.set({ state: "disabled", background: null });
    expect(() => resolveForegroundSandboxPlan(h.pi)).toThrow(/Invalid Background tasks sandbox policy/);
    h.set({ state: "disabled", permissions: h.permissions, background: { state: "disabled", permissions: { ...h.permissions, processAccess: "invalid" } } });
    expect(() => resolveForegroundSandboxPlan(h.pi)).toThrow(/Invalid .*sandbox permission profile/);
  });

  it("names the controlling Background tasks column when commands are blocked", () => {
    const h = publisher();
    h.set({ state: "disabled", permissions: h.permissions, background: { state: "enabled", writableRoot: "/tmp", denyWrite: [],
      permissions: { ...h.permissions, enabled: true, commands: false } } });
    expect(() => resolveForegroundSandboxPlan(h.pi)).toThrow(/Background tasks profile disables commands/);
  });

  it("ignores retained Off values while preserving independent active boundaries", () => {
    const h = publisher();
    const unrestricted = { state: "disabled", permissions: h.permissions };
    const restricted = { ...unrestricted, permissions: { ...h.permissions, processAccess: "off" } };
    h.set({ ...restricted, background: restricted });
    expect(backgroundProcessDiagnosticsAccess(h.pi)).toBe("read");
    const backgroundOn = { ...restricted, state: "enabled", permissions: { ...restricted.permissions, enabled: true } };
    h.set({ ...restricted, background: backgroundOn });
    expect(backgroundProcessDiagnosticsAccess(h.pi)).toBe("off");
    h.set({ ...restricted, background: { ...backgroundOn, permissions: { ...backgroundOn.permissions, processAccess: "read" } } });
    expect(backgroundProcessDiagnosticsAccess(h.pi)).toBe("read");
    h.set({ ...unrestricted, state: "enabled", writableRoot: "/tmp", background: restricted });
    expect(backgroundProcessDiagnosticsAccess(h.pi)).toBe("confined");
    expect(backgroundProcessDiagnosticsAccess({})).toBe("unknown");
  });

  it("labels legacy, missing and remote launch evidence without inventing confinement", () => {
    const h = publisher();
    expect(sandboxProvenance(resolveForegroundSandboxPlan(h.pi))).toMatchObject({ confinement: "unconfined", policySource: "main-legacy" });
    expect(sandboxProvenance(resolveForegroundSandboxPlan({}))).toMatchObject({ confinement: "unconfined", policySource: "no-publisher" });
    expect(sandboxProvenance(resolveForegroundSandboxPlan(h.pi, true), true)).toMatchObject({ confinement: "unknown", policySource: "remote" });
  });

  it("emits a 1-line sandbox notice only when writes outside the project are restricted", () => {
    const h = publisher();
    // Unsandboxed plan emits no notice.
    expect(formatSandboxNotice(resolveForegroundSandboxPlan(h.pi), "/tmp")).toBeUndefined();

    // Restricted outsideProject ("read") emits writable roots + /tmp read-only, plus cwd warning when outside.
    h.set({
      state: "disabled",
      permissions: h.permissions,
      background: {
        state: "enabled",
        writableRoot: "/workspace/repo",
        denyWrite: [],
        reason: "on",
        permissions: { ...h.permissions, enabled: true, projectFiles: "read-write", outsideProject: "read" },
      },
    });
    const restricted = resolveForegroundSandboxPlan(h.pi);
    expect(formatSandboxNotice(restricted, "/workspace/repo/src"))
      .toBe("Sandboxed: writable roots /workspace/repo; paths outside (including /tmp and home caches) are read-only.");
    expect(formatSandboxNotice(restricted, "/tmp"))
      .toBe("Sandboxed: writable roots /workspace/repo; paths outside (including /tmp and home caches) are read-only. Note: cwd /tmp is read-only inside the sandbox.");

    // Default project-only confinement (no explicit permissions) also emits the notice.
    h.set({
      state: "disabled",
      permissions: h.permissions,
      background: { state: "enabled", writableRoot: "/workspace/repo", denyWrite: [], reason: "on" },
    });
    expect(formatSandboxNotice(resolveForegroundSandboxPlan(h.pi), "/tmp"))
      .toBe("Sandboxed: writable roots /workspace/repo; paths outside (including /tmp and home caches) are read-only. Note: cwd /tmp is read-only inside the sandbox.");

    // outsideProject: "read-write" and "write" must not claim /tmp is read-only.
    for (const outsideProject of ["read-write", "write"] as const) {
      h.set({
        state: "disabled",
        permissions: h.permissions,
        background: {
          state: "enabled",
          writableRoot: "/workspace/repo",
          denyWrite: [],
          reason: "on",
          permissions: { ...h.permissions, enabled: true, projectFiles: "read-write", outsideProject },
        },
      });
      expect(formatSandboxNotice(resolveForegroundSandboxPlan(h.pi), "/tmp")).toBeUndefined();
    }

    // projectFiles: "read" with outsideProject: "off" reports no writable roots.
    h.set({
      state: "disabled",
      permissions: h.permissions,
      background: {
        state: "enabled",
        writableRoot: "/workspace/repo",
        denyWrite: [],
        reason: "on",
        permissions: { ...h.permissions, enabled: true, projectFiles: "read", outsideProject: "off" },
      },
    });
    expect(formatSandboxNotice(resolveForegroundSandboxPlan(h.pi), "/workspace/repo"))
      .toBe("Sandboxed: writable roots none; paths outside (including /tmp and home caches) are read-only. Note: cwd /workspace/repo is read-only inside the sandbox.");
  });
});