# model-compare-opencode-plugin -- agent guide


OpenCode v2 plugin that keeps three model aliases inside the `openrouter` provider pointed at the best value-for-money picks from [canonical/model-compare](https://github.com/canonical/model-compare):

| Alias | Use |
|---|---|
| `openrouter/model-compare/balanced` | Everyday work |
| `openrouter/model-compare/price` | Bulk or mechanical work |
| `openrouter/model-compare/quality` | Planning or code review |

The plugin refreshes the ranking every 30 minutes, caches catalog data for 6 hours, pins each priority's pick with hysteresis, and injects the catalog's provider steering and reasoning effort into alias requests. `src/index.ts` is the server half; `src/tui.tsx` is the TUI half, precompiled to `dist/tui.js`.


## Documentation map

| File | Audience and scope |
|---|---|
| `README.md` | End-user installation, configuration, shortcuts, troubleshooting |
| `DESIGN.md` | Architecture, cache keys, pin rules, precompilation, vendoring, release runbook |
| `.test/README.md` | Local checkout recipe and the published-copy shadowing trap |
| `AGENTS.md` | This guide: rules, recurring questions, routine workflows |


## Always apply

- **Run the required checks before claiming a change works:** `npm test`, `npm run typecheck`, `npm run build`, and `node scripts/pack-smoke.mjs`. TUI and packaging changes need the last two; the build must run before `pack-smoke`.
- **Keep runtime dependencies at zero.** `package.json` has only `devDependencies`. `@opencode/plugin`, `@opentui/core`, `@opentui/solid`, and `solid-js` are supplied by the OpenCode host at runtime. `pack-smoke` enforces the zero-dependency contract and the runtime import allowlist.
- **Never hand-edit `vendor/model_compare.py`.** Re-pin it with `node scripts/sync-vendor.mjs <tag>`, which records the tag, commit, and SHA-256 in `vendor/UPSTREAM.json`. `--check` verifies the pin offline.
- **Treat `dist/` as generated.** Do not commit it. Keep the `"./tui"` export at `./dist/tui.js`; a raw TSX entry from an npm install fails with `Cannot find package 'react'`.
- **Work in a worktree under `.worktrees/`**, which is gitignored. The repository root's `opencode.json` and any global npm install apply to worktrees too, which affects local testing.
- **Do not commit, push, tag, or release unless the user asks.**


## Architecture at a glance

`src/core/` holds pure logic: ranking, weight merging, pin hysteresis, reasoning depth, steering projection, and endpoint comparison. `src/sources/` acquires the catalog from the vendored Python script or the published `catalog.json`. `src/opencode/` owns alias planning, refresh, the primary-request guard, plugin storage, and command builders. `src/rpc.ts` is the typed contract between the two halves.

The plugin registers two `http.request` hooks. The guard aborts a primary turn when the agent's configured model is a disabled alias, even if `--model` names a concrete model. The injection hook modifies only alias requests: it adds `provider` steering, `reasoning.effort`, and capability-based endpoint ordering; non-alias primary bodies are read up to 256 KiB only to record the requested effort. Concrete model request bodies, including picks from the report dialog, are never modified. The `http.response` hook peeks at the first 4 KB of every 2xx primary response across providers for the served endpoint and model; `alt+e` and `/model-compare`'s transcript line report it.


## Troubleshooting and FAQ


### Picks differ from model-compare.dev

Check these in order:

1. **Source.** `options.source` decides where the catalog comes from. `remote` fetches `catalogURL`; `auto` and `local` run the vendored script. Both local paths pass `--catalog --safety-retention google`, matching the publisher, so a current checkout should not diverge for retention reasons. A `scriptPath` override pointing at a CLI older than v0.7.12 lacks that flag: `auto` falls back to `remote`, while `local` falls back to stored pins or `options.fallback`. Parity with the published retention policy is intentional and not configurable.
2. **Cache age and site freshness.** Catalog data is cached for 6 hours; `/model-compare` reports the plugin's own data age. The site may have published a newer catalog than your cache.
3. **Pins.** Each priority keeps its pick for `pinDays` (14 by default) and switches early only when the model disappears, becomes unrunnable, fails the text-generation guard, or trails a newcomer by `minLead` (0.03). The site has no hysteresis.
4. **Weights.** `options.weights` overrides change the scores and the ranking.

To compare raw catalogs:

```sh
python3 -I -B vendor/model_compare.py --catalog --safety-retention google > /tmp/opencode/local-catalog.json
curl -fsSL https://model-compare.dev/catalog.json -o /tmp/opencode/published.json
```

Compare candidate pools and scores, not only top picks. If the catalogs match, inspect pins and weights. Before 0.9.6, the plugin omitted the flag and inherited the script's `none` default, which dropped endpoints that only offer Safety Retention (including Google's Gemini 4 family); that smaller candidate pool could change any of the three priorities. `quality` was the visible case in the original report, not a scoring bug.


