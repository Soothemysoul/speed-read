import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ADAPT_SYSTEM_PROMPT,
  MAX_CHUNK_CHARS,
  PREV_CONTEXT_CHARS,
  PROMPT_VERSION,
  STATIC_MARKER_RULE,
  adaptCacheHash,
  adaptContentHash,
  adaptDocument,
  extractStaticBlocks,
  humanizeIsoDates,
  renderAdapted,
  restoreStaticBlocks,
  sectionCacheDir,
  sectionCacheKey,
  splitForAdapt,
  stripLeadingEcho,
  stripLeadingHeadings,
} from './adapt.ts';
import type { LlmFetch, LlmResponseLike } from './llm.ts';

/** План 4 T2/T3 (pure-логика): чанкинг тем же remark-парсером, что у core. */

describe('splitForAdapt — секции', () => {
  it('преамбула идёт первой (heading null), тела без строк заголовков', () => {
    const md = 'Вступление.\n\n# Первая\n\nТекст первой.\n\n## Вторая\n\nТекст второй.\n';
    const s = splitForAdapt(md);
    expect(s.map((x) => x.heading)).toEqual([null, 'Первая', 'Вторая']);
    expect(s[0]!.body).toBe('Вступление.');
    expect(s[1]!.body).toBe('Текст первой.');
    expect(s[1]!.level).toBe(1);
    expect(s[2]!.level).toBe(2);
    for (const x of s) expect(x.part).toBe(0);
  });

  it('любой уровень H1–H6 — граница секции: H3 внутри H2 остаётся отдельной секцией', () => {
    const md = '# A\n\naa\n\n## B\n\nbb\n\n### C\n\ncc\n\n#### D\n\ndd\n\n##### E\nee\n\n###### F\nff\n';
    const s = splitForAdapt(md);
    expect(s.map((x) => [x.heading, x.level])).toEqual([
      ['A', 1],
      ['B', 2],
      ['C', 3],
      ['D', 4],
      ['E', 5],
      ['F', 6],
    ]);
  });

  it('пустые секции (заголовок без тела) не эмитятся; пустой документ → []', () => {
    expect(splitForAdapt('# A\n\n# B\n\ntext\n')).toEqual([
      { heading: 'B', level: 1, body: 'text', part: 0 },
    ]);
    expect(splitForAdapt('')).toEqual([]);
    expect(splitForAdapt('\n \n')).toEqual([]);
  });

  it('GFM-таблица и setext-заголовок переживают разбор', () => {
    const md = '## T\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nSetext\n======\n\ntext\n';
    const s = splitForAdapt(md);
    expect(s.find((x) => x.heading === 'T')!.body).toContain('| a | b |');
    expect(s.find((x) => x.heading === 'Setext')!.level).toBe(1);
  });
});

