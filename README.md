# LN Launcher

Electron port of Project Lightning, containing **only** the **Bypass** and **Online Fix** features.
Everything else (store, library, SteamLess, downloads manager, Nexus/IGDB browsing, LightningTools,
gamepad support, i18n, Supabase accounts, updater) was intentionally left out.

The download plumbing mirrors the official Project Lightning V5 Electron app rather than the old
WPF code, which matters: see [Where the files come from](#where-the-files-come-from).

## Run

```bash
cd ELN
npm install
npm start      # npm run dev to also open DevTools
```

## Build an installer

```bash
npm run build
```

Produces in `dist/`:

| File | What it is |
| --- | --- |
| `LN-Launcher-Setup-1.0.0.exe` | NSIS installer (lets the user choose the install directory) |
| `LN-Launcher-1.0.0-portable.exe` | Single-file portable build, no install |
| `win-unpacked/LN Launcher.exe` | Unpacked build, useful for debugging |

> **If launching from a VS Code integrated terminal silently does nothing** (or errors with
> `Cannot read properties of undefined (reading 'whenReady')`), the host has set
> `ELECTRON_RUN_AS_NODE=1`, which makes Electron run as plain Node and exit. Clear it first:
> `unset ELECTRON_RUN_AS_NODE && npm start`. A normal double-click of the built exe is unaffected.

## Where the files come from

**No GitHub token is needed anywhere.** `LightnigFast/gamesFixes` and `LightnigFast/onlineFixes`
are private repos, so hitting the GitHub API directly (as the WPF app did through the
closed-source `TokenProvider.dll`) cannot work. V5 solved this with a Cloudflare Worker, and
LN Launcher uses the same one:

| Purpose | Endpoint |
| --- | --- |
| Bypass file list | `nexus-images.pages.dev/api?appid=<id>&type=fix` → files with short-lived tokenised URLs |
| Artwork | `nexus-images.pages.dev/api?appid=<id>` → SteamGridDB hero / cover / logo |
| Bypass catalog | `raw.githubusercontent.com/.../bypass.json` (falls back to `data.json`) |
| Online Fix catalog | `nexus-links-alpha.vercel.app/onlinefix-fixes.json` |

Two mirrors are tried after the primary worker before giving up.

## What each feature does

### Bypass
`Home → Bypass → company → game → Apply Bypass`

- Companies: UBISOFT, EA, ROCKSTAR, DENUVO, PlayStation, OTHERS.
- Detail page shows Steam/exe launch support, required programs, known issues and notes.
- Games flagged `exclusion` in the catalog show a Windows Defender warning before installing.
- Downloads retry 3× per file, verify the byte count, and refresh the whole URL batch when one
  404s (the worker's URLs expire mid-download on large fixes).

### Online Fix
`Home → Online Fix → Apply Fix`

- 500+ fixes, paginated 18 per page, newest first, searchable by name or appid.
- Files come from GoFile share links. The direct link is resolved through GoFile's API, which
  needs an `X-Website-Token` derived from a secret hidden in their obfuscated front-end bundle —
  `gofile.js` runs that bundle in a locked-down VM with its hash function stubbed to recover it.
- Archives are password protected with `online-fix.me`.
- Every listed mirror is tried in turn before the install is reported as failed.
- Always shows the Windows Defender warning first — these files are flagged essentially always.

### Install flow (shared)
1. Pick the game's own folder inside `steamapps\common`. Selecting `common` itself, or anything
   outside `steamapps\common`, is rejected.
2. Files download with a live progress bar, speed and size. GoFile does not always send a content
   length, so that case shows a sweeping bar and a byte counter instead of a percentage.
3. The archive is unpacked into a temp folder, contents are moved into the game folder replacing
   existing files, then the archive and any multi-volume parts (`.z01`, `.z02`, …) are deleted.

Extraction uses the bundled `7za` for zip/7z/tar (including split `.z01` volumes) and
`node-unrar-js` for RAR, which `7za` cannot read — most Online Fix archives are RAR.

## Layout

```
assets/icons/app.ico    app icon, generated from res/icons/windows.png
src/main/main.js        window, IPC wiring
src/main/catalog.js     fetch + cache the bypass and online-fix catalogs
src/main/nexus.js       Cloudflare Worker client (file lists + artwork, with mirrors)
src/main/gofile.js      GoFile share link -> direct download link
src/main/installer.js   download with retry/refresh, unpack, cleanup
src/main/archive.js     7za + unrar wrapper, multi-volume detection
src/main/settings.js    remembers the last used folder
src/renderer/           single-page UI (no framework)
assets/                 logos and fonts copied from the WPF resources
```

## Notes

- The upstream catalogs are hand-edited and sometimes contain trailing commas. Newtonsoft.Json
  accepted those; `JSON.parse` does not, so `catalog.js` strips them before parsing.
  `bypass.json`/`data-fix.json` have needed this.
- Each catalog is cached under the app's user data folder and reused when the network is
  unreachable; the UI marks that state as "Offline - showing the last downloaded list."
- Only GoFile is implemented for Online Fix. The catalog also lists `rootz.so` mirrors, which V5
  resolves with a Playwright-driven browser; that dependency was deliberately not pulled in, and
  every entry currently carries a GoFile link.
