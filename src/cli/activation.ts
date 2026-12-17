import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { isDisabled, setDisabled } from '../server/daemon.ts';
import type { CliDeps } from './deps.ts';
import { stopServer } from './ensure.ts';

export const PUBLICATION_MODES = ['auto', 'on-demand'] as const;
export type PublicationMode = typeof PUBLICATION_MODES[number];

export function publicationMode(home: string): PublicationMode {
  return fs.lstatSync(path.join(home, 'on-demand'), { throwIfNoEntry: false }) ? 'on-demand' : 'auto';
}

export async function withActivationLock<T>(deps: CliDeps, action: () => Promise<T>): Promise<T> {
  fs.mkdirSync(deps.home, { recursive: true });
  // The standalone OpenCode plugin takes the same lock for spool writes and delivery.
  // Wait for ongoing delivery before acknowledging disable, and serialize competing toggles.
  const release = await lockfile.lock(path.join(deps.home, 'activation'), {
    realpath: false,
    stale: 5_000,
    retries: { retries: 500, minTimeout: 40, maxTimeout: 100 },
  });
  try {
    return await action();
  } finally {
    await release();
  }
}

export async function runMode(deps: CliDeps, mode?: PublicationMode): Promise<number> {
  if (mode === undefined) {
    deps.stdout(publicationMode(deps.home));
    return 0;
  }
  return withActivationLock(deps, async () => {
    const marker = path.join(deps.home, 'on-demand');
    if (mode === 'auto') {
      fs.rmSync(marker, { force: true });
    } else if (publicationMode(deps.home) !== mode) {
      fs.writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
    }
    deps.stdout(mode);
    return 0;
  });
}

function changeActivation(deps: CliDeps, disabled: boolean): Promise<number> {
  return withActivationLock(deps, async () => {
    await setDisabled(deps.home, disabled);
    if (disabled) {
      const result = await stopServer(deps);
      if (result.status === 'failed') {
        deps.stderr(`sr: Speed Read is disabled. ${result.message}`);
        return 1;
      }
    }
    deps.stdout(disabled ? 'Speed Read is disabled. Run sr enable to resume.' : 'Speed Read is enabled.');
    return 0;
  });
}

export function runDisable(deps: CliDeps): Promise<number> {
  return changeActivation(deps, true);
}

export function runEnable(deps: CliDeps): Promise<number> {
  return changeActivation(deps, false);
}

export function runStatus(deps: CliDeps): number {
  if (isDisabled(deps.home)) deps.stdout('disabled');
  else deps.stdout(publicationMode(deps.home) === 'on-demand' ? 'on-demand' : 'enabled');
  return 0;
}
