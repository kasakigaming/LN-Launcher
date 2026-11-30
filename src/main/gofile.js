/**
 * GoFile link resolver — turns a share URL (https://gofile.io/d/xxxx) into a
 * direct file URL plus the cookie needed to fetch it.
 *
 * GoFile's API requires an `X-Website-Token` derived from a secret that only
 * exists inside their obfuscated front-end bundle (wt.obf.js). That bundle is
 * executed in a throwaway VM context with its hash function stubbed, which
 * reveals the raw string being hashed and therefore the secret.
 *
 * GoFile moves the bundle around and renames it, so the old hard-coded
 * `/dist/js/wt.obf.js` URL now 404s — which left the token empty and broke
 * every download. This resolver mirrors Project Lightning V5: it discovers the
 * current script URL from the gofile.io homepage (falling back to the known
 * paths), parses the secret with sentinel probe values so it survives format
 * tweaks, and caches a guest account token on disk.
 */

const crypto = require('crypto');
const vm = require('vm');
const fs = require('fs');
const path = require('path');

let app = null;
try {
  ({ app } = require('electron'));
} catch {
  // Allows this module to be exercised outside Electron (tests/tooling).
}

const USER_AGENT =
  process.env.GOFILE_USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const LANGUAGE = 'en-US';
const API_BASE = 'https://api.gofile.io';
const WEBSITE_URL = 'https://gofile.io/';
// Checked in order after the URL discovered from the homepage.
const WT_SCRIPT_URLS = [
  'https://gofile.io/js/wt.obf.js',
  'https://gofile.io/dist/js/wt.obf.js'
];
const PAGE_SIZE = 1000;
const TIMEOUT_MS = 15000;

// A configured token (premium account) short-circuits the guest flow.
const CONFIGURED_TOKEN = process.env.GOFILE_TOKEN?.trim() || process.env.GF_TOKEN?.trim() || null;

let cachedSecret = null;
let secretPromise = null;
let accountToken = CONFIGURED_TOKEN;
let authorizePromise = null;

function cachePath() {
  try {
    if (app) return path.join(app.getPath('userData'), 'gofile-guest-token.json');
  } catch {
    // fall through to tmp
  }
  return path.join(require('os').tmpdir(), 'gofile-guest-token.json');
}

