import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer, LOOPBACK_HOST } from './app.ts';
import { fetchModelList } from './models.ts';
import type { LlmFetch, LlmRequestInit, LlmResponseLike } from './llm.ts';

/**
 * Spec §12.3: GET /api/adapt/models (прокси gateway-списка с фильтром и
 * кэшем) + POST /api/adapt/model (переключение модели в config.json без
 * рестарта). Gateway — fake fetch (сеть в тестах запрещена), home — реальный
 * fs в mkdtemp (как в adapted.test.ts).
 */

let tmp: string;
let webRoot: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-models-'));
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

// ── fake gateway: один транспорт на /models и /chat/completions ─────────────

interface FakeGateway {
  fetch: LlmFetch;
  /** body.chat/completions-запросов (JSON) по порядку. */
  chatBodies: { model: string }[];
  /** все url'ы, которые дёргал gateway. */
  urls: string[];
  /** последний authorization на /models. */
  modelsAuth: (string | undefined)[];
}

function gateway(listBody: unknown): FakeGateway {
  const urls: string[] = [];
  const chatBodies: { model: string }[] = [];
  const modelsAuth: (string | undefined)[] = [];
  const fetch: LlmFetch = async (url: string, init: LlmRequestInit) => {
    urls.push(url);
    if (url.endsWith('/models')) {
      modelsAuth.push(init.headers.authorization);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(listBody),
      } satisfies LlmResponseLike;
    }
    chatBodies.push(JSON.parse(init.body) as { model: string });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'пересказ' } }] }),
    } satisfies LlmResponseLike;
  };
  return { fetch, chatBodies, urls, modelsAuth };
}

// ── harness ──────────────────────────────────────────────────────────────────

