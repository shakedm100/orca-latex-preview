// Running heads, page numbers and floats can point far ahead of the body
// or back to an earlier line. Keep the longest ordered run of source lines.
function bodyRows(rows) {
  const ends = []
  const previous = []
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i][2]
    if (!line) continue
    let lo = 0
    let hi = ends.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (rows[ends[mid]][2] <= line) lo = mid + 1
      else hi = mid
    }
    previous[i] = ends[lo - 1]
    ends[lo] = i
  }
  const keep = new Set()
  for (let i = ends.at(-1); i !== undefined; i = previous[i]) keep.add(i)
  return rows.filter((row, i) => !row[2] || keep.has(i))
}

// A single source line may wrap over many PDF rows and even a page break.
// Give each row its relative position within that entire paragraph.
export function scrollAnchors(rows) {
  const body = bodyRows(rows)
  const pages = new Map()
  for (let start = 0; start < body.length;) {
    const line = body[start][2]
    let end = start + 1
    while (end < body.length && body[end][2] === line && body[end][0] <= body[end - 1][0] + 1) end++
    for (let i = start; i < end; i++) {
      const [page, y] = body[i]
      if (!pages.has(page)) pages.set(page, [])
      pages.get(page).push({ page, y, line, fraction: (i - start + 0.5) / (end - start) })
    }
    start = end
  }
  return pages
}

// Use the current page geometry so fit, zoom and the space between pages
// all contribute their actual on-screen distance.
export function scrollTarget(anchors, pages, pageNumber, center) {
  const rows = anchors.get(pageNumber)
  if (!rows?.length) return null
  const page = pages[pageNumber - 1]
  const y = (center - page.el.offsetTop) / page.scale
  let index = 0
  while (index < rows.length && rows[index].y < y) index++
  const before = rows[index - 1] ?? anchors.get(pageNumber - 1)?.at(-1) ?? rows[0]
  const next = pageNumber < pages.length ? anchors.get(pageNumber + 1)?.[0] : null
  const after = rows[index] ?? next ?? rows.at(-1)
  const top = (row) => {
    const page = pages[row.page - 1]
    return page.el.offsetTop + row.y * page.scale
  }
  const start = top(before)
  const distance = top(after) - start
  const progress = distance > 0 ? Math.max(0, Math.min(1, (center - start) / distance)) : 0
  // Do not scroll through unrelated source while viewing an included file.
  if (!before.line || !after.line) {
    const nearest = progress < 0.5 ? before : after
    return nearest.line ? { before: nearest } : null
  }
  return { before, after, progress }
}
