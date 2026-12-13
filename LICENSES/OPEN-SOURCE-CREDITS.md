# Offline open-source project credits

`pnpm credits:generate` rebuilds the About page's project inventory locally.
`pnpm credits:check` compares every generated output with the current inputs
without writing. `pnpm credits:test` runs the generator's focused fixture tests.
The desktop shell's `build` script regenerates credits before `electron-vite`.
The generator works offline and neither installs dependencies nor calls npm APIs.

The committed output files are:

- `apps/desktop/client/ui/src/shared/data/openSourceCredits.json`: project
  identities, versions, declared licenses, source URLs and npm/vendored notices.
  The desktop shell copies this file into `dist/credits/openSourceCredits.json`
  and serves it on demand over main-process IPC (`credits:read-electron-notice`)
  so the 3+ MB JSON is never inlined into renderer JavaScript bundles.
- `apps/desktop/client/ui/src/shared/data/openSourceElectronCredits.json`: full
  Electron bundled license texts keyed by primary inventory project ID. The UI
  loads this larger file only when one of those project notices is expanded.
- `LICENSES/electron/LICENSES.chromium.html`: Electron's original notice file,
  copied byte for byte. Existing packaging configurations include `LICENSES`.

The generator starts with dependency declarations from all workspace manifests
listed by the pnpm lockfile importers. It resolves them using `pnpm-lock.yaml`
and follows dependency/optional dependency edges in its v9 snapshots. When a
current manifest declaration has no entry there, the installed
`node_modules/.pnpm/lock.yaml` supplies its resolution and an explicit fallback
diagnostic. Installed metadata supplies the actual name, version, license and
repository/homepage; an installed version mismatch is a failure. Required
missing packages or snapshots fail generation before publishing any output.

Only reachable package paths are read. The generator does not enumerate the
virtual store, so old versions left behind by earlier installs cannot join the
inventory merely by existing on disk. Missing optional packages are recorded in
metadata rather than assigned guessed license text. `installedPlatform` records
the OS and architecture of the installed inputs. Cross-platform optional
dependencies can therefore differ when the inventory is regenerated elsewhere.

Dependency declarations of the shell, renderer, agent, local BFF and shared
runtime packages seed `runtime`; their development declarations, root tools
and E2E tools seed `development`. Runtime wins when a package is reachable in
both, and `alsoDevelopmentPackageIds` records that overlap. The shell's Electron
package is credited as runtime even though npm declares it as a development
dependency; its npm download/extraction helpers retain their development scope.
These scopes describe dependency reachability, not a measurement of bundler
tree shaking or files included in a specific release.

Every reachable package is scanned for LICENSE/LICENCE, NOTICE, COPYING and
COPYRIGHT files, including nested notice directories. This preserves embedded
font, WASM and data notices such as pdfjs-dist's `standard_fonts`, `wasm`, `iccs`
and `cmaps`. Nested `node_modules` and symlinks are not traversed. License strings
come from package metadata, without interpreting the text as a guessed SPDX
identifier. Unknown declarations/URLs and missing notice files remain explicit.

The Electron HTML contains project names, homepage URLs and license text, but
does not provide a version/SPDX field for each component. Those entries use an
empty version and `UNKNOWN` declaration with their complete notice text in the
separate bundle; Electron's parent version is retained in inventory metadata.
The original HTML SHA-256 is also recorded. No component inherits an invented
version or license from Electron.

`LICENSES/open-source-extra-projects.json` records non-npm and vendored sources
declared by root `NOTICE`: OrisonSpace, SearchBoost, llmlint,
oh-story-claudecode/story-deslop, lossless-claw, React Bits, NovelAI Prompt
Studio 2.0.10 (pure-logic core in `packages/novelai-core`), and StoryForge 4.0.9
(MIT). Their existing license copies and evidence files
are inputs. In particular, the adapted UI components under
`apps/desktop/client/ui/src/shared/components/react-bits/` (`ShinyText.tsx`,
`shiny-text.css`, `Stepper.tsx`, `Stepper.css`) are credited
under `LicenseRef-MIT-Commons-Clause` (`LICENSES/react-bits-LICENSE.md`, pinned
to `DavidHDev/react-bits` commit `310fc737fadcaa149a4e06fb088fc95332dc8bfb`):
they are embedded solely as UI elements of the free, open-source Closure desktop
application, are excluded from Closure's repository-wide `AGPL-3.0-or-later`
commercial-sale grant, and must not be extracted or sold standalone as a UI
component library or commercial SDK.
The historical story-deslop attribution lacks a verified original version and
license provenance; its preserved local declaration is included with that
limitation recorded. Existing OrisonSpace attribution differs from the fixed
upstream license header; the original root `NOTICE` is retained separately.
Fonts and artwork use their separate About page notices and are not duplicated
as npm dependency entries.

