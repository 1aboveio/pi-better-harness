import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { localSessionDirectory, viewerFile } from "./local-session-discovery.mjs";
import { ANSWER_BYTES, PRESENT_BYTES, UI_VERSION, fits, staleSelection, uiId } from "./local-selection.mjs";

import { mirrorTui } from "./local-tui.mjs";

function conversation(ctx) {
  let remaining = 60000;
  const messages = [];
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const m = entry.message;
    if (!m || !["user", "assistant"].includes(m.role)) continue;
    const text = typeof m.content === "string" ? m.content : m.content?.filter(p => p.type === "text").map(p => p.text).join("\n");
    if (!text) continue;
    messages.push({ role: m.role, text: text.slice(-remaining) });
    remaining -= text.length;
    if (remaining <= 0 || messages.length >= 80) break;
  }
  return messages.reverse();
}

const TOOL_INPUT_CHARS = 2048;
const TOOL_OUTPUT_CHARS = 4096;
const TOOL_OUTPUT_PARTS = 64;
// Alongside the 60,000-character transcript and bounded metadata, this leaves
// room under the 1 MiB WebSocket limit even at six JSON bytes per code unit.
const TOOL_DETAIL_CHARS = 40000;
const USER_PROXY_ENTRY = "harness-user-proxy";
const USER_PROXY_SOURCE = "User Proxy";
const LEGACY_PROXY_RESULT = /^User Proxy \((?:accept_recommendation|select_alternative|respond|investigate)\)\. Advice within existing scope only\. No human consent or permission granted\. /;

function toolInput(args, limit) {
  let text = "";
  function append(chunk) {
    const remaining = limit - text.length;
    text += chunk.slice(0, remaining);
    return chunk.length <= remaining;
  }
  function appendString(value) {
    return append(JSON.stringify(value.slice(0, limit - text.length)));
  }
  // Write a JSON prefix without serializing entire arguments before clipping.
  function write(value, depth) {
    if (typeof value === "string") return appendString(value);
    if (value === null || typeof value === "boolean" || typeof value === "number") return append(JSON.stringify(value));
    if (typeof value !== "object" || depth >= 8) return false;
    if (Array.isArray(value)) {
      if (!append("[")) return false;
      for (let i = 0; i < value.length; i++) {
        if ((i > 0 && !append(",")) || !write(value[i], depth + 1)) return false;
      }
      return append("]");
    }
    if (!append("{")) return false;
    let first = true;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if ((!first && !append(",")) || !appendString(key) || !append(":") || !write(value[key], depth + 1)) return false;
      first = false;
    }
    return append("}");
  }
  const clipped = !write(args, 0);
  return { text, clipped };
}

function toolOutput(content, limit) {
  if (typeof content === "string") return { text: content.slice(0, limit), clipped: content.length > limit };
  let text = "";
  const count = content?.length ?? 0;
  for (let i = 0; i < Math.min(count, TOOL_OUTPUT_PARTS); i++) {
    const part = content[i];
    if (part?.type !== "text" || typeof part.text !== "string" || !part.text) continue;
    const chunk = (text ? 1 : 0) + part.text.length;
    const remaining = limit - text.length;
    if (text && remaining > 0) text += "\n";
    text += part.text.slice(0, limit - text.length);
    if (chunk > remaining) return { text, clipped: true };
  }
  return { text, clipped: count > TOOL_OUTPUT_PARTS };
}

