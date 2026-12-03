import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { chatCompletion, LlmError, makeTlsLlmFetch, type LlmRequestInit, type LlmResponseLike } from './llm.ts';

/**
 * TLS для корпоративных gateway (живая приёмка плана 4): self-signed chain
 * роняет node:fetch с SELF_SIGNED_CERT_IN_CHAIN, а NODE_EXTRA_CA_CERTS
 * помогает только до старта процесса. Здесь — ЧЕСТНЫЙ самоподписанный
 * https-сервер на фикстурах fixtures/tls/ (openssl, CN=localhost,
 * SAN 127.0.0.1, срок 10 лет; приватные ключи тестовые, не боевые).
 */

const FIX = path.resolve(fileURLToPath(import.meta.url), '..', 'fixtures', 'tls');
const cert = fs.readFileSync(path.join(FIX, 'server-cert.pem'));
const key = fs.readFileSync(path.join(FIX, 'server-key.pem'));
const otherCert = fs.readFileSync(path.join(FIX, 'other-cert.pem')); // не относящийся CA

const base = {
  model: 'qwen-max',
  key: 'sk-test',
  messages: [{ role: 'user' as const, content: 'u' }],
};

/** Эхо-обработчик: content = "<model>|<authorization>". */
const echoHandler: http.RequestListener = (req, res) => {
  let data = '';
  req.on('data', (c: Buffer) => (data += c));
  req.on('end', () => {
    const body = JSON.parse(data) as { model?: string };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `${body.model}|${req.headers.authorization ?? ''}` } }] }));
  });
};

interface Started {
  origin: string; // тип https://127.0.0.1:PORT/v1
  port: number;
  close(): Promise<void>;
}

async function startHttps(handler: http.RequestListener): Promise<Started> {
  const server = https.createServer({ cert, key }, handler);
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

async function startPlainHttp(handler: http.RequestListener): Promise<Started> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}/v1`,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('chatCompletion + tls — реальный самоподписанный gateway', () => {
  it('без tls опций путь обычный fetch: self-signed → kind network (отправная точка: так падает корпоративный gateway)', async () => {
    const s = await startHttps(echoHandler);
    try {
      const e = await chatCompletion({ ...base, baseUrl: s.origin }).catch((x) => x);
      expect(e).toBeInstanceOf(LlmError);
      expect((e as LlmError).kind).toBe('network');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('tls.ca доверяет корпоративный сертификат: POST проходит, заголовки и тело на месте', async () => {
    const s = await startHttps(echoHandler);
    try {
      const out = await chatCompletion({ ...base, baseUrl: s.origin, tls: { ca: cert } });
      expect(out).toBe('qwen-max|Bearer sk-test');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('tls.rejectUnauthorized:false (insecure) — проверка отключена, запрос проходит', async () => {
    const s = await startHttps(echoHandler);
    try {
      const out = await chatCompletion({ ...base, baseUrl: s.origin, tls: { rejectUnauthorized: false } });
      expect(out).toContain('qwen-max');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('tls.ca с ЧУЖИМ сертификатом — verification по-прежнему работает: kind network', async () => {
    const s = await startHttps(echoHandler);
    try {
      const e = await chatCompletion({ ...base, baseUrl: s.origin, tls: { ca: otherCert } }).catch((x) => x);
      expect(e).toBeInstanceOf(LlmError);
      expect((e as LlmError).kind).toBe('network');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('http 500 от https-gateway → kind http + status (контракт LlmError сохранён и на tls-пути)', async () => {
    const s = await startHttps((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"boom"}');
    });
    try {
      const e = await chatCompletion({ ...base, baseUrl: s.origin, tls: { ca: cert } }).catch((x) => x);
      expect(e).toBeInstanceOf(LlmError);
      expect((e as LlmError).kind).toBe('http');
      expect((e as LlmError).status).toBe(500);
      expect((e as LlmError).message).toContain('500');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('не-JSON тело от https-gateway → kind bad-shape', async () => {
    const s = await startHttps((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>proxy said no</html>');
    });
    try {
      const e = await chatCompletion({ ...base, baseUrl: s.origin, tls: { ca: cert } }).catch((x) => x);
      expect((e as LlmError).kind).toBe('bad-shape');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('gateway молчит → timeoutMs даёт kind timeout, сокет запроса уничтожается', async () => {
    let reqClosed = false;
    const s = await startHttps((req, _res) => {
      req.on('close', () => (reqClosed = true));
      // намеренно никогда не отвечаем
    });
    try {
      const e = await chatCompletion({ ...base, baseUrl: s.origin, tls: { ca: cert }, timeoutMs: 80 }).catch((x) => x);
      expect(e).toBeInstanceOf(LlmError);
      expect((e as LlmError).kind).toBe('timeout');
      // abort должен доехать до node:https (req.destroy) — иначе демон копит висящие сокеты
      for (let i = 0; i < 20 && !reqClosed; i++) await new Promise((r) => setTimeout(r, 10));
      expect(reqClosed).toBe(true);
    } finally {
      await s.close();
    }
  }, 20_000);
});

describe('makeTlsLlmFetch — транспорт для демона', () => {
  it('https url → tls-канал (ca проходит самоподписанный)', async () => {
    const s = await startHttps(echoHandler);
    try {
      const f = makeTlsLlmFetch({ ca: cert });
      const init: LlmRequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer k' },
        body: JSON.stringify({ model: 'm', messages: [] }),
        signal: new AbortController().signal,
      };
      const res: LlmResponseLike = await f(`${s.origin}/chat/completions`, init);
      expect(res.ok).toBe(true);
      expect(JSON.parse(await res.text()).choices[0].message.content).toBe('m|Bearer k');
    } finally {
      await s.close();
    }
  }, 20_000);

  it('http url с tls-опциями → обычный fetch, без https-агента', async () => {
    const s = await startPlainHttp(echoHandler);
    try {
      const f = makeTlsLlmFetch({ ca: cert });
      const init: LlmRequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [] }),
        signal: new AbortController().signal,
      };
      const res = await f(`${s.origin}/chat/completions`, init);
      expect(res.ok).toBe(true);
    } finally {
      await s.close();
    }
  }, 20_000);
});
