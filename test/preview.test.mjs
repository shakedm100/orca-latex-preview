import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readPreview } from '../worker/preview.mjs'

test('a direct XeLaTeX build can omit the PDF from its recorder but needs a successful log and a complete PDF', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'preview-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const base = path.join(dir, 'main')
  const root = base + '.tex'
  const build = { root, rootDir: dir, projectDir: dir, outDir: dir, overlayDir: path.join(dir, 'overlay'), engine: 'xelatex', overlays: new Map() }
  const log = 'This is XeTeX (preloaded format=xelatex)\nOutput written on main.pdf (1 page).\n'
  await writeFile(root, 'hello')
  await writeFile(base + '.fls', ['PWD ' + dir, 'INPUT main.tex', 'OUTPUT main.log', 'INPUT plot.png'].join('\n'))
  const figure = path.join(dir, 'plot.png')
  await writeFile(figure, 'plot')
  await writeFile(base + '.log', log)
  await writeFile(base + '.pdf', '%PDF-1.7\n%%EOF\n')
  assert.ok((await readPreview(build, false))?.result.cached)
  await rm(figure)
  assert.equal(await readPreview(build, false), null, 'a deleted input invalidates the PDF')
  await writeFile(figure, 'plot')
  await writeFile(base + '.pdf', '%PDF-1.7\n%%EOF\n')
  await writeFile(base + '.log', log + '! Undefined control sequence.\n')
  assert.equal(await readPreview(build, false), null, 'an error invalidates a previous PDF')
  await writeFile(base + '.log', log)
  await writeFile(base + '.pdf', '%PDF-1.7\n')
  assert.equal(await readPreview(build, false), null, 'a partial write is never displayed')
})
