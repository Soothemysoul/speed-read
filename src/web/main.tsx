import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { applyPalette } from './theme.ts';
import { loadSettings } from './store.ts';

// Минимальный бут (task 6): index.html → main.tsx → <App/>.
// Палитру применяем ДО mount — иначе первый кадр светит дефолтными var.
applyPalette(loadSettings().palette);
const el = document.getElementById('root');
if (!el) throw new Error('#root not found');
createRoot(el).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
