import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { extractTar, isSelected, listCommand, outdated, parseListing, parseSshFolders, pruneStaleCopies, uploadCommand, rsyncFilters, sshArgs, tarCommand } from '../worker/remote.mjs'

test('reads the SSH folders of the settings, one per line', () => {
  const { folders, problems } = parseSshFolders(
    ['lab:/home/ada/paper/', '', '# a note', '  ada@10.0.0.4:/srv/my thesis ', 'ssh://ada@build.example:2222/srv/x', 'lab:/home/ada/paper'].join('\r\n')
  )
  assert.deepEqual(problems, [])
  assert.deepEqual(folders, [
    { host: { id: 'lab', name: 'lab', user: null, port: null }, path: '/home/ada/paper' },
    { host: { id: 'ada@10.0.0.4', name: '10.0.0.4', user: 'ada', port: null }, path: '/srv/my thesis' },
    { host: { id: 'ada@build.example:2222', name: 'build.example', user: 'ada', port: 2222 }, path: '/srv/x' }
  ])
})

test('no SSH folder is read from an empty setting', () => {
  for (const empty of ['', undefined, null, ' \n ']) assert.deepEqual(parseSshFolders(empty), { folders: [], problems: [] })
})

test('refuses folders that are incomplete or would read as ssh options', () => {
  for (const line of ['lab', 'lab:paper', '/home/ada', 'C:\\papers', '-oProxyCommand=x:/a', '-l@lab:/a', 'ssh://-oX/a', 'ssh://lab:99999/a', 'lab:/', 'lab:/a/..']) {
    const { folders, problems } = parseSshFolders(line)
    assert.deepEqual(folders, [], line)
    assert.equal(problems.length, 1, line)
  }
  assert.throws(() => sshArgs({ name: '-oProxyCommand=x' }, { platform: 'linux' }))
})

test('leaves the login to ~/.ssh/config, and never prompts', () => {
  const args = sshArgs({ name: 'server', user: null, port: null }, { platform: 'linux' })
  assert.deepEqual(args.slice(-2), ['--', 'server'])
  assert.ok(args.includes('BatchMode=yes'))
  assert.ok(!args.includes('-p') && !args.includes('-l') && !args.includes('-i'))
  const full = sshArgs({ name: 'build.example', user: 'ada', port: 2222 }, { platform: 'linux' })
  assert.equal(full[full.indexOf('-p') + 1], '2222')
  assert.equal(full[full.indexOf('-l') + 1], 'ada')
})

test('shares one connection only where the socket path fits', () => {
  const short = sshArgs({ name: 'h' }, { platform: 'linux', controlDir: '/home/ada/.cache/x/ssh' })
  assert.ok(short.some((arg) => arg.startsWith('ControlPath=')))
  const long = sshArgs({ name: 'h' }, { platform: 'linux', controlDir: `/home/${'a'.repeat(80)}/ssh` })
  assert.ok(!long.some((arg) => arg.startsWith('ControlPath=')))
  const windows = sshArgs({ name: 'h' }, { platform: 'win32', controlDir: 'C:\\c' })
  assert.ok(!windows.some((arg) => arg.startsWith('ControlPath=')))
})

test('unpacks into a folder whose Windows path GNU tar would read as escapes', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'olp-tar-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'a.tex'), 'x')
  const target = path.join(dir, '264d62d8') // `\\264` is an octal escape to GNU tar
  await mkdir(target)
  const pack = spawn('tar', ['-cf', '-', 'a.tex'], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] })
  const unpack = extractTar(target)
  pack.stdout.pipe(unpack.stdin)
  assert.equal(await new Promise((resolve) => unpack.on('close', resolve)), 0)
  assert.ok(existsSync(path.join(target, 'a.tex')))
})

