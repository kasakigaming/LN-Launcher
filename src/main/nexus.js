/**
 * Client for the Nexus worker that Project Lightning V5 uses.
 *
 * The fix repositories (LightnigFast/gamesFixes, LightnigFast/onlineFixes) are
 * private, so the app never talks to the GitHub API directly. This worker
 * returns short-lived tokenised download URLs instead, which is why no user
 * token is needed anywhere in the app.
 *
 *   ?appid=<id>              -> { success, hero, cover, logo }   (SteamGridDB art)
 *   ?appid=<id>&type=fix     -> { success, branch, path, files[] }
 */

const NEXUS_API_URLS = [
  'https://nexus-images.pages.dev/api',
  'https://nexus-images-2.pages.dev/api',
  'https://nexus-worker-mirror.pages.dev/api',
  'https://nexus-worker-mirror.pages.dev'
];

const RETRY_STATUS_CODES = new Set([402, 403, 404, 405, 408, 425, 429, 500, 502, 503, 504]);
const QUOTA_TEXT_PATTERN = /(?:rate limit|quota|too many requests|requests?\s+(?:left|remaining)|limit exceeded|out of requests)/i;

function buildUrl(baseUrl, params) {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function isRetryable(response, bodyText) {
  if (!response) return false;
  if (RETRY_STATUS_CODES.has(response.status)) return true;
  return QUOTA_TEXT_PATTERN.test(String(bodyText || ''));
}

/**
 * Walks the mirror list until one answers usefully.
 * `shouldRetryPayload` lets the caller reject a 200 that carries an empty result.
 */
async function fetchNexusJson(params = {}, shouldRetryPayload = null) {
  let lastResponse = null;
  let lastPayload = null;
  let lastError = null;

  for (const baseUrl of NEXUS_API_URLS) {
    try {
      const response = await fetch(buildUrl(baseUrl, params));
      const text = await response.text().catch(() => '');

      let payload = null;
      if (text && text.trim()) {
        try {
          payload = JSON.parse(text);
        } catch (err) {
          lastResponse = response;
          lastError = err;
          continue;
        }
      }

      if (response.ok) {
        const retry = typeof shouldRetryPayload === 'function' ? shouldRetryPayload(payload) : false;
        if (!retry) return { response, payload };
        lastResponse = response;
        // Keep the first rejected payload: it carries the real reason (e.g.
        // "fix_not_found"), whereas later mirrors may answer with something
        // less specific and would otherwise overwrite it.
        if (lastPayload === null) lastPayload = payload;
        continue;
      }

      lastResponse = response;
      lastPayload = payload;
      if (!isRetryable(response, text)) return { response, payload };
    } catch (err) {
      lastError = err;
    }
  }

  if (lastResponse) return { response: lastResponse, payload: lastPayload };
  throw lastError || new Error('Could not reach the Nexus servers.');
}

const hasNoFiles = (data) => !data?.success || !Array.isArray(data.files) || data.files.length === 0;

/** File list for a bypass, with fresh download URLs. */
async function fetchFixFiles(appId) {
  const { response, payload } = await fetchNexusJson({ appid: appId, type: 'fix' }, hasNoFiles);

  if (!response.ok || !payload?.success || hasNoFiles(payload)) {
    const reason = String(payload?.reason || '').trim();
    if (reason === 'fix_not_found') {
      return { ok: false, reason, message: 'No bypass has been published for this game yet.' };
    }
    const message = String(payload?.error || payload?.message || '').trim() || `Nexus returned ${response.status}`;
    return { ok: false, reason: reason || 'unknown', message };
  }

  return { ok: true, files: payload.files };
}

/** SteamGridDB artwork (hero / cover / logo) for a game. */
async function fetchArtwork(appId) {
  try {
    const { payload } = await fetchNexusJson({ appid: appId }, (data) => !data?.success);
    if (!payload?.success) return null;
    return {
      hero: payload.hero || null,
      cover: payload.cover || null,
      logo: payload.logo || null
    };
  } catch {
    return null;
  }
}

module.exports = { fetchFixFiles, fetchArtwork };
