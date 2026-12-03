import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeState, type ServerState } from '../server/daemon.ts';
import { SERVER_VERSION } from '../server/app.ts';
import { defaultDeps, type ChildLike, type CliDeps, type FetchResponseLike, type SpawnSyncResultLike } from './deps.ts';

/** Домашний каталог состояния в mkdtemp — реальный fs, чтобы state-файлы были по-настоящему. */
export function makeHome(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sr-${name}-`));
}

export function putState(home: string, state: Partial<ServerState> = {}): ServerState {
  const full: ServerState = { port: 4321, pid: 999, version: SERVER_VERSION, ...state };
  writeState(home, full);
  return full;
}

/**
 * Часы тестов: sleep не ждёт, а двигает now — бюджеты опросов становятся
 * детерминированными. `slept` — какие паузы вообще запрашивали код.
 */
export function makeClock(startMs = 1_767_000_000_000): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  advance: (ms: number) => void;
  slept: number[];
  elapsed: () => number;
} {
  let t = startMs;
  const slept: number[] = [];
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleep: async (ms: number) => {
      t += ms;
      slept.push(ms);
    },
    slept,
    elapsed: () => t - startMs,
  };
}

export function healthBody(pid = 999, version = SERVER_VERSION): FetchResponseLike {
  return { ok: true, status: 200, json: async () => ({ ok: true, pid, version }) };
}

/** Ответ, который «не health»: соединение есть, ответа нет. */
export const DEAD: FetchResponseLike = { ok: false, status: 500, json: async () => ({}) };
export function throwFetch(reason = 'ECONNREFUSED'): never {
  throw new Error(reason);
}

export interface FakeChild extends ChildLike {
  emitted: string[];
  errEmitted: string[];
  destroyed: boolean;
  errDestroyed: boolean;
  unrefbed: boolean;
  /** Чем его убивали (F1: проигравший гонки обязан прикончить своего ребёнка). */
  killed: Array<NodeJS.Signals | number | undefined>;
  feed(chunk: string): void;
  feedErr(chunk: string): void;
  exit(code?: number | null): void;
}

/**
 * process-заглушка: stdout-строки и 'exit' доставляются микросекундой позже,
 * чтобы ensureServer успел навесить слушателей (как с настоящим spawn).
 */
export function makeChild(
  opts: { portLine?: string; chunks?: string[]; errChunks?: string[]; autoExit?: boolean } = {},
): FakeChild {
  const listeners: Array<(chunk: string) => void> = [];
  const errListeners: Array<(chunk: string) => void> = [];
  const exitHandlers: Array<(arg?: unknown) => void> = [];
  const child: FakeChild = {
    pid: 4242,
    stdout: null,
    stderr: null,
    emitted: [],
    errEmitted: [],
    destroyed: false,
    errDestroyed: false,
    unrefbed: false,
    killed: [],
    feed(chunk: string) {
      child.emitted.push(chunk);
      for (const l of listeners) l(chunk);
    },
    feedErr(chunk: string) {
      child.errEmitted.push(chunk);
      for (const l of errListeners) l(chunk);
    },
    exit(code = 1) {
      for (const h of exitHandlers) h(code);
    },
    once(event, cb) {
      if (event === 'exit' || event === 'error') exitHandlers.push(cb);
    },
    unref() {
      child.unrefbed = true;
    },
    kill: (signal) => {
      child.killed.push(signal);
      return true;
    },
  };
  child.stdout = {
    on: (_e, cb) => listeners.push(cb),
    destroy: () => {
      child.destroyed = true;
    },
  };
  child.stderr = {
    on: (_e, cb) => errListeners.push(cb),
    destroy: () => {
      child.errDestroyed = true;
    },
  };
  const feed = () => {
    for (const c of opts.errChunks ?? []) child.feedErr(c);
    for (const c of opts.chunks ?? (opts.portLine ? [opts.portLine] : [])) child.feed(c);
    if (opts.autoExit) child.exit();
  };
  queueMicrotask(feed);
  return child;
}

export interface SpawnRecorder {
  calls: Array<{ command: string; args: readonly string[]; opts: Record<string, unknown> }>;
  children: FakeChild[];
}

export function makeSpawn(build: (i: number) => FakeChild): { spawn: CliDeps['spawn']; rec: SpawnRecorder } {
  const rec: SpawnRecorder = { calls: [], children: [] };
  let i = 0;
  const spawn: CliDeps['spawn'] = (command, args, opts = {}) => {
    const child = build(i);
    rec.calls.push({ command, args, opts });
    rec.children.push(child);
    i += 1;
    return child;
  };
  return { spawn, rec };
}

export type FetchPlan = (url: string, attempt: number) => FetchResponseLike;

export function makeFetch(plan: FetchPlan): { fetch: CliDeps['fetch']; urls: string[] } {
  const urls: string[] = [];
  const fetch: CliDeps['fetch'] = async (url) => {
    urls.push(url);
    return plan(url, urls.length);
  };
  return { fetch, urls };
}

export function makeSpawnSync(results: SpawnSyncResultLike[]): {
  spawnSync: CliDeps['spawnSync'];
  calls: Array<{ command: string; args: readonly string[]; opts: Record<string, unknown> }>;
} {
  const calls: Array<{ command: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
  let i = 0;
  const spawnSync: CliDeps['spawnSync'] = (command, args, opts = {}) => {
    calls.push({ command, args, opts });
    const r = results[Math.min(i, results.length - 1)];
    i += 1;
    return r;
  };
  return { spawnSync, calls };
}

export function okSync(stdout = '{"ok":true}'): SpawnSyncResultLike {
  return { status: 0, stdout, stderr: '' };
}
export function failSync(stderr = 'orca: not found', status = 1): SpawnSyncResultLike {
  return { status, stdout: '', stderr };
}

/** deps для unit-тестов: реальный fs в mkdtemp, остальное — подмены. */
export function testDeps(over: Partial<CliDeps> = {}): CliDeps & { lines: string[]; errLines: string[] } {
  const clock = makeClock();
  const lines: string[] = [];
  const errLines: string[] = [];
  const deps = defaultDeps({
    home: makeHome('unit'),
    cwd: 'C:\\work',
    platform: 'win32',
    nodePath: 'C:\\node.exe',
    daemonEntry: 'C:\\repo\\dist\\server\\daemon.js',
    env: { SPEEDREAD_HOME: 'C:\\repo\\tmp-home' },
    fetch: () => Promise.reject(new Error('fetch не настроен в тесте')),
    spawn: () => {
      throw new Error('spawn не настроен в тесте');
    },
    spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
    kill: () => {},
    now: clock.now,
    sleep: clock.sleep,
    stdout: (l) => lines.push(l),
    stderr: (l) => errLines.push(l),
    ...over,
  });
  return Object.assign(deps, { lines, errLines, clock });
}
