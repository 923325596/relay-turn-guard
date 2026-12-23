# 百轮守护 · 中继版（relay-turn-guard）

Magpie 网关中间件：在上游中转站的「单会话模型回复轮数上限」撞线之前，自动把历史折叠成结构化摘要，或交接出一个新会话，让 Codex / Claude Code / OpenCode 的长任务不中断。兼容 OpenAI Responses、Chat Completions 与 Anthropic Messages。

本仓库 fork 自 [`q80480305/xingchi-turn-guard`](https://github.com/q80480305/xingchi-turn-guard)（MIT），在其基础上做了若干收敛和加固。

## 和上游的差异

| 改动 | 说明 |
|---|---|
| **阈值可推导** | 新增 `limitTurns`（上游上限，默认 100）和 `marginTurns`（安全余量，默认 15）。不显式给 `maxTurns` 时自动算成 `limit - margin`，不用手算 85 这个数 |
| **摘要截断保留头尾** | 上游超长时 `slice(0, N)` 直接砍掉尾部——而最新进展、最后一条工具结果、闭合标签都在尾部。现在改为保留头 62% + 尾 38%，中间标注省略字符数 |
| **域名匹配加固** | 上游用 `origin.indexOf(pattern)`，`notxingchiapi.com` 也会误命中。现在按 host 解析，支持精确、子域与 `*.example.com` 通配 |
| **`dryRun` 试运行** | 打开后只打日志「本应折叠」，不改请求，可以先在真实流量上验证计数是否准确 |
| **日志增强** | 每次折叠打印阈值、epoch、折叠区间、摘要字符数；dry-run 单独一条 |
| **默认摘要预算提高** | `maxDigestChars` 18000 → 24000，更适合工具密集型任务 |
| **单元测试** | `test/guard.test.mjs`，10 条用例覆盖三种协议、工具配对、角色交替、域名匹配、dryRun、阈值推导 |

其余机制（固定步长锚点、保留最近 N 轮完整工具上下文、`prompt_cache_key` 轮换、三种协议适配）沿用上游设计。

## 安装

```bash
# 从本地目录（开发时）
magpie plugin add ./relay-turn-guard

# 或推到自己仓库后
magpie plugin add github:923325596/relay-turn-guard
```

装完在 Magpie 左侧栏出现「百轮守护 · 中继版」，或者在 `设置 → 插件` 里启用。

## 配置

| 选项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `mode` | `checkpoint` | `checkpoint`（折叠续跑）/ `handoff`（交接换会话）/ `paused` |
| `limitTurns` | `100` | 上游单会话轮数上限 |
| `marginTurns` | `15` | 安全余量；`maxTurns` 未指定时取 `limitTurns - marginTurns` |
| `maxTurns` | `85` | 显式触发阈值（20–98），优先级高于推导值 |
| `keepRecentTurns` | `30` | checkpoint 模式保留的最近完整轮数 |
| `handoffKeepTurns` | `12` | handoff 模式保留的最近轮数 |
| `providers` | `["xingchiapi"]` | 供应商 ID，`*` 表示全部 |
| `hostPatterns` | `["xingchiapi.com"]` | 域名匹配，支持子域和 `*.` 通配 |
| `rotateCacheKey` | `true` | 折叠时给 `prompt_cache_key` 加 epoch 后缀 |
| `maxDigestChars` | `24000` | 摘要字符上限（2000–80000） |
| `logCompactions` | `true` | 打印折叠日志 |
| `logSeen` | `true` | 钩子把命中的请求写进 `events.jsonl`（不写则只在页面留空） |
| `eventsFile` | `""` | 记录文件路径，空表示 `~/.config/magpie/relay-turn-guard/events.jsonl` |
| `dryRun` | `false` | 只记录不修改 |

示例（只保星驰，阈值 80）：

```bash
magpie plugin options relay-turn-guard '{"enabled":true,"mode":"checkpoint","limitTurns":100,"marginTurns":20,"maxTurns":80,"keepRecentTurns":30,"providers":["xingchiapi"],"hostPatterns":["xingchiapi.com"],"maxDigestChars":24000,"logCompactions":true,"dryRun":false}'
```

多个站都要保护时，把域名加进 `hostPatterns`：

```json
"hostPatterns": ["xingchiapi.com", "a.example.com", "*.b.example"]
```

## 两种模式

**checkpoint（推荐）**：超过阈值时，把前 N 轮折叠成结构化摘要（用户中途指令、最新 plan/goal、已改文件、子代理结论、最近命令），原样保留最近 30 轮完整工具上下文与 `call_id` 配对。会话不换，缓存前缀在步长内固定，可持续命中 prompt cache。

**handoff**：生成精简交接单，轮换会话缓存键，只带最近 12 轮活跃工具链，等效无感开新会话。适合上游按「会话」而非「请求体」计数的站。

## 记录与页面

中间件跑在 moejs 里（没有文件系统），钩子跑在 Bun 里（能写盘），所以记录分成两层：

- **钩子（`relay-turn-guard.hooks.mjs`）**：每个请求经过网关时算一次轮数，命中「供应商匹配」或「轮数 ≥ `maxTurns-25`」就追加一行到 `~/.config/magpie/relay-turn-guard/events.jsonl`，同时把最近 200 条重写成 `page/events.js` 快照。只观察，永远不改请求；写盘失败静默忽略。
- **页面**：Tab 里的「最近记录」直接读快照，表头为时间 / 供应商 / 协议 / 轮数 / 阈值 / 来源。来源三态：`观测`（未达阈值）、`达阈值（试运行未改）`（`dryRun: true`）、`已折叠`（轮数已达 `maxTurns` 且非试运行）。

`events.jsonl` 不参与 Magpie 的 5MB 日志轮转，`app.log` 被覆盖后记录仍在。

## 已知边界

- 摘要是**机械抽取**：不调模型、不花 token、耗时 1–2 ms；它不会"理解"内容，只做抽取和截断
- 单条超大工具输出无法靠折叠解决，建议在工具侧先做 `head` / `tail` 截断
- 页面里的「观测」行与中间件的折叠判定是两套代码（钩子近似计轮），轮数可能差 1–2 轮；以 `app.log` 里的 `checkpoint:` 行为准
- 计数口径取决于上游：本插件按「请求体里连续的模型回复块」计数，这是星驰的口径；若某站按 HTTP 请求次数计，请改用按请求计数的方案

## 开发

```bash
node --test                              # 10 条用例
node --check relay-turn-guard.middleware.js
```

发布到自己的仓库：

```bash
git remote rename origin upstream
git remote add origin https://github.com/923325596/relay-turn-guard.git
git push -u origin main
```

## License

MIT，继承上游。上游作者：q80480305。`manual.html` 为上游离线手册，参数以本 README 与插件页面为准。
