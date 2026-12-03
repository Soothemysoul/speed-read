import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer, readRecent, LOOPBACK_HOST } from './app.ts';
import type { LlmFetch, LlmRequestInit, LlmResponseLike } from './llm.ts';

/**
 * План 4 T3: GET /api/adapted — ленивый старт job, polling-прогресс,
 * дисковый кэш, 503 без конфига. Gateway — fake fetch (сеть в тестах
 * запрещена), home — реальный fs в mkdtemp (как в app.test.ts).
 */

let tmp: string;
let webRoot: string;
let docDir: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-adapted-'));
  webRoot = path.join(tmp, 'web');
  docDir = path.join(tmp, 'docs');
  fs.mkdirSync(webRoot, { recursive: true });
  fs.mkdirSync(docDir, { recursive: true });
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

function writeConfig(home: string, llm: Record<string, unknown> | null): void {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(llm === null ? {} : { llm }));
}

function writeDoc(name: string, body: string): string {
  const p = path.join(docDir, name);
  fs.writeFileSync(p, body);
  return p;
}

// ── fake gateway ─────────────────────────────────────────────────────────────

function okLlm(text: string): LlmResponseLike {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: text } }] }),
  };
}

/**
 * Возвращает «[#n] <последние 20 символов user-сообщения>» по порядку вызовов;
 * пишет, что видел: systems — единственное системное сообщение каждого вызова,
 * contexts — абзац «Контекст предыдущего фрагмента…» внутри него (со 2-го
 * чанка), users — последнее (user) сообщение каждого вызова.
 */
function recordingLlm(): {
  fetch: LlmFetch;
  users: string[];
  systems: string[];
  contexts: string[];
  auth: (string | undefined)[];
} {
  const users: string[] = [];
  const systems: string[] = [];
  const contexts: string[] = [];
  const auth: (string | undefined)[] = [];
  const fetch: LlmFetch = async (_url: string, init: LlmRequestInit) => {
    const body = JSON.parse(init.body) as { messages: { role: string; content: string }[] };
    const systemsHere = body.messages.filter((m) => m.role === 'system');
    if (systemsHere.length !== 1 || body.messages[0]?.role !== 'system') {
      throw new Error('LiteLLM-совместимость: требуется ровно одно system-сообщение в начале');
    }
    const sys = systemsHere[0]!.content;
    systems.push(sys);
    const ctxAt = sys.indexOf('Контекст предыдущего фрагмента');
    if (ctxAt >= 0) contexts.push(sys.slice(ctxAt));
    const user = body.messages.at(-1)!;
    users.push(user.content);
    auth.push(init.headers.authorization);
    return okLlm(`[#${users.length}] ${user.content.slice(-20)}`);
  };
  return { fetch, users, systems, contexts, auth };
}

/** Никогда не отвечает, но честно abort'ится по сигналу — как node:fetch. */
const hangLlm: LlmFetch = (_url, init) =>
  new Promise<LlmResponseLike>((_res, rej) => {
    init.signal.addEventListener('abort', () => {
      rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  });

// ── harness ──────────────────────────────────────────────────────────────────

interface Started {
  base: string;
  close(): Promise<void>;
  get(p: string): Promise<{ status: number; json: Record<string, unknown> }>;
}

async function start(opts: { home: string; llmFetch?: LlmFetch; env?: NodeJS.ProcessEnv }): Promise<Started> {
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
  return {
    base,
    close: () => new Promise<void>((res) => server.close(() => res())),
    get: async (apiPath: string) => {
      const r = await fetch(`${base}${apiPath}`);
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    },
  };
}

const url = (p: string): string => `/api/adapted?path=${encodeURIComponent(p)}`;

/** Дождааться конца job'а тем же polling'ом, что и UI (202 → 200/500). */
async function pollUntil(
  s: Started,
  docPath: string,
  status: number,
  budgetMs = 5_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const r = await s.get(url(docPath));
    if (r.status === status) return r.json;
    if (r.status !== 202) throw new Error(`poll: unexpected ${r.status} ${JSON.stringify(r.json)}`);
    if (Date.now() > deadline) throw new Error('poll: budget exhausted');
    await new Promise((res) => setTimeout(res, 10));
  }
}

// ── тесты ────────────────────────────────────────────────────────────────────

describe('GET /api/adapted — отказы и валидация', () => {
  it('503 no_llm_config без config.llm (валидный путь, живой запрос)', async () => {
    const home = freshHome('h-noconfig');
    const doc = writeDoc('a1.md', '# A\n\naaa\n');
    const s = await start({ home });
    const r = await s.get(url(doc));
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ error: 'no_llm_config' });
    await s.close();
  });

  it('битый путь отбивается ДО конфига: 400 not_abs / 400 ext / 404 missing', async () => {
    const home = freshHome('h-badpath'); // config.json нет намеренно
    const s = await start({ home });
    expect(await s.get('/api/adapted?path=README.md')).toEqual({ status: 400, json: { error: 'not_abs' } });
    const exe = writeDoc('evil.exe', 'MZ');
    expect(await s.get(url(exe))).toEqual({ status: 400, json: { error: 'ext' } });
    const gone = path.join(docDir, 'gone.md');
    expect(await s.get(url(gone))).toEqual({ status: 404, json: { error: 'missing' } });
    await s.close();
  });

  it('PUT/POST на /api/adapted — 405 (GET-контракт)', async () => {
    const home = freshHome('h-method');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm' });
    const s = await start({ home });
    const r = await fetch(`${s.base}/api/adapted?path=C:\\x.md`, { method: 'POST' });
    expect(r.status).toBe(405);
    await s.close();
  });
});

