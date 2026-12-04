/**
 * Smoke test for the Client half.
 *
 * `client.js` is a browser bundle, so this file supplies the two things the page
 * would: `window.__ModuleLoader__` and React. The mini React below is deliberately
 * small — it renders a tree once per pass, keeps hook slots by position, and lets
 * a test call a button's `onClick`. That is enough to prove the bundle registers,
 * both components render without throwing, and each action calls the Host route
 * with the expected method, header, and body.
 *
 * Run: node tests/client.smoke.mjs
 */

import assert from 'node:assert/strict'

const registrations = []
globalThis.window = {
  __ModuleLoader__: {
    load(registration) {
      registrations.push(registration)
    },
  },
}

await import('../client.js')
assert.equal(registrations.length, 1, 'the bundle registers exactly one module')

// --- a very small React ----------------------------------------------------
const hookSlots = new Map()
let hookKey = ''
let hookIndex = 0
const pendingEffects = []

/**
 * Create one element, mirroring React's children folding.
 * @param type - tag string or component.
 * @param props - element props.
 * @param children - child nodes.
 * @returns element descriptor.
 */
function createElement(type, props, ...children) {
  const merged = { ...(props ?? {}) }
  if (children.length > 0) merged.children = children.length === 1 ? children[0] : children
  return { type, props: merged }
}

/** Read (or create) the hook slot array for one component instance. */
function slotsFor(key) {
  let slots = hookSlots.get(key)
  if (slots === undefined) {
    slots = []
    hookSlots.set(key, slots)
  }
  return slots
}

function useState(initial) {
  const slots = slotsFor(hookKey)
  const index = hookIndex++
  if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
  const setter = next => {
    slots[index] = typeof next === 'function' ? next(slots[index]) : next
  }
  return [slots[index], setter]
}

function useRef(initial) {
  const slots = slotsFor(hookKey)
  const index = hookIndex++
  if (!(index in slots)) slots[index] = { current: initial }
  return slots[index]
}

function useEffect(effect) {
  const slots = slotsFor(hookKey)
  const index = hookIndex++
  if (!(index in slots)) {
    slots[index] = effect
    pendingEffects.push(effect)
  }
}

function useCallback(callback) {
  hookIndex += 1
  return callback
}

const React = { createElement, useState, useRef, useEffect, useCallback }

/**
 * Render one node tree into a plain descriptor tree.
 * @param node - element, array, or text.
 * @param key - stable instance path.
 * @returns rendered tree.
 */
function render(node, key = 'root') {
  if (node === null || node === undefined || node === false || node === true) return null
  if (Array.isArray(node)) return node.map((child, index) => render(child, `${key}.${index}`))
  if (typeof node === 'string' || typeof node === 'number') return { text: String(node) }
  const { type, props } = node
  if (typeof type === 'function') {
    const previousKey = hookKey
    const previousIndex = hookIndex
    hookKey = key
    hookIndex = 0
    const output = type(props)
    hookKey = previousKey
    hookIndex = previousIndex
    return render(output, `${key}/c`)
  }
  const children = props?.children
  return {
    tag: type,
    props,
    children: children === undefined ? [] : [].concat(children).map((child, index) => render(child, `${key}.k${index}`)),
  }
}

/**
 * Run the effects queued by one render pass.
 * @returns the cleanups.
 */
async function runEffects() {
  const effects = pendingEffects.splice(0, pendingEffects.length)
  for (const effect of effects) effect()
  await new Promise(resolve => setTimeout(resolve, 0))
}

/**
 * Collect every text node and every button in a rendered tree.
 * @param tree - rendered tree.
 * @returns `{ text, buttons, disabled }`.
 */
function inspect(tree) {
  const texts = []
  const buttons = []
  const visit = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      node.forEach(visit)
      return
    }
    if (typeof node.text === 'string') {
      texts.push(node.text)
      return
    }
    if (node.tag === 'button') buttons.push(node)
    ;(node.children ?? []).forEach(visit)
  }
  visit(tree)
  return { text: texts.join(' '), buttons }
}

/**
 * Find a rendered button by its visible label.
 * @param rendered - `inspect` output.
 * @param label - visible text.
 * @returns the button node.
 */
function buttonByLabel(rendered, label) {
  const button = rendered.buttons.find(candidate => inspect(candidate.children).text.includes(label))
  assert.ok(button, `button "${label}" is rendered (have: ${rendered.buttons.map(b => inspect(b.children).text).join(' | ')})`)
  return button
}

