import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Конфиг AI-адаптации (план 4, T1; v2 — именованные профили, multi-provider).
 *
 *   %LOCALAPPDATA%/speed-read/config.json  (POSIX — тот же resolveHome())
 *
 *   v2 (profiles):
 *   { "llm": {
 *       "active": "claude",
 *       "profiles": [
 *         { "id": "litra", "baseUrl": "https://gateway.example/v1", "model": "qwen-max",
 *           "key": { "from": "env", "value": "LITRA_KEY" } },
 *         { "id": "claude", "name": "Claude", "style": "anthropic",
 *           "baseUrl": "https://api.anthropic.com/v1", "model": "claude-sonnet-4-5",
 *           "key": { "from": "command", "value": ["C:\\tools\\key.exe", "--print"] },
 *           "maxTokens": 8192 }
 *       ] } }
 *
 *   v1 (back-compat, без profiles):
 *   { "llm": { "baseUrl": "https://gateway.example/v1", "model": "qwen-max",
 *              "timeoutMs": 60000, "ca": "~/corp-ca.pem", "insecure": false,
 *              "keyCommand": { "program": "…", "args": ["--key"] } } }
 *   → профили=[{id:'default', …}], active='default'.
 *
 * Профиль (api §12.5):
 *  - id — kebab [a-z0-9-], уникален; кривой/дубликат → профиль ДРОПАЕТСЯ с
 *    warning-строкой (loadLlmConfig), остальное живёт;
 *  - style — 'openai' (дефолт) | 'anthropic'; неизвестный → drop с warning;
 *  - chatPath — путь POST'а относительно baseUrl. РЕШЕНИЕ по anthropic URL:
 *    baseUrl антропика ВКЛЮЧАЕТ версию ('https://api.anthropic.com/v1'),
 *    endpoint = join(baseUrl, chatPath), chatPath дефолт '/messages' →
 *    'https://api.anthropic.com/v1/messages' (docs-пример). Для openai
 *    дефолт '/chat/completions';
 *  - listPath — путь GET'а списка моделей; дефолт '/models' для обоих
 *    стилей (у Anthropic есть GET /v1/models); null → список недоступен,
 *    UI получает models:null;
 *  - auth — 'bearer' (дефолт openai) | 'x-api-key' (дефолт anthropic) | 'none';
 *  - headers — доп. заголовки (поверх стилевых); значением может быть секрет —
 *    в API-ответы НЕ попадает;
 *  - key — источник ключа: env {varName} | command [program, ...args] |
 *    literal. literal — легален, но при каждом использовании loadLlmConfig/
 *    resolveLlmKey шумит в stderr («ключ в config.json — прочитайте §12.5»);
 *  - timeoutMs/ca/insecure/maxTokens — profile-level, при отсутствии
 *    наследуют глобальные llm.timeoutMs/ca/insecure (слияние — в
 *    resolveProfile).
 *
 * Ключ НЕ хранится в файле в plaintext без предупреждения: приоритеты
 * резолва — key.ts:resolveLlmKey. Глобальные env SR_LLM_KEY и root
 * llm.keyCommand (v1-наследие) — fallback ТОЛЬКО для профиля 'default'.
 * Нет config.llm (или файл битый, или все профили дропнуты) → адаптация
 * недоступна, /api/adapt* отвечают 503 {error:'no_llm_config'}.
 * Убрать/переименовать config.json — фича мертва: штатная «отмена» экспорта.
 */

export type LlmProfileStyle = 'openai' | 'anthropic';

/** Способ подстановки ключа в заголовки запроса. */
export type LlmAuth = 'bearer' | 'x-api-key' | 'none';

/** Источник ключа внутри профиля (валидируется при загрузке). */
export type LlmKeySource =
  | { from: 'env'; value: string }
  | { from: 'command'; value: string[] }
  | { from: 'literal'; value: string };

