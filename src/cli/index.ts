#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Argument, Command, Option, InvalidArgumentError, type CommanderError } from 'commander';
import {
  validateDocPath,
  DOC_EXT_WHITELIST,
  MAX_DOC_BYTES,
  type DocPathError,
} from '../server/security.ts';
import { readRecent, type RecentEntry } from '../server/app.ts';
import { defaultDeps, type CliDeps } from './deps.ts';
import { ensureServer, stopServer, type EnsureResult } from './ensure.ts';
import { openOrca, openSystemBrowser } from './open.ts';
import { LIBRARY_KINDS, runInboxList, runInboxPush, runInboxRm, runLibrary, type PushOptions } from './inbox.ts';
import { SETUP_AGENTS, runSetup, type SetupAgent } from './setup.ts';
import { PUBLICATION_MODES, runDisable, runEnable, runMode, runStatus, type PublicationMode } from './activation.ts';
import { runUninstall } from './uninstall.ts';
import {
  ADAPT_VALUE,
  FLOW_VALUE,
  PARAM_ADAPT,
  PARAM_FILE,
  PARAM_FLOW,
  PARAM_WPM,
  READ_HASH_PATH,
} from '../shared/routes.ts';

/**
 * `sr` — точка входа CLI (spec §2.1).
 *
 *   sr <file.md> [--wpm <n>] [--no-pause-headings] [--adapt] [--url-only]
 *   sr --last [--adapt] [--wpm <n>] [--url-only]
 *   sr stop
 *   sr --list
 *   sr mode [auto|on-demand]
 *   sr inbox push <file> [--title T] [--kind answer|spec|doc] [--project P] [--source-id ID] [--requested] [--adapted] [--no-open]
 *   sr inbox list [--json]
 *   sr inbox rm <idPrefix>
 *   sr library
 *
 * main(argv, deps) ничего не знает про реальные процессы: всё внешнее
 * (fs/сеть/процессы/вывод/время) приходит в deps, поэтому CLI тестируется без
 * реальной сети и без открытия вкладок. Боевой запуск — в самом низу файла,
 * только когда этот модуль вызвали как скрипт.
 */

/** Диапазон WPM из spec §4 (клавиши ↑/↓), он же валидатор --wpm. */
export const MIN_WPM = 50;
export const MAX_WPM = 1200;

const DOC_ERROR_TEXT: Record<DocPathError, string> = {
  not_abs: 'нужен абсолютный путь',
  ext: `не markdown: можно ${DOC_EXT_WHITELIST.join(', ')}`,
  size: `файл больше ${Math.round(MAX_DOC_BYTES / 1_048_576)} МБ`,
  missing: 'файл не найден',
  symlink: 'symlink ведёт в файл не того типа',
};

export interface ReadOptions {
  wpm?: number;
  /** true = читать без остановок на границах секций (--no-pause-headings). */
  flow?: boolean;
  /** true = читать ИИ-адаптированный вариант (plan 4, --adapt → adapt=1). */
  adapt?: boolean;
  urlOnly?: boolean;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Ссылка на чтение: hash-роут SPA + разовые переопределения настроек.
 * spec §2.1: file — абсолютный путь, проценты сохраняют `\` и пробелы Windows;
 * path из ответа сервера (realpath) подставит уже клиент, см. task-5 handoff.
 * Имена параметров — из src/shared/routes.ts: CLI и SPA разбирают одно и то же
 * (замок — routes.test.ts).
 */
export function readUrl(baseUrl: string, file: string, o: ReadOptions = {}): string {
  const query = [`${PARAM_FILE}=${encodeURIComponent(file)}`];
  if (o.wpm !== undefined) query.push(`${PARAM_WPM}=${o.wpm}`);
  if (o.flow) query.push(`${PARAM_FLOW}=${FLOW_VALUE}`);
  if (o.adapt) query.push(`${PARAM_ADAPT}=${ADAPT_VALUE}`);
  return `${baseUrl}/#${READ_HASH_PATH}?${query.join('&')}`;
}

// ── вывод --list ────────────────────────────────────────────────────────────

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function dateTime(ms: number): string {
  const d = new Date(ms);
  const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${day} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** epoch ms → «только что» / «5 мин назад» / «3 ч назад» / «2 дн назад» / дата. */
export function humanAgo(ms: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - ms) / 1000));
  if (secs < 60) return 'только что';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} мин назад`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ч назад`;
  const days = Math.floor(hours / 24);
  if (days < 8) return `${days} дн назад`;
  return dateTime(ms); // дальше «N дн назад» только туманит: показываем дату
}

export function formatRecent(rows: RecentEntry[], now: number): string[] {
  if (rows.length === 0) return ['пока ничего не читано'];
  return rows.map((r) => `${humanAgo(r.lastOpened, now).padEnd(12)}  ${r.path}`);
}

