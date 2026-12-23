const DEFAULTS = {
  enabled: true,
  mode: "checkpoint",
  limitTurns: 100,
  marginTurns: 15,
  maxTurns: 85,
  keepRecentTurns: 30,
  handoffKeepTurns: 12,
  providers: ["xingchiapi"],
  hostPatterns: ["xingchiapi.com"],
  rotateCacheKey: true,
  maxDigestChars: 24000,
  logCompactions: true,
  logSeen: true,
  eventsFile: "",
  dryRun: false,
}

let knownProviders = []
let loadedOptions = {}

function parseList(str, fallback) {
  const arr = String(str || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  return arr.length ? arr : fallback
}

function syncModeUI() {
  const enabled = document.getElementById("enabled-toggle").checked
  const pill = document.getElementById("status-pill")
  pill.textContent = enabled ? "已启用" : "已暂停"
  pill.className = enabled ? "pill pill-on" : "pill pill-off"

  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  document.querySelectorAll(".mode-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.mode === mode)
  })
  document.getElementById("keep-checkpoint-wrap").hidden = mode !== "checkpoint"
  document.getElementById("keep-handoff-wrap").hidden = mode !== "handoff"

  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const stride = Math.max(5, maxTurns - keepTurns)
  document.getElementById("stride-hint").textContent =
    `步长预览：每超过 ${maxTurns} 轮时，自动将前 ${stride} 轮折叠为摘要，原样保留最近 ${keepTurns}+ 轮完整上下文（该前缀在后续 ${stride} 轮内保持固定以命中缓存）。`
}

function renderProviderChips() {
  const box = document.getElementById("provider-chips")
  box.innerHTML = ""
  if (!knownProviders.length) return
  const active = new Set(parseList(document.getElementById("providers-input").value, []).map((x) => x.toLowerCase()))
  knownProviders.forEach((p) => {
    if (!p || !p.id) return
    const btn = document.createElement("button")
    btn.type = "button"
    const isSel = active.has("*") || active.has(p.id.toLowerCase())
    btn.className = isSel ? "chip selected" : "chip"
    btn.textContent = p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id
    btn.addEventListener("click", () => {
      const cur = new Set(parseList(document.getElementById("providers-input").value, []))
      cur.delete("*")
      if (cur.has(p.id)) cur.delete(p.id)
      else cur.add(p.id)
      document.getElementById("providers-input").value = Array.from(cur).join(", ")
      renderProviderChips()
    })
    box.appendChild(btn)
  })
}

function fillForm(raw) {
  const o = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) }
  loadedOptions = { ...o }
  const mode = o.mode === "handoff" ? "handoff" : "checkpoint"
  document.getElementById("enabled-toggle").checked = o.enabled !== false && o.mode !== "paused"
  const radio = document.querySelector(`input[name="mode"][value="${mode}"]`)
  if (radio) radio.checked = true
  document.getElementById("max-turns").value = o.maxTurns
  document.getElementById("keep-recent").value = o.keepRecentTurns
  document.getElementById("handoff-keep").value = o.handoffKeepTurns
  document.getElementById("rotate-cache-key").checked = o.rotateCacheKey !== false
  document.getElementById("log-compactions").checked = o.logCompactions !== false
  document.getElementById("providers-input").value = (Array.isArray(o.providers) ? o.providers : DEFAULTS.providers).join(", ")
  document.getElementById("hosts-input").value = (Array.isArray(o.hostPatterns) ? o.hostPatterns : DEFAULTS.hostPatterns).join(", ")
  syncModeUI()
  renderProviderChips()
}

