import type { LlmAuth, LlmProfileStyle } from './config.ts';
import { ANTHROPIC_VERSION, authHeaders, joinUrl } from './llm.ts';
import type { LlmFetch } from './llm.ts';
import { hostOf, sanitizeDetail, sanitizeEcho } from './sanitize.ts';

/**
 * Каталог моделей адаптации (spec §12.3): прокси gateway `/models` +
 * валидация/мерж переключения модели в config.json.
 *
 * Зачем: модель должна выбираться из UI, а не ручной правкой config.json.
 * List — только чтение gateway (OpenAI-совместимый `{data:[{id}]}`, у
 * Anthropic — `{data:[{id,display_name}]}` тем же shape); из него вычищаются
 * НЕ-chat модальности (vision-codec/TTS/ASR/embedding), они в UI-списке
 * только мешают. Switch — запись поля `model` профиля: в v2 это
 * `llm.profiles[i].model`, в v1-конфиге — `llm.model` профиля 'default'
 * (см. applyModelPatch): файл читается целиком, правится одно поле, пишется
 * атомарно (tmp+rename у вызывающего).
 *
 * Сеть — ТОЛЬКО ctx.llmFetch (в тестах fake gateway, как у jobs), timeout —
 * AbortController, тот же контракт, что у llm.chatCompletion.
 */

/** Список моделей почти статичен: 10 мин кэша снимают «дёрганье» gateway при каждом открытии UI. */
export const MODEL_LIST_TTL_MS = 10 * 60_000;

/** Разумный потолок: список моделей — маленький JSON, вешать запрос на 60 с незачем. */
export const MODEL_LIST_TIMEOUT_MS = 15_000;

/** Имя модели в config.json не длиннее этого (защита от мусорного/случайно вклееного тела). */
export const MAX_MODEL_ID_LEN = 120;

/**
 * Подстроки-маркеры не-chat модальностей (регистронезависимо): id с ними в
 * список адаптации не попадает — «gpt-image-1», «whisper-1», «text-embed-3»,
 * «…-tts» пересказывать текст не умеют.
 */
const EXCLUDED_ID_SUBSTRINGS = ['image', 'tts', 'whisper', 'embed'];

export type ModelListResult = { ok: true; models: string[] } | { ok: false; detail: string };

/**
 * Разобрать OpenAI-совместимый ответ `/models` (`{data:[{id}]}`): вернуть
 * отфильтрованные id в исходном порядке. null — тело вообще не похоже на
 * список (не объект / нет массива data): вызывающий отдаст 502 gateway.
 * Отдельные битые элементы (без id, id не строка) молча пропускаются:
 * полусовместимый gateway не должен топить весь список.
 */
export function parseModelIds(raw: unknown): string[] | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const data = (raw as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== 'string') continue;
    const t = id.trim();
    if (t === '') continue;
    const lower = t.toLowerCase();
    if (EXCLUDED_ID_SUBSTRINGS.some((s) => lower.includes(s))) continue;
    ids.push(t);
  }
  return ids;
}

/**
 * GET `{baseUrl}{listPath}` через тот же транспорт, что и jobs. Ключ передаёт
 * вызывающий (resolveLlmKey на каждый запрос, секрет не кэшируется).
 * listPath: null → список недоступен по построению (detail для 502/UI).
 * Ошибки НЕ бросаются: {ok:false, detail} — человекочитаемая причина для 502.
 */