test('copies sources and figures, never hidden or dependency folders', () => {
  const tex = rsyncFilters('tex')
  assert.equal(tex[0], '--exclude=.*/')
  assert.ok(tex.includes('--exclude=node_modules/'))
  assert.ok(tex.includes('--include=*.tex'))
  assert.ok(!tex.includes('--include=*.png'))
  assert.equal(tex.at(-1), '--exclude=*')
  const full = rsyncFilters('full')
  for (const rule of ['--include=*.bib', '--include=*.png', '--include=*.pdf', '--include=latexmkrc']) assert.ok(full.includes(rule), rule)
  assert.match(tarCommand("/home/o'neil/paper"), /^cd '\/home\/o'\\''neil\/paper' && tar /)
  assert.match(listCommand("/home/o'neil/paper", 'tex'), /^cd '\/home\/o'\\''neil\/paper' && find \./)
})

test('prunes only files a copy would have brought', () => {
  assert.ok(isSelected('docs/notebook.tex', 'tex'))
  assert.ok(!isSelected('docs/plot.png', 'tex'))
  assert.ok(isSelected('docs/figures/plot.PNG', 'full'))
  assert.ok(isSelected('latexmkrc', 'full'))
  assert.ok(!isSelected('.git/notes.tex', 'full'))
  assert.ok(!isSelected('node_modules/x/readme.txt', 'full'))
  assert.ok(!isSelected('docs/notebook.aux', 'full'))
})

test('deletes copies unused for longer than the limit, keeping those in use', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'olp-copies-'))
  try {
    const day = 24 * 60 * 60 * 1000
    const old = new Date(Date.now() - 30 * day)
    for (const name of ['stale', 'fresh', 'busy']) {
      await mkdir(path.join(root, name))
      await writeFile(path.join(root, name, '.orca-latex-preview-used'), '')
    }
    await utimes(path.join(root, 'stale', '.orca-latex-preview-used'), old, old)
    await utimes(path.join(root, 'busy', '.orca-latex-preview-used'), old, old)
    const removed = await pruneStaleCopies(root, { maxAgeMs: 14 * day, keep: new Set([path.join(root, 'busy')]) })
    assert.deepEqual(removed, [path.join(root, 'stale')])
    assert.ok(!existsSync(path.join(root, 'stale')))
    assert.ok(existsSync(path.join(root, 'fresh')) && existsSync(path.join(root, 'busy')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('uploads through a temporary file, then renames it into place', () => {
  assert.equal(
    uploadCommand("/home/o'neil/docs/notebook.pdf"),
    "cd '/home/o'\\''neil/docs' && cat > '.notebook.pdf.orca-latex-preview-upload' && mv -f '.notebook.pdf.orca-latex-preview-upload' 'notebook.pdf'"
  )
})

test('never downloads the PDF the plugin uploads', () => {
  const rules = rsyncFilters('full', ['docs/notebook/notebook.pdf'])
  assert.equal(rules[0], '--exclude=/docs/notebook/notebook.pdf')
  assert.ok(rules.indexOf('--exclude=/docs/notebook/notebook.pdf') < rules.indexOf('--include=*.pdf'))
})

test('without rsync, only files with another date or size are copied again', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'olp-list-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(path.join(dir, 'my docs'))
  for (const name of ['same.tex', 'my docs/older.tex', 'longer.tex']) {
    await writeFile(path.join(dir, name), 'four')
    await utimes(path.join(dir, name), 1700000000.4, 1700000000.4)
  }
  const files = parseListing('1700000000 4 ./same.tex\n1700000001 4 ./my docs/older.tex\n1700000000 5 ./longer.tex\n1700000000 4 ./new.tex\nnoise\n')
  assert.equal(files.size, 4)
  assert.deepEqual(await outdated(dir, files), ['./my docs/older.tex', './longer.tex', './new.tex'])
})

test('the host lists its files with date and size', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "olp-o'neil "))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(path.join(dir, '.git'))
  for (const name of ['a b.tex', 'plot.png', '.git/x.tex']) await writeFile(path.join(dir, name), 'four')
  await utimes(path.join(dir, 'a b.tex'), 1700000000, 1700000000)
  const { status, stdout } = spawnSync('sh', ['-c', listCommand(dir, 'tex', [])], { encoding: 'utf8' })
  assert.equal(status, 0)
  assert.deepEqual([...parseListing(stdout)], [['./a b.tex', { mtime: 1700000000, size: 4 }]])
  assert.deepEqual(await outdated(dir, parseListing(stdout)), [])
})
