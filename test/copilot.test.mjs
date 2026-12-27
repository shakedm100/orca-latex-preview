import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contextFor, insertion } from '../worker/copilot-context.mjs'

test('Copilot keeps typed LaTeX and an existing closing brace intact', () => {
  const doc = contextFor('\\frac{1}{', '}')
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } }
  assert.equal(insertion({ range, insertText: '\\frac{1}{1-x}' }, doc).text, '1-x')
  assert.equal(insertion({ range, insertText: '\\frac{2}{1-x}' }, doc), null)
})

test('Copilot bounds context and skips a token crossing the cursor', () => {
  assert.equal(contextFor('a'.repeat(8000), 'b'.repeat(4000)).text.length, 8000)
  assert.equal(contextFor('ghp_' + 'x'.repeat(20), 'x'.repeat(16)), null)
})
