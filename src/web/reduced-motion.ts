/**
 * prefersReducedMotion — единый чтение §10 quality-floor флага
 * «уменьшенное движение» (final review 3: хелпер был скопирован 1-в-1 в
 * Chrome.tsx и useReader.ts).
 *
 * Вызывается ОДИН РАЗ на mount (useState(prefersReducedMotion)) — per-session
 * setting: системная настройка меняется редко, слушать MediaQueryList нет смысла,
 * зато повторный вызов дешёв. SSR-safe: нет window/matchMedia → false.
 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
