import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Chrome } from './components/Chrome.tsx';
import { Stage } from './components/Stage.tsx';
import { useReader } from './useReader.ts';
import { DEFAULT_SETTINGS, type Settings } from './store.ts';
import { applyPalette } from './theme.ts';
import type { ReadingProgram } from '../core/types.ts';

const w = (...t: string[]) => ({ kind: 'words' as const, words: t.map((text) => ({ text, pauseAfter: 1 })) });
const P: ReadingProgram = {
  sections: [
    { heading: 'Зачем RSVP', level: 1, break: false, blocks: [w('Скорость', 'чтения', 'обычно', 'упирается', 'не', 'в', 'понимание,', 'а', 'в', 'механику', 'глаза.')] },
    { heading: 'Точка распознавания', level: 1, break: true, blocks: [w('В', 'каждом', 'слове', 'подсвечена', 'буква', 'ORP', '—', 'она', 'всегда', 'в', 'центре', 'сцены.', 'сверхъестественное')] },
    { heading: 'Что видит читатель', level: 1, break: true, blocks: [{ kind: 'static', html: '<table><tr><th>Элемент</th><th>Поведение</th></tr><tr><td>Таблица</td><td>статичный показ</td></tr></table>' }] },
  ],
  references: [],
  meta: { title: 'preview', wordCount: 0 },
};

function Demo() {
  const [settings, setSettings] = useState<Settings>({ ...DEFAULT_SETTINGS, wpm: 350 });
  const { snap, controls } = useReader(P, settings);
  applyPalette(settings.palette);
  return (
    <Chrome
      snap={snap}
      controls={controls}
      settings={settings}
      onSettings={(patch) => setSettings((s) => ({ ...s, ...patch }))}
      filename="C:\\docs\\guide.md"
      progress={snap.section.idx / 3}
    >
      <Stage snap={snap} settings={settings} onActivate={() => controls.toggle()} />
    </Chrome>
  );
}

createRoot(document.getElementById('root')!).render(<Demo />);