describe('splitForAdapt — длинные секции', () => {
  const para = (n: number, seed: string): string => `${seed}-${n} ${'лод'.repeat(250)}`; // ~760 симв.

  it('секция > 6000 режется по абзацам, части ≤ лимита, part нумерован, заголовок у части 0', () => {
    const body = Array.from({ length: 15 }, (_, i) => para(i, 'абз')).join('\n\n');
    expect(body.length).toBeGreaterThan(MAX_CHUNK_CHARS);
    const s = splitForAdapt(`## Длинная\n\n${body}\n`);
    expect(s.length).toBeGreaterThan(1);
    expect(s.map((x) => x.part)).toEqual(s.map((_, i) => i));
    expect(s[0]!.heading).toBe('Длинная');
    for (const x of s) {
      expect(x.body.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(x.heading).toBe('Длинная'); // метка владелицы — у всех частей
    }
    // склейка частей = исходное тело (потеряны только пустые строки-границы)
    expect(s.map((x) => x.body).join('\n\n')).toBe(body);
  });

  it('кодовый блок не рассекается: пустые строки внутри ``` — не граница, части сбалансированы по фенсам', () => {
    const code = ['```python', ...Array.from({ length: 120 }, (_, i) => `x${i} = ${i}`), '', '# комментарий', '```'].join('\n');
    const before = Array.from({ length: 11 }, (_, i) => para(i, 'до')).join('\n\n');
    const after = Array.from({ length: 5 }, (_, i) => para(i, 'после')).join('\n\n');
    const body = `${before}\n\n${code}\n\n${after}`;
    const s = splitForAdapt(`## Секция\n\n${body}\n`);
    expect(s.length).toBeGreaterThan(1);
    for (const x of s) {
      const fences = x.body.match(/^ {0,3}(`{3,}|~{3,})/gm) ?? [];
      expect(fences.length % 2, x.body.slice(0, 40)).toBe(0); // открытая фенс не уезжает в другой чанк
    }
    const withCode = s.filter((x) => x.body.includes('```python'));
    expect(withCode).toHaveLength(1); // код целиком в одном чанке
    expect(withCode[0]!.body).toContain('# комментарий');
  });

  it('один «абзац» длиннее лимита (гигантский ```-блок) — кусок сам по себе, не режется', () => {
    const code = '```\n' + 'y'.repeat(MAX_CHUNK_CHARS + 500) + '\n```';
    const s = splitForAdapt(`## Одна гора кода\n\n${code}\n`);
    expect(s).toHaveLength(1);
    expect(s[0]!.body.length).toBeGreaterThan(MAX_CHUNK_CHARS);
  });

  it('~~~-фенсы тоже атомы', () => {
    const code = ['~~~', ...Array.from({ length: 110 }, (_, i) => `line ${'z'.repeat(60)} ${i}`), '', 'after blank', '~~~'].join('\n');
    const s = splitForAdapt(`## S\n\n${Array.from({ length: 11 }, (_, i) => para(i, 'п')).join('\n\n')}\n\n${code}\n`);
    const withCode = s.filter((x) => x.body.includes('~~~'));
    expect(withCode).toHaveLength(1);
    expect(withCode[0]!.body).toContain('after blank');
  });
});

describe('adaptDocument — последовательный пересказ', () => {
  interface Call {
    messages: { role: string; content: string }[];
  }
  function fakeLlm(onCall: (n: number, user: string) => string, failAt = Infinity): {
    fetch: LlmFetch;
    calls: Call['messages'][];
  } {
    const calls: Call['messages'][] = [];
    const fetch: LlmFetch = async (_url, init) => {
      const body = JSON.parse(init.body) as { messages: { role: string; content: string }[] };
      const n = calls.length;
      calls.push(body.messages);
      if (n + 1 >= failAt) {
        return { ok: false, status: 502, text: async () => 'bad gateway' } satisfies LlmResponseLike;
      }
      const user = body.messages.filter((m) => m.role === 'user').at(-1)!.content;
      const content = onCall(n + 1, user);
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
    };
    return { fetch, calls };
  }

  const llm = { baseUrl: 'https://gw/v1', model: 'm', key: 'k' };
  const SRC = 'C:\\docs\\spec.md';

  it('N секций → N запросов по порядку; user — только путь-база + чанк; прогресс 1..N', async () => {
    const sections = splitForAdapt('# A\n\naaa\n\n## B\n\nbbb\n\n### C\n\nccc\n');
    expect(sections).toHaveLength(3);
    const f = fakeLlm((n) => `пересказ ${n}`);
    const progress: number[] = [];
    const r = await adaptDocument(sections, SRC, llm, f.fetch, (d) => progress.push(d));
    expect(r.ok).toBe(true);
    // LiteLLM отвергает [system, system, user]: всегда ровно ОДНО system-сообщение
    expect(f.calls[0]!.map((m) => m.role)).toEqual(['system', 'user']);
    expect(f.calls[1]!.map((m) => m.role)).toEqual(['system', 'user']);
    expect(f.calls[0]!.at(-1)!.content).toBe(`Путь-база для ссылок на оригинал: ${SRC}\n\naaa`);
    expect(f.calls[1]!.at(-1)!.content).toBe(`Путь-база для ссылок на оригинал: ${SRC}\n\nbbb`);
    expect(f.calls.every((c) => c.filter((m) => m.role === 'system').length === 1)).toBe(true);
    expect(f.calls[0]!.at(0)!.content).toBe(ADAPT_SYSTEM_PROMPT);
    expect(progress).toEqual([1, 2, 3]);
    expect(r.ok && r.content).toBe('# A\n\nпересказ 1\n\n## B\n\nпересказ 2\n\n### C\n\nпересказ 3\n');
  });

  it('контекст предыдущего — абзацем в ЕДИНСТВЕННОМ system-сообщении, user-сообщение его не содержит', async () => {
    const sections = splitForAdapt('# A\n\naaa\n\n## B\n\nbbb\n');
    const long = Array.from({ length: 900 }, (_, i) => `хвост${i};`).join('');
    expect(long.length).toBeGreaterThan(PREV_CONTEXT_CHARS + 1000);
    const f = fakeLlm((n) => (n === 1 ? long : 'готово'));
    await adaptDocument(sections, SRC, llm, f.fetch);
    expect(f.calls[1]!.map((m) => m.role)).toEqual(['system', 'user']);
    const sys = f.calls[1]![0]!;
    expect(sys.role).toBe('system');
    expect(sys.content.startsWith(ADAPT_SYSTEM_PROMPT)).toBe(true); // правила сохранены
    const ctxPara = sys.content.slice(ADAPT_SYSTEM_PROMPT.length);
    expect(ctxPara).toMatch(/^\n\nКонтекст предыдущего фрагмента/);
    expect(ctxPara).toContain('НЕ повторяй и не продолжай его текст:');
    expect(ctxPara).toContain(long.slice(-PREV_CONTEXT_CHARS));
    expect(ctxPara).not.toContain('хвост0;'); // хвост, а не весь текст
    const user = f.calls[1]![1]!;
    expect(user.role).toBe('user');
    expect(user.content).toContain('bbb');
    expect(user.content).not.toContain('хвост'); // в user контекста нет
  });

  it('эхо контекста вырезается на стыке: job склеивает блоки без дубля', async () => {
    const sections = splitForAdapt('# A\n\naaa\n\n## B\n\nbbb\n');
    const first = 'Текст первой секции рассказывает про последовательное показывание';
    const f = fakeLlm((n) => (n === 1 ? first : `…${first.slice(-16)} — и про скорость чтения.`));
    const r = await adaptDocument(sections, SRC, llm, f.fetch);
    expect(r.ok && r.content).toBe(`# A\n\n${first}\n\n## B\n\n— и про скорость чтения.\n`);
  });

  it('ошибка LLM на второй секции → ok:false с причиной и номером секции, job — error', async () => {
    const sections = splitForAdapt('# A\n\naaa\n\n## B\n\nbbb\n\n### C\n\nccc\n');
    const f = fakeLlm(() => 'x', 2);
    const progress: number[] = [];
    const r = await adaptDocument(sections, SRC, llm, f.fetch, (d) => progress.push(d));
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toContain('секция 2/3');
    expect(r.ok === false && r.error).toContain('http');
    expect(progress).toEqual([1]);
  });

  it('renderAdapted: хвосты длинной секции (part>0) без повторного заголовка', () => {
    const s = splitForAdapt(`## S\n\n${Array.from({ length: 15 }, (_, i) => `абз ${'т'.repeat(500)} ${i}`).join('\n\n')}\n`);
    expect(s.length).toBeGreaterThan(1);
    const out = renderAdapted(s, s.map((_, i) => `текст ${i}`));
    expect(out.match(/^## S$/gm)).toHaveLength(1);
    expect(out.startsWith('## S\n\nтекст 0')).toBe(true);
    expect(out.endsWith(`текст ${s.length - 1}\n`)).toBe(true);
  });
});

describe('stripLeadingEcho — эхо на стыке чанков', () => {
  const prev = 'Метод основан на последовательном показывании';

  it('полное эхо (cur = префикс-повтор prev с «…») → остаётся только новый текст', () => {
    expect(stripLeadingEcho(prev, `…${prev} — это быстрый темп`)).toBe('— это быстрый темп');
    expect(stripLeadingEcho(prev, `…${prev}`)).toBe('');
  });

  it('частичное эхо («…ьном показывании…») режется до первого расхождения', () => {
    expect(stripLeadingEcho(prev, '…ьном показывании — это быстрый темп')).toBe('— это быстрый темп');
  });

  it('эха нет — обычный текст возвращается нетронутым', () => {
    expect(stripLeadingEcho(prev, 'Далее разберём таблицу расходов')).toBe('Далее разберём таблицу расходов');
  });

  it('overlap короче 8 символов — не резать', () => {
    expect(stripLeadingEcho(prev, 'нии — это быстро')).toBe('нии — это быстро');
    expect(stripLeadingEcho(prev, '…нии — это быстро')).toBe('…нии — это быстро'); // «нии» = 3, «…» stays
  });

  it('пустые prev/cur — без изменений', () => {
    expect(stripLeadingEcho('', 'что-то')).toBe('что-то');
    expect(stripLeadingEcho(prev, '')).toBe('');
  });
});

describe('stripLeadingHeadings — ведущие markdown-заголовки из куска модели', () => {
  it('# Foo → bar (один ведущий заголовок со пустой строкой)', () => {
    expect(stripLeadingHeadings('# Foo\n\nbar')).toBe('bar');
  });

  it('«#» не в начале строки — не трогать', () => {
    expect(stripLeadingHeadings('bar # baz')).toBe('bar # baz');
    expect(stripLeadingHeadings('текст\n# не ведущий')).toBe('текст\n# не ведущий');
  });

  it('несколько подряд ведущих заголовков — все вырезаются', () => {
    expect(stripLeadingHeadings('## A\n# B\ntext')).toBe('text');
  });

  it('пустые строки и leading whitespace перед/между ведущими заголовками', () => {
    expect(stripLeadingHeadings('\n\n# Foo\n\nbar')).toBe('bar');
    expect(stripLeadingHeadings('   # Foo\nbar')).toBe('bar');
    expect(stripLeadingHeadings('## A\n\n   # B\n\ntext')).toBe('text');
  });

  it('обычный текст без заголовков — без изменений', () => {
    expect(stripLeadingHeadings('обычная проза\n\nвторой абзац')).toBe('обычная проза\n\nвторой абзац');
  });

  it('заголовки внутри текста (цитаты, не ведущие) сохраняются', () => {
    expect(stripLeadingHeadings('prose\n\n> # quoted\n\n# Heading in middle')).toBe(
      'prose\n\n> # quoted\n\n# Heading in middle',
    );
    expect(stripLeadingHeadings('```\n# config\n```')).toBe('```\n# config\n```');
  });

  it('куски, состоящие только из заголовков, схлопываются в пусто', () => {
    expect(stripLeadingHeadings('# Only\n## Headings')).toBe('');
    expect(stripLeadingHeadings('')).toBe('');
  });

  it('ровно 6 # — заголовок; 7 # — уже текст', () => {
    expect(stripLeadingHeadings('###### Six\nbody')).toBe('body');
    expect(stripLeadingHeadings('####### 7hashes\nbody')).toBe('####### 7hashes\nbody');
  });
});

describe('renderAdapted — защита от выдуманных заголовков', () => {
  it('куск модели с собственным заголовком → ровно один канонический заголовок секции', () => {
    const sections = splitForAdapt('# A\n\naaa\n');
    const out = renderAdapted(sections, ['# Выдуманное\n\nтело']);
    expect(out).toBe('# A\n\nтело\n');
    expect(out.match(/^#/gm)).toHaveLength(1);
  });

  it('модель выдала два заголовка подряд — оба вырезаются', () => {
    const sections = splitForAdapt('## B\n\nbbb\n');
    const out = renderAdapted(sections, ['# Первый\n## Второй\nсодержимое']);
    expect(out).toBe('## B\n\nсодержимое\n');
  });
});

describe('humanizeIsoDates — детерминированная русификация ISO-дат', () => {
  it('обычная дата в прозе → «9 ноября 2026 года» (именительный, месяц со строчной)', () => {
    expect(humanizeIsoDates('Отчёт от 2026-11-09 завершён.')).toBe(
      'Отчёт от 9 ноября 2026 года завершён.',
    );
  });

  it('без ведущих нулей: 2026-01-05 → «5 января 2026 года»; все 12 месяцев', () => {
    expect(humanizeIsoDates('2026-01-05')).toBe('5 января 2026 года');
    const months = [
      'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
      'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
    ];
    months.forEach((m, i) => {
      const iso = `2026-${String(i + 1).padStart(2, '0')}-01`;
      expect(humanizeIsoDates(iso)).toBe(`1 ${m} 2026 года`);
    });
  });

  it('дата в списке — конвертируется', () => {
    expect(humanizeIsoDates('- этап: 2026-11-11\n- этап: 2026-11-09')).toBe(
      '- этап: 11 ноября 2026 года\n- этап: 9 ноября 2026 года',
    );
  });

  it('несколько дат в одной строке', () => {
    expect(humanizeIsoDates('с 2026-11-09 по 2026-11-12')).toBe(
      'с 9 ноября 2026 года по 12 ноября 2026 года',
    );
  });

  it('внутри ```-блоков (и ~~~) — не трогать', () => {
    const fenced = 'До 2026-11-09.\n\n```\nfile-2026-11-09.md\n2026-11-09\n```\n\nПосле 2026-11-09.';
    expect(humanizeIsoDates(fenced)).toBe(
      'До 9 ноября 2026 года.\n\n```\nfile-2026-11-09.md\n2026-11-09\n```\n\nПосле 9 ноября 2026 года.',
    );
    const tilde = '~~~\n2026-11-09\n~~~\nпосле 2026-11-09';
    expect(humanizeIsoDates(tilde)).toBe('~~~\n2026-11-09\n~~~\nпосле 9 ноября 2026 года');
  });

  it('внутри инлайн-кода — не трогать, снаружи — конвертировать', () => {
    expect(humanizeIsoDates('флаг `--date=2026-11-09` и дата 2026-11-09')).toBe(
      'флаг `--date=2026-11-09` и дата 9 ноября 2026 года',
    );
  });

  it('в таблицах (GFM-строки с |) — не трогать', () => {
    const table = '| файл | дата |\n| --- | --- |\n| spec | 2026-11-09 |';
    expect(humanizeIsoDates(table)).toBe(table);
  });

  it('в URL и путях — не трогать (слэш/двоеточие/дефис рядом)', () => {
    expect(humanizeIsoDates('https://example.com/2026-11-09/post')).toBe(
      'https://example.com/2026-11-09/post',
    );
    expect(humanizeIsoDates('C:/repos/2026-11-09/notes.md')).toBe('C:/repos/2026-11-09/notes.md');
    expect(humanizeIsoDates('docs/2026-11-09-speed-read-core.md')).toBe(
      'docs/2026-11-09-speed-read-core.md',
    );
    expect(humanizeIsoDates('2026-11-09.md')).toBe('2026-11-09.md');
  });

  it('невалидные даты как есть: 2026-13-45, 2026-00-10, 2026-11-00', () => {
    expect(humanizeIsoDates('2026-13-45')).toBe('2026-13-45');
    expect(humanizeIsoDates('2026-00-10')).toBe('2026-00-10');
    expect(humanizeIsoDates('2026-11-00')).toBe('2026-11-00');
  });

  it('часть более длинного числа/слова — не дата', () => {
    expect(humanizeIsoDates('12026-11-09 и 2026-11-099')).toBe('12026-11-09 и 2026-11-099');
    expect(humanizeIsoDates('версия 1.2026-11-09')).toBe('версия 1.2026-11-09');
  });

  it('текст без дат — возвращается нетронутым', () => {
    expect(humanizeIsoDates('обычная проза\n\nвторой абзац')).toBe('обычная проза\n\nвторой абзац');
    expect(humanizeIsoDates('')).toBe('');
  });
});

describe('renderAdapted / adaptDocument — humanize до записи (единая точка)', () => {
  it('renderAdapted применяет humanizeIsoDates к каждой секции после stripLeadingHeadings', () => {
    const sections = splitForAdapt('# A\n\naaa\n\n## B\n\nbbb\n');
    const out = renderAdapted(sections, ['# Выдуманный\n\nпринят 2026-11-09', 'второй 2026-01-05']);
    expect(out).toBe('# A\n\nпринят 9 ноября 2026 года\n\n## B\n\nвторой 5 января 2026 года\n');
  });

  it('adaptDocument: возвращаемый (кэшируемый) контент уже без ISO-дат', async () => {
    const sections = splitForAdapt('# A\n\naaa\n\n## B\n\nbbb\n');
    let n = 0;
    const fetch: LlmFetch = async () => {
      n += 1;
      const content = n === 1 ? 'создано 2026-11-09' : 'обновлено 2026-11-12';
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
      } satisfies LlmResponseLike;
    };
    const r = await adaptDocument(sections, 'C:\\docs\\spec.md', { baseUrl: 'https://gw/v1', model: 'm', key: 'k' }, fetch);
    expect(r.ok).toBe(true);
    expect(r.ok && r.content).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(r.ok && r.content).toBe(
      '# A\n\nсоздано 9 ноября 2026 года\n\n## B\n\nобновлено 12 ноября 2026 года\n',
    );
  });
});

describe('ADAPT_SYSTEM_PROMPT — v2…v12', () => {
  it('правила v2: запрет латиницы/путей/URL/кода, транслит, ссылки, анти-эхо; «верни только markdown»', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain('Перепиши технический markdown');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Латиница в тексте запрещена полностью');
    expect(ADAPT_SYSTEM_PROMPT).toContain('инлайн-код');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Транслитерация');
    expect(ADAPT_SYSTEM_PROMPT).toContain('«слов в минуту»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('«разметка»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('markdown-ссылкой');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Не начинай фрагмент с повторения полученного контекста');
    // v3 (приёмка v2): модель порождала собственные заголовки секций → два H1 подряд
    expect(ADAPT_SYSTEM_PROMPT).toContain('Не создай и не пиши строки заголовков секций');
    expect(ADAPT_SYSTEM_PROMPT).toContain('заголовки добавятся автоматически');
    expect(ADAPT_SYSTEM_PROMPT.endsWith('Верни только markdown.')).toBe(true);
  });

  it('правила v4 (аудит адаптированной версии): нет обратных кавычек, русских дат, запрет путей в теле', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain('Не оставляй в тексте обратных кавычек');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Даты в формате год-месяц-день в тексте пиши по-русски: 9 ноября 2026 года');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Пути к папкам и файлам в тексте запрещены');
    expect(ADAPT_SYSTEM_PROMPT).toContain('путь — только в ссылке');
    expect(ADAPT_SYSTEM_PROMPT).toContain('интерфейс программирования');
    expect(ADAPT_SYSTEM_PROMPT.endsWith('Верни только markdown.')).toBe(true);
  });

  it('правило v5 (решение владельца, аудит v4: 36 латиниц в теле): тотальный запрет латиницы, развилки «или оставляй расшифровкой» нет; побуквенные примеры-предписания v5 удалены в v10 (легитимизировали цепочки)', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain('Латиница в тексте запрещена полностью');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('или оставляй');
    // v5-примеры «Node.js → Нод-джи-эс», «UTF-8 → ютиэф-восемь» и т.п. — полностью сняты (v10)
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('Нод-джи-эс');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('джаваскрипт');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('эр-эс-ви-пи');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('ютиэф-восемь');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('статикпасс');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('Ай-би-эм');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('Голос Текст');
    // цельнословный кириллический транслит (НЕ побуквенный) остаётся предписанием
    expect(ADAPT_SYSTEM_PROMPT).toContain('цельным словом');
  });

  it('правило v6 (решение владельца, аудит v5): аббревиатуры форматов/протоколов/технологий остаются латиницей, транслитерация их запрещена', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain(
      'PDF, HTML, EPUB, XML, JSON, YAML, URL, URI, HTTP, HTTPS, PNG, JPEG, SVG, CSS, SQL, SSD, RAM, CPU, GPU, RGB',
    );
    expect(ADAPT_SYSTEM_PROMPT).toContain('Транслитерация таких сокращений запрещена');
    // «пидэф» — ровно то, от чего владелец отказался в аудите v5
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('пидэф');
  });

  it('правило v8 (находка приёмки: в адаптированном тексте осталась «Документация MDN»): список разрешённых латинских аббревиатур ЗАКРЫТ, MDN — вне него (в правиле 2 — только описанием, «эм-дэ-эн» больше не предписание)', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain('Список разрешённых латинских аббревиатур ЗАКРЫТ');
    // MDN не в списке-исключении (allowlist — в скобках правила 1)
    const allowlist = ADAPT_SYSTEM_PROMPT.match(/\((PDF[^)]*)\)/)?.[1] ?? '';
    const abbrevs = allowlist.split(', ').map((s) => s.trim());
    expect(abbrevs).toHaveLength(20); // закрытый перечень зафиксирован целиком
    expect(abbrevs).not.toContain('MDN');
    // v8-предписание «любые другие… транслитерацией («эм-дэ-эн»)» снято в v10
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('эм-дэ-эн');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('Любые другие имена собственные');
    expect(ADAPT_SYSTEM_PROMPT).toContain('аббревиатуры вроде MDN');
    expect(ADAPT_SYSTEM_PROMPT).toContain('веб-документация');
  });

  it('правило v6: названия команд (sr) в пересказе не упоминаются — описательными фразами, имя остаётся в ссылке', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain('Названия команд');
    expect(ADAPT_SYSTEM_PROMPT).toContain('специальная команда запуска');
    expect(ADAPT_SYSTEM_PROMPT).toContain('команда остановки');
    expect(ADAPT_SYSTEM_PROMPT).toContain('точное имя команды остаётся в ссылке');
  });

  it('правило v9 (решение владельца, живая приёмка v8): статика механически исключена из тела — в промпте правило маркеров ⟦CTN:N⟧, просьбы v7 «копируй ДОСЛОВНО / оставляй таблицами» сняты', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain('заменены маркерами вида ⟦CTN:N⟧');
    expect(ADAPT_SYSTEM_PROMPT).toContain('сохраняй каждый маркер ровно одной отдельной строкой');
    expect(ADAPT_SYSTEM_PROMPT).toContain('не переводи, не транслитерируй');
    expect(ADAPT_SYSTEM_PROMPT).toContain('порядок маркеров сохраняй');
    expect(ADAPT_SYSTEM_PROMPT).toContain('«Ниже — таблица/схема, она в вкладке Контент»');
    // v7 «копируй ДОСЛОВНО» и «Таблицы оставляй таблицами» — просьбой не работало, сняты
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('копируй в ответ ДОСЛОВНО');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('Таблицы оставляй таблицами');
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('Кодовые блоки не воспроизводи');
  });

  it('правило v7 (баг 2: техническая пустота в теле): транслит имён библиотек/инструментов, служебные адреса и пути описательно, бессмысленные цифры опускаются', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain('React → «Реакт»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Vite → «Вит»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('TypeScript → «Тайпскрипт»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('remark → «ремарк»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('commander → «Командер»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('vitest → «витест»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('ip-адреса (127.0.0.1) → «локальный адрес»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('каталог командной строки');
    expect(ADAPT_SYSTEM_PROMPT).toContain('версии зависимостей вида ^11.0.0');
    expect(ADAPT_SYSTEM_PROMPT).toContain('2 МБ');
    // старая абсолютная «версии сохраняй цифрами точно» снята: версии зависимостей теперь опускаются
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('Числа, версии и проценты сохраняй цифрами точно');
  });

  it('правило v10 (живая приёмка v9: «URL» → «ю-эр-эл», кадры «ю-» «эр-» «эл»): двухступенечно — разрешённые аббревиатуры латиницей КАК ЕСТЬ; прочие термины — описание-сначала, побуквенные цепочки запрещены', () => {
    // (1) закрытый список — дословная латиница, никаких побуквенных разборок
    expect(ADAPT_SYSTEM_PROMPT).toContain('пиши латиницей КАК ЕСТЬ, одним словом');
    expect(ADAPT_SYSTEM_PROMPT).toContain(
      'ЗАПРЕЩЕНО транслитерировать или расшифровывать по буквам',
    );
    // контрпримеры — ровно по одному вхождению, в форме запрета «не …», а не предписания
    expect(ADAPT_SYSTEM_PROMPT).toContain('не «ю-эр-эл», не «ха-тэ-эм-эль»');
    expect(ADAPT_SYSTEM_PROMPT.split('ю-эр-эл')).toHaveLength(2);
    expect(ADAPT_SYSTEM_PROMPT.split('ха-тэ-эм-эль')).toHaveLength(2);
    // (2) вне списка — сначала содержательное описание, латиница как есть — только без описания
    expect(ADAPT_SYSTEM_PROMPT).toContain('сначала содержательное русское описание');
    expect(ADAPT_SYSTEM_PROMPT).toContain('«веб-документация» (MDN)');
    expect(ADAPT_SYSTEM_PROMPT).toContain('«среда выполнения» (Node.js)');
    expect(ADAPT_SYSTEM_PROMPT).toContain('побуквенные дефисные цепочки кириллицей ЗАПРЕЩЕНЫ');
    // v11: лазейка «оригинал латиницей» закрыта
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('оригинальное латинское название');
  });

  it('правило v11 (живой вывод v10: «Orca: из терминала Орки…» — имя продукта осталось латиницей по лазейке «описания нет — пиши оригинал»): латиницы в тексте нет вообще, имена — кириллицей цельным словом транслитом, цепочки по буквам запрещены', () => {
    // лазейка v10 удалена, безысключительность объявлена явно
    expect(ADAPT_SYSTEM_PROMPT).not.toContain('пиши оригинальное латинское');
    expect(ADAPT_SYSTEM_PROMPT).toContain('латиница запрещена без исключений');
    // кириллица цельным словом транслитом — рекомендация владельцу по-русски естественно
    expect(ADAPT_SYSTEM_PROMPT).toContain('Orca → «Орка»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Node.js → «Нода»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('GitHub → «Гитхаб»');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Discord → «Дискорд»');
    // идентификаторы кода (staticHalt, end-card, references из тела v10) — описанием, имена не упоминай
    expect(ADAPT_SYSTEM_PROMPT).toContain('Идентификаторы кода');
    expect(ADAPT_SYSTEM_PROMPT).toContain('сами имена не упоминай');
    expect(ADAPT_SYSTEM_PROMPT).toContain('переключатель остановки на статике');
  });

  it('правило v12 (v11-аудит: 76 нарушений, малая модель копировала русские секции верbatim, правила к копированному тексту не применялись): дословное копирование запрещено, каждое предложение — через правила 1–2; латинские имена и инлайн-код не должны пережить пересказ ни в одной форме', () => {
    expect(ADAPT_SYSTEM_PROMPT).toContain(
      'Даже если фрагмент уже написан связной русской прозой',
    );
    expect(ADAPT_SYSTEM_PROMPT).toContain('ПЕРЕПИШИ его своими словами');
    expect(ADAPT_SYSTEM_PROMPT).toContain('прогони каждое предложение через правила 1–2');
    expect(ADAPT_SYSTEM_PROMPT).toContain('Дословное копирование запрещено');
    expect(ADAPT_SYSTEM_PROMPT).toContain(
      'НЕ должны пережить пересказ ни в одной форме',
    );
    expect(ADAPT_SYSTEM_PROMPT).toContain(
      'Латинские имена собственные, названия продуктов/библиотек/палитр/шрифтов, идентификаторы и инлайн-код (обратные кавычки)',
    );
    expect(ADAPT_SYSTEM_PROMPT).toContain('заменяй описаниями (правило 2) или транслитом');
  });
});

describe('renderAdapted — дословные фенсы (v7)', () => {
  it('verbatim ```-блок проходит renderAdapted без изменений (stripLeadingHeadings + humanizeIsoDates его не ломают)', () => {
    const sections = splitForAdapt('# A\n\naaa\n');
    const fence = [
      'Ниже — схема, он в вкладке Контент.',
      '',
      '```text',
      'docs/',
      '├── spec-2026-11-09.md',
      '│   └── README-2026-11-12.md',
      '```',
    ].join('\n');
    expect(renderAdapted(sections, [fence])).toBe(`# A\n\n${fence}\n`);
  });

  it('ISO-даты внутри фенса не человеклизированы, в прозе до и после фенса — человеклизированы', () => {
    const sections = splitForAdapt('## S\n\nbody\n');
    const text = [
      'Создано 2026-11-09.',
      '',
      '```',
      'дата = "2026-11-09"',
      '2026-11-12',
      '```',
      '',
      'Обновлено 2026-11-12.',
    ].join('\n');
    expect(renderAdapted(sections, [text])).toBe(
      [
        '## S\n',
        'Создано 9 ноября 2026 года.',
        '',
        '```',
        'дата = "2026-11-09"',
        '2026-11-12',
        '```',
        '',
        'Обновлено 12 ноября 2026 года.',
        '',
      ].join('\n'),
    );
  });

  it('текст, начинающийся сразу с фенса, не трогается stripLeadingHeadings (``` — не заголовок, # внутри фенса — тоже)', () => {
    const sections = splitForAdapt('## S\n\nbody\n');
    const fence = ['~~~', '# not-a-heading 2026-11-09', '~~~'].join('\n');
    expect(renderAdapted(sections, [fence])).toBe(`## S\n\n${fence}\n`);
  });
});

describe('adaptCacheHash — ключ кэша', () => {
  it('детерминирован; путь/mtime/модель/профиль/версия промпта меняют хеш', () => {
    const h = (p: string, m: number, mo: string, pid?: string) => adaptCacheHash(p, m, mo, pid);
    expect(h('C:\\a.md', 1, 'm1')).toBe(h('C:\\a.md', 1, 'm1'));
    expect(h('C:\\a.md', 2, 'm1')).not.toBe(h('C:\\a.md', 1, 'm1'));
    expect(h('C:\\b.md', 1, 'm1')).not.toBe(h('C:\\a.md', 1, 'm1'));
    expect(h('C:\\a.md', 1, 'm2')).not.toBe(h('C:\\a.md', 1, 'm1'));
    // profile switch = разные кэши (spec §12.5)
    expect(h('C:\\a.md', 1, 'm1', 'litra')).not.toBe(h('C:\\a.md', 1, 'm1', 'claude'));
    expect(PROMPT_VERSION).toBe(12);
  });

  it('формула: sha1(path + mtime + profileId/model + p<PROMPT_VERSION>) — v1-вызов даёт default/', () => {
    const sha = (s: string): string => createHash('sha1').update(s).digest('hex');
    // дефолтный профиль (v1-совместимость вызова) — ключ с префиксом 'default/'
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).toBe(sha('C:\\a.md\n1\ndefault/m1\np12'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1', 'litra')).toBe(sha('C:\\a.md\n1\nlitra/m1\np12'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\nm1\np12')); // старый формат умер
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np11'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np10'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np9'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np8'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np7'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np6'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np5'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np4'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np3'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np2'));
    expect(adaptCacheHash('C:\\a.md', 1, 'm1')).not.toBe(sha('C:\\a.md\n1\ndefault/m1\np1'));
  });
});

