// Relay Turn Guard for Magpie Gateway (runs in-process on moejs).
// Folds or hands off conversation context before an upstream relay with a
// per-conversation model-turn cap (e.g. 100 turns) rejects the request,
// keeping Codex / Claude / OpenCode tasks running seamlessly.

const PLUGIN_TAG = "relay-turn-guard"

const DEFAULT_OPTIONS = {
  enabled: true,
  mode: "checkpoint", // "checkpoint" | "handoff" | "paused"
  limitTurns: 100, // 上游单会话轮数上限
  marginTurns: 15, // 安全余量：默认在 100 - 15 = 85 轮触发
  maxTurns: 85,
  keepRecentTurns: 30,
  handoffKeepTurns: 12,
  providers: ["xingchiapi"],
  hostPatterns: ["xingchiapi.com"],
  rotateCacheKey: true,
  maxDigestChars: 24000,
  logCompactions: true,
  dryRun: false, // true = 只记录“本应折叠”，不改请求
}

const RESPONSES_MODEL_TYPES = new Set([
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

const RESPONSES_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "tool_search_call",
  "local_shell_call",
  "mcp_call",
  "computer_call",
])

const RESPONSES_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "tool_search_output",
  "local_shell_call_output",
  "mcp_call_output",
  "computer_call_output",
])