// --- canned Host responses -------------------------------------------------
let fetchLog = []
/** Optional refusal envelope: the next matching call answers with it instead. */
let hostFailure = null
let nextState = { status: 'ok', apiVersion: 1, dshVersion: '0.2.2-rc.5', retentionDays: 7, verifiedAt: Date.now(), entries: [] }

globalThis.fetch = async (url, init) => {
  fetchLog.push({ url, init })
  const segment = String(url).split('/').pop()
  if (hostFailure !== null && segment === hostFailure.segment) {
    return { ok: false, status: hostFailure.status, json: async () => ({ ok: false, error: hostFailure.error }) }
  }
  const entry = {
    id: 'session-aaaa',
    title: '示例对话',
    project: '--D-demo--',
    trashedAt: Date.now() - 3600_000,
    expiresAt: Date.now() + 6 * 86_400_000,
    daysLeft: 6,
    bytes: 2048,
    folder: '1-session-aaaa',
  }
  if (segment === 'trash') {
    nextState = { ...nextState, entries: [entry] }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { entry, state: nextState } }) }
  }
  if (segment === 'restore') {
    nextState = { ...nextState, entries: [] }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { entry, state: nextState } }) }
  }
  if (segment === 'purge' || segment === 'purge-expired' || segment === 'empty') {
    nextState = { ...nextState, entries: [] }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { entries: [entry], state: nextState } }) }
  }
  return { ok: true, status: 200, json: async () => ({ ok: true, data: nextState }) }
}

// --- boot the bundle -------------------------------------------------------
const registration = registrations[0]
assert.equal(registration.id, 'dsh-conversation-recycle-bin')

const required = specifier => {
  if (specifier === 'react') return React
  throw new Error(`unexpected require(${specifier})`)
}

const plugin = registration.factory(required)
assert.ok(Array.isArray(plugin.inject) && plugin.inject.includes('slots'), 'the Client plugin injects slots')
assert.equal(typeof plugin.apply, 'function')

const slots = []
const ctx = {
  get: key => (key === 'locale' ? { getLocale: () => ({ active: 'zh-CN', locales: [], revision: 1 }) } : undefined),
  slots: {
    inject(name, callback) {
      const registered = callback()
      slots.push({ name, ...registered })
      return () => {}
    },
    register(options, Component) {
      return { options, Component }
    },
  },
}

plugin.apply(ctx)

await assert.doesNotReject(async () => plugin.apply({ ...ctx, slots: { inject: () => () => {}, register: () => ({}) } }))

assert.equal(slots.length, 2)
const rowSlot = slots.find(slot => slot.name === 'sidebar.workspaces.session.row.action')
const sectionSlot = slots.find(slot => slot.name === 'settings.section')
assert.ok(rowSlot && sectionSlot, 'both surfaces register')
assert.equal(rowSlot.options.id, 'conversation-recycle-bin')
assert.equal(rowSlot.options.order, 150)
assert.equal(sectionSlot.options.id, 'conversation-recycle-bin')
assert.equal(typeof sectionSlot.options.label(), 'string')

// --- row action ------------------------------------------------------------
const RowAction = rowSlot.Component

// Degenerate props render nothing instead of throwing.
hookSlots.clear()
assert.equal(render(createElement(RowAction, {})), null)
assert.equal(render(createElement(RowAction, { sessionId: '' })), null)

// The conversation open in the main view is live on the Host, so its row hides
// the action rather than offering a deletion the Host must refuse.
hookSlots.clear()
const openSessionProps = {
  sessionId: 'session-open',
  displayTitle: '当前对话',
  useSessionRetainInfo: (id, selector) => selector({ retainedBy: { mainView: 1, sidebar: 1 } }),
}
assert.equal(render(createElement(RowAction, openSessionProps)), null)

hookSlots.clear()
const idleSessionProps = {
  sessionId: 'session-other',
  displayTitle: '另一个对话',
  useSessionRetainInfo: (id, selector) => selector({ retainedBy: { mainView: 0, sidebar: 1 } }),
}
assert.equal(inspect(render(createElement(RowAction, idleSessionProps))).buttons.length, 1)

// A Client that does not provide the retain hook still gets the action: the
// Host's refusal is then what the operator sees.
hookSlots.clear()
assert.equal(inspect(render(createElement(RowAction, { sessionId: 'session-other' }))).buttons.length, 1)

