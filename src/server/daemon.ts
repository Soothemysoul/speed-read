import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import lockfile from 'proper-lockfile';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { makeServer, writeFileAtomic, SERVER_VERSION, LOOPBACK_HOST } from './app.ts';

/**
 * Точка входа демона: `node src/server/daemon.ts`.
 *
 * Контракт для CLI (task 5):
 *  1. слушает 127.0.0.1 на сохранённом порту (при первом старте порт выбирает ОС);
 *  2. кладёт `server.json` = {port, pid, version} в home;
 *  3. пишет в stdout ровно одну строку `{"port":N}` — по ней CLI понимает
 *     «демон готов»;
 *  4. по SIGTERM/SIGINT (и по IPC `{type:'shutdown'}` — на Windows сигналы
 *     не доставляются, TerminateProcess убивает процесс без обработчиков)
 *     убирает state-файл и выходит с кодом 0;
 *  5. self-GC: если server.json перечеркнут чужим pid (проигрыш в гонке
 *     параллельных `sr`), демон сам освобождает порт и выходит (MAJOR-1).
 *
 * home = SPEEDREAD_HOME ?? %LOCALAPPDATA%/speed-read (POSIX:
 * XDG_STATE_HOME ?? ~/.local/state/speed-read).
 */

export interface ServerState {
  port: number;
  pid: number;
  version: string;
}

/** Путь к state-файлу внутри home. */
export function stateFile(home: string): string {
  return path.join(home, 'server.json');
}

export function writeState(home: string, state: ServerState): void {
  fs.mkdirSync(home, { recursive: true });
  // tmp+rename: читатель (readState у параллельного CLI) никогда не увидит
  // полутралый json — иначе он дадёт null и лишнего демона в гонке (review MINOR).
  writeFileAtomic(stateFile(home), JSON.stringify(state));
}

/** null, если файла нет, он битый или поля не похожи на настоящие. */
export function readState(home: string): ServerState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const { port, pid, version } = r;
  const ok =
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port > 0 && port <= 65535 &&
    typeof pid === 'number' &&
    Number.isInteger(pid) &&
    pid > 0 &&
    typeof version === 'string' &&
    version !== '';
  return ok ? { port, pid, version } : null;
}

export function clearState(home: string): void {
  try {
    fs.rmSync(stateFile(home), { force: true });
  } catch {
    // идемпотентно: уже убрано / home недоступен
  }
}

const STARTUP_STALE_MS = 2_000;
// proper-lockfile может округлить начальный mtime вверх до следующей секунды.
export const STARTUP_RECOVERY_MS = STARTUP_STALE_MS + 1_000;
export const startupLockPath = (home: string): string => path.join(home, 'startup.lock');

