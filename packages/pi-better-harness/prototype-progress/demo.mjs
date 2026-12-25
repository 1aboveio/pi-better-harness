// Throwaway Pi TUI study. Tab compares three layouts over one simulated session.
// No model, tools, session files or changes to the installed extensions.
import * as tui from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';

const { Input, matchesKey, ProcessTerminal, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } = tui;
const TUI = tui.TuiMainScreen ?? tui.TUI;

const paint = code => s => `\x1b[${code}m${s}\x1b[0m`;
const muted = paint('38;5;246'), rule = paint('38;5;240'), ok = paint('38;5;115');
const accent = paint('1;38;5;147'), warn = paint('38;5;222'), bold = paint('1');
const fit = (s, w) => truncateToWidth(s, w, '…', true);
const line = w => rule('─'.repeat(w));
const pair = (left, right, w) => visibleWidth(left + right) + 2 <= w
  ? fit(left, w - visibleWidth(right)) + right : truncateToWidth(left, w, '…');
const fill = (n, lines) => [...lines, ...Array(Math.max(0, n - lines.length)).fill('')].slice(0, n);
const wrap = (s, w) => wrapTextWithAnsi(s, w - 2).map(l => `  ${l}`);
const duration = s => `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
const layouts = ['A 底部展开', 'B 右侧分栏', 'C 临时浮层'];
const start = Date.now();
const elapsed = () => Math.floor((Date.now() - start) / 1000);
const topics = [
  ['#126', '等待 CI 执行器', 660, '为什么还在等？', 'CI 还没分配执行器。最近一次检查仍显示 queued，测试还没开始。'],
  ['#127', '运行集成测试', 240, '测试到哪了？', '单元测试已通过。集成测试还在运行，暂时没有最终结果。'],
  ['#128', '修复类型错误', 123, '哪里出错了？', '恢复会话时，旧记录没有 sessionId。当前正在补充类型检查和回归测试。'],
];

let layout = 0, mode = 'progress', selected = 0, snapshot = 0, history = [], pending;
let input = new Input();
const terminal = new ProcessTerminal();
const ui = new TUI(terminal);

function switchMode(next) {
  clearTimeout(pending);
  pending = undefined;
  input = new Input();
  history = [];
  mode = next;
  snapshot = elapsed();
}

function ask(question, instant = false) {
  if (mode !== 'btw') switchMode('btw');
  const index = topics.findIndex(([id]) => question.includes(id));
  if (index >= 0) selected = index;
  const [id, , , detail] = topics[selected];
  const q = question || `${id} ${detail}`;
  let answer = topics[selected][4];
  if (/停掉|停止|取消|重跑|重试|帮我|修改/.test(q)) answer = '这里是只读问答。主任务没有收到这条指令。';
  else if (/需要我|介入|决定/.test(q)) answer = '暂时没有待你确认的事项。#126 在等执行器，#128 有人处理。';
  else if (/预计|还要多久|什么时候/.test(q)) answer = '暂时无法估计结束时间。CI 没有提供排队顺序或预计开始时间。';
  else if (/多久|多长/.test(q)) answer = `${id} 当前步骤已持续 ${duration(topics[selected][2] + elapsed())}。`;
  else if (/进展|进度|完成了|做完/.test(q)) answer = '20 个任务已完成 12 个。还有 4 个在实现，2 个在评审，2 个在等 CI 结果。';
  else if (index < 0 && /慢|为什么|在等|卡在|CI/i.test(q)) answer = '两个 PR 在等 CI 结果。#126 还在排队，#127 正在跑集成测试。其他任务仍在推进。';
  else if (index < 0) answer = '模拟数据里没有这个答案。可以试试「#126 为什么还在等？」或「有需要我决定的吗？」';
  const turn = { q, answer: '' };
  history.push(turn);
  input = new Input();
  function finish() {
    pending = undefined;
    turn.answer = answer;
    if (!instant) ui.requestRender();
  }
  if (instant) finish();
  else pending = setTimeout(finish, 850);
}

function submit() {
  const text = input.getValue().trim();
  if (text === '/progress') return switchMode('progress');
  if (/^\/btw(?:\s|$)/.test(text)) {
    const question = text.slice(4).trim();
    if (mode !== 'btw') switchMode('btw');
    if (question) ask(question);
  } else if (mode !== 'main') ask(text);
}

function editor(width) {
  input.focused = true;
  const prefix = mode === 'main' ? '> ' : accent('btw › ');
  const text = input.render(width - visibleWidth(prefix) + 2)[0].slice(2).trimEnd();
  if (input.getValue()) return prefix + text;
  const hint = mode === 'main' ? '/progress   /btw' : mode === 'progress' || !history.length
    ? `${topics[selected][0]} ${topics[selected][3]}` : '追问…';
  return prefix + text + muted(` ${hint}`);
}

function mainPane(w, h, active) {
  const t = elapsed();
  const log = [
    bold('处理本轮 20 个 issue，逐个验证后合并。'), '',
    '我会先处理互不依赖的改动，等各自的 CI 通过后再合并。', '',
    ok('✓') + '  #122  修复重连后重复通知',
    ok('✓') + '  #123  保留暂停状态',
    ok('✓') + '  #124  过滤已关闭的任务', '',
    muted('  gh pr checks 125'),
    ok('✓') + '  typecheck     ' + muted('42s'),
    ok('✓') + '  unit tests    ' + muted('1m 18s'),
    ok('✓') + '  integration   ' + muted('2m 04s'), '',
    ok('✓') + '  #125  已合并会话恢复修复', '',
    '两个 PR 还在等 CI 结果。我先看 #128 的类型错误。', '',
    muted('  read   src/session.ts'),
    muted('  edit   src/session.ts  ') + ok('+6') + muted('  −2'),
    accent('●') + '  #128  补充旧会话的回归测试',
  ];
  const tail = [pair(accent('●') + ' Working' + muted(`  ${duration(2292 + t)}`), muted('6 agents'), w)];
  if (active && h >= 6) tail.unshift('', pair(warn('todo') + muted('  12/20 已完成'), accent('active'), w));
  if (active) tail.push(line(w), mode === 'main' ? editor(w) : muted('>'), line(w));
  const room = Math.max(0, h - tail.length);
  const body = log.flatMap(l => l ? wrapTextWithAnsi(l, w) : ['']);
  return [...fill(room, body.slice(-room)), ...tail].slice(-h);
}

function panel(w, h, roomy) {
  const progress = mode === 'progress';
  const header = progress ? pair(warn('progress') + bold('  12/20 已完成'), muted(`快照 ${duration(2292 + snapshot)}`), w)
    : pair(accent('btw') + muted('  只读问答'), muted('仅本次会话'), w);
  const body = [];
  if (progress) {
    body.push(muted(w < 32 ? '  实现 4 · 评审 2 · 等 CI 2' : '  4 个实现 · 2 个评审 · 2 个等 CI'));
    if (roomy) body.push('');
    topics.forEach(([id, label, age], i) => {
      const row = pair(`${i === selected ? '› ' : '  '}${id}  ${label}`, duration(age + snapshot), w);
      body.push(i === selected ? accent(row) : row);
    });
    if (roomy) body.push('');
    body.push(ok('  ✓ #125 已合并') + muted(`  ${32 + snapshot}s 前`));
  } else if (!history.length) {
    body.push('  当前任务已完成 12/20。', muted('  #126 等待 CI，#128 正在修复。'));
  } else {
    history.forEach(({ q, answer }, i) => {
      if (i) body.push('');
      body.push(...wrapTextWithAnsi(accent('› ') + bold(q), w), ...wrap(answer || muted('正在回答…'), w));
    });
  }
  const footer = [line(w), pending ? muted('btw › 正在回答…') : editor(w)];
  const room = h - footer.length - 1;
  const offset = progress ? Math.max(0, selected + 2 + Number(roomy) - room) : Math.max(0, body.length - room);
  return [header, ...fill(room, body.slice(offset)), ...footer];
}

function render(width, height) {
  if (width < 36 || height < 13) return [truncateToWidth('请将终端扩大至 36 × 13', width)];
  const w = width - 2, h = height - 3;
  const split = layout === 1 && w >= 74;
  const title = layouts[layout] + (layout === 1 && !split ? ' · 上下' : '');
  const top = pair(muted('模拟  ') + accent(title), muted('pi-better-harness'), w);
  let rows;
  if (mode === 'main') rows = mainPane(w, h, true);
  else if (split) {
    const right = Math.min(58, Math.floor(w * 0.47));
    const left = w - right - 3;
    const side = [...panel(right, h - 1, h >= 13), line(right)];
    rows = mainPane(left, h, true).map((l, i) => fit(l, left) + rule(' │ ') + side[i]);
  } else if (layout === 2) {
    const reserve = h >= 14 ? 4 : 1;
    rows = mainPane(w, h, reserve === 4);
    const bw = Math.min(66, w < 46 ? w : w - 4), bh = Math.min(12, h - reserve);
    const x = Math.floor((w - bw) / 2), y = Math.floor((h - bh - reserve) / 2);
    const border = (a, b) => accent(a + '─'.repeat(bw - 2) + b);
    const box = [border('╭', '╮'), ...panel(bw - 4, bh - 2, bh >= 12).map(l => accent('│ ') + fit(l, bw - 4) + accent(' │')), border('╰', '╯')];
    box.forEach((l, i) => {
      const base = stripVTControlCharacters(rows[y + i]);
      const left = x > 5 ? sliceByColumn(base, 0, x - 1, true) : '';
      const right = x > 5 ? ' ' + sliceByColumn(base, x + bw + 1, w, true) : '';
      rows[y + i] = rule(fit(left, x)) + l + rule(right);
    });
  } else {
    const size = Math.min(h - 2, layout === 1 ? Math.max(9, Math.floor(h / 2)) : 8);
    rows = [...mainPane(w, h - size - 1, false), line(w), ...panel(w, size, size >= 10)];
  }
  const actions = mode === 'main' ? '/progress   /btw' : pending ? 'Esc 取消回答' : mode === 'progress' ? '↑↓ 选择  Enter 追问  Esc 返回' : 'Enter 发送  Esc 返回';
  const compact = mode === 'main' ? 'Tab 切换  Ctrl+C 退出' : pending ? 'Esc 取消回答  Tab 切换  ^C 退出' : 'Enter 追问  Esc 返回  Tab 切换  ^C';
  const footer = w < 52 ? compact : pair(actions, 'Tab 切换  Ctrl+C 退出', w);
  return [top, line(w), ...rows, muted(footer)].map(l => ' ' + truncateToWidth(l, w, '…'));
}

const screen = {
  invalidate() {},
  render: width => render(width, terminal.rows),
  handleInput(key) {
    if (matchesKey(key, 'ctrl+c')) return close();
    if (matchesKey(key, 'tab')) layout = (layout + 1) % 3;
    else if (matchesKey(key, 'escape')) {
      if (pending) {
        clearTimeout(pending);
        pending = undefined;
        input.setValue(history.pop().q);
        input.handleInput('\x05');
      } else switchMode('main');
    } else if (pending) return;
    else if (mode === 'progress' && (matchesKey(key, 'up') || matchesKey(key, 'down'))) {
      selected = (selected + (matchesKey(key, 'up') ? 2 : 1)) % topics.length;
    } else if (matchesKey(key, 'enter')) submit();
    else input.handleInput(key);
    ui.requestRender();
  },
};

function close() {
  clearInterval(clock);
  clearTimeout(pending);
  ui.stop();
  terminal.write('\x1b[?1049l');
  process.exit(0);
}

if (process.argv.includes('--preview') || !process.stdout.isTTY || !process.stdin.isTTY) {
  const [width = 96, height = 20] = process.argv.slice(3).map(Number);
  for (layout = 0; layout < 3; layout++) {
    switchMode('progress');
    const print = () => console.log(render(width, height).join('\n').replaceAll('\x1b_pi:c\x07', ''));
    print();
    ask('#126 为什么还在等？', true);
    print();
  }
  process.exit(0);
}

terminal.write('\x1b[?1049h\x1b[H');
ui.addChild(screen);
ui.setFocus(screen);
ui.start();
const clock = setInterval(() => ui.requestRender(), 1000);
process.on('SIGTERM', close);
process.on('SIGINT', close);