// The plugin's own worker: two command-palette entries that type `sr --last` (the global speed-read
// CLI) into the focused workspace's terminal, plus the two-mode-reading bridge (`adapt-text` /
// `adapt-result` handlers for the editor frame — see src/adapt-protocol.ts).
// Orca transpiles this file when it loads: no build step.
// The worker starts on a command or a panel `plugin.request`; while an adaptation job is
// being polled it stays busy. Its only memory: the adapted-text cache (see adapt.ts).
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { createAdaptBridge, type AdaptPoster } from './adapt'
import type { AdaptInput, AdaptStart } from './adapt-protocol'

/** Запускает `text` в первом терминале сфокусированного workspace и возвращает строку,
 *  которую Orca показывает как результат команды. */
async function runInTerminal(orca: OrcaWorkerApi, text: string): Promise<string> {
  try {
    const context = await orca.host.call('workspace.readContext')
    if (!context) {
      orca.log('no focused workspace')
      return 'Скорочтение: нет активного workspace. Откройте workspace с терминалом.'
    }
    // `workspace.readContext` lists the focused workspace's terminals; the first is our target.
    const terminal = context.terminals[0]
    if (!terminal) {
      orca.log(`workspace "${context.displayName}" has no terminals`)
      return `Скорочтение: в workspace «${context.displayName}» нет терминалов. Откройте терминал.`
    }
    const sent = await orca.host.call('terminal.sendText', {
      terminalId: terminal.id,
      text,
      enter: true
    })
    if (!sent.accepted) {
      orca.log(`terminal.sendText not accepted for ${terminal.id}`)
      return `Скорочтение: терминал «${terminal.title ?? terminal.id}» не принял ввод.`
    }
    return `Скорочтение: ${text} → «${terminal.title ?? terminal.id}»`
  } catch (error) {
    // HostCallError: `capability_denied`, `not_permitted`, `timeout`, ...
    const message = error instanceof Error ? error.message : String(error)
    orca.log(`host call failed: ${message}`)
    return `Скорочтение: Orca отклонил вызов (${message}).`
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  // Ids match contributes.commands in orca-plugin.json; a command without an `action`
  // is run through the worker, and its string result Orca shows as-is.
  orca.commands.register('speed-read.last', () => runInTerminal(orca, 'sr --last'))
  orca.commands.register('speed-read.last-adapted', () =>
    runInTerminal(orca, 'sr --last --adapt')
  )

  // ── двухрежимное чтение: панель editor-фрейма ↔ демон speed-read ──────────
  // Оба имени — один get-or-start обработчик (схема — в adapt-protocol.ts):
  // `adapt-text` стартует job и резолбится {state:'started',jobId,...} (или
  // {state:'ready',content} из кэша), фоновый поллинг постит adapt-progress /
  // adapt-ready / adapt-error; по adapt-ready панель шлёт `adapt-result` и
  // получает текст из памяти worker'а. События — широковещательные: панели
  // фильтруют по своему jobId.
  const bridge = createAdaptBridge()
  const handleAdapt = (
    input: { content?: unknown } | undefined,
    ctx: PanelRequestContext
  ): Promise<AdaptStart> => {
    const content = input?.content
    if (typeof content !== 'string') {
      const error = new Error('adapt-text: "content" должен быть строкой') as Error & {
        code?: string
      }
      error.code = 'invalid_params'
      return Promise.reject(error)
    }
    const post: AdaptPoster = (event, payload) => {
      // union-имя событий TS не сводится к одному K перегрузок post — рантаймно
      // это простой name/payload диспетчер, пары согласованы адаптером ниже.
      orca.panels.post(event, payload as never)
    }
    return bridge.request(content, { post, signal: ctx.signal })
  }
  orca.panels.handle('adapt-text', (_input: AdaptInput, ctx) => handleAdapt(_input, ctx))
  orca.panels.handle('adapt-result', (_input: AdaptInput, ctx) => handleAdapt(_input, ctx))
}
