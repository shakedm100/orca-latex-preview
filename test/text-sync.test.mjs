import test from 'node:test'
import assert from 'node:assert/strict'
import { followDisk, mergeText } from '../editor/text-sync.js'

test('combine separate LaTeX lines and leave overlapping changes for review', () => {
  const base = 'Title\nBody\n'
  assert.equal(mergeText(base, 'New title\nBody\n', 'Title\nMy text\n'), 'New title\nMy text\n')
  assert.equal(mergeText(base, 'Title\nAgent\n', 'Title\nMy text\n'), null)
})

test('refresh a clean view, never a draft typed while reading the file', async () => {
  let text = 'old'
  const follow = followDisk(text, async (rev) => ({ text: String(rev), length: 1 }), () => text, (next) => { text = next })
  await follow(1)
  assert.equal(text, '1')
  const reading = follow(2)
  text = 'my draft'
  await reading
  assert.equal(text, 'my draft')
})
