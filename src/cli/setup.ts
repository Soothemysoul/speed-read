import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  directoryIdentity, hasLinkedDirectory, rememberProfile, removeIfEmpty, userHome, visitRememberedProfiles,
} from './agent-profiles.ts';
import type { CliDeps } from './deps.ts';

export const SETUP_AGENTS = ['codex', 'claude', 'opencode', 'pi'] as const;
export type SetupAgent = typeof SETUP_AGENTS[number];
const skillName = 'speed-read-inbox';
const bundledFile = new URL('../../skills/speed-read-inbox/SKILL.md', import.meta.url);
// Match only unmodified, LF-normalized copies shipped in previous releases.
function isBundledSkill(installed: string | undefined, current: string): boolean {
  return installed === current ||
    installed === '1eacfaef477a46f10898b2256ecdbaafa42055c2e9712ee2abcddfcd9025f8d8' || // v1.2.0
    installed === 'ed9c89a91b245e128931a25af882fb323300616dd9005a20886c1b4f7c8bb412' || // reader-adapted specs
    installed === 'fc2a322b6e3ac287b2f384344eb529ec8a97e2f36237f657bdd56c0ae2585b9a';   // direct reader links
}

function configDirectory(agent: SetupAgent, deps: CliDeps, defaults = false): string {
  const home = userHome(deps);
  const env = defaults ? {} : deps.env;
  switch (agent) {
    case 'codex': return env.CODEX_HOME || path.join(home, '.agents');
    case 'claude': return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    case 'opencode':
      return env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
    case 'pi': return env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
  }
}

function digest(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

function installedDigest(directory: string): string | undefined {
  const target = path.join(directory, 'SKILL.md');
  if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return digest(fs.readFileSync(target, 'utf8'));
}

export function runSetup(agent: SetupAgent, deps: CliDeps): void {
  const profile = path.resolve(deps.cwd, configDirectory(agent, deps));
  const skills = path.join(profile, 'skills');
  const directory = path.join(skills, skillName);
  const target = path.join(directory, 'SKILL.md');
  const bundled = fs.readFileSync(bundledFile, 'utf8');
  const current = digest(bundled);
  function finish(message: string): void {
    if (profile !== path.resolve(deps.cwd, configDirectory(agent, deps, true))) rememberProfile(profile, directory, deps);
    deps.stdout(`${message}: ${target}`);
  }
  const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
  const installed = existing && installedDigest(directory);
  if (installed === current) {
    finish('Skill already installed');
    return;
  }
  if (existing && !isBundledSkill(installed, current)) {
    throw new Error(`Existing skill at ${directory}. Move it aside or merge the bundled SKILL.md manually.`);
  }
  if (existing && (hasLinkedDirectory(directory, deps) || fs.lstatSync(target).isSymbolicLink())) {
    finish('Kept previously installed linked skill');
    return;
  }
  fs.mkdirSync(skills, { recursive: true });
  const staged = fs.mkdtempSync(path.join(skills, '.speed-read-'));
  try {
    fs.writeFileSync(path.join(staged, 'SKILL.md'), bundled);
    if (existing) {
      fs.renameSync(path.join(staged, 'SKILL.md'), target);
      finish('Updated skill');
      return;
    }
    try {
      fs.renameSync(staged, directory);
    } catch (error) {
      // Another setup process may have just installed the same skill.
      if (installedDigest(directory) !== current) throw error;
      finish('Skill already installed');
      return;
    }
    finish('Installed skill');
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

export function prepareRemoveAgentSkills(deps: CliDeps): () => void {
  const bundled = digest(fs.readFileSync(bundledFile, 'utf8'));
  const packageSkill = path.dirname(fs.realpathSync(bundledFile));
  const fallbackProfiles = new Set(SETUP_AGENTS.flatMap(agent => [false, true].map(defaults =>
    path.resolve(deps.cwd, configDirectory(agent, deps, defaults)))));
  // npm may remove the bundled directory before the actual skill cleanup.
  const packageLinks = new Map<string, string | undefined>();
  function rememberPackageLink(profile: string): void {
    const skills = path.join(profile, 'skills');
    const directory = path.join(skills, skillName);
    if (!hasLinkedDirectory(skills, deps) && fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink() &&
        fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory() &&
        path.relative(packageSkill, fs.realpathSync(directory)) === '') {
      packageLinks.set(directory, directoryIdentity(directory));
    }
  }
  visitRememberedProfiles(deps, profile => {
    fallbackProfiles.delete(profile);
    rememberPackageLink(profile);
  }, false);
  for (const profile of fallbackProfiles) rememberPackageLink(profile);
  function remove(profile: string, expectedIdentity?: string): void {
    const skills = path.join(profile, 'skills');
    const directory = path.join(skills, skillName);
    if (hasLinkedDirectory(skills, deps)) {
      deps.stdout(`Skipped linked profile path: ${skills}`);
      return;
    }
    const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!entry) return;
    if (expectedIdentity && directoryIdentity(directory) !== expectedIdentity) {
      deps.stdout(`Kept replacement skill directory: ${directory}`);
      return;
    }
    if (!entry.isSymbolicLink() && path.relative(packageSkill, fs.realpathSync(directory)) === '') {
      deps.stdout(`Kept packaged skill: ${directory}`);
      return;
    }
    const target = path.join(directory, 'SKILL.md');
    const installed = installedDigest(directory);
    const lostPackageTarget = entry.isSymbolicLink() && packageLinks.has(directory) &&
      packageLinks.get(directory) === directoryIdentity(directory) &&
      !fs.statSync(directory, { throwIfNoEntry: false });
    if (!isBundledSkill(installed, bundled) && !lostPackageTarget) {
      deps.stdout(`Kept unrecognized or customized skill: ${target}`);
      return;
    }
    if (entry.isSymbolicLink()) {
      fs.unlinkSync(directory);
      deps.stdout(`Removed skill link: ${directory}`);
      return;
    }
    if (fs.lstatSync(target).isSymbolicLink()) {
      deps.stdout(`Kept linked skill file: ${target}`);
      return;
    }
    fs.unlinkSync(target);
    removeIfEmpty(directory);
    deps.stdout(`Removed skill: ${target}`);
  }
  return () => {
    for (const profile of fallbackProfiles) remove(profile);
    visitRememberedProfiles(deps, remove, true);
  };
}

export function removeAgentSkills(deps: CliDeps): void {
  prepareRemoveAgentSkills(deps)();
}
