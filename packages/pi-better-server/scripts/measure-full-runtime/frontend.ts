import { createAgentSession, initTheme, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import subagents from '../../../pi-better-subagents/index.ts';
import background from '../../../pi-better-background-tasks/src/index.ts';
import { getObservedWaitHost } from '../../../pi-better-background-tasks/src/observed-waits.ts';
import { observedProfile } from '../../../pi-better-background-tasks/src/shared-runtime-profile.ts';
let backgroundApi: any;
const capturedBackground = (pi: any) => { backgroundApi = pi; return background(pi); };
const cwd = process.env.LAUNCH_WORKSPACE!, agentDir = process.env.PI_CODING_AGENT_DIR!;
const startupFile = process.argv.includes('--record-startup') && process.env.PI_RESOURCE_REPORT_DIR
  ? join(process.env.PI_RESOURCE_REPORT_DIR, `${process.pid}.startup`) : undefined;
function startupPhase(phase: string, details?: { instanceId?: string; failureStage?: string; sendError?: string }) {
  if (!startupFile) return;
  // Keep the last phase independently of IPC, without leaving partial snapshots.
  try {
    writeFileSync(`${startupFile}.tmp`, JSON.stringify({ phase, at: Date.now(), ...details }));
    renameSync(`${startupFile}.tmp`, startupFile);
  } catch { /* Diagnostics must not prevent the fixture from becoming ready. */ }
}
startupPhase('load-extensions');
const settingsManager = SettingsManager.inMemory({});
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true, extensionFactories: process.env.BACKGROUND_ONLY ? [capturedBackground] : [subagents, capturedBackground] });
await resourceLoader.reload();
startupPhase('create-session');
const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, sessionManager: process.env.BACKGROUND_SESSION_FILE ? SessionManager.open(process.env.BACKGROUND_SESSION_FILE) : SessionManager.inMemory(cwd), noTools: 'all' });
const testNavigator = process.env.BACKGROUND_TEST_NAVIGATOR === "1";
if (testNavigator) initTheme("dark", false);
startupPhase('bind-extensions');
await session.bindExtensions({ mode: testNavigator ? 'tui' : 'print',
  ...(testNavigator ? { uiContext: { ...session.extensionRunner.createContext().ui, setEditorComponent() {}, setWidget() {}, setStatus() {} } } : {}), onError: error => { throw new Error(String(error)); } });
const profile = observedProfile(agentDir);
startupPhase('await-managed-profile');
const startup = await profile?.start();
if (startup?.managed.status !== 'available') {
  startupPhase('managed-unavailable', { failureStage: startup?.managed.status === 'unavailable' ? startup.managed.failure.stage : startup?.managed.status ?? 'no-profile' });
  throw profile?.componentUnavailable('backgroundTasks') ?? new Error('Fixture runtime was not verified');
}
const ready = { ready: true, pid: process.pid, sessionId: session.sessionId };
if (startupFile) {
  const instanceId = startup.managed.owner.instanceId;
  startupPhase('ready-send-pending', { instanceId });
  process.send?.(ready, error => {
    if (error) {
      startupPhase('ready-send-error', { instanceId, sendError: error.name });
      throw error;
    }
    startupPhase('ready-send-completed', { instanceId });
  });
} else {
  process.send?.(ready);
}
process.on('message', async (request: any) => {
  try {
    if (request.stop) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); process.disconnect(); return; }
    if(request.barrier){await getObservedWaitHost(backgroundApi)!.reconcileNow();process.send?.({id:request.id,result:{ready:true}});return;}
    if (request.navigatorRows) {
      const state = (globalThis as any)[Symbol.for("pi-better-harness.navigator.state")];
      process.send?.({ id: request.id, result: state.providers.get("background-tasks").listRows(Date.now()) });
      return;
    }
    if(request.entries){process.send?.({id:request.id,result:session.sessionManager.getBranch()});return;}
    const tool = session.extensionRunner.getToolDefinition(request.tool);
    if (!tool) throw new Error(`Missing real tool ${request.tool}`);
    const result = await tool.execute(request.key, request.params, undefined, undefined, session.extensionRunner.createContext());
    process.send?.({ id: request.id, result });
  } catch (error) { process.send?.({ id: request.id, error: String(error), stack: (error as Error).stack }); }
});
