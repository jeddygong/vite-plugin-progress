import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build, version } from 'vite'

test('the legacy example builds its Vue 2 component on Vite 7.3 or newer', async () => {
  const [major, minor] = version.split('.').map(Number)
  assert.ok(major > 7 || (major === 7 && minor >= 3), `Unexpected Vite version ${version}`)

  const { output } = await build({
    root: fileURLToPath(new URL('.', import.meta.url)),
    logLevel: 'silent',
    build: { write: false }
  })
  const entry = output.find(file => file.type === 'chunk' && file.isEntry)
  assert.ok(entry?.moduleIds.some(id => id.endsWith('/App.vue')))
  assert.match(entry.code, /Vue 2 build progress/)
})