function clampInt(val, fallback, min, max) {
  const n = typeof val === "number" ? Math.trunc(val) : parseInt(String(val ?? ""), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function resolveOptions(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  const mode = src.mode === "handoff" || src.mode === "paused" ? src.mode : "checkpoint"
  const enabled = src.enabled !== false && mode !== "paused"
  const limitTurns = clampInt(src.limitTurns, DEFAULT_OPTIONS.limitTurns, 20, 200)
  const marginTurns = clampInt(src.marginTurns, DEFAULT_OPTIONS.marginTurns, 1, 60)
  // 没显式给 maxTurns 时，按「上游上限 - 安全余量」推导，避免手算错阈值
  const derivedMax = clampInt(limitTurns - marginTurns, DEFAULT_OPTIONS.maxTurns, 20, 98)
  const maxTurns = src.maxTurns === undefined ? derivedMax : clampInt(src.maxTurns, derivedMax, 20, 98)
  const defaultKeep = mode === "handoff" ? DEFAULT_OPTIONS.handoffKeepTurns : DEFAULT_OPTIONS.keepRecentTurns
  const rawKeep = mode === "handoff" ? (src.handoffKeepTurns ?? src.keepRecentTurns) : src.keepRecentTurns
  const keepRecentTurns = clampInt(rawKeep, defaultKeep, 4, Math.max(4, maxTurns - 5))
  const providers = Array.isArray(src.providers)
    ? src.providers.filter((x) => typeof x === "string" && x.trim() !== "").map((x) => x.trim().toLowerCase())
    : DEFAULT_OPTIONS.providers
  const hostPatterns = Array.isArray(src.hostPatterns)
    ? src.hostPatterns.filter((x) => typeof x === "string" && x.trim() !== "").map((x) => x.trim().toLowerCase())
    : DEFAULT_OPTIONS.hostPatterns
  return {
    enabled,
    mode,
    limitTurns,
    marginTurns,
    maxTurns,
    keepRecentTurns,
    providers,
    hostPatterns,
    rotateCacheKey: src.rotateCacheKey !== false,
    maxDigestChars: clampInt(src.maxDigestChars, DEFAULT_OPTIONS.maxDigestChars, 2000, 80000),
    logCompactions: src.logCompactions !== false,
    dryRun: src.dryRun === true,
  }
}

function hostOf(origin) {
  if (typeof origin !== "string" || !origin) return ""
  let s = origin.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
  s = s.split("/")[0]
  s = s.replace(/:\d+$/, "")
  return s
}

// 精确 / 子域匹配，避免原版 indexOf 把 notxingchiapi.com 也算命中
function hostMatches(host, pattern) {
  if (!host || !pattern) return false
  const pat = hostOf(pattern)
  if (!pat) return false
  if (pat === host) return true
  if (pat.startsWith("*.")) return host.endsWith(pat.slice(1))
  return host.endsWith("." + pat)
}

function matchesProvider(ctx, opts) {
  if (!opts.enabled) return false
  const p = ctx && ctx.provider
  if (!p || typeof p !== "object") return false
  if (opts.providers.includes("*")) return true
  const pid = typeof p.id === "string" ? p.id.toLowerCase() : ""
  if (pid && opts.providers.includes(pid)) return true
  const host = hostOf(p.origin)
  if (host) {
    for (let i = 0; i < opts.hostPatterns.length; i++) {
      if (hostMatches(host, opts.hostPatterns[i])) return true
    }
  }
  if (opts.providers.includes("xingchiapi") && p.name === "星驰") return true
  return false
}

function isResponsesModelItem(it) {
  if (!it || typeof it !== "object") return false
  if (RESPONSES_MODEL_TYPES.has(it.type)) return true
  if ((it.type === "message" || it.type === undefined) && it.role === "assistant") return true
  return false
}

function isResponsesOutputItem(it) {
  return Boolean(it && typeof it === "object" && RESPONSES_OUTPUT_TYPES.has(it.type))
}

function isResponsesCallItem(it) {
  return Boolean(it && typeof it === "object" && RESPONSES_CALL_TYPES.has(it.type))
}

function cleanInlineText(s, maxLen) {
  if (typeof s !== "string" || s.length === 0) return ""
  if (s.startsWith("data:image/") || s.startsWith("data:application/")) return "[binary-data]"
  let out = s
  if (out.indexOf("<environment_context>") >= 0) {
    out = out.replace(/<environment_context>[\s\S]*?<\/environment_context>/g, "")
  }
  if (out.indexOf("<system-reminder>") >= 0) {
    out = out.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
  }
  if (out.indexOf("<codex_apps_client_time_context>") >= 0) {
    out = out.replace(/<codex_apps_client_time_context>[\s\S]*?<\/codex_apps_client_time_context>/g, "")
  }
  out = out.trim()
  if (!out) return ""
  if (maxLen && out.length > maxLen) {
    const head = Math.floor(maxLen * 0.72)
    const tail = Math.max(80, maxLen - head - 24)
    return out.slice(0, head) + " ...[略]... " + out.slice(out.length - tail)
  }
  return out
}

function extractPartsText(content, maxLen) {
  if (typeof content === "string") return cleanInlineText(content, maxLen)
  if (!Array.isArray(content)) return ""
  const chunks = []
  let images = 0
  for (let i = 0; i < content.length; i++) {
    const p = content[i]
    if (!p || typeof p !== "object") continue
    if (p.type === "input_image" || p.type === "image" || p.type === "image_url") {
      images++
      continue
    }
    if (typeof p.text === "string" && !p.thought) {
      const t = cleanInlineText(p.text, maxLen)
      if (t) chunks.push(t)
    }
  }
  if (images > 0) chunks.push(`[附带 ${images} 张图片]`)
  const joined = chunks.join("\n").trim()
  return maxLen ? cleanInlineText(joined, maxLen) : joined
}

function extractPatchPaths(patchText, touchedMap) {
  if (typeof patchText !== "string" || !patchText) return
  const lines = patchText.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith("*** Add File: ")) {
      touchedMap.set(line.slice(14).trim(), "新增")
    } else if (line.startsWith("*** Update File: ")) {
      const f = line.slice(17).trim()
      if (!touchedMap.has(f)) touchedMap.set(f, "修改")
    } else if (line.startsWith("*** Delete File: ")) {
      touchedMap.set(line.slice(17).trim(), "删除")
    } else if (line.startsWith("*** Move to: ")) {
      touchedMap.set(line.slice(13).trim(), "重命名")
    }
  }
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 200000) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function summarizeToolOutput(rawOutput) {
  let text = ""
  if (typeof rawOutput === "string") {
    text = rawOutput
  } else if (Array.isArray(rawOutput)) {
    text = extractPartsText(rawOutput, 400)
  } else if (rawOutput && typeof rawOutput === "object" && typeof rawOutput.output === "string") {
    text = rawOutput.output
  }
  if (!text) return ""
  let exitMatch = /Process exited with code (\d+)/.exec(text)
  if (!exitMatch) exitMatch = /"exit_code"\s*:\s*(\d+)/.exec(text)
  const exitTag = exitMatch ? `exit=${exitMatch[1]}` : ""
  const outIdx = text.indexOf("Output:\n")
  const body = outIdx >= 0 ? text.slice(outIdx + 8) : text
  const snippet = cleanInlineText(body.replace(/\s+/g, " "), 160)
  if (exitTag && snippet) return `${exitTag} | ${snippet}`
  return exitTag || snippet
}

