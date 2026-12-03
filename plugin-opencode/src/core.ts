import { createHash } from 'node:crypto';

/**
 * Чистое ядро плагина speed-read-inbox.
 *
 * Никаких побочных эффектов и зависимостей от SDK/сети/fs: только структуры данных и
 * предикаты, покрытые vitest. Обвязка (index.ts) обязана вызывать ровно эти
 * функции; формы данных ниже — структурные подмножества V2-типов
 * (`Session.Info`, `SessionMessage.Info`, `LibraryItem`), чтобы ядро можно
 * было тестировать без `@opencode/plugin`.
 */

// ─── Структурные типы (минимумы от V2-схем) ─────────────────────────────────

/** Часть content assistant-сообщения: text | reasoning | tool (нам важен type). */
export interface MessagePartLike {
  readonly type: string;
  readonly text?: string;
}

/**
 * Сообщение из `ctx.session.context()` — union SessionMessage.Info.
 * Нас интересуют `user` ({id, time.created, text}) и `assistant`
 * ({id, content: parts[]}); прочие члены union (system, shell, compaction…)
 * ядро обязано молча игнорировать.
 */
export interface SessionMessageLike {
  readonly type: string;
  readonly id?: string;
  readonly time?: { readonly created?: number };
  /** только для type === 'user' */
  readonly text?: string;
  /** только для type === 'assistant' */
  readonly content?: ReadonlyArray<MessagePartLike>;
}

/** Минимум `Session.Info` (ctx.session.get), нужный решениям ядра. */
export interface SessionInfoLike {
  readonly id: string;
  /** субагентные сессии имеют parentID — их НЕ берём (оркестратор vs субагент); */
  readonly parentID?: string;
  readonly agent?: string;
  readonly title?: string;
  readonly location?: { readonly directory?: string };
  readonly subpath?: string;
}

/** Минимум `LibraryItem` (GET /api/library). */
export interface LibraryItemLike {
  readonly kind: string;
  readonly sourceId?: string;
  readonly adapt?: boolean;
}

/** Финальный ответ, извлечённый из реплики. */
export interface FinalReply {
  readonly messageID: string;
  readonly text: string;
}

// ─── 1. Выбор финального ответа ──────────────────────────────────────────────

/**
 * Финальный ответ оркестратора за текущий ход: content последней
 * assistant-реплики ПОСЛЕ последнего user-сообщения.
 *
 * - берутся только text-части (reasoning и tool в ответ НЕ входят);
 * - части склеиваются '\n\n' в порядке следования;
 * - нет assistant после последнего user / реплика состоит только из tools /
 *   text-части пустые → null (пушить нечего);
 * - user-сообщений вообще нет → null (хода нет).
 */
export function pickFinalReply(messages: ReadonlyArray<SessionMessageLike>): FinalReply | null {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return null;
  let lastAssistant: SessionMessageLike | null = null;
  for (let i = messages.length - 1; i > lastUserIdx; i--) {
    const m = messages[i];
    if (m && m.type === 'assistant') {
      lastAssistant = m;
      break;
    }
  }
  if (!lastAssistant) return null;
  const chunks: string[] = [];
  for (const part of lastAssistant.content ?? []) {
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
      chunks.push(part.text);
    }
  }
  if (chunks.length === 0) return null;
  return { messageID: lastAssistant.id ?? '', text: chunks.join('\n\n') };
}

/** Время создания последнего user-сообщения (epoch ms) или null, если их нет. */
export function lastUserTime(messages: ReadonlyArray<SessionMessageLike>): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.type === 'user') {
      const t = m.time?.created;
      return typeof t === 'number' && Number.isFinite(t) ? t : null;
    }
  }
  return null;
}

/** Слов в тексте (по пробельным границам). */
export function countWords(text: string): number {
  const parts = text.split(/\s+/);
  let n = 0;
  for (const p of parts) if (p !== '') n++;
  return n;
}

// ─── 2. Решение «брать ли» ───────────────────────────────────────────────────

export interface ShouldCaptureInput {
  readonly session: SessionInfoLike;
  /** ответ из pickFinalReply; null → не берём */
  readonly reply: FinalReply | null;
  /** переопределение счёта слов (для тестов); по умолчанию countWords(reply.text) */
  readonly words?: number;
  readonly minWords: number;
  readonly excludeAgents: ReadonlyArray<string>;
}

/**
 * false, если: ответа нет; это субагент (есть parentID); агент в excludeAgents;
 * слов меньше minWords. Остальное true.
 */
export function shouldCapture(input: ShouldCaptureInput): boolean {
  const { session, reply, minWords, excludeAgents } = input;
  if (!reply) return false;
  if (session.parentID) return false;
  if (session.agent !== undefined && excludeAgents.includes(session.agent)) return false;
  const words = input.words ?? countWords(reply.text);
  return words >= minWords;
}

// ─── 3. Дедуп с self-push агента ─────────────────────────────────────────────

