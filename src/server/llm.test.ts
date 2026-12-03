import { describe, it, expect } from 'vitest';
import { chatCompletion, LlmError, type LlmFetch, type LlmRequestInit, type LlmResponseLike } from './llm.ts';

/**
 * TDD план 4 T1: OpenAI-compatible клиент. Сеть запрещена — только fake fetch.
 */

interface Recorded {
  url: string;
  init: LlmRequestInit;
  body: Record<string, unknown>;
}

function fakeFetch(
  make: (rec: Recorded) => LlmResponseLike | Promise<LlmResponseLike>,
): { fetch: LlmFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch: LlmFetch = async (url, init) => {
    const rec: Recorded = {
      url,
      init,
      body: JSON.parse(init.body) as Record<string, unknown>,
    };
    calls.push(rec);
    return make(rec);
  };
  return { fetch, calls };
}

function jsonResponse(status: number, payload: unknown): LlmResponseLike {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) };
}

const completion = (text: string) => ({ choices: [{ message: { role: 'assistant', content: text } }] });

const base = {
  baseUrl: 'https://gateway.example/v1',
  model: 'qwen-max',
  key: 'sk-test',
  messages: [
    { role: 'system' as const, content: 's' },
    { role: 'user' as const, content: 'u' },
  ],
};

describe('chatCompletion — запрос', () => {
  it('POST {baseUrl}/chat/completions, JSON-тело model/messages/temperature', async () => {
    const f = fakeFetch(() => jsonResponse(200, completion('готово')));
    const out = await chatCompletion({ ...base, fetchImpl: f.fetch });
    expect(out).toBe('готово');
    expect(f.calls).toHaveLength(1);
    const c = f.calls[0]!;
    expect(c.url).toBe('https://gateway.example/v1/chat/completions');
    expect(c.init.method).toBe('POST');
    expect(c.init.headers['content-type']).toBe('application/json');
    expect(c.init.headers.authorization).toBe('Bearer sk-test');
    expect(c.body.model).toBe('qwen-max');
    expect(c.body.messages).toEqual(base.messages);
    expect(c.body.temperature).toBe(0.3);
  });

  it('хвостовой слеш baseUrl не даёт двойного слеша', async () => {
    const f = fakeFetch(() => jsonResponse(200, completion('x')));
    await chatCompletion({ ...base, baseUrl: 'http://localhost:1234/v1/', fetchImpl: f.fetch });
    expect(f.calls[0]!.url).toBe('http://localhost:1234/v1/chat/completions');
  });

  it('пустой ключ → заголовка Authorization нет (локальный gateway без ключа)', async () => {
    const f = fakeFetch(() => jsonResponse(200, completion('x')));
    await chatCompletion({ ...base, key: '', fetchImpl: f.fetch });
    expect('authorization' in f.calls[0]!.init.headers).toBe(false);
  });
});

