import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, beforeEach } from 'vitest';
import { PALETTES, TOKEN_KEYS, applyPalette, type PaletteKey } from './theme.ts';

/**
 * Палитры — «дизайн-истина» из docs/design/prototype-v6.html: тест сверяет
 * PALETTES ключ-в-ключ НЕ с захардкоженными hex'ами, а с самим prototype
 * (его `const P = {...}`), чтобы смена дизайна ловилась.red, а не молча
 * разъезжалась.
 */

// jsdom-проект меняет import.meta.url на http://localhost — поэтому от корня
// репозитория (vitest запускается из него; cwd проекта — тот же).
const PROTOTYPE = path.resolve('docs/design/prototype-v6.html');

interface PrototypePalette {
  [token: string]: string;
}

/** Вытаскивает const P={...} из prototype и парсит в Record<'A'..'F', tokens>. */
function parsePrototypePalettes(): Record<string, PrototypePalette> {
  if (!fs.existsSync(PROTOTYPE)) throw new Error(`нет макета: ${PROTOTYPE} (тест ждёт его от корня репозитория)`);
  const html = fs.readFileSync(PROTOTYPE, 'utf8');
  const pBlock = /const P=\{([\s\S]*?)\n\};/.exec(html);
  if (!pBlock) throw new Error('prototype-v6: не найден блок `const P={...}` — проверь макет');
  const out: Record<string, PrototypePalette> = {};
  for (const line of pBlock[1].split('\n')) {
    const m = /^\s*([A-F]):\{([^}]*)\},?\s*$/.exec(line);
    if (!m) continue;
    const tokens: PrototypePalette = {};
    for (const kv of m[2].matchAll(/(\w+):\s*'(#[0-9a-fA-F]{6})'/g)) tokens[kv[1]] = kv[2];
    out[m[1]] = tokens;
  }
  return out;
}

describe('PALETTES ↔ prototype-v6 (design truth)', () => {
  const proto = parsePrototypePalettes();

  it('prototype содержит ровно A–F с восемью токенами', () => {
    expect(Object.keys(proto).sort()).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    for (const [k, tokens] of Object.entries(proto)) {
      expect(Object.keys(tokens).sort(), `palette ${k} tokens`).toEqual([...TOKEN_KEYS].sort());
    }
  });

  it('каждая палитра key-в-key совпадает с prototype по hex-ам', () => {
    const keys = Object.keys(PALETTES) as PaletteKey[];
    expect(keys.slice().sort()).toEqual(Object.keys(proto).sort());
    for (const k of keys) {
      const expected = proto[k];
      const actual = PALETTES[k] as unknown as Record<string, string>;
      for (const token of TOKEN_KEYS) {
        expect(actual[token], `${k}.${token}`).toBe(expected[token]);
      }
    }
  });
});

describe('applyPalette', () => {
  let el: HTMLElement;
  beforeEach(() => {
    el = document.createElement('div');
    document.body.append(el);
    return () => el.remove();
  });

  it('ставит CSS-переменные --bg..--amber на элемент', () => {
    applyPalette('B', el);
    const p = PALETTES.B;
    for (const token of TOKEN_KEYS) {
      expect(el.style.getPropertyValue(`--${token}`), `--${token}`).toBe(p[token]);
    }
  });

  it('data-theme: C → light, остальные → dark', () => {
    applyPalette('C', el);
    expect(el.getAttribute('data-theme')).toBe('light');
    applyPalette('A', el);
    expect(el.getAttribute('data-theme')).toBe('dark');
    applyPalette('F', el);
    expect(el.getAttribute('data-theme')).toBe('dark');
  });

  it('без el по умолчанию — document.documentElement', () => {
    applyPalette('D');
    expect(document.documentElement.style.getPropertyValue('--orp')).toBe(PALETTES.D.orp);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });
});
