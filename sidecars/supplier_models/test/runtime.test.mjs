import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import util from 'node:util'
import vm from 'node:vm'

import { renderSupplierRuntime } from '../i18n.mjs'

class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase()
    this.ownerDocument = doc
    this.parentElement = null
    this.children = []
    this.attrs = new Map()
    this.style = {}
    this._textContent = ''
    this._innerHTML = ''
    this.scrollTop = 0
    this.scrollHeight = 100
    this.clientHeight = 100
    this.disabled = false
    this.type = ''
    this.open = false
    this.value = ''
  }
  get id() { return this.attrs.get('id') || '' }
  set id(v) { this.attrs.set('id', String(v)) }
  get className() { return this.attrs.get('class') || '' }
  set className(v) { this.attrs.set('class', String(v)) }
  get title() { return this.attrs.get('title') || '' }
  set title(v) { this.attrs.set('title', String(v)) }
  get textContent() {
    if (this.children.length) return this.children.map(c => c.textContent).join('')
    return this._textContent
  }
  set textContent(v) {
    this.children = []
    this._innerHTML = ''
    const str = String(v ?? '')
    this._textContent = str
    if (str) this.appendChild(new FakeTextNode(str))
  }
  get innerText() { return this.textContent }
  set innerText(v) { this.textContent = v }
  get innerHTML() { return this._innerHTML }
  set innerHTML(v) { this._innerHTML = String(v ?? ''); this.children = []; this._textContent = '' }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'open') this.open = true }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
  hasAttribute(k) { return this.attrs.has(k) }
  removeAttribute(k) { this.attrs.delete(k); if (k === 'open') this.open = false }
  appendChild(child) {
    if (child.parentElement) child.remove()
    child.parentElement = this
    this.children.push(child)
    return child
  }
  append(...nodes) { for (const n of nodes) if (n) this.appendChild(n) }
  insertBefore(child, ref) {
    if (child.parentElement) child.remove()
    child.parentElement = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx === -1) this.children.push(child)
    else this.children.splice(idx, 0, child)
    return child
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      if (nodes[i]) this.insertBefore(nodes[i], this.children[0] || null)
    }
  }
  remove() {
    if (!this.parentElement) return
    const i = this.parentElement.children.indexOf(this)
    if (i >= 0) this.parentElement.children.splice(i, 1)
    this.parentElement = null
  }
  replaceWith(node) {
    if (!this.parentElement) return
    const p = this.parentElement
    const i = p.children.indexOf(this)
    if (node.parentElement) node.remove()
    node.parentElement = p
    p.children[i] = node
    this.parentElement = null
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentElement = null
    this.children = []
    this.append(...nodes)
  }
  contains(node) {
    for (let n = node; n; n = n.parentElement) if (n === this) return true
    return false
  }
  matches(sel) {
    return sel.split(',').some(s => matchSimple(this, s.trim()))
  }
  closest(sel) {
    for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n
    return null
  }
  querySelectorAll(sel) {
    const out = []
    const walk = node => {
      for (const c of node.children) {
        if (matchSelector(c, sel, this)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null }
  click() {}
  focus() {}
  select() {}
  dispatchEvent() { return true }
  [util.inspect.custom]() { return `<${this.tagName.toLowerCase()}>` }
}

class FakeTextNode {
  constructor(text) { this._text = String(text ?? ''); this.parentElement = null; this.children = [] }
  get textContent() { return this._text }
  matches() { return false }
  closest() { return null }
  [util.inspect.custom]() { return `#text(${JSON.stringify(this._text.slice(0, 30))})` }
  remove() {
    if (!this.parentElement) return
    const i = this.parentElement.children.indexOf(this)
    if (i >= 0) this.parentElement.children.splice(i, 1)
    this.parentElement = null
  }
}

function matchSingle(el, part) {
  if (!part || part === '*') return true
  if (!(el instanceof FakeElement)) return false
  let rest = part
  const notMatch = rest.match(/:not\(([^)]+)\)/)
  if (notMatch) {
    if (matchSingle(el, notMatch[1])) return false
    rest = rest.replace(notMatch[0], '')
  }
  const tagM = rest.match(/^([a-zA-Z0-9_-]+)/)
  if (tagM) {
    if (el.tagName !== tagM[1].toUpperCase()) return false
    rest = rest.slice(tagM[0].length)
  }
  const idM = rest.match(/#([a-zA-Z0-9_-]+)/)
  if (idM) {
    if (el.id !== idM[1]) return false
    rest = rest.replace(idM[0], '')
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)")?\]/g
  let m
  while ((m = attrRe.exec(rest)) !== null) {
    const [, k, op, v] = m
    if (v === undefined) { if (!el.hasAttribute(k)) return false }
    else if (op === '*=') { if (!(el.getAttribute(k) || '').includes(v)) return false }
    else { if (el.getAttribute(k) !== v) return false }
  }
  rest = rest.replace(attrRe, '')
  const clsRe = /\.([a-zA-Z0-9_-]+)/g
  while ((m = clsRe.exec(rest)) !== null) {
    const classes = el.className.split(/\s+/).filter(Boolean)
    if (!classes.includes(m[1])) return false
  }
  return true
}

function matchSimple(el, sel) {
  const parts = sel.split(/\s+/).filter(Boolean)
  if (parts.length === 1) return matchSingle(el, parts[0])
  if (!matchSingle(el, parts[parts.length - 1])) return false
  let cur = el.parentElement
  for (let i = parts.length - 2; i >= 0; i--) {
    let found = false
    while (cur) {
      if (matchSingle(cur, parts[i])) { found = true; cur = cur.parentElement; break }
      cur = cur.parentElement
    }
    if (!found) return false
  }
  return true
}

function matchSelector(el, sel, scope) {
  return sel.split(',').some(s => {
    s = s.trim()
    if (s.startsWith(':scope > ')) {
      return el.parentElement === scope && matchSimple(el, s.slice(9).trim())
    }
    return matchSimple(el, s)
  })
}

function createHarness({ seedLocalStorage = {}, initialPath = '/c/convA', preferredLocale, browserLocale } = {}) {
  const store = new Map(Object.entries(seedLocalStorage))
  let setItemCount = 0
  const localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => { setItemCount++; store.set(k, String(v)) },
    removeItem: k => store.delete(k),
    getSetItemCount: () => setItemCount,
    resetSetItemCount: () => { setItemCount = 0 },
  }
  const listeners = { doc: [], win: [] }
  const doc = {
    head: null, body: null, documentElement: null,
    createElement(tag) { return new FakeElement(tag, doc) },
    createTextNode(t) { return new FakeTextNode(t) },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`) },
    querySelector(sel) { return doc.documentElement.querySelector(sel) },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel) },
    addEventListener(type, fn, cap) { listeners.doc.push({ type, fn, cap }) },
    removeEventListener(type, fn, cap) {
      const i = listeners.doc.findIndex(x => x.type === type && x.fn === fn && x.cap === cap)
      if (i >= 0) listeners.doc.splice(i, 1)
    },
    dispatchEvent() {},
    execCommand() { return true },
  }
  doc.documentElement = new FakeElement('html', doc)
  doc.head = doc.documentElement.appendChild(new FakeElement('head', doc))
  doc.body = doc.documentElement.appendChild(new FakeElement('body', doc))

  const view = doc.body.appendChild(new FakeElement('div', doc))
  view.setAttribute('data-testid', 'conversation-view')
  const thread = view.appendChild(new FakeElement('div', doc))
  thread.className = 'relative flex flex-col gap-y-3'

  const composer = doc.body.appendChild(new FakeElement('div', doc))
  composer.setAttribute('data-testid', 'agent-input-box')
  const editor = composer.appendChild(new FakeElement('div', doc))
  editor.setAttribute('contenteditable', 'true')
  editor.setAttribute('data-lexical-editor', 'true')
  const trigger = composer.appendChild(new FakeElement('button', doc))
  trigger.setAttribute('data-testid', 'model-selector-trigger')
  trigger.setAttribute('aria-label', 'Select model, current: Gemini 4 Neon')
  trigger.setAttribute('title', 'Gemini 4 Neon')
  const nativeSpan = trigger.appendChild(new FakeElement('span', doc))
  nativeSpan.textContent = 'Gemini 4 Neon'

  const panel = doc.body.appendChild(new FakeElement('div', doc))
  panel.setAttribute('data-testid', 'model-selector-panel')

  const allBridgeCalls = []
  const bridgeCalls = []
  const bgBridgeTypes = new Set(['loadHistory', 'saveHistory', 'saveUiState', 'setWorkspace'])
  const timers = []
  const location = { pathname: initialPath }
  let fakeSteps = []
  const sandbox = {
    window: null,
    document: doc,
    location,
    URLSearchParams,
    localStorage,
    CSS: { escape: s => String(s) },
    MutationObserver: class { constructor(cb) { this.cb = cb } observe() {} disconnect() {} },
    KeyboardEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o) } },
    InputEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o) } },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    navigator: { language: browserLocale, clipboard: { writeText: () => Promise.resolve() } },
    crypto: { randomUUID: () => 'uuid-test-1' },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t },
    clearTimeout,
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.push(t); return t },
    clearInterval,
    __agySupplierBridge: payload => {
      const parsed = JSON.parse(payload)
      allBridgeCalls.push(parsed)
      if (!bgBridgeTypes.has(parsed?.type)) bridgeCalls.push(parsed)
    },
    console,
  }
  // Attach fake React fiber so nativeDialogMessages reads structured trajectory steps
  composer.__reactFiber$test = {
    tag: 10,
    memoizedProps: {
      value: {
        startCascade: async () => {},
        sendUserCascadeMessage: async () => {},
        getCascadeTrajectory: async () => ({ trajectory: { steps: fakeSteps } }),
        navigate: async () => {},
        buildRouteTree: () => {},
      },
    },
    return: null,
  }
  sandbox.window = {
    addEventListener(type, fn, cap) { listeners.win.push({ type, fn, cap }) },
    removeEventListener(type, fn, cap) {
      const i = listeners.win.findIndex(x => x.type === type && x.fn === fn && x.cap === cap)
      if (i >= 0) listeners.win.splice(i, 1)
    },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(renderSupplierRuntime(preferredLocale), sandbox)
  sandbox.__agySupplier.setCatalog([{
    id: 'p1', name: 'workbuddy', protocol: 'openai',
    models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }],
  }])

  const clickEl = el => listeners.win.find(l => l.type === 'click').fn({
    target: el, preventDefault() {}, stopImmediatePropagation() {},
  })
  const sendText = async txt => {
    editor.textContent = txt
    listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, isComposing: false, target: editor,
      preventDefault() {}, stopImmediatePropagation() {},
    })
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  return {
    sandbox, doc, trigger, panel, composer, editor, thread, view, location, localStorage, listeners, bridgeCalls, allBridgeCalls,
    setFakeSteps: steps => { fakeSteps = steps },
    clickEl,
    sendText,
    cleanup() { sandbox.__agySupplier?.dispose?.(); for (const t of timers) { clearInterval(t); clearTimeout(t) } },
  }
}

function pickFirstSupplierModel(env) {
  const prov = env.panel.querySelector('[data-agy-supplier-provider]')
  assert.ok(prov, 'provider row should exist in main menu')
  env.clickEl(prov)
  const item = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-item]')
  assert.ok(item, 'model item should render inside secondary submenu portal')
  env.clickEl(item)
}

describe('runtime.js DOM, routing, streaming, context, and UX fixes', () => {
  it('uses the saved locale or browser language in the same picker without changing selection', () => {
    for (const [options, title] of [
      [{ preferredLocale: 'zh-CN', browserLocale: 'vi-VN' }, '外接模型：workbuddy / glm-5.3 · 思考深度：默认'],
      [{ browserLocale: 'en-US' }, 'Supplier model: workbuddy / glm-5.3 · Thinking: Default'],
      [{ browserLocale: 'vi-VN' }, 'Mô hình nhà cung cấp: workbuddy / glm-5.3 · Mức suy luận: Mặc định'],
    ]) {
      const env = createHarness(options)
      try {
        pickFirstSupplierModel(env)
        assert.equal(env.trigger.title, title)
      } finally { env.cleanup() }
    }
  })

  it('keeps dropdown copy compact with hover tooltips on tool buttons and effort row', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      const toolBtns = env.panel.querySelectorAll('[data-agy-supplier-chat-tools]')
      assert.deepEqual(toolBtns.map(b => b.textContent), ['仅聊天', '联网只读', '联网读写'])
      assert.ok(toolBtns.every(b => typeof b.title === 'string' && b.title.length > 0))
      assert.equal(env.panel.querySelector('[data-agy-supplier-item]'), null)
      env.clickEl(env.panel.querySelector('[data-agy-supplier-provider]'))
      const effortRow = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort-row]')
      assert.ok(effortRow)
      assert.match(effortRow.title, /不支持调节/)
      assert.equal(env.panel.querySelector('[data-agy-supplier-effort-note]'), null)
    } finally { env.cleanup() }
  })

  it('preserves native trigger and restores original attributes on dispose() and native model switch', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    assert.equal(env.trigger.getAttribute('data-agy-supplier-active'), 'true')
    assert.match(env.trigger.title, /外接模型/)

    // Switch back to native model via effort option
    const nativeOpt = env.panel.appendChild(env.doc.createElement('button'))
    nativeOpt.setAttribute('data-testid', 'model-selector-effort-option')
    env.clickEl(nativeOpt)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sandbox.__agySupplier.state().selected, null)
    assert.equal(env.trigger.title, 'Gemini 4 Neon')
    assert.equal(env.trigger.getAttribute('aria-label'), 'Select model, current: Gemini 4 Neon')

    // Re-select and dispose
    pickFirstSupplierModel(env)
    env.sandbox.__agySupplier.dispose()
    const trig = env.doc.querySelector('[data-testid="model-selector-trigger"]')
    assert.ok(trig)
    assert.equal(trig.getAttribute('data-agy-supplier-active'), null)
    assert.equal(trig.title, 'Gemini 4 Neon')
    assert.equal(env.doc.getElementById('agy-supplier-style'), null)
    env.cleanup()
  })

  it('ignores unrelated [role="menuitemradio"] when panel is closed, but clears selection on nested submenu portal when panel is open', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    assert.ok(env.sandbox.__agySupplier.state().selected)

    // Close panel -> unrelated menuitemradio must NOT clear supplier selection
    env.panel.remove()
    const outsideRadio = env.doc.body.appendChild(env.doc.createElement('div'))
    outsideRadio.setAttribute('role', 'menuitemradio')
    env.clickEl(outsideRadio)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    // Re-open panel -> nested Radix submenu portal [role="menuitemradio"] outside panel MUST clear selection
    env.doc.body.appendChild(env.panel)
    const portalRadio = env.doc.body.appendChild(env.doc.createElement('div'))
    portalRadio.setAttribute('role', 'menuitemradio')
    env.clickEl(portalRadio)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.sandbox.__agySupplier.state().selected, null)
    env.cleanup()
  })

  it('supports single-open reasoning pre-selection before selecting supplier model', () => {
    const env = createHarness()
    env.clickEl(env.panel.querySelector('[data-agy-supplier-provider]'))
    const highBtn = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort="high"]')
    assert.ok(highBtn)
    env.clickEl(highBtn)
    assert.equal(env.sandbox.__agySupplier.state().pendingReasoning, 'high')
    env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-item]'))
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    assert.equal(env.sandbox.__agySupplier.state().reasoning, 'high')
    assert.equal(env.localStorage.getItem('agySupplierReasoning:p1::glm-5.3'), 'high')
    env.cleanup()
  })

  it('isolates selection across SPA route changes and cleans stale zombie pending turns on load', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([{ id: 'z1', prompt: 'old', answer: '', pending: true }]),
      },
    })
    const histA = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))
    assert.equal(histA[0].pending, false)
    assert.match(histA[0].error, /连接已中断/)

    pickFirstSupplierModel(env)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    env.location.pathname = '/c/convB'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    assert.equal(env.sandbox.__agySupplier.state().selected, null)

    env.location.pathname = '/c/convA'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    env.cleanup()
  })

  it('routes delta/complete to originating conversationId even after switching routes mid-stream', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('hello convA')
    const reqId = env.bridgeCalls[0].requestId

    // Switch to convB while streaming
    env.location.pathname = '/c/convB'
    env.listeners.win.find(l => l.type === 'popstate').fn()

    assert.equal(env.sandbox.__agySupplierHost.delta(reqId, 'Answer in A', 'convA'), true)
    assert.equal(env.sandbox.__agySupplierHost.complete(reqId, 'Answer in A', 'convA', 'Think in A'), true)

    const histA = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))
    assert.equal(histA[0].pending, false)
    assert.equal(histA[0].answer, 'Answer in A')
    assert.equal(histA[0].trace, 'Think in A')
    env.cleanup()
  })

  it('throttles localStorage writes during streaming, shows 正在思考…, and preserves <details open> on complete', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('stream perf')
    const reqId = env.bridgeCalls[0].requestId

    env.localStorage.resetSetItemCount()
    for (let i = 0; i < 20; i++) env.sandbox.__agySupplierHost.reasoning(reqId, 'r')
    const bodyWhileThinking = env.doc.querySelector('.agy-supplier-body')
    assert.match(bodyWhileThinking.textContent, /正在思考…/)

    const detailsBefore = env.doc.querySelector('.agy-supplier-thinking')
    detailsBefore.setAttribute('open', '')
    for (let i = 0; i < 40; i++) env.sandbox.__agySupplierHost.delta(reqId, 'x')
    // Throttled: far fewer than 60 synchronous writes
    assert.ok(env.localStorage.getSetItemCount() <= 4, `Expected throttled writes <= 4, got ${env.localStorage.getSetItemCount()}`)

    env.sandbox.__agySupplierHost.complete(reqId, 'x'.repeat(40), 'convA', 'r'.repeat(20))
    const detailsAfter = env.doc.querySelector('.agy-supplier-thinking')
    assert.equal(detailsAfter.open, true)
    env.cleanup()
  })

  it('renders CRLF code fences, inline code/URL with *, H5, HR, tables, and code copy buttons', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('md test')
    const reqId = env.bridgeCalls[0].requestId
    const md = [
      'Code: `a * b * c`',
      'Link: [doc](https://ex.com/a*b*c)',
      '##### Heading5',
      '---',
      '| K | V |',
      '|---|---|',
      '| 1 | ~~old~~ |',
      '```js',
      'const x = 1',
      '```',
    ].join('\r\n')
    env.sandbox.__agySupplierHost.complete(reqId, md, 'convA')
    const html = env.doc.querySelector('.agy-supplier-body').innerHTML
    assert.ok(html.includes('<code>a * b * c</code>'))
    assert.ok(html.includes('href="https://ex.com/a*b*c"'))
    assert.ok(html.includes('<h5>Heading5</h5>'))
    assert.ok(html.includes('<hr>'))
    assert.ok(html.includes('<table>'))
    assert.ok(html.includes('<del>old</del>'))
    assert.ok(html.includes('data-agy-supplier-copy-code'))
    assert.ok(html.includes('<pre data-lang="js"><code>const x = 1</code></pre>'))
    env.cleanup()
  })

  it('interleaves native and supplier context chronologically and enforces alternating user-first roles', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([
          { id: 't1', prompt: 'sup Q1', answer: 'sup A1', nativeCountAtSend: 2, pending: false },
          { id: 't2', prompt: 'stopped Q', answer: '', stopped: true, nativeCountAtSend: 2, pending: false },
        ]),
      },
    })
    env.setFakeSteps([
      { step: { case: 'userInput', value: { userResponse: 'nat Q1' } } },
      { step: { case: 'plannerResponse', value: { response: 'nat A1' } } },
      { step: { case: 'userInput', value: { userResponse: 'nat Q2' } } },
      { step: { case: 'plannerResponse', value: { response: 'nat A2' } } },
    ])
    pickFirstSupplierModel(env)
    await env.sendText('final Q')
    const sent = env.bridgeCalls[0].messages
    assert.deepEqual(sent.map(m => [m.role, m.content]), [
      ['user', 'nat Q1'],
      ['assistant', 'nat A1'],
      ['user', 'sup Q1'],
      ['assistant', 'sup A1'],
      ['user', 'nat Q2'],
      ['assistant', 'nat A2'],
      ['user', 'final Q'],
    ])
    env.cleanup()
  })

  it('supports retry, delete, and stop fallback when sidecar does not respond', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('first try')
    const req1 = env.bridgeCalls[0].requestId
    env.sandbox.__agySupplierHost.complete(req1, 'done1', 'convA')

    // Retry
    const retryBtn = env.doc.querySelector('[data-agy-supplier-retry]')
    assert.ok(retryBtn)
    env.clickEl(retryBtn)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.bridgeCalls.length, 2)
    assert.equal(env.bridgeCalls[1].messages.at(-1).content, 'first try')

    // Delete first turn
    const delBtn = env.doc.querySelector(`[data-agy-supplier-delete="${req1}"]`)
    env.clickEl(delBtn)
    const histAfterDel = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))
    assert.equal(histAfterDel.some(t => t.id === req1), false)

    // Stop button disables and switches label + attachment warning + status close button
    const att = env.composer.appendChild(env.doc.createElement('img'))
    att.setAttribute('src', 'x.png')
    await env.sendText('with attachment')
    const statusBox = env.doc.querySelector('[data-agy-supplier-status]')
    assert.ok(statusBox)
    assert.match(statusBox.textContent, /不支持转发图片或文件附件/)
    env.clickEl(statusBox.querySelector('[data-agy-supplier-close-status]'))
    assert.equal(env.doc.querySelector('[data-agy-supplier-status]'), null)

    const stopBtn = env.doc.querySelector('[data-agy-supplier-stop]')
    assert.ok(stopBtn)
    env.clickEl(stopBtn)
    assert.equal(stopBtn.disabled, true)
    assert.equal(stopBtn.textContent, '正在停止…')
    env.cleanup()
  })

  it('renders and toggles the 2 hybrid mix switches inside model selector, syncing bridge & trigger badge', () => {
    const env = createHarness()
    const blindToggle = env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]')
    const blindRow = env.panel.querySelector('[data-agy-supplier-mix-row="blindReviewMix"]')
    const swarmToggle = env.panel.querySelector('[data-agy-supplier-mix-toggle="swarmMix"]')
    assert.ok(blindToggle)
    assert.ok(blindRow)
    assert.ok(swarmToggle)
    assert.equal(blindToggle.querySelector('.agy-sup-mix-title'), null)
    assert.equal(blindToggle.getAttribute('aria-checked'), 'false')
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)

    env.clickEl(env.panel.querySelector('[data-agy-supplier-provider]'))
    const item = env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-item]')
    assert.ok(item)
    assert.equal(item.querySelector('.kind'), null)
    assert.equal(item.children[0].className, 'model')
    assert.equal(item.children.at(-1).className, 'tick')

    env.clickEl(blindToggle)
    assert.equal(env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]').getAttribute('aria-checked'), 'true')
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), 'true')
    assert.deepEqual(env.bridgeCalls.at(-1), { type: 'setMixConfig', blindReviewMix: true, swarmMix: false, chatToolsMode: 'web_readonly' })
    assert.deepEqual(JSON.parse(env.localStorage.getItem('agySupplierMixConfig')), { blindReviewMix: true, swarmMix: false, chatToolsMode: 'web_readonly' })

    env.clickEl(env.panel.querySelector('[data-agy-supplier-mix-row="blindReviewMix"]'))
    assert.equal(env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]').getAttribute('aria-checked'), 'false')
    env.clickEl(env.panel.querySelector('[data-agy-supplier-mix-row="blindReviewMix"]'))
    assert.equal(env.panel.querySelector('[data-agy-supplier-mix-toggle="blindReviewMix"]').getAttribute('aria-checked'), 'true')

    const fullBtn = env.panel.querySelector('[data-agy-supplier-chat-tools="full"]')
    assert.ok(fullBtn)
    env.clickEl(fullBtn)
    assert.equal(env.sandbox.__agySupplier.state().mixConfig.chatToolsMode, 'full')
    assert.equal(env.bridgeCalls.at(-1).chatToolsMode, 'full')

    env.clickEl(env.panel.querySelector('[data-agy-supplier-mix-toggle="swarmMix"]'))
    assert.equal(env.sandbox.__agySupplier.state().mixConfig.swarmMix, true)

    env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: false, swarmMix: false })
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)

    env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: true, swarmMix: false })
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), 'true')
    env.sandbox.__agySupplier.dispose()
    assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)
    env.cleanup()
  })

  it('renders live toolEvent progress and collapsible tool trace in chat turns', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)
    await env.sendText('search online')
    const reqId = env.bridgeCalls[0].requestId

    assert.equal(env.sandbox.__agySupplierHost.toolEvent(reqId, { id: 't1', name: 'web_search', args: { query: 'Node 24' }, status: 'running' }, 'convA'), true)
    assert.match(env.doc.querySelector('.agy-supplier-body').textContent, /正在执行 web_search/)
    assert.match(env.doc.querySelector('.agy-supplier-tools summary').textContent, /正在调用 web_search/)

    env.sandbox.__agySupplierHost.toolEvent(reqId, { id: 't1', name: 'web_search', args: { query: 'Node 24' }, status: 'ok', summary: '6 条结果' }, 'convA')
    env.sandbox.__agySupplierHost.complete(reqId, 'Found Node 24 info', 'convA')
    const toolsSummary = env.doc.querySelector('.agy-supplier-tools summary')
    assert.match(toolsSummary.textContent, /工具调用 · 1 次/)
    assert.match(env.doc.querySelector('.agy-supplier-tools-list').textContent, /6 条结果/)
    env.cleanup()
  })

  it('keeps supplier turns visible in autoscroll-viewport across async mount, empty placeholder, and conversation switching', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([
          { id: 'tA', prompt: 'Q in A', answer: 'Visible answer A', pending: false },
        ]),
      },
    })
    // Simulate real Antigravity DOM: empty-state inside autoscroll-viewport, no .gap-y-3 yet
    env.view.replaceChildren()
    const viewport = env.view.appendChild(env.doc.createElement('div'))
    viewport.setAttribute('data-testid', 'autoscroll-viewport')
    const col = viewport.appendChild(env.doc.createElement('div'))
    col.className = 'mx-auto w-full'
    const emptyState = col.appendChild(env.doc.createElement('div'))
    emptyState.className = 'h-full flex items-center justify-center'
    emptyState.textContent = 'Empty welcome'

    // Switch away to convB (no history), then back to convA
    env.location.pathname = '/c/convB'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    assert.equal(env.doc.querySelectorAll('[data-agy-supplier-turn]').length, 0)

    env.location.pathname = '/c/convA'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    const supThread = env.doc.querySelector('[data-agy-supplier-thread]')
    assert.ok(supThread)
    assert.equal(supThread.parentElement, col)
    assert.equal(emptyState.getAttribute('data-agy-supplier-hide-empty'), 'true')
    assert.ok(supThread.querySelector('[data-agy-supplier-turn="tA"]'))
    assert.equal(viewport.scrollTop, viewport.scrollHeight)

    // Now simulate React asynchronously mounting native .gap-y-3 thread later:
    // syncTurns must reparent tA into real native .gap-y-3 and restore emptyState attribute
    const nativeThread = col.appendChild(env.doc.createElement('div'))
    nativeThread.className = 'relative flex flex-col gap-y-3'
    env.sandbox.__agySupplier.setCatalog([{ id: 'p1', name: 'workbuddy', protocol: 'openai', models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }] }])
    const movedTurn = nativeThread.querySelector('[data-agy-supplier-turn="tA"]')
    assert.ok(movedTurn, 'tA must be reparented into native .gap-y-3 thread when it appears')
    assert.equal(emptyState.getAttribute('data-agy-supplier-hide-empty'), null)

    env.sandbox.__agySupplier.dispose()
    assert.equal(env.doc.querySelector('[data-agy-supplier-thread]'), null)
    env.cleanup()
  })

  it('preserves trigger textContent, marks injected roots with data-agy-ext-root/translate=no, and guards Enter/Escape', async () => {
    const env = createHarness()
    pickFirstSupplierModel(env)

    // 1. Trigger textContent must not concatenate supplier label with native model name
    const labelEl = env.trigger.querySelector('.agy-supplier-selected-label')
    assert.ok(labelEl)
    assert.equal(labelEl.getAttribute('data-agy-ext-root'), 'true')
    assert.equal(labelEl.getAttribute('translate'), 'no')
    const agyLabel = labelEl.querySelector('span').getAttribute('data-agy-label')
    assert.ok(agyLabel && agyLabel.length > 0)
    assert.equal(env.trigger.textContent.includes(agyLabel), false)

    // 2. Menu root carries data-agy-ext-root and translate="no"
    const menu = env.doc.querySelector('[data-agy-supplier-menu]')
    assert.equal(menu.getAttribute('data-agy-ext-root'), 'true')
    assert.equal(menu.getAttribute('translate'), 'no')

    // 3. closeMenu() must NOT dispatch global Escape on document
    let docEscapeCount = 0
    env.doc.addEventListener('keydown', e => { if (e.key === 'Escape') docEscapeCount += 1 })
    env.trigger.setAttribute('aria-expanded', 'false')
    pickFirstSupplierModel(env)
    assert.equal(docEscapeCount, 0)

    // 4. Enter is NOT intercepted when [role="listbox"] is open, or sendWithModEnter without Ctrl/Meta
    const keydown = env.listeners.doc.find(l => l.type === 'keydown').fn
    const listbox = env.doc.body.appendChild(env.doc.createElement('div'))
    listbox.setAttribute('role', 'listbox')
    env.editor.textContent = 'hello'
    let prevented = false
    keydown({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault: () => { prevented = true }, stopImmediatePropagation: () => {},
    })
    assert.equal(prevented, false, 'must not intercept Enter when [role="listbox"] is open')
    listbox.remove()

    env.localStorage.setItem('sendWithModEnter', 'true')
    keydown({
      key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, target: env.editor,
      preventDefault: () => { prevented = true }, stopImmediatePropagation: () => {},
    })
    assert.equal(prevented, false, 'must not intercept plain Enter when sendWithModEnter is enabled')

    keydown({
      key: 'Enter', shiftKey: false, altKey: false, ctrlKey: true, metaKey: false, isComposing: false, target: env.editor,
      preventDefault: () => { prevented = true }, stopImmediatePropagation: () => {},
    })
    assert.equal(prevented, true, 'Ctrl+Enter should submit when sendWithModEnter is enabled')

    await new Promise(resolve => setTimeout(resolve, 20))
    const turnEl = env.doc.querySelector('[data-agy-supplier-turn]')
    assert.equal(turnEl.getAttribute('data-agy-ext-root'), 'true')
    assert.equal(turnEl.getAttribute('translate'), 'no')

    env.cleanup()
  })

  it('ignores hidden zero-rect empty listbox on Enter and clears Lexical state via update() when parseEditorState is absent', async () => {
    const env = createHarness({ initialPath: '/c/conv-listbox-lex' })
    const emptyListbox = env.doc.body.appendChild(env.doc.createElement('div'))
    emptyListbox.setAttribute('role', 'listbox')
    emptyListbox.getClientRects = () => [{ width: 0, height: 0 }]
    emptyListbox.getBoundingClientRect = () => ({ width: 0, height: 0 })

    let rootCleared = false
    let discreteOpt = false
    const rootNode = {
      clear() {
        rootCleared = true
        env.editor.textContent = ''
      },
      select() {},
    }
    env.editor.__lexicalEditor = {
      _pendingEditorState: { _nodeMap: new Map([['root', rootNode]]) },
      getEditorState() { return this._pendingEditorState },
      update(fn, opts) {
        discreteOpt = Boolean(opts?.discrete)
        fn()
      },
    }

    env.trigger.setAttribute('aria-expanded', 'false')
    pickFirstSupplierModel(env)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    env.editor.textContent = 'enter test prompt'
    let prevented = false
    let stopped = false
    const keydown = env.listeners.doc.find(l => l.type === 'keydown').fn
    keydown({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      target: env.editor,
      preventDefault() { prevented = true },
      stopImmediatePropagation() { stopped = true },
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    assert.equal(prevented, true)
    assert.equal(stopped, true)
    assert.equal(env.bridgeCalls.length, 1)
    assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'enter test prompt')
    assert.equal(rootCleared, true)
    assert.equal(discreteOpt, true)
    assert.equal(env.editor.textContent, '')

    env.cleanup()
  })


  it('preserves landing selection across conversation creation and clears Lexical state', async () => {
    const env = createHarness({ initialPath: '/' })
    env.view.remove() // Simulate landing page without [data-testid="conversation-view"]
    const origFiber = env.composer.__reactFiber$test
    let nativeSentCount = 0
    let lexicalStateSet = null
    env.composer.__reactFiber$test = {
      tag: 10,
      memoizedProps: {
        value: {
          ...origFiber.memoizedProps.value,
          startCascade: async () => {},
          sendUserCascadeMessage: async () => { nativeSentCount += 1 },
          navigate: async ({ to }) => {
            env.location.pathname = to
            env.doc.body.appendChild(env.view)
          },
          buildRouteTree: () => {},
        },
      },
      return: null,
    }
    env.editor.__lexicalEditor = {
      parseEditorState: json => ({ parsed: json }),
      setEditorState: st => { lexicalStateSet = st },
    }

    pickFirstSupplierModel(env)
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')

    const sendBtn = env.composer.appendChild(env.doc.createElement('button'))
    sendBtn.setAttribute('aria-label', 'Send message')
    env.editor.textContent = 'hello from landing'
    env.clickEl(sendBtn)
    await new Promise(resolve => setTimeout(resolve, 400))

    assert.equal(env.location.pathname, '/c/uuid-test-1')
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    assert.equal(env.localStorage.getItem('agySupplierSelection:uuid-test-1'), 'p1::glm-5.3')
    assert.equal(env.bridgeCalls.length, 1)
    assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'hello from landing')
    assert.ok(lexicalStateSet?.parsed?.includes('"paragraph"'))
    assert.equal(nativeSentCount, 0)

    env.cleanup()
  })


  it('binds selected landing project workspaceUris on startCascade', async () => {
    const env = createHarness({ initialPath: '/' })
    env.doc.querySelector('[data-testid="conversation-view"]')?.remove()

    const startedArgs = []
    const navArgs = []
    const storeState = {
      newConvoResourceSelector: {
        isMagicWorkspaceSelected: false,
        lastSelectedProjectId: 'proj-rt',
        lastLocalSelection: { kind: 'project', id: 'proj-rt' },
      },
      sidebarProjects: {
        projects: [{ id: 'proj-rt', name: 'Routertest', folderUris: ['file:///c%3A/Routertest'] }],
      },
      trajectorySummaries: { summaries: {} },
      newConvoWorkspace: { workspaceUrisByCascadeId: {} },
    }
    const rootChild = env.composer
    rootChild.__reactFiber$test = {
      tag: 10,
      memoizedProps: {
        value: {
          store: { getState: () => storeState },
          startCascade: async args => { startedArgs.push(args) },
          sendUserCascadeMessage: async () => {},
          getCascadeTrajectory: async () => ({ trajectory: { steps: [] } }),
          navigate: async args => {
            navArgs.push(args)
            env.location.pathname = '/c/uuid-test-1'
            const newView = env.doc.createElement('div')
            newView.setAttribute('data-testid', 'conversation-view')
            env.doc.body.appendChild(newView)
          },
          buildRouteTree: () => {},
        },
      },
      return: null,
    }

    env.trigger.setAttribute('aria-expanded', 'false')
    pickFirstSupplierModel(env)

    const sendBtn = env.composer.appendChild(env.doc.createElement('button'))
    sendBtn.setAttribute('aria-label', 'Send message')
    env.editor.textContent = 'check this project'
    env.clickEl(sendBtn)
    await new Promise(resolve => setTimeout(resolve, 400))

    assert.equal(startedArgs.length, 1)
    assert.equal(startedArgs[0].projectId, 'proj-rt')
    assert.equal(startedArgs[0].workspaceUris?.[0], 'file:///c:/Routertest')
    assert.equal(navArgs.length, 1)
    assert.equal(navArgs[0].to, '/c/uuid-test-1')
    assert.equal(navArgs[0].search({})?.project, 'proj-rt')
    assert.equal(env.bridgeCalls.length, 1)
    assert.equal(env.bridgeCalls[0].cwd, 'file:///c:/Routertest')
    assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'check this project')

    env.cleanup()
  })

  it('survives MutationObserver route race on landing send, keeps Turn 2 intercepted, and remembers sticky selection on new chat', async () => {
    const env = createHarness({ initialPath: '/' })
    env.view.remove()
    let observerCb = null
    env.sandbox.__agySupplier.dispose()
    env.sandbox.MutationObserver = class { constructor(cb) { observerCb = cb } observe() {} disconnect() {} }
    vm.runInContext(renderSupplierRuntime(), env.sandbox)
    env.sandbox.__agySupplier.setCatalog([{
      id: 'prov_opus', name: 'opus5.5', protocol: 'openai',
      models: [{ ref: 'prov_opus::opus5.5', label: 'opus5.5 / opus5.5', provider: 'opus5.5', model: 'opus5.5' }],
    }])
    const origFiber = env.composer.__reactFiber$test
    env.composer.__reactFiber$test = {
      tag: 10,
      memoizedProps: {
        value: {
          ...origFiber.memoizedProps.value,
          navigate: async ({ to }) => {
            env.location.pathname = to
            env.doc.body.appendChild(env.view)
            observerCb?.() // Simulate React mount triggering MutationObserver mid-navigation
          },
        },
      },
      return: null,
    }

    pickFirstSupplierModel(env)
    // Concise label deduplicates identical provider/model name while preserving chevron
    assert.equal(env.trigger.querySelector('.agy-supplier-selected-label span').getAttribute('data-agy-label'), 'opus5.5')
    assert.ok(env.trigger.querySelector('.agy-supplier-chevron'))

    await env.sendText('turn 1 from landing')
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(env.location.pathname, '/c/uuid-test-1')
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'prov_opus::opus5.5')
    assert.equal(env.trigger.getAttribute('data-agy-supplier-active'), 'true')

    // Turn 2 must still be intercepted by opus5.5 (not leaked to native Gemini!)
    env.editor.textContent = 'turn 2 follow-up'
    let p2 = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault() { p2 = true }, stopImmediatePropagation() {},
    })
    assert.equal(p2, true)

    // Navigating back to New Chat (/) keeps sticky selection just like native models
    env.view.remove()
    env.location.pathname = '/'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    assert.equal(env.sandbox.__agySupplier.state().selected?.ref, 'prov_opus::opus5.5')

    // Explicitly choosing a native model clears sticky selection
    const nativeItem = env.panel.appendChild(env.doc.createElement('button'))
    nativeItem.setAttribute('data-testid', 'model-selector-effort-option')
    env.clickEl(nativeItem)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.localStorage.getItem('agySupplierLastSelection'), null)
    env.cleanup()
  })

  it('never silently falls through to native model when landing cannot auto-create and targets active composer among multiples', async () => {
    const env = createHarness({ initialPath: '/' })
    env.view.remove()
    env.composer.__reactFiber$test = null // Simulate unavailable startCascade/router
    pickFirstSupplierModel(env)

    env.editor.textContent = 'must not leak to gemini'
    let prevented = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault() { prevented = true }, stopImmediatePropagation() {},
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(prevented, true, 'Enter must be intercepted rather than leaking to native Gemini')
    assert.ok(env.doc.querySelector('[data-agy-supplier-status][data-error]'))

    // Multi-composer isolation: add an earlier hidden composer in DOM and ensure active composer inside view still intercepts
    const hiddenComposer = env.doc.createElement('div')
    hiddenComposer.setAttribute('data-testid', 'agent-input-box')
    env.doc.body.prepend(hiddenComposer)
    env.doc.body.appendChild(env.view)
    env.view.appendChild(env.composer)
    env.location.pathname = '/c/conv-multi'
    env.listeners.win.find(l => l.type === 'popstate').fn()
    pickFirstSupplierModel(env)
    env.editor.textContent = 'second composer msg'
    let preventedMulti = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Enter', shiftKey: false, altKey: false, isComposing: false, target: env.editor,
      preventDefault() { preventedMulti = true }, stopImmediatePropagation() {},
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(preventedMulti, true)
    assert.equal(env.bridgeCalls.at(-1)?.messages?.at(-1)?.content, 'second composer msg')
    env.cleanup()
  })

  it('mounts supplier menu inside native scrollable list container so it never overlaps footer (Issues #2/#3)', () => {
    const env = createHarness()
    env.panel.replaceChildren()
    const outer = env.panel.appendChild(env.doc.createElement('div'))
    outer.className = 'flex flex-col flex-grow min-h-0'
    const nativeScroll = outer.appendChild(env.doc.createElement('div'))
    nativeScroll.className = 'overflow-y-auto flex-1'
    const nativeRow = nativeScroll.appendChild(env.doc.createElement('div'))
    nativeRow.setAttribute('role', 'menuitem')
    const footer = env.panel.appendChild(env.doc.createElement('div'))
    footer.textContent = '查看用量 / Google AI Pro'

    env.sandbox.__agySupplier.setCatalog([{
      id: 'p1', name: 'workbuddy', protocol: 'openai',
      models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }],
    }])
    const menu = env.panel.querySelector('[data-agy-supplier-menu]')
    assert.ok(menu)
    assert.equal(menu.parentElement, nativeScroll, 'menu must mount inside native overflow-y-auto scroll container')
    assert.equal(menu.getAttribute('data-agy-supplier-scroll'), 'host')
    assert.equal(footer.parentElement, env.panel)
    env.cleanup()
  })

  it('shows native composer Stop button while streaming, stops on Escape, forwards data:image attachments, and renders task checkboxes + durations', async () => {
    const env = createHarness()
    const sendBtn = env.composer.appendChild(env.doc.createElement('button'))
    sendBtn.setAttribute('data-testid', 'send-button')
    let clearedMedia = null
    const origBoxFiber = env.composer.__reactFiber$test
    env.composer.__reactFiber$test = {
      tag: 10,
      memoizedProps: {
        value: {
          ...origBoxFiber.memoizedProps.value,
          inputBoxRef: { current: { setMediaAttachments: list => { clearedMedia = list } } },
        },
      },
      return: null,
    }
    pickFirstSupplierModel(env)

    const png = 'data:image/png;base64,iVBORw0KGgo='
    const imgEl = env.composer.appendChild(env.doc.createElement('img'))
    imgEl.setAttribute('src', png)
    await env.sendText('check screenshot')
    assert.ok(clearedMedia && clearedMedia.length === 0, 'sending image attachment should clear native media attachments')
    assert.equal(env.bridgeCalls.length, 1)
    assert.deepEqual(env.bridgeCalls[0].images, [png])
    const storedHist = JSON.parse(env.localStorage.getItem('agySupplierHistory:convA'))
    assert.equal(storedHist[0].images, undefined, 'raw base64 images must not bloat localStorage')
    assert.equal(storedHist[0].imageCount, 1)
    assert.equal(env.doc.querySelector('[data-agy-supplier-status]'), null, 'valid data:image should not warn unsupported')
    assert.equal(env.composer.getAttribute('data-agy-supplier-generating'), 'true')
    const compStop = env.composer.querySelector('[data-agy-supplier-composer-stop]')
    assert.ok(compStop)

    // Press Escape to stop generation cleanly
    env.panel.remove()
    let escPrevented = false
    env.listeners.doc.find(l => l.type === 'keydown').fn({
      key: 'Escape', defaultPrevented: false, target: env.editor,
      preventDefault() { escPrevented = true }, stopImmediatePropagation() {},
    })
    assert.equal(escPrevented, true)
    assert.equal(env.bridgeCalls.at(-1).type, 'abort')
    const reqId = env.bridgeCalls[0].requestId
    assert.equal(env.sandbox.__agySupplierHost.heartbeat(reqId, 'convA'), true)
    env.sandbox.__agySupplierHost.complete(reqId, '- [x] Done\n- [ ] Todo\n***Both***', 'convA', 'thought')
    assert.equal(env.sandbox.__agySupplierHost.error(reqId, 'late timeout should be ignored', 'convA'), false)
    assert.equal(env.composer.getAttribute('data-agy-supplier-generating'), null)
    assert.equal(env.composer.querySelector('[data-agy-supplier-composer-stop]'), null)
    const html = env.doc.querySelector('.agy-supplier-body').innerHTML
    assert.ok(html.includes('type="checkbox" disabled checked'))
    assert.ok(html.includes('<strong><em>Both</em></strong>'))
    env.cleanup()
  })

  it('injects an enabled supplier Send button when native Send is disabled (e.g. zero native quota) and shows keepalive heartbeat text', async () => {
    const env = createHarness()
    const nativeSend = env.composer.appendChild(env.doc.createElement('button'))
    nativeSend.setAttribute('data-testid', 'send-button')
    nativeSend.disabled = true
    env.editor.textContent = 'send while native quota is zero'

    pickFirstSupplierModel(env)
    assert.equal(env.composer.getAttribute('data-agy-supplier-override-send'), 'true')
    const supSend = env.composer.querySelector('[data-agy-supplier-send]')
    assert.ok(supSend, 'enabled supplier send button must appear when native send button is disabled')

    env.clickEl(supSend)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(env.bridgeCalls.length, 1)
    assert.equal(env.bridgeCalls[0].messages.at(-1).content, 'send while native quota is zero')
    assert.equal(env.composer.getAttribute('data-agy-supplier-override-send'), null)
    assert.equal(env.composer.querySelector('[data-agy-supplier-send]'), null)

    const reqId = env.bridgeCalls[0].requestId
    env.sandbox.__agySupplierHost.heartbeat(reqId, 'convA', '已连接上游，等待首字（中转站保活中 · 已等待 30s）')
    assert.match(env.doc.querySelector('.agy-supplier-body').textContent, /中转站保活中 · 已等待 30s/)
    env.cleanup()
  })

  it('replaces the rightmost Voice/Live toolbar button with Stop when Send is unmounted on empty composer (Issue #12) and re-anchors cleanly', async () => {
    const env = createHarness()
    const toolbar = env.composer.appendChild(env.doc.createElement('div'))
    const leftGroup = toolbar.appendChild(env.doc.createElement('div'))
    const plusBtn = leftGroup.appendChild(env.doc.createElement('button'))
    plusBtn.textContent = '+'
    plusBtn.getBoundingClientRect = () => ({ left: 20, right: 48, top: 200, bottom: 228, width: 28, height: 28 })
    leftGroup.appendChild(env.trigger)
    env.trigger.getBoundingClientRect = () => ({ left: 60, right: 260, top: 200, bottom: 228, width: 200, height: 28 })

    const rightGroup = toolbar.appendChild(env.doc.createElement('div'))
    const autoBtn = rightGroup.appendChild(env.doc.createElement('button'))
    autoBtn.textContent = '自动'
    autoBtn.getBoundingClientRect = () => ({ left: 820, right: 880, top: 200, bottom: 228, width: 60, height: 28 })
    const micBtn = rightGroup.appendChild(env.doc.createElement('button'))
    micBtn.setAttribute('aria-label', 'Microphone')
    micBtn.appendChild(env.doc.createElement('svg'))
    micBtn.getBoundingClientRect = () => ({ left: 890, right: 918, top: 200, bottom: 228, width: 28, height: 28 })
    const liveBtn = rightGroup.appendChild(env.doc.createElement('button'))
    liveBtn.appendChild(env.doc.createElement('svg'))
    liveBtn.getBoundingClientRect = () => (
      liveBtn.hasAttribute('data-agy-supplier-hidden-anchor')
        ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
        : { left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 }
    )

    pickFirstSupplierModel(env)
    await env.sendText('trigger stop placement test')

    const stopBtn = env.composer.querySelector('[data-agy-supplier-composer-stop]')
    assert.ok(stopBtn, 'stop button should be rendered')
    assert.equal(stopBtn.parentElement, rightGroup, 'stop button must mount inside right toolbar group, NOT bare composer')
    assert.equal(stopBtn.hasAttribute('data-agy-supplier-floating'), false)
    assert.equal(stopBtn.style.width, '32px')
    assert.equal(liveBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true')
    assert.equal(micBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false, 'must NOT hide mic button')
    assert.equal(autoBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false, 'must NOT hide auto button')

    // Re-running sync while liveBtn is hidden (0x0 rect) must NOT oscillate to micBtn
    env.sandbox.__agySupplier.ping()
    assert.equal(liveBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true')
    assert.equal(micBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    assert.equal(stopBtn.parentElement, rightGroup)

    // Typing a draft while generating swaps Live -> Send; stopBtn must re-anchor onto Send
    liveBtn.remove()
    const sendBtn = rightGroup.appendChild(env.doc.createElement('button'))
    sendBtn.setAttribute('data-testid', 'send-button')
    sendBtn.getBoundingClientRect = () => ({ left: 926, right: 956, top: 199, bottom: 229, width: 30, height: 30 })
    env.editor.textContent = 'draft while generating'
    env.listeners.doc.find(l => l.type === 'input').fn({ target: env.editor })
    assert.equal(sendBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true')
    assert.equal(stopBtn.parentElement, rightGroup)

    // Complete -> stop removed and hidden anchor restored
    const reqId = env.bridgeCalls[0].requestId
    env.sandbox.__agySupplierHost.complete(reqId, 'done', 'convA', '')
    assert.equal(env.composer.querySelector('[data-agy-supplier-composer-stop]'), null)
    assert.equal(sendBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    env.cleanup()
  })

  it('prevents Voice/Live overlap when Send is opacity-0 or Voice/Live has sr-only text or overlaps geometrically (Issue #12)', async () => {
    const env = createHarness()
    const slotWrap = env.composer.appendChild(env.doc.createElement('div'))
    const hiddenSend = slotWrap.appendChild(env.doc.createElement('button'))
    hiddenSend.setAttribute('data-testid', 'send-button')
    hiddenSend.style.opacity = '0'
    hiddenSend.getBoundingClientRect = () => ({ left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 })

    // Live button has non-empty sr-only textContent + SVG + same bounding rect!
    const liveBtn = slotWrap.appendChild(env.doc.createElement('div'))
    liveBtn.setAttribute('role', 'button')
    liveBtn.appendChild(env.doc.createElement('svg'))
    const sr = liveBtn.appendChild(env.doc.createElement('span'))
    sr.textContent = 'Live voice'
    liveBtn.getBoundingClientRect = () => (
      liveBtn.hasAttribute('data-agy-supplier-hidden-anchor')
        ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
        : { left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 }
    )

    // Separate overlapping native overlay button at the exact same coordinates
    const overlayMic = env.composer.appendChild(env.doc.createElement('button'))
    overlayMic.setAttribute('aria-label', 'Voice input overlay')
    overlayMic.getBoundingClientRect = () => (
      overlayMic.hasAttribute('data-agy-supplier-hidden-anchor')
        ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
        : { left: 928, right: 956, top: 200, bottom: 228, width: 28, height: 28 }
    )

    pickFirstSupplierModel(env)
    await env.sendText('check overlap fix')

    const stopBtn = env.composer.querySelector('[data-agy-supplier-composer-stop]')
    assert.ok(stopBtn)
    assert.equal(liveBtn.getAttribute('data-agy-supplier-hidden-anchor'), 'true', 'visible Live [role=button] with textContent must be hidden, not skipped for opacity:0 send-button')
    // Geometric check runs against stopBtn.getBoundingClientRect
    stopBtn.getBoundingClientRect = () => ({ left: 926, right: 958, top: 198, bottom: 230, width: 32, height: 32 })
    env.listeners.doc.find(l => l.type === 'input').fn({ target: env.editor })
    assert.equal(overlayMic.getAttribute('data-agy-supplier-hidden-anchor'), 'true', 'geometric overlap guard must hide overlapping native button')
    const reqId = env.bridgeCalls.find(c => c.type === 'complete').requestId
    env.sandbox.__agySupplierHost.complete(reqId, 'done', 'convA', '')
    assert.equal(liveBtn.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    assert.equal(overlayMic.hasAttribute('data-agy-supplier-hidden-anchor'), false)
    env.cleanup()
  })

  it('persists conversation history & selection to sidecar disk and hydrates after restart on a new port (Issue #12)', async () => {
    const env1 = createHarness()
    pickFirstSupplierModel(env1)
    await env1.sendText('persisted prompt')
    const compCall = env1.bridgeCalls.find(c => c.type === 'complete')
    env1.sandbox.__agySupplierHost.complete(compCall.requestId, 'persisted answer', 'convA', '')
    const savedCall = [...env1.allBridgeCalls].reverse().find(c => c.type === 'saveHistory' && c.conversationId === 'convA')
    assert.ok(savedCall && savedCall.turns.length === 1 && savedCall.turns[0].answer === 'persisted answer')
    const uiCall = [...env1.allBridgeCalls].reverse().find(c => c.type === 'saveUiState' && c.conversationId === 'convA')
    assert.equal(uiCall.selectedRef, 'p1::glm-5.3')
    env1.cleanup()

    // Simulate Antigravity restart on a new localhost port -> completely empty localStorage
    const env2 = createHarness({ initialPath: '/c/convA' })
    assert.equal(env2.sandbox.__agySupplier.state().selected, null)
    const loadCall = env2.allBridgeCalls.find(c => c.type === 'loadHistory' && c.conversationId === 'convA')
    assert.ok(loadCall, 'startup on new port must request loadHistory from sidecar')
    env2.sandbox.__agySupplier.hydrateUiState({ lastSelection: 'p1::glm-5.3', selections: { convA: 'p1::glm-5.3' }, reasoning: {} })
    env2.sandbox.__agySupplierHost.hydrateHistory('convA', savedCall.turns, 'p1::glm-5.3')

    assert.equal(env2.sandbox.__agySupplier.state().selected?.ref, 'p1::glm-5.3')
    assert.match(env2.view.textContent, /persisted prompt/)
    assert.match(env2.doc.querySelector('.agy-supplier-body')?.innerHTML || '', /persisted answer/)
    env2.cleanup()
  })

  it('auto-detects active project workspace from Redux store and passes payload.cwd (Issue #14)', async () => {
    const env = createHarness()
    const prevFiber = env.composer.__reactFiber$test
    env.composer.__reactFiber$test = {
      tag: 10,
      memoizedProps: {
        value: {
          ...prevFiber.memoizedProps.value,
          store: {
            getState: () => ({
              sidebarProjects: {
                projects: [{ id: 'proj1', folderUris: ['file:///D%3A/my-app'], cascadeIds: ['convA'] }],
              },
            }),
          },
        },
      },
      return: null,
    }
    pickFirstSupplierModel(env)
    await env.sendText('edit local file')
    const req = env.bridgeCalls.find(c => c.type === 'complete')
    assert.equal(req.cwd, 'file:///D:/my-app')
    env.cleanup()
  })

  it('attaches reasoning effort pill directly after selected model trigger and supports unified external executor submenu', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    assert.equal(env.panel.querySelectorAll('[data-agy-supplier-provider]').length, 1)
    assert.equal(env.panel.querySelector('[data-agy-supplier-item]'), null)
    pickFirstSupplierModel(env)

    const effortPill = env.trigger.parentElement.querySelector('[data-agy-supplier-trigger-effort]')
    assert.ok(effortPill, 'effort pill should attach after model trigger')
    const triggerKids = env.trigger.parentElement.children
    assert.equal(triggerKids[triggerKids.indexOf(env.trigger) + 1], effortPill)
    assert.match(effortPill.textContent, /默认/)

    env.clickEl(effortPill)
    const portal = env.doc.querySelector('[data-agy-supplier-effort-portal]')
    assert.ok(portal)
    env.clickEl(portal.querySelector('[data-agy-supplier-effort="high"]'))
    assert.equal(env.sandbox.__agySupplier.state().reasoning, 'high')
    assert.match(effortPill.textContent, /高/)
    assert.equal(env.doc.querySelector('[data-agy-supplier-effort-portal]'), null)

    const execTrigger = env.panel.querySelector('[data-agy-supplier-exec-trigger]')
    assert.ok(execTrigger)
    env.clickEl(execTrigger)
    const execPortal = env.doc.querySelector('[data-agy-supplier-portal]')
    assert.ok(execPortal)
    const execOpt = execPortal.querySelector('[data-agy-supplier-exec-item][data-ref="p1::glm-5.3"]')
    assert.ok(execOpt)
    env.clickEl(execOpt)
    assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutor, 'p1::glm-5.3')
    assert.equal(env.bridgeCalls.at(-1).orchestratorExecutor, 'p1::glm-5.3')

    env.sandbox.__agySupplier.dispose()
    assert.equal(env.doc.querySelector('[data-agy-supplier-trigger-effort]'), null)
    env.cleanup()
  })

  it('anchors historical supplier turns chronologically before later native turns and respects user scroll-up', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([
          { id: 'sup_mid', prompt: 'mid supplier Q', answer: 'mid supplier A', at: 1000, nativeCountAtSend: 1 },
        ]),
      },
    })
    env.setFakeSteps([
      { step: { case: 'userInput', value: { userResponse: 'native 1' } } },
      { step: { case: 'plannerResponse', value: { response: 'ans 1' } } },
      { step: { case: 'userInput', value: { userResponse: 'native 2' } } },
      { step: { case: 'plannerResponse', value: { response: 'ans 2' } } },
    ])
    const makeNativeNode = txt => {
      const wrap = env.doc.createElement('div')
      const u = env.doc.createElement('div')
      u.setAttribute('data-testid', 'user-input-step')
      u.textContent = txt
      wrap.appendChild(u)
      return wrap
    }
    const n1 = makeNativeNode('native 1')
    const n2 = makeNativeNode('native 2')
    const viewport = env.doc.createElement('div')
    viewport.setAttribute('data-testid', 'autoscroll-viewport')
    env.view.replaceChildren(viewport)
    viewport.appendChild(env.thread)
    env.thread.replaceChildren(n1, n2)

    // Scroll test: outer view is non-scrollable (scrollHeight === clientHeight), inner viewport is scrolled UP
    env.view.clientHeight = 800
    env.view.scrollHeight = 800
    env.view.scrollTop = 0
    viewport.clientHeight = 800
    viewport.scrollHeight = 3000
    viewport.scrollTop = 400

    env.sandbox.__agySupplier.setCatalog([{ id: 'p1', name: 'workbuddy', models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }] }])
    await new Promise(resolve => setTimeout(resolve, 20))

    const supNode = env.thread.querySelector('[data-agy-supplier-turn="sup_mid"]')
    assert.ok(supNode)
    const kids = [...env.thread.children]
    // Must sit between native 1 and native 2, NOT locked at the bottom after native 2!
    assert.equal(kids.indexOf(n1) < kids.indexOf(supNode), true)
    assert.equal(kids.indexOf(supNode) < kids.indexOf(n2), true)
    // Must NOT force viewport scrollTop back to bottom when user scrolled up
    assert.equal(viewport.scrollTop, 400)
    env.cleanup()
  })

  it('renders model-specific reasoning options, hides controls for non-reasoning models, and resets invalid stored effort on switch', () => {
    const catalog = [
      {
        id: 'p1',
        name: 'workbuddy',
        models: [
          { ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3', reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'max'] },
          { ref: 'p1::dm-auto', label: 'workbuddy / dm-auto', provider: 'workbuddy', model: 'dm-auto', reasoningEfforts: [] },
        ],
      },
      {
        id: 'local-qwen4',
        name: '本地 Qwen4',
        models: [
          { ref: 'local-qwen4::qwen4-35b-a3b', label: '本地 Qwen4 / qwen4-35b-a3b', provider: '本地 Qwen4', model: 'qwen4-35b-a3b', reasoningEfforts: ['off', 'low', 'high', 'xhigh'] },
        ],
      },
    ]
    const env = createHarness({
      preferredLocale: 'zh-CN',
      seedLocalStorage: { 'agySupplierReasoning:local-qwen4::qwen4-35b-a3b': 'medium' },
    })
    try {
      env.sandbox.__agySupplier.setCatalog(catalog)
      // 1. Pick glm-5.3 -> reopen submenu & check inline strip shows minimal..max (no off, no xhigh)
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="p1::glm-5.3"]'))
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      const glmLabels = env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort]').map(b => b.textContent)
      assert.deepEqual(glmLabels, ['默认', '极低', '低', '中', '高', '最高'])

      // 2. Pick dm-auto (reasoningEfforts: []) -> effort pill & inline effort strip hidden
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="p1::dm-auto"]'))
      assert.equal(env.doc.querySelector('[data-agy-supplier-trigger-effort]'), null)
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      assert.equal(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort-row]'), null)

      // 3. Pick qwen4-35b-a3b -> invalid 'medium' from localStorage resets to '', options show 默认/关闭/低/高/极高
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[1])
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="local-qwen4::qwen4-35b-a3b"]'))
      assert.equal(env.sandbox.__agySupplier.state().reasoning, '')
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[1])
      const qwenInlineLabels = env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort]').map(b => b.textContent)
      assert.deepEqual(qwenInlineLabels, ['默认', '关闭', '低', '高', '极高'])

      const pill = env.trigger.parentElement.querySelector('[data-agy-supplier-trigger-effort]')
      assert.ok(pill)
      env.clickEl(pill)
      const popLabels = env.doc.querySelectorAll('[data-agy-supplier-effort-portal] [data-agy-supplier-effort]').map(b => b.textContent)
      assert.deepEqual(popLabels, ['默认', '关闭', '低', '高', '极高'])
    } finally {
      env.cleanup()
    }
  })

  it('renders exact upstream effort labels for none, off, max, ultra, and persistent', () => {
    const catalog = [
      {
        id: 'p1',
        name: 'magpie',
        models: [
          { ref: 'p1::auto/kimi-k3.2-flash', label: 'magpie / auto/kimi-k3.2-flash', provider: 'magpie', model: 'auto/kimi-k3.2-flash', reasoningEfforts: ['low', 'high', 'max'] },
          { ref: 'p1::workbuddy/deepseek-v4.1-flash', label: 'magpie / workbuddy/deepseek-v4.1-flash', provider: 'magpie', model: 'workbuddy/deepseek-v4.1-flash', reasoningEfforts: ['none', 'low', 'high', 'max', 'ultra', 'persistent'] },
        ],
      },
    ]
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      env.sandbox.__agySupplier.setCatalog(catalog)
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="p1::auto/kimi-k3.2-flash"]'))
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      assert.deepEqual(
        env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort]').map(b => b.textContent),
        ['默认', '低', '高', '最高'],
      )
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-ref="p1::workbuddy/deepseek-v4.1-flash"]'))
      env.clickEl(env.panel.querySelectorAll('[data-agy-supplier-provider]')[0])
      assert.deepEqual(
        env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort]').map(b => b.textContent),
        ['默认', '无', '低', '高', '最高', '超高', '持续'],
      )
    } finally {
      env.cleanup()
    }
  })

  it('supports selecting and syncing reasoning effort for orchestrator external executor', () => {
    const catalog = [
      {
        id: 'p1',
        name: 'workbuddy',
        models: [
          { ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3', reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'max'] },
          { ref: 'p1::dm-auto', label: 'workbuddy / dm-auto', provider: 'workbuddy', model: 'dm-auto', reasoningEfforts: [] },
        ],
      },
    ]
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      env.sandbox.__agySupplier.setCatalog(catalog)
      const execTrigger = env.panel.querySelector('[data-agy-supplier-exec-trigger]')
      env.clickEl(execTrigger)
      const portal = env.doc.querySelector('[data-agy-supplier-portal]')
      assert.ok(portal)

      // 1. Select p1::glm-5.3 -> submenu stays open and displays inline effort strip for executor
      env.clickEl(portal.querySelector('[data-agy-supplier-exec-item][data-ref="p1::glm-5.3"]'))
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutor, 'p1::glm-5.3')
      const execEffortBtns = env.doc.querySelectorAll('[data-agy-supplier-portal] [data-agy-supplier-effort-scope="executor"]')
      assert.deepEqual(execEffortBtns.map(b => b.textContent), ['默认', '极低', '低', '中', '高', '最高'])

      // 2. Pick high -> updates mixConfig, sends bridge message, shows badge on execTrigger
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-effort-scope="executor"][data-agy-supplier-effort="high"]'))
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, 'high')
      assert.equal(env.bridgeCalls.at(-1).orchestratorExecutorReasoning, 'high')
      assert.equal(env.panel.querySelector('[data-agy-supplier-exec-trigger] [data-agy-supplier-effort-badge]')?.textContent, '高')

      // 3. Switch to non-reasoning model -> clears unsupported effort and closes submenu
      env.clickEl(env.doc.querySelector('[data-agy-supplier-portal] [data-agy-supplier-exec-item][data-ref="p1::dm-auto"]'))
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutor, 'p1::dm-auto')
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, undefined)
      assert.equal(env.doc.querySelector('[data-agy-supplier-portal]'), null)

      // 4. Sidecar setMixConfig push clearing reasoning resets local state
      env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly', orchestratorExecutor: 'p1::glm-5.3', orchestratorExecutorReasoning: 'medium' })
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, 'medium')
      env.sandbox.__agySupplier.setMixConfig({ blindReviewMix: false, swarmMix: false, chatToolsMode: 'web_readonly', orchestratorExecutor: 'p1::glm-5.3' })
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.orchestratorExecutorReasoning, undefined)
    } finally {
      env.cleanup()
    }
  })

  it('renders file://, Windows path, and bare URL links and dispatches openLocalLink on click', async () => {
    const env = createHarness()
    try {
      pickFirstSupplierModel(env)
      await env.sendText('show links')
      const reqId = env.bridgeCalls[0].requestId
      const md = [
        '视频：[output.mp4](file:///C:/Users/Administrator/output.mp4)',
        '目录：[视频目录](C:\\Users\\Administrator\\My Videos\\demo (1).mp4)',
        '维基：[Foo](https://en.wikipedia.org/wiki/Foo_(bar))',
        '裸网址：https://example.com/a*b. 以及本地 file:///C:/Users/Administrator/preview.png。',
      ].join('\n')
      env.sandbox.__agySupplierHost.complete(reqId, md, 'convA')

      const body = env.doc.querySelector('.agy-supplier-body')
      const html = body.innerHTML
      assert.ok(html.includes('<button type="button" class="agy-supplier-file-link" data-agy-supplier-file-link="file:///C:/Users/Administrator/output.mp4" title="file:///C:/Users/Administrator/output.mp4">output.mp4</button>'))
      assert.ok(html.includes('<button type="button" class="agy-supplier-file-link" data-agy-supplier-file-link="file:///C:/Users/Administrator/My Videos/demo (1).mp4" title="file:///C:/Users/Administrator/My Videos/demo (1).mp4">视频目录</button>'))
      assert.ok(html.includes('<a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer" data-agy-supplier-ext-link="true">Foo</a>'))
      assert.ok(html.includes('<a href="https://example.com/a*b" target="_blank" rel="noopener noreferrer" data-agy-supplier-ext-link="true">https://example.com/a*b</a>.'))
      assert.ok(html.includes('<button type="button" class="agy-supplier-file-link" data-agy-supplier-file-link="file:///C:/Users/Administrator/preview.png" title="file:///C:/Users/Administrator/preview.png">file:///C:/Users/Administrator/preview.png</button>。'))

      const fileBtn = env.doc.createElement('button')
      fileBtn.setAttribute('data-agy-supplier-file-link', 'file:///C:/Users/Administrator/output.mp4')
      body.appendChild(fileBtn)
      env.clickEl(fileBtn)
      const openCall = env.bridgeCalls.at(-1)
      assert.equal(openCall.type, 'openLocalLink')
      assert.equal(openCall.url, 'file:///C:/Users/Administrator/output.mp4')

      const webAnchor = env.doc.createElement('a')
      webAnchor.setAttribute('href', 'https://example.com/a*b')
      webAnchor.setAttribute('data-agy-supplier-ext-link', 'true')
      body.appendChild(webAnchor)
      env.clickEl(webAnchor)
      const webCall = env.bridgeCalls.at(-1)
      assert.equal(webCall.type, 'openLocalLink')
      assert.equal(webCall.url, 'https://example.com/a*b')

      // Partial unclosed markdown link mid-stream must not create a premature broken button
      // and must not trigger catastrophic regex backtracking on long file:// paths.
      await env.sendText('stream partial')
      const reqId2 = env.bridgeCalls.at(-1).requestId
      const t0 = performance.now()
      env.sandbox.__agySupplierHost.delta(
        reqId2,
        '目录：[修复后截图](file:///H:/Study/2026/电气图/plc_cabinet_studio/tools/_tmp/' + 'segment_'.repeat(30),
        'convA',
      )
      const elapsedMs = performance.now() - t0
      assert.ok(elapsedMs < 500, `unclosed long markdown link took too long: ${elapsedMs.toFixed(1)}ms`)
      const streamBodies = env.doc.querySelectorAll('.agy-supplier-body')
      assert.equal(streamBodies.at(-1).innerHTML.includes('data-agy-supplier-file-link'), false)
    } finally {
      env.cleanup()
    }
  })

  it('retains prior prompt, tool trace summary, and error status in context after interrupted or failed turns', async () => {
    const env = createHarness({
      seedLocalStorage: {
        'agySupplierHistory:convA': JSON.stringify([
          {
            id: 't_interrupted',
            prompt: '创建一个三维微缩场景',
            answer: '',
            error: '连接已中断或页面已刷新，请求未完成',
            nativeCountAtSend: 0,
            pending: false,
            tools: [
              { name: 'write_file', args: { path: 'src/scene.js' }, status: 'ok', summary: '写入 src/scene.js' },
              { name: 'run_command', args: { command: 'npm run build' }, status: 'ok', summary: 'exit=0' },
            ],
          },
          {
            id: 't_len_err',
            prompt: '继续完善材质',
            answer: '',
            error: '响应已达到长度限制，请继续提问或缩小请求范围。',
            nativeCountAtSend: 0,
            pending: false,
            tools: [],
          },
          {
            id: 't_empty_stopped',
            prompt: '取消的无输出消息',
            answer: '',
            stopped: true,
            nativeCountAtSend: 0,
            pending: false,
          },
        ]),
      },
    })
    try {
      pickFirstSupplierModel(env)
      await env.sendText('继续')
      const sent = env.bridgeCalls.at(-1).messages
      assert.deepEqual(sent.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user'])
      assert.equal(sent[0].content, '创建一个三维微缩场景')
      assert.match(sent[1].content, /write_file\(src\/scene\.js\)/)
      assert.match(sent[1].content, /run_command\(npm run build\)/)
      assert.match(sent[1].content, /连接已中断或页面已刷新/)
      assert.equal(sent[2].content, '继续完善材质')
      assert.match(sent[3].content, /响应已达到长度限制/)
      assert.equal(sent[4].content, '继续')
    } finally {
      env.cleanup()
    }
  })

  it('extracts Antigravity protobuf Uint8Array & file:// media attachments (Issue #16) and syncs SSH remote context (Issue #15)', async () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      pickFirstSupplierModel(env)
      // 1. Protobuf oneof payload: { case: 'inlineData', value: Uint8Array } with PNG header, no text prompt
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
      let mediaList = [
        { mimeType: 'image/png', payload: { case: 'inlineData', value: pngBytes } },
        { mimeType: 'image/png', uri: 'file:///C:/Users/dev/shot.png' },
      ]
      let cleared = false
      env.composer.__reactFiber$test.memoizedProps.value.inputBoxRef = {
        current: {
          getMediaAttachments: () => mediaList,
          setMediaAttachments: next => { mediaList = next; cleared = true },
        },
      }
      await env.sendText('')
      const req = env.bridgeCalls.find(c => c.type === 'complete')
      assert.ok(req, 'image-only protobuf upload should dispatch request')
      assert.equal(req.images.length, 1)
      assert.ok(req.images[0].startsWith('data:image/png;base64,'))
      assert.deepEqual(req.imageUris, ['file:///C:/Users/dev/shot.png'])
      assert.equal(cleared, true)

      // 2. SSH remote window title triggers SSH menu notice and syncs remoteHost to sidecar
      env.doc.title = 'my-project (SSH: ubuntu-24) - Antigravity'
      env.sandbox.__agySupplier.setCatalog([
        { id: 'p1', name: 'workbuddy', models: [{ ref: 'p1::glm-5.3', label: 'workbuddy / glm-5.3', provider: 'workbuddy', model: 'glm-5.3' }] },
      ])
      env.sandbox.__agySupplier.ping()
      const sshNote = env.panel.querySelector('[data-agy-supplier-ssh-note]')
      assert.ok(sshNote)
      assert.match(sshNote.textContent, /ubuntu-24/)
    } finally {
      env.cleanup()
    }
  })

  it('forwards metrics through __agySupplierHost.complete and renders speed, cache hit %, and context % in turn header', async () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      pickFirstSupplierModel(env)
      await env.sendText('测试遥测展示')
      const req = env.bridgeCalls.find(c => c.type === 'complete')
      assert.ok(req?.requestId)
      const ok = env.sandbox.__agySupplierHost.complete(req.requestId, '遥测回答', 'convA', '思考片段', {
        inputTokens: 268508,
        outputTokens: 4769,
        cachedTokens: 245632,
        reasoningTokens: 1400,
        contextTokens: 23035,
        contextWindow: 116000,
        contextPct: 19.9,
        cacheHitPct: 91.5,
        tokPerSec: 168.3,
        genMs: 28340,
      })
      assert.equal(ok, true)
      const meta = env.doc.querySelector('.agy-supplier-meta')
      assert.ok(meta)
      assert.match(meta.textContent, /168\.3 tok\/s/)
      assert.match(meta.textContent, /缓存 91\.5%/)
      assert.match(meta.textContent, /上下文 23\.0k\/116k \(19\.9%\)/)
    } finally {
      env.cleanup()
    }
  })

  it('renders internal worker overview section, live floating pill, and real-time conversation drawer', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      const ovPanel = env.doc.body.appendChild(env.doc.createElement('div'))
      ovPanel.setAttribute('data-testid', 'overview-panel')

      const now = Date.now()
      env.sandbox.__agySupplierHost.workerSessions([
        {
          sessionId: 'sa_worker1',
          ref: 'prov_a39a818a8c96::group/deepseek-v4-flash',
          role: '内部工人1',
          parentConversationId: 'convA',
          mode: 'read_only',
          status: 'running',
          currentTurn: 2,
          maxTurns: 10,
          lastTool: 'read_file',
          livePhase: '思考中 (42字)',
          metrics: { inputTokens: 12000, outputTokens: 800, cachedTokens: 9600, contextTokens: 12800, contextWindow: 128000, contextPct: 10.0, cacheHitPct: 80.0, tokPerSec: 125.4 },
          toolCalls: 1,
          filesModified: [],
          createdAt: now - 3000,
          updatedAt: now,
        },
        {
          sessionId: 'sa_other_conv',
          ref: 'prov_a39a818a8c96::auto/minimax-m4',
          role: '别的对话工人',
          parentConversationId: 'convOther',
          mode: 'read_only',
          status: 'completed',
          currentTurn: 1,
          maxTurns: 5,
          toolCalls: 1,
          filesModified: [],
          createdAt: now - 5000,
          updatedAt: now - 4000,
        },
      ])

      const ovBox = env.doc.querySelector('[data-agy-supplier-worker-overview]')
      assert.ok(ovBox, 'overview worker section should mount inside overview-panel')
      assert.match(ovBox.textContent, /内部工人 \(Supplier\)/)
      assert.match(ovBox.textContent, /内部工人1/)
      assert.equal(ovBox.textContent.includes('别的对话工人'), false, 'default current-conversation scope must hide finished workers from other conversations')

      const pill = env.doc.querySelector('[data-agy-supplier-worker-pill]')
      assert.ok(pill, 'live floating pill should appear when a worker is running')
      assert.match(pill.textContent, /1 运行中/)

      // Click worker row to open live conversation drawer
      const openBtn = ovBox.querySelector('[data-agy-supplier-worker-open="sa_worker1"]')
      assert.ok(openBtn)
      env.clickEl(openBtn)
      assert.ok(env.bridgeCalls.some(c => c.type === 'subscribeWorkerDetail' && c.sessionId === 'sa_worker1'))

      env.sandbox.__agySupplierHost.workerDetail({
        sessionId: 'sa_worker1',
        ref: 'prov_a39a818a8c96::group/deepseek-v4-flash',
        role: '内部工人1',
        parentConversationId: 'convA',
        cwd: 'H:\\Study\\2026\\AI Test',
        mode: 'read_only',
        status: 'running',
        currentTurn: 2,
        maxTurns: 10,
        metrics: { inputTokens: 12000, outputTokens: 800, cachedTokens: 9600, contextTokens: 12800, contextWindow: 128000, contextPct: 10.0, cacheHitPct: 80.0, tokPerSec: 125.4 },
        toolTrace: [{ turn: 1, tool: 'read_file', args: { path: 'README.md' }, ok: true, ms: 12, summary: 'read 4 lines' }],
        conversation: [
          { role: 'user', text: '请检查仓库结构' },
          { role: 'assistant', reasoning: '先读 README', toolCalls: [{ id: 'c1', name: 'read_file', args: '{"path":"README.md"}' }] },
          { role: 'tool', name: 'read_file', output: '# Hello' },
        ],
        live: {
          turn: 2,
          phase: 'responding',
          thinking: '正在总结结果',
          text: '**实时回复内容**',
          activeTools: [],
        },
        createdAt: now - 3000,
        updatedAt: now,
      }, 'sa_worker1')

      const drawer = env.doc.querySelector('[data-agy-supplier-worker-drawer]')
      assert.ok(drawer, 'worker conversation drawer should render')
      assert.match(drawer.textContent, /当前对话 \(1\/2\)/)
      assert.match(drawer.textContent, /速度 125\.4 tok\/s/)
      assert.match(drawer.textContent, /缓存 80\.0%/)
      assert.match(drawer.textContent, /上下文 12\.8k\/128k \(10\.0%\)/)
      assert.match(drawer.textContent, /请检查仓库结构/)
      assert.match(drawer.textContent, /先读 README/)
      assert.match(drawer.textContent, /read_file/)
      assert.match(drawer.textContent, /正在总结结果/)
      assert.match(drawer.querySelector('.agy-supplier-body').innerHTML, /<strong>实时回复内容<\/strong>/)

      // Toggle scope to 'all' reveals worker from other conversation
      const scopeBtn = drawer.querySelector('[data-agy-supplier-wd-scope="all"]')
      assert.ok(scopeBtn)
      env.clickEl(scopeBtn)
      assert.match(drawer.textContent, /别的对话工人/)
      assert.match(drawer.textContent, /全部会话 \(2\)/)

      // Completed worker with fileDiffs + worktree supports colored Diff cards, 预检 Diff, follow-up 追问, and auto-open toggle
      env.sandbox.__agySupplierHost.workerDetail({
        sessionId: 'sa_worker1',
        kind: 'agent',
        ref: 'prov_a39a818a8c96::group/deepseek-v4-flash',
        role: '内部工人1',
        parentConversationId: 'convA',
        cwd: 'H:\\Study\\2026\\AI Test',
        mode: 'workspace_write',
        status: 'completed',
        currentTurn: 2,
        maxTurns: 10,
        fileDiffs: [{ path: 'src/a.js', added: 1, removed: 1, preview: '@@ -1 +1 @@\n-old\n+new' }],
        worktree: { worktreePath: 'H:\\wt\\sa_worker1', status: 'active' },
        conversation: [{ role: 'user', text: 'edit a.js' }, { role: 'assistant', text: 'done' }],
        createdAt: now - 3000,
        updatedAt: now + 500,
      }, 'sa_worker1')

      assert.match(drawer.textContent, /变更 Diff · src\/a\.js/)
      assert.ok(drawer.querySelector('.agy-sup-w-diff-line[data-kind="add"]'))
      assert.ok(drawer.querySelector('.agy-sup-w-diff-line[data-kind="del"]'))

      const preBtn = drawer.querySelector('[data-agy-supplier-wd-preview="sa_worker1"]')
      assert.ok(preBtn)
      env.clickEl(preBtn)
      assert.ok(env.bridgeCalls.some(c => c.type === 'previewWorkerWorktree' && c.sessionId === 'sa_worker1'))
      env.sandbox.__agySupplierHost.workerPatchPreview('sa_worker1', {
        ok: true, canApply: true, filesChanged: ['M\tsrc/a.js'], patchPreview: 'diff --git a/src/a.js b/src/a.js\n+new line',
      })
      assert.match(drawer.textContent, /Worktree 预检通过/)

      const followInput = drawer.querySelector('.agy-sup-wd-input')
      assert.ok(followInput)
      followInput.value = '再补充一个单元测试'
      const sendFollowBtn = drawer.querySelector('[data-agy-supplier-wd-send="sa_worker1"]')
      assert.ok(sendFollowBtn)
      env.clickEl(sendFollowBtn)
      assert.ok(env.bridgeCalls.some(c => c.type === 'continueWorker' && c.sessionId === 'sa_worker1' && c.prompt === '再补充一个单元测试'))

      // Auto-open toggle & Overview clear button
      const autoBtn = drawer.querySelector('[data-agy-supplier-wd-autoopen]')
      assert.ok(autoBtn)
      env.clickEl(autoBtn)
      assert.ok(env.bridgeCalls.some(c => c.type === 'setMixConfig' && c.autoOpenWorkerDrawer === true))

      // Close drawer via close button
      const closeBtn = drawer.querySelector('[data-agy-supplier-wd-close]')
      assert.ok(closeBtn)
      env.clickEl(closeBtn)
      assert.equal(env.doc.querySelector('[data-agy-supplier-worker-drawer]'), null)
      assert.ok(env.bridgeCalls.some(c => c.type === 'subscribeWorkerDetail' && c.sessionId === ''))

      // New running worker auto-opens drawer when autoOpenWorkerDrawer is enabled
      env.sandbox.__agySupplierHost.workerSessions([
        {
          sessionId: 'sa_auto_new',
          ref: 'prov_a39a818a8c96::group/deepseek-v4-flash',
          role: '自动弹出测试',
          parentConversationId: 'convA',
          mode: 'read_only',
          status: 'running',
          currentTurn: 1,
          maxTurns: 5,
          createdAt: now + 1000,
          updatedAt: now + 1000,
        },
      ])
      assert.ok(env.doc.querySelector('[data-agy-supplier-worker-drawer]'), 'autoOpenWorkerDrawer should open drawer on newly running worker')
      assert.ok(env.bridgeCalls.some(c => c.type === 'subscribeWorkerDetail' && c.sessionId === 'sa_auto_new'))
    } finally {
      env.cleanup()
    }
  })

  it('toggles teamworkMix switch in model menu, updates green dot, and persists explicit true/false', () => {
    const env = createHarness()
    try {
      const twToggle = env.panel.querySelector('[data-agy-supplier-mix-toggle="teamworkMix"]')
      assert.ok(twToggle, 'teamworkMix switch should render in model selector menu')
      assert.equal(twToggle.getAttribute('aria-checked'), 'false')
      assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)

      env.clickEl(twToggle)
      assert.equal(env.sandbox.__agySupplier.state().mixConfig.teamworkMix, true)
      assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), 'true')
      assert.equal(env.bridgeCalls.at(-1).teamworkMix, true)

      env.clickEl(env.panel.querySelector('[data-agy-supplier-mix-toggle="teamworkMix"]'))
      assert.equal(Boolean(env.sandbox.__agySupplier.state().mixConfig.teamworkMix), false)
      assert.equal(env.trigger.getAttribute('data-agy-supplier-mix-on'), null)
      assert.equal(env.bridgeCalls.at(-1).teamworkMix, false)
    } finally {
      env.cleanup()
    }
  })

  it('renders live context ring and tok/s speed in composer toolbar for supplier models and hides on native switch', () => {
    const env = createHarness()
    try {
      pickFirstSupplierModel(env)
      const convId = env.sandbox.__agySupplier.state().conversationId
      env.sandbox.__agySupplierHost.metrics('req-live-1', convId, {
        inputTokens: 810000,
        outputTokens: 9000,
        cachedTokens: 600000,
        contextTokens: 819000,
        contextWindow: 1000000,
        contextPct: 81.9,
        cacheHitPct: 74.1,
        tokPerSec: 136.7,
      })
      const tel = env.doc.querySelector('[data-agy-supplier-telemetry]')
      assert.ok(tel, 'composer telemetry widget should render next to supplier model trigger')
      assert.match(tel.textContent, /81\.9%/)
      assert.match(tel.textContent, /136\.7 tok\/s/)
      assert.equal(tel.querySelector('.agy-sup-tel-ctx')?.getAttribute('data-level'), 'warn')
      assert.match(tel.title, /819k\/1M/)

      // Switching back to native model removes telemetry widget so it never collides with native indicator
      env.sandbox.__agySupplier.clearSelection?.()
      env.sandbox.__agySupplier.dispose()
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry]'), null)
    } finally {
      env.cleanup()
    }
  })

  it('opens clickable context window and session stats popovers from composer telemetry and closes on toggle/Escape/dispose', () => {
    const env = createHarness()
    try {
      pickFirstSupplierModel(env)
      const convId = env.sandbox.__agySupplier.state().conversationId
      env.sandbox.__agySupplierHost.metrics('req-pop-1', convId, {
        model: 'group/deepseek-v4-flash',
        inputTokens: 150000,
        outputTokens: 4000,
        cachedTokens: 120000,
        reasoningTokens: 1200,
        lastInputTokens: 150000,
        lastOutputTokens: 4000,
        lastCachedTokens: 120000,
        lastReasoningTokens: 1200,
        contextTokens: 154000,
        contextWindow: 1000000,
        contextPct: 15.4,
        cacheHitPct: 80.0,
        tokPerSec: 185.2,
        genMs: 21600,
        modelMs: 23400,
        toolMs: 4200,
        ttftMs: 1800,
        steps: 3,
      })

      const ctxBtn = env.doc.querySelector('[data-agy-supplier-tel-btn="context"]')
      const spdBtn = env.doc.querySelector('[data-agy-supplier-tel-btn="stats"]')
      assert.ok(ctxBtn && ctxBtn.tagName === 'BUTTON', 'context indicator should be a button')
      assert.ok(spdBtn && spdBtn.tagName === 'BUTTON', 'speed indicator should be a button')

      // Click context button -> opens context window dialog
      env.clickEl(ctxBtn)
      let portal = env.doc.querySelector('[data-agy-supplier-telemetry-portal="context"]')
      assert.ok(portal, 'context popover should open on click')
      assert.match(portal.textContent, /上下文窗口/)
      assert.match(portal.textContent, /已使用 15\.4%/)
      assert.match(portal.textContent, /缓存复用上下文/)
      assert.match(portal.textContent, /本步新增输入/)
      assert.equal(ctxBtn.getAttribute('aria-expanded'), 'true')

      // Repeated tick() / streaming metrics() must reuse buttons and portal DOM nodes in place (no flicker / lost click)
      env.sandbox.__agySupplier.ping()
      assert.equal(env.doc.querySelector('[data-agy-supplier-tel-btn="context"]'), ctxBtn)
      assert.equal(env.doc.querySelector('[data-agy-supplier-tel-btn="stats"]'), spdBtn)
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal="context"]'), portal)
      const firstPortalChild = portal.children[0]
      env.sandbox.__agySupplier.ping()
      assert.equal(portal.children[0], firstPortalChild, 'unchanged popover content should not rebuild children')

      env.sandbox.__agySupplierHost.metrics('req-pop-1', convId, {
        model: 'group/deepseek-v4-flash',
        inputTokens: 160000,
        outputTokens: 6000,
        cachedTokens: 130000,
        reasoningTokens: 1500,
        lastInputTokens: 160000,
        lastOutputTokens: 6000,
        lastCachedTokens: 130000,
        lastReasoningTokens: 1500,
        contextTokens: 166000,
        contextWindow: 1000000,
        contextPct: 16.6,
        cacheHitPct: 81.3,
        tokPerSec: 192.4,
        genMs: 22000,
        modelMs: 24000,
        toolMs: 4200,
        ttftMs: 1800,
        steps: 4,
      })
      assert.equal(env.doc.querySelector('[data-agy-supplier-tel-btn="context"]'), ctxBtn, 'ctx button must survive streaming metrics update')
      assert.equal(env.doc.querySelector('[data-agy-supplier-tel-btn="stats"]'), spdBtn, 'spd button must survive streaming metrics update')
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal="context"]'), portal, 'portal element must be reused in place on update')
      assert.match(portal.textContent, /已使用 16\.6%/)
      assert.match(ctxBtn.textContent, /16\.6%/)
      assert.match(spdBtn.textContent, /192\.4 tok\/s/)

      // Clicking a bare Text node inside the button should still toggle properly
      const textTarget = { nodeType: 3, parentElement: ctxBtn }
      env.listeners.win.find(l => l.type === 'click').fn({
        target: textTarget, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {},
      })
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal]'), null)
      assert.equal(ctxBtn.getAttribute('aria-expanded'), 'false')

      // Click speed button -> switches directly to session stats dialog
      env.clickEl(spdBtn)
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal="context"]'), null)
      portal = env.doc.querySelector('[data-agy-supplier-telemetry-portal="stats"]')
      assert.ok(portal, 'stats popover should open on click')
      assert.match(portal.textContent, /会话统计/)
      assert.match(portal.textContent, /group\/deepseek-v4-flash/)
      assert.match(portal.textContent, /192\.4 tok\/s/)
      assert.match(portal.textContent, /81\.3%/)
      assert.match(portal.textContent, /模型用时/)
      assert.match(portal.textContent, /工具用时/)
      assert.match(portal.textContent, /首 Token 延迟/)

      // Clicking the active button again closes it
      env.clickEl(spdBtn)
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal]'), null)
      assert.equal(spdBtn.getAttribute('aria-expanded'), 'false')

      // If the active metric disappears while its popover is open, popover closes cleanly
      env.clickEl(spdBtn)
      assert.ok(env.doc.querySelector('[data-agy-supplier-telemetry-portal="stats"]'))
      env.sandbox.__agySupplierHost.metrics('req-pop-1', convId, {
        model: 'group/deepseek-v4-flash',
        contextTokens: 166000,
        contextWindow: 1000000,
        contextPct: 16.6,
        tokPerSec: 0,
      })
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal]'), null)

      // Re-open and close with Escape
      env.clickEl(ctxBtn)
      assert.ok(env.doc.querySelector('[data-agy-supplier-telemetry-portal="context"]'))
      env.listeners.doc.find(l => l.type === 'keydown').fn({
        key: 'Escape', target: env.doc.body, preventDefault() {}, stopImmediatePropagation() {},
      })
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal]'), null)

      env.sandbox.__agySupplier.dispose()
      assert.equal(env.doc.querySelector('[data-agy-supplier-telemetry-portal]'), null)
    } finally {
      env.cleanup()
    }
  })

  it('prefers fiber.createConversation and sidecar CreateConversation for project-bound landing chats', async () => {
    const env = createHarness({ initialPath: '/' })
    try {
      env.doc.querySelector('[data-testid="conversation-view"]')?.remove()
      const createdReqs = []
      const navArgs = []
      const storeState = {
        newConvoResourceSelector: {
          isMagicWorkspaceSelected: false,
          lastSelectedProjectId: 'proj-20',
          lastLocalSelection: { kind: 'project', id: 'proj-20' },
        },
        sidebarProjects: {
          projects: [{ id: 'proj-20', name: 'Proj20', folderUris: ['file:///h%3A/Study/2026/AI%20Test'] }],
        },
      }
      env.composer.__reactFiber$test = {
        tag: 10,
        memoizedProps: {
          value: {
            store: { getState: () => storeState },
            createConversation: async req => {
              createdReqs.push(req)
              return { conversation: { id: 'conv-server-proj-20', metadata: { projectId: req.projectId } } }
            },
            startCascade: async () => { throw new Error('startCascade should not be called when createConversation succeeds') },
            sendUserCascadeMessage: async () => {},
            getCascadeTrajectory: async () => ({ trajectory: { steps: [] } }),
            navigate: async args => {
              navArgs.push(args)
              env.location.pathname = args.to
              const newView = env.doc.createElement('div')
              newView.setAttribute('data-testid', 'conversation-view')
              env.doc.body.appendChild(newView)
            },
            buildRouteTree: () => {},
          },
        },
        return: null,
      }
      env.trigger.setAttribute('aria-expanded', 'false')
      pickFirstSupplierModel(env)
      const sendBtn = env.composer.appendChild(env.doc.createElement('button'))
      sendBtn.setAttribute('aria-label', 'Send message')
      env.editor.textContent = 'test project createConversation'
      env.clickEl(sendBtn)
      await new Promise(resolve => setTimeout(resolve, 400))

      assert.equal(createdReqs.length, 1)
      assert.equal(createdReqs[0].projectId, 'proj-20')
      assert.equal(navArgs[0].to, '/c/conv-server-proj-20')
      assert.equal(env.sandbox.__agySupplier.state().lastLandingCreate?.method, 'fiber.createConversation')
      assert.equal(env.bridgeCalls.at(-1)?.conversationId, 'conv-server-proj-20')
    } finally {
      env.cleanup()
    }
  })

  it('reuses worker overview rows, pill button, and drawer tabs in place across streaming updates without rebuilding DOM', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      const ovPanel = env.doc.body.appendChild(env.doc.createElement('div'))
      ovPanel.setAttribute('data-testid', 'overview-panel')
      const now = Date.now()
      const makeList = (phase1, phase2, status2 = 'running') => [
        {
          sessionId: 'sa_w1',
          ref: 'prov_a::group/deepseek-v4-flash',
          role: '工人1',
          parentConversationId: 'convA',
          mode: 'read_only',
          status: 'running',
          currentTurn: 1,
          maxTurns: -1,
          livePhase: phase1,
          toolCalls: 0,
          filesModified: [],
          createdAt: now - 5000,
          updatedAt: now - 1000,
        },
        {
          sessionId: 'sa_w2',
          ref: 'prov_a::auto/minimax-m4',
          role: '工人2',
          parentConversationId: 'convA',
          mode: 'read_only',
          status: status2,
          currentTurn: 2,
          maxTurns: -1,
          livePhase: phase2,
          toolCalls: 1,
          filesModified: [],
          createdAt: now - 4000,
          updatedAt: now,
        },
      ]

      env.sandbox.__agySupplierHost.workerSessions(makeList('思考中 (100字)', '思考中 (200字)'))
      const ovBox = env.doc.querySelector('[data-agy-supplier-worker-overview]')
      const row1Before = ovBox.querySelector('[data-agy-supplier-worker-open="sa_w1"]')
      const row2Before = ovBox.querySelector('[data-agy-supplier-worker-open="sa_w2"]')
      const pillBtnBefore = env.doc.querySelector('[data-agy-supplier-worker-pill] .agy-sup-wp-main')
      assert.ok(row1Before && row2Before && pillBtnBefore)

      // Streaming tick updates text in place without replacing DOM nodes
      env.sandbox.__agySupplierHost.workerSessions(makeList('思考中 (16006字)', '回复中 (480字)'))
      const row1After = ovBox.querySelector('[data-agy-supplier-worker-open="sa_w1"]')
      const row2After = ovBox.querySelector('[data-agy-supplier-worker-open="sa_w2"]')
      const pillBtnAfter = env.doc.querySelector('[data-agy-supplier-worker-pill] .agy-sup-wp-main')
      assert.strictEqual(row1After, row1Before, 'overview row 1 button must be reused in place')
      assert.strictEqual(row2After, row2Before, 'overview row 2 button must be reused in place')
      assert.strictEqual(pillBtnAfter, pillBtnBefore, 'floating pill main button must be reused in place')
      assert.match(row1After.querySelector('.agy-sup-wo-sub').textContent, /16006字/)
      assert.match(row2After.querySelector('.agy-sup-wo-sub').textContent, /480字/)

      // Open drawer on sa_w1 and verify tabs & active body survive background worker ticks
      env.clickEl(row1After)
      env.sandbox.__agySupplierHost.workerDetail({
        sessionId: 'sa_w1',
        ref: 'prov_a::group/deepseek-v4-flash',
        role: '工人1',
        parentConversationId: 'convA',
        mode: 'read_only',
        status: 'running',
        currentTurn: 1,
        maxTurns: -1,
        conversation: [{ role: 'user', text: '任务1' }],
        live: { turn: 1, phase: 'thinking', thinking: '思考片段', text: '' },
        createdAt: now - 5000,
        updatedAt: now,
      }, 'sa_w1')

      const drawer = env.doc.querySelector('[data-agy-supplier-worker-drawer]')
      const tab1Before = drawer.querySelector('[data-agy-supplier-worker-tab="sa_w1"]')
      const tab2Before = drawer.querySelector('[data-agy-supplier-worker-tab="sa_w2"]')
      const bodyBefore = drawer.querySelector('.agy-sup-wd-body')
      assert.ok(tab1Before && tab2Before && bodyBefore)

      // Background worker 2 finishes while drawer is viewing worker 1
      env.sandbox.__agySupplierHost.workerSessions(makeList('思考中 (16006字)', '', 'completed'))
      const tab1After = drawer.querySelector('[data-agy-supplier-worker-tab="sa_w1"]')
      const tab2After = drawer.querySelector('[data-agy-supplier-worker-tab="sa_w2"]')
      const bodyAfter = drawer.querySelector('.agy-sup-wd-body')
      assert.strictEqual(tab1After, tab1Before, 'drawer tab 1 must be reused in place')
      assert.strictEqual(tab2After, tab2Before, 'drawer tab 2 must be reused in place')
      assert.strictEqual(tab2After.querySelector('.agy-sup-w-dot').getAttribute('data-status'), 'completed')
      assert.strictEqual(bodyAfter, bodyBefore, 'active worker drawer body must not rebuild when only another worker ticks')
    } finally {
      env.cleanup()
    }
  })

  it('displays worker reasoning effort alongside speed and context in overview rows and worker drawer metrics bar', () => {
    const env = createHarness({ preferredLocale: 'zh-CN' })
    try {
      const ovPanel = env.doc.body.appendChild(env.doc.createElement('div'))
      ovPanel.setAttribute('data-testid', 'overview-panel')
      const now = Date.now()
      env.sandbox.__agySupplierHost.workerSessions([
        {
          sessionId: 'sa_eff_hi',
          kind: 'agent',
          ref: 'prov_a::auto/kimi-k3.2-flash',
          role: '便利店工人',
          reasoningEffort: 'high',
          parentConversationId: 'convA',
          status: 'completed',
          currentTurn: 12,
          maxTurns: 90,
          metrics: { tokPerSec: 120.4, contextTokens: 150000, contextWindow: 1000000, contextPct: 15.0 },
          toolCalls: 20,
          filesModified: ['src/store.js'],
          createdAt: now - 8000,
          updatedAt: now - 1000,
        },
        {
          sessionId: 'sa_eff_med',
          kind: 'agent',
          ref: 'prov_a::auto/kimi-k3.2-flash',
          role: '设施工人',
          reasoningEffort: 'medium',
          parentConversationId: 'convA',
          status: 'running',
          currentTurn: 5,
          maxTurns: 80,
          livePhase: '思考中 (500字)',
          metrics: { tokPerSec: 98.0, contextTokens: 80000, contextWindow: 1000000, contextPct: 8.0 },
          toolCalls: 8,
          filesModified: [],
          createdAt: now - 4000,
          updatedAt: now,
        },
      ])

      const ovBox = env.doc.querySelector('[data-agy-supplier-worker-overview]')
      const rowHi = ovBox.querySelector('[data-agy-supplier-worker-open="sa_eff_hi"]')
      const rowMed = ovBox.querySelector('[data-agy-supplier-worker-open="sa_eff_med"]')
      assert.match(rowHi.querySelector('.agy-sup-wo-sub').textContent, /思考 高/)
      assert.match(rowHi.querySelector('.agy-sup-wo-sub').textContent, /120 tok\/s/)
      assert.match(rowMed.querySelector('.agy-sup-wo-sub').textContent, /思考 中/)

      env.clickEl(rowHi)
      env.sandbox.__agySupplierHost.workerDetail({
        sessionId: 'sa_eff_hi',
        ref: 'prov_a::auto/kimi-k3.2-flash',
        role: '便利店工人',
        reasoningEffort: 'high',
        parentConversationId: 'convA',
        mode: 'workspace_write',
        status: 'completed',
        currentTurn: 12,
        maxTurns: 90,
        metrics: { tokPerSec: 120.4, contextTokens: 150000, contextWindow: 1000000, contextPct: 15.0 },
        conversation: [{ role: 'user', text: '写 store.js' }],
        createdAt: now - 8000,
        updatedAt: now - 1000,
      }, 'sa_eff_hi')

      const metricsBar = env.doc.querySelector('[data-agy-supplier-wd-metrics]')
      assert.ok(metricsBar, 'drawer metrics bar should render')
      const chips = [...metricsBar.querySelectorAll('.agy-sup-wd-metric')].map(el => el.textContent)
      assert.equal(chips[0], '思考 高')
      assert.ok(chips.some(c => c.includes('120.4 tok/s')))
      assert.ok(chips.some(c => c.includes('15.0%')))
    } finally {
      env.cleanup()
    }
  })

  it('exposes getRunningConversations, broadcasts agy-supplier:running-change across local/remote/workers, and stops via stopConversation', async () => {
    const env = createHarness({ initialPath: '/c/conv_local', preferredLocale: 'zh-CN' })
    try {
      const dispatched = []
      env.sandbox.CustomEvent = class FakeCustomEvent {
        constructor(type, init) { this.type = type; this.detail = init?.detail }
      }
      env.sandbox.dispatchEvent = ev => { dispatched.push(ev); return true }

      assert.deepEqual(JSON.parse(JSON.stringify(env.sandbox.__agySupplier.getRunningConversations())), [])

      // 1. Cross-window remote runningDirect + running background workers on another conv
      const now = Date.now()
      env.sandbox.__agySupplierHost.runningDirect([{ id: 'conv_remote', startedAt: now - 2000, label: 'p1::glm-5.3', count: 1 }])
      env.sandbox.__agySupplierHost.workerSessions([
        { sessionId: 'sa_w1', role: 'Worker 1', parentConversationId: 'conv_worker', status: 'running', createdAt: now - 1000 },
        { sessionId: 'sa_w2', role: 'Worker 2', parentConversationId: 'conv_worker', status: 'running', createdAt: now - 500 },
        { sessionId: 'sa_w3', role: 'Done', parentConversationId: 'conv_done', status: 'completed', createdAt: now - 3000 },
      ])

      const running = env.sandbox.__agySupplier.getRunningConversations()
      const byId = new Map(running.map(x => [x.id, x]))
      assert.equal(byId.has('conv_remote'), true)
      assert.equal(byId.get('conv_worker')?.activeSubagents, 2)
      assert.equal(byId.has('conv_done'), false)
      assert.ok(dispatched.some(e => e.type === 'agy-supplier:running-change'))

      // 2. stopConversation on a remote running conversation sends abortConversation over bridge
      const stoppedRemote = env.sandbox.__agySupplier.stopConversation('conv_remote')
      assert.equal(stoppedRemote, true)
      assert.ok(env.allBridgeCalls.some(m => m.type === 'abortConversation' && m.conversationId === 'conv_remote'))

      // 3. Clearing remote & workers empties getRunningConversations and notifies again
      env.sandbox.__agySupplierHost.runningDirect([])
      env.sandbox.__agySupplierHost.workerSessions([])
      assert.deepEqual(JSON.parse(JSON.stringify(env.sandbox.__agySupplier.getRunningConversations())), [])
      assert.equal(env.sandbox.__agySupplier.stopConversation('conv_unknown'), false)
    } finally {
      env.cleanup()
    }
  })

  it('allows up to 5 concurrent supplier requests across conversations and blocks the 6th until one completes', async () => {
    const env = createHarness({ initialPath: '/c/conv1', preferredLocale: 'zh-CN' })
    try {
      for (let i = 1; i <= 5; i++) {
        if (i > 1) {
          env.location.pathname = `/c/conv${i}`
          env.listeners.win.find(l => l.type === 'popstate').fn()
        }
        pickFirstSupplierModel(env)
        await env.sendText(`prompt ${i}`)
      }
      assert.equal(env.bridgeCalls.length, 5)
      assert.equal(env.sandbox.__agySupplier.state().pending.length, 5)

      // 6th concurrent request should be blocked with status banner
      env.location.pathname = '/c/conv6'
      env.listeners.win.find(l => l.type === 'popstate').fn()
      pickFirstSupplierModel(env)
      await env.sendText('prompt 6')
      assert.equal(env.bridgeCalls.length, 5)
      assert.match(env.doc.querySelector('[data-agy-supplier-status]')?.textContent || '', /已有多个进行中的外接请求/)

      // Completing one request frees a slot for conv6
      const firstReq = env.bridgeCalls[0]
      assert.equal(env.sandbox.__agySupplierHost.complete(firstReq.requestId, 'done 1', 'conv1'), true)
      assert.equal(env.sandbox.__agySupplier.state().pending.length, 4)

      await env.sendText('prompt 6 retry')
      assert.equal(env.bridgeCalls.length, 6)
      assert.equal(env.sandbox.__agySupplier.state().pending.length, 5)
    } finally {
      env.cleanup()
    }
  })

  it('renders pause-and-summarize button and cumulative token chips in worker drawer and overview row', () => {
    const env = createHarness({ initialPath: '/c/convTok', preferredLocale: 'zh-CN' })
    try {
      const ovPanel = env.doc.body.appendChild(env.doc.createElement('div'))
      ovPanel.setAttribute('data-testid', 'overview-panel')
      const now = Date.now()
      env.sandbox.__agySupplierHost.workerSessions([
        {
          sessionId: 'sa_tok_run',
          kind: 'agent',
          ref: 'prov_a::auto/kimi-k3.2-flash',
          role: '高级工人2号',
          reasoningEffort: 'high',
          parentConversationId: 'convTok',
          status: 'running',
          currentTurn: 40,
          maxTurns: -1,
          livePhase: '思考中 (12000字)',
          metrics: { tokPerSec: 130.0, contextTokens: 670000, contextWindow: 1000000, contextPct: 67.0, inputTokens: 115000000, outputTokens: 504000 },
          toolCalls: 120,
          filesModified: [],
          createdAt: now - 60000,
          updatedAt: now,
        },
      ])

      const ovBox = env.doc.querySelector('[data-agy-supplier-worker-overview]')
      const row = ovBox.querySelector('[data-agy-supplier-worker-open="sa_tok_run"]')
      assert.match(row.querySelector('.agy-sup-wo-sub').textContent, /累115\.0M/)

      env.clickEl(row)
      env.sandbox.__agySupplierHost.workerDetail({
        sessionId: 'sa_tok_run',
        ref: 'prov_a::auto/kimi-k3.2-flash',
        role: '高级工人2号',
        reasoningEffort: 'high',
        parentConversationId: 'convTok',
        mode: 'read_only',
        status: 'running',
        currentTurn: 40,
        maxTurns: -1,
        metrics: { tokPerSec: 130.0, contextTokens: 670000, contextWindow: 1000000, contextPct: 67.0, inputTokens: 115000000, outputTokens: 504000 },
        conversation: [{ role: 'user', text: '审查联锁' }],
        createdAt: now - 60000,
        updatedAt: now,
      }, 'sa_tok_run')

      const metricsBar = env.doc.querySelector('[data-agy-supplier-wd-metrics]')
      const chips = [...metricsBar.querySelectorAll('.agy-sup-wd-metric')]
      const totChip = chips.find(el => el.textContent.includes('累计 115.0M入/504k出'))
      assert.ok(totChip, 'drawer should display cumulative input/output token chip alongside context')
      assert.equal(totChip.getAttribute('data-tone'), 'warn')

      const pauseBtn = env.doc.querySelector('[data-agy-supplier-wd-pause-summary="sa_tok_run"]')
      assert.ok(pauseBtn, 'running worker drawer should expose pause-and-summarize button')
      assert.equal(pauseBtn.textContent, '暂停并总结')

      env.clickEl(pauseBtn)
      assert.equal(pauseBtn.disabled, true)
      assert.equal(pauseBtn.textContent, '总结中…')
      assert.ok(env.allBridgeCalls.some(m => m.type === 'pauseAndSummarizeWorker' && m.sessionId === 'sa_tok_run'))

      // Waiting-advisor state displays escalation card and advisor usage badge
      env.sandbox.__agySupplierHost.workerDetail({
        sessionId: 'sa_tok_run',
        ref: 'prov_a::auto/kimi-k3.2-flash',
        role: '高级工人2号',
        parentConversationId: 'convTok',
        mode: 'read_only',
        status: 'waiting_advisor',
        currentTurn: 41,
        maxTurns: -1,
        advisorRef: 'prov_a::codex/gpt-6.2-sol',
        advisorUses: 2,
        advisorMaxUses: 3,
        advisorRequest: { question: '请确认联锁门控是否允许旁路？', options: ['不允许', '仅测试模式允许'], urgency: 'decision', requestedAt: now + 100 },
        metrics: { tokPerSec: 130.0, contextTokens: 670000, contextWindow: 1000000, contextPct: 67.0, inputTokens: 115000000, outputTokens: 504000 },
        conversation: [{ role: 'user', text: '审查联锁' }],
        createdAt: now - 60000,
        updatedAt: now + 100,
      }, 'sa_tok_run')

      const advCard = env.doc.querySelector('[data-agy-supplier-advisor-request]')
      assert.ok(advCard, 'drawer should render advisor escalation banner when waiting_advisor')
      assert.match(advCard.textContent, /请确认联锁门控是否允许旁路/)
      const chips2 = [...env.doc.querySelector('[data-agy-supplier-wd-metrics]').querySelectorAll('.agy-sup-wd-metric')].map(el => el.textContent)
      assert.ok(chips2.some(c => c.includes('顾问 2/3')))

      // Delegation / handoff request renders structured proposedSubtasks list
      env.sandbox.__agySupplierHost.workerDetail({
        sessionId: 'sa_tok_run',
        ref: 'prov_a::auto/kimi-k3.2-flash',
        role: '高级工人2号',
        parentConversationId: 'convTok',
        mode: 'workspace_write',
        status: 'waiting_advisor',
        currentTurn: 42,
        maxTurns: -1,
        advisorRef: 'prov_a::codex/gpt-6.2-sol',
        advisorUses: 2,
        advisorMaxUses: 3,
        advisorRequest: {
          question: '已完成前 2 个模块，申请由干净上下文新工人接力剩余部分',
          urgency: 'delegate',
          delegateMode: 'handoff',
          proposedSubtasks: [
            { role: '剩余 VI 接力工人', mode: 'workspace_write', files: ['UI_Format.vi', 'UI_Gates.vi'], task: '修复剩余 2 个 VI', reason: '清空上下文历史' },
          ],
          requestedAt: now + 200,
        },
        metrics: { tokPerSec: 130.0, contextTokens: 670000, contextWindow: 1000000, contextPct: 67.0, inputTokens: 115000000, outputTokens: 504000 },
        conversation: [{ role: 'user', text: '审查联锁' }],
        createdAt: now - 60000,
        updatedAt: now + 200,
      }, 'sa_tok_run')

      const delCard = env.doc.querySelector('[data-agy-supplier-delegate-request]')
      assert.ok(delCard, 'drawer should render delegation request banner with proposedSubtasks')
      assert.match(delCard.textContent, /串行接力/)
      assert.match(delCard.textContent, /建议拆分子任务/)
      assert.match(delCard.textContent, /剩余 VI 接力工人/)
      assert.match(delCard.textContent, /UI_Format\.vi, UI_Gates\.vi/)
    } finally {
      env.cleanup()
    }
  })
})
