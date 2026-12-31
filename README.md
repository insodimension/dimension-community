# dimension-community

**Dimension Community** — the public shelf for the **Dimension** platform: community components,
layouts, instruments and spaces.

Dimension's UI is assembled from **slots**. The slot set is **open and
layout-owned** (doc 68 §4.1): a layout plugin declares its own slots;
well-known names (`rail · dock · workspace · thread · composer · mark`) are
platform-published *conventions*, not a closed law. This repository is where
the fillings live: anyone can ship a rail, a mark, a dock instrument, a
layout, or a whole space, and Dimension installs it as a plugin.

## What lives here

```
packs/
  build/          A LAYOUT declaring its own slots (ca-switcher / ca-rail /
                  ca-workspace / ca-dock), shipping the Build space — the Code
                  space rebuilt entirely from marketplace packs.
  mochi-mark/     A mark component: the import-surface FLOOR (react only).
  pulse-mark/     The Store's demo mark: zero Fraym UI, one granted binding.
  artifactory-threejs/
                  An ARTIFACTORY — an MCP App, the reference three.js server
                  from modelcontextprotocol/ext-apps, byte-for-byte. Packaging
                  only: `mcp.json` names the server, `plugin.json` says
                  `artifactories: [{ mcpServer }]`. Rendered live in the
                  artifact-view seat 2026-09-07.
  artifactory-system-monitor/
                  The second artifactory pilot: an app-only tool the model never
                  sees, called from the View through the engine's consent gate.
  swiss-knife/    A GROUP plugin: small useful things behind one switch. The
                  `present` tool, the Viewer (an artifactory, an MCP App) and
                  two stream rules (TTSR) that interrupt an edit/write the
                  moment it adds a code comment.
.dimension-plugin/
  marketplace.json  The catalog Dimension's plugin system reads — GENERATED
                    from the packs by `scripts/build-index.ts` (see below).
```

Each pack has two files, with the same name and version. `plugin.json` says what
the pack is, with everything specific to Dimension under
`extensions["ai.insodimension.dimension"]`. `package.json` makes it installable
and needs a `"dimension": { "name": "<pack>" }` block.

To build one, ask Dimension: its `create-dimension-plugin` skill has a template
for each kind of pack, and `plugins {"op":"check","name":"<folder>"}` reads the
pack with the app's own code and lists every mistake with its fix.

## The three tiers, by import surface

| Tier | Import surface | Worked example |
|---|---|---|
| **Zero-import floor** | `react` only — the Store arrives as a prop/context value; styling on the host's `--fr-*` custom properties | `pulse-mark` |
| **In-tree** | `react` + enumerated `@insodimension/ui` VALUES (older packs here still write `@fraym/ui`) (each one a permanent capability grant, settled per component) | `independent-composer` · `independent-thread` (granted PARTS + bricks) |
| **Sandboxed** | zero imports — the wire is MCP Apps (`io.modelcontextprotocol/ui`), the platform's Phase 4; a pack is a real MCP server plus a `ui://` View, and the engine hosts it | `artifactory-threejs` · `artifactory-system-monitor` (both `defaultEnabled: false`) |

## How a pack gets in

1. **Declare it.** In `plugin.json`, under `extensions["ai.insodimension.dimension"]`:
   `"type": "component"` (+ `components`), `"type": "layout"` (+ `slots`) or
   `spaces` — or, for an MCP App, `artifactories: [{ mcpServer }]` naming a
   server in the pack's `mcp.json`. Then run the check until it says `ok: true`
   with no warnings.
2. **Build against the published surface.** Facts come from the Store's
   published key table (`catalogue.json` in the Dimension repo — typed via
   `readFact`/`watchFact`); pixels are yours, drawn on `--fr-*` design tokens
   (house rule: tokens only, color-is-meaning stays the host's).
3. **Pass the gates.** The engine's decl validation (a manifest test in the
   monorepo pins it), your pack's own tests, and — for well-known slots — the
   conformance suite (`mountForTest` + per-slot fixtures from `@fraym/ui`).
   For a section that claims parity with a shipped surface, the gate is a live
   structural + behavioral comparison against it, not a self-written test.
4. Open a PR adding your pack under `packs/`, then run `bun scripts/build-index.ts`
   to regenerate the catalog and commit it too. Review + green gates = merged =
   published.

See [CONTRIBUTING.md](CONTRIBUTING.md).

## The catalog is generated, and it is all a client fetches

`.dimension-plugin/marketplace.json` is a **derived index** — never hand-edited.
`bun scripts/build-index.ts` walks `packs/*/` and writes one entry per pack from
that pack's own files (`package.json` for version/description/author/license/
category/tags, `plugin.json` for `pluginId`/`title`/`icon`/`requires`
and the `spaces[]` listings, with asset paths rewritten catalog-root-relative,
plus a `generalAgents[]` listing from each `general-agents/<name>/agent.md`, and
a `providers` listing of the voice and generator providers a pack declares).
It writes the same bytes to `.omp-plugin/marketplace.json`, the read path every
Dimension built before oh-my-pi #158 uses. `bun scripts/build-index.ts --check`
is a CI gate: a pack edited without regenerating fails the build, so the shelf
always describes the packs that are actually committed. Want different card
copy? Edit the pack, not the index.

