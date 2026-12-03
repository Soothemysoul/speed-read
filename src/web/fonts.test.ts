import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FONT_FACES_CSS } from './fonts.ts';

/**
 * Spec §10: RSVP — IBM Plex Mono 700, UI — Golos Text 400–700, обе с кириллицей,
 * self-host (CSP font-src 'self'). Тест — контракт CSS-строки: семейства,
 * пути /fonts/*.woff2, font-display: swap, unicode-range (cyrillic+latin) —
 * и физическое наличие каждого указанного файла в publicDir (иначе @font-face
 * тихо падает в fallback, ровно та ошибка, из-за которой писался тест).
 */

const url = (name: RegExp): string[] => [...FONT_FACES_CSS.matchAll(name)].map((m) => m[1]);

describe('FONT_FACES_CSS (spec §10)', () => {
  it('объява оба семейства', () => {
    expect(FONT_FACES_CSS).toContain("font-family:'IBM Plex Mono'");
    expect(FONT_FACES_CSS).toContain("font-family:'Golos Text'");
  });

  it('все url — /fonts/*.woff2, без внешних хостов (CSP font-src self)', () => {
    const urls = url(/url\('([^']+)'\)/g);
    expect(urls.length).toBeGreaterThanOrEqual(4);
    for (const u of urls) {
      expect(u, u).toMatch(/^\/fonts\/[\w.-]+\.woff2$/);
    }
    expect(FONT_FACES_CSS).not.toMatch(/https?:/);
  });

  it('каждый указанный woff2 лежит в publicDir и это валидный wOF2', () => {
    for (const u of new Set(url(/url\('([^']+)'\)/g))) {
      const file = path.resolve('src/web/public', u.slice(1).replace(/\//g, path.sep));
      expect(fs.existsSync(file), file).toBe(true);
      expect(fs.readFileSync(file).subarray(0, 4).toString('latin1'), file).toBe('wOF2');
    }
  });

  it('font-display: swap в каждом блоке', () => {
    const blocks = FONT_FACES_CSS.split('@font-face').slice(1);
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    for (const b of blocks) expect(b).toContain('font-display:swap');
  });

  it('Plex Mono — статики 500 и 700 (прототип грузит wght@500;700); Golos — ось 400 700', () => {
    const blocks = FONT_FACES_CSS.split('@font-face').slice(1);
    const plex = blocks.filter((b) => b.includes("'IBM Plex Mono'"));
    const golos = blocks.filter((b) => b.includes("'Golos Text'"));
    expect(plex.length).toBe(4); // (cyrillic + latin) × (500 + 700)
    for (const w of [500, 700]) {
      const subset = plex.filter((b) => b.includes(`font-weight:${w};`));
      expect(subset.length, `Plex Mono ${w}: cyrillic + latin`).toBe(2);
    }
    // веса не должны перекрываться: 500-блоки НЕ объявляют 700 и наоборот
    expect(plex.filter((b) => /font-weight:\d+( \d+)?;/.test(b)).length).toBe(4);
    expect(golos.length).toBe(2);
    for (const b of golos) expect(b).toContain('font-weight:400 700');
  });

  it('каждый вес Plex Mono указан в файле — 500 не рендерится жирным 700 (final review 1)', () => {
    // .wpmbox small / kbd / .rec-dir / .rec-ago рисуют font:500 'IBM Plex Mono';
    // без объявления 500 браузер синтетически утяжеляет до единственного 700.
    for (const w of [500, 700]) {
      expect(FONT_FACES_CSS).toContain(`font-family:'IBM Plex Mono';font-style:normal;font-weight:${w};`);
      expect(FONT_FACES_CSS).toContain(`/fonts/ibm-plex-mono-${w}-cyrillic.woff2`);
      expect(FONT_FACES_CSS).toContain(`/fonts/ibm-plex-mono-${w}-latin.woff2`);
    }
  });

  it('кириллица и латиница покрыты unicode-range в каждом блоке', () => {
    const blocks = FONT_FACES_CSS.split('@font-face').slice(1);
    for (const b of blocks) {
      expect(b, 'unicode-range').toContain('unicode-range:');
      const isCyr = b.includes('U+0400-045F');
      const isLat = b.includes('U+0000-00FF');
      expect(isCyr || isLat, 'доля — cyrillic или latin').toBe(true);
    }
    expect(blocks.filter((b) => b.includes('U+0400-045F')).length).toBe(3); // plex 500/700 + golos
    expect(blocks.filter((b) => b.includes('U+0000-00FF')).length).toBe(3);
  });
});
