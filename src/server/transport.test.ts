import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createLoopbackCertificate } from '../../test/loopback-certificate.ts';
import { makeServer, LOOPBACK_HOST } from './app.ts';
import { defaultLlmFetch, type LlmFetch, type LlmRequestInit, type LlmResponseLike } from './llm.ts';
import { makeLlmTransportFactory, TRANSPORT_CACHE_CAP, type ProfileTlsSpec } from './transport.ts';

/**
 * Review M1: TLS (ca/insecure) НЕ должен прибиваться стартом демона к
 * активному профилю — транспорт выводится НА ЗАПРОС из резолвнутого
 * профиля. Здесь: фабрика транспортов (кэш по host+ca+insecure, cap,
 * warning «TLS verification DISABLED» на первое использование хоста) и
 * per-profile resolution в app.ts (смена активного профиля hot-reload'ом).
 */

let tls: ReturnType<typeof createLoopbackCertificate>;
let certPath: string;

const echoHandler: http.RequestListener = (req, res) => {
  let data = '';
  req.on('data', (c: Buffer) => (data += c));
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
};

interface Started {
  origin: string;
  port: number;
  close(): Promise<void>;
}

async function startSelfSigned(): Promise<Started> {
  const server = https.createServer(tls, echoHandler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `https://127.0.0.1:${port}/v1`,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function postInit(): Parameters<LlmFetch>[1] {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [] }),
    signal: new AbortController().signal,
  };
}

