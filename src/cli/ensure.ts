import fs from 'node:fs';
import { rememberReaderPort, readState, clearOwnedState, startupLockPath, STARTUP_RECOVERY_MS, DISABLED_MESSAGE, isDisabled, type ServerState } from '../server/daemon.ts';
import { SERVER_VERSION, LOOPBACK_HOST, type RecentEntry } from '../server/app.ts';
import {
  daemonEntryNeedsBuild,
  type CliDeps,
  type FetchResponseLike,
  type StreamLike,
} from './deps.ts';

/**
 * Жизненный цикл демона с точки зрения CLI — spec §2.1 шаги 1–2.
 *
 *   sr → readState(home) → GET /health → (жив?) использовать
 *                        → иначе spawn `node <daemon>` detached → ждать
 *                          строку `{"port":N}` в stdout → GET /health.
 *
 * Всё внешнее (сеть, процессы, время, вывод) приходит в `deps` — см. deps.ts,
 * поэтому модуль тестируется без реальной сети и без спавнов.
 */

/** Шаг поллинга и общий бюджет ожидания: spec §2.1 «ожидание health ≤ 3 с». */
export const HEALTH_POLL_MS = 400;
export const ENSURE_BUDGET_MS = 3_000;
/** Сколько ждём graceful-выхода демона по SIGTERM, прежде чем бить SIGKILL. */
export const STOP_BUDGET_MS = 3_000;
export const STOP_POLL_MS = 100;
/** Сколько дополнительно ждём исчезновения pid после taskkill /F (Windows). */
export const STOP_GRACE_MS = 1_000;
/** Таймаут одного HTTP-запроса: зависший fetch не должен вешать `sr`. */
export const REQUEST_TIMEOUT_MS = 1_000;

export class EnsureError extends Error {
  override name = 'EnsureError';
}

export interface EnsureResult {
  /** `http://127.0.0.1:<port>` — без завершающего слеша. */
  baseUrl: string;
  port: number;
  /**
   * true, если демон был спавнен этим вызовом И остался обслуживать; при
   * проигрыше гонки (взяли демон конкурента) — false, несмотря на свой спавн.
   */
  spawned: boolean;
}

export type StopResult =
  | { status: 'stopped'; message: string }
  | { status: 'not-running'; message: string }
  | { status: 'failed'; message: string };

