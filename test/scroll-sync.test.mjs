import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scrollAnchors, scrollTarget } from '../editor/scroll-sync.js'

const page = (offsetTop, scale = 1) => ({ el: { offsetTop }, scale })

test('a paragraph stays continuous across a page break, ignoring an out-of-order footer', () => {
  const anchors = scrollAnchors([[1, 760, 20], [1, 780, 20], [1, 810, 99], [2, 60, 20], [2, 80, 20], [2, 100, 22]])
  const pages = [page(10), page(860)]
  const { before, after, progress } = scrollTarget(anchors, pages, 1, 855)
  assert.equal(before.line, 20)
  assert.equal(after.line, 20)
  assert.equal(before.fraction, 3 / 8)
  assert.equal(after.fraction, 5 / 8)
  assert.equal(progress, 0.5)
  assert.deepEqual(scrollTarget(anchors, pages, 2, 855), { before, after, progress })
})

test('interpolation uses live scale and page position and clamps at the document edges', () => {
  const anchors = scrollAnchors([[1, 100, 3], [1, 140, 5]])
  for (const scale of [0.75, 1, 1.5, 2]) {
    const pages = [page(12, scale)]
    const { before, after, progress } = scrollTarget(anchors, pages, 1, 12 + 110 * scale)
    assert.equal(before.line, 3)
    assert.equal(after.line, 5)
    assert.equal(progress, 0.25)
    assert.equal(scrollTarget(anchors, pages, 1, 5).after.line, 3)
    assert.equal(scrollTarget(anchors, pages, 1, 900).before.line, 5)
  }
})

test('no source scroll in an included chapter or on a page without SyncTeX', () => {
  const anchors = scrollAnchors([[1, 60, 8], [1, 90, 0], [1, 120, 0], [1, 150, 10]])
  const pages = [page(0), page(850)]
  assert.equal(scrollTarget(anchors, pages, 1, 110), null)
  assert.equal(scrollTarget(anchors, pages, 2, 990), null)
  assert.equal(scrollTarget(scrollAnchors([]), pages, 1, 50), null)
})
