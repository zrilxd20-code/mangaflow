// ===================================================
// Shared Provider Utilities for Multi-Language Scrapers
// ===================================================

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Decode common HTML entities cleanly.
 * @param {string} str
 * @returns {string}
 */
function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&rsquo;|&#8217;|&#39;|&#039;/gi, "'")
    .replace(/&lsquo;|&#8216;/gi, "'")
    .replace(/&ldquo;|&rdquo;|&#8220;|&#8221;|&quot;|&#34;/gi, '"')
    .replace(/&amp;|&#038;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ndash;|&mdash;|&#8211;|&#8212;/gi, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolve potentially relative URL against baseUrl.
 * @param {string} rawUrl
 * @param {string} baseUrl
 * @returns {string}
 */
function resolveAbsoluteUrl(rawUrl, baseUrl) {
  const cleaned = decodeHtmlEntities(rawUrl || '').trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('data:')) return cleaned;
  try {
    return new URL(cleaned, baseUrl).toString();
  } catch {
    return '';
  }
}

/**
 * Fetch HTML/text with browser User-Agent, optional Referer, and timeout.
 * Rejects Cloudflare/anti-bot interstitials without attempting bypass.
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<{ html: string, finalUrl: string, status: number }>}
 */
async function fetchText(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    referer,
    timeoutMs = 7500
  } = options;

  const reqHeaders = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    ...headers
  };
  if (referer && !reqHeaders.Referer) {
    reqHeaders.Referer = referer;
  }

  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${res.statusText || 'Error'}) from ${new URL(url).hostname}`);
  }

  const html = await res.text();
  if (/<title>\s*Just a moment/i.test(html) || /cf-browser-verification|challenges\.cloudflare\.com\/turnstile/i.test(html)) {
    throw new Error(`Akses dilindungi verifikasi anti-bot oleh ${new URL(url).hostname}`);
  }

  return { html, finalUrl: res.url || url, status: res.status };
}

/**
 * Fetch JSON endpoint with timeout & status validation.
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<any>}
 */
async function fetchJson(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    referer,
    timeoutMs = 7500
  } = options;

  const reqHeaders = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    ...headers
  };
  if (referer && !reqHeaders.Referer) {
    reqHeaders.Referer = referer;
  }

  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} JSON API error from ${new URL(url).hostname}`);
  }

  return res.json();
}

/**
 * Encode provider URL/path into an Express-route-safe prefixed ID.
 * @param {string} prefix
 * @param {string} rawPathOrUrl
 * @param {string} baseUrl
 * @returns {string}
 */
function encodePathId(prefix, rawPathOrUrl, baseUrl) {
  let rel = String(rawPathOrUrl || '').trim();
  if (!rel) return '';

  if (/^https?:\/\//i.test(rel)) {
    try {
      const parsed = new URL(rel);
      rel = parsed.pathname;
    } catch {
      return '';
    }
  } else if (baseUrl && rel.startsWith(baseUrl)) {
    rel = rel.slice(baseUrl.length);
  }

  rel = rel.replace(/^\/+|\/+$/g, '');
  if (!rel || rel.includes('..')) return '';

  const safe = rel.replace(/\//g, '--');
  return safe.startsWith(prefix) ? safe : `${prefix}${safe}`;
}

/**
 * Decode prefixed provider ID back into a safe relative path.
 * @param {string} prefix
 * @param {string} encodedId
 * @returns {string}
 */
function decodePathId(prefix, encodedId) {
  let raw = String(encodedId || '').trim();
  if (raw.startsWith(prefix)) {
    raw = raw.slice(prefix.length);
  }
  raw = raw.replace(/^\/+|\/+$/g, '');
  if (!raw || raw.includes('..') || !/^[a-zA-Z0-9._~:-]+$/.test(raw)) {
    throw new Error('ID provider tidak valid.');
  }
  return raw.replace(/--/g, '/');
}

/**
 * Build MangaFlow proxy image URL with explicit dynamic Referer.
 * @param {string} imageUrl
 * @param {string} refererUrl
 * @returns {string}
 */
function buildProxyUrl(imageUrl, refererUrl) {
  const clean = decodeHtmlEntities(imageUrl || '').trim();
  if (!clean || !/^https?:\/\//i.test(clean)) return clean || '';
  const refParam = refererUrl ? `&referer=${encodeURIComponent(refererUrl)}` : '';
  return `/api/proxy/image?url=${encodeURIComponent(clean)}${refParam}`;
}

/**
 * Extract normalized chapter number string from chapter text or URL slug.
 * Distinguishes trailing WordPress post IDs (e.g. `chapter-28.846241`) from decimals (`28.5`).
 * @param {string} textOrSlug
 * @returns {string}
 */
function extractChapterNumber(textOrSlug) {
  const input = String(textOrSlug || '').trim();
  if (!input) return '0';

  const slugMatch = input.match(/(?:chapter|ch|ep|episode)[-_/\s.#]*(\d+)(?:\.(\d{1,2}))?(?:\.\d{3,})?/i);
  if (slugMatch) {
    const whole = parseInt(slugMatch[1], 10);
    if (slugMatch[2]) {
      return `${whole}.${parseInt(slugMatch[2], 10)}`;
    }
    return String(whole);
  }

  const numMatch = input.match(/(\d+(?:\.\d{1,2})?)/);
  if (numMatch) {
    const val = parseFloat(numMatch[1]);
    if (!Number.isNaN(val) && Number.isFinite(val)) {
      return String(val);
    }
  }
  return '0';
}

/**
 * Filter non-manga decorative/tracker/loading images inside readers.
 * @param {string} url
 * @returns {boolean}
 */
function isJunkReaderImage(url) {
  const s = String(url || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return true;
  return /(?:loading|histats|logo|icon|avatar|banner|iklan|ads|spinner|placeholder|cropped-|Rawkuma-Logo|image_202\d-\d{2}-\d{2}|data:image\/svg|gravatar)/i.test(s);
}

/**
 * Infer comic format ('manga' | 'manhwa' | 'manhua') from genres, badges, or title.
 * @param {string[]} texts
 * @returns {'manga'|'manhwa'|'manhua'}
 */
function inferComicType(texts = []) {
  const combined = texts.filter(Boolean).join(' ').toLowerCase();
  if (combined.includes('manhwa') || combined.includes('webtoon') || combined.includes('korea')) return 'manhwa';
  if (combined.includes('manhua') || combined.includes('china') || combined.includes('chinese')) return 'manhua';
  return 'manga';
}

/**
 * Normalize query language code (`ja` <-> `jp`).
 * @param {string} lang
 * @returns {string}
 */
function normalizeLangCode(lang) {
  const l = String(lang || '').trim().toLowerCase();
  if (l === 'ja') return 'jp';
  return l;
}

module.exports = {
  USER_AGENT,
  decodeHtmlEntities,
  resolveAbsoluteUrl,
  fetchText,
  fetchJson,
  encodePathId,
  decodePathId,
  buildProxyUrl,
  extractChapterNumber,
  isJunkReaderImage,
  inferComicType,
  normalizeLangCode
};
