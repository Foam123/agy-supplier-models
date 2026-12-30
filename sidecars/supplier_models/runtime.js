(({ locale, setting, t, diagnostic, runtimeHash = '' }) => {
  const VERSION = '1.9.4'
  if (globalThis.__agySupplier?.version === VERSION && globalThis.__agySupplier.locale === locale && globalThis.__agySupplier.localeSetting === setting && (!runtimeHash || globalThis.__agySupplier.runtimeHash === runtimeHash)) { globalThis.__agySupplier.ping?.(); return 'already-installed' }
  globalThis.__agySupplier?.dispose?.()

  const MIX_KEY = 'agySupplierMixConfig'
  const LAST_SELECTION_KEY = 'agySupplierLastSelection'
  const MAX_ATTACH_IMAGES = 4
  const MAX_ATTACH_IMAGE_BYTES = 4 * 1024 * 1024
  const MAX_CONCURRENT_REQUESTS = 5
  const CHAT_TOOLS = [
    { value: 'off', label: t("仅聊天"), hint: t("纯文字对话，不联网不读文件") },
    { value: 'web_readonly', label: t("联网只读"), hint: t("允许联网搜索并读取当前目录文件") },
    { value: 'full', label: t("联网读写"), hint: t("允许联网、读写文件并执行命令") },
  ]
  const DEFAULT_EFFORT_KEYS = ['low', 'medium', 'high', 'xhigh']
  const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  const EFFORT_CATALOG = {
    '': { value: '', label: t("默认"), hint: t("按模型默认设置") },
    off: { value: 'off', label: t("关闭") },
    none: { value: 'none', label: t("无") },
    minimal: { value: 'minimal', label: t("极低") },
    low: { value: 'low', label: t("低") },
    medium: { value: 'medium', label: t("中") },
    high: { value: 'high', label: t("高") },
    xhigh: { value: 'xhigh', label: t("极高") },
    max: { value: 'max', label: t("最高") },
    ultra: { value: 'ultra', label: t("超高") },
    persistent: { value: 'persistent', label: t("持续") },
  }

  const state = {
    version: VERSION,
    catalog: [],
    selected: null,
    reasoning: '',
    pendingReasoning: null,
    mixConfig: { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly' },
    pending: new Set(),
    requestConversations: new Map(),
    liveTurns: new Map(),
    remoteRunningDirect: [],
    lastRunningBroadcastSig: '',
    stopTimers: new Map(),
    watchdogs: new Map(),
    observers: [],
    timer: null,
    landingTimer: null,
    observerTimer: null,
    lastConversationId: '',
    lastSyncedWorkspace: '',
    hydratedConvs: new Set(),
    historySyncTimers: new Map(),
    historyIdsCache: new Map(),
    uiState: { lastSelection: '', selections: {}, reasoning: {} },
    bridgeReady: false,
    creating: false,
    openSubmenu: null,
    submenuCloseTimer: null,
    effortPopoverOpen: false,
    nativeCountCache: new Map(),
    nativeCountInflight: new Set(),
    lastDomNativeCount: new Map(),
    workerSessions: [],
    workerDrawerOpen: false,
    workerActiveId: '',
    workerDetail: null,
    workerDetailSig: '',
    workerOverviewOpen: true,
    workerScope: 'current',
    workerPillDismissedAt: 0,
    workerAutoScroll: true,
    workerOpenDetails: new Set(),
    workerPatchPreviews: new Map(),
    workerDrafts: new Map(),
    workerDrawerWidth: 0,
    seenRunningWorkerIds: new Set(),
    workerSessionsBootstrapped: false,
    liveMetricsByConv: new Map(),
    telemetryPopover: null,
    telemetrySamplesByConv: new Map(),
    bridgeWaiters: new Map(),
    lastLandingCreate: null,
    hasLsApi: false,
  }

  const conversationId = () => {
    const match = location.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/)
    return match ? match[1] : location.pathname
  }
  const isLandingRoute = (convId = conversationId()) => {
    if (hasConversationView()) return false
    const p = String(location.pathname || '')
    if (/\/c\/([a-zA-Z0-9_-]+)/.test(p)) return false
    return convId === '/' || convId === '' || /^\/(?:new|home)?\/?$/i.test(String(convId || ''))
  }
  const selectionKeyFor = (convId = conversationId()) => `agySupplierSelection:${convId}`
  const historyKeyFor = (convId = conversationId()) => `agySupplierHistory:${convId}`
  const selectionKey = () => selectionKeyFor(conversationId())
  const historyKey = () => historyKeyFor(conversationId())
  const reasoningKey = ref => `agySupplierReasoning:${ref}`
  const findComposer = anchor => (
    anchor?.closest?.('[data-testid="agent-input-box"], .surface-composer-card')
    || document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"]')
    || document.querySelector('[data-testid="agent-input-box"]')
    || document.querySelector('[data-testid="conversation-view"] .surface-composer-card')
    || document.querySelector('.surface-composer-card')
  )
  const findTrigger = anchor => (
    findComposer(anchor)?.querySelector?.('[data-testid="model-selector-trigger"]')
    || document.querySelector('[data-testid="model-selector-trigger"]')
  )
  const findEditor = anchor => {
    const c = findComposer(anchor)
    return c?.querySelector?.('[contenteditable="true"][data-lexical-editor="true"]')
      || c?.querySelector?.('[contenteditable="true"]')
      || c?.querySelector?.('textarea')
      || null
  }
  const readEditorText = editor => {
    if (!editor) return ''
    if (String(editor.tagName || '').toUpperCase() === 'TEXTAREA') return String(editor.value || '')
    return String(editor.innerText || editor.textContent || '')
  }
  const hasConversationView = () => Boolean(document.querySelector('[data-testid="conversation-view"]'))
  const allModels = () => state.catalog.flatMap(p => (p.models || []).map(m => ({ ...m, providerId: p.id, providerName: p.name })))
  const modelByRef = ref => allModels().find(m => m.ref === ref) || null
  const effortLabel = value => EFFORT_CATALOG[value || '']?.label || t("默认")
  const effortsForModel = model => {
    if (!model) return [EFFORT_CATALOG[''], ...DEFAULT_EFFORT_KEYS.map(k => EFFORT_CATALOG[k])]
    const raw = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : DEFAULT_EFFORT_KEYS
    const keys = EFFORT_ORDER.filter(k => raw.includes(k))
    if (!keys.length) return []
    return [EFFORT_CATALOG[''], ...keys.map(k => EFFORT_CATALOG[k])]
  }
  const effortsForModels = models => {
    const list = Array.isArray(models) ? models : []
    if (!list.length) return []
    if (list.length === 1) return effortsForModel(list[0])
    const union = new Set()
    for (const m of list) {
      for (const opt of effortsForModel(m)) {
        if (opt.value) union.add(opt.value)
      }
    }
    if (!union.size) return []
    return [EFFORT_CATALOG[''], ...EFFORT_ORDER.filter(k => union.has(k)).map(k => EFFORT_CATALOG[k])]
  }
  const effortsForProvider = provider => effortsForModels(provider?.models)
  const normalizeEffortForModel = (value, model) => {
    const v = String(value || '')
    if (!v) return ''
    if (!model) return Object.prototype.hasOwnProperty.call(EFFORT_CATALOG, v) ? v : ''
    const opts = effortsForModel(model)
    return opts.some(o => o.value === v) ? v : ''
  }
  const formatSeconds = ms => {
    const sec = Math.max(0.1, Number(ms || 0) / 1000)
    return sec >= 10 ? `${Math.round(sec)}s` : `${sec.toFixed(1)}s`
  }
  const safeEscape = s => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') ? CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&')

  function fiberValue(anchor, predicate) {
    const fiber = anchor?.[Object.keys(anchor).find(key => key.startsWith('__reactFiber$'))]
    for (let node = fiber; node; node = node.return) {
      const value = node.tag === 10 ? node.memoizedProps?.value : undefined
      if (value && predicate(value)) return value
    }
    return null
  }
  function fiberFallbackAnchor(anchor) {
    return anchor || findComposer() || document.querySelector('#root')?.firstElementChild || document.body?.firstElementChild
  }
  function nativeService(anchor) {
    const fromFiber = fiberValue(fiberFallbackAnchor(anchor), value => typeof value.startCascade === 'function' && typeof value.sendUserCascadeMessage === 'function')
    if (fromFiber) return fromFiber
    try {
      const fromAdapter = globalThis.__agyNativeAdapter?.service?.()
      if (typeof fromAdapter?.startCascade === 'function') return fromAdapter
    } catch {}
    return null
  }
  function nativeRouter(anchor) {
    const fromFiber = fiberValue(fiberFallbackAnchor(anchor), value => typeof value.navigate === 'function' && typeof value.buildRouteTree === 'function')
    if (fromFiber) return fromFiber
    try {
      const fromAdapter = globalThis.__agyNativeAdapter?.router?.()
      if (typeof fromAdapter?.navigate === 'function') return fromAdapter
    } catch {}
    return null
  }
  function nativeConversationService(anchor) {
    return fiberValue(fiberFallbackAnchor(anchor), value => typeof value?.createConversation === 'function')
  }
  function canCreateConversation(anchor) {
    return Boolean((nativeConversationService(anchor)?.createConversation || nativeService(anchor)?.startCascade) && nativeRouter(anchor)?.navigate)
  }

  function clearLandingStatus() {
    if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
    document.querySelectorAll('[data-agy-supplier-status]').forEach(el => el.remove())
  }
  function showLandingStatus(text, error = false, { timeoutMs } = {}) {
    if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
    let node = document.querySelector('[data-agy-supplier-status]')
    if (!node) {
      node = document.createElement('div')
      node.setAttribute('data-agy-supplier-status', '')
      node.setAttribute('data-agy-ext-root', 'true')
      node.setAttribute('translate', 'no')
      document.body.appendChild(node)
    }
    node.replaceChildren()
    const msg = document.createElement('span')
    msg.className = 'agy-supplier-status-text'
    msg.textContent = text
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'agy-supplier-status-close'
    close.setAttribute('data-agy-supplier-close-status', '')
    close.setAttribute('aria-label', t("关闭提示"))
    close.textContent = '×'
    node.append(msg, close)
    if (error) node.setAttribute('data-error', '')
    else node.removeAttribute('data-error')
    const delay = timeoutMs === undefined ? (error ? 8000 : 4000) : timeoutMs
    if (delay > 0) {
      state.landingTimer = setTimeout(() => {
        state.landingTimer = null
        clearLandingStatus()
      }, delay)
    }
    return node
  }

  function nativeAgentState() {
    const context = fiberValue(findComposer(), value => value?.cascadeContext?.state?.agentStateProvider)
    return context?.cascadeContext?.state?.agentStateProvider?.getState?.()
  }
  function userStepText(value) {
    const direct = String(value?.userResponse || '').trim()
    if (direct) return direct
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .map(item => item?.chunk?.case === 'text' ? item.chunk.value : '')
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  function dialogFromSteps(steps) {
    if (!Array.isArray(steps) || !steps.length) return []
    const messages = []
    let pendingUser = ''
    let lastAnswer = ''
    const flush = () => {
      if (!pendingUser) return
      messages.push({ role: 'user', content: pendingUser })
      if (lastAnswer.trim()) messages.push({ role: 'assistant', content: lastAnswer.trim() })
      pendingUser = ''
      lastAnswer = ''
    }
    for (const step of steps) {
      const kind = step?.step?.case
      const value = step?.step?.value
      if (kind === 'userInput') {
        flush()
        pendingUser = userStepText(value)
      } else if (kind === 'plannerResponse' && pendingUser) {
        const text = String(value?.modifiedResponse || value?.response || '').trim()
        if (text) lastAnswer = text
      }
    }
    flush()
    return messages
  }
  function collectNativeDialog() {
    return dialogFromSteps(nativeAgentState()?.trajectorySlice?.stepsInSlice)
  }
  async function collectNativeDialogFull() {
    const local = collectNativeDialog()
    if (conversationId() === '/') return local
    const service = nativeService()
    if (typeof service?.getCascadeTrajectory !== 'function') return local
    try {
      const response = await service.getCascadeTrajectory({ cascadeId: conversationId() })
      const steps = response?.trajectory?.steps
      const full = dialogFromSteps(steps)
      return full.length >= local.length ? full : local
    } catch {
      return local
    }
  }
  function collectDomDialog() {
    const nodes = [...document.querySelectorAll('[data-testid="user-input-step"],[data-testid="agent-response"]')]
      .filter(node => !node.parentElement?.closest('[data-testid="agent-response"]'))
    const messages = []
    for (const node of nodes) {
      const raw = String(node.innerText || '').trim()
      if (!raw) continue
      if (node.getAttribute('data-testid') === 'user-input-step') {
        const text = raw.replace(/\n(?:\d+\s*[smh]|刚刚)\s*ago\s*$/i, '').replace(/\n(?:刚刚|几秒前)\s*$/u, '').trim()
        if (text) messages.push({ role: 'user', content: text })
      } else {
        const text = raw.replace(/^助手回复\s*/u, '').replace(/^用时\s+[^\n]*\n?/u, '').replace(/^思考了\s+[^\n]*\n?/u, '').trim()
        if (text) messages.push({ role: 'assistant', content: text })
      }
    }
    return messages
  }
  async function nativeDialogMessages() {
    const native = await collectNativeDialogFull()
    return native.length ? native : collectDomDialog()
  }

  function normalizeWorkspaceUri(raw) {
    const s = String(raw || '').trim()
    if (!s) return ''
    if (/^file:\/\/\//i.test(s)) return s.replace(/^file:\/\/\/([a-zA-Z])%3A/i, 'file:///$1:')
    if (/^[a-zA-Z]:[\\/]/.test(s) || /^\//.test(s)) return s
    return ''
  }

  function parseSshRemoteUri(raw) {
    const s = String(raw || '').trim()
    if (!s) return null
    const vs = s.match(/^vscode-remote:\/\/ssh-remote\+([^/?#]+)(\/[^?#]*)?/i)
    if (vs) {
      let host = vs[1]
      let remotePath = vs[2] || ''
      try { host = decodeURIComponent(host) } catch {}
      try { remotePath = decodeURIComponent(remotePath) } catch {}
      return host ? { host: host.trim(), remotePath } : null
    }
    const sh = s.match(/^ssh:\/\/([^/?#:]+)(?::\d+)?(\/[^?#]*)?/i)
    if (sh) {
      let host = sh[1]
      let remotePath = sh[2] || ''
      try { host = decodeURIComponent(host) } catch {}
      try { remotePath = decodeURIComponent(remotePath) } catch {}
      return host ? { host: host.trim(), remotePath } : null
    }
    return null
  }

  function detectRemoteSshContext(anchor) {
    const candidates = []
    try {
      const agent = nativeAgentState()
      candidates.push(
        agent?.trajectory?.metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri,
        agent?.workspaces?.[0]?.workspaceFolderAbsoluteUri,
        agent?.workspaceUris?.[0],
        agent?.metadata?.workspaceUris?.[0],
      )
    } catch {}
    try {
      const store = fiberValue(anchor || findComposer(), v => typeof v?.store?.getState === 'function')?.store
      const st = store?.getState?.()
      const cid = conversationId()
      if (cid && cid !== '/') {
        candidates.push(
          st?.cascades?.[cid]?.workspaceUris?.[0],
          st?.trajectory?.cascades?.[cid]?.workspaceUris?.[0],
          st?.newConvoWorkspace?.workspaceUrisByCascadeId?.[cid]?.[0],
          st?.trajectorySummaries?.summaries?.[cid]?.workspaces?.[0]?.workspaceFolderAbsoluteUri,
        )
      }
      const projects = Array.isArray(st?.sidebarProjects?.projects) ? st.sidebarProjects.projects : []
      const urlProject = new URLSearchParams(location.search || '').get('project')
      if (urlProject && urlProject !== 'outside-of-project') {
        const match = projects.find(p => p?.id === urlProject)
        if (Array.isArray(match?.folderUris)) candidates.push(match.folderUris[0])
      }
    } catch {}
    for (const cand of candidates) {
      const parsed = parseSshRemoteUri(cand)
      if (parsed) return { isRemote: true, remoteHost: parsed.host, remotePath: parsed.remotePath, workspaceUri: String(cand || '') }
    }
    if (globalThis.sshRemote?.kind === 'ssh') {
      const host = String(globalThis.sshRemote?.host || '').trim()
      if (host) return { isRemote: true, remoteHost: host, remotePath: '', workspaceUri: '' }
    }
    const titleMatch = String(document?.title || '').match(/(?:\(|\[)\s*SSH:\s*([^\])]+?)\s*(?:\)|\])/i)
    if (titleMatch?.[1]?.trim()) {
      return { isRemote: true, remoteHost: titleMatch[1].trim(), remotePath: '', workspaceUri: '' }
    }
    return { isRemote: false, remoteHost: '', remotePath: '', workspaceUri: '' }
  }

  function resolveActiveWorkspaceUri(anchor) {
    try {
      const agent = nativeAgentState()
      const cand = agent?.trajectory?.metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri
        || agent?.workspaces?.[0]?.workspaceFolderAbsoluteUri
        || agent?.workspaceUris?.[0]
        || agent?.metadata?.workspaceUris?.[0]
      const norm = normalizeWorkspaceUri(cand)
      if (norm) return norm
    } catch {}
    try {
      const store = fiberValue(anchor || findComposer(), v => typeof v?.store?.getState === 'function')?.store
      const st = store?.getState?.()
      const projects = [
        ...(Array.isArray(st?.sidebarProjects?.projects) ? st.sidebarProjects.projects : []),
        ...(Array.isArray(st?.projects?.projects) ? st.projects.projects : []),
        ...(Array.isArray(st?.projects?.items) ? st.projects.items : []),
        ...(st?.projects?.byId && typeof st.projects.byId === 'object' ? Object.values(st.projects.byId) : []),
      ]
      const urlProject = extractUrlProjectId()
      if (urlProject && urlProject !== 'outside-of-project') {
        const match = projects.find(p => p?.id === urlProject)
        const uri = extractProjectFolderUris(match)[0] || ''
        if (uri) return uri
      }
      const cid = conversationId()
      if (cid && cid !== '/') {
        const direct = st?.cascades?.[cid]?.workspaceUris?.[0]
          || st?.trajectory?.cascades?.[cid]?.workspaceUris?.[0]
          || st?.newConvoWorkspace?.workspaceUrisByCascadeId?.[cid]?.[0]
          || st?.trajectorySummaries?.summaries?.[cid]?.workspaces?.[0]?.workspaceFolderAbsoluteUri
        const normDirect = normalizeWorkspaceUri(direct)
        if (normDirect) return normDirect
        for (const p of projects) {
          const ids = p?.cascadeIds || p?.conversationIds || []
          const convs = p?.conversations || []
          if ((Array.isArray(ids) && ids.includes(cid)) || (Array.isArray(convs) && convs.some(c => (c?.id || c?.cascadeId) === cid))) {
            const uri = Array.isArray(p?.folderUris) ? normalizeWorkspaceUri(p.folderUris[0]) : ''
            if (uri) return uri
          }
        }
      }
      const landing = selectedLandingProject(anchor)
      if (landing?.workspaceUris?.[0]) return landing.workspaceUris[0]
    } catch {}
    return ''
  }

  function syncWorkspaceToSidecar(anchor) {
    if (!ensureBindings()) return
    const cwd = resolveActiveWorkspaceUri(anchor)
    const convId = currentRealConversationId()
    const focused = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : undefined
    const remote = detectRemoteSshContext(anchor)
    const key = `${convId}|${cwd}|${remote.isRemote ? remote.remoteHost : ''}|${remote.remotePath}`
    if ((!cwd && !remote.isRemote && !state.lastSyncedRemoteHost) || key === state.lastSyncedWorkspace) return
    state.lastSyncedWorkspace = key
    state.lastSyncedRemoteHost = remote.isRemote ? remote.remoteHost : ''
    try {
      globalThis.__agySupplierBridge(JSON.stringify({
        type: 'setWorkspace',
        cwd,
        ...(convId ? { conversationId: convId } : {}),
        ...(focused !== undefined ? { focused } : {}),
        isRemote: remote.isRemote,
        ...(remote.remoteHost ? { remoteHost: remote.remoteHost } : {}),
        ...(remote.remotePath ? { remotePath: remote.remotePath } : {}),
        ...(remote.workspaceUri ? { workspaceUri: remote.workspaceUri } : {}),
      }))
    } catch {}
  }

  function extractProjectFolderUris(project) {
    if (!project || typeof project !== 'object') return []
    const raw = []
    if (Array.isArray(project.folderUris)) raw.push(...project.folderUris)
    if (Array.isArray(project.workspaceUris)) raw.push(...project.workspaceUris)
    if (Array.isArray(project.workspaces)) {
      for (const w of project.workspaces) {
        if (typeof w === 'string') raw.push(w)
        else if (w && typeof w === 'object') {
          if (typeof w.workspaceFolderAbsoluteUri === 'string') raw.push(w.workspaceFolderAbsoluteUri)
          else if (typeof w.uri === 'string') raw.push(w.uri)
        }
      }
    }
    if (typeof project.uri === 'string') raw.push(project.uri)
    const out = []
    for (const uri of raw) {
      if (typeof uri !== 'string') continue
      const normalized = uri.trim().replace(/^file:\/\/\/([a-zA-Z])%3A/i, 'file:///$1:')
      if (/^file:\/\/\/[^/]/i.test(normalized) || /^file:\/\/\/\//i.test(normalized) || /^vscode-remote:\/\//i.test(normalized)) {
        if (!out.includes(normalized)) out.push(normalized)
      }
    }
    return out
  }

  function extractUrlProjectId() {
    try {
      const qs = new URLSearchParams(location.search || '')
      const fromQuery = qs.get('project') || qs.get('projectId') || ''
      if (fromQuery) return fromQuery
      const pathMatch = String(location.pathname || '').match(/^\/(?:p|project|projects)\/([a-zA-Z0-9_-]+)/i)
      return pathMatch ? pathMatch[1] : ''
    } catch { return '' }
  }

  function selectedLandingProject(anchor) {
    const store = fiberValue(anchor || findComposer(), v => typeof v?.store?.getState === 'function')?.store
    try {
      const st = store?.getState()
      const urlProject = extractUrlProjectId()
      const selection = st?.newConvoResourceSelector
      if (urlProject === 'outside-of-project' || (!urlProject && selection?.isMagicWorkspaceSelected)) return null
      const projectId = urlProject
        || selection?.selectedProjectId
        || selection?.activeProjectId
        || selection?.projectId
        || (selection?.selectedResource?.kind === 'project' ? selection.selectedResource.id : '')
        || (selection?.lastLocalSelection?.kind === 'project' ? selection.lastLocalSelection.id : selection?.lastSelectedProjectId)
        || st?.sidebarProjects?.selectedProjectId
        || st?.sidebarProjects?.activeProjectId
        || st?.projects?.selectedProjectId
        || st?.projects?.activeProjectId
      if (!projectId || projectId === 'outside-of-project') return null
      const projectLists = [
        ...(Array.isArray(st?.sidebarProjects?.projects) ? st.sidebarProjects.projects : []),
        ...(Array.isArray(st?.projects?.projects) ? st.projects.projects : []),
        ...(Array.isArray(st?.projects?.items) ? st.projects.items : []),
        ...(st?.projects?.byId && typeof st.projects.byId === 'object' ? Object.values(st.projects.byId) : []),
      ]
      const match = projectLists.find(project => project?.id === projectId)
      const workspaceUris = extractProjectFolderUris(match)
      if (!workspaceUris.length && !match) return urlProject ? { projectId, workspaceUris: [] } : null
      return { projectId, workspaceUris }
    } catch { return null }
  }

  function callBridgeAsync(payload, timeoutMs = 6000) {
    if (!ensureBindings()) return Promise.resolve({ ok: false, reason: 'bridge_not_ready' })
    const requestId = `br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        state.bridgeWaiters.delete(requestId)
        resolve({ ok: false, reason: 'timeout' })
      }, timeoutMs)
      timer.unref?.()
      state.bridgeWaiters.set(requestId, result => {
        clearTimeout(timer)
        resolve(result || { ok: false, reason: 'empty' })
      })
      try {
        globalThis.__agySupplierBridge(JSON.stringify({ ...payload, requestId }))
      } catch (err) {
        clearTimeout(timer)
        state.bridgeWaiters.delete(requestId)
        resolve({ ok: false, reason: String(err?.message || err) })
      }
    })
  }

  async function createLandingConversation(prompt = '', selectionRef = '', anchor = null) {
    const service = nativeService(anchor)
    const convService = nativeConversationService(anchor)
    const router = nativeRouter(anchor)
    if ((!service?.startCascade && !convService?.createConversation) || !router?.navigate) {
      throw new Error(t("当前页面无法自动创建会话"))
    }
    const project = selectedLandingProject(anchor)
    const title = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    let id = ''
    let method = ''

    // 1. Prefer React Fiber ConversationService.createConversation when available
    if (project?.projectId && typeof convService?.createConversation === 'function') {
      try {
        const res = await convService.createConversation({
          projectId: project.projectId,
          ...(title ? { title } : {}),
        })
        const createdId = String(res?.conversation?.id || res?.id || res?.cascadeId || '').trim()
        if (createdId) {
          id = createdId
          method = 'fiber.createConversation'
        }
      } catch {}
    }

    // 2. Try sidecar bridge -> official product.v1.ConversationService/CreateConversation
    if (!id && project?.projectId && state.hasLsApi) {
      try {
        const res = await callBridgeAsync({
          type: 'createConversation',
          projectId: project.projectId,
          title,
        }, 6000)
        if (res?.ok && res?.id) {
          id = String(res.id).trim()
          method = 'sidecar.CreateConversation'
        }
      } catch {}
    }

    // 3. Fallback to legacy startCascade
    if (!id) {
      if (!service?.startCascade) throw new Error(t("当前页面无法自动创建会话"))
      const fallbackId = crypto.randomUUID()
      const startReq = {
        cascadeId: fallbackId,
        trajectoryType: 2,
        source: 1,
        ...(project?.projectId ? { projectId: project.projectId } : {}),
        ...(project?.workspaceUris?.length ? { workspaceUris: project.workspaceUris } : {}),
      }
      let startRes = null
      try {
        startRes = await service.startCascade(startReq)
      } catch (err) {
        if (startReq.projectId) {
          const { projectId: _omit, ...fallbackReq } = startReq
          startRes = await service.startCascade(fallbackReq)
        } else {
          throw err
        }
      }
      id = String(startRes?.cascadeId || startRes?.conversation?.id || startRes?.id || fallbackId).trim()
      method = 'service.startCascade'
    }

    state.lastLandingCreate = {
      method,
      id,
      projectId: project?.projectId || '',
      workspaceUris: project?.workspaceUris || [],
      url: `${location.pathname || ''}${location.search || ''}`,
      at: Date.now(),
    }

    if (selectionRef && id) {
      try { localStorage.setItem(selectionKeyFor(id), selectionRef) } catch {}
    }
    const route = { to: `/c/${id}` }
    if (project?.projectId) route.search = prev => ({ ...prev, project: project.projectId })
    await router.navigate(route)
    for (let i = 0; i < 60; i++) {
      if (hasConversationView()) {
        await new Promise(resolve => setTimeout(resolve, 250))
        if (method === 'service.startCascade' && title && typeof service?.updateConversationAnnotations === 'function') {
          try { await service.updateConversationAnnotations([id], { title }, true) } catch {}
        }
        return { id, project, method }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(t("会话已创建，但聊天界面未加载"))
  }

  function loadSelection(convId = conversationId()) {
    try {
      const ref = localStorage.getItem(selectionKeyFor(convId))
      if (ref) {
        const sep = ref.indexOf('::')
        return modelByRef(ref) || {
          ref,
          label: sep >= 0 ? `${ref.slice(0, sep)} / ${ref.slice(sep + 2)}` : ref,
          providerId: sep >= 0 ? ref.slice(0, sep) : '',
          model: sep >= 0 ? ref.slice(sep + 2) : ref,
        }
      }
      if (isLandingRoute(convId)) {
        const sticky = localStorage.getItem(LAST_SELECTION_KEY)
        if (sticky) return modelByRef(sticky) || null
      }
      return null
    } catch { return null }
  }
  function loadReasoning(ref) {
    if (!ref) return ''
    try {
      const value = localStorage.getItem(reasoningKey(ref)) || ''
      return normalizeEffortForModel(value, modelByRef(ref))
    } catch { return '' }
  }
  function saveSelection(selection) {
    state.selected = selection
    if (selection && state.pendingReasoning !== null) {
      const chosen = normalizeEffortForModel(state.pendingReasoning, selection)
      state.reasoning = chosen
      try {
        if (chosen) localStorage.setItem(reasoningKey(selection.ref), chosen)
        else localStorage.removeItem(reasoningKey(selection.ref))
      } catch {}
      state.pendingReasoning = null
    } else {
      state.reasoning = loadReasoning(selection?.ref)
    }
    try {
      if (selection) {
        localStorage.setItem(selectionKey(), selection.ref)
        localStorage.setItem(LAST_SELECTION_KEY, selection.ref)
      } else {
        localStorage.removeItem(selectionKey())
        localStorage.removeItem(LAST_SELECTION_KEY)
      }
    } catch {}
    syncUiStateToSidecar({
      conversationId: conversationId(),
      selectedRef: selection ? selection.ref : '',
      lastSelection: selection ? selection.ref : '',
    })
    applyTrigger()
    refreshMenu(true)
    syncComposerGenerating()
  }
  function setReasoning(value) {
    const normalized = state.selected
      ? normalizeEffortForModel(value, state.selected)
      : (Object.prototype.hasOwnProperty.call(EFFORT_CATALOG, String(value || '')) ? String(value || '') : '')
    if (!state.selected) {
      state.pendingReasoning = normalized
      refreshMenu(true)
      return
    }
    state.reasoning = normalized
    state.pendingReasoning = null
    try {
      if (state.reasoning) localStorage.setItem(reasoningKey(state.selected.ref), state.reasoning)
      else localStorage.removeItem(reasoningKey(state.selected.ref))
    } catch {}
    syncUiStateToSidecar({ reasoningRef: state.selected.ref, reasoning: state.reasoning })
    applyTrigger()
    refreshMenu(true)
    syncComposerGenerating()
  }
  function clearSupplierSelection() {
    if (!state.selected && state.pendingReasoning === null) return
    state.selected = null
    state.reasoning = ''
    state.pendingReasoning = null
    try {
      localStorage.removeItem(selectionKey())
      localStorage.removeItem(LAST_SELECTION_KEY)
    } catch {}
    syncUiStateToSidecar({ conversationId: conversationId(), selectedRef: '', lastSelection: '' })
    setTimeout(() => {
      applyTrigger()
      refreshMenu(true)
      syncComposerGenerating()
    }, 0)
  }
  function syncUiStateToSidecar(patch) {
    if (!patch || !ensureBindings()) return
    try { globalThis.__agySupplierBridge(JSON.stringify({ type: 'saveUiState', ...patch })) } catch {}
  }
  function syncHistoryToSidecar(convId, turns, immediate = false) {
    const clean = String(convId || '').trim()
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(clean)) return
    const prevTimer = state.historySyncTimers.get(clean)
    if (prevTimer) { clearTimeout(prevTimer); state.historySyncTimers.delete(clean) }
    const send = () => {
      state.historySyncTimers.delete(clean)
      if (!ensureBindings()) return
      try { globalThis.__agySupplierBridge(JSON.stringify({ type: 'saveHistory', conversationId: clean, turns })) } catch {}
    }
    if (immediate) send()
    else {
      const t = setTimeout(send, 400)
      t.unref?.()
      state.historySyncTimers.set(clean, t)
    }
  }
  function requestHistoryFromSidecar(convId = conversationId()) {
    const clean = String(convId || '').trim()
    if (!clean || isLandingRoute(clean) || !/^[a-zA-Z0-9_-]{1,120}$/.test(clean)) return
    if (state.hydratedConvs.has(clean) || !ensureBindings()) return
    state.hydratedConvs.add(clean)
    const focused = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? Boolean(document.hasFocus()) : undefined
    try {
      globalThis.__agySupplierBridge(JSON.stringify({
        type: 'loadHistory',
        conversationId: clean,
        ...(focused !== undefined ? { focused } : {}),
      }))
    } catch {}
  }
  function readHistoryIds(key = historyKey()) {
    try {
      const raw = localStorage.getItem(key)
      if (!raw || raw === '[]') return []
      const cached = state.historyIdsCache.get(key)
      if (cached && cached.raw === raw) return cached.ids
      const parsed = JSON.parse(raw)
      const ids = Array.isArray(parsed)
        ? parsed.filter(x => x && typeof x === 'object' && x.id).map(x => x.id)
        : []
      if (state.historyIdsCache.size > 50) state.historyIdsCache.clear()
      state.historyIdsCache.set(key, { raw, ids })
      return ids
    } catch { return [] }
  }
  function readHistory(key = historyKey()) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || '[]')
      return Array.isArray(value) ? value.filter(x => x && typeof x === 'object') : []
    } catch { return [] }
  }
  function writeHistory(history, key = historyKey(), { syncDisk = true } = {}) {
    const compact = history.slice(-80).map(turn => {
      if (!turn || typeof turn !== 'object' || !Array.isArray(turn.images) || !turn.images.length) return turn
      const { images, ...rest } = turn
      return { ...rest, imageCount: images.length }
    })
    try {
      localStorage.setItem(key, JSON.stringify(compact))
    } catch {
      try { localStorage.setItem(key, JSON.stringify(compact.slice(-20))) } catch {}
    }
    if (syncDisk && String(key || '').startsWith('agySupplierHistory:')) {
      const convId = String(key).slice('agySupplierHistory:'.length)
      syncHistoryToSidecar(convId, compact, !compact.some(t => t.pending))
    }
  }
  const cleanExecutorEffort = raw => {
    const v = String(raw || '').trim()
    return EFFORT_ORDER.includes(v) ? v : ''
  }
  function loadMixConfigLocal() {
    try {
      const parsed = JSON.parse(localStorage.getItem(MIX_KEY) || '{}')
      const mode = CHAT_TOOLS.some(t => t.value === parsed?.chatToolsMode) ? parsed.chatToolsMode : 'web_readonly'
      const exec = typeof parsed?.orchestratorExecutor === 'string' ? parsed.orchestratorExecutor.trim() : ''
      const execEffort = cleanExecutorEffort(parsed?.orchestratorExecutorReasoning)
      return {
        blindReviewMix: Boolean(parsed?.blindReviewMix),
        swarmMix: Boolean(parsed?.swarmMix),
        ...(parsed?.teamworkMix ? { teamworkMix: true } : {}),
        chatToolsMode: mode,
        ...(parsed?.hideMenuControls ? { hideMenuControls: true } : {}),
        ...(exec ? { orchestratorExecutor: exec } : {}),
        ...(execEffort ? { orchestratorExecutorReasoning: execEffort } : {}),
      }
    } catch {
      return { blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly' }
    }
  }
  function saveMixConfigLocal(cfg) {
    const mode = CHAT_TOOLS.some(t => t.value === cfg?.chatToolsMode) ? cfg.chatToolsMode : (state.mixConfig?.chatToolsMode || 'web_readonly')
    const exec = typeof cfg?.orchestratorExecutor === 'string'
      ? cfg.orchestratorExecutor.trim()
      : (typeof state.mixConfig?.orchestratorExecutor === 'string' ? state.mixConfig.orchestratorExecutor.trim() : '')
    const execEffort = typeof cfg?.orchestratorExecutorReasoning === 'string'
      ? cleanExecutorEffort(cfg.orchestratorExecutorReasoning)
      : cleanExecutorEffort(state.mixConfig?.orchestratorExecutorReasoning)
    const hideMenuControls = typeof cfg?.hideMenuControls === 'boolean'
      ? cfg.hideMenuControls
      : Boolean(state.mixConfig?.hideMenuControls)
    const teamworkMix = typeof cfg?.teamworkMix === 'boolean'
      ? cfg.teamworkMix
      : Boolean(state.mixConfig?.teamworkMix)
    const next = {
      blindReviewMix: Boolean(cfg?.blindReviewMix),
      swarmMix: Boolean(cfg?.swarmMix),
      ...(teamworkMix ? { teamworkMix: true } : {}),
      chatToolsMode: mode,
      ...(hideMenuControls ? { hideMenuControls: true } : {}),
      ...(exec ? { orchestratorExecutor: exec } : {}),
      ...(execEffort ? { orchestratorExecutorReasoning: execEffort } : {}),
    }
    state.mixConfig = next
    try { localStorage.setItem(MIX_KEY, JSON.stringify(next)) } catch {}
    return next
  }
  function setOrchestratorExecutor(ref) {
    const clean = String(ref || '').trim()
    const model = clean ? modelByRef(clean) : null
    const nextEffort = clean ? normalizeEffortForModel(state.mixConfig?.orchestratorExecutorReasoning || '', model) : ''
    const next = saveMixConfigLocal({
      ...state.mixConfig,
      orchestratorExecutor: clean,
      orchestratorExecutorReasoning: nextEffort,
    })
    try {
      globalThis.__agySupplierBridge?.(JSON.stringify({
        type: 'setMixConfig',
        ...next,
        orchestratorExecutor: clean,
        orchestratorExecutorReasoning: nextEffort,
      }))
    } catch {}
    if (clean && model && effortsForModel(model).length > 0) {
      state.openSubmenu = { kind: 'executor' }
      refreshMenu(true)
      renderSubmenuPortal(document.querySelector('[data-agy-supplier-exec-trigger]'))
      return
    }
    closeSubmenuPortal()
    refreshMenu(true)
  }
  function setOrchestratorExecutorReasoning(effort) {
    const curExec = String(state.mixConfig?.orchestratorExecutor || '').trim()
    const model = curExec ? modelByRef(curExec) : null
    const cleanEffort = normalizeEffortForModel(effort, model)
    const next = saveMixConfigLocal({
      ...state.mixConfig,
      orchestratorExecutorReasoning: cleanEffort,
    })
    try {
      globalThis.__agySupplierBridge?.(JSON.stringify({
        type: 'setMixConfig',
        ...next,
        orchestratorExecutorReasoning: cleanEffort,
      }))
    } catch {}
    refreshMenu(true)
  }
  function toggleMixConfig(key) {
    if (key !== 'blindReviewMix' && key !== 'swarmMix' && key !== 'teamworkMix') return
    const nextVal = !state.mixConfig[key]
    const next = saveMixConfigLocal({ ...state.mixConfig, [key]: nextVal })
    const bridgeMsg = { type: 'setMixConfig', ...next }
    if (key === 'teamworkMix') bridgeMsg.teamworkMix = nextVal
    try { globalThis.__agySupplierBridge?.(JSON.stringify(bridgeMsg)) } catch {}
    applyTrigger()
    refreshMenu(true)
    syncComposerGenerating()
  }
  function setChatToolsMode(mode) {
    if (!CHAT_TOOLS.some(t => t.value === mode)) return
    const next = saveMixConfigLocal({ ...state.mixConfig, chatToolsMode: mode })
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'setMixConfig', ...next })) } catch {}
    refreshMenu(true)
  }
  const uid = () => `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

  function css() {
    if (document.getElementById('agy-supplier-style')) return
    const style = document.createElement('style')
    style.id = 'agy-supplier-style'
    style.textContent = `
      [data-agy-supplier-active="true"]{font-size:0!important;gap:0!important}
      [data-agy-supplier-active="true"] > *:not(.agy-supplier-selected-label){display:none!important}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"]){position:relative}
      [data-agy-supplier-mix-on="true"]:not([data-agy-supplier-active="true"])::after{content:'';position:absolute;top:2px;right:2px;width:6px;height:6px;border-radius:50%;background:#16a34a;border:1px solid var(--card,var(--background,#fff));pointer-events:none}
      .agy-supplier-selected-label{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:260px;font-size:13px!important;line-height:18px!important;font-weight:500}
      .agy-supplier-selected-label b{width:6px;height:6px;border-radius:50%;background:#16a34a;flex:none}
      .agy-supplier-selected-label span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-supplier-selected-label span::after{content:attr(data-agy-label)}
      .agy-supplier-selected-label em{font-style:normal;font-weight:400;font-size:12px;color:var(--muted-foreground,#71717a);white-space:nowrap;flex:none}
      .agy-supplier-selected-label em:not([data-agy-effort]){display:none}
      .agy-supplier-selected-label em::after{content:attr(data-agy-effort)}
      .agy-supplier-chevron{display:inline-block;width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg) translateY(-1.5px);opacity:.65;flex:none;margin-left:1px}
      [data-agy-supplier-menu]{border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-top:4px;padding:6px 4px 8px;display:flex;flex-direction:column;gap:2px;min-height:0}
      [data-agy-supplier-menu][data-agy-supplier-scroll="self"]{overflow-y:auto;max-height:min(44vh,340px);overscroll-behavior:contain;flex:0 1 auto}
      [data-agy-supplier-generating="true"] [data-testid="send-button"],[data-agy-supplier-generating="true"] button[aria-label="Send message"],[data-agy-supplier-generating="true"] button[aria-label="发送消息"],[data-agy-supplier-generating="true"] button[aria-label="傳送訊息"],[data-agy-supplier-generating="true"] button[data-agy-original-aria-label="Send message"],[data-agy-supplier-override-send="true"] [data-testid="send-button"],[data-agy-supplier-override-send="true"] button[aria-label="Send message"],[data-agy-supplier-override-send="true"] button[aria-label="发送消息"],[data-agy-supplier-override-send="true"] button[aria-label="傳送訊息"],[data-agy-supplier-override-send="true"] button[data-agy-original-aria-label="Send message"],[data-agy-supplier-hidden-anchor="true"]{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important}
      [data-agy-supplier-has-floating="true"]{position:relative}
      .agy-supplier-composer-stop[data-agy-supplier-floating="true"],.agy-supplier-composer-send[data-agy-supplier-floating="true"]{position:absolute;right:10px;bottom:10px;z-index:20}
      .agy-supplier-composer-stop,.agy-supplier-composer-send{position:relative;z-index:5;appearance:none;width:30px;height:30px;border-radius:999px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--foreground,#18181b);color:var(--background,#fff);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;transition:opacity .15s ease,transform .12s ease}
      .agy-supplier-composer-stop:hover,.agy-supplier-composer-send:hover{opacity:.88}
      .agy-supplier-composer-stop:active,.agy-supplier-composer-send:active{transform:scale(.95)}
      .agy-supplier-composer-stop[disabled],.agy-supplier-composer-send[disabled]{opacity:.5;cursor:default}
      .agy-supplier-composer-stop span{display:block;width:10px;height:10px;border-radius:2px;background:currentColor}
      .agy-supplier-composer-send span{display:block;font-size:15px;line-height:1;font-weight:600}
      .agy-supplier-user{display:flex;flex-direction:column;align-items:flex-end;gap:4px}
      .agy-supplier-user-images{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;margin-bottom:4px}
      .agy-supplier-user-images img{max-width:160px;max-height:120px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,.22));object-fit:cover}
      .agy-supplier-user-actions{display:flex;gap:4px;opacity:0;transition:opacity .14s ease}
      .agy-supplier-user:hover .agy-supplier-user-actions,.agy-supplier-user:focus-within .agy-supplier-user-actions{opacity:1}
      .agy-supplier-task{list-style:none;margin-left:-1.1em}
      .agy-supplier-task input{margin-right:6px;vertical-align:middle;pointer-events:none}
      [data-agy-supplier-heading]{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 8px 4px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a);font-weight:500}
      [data-agy-supplier-heading] small{font-size:11px;font-weight:400;font-variant-numeric:tabular-nums;opacity:.85}
      [data-agy-supplier-mix-box]{display:flex;flex-direction:column;gap:4px;padding:0 0 8px;border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-bottom:4px}
      [data-agy-supplier-menu] .agy-sup-mix-row{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:5px 8px;border-radius:7px;cursor:pointer;border:0!important;background:transparent;box-shadow:none!important;transition:background-color .15s ease}
      [data-agy-supplier-menu] .agy-sup-mix-row:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-menu] .agy-sup-mix-copy{display:flex;flex-direction:column;min-width:0;flex:1;gap:1px;border:0!important;padding:0!important;margin:0!important;background:transparent!important;box-shadow:none!important;overflow:visible!important}
      [data-agy-supplier-menu] .agy-sup-mix-title{font-size:12.5px;line-height:17px;font-weight:500;color:var(--foreground,inherit);border:0!important;padding:0!important;background:transparent!important;box-shadow:none!important;white-space:normal}
      [data-agy-supplier-menu] .agy-sup-mix-note{font-size:11px;line-height:15px;color:var(--muted-foreground,#71717a);border:0!important;padding:0!important;background:transparent!important;box-shadow:none!important;white-space:normal;overflow:visible!important}
      [data-agy-supplier-menu] .agy-sup-switch{appearance:none!important;position:relative;flex:none;width:30px!important;height:17px!important;min-width:30px!important;padding:0!important;margin:0!important;border:0!important;border-radius:999px!important;background:color-mix(in srgb,var(--foreground,#888) 20%,transparent)!important;box-shadow:none!important;cursor:pointer;transition:background-color .18s ease}
      [data-agy-supplier-menu] .agy-sup-switch[aria-checked="true"]{background:#16a34a!important}
      [data-agy-supplier-menu] .agy-sup-switch-thumb{position:absolute!important;top:2px!important;left:2px!important;width:13px!important;height:13px!important;border:0!important;border-radius:50%!important;background:#fff!important;box-shadow:0 1px 2px rgba(0,0,0,.22)!important;pointer-events:none;transition:transform .18s cubic-bezier(.2,.8,.2,1)}
      [data-agy-supplier-menu] .agy-sup-switch[aria-checked="true"] .agy-sup-switch-thumb{transform:translateX(13px)!important}
      [data-agy-supplier-tools-row]{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px 2px}
      [data-agy-supplier-tools-row] > span{font-size:12px;line-height:17px;color:var(--foreground,inherit);font-weight:500;white-space:nowrap}
      [data-agy-supplier-tools-seg]{display:flex;gap:2px;padding:2px;border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-chat-tools]{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:5px;padding:3px 7px;font-size:11px;line-height:15px;cursor:pointer;white-space:nowrap;transition:color .15s ease,background-color .15s ease}
      [data-agy-supplier-chat-tools]:hover{color:var(--foreground,inherit)}
      [data-agy-supplier-chat-tools][data-active]{background:var(--card,var(--background,#fff));color:var(--foreground,inherit);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
      .agy-supplier-tools{margin:0 0 4px;border:1px solid var(--border,rgba(128,128,128,.2));border-radius:8px;background:var(--secondary,rgba(128,128,128,.06));overflow:hidden}
      .agy-supplier-tools summary{cursor:pointer;list-style:none;padding:5px 9px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a);display:flex;align-items:center;gap:6px;user-select:none}
      .agy-supplier-tools summary::-webkit-details-marker{display:none}
      .agy-supplier-tools summary::before{content:'▸';font-size:10px;transition:transform .12s;display:inline-block}
      .agy-supplier-tools[open] summary::before{transform:rotate(90deg)}
      .agy-supplier-tools-list{padding:4px 9px 7px;border-top:1px solid var(--border,rgba(128,128,128,.12));display:flex;flex-direction:column;gap:3px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a)}
      .agy-supplier-tool-item{display:flex;align-items:center;gap:6px}
      .agy-supplier-tool-dot{width:6px;height:6px;border-radius:50%;flex:none;background:#d97706}
      .agy-supplier-tool-dot[data-status="ok"]{background:#16a34a}
      .agy-supplier-tool-dot[data-status="error"]{background:#dc2626}
      [data-agy-supplier-group]{padding:4px 8px 2px;font-size:11px;line-height:16px;font-weight:500;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-effort-row]{display:flex;flex-direction:column;gap:5px;padding:4px 8px 2px}
      [data-agy-supplier-effort-head]{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-effort-head] span{font-size:12px;font-weight:500;color:var(--foreground,inherit)}
      [data-agy-supplier-effort-segment]{display:flex;flex-wrap:wrap;gap:2px;padding:2px;border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-effort]{flex:1 0 auto;min-width:30px;appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:5px;padding:3px 6px;font-size:11px;line-height:15px;cursor:pointer;text-align:center;transition:color .15s ease,background-color .15s ease}
      [data-agy-supplier-effort]:hover{color:var(--foreground,inherit)}
      [data-agy-supplier-effort][data-active]{background:var(--card,var(--background,#fff));color:var(--foreground,inherit);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
      [data-agy-supplier-effort-badge]{font-size:10.5px;line-height:16px;padding:0 5px;border-radius:4px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 10%,transparent));color:var(--muted-foreground,#71717a);flex:none}
      [data-agy-supplier-effort-host="true"]{display:inline-flex!important;align-items:center!important;gap:4px!important;max-width:100%!important;min-width:0!important}
      [data-agy-supplier-effort-host="true"] > [data-testid="model-selector-trigger"]{min-width:0!important;flex:1 1 auto!important}
      [data-agy-supplier-trigger-effort]{appearance:none;display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;margin-left:2px;border-radius:999px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--muted-foreground,#71717a);font-size:11.5px;line-height:16px;cursor:pointer;white-space:nowrap;flex:none;transition:background-color .15s ease,color .15s ease}
      [data-agy-supplier-trigger-effort]:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 14%,transparent));color:var(--foreground,inherit)}
      [data-agy-supplier-effort-portal]{position:fixed;z-index:2147483641;pointer-events:auto!important;min-width:118px;padding:4px;border-radius:10px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--popover,var(--card,var(--background,#1c1f26)));color:var(--foreground,#e4e4e7);box-shadow:0 10px 28px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:2px}
      [data-agy-supplier-effort-portal] [data-agy-supplier-effort]{text-align:left;padding:5px 9px;border-radius:6px;flex:none}
      [data-agy-supplier-provider],[data-agy-supplier-exec-trigger]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:13px;line-height:18px;outline:none;transition:background-color .12s ease}
      [data-agy-supplier-provider]:hover,[data-agy-supplier-provider][data-open="true"],[data-agy-supplier-exec-trigger]:hover,[data-agy-supplier-exec-trigger][data-open="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--foreground,inherit)}
      .agy-sup-prov-left{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
      .agy-sup-prov-dot{width:6px;height:6px;border-radius:50%;background:#16a34a;flex:none}
      .agy-sup-prov-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
      .agy-sup-prov-right{display:flex;align-items:center;gap:6px;flex:none;font-size:11px;color:var(--muted-foreground,#71717a)}
      .agy-sup-prov-active{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,#16a34a 15%,transparent);color:var(--foreground,inherit)}
      [data-agy-supplier-portal]{position:fixed;z-index:2147483640;pointer-events:auto!important;min-width:215px;max-width:min(300px,82vw);max-height:min(62vh,380px);overflow-y:auto;padding:5px;border-radius:10px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--popover,var(--card,var(--background,#1c1f26)));color:var(--foreground,#e4e4e7);box-shadow:0 10px 28px rgba(0,0,0,.3);display:flex;flex-direction:column;gap:2px}
      .agy-sup-portal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px 5px;font-size:11px;font-weight:600;color:var(--muted-foreground,#71717a);border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));margin-bottom:2px}
      .agy-sup-inline-effort{padding:5px 7px 6px;margin:2px 2px 4px;border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 7%,transparent));display:flex;flex-direction:column;gap:4px}
      .agy-sup-inline-effort-head{display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--muted-foreground,#71717a)}
      [data-agy-supplier-exec-item]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:12.5px;line-height:17px}
      [data-agy-supplier-exec-item]:hover,[data-agy-supplier-exec-item][data-active="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      [data-agy-supplier-suppress-native-check]{display:none!important}
      [data-agy-supplier-item]{appearance:none;border:0;background:transparent;color:inherit;text-align:left;width:100%;display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:13px;line-height:18px;outline:none;transition:background-color .12s ease}
      [data-agy-supplier-item]:hover,[data-agy-supplier-item][data-active="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--foreground,inherit)}
      [data-agy-supplier-item] .model,[data-agy-supplier-exec-item] .model{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-agy-supplier-item] .tick,[data-agy-supplier-exec-item] .tick{width:14px;flex:none;text-align:center;color:var(--foreground,inherit);font-size:12px;font-weight:600}
      [data-agy-supplier-menu] :is(button):focus-visible{outline:2px solid var(--ring,color-mix(in srgb,var(--foreground,#888) 45%,transparent));outline-offset:1px}
      [data-agy-supplier-empty]{padding:8px;font-size:12px;color:var(--muted-foreground,#71717a);line-height:18px}
      [data-agy-supplier-hide-empty="true"]{display:none!important}
      [data-agy-supplier-thread]{width:min(100%,768px);margin:0 auto;display:flex;flex-direction:column;gap:12px;padding:16px 0 24px;flex-shrink:0}
      .agy-supplier-turn{width:100%;display:flex;flex-direction:column;gap:10px;padding-top:20px;flex-shrink:0}
      .agy-supplier-user>div:not(.agy-supplier-user-images):not(.agy-supplier-user-actions){max-width:min(82%,760px);border-radius:14px;padding:9px 13px;background:var(--secondary,rgba(128,128,128,.14));white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:21px;user-select:text}
      .agy-supplier-assistant{max-width:min(100%,900px);display:flex;flex-direction:column;gap:7px}
      .agy-supplier-meta{display:flex;align-items:center;gap:7px;font-size:11px;color:var(--muted-foreground,#71717a);line-height:18px;flex-wrap:wrap}
      .agy-supplier-meta b{color:var(--foreground,inherit);opacity:.75;font-size:11px}
      .agy-supplier-body{padding:2px 2px 0;font-size:14px;line-height:1.68;overflow-wrap:anywhere;user-select:text}
      .agy-supplier-body[data-error]{color:var(--error,#dc2626);white-space:pre-wrap}
      .agy-supplier-body p{margin:0 0 .55em}
      .agy-supplier-body p:last-child{margin-bottom:0}
      .agy-supplier-body h1,.agy-supplier-body h2,.agy-supplier-body h3,.agy-supplier-body h4,.agy-supplier-body h5,.agy-supplier-body h6{margin:.8em 0 .35em;font-weight:600;line-height:1.35}
      .agy-supplier-body h1{font-size:1.25em}.agy-supplier-body h2{font-size:1.15em}.agy-supplier-body h3,.agy-supplier-body h4{font-size:1.05em}.agy-supplier-body h5,.agy-supplier-body h6{font-size:1em;opacity:.9}
      .agy-supplier-body ul,.agy-supplier-body ol{margin:.35em 0 .65em;padding-left:1.35em}
      .agy-supplier-body li{margin:.18em 0}
      .agy-supplier-body hr{border:0;border-top:1px solid var(--border,rgba(128,128,128,.28));margin:.75em 0}
      .agy-supplier-body blockquote{margin:.45em 0;padding:.25em .75em;border-left:2px solid var(--border,rgba(128,128,128,.35));color:var(--muted-foreground,#71717a)}
      .agy-supplier-body table{border-collapse:collapse;margin:.55em 0;font-size:13px;width:auto;max-width:100%;display:block;overflow-x:auto}
      .agy-supplier-body th,.agy-supplier-body td{border:1px solid var(--border,rgba(128,128,128,.28));padding:5px 10px;text-align:left}
      .agy-supplier-body th{background:var(--secondary,rgba(128,128,128,.12));font-weight:600}
      .agy-supplier-body code{font-family:ui-monospace,Consolas,"SFMono-Regular",monospace;font-size:.9em;padding:.1em .3em;border-radius:3px;background:var(--secondary,rgba(128,128,128,.16))}
      .agy-supplier-codewrap{margin:.55em 0;border:1px solid var(--border,rgba(128,128,128,.22));border-radius:8px;overflow:hidden;background:var(--secondary,rgba(128,128,128,.1))}
      .agy-supplier-codehead{display:flex;justify-content:space-between;align-items:center;padding:4px 10px;font-size:11px;color:var(--muted-foreground,#71717a);border-bottom:1px solid var(--border,rgba(128,128,128,.16));background:var(--secondary,rgba(128,128,128,.08))}
      .agy-supplier-body pre{margin:0;padding:9px 11px;overflow:auto;white-space:pre}
      .agy-supplier-body pre code{padding:0;background:none;font-size:12px;line-height:18px}
      .agy-supplier-body a,.agy-supplier-body .agy-supplier-file-link{color:var(--primary,#2563eb);text-decoration:underline;cursor:pointer}
      .agy-supplier-body .agy-supplier-file-link{appearance:none!important;border:0!important;background:transparent!important;padding:0!important;margin:0!important;font:inherit!important;line-height:inherit!important;display:inline!important;text-align:left!important;word-break:break-all;box-shadow:none!important;user-select:none!important}
      .agy-supplier-actions{display:flex;gap:8px;align-items:center;min-height:18px;flex-wrap:wrap}
      .agy-supplier-action{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;font-size:11px;line-height:18px;border-radius:4px;padding:0 4px}
      .agy-supplier-action:hover{color:var(--foreground,inherit);background:var(--secondary,rgba(128,128,128,.12))}
      .agy-supplier-action[disabled]{opacity:.55;cursor:default}
      .agy-supplier-thinking{margin:0 0 4px;border:1px solid var(--border,rgba(128,128,128,.22));border-radius:8px;background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.1)) 55%,transparent);overflow:hidden}
      .agy-supplier-thinking summary{cursor:pointer;list-style:none;padding:6px 9px;font-size:11px;line-height:16px;color:var(--muted-foreground,#71717a);display:flex;align-items:center;justify-content:space-between;gap:6px;user-select:none}
      .agy-supplier-thinking summary::-webkit-details-marker{display:none}
      .agy-supplier-thinking-label{display:flex;align-items:center;gap:6px}
      .agy-supplier-thinking-label::before{content:'▸';font-size:10px;transition:transform .12s;display:inline-block}
      .agy-supplier-thinking[open] .agy-supplier-thinking-label::before{transform:rotate(90deg)}
      .agy-supplier-thinking .trace{max-height:260px;overflow:auto;padding:6px 9px 8px;font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted-foreground,#71717a);border-top:1px solid var(--border,rgba(128,128,128,.14))}
      .agy-supplier-effort-note{font-size:10px;color:var(--muted-foreground,#71717a);opacity:.85}
      .agy-supplier-caret{display:inline-block;width:6px;height:14px;margin-left:2px;vertical-align:-2px;background:currentColor;animation:agySupplierBlink 1s steps(2,end) infinite;opacity:.5}
      [data-agy-supplier-status]{position:fixed;left:50%;bottom:152px;transform:translateX(-50%);z-index:80;max-width:min(540px,90vw);padding:9px 12px;border-radius:10px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));background:var(--card,var(--popover,#fff));color:var(--foreground,#18181b);font-size:12px;line-height:18px;box-shadow:0 8px 24px rgba(0,0,0,.14);display:flex;align-items:center;gap:8px}
      [data-agy-supplier-status]::before{content:'';width:7px;height:7px;border-radius:50%;background:#16a34a;flex:none}
      [data-agy-supplier-status][data-error]::before{background:#dc2626}
      .agy-supplier-status-text{flex:1;min-width:0}
      .agy-supplier-status-close{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;font-size:14px;line-height:1;padding:0 2px;flex:none}
      .agy-supplier-status-close:hover{color:var(--foreground,inherit)}
      /* Internal Worker Overview, Live Pill & Conversation Drawer */
      [data-agy-supplier-worker-overview]{width:100%;padding:6px 8px 4px;border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));display:flex;flex-direction:column;gap:4px;font-family:"Segoe UI","Microsoft YaHei UI",-apple-system,BlinkMacSystemFont,sans-serif}
      .agy-sup-wo-head{appearance:none;border:0;background:transparent;flex:1;min-width:0;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 4px;border-radius:6px;cursor:pointer;color:var(--foreground,#111);font-size:12px;line-height:17px;font-weight:600;text-align:left}
      .agy-sup-wo-head:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      .agy-sup-wo-headbar{display:flex;align-items:center;gap:4px;width:100%}
      .agy-sup-wo-clear{appearance:none;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));background:transparent;color:var(--muted-foreground,#52525b);border-radius:5px;padding:1px 6px;font-size:11px;line-height:16px;cursor:pointer;flex:none}
      .agy-sup-wo-clear:hover{color:var(--foreground,#111);background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      .agy-sup-wo-head-l{display:flex;align-items:center;gap:6px;min-width:0}
      .agy-sup-wo-chev{font-size:10px;opacity:.7;transition:transform .12s ease;display:inline-block}
      [data-agy-supplier-worker-overview][data-open="true"] .agy-sup-wo-chev{transform:rotate(90deg)}
      .agy-sup-wo-badge{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 10%,transparent));color:var(--foreground,#111);font-weight:500;font-variant-numeric:tabular-nums}
      .agy-sup-wo-badge[data-running="true"]{background:color-mix(in srgb,#d97706 18%,transparent);color:#b45309}
      .agy-sup-wo-list{display:flex;flex-direction:column;gap:2px}
      .agy-sup-wo-row{appearance:none;border:1px solid transparent;background:transparent;width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 7px;border-radius:7px;cursor:pointer;text-align:left;color:var(--foreground,#111);font-size:12px;line-height:16px;transition:background-color .12s ease,border-color .12s ease}
      .agy-sup-wo-row:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      .agy-sup-wo-row[data-active="true"]{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 12%,transparent));border-color:var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent))}
      .agy-sup-wo-row-l{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
      .agy-sup-wo-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;font-size:12px}
      .agy-sup-wo-sub{font-size:11px;line-height:15px;color:var(--muted-foreground,#52525b);white-space:nowrap;flex:none;font-variant-numeric:tabular-nums}
      .agy-sup-w-dot{width:7px;height:7px;border-radius:50%;flex:none;background:#71717a}
      .agy-sup-w-dot[data-status="running"],.agy-sup-w-dot[data-status="summarizing"]{background:#d97706;animation:agySupplierPulse 1.3s ease-in-out infinite}
      .agy-sup-w-dot[data-status="queued"]{background:#6366f1;animation:agySupplierPulse 1.8s ease-in-out infinite}
      .agy-sup-w-dot[data-status="waiting_advisor"]{background:#2563eb;animation:agySupplierPulse 1.6s ease-in-out infinite}
      .agy-sup-w-dot[data-status="completed"]{background:#16a34a}
      .agy-sup-w-dot[data-status="incomplete"]{background:#ea580c}
      .agy-sup-w-dot[data-status="error"],.agy-sup-w-dot[data-status="cancelled"],.agy-sup-w-dot[data-status="interrupted"]{background:#dc2626}
      [data-agy-supplier-worker-pill]{position:fixed;right:18px;bottom:18px;z-index:2147483625;display:inline-flex;align-items:center;gap:6px;padding:0;border-radius:999px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 22%,transparent));background:var(--card,var(--popover,#fff));color:var(--foreground,#111);box-shadow:0 6px 20px rgba(0,0,0,.16);font-family:"Segoe UI","Microsoft YaHei UI",-apple-system,BlinkMacSystemFont,sans-serif;font-size:12px;line-height:17px}
      .agy-sup-wp-main{appearance:none;border:0;background:transparent;color:inherit;display:inline-flex;align-items:center;gap:7px;padding:6px 11px;cursor:pointer;font-size:12px;line-height:17px;font-weight:500;border-radius:999px}
      .agy-sup-wp-main:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent))}
      .agy-sup-wp-close{appearance:none;border:0;background:transparent;color:var(--muted-foreground,#71717a);cursor:pointer;padding:4px 8px 4px 2px;font-size:14px;line-height:1}
      .agy-sup-wp-close:hover{color:var(--foreground,#111)}
      [data-agy-supplier-worker-drawer]{position:fixed;top:40px;right:12px;bottom:14px;width:min(580px,48vw);min-width:360px;max-width:88vw;z-index:2147483630;display:flex;flex-direction:column;border-radius:12px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 22%,transparent));background:var(--card,var(--background,#fff));color:var(--foreground,#111);box-shadow:0 16px 44px rgba(0,0,0,.24);overflow:hidden;font-family:"Segoe UI","Microsoft YaHei UI",-apple-system,BlinkMacSystemFont,sans-serif;font-size:13px;line-height:1.55}
      .agy-sup-wd-resizer{position:absolute;top:0;left:0;bottom:0;width:6px;cursor:ew-resize;z-index:5;background:transparent;transition:background-color .14s ease}
      .agy-sup-wd-resizer:hover,.agy-sup-wd-resizer[data-dragging="true"]{background:color-mix(in srgb,var(--primary,#2563eb) 32%,transparent)}
      .agy-sup-wd-main{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}
      .agy-sup-wd-content{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}
      .agy-sup-wd-btn[data-active="true"]{background:var(--foreground,#111);color:var(--background,#fff);border-color:var(--foreground,#111)}
      .agy-sup-w-diff-card{border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));border-radius:8px;overflow:hidden;background:var(--card,var(--background,#fff))}
      .agy-sup-w-diff-card summary{cursor:pointer;list-style:none;padding:6px 10px;font-size:12px;line-height:16px;font-weight:500;color:var(--foreground,#111);background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 6%,transparent));display:flex;align-items:center;justify-content:space-between;gap:8px;user-select:none}
      .agy-sup-w-diff-card summary::-webkit-details-marker{display:none}
      .agy-sup-w-diff-pre{margin:0;padding:6px 0;font:11.5px/17px ui-monospace,Consolas,monospace;max-height:260px;overflow:auto;background:var(--card,var(--background,#fff))}
      .agy-sup-w-diff-line{display:block;padding:0 10px;white-space:pre-wrap;word-break:break-all;color:var(--foreground,#111)}
      .agy-sup-w-diff-line[data-kind="add"]{background:color-mix(in srgb,#16a34a 15%,transparent);color:#15803d}
      .agy-sup-w-diff-line[data-kind="del"]{background:color-mix(in srgb,#dc2626 14%,transparent);color:#b91c1c}
      .agy-sup-w-diff-line[data-kind="hunk"]{background:color-mix(in srgb,#2563eb 11%,transparent);color:#1d4ed8}
      .agy-sup-wd-composer{display:flex;flex-direction:column;gap:6px;padding:8px 12px 9px;border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 14%,transparent));background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 4%,transparent));flex:none}
      .agy-sup-wd-compose-row{display:flex;align-items:flex-end;gap:6px}
      .agy-sup-wd-input{flex:1;min-width:0;min-height:34px;max-height:110px;resize:vertical;padding:6px 9px;border-radius:7px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 22%,transparent));background:var(--card,var(--background,#fff));color:var(--foreground,#111);font:400 12.5px/1.45 "Segoe UI","Microsoft YaHei UI",-apple-system,BlinkMacSystemFont,sans-serif;outline:none}
      .agy-sup-wd-input:focus{border-color:var(--primary,#2563eb)}
      .agy-sup-wd-send{appearance:none;border:0;border-radius:7px;padding:7px 12px;background:var(--foreground,#111);color:var(--background,#fff);font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;flex:none}
      .agy-sup-wd-send:hover{opacity:.88}
      .agy-sup-wd-send[disabled]{opacity:.45;cursor:default}
      .agy-sup-wd-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 13px 8px;border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 14%,transparent));background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 5%,transparent));flex:none}
      .agy-sup-wd-head-l{display:flex;align-items:center;gap:8px;min-width:0}
      .agy-sup-wd-title{font-size:13.5px;line-height:19px;font-weight:600;color:var(--foreground,#111);white-space:nowrap}
      .agy-sup-wd-badge{font-size:11px;line-height:17px;padding:0 7px;border-radius:999px;background:var(--card,var(--background,#fff));border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));color:var(--foreground,#111);font-weight:500;white-space:nowrap}
      .agy-sup-wd-badge[data-status="running"]{border-color:color-mix(in srgb,#d97706 45%,transparent);color:#b45309}
      .agy-sup-wd-badge[data-status="completed"]{border-color:color-mix(in srgb,#16a34a 45%,transparent);color:#15803d}
      .agy-sup-wd-badge[data-status="error"],.agy-sup-wd-badge[data-status="cancelled"]{border-color:color-mix(in srgb,#dc2626 45%,transparent);color:#dc2626}
      .agy-sup-wd-btns{display:flex;align-items:center;gap:5px;flex:none}
      .agy-sup-wd-btn{appearance:none;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--card,var(--background,#fff));color:var(--foreground,#111);border-radius:6px;padding:3px 9px;font-size:11.5px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap}
      .agy-sup-wd-btn:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 10%,transparent))}
      .agy-sup-wd-btn[data-danger="true"]{color:#dc2626;border-color:color-mix(in srgb,#dc2626 38%,transparent)}
      .agy-sup-wd-btn[disabled]{opacity:.55;cursor:default}
      .agy-sup-wd-tabs{display:flex;align-items:center;gap:5px;padding:7px 12px;border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));overflow-x:auto;flex:none;scrollbar-width:thin}
      .agy-sup-wd-tab{appearance:none;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 16%,transparent));background:transparent;color:var(--muted-foreground,#52525b);border-radius:999px;padding:3px 10px;font-size:11.5px;line-height:17px;display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;flex:none}
      .agy-sup-wd-tab:hover{color:var(--foreground,#111);background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 7%,transparent))}
      .agy-sup-wd-tab[data-active="true"]{background:var(--foreground,#111);color:var(--background,#fff);border-color:var(--foreground,#111);font-weight:500}
      .agy-sup-wd-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 13px;border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));font-size:11.5px;line-height:16px;color:var(--muted-foreground,#52525b);background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.08)) 50%,transparent);flex:none}
      .agy-sup-wd-meta-l{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
      .agy-sup-wd-meta code{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--foreground,#111);background:var(--secondary,rgba(128,128,128,.12));padding:1px 5px;border-radius:4px}
      .agy-sup-wd-metrics{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:5px 13px;border-bottom:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));font-size:11.5px;line-height:16px;color:var(--foreground,#111);background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.06)) 65%,transparent);font-variant-numeric:tabular-nums;flex:none}
      .agy-sup-wd-metric{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;background:var(--card,var(--background,#fff));border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 16%,transparent));font-size:11px;line-height:16px;font-weight:500;white-space:nowrap}
      .agy-sup-wd-metric[data-tone="warn"]{border-color:color-mix(in srgb,#d97706 45%,transparent);color:#b45309}
      .agy-sup-wd-metric[data-tone="bad"]{border-color:color-mix(in srgb,#dc2626 45%,transparent);color:#dc2626}
      .agy-sup-wd-body{flex:1;min-height:0;overflow-y:auto;padding:12px 14px 18px;display:flex;flex-direction:column;gap:11px;overscroll-behavior:contain;user-select:text}
      .agy-sup-w-msg{display:flex;flex-direction:column;gap:6px}
      .agy-sup-w-role{font-size:11px;line-height:15px;font-weight:600;color:var(--muted-foreground,#52525b);display:flex;align-items:center;gap:6px}
      .agy-sup-w-user{padding:9px 12px;border-radius:9px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 9%,transparent));border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));color:var(--foreground,#111);white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.58}
      .agy-sup-w-user-details{border-radius:9px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 9%,transparent));border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));overflow:hidden}
      .agy-sup-w-user-details summary{cursor:pointer;list-style:none;padding:8px 11px;font-size:12.5px;line-height:1.5;color:var(--foreground,#111);display:flex;flex-direction:column;gap:3px}
      .agy-sup-w-user-details summary::-webkit-details-marker{display:none}
      .agy-sup-w-user-details .agy-sup-w-user-full{padding:0 11px 10px;border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));padding-top:8px;white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.58;color:var(--foreground,#111)}
      .agy-sup-w-asst{display:flex;flex-direction:column;gap:7px;padding:9px 12px;border-radius:9px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 14%,transparent));background:var(--card,var(--background,#fff))}
      .agy-sup-w-asst[data-live="true"]{border-color:color-mix(in srgb,#d97706 42%,transparent);background:color-mix(in srgb,#d97706 4%,var(--card,var(--background,#fff)))}
      .agy-sup-w-asst .agy-supplier-body{font-size:13px;line-height:1.62;color:var(--foreground,#111)}
      .agy-sup-w-think{border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 16%,transparent));border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 6%,transparent));overflow:hidden}
      .agy-sup-w-think summary{cursor:pointer;list-style:none;padding:5px 9px;font-size:11.5px;line-height:16px;color:var(--muted-foreground,#52525b);display:flex;align-items:center;gap:6px;user-select:none;font-weight:500}
      .agy-sup-w-think summary::-webkit-details-marker{display:none}
      .agy-sup-w-think summary::before{content:'▸';font-size:10px;transition:transform .12s;display:inline-block}
      .agy-sup-w-think[open] summary::before{transform:rotate(90deg)}
      .agy-sup-w-think-body{max-height:240px;overflow:auto;padding:6px 10px 8px;border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));font-size:12px;line-height:1.55;white-space:pre-wrap;word-break:break-word;color:var(--muted-foreground,#52525b)}
      .agy-sup-w-tool{border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 16%,transparent));border-radius:7px;background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 5%,transparent));overflow:hidden}
      .agy-sup-w-tool summary{cursor:pointer;list-style:none;padding:5px 9px;font-size:11.5px;line-height:16px;color:var(--foreground,#111);display:flex;align-items:center;justify-content:space-between;gap:8px;user-select:none}
      .agy-sup-w-tool summary::-webkit-details-marker{display:none}
      .agy-sup-w-tool-l{display:flex;align-items:center;gap:6px;min-width:0;flex:1}
      .agy-sup-w-tool-name{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;font-weight:600;flex:none}
      .agy-sup-w-tool-sum{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted-foreground,#52525b);font-size:11px}
      .agy-sup-w-tool-ms{font-size:11px;color:var(--muted-foreground,#52525b);flex:none;font-variant-numeric:tabular-nums}
      .agy-sup-w-tool-body{border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));padding:7px 9px;display:flex;flex-direction:column;gap:6px}
      .agy-sup-w-tool-pre{margin:0;padding:6px 8px;border-radius:5px;background:var(--card,var(--background,#fff));border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 14%,transparent));font:11.5px/16px ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:220px;overflow:auto;color:var(--foreground,#111)}
      .agy-sup-w-banner{padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word;border:1px solid var(--border,rgba(128,128,128,.2));background:var(--secondary,rgba(128,128,128,.08))}
      .agy-sup-w-banner[data-tone="error"]{color:#dc2626;border-color:color-mix(in srgb,#dc2626 35%,transparent);background:color-mix(in srgb,#dc2626 8%,transparent)}
      .agy-sup-w-banner[data-tone="warn"]{color:#b45309;border-color:color-mix(in srgb,#d97706 35%,transparent);background:color-mix(in srgb,#d97706 8%,transparent)}
      .agy-sup-wd-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 13px;border-top:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 12%,transparent));font-size:11.5px;color:var(--muted-foreground,#52525b);background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 4%,transparent));flex:none}
      [data-agy-supplier-telemetry]{display:inline-flex;align-items:center;gap:4px;margin-left:6px;padding:0 2px;font-size:12px;line-height:18px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap;user-select:none;flex:none;color:var(--muted-foreground,#a1a1aa)}
      [data-agy-supplier-telemetry] .agy-sup-tel-item{appearance:none;position:relative;border:1px solid transparent;background:transparent;color:inherit;font:inherit;line-height:18px;display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;cursor:pointer;transition:background .14s ease,border-color .14s ease,color .14s ease}
      [data-agy-supplier-telemetry] .agy-sup-tel-item:hover,[data-agy-supplier-telemetry] .agy-sup-tel-item[aria-expanded="true"]{background:color-mix(in srgb,var(--foreground,#fff) 9%,transparent);border-color:var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent))}
      [data-agy-supplier-telemetry] .agy-sup-tel-item:focus-visible{outline:1.5px solid var(--ring,#3b82f6);outline-offset:1px}
      [data-agy-supplier-telemetry] .agy-sup-tel-ctx[data-level="warn"]{color:#eab308}
      [data-agy-supplier-telemetry] .agy-sup-tel-ctx[data-level="high"]{color:#f87171}
      [data-agy-supplier-telemetry] .agy-sup-tel-spd{color:#4ade80}
      [data-agy-supplier-telemetry] svg{width:14px;height:14px;flex:none;display:block;pointer-events:none}
      [data-agy-supplier-telemetry] .agy-sup-tel-item > span{pointer-events:none}
      [data-agy-supplier-telemetry-portal]{position:fixed;z-index:2147483641;pointer-events:auto!important;width:288px;max-width:min(320px,92vw);padding:12px 13px;border-radius:12px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 20%,transparent));background:var(--popover,var(--card,var(--background,#18191d)));color:var(--foreground,#e4e4e7);box-shadow:0 14px 36px rgba(0,0,0,.38);font-size:12px;line-height:1.45;font-variant-numeric:tabular-nums;user-select:none}
      .agy-sup-tp-title{font-size:11.5px;font-weight:500;color:var(--muted-foreground,#a1a1aa);margin-bottom:6px;display:flex;align-items:center;justify-content:space-between;gap:8px}
      .agy-sup-tp-summary{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:7px;font-size:12.5px}
      .agy-sup-tp-summary b{font-weight:600;color:var(--foreground,#f4f4f5)}
      .agy-sup-tp-summary span{color:var(--muted-foreground,#a1a1aa);font-size:12px}
      .agy-sup-tp-bar{height:5px;border-radius:999px;background:color-mix(in srgb,var(--foreground,#fff) 11%,transparent);overflow:hidden;display:flex;margin-bottom:10px}
      .agy-sup-tp-bar > i{display:block;height:100%;transition:width .18s ease}
      .agy-sup-tp-rows{display:flex;flex-direction:column;gap:5px}
      .agy-sup-tp-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;line-height:18px}
      .agy-sup-tp-label{display:inline-flex;align-items:center;gap:7px;min-width:0;color:var(--muted-foreground,#a1a1aa)}
      .agy-sup-tp-label > b{font-weight:500;color:var(--foreground,#e4e4e7);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-sup-tp-dot{width:8px;height:8px;border-radius:2px;flex:none;display:inline-block}
      .agy-sup-tp-dot.round{border-radius:999px}
      .agy-sup-tp-vals{display:inline-flex;align-items:center;gap:10px;flex:none}
      .agy-sup-tp-vals .muted{color:var(--muted-foreground,#a1a1aa);min-width:44px;text-align:right}
      .agy-sup-tp-vals .strong{color:var(--foreground,#f4f4f5);font-weight:600;min-width:40px;text-align:right}
      .agy-sup-tp-divider{height:1px;background:var(--border,color-mix(in srgb,var(--foreground,#888) 14%,transparent));margin:9px 0}
      .agy-sup-tp-kv{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;line-height:20px}
      .agy-sup-tp-kv > span:first-child{color:var(--muted-foreground,#a1a1aa)}
      .agy-sup-tp-kv > b{font-weight:600;color:var(--foreground,#f4f4f5);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px}
      .agy-sup-tp-chart-card{margin:8px 0;padding:8px 9px;border-radius:9px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 15%,transparent));background:color-mix(in srgb,var(--foreground,#fff) 3.5%,transparent)}
      .agy-sup-tp-chart-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:var(--muted-foreground,#a1a1aa);margin-bottom:4px}
      .agy-sup-tp-chart-legend{display:flex;align-items:center;gap:12px;font-size:11px;color:var(--muted-foreground,#a1a1aa);margin-top:4px}
      .agy-sup-tp-chart-legend span{display:inline-flex;align-items:center;gap:4px}
      .agy-sup-tp-chart-legend i{display:inline-block;width:7px;height:2px;border-radius:2px}
      .agy-sup-tp-chart-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px;font-size:11px;color:var(--muted-foreground,#a1a1aa)}
      .agy-sup-tp-badge{padding:1px 6px;border-radius:5px;border:1px solid var(--border,color-mix(in srgb,var(--foreground,#888) 18%,transparent));font-size:10.5px;color:var(--foreground,#e4e4e7)}
      .agy-sup-tp-note{margin-top:7px;font-size:10.5px;color:var(--muted-foreground,#71717a);line-height:1.35}
      @keyframes agySupplierPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.82)}}
      @keyframes agySupplierBlink{50%{opacity:0}}
      @media (prefers-reduced-motion: reduce){
        [data-agy-supplier-menu] .agy-sup-mix-row,[data-agy-supplier-menu] .agy-sup-switch,[data-agy-supplier-menu] .agy-sup-switch-thumb,[data-agy-supplier-chat-tools],[data-agy-supplier-effort],[data-agy-supplier-item],.agy-supplier-tools summary::before,.agy-supplier-thinking-label::before,.agy-supplier-caret{transition:none!important;animation:none!important}
      }
    `
    document.head.appendChild(style)
  }

  function restoreTriggerAttributes(trigger) {
    if (!trigger) return
    if (trigger.hasAttribute('data-agy-orig-aria-saved')) {
      const origAria = trigger.getAttribute('data-agy-orig-aria-label')
      if (origAria === null) trigger.removeAttribute('aria-label')
      else trigger.setAttribute('aria-label', origAria)
      trigger.removeAttribute('data-agy-orig-aria-label')
      trigger.removeAttribute('data-agy-orig-aria-saved')
    }
    if (trigger.hasAttribute('data-agy-orig-title-saved')) {
      const origTitle = trigger.getAttribute('data-agy-orig-title')
      if (origTitle === null) trigger.removeAttribute('title')
      else trigger.setAttribute('title', origTitle)
      trigger.removeAttribute('data-agy-orig-title')
      trigger.removeAttribute('data-agy-orig-title-saved')
    }
  }

  function renderEffortPortal(anchorBtn) {
    document.querySelectorAll('[data-agy-supplier-effort-portal]').forEach(el => el.remove())
    const options = effortsForModel(state.selected)
    if (!state.effortPopoverOpen || !state.selected || !options.length) return
    const portal = document.createElement('div')
    portal.setAttribute('data-agy-supplier-effort-portal', 'true')
    portal.setAttribute('data-agy-ext-root', 'true')
    portal.setAttribute('translate', 'no')
    portal.setAttribute('role', 'menu')
    for (const option of options) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.setAttribute('role', 'menuitemradio')
      btn.setAttribute('data-agy-supplier-effort', option.value)
      if ((state.reasoning || '') === option.value) btn.setAttribute('data-active', 'true')
      btn.textContent = option.label
      if (option.hint) btn.title = option.hint
      portal.appendChild(btn)
    }
    document.body.appendChild(portal)
    const rect = anchorBtn?.getBoundingClientRect?.()
    if (rect && (rect.width > 0 || rect.height > 0)) {
      const top = Math.max(8, rect.top - (options.length * 30 + 16))
      const left = Math.max(8, Math.min((globalThis.innerWidth || 1200) - 140, rect.left))
      portal.style.left = `${left}px`
      portal.style.top = `${top}px`
    }
  }

  function latestConversationMetrics(convId = conversationId()) {
    const live = state.liveMetricsByConv.get(convId)
    if (live && (live.contextTokens > 0 || live.tokPerSec > 0)) return live
    for (const entry of state.liveTurns.values()) {
      if (entry?.convId === convId && entry?.turn?.metrics && (entry.turn.metrics.contextTokens > 0 || entry.turn.metrics.tokPerSec > 0)) {
        return entry.turn.metrics
      }
    }
    const history = readHistory(historyKeyFor(convId))
    for (let i = history.length - 1; i >= 0; i--) {
      const m = history[i]?.metrics
      if (m && typeof m === 'object' && (m.contextTokens > 0 || m.tokPerSec > 0)) return m
    }
    return null
  }

  function formatCompactTok(n) {
    const v = Number(n) || 0
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 === 0 ? 0 : 1)}M`
    if (v >= 1000) return `${(v / 1000).toFixed(v >= 100_000 ? 0 : 1)}k`
    return String(Math.round(v))
  }

  function formatDurationZh(ms) {
    const totalSec = Math.max(0, Number(ms) || 0) / 1000
    if (totalSec <= 0) return '—'
    if (totalSec < 60) return `${totalSec < 10 ? totalSec.toFixed(1) : Math.round(totalSec)}秒`
    const m = Math.floor(totalSec / 60)
    const s = Math.round(totalSec % 60)
    return s > 0 ? `${m}分${s}秒` : `${m}分`
  }

  function recordTelemetrySample(convId, metrics) {
    if (!convId || !metrics || !(metrics.tokPerSec > 0)) return
    let arr = state.telemetrySamplesByConv.get(convId)
    if (!Array.isArray(arr)) {
      arr = []
      state.telemetrySamplesByConv.set(convId, arr)
    }
    const sample = {
      tokPerSec: Number(metrics.tokPerSec) || 0,
      cacheHitPct: (typeof metrics.cacheHitPct === 'number' && Number.isFinite(metrics.cacheHitPct)) ? metrics.cacheHitPct : null,
      at: Date.now(),
    }
    const last = arr[arr.length - 1]
    if (last && Math.abs(last.tokPerSec - sample.tokPerSec) < 0.05 && last.cacheHitPct === sample.cacheHitPct && sample.at - last.at < 800) {
      return
    }
    arr.push(sample)
    if (arr.length > 20) arr.splice(0, arr.length - 20)
  }

  function buildSessionTelemetryStats(convId = conversationId(), currentMetrics = latestConversationMetrics(convId)) {
    const history = readHistory(historyKeyFor(convId))
    const completedTurns = Array.isArray(history) ? history : []
    const speeds = []
    let totalInput = 0
    let totalOutput = 0
    let totalCached = 0
    let totalCacheKnownInput = 0
    let totalModelMs = 0
    let totalToolMs = 0
    let totalSteps = 0
    let sawCurrent = false
    for (const turn of completedTurns) {
      const m = turn?.metrics
      if (!m || typeof m !== 'object') continue
      if (currentMetrics && m === currentMetrics) sawCurrent = true
      const inp = Number(m.inputTokens) || 0
      const out = Number(m.outputTokens) || 0
      const cached = Number(m.cachedTokens) || 0
      const known = Number(m.knownCacheInputTokens) || (typeof m.cacheHitPct === 'number' && inp > 0 ? inp : 0)
      totalInput += inp
      totalOutput += out
      totalCached += cached
      totalCacheKnownInput += known
      totalModelMs += Number(m.modelMs || m.genMs || turn.durationMs) || 0
      totalToolMs += Number(m.toolMs) || 0
      totalSteps += Number(m.steps) || 1
      if (Number(m.tokPerSec) > 0) speeds.push(Number(m.tokPerSec))
    }
    const live = state.liveMetricsByConv.get(convId)
    if (live && !sawCurrent) {
      const inp = Number(live.inputTokens) || 0
      const out = Number(live.outputTokens) || 0
      const cached = Number(live.cachedTokens) || 0
      const known = Number(live.knownCacheInputTokens) || (typeof live.cacheHitPct === 'number' && inp > 0 ? inp : 0)
      if (!completedTurns.length || completedTurns[completedTurns.length - 1]?.pending) {
        totalInput += inp
        totalOutput += out
        totalCached += cached
        totalCacheKnownInput += known
        totalModelMs += Number(live.modelMs || live.genMs) || 0
        totalToolMs += Number(live.toolMs) || 0
        totalSteps += Number(live.steps) || 1
        if (Number(live.tokPerSec) > 0) speeds.push(Number(live.tokPerSec))
      }
    }
    if (!speeds.length && currentMetrics?.tokPerSec > 0) speeds.push(Number(currentMetrics.tokPerSec))
    if (totalInput === 0 && totalOutput === 0 && currentMetrics) {
      totalInput = Number(currentMetrics.inputTokens) || 0
      totalOutput = Number(currentMetrics.outputTokens) || 0
      totalCached = Number(currentMetrics.cachedTokens) || 0
      totalCacheKnownInput = Number(currentMetrics.knownCacheInputTokens) || (typeof currentMetrics.cacheHitPct === 'number' ? totalInput : 0)
      totalModelMs = Number(currentMetrics.modelMs || currentMetrics.genMs) || 0
      totalToolMs = Number(currentMetrics.toolMs) || 0
      totalSteps = Number(currentMetrics.steps) || 1
    }
    const liveSamples = state.telemetrySamplesByConv.get(convId)
    const chartPoints = Array.isArray(liveSamples) && liveSamples.length >= 2
      ? liveSamples.slice(-14)
      : (() => {
          const histPts = completedTurns
            .map(t => t?.metrics)
            .filter(m => m && Number(m.tokPerSec) > 0)
            .map(m => ({ tokPerSec: Number(m.tokPerSec), cacheHitPct: typeof m.cacheHitPct === 'number' ? m.cacheHitPct : null }))
          if (histPts.length >= 2) return histPts.slice(-14)
          if (Array.isArray(liveSamples) && liveSamples.length) return liveSamples.slice(-14)
          if (histPts.length) return histPts
          if (currentMetrics?.tokPerSec > 0) {
            return [{ tokPerSec: Number(currentMetrics.tokPerSec), cacheHitPct: typeof currentMetrics.cacheHitPct === 'number' ? currentMetrics.cacheHitPct : null }]
          }
          return []
        })()
    const avgSpeed = speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : 0
    const peakSpeed = speeds.length ? Math.max(...speeds) : 0
    const recentSpeed = Number(currentMetrics?.tokPerSec) || (speeds.length ? speeds[speeds.length - 1] : 0)
    const cacheHitPct = totalCacheKnownInput > 0
      ? Math.min(100, Math.round((totalCached / totalCacheKnownInput) * 1000) / 10)
      : (typeof currentMetrics?.cacheHitPct === 'number' ? currentMetrics.cacheHitPct : null)
    const modelName = currentMetrics?.model || state.selected?.model || state.selected?.label || '—'
    return {
      turns: Math.max(completedTurns.length, currentMetrics ? 1 : 0),
      steps: Math.max(totalSteps, completedTurns.length, currentMetrics ? 1 : 0),
      modelName,
      totalTokens: totalInput + totalOutput,
      totalInput,
      totalOutput,
      totalCached,
      totalModelMs,
      totalToolMs,
      ttftMs: Number(currentMetrics?.ttftMs) || 0,
      avgSpeed,
      peakSpeed,
      recentSpeed,
      cacheHitPct,
      chartPoints,
      chartAvgSpeed: chartPoints.length ? chartPoints.reduce((a, p) => a + p.tokPerSec, 0) / chartPoints.length : avgSpeed,
      lastOutput: Number(currentMetrics?.lastOutputTokens ?? currentMetrics?.outputTokens) || 0,
    }
  }

  function closeTelemetryPopover() {
    state.telemetryPopover = null
    document.querySelectorAll('[data-agy-supplier-telemetry-portal]').forEach(el => el.remove())
    document.querySelectorAll('[data-agy-supplier-tel-btn]').forEach(btn => {
      if (btn.getAttribute('aria-expanded') !== 'false') btn.setAttribute('aria-expanded', 'false')
    })
  }

  function setAttrIfChanged(el, name, value) {
    if (el && el.getAttribute(name) !== value) el.setAttribute(name, value)
  }

  function makeSvgEl(tag) {
    return typeof document.createElementNS === 'function'
      ? document.createElementNS('http://www.w3.org/2000/svg', tag)
      : document.createElement(tag)
  }

  function renderSparklineSvg(points, avgSpeed) {
    const W = 244
    const H = 64
    const padX = 4
    const padY = 8
    const svg = makeSvgEl('svg')
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
    svg.setAttribute('width', '100%')
    svg.setAttribute('height', String(H))
    svg.style.display = 'block'
    const speeds = points.map(p => Number(p.tokPerSec) || 0)
    const maxS = Math.max(...speeds, avgSpeed || 0, 1) * 1.15
    const minS = 0
    const xAt = (i) => points.length <= 1 ? W / 2 : padX + (i / (points.length - 1)) * (W - padX * 2)
    const ySpeed = (v) => padY + (1 - Math.max(0, Math.min(1, (v - minS) / Math.max(1, maxS - minS)))) * (H - padY * 2)
    const yPct = (v) => padY + (1 - Math.max(0, Math.min(1, v / 100))) * (H - padY * 2)
    if (avgSpeed > 0) {
      const avgY = ySpeed(avgSpeed)
      const dash = makeSvgEl('line')
      dash.setAttribute('x1', String(padX)); dash.setAttribute('x2', String(W - padX))
      dash.setAttribute('y1', avgY.toFixed(1)); dash.setAttribute('y2', avgY.toFixed(1))
      dash.setAttribute('stroke', 'currentColor'); dash.setAttribute('stroke-opacity', '0.2')
      dash.setAttribute('stroke-dasharray', '3 3'); dash.setAttribute('stroke-width', '1')
      svg.appendChild(dash)
    }
    const cachePts = points.map((p, i) => (p.cacheHitPct !== null && p.cacheHitPct !== undefined) ? { x: xAt(i), y: yPct(p.cacheHitPct) } : null).filter(Boolean)
    if (cachePts.length >= 2) {
      const cp = makeSvgEl('path')
      cp.setAttribute('d', cachePts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' '))
      cp.setAttribute('fill', 'none'); cp.setAttribute('stroke', '#4ade80')
      cp.setAttribute('stroke-width', '1.4'); cp.setAttribute('stroke-linecap', 'round'); cp.setAttribute('stroke-linejoin', 'round')
      svg.appendChild(cp)
    }
    if (cachePts.length >= 1) {
      const lastC = cachePts[cachePts.length - 1]
      const cDot = makeSvgEl('circle')
      cDot.setAttribute('cx', lastC.x.toFixed(1)); cDot.setAttribute('cy', lastC.y.toFixed(1))
      cDot.setAttribute('r', '2.5'); cDot.setAttribute('fill', '#4ade80')
      svg.appendChild(cDot)
    }
    if (points.length >= 2) {
      const lineD = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${ySpeed(p.tokPerSec).toFixed(1)}`).join(' ')
      const area = makeSvgEl('path')
      area.setAttribute('d', `${lineD} L${xAt(points.length - 1).toFixed(1)},${(H - padY).toFixed(1)} L${xAt(0).toFixed(1)},${(H - padY).toFixed(1)} Z`)
      area.setAttribute('fill', '#3b82f6'); area.setAttribute('fill-opacity', '0.14')
      svg.appendChild(area)
      const sp = makeSvgEl('path')
      sp.setAttribute('d', lineD)
      sp.setAttribute('fill', 'none'); sp.setAttribute('stroke', '#3b82f6')
      sp.setAttribute('stroke-width', '1.8'); sp.setAttribute('stroke-linecap', 'round'); sp.setAttribute('stroke-linejoin', 'round')
      svg.appendChild(sp)
    }
    if (points.length >= 1) {
      const lastX = xAt(points.length - 1)
      const lastY = ySpeed(points[points.length - 1].tokPerSec)
      const sDot = makeSvgEl('circle')
      sDot.setAttribute('cx', lastX.toFixed(1)); sDot.setAttribute('cy', lastY.toFixed(1))
      sDot.setAttribute('r', '3'); sDot.setAttribute('fill', '#3b82f6')
      svg.appendChild(sDot)
    }
    return svg
  }

  function positionTelemetryPortal(portal, anchorEl) {
    if (!portal || !anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') return
    const rect = anchorEl.getBoundingClientRect()
    const pw = portal.offsetWidth || 288
    const ph = portal.offsetHeight || 220
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
    let left = rect.left
    if (left + pw > vw - 10) left = Math.max(8, vw - pw - 10)
    left = Math.max(8, left)
    let top = rect.top - ph - 8
    if (top < 8) top = Math.min(vh - ph - 8, rect.bottom + 8)
    const nextLeft = `${Math.round(left)}px`
    const nextTop = `${Math.round(Math.max(8, top))}px`
    if (portal.style.left !== nextLeft) portal.style.left = nextLeft
    if (portal.style.top !== nextTop) portal.style.top = nextTop
  }

  function makeTpRow(dotColor, label, countText, pctText, roundDot = false) {
    const row = document.createElement('div')
    row.className = 'agy-sup-tp-row'
    const lbl = document.createElement('span')
    lbl.className = 'agy-sup-tp-label'
    const dot = document.createElement('span')
    dot.className = roundDot ? 'agy-sup-tp-dot round' : 'agy-sup-tp-dot'
    dot.style.background = dotColor
    const name = document.createElement('b')
    name.textContent = label
    lbl.append(dot, name)
    const vals = document.createElement('span')
    vals.className = 'agy-sup-tp-vals'
    const c = document.createElement('span')
    c.className = 'muted'
    c.textContent = countText
    const p = document.createElement('span')
    p.className = 'strong'
    p.textContent = pctText
    vals.append(c, p)
    row.append(lbl, vals)
    return row
  }

  function makeTpKv(label, value) {
    const row = document.createElement('div')
    row.className = 'agy-sup-tp-kv'
    const l = document.createElement('span')
    l.textContent = label
    const v = document.createElement('b')
    v.textContent = value
    row.append(l, v)
    return row
  }

  function renderTelemetryPortal(kind = state.telemetryPopover, anchorEl = null) {
    const existingPortals = [...document.querySelectorAll('[data-agy-supplier-telemetry-portal]')]
    if (!kind || !state.selected) {
      existingPortals.forEach(el => el.remove())
      state.telemetryPopover = null
      return
    }
    const convId = conversationId()
    const m = latestConversationMetrics(convId)
    if (!m) {
      existingPortals.forEach(el => el.remove())
      state.telemetryPopover = null
      return
    }
    const targetAnchor = anchorEl || document.querySelector(`[data-agy-supplier-tel-btn="${kind}"]`)
    if (!targetAnchor) return

    let portal = existingPortals.find(el => el.getAttribute('data-agy-supplier-telemetry-portal') === kind) || null
    for (const el of existingPortals) {
      if (el !== portal) el.remove()
    }
    const isNew = !portal

    let portalSig = ''
    let stats = null
    let ctxData = null
    if (kind === 'context') {
      const ctxWin = Math.max(0, Number(m.contextWindow) || 0)
      const ctxTok = Math.max(0, Number(m.contextTokens) || 0)
      const pct = Math.max(0, Math.min(100, Number(m.contextPct) || (ctxWin > 0 ? (ctxTok / ctxWin) * 100 : 0)))
      const remain = Math.max(0, ctxWin - ctxTok)
      const remainPct = Math.max(0, 100 - pct)

      const lastIn = Number(m.lastInputTokens ?? m.inputTokens) || 0
      const lastCached = Number(m.lastCachedTokens ?? m.cachedTokens) || 0
      const clampedCached = Math.min(lastIn, Math.max(0, lastCached))
      const freshIn = Math.max(0, lastIn - clampedCached)
      const lastOut = Number(m.lastOutputTokens ?? m.outputTokens) || 0
      const lastReas = Math.min(lastOut, Math.max(0, Number(m.lastReasoningTokens ?? m.reasoningTokens) || 0))
      const visibleOut = Math.max(0, lastOut - lastReas)
      ctxData = { ctxWin, ctxTok, pct, remain, remainPct, lastIn, clampedCached, freshIn, lastOut, lastReas, visibleOut }
      portalSig = JSON.stringify(['context', convId, ctxWin, ctxTok, pct.toFixed(1), lastIn, clampedCached, lastOut, lastReas])
    } else {
      stats = buildSessionTelemetryStats(convId, m)
      portalSig = JSON.stringify([
        'stats',
        convId,
        stats.turns,
        stats.steps,
        stats.modelName,
        stats.totalTokens,
        stats.avgSpeed.toFixed(1),
        stats.peakSpeed.toFixed(1),
        stats.recentSpeed.toFixed(1),
        stats.cacheHitPct,
        stats.totalModelMs,
        stats.totalToolMs,
        stats.ttftMs,
        stats.lastOutput,
        stats.chartPoints.map(p => [Math.round(p.tokPerSec * 10), p.cacheHitPct === null ? null : Math.round(p.cacheHitPct * 10)]),
      ])
    }

    if (portal && portal.getAttribute('data-agy-tel-sig') === portalSig) {
      positionTelemetryPortal(portal, targetAnchor)
      return
    }

    if (!portal) {
      portal = document.createElement('div')
      portal.setAttribute('data-agy-supplier-telemetry-portal', kind)
      portal.setAttribute('data-agy-ext-root', 'true')
      portal.setAttribute('translate', 'no')
      portal.setAttribute('role', 'dialog')
      portal.setAttribute('aria-label', kind === 'context' ? '上下文窗口' : '会话统计')
    }
    portal.setAttribute('data-agy-tel-sig', portalSig)
    const content = []

    if (kind === 'context') {
      const { ctxWin, ctxTok, pct, remain, remainPct, lastIn, clampedCached, freshIn, lastReas, visibleOut } = ctxData

      const title = document.createElement('div')
      title.className = 'agy-sup-tp-title'
      title.textContent = '上下文窗口'
      content.push(title)

      const summary = document.createElement('div')
      summary.className = 'agy-sup-tp-summary'
      const sLeft = document.createElement('b')
      sLeft.textContent = `已使用 ${pct.toFixed(1)}%`
      const sRight = document.createElement('span')
      sRight.textContent = `${formatCompactTok(ctxTok)} / ${formatCompactTok(ctxWin)}`
      summary.append(sLeft, sRight)
      content.push(summary)

      const bar = document.createElement('div')
      bar.className = 'agy-sup-tp-bar'
      const addSeg = (val, color) => {
        if (val <= 0 || ctxWin <= 0) return
        const seg = document.createElement('i')
        seg.style.width = `${Math.min(100, (val / ctxWin) * 100).toFixed(2)}%`
        seg.style.background = color
        bar.appendChild(seg)
      }
      addSeg(clampedCached, '#2563eb')
      addSeg(freshIn, '#f59e0b')
      addSeg(visibleOut, '#10b981')
      addSeg(lastReas, '#8b5cf6')
      content.push(bar)

      const rows = document.createElement('div')
      rows.className = 'agy-sup-tp-rows'
      const pctOfWin = (v) => ctxWin > 0 ? `${((v / ctxWin) * 100).toFixed(1)}%` : '0.0%'
      if (clampedCached > 0) rows.appendChild(makeTpRow('#2563eb', '缓存复用输入', formatCompactTok(clampedCached), pctOfWin(clampedCached)))
      if (freshIn > 0) rows.appendChild(makeTpRow('#f59e0b', '本步新增输入', formatCompactTok(freshIn), pctOfWin(freshIn)))
      if (clampedCached === 0 && freshIn === 0 && lastIn > 0) {
        rows.appendChild(makeTpRow('#2563eb', '输入上下文', formatCompactTok(lastIn), pctOfWin(lastIn)))
      }
      if (visibleOut > 0) rows.appendChild(makeTpRow('#10b981', '回复输出', formatCompactTok(visibleOut), pctOfWin(visibleOut)))
      if (lastReas > 0) rows.appendChild(makeTpRow('#8b5cf6', '思考输出', formatCompactTok(lastReas), pctOfWin(lastReas)))
      rows.appendChild(makeTpRow('rgba(161,161,170,0.28)', '剩余空间', formatCompactTok(remain), `${remainPct.toFixed(1)}%`))
      content.push(rows)

      if (lastIn > 0) {
        const divider = document.createElement('div')
        divider.className = 'agy-sup-tp-divider'
        content.push(divider)

        const cBar = document.createElement('div')
        cBar.className = 'agy-sup-tp-bar'
        const cachedPct = Math.min(100, (clampedCached / lastIn) * 100)
        const freshPct = Math.max(0, 100 - cachedPct)
        if (cachedPct > 0) {
          const seg = document.createElement('i')
          seg.style.width = `${cachedPct.toFixed(2)}%`
          seg.style.background = '#2563eb'
          cBar.appendChild(seg)
        }
        if (freshPct > 0) {
          const seg = document.createElement('i')
          seg.style.width = `${freshPct.toFixed(2)}%`
          seg.style.background = '#eab308'
          cBar.appendChild(seg)
        }
        content.push(cBar)

        const cRows = document.createElement('div')
        cRows.className = 'agy-sup-tp-rows'
        cRows.appendChild(makeTpRow('#2563eb', '缓存复用上下文', formatCompactTok(clampedCached), `${cachedPct.toFixed(1)}%`, true))
        cRows.appendChild(makeTpRow('#eab308', '本步新增输入', formatCompactTok(freshIn), `${freshPct.toFixed(1)}%`, true))
        content.push(cRows)
      }

      const note = document.createElement('div')
      note.className = 'agy-sup-tp-note'
      note.textContent = '基于供应商接口返回的真实 token 用量（不含系统/工具分项估算）'
      content.push(note)
    } else {
      const title = document.createElement('div')
      title.className = 'agy-sup-tp-title'
      title.textContent = '会话统计'
      content.push(title)

      content.push(makeTpKv('轮次 / 步数', `${stats.turns} / ${stats.steps}`))
      content.push(makeTpKv('实际模型', stats.modelName))
      content.push(makeTpKv('累计 Token', formatCompactTok(stats.totalTokens)))
      if (stats.avgSpeed > 0) content.push(makeTpKv('平均速度', `${stats.avgSpeed.toFixed(1)} tok/s`))
      if (stats.peakSpeed > 0) content.push(makeTpKv('峰值速度', `${stats.peakSpeed.toFixed(1)} tok/s`))
      if (stats.recentSpeed > 0) content.push(makeTpKv('最近速度', `${stats.recentSpeed.toFixed(1)} tok/s`))

      if (stats.chartPoints.length > 0) {
        const card = document.createElement('div')
        card.className = 'agy-sup-tp-chart-card'
        const chead = document.createElement('div')
        chead.className = 'agy-sup-tp-chart-head'
        const cTitle = document.createElement('span')
        cTitle.textContent = '近期吞吐与缓存'
        const cMeta = document.createElement('span')
        cMeta.textContent = `近 ${stats.chartPoints.length} 次 均值 ${stats.chartAvgSpeed.toFixed(1)} tok/s`
        chead.append(cTitle, cMeta)
        card.appendChild(chead)
        card.appendChild(renderSparklineSvg(stats.chartPoints, stats.chartAvgSpeed))
        const leg = document.createElement('div')
        leg.className = 'agy-sup-tp-chart-legend'
        const l1 = document.createElement('span')
        const i1 = document.createElement('i'); i1.style.background = '#3b82f6'
        l1.append(i1, document.createTextNode('速度 (tok/s)'))
        const l2 = document.createElement('span')
        const i2 = document.createElement('i'); i2.style.background = '#4ade80'
        l2.append(i2, document.createTextNode('缓存命中率 (%)'))
        leg.append(l1, l2)
        card.appendChild(leg)
        const cfoot = document.createElement('div')
        cfoot.className = 'agy-sup-tp-chart-foot'
        const fLeft = document.createElement('span')
        const footBits = []
        if (stats.lastOutput > 0) footBits.push(`输出 ${formatCompactTok(stats.lastOutput)}`)
        if (stats.ttftMs > 0) footBits.push(`TTFT ${formatDurationZh(stats.ttftMs)}`)
        fLeft.textContent = footBits.join('  ') || `累计输入 ${formatCompactTok(stats.totalInput)}`
        const badge = document.createElement('span')
        badge.className = 'agy-sup-tp-badge'
        badge.textContent = '流式'
        cfoot.append(fLeft, badge)
        card.appendChild(cfoot)
        content.push(card)
      }

      if (typeof stats.cacheHitPct === 'number') {
        content.push(makeTpKv('缓存命中', `${stats.cacheHitPct.toFixed(1)}%`))
      }

      if (stats.totalModelMs > 0 || stats.totalToolMs > 0 || stats.ttftMs > 0) {
        const divider = document.createElement('div')
        divider.className = 'agy-sup-tp-divider'
        content.push(divider)
        if (stats.totalModelMs > 0) content.push(makeTpKv('模型用时', formatDurationZh(stats.totalModelMs)))
        if (stats.totalToolMs > 0) content.push(makeTpKv('工具用时', formatDurationZh(stats.totalToolMs)))
        if (stats.ttftMs > 0) content.push(makeTpKv('首 Token 延迟', formatDurationZh(stats.ttftMs)))
      }
    }

    if (isNew) {
      portal.append(...content)
      document.body.appendChild(portal)
    } else {
      portal.replaceChildren(...content)
    }
    positionTelemetryPortal(portal, targetAnchor)
  }

  function renderComposerTelemetry(triggerArg = null) {
    const trigger = triggerArg || findTrigger()
    const parent = trigger?.parentElement
    const existing = parent?.querySelector?.('[data-agy-supplier-telemetry]')
    if (!state.selected || !parent) {
      existing?.remove()
      closeTelemetryPopover()
      return
    }
    const m = latestConversationMetrics()
    if (!m || (!(m.contextTokens > 0 && m.contextWindow > 0) && !(m.tokPerSec > 0))) {
      existing?.remove()
      closeTelemetryPopover()
      return
    }
    let box = existing
    if (!box) {
      box = document.createElement('span')
      box.setAttribute('data-agy-supplier-telemetry', 'true')
      box.setAttribute('data-agy-ext-root', 'true')
      box.setAttribute('translate', 'no')
      const anchorEl = parent.querySelector('[data-agy-supplier-trigger-effort]') || trigger
      const idx = Array.prototype.indexOf.call(parent.children, anchorEl)
      parent.insertBefore(box, idx >= 0 ? (parent.children[idx + 1] || null) : null)
    }
    const makeSvg = makeSvgEl
    let ctxBtn = box.querySelector('[data-agy-supplier-tel-btn="context"]')
    let spdBtn = box.querySelector('[data-agy-supplier-tel-btn="stats"]')
    const desired = []
    if (m.contextTokens > 0 && m.contextWindow > 0) {
      const pct = Math.max(0, Math.min(100, Number(m.contextPct) || 0))
      const level = pct >= 85 ? 'high' : (pct >= 60 ? 'warn' : 'ok')
      const r = 5.2
      const circ = 2 * Math.PI * r
      const dash = (circ * pct) / 100
      const dashStr = `${dash.toFixed(2)} ${circ.toFixed(2)}`
      const expStr = state.telemetryPopover === 'context' ? 'true' : 'false'
      const titleStr = `点击查看上下文窗口详情（${formatCompactTok(m.contextTokens)}/${formatCompactTok(m.contextWindow)}）`
      const pctStr = `${pct.toFixed(1)}%`
      if (!ctxBtn) {
        ctxBtn = document.createElement('button')
        ctxBtn.type = 'button'
        ctxBtn.className = 'agy-sup-tel-item agy-sup-tel-ctx'
        ctxBtn.setAttribute('data-agy-supplier-tel-btn', 'context')
        ctxBtn.setAttribute('aria-haspopup', 'dialog')
        const svg = makeSvg('svg')
        svg.setAttribute('viewBox', '0 0 14 14')
        svg.setAttribute('aria-hidden', 'true')
        const track = makeSvg('circle')
        track.setAttribute('cx', '7'); track.setAttribute('cy', '7'); track.setAttribute('r', String(r))
        track.setAttribute('fill', 'none'); track.setAttribute('stroke', 'currentColor')
        track.setAttribute('stroke-opacity', '0.25'); track.setAttribute('stroke-width', '2')
        const prog = makeSvg('circle')
        prog.setAttribute('data-agy-tel-prog', '1')
        prog.setAttribute('cx', '7'); prog.setAttribute('cy', '7'); prog.setAttribute('r', String(r))
        prog.setAttribute('fill', 'none'); prog.setAttribute('stroke', 'currentColor')
        prog.setAttribute('stroke-width', '2'); prog.setAttribute('stroke-linecap', 'round')
        prog.setAttribute('transform', 'rotate(-90 7 7)')
        svg.append(track, prog)
        const pctTxt = document.createElement('span')
        pctTxt.setAttribute('data-agy-tel-label', '1')
        ctxBtn.append(svg, pctTxt)
      }
      setAttrIfChanged(ctxBtn, 'data-level', level)
      setAttrIfChanged(ctxBtn, 'aria-expanded', expStr)
      if (ctxBtn.title !== titleStr) ctxBtn.title = titleStr
      const prog = ctxBtn.querySelector('[data-agy-tel-prog]')
      setAttrIfChanged(prog, 'stroke-dasharray', dashStr)
      const pctTxt = ctxBtn.querySelector('[data-agy-tel-label]')
      if (pctTxt && pctTxt.textContent !== pctStr) pctTxt.textContent = pctStr
      desired.push(ctxBtn)
    } else if (ctxBtn) {
      ctxBtn.remove()
      ctxBtn = null
    }
    if (m.tokPerSec > 0) {
      const expStr = state.telemetryPopover === 'stats' ? 'true' : 'false'
      const spdNumStr = Number(m.tokPerSec).toFixed(1)
      const titleStr = `点击查看会话统计（${spdNumStr} tok/s）`
      const spdLabel = `${spdNumStr} tok/s`
      if (!spdBtn) {
        spdBtn = document.createElement('button')
        spdBtn.type = 'button'
        spdBtn.className = 'agy-sup-tel-item agy-sup-tel-spd'
        spdBtn.setAttribute('data-agy-supplier-tel-btn', 'stats')
        spdBtn.setAttribute('aria-haspopup', 'dialog')
        const svg = makeSvg('svg')
        svg.setAttribute('viewBox', '0 0 16 16')
        svg.setAttribute('aria-hidden', 'true')
        const ring = makeSvg('circle')
        ring.setAttribute('cx', '8'); ring.setAttribute('cy', '8'); ring.setAttribute('r', '6.2')
        ring.setAttribute('fill', 'none'); ring.setAttribute('stroke', 'currentColor'); ring.setAttribute('stroke-width', '1.4')
        const arc = makeSvg('path')
        arc.setAttribute('d', 'M4.5 10.2A4.2 4.2 0 0 1 11.5 10.2')
        arc.setAttribute('fill', 'none'); arc.setAttribute('stroke', 'currentColor'); arc.setAttribute('stroke-width', '1.3'); arc.setAttribute('stroke-linecap', 'round')
        const needle = makeSvg('path')
        needle.setAttribute('d', 'M8 8.6L10.6 5.9')
        needle.setAttribute('fill', 'none'); needle.setAttribute('stroke', 'currentColor'); needle.setAttribute('stroke-width', '1.5'); needle.setAttribute('stroke-linecap', 'round')
        svg.append(ring, arc, needle)
        const spdTxt = document.createElement('span')
        spdTxt.setAttribute('data-agy-tel-label', '1')
        spdBtn.append(svg, spdTxt)
      }
      setAttrIfChanged(spdBtn, 'aria-expanded', expStr)
      if (spdBtn.title !== titleStr) spdBtn.title = titleStr
      const spdTxt = spdBtn.querySelector('[data-agy-tel-label]')
      if (spdTxt && spdTxt.textContent !== spdLabel) spdTxt.textContent = spdLabel
      desired.push(spdBtn)
    } else if (spdBtn) {
      spdBtn.remove()
      spdBtn = null
    }
    const tipParts = []
    if (m.contextTokens > 0 && m.contextWindow > 0) {
      tipParts.push(`上下文 ${formatCompactTok(m.contextTokens)}/${formatCompactTok(m.contextWindow)} (${Number(m.contextPct || 0).toFixed(1)}%)`)
    }
    if (m.tokPerSec > 0) tipParts.push(`速度 ${Number(m.tokPerSec).toFixed(1)} tok/s`)
    if (m.inputTokens > 0 && typeof m.cacheHitPct === 'number') tipParts.push(`缓存命中 ${m.cacheHitPct}%`)
    if (m.inputTokens > 0 || m.outputTokens > 0) tipParts.push(`输入 ${formatCompactTok(m.inputTokens)} / 输出 ${formatCompactTok(m.outputTokens)}`)
    const nextTip = tipParts.join(' · ')
    if (box.title !== nextTip) box.title = nextTip
    const sameOrder = box.children.length === desired.length && desired.every((el, i) => box.children[i] === el)
    if (!sameOrder) {
      for (let i = 0; i < desired.length; i++) {
        const want = desired[i]
        if (box.children[i] !== want) box.insertBefore(want, box.children[i] || null)
      }
      while (box.children.length > desired.length) {
        box.children[box.children.length - 1].remove()
      }
    }
    if (state.telemetryPopover) {
      const activeAnchor = state.telemetryPopover === 'context' ? ctxBtn : spdBtn
      if (activeAnchor) renderTelemetryPortal(state.telemetryPopover, activeAnchor)
      else closeTelemetryPopover()
    }
  }

  function applyTrigger() {
    const trigger = findTrigger()
    if (!trigger) return
    const selected = state.selected
    const mixOn = Boolean(state.mixConfig?.blindReviewMix || state.mixConfig?.swarmMix || state.mixConfig?.teamworkMix)
    let label = trigger.querySelector(':scope > .agy-supplier-selected-label')
    const parent = trigger.parentElement
    const existingEffortPill = parent?.querySelector?.('[data-agy-supplier-trigger-effort]')
    if (!selected) {
      trigger.removeAttribute('data-agy-supplier-active')
      parent?.removeAttribute?.('data-agy-supplier-effort-host')
      label?.remove()
      existingEffortPill?.remove()
      parent?.querySelector?.('[data-agy-supplier-telemetry]')?.remove()
      state.effortPopoverOpen = false
      renderEffortPortal(null)
      closeTelemetryPopover()
      restoreTriggerAttributes(trigger)
      if (mixOn) trigger.setAttribute('data-agy-supplier-mix-on', 'true')
      else trigger.removeAttribute('data-agy-supplier-mix-on')
      return
    }
    trigger.removeAttribute('data-agy-supplier-mix-on')
    if (!trigger.hasAttribute('data-agy-orig-aria-saved')) {
      trigger.setAttribute('data-agy-orig-aria-saved', '1')
      const curAria = trigger.getAttribute('aria-label')
      if (curAria !== null) trigger.setAttribute('data-agy-orig-aria-label', curAria)
    }
    if (!trigger.hasAttribute('data-agy-orig-title-saved')) {
      trigger.setAttribute('data-agy-orig-title-saved', '1')
      const curTitle = trigger.getAttribute('title')
      if (curTitle !== null) trigger.setAttribute('data-agy-orig-title', curTitle)
    }
    trigger.setAttribute('data-agy-supplier-active', 'true')
    if (!label) {
      label = document.createElement('span')
      label.className = 'agy-supplier-selected-label'
      label.setAttribute('data-agy-ext-root', 'true')
      label.setAttribute('translate', 'no')
      const dot = document.createElement('b')
      const nameSpan = document.createElement('span')
      const effortEl = document.createElement('em')
      const chevron = document.createElement('i')
      chevron.className = 'agy-supplier-chevron'
      chevron.setAttribute('aria-hidden', 'true')
      label.append(dot, nameSpan, effortEl, chevron)
      trigger.appendChild(label)
    }
    const conciseLabel = (selected.providerName && selected.model && selected.providerName.toLowerCase() === selected.model.toLowerCase())
      ? selected.model
      : selected.label
    const labelSpan = label.querySelector('span')
    labelSpan.textContent = ''
    labelSpan.setAttribute('data-agy-label', conciseLabel)
    const effortEl = label.querySelector('em')
    if (effortEl) {
      effortEl.textContent = ''
      effortEl.removeAttribute('data-agy-effort')
    }
    const effortOptions = effortsForModel(selected)
    if (!effortOptions.length) {
      existingEffortPill?.remove()
      state.effortPopoverOpen = false
      renderEffortPortal(null)
      parent?.removeAttribute?.('data-agy-supplier-effort-host')
      trigger.setAttribute('aria-label', t("Select model, current: {0}{1}", selected.label, ''))
      trigger.setAttribute('title', t("外接模型：{0}", selected.label))
      renderComposerTelemetry(trigger)
      return
    }
    if (parent) {
      parent.setAttribute('data-agy-supplier-effort-host', 'true')
      let pill = existingEffortPill
      if (!pill) {
        pill = document.createElement('button')
        pill.type = 'button'
        pill.setAttribute('data-agy-supplier-trigger-effort', 'true')
        pill.setAttribute('data-agy-ext-root', 'true')
        pill.setAttribute('translate', 'no')
        const idx = Array.prototype.indexOf.call(parent.children, trigger)
        parent.insertBefore(pill, idx >= 0 ? (parent.children[idx + 1] || null) : null)
      }
      const activeEffort = normalizeEffortForModel(state.reasoning, selected)
      pill.textContent = `${effortLabel(activeEffort)} ▾`
      pill.title = `${t("思考深度")} · ${t("点击切换思考深度")}`
      pill.setAttribute('aria-expanded', state.effortPopoverOpen ? 'true' : 'false')
    }
    const activeEffort = normalizeEffortForModel(state.reasoning, selected)
    trigger.setAttribute('aria-label', t("Select model, current: {0}{1}", selected.label, activeEffort ? t(", reasoning {0}", effortLabel(activeEffort)) : ''))
    trigger.setAttribute('title', t("外接模型：{0} · 思考深度：{1}", selected.label, effortLabel(activeEffort)))
    renderComposerTelemetry(trigger)
  }

  function syncNativeModelMarks() {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) return
    for (const row of panel.querySelectorAll('[role="menuitem"]:not([data-agy-supplier-item]), [role="menuitemradio"]:not([data-agy-supplier-item])')) {
      const check = row.querySelector('svg path[d^="M382-339.38"]')?.closest('span')
        || (row.getAttribute('aria-checked') === 'true' ? row.querySelector('svg')?.closest('span') : null)
      if (!check) continue
      if (state.selected) check.setAttribute('data-agy-supplier-suppress-native-check', '')
      else check.removeAttribute('data-agy-supplier-suppress-native-check')
    }
  }

  function findMenuMount(panel) {
    const nativeItem = [...panel.querySelectorAll('[role="menuitem"]:not([data-agy-supplier-item]), [role="menuitemradio"]:not([data-agy-supplier-item])')]
      .find(el => !el.closest?.('[data-agy-supplier-menu]'))
    for (let node = nativeItem?.parentElement; node && node !== panel; node = node.parentElement) {
      const cls = String(node.className || '')
      const ov = typeof getComputedStyle === 'function' ? getComputedStyle(node).overflowY : ''
      if (/\boverflow-(?:y-)?auto\b|\boverflow-(?:y-)?scroll\b/.test(cls) || ov === 'auto' || ov === 'scroll') {
        return { container: node, selfScroll: false }
      }
    }
    const scrollBox = [...panel.querySelectorAll('[data-radix-scroll-area-viewport], [class*="overflow-y-auto"], [class*="overflow-auto"]')]
      .find(el => !el.closest?.('[data-agy-supplier-menu]'))
    if (scrollBox) return { container: scrollBox, selfScroll: false }
    return { container: panel.querySelector('.flex.flex-col.flex-grow.min-h-0') || panel, selfScroll: true }
  }

  function closeSubmenuPortal() {
    if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
    state.openSubmenu = null
    document.querySelectorAll('[data-agy-supplier-portal]').forEach(el => el.remove())
  }

  function buildInlineEffortStrip(options, { activeValue, scope = '' } = {}) {
    if (!Array.isArray(options) || !options.length) return null
    const rawActive = activeValue !== undefined
      ? activeValue
      : (state.selected ? (state.reasoning || '') : (state.pendingReasoning ?? ''))
    const activeEffort = options.some(option => option.value === rawActive) ? rawActive : ''
    const wrap = document.createElement('div')
    wrap.className = 'agy-sup-inline-effort'
    wrap.setAttribute('data-agy-supplier-effort-row', '')
    wrap.title = t("部分模型不支持调节，会自动按默认处理")
    const head = document.createElement('div')
    head.className = 'agy-sup-inline-effort-head'
    const ttl = document.createElement('span')
    ttl.textContent = t("思考深度")
    head.appendChild(ttl)
    const cur = document.createElement('span')
    cur.textContent = effortLabel(activeEffort)
    head.appendChild(cur)
    wrap.appendChild(head)
    const seg = document.createElement('div')
    seg.setAttribute('data-agy-supplier-effort-segment', '')
    for (const option of options) {
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute('data-agy-supplier-effort', option.value)
      if (scope) button.setAttribute('data-agy-supplier-effort-scope', scope)
      if (activeEffort === option.value) button.setAttribute('data-active', 'true')
      button.textContent = option.label
      if (option.hint) button.title = option.hint
      seg.appendChild(button)
    }
    wrap.appendChild(seg)
    return wrap
  }

  function renderSubmenuPortal(anchorEl) {
    document.querySelectorAll('[data-agy-supplier-portal]').forEach(el => el.remove())
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!state.openSubmenu || !panel) {
      state.openSubmenu = null
      return
    }
    const portal = document.createElement('div')
    portal.setAttribute('data-agy-supplier-portal', 'true')
    portal.setAttribute('data-agy-ext-root', 'true')
    portal.setAttribute('translate', 'no')
    portal.setAttribute('role', 'menu')

    if (state.openSubmenu.kind === 'provider') {
      const provider = state.catalog.find(p => p.id === state.openSubmenu.id)
      if (!provider || !provider.models?.length) {
        state.openSubmenu = null
        return
      }
      const head = document.createElement('div')
      head.className = 'agy-sup-portal-head'
      const hTitle = document.createElement('span')
      hTitle.textContent = provider.name
      const hCount = document.createElement('span')
      hCount.textContent = t("{0} 个", provider.models.length)
      head.append(hTitle, hCount)
      portal.appendChild(head)

      let hasSelectedInProvider = false
      for (const model of provider.models) {
        const isActive = state.selected?.ref === model.ref
        if (isActive) hasSelectedInProvider = true
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute('role', 'menuitem')
        button.setAttribute('data-agy-supplier-item', '')
        button.setAttribute('data-ref', model.ref)
        if (isActive) button.setAttribute('data-active', 'true')
        const text = document.createElement('span')
        text.className = 'model'
        text.textContent = model.model
        text.title = model.label
        button.appendChild(text)
        const modelEffortOpts = effortsForModel(model)
        if (isActive && modelEffortOpts.length) {
          const badge = document.createElement('span')
          badge.setAttribute('data-agy-supplier-effort-badge', '')
          badge.textContent = effortLabel(normalizeEffortForModel(state.reasoning, model))
          button.appendChild(badge)
        }
        const tick = document.createElement('span')
        tick.className = 'tick'
        tick.setAttribute('aria-hidden', 'true')
        tick.textContent = isActive ? '✓' : ''
        button.appendChild(tick)
        portal.appendChild(button)
        if (isActive) {
          const strip = buildInlineEffortStrip(modelEffortOpts)
          if (strip) portal.appendChild(strip)
        }
      }
      if (!hasSelectedInProvider) {
        const strip = buildInlineEffortStrip(effortsForProvider(provider))
        if (strip) portal.appendChild(strip)
      }
    } else if (state.openSubmenu.kind === 'executor') {
      const head = document.createElement('div')
      head.className = 'agy-sup-portal-head'
      const hTitle = document.createElement('span')
      hTitle.textContent = t("默认执行模型")
      head.appendChild(hTitle)
      portal.appendChild(head)

      const curExec = String(state.mixConfig?.orchestratorExecutor || '')
      const curExecModel = curExec ? modelByRef(curExec) : null
      const curExecEffort = normalizeEffortForModel(state.mixConfig?.orchestratorExecutorReasoning || '', curExecModel)
      let hasSelectedExec = false
      const addExecItem = (ref, label, modelObj = null) => {
        const isActive = curExec === ref
        const b = document.createElement('button')
        b.type = 'button'
        b.setAttribute('role', 'menuitem')
        b.setAttribute('data-agy-supplier-exec-item', '')
        b.setAttribute('data-ref', ref)
        if (isActive) b.setAttribute('data-active', 'true')
        const s = document.createElement('span')
        s.className = 'model'
        s.textContent = label
        b.appendChild(s)
        const effortOpts = modelObj ? effortsForModel(modelObj) : []
        if (isActive && ref && effortOpts.length) {
          hasSelectedExec = true
          const badge = document.createElement('span')
          badge.setAttribute('data-agy-supplier-effort-badge', '')
          badge.textContent = effortLabel(curExecEffort)
          b.appendChild(badge)
        }
        const tick = document.createElement('span')
        tick.className = 'tick'
        tick.textContent = isActive ? '✓' : ''
        b.appendChild(tick)
        portal.appendChild(b)
        if (isActive && ref && effortOpts.length) {
          const strip = buildInlineEffortStrip(effortOpts, { activeValue: curExecEffort, scope: 'executor' })
          if (strip) portal.appendChild(strip)
        }
      }
      addExecItem('', t("关闭（手动调用）"))
      for (const p of state.catalog) {
        if (!p.models?.length) continue
        const grp = document.createElement('div')
        grp.setAttribute('data-agy-supplier-group', '')
        grp.textContent = p.name
        portal.appendChild(grp)
        for (const m of p.models) addExecItem(m.ref, m.model, m)
      }
      if (!hasSelectedExec && !curExec) {
        const unionOpts = effortsForModels(allModels())
        const strip = buildInlineEffortStrip(unionOpts, { activeValue: curExecEffort, scope: 'executor' })
        if (strip) portal.appendChild(strip)
      }
    }

    document.body.appendChild(portal)
    const pRect = panel.getBoundingClientRect?.()
    const aRect = anchorEl?.getBoundingClientRect?.()
    if (pRect && (pRect.width > 0 || pRect.height > 0)) {
      const vw = globalThis.innerWidth || 1200
      const vh = globalThis.innerHeight || 800
      const left = pRect.right + 230 <= vw ? pRect.right + 6 : Math.max(8, pRect.left - 226)
      const anchorTop = aRect && aRect.height > 0 ? aRect.top : pRect.top
      const top = Math.max(8, Math.min(vh - 280, anchorTop - 6))
      portal.style.left = `${left}px`
      portal.style.top = `${top}px`
    }
  }

  function refreshMenu(force = false) {
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (!panel) {
      if (state.openSubmenu) closeSubmenuPortal()
      return
    }
    const { container: scroll, selfScroll } = findMenuMount(panel)
    let section = panel.querySelector('[data-agy-supplier-menu]')
    const activeEffort = state.selected ? (state.reasoning || '') : (state.pendingReasoning ?? '')
    const openKey = state.openSubmenu ? `${state.openSubmenu.kind}:${state.openSubmenu.id || ''}` : ''
    const signature = JSON.stringify([state.catalog, state.selected?.ref || '', activeEffort, state.pendingReasoning, state.mixConfig, openKey])
    if (section && section.parentElement !== scroll) {
      scroll.appendChild(section)
    }
    if (section) {
      section.setAttribute('data-agy-supplier-scroll', selfScroll ? 'self' : 'host')
    }
    if (section && !force && section.getAttribute('data-signature') === signature) return
    if (!section) {
      section = document.createElement('div')
      section.setAttribute('data-agy-supplier-menu', '')
      section.setAttribute('data-agy-ext-root', 'true')
      section.setAttribute('translate', 'no')
      section.setAttribute('data-agy-supplier-scroll', selfScroll ? 'self' : 'host')
      scroll.appendChild(section)
    }
    section.setAttribute('data-signature', signature)
    section.replaceChildren()
    const heading = document.createElement('div')
    heading.setAttribute('data-agy-supplier-heading', '')
    const title = document.createElement('span')
    title.textContent = t("外接模型")
    const count = document.createElement('small')
    count.textContent = t("{0} 个", allModels().length)
    heading.append(title, count)
    section.appendChild(heading)

    if (!state.catalog.length) {
      const empty = document.createElement('div')
      empty.setAttribute('data-agy-supplier-empty', '')
      empty.textContent = t("暂无外接模型，请先在 Powertools → 高级功能中添加，或编辑 ~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json。")
      section.appendChild(empty)
    } else {
      for (const provider of state.catalog) {
        if (!provider.models?.length) continue
        const isProvSelected = state.selected?.providerId === provider.id
        const isOpen = state.openSubmenu?.kind === 'provider' && state.openSubmenu.id === provider.id
        const row = document.createElement('button')
        row.type = 'button'
        row.setAttribute('role', 'menuitem')
        row.setAttribute('data-agy-supplier-provider', provider.id)
        if (isOpen) row.setAttribute('data-open', 'true')
        const left = document.createElement('span')
        left.className = 'agy-sup-prov-left'
        if (isProvSelected) {
          const dot = document.createElement('span')
          dot.className = 'agy-sup-prov-dot'
          left.appendChild(dot)
        }
        const name = document.createElement('span')
        name.className = 'agy-sup-prov-name'
        name.textContent = provider.name
        left.appendChild(name)

        const right = document.createElement('span')
        right.className = 'agy-sup-prov-right'
        if (isProvSelected && state.selected?.model) {
          const activePill = document.createElement('span')
          activePill.className = 'agy-sup-prov-active'
          activePill.textContent = state.selected.model
          right.appendChild(activePill)
        } else {
          const num = document.createElement('span')
          num.textContent = String(provider.models.length)
          right.appendChild(num)
        }
        const arrow = document.createElement('span')
        arrow.textContent = '▸'
        right.appendChild(arrow)
        row.append(left, right)
        section.appendChild(row)
      }
    }

    if (!state.mixConfig?.hideMenuControls) {
    const execBtn = document.createElement('button')
    execBtn.type = 'button'
    execBtn.setAttribute('role', 'menuitem')
    execBtn.setAttribute('data-agy-supplier-exec-trigger', 'true')
    if (state.openSubmenu?.kind === 'executor') execBtn.setAttribute('data-open', 'true')
    const execLeft = document.createElement('span')
    execLeft.className = 'agy-sup-prov-left'
    const execTitle = document.createElement('span')
    execTitle.className = 'agy-sup-prov-name'
    execTitle.textContent = t("外接执行")
    execLeft.appendChild(execTitle)
    const execRight = document.createElement('span')
    execRight.className = 'agy-sup-prov-right'
    const execCurRef = String(state.mixConfig?.orchestratorExecutor || '')
    const execCurModel = execCurRef ? modelByRef(execCurRef) : null
    const execCurEffort = normalizeEffortForModel(state.mixConfig?.orchestratorExecutorReasoning || '', execCurModel)
    const execVal = document.createElement('span')
    execVal.className = execCurModel ? 'agy-sup-prov-active' : ''
    execVal.textContent = execCurModel ? execCurModel.model : t("关闭（手动调用）")
    execRight.appendChild(execVal)
    if (execCurModel && effortsForModel(execCurModel).length && execCurEffort) {
      const execEffortBadge = document.createElement('span')
      execEffortBadge.setAttribute('data-agy-supplier-effort-badge', '')
      execEffortBadge.textContent = effortLabel(execCurEffort)
      execRight.appendChild(execEffortBadge)
    }
    const execArrow = document.createElement('span')
    execArrow.textContent = '▸'
    execRight.appendChild(execArrow)
    execBtn.append(execLeft, execRight)
    section.appendChild(execBtn)

    const mixBox = document.createElement('div')
    mixBox.setAttribute('data-agy-supplier-mix-box', '')
    const toolsRow = document.createElement('div')
    toolsRow.setAttribute('data-agy-supplier-tools-row', '')
    const toolsLabel = document.createElement('span')
    toolsLabel.textContent = t("操作权限")
    const toolsSeg = document.createElement('div')
    toolsSeg.setAttribute('data-agy-supplier-tools-seg', '')
    const curToolsMode = state.mixConfig?.chatToolsMode || 'web_readonly'
    for (const opt of CHAT_TOOLS) {
      const tb = document.createElement('button')
      tb.type = 'button'
      tb.setAttribute('data-agy-supplier-chat-tools', opt.value)
      if (curToolsMode === opt.value) tb.setAttribute('data-active', 'true')
      tb.textContent = opt.label
      if (opt.hint) tb.title = opt.hint
      toolsSeg.appendChild(tb)
    }
    toolsRow.append(toolsLabel, toolsSeg)
    mixBox.appendChild(toolsRow)

    const mixItems = [
      { key: 'blindReviewMix', title: t("交叉复核"), note: t("复杂任务自动找其他模型一起把关") },
      { key: 'swarmMix', title: t("蜂群协作"), note: t("开蜂群时自动让外接模型参与分工") },
      { key: 'teamworkMix', title: t("团队协作"), note: t("支持 /teamwork 混合调度并自由指认模型") },
    ]
    for (const item of mixItems) {
      const checked = Boolean(state.mixConfig?.[item.key])
      const row = document.createElement('div')
      row.className = 'agy-sup-mix-row'
      row.setAttribute('data-agy-supplier-mix-row', item.key)
      const copy = document.createElement('div')
      copy.className = 'agy-sup-mix-copy'
      const titleEl = document.createElement('div')
      titleEl.className = 'agy-sup-mix-title'
      titleEl.textContent = item.title
      const noteEl = document.createElement('div')
      noteEl.className = 'agy-sup-mix-note'
      noteEl.textContent = item.note
      copy.append(titleEl, noteEl)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'agy-sup-switch'
      btn.setAttribute('role', 'switch')
      btn.setAttribute('aria-checked', checked ? 'true' : 'false')
      btn.setAttribute('aria-label', item.title)
      btn.setAttribute('data-agy-supplier-mix-toggle', item.key)
      const thumb = document.createElement('span')
      thumb.className = 'agy-sup-switch-thumb'
      thumb.setAttribute('aria-hidden', 'true')
      btn.appendChild(thumb)
      row.append(copy, btn)
      mixBox.appendChild(row)
    }
    const remoteCtx = detectRemoteSshContext()
    if (remoteCtx.isRemote && remoteCtx.remoteHost) {
      const sshNote = document.createElement('div')
      sshNote.setAttribute('data-agy-supplier-ssh-note', 'true')
      sshNote.className = 'agy-sup-mix-note'
      sshNote.style.padding = '2px 8px 0'
      sshNote.textContent = t("SSH 远端 ({0})：设置保存在本机，请在右侧控制台一键同步", remoteCtx.remoteHost)
      mixBox.appendChild(sshNote)
    }
    section.appendChild(mixBox)
    }
  }

  function closeMenu() {
    const trigger = findTrigger()
    if (trigger?.getAttribute('aria-expanded') === 'true' || trigger?.getAttribute('data-state') === 'open') {
      trigger.click()
      return
    }
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (panel) {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: false }))
    }
  }

  function selectFromMenu(ref) {
    const model = modelByRef(ref)
    if (!model) return
    saveSelection(model)
    closeMenu()
  }

  function ensureBindings() {
    const bridge = globalThis.__agySupplierBridge
    if (typeof bridge === 'function') state.bridgeReady = true
    return state.bridgeReady
  }

  function escapeHtml(text) {
    return String(text || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }

  function formatInlineLabel(raw) {
    return escapeHtml(raw)
      .replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  }

  function normalizeLinkTarget(raw) {
    const trimmed = String(raw || '').trim()
    if (/^https?:\/\//i.test(trimmed)) return /\s/.test(trimmed) ? '' : trimmed
    if (/^file:\/\//i.test(trimmed)) return trimmed
    if (/^[A-Za-z]:[/\\]/.test(trimmed)) return `file:///${trimmed.replace(/\\/g, '/')}`
    if (/^\/[^/\s]/.test(trimmed)) return `file://${trimmed}`
    return ''
  }

  function buildLinkHtml(labelHtml, url) {
    if (/^file:\/\//i.test(url)) {
      return `<button type="button" class="agy-supplier-file-link" data-agy-supplier-file-link="${escapeHtml(url)}" title="${escapeHtml(url)}">${labelHtml}</button>`
    }
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" data-agy-supplier-ext-link="true">${labelHtml}</a>`
  }

  function trimTrailingUrlPunct(rawUrl) {
    let url = rawUrl
    let trailing = ''
    while (url.length > 0) {
      const last = url[url.length - 1]
      if (/[.,;:!?。，；！？、'"》）】]/.test(last)) {
        trailing = last + trailing
        url = url.slice(0, -1)
        continue
      }
      if (last === ')' && (url.split('(').length - 1) < (url.split(')').length - 1)) {
        trailing = last + trailing
        url = url.slice(0, -1)
        continue
      }
      break
    }
    return [url, trailing]
  }

  function replaceMarkdownLinks(text, replacer) {
    const s = String(text || '')
    const n = s.length
    let out = ''
    let i = 0
    while (i < n) {
      const openBracket = s.indexOf('[', i)
      if (openBracket < 0) {
        out += s.slice(i)
        break
      }
      out += s.slice(i, openBracket)
      let j = openBracket + 1
      let closeBracket = -1
      while (j < n) {
        const ch = s.charCodeAt(j)
        if (ch === 10 || ch === 91) break // '\n' or '['
        if (ch === 93) { closeBracket = j; break } // ']'
        j++
      }
      if (closeBracket < 0) {
        out += s.slice(openBracket, j)
        i = j
        continue
      }
      if (closeBracket === openBracket + 1 || s.charCodeAt(closeBracket + 1) !== 40) {
        out += s.slice(openBracket, closeBracket + 1)
        i = closeBracket + 1
        continue
      }
      const targetStart = closeBracket + 2
      let k = targetStart
      let depth = 1
      let closeParen = -1
      while (k < n) {
        const ch = s.charCodeAt(k)
        if (ch === 10) break
        if (ch === 40) depth++
        else if (ch === 41) {
          depth--
          if (depth === 0) { closeParen = k; break }
        }
        k++
      }
      if (closeParen < 0 || closeParen === targetStart) {
        out += s.slice(openBracket, targetStart)
        i = targetStart
        continue
      }
      const full = s.slice(openBracket, closeParen + 1)
      const label = s.slice(openBracket + 1, closeBracket)
      const rawTarget = s.slice(targetStart, closeParen)
      out += replacer(full, label, rawTarget)
      i = closeParen + 1
    }
    return out
  }

  function inlineMarkdown(text) {
    const placeholders = []
    const hold = html => {
      const token = `\x00AGY${placeholders.length}\x00`
      placeholders.push(html)
      return token
    }
    let work = String(text || '')
    work = work.replace(/(`+)([^`\n]+?)\1/g, (_, _ticks, code) => hold(`<code>${escapeHtml(code)}</code>`))
    work = replaceMarkdownLinks(work, (full, label, rawTarget) => {
      const url = normalizeLinkTarget(rawTarget)
      if (!url) return full
      return hold(buildLinkHtml(formatInlineLabel(label), url))
    })
    work = work.replace(/(^|[\s(>：:，,;；、【「『（])((?:https?:\/\/|file:\/\/\/)[^\s<>"'`\x00]+)/gi, (full, prefix, rawUrl, offset, src) => {
      // Do not turn an unclosed Markdown link `[label](url` into a premature link mid-stream.
      if (prefix === '(' && offset > 0 && src[offset - 1] === ']') return full
      const [cleanUrl, trailing] = trimTrailingUrlPunct(rawUrl)
      if (!cleanUrl || /^(?:https?:\/\/|file:\/\/\/)$/i.test(cleanUrl)) return full
      return `${prefix}${hold(buildLinkHtml(escapeHtml(cleanUrl), cleanUrl))}${trailing}`
    })
    work = formatInlineLabel(work)
    return work.replace(/\x00AGY(\d+)\x00/g, (_, idx) => placeholders[Number(idx)] || '')
  }

  function renderCodeBlock(codeLines, lang) {
    const cleanLang = String(lang || '').trim()
    const codeText = codeLines.join('\n')
    return `<div class="agy-supplier-codewrap"><div class="agy-supplier-codehead"><span>${cleanLang ? escapeHtml(cleanLang) : escapeHtml(t("code"))}</span><button type="button" class="agy-supplier-action" data-agy-supplier-copy-code>${escapeHtml(t("复制代码"))}</button></div><pre${cleanLang ? ` data-lang="${escapeHtml(cleanLang)}"` : ''}><code>${escapeHtml(codeText)}</code></pre></div>`
  }

  function splitTableCells(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    return trimmed.split('|').map(cell => cell.trim())
  }

  function isTableSeparator(line) {
    return /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line)
  }

  function renderMarkdown(source) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n')
    const html = []
    let paragraph = []
    let quoteLines = []
    let list = ''
    let inCode = false
    let fenceMarker = ''
    let codeLang = ''
    let code = []

    const flushParagraph = () => {
      if (!paragraph.length) return
      html.push(`<p>${paragraph.map(inlineMarkdown).join('<br>')}</p>`)
      paragraph = []
    }
    const flushQuote = () => {
      if (!quoteLines.length) return
      html.push(`<blockquote>${quoteLines.map(inlineMarkdown).join('<br>')}</blockquote>`)
      quoteLines = []
    }
    const closeList = () => {
      if (!list) return
      html.push(`</${list}>`)
      list = ''
    }
    const flushCode = () => {
      if (!inCode && !code.length) return
      html.push(renderCodeBlock(code, codeLang))
      code = []
      codeLang = ''
      fenceMarker = ''
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (inCode) {
        const closeRe = new RegExp(`^\\s*${fenceMarker[0]}{${fenceMarker.length},}\\s*$`)
        if (closeRe.test(line)) {
          inCode = false
          flushCode()
        } else {
          code.push(line)
        }
        continue
      }
      const fence = line.match(/^\s*(```+|~~~+)(.*)$/)
      if (fence) {
        flushParagraph()
        flushQuote()
        closeList()
        inCode = true
        fenceMarker = fence[1]
        codeLang = fence[2].trim()
        continue
      }
      if (!line.trim()) {
        flushParagraph()
        flushQuote()
        closeList()
        continue
      }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        flushParagraph()
        flushQuote()
        closeList()
        html.push('<hr>')
        continue
      }
      const heading = line.match(/^(#{1,6})\s+(.+)$/)
      if (heading) {
        flushParagraph()
        flushQuote()
        closeList()
        const level = heading[1].length
        html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
        continue
      }
      const quote = line.match(/^>\s?(.*)$/)
      if (quote) {
        flushParagraph()
        closeList()
        quoteLines.push(quote[1])
        continue
      }
      flushQuote()

      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushParagraph()
        closeList()
        const headers = splitTableCells(line)
        i += 1
        const rows = []
        while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) {
          i += 1
          rows.push(splitTableCells(lines[i]))
        }
        const th = headers.map(h => `<th>${inlineMarkdown(h)}</th>`).join('')
        const tb = rows.map(r => `<tr>${headers.map((_, idx) => `<td>${inlineMarkdown(r[idx] || '')}</td>`).join('')}</tr>`).join('')
        html.push(`<table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table>`)
        continue
      }

      const bullet = line.match(/^\s*[-*+]\s+(.+)$/)
      if (bullet) {
        flushParagraph()
        if (list !== 'ul') { closeList(); html.push('<ul>'); list = 'ul' }
        const task = bullet[1].match(/^\[([ xX])\]\s+(.+)$/)
        if (task) {
          const checked = task[1].toLowerCase() === 'x' ? ' checked' : ''
          html.push(`<li class="agy-supplier-task"><input type="checkbox" disabled${checked}>${inlineMarkdown(task[2])}</li>`)
        } else {
          html.push(`<li>${inlineMarkdown(bullet[1])}</li>`)
        }
        continue
      }
      const ordered = line.match(/^\s*\d+\.\s+(.+)$/)
      if (ordered) {
        flushParagraph()
        if (list !== 'ol') { closeList(); html.push('<ol>'); list = 'ol' }
        html.push(`<li>${inlineMarkdown(ordered[1])}</li>`)
        continue
      }
      closeList()
      paragraph.push(line)
    }
    if (inCode) flushCode()
    flushQuote()
    flushParagraph()
    closeList()
    return html.join('')
  }

  function isInsideSupplierOrComposer(node) {
    return Boolean(node?.closest?.('.agy-supplier-turn, [data-agy-supplier-thread], [data-testid="agent-input-box"]'))
  }

  function restoreEmptyPlaceholder(root) {
    if (!root) return
    root.querySelectorAll('[data-agy-supplier-hide-empty]').forEach(el => {
      el.removeAttribute('data-agy-supplier-hide-empty')
    })
  }

  function findThread() {
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (!view) return null
    const lastUser = [...view.querySelectorAll('[data-testid="user-input-step"]')].at(-1)
    for (let node = lastUser?.parentElement; node && node !== view; node = node.parentElement) {
      const cls = String(node.className || '')
      if (cls.includes('gap-y-3') && node.querySelectorAll('[data-turn-content]').length) {
        restoreEmptyPlaceholder(view)
        return node
      }
    }
    const viewport = view.querySelector('[data-testid="autoscroll-viewport"]') || view.querySelector('.h-full.overflow-y-auto')
    const searchRoot = viewport || view
    const thread = [...searchRoot.querySelectorAll('.relative.flex.flex-col.gap-y-3, .flex.flex-col.gap-y-3')]
      .find(node => !isInsideSupplierOrComposer(node))
    if (thread) {
      restoreEmptyPlaceholder(view)
      return thread
    }
    if (!viewport) return null
    const col = viewport.querySelector('.mx-auto.w-full')
    const host = col || viewport
    let supThread = host.querySelector(':scope > [data-agy-supplier-thread]')
    if (!supThread) {
      supThread = document.createElement('div')
      supThread.setAttribute('data-agy-supplier-thread', '')
      supThread.setAttribute('data-agy-ext-root', 'true')
      supThread.setAttribute('translate', 'no')
      host.prepend(supThread)
    }
    return supThread
  }

  function getScrollContainers() {
    const containers = []
    const view = document.querySelector('[data-testid="conversation-view"]')
    const viewport = view?.querySelector('[data-testid="autoscroll-viewport"]') || view?.querySelector('.h-full.overflow-y-auto')
    if (viewport) containers.push(viewport)
    const thread = findThread()
    for (let node = thread?.parentElement; node && node !== view?.parentElement; node = node.parentElement) {
      if (containers.includes(node)) continue
      const overflow = typeof getComputedStyle === 'function' ? getComputedStyle(node).overflowY : 'auto'
      if (overflow === 'auto' || overflow === 'scroll') containers.push(node)
    }
    if (view && !containers.includes(view)) containers.push(view)
    return containers
  }

  function isNearBottom(threshold = 120) {
    const containers = getScrollContainers()
    if (!containers.length) return true
    for (const c of containers) {
      const clientH = c.clientHeight || 0
      const scrollH = c.scrollHeight || 0
      if (!clientH || scrollH <= clientH + 4) continue
      // Only check the primary scrollable container (viewport) so outer wrappers
      // with minor overflow don't falsely trigger auto-scroll when user scrolled up.
      return scrollH - c.scrollTop - clientH <= threshold
    }
    return true
  }

  function scrollConversationToBottom() {
    for (const c of getScrollContainers()) {
      c.scrollTop = c.scrollHeight
    }
  }

  function refreshNativeTurnCount(convId = conversationId()) {
    if (!convId || convId === '/' || state.nativeCountInflight.has(convId)) return
    const service = nativeService()
    if (typeof service?.getCascadeTrajectory !== 'function') return
    state.nativeCountInflight.add(convId)
    void service.getCascadeTrajectory({ cascadeId: convId })
      .then(res => {
        const flags = dialogFromSteps(res?.trajectory?.steps).map(m => m.role === 'user')
        const prev = state.nativeCountCache.get(convId)
        if (flags.length > 0 && (!prev || prev.length !== flags.length)) {
          state.nativeCountCache.set(convId, flags)
          if (convId === conversationId()) syncTurns()
        }
      })
      .catch(() => {})
      .finally(() => { state.nativeCountInflight.delete(convId) })
  }

  function renderTurn(turn, { live = false, convId = conversationId() } = {}) {
    const section = document.createElement('section')
    section.className = 'agy-supplier-turn'
    section.setAttribute('data-agy-supplier-turn', turn.id)
    section.setAttribute('data-agy-supplier-conversation', convId)
    section.setAttribute('data-agy-ext-root', 'true')
    section.setAttribute('translate', 'no')
    if (turn.pending) section.setAttribute('data-agy-supplier-pending', 'true')
    const user = document.createElement('div')
    user.className = 'agy-supplier-user'
    if (Array.isArray(turn.images) && turn.images.length) {
      const imgWrap = document.createElement('div')
      imgWrap.className = 'agy-supplier-user-images'
      for (const src of turn.images) {
        if (typeof src !== 'string' || !src.startsWith('data:image/')) continue
        const img = document.createElement('img')
        img.setAttribute('src', src)
        img.setAttribute('alt', '')
        imgWrap.appendChild(img)
      }
      if (imgWrap.children.length) user.appendChild(imgWrap)
    } else if (turn.imageCount > 0) {
      const tagImg = document.createElement('div')
      tagImg.className = 'agy-supplier-effort-note'
      tagImg.textContent = turn.imageCount > 1 ? `${t("[图片]")} ×${turn.imageCount}` : t("[图片]")
      user.appendChild(tagImg)
    }
    if (turn.prompt) {
      const bubble = document.createElement('div')
      bubble.textContent = turn.prompt
      user.appendChild(bubble)
      const uActions = document.createElement('div')
      uActions.className = 'agy-supplier-user-actions'
      const copyUser = document.createElement('button')
      copyUser.type = 'button'
      copyUser.className = 'agy-supplier-action'
      copyUser.setAttribute('data-agy-supplier-copy-user', turn.id)
      copyUser.textContent = t("复制")
      uActions.appendChild(copyUser)
      user.appendChild(uActions)
    }
    const assistant = document.createElement('div')
    assistant.className = 'agy-supplier-assistant'
    const meta = document.createElement('div')
    meta.className = 'agy-supplier-meta'
    const mark = document.createElement('b')
    mark.textContent = '◆'
    const name = document.createElement('span')
    name.textContent = turn.label
    const tag = document.createElement('span')
    tag.textContent = t("· 外接")
    const time = document.createElement('span')
    time.textContent = new Date(turn.at || Date.now()).toLocaleTimeString(locale === 'vi' ? 'vi-VN' : locale, { hour: '2-digit', minute: '2-digit' })
    meta.append(mark, name, tag, time)
    if (!turn.pending && turn.durationMs >= 200) {
      const dur = document.createElement('span')
      dur.className = 'agy-supplier-effort-note'
      dur.textContent = `· ${formatSeconds(turn.durationMs)}`
      meta.appendChild(dur)
    }
    if (turn.effort) {
      const effort = document.createElement('span')
      effort.textContent = t("· 思考：{0}", effortLabel(turn.effort))
      meta.appendChild(effort)
      if (!turn.pending && !turn.trace && !turn.error && !turn.stopped) {
        const missing = document.createElement('span')
        missing.className = 'agy-supplier-effort-note'
        missing.textContent = t("· 无思考过程")
        meta.appendChild(missing)
      }
    }
    if (turn.stopped) {
      const stopped = document.createElement('span')
      stopped.className = 'agy-supplier-effort-note'
      stopped.textContent = t("· 已停止")
      meta.appendChild(stopped)
    }
    const fmtTok = n => {
      const v = Number(n) || 0
      if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 === 0 ? 0 : 1)}M`
      if (v >= 1000) return `${(v / 1000).toFixed(v >= 100_000 ? 0 : 1)}k`
      return String(Math.round(v))
    }
    const m = turn.metrics && typeof turn.metrics === 'object' ? turn.metrics : null
    if (!turn.pending && m) {
      if (m.tokPerSec > 0) {
        const spd = document.createElement('span')
        spd.className = 'agy-supplier-effort-note'
        spd.textContent = `· ${m.tokPerSec} tok/s`
        const detail = m.reasoningTokens > 0
          ? `输出 ${fmtTok(m.outputTokens)} tok（含思考 ${fmtTok(m.reasoningTokens)}）`
          : `输出 ${fmtTok(m.outputTokens)} tok`
        spd.title = detail
        meta.appendChild(spd)
      }
      if (m.inputTokens > 0 && typeof m.cacheHitPct === 'number') {
        const cache = document.createElement('span')
        cache.className = 'agy-supplier-effort-note'
        cache.textContent = `· 缓存 ${m.cacheHitPct}%`
        cache.title = `缓存命中 ${fmtTok(m.cachedTokens)} / 输入 ${fmtTok(m.inputTokens)} tok`
        if (m.cacheHitPct >= 50) cache.style.color = '#4ade80'
        meta.appendChild(cache)
      }
      if (m.contextTokens > 0 && m.contextWindow > 0) {
        const ctx = document.createElement('span')
        ctx.className = 'agy-supplier-effort-note'
        ctx.textContent = `· 上下文 ${fmtTok(m.contextTokens)}/${fmtTok(m.contextWindow)} (${m.contextPct}%)`
        ctx.title = `当前上下文占用 ${m.contextTokens.toLocaleString()} / ${m.contextWindow.toLocaleString()} tokens`
        if (m.contextPct >= 90) ctx.style.color = '#f87171'
        else if (m.contextPct >= 75) ctx.style.color = '#fbbf24'
        meta.appendChild(ctx)
      }
    }
    let details = null
    if (turn.trace && String(turn.trace).trim()) {
      details = document.createElement('details')
      details.className = 'agy-supplier-thinking'
      const summary = document.createElement('summary')
      const sLabel = document.createElement('span')
      sLabel.className = 'agy-supplier-thinking-label'
      sLabel.textContent = turn.thinkMs >= 500
        ? t("思考过程 · {0} · {1} 字", formatSeconds(turn.thinkMs), String(turn.trace).length)
        : t("思考过程 · {0} 字", String(turn.trace).length)
      const copyTrace = document.createElement('button')
      copyTrace.type = 'button'
      copyTrace.className = 'agy-supplier-action'
      copyTrace.setAttribute('data-agy-supplier-copy-trace', turn.id)
      copyTrace.textContent = t("复制思考")
      summary.append(sLabel, copyTrace)
      const trace = document.createElement('div')
      trace.className = 'trace'
      trace.textContent = turn.trace
      details.append(summary, trace)
    }
    let toolsEl = null
    if (Array.isArray(turn.tools) && turn.tools.length) {
      toolsEl = document.createElement('details')
      toolsEl.className = 'agy-supplier-tools'
      const tSum = document.createElement('summary')
      const running = turn.tools.find(t => t.status === 'running')
      const names = [...new Set(turn.tools.map(t => t.name))].slice(0, 4).join(', ')
      tSum.textContent = running
        ? t("正在调用 {0}… ({1})", running.name, turn.tools.length)
        : t("工具调用 · {0} 次 ({1})", turn.tools.length, names)
      const tList = document.createElement('div')
      tList.className = 'agy-supplier-tools-list'
      for (const item of turn.tools) {
        const row = document.createElement('div')
        row.className = 'agy-supplier-tool-item'
        const dot = document.createElement('span')
        dot.className = 'agy-supplier-tool-dot'
        dot.setAttribute('data-status', item.status || 'running')
        const txt = document.createElement('span')
        const argHint = item.args?.role || item.args?.query || item.args?.url || item.args?.path || item.args?.pattern || item.args?.command || item.args?.sessionId || ''
        txt.textContent = `${item.name}${argHint ? `(${String(argHint).slice(0, 50)})` : ''}${item.summary ? ` → ${diagnostic(item.summary)}` : ''}`
        row.append(dot, txt)
        tList.appendChild(row)
      }
      toolsEl.append(tSum, tList)
    }
    const body = document.createElement('div')
    body.className = 'agy-supplier-body'
    const runningTool = Array.isArray(turn.tools) ? turn.tools.find(t => t.status === 'running') : null
    if (turn.error) {
      body.setAttribute('data-error', '')
      body.textContent = diagnostic(turn.error)
    } else if (turn.answer) {
      body.innerHTML = renderMarkdown(turn.answer)
    } else if (turn.pending && runningTool) {
      body.textContent = t("正在执行 {0}…", runningTool.name)
    } else if (turn.pending && turn.trace) {
      body.textContent = t("正在思考…")
    } else {
      body.textContent = turn.pending ? t("连接中…") : (turn.stopped ? t("已停止") : '')
    }
    if (turn.pending && !turn.error) {
      const caret = document.createElement('span')
      caret.className = 'agy-supplier-caret'
      body.appendChild(caret)
    }
    const actions = document.createElement('div')
    actions.className = 'agy-supplier-actions'
    if (turn.pending) {
      const stop = document.createElement('button')
      stop.type = 'button'
      stop.className = 'agy-supplier-action'
      stop.setAttribute('data-agy-supplier-stop', turn.id)
      stop.textContent = t("停止")
      actions.appendChild(stop)
    } else {
      if (turn.answer) {
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.className = 'agy-supplier-action'
        copy.setAttribute('data-agy-supplier-copy', turn.id)
        copy.textContent = t("复制")
        actions.appendChild(copy)
      }
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'agy-supplier-action'
      retry.setAttribute('data-agy-supplier-retry', turn.id)
      retry.textContent = t("重试")
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'agy-supplier-action'
      del.setAttribute('data-agy-supplier-delete', turn.id)
      del.textContent = t("删除")
      actions.append(retry, del)
    }
    assistant.append(meta, ...(details ? [details] : []), ...(toolsEl ? [toolsEl] : []), body, actions)
    section.append(user, assistant)
    if (live) {
      const thread = findThread()
      if (thread) {
        thread.appendChild(section)
        scrollConversationToBottom()
      }
    }
    return section
  }

  function reconcileStalePending(convId = conversationId()) {
    const key = historyKeyFor(convId)
    const history = readHistory(key)
    let changed = false
    for (const turn of history) {
      if (turn.pending && !state.pending.has(turn.id)) {
        turn.pending = false
        if (!turn.error && !turn.stopped) {
          turn.error = "连接已中断或页面已刷新，请求未完成"
        }
        changed = true
      }
    }
    if (changed) writeHistory(history, key)
  }

  function activePendingForConversation(convId = conversationId()) {
    let found = ''
    for (const id of state.pending) {
      if ((state.requestConversations.get(id) || conversationId()) === convId) found = id
    }
    return found
  }

  function findSendButton(composer) {
    if (!composer) return null
    const explicit = composer.querySelector('[data-testid="send-button"]')
    if (explicit && (isButtonVisible(explicit) || explicit.hasAttribute('data-agy-supplier-hidden-anchor'))) return explicit
    for (const btn of composer.querySelectorAll('button, [role="button"]')) {
      if (btn.hasAttribute('data-agy-supplier-composer-stop') || btn.hasAttribute('data-agy-supplier-send')) continue
      if (!isButtonVisible(btn) && !btn.hasAttribute('data-agy-supplier-hidden-anchor')) continue
      const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('data-agy-original-aria-label') || ''} ${btn.title || ''} ${btn.getAttribute('data-testid') || ''}`
      if (/send|submit|发送|傳送|gửi|送信|전송/i.test(label) && !/record|voice|attach|upload|stop|cancel|停止|取消/i.test(label)) {
        return btn
      }
    }
    return null
  }

  function hasComposerInput(composer) {
    const ed = findEditor(composer)
    if (readEditorText(ed).trim()) return true
    try { if ((nativeInputBox(composer)?.getMediaAttachments?.()?.length || 0) > 0) return true } catch {}
    return Boolean(composer?.querySelector?.('img:not([data-agy-ext-root] img)'))
  }

  function clearHiddenAnchors(composer, keepSet = null) {
    if (!composer) return
    composer.querySelectorAll('[data-agy-supplier-hidden-anchor]').forEach(el => {
      if (!keepSet || !keepSet.has(el)) el.removeAttribute('data-agy-supplier-hidden-anchor')
    })
  }

  function isButtonVisible(btn) {
    if (!btn || btn.hidden) return false
    if (btn.style?.display === 'none' || btn.style?.visibility === 'hidden' || btn.style?.opacity === '0' || btn.getAttribute?.('aria-hidden') === 'true') return false
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(btn) : null
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) return false
    if (typeof btn.getBoundingClientRect === 'function') {
      const rect = btn.getBoundingClientRect()
      if (rect && (rect.width === 0 || rect.height === 0)) return false
    }
    return true
  }

  function isReplaceableRightSlotButton(btn) {
    if (!btn) return false
    const testId = btn.getAttribute('data-testid') || ''
    const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('data-agy-original-aria-label') || ''} ${btn.title || ''} ${testId}`
    if (/send|submit|发送|傳送|gửi|送信|전송/i.test(label) && !/attach|upload|stop|cancel|停止|取消/i.test(label)) return true
    if (/live|voice|talk|audio|dictat|speech|mic|语音|实时|说话|通话|录音|麦克风/i.test(label)) return true
    if (typeof btn.getBoundingClientRect === 'function') {
      const r = btn.getBoundingClientRect()
      if (r && r.width > 0 && r.height > 0) return r.width <= 48 && r.height <= 48
    }
    const text = (btn.textContent || '').replace(/\s+/g, '').trim()
    return (!text && Boolean(btn.querySelector?.('svg'))) || text.length <= 2
  }

  function sameSlotSiblingButtons(anchor, allButtons) {
    if (!anchor) return [anchor].filter(Boolean)
    const out = [anchor]
    const aRect = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null
    for (const btn of allButtons) {
      if (btn === anchor) continue
      if (btn.parentElement === anchor.parentElement && aRect && typeof btn.getBoundingClientRect === 'function') {
        const r = btn.getBoundingClientRect()
        if (r && r.width > 0 && r.height > 0 && Math.abs(r.left - aRect.left) <= 12 && Math.abs(r.right - aRect.right) <= 12) {
          out.push(btn)
        }
      }
    }
    return out
  }

  function findComposerActionAnchor(composer) {
    if (!composer) return { anchor: null, hideAnchor: false, hideTargets: [], container: null, size: 0 }
    const trigger = composer.querySelector('[data-testid="model-selector-trigger"]')
    const editor = findEditor(composer)
    const rawNativeBtns = [...composer.querySelectorAll('button, [role="button"]')].filter(btn => {
      if (btn.hasAttribute('data-agy-supplier-composer-stop') || btn.hasAttribute('data-agy-supplier-send')) return false
      if (btn.closest?.('[data-agy-ext-root], [data-agy-supplier-menu]')) return false
      if (editor?.contains?.(btn)) return false
      if (trigger && (btn === trigger || trigger.contains?.(btn) || btn.contains?.(trigger))) return false
      return true
    })

    const sendBtn = findSendButton(composer)
    if (sendBtn) {
      let size = 0
      if (!sendBtn.hasAttribute('data-agy-supplier-hidden-anchor') && typeof sendBtn.getBoundingClientRect === 'function') {
        const r = sendBtn.getBoundingClientRect()
        if (r && r.width >= 24 && r.width <= 40) size = Math.round(r.width)
      }
      const hideTargets = sameSlotSiblingButtons(sendBtn, rawNativeBtns.filter(b => isButtonVisible(b)))
      return { anchor: sendBtn, hideAnchor: true, hideTargets, container: sendBtn.parentElement, size }
    }

    const prevAnchors = [...composer.querySelectorAll('[data-agy-supplier-hidden-anchor="true"]')]
      .filter(el => el.parentElement && composer.contains(el))
    if (prevAnchors.length) {
      return { anchor: prevAnchors[0], hideAnchor: true, hideTargets: prevAnchors, container: prevAnchors[0].parentElement, size: 0 }
    }

    const allBtns = rawNativeBtns.filter(btn => isButtonVisible(btn))
    if (!allBtns.length) return { anchor: null, hideAnchor: false, hideTargets: [], container: null, size: 0 }

    const trigRect = typeof trigger?.getBoundingClientRect === 'function' ? trigger.getBoundingClientRect() : null
    const hasTrigLayout = Boolean(trigRect && trigRect.width > 0 && trigRect.height > 0)

    let candidates = allBtns
    if (trigger) {
      const afterTrigger = allBtns.filter(btn => {
        if (hasTrigLayout && typeof btn.getBoundingClientRect === 'function') {
          const r = btn.getBoundingClientRect()
          if (r && r.width > 0 && r.height > 0) {
            const sameRow = Math.abs((r.top + r.height / 2) - (trigRect.top + trigRect.height / 2)) < 48
            return sameRow && r.left >= trigRect.right - 4
          }
        }
        if (typeof trigger.compareDocumentPosition === 'function') {
          return Boolean(trigger.compareDocumentPosition(btn) & 4)
        }
        return true
      })
      if (afterTrigger.length) candidates = afterTrigger
    }

    let rightmost = candidates[candidates.length - 1]
    let bestRight = -Infinity
    let bestSize = 0
    for (const btn of candidates) {
      if (typeof btn.getBoundingClientRect === 'function') {
        const r = btn.getBoundingClientRect()
        if (r && r.width > 0 && r.height > 0 && r.right >= bestRight) {
          bestRight = r.right
          rightmost = btn
          bestSize = (r.width >= 24 && r.width <= 40) ? Math.round(r.width) : 0
        }
      }
    }

    const hideAnchor = isReplaceableRightSlotButton(rightmost)
    const hideTargets = hideAnchor ? sameSlotSiblingButtons(rightmost, allBtns) : []
    return { anchor: rightmost, hideAnchor, hideTargets, container: rightmost.parentElement, size: bestSize }
  }

  function mountComposerAction(composer, btn, slot) {
    const { anchor, hideAnchor, hideTargets, container, size } = slot || {}
    const targets = Array.isArray(hideTargets) ? hideTargets.filter(Boolean) : (hideAnchor && anchor ? [anchor] : [])
    const keepSet = new Set(targets)
    clearHiddenAnchors(composer, keepSet)
    if (size >= 24 && size <= 40) {
      btn.style.width = `${size}px`
      btn.style.height = `${size}px`
    }
    for (const target of targets) target.setAttribute('data-agy-supplier-hidden-anchor', 'true')
    if (anchor?.parentElement) {
      btn.removeAttribute('data-agy-supplier-floating')
      composer.removeAttribute('data-agy-supplier-has-floating')
      if (btn.parentElement !== anchor.parentElement || btn.previousSibling !== anchor) {
        anchor.parentElement.insertBefore(btn, anchor.nextSibling || null)
      }
    } else if (container && container !== composer) {
      btn.removeAttribute('data-agy-supplier-floating')
      composer.removeAttribute('data-agy-supplier-has-floating')
      if (btn.parentElement !== container) container.appendChild(btn)
    } else {
      btn.setAttribute('data-agy-supplier-floating', 'true')
      composer.setAttribute('data-agy-supplier-has-floating', 'true')
      if (btn.parentElement !== composer) composer.appendChild(btn)
    }

    if (typeof btn.getBoundingClientRect === 'function') {
      const br = btn.getBoundingClientRect()
      if (br && br.width > 0 && br.height > 0) {
        const trigger = composer.querySelector('[data-testid="model-selector-trigger"]')
        for (const other of composer.querySelectorAll('button, [role="button"]')) {
          if (other === btn || other.hasAttribute('data-agy-supplier-hidden-anchor')) continue
          if (other.closest?.('[data-agy-ext-root], [data-agy-supplier-menu]')) continue
          if (trigger && (other === trigger || trigger.contains?.(other) || other.contains?.(trigger))) continue
          if (typeof other.getBoundingClientRect !== 'function') continue
          const r = other.getBoundingClientRect()
          if (!r || r.width <= 0 || r.height <= 0) continue
          const ox = Math.min(br.right, r.right) - Math.max(br.left, r.left)
          const oy = Math.min(br.bottom, r.bottom) - Math.max(br.top, r.top)
          if (ox > 4 && oy > 4) other.setAttribute('data-agy-supplier-hidden-anchor', 'true')
        }
      }
    }
  }

  function isValidRunningConvId(cid) {
    const s = String(cid || '').trim()
    return Boolean(s && s !== '/' && s !== 'landing')
  }

  function getRunningConversations() {
    const byId = new Map()
    const upsert = (cid, { startedAt = 0, label = '', activeSubagents = 0 } = {}) => {
      if (!isValidRunningConvId(cid)) return
      const key = String(cid).trim()
      const prev = byId.get(key)
      if (!prev) {
        byId.set(key, {
          id: key,
          startedAt: Number(startedAt) || 0,
          ...(label ? { label: String(label) } : {}),
          activeSubagents: Math.max(0, Number(activeSubagents) || 0),
        })
      } else {
        if (startedAt && (!prev.startedAt || startedAt < prev.startedAt)) prev.startedAt = Number(startedAt)
        if (label && !prev.label) prev.label = String(label)
        prev.activeSubagents = Math.max(prev.activeSubagents, Math.max(0, Number(activeSubagents) || 0))
      }
    }
    for (const id of state.pending) {
      const cid = state.requestConversations.get(id)
      const live = state.liveTurns.get(id)
      upsert(cid, { startedAt: live?.startedAt || live?.turn?.at || 0, label: live?.turn?.label || '' })
    }
    if (Array.isArray(state.remoteRunningDirect)) {
      for (const item of state.remoteRunningDirect) {
        if (!item) continue
        upsert(item.id, { startedAt: item.startedAt || 0, label: item.label || '' })
      }
    }
    if (Array.isArray(state.workerSessions)) {
      const subCounts = new Map()
      const subStarted = new Map()
      for (const s of state.workerSessions) {
        if (!s || s.status !== 'running') continue
        const pid = String(s.parentConversationId || '').trim()
        if (!isValidRunningConvId(pid)) continue
        subCounts.set(pid, (subCounts.get(pid) || 0) + 1)
        const ts = Number(s.createdAt || s.updatedAt || 0)
        if (ts && (!subStarted.has(pid) || ts < subStarted.get(pid))) subStarted.set(pid, ts)
      }
      for (const [pid, count] of subCounts.entries()) {
        upsert(pid, { startedAt: subStarted.get(pid) || 0, activeSubagents: count })
      }
    }
    return [...byId.values()].sort((a, b) => (b.startedAt - a.startedAt) || a.id.localeCompare(b.id))
  }

  function notifyRunningChange(force = false) {
    const running = getRunningConversations()
    const sig = JSON.stringify(running.map(x => [x.id, x.activeSubagents]))
    if (!force && sig === state.lastRunningBroadcastSig) return
    state.lastRunningBroadcastSig = sig
    try {
      if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        globalThis.dispatchEvent(new CustomEvent('agy-supplier:running-change', { detail: { running } }))
      }
    } catch {}
  }

  function stopConversationRequests(convId) {
    const target = String(convId || '').trim()
    if (!isValidRunningConvId(target)) return false
    let matched = false
    for (const id of [...state.pending]) {
      if (state.requestConversations.get(id) === target) {
        matched = true
        stopRequest(id)
      }
    }
    const hasRemote = Array.isArray(state.remoteRunningDirect) && state.remoteRunningDirect.some(x => x && x.id === target)
    if (hasRemote) {
      matched = true
      try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'abortConversation', conversationId: target })) } catch {}
    }
    if (matched) notifyRunningChange(true)
    return matched
  }

  function syncComposerGenerating() {
    notifyRunningChange()
    const activeId = activePendingForConversation()
    const composers = [...document.querySelectorAll('[data-testid="agent-input-box"], .surface-composer-card')]
      .filter((el, idx, arr) => !arr.some((other, j) => j !== idx && other.contains?.(el)))
    const primary = findComposer()
    for (const composer of composers) {
      const existingStop = composer.querySelector('[data-agy-supplier-composer-stop]')
      const existingSend = composer.querySelector('[data-agy-supplier-send]')
      const isPrimary = !primary || composer === primary
      if (activeId && isPrimary) {
        composer.removeAttribute('data-agy-supplier-override-send')
        existingSend?.remove()
        composer.setAttribute('data-agy-supplier-generating', 'true')
        let stopBtn = existingStop
        if (!stopBtn) {
          stopBtn = document.createElement('button')
          stopBtn.type = 'button'
          stopBtn.className = 'agy-supplier-composer-stop'
          stopBtn.setAttribute('data-agy-ext-root', 'true')
          stopBtn.setAttribute('translate', 'no')
          stopBtn.setAttribute('aria-label', t("停止"))
          stopBtn.setAttribute('title', t("停止生成 (Esc)"))
          const sq = document.createElement('span')
          sq.setAttribute('aria-hidden', 'true')
          stopBtn.appendChild(sq)
        }
        stopBtn.setAttribute('data-agy-supplier-composer-stop', activeId)
        mountComposerAction(composer, stopBtn, findComposerActionAnchor(composer))
        continue
      }
      composer.removeAttribute('data-agy-supplier-generating')
      existingStop?.remove()
      const nativeSend = findSendButton(composer)
      const nativeDisabled = Boolean(nativeSend && (nativeSend.disabled || nativeSend.getAttribute('aria-disabled') === 'true'))
      if (state.selected && isPrimary && nativeDisabled && hasComposerInput(composer)) {
        composer.setAttribute('data-agy-supplier-override-send', 'true')
        let supSend = existingSend
        if (!supSend) {
          supSend = document.createElement('button')
          supSend.type = 'button'
          supSend.className = 'agy-supplier-composer-send'
          supSend.setAttribute('data-agy-supplier-send', 'true')
          supSend.setAttribute('data-agy-ext-root', 'true')
          supSend.setAttribute('translate', 'no')
          supSend.setAttribute('aria-label', t("发送消息"))
          supSend.setAttribute('title', t("发送给外接模型 (Enter)"))
          const arrow = document.createElement('span')
          arrow.setAttribute('aria-hidden', 'true')
          arrow.textContent = '→'
          supSend.appendChild(arrow)
        }
        mountComposerAction(composer, supSend, { anchor: nativeSend, hideAnchor: true, container: nativeSend?.parentElement, size: 0 })
      } else {
        composer.removeAttribute('data-agy-supplier-override-send')
        composer.removeAttribute('data-agy-supplier-has-floating')
        clearHiddenAnchors(composer)
        existingSend?.remove()
      }
    }
  }

  function stopRequest(id, buttonEl = null) {
    if (!id) return
    const convId = state.requestConversations.get(id) || conversationId()
    if (buttonEl) {
      buttonEl.disabled = true
      if (buttonEl.hasAttribute('data-agy-supplier-stop')) buttonEl.textContent = t("正在停止…")
    }
    const turnStop = document.querySelector(`[data-agy-supplier-stop="${safeEscape(id)}"]`)
    if (turnStop) {
      turnStop.disabled = true
      turnStop.textContent = t("正在停止…")
    }
    const compStop = document.querySelector(`[data-agy-supplier-composer-stop="${safeEscape(id)}"]`)
    if (compStop) compStop.disabled = true
    try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'abort', requestId: id })) } catch {}
    if (!state.stopTimers.has(id)) {
      const timer = setTimeout(() => {
        state.stopTimers.delete(id)
        if (state.pending.has(id)) hostApi.stopped(id, convId)
      }, 2500)
      timer.unref?.()
      state.stopTimers.set(id, timer)
    }
  }

  function syncConversationChange() {
    if (state.creating) return false
    const current = conversationId()
    if (current === state.lastConversationId) return false
    state.lastConversationId = current
    state.pendingReasoning = null
    clearLandingStatus()
    state.selected = loadSelection(current)
    state.reasoning = loadReasoning(state.selected?.ref)
    reconcileStalePending(current)
    requestHistoryFromSidecar(current)
    syncWorkspaceToSidecar()
    applyTrigger()
    refreshMenu(true)
    syncNativeModelMarks()
    syncTurns()
    syncComposerGenerating()
    syncWorkerOverview()
    syncWorkerPill()
    if (state.workerDrawerOpen) renderWorkerDrawer(false)
    return true
  }

  function syncTurns() {
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (!view) return
    const current = conversationId()
    for (const el of document.querySelectorAll('[data-agy-supplier-turn]')) {
      if (el.getAttribute('data-agy-supplier-conversation') !== current) el.remove()
    }
    const history = readHistory(historyKeyFor(current))
    if (!history.length) {
      restoreEmptyPlaceholder(view)
      view.querySelectorAll('[data-agy-supplier-thread]').forEach(el => { if (!el.children.length) el.remove() })
      applyTrigger()
      return
    }
    const thread = findThread()
    if (!thread) return
    if (thread.hasAttribute('data-agy-supplier-thread')) {
      const viewport = view.querySelector('[data-testid="autoscroll-viewport"]') || view.querySelector('.h-full.overflow-y-auto')
      for (const container of new Set([thread.parentElement, viewport].filter(Boolean))) {
        for (const sib of [...container.children]) {
          if (sib === thread || sib.contains?.(thread)) continue
          if (!sib.querySelector?.('[data-testid="user-input-step"], [data-testid="agent-response"], [data-turn-content], [data-agy-supplier-turn]')) {
            sib.setAttribute('data-agy-supplier-hide-empty', 'true')
          }
        }
      }
    } else {
      view.querySelectorAll('[data-agy-supplier-thread]').forEach(el => { if (el !== thread && !el.children.length) el.remove() })
    }
    const wasNearBottom = isNearBottom()
    const domNativeTurns = [...thread.children].filter(
      el => !el.hasAttribute('data-agy-supplier-turn') && Boolean(el.querySelector?.('[data-testid="user-input-step"]')),
    )
    const cachedFlags = state.nativeCountCache.get(current)
    const sliceFlags = collectNativeDialog().map(m => m.role === 'user')
    if (domNativeTurns.length > 0 && (!cachedFlags || state.lastDomNativeCount.get(current) !== domNativeTurns.length)) {
      state.lastDomNativeCount.set(current, domNativeTurns.length)
      refreshNativeTurnCount(current)
    }
    const flags = (Array.isArray(cachedFlags) && cachedFlags.length >= sliceFlags.length) ? cachedFlags : sliceFlags
    const totalUserTurns = Math.max(flags.filter(Boolean).length, domNativeTurns.length)
    const offset = Math.max(0, totalUserTurns - domNativeTurns.length)

    const anchorFor = turn => {
      if (typeof turn.nativeCountAtSend !== 'number' || !domNativeTurns.length) return null
      const userIdx = flags.length
        ? flags.slice(0, Math.max(0, turn.nativeCountAtSend)).filter(Boolean).length
        : turn.nativeCountAtSend
      const domIdx = userIdx - offset
      if (domIdx <= 0) return domNativeTurns[0]
      if (domIdx < domNativeTurns.length) return domNativeTurns[domIdx]
      return null
    }

    const groups = new Map()
    for (const stored of history) {
      const liveEntry = state.liveTurns.get(stored.id)
      const turn = liveEntry && liveEntry.convId === current ? liveEntry.turn : stored
      const beforeNode = anchorFor(turn)
      if (!groups.has(beforeNode)) groups.set(beforeNode, [])
      groups.get(beforeNode).push(turn)
    }

    let changed = false
    for (const [beforeNode, turnsInGroup] of groups.entries()) {
      let expectedNext = beforeNode
      for (let i = turnsInGroup.length - 1; i >= 0; i--) {
        const turn = turnsInGroup[i]
        let node = document.querySelector(`[data-agy-supplier-turn="${safeEscape(turn.id)}"][data-agy-supplier-conversation="${safeEscape(current)}"]`)
        if (!node) {
          node = renderTurn(turn, { convId: current })
        }
        const siblings = thread.children
        const curIdx = Array.prototype.indexOf.call(siblings, node)
        const expIdx = expectedNext ? Array.prototype.indexOf.call(siblings, expectedNext) : siblings.length
        const inRightPlace = node.parentElement === thread && curIdx !== -1 && expIdx !== -1 && curIdx + 1 === expIdx
        if (!inRightPlace) {
          thread.insertBefore(node, expectedNext || null)
          changed = true
        }
        expectedNext = node
      }
    }
    if (changed && wasNearBottom) scrollConversationToBottom()
    applyTrigger()
  }

  const EMPTY_LEXICAL_STATE = '{"root":{"children":[{"children":[],"direction":null,"format":"","indent":0,"type":"paragraph","version":1}],"direction":null,"format":"","indent":0,"type":"root","version":1}}'

  function clearLexicalEditor(editor) {
    const context = fiberValue(editor, v => typeof v?.getLexicalEditor === 'function')
      || fiberValue(findComposer(), v => typeof v?.getLexicalEditor === 'function')
    const lex = editor.__lexicalEditor || context?.getLexicalEditor()
    if (typeof lex?.parseEditorState === 'function' && typeof lex.setEditorState === 'function') {
      lex.setEditorState(lex.parseEditorState(EMPTY_LEXICAL_STATE))
      return true
    }
    if (typeof lex?.update !== 'function') return false
    let cleared = false
    lex.update(() => {
      const state = lex._pendingEditorState || lex.getEditorState?.()
      const root = state?._nodeMap?.get?.('root')
      if (typeof root?.clear !== 'function') return
      root.clear()
      root.select?.(0, 0)
      cleared = true
    }, { discrete: true })
    return cleared
  }

  function clearEditor(editor) {
    try {
      if (String(editor?.tagName || '').toUpperCase() === 'TEXTAREA') {
        editor.value = ''
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        return
      }
      if (clearLexicalEditor(editor)) return
      editor.focus?.()
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll', false)
        document.execCommand('delete', false)
      }
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
      if ((editor.innerText || '').trim()) editor.textContent = ''
    } catch {
      editor.textContent = ''
    }
  }

  function formatTurnToolsSummary(tools) {
    if (!Array.isArray(tools) || !tools.length) return ''
    const MAX_ITEMS = 30
    const omitted = Math.max(0, tools.length - MAX_ITEMS)
    const slice = omitted ? tools.slice(-MAX_ITEMS) : tools
    const lines = slice.map(item => {
      const args = item?.args && typeof item.args === 'object' ? item.args : {}
      const hint = args.role || args.path || args.command || args.query || args.url || args.pattern || args.sessionId || ''
      const shortHint = hint ? `(${String(hint).slice(0, 80)})` : ''
      const status = item?.status ? ` [${item.status}]` : ''
      const summary = item?.summary ? ` -> ${String(item.summary).slice(0, 80)}` : ''
      return `- ${item?.name || 'tool'}${shortHint}${status}${summary}`
    })
    const header = omitted
      ? `[已执行工具步骤 (共 ${tools.length} 步，省略前 ${omitted} 步)]`
      : `[已执行工具步骤 (${tools.length} 步)]`
    return `${header}\n${lines.join('\n')}`
  }

  function buildTurnAssistantContext(turn) {
    const parts = []
    const toolText = formatTurnToolsSummary(turn?.tools)
    if (toolText) parts.push(toolText)
    const ans = String(turn?.answer || '').trim()
    if (ans) parts.push(ans)
    if (turn?.error) parts.push(`[本轮中断原因: ${turn.error}]`)
    else if (turn?.stopped && !ans) parts.push('[本轮已暂停]')
    return parts.join('\n\n').trim()
  }

  async function collectContext(prompt) {
    const native = await nativeDialogMessages()
    const validTurns = readHistory()
      .filter(t => !t.pending && String(t.prompt || '').trim() && (
        Boolean(String(t.answer || '').trim())
        || (Array.isArray(t.tools) && t.tools.length > 0)
        || Boolean(t.error)
      ))
      .slice(-20)

    const buckets = new Map()
    const tailTurns = []
    for (const turn of validTurns) {
      if (typeof turn.nativeCountAtSend === 'number' && turn.nativeCountAtSend >= 0 && turn.nativeCountAtSend <= native.length) {
        const idx = turn.nativeCountAtSend
        if (!buckets.has(idx)) buckets.set(idx, [])
        buckets.get(idx).push(turn)
      } else {
        tailTurns.push(turn)
      }
    }

    const interleaved = []
    for (let i = 0; i <= native.length; i++) {
      if (buckets.has(i)) {
        for (const t of buckets.get(i)) {
          const assistantContent = buildTurnAssistantContext(t)
          if (!assistantContent) continue
          interleaved.push({ role: 'user', content: t.prompt })
          interleaved.push({ role: 'assistant', content: assistantContent })
        }
      }
      if (i < native.length) interleaved.push(native[i])
    }
    for (const t of tailTurns) {
      const assistantContent = buildTurnAssistantContext(t)
      if (!assistantContent) continue
      interleaved.push({ role: 'user', content: t.prompt })
      interleaved.push({ role: 'assistant', content: assistantContent })
    }
    interleaved.push({ role: 'user', content: prompt })

    const selCtx = Number(state.selected?.contextWindow)
    const budget = Number.isFinite(selCtx) && selCtx >= 4096
      ? Math.max(120000, Math.min(1200000, Math.round(selCtx * 1.2)))
      : 120000
    let total = 0
    const trimmed = []
    for (let i = interleaved.length - 1; i >= 0; i--) {
      const message = interleaved[i]
      const content = String(message.content || '').trim()
      if (!content) continue
      const remaining = budget - total
      if (remaining <= 0) break
      trimmed.unshift({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: content.length > remaining ? content.slice(-remaining) : content,
      })
      total += Math.min(content.length, remaining)
    }
    while (trimmed.length > 1 && trimmed[0].role === 'assistant') {
      trimmed.shift()
    }
    const merged = []
    for (const msg of trimmed) {
      const prev = merged[merged.length - 1]
      if (prev && prev.role === msg.role) prev.content = `${prev.content}\n\n${msg.content}`
      else merged.push({ ...msg })
    }
    return merged
  }

  function flushLiveTurn(requestId) {
    const live = state.liveTurns.get(requestId)
    if (!live) return
    const key = historyKeyFor(live.convId)
    const history = readHistory(key)
    const idx = history.findIndex(t => t.id === requestId)
    if (idx >= 0) {
      history[idx] = { ...history[idx], ...live.turn }
      writeHistory(history, key)
    }
    live.lastWrite = Date.now()
  }

  function clearRequestTimers(requestId) {
    const st = state.stopTimers.get(requestId)
    if (st) { clearTimeout(st); state.stopTimers.delete(requestId) }
    const wd = state.watchdogs.get(requestId)
    if (wd) { clearTimeout(wd); state.watchdogs.delete(requestId) }
  }

  function touchWatchdog(requestId, convId) {
    const existing = state.watchdogs.get(requestId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      state.watchdogs.delete(requestId)
      if (!state.pending.has(requestId)) return
      try { globalThis.__agySupplierBridge?.(JSON.stringify({ type: 'abort', requestId })) } catch {}
      hostApi.error(requestId, "供应商响应长时间无活动，已自动中止", convId)
    }, 300_000)
    timer.unref?.()
    state.watchdogs.set(requestId, timer)
  }

  function updateTurn(id, patch, convId) {
    const targetConvId = convId || state.requestConversations.get(id) || conversationId()
    const key = historyKeyFor(targetConvId)
    const history = readHistory(key)
    const turn = history.find(t => t.id === id)
    if (!turn) return
    const live = state.liveTurns.get(id)
    if (live && live.convId === targetConvId) {
      if (live?.turn?.trace && !('trace' in patch)) turn.trace = live.turn.trace
      if (live?.turn?.answer && !('answer' in patch)) turn.answer = live.turn.answer
      if (Array.isArray(live?.turn?.tools) && !('tools' in patch)) turn.tools = live.turn.tools
    }
    Object.assign(turn, patch)
    writeHistory(history, key)

    if (targetConvId !== conversationId()) return
    const el = document.querySelector(`[data-agy-supplier-turn="${safeEscape(id)}"]`)
    const wasNearBottom = isNearBottom()
    if (el) {
      const oldDetails = el.querySelector('.agy-supplier-thinking')
      const wasOpen = Boolean(oldDetails && (oldDetails.open || oldDetails.hasAttribute('open')))
      const oldTraceScroll = oldDetails?.querySelector('.trace')?.scrollTop || 0
      const oldTools = el.querySelector('.agy-supplier-tools')
      const wasToolsOpen = Boolean(oldTools && (oldTools.open || oldTools.hasAttribute('open')))
      const replacement = renderTurn(turn, { convId: targetConvId })
      if (wasOpen) {
        const newDetails = replacement.querySelector('.agy-supplier-thinking')
        if (newDetails) {
          newDetails.open = true
          newDetails.setAttribute('open', '')
          const newTrace = newDetails.querySelector('.trace')
          if (newTrace) newTrace.scrollTop = oldTraceScroll
        }
      }
      if (wasToolsOpen) {
        const newTools = replacement.querySelector('.agy-supplier-tools')
        if (newTools) {
          newTools.open = true
          newTools.setAttribute('open', '')
        }
      }
      el.replaceWith(replacement)
    } else {
      findThread()?.appendChild(renderTurn(turn, { convId: targetConvId }))
    }
    if (wasNearBottom) scrollConversationToBottom()
  }

  const SUPPORTED_IMG_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i
  const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:[?#].*)?$/i
  const MAX_READ_BLOB_BYTES = 20 * 1024 * 1024
  const MAX_DATA_URL_CHARS = 5_500_000

  function normalizeImageMime(mime) {
    const low = String(mime || '').trim().toLowerCase().split(';')[0]
    if (low === 'image/jpg') return 'image/jpeg'
    return SUPPORTED_IMG_MIME_RE.test(low) ? low : ''
  }

  function detectImageMimeFromBytes(bytes, fallbackMime = '') {
    if (bytes && bytes.length >= 12) {
      if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
      if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
      if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
      if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
    }
    return normalizeImageMime(fallbackMime)
  }

  function bytesToBase64(input) {
    if (!input) return ''
    let bytes = null
    if (input instanceof Uint8Array) bytes = input
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input)
    else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    else if (Array.isArray(input) && input.length && typeof input[0] === 'number') bytes = Uint8Array.from(input)
    if (!bytes || !bytes.length) return ''
    if (typeof btoa === 'function') {
      const CHUNK = 0x8000
      let bin = ''
      for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
      }
      return btoa(bin)
    }
    if (typeof Buffer === 'function') return Buffer.from(bytes).toString('base64')
    const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    let out = ''
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i]
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0
      const n = (a << 16) | (b << 8) | c
      out += alpha[(n >> 18) & 63] + alpha[(n >> 12) & 63]
        + (i + 1 < bytes.length ? alpha[(n >> 6) & 63] : '=')
        + (i + 2 < bytes.length ? alpha[n & 63] : '=')
    }
    return out
  }

  async function compressImageDataUrl(dataUrl) {
    if (!dataUrl || dataUrl.length <= MAX_DATA_URL_CHARS) return dataUrl
    if (typeof Image !== 'function' || typeof document?.createElement !== 'function') return ''
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error('load failed'))
        el.src = dataUrl
      })
      const w0 = img.naturalWidth || img.width || 0
      const h0 = img.naturalHeight || img.height || 0
      if (!w0 || !h0) return ''
      for (const [maxEdge, quality] of [[2048, 0.85], [1600, 0.78], [1280, 0.72]]) {
        const scale = Math.min(1, maxEdge / Math.max(w0, h0))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(w0 * scale))
        canvas.height = Math.max(1, Math.round(h0 * scale))
        const ctx = canvas.getContext?.('2d')
        if (!ctx) return ''
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        const out = canvas.toDataURL('image/jpeg', quality)
        if (out && out.length <= MAX_DATA_URL_CHARS) return out
      }
    } catch {}
    return ''
  }

  async function normalizeOrCompressDataUrl(raw) {
    const s = String(raw || '').trim().replace(/^data:image\/jpg;base64,/i, 'data:image/jpeg;base64,')
    if (!/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(s)) return ''
    if (s.length <= MAX_DATA_URL_CHARS) return s
    return compressImageDataUrl(s)
  }

  async function blobToDataUrl(blob) {
    if (!blob || blob.size <= 0 || blob.size > MAX_READ_BLOB_BYTES) return ''
    let raw = ''
    if (typeof FileReader === 'function') {
      raw = await new Promise(resolve => {
        const reader = new FileReader()
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
        reader.onerror = () => resolve('')
        reader.readAsDataURL(blob)
      })
    } else if (typeof blob.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const mime = detectImageMimeFromBytes(bytes, blob.type || '')
      const b64 = mime ? bytesToBase64(bytes) : ''
      if (mime && b64) raw = `data:${mime};base64,${b64}`
    }
    if (!raw) return ''
    if (/^data:image\/bmp;base64,/i.test(raw)) return compressImageDataUrl(raw)
    if (!/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(raw)) return ''
    return normalizeOrCompressDataUrl(raw)
  }

  async function blobUrlToDataUrl(url) {
    if (typeof fetch !== 'function') return ''
    try {
      const res = await fetch(url)
      if (!res.ok) return ''
      const blob = await res.blob()
      return await blobToDataUrl(blob)
    } catch { return '' }
  }

  async function imgElementToDataUrl(img) {
    if (!img) return ''
    const src = String(img.getAttribute?.('src') || img.src || '').trim()
    if (!src) return ''
    if (/^data:image\//i.test(src)) return normalizeOrCompressDataUrl(src)
    if (/^(?:blob:|https?:|plugin:|agy-)/i.test(src)) {
      const fetched = await blobUrlToDataUrl(src)
      if (fetched) return fetched
    }
    try {
      const w = img.naturalWidth || img.width || 0
      const h = img.naturalHeight || img.height || 0
      if (img.complete && w >= 24 && h >= 24 && typeof document?.createElement === 'function') {
        const canvas = document.createElement('canvas')
        const scale = Math.min(1, 2048 / Math.max(w, h))
        canvas.width = Math.max(1, Math.round(w * scale))
        canvas.height = Math.max(1, Math.round(h * scale))
        const ctx = canvas.getContext?.('2d')
        if (ctx) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
          const png = canvas.toDataURL('image/png')
          const out = await normalizeOrCompressDataUrl(png)
          if (out) return out
        }
      }
    } catch {}
    return ''
  }

  function nativeInputBox(composer) {
    const fromFiber = fiberValue(composer || findComposer(), v => v?.inputBoxRef?.current)?.inputBoxRef?.current
    if (fromFiber) return fromFiber
    try { return globalThis.__agyNativeAdapter?.findComposer?.(composer)?.box || null } catch { return null }
  }

  function clearComposerAttachments(composer) {
    try {
      const box = nativeInputBox(composer)
      if (typeof box?.setMediaAttachments === 'function') box.setMediaAttachments([])
    } catch {}
  }

  async function extractSingleMediaAttachment(item) {
    if (!item || typeof item !== 'object') return { dataUrl: '', fileUri: '' }
    const mimeHint = String(item.mimeType || item.mime || item.type || item.inlineData?.mimeType || item.file?.type || '').toLowerCase()
    const pushBytes = async (rawVal, hint) => {
      if (!rawVal) return ''
      if (typeof rawVal === 'string') {
        const clean = rawVal.trim()
        if (/^data:image\//i.test(clean)) return normalizeOrCompressDataUrl(clean)
        const m = normalizeImageMime(hint)
        if (m && clean.length >= 4 && !/[^A-Za-z0-9+/=\s]/.test(clean)) {
          return normalizeOrCompressDataUrl(`data:${m};base64,${clean.replace(/\s+/g, '')}`)
        }
        return ''
      }
      const bytes = rawVal instanceof Uint8Array
        ? rawVal
        : (rawVal instanceof ArrayBuffer ? new Uint8Array(rawVal) : (ArrayBuffer.isView(rawVal) ? new Uint8Array(rawVal.buffer, rawVal.byteOffset, rawVal.byteLength) : null))
      if (!bytes || !bytes.length || bytes.length > MAX_READ_BLOB_BYTES) return ''
      const mime = detectImageMimeFromBytes(bytes, hint)
      if (!mime) return ''
      const b64 = bytesToBase64(bytes)
      return b64 ? normalizeOrCompressDataUrl(`data:${mime};base64,${b64}`) : ''
    }

    // 1. Antigravity protobuf oneof: item.payload = { case: 'inlineData', value: Uint8Array | string }
    if (item.payload?.case === 'inlineData' && item.payload?.value) {
      const out = await pushBytes(item.payload.value, mimeHint)
      if (out) return { dataUrl: out, fileUri: '' }
    }
    // 2. Direct inlineData / base64 / bytes / data fields
    for (const candidate of [item.inlineData?.data, item.base64, item.bytes, item.data]) {
      if (!candidate) continue
      const out = await pushBytes(candidate, mimeHint)
      if (out) return { dataUrl: out, fileUri: '' }
    }
    // 3. File / Blob object
    for (const blobCand of [item.file, item.blob]) {
      if (blobCand && typeof blobCand === 'object' && typeof blobCand.size === 'number') {
        const out = await blobToDataUrl(blobCand)
        if (out) return { dataUrl: out, fileUri: '' }
      }
    }
    // 4. URL / URI fields (data:, blob:, http(s):, file://)
    for (const urlRaw of [item.dataUrl, item.url, item.previewUrl, item.src, item.uri, item.fileUri]) {
      const u = String(urlRaw || '').trim()
      if (!u) continue
      if (/^data:image\//i.test(u)) {
        const out = await normalizeOrCompressDataUrl(u)
        if (out) return { dataUrl: out, fileUri: '' }
      } else if (/^(?:blob:|https?:|plugin:|agy-)/i.test(u)) {
        const out = await blobUrlToDataUrl(u)
        if (out) return { dataUrl: out, fileUri: '' }
      } else if (/^file:\/\//i.test(u)) {
        const fetched = await blobUrlToDataUrl(u)
        if (fetched) return { dataUrl: fetched, fileUri: '' }
        if (IMAGE_FILE_EXT_RE.test(u) || normalizeImageMime(mimeHint)) {
          return { dataUrl: '', fileUri: u }
        }
      }
    }
    // 5. Thumbnail fallback (Uint8Array or data URL)
    if (item.thumbnail) {
      const out = await pushBytes(item.thumbnail, mimeHint || 'image/png')
      if (out) return { dataUrl: out, fileUri: '' }
    }
    return { dataUrl: '', fileUri: '' }
  }

  async function extractComposerAttachments(composer) {
    if (!composer) return { images: [], imageUris: [], hasUnsupported: false }
    const images = []
    const imageUris = []
    let hasUnsupported = false
    const totalCount = () => images.length + imageUris.length
    const pushImage = dataUrl => {
      if (!dataUrl || images.includes(dataUrl)) return
      if (totalCount() < MAX_ATTACH_IMAGES) images.push(dataUrl)
      else hasUnsupported = true
    }
    const pushUri = uri => {
      if (!uri || imageUris.includes(uri)) return
      if (totalCount() < MAX_ATTACH_IMAGES) imageUris.push(uri)
      else hasUnsupported = true
    }

    let nativeCount = 0
    try {
      const nativeMedia = nativeInputBox(composer)?.getMediaAttachments?.()
      if (Array.isArray(nativeMedia) && nativeMedia.length) {
        nativeCount = nativeMedia.length
        for (const item of nativeMedia) {
          const { dataUrl, fileUri } = await extractSingleMediaAttachment(item)
          if (dataUrl) pushImage(dataUrl)
          else if (fileUri) pushUri(fileUri)
          else hasUnsupported = true
        }
      }
    } catch {}

    // Fallback to DOM <img> thumbnails if nativeMedia was absent or yielded fewer images than expected
    if (nativeCount === 0 || totalCount() < nativeCount) {
      const imgNodes = [...composer.querySelectorAll('img')]
        .filter(img => !img.closest?.('[data-agy-ext-root], [data-agy-powertools-root]'))
      let domExtracted = 0
      for (const img of imgNodes) {
        const w = Number(img.width || 0)
        const h = Number(img.height || 0)
        if (w > 0 && w < 24 && h > 0 && h < 24) continue
        const src = String(img.getAttribute('src') || '').trim()
        if (!src) continue
        if (/^file:\/\//i.test(src) && IMAGE_FILE_EXT_RE.test(src)) {
          const fetched = await imgElementToDataUrl(img)
          if (fetched) { pushImage(fetched); domExtracted++ }
          else { pushUri(src); domExtracted++ }
          continue
        }
        const dataUrl = totalCount() < MAX_ATTACH_IMAGES ? await imgElementToDataUrl(img) : ''
        if (dataUrl) { pushImage(dataUrl); domExtracted++ }
        else if (nativeCount === 0) hasUnsupported = true
      }
      if (nativeCount > 0 && domExtracted > 0 && totalCount() >= nativeCount) {
        hasUnsupported = false
      }
    }
    if (nativeCount === 0) {
      const chipNodes = [...composer.querySelectorAll('[data-testid*="attachment"], [data-testid*="file-chip"]')]
        .filter(node => !node.closest?.('[data-agy-ext-root], [data-agy-powertools-root]'))
      for (const chip of chipNodes) {
        const insideImg = chip.querySelector?.('img')
        if (!insideImg) hasUnsupported = true
      }
    }
    return { images, imageUris, hasUnsupported }
  }

  async function dispatchPrompt(prompt, selected, reasoning, { clearFromComposer = false, composer: explicitComposer = null, images: presetImages = null } = {}) {
    const composer = explicitComposer || findComposer()
    const extracted = Array.isArray(presetImages)
      ? { images: presetImages, imageUris: [], hasUnsupported: false }
      : (clearFromComposer ? await extractComposerAttachments(composer) : { images: [], imageUris: [], hasUnsupported: false })
    const images = extracted.images
    const imageUris = extracted.imageUris || []
    const totalImages = images.length + imageUris.length
    if ((!prompt && !totalImages) || !selected) return
    if (state.creating) return
    if (state.pending.size >= MAX_CONCURRENT_REQUESTS) {
      showLandingStatus(t("已有多个进行中的外接请求，请等待完成或先停止其中一个。"), true, { timeoutMs: 4000 })
      return
    }

    const hasAttachment = extracted.hasUnsupported
    if (hasAttachment) {
      showLandingStatus(
        totalImages > 0
          ? t("注意：部分非图片或超大附件已跳过，已附带 {0} 张图片发送。", totalImages)
          : t("注意：供应商直连暂不支持转发图片或文件附件，仅发送文本内容。"),
        false,
        { timeoutMs: 4000 },
      )
    }

    const landing = !hasConversationView()
    if (landing && !canCreateConversation(composer)) {
      showLandingStatus(t("当前页无法自动新建会话，请先点左侧「新建会话」并进入聊天页后再发送。"), true)
      return
    }
    state.creating = true
    let targetConvId = conversationId()
    let createdProject = null
    try {
      if (landing) {
        showLandingStatus(t("正在创建新的供应商会话…"), false, { timeoutMs: 0 })
        try {
          const created = await createLandingConversation(prompt || t("[图片]"), selected.ref, composer)
          createdProject = created?.project || null
          showLandingStatus(t("已进入新会话，正在请求供应商…"), false, { timeoutMs: 3000 })
        } catch (error) {
          showLandingStatus(t("创建会话失败：{0}", error?.message || error), true)
          return
        }
      }
      if (clearFromComposer) {
        const ed = findEditor(composer) || findEditor()
        if (ed) clearEditor(ed)
        if (totalImages) clearComposerAttachments(composer)
      }
      targetConvId = conversationId()
      if (landing) {
        const previous = readHistory('agySupplierHistory:/')
        if (previous.length) writeHistory(previous, historyKeyFor(targetConvId))
        try {
          localStorage.removeItem('agySupplierHistory:/')
          localStorage.removeItem('agySupplierSelection:/')
          localStorage.setItem(selectionKeyFor(targetConvId), selected.ref)
          localStorage.setItem(LAST_SELECTION_KEY, selected.ref)
        } catch {}
        state.lastConversationId = targetConvId
        state.selected = modelByRef(selected.ref) || selected
        state.reasoning = reasoning
        syncUiStateToSidecar({ conversationId: targetConvId, selectedRef: selected.ref, lastSelection: selected.ref })
        applyTrigger()
        refreshMenu(true)
      }
    } finally {
      state.creating = false
    }

    const nativeSnapshot = await nativeDialogMessages()
    const key = historyKeyFor(targetConvId)
    const history = readHistory(key)
    if (!landing && nativeSnapshot.length === 0 && history.length === 0 && !isLandingRoute(targetConvId)) {
      const title = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 60)
      const svc = nativeService(composer)
      if (title && typeof svc?.updateConversationAnnotations === 'function') {
        try { void svc.updateConversationAnnotations([targetConvId], { title }, true) } catch {}
      }
    }
    const id = uid()
    const now = Date.now()
    const turn = {
      id,
      prompt,
      ...(images.length ? { images } : {}),
      ...(!images.length && imageUris.length ? { imageCount: imageUris.length } : {}),
      label: selected.label,
      ref: selected.ref,
      effort: reasoning,
      trace: '',
      answer: '',
      at: now,
      nativeCountAtSend: nativeSnapshot.length,
      pending: true,
    }
    history.push(turn)
    writeHistory(history, key)

    state.pending.add(id)
    state.requestConversations.set(id, targetConvId)
    state.liveTurns.set(id, { convId: targetConvId, turn: { ...turn }, startedAt: now, thinkStartAt: 0, lastWrite: now })
    touchWatchdog(id, targetConvId)
    renderTurn(turn, { live: true, convId: targetConvId })
    syncComposerGenerating()
    if (!landing && !hasAttachment) clearLandingStatus()

    if (!ensureBindings()) {
      state.pending.delete(id)
      state.requestConversations.delete(id)
      state.liveTurns.delete(id)
      clearRequestTimers(id)
      syncComposerGenerating()
      updateTurn(id, { pending: false, answer: '', error: '供应商标记桥未连接，请重启 Antigravity 让插件 sidecar 完成注入。' }, targetConvId)
      return
    }
    const contextMessages = await collectContext(prompt)
    if (totalImages && !prompt) {
      contextMessages.push({ role: 'user', content: '', ...(images.length ? { images } : {}) })
    } else if (images.length && contextMessages.length) {
      contextMessages[contextMessages.length - 1] = { ...contextMessages[contextMessages.length - 1], images }
    }
    const activeWorkspaceUri = resolveActiveWorkspaceUri(composer) || createdProject?.workspaceUris?.[0] || ''
    const payload = {
      type: 'complete',
      requestId: id,
      conversationId: targetConvId,
      ref: selected.ref,
      reasoning,
      locale,
      ...(activeWorkspaceUri ? { cwd: activeWorkspaceUri } : {}),
      toolsMode: state.mixConfig?.chatToolsMode || 'web_readonly',
      messages: contextMessages,
      ...(images.length ? { images } : {}),
      ...(imageUris.length ? { imageUris } : {}),
      system: 'You are a helpful assistant answering inside the Antigravity chat box through a custom supplier model. Be concise, accurate, and format code in Markdown fenced blocks.',
    }
    try {
      globalThis.__agySupplierBridge(JSON.stringify(payload))
    } catch (error) {
      state.pending.delete(id)
      state.requestConversations.delete(id)
      state.liveTurns.delete(id)
      clearRequestTimers(id)
      syncComposerGenerating()
      updateTurn(id, { pending: false, error: `无法调用供应商桥：${error?.message || error}` }, targetConvId)
    }
  }

  async function submitCustom(composer = null) {
    const activeComposer = composer || findComposer()
    const editor = findEditor(activeComposer)
    const selected = state.selected
    if (!editor || !selected) return
    const prompt = readEditorText(editor).trim()
    const hasNativeMedia = (() => { try { return (nativeInputBox(activeComposer)?.getMediaAttachments?.()?.length || 0) > 0 } catch { return false } })()
    const hasImg = hasNativeMedia || Boolean(activeComposer?.querySelector?.('img:not([data-agy-ext-root] img)'))
    if (!prompt && !hasImg) return
    await dispatchPrompt(prompt, selected, state.reasoning, { clearFromComposer: true, composer: activeComposer })
  }

  async function copyTextWithFallback(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        return true
      }
    } catch {}
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select?.()
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
      ta.remove()
      return Boolean(ok)
    } catch {
      return false
    }
  }

  function flashButtonLabel(btn, okText, failText, originalText, ok) {
    btn.textContent = ok ? okText : failText
    setTimeout(() => { btn.textContent = originalText }, 1500)
  }

  function shortWorkerModel(ref) {
    const raw = String(ref || '').trim()
    if (!raw) return ''
    const afterProv = raw.includes('::') ? raw.split('::').slice(1).join('::') : raw
    const parts = afterProv.split('/')
    return parts[parts.length - 1] || afterProv
  }

  function workerTitle(s) {
    if (!s) return t("内部工人")
    const model = shortWorkerModel(s.ref)
    if (s.role && model) return `${s.role} · ${model}`
    return s.role || model || s.sessionId || t("内部工人")
  }

  function workerStatusText(status) {
    if (status === 'running') return t("运行中")
    if (status === 'summarizing') return t("总结中")
    if (status === 'queued') return t("排队中")
    if (status === 'waiting_advisor') return t("待答复")
    if (status === 'incomplete') return t("报告缺失")
    if (status === 'completed') return t("已完成")
    if (status === 'cancelled') return t("已取消")
    if (status === 'interrupted') return t("已中断")
    if (status === 'max_turns') return t("达轮次上限")
    if (status === 'error') return t("失败")
    return String(status || '')
  }

  function workerDurationText(createdAt, updatedAt, running) {
    const start = Number(createdAt) || 0
    if (!start) return ''
    const end = running ? Date.now() : (Number(updatedAt) || Date.now())
    const sec = Math.max(0, Math.round((end - start) / 1000))
    if (sec >= 60) return `${Math.floor(sec / 60)}m ${sec % 60}s`
    return `${sec}s`
  }

  function currentRealConversationId() {
    const match = String(location.pathname || '').match(/\/c\/([a-zA-Z0-9_-]+)/)
    return match ? match[1] : ''
  }

  function scopedWorkerSessions() {
    const all = Array.isArray(state.workerSessions) ? state.workerSessions : []
    const cur = currentRealConversationId()
    if (!cur || state.workerScope === 'all') return all
    return all.filter(s => s.parentConversationId === cur || (s.status === 'running' && !s.parentConversationId))
  }

  function formatWorkerTokCount(n) {
    const v = Number(n) || 0
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
    if (v >= 100_000) return `${Math.round(v / 1000)}k`
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`
    return String(v)
  }

  function formatWorkerMetricsText(m) {
    if (!m || typeof m !== 'object') return ''
    const parts = []
    if (m.tokPerSec > 0) parts.push(`${Number(m.tokPerSec).toFixed(1)} tok/s`)
    if (m.cacheHitPct !== null && m.cacheHitPct !== undefined) parts.push(`缓存 ${Number(m.cacheHitPct).toFixed(1)}%`)
    if (m.contextTokens > 0 && m.contextWindow > 0) {
      parts.push(`上下文 ${formatWorkerTokCount(m.contextTokens)}/${formatWorkerTokCount(m.contextWindow)} (${Number(m.contextPct || 0).toFixed(1)}%)`)
    } else if (m.inputTokens > 0 || m.outputTokens > 0) {
      parts.push(`Token ${formatWorkerTokCount(m.inputTokens)}入/${formatWorkerTokCount(m.outputTokens)}出`)
    }
    return parts.join(' · ')
  }

  function workerEffortValue(s) {
    if (!s || typeof s !== 'object') return ''
    const raw = String(s.reasoningEffort || (typeof s.reasoning === 'string' && EFFORT_CATALOG[s.reasoning] ? s.reasoning : '') || '').trim().toLowerCase()
    return EFFORT_CATALOG[raw] ? raw : ''
  }

  function workerRowSubtext(s) {
    const eff = workerEffortValue(s)
    const effPart = eff ? `思考 ${effortLabel(eff)}` : ''
    const totIn = Number(s.metrics?.inputTokens) || 0
    const totBit = totIn >= 1_000_000 ? ` · 累${formatWorkerTokCount(totIn)}` : ''
    if (s.status === 'running' || s.status === 'summarizing' || s.status === 'queued') {
      const turn = `T${s.modelTurns || s.currentTurn || 1}/${s.maxTurns === -1 ? '∞' : (s.maxTurns || 30)}`
      const toolsBit = s.toolCalls > 0 ? ` · ${s.toolCalls}工具` : ''
      const spd = s.metrics?.tokPerSec > 0 ? ` · ${Math.round(s.metrics.tokPerSec)} tok/s` : ''
      const ctx = s.metrics?.contextPct > 0 ? ` · ${Number(s.metrics.contextPct).toFixed(0)}%` : ''
      const effBit = effPart ? ` · ${effPart}` : ''
      return s.livePhase ? `${turn}${toolsBit} · ${s.livePhase}${effBit}${ctx}${totBit}` : (s.lastTool ? `${turn}${toolsBit} · ${s.lastTool}${effBit}${spd}${totBit}` : `${turn}${toolsBit}${effBit}${spd}${ctx}${totBit}`)
    }
    const m = s.metrics
    const turnBit = (s.modelTurns || s.currentTurn) ? `T${s.modelTurns || s.currentTurn}` : ''
    const toolBit = `${s.toolCalls || 0}工具`
    if (m && (m.tokPerSec > 0 || m.contextPct > 0 || totIn > 0)) {
      const bits = []
      if (s.status === 'incomplete') bits.push(workerStatusText(s.status))
      if (turnBit) bits.push(`${turnBit}/${toolBit}`)
      if (effPart) bits.push(effPart)
      if (m.tokPerSec > 0) bits.push(`${Math.round(m.tokPerSec)} tok/s`)
      if (m.contextPct > 0) bits.push(`${Number(m.contextPct).toFixed(1)}%`)
      if (totIn >= 1_000_000) bits.push(`累${formatWorkerTokCount(totIn)}`)
      if (bits.length) return bits.join(' · ')
    }
    const steps = turnBit ? `${turnBit} · ${toolBit}` : toolBit
    const files = (s.filesModified || []).length ? ` · 改${s.filesModified.length}文件` : ''
    return `${workerStatusText(s.status)}${effPart ? ` · ${effPart}` : ''} · ${steps}${files}`
  }

  function bridgeSend(payload) {
    if (!ensureBindings()) return false
    try {
      globalThis.__agySupplierBridge(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  function subscribeWorker(sessionId) {
    const sid = String(sessionId || '').trim()
    state.workerActiveId = sid
    state.workerDetailSig = ''
    bridgeSend({ type: 'subscribeWorkerDetail', sessionId: sid })
  }

  function openWorkerDrawer(sessionId = '') {
    const list = scopedWorkerSessions()
    const fallbackList = Array.isArray(state.workerSessions) ? state.workerSessions : []
    const targetId = String(sessionId || '').trim()
      || (list.some(s => s.sessionId === state.workerActiveId) ? state.workerActiveId : '')
      || list.find(s => s.status === 'running')?.sessionId
      || list[0]?.sessionId
      || fallbackList[0]?.sessionId
      || ''
    state.workerDrawerOpen = true
    state.workerAutoScroll = true
    if (targetId && (!state.workerDetail || state.workerDetail.sessionId !== targetId)) {
      state.workerDetail = null
    }
    subscribeWorker(targetId)
    syncWorkerOverview()
    syncWorkerPill()
    renderWorkerDrawer(true)
  }

  function closeWorkerDrawer() {
    if (!state.workerDrawerOpen) return
    state.workerDrawerOpen = false
    subscribeWorker('')
    document.querySelectorAll('[data-agy-supplier-worker-drawer]').forEach(el => el.remove())
    syncWorkerOverview()
    syncWorkerPill()
  }

  function findOverviewContentHost() {
    const panel = document.querySelector('[data-testid="overview-panel"]')
    if (!panel) return null
    const existing = panel.querySelector('[data-agy-supplier-worker-overview]')
    if (existing?.parentElement && panel.contains(existing.parentElement)) {
      return { panel, host: existing.parentElement }
    }
    const ptExt = panel.querySelector('[data-agy-powertools-root="overview-external-workers"]')
    if (ptExt?.parentElement) return { panel, host: ptExt.parentElement, after: ptExt }
    const ptQuota = panel.querySelector('[data-agy-powertools-root="overview-quota"]')
    if (ptQuota?.parentElement) return { panel, host: ptQuota.parentElement, before: ptQuota }
    const nativeScroll = panel.querySelector('[data-agy-ov-native-scroll]')
    if (nativeScroll) return { panel, host: nativeScroll }
    const row = panel.querySelector('[data-testid^="overview-panel-row-"], [data-testid="subagent-group-collapsible"]')
    if (row?.parentElement) return { panel, host: row.parentElement }
    return { panel, host: panel }
  }

  function syncWorkerOverview() {
    const list = scopedWorkerSessions()
    const existing = document.querySelector('[data-agy-supplier-worker-overview]')
    if (!list.length) {
      existing?.remove()
      return
    }
    const target = findOverviewContentHost()
    if (!target?.host) {
      existing?.remove()
      return
    }
    let box = existing
    if (!box) {
      box = document.createElement('section')
      box.setAttribute('data-agy-supplier-worker-overview', 'true')
      box.setAttribute('data-agy-ext-root', 'true')
      box.setAttribute('translate', 'no')
    }
    if (box.parentElement !== target.host) {
      if (target.after && target.after.parentElement === target.host) {
        target.host.insertBefore(box, target.after.nextSibling)
      } else if (target.before && target.before.parentElement === target.host) {
        target.host.insertBefore(box, target.before)
      } else {
        target.host.appendChild(box)
      }
    }
    const runningCount = list.filter(s => s.status === 'running').length
    const finishedCount = list.length - runningCount
    const visible = list.slice(0, 6)
    const sig = JSON.stringify([state.workerOverviewOpen, state.workerScope, currentRealConversationId(), state.workerDrawerOpen ? state.workerActiveId : '', runningCount, list.length, visible])
    if (box.getAttribute('data-sig') === sig) return
    box.setAttribute('data-sig', sig)
    box.setAttribute('data-open', state.workerOverviewOpen ? 'true' : 'false')

    let headBar = box.querySelector(':scope > .agy-sup-wo-headbar')
    if (!headBar) {
      headBar = document.createElement('div')
      headBar.className = 'agy-sup-wo-headbar'
      const head = document.createElement('button')
      head.type = 'button'
      head.className = 'agy-sup-wo-head'
      head.setAttribute('data-agy-supplier-wo-toggle', 'true')
      const headL = document.createElement('span')
      headL.className = 'agy-sup-wo-head-l'
      const chev = document.createElement('span')
      chev.className = 'agy-sup-wo-chev'
      chev.textContent = '▸'
      const hTxt = document.createElement('span')
      hTxt.textContent = t("内部工人 (Supplier)")
      headL.append(chev, hTxt)
      const badge = document.createElement('span')
      badge.className = 'agy-sup-wo-badge'
      head.append(headL, badge)
      headBar.appendChild(head)
      box.prepend(headBar)
    }
    const badge = headBar.querySelector('.agy-sup-wo-badge')
    if (badge) {
      if (runningCount > 0) {
        if (badge.getAttribute('data-running') !== 'true') badge.setAttribute('data-running', 'true')
      } else if (badge.hasAttribute('data-running')) {
        badge.removeAttribute('data-running')
      }
      const badgeText = runningCount > 0 ? `${runningCount} 运行中 / ${list.length}` : String(list.length)
      if (badge.textContent !== badgeText) badge.textContent = badgeText
    }
    let clearBtn = headBar.querySelector('.agy-sup-wo-clear')
    if (finishedCount > 0) {
      if (!clearBtn) {
        clearBtn = document.createElement('button')
        clearBtn.type = 'button'
        clearBtn.className = 'agy-sup-wo-clear'
        clearBtn.setAttribute('data-agy-supplier-wo-clear', 'true')
        clearBtn.title = t("清理已结束记录（保留运行中任务）")
        clearBtn.textContent = t("清理")
        headBar.appendChild(clearBtn)
      }
    } else if (clearBtn) {
      clearBtn.remove()
    }

    let ul = box.querySelector(':scope > .agy-sup-wo-list')
    if (!state.workerOverviewOpen) {
      ul?.remove()
      return
    }
    if (!ul) {
      ul = document.createElement('div')
      ul.className = 'agy-sup-wo-list'
      box.appendChild(ul)
    }

    const existingRows = new Map()
    for (const child of [...ul.children]) {
      const sid = child.getAttribute?.('data-agy-supplier-worker-open')
      if (sid && !existingRows.has(sid)) {
        existingRows.set(sid, child)
      } else {
        child.remove()
      }
    }
    const visibleIds = new Set(visible.map(s => s.sessionId))
    for (const [sid, el] of existingRows.entries()) {
      if (!visibleIds.has(sid)) {
        el.remove()
        existingRows.delete(sid)
      }
    }

    for (let i = 0; i < visible.length; i++) {
      const s = visible[i]
      let row = existingRows.get(s.sessionId)
      if (!row) {
        row = document.createElement('button')
        row.type = 'button'
        row.className = 'agy-sup-wo-row'
        row.setAttribute('data-agy-supplier-worker-open', s.sessionId)
        const left = document.createElement('span')
        left.className = 'agy-sup-wo-row-l'
        const dot = document.createElement('span')
        dot.className = 'agy-sup-w-dot'
        const titleEl = document.createElement('span')
        titleEl.className = 'agy-sup-wo-title'
        left.append(dot, titleEl)
        const sub = document.createElement('span')
        sub.className = 'agy-sup-wo-sub'
        row.append(left, sub)
      }
      const isActive = state.workerDrawerOpen && state.workerActiveId === s.sessionId
      if (isActive) {
        if (row.getAttribute('data-active') !== 'true') row.setAttribute('data-active', 'true')
      } else if (row.hasAttribute('data-active')) {
        row.removeAttribute('data-active')
      }
      const titleText = workerTitle(s)
      const subText = workerRowSubtext(s)
      const mTxt = formatWorkerMetricsText(s.metrics)
      const tip = `${titleText} (${s.sessionId})\n${subText}${mTxt ? '\n' + mTxt : ''}`
      if (row.title !== tip) row.title = tip
      const dot = row.querySelector('.agy-sup-w-dot')
      const statusVal = s.status || 'completed'
      if (dot && dot.getAttribute('data-status') !== statusVal) dot.setAttribute('data-status', statusVal)
      const titleEl = row.querySelector('.agy-sup-wo-title')
      if (titleEl && titleEl.textContent !== titleText) titleEl.textContent = titleText
      const sub = row.querySelector('.agy-sup-wo-sub')
      if (sub && sub.textContent !== subText) sub.textContent = subText
      if (ul.children[i] !== row) {
        ul.insertBefore(row, ul.children[i] || null)
      }
    }
  }

  function syncWorkerPill() {
    const list = scopedWorkerSessions()
    const existing = document.querySelector('[data-agy-supplier-worker-pill]')
    const running = list.filter(s => s.status === 'running')
    const latest = list[0]
    const recentActive = latest && (Date.now() - (Number(latest.updatedAt) || 0) < 15 * 60 * 1000)
    const overviewVisible = Boolean(document.querySelector('[data-agy-supplier-worker-overview]'))
    const dismissed = !running.length && state.workerPillDismissedAt && latest && state.workerPillDismissedAt >= (Number(latest.updatedAt) || 0)
    const shouldShow = !state.workerDrawerOpen && list.length > 0 && (running.length > 0 || (recentActive && !overviewVisible && !dismissed))
    if (!shouldShow) {
      existing?.remove()
      return
    }
    let pill = existing
    if (!pill) {
      pill = document.createElement('div')
      pill.setAttribute('data-agy-supplier-worker-pill', 'true')
      pill.setAttribute('data-agy-ext-root', 'true')
      pill.setAttribute('translate', 'no')
      document.body.appendChild(pill)
    }
    const target = running[0] || latest
    const label = running.length > 0
      ? `内部工人 · ${running.length} 运行中${target?.livePhase ? ' · ' + target.livePhase : ''} · 查看对话`
      : `内部工人 · ${workerTitle(target)} · 查看对话`
    const statusVal = running.length > 0 ? 'running' : (target.status || 'completed')
    const showClose = !running.length
    const sig = `${target?.sessionId}|${statusVal}|${showClose}|${label}`
    if (pill.getAttribute('data-sig') === sig) return
    pill.setAttribute('data-sig', sig)

    let mainBtn = pill.querySelector('.agy-sup-wp-main')
    if (!mainBtn) {
      mainBtn = document.createElement('button')
      mainBtn.type = 'button'
      mainBtn.className = 'agy-sup-wp-main'
      const dot = document.createElement('span')
      dot.className = 'agy-sup-w-dot'
      const span = document.createElement('span')
      span.className = 'agy-sup-wp-label'
      mainBtn.append(dot, span)
      pill.prepend(mainBtn)
    }
    if (mainBtn.getAttribute('data-agy-supplier-worker-open') !== target.sessionId) {
      mainBtn.setAttribute('data-agy-supplier-worker-open', target.sessionId)
    }
    const dot = mainBtn.querySelector('.agy-sup-w-dot')
    if (dot && dot.getAttribute('data-status') !== statusVal) dot.setAttribute('data-status', statusVal)
    const span = mainBtn.querySelector('.agy-sup-wp-label')
    if (span && span.textContent !== label) span.textContent = label

    let closeBtn = pill.querySelector('.agy-sup-wp-close')
    if (showClose) {
      if (!closeBtn) {
        closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.className = 'agy-sup-wp-close'
        closeBtn.setAttribute('data-agy-supplier-wp-dismiss', 'true')
        closeBtn.title = t("隐藏浮标")
        closeBtn.textContent = '×'
        pill.appendChild(closeBtn)
      }
    } else if (closeBtn) {
      closeBtn.remove()
    }
  }

  function formatWorkerTranscriptText(det) {
    if (!det) return ''
    const out = []
    out.push(`# ${workerTitle(det)} (${det.sessionId})`)
    out.push(`状态: ${workerStatusText(det.status)} | 模型: ${det.ref} | 轮次: ${det.currentTurn || 0}/${det.maxTurns === -1 ? '∞' : (det.maxTurns || 30)}`)
    if (det.cwd) out.push(`目录: ${det.cwd}`)
    for (const m of (det.conversation || [])) {
      if (m.role === 'user') {
        out.push(`\n[主控指令]\n${m.text || ''}`)
      } else if (m.role === 'assistant') {
        if (m.reasoning) out.push(`\n[思考过程]\n${m.reasoning}`)
        if (m.text) out.push(`\n[内部工人]\n${m.text}`)
        if (m.toolCalls?.length) {
          out.push('\n[调用工具]\n' + m.toolCalls.map(tc => `${tc.name}(${tc.args || ''})`).join('\n'))
        }
      } else if (m.role === 'tool') {
        out.push(`\n[工具返回${m.name ? ' · ' + m.name : ''}]\n${m.output || ''}`)
      }
    }
    if (det.status === 'running' && det.live) {
      if (det.live.thinking) out.push(`\n[实时思考]\n${det.live.thinking}`)
      if (det.live.text) out.push(`\n[实时回复]\n${det.live.text}`)
    }
    return out.join('\n')
  }

  function makeDetailsToggle(key, cls, summaryEl, bodyEl, defaultOpen = false) {
    const det = document.createElement('details')
    det.className = cls
    det.setAttribute('data-agy-supplier-wdet', key)
    if (state.workerOpenDetails.has(key) || (defaultOpen && !state.workerOpenDetails.has(`closed:${key}`))) {
      det.open = true
    }
    det.addEventListener?.('toggle', () => {
      if (det.open) {
        state.workerOpenDetails.add(key)
        state.workerOpenDetails.delete(`closed:${key}`)
      } else {
        state.workerOpenDetails.delete(key)
        state.workerOpenDetails.add(`closed:${key}`)
      }
    })
    det.append(summaryEl, bodyEl)
    return det
  }

  function renderToolCard({ key, name, args, output, status, ms, summary }) {
    const sum = document.createElement('summary')
    const left = document.createElement('span')
    left.className = 'agy-sup-w-tool-l'
    const dot = document.createElement('span')
    dot.className = 'agy-sup-w-dot'
    dot.setAttribute('data-status', status === 'running' ? 'running' : (status === 'error' ? 'error' : 'completed'))
    const nameEl = document.createElement('span')
    nameEl.className = 'agy-sup-w-tool-name'
    nameEl.textContent = name || 'tool'
    const sumEl = document.createElement('span')
    sumEl.className = 'agy-sup-w-tool-sum'
    sumEl.textContent = summary || (args ? String(args).replace(/\s+/g, ' ').slice(0, 80) : '')
    left.append(dot, nameEl, sumEl)
    const msEl = document.createElement('span')
    msEl.className = 'agy-sup-w-tool-ms'
    msEl.textContent = status === 'running' ? '执行中…' : (ms ? `${ms}ms` : '')
    sum.append(left, msEl)

    const body = document.createElement('div')
    body.className = 'agy-sup-w-tool-body'
    if (args) {
      const aLbl = document.createElement('div')
      aLbl.className = 'agy-sup-w-role'
      aLbl.textContent = '参数'
      const aPre = document.createElement('pre')
      aPre.className = 'agy-sup-w-tool-pre'
      aPre.textContent = String(args)
      body.append(aLbl, aPre)
    }
    if (output !== undefined && output !== '') {
      const oLbl = document.createElement('div')
      oLbl.className = 'agy-sup-w-role'
      oLbl.textContent = '输出'
      const oPre = document.createElement('pre')
      oPre.className = 'agy-sup-w-tool-pre'
      oPre.textContent = String(output)
      body.append(oLbl, oPre)
    }
    return makeDetailsToggle(key, 'agy-sup-w-tool', sum, body, false)
  }

  function renderColoredDiffCard({ key, title, badgeText, diffText, defaultOpen = false }) {
    const sum = document.createElement('summary')
    const left = document.createElement('span')
    left.textContent = title
    const right = document.createElement('span')
    right.className = 'agy-sup-w-tool-ms'
    right.textContent = badgeText || ''
    sum.append(left, right)
    const pre = document.createElement('div')
    pre.className = 'agy-sup-w-diff-pre'
    const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n')
    for (const ln of lines) {
      const span = document.createElement('span')
      span.className = 'agy-sup-w-diff-line'
      if ((ln.startsWith('+') && !ln.startsWith('+++')) || ln.startsWith('+ ')) span.setAttribute('data-kind', 'add')
      else if ((ln.startsWith('-') && !ln.startsWith('---')) || ln.startsWith('- ')) span.setAttribute('data-kind', 'del')
      else if (ln.startsWith('@@') || ln.startsWith('diff --git')) span.setAttribute('data-kind', 'hunk')
      span.textContent = ln || ' '
      pre.appendChild(span)
    }
    return makeDetailsToggle(key, 'agy-sup-w-diff-card', sum, pre, defaultOpen)
  }

  function loadWorkerDrawerWidth() {
    if (state.workerDrawerWidth > 0) return state.workerDrawerWidth
    try {
      const saved = Number(localStorage.getItem('agySupplierWorkerDrawerWidth'))
      if (Number.isFinite(saved) && saved >= 360 && saved <= 1400) {
        state.workerDrawerWidth = saved
        return saved
      }
    } catch {}
    return 0
  }

  function attachDrawerResizer(drawer, handle) {
    if (!handle || handle._bound) return
    handle._bound = true
    handle.addEventListener?.('mousedown', ev => {
      if (ev.button !== 0) return
      ev.preventDefault()
      const startX = ev.clientX
      const startW = drawer.getBoundingClientRect?.().width || 580
      handle.setAttribute('data-dragging', 'true')
      const onMove = mv => {
        const maxW = Math.max(420, Math.floor((globalThis.innerWidth || 1280) * 0.88))
        const nextW = Math.max(360, Math.min(maxW, Math.round(startW + (startX - mv.clientX))))
        state.workerDrawerWidth = nextW
        drawer.style.width = `${nextW}px`
      }
      const onUp = () => {
        handle.removeAttribute('data-dragging')
        window.removeEventListener?.('mousemove', onMove)
        window.removeEventListener?.('mouseup', onUp)
        if (state.workerDrawerWidth >= 360) {
          try { localStorage.setItem('agySupplierWorkerDrawerWidth', String(state.workerDrawerWidth)) } catch {}
        }
      }
      window.addEventListener?.('mousemove', onMove)
      window.addEventListener?.('mouseup', onUp)
    })
  }

  function submitWorkerFollowUp(sessionId, inputEl) {
    const sid = String(sessionId || state.workerActiveId || '').trim()
    const text = String(inputEl?.value ?? state.workerDrafts.get(sid) ?? '').trim()
    if (!sid || !text) return
    state.workerDrafts.delete(sid)
    if (inputEl) inputEl.value = ''
    state.workerAutoScroll = true
    bridgeSend({ type: 'continueWorker', sessionId: sid, prompt: text })
    showLandingStatus(t("已发送追问给内部工人…"), false, { timeoutMs: 2500 })
  }

  function renderWorkerDrawer(force = false) {
    if (!state.workerDrawerOpen) {
      document.querySelectorAll('[data-agy-supplier-worker-drawer]').forEach(el => el.remove())
      return
    }
    const allList = Array.isArray(state.workerSessions) ? state.workerSessions : []
    const list = scopedWorkerSessions()
    const curConvId = currentRealConversationId()
    const det = state.workerDetail && state.workerDetail.sessionId === state.workerActiveId ? state.workerDetail : null
    const patchPreview = det ? (state.workerPatchPreviews.get(det.sessionId) || null) : null
    const sig = JSON.stringify([
      state.workerActiveId,
      state.workerScope,
      Boolean(state.mixConfig?.autoOpenWorkerDrawer),
      curConvId,
      allList.length,
      list.map(s => [s.sessionId, s.status, s.role, s.ref, s.reasoningEffort, s.currentTurn, s.livePhase, s.metrics?.tokPerSec, s.metrics?.contextPct, s.advisorUses]),
      det ? [det.status, det.kind, det.currentTurn, det.maxTurns, det.updatedAt, det.live, det.metrics, det.conversation?.length, det.toolTrace?.length, det.fileDiffs?.length, det.lastAnswer?.length, det.lastError, det.worktree?.status, det.filesModified?.length, det.advisorUses, det.advisorRequest?.requestedAt] : null,
      patchPreview ? [patchPreview.ok, patchPreview.conflict, patchPreview.stat, patchPreview.patchPreview?.length, patchPreview.error] : null,
    ])
    let drawer = document.querySelector('[data-agy-supplier-worker-drawer]')
    if (!force && drawer && state.workerDetailSig === sig) return
    state.workerDetailSig = sig

    let prevScrollTop = 0
    let wasNearBottom = state.workerAutoScroll
    if (drawer) {
      const oldBody = drawer.querySelector('.agy-sup-wd-body')
      if (oldBody) {
        prevScrollTop = oldBody.scrollTop
        wasNearBottom = (oldBody.scrollHeight - oldBody.scrollTop - oldBody.clientHeight) < 60
      }
    } else {
      drawer = document.createElement('aside')
      drawer.setAttribute('data-agy-supplier-worker-drawer', 'true')
      drawer.setAttribute('data-agy-ext-root', 'true')
      drawer.setAttribute('translate', 'no')
      const savedW = loadWorkerDrawerWidth()
      if (savedW >= 360) drawer.style.width = `${savedW}px`
      const resizer = document.createElement('div')
      resizer.className = 'agy-sup-wd-resizer'
      resizer.title = t("拖拽调整抽屉宽度")
      attachDrawerResizer(drawer, resizer)
      const mainSlot = document.createElement('div')
      mainSlot.className = 'agy-sup-wd-main'
      const headEl = document.createElement('div')
      headEl.className = 'agy-sup-wd-head'
      const contentSlot = document.createElement('div')
      contentSlot.className = 'agy-sup-wd-content'
      mainSlot.append(headEl, contentSlot)
      const compSlot = document.createElement('div')
      compSlot.className = 'agy-sup-wd-composer'
      drawer.append(resizer, mainSlot, compSlot)
      document.body.appendChild(drawer)
    }

    const mainSlot = drawer.querySelector('.agy-sup-wd-main') || drawer
    const compSlot = drawer.querySelector('.agy-sup-wd-composer')
    let head = mainSlot.querySelector(':scope > .agy-sup-wd-head')
    let contentSlot = mainSlot.querySelector(':scope > .agy-sup-wd-content')
    if (!head) {
      head = document.createElement('div')
      head.className = 'agy-sup-wd-head'
      mainSlot.prepend(head)
    }
    if (!contentSlot) {
      contentSlot = document.createElement('div')
      contentSlot.className = 'agy-sup-wd-content'
      mainSlot.appendChild(contentSlot)
    }

    // Header (rebuilt only when header state changes)
    const activeStatus = det?.status || list.find(s => s.sessionId === state.workerActiveId)?.status || ''
    const headSig = JSON.stringify([
      state.workerActiveId,
      activeStatus,
      Boolean(det),
      det?.kind || '',
      Boolean(det?.worktree),
      det?.worktree?.status || '',
      state.workerScope,
      Boolean(state.mixConfig?.autoOpenWorkerDrawer),
      curConvId,
      list.length,
      allList.length,
    ])
    if (force || head.getAttribute('data-head-sig') !== headSig) {
      head.setAttribute('data-head-sig', headSig)
      const headL = document.createElement('div')
      headL.className = 'agy-sup-wd-head-l'
      const hDot = document.createElement('span')
      hDot.className = 'agy-sup-w-dot'
      hDot.setAttribute('data-status', activeStatus || 'completed')
      const hTitle = document.createElement('span')
      hTitle.className = 'agy-sup-wd-title'
      hTitle.textContent = t("内部工人对话")
      const hBadge = document.createElement('span')
      hBadge.className = 'agy-sup-wd-badge'
      if (activeStatus) hBadge.setAttribute('data-status', activeStatus)
      hBadge.textContent = activeStatus ? workerStatusText(activeStatus) : t("暂无会话")
      headL.append(hDot, hTitle, hBadge)

      const btns = document.createElement('div')
      btns.className = 'agy-sup-wd-btns'
      const autoBtn = document.createElement('button')
      autoBtn.type = 'button'
      autoBtn.className = 'agy-sup-wd-btn'
      autoBtn.setAttribute('data-agy-supplier-wd-autoopen', 'true')
      if (state.mixConfig?.autoOpenWorkerDrawer) autoBtn.setAttribute('data-active', 'true')
      autoBtn.textContent = t("自动展开")
      autoBtn.title = t("新内部工人启动时自动展开本抽屉")
      btns.appendChild(autoBtn)

      if (curConvId && allList.length > 0) {
        const scopeBtn = document.createElement('button')
        scopeBtn.type = 'button'
        scopeBtn.className = 'agy-sup-wd-btn'
        scopeBtn.setAttribute('data-agy-supplier-wd-scope', state.workerScope === 'current' ? 'all' : 'current')
        scopeBtn.textContent = state.workerScope === 'current'
          ? `当前对话 (${list.length}/${allList.length})`
          : `全部会话 (${allList.length})`
        scopeBtn.title = state.workerScope === 'current' ? '点击查看全部对话的历史内部工人' : '点击切回仅看当前对话的内部工人'
        btns.appendChild(scopeBtn)
      }
      if (det?.status !== 'running' && det?.sessionId) {
        state.workerPausingIds?.delete(det.sessionId)
      }
      if (det?.status === 'running' && det.kind !== 'ask' && det.kind !== 'parallel') {
        const isPausing = Boolean(state.workerPausingIds?.has(det.sessionId))
        const sumBtn = document.createElement('button')
        sumBtn.type = 'button'
        sumBtn.className = 'agy-sup-wd-btn'
        sumBtn.setAttribute('data-agy-supplier-wd-pause-summary', det.sessionId)
        sumBtn.title = t("暂停当前工具循环并保留上下文，立即基于已有证据输出阶段性总结")
        sumBtn.disabled = isPausing
        sumBtn.textContent = isPausing ? t("总结中…") : t("暂停并总结")
        btns.appendChild(sumBtn)
        const stopBtn = document.createElement('button')
        stopBtn.type = 'button'
        stopBtn.className = 'agy-sup-wd-btn'
        stopBtn.setAttribute('data-danger', 'true')
        stopBtn.setAttribute('data-agy-supplier-wd-cancel', det.sessionId)
        stopBtn.textContent = t("停止")
        btns.appendChild(stopBtn)
      }
      if (det?.worktree && det.status !== 'running' && !['merged_cleaned', 'discarded'].includes(det.worktree.status)) {
        if (det.status === 'completed') {
          const preBtn = document.createElement('button')
          preBtn.type = 'button'
          preBtn.className = 'agy-sup-wd-btn'
          preBtn.setAttribute('data-agy-supplier-wd-preview', det.sessionId)
          preBtn.textContent = t("预检 Diff")
          btns.appendChild(preBtn)
          const mergeBtn = document.createElement('button')
          mergeBtn.type = 'button'
          mergeBtn.className = 'agy-sup-wd-btn'
          mergeBtn.setAttribute('data-agy-supplier-wd-merge', det.sessionId)
          mergeBtn.textContent = t("合入")
          btns.appendChild(mergeBtn)
        }
        const discBtn = document.createElement('button')
        discBtn.type = 'button'
        discBtn.className = 'agy-sup-wd-btn'
        discBtn.setAttribute('data-agy-supplier-wd-discard', det.sessionId)
        discBtn.textContent = t("丢弃")
        btns.appendChild(discBtn)
      }
      if (det) {
        const copyBtn = document.createElement('button')
        copyBtn.type = 'button'
        copyBtn.className = 'agy-sup-wd-btn'
        copyBtn.setAttribute('data-agy-supplier-wd-copy', det.sessionId)
        copyBtn.textContent = t("复制")
        btns.appendChild(copyBtn)
      }
      const closeBtn = document.createElement('button')
      closeBtn.type = 'button'
      closeBtn.className = 'agy-sup-wd-btn'
      closeBtn.setAttribute('data-agy-supplier-wd-close', 'true')
      closeBtn.textContent = '×'
      closeBtn.title = t("关闭 (Esc)")
      btns.appendChild(closeBtn)
      head.replaceChildren(headL, btns)
    }

    // Worker switcher tabs (in-place incremental DOM update keyed by sessionId)
    let tabs = mainSlot.querySelector(':scope > .agy-sup-wd-tabs')
    if (list.length) {
      if (!tabs) {
        tabs = document.createElement('div')
        tabs.className = 'agy-sup-wd-tabs'
        mainSlot.insertBefore(tabs, contentSlot)
      }
      const tabVisible = list.slice(0, 12)
      const existingTabs = new Map()
      for (const child of [...tabs.children]) {
        const sid = child.getAttribute?.('data-agy-supplier-worker-tab')
        if (sid && !existingTabs.has(sid)) {
          existingTabs.set(sid, child)
        } else {
          child.remove()
        }
      }
      const keepTabIds = new Set(tabVisible.map(s => s.sessionId))
      for (const [sid, el] of existingTabs.entries()) {
        if (!keepTabIds.has(sid)) {
          el.remove()
          existingTabs.delete(sid)
        }
      }
      for (let i = 0; i < tabVisible.length; i++) {
        const s = tabVisible[i]
        let tab = existingTabs.get(s.sessionId)
        if (!tab) {
          tab = document.createElement('button')
          tab.type = 'button'
          tab.className = 'agy-sup-wd-tab'
          tab.setAttribute('data-agy-supplier-worker-tab', s.sessionId)
          const td = document.createElement('span')
          td.className = 'agy-sup-w-dot'
          const tl = document.createElement('span')
          tl.className = 'agy-sup-wd-tab-label'
          tab.append(td, tl)
        }
        const isActive = s.sessionId === state.workerActiveId
        if (isActive) {
          if (tab.getAttribute('data-active') !== 'true') tab.setAttribute('data-active', 'true')
        } else if (tab.hasAttribute('data-active')) {
          tab.removeAttribute('data-active')
        }
        const td = tab.querySelector('.agy-sup-w-dot')
        const statusVal = s.status || 'completed'
        if (td && td.getAttribute('data-status') !== statusVal) td.setAttribute('data-status', statusVal)
        const tl = tab.querySelector('.agy-sup-wd-tab-label')
        const titleText = workerTitle(s)
        if (tl && tl.textContent !== titleText) tl.textContent = titleText
        if (tabs.children[i] !== tab) {
          tabs.insertBefore(tab, tabs.children[i] || null)
        }
      }
    } else if (tabs) {
      tabs.remove()
    }

    // Meta bar + metrics + body (rebuilt only when active worker detail or patch preview changes)
    const contentSig = JSON.stringify([
      state.workerActiveId,
      det ? [det.sessionId, det.status, det.kind, det.ref, det.role, det.reasoningEffort, det.fallbackFrom, det.currentTurn, det.maxTurns, det.mode, det.createdAt, det.updatedAt, det.live, det.metrics, det.conversation?.length, det.toolTrace?.length, det.fileDiffs?.length, det.lastAnswer?.length, det.lastError, det.guardrailWarnings?.length, det.worktree?.status, det.filesModified?.length, det.advisorUses, det.advisorRequest?.requestedAt] : null,
      patchPreview ? [patchPreview.ok, patchPreview.conflict, patchPreview.stat, patchPreview.patchPreview?.length, patchPreview.error] : null,
    ])
    let body = null
    if (force || contentSlot.getAttribute('data-content-sig') !== contentSig) {
      contentSlot.setAttribute('data-content-sig', contentSig)
      const contentFrag = []

    // Meta bar
    if (det) {
      const meta = document.createElement('div')
      meta.className = 'agy-sup-wd-meta'
      const metaL = document.createElement('div')
      metaL.className = 'agy-sup-wd-meta-l'
      const mCode = document.createElement('code')
      mCode.textContent = shortWorkerModel(det.ref) || det.ref
      mCode.title = det.ref
      metaL.appendChild(mCode)
      if (det.fallbackFrom) {
        const fb = document.createElement('span')
        fb.textContent = `降级自 ${shortWorkerModel(det.fallbackFrom)}`
        metaL.appendChild(fb)
      }
      if (det.kind === 'ask' || det.kind === 'parallel') {
        const kSpan = document.createElement('span')
        kSpan.textContent = det.kind === 'parallel' ? '并发盲评' : '单轮直答'
        metaL.appendChild(kSpan)
      } else {
        const turnSpan = document.createElement('span')
        turnSpan.textContent = `第 ${det.currentTurn || 0}/${det.maxTurns === -1 ? '∞' : (det.maxTurns || 30)} 轮`
        metaL.appendChild(turnSpan)
        const modeSpan = document.createElement('span')
        modeSpan.textContent = det.mode === 'workspace_write'
          ? (det.worktree ? '读写 · worktree' : '读写')
          : '只读'
        metaL.appendChild(modeSpan)
      }
      const dur = workerDurationText(det.createdAt, det.updatedAt, det.status === 'running')
      if (dur) {
        const durSpan = document.createElement('span')
        durSpan.textContent = dur
        metaL.appendChild(durSpan)
      }
      const metaR = document.createElement('span')
      metaR.textContent = det.sessionId
      meta.append(metaL, metaR)
      contentFrag.push(meta)

      const m = det.metrics
      const eff = workerEffortValue(det)
      const hasMetrics = Boolean(m && typeof m === 'object' && (m.tokPerSec > 0 || m.contextTokens > 0 || m.inputTokens > 0 || m.outputTokens > 0))
      if (hasMetrics || eff) {
        const mBar = document.createElement('div')
        mBar.className = 'agy-sup-wd-metrics'
        mBar.setAttribute('data-agy-supplier-wd-metrics', 'true')
        const tipBits = []
        if (eff) tipBits.push(`思考等级 ${effortLabel(eff)} (${eff})`)
        if (m?.inputTokens > 0) tipBits.push(`累计输入 ${m.inputTokens}`)
        if (m?.outputTokens > 0) tipBits.push(`累计输出 ${m.outputTokens}`)
        if (m?.cachedTokens > 0) tipBits.push(`命中缓存 ${m.cachedTokens}`)
        if (m?.reasoningTokens > 0) tipBits.push(`思考 Token ${m.reasoningTokens}`)
        if (tipBits.length) mBar.title = tipBits.join(' · ')
        const addChip = (text, tone = '', title = '') => {
          const c = document.createElement('span')
          c.className = 'agy-sup-wd-metric'
          if (tone) c.setAttribute('data-tone', tone)
          if (title) c.title = title
          c.textContent = text
          mBar.appendChild(c)
        }
        addChip(`思考 ${effortLabel(eff)}`, '', eff ? `思考等级：${eff}` : '思考等级：默认')
        if (m?.tokPerSec > 0) addChip(`速度 ${Number(m.tokPerSec).toFixed(1)} tok/s`)
        if (m && m.cacheHitPct !== null && m.cacheHitPct !== undefined) addChip(`缓存 ${Number(m.cacheHitPct).toFixed(1)}%`)
        if (m?.contextTokens > 0 && m?.contextWindow > 0) {
          const pct = Number(m.contextPct || 0)
          const tone = pct >= 90 ? 'bad' : (pct >= 75 ? 'warn' : '')
          addChip(`上下文 ${formatWorkerTokCount(m.contextTokens)}/${formatWorkerTokCount(m.contextWindow)} (${pct.toFixed(1)}%)`, tone)
        }
        if (m && (m.inputTokens > 0 || m.outputTokens > 0)) {
          const totTone = (Number(m.inputTokens) || 0) >= 20_000_000 ? 'warn' : ''
          addChip(`累计 ${formatWorkerTokCount(m.inputTokens)}入/${formatWorkerTokCount(m.outputTokens)}出`, totTone, `累计输入 ${m.inputTokens || 0} · 累计输出 ${m.outputTokens || 0}`)
        }
        if (det.advisorRef && det.advisorUses > 0) {
          addChip(`顾问 ${det.advisorUses}/${det.advisorMaxUses || 3}`, '', `顾问模型：${shortWorkerModel(det.advisorRef)}`)
        }
        contentFrag.push(mBar)
      }
    }

    // Body conversation stream
    body = document.createElement('div')
    body.className = 'agy-sup-wd-body'
    body.addEventListener?.('scroll', () => {
      state.workerAutoScroll = (body.scrollHeight - body.scrollTop - body.clientHeight) < 60
    })

    if (!det) {
      const empty = document.createElement('div')
      empty.className = 'agy-sup-w-banner'
      empty.textContent = state.workerActiveId ? t("正在读取内部工人对话…") : t("暂无内部工人会话记录")
      body.appendChild(empty)
    } else {
      const conv = Array.isArray(det.conversation) ? det.conversation : []
      const trace = Array.isArray(det.toolTrace) ? det.toolTrace : []
      let traceCursor = 0

      for (let i = 0; i < conv.length; i++) {
        const m = conv[i]
        if (m.role === 'user') {
          const wrap = document.createElement('div')
          wrap.className = 'agy-sup-w-msg'
          const lbl = document.createElement('div')
          lbl.className = 'agy-sup-w-role'
          lbl.textContent = i === 0 ? '主控派发指令' : '主控追问'
          wrap.appendChild(lbl)
          const txt = String(m.text || '')
          if (txt.length > 500) {
            const sum = document.createElement('summary')
            const preview = document.createElement('span')
            preview.textContent = txt.slice(0, 260).replace(/\s+/g, ' ') + '…'
            const hint = document.createElement('span')
            hint.className = 'agy-sup-w-role'
            hint.textContent = `展开完整指令（共 ${txt.length} 字）`
            sum.append(preview, hint)
            const full = document.createElement('div')
            full.className = 'agy-sup-w-user-full'
            full.textContent = txt
            wrap.appendChild(makeDetailsToggle(`${det.sessionId}:u:${i}`, 'agy-sup-w-user-details', sum, full, false))
          } else {
            const box = document.createElement('div')
            box.className = 'agy-sup-w-user'
            box.textContent = txt
            wrap.appendChild(box)
          }
          body.appendChild(wrap)
          continue
        }

        if (m.role === 'assistant') {
          const msgIdx = i
          const wrap = document.createElement('div')
          wrap.className = 'agy-sup-w-msg'
          const lbl = document.createElement('div')
          lbl.className = 'agy-sup-w-role'
          lbl.textContent = det.role ? `${det.role} (${shortWorkerModel(det.ref)})` : shortWorkerModel(det.ref)
          wrap.appendChild(lbl)

          const card = document.createElement('div')
          card.className = 'agy-sup-w-asst'
          if (m.reasoning) {
            const sum = document.createElement('summary')
            sum.textContent = `思考过程 · ${m.reasoning.length} 字`
            const tb = document.createElement('div')
            tb.className = 'agy-sup-w-think-body'
            tb.textContent = m.reasoning
            card.appendChild(makeDetailsToggle(`${det.sessionId}:r:${msgIdx}`, 'agy-sup-w-think', sum, tb, false))
          }
          if (m.text) {
            const md = document.createElement('div')
            md.className = 'agy-supplier-body'
            md.innerHTML = renderMarkdown(m.text)
            card.appendChild(md)
          }
          if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
            const pairedOutputs = []
            while (i + 1 < conv.length && conv[i + 1].role === 'tool' && pairedOutputs.length < m.toolCalls.length) {
              pairedOutputs.push(conv[++i])
            }
            for (let k = 0; k < m.toolCalls.length; k++) {
              const tc = m.toolCalls[k]
              const outMsg = pairedOutputs[k]
              const tr = trace[traceCursor++]
              const ok = outMsg?.ok !== undefined ? outMsg.ok : (tr ? tr.ok : true)
              card.appendChild(renderToolCard({
                key: `${det.sessionId}:tc:${msgIdx}:${k}`,
                name: tc.name || outMsg?.name || tr?.tool || 'tool',
                args: tc.args || (tr?.args ? JSON.stringify(tr.args, null, 2) : ''),
                output: outMsg?.output ?? '',
                status: ok ? 'ok' : 'error',
                ms: tr?.ms || 0,
                summary: tr?.summary || '',
              }))
            }
          }
          wrap.appendChild(card)
          body.appendChild(wrap)
          continue
        }

        if (m.role === 'tool') {
          body.appendChild(renderToolCard({
            key: `${det.sessionId}:to:${i}`,
            name: m.name || 'tool',
            args: '',
            output: m.output || '',
            status: m.ok === false ? 'error' : 'ok',
            ms: 0,
            summary: '',
          }))
        }
      }

      if (det.status === 'running' && det.live) {
        const live = det.live
        const wrap = document.createElement('div')
        wrap.className = 'agy-sup-w-msg'
        const lbl = document.createElement('div')
        lbl.className = 'agy-sup-w-role'
        const lDot = document.createElement('span')
        lDot.className = 'agy-sup-w-dot'
        lDot.setAttribute('data-status', 'running')
        const phaseMap = {
          connecting: '正在请求模型…',
          thinking: '正在思考…',
          responding: '正在输出回复…',
          tool_args: `正在构造工具参数 (${live.toolName || 'tool'} · ${live.toolArgsChars || 0}字)…`,
          running_tool: `正在执行工具 (${live.toolName || 'tool'})…`,
        }
        const lTxt = document.createElement('span')
        lTxt.textContent = `第 ${live.turn || det.currentTurn || 1} 轮 · ${phaseMap[live.phase] || '运行中…'}`
        lbl.append(lDot, lTxt)
        wrap.appendChild(lbl)

        const card = document.createElement('div')
        card.className = 'agy-sup-w-asst'
        card.setAttribute('data-live', 'true')

        if (live.thinking) {
          const sum = document.createElement('summary')
          sum.textContent = `实时思考 · ${live.thinking.length} 字`
          const tb = document.createElement('div')
          tb.className = 'agy-sup-w-think-body'
          tb.textContent = live.thinking
          card.appendChild(makeDetailsToggle(`${det.sessionId}:live-think:${live.turn}`, 'agy-sup-w-think', sum, tb, true))
        }
        if (live.text) {
          const md = document.createElement('div')
          md.className = 'agy-supplier-body'
          md.innerHTML = renderMarkdown(live.text)
          const caret = document.createElement('span')
          caret.className = 'agy-supplier-caret'
          md.appendChild(caret)
          card.appendChild(md)
        } else if (!live.thinking && !(live.activeTools?.length)) {
          const wait = document.createElement('div')
          wait.className = 'agy-sup-w-role'
          wait.textContent = phaseMap[live.phase] || '等待内部工人响应…'
          card.appendChild(wait)
        }
        if (Array.isArray(live.activeTools) && live.activeTools.length) {
          for (let k = 0; k < live.activeTools.length; k++) {
            const at = live.activeTools[k]
            card.appendChild(renderToolCard({
              key: `${det.sessionId}:live-tc:${live.turn}:${k}`,
              name: at.name,
              args: at.args,
              output: at.outputPreview || '',
              status: at.status || 'running',
              ms: at.ms || 0,
              summary: at.summary || '',
            }))
          }
        }
        wrap.appendChild(card)
        body.appendChild(wrap)
      }

      if (det.status === 'waiting_advisor' && det.advisorRequest?.question) {
        const req = det.advisorRequest
        const advBanner = document.createElement('div')
        advBanner.className = 'agy-sup-w-banner'
        advBanner.setAttribute('data-tone', 'warn')
        advBanner.setAttribute('data-agy-supplier-advisor-request', 'true')
        const isDelegate = req.urgency === 'delegate' || (Array.isArray(req.proposedSubtasks) && req.proposedSubtasks.length > 0)
        if (isDelegate) advBanner.setAttribute('data-agy-supplier-delegate-request', 'true')
        const modeTag = req.delegateMode === 'handoff' ? '串行接力' : (req.delegateMode === 'parallel' ? '并行拆分' : '拆分/接力')
        const subtasksText = Array.isArray(req.proposedSubtasks) && req.proposedSubtasks.length
          ? `\n建议拆分子任务：\n${req.proposedSubtasks.map((st, idx) => {
            const m = st.mode ? ` (${st.mode})` : ''
            const f = Array.isArray(st.files) && st.files.length ? ` [${st.files.join(', ')}]` : ''
            const r = st.reason ? ` — ${st.reason}` : ''
            return `${idx + 1}) ${st.role || `子任务${idx + 1}`}${m}${f}：${st.task || ''}${r}`
          }).join('\n')}`
          : ''
        const optText = Array.isArray(req.options) && req.options.length
          ? `\n备选方案：${req.options.map((o, idx) => `${idx + 1}) ${o}`).join(' · ')}`
          : ''
        advBanner.textContent = isDelegate
          ? `📋 子代理申请新建/接力子代理（${modeTag} · 等待主代理审批，也可在下方输入框直接回复）：\n${req.question}${subtasksText}${optText}`
          : `🙋 子代理向主代理求助（等待答复，也可在下方输入框直接回复唤醒）：\n${req.question}${optText}`
        body.appendChild(advBanner)
      }
      if (det.guardrailWarnings?.length) {
        const w = document.createElement('div')
        w.className = 'agy-sup-w-banner'
        w.setAttribute('data-tone', 'warn')
        w.textContent = '护栏提示：' + det.guardrailWarnings.join(' | ')
        body.appendChild(w)
      }
      if (det.lastError) {
        const e = document.createElement('div')
        e.className = 'agy-sup-w-banner'
        e.setAttribute('data-tone', 'error')
        e.textContent = '错误：' + det.lastError
        body.appendChild(e)
      }
      if (patchPreview) {
        const statusTone = patchPreview.ok ? '' : 'error'
        const pBanner = document.createElement('div')
        pBanner.className = 'agy-sup-w-banner'
        if (statusTone) pBanner.setAttribute('data-tone', statusTone)
        pBanner.textContent = patchPreview.ok
          ? (patchPreview.empty ? 'Worktree 预检：无净文件变更' : `Worktree 预检通过（可无冲突合入）：${(patchPreview.filesChanged || []).join(', ')}`)
          : `Worktree 预检冲突：${patchPreview.error || 'git apply --check failed'}`
        body.appendChild(pBanner)
        if (patchPreview.patchPreview) {
          body.appendChild(renderColoredDiffCard({
            key: `${det.sessionId}:wt-preview`,
            title: 'Worktree 补丁预览',
            badgeText: `${(patchPreview.filesChanged || []).length} 文件`,
            diffText: patchPreview.patchPreview,
            defaultOpen: true,
          }))
        }
      }
      if (Array.isArray(det.fileDiffs) && det.fileDiffs.length) {
        for (let di = 0; di < det.fileDiffs.length; di++) {
          const fd = det.fileDiffs[di]
          if (!fd?.path) continue
          const badge = fd.deleted ? '已删除' : `+${fd.added || 0} / -${fd.removed || 0}`
          body.appendChild(renderColoredDiffCard({
            key: `${det.sessionId}:diff:${fd.path}`,
            title: `变更 Diff · ${fd.path}`,
            badgeText: badge,
            diffText: fd.preview || '(无文本预览)',
            defaultOpen: false,
          }))
        }
      } else if (det.filesModified?.length) {
        const f = document.createElement('div')
        f.className = 'agy-sup-w-banner'
        f.textContent = `修改文件 (${det.filesModified.length})：` + det.filesModified.join(', ')
        body.appendChild(f)
      }
    }

      contentFrag.push(body)
      contentSlot.replaceChildren(...contentFrag)
    }

    // Stable composer & footer (preserves focus/cursor while live streaming updates)
    if (compSlot) {
      const canContinue = Boolean(det && det.kind !== 'ask' && det.kind !== 'parallel' && det.status !== 'running')
      const compKey = `${det?.sessionId || ''}|${canContinue ? 'edit' : 'view'}|${det?.cwd || ''}`
      if (compSlot.getAttribute('data-comp-key') !== compKey) {
        compSlot.setAttribute('data-comp-key', compKey)
        const cNodes = []
        if (canContinue) {
          const row = document.createElement('div')
          row.className = 'agy-sup-wd-compose-row'
          const inp = document.createElement('textarea')
          inp.className = 'agy-sup-wd-input'
          inp.rows = 1
          inp.placeholder = t("继续追问该内部工人（保留完整上下文与缓存，Enter 发送，Shift+Enter 换行）…")
          inp.value = state.workerDrafts.get(det.sessionId) || ''
          inp.addEventListener?.('input', () => { state.workerDrafts.set(det.sessionId, inp.value) })
          inp.addEventListener?.('keydown', ev => {
            if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229) {
              ev.preventDefault()
              ev.stopPropagation?.()
              submitWorkerFollowUp(det.sessionId, inp)
            }
          })
          const sendBtn = document.createElement('button')
          sendBtn.type = 'button'
          sendBtn.className = 'agy-sup-wd-send'
          sendBtn.setAttribute('data-agy-supplier-wd-send', det.sessionId)
          sendBtn.textContent = t("追问")
          row.append(inp, sendBtn)
          cNodes.push(row)
        }
        const foot = document.createElement('div')
        foot.className = 'agy-sup-wd-foot'
        foot.style.padding = '0'
        foot.style.border = '0'
        foot.style.background = 'transparent'
        const footL = document.createElement('span')
        footL.textContent = det?.cwd ? `工作区：${det.cwd}` : (det?.kind === 'ask' || det?.kind === 'parallel' ? '单轮直答 / 并发盲评' : '未绑定工作区')
        footL.style.overflow = 'hidden'
        footL.style.textOverflow = 'ellipsis'
        footL.style.whiteSpace = 'nowrap'
        const footR = document.createElement('button')
        footR.type = 'button'
        footR.className = 'agy-sup-wd-btn'
        footR.setAttribute('data-agy-supplier-wd-bottom', 'true')
        footR.textContent = t("回到底部")
        foot.append(footL, footR)
        cNodes.push(foot)
        compSlot.replaceChildren(...cNodes)
      }
    }

    if (body) {
      if (wasNearBottom || state.workerAutoScroll) {
        body.scrollTop = body.scrollHeight
      } else {
        body.scrollTop = prevScrollTop
      }
    }
  }

  const hostApi = {
    version: VERSION,
    locale,
    localeSetting: setting,
    runtimeHash,
    setCatalog(catalog) {
      state.catalog = Array.isArray(catalog) ? catalog : []
      state.lastConversationId = conversationId()
      if (!state.selected) {
        state.selected = loadSelection()
        state.reasoning = loadReasoning(state.selected?.ref)
      } else {
        state.selected = modelByRef(state.selected.ref) || state.selected
        state.reasoning = normalizeEffortForModel(state.reasoning, state.selected)
      }
      reconcileStalePending(state.lastConversationId)
      requestHistoryFromSidecar(state.lastConversationId)
      refreshMenu(true)
      applyTrigger()
      syncTurns()
      return { ok: true, models: allModels().length }
    },
    hydrateUiState(uiState) {
      if (!uiState || typeof uiState !== 'object') return false
      state.uiState = {
        lastSelection: typeof uiState.lastSelection === 'string' ? uiState.lastSelection : '',
        selections: uiState.selections && typeof uiState.selections === 'object' ? uiState.selections : {},
        reasoning: uiState.reasoning && typeof uiState.reasoning === 'object' ? uiState.reasoning : {},
      }
      try {
        if (state.uiState.lastSelection && !localStorage.getItem(LAST_SELECTION_KEY)) {
          localStorage.setItem(LAST_SELECTION_KEY, state.uiState.lastSelection)
        }
        for (const [cid, ref] of Object.entries(state.uiState.selections)) {
          if (ref && !localStorage.getItem(selectionKeyFor(cid))) localStorage.setItem(selectionKeyFor(cid), ref)
        }
        for (const [ref, eff] of Object.entries(state.uiState.reasoning)) {
          if (eff && !localStorage.getItem(reasoningKey(ref))) localStorage.setItem(reasoningKey(ref), eff)
        }
      } catch {}
      if (!state.selected) {
        state.selected = loadSelection()
        state.reasoning = loadReasoning(state.selected?.ref)
        applyTrigger()
        refreshMenu(true)
      }
      requestHistoryFromSidecar(conversationId())
      return true
    },
    hydrateHistory(convId, diskTurns, selectedRef = '') {
      const targetConvId = String(convId || '').trim()
      if (!targetConvId) return false
      state.hydratedConvs.add(targetConvId)
      const key = historyKeyFor(targetConvId)
      const localTurns = readHistory(key)
      const byId = new Map()
      for (const dt of (Array.isArray(diskTurns) ? diskTurns : [])) {
        if (dt && typeof dt === 'object' && dt.id) byId.set(dt.id, { ...dt })
      }
      for (const lt of localTurns) {
        if (!lt || typeof lt !== 'object' || !lt.id) continue
        const prev = byId.get(lt.id)
        if (!prev || lt.pending || (!prev.answer && lt.answer) || String(lt.answer || '').length >= String(prev.answer || '').length) {
          byId.set(lt.id, lt)
        }
      }
      const merged = [...byId.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0))
      for (const turn of merged) {
        if (turn.pending && !state.pending.has(turn.id)) {
          turn.pending = false
          if (!turn.error && !turn.stopped) turn.error = "连接已中断或页面已刷新，请求未完成"
        }
      }
      if (merged.length) writeHistory(merged, key, { syncDisk: false })
      if (selectedRef) {
        try {
          if (!localStorage.getItem(selectionKeyFor(targetConvId))) localStorage.setItem(selectionKeyFor(targetConvId), selectedRef)
        } catch {}
      }
      if (targetConvId === conversationId()) {
        if (!state.selected && selectedRef) {
          state.selected = loadSelection(targetConvId)
          state.reasoning = loadReasoning(state.selected?.ref)
        }
        applyTrigger()
        refreshMenu(true)
        syncTurns()
        syncComposerGenerating()
      }
      return true
    },
    delta(requestId, text, convId) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      if (live.thinkStartAt && !live.turn.thinkMs) {
        live.turn.thinkMs = Math.max(1, Date.now() - live.thinkStartAt)
      }
      live.turn.answer = `${live.turn.answer || ''}${text || ''}`
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      if (targetConvId === conversationId()) {
        const body = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"] .agy-supplier-body`)
        if (body) {
          const shouldScroll = isNearBottom()
          body.innerHTML = renderMarkdown(live.turn.answer)
          const caret = document.createElement('span')
          caret.className = 'agy-supplier-caret'
          body.appendChild(caret)
          if (shouldScroll) scrollConversationToBottom()
        }
      }
      return true
    },
    reasoning(requestId, text, convId) {
      if (!text) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      if (!live.thinkStartAt) live.thinkStartAt = Date.now()
      live.turn.trace = `${live.turn.trace || ''}${text}`
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      if (targetConvId === conversationId()) {
        const turnEl = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"]`)
        if (turnEl) {
          const shouldScroll = isNearBottom()
          const assistant = turnEl.querySelector('.agy-supplier-assistant')
          const body = turnEl.querySelector('.agy-supplier-body')
          let details = turnEl.querySelector('.agy-supplier-thinking')
          if (!details) {
            details = document.createElement('details')
            details.className = 'agy-supplier-thinking'
            const summary = document.createElement('summary')
            const sLabel = document.createElement('span')
            sLabel.className = 'agy-supplier-thinking-label'
            const copyTrace = document.createElement('button')
            copyTrace.type = 'button'
            copyTrace.className = 'agy-supplier-action'
            copyTrace.setAttribute('data-agy-supplier-copy-trace', requestId)
            copyTrace.textContent = t("复制思考")
            summary.append(sLabel, copyTrace)
            const trace = document.createElement('div')
            trace.className = 'trace'
            details.append(summary, trace)
            assistant?.insertBefore(details, body)
          }
          details.querySelector('.agy-supplier-thinking-label').textContent = t("思考过程 · {0} 字", live.turn.trace.length)
          const traceEl = details.querySelector('.trace')
          traceEl.textContent = live.turn.trace
          if (body && !live.turn.answer) {
            body.textContent = t("正在思考…")
            const caret = document.createElement('span')
            caret.className = 'agy-supplier-caret'
            body.appendChild(caret)
          }
          if (shouldScroll) scrollConversationToBottom()
        }
      }
      return true
    },
    toolEvent(requestId, ev, convId) {
      if (!ev || !ev.name) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      let live = state.liveTurns.get(requestId)
      if (!live) {
        const stored = readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)
        if (!stored) return false
        live = { convId: targetConvId, turn: { ...stored }, lastWrite: 0 }
        state.liveTurns.set(requestId, live)
      }
      const list = Array.isArray(live.turn.tools) ? [...live.turn.tools] : []
      const idx = list.findIndex(item => item.id === ev.id)
      if (idx >= 0) list[idx] = { ...list[idx], ...ev }
      else list.push(ev)
      live.turn.tools = list
      touchWatchdog(requestId, targetConvId)
      if (Date.now() - live.lastWrite >= 400) flushLiveTurn(requestId)
      if (targetConvId === conversationId()) {
        const turnEl = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"]`)
        if (turnEl) {
          const shouldScroll = isNearBottom()
          const assistant = turnEl.querySelector('.agy-supplier-assistant')
          const body = turnEl.querySelector('.agy-supplier-body')
          let toolsEl = turnEl.querySelector('.agy-supplier-tools')
          if (!toolsEl) {
            toolsEl = document.createElement('details')
            toolsEl.className = 'agy-supplier-tools'
            toolsEl.append(document.createElement('summary'), Object.assign(document.createElement('div'), { className: 'agy-supplier-tools-list' }))
            assistant?.insertBefore(toolsEl, body)
          }
          const running = list.find(t => t.status === 'running')
          const names = [...new Set(list.map(t => t.name))].slice(0, 4).join(', ')
          toolsEl.querySelector('summary').textContent = running
            ? t("正在调用 {0}… ({1})", running.name, list.length)
            : t("工具调用 · {0} 次 ({1})", list.length, names)
          const tList = toolsEl.querySelector('.agy-supplier-tools-list')
          tList.replaceChildren(...list.map(item => {
            const row = document.createElement('div')
            row.className = 'agy-supplier-tool-item'
            const dot = document.createElement('span')
            dot.className = 'agy-supplier-tool-dot'
            dot.setAttribute('data-status', item.status || 'running')
            const txt = document.createElement('span')
            const argHint = item.args?.role || item.args?.query || item.args?.url || item.args?.path || item.args?.pattern || item.args?.command || item.args?.sessionId || ''
            txt.textContent = `${item.name}${argHint ? `(${String(argHint).slice(0, 50)})` : ''}${item.summary ? ` → ${diagnostic(item.summary)}` : ''}`
            row.append(dot, txt)
            return row
          }))
          if (body && !live.turn.answer && running) {
            body.textContent = t("正在执行 {0}…", running.name)
            const caret = document.createElement('span')
            caret.className = 'agy-supplier-caret'
            body.appendChild(caret)
          }
          if (shouldScroll) scrollConversationToBottom()
        }
      }
      return true
    },
    heartbeat(requestId, convId, statusText = '') {
      if (!state.pending.has(requestId)) return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      touchWatchdog(requestId, targetConvId)
      if (statusText && targetConvId === conversationId()) {
        const live = state.liveTurns.get(requestId)
        if (live && !live.turn.answer) {
          const body = document.querySelector(`[data-agy-supplier-turn="${safeEscape(requestId)}"] .agy-supplier-body`)
          if (body) {
            body.textContent = diagnostic(statusText)
            const caret = document.createElement('span')
            caret.className = 'agy-supplier-caret'
            body.appendChild(caret)
          }
        }
      }
      return true
    },
    metrics(requestId, convId, metrics) {
      if (!metrics || typeof metrics !== 'object') return false
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      if (state.pending.has(requestId)) touchWatchdog(requestId, targetConvId)
      const live = state.liveTurns.get(requestId)
      if (live) live.turn.metrics = metrics
      state.liveMetricsByConv.set(targetConvId, metrics)
      recordTelemetrySample(targetConvId, metrics)
      if (targetConvId === conversationId()) renderComposerTelemetry()
      return true
    },
    complete(requestId, text, convId, trace, metrics) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      if (!state.pending.has(requestId) && !live) return false
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const now = Date.now()
      const storedAt = live?.startedAt || live?.turn?.at || readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)?.at || now
      const patch = { answer: text || '', pending: false, error: null, stopped: false, durationMs: Math.max(0, now - storedAt) }
      if (trace) patch.trace = trace
      else if (live?.turn?.trace) patch.trace = live.turn.trace
      if (live?.turn?.thinkMs) patch.thinkMs = live.turn.thinkMs
      else if (live?.thinkStartAt) patch.thinkMs = Math.max(1, now - live.thinkStartAt)
      if (metrics && typeof metrics === 'object') {
        patch.metrics = metrics
        state.liveMetricsByConv.set(targetConvId, metrics)
        recordTelemetrySample(targetConvId, metrics)
      }
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      syncComposerGenerating()
      if (targetConvId === conversationId()) renderComposerTelemetry()
      return true
    },
    stopped(requestId, convId, metrics) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      if (!state.pending.has(requestId) && !live) return false
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const now = Date.now()
      const storedAt = live?.startedAt || live?.turn?.at || readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)?.at || now
      const patch = { pending: false, error: null, stopped: true, durationMs: Math.max(0, now - storedAt) }
      if (live?.turn?.answer) patch.answer = live.turn.answer
      if (live?.turn?.trace) patch.trace = live.turn.trace
      if (live?.turn?.thinkMs) patch.thinkMs = live.turn.thinkMs
      else if (live?.thinkStartAt) patch.thinkMs = Math.max(1, now - live.thinkStartAt)
      if (metrics && typeof metrics === 'object') {
        patch.metrics = metrics
        state.liveMetricsByConv.set(targetConvId, metrics)
      }
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      syncComposerGenerating()
      if (targetConvId === conversationId()) renderComposerTelemetry()
      return true
    },
    error(requestId, message, convId, metrics) {
      const targetConvId = convId || state.requestConversations.get(requestId) || conversationId()
      const live = state.liveTurns.get(requestId)
      if (!state.pending.has(requestId) && !live) return false
      state.pending.delete(requestId)
      state.requestConversations.delete(requestId)
      clearRequestTimers(requestId)
      const now = Date.now()
      const storedAt = live?.startedAt || live?.turn?.at || readHistory(historyKeyFor(targetConvId)).find(t => t.id === requestId)?.at || now
      const patch = { pending: false, error: String(message || "供应商调用失败"), stopped: false, durationMs: Math.max(0, now - storedAt) }
      if (live?.turn?.answer) patch.answer = live.turn.answer
      if (live?.turn?.trace) patch.trace = live.turn.trace
      if (live?.turn?.thinkMs) patch.thinkMs = live.turn.thinkMs
      const effectiveMetrics = (metrics && typeof metrics === 'object') ? metrics : live?.turn?.metrics
      if (effectiveMetrics && typeof effectiveMetrics === 'object') {
        patch.metrics = effectiveMetrics
        state.liveMetricsByConv.set(targetConvId, effectiveMetrics)
      }
      updateTurn(requestId, patch, targetConvId)
      state.liveTurns.delete(requestId)
      syncComposerGenerating()
      if (targetConvId === conversationId()) renderComposerTelemetry()
      return true
    },
    setMixConfig(cfg) {
      if (typeof cfg?.hasLsApi === 'boolean') state.hasLsApi = cfg.hasLsApi
      saveMixConfigLocal({
        ...(cfg || {}),
        hideMenuControls: Boolean(cfg?.hideMenuControls),
        orchestratorExecutor: typeof cfg?.orchestratorExecutor === 'string' ? cfg.orchestratorExecutor : '',
        orchestratorExecutorReasoning: typeof cfg?.orchestratorExecutorReasoning === 'string' ? cfg.orchestratorExecutorReasoning : '',
      })
      applyTrigger()
      refreshMenu(true)
      if (state.openSubmenu?.kind === 'executor') {
        renderSubmenuPortal(document.querySelector('[data-agy-supplier-exec-trigger]'))
      }
      return { ok: true, mixConfig: { ...state.mixConfig } }
    },
    bridgeResult(requestId, result) {
      const fn = state.bridgeWaiters.get(requestId)
      if (!fn) return false
      state.bridgeWaiters.delete(requestId)
      try { fn(result) } catch {}
      return true
    },
    notify(text, isError = false) {
      showLandingStatus(String(text || ''), Boolean(isError), { timeoutMs: 4000 })
      return true
    },
    state() {
      return { version: VERSION, conversationId: conversationId(), selected: state.selected, reasoning: state.reasoning, pendingReasoning: state.pendingReasoning, mixConfig: { ...state.mixConfig }, models: allModels().length, pending: [...state.pending], bridgeReady: state.bridgeReady, creating: state.creating, lastLandingCreate: state.lastLandingCreate }
    },
    ping() { ensureBindings(); return true },
    notify(message, isError = false) {
      showLandingStatus(String(message || ''), Boolean(isError))
      return true
    },
    workerSessions(list) {
      state.workerSessions = Array.isArray(list) ? list : []
      notifyRunningChange()
      const scoped = scopedWorkerSessions()
      const runningInScope = scoped.filter(s => s.status === 'running')
      const newlyStarted = state.workerSessionsBootstrapped
        ? runningInScope.find(s => !state.seenRunningWorkerIds.has(s.sessionId))
        : null
      for (const s of runningInScope) state.seenRunningWorkerIds.add(s.sessionId)
      state.workerSessionsBootstrapped = true
      if (newlyStarted && state.mixConfig?.autoOpenWorkerDrawer && !state.workerDrawerOpen) {
        openWorkerDrawer(newlyStarted.sessionId)
        return true
      }
      if (state.workerDrawerOpen) {
        if (!state.workerActiveId && scoped.length) {
          const target = scoped.find(s => s.status === 'running') || scoped[0]
          if (target?.sessionId) subscribeWorker(target.sessionId)
        }
        renderWorkerDrawer(false)
      }
      syncWorkerOverview()
      syncWorkerPill()
      return true
    },
    workerDetail(detail, sessionId = '') {
      const sid = String(detail?.sessionId || sessionId || '').trim()
      if (!sid || sid !== state.workerActiveId) return false
      state.workerDetail = detail || null
      if (state.workerDrawerOpen) renderWorkerDrawer(false)
      return true
    },
    workerPatchPreview(sessionId, preview) {
      const sid = String(sessionId || '').trim()
      if (!sid) return false
      state.workerPatchPreviews.set(sid, preview || null)
      if (state.workerDrawerOpen && state.workerActiveId === sid) renderWorkerDrawer(true)
      return true
    },
    openWorkerDrawer(sessionId = '') {
      openWorkerDrawer(sessionId)
      return true
    },
    runningDirect(list) {
      state.remoteRunningDirect = Array.isArray(list) ? list : []
      notifyRunningChange()
      return true
    },
    getRunningConversations() {
      return getRunningConversations()
    },
    stopConversation(convId) {
      return stopConversationRequests(convId)
    },
    dispose() {
      state.pending.clear()
      state.requestConversations.clear()
      state.liveTurns.clear()
      state.remoteRunningDirect = []
      state.workerSessions = []
      notifyRunningChange(true)
      clearInterval(state.timer)
      if (state.observerTimer) { clearTimeout(state.observerTimer); state.observerTimer = null }
      if (state.landingTimer) { clearTimeout(state.landingTimer); state.landingTimer = null }
      state.historyIdsCache.clear()
      state.nativeCountCache.clear()
      state.nativeCountInflight.clear()
      state.lastDomNativeCount.clear()
      for (const t of state.historySyncTimers.values()) clearTimeout(t)
      state.historySyncTimers.clear()
      for (const id of [...state.stopTimers.keys()]) clearRequestTimers(id)
      for (const observer of state.observers) observer.disconnect()
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('input', onInput, true)
      document.removeEventListener?.('mouseover', onMouseOver, true)
      window.removeEventListener?.('mouseup', onMouseUp, true)
      window.removeEventListener('click', onClick, true)
      window.removeEventListener?.('popstate', onPopState)
      closeSubmenuPortal()
      state.effortPopoverOpen = false
      renderEffortPortal(null)
      document.querySelectorAll('[data-agy-supplier-active]').forEach(el => {
        el.removeAttribute('data-agy-supplier-active')
        el.querySelectorAll('.agy-supplier-selected-label').forEach(lbl => lbl.remove())
        restoreTriggerAttributes(el)
      })
      document.querySelectorAll('[data-agy-supplier-mix-on]').forEach(el => {
        el.removeAttribute('data-agy-supplier-mix-on')
      })
      document.querySelectorAll('[data-agy-supplier-suppress-native-check]').forEach(el => {
        el.removeAttribute('data-agy-supplier-suppress-native-check')
      })
      document.querySelectorAll('[data-agy-supplier-hide-empty]').forEach(el => {
        el.removeAttribute('data-agy-supplier-hide-empty')
      })
      document.querySelectorAll('[data-agy-supplier-telemetry],[data-agy-supplier-telemetry-portal]').forEach(el => el.remove())
      document.querySelectorAll('[data-agy-supplier-generating]').forEach(el => {
        el.removeAttribute('data-agy-supplier-generating')
      })
      document.querySelectorAll('[data-agy-supplier-override-send]').forEach(el => {
        el.removeAttribute('data-agy-supplier-override-send')
      })
      document.querySelectorAll('[data-agy-supplier-hidden-anchor]').forEach(el => {
        el.removeAttribute('data-agy-supplier-hidden-anchor')
      })
      document.querySelectorAll('[data-agy-supplier-has-floating]').forEach(el => {
        el.removeAttribute('data-agy-supplier-has-floating')
      })
      document.querySelectorAll('[data-agy-supplier-effort-host]').forEach(el => {
        el.removeAttribute('data-agy-supplier-effort-host')
      })
      document.querySelectorAll('[data-agy-supplier-menu],[data-agy-supplier-portal],[data-agy-supplier-effort-portal],[data-agy-supplier-trigger-effort],[data-agy-supplier-thread],[data-agy-supplier-turn],[data-agy-supplier-status],[data-agy-supplier-composer-stop],[data-agy-supplier-send],[data-agy-supplier-worker-overview],[data-agy-supplier-worker-pill],[data-agy-supplier-worker-drawer],#agy-supplier-style').forEach(el => el.remove())
      delete globalThis.__agySupplier
      delete globalThis.__agySupplierHost
    },
  }

  function isNativeModelPanelSelection(target) {
    if (!target || target.closest?.('[data-agy-supplier-menu], [data-agy-supplier-portal], [data-agy-supplier-effort-portal], [data-agy-supplier-trigger-effort], [data-agy-supplier-telemetry], [data-agy-supplier-telemetry-portal]')) return false
    if (target.closest?.('[data-testid="model-selector-effort-option"]')) return true
    const panel = target.closest?.('[data-testid="model-selector-panel"]')
    const radio = target.closest?.('[role="menuitemradio"]')
    if (radio && !radio.hasAttribute('data-agy-supplier-item') && (panel || document.querySelector('[data-testid="model-selector-panel"]'))) {
      return true
    }
    const item = target.closest?.('[role="menuitem"]')
    if (panel && item && !item.hasAttribute('data-agy-supplier-item')) return true
    return false
  }

  function isOpenListbox() {
    for (const lb of document.querySelectorAll('[role="listbox"]')) {
      if (lb.hidden || lb.style?.display === 'none' || lb.getAttribute?.('aria-hidden') === 'true') continue
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(lb) : null
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue
      if (typeof lb.getBoundingClientRect === 'function') {
        const rect = lb.getBoundingClientRect()
        if (!rect || rect.width <= 0 || rect.height <= 0) continue
        const hasOptions = typeof lb.querySelector === 'function'
          ? Boolean(lb.querySelector('[role="option"], [role="menuitem"], li, button'))
          : false
        const hasContent = hasOptions || Boolean(lb.children?.length) || Boolean((lb.textContent || '').trim())
        if (!hasContent) continue
      }
      if (typeof lb.getClientRects === 'function') {
        if (lb.getClientRects().length > 0) return true
      } else {
        return true
      }
    }
    return false
  }

  function isInlineMessageEdit(target) {
    return Boolean(target?.closest?.(
      '[data-agy-ext-root], [data-powertools-edit], [data-agy-powertools-edit], [data-agy-inline-edit], .agy-inline-edit, [data-testid="user-input-step"]',
    ))
  }

  function isSendWithModEnterEnabled() {
    if (globalThis.__agySendWithModEnter === true) return true
    try {
      for (const key of ['sendWithModEnter', 'antigravity.sendWithModEnter']) {
        if (localStorage?.getItem?.(key) === 'true') return true
      }
    } catch {}
    return false
  }

  function onKeyDown(event) {
    if ((event.key === 'Enter' || event.key === ' ') && isNativeModelPanelSelection(event.target)) {
      clearSupplierSelection()
      return
    }
    if (
      event.key === 'Escape'
      && state.workerDrawerOpen
    ) {
      event.preventDefault()
      event.stopImmediatePropagation()
      closeWorkerDrawer()
      return
    }
    if (
      event.key === 'Escape'
      && (state.effortPopoverOpen || state.openSubmenu || state.telemetryPopover)
    ) {
      state.effortPopoverOpen = false
      renderEffortPortal(null)
      closeTelemetryPopover()
      closeSubmenuPortal()
      refreshMenu(true)
      return
    }
    if (
      event.key === 'Escape'
      && !event.defaultPrevented
      && !event.isComposing
      && event.keyCode !== 229
      && !isOpenListbox()
      && !isInlineMessageEdit(event.target)
      && !document.querySelector('[data-testid="model-selector-panel"], [role="dialog"], [role="menu"], [aria-modal="true"]')
    ) {
      const tag = String(event.target?.tagName || '').toUpperCase()
      const inOtherInput = (tag === 'INPUT' || tag === 'TEXTAREA') && !findComposer(event.target)?.contains(event.target)
      const activeId = inOtherInput ? '' : activePendingForConversation()
      if (activeId) {
        event.preventDefault()
        event.stopImmediatePropagation()
        stopRequest(activeId)
        return
      }
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229 || event.key === 'Process') return
    if (isOpenListbox() || isInlineMessageEdit(event.target)) return
    if (isSendWithModEnterEnabled() && !(event.ctrlKey || event.metaKey)) return
    const composer = findComposer(event.target)
    if (!state.selected || !composer?.contains(event.target)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void submitCustom(composer)
  }

  function onMouseOver(event) {
    const target = event.target
    if (!target) return
    const provBtn = target.closest?.('[data-agy-supplier-provider]')
    if (provBtn) {
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      const id = provBtn.getAttribute('data-agy-supplier-provider')
      if (state.openSubmenu?.kind !== 'provider' || state.openSubmenu.id !== id) {
        state.openSubmenu = { kind: 'provider', id }
        refreshMenu(true)
        renderSubmenuPortal(provBtn)
      }
      return
    }
    const execBtn = target.closest?.('[data-agy-supplier-exec-trigger]')
    if (execBtn) {
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      if (state.openSubmenu?.kind !== 'executor') {
        state.openSubmenu = { kind: 'executor' }
        refreshMenu(true)
        renderSubmenuPortal(execBtn)
      }
      return
    }
    if (target.closest?.('[data-agy-supplier-portal]')) {
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      return
    }
    const panel = target.closest?.('[data-testid="model-selector-panel"]')
    if (panel && state.openSubmenu && !target.closest?.('[data-agy-supplier-menu]')) {
      if (!state.submenuCloseTimer) {
        state.submenuCloseTimer = setTimeout(() => {
          state.submenuCloseTimer = null
          closeSubmenuPortal()
          refreshMenu(true)
        }, 160)
        state.submenuCloseTimer.unref?.()
      }
    }
  }

  function onClick(event) {
    const woClear = event.target.closest?.('[data-agy-supplier-wo-clear]')
    if (woClear) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const cid = state.workerScope === 'current' ? currentRealConversationId() : ''
      bridgeSend({ type: 'clearFinishedWorkers', conversationId: cid })
      return
    }
    const woToggle = event.target.closest?.('[data-agy-supplier-wo-toggle]')
    if (woToggle) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      state.workerOverviewOpen = !state.workerOverviewOpen
      syncWorkerOverview()
      return
    }
    const wOpen = event.target.closest?.('[data-agy-supplier-worker-open]')
    if (wOpen) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      openWorkerDrawer(wOpen.getAttribute('data-agy-supplier-worker-open') || '')
      return
    }
    const wTab = event.target.closest?.('[data-agy-supplier-worker-tab]')
    if (wTab) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const sid = wTab.getAttribute('data-agy-supplier-worker-tab') || ''
      if (sid && sid !== state.workerActiveId) {
        state.workerDetail = null
        state.workerAutoScroll = true
        subscribeWorker(sid)
        renderWorkerDrawer(true)
        syncWorkerOverview()
      }
      return
    }
    const wpDismiss = event.target.closest?.('[data-agy-supplier-wp-dismiss]')
    if (wpDismiss) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      state.workerPillDismissedAt = Date.now()
      syncWorkerPill()
      return
    }
    const wdClose = event.target.closest?.('[data-agy-supplier-wd-close]')
    if (wdClose) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      closeWorkerDrawer()
      return
    }
    const wdScope = event.target.closest?.('[data-agy-supplier-wd-scope]')
    if (wdScope) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const next = wdScope.getAttribute('data-agy-supplier-wd-scope') === 'all' ? 'all' : 'current'
      state.workerScope = next
      const visible = scopedWorkerSessions()
      if (visible.length && !visible.some(s => s.sessionId === state.workerActiveId)) {
        state.workerDetail = null
        subscribeWorker(visible[0].sessionId)
      }
      syncWorkerOverview()
      syncWorkerPill()
      renderWorkerDrawer(true)
      return
    }
    const wdBottom = event.target.closest?.('[data-agy-supplier-wd-bottom]')
    if (wdBottom) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      state.workerAutoScroll = true
      const b = document.querySelector('[data-agy-supplier-worker-drawer] .agy-sup-wd-body')
      if (b) b.scrollTop = b.scrollHeight
      return
    }
    const wdCopy = event.target.closest?.('[data-agy-supplier-wd-copy]')
    if (wdCopy) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const txt = formatWorkerTranscriptText(state.workerDetail)
      if (txt) void copyTextWithFallback(txt).then(ok => flashButtonLabel(wdCopy, t("已复制"), t("复制失败"), t("复制"), ok))
      return
    }
    const wdPauseSum = event.target.closest?.('[data-agy-supplier-wd-pause-summary]')
    if (wdPauseSum) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const sid = wdPauseSum.getAttribute('data-agy-supplier-wd-pause-summary') || ''
      if (sid && !state.workerPausingIds?.has(sid)) {
        if (!state.workerPausingIds) state.workerPausingIds = new Set()
        state.workerPausingIds.add(sid)
        wdPauseSum.disabled = true
        wdPauseSum.textContent = t("总结中…")
        bridgeSend({ type: 'pauseAndSummarizeWorker', sessionId: sid })
      }
      return
    }
    const wdCancel = event.target.closest?.('[data-agy-supplier-wd-cancel]')
    if (wdCancel) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const sid = wdCancel.getAttribute('data-agy-supplier-wd-cancel') || ''
      if (sid) {
        wdCancel.disabled = true
        bridgeSend({ type: 'cancelWorker', sessionId: sid })
      }
      return
    }
    const wdMerge = event.target.closest?.('[data-agy-supplier-wd-merge]')
    if (wdMerge) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const sid = wdMerge.getAttribute('data-agy-supplier-wd-merge') || ''
      if (sid) {
        wdMerge.disabled = true
        bridgeSend({ type: 'mergeWorkerWorktree', sessionId: sid })
      }
      return
    }
    const wdAuto = event.target.closest?.('[data-agy-supplier-wd-autoopen]')
    if (wdAuto) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const next = !Boolean(state.mixConfig?.autoOpenWorkerDrawer)
      state.mixConfig = { ...state.mixConfig, autoOpenWorkerDrawer: next }
      bridgeSend({ type: 'setMixConfig', autoOpenWorkerDrawer: next })
      renderWorkerDrawer(true)
      return
    }
    const wdPreview = event.target.closest?.('[data-agy-supplier-wd-preview]')
    if (wdPreview) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const sid = wdPreview.getAttribute('data-agy-supplier-wd-preview') || ''
      if (sid) {
        wdPreview.disabled = true
        bridgeSend({ type: 'previewWorkerWorktree', sessionId: sid })
        setTimeout(() => { wdPreview.disabled = false }, 1200)
      }
      return
    }
    const wdSend = event.target.closest?.('[data-agy-supplier-wd-send]')
    if (wdSend) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const sid = wdSend.getAttribute('data-agy-supplier-wd-send') || ''
      const inp = document.querySelector('[data-agy-supplier-worker-drawer] .agy-sup-wd-input')
      submitWorkerFollowUp(sid, inp)
      return
    }
    const wdDiscard = event.target.closest?.('[data-agy-supplier-wd-discard]')
    if (wdDiscard) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const sid = wdDiscard.getAttribute('data-agy-supplier-wd-discard') || ''
      if (sid) {
        wdDiscard.disabled = true
        bridgeSend({ type: 'discardWorkerWorktree', sessionId: sid })
      }
      return
    }
    const targetEl = event.target?.nodeType === 3 ? event.target.parentElement : event.target
    const telBtn = targetEl?.closest?.('[data-agy-supplier-tel-btn]')
    if (telBtn) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      const kind = telBtn.getAttribute('data-agy-supplier-tel-btn')
      if (state.telemetryPopover === kind) {
        closeTelemetryPopover()
      } else {
        state.effortPopoverOpen = false
        renderEffortPortal(null)
        state.telemetryPopover = kind
        document.querySelectorAll('[data-agy-supplier-tel-btn]').forEach(b => {
          setAttrIfChanged(b, 'aria-expanded', b.getAttribute('data-agy-supplier-tel-btn') === kind ? 'true' : 'false')
        })
        renderTelemetryPortal(kind, telBtn)
      }
      return
    }
    if (state.telemetryPopover && !targetEl?.closest?.('[data-agy-supplier-telemetry-portal]')) {
      closeTelemetryPopover()
    }
    const triggerEffortBtn = event.target.closest?.('[data-agy-supplier-trigger-effort]')
    if (triggerEffortBtn) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      state.effortPopoverOpen = !state.effortPopoverOpen
      applyTrigger()
      renderEffortPortal(triggerEffortBtn)
      return
    }
    if (state.effortPopoverOpen && !event.target.closest?.('[data-agy-supplier-effort-portal]')) {
      state.effortPopoverOpen = false
      applyTrigger()
      renderEffortPortal(null)
    }
    const provBtn = event.target.closest?.('[data-agy-supplier-provider]')
    if (provBtn) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      const id = provBtn.getAttribute('data-agy-supplier-provider')
      state.openSubmenu = { kind: 'provider', id }
      refreshMenu(true)
      renderSubmenuPortal(provBtn)
      return
    }
    const execTrigger = event.target.closest?.('[data-agy-supplier-exec-trigger]')
    if (execTrigger) {
      event.preventDefault()
      event.stopPropagation?.()
      event.stopImmediatePropagation()
      if (state.submenuCloseTimer) { clearTimeout(state.submenuCloseTimer); state.submenuCloseTimer = null }
      state.openSubmenu = { kind: 'executor' }
      refreshMenu(true)
      renderSubmenuPortal(execTrigger)
      return
    }
    const execItem = event.target.closest?.('[data-agy-supplier-exec-item]')
    if (execItem) {
      event.preventDefault()
      event.stopImmediatePropagation()
      setOrchestratorExecutor(execItem.getAttribute('data-ref') || '')
      return
    }
    const closeStatus = event.target.closest?.('[data-agy-supplier-close-status]')
    if (closeStatus) {
      event.preventDefault()
      event.stopImmediatePropagation()
      clearLandingStatus()
      return
    }
    const composerSend = event.target.closest?.('[data-agy-supplier-send]')
    if (composerSend) {
      event.preventDefault()
      event.stopImmediatePropagation()
      void submitCustom(findComposer(composerSend))
      return
    }
    const composerStop = event.target.closest?.('[data-agy-supplier-composer-stop]')
    if (composerStop) {
      event.preventDefault()
      event.stopImmediatePropagation()
      stopRequest(composerStop.getAttribute('data-agy-supplier-composer-stop'), composerStop)
      return
    }
    const stop = event.target.closest?.('[data-agy-supplier-stop]')
    if (stop) {
      event.preventDefault()
      event.stopImmediatePropagation()
      stopRequest(stop.getAttribute('data-agy-supplier-stop'), stop)
      return
    }
    const copyUser = event.target.closest?.('[data-agy-supplier-copy-user]')
    if (copyUser) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = copyUser.getAttribute('data-agy-supplier-copy-user')
      const turn = readHistory().find(item => item.id === id)
      if (turn?.prompt) {
        void copyTextWithFallback(turn.prompt).then(ok => flashButtonLabel(copyUser, t("已复制"), t("复制失败"), t("复制"), ok))
      }
      return
    }
    const copyCode = event.target.closest?.('[data-agy-supplier-copy-code]')
    if (copyCode) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const wrap = copyCode.closest('.agy-supplier-codewrap')
      const codeText = wrap?.querySelector('pre code')?.textContent || ''
      if (codeText) {
        void copyTextWithFallback(codeText).then(ok => flashButtonLabel(copyCode, t("已复制"), t("复制失败"), t("复制代码"), ok))
      }
      return
    }
    if (handleSupplierLinkEvent(event)) return
    const copyTrace = event.target.closest?.('[data-agy-supplier-copy-trace]')
    if (copyTrace) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = copyTrace.getAttribute('data-agy-supplier-copy-trace')
      const live = state.liveTurns.get(id)?.turn
      const turn = live || readHistory().find(item => item.id === id)
      if (turn?.trace) {
        void copyTextWithFallback(turn.trace).then(ok => flashButtonLabel(copyTrace, t("已复制"), t("复制失败"), t("复制思考"), ok))
      }
      return
    }
    const copy = event.target.closest?.('[data-agy-supplier-copy]')
    if (copy) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = copy.getAttribute('data-agy-supplier-copy')
      const turn = readHistory().find(item => item.id === id)
      if (turn?.answer) {
        void copyTextWithFallback(turn.answer).then(ok => flashButtonLabel(copy, t("已复制"), t("复制失败"), t("复制"), ok))
      }
      return
    }
    const retry = event.target.closest?.('[data-agy-supplier-retry]')
    if (retry) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = retry.getAttribute('data-agy-supplier-retry')
      const turn = readHistory().find(item => item.id === id)
      if (turn && (turn.prompt || turn.images?.length)) {
        const model = modelByRef(turn.ref) || state.selected || { ref: turn.ref, label: turn.label }
        const effort = turn.effort ?? state.reasoning ?? ''
        void dispatchPrompt(turn.prompt || '', model, effort, { clearFromComposer: false, images: turn.images || [] })
      }
      return
    }
    const del = event.target.closest?.('[data-agy-supplier-delete]')
    if (del) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const id = del.getAttribute('data-agy-supplier-delete')
      const key = historyKey()
      const next = readHistory(key).filter(item => item.id !== id)
      writeHistory(next, key)
      document.querySelector(`[data-agy-supplier-turn="${safeEscape(id)}"]`)?.remove()
      syncTurns()
      return
    }
    const mixToggle = event.target.closest?.('[data-agy-supplier-mix-toggle]') || event.target.closest?.('[data-agy-supplier-mix-row]')
    if (mixToggle) {
      event.preventDefault()
      event.stopImmediatePropagation()
      toggleMixConfig(mixToggle.getAttribute('data-agy-supplier-mix-toggle') || mixToggle.getAttribute('data-agy-supplier-mix-row'))
      return
    }
    const chatToolsBtn = event.target.closest?.('[data-agy-supplier-chat-tools]')
    if (chatToolsBtn) {
      event.preventDefault()
      event.stopImmediatePropagation()
      setChatToolsMode(chatToolsBtn.getAttribute('data-agy-supplier-chat-tools'))
      return
    }
    const effort = event.target.closest?.('[data-agy-supplier-effort]')
    if (effort) {
      event.preventDefault()
      event.stopImmediatePropagation()
      const scope = effort.getAttribute('data-agy-supplier-effort-scope') || ''
      if (scope === 'executor') {
        setOrchestratorExecutorReasoning(effort.getAttribute('data-agy-supplier-effort') || '')
        const anchor = document.querySelector('[data-agy-supplier-exec-trigger]')
        if (state.openSubmenu?.kind === 'executor') renderSubmenuPortal(anchor)
        return
      }
      const fromTriggerPortal = Boolean(effort.closest?.('[data-agy-supplier-effort-portal]'))
      setReasoning(effort.getAttribute('data-agy-supplier-effort') || '')
      if (fromTriggerPortal) {
        state.effortPopoverOpen = false
        applyTrigger()
        renderEffortPortal(null)
      } else if (state.openSubmenu?.kind === 'provider') {
        const anchor = document.querySelector(`[data-agy-supplier-provider="${safeEscape(state.openSubmenu.id)}"]`)
        renderSubmenuPortal(anchor)
      }
      return
    }
    const custom = event.target.closest?.('[data-agy-supplier-item]')
    if (custom) {
      event.preventDefault()
      event.stopImmediatePropagation()
      selectFromMenu(custom.getAttribute('data-ref'))
      closeSubmenuPortal()
      return
    }
    if (state.openSubmenu && !event.target.closest?.('[data-agy-supplier-portal], [data-agy-supplier-menu]')) {
      closeSubmenuPortal()
    }
    if (isNativeModelPanelSelection(event.target)) {
      clearSupplierSelection()
      return
    }
    if (!state.selected) return
    const button = event.target.closest?.('button')
    const composer = findComposer(button || event.target)
    if (!button || !composer?.contains(button)) return
    const testId = button.getAttribute('data-testid') || ''
    if (button.hasAttribute('data-agy-supplier-composer-stop') || /cancel|stop|voice|record|attach/i.test(testId)) return
    const isExplicitSend = testId === 'send-button' || button.getAttribute('type') === 'submit'
    const label = `${button.getAttribute('aria-label') || ''} ${button.getAttribute('data-agy-original-aria-label') || ''} ${button.title || ''} ${testId}`
    if (isExplicitSend || (/send|submit|发送|傳送|gửi|送信|전송/i.test(label) && !/record|voice|mic|dictate|attach|upload|stop|cancel|feedback|queue|schedule|retry|停止|取消|中止|중지|dừng/i.test(label))) {
      event.preventDefault()
      event.stopImmediatePropagation()
      void submitCustom(composer)
    }
  }

  function onInput(event) {
    if (!state.selected) return
    if (findComposer(event.target)?.contains?.(event.target)) syncComposerGenerating()
  }

  function onPopState() {
    syncConversationChange()
  }

  function tick() {
    css()
    ensureBindings()
    if (syncConversationChange()) return
    syncWorkspaceToSidecar()
    requestHistoryFromSidecar()
    applyTrigger()
    refreshMenu(false)
    syncNativeModelMarks()
    syncTurns()
    syncComposerGenerating()
    syncWorkerOverview()
    syncWorkerPill()
  }

  let lastLinkOpen = { url: '', at: 0 }
  function handleSupplierLinkEvent(event, { fromMouseUp = false } = {}) {
    const rawTarget = event.target
    const targetEl = rawTarget?.nodeType === 3 ? rawTarget.parentElement : rawTarget
    if (!targetEl?.closest) return false
    const localLink = targetEl.closest('[data-agy-supplier-file-link], .agy-supplier-body a[href^="file://"], .agy-supplier-body a[href^="FILE://"]')
    const extLink = !localLink ? targetEl.closest('.agy-supplier-body a[data-agy-supplier-ext-link]') : null
    if (!localLink && !extLink) return false
    let url = ''
    let label = ''
    if (localLink) {
      const attr = localLink.getAttribute('data-agy-supplier-file-link')
      url = (attr && attr !== 'true') ? attr : (localLink.getAttribute('href') || '')
      label = String(localLink.textContent || url).trim()
    } else if (extLink && ensureBindings()) {
      const href = extLink.getAttribute('href') || ''
      if (/^https?:\/\//i.test(href)) {
        url = href
        label = String(extLink.textContent || url).trim()
      }
    }
    if (!url) return false
    event.preventDefault()
    event.stopPropagation?.()
    event.stopImmediatePropagation()
    const now = Date.now()
    if (fromMouseUp) {
      try {
        const sel = globalThis.getSelection?.()
        if (sel && sel.isCollapsed === false && String(sel).trim()) return true
      } catch {}
    } else if (lastLinkOpen.url === url && now - lastLinkOpen.at < 400) {
      return true
    }
    lastLinkOpen = { url, at: now }
    if (!ensureBindings()) {
      showLandingStatus(t("供应商标记桥未连接，请重启 Antigravity 让插件 sidecar 完成注入。"), true, { timeoutMs: 4000 })
      return true
    }
    try {
      globalThis.__agySupplierBridge(JSON.stringify({ type: 'openLocalLink', url }))
      showLandingStatus(t("正在打开：{0}", label.slice(0, 48)), false, { timeoutMs: 2500 })
    } catch {}
    return true
  }

  function onMouseUp(event) {
    if (event.button !== 0) return
    handleSupplierLinkEvent(event, { fromMouseUp: true })
  }

  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('input', onInput, true)
  document.addEventListener?.('mouseover', onMouseOver, true)
  window.addEventListener?.('mouseup', onMouseUp, true)
  window.addEventListener('click', onClick, true)
  window.addEventListener?.('popstate', onPopState)
  let menuScheduled = false
  let turnsScheduled = false
  let composerScheduled = false
  const scheduleTurnsSync = () => {
    if (turnsScheduled) return
    turnsScheduled = true
    setTimeout(() => { turnsScheduled = false; syncTurns() }, 40)
  }
  const scheduleComposerSync = () => {
    if (composerScheduled) return
    composerScheduled = true
    setTimeout(() => { composerScheduled = false; syncComposerGenerating() }, 30)
  }
  const flushObserverWork = () => {
    state.observerTimer = null
    if (activePendingForConversation() || state.selected) scheduleComposerSync()
    const view = document.querySelector('[data-testid="conversation-view"]')
    if (view) {
      const current = conversationId()
      const histIds = readHistoryIds(historyKeyFor(current))
      if (histIds.length) {
        const thread = findThread()
        const domNativeCount = thread
          ? [...thread.children].filter(el => !el.hasAttribute('data-agy-supplier-turn') && Boolean(el.querySelector?.('[data-testid="user-input-step"]'))).length
          : 0
        const nativeCountChanged = thread && state.lastDomNativeCount.get(current) !== domNativeCount
        const needsSync = !thread || nativeCountChanged || histIds.some(id => {
          const el = document.querySelector(`[data-agy-supplier-turn="${safeEscape(id)}"][data-agy-supplier-conversation="${safeEscape(current)}"]`)
          return !el || el.parentElement !== thread
        })
        if (needsSync) scheduleTurnsSync()
      }
    }
    const trigger = findTrigger()
    if (trigger && state.selected && !trigger.hasAttribute('data-agy-supplier-active')) applyTrigger()
    const panel = document.querySelector('[data-testid="model-selector-panel"]')
    if (panel && !panel.querySelector('[data-agy-supplier-menu]') && !menuScheduled) {
      menuScheduled = true
      setTimeout(() => { menuScheduled = false; refreshMenu(true); syncNativeModelMarks() }, 30)
    }
  }
  state.observers.push(new MutationObserver(() => {
    syncConversationChange()
    if (state.observerTimer) return
    state.observerTimer = setTimeout(flushObserverWork, 25)
    state.observerTimer.unref?.()
  }))
  state.observers[0].observe(document.documentElement, { childList: true, subtree: true })
  state.timer = setInterval(tick, 1200)
  state.timer.unref?.()
  globalThis.__agySupplier = hostApi
  globalThis.__agySupplierHost = {
    delta: (id, text, convId) => hostApi.delta(id, text, convId),
    reasoning: (id, text, convId) => hostApi.reasoning(id, text, convId),
    toolEvent: (id, ev, convId) => hostApi.toolEvent(id, ev, convId),
    heartbeat: (id, convId, statusText) => hostApi.heartbeat(id, convId, statusText),
    metrics: (id, convId, metrics) => hostApi.metrics(id, convId, metrics),
    stopped: (id, convId, metrics) => hostApi.stopped(id, convId, metrics),
    complete: (id, text, convId, trace, metrics) => hostApi.complete(id, text, convId, trace, metrics),
    error: (id, message, convId, metrics) => hostApi.error(id, message, convId, metrics),
    hydrateHistory: (convId, turns, selectedRef) => hostApi.hydrateHistory(convId, turns, selectedRef),
    workerSessions: list => hostApi.workerSessions(list),
    runningDirect: list => hostApi.runningDirect(list),
    workerDetail: (detail, sessionId) => hostApi.workerDetail(detail, sessionId),
    workerPatchPreview: (sessionId, preview) => hostApi.workerPatchPreview(sessionId, preview),
    openWorkerDrawer: sessionId => hostApi.openWorkerDrawer(sessionId),
    bridgeResult: (requestId, result) => hostApi.bridgeResult(requestId, result),
    notify: (message, isError) => hostApi.notify(message, isError),
  }
  state.lastConversationId = conversationId()
  state.mixConfig = loadMixConfigLocal()
  state.selected = loadSelection()
  state.reasoning = loadReasoning(state.selected?.ref)
  reconcileStalePending(state.lastConversationId)
  tick()
  return { ok: true, version: VERSION, models: allModels().length }
})