describe('chatCompletion — ошибки типизированы', () => {
  it('http 401 → kind http + status', async () => {
    const f = fakeFetch(() => jsonResponse(401, { error: 'bad key' }));
    const e = await chatCompletion({ ...base, fetchImpl: f.fetch }).catch((x) => x);
    expect(e).toBeInstanceOf(LlmError);
    expect((e as LlmError).kind).toBe('http');
    expect((e as LlmError).status).toBe(401);
    expect((e as LlmError).message).toContain('401');
  });

  it('fetch бросает (ECONNREFUSED) → kind network', async () => {
    const fetch: LlmFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const e = await chatCompletion({ ...base, fetchImpl: fetch }).catch((x) => x);
    expect((e as LlmError).kind).toBe('network');
    expect((e as LlmError).message).toContain('ECONNREFUSED');
  });

  it('transport не даёт ответ до timeoutMs → kind timeout (AbortController)', async () => {
    // Честная имитация node:fetch: promise никогда не резолжится, но reject'ит
    // с AbortError, когда сигнал абортят.
    const fetch: LlmFetch = (_url, init) =>
      new Promise<LlmResponseLike>((_res, rej) => {
        init.signal.addEventListener('abort', () => {
          rej(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
      });
    const e = await chatCompletion({ ...base, timeoutMs: 10, fetchImpl: fetch }).catch((x) => x);
    expect(e).toBeInstanceOf(LlmError);
    expect((e as LlmError).kind).toBe('timeout');
    expect((e as LlmError).message).toContain('10');
  }, 10_000);

  it('ответ не JSON → kind bad-shape', async () => {
    const f = fakeFetch(() => ({ ok: true, status: 200, text: async () => '<html>proxy said no</html>' }));
    const e = await chatCompletion({ ...base, fetchImpl: f.fetch }).catch((x) => x);
    expect((e as LlmError).kind).toBe('bad-shape');
  });

  it('JSON без choices[0].message.content → kind bad-shape', async () => {
    for (const payload of [{}, { choices: [] }, { choices: [{ message: {} }] }, { choices: 'nope' }]) {
      const f = fakeFetch(() => jsonResponse(200, payload));
      const e = await chatCompletion({ ...base, fetchImpl: f.fetch }).catch((x) => x);
      expect((e as LlmError).kind, JSON.stringify(payload)).toBe('bad-shape');
    }
  });
});

// ── review M2: error detail не протекает baseUrl-токены и эхо секретов ────────

describe('chatCompletion — санитизация ошибок (M2)', () => {
  it('timeout: baseUrl с токеном в пути → в сообщении хост, без токена', async () => {
    const fetch: LlmFetch = (_url, init) =>
      new Promise<LlmResponseLike>((_res, rej) => {
        init.signal.addEventListener('abort', () => {
          rej(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
      });
    const e = (await chatCompletion({
      ...base,
      baseUrl: 'https://gw.example/v1/sk-SECRET-abc',
      timeoutMs: 10,
      fetchImpl: fetch,
    }).catch((x) => x)) as LlmError;
    expect(e.kind).toBe('timeout');
    expect(e.message).toContain('gw.example');
    expect(e.message).not.toContain('sk-SECRET');
  }, 10_000);

  it('http-ошибка: gateway вернул назад Authorization — эхо вырезано, статус жив', async () => {
    const f = fakeFetch(() => ({
      ok: false,
      status: 401,
      text: async () => 'invalid Authorization: Bearer zzzTOPSECRET for key sk-ECHO-12345',
    }));
    const e = (await chatCompletion({ ...base, fetchImpl: f.fetch }).catch((x) => x)) as LlmError;
    expect(e.kind).toBe('http');
    expect(e.status).toBe(401);
    expect(e.message).toContain('401');
    expect(e.message).not.toContain('zzzTOPSECRET');
    expect(e.message).not.toContain('sk-ECHO-12345');
  });

  it('http-ошибка: control-символы из тела наружу не едут, эхо ≤ 200', async () => {
    const f = fakeFetch(() => ({
      ok: false,
      status: 500,
      text: async () => `boom\r\n\x00${'x'.repeat(500)}`,
    }));
    const e = (await chatCompletion({ ...base, fetchImpl: f.fetch }).catch((x) => x)) as LlmError;
    expect(e.message).not.toMatch(/[\p{Cc}]/u);
    expect(e.message.length).toBeLessThan(300);
  });
});

// ── anthropic style (config v2, spec §12.5) ──────────────────────────────────

const anthropicBase = {
  baseUrl: 'https://api.anthropic.com/v1', // baseUrl ВКЛЮЧАЕТ /v1 — контракт типа
  model: 'claude-sonnet-4-5',
  key: 'sk-ant-test',
  style: 'anthropic' as const,
  messages: [
    { role: 'system' as const, content: 'правила' },
    { role: 'user' as const, content: 'u1' },
    { role: 'assistant' as const, content: 'a1' },
    { role: 'user' as const, content: 'u2' },
  ],
};

const anthReply = (texts: string[]) => ({
  content: texts.map((t) => ({ type: 'text', text: t })),
});

describe('chatCompletion — anthropic', () => {
  it('POST join(baseUrl, "/messages"), x-api-key + anthropic-version, system → top-level, max_tokens дефолт', async () => {
    const f = fakeFetch(() => jsonResponse(200, anthReply(['готово'])));
    const out = await chatCompletion({ ...anthropicBase, fetchImpl: f.fetch });
    expect(out).toBe('готово');
    const c = f.calls[0]!;
    expect(c.url).toBe('https://api.anthropic.com/v1/messages');
    expect(c.init.headers['x-api-key']).toBe('sk-ant-test');
    expect(c.init.headers['anthropic-version']).toBe('2023-06-01');
    expect('authorization' in c.init.headers).toBe(false);
    expect(c.body.system).toBe('правила');
    // system-роль НЕ попадает в messages; порядок user/assistant сохранён
    expect(c.body.messages).toEqual([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ]);
    expect(c.body.max_tokens).toBe(8192);
    expect(c.body.model).toBe('claude-sonnet-4-5');
  });

  it('несколько system-сообщений склеиваются; maxTokens профиля соблюдён; без system — поля нет', async () => {
    const f = fakeFetch(() => jsonResponse(200, anthReply(['x'])));
    await chatCompletion({
      ...anthropicBase,
      maxTokens: 4096,
      messages: [
        { role: 'system', content: 's1' },
        { role: 'system', content: 's2' },
        { role: 'user', content: 'u' },
      ],
      fetchImpl: f.fetch,
    });
    expect(f.calls[0]!.body.system).toBe('s1\n\ns2');
    expect(f.calls[0]!.body.max_tokens).toBe(4096);

    const f2 = fakeFetch(() => jsonResponse(200, anthReply(['x'])));
    await chatCompletion({ ...anthropicBase, messages: [{ role: 'user', content: 'u' }], fetchImpl: f2.fetch });
    expect('system' in f2.calls[0]!.body).toBe(false);
  });

  it('chatPath профиля перебивает дефолт; headers профиля легаты поверх стилевых', async () => {
    const f = fakeFetch(() => jsonResponse(200, anthReply(['x'])));
    await chatCompletion({
      ...anthropicBase,
      chatPath: '/v1/messages', // baseUrl без /v1 + полный путь — другой способ задать endpoint
      headers: { 'anthropic-version': '2099-01-01', 'x-trace': '42' },
      baseUrl: 'https://proxy.internal',
      fetchImpl: f.fetch,
    });
    expect(f.calls[0]!.url).toBe('https://proxy.internal/v1/messages');
    expect(f.calls[0]!.init.headers['anthropic-version']).toBe('2099-01-01');
    expect(f.calls[0]!.init.headers['x-trace']).toBe('42');
  });

  it('auth: none — без x-api-key; bearer — Authorization вместо x-api-key', async () => {
    const f = fakeFetch(() => jsonResponse(200, anthReply(['x'])));
    await chatCompletion({ ...anthropicBase, auth: 'none', fetchImpl: f.fetch });
    expect('x-api-key' in f.calls[0]!.init.headers).toBe(false);
    const f2 = fakeFetch(() => jsonResponse(200, anthReply(['x'])));
    await chatCompletion({ ...anthropicBase, auth: 'bearer', fetchImpl: f2.fetch });
    expect(f2.calls[0]!.init.headers.authorization).toBe('Bearer sk-ant-test');
    expect('x-api-key' in f2.calls[0]!.init.headers).toBe(false);
  });

  it('ответ: content[] конкатенация текстовых блоков; thinking без text пропускается', async () => {
    const f = fakeFetch(() =>
      jsonResponse(200, {
        content: [
          { type: 'thinking', thinking: 'ммм' },
          { type: 'text', text: 'привет, ' },
          { type: 'text', text: 'мир' },
        ],
      }),
    );
    expect(await chatCompletion({ ...anthropicBase, fetchImpl: f.fetch })).toBe('привет, мир');
  });

  it('bad-shape: content не массив / без текстовых блоков → kind bad-shape', async () => {
    for (const payload of [{}, { content: 'nope' }, { content: [] }, { content: [{ type: 'tool_use' }] }]) {
      const f = fakeFetch(() => jsonResponse(200, payload));
      const e = await chatCompletion({ ...anthropicBase, fetchImpl: f.fetch }).catch((x) => x);
      expect((e as LlmError).kind, JSON.stringify(payload)).toBe('bad-shape');
    }
  });

  it('http/timeout ошибки — те же kinds, что у openai', async () => {
    const f = fakeFetch(() => jsonResponse(401, { error: 'bad key' }));
    const e = await chatCompletion({ ...anthropicBase, fetchImpl: f.fetch }).catch((x) => x);
    expect((e as LlmError).kind).toBe('http');
    expect((e as LlmError).status).toBe(401);
  });
});
