// LaTeX Preview worker. The PDF and Editor | PDF custom editors open one session each; a session
// belongs to the build of its main document, which compiles the editors' current (possibly
// unsaved) text over the project files and hands the PDF back in chunks.
//
// Orca gives custom editors the document text but never its path, so `latex.attach` finds the
// file by matching that text against the .tex files of the workspaces. Folders on SSH hosts take part
// only when the person lists them in the settings; one is copied into the cache first (remote.mjs)
// and built from that copy.
import { createHash, randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { locateChosen } from './chosen.mjs'
import { registerCopilot } from './copilot.mjs'
import { compileDocument, GENERATED } from './compile.mjs'
import { inputsDigest } from './inputs.mjs'
import { readPreview } from './preview.mjs'
import { createPreambleCache } from './preamble.mjs'
import { chooseEngine, resolveRoot, scanTex } from './discover.mjs'
import { scanProject } from './project.mjs'
import { createRemoteMirror, parseSshFolders, pruneStaleCopies } from './remote.mjs'
import { createSynctex, samePath } from './synctex.mjs'
import { detectTools } from './tools.mjs'

let copilot

const CHUNK_BYTES = 600 * 1024 // 800 KiB of base64, inside the 1 MiB answer limit.
const MAX_CHAINED_REBUILDS = 3
const WAIT_MS = 25_000 // a long poll answers within this, changed or not
const SESSION_TTL_MS = 90_000 // a session that stops polling (its tab closed) is dropped
const BUILD_LINGER_MS = 60_000 // keep a build's PDF a while so switching views is instant
const INDEX_TTL_MS = 20_000
const REMOTE_SYNC_MS = 4_000 // how often a remote build looks for changed files on its host
const REMOTE_COPY_TTL_MS = 14 * 24 * 60 * 60 * 1000 // a copy of a remote workspace unused this long is deleted
// Each OS's own cache folder: %LOCALAPPDATA% on Windows, ~/Library/Caches on macOS, XDG elsewhere.
const CACHE_ROOT = path.join(
  process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'orca-latex-preview'
)

const hash = (text) => createHash('sha256').update(text).digest('hex')
const coded = (code, message) => Object.assign(new Error(message), { code })

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default async function activate(orca) {
  const setting = async (key, fallback) => {
    try {
      return (await orca.settings.get(key)) ?? fallback
    } catch {
      return fallback
    }
  }

  let toolInfo = await detectTools(await setting('texBinDir', ''))
  orca.log(`node ${process.version}; tools ${JSON.stringify(toolInfo.tools)}`)

  /** @type {Map<string, any>} main document path -> build */
  const builds = new Map()
  /** @type {Map<string, any>} session id -> { id, panelId, file, build, lastSeen } */
  const sessions = new Map()
  copilot = registerCopilot(orca, sessions)
  let pdfRev = Date.now() // a reconnecting editor may still have the previous worker's first PDF
  const preambleCache = createPreambleCache()
  const remote = createRemoteMirror({ cacheRoot: CACHE_ROOT, log: (message) => orca.log(message) })

  // Copies of remote workspaces not used for two weeks are deleted, at start and once a day.
  const pruneRemoteCopies = () =>
    pruneStaleCopies(path.join(CACHE_ROOT, 'remote'), {
      maxAgeMs: REMOTE_COPY_TTL_MS,
      keep: new Set([...builds.values()].map((build) => build.workspace?.remote && build.workspace.path).filter(Boolean))
    }).then(
      (removed) => removed.length && orca.log(`deleted ${removed.length} unused copies of remote workspaces`),
      (error) => orca.log(`cleaning remote copies failed: ${error.message}`)
    )
  void pruneRemoteCopies()
  setInterval(pruneRemoteCopies, 24 * 60 * 60 * 1000).unref?.()

  // ------------------------------------------------------------------ workspaces and files

  /** The folders on SSH hosts listed in the settings: none unless the person adds one. */
  const sshFolders = async () => parseSshFolders(await setting('sshFolders', ''))

  async function workspaces() {
    if (!orca.host.has('workspace.list')) return { focused: null, all: [], problems: [] }
    const [list, context, ssh] = await Promise.all([
      orca.host.call('workspace.list', {}),
      orca.host.has('workspace.readContext') ? orca.host.call('workspace.readContext', {}).catch(() => null) : null,
      sshFolders()
    ])
    // This machine's folders are read in place. A folder on an SSH host is read from a copy in the
    // cache: `path` is that copy, `remote` says where it comes from.
    const usable = list.workspaces.filter((workspace) => !workspace.hostId || workspace.hostId === 'local')
    const onSsh = list.workspaces.filter((workspace) => String(workspace.hostId).startsWith('ssh:'))
    for (const folder of ssh.folders) {
      // Orca's own entry for the folder, which can open its files. Orca does not say which host it
      // is on, so only a path that one workspace has counts.
      const known = onSsh.filter((workspace) => path.posix.normalize(workspace.path).replace(/\/+$/, '') === folder.path)
      const entry = known.length === 1 ? known[0] : null
      usable.push({
        id: entry?.id ?? `ssh-folder:${folder.host.id}:${folder.path}`,
        name: entry?.name ?? path.posix.basename(folder.path),
        branch: entry?.branch ?? null,
        openable: entry !== null,
        path: path.join(CACHE_ROOT, 'remote', hash(`${folder.host.id}\0${folder.path}`).slice(0, 16)),
        remote: folder
      })
    }
    const problems = [...ssh.problems]
    const covered = (workspace) => ssh.folders.some((folder) => `${workspace.path}/`.startsWith(`${folder.path}/`))
    const left = onSsh.filter((workspace) => !covered(workspace))
    if (left.length > 0) {
      const names = left.slice(0, 3).map((workspace) => workspace.name).join(', ')
      problems.push(`${names}${left.length > 3 ? ` and ${left.length - 3} more` : ''}: on an SSH host, which the plugin reads only if you add the folder to "SSH folders" in its settings`)
    }
    let focused = null
    if (context) {
      const byName = usable.filter((workspace) => workspace.name === context.displayName)
      focused = byName.find((workspace) => !context.branch || workspace.branch === context.branch) ?? byName[0] ?? null
    }
    // The focused workspace first, then this machine's, then remote ones.
    const rank = (workspace) => (workspace === focused ? 0 : workspace.remote ? 2 : 1)
    usable.sort((a, b) => rank(a) - rank(b))
    return { focused, all: usable, problems }
  }

  /** Copies a remote workspace's files into its local copy (`scope` 'tex' or 'full'). */
  function syncRemote(workspace, scope, signal) {
    return remote.sync({ host: workspace.remote.host, remotePath: workspace.remote.path, localPath: workspace.path, scope, signal })
  }

  const indexCache = new Map() // workspace path -> { at, files, dirs }
  async function texIndex(workspace) {
    const cached = indexCache.get(workspace.path)
    if (cached && Date.now() - cached.at < INDEX_TTL_MS) return cached
    if (workspace.remote) await syncRemote(workspace, 'tex')
    const { docs, dirs } = await scanTex(workspace.path, true)
    const entry = { at: Date.now(), files: docs.map((doc) => doc.path), dirs }
    indexCache.set(workspace.path, entry)
    return entry
  }

  /** Lines shared between two texts, as a fraction of the longer one. */
  function similarity(a, b) {
    const left = a.split('\n')
    const right = new Map()
    for (const line of b.split('\n')) right.set(line, (right.get(line) ?? 0) + 1)
    let shared = 0
    for (const line of left) {
      const count = right.get(line)
      if (count) {
        shared += 1
        right.set(line, count - 1)
      }
    }
    return shared / Math.max(left.length, b.split('\n').length, 1)
  }

  /** Finds the file whose content is `text`, or the files it most resembles. */
  async function locate(text) {
    const { focused, all, problems } = await workspaces()
    const size = Buffer.byteLength(text)
    const exact = []
    const scored = []
    const indexes = new Map()
    const index = (workspace) => {
      if (!indexes.has(workspace)) {
        const read = texIndex(workspace).catch((error) => {
          problems.push(`${workspace.name}: ${error.message}`)
          orca.log(`cannot read ${workspace.name} (${workspace.remote?.path ?? workspace.path}): ${error.message}`)
          return { files: [] }
        })
        indexes.set(workspace, read)
      }
      return indexes.get(workspace)
    }
    for (const workspace of all) {
      // Remote workspaces come last; once one is needed, all of them are copied at once.
      if (workspace.remote && workspace !== focused) for (const other of all) if (other.remote) void index(other)
      const { files } = await index(workspace)
      for (const file of files) {
        let info
        try {
          info = await stat(file)
        } catch {
          continue
        }
        if (info.size > 4 * 1024 * 1024) continue
        const content = await readFile(file, 'utf8').catch(() => null)
        if (content === null) continue
        if (info.size === size && content === text) exact.push({ file, workspace })
        else if (exact.length === 0) scored.push({ file, workspace, score: similarity(text, content) })
      }
      // The focused workspace is scanned first; an exact match there settles it.
      if (exact.length > 0 && workspace === focused) break
    }
    const describe = ({ file, workspace }) => ({
      path: file,
      label: `${path.basename(workspace.remote?.path ?? workspace.path)}/${path.relative(workspace.path, file).split(path.sep).join('/')}`,
      workspaceId: workspace.id
    })
    if (exact.length === 1) return { match: exact[0], candidates: [], problems }
    if (exact.length > 1) {
      const inFocus = exact.filter((entry) => entry.workspace === focused)
      if (inFocus.length === 1) return { match: inFocus[0], candidates: [], problems }
      return { match: null, candidates: exact.map(describe), problems }
    }
    scored.sort((a, b) => b.score - a.score)
    const best = scored[0]
    // Unsaved edits: take a clear winner, otherwise let the person choose.
    if (best && best.score >= 0.6 && (!scored[1] || best.score - scored[1].score >= 0.15)) {
      return { match: best, candidates: [], problems }
    }
    return { match: null, candidates: scored.filter((entry) => entry.score > 0.05).slice(0, 12).map(describe), problems }
  }

  async function workspaceFor(file, workspaceId) {
    const { all } = await workspaces()
    return (
      all.find((workspace) => workspace.id === workspaceId) ??
      all.find((workspace) => file.startsWith(workspace.path + path.sep)) ??
      null
    )
  }

  // ------------------------------------------------------------------ builds

  function snapshot(build) {
    if (!build) return null
    const r = build.result
    // A worker restart assigns a new revision even when the local PDF is identical.
    if (build.pdf && !build.workspace?.remote) build.pdf.digest ??= hash(build.pdf.bytes)
    return {
      version: build.version,
      root: build.root,
      name: path.basename(build.root),
      engine: build.engine,
      status: build.status,
      rev: build.pdf ? build.pdf.rev : 0,
      pdfDigest: build.pdf?.digest ?? null, // Orca refuses an answer with an undefined value
      pdfSize: build.pdf ? build.pdf.bytes.length : 0,
      chunks: build.pdf ? Math.ceil(build.pdf.bytes.length / CHUNK_BYTES) : 0,
      outDir: build.outDir,
      upload: build.upload ?? null,
      result: r
        ? {
            ok: r.ok,
            produced: r.produced,
            cached: r.cached ?? false,
            durationMs: r.durationMs,
            usedLatexmk: r.usedLatexmk,
            usedPreamble: r.usedPreamble ?? false,
            issues: r.issues,
            requirements: r.requirements ?? [],
            logTail: r.logTail.slice(-8000)
          }
        : null
    }
  }

  function changed(build) {
    build.version += 1
    const waiters = build.waiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  // Opening a build waits for a remote copy, so two views opening at once share one build.
  const opening = new Map() // main document path -> promise of its build
  async function getBuild(root, workspace) {
    const build = builds.get(root)
    if (build) {
      clearTimeout(build.linger)
      return build
    }
    if (!opening.has(root)) opening.set(root, openBuild(root, workspace).finally(() => opening.delete(root)))
    return opening.get(root)
  }

  async function openBuild(root, workspace) {
    let build
    const rootDir = path.dirname(root)
    const projectDir = workspace && root.startsWith(workspace.path + path.sep) ? workspace.path : rootDir
    const cacheDir = path.join(CACHE_ROOT, hash(root).slice(0, 16))
    const outSetting = String(await setting('outDir', '')).trim()
    build = {
      root,
      rootDir,
      projectDir,
      workspace: workspace ?? null,
      cacheDir,
      overlayDir: path.join(cacheDir, 'overlay'),
      outDir: outSetting ? path.resolve(rootDir, outSetting) : path.join(cacheDir, 'out'),
      engine: await chooseEngine(root, await setting('engine', 'auto')),
      status: 'idle',
      version: 1,
      pdf: null,
      result: null,
      compiling: false,
      lookup: 0,
      queued: false,
      chain: 0,
      overlays: new Map(), // absolute source path -> unsaved text
      saved: new Map(), // absolute source path -> the text a save just wrote, already built
      sessions: new Set(),
      waiters: [],
      abort: new AbortController()
    }
    build.synctex = createSynctex({
      synctexPath: path.join(build.outDir, `${path.basename(root).replace(/\.[^.]+$/, '')}.synctex.gz`),
      rootDir,
      overlayDir: build.overlayDir
    })
    if (build.workspace?.remote) {
      // Everything the build reads, before the first build and the watcher; then a copy every few
      // seconds, whose changed files reach the watcher like any edit on disk.
      await syncBuild(build)
      build.remoteTimer = setInterval(() => {
        if (build.compiling || !isOnScreen(build)) return
        syncBuild(build).then(
          () => (build.remoteError = null),
          (error) => {
            if (build.remoteError !== error.message) orca.log(`sync of ${build.workspace.name} failed: ${error.message}`)
            build.remoteError = error.message
          }
        )
      }, REMOTE_SYNC_MS)
      build.remoteTimer.unref?.()
    }
    builds.set(root, build)
    startWatching(build)
    return build
  }

  // ------------------------------------------------------------------ remote builds

  /** The main document's PDF, relative to the workspace (`/`-separated). */
  const pdfRel = (build) =>
    path.relative(build.workspace.path, build.root.replace(/\.[^.\\/]+$/, '.pdf')).split(path.sep).join('/')

  /** Whether the build's folder is still listed in the settings; taking it out ends all contact. */
  async function stillListed({ remote: { host, path: folder } }) {
    return (await sshFolders()).folders.some((listed) => listed.host.id === host.id && listed.path === folder)
  }

  /** Copies the build's workspace from its host, except the PDF this plugin uploads there. */
  async function syncBuild(build) {
    const workspace = build.workspace
    if (!(await stillListed(workspace))) throw new Error('the folder is no longer in "SSH folders" in the settings')
    return remote.sync({
      host: workspace.remote.host,
      remotePath: workspace.remote.path,
      localPath: workspace.path,
      scope: 'full',
      signal: build.abort.signal,
      exclude: [pdfRel(build)]
    })
  }

  /** Whether the PDF was built from what is saved now: no unsaved text then, or only text saved since. */
  async function builtFromSaved(build) {
    for (const [file, text] of build.pdf.sources) {
      if ((await readFile(file, 'utf8').catch(() => null)) !== text) return false
    }
    return true
  }

  /**
   * Puts the PDF next to the main file on the SSH host, once it was built from saved text and
   * without errors, so the host's PDF matches the host's sources. One upload at a time; a newer
   * PDF waits for the running one.
   */
  async function uploadPdf(build) {
    if (!build.workspace?.remote || build.compiling) return
    if (!(await setting('uploadPdf', false)) || !(await stillListed(build.workspace))) {
      if (build.upload) {
        build.upload = null
        changed(build)
      }
      return
    }
    const workspace = build.workspace
    const host = workspace.remote.host.name
    const rel = pdfRel(build)
    if (build.status !== 'ok' || !build.pdf) {
      // The host keeps the last PDF built without errors.
      if (build.upload?.state !== 'held') {
        build.upload = { state: 'held', host, file: rel }
        changed(build)
      }
      return
    }
    if (build.overlays.size > 0 || !(await builtFromSaved(build))) {
      if (build.upload?.state !== 'unsaved') {
        build.upload = { state: 'unsaved', host, file: rel }
        changed(build)
      }
      return
    }
    if (build.upload?.rev === build.pdf.rev && build.upload.state === 'synced') return
    if (build.uploading) {
      build.uploadAgain = true
      return
    }
    const pdf = build.pdf
    build.uploading = true
    build.upload = { state: 'syncing', host, file: rel, rev: pdf.rev }
    changed(build)
    try {
      const sshHost = workspace.remote.host
      const remoteFile = path.posix.join(workspace.remote.path, rel)
      // Built from the same files as the PDF last put there, which is still there: nothing to send.
      const last = pdf.inputs ? await remote.uploadRecord(sshHost, remoteFile) : null
      if (last?.inputs === pdf.inputs && (await remote.remoteSize({ host: sshHost, remoteFile, signal: build.abort.signal })) === last.size) {
        build.upload = { state: 'synced', host, file: rel, rev: pdf.rev, at: last.at, unchanged: true }
      } else {
        await remote.upload({ host: sshHost, remoteFile, bytes: pdf.bytes, signal: build.abort.signal })
        if (pdf.inputs) await remote.rememberUpload(sshHost, remoteFile, { inputs: pdf.inputs, size: pdf.bytes.length })
        build.upload = { state: 'synced', host, file: rel, rev: pdf.rev, at: Date.now() }
        orca.log(`uploaded ${rel} to ${host}`)
      }
    } catch (error) {
      build.upload = { state: 'failed', host, file: rel, rev: pdf.rev, message: error.message }
      orca.log(`upload of ${rel} to ${host} failed: ${error.message}`)
    } finally {
      build.uploading = false
    }
    if (!builds.has(build.root)) return
    changed(build)
    if (build.uploadAgain) {
      build.uploadAgain = false
      void uploadPdf(build)
    }
  }

  /** Whether a view of the build is visible; a remote build stops copying while none is. */
  function isOnScreen(build) {
    return [...build.sessions].some((id) => sessions.get(id)?.visible !== false)
  }

  function dropBuild(build) {
    clearTimeout(build.debounce)
    clearTimeout(build.linger)
    clearInterval(build.remoteTimer)
    build.abort.abort()
    try {
      build.watcher?.close()
    } catch {
      // Already closed.
    }
    changed(build)
    builds.delete(build.root)
  }

  function scheduleBuild(build, delay) {
    clearTimeout(build.debounce)
    build.lookup += 1
    build.debounce = setTimeout(() => {
      build.debounce = null
      void runBuild(build)
    }, delay)
  }

  // Switching tabs recreates the editor. A local PDF can outlive both the
  // in-memory build and the worker. Check it against the current buffers first.
  async function resumePreview(build, file, edited) {
    if (build.compiling) {
      if (edited && build.activeOverlays.get(file) !== build.overlays.get(file)) build.queued = true
      return
    }
    if (build.debounce) return
    const canRestore = !build.workspace?.remote && (!build.result || build.result.ok)
    if (!canRestore && build.result && !edited) return
    const lookup = ++build.lookup
    let cached = null
    if (canRestore) {
      const useLatexmk = toolInfo.tools.latexmk && (await setting('useLatexmk', true))
      cached = await readPreview(build, Boolean(useLatexmk))
    }
    // A newer attach, edit or manual compile takes precedence over this lookup.
    if (build.lookup !== lookup || build.abort.signal.aborted) return
    if (!cached) {
      build.trigger = `opened ${path.basename(file)}`
      scheduleBuild(build, 0)
      return
    }
    if (build.pdf?.bytes === cached.bytes) {
      build.result.cached = true
      return
    }
    build.pdf = { rev: ++pdfRev, mtime: cached.mtime, bytes: cached.bytes, sources: new Map(build.overlays) }
    build.result = cached.result
    build.status = 'ok'
    changed(build)
    orca.log(`${path.basename(build.root)}: reused PDF`)
  }

  /** Writes the unsaved buffers where TeX looks first, mirroring their project paths. */
  async function writeOverlays(build) {
    await rm(build.overlayDir, { recursive: true, force: true })
    await mkdir(build.overlayDir, { recursive: true })
    for (const [file, text] of build.activeOverlays) {
      const rel = path.relative(build.rootDir, file)
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue // outside the project: TeX reads it from disk
      const target = path.join(build.overlayDir, rel)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, text)
    }
  }

  /** \include writes an .aux per folder, which must exist in the output folder. */
  async function mirrorFolders(build) {
    if (build.outDir === build.rootDir) return
    const { dirs } = await scanTex(build.rootDir, true)
    for (const dir of dirs) {
      const rel = path.relative(build.rootDir, dir)
      if (!rel.startsWith('..')) await mkdir(path.join(build.outDir, rel), { recursive: true })
    }
  }

  async function runBuild(build, { chained = false } = {}) {
    if (!builds.has(build.root)) return
    if (build.compiling) {
      build.queued = true
      return
    }
    build.compiling = true
    build.activeOverlays = new Map(build.overlays)
    build.queued = false
    build.status = 'compiling'
    build.chain = chained ? build.chain + 1 : 0
    changed(build)
    try {
      await mkdir(build.outDir, { recursive: true })
      await Promise.all([writeOverlays(build), mirrorFolders(build)])
      const result = await compileDocument({
        root: build.root,
        engine: build.engine,
        tools: toolInfo.tools,
        tex: toolInfo.tex,
        searchDirs: toolInfo.dirs,
        useLatexmk: await setting('useLatexmk', true),
        outDir: build.outDir,
        overlayDir: build.overlayDir,
        shellEscape: await setting('shellEscape', false),
        trustProjectLatexmkrc: await setting('trustProjectLatexmkrc', false),
        preambleCache: (await setting('precompilePreamble', true)) ? preambleCache : null,
        signal: build.abort.signal
      })
      if (!builds.has(build.root)) return
      build.result = result
      if (result.pdfPath && (!build.pdf || build.pdf.mtime !== result.pdfMtime)) {
        pdfRev += 1
        build.pdf = { rev: pdfRev, mtime: result.pdfMtime, bytes: await readFile(result.pdfPath), sources: build.activeOverlays }
        if (build.workspace?.remote) {
          // What it was built from, so an upload of a PDF from the same files can be skipped.
          build.pdf.inputs = await inputsDigest({
            flsPath: result.pdfPath.replace(/\.pdf$/, '.fls'),
            projectDir: build.projectDir,
            rootDir: build.rootDir,
            overlayDir: build.overlayDir,
            outDir: build.outDir,
            extra: build.engine
          }).catch(() => null)
        }
      }
      build.status = result.ok ? 'ok' : result.produced ? 'warnings' : 'failed'
      // Spelled out in the plugin log too, for anyone (or any agent) reading `orca plugin logs`.
      for (const requirement of result.requirements ?? []) {
        orca.log(`[requirement] ${requirement.title}. ${requirement.detail} Install on ${requirement.system}: ${requirement.install.join(' | ') || 'nothing to install'}`)
      }
      orca.log(
        `${path.basename(build.root)}: ${build.status} in ${result.durationMs} ms, ${result.issues.length} issues` +
          (build.trigger ? ` (${build.trigger})` : '')
      )
    } catch (error) {
      build.status = 'failed'
      build.result = {
        ok: false,
        produced: false,
        durationMs: 0,
        usedLatexmk: false,
        issues: [{ severity: 'error', file: null, line: null, message: `Build crashed: ${error.message}` }],
        logTail: String(error.stack ?? error)
      }
    } finally {
      build.compiling = false
      build.activeOverlays = null
      build.trigger = null
    }
    changed(build)
    if (!build.queued) void uploadPdf(build)
    if (build.queued) {
      // Edits arrived during the build. A build that keeps re-triggering itself (a package that
      // writes a source file) stops after a few rounds instead of looping.
      if (build.chain < MAX_CHAINED_REBUILDS) void runBuild(build, { chained: true })
      else build.queued = false
    }
  }

  const SOURCE_EXTS = new Set(['.tex', '.bib', '.sty', '.cls', '.bst', '.ltx'])
  function isSourceChange(build, filename) {
    if (!filename) return true
    const parts = filename.split(path.sep)
    if (parts.some((part) => part === '.git' || part === 'node_modules' || part.startsWith('_minted') || part === 'svg-inkscape')) {
      return false
    }
    const full = path.resolve(build.projectDir, filename)
    if (build.outDir !== build.rootDir && (full === build.outDir || full.startsWith(build.outDir + path.sep))) return false
    const name = path.basename(filename).toLowerCase()
    if (name.includes('(busy)') || name.endsWith('~') || name.startsWith('.#') || name.startsWith('.~')) return false
    // The copy of a remote workspace: its "last used" marker, and rsync's temporary files.
    if (name.startsWith('.orca-latex-preview') || (build.workspace?.remote && /^\..+\.[a-z0-9]{6}$/.test(name))) return false
    if (name.endsWith('.synctex.gz') || name.endsWith('.run.xml')) return false
    const ext = path.extname(name)
    if (GENERATED.has(ext)) return false
    // When the output is beside the source, filter generated files individually.
    if (build.outDir === build.rootDir && (!ext || ext === '.fmt')) return false
    // A PDF next to the main file is an earlier build of it (yours or another tool's).
    const rootBase = path.basename(build.root).replace(/\.[^.]+$/, '').toLowerCase()
    if (path.dirname(full) === build.rootDir && name.startsWith(`${rootBase}.`) && !SOURCE_EXTS.has(ext)) return false
    return true
  }

  function startWatching(build) {
    const onChange = async (_event, filename) => {
      const name = filename ? String(filename) : ''
      if (!builds.has(build.root) || !isSourceChange(build, name)) return
      // A save of a file open in an editor matches its overlay: nothing new to build. A save is
      // often reported twice (a rename, then a change), and both reports can be read at once, so
      // the checks run after the read: the second one finds the text just saved, already built.
      const full = path.resolve(build.projectDir, name)
      if (build.overlays.has(full) || build.saved.has(full)) {
        const disk = await readFile(full, 'utf8').catch(() => null)
        if (build.overlays.has(full) && disk === build.overlays.get(full)) {
          build.overlays.delete(full)
          build.saved.set(full, disk)
          // Saved: the PDF on screen now matches the files on disk (or on the host).
          void uploadPdf(build)
          return
        }
        if (!build.overlays.has(full) && disk !== null && disk === build.saved.get(full)) return
        build.saved.delete(full)
      }
      if (!(await setting('autoCompile', true))) return
      if (build.compiling) {
        build.queued = true
        return
      }
      build.trigger = `changed on disk: ${name}`
      scheduleBuild(build, Number(await setting('debounceMs', 400)))
    }
    try {
      build.watcher = watch(build.projectDir, { recursive: true }, onChange)
    } catch (error) {
      orca.log(`recursive watch unavailable (${error.message}); watching ${build.projectDir} only`)
      build.watcher = watch(build.projectDir, onChange)
    }
    build.watcher.on('error', (error) => orca.log(`watch error: ${error.message}`))
  }

  // ------------------------------------------------------------------ sessions

  function sessionOf(id) {
    const session = sessions.get(id)
    if (!session) throw coded('invalid_params', 'session_lost: the worker restarted.')
    session.lastSeen = Date.now()
    return session
  }

  function detach(session) {
    copilot.close(session.id)
    sessions.delete(session.id)
    const build = session.build
    build.sessions.delete(session.id)
    if (![...build.sessions].some((id) => sessions.get(id)?.file === session.file)) build.overlays.delete(session.file)
    if (build.sessions.size === 0) {
      clearTimeout(build.linger)
      build.linger = setTimeout(() => {
        if (build.sessions.size === 0) dropBuild(build)
      }, BUILD_LINGER_MS)
    }
  }

  // Orca caps a request from an editor at 64 KiB, so a long document arrives in parts
  // (`latex.text`) and `latex.attach` or `latex.update` then names the upload instead of the text.
  const uploads = new Map()
  const UPLOAD_TTL_MS = 60_000
  const MAX_UPLOAD_PARTS = 4096

  function takeText({ text, textId }) {
    if (textId === undefined) return text
    const upload = uploads.get(textId)
    uploads.delete(textId)
    if (!upload || upload.received !== upload.parts.length) throw coded('invalid_params', 'The document text did not arrive in full; try again.')
    return upload.parts.join('')
  }

  setInterval(() => {
    const now = Date.now()
    for (const session of sessions.values()) {
      if (now - session.lastSeen > SESSION_TTL_MS) detach(session)
    }
    for (const [id, upload] of uploads) {
      if (now - upload.at > UPLOAD_TTL_MS) uploads.delete(id)
    }
  }, 15_000).unref?.()

  async function setOverlay(build, file, text) {
    const disk = await readFile(file, 'utf8').catch(() => null)
    const before = build.overlays.get(file) ?? disk
    build.saved.delete(file)
    if (disk === text) build.overlays.delete(file)
    else build.overlays.set(file, text)
    return before !== text
  }

  orca.panels.handle('latex.text', async ({ uploadId, index, count, part }) => {
    if (typeof uploadId !== 'string' || typeof part !== 'string' || !Number.isInteger(count) || count < 1 || count > MAX_UPLOAD_PARTS || !Number.isInteger(index) || index < 0 || index >= count) {
      throw coded('invalid_params', 'Bad document part.')
    }
    let upload = uploads.get(uploadId)
    if (!upload) {
      upload = { parts: new Array(count), received: 0, at: Date.now() }
      uploads.set(uploadId, upload)
    }
    if (upload.parts.length !== count) throw coded('invalid_params', 'Bad document part.')
    if (upload.parts[index] === undefined) upload.received += 1
    upload.parts[index] = part
    return { ok: true }
  })

  orca.panels.handle('latex.checkFolders', async ({ folders }) => ({ problems: parseSshFolders(folders).problems }))

  orca.panels.handle('latex.attach', async (input, { panel } = {}) => {
    const { path: chosen, workspaceId } = input
    const text = takeText(input)
    let file
    let workspace
    if (chosen) {
      const found = await locateChosen(chosen, { workspaces: (await workspaces()).all, copy: (remoteOne) => syncRemote(remoteOne, 'tex') })
      file = found.file
      workspace = found.workspace ?? (await workspaceFor(file, workspaceId))
    } else {
      const { match, candidates, problems } = await locate(String(text ?? ''))
      if (!match) return { sessionId: null, candidates, problems }
      file = match.file
      workspace = match.workspace
    }
    const root = await resolveRoot(file, workspace?.path)
    const build = await getBuild(root, workspace)
    const session = { id: randomUUID(), panelId: panel?.id, file, build, lastSeen: Date.now() }
    sessions.set(session.id, session)
    build.sessions.add(session.id)
    const edited = typeof text === 'string' ? await setOverlay(build, file, text) : false
    await resumePreview(build, file, edited)
    orca.log(`attached ${file} (main ${root})`)
    const pending = pendingJumps.get(path.normalize(file))
    pendingJumps.delete(path.normalize(file))
    for (const [key, jump] of pendingJumps) if (Date.now() - jump.at > JUMP_TTL_MS) pendingJumps.delete(key)
    return {
      sessionId: session.id,
      local: !!workspace && !workspace.remote,
      file,
      rel: workspace ? path.relative(workspace.path, file) : path.basename(file),
      relToRoot: path.relative(path.dirname(root), file).split(path.sep).join('/'),
      state: snapshot(build),
      jump: pending && Date.now() - pending.at < JUMP_TTL_MS ? { line: pending.line } : null
    }
  })

  orca.panels.handle('latex.update', async (input) => {
    const session = sessionOf(input.sessionId)
    const text = takeText(input)
    const build = session.build
    if (await setOverlay(build, session.file, String(text))) {
      if (await setting('autoCompile', true)) {
        build.trigger = `edited ${path.basename(session.file)}`
        if (build.compiling) build.queued = true
        else scheduleBuild(build, Number(await setting('debounceMs', 400)))
      }
    }
    return { ok: true }
  })

  orca.panels.handle('latex.wait', async ({ sessionId, since }, { signal } = {}) => {
    const session = sessionOf(sessionId)
    const build = session.build
    if (build.version === since) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, WAIT_MS)
        const done = () => {
          clearTimeout(timer)
          resolve()
        }
        build.waiters.push(done)
        signal?.addEventListener('abort', done, { once: true })
      })
    }
    session.lastSeen = Date.now()
    const state = snapshot(build)
    if (session.jump) {
      state.jump = session.jump
      session.jump = null
    }
    return state
  })

  // A jump to a line of another file (from the PDF, an issue, the outline): Orca opens the file,
  // and a LaTeX view of it moves to the line, whether already open or opened within a minute.
  const pendingJumps = new Map() // absolute file -> { line, at }
  const JUMP_TTL_MS = 60_000

  orca.panels.handle('latex.open', async ({ sessionId, file, line }) => {
    const session = sessionOf(sessionId)
    const build = session.build
    const target = path.resolve(build.rootDir, String(file))
    const lineNumber = Math.max(1, Number(line) || 1)
    let notified = false
    for (const other of sessions.values()) {
      if (other !== session && samePath(other.file, target)) {
        other.jump = { line: lineNumber, at: Date.now() }
        notified = true
      }
    }
    if (notified) changed(build)
    else pendingJumps.set(path.normalize(target), { line: lineNumber, at: Date.now() })
    const workspace = build.workspace ?? (await workspaceFor(target))
    const rel = workspace ? path.relative(workspace.path, target) : null
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { opened: false, reason: 'outside', rel: path.basename(target) }
    // An SSH folder that is not a workspace of Orca is not one `editor.open` can name.
    if (!orca.host.has('editor.open') || workspace.openable === false) return { opened: false, reason: 'unsupported', rel }
    try {
      await orca.host.call('editor.open', { workspaceId: workspace.id, path: rel.split(path.sep).join('/') })
      return { opened: true, rel }
    } catch (error) {
      return { opened: false, reason: error.code ?? 'failed', message: error.message, rel }
    }
  })

  orca.panels.handle('latex.compile', async ({ sessionId }) => {
    const build = sessionOf(sessionId).build
    toolInfo = await detectTools(await setting('texBinDir', ''))
    build.engine = await chooseEngine(build.root, await setting('engine', 'auto'))
    build.trigger = 'recompile'
    scheduleBuild(build, 0)
    return snapshot(build)
  })

  orca.panels.handle('latex.visibility', async ({ sessionId, visible }) => {
    const session = sessionOf(sessionId)
    const wasOnScreen = isOnScreen(session.build)
    session.visible = Boolean(visible)
    const build = session.build
    // Back on screen: pick up what changed on the host meanwhile, without waiting for the timer.
    if (!wasOnScreen && isOnScreen(build) && build.workspace?.remote && !build.compiling) {
      syncBuild(build).catch((error) => orca.log(`sync of ${build.workspace.name} failed: ${error.message}`))
    }
    return { ok: true }
  })

  orca.panels.handle('latex.detach', async ({ sessionId }) => {
    const session = sessions.get(sessionId)
    if (session) detach(session)
    return { ok: true }
  })

  orca.panels.handle('latex.chunk', async ({ sessionId, rev, index }) => {
    const pdf = sessionOf(sessionId).build.pdf
    if (!pdf || pdf.rev !== rev) throw coded('conflict', 'That PDF was replaced by a newer build.')
    const start = index * CHUNK_BYTES
    if (!Number.isInteger(index) || index < 0 || start >= pdf.bytes.length) throw coded('invalid_params', 'Chunk out of range.')
    return { data: pdf.bytes.subarray(start, start + CHUNK_BYTES).toString('base64') }
  })

  orca.panels.handle('latex.project', async ({ sessionId }) => {
    const session = sessionOf(sessionId)
    const build = session.build
    // Rescanned at most once per build state, unless the session's own text changed since.
    const key = `${build.version}|${build.overlays.get(session.file)?.length ?? -1}`
    if (build.project?.key !== key) build.project = { key, data: await scanProject(build) }
    return build.project.data
  })

  orca.panels.handle('latex.syncForward', async ({ sessionId, file, line }) => {
    const session = sessionOf(sessionId)
    return session.build.synctex.forward(file ? path.resolve(session.build.rootDir, file) : session.file, Number(line))
  })

  orca.panels.handle('latex.scrollMap', async ({ sessionId, rev, offset = 0 }) => {
    const session = sessionOf(sessionId)
    const { build } = session
    if (build.compiling || build.pdf?.rev !== rev) return null
    if (session.scrollMap?.rev !== rev) {
      const rows = await build.synctex.scrollMap(session.file)
      if (build.compiling || build.pdf?.rev !== rev) return null
      session.scrollMap = { rev, rows }
    }
    // Keep even book-length maps within the answer limit.
    const rows = session.scrollMap.rows.slice(offset, offset + 16000)
    return { rows, more: offset + rows.length < session.scrollMap.rows.length }
  })

  orca.panels.handle('latex.syncInverse', async ({ sessionId, page, x, y }) => {
    const session = sessionOf(sessionId)
    const hit = await session.build.synctex.inverse(Number(page), Number(x), Number(y))
    if (!hit?.file) return null
    return {
      ...hit,
      rel: path.relative(session.build.rootDir, hit.file).split(path.sep).join('/'),
      thisFile: samePath(hit.file, session.file)
    }
  })

  orca.panels.handle('latex.diagnostics', async () => ({
    api: orca.api,
    node: process.version,
    granted: orca.grantedCapabilities,
    tools: toolInfo,
    workspaces: orca.host.has('workspace.list')
      ? await orca.host.call('workspace.list', {}).catch((error) => ({ error: error.message }))
      : 'workspace.list unavailable',
    context: orca.host.has('workspace.readContext') ? await orca.host.call('workspace.readContext', {}).catch((error) => ({ error: error.message })) : null,
    builds: [...builds.values()].map((build) => ({
      ...snapshot(build),
      sessions: build.sessions.size,
      overlays: [...build.overlays.keys()]
    })),
    sessions: sessions.size
  }))
}

export function deactivate() {
  copilot?.dispose()
}