// ── команды ─────────────────────────────────────────────────────────────────

/** spec §2.1: 1 валидация → 2 живой сервер → 3 orca-сплит → 4 fallback. */
export async function runOpen(file: string, o: ReadOptions, deps: CliDeps): Promise<number> {
  const abs = path.resolve(deps.cwd, file);

  // Тот же validateDocPath, что у сервера: одна правда о 2 МБ/расширениях,
  // и плохой путь отбивается ДО сети — вкладка не открывается зря.
  const check = validateDocPath(abs, deps.home, deps.docFs);
  if (!check.ok) {
    deps.stderr(`sr: ${DOC_ERROR_TEXT[check.code]}: ${abs}`);
    return 1;
  }

  let server: EnsureResult;
  try {
    server = await ensureServer(deps);
  } catch (e) {
    deps.stderr(`sr: ${errText(e)}`);
    return 1;
  }

  const url = readUrl(server.baseUrl, abs, o);
  if (o.urlOnly) {
    deps.stdout(url);
    return 0;
  }
  if (openOrca(url, deps)) return 0; // фокус остаётся в терминале, шум не нужен
  // Сознательно НЕ exit 1, если и системный браузер отказался: URL уже напечатан,
  // пользователю нечего делать в кодах возврата — открывать вкладку он будет руками
  // (review M-4, решение оставлено за CLI-контрактом spec §2.1 шаг 4).
  openSystemBrowser(url, deps);
  deps.stdout(url); // spec §2.1 шаг 4: URL печатаем всегда, кроме успешной вкладки Орки
  return 0;
}

/**
 * `sr --list` (spec §2.1/§5) — polish task 4: read-only взгляд recent.json.
 * Демон НЕ поднимается: того же парсера, что у /api/recent (readRecent), и
 * файла в home достаточно; HTTP-путь был единственным способом получить
 * список «просто так» и спавнил демона даже для одного printing-вызова.
 */
export async function runList(deps: CliDeps): Promise<number> {
  try {
    for (const line of formatRecent(readRecent(deps.home), deps.now())) deps.stdout(line);
    return 0;
  } catch (e) {
    deps.stderr(`sr: ${errText(e)}`);
    return 1;
  }
}

/**
 * «Последний читанный» для `sr --last`: максимум по lastOpened в recent.json.
 * Демон пишет файл сверху вниз по свежести, но порядок вручную подправленного
 * файла доверять нечего — берём max. Валидацию пути (в т.ч. «файл удалился»)
 * делает runOpen через общий validateDocPath.
 */
function latestRecentPath(deps: CliDeps): string | undefined {
  let best: RecentEntry | undefined;
  for (const r of readRecent(deps.home)) {
    if (best === undefined || r.lastOpened > best.lastOpened) best = r;
  }
  return best?.path;
}

export async function runStop(deps: CliDeps): Promise<number> {
  const result = await stopServer(deps);
  const line = `sr: ${result.message}`;
  // Ошибка — в stderr (её ловят CI и `sr stop 2> log`), остальные исходы — в stdout.
  if (result.status === 'failed') deps.stderr(line);
  else deps.stdout(line);
  return result.status === 'failed' ? 1 : 0;
}

function parseWpm(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_WPM || n > MAX_WPM) {
    throw new InvalidArgumentError(`нужно целое ${MIN_WPM}–${MAX_WPM}`);
  }
  return n;
}

/**
 * @param argv аргументы БЕЗ `node` и пути скрипта (то есть process.argv.slice(2))
 * @returns код возврата
 */