export interface LlmProfile {
  /** kebab [a-z0-9-], уникален среди профилей. */
  id: string;
  name?: string;
  style: LlmProfileStyle;
  baseUrl: string;
  model: string;
  chatPath?: string;
  listPath?: string | null;
  auth?: LlmAuth;
  headers?: Record<string, string>;
  key?: LlmKeySource;
  timeoutMs?: number;
  /**
   * Путь к PEM корпоративного CA для self-signed gateway-цепочек: `~`
   * разворачивается в домашний каталог, относительный путь — от home конфига
   * (рядом с config.json). Читается на запрос при построении транспорта
   * профиля (transport.makeLlmTransportFactory), а не стартом демона.
   */
  ca?: string;
  /**
   * Escape hatch «доверяю»: полностью отключить проверку TLS. Только для
   * доверенного intranet CA — при включённом флаге демон шумит в stderr.
   */
  insecure?: boolean;
  /** anthropic max_tokens (в Anthropic обязателен); дефолт DEFAULT_MAX_TOKENS. */
  maxTokens?: number;
}

export interface LlmConfig {
  /** id активного профиля; всегда ссылается на существующий (иначе first, см. load). */
  active: string;
  profiles: LlmProfile[];
  /** глобальные fallback для профилей без своих timeoutMs/ca/insecure. */
  timeoutMs?: number;
  ca?: string;
  insecure?: boolean;
  /**
   * v1-наследие: llm.keyCommand. Fallback ТОЛЬКО для профиля 'default'
   * (в сторонние профили не подставляется, см. key.resolveLlmKey).
   */
  keyCommand?: LlmKeyCommand;
}

export interface LlmKeyCommand {
  program: string;
  args?: string[];
  /** Свой таймаут запуска; по умолчанию key.DEFAULT_KEY_COMMAND_TIMEOUT_MS. */
  timeoutMs?: number;
}

// ── стилевые дефолты (фиксируют контракт, spec §12.5) ────────────────────────

export const DEFAULT_CHAT_PATH: Record<LlmProfileStyle, string> = {
  openai: '/chat/completions',
  anthropic: '/messages',
};

export const DEFAULT_LIST_PATH: Record<LlmProfileStyle, string | null> = {
  openai: '/models',
  anthropic: '/models',
};

export const DEFAULT_AUTH: Record<LlmProfileStyle, LlmAuth> = {
  openai: 'bearer',
  anthropic: 'x-api-key',
};

/** anthropic max_tokens обязателен; профиль не задал — берём это. */
export const DEFAULT_MAX_TOKENS = 8192;

/** id legacy-профиля (v1-конфиг) — единственный, кому разрешён глобальный fallback. */
export const LEGACY_PROFILE_ID = 'default';

// ── resolved: эффективный профиль со всеми дефолтами ─────────────────────────

/** Профиль после разрешения (resolveProfile): все дефолты применены. */
export interface ResolvedProfile {
  id: string;
  name?: string;
  style: LlmProfileStyle;
  baseUrl: string;
  model: string;
  /** вычислен: profile.chatPath ?? DEFAULT_CHAT_PATH[style]. */
  chatPath: string;
  /** вычислен: profile.listPath ?? DEFAULT_LIST_PATH[style]; null → список недоступен. */
  listPath: string | null;
  /** вычислен: profile.auth ?? DEFAULT_AUTH[style]. */
  auth: LlmAuth;
  /** копия profile.headers (или {}): доп. заголовки поверх стилевых. */
  headers: Record<string, string>;
  key?: LlmKeySource;
  /** profile.timeoutMs ?? глобальный. */
  timeoutMs?: number;
  /** profile.ca ?? глобальный (уже абсолютный, resolveCaPath). */
  ca?: string;
  /** profile.insecure || глобальный. */
  insecure?: boolean;
  /** profile.maxTokens ?? DEFAULT_MAX_TOKENS. */
  maxTokens: number;
  /** v1 root llm.keyCommand — приклеивается ТОЛЬКО профиле 'default'. */
  rootKeyCommand?: LlmKeyCommand;
}

