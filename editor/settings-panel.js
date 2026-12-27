// The gear in the toolbar: the plugin's everyday settings, changed in place. They are the same
// settings Orca lists under the plugin, so a change shows in every open view. Settings that let a
// document run commands stay in Orca's Settings only.

/** `split`: only for Editor | PDF. `rebuild`: the PDF on screen may change, so build again. */
export const OPTIONS = [
  { group: 'Editor' },
  { key: 'followPdf', label: 'Source follows the PDF', note: 'Scrolling the PDF scrolls the source to the same passage.', fallback: true, split: true },
  {
    key: 'copilotEnabled',
    label: 'GitHub Copilot suggestions',
    note: 'Sends the text around the cursor to GitHub. Needs the Copilot language server, signed in. Not for documents on SSH hosts.',
    fallback: false,
    split: true
  },
  { group: 'Building' },
  { key: 'autoCompile', label: 'Compile as you type', note: 'Off: only Recompile builds.', fallback: true, rebuild: true },
  { key: 'precompilePreamble', label: 'Precompile the preamble', note: 'Faster rebuilds with pdfLaTeX.', fallback: true, rebuild: true },
  { key: 'useLatexmk', label: 'Use latexmk when installed', fallback: true, rebuild: true },
  { key: 'engine', label: 'TeX engine', fallback: 'auto', rebuild: true, choices: { auto: 'Auto', pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' } },
  { group: 'Documents on SSH hosts' },
  {
    key: 'sshFolders',
    label: 'SSH folders',
    note: 'One per line, host:/full/path, with the host as you type it after ssh. The plugin connects only to these, with your own ssh.',
    fallback: '',
    placeholder: 'myserver:/home/me/paper'
  },
  {
    key: 'uploadPdf',
    label: 'Copy the PDF to the SSH host',
    note: 'After the next build without errors, replaces the PDF beside the main file there.',
    fallback: false
  }
]

/** The options one view shows, without groups left empty. */
export function optionsFor(split) {
  const shown = OPTIONS.filter((option) => split || !option.split)
  return shown.filter((option, i) => !option.group || (shown[i + 1] && !shown[i + 1].group))
}

/**
 * Fills `panel` and opens it from `toggle`. `onRebuild` runs after a change that needs a build.
 * `checkFolders` says what is wrong with a list of SSH folders (an empty list: nothing), and
 * `onFolders` runs once one is saved. Returns `open(key)`, which puts the cursor in that setting,
 * or null when this Orca gives views no settings.
 */
export function setupSettings({ toggle, panel, settings, split, onRebuild, checkFolders, onFolders }) {
  if (!settings?.get || !settings.set) {
    toggle.hidden = true
    return null
  }
  const inputs = new Map() // key -> { option, input }
  const problem = document.createElement('p')
  problem.className = 'problem'
  problem.setAttribute('role', 'alert')

  function show(option, input, value) {
    if (option.placeholder) input.value = String(value)
    else if (option.choices) input.value = value in option.choices ? value : option.fallback
    else input.checked = value === true
  }

  async function read(key) {
    const { option, input, edited } = inputs.get(key)
    if (edited) return // typed but not saved: closing and reopening the panel keeps it
    show(option, input, (await settings.get(key)) ?? option.fallback)
  }

  async function change(option, input) {
    problem.textContent = ''
    input.disabled = true
    try {
      await settings.set(option.key, option.choices ? input.value : input.checked)
      if (option.rebuild) onRebuild()
    } catch (error) {
      problem.textContent = `Could not save “${option.label}”: ${error.message}`
      await read(option.key).catch(() => {}) // show what is really in effect
    } finally {
      input.disabled = false
      if (!panel.hidden) input.focus()
    }
  }

  /** The list of folders: a text box with its own Save, since half a line is not a folder. */
  function addFolders(option) {
    const row = document.createElement('div')
    row.className = 'setting folders'
    const label = document.createElement('label')
    label.textContent = option.label
    const input = document.createElement('textarea')
    input.id = `setting-input-${option.key}`
    label.htmlFor = input.id
    input.rows = 2
    input.maxLength = 4000
    input.spellcheck = false
    input.placeholder = option.placeholder
    const note = document.createElement('small')
    note.id = `setting-${option.key}`
    note.textContent = option.note
    input.setAttribute('aria-describedby', note.id)
    const save = document.createElement('button')
    save.type = 'button'
    save.textContent = 'Save folders'
    const result = document.createElement('p')
    result.className = 'result'
    result.setAttribute('role', 'status')
    input.addEventListener('input', () => {
      entry.edited = true
      result.textContent = ''
    })
    save.addEventListener('click', async () => {
      save.disabled = true
      result.className = 'result'
      try {
        const value = input.value.trim()
        const problems = await checkFolders(value)
        if (problems.length > 0) {
          result.classList.add('wrong')
          result.textContent = problems.join(' ')
          return
        }
        await settings.set(option.key, value)
        entry.edited = false
        result.textContent = 'Saved.'
        onFolders()
      } catch (error) {
        result.classList.add('wrong')
        result.textContent = `Could not save: ${error.message}`
      } finally {
        save.disabled = false
      }
    })
    const entry = { option, input, edited: false }
    row.append(label, input, note, save, result)
    panel.append(row)
    inputs.set(option.key, entry)
  }

  for (const option of optionsFor(split)) {
    if (option.group) {
      const heading = document.createElement('h2')
      heading.textContent = option.group
      panel.append(heading)
      continue
    }
    if (option.placeholder) {
      addFolders(option)
      continue
    }
    const row = document.createElement('label')
    row.className = 'setting'
    const words = document.createElement('span')
    words.textContent = option.label
    const input = document.createElement(option.choices ? 'select' : 'input')
    if (option.choices) {
      for (const [value, name] of Object.entries(option.choices)) input.add(new Option(name, value))
    } else {
      input.type = 'checkbox'
      input.setAttribute('role', 'switch')
    }
    input.addEventListener('change', () => void change(option, input))
    row.append(words, input)
    if (option.note) {
      const note = document.createElement('small')
      note.id = `setting-${option.key}`
      note.textContent = option.note
      input.setAttribute('aria-describedby', note.id)
      row.append(note)
    }
    panel.append(row)
    inputs.set(option.key, { option, input })
  }
  const more = document.createElement('p')
  more.className = 'more'
  more.textContent = "The output folder, shell escape and the rest are in Orca's Settings, under LaTeX Preview."
  panel.append(problem, more)

  async function open(key) {
    problem.textContent = ''
    panel.hidden = false
    toggle.setAttribute('aria-expanded', 'true')
    try {
      await Promise.all([...inputs.keys()].map(read))
    } catch (error) {
      problem.textContent = `Could not read the settings: ${error.message}`
    }
    if (panel.hidden) return
    const target = inputs.get(key)?.input ?? panel.querySelector('input, select')
    target?.focus()
    if (key) target?.scrollIntoView({ block: 'center' })
  }
  function close() {
    panel.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
  }

  toggle.addEventListener('click', () => (panel.hidden ? void open() : close()))
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!panel.hidden && !panel.contains(event.target) && !toggle.contains(event.target)) close()
    },
    true
  )
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || panel.hidden) return
    close()
    toggle.focus()
  })
  settings.onDidChange?.(({ key }) => {
    if (!panel.hidden && inputs.has(key)) void read(key).catch(() => {})
  })
  return { open: (key) => void open(key) }
}