export async function fetchModelList(opts: {
  profile: {
    baseUrl: string;
    listPath: string | null;
    auth: LlmAuth;
    headers?: Record<string, string>;
    style?: LlmProfileStyle;
  };
  key: string;
  llmFetch: LlmFetch;
  timeoutMs?: number;
}): Promise<ModelListResult> {
  if (opts.profile.listPath === null) {
    return { ok: false, detail: 'профиль не поддерживает список моделей (listPath: null)' };
  }
  const url = joinUrl(opts.profile.baseUrl, opts.profile.listPath);
  const headers: Record<string, string> = {
    ...authHeaders(opts.profile.auth, opts.key),
    // Anthropic API требует anthropic-version на всех endpoint'ах, включая список
    ...(opts.profile.style === 'anthropic' ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
    ...opts.profile.headers,
  };

  const timeoutMs = opts.timeoutMs ?? MODEL_LIST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Awaited<ReturnType<LlmFetch>>;
  try {
    res = await opts.llmFetch(url, { method: 'GET', headers, body: '', signal: controller.signal });
  } catch (e) {
    // тот же разбор, что у chatCompletion: abort по таймеру ≠ «сеть упала».
    // M2: в detail — только хост: baseUrl может нести токен в пути/query.
    if (controller.signal.aborted) {
      const host = hostOf(opts.profile.baseUrl);
      return { ok: false, detail: `gateway ${host === '' ? '(unknown)' : host} не ответил за ${timeoutMs} мс` };
    }
    return { ok: false, detail: `gateway недоступен: ${sanitizeDetail(e instanceof Error ? e.message : String(e))}` };
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = '';
    try {
      // эхо тела: redact ДО усечения до 200 (gateway шлют Authorization назад)
      detail = sanitizeEcho(await res.text());
    } catch {
      /* тело может быть недоступно — статус важнее */
    }
    return { ok: false, detail: `gateway вернул ${res.status}${detail === '' ? '' : `: ${detail}`}` };
  }

  let json: unknown;
  try {
    json = JSON.parse(await res.text());
  } catch {
    return { ok: false, detail: 'gateway вернул не JSON' };
  }
  const models = parseModelIds(json);
  if (models === null) {
    return { ok: false, detail: 'в ответе gateway нет массива data с id' };
  }
  return { ok: true, models };
}

/**
 * Валидировать model из тела POST /api/adapt/model. null — отклонить.
 * Правила (spec §12.3): непустая строка ≤120 символов; контрольные символы
 * (\n, \t, \u0000… — ищутся по СЫРОЙ строке, до trim: «\nqwen» — это уже
 * инъекция, а не опечатка) запрещены; «..» запрещён — id в UI пишется руками,
 * path-подобные токены здесь лишние. Со списком gateway НЕ сверяется:
 * пользователь вправе вписать свою модель (spec §12.3).
 */
export function validateModelId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // \p{Cc} — control-символы (C0/C1: \n, \t, \u0000…), u-флаг — чтобы \p работал.
  if (/[\p{Cc}]/u.test(value)) return null;
  const id = value.trim();
  if (id === '' || id.length > MAX_MODEL_ID_LEN) return null;
  if (id.includes('..')) return null;
  return id;
}

/**
 * Смерджить `model` в исходный текст config.json, сохранив ВСЕ прочие поля
 * (включая незнакомые — конфиг правят и руками):
 *  - v2 (`llm.profiles` — массив): правится `model` элемента с id === profileId;
 *    профиля нет в файле — null;
 *  - v1 (плоский `llm.model`): profileId обязан быть 'default' (иначе null —
 *    стороннего профиля в таком конфиге нет).
 * null — конфиг битый (не JSON / не объект / нет объекта llm) или профиль не
 * найден: вызывающий отдаст 500 {error:'config'} и НЕ тронет файл.
 */
export function applyModelPatch(rawJson: string, profileId: string, model: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  if (typeof root.llm !== 'object' || root.llm === null || Array.isArray(root.llm)) return null;
  const llm = root.llm as Record<string, unknown>;
  if (Array.isArray(llm.profiles)) {
    let found = false;
    llm.profiles = (llm.profiles as unknown[]).map((p) => {
      if (typeof p === 'object' && p !== null && !Array.isArray(p) && (p as { id?: unknown }).id === profileId) {
        found = true;
        return { ...(p as Record<string, unknown>), model };
      }
      return p;
    });
    if (!found) return null;
  } else {
    if (profileId !== 'default') return null;
    root.llm = { ...llm, model };
  }
  return JSON.stringify(root, null, 2);
}
