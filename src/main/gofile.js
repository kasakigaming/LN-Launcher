/**
 * GoFile link resolver — turns a share URL (https://gofile.io/d/xxxx) into a
 * direct file URL plus the cookie needed to fetch it.
 *
 * GoFile's API requires an `X-Website-Token` derived from a secret that only
 * exists inside their obfuscated front-end bundle. The bundle is executed in a
 * throwaway VM context with its hash function stubbed, which reveals the raw
 * string being hashed and therefore the secret. Same technique the V5 app uses.
 */

const crypto = require('crypto');
const vm = require('vm');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const LANGUAGE = 'en-US';
const API_BASE = 'https://api.gofile.io';
const WT_SCRIPT_URL = 'https://gofile.io/dist/js/wt.obf.js';

let cachedSecret = null;
let accountToken = null;

async function getWebsiteTokenSecret() {
  if (cachedSecret) return cachedSecret;

  const response = await fetch(WT_SCRIPT_URL, { headers: { 'User-Agent': USER_AGENT } });
  const script = await response.text();

  let rawHashInput = '';
  const context = vm.createContext({
    crypto: crypto.webcrypto,
    console: { log: () => {} },
    Date,
    Math,
    setTimeout,
    clearTimeout,
    navigator: { userAgent: USER_AGENT, language: LANGUAGE },
    window: {
      crypto: crypto.webcrypto,
      location: { hostname: 'gofile.io' },
      navigator: { userAgent: USER_AGENT, language: LANGUAGE },
      document: { cookie: '' }
    }
  });

  vm.runInContext(script, context, { timeout: 5000 });

  // Stub the hash so calling the generator hands us its input instead.
  const spy = (input) => { rawHashInput = String(input); return '0'.repeat(64); };
  context._sha256 = spy;
  context.sha256 = spy;

  try {
    vm.runInContext('generateWT("probe")', context, { timeout: 5000 });
  } catch {
    // The generator may throw once the hash is stubbed; the input is captured either way.
  }

  if (rawHashInput.includes('::')) {
    const parts = rawHashInput.split('::');
    cachedSecret = parts[parts.length - 1].trim();
    return cachedSecret;
  }

  throw new Error('Could not derive the GoFile website token (their script changed).');
}

async function generateWebsiteToken(token) {
  const secret = await getWebsiteTokenSecret();
  const timeSlot = Math.floor(Date.now() / 1000 / 14400);
  const raw = `${USER_AGENT}::${LANGUAGE}::${token || ''}::${timeSlot}::${secret}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

async function baseHeaders(token) {
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    Origin: 'https://gofile.io',
    Referer: 'https://gofile.io/',
    'X-Website-Token': await generateWebsiteToken(token || ''),
    'X-BL': LANGUAGE
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function parseGoFileId(url) {
  const text = String(url || '');
  const match = text.match(/gofile\.io\/d\/([a-zA-Z0-9]+)/i);
  if (match) return match[1];
  const alt = text.match(/gofile\.io\/\?c=([a-zA-Z0-9]+)/i);
  return alt ? alt[1] : null;
}

async function authorize() {
  if (accountToken) return accountToken;

  const res = await fetch(`${API_BASE}/accounts`, { method: 'POST', headers: await baseHeaders() });
  const data = await res.json().catch(() => ({}));

  if (data?.status === 'ok' && data?.data?.token) {
    accountToken = data.data.token;
    return accountToken;
  }
  throw new Error(`GoFile authorization failed: ${data?.message || data?.status || 'unknown'}`);
}

async function fetchContents(contentId, token) {
  const params = new URLSearchParams({ cache: 'true', sortField: 'createTime', sortDirection: '1' });
  const res = await fetch(`${API_BASE}/contents/${contentId}?${params}`, { headers: await baseHeaders(token) });
  return res.json().catch(() => ({}));
}

/** Short share ids sometimes differ from the internal content id. */
async function resolveContentIdFromPage(shortId) {
  try {
    const res = await fetch(`https://gofile.io/d/${shortId}`, { headers: await baseHeaders() });
    const html = await res.text();
    for (const pattern of [/contentId\\?"?:\\?"([a-zA-Z0-9-]+)/i, /data-content-id="([a-zA-Z0-9-]+)"/i]) {
      const match = html.match(pattern);
      if (match?.[1]) return match[1];
    }
  } catch {
    // fall through
  }
  return null;
}

/** Depth-first search for the first downloadable file in a folder tree. */
async function getDirectLink(contentId, depth = 0) {
  if (depth > 4) return null;

  let token = await authorize();
  let data = await fetchContents(contentId, token);

  if (data?.status !== 'ok') {
    accountToken = null;
    token = await authorize();
    data = await fetchContents(contentId, token);
  }

  if (data?.status === 'error-notFound') {
    const resolved = await resolveContentIdFromPage(contentId);
    if (resolved && resolved !== contentId) {
      const fallback = await fetchContents(resolved, token);
      if (fallback?.status === 'ok') data = fallback;
    }
  }

  if (data?.status !== 'ok') throw new Error(`GoFile error: ${data?.status || 'unknown'}`);
  if (data?.data?.type === 'file') return { link: data.data.link, name: data.data.name };

  for (const child of Object.values(data?.data?.children || {})) {
    if (child?.type === 'file' && child?.link) return { link: child.link, name: child.name };
    if (child?.type === 'folder') {
      const nested = await getDirectLink(child.id, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/** Headers required to actually fetch a resolved direct link. */
function downloadHeaders() {
  return {
    'User-Agent': USER_AGENT,
    Referer: 'https://gofile.io/',
    ...(accountToken ? { Cookie: `accountToken=${accountToken}` } : {})
  };
}

/** Resolves any supported share URL to { link, name, headers }. */
async function resolve(shareUrl) {
  const contentId = parseGoFileId(shareUrl);
  if (!contentId) throw new Error('Not a GoFile URL.');

  const result = await getDirectLink(contentId);
  if (!result?.link) throw new Error('No downloadable file found behind that GoFile link.');

  return { link: result.link, name: result.name, headers: downloadHeaders() };
}

module.exports = { resolve, parseGoFileId };