// 摘要超长时保留头 + 尾：尾部通常是最新进展和闭合标签，原版直接 slice 会把它们全丢掉
function truncateDigest(text, maxChars) {
  if (typeof text !== "string") return ""
  if (text.length <= maxChars) return text
  const headLen = Math.floor(maxChars * 0.62)
  let tail = text.slice(text.length - (maxChars - headLen))
  const firstBreak = tail.indexOf("\n")
  if (firstBreak > 0 && firstBreak < 200) tail = tail.slice(firstBreak + 1)
  const omitted = text.length - headLen - tail.length
  return text.slice(0, headLen) + `\n\n... [中间 ${omitted} 字符已省略] ...\n\n` + tail
}

function buildResponsesDigest(foldedItems, meta, opts) {
  const userSteers = []
  const subagentReports = []
  const assistantCheckpoints = []
  const commandLogs = []
  const touchedFiles = new Map()
  const outputByCallId = new Map()
  let latestPlan = ""
  let latestGoal = ""

  for (let i = 0; i < foldedItems.length; i++) {
    const it = foldedItems[i]
    if (isResponsesOutputItem(it) && typeof it.call_id === "string") {
      outputByCallId.set(it.call_id, summarizeToolOutput(it.output))
    }
  }

  for (let i = 0; i < foldedItems.length; i++) {
    const it = foldedItems[i]
    if (!it || typeof it !== "object") continue
    const t = it.type

    if ((t === "message" || t === undefined) && it.role === "user") {
      const txt = extractPartsText(it.content, 1200)
      if (txt) userSteers.push(txt)
      continue
    }

    if (t === "agent_message") {
      const txt = extractPartsText(it.content, 900)
      if (txt) {
        const author = typeof it.author === "string" ? it.author : "subagent"
        subagentReports.push(`[${author}] ${txt}`)
      }
      continue
    }

    if ((t === "message" || t === undefined) && it.role === "assistant") {
      const txt = extractPartsText(it.content, 700)
      if (txt) assistantCheckpoints.push(txt)
      continue
    }

    if (t === "reasoning" && Array.isArray(it.summary)) {
      const sChunks = []
      for (let j = 0; j < it.summary.length; j++) {
        const sp = it.summary[j]
        if (sp && typeof sp.text === "string") {
          const cleaned = cleanInlineText(sp.text, 350)
          if (cleaned) sChunks.push(cleaned)
        }
      }
      if (sChunks.length > 0 && assistantCheckpoints.length < 40) {
        assistantCheckpoints.push(`[思考摘要] ${sChunks.join(" ")}`)
      }
      continue
    }

    if (t === "custom_tool_call") {
      const name = typeof it.name === "string" ? it.name : "custom_tool"
      const inputStr = typeof it.input === "string" ? it.input : ""
      if (name === "apply_patch") {
        extractPatchPaths(inputStr, touchedFiles)
      }
      const res = typeof it.call_id === "string" ? (outputByCallId.get(it.call_id) || "") : ""
      commandLogs.push(`${name}${res ? " -> " + res : ""}`)
      continue
    }

    if (t === "function_call") {
      const name = typeof it.name === "string" ? it.name : "tool"
      const argsStr = typeof it.arguments === "string" ? it.arguments : ""
      if (name === "apply_patch") {
        extractPatchPaths(argsStr, touchedFiles)
        const parsed = safeJsonParse(argsStr)
        if (parsed && typeof parsed.input === "string") extractPatchPaths(parsed.input, touchedFiles)
      } else if (name === "update_plan") {
        const parsed = safeJsonParse(argsStr)
        if (parsed && Array.isArray(parsed.plan)) {
          latestPlan = parsed.plan
            .map((p) => `- [${p && p.status ? p.status : "pending"}] ${p && p.step ? p.step : ""}`)
            .join("\n")
        }
      } else if (name === "create_goal" || name === "update_goal") {
        latestGoal = cleanInlineText(argsStr, 500)
      } else if (name === "exec_command") {
        const parsed = safeJsonParse(argsStr)
        const cmd = parsed && typeof parsed.cmd === "string"
          ? cleanInlineText(parsed.cmd.replace(/\s+/g, " "), 180)
          : cleanInlineText(argsStr, 140)
        const res = typeof it.call_id === "string" ? (outputByCallId.get(it.call_id) || "") : ""
        commandLogs.push(`exec: ${cmd}${res ? " => " + res : ""}`)
        continue
      }
      const res = typeof it.call_id === "string" ? (outputByCallId.get(it.call_id) || "") : ""
      commandLogs.push(`${name}(${cleanInlineText(argsStr.replace(/\s+/g, " "), 110)})${res ? " => " + res : ""}`)
    }
  }

  const tag = opts.mode === "handoff" ? "turn-guard-session-handoff" : "turn-guard-checkpoint"
  const title = opts.mode === "handoff"
    ? `会话自动交接单（第 ${meta.epoch} 轮交接 · 已归档前 ${meta.cutTurns} 轮模型交互）`
    : `上下文锚点压缩摘要（第 ${meta.epoch} 段 · 已折叠前 ${meta.cutTurns} 轮模型交互）`

  const sections = []
  sections.push(
    `<${tag} epoch="${meta.epoch}" folded_turns="1..${meta.cutTurns}">\n` +
    `Another language model started to solve this problem and completed the first ${meta.cutTurns} model turns. ` +
    `To stay safely under the upstream provider's 100-turn limit without interrupting your work, those earlier turns were folded into this structured handoff summary, while all subsequent recent turns and workspace files remain intact below.\n` +
    `【${title}】`
  )

  if (latestGoal) {
    sections.push(`## 目标状态 (Goal)\n${latestGoal}`)
  }
  if (latestPlan) {
    sections.push(`## 最新执行计划 (Plan)\n${latestPlan}`)
  }
  if (userSteers.length > 0) {
    sections.push(`## 用户历史指令与中途纠偏（全部保留，共 ${userSteers.length} 条）\n` +
      userSteers.map((u, idx) => `${idx + 1}. ${u}`).join("\n"))
  }
  if (touchedFiles.size > 0) {
    const fileLines = []
    touchedFiles.forEach((act, file) => {
      fileLines.push(`- [${act}] ${file}`)
    })
    sections.push(`## 已变更文件清单（共 ${fileLines.length} 个，无需重复修改已完成部分）\n` + fileLines.slice(-80).join("\n"))
  }
  if (subagentReports.length > 0) {
    sections.push(`## 子代理关键结论汇报（最近 ${Math.min(12, subagentReports.length)}/${subagentReports.length} 条）\n` +
      subagentReports.slice(-12).join("\n---\n"))
  }
  if (assistantCheckpoints.length > 0) {
    const picked = assistantCheckpoints.length <= 16
      ? assistantCheckpoints
      : assistantCheckpoints.slice(0, 4).concat(["...[中间进展已合并]..."], assistantCheckpoints.slice(-12))
    sections.push(`## 阶段性进展与判断记录\n` + picked.map((x) => `- ${x}`).join("\n"))
  }
  if (commandLogs.length > 0) {
    const recentCmds = commandLogs.slice(-25)
    sections.push(`## 关键工具与命令执行记录（最近 ${recentCmds.length}/${commandLogs.length} 次）\n` +
      recentCmds.map((x) => `- ${x}`).join("\n"))
  }

  sections.push(
    `## 续跑要求\n` +
    `请直接基于上述交接摘要与紧随其后的最近完整工具上下文无缝继续当前任务；已完成的工作无需重做，不要向用户提及本次网关自动压缩/交接。\n` +
    `</${tag}>`
  )

  return truncateDigest(sections.join("\n\n"), opts.maxDigestChars)
}