This is what makes browsing cheap: a client fetches the **index only** — KBs at
any pack count — and paints every card from it (title, icon, version, screenshots,
the minimum Dimension the pack needs). A pack comes down only when someone
installs or updates it, as its own release build pinned by sha256 and size in the
entry's `release` field (CONTRIBUTING.md, "How your pack becomes a release
build"); a Dimension that predates that field installs from the entry's
`./packs/<name>` source instead. Nobody clones the mall.

### `requires.dimension`

A pack that needs a platform capability declares the minimum Dimension it runs
on, in the inner object of its `plugin.json`:

```json
"requires": { "dimension": ">=0.10.5" }
```

The generator lifts it into the pack's catalog entry, so the Store can say
"Requires Dimension ≥ 0.10.5 — update Dimension" on a card **before** anything is
downloaded, and the engine refuses install/load when the host is older. The value
is any semver range; it is matched against the Dimension PRODUCT version by the
engine and the plugin manager (`Bun.semver.satisfies`) — never by the UI. A host
whose version is unknown is never gated. Omit the field when your pack has no
floor; `packs/build` is the worked example.

### `requires.plugins`

A pack that calls another pack's tools declares the range of that pack it was
built against, next to `requires.dimension`:

```json
{ "requires": { "plugins": { "browser@dimension-community": "^0.9.13", "traction-assets": "^0.2.13" } } }
```

A key is `name` (a pack on the same shelf as yours) or `name@marketplace`. A
requirement resolves only in that one marketplace, never from another shelf the
person added. Install and update move the set together and list every pack they
moved; a pack whose requirement is not met is not loaded, and the Store says
which one. The range follows the engine's `isSemverRange` (at most 128
characters, at most 32 entries). Declare only packs yours cannot work without.

### `channel` — keep samples and work in progress off stable

A pack that is not a user feature on its own declares `"channel": "canary"` in the
inner object of its `plugin.json`: work in progress (`build`, `phone`) and every
sample, demo, reference or fixture pack (`example-agents`, `mochi-mark`,
`pulse-mark`, `artifactory-threejs`, `artifactory-system-monitor`). The
generator carries it into the catalog entry and the engine hides the pack — its
card, its General Agents and its install-by-name — from every install on the
`stable` release ring. Canary testers and dev builds still see it, and tests
read the pack from disk, so copying it as a template is unaffected. Omit the
field for anything that ships to everyone; the validator refuses any value but
`stable` or `canary`, because the engine treats a typo as unrestricted.

## General Agents

A pack may ship **General Agents** — the identity a session is opened as (a
space's marketing lead, say) — at `general-agents/<name>/agent.md`. They are
distinct from subagents, which stay in a pack's `agents/` under the open
standard. A space scopes its picker with `generalAgents.list`; users turn agents
on and off in Capabilities → General Agents. Start from `packs/example-agents`
and see [CONTRIBUTING.md](CONTRIBUTING.md#contribute-a-general-agent).

## Status and honesty

- A pack does NOT need the monorepo. `independent-composer` and
  `independent-thread` build from a bare directory with vite alone (verified by
  rebuilding one outside every repo: byte-identical bundle), because their whole
  outside world is the four externals their vite config declares — `react`,
  `react-dom`, `react/jsx-runtime`, `@fraym/ui` — which the HOST resolves at
  load time. Some older packs still take workspace dependencies and therefore
  build inside the Dimension checkout; that is their limitation, not the
  contract's.
- The **artifactory** contribution kind was **retired 2026-09-02** (the old
  lane never worked and was deleted) and **returned 2026-09-06/07 as an MCP
  App on the open standard** — nothing bespoke: a plugin names which of its
  `mcp.json` servers the engine hosts (`artifactories: [{ mcpServer, label?,
  icon? }]`), the engine spawns it once, reads the `ui://` View in-band, lends
  the tools to every ACP harness through a proxy, and renders the View in the
  `artifact-view` seat. The two packs above are the sandboxed tier's first
  members; a stranger's App from the ext-apps repo runs here unmodified. What
  is not built yet: a seat bound in a layout at boot (slice D) and a proof under
  a harness other than OMP.
- Runtime installation of UI component packs WORKS: a pack ships a committed
  `dist/` bundle, the app installs it from a marketplace source, and the loader
  resolves its imports through the host externals contract. The
  libraries are on npm, each with its own documentation in
  `node_modules/<package>/docs/index.md`: `@insodimension/ui` (components, icons,
  tokens), `@insodimension/mcp-app-kit` (the window of an MCP App) and
  `@insodimension/sdk` (session data and types).

## Using the marketplace

From a Dimension session:

```
plugins op:add-marketplace name:dimension-community source:insodimension/dimension-community
plugins op:catalog marketplace:dimension-community
plugins op:install name:independent-thread marketplace:dimension-community
```
