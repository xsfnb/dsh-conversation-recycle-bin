/**
 * Host half of the conversation recycle bin bundle.
 *
 * The DSH session-persistence seam has no deletion API ("Nothing deletes session
 * files" — `@deepseek-ai/dsh-session-persistence-jsonl`), so this plugin moves a
 * session-owned directory out of the persistence root into a sibling trash root.
 * Removing the directory is what makes the conversation disappear from the list;
 * moving it back restores it byte-for-byte. The trash manifest, retention clock
 * and the 7-day purge live here.
 *
 * Update safety, in three layers:
 * 1. `engines.dsh` in package.json stops an incompatible release from installing
 *    or activating (fail closed, never half-loaded).
 * 2. Every activation re-probes the exact methods this file uses and re-stamps
 *    `compat.json`. A changed DSH release is verified again automatically, so
 *    "update the client, plugin follows" needs no extra step.
 * 3. When the probe fails, activation still succeeds: the plugin refuses every
 *    destructive operation and reports `incompatible` instead of throwing.
 *
 * This file imports Node built-ins only. It never imports a DSH package (no
 * versioned API surface to break) and never writes a DSH data file itself — the
 * only writes are the trash root and its manifest.
 */

import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** Plugin row name; the Loader entry id in cordis.patch.yml matches it. */
export const name = 'conversation-recycle-bin'

/** Hard dependencies: without these the plugin has nothing to move and no page. */
export const inject = ['sessionPersistence', 'webServer']

/**
 * Wire contract between this Host half and `client.js`. Both halves carry the
 * same number; a mismatch means a stale half after a partial update, and the
 * client reports it instead of issuing requests the other side cannot answer.
 */
const API_VERSION = 1

/** Absolute Host route prefix (exact route per endpoint). */
const ROUTE_PREFIX = '/plugin-api/conversation-recycle-bin'

/** Header a mutation must carry; a cross-origin page cannot set it without a preflight. */
const CSRF_HEADER = 'x-dsh-plugin'
const CSRF_VALUE = 'conversation-recycle-bin'

/** Manifest file inside the trash root. */
const MANIFEST_FILE = 'manifest.json'
/** Compatibility record inside the trash root. */
const COMPAT_FILE = 'compat.json'

/** Body and scan bounds: the plugin never reads an unbounded amount. */
const MAX_BODY_BYTES = 64 * 1024
const MAX_SCANNED_FILES = 20_000

const DEFAULT_CONFIG = {
  // "回收站 7 天无撤销永久删除" — the requested default.
  retentionDays: 7,
  // How often expired entries are purged while the Host runs.
  sweepIntervalMinutes: 30,
  // Purge expired entries once at activation.
  purgeOnStartup: true,
  // null → `<DSH_HOME>/conversation-recycle-bin`, derived per session when the
  // environment carries no DSH_HOME.
  trashRoot: null,
  // Also drop the session's projection-cache row on permanent deletion, so a
  // deleted title/last-prompt does not survive in `storages/session_projcache`.
  purgeProjectionCache: true,
}

/**
 * The exact Host API surface this plugin consumes. The probe is the real
 * compatibility gate: a DSH release that keeps these methods works even when its
 * version number moved, and one that renames them is caught here instead of at
 * the first click.
 */
const REQUIRED_API = {
  sessionPersistence: ['stat', 'list'],
  webServer: ['register'],
}
const OPTIONAL_API = {
  tools: ['register'],
  agents: ['get'],
  sessions: ['get'],
  clientModules: ['graph'],
}

/**
 * Normalize one config object into validated options.
 * @param raw - the Loader row config (unvalidated by design: no versioned schema).
 * @returns validated options with defaults applied.
 */
function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const retentionDays = numberIn(input.retentionDays, 0.042, 3650, DEFAULT_CONFIG.retentionDays)
  const sweepIntervalMinutes = numberIn(input.sweepIntervalMinutes, 1, 60 * 24, DEFAULT_CONFIG.sweepIntervalMinutes)
  return {
    retentionDays,
    sweepIntervalMinutes,
    purgeOnStartup: input.purgeOnStartup === undefined ? DEFAULT_CONFIG.purgeOnStartup : input.purgeOnStartup === true,
    trashRoot: typeof input.trashRoot === 'string' && input.trashRoot.trim() !== '' ? resolve(input.trashRoot.trim()) : null,
    purgeProjectionCache:
      input.purgeProjectionCache === undefined ? DEFAULT_CONFIG.purgeProjectionCache : input.purgeProjectionCache === true,
  }
}

/**
 * Clamp one numeric option.
 * @param value - the raw value.
 * @param min - smallest accepted value.
 * @param max - largest accepted value.
 * @param fallback - value used when the input is not a finite number.
 * @returns the clamped number.
 */
