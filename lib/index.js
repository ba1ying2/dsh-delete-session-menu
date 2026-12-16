/**
 * dsh-session-menu-delete — host half.
 *
 * The stock sidebar can pin, rename, fork and archive a conversation, but the
 * durable session log has no deletion seam ("logs accumulate until removed
 * externally"). This plugin adds the missing piece:
 *
 *   POST /session-delete/exec     { "sessionId": "session-…" }
 *   POST /session-delete/restore  { "token": "…" }
 *
 * Delete moves the session directory into `<DSH_HOME>/sessions/.trash/<token>/`
 * instead of unlinking it, records a manifest, drops the id from the workspace
 * registry (sessionIds, pin, archive), detaches a live session so the in-memory
 * store cannot rewrite a file it just lost, and emits `api-session/removed` so
 * every connected client drops the row. Restore moves the directory back,
 * re-attaches the workspace accounting and returns the session to the catalog.
 * Trash entries older than seven days are purged on start-up.
 *
 * Admission is the same Connection policy every first-party route uses: a
 * request that `ctx.connection.requestRejection()` rejects never reaches the
 * filesystem.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'

export const name = 'dsh-delete-session-menu'

/** Services required before the routes can be registered. */
export const inject = ['webServer', 'sessions', 'connection', 'workspaceRegistry']

/** One accepted session id shape; the id is used as a directory name. */
const SESSION_ID = /^session-[A-Za-z0-9._-]+$/

/** Route paths, shared with the client half and the docs. */
const ROUTE = '/session-delete/exec'
const RESTORE_ROUTE = '/session-delete/restore'

/** Trash lives beside the project directories; entries older than this go. */
const TRASH_DIR = '.trash'
const TRASH_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** JSON response helper with a no-store cache policy. */
function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.end(body)
}

/** Read and parse a bounded JSON request body. */
async function readJson(req, limit = 64 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** The session persistence root, resolved without assuming a hard-coded home. */
function sessionsRoot(ctx) {
  try {
    const home = ctx.get('homePaths')?.home
    if (typeof home === 'string' && home !== '') return join(home, 'sessions')
  } catch {
    /* service absent — fall through to the environment */
  }
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home !== '') return join(home, 'sessions')
  return join(homedir(), '.dsh', 'sessions')
}

/**
 * Find every `<root>/<project>/session-<id>` directory. The persistence backend
 * escapes session ids injectively; alphanumerics plus `-`, `_` and `.` survive
 * unchanged, so the id is its own directory name in practice, and all spellings
 * are tried for safety.
 */
async function findSessionDirs(root, sessionId) {
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  const names = new Set([sessionId, `session-${bare}`, bare])
  const found = []
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return found
    throw error
  }
  for (const project of projects) {
    if (!project.isDirectory() || project.name === TRASH_DIR) continue
    const projectDir = join(root, project.name)
    for (const candidate of names) {
      const dir = join(projectDir, candidate)
      let info
      try {
        info = await stat(dir)
      } catch {
        continue
      }
      if (!info.isDirectory()) continue
      found.push({ dir, projectDir, name: candidate })
      break
    }
  }
  return found
}