export function baseUrlFor(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}`;
}

// ── health ──────────────────────────────────────────────────────────────────

interface HealthInfo {
  pid: number;
  version: string;
}

function requestSignal(): AbortSignal | undefined {
  try {
    return typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      : undefined;
  } catch {
    return undefined;
  }
}

/** null — демона там нет: сеть, не-200, битый JSON, чужой ответ. */
async function health(deps: CliDeps, port: number, strict = false): Promise<HealthInfo | null> {
  const signal = requestSignal();
  let body: unknown;
  try {
    const res = await deps.fetch(`${baseUrlFor(port)}/health`, { signal });
    if (strict && res.status >= 500) {
      throw new EnsureError(`/health returned HTTP ${res.status} on port ${port}; retry when the daemon responds`);
    }
    if (!res.ok) return null;
    body = await res.json();
  } catch (error) {
    if (error instanceof EnsureError) throw error;
    if (strict && (signal?.aborted || (error instanceof Error && error.name === 'TimeoutError'))) {
      throw new EnsureError(`демон не ответил на /health за ${REQUEST_TIMEOUT_MS} мс (порт ${port})`);
    }
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const r = body as Record<string, unknown>;
  if (typeof r.pid !== 'number' || typeof r.version !== 'string') return null;
  return { pid: r.pid, version: r.version };
}

/**
 * Наш ли это демон: порт должен отвечать НАС, а не процесс, который занял порт
 * после нашей смерти (spec §2.1 «подтверждение по pid»), и той же версии.
 */
async function isOurDaemon(deps: CliDeps, state: ServerState): Promise<boolean> {
  const h = await health(deps, state.port);
  return h !== null && h.pid === state.pid && h.version === SERVER_VERSION;
}

/**
 * Best-effort снятие записанного в state демона с порта (review MAJOR-2):
 * после апгрейда старый живой процесс продолжал бы слушать свой порт и
 * писать recent.json из своей памяти поверх нового демона. Вызывающий обязан
 * сначала подтвердить через /health, что на порту именно pid из state (I-2:
 * переродившийся pid постороннему процессу не отправляем ничего).
 * Ошибки игнорим: процесс мог умереть между проверкой и сигналом.
 */
function killRecordedDaemon(deps: CliDeps, state: ServerState): void {
  try {
    if (deps.platform === 'win32') {
      // сигналы не доставляются, /F — единственный способ. state-файл не трогаем:
      // его перезапишет новый демон, а победитель-чек ensure и так перечитывает.
      deps.spawnSync('taskkill', ['/PID', String(state.pid), '/F']);
    } else {
      deps.kill(state.pid, 'SIGTERM');
    }
  } catch {
    /* уже мёртв / нет прав — спавн нового демона всё равно продолжим */
  }
}

async function waitHealthy(deps: CliDeps, port: number, deadlineMs: number): Promise<HealthInfo | null> {
  for (;;) {
    const h = await health(deps, port);
    if (h !== null && h.version === SERVER_VERSION) return h;
    if (deps.now() + HEALTH_POLL_MS > deadlineMs) return null;
    await deps.sleep(HEALTH_POLL_MS);
  }
}

// ── stdout демона ───────────────────────────────────────────────────────────

function parsePortLine(line: string): number | null {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  const port = (obj as { port?: unknown } | null)?.port;
  return typeof port === 'number' && Number.isInteger(port) && port > 0 ? port : null;
}

interface StreamWatch {
  /** Следующий порт в потоке или null. Неполная строка НЕ сжигается. */
  takePort(): number | null;
  text(): string;
}

/** Накопитель потока: порт из полностью собранных строк + хвост stderr для diagnostics. */
function watchStream(stream: StreamLike | null): StreamWatch {
  let buf = '';
  let text = '';
  const ports: number[] = [];
  stream?.on('data', (chunk) => {
    text = (text + chunk).slice(-600);
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const port = parsePortLine(line);
      if (port !== null) ports.push(port);
    }
  });
  return {
    takePort() {
      const queued = ports.shift();
      if (queued !== undefined) return queued;
      const whole = parsePortLine(buf); // хвост без \n: принимаем, только если он парсится
      if (whole !== null) buf = '';
      return whole;
    },
    text: () => text.trim(),
  };
}

/** Закрыть свои ручки child-процесса: иначе `sr` висит, пока живёт демон. */
function closeHandles(child: ReturnType<CliDeps['spawn']>): void {
  child.stdout?.destroy?.();
  child.stderr?.destroy?.();
  child.unref?.();
}

async function waitForPortLine(
  deps: CliDeps,
  out: StreamWatch,
  stopped: () => boolean,
  deadlineMs: number,
): Promise<number | null> {
  for (;;) {
    const port = out.takePort();
    if (port !== null) return port;
    if (stopped()) return out.takePort(); // на exit буфер уже дописан
    if (deps.now() >= deadlineMs) return null;
    await deps.sleep(Math.min(HEALTH_POLL_MS, deadlineMs - deps.now()));
  }
}

// ── ensure ──────────────────────────────────────────────────────────────────

function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Вернуть адрес живого демона, при необходимости подняв его.
 * @throws EnsureError, если демона нельзя ни переиспользовать, ни запустить.
 */
export async function ensureServer(deps: CliDeps): Promise<EnsureResult> {
  assertEnabled(deps.home);
  const result = await ensureActiveServer(deps);
  assertEnabled(deps.home);
  return result;
}

function assertEnabled(home: string): void {
  if (isDisabled(home)) throw new EnsureError(DISABLED_MESSAGE);
}

async function ensureActiveServer(deps: CliDeps): Promise<EnsureResult> {
  const recorded = readState(deps.home);
  if (recorded) {
    const live = await health(deps, recorded.port, true);
    if (live && live.pid === recorded.pid) {
      await rememberReaderPort(deps.home, recorded);
      assertEnabled(deps.home);
      if (live.version === SERVER_VERSION) {
        return { baseUrl: baseUrlFor(recorded.port), port: recorded.port, spawned: false };
      }
      // На порту ОН — демон из server.json, но старой версии (апгрейд). Просто
      // спустить нового нельзя: старый переживёт нас и продолжит писать
      // recent.json из своей памяти (review MAJOR-2). identity подтверждена
      // /health, как в stop, — убиваем только его.
      killRecordedDaemon(deps, recorded);
      if (!await waitExit(deps, recorded.pid, STOP_BUDGET_MS)) {
        throw new EnsureError(`прежний демон pid ${recorded.pid} не завершился`);
      }
    }
  }

  // Dev-fallback на `.ts`-исходник работает только там, где node умеет снимать
  // типы БЕЗ флага (≥ 22.18, M-B); на node 20 и на 22.6–22.17 без сборки
  // пользователь получает одну строку вместо «Unknown file extension ".ts"»
  // из недр демона (review M-6).
  if (daemonEntryNeedsBuild(deps.daemonEntry, deps.nodeVersion)) {
    throw new EnsureError('сборка не найдена, запусти npm run build (или Node >=22.18)');
  }

  const budgetMs = deps.ensureBudgetMs ??
    (ENSURE_BUDGET_MS + (fs.existsSync(startupLockPath(deps.home)) ? STARTUP_RECOVERY_MS : 0));
  const deadlineMs = deps.now() + budgetMs;
  assertEnabled(deps.home);
  const cwd = deps.ensureHome();
  let child: ReturnType<CliDeps['spawn']>;
  try {
    child = deps.spawn(deps.nodePath, [deps.daemonEntry], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: deps.env,
      // Демон живёт дольше терминала: cwd вызвавшего каталога на Windows сделал бы
      // его неудаляемым до `sr stop` (review I-3 — worktree Орка).
      ...(cwd ? { cwd } : {}),
    });
  } catch (e) {
    // node может бросить синхронно (EPERM/EACCES на spawn) — пользователю
    // нужен текст, а не стектрейс из недр child_process.
    throw new EnsureError(`не удалось запустить демон speed-read (${deps.daemonEntry}): ${reason(e)}`);
  }
  const out = watchStream(child.stdout);
  const err = watchStream(child.stderr);
  let stopped = false;
  child.once('exit', () => {
    stopped = true;
  });
  child.once('error', () => {
    stopped = true;
  });

  try {
    const port = await waitForPortLine(deps, out, () => stopped, deadlineMs);
    const tail = stderrTail(err.text());
    if (port !== null) {
      const live = await waitHealthy(deps, port, deadlineMs);
      if (live) {
        // Гонка в ту же сторону, что и ниже: state-файл — единственный указатель
        // на демон, и `sr stop` видит только его. Если за время нашего старта
        // server.json перечеркнул чужой `sr`, наш ребёнок остался бы
        // недостижимым держателем loopback-порта с половиной recent.json
        // (review I-1) — уступаем и убираем за собой.
        const winner = readState(deps.home);
        if (winner && winner.port !== port && (await isOurDaemon(deps, winner))) {
          child.kill?.('SIGTERM');
          return { baseUrl: baseUrlFor(winner.port), port: winner.port, spawned: false };
        }
        return { baseUrl: baseUrlFor(port), port, spawned: live.pid === child.pid };
      }
      throw new EnsureError(
        `демон speed-read поднялся на порту ${port}, но не ответил на /health за ${budgetMs} мс` +
          (tail ? `; stderr: ${tail}` : ''),
      );
    }

    // Гонка: параллельный `sr` мог успеть поднять СВОЙ демон и перечеркнуть
    // server.json раньше нас. Решает повторная проверка состояния и health.
    // spawned: false (polish task 13) — обслуживает НЕ наш ребёнок: спавн
    // этого вызова проиграл, флаг честнее сохранить для «демон поднят нами».
    const other = readState(deps.home);
    if (other && (await isOurDaemon(deps, other))) {
      return { baseUrl: baseUrlFor(other.port), port: other.port, spawned: false };
    }

    const why = tail || `демон не сообщил порт за ${budgetMs} мс`;
    throw new EnsureError(`не удалось запустить демон speed-read (${deps.daemonEntry}): ${why}`);
  } finally {
    closeHandles(child);
  }
}

/** Последние строки stderr демона — без них «не поднялось» не диагностируется (spec §6). */
function stderrTail(text: string): string {
  const trimmed = text.trim();
  return trimmed ? trimmed.split('\n').slice(-3).join(' | ') : '';
}

// ── stop ────────────────────────────────────────────────────────────────────

function isAlive(deps: CliDeps, pid: number): boolean {
  try {
    deps.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
  if (deps.platform === 'linux') {
    // kill(pid, 0) succeeds for a zombie until its parent reaps it.
    try {
      return !/^State:[ \t]+Z\b/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    } catch {
      // procfs can be absent or restricted. Keep polling kill(pid, 0).
    }
  }
  return true;
}

async function waitExit(deps: CliDeps, pid: number, budgetMs: number): Promise<boolean> {
  const deadlineMs = deps.now() + budgetMs;
  for (;;) {
    if (!isAlive(deps, pid)) return true;
    if (deps.now() >= deadlineMs) return false;
    await deps.sleep(Math.min(STOP_POLL_MS, deadlineMs - deps.now()));
  }
}

function stopped_({ port, pid }: ServerState): StopResult {
  return { status: 'stopped', message: `демон остановлен (pid ${pid}, порт ${port})` };
}

/**
 * Убить демона из server.json.
 *
 * Сначала идентичность (review I-2): порт должен ОТВЕТИТЬ нам, а не просто
 * «pid существует» — после жёсткой смерти/перезагрузки ОС pid из server.json
 * может достаться постороннему процессу, и `sr stop` иначе выстрелил бы в него.
 *
 * Windows: сигналы не доставляются, поэтому `taskkill /F` (жёсткая смерть,
 * guard демона не отработает) и server.json удаляем сами.
 * POSIX: SIGTERM (демон сам уберёт state), SIGKILL как крайняя мера.
 * При `failed` состояние сохраняем в обеих ОС: живой демон обязан остаться
 * отслеживаемым.
 */
export async function stopServer(deps: CliDeps): Promise<StopResult> {
  const state = readState(deps.home);
  if (!state) return { status: 'not-running', message: 'демон не запущен' };

  let ours: HealthInfo | null;
  try {
    ours = await health(deps, state.port, true);
  } catch (error) {
    return { status: 'failed', message: reason(error) };
  }
  if (!ours || ours.pid !== state.pid) {
    await clearOwnedState(deps.home, state);
    return {
      status: 'not-running',
      message: `демон не запущен — убрал старое состояние (pid ${state.pid}, порт ${state.port})`,
    };
  }

  await rememberReaderPort(deps.home, state);
  if (deps.platform === 'win32') {
    const r = deps.spawnSync('taskkill', ['/PID', String(state.pid), '/F']);
    // taskkill возвращает управление до того, как процесс вычищен из таблицы —
    // поэтому pid допрашиваем с паузами, а не один раз.
    if (await waitExit(deps, state.pid, STOP_GRACE_MS)) {
      await clearOwnedState(deps.home, state);
      return stopped_(state);
    }
    const why = r.error
      ? `taskkill недоступен: ${r.error instanceof Error ? r.error.message : String(r.error)}`
      : `taskkill завершился кодом ${r.status}: ${r.stderr.trim() || 'без сообщения'}`;
    return { status: 'failed', message: `${why} (pid ${state.pid} жив, состояние не тронуто)` };
  }

  try {
    deps.kill(state.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') {
      return { status: 'failed', message: `не удалось остановить демон pid ${state.pid}: ${reason(error)}` };
    }
    await clearOwnedState(deps.home, state);
    return { status: 'not-running', message: `демон не запущен (pid ${state.pid} уже умер)` };
  }
  if (await waitExit(deps, state.pid, STOP_BUDGET_MS)) {
    await clearOwnedState(deps.home, state);
    return stopped_(state);
  }

  try {
    deps.kill(state.pid, 'SIGKILL');
  } catch {
    /* умер между проверками */
  }
  if (await waitExit(deps, state.pid, STOP_BUDGET_MS)) {
    await clearOwnedState(deps.home, state);
    return {
      status: 'stopped',
      message: `демон не вышел по SIGTERM, убит SIGKILL (pid ${state.pid})`,
    };
  }
  return {
    status: 'failed',
    message: `демон pid ${state.pid} не реагирует на SIGKILL (состояние не тронуто)`,
  };
}

// ── /api/recent ─────────────────────────────────────────────────────────────

export async function fetchRecent(deps: CliDeps, baseUrl: string): Promise<RecentEntry[]> {
  let res: FetchResponseLike;
  try {
    res = await deps.fetch(`${baseUrl}/api/recent`, { signal: requestSignal() });
  } catch (err) {
    throw new EnsureError(
      `не удалось получить список недавних: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) throw new EnsureError(`/api/recent ответил ${res.status}`);
  const body: unknown = await res.json().catch(() => []);
  if (!Array.isArray(body)) return [];
  return body.filter(
    (e): e is RecentEntry =>
      typeof e === 'object' &&
      e !== null &&
      typeof (e as RecentEntry).path === 'string' &&
      typeof (e as RecentEntry).lastOpened === 'number',
  );
}
