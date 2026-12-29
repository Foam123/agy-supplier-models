export const CONSOLE_APP_URI = 'ui://agy-supplier-models/console.html'

export function renderConsoleAppHtml(version = '1.8.3') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>供应商模型控制台</title>
<style>
:root{
  color-scheme:light dark;
  --bg:var(--color-background-primary,var(--background,#f8fafc));
  --card:var(--color-background-secondary,var(--card,#ffffff));
  --fg:var(--color-text-primary,var(--foreground,#0f172a));
  --muted:var(--color-text-secondary,var(--muted-foreground,#64748b));
  --border:var(--color-border-primary,var(--border,color-mix(in srgb,var(--fg) 12%,transparent)));
  --surface:color-mix(in srgb,var(--fg) 4%,transparent);
  --surface-hover:color-mix(in srgb,var(--fg) 8%,transparent);
  --ok:#16a34a;--ok-fg:#15803d;
  --warn:#d97706;--warn-fg:#b45309;
  --bad:#dc2626;--bad-fg:#dc2626;
  --sel-bg:#ffffff;--sel-fg:#0f172a;
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:var(--color-background-primary,var(--background,#111318));
    --card:var(--color-background-secondary,var(--card,#181b22));
    --fg:var(--color-text-primary,var(--foreground,#f1f5f9));
    --muted:var(--color-text-secondary,var(--muted-foreground,#94a3b8));
    --ok-fg:#4ade80;--warn-fg:#fbbf24;--bad-fg:#f87171;
    --sel-bg:#1e222b;--sel-fg:#f1f5f9;
  }
}
:root[data-theme="light"]{
  color-scheme:light;
  --bg:var(--color-background-primary,#f8fafc);
  --card:var(--color-background-secondary,#ffffff);
  --fg:var(--color-text-primary,#0f172a);
  --muted:var(--color-text-secondary,#64748b);
  --ok-fg:#15803d;--warn-fg:#b45309;--bad-fg:#dc2626;
  --sel-bg:#ffffff;--sel-fg:#0f172a;
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --bg:var(--color-background-primary,#111318);
  --card:var(--color-background-secondary,#181b22);
  --fg:var(--color-text-primary,#f1f5f9);
  --muted:var(--color-text-secondary,#94a3b8);
  --ok-fg:#4ade80;--warn-fg:#fbbf24;--bad-fg:#f87171;
  --sel-bg:#1e222b;--sel-fg:#f1f5f9;
}
*{box-sizing:border-box;margin:0;padding:0}
body{
  padding:16px 20px 28px;
  background:var(--bg);
  color:var(--fg);
  font:400 13px/1.55 "Segoe UI","Microsoft YaHei UI",-apple-system,BlinkMacSystemFont,sans-serif;
}
.app{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:10px;border-bottom:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:8px;min-width:0}
h1{font-size:15px;line-height:22px;font-weight:600}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;min-width:0;overflow:hidden}
.card-wide{grid-column:1 / -1}
.head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
h2{font-size:12.5px;line-height:18px;font-weight:600;color:var(--fg)}
.muted{color:var(--muted);font-size:11.5px;line-height:16px;overflow-wrap:anywhere;word-break:break-word}
.conn{font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;background:var(--surface);color:var(--muted);font-weight:500}
.conn.ok{color:var(--ok-fg);background:color-mix(in srgb,var(--ok) 14%,transparent)}
.conn.bad{color:var(--bad-fg);background:color-mix(in srgb,var(--bad) 14%,transparent)}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:28px;padding:3px 0}
.row-label{display:flex;align-items:center;gap:7px;color:var(--muted);font-size:12px;flex:none}
.row-val{font-size:12px;color:var(--fg);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;font-variant-numeric:tabular-nums}
code.row-val{font-family:ui-monospace,Consolas,monospace;font-size:11.5px}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:color-mix(in srgb,var(--muted) 60%,transparent);flex:none}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}.dot.warn{background:var(--warn)}
.btns{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.btn{appearance:none;border:1px solid var(--border);background:var(--surface);color:var(--fg);border-radius:6px;padding:4px 10px;font-size:11.5px;line-height:16px;cursor:pointer}
.btn:hover{background:var(--surface-hover)}.btn[disabled]{opacity:.55;cursor:default}
.seg{display:flex;gap:2px;padding:2px;border-radius:7px;background:var(--surface);flex:none}
.seg-btn{appearance:none;border:0;background:transparent;color:var(--muted);border-radius:5px;padding:3px 9px;font-size:11.5px;line-height:16px;cursor:pointer;white-space:nowrap}
.seg-btn:hover{color:var(--fg)}.seg-btn[disabled]{opacity:.55;cursor:default}
.seg-btn.active{background:var(--card);color:var(--fg);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.12)}
.switch{appearance:none;border:0;background:transparent;color:inherit;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px;margin:0 -6px;border-radius:8px;cursor:pointer;text-align:left}
.switch:hover{background:var(--surface)}.switch[disabled]{opacity:.55;cursor:default}
.sw-title{font-size:12.5px;line-height:17px;font-weight:500;color:var(--fg)}
.pill{position:relative;width:30px;height:17px;border-radius:999px;background:color-mix(in srgb,var(--fg) 22%,transparent);flex:none;transition:background-color .16s ease}
.pill::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform .16s ease}
.switch[aria-checked="true"] .pill{background:var(--ok)}.switch[aria-checked="true"] .pill::after{transform:translateX(13px)}
.tools-seg{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:4px 0;flex-wrap:wrap;min-width:0}
.tools-seg > div:first-child{flex:1 1 190px;min-width:0}
.ws-wrap{display:flex;flex-direction:column;gap:5px;padding:4px 0;min-width:0}
.ws-row{display:flex;gap:6px;align-items:center;width:100%;min-width:0}
.ws-row > .btn{flex:none;white-space:nowrap}
.ws-input,.sel{flex:1 1 0;min-width:0;width:100%;appearance:none;background:var(--surface);border:1px solid var(--border);color:var(--fg);border-radius:6px;padding:5px 8px;font:12px/16px ui-monospace,Consolas,monospace;outline:none}
.sel{font-family:inherit;flex:0 1 185px;min-width:152px;max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background-color:var(--sel-bg);color:var(--sel-fg);padding-right:22px;background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:calc(100% - 12px) 50%,calc(100% - 7px) 50%;background-size:5px 5px,5px 5px;background-repeat:no-repeat;cursor:pointer}
.sel option,.sel optgroup{background-color:var(--sel-bg);color:var(--sel-fg)}
.ws-row .sel{flex:1 1 120px;min-width:0;max-width:none}
.role-section{display:flex;flex-direction:column;gap:6px;padding-top:8px;margin-top:2px;border-top:1px solid color-mix(in srgb,var(--border) 60%,transparent);min-width:0}
.role-item{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-radius:6px;background:var(--surface);min-width:0;cursor:pointer}
.role-item:hover{background:var(--surface-hover)}
.role-item-text{font-size:12px;color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
.role-item .btn{flex:none;white-space:nowrap;padding:2px 8px}
.role-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.chip-row{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
.chip{appearance:none;border:1px solid var(--border);background:var(--surface);color:var(--muted);border-radius:999px;padding:1px 8px;font-size:11px;line-height:16px;cursor:pointer}
.chip:hover{background:var(--surface-hover);color:var(--fg)}
.prov-title{font-size:11.5px;font-weight:600;color:var(--muted);margin:6px 0 2px}
.model-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:4px 0;border-bottom:1px solid color-mix(in srgb,var(--border) 60%,transparent)}
.model-row:last-child{border-bottom:0}
.model-name{display:flex;align-items:center;gap:8px;min-width:0;flex:1;font-size:12.5px}
.model-name span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ctx-sel{flex:none;width:auto;min-width:86px;max-width:118px;padding:3px 20px 3px 7px;font-size:11px;line-height:15px}
.badge{font-size:11.5px;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.badge.ok{color:var(--ok-fg)}.badge.warn{color:var(--warn-fg)}.badge.bad{color:var(--bad-fg)}
.err{padding:7px 10px;border-radius:8px;background:color-mix(in srgb,var(--bad) 10%,transparent);color:var(--bad-fg);white-space:pre-wrap;word-break:break-word;font-size:12px}
.note{min-height:16px}.note:empty{display:none}
.session-card{display:flex;flex-direction:column;gap:4px;padding:5px 0;border-bottom:1px solid color-mix(in srgb,var(--border) 60%,transparent)}
.session-card:last-child{border-bottom:0}
.session-detail{margin:2px 0 4px;padding:7px 9px;border-radius:6px;background:var(--surface);border:1px solid var(--border);font:11.5px/16px ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:420px;overflow:auto}
</style>
</head>
<body>
<main class="app">
  <header class="topbar">
    <div class="brand">
      <span id="connDot" class="dot ok"></span>
      <h1>供应商模型控制台</h1>
      <span id="permBadge" class="conn">连接中…</span>
    </div>
    <div class="btns">
      <span id="ver" class="muted">v${version}</span>
      <button id="refreshBtn" type="button" class="btn">刷新</button>
    </div>
  </header>
  <div id="globalNote" class="muted note"></div>
  <div class="grid">
    <section class="card">
      <div class="head"><h2>运行概览</h2><span id="modelCountBadge" class="conn">…</span></div>
      <div id="overviewBox" class="muted">读取中…</div>
      <div id="wsBox"></div>
    </section>
    <section class="card">
      <div class="head"><h2>MCP 工具桥接（子智能体与直连可用）</h2></div>
      <div class="muted">勾选后，第三方子智能体和直连模型可直接调用这些外部 MCP 工具。</div>
      <div id="mcpBox" class="muted">读取中…</div>
    </section>
    <section class="card">
      <div class="head"><h2>界面与协作开关</h2></div>
      <div id="mixBox" class="muted">读取中…</div>
    </section>
    <section class="card">
      <div class="head"><h2>外接执行与权限</h2></div>
      <div id="orchBox" class="muted">读取中…</div>
    </section>
    <section class="card card-wide">
      <div class="head">
        <h2>模型状态与测速</h2>
        <div class="btns">
          <button id="probeAllBtn" type="button" class="btn">全部测速</button>
          <button id="resetHealthBtn" type="button" class="btn">重置状态</button>
        </div>
      </div>
      <div id="healthList" class="muted">读取中…</div>
    </section>
    <section class="card card-wide">
      <div class="head"><h2>子智能体协作记录</h2></div>
      <div id="sessionList" class="muted">暂无记录</div>
    </section>
  </div>
</main>
<script>
// Minimal zero-dependency MCP Apps (2026-01-26) postMessage client
class McpAppBridge {
  constructor() {
    this.nextId = 1
    this.pending = new Map()
    this.connected = false
    window.addEventListener('message', ev => this.onMessage(ev))
  }
  post(msg) { window.parent.postMessage(msg, '*') }
  request(method, params = {}, timeoutMs = 120000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('请求超时：' + method))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.post({ jsonrpc: '2.0', id, method, params })
    })
  }
  notify(method, params = {}) { this.post({ jsonrpc: '2.0', method, params }) }
  onMessage(ev) {
    if (window.parent && ev.source && ev.source !== window.parent) return
    const msg = ev.data
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return
    if (msg.id !== undefined && !msg.method) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(msg.id)
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else entry.resolve(msg.result)
      return
    }
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'ping' || msg.method === 'ui/resource-teardown') {
        this.post({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else {
        this.post({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
      }
      return
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params)
    }
  }
  async connect() {
    if (this.connected) return
    const res = await this.request('ui/initialize', {
      protocolVersion: '2026-01-26',
      appCapabilities: {},
      appInfo: { name: 'agy-supplier-models-console', version: '${version}' },
    }, 15000)
    applyHostContext(res?.hostContext)
    this.notify('ui/notifications/initialized', {})
    this.connected = true
  }
  async callTool(name, args = {}) {
    await this.connect()
    const res = await this.request('tools/call', { name, arguments: args })
    if (res?.isError) {
      const txt = res?.content?.[0]?.text || '调用失败'
      throw new Error(txt)
    }
    if (res?.structuredContent !== undefined) return res.structuredContent
    const txt = res?.content?.[0]?.text || '{}'
    try { return JSON.parse(txt) } catch { return { text: txt } }
  }
}

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return
  if (ctx.theme === 'light' || ctx.theme === 'dark') {
    document.documentElement.setAttribute('data-theme', ctx.theme)
    document.documentElement.style.colorScheme = ctx.theme
  }
  const vars = ctx.styles?.variables
  if (vars && typeof vars === 'object') {
    for (const [k, v] of Object.entries(vars)) {
      if (v !== undefined) document.documentElement.style.setProperty(k, String(v))
    }
  }
}

const bridge = new McpAppBridge()
let lastSig = ''
let probing = false
let draftRoleName = ''
let draftRoleRef = ''
const expandedSessions = new Set()
const sessionDetails = new Map()

function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = String(text)
  return n
}
function setNote(msg, isErr = false) {
  const box = document.getElementById('globalNote')
  box.className = isErr ? 'err note' : 'muted note'
  box.textContent = msg || ''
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
function makeSwitch(title, note, checked, onToggle) {
  const btn = el('button', 'switch')
  btn.type = 'button'
  btn.setAttribute('role', 'switch')
  btn.setAttribute('aria-checked', checked ? 'true' : 'false')
  const info = el('span')
  info.append(el('div', 'sw-title', title), el('div', 'muted', note))
  btn.append(info, el('span', 'pill'))
  btn.addEventListener('click', async () => {
    btn.disabled = true
    try { await onToggle(!checked); await tick(true) }
    catch (e) { setNote('更新失败：' + e.message, true) }
    finally { btn.disabled = false }
  })
  return btn
}

async function patchMix(patch) {
  await bridge.callTool('supplier_app_mix', patch)
}

function formatMetricsLine(m, reasoningEffort = '') {
  const eff = String(reasoningEffort || '').trim()
  const hasM = Boolean(m && typeof m === 'object' && (m.tokPerSec > 0 || m.contextTokens > 0 || (m.cacheHitPct !== null && m.cacheHitPct !== undefined)))
  if (!eff && !hasM) return ''
  const fmtK = n => (n >= 1000 ? (n >= 100000 ? Math.round(n / 1000) + 'k' : (n / 1000).toFixed(1) + 'k') : String(n || 0))
  const parts = ['思考 ' + (eff || '默认')]
  if (m?.tokPerSec > 0) parts.push('速度 ' + Number(m.tokPerSec).toFixed(1) + ' tok/s')
  if (m && m.cacheHitPct !== null && m.cacheHitPct !== undefined) parts.push('缓存 ' + Number(m.cacheHitPct).toFixed(1) + '%')
  if (m?.contextTokens > 0 && m?.contextWindow > 0) {
    parts.push('上下文 ' + fmtK(m.contextTokens) + '/' + fmtK(m.contextWindow) + ' (' + Number(m.contextPct || 0).toFixed(1) + '%)')
  }
  return parts.join(' · ')
}

function renderAll(d) {
  document.getElementById('ver').textContent = 'v' + (d.version || '${version}')
  const ep = d.effectivePermissions || {}
  const host = ep.host || {}
  const extAllowed = Boolean(ep.allowExternalPaths)
  const permBadge = document.getElementById('permBadge')
  permBadge.className = 'conn ' + (extAllowed ? 'ok' : '')
  permBadge.textContent = host.isTurbo
    ? (extAllowed ? 'Turbo 全盘' : '仅工作区')
    : (extAllowed ? '允许全盘读写' : '仅工作区')
  document.getElementById('modelCountBadge').textContent = (d.providers || 0) + ' 供应商 / ' + (d.models || 0) + ' 模型'

  const mix = d.mixConfig || {}
  const roleEntriesOverview = Object.entries(mix.teamworkRoles && typeof mix.teamworkRoles === 'object' ? mix.teamworkRoles : {})
  const shortModelName = r => String(r || '').split('::').slice(1).join('::') || String(r || '')
  const roleSummaryText = roleEntriesOverview.length
    ? (roleEntriesOverview.length + ' 个（' + roleEntriesOverview.map(([k]) => k).join('、') + '）')
    : '未预设（自动分配）'
  const roleSummaryTitle = roleEntriesOverview.map(([k, v]) => k + ' → ' + shortModelName(v)).join('；')
  const overview = [
    makeRow('当前工作目录', d.activeWorkspace || '未绑定目录', d.activeWorkspace ? 'ok' : 'warn', d.activeWorkspace || ''),
    makeRow('已挂载外部 MCP', (ep.mcpServers || []).length ? (ep.mcpServers || []).join(', ') : '未启用', (ep.mcpServers || []).length ? 'ok' : ''),
    makeRow('下拉菜单配置项', mix.hideMenuControls ? '已隐藏（仅留模型列表）' : '显示中', mix.hideMenuControls ? 'ok' : ''),
    makeRow('团队角色指认', roleSummaryText, roleEntriesOverview.length ? 'ok' : '', roleSummaryTitle),
  ]
  document.getElementById('overviewBox').replaceChildren(...overview)

  if (!document.activeElement?.classList?.contains('ws-input')) {
    const wsWrap = el('div', 'ws-wrap')
    wsWrap.append(el('div', 'muted', '默认工作目录（未打开项目时用于本地读写与命令）'))
    const wsRow = el('div', 'ws-row')
    const inp = el('input', 'ws-input')
    inp.type = 'text'
    inp.value = mix.defaultWorkspace || ''
    inp.placeholder = '例如 D:/project'
    const saveBtn = el('button', 'btn', '保存')
    saveBtn.type = 'button'
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true
      try { await patchMix({ defaultWorkspace: inp.value.trim() }); setNote('已更新默认工作目录'); await tick(true) }
      catch (e) { setNote('更新失败：' + e.message, true) }
      finally { saveBtn.disabled = false }
    })
    const clearBtn = el('button', 'btn', '清除')
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', async () => {
      clearBtn.disabled = true
      try { inp.value = ''; await patchMix({ defaultWorkspace: '' }); setNote('已清除默认工作目录'); await tick(true) }
      catch (e) { setNote('更新失败：' + e.message, true) }
      finally { clearBtn.disabled = false }
    })
    wsRow.append(inp, saveBtn, clearBtn)
    wsWrap.appendChild(wsRow)
    document.getElementById('wsBox').replaceChildren(wsWrap)
  }

  // MCP Bridge switches
  const availMcp = Array.isArray(d.availableMcpServers) ? d.availableMcpServers : []
  const enabledMcp = new Set(Array.isArray(mix.mcpServers) ? mix.mcpServers : [])
  const mcpNodes = availMcp.length
    ? availMcp.map(srv => {
      const checked = enabledMcp.has(srv.id) || enabledMcp.has(srv.alias)
      return makeSwitch(
        srv.alias + (srv.id !== srv.alias ? ' (' + srv.id + ')' : ''),
        srv.source === 'plugin' ? ('插件 MCP · ' + srv.pluginName) : '全局 MCP',
        checked,
        async nextOn => {
          const next = new Set(Array.isArray(mix.mcpServers) ? mix.mcpServers : [])
          if (nextOn) { next.add(srv.id) } else { next.delete(srv.id); next.delete(srv.alias) }
          await patchMix({ mcpServers: [...next] })
          setNote((nextOn ? '已挂载 MCP：' : '已取消挂载 MCP：') + srv.alias)
        },
      )
    })
    : [el('div', 'muted', '未发现其他已启用的外部 MCP 服务')]
  document.getElementById('mcpBox').replaceChildren(...mcpNodes)

  // Mix & UI switches
  const mixNodes = [
    makeSwitch('隐藏模型下拉菜单配置项', '在左下角模型选择器里只显示外接模型列表，隐藏外接执行/权限/协作开关', Boolean(mix.hideMenuControls), v => patchMix({ hideMenuControls: v })),
    makeSwitch('运行内部工人时自动展开抽屉', '新内部工人启动时自动在主窗口右侧展开实时对话抽屉', Boolean(mix.autoOpenWorkerDrawer), v => patchMix({ autoOpenWorkerDrawer: v })),
    makeSwitch('交叉复核', '复杂任务自动找其他模型并发盲评把关', Boolean(mix.blindReviewMix), v => patchMix({ blindReviewMix: v })),
    makeSwitch('蜂群协作', '开蜂群时自动让外接模型参与分工', Boolean(mix.swarmMix), v => patchMix({ swarmMix: v })),
    makeSwitch('团队协作 (/teamwork)', '开启原生+内部工人混合团队协作，并支持自由指认角色与模型', Boolean(mix.teamworkMix), v => patchMix({ teamworkMix: v })),
  ]
  const toolsRow = el('div', 'tools-seg')
  const toolsLeft = el('div')
  toolsLeft.append(el('div', 'sw-title', '直连操作权限'), el('div', 'muted', '聊天框直选外接模型时允许的操作'))
  const toolsSeg = el('div', 'seg')
  for (const [val, label] of [['off', '仅聊天'], ['web_readonly', '联网只读'], ['full', '联网读写']]) {
    const b = el('button', 'seg-btn' + ((mix.chatToolsMode || 'web_readonly') === val ? ' active' : ''), label)
    b.type = 'button'
    b.addEventListener('click', async () => {
      b.disabled = true
      try { await patchMix({ chatToolsMode: val }); await tick(true) }
      catch (e) { setNote('更新失败：' + e.message, true) }
      finally { b.disabled = false }
    })
    toolsSeg.appendChild(b)
  }
  toolsRow.append(toolsLeft, toolsSeg)
  mixNodes.push(toolsRow)

  const curTurns = Number(mix.maxChatToolTurns) === -1 ? -1 : (Number(mix.maxChatToolTurns) || 30)
  const turnsRow = el('div', 'tools-seg')
  const turnsLeft = el('div')
  turnsLeft.append(el('div', 'sw-title', '工具轮次上限（直连与子工人）'), el('div', 'muted', '单次直连与内部子工人默认最大工具调用轮数'))
  const turnsSeg = el('div', 'seg')
  for (const n of [15, 30, 60, 100, -1]) {
    const b = el('button', 'seg-btn' + (curTurns === n ? ' active' : ''), n === -1 ? '不限' : String(n))
    b.type = 'button'
    b.addEventListener('click', async () => {
      b.disabled = true
      try { await patchMix({ maxChatToolTurns: n }); await tick(true) }
      catch (e) { setNote('更新失败：' + e.message, true) }
      finally { b.disabled = false }
    })
    turnsSeg.appendChild(b)
  }
  turnsRow.append(turnsLeft, turnsSeg)
  mixNodes.push(turnsRow)
  document.getElementById('mixBox').replaceChildren(...mixNodes)

  // Orchestrator & Permissions
  const orchNodes = []
  const execRow = el('div', 'tools-seg')
  const execLeft = el('div')
  execLeft.append(el('div', 'sw-title', '外接执行（全局自动委派）'), el('div', 'muted', '推荐保持关闭，由 Neon 大脑按需 + Jev 定档派发'))
  const sel = el('select', 'sel')
  const optOff = el('option', '', '关闭（手动/按需调用）')
  optOff.value = ''
  sel.appendChild(optOff)
  for (const p of (d.catalog || [])) {
    for (const m of (p.models || [])) {
      const opt = el('option', '', p.name + ' / ' + m.model)
      opt.value = m.ref
      sel.appendChild(opt)
    }
  }
  sel.value = mix.orchestratorExecutor || ''
  sel.addEventListener('change', async () => {
    sel.disabled = true
    try { await patchMix({ orchestratorExecutor: sel.value, orchestratorExecutorReasoning: '' }); await tick(true) }
    catch (e) { setNote('更新失败：' + e.message, true) }
    finally { sel.disabled = false }
  })
  execRow.append(execLeft, sel)
  orchNodes.push(execRow)
  orchNodes.push(
    makeSwitch('跟随主会话权限 (Turbo 全盘)', '主会话开启 Turbo 时允许第三方模型全盘读写（仍保护敏感凭据）', mix.followHostPermissions !== false, v => patchMix({ followHostPermissions: v })),
    makeSwitch('并发写任务隔离 Worktree', '多工人并行改代码时自动创建独立 git worktree 避免冲突', mix.orchestratorWorktree !== false, v => patchMix({ orchestratorWorktree: v })),
  )
  // Teamwork Lead & Role Assignment
  const leadRow = el('div', 'tools-seg')
  const leadLeft = el('div')
  leadLeft.append(el('div', 'sw-title', '团队默认总管 (/teamwork Lead)'), el('div', 'muted', '直连聊天框输入 /teamwork 时的默认总管（可被 [lead=...] 覆盖）'))
  const leadSel = el('select', 'sel')
  const leadAuto = el('option', '', '跟随当前选中模型')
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
    try { await patchMix({ teamworkLead: leadSel.value }); await tick(true) }
    catch (e) { setNote('更新失败：' + e.message, true) }
    finally { leadSel.disabled = false }
  })
  leadRow.append(leadLeft, leadSel)
  orchNodes.push(leadRow)

  const curRoles = mix.teamworkRoles && typeof mix.teamworkRoles === 'object' ? mix.teamworkRoles : {}
  const roleEntries = Object.entries(curRoles)
  const shortModel = r => String(r || '').split('::').slice(1).join('::') || String(r || '')

  const roleBox = el('div', 'role-section')
  const roleHead = el('div', 'role-head')
  roleHead.append(
    el('div', 'sw-title', '团队角色自由指认（按角色自动选模型）'),
    el('span', 'conn' + (roleEntries.length ? ' ok' : ''), roleEntries.length ? ('已指认 ' + roleEntries.length + ' 个') : '暂未指认'),
  )
  roleBox.append(
    roleHead,
    el('div', 'muted', '点下方快捷角色或自定义名称后点「指认」保存；点已有条可快速改派模型'),
  )
  for (const [roleName, roleRef] of roleEntries) {
    const rRow = el('div', 'role-item')
    rRow.title = '点击回填以修改模型：' + roleName + ' → ' + roleRef
    const rText = el('span', 'role-item-text', roleName + ' → ' + shortModel(roleRef))
    rRow.append(rText)
    rRow.addEventListener('click', ev => {
      if (ev.target?.tagName === 'BUTTON') return
      draftRoleName = roleName
      draftRoleRef = roleRef
      roleInp.value = roleName
      if ([...roleSel.options].some(o => o.value === roleRef)) roleSel.value = roleRef
      roleSel.focus()
    })
    const delBtn = el('button', 'btn', '移除')
    delBtn.type = 'button'
    delBtn.addEventListener('click', async ev => {
      ev.stopPropagation()
      delBtn.disabled = true
      const nextRoles = { ...curRoles }
      delete nextRoles[roleName]
      try { await patchMix({ teamworkRoles: nextRoles }); setNote('已移除角色指认：' + roleName); await tick(true) }
      catch (e) { setNote('更新失败：' + e.message, true) }
      finally { delBtn.disabled = false }
    })
    rRow.appendChild(delBtn)
    roleBox.appendChild(rRow)
  }
  const chipRow = el('div', 'chip-row')
  for (const presetRole of ['前端', '后端', '测试', '审查', '调研']) {
    const chip = el('button', 'chip', '+ ' + presetRole)
    chip.type = 'button'
    chip.addEventListener('click', () => {
      draftRoleName = presetRole
      roleInp.value = presetRole
      if (curRoles[presetRole] && [...roleSel.options].some(o => o.value === curRoles[presetRole])) {
        draftRoleRef = curRoles[presetRole]
        roleSel.value = draftRoleRef
      }
      roleInp.focus()
    })
    chipRow.appendChild(chip)
  }
  roleBox.appendChild(chipRow)

  const addRoleRow = el('div', 'ws-row')
  const roleInp = el('input', 'ws-input team-role-input')
  roleInp.type = 'text'
  roleInp.placeholder = '角色名（如 后端）'
  roleInp.value = draftRoleName
  roleInp.style.flex = '0 1 124px'
  roleInp.style.minWidth = '86px'
  roleInp.addEventListener('input', () => { draftRoleName = roleInp.value })
  const roleSel = el('select', 'sel team-role-select')
  for (const p of (d.catalog || [])) {
    for (const m of (p.models || [])) {
      const opt = el('option', '', p.name + ' / ' + m.model)
      opt.value = m.ref
      roleSel.appendChild(opt)
    }
  }
  if (draftRoleRef && [...roleSel.options].some(o => o.value === draftRoleRef)) {
    roleSel.value = draftRoleRef
  }
  roleSel.addEventListener('change', () => { draftRoleRef = roleSel.value })
  const addRoleBtn = el('button', 'btn', '指认')
  addRoleBtn.type = 'button'
  const commitRole = async () => {
    const rk = roleInp.value.trim()
    const rv = roleSel.value
    if (!rk || !rv) { setNote('请先填写角色名并选择模型', true); roleInp.focus(); return }
    addRoleBtn.disabled = true
    try {
      await patchMix({ teamworkRoles: { ...curRoles, [rk]: rv } })
      draftRoleName = ''
      draftRoleRef = rv
      roleInp.value = ''
      roleInp.blur()
      setNote('已指认角色：' + rk + ' → ' + shortModel(rv))
      await tick(true)
    } catch (e) { setNote('更新失败：' + e.message, true) }
    finally { addRoleBtn.disabled = false }
  }
  addRoleBtn.addEventListener('click', commitRole)
  roleInp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') {
      ev.preventDefault()
      commitRole()
    }
  })
  addRoleRow.append(roleInp, roleSel, addRoleBtn)
  roleBox.appendChild(addRoleRow)
  orchNodes.push(roleBox)

  // Dual-Layer Advisor Strategy (ask_advisor + ask_main_agent)
  const advBox = el('div', 'role-section')
  advBox.setAttribute('data-advisor-section', 'true')
  const advEnabled = mix.advisorEnabled !== false
  const askMainEnabled = mix.enableAskMain !== false
  const roleFallbackAdv = curRoles['顾问'] || curRoles.advisor || curRoles.Advisor || ''
  const effectiveAdvRef = advEnabled ? (mix.advisorRef || roleFallbackAdv) : ''
  const curAdvMax = mix.advisorMaxUses !== undefined && mix.advisorMaxUses !== null && Number.isFinite(Number(mix.advisorMaxUses))
    ? Math.max(0, Math.min(10, Math.floor(Number(mix.advisorMaxUses))))
    : 3
  const advHead = el('div', 'role-head')
  const advSourceTag = !advEnabled
    ? '默认关闭'
    : (mix.advisorRef
      ? (roleFallbackAdv && mix.advisorRef !== roleFallbackAdv ? '独立覆盖「顾问」角色' : '独立指定')
      : (roleFallbackAdv ? '跟随「顾问」角色' : '未指认'))
  const advStatusText = effectiveAdvRef && curAdvMax > 0
    ? ('已启用 · ' + shortModel(effectiveAdvRef) + '（' + advSourceTag + '）· ≤' + curAdvMax + '次')
    : (askMainEnabled ? ('仅主代理求助（' + advSourceTag + '）') : '已关闭')
  advHead.append(
    el('div', 'sw-title', '双层顾问策略（子代理主动求助）'),
    el('span', 'conn' + ((effectiveAdvRef && curAdvMax > 0) || askMainEnabled ? ' ok' : ''), advStatusText),
  )
  advBox.append(
    advHead,
    el('div', 'muted', '子代理遇架构决策、排障卡壳或交卷复核可先问强第三方顾问，遇硬阻塞/需求歧义可挂起求助主代理'),
    makeSwitch('默认启用第三方顾问 (ask_advisor)', '关闭时默认不自动挂载顾问；显式传参仍可按需覆盖', advEnabled, v => patchMix({ advisorEnabled: v })),
  )

  const advModelRow = el('div', 'tools-seg')
  const advModelLeft = el('div')
  const advModelHint = mix.advisorRef && roleFallbackAdv && mix.advisorRef !== roleFallbackAdv
    ? ('当前为独立覆盖，已优先于上方「顾问」角色（' + shortModel(roleFallbackAdv) + '）；选首项可恢复跟随')
    : (roleFallbackAdv ? ('留空时自动跟随「顾问」角色（当前：' + shortModel(roleFallbackAdv) + '）') : '留空时自动跟随上方「顾问」角色指认')
  advModelLeft.append(
    el('div', 'sw-title', '默认顾问模型'),
    el('div', 'muted', advModelHint),
  )
  const advModelSel = el('select', 'sel advisor-select')
  const advFollowOpt = el('option', '', roleFallbackAdv ? ('跟随「顾问」角色 (' + shortModel(roleFallbackAdv) + ')') : '跟随「顾问」角色（未指认）')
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
    try { await patchMix({ advisorRef: advModelSel.value }); setNote('已更新默认顾问模型'); await tick(true) }
    catch (e) { setNote('更新失败：' + e.message, true) }
    finally { advModelSel.disabled = !advEnabled }
  })
  advModelRow.append(advModelLeft, advModelSel)
  advBox.appendChild(advModelRow)

  const advEffRow = el('div', 'tools-seg')
  const advEffLeft = el('div')
  advEffLeft.append(el('div', 'sw-title', '顾问思考强度'), el('div', 'muted', '调用第三方顾问模型时使用的推理深度'))
  const advEffSel = el('select', 'sel advisor-select')
  for (const [val, label] of [['', '默认 (high)'], ['minimal', 'minimal'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']]) {
    const opt = el('option', '', label)
    opt.value = val
    advEffSel.appendChild(opt)
  }
  advEffSel.value = mix.advisorReasoning || ''
  advEffSel.disabled = !advEnabled
  advEffSel.addEventListener('change', async () => {
    advEffSel.disabled = true
    try { await patchMix({ advisorReasoning: advEffSel.value }); await tick(true) }
    catch (e) { setNote('更新失败：' + e.message, true) }
    finally { advEffSel.disabled = !advEnabled }
  })
  advEffRow.append(advEffLeft, advEffSel)
  advBox.appendChild(advEffRow)

  const advMaxRow = el('div', 'tools-seg')
  const advMaxLeft = el('div')
  advMaxLeft.append(el('div', 'sw-title', '单任务顾问咨询上限'), el('div', 'muted', '每个子代理任务最多主动调用 ask_advisor 的次数'))
  const advMaxSeg = el('div', 'seg')
  for (const n of [1, 2, 3, 5, 10]) {
    const b = el('button', 'seg-btn' + (curAdvMax === n ? ' active' : ''), n + '次')
    b.type = 'button'
    b.disabled = !advEnabled
    b.addEventListener('click', async () => {
      b.disabled = true
      try { await patchMix({ advisorMaxUses: n }); await tick(true) }
      catch (e) { setNote('更新失败：' + e.message, true) }
      finally { b.disabled = !advEnabled }
    })
    advMaxSeg.appendChild(b)
  }
  advMaxRow.append(advMaxLeft, advMaxSeg)
  advBox.appendChild(advMaxRow)

  advBox.appendChild(
    makeSwitch('允许求助主代理 (ask_main_agent)', '子代理遇需求歧义、关键拍板或硬阻塞时挂起并唤醒主代理答复续跑', askMainEnabled, v => patchMix({ enableAskMain: v })),
  )
  orchNodes.push(advBox)

  const ae = document.activeElement
  const editingRole = ae?.classList?.contains?.('team-role-input') || ae?.classList?.contains?.('team-role-select') || ae?.classList?.contains?.('advisor-select')
  if (!editingRole) {
    document.getElementById('orchBox').replaceChildren(...orchNodes)
  }

  // Health list
  const health = d.health || {}
  const curCtxMap = mix.contextWindows && typeof mix.contextWindows === 'object' ? mix.contextWindows : {}
  const fmtCtx = n => {
    const num = Number(n) || 0
    if (num >= 1_000_000) return (num % 1_000_000 === 0 ? (num / 1_000_000) : (num / 1_000_000).toFixed(1)) + 'M'
    if (num >= 1000) return Math.round(num / 1000) + 'k'
    return String(num || '128k')
  }
  const CTX_OPTIONS = [
    ['', '默认'],
    ['131072', '128k'],
    ['204800', '200k'],
    ['262144', '256k'],
    ['524288', '512k'],
    ['1000000', '1M'],
    ['2000000', '2M'],
  ]
  const now = Date.now()
  const fmtCooldown = until => {
    const rem = Math.max(0, (Number(until) || 0) - now)
    if (rem <= 0) return ''
    const dt = new Date(until)
    const hhmm = String(dt.getHours()).padStart(2, '0') + ':' + String(dt.getMinutes()).padStart(2, '0')
    if (rem >= 3600_000) return '冷却 ' + (rem / 3600_000).toFixed(1) + 'h (' + hhmm + ')'
    return '冷却 ' + Math.max(1, Math.ceil(rem / 60000)) + 'm'
  }
  const quotaGroups = health.__quotaGroups && typeof health.__quotaGroups === 'object' ? health.__quotaGroups : {}
  const hNodes = []
  if (d.telemetry?.totals?.tasks > 0) {
    const tt = d.telemetry.totals
    const totTok = (tt.inputTokens || 0) + (tt.outputTokens || 0)
    const totMin = Math.round((tt.durationMs || 0) / 6000) / 10
    hNodes.push(el('div', 'muted', '历史任务统计：共 ' + tt.tasks + ' 单 · 完成率 ' + tt.completionRatePct + '% · 累计 ' + fmtCtx(totTok) + ' tok · 耗时 ' + totMin + 'm'))
  }
  for (const p of (d.catalog || [])) {
    hNodes.push(el('div', 'prov-title', p.name + ' [' + p.protocol + ']'))
    for (const m of (p.models || [])) {
      const ref = m.ref
      const h = health[ref]
      const gKey = String(m.model || '').toLowerCase().startsWith('codex/') ? (p.id + '::codex') : (h?.quotaGroup || '')
      const gUntil = gKey && quotaGroups[gKey]?.cooldownUntil > now ? quotaGroups[gKey].cooldownUntil : 0
      const effUntil = Math.max(Number(h?.cooldownUntil) || 0, gUntil)
      const cooling = effUntil > now
      const dotCls = cooling ? 'warn' : (h?.status === 'ok' ? 'ok' : (h?.status === 'error' ? 'bad' : ''))
      const statsHint = h?.taskStats?.total > 0
        ? (' · ' + Math.round((h.taskStats.completed / h.taskStats.total) * 100) + '%(' + h.taskStats.total + ')')
        : ''
      const statusText = cooling
        ? fmtCooldown(effUntil)
        : (h?.ewmaMs ? (h.ewmaMs + 'ms' + statsHint) : (h?.status === 'error' ? '失败' : '未测'))
      const row = el('div', 'model-row')
      const left = el('div', 'model-name')
      left.append(el('span', 'dot ' + dotCls), el('span', '', m.model))
      if (gUntil > now && quotaGroups[gKey]?.sourceRef && quotaGroups[gKey].sourceRef !== ref) {
        row.title = '共享额度组冷却（由 ' + quotaGroups[gKey].sourceRef + ' 触发）'
      } else if (h?.lastError) {
        row.title = h.lastError
      }
      const right = el('div', 'btns')
      const ctxSel = el('select', 'sel ctx-sel')
      ctxSel.title = '设置该模型的上下文窗口（同步影响直连与子工人的压缩上限）'
      const curOv = curCtxMap[ref] ? String(curCtxMap[ref]) : ''
      const effLabel = fmtCtx(m.contextWindow || 128000)
      for (const [val, label] of CTX_OPTIONS) {
        const opt = el('option', '', val === '' ? ('自动 (' + effLabel + ')') : label)
        opt.value = val
        ctxSel.appendChild(opt)
      }
      if (curOv && !CTX_OPTIONS.some(([v]) => v === curOv)) {
        const customOpt = el('option', '', fmtCtx(curOv))
        customOpt.value = curOv
        ctxSel.appendChild(customOpt)
      }
      ctxSel.value = curOv
      ctxSel.addEventListener('change', async () => {
        ctxSel.disabled = true
        const nextMap = { ...curCtxMap }
        if (ctxSel.value) nextMap[ref] = Number(ctxSel.value)
        else delete nextMap[ref]
        try {
          await patchMix({ contextWindows: nextMap })
          setNote('已更新上下文窗口：' + m.model + ' → ' + (ctxSel.value ? fmtCtx(ctxSel.value) : '自动'))
          await tick(true)
        } catch (e) { setNote('更新失败：' + e.message, true) }
        finally { ctxSel.disabled = false }
      })
      right.appendChild(ctxSel)
      right.appendChild(el('span', 'badge ' + dotCls, statusText))
      const pBtn = el('button', 'btn', '测速')
      pBtn.type = 'button'
      pBtn.addEventListener('click', async () => {
        pBtn.disabled = true
        pBtn.textContent = '测速中'
        try {
          const r = await bridge.callTool('supplier_app_probe', { ref })
          const detCtx = r?.results?.[0]?.detectedContextWindow
          if (detCtx) setNote('测速完成：' + m.model + '（上游报告上下文 ' + fmtCtx(detCtx) + '）')
          await tick(true)
        }
        catch (e) { setNote('测速失败：' + e.message, true) }
        finally { pBtn.disabled = false; pBtn.textContent = '测速' }
      })
      right.appendChild(pBtn)
      row.append(left, right)
      hNodes.push(row)
    }
  }
  document.getElementById('healthList').replaceChildren(...(hNodes.length ? hNodes : [el('div', 'muted', '暂无外接模型')]))

  // Sessions
  const sessions = Array.isArray(d.sessions) ? d.sessions : []
  if (!sessions.length) {
    document.getElementById('sessionList').replaceChildren(el('div', 'muted', '暂无记录'))
    return
  }
  const sNodes = sessions.slice(0, 10).map(s => {
    const card = el('div', 'session-card')
    const dotCls = s.status === 'completed' ? 'ok' : ((s.status === 'error' || s.status === 'cancelled' || s.status === 'incomplete') ? 'bad' : 'warn')
    const turnStr = '第 ' + (s.modelTurns || s.currentTurn || 1) + '/' + (s.maxTurns === -1 ? '∞' : (s.maxTurns || 30)) + ' 轮'
    const toolStr = (s.toolCalls || 0) + '工具'
    let desc = (s.status === 'running' || s.status === 'summarizing' || s.status === 'queued')
      ? ((s.status === 'summarizing' ? '总结中' : (s.status === 'queued' ? '排队中' : '运行中')) + ' · ' + turnStr + ' · ' + toolStr + (s.livePhase ? ' · ' + s.livePhase : (s.lastTool ? ' · ' + s.lastTool : '')))
      : (s.status + ' · ' + turnStr + ' · ' + toolStr + ' · 改' + ((s.filesModified || []).length) + '文件')
    if (s.reasoningEffort) desc += ' · 思考 ' + s.reasoningEffort
    if (s.isolated) desc += ' · ' + (s.worktreeStatus || 'worktree')
    const label = (s.role ? s.role + ' · ' : '') + (s.ref || s.sessionId)
    const row = makeRow(label, desc, dotCls, s.sessionId)
    const actions = el('div', 'btns')
    if (s.status === 'running') {
      const cancelBtn = el('button', 'btn', '停止')
      cancelBtn.type = 'button'
      cancelBtn.addEventListener('click', async () => {
        cancelBtn.disabled = true
        try { await bridge.callTool('app_session_cancel', { sessionId: s.sessionId }); setNote('已发送停止指令'); await tick(true) }
        catch (e) { setNote('停止失败：' + e.message, true) }
        finally { cancelBtn.disabled = false }
      })
      actions.appendChild(cancelBtn)
    }
    const detBtn = el('button', 'btn', expandedSessions.has(s.sessionId) ? '收起' : '详情')
    detBtn.type = 'button'
    detBtn.addEventListener('click', async () => {
      if (expandedSessions.has(s.sessionId)) {
        expandedSessions.delete(s.sessionId)
        renderAll(d)
        return
      }
      detBtn.disabled = true
      try {
        const res = await bridge.callTool('app_session_detail', { sessionId: s.sessionId })
        if (res?.session) sessionDetails.set(s.sessionId, res.session)
        expandedSessions.add(s.sessionId)
        renderAll(d)
      } catch (e) {
        setNote('加载详情失败：' + e.message, true)
      } finally {
        detBtn.disabled = false
      }
    })
    actions.appendChild(detBtn)
    if (s.isolated && s.status !== 'running' && !['merged_cleaned', 'discarded'].includes(s.worktreeStatus)) {
      if (s.status === 'completed') {
        const mergeBtn = el('button', 'btn', '合入')
        mergeBtn.type = 'button'
        mergeBtn.addEventListener('click', async () => {
          mergeBtn.disabled = true
          try {
            const res = await bridge.callTool('app_session_merge', { sessionId: s.sessionId })
            setNote(res.ok ? '已合入主工作区并清理 worktree' : (res.error || '合入冲突'), !res.ok)
            await tick(true)
          } catch (e) { setNote('合入失败：' + e.message, true) }
          finally { mergeBtn.disabled = false }
        })
        actions.appendChild(mergeBtn)
      }
      const discBtn = el('button', 'btn', '丢弃')
      discBtn.type = 'button'
      discBtn.addEventListener('click', async () => {
        discBtn.disabled = true
        try { await bridge.callTool('app_session_discard', { sessionId: s.sessionId }); await tick(true) }
        catch (e) { setNote('丢弃失败：' + e.message, true) }
        finally { discBtn.disabled = false }
      })
      actions.appendChild(discBtn)
    }
    row.appendChild(actions)
    card.appendChild(row)
    if (expandedSessions.has(s.sessionId)) {
      const det = sessionDetails.get(s.sessionId)
      const lines = []
      const metricsLine = formatMetricsLine(det?.metrics || s.metrics, det?.reasoningEffort || s.reasoningEffort || '')
      if (metricsLine) lines.push('遥测: ' + metricsLine)
      if (det?.mcpServers?.length) lines.push('MCP: ' + det.mcpServers.join(', '))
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
        if (det.live.activeTools?.length) {
          liveParts.push('[进行中工具]\\n' + det.live.activeTools.map(t => t.name + ' [' + t.status + '] ' + (t.summary || t.args || '')).join('\\n'))
        }
        lines.push(liveParts.join('\\n\\n'))
      }
      if (!lines.length) lines.push('暂无输出内容')
      card.appendChild(el('pre', 'session-detail', lines.join('\\n\\n')))
    }
    return card
  })
  document.getElementById('sessionList').replaceChildren(...sNodes)
}

async function refreshExpandedDetails(sessions) {
  let updated = false
  const byId = new Map((Array.isArray(sessions) ? sessions : []).map(s => [s.sessionId, s]))
  for (const sid of [...expandedSessions]) {
    const summary = byId.get(sid)
    const cached = sessionDetails.get(sid)
    if (!summary) continue
    if (summary.status === 'running' || !cached || Number(cached.updatedAt || 0) !== Number(summary.updatedAt || 0)) {
      try {
        const res = await bridge.callTool('app_session_detail', { sessionId: sid })
        if (res?.session) {
          sessionDetails.set(sid, res.session)
          updated = true
        }
      } catch {}
    }
  }
  return updated
}

async function tick(force = false) {
  try {
    const d = await bridge.callTool('supplier_app_status', {})
    const detailUpdated = expandedSessions.size > 0 ? await refreshExpandedDetails(d.sessions) : false
    const sig = JSON.stringify([d.version, d.activeWorkspace, d.mixConfig, d.effectivePermissions, d.availableMcpServers, d.catalog, d.health, d.sessions])
    if (!force && !detailUpdated && sig === lastSig) return
    lastSig = sig
    document.getElementById('connDot').className = 'dot ok'
    renderAll(d)
  } catch (e) {
    document.getElementById('connDot').className = 'dot bad'
    setNote('读取状态失败：' + (e?.message || e), true)
  }
}

document.getElementById('refreshBtn').addEventListener('click', () => void tick(true))
document.getElementById('probeAllBtn').addEventListener('click', async () => {
  if (probing) return
  probing = true
  const btn = document.getElementById('probeAllBtn')
  btn.disabled = true
  setNote('正在全部测速…')
  try {
    const res = await bridge.callTool('supplier_app_probe', {})
    const okN = (res.results || []).filter(r => r.ok).length
    setNote('测速完成：' + okN + '/' + (res.results || []).length + ' 可用')
    await tick(true)
  } catch (e) { setNote('测速失败：' + e.message, true) }
  finally { probing = false; btn.disabled = false }
})
document.getElementById('resetHealthBtn').addEventListener('click', async () => {
  try {
    await bridge.callTool('app_health_reset', {})
    setNote('已重置全部模型状态')
    await tick(true)
  } catch (e) { setNote('重置失败：' + e.message, true) }
})

tick(true)
setInterval(() => { if (!document.hidden) void tick(false) }, 1500)
</script>
</body>
</html>`
}