hookSlots.clear()
let tree = render(createElement(RowAction, { sessionId: 'session-aaaa', displayTitle: '示例对话' }))
let rendered = inspect(tree)
assert.equal(rendered.buttons.length, 1)
assert.equal(rendered.buttons[0].props['aria-label'], '移入回收站')

// First click asks for confirmation, second click performs the deletion.
rendered.buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
tree = render(createElement(RowAction, { sessionId: 'session-aaaa', displayTitle: '示例对话' }))
rendered = inspect(tree)
assert.equal(rendered.buttons[0].props['aria-label'], '再次点击确认删除')
assert.equal(fetchLog.length, 0, 'the first click issues no request')

await rendered.buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
await new Promise(resolve => setTimeout(resolve, 0))
assert.equal(fetchLog.length, 1)
const trashCall = fetchLog[0]
assert.equal(trashCall.url, 'plugin-api/conversation-recycle-bin/trash')
assert.equal(trashCall.init.method, 'POST')
assert.equal(trashCall.init.headers['x-dsh-plugin'], 'conversation-recycle-bin')
assert.equal(JSON.parse(trashCall.init.body).sessionId, 'session-aaaa')

tree = render(createElement(RowAction, { sessionId: 'session-aaaa', displayTitle: '示例对话' }))
rendered = inspect(tree)
assert.equal(rendered.buttons[0].props.disabled, true)
assert.equal(rendered.buttons[0].props['aria-label'], '已移入回收站')

// --- a refusal shows the Host's reason, not the status code ----------------
// The bundle logs every failed action to the console; these two cases fail on
// purpose, so the log is muted here instead of looking like a broken run.
const consoleError = console.error
console.error = () => {}
hookSlots.clear()
fetchLog = []
hostFailure = {
  segment: 'trash',
  status: 409,
  error: { code: 'session/live', message: '该对话正在使用中（有活动会话），不能删除。请先关闭它或结束其任务。' },
}
let refusal = render(createElement(RowAction, { sessionId: 'session-running', displayTitle: '运行中' }))
assert.equal(inspect(refusal).buttons.length, 1)
;await inspect(refusal).buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
refusal = render(createElement(RowAction, { sessionId: 'session-running', displayTitle: '运行中' }))
await inspect(refusal).buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
await new Promise(resolve => setTimeout(resolve, 0))
refusal = render(createElement(RowAction, { sessionId: 'session-running', displayTitle: '运行中' }))
const refusalLabel = inspect(refusal).buttons[0].props['aria-label']
assert.match(refusalLabel, /正在使用中/)
assert.equal(refusalLabel.includes('HTTP'), false, `the status code is not the message: ${refusalLabel}`)
assert.equal(inspect(refusal).buttons[0].props.title, refusalLabel)
hostFailure = null

// A transport-level failure with no envelope still reports the status.
hookSlots.clear()
fetchLog = []
hostFailure = { segment: 'trash', status: 502, error: undefined }
refusal = render(createElement(RowAction, { sessionId: 'session-network', displayTitle: '网络' }))
;await inspect(refusal).buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
refusal = render(createElement(RowAction, { sessionId: 'session-network', displayTitle: '网络' }))
await inspect(refusal).buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
await new Promise(resolve => setTimeout(resolve, 0))
refusal = render(createElement(RowAction, { sessionId: 'session-network', displayTitle: '网络' }))
assert.match(inspect(refusal).buttons[0].props['aria-label'], /HTTP 502/)
hostFailure = null
console.error = consoleError

// --- settings page ---------------------------------------------------------
const Section = sectionSlot.Component
fetchLog = []

// Empty bin: the empty state renders and no destructive control appears.
hookSlots.clear()
nextState = { ...nextState, entries: [] }
tree = render(createElement(Section, {}))
await runEffects()
tree = render(createElement(Section, {}))
rendered = inspect(tree)
assert.match(rendered.text, /对话回收站/)
assert.match(rendered.text, /保留 7 天/)
assert.match(rendered.text, /回收站是空的/)
assert.equal(rendered.buttons.some(button => inspect(button.children).text.includes('清空回收站')), false)

// One entry: the row lists the countdown and restores on click.
hookSlots.clear()
fetchLog = []
nextState = {
  ...nextState,
  entries: [
    {
      id: 'session-aaaa',
      title: '示例对话',
      project: '--D-demo--',
      trashedAt: Date.now() - 3600_000,
      expiresAt: Date.now() + 6 * 86_400_000,
      daysLeft: 6,
      bytes: 2048,
    },
  ],
}
tree = render(createElement(Section, {}))
await runEffects()
tree = render(createElement(Section, {}))
rendered = inspect(tree)
assert.match(rendered.text, /示例对话/)
assert.match(rendered.text, /6 天后永久删除/)
assert.match(rendered.text, /2\.0 KB/)
assert.equal(rendered.buttons.some(button => inspect(button.children).text.includes('清空回收站')), true)

