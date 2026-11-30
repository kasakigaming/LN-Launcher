const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const { extract, volumeSiblings, ARCHIVE_EXT } = require('./archive');
const nexus = require('./nexus');
const gofile = require('./gofile');

// Online Fix archives from online-fix.me are password protected.
const ONLINE_FIX_PASSWORD = 'online-fix.me';

const MAX_RETRIES = 3;

/**
 * The destination has to be the game's own folder inside steamapps\common -
 * not "common" itself.
 */
function validateDestination(folder, gameName) {
  const normalized = String(folder || '').toLowerCase().replace(/\\/g, '/');
  const target = 'steamapps/common';

  const index = normalized.lastIndexOf(target);
  if (index === -1 || normalized.slice(index + target.length).length <= 1) {
    throw new Error(`You must select the game folder of ${gameName}, inside steamapps\\common.`);
  }
}

async function forceDelete(filePath) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.rm(filePath, { force: true });
      return;
    } catch (err) {
      if (attempt === 2) throw new Error(`Error trying to delete the file: ${err.message}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/**
 * Streams a URL to disk. Returns { ok, size, error } instead of throwing so the
 * caller can retry, refresh an expired URL, or fall back to another mirror.
 */
async function downloadFile(url, destination, { headers = {}, expectedSize = 0, onChunk } = {}) {
  try {
    const res = await fetch(url, { headers, redirect: 'follow' });
    if (!res.ok) return { ok: false, size: 0, error: `HTTP ${res.status}` };

    let received = 0;
    const body = Readable.fromWeb(res.body);
    body.on('data', (chunk) => {
      received += chunk.length;
      if (onChunk) onChunk(chunk.length);
    });

    await pipeline(body, fs.createWriteStream(destination));

    if (expectedSize && received !== expectedSize) {
      return { ok: false, size: received, error: `incomplete (expected ${expectedSize}, got ${received})` };
    }
    return { ok: true, size: received };
  } catch (err) {
    return { ok: false, size: 0, error: err.message || 'network error' };
  }
}

async function walk(dir) {
  const out = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full));
    else out.push(full);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Replaces `target` with `source`.
 *
 * On Windows this routinely fails on the first try: antivirus holds a handle on
 * a freshly extracted DLL while it scans it, and Steam or the game itself may
 * still own the original. Both clear on their own, so retry with backoff before
 * giving up, and strip the read-only attribute that also blocks deletion.
 */
async function replaceFile(source, target) {
  let lastError = null;

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await fsp.rm(target, { force: true });
      await fsp.rename(source, target);
      return;
    } catch (err) {
      lastError = err;

      // Temp dir lives inside the destination, so this should not happen -
      // but a junctioned game folder can straddle volumes.
      if (err.code === 'EXDEV') {
        await fsp.copyFile(source, target);
        await fsp.rm(source, { force: true });
        return;
      }

      if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') {
        await fsp.chmod(target, 0o666).catch(() => {});
      }

      await sleep(250 * (attempt + 1));
    }
  }

  throw new Error(
    `Could not replace "${path.basename(target)}" (${lastError?.code || 'error'}). ` +
    'Close the game and Steam, pause your antivirus for the game folder, then apply it again.'
  );
}

/** Unpacks `archivePath` through a temp dir, then removes the archive and its volumes. */
async function unpackAndClean(archivePath, destination, password) {
  const tempDir = path.join(destination, 'temp_extraccion');
  await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(tempDir, { recursive: true });

  try {
    await extract(archivePath, tempDir, password);

    const extractedFiles = await walk(tempDir);
    if (extractedFiles.length === 0) {
      throw new Error('The archive unpacked to nothing - it may be corrupt or incomplete.');
    }

    for (const extracted of extractedFiles) {
      const relative = path.relative(tempDir, extracted);
      const finalPath = path.join(destination, relative);
      await fsp.mkdir(path.dirname(finalPath), { recursive: true });
      await replaceFile(extracted, finalPath);
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  const siblings = volumeSiblings(
    (await fsp.readdir(destination)).map((n) => path.join(destination, n)),
    archivePath
  );
  for (const leftover of [archivePath, ...siblings]) {
    await fsp.rm(leftover, { force: true }).catch(() => {});
  }
}

/**
 * BYPASS — file list comes from the Nexus worker with short-lived tokenised
 * URLs, so no GitHub token is involved. Expired URLs surface as a 404, which
 * triggers a refresh of the whole batch.
 */
async function installBypass({ appId, gameName, destination }, report = () => {}) {
  validateDestination(destination, gameName);

  report({ stage: 'listing', message: 'Reading the file list...' });
  const listing = await nexus.fetchFixFiles(appId);
  if (!listing.ok) throw new Error(listing.message);

  let files = listing.files;
  const totalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);

  let downloadedBytes = 0;
  let lastTick = Date.now();
  let lastBytes = 0;
  let lastRefresh = Date.now();
  const saved = [];

  report({ stage: 'downloading', percent: 0, downloaded: 0, total: totalBytes, message: 'Downloading...' });

  const tick = (bytes) => {
    downloadedBytes += bytes;
    const now = Date.now();
    const elapsed = (now - lastTick) / 1000;
    if (elapsed > 0.15) {
      report({
        stage: 'downloading',
        percent: totalBytes ? Math.min((downloadedBytes / totalBytes) * 100, 99.9) : 0,
        speed: (downloadedBytes - lastBytes) / elapsed,
        downloaded: downloadedBytes,
        total: totalBytes
      });
      lastTick = now;
      lastBytes = downloadedBytes;
    }
  };

  for (let i = 0; i < files.length; i++) {
    const target = path.join(destination, files[i].name);

    // A previous attempt may have downloaded this already (e.g. extraction
    // failed because the game was running). Reuse it when the size matches
    // exactly, so retrying costs nothing.
    if (files[i].size) {
      const existing = await fsp.stat(target).catch(() => null);
      if (existing?.isFile() && existing.size === files[i].size) {
        downloadedBytes += existing.size;
        saved.push(target);
        report({
          stage: 'downloading',
          percent: totalBytes ? Math.min((downloadedBytes / totalBytes) * 100, 99.9) : 0,
          downloaded: downloadedBytes,
          total: totalBytes,
          message: 'Reusing already downloaded files...'
        });
        continue;
      }
    }

    await forceDelete(target);

    const bytesBefore = downloadedBytes;
    let result = null;
    let lastError = '';

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      downloadedBytes = bytesBefore; // a retry re-downloads the whole file
      result = await downloadFile(files[i].download_url, target, {
        expectedSize: files[i].size || 0,
        onChunk: tick
      });
      if (result.ok) break;

      lastError = result.error;
      await forceDelete(target).catch(() => {});

      // A 404 means the worker's URL token expired - ask for a fresh batch.
      if (lastError.includes('404') && Date.now() - lastRefresh > 3000) {
        const refreshed = await nexus.fetchFixFiles(appId);
        if (refreshed.ok) {
          const byName = new Map(refreshed.files.map((f) => [f.name, f.download_url]));
          files = files.map((f) => ({ ...f, download_url: byName.get(f.name) || f.download_url }));
          lastRefresh = Date.now();
        }
      }

      if (attempt < MAX_RETRIES) await new Promise((r) => setTimeout(r, 1500));
    }

    if (!result?.ok) throw new Error(`Failed to download ${files[i].name}: ${lastError}`);
    downloadedBytes = bytesBefore + result.size;
    saved.push(target);
  }

  report({ stage: 'downloading', percent: 100, speed: 0, downloaded: totalBytes, total: totalBytes });

  const archivePath = saved.find((f) => ARCHIVE_EXT.includes(path.extname(f).toLowerCase()));
  if (archivePath) {
    report({ stage: 'extracting', percent: 100, message: 'Extracting...' });
    await unpackAndClean(archivePath, destination);
  }

  report({ stage: 'done', percent: 100, message: 'Game ready to play' });
  return { ok: true };
}

// Hosts that serve the archive straight from the share URL (no API dance).
const DIRECT_DOWNLOAD_HOSTS = new Set(['files.catbox.moe', 'catbox.moe']);

/**
 * Resolves a catalog URI to { link, name, headers }, picking the right strategy
 * for the host: GoFile needs a token handshake, while catbox and similar hosts
 * are already direct links.
 */
async function resolveOnlineFixUri(uri, gameName) {
  if (gofile.parseGoFileId(uri)) {
    return gofile.resolve(uri);
  }

  const { hostname, pathname } = new URL(uri);
  if (DIRECT_DOWNLOAD_HOSTS.has(hostname.replace(/^www\./, ''))) {
    const name = decodeURIComponent(path.basename(pathname)) || `${gameName}.zip`;
    return {
      link: uri,
      name,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    };
  }

  throw new Error(`Unsupported host: ${hostname}`);
}

/**
 * ONLINE FIX — the catalog ships file-host share links. Each candidate URI is
 * tried in order so a dead mirror falls through to the next one.
 */
async function installOnlineFix({ uris, gameName, destination }, report = () => {}) {
  validateDestination(destination, gameName);

  const candidates = (Array.isArray(uris) ? uris : [uris]).filter(Boolean);
  if (candidates.length === 0) throw new Error('This fix has no download links.');

  const errors = [];

  for (let i = 0; i < candidates.length; i++) {
    const uri = candidates[i];
    let archivePath = null;

    try {
      report({ stage: 'listing', message: `Resolving link ${i + 1}/${candidates.length}...` });

      const resolved = await resolveOnlineFixUri(uri, gameName);

      archivePath = path.join(destination, resolved.name || `${gameName}.zip`);
      await forceDelete(archivePath);

      let downloaded = 0;
      let lastTick = Date.now();
      let lastBytes = 0;

      report({ stage: 'downloading', percent: 0, message: 'Downloading...' });

      const result = await downloadFile(resolved.link, archivePath, {
        headers: resolved.headers,
        onChunk: (bytes) => {
          downloaded += bytes;
          const now = Date.now();
          const elapsed = (now - lastTick) / 1000;
          if (elapsed > 0.15) {
            report({
              stage: 'downloading',
              speed: (downloaded - lastBytes) / elapsed,
              downloaded,
              // The host does not always advertise a length, so progress is
              // reported as bytes received rather than a percentage.
              total: 0
            });
            lastTick = now;
            lastBytes = downloaded;
          }
        }
      });

      if (!result.ok) throw new Error(result.error);

      report({ stage: 'extracting', percent: 100, message: 'Extracting...' });
      await unpackAndClean(archivePath, destination, ONLINE_FIX_PASSWORD);

      report({ stage: 'done', percent: 100, message: 'Fix applied' });
      return { ok: true };
    } catch (err) {
      errors.push(`${uri}: ${err.message}`);
      if (archivePath) await fsp.rm(archivePath, { force: true }).catch(() => {});
    }
  }

  throw new Error(`All download links failed.\n${errors.join('\n')}`);
}

async function install(options, report) {
  return options.kind === 'onlinefix'
    ? installOnlineFix(options, report)
    : installBypass(options, report);
}

module.exports = { install };
