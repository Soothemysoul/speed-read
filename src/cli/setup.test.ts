import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { main } from './index.ts';
import { makeHome, testDeps } from './test-helpers.ts';

const source = fileURLToPath(new URL('../../skills/speed-read-inbox/SKILL.md', import.meta.url));
let user: string;

beforeEach(() => {
  user = makeHome('setup');
});
afterEach(() => {
  fs.rmSync(user, { recursive: true, force: true });
});

function fixture(env: NodeJS.ProcessEnv = {}) {
  return testDeps({
    cwd: user,
    home: path.join(user, 'reader'),
    env: { HOME: user, USERPROFILE: user, ...env },
    platform: process.platform,
  });
}

it('prints the version of the installed package', async () => {
  const deps = fixture();
  const manifest = new URL('../../package.json', import.meta.url);
  const version = JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
  expect(await main(['--version'], deps)).toBe(0);
  expect(deps.lines).toEqual([version]);
});

it.each([
  ['codex', '.agents/skills'],
  ['claude', '.claude/skills'],
  ['opencode', '.config/opencode/skills'],
  ['pi', '.pi/agent/skills'],
])('installs the bundled skill for %s and accepts repeat setup', async (agent, dir) => {
  const deps = fixture();
  const args = ['setup', '--agent', agent];
  const target = path.join(user, dir, 'speed-read-inbox', 'SKILL.md');
  expect(await main(args, deps)).toBe(0);
  expect(fs.readFileSync(target)).toEqual(fs.readFileSync(source));
  expect(await main(args, deps)).toBe(0);
  expect(deps.lines.join('\n')).toContain(target);
  expect(fs.existsSync(deps.home)).toBe(false);
});

it.each([
  ['codex', 'CODEX_HOME', 'skills'],
  ['claude', 'CLAUDE_CONFIG_DIR', 'skills'],
  ['opencode', 'OPENCODE_CONFIG_DIR', 'skills'],
  ['opencode', 'XDG_CONFIG_HOME', 'opencode/skills'],
  ['pi', 'PI_CODING_AGENT_DIR', 'skills'],
])('honors %s configuration through %s', async (agent, variable, suffix) => {
  const config = path.join(user, 'custom profile');
  const deps = fixture({ [variable]: config });
  expect(await main(['setup', '--agent', agent], deps)).toBe(0);
  expect(fs.existsSync(path.join(config, suffix, 'speed-read-inbox/SKILL.md'))).toBe(true);
});

it('recognizes a linked skill, preserves local edits and never fills a linked empty directory', async () => {
  const linked = path.join(user, 'my-skills');
  const skills = path.join(user, '.claude', 'skills');
  fs.mkdirSync(linked);
  fs.mkdirSync(skills, { recursive: true });
  fs.symlinkSync(linked, path.join(skills, 'speed-read-inbox'), 'junction');
  const target = path.join(linked, 'SKILL.md');
  const deps = fixture();
  const args = ['setup', '--agent', 'claude'];
  expect(await main(args, deps)).toBe(1);
  expect(fs.readdirSync(linked)).toEqual([]);
  fs.copyFileSync(source, target);
  expect(await main(args, deps)).toBe(0);
  fs.writeFileSync(target, '# Customized');
  expect(await main(args, deps)).toBe(1);
  expect(deps.errLines.join('\n')).toContain(path.join(skills, 'speed-read-inbox'));
  expect(fs.readFileSync(target, 'utf8')).toBe('# Customized');
});

it('lists supported agents in command help and rejects missing or invalid values', async () => {
  const deps = fixture();
  expect(await main(['setup', '--help'], deps)).toBe(0);
  for (const agent of ['codex', 'claude', 'opencode', 'pi']) {
    expect(deps.lines.join('\n')).toContain(agent);
  }
  expect(await main(['setup'], deps)).not.toBe(0);
  expect(await main(['setup', '--agent', 'unknown'], deps)).not.toBe(0);
  expect(fs.readdirSync(user)).toEqual([]);
});
