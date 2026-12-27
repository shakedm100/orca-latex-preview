// Folders on SSH hosts, which the person lists in the plugin's settings; none are listed at first,
// and then nothing here runs. The build runs on this machine, so the plugin copies a folder's TeX
// sources and figures into its cache with OpenSSH (rsync, or tar when rsync is missing) and
// compiles that copy. How to log in is OpenSSH's business (~/.ssh/config): the plugin reads no
// connection settings, from Orca or elsewhere.
import { spawn } from 'node:child_process'
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Folders never copied: the same ones the local scan skips. Hidden folders are skipped too. */
export const SKIP_DIRS = ['node_modules', 'build', 'dist', 'out', 'target', 'vendor', '__pycache__']

/** What a build can read: sources, styles, bibliographies, figures and data for plots. */
const BUILD_EXTS = [
  'tex', 'ltx', 'bib', 'sty', 'cls', 'clo', 'bst', 'bbx', 'cbx', 'lbx', 'dbx', 'def', 'cfg', 'fd', 'ldf', 'ist',
  'tikz', 'pgf', 'png', 'jpg', 'jpeg', 'pdf', 'eps', 'ps', 'svg', 'gif', 'bmp', 'tif', 'tiff',
  'csv', 'tsv', 'dat', 'txt', 'table', 'mps'
]
const BUILD_NAMES = ['latexmkrc', '.latexmkrc']
const MAX_FILE = '50M'

// ------------------------------------------------------------------ the folders in the settings

const HOST = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/ // never a leading "-", which ssh would read as an option
const USER = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/

/**
 * The folders of the `sshFolders` setting, one per line: `host:/folder`, `user@host:/folder` or
 * `ssh://user@host:port/folder`. Empty lines and lines starting with # are skipped; lines that
 * cannot be read are described in `problems`.
 */
export function parseSshFolders(text) {
  const folders = []
  const problems = []
  const seen = new Set()
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match =
      /^ssh:\/\/(?:(?<user>[^@/]+)@)?(?<name>[^:/@]+)(?::(?<port>\d+))?(?<folder>\/.*)$/i.exec(line) ??
      /^(?:(?<user>[^@/:]+)@)?(?<name>[^:/@]+):(?<folder>\/.*)$/.exec(line)
    const { user = null, name = '', port, folder = '' } = match?.groups ?? {}
    const portNumber = port === undefined ? null : Number(port)
    if (!match || !HOST.test(name) || (user && !USER.test(user)) || (portNumber !== null && (portNumber < 1 || portNumber > 65535))) {
      problems.push(`SSH folders: cannot read "${line}"; write host:/full/path/of/the/folder`)
      continue
    }
    const remotePath = path.posix.normalize(folder).replace(/\/+$/, '')
    if (!remotePath) {
      problems.push(`SSH folders: "${line}" is the whole disk; name a project folder`)
      continue
    }
    const host = { id: `${user ? `${user}@` : ''}${name}${portNumber ? `:${portNumber}` : ''}`, name, user, port: portNumber }
    const key = `${host.id}\0${remotePath}`
    if (seen.has(key)) continue
    seen.add(key)
    folders.push({ host, path: remotePath })
  }
  return { folders, problems }
}

// ------------------------------------------------------------------ ssh command line