The same explicit source catalog also declares embedded runtime components:
QuickJS-NG in `quickjs-wasi@3.7.1/quickjs.wasm`, and Mbed TLS in that package's
`extensions/crypto/crypto.so`. Their existing pinned license originals are
verified against `LICENSES/native-runtime.MANIFEST.json` before being copied into
the inventory; neither original text nor copyright is rewritten. Mbed TLS's
declared `Apache-2.0 OR GPL-2.0-or-later` alternatives are retained without a
compatibility conclusion or an inferred selection. Component release versions
remain empty when the catalog provides only a source commit.

The installed wrapper README also identifies ada-url in its URL extension and
dlmalloc heap metadata in its WASM snapshot implementation. Those projects are
included with their observed artifact bindings and explicit unknown version,
source URL and license fields: these inputs contain no separately pinned
original license texts for them. Their declarations do not inherit the host
wrapper's MIT license.

Each embedded entry must bind to a reachable runtime package and readable
package files; those files' sizes and SHA-256 values are recorded in metadata.
This is current installed-artifact evidence, alongside preserved source
declarations, and does not prove the complete compiled-source composition of a
specific release. The original-license catalog's Misaka entry is an implementation
reference and is shown separately under About's References category. It is not
counted as an installed or vendored dependency. The curated renderer data in
`apps/desktop/client/ui/src/shared/data/referenceCredits.ts` retains its pinned
source and imports the original license directly; research-only candidate lists
are not automatically converted into project credits.

The same References category credits `dagrejs/graphlib` and
`Azgaar/Fantasy-Map-Generator` (with retained reference commits and original MIT
texts in `LICENSES/reference-projects/graphlib-MIT.txt` and
`LICENSES/reference-projects/fantasy-map-generator-MIT.txt`), NeuroBook's world
state, Promise and brief models, plus the explicitly adopted architectural
patterns from LangGraph, Strands Agents and OpenAI Agents SDK.
`LICENSES/reference-projects/SOURCES.json` records the adoption evidence and
official license captures. The four architectural pattern references without a
retained adoption version/commit leave their UI version empty and date the
current upstream license check instead. The Strands NOTICE is retained alongside
its Apache license. These curated records are not generated from the dependency
graph or included in dependency counts.

The preserved Pi 1.8.0 monorepo MIT text (`LICENSES/pi-runtime-1.8.0-MIT.txt`)
is attached to the seven currently reachable Pi package records (`pi-ai`,
`pi-durable`, `pi-codemode`, `chord`, `pi-schema`, `pi-telemetry`, and
transitive `pi-images@0.1.1`), whose metadata must declare the expected MIT
license and upstream repository. The
historical `LICENSES/pi-agent-core-1.0.0-MIT.txt` filename is also retained in
`LICENSES/native-runtime.MANIFEST.json` for packaging-hook verification without
adding that absent package to the dependency graph. Local transport/runtime
modifications to `pi-ai` and `pi-durable` are documented in root `NOTICE` and in
each modified package's `CLOSURE-MODIFICATIONS.json` (the former `@google/genai`
transport patch was retired upon upgrading to upstream `@google/genai@2.32.0`).

Additional 0.5.0 upstream license and closure texts preserved under `LICENSES/`
and published in `scripts/publish-paths.json` include:

- `LICENSES/claude-agent-sdk-LICENSE.md` (`@anthropic-ai/claude-agent-sdk`)
- `LICENSES/jose-6.2.12-MIT.txt` (`jose`)
- `LICENSES/storyforge-4.0.9-MIT.txt` (`StoryForge` 4.0.9, MIT)
- `LICENSES/opencc-js-1.4.2-MIT.txt`, `LICENSES/opencc-js-1.4.2-Apache-2.0.txt`,
  and `LICENSES/opencc-js-1.4.2-THIRD_PARTY_LICENSES.md` (`opencc-js` 1.4.2)
- `LICENSES/studio-markdown-1.9.14-closure-LICENSES.json` (historical upstream
  license closure snapshot)

The public-source allowlist includes the original license inputs required by
both this generator and the existing packaging hook; including a research
reference's retained document there does not automatically add a dependency
entry.

Outputs are sorted and contain no generation timestamp or absolute machine
paths. All inputs are read before publication, changed outputs are staged, and
each file is replaced atomically. Preparation errors retain previous outputs;
publication errors attempt to restore any outputs already replaced.

This is a searchable inventory of the current workspace's available dependency
and notice evidence, not a verified release SBOM or a license compatibility
determination. Preserve diagnostics and source notices when reviewing updates.
