// Inline text is a decoration. Only accepting it edits the buffer and schedules a PDF build.
import {
  Decoration, EditorView, Prec, StateEffect, StateField, ViewPlugin, WidgetType, keymap,
  acceptCompletion, closeCompletion, completionStatus, hasNextSnippetField
} from './vendor/codemirror.mjs'

class Ghost extends WidgetType {
  constructor(text) {
    super()
    this.text = text
  }
  eq(other) { return this.text === other.text }
  get lineBreaks() { return this.text.split('\n').length - 1 }
  toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-copilot-ghost'
    span.setAttribute('aria-hidden', 'true')
    span.textContent = this.text
    return span
  }
}

const hints = {
  starting: 'Connecting to GitHub Copilot…',
  busy: 'Waiting for GitHub Copilot…',
  'signed-in': 'GitHub Copilot · Tab to accept, Esc to dismiss, Alt+\\ to request. Click to pause in this tab.',
  paused: 'Resume GitHub Copilot in this tab',
  'signed-out': 'Sign in to the Copilot language server, then click to retry.',
  'no-access': 'This account does not have access to GitHub Copilot.',
  missing: 'Install the Copilot language server, then click to retry.',
  error: 'Copilot unavailable. Click to reconnect.',
  filtered: 'Skipped this suggestion because the text may contain a secret.'
}

function remaining(item, length) {
  if (length >= item.text.length) return null
  return { ...item, at: item.at + length, consumed: item.consumed + length, text: item.text.slice(length) }
}