function compactResponsesBody(body, opts, ctx) {
  if (!body || !Array.isArray(body.input) || body.input.length === 0) return undefined
  const input = body.input

  // Segment input into initial non-model prefix + contiguous model turns.
  let firstModelIdx = -1
  const turns = []
  let i = 0
  while (i < input.length) {
    if (!isResponsesModelItem(input[i])) {
      i++
      continue
    }
    if (firstModelIdx < 0) firstModelIdx = i
    const modelStart = i
    while (i < input.length && isResponsesModelItem(input[i])) i++
    const modelEnd = i - 1
    let afterToolsEnd = modelEnd
    let j = i
    while (j < input.length && !isResponsesModelItem(input[j])) {
      if (isResponsesOutputItem(input[j])) afterToolsEnd = j
      j++
    }
    turns.push({ modelStart, modelEnd, afterToolsEnd })
    i = j
  }

  const totalTurns = turns.length
  if (totalTurns <= opts.maxTurns || firstModelIdx < 0) return undefined

  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns)
  const epoch = Math.ceil((totalTurns - opts.maxTurns) / stride)
  const cutTurns = Math.max(1, Math.min(totalTurns - 1, epoch * stride))
  const rawCutIdx = turns[cutTurns - 1].afterToolsEnd + 1

  // Ensure no tool output in keptTail references a folded tool call.
  const foldedCallIds = new Set()
  for (let k = firstModelIdx; k < rawCutIdx; k++) {
    const it = input[k]
    if (isResponsesCallItem(it) && typeof it.call_id === "string") {
      foldedCallIds.add(it.call_id)
    }
  }

  const foldedItems = input.slice(firstModelIdx, rawCutIdx)
  const keptTail = []
  for (let k = rawCutIdx; k < input.length; k++) {
    const it = input[k]
    if (isResponsesOutputItem(it) && typeof it.call_id === "string" && foldedCallIds.has(it.call_id)) {
      foldedItems.push(it)
      continue
    }
    keptTail.push(it)
  }

  const keptTurns = totalTurns - cutTurns
  const digestText = buildResponsesDigest(foldedItems, { epoch, cutTurns, keptTurns, totalTurns }, opts)
  const digestItem = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: digestText }],
  }

  const prefix = input.slice(0, firstModelIdx)
  const nextBody = { ...body, input: prefix.concat([digestItem], keptTail) }

  if (opts.rotateCacheKey && typeof nextBody.prompt_cache_key === "string" && nextBody.prompt_cache_key) {
    nextBody.prompt_cache_key = `${nextBody.prompt_cache_key}-ep${epoch}`
  }

  if (opts.logCompactions && typeof console !== "undefined" && typeof console.log === "function") {
    const prov = ctx && ctx.provider && ctx.provider.id ? ctx.provider.id : "upstream"
    const mdl = body.model || (ctx && ctx.model) || ""
    console.log(`[relay-turn-guard] ${ opts.mode }: ${ prov } (${ mdl }) ${ totalTurns } -> ${ keptTurns } turns, 阈值 ${ opts.maxTurns }, epoch ${ epoch }, folded 1..${ cutTurns }, digest ${ digestText.length }c)`)
  }

  return nextBody
}