function userProxyReview(data, limit) {
  const fields = [];
  let size = 0, clipped = false;
  function add(label, value) {
    if (typeof value !== "string" || !value) return;
    const text = value.slice(0, Math.max(0, Math.min(4096, limit - size - label.length)));
    if (text) {
      fields.push([label, text]);
      size += label.length + text.length;
    }
    clipped ||= text.length < value.length;
  }
  function each(values, visit) {
    if (!Array.isArray(values)) return;
    clipped ||= values.length > 16;
    values.slice(0, 16).forEach(visit);
  }
  function inline(value) {
    if (typeof value !== "string") return "";
    clipped ||= value.length > 1024;
    return value.slice(0, 1024);
  }
  add("Scope", data.scope);
  add("Model", data.model);
  add("Thinking", data.thinking);
  add("Role revision", data.roleRevision);
  add("Settings revision", data.settingsRevision);
  add("Authority", data.authority);
  add("Tool call", data.toolCallId);
  if (typeof data.at === "number" && Math.abs(data.at) <= 8.64e15) add("Recorded at", new Date(data.at).toISOString());
  add("Disposition", data.decision?.disposition);
  add("Rationale", data.decision?.rationale);
  add("Fallback reason", data.reason);
  each(data.questions, (question, index) => {
    if (typeof question?.question !== "string") return;
    const lines = [inline(question.header), inline(question.question)];
    each(question.options, (option, optionIndex) => {
      if (typeof option?.label !== "string") return;
      const badge = question.recommendedIndex === optionIndex ? " (recommended)" : "";
      lines.push(`${optionIndex + 1}. ${inline(option.label)}${badge}`, inline(option.description));
    });
    add(`Question ${index + 1}${question.multiSelect ? " (multiple selections)" : ""}`, lines.filter(Boolean).join("\n"));
  });
  each(data.decision?.answers, answer => {
    if (!Number.isSafeInteger(answer?.questionIndex) || answer.questionIndex < 0) return;
    const choices = [];
    each(answer.optionIndexes, index => {
      if (!Number.isSafeInteger(index) || index < 0) return;
      const label = inline(data.questions?.[answer.questionIndex]?.options?.[index]?.label);
      choices.push(label ? `${index + 1}. ${label}` : `Option ${index + 1}`);
    });
    add(`Answer to question ${answer.questionIndex + 1}`, [...choices, inline(answer.text)].filter(Boolean).join("\n"));
  });
  each(data.decision?.evidence, evidence => add("Evidence", evidence));
  return { review: { receipt: data.receipt, fields, clipped }, size };
}

function isUserProxyResult(result) {
  const marker = result?.details?.userProxy;
  if (marker?.source === USER_PROXY_SOURCE || marker === true) return true;
  const parts = result?.content;
  const text = typeof parts === "string" ? parts : parts?.[0]?.type === "text" ? parts[0].text : "";
  return typeof text === "string" && LEGACY_PROXY_RESULT.test(text);
}

function reviewForQuestion(record, result, status, attributed, toolCallId) {
  if (attributed) {
    if (record?.mode === "auto" && ["delivered", "uncertain"].includes(record.receipt)) return record;
    const marker = result.details?.userProxy;
    if (marker?.source === USER_PROXY_SOURCE && marker.mode === "auto" && marker.toolCallId === toolCallId) {
      return { ...marker, receipt: marker.receipt === "uncertain" ? "uncertain" : "delivered" };
    }
    return { receipt: "delivered" };
  }
  if (record?.mode === "shadow" && record.receipt === "shadow") return record;
  if (status === "Pending" && record?.mode === "auto" && ["manual", "uncertain"].includes(record.receipt)) return record;
}

