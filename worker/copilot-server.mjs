// Stdio transport and server discovery adapted from orca-autocomplete (see LICENSE.autocomplete).
import { spawn } from 'node:child_process'
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

// Only use an already installed executable. Never resolve a program relative to the project.
function findServer() {
  const name = process.platform === 'win32' ? 'copilot-language-server.exe' : 'copilot-language-server'
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const home = homedir()
  const base = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : process.env.XDG_DATA_HOME || join(home, '.local', 'share')
  const root = join(base, 'orca-autocomplete', 'copilot-language-server')
  try {
    const versions = readdirSync(root).filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    for (const v of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) dirs.push(join(root, v))
  } catch {
    // Orca Autocomplete is optional.
  }
  for (const dir of dirs) {
    const file = join(dir, name)
    try {
      if (!isAbsolute(file)) continue
      accessSync(file, constants.X_OK)
      return file
    } catch {
      // Try the next folder.
    }
  }
}

// JSON-RPC uses byte lengths. A chunk can contain part of a UTF-8 character or several messages.
export function startServer(api, onExit) {
  const command = findServer()
  if (!command) return null
  const { version } = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const child = spawn(command, ['--stdio'], { cwd: tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const pending = new Map()
  let id = 0
  let closed = false
  let buffer = Buffer.alloc(0)

  function send(message) {
    if (closed) return
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    child.stdin.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body)
  }
  const notify = (method, params) => send({ method, params })

  function request(method, params, signal = AbortSignal.timeout(5000)) {
    return new Promise((resolve, reject) => {
      if (closed) throw new Error('Copilot stopped')
      signal.throwIfAborted()
      const key = ++id
      const abort = () => {
        pending.delete(key)
        notify('$/cancelRequest', { id: key })
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      pending.set(key, (message) => {
        signal.removeEventListener('abort', abort)
        pending.delete(key)
        if (!message || message.error) reject(new Error('Copilot request failed'))
        else resolve(message.result)
      })
      send({ id: key, method, params })
    })
  }

  function stop() {
    if (closed) return
    closed = true
    for (const finish of pending.values()) finish(null)
    child.kill()
    onExit()
  }
  child.on('error', stop)
  child.on('exit', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    while (!closed) {
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) {
        if (buffer.length > 8192) stop()
        return
      }
      const size = Number(/^content-length:\s*(\d+)/im.exec(buffer.toString('ascii', 0, end))?.[1])
      if (!size || size > 8 * 1024 * 1024) return stop()
      const next = end + 4 + size
      if (buffer.length < next) return
      try {
        const message = JSON.parse(buffer.toString('utf8', end + 4, next))
        buffer = buffer.subarray(next)
        if (message.id === undefined) continue
        if (!message.method) pending.get(message.id)?.(message)
        else if (message.method === 'workspace/configuration') {
          send({ id: message.id, result: message.params.items.map(() => null) })
        } else {
          send({ id: message.id, error: { code: -32601, message: 'Unsupported method' } })
        }
      } catch {
        return stop()
      }
    }
  })

  async function initialize() {
    await request('initialize', {
      processId: process.pid,
      workspaceFolders: [],
      capabilities: { workspace: { workspaceFolders: true } },
      initializationOptions: {
        editorInfo: { name: 'Orca', version: 'host-api-' + api.major + '.' + api.minor },
        editorPluginInfo: { name: 'orca-latex-preview', version }
      }
    }, AbortSignal.timeout(9000))
    notify('initialized', {})
    notify('workspace/didChangeConfiguration', { settings: {} })
    const { status } = await request('checkStatus', {})
    if (status === 'NotAuthorized') return 'no-access'
    return ['OK', 'AlreadySignedIn', 'MaybeOk'].includes(status) ? 'signed-in' : 'signed-out'
  }

  const ready = initialize().catch(() => {
    stop()
    return 'error'
  })
  return { ready, notify, request, stop }
}