describe('GET /api/adapted — ленивый job и кэш', () => {
  it('полный цикл: 202 с jobId/прогрессом → 200 content; LLM дёргается 1 раз на секцию', async () => {
    const home = freshHome('h-happy');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('happy.md', '# A\n\naaa\n\n## B\n\nbbb\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });

    const first = await s.get(url(doc));
    expect(first.status).toBe(202);
    expect(first.json).toEqual({
      jobId: 'adapt-1',
      status: 'adapting',
      doneSections: expect.any(Number),
      totalSections: 2,
    });

    const done = await pollUntil(s, doc, 200);
    expect(typeof done.content).toBe('string');
    const content = done.content as string;
    // заголовки канонические, тела — пересказанные; порядок секций сохранён
    expect(content).toContain('# A\n\n');
    expect(content).toContain('## B\n\n');
    expect(content.indexOf('# A')).toBeLessThan(content.indexOf('## B'));
    // 1-й чанк — путь-база (канонический realpath документа) + тело, без контекста
    expect(llm.users[0]!.startsWith('Путь-база для ссылок на оригинал: ')).toBe(true);
    expect(llm.users[0]!.endsWith('\n\naaa')).toBe(true);
    expect(llm.users[1]).toContain('bbb');
    expect(llm.systems.every((x) => x.includes('Перепиши технический markdown'))).toBe(true);
    // per-section кэш (приёмка 2026-11-14): job'ы эндпоинтов адаптируют секции
    // НЕЗАВИСИМО — контекст предыдущего куска не отправляется, иначе хеш-ключ
    // одной секции был бы ложью (правка любой секции инвалидировала бы все
    // последующие). Trade-off «плавность стыков vs инкрементальность» — spec §12.
    expect(llm.contexts).toEqual([]);
    expect(llm.auth).toEqual(['Bearer sk-test', 'Bearer sk-test']);

    // disk cache: home/adapt/<hash>.md лежит, повторный GET — 200 без новых вызовов
    const cacheDir = path.join(home, 'adapt');
    const docFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.md'));
    expect(docFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(cacheDir, docFiles[0]!), 'utf8')).toBe(content);
    // per-section слой: по файлу на каждую секцию (ради инкрементальной переадаптации)
    expect(fs.readdirSync(path.join(cacheDir, 'sections'))).toHaveLength(2);
    const again = await s.get(url(doc));
    expect(again.status).toBe(200);
    expect(again.json.content).toBe(content);
    expect(llm.users).toHaveLength(2);
    await s.close();
  });

  it('фейк gateway выдумывает заголовок секции → в ответе ровно один канонический заголовок + тело', async () => {
    const home = freshHome('h-fake-heading');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('fakehead.md', '# A\n\naaa\n\n## B\n\nbbb\n');
    let n = 0;
    const fake: LlmFetch = async () => okLlm(`# Выдуманное\n\nтело ${n += 1}`);
    const s = await start({ home, llmFetch: fake });
    const done = await pollUntil(s, doc, 200);
    expect(done.content).toBe('# A\n\nтело 1\n\n## B\n\nтело 2\n');
    const headings = (done.content as string).match(/^#{1,6} .*$/gm) ?? [];
    expect(headings).toEqual(['# A', '## B']); // ни дублей, ни выдуманных
    await s.close();
  });

  it('кэш-хит со 2-го вызова переживает рестарт сервера (новый job-store, 0 вызовов LLM)', async () => {
    const home = freshHome('h-restart');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('restart.md', '# A\n\nraz\n');
    const llm1 = recordingLlm();
    const s1 = await start({ home, llmFetch: llm1.fetch });
    const c1 = (await pollUntil(s1, doc, 200)).content;
    await s1.close();

    const llm2 = recordingLlm();
    const s2 = await start({ home, llmFetch: llm2.fetch });
    const r = await s2.get(url(doc));
    expect(r.status).toBe(200);
    expect(r.json.content).toBe(c1);
    expect(llm2.users).toEqual([]); // ни одного запроса к gateway
    await s2.close();
  });

  it('параллельные GET одного пути — один job и не более N вызовов LLM', async () => {
    const home = freshHome('h-parallel');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('par.md', '# A\n\na\n\n## B\n\nb\n\n### C\n\nc\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    const [r1, r2, r3] = await Promise.all([s.get(url(doc)), s.get(url(doc)), s.get(url(doc))]);
    for (const r of [r1, r2, r3]) {
      expect([202, 200]).toContain(r.status);
    }
    const adapting = [r1, r2, r3].filter((r) => r.status === 202);
    for (const r of adapting) expect(r.json.jobId).toBe('adapt-1');
    await pollUntil(s, doc, 200);
    expect(llm.users).toHaveLength(3); // ровно по чанку, не 3×3
    await s.close();
  });

  it('инвала нет, но есть mtime: правка файла → новый job, а не старый кэш', async () => {
    const home = freshHome('h-mtime');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('mtime.md', '# A\n\nстарое\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    await pollUntil(s, doc, 200);
    expect(llm.users).toHaveLength(1);

    fs.writeFileSync(doc, '# A\n\nновое\n');
    const t = (Date.now() + 5_000) / 1000; // mtime вперёд — точно другой ключ
    fs.utimesSync(doc, t, t);
    const first = await s.get(url(doc));
    expect(first.status).toBe(202);
    expect(first.json.totalSections).toBe(1);
    expect((await pollUntil(s, doc, 200)).content).toContain('новое');
    expect(llm.users).toHaveLength(2); // тело секции изменилось → мисс, как и раньше
    const adaptDir = path.join(home, 'adapt');
    expect(fs.readdirSync(adaptDir).filter((f) => f.endsWith('.md'))).toHaveLength(2); // старый doc-кэш цел
    expect(fs.readdirSync(path.join(adaptDir, 'sections'))).toHaveLength(2); // два разных тела — два ключа
    await s.close();
  });

  it('timeout → error-job: GET отвечает 500 adapt_failed с причиной', async () => {
    const home = freshHome('h-timeout');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1', timeoutMs: 20 });
    const doc = writeDoc('slow.md', '# A\n\nмедленно\n');
    const s = await start({ home, llmFetch: hangLlm });
    const first = await s.get(url(doc));
    expect(first.status).toBe(202);
    const fail = await pollUntil(s, doc, 500);
    expect(fail.error).toBe('adapt_failed');
    expect(String(fail.detail)).toContain('timeout');
    // error-statum стабилен: повторный GET — тот же 500, новых вызовов нет
    const again = await s.get(url(doc));
    expect(again.status).toBe(500);
    await s.close();
  });

  it('после таймаута только явный POST запускает новую попытку с тем же файлом', async () => {
    const home = freshHome('h-retry');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1', timeoutMs: 40 });
    const doc = writeDoc('retry.md', '# A\n\nисходник\n');
    let attempts = 0;
    const s = await start({
      home,
      llmFetch: (endpoint, init) => {
        attempts++;
        return attempts === 1 ? hangLlm(endpoint, init) : Promise.resolve(okLlm('готово'));
      },
    });
    try {
      const first = await s.get(url(doc));
      expect(first.status).toBe(202);
      expect((await pollUntil(s, doc, 500)).detail).toContain('timeout');
      expect((await s.get(url(doc))).status).toBe(500);
      expect(attempts).toBe(1);

      const retryUrl = `${s.base}/api/adapted/retry?path=${encodeURIComponent(doc)}`;
      const retry = await fetch(retryUrl, { method: 'POST' });
      expect(retry.status).toBe(202);
      const next = await retry.json() as Record<string, unknown>;
      expect(next.jobId).toEqual(expect.any(String));
      expect(next.jobId).not.toBe(first.json.jobId);
      expect((await pollUntil(s, doc, 200)).content).toContain('готово');
      expect((await fetch(retryUrl, { method: 'POST' })).status).toBe(200);
      expect(attempts).toBe(2);
    } finally {
      await s.close();
    }
  });

  it('пустой документ — 200 content:"" без единого вызова LLM', async () => {
    const home = freshHome('h-empty');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('empty.md', '\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    const r = await s.get(url(doc));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ content: '' });
    expect(llm.users).toEqual([]);
    await s.close();
  });

  it('SR_LLM_KEY не задан → запрос без Authorization (локальный gateway)', async () => {
    const home = freshHome('h-nokey');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('nokey.md', '# A\n\na\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch, env: {} });
    await pollUntil(s, doc, 200);
    expect(llm.auth).toEqual([undefined]);
    await s.close();
  });

  it('/api/adapted не трогает recent.json (polling не поднимает файл в «Недавних»)', async () => {
    const home = freshHome('h-recent');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('rec.md', '# A\n\na\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    await pollUntil(s, doc, 200);
    await s.get(url(doc));
    expect(readRecent(home)).toEqual([]);
    await s.close();
  });
});

// ── инкрементальность (приёмка 2026-11-14): правка секции ≠ переадаптация документа ─

describe('GET /api/adapted — per-section кэш: переадаптация только изменённых секций', () => {
  it('правка одной секции файла (новый mtime) → ровно 1 LLM-вызов, прочие куски из кэша, порядок и заголовки сохранены', async () => {
    const home = freshHome('h-incremental');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('inc.md', '# A\n\naaa\n\n## B\n\nbbb\n\n### C\n\nccc\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    const v1 = (await pollUntil(s, doc, 200)).content as string;
    expect(llm.users).toHaveLength(3);

    fs.writeFileSync(doc, '# A\n\naaa\n\n## B\n\nbbb-изменено\n\n### C\n\nccc\n');
    const t = (Date.now() + 5_000) / 1000; // mtime вперёд → doc-ключ другой, job обязателен
    fs.utimesSync(doc, t, t);

    const started = await s.get(url(doc));
    expect(started.status).toBe(202);
    expect(started.json.totalSections).toBe(3);
    const v2 = (await pollUntil(s, doc, 200)).content as string;
    expect(llm.users).toHaveLength(4); // ровно одна переадаптированная секция
    expect((v2.match(/^#{1,6} .*$/gm) ?? [])).toEqual(['# A', '## B', '### C']);
    expect(v2).toContain('bbb-изменено');
    // куски неменявшихся секций — байт-в-байт из section-кэша
    expect(v2.slice(v2.indexOf('# A'), v2.indexOf('## B'))).toBe(v1.slice(v1.indexOf('# A'), v1.indexOf('## B')));
    expect(v2.slice(v2.indexOf('### C'))).toBe(v1.slice(v1.indexOf('### C')));
    const adaptDir = path.join(home, 'adapt');
    expect(fs.readdirSync(adaptDir).filter((f) => f.endsWith('.md'))).toHaveLength(2); // doc-кэш: старый файл цел
    expect(fs.readdirSync(path.join(adaptDir, 'sections'))).toHaveLength(4); // 3 прежних ключа + 1 новый

    // не регресс: неизменённый контент → doc-кэш hit, gateway молчит
    const again = await s.get(url(doc));
    expect(again.status).toBe(200);
    expect(again.json.content).toBe(v2);
    expect(llm.users).toHaveLength(4);
    await s.close();
  });

  it('смена модели → section-ключи тоже промахиваются: полная переадаптация, новый doc-файл', async () => {
    const home = freshHome('h-inc-model');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('incmodel.md', '# A\n\naaa\n\n## B\n\nbbb\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    await pollUntil(s, doc, 200);
    expect(llm.users).toHaveLength(2);

    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm2' }); // файл и mtime целые
    await pollUntil(s, doc, 200);
    expect(llm.users).toHaveLength(4); // model входит в ключ секции
    expect(fs.readdirSync(path.join(home, 'adapt', 'sections'))).toHaveLength(4);
    await s.close();
  });

  it('удаление sections/ → doc-кэш не затронут; после правки — деградация в полный прогон без ошибки', async () => {
    const home = freshHome('h-inc-deleted');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1' });
    const doc = writeDoc('incdel.md', '# A\n\naaa\n\n## B\n\nbbb\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch });
    const v1 = (await pollUntil(s, doc, 200)).content as string;

    fs.rmSync(path.join(home, 'adapt', 'sections'), { recursive: true, force: true });
    const hit = await s.get(url(doc)); // doc-кэш живёт своим файлом
    expect(hit.status).toBe(200);
    expect(hit.json.content).toBe(v1);
    expect(llm.users).toHaveLength(2);

    fs.writeFileSync(doc, '# A\n\naaa\n\n## B\n\nccc\n');
    const t = (Date.now() + 5_000) / 1000;
    fs.utimesSync(doc, t, t);
    const v2 = (await pollUntil(s, doc, 200)).content as string; // sections-кэша нет → обе секции заново
    expect(llm.users).toHaveLength(4);
    expect((v2.match(/^#{1,6} .*$/gm) ?? [])).toEqual(['# A', '## B']);
    await s.close();
  });
});

// ── llm.keyCommand: ключ от gateway получается запуском команды на каждый job ─

describe('GET /api/adapted — llm.keyCommand (ключ per-job, не с диска)', () => {
  /** «python helper» из паттерна машины: node -e вместо python, суть та же. */
  const keyCommand = (script: string, timeoutMs?: number) => ({
    program: process.execPath,
    args: ['-e', script],
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

  it('env пуст, keyCommand отдаёт sk-… → gateway видит Authorization: Bearer sk-…', async () => {
    const home = freshHome('h-keycmd');
    writeConfig(home, {
      baseUrl: 'https://gw/v1',
      model: 'm1',
      keyCommand: keyCommand('process.stdout.write("sk-cmd-key\\n")'),
    });
    const doc = writeDoc('keycmd.md', '# A\n\naaa\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch, env: {} });
    await pollUntil(s, doc, 200);
    expect(llm.auth).toEqual(['Bearer sk-cmd-key']);
    await s.close();
  });

  it('SR_LLM_KEY задан → keyCommand НЕ запускается (старшинство env)', async () => {
    const home = freshHome('h-keycmd-env');
    writeConfig(home, {
      baseUrl: 'https://gw/v1',
      model: 'm1',
      keyCommand: keyCommand('process.stderr.write("must-not-run"); process.exit(9)'),
    });
    const doc = writeDoc('keycmdenv.md', '# A\n\naaa\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch }); // env: SR_LLM_KEY=sk-test
    await pollUntil(s, doc, 200);
    expect(llm.auth).toEqual(['Bearer sk-test']);
    await s.close();
  });

  it('keyCommand падает → 500 adapt_failed «не удалось получить ключ (keyCommand)», секрет наружу не течёт', async () => {
    const home = freshHome('h-keycmd-fail');
    writeConfig(home, {
      baseUrl: 'https://gw/v1',
      model: 'm1',
      keyCommand: keyCommand('process.stdout.write("sk-leak-me"); process.exit(2)'),
    });
    const doc = writeDoc('keycmdfail.md', '# A\n\naaa\n');
    const llm = recordingLlm();
    const s = await start({ home, llmFetch: llm.fetch, env: {} });
    const first = await s.get(url(doc));
    expect(first.status).toBe(202); // job стартовал, ключ резолвится в фоне
    const fail = await pollUntil(s, doc, 500);
    expect(fail.error).toBe('adapt_failed');
    expect(String(fail.detail)).toContain('не удалось получить ключ (keyCommand)');
    expect(String(fail.detail)).not.toContain('sk-leak-me');
    expect(llm.users).toEqual([]); // gateway не дёргался без ключа
    await s.close();
  });

  it('keyCommand отдаёт пустой stdout → 500 с той же плашкой (no_key)', async () => {
    const home = freshHome('h-keycmd-empty');
    writeConfig(home, { baseUrl: 'https://gw/v1', model: 'm1', keyCommand: keyCommand('process.stdout.write("")') });
    const doc = writeDoc('keycmdempty.md', '# A\n\naaa\n');
    const s = await start({ home, llmFetch: recordingLlm().fetch, env: {} });
    await s.get(url(doc));
    const fail = await pollUntil(s, doc, 500);
    expect(String(fail.detail)).toContain('не удалось получить ключ');
    await s.close();
  });
});
