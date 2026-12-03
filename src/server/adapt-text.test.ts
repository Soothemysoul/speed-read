import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer, LOOPBACK_HOST } from './app.ts';
import type { LlmFetch, LlmRequestInit, LlmResponseLike } from './llm.ts';

/**
 * POST/GET /api/adapt-text — адаптация ПО КОНТЕНТУ (без пути файла) для
 * орка-customEditor: редактор не знает, откуда текст. Job-модель та же,
 * что у /api/adapted (память сервера, doneSections/totalSections), но ключ
 * дискового кэша = sha1(sha1(content) + model + p<PROMPT_VERSION>).
 * Gateway — fake fetch (сеть в тестах запрещена), home — mkdtemp.
 */

let tmp: string;
let webRoot: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-adapttext-'));
  webRoot = path.join(tmp, 'web');
  fs.mkdirSync(webRoot, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>sr</title>');
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function freshHome(name: string): string {
  const home = path.join(tmp, name);
  fs.mkdirSync(home, { recursive: true });
  return home;
}

function writeConfig(home: string, llm: Record<string, unknown>): void {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ llm }));
}

// ── fake gateway ─────────────────────────────────────────────────────────────

function okLlm(text: string): LlmResponseLike {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: text } }] }),
  };
}

function recordingLlm(): { fetch: LlmFetch; users: string[]; systems: string[] } {
  const users: string[] = [];
  const systems: string[] = [];
  const fetch: LlmFetch = async (_url: string, init: LlmRequestInit) => {
    const body = JSON.parse(init.body) as { messages: { role: string; content: string }[] };
    const user = body.messages.at(-1)!;
    users.push(user.content);
    systems.push(body.messages.find((m) => m.role === 'system')!.content);
    return okLlm(`[#${users.length}] ${user.content.slice(-20)}`);
  };
  return { fetch, users, systems };
}