describe('adaptContentHash — ключ дискового кэша по контенту (/api/adapt-text)', () => {
  const sha = (s: string): string => createHash('sha1').update(s).digest('hex');

  it('формула: sha1(sha1(content) + profileId/model + p<PROMPT_VERSION>)', () => {
    expect(adaptContentHash('некий контент', 'm1')).toBe(sha(`${sha('некий контент')}\ndefault/m1\np12`));
    expect(adaptContentHash('некий контент', 'm1', 'claude')).toBe(sha(`${sha('некий контент')}\nclaude/m1\np12`));
  });

  it('p12 инвалидирует v11-, v10-, v9- и все прежние content-записи; контент/модель/профиль меняют ключ', () => {
    const digest = sha('некий контент');
    expect(adaptContentHash('некий контент', 'm1')).not.toBe(sha(`${digest}\ndefault/m1\np11`));
    expect(adaptContentHash('некий контент', 'm1')).not.toBe(sha(`${digest}\ndefault/m1\np10`));
    expect(adaptContentHash('некий контент', 'm1')).not.toBe(sha(`${digest}\ndefault/m1\np9`));
    expect(adaptContentHash('некий контент', 'm1')).not.toBe(sha(`${digest}\ndefault/m1\np8`));
    expect(adaptContentHash('некий контент', 'm2')).not.toBe(adaptContentHash('некий контент', 'm1'));
    expect(adaptContentHash('другой контент', 'm1')).not.toBe(adaptContentHash('некий контент', 'm1'));
    expect(adaptContentHash('некий контент', 'm1', 'litra')).not.toBe(adaptContentHash('некий контент', 'm1', 'claude'));
    expect(adaptContentHash('некий контент', 'm1')).toBe(adaptContentHash('некий контент', 'm1'));
  });
});

