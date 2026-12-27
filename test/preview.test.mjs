import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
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

test('latexmk on Windows: whole seconds, and checksums of the text with LF line ends', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'preview-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const [project, tex] = [path.join(dir, 'project'), path.join(dir, 'tex')]
  await mkdir(project)
  await mkdir(tex)
  const root = path.join(project, 'main.tex')
  const style = path.join(tex, 'some.sty') // from the TeX installation, outside the project
  await writeFile(root, 'hello\r\nworld')
  await writeFile(style, 'style')
  await utimes(style, 1700000000.25, 1700000000.25)
  await writeFile(path.join(project, 'main.log'), 'Output written on main.pdf (1 page).\n')
  const pdf = path.join(project, 'main.pdf')
  await writeFile(pdf, '%PDF-1.7\n%%EOF\n')
  const seconds = (await stat(pdf)).mtimeMs / 1000
  const md5 = (text) => createHash('md5').update(text).digest('hex')
  const input = (file, text) => `  "${file.split(path.sep).join('/')}" 1700000000 ${text.length} ${md5(text.replaceAll('\r\n', '\n'))} ""`
  await writeFile(
    path.join(project, 'main.fdb_latexmk'),
    ['# Fdb version 4', `["pdflatex"] ${seconds} "main.tex" "main.pdf" "main" ${seconds} 0`, input(root, 'hello\r\nworld'), input(style, 'style'), '  (generated)', '  "main.pdf"', ''].join('\n')
  )
  const build = { root, rootDir: project, projectDir: project, outDir: project, overlayDir: path.join(dir, 'overlay'), engine: 'pdflatex', overlays: new Map() }
  assert.ok((await readPreview(build, true))?.result.cached)
  await writeFile(style, 'STYLE') // the same size, other content
  assert.equal(await readPreview(build, true), null)
})
