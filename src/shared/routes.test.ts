import { describe, expect, it } from 'vitest';
import { readUrl } from '../cli/index.ts';
import {
  ADAPT_VALUE,
  FLOW_VALUE,
  PARAM_ADAPT,
  PARAM_FILE,
  PARAM_FLOW,
  PARAM_WPM,
  parseHash,
} from './routes.ts';

/**
 * Хэш-роут SPA. Имена параметров — одна правда с CLI: readUrl (src/cli)
 * строит ссылку из констант этого модуля, тест сковывает контракт.
 */

describe('имена параметров (контракт CLI ↔ SPA)', () => {
  it('ровно file / wpm / flow / adapt, значения flow=1 adapt=1', () => {
    expect([PARAM_FILE, PARAM_WPM, PARAM_FLOW, FLOW_VALUE, PARAM_ADAPT, ADAPT_VALUE]).toEqual([
      'file',
      'wpm',
      'flow',
      '1',
      'adapt',
      '1',
    ]);
  });
});

describe('parseHash', () => {
  it('#/read?file=… → Reader с файлом', () => {
    expect(parseHash('#/read?file=a.md')).toEqual({ route: 'read', file: 'a.md' });
  });

  it('проценты декодируются (Windows-путь с пробелом и кириллицей)', () => {
    const file = 'C:\\docs\\файл 1.md';
    expect(parseHash('#/read?file=' + encodeURIComponent(file))).toEqual({ route: 'read', file });
  });

  it('wpm и flow опциональны', () => {
    expect(parseHash('#/read?file=a.md&wpm=500&flow=1')).toEqual({
      route: 'read',
      file: 'a.md',
      wpm: 500,
      flow: true,
    });
  });

  it('wpm NaN-guard → поля нет (битое, пустое, инфинити)', () => {
    for (const bad of ['abc', '', 'NaN', '7d']) {
      expect(parseHash(`#/read?file=a.md&wpm=${bad}`), `wpm=${bad}`).toEqual({ route: 'read', file: 'a.md' });
    }
  });

  it('flow=0 → false, flow=1 → true, flow отсутствует → поля нет', () => {
    expect(parseHash('#/read?file=a.md&flow=0')).toEqual({ route: 'read', file: 'a.md', flow: false });
    const one = parseHash('#/read?file=a.md&flow=1');
    expect(one.route === 'read' && one.flow).toBe(true);
    expect('flow' in parseHash('#/read?file=a.md')).toBe(false);
  });

  it('adapt=1 → true, adapt=0/мусор → false, параметра нет → поля нет (план 4 T4)', () => {
    expect(parseHash('#/read?file=a.md&adapt=1')).toEqual({ route: 'read', file: 'a.md', adapt: true });
    expect(parseHash('#/read?file=a.md&adapt=0')).toEqual({ route: 'read', file: 'a.md', adapt: false });
    expect(parseHash('#/read?file=a.md&adapt=yes')).toEqual({ route: 'read', file: 'a.md', adapt: false });
    expect('adapt' in parseHash('#/read?file=a.md')).toBe(false);
  });

  it('adapt не перебивает Recents-фолбэк: без file — всё равно recents', () => {
    expect(parseHash('#/read?adapt=1')).toEqual({ route: 'recents' });
  });

  it('всё остальное — Recents', () => {
    for (const h of ['', '#', '#/', '#/read', '#/read?wpm=100', '#/read?file=', '#/read?file=%20', '#/other?file=a.md', 'garbage']) {
      expect(parseHash(h), JSON.stringify(h)).toEqual({ route: 'recents' });
    }
  });
});

describe('согласованность с CLI readUrl (regression-замок)', () => {
  it('полный URL из CLI парсится обратно в тот же маршрут', () => {
    const file = 'C:\\Users\\me\\Заметки\\read me.md';
    const url = readUrl('http://127.0.0.1:54321', file, { wpm: 500, flow: true });
    expect(parseHash(new URL(url).hash)).toEqual({ route: 'read', file, wpm: 500, flow: true });
  });

  it('round-trip со всеми флагами, включая --adapt (plan 4)', () => {
    const file = 'C:\\docs\\спека 4.md';
    const url = readUrl('http://127.0.0.1:54321', file, { wpm: 700, flow: true, adapt: true });
    expect(parseHash(new URL(url).hash)).toEqual({
      route: 'read',
      file,
      wpm: 700,
      flow: true,
      adapt: true,
    });
    expect(url).toContain('&adapt=1');
  });

  it('readUrl без опций → только file', () => {
    const url = readUrl('http://127.0.0.1:1', '/tmp/x.md', {});
    expect(parseHash(new URL(url).hash)).toEqual({ route: 'read', file: '/tmp/x.md' });
  });
});
