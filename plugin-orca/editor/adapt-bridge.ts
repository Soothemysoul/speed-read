/**
 * Мост editor-фрейма к воркеру плагина (окно ↔ `orca.plugin`, см. orca-frame
 * typings: «Your plugin's own worker: request its handlers, hear what it posts»).
 * Кадр без сети — весь HTTP делает worker (src/adapt.ts); здесь только RPC.
 * Типизация end-to-end — через augmentation PluginRequests/PluginPanelEvents
 * в src/adapt-protocol.ts.
 */
import type {
  AdaptDone,
  AdaptFailed,
  AdaptProgress,
  AdaptStart
} from '../src/adapt-protocol'

export type AdaptBridge = {
  /** get-or-start: мгновенно ready из кэша worker'а/демона, иначе started + события. */
  start(content: string): Promise<AdaptStart>
  /** Текст готового job'а (или повторный start, если worker перезапускался). */
  result(content: string): Promise<AdaptStart>
  onProgress(handler: (payload: AdaptProgress) => void): () => void
  onReady(handler: (payload: AdaptDone) => void): () => void
  onError(handler: (payload: AdaptFailed) => void): () => void
}

/** null — API недоступен (окно открыто вне Орки/старый хост): сегмент гаснет. */
export function openAdaptBridge(): AdaptBridge | null {
  const plugin = globalThis.orca?.plugin;
  if (plugin === undefined || plugin === null) return null;
  return {
    start: (content) => plugin.request('adapt-text', { content }),
    result: (content) => plugin.request('adapt-result', { content }),
    onProgress: (handler) => {
      const d = plugin.on('adapt-progress', handler);
      return () => d.dispose();
    },
    onReady: (handler) => {
      const d = plugin.on('adapt-ready', handler);
      return () => d.dispose();
    },
    onError: (handler) => {
      const d = plugin.on('adapt-error', handler);
      return () => d.dispose();
    },
  };
}
