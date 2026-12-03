import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { isDisabled, setDisabled } from '../server/daemon.ts';
import type { CliDeps } from './deps.ts';
import { stopServer } from './ensure.ts';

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
  deps.stdout(isDisabled(deps.home) ? 'disabled' : 'enabled');
  return 0;
}