/** Move the found directories into a fresh trash bucket and write its manifest. */
async function moveToTrash(root, sessionId, found, workspaces) {
  const token = randomUUID()
  const bucket = join(root, TRASH_DIR, token)
  const entries = []
  for (const item of found) {
    const to = join(bucket, item.name)
    await mkdir(dirname(to), { recursive: true })
    await rename(item.dir, to)
    entries.push({ name: item.name, from: relative(root, item.dir), to })
    try {
      await rmdir(item.projectDir)
    } catch {
      /* the project directory still holds other sessions */
    }
  }
  const manifest = { token, sessionId, at: new Date().toISOString(), workspaces, entries }
  await mkdir(bucket, { recursive: true })
  await writeFile(join(bucket, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { token, bucket, entries, manifest }
}

/** Restore one trash bucket: move every entry back, then reattach workspaces. */
async function restoreFromTrash(ctx, root, token) {
  if (!/^[0-9a-fA-F-]{36}$/.test(token)) throw new Error('bad trash token')
  const bucket = join(root, TRASH_DIR, token)
  const manifest = JSON.parse(await readFile(join(bucket, 'manifest.json'), 'utf8'))
  const restored = []
  for (const entry of manifest.entries ?? []) {
    const from = join(bucket, entry.name)
    const to = join(root, entry.from)
    await mkdir(dirname(to), { recursive: true })
    await rename(from, to)
    restored.push(to)
  }
  await rm(bucket, { recursive: true, force: true })

  const registry = ctx.get('workspaceRegistry')
  const reattached = []
  for (const workspaceId of manifest.workspaces ?? []) {
    try {
      const workspace = registry?.get?.(workspaceId)
      if (workspace !== undefined) {
        await workspace.attachSession(manifest.sessionId)
        reattached.push(workspaceId)
      }
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: reattaching "${manifest.sessionId}" to workspace failed: ${String(error)}`)
    }
  }
  return { sessionId: manifest.sessionId, restored, reattached, deletedAt: manifest.at }
}

/** Drop trash buckets older than the retention window. */
async function purgeTrash(ctx, root) {
  const base = join(root, TRASH_DIR)
  let buckets
  try {
    buckets = await readdir(base, { withFileTypes: true })
  } catch {
    return 0
  }
  const cutoff = Date.now() - TRASH_TTL_MS
  let purged = 0
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue
    const dir = join(base, bucket.name)
    try {
      const info = await stat(dir)
      if (info.mtimeMs < cutoff) {
        await rm(dir, { recursive: true, force: true })
        purged += 1
      }
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: purging trash "${bucket.name}" failed: ${String(error)}`)
    }
  }
  return purged
}

/** Drop the id from workspace accounting, then from the pin/archive sets. */
async function detachFromRegistry(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  const detachedFrom = []
  if (registry !== undefined && registry !== null) {
    let workspaces = []
    try {
      workspaces = registry.list()
    } catch {
      workspaces = []
    }
    for (const workspace of workspaces) {
      try {
        // Idempotent: `detachSession` writes nothing when the id is absent.
        await workspace.detachSession(sessionId)
        detachedFrom.push(workspace.id ?? 'workspace')
      } catch (error) {
        ctx.logger?.warn?.(`session-delete: detaching "${sessionId}" from workspace failed: ${String(error)}`)
      }
    }
    try {
      await registry.unarchiveSession(sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: unarchiving "${sessionId}" failed: ${String(error)}`)
    }
    try {
      await registry.unpinSession(sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`session-delete: unpinning "${sessionId}" failed: ${String(error)}`)
    }
  }
  return detachedFrom
}

/**
 * Detach a live session before its files move away. The store's public entry
 * point is `liveEntryFor`, and the entry's own `detach` is the teardown
 * `enter()` handed the owner; it removes the store row and emits
 * `session/disposed`, which the session controller forwards to clients as
 * `api-session/removed`.
 */
function detachLive(ctx, sessionId) {
  const store = ctx.get('sessions')
  const session = store?.get?.(sessionId)
  if (session === undefined) return false
  try {
    const entry = store.liveEntryFor(session)
    if (typeof entry?.detach === 'function') {
      entry.detach()
      return true
    }
  } catch (error) {
    ctx.logger?.warn?.(`session-delete: detaching live session "${sessionId}" failed: ${String(error)}`)
  }
  return false
}

/**
 * Admission: 0.3.0 routes are authorized by the web server before the handler
 * runs and the handler receives the admitted Peer; earlier releases exposed
 * `ctx.connection.requestRejection()` and the handler checked it itself. Both
 * are accepted here so one build serves 0.2.x and 0.3.x.
 */
function admitted(ctx, req, peer) {
  if (peer !== undefined) return true
  const reject = ctx.connection?.requestRejection
  if (typeof reject === 'function') return reject.call(ctx.connection, req) === undefined
  return false
}

/** Full deletion pipeline for one id: move to trash, tidy registries, notify. */
async function deleteSession(ctx, sessionId) {
  const root = sessionsRoot(ctx)
  const live = ctx.get('sessions')?.get?.(sessionId) !== undefined
  const found = await findSessionDirs(root, sessionId)
  if (found.length === 0) {
    // Nothing on disk: still tidy the registries so a stale row disappears.
    const detachedFrom = await detachFromRegistry(ctx, sessionId)
    detachLive(ctx, sessionId)
    ctx.emit('api-session/removed', sessionId)
    return { sessionId, root, trashed: [], trashToken: null, detachedFrom, live, wasLive: false }
  }
  const trashed = await moveToTrash(root, sessionId, found, [])
  const detachedFrom = await detachFromRegistry(ctx, sessionId)
  // Record the workspaces we detached from so restore can re-attach them.
  const manifestPath = join(trashed.bucket, 'manifest.json')
  await writeFile(manifestPath, JSON.stringify({ ...trashed.manifest, workspaces: detachedFrom }, null, 2), 'utf8')
  const wasLive = detachLive(ctx, sessionId)
  // Cold sessions never emit `session/disposed`, so publish the removal here;
  // for live ones the controller already did, and clients treat it as idempotent.
  ctx.emit('api-session/removed', sessionId)
  return {
    sessionId,
    root,
    trashed: trashed.entries.map((entry) => entry.from),
    trashToken: trashed.token,
    detachedFrom,
    live,
    wasLive,
  }
}

export function apply(ctx) {
  ctx.effect(() => {
    void purgeTrash(ctx, sessionsRoot(ctx)).then((count) => {
      if (count > 0) ctx.logger?.info?.(`session-delete: purged ${count} expired trash bucket(s)`)
    })
  }, 'dsh-session-menu-delete: trash retention')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: async (req, res, peer) => {
      if (!admitted(ctx, req, peer)) {
        send(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      if (req.method !== 'POST') {
        send(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      let payload
      try {
        payload = await readJson(req)
      } catch (error) {
        send(res, 400, { ok: false, error: `invalid JSON body: ${String(error?.message ?? error)}` })
        return
      }
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      if (!SESSION_ID.test(sessionId)) {
        send(res, 400, { ok: false, error: 'sessionId must look like "session-<id>"' })
        return
      }
      try {
        const value = await deleteSession(ctx, sessionId)
        send(res, 200, { ok: true, value })
      } catch (error) {
        ctx.logger?.warn?.(`session-delete: deleting "${sessionId}" failed: ${String(error)}`)
        send(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'dsh-session-menu-delete: delete route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: RESTORE_ROUTE,
    handler: async (req, res, peer) => {
      if (!admitted(ctx, req, peer)) {
        send(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      if (req.method !== 'POST') {
        send(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      let payload
      try {
        payload = await readJson(req)
      } catch (error) {
        send(res, 400, { ok: false, error: `invalid JSON body: ${String(error?.message ?? error)}` })
        return
      }
      const token = typeof payload?.token === 'string' ? payload.token.trim() : ''
      if (token === '') {
        send(res, 400, { ok: false, error: 'token is required' })
        return
      }
      try {
        const value = await restoreFromTrash(ctx, sessionsRoot(ctx), token)
        send(res, 200, { ok: true, value })
      } catch (error) {
        ctx.logger?.warn?.(`session-delete: restoring trash "${token}" failed: ${String(error)}`)
        send(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'dsh-session-menu-delete: restore route')

  ctx.logger?.info?.(`dsh-session-menu-delete: POST ${ROUTE} + ${RESTORE_ROUTE} ready (root ${sessionsRoot(ctx)})`)
}
