/**
 * Двухрежимное чтение в editor-фрейме: мост панель ↔ демон.
 *
 * Кадр редактора живёт за network-fence (ни fetch, ни localhost), поэтому весь
 * сетевой трафик делает worker в Node: он читает порт демона из
 * `%LOCALAPPDATA%/speed-read/server.json` (тот же контракт home, что у
 * src/server/daemon.ts), POSTит /api/adapt-text и поллит GET, транслируя прогресс
 * событиями panels.post. Схема запросов/событий — в adapt-protocol.ts.
 *
 * Логика чистая и с инъекцией зависимостей (fs/fetch/timer) — worker.test.ts
 * прогоняет happy path, кэш, no_daemon и 503 без диска и сети.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type {
  AdaptDone,
  AdaptFailed,
  AdaptInput,
  AdaptProgress,
  AdaptStart
} from './adapt-protocol'

/** Пост событий панели (сузить тип help-ом PanelsApi.post нельзя — орка берёт имя из keyof). */
export type AdaptPoster = {
  (event: 'adapt-progress', payload: AdaptProgress): void
  (event: 'adapt-ready', payload: AdaptDone): void
  (event: 'adapt-error', payload: AdaptFailed): void
}

export interface AdaptBridgeDeps {
  /** Каталог со `server.json`; по умолчанию резолвится при КАЖДОМ запросе
   *  (SPEEDREAD_HOME / LOCALAPPDATA) — тесты подменяют env без мока fs. */
  stateDir?: () => string
  /** Чтение server.json; null — файла нет/не читается. */
  readStateFile?: (file: string) => string | null
  fetchImpl?: typeof globalThis.fetch
  /** Пауза поллинга; 'aborted' — панель закрылась (signal отмены запроса). */
  sleepImpl?: (ms: number, signal: AbortSignal) => Promise<'slept' | 'aborted'>
  pollMs?: number
  timeoutMs?: number
}

const POLL_MS = 1500
const TIMEOUT_MS = 120_000

/** Перебивка частоты через env (SPEEDREAD_ADAPT_POLL_MS/TIMEOUT_MS) — для
 *  нетестового tuning'а и интеграционных прогонов без 1.5-секундных пауз. */
const envNum = (name: string, fallback: number): number => {
  const raw = process.env[name]
  const n = raw === undefined || raw === '' ? NaN : Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Home демона — дословный контракт шапки src/server/daemon.ts. */
export function speedreadStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SPEEDREAD_HOME) return env.SPEEDREAD_HOME
  if (process.platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
    return path.join(local, 'speed-read')
  }
  const base = env.XDG_STATE_HOME ?? path.join(env.HOME ?? os.homedir(), '.local', 'state')
  return path.join(base, 'speed-read')
}

const defaultReadStateFile = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<'slept' | 'aborted'> =>
  new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve('aborted')
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve('slept')
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export interface AdaptRequestContext {
  post: AdaptPoster
  signal: AbortSignal
}

export interface AdaptBridge {
  /** GET-or-START по содержимому: кэш → ready; активный job → started; иначе POST демону. */
  request(content: string, ctx: AdaptRequestContext): Promise<AdaptStart>
}

