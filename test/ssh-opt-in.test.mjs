// The worker contacts an SSH host only when the person lists a folder of it in the settings.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

// No program is on PATH, so any attempt to connect fails with ENOENT and shows up as a problem.
const dir = await mkdtemp(path.join(os.tmpdir(), 'olp-opt-in-'))
test.after(() => rm(dir, { recursive: true, force: true }))
for (const name of ['PATH', 'Path', 'LOCALAPPDATA', 'XDG_CACHE_HOME', 'HOME', 'USERPROFILE']) process.env[name] = dir
await mkdir(path.join(dir, 'Library', 'Caches'), { recursive: true })
const { default: activate } = await import('../worker/main.mjs')

const onServer = { id: 'w1', name: 'thesis', path: '/srv/thesis', branch: null, hostId: 'ssh:ssh-1' }
async function attach(settings, workspace = onServer, text = '\\documentclass{article}') {
  const handlers = new Map()
  const log = []
  const calls = {
    'workspace.list': { workspaces: [workspace] },
    'workspace.readContext': { displayName: 'thesis', branch: null }
  }
  await activate({
    log: (message) => log.push(message),
    settings: { get: async (key) => settings[key], onDidChange: () => ({ dispose() {} }) },
    host: { has: (name) => name in calls, call: async (name) => calls[name] },
    panels: { handle: (name, handler) => handlers.set(name, handler) }
  })
  return { answer: await handlers.get('latex.attach')({ text }), log, handlers }
}

test('a workspace on an SSH host is not contacted until its folder is listed', async () => {
  const { answer, log } = await attach({})
  assert.equal(answer.sessionId, null)
  assert.equal(answer.problems.length, 1)
  assert.match(answer.problems[0], /^thesis: .*"SSH folders"/)
  assert.ok(!log.some((line) => /cannot read|ENOENT/.test(line)), log.join('\n'))
})

test('a listed folder is copied with ssh', async () => {
  const { answer } = await attach({ sshFolders: 'lab:/srv/thesis' })
  assert.equal(answer.problems.length, 1)
  assert.match(answer.problems[0], /^thesis: .*ENOENT/)
})

test('answers hold JSON values only: Orca refuses one with undefined in it', async (t) => {
  const project = path.join(dir, 'project')
  await mkdir(project)
  const text = '\\documentclass{article}\\begin{document}x\\end{document}'
  await writeFile(path.join(project, 'main.tex'), text)
  const { answer, handlers } = await attach({}, { id: 'w2', name: 'project', path: project, branch: null, hostId: 'local' }, text)
  assert.ok(answer.sessionId)
  // A build outlives its last view for a while; let that pass, or its watcher keeps this process up.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await handlers.get('latex.detach')({ sessionId: answer.sessionId })
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  assert.deepStrictEqual(answer, JSON.parse(JSON.stringify(answer)))
})

test('connecting and writing on a host are both off by default', async () => {
  const manifest = JSON.parse(await readFile(path.join(repo, 'orca-plugin.json'), 'utf8'))
  const setting = (key) => manifest.contributes.settings.find((entry) => entry.key === key)
  assert.equal(setting('sshFolders').default, '')
  assert.equal(setting('uploadPdf').default, false)
})

test("no code reads Orca's own data", async () => {
  for (const folder of ['worker', 'editor']) {
    for (const name of await readdir(path.join(repo, folder))) {
      if (!/\.m?js$/.test(name)) continue
      const code = await readFile(path.join(repo, folder, name), 'utf8')
      assert.doesNotMatch(code, /profile-state|orca-data|orca-profile|sshTargets|node:sqlite/, name)
    }
  }
})
