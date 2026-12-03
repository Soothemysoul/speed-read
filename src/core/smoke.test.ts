import { describe, it, expect } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

describe('toolchain', () => {
  it('remark парсит GFM-таблицу', () => {
    const tree = unified().use(remarkParse).use(remarkGfm)
      .parse('| a | b |\n|---|---|\n| 1 | 2 |');
    expect(tree.children[0]?.type).toBe('table');
  });
});
