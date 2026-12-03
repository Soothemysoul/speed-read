/**
 * Палитры SPA — дизайн-истина docs/design/prototype-v6.html (`const P`).
 * Токены ложатся на CSS-переменные --bg..--amber; бумага (C) — светлая тема.
 * Несогласованность с макетом ловит theme.test.ts (парсит prototype).
 */

export type PaletteKey = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

export interface Tokens {
  bg: string;
  panel: string;
  line: string;
  text: string;
  dim: string;
  orp: string;
  prog: string;
  amber: string;
}

/** Порядок токенов = имена CSS-переменных (--bg, --panel, ...). */
export const TOKEN_KEYS = ['bg', 'panel', 'line', 'text', 'dim', 'orp', 'prog', 'amber'] as const satisfies readonly (keyof Tokens)[];

export const PALETTES: Record<PaletteKey, Tokens> = {
  A: { bg: '#12151c', panel: '#1a1f29', line: '#2a3140', text: '#eef2f6', dim: '#8b97a8', orp: '#ffd23f', prog: '#7fd1ae', amber: '#d9a441' },
  B: { bg: '#16324f', panel: '#1e4066', line: '#24517e', text: '#eaf2fa', dim: '#8fb4cf', orp: '#ff8a5c', prog: '#a9d6e5', amber: '#ffcf9e' },
  C: { bg: '#f7f5f0', panel: '#ece7dc', line: '#ddd6c8', text: '#22262b', dim: '#8a8171', orp: '#c62f4b', prog: '#4e8975', amber: '#8a6d1a' },
  D: { bg: '#262a2e', panel: '#30353a', line: '#3a4046', text: '#f0f1f2', dim: '#9aa3ab', orp: '#f25c6b', prog: '#58c9a3', amber: '#c9a86b' },
  E: { bg: '#1c1a17', panel: '#26221e', line: '#332e28', text: '#efe6d8', dim: '#a99a83', orp: '#e0a458', prog: '#8faf8c', amber: '#c8b087' },
  F: { bg: '#101423', panel: '#181d33', line: '#232a45', text: '#e7e4f4', dim: '#8d93b8', orp: '#f56476', prog: '#7cc7ff', amber: '#b8a669' },
};

/** Светлая тема — только «бумага» C (prototype-v6: paper=C). */
export function isLightPalette(k: PaletteKey): boolean {
  return k === 'C';
}

export function applyPalette(k: PaletteKey, el: HTMLElement = document.documentElement): void {
  const tokens = PALETTES[k];
  for (const token of TOKEN_KEYS) el.style.setProperty(`--${token}`, tokens[token]);
  el.setAttribute('data-theme', isLightPalette(k) ? 'light' : 'dark');
}
