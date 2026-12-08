import test from "node:test"
import assert from "node:assert/strict"
import { onProvider } from "../relay-turn-guard.middleware.js"

function responsesBody(turns) {
  const input = [{ role: "user", content: [{ type: "input_text", text: "请把这个功能实现完" }] }]
  for (let i = 0; i < turns; i++) {
    input.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: `第 ${i + 1} 轮：完成步骤 ${i + 1}` }],
    })
    input.push({
      type: "function_call",
      name: "exec_command",
      call_id: `call_${i}`,
      arguments: JSON.stringify({ cmd: `echo step-${i}` }),
    })
    input.push({
      type: "function_call_output",
      call_id: `call_${i}`,
      output: "Process exited with code 0\nOutput:\nok",
    })
  }
  return { model: "api/gpt-5", prompt_cache_key: "sess-1", input }
}

function anthropicBody(turns) {
  const messages = [{ role: "user", content: [{ type: "text", text: "开始吧" }] }]
  for (let i = 0; i < turns; i++) {
    messages.push({
      role: "assistant",
      content: [
        { type: "text", text: `第 ${i} 轮结论` },
        { type: "tool_use", id: `tu_${i}`, name: "Read", input: { path: "a.js" } },
      ],
    })
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `tu_${i}`, content: "file body" }],
    })
  }
  return { model: "claude-x", messages }
}

const ctx = (overrides = {}) => ({
  protocol: "responses",
  provider: { id: "api", name: "星驰API公益站", origin: "https://api.xingchiapi.com" },
  model: "api/gpt-5",
  options: { maxTurns: 20, keepRecentTurns: 8, maxDigestChars: 24000, logCompactions: false },
  ...overrides,
})

function modelItemCount(items) {
  return items.filter(
    (it) => it && (it.role === "assistant" || ["function_call", "reasoning", "message"].includes(it.type)),
  ).length
}

test("responses: 超过阈值时折叠历史并插入摘要", () => {
  const body = responsesBody(30)
  const before = modelItemCount(body.input)
  const out = onProvider(body, ctx())
  assert.ok(out, "应当返回改写后的请求")
  const after = modelItemCount(out.input)
  assert.ok(after < before, `轮数应下降: ${before} -> ${after}`)
  const digest = out.input.find((it) => it.role === "user" && typeof it.content?.[0]?.text === "string" && it.content[0].text.includes("turn-guard-checkpoint"))
  assert.ok(digest, "摘要块应存在")
  assert.ok(out.prompt_cache_key.startsWith("sess-1-ep"), "缓存键应轮换")
})

test("responses: 折叠后不留下孤立工具输出", () => {
  const body = responsesBody(30)
  const out = onProvider(body, ctx())
  const calls = new Set(out.input.filter((it) => it.type === "function_call").map((it) => it.call_id))
  const orphans = out.input.filter((it) => it.type === "function_call_output" && !calls.has(it.call_id))
  assert.equal(orphans.length, 0, "不应出现引用已折叠调用的 function_call_output")
})

test("未超过阈值时原样放行", () => {
  const body = responsesBody(3)
  assert.equal(onProvider(body, ctx()), undefined)
})

test("anthropic: 折叠后保持 user/assistant 交替", () => {
  const body = anthropicBody(30)
  const out = onProvider(body, ctx({ protocol: "anthropic", options: { maxTurns: 20, keepRecentTurns: 8, logCompactions: false } }))
  assert.ok(out, "应当返回改写后的请求")
  for (let i = 1; i < out.messages.length; i++) {
    assert.notEqual(out.messages[i].role, out.messages[i - 1].role, `第 ${i} 条与上一条角色重复`)
  }
})

test("摘要超长时保留头尾并标记省略", () => {
  const body = responsesBody(40)
  const out = onProvider(body, ctx({ options: { maxTurns: 20, keepRecentTurns: 8, maxDigestChars: 2000, logCompactions: false } }))
  const digest = out.input.find((it) => it.role === "user" && typeof it.content?.[0]?.text === "string" && it.content[0].text.includes("turn-guard-checkpoint"))
  const text = digest.content[0].text
  assert.ok(text.length < 2400, `摘要应被压缩，实际 ${text.length}`)
  assert.ok(text.includes("[中间"), "应带省略标记")
  assert.ok(text.trimEnd().endsWith("</turn-guard-checkpoint>"), "应保留闭合标签")
})

test("域名匹配: 子域命中, 前缀相同但不同域不命中", () => {
  const body = responsesBody(30)
  assert.equal(onProvider(body, ctx({ provider: { id: "api", origin: "https://notxingchiapi.com" } })), undefined)
  assert.ok(onProvider(body, ctx({ provider: { id: "api", origin: "https://api.xingchiapi.com" } })))
  assert.ok(onProvider(body, ctx({ provider: { id: "x", origin: "http://xingchiapi.com:8080" } })))
})

test("通配域名模式", () => {
  const body = responsesBody(30)
  const opts = { maxTurns: 20, keepRecentTurns: 8, hostPatterns: ["*.relay.example"], providers: ["none"], logCompactions: false }
  assert.ok(onProvider(body, ctx({ provider: { id: "z", origin: "https://a.relay.example" }, options: opts })))
  assert.equal(onProvider(body, ctx({ provider: { id: "z", origin: "https://relay.example.evil" }, options: opts })), undefined)
})

test("dryRun 只记录不修改", () => {
  const body = responsesBody(30)
  const original = JSON.stringify(body)
  const out = onProvider(body, ctx({ options: { maxTurns: 20, keepRecentTurns: 8, dryRun: true, logCompactions: false } }))
  assert.equal(out, undefined)
  assert.equal(JSON.stringify(body), original, "请求体不应被修改")
})

test("limitTurns - marginTurns 可推导阈值", () => {
  const body = responsesBody(70) // 70 个模型轮
  // limit 100 / margin 15 => 阈值 85，70 未超，不折叠
  const noFold = onProvider(body, ctx({ options: { limitTurns: 100, marginTurns: 15, keepRecentTurns: 8, logCompactions: false } }))
  assert.equal(noFold, undefined)
  // margin 40 => 阈值 60，应折叠
  const folded = onProvider(body, ctx({ options: { limitTurns: 100, marginTurns: 40, keepRecentTurns: 8, logCompactions: false } }))
  assert.ok(folded, "余量调大后应触发折叠")
})

test("paused 模式不处理", () => {
  const body = responsesBody(30)
  assert.equal(onProvider(body, ctx({ options: { mode: "paused" } })), undefined)
})