export function turnSourceId(sessionID: string, userMessageID: string): string {
  const digest = createHash('sha256').update(JSON.stringify([sessionID, userMessageID])).digest('hex');
  return `opencode:${digest}`;
}

export function alreadyPushed(items: ReadonlyArray<LibraryItemLike>, sourceId: string): boolean {
  return items.some(item => item.kind === 'answer' && item.adapt === false && item.sourceId === sourceId);
}

// ─── 4. Markdown-обёртка ─────────────────────────────────────────────────────

export function buildMarkdown(title: string, reply: string): string {
  return `# ${title}\n\n${reply}\n`;
}

// ─── 5. Решение по idle-событию (для probe-лога) ─────────────────────────────

/** Причина, по которой захват пропущен (значения — протокольные, их читает probe.log). */
export type SkipReason =
  | 'parentID'
  | 'no-reply'
  | 'dup-message'
  | 'excluded-agent'
  | 'min-words'
  | 'self-pushed';

/**
 * Известные на момент решения факты об idle-событии. Факты добавляются по мере
 * удорожания проверок: обвязка сначала зовёт decide({parentID}) (чтобы на
 * субагенте не дёргать context()), затем докидывает replyFound/duplicate/
 * agentExcluded/words, и последним — selfPushed (сетевой GET).
 * decide пропускает дальше (capture) ровно когда ни один ИЗВЕСТНЫЙ факт не
 * запрещает захват; вызывающий обязан дособрать факты перед реальной записью.
 */
export interface IdleFacts {
  readonly parentID: boolean;
  /** pickFinalReply вернул непустой ответ; undefined — ещё не проверяли */
  readonly replyFound?: boolean;
  /** messageID ответа уже в seen-множестве */
  readonly duplicate?: boolean;
  /** session.agent ∈ excludeAgents */
  readonly agentExcluded?: boolean;
  readonly words?: number;
  readonly minWords?: number;
  /** агент сам запушил answer за этот ход */
  readonly selfPushed?: boolean;
}

export type Decision = { readonly action: 'capture' } | { readonly action: 'skip'; readonly reason: SkipReason };

/** Порядок проверок зафиксирован: от дешёвых к сетевой selfPushed. */
export function decide(f: IdleFacts): Decision {
  if (f.parentID) return { action: 'skip', reason: 'parentID' };
  if (f.replyFound === false) return { action: 'skip', reason: 'no-reply' };
  if (f.duplicate) return { action: 'skip', reason: 'dup-message' };
  if (f.agentExcluded) return { action: 'skip', reason: 'excluded-agent' };
  if (f.words !== undefined && f.minWords !== undefined && f.words < f.minWords) {
    return { action: 'skip', reason: 'min-words' };
  }
  if (f.selfPushed) return { action: 'skip', reason: 'self-pushed' };
  return { action: 'capture' };
}

// ─── 6. Probe-лог: формат строки ─────────────────────────────────────────────

export interface ProbeIdle {
  readonly t?: number;
  readonly ev: 'idle';
  readonly sessionID: string;
}
export interface ProbeSkip {
  readonly t?: number;
  readonly ev: 'skip';
  readonly reason: SkipReason;
  readonly sessionId: string;
  readonly words?: number;
  readonly minWords?: number;
  readonly messageID?: string;
  readonly agent?: string;
}
export interface ProbePushOk {
  readonly t?: number;
  readonly ev: 'push';
  readonly ok: true;
  readonly file: string;
  readonly id: string;
}
export interface ProbePushErr {
  readonly t?: number;
  readonly ev: 'push';
  readonly ok: false;
  readonly file: string;
  readonly err: string;
}
export type ProbeEvent = ProbeIdle | ProbeSkip | ProbePushOk | ProbePushErr;

/**
 * Одна JSONL-строка (без перевода строки) для probe.log: поле t всегда первым
 * (Date.now(), если не задан), undefined-поля исчезают в JSON.
 */
export function probeLine(e: ProbeEvent, now: number): string {
  return JSON.stringify({ t: e.t ?? now, ...e });
}

// ─── 7. Push с ретраем: сайдкары и попытки ───────────────────────────────────

/** Всего попыток POST на файл, сверх — файл уходит в .failed.md навсегда. */
export const MAX_PUSH_ATTEMPTS = 5;

/**
 * Содержимое <файл>.md.meta.json — пишется СРАЗУ вместе с .md (до всякого
 * POST), поэтому payload переживает остановку демона/плагина и восстанавливается
 * при sweep. attempts — число уже выполненных (или начатых) POST.
 */
export interface PushMeta {
  readonly sourceId?: string;
  readonly title: string;
  readonly kind: string;
  readonly project: string;
  readonly adapt: boolean;
  readonly attempts: number;
}

/** <файл>.pushed — пишется ТОЛЬКО после успешного POST. */
export interface PushedMarker {
  readonly id: string;
  readonly pushedAt: string;
}

