# Reader guide

The examples use the `sr` command from a GitHub Release installation or a linked checkout. After building, you can also invoke it as `node dist/cli/index.js` from the repository root. [Build instructions](../README.md#read-your-first-file)

## Open a file

| Command | Result |
| --- | --- |
| `sr notes.md` | Read a local document. Quote paths containing spaces. |
| `sr notes.md --wpm 300` | Start this session at the selected speed, from 50 to 1,200 words per minute. |
| `sr notes.md --no-pause-headings` | Read across heading boundaries. |
| `sr notes.md --url-only` | Print the local reader URL without opening a window. |
| `sr notes.md --adapt` | Open the AI-adapted version. |
| `sr --last` | Reopen the most recent document. Accepts the same playback flags. |
| `sr --list` | List recent files, even when the daemon is stopped. |
| `sr stop` | Stop the background server. |

Local reader URLs point to the running server on your machine and contain the document path. The recent list holds up to 20 files.

## Reading controls

Press **Space** to toggle playback, **← / →** to step through words, **↑ / ↓** to change speed by 25 WPM, and **R** to restart the current section. The toolbar also has playback and speed controls. Open **Контент** to inspect code or tables and **Ссылки** to browse references.

Open the gear icon to change these settings. The browser stores your preferences and reading position in its local storage.

| Setting | Choices and defaults |
| --- | --- |
| Default speed | 50–1,200 WPM in steps of 25. Starts at 425 WPM. |
| Section boundaries | Pause at H1, H1 and H2, all headings (default), or none. |
| Word timing | Automatic punctuation and word-length timing starts enabled. Scale the pause portion from 0.5× to 2×, initially 1×. |
| Code and tables | By default playback moves past static content and collects it in the drawer. Enable «останавливаться на статике» to pause there. |
| Word display | Long words shrink to fit. Set the field budget to 4–8 letters (default 6) and minimum font size to 20–30 px (default 24). |
| Guides and palette | Choose side rails (default), a crosshair, or no guides, and one of six palettes. |
| Theater mode | The controls fade during playback by default. Hover or focus to bring them back. |
| Screen layout | Adjust UI scale (0.6–2.5×), panel width (400–1,400 px), and stage height (130–500 px). Defaults are 1×, 900 px, and 190 px. Save these three values together as a named screen preset. |

## Reading library

Use `sr mode on-demand` to have your agent prepare a reading copy and share a link only when you ask for a specific answer, spec or plan. For example, say “Send this plan to Speed Read.” The OpenCode plugin also pauses capture and pending deliveries. Run `sr mode` to check the saved preference or `sr mode auto` to restore automatic publication, the default. The preference survives `sr disable` and `sr enable`.

In on-demand mode, add `--requested` to an explicitly requested `--kind answer` or `--kind spec` push. You can still open files, read the library and add ordinary documents directly.

```sh
sr inbox push notes.md --title "Reading notes" --kind doc --project examples --adapted --no-open
sr inbox push proposal-for-reading.md --kind spec --requested --adapted --no-open
sr library
sr inbox list
sr inbox list --json
```

Each entry stores a copy in the state directory. The source must be a nonempty `.md` or `.txt` file up to 2 MiB. With `--no-open`, the last output line is a link to the saved copy. Use `--adapted` for text ready to read as written. Otherwise the reader requests adaptation when you open the entry and falls back to the original when no model is configured.

When publishing a spec or plan, the agent keeps the technical original in the project and prepares a full reading copy before sharing the link. The `proposal-for-reading.md` example publishes that copy.

The supported kinds are `answer`, `spec`, and `doc` (default). The CLI infers the project from the repository or current directory unless you set `--project`. Integrations can supply a stable `--source-id` for the same turn to merge repeated publications and prefer a ready-to-read answer. To remove an entry and its saved copy, run `sr inbox rm <id-prefix>` using a unique prefix from the list. The original source file is separate.

## AI adaptation

The adapter rewrites prose in Russian for word-at-a-time reading. It extracts fenced code and Markdown tables, substitutes markers for the model call, and restores the blocks afterward. The reader can switch back to the original when you want to check a number, term, or quotation.

### Configure a model

Create `config.json` in the state directory. On Windows this defaults to `%LOCALAPPDATA%\speed-read`. On macOS and Linux it defaults to `$XDG_STATE_HOME/speed-read`, or `~/.local/state/speed-read` if that variable is unset. Set `SPEEDREAD_HOME` to choose another directory.

For example, point the active profile to an Ollama server on the same machine. Install and start the model separately, and set `model` to an ID available on your server.

```json
{
  "llm": {
    "active": "local",
    "profiles": [
      {
        "id": "local",
        "name": "Local model",
        "baseUrl": "http://127.0.0.1:11434/v1",
        "model": "qwen3:8b",
        "auth": "none"
      }
    ]
  }
}
```

For a hosted service, replace the profile with one matching your provider. This OpenAI-compatible example reads the token from the daemon’s environment.

```json
{
  "id": "hosted",
  "name": "Hosted model",
  "baseUrl": "https://api.openai.com/v1",
  "model": "gpt-4.1-mini",
  "key": { "from": "env", "value": "OPENAI_API_KEY" }
}
```

Set `llm.active` to the chosen profile’s `id`. After editing the file or changing an environment variable, run `sr stop`, then `sr notes.md --adapt` from the configured shell. A configured provider receives section text and, for file-based requests, a source path. Opening the model settings may also contact the provider to list models. A loopback model endpoint keeps these requests on the same machine.

| Profile option | Meaning |
| --- | --- |
| `id`, `name`, `model` | Unique profile ID, optional display name, and the provider’s model ID. |
| `style`, `baseUrl` | `openai` (default) or `anthropic`. Include the provider’s API version in the base URL when required. |
| `chatPath`, `listPath` | Defaults are `/chat/completions` (OpenAI) or `/messages` (Anthropic), and `/models`. Use `"listPath": null` for manual model selection. |
| `auth`, `key` | The defaults are `bearer` for OpenAI style and `x-api-key` for Anthropic. Use `none` for a service that accepts unauthenticated requests. For credentials, use an environment variable or a trusted command with `{"from":"command","value":["program","arg"]}`. The command’s stdout supplies the key. |
| `ca`, `timeoutMs`, `maxTokens` | Set a PEM CA bundle for a private certificate authority, a request timeout, or the Anthropic response token limit. |

The browser settings panel lets you change a profile’s model. It retrieves the model list for the active profile where available and accepts manual IDs. Profile activation is controlled by `llm.active` in the file. The legacy flat profile with `llm.baseUrl` and `llm.model` also loads.

### Local storage

The state directory contains `server.json` for the local server connection, `recent.json` for recent files, `library/` for saved documents, and `adapt/` for cached adaptations. The cache distinguishes source revisions, model profiles, and prompt versions. Settings and document progress belong to the browser’s local storage for the reader origin. The model endpoint and credential helper are read from your local configuration, so keep that file under your control.

## Local HTTP API

The CLI discovers the loopback daemon through `server.json`. File routes take an absolute URL-encoded path. Integrations running under the same user can use these endpoints.

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Daemon process ID and protocol version. |
| `GET /api/doc?path=…`, `GET /api/stat?path=…` | Read a document or check its modification time and size. |
| `GET /api/recent` | Recent document paths and timestamps. |
| `GET /api/library`, `POST /api/library`, `DELETE /api/library/<id>` | List entries, copy a document into the library, or remove an entry and its copy. POST accepts `sourcePath` plus optional `title`, `kind`, `project`, `sourceId`, and `adapt`. |
| `GET /api/adapted?path=…` | Request an adapted document. HTTP 202 indicates work in progress. Poll the same URL for completion. |
| `POST /api/adapted/retry?path=…` | Retry a failed file adaptation. |
| `POST /api/adapt-text`, `GET /api/adapt-text?job=…` | Adapt supplied Markdown via `{"content":"…"}` and retrieve the result by job ID. |
| `GET /api/adapt/models`, `POST /api/adapt/model` | Read the profile and model catalog or save a model choice with `{"profile":"local","model":"…"}`. |