// ── per-section кэш (инкрементальность, приёмка 2026-11-14) ──────────────────────

describe('sectionCacheKey — хеш-ключ секции', () => {
  const body = 'Текст секции.';
  const KEY = 'C:\\docs\\a.md';

  it('ключ = sha1(sha1(body) + profileId/model + sourcePath + p<PROMPT_VERSION>) — формула зафиксирована', () => {
    const sha = (s: string): string => createHash('sha1').update(s).digest('hex');
    expect(sectionCacheKey(body, 'm1', KEY)).toBe(sha(`${sha(body)}\ndefault/m1\n${KEY}\np${PROMPT_VERSION}`));
    expect(sectionCacheKey(body, 'm1', KEY, 'litra')).toBe(sha(`${sha(body)}\nlitra/m1\n${KEY}\np${PROMPT_VERSION}`));
  });

  it('каждый влияющий на вывод аргумент (body/model/профиль/путь) меняет ключ', () => {
    const k = sectionCacheKey(body, 'm1', KEY);
    expect(sectionCacheKey(body + '!', 'm1', KEY)).not.toBe(k);
    expect(sectionCacheKey(body, 'm2', KEY)).not.toBe(k);
    expect(sectionCacheKey(body, 'm1', 'C:\\docs\\b.md')).not.toBe(k);
    expect(sectionCacheKey(body, 'm1', KEY, 'claude')).not.toBe(k); // profile switch = другой кэш
  });

  it('content-режим (sourcePath = "") — отдельная запись: user-сообщение другое, вывод другой', () => {
    expect(sectionCacheKey(body, 'm1', '')).not.toBe(sectionCacheKey(body, 'm1', KEY));
  });

  it('секционный ключ содержит версию промпта p12 (v11-записи протухли — промпт изменился)', () => {
    const sha = (s: string): string => createHash('sha1').update(s).digest('hex');
    expect(sectionCacheKey(body, 'm1', KEY)).toBe(sha(`${sha(body)}\ndefault/m1\n${KEY}\np12`));
    expect(sectionCacheKey(body, 'm1', KEY)).not.toBe(sha(`${sha(body)}\ndefault/m1\n${KEY}\np11`));
    expect(sectionCacheKey(body, 'm1', KEY)).not.toBe(sha(`${sha(body)}\ndefault/m1\n${KEY}\np10`));
    expect(sectionCacheKey(body, 'm1', KEY)).not.toBe(sha(`${sha(body)}\ndefault/m1\n${KEY}\np9`));
    expect(sectionCacheKey(body, 'm1', KEY)).not.toBe(sha(`${sha(body)}\ndefault/m1\n${KEY}\np8`));
  });
});

