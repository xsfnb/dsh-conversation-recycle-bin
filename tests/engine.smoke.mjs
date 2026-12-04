/**
 * Deterministic smoke test for the Host half.
 *
 * It boots `index.js` with a fake Cordis context and a throwaway persistence
 * root under the OS temp directory, then drives the real HTTP route handlers and
 * the real agent tool. Nothing here touches the user's DSH profile.
 *
 * Run: node tests/engine.smoke.mjs
 */

import { EventEmitter } from 'node:events'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'

import { apply, inject, name } from '../index.js'

const workRoot = join(tmpdir(), `crb-smoke-${process.pid}`)
const sessionsRoot = join(workRoot, 'sessions')
const projectDir = join(sessionsRoot, '--D-demo--')
const trashRoot = join(workRoot, 'conversation-recycle-bin')

const checks = []
/**
 * Record one assertion outcome.
 * @param label - what was checked.
 * @param run - assertion body.
 */
async function check(label, run) {
  await run()
  checks.push(label)
}

/**
 * Create one fake persisted session directory.
 * @param id - session id (also the directory name).
 * @param bytes - log body.
 * @returns the session directory.
 */
async function makeSession(id, bytes = 'zstd-bytes') {
  const dir = join(projectDir, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.jsonl.zstd'), bytes, 'utf8')
  return dir
}

/**
 * Whether one path exists.
 * @param path - absolute path.
 * @returns true when present.
 */
async function present(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Build a fake Cordis context whose services behave like the shipped ones.
 * @param options - overrides for the fake services.
 * @returns `{ ctx, routes, getTool, effects }`.
 */
function makeContext(options = {}) {
  const routes = new Map()
  const effects = []
  let tool
  const liveIds = new Set(options.liveIds ?? [])
  const brokenIds = new Set(options.brokenIds ?? [])

  const sessionPersistence = {
    async stat(id) {
      if (brokenIds.has(id)) return { location: { kind: 'sqlite', path: join(projectDir, id) } }
      const dir = join(projectDir, id)
      if (!(await present(dir))) return undefined
      return {
        header: { id, cwd: 'D:\\demo' },
        location: { kind: 'jsonl', path: join(dir, 'session.jsonl.zstd') },
      }
    },
    async list() {
      return options.listSnapshots ?? []
    },
  }

  const webServer = options.noWebServerRegister
    ? {}
    : {
        register(route) {
          if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      }

  const tools = {
    register(definition) {
      tool = definition
      return () => {
        if (tool === definition) tool = undefined
      }
    },
  }

  const services = {
    sessionPersistence,
    webServer,
    tools,
    agents: {
      get: id => (liveIds.has(id) ? { id } : undefined),
      list: () => [...liveIds].map(id => ({ id })),
    },
    sessions: { get: () => undefined },
    clientModules: { graph: () => ({ rev: 'test', entries: [], batches: [], release: { version: '0.2.2-rc.5' } }) },
    logger: { info() {}, warn() {}, error() {} },
  }

  const ctx = {
    get: key => services[key],
    ...services,
    logger: services.logger,
    effect(callback) {
      const dispose = callback()
      effects.push(dispose)
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    inject(deps, callback) {
      return callback({ get: ctx.get, tools: services.tools })
    },
    emit() {},
  }
  return { ctx, routes, effects, getTool: () => tool }
}

/**
 * Dispatch one request through a registered route, exactly as the Web server would.
 * @param routes - route table captured from `webServer.register`.
 * @param pathname - request path without query.
 * @param method - HTTP method.
 * @param body - optional parsed body.
 * @param headers - optional extra headers.
 * @returns `{ status, json }`.
 */
async function call(routes, pathname, method = 'GET', body, headers = {}) {
  const route = routes.get(pathname)
  assert.ok(route, `route ${pathname} is registered`)
  const req = new EventEmitter()
  req.method = method
  req.url = pathname
  req.headers = { ...headers }
  req.destroy = () => {}
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, extra) {
      this.statusCode = status
      Object.assign(this.headers, extra ?? {})
      return this
    },
    end(chunk = '') {
      this.body = String(chunk)
      this.done?.()
    },
  }
  const settled = new Promise(resolve => {
    res.done = resolve
  })
  const handled = route.handler(req, res)
  if (body !== undefined) {
    req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
  }
  req.emit('end')
  await Promise.race([Promise.resolve(handled), settled])
  await settled
  let json
  try {
    json = JSON.parse(res.body)
  } catch {
    json = undefined
  }
  return { status: res.statusCode, json, headers: res.headers }
}

/** Mutable request header used by mutation calls. */
const PLUGIN_HEADERS = { 'x-dsh-plugin': 'conversation-recycle-bin' }

const base = '/plugin-api/conversation-recycle-bin'

try {
  await mkdir(projectDir, { recursive: true })

  // --- happy path ---------------------------------------------------------
  const { ctx, routes, getTool } = makeContext()
  apply(ctx, { retentionDays: 7, sweepIntervalMinutes: 60, purgeOnStartup: false, trashRoot })

  await check('activation registers every route', () => {
    for (const segment of ['state', 'trash', 'restore', 'purge', 'purge-expired', 'empty']) {
      assert.ok(routes.has(`/plugin-api/conversation-recycle-bin/${segment}`), segment)
    }
  })

  await new Promise(resolve => setTimeout(resolve, 60))

  await check('GET state reports the running release and the 7-day policy', async () => {
    const result = await call(routes, `${base}/state`)
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, true)
    assert.equal(result.json.data.apiVersion, 1)
    assert.equal(result.json.data.status, 'ok')
    assert.equal(result.json.data.retentionDays, 7)
    assert.equal(result.json.data.dshVersion, '0.2.2-rc.5')
    assert.deepEqual(result.json.data.entries, [])
  })

  const alpha = await makeSession('session-aaaa')
  await check('a mutation without the plugin header is refused', async () => {
    const result = await call(routes, `${base}/trash`, 'POST', { sessionId: 'session-aaaa' })
    assert.equal(result.status, 403)
    assert.equal(result.json.ok, false)
    assert.equal(await present(alpha), true)
  })

  await check('an unknown session is a 404 with its own code, not a bare 400', async () => {
    const result = await call(routes, `${base}/trash`, 'POST', { sessionId: 'session-missing' }, PLUGIN_HEADERS)
    assert.equal(result.status, 404)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.error.code, 'session/not-found')
    assert.match(result.json.error.message, /session-missing/)
  })

  await check('restoring an entry the bin does not hold is a 404', async () => {
    const result = await call(routes, `${base}/restore`, 'POST', { id: 'session-missing' }, PLUGIN_HEADERS)
    assert.equal(result.status, 404)
    assert.equal(result.json.error.code, 'trash/not-found')
  })

  await check('POST trash moves the session directory into the trash', async () => {
    const result = await call(routes, `${base}/trash`, 'POST', { sessionId: 'session-aaaa', title: '示例对话' }, PLUGIN_HEADERS)
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, true)
    assert.equal(result.json.data.entry.id, 'session-aaaa')
    assert.equal(result.json.data.entry.title, '示例对话')
    assert.equal(result.json.data.entry.daysLeft, 7)
    assert.equal(await present(alpha), false)
    const manifest = JSON.parse(await readFile(join(trashRoot, 'manifest.json'), 'utf8'))
    assert.equal(manifest.entries.length, 1)
    assert.equal(manifest.entries[0].origin, alpha)
    assert.equal(await present(join(trashRoot, manifest.entries[0].folder)), true)
  })

  await check('GET state lists the trashed conversation', async () => {
    const result = await call(routes, `${base}/state`)
    assert.equal(result.json.data.entries.length, 1)
    assert.equal(result.json.data.entries[0].title, '示例对话')
  })

  await check('trashing the same conversation twice is a 409 conflict', async () => {
    const result = await call(routes, `${base}/trash`, 'POST', { sessionId: 'session-aaaa' }, PLUGIN_HEADERS)
    assert.equal(result.status, 409)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.error.code, 'trash/duplicate')
  })

  await check('POST restore puts the directory back and clears the manifest', async () => {
    const result = await call(routes, `${base}/restore`, 'POST', { id: 'session-aaaa' }, PLUGIN_HEADERS)
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, true)
    assert.equal(await present(alpha), true)
    const body = await readFile(join(alpha, 'session.jsonl.zstd'), 'utf8')
    assert.equal(body, 'zstd-bytes')
    const manifest = JSON.parse(await readFile(join(trashRoot, 'manifest.json'), 'utf8'))
    assert.equal(manifest.entries.length, 0)
  })

  const beta = await makeSession('session-bbbb', 'beta')
  await check('POST purge deletes the bytes permanently', async () => {
    await call(routes, `${base}/trash`, 'POST', { sessionId: 'session-bbbb' }, PLUGIN_HEADERS)
    const manifest = JSON.parse(await readFile(join(trashRoot, 'manifest.json'), 'utf8'))
    const folder = manifest.entries[0].folder
    const result = await call(routes, `${base}/purge`, 'POST', { id: 'session-bbbb' }, PLUGIN_HEADERS)
    assert.equal(result.status, 200)
    assert.equal(await present(join(trashRoot, folder)), false)
    assert.equal(await present(beta), false)
    const after = JSON.parse(await readFile(join(trashRoot, 'manifest.json'), 'utf8'))
    assert.equal(after.entries.length, 0)
  })

  const gamma = await makeSession('session-cccc', 'gamma')
  await check('the retention clock purges an expired entry', async () => {
    await call(routes, `${base}/trash`, 'POST', { sessionId: 'session-cccc' }, PLUGIN_HEADERS)
    const manifestPath = join(trashRoot, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.entries[0].expiresAt = Date.now() - 1000
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, 'utf8')
    const result = await call(routes, `${base}/purge-expired`, 'POST', {}, PLUGIN_HEADERS)
    assert.equal(result.status, 200)
    assert.equal(result.json.data.entries.length, 1)
    assert.equal(await present(gamma), false)
    assert.deepEqual(result.json.data.state.entries, [])
  })

  const delta = await makeSession('session-dddd', 'delta')
  await check('a live session is never moved and answers 409', async () => {
    const live = makeContext({ liveIds: ['session-dddd'] })
    apply(live.ctx, { retentionDays: 7, purgeOnStartup: false, trashRoot })
    await new Promise(resolve => setTimeout(resolve, 60))
    const result = await call(live.routes, `${base}/trash`, 'POST', { sessionId: 'session-dddd' }, PLUGIN_HEADERS)
    assert.equal(result.status, 409)
    assert.equal(result.json.error.code, 'session/live')
    assert.equal(await present(delta), true)
  })

  const epsilon = await makeSession('session-eeee', 'epsilon')
  await check('a non-JSONL backend is refused instead of guessed', async () => {
    const broken = makeContext({ brokenIds: ['session-eeee'] })
    apply(broken.ctx, { retentionDays: 7, purgeOnStartup: false, trashRoot })
    await new Promise(resolve => setTimeout(resolve, 60))
    const result = await call(broken.routes, `${base}/trash`, 'POST', { sessionId: 'session-eeee' }, PLUGIN_HEADERS)
    assert.equal(result.status, 415)
    assert.equal(result.json.error.code, 'persistence/unsupported')
    assert.equal(await present(epsilon), true)
  })

  await check('a session id with path characters is refused', async () => {
    const result = await call(routes, `${base}/trash`, 'POST', { sessionId: '../evil' }, PLUGIN_HEADERS)
    assert.equal(result.status, 400)
    assert.equal(result.json.error.code, 'request/invalid')
  })

  await check('a trash root inside the sessions root is refused', async () => {
    const nested = makeContext()
    apply(nested.ctx, {
      retentionDays: 7,
      purgeOnStartup: false,
      trashRoot: join(sessionsRoot, 'trash'),
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    const zeta = await makeSession('session-ffff', 'zeta')
    const result = await call(nested.routes, `${base}/trash`, 'POST', { sessionId: 'session-ffff' }, PLUGIN_HEADERS)
    assert.equal(result.status, 400)
    assert.equal(result.json.error.code, 'config/invalid')
    assert.equal(await present(zeta), true)
  })

  // --- agent tool ---------------------------------------------------------
  await check('the agent tool exposes the same operations', async () => {
    const tool = getTool()
    assert.ok(tool, 'tool registered')
    assert.equal(tool.name, 'conversation_recycle_bin')
    const listed = await tool.execute({ action: 'list' })
    assert.equal(listed.action, 'list')
    assert.equal(typeof listed.message, 'string')

    const target = await makeSession('session-gggg', 'eta')
    const trashed = await tool.execute({ action: 'delete', sessionId: 'session-gggg' })
    assert.equal(trashed.entries[0].id, 'session-gggg')
    assert.equal(await present(target), false)

    await assert.rejects(() => tool.execute({ action: 'purge', id: 'session-gggg' }), /confirm/)
    const purged = await tool.execute({ action: 'purge', id: 'session-gggg', confirm: true })
    assert.equal(purged.action, 'purge')
    assert.equal((await tool.execute({ action: 'list' })).entries.length, 0)
  })

  await check('the tool render callback returns a text block', async () => {
    const tool = getTool()
    const blocks = tool.output.render({ action: 'list' }, { action: 'list', message: 'ok' })
    assert.deepEqual(blocks, [{ type: 'text', text: 'ok' }])
  })

  // --- compatibility ------------------------------------------------------
  await check('a Host without webServer.register degrades instead of throwing', async () => {
    const degraded = makeContext({ noWebServerRegister: true })
    apply(degraded.ctx, { retentionDays: 7, purgeOnStartup: false, trashRoot })
    await new Promise(resolve => setTimeout(resolve, 60))
    const tool = degraded.getTool()
    assert.ok(tool, 'the tool still registers')
    const state = await tool.execute({ action: 'list' })
    assert.equal(state.state.status, 'incompatible')
    assert.ok(state.state.missing.includes('webServer.register'))
    await assert.rejects(
      () => tool.execute({ action: 'delete', sessionId: 'session-aaaa' }),
      error => error.code === 'plugin/incompatible',
    )
  })

  await check('compat.json records the verified release', async () => {
    const record = JSON.parse(await readFile(join(trashRoot, 'compat.json'), 'utf8'))
    assert.equal(record.apiVersion, 1)
    assert.equal(record.dshVersion, '0.2.2-rc.5')
    assert.equal(typeof record.verifiedAt, 'number')
  })

  await check('a corrupt manifest is quarantined, not fatal', async () => {
    const manifestPath = join(trashRoot, 'manifest.json')
    await writeFile(manifestPath, '{not json', 'utf8')
    const result = await call(routes, `${base}/state`)
    assert.equal(result.status, 200)
    assert.deepEqual(result.json.data.entries, [])
  })

  await check('without DSH_HOME the trash root is derived from the persistence layout', async () => {
    const savedHome = process.env.DSH_HOME
    delete process.env.DSH_HOME
    try {
      const sample = await makeSession('session-hhhh', 'theta')
      const derived = makeContext({
        listSnapshots: [{ header: { id: 'session-hhhh' }, location: { kind: 'jsonl', path: join(sample, 'session.jsonl.zstd') } }],
      })
      apply(derived.ctx, { retentionDays: 7, purgeOnStartup: false })
      await new Promise(resolveWait => setTimeout(resolveWait, 60))
      const result = await call(derived.routes, `${base}/state`)
      assert.equal(result.status, 200)
      assert.equal(result.json.data.trashRoot, trashRoot)
      const compatFile = JSON.parse(await readFile(join(trashRoot, 'compat.json'), 'utf8'))
      assert.equal(compatFile.dshVersion, '0.2.2-rc.5')
    } finally {
      process.env.DSH_HOME = savedHome
    }
  })

  await check('plugin metadata names the bundle and injects its two hard services', () => {
    assert.equal(name, 'conversation-recycle-bin')
    assert.deepEqual(inject, ['sessionPersistence', 'webServer'])
  })

  console.log(`ok — ${checks.length} checks`)
  for (const label of checks) console.log(`  ✓ ${label}`)
} finally {
  await rm(workRoot, { recursive: true, force: true }).catch(() => {})
}
