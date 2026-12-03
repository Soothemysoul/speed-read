# Installing Speed Read for a user

When the user gives you this repository URL and asks to install and configure Speed Read, follow the [installation guide](docs/install.md). For a web-only view, fetch the [raw installation guide](https://raw.githubusercontent.com/Soothemysoul/speed-read/main/docs/install.md). It covers Windows, macOS and Linux and includes commands in English and Russian.

1. Run the steps in the user's local environment when you have terminal access to it. In a hosted sandbox or browser-only chat, give the user the commands for their OS to run on their own computer and explain how to verify the result there.
2. Check Node.js, npm and any existing `sr` command as described in the guide. Install the built GitHub Release or use the user's existing linked checkout. Preserve other commands, worktrees, settings and local edits.
3. Confirm the installed release with `sr --version`. Older linked builds can predate this flag. For an install-and-configure request, use `sr setup --agent` with the name of the assistant handling the request (`codex`, `claude`, `opencode` or `pi`). If the assistant is unknown, provide the choices. Report the installed instructions path from the command. Plain reading needs no provider or key.
4. Use the guide’s temporary first document to get a real `sr … --url-only` link. Check the reader page and `/health` on that link's origin. Fetch `/api/doc?path=…` using the URL-encoded absolute sample path and confirm the sample text. Use only this sample for verification, so the user's documents and library entries stay private.
5. Return the working local document URL and how to start playback. If you only supplied local instructions, identify which checks the user still needs to run.
