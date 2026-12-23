// Relay Turn Guard — Bun 侧的观测钩子。
//
// 网关中间件跑在 moejs（Go 里的 JS 引擎）里，没有文件系统，日志只能进
// app.log 并随 5MB 轮转消失。这个钩子跑在 Bun 宿主里，负责把「看到过什么」
// 落盘，并顺手更新一份页面能加载的快照（page/events.js）。
//
// 它绝不修改请求体：只观察、只记录，返回 undefined。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PAGE_SNAPSHOT = path.join(HERE, "page", "events.js")
const EVENTS_FILE = path.join(os.homedir(), ".config", "magpie", "relay-turn-guard", "events.jsonl")
const SNAPSHOT_LIMIT = 200
const SNAPSHOT_MIN_MS = 2000

let lastSnapshotAt = 0

function opts(ctx) {
  const raw = ctx && ctx.options && typeof ctx.options === "object" ? ctx.options : {}
  return {
    enabled: raw.enabled !== false && raw.mode !== "paused",
    providers: Array.isArray(raw.providers)
      ? raw.providers.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().toLowerCase())
      : ["xingchiapi"],
    maxTurns: Number.isFinite(raw.maxTurns) ? raw.maxTurns : 85,
    dryRun: raw.dryRun === true,
    logSeen: raw.logSeen !== false,
    eventsFile: typeof raw.eventsFile === "string" && raw.eventsFile.trim() ? raw.eventsFile.trim() : EVENTS_FILE,
  }
}

// 连续模型回复块算一轮：anthropic / chat 看 assistant 连续段，
// responses 看 message(assistant) 与各类工具调用项组成的连续段。
function countTurns(protocol, body) {
  if (!body || typeof body !== "object") return 0
  if (protocol === "anthropic" || (protocol !== "responses" && Array.isArray(body.messages))) {
    let turns = 0
    let open = false
    for (const m of body.messages || []) {
      if (!m || typeof m !== "object") continue
      if (m.role === "assistant") {
        if (!open) {
          turns++
          open = true
        }
      } else {
        open = false
      }
    }
    return turns
  }
  if (Array.isArray(body.input)) {
    const outputTypes = new Set([
      "reasoning",
      "function_call",
      "custom_tool_call",
      "web_search_call",
      "tool_search_call",
      "local_shell_call",
      "image_generation_call",
      "mcp_call",
      "computer_call",
      "code_interpreter_call",
      "file_search_call",
    ])
    let turns = 0
    let open = false
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue
      const isModel =
        (item.type === "message" && item.role === "assistant") || outputTypes.has(item.type)
      if (isModel) {
        if (!open) {
          turns++
          open = true
        }
      } else {
        open = false
      }
    }
    return turns
  }
  return 0
}

function providerOf(model) {
  const s = typeof model === "string" ? model : ""
  const i = s.indexOf("/")
  return i > 0 ? s.slice(0, i).toLowerCase() : ""
}

function appendEvent(file, event) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(event) + "\n", "utf8")
  } catch {
    // 记录失败绝不影响请求
  }
}

function readTail(file, limit) {
  try {
    const text = fs.readFileSync(file, "utf8")
    const lines = text.split("\n").filter(Boolean)
    return lines.slice(-limit)
  } catch {
    return []
  }
}

function writeSnapshot(file, eventsFile) {
  const now = Date.now()
  if (now - lastSnapshotAt < SNAPSHOT_MIN_MS) return
  lastSnapshotAt = now
  const lines = readTail(eventsFile, SNAPSHOT_LIMIT)
  const rows = []
  for (const line of lines) {
    try {
      rows.push(JSON.parse(line))
    } catch {}
  }
  try {
    fs.writeFileSync(
      file,
      `window.__RELAY_TURN_GUARD_EVENTS__ = ${JSON.stringify(rows)};\n`,
      "utf8",
    )
  } catch {
    // 页面目录不可写时静默跳过，磁盘日志仍在
  }
}

export async function onRequest(body, ctx) {
  const o = opts(ctx)
  if (!o.enabled || !o.logSeen) return undefined

  const protocol = (ctx && ctx.protocol) || "unknown"
  const model = (ctx && ctx.model) || ""
  const turns = countTurns(protocol, body)
  const pid = providerOf(model)

  const matched = o.providers.includes("*") || (pid && o.providers.includes(pid))
  // 只记真正关心的供应商，或轮数已经逼近阈值的请求，避免把每个请求都写一遍
  if (!matched && turns < Math.max(20, o.maxTurns - 25)) return undefined

  const reached = turns >= o.maxTurns
  const event = {
    t: new Date().toISOString(),
    kind: reached ? (o.dryRun ? "dry-run" : "fold") : "seen",
    protocol,
    model,
    provider: pid || "(unknown)",
    agent: (ctx && ctx.agent) || "",
    turns,
    threshold: o.maxTurns,
  }

  appendEvent(o.eventsFile, event)
  writeSnapshot(PAGE_SNAPSHOT, o.eventsFile)

  if (typeof console !== "undefined" && typeof console.log === "function") {
    console.log(
      `[relay-turn-guard] ${event.kind}: ${protocol} ${event.provider} ${turns}/${o.maxTurns} 轮${matched ? "" : "（未匹配供应商，仅因轮数接近阈值记录）"}`,
    )
  }
  return undefined
}