async function fetchWithTimeout(url, init = {}, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * Website-token secret extraction
 * ------------------------------------------------------------------ */

/**
 * Runs the obfuscated bundle in a sandbox, stubs its hash with a spy, and reads
 * back the raw string it was about to hash. Sentinel probe values make the
 * layout unambiguous: `<ua>::<lang>::<token>::<timeSlot>::<secret>`.
 */
function extractWebsiteTokenSecret(script) {
  let rawHashInput;
  const probeUserAgent = 'HydraGofileUserAgent';
  const probeLanguage = 'HydraGofileLanguage';
  const probeToken = 'HydraGofileToken';
  const navigator = { userAgent: probeUserAgent, language: probeLanguage };

  const context = vm.createContext({
    appdata: {},
    crypto: crypto.webcrypto,
    console: { error() {}, log() {}, warn() {} },
    Date,
    Math,
    navigator,
    URLSearchParams,
    window: {
      crypto: crypto.webcrypto,
      location: { hostname: 'gofile.io', search: '' },
      navigator
    }
  });

  vm.runInContext(script, context, { timeout: 1000 });

  if (typeof context.generateWT !== 'function') {
    throw new Error('GoFile WT generator was not found (their script changed).');
  }

  context._sha256 = (input) => {
    rawHashInput = String(input);
    return '0'.repeat(64);
  };

  vm.runInContext(`generateWT(${JSON.stringify(probeToken)})`, context, { timeout: 1000 });

  if (!rawHashInput) throw new Error('GoFile WT generator did not hash any input.');

  const prefix = `${probeUserAgent}::${probeLanguage}::${probeToken}::`;
  if (!rawHashInput.startsWith(prefix)) {
    throw new Error('GoFile WT generator format is unsupported.');
  }

  // After the prefix: `<timeSlot>::<secret...>`. Drop the time slot; the secret
  // may itself contain "::", so re-join the remainder.
  const [, ...secretParts] = rawHashInput.slice(prefix.length).split('::');
  const secret = secretParts.join('::').trim();
  if (!secret) throw new Error('GoFile WT secret was empty.');
  return secret;
}

/** Reads the current wt.obf.js path straight from the homepage markup. */
async function discoverWebsiteTokenScriptUrl() {
  try {
    const res = await fetchWithTimeout(WEBSITE_URL, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' }
    });
    if (!res.ok) return null;

    const html = await res.text();
    const match = html.match(/<script[^>]+src=["']([^"']*wt[^"'/]*\.js)["']/i);
    if (!match) return null;

    const scriptUrl = new URL(match[1], WEBSITE_URL);
    const host = new URL(WEBSITE_URL).hostname;
    const sameOrigin = scriptUrl.hostname === host || scriptUrl.hostname.endsWith(`.${host}`);
    if (scriptUrl.protocol !== 'https:' || !sameOrigin) return null;

    return scriptUrl.href;
  } catch {
    return null;
  }
}

async function fetchWebsiteTokenScript(url) {
  const res = await fetchWithTimeout(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/javascript, text/javascript, */*;q=0.8',
      Referer: WEBSITE_URL
    }
  });
  if (!res.ok) throw new Error(`Failed to load GoFile WT script: ${res.status}`);

  const script = await res.text();
  if (script.trimStart().startsWith('<')) {
    throw new Error(`GoFile WT script URL returned markup: ${url}`);
  }
  return script;
}

async function getWebsiteTokenSecret() {
  if (cachedSecret) return cachedSecret;
  if (secretPromise) return secretPromise;

  secretPromise = (async () => {
    const discovered = await discoverWebsiteTokenScriptUrl();
    const urls = [...new Set([discovered, ...WT_SCRIPT_URLS].filter(Boolean))];

    let lastError = null;
    for (const url of urls) {
      try {
        return extractWebsiteTokenSecret(await fetchWebsiteTokenScript(url));
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('Could not derive the GoFile website token.');
  })()
    .then((secret) => {
      cachedSecret = secret;
      return secret;
    })
    .finally(() => {
      secretPromise = null;
    });

  return secretPromise;
}

async function generateWebsiteToken(token) {
  const secret = await getWebsiteTokenSecret();
  const timeSlot = Math.floor(Date.now() / 1000 / 14400);
  const raw = `${USER_AGENT}::${LANGUAGE}::${token || ''}::${timeSlot}::${secret}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/* ------------------------------------------------------------------ *
 * Guest account token (cached on disk)
 * ------------------------------------------------------------------ */

function loadCachedToken() {
  try {
    const file = cachePath();
    if (!fs.existsSync(file)) return null;
    const token = JSON.parse(fs.readFileSync(file, 'utf-8'))?.token?.trim();
    return token || null;
  } catch {
    return null;
  }
}

function persistToken(token) {
  try {
    fs.writeFileSync(cachePath(), `${JSON.stringify({ version: 1, token, createdAt: Date.now() }, null, 2)}\n`, 'utf-8');
  } catch {
    // Non-fatal: the token just won't survive a restart.
  }
}

async function baseHeaders(token) {
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    'Accept-Encoding': 'gzip',
    Origin: 'https://gofile.io',
    Referer: 'https://gofile.io/',
    'X-Website-Token': await generateWebsiteToken(token || ''),
    'X-BL': LANGUAGE
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function createGuestToken() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetchWithTimeout(`${API_BASE}/accounts`, {
      method: 'POST',
      headers: await baseHeaders()
    });
    const data = await res.json().catch(() => ({}));

    if (data?.status === 'ok' && data?.data?.token) {
      persistToken(data.data.token);
      return data.data.token;
    }

    const retryable = data?.status === 'error-rateLimit' || [429, 500, 502, 503, 504].includes(res.status);
    if (attempt < 2 && retryable) {
      await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
      continue;
    }
    throw new Error(`GoFile authorization failed: ${data?.message || data?.status || res.status}`);
  }
  throw new Error('GoFile authorization failed after all retries.');
}

async function authorize(forceRefresh = false) {
  if (CONFIGURED_TOKEN) return CONFIGURED_TOKEN;
  if (!forceRefresh && accountToken) return accountToken;
  if (!forceRefresh && authorizePromise) return authorizePromise;

  authorizePromise = (async () => {
    if (!forceRefresh) {
      const cached = loadCachedToken();
      if (cached) {
        accountToken = cached;
        return cached;
      }
    }
    const token = await createGuestToken();
    accountToken = token;
    return token;
  })().finally(() => {
    authorizePromise = null;
  });

  return authorizePromise;
}

/* ------------------------------------------------------------------ *
 * Content resolution
 * ------------------------------------------------------------------ */

function parseGoFileId(url) {
  const text = String(url || '');
  const match = text.match(/gofile\.io\/d\/([a-zA-Z0-9]+)/i);
  if (match) return match[1];
  const alt = text.match(/gofile\.io\/\?c=([a-zA-Z0-9]+)/i);
  return alt ? alt[1] : null;
}

function hashPassword(password) {
  const trimmed = String(password || '').trim();
  if (!trimmed) return '';
  if (/^[a-f0-9]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  return crypto.createHash('sha256').update(trimmed).digest('hex');
}

function isAuthError(status) {
  return status === 'error-wrongToken' || status === 'error-notAuthenticated' || status === 'error-notPremium';
}

async function fetchContentPage(contentId, token, page, password) {
  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(PAGE_SIZE),
    sortField: 'createTime',
    sortDirection: '-1'
  });
  const hashed = hashPassword(password);
  if (hashed) params.set('password', hashed);

  const res = await fetchWithTimeout(`${API_BASE}/contents/${contentId}?${params}`, {
    headers: await baseHeaders(token)
  });
  return res.json().catch(() => ({}));
}

/** Depth-first search for the first downloadable file in a folder tree. */
async function findFirstFileLink(contentId, token, password, visited = new Set(), depth = 0) {
  if (depth > 6 || visited.has(contentId)) return null;
  visited.add(contentId);

  const first = await fetchContentPage(contentId, token, 1, password);
  if (first?.status !== 'ok' || !first?.data) {
    const error = new Error(`GoFile error: ${first?.status || 'unknown'}`);
    error.gofileStatus = first?.status;
    throw error;
  }

  const totalPages = Math.max(1, first.metadata?.totalPages || 1);
  const pages = [first.data];
  for (let page = 2; page <= totalPages; page++) {
    const next = await fetchContentPage(contentId, token, page, password);
    if (next?.status === 'ok' && next?.data) pages.push(next.data);
  }

  for (const content of pages) {
    if (content?.type === 'file' && content?.link) {
      return { link: content.link, name: content.name };
    }

    for (const child of Object.values(content?.children || {})) {
      if (child?.type === 'file' && child?.link) {
        return { link: child.link, name: child.name };
      }
      if (child?.type === 'folder' && child?.canAccess !== false) {
        const nested = await findFirstFileLink(child.id, token, password, visited, depth + 1);
        if (nested) return nested;
      }
    }
  }
  return null;
}

async function getDirectLink(contentId, password) {
  let token = await authorize();

  try {
    return await findFirstFileLink(contentId, token, password);
  } catch (err) {
    // A rejected guest token recovers with a fresh one.
    if (!CONFIGURED_TOKEN && isAuthError(err.gofileStatus)) {
      token = await authorize(true);
      return findFirstFileLink(contentId, token, password);
    }
    throw err;
  }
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
async function resolve(shareUrl, password) {
  const contentId = parseGoFileId(shareUrl);
  if (!contentId) throw new Error('Not a GoFile URL.');

  const result = await getDirectLink(contentId, password);
  if (!result?.link) throw new Error('No downloadable file found behind that GoFile link.');

  return { link: result.link, name: result.name, headers: downloadHeaders() };
}

module.exports = { resolve, parseGoFileId };