### The variant shows `default` while the model was ranked at `high`

Effort is a value in the request body (`reasoning.effort`). A variant is OpenCode's named preset (`provider/model#variant`). `default` means "no variant selected", not "no reasoning". A bare alias shows `default` because the plugin sets the effort below the model registry, on each request, from the current pick's `reasoning.preferred_effort` (falling back to `quality_effort` for pre-update catalogs). An explicit `#variant` or a body that already sets `reasoning` wins. `alt+e` reports what the last request actually asked for. See `README.md` ("Reasoning efforts and variants") and `DESIGN.md` ("Reasoning-depth pinning, capability ordering, and variant mapping").


### `alt+m` or `alt+u` appeared to do nothing

OpenCode bug #57771 keeps a plugin-initiated `session.switchModel` from updating the prompt selection. The plugin detects the mismatch and shows a masked-switch dialog: `return` opens the host model picker, `d` disables the warning, `escape` dismisses it. `Variant unavailable` means a bound `#variant` no longer exists after the alias moved to another pick; keep alias bindings bare in `opencode.jsonc` and agent frontmatter.


### A local checkout loads the published plugin, or the old version

OpenCode registers plugin IDs first-come-first-served. A global npm installation or an ancestor `opencode.json` registers `model-compare` first and the local `./src` copy is rejected with `Duplicate plugin ID: model-compare`. Check `/plugins`: `source` is `package` for the npm copy and `local` for the checkout. Use `npm run dev` (scratch project, global config hidden, shared data directory) or the `.test/README.md` recipe.

Package plugins reload after `opencode plugin update` or the `/plugins` dialog. Local directory plugins are not watched and need an OpenCode restart. If a running service keeps a stale or failed plugin state, `opencode service restart` restarts the shared server.


### `Cannot find package 'react'`

An npm-installed TUI entry is compiled by Bun's default TSX loader, because the Solid transform skips `node_modules`. The package must ship the precompiled `dist/tui.js`. Run `npm run build`; `pack-smoke` rejects a `./tui` export that points at raw TSX or an artifact that imports React.


### No aliases, or no ranking data

The aliases are registered inside the `openrouter` provider, so connect that provider first. `model-compare: no eligible ranking data` means the alias is disabled: set `options.fallback`, or check Python and network access. A catalog whose models all fail the text-generation guard disables the alias too. Run `/model-compare` to read the plugin's own catalog data age, not upstream's `generated_at`. `opencode serve` suppresses plugin warnings.


### A pick change takes about 90 seconds

When a refresh flips a pick, OpenCode reloads its provider, model, and agent registries. Runs started during the reload wait for it to finish.


### Is this a plugin bug or an OpenCode bug?

Check the host behavior first. The plugin relies on documented `context.*` APIs and the `http.request` and `http.response` hooks, and it works around known host issues rather than patching internals. Search the OpenCode repository for the symptom, then reproduce without the plugin. Upstream bug #57771 is already handled by the masked-switch dialog.


### Dependabot alerts are development-only

Dependabot can report dozens of alerts against `package-lock.json`. Check `dependency.scope` and `relationship` first: they are transitive development dependencies of the pinned OpenCode SDK and OpenTUI stack, not the published plugin. The package has no runtime dependencies, `npm audit --omit=dev` is clean, and the vulnerable code is not part of the plugin's build or test path. The critical `cross-spawn` advisory is Windows-only, while CI and development here run on Linux. Do not add `overrides` to force `tar`, `glob`, or `minimatch` to fixed majors; npm's own tooling still pins the vulnerable ranges. Re-check when the OpenCode host generation changes.


