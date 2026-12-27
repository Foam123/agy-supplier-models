import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, watch } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cancelSupplierAgent, getAgentSession, getRunningTaskCount, listAgentSessions, mergeSupplierAgentWorktree, pruneStaleLiveAskFiles, pruneStaleSessionFiles } from './agent.mjs'
import { loadHealthStore, pruneOrphanHealthEntries, resetHealth } from './health.mjs'
import { pruneOrphanUiState } from './history_store.mjs'
import { createSupplierInjector } from './injector.mjs'
import { discoverMcpServers, publicMcpCatalog } from './mcp_bridge.mjs'
import { loadMixConfig, pickMixConfigPatch, pruneOrphanMixSettings, saveHostMixConfig, saveMixConfig, syncExecutorRuleFile } from './mix_settings.mjs'
import { loadCatalog, probeModel, publicCatalog, syncUpstreamReasoningEfforts } from './provider.mjs'
import { parseSshRemoteUri, pushConfigToRemoteHost } from './ssh_sync.mjs'
import { localeExpression, readPreferredLocale } from './i18n.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const CORE_FILES = /^(?:main\.mjs|injector\.mjs|provider\.mjs|mix_settings\.mjs|health\.mjs|history_store\.mjs|web_tools\.mjs|mcp_bridge\.mjs|console_app\.mjs|agent\.mjs|agent_tools\.mjs|teamwork\.mjs|worktree\.mjs|ssh_sync\.mjs|runtime\.js|i18n(?:-[a-z-]+)?\.mjs|package\.json)$/i

export function snapshotCoreFiles(dir = here) {
  const out = {}
  try {
    for (const name of readdirSync(dir).sort()) {
      if (!CORE_FILES.test(name)) continue
      try {
        out[name] = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')
      } catch {}
    }
  } catch {}
  return JSON.stringify(out)
}
const isMain = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
})()

export function parseWorkspaceUri(uriOrPath) {
  const raw = String(uriOrPath || '').trim()
  if (!raw) return ''
  if (/^file:\/\//i.test(raw)) {
    try { return fileURLToPath(raw) } catch { return '' }
  }
  return raw
}