function numberIn(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/** Failure carrying a stable code the client and the tool both report. */
class RecycleError extends Error {
  /**
   * @param code - stable machine code, e.g. `session/not-found`.
   * @param message - human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'RecycleError'
    this.code = code
  }
}

/**
 * Convert any thrown value into the wire failure shape.
 * @param error - the thrown value.
 * @returns `{ code, message }`.
 */
function failureOf(error) {
  if (error instanceof RecycleError) return { code: error.code, message: error.message }
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'plugin/error', message }
}

/**
 * HTTP status that matches one failure code.
 * A refusal is an answer, not a transport error: 409 when the Host state blocks
 * the operation, 404 for an unknown conversation or trash entry, 415 for a store
 * layout this plugin cannot move. Everything else stays 400 — the request itself
 * was unusable.
 * @param code - stable failure code.
 * @returns the status to send.
 */
function statusFor(code) {
  const normalized = typeof code === 'string' ? code : ''
  if (normalized === 'plugin/incompatible') return 409
  if (normalized === 'session/live') return 409
  if (normalized === 'trash/duplicate') return 409
  if (normalized === 'trash/collision') return 409
  if (normalized === 'trash/missing') return 404
  if (normalized === 'restore/occupied') return 409
  if (normalized === 'persistence/unsupported') return 415
  if (normalized === 'request/too-large') return 413
  if (normalized === 'request/forbidden') return 403
  if (normalized.endsWith('/not-found')) return 404
  return 400
}

/**
 * Reject session ids that could escape the persistence root.
 * @param id - candidate session id.
 * @returns the id when it is a plain path segment of bounded length.
 */
function assertSessionId(id) {
  if (typeof id !== 'string' || id.trim() === '') throw new RecycleError('request/invalid', '缺少 sessionId')
  if (id.length > 200) throw new RecycleError('request/invalid', 'sessionId 过长')
  if (id.includes('/') || id.includes('\\') || id.includes(':') || id === '.' || id === '..' || id.includes('\0')) {
    throw new RecycleError('request/invalid', 'sessionId 含有非法路径字符')
  }
  return id
}

/**
 * Whether the running Host still holds this session live (agent or store entry).
 * A live session is never moved: its log may still be open for writing.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns true when the session is live.
 */
function isLiveSession(ctx, id) {
  const agents = getService(ctx, 'agents')
  if (agents && typeof agents.get === 'function' && agents.get(id)) return true
  const sessions = getService(ctx, 'sessions')
  if (sessions && typeof sessions.get === 'function' && sessions.get(id)) return true
  try {
    const list = getService(ctx, 'agents')
    if (list && typeof list.list === 'function' && list.list().some(agent => agent?.id === id)) return true
  } catch {
    // A service that throws on enumeration must not block the refusal path.
  }
  return false
}

/**
 * Read one Host service without assuming it exists.
 * @param ctx - plugin context.
 * @param key - service key.
 * @returns the service, or undefined.
 */
function getService(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the Host logger, which Cordis exposes as `ctx.logger` rather than a service.
 * @param ctx - plugin context.
 * @returns the logger, or undefined.
 */
function readLogger(ctx) {
  try {
    const logger = ctx.logger
    return logger !== null && typeof logger === 'object' ? logger : undefined
  } catch {
    return undefined
  }
}

/**
 * Sum the bytes of a directory tree, bounded in entries and best-effort.
 * @param dir - absolute directory.
 * @returns total bytes, or 0 when it cannot be read.
 */
async function directoryBytes(dir) {
  let total = 0
  let seen = 0
  const walk = async current => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (seen >= MAX_SCANNED_FILES) return
      seen += 1
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      try {
        total += (await stat(full)).size
      } catch {
        // A vanished file contributes nothing.
      }
    }
  }
  await walk(dir)
  return total
}

/**
 * Move one directory, falling back to copy+remove across volumes.
 * @param source - absolute source directory.
 * @param target - absolute target directory (must not exist).
 */
async function moveDirectory(source, target) {
  try {
    await rename(source, target)
    return
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
  }
  await cp(source, target, { recursive: true, errorOnExist: true, force: false })
  await rm(source, { recursive: true, force: true })
}

/**
 * The trash engine: one serialized mutation queue over one manifest file.
 */
class RecycleBin {
  /**
   * @param ctx - plugin context.
   * @param options - validated {@link normalizeConfig} output.
   * @param logger - Host logger (optional).
   */
  constructor(ctx, options, logger) {
    this.ctx = ctx
    this.options = options
    this.logger = logger
    this.queue = Promise.resolve()
    this.trashRoot = options.trashRoot ?? defaultTrashRoot()
    this.sessionsRoot = null
  }

