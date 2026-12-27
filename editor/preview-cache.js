// Orca recreates the editor frame when a tab comes back. Keep a small number of
// viewports and PDF transfers in the plugin's own origin across those reloads.
const limits = { frames: 6, pdfs: 3 }
const maxPdfBytes = 12 * 1024 * 1024

const database = new Promise((resolve) => {
  const open = indexedDB.open('latex-preview', 1)
  open.onupgradeneeded = () => {
    for (const name of Object.keys(limits)) {
      open.result.createObjectStore(name).createIndex('saved', 'saved')
    }
  }
  open.onsuccess = () => resolve(open.result)
  open.onerror = open.onblocked = () => resolve(null)
}).catch(() => null)

async function read(name, key) {
  // An unavailable or stalled store must never hold up a normal preview.
  const result = database.then((db) => new Promise((resolve) => {
    if (!db) return resolve(null)
    const request = db.transaction(name).objectStore(name).get(key)
    request.onsuccess = () => resolve(request.result?.value)
    request.onerror = () => resolve(null)
  }))
  return Promise.race([result, new Promise((resolve) => setTimeout(resolve, 100, null))]).catch(() => null)
}

async function write(name, key, value) {
  const db = await database
  if (!db) return
  try {
    const store = db.transaction(name, 'readwrite').objectStore(name)
    store.put({ value, saved: Date.now() }, key)
    const keys = store.index('saved').getAllKeys()
    keys.onsuccess = () => {
      for (const old of keys.result.slice(0, -limits[name])) store.delete(old)
    }
  } catch {
    // Storage may be disabled, full, or closing with the editor.
  }
}

export async function cachedPdf(digest, size) {
  if (!digest || size > maxPdfBytes) return null
  const bytes = await read('pdfs', digest)
  return bytes instanceof Uint8Array && bytes.length === size ? bytes : null
}

export function rememberPdf(digest, bytes) {
  if (digest && bytes.length <= maxPdfBytes) void write('pdfs', digest, bytes)
}

export function rememberFrame(key, id, canvas, pageCount) {
  canvas.toBlob((image) => {
    if (image) void write('frames', key, { id, pageCount, image })
  }, 'image/jpeg', 0.9)
}

export async function cachedFrame(key, id) {
  const frame = await read('frames', key)
  if (!frame || frame.id !== id) return null
  try {
    const bitmap = await createImageBitmap(frame.image)
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    canvas.getContext('2d').drawImage(bitmap, 0, 0)
    bitmap.close()
    canvas.className = 'preview-frame'
    canvas.setAttribute('aria-hidden', 'true')
    return { canvas, pageCount: frame.pageCount }
  } catch {
    return null
  }
}