## Routine workflows


### Local development and tests

```sh
npm ci
npm run dev
npm test
npm run typecheck
npm run build && node scripts/pack-smoke.mjs
MC_INTEGRATION=1 npx vitest run tests/integration/
```

`npm run dev` isolates configuration only: it shares credentials, sessions, and plugin state with your normal OpenCode data directory, so alias switches in the dev TUI rewrite the live aliases.

The integration suite needs `opencode`, `python3`, `sqlite3`, and network access, and it runs one session at a time on port 14721. `fixtures/catalog-v0.7.0.json` is the schema-v6 contract fixture, despite the historical file name. Regenerating `package-lock.json` needs npm 11 or newer (`npx npm@11 install`); `npm ci` works on npm 9 through 12. Keep `@opencode/plugin`, `@opencode/theme`, and the `@opentui/*` packages on the host generation the plugin targets.


### Vendoring a new upstream version

1. Check `canonical/model-compare` tags on GitHub (or a sibling checkout outside the worktree).
2. Run `node scripts/sync-vendor.mjs <tag>`.
3. Run `npm test`; the conformance suite checks `--version`, schema v6 output, required fields, recomputed scores, and the stdlib-only import allowlist.
4. Inspect diffs that touch imports, URLs, environment variables, subprocesses, or file writes.
5. Note the upstream tag in the release notes.

Scheduled workflows open a draft upgrade PR, run a nightly live canary, and check the pinned SHA-256 weekly.


### Cutting a release

1. Bump `version` in `package.json` and `package-lock.json`; commit `chore: release X.Y.Z`.
2. Tag `vX.Y.Z` and publish a GitHub release.
3. `release.yaml` checks the tag against the package version, runs the four required checks, runs the catalog v6 canary, and stages the package on npm through OIDC trusted publishing.
4. A maintainer approves the staged package with 2FA: npmjs.com, package page, Staged Packages, Approve, or `npm stage approve <stage-id>`.

The workflow stages; it does not publish. On npmjs.com, the trusted-publisher entry must name `release.yaml`, this repository, and the `release` environment, with both "Allow npm publish" and "Allow npm dist-tag" unchecked. Do not cut a GitHub pre-release unless a prerelease on npm is wanted; the trigger fires for pre-releases too.


### Changing docs

`README.md` is for users, `DESIGN.md` for maintainers, and `.test/README.md` for local testing. When behavior changes, update every document that describes it. Keep sentence-case headings and avoid first-person plural. New prose uses ASCII punctuation; match the surrounding file's structure and do not mechanically rewrite existing typography.


### Fixing a GitHub issue

Reproduce first, then make the change in a worktree. Behavioral fixes start with a failing test. Run the required checks, review the diff for edge cases, and leave the work uncommitted unless the user asks for a commit. PRs target `canonical/model-compare-opencode-plugin` (`origin`).


## Key files

| Path | Purpose |
|---|---|
| `src/index.ts` | Server plugin entry (`"."` export): aliases, hooks, refresh, guard |
| `src/tui.tsx` | TUI entry: dialogs, shortcuts, footer status, `alt+e` |
| `src/core/` | Pure ranking, pins, reasoning, steering, endpoint comparison |
| `src/sources/` | Catalog acquisition from the vendored script or remote URL |
| `src/opencode/` | Alias planning, commands, refresh loop, storage, guard |
| `src/config.ts`, `src/rpc.ts` | Option parsing and the typed runtime/TUI contract |
| `vendor/model_compare.py` | Vendored upstream CLI, pinned by `vendor/UPSTREAM.json` |
| `scripts/` | TUI build, local launcher, pack-smoke, canary, drift, vendor sync |
| `fixtures/catalog-v0.7.0.json` | Recorded schema-v6 catalog contract fixture |
| `tests/` | Hermetic unit and conformance tests; opt-in live integration suite |
| `.github/workflows/` | CI, release staging, vendor upgrade PRs, canary, drift |
