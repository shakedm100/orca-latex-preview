import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { locateChosen } from '../worker/chosen.mjs'

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'chosen-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'draft.tex')
  await writeFile(file, 'x')
  return { dir, file }
}

test('a pasted path may have spaces, quotes, ~ or a file: address', async (t) => {
  const { dir, file } = await setup(t)
  const { pathToFileURL } = await import('node:url')
  for (const typed of [file, `  ${file}\n`, `"${file}"`, `'${file}'`, '~/draft.tex', pathToFileURL(file).href]) {
    assert.deepEqual(await locateChosen(typed, { home: dir }), { file, workspace: null }, typed)
  }
})

test('relative paths, other files and missing files are refused with a reason', async (t) => {
  const { dir } = await setup(t)
  await writeFile(path.join(dir, 'notes.txt'), 'x')
  await mkdir(path.join(dir, 'folder.tex'))
  await assert.rejects(locateChosen('draft.tex'), /full path/)
  await assert.rejects(locateChosen(''), /full path/)
  await assert.rejects(locateChosen(path.join(dir, 'notes.txt')), /\.tex/)
  await assert.rejects(locateChosen(path.join(dir, 'gone.tex')), /No file/)
  await assert.rejects(locateChosen(path.join(dir, 'folder.tex')), /No file/)
})

test('a path on an SSH host is found in the copy of its workspace', async (t) => {
  const { dir, file } = await setup(t)
  const workspace = { path: dir, remote: { hostId: 'ssh:x', path: '/srv/no-such-place/papers' } }
  const copied = []
  const options = { workspaces: [workspace], copy: async (which) => copied.push(which) }
  assert.deepEqual(await locateChosen('/srv/no-such-place/papers/draft.tex', options), { file, workspace })
  assert.deepEqual(copied, [workspace])
  await assert.rejects(locateChosen('/srv/no-such-place/papers/../secret.tex', options), /No file/)
  await assert.rejects(locateChosen('/srv/no-such-place/papers-old/draft.tex', options), /No file/)
})
