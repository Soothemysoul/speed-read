import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHome } from '../server/daemon.ts';
import type { DocFs } from '../server/security.ts';

/**
 * Точка внедрения зависимостей для CLI `sr`.
 *
 * Всё, что имеет побочные эффекты (сеть, процессы, fs, время, вывод), входит
 * сюда — поэтому `ensure.ts`/`open.ts`/`index.ts` тестируются без реальной
 * сети и без спавнов. Дефолты берут настоящие node-API; тесты подменяют поля
 * через `defaultDeps({ ... })`.
 */

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
/** Опции запроса: health — только signal, inbox-API — метод + JSON-тело. */
export interface FetchInit {
  signal?: AbortSignal;
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}
export type FetchLike = (url: string, init?: FetchInit) => Promise<FetchResponseLike>;

export interface SpawnSyncResultLike {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: unknown;
}
export type SpawnSyncLike = (
  command: string,
  args: readonly string[],
  opts?: Record<string, unknown>,
) => SpawnSyncResultLike;

/** Минимальный интерфейс потока, нужный ensure.ts (data + закрытие ручки). */
export interface StreamLike {
  on(event: 'data', cb: (chunk: string) => void): void;
  destroy?(): void;
}

/** Минимальный интерфейс spawned-процесса (stdout/stderr/exit + unref). */
export interface ChildLike {
  pid?: number;
  stdout: StreamLike | null;
  stderr: StreamLike | null;
  once(event: 'exit' | 'error', cb: (arg?: unknown) => void): void;
  unref?(): void;
  kill?(signal?: NodeJS.Signals | number): boolean;
}
export type SpawnLike = (
  command: string,
  args: readonly string[],
  opts?: Record<string, unknown>,
) => ChildLike;

/** `process.kill(pid, signal)`: бросает, если процесса нет. */
export type KillLike = (pid: number, signal?: NodeJS.Signals | 0) => void;

export interface CliDeps {
  /** Каталог состояния (`server.json`/`recent.json`) — там же, где у демона. */
  home: string;
  /** Относительные пути аргумента CLI резолвятся отсюда. */
  cwd: string;
  /** Окружение спавна демона (в e2e-тестах сюда кладут SPEEDREAD_HOME). */
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Чем спавнить демон (по умолчанию — текущий node). */
  nodePath: string;
  /** Версия того же node: `.ts`-демон требует ≥ 22.18 (см. nodeSupportsTsStrip). */
  nodeVersion: string;
  /** Точка входа демона: собранный `dist/server/daemon.js` либо исходник. */
  daemonEntry: string;
  /**
   * Бюджет ожидания демона, spec §2.1 даёт 3 с. Увеличивается только в e2e:
   * на загруженной машине холодный старт node может занять больше.
   */
  ensureBudgetMs?: number;
  /** FS для validateDocPath. */
  docFs: DocFs;
  /**
   * Создать `home` и вернуть его как cwd спавна демона; null, если каталога
   * не получить (тогда cwd не передаём). См. ensure.ts: демон переживает
   * терминал, и его cwd не должен быть каталогом вызвавшего.
   */
  ensureHome: () => string | null;
  fetch: FetchLike;
  spawn: SpawnLike;
  spawnSync: SpawnSyncLike;
  kill: KillLike;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/** Пакет: `.../dist/cli/index.js` или `.../src/cli/index.ts` → корень проекта. */
function projectRoot(moduleDir: string): string {
  return path.resolve(moduleDir, '..', '..');
}

/**
 * Node снимает TS-типы БЕЗ флага с 22.18 (в 22.6–22.17 --experimental-strip-types
 * обязателен, и dev-запуск `src/server/daemon.ts` падал с сырым «Unknown file
 * extension ".ts"» — M-B final review). Ветка 23.x — с 23.6, 24+ — всегда.
 */
export const MIN_TS_NODE = { major: 22, minor: 18 };
const MIN_TS_NODE_23 = 6;

/** '22.6.0' | 'v22.18.2' | '24.0.0' → умеет ли запускать .ts без сборки. */
export function nodeSupportsTsStrip(version: string): boolean {
  const m = /^v?(\d+)\.(\d+)\./.exec(version.trim());
  if (!m) return false; // непонятная версия — консервативно считаем, что НЕ умеет
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major > MIN_TS_NODE.major) return major !== 23 || minor >= MIN_TS_NODE_23;
  return major === MIN_TS_NODE.major && minor >= MIN_TS_NODE.minor;
}

