// runs via `orca plugin test .`: mockEditorHost installs globalThis.orca with
// the real frame shell's document API over an in-memory file.
import { assert, mockEditorHost, test } from 'orca/testing'
import { openDocument } from './doc.ts'

test('openDocument reads the whole markdown through the frame session', async () => {
  const md = '# Заголовок\n\nПервое предложение.\n'
  const host = mockEditorHost({ text: md })
  const doc = await openDocument()
  assert.equal(doc.value, md)
  assert.equal(doc.readOnly, false)
  doc.dispose()
  host.dispose()
})

test('onReplace delivers outside writes (an agent edited the file)', async () => {
  const host = mockEditorHost({ text: '# a\n' })
  const doc = await openDocument()
  const seen: string[] = []
  doc.onReplace((v) => seen.push(v))
  host.replace('# b\n\nвнешняя правка')
  await host.flush()
  assert.equal(seen.length, 1)
  assert.match(seen[0], /внешняя правка/)
  doc.dispose()
  host.dispose()
})

test('no document API (not an editor frame): readable error, not a crash', async () => {
  const host = mockEditorHost({ text: 'x' })
  host.dispose() // removes globalThis.orca
  await assert.rejects(() => openDocument(), /custom editor/)
})
