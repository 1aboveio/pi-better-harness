// Standalone sidebar study. All activity and answers are simulated. No Pi session access.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import * as tui from '@earendil-works/pi-tui';
import lockfile from 'proper-lockfile';

const { Input, matchesKey, ProcessTerminal, truncateToWidth, visibleWidth, wrapTextWithAnsi } = tui;
const TUI = tui.TuiMainScreen ?? tui.TUI;

const session = process.argv[2] || 'demo';
if (!/^[a-zA-Z0-9_-]{1,48}$/.test(session)) throw new Error('Use a short demo session name, e.g. sidebar.mjs review');
const dir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'pi-better-harness', 'prototype-progress');
// Hex preserves case on case-insensitive volumes. The prefix cannot be a legacy session name.
const file = join(dir, `session.${Buffer.from(session).toString('hex')}.json`);
const initial = [
  { q: '哪两个 PR 在等 CI？', a: '#126 排队中，#127 在跑测试。', topic: '126' },
  { q: '为什么 #126 还没开始？', a: '还没有空闲的执行器。最近一次检查显示 queued。', topic: '126' },
];
function load() {
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const legacy = `${session}.json`;
  if (existsSync(join(dir, legacy)) && readdirSync(dir).includes(legacy)) {
    return JSON.parse(readFileSync(join(dir, legacy), 'utf8'));
  }
  return { turns: [...initial] };
}
const saved = load();
const turns = saved.turns;
const terminal = new ProcessTerminal();
const ui = new TUI(terminal);
const main = new Input();
const side = new Input();
side.setValue(saved.draft || '');
side.handleInput('\x05');
let open = false, focusSide = false, progress = true, pending, unread = false;
let scroll = 0, maxScroll = 0, note = '';
let targets = [], hovered, pressed, lastSize;
const defaultShare = 0.36;
let share = Number.isFinite(saved.share) ? saved.share : defaultShare;
let stored = { count: turns.length, draft: side.getValue(), share };
let drag, lastClick, shape;
const sideWidth = (w, cells) => Math.max(32, Math.min(w - 3 - 36, Math.round(cells)));
function dividerBounds(w, right) {
  const center = w - right;
  return { x1: center - 1, x2: center + 1, right, w };
}
function hover(id) {
  const next = id === 'divider' ? 'ew-resize' : id === 'btw' || id === 'workflow' ? 'pointer' : undefined;
  const changed = hovered !== id;
  hovered = id;
  if (next !== shape) {
    shape = next;
    terminal.write(`\x1b]22;${shape ?? (process.env.TERM_PROGRAM === 'ghostty' ? 'default' : '')}\x1b\\`);
  }
  return changed;
}
const start = Date.now();
const seconds = () => Math.floor((Date.now() - start) / 1000);
const duration = s => `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
const color = n => s => `\x1b[${n}m${s}\x1b[0m`;
const accent = color('1;38;5;147'), ok = color('38;5;115'), muted = color('38;5;246');
const dim = color('38;5;240'), bold = color(1), gold = color('38;5;222');
const fit = (s, w) => truncateToWidth(s, w, '…', true);
const pair = (l, r, w) => visibleWidth(l + r) + 1 <= w ? fit(l, w - visibleWidth(r)) + r : l;
const fill = (h, rows) => [...rows, ...Array(Math.max(0, h - rows.length)).fill('')].slice(0, h);
const clean = value => stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

function save() {
  const draft = clean(side.getValue());
  if (stored.count === turns.length && stored.draft === draft && stored.share === share) return;
  let release;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Merge only local edits while holding this session's lock. Another window may have saved since startup.
    release = lockfile.lockSync(file, { realpath: false });
    const latest = load();
    latest.turns.push(...turns.slice(stored.count));
    if (stored.draft !== draft) latest.draft = draft;
    if (stored.share !== share) latest.share = share;
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(latest), { mode: 0o600 });
    renameSync(temp, file);
    stored = { count: turns.length, draft, share };
    note = '';
  } catch {
    note = '未能保存到本机';
  } finally {
    release?.();
  }
}

function respond(q) {
  const explicit = q.match(/#?(12[678])/u)?.[1];
  const last = turns.at(-1)?.topic || '126';
  const topic = explicit ?? (/另一个|另外一个/.test(q) ? (last === '126' ? '127' : '126') : last);
  const [what, since] = {
    '126': ['还在排队，CI 尚未分配执行器', 660],
    '127': ['已通过单元测试，正在跑集成测试', 240],
    '128': ['正在修复旧会话缺少 sessionId 的类型错误', 123],
  }[topic];
  let a = `#${topic} ${what}。`;
  if (/停止|取消|执行命令|重跑|合并它/.test(q)) a = '这里只能问答。主任务没有收到操作指令。';
  else if (/还要多久|预计|什么时候/.test(q)) a = `#${topic} ${what}。目前没有预计完成时间。`;
  else if (/多久|多长|几分钟/.test(q)) a = `#${topic} ${what}，当前步骤已持续 ${duration(since + seconds())}。`;
  else if (/需要我|干预|介入/.test(q)) a = '目前没有待你决定的事项。#128 的修复仍在进行。';
  else if (/进度|进展|做完/.test(q)) a = '已完成 12/20。还有 4 个在实现，2 个在评审，2 个在等 CI。';
  else if (!explicit && !/它|另|那个|这个|为什么|怎么|现在|呢/.test(q)) a = '模拟数据只覆盖 #126、#127 和 #128。';
  return { q, a, topic };
}

function ask(q) {
  if (!q || pending) return;
  const turn = respond(q);
  scroll = 0;
  pending = turn;
  setTimeout(() => {
    turns.push(turn);
    pending = undefined;
    unread = !focusSide || scroll > 0;
    save();
    ui.requestRender();
  }, 750);
}

function showSide() {
  open = focusSide = true;
  if (!scroll) unread = false;
}

function showMain() {
  focusSide = false;
  if (terminal.columns < 80) open = false;
}

function submit() {
  const input = focusSide ? side : main;
  const text = clean(input.getValue()).trim();
  if (text === '/progress') {
    input.setValue('');
    progress = true;
    showMain();
  } else if (/^\/btw(?:\s|$)/u.test(text)) {
    const question = text.slice(4).trim();
    if (pending && question) return;
    input.setValue('');
    showSide();
    ask(question);
  } else if (focusSide && !pending && text) {
    side.setValue('');
    ask(text);
  }
}

function editor(input, active, w) {
  const prefix = input === side ? 'btw › ' : '› ';
  const prompt = active ? accent(prefix) : muted(prefix);
  if (!active) return prompt + muted(clean(input.getValue()));
  input.focused = true;
  const value = input.render(w - visibleWidth(prefix) + 2)[0].slice(2).trimEnd();
  return prompt + value;
}

// Mouse reports use one-based screen cells. The first column is a margin.
function header(title, label, id, w, right, y) {
  const size = visibleWidth(label);
  targets.push({ id, x1: right - size + 1, x2: right, y1: y, y2: y });
  const button = hovered === id ? color('1;7;38;5;147')(label) : accent(label);
  return fit(title, w - size - 1) + ' ' + button;
}

function mainPane(w, h) {
  const status = pending ? gold('回答中') : unread ? ok('新回复') : muted(`${turns.length} 轮`);
  const title = bold(`主任务 · ${session}`) + muted('  模拟');
  const head = [open ? title : header(pair(title, status, w - 13), '[ ‹ BTW ]', 'btw', w, w + 1, 1), dim('─'.repeat(w))];
  const log = [
    '处理本轮 20 个 issue，逐个验证后合并。', '',
    ok('✓') + ' #123  保留暂停状态', ok('✓') + ' #124  过滤已关闭的任务', '',
    muted('  gh pr checks 125'), ok('✓') + '  typecheck     ' + muted('42s'),
    ok('✓') + '  unit tests    ' + muted('1m 18s'), ok('✓') + '  integration   ' + muted('2m 04s'), '',
    ok('✓') + ' #125  已合并会话恢复修复', '',
    '两个 PR 还在等 CI 结果。我先处理 #128 的类型错误。', '',
    muted('  read  src/session.ts'), muted('  edit  src/session.ts  ') + ok('+6') + muted(' −2'),
    '正在为旧会话补充回归测试。',
  ].flatMap(l => l ? wrapTextWithAnsi(l, w) : ['']);
  const n = h - head.length;
  return [...head, ...fill(n, log.slice(-n))];
}

function workflow(w, height) {
  const rows = [];
  if (progress) {
    const items = ['#126  等待 CI 执行器', '#127  运行集成测试', '#128  修复类型错误'];
    const graph = ['实现 4 ──→ 评审 2 ──→ CI 2', '             ↑        │', '             └─ 修复 ←┘'];
    if (height < 17) rows.push('实现 4 · 评审 2 · 等 CI 2');
    else items.forEach((item, i) => rows.push(w >= 62
      ? fit('  ' + item, Math.floor(w / 2)) + dim('│  ') + muted(graph[i]) : '  ' + item));
  }
  const title = gold('workflow') + bold('  12/20') + ok('  active');
  const bar = header(title, progress ? '[ ▾ 收起 ]' : '[ ▸ 展开 ]', 'workflow', w, w + 1, height - 3 - rows.length);
  return [dim('─'.repeat(w)), bar, ...rows,
    pair(ok('●') + ` Working  ${duration(2292 + seconds())}`, muted('6 agents'), w),
    (focusSide ? dim : accent)('─'.repeat(w)), editor(main, !focusSide, w)];
}

function sidebar(w, h, right) {
  const body = [];
  function append({ q, a }) {
    if (body.length) body.push('');
    body.push(...wrapTextWithAnsi(accent('› ') + bold(q), w));
    body.push(...wrapTextWithAnsi(a, w - 2).map(l => '  ' + l));
  }
  turns.forEach(append);
  if (pending) append({ q: pending.q, a: muted('正在回答…') });
  const room = h - 4;

  maxScroll = Math.max(0, body.length - room);
  scroll = Math.min(scroll, maxScroll);
  const pos = maxScroll - scroll;
  const history = drag ? `${w} 列` : scroll ? `下方 ${scroll} 行` : `${turns.length} 轮`;
  const title = pair(accent('BTW') + muted(' 只读'), note ? gold(note) : unread ? ok('新回复') : muted(history), w - 11);
  const head = header(title, '[ 收起 › ]', 'btw', w, right, 1);
  return [head, dim('─'.repeat(w)), ...fill(room, body.slice(pos, pos + room)),
    (focusSide ? accent : dim)('─'.repeat(w)), editor(side, focusSide, w)];
}

function render(width, height) {
  targets = [];
  if (lastSize !== `${width}x${height}`) {
    lastSize = `${width}x${height}`;
    drag = pressed = lastClick = undefined;
    hover();
    if (width < 80 && !focusSide) open = false;
  }
  if (width < 36 || height < 13) return [truncateToWidth('请将终端扩大至 36 × 13', width)];
  const w = width - 2;
  const bottom = workflow(w, height);
  const h = height - bottom.length;
  const split = open && width >= 80;
  const right = sideWidth(w, drag?.preview ?? w * share);
  const left = w - right - 3;
  let rows;
  if (split) {
    targets.push({ id: 'divider', ...dividerBounds(w, right), y1: 1, y2: h });
    const sideRows = sidebar(right, h, w + 1);
    rows = mainPane(left, h).map((l, i) => {
      const divider = hovered === 'divider' ? accent(i === Math.floor(h / 2) ? ' ↔ ' : ' ┃ ') : dim(' │ ');
      return fit(l, left) + divider + sideRows[i];
    });
  } else rows = open ? sidebar(w, h, w + 1) : mainPane(w, h);
  if (open) targets.push({ id: 'side', x1: split ? left + 5 : 2, x2: w + 1, y1: 2, y2: h });
  targets.push({ id: 'main', x1: 2, x2: w + 1, y1: height, y2: height });
  rows.push(...bottom);
  return rows.map(l => ' ' + truncateToWidth(l, w, '…'));
}

function pointer(data) {
  const event = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
  if (!event && data !== '\x1b[O') return;
  const x = Number(event?.[2]), y = Number(event?.[3]);
  const code = Number(event?.[1]);
  const hit = targets.find(t => x >= t.x1 && x <= t.x2 && y >= t.y1 && y <= t.y2);
  const target = hit?.id;
  const next = ['btw', 'workflow', 'divider'].includes(target) ? target : undefined;
  const down = code === 0 && event[4] === 'M';
  if (drag) {
    // Capture until release, even when the pointer crosses into the workflow.
    const button = code & ~28; // Ignore modifier changes during a left drag.
    if (event && button !== 0 && button !== 32 && button !== 35) return { consume: true };
    if (event && button !== 35) {
      const width = sideWidth(drag.w, drag.right + drag.x - x);
      if (event[4] === 'M') {
        if (width !== drag.preview) { drag.preview = width; ui.requestRender(); }
        return { consume: true };
      }
      const now = Date.now();
      if (x !== drag.x || drag.preview !== drag.right) {
        share = width / drag.w;
        lastClick = undefined;
        save();
      } else if (lastClick && now - lastClick.time <= 400 && x === lastClick.x && y === lastClick.y) {
        share = defaultShare;
        lastClick = undefined;
        save();
      } else lastClick = { time: now, x, y };
      // More mouse input can arrive before the next scheduled frame.
      const bounds = dividerBounds(drag.w, sideWidth(drag.w, drag.w * share));
      Object.assign(targets.find(t => t.id === 'divider'), bounds);
      targets.find(t => t.id === 'side').x1 = bounds.x2 + 1;
      hover(y >= 1 && y <= drag.y2 && x >= bounds.x1 && x <= bounds.x2 ? 'divider' : undefined);
    } else {
      lastClick = undefined;
      hover();
    }
    drag = undefined;
    ui.requestRender();
    return { consume: true };
  }
  let changed = hover(next);
  if (down && target === 'divider') {
    drag = { ...hit, x, preview: hit.right };
    pressed = undefined;
    changed = true;
  } else if (down) {
    pressed = target;
    lastClick = undefined;
  } else if (code === 32 && target && pressed === target) {
    // Movement inside the original button keeps its click armed until release.
  } else if (code === 0 && target && pressed === target) {
    pressed = undefined;
    if (target === 'btw') {
      if (open) { open = focusSide = false; save(); }
      else showSide();
    } else if (target === 'workflow') { progress = !progress; hover(); }
    else if (target === 'main') showMain();
    else showSide();
    changed = true;
  } else {
    pressed = undefined;
    if (target === 'side' && (code === 64 || code === 65)) {
      const before = scroll;
      scroll = Math.min(maxScroll, Math.max(0, scroll + (code === 64 ? 3 : -3)));
      if (!scroll) unread = false;
      changed ||= before !== scroll;
    }
  }
  if (changed) ui.requestRender();
  return { consume: true };
}

const screen = {
  invalidate() {},
  render: width => render(width, terminal.rows),
  handleInput(key) {
    if (matchesKey(key, 'ctrl+c')) return close();
    if (matchesKey(key, 'enter')) submit();
    else (focusSide ? side : main).handleInput(key);
    ui.requestRender();
  },
};

function close() {
  clearInterval(clock);
  hover();
  if (pending) turns.push(pending);
  save();
  ui.stop();
  terminal.write('\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l');
  if (note) console.error(note);
  process.exit(note ? 1 : 0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.log(render(100, 22).map(stripVTControlCharacters).join('\n').replaceAll('\x1b_pi:c\x07', ''));
} else {
  terminal.write('\x1b[?1049h\x1b[H\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h');
  ui.addInputListener(pointer);
  ui.addChild(screen);
  ui.setFocus(screen);
  ui.start();
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
}
const clock = process.stdout.isTTY && process.stdin.isTTY ? setInterval(() => ui.requestRender(), 1000) : undefined;