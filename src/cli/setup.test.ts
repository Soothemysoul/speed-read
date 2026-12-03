import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from './index.ts';
import { prepareRemoveAgentSkills, removeAgentSkills } from './setup.ts';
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

it('removes all standard installs with overrides active, preserves other files and accepts a retry', async () => {
  const deps = fixture();
  for (const agent of ['codex', 'claude', 'opencode', 'pi']) {
    expect(await main(['setup', '--agent', agent], deps)).toBe(0);
  }
  const skills = path.join(user, '.claude/skills');
  fs.writeFileSync(path.join(skills, 'other.md'), 'other skill');
  fs.writeFileSync(path.join(skills, 'speed-read-inbox/notes.md'), 'my notes');
  const targets = deps.lines.map(line => line.slice('Installed skill: '.length));
  const shifted = fixture({ CLAUDE_CONFIG_DIR: 'another profile' });
  removeAgentSkills(shifted);
  removeAgentSkills(shifted);
  for (const target of targets) expect(fs.existsSync(target)).toBe(false);
  expect(fs.readFileSync(path.join(skills, 'other.md'), 'utf8')).toBe('other skill');
  expect(fs.readFileSync(path.join(skills, 'speed-read-inbox/notes.md'), 'utf8')).toBe('my notes');
  expect(fs.existsSync(path.join(user, '.agents/skills/speed-read-inbox'))).toBe(false);
});

it('finds multiple previously configured profiles without their environment variables', async () => {
  for (const profile of ['one', 'two']) {
    expect(await main(['setup', '--agent', 'codex'], fixture({ CODEX_HOME: profile }))).toBe(0);
  }
  const second = path.join(user, 'two/skills/speed-read-inbox/SKILL.md');
  fs.appendFileSync(second, 'my instructions');
  const deps = fixture();
  removeAgentSkills(deps);
  expect(fs.existsSync(path.join(user, 'one/skills/speed-read-inbox'))).toBe(false);
  expect(fs.readFileSync(second, 'utf8')).toContain('my instructions');
  expect(deps.lines.join('\n')).toContain(second);
});

it('preserves a replacement directory at a recorded path even if it contains the same skill', async () => {
  const deps = fixture({ PI_CODING_AGENT_DIR: 'custom-pi' });
  expect(await main(['setup', '--agent', 'pi'], deps)).toBe(0);
  const directory = path.join(user, 'custom-pi/skills/speed-read-inbox');
  fs.renameSync(directory, path.join(user, 'original'));
  fs.mkdirSync(directory);
  fs.copyFileSync(source, path.join(directory, 'SKILL.md'));
  removeAgentSkills(fixture());
  expect(fs.readFileSync(path.join(directory, 'SKILL.md'))).toEqual(fs.readFileSync(source));
});

it('retains the custom profile receipt after a failed removal so the next run can retry', async () => {
  const deps = fixture({ CLAUDE_CONFIG_DIR: 'custom-claude' });
  expect(await main(['setup', '--agent', 'claude'], deps)).toBe(0);
  const directory = path.join(user, 'custom-claude/skills/speed-read-inbox');
  const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('in use'); });
  try {
    expect(() => removeAgentSkills(fixture())).toThrow('in use');
  } finally {
    unlink.mockRestore();
  }
  removeAgentSkills(fixture());
  expect(fs.existsSync(directory)).toBe(false);
  expect(fs.existsSync(path.join(deps.home, 'agent-profiles'))).toBe(false);
});

it('unlinks only recognized skill junctions and preserves skills reached through parent junctions', () => {
  const remote = path.join(user, 'external/skills/speed-read-inbox');
  fs.mkdirSync(remote, { recursive: true });
  fs.copyFileSync(source, path.join(remote, 'SKILL.md'));
  const skills = path.join(user, '.agents/skills');
  fs.mkdirSync(skills, { recursive: true });
  const linked = path.join(skills, 'speed-read-inbox');
  fs.symlinkSync(remote, linked, 'junction');
  fs.symlinkSync(path.join(user, 'external'), path.join(user, '.claude'), 'junction');
  removeAgentSkills(fixture());
  expect(fs.existsSync(linked)).toBe(false);
  expect(fs.readFileSync(path.join(remote, 'SKILL.md'))).toEqual(fs.readFileSync(source));
  expect(fs.lstatSync(path.join(user, '.claude')).isSymbolicLink()).toBe(true);

  fs.symlinkSync(remote, linked, 'junction');
  fs.writeFileSync(path.join(remote, 'SKILL.md'), 'custom');
  removeAgentSkills(fixture());
  expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
});

it('remembers a link into the package so it can unlink it after npm removes its target', () => {
  const deps = fixture();
  const packageSkill = path.join(user, 'package/skills/speed-read-inbox');
  fs.mkdirSync(packageSkill, { recursive: true });
  fs.copyFileSync(source, path.join(packageSkill, 'SKILL.md'));
  const skills = path.join(user, '.agents/skills');
  fs.mkdirSync(skills, { recursive: true });
  const link = path.join(skills, 'speed-read-inbox');
  fs.symlinkSync(packageSkill, link, 'junction');
  const realpath = vi.spyOn(fs, 'realpathSync').mockReturnValueOnce(path.join(packageSkill, 'SKILL.md'));
  let remove;
  try { remove = prepareRemoveAgentSkills(deps); } finally { realpath.mockRestore(); }
  fs.unlinkSync(path.join(packageSkill, 'SKILL.md'));
  fs.rmdirSync(packageSkill);
  remove();
  expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
});