/**
 * Эффективный профиль по id (дефолт — cfg.active). null — такого профиля нет
 * (вызывающий деградирует в 503 no_llm_config; loadLlmConfig guarantees
 * active ∈ profiles, так что на практике null только при явном id).
 */
export function resolveProfile(cfg: LlmConfig, id: string = cfg.active): ResolvedProfile | null {
  const p = cfg.profiles.find((x) => x.id === id);
  if (p === undefined) return null;
  const insecure = p.insecure === true || cfg.insecure === true;
  const timeoutMs = p.timeoutMs ?? cfg.timeoutMs;
  const ca = p.ca ?? cfg.ca;
  return {
    id: p.id,
    ...(p.name !== undefined ? { name: p.name } : {}),
    style: p.style,
    baseUrl: p.baseUrl,
    model: p.model,
    chatPath: p.chatPath ?? DEFAULT_CHAT_PATH[p.style],
    // НЕ `??`: явный listPath:null («список недоступен») отличается от «не задан»
    listPath: p.listPath === undefined ? DEFAULT_LIST_PATH[p.style] : p.listPath,
    auth: p.auth ?? DEFAULT_AUTH[p.style],
    headers: p.headers === undefined ? {} : { ...p.headers },
    ...(p.key !== undefined ? { key: p.key } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(ca !== undefined ? { ca } : {}),
    ...(insecure ? { insecure: true } : {}),
    maxTokens: p.maxTokens ?? DEFAULT_MAX_TOKENS,
    ...(p.id === LEGACY_PROFILE_ID && cfg.keyCommand !== undefined
      ? { rootKeyCommand: cfg.keyCommand }
      : {}),
  };
}

export function configFilePath(home: string): string {
  return path.join(home, 'config.json');
}

/** Ключ из env (`SR_LLM_KEY`); пустая строка = «ключа нет» (локальный gateway либо keyCommand). */
export function llmApiKey(env: NodeJS.ProcessEnv = process.env): string {
  return env.SR_LLM_KEY ?? '';
}

/** warning-строки loadLlmConfig (drop профилей, noise про literal) идут в stderr демона. */
const stderrWarn = (msg: string): void => {
  process.stderr.write(`speed-read config: ${msg}\n`);
};

/**
 * Прочитать и валидировать llm-секцию конфига (v1 или v2). Любая кривизна
 * (нет файла, битый json, поля не того типа, все профили дропнуты) — null:
 * молча деградируем в «адаптация недоступна», а не в 500, причину чинит
 * пользователь правкой файла. Кривые ОТДЕЛЬНЫЕ профили в v2 не хоронят
 * остальные: drop + warning-строка через warn (дефолт — stderr).
 */
export function loadLlmConfig(
  home: string,
  warn: (message: string) => void = stderrWarn,
): LlmConfig | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configFilePath(home), 'utf8'));
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const llm = (raw as { llm?: unknown }).llm;
  if (typeof llm !== 'object' || llm === null || Array.isArray(llm)) return null;
  const r = llm as Record<string, unknown>;

  const cfg: LlmConfig = { active: LEGACY_PROFILE_ID, profiles: [] };
  // глобальные timeoutMs/ca/insecure — общие fallback v2-профилей; в v1 они
  // уезжают в профиль 'default' (тот же смысл, один носитель).
  const globalTimeout = parseTimeoutMs(r.timeoutMs);
  if (globalTimeout !== undefined) cfg.timeoutMs = globalTimeout;
  if (typeof r.ca === 'string' && r.ca.trim() !== '') cfg.ca = resolveCaPath(r.ca.trim(), home);
  if (r.insecure === true) cfg.insecure = true;

  if (Array.isArray(r.profiles)) {
    // ── v2: именованные профили ──
    const seen = new Set<string>();
    const profiles: LlmProfile[] = [];
    r.profiles.forEach((entry, i) => {
      const p = parseProfile(entry, i, home, seen, warn);
      if (p !== null) profiles.push(p);
    });
    if (profiles.length === 0) return null;
    const activeRaw = typeof r.active === 'string' ? r.active.trim() : '';
    const activeOk = profiles.some((p) => p.id === activeRaw);
    if (activeRaw !== '' && !activeOk) {
      warn(`llm.active "${activeRaw}" не соответствует ни одному профилю — взят первый`);
    }
    cfg.profiles = profiles;
    cfg.active = activeOk ? activeRaw : profiles[0]!.id;
    // root keyCommand — только как v1-наследие для 'default' (resolveProfile
    // приклеит его исключительно к этому id).
    const keyCommand = parseKeyCommand(r.keyCommand);
    if (keyCommand !== null) cfg.keyCommand = keyCommand;
    return cfg;
  }

  // ── v1 back-compat: плоский {baseUrl, model, …} → единственный профиль 'default' ──
  if (typeof r.baseUrl !== 'string' || !isHttpUrl(r.baseUrl)) return null;
  if (typeof r.model !== 'string' || r.model.trim() === '') return null;
  const profile: LlmProfile = {
    id: LEGACY_PROFILE_ID,
    style: 'openai',
    baseUrl: r.baseUrl.trim(),
    model: r.model.trim(),
  };
  // timeoutMs/ca/insecure — опции: битое значение игнорируем (дефолт у
  // клиента), а не хороним всю адаптацию; уже разобраны в globals выше.
  if (cfg.timeoutMs !== undefined) profile.timeoutMs = cfg.timeoutMs;
  if (cfg.ca !== undefined) profile.ca = cfg.ca;
  if (cfg.insecure === true) profile.insecure = true;
  delete cfg.timeoutMs;
  delete cfg.ca;
  delete cfg.insecure;
  cfg.profiles = [profile];
  cfg.active = LEGACY_PROFILE_ID;
  const keyCommand = parseKeyCommand(r.keyCommand);
  if (keyCommand !== null) cfg.keyCommand = keyCommand;
  return cfg;
}