interface Started {
  base: string;
  close(): Promise<void>;
  get(apiPath: string): Promise<{ status: number; json: Record<string, unknown> }>;
  post(apiPath: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }>;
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
  const jsonOf = async (r: Response) => ({
    status: r.status,
    json: (await r.json()) as Record<string, unknown>,
  });
  return {
    base,
    close: () => new Promise<void>((res) => server.close(() => res())),
    get: async (apiPath: string) => jsonOf(await fetch(`${base}${apiPath}`)),
    post: async (apiPath: string, body: unknown) =>
      jsonOf(
        await fetch(`${base}${apiPath}`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      ),
  };
}

// ── GET /api/adapt/models ────────────────────────────────────────────────────

describe('GET /api/adapt/models', () => {
  it('happy: прокси /models с Authorization, фильтр модальностей, current из config', async () => {
    const home = freshHome('m-happy');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ llm: { baseUrl: 'https://gw.example/v1/', model: 'qwen-max' } }),
    );
    const gw = gateway({
      data: [
        { id: 'qwen-max' },
        { id: 'gpt-image-1' }, // image — вне списка
        { id: 'minimax-TTS-2' }, // tts (регистронезависимо)
        { id: 'Whisper-Large' }, // whisper
        { id: 'text-embed-3' }, // embed
        { id: '   ' }, // пустой (после trim)
        { id: 'llama-70b-instruct' },
        { id: 42 }, // не-строка — пропускаем, не топим список
      ],
    });
    const s = await start({ home, llmFetch: gw.fetch });
    const r = await s.get('/api/adapt/models');
    expect(r.status).toBe(200);
    expect(r.json.models).toEqual(['qwen-max', 'llama-70b-instruct']);
    expect(r.json.current).toBe('qwen-max');
    // baseUrl с хвостовым слешем → ровно один GET {base}/models с Bearer-ключом.
    expect(gw.urls).toEqual(['https://gw.example/v1/models']);
    expect(gw.modelsAuth).toEqual(['Bearer sk-test']);
    await s.close();
  });

  it('кэш 10 мин: второй GET не дёргает gateway, current перечитывается из config', async () => {
    const home = freshHome('m-cache');
    const cfgFile = path.join(home, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ llm: { baseUrl: 'https://gw.example/v1', model: 'one' } }),
    );
    const gw = gateway({ data: [{ id: 'one' }, { id: 'two' }] });
    const s = await start({ home, llmFetch: gw.fetch });
    expect((await s.get('/api/adapt/models')).json.current).toBe('one');
    // сменили модель в конфиге руками → cache-hit по списку, но current свежий
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ llm: { baseUrl: 'https://gw.example/v1', model: 'two' } }),
    );
    const r2 = await s.get('/api/adapt/models');
    expect(r2.json.models).toEqual(['one', 'two']);
    expect(r2.json.current).toBe('two');
    expect(gw.urls.filter((u) => u.endsWith('/models')).length).toBe(1);
    await s.close();
  });

  it('503 no_llm_config без конфигa (POST /model битого конфига тоже 500-ветка, ниже)', async () => {
    const home = freshHome('m-noconfig');
    const gw = gateway({ data: [] });
    const s = await start({ home, llmFetch: gw.fetch });
    expect(await s.get('/api/adapt/models')).toEqual({ status: 503, json: { error: 'no_llm_config' } });
    expect(gw.urls).toEqual([]); // до gateway не доходим
    await s.close();
  });

  it('502 gateway: HTTP-ошибка, сеть и bad-shape', async () => {
    const home = freshHome('m-errs');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ llm: { baseUrl: 'https://gw/v1', model: 'm' } }),
    );
    const httpFail: LlmFetch = async () => ({
      ok: false,
      status: 502,
      text: async () => 'upstream blew up',
    });
    const netFail: LlmFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const badShape: LlmFetch = async () => ({ ok: true, status: 200, text: async () => '{"oops":1}' });
    const hang: LlmFetch = (_url, init) =>
      new Promise<LlmResponseLike>((_res, rej) => {
        init.signal.addEventListener('abort', () => {
          rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    for (const [fetchImpl, needle] of [
      [httpFail, 'gateway вернул 502'],
      [netFail, 'ECONNREFUSED'],
      [badShape, 'нет массива data'],
    ] as [LlmFetch, string][]) {
      const s = await start({ home, llmFetch: fetchImpl });
      const r = await s.get('/api/adapt/models');
      expect(r.status).toBe(502);
      expect(r.json.error).toBe('gateway');
      expect(String(r.json.detail)).toContain(needle);
      await s.close();
    }
    // timeout — напрямую fetchModelList: 15 с на тест никто не ждёт, контракт — abort по сигналу
    const profile = { baseUrl: 'https://gw/v1', listPath: '/models', auth: 'bearer' as const };
    const t = await fetchModelList({ profile, key: '', llmFetch: hang, timeoutMs: 10 });
    expect(t.ok).toBe(false);
    if (!t.ok) expect(t.detail).toContain('не ответил за 10 мс');
  });

  it('502 detail (M2): baseUrl с токеном в пути → хост без токена; эхо тела gateway редактировано', async () => {
    const home = freshHome('m-sanitize');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ llm: { baseUrl: 'https://gw.example/v1/sk-SECRET-abc', model: 'm' } }),
    );
    // HTTP-ошибка: многие gateway шлют назад полученный Authorization — наружу он не едет.
    const echoFail: LlmFetch = async () => ({
      ok: false,
      status: 502,
      text: async () => 'upstream rejected Authorization: Bearer GATEWAY-ECHO-SECRET-999',
    });
    const s = await start({ home, llmFetch: echoFail });
    const r = await s.get('/api/adapt/models');
    expect(r.status).toBe(502);
    const text = JSON.stringify(r.json);
    expect(text).not.toContain('GATEWAY-ECHO-SECRET-999');
    expect(text).not.toContain('sk-SECRET-abc');
    expect(String(r.json.detail)).toContain('gateway вернул 502');
    await s.close();

    // timeout: «gateway <baseUrl> не ответил» — полный URL (с токеном) запрещён, хост — ок.
    const hang: LlmFetch = (_url, init) =>
      new Promise<LlmResponseLike>((_res, rej) => {
        init.signal.addEventListener('abort', () => {
          rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    const profile = { baseUrl: 'https://gw.example/v1/sk-SECRET-abc', listPath: '/models', auth: 'bearer' as const };
    const t = await fetchModelList({ profile, key: '', llmFetch: hang, timeoutMs: 10 });
    expect(t.ok).toBe(false);
    if (!t.ok) {
      expect(t.detail).toContain('не ответил за 10 мс');
      expect(t.detail).toContain('gw.example');
      expect(t.detail).not.toContain('sk-SECRET-abc');
    }
  });

  it('POST на /api/adapt/models — 405 (GET-контракт)', async () => {
    const home = freshHome('m-method');
    const s = await start({ home });
    const r = await fetch(`${s.base}/api/adapt/models`, { method: 'POST', body: '{}' });
    expect(r.status).toBe(405);
    await s.close();
  });
});

// ── POST /api/adapt/model ────────────────────────────────────────────────────

describe('POST /api/adapt/model', () => {
  it('round-trip: model меняется, прочие поля config.json сохранены', async () => {
    const home = freshHome('p-roundtrip');
    const cfgFile = path.join(home, 'config.json');
    const original = {
      llm: {
        baseUrl: 'https://gw.example/v1',
        model: 'old-model',
        timeoutMs: 45000,
        ca: '~/corp-ca.pem',
        insecure: true,
        keyCommand: { program: 'C:\\tools\\key.exe', args: ['--print'], timeoutMs: 5000 },
      },
      someFutureField: { keep: 'me' },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(original));
    const s = await start({ home });
    const r = await s.post('/api/adapt/model', { model: ' new-model ' });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, model: 'new-model' }); // trim при записи
    expect(JSON.parse(fs.readFileSync(cfgFile, 'utf8'))).toEqual({
      ...original,
      llm: { ...original.llm, model: 'new-model' },
    });
    await s.close();
  });

  it('битый config → 500 {error:config}, файл не тронут; нет файла → 500, не создаёт', async () => {
    const home = freshHome('p-broken');
    const cfgFile = path.join(home, 'config.json');
    fs.writeFileSync(cfgFile, '{"llm": oops');
    const s = await start({ home });
    expect(await s.post('/api/adapt/model', { model: 'm' })).toEqual({
      status: 500,
      json: { error: 'config' },
    });
    expect(fs.readFileSync(cfgFile, 'utf8')).toBe('{"llm": oops');
    await s.close();

    const home2 = freshHome('p-nofile');
    const s2 = await start({ home: home2 });
    expect(await s2.post('/api/adapt/model', { model: 'm' })).toEqual({
      status: 500,
      json: { error: 'config' },
    });
    expect(fs.existsSync(path.join(home2, 'config.json'))).toBe(false);
    await s2.close();
  });

  it('валидация: пусто/длина/контрольные/«..»/не-строка → 400, файл не тронут; сверка со списком не нужна', async () => {
    const home = freshHome('p-invalid');
    const cfgFile = path.join(home, 'config.json');
    const written = JSON.stringify({ llm: { baseUrl: 'https://gw/v1', model: 'keep' } });
    fs.writeFileSync(cfgFile, written);
    const s = await start({ home });
    for (const bad of [
      '',
      '   ',
      'a\nb', // \n — контрольный, даже в середине
      'x\tz',
      'a'.repeat(121), // > 120
      '../evil', // «..» — path-подобный токен
      'a..b',
      42,
      null,
      { nested: 1 },
    ]) {
      const r = await s.post('/api/adapt/model', { model: bad });
      expect(r.status, `model=${JSON.stringify(bad)}`).toBe(400);
      expect(r.json).toEqual({ error: 'bad_model' });
    }
    // тело не-JSON / не-объект / нет поля model
    expect((await fetch(`${s.base}/api/adapt/model`, { method: 'POST', body: '{' })).status).toBe(400);
    expect(
      (await fetch(`${s.base}/api/adapt/model`, { method: 'POST', body: '[1]' })).status,
    ).toBe(400);
    expect(fs.readFileSync(cfgFile, 'utf8')).toBe(written);
    await s.close();
  });

  it('GET на /api/adapt/model — 405', async () => {
    const home = freshHome('p-method');
    const s = await start({ home });
    expect((await s.get('/api/adapt/model')).status).toBe(405);
    await s.close();
  });
});

