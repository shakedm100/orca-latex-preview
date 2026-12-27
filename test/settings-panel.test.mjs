import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { OPTIONS, optionsFor } from '../editor/settings-panel.js'

const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
const declared = new Map(manifest.contributes.settings.map((setting) => [setting.key, setting]))
const options = OPTIONS.filter((option) => option.key)

test('the panel offers settings the manifest declares, with the same defaults and choices', () => {
  for (const { key, fallback, choices } of options) {
    const setting = declared.get(key)
    assert.ok(setting, key)
    assert.equal(fallback, setting.default, key)
    assert.deepEqual(choices, setting.enum && Object.fromEntries(setting.enum.map((value, i) => [value, setting.enumLabels[i]])), key)
  }
})

test('what sends text away or writes on a host is off by default', () => {
  assert.equal(declared.get('copilotEnabled').default, false)
  assert.equal(declared.get('uploadPdf').default, false)
})

test('settings that let a document run commands are not in the panel', () => {
  for (const key of ['shellEscape', 'trustProjectLatexmkrc', 'sshFolders']) assert.ok(!options.some((option) => option.key === key), key)
})

test('the PDF view leaves out what only the source pane has', () => {
  const pdf = optionsFor(false)
  assert.ok(!pdf.some((option) => option.split || option.group === 'Editor'))
  assert.equal(pdf[0].group, 'Building')
  assert.equal(optionsFor(true).length, OPTIONS.length)
})