export function createAdaptBridge(deps: AdaptBridgeDeps = {}): AdaptBridge {
  const readStateFile = deps.readStateFile ?? defaultReadStateFile
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const sleepImpl = deps.sleepImpl ?? defaultSleep
  const pollMs = deps.pollMs ?? envNum('SPEEDREAD_ADAPT_POLL_MS', POLL_MS)
  const timeoutMs = deps.timeoutMs ?? envNum('SPEEDREAD_ADAPT_TIMEOUT_MS', TIMEOUT_MS)
  const stateDir = deps.stateDir ?? speedreadStateDir

  /** sha1(content) → адаптированный текст (память worker'а; дисковый кэш — за демоном). */
  const cache = new Map<string, string>()
  /** sha1(content) → job, за которым уже следит poll-цикл (повторный запрос не стартует второй). */
  const active = new Map<string, { jobId: string; done: number; total: number }>()

  function daemonPort(): number | null {
    const raw = readStateFile(path.join(stateDir(), 'server.json'))
    if (raw === null) return null
    try {
      const port = (JSON.parse(raw) as { port?: unknown }).port
      return typeof port === 'number' && Number.isInteger(port) && port > 0 ? port : null
    } catch {
      return null
    }
  }

  /** Фоновый поллинг job'а: постит прогресс, по ready кладёт текст в кэш и постит событие. */
  async function poll(
    key: string,
    jobId: string,
    base: string,
    ctx: AdaptRequestContext
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (Date.now() >= deadline) {
        active.delete(key)
        ctx.post('adapt-error', { jobId, detail: 'timeout' })
        return
      }
      if ((await sleepImpl(pollMs, ctx.signal)) === 'aborted') {
        // панель закрылась/отменилась: прекращаем слежку; повторный запрос перезапустится
        active.delete(key)
        return
      }
      let res: Awaited<ReturnType<typeof fetchImpl>>
      try {
        res = await fetchImpl(`${base}/api/adapt-text?job=${encodeURIComponent(jobId)}`)
      } catch {
        continue // единичный сбой демона — продолжаем поллить до дедлайна
      }
      if (res.status === 404) {
        active.delete(key)
        ctx.post('adapt-error', { jobId, detail: 'unknown_job' })
        return
      }
      if (!res.ok) continue
      let st: Record<string, unknown>
      try {
        st = (await res.json()) as Record<string, unknown>
      } catch {
        continue
      }
      switch (st.status) {
        case 'adapting': {
          const job = { jobId, done: num(st.done), total: num(st.total) }
          active.set(key, job)
          ctx.post('adapt-progress', job)
          break // следующий цикл
        }
        case 'ready': {
          if (typeof st.content === 'string') cache.set(key, st.content)
          active.delete(key)
          ctx.post('adapt-ready', { jobId })
          return
        }
        case 'error': {
          active.delete(key)
          ctx.post('adapt-error', { jobId, detail: String(st.detail ?? 'unknown') })
          return
        }
        default:
          break // незнакомое тело — продолжаем поллить
      }
      if (Date.now() >= deadline) {
        active.delete(key)
        ctx.post('adapt-error', { jobId, detail: 'timeout' })
        return
      }
    }
  }

  return {
    async request(content: string, ctx: AdaptRequestContext): Promise<AdaptStart> {
      const key = createHash('sha1').update(content, 'utf8').digest('hex')
      const ready = cache.get(key)
      if (ready !== undefined) return { state: 'ready', content: ready }
      const job = active.get(key)
      if (job !== undefined) return { state: 'started', ...job }
      const port = daemonPort()
      if (port === null) return { state: 'error', error: 'no_daemon' }
      const base = `http://127.0.0.1:${port}`
      let res: Awaited<ReturnType<typeof fetchImpl>>
      try {
        res = await fetchImpl(`${base}/api/adapt-text`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content } satisfies AdaptInput)
        })
      } catch {
        return { state: 'error', error: 'daemon_unreachable' }
      }
      if (res.status === 503) return { state: 'error', error: 'no_llm_config' }
      let st: Record<string, unknown>
      try {
        st = (await res.json()) as Record<string, unknown>
      } catch {
        return { state: 'error', error: 'daemon_error', detail: `http ${res.status}` }
      }
      if (res.status === 200 && typeof st.content === 'string') {
        cache.set(key, st.content)
        return { state: 'ready', content: st.content }
      }
      if (res.status === 202 && typeof st.jobId === 'string') {
        const job = { jobId: st.jobId, done: num(st.done), total: num(st.total) }
        active.set(key, job)
        void poll(key, job.jobId, base, ctx)
        return { state: 'started', ...job }
      }
      return { state: 'error', error: 'daemon_error', detail: `http ${res.status}` }
    }
  }
}