/**
 * Валидация одного профиля v2. Кривой (bad id, unknown style, нет baseUrl/
 * model, дубликат id) — null + warning: профиль дропается, остальные живы.
 * Кривые ПОДПОЛЯ (chatPath/auth/headers/key/timeoutMs/…) — игнорируются
 * (дефолт применится в resolveProfile), профиль не хороним: тот же принцип,
 * что у timeoutMs в v1.
 */
function parseProfile(
  raw: unknown,
  index: number,
  home: string,
  seen: Set<string>,
  warn: (message: string) => void,
): LlmProfile | null {
  const drop = (reason: string): null => {
    warn(`llm.profiles[${index}]: ${reason} — профиль пропущен`);
    return null;
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return drop('не объект');
  }
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (id === '' || !/^[a-z0-9-]+$/.test(id)) return drop(`битый id "${String(r.id ?? '')}" (нужен kebab [a-z0-9-])`);
  if (seen.has(id)) return drop(`дубликат id "${id}"`);
  const style = r.style === undefined ? 'openai' : r.style;
  if (style !== 'openai' && style !== 'anthropic') {
    return drop(`неизвестный style "${String(r.style)}" (ожидался openai|anthropic)`);
  }
  if (typeof r.baseUrl !== 'string' || !isHttpUrl(r.baseUrl)) {
    return drop(`baseUrl "${String(r.baseUrl ?? '')}" не http(s)-URL`);
  }
  if (typeof r.model !== 'string' || r.model.trim() === '') return drop('нет model');
  seen.add(id);

  const p: LlmProfile = { id, style, baseUrl: r.baseUrl.trim(), model: r.model.trim() };
  if (typeof r.name === 'string' && r.name.trim() !== '') p.name = r.name.trim();
  if (typeof r.chatPath === 'string' && r.chatPath.startsWith('/')) p.chatPath = r.chatPath;
  if (r.listPath === null) p.listPath = null;
  else if (typeof r.listPath === 'string' && r.listPath.startsWith('/')) p.listPath = r.listPath;
  if (r.auth === 'bearer' || r.auth === 'x-api-key' || r.auth === 'none') p.auth = r.auth;
  const headers = parseHeaders(r.headers);
  if (headers !== null) p.headers = headers;
  const key = parseKeySource(r.key, id, warn);
  if (key !== null) p.key = key;
  const timeoutMs = parseTimeoutMs(r.timeoutMs);
  if (timeoutMs !== undefined) p.timeoutMs = timeoutMs;
  if (typeof r.ca === 'string' && r.ca.trim() !== '') p.ca = resolveCaPath(r.ca.trim(), home);
  if (r.insecure === true) p.insecure = true;
  if (typeof r.maxTokens === 'number' && Number.isFinite(r.maxTokens) && r.maxTokens > 0) {
    p.maxTokens = Math.round(r.maxTokens);
  }
  return p;
}