  /**
   * Serialize every manifest mutation behind one promise chain.
   * @param operation - the mutation.
   * @returns its result.
   */
  serialize(operation) {
    const run = this.queue.then(operation, operation)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * The effective trash root, derived from the environment or a session path.
   * @returns the absolute trash root, or null while unknown.
   */
  root() {
    return this.trashRoot
  }

  /**
   * Resolve the trash root once, from the cheapest available evidence.
   *
   * The Host process does not necessarily carry `DSH_HOME`, so the persistence
   * backend is asked for one session location and the root is derived from that
   * layout. A profile whose conversations are all trashed has no location to
   * derive from, so the standard home layout is used as a last resort.
   * @returns the absolute trash root, or null when nothing identifies it.
   */
  async resolveRoot() {
    if (this.trashRoot !== null) return this.trashRoot
    if (this.options.trashRoot !== null) {
      this.trashRoot = this.options.trashRoot
      return this.trashRoot
    }
    const home = process.env.DSH_HOME
    if (typeof home === 'string' && home.trim() !== '') {
      this.trashRoot = join(resolve(home.trim()), 'conversation-recycle-bin')
      return this.trashRoot
    }
    let snapshots = []
    try {
      snapshots = await this.ctx.sessionPersistence.list()
    } catch {
      snapshots = []
    }
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const location = snapshot?.location
      if (location?.kind === 'jsonl' && typeof location.path === 'string' && isAbsolute(location.path)) {
        this.trashRoot = join(dirname(sessionsRootOf(dirname(location.path))), 'conversation-recycle-bin')
        return this.trashRoot
      }
    }
    const standard = join(homedir(), '.dsh', 'conversation-recycle-bin')
    if (await exists(standard)) {
      this.trashRoot = standard
      return this.trashRoot
    }
    return null
  }

  /**
   * Reject a trash root that the persistence scanner would read as a project.
   * @param sessionDir - the session directory being moved.
   */
  assertRootOutsideSessions(sessionDir) {
    const sessionsRoot = sessionsRootOf(sessionDir)
    this.sessionsRoot = sessionsRoot
    const root = resolve(this.trashRoot)
    if (root === resolve(sessionsRoot) || root.startsWith(resolve(sessionsRoot) + sep)) {
      throw new RecycleError(
        'config/invalid',
        `回收站目录不能位于会话目录内（${root}）。请把 config.trashRoot 指到会话根目录之外。`,
      )
    }
  }

  /**
   * Resolve the trash root or explain why the operation cannot proceed.
   * @returns the absolute trash root.
   */
  async requireRoot() {
    const root = await this.resolveRoot()
    if (root === null) {
      throw new RecycleError(
        'trash/unresolved',
        '找不到回收站目录（Host 进程没有 DSH_HOME，且没有会话可供推断）。请在配置里设置 config.trashRoot。',
      )
    }
    return root
  }

