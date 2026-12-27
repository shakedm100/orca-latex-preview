import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { projectIssues } from './compile.mjs'
import { recordedInputs } from './inputs.mjs'

// latexmk records the exact inputs, including BibTeX/Biber and graphics, along
// with their checksums. A failed rule or unknown record format is a cache miss.
function latexmkInputs(build, database, pdfPath, pdfTime) {
  if (!/^# Fdb version 4\r?\n/.test(database)) return null
  const inputs = new Map()
  let engineFound = false
  let pdfFound = false
  for (const line of database.split(/\r?\n/)) {
    if (line.startsWith('[')) {
      const rule = /^\["([^"]+)"\] ([\d.]+) "([^"]*)" "([^"]*)" "[^"]*" ([\d.]+) 0$/.exec(line)
      if (!rule) return null
      const [, tool, start, source, target, end] = rule
      if (tool === build.engine && path.resolve(build.rootDir, source) === build.root) engineFound = true
      if (path.resolve(build.rootDir, target) === pdfPath) {
        // A newer, independent compiler run may have replaced the output.
        if (pdfTime < Number(start) * 1000 - 1000 || pdfTime > Number(end) * 1000 + 1000) return null
        pdfFound = true
      }
    } else if (line.startsWith('  "') && !/^  "[^"]+"$/.test(line)) {
      const input = /^  "([^"]+)" ([\d.]+) (\d+) ([\da-f]{32}) "([^"]*)"$/.exec(line)
      if (!input) return null
      const [, name, time, size, checksum, producer] = input
      if (producer) continue // produced by a different rule, e.g. main.aux
      const file = path.resolve(build.rootDir, name)
      const overlay = file.startsWith(build.overlayDir + path.sep)
      const source = overlay ? path.join(build.rootDir, path.relative(build.overlayDir, file)) : file
      // The database can list both the on-disk file and its unsaved replacement.
      if (overlay || !inputs.has(source)) {
        inputs.set(source, { mtime: Number(time) * 1000, size: Number(size), checksum })
      }
    }
  }
  if (!engineFound || !pdfFound || !inputs.has(build.root)) return null
  return inputs
}

// latexmk's checksum of `content`. Perl on Windows reads files as text for it, binary ones too,
// so there it is the checksum with LF line ends.
function hasChecksum(content, checksum) {
  const md5 = (data) => createHash('md5').update(data).digest('hex')
  const bytes = Buffer.from(content)
  if (md5(bytes) === checksum) return true
  return bytes.includes('\r\n') && md5(Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')) === checksum
}

async function matchesInput(build, file, recorded) {
  const overlay = build.overlays.get(file)
  // Use the same content checksum as latexmk, including for unsaved text.
  if (overlay !== undefined) return hasChecksum(overlay, recorded.checksum)
  const info = await stat(file)
  if (!info.isFile() || info.size !== recorded.size) return false
  // Compare project sources by content even on volumes with coarse timestamps. For the rest an
  // equal time is enough; another one is not a change yet, since some Perls on Windows (Strawberry)
  // give latexmk whole seconds only, for every file.
  const inProject = file.startsWith(build.projectDir + path.sep)
  if (!inProject || !/\.(tex|ltx|cls|sty|bib|bst|cfg|def)$/i.test(file)) {
    if (Math.abs(info.mtimeMs - recorded.mtime) < 0.01) return true
    if (info.size > 16 * 1024 * 1024) return false
  }
  return hasChecksum(await readFile(file), recorded.checksum)
}

// A direct engine run has a recorder file but no latexmk database. Only reuse
// its PDF when all inputs are accounted for, including unsaved editor buffers.
async function recorderMatches(build, base, pdfTime) {
  const recorder = await readFile(base + '.fls', 'utf8')
  const inputs = new Set(recordedInputs(recorder))
  const outputs = new Set()
  for (const line of recorder.split(/\r?\n/)) {
    if (line.startsWith('OUTPUT ')) outputs.add(path.resolve(build.rootDir, line.slice(7)))
  }
  // In a direct XeLaTeX run xdvipdfmx writes the PDF after the recorder closes.
  if (!outputs.has(base + '.pdf') && !(build.engine === 'xelatex' && outputs.has(base + '.log'))) return false
  if (inputs.has(base + '.bbl')) {
    const log = await readFile(base + '.blg', 'utf8')
    const bibs = [...log.matchAll(/^(?:Database file #\d+: (.+)|.*Found BibTeX data source '([^']+)')/gm)]
    if (!bibs.length) return false
    for (const entry of bibs) inputs.add(path.resolve(build.rootDir, entry[1] ?? entry[2]))
  }
  const sources = new Set()
  for (const file of inputs) {
    if (outputs.has(file)) continue
    const overlay = file.startsWith(build.overlayDir + path.sep)
    const source = overlay ? path.join(build.rootDir, path.relative(build.overlayDir, file)) : file
    sources.add(source)
    if ((await stat(file)).mtimeMs > pdfTime) return false
    if (overlay || build.overlays.has(source)) {
      const current = build.overlays.get(source) ?? (await readFile(source, 'utf8'))
      if (current !== (await readFile(file, 'utf8'))) return false
    }
  }
  return sources.has(build.root) && [...build.overlays.keys()].every((file) => sources.has(file))
}

/** Restore only a complete, successful PDF whose inputs still match this view. */
export async function readPreview(build, useLatexmk) {
  const base = path.join(build.outDir, path.parse(build.root).name)
  const pdfPath = base + '.pdf'
  try {
    const [pdf, log, logInfo] = await Promise.all([stat(pdfPath), readFile(base + '.log', 'utf8'), stat(base + '.log')])
    if (!pdf.isFile() || !pdf.size || !/^Output written on /m.test(log)) return null
    if (useLatexmk) {
      if (logInfo.mtimeMs > pdf.mtimeMs + 1000) return null
      const database = await readFile(base + '.fdb_latexmk', 'utf8')
      const inputs = latexmkInputs(build, database, pdfPath, pdf.mtimeMs)
      if (!inputs || [...build.overlays.keys()].some((file) => !inputs.has(file))) return null
      const matches = await Promise.all([...inputs].map(([file, input]) => matchesInput(build, file, input)))
      if (!matches.every(Boolean)) return null
    } else {
      if (!log.split('\n', 1)[0].includes('format=' + build.engine) || !/^Output written on .+\.pdf\b/m.test(log)) return null
      if (Math.abs(pdf.mtimeMs - logInfo.mtimeMs) > 1000 || !(await recorderMatches(build, base, pdf.mtimeMs))) return null
    }
    const issues = projectIssues(log, build.rootDir, build.overlayDir)
    if (issues.some((issue) => issue.severity === 'error')) return null
    const bytes = build.pdf?.mtime === pdf.mtimeMs ? build.pdf.bytes : await readFile(pdfPath)
    if (bytes.length !== pdf.size || bytes.toString('ascii', 0, 5) !== '%PDF-' || !bytes.subarray(-1024).includes('%%EOF')) return null
    return {
      bytes,
      mtime: pdf.mtimeMs,
      result: { ok: true, produced: true, cached: true, durationMs: 0, usedLatexmk: useLatexmk, issues, logTail: log.slice(-8000) }
    }
  } catch {
    // Missing files, partial writes and unreadable dependencies require a normal build.
    return null
  }
}
