import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { runDisable, runEnable, runStatus } from './activation.ts';
import { ensureServer } from './ensure.ts';
import { healthBody, putState, testDeps } from './test-helpers.ts';

let deps: ReturnType<typeof testDeps>;
let marker: string;
beforeEach(() => {
  deps = testDeps({ fetch: vi.fn(), spawn: vi.fn() });
  marker = path.join(deps.home, 'disabled');
});
afterEach(() => {
  fs.rmSync(deps.home, { recursive: true, force: true });
});

it('blocks ensure before discovery or spawn when the persistent marker is present', async () => {
  fs.writeFileSync(marker, '');
  putState(deps.home);
  await expect(ensureServer(deps)).rejects.toThrow('sr enable');
  expect(deps.fetch).not.toHaveBeenCalled();
  expect(deps.spawn).not.toHaveBeenCalled();
});

it('disables an older daemon, preserves its port and enables on demand', async () => {
  const state = putState(deps.home, { version: '1' });
  const running = {
    ...deps, fetch: async () => healthBody(state.pid, state.version),
    kill: () => { throw Object.assign(new Error(), { code: 'ESRCH' }); },
    spawnSync: vi.fn(deps.spawnSync),
  };
  expect(await runDisable(running)).toBe(0);
  expect(running.spawnSync).toHaveBeenCalledWith('taskkill', ['/PID', String(state.pid), '/F']);
  expect(fs.readFileSync(path.join(deps.home, 'reader-port'), 'utf8')).toBe(String(state.port));
  expect(await runDisable(running)).toBe(0);
  expect(runStatus(deps)).toBe(0);
  expect(deps.lines.at(-1)).toBe('disabled');
  expect(await runEnable(deps)).toBe(0);
  expect(await runEnable(deps)).toBe(0);
  expect(runStatus(deps)).toBe(0);
  expect(deps.lines.at(-1)).toBe('enabled');
  expect(fs.existsSync(marker)).toBe(false);
  expect(deps.spawn).not.toHaveBeenCalled();
});

it('keeps the switch off and reports failure when the daemon does not exit', async () => {
  const state = putState(deps.home);
  expect(await runDisable({ ...deps, fetch: async () => healthBody(state.pid) })).toBe(1);
  expect(fs.existsSync(marker)).toBe(true);
  expect(fs.existsSync(path.join(deps.home, 'server.json'))).toBe(true);
});

it('retains the recorded daemon for a retry if its health endpoint is temporarily unavailable', async () => {
  const state = putState(deps.home);
  const unavailable = async () => ({ status: 503, ok: false, json: async () => ({}) });
  expect(await runDisable({ ...deps, fetch: unavailable })).toBe(1);
  expect(fs.existsSync(marker)).toBe(true);
  expect(JSON.parse(fs.readFileSync(path.join(deps.home, 'server.json'), 'utf8'))).toEqual(state);
});