/** true, если демон запускался бы исходником `.ts` там, где это невозможно. */
export function daemonEntryNeedsBuild(entry: string, version: string): boolean {
  return path.extname(entry) === '.ts' && !nodeSupportsTsStrip(version);
}

/**
 * Что спавнить как демон:
 *  1. SPEEDREAD_DAEMON (тесты/эксперименты),
 *  2. если сам CLI поехал из `src/` — соседний `src/server/daemon.ts`
 *     (иначе из репозитория можно было бы гонять устаревший `dist/`, и
 *     «работает в src» и «работает в dist» разошлись бы молча),
 *  3. собранный `dist/server/daemon.js` — путь из spec §2.1,
 *  4. исходник `src/server/daemon.ts` — dev-режим без сборки (нужен node ≥22.18,
 *     иначе `ensureServer` откажет внятным сообщением про npm run build).
 */
export function resolveDaemonEntry(opts: {
  moduleDir: string;
  env: NodeJS.ProcessEnv;
  existsSync: (p: string) => boolean;
}): string {
  const { moduleDir, env, existsSync } = opts;
  if (env.SPEEDREAD_DAEMON) return env.SPEEDREAD_DAEMON;
  const root = projectRoot(moduleDir);
  const source = path.join(root, 'src', 'server', 'daemon.ts');
  if (runningFromSource(moduleDir, root)) return source;
  const built = path.join(root, 'dist', 'server', 'daemon.js');
  return existsSync(built) ? built : source;
}

/** moduleDir лежит в `<root>/src/...`? (CLI поехал из исходников) */
function runningFromSource(moduleDir: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(moduleDir));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return rel.split(path.sep)[0] === 'src';
}

function wrapStream(stream: NodeJS.ReadableStream | null): StreamLike | null {
  if (!stream) return null;
  const src = stream as NodeJS.ReadableStream & {
    setEncoding?(enc: string): unknown;
    destroy?(): unknown;
  };
  try {
    src.setEncoding?.('utf8');
  } catch {
    /* поток уже читается — строки пришли бы буферами, String() их починит */
  }
  return {
    on: (event, cb) => {
      src.on(event, (chunk: unknown) => cb(typeof chunk === 'string' ? chunk : String(chunk)));
    },
    destroy: () => {
      try {
        src.destroy?.();
      } catch {
        /* уже закрыт */
      }
    },
  };
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  opts: Record<string, unknown> = {},
): ChildLike {
  const child = nodeSpawn(command, [...args], { windowsHide: true, ...opts });
  return {
    pid: child.pid,
    stdout: wrapStream(child.stdout),
    stderr: wrapStream(child.stderr),
    once: (event, cb) => {
      if (event === 'exit') child.once('exit', (code) => cb(code ?? null));
      else child.once('error', (err) => cb(err));
    },
    unref: () => child.unref(),
    kill: (signal) => child.kill(signal),
  };
}

function defaultSpawnSync(
  command: string,
  args: readonly string[],
  opts: Record<string, unknown> = {},
): SpawnSyncResultLike {
  const r = nodeSpawnSync(command, [...args], { encoding: 'utf8', windowsHide: true, ...opts });
  return {
    status: r.status,
    stdout: typeof r.stdout === 'string' ? r.stdout : String(r.stdout ?? ''),
    stderr: typeof r.stderr === 'string' ? r.stderr : String(r.stderr ?? ''),
    error: r.error,
  };
}

/** Боевые дефолты + перекрытия тестов. */
export function defaultDeps(over: Partial<CliDeps> = {}): CliDeps {
  const env = over.env ?? process.env;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const home = over.home ?? resolveHome(env);
  return {
    home,
    cwd: process.cwd(),
    env,
    platform: process.platform,
    nodePath: process.execPath,
    nodeVersion: process.versions.node,
    daemonEntry: resolveDaemonEntry({ moduleDir, env, existsSync: fs.existsSync }),
    docFs: fs,
    ensureHome: () => {
      try {
        fs.mkdirSync(home, { recursive: true });
        return home;
      } catch {
        return null; // не readable/writable: спавним без cwd, пусть неудача будет честнее
      }
    },
    fetch: (url, init) => globalThis.fetch(url, init) as unknown as Promise<FetchResponseLike>,
    spawn: defaultSpawn,
    spawnSync: defaultSpawnSync,
    kill: (pid, signal) => {
      process.kill(pid, signal ?? 0);
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    stdout: (line) => process.stdout.write(line.endsWith('\n') ? line : `${line}\n`),
    stderr: (line) => process.stderr.write(line.endsWith('\n') ? line : `${line}\n`),
    ...over,
  };
}