// ── применение без рестарта (lazy config per job) ────────────────────────────

// ── config v2: профили в endpoints (spec §12.3/§12.5) ───────────────────────

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

/** fake gateway по префиксу baseUrl; пишет все вызовы в calls. */
function multiGateway(lists: Record<string, string[]>): { fetch: LlmFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: LlmFetch = async (url: string, init: LlmRequestInit) => {
    calls.push({ url, method: init.method, headers: init.headers });
    for (const [prefix, ids] of Object.entries(lists)) {
      if (url.startsWith(prefix)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: ids.map((id) => ({ id })) }),
        } satisfies LlmResponseLike;
      }
    }
    return { ok: false, status: 404, text: async () => 'unknown' };
  };
  return { fetch, calls };
}

describe('GET /api/adapt/models — профили v2', () => {
  it('витрина профилей + models только активного; anthropic x-api-key; список listPath:null-профиля не дёргается', async () => {
    const home = freshHome('v2-showcase');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        llm: {
          active: 'claude',
          profiles: [
            { id: 'litra', baseUrl: 'https://gw.example/v1', model: 'qwen-max' },
            {
              id: 'claude',
              name: 'Claude',
              style: 'anthropic',
              baseUrl: 'https://api.anthropic.com/v1',
              model: 'claude-sonnet-4-5',
              key: { from: 'env', value: 'ANTHROPIC_API_KEY' },
            },
            { id: 'local', baseUrl: 'http://localhost:1234/v1', model: 'llama', listPath: null },
          ],
        },
      }),
    );
    const gw = multiGateway({ 'https://api.anthropic.com/v1': ['claude-sonnet-4-5'] });
    const s = await start({ home, llmFetch: gw.fetch, env: { ANTHROPIC_API_KEY: 'sk-ant-env' } });
    const r = await s.get('/api/adapt/models');
    expect(r.status).toBe(200);
    expect(r.json.active).toBe('claude');
    expect(r.json.current).toBe('claude-sonnet-4-5');
    expect(r.json.models).toEqual(['claude-sonnet-4-5']);
    expect(r.json.profiles).toEqual([
      { id: 'litra', style: 'openai', host: 'gw.example', model: 'qwen-max', listPathAvailable: true },
      { id: 'claude', name: 'Claude', style: 'anthropic', host: 'api.anthropic.com', model: 'claude-sonnet-4-5', listPathAvailable: true },
      { id: 'local', style: 'openai', host: 'localhost:1234', model: 'llama', listPathAvailable: false },
    ]);
    // активный anthropic-профиль: GET /v1/models с x-api-key + anthropic-version
    const list = gw.calls.find((c) => c.url === 'https://api.anthropic.com/v1/models');
    expect(list).toBeDefined();
    expect(list!.headers['x-api-key']).toBe('sk-ant-env');
    expect(list!.headers['anthropic-version']).toBe('2023-06-01');
    await s.close();
  });

  it('active c listPath:null → models:null, 200, gateway не дёргается', async () => {
    const home = freshHome('v2-nolist');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        llm: { profiles: [{ id: 'local', baseUrl: 'http://localhost:1234/v1', model: 'llama', listPath: null }] },
      }),
    );
    const gw = multiGateway({});
    const s = await start({ home, llmFetch: gw.fetch });
    const r = await s.get('/api/adapt/models');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      profiles: [{ id: 'local', style: 'openai', host: 'localhost:1234', model: 'llama', listPathAvailable: false }],
      active: 'local',
      models: null,
      current: 'llama',
    });
    expect(gw.calls).toEqual([]);
    await s.close();
  });

  it('switch активного профиля — разные кэши списков (у каждого профиля свой проксированный GET)', async () => {
    const home = freshHome('v2-switch-cache');
    const cfgFile = path.join(home, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        llm: {
          active: 'gw1',
          profiles: [
            { id: 'gw1', baseUrl: 'https://gw1/v1', model: 'a' },
            { id: 'gw2', baseUrl: 'https://gw2/v1', model: 'b' },
          ],
        },
      }),
    );
    const gw = multiGateway({
      'https://gw1/v1/models': ['a1', 'a2'],
      'https://gw2/v1/models': ['b1'],
    });
    const s = await start({ home, llmFetch: gw.fetch });
    const r1 = await s.get('/api/adapt/models');
    expect(r1.json.models).toEqual(['a1', 'a2']); // кэш заполнен для gw1
    // «переключили профиль в конфиге руками» (UI сделает POST-ом /active, не в этой волне)
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        llm: {
          active: 'gw2',
          profiles: [
            { id: 'gw1', baseUrl: 'https://gw1/v1', model: 'a' },
            { id: 'gw2', baseUrl: 'https://gw2/v1', model: 'b' },
          ],
        },
      }),
    );
    const r2 = await s.get('/api/adapt/models');
    expect(r2.json.active).toBe('gw2');
    expect(r2.json.models).toEqual(['b1']); // НЕ gw1-кэш
    expect(gw.calls.map((c) => c.url)).toEqual([
      'https://gw1/v1/models',
      'https://gw2/v1/models',
    ]);
    await s.close();
  });

  it('МАСКИРОВАНИЕ: literal-ключ и headers-секреты не появляются ни в одном ответе', async () => {
    const home = freshHome('v2-mask');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        llm: {
          profiles: [
            {
              id: 'litra',
              baseUrl: 'https://gw/v1',
              model: 'm',
              key: { from: 'literal', value: 'sk-SUPER-SECRET-literal' },
              headers: { 'x-api-secret': 'HEADER-SECRET-42' },
            },
            // url-кейс (M2): токен в ПУТИ baseUrl — маскирование обязано резать до хоста
            { id: 'urltoken', baseUrl: 'https://gw2.example/v1/sk-PATH-TOKEN-999', model: 'u' },
          ],
        },
      }),
    );
    const gw = multiGateway({ 'https://gw/v1/models': ['m'] });
    const s = await start({ home, llmFetch: gw.fetch, env: {} });
    const r = await s.get('/api/adapt/models');
    expect(r.status).toBe(200);
    const text = JSON.stringify(r.json);
    expect(text).not.toContain('sk-SUPER-SECRET-literal');
    expect(text).not.toContain('HEADER-SECRET-42');
    expect(text).not.toContain('sk-PATH-TOKEN-999');
    // профиль с токеном в пути представлен ГОЛЫМ хостом
    const urlProfile = (r.json.profiles as { id: string; host: string }[]).find((p) => p.id === 'urltoken');
    expect(urlProfile).toEqual({ id: 'urltoken', style: 'openai', host: 'gw2.example', model: 'u', listPathAvailable: true });
    // но gateway запрос реально ходит с literal-ключом и заголовками профиля
    const list = gw.calls.find((c) => c.url === 'https://gw/v1/models');
    expect(list!.headers['authorization']).toBe('Bearer sk-SUPER-SECRET-literal');
    expect(list!.headers['x-api-secret']).toBe('HEADER-SECRET-42');
    // job-ответ (500 detail) тоже не протекает: ошибочный POST /model не пишет секрет
    const set = await s.post('/api/adapt/model', { model: 'new-m' });
    expect(JSON.stringify(set.json)).not.toContain('sk-SUPER-SECRET-literal');
    expect(JSON.stringify(set.json)).not.toContain('HEADER-SECRET-42');
    await s.close();
  });
  it('job активного anthropic-профиля: POST /messages, x-api-key, system вне messages, content[] читается', async () => {
    const home = freshHome('v2-job-anthropic');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        llm: {
          profiles: [
            {
              id: 'claude',
              style: 'anthropic',
              baseUrl: 'https://api.anthropic.com/v1',
              model: 'claude-sonnet-4-5',
              key: { from: 'literal', value: 'sk-ant-job' },
            },
          ],
        },
      }),
    );
    const calls: Call[] = [];
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: LlmFetch = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers });
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ content: [{ type: 'text', text: 'пересказ' }] }),
      } satisfies LlmResponseLike;
    };
    const s = await start({ home, llmFetch: fetchImpl, env: {} });
    const post = await s.post('/api/adapt-text', { content: '# A\n\nтекст про альфу\n' });
    expect(post.status).toBe(202);
    for (;;) {
      const p = await s.get(`/api/adapt-text?job=${String(post.json.jobId)}`);
      if (p.json.status === 'ready') {
        expect(p.json.content).toContain('пересказ');
        break;
      }
      if (p.json.status === 'error') throw new Error(`adapt job: ${JSON.stringify(p.json)}`);
    }
    expect(calls[0]!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0]!.headers['x-api-key']).toBe('sk-ant-job');
    expect(calls[0]!.headers['anthropic-version']).toBe('2023-06-01');
    const body = bodies[0]! as { system: string; messages: { role: string }[]; max_tokens: number };
    expect(typeof body.system).toBe('string');
    expect(body.messages.every((m) => m.role !== 'system')).toBe(true);
    expect(body.max_tokens).toBe(8192);
    await s.close();
  });
});

