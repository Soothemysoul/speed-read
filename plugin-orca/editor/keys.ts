/**
 * Клавиатура RSVP-редактора: чистое сопоставление keydown → действие.
 * Отдельный модуль (без React и без DOM-типов) — чтобы таблица lived в
 * `orca plugin test` (Node, без браузера) и клавиатура была закреплена тестом.
 *
 * В editor frame фокус принадлежит нам (Orca не перехватывает Space/стрелки,
 * когда frame сфокусирован), НО кнопки на экране дублируют каждое действие:
 * если фокус уйдёт в хром Орки, читалка остаётся управляемой.
 */

export type ReaderAction =
  | 'toggle' // Space — пауза/старт
  | 'stepFwd' // → — слово вперёд (на паузе)
  | 'stepBack' // ← — слово назад
  | 'wpmUp' // ↑ — +25 wpm
  | 'wpmDown' // ↓ — −25 wpm
  | 'restartSection' // R — перечитать текущий раздел
  | 'gotoStart'; // Home — в начало документа

/** Минимальная форма события, чтобы тестам не нужен был KeyboardEvent. */
export type KeyLike = {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
};

export function keyAction(ev: KeyLike): ReaderAction | null {
  // Чужие модификаторы — Orca/ОС: не перехватываем (Ctrl+…, Cmd+…, Alt+…).
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return null;
  switch (ev.key) {
    case ' ':
    case 'Spacebar':
      return 'toggle';
    case 'ArrowRight':
      return 'stepFwd';
    case 'ArrowLeft':
      return 'stepBack';
    case 'ArrowUp':
      return 'wpmUp';
    case 'ArrowDown':
      return 'wpmDown';
    case 'r':
    case 'R':
      return 'restartSection';
    case 'Home':
      return 'gotoStart';
    default:
      return null;
  }
}
