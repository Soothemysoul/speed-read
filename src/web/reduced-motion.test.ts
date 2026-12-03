import { afterEach, describe, expect, it, vi } from 'vitest';
import { prefersReducedMotion } from './reduced-motion.ts';

/**
 * Shared-хелпер prefersReducedMotion (final review 3): ранее дублировался
 * 1-в-1 в Chrome.tsx и useReader.ts. Контракт — один медиа-запрос,
 * SSR-safe (нет window/matchMedia → false, не бросаем).
 */

describe('prefersReducedMotion (spec §10 quality floor)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('matchMedia matches:true → true', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    expect(prefersReducedMotion()).toBe(true);
  });

  it('matchMedia matches:false → false', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    expect(prefersReducedMotion()).toBe(false);
  });

  it('запрашивается ровно «(prefers-reduced-motion: reduce)»', () => {
    const mm = vi.fn(() => ({ matches: false }));
    vi.stubGlobal('matchMedia', mm);
    prefersReducedMotion();
    expect(mm).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
  });

  it('нет matchMedia (undefined) → false, не бросает', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(() => prefersReducedMotion()).not.toThrow();
    expect(prefersReducedMotion()).toBe(false);
  });
});