/** Record<string,string> с непустыми ключами; мусор → null (поле игнорируется). */
function parseHeaders(raw: unknown): Record<string, string> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '' || typeof v !== 'string') return null;
    out[k] = v;
  }
  return out;
}

/**
 * Валидация profile.key. Битый блок → null + warning (профиль живёт без
 * ключа — резолвер честно отдаст «без Authorization», а не тихо подставит
 * чужой секрет).
 */
function parseKeySource(
  raw: unknown,
  profileId: string,
  warn: (message: string) => void,
): LlmKeySource | null {
  if (raw === undefined) return null;
  const bad = (reason: string): null => {
    warn(`profile "${profileId}" key: ${reason} — источник ключа проигнорирован`);
    return null;
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad('не объект');
  const r = raw as Record<string, unknown>;
  if (r.from === 'env') {
    if (typeof r.value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(r.value)) {
      return bad('from:"env" требует имя переменной в value');
    }
    return { from: 'env', value: r.value };
  }
  if (r.from === 'command') {
    if (!Array.isArray(r.value) || r.value.length === 0 || !r.value.every((x) => typeof x === 'string')) {
      return bad('from:"command" требует непустой массив [program, ...args]');
    }
    if ((r.value as string[])[0]!.trim() === '') return bad('from:"command": пустой program');
    return { from: 'command', value: [...(r.value as string[])] };
  }
  if (r.from === 'literal') {
    if (typeof r.value !== 'string' || r.value.trim() === '') {
      return bad('from:"literal" требует непустую строку');
    }
    warn(`profile "${profileId}": ключ в config.json — прочитайте §12.5`);
    return { from: 'literal', value: r.value };
  }
  return bad('from должен быть env|command|literal');
}

function parseTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  return undefined;
}

/**
 * Валидация llm.keyCommand (v1-наследие). program обязателен (без него блок
 * бессмысленен); битые args — отбрасываем ВЕСЬ блок: тихо запустить program
 * без аргументов опаснее, чем не запустить (аргументы как раз и выбирают
 * «--key»), а вот битый timeoutMs — только подполе (дефолт у резолвера).
 */
function parseKeyCommand(raw: unknown): LlmKeyCommand | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.program !== 'string' || r.program.trim() === '') return null;
  if (r.args !== undefined && !isStringArray(r.args)) return null;
  const kc: LlmKeyCommand = { program: r.program };
  if (r.args !== undefined) kc.args = [...(r.args as string[])];
  const timeoutMs = parseTimeoutMs(r.timeoutMs);
  if (timeoutMs !== undefined) kc.timeoutMs = timeoutMs;
  return kc;
}

function isStringArray(v: unknown): boolean {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/** `~[\\/]…` → домашний каталог; относительный путь → от home (config.json рядом). */
function resolveCaPath(raw: string, home: string): string {
  if (raw.startsWith('~')) {
    return path.join(os.homedir(), raw.slice(1).replace(/^[/\\]+/, ''));
  }
  return path.isAbsolute(raw) ? raw : path.resolve(home, raw);
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}
