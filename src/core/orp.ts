const LETTER = /[\p{L}\p{N}]/u;

/**
 * Правило точки фиксации (§11 п. 1, приёмка 2026-11-12 — настройка, дефолт 'third'):
 *  - 'third' — историческое Spritz-правило по БУКВАМ/цифрам L (пунктуация и
 *    пробелы не считаются): 1→0, 2..5→1, 6..9→2, 10..13→3, 14+→4 (core-v0.1, §4);
 *  - 'center' — середина слова: k = floor((L−1)/2) (план 3.5, решение №1).
 */
export type OrpRule = 'third' | 'center';

/**
 * Optimal Recognition Point: индекс целевой буквы по правилу `rule` (дефолт —
 * 'third', п. 1 §11 в силе как дефолт приёмкой 2026-11-12), отображённый
 * обратно в строку — позиция в массиве code points ([...text]), а не в UTF-16.
 * L=0 → 0.
 */
export function orpIndex(text: string, rule: OrpRule = 'third'): number {
  const chars = [...text];
  const letters: number[] = [];
  for (let i = 0; i < chars.length; i++) if (LETTER.test(chars[i])) letters.push(i);
  const L = letters.length;
  if (L === 0) return 0;
  const k =
    rule === 'center'
      ? Math.floor((L - 1) / 2)
      : L === 1 ? 0 : L <= 5 ? 1 : L <= 9 ? 2 : L <= 13 ? 3 : 4;
  return letters[Math.min(k, L - 1)];
}
