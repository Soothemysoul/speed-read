import fs from 'node:fs';
import { defaultLlmFetch, makeTlsLlmFetch, type LlmFetch, type LlmTlsOptions } from './llm.ts';
import { hostOf } from './sanitize.ts';

/**
 * Фабрика LLM-транспортов по профилю (review M1).
 *
 * CA/insecure прибиты КОНКРЕТНОМУ профилю: транспорт, построенный стартом
 * демона для активного профиля, молча возил через rejectUnauthorized:false
 * (или кастрых с ca-корней) ВСЕ прочие профили, включая переключение
 * активного hot-reload'ом конфига. Теперь транспорт выводится НА ЗАПРОС:
 * app-слой вызывает factory(resolvedProfile) для каждого job и каждого
 * GET /api/adapt/models.
 *
 * Кэш in-memory: ключ — host baseUrl + ca-путь + insecure-флаг (смена
 * конфига с другими TLS-опциями даёт новый ключ; старый — LRU-вытеснение
 * при переполнении, cap TRANSPORT_CACHE_CAP). Битый ca-путь кэшируется
 * как деградация в defaultLlmFetch: warning один раз, fs не дёргается на
 * каждый секционный вызов.
 *
 * Warning «TLS verification DISABLED» — на ПЕРВОЕ ИСПОЛЬЗОВАНИЕ транспорта
 * хоста (не на boot): профиль могут сделать активным через сутки жизни
 * демона, и молчать в этот момент нельзя.
 */

/** Потолок кэша TLS-транспортов: столько профилей с кастомным TLS в одном конфиге — заведомо с запасом. */
export const TRANSPORT_CACHE_CAP = 8;

/** TLS-значимый срез профиля (структурно удовлетворяется config.ResolvedProfile). */
export interface ProfileTlsSpec {
  baseUrl: string;
  ca?: string;
  insecure?: boolean;
}

export interface LlmTransportFactory {
  (profile: ProfileTlsSpec): LlmFetch;
  /** Размер кэша TLS-транспортов — тестовый hook для пина cap'а. */
  size(): number;
}

export function makeLlmTransportFactory(
  opts: {
    warn?: (message: string) => void;
    /** Читатель CA-файла; дефолт — fs.readFileSync (тесты инжектируют свой). */
    readCa?: (path: string) => Buffer;
  } = {},
): LlmTransportFactory {
  const warn = opts.warn ?? ((m: string) => void process.stderr.write(`speed-read daemon: ${m}\n`));
  const readCa = opts.readCa ?? ((p: string): Buffer => fs.readFileSync(p));
  const cache = new Map<string, LlmFetch>();
  const warnedInsecure = new Set<string>();

  const factory = ((profile: ProfileTlsSpec): LlmFetch => {
    const hasCa = profile.ca !== undefined;
    const insecure = profile.insecure === true;
    if (!hasCa && !insecure) return defaultLlmFetch;
    const host = hostOf(profile.baseUrl);
    const key = `${host}|ca=${profile.ca ?? '-'}|insecure=${insecure ? '1' : '0'}`;
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key); // LRU touch: живой профиль не должен быть вытеснен первым
      cache.set(key, hit);
      return hit;
    }
    let caBuf: Buffer | undefined;
    if (hasCa) {
      try {
        caBuf = readCa(profile.ca!);
      } catch {
        warn(`SR_LLM: CA file not found: ${profile.ca} — option ignored`);
      }
    }
    let transport: LlmFetch;
    if (caBuf !== undefined) {
      const tls: LlmTlsOptions = {
        ca: caBuf,
        ...(insecure ? { rejectUnauthorized: false as const } : {}),
      };
      transport = makeTlsLlmFetch(tls);
    } else if (insecure) {
      transport = makeTlsLlmFetch({ rejectUnauthorized: false });
    } else {
      transport = defaultLlmFetch; // ca битый, insecure нет: обычный fetch, адаптация живёт где может
    }
    if (insecure && transport !== defaultLlmFetch && !warnedInsecure.has(host)) {
      warnedInsecure.add(host);
      warn(`SR_LLM: TLS verification DISABLED for ${host}`);
    }
    cache.set(key, transport);
    while (cache.size > TRANSPORT_CACHE_CAP) {
      const oldest = cache.keys().next();
      if (oldest.done === true) break;
      cache.delete(oldest.value);
    }
    return transport;
  }) as LlmTransportFactory;
  factory.size = () => cache.size;
  return factory;
}