  /**
   * Read the manifest, moving an unreadable one aside instead of failing.
   * @returns the manifest.
   */
  async readManifest() {
    if (this.trashRoot === null) return { version: 1, entries: [] }
    const file = join(this.trashRoot, MANIFEST_FILE)
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, entries: [] }
      this.warn('回收站清单读取失败', error)
      return { version: 1, entries: [] }
    }
    try {
      const parsed = JSON.parse(text)
      const entries = Array.isArray(parsed?.entries) ? parsed.entries.filter(isManifestEntry) : []
      return { version: 1, entries }
    } catch (error) {
      await this.setAside(file, error)
      return { version: 1, entries: [] }
    }
  }

  /**
   * Log and quarantine one unreadable manifest.
   * @param file - manifest path.
   * @param error - the read/parse failure.
   */
  async setAside(file, error) {
    this.warn('回收站清单无法解析，已备份为 .bak 文件', error)
    try {
      await rename(file, `${file}.bak-${Date.now()}`)
    } catch {
      // Quarantine is best-effort; an empty manifest is the fallback.
    }
  }

  /**
   * Write the manifest atomically.
   * @param manifest - the manifest to persist.
   */
  async writeManifest(manifest) {
    await mkdir(this.trashRoot, { recursive: true })
    const file = join(this.trashRoot, MANIFEST_FILE)
    const temp = `${file}.tmp-${process.pid}-${Date.now()}`
    await writeFile(temp, `${JSON.stringify({ version: 1, updatedAt: Date.now(), entries: manifest.entries }, null, 2)}\n`, 'utf8')
    await rename(temp, file)
  }

  /**
   * List trash entries, expired ones included, newest first.
   * @returns entries with derived display fields.
   */
  async list() {
    await this.resolveRoot()
    if (!this.trashRoot) return []
    const manifest = await this.readManifest()
    const now = Date.now()
    const entries = manifest.entries
      .filter(entry => entry && typeof entry.id === 'string')
      .map(entry => project(entry, now))
      .sort((left, right) => right.trashedAt - left.trashedAt)
    return entries
  }

  /**
   * Move one persisted session into the trash.
   * @param request - session id and optional display title.
   * @returns the new entry.
   */
  async trash(request) {
    const id = assertSessionId(request.sessionId)
    let title = typeof request.title === 'string' ? request.title.slice(0, 300) : ''
    return this.serialize(async () => {
      if (isLiveSession(this.ctx, id)) {
        throw new RecycleError('session/live', '该对话正在使用中（有活动会话），不能删除。请先关闭它或结束其任务。')
      }
      // Resolve the bin and answer "already there" before touching the session
      // store: a trashed conversation has no persistence location any more, so a
      // stat-first order would answer `not-found` for a row the bin still holds.
      await this.resolveRoot()
      let manifest = await this.readManifest()
      if (manifest.entries.some(entry => entry.id === id)) {
        throw new RecycleError('trash/duplicate', '该对话已在回收站中。')
      }
      const persistence = this.ctx.sessionPersistence
      let snapshot
      try {
        snapshot = await persistence.stat(id)
      } catch (error) {
        throw new RecycleError('session/stat-failed', `无法读取对话存储信息：${failureOf(error).message}`)
      }
      if (snapshot === undefined || snapshot === null) {
        throw new RecycleError('session/not-found', `找不到对话 ${id}`)
      }
      const location = snapshot.location
      if (!location || location.kind !== 'jsonl' || typeof location.path !== 'string' || !isAbsolute(location.path)) {
        throw new RecycleError(
          'persistence/unsupported',
          '当前会话存储后端不是 JSONL 文件布局，插件无法安全移动对话目录。',
        )
      }
      const sessionDir = dirname(location.path)
      // A Host started without DSH_HOME derives the trash root from the real
      // persistence root instead: a sibling, never a child, of the sessions root.
      if (this.trashRoot === null) {
        this.trashRoot = join(dirname(sessionsRootOf(sessionDir)), 'conversation-recycle-bin')
        manifest = await this.readManifest()
        if (manifest.entries.some(entry => entry.id === id)) {
          throw new RecycleError('trash/duplicate', '该对话已在回收站中。')
        }
      }
      this.assertRootOutsideSessions(sessionDir)
      await mkdir(this.trashRoot, { recursive: true })
      const bytes = await directoryBytes(sessionDir)
      const folder = `${Date.now()}-${basename(sessionDir)}`
      const target = join(this.trashRoot, folder)
      if (await exists(target)) {
        throw new RecycleError('trash/collision', '回收站目标目录已存在，请重试。')
      }
      await moveDirectory(sessionDir, target)
      if (title === '') title = await this.readStoredTitle(id)
      const trashedAt = Date.now()
      const entry = {
        id,
        title,
        project: basename(dirname(sessionDir)),
        origin: sessionDir,
        folder,
        trashedAt,
        expiresAt: trashedAt + this.options.retentionDays * 86_400_000,
        bytes,
      }
      manifest.entries.push(entry)
      await this.writeManifest(manifest)
      this.announceRemoved(id)
      return project(entry, trashedAt)
    })
  }

  /**
   * Move one trashed conversation back to its original directory.
   * @param request - `{ id }`.
   * @returns the restored entry projection.
   */
  async restore(request) {
    const id = assertSessionId(request.id ?? request.sessionId)
    return this.serialize(async () => {
      await this.requireRoot()
      const manifest = await this.readManifest()
      const entry = manifest.entries.find(candidate => candidate.id === id)
      if (!entry) throw new RecycleError('trash/not-found', '回收站中没有该对话。')
      const source = join(this.trashRoot, entry.folder)
      try {
        await stat(source)
      } catch {
        throw new RecycleError('trash/missing', '回收站里的对话数据已不存在（可能被手动清理）。')
      }
      try {
        await stat(entry.origin)
        throw new RecycleError('restore/occupied', '原对话目录已被占用，无法恢复。')
      } catch (error) {
        if (error instanceof RecycleError) throw error
        if (error?.code !== 'ENOENT') throw new RecycleError('restore/failed', `无法检查原目录：${failureOf(error).message}`)
      }
      await mkdir(dirname(entry.origin), { recursive: true })
      await moveDirectory(source, entry.origin)
      manifest.entries = manifest.entries.filter(candidate => candidate.id !== id)
      await this.writeManifest(manifest)
      return project(entry, Date.now())
    })
  }

  /**
   * Permanently delete one trashed conversation.
   * @param request - `{ id }`.
   * @returns the purged entry projection.
   */
  async purge(request) {
    const id = assertSessionId(request.id ?? request.sessionId)
    return this.serialize(async () => {
      await this.requireRoot()
      const manifest = await this.readManifest()
      const entry = manifest.entries.find(candidate => candidate.id === id)
      if (!entry) throw new RecycleError('trash/not-found', '回收站中没有该对话。')
      await this.purgeEntry(entry, manifest)
      await this.writeManifest(manifest)
      return project(entry, Date.now())
    })
  }

  /**
   * Permanently delete every trashed conversation.
   * @returns the purged entry projections.
   */
  async empty() {
    return this.serialize(async () => {
      await this.requireRoot()
      const manifest = await this.readManifest()
      const purged = []
      for (const entry of [...manifest.entries]) {
        await this.purgeEntry(entry, manifest)
        purged.push(project(entry, Date.now()))
      }
      await this.writeManifest(manifest)
      return purged
    })
  }

  /**
   * Purge every entry whose retention window closed.
   * @param now - clock value in milliseconds.
   * @returns the purged entry projections.
   */
  async purgeExpired(now = Date.now()) {
    return this.serialize(async () => {
      await this.resolveRoot()
      if (this.trashRoot === null) return []
      const manifest = await this.readManifest()
      const expired = manifest.entries.filter(entry => entry.expiresAt <= now)
      if (expired.length === 0) return []
      const purged = []
      for (const entry of expired) {
        await this.purgeEntry(entry, manifest)
        purged.push(project(entry, now))
      }
      await this.writeManifest(manifest)
      return purged
    })
  }

  /**
   * Remove one entry's bytes and its projection-cache row, then drop it from the manifest.
   * @param entry - the manifest entry.
   * @param manifest - the manifest being mutated.
   */
  async purgeEntry(entry, manifest) {
    const target = join(this.trashRoot, entry.folder)
    try {
      await rm(target, { recursive: true, force: true })
    } catch (error) {
      throw new RecycleError('purge/failed', `删除回收站数据失败：${failureOf(error).message}`)
    }
    if (this.options.purgeProjectionCache) await this.purgeProjectionCache(entry)
    manifest.entries = manifest.entries.filter(candidate => candidate.id !== entry.id)
  }

  /**
   * Best-effort removal of the session's projection-cache record.
   * @param entry - the purged entry.
   */
  async purgeProjectionCache(entry) {
    try {
      const sessionsRoot = this.sessionsRoot ?? sessionsRootOf(entry.origin)
      const cacheFile = join(dirname(sessionsRoot), 'storages', 'session_projcache', 'sessions', `${entry.id}.json`)
      await rm(cacheFile, { force: true })
    } catch {
      // A cache row is derived state; leaving it is never a correctness problem.
    }
  }

  /**
   * Read a conversation's stored title for the trash listing.
   *
   * The caller normally supplies the title (the sidebar row already shows it).
   * The optional Session-query service is probed defensively instead of being a
   * hard dependency, and every plausible observation shape is accepted, so a
   * title never decides whether a deletion succeeds.
   * @param id - session id.
   * @returns the title, or an empty string.
   */
  async readStoredTitle(id) {
    const query = getService(this.ctx, 'sessionQuery')
    if (!query || typeof query.readTitleSnapshot !== 'function') return ''
    try {
      const observation = await query.readTitleSnapshot(id)
      for (const candidate of [observation?.snapshot?.title, observation?.title, observation?.value?.title]) {
        if (typeof candidate === 'string' && candidate !== '') return candidate.slice(0, 300)
      }
    } catch {
      // A missing title is display-only.
    }
    return ''
  }

  /**
   * Tell the live Client the session left the Host registry, so the row drops
   * without a page reload. Best-effort: a Client that does not listen simply
   * keeps the row until its next list refresh.
   * @param id - session id.
   */
  announceRemoved(id) {
    try {
      const emit = this.ctx.emit?.bind(this.ctx)
      if (typeof emit === 'function') emit('api-session/removed', id)
    } catch (error) {
      this.warn('无法广播会话移除事件', error)
    }
  }

  /**
   * Log a warning through the Host logger when one is available.
   * @param message - log message.
   * @param error - optional cause.
   */
  warn(message, error) {
    try {
      if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(message, error)
    } catch {
      // Logging must never break an operation.
    }
  }
}

