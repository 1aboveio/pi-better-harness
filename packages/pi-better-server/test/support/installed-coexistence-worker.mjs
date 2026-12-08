import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeCoexistenceWorker({ agent, offline, workerPidFile, releaseWorker }) {
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }), { mode: 0o600 });
  writeFileSync(offline, `import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { appendFileSync, existsSync, fstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
export default pi => pi.registerProvider('openai', { baseUrl: 'https://example.invalid', apiKey: 'offline-fixture', api: 'openai-completions',
models: [{id:'gpt-4.1',name:'Offline',input:['text'],reasoning:false,contextWindow:16000,maxTokens:1000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
streamSimple(model, context) { const stream = createAssistantMessageEventStream();
const extension=realpathSync(process.argv.find(arg=>arg.endsWith('/child-ownership.ts')));
const version=JSON.parse(readFileSync(join(dirname(extension),'package.json'),'utf8')).version;
const modelPrompt=process.argv.find(arg=>arg.endsWith('/codex-model-prompt/index.ts'));
let retainedLease = false;
if (extension.includes('/runtime-generations-wave0/')) retainedLease = fstatSync(4).isFIFO();
const original = JSON.stringify(context).includes('Original-A-Subagent');
const runId = basename(dirname(process.env.PI_SUBAGENT_PREFLIGHT));
appendFileSync(${JSON.stringify(workerPidFile)}, JSON.stringify({pid:process.pid,parent:process.ppid,model:model.id,extension,modelPrompt,version,original,retainedLease,runId})+${JSON.stringify("\n")});
const message={role:'assistant',content:[{type:'text',text:'coexistence worker complete'}],api:model.api,provider:model.provider,model:model.id,stopReason:'stop',timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
const complete=()=>{stream.push({type:'start',partial:message});stream.push({type:'done',reason:'stop',message});stream.end()};
if (original) { const timer=setInterval(()=>{if(existsSync(${JSON.stringify(releaseWorker)})){clearInterval(timer);complete()}},30); }
else queueMicrotask(complete);
return stream; } });`);
}
