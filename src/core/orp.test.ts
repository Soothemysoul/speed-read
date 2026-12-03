import { describe, it, expect } from 'vitest';
import { orpIndex, type OrpRule } from './orp';

// §11 п. 1 (приёмка 2026-11-12, владелец): правило НАСТРАИВАЕМОЕ, дефолт —
// 'third' (историческое Spritz-правило по БУКВАМ, core-v0.1 / §4: L=1→0,
// 2–5→1, 6–9→2, 10–13→3, 14+→4). 'center' — середина слова k=floor((L−1)/2)
// (план 3.5, решение №1 — владелец попробовал и вернулся к 1/3). В обоих
// правилах L — число букв/цифр (пунктуация и пробелы не считаются), индекс
// k-й буквы проектируется обратно в массив code points [...text], не UTF-16.

describe("orpIndex — 'third' (Spritz по буквам, дефолт)", () => {
  it('дефолтный аргумент === "third"', () => {
    for (const t of ['a', 'загадок', '—', 'несостоятельность', 'a💾bcdef']) {
      expect(orpIndex(t), t).toBe(orpIndex(t, 'third'));
    }
  });

  it('L===0 → 0; L===1 → 0', () => {
    expect(orpIndex('', 'third')).toBe(0);
    expect(orpIndex('—', 'third')).toBe(0); // ни одной буквы
    expect(orpIndex('a', 'third')).toBe(0);
    expect(orpIndex('Я', 'third')).toBe(0);
  });

  it('таблица: 2–5 → 1', () => {
    for (const L of [2, 3, 4, 5]) {
      expect(orpIndex('a'.repeat(L), 'third'), `L=${L}`).toBe(1);
    }
  });

  it('таблица: 6–9 → 2', () => {
    for (const L of [6, 7, 8, 9]) {
      expect(orpIndex('a'.repeat(L), 'third'), `L=${L}`).toBe(2);
    }
  });

  it('таблица: 10–13 → 3', () => {
    for (const L of [10, 11, 12, 13]) {
      expect(orpIndex('a'.repeat(L), 'third'), `L=${L}`).toBe(3);
    }
  });

  it('таблица: 14+ → 4 (потолок правила, не растёт с L)', () => {
    for (const L of [14, 16, 20, 50]) {
      expect(orpIndex('a'.repeat(L), 'third'), `L=${L}`).toBe(4);
    }
  });

  it('кириллица: «загадок» (7 букв) → 2, буква «г»', () => {
    const t = 'загадок';
    const i = orpIndex(t, 'third');
    expect(i).toBe(2);
    expect([...t][i]).toBe('г');
  });

  it('проекция: пунктуация/дефисы не считаются, индекс — в строку', () => {
    expect(orpIndex('понимание,', 'third')).toBe(2); // 9 букв → 2, запятая не сдвигает
    expect(orpIndex('—привет', 'third')).toBe(3);    // 6 букв → 2-я буква «и», индекс 3 в строке
    // «рельсы-направляющие»: 17 букв (дефис — не буква) → 14+ → 4 → «с»
    const t = 'рельсы-направляющие';
    expect(orpIndex(t, 'third')).toBe(4);
    expect([...t][4]).toBe('с');
  });

  it('юникод: индекс — позиция code point, суррогаты не ломают', () => {
    expect(orpIndex('a💾bcdef', 'third')).toBe(3); // 6 букв → k2 = «c» (code point 3, эмодзи пропущен)
    expect(orpIndex('💾💾💾💾💾', 'third')).toBe(0); // букв нет
  });
});

describe("orpIndex — 'center' (середина слова, план 3.5)", () => {
  it('L===0→0, L===1→0', () => {
    expect(orpIndex('', 'center')).toBe(0);
    expect(orpIndex('a', 'center')).toBe(0);
    expect(orpIndex('—', 'center')).toBe(0);
  });
  it('L=2..5: центр с округлением вниз', () => {
    expect(orpIndex('ab', 'center')).toBe(0);            // L2 → k0
    expect(orpIndex('abc', 'center')).toBe(1);           // L3 → k1
    expect(orpIndex('abcd', 'center')).toBe(1);          // L4 → k1
    expect(orpIndex('abcde', 'center')).toBe(2);         // L5 → k2
  });
  it('L=17 («несостоятельность») → k=8', () => {
    expect(orpIndex('несостоятельность', 'center')).toBe(8);
  });
  it('чётные и нечётные длины: 9→4, 10→4, 16→7', () => {
    expect(orpIndex('abcdefghi', 'center')).toBe(4);     // L9 → k4
    expect(orpIndex('abcdefghij', 'center')).toBe(4);    // L10 → k4
    expect(orpIndex('a'.repeat(16), 'center')).toBe(7);  // L16 → k7
    expect(orpIndex('a'.repeat(50), 'center')).toBe(24); // L50 → k24
  });
  it('индекс — k-я буква, отображённая обратно в строку', () => {
    expect(orpIndex('понимание,', 'center')).toBe(4);   // 9 букв → k4, запятая не сдвигает
    expect(orpIndex('-слово-', 'center')).toBe(3);      // 5 букв → k2 = 'о', индекс 3 в строке
  });
  it('юникод-безопасно (суррогаты/эмодзи не ломают индекс)', () => {
    expect(orpIndex('привет', 'center')).toBeLessThan([...'привет'].length);
    expect(orpIndex('💾💾💾💾💾', 'center')).toBe(0);
    expect(orpIndex('a💾bcdef', 'center')).toBe(3);     // 6 букв → k2 = 'c' (code point 3)
  });
});

describe('orpIndex — обе таблицы расходятся (правило осмысленно)', () => {
  const DIFF: [string, number, number][] = [
    ['ab', 1, 0],                    // L2: third→1, center→0
    ['загадок', 2, 3],               // L7: third→2, center→3
    ['несостоятельность', 4, 8],     // L17: third→4 (потолок), center→8
  ];
  it.each(DIFF)('%s: third=%i center=%i', (t, third, center) => {
    expect(orpIndex(t, 'third' as OrpRule)).toBe(third);
    expect(orpIndex(t, 'center' as OrpRule)).toBe(center);
  });
});