describe('POST /api/adapt/model — профили v2', () => {
  it('profile не указан → правится активный; прочие профили и поля сохранены', async () => {
    const home = freshHome('v2-active-patch');
    const cfgFile = path.join(home, 'config.json');
    const original = {
      llm: {
        active: 'litra',
        profiles: [
          { id: 'litra', baseUrl: 'https://gw1/v1', model: 'old-a', timeoutMs: 30000 },
          { id: 'claude', style: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'keep-b' },
        ],
      },
      other: { keep: true },
    };
    fs.writeFileSync(cfgFile, JSON.stringify(original));
    const s = await start({ home });
    expect(await s.post('/api/adapt/model', { model: 'new-a' })).toEqual({ status: 200, json: { ok: true, model: 'new-a' } });
    const after = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    expect(after.llm.profiles[0].model).toBe('new-a');
    expect(after.llm.profiles[1].model).toBe('keep-b');
    expect(after.other).toEqual({ keep: true });
    await s.close();
  });

  it('profile в теле: правится указанный профиль (не активный); неизвестный → 404 unknown_profile; не-строка → 400 bad_body', async () => {
    const home = freshHome('v2-explicit-profile');
    const cfgFile = path.join(home, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        llm: {
          active: 'litra',
          profiles: [
            { id: 'litra', baseUrl: 'https://gw1/v1', model: 'a' },
            { id: 'claude', style: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'b' },
          ],
        },
      }),
    );
    const s = await start({ home });
    expect(await s.post('/api/adapt/model', { model: 'c', profile: 'claude' })).toEqual({
      status: 200,
      json: { ok: true, model: 'c' },
    });
    let after = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    expect(after.llm.profiles.map((p: { model: string }) => p.model)).toEqual(['a', 'c']);
    expect(after.llm.active).toBe('litra'); // активный НЕ переключается правкой модели

    expect(await s.post('/api/adapt/model', { model: 'x', profile: 'ghost' })).toEqual({
      status: 404,
      json: { error: 'unknown_profile' },
    });
    after = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    expect(after.llm.profiles[0].model).toBe('a'); // 404-ветка файл не трогает

    expect((await s.post('/api/adapt/model', { model: 'x', profile: 42 })).status).toBe(400);
    await s.close();
  });

  it('v1-конфиг: profile default проходит, сторонний profile → 404 (в legacy-конфиге его нет)', async () => {
    const home = freshHome('v2-legacy-post');
    const cfgFile = path.join(home, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ llm: { baseUrl: 'https://gw/v1', model: 'old' } }));
    const s = await start({ home });
    expect((await s.post('/api/adapt/model', { model: 'new', profile: 'default' })).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).llm.model).toBe('new');
    expect(await s.post('/api/adapt/model', { model: 'x', profile: 'litra' })).toEqual({
      status: 404,
      json: { error: 'unknown_profile' },
    });
    await s.close();
  });
});

