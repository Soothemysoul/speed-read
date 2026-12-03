import assert from 'node:assert/strict';
import test from 'node:test';
import { nextTag, validTitle } from './version.mjs';

test('bootstrap, replays and documentation-only ranges', () => {
  assert.equal(nextTag(undefined, []), 'v1.0.0');
  assert.equal(nextTag('v1.0.0', []), '');
  assert.equal(nextTag('v1.0.0', ['docs: explain flags', 'ci: check the tarball']), '');
});

test('release uses the highest change across the entire range', () => {
  assert.equal(nextTag('v1.2.3', ['perf: reduce memory', 'fix(cli): handle spaces']), 'v1.2.4');
  assert.equal(nextTag('v1.2.3', ['feat: add a command', 'fix: handle tabs']), 'v1.3.0');
  assert.equal(nextTag('v1.2.3', ['revert: restore old behavior']), 'v1.2.4');
  for (const message of ['feat(cli)!: change flags', 'refactor!: move the config',
    'chore: clean up\n\nBREAKING CHANGE: the old command was removed',
    'fix: adjust API\n\nBREAKING-CHANGE: arguments changed']) {
    assert.equal(nextTag('v1.2.3', ['feat: add a command', message]), 'v2.0.0');
  }
});

test('checked PR titles fit squash commit parsing', () => {
  for (const title of ['feat(cli)!: replace command', 'fix: restore reader', 'docs(readme): add a demo']) assert.ok(validTitle(title));
  for (const title of ['', 'fix: ', 'fix(): broken', 'docs only', 'feat: line\nbreak']) assert.equal(validTitle(title), false);
});

