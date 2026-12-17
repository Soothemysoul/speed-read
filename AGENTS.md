# Managing Speed Read for a user

When the user gives you this repository URL and asks to install and configure Speed Read, follow the [installation guide](docs/install.md). For a web-only view, fetch the [raw installation guide](https://raw.githubusercontent.com/Soothemysoul/speed-read/main/docs/install.md). It covers Windows, macOS and Linux and includes commands in English and Russian.

1. Run the steps in the user's local environment when you have terminal access to it. In a hosted sandbox or browser-only chat, give the user the commands for their OS to run on their own computer and explain how to verify the result there.
2. Check Node.js, npm and any existing `sr` command as described in the guide. Install the built GitHub Release or use the user's existing linked checkout. Preserve other commands, worktrees, settings and local edits.
3. Confirm the installed release with `sr --version`. Older linked builds can predate this flag. For an install-and-configure request, use `sr setup --agent` with the name of the assistant handling the request (`codex`, `claude`, `opencode` or `pi`). If the assistant is unknown, provide the choices. Report the installed instructions path from the command. Plain reading needs no provider or key.
4. Use the guide’s temporary first document to get a real `sr … --url-only` link. Check the reader page and `/health` on that link's origin. Fetch `/api/doc?path=…` using the URL-encoded absolute sample path and confirm the sample text. Use only this sample for verification, so the user's documents and library entries stay private.
5. Return the working local document URL and how to start playback. If you only supplied local instructions, identify which checks the user still needs to run.

## Publication mode and reader controls

Act on the user's own computer and current Speed Read profile. Check which installation the resolved `sr` belongs to (on Windows you can use `sr.cmd`). Use the user's words to choose the action:

- **“Only on request” / «Только по запросу».** Run `sr mode on-demand` and verify with `sr mode`. Before preparing any reading copy or link, check `sr status`. With `on-demand`, only adapt and publish the specific material the user explicitly requests. Include `--requested` for answer and spec pushes. Confirm mode changes in chat.
- **“Restore automatic publication” / «Верни автоматическую публикацию».** Run `sr mode auto` and verify with `sr mode`.
- **“Turn off Speed Read” / «Выключи скорочиталку».** Run `sr disable`. Verify `sr status` prints `disabled`. A disabled reader stays off until the user asks to turn it on.
- **“Turn Speed Read back on” / «Включи скорочиталку».** Run `sr enable` and verify `sr status` prints `enabled` or `on-demand` according to the saved mode. The user can open a document or run `sr library` to start reading.
- **“Uninstall Speed Read” / «Удали скорочиталку».** Run `sr uninstall` from the identified installation. Use `--prefix` when needed to identify the user's npm prefix. Read and report any preserved custom skills. Verify the package is absent from that prefix and its `sr` command is gone. An already absent package needs no reinstall. A request to uninstall is not an instruction to erase the reading library or delete a source checkout.

If the application is open in another client, refresh that client after the change. For optional integrations added outside `sr setup` (an OpenCode hook, Orca plugin, or a startup task), follow the [removal notes](docs/install.md#manual-integrations) to disconnect only the matching integration. If `sr --help` predates these commands, follow the older-version instructions in that guide. Do not prepare or publish a reading copy of a disable or uninstall confirmation.
