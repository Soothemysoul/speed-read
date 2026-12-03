/** Shared by the browser reader and Orca's editor webview. */
export const SETTINGS_PANEL_CSS = `
.panel-scrim {
  position: fixed;
  inset: 0;
  background: rgb(5 10 18 / .44);
  z-index: 30;
}
.settings-panel {
  --sp-inset: clamp(16px, 4vw, 24px);
  --sp-muted: color-mix(in srgb, var(--text) 58%, var(--panel));
  --sp-stroke: color-mix(in srgb, var(--text) 20%, var(--panel));
  --sp-accent: color-mix(in srgb, var(--prog) 80%, var(--text));
  position: fixed;
  inset: 0 0 0 auto;
  z-index: 40;
  width: min(390px, 100vw);
  box-sizing: border-box;
  background: var(--panel);
  color: var(--text);
  border-left: 1px solid var(--sp-stroke);
  box-shadow: -16px 0 48px rgb(0 0 0 / .24);
  display: flex;
  flex-direction: column;
  text-align: left;
  font: 400 14px/1.45 'Golos Text', system-ui, sans-serif;
  color-scheme: dark;
}
[data-theme=light] .settings-panel { color-scheme: light; }
.settings-panel *, .settings-panel *::before, .settings-panel *::after { box-sizing: border-box; }
.settings-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: none;
  padding: 14px var(--sp-inset);
  border-bottom: 1px solid var(--line);
}
.settings-head h2, .settings-panel h3 { margin: 0; color: var(--text); }
.settings-head h2 { font-size: 21px; line-height: 1.15; font-weight: 650; letter-spacing: -.05em; }
.settings-head .iconbtn {
  width: 36px;
  height: 36px;
  border: 1px solid var(--sp-stroke);
  border-radius: 50%;
  font-size: 16px;
  color: var(--text);
}
.settings-scroll {
  overflow: auto;
  overscroll-behavior: contain;
  min-height: 0;
  scrollbar-width: thin;
  scrollbar-color: var(--sp-stroke) transparent;
  padding: 0 var(--sp-inset) max(24px, env(safe-area-inset-bottom));
}
.settings-section {
  display: grid;
  gap: 12px;
  padding: 18px 0;
  border-bottom: 1px solid var(--line);
}
.settings-panel h3 { font-size: 17px; line-height: 1.25; font-weight: 650; letter-spacing: -.035em; }
.settings-section:last-child { border-bottom: 0; }
.settings-panel .stack { display: grid; min-width: 0; gap: 6px; }
.settings-panel .prow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 0;
  min-width: 0;
}
.settings-panel .v { color: var(--sp-accent); font-variant-numeric: tabular-nums; font-weight: 600; }
.settings-speed { gap: 0; }
.settings-speed label { color: var(--sp-muted); font-weight: 550; }
.settings-speed-reading { display: flex; align-items: baseline; gap: 10px; }
.settings-speed-reading strong {
  font: 500 54px/1.12 'IBM Plex Mono', monospace;
  letter-spacing: -.075em;
  color: var(--text);
}
.settings-speed-reading span, .settings-range-ends { color: var(--sp-muted); font-size: 12px; }
.settings-range-ends { display: flex; justify-content: space-between; font-variant-numeric: tabular-nums; }
.settings-panel input[type=range] {
  display: block;
  width: 100%;
  height: 20px;
  margin: 0;
  accent-color: var(--sp-accent);
  cursor: pointer;
}
.settings-speed input[type=range] {
  appearance: none;
  height: 28px;
  margin-top: 4px;
  background: transparent;
}
.settings-speed input[type=range]::-webkit-slider-runnable-track {
  height: 6px;
  border-radius: 3px;
  background: linear-gradient(to right, var(--sp-accent) var(--speed-fill), var(--sp-stroke) var(--speed-fill));
}
.settings-speed input[type=range]::-webkit-slider-thumb {
  appearance: none;
  width: 15px;
  height: 18px;
  margin-top: -6px;
  border: 2px solid var(--panel);
  border-radius: 5px;
  background: var(--sp-accent);
}
.settings-speed input[type=range]::-moz-range-track { height: 6px; border-radius: 3px; background: var(--sp-stroke); }
.settings-speed input[type=range]::-moz-range-progress { height: 6px; border-radius: 3px; background: var(--sp-accent); }
.settings-speed input[type=range]::-moz-range-thumb { width: 11px; height: 14px; border: 2px solid var(--panel); border-radius: 5px; background: var(--sp-accent); }
.settings-panel select, .settings-panel input[type=text], .settings-panel .chip {
  min-width: 0;
  max-width: 100%;
  min-height: 34px;
  border: 1px solid var(--sp-stroke);
  border-radius: 7px;
  background: var(--bg);
  color: var(--text);
  padding: 5px 9px;
  font: inherit;
  font-size: 13px;
}
.settings-panel select { max-width: 54%; cursor: pointer; }
.settings-panel .chip { font-weight: 550; overflow-wrap: anywhere; cursor: pointer; }
.settings-panel .chip:not(:disabled):hover { border-color: var(--sp-accent); }
.settings-panel .chip:disabled { opacity: .48; cursor: default; }
.settings-panel .chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.settings-panel .chips input { flex: 1 1 8rem; }
.settings-panel .setting-toggle { min-height: 34px; cursor: pointer; }
.settings-panel input[type=checkbox] {
  appearance: none;
  flex: 0 0 38px;
  width: 38px;
  height: 23px;
  display: grid;
  align-items: center;
  margin: 0;
  padding: 3px;
  border: 1px solid var(--sp-stroke);
  border-radius: 16px;
  background: var(--bg);
  cursor: pointer;
}
.settings-panel input[type=checkbox]::before {
  content: '';
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: var(--sp-muted);
}
.settings-panel input[type=checkbox]:checked { background: var(--sp-accent); border-color: var(--sp-accent); }
.settings-panel input[type=checkbox]:checked::before { justify-self: end; background: var(--bg); }
.settings-panel :focus-visible { outline: 2px solid var(--sp-accent); outline-offset: 2px; }
.settings-palettes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.settings-palette {
  position: relative;
  min-height: 51px;
  display: grid;
  justify-items: start;
  align-content: center;
  gap: 3px;
  padding: 6px 9px;
  border: 1px solid var(--sp-stroke);
  border-radius: 6px;
  font: inherit;
  cursor: pointer;
}
.settings-palette.on { outline: 2px solid var(--sp-accent); outline-offset: 0; }
.settings-palette.on:focus-visible { outline-style: dashed; outline-offset: 2px; }
.settings-sample { font: 700 16px/1 'IBM Plex Mono', monospace; letter-spacing: -.05em; }
.settings-palette-name { font-size: 11px; line-height: 1.3; }
.settings-selected { position: absolute; top: 5px; right: 7px; font-size: 12px; }
.settings-model .stack > span.prow, .settings-summary { color: var(--sp-muted); font-size: 13px; overflow-wrap: anywhere; }
@media (forced-colors: active) {
  .settings-panel input[type=checkbox] { appearance: auto; }
  .settings-panel input[type=checkbox]::before { display: none; }
  .settings-palette.on { outline-color: Highlight; }
}
`;
