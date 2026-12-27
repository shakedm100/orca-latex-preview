// The file a person names when the plugin cannot tell which one is open.
import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const refused = (message) => Object.assign(new Error(message), { code: 'invalid_params' })
const isFile = (file) => stat(file).then((info) => info.isFile(), () => false)

/**
 * The .tex file at `typed`, a full path as pasted: maybe quoted (Windows' "Copy as path"), a
 * file: address, or starting with ~/. A path on an SSH host is found in the local copy of its
 * workspace, brought up to date with `copy`; `workspace` is then that workspace, else null.
 */
export async function locateChosen(typed, { workspaces = [], copy = async () => {}, home = os.homedir() } = {}) {
  let name = String(typed).trim().replace(/^(["'])(.*)\1$/, '$2').trim()
  if (/^file:/i.test(name)) {
    try {
      name = fileURLToPath(name)
    } catch {
      throw refused('That file: address is not a path on this computer.')
    }
  }
  if (/^~[\\/]/.test(name)) name = path.join(home, name.slice(2))
  // A relative path would be read against the worker's own folder, which nobody can see.
  if (!path.isAbsolute(name)) throw refused('Enter the full path of the file, starting from the root or drive.')
  if (!name.toLowerCase().endsWith('.tex')) throw refused('Pick a .tex file.')
  const file = path.resolve(name)
  if (await isFile(file)) return { file, workspace: null }
  let host = null
  for (const workspace of workspaces) {
    if (!workspace.remote) continue
    const rel = path.posix.relative(workspace.remote.path, path.posix.normalize(name))
    if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) continue
    host = workspace.remote.host?.name ?? 'the SSH host'
    await copy(workspace)
    const copied = path.join(workspace.path, ...rel.split('/'))
    if (await isFile(copied)) return { file: copied, workspace }
  }
  if (host) throw refused(`No file at ${name} on ${host}`)
  throw refused(`No file at ${name} on this computer. If it is on a server, add its folder under SSH folders first.`)
}