export function metaFilePath(mdPath: string): string {
  return `${mdPath}.meta.json`;
}
export function pushedFilePath(mdPath: string): string {
  return `${mdPath}.pushed`;
}
/** X.md → X.failed.md (sweep берёт только .md, поэтому .failed.md больше не сканируется). */
export function failedFilePath(mdPath: string): string {
  return mdPath.endsWith('.md') ? `${mdPath.slice(0, -3)}.failed.md` : `${mdPath}.failed`;
}

/** Кандидат на повторный POST в inbox-auto: .md, не .failed.md (probe.log и сайдкары — мимо). */
export function isPendingMdFile(fileName: string): boolean {
  return fileName.endsWith('.md') && !fileName.endsWith('.failed.md');
}

/** Валидный meta-сайкар или null (битый/чужой JSON → восстановим из имени/текста). */
export function parsePushMeta(raw: unknown): PushMeta | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const attempts = r['attempts'];
  if (
    typeof r['title'] !== 'string' ||
    typeof r['kind'] !== 'string' ||
    typeof r['project'] !== 'string' ||
    typeof r['adapt'] !== 'boolean' ||
    typeof attempts !== 'number' ||
    !Number.isInteger(attempts) ||
    attempts < 0
  ) {
    return null;
  }
  return {
    ...(typeof r['sourceId'] === 'string' ? { sourceId: r['sourceId'] } : {}),
    title: r['title'],
    kind: r['kind'],
    project: r['project'],
    adapt: r['adapt'],
    attempts,
  };
}

/** Meta для свежезахваченного файла. */
export function newPushMeta(title: string, project: string, sourceId?: string): PushMeta {
  return { title, kind: 'answer', project, adapt: true, attempts: 0, ...(sourceId ? { sourceId } : {}) };
}

/** Meta по умолчанию для legacy-файла без сайкара (title — из markdown, project неизвестен). */
export function fallbackPushMeta(title: string): PushMeta {
  return newPushMeta(title, 'opencode');
}

/** Тело POST /api/library из meta (sourcePath — путь файла, не в meta). */
export function pushRequestBody(mdPath: string, meta: PushMeta): Record<string, unknown> {
  return {
    sourcePath: mdPath,
    ...(meta.sourceId ? { sourceId: meta.sourceId } : {}),
    title: meta.title,
    kind: meta.kind,
    project: meta.project,
    adapt: meta.adapt,
  };
}

/** Meta перед POST: счётчик растёт ДО запроса — краш посреди POST не даёт бесконечных попыток. */
export function nextAttemptMeta(meta: PushMeta): PushMeta {
  return { ...meta, attempts: meta.attempts + 1 };
}

/** Пора списывать файл: попытки исчерпаны. */
export function shouldGiveUp(meta: PushMeta): boolean {
  return meta.attempts >= MAX_PUSH_ATTEMPTS;
}

/** Заголовок из markdown (`# …` первой непустой строки), иначе fallback. */
export function titleFromMarkdown(md: string, fallback: string): string {
  for (const line of md.split('\n')) {
    const t = line.trim();
    if (t === '') continue;
    return t.startsWith('# ') && t.slice(2).trim() !== '' ? t.slice(2).trim() : fallback;
  }
  return fallback;
}

// ─── 8. Нормализатор sessionID из события ────────────────────────────────────

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function idFromHolder(holder: unknown): string | undefined {
  if (typeof holder === 'string') return asNonEmptyString(holder);
  if (typeof holder !== 'object' || holder === null) return undefined;
  const h = holder as Record<string, unknown>;
  const direct = asNonEmptyString(h.sessionID) ?? asNonEmptyString(h.id);
  if (direct) return direct;
  // событие может нести объект сессии целиком (V1-наследие: properties.info /
  // properties.session = Session) — берём id из него; ВАЖНО: id события
  // НЕ трогаем — это id события, не сессии.
  for (const key of ['info', 'session'] as const) {
    const inner = h[key];
    if (typeof inner === 'object' && inner !== null) {
      const s = asNonEmptyString((inner as Record<string, unknown>).id);
      if (s) return s;
    }
  }
  return undefined;
}

/**
 * sessionID из события session.idle. Формы (по живым типам @opencode/plugin
 * 2.3.0 и V1-наследию, обе должны работать):
 *  - V2 (фактическая в SDK): `{type:'session.idle', data:{sessionID}}`;
 *  - гипотетическая/старая: `{properties:{sessionID}}`, `{properties:{id}}`,
 *    `{properties: <строка-id>}`, `{properties:{info:{id}}}` (объект сессии);
 *  - `{sessionID}` на верхнем уровне; сам event — строка-id.
 * Не опознано → undefined (вызывающий молча пропускает событие).
 */
export function normalizeSessionID(event: unknown): string | undefined {
  if (typeof event === 'string') return asNonEmptyString(event);
  if (typeof event !== 'object' || event === null) return undefined;
  const e = event as Record<string, unknown>;
  const top = asNonEmptyString(e.sessionID);
  if (top) return top;
  return idFromHolder(e.data) ?? idFromHolder(e.properties);
}