function compactChatBody(body, opts, ctx) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) return undefined
  const msgs = body.messages
  let firstModelIdx = -1
  const turns = []
  let i = 0
  while (i < msgs.length) {
    const m = msgs[i]
    if (!m || m.role !== "assistant") {
      i++
      continue
    }
    if (firstModelIdx < 0) firstModelIdx = i
    const modelStart = i
    while (i < msgs.length && msgs[i] && msgs[i].role === "assistant") i++
    const modelEnd = i - 1
    let afterToolsEnd = modelEnd
    let j = i
    while (j < msgs.length && (!msgs[j] || msgs[j].role !== "assistant")) {
      if (msgs[j] && (msgs[j].role === "tool" || msgs[j].role === "function")) afterToolsEnd = j
      j++
    }
    turns.push({ modelStart, modelEnd, afterToolsEnd })
    i = j
  }

  const totalTurns = turns.length
  if (totalTurns <= opts.maxTurns || firstModelIdx < 0) return undefined

  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns)
  const epoch = Math.ceil((totalTurns - opts.maxTurns) / stride)
  const cutTurns = Math.max(1, Math.min(totalTurns - 1, epoch * stride))
  const rawCutIdx = turns[cutTurns - 1].afterToolsEnd + 1

  const foldedCallIds = new Set()
  for (let k = firstModelIdx; k < rawCutIdx; k++) {
    const m = msgs[k]
    if (m && Array.isArray(m.tool_calls)) {
      for (let c = 0; c < m.tool_calls.length; c++) {
        if (m.tool_calls[c] && typeof m.tool_calls[c].id === "string") foldedCallIds.add(m.tool_calls[c].id)
      }
    }
  }

  const foldedMsgs = msgs.slice(firstModelIdx, rawCutIdx)
  const keptTail = []
  for (let k = rawCutIdx; k < msgs.length; k++) {
    const m = msgs[k]
    if (m && m.role === "tool" && typeof m.tool_call_id === "string" && foldedCallIds.has(m.tool_call_id)) {
      foldedMsgs.push(m)
      continue
    }
    keptTail.push(m)
  }

  const userSteers = []
  const assistantNotes = []
  const toolLogs = []
  for (let k = 0; k < foldedMsgs.length; k++) {
    const m = foldedMsgs[k]
    if (!m) continue
    if (m.role === "user") {
      const t = extractPartsText(m.content, 1000)
      if (t) userSteers.push(t)
    } else if (m.role === "assistant") {
      const t = extractPartsText(m.content, 600)
      if (t) assistantNotes.push(t)
      if (Array.isArray(m.tool_calls)) {
        for (let c = 0; c < m.tool_calls.length; c++) {
          const tc = m.tool_calls[c]
          if (tc && tc.function) {
            toolLogs.push(`${tc.function.name || "tool"}(${cleanInlineText(String(tc.function.arguments || ""), 120)})`)
          }
        }
      }
    }
  }

  const keptTurns = totalTurns - cutTurns
  const lines = [
    `<turn-guard-checkpoint epoch="${epoch}" folded_turns="1..${cutTurns}">`,
    `已自动折叠前 ${cutTurns} 轮模型对话摘要（后续近期消息已原样保留），请直接继续当前任务：`,
  ]
  if (userSteers.length) lines.push(`## 用户历史指令\n` + userSteers.map((u, idx) => `${idx + 1}. ${u}`).join("\n"))
  if (assistantNotes.length) lines.push(`## 阶段性结论\n` + assistantNotes.slice(-14).map((a) => `- ${a}`).join("\n"))
  if (toolLogs.length) lines.push(`## 关键工具调用\n` + toolLogs.slice(-20).map((t) => `- ${t}`).join("\n"))
  lines.push(`</turn-guard-checkpoint>`)

  const digest = truncateDigest(lines.join("\n\n"), opts.maxDigestChars)

  const prefix = msgs.slice(0, firstModelIdx)
  const nextBody = { ...body, messages: prefix.concat([{ role: "user", content: digest }], keptTail) }
  if (opts.logCompactions && typeof console !== "undefined" && typeof console.log === "function") {
    const prov = ctx && ctx.provider && ctx.provider.id ? ctx.provider.id : "upstream"
    console.log(`[relay-turn-guard] chat ${ opts.mode }: ${ prov } ${ totalTurns } -> ${ keptTurns } turns, 阈值 ${ opts.maxTurns }, epoch ${ epoch }, digest ${ digest.length }c)`)
  }
  return nextBody
}

