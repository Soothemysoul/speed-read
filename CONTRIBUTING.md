# Contributing to speed-read

Fork the repository and create a short-lived branch from `main` for each change. Open a pull request from your fork to the upstream `main` branch. In the description, explain what a reader or contributor can now do, how to reproduce a fix if relevant, and which checks you ran. For a visible reader change, a short recording or screenshot helps reviewers try it.

## Develop locally

Use a current Node 22.x or 24.x release (22.22.2+ or 24.15+ within those lines) with npm. From the repository root, install the locked dependencies and run the checks.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

The tests cover the reading engine, the browser UI in jsdom, the local HTTP server, and the CLI. The end-to-end smoke test builds the project and starts a real daemon.

For live UI development, run `npm run server` in one terminal and `npm run dev` in another. Start the daemon first so Vite can discover its port and proxy API requests. Use the Vite URL with the reader route from `npm run sr -- README.md --url-only`.

The OpenCode plugin has its own lockfile and test suite. For changes there, run these commands from the repository root.

```sh
npm ci --prefix plugin-opencode
npm --prefix plugin-opencode run typecheck
npm --prefix plugin-opencode test
```

For the Orca editor, build its bundle with `npm --prefix plugin-orca run build` after installing the root dependencies. Its integration guide covers host typings, validation, and plugin tests. [Orca plugin development](plugin-orca/README.md#develop)

## Pull requests and releases

Use a Conventional Commit title such as `fix(reader): restore the last word after a pause` or `feat(cli): add a library filter`. The pull request title becomes the squash commit subject on `main`. Keep the branch focused and wait for the required GitHub Actions check named **CI** to pass before merging.

Maintainers squash-merge approved changes into `main` and publish tagged GitHub Releases. Tags follow Semantic Versioning as `vMAJOR.MINOR.PATCH`, with a patch for compatible fixes, a minor version for compatible features, and a major version for breaking changes. GitHub Releases is the distribution channel. There is no npm registry publishing step. [Releases](https://github.com/Soothemysoul/speed-read/releases)
