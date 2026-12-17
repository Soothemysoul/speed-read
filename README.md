# speed-read

English · [Русский](README.ru.md)

Read a local Markdown file one word at a time. Each word appears around a fixed, highlighted letter so your eyes can stay in one place. Headings mark section boundaries, and a separate drawer keeps code, tables, and links available while you read. This technique is called rapid serial visual presentation (RSVP).

[![Play the English demo: watch the reader run at 425–500 words per minute](docs/media/preview-en.gif)](https://soothemysoul.github.io/speed-read/media/demo-en.mp4?voice=af_heart)

[Watch the 27-second walkthrough with English narration and captions](https://soothemysoul.github.io/speed-read/media/demo-en.mp4?voice=af_heart) · [Download the MP4](https://github.com/Soothemysoul/speed-read/releases/latest/download/demo-en.mp4)

English narration uses the American English voice `af_heart` from [Hexgrad’s Kokoro‑82M](https://huggingface.co/hexgrad/Kokoro-82M). [Audio credits](THIRD_PARTY_NOTICES.md#english-demo-narration)

The reader interface and CLI messages are in Russian. You can play an English or Russian document in its original language. Optional AI adaptation rewrites technical Markdown as Russian prose.

## Read your first file

With a local coding assistant, paste this request into its chat:

```text
Install and configure Speed Read for me: https://github.com/Soothemysoul/speed-read
```

Or install it yourself with Node.js 22.18 or newer and npm:

```sh
npm install --global https://github.com/Soothemysoul/speed-read/releases/latest/download/speed-read.tgz
```

Run `sr "notes.md"` with the path to your own Markdown file. The CLI starts a local server and opens the reader in Orca or your default browser. Press **Space** to play or pause and **↑ / ↓** to adjust the speed. Reading the original requires no model or API key. [Install guide and first sample document](docs/install.md) · [Plain-text guide for agents](https://raw.githubusercontent.com/Soothemysoul/speed-read/main/docs/install.md)

To let a coding assistant save answers to the reading library, run `sr setup --agent codex`. For Claude Code, OpenCode or Pi, replace `codex` with `claude`, `opencode` or `pi`.

### Build from source

Use Git, npm, and a current Node 22.x or 24.x version (22.22.2+ or 24.15+ within those lines) for the development dependencies.

```sh
git clone https://github.com/Soothemysoul/speed-read.git
cd speed-read
npm ci
npm run build
node dist/cli/index.js examples/reading.md
```

To use this checkout’s CLI from any directory, run `npm link` once from the repository root.

Open `.md`, `.markdown`, `.mdown`, or `.txt` files up to 2 MiB. The browser remembers your reading position. In settings (`⚙`), you can change punctuation timing, choose which headings interrupt playback, and save layouts for different screen sizes. [Reader controls and settings](docs/usage.md#reading-controls)

## Turn it off or uninstall it

Tell your local assistant **“Turn off Speed Read”** to pause reading and agent captures. **“Turn Speed Read back on”** resumes them. **“Uninstall Speed Read”** removes the installed CLI and its managed skills. Your saved library and settings are kept. You can also run `sr disable`, `sr enable`, or `sr uninstall` yourself. [Disable and uninstall guide](docs/install.md#disable-enable-or-uninstall)

## Keep a reading library

For reading copies and links only when you ask, tell your assistant **“Publish to Speed Read only on request”** or run `sr mode on-demand`. You can then ask “Send this plan to Speed Read.” Run `sr mode` to check your preference or `sr mode auto` to restore automatic publication. [Publication modes and examples](docs/usage.md#reading-library)

Save a copy of a document, including an agent answer or a specification, and reopen it even after moving the original. This example files the README for reading as written and prints a direct link to the saved copy.

```sh
sr inbox push README.md --kind doc --adapted --no-open
sr library
```

The library accepts `.md` and `.txt`. Entries added without `--adapted` request AI adaptation when opened. [Library commands](docs/usage.md#reading-library)

Saved links use the same local port after a restart. If the reader is stopped, run `sr library`, then reload the saved link.

## Privacy and optional AI

Reading an original document works offline after installation. The server listens on loopback, fonts ship with the reader, and progress, recent files, and library copies stay local.

If you configure a model and open an adapted version, the server sends sections of the document to that model. When reading from a file, requests also include the source path so the model can refer back to the original. You can use a local model or a hosted provider. The settings panel can request the active provider’s model list. [AI setup and local storage](docs/usage.md#ai-adaptation)

## Integrations and development

- The Orca desktop plugin adds a reader view to Markdown tabs. [Orca plugin guide (Russian)](plugin-orca/README.md)
- The OpenCode V2 plugin can save final assistant replies to your library on session idle. [OpenCode plugin guide (Russian)](plugin-opencode/README.md)
- The TypeScript CLI and daemon serve a React reader built with Vite. Markdown parsing uses unified, remark, and GitHub Flavored Markdown. [Contributing and running tests](CONTRIBUTING.md)

## License

The application uses the [MIT License](LICENSE). The bundled Golos Text and IBM Plex Mono fonts use the SIL Open Font License. [Third-party notices](THIRD_PARTY_NOTICES.md)
