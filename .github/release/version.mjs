import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CommitParser } from 'conventional-commits-parser';
import semver from 'semver';

const header = /^(feat|fix|perf|revert|build|chore|ci|docs|refactor|style|test)(?:\(([^()\r\n]+)\))?!?: (\S.*)$/;
const parser = new CommitParser({
  headerPattern: header,
  breakingHeaderPattern: /^(\w+)(?:\(([^()\r\n]+)\))?!: (\S.*)$/,
  noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
});

export function validTitle(title) {
  return typeof title === 'string' && !/[\r\n]/.test(title) && header.test(title);
}

export function nextTag(previous, messages) {
  if (!previous) return 'v1.0.0';
  let bump;
  for (const message of messages) {
    const commit = parser.parse(message);
    if (commit.notes.length) return 'v' + semver.inc(previous, 'major');
    if (commit.type === 'feat') bump = 'minor';
    if (!bump && ['fix', 'perf', 'revert'].includes(commit.type)) bump = 'patch';
  }
  return bump ? 'v' + semver.inc(previous, bump) : '';
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trimEnd();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'title') {
    if (!validTitle(process.env.PR_TITLE)) throw new Error('Use a Conventional Commit PR title, e.g. feat(reader): add a keyboard shortcut');
  } else {
    const previous = git('tag', '--merged', 'HEAD', '--list', 'v*')
      .split('\n').filter(tag => /^v\d+\.\d+\.\d+$/.test(tag) && semver.valid(tag)).sort(semver.rcompare)[0];
    const messages = previous ? git('log', '--first-parent', '--format=%B%x00', previous + '..HEAD')
      .split('\0').map(message => message.trim()).filter(Boolean) : [];
    const tag = nextTag(previous, messages);
    console.log(tag ? 'Preparing ' + tag : 'No release for this commit.');
    appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\nprevious=' + (previous || '') + '\n');
  }
}

