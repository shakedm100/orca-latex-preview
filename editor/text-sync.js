// Bound the work on the editor thread. Treat each side's changed lines as one range.
// Multiple edits spanning the other side's change are deliberately left for review.
function lineEdit(base, next) {
  let from = 0
  while (from < base.length && from < next.length && base[from] === next[from]) from++
  if (from) from = base.lastIndexOf('\n', from - 1) + 1
  let end = base.length
  let right = next.length
  while (end > from && right > from && base[end - 1] === next[right - 1]) {
    end--
    right--
  }
  while (end < base.length && ((end && base[end - 1] !== '\n') || (right && next[right - 1] !== '\n'))) {
    end++
    right++
  }
  return { from, end, insert: next.slice(from, right) }
}

export function mergeText(base, outside, mine) {
  if (mine === base || mine === outside) return outside
  if (outside === base) return mine
  const a = lineEdit(base, outside)
  const b = lineEdit(base, mine)
  if (a.from === b.from) return null
  const [left, right] = a.from < b.from ? [a, b] : [b, a]
  if (left.end > right.from) return null
  return base.slice(0, left.from) + left.insert + base.slice(left.end, right.from) + right.insert + base.slice(right.end)
}

export async function splitSession(documents, recoverDraft) {
  // With an ancestor Orca can keep the Reload / Compare dialog for a real conflict.
  // A conflict before the first edit is accepted has no such dialog.
  let hasAncestor = false
  const subscription = documents.onDidChange?.((doc) => { hasAncestor = !!doc.ancestor })
  window.addEventListener('pagehide', () => subscription?.dispose(), { once: true })
  return documents.session({
    debounceMs: 200,
    merge(base, outside, mine) {
      const merged = mergeText(base, outside, mine)
      if (merged !== null) return merged
      if (hasAncestor) throw new Error('Overlapping LaTeX edits require review in Orca.')
      recoverDraft(mine)
      return outside
    }
  })
}

// If the native document event is late, refresh a clean view only. This must not call
// session.change(): doing so would mark an agent's write as a local edit and autosave it.
export function followDisk(initial, readPart, current, display) {
  let disk = initial
  let seen = 0
  return async (rev) => {
    if (!(rev > seen)) return
    let text = ''
    do {
      const part = await readPart(rev, text.length)
      if (!part || rev <= seen) return
      text += part.text
      if (text.length === part.length) break
      if (!part.text) return
    } while (true)
    const clean = current() === disk
    disk = text
    seen = rev
    if (clean && current() !== text) display(text)
  }
}
