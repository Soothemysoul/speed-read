import type { CliDeps, SpawnSyncResultLike } from './deps.ts';

/**
 * Открытие вкладки — spec §2.1 шаги 3–4.
 *
 *   orca tab create --url <u> --split right --json   → панель справа, фокус в терминале
 *   иначе (не-Orca окружение)                        → системный браузер + печать URL
 *
 * Обе функции возвращают boolean и сами пишут диагностику в deps.stderr: `sr`
 * должен объяснять, ПОЧЕМУ он упал в fallback, а не молча менять способ.
 */

export const ORCA_BIN = 'orca';

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function describeFailure(r: SpawnSyncResultLike): string {
  if (r.error) return errorMessage(r.error);
  const text = r.stderr.trim() || r.stdout.trim();
  if (r.status !== 0) return `код ${r.status}${text ? `: ${text}` : ''}`;
  return text || 'пустой ответ';
}

/** stdout `--json` у orca: `{ id, ok, result, _meta }`. Нужен ровно флаг ok. */
function orcaAccepted(stdout: string): { ok: boolean; reason: string } {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: `orca вернул не JSON: ${stdout.trim().slice(0, 200) || 'пусто'}` };
  }
  const o = body as { ok?: unknown; error?: { message?: unknown } } | null;
  if (o && typeof o === 'object' && o.ok === true) return { ok: true, reason: '' };
  const reason = o && typeof o === 'object' ? o.error?.message : undefined;
  return { ok: false, reason: `orca отказал: ${reason ? String(reason) : stdout.trim().slice(0, 200)}` };
}

/** true, если Орка открыла вкладку. false — вызывать openSystemBrowser. */
export function openOrca(url: string, deps: CliDeps): boolean {
  let r: SpawnSyncResultLike;
  try {
    r = deps.spawnSync(ORCA_BIN, ['tab', 'create', '--url', url, '--split', 'right', '--json']);
  } catch (err) {
    deps.stderr(`sr: ${ORCA_BIN} недоступен: ${errorMessage(err)}`);
    return false;
  }
  if (r.error || r.status !== 0) {
    deps.stderr(`sr: ${ORCA_BIN} не открыл вкладку (${describeFailure(r)})`);
    return false;
  }
  const verdict = orcaAccepted(r.stdout);
  if (!verdict.ok) {
    deps.stderr(`sr: ${verdict.reason}`);
    return false;
  }
  return true;
}

/** Команда системного браузера для ОС и её аргументы. */
export interface BrowserCommand {
  command: string;
  args: string[];
  opts: Record<string, unknown>;
}

/** Команда системного браузера для ОС. */
export function browserCommand(url: string, platform: NodeJS.Platform): BrowserCommand {
  if (platform === 'win32') {
    // & в URL для cmd — разделитель команд: аргумент отдаём уже в кавычках и с
    // windowsVerbatimArguments, чтобы node не переэкранировал их (проверено на
    // Windows: без этого теряется всё после первого &).
    return {
      command: 'cmd',
      args: ['/d', '/s', '/c', 'start', '""', `"${url}"`],
      opts: { windowsVerbatimArguments: true },
    };
  }
  if (platform === 'darwin') return { command: 'open', args: [url], opts: {} };
  return { command: 'xdg-open', args: [url], opts: {} };
}

/** true, если системный браузер открылся. */
export function openSystemBrowser(url: string, deps: CliDeps): boolean {
  const { command, args, opts } = browserCommand(url, deps.platform);
  let r: SpawnSyncResultLike;
  try {
    r = deps.spawnSync(command, args, opts);
  } catch (err) {
    deps.stderr(`sr: ${command} не запустился: ${errorMessage(err)}`);
    return false;
  }
  if (r.error || r.status !== 0) {
    deps.stderr(`sr: ${command} не открыл браузер (${describeFailure(r)})`);
    return false;
  }
  return true;
}
