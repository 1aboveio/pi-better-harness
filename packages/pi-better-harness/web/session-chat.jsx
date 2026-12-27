import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { MessageScroller as Scroller } from "@shadcn/react/message-scroller";
import { Collapsible } from "@base-ui/react/collapsible";
import { ArrowDown, ChevronRight, FilePenLine, FileText, GitBranch, Globe, Network, Search, SquareTerminal, Wrench } from "lucide-react";
import { InteractiveSelection } from "./interactive-selection.jsx";

export { mountThemeMenu } from "./theme-menu.jsx";

const reviewLabels = { shadow: "Historical Shadow proposal", manual: "Manual review", uncertain: "Receipt uncertain" };

function toolIcon(name) {
  if (/^(bash|shell|run_application|remote_bash|exec)(_|$)/.test(name)) return SquareTerminal;
  if (/^(read|read_file)(_|$)/.test(name)) return FileText;
  if (/^(edit|write|apply_patch)(_|$)/.test(name)) return FilePenLine;
  if (/^(web_|browser_|mcp__agent_browser|mcp__chrome_devtools)/.test(name)) return Globe;
  if (/^(search|find|grep|rg)(_|$)/.test(name)) return Search;
  if (/^(subagent|agents_catalog|bg_task)/.test(name)) return Network;
  if (/^git(_|$)/.test(name)) return GitBranch;
  return Wrench;
}

// shadcn AI Elements Chat and Tool composition, adapted to the console's CSS and session protocol.
function Tool({ entry }) {
  const Icon = toolIcon(entry.name);
  const receipt = entry.review?.receipt;
  const reviewLabel = entry.source === "User Proxy" ? "Autopilot" : reviewLabels[receipt];
  return <Collapsible.Root data-slot="trace" className="chat-tool">
    <Collapsible.Trigger data-slot="trace-collapsible-trigger" className="chat-tool-trigger">
      <span data-slot="trace-line" className="chat-tool-line" data-review={receipt}>
        <Icon data-slot="trace-icon" aria-hidden="true" />
        <code data-slot="trace-title">{entry.name}</code>
        <span className="chat-tool-status" data-status={entry.status}>{entry.status}</span>
        {reviewLabel && <span className="chat-tool-status" data-source={entry.source}>{reviewLabel}</span>}
        <ChevronRight className="chat-tool-chevron" aria-hidden="true" />
      </span>
    </Collapsible.Trigger>
    <Collapsible.Panel data-slot="trace-collapsible-content" className="chat-tool-panel">
      {(entry.input || entry.inputClipped) && <><h3>{entry.inputClipped ? "Input preview" : "Input"}</h3><pre>{entry.input}</pre></>}
      {(entry.output || entry.outputClipped) && <><h3>{entry.outputClipped ? "Output preview" : "Output"}</h3><pre>{entry.output}</pre></>}
      {entry.review && <ReviewDetails review={entry.review} source={entry.source} label={reviewLabel} />}
      {!entry.review && !entry.input && !entry.output && !entry.inputClipped && !entry.outputClipped && <p>No details recorded.</p>}
    </Collapsible.Panel>
  </Collapsible.Root>;
}

function ReviewDetails({ review, source, label }) {
  return <>
    <h3>{source ? "Autopilot receipt" : label}</h3>
    <dl className="chat-tool-review">
      {source && <><div><dt>Source</dt><dd>{source}</dd></div>
        <div><dt>Receipt</dt><dd>{review.receipt === "uncertain" ? "Uncertain" : "Delivered"}</dd></div></>}
      {review.fields.map(([name, text], index) => <div key={index}><dt>{name}</dt><dd>{text}</dd></div>)}
    </dl>
    {review.clipped && <p>Some review details are clipped.</p>}
  </>;
}

function Message({ entry }) {
  const user = entry.role === "user";
  return <article data-slot="message" data-align={user ? "end" : "start"} data-role={entry.role}>
    <div data-slot="message-content">
      <h3>{user ? "You" : entry.role === "error" ? "Reply failed" : "Pi"}</h3>
      {user ? <div data-slot="bubble" data-variant="muted"><p data-slot="bubble-content">{entry.text}</p></div> : <p>{entry.text}</p>}
    </div>
  </article>;
}

function Chat({ entries, limited, selectedEntry }) {
  return <Scroller.Provider autoScroll={!selectedEntry} defaultScrollPosition={selectedEntry ? "start" : "end"}>
    <Scroller.Root className="chat-scroller">
      <Scroller.Viewport className="chat-viewport" aria-label="Conversation transcript" role="region" tabIndex={0}>
        <Scroller.Content className="chat-transcript">
          {!entries ? <p className="chat-empty" role="status">Loading conversation...</p> :
            (limited || !entries.length) && <p className="chat-empty">{limited ? (entries.length ? "Showing a limited preview of recent history." : "No messages in recent history.") : "No messages yet."}</p>}
          {entries?.map(entry => <Scroller.Item key={entry.id} messageId={entry.id} scrollAnchor={entry.role === "user"}>
            {entry.id === selectedEntry && <p className="archived-entry" tabIndex={-1} ref={node => node?.focus()}>Selected entry {entry.id}</p>}
            {entry.role === "tool" ? <Tool entry={entry} /> : <Message entry={entry} />}
          </Scroller.Item>)}
        </Scroller.Content>
      </Scroller.Viewport>
      <Scroller.Button direction="end" className="chat-scroll-button" aria-label="Scroll to latest message"><ArrowDown aria-hidden="true" /></Scroller.Button>
    </Scroller.Root>
  </Scroller.Provider>;
}

export function mountSessionChat(target) {
  const root = createRoot(target);
  let frame = {}, selection;
  const render = () => root.render(<>
    <Chat entries={frame.entries} limited={frame.limited} selectedEntry={frame.selectedEntry} />
    <InteractiveSelection selection={selection} />
  </>);
  return {
    draw(next = {}) { frame = next; render(); },
    drawSelection(next, immediately = false) {
      selection = next;
      if (immediately) flushSync(render);
      else render();
    },
    close() { root.unmount(); },
  };
}