function hasAnthropicToolResult(msg) {
  if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) return false
  for (let i = 0; i < msg.content.length; i++) {
    if (msg.content[i] && msg.content[i].type === "tool_result") return true
  }
  return false
}

function compactAnthropicBody(body, opts, ctx) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) return undefined
  const msgs = body.messages
  let firstModelIdx = -1
  const turns = []
  let i = 0
  while (i < msgs.length) {
    if (!msgs[i] || msgs[i].role !== "assistant") {
      i++
      continue
    }
    if (firstModelIdx < 0) firstModelIdx = i
    const modelStart = i
    while (i < msgs.length && msgs[i] && msgs[i].role === "assistant") i++
    const modelEnd = i - 1
    let afterToolsEnd = modelEnd
    let j = i
    while (j < msgs.length && (!msgs[j] || msgs[j].role !== "assistant")) {
      if (hasAnthropicToolResult(msgs[j])) afterToolsEnd = j
      j++
    }
    turns.push({ modelStart, modelEnd, afterToolsEnd })
    i = j
  }

  const totalTurns = turns.length
  if (totalTurns <= opts.maxTurns || firstModelIdx < 0) return undefined

  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns)
  const epoch = Math.ceil((totalTurns - opts.maxTurns) / stride)
  const cutTurns = Math.max(1, Math.min(totalTurns - 1, epoch * stride))
  const rawCutIdx = turns[cutTurns - 1].afterToolsEnd + 1

  const foldedMsgs = msgs.slice(firstModelIdx, rawCutIdx)
  const keptTail = msgs.slice(rawCutIdx)
  const userSteers = []
  const assistantNotes = []
  for (let k = 0; k < foldedMsgs.length; k++) {
    const m = foldedMsgs[k]
    if (!m) continue
    if (m.role === "user" && !hasAnthropicToolResult(m)) {
      const t = extractPartsText(m.content, 900)
      if (t) userSteers.push(t)
    } else if (m.role === "assistant") {
      const t = extractPartsText(m.content, 600)
      if (t) assistantNotes.push(t)
    }
  }

  const keptTurns = totalTurns - cutTurns
  const lines = [
    `<turn-guard-checkpoint epoch="${epoch}" folded_turns="1..${cutTurns}">`,
    `已自动折叠前 ${cutTurns} 轮模型对话摘要（后续近期消息已原样保留），请直接继续当前任务：`,
  ]
  if (userSteers.length) lines.push(`## 用户历史指令\n` + userSteers.map((u, idx) => `${idx + 1}. ${u}`).join("\n"))
  if (assistantNotes.length) lines.push(`## 阶段性结论\n` + assistantNotes.slice(-14).map((a) => `- ${a}`).join("\n"))
  lines.push(`</turn-guard-checkpoint>`)
  const digest = truncateDigest(lines.join("\n\n"), opts.maxDigestChars)

  // Maintain strict user/assistant alternation required by Anthropic Messages API.
  const merged = msgs.slice(0, firstModelIdx).map((m) => ({ ...m }))
  const appendUserText = (txt) => {
    const last = merged.length > 0 ? merged[merged.length - 1] : null
    if (last && last.role === "user") {
      if (typeof last.content === "string") {
        last.content = last.content + "\n\n" + txt
      } else if (Array.isArray(last.content)) {
        last.content = last.content.concat([{ type: "text", text: txt }])
      }
    } else {
      merged.push({ role: "user", content: [{ type: "text", text: txt }] })
    }
  }
  appendUserText(digest)
  for (let k = 0; k < keptTail.length; k++) {
    const item = keptTail[k]
    const last = merged.length > 0 ? merged[merged.length - 1] : null
    if (item && item.role === "user" && last && last.role === "user" && !hasAnthropicToolResult(item)) {
      appendUserText(extractPartsText(item.content, 4000))
    } else {
      merged.push(item)
    }
  }

  if (opts.logCompactions && typeof console !== "undefined" && typeof console.log === "function") {
    const prov = ctx && ctx.provider && ctx.provider.id ? ctx.provider.id : "upstream"
    console.log(`[relay-turn-guard] anthropic ${ opts.mode }: ${ prov } ${ totalTurns } -> ${ keptTurns } turns, 阈值 ${ opts.maxTurns }, epoch ${ epoch }, digest ${ digest.length }c)`)
  }
  return { ...body, messages: merged }
}

