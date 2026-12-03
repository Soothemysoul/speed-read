import { describe, it, expect } from 'vitest';
import { hostOf, redactAuth, sanitizeDetail, sanitizeEcho } from './sanitize.ts';

/**
 * Review M2: полный baseUrl (в пути/query может жить токен) и эхо тела
 * gateway НЕ должны утекать в user-facing detail'ы. Общий sanitizer — здесь.
 */

describe('hostOf', () => {
  it('хост с портом без схемы/пути/запроса', () => {
    expect(hostOf('https://gw.example/v1/sk-SECRET-abc')).toBe('gw.example');
    expect(hostOf('http://localhost:1234/v1')).toBe('localhost:1234');
  });

  it('не-URL → пустая строка (сырую строку наружу не отдаём)', () => {
    expect(hostOf('not a url')).toBe('');
  });
});

describe('redactAuth', () => {
  it('sk-токены вырезаются (в теле, в пути URL, в query)', () => {
    expect(redactAuth('ключ sk-SECRET-abc не подходит')).not.toContain('sk-SECRET-abc');
    expect(redactAuth('https://gw.example/v1/sk-SECRET-abc/chat')).not.toContain('sk-SECRET-abc');
    expect(redactAuth('/models?api_key=sk-AAAA1234&x=1')).not.toContain('sk-AAAA1234');
  });

  it('Bearer-значения и заголовки authorization/x-api-key вырезаются, имена живут', () => {
    const out = redactAuth('invalid Authorization: Bearer zzzTOPSECRET provided');
    expect(out).not.toContain('zzzTOPSECRET');
    expect(out.toLowerCase()).toContain('authorization');
    expect(redactAuth('x-api-key: HEADER-SECRET-42')).not.toContain('HEADER-SECRET-42');
    expect(redactAuth('x-api-key: HEADER-SECRET-42')).toContain('x-api-key');
  });

  it('безвредный текст проходит как есть', () => {
    expect(redactAuth('gateway вернул 502: upstream blew up')).toBe('gateway вернул 502: upstream blew up');
  });
});

describe('sanitizeDetail / sanitizeEcho', () => {
  it('detail: секреты + control-символы', () => {
    const out = sanitizeDetail('bad\r\nkey sk-LIVE-0000\x00end');
    expect(out).not.toContain('sk-LIVE-0000');
    expect(out).not.toMatch(/[\p{Cc}]/u);
  });

  it('echo: redact ДО усечения до 200, хвост длинного тела отрезан', () => {
    const body = `Authorization: Bearer supersecret-${'x'.repeat(300)}`;
    const out = sanitizeEcho(body);
    expect(out).not.toContain('supersecret');
    expect(out.length).toBeLessThanOrEqual(200);
  });

  it('echo: control-символы вырезаны', () => {
    expect(sanitizeEcho('a\tb\nc\x1b[0m')).not.toMatch(/[\p{Cc}]/u);
  });
});