function conversationEntries(manager, pending, turnStart) {
  const entries = [], results = new Map(), reviews = new Map();
  let remaining = 60000;
  let detailRemaining = TOOL_DETAIL_CHARS;
  let clipped = false;
  let entry = manager.getLeafEntry();
  for (let scanned = 0; entry && scanned < 320 && entries.length < 80 && remaining > 0; scanned++) {
    const { id, parentId, message: m, type, customType, data } = entry;
    entry = parentId && manager.getEntry(parentId);
    if (id === turnStart || m?.role === "user") pending = false;
    if (type === "custom" && customType === USER_PROXY_ENTRY) {
      if (data?.source === USER_PROXY_SOURCE && typeof data.toolCallId === "string" && !reviews.has(data.toolCallId)) {
        reviews.set(data.toolCallId, data);
      }
      continue;
    }
    if (m?.role === "toolResult") results.set(m.toolCallId, m);
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content || [];
    const entryId = boundedEntryId(id);
    if (m.role === "assistant" && m.stopReason === "error") {
      const message = m.errorMessage || "Pi could not complete this reply.";
      const text = message.slice(0, Math.min(remaining, 4000));
      clipped ||= text.length < message.length;
      entries.push({ id: `${entryId}:error`, role: "error", text });
      remaining -= text.length;
    }
    let j = parts.length - 1;
    for (; j >= 0 && entries.length < 80 && remaining > 0; j--) {
      const part = parts[j], key = `${entryId}:${j}`;
      if (part.type === "text" && part.text) {
        const text = part.text.slice(0, remaining);
        clipped ||= text.length < part.text.length;
        entries.push({ id: key, role: m.role, text });
        remaining -= text.length;
      } else if (m.role === "assistant" && part.type === "toolCall") {
        const result = results.get(part.id);
        results.delete(part.id);
        const record = reviews.get(part.id);
        reviews.delete(part.id);
        const status = result ? (result.isError ? "Failed" : "Done") : pending ? "Pending" : "No result";
        const tool = { id: key, role: "tool", name: part.name.slice(0, 120), status };
        if (part.name === "ask_user_question") {
          const attributed = isUserProxyResult(result);
          if (attributed) tool.source = USER_PROXY_SOURCE;
          const data = reviewForQuestion(record, result, status, attributed, part.id);
          if (data) {
            const { review, size } = userProxyReview(data, detailRemaining);
            tool.review = review;
            detailRemaining -= size;
          }
        }
        if (part.arguments !== undefined) {
          const input = toolInput(part.arguments, Math.min(detailRemaining, TOOL_INPUT_CHARS));
          if (input.text) tool.input = input.text;
          if (input.clipped) tool.inputClipped = true;
          detailRemaining -= input.text.length;
        }
        const output = toolOutput(result?.content, Math.min(detailRemaining, TOOL_OUTPUT_CHARS));
        if (output.text) tool.output = output.text;
        if (output.clipped) tool.outputClipped = true;
        detailRemaining -= output.text.length;
        entries.push(tool);
      }
    }
    clipped ||= j >= 0;
    // An unresolved call from an older assistant reply is no longer running.
    if (m.role === "assistant") pending = false;
  }
  return { entries: entries.reverse(), limited: Boolean(entry) || clipped };
}

const boundedEntryId = id => id.length <= 64 ? id : `#${createHash("sha256").update(id).digest("hex")}`;

