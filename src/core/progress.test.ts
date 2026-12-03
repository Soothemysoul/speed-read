import { describe, it, expect } from 'vitest';
import { serializeProgress, deserializeProgress, isSameDocument, type ProgressState } from './progress';

const p: ProgressState = {
  path: 'C:\\docs\\a.md', mtimeMs: 123, view: { sectionIdx: 2, blockIdx: 1, wordIdx: 7 },
  wpm: 425, updatedAt: new Date('2026-01-01').toISOString(),
};

describe('progress', () => {
  it('round-trip', () => expect(deserializeProgress(serializeProgress(p))).toEqual(p));
  it('мусор и неполные объекты → null', () => {
    expect(deserializeProgress('not json')).toBeNull();
    expect(deserializeProgress('{"path":"x"}')).toBeNull();
    expect(deserializeProgress('{"path":"x","mtimeMs":1,"view":{"sectionIdx":-1,"blockIdx":0,"wordIdx":0},"wpm":400,"updatedAt":"2026-01-01T00:00:00.000Z"}')).toBeNull();
    expect(deserializeProgress('{"path":"x","mtimeMs":1,"view":{"sectionIdx":0,"blockIdx":0,"wordIdx":0},"wpm":10,"updatedAt":"2026-01-01T00:00:00.000Z"}')).toBeNull(); // wpm < 50
  });
  it('isSameDocument: путь и mtime должны совпадать', () => {
    expect(isSameDocument(p, 'C:\\docs\\a.md', 123)).toBe(true);
    expect(isSameDocument(p, 'C:\\docs\\a.md', 999)).toBe(false);
  });
});

// ============ FINAL-WAVE B3: контракт progress ↔ engine для static-блоков (spec §5) ============
describe('FINAL-WAVE B3: wordIdx === -1 — легальная позиция static-блока', () => {
  const staticView: ProgressState = {
    path: 'C:\docs\b.md', mtimeMs: 5, view: { sectionIdx: 1, blockIdx: 0, wordIdx: -1 },
    wpm: 400, updatedAt: new Date('2026-01-02').toISOString(),
  };
  it('round-trip позиции static-блока (wordIdx: -1) валиден', () => {
    expect(deserializeProgress(serializeProgress(staticView))).toEqual(staticView);
  });
  it('wordIdx < -1 по-прежнему невалиден', () => {
    expect(deserializeProgress(serializeProgress({
      ...staticView, view: { sectionIdx: 1, blockIdx: 0, wordIdx: -2 },
    }))).toBeNull();
  });
  it('sectionIdx/blockIdx отрицательные — невалидны', () => {
    expect(deserializeProgress(serializeProgress({
      ...staticView, view: { sectionIdx: -1, blockIdx: 0, wordIdx: -1 },
    }))).toBeNull();
    expect(deserializeProgress(serializeProgress({
      ...staticView, view: { sectionIdx: 1, blockIdx: -1, wordIdx: -1 },
    }))).toBeNull();
  });
});
