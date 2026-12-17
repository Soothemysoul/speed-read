# Install and configure Speed Read

[Русская инструкция](#установка) · [Raw Markdown](https://raw.githubusercontent.com/Soothemysoul/speed-read/main/docs/install.md)

Run these steps in a terminal on the computer where you read. The reader starts a server on that computer’s loopback address. If your assistant runs in a hosted workspace, have it give you the commands for your own terminal. A link generated in its workspace opens there.

1. Check `node --version` and `npm --version`. You need native Node.js **22.18 or newer** and npm. If either is missing or outdated, use your existing Node version manager to install and select a current LTS, or install the LTS with npm from the [official Node.js download page](https://nodejs.org/en/download). Open a fresh terminal and recheck both versions.
2. If `sr` already exists, locate it with `Get-Command sr -All` (PowerShell) or `command -v sr` (macOS/Linux). Run `npm ls --global --depth=0 speed-read`. An arrow to a checkout usually indicates `npm link`. Keep that checkout and its changes. If `sr --help` lists the `setup` subcommand, use it and continue to step 4. For an older linked build, update through its owner's development workflow or install the release in a separate prefix as described below. If the name `sr` belongs to another program, use a separate prefix and call Speed Read by its full path.
3. Install the built release from any directory:

   ```sh
   npm install --global https://github.com/Soothemysoul/speed-read/releases/latest/download/speed-read.tgz
   ```

4. Run `sr --version` to confirm which release your terminal finds. To configure the assistant handling the request, run **one** command for that assistant. The bundled skill prepares Russian reading copies. For reading without an assistant, skip this step. Start a new assistant session to load its reading instructions.

   | Assistant | Command |
   | --- | --- |
   | Codex | `sr setup --agent codex` |
   | Claude Code | `sr setup --agent claude` |
   | OpenCode | `sr setup --agent opencode` |
   | Pi | `sr setup --agent pi` |

5. Open a file with `sr "path/to/notes.md"`, or use the [first document example](#first-document--первый-документ) below. Press **Space** to start reading. The original works without an AI model or key. To generate a Russian adaptation with a model of your choice, follow [AI setup](usage.md#ai-adaptation).

## Установка

Выполняйте команды в терминале компьютера, на котором собираетесь читать. Читалка запускает локальный сервер. Если агент работает в облачной среде, попросите команды для своего терминала. Ссылка, полученная в облачной среде, ведёт к серверу в этой среде.

1. Проверьте `node --version` и `npm --version`. Нужны **Node.js 22.18 или новее** и npm, установленные на компьютере. Если их нет или версия устарела, установите и выберите актуальную LTS через свой менеджер версий Node.js или скачайте LTS с npm с [официального сайта Node.js](https://nodejs.org/en/download). Откройте новый терминал и ещё раз проверьте версии.
2. Если команда `sr` уже есть, узнайте её путь через `Get-Command sr -All` в PowerShell или `command -v sr` в macOS/Linux. Выполните `npm ls --global --depth=0 speed-read`. Стрелка к рабочей копии обычно означает установку через `npm link`. Если в справке `sr --help` есть подкоманда `setup`, переходите к шагу 4. Старую копию можно обновить принятым в проекте способом или установить релиз в отдельный каталог по инструкции ниже. Если имя `sr` занято другой программой, установите читалку в отдельный каталог и вызывайте по полному пути.
3. Установите готовый релиз из любого каталога:

   ```sh
   npm install --global https://github.com/Soothemysoul/speed-read/releases/latest/download/speed-read.tgz
   ```

4. Выполните `sr --version`, чтобы проверить установленную версию. Выберите команду своего агента: `sr setup --agent codex`, `sr setup --agent claude`, `sr setup --agent opencode` или `sr setup --agent pi`. Откройте новую сессию агента, чтобы он загрузил инструкции. Если собираетесь читать файлы самостоятельно, переходите к следующему шагу.
5. Откройте документ командой `sr "путь/к/заметкам.md"` или создайте пробный по примеру ниже. Нажмите **Пробел**, чтобы запустить чтение. Для оригинала модель и ключ не нужны. Для пересказа на русском можно подключить [свою модель](usage.md#ai-adaptation).

## First document / Первый документ

These commands create a small Markdown file in a new temporary directory and print its reader URL. Open the link in your browser. The file stays available until the temporary directory is cleaned up.

Команды создают пробный файл в новом временном каталоге и выводят ссылку на него. Откройте её в браузере. Ссылка действует, пока временный файл хранится на компьютере.

**Windows PowerShell**

```powershell
$sampleDir = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
$sample = Join-Path $sampleDir.FullName 'first-read.md'
Set-Content -LiteralPath $sample -Encoding utf8 -Value '# First read', '', 'Press Space to start reading.'
$url = sr.cmd "$sample" --url-only
$url
```

**macOS / Linux**

```sh
sample_dir="$(mktemp -d "${TMPDIR:-/tmp}/speed-read.XXXXXXXX")"
sample="$sample_dir/first-read.md"
printf '%s\n' '# First read' '' 'Press Space to start reading.' > "$sample"
url="$(sr "$sample" --url-only)"
printf '%s\n' "$url"
```

**Verify / Проверка.** Open the printed link and press **Space** to play the sample. In the same terminal, the following command checks the server. Look for `ok: true`.

Откройте ссылку и нажмите **Пробел**, чтобы начать чтение пробного файла. В том же терминале можно проверить сервер следующей командой. В ответе должно быть `ok: true`.

```sh
node -e "fetch(new URL('/health', process.argv[1])).then(r => r.json()).then(console.log)" "$url"
```

## PATH and permissions / PATH и права доступа

- **Windows.** If PowerShell blocks `npm.ps1` or `sr.ps1`, use `npm.cmd` and `sr.cmd` for every command, including setup and uninstall. Если PowerShell блокирует сценарии, используйте команды с расширением `.cmd`.
- **Missing command / команда не найдена.** Run `npm prefix --global`. On Windows, add that directory to your user PATH. On macOS/Linux add its `bin` subdirectory. Open a new terminal. В Windows добавьте к пользовательскому PATH сам каталог из вывода команды, в macOS/Linux — его подкаталог `bin`. Откройте новый терминал.
- **Permission denied (EACCES) or a linked checkout / нет прав или уже подключена рабочая копия.** Install into a separate user-owned prefix with one of the commands below. These work without administrator permissions. Для установки в отдельный каталог пользователя выполните команду для своей системы. Для обновления и удаления используйте тот же параметр `--prefix`.

**Windows PowerShell**

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'speed-read-cli'
npm.cmd install --global --prefix "$prefix" https://github.com/Soothemysoul/speed-read/releases/latest/download/speed-read.tgz
& (Join-Path $prefix 'sr.cmd') --help
```

**macOS / Linux**

```sh
prefix="$HOME/.local/share/speed-read-cli"
npm install --global --prefix "$prefix" https://github.com/Soothemysoul/speed-read/releases/latest/download/speed-read.tgz
"$prefix/bin/sr" --help
```

Use this full command path wherever the guide says `sr`, or add its directory to your user PATH. Используйте полный путь к команде вместо `sr` либо добавьте содержащий её каталог в пользовательский PATH.

## Disable, enable or uninstall

| What to tell your local assistant | Command | Result |
| --- | --- | --- |
| Publish only on request | `sr mode on-demand` | Agents prepare reading copies and links only for explicitly requested material. OpenCode pauses automatic capture and retries. |
| Restore automatic publication | `sr mode auto` | Restore the default rules for long answers, specs and plans. |
| Turn off Speed Read | `sr disable` | Stops the reader and suspends document opens, agent publication and OpenCode capture in this profile. |
| Turn Speed Read back on | `sr enable` | Allows reading and publication again. Open a file or run `sr library` when ready. |
| Uninstall Speed Read | `sr uninstall` | Stops the reader and removes its global npm installation and managed agent skills. |

`sr status` reports `enabled` (automatic), `on-demand` or `disabled` without starting the server. `sr mode` shows the saved publication mode even while disabled. `sr stop` just ends the current daemon. Use `sr disable` if it should stay off. With Speed Read disabled, saved links work again after you enable it and open the reader. A normal uninstall keeps your library, config, saved port and cached adaptations in the [state directory](usage.md#local-storage). Customized agent instructions are reported and preserved.

Use the same CLI and prefix you installed. If you have an npm-linked checkout or multiple prefixes, identify the intended global installation with `npm ls --global --depth=0 --prefix "<prefix>" speed-read` and use `sr uninstall --prefix "<prefix>"` if needed. Removing an npm link leaves the source checkout intact. After uninstall, verify that the package is absent from that prefix; if your shell still resolves `sr`, check whether it belongs to another installation. To reinstall, repeat the install command and configure your assistant again. To upgrade an active installation, use `sr stop` followed by the install command with the original prefix. Run `sr setup --agent <name>` again to update your unmodified v1.2 skill. A custom agent profile set up by v1.2 needs its original profile environment variable during uninstall so the CLI can find it.

## Как выключить, включить или удалить

Скажите своему агенту **«Выключи скорочиталку»**, **«Включи скорочиталку обратно»** или **«Удали Speed Read»**. Агент с доступом к терминалу на вашем компьютере выполнит нужное действие. Вручную можно выполнить соответственно `sr disable`, `sr enable` или `sr uninstall`. В PowerShell используйте `sr.cmd`, если запуск `sr.ps1` заблокирован.

Скажите «Публикуй только по запросу» или выполните `sr mode on-demand`. Агент будет готовить копии и ссылки только по прямой просьбе, например «Отправь этот план в читалку». Плагин OpenCode приостановит автоматическое сохранение и повторную отправку. Команда `sr mode auto` возвращает автоматическую публикацию.

Команда `sr status` показывает состояние профиля. При `enabled` действует автоматическая публикация, при `on-demand` — только по запросу, при `disabled` читалка выключена. Команда `sr mode` показывает сохранённый режим даже при выключенной читалке. После включения откройте файл или запустите `sr library`. Команда `sr stop` годится для разовой остановки сервера.

Удаление сохраняет библиотеку, настройки и пользовательские правки навыков. Если использовали собственный npm-каталог, укажите его при необходимости: `sr uninstall --prefix "<каталог>"`. Команда снимает установленную через npm ссылку на исходники, а рабочая копия остаётся. Для повторной установки воспользуйтесь командой из начала инструкции.

Если навык устанавливали версией 1.2, после обновления повторите `sr setup --agent <имя>`. Для старого навыка в нестандартном профиле запустите удаление с той же переменной окружения, которая задавала каталог профиля.

## Manual integrations

The current OpenCode capture plugin honors `sr disable` and `sr enable` for the same reader profile. Reload an older OpenCode session after updating the plugin. A separately installed offline Orca editor has its own enable switch in Orca?s plugin settings.

The release installer does not create login tasks or edit existing agent instruction files. If you separately added an OpenCode plugin entry, an Orca development plugin, a login task/service, or custom publishing instructions, an uninstall request also means disconnecting those **specific** additions. Identify them by the actual plugin or executable path and user/profile. Remove only the matching entry and reload the affected client. The OpenCode guide shows the [configuration entry](../plugin-opencode/README.md); the Orca CLI can unload the specifically identified development folder with `orca plugin dev unload <dir>`. Leave unrelated plugins, tasks, configuration and checkout contents intact.

Если интеграцию настраивали вручную, при удалении проверьте отдельный плагин OpenCode или Orca, инструкции агента и автозапуск в системе. Убирайте только запись, указывающую на установленный Speed Read, затем перезапустите соответствующий клиент. Обычная установка из релиза не создаёт системных заданий.

**Older releases.** Check `sr --help`. For an older release without lifecycle commands, stop the reader and remove its verified global installation with `npm uninstall --global speed-read` (plus its original `--prefix` when applicable). Remove only an unmodified installed skill or its link; preserve custom files and source targets. For persistent disable, upgrade the existing release in its original prefix and run `sr disable`; for an old linked checkout use its normal development update process. If the CLI is already gone, verify the prefix and known integrations without reinstalling just to uninstall.

**Старые версии.** Если в `sr --help` нет новых команд, остановите сервер командой `sr stop` и удалите проверенную установку через `npm uninstall --global speed-read` с исходным `--prefix`, если он использовался. Удалите только неизменённый установленный навык или ссылку на него. Для постоянного выключения старого релиза обновите его в прежнем каталоге и выполните `sr disable`. Исходную рабочую копию обновляйте принятым для неё способом.
