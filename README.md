# speed-read

English · [Русский](README.ru.md)

Read a local Markdown file one word at a time. Each word appears around a fixed, highlighted letter so your eyes can stay in one place. Headings mark section boundaries, and a separate drawer keeps code, tables, and links available while you read. This technique is called rapid serial visual presentation (RSVP).

[![Play the English demo: watch the reader run at 425–500 words per minute](docs/media/preview-en.gif)](https://soothemysoul.github.io/speed-read/media/demo-en.mp4)

[Watch the 27-second walkthrough with English narration and captions](https://soothemysoul.github.io/speed-read/media/demo-en.mp4) · [Download the MP4](https://github.com/Soothemysoul/speed-read/releases/download/v1.1.0/demo-en.mp4)

The reader interface and CLI messages are in Russian. You can play an English or Russian document in its original language. Optional AI adaptation rewrites technical Markdown as Russian prose.

## Read your first file

Install the built CLI from the v1.1.1 GitHub Release with Node.js 22.18 or newer and npm. In a directory containing a Markdown file, run the following commands.

```sh
npm install --global https://github.com/Soothemysoul/speed-read/releases/download/v1.1.1/speed-read-1.1.1.tgz
sr README.md
```

The CLI starts a local server and opens the reader in an Orca split if available, or in your default browser. Press **Space** to play or pause and **Up / Down** to adjust the speed.

```sh
sr README.md --wpm 425
sr README.md --url-only
sr --last
sr stop
```

For later versions, use the package attached to the corresponding [GitHub Release](https://github.com/Soothemysoul/speed-read/releases).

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

## Keep a reading library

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
