/**
 * speed-read-inbox — OpenCode V2-плагин.
 *
 * На `session.idle` перехватывает финальный ответ ОРКЕСТРАТОРА (сессия без
 * parentID, не из excludeAgents, ≥ minWords слов) и кладёт его в библиотеку
 * читалки speed-read: markdown-файл в <home>/inbox-auto + POST /api/library
 * с adapt:true (сырьё — пайплайн адаптирует сам при открытии).
 *
 * Ключ хода связывает self-push, захват и его повторные доставки.
 * Очередь в inbox-auto хранит исходник, метаданные и результат POST.
 * Доставки одного файла из разных процессов используют общую блокировку.
 * Решения и ошибки пишутся в probe.log.
 */
import type { Plugin } from '@opencode/plugin';
import lockfile from 'proper-lockfile';
import { lstatSync } from 'node:fs';
import { appendFile, link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  alreadyPushed,
  buildMarkdown,
  countWords,
  decide,
  fallbackPushMeta,
  isPendingMdFile,
  turnSourceId,
  metaFilePath,
  newPushMeta,
  nextAttemptMeta,
  normalizeSessionID,
  parsePushMeta,
  pickFinalReply,
  probeLine,
  pushedFilePath,
  pushRequestBody,
  shouldGiveUp,
  titleFromMarkdown,
  type FinalReply,
  type IdleFacts,
  type LibraryItemLike,
  type ProbeEvent,
  type PushMeta,
  type SessionMessageLike,
} from './src/core.ts';

const LOG_PREFIX = '[speed-read-inbox]';
const FETCH_TIMEOUT_MS = 15_000;
const SEEN_CAP = 1000;
const DEFAULT_MIN_WORDS = 150;
const PROBE_ROTATE_BYTES = 256 * 1024;

function warn(...args: unknown[]): void {
  // console.warn не бросаем: если стрим почему-то закрыт, тишина лучше креша.
  try {
    console.warn(LOG_PREFIX, ...args);
  } catch {
    /* noop */
  }
}

function info(...args: unknown[]): void {
  try {
    console.info(LOG_PREFIX, ...args);
  } catch {
    /* noop */
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Дом speed-read — то же, что `resolveHome` в src/server/daemon.ts:
 * SPEEDREAD_HOME ?? %LOCALAPPDATA%/speed-read (POSIX: XDG_STATE_HOME ??
 * ~/.local/state/speed-read). server.json и inbox-auto лежат здесь.
 */
function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SPEEDREAD_HOME) return env.SPEEDREAD_HOME;
  if (env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'speed-read');
  const base = env.XDG_STATE_HOME ?? path.join(env.HOME ?? os.homedir(), '.local', 'state');
  return path.join(base, 'speed-read');
}

function inboxDir(): string {
  return path.join(resolveHome(), 'inbox-auto');
}

