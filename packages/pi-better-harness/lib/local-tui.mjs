const terminalThemes = new WeakMap();
function readTheme(tui) {
  if (!terminalThemes.has(tui)) {
    const colors = tui.queryTerminalColors?.({timeoutMs:180});
    terminalThemes.set(tui,Promise.resolve(colors).then(value => {
      const rgb = c => "#" + [c.r,c.g,c.b].map(n=>n.toString(16).padStart(2,"0")).join("");
      const theme = {};
      if (value?.foreground) theme.foreground = rgb(value.foreground);
      if (value?.background) theme.background = rgb(value.background);
      const palette = ["black","red","green","yellow","blue","magenta","cyan","white","brightBlack","brightRed","brightGreen","brightYellow","brightBlue","brightMagenta","brightCyan","brightWhite"];
      value?.palette?.forEach((c,i) => { theme[palette[i]] = rgb(c); });
      return Object.keys(theme).length ? theme : undefined;
    }).catch(() => undefined));
  }
  return terminalThemes.get(tui);
}

// Observe completed Pi renders while a browser is attached. Pi owns layout, focus and input.
export function mirrorTui(ui, publish) {
  let tui, restore, cursor, theme, previous;
  const key = "pi-better-harness:web-terminal";
  function frame() {
    if (!tui) return;
    const cols = tui.terminal.columns, rows = tui.terminal.rows;
    const top = tui.getScreenLines ? 0 : tui.previousViewportTop || 0;
    const lines = tui.getScreenLines?.() ?? tui.previousLines?.slice(top,top+rows);
    if (!lines) return;
    const overlays = tui.renderedOverlayLayouts;
    const overlayRow = overlays && (overlays.at(-1)?.row ?? null);
    return {cols,rows,lines,theme,overlayRow,cursor:cursor && tui.getShowHardwareCursor?.() ? {x:cursor.col,y:cursor.row-top} : null,
      mouse:typeof tui.getScreenLines === "function"};
  }
  ui?.setWidget?.(key, instance => {
    tui = instance;
    readTheme(tui).then(value => {
      if (!tui || !value) return;
      theme = value;
      const screen = frame();
      if (screen) publish(screen);
    });
    const render = tui.doRender, extract = tui.extractCursorPosition;
    if (typeof render === "function" && typeof extract === "function") {
      const capture = function (...args) { cursor = extract.apply(this,args); return cursor; };
      const draw = function (...args) {
        const result = render.apply(this,args);
        const screen = frame();
        if (screen && !(previous && screen.cols === previous.cols && screen.rows === previous.rows &&
          screen.cursor?.x === previous.cursor?.x && screen.cursor?.y === previous.cursor?.y && screen.overlayRow === previous.overlayRow &&
          screen.lines.length === previous.lines.length && screen.lines.every((line,i)=>line === previous.lines[i]))) {
          previous = screen;
          publish(screen);
        }
        return result;
      };
      tui.extractCursorPosition = capture; tui.doRender = draw;
      restore = () => {
        if (tui.doRender === draw) tui.doRender = render;
        if (tui.extractCursorPosition === capture) tui.extractCursorPosition = extract;
      };
    }
    return {render:()=>[],invalidate(){}};
  });
  return {
    frame,
    input(data) {
      if (!tui || tui.stopped) return;
      (tui.handleTerminalInput ?? tui.handleInput)?.call(tui,data);
    },
    close() { restore?.(); ui?.setWidget?.(key,undefined); tui = undefined; }
  };
}