/**
 * Project one manifest entry onto the wire shape.
 * @param entry - manifest entry.
 * @param now - clock value.
 * @returns the client-facing entry.
 */
function project(entry, now) {
  const remainingMs = Math.max(0, entry.expiresAt - now)
  return {
    id: entry.id,
    title: entry.title || '',
    project: entry.project || '',
    trashedAt: entry.trashedAt,
    expiresAt: entry.expiresAt,
    daysLeft: Math.ceil(remainingMs / 86_400_000),
    bytes: entry.bytes ?? 0,
    folder: entry.folder,
  }
}

/**
 * Narrow one parsed manifest entry.
 * @param value - candidate entry.
 * @returns true when the fields this plugin needs are present.
 */
function isManifestEntry(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.id === 'string' &&
    typeof value.folder === 'string' &&
    typeof value.origin === 'string' &&
    typeof value.trashedAt === 'number' &&
    typeof value.expiresAt === 'number'
  )
}

/**
 * Derive the persistence root from a session directory (`<root>/<project>/<id>`).
 * @param sessionDir - absolute session directory.
 * @returns the absolute persistence root.
 */
function sessionsRootOf(sessionDir) {
  return resolve(sessionDir, '..', '..')
}

/**
 * The default trash root: a sibling of the sessions root, never inside it.
 * @returns an absolute path, or null when neither source is available.
 */
function defaultTrashRoot() {
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') return join(resolve(home.trim()), 'conversation-recycle-bin')
  return null
}