export function renderSidePanel(preferredLocale) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>供应商模型控制台</title><script src="/preload.js"></script><style>
:root{
  color-scheme:light dark;
  --ag-bg:var(--background,#f8fafc);
  --ag-fg:var(--foreground,#0f172a);
  --ag-muted:var(--muted-foreground,#64748b);
  --ag-border:var(--border,color-mix(in srgb,var(--ag-fg) 10%,transparent));
  --ag-surface:color-mix(in srgb,var(--ag-fg) 4%,transparent);
  --ag-surface-hover:color-mix(in srgb,var(--ag-fg) 7.5%,transparent);
  --ag-elevated:var(--card,var(--ag-bg));
  --ag-ok:#16a34a;--ag-ok-fg:#15803d;
  --ag-warn:#d97706;--ag-warn-fg:#b45309;
  --ag-bad:#dc2626;--ag-bad-fg:#dc2626;
  --ag-sel-bg:#ffffff;--ag-sel-fg:#0f172a;
}
@media (prefers-color-scheme: dark){
  :root{
    --ag-bg:var(--background,#111318);
    --ag-fg:var(--foreground,#f1f5f9);
    --ag-muted:var(--muted-foreground,#94a3b8);
    --ag-ok-fg:#4ade80;--ag-warn-fg:#fbbf24;--ag-bad-fg:#f87171;
    --ag-sel-bg:#1e222b;--ag-sel-fg:#f1f5f9;
  }
}
:root[data-theme="light"]{color-scheme:light;--ag-ok-fg:#15803d;--ag-warn-fg:#b45309;--ag-bad-fg:#dc2626;--ag-sel-bg:#ffffff;--ag-sel-fg:#0f172a}
:root[data-theme="dark"]{color-scheme:dark;--ag-ok-fg:#4ade80;--ag-warn-fg:#fbbf24;--ag-bad-fg:#f87171;--ag-sel-bg:#1e222b;--ag-sel-fg:#f1f5f9}
*{box-sizing:border-box;margin:0;padding:0}
body{padding:12px 14px 20px;background:var(--ag-bg);color:var(--ag-fg);font:12.5px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif;-webkit-font-smoothing:antialiased}
.app{max-width:600px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:10px;border-bottom:1px solid var(--ag-border)}
.brand{display:flex;align-items:center;gap:8px;min-width:0}
h1{font-size:14px;line-height:20px;font-weight:600;letter-spacing:-.01em}
.conn{font-size:11px;line-height:18px;padding:0 7px;border-radius:999px;background:var(--ag-surface);color:var(--ag-muted);font-weight:500}
.conn.ok{color:var(--ag-ok-fg);background:color-mix(in srgb,var(--ag-ok) 12%,transparent)}
.conn.bad{color:var(--ag-bad-fg);background:color-mix(in srgb,var(--ag-bad) 12%,transparent)}
.sec{display:flex;flex-direction:column;gap:6px;padding-bottom:12px;border-bottom:1px solid var(--ag-border)}
.sec:last-child{border-bottom:0;padding-bottom:0}
.head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
h2{font-size:11.5px;line-height:16px;font-weight:600;color:var(--ag-muted)}
.muted{color:var(--ag-muted);font-size:11px;line-height:16px}
.kv-list{display:flex;flex-direction:column}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:28px;padding:4px 0}
.row-label{display:flex;align-items:center;gap:7px;color:var(--ag-muted);font-size:12px;flex:none}
.row-val{font-size:12px;color:var(--ag-fg);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;font-variant-numeric:tabular-nums}
code.row-val{font-family:ui-monospace,Consolas,monospace;font-size:11px;word-break:break-all}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:color-mix(in srgb,var(--ag-muted) 60%,transparent);flex:none}
.dot.ok{background:var(--ag-ok)}.dot.bad{background:var(--ag-bad)}.dot.warn{background:var(--ag-warn)}
.err{margin-top:4px;padding:7px 10px;border-radius:8px;background:color-mix(in srgb,var(--ag-bad) 9%,transparent);color:var(--ag-bad-fg);white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:17px}
.btns{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.btn{appearance:none;border:1px solid var(--ag-border);background:var(--ag-surface);color:var(--ag-fg);border-radius:6px;padding:3px 9px;font-size:11px;line-height:16px;cursor:pointer;transition:background-color .15s ease,border-color .15s ease}
.btn:hover{background:var(--ag-surface-hover)}.btn[disabled]{opacity:.55;cursor:default}
.seg{display:flex;gap:2px;padding:2px;border-radius:7px;background:var(--ag-surface);flex:none}
.seg-btn{appearance:none;border:0;background:transparent;color:var(--ag-muted);border-radius:5px;padding:3px 8px;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap;transition:color .15s ease,background-color .15s ease}
.seg-btn:hover{color:var(--ag-fg)}
.seg-btn[disabled]{opacity:.55;cursor:default}
.seg-btn.active{background:var(--ag-elevated);color:var(--ag-fg);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.switch{appearance:none;border:0;background:transparent;color:inherit;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 6px;margin:0 -6px;border-radius:8px;cursor:pointer;text-align:left;transition:background-color .15s ease}
.switch:hover{background:var(--ag-surface)}
.switch[disabled]{opacity:.6;cursor:default}
.sw-title{font-size:12.5px;line-height:17px;font-weight:500;color:var(--ag-fg)}
.pill{position:relative;width:30px;height:17px;border-radius:999px;background:color-mix(in srgb,var(--ag-fg) 20%,transparent);flex:none;transition:background-color .18s ease}
.pill::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform .18s cubic-bezier(.2,.8,.2,1)}
.switch[aria-checked="true"] .pill{background:var(--ag-ok)}.switch[aria-checked="true"] .pill::after{transform:translateX(13px)}
.tools-seg,.seg-wrap{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:4px 0;flex-wrap:wrap;min-width:0}
.sw-copy{flex:1 1 160px;min-width:0}
.ws-wrap{display:flex;flex-direction:column;gap:4px;padding:6px 0 2px;min-width:0}
.ws-row{display:flex;gap:6px;align-items:center;width:100%;min-width:0}
.ws-row > .btn{flex:none;white-space:nowrap}
.ws-input{flex:1 1 0;min-width:0;appearance:none;background:var(--ag-surface);border:1px solid var(--ag-border);color:var(--ag-fg);border-radius:6px;padding:4px 8px;font:11.5px/16px ui-monospace,Consolas,monospace;outline:none}
select.ws-input{background-color:var(--ag-sel-bg);color:var(--ag-sel-fg);padding-right:20px;background-image:linear-gradient(45deg,transparent 50%,var(--ag-muted) 50%),linear-gradient(135deg,var(--ag-muted) 50%,transparent 50%);background-position:calc(100% - 11px) 50%,calc(100% - 6px) 50%;background-size:5px 5px,5px 5px;background-repeat:no-repeat;cursor:pointer}
select.ws-input option,select.ws-input optgroup{background-color:var(--ag-sel-bg);color:var(--ag-sel-fg)}
.ws-input:focus{border-color:color-mix(in srgb,var(--ag-fg) 40%,transparent)}
.muted{overflow-wrap:anywhere;word-break:break-word}
.prov-title{font-size:11px;font-weight:500;color:var(--ag-muted);margin:6px 0 2px}
.model-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0}
.model-name{display:flex;align-items:center;gap:8px;min-width:0;flex:1;font-size:12.5px}
.model-name span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{font-size:11px;color:var(--ag-muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.badge.ok{color:var(--ag-ok-fg)}.badge.warn{color:var(--ag-warn-fg)}.badge.bad{color:var(--ag-bad-fg)}
.note-line{min-height:16px}
.note-line:empty{display:none}
.session-card{display:flex;flex-direction:column;gap:4px;padding:4px 0}
.session-detail{margin:2px 0 4px;padding:6px 8px;border-radius:6px;background:var(--ag-surface);border:1px solid var(--ag-border);font:11px/16px ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto}
:is(button):focus-visible{outline:2px solid color-mix(in srgb,var(--ag-fg) 45%,transparent);outline-offset:1px}
@media (prefers-reduced-motion: reduce){
  .btn,.seg-btn,.switch,.pill,.pill::after{transition:none!important}
}
</style></head><body><main class="app">
<header class="topbar"><div class="brand"><span id="connDot" class="dot"></span><h1 id="panelTitle">供应商模型控制台</h1><span id="connBadge" class="conn">…</span></div><span id="ver" class="muted"></span></header>
<section class="sec"><div id="statusMain" class="kv-list muted">读取状态中…</div></section>
<section class="sec"><div id="mixBox"></div></section>
<section class="sec"><div class="head"><h2 id="orchTitle">外接执行与权限</h2><span id="hostPermBadge" class="conn">…</span></div><div id="orchBox"></div></section>
<section class="sec"><div class="head"><h2 id="healthTitle">模型状态</h2><div class="btns"><button id="probeAll" type="button" class="btn">全部测速</button><button id="resetHealth" type="button" class="btn">重置状态</button></div></div><div id="probeNote" class="muted note-line"></div><div id="healthList"></div></section>
<section class="sec"><div class="head"><h2 id="sessionTitle">协作记录</h2></div><div id="sessionList" class="muted">暂无记录</div></section>
</main><script>
const { locale, t, diagnostic } = ${localeExpression(preferredLocale)}
document.documentElement.lang = locale
document.title = t('供应商模型控制台')
for (const [selector, label] of Object.entries({"#panelTitle": "供应商模型控制台", "#statusMain": "读取状态中…", "#orchTitle": "外接执行与权限", "#healthTitle": "模型状态", "#probeAll": "全部测速", "#resetHealth": "重置状态", "#sessionTitle": "协作记录", "#sessionList": "暂无记录"})) {
  document.querySelector(selector).textContent = t(label)
}
const statusLabel = value => value == null ? '' : t(value)
const token = new URLSearchParams(location.search).get('token') || ''
let probing = false
let lastSig = ''
let draftRoleName = ''
let draftRoleRef = ''
const expandedSessions = new Set()
const sessionDetails = new Map()
function syncTheme() {
  try {
    const bg = getComputedStyle(document.body).backgroundColor
    const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/)
    if (!m) return
    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])].map(v => {
      const c = v / 255
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    })
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    document.documentElement.dataset.theme = lum < 0.4 ? 'dark' : 'light'
  } catch {}
}
async function postApi(path, body) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers['x-sidecar-token'] = token
  const res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body || {}) })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  return res.json()
}
function el(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = String(text)
  return node
}
function makeRow(label, value, dotCls, titleText) {
  const row = el('div', 'row')
  const left = el('span', 'row-label')
  if (dotCls) left.appendChild(el('span', 'dot ' + dotCls))
  left.appendChild(document.createTextNode(label))
  const right = el('code', 'row-val', value ?? '')
  if (titleText) right.title = titleText
  row.append(left, right)
  return row
}
function makeSwitch(key, title, note, checked) {
  const btn = el('button', 'switch')
  btn.type = 'button'
  btn.setAttribute('role', 'switch')
  btn.setAttribute('aria-checked', checked ? 'true' : 'false')
  const info = el('span')
  info.append(el('div', 'sw-title', title), el('div', 'muted', note))
  btn.append(info, el('span', 'pill'))
  btn.addEventListener('click', async () => {
    btn.disabled = true
    try { await postApi('/api/mix', { [key]: !checked }); await tick(true) }
    catch (e) { document.getElementById('probeNote').textContent = t("开关更新失败：") + e.message }
    finally { btn.disabled = false }
  })
  return btn
}
function makeToolsRow(currentMode) {
  const wrap = el('div', 'tools-seg')
  const left = el('div')
  left.append(el('div', 'sw-title', t("操作权限")), el('div', 'muted', t("选用外接模型聊天时允许的操作")))
  const seg = el('div', 'seg')
  const modes = [
    ['off', t("仅聊天"), t("纯文字对话，不联网不读文件")],
    ['web_readonly', t("联网只读"), t("允许联网搜索并读取当前目录文件")],
    ['full', t("联网读写"), t("允许联网、读写文件并执行命令")],
  ]
  for (const [val, label, hint] of modes) {
    const b = el('button', 'seg-btn' + (currentMode === val ? ' active' : ''), label)
    b.type = 'button'
    b.title = hint
    b.addEventListener('click', async () => {
      b.disabled = true
      try { await postApi('/api/mix', { chatToolsMode: val }); await tick(true) }
      catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
      finally { b.disabled = false }
    })
    seg.appendChild(b)
  }
  wrap.append(left, seg)
  return wrap
}
function makeMaxTurnsRow(currentMax) {
  const active = Number(currentMax) === -1 ? -1 : (Number(currentMax) || 30)
  const wrap = el('div', 'tools-seg')
  const left = el('div')
  left.append(el('div', 'sw-title', t("工具轮次上限")), el('div', 'muted', t("单次提问最多连续调用工具的轮数")))
  const seg = el('div', 'seg')
  const finitePresets = [15, 30, 60, 100]
  if (active > 0 && !finitePresets.includes(active)) finitePresets.push(active)
  finitePresets.sort((a, b) => a - b)
  const presets = [...finitePresets, -1]
  for (const n of presets) {
    const label = n === -1 ? t("不限") : String(n)
    const b = el('button', 'seg-btn' + (active === n ? ' active' : ''), label)
    b.type = 'button'
    b.title = n === -1 ? t("不限工具调用轮次（内置防死循环保护）") : t("{0} 轮", n)
    b.addEventListener('click', async () => {
      b.disabled = true
      try { await postApi('/api/mix', { maxChatToolTurns: n }); await tick(true) }
      catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
      finally { b.disabled = false }
    })
    seg.appendChild(b)
  }
  wrap.append(left, seg)
  return wrap
}
function makeWorkspaceRow(defaultWs) {
  const wrap = el('div', 'ws-wrap')
  wrap.append(el('div', 'sw-title', t("默认工作目录")), el('div', 'muted', t("未打开项目时用于本地读写与命令")))
  const row = el('div', 'ws-row')
  const inp = el('input', 'ws-input')
  inp.type = 'text'
  inp.value = defaultWs || ''
  inp.placeholder = t("输入本地文件夹路径，例如 D:/project")
  const saveBtn = el('button', 'btn', t("保存"))
  saveBtn.type = 'button'
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true
    try {
      await postApi('/api/mix', { defaultWorkspace: inp.value.trim() })
      document.getElementById('probeNote').textContent = inp.value.trim() ? t("已保存工作目录") : t("已清除默认工作目录")
      await tick(true)
    } catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
    finally { saveBtn.disabled = false }
  })
  const clearBtn = el('button', 'btn', t("清除"))
  clearBtn.type = 'button'
  clearBtn.addEventListener('click', async () => {
    clearBtn.disabled = true
    try {
      inp.value = ''
      await postApi('/api/mix', { defaultWorkspace: '' })
      document.getElementById('probeNote').textContent = t("已清除默认工作目录")
      await tick(true)
    } catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
    finally { clearBtn.disabled = false }
  })
  row.append(inp, saveBtn, clearBtn)
  wrap.appendChild(row)
  return wrap
}
let sshSyncNoteText = ''
let sshSyncNoteErr = false
function makeSshSyncBox(rc) {
  const wrap = el('div', 'ws-wrap')
  const tip = el('div', 'muted', t("当前为 SSH 远端工作区（{0}）：设置与模型默认仅保存在本机（已按主机归档），远端会话/MCP 不会自动生效。", rc.remoteHost))
  const row = el('div', 'ws-row')
  const inp = el('input', 'ws-input ssh-host-input')
  inp.type = 'text'
  inp.value = rc.remoteHost || ''
  inp.placeholder = t("SSH 主机别名，例如 ubuntu-dev")
  const runPush = async (includeProviders, btn) => {
    const host = inp.value.trim()
    if (!host) return
    btn.disabled = true
    sshSyncNoteErr = false
    sshSyncNoteText = t("正在同步到 {0}…", host)
    document.getElementById('probeNote').textContent = sshSyncNoteText
    try {
      const res = await postApi('/api/ssh/push', { host, includeProviders })
      if (res?.ok) {
        sshSyncNoteErr = false
        sshSyncNoteText = includeProviders
          ? t("已同步设置与 {0} 个模型到远端 {1}", res.syncedModels || 0, res.host || host)
          : t("已同步开关设置到远端 {0}", res.host || host)
      } else {
        sshSyncNoteErr = true
        sshSyncNoteText = res?.error || t("同步失败")
      }
      document.getElementById('probeNote').textContent = sshSyncNoteText
      await tick(true)
    } catch (e) {
      sshSyncNoteErr = true
      sshSyncNoteText = t("同步失败：") + (e?.message || e)
      document.getElementById('probeNote').textContent = sshSyncNoteText
      await tick(true)
    } finally {
      btn.disabled = false
    }
  }
  const pushAllBtn = el('button', 'btn', t("同步到远端"))
  pushAllBtn.type = 'button'
  pushAllBtn.title = t("推送混合开关与当前生效模型清单到远端主机")
  pushAllBtn.addEventListener('click', () => void runPush(true, pushAllBtn))
  const pushMixBtn = el('button', 'btn', t("仅推开关"))
  pushMixBtn.type = 'button'
  pushMixBtn.title = t("仅推送 mix-settings.json 与执行规则到远端主机")
  pushMixBtn.addEventListener('click', () => void runPush(false, pushMixBtn))
  row.append(inp, pushAllBtn, pushMixBtn)
  wrap.append(tip, row)
  if (sshSyncNoteText) wrap.appendChild(el('div', sshSyncNoteErr ? 'err' : 'muted', sshSyncNoteText))
  return wrap
}
function renderHealth(d) {
  const box = document.getElementById('healthList')
  const health = d.health || {}
  const now = Date.now()
  const quotaGroups = health.__quotaGroups && typeof health.__quotaGroups === 'object' ? health.__quotaGroups : {}
  const fmtCooldown = until => {
    const rem = Math.max(0, (Number(until) || 0) - now)
    if (rem <= 0) return ''
    const dt = new Date(until)
    const hhmm = String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0')
    if (rem >= 3600_000) return t("冷却 ") + (rem / 3600_000).toFixed(1) + 'h (' + hhmm + ')'
    return t("冷却 ") + Math.max(1, Math.ceil(rem / 60000)) + 'm'
  }
  const nodes = []
  for (const p of (d.catalog || [])) {
    nodes.push(el('div', 'prov-title', p.name + ' [' + p.protocol + ']'))
    for (const m of (p.models || [])) {
      const ref = p.id + '::' + m
      const h = health[ref]
      const gKey = String(m || '').toLowerCase().startsWith('codex/') ? (p.id + '::codex') : (h?.quotaGroup || '')
      const gUntil = gKey && quotaGroups[gKey]?.cooldownUntil > now ? quotaGroups[gKey].cooldownUntil : 0
      const effUntil = Math.max(Number(h?.cooldownUntil) || 0, gUntil)
      const cooling = effUntil > now
      const dotCls = cooling ? 'warn' : (h?.status === 'ok' ? 'ok' : (h?.status === 'error' ? 'bad' : ''))
      const statusText = cooling
        ? fmtCooldown(effUntil)
        : (h?.ewmaMs ? (h.ewmaMs + 'ms') : (h?.status === 'error' ? t("失败") : t("未测")))
      const row = el('div', 'model-row')
      const nameWrap = el('div', 'model-name')
      nameWrap.append(el('span', 'dot ' + (dotCls || '')), el('span', '', m))
      if (h?.lastError) row.title = diagnostic(h.lastError)
      const right = el('div', 'btns')
      right.appendChild(el('span', 'badge' + (dotCls ? ' ' + dotCls : ''), statusText))
      const pBtn = el('button', 'btn', t("测速"))
      pBtn.type = 'button'
      pBtn.addEventListener('click', async () => {
        pBtn.disabled = true
        pBtn.textContent = t("测速中")
        try { await postApi('/api/probe', { ref }); await tick(true) }
        catch (e) { document.getElementById('probeNote').textContent = t("测速失败：") + e.message }
        finally { pBtn.disabled = false; pBtn.textContent = t("测速") }
      })
      right.appendChild(pBtn)
      row.append(nameWrap, right)
      nodes.push(row)
    }
  }
  box.replaceChildren(...(nodes.length ? nodes : [el('div', 'muted', t("暂无外接模型"))]))
}
function renderOrchestrator(d) {
  const box = document.getElementById('orchBox')
  const badge = document.getElementById('hostPermBadge')
  if (!box || !badge) return
  const ep = d.effectivePermissions || {}
  const host = d.hostPermissions || ep.host || {}
  const extAllowed = Boolean(ep.allowExternalPaths)
  badge.className = 'conn ' + (extAllowed ? 'ok' : '')
  badge.textContent = host.isTurbo
    ? (extAllowed ? t("主会话 Turbo 全盘") : t("仅工作区"))
    : (extAllowed ? t("允许全盘读写") : t("仅工作区"))

  const mix = d.mixConfig || {}
  const execRef = String(mix.orchestratorExecutor || '')
  let execLabel = t("自动选择（左下角切换）")
  let execEfforts = null
  if (execRef) {
    for (const p of (d.catalog || [])) {
      for (const m of (p.models || [])) {
        if ((p.id + '::' + m) === execRef) {
          execLabel = p.name + ' / ' + m
          if (Array.isArray(p.modelEfforts?.[m])) execEfforts = p.modelEfforts[m]
        }
      }
    }
    if (execLabel === t("自动选择（左下角切换）")) execLabel = execRef
  }
  const effortLabels = { '': t("默认"), off: t("关闭"), none: t("无"), minimal: t("极低"), low: t("低"), medium: t("中"), high: t("高"), xhigh: t("极高"), max: t("最高"), ultra: t("超高"), persistent: t("持续") }
  const curExecEffort = String(mix.orchestratorExecutorReasoning || '')
  const supportedEfforts = Array.isArray(execEfforts)
    ? execEfforts
    : ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  const effectiveExecEffort = supportedEfforts.includes(curExecEffort) ? curExecEffort : ''
  const execDesc = (execRef && supportedEfforts.length && effectiveExecEffort)
    ? execLabel + ' · ' + (effortLabels[effectiveExecEffort] || effectiveExecEffort)
    : execLabel

  const children = [
    makeRow(t("默认执行模型"), execDesc, execRef ? 'ok' : '', execRef),
  ]
  if (execRef && supportedEfforts.length) {
    const wrap = el('div', 'seg-wrap')
    const left = el('div', 'sw-copy')
    left.append(el('div', 'sw-title', t("思考深度")), el('div', 'muted', t("默认执行模型的思考强度")))
    const seg = el('div', 'seg')
    for (const key of ['', ...supportedEfforts]) {
      const b = el('button', 'seg-btn' + (effectiveExecEffort === key ? ' active' : ''), effortLabels[key] || key)
      b.type = 'button'
      b.addEventListener('click', async () => {
        b.disabled = true
        try { await postApi('/api/mix', { orchestratorExecutorReasoning: key }); await tick(true) }
        catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
        finally { b.disabled = false }
      })
      seg.appendChild(b)
    }
    wrap.append(left, seg)
    children.push(wrap)
  }
  children.push(
    makeSwitch('followHostPermissions', t("跟随主会话权限 (Turbo 全盘)"), t("主会话开启 Turbo 时自动允许第三方模型全盘读写，保留密钥保护"), mix.followHostPermissions !== false),
    makeSwitch('orchestratorWorktree', t("并发写任务隔离 Worktree"), t("多工人并行改代码时自动创建独立 git worktree 避免冲突"), mix.orchestratorWorktree !== false),
  )
  const ae = document.activeElement
  const editingRole = ae?.classList?.contains?.('team-role-input') || ae?.classList?.contains?.('team-role-select') || ae?.classList?.contains?.('advisor-select')
  if (!editingRole) {
    const leadWrap = el('div', 'seg-wrap')
    const leadLeft = el('div', 'sw-copy')
    leadLeft.append(el('div', 'sw-title', t("团队默认总管")), el('div', 'muted', t("直连 /teamwork 默认队长（可被 [lead=...] 覆盖）")))
    const leadSel = el('select', 'ws-input')
    leadSel.style.flex = '0 1 180px'
    leadSel.style.minWidth = '145px'
    leadSel.style.fontFamily = 'inherit'
    const leadAuto = el('option', '', t("跟随当前选中模型"))
    leadAuto.value = ''
    leadSel.appendChild(leadAuto)
    for (const p of (d.catalog || [])) {
      for (const m of (p.models || [])) {
        const opt = el('option', '', p.name + ' / ' + m.model)
        opt.value = m.ref
        leadSel.appendChild(opt)
      }
    }
    leadSel.value = mix.teamworkLead || ''
    leadSel.addEventListener('change', async () => {
      leadSel.disabled = true
      try { await postApi('/api/mix', { teamworkLead: leadSel.value }); await tick(true) }
      catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
      finally { leadSel.disabled = false }
    })
    leadWrap.append(leadLeft, leadSel)
    children.push(leadWrap)

    const roleWrap = el('div', 'ws-wrap')
    roleWrap.style.gap = '6px'
    roleWrap.append(
      el('div', 'sw-title', t("团队角色自由指认")),
      el('div', 'muted', t("按角色默认指认模型；聊天框可用 /teamwork [team=角色:模型] 或自然语言临时覆盖")),
    )
    const curRoles = mix.teamworkRoles && typeof mix.teamworkRoles === 'object' ? mix.teamworkRoles : {}
    const shortM = r => String(r || '').split('::').slice(1).join('::') || String(r || '')
    for (const [roleName, roleRef] of Object.entries(curRoles)) {
      const rRow = makeRow(roleName, shortM(roleRef), 'ok', roleRef)
      const delBtn = el('button', 'btn', t("移除"))
      delBtn.type = 'button'
      delBtn.addEventListener('click', async () => {
        delBtn.disabled = true
        const nextRoles = { ...curRoles }
        delete nextRoles[roleName]
        try { await postApi('/api/mix', { teamworkRoles: nextRoles }); await tick(true) }
        catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
        finally { delBtn.disabled = false }
      })
      rRow.appendChild(delBtn)
      roleWrap.appendChild(rRow)
    }
    const addRow = el('div', 'ws-row')
    const rInp = el('input', 'ws-input team-role-input')
    rInp.type = 'text'
    rInp.placeholder = t("角色名（如 后端 / 审查）")
    rInp.value = draftRoleName
    rInp.style.flex = '0 1 116px'
    rInp.style.minWidth = '82px'
    rInp.addEventListener('input', () => { draftRoleName = rInp.value })
    const rSel = el('select', 'ws-input team-role-select')
    rSel.style.flex = '1 1 110px'
    rSel.style.fontFamily = 'inherit'
    for (const p of (d.catalog || [])) {
      for (const m of (p.models || [])) {
        const opt = el('option', '', p.name + ' / ' + m.model)
        opt.value = m.ref
        rSel.appendChild(opt)
      }
    }
    if (draftRoleRef && [...rSel.options].some(o => o.value === draftRoleRef)) {
      rSel.value = draftRoleRef
    }
    rSel.addEventListener('change', () => { draftRoleRef = rSel.value })
    const addBtn = el('button', 'btn', t("指认"))
    addBtn.type = 'button'
    const commitRole = async () => {
      const rk = rInp.value.trim()
      const rv = rSel.value
      if (!rk || !rv) return
      addBtn.disabled = true
      try {
        await postApi('/api/mix', { teamworkRoles: { ...curRoles, [rk]: rv } })
        draftRoleName = ''
        draftRoleRef = rv
        rInp.value = ''
        rInp.blur()
        await tick(true)
      } catch (e) {
        document.getElementById('probeNote').textContent = t("更新失败：") + e.message
      } finally {
        addBtn.disabled = false
      }
    }
    addBtn.addEventListener('click', commitRole)
    rInp.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        commitRole()
      }
    })
    addRow.append(rInp, rSel, addBtn)
    roleWrap.appendChild(addRow)
    children.push(roleWrap)

    // Dual-Layer Advisor Strategy
    const advEnabled = mix.advisorEnabled !== false
    const askMainEnabled = mix.enableAskMain !== false
    const roleFallbackAdv = curRoles['顾问'] || curRoles.advisor || curRoles.Advisor || ''
    const curAdvMax = mix.advisorMaxUses !== undefined && mix.advisorMaxUses !== null && Number.isFinite(Number(mix.advisorMaxUses))
      ? Math.max(0, Math.min(10, Math.floor(Number(mix.advisorMaxUses))))
      : 3
    children.push(
      el('div', 'prov-title', t("双层顾问策略（子代理主动求助）")),
      makeSwitch('advisorEnabled', t("启用第三方顾问 (ask_advisor)"), t("子代理遇技术难题时可单轮咨询强顾问模型"), advEnabled),
    )
    const advModelWrap = el('div', 'seg-wrap')
    const advModelLeft = el('div', 'sw-copy')
    advModelLeft.append(el('div', 'sw-title', t("默认顾问模型")), el('div', 'muted', t("留空时自动跟随「顾问」角色指认")))
    const advModelSel = el('select', 'ws-input advisor-select')
    advModelSel.style.flex = '0 1 180px'
    advModelSel.style.minWidth = '145px'
    advModelSel.style.fontFamily = 'inherit'
    const advFollowOpt = el('option', '', roleFallbackAdv ? (t("跟随「顾问」角色") + ' (' + shortM(roleFallbackAdv) + ')') : t("跟随「顾问」角色"))
    advFollowOpt.value = ''
    advModelSel.appendChild(advFollowOpt)
    for (const p of (d.catalog || [])) {
      for (const m of (p.models || [])) {
        const opt = el('option', '', p.name + ' / ' + m.model)
        opt.value = m.ref
        advModelSel.appendChild(opt)
      }
    }
    advModelSel.value = mix.advisorRef || ''
    advModelSel.disabled = !advEnabled
    advModelSel.addEventListener('change', async () => {
      advModelSel.disabled = true
      try { await postApi('/api/mix', { advisorRef: advModelSel.value }); await tick(true) }
      catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
      finally { advModelSel.disabled = !advEnabled }
    })
    advModelWrap.append(advModelLeft, advModelSel)
    children.push(advModelWrap)

    const advEffWrap = el('div', 'seg-wrap')
    const advEffLeft = el('div', 'sw-copy')
    advEffLeft.append(el('div', 'sw-title', t("顾问思考强度")), el('div', 'muted', t("调用第三方顾问模型时的推理深度")))
    const advEffSel = el('select', 'ws-input advisor-select')
    advEffSel.style.flex = '0 1 120px'
    advEffSel.style.fontFamily = 'inherit'
    for (const [val, label] of [['', t("默认 (high)")], ['minimal', 'minimal'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']]) {
      const opt = el('option', '', label)
      opt.value = val
      advEffSel.appendChild(opt)
    }
    advEffSel.value = mix.advisorReasoning || ''
    advEffSel.disabled = !advEnabled
    advEffSel.addEventListener('change', async () => {
      advEffSel.disabled = true
      try { await postApi('/api/mix', { advisorReasoning: advEffSel.value }); await tick(true) }
      catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
      finally { advEffSel.disabled = !advEnabled }
    })
    advEffWrap.append(advEffLeft, advEffSel)
    children.push(advEffWrap)

    const advMaxWrap = el('div', 'seg-wrap')
    const advMaxLeft = el('div', 'sw-copy')
    advMaxLeft.append(el('div', 'sw-title', t("单任务顾问上限")), el('div', 'muted', t("每个子代理最多调用 ask_advisor 次数")))
    const advMaxSeg = el('div', 'seg')
    for (const n of [1, 2, 3, 5, 10]) {
      const b = el('button', 'seg-btn' + (curAdvMax === n ? ' active' : ''), String(n))
      b.type = 'button'
      b.disabled = !advEnabled
      b.addEventListener('click', async () => {
        b.disabled = true
        try { await postApi('/api/mix', { advisorMaxUses: n }); await tick(true) }
        catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
        finally { b.disabled = !advEnabled }
      })
      advMaxSeg.appendChild(b)
    }
    advMaxWrap.append(advMaxLeft, advMaxSeg)
    children.push(advMaxWrap)

    children.push(
      makeSwitch('enableAskMain', t("允许求助主代理 (ask_main_agent)"), t("子代理遇需求歧义或硬阻塞时挂起并唤醒主代理答复"), askMainEnabled),
    )
  }
  const availMcp = Array.isArray(d.availableMcpServers) ? d.availableMcpServers : []
  if (availMcp.length) {
    const enabledSet = new Set(Array.isArray(mix.mcpServers) ? mix.mcpServers : [])
    children.push(el('div', 'prov-title', t("MCP 工具桥接（子智能体与直连可用）")))
    for (const srv of availMcp) {
      const checked = enabledSet.has(srv.id) || enabledSet.has(srv.alias)
      const btn = el('button', 'switch')
      btn.type = 'button'
      btn.setAttribute('role', 'switch')
      btn.setAttribute('aria-checked', checked ? 'true' : 'false')
      const info = el('span')
      info.append(
        el('div', 'sw-title', srv.alias + (srv.id !== srv.alias ? ' (' + srv.id + ')' : '')),
        el('div', 'muted', srv.source === 'plugin' ? (t("插件 MCP · ") + srv.pluginName) : t("全局 MCP")),
      )
      btn.append(info, el('span', 'pill'))
      btn.addEventListener('click', async () => {
        btn.disabled = true
        try {
          const next = new Set(Array.isArray(mix.mcpServers) ? mix.mcpServers : [])
          if (checked) {
            next.delete(srv.id)
            next.delete(srv.alias)
          } else {
            next.add(srv.id)
          }
          await postApi('/api/mix', { mcpServers: [...next] })
          await tick(true)
        } catch (e) {
          document.getElementById('probeNote').textContent = t("更新失败：") + e.message
        } finally {
          btn.disabled = false
        }
      })
      children.push(btn)
    }
  }
  box.replaceChildren(...children)
}
function renderSessions(d) {
  const box = document.getElementById('sessionList')
  const list = d.sessions || []
  if (!list.length) { box.replaceChildren(el('div', 'muted', t("暂无记录"))); return }
  const nodes = list.slice(0, 8).map(s => {
    const card = el('div', 'session-card')
    const dotCls = s.status === 'completed' ? 'ok' : ((s.status === 'error' || s.status === 'cancelled') ? 'bad' : 'warn')
    let desc = s.status === 'running'
      ? statusLabel('running') + ' · ' + t("第 {0}/{1} 轮", s.currentTurn || 1, s.maxTurns === -1 ? '∞' : (s.maxTurns || 30)) + (s.lastTool ? ' · ' + s.lastTool : '')
      : statusLabel(s.status) + ' · ' + (s.toolCalls || 0) + t("步 · 改") + ((s.filesModified || []).length) + t("文件")
    if (s.reasoningEffort) desc += ' · 思考 ' + s.reasoningEffort
    if (s.isolated) {
      const wtLabel = (s.worktreeStatus === 'merged_cleaned' || s.worktreeStatus === 'merged')
        ? t("已合入")
        : (s.worktreeStatus === 'discarded' ? t("已丢弃") : t("隔离工作树"))
      desc += ' · ' + wtLabel
    }
    const label = (s.role ? s.role + ' · ' : '') + (s.ref || s.sessionId)
    const row = makeRow(label, desc, dotCls, s.sessionId)
    const actions = el('div', 'btns')
    const detailBtn = el('button', 'btn', expandedSessions.has(s.sessionId) ? t("收起") : t("详情"))
    detailBtn.type = 'button'
    detailBtn.addEventListener('click', async () => {
      if (expandedSessions.has(s.sessionId)) {
        expandedSessions.delete(s.sessionId)
        renderSessions(d)
        return
      }
      detailBtn.disabled = true
      try {
        const res = await postApi('/api/session/detail', { sessionId: s.sessionId })
        if (res?.session) sessionDetails.set(s.sessionId, res.session)
        expandedSessions.add(s.sessionId)
        renderSessions(d)
      } catch (e) {
        document.getElementById('probeNote').textContent = t("更新失败：") + e.message
      } finally {
        detailBtn.disabled = false
      }
    })
    actions.appendChild(detailBtn)
    if (s.isolated && s.status !== 'running' && !['merged_cleaned', 'discarded'].includes(s.worktreeStatus)) {
      if (s.status === 'completed') {
        const mergeBtn = el('button', 'btn', t("合入"))
        mergeBtn.type = 'button'
        mergeBtn.addEventListener('click', async () => {
          mergeBtn.disabled = true
          try {
            const res = await postApi('/api/session/merge-worktree', { sessionId: s.sessionId })
            document.getElementById('probeNote').textContent = res.ok ? t("已合入主工作区并清理 worktree") : (res.error || t("合入冲突"))
            await tick(true)
          } catch (e) {
            document.getElementById('probeNote').textContent = t("更新失败：") + e.message
          } finally {
            mergeBtn.disabled = false
          }
        })
        actions.appendChild(mergeBtn)
      }
      const btn = el('button', 'btn', t("丢弃工作树"))
      btn.type = 'button'
      btn.addEventListener('click', async () => {
        btn.disabled = true
        try { await postApi('/api/session/discard-worktree', { sessionId: s.sessionId }); await tick(true) }
        catch (e) { document.getElementById('probeNote').textContent = t("更新失败：") + e.message }
        finally { btn.disabled = false }
      })
      actions.appendChild(btn)
    }
    row.appendChild(actions)
    card.appendChild(row)
    if (expandedSessions.has(s.sessionId)) {
      const det = sessionDetails.get(s.sessionId)
      const lines = []
      const m = det?.metrics || s.metrics
      const eff = det?.reasoningEffort || s.reasoningEffort || ''
      if (eff || (m && (m.tokPerSec > 0 || m.contextTokens > 0))) {
        const fmtK = n => (n >= 1000 ? (n >= 100000 ? Math.round(n / 1000) + 'k' : (n / 1000).toFixed(1) + 'k') : String(n || 0))
        const mp = []
        mp.push('思考 ' + (eff || '默认'))
        if (m?.tokPerSec > 0) mp.push('速度 ' + Number(m.tokPerSec).toFixed(1) + ' tok/s')
        if (m && m.cacheHitPct !== null && m.cacheHitPct !== undefined) mp.push('缓存 ' + Number(m.cacheHitPct).toFixed(1) + '%')
        if (m?.contextTokens > 0 && m?.contextWindow > 0) mp.push('上下文 ' + fmtK(m.contextTokens) + '/' + fmtK(m.contextWindow) + ' (' + Number(m.contextPct || 0).toFixed(1) + '%)')
        if (mp.length) lines.push('遥测: ' + mp.join(' · '))
      }
      if (det?.lastError) lines.push('Error: ' + det.lastError)
      if (det?.filesModified?.length) lines.push('Files: ' + det.filesModified.join(', '))
      if (det?.guardrailWarnings?.length) lines.push('Warnings: ' + det.guardrailWarnings.join(' | '))
      if (det?.toolTrace?.length) {
        lines.push('--- 工具轨迹 (' + det.toolTrace.length + '步) ---\\n' + det.toolTrace.map(tr =>
          '[T' + (tr.turn || '?') + '] ' + tr.tool + ' -> ' + (tr.ok ? 'OK' : 'FAIL') + ' (' + (tr.ms || 0) + 'ms) ' + (tr.summary || '')
        ).join('\\n'))
      }
      if (det?.conversation?.length) {
        lines.push('--- 完整对话 (' + det.conversation.length + '条) ---\\n' + det.conversation.map(m => {
          const roleLabel = m.role === 'user' ? '[指令]' : (m.role === 'assistant' ? '[工人]' : '[工具返回]')
          const parts = []
          if (m.reasoning) parts.push('[思考] ' + m.reasoning)
          if (m.text) parts.push(m.text)
          if (m.toolCalls?.length) parts.push(m.toolCalls.map(tc => '调用 ' + tc.name + '(' + (tc.args || '') + ')').join('\\n'))
          if (m.role === 'tool') parts.push((m.name ? m.name + ': ' : '') + (m.output || ''))
          return roleLabel + ' ' + parts.join('\\n')
        }).join('\\n\\n'))
      } else if (det?.lastAnswer) {
        lines.push(det.lastAnswer.slice(0, 3000))
      }
      if (det?.status === 'running' && det?.live) {
        const liveParts = ['--- 实时输出 (第 ' + (det.live.turn || det.currentTurn || 1) + ' 轮 · ' + (det.live.phase || 'running') + ') ---']
        if (det.live.thinking) liveParts.push('[实时思考]\\n' + det.live.thinking)
        if (det.live.text) liveParts.push('[实时回复]\\n' + det.live.text)
        lines.push(liveParts.join('\\n\\n'))
      }
      if (!lines.length) lines.push(t("暂无输出内容"))
      card.appendChild(el('pre', 'session-detail', lines.join('\\n\\n')))
    }
    return card
  })
  box.replaceChildren(...nodes)
}
async function tick(force = false) {
  syncTheme()
  try {
    const d = await (await fetch('/api/status', { cache: 'no-store' })).json()
    let detailUpdated = false
    if (expandedSessions.size > 0 && Array.isArray(d.sessions)) {
      const byId = new Map(d.sessions.map(s => [s.sessionId, s]))
      for (const sid of [...expandedSessions]) {
        const summary = byId.get(sid)
        const cached = sessionDetails.get(sid)
        if (summary && (summary.status === 'running' || !cached || Number(cached.updatedAt || 0) !== Number(summary.updatedAt || 0))) {
          try {
            const res = await postApi('/api/session/detail', { sessionId: sid })
            if (res?.session) { sessionDetails.set(sid, res.session); detailUpdated = true }
          } catch {}
        }
      }
    }
    const nowMin = Math.floor(Date.now() / 60000)
    const sig = JSON.stringify([d.version, d.cdpState, d.installedPages, d.activeWorkspace, d.remoteContext, d.models, d.lastRequest, d.lastError, d.mixConfig, d.effectivePermissions, d.availableMcpServers, d.catalog, d.health, d.sessions, sshSyncNoteText, nowMin])
    if (!force && !detailUpdated && sig === lastSig) return
    lastSig = sig

    document.getElementById('ver').textContent = 'v' + (d.version || '')
    const ok = d.cdpState === 'ok'
    const connDot = document.getElementById('connDot')
    const connBadge = document.getElementById('connBadge')
    connDot.className = 'dot ' + (ok ? 'ok' : 'bad')
    connBadge.className = 'conn ' + (ok ? 'ok' : 'bad')
    connBadge.textContent = statusLabel(d.cdpState || 'unknown')

    const rc = d.remoteContext || {}
    const scopeText = rc.isRemoteWindow && rc.remoteHost
      ? t("本机（SSH 远端：{0}）", rc.remoteHost)
      : (rc.sidecarRole === 'remote' ? t("远端主机") : t("本机"))
    const wsDisplay = rc.isRemoteWindow && rc.remotePath
      ? (rc.remoteHost + ':' + rc.remotePath)
      : (d.activeWorkspace || t("未打开目录（仅联网）"))
    const mainNodes = [
      makeRow(t("连接状态"), statusLabel(d.cdpState || 'unknown'), ok ? 'ok' : 'bad'),
      makeRow(t("设置归属"), scopeText, rc.isRemoteWindow ? 'warn' : 'ok', rc.hostMixStore || ''),
      makeRow(t("生效窗口"), d.installedPages ?? 0),
      makeRow(t("工作目录"), wsDisplay, '', wsDisplay),
      makeRow(t("供应商 / 模型"), (d.providers?.length ?? 0) + ' / ' + (d.models ?? 0)),
      makeRow(t("最近一次"), d.lastRequest ? (statusLabel(d.lastRequest.status) + ' · ' + (d.lastRequest.ms || 0) + 'ms' + (d.lastRequest.ref ? ' (' + d.lastRequest.ref + ')' : '')) : t("暂无记录"), d.lastRequest ? (d.lastRequest.status === 'ok' ? 'ok' : 'bad') : '', d.lastRequest?.ref || ''),
    ]
    if (d.lastRequest?.error) mainNodes.push(el('div', 'err', t("最近请求错误：") + diagnostic(d.lastRequest.error)))
    if (d.lastError) mainNodes.push(el('div', 'err', diagnostic(d.lastError)))
    if (!document.activeElement?.classList?.contains?.('ssh-host-input')) {
      if (rc.isRemoteWindow && rc.remoteHost) mainNodes.push(makeSshSyncBox(rc))
      document.getElementById('statusMain').replaceChildren(...mainNodes)
    }

    const mix = d.mixConfig || {}
    if (!document.activeElement?.classList?.contains?.('ws-input')) {
      const mixNodes = [
        makeSwitch('hideMenuControls', t("隐藏模型菜单配置项"), t("在左下角模型选择器里只留外接模型列表，隐藏配置开关"), Boolean(mix.hideMenuControls)),
        makeSwitch('autoOpenWorkerDrawer', t("运行内部工人时自动展开抽屉"), t("新内部工人启动时自动在主窗口右侧展开实时对话抽屉"), Boolean(mix.autoOpenWorkerDrawer)),
        makeSwitch('blindReviewMix', t("交叉复核"), t("复杂任务自动找其他模型一起把关"), Boolean(mix.blindReviewMix)),
        makeSwitch('swarmMix', t("蜂群协作"), t("开蜂群时自动让外接模型参与分工"), Boolean(mix.swarmMix)),
        makeSwitch('teamworkMix', t("团队协作"), t("支持 /teamwork 混合调度并自由指认模型"), Boolean(mix.teamworkMix)),
        makeToolsRow(mix.chatToolsMode || 'web_readonly'),
        makeMaxTurnsRow(mix.maxChatToolTurns === -1 ? -1 : (mix.maxChatToolTurns || 30)),
        makeWorkspaceRow(mix.defaultWorkspace || ''),
      ]
      const shortRef = r => String(r || '').split('::').slice(1).join('::') || String(r || '')
      if (Array.isArray(mix.blindReviewPreferred) && mix.blindReviewPreferred.length) {
        mixNodes.push(el('div', 'muted', t("盲评优先: ") + mix.blindReviewPreferred.map(shortRef).join(' → ')))
      }
      if (Array.isArray(mix.swarmPreferred) && mix.swarmPreferred.length) {
        mixNodes.push(el('div', 'muted', t("蜂群优先: ") + mix.swarmPreferred.map(shortRef).join(' → ')))
      }
      if (Array.isArray(mix.excludeFromAutoMix) && mix.excludeFromAutoMix.length) {
        mixNodes.push(el('div', 'muted', t("仅手选: ") + mix.excludeFromAutoMix.map(shortRef).join(', ')))
      }
      document.getElementById('mixBox').replaceChildren(...mixNodes)
    }
    renderOrchestrator(d)
    renderHealth(d)
    renderSessions(d)
  } catch (e) {
    document.getElementById('connDot').className = 'dot bad'
    document.getElementById('connBadge').className = 'conn bad'
    document.getElementById('connBadge').textContent = statusLabel('error')
    document.getElementById('statusMain').replaceChildren(el('div', 'err', t("状态读取失败：") + (e?.message || e)))
  }
}
document.getElementById('probeAll').addEventListener('click', async () => {
  if (probing) return
  probing = true
  const btn = document.getElementById('probeAll')
  const note = document.getElementById('probeNote')
  btn.disabled = true
  note.textContent = t("正在测速…")
  try {
    const res = await postApi('/api/probe', {})
    const okN = (res.results || []).filter(r => r.ok).length
    note.textContent = t("测速完成：") + okN + '/' + (res.results || []).length + t(" 可用")
    await tick(true)
  } catch (e) {
    note.textContent = t("测速失败：") + e.message
  } finally {
    probing = false
    btn.disabled = false
  }
})
document.getElementById('resetHealth').addEventListener('click', async () => {
  await postApi('/api/health/reset', {})
  document.getElementById('probeNote').textContent = t("已重置全部模型状态")
  await tick(true)
})
if (window.sidecar?.onWorkspaceChange) {
  window.sidecar.onWorkspaceChange(uris => {
    void postApi('/api/workspace', { workspaceUris: uris }).catch(() => {})
  })
}
tick(true)
setInterval(() => tick(false), 3000)
</script></body></html>`
}

export const SIDE_PANEL_HTML = renderSidePanel()

async function probeAllCatalog(providers) {
  const targets = publicCatalog(providers).flatMap(p => p.models.map(m => m.ref))
  const results = new Array(targets.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(4, Math.max(1, targets.length)) }, async () => {
    while (cursor < targets.length) {
      const idx = cursor++
      results[idx] = await probeModel(targets[idx], { providers })
    }
  })
  await Promise.all(workers)
  return results
}

if (isMain) {
  const preferredLocale = readPreferredLocale()
  const injector = createSupplierInjector({ preferredLocale })
  syncExecutorRuleFile(loadMixConfig())
  try {
    pruneStaleSessionFiles()
    pruneStaleLiveAskFiles()
    const startupProviders = loadCatalog()
    if (startupProviders.length > 0) {
      pruneOrphanHealthEntries(startupProviders)
      pruneOrphanMixSettings(startupProviders)
      pruneOrphanUiState(startupProviders)
    }
  } catch {}
  console.log('[agy-supplier] sidecar started')

  const refreshUpstreamCapabilities = async () => {
    try {
      const result = await syncUpstreamReasoningEfforts(loadCatalog())
      if (result?.changed) {
        injector.setCatalog()
        console.log('[agy-supplier] synced upstream reasoningEfforts:', JSON.stringify(result.synced))
      }
      return result
    } catch {
      return null
    }
  }
  void refreshUpstreamCapabilities()
  const capabilitySyncTimer = setInterval(() => {
    void refreshUpstreamCapabilities()
  }, 5 * 60 * 1000)
  capabilitySyncTimer.unref?.()

  const status = () => {
    const providers = loadCatalog()
    const pub = publicCatalog(providers, loadMixConfig().contextWindows)
    return {
      version: VERSION,
      plugin: 'agy-supplier-models',
      ...injector.status(),
      health: loadHealthStore(),
      availableMcpServers: publicMcpCatalog(discoverMcpServers()),
      sessions: listAgentSessions({ limit: 8 }),
      catalog: pub.map(p => ({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        models: p.models.map(m => m.model),
        modelEfforts: Object.fromEntries(p.models.map(m => [m.model, m.reasoningEfforts])),
      })),
    }
  }

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    try {
      const { SidecarApp } = await import('sidecar_sdk')
      const app = new SidecarApp()
      app.page('/', () => renderSidePanel(preferredLocale))
      app.api('/api/status', status, 'GET')
      app.api('/api/workspace', data => {
        const first = Array.isArray(data?.workspaceUris) ? data.workspaceUris[0] : data?.cwd
        const remote = parseSshRemoteUri(first)
        const dir = remote ? '' : parseWorkspaceUri(first)
        injector.setWorkspace(dir, remote ? { host: remote.host, remotePath: remote.remotePath } : { clear: Boolean(first) })
        return { ok: true, activeWorkspace: dir, remoteContext: injector.remoteContext() }
      }, 'POST')
      app.api('/api/mix', data => {
        const mixConfig = saveMixConfig(pickMixConfigPatch(data))
        const rc = injector.remoteContext?.()
        if (rc?.remoteHost) saveHostMixConfig(rc.remoteHost, mixConfig)
        injector.syncMixConfig()
        return { ok: true, mixConfig }
      }, 'POST')
      app.api('/api/ssh/push', async data => {
        const rc = injector.remoteContext?.()
        const host = String(data?.host || rc?.remoteHost || '').trim()
        const includeProviders = data?.includeProviders !== false
        const mixConfig = loadMixConfig()
        const providers = includeProviders ? loadCatalog() : []
        const result = await pushConfigToRemoteHost({
          host,
          mixConfig,
          providers,
          includeProviders,
          locale: preferredLocale,
        })
        if (result.ok && result.host) saveHostMixConfig(result.host, mixConfig)
        return result
      }, 'POST')
      app.api('/api/probe', async data => {
        await refreshUpstreamCapabilities()
        const providers = loadCatalog()
        if (data?.ref) {
          const single = await probeModel(String(data.ref), { providers })
          return { ok: true, results: [single], health: loadHealthStore() }
        }
        const results = await probeAllCatalog(providers)
        return { ok: true, results, health: loadHealthStore() }
      }, 'POST')
      app.api('/api/health/reset', data => {
        const health = resetHealth(String(data?.ref || ''))
        return { ok: true, health }
      }, 'POST')
      app.api('/api/session/detail', data => {
        const session = getAgentSession(String(data?.sessionId || ''), { includeConversation: true })
        return { ok: Boolean(session), session }
      }, 'POST')
      app.api('/api/session/merge-worktree', async data => {
        return mergeSupplierAgentWorktree(String(data?.sessionId || ''), {
          dryRun: Boolean(data?.dryRun),
          cleanup: data?.cleanup !== false,
        })
      }, 'POST')
      app.api('/api/session/discard-worktree', async data => {
        return mergeSupplierAgentWorktree(String(data?.sessionId || ''), { discard: true })
      }, 'POST')
      app.api('/api/session/cancel', async data => {
        return cancelSupplierAgent(String(data?.sessionId || ''))
      }, 'POST')
      app.run()
    } catch (error) {
      console.error('[agy-supplier] sidecar web UI failed:', error?.message || error)
    }
  }

  const initialCoreSnapshot = JSON.stringify(snapshotCoreFiles(here))
  let reloadTimer = null
  let deferTimer = null
  let reloading = false
  const hasBusyWork = () => (injector.activeRequests?.() || 0) > 0 || getRunningTaskCount() > 0
  const triggerReloadWhenIdle = () => {
    if (reloading) return
    if (hasBusyWork()) {
      if (!deferTimer) {
        deferTimer = setInterval(() => {
          if (reloading) { clearInterval(deferTimer); deferTimer = null; return }
          if (!hasBusyWork()) {
            clearInterval(deferTimer)
            deferTimer = null
            triggerReloadWhenIdle()
          }
        }, 2000)
        deferTimer.unref?.()
      }
      return
    }
    reloading = true
    console.log('[agy-supplier] core file contents changed; restarting sidecar')
    injector.stop()
    setTimeout(() => process.exit(0), 200)
  }
  try {
    const watcher = watch(here, (_eventType, filename) => {
      if (reloading) return
      if (filename && !CORE_FILES.test(String(filename))) return
      clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => {
        if (reloading) return
        if (JSON.stringify(snapshotCoreFiles(here)) === initialCoreSnapshot) return
        triggerReloadWhenIdle()
      }, 300)
    })
    watcher.unref?.()
  } catch {}

  const shutdown = () => {
    injector.stop()
    setTimeout(() => process.exit(0), 100)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  setInterval(() => {}, 1 << 30)
}