export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  let code = 0;
  const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

  const program = new Command('sr')
    .version(version)
    .description(
      'Быстрое чтение markdown: документ открывается панелью справа от терминала Орки',
    )
    .configureOutput({
      writeOut: (text) => deps.stdout(text.replace(/\s+$/, '')),
      writeErr: (text) => deps.stderr(text.replace(/\s+$/, '')),
    })
    .exitOverride()
    .addOption(
      new Option('--wpm <n>', `скорость для этого открытия, ${MIN_WPM}–${MAX_WPM} слов/мин`).argParser(
        parseWpm,
      ),
    )
    .option('--no-pause-headings', 'не останавливаться на границах секций')
    .option('--adapt', 'читать ИИ-адаптированную версию документа (план 4)')
    .option('--url-only', 'только напечатать URL, не открывая вкладку')
    .option('--last', 'открыть последний читанный документ (из recent.json)')
    .option('--list', 'недавно читанные файлы')
    .argument('[file]', `документ: ${DOC_EXT_WHITELIST.join(', ')}`)
    .action(async (file: string | undefined, opts: Record<string, unknown>) => {
      if (opts.last === true && file !== undefined) {
        deps.stderr('sr: --last не сочетается с файлом');
        code = 2; // как прочие ошибки разбора аргументов
        return;
      }
      if (opts.list === true) {
        code = await runList(deps);
        return;
      }
      let target = file;
      if (opts.last === true) {
        const latest = latestRecentPath(deps);
        if (latest === undefined) {
          deps.stderr('sr: Нет недавних документов — сначала откройте sr <файл.md>.');
          code = 1;
          return;
        }
        target = latest;
      }
      if (!target) {
        deps.stderr('sr: нужен файл, например: sr README.md  (sr --help)');
        code = 1;
        return;
      }
      code = await runOpen(
        target,
        {
          wpm: opts.wpm as number | undefined,
          flow: opts.pauseHeadings === false,
          adapt: opts.adapt === true,
          urlOnly: opts.urlOnly === true,
        },
        deps,
      );
    });

  program
    .command('setup')
    .description('install the speed-read-inbox skill for your agent')
    .addOption(new Option('--agent <name>', 'agent client').choices([...SETUP_AGENTS]).makeOptionMandatory())
    .action((opts: { agent: SetupAgent }) => runSetup(opts.agent, deps));

  program
    .command('status')
    .description('состояние профиля (enabled, on-demand или disabled)')
    .action(() => { code = runStatus(deps); });

  program
    .command('mode')
    .description('показать или выбрать режим публикации ответов и документов')
    .addArgument(new Argument('[mode]', 'автоматически или только по запросу').choices([...PUBLICATION_MODES]))
    .action(async (mode?: PublicationMode) => { code = await runMode(deps, mode); });

  program
    .command('disable')
    .description('выключить чтение и остановить сервер до команды sr enable')
    .action(async () => { code = await runDisable(deps); });

  program
    .command('enable')
    .description('разрешить запуск читалки и публикацию ответов')
    .action(async () => { code = await runEnable(deps); });

  program
    .command('uninstall')
    .description('удалить установленную читалку и её навыки, сохранив библиотеку')
    .option('--prefix <directory>', 'npm prefix этой установки')
    .action(async (opts: { prefix?: string }) => { code = await runUninstall(deps, opts.prefix); });

  program
    .command('stop')
    .description('остановить демон speed-read')
    .action(async () => {
      code = await runStop(deps);
    });

  // ── библиотека чтения (план 5): sr inbox … / sr library ──
  const inbox = program
    .command('inbox')
    .description('библиотека чтения: ответы агентов, спеки, документы');

  inbox
    .command('push <file>')
    .description('добавить файл в библиотеку (копирует, источник не трогает)')
    .option('--title <title>', 'заголовок вместо первого # в файле')
    .addOption(
      new Option('--kind <kind>', `тип: ${LIBRARY_KINDS.join('|')}`).choices([
        ...LIBRARY_KINDS,
      ]),
    )
    .option('--project <project>', 'имя проекта (по умолчанию — git-root, иначе cwd)')
    .option('--source-id <id>', 'идентификатор хода для повторной публикации ответа')
    .option('--requested', 'владелец явно попросил опубликовать этот материал (для answer и spec в режиме on-demand)')
    .option('--adapted', 'уже адаптировано агентом — читать как есть, без пайплайна (adapt:false)')
    .option('--no-open', 'напечатать ссылку на документ без открытия читалки')
    .action(async (file: string, opts: PushOptions) => {
      code = await runInboxPush(file, opts, deps);
    });

  inbox
    .command('list')
    .description('список библиотеки (таблица; --json — сырые items)')
    .option('--json', 'сырой JSON {items}')
    .action(async (opts: { json?: boolean }) => {
      code = await runInboxList({ json: opts.json === true }, deps);
    });

  inbox
    .command('rm <idPrefix>')
    .description('удалить запись по префиксу id (должен быть уникальным)')
    .action(async (idPrefix: string) => {
      code = await runInboxRm(idPrefix, deps);
    });

  program
    .command('library')
    .description('открыть библиотеку чтения в браузере (#/library)')
    .action(async () => {
      code = await runLibrary(deps);
    });

  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (e) {
    const cmdError = e as CommanderError;
    if (typeof cmdError?.exitCode === 'number') return cmdError.exitCode;
    // Не commander-овская авария (свой код в action, баг в deps): молча
    // выходить с кодом 1 — значит прятать от пользователя причину (review M-2).
    deps.stderr(`sr: ${errText(e)}`);
    return 1;
  }
  return code;
}

// ── запуск бинарника ────────────────────────────────────────────────────────

/** Мы точка входа? (тот же приём, что в daemon.ts: argv[1] == import.meta.url) */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main(process.argv.slice(2), defaultDeps())
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e: unknown) => {
      process.stderr.write(`sr: ${errText(e)}\n`);
      process.exitCode = 1;
    });
}
