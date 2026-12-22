// Orca may not notice an agent replacing the file until the tab is activated. Watch the
// already matched file by name too. stat survives atomic renames and missed directory events.
import { constants, watchFile, unwatchFile } from 'node:fs'
import { open } from 'node:fs/promises'

const MAX_BYTES = 4 * 1024 * 1024
const CHARS = 96 * 1024 // even JSON-escaped control characters fit in a bridge reply

export function watchSource(file, initial, onChange) {
  let text = initial
  let rev = 0
  let timer
  let generation = 0
  let stopped = false

  function check() {
    if (stopped) return
    clearTimeout(timer)
    const current = ++generation
    timer = setTimeout(async () => {
      // A writer may briefly remove or truncate the file. Read one stable, regular file only.
      let handle
      try {
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const before = await handle.stat()
        if (!before.isFile() || before.size > MAX_BYTES) return
        const content = await handle.readFile()
        const after = await handle.stat()
        if (stopped || generation !== current) return
        if (before.size !== content.length || before.mtimeMs !== after.mtimeMs) return check()
        const next = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
        // A document opened with edits has no baseline until its first matching save.
        if (next === text || onChange(next) === false) return
        text = next
        rev++
      } catch {
        // Missing during replacement, unreadable or no longer a text file. Keep the last view.
      } finally {
        await handle?.close().catch(() => {})
      }
    }, 120)
    timer.unref?.()
  }

  watchFile(file, { persistent: false, interval: 900 }, check)
  check() // close the gap between reading the initial text and subscribing
  return {
    check,
    get rev() { return rev },
    part(version, offset) {
      if (text === null || version !== rev || !Number.isInteger(offset) || offset < 0 || offset > text.length) return null
      return { text: text.slice(offset, offset + CHARS), length: text.length }
    },
    close() {
      stopped = true
      clearTimeout(timer)
      unwatchFile(file, check)
    }
  }
}
