import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliDeps } from './deps.ts';

export const SETUP_AGENTS = ['codex', 'claude', 'opencode', 'pi'] as const;
export type SetupAgent = typeof SETUP_AGENTS[number];
const skillName = 'speed-read-inbox';
const bundledFile = new URL('../../skills/speed-read-inbox/SKILL.md', import.meta.url);

function configDirectory(agent: SetupAgent, { env, platform }: CliDeps): string {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  switch (agent) {
    case 'codex': return env.CODEX_HOME || path.join(home, '.agents');
    case 'claude': return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    case 'opencode':
      return env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
    case 'pi': return env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
  }
}

function installedSkillMatches(directory: string, bundled: string): boolean {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })) return false;
  const target = path.join(directory, 'SKILL.md');
  if (fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory() &&
      fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
    const installed = fs.readFileSync(target, 'utf8');
    if (installed.replace(/\r\n/g, '\n') === bundled.replace(/\r\n/g, '\n')) return true;
  }
  throw new Error(`Existing skill at ${directory}. Move it aside or merge the bundled SKILL.md manually.`);
}

export function runSetup(agent: SetupAgent, deps: CliDeps): void {
  const skills = path.resolve(deps.cwd, configDirectory(agent, deps), 'skills');
  const directory = path.join(skills, skillName);
  const target = path.join(directory, 'SKILL.md');
  const bundled = fs.readFileSync(bundledFile, 'utf8');
  const alreadyInstalled = `Skill already installed: ${target}`;
  if (installedSkillMatches(directory, bundled)) {
    deps.stdout(alreadyInstalled);
    return;
  }
  fs.mkdirSync(skills, { recursive: true });
  const staged = fs.mkdtempSync(path.join(skills, '.speed-read-'));
  try {
    fs.writeFileSync(path.join(staged, 'SKILL.md'), bundled);
    try {
      fs.renameSync(staged, directory);
    } catch (error) {
      // Another setup process may have just installed the same skill.
      if (!installedSkillMatches(directory, bundled)) throw error;
      deps.stdout(alreadyInstalled);
      return;
    }
    deps.stdout(`Installed skill: ${target}`);
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}