export function inlineCopilot(sessionId) {
  const button = document.getElementById('copilot')
  const request = (name, input, options) => orca.plugin.request('inline.' + name, { sessionId, ...input }, options)
  const report = (item, action, length) => {
    void request('feedback', { key: item.key, action, length }).catch(() => {})
  }

  const offer = StateEffect.define()
  const visible = StateField.define({
    create: () => null,
    update(item, tr) {
      const effect = tr.effects.find((e) => e.is(offer))
      if (effect) return effect.value
      if (!item || tr.state.readOnly) return null
      // Typing the suggestion character by character needs no round trip.
      if (tr.isUserEvent('input.type') && tr.startState.selection.main.empty) {
        const end = tr.newSelection.main.head
        const length = end - item.at
        if (length > 0 && tr.newDoc.length - tr.startState.doc.length === length &&
            tr.newDoc.sliceString(item.at, end) === item.text.slice(0, length)) return remaining(item, length)
      }
      return tr.docChanged || tr.selection ? null : item
    },
    provide: (field) => EditorView.decorations.from(field, (item) => item
      ? Decoration.set([Decoration.widget({ side: 1, widget: new Ghost(item.text) }).range(item.at)])
      : Decoration.none)
  })

  function accept(view, kind) {
    const { state } = view
    const item = state.field(visible)
    if (!item || view.composing || state.readOnly || completionStatus(state) === 'active' || state.selection.main.head !== item.at) return false
    let part = item.text
    if (kind === 'word') part = part.match(/^\s*(?:\\[A-Za-z@]+|[\p{L}\p{N}_]+|[^\s])/u)?.[0] || part
    if (kind === 'line') part = part.match(/^\n?[^\n]+/)?.[0] || '\n'
    const next = remaining(item, part.length)
    view.dispatch({
      changes: { from: item.at, insert: part },
      selection: { anchor: item.at + part.length },
      scrollIntoView: true,
      userEvent: 'input.complete',
      effects: offer.of(next)
    })
    report(item, next ? 'partial' : 'accept', item.consumed + part.length)
    return true
  }

  const plugin = ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view
      this.toggle = () => {
        if (this.active()) {
          this.dismiss()
          this.status('paused')
          void request('close').catch(() => {})
        } else void this.connect()
        view.focus()
      }
      button.hidden = false
      button.addEventListener('click', this.toggle)
      void this.connect()
    }
    status(state) {
      if (this.disposed) return
      this.state = button.dataset.state = state
      button.disabled = state === 'starting'
      button.title = hints[state] ?? hints.error
      button.setAttribute('aria-label', button.title)
      button.setAttribute('aria-pressed', String(this.active()))
    }
    active() {
      return !this.disposed && ['signed-in', 'busy', 'filtered'].includes(this.state)
    }
    async connect() {
      this.status('starting')
      try {
        const { state } = await request('status', {}, { timeoutMs: 15000 })
        this.status(state)
      } catch {
        this.status('error')
      }
    }
    cancel() {
      clearTimeout(this.timer)
      this.timer = null
      this.controller?.abort()
      this.controller = null
      if (this.state === 'busy') this.status('signed-in')
    }
    dismiss() {
      this.cancel()
      if (this.view.state.field(visible, false)) this.view.dispatch({ effects: offer.of(null) })
    }
    eligible() {
      const { state, hasFocus, composing } = this.view
      return this.active() && hasFocus && !composing && !this.inIME && !state.readOnly &&
        state.selection.ranges.length === 1 && state.selection.main.empty &&
        !completionStatus(state) && !hasNextSnippetField(state)
    }
    update(update) {
      // A LaTeX query is briefly pending after any key. Only a real menu supersedes a suggestion.
      if (completionStatus(update.state) === 'active' && update.state.field(visible)) {
        // Dispatch only after CodeMirror finishes this update.
        queueMicrotask(() => this.dismiss())
      }
      if (!update.docChanged && !update.selectionSet) return
      const typing = update.transactions.some((tr) => tr.isUserEvent('input.type') || tr.isUserEvent('delete.backward'))
      if (typing && update.docChanged && !this.inIME && !update.state.field(visible)) this.schedule(165)
      else this.cancel()
    }
    schedule(delay) {
      this.cancel()
      if (this.active()) this.timer = setTimeout(() => this.ask(), delay)
    }
    async ask() {
      this.timer = null
      if (!this.eligible()) return
      const { doc, selection } = this.view.state
      const at = selection.main.head
      const prefix = doc.sliceString(Math.max(0, at - 8000), at)
      const suffix = doc.sliceString(at, Math.min(doc.length, at + 4000))
      if (!prefix.trim()) return
      const controller = new AbortController()
      this.controller = controller
      this.status('busy')
      try {
        const reply = await request('ask', { prefix, suffix }, { signal: controller.signal, timeoutMs: 5500 })
        if (controller.signal.aborted) return
        this.status(reply.state)
        if (!reply.text || !this.eligible() || this.view.state.doc !== doc || this.view.state.selection.main.head !== at) return
        const item = { at, key: reply.key, text: reply.text, consumed: 0 }
        this.view.dispatch({ effects: offer.of(item) })
        report(item, 'show')
      } catch {
        if (!controller.signal.aborted) this.status('error')
      } finally {
        if (this.controller === controller) this.controller = null
      }
    }
    destroy() {
      this.disposed = true
      this.cancel()
      button.removeEventListener('click', this.toggle)
      button.hidden = true
      void request('close').catch(() => {})
    }
  }, {
    eventHandlers: {
      blur() { this.dismiss() },
      compositionstart() {
        this.inIME = true
        this.dismiss()
      },
      compositionend() {
        this.inIME = false
        this.schedule(165)
      }
    }
  })

  return [visible, plugin, Prec.highest(keymap.of([
    { key: 'Tab', run: (view) => completionStatus(view.state) === 'active' ? acceptCompletion(view) : accept(view) },
    { key: 'Mod-ArrowRight', run: (view) => accept(view, 'word') },
    { key: 'Ctrl-ArrowRight', run: (view) => accept(view, 'word') },
    { key: 'Mod-Alt-ArrowRight', run: (view) => accept(view, 'line') },
    { key: 'Escape', run(view) {
      const p = view.plugin(plugin)
      const handled = !!(p.timer || p.controller || view.state.field(visible))
      p.dismiss()
      return handled && !completionStatus(view.state)
    } },
    { key: 'Alt-\\', run(view) {
      const p = view.plugin(plugin)
      if (!p.active() || p.inIME || view.composing || hasNextSnippetField(view.state)) return false
      closeCompletion(view)
      p.dismiss()
      p.schedule(0)
      return true
    } }
  ]))]
}