/** Никогда не отвечает, но честно abort'ится по сигналу — как node:fetch. */
const hangLlm: LlmFetch = (_url, init) =>
  new Promise<LlmResponseLike>((_res, rej) => {
    init.signal.addEventListener('abort', () => {
      rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  });

// ── harness ──────────────────────────────────────────────────────────────────

interface Reply {
  status: number;
  json: Record<string, unknown>;
}

interface Started {
  base: string;
  close(): Promise<void>;
  get(apiPath: string): Promise<Reply>;
  post(apiPath: string, body: string | undefined, headers?: Record<string, string>): Promise<Reply>;
}

async function start(opts: {
  home: string;
  llmFetch?: LlmFetch;
  env?: NodeJS.ProcessEnv;
}): Promise<Started> {
  const server: http.Server = makeServer({
    home: opts.home,
    webRoot,
    env: opts.env ?? { SR_LLM_KEY: 'sk-test' },
    llmFetch: opts.llmFetch,
  });
  await new Promise<void>((res) => server.listen(0, LOOPBACK_HOST, res));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  const base = `http://${LOOPBACK_HOST}:${addr.port}`;
  const read = async (r: Response): Promise<Reply> => ({
    status: r.status,
    json: (await r.json()) as Record<string, unknown>,
  });
  return {
    base,
    close: () => new Promise<void>((res) => server.close(() => res())),
    get: async (apiPath: string) => read(await fetch(`${base}${apiPath}`)),
    post: async (apiPath: string, body, headers) =>
      read(
        await fetch(`${base}${apiPath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body,
        }),
      ),
  };
}

function jsonBody(content: unknown): string {
  return JSON.stringify({ content });
}

/** Поллинг GET ?job= до нужного status ('ready' | 'error'). */
async function pollJob(
  s: Started,
  jobId: string,
  want: 'ready' | 'error',
  budgetMs = 5_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const r = await s.get(`/api/adapt-text?job=${encodeURIComponent(jobId)}`);
    expect(r.status).toBe(200);
    if (r.json.status === want) return r.json;
    if (r.json.status !== 'adapting') throw new Error(`poll: unexpected ${JSON.stringify(r.json)}`);
    if (Date.now() > deadline) throw new Error('poll: budget exhausted');
    await new Promise((res) => setTimeout(res, 10));
  }
}

// ── тесты ────────────────────────────────────────────────────────────────────

describe('POST /api/adapt-text — happy path', () => {
  it('202 с jobId/done/total → GET отдаёт adapting, потом ready с content', async () => {
    const home = freshHome('h-happy');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });

    const first = await s.post('/api/adapt-text', jsonBody('# A\n\naaa\n\n## B\n\nbbb\n'));
    expect(first.status).toBe(202);
    expect(first.json).toEqual({
      jobId: expect.any(String),
      done: expect.any(Number),
      total: 2,
    });
    const jobId = first.json.jobId as string;

    const ready = await pollJob(s, jobId, 'ready');
    expect(ready.status).toBe('ready');
    const content = ready.content as string;
    expect(typeof content).toBe('string');
    expect(content).toContain('# A\n\n');
    expect(content).toContain('## B\n\n');

    // user-сообщение: путь-базы нет → fallback-строка вместо «Путь-база:»,
    // system-промпт — общий с /api/adapted (ADAPT_SYSTEM_PROMPT без дублей)
    expect(llm.users).toHaveLength(2);
    expect(llm.users[0]).toContain('исходный документ');
    expect(llm.users[0]).not.toContain('Путь-база для ссылок на оригинал: ');
    expect(llm.users[0]!.endsWith('\n\naaa')).toBe(true);
    expect(llm.users[1]).toContain('bbb');
    expect(llm.systems.every((x) => x.includes('Перепиши технический markdown'))).toBe(true);

    // дисковый кэш записан (doc-уровень; рядом sections/ — per-section слой)
    const files = fs.readdirSync(path.join(home, 'adapt'));
    const docFiles = files.filter((f) => f.endsWith('.md'));
    expect(docFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(home, 'adapt', docFiles[0]!), 'utf8')).toBe(content);
    expect(files).toContain('sections');
    expect(fs.readdirSync(path.join(home, 'adapt', 'sections'))).toHaveLength(2);
    await s.close();
  });

  it('кэш-хит: повторный POST того же контента — 200 {content} без единого вызова LLM (и после рестарта сервера)', async () => {
    const home = freshHome('h-cache');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const llm1 = recordingLlm();
    const s1 = await start({ home, llmFetch: llm1.fetch });
    const jobId = (await s1.post('/api/adapt-text', jsonBody('# A\n\nraz\n'))).json.jobId as string;
    const content = (await pollJob(s1, jobId, 'ready')).content as string;
    await s1.close();

    const llm2 = recordingLlm();
    const s2 = await start({ home, llmFetch: llm2.fetch });
    const hit = await s2.post('/api/adapt-text', jsonBody('# A\n\nraz\n'));
    expect(hit.status).toBe(200);
    expect(hit.json.content).toBe(content);
    expect(llm2.users).toEqual([]); // job не создавался, gateway не дёргался

    // другой контент → другой ключ → мисс
    const miss = await s2.post('/api/adapt-text', jsonBody('# A\n\nдва\n'));
    expect(miss.status).toBe(202);
    await s2.close();
  });

  it('параллельные POST одного контента — один job (один jobId), LLM дёргается по чанку, не больше', async () => {
    const home = freshHome('h-parallel');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });

    const body = jsonBody('# A\n\na\n\n## B\n\nb\n\n### C\n\nc\n');
    const rs = await Promise.all([
      s.post('/api/adapt-text', body),
      s.post('/api/adapt-text', body),
      s.post('/api/adapt-text', body),
    ]);
    for (const r of rs) expect([202, 200]).toContain(r.status);
    const jobIds = new Set(rs.filter((r) => r.status === 202).map((r) => r.json.jobId));
    expect(jobIds.size).toBe(1);
    const jobId = [...jobIds][0] as string;
    await pollJob(s, jobId, 'ready');
    expect(llm.users).toHaveLength(3); // ровно по чанку, не 3×3
    await s.close();
  });

  it('пустой контент — 200 {content:\'\'} без вызова LLM', async () => {
    const home = freshHome('h-empty');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    const r = await s.post('/api/adapt-text', jsonBody('\n'));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ content: '' });
    expect(llm.users).toEqual([]);
    await s.close();
  });
});

describe('POST /api/adapt-text — per-section кэш (тот же слой, что у /api/adapted)', () => {
  it('правка одной секции контента → новый POST дёргает gateway ровно на изменённой секции', async () => {
    const home = freshHome('h-seccache');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });

    const jobId1 = (await s.post('/api/adapt-text', jsonBody('# A\n\naaa\n\n## B\n\nbbb\n'))).json.jobId as string;
    const v1 = (await pollJob(s, jobId1, 'ready')).content as string;
    expect(llm.users).toHaveLength(2);

    const jobId2 = (await s.post('/api/adapt-text', jsonBody('# A\n\naaa\n\n## B\n\nbbb-изменено\n'))).json.jobId as string;
    const v2 = (await pollJob(s, jobId2, 'ready')).content as string;
    expect(llm.users).toHaveLength(3); // ровно одна переадаптированная секция
    expect(v2).toContain('bbb-изменено');
    expect((v2.match(/^#{1,6} .*$/gm) ?? [])).toEqual(['# A', '## B']);
    // неменявшаяся секция A — байт-в-байт из section-кэша
    expect(v2.slice(v2.indexOf('# A'), v2.indexOf('## B'))).toBe(v1.slice(v1.indexOf('# A'), v1.indexOf('## B')));
    expect(fs.readdirSync(path.join(home, 'adapt', 'sections'))).toHaveLength(3);
    await s.close();
  });

  it('identical content (2-й сервер) — doc-кэш 200 без вызовов; section-кэш его не ломает', async () => {
    const home = freshHome('h-seccache-hit');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const s1 = await start({ home, llmFetch: recordingLlm().fetch });
    const jobId = (await s1.post('/api/adapt-text', jsonBody('# A\n\nraz\n'))).json.jobId as string;
    const content = (await pollJob(s1, jobId, 'ready')).content as string;
    await s1.close();

    const llm2 = recordingLlm();
    const s2 = await start({ home, llmFetch: llm2.fetch });
    const hit = await s2.post('/api/adapt-text', jsonBody('# A\n\nraz\n'));
    expect(hit.status).toBe(200);
    expect(hit.json.content).toBe(content);
    expect(llm2.users).toEqual([]);
    await s2.close();
  });
});

describe('POST /api/adapt-text — валидация и ошибки', () => {
  it('400 bad_body: тело не JSON, JSON без content, content не строка', async () => {
    const home = freshHome('h-badbody');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const s = await start({ home, llmFetch: recordingLlm().fetch });
    expect(await s.post('/api/adapt-text', 'привет, это не json')).toEqual({
      status: 400,
      json: { error: 'bad_body' },
    });
    expect(await s.post('/api/adapt-text', JSON.stringify({ text: 'нет поля content' }))).toEqual({
      status: 400,
      json: { error: 'bad_body' },
    });
    expect(await s.post('/api/adapt-text', jsonBody(42))).toEqual({
      status: 400,
      json: { error: 'bad_body' },
    });
    await s.close();
  });

  it('413 size: контент больше 2 МБ', async () => {
    const home = freshHome('h-size');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const s = await start({ home, llmFetch: recordingLlm().fetch });
    const big = 'x'.repeat(2_097_152 + 1);
    const r = await s.post('/api/adapt-text', jsonBody(big));
    expect(r).toEqual({ status: 413, json: { error: 'size' } });
    await s.close();
  });

  it('503 no_llm_config без config.llm', async () => {
    const home = freshHome('h-noconfig');
    const s = await start({ home });
    const r = await s.post('/api/adapt-text', jsonBody('# A\n\naaa\n'));
    expect(r).toEqual({ status: 503, json: { error: 'no_llm_config' } });
    await s.close();
  });

  it('GET неизвестный/отсутствующий job → 404 unknown_job', async () => {
    const home = freshHome('h-unknown');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const s = await start({ home });
    expect(await s.get('/api/adapt-text?job=nope')).toEqual({
      status: 404,
      json: { error: 'unknown_job' },
    });
    expect(await s.get('/api/adapt-text')).toEqual({
      status: 404,
      json: { error: 'unknown_job' },
    });
    await s.close();
  });

  it('PUT/DELETE на /api/adapt-text — 405', async () => {
    const home = freshHome('h-method');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const s = await start({ home });
    for (const method of ['PUT', 'DELETE', 'PATCH'] as const) {
      const r = await fetch(`${s.base}/api/adapt-text`, { method, body: '{}' });
      expect(r.status).toBe(405);
    }
    await s.close();
  });

  it('timeout → GET status:error с detail, повторный POST перезапускает job', async () => {
    const home = freshHome('h-timeout');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1', timeoutMs: 20 });
    const s = await start({ home, llmFetch: hangLlm });
    const jobId = (await s.post('/api/adapt-text', jsonBody('# A\n\nмедленно\n'))).json.jobId as string;
    const fail = await pollJob(s, jobId, 'error');
    expect(fail.status).toBe('error');
    expect(String(fail.detail)).toContain('timeout');

    // POST — явное действие пользователя: error-job перезапускается новым job'ом
    const retry = await s.post('/api/adapt-text', jsonBody('# A\n\nмедленно\n'));
    expect(retry.status).toBe(202);
    expect(retry.json.jobId).not.toBe(jobId);
    await s.close();
  });

  it('M2: baseUrl с токеном в пути → timeout-job detail отдаёт хост, не секрет', async () => {
    const home = freshHome('h-timeout-sanitize');
    writeConfig(home, { baseUrl: 'https://gw.example/v1/sk-SECRET-abc', model: 'm1', timeoutMs: 20 });
    const s = await start({ home, llmFetch: hangLlm });
    const jobId = (await s.post('/api/adapt-text', jsonBody('# A\n\nмедленно\n'))).json.jobId as string;
    const fail = await pollJob(s, jobId, 'error');
    expect(String(fail.detail)).toContain('timeout');
    expect(String(fail.detail)).toContain('gw.example');
    expect(String(fail.detail)).not.toContain('sk-SECRET-abc');
    await s.close();
  });

  it('M2: HTTP-ошибка с эхом Authorization от gateway → в detail job нет секрета', async () => {
    const home = freshHome('h-echo-sanitize');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const echoFail: LlmFetch = async () => ({
      ok: false,
      status: 400,
      text: async () => 'bad Authorization: Bearer zzzGATEWAY-ECHO',
    });
    const s = await start({ home, llmFetch: echoFail });
    const jobId = (await s.post('/api/adapt-text', jsonBody('# A\n\nтекст\n'))).json.jobId as string;
    const fail = await pollJob(s, jobId, 'error');
    expect(String(fail.detail)).toContain('400');
    expect(String(fail.detail)).not.toContain('zzzGATEWAY-ECHO');
    await s.close();
  });

  it('Host-guard глобальный: POST /api/adapt-text с вредным Host → 403 host, job не стартует', async () => {
    const home = freshHome('h-host');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    const port = Number(new URL(s.base).port);
    const status = await new Promise<number>((res, rej) => {
      const rq = http.request(
        {
          host: LOOPBACK_HOST,
          port,
          method: 'POST',
          path: '/api/adapt-text',
          headers: { host: 'evil.com' }, // вредный DNS-rebinding Host
        },
        (r) => {
          r.resume();
          r.on('end', () => res(r.statusCode ?? 0));
        },
      );
      rq.on('error', rej);
      rq.end(JSON.stringify({ content: '# A\n\nx\n' }));
    });
    expect(status).toBe(403);
    expect(llm.users).toEqual([]);
    await s.close();
  });
});

describe('GET /api/adapt-text — polling live job', () => {
  it('adapting отдаёт растущий done/total, затем ready', async () => {
    const home = freshHome('h-progress');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    // Gateway отпускается вручную по одному вызову → видим промежуточный done.
    const gates: (() => void)[] = [];
    const waiters: (() => void)[] = [];
    const slow: LlmFetch = async () => {
      await new Promise<void>((res) => {
        gates.push(res);
        waiters.push(() => res());
      });
      return okLlm(`фрагмент ${gates.length}`);
    };
    const s = await start({ home, llmFetch: slow });
    const first = await s.post('/api/adapt-text', jsonBody('# A\n\na\n\n## B\n\nb\n'));
    expect(first.status).toBe(202);
    const jobId = first.json.jobId as string;
    expect(first.json).toEqual({ jobId, done: 0, total: 2 });

    await new Promise((res) => setTimeout(res, 10)); // job дошёл до первого gate
    waiters.shift()!(); // отпустить 1-ю секцию
    const deadline = Date.now() + 2_000;
    let sawOne = false;
    while (Date.now() < deadline && !sawOne) {
      const r = await s.get(`/api/adapt-text?job=${jobId}`);
      expect(r.status).toBe(200);
      if (r.json.status === 'adapting') {
        expect(r.json.total).toBe(2);
        sawOne = (r.json.done as number) >= 1;
      }
      await new Promise((res) => setTimeout(res, 5));
    }
    expect(sawOne).toBe(true); // done=1 после первой секции

    waiters.shift()!(); // отпустить 2-ю секцию
    const ready = await pollJob(s, jobId, 'ready');
    expect(ready.content).toContain('# A');
    expect(ready.content).toContain('## B');
    await s.close();
  });
});
