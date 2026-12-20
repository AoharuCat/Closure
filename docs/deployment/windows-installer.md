# Windows Installer Packaging

Closure uses `electron-builder` to produce Windows NSIS installers (Lite & Full) and portable unpacked builds.

## Build Commands

From the repository root:

```powershell
pnpm install
pnpm package:desktop:lite           # Standard Lite NSIS installer (supports auto-update)
pnpm package:desktop:full           # Full Offline NSIS installer (requires staged local weights)
pnpm package:desktop:portable:lite  # Portable Lite unpacked directory (zip for distribution)
pnpm package:desktop:portable       # Portable Full unpacked directory (use 7z split if > 2 GiB)
```

Installers are written to the root-level `release/` directory:

```text
release/Closure-Setup-0.5.0.exe        # Lite NSIS installer
release/Closure-Full-Setup-0.5.0.exe   # Full Offline NSIS installer (if within 2 GiB NSIS / GitHub limit)
```

> **2 GiB single-file limit note (Full edition):** If bundled local weights (`local-embedding/` + `local-llama/runtime/`) push the Full build above the 32-bit NSIS / GitHub Releases 2 GiB single-file limit, package via `pnpm package:desktop:portable` and distribute as split 7-Zip archives (e.g., `Closure-Full-Portable-v0.5.0-win-x64.7z.001/.002`, ≤ 1.8 GiB per volume) or ship a standalone offline model pack alongside `Closure-Setup-0.5.0.exe` (Lite).

Portable builds are written to separate output directories so Lite and Full builds never overwrite each other:

```text
release/portable-lite/win-unpacked/Closure.exe   # pnpm package:desktop:portable:lite
release/portable/win-unpacked/Closure.exe        # pnpm package:desktop:portable
```

Copy or zip the whole `release/portable-lite/win-unpacked/` (Lite) or `release/portable/win-unpacked/` (Full) directory together. `Closure.exe` is the launcher.

## Packaged Resources

The agent runs entirely in-process as TypeScript inside the Electron main process — there is no external runtime to bundle.

Native Node modules such as `better-sqlite3` and `@photostructure/sqlite-vec` are unpacked from asar so Electron can load their `.node` / native extension files directly. Static resources (`craft-kb` 10-language guides, `showcase-project` `00000`, `visual-kb`, `prompts`, `skills`, `agy-bridge`) are mapped via `extraResources`.

## Application Icon

The source logo is `apps/desktop/client/shell/resources/icon.png` (1254×1254). The Windows installer and `.exe` require a multi-size `.ico` (electron-builder expects at least 256×256). Regenerate it from the PNG whenever the logo changes:

```powershell
pnpm --filter @closure/desktop-shell gen:icons
```

This runs `scripts/generate-icons.mjs` (via `png-to-ico`) and writes `resources/icon.ico` with embedded 16/32/48/256 sizes. All four `electron-builder*.yml` configs (`electron-builder.yml`, `electron-builder.lite.yml`, `electron-builder.portable.yml`, `electron-builder.portable.lite.yml`) point `win.icon` at `resources/icon.ico`, and the runtime `BrowserWindow` uses the same icon for the window/taskbar on Windows and Linux (macOS uses the bundled `.icns` from electron-builder).

## Auto-update (electron-updater)

The app self-updates via [`electron-updater`](https://www.electron.build/auto-update) using the GitHub Releases feed. Only the NSIS installer build self-updates — the portable build does not (it falls back to opening the releases page).

The auto-update feed is live: `electron-builder.yml` declares the `publish` block (`provider: github`, `owner: AoharuCat`, `repo: Closure`) and `main/ipc/updateIpc.ts` points `UPDATE_REPO` at the same repository, so `checkForUpdate()` polls the GitHub Releases feed of [AoharuCat/Closure](https://github.com/AoharuCat/Closure/releases) on startup and from Settings.

### How it works

- `electron-builder.yml` declares the `publish` block (`provider: github` + `owner`/`repo`).
- On release, electron-builder uploads the installer plus `latest.yml` and a `.blockmap` to the GitHub Release. `latest.yml` is the feed the client polls.
- On startup (packaged builds only), the main process silently checks for updates when the `autoCheckUpdates` preference is on (default). A guided dialog appears only when a newer version is found.
- The dialog drives the full flow in-app: download (with progress) → "Restart & install". Major-version bumps (e.g. `1.x` → `2.x`) show a prominent banner.
- Users can also trigger a manual check from **Settings → General → Updates** or the top-bar menu.

### Portable builds

The portable (`target: dir`) build ships **without** `app-update.yml`, so `electron-updater` cannot self-download or self-install — even though `app.isPackaged` reports `true`. Calling `quitAndInstall()` there would silently fail.

`canSelfUpdate()` (in `main/ipc/updateIpc.ts`) gates on the presence of `process.resourcesPath/app-update.yml`:

- **NSIS install** → file present → full in-app download + restart-install flow.
- **Portable / dir** → file absent → `checkForUpdate()` queries the GitHub Releases API (`/repos/<owner>/<repo>/releases/latest`) directly and returns `status: 'available'` with `manual: true` and a `downloadUrl`. The renderer dialog then shows a single "open download page" button instead of in-app download/install. The startup check pushes the same as an `available` event (with `manual`/`downloadUrl`) so portable users still get notified. `update:download` / `update:install` also guard on `canSelfUpdate()` and open the releases page as a safety net. (If `UPDATE_REPO` were ever nulled, the check would return `not-configured` and the open-external fallbacks would no-op — kept as a deliberate kill switch.)

### Versioning

The git tag is the single source of truth. CI strips the leading `v` and writes the version into the root and shell `package.json` before building:

```powershell
node scripts/set-version.mjs 0.5.0   # or: pnpm set-version 0.5.0
```

This keeps `app.getVersion()`, the installer filename, and `latest.yml` all in sync with the tag.

### Cutting a release

1. Commit your changes.
2. Tag and push: `git tag v0.5.0 && git push origin v0.5.0`.
3. The `Release` workflow (`.github/workflows/release.yml`) builds with `--publish never` and atomically publishes the NSIS installer and portable zip via `publish-release`.

> The GitHub Release must **not** be a draft, or `latest.yml` is invisible to the updater and clients will never see the update.