const restoreButton = buttonByLabel(rendered, '恢复')
await restoreButton.props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
const restoreCall = fetchLog.find(call => call.url.endsWith('/restore'))
assert.ok(restoreCall, 'restore posts to the Host')
assert.equal(JSON.parse(restoreCall.init.body).id, 'session-aaaa')
tree = render(createElement(Section, {}))
rendered = inspect(tree)
assert.match(rendered.text, /已恢复/)
assert.equal(rendered.buttons.some(button => inspect(button.children).text.includes('重新载入页面')), true)

// A refused restore explains itself in the notice instead of showing "HTTP 404".
hookSlots.clear()
fetchLog = []
nextState = { ...nextState, entries: [{ ...nextState.entries[0] }] }
hostFailure = { segment: 'restore', status: 404, error: { code: 'trash/not-found', message: '回收站中没有该对话。' } }
tree = render(createElement(Section, {}))
await runEffects()
tree = render(createElement(Section, {}))
await buttonByLabel(inspect(tree), '恢复').props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
tree = render(createElement(Section, {}))
rendered = inspect(tree)
assert.match(rendered.text, /回收站里没有这个条目/)
assert.equal(rendered.text.includes('HTTP 404'), false)
hostFailure = null

// Permanent deletion needs two clicks.
hookSlots.clear()
fetchLog = []
nextState = { ...nextState, entries: [{ ...nextState.entries[0] }] }
tree = render(createElement(Section, {}))
await runEffects()
tree = render(createElement(Section, {}))
rendered = inspect(tree)
const purgeButton = buttonByLabel(rendered, '永久删除')
purgeButton.props.onClick()
tree = render(createElement(Section, {}))
rendered = inspect(tree)
assert.equal(fetchLog.filter(call => call.url.endsWith('/purge')).length, 0)
buttonByLabel(rendered, '确认永久删除').props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
assert.equal(fetchLog.filter(call => call.url.endsWith('/purge')).length, 1)

// --- incompatible Host -----------------------------------------------------
hookSlots.clear()
fetchLog = []
nextState = {
  status: 'incompatible',
  apiVersion: 1,
  dshVersion: '9.9.9',
  missing: ['webServer.register'],
  retentionDays: 7,
  verifiedAt: Date.now(),
  entries: [],
}
tree = render(createElement(Section, {}))
await runEffects()
tree = render(createElement(Section, {}))
rendered = inspect(tree)
assert.match(rendered.text, /不兼容/)
assert.match(rendered.text, /webServer\.register/)

// --- API version mismatch --------------------------------------------------
hookSlots.clear()
nextState = { status: 'ok', apiVersion: 7, dshVersion: '0.2.2-rc.5', retentionDays: 7, verifiedAt: Date.now(), entries: [] }
tree = render(createElement(Section, {}))
await runEffects()
tree = render(createElement(Section, {}))
rendered = inspect(tree)
assert.match(rendered.text, /版本不一致/)

// --- English fallback ------------------------------------------------------
// Without the locale service the half reads the browser language; Node exposes
// the machine locale, so pin it to prove the English dictionary is reachable.
hookSlots.clear()
try {
  Object.defineProperty(globalThis.navigator, 'language', { value: 'en-US', configurable: true })
} catch {
  globalThis.navigator.language = 'en-US'
}
const englishSlots = []
plugin.apply({
  get: () => undefined,
  slots: {
    inject(name, callback) {
      const registered = callback()
      englishSlots.push({ name, ...registered })
      return () => {}
    },
    register: (options, Component) => ({ options, Component }),
  },
})
const englishSection = englishSlots.find(slot => slot.name === 'settings.section').Component
nextState = { status: 'ok', apiVersion: 1, dshVersion: '0.2.2-rc.5', retentionDays: 7, verifiedAt: Date.now(), entries: [] }
tree = render(createElement(englishSection, {}))
await runEffects()
tree = render(createElement(englishSection, {}))
rendered = inspect(tree)
assert.match(rendered.text, /Conversation recycle bin/)
assert.match(rendered.text, /7 days/)

console.log('ok — client half registers, renders and calls the Host routes')
// The panel arms a real interval in its mount effect; end the test explicitly.
process.exit(0)
