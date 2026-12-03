// runs via `orca plugin test .`: Node, no DOM, no React.
import { assert, test } from 'orca/testing'
import { keyAction } from './keys.ts'

const k = (key: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) =>
  ({ key, ...mods })

test('space toggles, arrows step and nudge wpm', () => {
  assert.equal(keyAction(k(' ')), 'toggle')
  assert.equal(keyAction(k('Spacebar')), 'toggle') // legacy key value
  assert.equal(keyAction(k('ArrowRight')), 'stepFwd')
  assert.equal(keyAction(k('ArrowLeft')), 'stepBack')
  assert.equal(keyAction(k('ArrowUp')), 'wpmUp')
  assert.equal(keyAction(k('ArrowDown')), 'wpmDown')
  assert.equal(keyAction(k('r')), 'restartSection')
  assert.equal(keyAction(k('R')), 'restartSection')
  assert.equal(keyAction(k('Home')), 'gotoStart')
})

test('foreign chords and plain letters pass through to Orca', () => {
  assert.equal(keyAction(k(' ', { ctrlKey: true })), null)
  assert.equal(keyAction(k(' ', { metaKey: true })), null)
  assert.equal(keyAction(k(' ', { altKey: true })), null)
  assert.equal(keyAction(k('ArrowRight', { shiftKey: true })), 'stepFwd') // shift — ours
  assert.equal(keyAction(k('a')), null)
  assert.equal(keyAction(k('Enter')), null)
  assert.equal(keyAction(k('Tab')), null)
})