/**
 * Whether one path exists.
 * @param path - absolute path.
 * @returns true when a filesystem entry is present.
 */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Probe the exact Host surface this plugin consumes.
 * @param ctx - plugin context.
 * @returns the compatibility verdict.
 */
function probeCompat(ctx) {
  const missing = []
  for (const [service, methods] of Object.entries(REQUIRED_API)) {
    const instance = getService(ctx, service)
    if (!instance) {
      missing.push(`${service}`)
      continue
    }
    for (const method of methods) {
      if (typeof instance[method] !== 'function') missing.push(`${service}.${method}`)
    }
  }
  const degraded = []
  for (const [service, methods] of Object.entries(OPTIONAL_API)) {
    const instance = getService(ctx, service)
    if (!instance) {
      degraded.push(service)
      continue
    }
    for (const method of methods) {
      if (typeof instance[method] !== 'function') degraded.push(`${service}.${method}`)
    }
  }
  return {
    status: missing.length > 0 ? 'incompatible' : degraded.length > 0 ? 'degraded' : 'ok',
    missing,
    degraded,
  }
}

/**
 * Read the running DSH release without importing a DSH package.
 * @param ctx - plugin context.
 * @returns the version string, or 'unknown'.
 */
async function resolveDshVersion(ctx) {
  const clientModules = getService(ctx, 'clientModules')
  try {
    const version = clientModules?.graph?.()?.release?.version
    if (typeof version === 'string' && version !== '') return version
  } catch {
    // Fall through to the packaged manifest.
  }
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir !== '') {
    try {
      const manifest = JSON.parse(await readFile(join(installDir, 'package.json'), 'utf8'))
      if (typeof manifest.version === 'string' && manifest.name === '@deepseek-ai/dsh') return manifest.version
    } catch {
      // Unknown version is an acceptable answer.
    }
  }
  return 'unknown'
}

/**
 * Persist (and read back) the compatibility stamp for the running release.
 * @param root - trash root.
 * @param record - record to write, or undefined to read.
 * @returns the previous record.
 */
async function compatRecord(root, record) {
  if (!root) return undefined
  const file = join(root, COMPAT_FILE)
  let previous
  try {
    previous = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    previous = undefined
  }
  if (record !== undefined) {
    try {
      await mkdir(root, { recursive: true })
      const temp = `${file}.tmp-${process.pid}`
      await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
      await rename(temp, file)
    } catch {
      // The stamp is diagnostics, not state the plugin depends on.
    }
  }
  return previous
}

/**
 * Answer one HTTP request with JSON.
 * @param res - the ServerResponse.
 * @param status - HTTP status.
 * @param payload - JSON-serializable payload.
 */
function sendJson(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

/**
 * Read and parse one JSON request body of bounded size.
 * @param req - the IncomingMessage.
 * @returns the parsed body, or undefined when absent.
 */
function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        rejectBody(new RecycleError('request/too-large', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return resolveBody({})
      try {
        const parsed = JSON.parse(text)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(new RecycleError('request/invalid', '请求体必须是 JSON 对象'))
          return
        }
        resolveBody(parsed)
      } catch {
        rejectBody(new RecycleError('request/invalid', '请求体不是合法 JSON'))
      }
    })
    req.on('error', error => rejectBody(error))
  })
}

/**
 * Mount the trash engine, the HTTP surface and the agent tool.
 * @param ctx - plugin context carrying `sessionPersistence` and `webServer`.
 * @param rawConfig - the Loader row config.
 */