export function registerLocalSessions(pi, agentDir) {
  let current, selectionHandle;
  pi.events?.on(`${UI_VERSION}:register`, registration => {
    if (registration?.version !== UI_VERSION || selectionHandle === registration.handle) return;
    selectionHandle = registration.handle;
    current?.setSelectionHandle(selectionHandle);
  });
  pi.events?.on(`${UI_VERSION}:unregister`, registration => {
    if (registration?.version !== UI_VERSION || selectionHandle !== registration.handle) return;
    selectionHandle = undefined;
    current?.setSelectionHandle(undefined);
  });
  pi.events?.emit(`${UI_VERSION}:discover`, undefined);
  pi.on("session_start", (_event, ctx) => {
    current?.close(); current = undefined;
    if (!ctx.hasUI || (ctx.mode && ctx.mode !== "tui")) return;
    const dir = localSessionDirectory(agentDir);
    const id = randomUUID(), sockets = new Map();
    const manager = ctx.sessionManager;
    const canReadConversation = typeof manager.getLeafEntry === "function" && typeof manager.getEntry === "function";
    const selection = localSelectionOwner();
    let closed = false, running = !ctx.isIdle(), updatedAt = Date.now(), mirror, conversationRefresh, turnStart;
    function releaseMirror() {
      if ([...sockets.values()].some(peer => peer.observed)) return;
      mirror?.close(); mirror = undefined;
    }
    let sessionName;
    const row = () => {
      const sessionId = manager.getSessionId?.();
      sessionName ??= manager.getSessionName?.() || "";
      return { id, sessionId, branchId:manager.getLeafId?.(), name: sessionName || sessionId, cwd: ctx.cwd, running, updatedAt, conversation: canReadConversation };
    };
    function conversationFrame() {
      const session = row();
      return {
        type: "conversation",
        row: {
          ...session,
          sessionId: session.sessionId?.slice(0, 256),
          name: session.name?.slice(0, 1024),
          cwd: session.cwd?.slice(0, 4096)
        },
        ...conversationEntries(manager, running, turnStart)
      };
    }
    function refreshConversation() {
      if (conversationRefresh || ![...sockets.values()].some(peer => peer.conversation)) return;
      // Let Pi append the finalized message before reading the branch.
      conversationRefresh = setImmediate(() => {
        conversationRefresh = undefined;
        let frame;
        for (const peer of sockets.values()) if (peer.conversation) peer.send(frame ??= conversationFrame());
      });
    }
    const push = (ws, value) => ws.send(JSON.stringify(value));
    function sync(file) {
      if (closed || !viewerFile.test(file)) return;
      const path = join(dir, file);
      if (!existsSync(path)) { sockets.get(file)?.stop(); return; }
      if (sockets.has(file)) return;
      let info;
      try {
        process.kill(Number(viewerFile.exec(file)[1]), 0);
        info = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        if (error.code === "ESRCH") rmSync(path, { force: true });
        return;
      }
      if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535 || !/^[a-f0-9]{64}$/.test(info.key) || !/^[a-f0-9]{64}$/.test(info.proof)) return;
      const peer = { observed: false, verified: false };
      let ws, retry;
      peer.stop = () => { sockets.delete(file); selection.observe(peer, false); releaseMirror(); clearTimeout(retry); ws?.terminate(); };
      sockets.set(file, peer);
      import("ws").then(({ WebSocket }) => {
        if (sockets.get(file) !== peer) return;
        ws = new WebSocket(`ws://127.0.0.1:${info.port}/local-terminal`, { handshakeTimeout: 2500, maxPayload: 256 * 1024 });
        ws.on("open", () => push(ws, { key: info.key }));
        peer.send = value => {
          if (!peer.verified || ws.readyState !== WebSocket.OPEN) return false;
          push(ws, value);
          return true;
        };
        ws.on("error", () => ws.terminate());
        ws.on("close", () => {
          peer.verified = false; peer.observed = false; peer.conversation = false;
          selection.observe(peer, false);
          releaseMirror();
          if (sockets.get(file) !== peer) return;
          retry = setTimeout(() => { sockets.delete(file); sync(file); }, 1000);
          retry.unref();
        });
        ws.on("message", bytes => {
          if (sockets.get(file) !== peer || closed) return;
          try {
            const msg = JSON.parse(bytes);
            if (!peer.verified) {
              if (msg.type !== "verified" || msg.proof !== info.proof) return ws.terminate();
              peer.verified = true;
              peer.send({ type: "row", row: row() });
            } else if (msg.type === "observe") {
              const wasObserved = peer.observed, hadConversation = peer.conversation;
              peer.observed = msg.active === true;
              peer.conversation = canReadConversation && msg.conversation === true;
              selection.observe(peer, peer.conversation && msg.ui === UI_VERSION);
              if (peer.observed && ctx.ui?.setWidget) {
                mirror ??= mirrorTui(ctx.ui,screen => {
                  for (const observer of sockets.values()) if (observer.observed) observer.send({type:"tui",row:row(),screen});
                });
                if (!wasObserved || msg.refresh === "terminal" || !Object.hasOwn(msg, "conversation")) {
                  const screen = mirror.frame();
                  if (screen) peer.send({type:"tui",row:row(),screen});
                }
              } else if (peer.observed) peer.send({ type: "frame", row: row(), messages: conversation(ctx) });
              else releaseMirror();
              if (peer.conversation && (!hadConversation || msg.refresh === "conversation")) peer.send(conversationFrame());
            } else if (["ui.open", "ui.answer", "ui.release"].includes(msg.type)) {
              selection.receive(peer, msg, bytes.length);
            } else if (msg.type === "input" && peer.observed && typeof msg.data === "string" && msg.data.length <= 65536) {
              mirror?.input(msg.data);
            } else if (msg.type === "send" && typeof msg.text === "string" && msg.text.trim() && msg.text.length <= 32000) {
              let error;
              try { pi.sendUserMessage(msg.text, { deliverAs: "steer" }); }
              catch (e) { error = e.message; }
              peer.send({ type: "result", id: msg.id, error });
            }
          } catch { ws.terminate(); }
        });
      }).catch(() => peer.stop());
    }
    const watcher = watch(dir, { persistent: false }, (_, file) => {
      if (file) sync(file);
      else for (const name of new Set([...sockets.keys(), ...readdirSync(dir)])) sync(name);
    });
    for (const file of readdirSync(dir)) sync(file);
    current = {
      refreshConversation,
      proxyRecorded(sessionId) {
        if (sessionId && sessionId === manager.getSessionId?.()) refreshConversation();
      },
      setSelectionHandle: selection.setHandle,
      rename(name) {
        sessionName = name || "";
        updatedAt = Date.now();
        let screen, messages;
        for (const peer of sockets.values()) if (peer.verified) {
          const metadata = row();
          peer.send({ type: "row", row: metadata });
          if (!peer.observed) continue;
          if (mirror) {
            screen ??= mirror.frame();
            if (screen) peer.send({ type: "tui", row: metadata, screen });
          } else peer.send({ type: "frame", row: metadata, messages: messages ??= conversation(ctx) });
        }
        refreshConversation();
      },
      update(busy) {
        if (busy === true) turnStart = canReadConversation ? manager.getLeafEntry()?.id : undefined;
        if (busy !== undefined) running = busy;
        updatedAt = Date.now();
        let messages;
        for (const peer of sockets.values()) {
          if (!peer.verified) continue;
          if (busy !== undefined) peer.send({ type: "row", row: row() });
          if (peer.observed && !mirror) peer.send({ type: "frame", row: row(), messages: messages ??= conversation(ctx) });
        }
        refreshConversation();
      },
      close() {
        closed = true; clearImmediate(conversationRefresh); watcher.close();
        selection.setHandle(undefined);
        for (const peer of sockets.values()) peer.stop();
      }
    };
    current.setSelectionHandle(selectionHandle);
  });
  pi.on("agent_start", () => current?.update(true));
  pi.on("agent_end", () => current?.update(false));
  pi.on("session_info_changed", ({ name }) => current?.rename(name));
  pi.on("message_end", ({ message }) => {
    if (["user", "assistant", "toolResult"].includes(message.role)) current?.refreshConversation();
  });
  pi.on("turn_end", () => current?.update());
  pi.on("session_tree", () => current?.update());
  pi.on("session_shutdown", () => { current?.close(); current = undefined; });
  pi.events?.on("harness-user-proxy:recorded", notice => current?.proxyRecorded(notice?.sessionId));
}