describe('makeLlmTransportFactory — транспорт на запрос из профиля', () => {
  it('профиль без ca/insecure → defaultLlmFetch (identity), кэш не разрастается', () => {
    const warnings: string[] = [];
    const factory = makeLlmTransportFactory({ warn: (m) => warnings.push(m) });
    expect(factory({ baseUrl: 'https://gw.example/v1' })).toBe(defaultLlmFetch);
    expect(factory({ baseUrl: 'https://gw.example/v1', insecure: false })).toBe(defaultLlmFetch);
    expect(factory.size()).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('llm.insecure → транспорт ходит через самоподписанный gateway; warning — на первое использование хоста, повторно молчит', async () => {
    const s = await startSelfSigned();
    const warnings: string[] = [];
    try {
      const factory = makeLlmTransportFactory({ warn: (m) => warnings.push(m) });
      const spec: ProfileTlsSpec = { baseUrl: s.origin, insecure: true };
      const f = factory(spec);
      expect(warnings.filter((w) => w.includes('TLS verification DISABLED') && w.includes(`127.0.0.1:${s.port}`))).toHaveLength(1);
      const res = await f(`${s.origin}/chat/completions`, postInit());
      expect(res.ok).toBe(true);
      factory(spec); // повторное использование — тот же транспорт, warning НЕ повторяется
      expect(warnings.filter((w) => w.includes('TLS verification DISABLED'))).toHaveLength(1);
    } finally {
      await s.close();
    }
  }, 20_000);

  it('llm.ca → транспорт через кастомный CA (самоподписанный gateway живой)', async () => {
    const s = await startSelfSigned();
    try {
      const factory = makeLlmTransportFactory({ warn: () => {} });
      const f = factory({ baseUrl: s.origin, ca: certPath });
      const res = await f(`${s.origin}/chat/completions`, postInit());
      expect(res.status).toBe(200);
      expect(JSON.parse(await res.text()).choices[0].message.content).toBe('ok');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('битый ca-путь → warning + деградация в defaultLlmFetch; повторные запросы не шумят и не перечитывают', () => {
    const warnings: string[] = [];
    let reads = 0;
    const factory = makeLlmTransportFactory({
      warn: (m) => warnings.push(m),
      readCa: () => {
        reads += 1;
        throw new Error('ENOENT');
      },
    });
    const spec: ProfileTlsSpec = { baseUrl: 'https://gw.example/v1', ca: 'C:/nope/absent-ca.pem' };
    expect(factory(spec)).toBe(defaultLlmFetch);
    expect(warnings.some((w) => w.includes('CA file not found') && w.includes('nope/absent-ca.pem'))).toBe(true);
    expect(factory(spec)).toBe(defaultLlmFetch);
    expect(warnings).toHaveLength(1);
    expect(reads).toBe(1); // результат закеширован — fs не дёргаем на каждый job
  });

  it('кэш: одинаковый профиль → тот же транспорт; ca/insecure !== → разные транспорты', () => {
    const factory = makeLlmTransportFactory({ warn: () => {}, readCa: () => Buffer.from('fake-ca') });
    const a: ProfileTlsSpec = { baseUrl: 'https://gw.example/v1', insecure: true };
    const b: ProfileTlsSpec = { baseUrl: 'https://gw.example/v1', ca: 'C:/corp/ca.pem' };
    expect(factory(a)).toBe(factory(a));
    expect(factory(b)).toBe(factory(b));
    expect(factory(a)).not.toBe(factory(b));
    expect(factory.size()).toBe(2);
  });

  it('cap: больше TRANSPORT_CACHE_CAP профилей — кэш не разрастается (вытеснение oldest)', () => {
    const factory = makeLlmTransportFactory({ warn: () => {} });
    for (let i = 0; i < TRANSPORT_CACHE_CAP + 3; i++) {
      factory({ baseUrl: `https://h${i}.example/v1`, insecure: true });
    }
    expect(factory.size()).toBeLessThanOrEqual(TRANSPORT_CACHE_CAP);
  });

  it('M1-антипин: профиль B без insecure НЕ едет через insecure-транспорт A (тот же хост)', async () => {
    const s = await startSelfSigned();
    try {
      const factory = makeLlmTransportFactory({ warn: () => {} });
      const loose = factory({ baseUrl: s.origin, insecure: true });
      const strict = factory({ baseUrl: s.origin });
      expect(strict).toBe(defaultLlmFetch);
      // A — проходит (verification отключена), B — честная проверка падает на self-signed
      expect((await loose(`${s.origin}/chat/completions`, postInit())).ok).toBe(true);
      await expect(strict(`${s.origin}/chat/completions`, postInit())).rejects.toThrow();
    } finally {
      await s.close();
    }
  }, 20_000);
});

// ── app wiring: транспорт резолвится НА ЗАПРОС из активного профиля ──────────

let tmp: string;
let webRoot: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-transport-'));
  tls = createLoopbackCertificate();
  certPath = path.join(tmp, 'server-cert.pem');
  fs.writeFileSync(certPath, tls.cert);
  webRoot = path.join(tmp, 'web');
  fs.mkdirSync(webRoot, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>sr</title>');
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function startServer(opts: { home: string; transports: ReturnType<typeof makeLlmTransportFactory> | SpyFactory }): Promise<Started2> {
  const server: http.Server = makeServer({
    home: opts.home,
    webRoot,
    env: {},
    transports: opts.transports,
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
    post: async (apiPath: string, body: unknown) => {
      const r = await fetch(`${base}${apiPath}`, { method: 'POST', body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    },
  };
}

interface Started2 {
  base: string;
  close(): Promise<void>;
  get(apiPath: string): Promise<{ status: number; json: Record<string, unknown> }>;
  post(apiPath: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }>;
}

type SpyFactory = ((profile: ProfileTlsSpec) => LlmFetch) & { size(): number };

function spyFactory(): { factory: SpyFactory; specs: ProfileTlsSpec[] } {
  const specs: ProfileTlsSpec[] = [];
  const okFetch: LlmFetch = async (url: string, init: LlmRequestInit) => {
    void init;
    const payload = url.endsWith('/models')
      ? { data: [{ id: 'm-one' }] }
      : { choices: [{ message: { content: 'пересказ' } }] };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
    } satisfies LlmResponseLike;
  };
  const factory = Object.assign(
    (profile: ProfileTlsSpec): LlmFetch => {
      specs.push({ ...profile });
      return okFetch;
    },
    { size: () => 0 },
  ) as SpyFactory;
  return { factory, specs };
}

function twoProfileConfig(active: string): string {
  return JSON.stringify({
    llm: {
      active,
      profiles: [
        { id: 'loose', baseUrl: 'https://gw-loose.test/v1', model: 'a', insecure: true },
        { id: 'strict', baseUrl: 'https://gw-strict.test/v1', model: 'b' },
      ],
    },
  });
}

describe('app wiring: per-profile транспорт без рестарта демона', () => {
  it('job и /api/adapt/models резолвят транспорт из активного профиля НА ЗАПРОС; hot-switch профиля даёт ДРУГОЙ транспорт', async () => {
    const home = path.join(tmp, 'wiring');
    fs.mkdirSync(home, { recursive: true });
    const cfgFile = path.join(home, 'config.json');
    fs.writeFileSync(cfgFile, twoProfileConfig('loose'));
    const { factory, specs } = spyFactory();
    const s = await startServer({ home, transports: factory });

    const first = await s.post('/api/adapt-text', { content: '# A\n\nтекст про альфу\n' });
    expect(first.status).toBe(202);
    for (;;) {
      const p = await s.get(`/api/adapt-text?job=${String(first.json.jobId)}`);
      if (p.json.status === 'ready') break;
      if (p.json.status === 'error') throw new Error(`adapt job: ${JSON.stringify(p.json)}`);
    }
    expect(specs.at(0)).toMatchObject({ baseUrl: 'https://gw-loose.test/v1', insecure: true });

    // список моделей — тоже через транспорт активного профиля
    const models = await s.get('/api/adapt/models');
    expect(models.status).toBe(200);
    expect(specs.at(-1)).toMatchObject({ baseUrl: 'https://gw-loose.test/v1' });

    // «переключили активный профиль руками» (hot-reload конфига, без рестарта)
    fs.writeFileSync(cfgFile, twoProfileConfig('strict'));
    const second = await s.post('/api/adapt-text', { content: '# B\n\nтекст про бету\n' });
    expect(second.status).toBe(202);
    for (;;) {
      const p = await s.get(`/api/adapt-text?job=${String(second.json.jobId)}`);
      if (p.json.status === 'ready') break;
      if (p.json.status === 'error') throw new Error(`adapt job: ${JSON.stringify(p.json)}`);
    }
    const last = specs.at(-1)!;
    expect(last.baseUrl).toBe('https://gw-strict.test/v1');
    // M1: профиль B НЕ получил insecure:true от A — транспорт строится по B
    expect(last.insecure).toBeUndefined();
    await s.close();
  });
});
