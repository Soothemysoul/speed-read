import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliDeps } from './deps.ts';

export function userHome({ env, platform }: CliDeps): string {
  return (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
}

// Inspect the whole user-managed path, including a junction at the config or skills directory.
export function hasLinkedDirectory(directory: string, deps: CliDeps): boolean {
  const home = path.resolve(userHome(deps));
  const parent = path.dirname(directory);
  if (directory !== home && directory !== parent && hasLinkedDirectory(parent, deps)) return true;
  return fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

export function removeIfEmpty(directory: string): void {
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

function recordName(profile: string): string {
  return createHash('sha256').update(profile).digest('hex') + '.json';
}

// One receipt per custom profile avoids losing registrations from concurrent setups.
// The directory identity distinguishes our install from a replacement at the same path.
export function directoryIdentity(directory: string): string | undefined {
  const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}`;
}

export function rememberProfile(profile: string, directory: string, deps: CliDeps): void {
  const registry = path.resolve(deps.home, 'agent-profiles');
  if (hasLinkedDirectory(registry, deps)) throw new Error(`Cannot save agent profile through a link: ${registry}`);
  fs.mkdirSync(registry, { recursive: true, mode: 0o700 });
  const receipt = path.join(registry, recordName(profile));
  const temp = path.join(registry, randomUUID() + '.tmp');
  try {
    fs.writeFileSync(temp, JSON.stringify({ profile, identity: directoryIdentity(directory) }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, receipt);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function visitRememberedProfiles(deps: CliDeps, visit: (profile: string, identity: string) => void, forget: boolean): void {
  const registry = path.resolve(deps.home, 'agent-profiles');
  if (hasLinkedDirectory(registry, deps)) {
    if (forget) deps.stdout(`Kept linked profile registry: ${registry}`);
    return;
  }
  if (!fs.lstatSync(registry, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of fs.readdirSync(registry, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const receipt = path.join(registry, entry.name);
    const raw = fs.readFileSync(receipt, 'utf8');
    let record;
    try { record = JSON.parse(raw); } catch { /* Leave unrecognized files in place. */ }
    if (typeof record?.profile !== 'string' || !path.isAbsolute(record.profile) ||
        path.normalize(record.profile) !== record.profile || entry.name !== recordName(record.profile) ||
        typeof record.identity !== 'string' || !/^\d+:\d+$/.test(record.identity)) {
      if (forget) deps.stdout(`Kept unrecognized agent profile record: ${receipt}`);
      continue;
    }
    visit(record.profile, record.identity);
    if (forget) fs.unlinkSync(receipt);
  }
  if (forget) removeIfEmpty(registry);
}
