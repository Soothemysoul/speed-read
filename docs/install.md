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

## Upgrade or uninstall / Обновление и удаление

To upgrade a release installation, run `sr stop`, repeat the install command using the same prefix, then reopen a document. To remove the CLI, run `sr stop` followed by `npm uninstall --global speed-read` (add `--prefix` when applicable). To remove the optional assistant instructions, remove the installed `speed-read-inbox` directory if you no longer use it. If that directory is a link to a checkout, remove just the link. Your library and settings live in the separate [state directory](usage.md#local-storage).

Для обновления остановите сервер командой `sr stop`, повторите установку с прежним параметром `--prefix`, если он использовался, и откройте документ. Для удаления читалки выполните `sr stop`, затем `npm uninstall --global speed-read` с тем же каталогом установки. Если инструкции для агента больше не нужны, удалите установленную папку `speed-read-inbox`. Если это ссылка на рабочую копию, удалите только ссылку. Библиотека и настройки хранятся в отдельном [каталоге данных](usage.md#local-storage).
