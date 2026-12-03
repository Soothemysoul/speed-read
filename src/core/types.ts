export interface Word {
  text: string;
  /** множитель времени показа (1 — обычный; >1 — пауза после пунктуации/длины/начала абзаца) */
  pauseAfter: number;
  // план 3.5 T2 (решение №6): поле marker ([n] над кадром) УДАЛЕНО —
  // ссылки не помечаются в потоке, живут только в ReadingProgram.references.
}

export type Block =
  | { kind: 'words'; words: Word[] }
  | { kind: 'static'; html: string };

export interface Section {
  /** текст заголовка; null — преамбула. В пословное чтение НЕ попадает */
  heading: string | null;
  level: number;
  /** останавливать ли RSVP на входе в секцию (граница по BoundaryMode) */
  break: boolean;
  blocks: Block[];
}

export interface Reference {
  url: string;
  title: string;
  /** тип строки в табе «Ссылки» (иконка): image — из image-узлов, link — прочее */
  kind: 'link' | 'image';
  /** индекс секции первого появления в финальном массиве sections
   * (для группировки в UI-табе «Ссылки»); дедуп по url — sectionIdx из 1-го появления */
  sectionIdx: number;
}

export interface ReadingProgram {
  sections: Section[];
  references: Reference[];
  meta: { title: string; wordCount: number };
}

export type BoundaryMode = 'h1' | 'h1h2' | 'all' | 'off';