describe('смена model применяется без рестарта демона', () => {
  it('два job с разными model в config → gateway вызывает каждую', async () => {
    const home = freshHome('lazy');
    const cfgFile = path.join(home, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ llm: { baseUrl: 'https://gw/v1', model: 'model-A' } }),
    );
    const gw = gateway({ data: [] });
    const s = await start({ home, llmFetch: gw.fetch }); // ОДИН сервер на оба job

    const first = await s.post('/api/adapt-text', { content: '# A\n\nтекст про альфу\n' });
    expect(first.status).toBe(202);
    for (;;) {
      const p = await s.get(`/api/adapt-text?job=${String(first.json.jobId)}`);
      if (p.json.status === 'ready') break;
      if (p.json.status === 'error') throw new Error(`adapt job: ${JSON.stringify(p.json)}`);
    }
    expect(gw.chatBodies.at(-1)?.model).toBe('model-A');

    // «переключили модель из UI» — POST /api/adapt/model, без рестарта сервера
    const set = await s.post('/api/adapt/model', { model: 'model-B' });
    expect(set.status).toBe(200);
    expect(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).llm.model).toBe('model-B');

    const second = await s.post('/api/adapt-text', { content: '# B\n\nтекст про бету\n' });
    expect(second.status).toBe(202);
    for (;;) {
      const p = await s.get(`/api/adapt-text?job=${String(second.json.jobId)}`);
      if (p.json.status === 'ready') break;
      if (p.json.status === 'error') throw new Error(`adapt job: ${JSON.stringify(p.json)}`);
    }
    expect(gw.chatBodies.at(-1)?.model).toBe('model-B'); // job перечитал config, а не взял model со старта
    await s.close();
  });
});