export function isDisabled(home: string): boolean {
  try {
    fs.lstatSync(path.join(home, 'disabled'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export const DISABLED_MESSAGE = 'Speed Read is disabled. Run sr enable to resume.';

export async function setDisabled(home: string, disabled: boolean): Promise<void> {
  // A daemon already starting must publish its identity before disable tries to stop it.
  const release = await lockStartup(home);
  try {
    const file = path.join(home, 'disabled');
    if (disabled) {
      if (!isDisabled(home)) fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    } else {
      fs.rmSync(file, { force: true });
    }
  } finally {
    await release();
  }
}

function lockStartup(home: string): Promise<() => Promise<void>> {
  return lockfile.lock(home, {
    lockfilePath: startupLockPath(home),
    stale: STARTUP_STALE_MS,
    retries: { retries: 90, minTimeout: 40, maxTimeout: 75 },
  });
}

/** Сверка и удаление сериализованы с публикацией нового server.json. */
export async function clearOwnedState(home: string, owner: ServerState): Promise<void> {
  const release = await lockStartup(home);
  try {
    const current = readState(home);
    if (current?.pid === owner.pid && current.port === owner.port && current.version === owner.version) {
      clearState(home);
    }
  } finally {
    await release();
  }
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SPEEDREAD_HOME) return env.SPEEDREAD_HOME;
  if (env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'speed-read');
  const base = env.XDG_STATE_HOME ?? path.join(env.HOME ?? os.homedir(), '.local', 'state');
  return path.join(base, 'speed-read');
}

/** Корень статики: собранный `dist/web`; для тестов — SPEEDREAD_WEB_ROOT. */
export function resolveWebRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SPEEDREAD_WEB_ROOT) return env.SPEEDREAD_WEB_ROOT;
  return path.join(path.resolve(fileURLToPath(import.meta.url), '..', '..', '..'), 'dist', 'web');
}

/** Мы точка входа? (import.meta.url == argv[1], с учётом регистра/CRLF Windows) */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * Окно self-GC (review MAJOR-1): CLI, выигравший winner-check по инерции,
 * мог завершиться ДО того, как победитель гонки перезапишет server.json.
 * Проигравший демон сам перечитывает state с этим шагом и, если файл уже
 * не его, закрывает порт и выходит — сирота, держащий loopback и пишущий
 * recent.json из своей памяти, не переживает победителя.
 */
export const SELF_GC_CHECK_MS = 1_500;

/**
 * LLM-транспорт НЕ захватывается на старте демона (review M1): ca/insecure
 * живут В ПРОФИЛЕ, и транспорт выводится на каждый запрос из резолвнутого
 * активного профиля — см. app.makeServer → transport.makeLlmTransportFactory.
 * Туда же переехали warning'и «TLS verification DISABLED» (на первое
 * использование транспорта хоста) и деградация битого ca-файла. Захват
 * ключа тоже не стартовый: env читается lazily при каждом job, keyCommand
 * запускается на каждый адапт-джоб (app.runAdaptJob → key.resolveLlmKey),
 * секрет не живёт в памяти демона между запросами.
 */

function startSelfGc(home: string, server: http.Server): void {
  const timer = setInterval(() => {
    const current = readState(home);
    // null — файла нет: уход владельца (stop) уже отработал или home чистят
    // руками; это не признак захвата, выхода не даём (stale-разбор — дело CLI).
    if (current && current.pid !== process.pid) {
      clearInterval(timer);
      server.close(); // с чужого state-файла не снимаем: он принадлежит победителю
      process.exit(0);
    }
  }, SELF_GC_CHECK_MS);
  timer.unref(); // решение о жизни принимает сокет, не таймер
}

async function main(): Promise<void> {
  const home = resolveHome();
  fs.mkdirSync(home, { recursive: true });
  // The startup lock covers discovery, binding and publication of the reader URL.
  const release = await lockStartup(home);
  let port: number;
  let reused = false;
  try {
    // Login services may run this entry point directly. A disabled start is a clean exit.
    if (isDisabled(home)) return;
    const recorded = readState(home);
    if (recorded && await ownsPort(recorded)) {
      if (recorded.version !== SERVER_VERSION) {
        throw new Error('an older daemon is active; use sr stop before starting this version');
      }
      port = recorded.port;
      reused = true;
    } else {
      const portFile = path.join(home, 'reader-port');
      const saved = readReaderPort(portFile);
      const preferred = saved ?? recorded?.port ?? 0;
      try {
        port = await listen(home, preferred);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
        if (saved !== null) throw new Error(`порт читалки ${saved} занят; освободите его и повторите запуск`);
        // A pre-upgrade state can point to an unrelated service. On migration
        // only, establish the first durable address on an available port.
        port = await listen(home, 0);
      }
      if (saved !== port) writeFileAtomic(portFile, String(port));
      writeState(home, { port, pid: process.pid, version: SERVER_VERSION });
    }
  } finally {
    await release();
  }
  process.stdout.write(`${JSON.stringify({ port })}\n`);
  if (reused) process.disconnect?.();
}

async function ownsPort(recorded: ServerState): Promise<boolean> {
  const signal = AbortSignal.timeout(1000);
  try {
    const response = await fetch(`http://${LOOPBACK_HOST}:${recorded.port}/health`, {
      signal,
      redirect: 'manual',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const data = await response.json() as { pid?: number; version?: string } | null;
    return data?.pid === recorded.pid && data.version === recorded.version;
  } catch (error) {
    // A busy writer may miss the health deadline. Never replace it on a timeout.
    signal.throwIfAborted();
    if (error instanceof SyntaxError) return false;
    if (error instanceof TypeError && (error.cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED') return false;
    throw error;
  }
}

// Upgrading the CLI does not necessarily restart a healthy older daemon.
// Save its address while the state still identifies the process we checked.
export async function rememberReaderPort(home: string, owner: ServerState): Promise<void> {
  const file = path.join(home, 'reader-port');
  if (readReaderPort(file) !== null) return;
  const release = await lockStartup(home);
  try {
    const current = readState(home);
    if (current?.pid === owner.pid && current.port === owner.port && readReaderPort(file) === null) {
      writeFileAtomic(file, String(owner.port));
    }
  } finally {
    await release();
  }
}

function readReaderPort(file: string): number | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const port = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`некорректный сохранённый порт читалки в ${file}`);
  }
  return port;
}

async function listen(home: string, preferred: number): Promise<number> {
  const server = makeServer({ home, webRoot: resolveWebRoot() });

  // server.json — общее достояние home: убирает его тот, кто его записал.
  // Без сверки pid уходящий «старый» демон стирал бы state того, кто его
  // перезаписал (review I-2), и CLI терял бы живой демон вместе с recent.json.
  // Чужой файл оставляем в покое: stale-разбор — дело CLI (task 5).
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(preferred, LOOPBACK_HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const owner = { port, pid: process.pid, version: SERVER_VERSION };
  const stop = (): void => {
    server.close();
    void clearOwnedState(home, owner).then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.once('message', (msg: unknown) => {
    if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'shutdown') stop();
  });
  startSelfGc(home, server);
  return port;
}

if (isEntrypoint()) {
  main().catch((err: unknown) => {
    process.stderr.write(`speed-read daemon: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
