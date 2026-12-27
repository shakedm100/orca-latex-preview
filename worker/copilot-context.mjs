// Adapted from orca-autocomplete (see LICENSE.autocomplete). This is a best-effort check.
// Scan a margin too, so a token crossing the edge of the window can still be recognized.
const sensitive = [
  /-----(?:BEGIN|END) (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/, // private key
  /(?:^[ \t]*["']?[A-Za-z0-9+/]{60,80}={0,2}["']?[ \t]*,?[ \t]*\r?\n){3}/m, // key body
  /(?:[A-Za-z0-9+/]{60,80}={0,2}\\n){3}/, // key body
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/, // AWS access key
  /aws_secret_access_key\s*[=:]\s*["']?[A-Za-z0-9/+=]{40}\b/i, // AWS secret key
  /\bsk-(?:ant-|proj-|live-|or-)?[A-Za-z0-9_-]{20,}/, // API key (sk-)
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/, // GitHub token
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack token
  /\bAIza[0-9A-Za-z_-]{35}\b/, // Google API key
  /\b[sr]k_(?:live|test)_[0-9a-zA-Z]{16,}/, // Stripe key
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JSON web token
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:[^\s@/"']{3,}@/i, // password in a URL
  /(?:pass(?:word|wd)?|secret|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key|token)["']?\s*[:=]\s*["']?[^"'\s]{16,}/i
]

export function position(text) {
  return { line: text.split('\n').length - 1, character: text.length - text.lastIndexOf('\n') - 1 }
}

export function contextFor(prefix, suffix) {
  if (typeof prefix !== 'string' || typeof suffix !== 'string' || prefix.length > 8000 || suffix.length > 4000) return null
  const nearby = prefix + suffix
  if (sensitive.some((pattern) => pattern.test(nearby))) return null
  const before = prefix.slice(-6000)
  return { text: before + suffix.slice(0, 2000), cursor: before.length, position: position(before) }
}

// An LSP inline completion can replace part of a line. Only offer a pure insertion at the
// cursor, keeping any text already typed and an auto-inserted closing brace on the right.
export function insertion(item, doc) {
  if (typeof item?.insertText !== 'string' || item.insertText.length > 16384) return null
  const { start, end } = item.range ?? { start: doc.position, end: doc.position }
  const { line, character } = doc.position
  if (start?.line !== line || end?.line !== line || !Number.isInteger(start.character) ||
      !Number.isInteger(end.character) || start.character < 0 || start.character > character || end.character < character) return null
  const lead = character - start.character
  const tail = end.character - character
  const before = doc.text.slice(doc.cursor - lead, doc.cursor)
  const after = doc.text.slice(doc.cursor, doc.cursor + tail)
  if (after.length !== tail || after.includes('\n') || !item.insertText.startsWith(before) || !item.insertText.endsWith(after)) return null
  const text = item.insertText.slice(lead, item.insertText.length - tail).replace(/\r\n?/g, '\n')
  return text.trim() ? { text, lead } : null
}