describe('adaptDocument — per-section кэш: инкрементальная переадаптация', () => {
  const llm = { baseUrl: 'https://gw/v1', model: 'm', key: 'k' };
  const SRC = 'C:\\docs\\spec.md';
  const MD1 = '# A\n\naaa\n\n## B\n\nbbb\n\n### C\n\nccc\n';
  const MD2 = '# A\n\naaa\n\n## B\n\nbbb-изменено\n\n### C\n\nccc\n';

  /**
   * Fake gateway: ответ = «пересказ:<тело чанка>» — детерминирован по user-сообщению,
   * поэтому хит кэша и свежий прогон дают бит-в-бит одинаковый текст.
   * failAt — номер вызова (1-based), на котором gateway отвечает 502.
   */
  function echoLlm(failAt = Infinity): { fetch: LlmFetch; users: string[]; systems: string[] } {
    const users: string[] = [];
    const systems: string[] = [];
    const fetch: LlmFetch = async (_url, init) => {
      const body = JSON.parse(init.body) as { messages: { role: string; content: string }[] };
      systems.push(body.messages.find((m) => m.role === 'system')!.content);
      const user = body.messages.at(-1)!.content;
      users.push(user);
      if (users.length >= failAt) {
        return { ok: false, status: 502, text: async () => 'bad gateway' } satisfies LlmResponseLike;
      }
      const chunk = user.slice(user.indexOf('\n\n') + 2);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: `пересказ:${chunk}` } }] }),
      };
    };
    return { fetch, users, systems };
  }

  function mkCacheDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sr-seccache-'));
  }

  it('приёмка (а): первый прогон — N вызовов, N секционных файлов, контент как без кэша', async () => {
    const dir = mkCacheDir();
    try {
      const sections = splitForAdapt(MD1);
      const f = echoLlm();
      const withCache = await adaptDocument(sections, SRC, llm, f.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(withCache.ok).toBe(true);
      expect(f.users).toHaveLength(3);
      expect(fs.readdirSync(dir).sort()).toEqual(
        sections.map((s) => `${sectionCacheKey(s.body, llm.model, SRC)}.md`).sort(),
      );
      // тот же контент, что chained-прогон без кэша (тот же fake → те же куски)
      const plain = echoLlm();
      const noCache = await adaptDocument(sections, SRC, llm, plain.fetch);
      if (!withCache.ok || !noCache.ok) throw new Error('unexpected fail');
      expect(noCache.content).toBe(withCache.content);
      // в секционном файле — кусок модели без заголовка (заголовок навешивает renderAdapted)
      expect(
        fs.readFileSync(path.join(dir, `${sectionCacheKey('aaa', llm.model, SRC)}.md`), 'utf8'),
      ).toBe('пересказ:aaa');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('приёмка (б): правка одной секции → ровно 1 вызов, прочие куски из кэша, заголовки и порядок на месте', async () => {
    const dir = mkCacheDir();
    try {
      const f1 = echoLlm();
      await adaptDocument(splitForAdapt(MD1), SRC, llm, f1.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f1.users).toHaveLength(3);

      const f2 = echoLlm();
      const progress: number[] = [];
      const r2 = await adaptDocument(splitForAdapt(MD2), SRC, llm, f2.fetch, (d) => progress.push(d), {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(r2.ok).toBe(true);
      expect(f2.users).toHaveLength(1); // только изменённая секция
      expect(f2.users[0]).toContain('bbb-изменено');
      if (!r2.ok) throw new Error('unexpected fail');
      expect(r2.content).toBe(
        '# A\n\nпересказ:aaa\n\n## B\n\nпересказ:bbb-изменено\n\n### C\n\nпересказ:ccc\n',
      );
      // pre-pass: хиты (A, C) засчитаны сразу, до обращения к gateway
      expect(progress).toEqual([2, 3]);
      expect(fs.readdirSync(dir)).toHaveLength(4); // 3 прежних + 1 новая секция
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('кэш-режим: контекст предыдущего куска НЕ отправляется (каждая секция — независимый вызов)', async () => {
    const dir = mkCacheDir();
    try {
      const f = echoLlm();
      await adaptDocument(splitForAdapt(MD1), SRC, llm, f.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f.systems.every((s) => s === ADAPT_SYSTEM_PROMPT)).toBe(true);
      expect(f.systems.every((s) => !s.includes('Контекст предыдущего'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('одинаковые тела секций за прогон адаптируются один раз (in-run дедупликация)', async () => {
    const dir = mkCacheDir();
    try {
      const sections = splitForAdapt('# A\n\nповтор\n\n## B\n\nповтор\n');
      expect(sections).toHaveLength(2);
      const f = echoLlm();
      const r = await adaptDocument(sections, SRC, llm, f.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f.users).toHaveLength(1);
      if (!r.ok) throw new Error('unexpected fail');
      expect(r.content).toBe('# A\n\nпересказ:повтор\n\n## B\n\nпересказ:повтор\n');
      expect(fs.readdirSync(dir)).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ошибка на секции: ok:false «секция N/M», успешно адаптированные — в кэше, упавшая — нет', async () => {
    const dir = mkCacheDir();
    try {
      const sections = splitForAdapt(MD1);
      const f = echoLlm(2);
      const r = await adaptDocument(sections, SRC, llm, f.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('unexpected ok');
      expect(r.error).toContain('секция 2/3');
      expect(r.error).toContain('http');
      // только секция A успела закешироваться
      expect(fs.readdirSync(dir)).toEqual([`${sectionCacheKey('aaa', llm.model, SRC)}.md`]);
      // повторный прогон: A — хит, B и C — по одному вызову
      const f2 = echoLlm();
      const r2 = await adaptDocument(sections, SRC, llm, f2.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f2.users).toHaveLength(2);
      expect(r2.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('приёмка (д): каталог кэша удалён → полная переадаптация с тем же результатом', async () => {
    const dir = mkCacheDir();
    try {
      const sections = splitForAdapt(MD1);
      const r1 = await adaptDocument(sections, SRC, llm, echoLlm().fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      fs.rmSync(dir, { recursive: true, force: true });

      const f2 = echoLlm();
      const r2 = await adaptDocument(sections, SRC, llm, f2.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f2.users).toHaveLength(3); // полный прогон, деградация без ошибки
      if (!r1.ok || !r2.ok) throw new Error('unexpected fail');
      expect(r2.content).toBe(r1.content);
      expect(fs.readdirSync(dir)).toHaveLength(3); // кэш восстановился
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('без useSectionCache — секционные файлы не пишутся (chained-режим не затронут)', async () => {
    const dir = mkCacheDir();
    try {
      await adaptDocument(splitForAdapt(MD1), SRC, llm, echoLlm().fetch, undefined, { cacheDir: dir });
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('switch профиля: секционные кэши разделены (profileId входит в ключ)', async () => {
    const dir = mkCacheDir();
    try {
      const sections = splitForAdapt(MD1);
      const f1 = echoLlm();
      await adaptDocument(sections, SRC, { ...llm, profileId: 'litra' }, f1.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f1.users).toHaveLength(3);
      // тот же прогон под другим профилем — ни одного хита, полный прогон
      const f2 = echoLlm();
      await adaptDocument(sections, SRC, { ...llm, profileId: 'claude' }, f2.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f2.users).toHaveLength(3);
      expect(fs.readdirSync(dir)).toHaveLength(6);
      // возврат к 'litra' — прежние хиты живы (полностью из кэша)
      const f3 = echoLlm();
      const r3 = await adaptDocument(sections, SRC, { ...llm, profileId: 'litra' }, f3.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f3.users).toHaveLength(0);
      expect(r3.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sectionCacheDir(home) — home/adapt/sections (рядом с doc-кэшем home/adapt/<hash>.md)', () => {
    expect(sectionCacheDir('C:\\home')).toBe(path.join('C:\\home', 'adapt', 'sections'));
  });
});

// ── статика в обход модели (v9, reality sync 2026-11-14) ─────────────────────────

describe('extractStaticBlocks — вырезание статики под маркеры ⟦CTN:N⟧', () => {
  it('fenced-блок с info-string изымается целиком (с фенсами), на его месте маркер отдельной строкой', () => {
    const body = ['Проза.', '', '```ts', 'const a = 1;', '', 'бланк', '```', '', 'Хвост.'].join('\n');
    const { text, blocks } = extractStaticBlocks(body);
    expect(blocks).toEqual(['```ts\nconst a = 1;\n\nбланк\n```']);
    expect(text).toBe('Проза.\n\n⟦CTN:1⟧\n\nХвост.');
  });

  it('~~~-фенс: ``` внутри — содержимое, закрывает только ~~~; numbering — по порядку появления', () => {
    const body = ['~~~', '```', 'x', '~~~', '', '| a |', '| - |', '| 1 |'].join('\n');
    const { text, blocks } = extractStaticBlocks(body);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toBe('~~~\n```\nx\n~~~');
    expect(blocks[1]).toBe('| a |\n| - |\n| 1 |');
    expect(text).toBe('⟦CTN:1⟧\n\n⟦CTN:2⟧');
  });

  it('закрывающий фенс короче открывающего — не закрытие; ````` закрывает ````', () => {
    const body = ['````', '```', '````', 'после'].join('\n');
    const { blocks } = extractStaticBlocks(body);
    expect(blocks).toEqual(['````\n```\n````']);
  });

  it('незакрытый фенс — блок до конца тела, контент не теряется', () => {
    const body = ['до', '', '```', 'x = 1'].join('\n');
    const { text, blocks } = extractStaticBlocks(body);
    expect(blocks).toEqual(['```\nx = 1']);
    expect(text).toBe('до\n\n⟦CTN:1⟧');
  });

  it('GFM-таблица с выравниваниями изымается полностью; таблица внутри фенса — не трогается', () => {
    const table = ['| Приложение | Тип |', '| :--- | ---: |', '| Clip Studio Paint EX | растровый |'].join('\n');
    const { text, blocks } = extractStaticBlocks(`Обзор:\n\n${table}\n\nВ коде:\n\n\`\`\`\n${table}\n\`\`\``);
    expect(blocks).toEqual([table, '```\n' + table + '\n```']);
    expect(text).toBe('Обзор:\n\n⟦CTN:1⟧\n\nВ коде:\n\n⟦CTN:2⟧');
  });

  it('не таблица: одиночная строка с |, runs без separator-row, «|» в середине строки, setext «---»', () => {
    for (const body of ['вертикаль | в тексте', '| одна строка без separator', 'a | b\nc | d', 'Setext\n======\n---\nпосле']) {
      const { text, blocks } = extractStaticBlocks(body);
      expect(blocks, body).toEqual([]);
      expect(text, body).toBe(body);
    }
  });

  it('текст без статики — identity (text === body, blocks пуста)', () => {
    const body = 'Обычная проза.\n\nВторой абзац с `инлайн-кодом` и [ссылкой](C:\\a.md).';
    expect(extractStaticBlocks(body)).toEqual({ text: body, blocks: [] });
  });
});

describe('restoreStaticBlocks — возврат блоков по номеру', () => {
  const blocks = ['```\ncode 1\n```', '| t |\n| - |\n| 2 |'];

  it('счастливый путь: маркеры на своих строках (в т.ч. с пустыми строками-обрамлением) → блоки на месте', () => {
    expect(restoreStaticBlocks('проза\n\n⟦CTN:1⟧\n\nсередина\n\n⟦CTN:2⟧\n\nхвост', blocks)).toBe(
      'проза\n\n```\ncode 1\n```\n\nсередина\n\n| t |\n| - |\n| 2 |\n\nхвост',
    );
  });

  it('маркер с ведущими/концевыми пробелами — trim-safe', () => {
    expect(restoreStaticBlocks('  ⟦CTN:1⟧  \nтекст', [blocks[0]!])).toBe('```\ncode 1\n```\n\nтекст');
  });

  it('(а) маркер пропал/приклеен → недостающие блоки дописаны в КОНЕЦ в исходном порядке', () => {
    expect(restoreStaticBlocks('только проза', blocks)).toBe(
      'только проза\n\n```\ncode 1\n```\n\n| t |\n| - |\n| 2 |',
    );
    // приклеенный маркер считается пропавшим: вычищается из строки, блок — в конец
    expect(restoreStaticBlocks('проза ⟦CTN:2⟧', blocks)).toBe(
      'проза\n\n```\ncode 1\n```\n\n| t |\n| - |\n| 2 |',
    );
  });

  it('(а) маркер приклеен к тексту (не отдельной строкой) → блок в конце, маркер вычищен', () => {
    expect(restoreStaticBlocks('см. ⟦CTN:1⟧ ниже', [blocks[0]!])).toBe('см.  ниже\n\n```\ncode 1\n```');
  });

  it('(б) лишние маркеры (номер вне диапазона) — строки удаляются, пустота вокруг схлопнута', () => {
    expect(restoreStaticBlocks('до\n\n⟦CTN:99⟧\n\n⟦CTN:1⟧', [blocks[0]!])).toBe('до\n\n```\ncode 1\n```');
  });

  it('(в) дубликаты маркера — первое вхождение заменяется, остальные удаляются', () => {
    expect(restoreStaticBlocks('⟦CTN:1⟧\nтекст\n⟦CTN:1⟧', [blocks[0]!])).toBe('```\ncode 1\n```\n\nтекст');
  });

  it('пустые blocks — маркеры-галлюцинации вычищаются, текст без маркеров identity', () => {
    expect(restoreStaticBlocks('чистый текст', [])).toBe('чистый текст');
    expect(restoreStaticBlocks('текст ⟦CTN:1⟧', [])).toBe('текст');
  });
});

describe('adaptDocument — статика в обход модели (v9, живая приёмка)', () => {
  interface Call {
    messages: { role: string; content: string }[];
  }
  function fakeLlm(onCall: (n: number, user: string) => string): { fetch: LlmFetch; calls: Call['messages'][] } {
    const calls: Call['messages'][] = [];
    const fetch: LlmFetch = async (_url, init) => {
      const body = JSON.parse(init.body) as { messages: { role: string; content: string }[] };
      const n = calls.length;
      calls.push(body.messages);
      const user = body.messages.filter((m) => m.role === 'user').at(-1)!.content;
      const content = onCall(n + 1, user);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
      } satisfies LlmResponseLike;
    };
    return { fetch, calls };
  }

  const llm = { baseUrl: 'https://gw/v1', model: 'm', key: 'k' };
  const SRC = 'C:\\docs\\tools.md';

  const TABLE = [
    '| Инструмент | Класс |',
    '| --- | :--- |',
    '| Clip Studio Paint EX | растровый редактор |',
    '| DaVinci Resolve | видеомонтаж |',
  ].join('\n');
  const MD = `# Инструменты\n\nОбзор инструментов:\n\n${TABLE}\n\nПример:\n\n\`\`\`ps1\n$name = "Star (web-app)"\n\`\`\`\n\nЗаключение.\n`;

  it('user-сообщение НЕ содержит статику, содержит маркеры и правило; итог — ДОСЛОВНЫЕ блоки, заголовки на месте', async () => {
    const f = fakeLlm(() => 'Инструменты описаны ниже.\n\n⟦CTN:1⟧\n\nПример кода:\n\n⟦CTN:2⟧\n\nЗаключение.');
    const r = await adaptDocument(splitForAdapt(MD), SRC, llm, f.fetch);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const user = f.calls[0]!.at(-1)!.content;
    expect(user).not.toContain('Clip Studio Paint');
    expect(user).not.toContain('DaVinci Resolve');
    expect(user).not.toContain('| Инструмент |');
    expect(user).not.toContain('$name');
    expect(user).toContain('⟦CTN:1⟧');
    expect(user).toContain('⟦CTN:2⟧');
    expect(user).toContain(STATIC_MARKER_RULE);
    expect(r.content).toBe(
      '# Инструменты\n\nИнструменты описаны ниже.\n\n' +
        TABLE +
        '\n\nПример кода:\n\n```ps1\n$name = "Star (web-app)"\n```\n\nЗаключение.\n',
    );
    // транслитерации содержимого статически нет — оригинальная латиница дословно
    expect(r.content).toContain('Clip Studio Paint EX');
    expect(user).toContain('Путь-база для ссылок на оригинал: ' + SRC);
  });

  it('ленивая модель проглотила оба маркера → блоки дописаны в конец секции в исходном порядке', async () => {
    const f = fakeLlm(() => 'Сплошной пересказ без маркеров.');
    const r = await adaptDocument(splitForAdapt(MD), SRC, llm, f.fetch);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.content).toBe(
      '# Инструменты\n\nСплошной пересказ без маркеров.\n\n' + TABLE + '\n\n```ps1\n$name = "Star (web-app)"\n```\n',
    );
  });

  it('кэш-режим: в секционный файл пишется восстановленный кусок, повторный прогон — без gateway, тот же контент', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-static-cache-'));
    try {
      const sections = splitForAdapt(MD);
      const modelReply = 'Обзор.\n\n⟦CTN:1⟧\n\n⟦CTN:2⟧';
      const f1 = fakeLlm(() => modelReply);
      const r1 = await adaptDocument(sections, SRC, llm, f1.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f1.calls).toHaveLength(1);
      if (!r1.ok) throw new Error('unexpected fail');
      expect(r1.content).toContain(TABLE);

      const files = fs.readdirSync(dir);
      expect(files).toHaveLength(1);
      const stored = fs.readFileSync(path.join(dir, files[0]!), 'utf8');
      expect(stored).toContain('Clip Studio Paint EX'); // восстановленный, не маркерный
      expect(stored).not.toContain('⟦CTN:1⟧');

      const f2 = fakeLlm(() => 'не должен вызываться');
      const r2 = await adaptDocument(sections, SRC, llm, f2.fetch, undefined, {
        useSectionCache: true,
        cacheDir: dir,
      });
      expect(f2.calls).toHaveLength(0);
      if (!r2.ok) throw new Error('unexpected fail');
      expect(r2.content).toBe(r1.content);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('секция без статики — user-сообщение без правила маркеров (формат как в p8-era тестах)', async () => {
    const f = fakeLlm(() => 'проза');
    await adaptDocument(splitForAdapt('# A\n\nпросто текст\n'), SRC, llm, f.fetch);
    const user = f.calls[0]!.at(-1)!.content;
    expect(user).toBe(`Путь-база для ссылок на оригинал: ${SRC}\n\nпросто текст`);
  });
});
