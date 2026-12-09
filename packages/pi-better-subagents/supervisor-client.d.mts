import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
export function supervisorAssignment(owner: { agentDir: string; workspace: string; sessionId: string }): { assignmentId: string; attemptId: string } | undefined;
export function openSupervisorClient(pi: ExtensionAPI, ctx: ExtensionContext, signal: AbortSignal): Promise<{
    close(): void;
    decision(action: string, scope: Record<string, string>, token?: string, answer?: string): Promise<{
        status: string; token?: string; workspace?: string; expires?: number; timeoutMs?: number; durationMinutes?: number;
    }>;
    sharedReadDiagnosis(verifiedIncident?: string): Promise<{ status: string; incident?: { id: string; recommendation: string } }>;
    review(scenario: string, action: "begin" | "finish" | "release", token?: string, scopeRevision?: string): Promise<{ status: string; token?: string }>;
    role(): Promise<{ revision: string; instructions: string; model?: string | null; effort?: ThinkingLevel | "off" | null } | undefined>;
}>;
