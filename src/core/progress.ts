import type { WordView } from './engine';
import type { ReadingProgram } from './types';

interface WordOffsets {
  starts: number[][];
  total: number;
}

export function buildWordOffsets(program: ReadingProgram): WordOffsets {
  let total = 0;
  const starts = program.sections.map((section) => section.blocks.map((block) => {
    const start = total;
    if (block.kind === 'words') total += block.words.length;
    return start;
  }));
  return { starts, total };
}

export function readingFraction(offsets: WordOffsets, view?: WordView): number | undefined {
  if (!view || offsets.total === 0) return undefined;
  const start = offsets.starts[view.sectionIdx]?.[view.blockIdx];
  if (start === undefined) return undefined;
  // На статическом блоке wordIdx = −1: засчитываем только слова до него.
  return (start + view.wordIdx + 1) / offsets.total;
}

export interface ProgressState {
  path: string;
  mtimeMs: number;
  view: WordView;
  wpm: number;
  updatedAt: string;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function serializeProgress(p: ProgressState): string {
  return JSON.stringify(p);
}

export function deserializeProgress(s: string): ProgressState | null {
  let raw: unknown;
  try { raw = JSON.parse(s); } catch { return null; }
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const v = r.view as Record<string, unknown> | undefined;
  // Контракт engine ↔ progress: RsvpEngine позиционирует static-блок как wordIdx: -1
  // (слоев в нём нет). Поэтому wordIdx >= -1 легален; -1 — ДОПУСТИМО ТОЛЬКО как
  // соглашение о static-блоке, для words-блока это несуществующая позиция
  // (её отсекает потребительская валидация против собранной программы, T11a).
  if (
    typeof r.path !== 'string' || !isNum(r.mtimeMs) ||
    !v || !isNum(v.sectionIdx) || !isNum(v.blockIdx) || !isNum(v.wordIdx) ||
    v.sectionIdx < 0 || v.blockIdx < 0 || v.wordIdx < -1 ||
    !isNum(r.wpm) || r.wpm < 50 || r.wpm > 1200 ||
    typeof r.updatedAt !== 'string'
  ) return null;
  return {
    path: r.path, mtimeMs: r.mtimeMs, wpm: r.wpm, updatedAt: r.updatedAt,
    view: { sectionIdx: v.sectionIdx, blockIdx: v.blockIdx, wordIdx: v.wordIdx },
  };
}

export function isSameDocument(p: ProgressState, path: string, mtimeMs: number): boolean {
  return p.path === path && p.mtimeMs === mtimeMs;
}