/** The options and destination for `ssh`. The rest (keys, agent, jump hosts) is in ~/.ssh/config. */
export function sshArgs(host, { controlDir = null, platform = process.platform } = {}) {
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2']
  // `%C` is 40 characters, and a socket path must stay under about 104 bytes (macOS).
  if (controlDir && platform !== 'win32' && Buffer.byteLength(controlDir) + 41 < 100) {
    // One connection shared by the copies that follow, kept for 10 minutes.
    args.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${path.join(controlDir, '%C')}`, '-o', 'ControlPersist=600')
  }
  if (host.port) args.push('-p', String(host.port))
  if (host.user) args.push('-l', host.user)
  if (!HOST.test(host.name)) throw new Error(`"${host.name}" is not an SSH host name.`)
  args.push('--', host.name)
  return args
}

// ------------------------------------------------------------------ copying

/**
 * rsync filter rules: every folder but hidden and skipped ones, then the wanted files only.
 * `exclude` lists paths (from the workspace, `/`-separated) never copied, such as a PDF this
 * plugin uploads itself.
 */
export function rsyncFilters(scope, exclude = []) {
  const rules = [...exclude.map((rel) => `--exclude=/${rel.replace(/^\/+/, '')}`), '--exclude=.*/']
  for (const dir of SKIP_DIRS) rules.push(`--exclude=${dir}/`)
  rules.push('--include=*/')
  if (scope === 'tex') {
    rules.push('--include=*.tex', '--include=*.TEX')
  } else {
    for (const ext of BUILD_EXTS) rules.push(`--include=*.${ext}`, `--include=*.${ext.toUpperCase()}`)
    for (const name of BUILD_NAMES) rules.push(`--include=${name}`)
  }
  rules.push('--exclude=*')
  return rules
}

const shellQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`

/** The same selection as `rsyncFilters`, as a POSIX shell command that prints the paths. */
export function findCommand(remotePath, scope, exclude = []) {
  const prune = ['-name', "'.?*'", ...SKIP_DIRS.flatMap((dir) => ['-o', '-name', shellQuote(dir)])].join(' ')
  const names =
    scope === 'tex'
      ? ["-iname '*.tex'"]
      : [...BUILD_EXTS.map((ext) => `-iname '*.${ext}'`), ...BUILD_NAMES.map((name) => `-name ${shellQuote(name)}`)]
  return (
    `cd ${shellQuote(remotePath)} && find . -type d \\( ${prune} \\) -prune -o -type f \\( ${names.join(' -o ')} \\)` +
    ` -size -${parseInt(MAX_FILE, 10) * 1024}k${exclude.map((rel) => ` ! -path ${shellQuote(`./${rel.replace(/^\/+/, '')}`)}`).join('')} -print`
  )
}

/** A POSIX command that writes stdin to `remoteFile`, through a temporary file and a rename. */
export function uploadCommand(remoteFile) {
  const dir = path.posix.dirname(remoteFile)
  const name = path.posix.basename(remoteFile)
  const temp = `.${name}.orca-latex-preview-upload`
  return `cd ${shellQuote(dir)} && cat > ${shellQuote(temp)} && mv -f ${shellQuote(temp)} ${shellQuote(name)}`
}

/**
 * That selection as lines of `<modified, in seconds> <size> ./<path>`. GNU and BusyBox stat take
 * the format with -c, the BSD one (macOS) with -f.
 */
export function listCommand(remotePath, scope, exclude) {
  const stat = 'if stat -c %Y . >/dev/null 2>&1; then stat -c "%Y %s %n" "$@"; else stat -f "%m %z %N" "$@"; fi 2>/dev/null; true'
  return findCommand(remotePath, scope, exclude).replace(/-print$/, () => `-exec sh -c ${shellQuote(stat)} sh {} +`)
}

/** Tars to stdout the files of `remotePath` whose paths come on stdin. */
export const tarCommand = (remotePath) => `cd ${shellQuote(remotePath)} && tar -cf - -T -`

/** The files a `listCommand` printed: path (`./a/b.tex`) -> { mtime, size }. */
export function parseListing(text) {
  const files = new Map()
  for (const line of text.split('\n')) {
    const match = /^(\d+) (\d+) (\.\/.+)$/.exec(line)
    if (match) files.set(match[3], { mtime: Number(match[1]), size: Number(match[2]) })
  }
  return files
}

/** The listed files that `localPath` lacks or has with another date or size, as rsync compares. */
export async function outdated(localPath, files) {
  const paths = [...files.keys()]
  const stale = []
  for (let i = 0; i < paths.length; i += 64) {
    const part = paths.slice(i, i + 64)
    const infos = await Promise.all(part.map((rel) => stat(path.join(localPath, rel)).catch(() => null)))
    part.forEach((rel, k) => {
      const { mtime, size } = files.get(rel)
      if (!infos[k] || infos[k].size !== size || Math.floor(infos[k].mtimeMs / 1000) !== mtime) stale.push(rel)
    })
  }
  return stale
}

/** Whether a copy of `scope` takes the file at `rel` (relative to the workspace). */
export function isSelected(rel, scope) {
  const parts = rel.split(/[\\/]/)
  const name = parts.pop()
  if (parts.some((dir) => dir.startsWith('.') || SKIP_DIRS.includes(dir))) return false
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  return scope === 'tex' ? ext === 'tex' : BUILD_EXTS.includes(ext) || BUILD_NAMES.includes(name)
}

/** Removes the selected files of `localPath` that are not in `keep` (paths like `./a/b.tex`). */
async function pruneLocal(localPath, keep, scope) {
  const kept = new Set([...keep].map((rel) => rel.replace(/^\.\//, '')))
  const queue = ['']
  while (queue.length > 0) {
    const dir = queue.shift()
    let entries = []
    try {
      entries = await readdir(path.join(localPath, dir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory()) queue.push(rel)
      else if (isSelected(rel, scope) && !kept.has(rel)) await rm(path.join(localPath, rel), { force: true })
    }
  }
}

/** rsync's -e takes one string; quotes keep a path with spaces in one argument. */
const rshString = (args) => ['ssh', ...args].map((arg) => (/[\s"']/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg)).join(' ')

function run(command, args, { signal, input, timeoutMs = 120_000, maxOutput = 1_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { signal, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    if (input) {
      child.stdin.on('error', () => {}) // the command ended early: its exit code says why
      child.stdin.end(input)
    }
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8') // a character may be split between two chunks
    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxOutput) stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 20_000) stderr += chunk
    })
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * tar unpacking stdin into `localPath`, as its working folder: GNU tar (Git for Windows has it)
 * reads the backslashes of a Windows path given with -C as escapes.
 */
export const extractTar = (localPath, options = {}) =>
  spawn('tar', ['-xf', '-'], { ...options, cwd: localPath, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })

/** `ssh ... remote command | tar -x` into `localPath`, for the files at `paths`. */
function tarCopy({ ssh, remotePath, localPath, paths, signal }) {
  return new Promise((resolve, reject) => {
    const source = spawn('ssh', [...ssh, tarCommand(remotePath)], { signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    source.stdin.on('error', () => {}) // ssh gone early: its exit code says why
    source.stdin.end(`${paths.join('\n')}\n`)
    const sink = extractTar(localPath, { signal })
    let stderr = ''
    const keep = (chunk) => {
      if (stderr.length < 20_000) stderr += chunk
    }
    source.stderr.on('data', keep)
    sink.stderr.on('data', keep)
    source.stdout.pipe(sink.stdin)
    sink.stdin.on('error', () => {}) // tar gone early: its own exit code says why
    const timer = setTimeout(() => {
      source.kill()
      sink.kill()
    }, 300_000)
    let failed = null
    source.on('error', (error) => (failed = error))
    sink.on('error', (error) => (failed = error))
    let sourceCode = null
    source.on('close', (code) => (sourceCode = code))
    sink.on('close', (code) => {
      clearTimeout(timer)
      if (failed) reject(failed)
      else resolve({ code: sourceCode || code, stderr })
    })
  })
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Touched after each copy; hidden, so neither rsync nor the tar pruning ever removes it. */
const USED_MARKER = '.orca-latex-preview-used'

async function markUsed(localPath) {
  const marker = path.join(localPath, USED_MARKER)
  const now = new Date()
  try {
    await utimes(marker, now, now)
  } catch {
    await writeFile(marker, '').catch(() => {})
  }
}

/**
 * Deletes the copies under `remoteRoot` that no build has used for `maxAgeMs` (a copy without a
 * marker counts by its folder's age), except those in `keep`. Returns the removed folders.
 */
export async function pruneStaleCopies(remoteRoot, { maxAgeMs, keep = new Set(), now = Date.now() } = {}) {
  let names = []
  try {
    names = await readdir(remoteRoot)
  } catch {
    return []
  }
  const removed = []
  for (const name of names) {
    const dir = path.join(remoteRoot, name)
    if (keep.has(dir)) continue
    const used = await stat(path.join(dir, USED_MARKER)).catch(() => stat(dir).catch(() => null))
    if (used && now - used.mtimeMs > maxAgeMs) {
      await rm(dir, { recursive: true, force: true })
      removed.push(dir)
    }
  }
  return removed
}

const trimError = (text) => text.trim().split('\n').slice(-3).join(' ').slice(0, 400)

/**
 * Keeps local copies of remote workspaces. `sync` brings one up to date: `scope` 'tex' copies the
 * .tex files (enough to find the document), 'full' everything a build can read.
 */
export function createRemoteMirror({ cacheRoot, log = () => {} }) {
  const controlDir = path.join(cacheRoot, 'ssh')
  const noRsync = new Set() // hosts (or 'local') without rsync: use tar
  const unreachable = new Map() // host id -> { at, message }
  const inFlight = new Map() // local path -> promise

  async function connection(host) {
    await mkdir(controlDir, { recursive: true })
    return sshArgs(host, { controlDir })
  }

  async function copy({ host, remotePath, localPath, scope, signal, exclude }) {
    const ssh = await connection(host)
    await mkdir(localPath, { recursive: true })
    const { name } = host
    if (!noRsync.has('local') && !noRsync.has(host.id)) {
      const source = `${ssh[ssh.length - 1]}:${remotePath.replace(/\/+$/, '')}/`
      // --delete removes files gone from the host; the filters keep it to the files copied.
      const args = ['-rt', '--delete', '--protect-args', `--max-size=${MAX_FILE}`, '--timeout=60', '-e', rshString(ssh.slice(0, -2)), ...rsyncFilters(scope, exclude), source, `${localPath}${path.sep}`]
      try {
        const result = await run('rsync', args, { signal })
        // 24: files vanished while copying, which a later sync settles.
        if (result.code === 0 || result.code === 24) return
        // 12 or 127 with "command not found": the host has no rsync.
        if (!/rsync: (command )?not found|command not found|No such file or directory.*rsync/i.test(result.stderr)) {
          throw new Error(`Could not copy from ${name}: ${trimError(result.stderr) || `rsync exited with ${result.code}`}`)
        }
        noRsync.add(host.id)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        noRsync.add('local')
      }
      log(`rsync unavailable for ${name}; copying with tar`)
    }
    // Only what changed: tar rewrites every file it is given, and a rewritten file starts a build.
    const maxOutput = 50_000_000
    const listing = await run('ssh', [...ssh, listCommand(remotePath, scope, exclude)], { signal, maxOutput })
    // find also fails when it may not enter some folder; what it did list is still good.
    if (listing.code !== 0 && (listing.code === 255 || !listing.stdout)) {
      throw new Error(`Could not copy from ${name}: ${trimError(listing.stderr) || `exit code ${listing.code}`}`)
    }
    const files = parseListing(listing.stdout)
    const paths = await outdated(localPath, files)
    if (paths.length > 0) {
      const result = await tarCopy({ ssh, remotePath, localPath, paths, signal })
      if (result.code !== 0) throw new Error(`Could not copy from ${name}: ${trimError(result.stderr) || `exit code ${result.code}`}`)
    }
    // tar only adds files: drop the local ones the host no longer has, if the list is complete.
    // Excluded files are kept, as rsync keeps them.
    if (listing.code === 0 && listing.stdout.length < maxOutput) await pruneLocal(localPath, [...files.keys(), ...exclude.map((rel) => `./${rel}`)], scope)
  }

  /** Brings `localPath` up to date with the remote folder; concurrent calls share one copy. */
  async function sync({ host, remotePath, localPath, scope = 'full', signal, exclude = [] }) {
    const key = `${localPath}|${scope}`
    const running = inFlight.get(key)
    if (running) return running
    const recentFailure = unreachable.get(host.id)
    if (recentFailure && Date.now() - recentFailure.at < 60_000) throw new Error(recentFailure.message)
    const job = copy({ host, remotePath, localPath, scope, signal, exclude })
      .then(() => {
        unreachable.delete(host.id)
        return markUsed(localPath)
      })
      .catch((error) => {
        if (/Could not resolve|timed out|Connection refused|Permission denied|Host key|No route/i.test(error.message)) {
          unreachable.set(host.id, { at: Date.now(), message: error.message })
        }
        throw error
      })
      .finally(() => inFlight.delete(key))
    inFlight.set(key, job)
    return job
  }

  /** Writes `bytes` to `remoteFile` (an absolute path on the host). */
  async function upload({ host, remoteFile, bytes, signal }) {
    const ssh = await connection(host)
    const result = await run('ssh', [...ssh, uploadCommand(remoteFile)], { signal, input: bytes })
    if (result.code !== 0) {
      throw new Error(`Could not write ${path.posix.basename(remoteFile)} on ${host.name}: ${trimError(result.stderr) || `exit code ${result.code}`}`)
    }
  }

  /** The size of `remoteFile` on the host, or null when it is missing or unreadable. */
  async function remoteSize({ host, remoteFile, signal }) {
    const ssh = await connection(host)
    const result = await run('ssh', [...ssh, `wc -c < ${shellQuote(remoteFile)}`], { signal, timeoutMs: 30_000 })
    const size = Number.parseInt(result.stdout.trim(), 10)
    return result.code === 0 && Number.isFinite(size) ? size : null
  }

  // What was last uploaded where, kept across restarts: { [host + file]: { inputs, size, at } }.
  const uploadsFile = path.join(cacheRoot, 'uploads.json')
  let uploads = null
  async function uploadRecord(host, remoteFile) {
    uploads ??= (await readJson(uploadsFile)) ?? {}
    return uploads[`${host.id}\0${remoteFile}`] ?? null
  }
  async function rememberUpload(host, remoteFile, record) {
    uploads ??= (await readJson(uploadsFile)) ?? {}
    uploads[`${host.id}\0${remoteFile}`] = { ...record, at: Date.now() }
    // Only the 500 most recent, so the file stays small.
    const kept = Object.entries(uploads).sort((a, b) => b[1].at - a[1].at).slice(0, 500)
    uploads = Object.fromEntries(kept)
    await mkdir(cacheRoot, { recursive: true })
    await writeFile(uploadsFile, JSON.stringify(uploads)).catch(() => {})
  }

  return { sync, upload, remoteSize, uploadRecord, rememberUpload }
}
