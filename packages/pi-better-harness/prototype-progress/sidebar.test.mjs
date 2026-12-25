import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Exercise pi-tui's real input decoder and renderer with isolated terminal streams.
function terminal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'btw-test-'));
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(child => {
      const done = once(child, 'exit');
      child.kill();
      return done;
    }));
    rmSync(dir, { recursive: true, force: true });
  });
  return (session = 'demo') => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      process.stdin.isTTY = process.stdout.isTTY = true;
      process.argv = [process.execPath, 'sidebar.mjs', ${JSON.stringify(session)}];
      await import('./sidebar.mjs');
    `], {
      cwd: new URL('.', import.meta.url),
      env: { ...process.env, XDG_STATE_HOME: dir, COLUMNS: '104', LINES: '24', TERM_PROGRAM: 'ghostty' },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exit = once(child, 'exit');
    running.add(child);
    child.once('exit', () => running.delete(child));
    const output = child.stdout.setEncoding('utf8')[Symbol.asyncIterator]();
    let pending = '';
    return {
      states: () => {
        const folder = join(dir, 'pi-better-harness', 'prototype-progress');
        return readdirSync(folder).filter(name => name.endsWith('.json'))
          .map(name => JSON.parse(readFileSync(join(folder, name), 'utf8')));
      },
      send: bytes => child.stdin.write(bytes),
      async see(text) {
        while (!pending.includes(text)) {
          const chunk = await output.next();
          assert.ok(!chunk.done, `terminal closed before ${text}`);
          pending += chunk.value;
        }
        pending = pending.slice(pending.indexOf(text) + text.length);
      },
      async close() {
        child.stdin.write('\x03');
        assert.deepEqual(await exit, [0, null]);
      },
    };
  };
}

test('case-distinct sessions preserve independent drafts', { timeout: 5000 }, async t => {
  const start = terminal(t);
  for (const [name, draft] of [['review', 'firstDraft'], ['Review', 'secondDraft']]) {
    const window = start(name);
    await window.see('‹ BTW');
    window.send('/btw\r');
    await window.see('收起 ›');
    window.send(draft);
    await window.see(draft);
    await window.close();
    if (name === 'Review') assert.deepEqual(window.states().map(s => s.draft).sort(), ['firstDraft', 'secondDraft']);
  }
});

test('a one-cell movement within the button still activates it', { timeout: 5000 }, async t => {
  const screen = terminal(t)();
  await screen.see('‹ BTW');
  screen.send('\x1b[<0;98;1M\x1b[<32;99;1M\x1b[<0;99;1minSidebar');
  await screen.see('inSidebar');
  await screen.close();
  assert.equal(screen.states()[0].draft, 'inSidebar');
});

test('a stale window cannot erase another window’s saved conversation', { timeout: 5000 }, async t => {
  const start = terminal(t);
  const first = start(), second = start();
  await Promise.all([first.see('‹ BTW'), second.see('‹ BTW')]);
  first.send('/btw #127 呢？\r');
  await first.see('已通过单元测试');
  await first.close();
  await second.close();
  assert.equal(second.states()[0].turns.at(-1).q, '#127 呢？');
  const restored = start();
  await restored.see('‹ BTW');
  restored.send('/btw\r');
  await restored.see('#127 呢？');
  restored.send('它多久了？\r');
  await restored.see('#127 已通过');
  await restored.close();
});

test('only a left release commits a divider drag, and double-click resets it', { timeout: 5000 }, async t => {
  const start = terminal(t);
  const screen = start();
  await screen.see('‹ BTW');
  screen.send('\x1b[<35;99;1M');
  await screen.see('\x1b]22;pointer');
  screen.send('\x1b[<0;99;1M\x1b[<0;99;1m');
  await screen.see('收起 ›');
  screen.send('\x1b[<35;65;5M');
  await screen.see('\x1b]22;ew-resize');
  screen.send('\x1b[<0;65;5M\x1b[<32;55;5M');
  await screen.see('47 列');
  screen.send('\x1b[<2;55;5m\x1b[<32;50;18M\x1b[<0;50;18m');
  await screen.see('2 轮');
  await screen.close();
  assert.equal(Math.round(screen.states()[0].share * 102), 52);
  const next = start();
  await next.see('‹ BTW');
  next.send('/btw\r');
  await next.see('收起 ›');
  next.send('\x1b[<35;50;5M');
  await next.see('\x1b]22;ew-resize');
  next.send('\x1b[<0;50;5M\x1b[<0;50;5m'.repeat(2));
  await next.see('\x1b]22;default');
  next.send('\x1b[<35;65;5M');
  await next.see('\x1b]22;ew-resize');
  await next.close();
});