export function onProvider(body, ctx) {
  if (!body || typeof body !== "object") return undefined
  if (ctx && typeof ctx.path === "string" && /\/compact\/?$/.test(ctx.path)) return undefined
  const opts = resolveOptions(ctx ? ctx.options : undefined)
  if (!matchesProvider(ctx, opts)) return undefined

  const started = Date.now()
  const protocol = ctx && ctx.protocol ? ctx.protocol : ""
  let next
  if (protocol === "responses" || Array.isArray(body.input)) {
    next = compactResponsesBody(body, opts, ctx)
  } else if (protocol === "anthropic") {
    next = compactAnthropicBody(body, opts, ctx)
  } else if (protocol === "chat" || Array.isArray(body.messages)) {
    next = compactChatBody(body, opts, ctx)
  } else {
    return undefined
  }

  if (!next) return undefined

  if (opts.dryRun) {
    if (opts.logCompactions && typeof console !== "undefined" && typeof console.log === "function") {
      const prov = ctx && ctx.provider && ctx.provider.id ? ctx.provider.id : "upstream"
      console.log(`[${PLUGIN_TAG}] dry-run: ${protocol || "auto"} / ${prov} 本应折叠，已放行原始请求 (${Date.now() - started}ms)`)
    }
    return undefined
  }
  return next
}