function collectForm() {
  const enabled = document.getElementById("enabled-toggle").checked
  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepRecentTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const handoffKeepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("handoff-keep").value, 10) || 12))
  return {
    ...loadedOptions,
    enabled,
    mode,
    maxTurns,
    keepRecentTurns,
    handoffKeepTurns,
    providers: parseList(document.getElementById("providers-input").value, DEFAULTS.providers),
    hostPatterns: parseList(document.getElementById("hosts-input").value, DEFAULTS.hostPatterns),
    rotateCacheKey: document.getElementById("rotate-cache-key").checked,
    logCompactions: document.getElementById("log-compactions").checked,
  }
}
function fmtTime(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso || "-"
  const p = (n) => String(n).padStart(2, "0")
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function renderRecords(rows) {
  const box = document.getElementById("records-body")
  if (!box) return
  if (!Array.isArray(rows) || !rows.length) {
    box.className = "records-empty"
    box.textContent = "还没有记录。跑一次星驰的长会话后点「刷新记录」。"
    return
  }
  box.className = ""
  const list = rows.slice(-50).reverse()
  const table = document.createElement("table")
  table.className = "records-table"
  table.innerHTML =
    "<thead><tr><th>时间</th><th>供应商</th><th>协议</th><th>轮数</th><th>阈值</th><th>来源</th></tr></thead>"
  const tbody = document.createElement("tbody")
  list.forEach((r) => {
    const tr = document.createElement("tr")
    const turns = Number(r.turns) || 0
    const near = r.threshold && turns >= r.threshold
    const cells = [
      fmtTime(r.t),
      r.provider || "-",
      r.protocol || "-",
      String(turns),
      String(r.threshold || "-"),
      r.kind === "fold" ? "已折叠" : r.kind === "dry-run" ? "达阈值（试运行未改）" : "观测",
    ]
    cells.forEach((text, i) => {
      const td = document.createElement("td")
      td.textContent = text
      if (i === 3 && near) td.className = "records-hot"
      tr.appendChild(td)
    })
    tbody.appendChild(tr)
  })
  table.appendChild(tbody)
  box.innerHTML = ""
  box.appendChild(table)
}

function loadRecords() {
  return new Promise((resolve) => {
    const old = document.getElementById("records-script")
    if (old) old.remove()
    const s = document.createElement("script")
    s.id = "records-script"
    s.src = `events.js?t=${Date.now()}`
    s.onload = () => {
      renderRecords(window.__RELAY_TURN_GUARD_EVENTS__)
      resolve()
    }
    s.onerror = () => {
      const box = document.getElementById("records-body")
      if (box) {
        box.className = "records-empty"
        box.textContent =
          "读不到 events.js 快照（文件不存在或未被页面服务放行）。检查插件目录下的 page/events.js，并确认它已列入 package.json 的 files。"
      }
      resolve()
    }
    document.body.appendChild(s)
  })
}

function showToast(msg) {  const el = document.getElementById("save-toast")
  el.textContent = msg
  setTimeout(() => {
    if (el.textContent === msg) el.textContent = ""
  }, 2400)
}

async function init() {
  if (typeof magpie !== "undefined") {
    await magpie.ready
    try {
      const list = await magpie.read("providers:list")
      if (Array.isArray(list)) knownProviders = list
    } catch {}
    try {
      const saved = await magpie.options.get()
      fillForm(saved)
    } catch {
      fillForm(DEFAULTS)
    }
  } else {
    fillForm(DEFAULTS)
  }

  document.getElementById("enabled-toggle").addEventListener("change", syncModeUI)
  document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", syncModeUI))
  document.getElementById("max-turns").addEventListener("input", syncModeUI)
  document.getElementById("keep-recent").addEventListener("input", syncModeUI)
  document.getElementById("providers-input").addEventListener("input", renderProviderChips)

  document.getElementById("save-btn").addEventListener("click", async () => {
    const next = collectForm()
    fillForm(next)
    if (typeof magpie !== "undefined" && magpie.options) {
      await magpie.options.set(next)
      showToast("已保存，下一个请求起立即生效")
    }
  })

  document.getElementById("reset-btn").addEventListener("click", async () => {
    fillForm(DEFAULTS)
    if (typeof magpie !== "undefined" && magpie.options) {
      await magpie.options.set(DEFAULTS)
      showToast("已恢复默认设置")
    }
  })

  document.getElementById("records-refresh").addEventListener("click", loadRecords)
  loadRecords()
}

init()
