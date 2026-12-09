# Agent Guide: scratch-editor

## AI-assisted development policy

See [CONTRIBUTING.AI.md](https://github.com/scratchfoundation/.github/blob/main/CONTRIBUTING.AI.md) for Scratch's
org-wide policy on AI-assisted contributions. The short version: human developers remain responsible for all code
they submit. Do not submit code you cannot explain and defend in a review.

## Agent defaults

Use these defaults unless the user asks otherwise:

1. Keep changes minimal and scoped to the user request. Do not refactor surrounding code, add features, or clean up
   style in areas you weren't asked to touch.
2. Do not preserve backward compatibility when it isn't required. When all callers are internal to a package,
   rename or restructure freely. All packages in this repo are published to npm and consumed externally, so treat
   each package's public exports as a contract and preserve compatibility unless explicitly told otherwise.
3. Write comments that explain the current code, not its history. Do not reference prior implementations,
   intermediate states, or what the code "used to do." If an approach seems counterintuitive, explain why it is
   correct now — not why it changed.
4. Prefer fixing root causes over adding surface-level workarounds or assertions.
5. When fixing a bug, start by adding one or more failing tests that reproduce it, then implement the fix. Iterate
   until all tests pass, including but not limited to the new tests. Use the test framework already in use in that
   package — see "Packages at a glance" below.
6. When adding runtime guards for states that should never happen, log actionable context (function name, relevant
   IDs, key flags) rather than failing silently. Use `console.warn` for recoverable states and `console.error` for
   invalid required data.
7. Preserve failure semantics when refactoring. An implicit crash (null dereference, `!` assertion) should become
   an explicit `throw` with a useful message — not silent failure. Code that previously wouldn't crash still
   shouldn't, but consider whether a warning is warranted. Replacing a potential null dereference with
   `if (!foo) return` could make a bug harder to find; `if (!foo) throw new Error(...)` surfaces it.
8. Do not add error handling, fallbacks, or validation for scenarios that cannot happen. Trust internal code and
   framework guarantees. Only validate at system boundaries (user input, external APIs).

## What this repository is

`scratch-editor` is an npm workspaces monorepo containing the packages that make up the Scratch editor. It was
assembled by migrating previously separate repositories into a single repo.

All packages are published to npm under the `@scratch/` scope. They are consumed both internally (e.g.,
`scratch-www` loads `scratch-gui`) and by third parties.

## Build and lint

Run workspace-wide commands from the repo root:

```sh
npm run build    # Build all packages (production)
npm test         # Test all packages
npm run clean    # Clean all packages
```

Run per-package commands from the package directory, or from the root with `--workspace`:

```sh
cd packages/scratch-vm && npm test
# or equivalently:
npm test --workspace=packages/scratch-vm
```

Each package defines its own `test` and `build` scripts; see "Packages at a glance" for specifics.

**Commit messages are enforced.** Husky + commitlint validate every commit against the
[Conventional Commits](https://www.conventionalcommits.org/) format. A commit that doesn't conform will be
rejected by the pre-commit hook.

**Licenses differ by package.** Most packages are `AGPL-3.0-only`; `scratch-blocks` is `Apache-2.0`. Each
package's `license` field picks its text from `LICENSES/`, and `npm run update-legal` writes the `LICENSE` files.
Don't edit `LICENSE` files by hand or copy code between packages with different licenses without asking.

## Repository layout

```text
packages/
├── scratch-blocks/         Block palette and code area, built on Blockly (Apache-2.0)
├── scratch-gui/            React-based editor UI
├── scratch-vm/             Virtual machine that runs Scratch projects
├── scratch-render/         WebGL renderer for the stage
├── scratch-svg-renderer/   SVG asset processor
├── task-herder/            Async task scheduler with rate limiting
├── hrai-server/            hrai tutor server; currently only the model evaluation harness
└── scratch-media-lib-scripts/  Build scripts for media library assets
scripts/                    Monorepo-level utility scripts
```

## Packages at a glance

| Package | Language | Bundler | Tests |
| - | - | - | - |
| `scratch-blocks` | TypeScript | webpack | Vitest (unit + browser) |
| `scratch-gui` | JavaScript / JSX (some TypeScript) | webpack | Jest |
| `scratch-vm` | JavaScript | webpack | Tap |
| `scratch-render` | JavaScript | webpack | Tap |
| `scratch-svg-renderer` | JavaScript | webpack | Tap |
| `task-herder` | TypeScript | Vite | Vitest |
| `hrai-server` | TypeScript | — | Vitest |
| `scratch-media-lib-scripts` | JavaScript | — | Jest |

`task-herder` represents the target stack for new packages (TypeScript + Vite + Vitest). The other packages
reflect the legacy stack and are being migrated incrementally.

## Technology conventions by package

**For existing packages**: follow the conventions already in use in that package — language, bundler, test
framework, and style. Do not introduce TypeScript into a JavaScript package, or Vitest into a Jest package,
unless that migration is the explicit goal of the task.

**For new packages**: follow the org defaults — TypeScript, Vite, Vitest, `eslint-config-scratch`.

All packages use ESLint 9 flat config (`eslint.config.mjs`) with `eslint-config-scratch`. If a package also uses
Prettier (currently `scratch-blocks` and `task-herder`), run `npm run format` in addition to lint.

Browser builds target [Baseline Widely Available](https://web.dev/baseline), via the browserslist query
`baseline widely available`. Runtime floors in `packages/scratch-gui/src/lib/supported-browser.js` should match
the core-browser mins of that query.

### scratch-gui specifics

- React functional components with hooks for new code; class components exist in older code.
- Keep components presentational where possible; connect to Redux only in container files.
- Use `react-intl` / `FormattedMessage` for all user-visible strings. Do not hardcode English in JSX.
- After adding or changing messages, run `npm run i18n:src` to update the translation source file.
- The extractor (`babel-plugin-react-intl`) only sees `defineMessages()`, `<FormattedMessage>`, and the wrappers
  listed in `additionalComponentNames` in `.babelrc`. Messages declared with `defineMessage()` (singular) or as
  a bare descriptor object in a prop are silently dropped from `translations/en.json` and never get translated.
- `src/lib/local-messages.js` carries translations for message IDs the published `scratch-l10n` bundle does not
  have yet. Remove entries from it once the bundle ships them.
- Integration tests (`test/integration/`) require a browser environment via Jest + jsdom; they are slow and
  should not be run unnecessarily. Smoke tests (`test/smoke/`) require a live server.

### hrai-server specifics

- Not published; `private: true`. It is the only package outside the `@scratch/` scope, because hrai
  is a distinct product name and the `TRADEMARK` file reserves the Scratch marks.
- Its tests call a **model** through pi and are therefore slow and environment-dependent.
  They skip loudly, printing the reason, when the model is unavailable — never silently green.
- `npm test --workspace=packages/hrai-server` needs `ollama serve`, `ollama pull qwen3:14b` and
  `HRAI_OLLAMA_HOST=http://localhost:11434 HRAI_OLLAMA_MODELS=qwen3:14b`. Override the model with
  `HRAI_EVAL_MODEL`, a `provider/model[:thinking]` reference.
- Password recovery is email-based and optional: `HRAI_SMTP_URL` / `HRAI_MAIL_FROM` /
  `HRAI_EDITOR_URL`. With no SMTP relay configured the reset link is written to the server
  log rather than sent, and `npm run reset-password --workspace=packages/hrai-server`
  resets a password from the machine itself.
- Every model is reached through the pi SDK (`@earendil-works/pi-coding-agent`, pinned exactly).
  A hosted subscription and a local server are both pi providers; a hosted one sees the child's
  project text. Credentials are per profile under `$HRAI_DATA_DIR/pi/users/<id>/auth.json`, and a
  socket without a profile gets no model. The Compose deployment serves llama.cpp as provider
  `llama`. See the package README.
- The tutor is a persistent pi agent session per profile and project with a `tell_child` tool
  that is the only path to the child; the pedagogical policy runs on its arguments.
- `HRAI_DELEGATE_COMMAND` (absolute path; `HRAI_DELEGATE_TIMEOUT_MS`) gives the tutor a
  `delegate_task` tool. It works only in the build turn that follows plan acceptance, where the
  tutor delegates the game prototype and reviews it. The command's stdout is untrusted:
  `src/starter-builder.ts` validates it, and the template is the fallback. See the package README.
- `HRAI_PUBLIC=1` is public mode: invite-only registration (`npm run invite`), `__Host-` cookie,
  origin checks against `HRAI_ALLOWED_ORIGINS`, rate-limited sign-in, password sign-in off unless
  `HRAI_PASSWORD_LOGIN=on`, AI off unless
  `HRAI_AI_PROVIDERS` lists providers, API-key logins only and by a parent, credentials encrypted
  with `HRAI_CREDENTIAL_KEY`, and optional sign-in through an OpenID provider (`HRAI_OIDC_*`,
  Pocket ID). Without it a local deployment behaves as before. See the README.
- The server runs under `node --experimental-strip-types`: no parameter properties, enums or
  namespaces in `src/` (`test/strip-types.test.ts` guards this).
- Every turn is logged to `$HRAI_DATA_DIR/agent-log/YYYY-MM-DD.jsonl` with no flag set, is shown
  live in the editor panel's Záznam tab, and is mirrored to the terminal when `HRAI_AGENT_TRACE`
  is `1` or a file path. A log holds the child's project text — treat it as project data.

### scratch-vm specifics

- Extension entry points live in `src/extensions/`. Each extension exports a class with `getInfo()` and block
  implementation methods.
- i18n strings in extensions are extracted with `format-message`. Run `npm run i18n:src` after changing them.

## npm workflow

Use `npm ci` from the repo root to install all workspace dependencies from `package-lock.json`.

When adding or updating a dependency in a specific package:

```sh
npm install some-package@version --workspace=packages/scratch-vm
```

This updates both `package.json` in the target package and the root `package-lock.json`.

Keep each section of a package's `package.json` (`dependencies`, `devDependencies`, `scripts`) in alphabetical
order. The same applies to the root `package.json`.

**Do not publish packages manually.** Every package has a `prepublishOnly` script that will error if you try.
Publishing is handled exclusively by the CI release pipeline.

## Deployment

Deployment is a manual SSH-based rollout to the Ubuntu GPU host. There is no deployment pipeline:

1. Push the validated `main` branch to `origin`.
2. SSH to the Ubuntu deployment machine.
3. In the deployment checkout, pull `main` fast-forward-only:
   ```sh
   git pull --ff-only origin main
   ```
4. Pull updated base/service images and rebuild/recreate the Compose stack:
   ```sh
   docker compose pull
   docker compose up -d --build --remove-orphans
   ```
5. Verify service state and recent logs:
   ```sh
   docker compose ps
   docker compose logs --tail=100 hrai editor
   ```

The Ubuntu host must provide `/dev/dri/renderD128`, Vulkan access, and `render`/`video` group permissions. Persistent HRAI profiles and projects live in the `hrai-data` Docker volume. Back up that volume before rollout when data preservation matters. The local Apple Silicon development machine is not the deployment target because the stack uses Linux GPU/Whisper container images.

## Before submitting changes

Review all changes and confirm:

- **Scope**: Changes are confined to the user request; nothing extra was added or modified.
- **Correctness**: Logic is sound and edge cases were considered.
- **Comments**: Comments are necessary, short, and clear; self-explanatory code has none.
- **Simplicity**: Implementation is as simple as possible; no speculative abstractions remain.
- **Documentation**: Update `AGENTS.md` and any other documentation files whose content is affected by the change
  (commands, repo structure, conventions, etc.). The "Packages at a glance" table is particularly prone to going
  stale when a package migrates its tooling.
- **Commit format**: Commit message follows Conventional Commits — the husky hook will reject it otherwise.
- **Build passes**: `npm run build` (or `npm run build` in the affected package) completes successfully.
- **Tests pass**: `npm test` (or `npm test` in the affected package) completes with no failures.
- **No lint errors**: `npm run test:lint` (or `npm run lint`) passes in the affected package.