// Keep this on-disk contract in sync with src/cli/activation.ts. The plugin
// is distributed separately and may outlive individual CLI invocations.
function enabledNow(): boolean {
  const home = resolveHome();
  for (const marker of ['disabled', 'on-demand']) {
    try {
      lstatSync(path.join(home, marker));
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

async function whileEnabled(work: () => Promise<void>): Promise<void> {
  if (!enabledNow()) return;
  const home = resolveHome();
  await mkdir(home, { recursive: true });
  const release = await lockfile.lock(path.join(home, 'activation'), {
    realpath: false, stale: 5_000,
    retries: { retries: 500, minTimeout: 40, maxTimeout: 100 },
  });
  try {
    if (enabledNow()) await work();
  } finally {
    await release();
  }
}

/**
 * Структурированный probe-лог (JSONL): <inbox-auto>/probe.log. Ротация по
 * размеру (> 256 KiB → probe.log.1, перетирается). ЛЮБАЯ ошибка — молча:
 * логирование не должно ломать плагин.
 */
async function probe(e: ProbeEvent): Promise<void> {
  try {
    const dir = inboxDir();
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'probe.log');
    try {
      const s = await stat(file);
      if (s.size > PROBE_ROTATE_BYTES) await rename(file, `${file}.1`);
    } catch {
      /* файла ещё нет — нечему ротироваться */
    }
    await appendFile(file, `${probeLine(e, Date.now())}\n`, 'utf8');
  } catch {
    /* noop */
  }
}

// Publish complete files only. A first-writer hard link keeps an existing spool
// intact when another OpenCode process captures the same turn simultaneously.
async function writeAtomic(file: string, data: string, firstWriter = false): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, 'utf8');
    if (!firstWriter) return await rename(temp, file);
    try {
      await link(temp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

// Legacy filenames embed sanitized IDs. Only compare IDs that the old
// sanitizer preserved verbatim, so another conversation cannot suppress this one.
async function legacyCaptureExists(sessionID: string, messageID: string): Promise<boolean> {
  if (![sessionID, messageID].every(id => /^[A-Za-z0-9_]+$/.test(id))) return false;
  const suffix = `-${sessionID}-${messageID}.md`;
  let names: string[];
  try { names = await readdir(inboxDir()); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return names.some(name => /^\d{4}-\d{2}-\d{2}$/.test(name.slice(0, 10)) && name.slice(10) === suffix);
}

interface PluginOptionValues {
  readonly enabled: boolean;
  readonly minWords: number;
  readonly excludeAgents: ReadonlyArray<string>;
}

function readOptions(raw: Record<string, unknown> | undefined): PluginOptionValues {
  const opts = raw ?? {};
  const enabled = opts['enabled'] !== false;
  const minWordsRaw = opts['minWords'];
  const minWords =
    typeof minWordsRaw === 'number' && Number.isFinite(minWordsRaw) && minWordsRaw >= 0
      ? Math.trunc(minWordsRaw)
      : DEFAULT_MIN_WORDS;
  const excludeAgentsRaw = opts['excludeAgents'];
  const excludeAgents = Array.isArray(excludeAgentsRaw)
    ? excludeAgentsRaw.filter((x): x is string => typeof x === 'string')
    : [];
  return { enabled, minWords, excludeAgents };
}

/** Порт демона перечитывается на КАЖДУЮ сетевую операцию (демон перезапускается). */
async function libraryBaseUrl(): Promise<string> {
  const file = path.join(resolveHome(), 'server.json');
  let state: { port?: unknown; version?: unknown; pid?: unknown } | null;
  try {
    state = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new Error(`не читается ${file} — запущен ли демон speed-read?`);
  }
  const { port, version, pid } = state ?? {};
  if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`в ${file} нет корректного поля port`);
  }
  // Protocol 3 introduced sourceId. Older servers silently ignore it and
  // would create a new unkeyed answer on every replay.
  if (typeof version !== 'string' || !/^\d+$/.test(version) || Number(version) < 3) {
    throw new Error('нужен демон с поддержкой sourceId; запустите обновлённый sr');
  }
  const base = `http://127.0.0.1:${port}`;
  const live = await fetchJson(`${base}/health`) as { ok?: boolean; pid?: number; version?: string } | null;
  if (typeof pid !== 'number' || !live?.ok || live.version !== version || live.pid !== pid) {
    throw new Error('версия или pid демона не совпадают с server.json');
  }
  return base;
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  if (!enabledNow()) throw new Error('Speed Read is disabled');
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${url} → HTTP ${res.status}`);
  return (await res.json()) as unknown;
}

/** Мета payload для POST /api/library: .md без валидного .meta.json (legacy). */
async function loadOrRecoverMeta(mdPath: string): Promise<PushMeta | null> {
  try {
    const meta = parsePushMeta(JSON.parse(await readFile(metaFilePath(mdPath), 'utf8')));
    if (meta) return meta;
  } catch {
    /* сайкара нет / битый — восстанавливаем из самого файла */
  }
  let md: string;
  try {
    md = await readFile(mdPath, 'utf8');
  } catch {
    return null; // файл не читается — нечего ни постить, ни списывать
  }
  return fallbackPushMeta(titleFromMarkdown(md, path.basename(mdPath, '.md')));
}

/**
 * Один POST с учётом попытки: attempts пишется в meta ДО запроса; успех →
 * сайкар <файл>.pushed {id}; ошибка → probe, и на исчерпании попыток —
 * маркер <файл>.failed. Не бросает: сетевой провал здесь штатный путь (ретраи на
 * следующих idle).
 */
async function pushFile(mdPath: string): Promise<void> {
  if (await exists(pushedFilePath(mdPath)) || await exists(`${mdPath}.failed`)) return;
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(mdPath, { realpath: false, stale: 60_000, onCompromised: warn });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOCKED') return; // the other sweep owns this attempt
    throw err;
  }
  try {
    if (await exists(pushedFilePath(mdPath)) || await exists(`${mdPath}.failed`)) return;
    const meta = await loadOrRecoverMeta(mdPath);
    if (!meta) return;
    if (shouldGiveUp(meta)) {
      await writeAtomic(`${mdPath}.failed`, JSON.stringify({ attempts: meta.attempts }));
      return;
    }
    await postAttempt(mdPath, meta);
  } finally {
    await release();
  }
}

async function postAttempt(mdPath: string, meta: PushMeta): Promise<void> {
  const name = path.basename(mdPath);
  const digest = /^opencode-([a-f0-9]{64})\.md$/.exec(name)?.[1];
  const legacyKey = createHash('sha256').update(name).digest('hex');
  const sourceId = meta.sourceId ?? (digest ? `opencode:${digest}` : `opencode-legacy:${legacyKey}`);
  // An unavailable or incompatible endpoint has received no publication attempt.
  const base = await libraryBaseUrl();
  const attempt = nextAttemptMeta({ ...meta, sourceId });
  try {
    await writeAtomic(metaFilePath(mdPath), JSON.stringify(attempt, null, 2));
    const created = (await fetchJson(`${base}/api/library`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(pushRequestBody(mdPath, attempt)),
    })) as { item?: { id?: string; sourceId?: string } };
    const id = typeof created?.item?.id === 'string' ? created.item.id : '';
    if (!id || created.item?.sourceId !== sourceId) throw new Error('library receipt does not match sourceId');
    await writeAtomic(
      pushedFilePath(mdPath),
      JSON.stringify({ id, pushedAt: new Date().toISOString() }, null, 2),
    );
    await probe({ ev: 'push', ok: true, file: mdPath, id });
    info(`captured ${id !== '' ? id : '?'} → ${mdPath}`);
  } catch (err) {
    await probe({ ev: 'push', ok: false, file: mdPath, err: errorMessage(err) });
    if (shouldGiveUp(attempt)) {
      try {
        await writeAtomic(`${mdPath}.failed`, JSON.stringify({ attempts: attempt.attempts }));
        await probe({ ev: 'push', ok: false, file: mdPath, err: `max attempts (${attempt.attempts}) → .md.failed` });
      } catch {
        /* ФС-ошибка ротации — тише воды */
      }
    }
  }
}

/**
 * Sweep недозапушенных .md (демон лежал, сеть упала) — вызывается на каждом
 * idle ДО новой захват-работы.
 */
async function sweepPending(): Promise<void> {
  let names: string[];
  try {
    names = await readdir(inboxDir());
  } catch {
    return; // каталога ещё нет — делать нечего
  }
  for (const name of names) {
    if (!enabledNow()) return;
    if (!isPendingMdFile(name)) continue;
    const mdPath = path.join(inboxDir(), name);
    await whileEnabled(async () => {
      try {
        await pushFile(mdPath);
      } catch (err) {
        await probe({ ev: 'push', ok: false, file: mdPath, err: errorMessage(err) });
      }
    });
  }
}

// ─── плагин ──────────────────────────────────────────────────────────────────

export default {
  id: 'speed-read-inbox',
  async setup(ctx) {
    const { enabled, minWords, excludeAgents } = readOptions(ctx.options as Record<string, unknown> | undefined);
    if (!enabled) return; // опция выключена — даже не подписываемся

    // Дедуп повторов одного хода в рамках жизни плагина: Set + FIFO-cap,
    // чтобы не расти бесконечно. (Обычно на ход приходит один idle, но OpenCode
    // может доставить событие повторно.)
    const seen = new Set<string>();
    const seenOrder: string[] = [];
    const markSeen = (sourceId: string): void => {
      if (seen.has(sourceId)) return;
      seen.add(sourceId);
      seenOrder.push(sourceId);
      while (seenOrder.length > SEEN_CAP) {
        const oldest = seenOrder.shift();
        if (oldest !== undefined) seen.delete(oldest);
      }
    };

    // V2 shell.create.before has no session identity. Carry the prompt ID in
    // stored message metadata and expose the matching CLI flag to this model request.
    const promptHook = await ctx.session.hook('prompt', input => {
      if (!enabledNow()) return;
      input.metadata = { ...input.metadata, speedReadUserMessageID: input.messageID };
    });
    const contextHook = await ctx.session.hook('context', input => {
      if (!enabledNow()) return;
      const user = [...input.messages].reverse().find(message => message.role === 'user');
      const id = user?.metadata?.['speedReadUserMessageID'];
      if (typeof id !== 'string' || !id.startsWith('msg_')) return;
      input.system.push({
        type: 'text',
        text: `When publishing this turn's final answer via sr inbox push --kind answer, include --source-id ${turnSourceId(input.sessionID, id)}. Use this exact argument only for this answer.`,
      });
    });

    const handleIdle = async (event: unknown): Promise<void> => {
      if (!enabledNow()) return;
      const sessionID = normalizeSessionID(event);
      if (!sessionID) return; // не поняли форму события — логировать нечего
      await whileEnabled(() => probe({ ev: 'idle', sessionID }));

      // ретраи пушей — ДО новой захват-работы
      await sweepPending();
      if (!enabledNow()) return;

      const session = await ctx.session.get({ sessionID });
      if (!enabledNow()) return;
      // Факты собираются от дешёвых к дорогим; решение всегда через decide().
      let facts: IdleFacts = { parentID: session.parentID !== undefined && session.parentID !== '' };
      let decision = decide(facts);
      if (decision.action === 'skip') {
        const reason = decision.reason;
        await whileEnabled(() => probe({ ev: 'skip', reason, sessionId: sessionID }));
        return; // субагент — context() не дёргаем
      }

      const messages: ReadonlyArray<SessionMessageLike> = await ctx.session.context({ sessionID });
      if (!enabledNow()) return;
      const reply: FinalReply | null = pickFinalReply(messages);
      const userID = [...messages].reverse().find(message => message.type === 'user')?.id;
      if (!userID) return;
      const sourceId = turnSourceId(sessionID, userID);
      const words = reply === null ? undefined : countWords(reply.text);
      facts = {
        ...facts,
        replyFound: reply !== null,
        duplicate: reply !== null && (seen.has(sourceId) || await legacyCaptureExists(sessionID, reply.messageID)),
        agentExcluded: session.agent !== undefined && excludeAgents.includes(session.agent),
        words,
        minWords,
      };
      decision = decide(facts);

      // self-push (сетевой GET) — только если всё остальное уже прошло.
      // GET упал (демон лежит) — не можем доказать self-push: считаем что его
      // нет и пишем файл; сам pushFile отложит ретраи. Иначе лежащий демон
      // терял бы захват ещё до записи .md.
      if (decision.action === 'capture') {
        try {
          const body = (await fetchJson(`${await libraryBaseUrl()}/api/library`)) as { items?: unknown };
          const items: LibraryItemLike[] = Array.isArray(body?.items)
            ? (body.items as LibraryItemLike[])
            : [];
          facts = { ...facts, selfPushed: alreadyPushed(items, sourceId) };
          decision = decide(facts);
        } catch (err) {
          warn('self-push check:', errorMessage(err));
        }
      }

      if (decision.action === 'skip') {
        if (decision.reason === 'self-pushed' && reply) markSeen(sourceId);
        const reason = decision.reason;
        await whileEnabled(() => probe({
          ev: 'skip',
          reason,
          sessionId: sessionID,
          words,
          minWords,
          messageID: reply?.messageID,
          agent: session.agent,
        }));
        return;
      }
      if (!reply) return; // недостижимо: decide вернул capture ⇒ replyFound === true

      const isoDate = new Date().toISOString().slice(0, 10);
      const titleRaw = (session.title ?? '').trim();
      const title = titleRaw !== '' ? titleRaw : `Ответ от ${isoDate}`;
      const dir = inboxDir();
      const filePath = path.join(dir, `${sourceId.replace(':', '-')}.md`);
      const projectDir = session.location?.directory === ctx.location.directory
        ? ctx.location.project.canonical : session.location?.directory;
      const project = path.basename(projectDir ?? session.subpath ?? '') || 'opencode';
      const meta = newPushMeta(title, project, sourceId);
      // A sweep discovers .md only after its complete metadata is visible.
      await whileEnabled(async () => {
        await mkdir(dir, { recursive: true });
        if (await exists(filePath)) return; // the sweep already handled this delivery
        await writeAtomic(metaFilePath(filePath), JSON.stringify(meta), true);
        await writeAtomic(filePath, buildMarkdown(title, reply.text), true);
        markSeen(sourceId);
        await pushFile(filePath);
      });
    };

    // Останавливаем for-await при выгрузке плагина: subscribe принимает AbortSignal.
    const controller = new AbortController();
    const events = await ctx.event.subscribe({ types: ['session.idle'], signal: controller.signal });
    void (async () => {
      try {
        for await (const event of events) {
          try {
            await handleIdle(event);
          } catch (err) {
            // сеть/ФС/демон лежат — warn и живём дальше; сессию не ломаем
            warn('пропуск события:', errorMessage(err));
          }
        }
      } catch (err) {
        warn('поток событий закрыт:', errorMessage(err));
      }
    })();

    return async () => {
      controller.abort();
      await Promise.all([promptHook.dispose(), contextHook.dispose()]);
    };
  },
} satisfies Plugin.Plugin;
