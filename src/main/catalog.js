const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const RAW_BASE = 'https://raw.githubusercontent.com/LightnigFast/Project-Lightning/main';

// Online Fix moved off GitHub: the current catalog is served as a single JSON
// of file-host links, the same one Project Lightning V5 reads.
const ONLINE_FIX_URL = 'https://nexus-links-alpha.vercel.app/onlinefix-fixes.json';

// The bypass catalog lives in bypass.json upstream; data.json is the older copy
// kept as a fallback for when bypass.json is missing.
const SOURCES = {
  bypass: ['bypass.json', 'data.json'],
  onlinefix: ['onlinefix-fixes.json']
};

function cacheDir() {
  const dir = path.join(app.getPath('userData'), 'catalog');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'request' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.text();
}

/**
 * The upstream catalogs are hand-edited and regularly contain trailing commas,
 * which Newtonsoft.Json accepts but JSON.parse does not. Strip them (ignoring
 * anything inside string literals) so the app keeps working on those revisions.
 */
function stripTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let pendingComma = -1; // index in `out` of a comma waiting to be validated

  for (const char of text) {
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      pendingComma = -1;
      inString = true;
      out += char;
      continue;
    }

    if (char === ',') {
      pendingComma = out.length;
      out += char;
      continue;
    }

    if ((char === '}' || char === ']') && pendingComma !== -1) {
      // Drop the dangling comma that precedes this closing bracket.
      out = out.slice(0, pendingComma) + out.slice(pendingComma + 1);
      pendingComma = -1;
    } else if (!/\s/.test(char)) {
      pendingComma = -1;
    }

    out += char;
  }

  return out;
}

function parseCatalog(text) {
  const clean = text.replace(/^﻿/, '');
  try {
    return JSON.parse(clean);
  } catch {
    return JSON.parse(stripTrailingCommas(clean));
  }
}

/**
 * Mirrors the WPF behaviour: try to refresh the JSON from GitHub, fall back to
 * the cached copy when offline, and only fail when neither is available.
 */
async function load(kind) {
  const names = SOURCES[kind];
  if (!names) throw new Error(`Unknown catalog: ${kind}`);

  let lastError = null;

  for (const name of names) {
    const local = path.join(cacheDir(), name);
    const url = kind === 'onlinefix' ? ONLINE_FIX_URL : `${RAW_BASE}/${name}`;
    try {
      const remote = await fetchText(url);
      const parsed = parseCatalog(remote);
      fs.writeFileSync(local, remote, 'utf8');
      return { data: parsed, source: name, stale: false };
    } catch (err) {
      lastError = err;
      if (fs.existsSync(local)) {
        try {
          return { data: parseCatalog(fs.readFileSync(local, 'utf8')), source: name, stale: true };
        } catch (parseErr) {
          lastError = parseErr;
        }
      }
    }
  }

  throw new Error(`Could not load the ${kind} list: ${lastError ? lastError.message : 'unknown error'}`);
}

const COMPANIES = ['UBISOFT', 'EA', 'ROCKSTAR', 'DENUVO', 'PlayStation', 'OTHERS'];

// Flattens { COMPANY: { appid: game } } into a per-company list of games.
async function bypassGames(company) {
  const { data, stale } = await load('bypass');
  const section = data[company] || {};
  const games = Object.entries(section).map(([appId, game]) => ({
    appId,
    name: game.name,
    launchSteam: !!game.launch_steam,
    launchExe: !!game.launch_exe,
    comments: game.comentarios || '',
    requirements: game.programas_necesarios || [],
    errors: game.errores || [],
    fixName: game.nombre_fix || '',
    // Games flagged with `exclusion` need a Windows Defender exclusion first,
    // so the UI warns before installing.
    exclusion: game.exclusion === true || game.exclusion === 'yes' || game.exclusion === 'true',
    heroImage: (game.custom_images && game.custom_images.hero_image) || '',
    background: (game.custom_images && game.custom_images.background) || ''
  }));
  return { company, games, stale };
}

async function bypassCompanies() {
  const { data, stale } = await load('bypass');
  const counts = {};
  for (const company of COMPANIES) {
    counts[company] = Object.keys(data[company] || {}).length;
  }
  return { companies: COMPANIES, counts, stale };
}

// { name, downloads: [{ title, appId, uris[], "header-image", uploadDate }] }
async function onlineFixGames() {
  const { data, stale } = await load('onlinefix');
  const entries = Array.isArray(data?.downloads) ? data.downloads : [];

  const games = entries
    .filter((entry) => Array.isArray(entry.uris) && entry.uris.length > 0)
    .map((entry) => ({
      appId: String(entry.appId || ''),
      name: entry.title || '',
      uris: entry.uris,
      image: entry['header-image'] || '',
      uploadDate: entry.uploadDate || ''
    }))
    .sort((a, b) => String(b.uploadDate).localeCompare(String(a.uploadDate)));

  return { games, stale };
}

module.exports = { bypassCompanies, bypassGames, onlineFixGames, COMPANIES };
