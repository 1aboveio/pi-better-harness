import { Terminal } from "/xterm.mjs";
import { getSessionTerminalTheme, onSessionThemeChange } from "./session-theme.mjs";

export function terminalView(container,send) {
  let defaults = getSessionTerminalTheme(), capturedTheme, themeSignature;
  const term = new Terminal({cols:80, rows:24, fontSize:13, fontFamily:"Menlo, Consolas, monospace",
    scrollback:0, allowProposedApi:false, theme:defaults ?? {background:"#101719",foreground:"#e4e7e7"}});
  container.replaceChildren();
  container.classList.add("pi-viewport");
  const mount = document.createElement("div");
  container.append(mount); term.open(mount);
  term.onData(data => send(data));
  const stopTheme = onSessionThemeChange(() => {
    defaults = getSessionTerminalTheme();
    term.options.theme = {...capturedTheme, ...defaults};
  });
  function scrollViewport(event) {
    if (event.ctrlKey) { event.stopPropagation(); return; }
    const dx = event.deltaX || (event.shiftKey ? event.deltaY : 0);
    const dy = event.shiftKey ? 0 : event.deltaY;
    // The reversed column has scrollTop 0 at the footer and negative offsets above it.
    const canPanX = dx < 0 ? container.scrollLeft > 0 : dx > 0 && container.scrollLeft < container.scrollWidth - container.clientWidth;
    const canPanY = dy < 0 ? -container.scrollTop < container.scrollHeight - container.clientHeight : dy > 0 && container.scrollTop < 0;
    if (!canPanX && !canPanY) return;
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? mount.offsetHeight / term.rows :
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? container.clientHeight : 1;
    event.preventDefault(); event.stopPropagation();
    container.scrollBy(dx * unit, dy * unit);
  }
  // Let the browser pan the visible grid before xterm forwards wheel events to Pi.
  container.addEventListener("wheel", scrollViewport, {capture:true, passive:false});
  let previous, mouse;
  let activeOverlay = null, beforeOverlay;
  return {
    draw(screen) {
      let out = "";
      if (screen.theme) {
        const signature = JSON.stringify(screen.theme);
        if (signature !== themeSignature) {
          themeSignature = signature;
          capturedTheme = screen.theme;
          term.options.theme = {...capturedTheme, ...defaults};
        }
      }
      if (!previous || term.cols !== screen.cols || term.rows !== screen.rows) {
        term.resize(screen.cols,screen.rows); previous = [];
        // Pi already wraps its rendered lines. Keep absolute row addressing across resizes.
        out = "\x1b[?1049h\x1b[?7l\x1b[r\x1b[H\x1b[2J";
      }
      if (mouse !== screen.mouse) {
        mouse = screen.mouse;
        out += mouse ? "\x1b[?1002h\x1b[?1006h" : "\x1b[?1002l\x1b[?1006l";
        out += "\x1b[?2004h";
      }
      for (let i=0;i<Math.max(previous.length,screen.lines.length);i++) {
        if (i < screen.rows && previous[i] !== screen.lines[i]) out += "\x1b["+(i+1)+";1H\x1b[0m\x1b[2K"+(screen.lines[i] || "");
      }
      previous = screen.lines;
      // Already-running Pi sessions can send the native Navigator screen without overlay coordinates.
      let overlay = screen.overlayRow;
      if (overlay === undefined) {
        overlay = screen.lines[0]?.includes("━━") && screen.lines[1]?.includes("← main (Esc)") ? 0 : null;
      }
      if (overlay !== activeOverlay) {
        if (activeOverlay === null) beforeOverlay = {left:container.scrollLeft,top:container.scrollTop};
        if (overlay === null) container.scrollTo(beforeOverlay);
        else container.scrollTo(0, container.clientHeight - container.scrollHeight + overlay * mount.offsetHeight / screen.rows);
        activeOverlay = overlay;
      }
      const pos = screen.cursor;
      out += pos && pos.y >= 0 && pos.y < screen.rows ? "\x1b["+(pos.y+1)+";"+(pos.x+1)+"H\x1b[?25h" : "\x1b[?25l";
      term.write(out);
    },
    focus:() => term.focus(),
    close() { stopTheme(); container.removeEventListener("wheel",scrollViewport,true); term.dispose(); }
  };
}