function localSelectionOwner() {
  const subscribers = new Set();
  let handle, unsubscribe, available, claim, responding = false;
  function publish(value) {
    if (value?.view === available?.view && value?.status === available?.status) return;
    available = value;
    if (claim && (claim.view !== value?.view || value.status !== "claimed")) claim = undefined;
    for (const peer of subscribers) peer.send({ type: "ui.available", available: value });
  }
  function release() {
    if (!claim) return;
    const { view, epoch, route } = claim;
    claim = undefined;
    handle.release(view, epoch, route);
  }
  return {
    setHandle(next) {
      if (next === handle) return;
      release();
      unsubscribe?.();
      handle = next;
      unsubscribe = handle?.subscribe(value => { if (!responding) publish(value); });
      publish(handle?.current() ?? null);
    },
    observe(peer, enabled) {
      if (enabled && !subscribers.has(peer)) {
        subscribers.add(peer);
        peer.send({ type: "ui.available", available: available ?? null });
      } else if (!enabled && subscribers.delete(peer) && claim?.peer === peer) release();
    },
    receive(peer, msg, bytes) {
      const { type, route } = msg;
      if (!subscribers.has(peer) || !uiId(route)) return;
      if (type === "ui.release") {
        if (claim?.peer === peer && claim.route === route) release();
        return;
      }
      const reject = error => peer.send({ type: "ui.error", route, error });
      // Pi can withdraw availability synchronously. Send the result on the
      // originating route before publishing that transition to subscribers.
      responding = true;
      try {
        if (type === "ui.open") {
          if (!handle || claim || !uiId(msg.view)) return reject(staleSelection);
          const result = handle.claim(msg.view, route);
          if (!result.ok) return reject(result.reason);
          const { present } = result;
          claim = { peer, route, view: present.view, epoch: present.epoch };
          const frame = { type: "ui.present", route, present };
          if (fits(frame, PRESENT_BYTES) && peer.send(frame)) return;
          release();
          reject("View exceeds the web size limit or the connection closed. Continue in the terminal.");
        } else {
          if (!claim || claim.peer !== peer || claim.route !== route || bytes > ANSWER_BYTES) return reject(staleSelection);
          const result = handle.answer(route, msg.answer);
          if (!result.ok) return reject(result.reason);
          claim = undefined;
          peer.send({ type: "ui.closed", route, action: msg.answer.action });
        }
      } finally {
        responding = false;
        publish(handle?.current() ?? null);
      }
    }
  };
}
