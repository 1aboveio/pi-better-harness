import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import background from '../../../pi-better-background-tasks/src/index.ts';
import goal from '../../../pi-better-goal/src/index.ts';

// Use the same registered Background tool as the hosted resource fixture.
// The tiny language model only generates text. The command makes launch deterministic.
export default function hostedPrefixGoal(pi) {
  let spawn;
  background({ ...pi, registerTool(tool) {
    if (tool.name === 'bg_task_spawn') spawn = tool;
    pi.registerTool(tool);
  } });
  goal(pi);

  pi.registerCommand('hosted_prefix_background', {
    description: 'Launch the hosted prefix workload task',
    handler: async (_args, ctx) => {
      const job = `const fs = require('node:fs');
        fs.writeFileSync('background-started', String(process.pid));
        const deadline = Date.now() + 20000;
        const timer = setInterval(() => {
          if (fs.existsSync('background-release')) {
            clearInterval(timer);
            console.log('hosted-prefix-background-done');
          } else if (Date.now() >= deadline) {
            clearInterval(timer);
            process.exitCode = 1;
          }
        }, 25);`;
      if (!spawn) throw new Error('Background spawn tool was not registered');
      try {
        const result = await spawn.execute('hosted-prefix-launch', { shell: false, callback: true,
          argv: [process.execPath, '-e', job] }, undefined, undefined, ctx);
        writeFileSync(join(ctx.cwd, 'background-admission.json'), JSON.stringify(result));
      } catch (error) {
        writeFileSync(join(ctx.cwd, 'background-admission.json'), JSON.stringify({ error: String(error) }));
        throw error;
      }
    },
  });
}
