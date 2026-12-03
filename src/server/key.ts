import { execFile } from 'node:child_process';
import {
  LEGACY_PROFILE_ID,
  llmApiKey,
  type LlmKeyCommand,
  type LlmKeySource,
} from './config.ts';

/**
 * Резолвер ключа gateway (паттерн opencode-плагина машины пользователя):
 * секрет НЕ хранится ни на диске, ни в окружении каждой сессии — его
 * получает запуском команды ПЕРЕД КАЖДЫМ адапт-джобом
 * (app.ts:runAdaptJob → resolveLlmKey), а helper печатает `sk-…` в stdout.
 *
 * Приоритеты (config v2, spec §12.5):
 *  1. profile.key — явный источник профиля:
 *     - literal — используется как есть, при каждом применении warning в
 *       stderr («ключ в config.json — прочитайте §12.5»);
 *     - env {varName} — переменная окружения; пусто/нет → провал дальше;
 *     - command [program, ...args] — запуск без shell, trim(stdout).
 *  2. Глобальные fallback — SR_LLM_KEY и v1 root llm.keyCommand — ТОЛЬКО для
 *     профиля 'default' (в сторонние профили НЕ подставляются: пользователь
 *     мог захотеть «без Authorization» для локального gateway, а env машины
 *     содержит ключ корпоративного).
 *  3. Ничего — пустая строка = «без Authorization» (контракт §12.5).
 *
 * Гарантии:
 *  - execFile БЕЗ shell: program/args не проходят через cmd.exe;
 *  - stdout режется по maxBuffer KEY_COMMAND_MAX_BUFFER_BYTES (16 КБ) —
 *    helper, печатающий мусор вместо ключа, не сожрёт память демона;
 *  - секрет живёт ровно до конца запроса: не кэшируется, не пишется в логи,
 *    не попадает в сообщения KeyError (detail собирается из структурных
 *    полей ошибки — кода выхода/сигнала/errno, НИКОГДА из err.message,
 *    который Node разбавляет stderr процесса).
 */

export type KeyErrorKind = 'no_key' | 'key_command_failed';

/** stdout keyCommand не больше 16 КБ (контракт задачи; ключу хватает с запасом). */
export const KEY_COMMAND_MAX_BUFFER_BYTES = 16 * 1024;

/** Разумный дефолт: helper с сетевым обращением не должен вешать job. */
export const DEFAULT_KEY_COMMAND_TIMEOUT_MS = 10_000;

export class KeyError extends Error {
  readonly kind: KeyErrorKind;
  // Явные поля вместо parameter properties: демон запускается `node src/…`
  // в strip-only режиме Node (тот же контракт, что у LlmError в llm.ts).
  constructor(kind: KeyErrorKind, message: string) {
    super(message);
    this.name = 'KeyError';
    this.kind = kind;
  }
}

/**
 * Получить ключ для одного запроса: profile.key → (только 'default')
 * env SR_LLM_KEY → v1 root keyCommand → ''.
 * Бросает KeyError('key_command_failed') на ошибку/таймаут/переполнение
 * буфера запуска и KeyError('no_key'), если команда отработала, но ключа
 * в stdout нет.
 */
export async function resolveLlmKey(opts: {
  env?: NodeJS.ProcessEnv;
  /** profile.key — явный источник профиля (старший приоритет). */
  key?: LlmKeySource;
  /** id профиля; undefined трактуется как 'default' (v1-совместимость). */
  profileId?: string;
  /** v1 root llm.keyCommand — fallback ТОЛЬКО для профиля 'default'. */
  keyCommand?: LlmKeyCommand;
  /** warning-строки (literal-ключ); дефолт — stderr демона. */
  warn?: (message: string) => void;
}): Promise<string> {
  const env = opts.env ?? process.env;
  const profileId = opts.profileId ?? LEGACY_PROFILE_ID;
  const warn =
    opts.warn ??
    ((m: string): void => {
      process.stderr.write(`speed-read key: ${m}\n`);
    });

  const src = opts.key;
  if (src !== undefined) {
    switch (src.from) {
      case 'literal': {
        // Легален, но шумит каждый раз: секрет на диске — осознанный компромисс,
        // пользователю надо знать, что он его выбрал (spec §12.5).
        warn(`profile "${profileId}": ключ в config.json — прочитайте §12.5`);
        return src.value;
      }
      case 'env': {
        const v = env[src.value] ?? '';
        if (v !== '') return v;
        // пусто → проваливаемся к глобальному fallback (он разрешён только 'default')
        break;
      }
      case 'command': {
        const [program, ...args] = src.value;
        return runKeyCommand(program!, args, DEFAULT_KEY_COMMAND_TIMEOUT_MS);
      }
    }
  }

  if (profileId !== LEGACY_PROFILE_ID) return ''; // сторонний профиль: никакого глобального fallback
  const fromEnv = llmApiKey(env);
  if (fromEnv !== '') return fromEnv;
  const cmd = opts.keyCommand;
  if (cmd === undefined) return ''; // локальный gateway без Authorization (§12.5)
  return runKeyCommand(cmd.program, cmd.args ?? [], cmd.timeoutMs ?? DEFAULT_KEY_COMMAND_TIMEOUT_MS);
}

/**
 * Запуск команды-получателя (без shell, maxBuffer, таймаут) → trim(stdout).
 * Ошибки — KeyError, в сообщениях нет ни stdout, ни stderr процесса.
 */
async function runKeyCommand(
  program: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      program,
      args,
      {
        encoding: 'utf8',
        shell: false, // никогда не через cmd.exe/sh
        maxBuffer: KEY_COMMAND_MAX_BUFFER_BYTES,
        timeout: timeoutMs,
        windowsHide: true,
      },
      (err, out) => (err === null ? resolve(out) : reject(err)),
    );
  }).catch((e: unknown) => {
    throw new KeyError('key_command_failed', execFailureDetail(e, timeoutMs));
  });

  const key = stdout.trim();
  if (key === '') {
    throw new KeyError('no_key', `команда запуска ключа (${program}) вернула пустой stdout`);
  }
  return key;
}

/**
 * Человекочитаемая причина WITHOUT содержимого вывода процесса: err.message
 * у child_process содержит argv и stderr («Command failed: …\n<stderr>»),
 * где helper мог напечатать что угодно, включая сам ключ. Берём только
 * структурные поля: errno, код/сигнал выхода, флаг kill-по-таймауту.
 */
function execFailureDetail(e: unknown, timeoutMs: number): string {
  const err = (typeof e === 'object' && e !== null ? e : {}) as {
    code?: string | number;
    signal?: string;
    killed?: boolean;
  };
  if (typeof err.code === 'string') {
    // ERR_CHILD_PROCESS_STDIO_MAXBUFFER тоже приходит с killed=true —
    // разбираем коды раньше, чтобы не соврать про таймаут.
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return `stdout превысил лимит ${KEY_COMMAND_MAX_BUFFER_BYTES} байт`;
    }
    return `не удалось запустить программу (${err.code})`;
  }
  if (err.killed === true) return `процесс убит по таймауту ${timeoutMs} мс (timeout)`;
  if (typeof err.code === 'number') return `код выхода ${err.code}`;
  if (err.signal !== undefined) return `процесс завершился сигналом ${err.signal}`;
  return 'неизвестная ошибка запуска';
}