export function apply(ctx, rawConfig) {
  const options = normalizeConfig(rawConfig)
  const logger = readLogger(ctx)
  const bin = new RecycleBin(ctx, options, logger)
  /** Latest compatibility verdict; also persisted for diagnostics. */
  const compat = { status: 'ok', missing: [], degraded: [], dshVersion: 'unknown', verifiedAt: 0, previousVersion: undefined }

  /**
   * Build the `state` payload shared by the HTTP route and the agent tool.
   * @returns the current recycle-bin state.
   */
  const state = async () => {
    const entries = compat.status === 'incompatible' ? [] : await bin.list()
    return {
      apiVersion: API_VERSION,
      status: compat.status,
      missing: [...compat.missing],
      degraded: [...compat.degraded],
      dshVersion: compat.dshVersion,
      previousVersion: compat.previousVersion ?? null,
      verifiedAt: compat.verifiedAt,
      retentionDays: options.retentionDays,
      trashRoot: await bin.resolveRoot(),
      entries,
    }
  }

  /**
   * Refuse every destructive operation while the Host surface is unverified.
   */
  const assertCompatible = () => {
    if (compat.status === 'incompatible') {
      throw new RecycleError(
        'plugin/incompatible',
        `当前 DSH 版本缺少插件依赖的接口：${compat.missing.join(', ')}。插件已停止写操作，请更新插件。`,
      )
    }
  }

  // One activation = one probe + one stamp. A changed release is re-verified here,
  // which is the "plugin follows the client update" step: no extra action needed
  // when the contract still holds, and a clear refusal when it does not.
  void (async () => {
    try {
      const probe = probeCompat(ctx)
      compat.status = probe.status
      compat.missing = probe.missing
      compat.degraded = probe.degraded
      compat.dshVersion = await resolveDshVersion(ctx)
      compat.verifiedAt = Date.now()
      const root = await bin.resolveRoot()
      const previous = await compatRecord(root, {
        apiVersion: API_VERSION,
        status: probe.status,
        dshVersion: compat.dshVersion,
        verifiedAt: compat.verifiedAt,
        missing: probe.missing,
        degraded: probe.degraded,
      })
      compat.previousVersion = typeof previous?.dshVersion === 'string' ? previous.dshVersion : null
      const changed = compat.previousVersion !== null && compat.previousVersion !== compat.dshVersion
      if (typeof logger?.info === 'function') {
        if (changed && probe.status === 'ok') {
          logger.info(
            `conversation-recycle-bin: DSH ${compat.previousVersion} → ${compat.dshVersion}，接口复检通过，回收站继续可用`,
          )
        } else if (probe.status !== 'ok') {
          logger.warn(
            `conversation-recycle-bin: 与 DSH ${compat.dshVersion} 不兼容（${[...probe.missing, ...probe.degraded].join(', ')}），写操作已停止`,
          )
        } else {
          logger.info(`conversation-recycle-bin: 已对 DSH ${compat.dshVersion} 校验接口`)
        }
      }
    } catch (error) {
      compat.status = 'degraded'
      compat.degraded = ['probe']
      compat.verifiedAt = Date.now()
      try {
        if (typeof logger?.warn === 'function') logger.warn('conversation-recycle-bin: 兼容性复检失败', error)
      } catch {
        // Logging must never break activation.
      }
    }
  })()

  // Retention sweep: one at activation, then on the configured interval.
  ctx.effect(() => {
    let stopped = false
    const sweep = async () => {
      if (stopped) return
      try {
        assertCompatible()
        const purged = await bin.purgeExpired()
        if (purged.length > 0 && typeof logger?.info === 'function') {
          logger.info(`conversation-recycle-bin: 已永久删除 ${purged.length} 个超过 ${options.retentionDays} 天的对话`)
        }
      } catch (error) {
        if (error?.code !== 'plugin/incompatible') bin.warn('回收站清理失败', error)
      }
    }
    if (options.purgeOnStartup) void sweep()
    const timer = setInterval(() => void sweep(), Math.max(60_000, options.sweepIntervalMinutes * 60_000))
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, 'conversation-recycle-bin: retention sweep')

  // HTTP surface for the Client half. Exact routes keep the prefix free.
  ctx.effect(() => {
    const webServer = ctx.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      bin.warn('webServer.register 不可用：跳过回收站 HTTP 接口（客户端会显示不兼容提示）')
      return () => {}
    }
    const routes = []
    const register = (segment, methods, operation) => {
      routes.push(
        webServer.register({
          kind: 'exact',
          path: `${ROUTE_PREFIX}/${segment}`,
          handler: async (req, res) => {
            try {
              const method = (req.method ?? 'GET').toUpperCase()
              if (!methods.includes(method)) {
                res.writeHead(405, { allow: methods.join(', ') })
                res.end()
                return
              }
              if (method === 'POST' && req.headers[CSRF_HEADER] !== CSRF_VALUE) {
                sendJson(res, 403, { ok: false, error: { code: 'request/forbidden', message: '缺少插件请求标识' } })
                return
              }
              const body = method === 'POST' ? await readJsonBody(req) : {}
              const data = await operation(body)
              sendJson(res, 200, { ok: true, data })
            } catch (error) {
              const failure = failureOf(error)
              const status = statusFor(failure.code)
              // A refusal is normal traffic here (deleting the conversation the
              // page has open is a 409 by design). One line in the Host log makes
              // "the button did nothing" diagnosable after the fact.
              if (typeof logger?.info === 'function') {
                logger.info(`conversation-recycle-bin: ${status} ${failure.code} — ${failure.message}`)
              }
              sendJson(res, status, { ok: false, error: failure })
            }
          },
        }),
      )
    }
    register('state', ['GET'], async () => state())
    register('trash', ['POST'], async body => {
      assertCompatible()
      return { entry: await bin.trash(body), state: await state() }
    })
    register('restore', ['POST'], async body => {
      assertCompatible()
      return { entry: await bin.restore(body), state: await state() }
    })
    register('purge', ['POST'], async body => {
      assertCompatible()
      return { entry: await bin.purge(body), state: await state() }
    })
    register('purge-expired', ['POST'], async () => {
      assertCompatible()
      return { entries: await bin.purgeExpired(), state: await state() }
    })
    register('empty', ['POST'], async () => {
      assertCompatible()
      return { entries: await bin.empty(), state: await state() }
    })
    return () => {
      for (const dispose of routes) {
        try {
          dispose()
        } catch {
          // Route disposal is best-effort during unload.
        }
      }
    }
  }, 'conversation-recycle-bin: /plugin-api routes')

  // Agent tool: the same operations, so the model can act on the same data.
  const toolDefinition = {
    name: 'conversation_recycle_bin',
    description:
      '管理本地对话的回收站。delete 把对话移入回收站（可恢复，默认保留 7 天后永久删除），restore 恢复，purge 立即永久删除，list 列出回收站内容。删除当前正在运行的对话会被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'delete', 'restore', 'purge', 'purge_expired', 'empty'],
          description: 'list：查看回收站；delete：把对话移入回收站；restore：恢复；purge：永久删除一个；purge_expired：清理到期项；empty：清空回收站。',
        },
        sessionId: { type: 'string', description: 'delete 时必填：要移入回收站的对话 id。' },
        id: { type: 'string', description: 'restore/purge 时必填：回收站条目 id（即对话 id）。' },
        confirm: { type: 'boolean', description: 'purge、purge_expired、empty 必须显式传 true，表示确认不可恢复的删除。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          message: { type: 'string' },
          entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
          state: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      },
      render: (args, value) => [
        { type: 'text', text: typeof value?.message === 'string' ? value.message : JSON.stringify(value) },
      ],
    },
    async execute(args) {
      const action = typeof args?.action === 'string' ? args.action : ''
      const requireConfirm = () => {
        if (args?.confirm !== true) {
          throw new RecycleError('confirm/required', '该操作不可恢复，需要 confirm: true 才能执行。')
        }
      }
      switch (action) {
        case 'list': {
          const current = await state()
          return {
            action,
            entries: current.entries,
            state: current,
            message: describeState(current),
          }
        }
        case 'delete': {
          assertCompatible()
          const entry = await bin.trash({ sessionId: args?.sessionId, title: args?.title })
          return {
            action,
            entries: [entry],
            state: await state(),
            message: `已把《${entry.title || entry.id}》移入回收站，${entry.daysLeft} 天后永久删除；在此期间可恢复。`,
          }
        }
        case 'restore': {
          assertCompatible()
          const entry = await bin.restore({ id: args?.id })
          return {
            action,
            entries: [entry],
            state: await state(),
            message: `已恢复《${entry.title || entry.id}》到对话列表；如果侧边栏未刷新，请重新载入页面。`,
          }
        }
        case 'purge': {
          assertCompatible()
          requireConfirm()
          const entry = await bin.purge({ id: args?.id })
          return { action, entries: [entry], state: await state(), message: `已永久删除《${entry.title || entry.id}》。` }
        }
        case 'purge_expired': {
          assertCompatible()
          requireConfirm()
          const entries = await bin.purgeExpired()
          return {
            action,
            entries,
            state: await state(),
            message: entries.length === 0 ? '没有到期的回收站条目。' : `已永久删除 ${entries.length} 个到期条目。`,
          }
        }
        case 'empty': {
          assertCompatible()
          requireConfirm()
          const entries = await bin.empty()
          return { action, entries, state: await state(), message: `已清空回收站（${entries.length} 个条目）。` }
        }
        default:
          throw new RecycleError('request/invalid', `未知 action：${action || '(空)'}`)
      }
    },
  }

  const registerTool = toolsCtx => {
    try {
      const dispose = toolsCtx.tools.register(toolDefinition)
      return () => {
        try {
          dispose()
        } catch {
          // Tool disposal is best-effort during unload.
        }
      }
    } catch (error) {
      bin.warn('无法注册 conversation_recycle_bin 工具', error)
      return () => {}
    }
  }

  try {
    ctx.effect(
      () => ctx.inject(['tools'], registerTool),
      'conversation-recycle-bin: agent tool',
    )
  } catch (error) {
    const tools = getService(ctx, 'tools')
    if (tools && typeof tools.register === 'function') {
      try {
        ctx.effect(() => tools.register(toolDefinition), 'conversation-recycle-bin: agent tool')
      } catch (inner) {
        bin.warn('无法注册 conversation_recycle_bin 工具', inner)
      }
    } else {
      bin.warn('工具服务不可用，跳过 conversation_recycle_bin 注册', error)
    }
  }
}

/**
 * One-line human summary of the recycle-bin state.
 * @param current - the state payload.
 * @returns a sentence for the tool result.
 */
function describeState(current) {
  if (current.status === 'incompatible') {
    return `插件与当前 DSH ${current.dshVersion} 不兼容，已停止写操作。缺少接口：${current.missing.join(', ')}。`
  }
  if (current.entries.length === 0) {
    return `回收站为空（保留 ${current.retentionDays} 天，到期自动永久删除）。`
  }
  const rows = current.entries
    .map(entry => `- ${entry.title || entry.id}｜${entry.daysLeft} 天后永久删除`)
    .join('\n')
  return `回收站有 ${current.entries.length} 个对话（保留 ${current.retentionDays} 天）：\n${rows}`
}
