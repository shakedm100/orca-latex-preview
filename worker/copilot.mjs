// One local language server shared by opted-in split views. Each tab owns a virtual .tex
// document, a cancellable request and at most one suggestion awaiting feedback.
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { contextFor, insertion, position } from './copilot-context.mjs'
import { startServer } from './copilot-server.mjs'

export function registerCopilot(orca, sessions) {
  const tabs = new Map()
  let server
  let disposed = false

  function close(id) {
    const tab = tabs.get(id)
    if (!tab) return
    tabs.delete(id)
    tab.pending?.abort()
    if (tab.version) server?.notify('textDocument/didClose', { textDocument: { uri: tab.uri } })
    if (!tabs.size) server?.stop()
  }

  function reset() {
    for (const id of tabs.keys()) close(id)
    server?.stop()
  }

  function handle(name, handler) {
    orca.panels.handle('inline.' + name, async (input, { panel, signal }) => {
      const id = input?.sessionId
      const session = sessions.get(id)
      if (!session || session.panelId !== panel.id || panel.surface !== 'editor' || panel.contributionId !== 'split' ||
          !session.build.workspace || session.build.workspace.remote) return { state: 'off' }
      if (name !== 'close' && (await orca.settings.get('copilotEnabled')) !== true) {
        reset()
        return { state: 'off' }
      }
      if (disposed || signal.aborted || sessions.get(id) !== session) return { state: 'off' }
      return handler(id, input, signal)
    })
  }

  handle('status', async (id) => {
    server ??= startServer(orca.api, () => {
      server = null
      tabs.clear()
    })
    if (!server) return { state: 'missing' }
    if (!tabs.has(id)) {
      const uri = pathToFileURL(join(tmpdir(), 'orca-latex-preview', randomUUID() + '.tex')).href
      tabs.set(id, { uri, version: 0 })
    }
    const state = await server.ready
    if (state !== 'signed-in') close(id)
    return { state }
  })
  handle('close', (id) => {
    close(id)
    return null
  })

  handle('ask', async (id, { prefix, suffix }, outer) => {
    const tab = tabs.get(id)
    if (!tab || !server) return { state: 'error' }
    tab.pending?.abort()
    tab.shown = null
    const doc = contextFor(prefix, suffix)
    if (!doc) {
      if (tab.version) server.notify('textDocument/didClose', { textDocument: { uri: tab.uri } })
      tab.version = 0
      return { state: 'filtered' }
    }
    const pending = new AbortController()
    tab.pending = pending
    const signal = AbortSignal.any([outer, pending.signal, AbortSignal.timeout(4000)])
    try {
      const state = await server.ready
      signal.throwIfAborted()
      if (state !== 'signed-in' || tabs.get(id) !== tab) return { state: 'error' }

      const { uri } = tab
      const textDocument = { uri, version: ++tab.version }
      if (tab.version === 1) {
        server.notify('textDocument/didOpen', { textDocument: { ...textDocument, languageId: 'latex', text: doc.text } })
      } else {
        const range = { start: { line: 0, character: 0 }, end: tab.end }
        server.notify('textDocument/didChange', { textDocument, contentChanges: [{ range, text: doc.text }] })
      }
      tab.end = position(doc.text)
      server.notify('textDocument/didFocus', { textDocument: { uri } })
      const answer = await server.request('textDocument/inlineCompletion', {
        textDocument, position: doc.position, context: { triggerKind: 2 },
        formattingOptions: { tabSize: 2, insertSpaces: true }
      }, signal)
      signal.throwIfAborted()
      const item = (Array.isArray(answer) ? answer : answer?.items)?.[0]
      const result = insertion(item, doc)
      if (!result) return { state }
      const key = randomUUID()
      tab.shown = { key, item, lead: result.lead, length: result.text.length }
      return { state, key, text: result.text }
    } catch {
      if (signal.aborted) return { state: 'signed-in' }
      if (tabs.get(id) === tab) close(id)
      return { state: 'error' }
    } finally {
      if (tab.pending === pending) tab.pending = null
    }
  })

  handle('feedback', (id, { key, action, length }) => {
    const tab = tabs.get(id)
    const shown = tab?.shown
    if (!shown || shown.key !== key) return null
    const { item } = shown
    if (action === 'show' && !shown.seen) {
      shown.seen = true
      server.notify('textDocument/didShowCompletion', { item })
    } else if (action === 'partial' && Number.isInteger(length) && length > 0 && length < shown.length) {
      server.notify('textDocument/didPartiallyAcceptCompletion', { item, acceptedLength: shown.lead + length })
    } else if (action === 'accept') {
      tab.shown = null
      if (item.command?.command === 'github.copilot.didAcceptCompletionItem') {
        void server.request('workspace/executeCommand', item.command).catch(() => {})
      }
    }
    return null
  })

  const settings = orca.settings.onDidChange(async ({ key }) => {
    if (key === 'copilotEnabled' && (await orca.settings.get(key).catch(() => false)) !== true) reset()
  })
  return {
    close,
    dispose() {
      disposed = true
      settings.dispose()
      reset()
    }
  }
}
