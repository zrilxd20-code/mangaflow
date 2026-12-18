const express = require('express');
const cors = require('cors');
const compression = require('compression');
const NodeCache = require('node-cache');
const path = require('path');
const fs = require('fs');
const dns = require('dns');
const { Readable } = require('stream');
const db = require('./database');
const mangapill = require('./providers/mangapill');
const komiku = require('./providers/komiku');
const mangakatana = require('./providers/mangakatana');
const providers = require('./providers');
const enrichment = require('./providers/enrichment');

// ----------------------------------------------------
// ANTI-ISP BLOCKING & DYNAMIC DNS-OVER-HTTPS (DoH) LAYER
// Resolves MangaDex domains directly via DoH / legitimate IPs on local ISPs,
// skipped on Vercel/AWS serverless where cloud DNS is unrestricted
// ----------------------------------------------------
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const dnsCache = new Map();
const dohInflight = new Map();
const DEFAULT_MANGADEX_IPS = ['45.129.229.1', '45.129.229.2'];
const DOH_PREFETCH_HOSTS = [
  'api.mangadex.org', 'uploads.mangadex.org',
  'mangapill.com', 'cdn.readdetectiveconan.com',
  'komiku.org', 'api.komiku.org', 'img.komiku.org', 'thumbnail.komiku.org', 'mangaku.top',
  'mangakatana.com',
  'api.shinigami.io', 's1.shinigami.mx', 'cdn.shinigami.gg',
  'v1.ikiru.wtf', 'cdn.ikiru.id',
  'v7.kiryuu.to', 'cdn.kiryuu.io',
  'komikcast.bz',
  'api.comick.io', 'meo.comick.pictures',
  'weebcentral.com', 'temp.compsci88.com',
  'asurascans.com',
  'rawkuma.net', 'cdn.rawkuma.com',
  'old.klz9.com', 'klz9.com',
  'graphql.anilist.co', 'kitsu.io', 'api.mangaupdates.com'
];

async function resolveDoH(hostname, type = 'A') {
  const cacheKey = `${hostname}:${type}`;
  const cached = dnsCache.get(cacheKey);
  if (cached && cached.ips && cached.ips.length > 0 && cached.expiresAt > Date.now()) {
    return cached.ips;
  }
  if (dohInflight.has(cacheKey)) return dohInflight.get(cacheKey);

  const task = (async () => {
    const wantType = type === 'AAAA' ? 28 : (type === 'CNAME' ? 5 : 1);
    const endpoints = [
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
      `https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=${type}`
    ];
    for (const endpoint of endpoints) {
      try {
        const res = await fetch(endpoint, {
          headers: { Accept: 'application/dns-json' },
          signal: AbortSignal.timeout(3500)
        });
        if (!res.ok) continue;
        const json = await res.json();
        const ips = (json.Answer || [])
          .filter((a) => a.type === wantType && a.data)
          .map((a) => a.data);
        if (ips.length > 0) {
          dnsCache.set(cacheKey, { ips, expiresAt: Date.now() + 3600 * 1000 });
          return ips;
        }
      } catch (_) {}
    }
    return null;
  })().finally(() => dohInflight.delete(cacheKey));

  dohInflight.set(cacheKey, task);
  return task;
}

function isLoopbackOrPrivateAddress(addr) {
  const s = String(addr || '').toLowerCase();
  if (!s) return true;
  return (
    s === '::1' ||
    s === '::' ||
    s === '0.0.0.0' ||
    s === 'localhost' ||
    /^127\./.test(s) ||
    /^10\./.test(s) ||
    /^192\.168\./.test(s) ||
    /^169\.254\./.test(s) ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(s) ||
    /^::ffff:127\./.test(s)
  );
}

if (!isServerless) {
  // Prefetch and periodically refresh DoH cache for local ISP/DNS hijack bypass
  const prefetchHosts = Array.from(new Set(DOH_PREFETCH_HOSTS));
  const prefetchAll = () => {
    for (const h of prefetchHosts) {
      resolveDoH(h).catch(() => {});
      resolveDoH(h, 'AAAA').catch(() => {});
    }
  };
  const prefetchTimeout = setTimeout(prefetchAll, 10);
  if (prefetchTimeout.unref) prefetchTimeout.unref();

  const prefetchInterval = setInterval(prefetchAll, 3600 * 1000);
  if (prefetchInterval.unref) prefetchInterval.unref();

  const origLookup = dns.lookup;
  dns.lookup = function (hostname, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    } else if (typeof options === 'number') {
      options = { family: options };
    }
    const opts = options || {};

    // Never intercept local/private or DoH resolver hosts themselves (prevents recursion)
    const hostLower = String(hostname || '').toLowerCase();
    const skipDoH =
      !hostLower ||
      hostLower === 'localhost' ||
      hostLower.endsWith('.local') ||
      hostLower === 'cloudflare-dns.com' ||
      hostLower === 'dns.google' ||
      /^[\d.:[\]]+$/.test(hostLower);

    if (skipDoH) {
      return origLookup.call(dns, hostname, opts, callback);
    }

    origLookup.call(dns, hostname, { ...opts }, (err, address, family) => {
      const records = Array.isArray(address)
        ? address
        : (err || !address ? [] : [{ address, family }]);
      const usable = !err && records.length > 0 && records.every((r) => !isLoopbackOrPrivateAddress(r && r.address));
      if (usable) {
        if (opts.all) return callback(null, records);
        return callback(null, records[0].address, records[0].family);
      }

      const queryType = opts.family === 6 ? 'AAAA' : 'A';
      resolveDoH(hostname, queryType).then((ips) => {
        let finalIps = ips;
        if ((!finalIps || finalIps.length === 0) && (hostLower === 'mangadex.org' || hostLower.endsWith('.mangadex.org'))) {
          finalIps = DEFAULT_MANGADEX_IPS;
        }
        if (finalIps && finalIps.length > 0) {
          const recs = finalIps.map((ip) => ({ address: ip, family: String(ip).includes(':') ? 6 : 4 }));
          if (opts.all) return callback(null, recs);
          return callback(null, recs[0].address, recs[0].family);
        }
        if (err) return callback(err);
        if (opts.all) return callback(null, records);
        return callback(null, records[0] && records[0].address, records[0] && records[0].family);
      }).catch(() => {
        if (err) return callback(err);
        if (opts.all) return callback(null, records);
        return callback(null, records[0] && records[0].address, records[0] && records[0].family);
      });
    });
  };
}

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3000;

// In-Memory Cache: stdTTL = 15 minutes (900s), checkperiod = 2 minutes
const cache = new NodeCache({ stdTTL: 900, checkperiod: 120 });

// Single-flight Request Coalescer: avoids duplicate upstream calls for concurrent hits
const inflightRequests = new Map();
function coalesce(key, fn) {
  if (inflightRequests.has(key)) return inflightRequests.get(key);
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => inflightRequests.delete(key));
  inflightRequests.set(key, promise);
  return promise;
}

// ----------------------------------------------------
// HTTP SECURITY HEADERS & BODY LIMIT
// ----------------------------------------------------
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(), focus-without-user-activation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net data:; img-src 'self' data: blob: https:; connect-src 'self' https:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'"
  );
  if (req.secure || req.headers['x-forwarded-proto'] === 'https' || isServerless) {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
  next();
});

app.use(cors());
app.use(compression());
app.use(express.json({ limit: '500kb' }));
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ success: false, error: 'Ukuran payload melebihi batas maksimum (500KB).' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ success: false, error: 'Format JSON tidak valid.' });
  }
  next(err);
});

// ----------------------------------------------------
// SEO SITEMAP, ROBOTS.TXT & DYNAMIC OPENGRAPH PREVIEW
// ----------------------------------------------------
function escapeAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getPublicBaseUrl(req) {
  const hostHeader = req.get('host') || 'mangaflow-two.vercel.app';
  const forwardedProto = req.headers['x-forwarded-proto']?.split(',')[0]?.trim();
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(hostHeader);
  const proto = forwardedProto || (isLocal ? req.protocol || 'http' : 'https');
  return `${proto}://${hostHeader}`;
}

app.get('/robots.txt', (req, res) => {
  const host = getPublicBaseUrl(req);
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400');
  res.status(200).type('text/plain').send(
    `User-agent: *\nAllow: /\nDisallow: /api/auth/\nSitemap: ${host}/sitemap.xml\n`
  );
});

app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    success: true,
    status: 'ok',
    version: '2.8.3',
    uptimeSec: Math.round(process.uptime()),
    storageMode: db.getStorageMode(),
    isServerless,
    providers: Array.from(new Set([
      'mangadex',
      'mangakatana',
      'mangapill',
      'komiku',
      ...Object.keys(providers.PROVIDERS)
    ])),
    circuitBreakers: providers.getCircuitStatus()
  });
});

app.get('/sitemap.xml', async (req, res) => {
  const host = getPublicBaseUrl(req);
  const unwrapPool = (key) => {
    const val = cache.get(key);
    if (Array.isArray(val)) return val;
    if (val && Array.isArray(val.data)) return val.data;
    return [];
  };
  const pool = [
    ...unwrapPool('trending_manga'),
    ...unwrapPool('trending_manga_manhwa'),
    ...unwrapPool('trending_manga_manhua'),
    ...unwrapPool('latest_manga_1')
  ];

  const defaultPool = [
    { id: 'pill-2' },
    { id: '32d76d19-8a05-4db0-9fc2-e0b0648fe9d0' },
    { id: 'pill-1896' },
    { id: 'pill-1442' },
    { id: 'a1c7c817-4e59-43b7-9365-09675a149a6f' },
    { id: 'c52b2ce3-7f95-469c-96b0-479524fb7a1a' },
    { id: 'pill-2809' },
    { id: 'pill-4270' }
  ];

  const seen = new Set();
  const mangaList = [];
  for (const item of [...pool, ...defaultPool]) {
    if (item && item.id && !seen.has(item.id)) {
      seen.add(item.id);
      mangaList.push(item);
      if (mangaList.length >= 40) break;
    }
  }

  const nowIso = new Date().toISOString();

  const urls = [
    `<url><loc>${host}/</loc><changefreq>hourly</changefreq><priority>1.0</priority><lastmod>${nowIso}</lastmod></url>`,
    ...mangaList.map((m) =>
      `<url><loc>${host}/?manga=${encodeURIComponent(m.id)}</loc><changefreq>daily</changefreq><priority>0.8</priority></url>`
    )
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  ${urls.join('\n  ')}\n</urlset>`;
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400');
  res.status(200).send(xml);
});

// Dynamic OpenGraph Preview when sharing /?manga=<id> on WhatsApp, Discord, Telegram, X
app.get('/', async (req, res, next) => {
  const mangaId = req.query.manga;
  if (!mangaId || typeof mangaId !== 'string') {
    return next();
  }

  const trimmedId = mangaId.trim();
  if (!trimmedId) {
    return next();
  }

  try {
    const matchedProviderMeta = providers.resolveProviderFromId(trimmedId);
    let mangaData =
      cache.get(`manga_detail_${trimmedId}`) ||
      (matchedProviderMeta ? cache.get(`provider:detail:${matchedProviderMeta.key}:${trimmedId}`) : null) ||
      cache.get(`pill:manga:${trimmedId.replace(/^pill-/, '')}`) ||
      cache.get(`komiku:manga:${trimmedId.replace(/^komiku-/, '')}`) ||
      cache.get(`mk:manga:${trimmedId.replace(/^mk-/, '')}`);
    if (!mangaData) {
      if (matchedProviderMeta) {
        mangaData = await providers.getProviderDetail(matchedProviderMeta.key, trimmedId).catch(() => null);
        if (mangaData) {
          cache.set(`provider:detail:${matchedProviderMeta.key}:${trimmedId}`, mangaData, 1200);
          cache.set(`manga_detail_${trimmedId}`, mangaData, 1200);
        }
      } else if (trimmedId.startsWith('mk-')) {
        const cleanSlug = trimmedId.replace(/^mk-/, '');
        const mkRes = await mangakatana.getMangaKatanaDetail(cleanSlug);
        mangaData = mkRes?.data;
        if (mangaData) {
          cache.set(`mk:manga:${cleanSlug}`, mangaData, 900);
          cache.set(`manga_detail_${trimmedId}`, mangaData, 900);
        }
      } else if (trimmedId.startsWith('komiku-')) {
        const cleanSlug = trimmedId.replace(/^komiku-/, '');
        const kRes = await komiku.getKomikuDetail(cleanSlug);
        mangaData = kRes?.data;
        if (mangaData) {
          cache.set(`komiku:manga:${cleanSlug}`, mangaData, 900);
          cache.set(`manga_detail_${trimmedId}`, mangaData, 900);
        }
      } else if (trimmedId.startsWith('pill-')) {
        const cleanId = trimmedId.replace(/^pill-/, '');
        const pillRes = await mangapill.getMangaPillDetail(cleanId);
        mangaData = pillRes?.data;
        if (mangaData) {
          cache.set(`pill:manga:${cleanId}`, mangaData, 900);
          cache.set(`manga_detail_${trimmedId}`, mangaData, 900);
        }
      } else if (/^\d+$/.test(trimmedId)) {
        // Pure numeric IDs via MangaPill
        const pillRes = await mangapill.getMangaPillDetail(trimmedId);
        mangaData = pillRes?.data;
        if (mangaData) {
          cache.set(`pill:manga:${trimmedId}`, mangaData, 900);
          cache.set(`manga_detail_pill-${trimmedId}`, mangaData, 900);
          cache.set(`manga_detail_${trimmedId}`, mangaData, 900);
        }
      } else if (/^[0-9a-f-]{20,40}$/i.test(trimmedId)) {
        // UUIDs via MangaDex
        const url = `https://api.mangadex.org/manga/${trimmedId}?includes[]=cover_art`;
        const data = await resilientFetch(url);
        if (data?.data) {
          mangaData = formatManga(data.data);
          if (mangaData) {
            cache.set(`manga_detail_${trimmedId}`, mangaData, 1800);
          }
        }
      } else {
        return next();
      }
    }

    if (!mangaData || !mangaData.title) return next();

    const htmlPath = path.join(__dirname, 'public', 'index.html');
    let html = fs.readFileSync(htmlPath, 'utf8');
    const host = getPublicBaseUrl(req);
    const safeTitle = escapeAttr(`Baca ${mangaData.title} Bahasa Indonesia & HD - MangaFlow`);
    const cleanDesc = (mangaData.description || 'Baca manga, manhwa, dan manhua online gratis tanpa iklan di MangaFlow.')
      .replace(/\[\/?\w+\]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    const safeDesc = escapeAttr(cleanDesc);
    const coverImg = mangaData.coverUrl?.startsWith('/')
      ? `${host}${mangaData.coverUrl}`
      : (mangaData.coverUrl || `${host}/og-banner.jpg`);
    const safeCover = escapeAttr(coverImg);
    const shareUrl = escapeAttr(`${host}/?manga=${encodeURIComponent(trimmedId)}`);

    html = html
      .replace(/<title>.*?<\/title>/i, () => `<title>${safeTitle}</title>`)
      .replace(/<meta\s+name="description"\s+content=".*?"\s*\/?>/i, () => `<meta name="description" content="${safeDesc}" />`)
      .replace(/<link\s+rel="canonical"\s+href=".*?"\s*\/?>/i, () => `<link rel="canonical" href="${shareUrl}" />`)
      .replace(/<meta\s+property="og:type"\s+content=".*?"\s*\/?>/i, () => `<meta property="og:type" content="article" />`)
      .replace(/<meta\s+property="og:url"\s+content=".*?"\s*\/?>/i, () => `<meta property="og:url" content="${shareUrl}" />`)
      .replace(/<meta\s+property="og:title"\s+content=".*?"\s*\/?>/i, () => `<meta property="og:title" content="${safeTitle}" />`)
      .replace(/<meta\s+property="og:description"\s+content=".*?"\s*\/?>/i, () => `<meta property="og:description" content="${safeDesc}" />`)
      .replace(/<meta\s+property="og:image"\s+content=".*?"\s*\/?>/i, () => `<meta property="og:image" content="${safeCover}" />`)
      .replace(/<meta\s+property="og:image:(?:width|height|type)"[^>]*>\s*/gi, '')
      .replace(/<meta\s+name="twitter:card"\s+content=".*?"\s*\/?>/i, () => `<meta name="twitter:card" content="summary_large_image" />`)
      .replace(/<meta\s+name="twitter:title"\s+content=".*?"\s*\/?>/i, () => `<meta name="twitter:title" content="${safeTitle}" />`)
      .replace(/<meta\s+name="twitter:description"\s+content=".*?"\s*\/?>/i, () => `<meta name="twitter:description" content="${safeDesc}" />`)
      .replace(/<meta\s+name="twitter:image"\s+content=".*?"\s*\/?>/i, () => `<meta name="twitter:image" content="${safeCover}" />`);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.status(200).send(html);
  } catch (_) {
    return next();
  }
});

app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('sw.js') || filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (/\.(css|js|svg|json|png|jpg|webp|ico)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800');
      }
    }
  })
);

// ----------------------------------------------------
// IN-MEMORY AUTH RATE LIMITER (BRUTE FORCE DEFENSE)
// ----------------------------------------------------
class AuthRateLimiter {
  constructor({ maxAttempts = 5, windowMs = 15 * 60 * 1000, maxEntries = 5000, message = 'Terlalu banyak permintaan.' }) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.message = message;
    this.hits = new Map();
    // Periodically prune expired entries
    const cleanupTimer = setInterval(() => this.cleanup(), 5 * 60 * 1000);
    if (cleanupTimer.unref) cleanupTimer.unref();
  }

  cleanup() {
    const now = Date.now();
    for (const [ip, record] of this.hits.entries()) {
      if (now > record.resetAt) {
        this.hits.delete(ip);
      }
    }
  }

  middleware() {
    return (req, res, next) => {
      const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
      const now = Date.now();
      let record = this.hits.get(ip);

      if (!record || now > record.resetAt) {
        if (!record && this.hits.size >= this.maxEntries) {
          this.cleanup();
          if (this.hits.size >= this.maxEntries) {
            const oldestKey = this.hits.keys().next().value;
            if (oldestKey) this.hits.delete(oldestKey);
          }
        }
        record = { count: 1, resetAt: now + this.windowMs };
        this.hits.set(ip, record);
        return next();
      }

      record.count++;
      if (record.count > this.maxAttempts) {
        const retryAfterSeconds = Math.ceil((record.resetAt - now) / 1000);
        res.setHeader('Retry-After', retryAfterSeconds);
        return res.status(429).json({
          success: false,
          error: `${this.message} (Tunggu ${retryAfterSeconds} detik lagi).`
        });
      }

      next();
    };
  }
}

const loginLimiter = new AuthRateLimiter({
  maxAttempts: 5,
  windowMs: 10 * 60 * 1000,
  message: 'Terlalu banyak percobaan masuk dari perangkat Anda.'
});

const registerLimiter = new AuthRateLimiter({
  maxAttempts: 5,
  windowMs: 15 * 60 * 1000,
  message: 'Batas pembuatan akun terlampaui dari perangkat Anda.'
});

const socialWriteLimiter = new AuthRateLimiter({
  maxAttempts: 40,
  windowMs: 60 * 1000,
  message: 'Terlalu banyak aktivitas dalam waktu singkat.'
});

// MangaDex Constants
const MANGADEX_API = 'https://api.mangadex.org';
const USER_AGENT = 'MangaFlow/1.0.0 (https://github.com/mangaflow; contact@mangaflow.app)';

// Non-Blocking Token-Bucket Request Pacer (spaces starts at max 8 req/s without serial blocking)
class RequestQueue {
  constructor(maxPerSecond = 8) {
    this.interval = Math.floor(1000 / maxPerSecond);
    this.lastRun = 0;
    this.queue = [];
    this.processing = false;
  }

  enqueue(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this.process();
    });
  }

  async process() {
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;

    while (this.queue.length > 0) {
      const now = Date.now();
      const wait = Math.max(0, this.lastRun + this.interval - now);
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }
      this.lastRun = Date.now();
      const item = this.queue.shift();
      // Dispatch concurrently so one slow upstream response never blocks other requests
      Promise.resolve()
        .then(() => item.fn())
        .then(item.resolve, item.reject);
    }

    this.processing = false;
  }
}

const apiQueue = new RequestQueue(8);

// Resilient Fetch with Timeout & Fast Exponential Backoff
async function resilientFetch(url, options = {}, retries = 2, backoff = 400) {
  const reqHeaders = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json',
    ...(options.headers || {})
  };

  return apiQueue.enqueue(async () => {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, {
          ...options,
          headers: reqHeaders,
          signal: options.signal || AbortSignal.timeout(7000)
        });

        if (res.status === 429) {
          // Rate limited by MangaDex: back off
          const retryAfter = Math.min(3, parseInt(res.headers.get('retry-after') || '1', 10));
          console.warn(`[MangaDex RateLimit 429] Waiting ${retryAfter}s on attempt ${attempt}`);
          await new Promise((r) => setTimeout(r, retryAfter * 1000));
          continue;
        }

        if (!res.ok) {
          if (attempt === retries || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
            const errText = await res.text();
            const clientErr = new Error(`HTTP ${res.status}: ${errText.slice(0, 120)}`);
            clientErr.noRetry = true;
            throw clientErr;
          }
          await new Promise((r) => setTimeout(r, backoff * attempt));
          continue;
        }

        return await res.json();
      } catch (err) {
        if (attempt === retries || err.noRetry) throw err;
        console.warn(`[Fetch Retry ${attempt}/${retries}] ${url} failed: ${err.message}`);
        await new Promise((r) => setTimeout(r, backoff * attempt));
      }
    }
  });
}

// Helper to apply Manga (ja) / Manhwa (ko) / Manhua (zh, zh-hk) filter
function applyComicTypeFilter(params, type) {
  if (type === 'manga') {
    params.append('originalLanguage[]', 'ja');
  } else if (type === 'manhwa') {
    params.append('originalLanguage[]', 'ko');
  } else if (type === 'manhua') {
    params.append('originalLanguage[]', 'zh');
    params.append('originalLanguage[]', 'zh-hk');
  }
}

// Helper to format manga item (fixes romanized Manhwa/Manhua titles & preserves cross-platform links)
function formatManga(item) {
  const attrs = item.attributes || {};
  const titles = attrs.title || {};
  const altTitleObjs = Array.isArray(attrs.altTitles) ? attrs.altTitles : [];
  const altEn = altTitleObjs.find((t) => t && t.en)?.en;
  const altId = altTitleObjs.find((t) => t && t.id)?.id;

  const title =
    titles.en ||
    titles.id ||
    altEn ||
    altId ||
    titles['ja-ro'] ||
    titles['ko-ro'] ||
    titles['zh-ro'] ||
    Object.values(titles)[0] ||
    'Unknown Title';

  const variantSet = new Set();
  for (const val of [...Object.values(titles), ...altTitleObjs.flatMap((t) => Object.values(t || {}))]) {
    if (typeof val === 'string') {
      const cleaned = val.trim();
      if (cleaned && cleaned !== title) {
        variantSet.add(cleaned);
      }
    }
  }
  const altTitles = Array.from(variantSet).slice(0, 15);

  const descObj = attrs.description || {};
  const description = descObj.en || descObj.id || Object.values(descObj)[0] || 'No description available.';

  // Find cover art, author & artist relationships
  let coverFileName = null;
  const authors = [];
  const artists = [];
  const rels = item.relationships || [];
  for (const rel of rels) {
    if (rel.type === 'cover_art' && rel.attributes && rel.attributes.fileName && !coverFileName) {
      coverFileName = rel.attributes.fileName;
    } else if (rel.type === 'author' && rel.attributes?.name) {
      authors.push(rel.attributes.name);
    } else if (rel.type === 'artist' && rel.attributes?.name) {
      artists.push(rel.attributes.name);
    }
  }

  const rawCover = coverFileName
    ? `https://uploads.mangadex.org/covers/${item.id}/${coverFileName}`
    : `https://placehold.co/400x600/181a20/818cf8?text=${encodeURIComponent(title.slice(0, 20))}`;

  const rawCoverSmall = coverFileName
    ? `https://uploads.mangadex.org/covers/${item.id}/${coverFileName}.256.jpg`
    : rawCover;

  // Route through proxy so client browser never gets blocked by ISP
  const coverUrl = coverFileName ? `/api/proxy/image?url=${encodeURIComponent(rawCover)}` : rawCover;
  const coverUrlSmall = coverFileName ? `/api/proxy/image?url=${encodeURIComponent(rawCoverSmall)}` : coverUrl;

  const tags = (attrs.tags || [])
    .map((t) => t.attributes?.name?.en)
    .filter(Boolean);

  const origLang = attrs.originalLanguage || 'ja';
  const comicType = origLang === 'ko' ? 'manhwa' : (origLang === 'zh' || origLang === 'zh-hk' ? 'manhua' : 'manga');

  return {
    id: item.id,
    title,
    altTitles,
    description,
    status: attrs.status || 'unknown',
    year: attrs.year,
    contentRating: attrs.contentRating,
    originalLanguage: origLang,
    comicType,
    links: attrs.links || {},
    authors: [...new Set(authors)],
    artists: [...new Set(artists)],
    tags,
    coverUrl,
    coverUrlSmall,
    rawCover,
    rawCoverSmall,
    source: 'mangadex',
    createdAt: attrs.createdAt,
    updatedAt: attrs.updatedAt
  };
}

// ----------------------------------------------------
// SMART HYBRID ENGINE (AUTO-MERGE MANGADEX + MANGAPILL + KOMIKU)
// ----------------------------------------------------
const SPINOFF_GUARD_WORDS = [
  'party', 'anthology', 'gaiden', 'light novel', 'one shot',
  'oneshot', 'doujinshi', '4 koma', '4koma', 'spin off', 'spinoff',
  'colored', 'fan colored', 'pilot', 'movie', 'databook', 'ragnarok'
];

function normalizeTitleForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/&amp;/g, 'and')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findMatchedAlias(item, rawQuery) {
  const normQ = normalizeTitleForMatch(rawQuery);
  if (!normQ || normQ.length < 3 || !item || !Array.isArray(item.altTitles) || item.altTitles.length === 0) {
    return null;
  }
  const normPrimary = normalizeTitleForMatch(item.title);
  if (normPrimary && (normPrimary.includes(normQ) || normQ.includes(normPrimary))) {
    return null;
  }

  const qTokens = normQ.split(' ').filter((w) => w.length >= 2);
  if (qTokens.length === 0) return null;

  // Check if primary title already contains almost all query tokens
  const primaryMatchCount = qTokens.filter((tok) => normPrimary.includes(tok)).length;
  if (primaryMatchCount >= qTokens.length) return null;

  let bestAlias = null;
  let bestScore = primaryMatchCount / qTokens.length;

  for (const alias of item.altTitles) {
    const cleanAlias = String(alias || '').trim();
    if (!cleanAlias || !/[a-zA-Z]{2,}/.test(cleanAlias)) continue;
    const normAlias = normalizeTitleForMatch(cleanAlias);
    if (!normAlias) continue;

    if (normAlias === normQ || normAlias.includes(normQ)) {
      return cleanAlias;
    }

    const hitCount = qTokens.filter((tok) => normAlias.includes(tok)).length;
    const ratio = hitCount / qTokens.length;
    if (ratio > bestScore && ratio >= 0.6) {
      bestScore = ratio;
      bestAlias = cleanAlias;
    }
  }

  return bestAlias;
}

function chapterNumberKey(val) {
  const num = parseFloat(val);
  if (!Number.isNaN(num) && Number.isFinite(num)) {
    return String(num);
  }
  return String(val || '0').trim().toLowerCase();
}

function findBestMangaPillMatch(targetManga, pillCandidates = []) {
  if (!targetManga || !Array.isArray(pillCandidates) || pillCandidates.length === 0) {
    return null;
  }

  const rawTitles = [targetManga.title, ...(targetManga.altTitles || [])].filter(Boolean);
  const targetNorms = Array.from(new Set(rawTitles.map(normalizeTitleForMatch).filter(Boolean)));
  if (targetNorms.length === 0) return null;

  const targetCompacts = new Set(targetNorms.map((t) => t.replace(/\s+/g, '')).filter((s) => s.length >= 4));

  // Colon-split segments (e.g. "Demon Slayer: Kimetsu no Yaiba" -> "demon slayer", "kimetsu no yaiba")
  const colonSegmentNorms = new Set();
  for (const rt of rawTitles) {
    if (String(rt).includes(':')) {
      for (const seg of String(rt).split(':')) {
        const normSeg = normalizeTitleForMatch(seg);
        if (normSeg && normSeg.length >= 5) {
          colonSegmentNorms.add(normSeg);
        }
      }
    }
  }

  // 1. Strict exact normalized match OR spaceless compact exact match (fixes "One-Punch Man" <-> "Onepunch-Man")
  for (const cand of pillCandidates) {
    const candNorm = normalizeTitleForMatch(cand.title);
    const candCompact = candNorm.replace(/\s+/g, '');
    if (
      candNorm &&
      (targetNorms.some((tNorm) => candNorm === tNorm || candNorm === `${tNorm} novel`) ||
        (candCompact.length >= 4 && targetCompacts.has(candCompact)))
    ) {
      return cand;
    }
  }

  // 2. Careful subtitle/colon match while blocking spin-offs/light-novels/colored variants
  const combinedTargetText = targetNorms.join(' ');
  const safeCandidates = [];
  for (const cand of pillCandidates) {
    const candNorm = normalizeTitleForMatch(cand.title);
    if (!candNorm || candNorm.length < 5) continue;

    const hasUnwantedSpinoffWord = SPINOFF_GUARD_WORDS.some(
      (w) => candNorm.includes(w) && !combinedTargetText.includes(w)
    );
    if (hasUnwantedSpinoffWord) continue;
    safeCandidates.push({ cand, candNorm });

    // Exact match against colon-split segment (e.g. "Kimetsu no Yaiba" or "Boruto")
    if (colonSegmentNorms.has(candNorm)) {
      return cand;
    }

    for (const tNorm of targetNorms) {
      if (tNorm.length < 6) continue;
      if (
        tNorm.startsWith(candNorm + ' ') ||
        tNorm.endsWith(' ' + candNorm) ||
        candNorm.startsWith(tNorm + ' ')
      ) {
        const diffRatio = Math.min(tNorm.length, candNorm.length) / Math.max(tNorm.length, candNorm.length);
        if (diffRatio >= 0.52) {
          return cand;
        }
      }
    }
  }

  // 3. Token Dice-similarity fallback (>= 0.85 overlap on meaningful tokens)
  for (const { cand, candNorm } of safeCandidates) {
    const candTokens = candNorm.split(' ').filter((w) => w.length >= 3);
    if (candTokens.length < 2) continue;
    const candSet = new Set(candTokens);

    for (const tNorm of targetNorms) {
      const tTokens = tNorm.split(' ').filter((w) => w.length >= 3);
      if (tTokens.length < 2) continue;
      const tSet = new Set(tTokens);
      let overlap = 0;
      for (const tok of tSet) {
        if (candSet.has(tok)) overlap++;
      }
      const dice = (2 * overlap) / (tSet.size + candSet.size);
      if (dice >= 0.85) {
        return cand;
      }
    }
  }

  return null;
}

function hasChapterListGaps(chapterList = []) {
  if (!Array.isArray(chapterList) || chapterList.length === 0) return true;

  const nums = chapterList
    .map((c) => parseFloat(c.chapter))
    .filter((n) => !Number.isNaN(n) && Number.isFinite(n) && n >= 0);

  if (nums.length === 0) return false;

  const minCh = Math.min(...nums);
  const maxCh = Math.max(...nums);
  // Trigger auto-fill if Chapter 1 is missing OR even a single integer chapter is skipped
  if (minCh > 1) return true;

  const maxInt = Math.floor(maxCh);
  if (maxInt >= 2) {
    const intSet = new Set(nums.filter((n) => n >= 1).map((n) => Math.floor(n)));
    if (maxInt - intSet.size >= 1) {
      return true;
    }
  }

  return false;
}

function doesChapterFeedNeedAutoFill(dexChapters = [], requestedLangs = []) {
  if (!Array.isArray(dexChapters) || dexChapters.length === 0) return true;

  const readable = dexChapters.filter((c) => !c.isExternal);
  if (readable.length === 0) return true;

  const readableKeys = new Set(readable.map((c) => chapterNumberKey(c.chapter)));
  const hasUncoveredExternal = dexChapters.some(
    (c) => c.isExternal && !readableKeys.has(chapterNumberKey(c.chapter))
  );
  if (hasUncoveredExternal) return true;

  // Check requested EN subset completeness independently so full ID chapters don't hide missing EN chapters
  const normLangs = Array.isArray(requestedLangs)
    ? requestedLangs.map((l) => String(l || '').trim().toLowerCase())
    : [];
  if (normLangs.includes('en')) {
    const enReadable = readable.filter((c) => c.language === 'en');
    if (hasChapterListGaps(enReadable)) {
      return true;
    }
  }

  return hasChapterListGaps(readable);
}

function mergeHybridChapters(dexChapters = [], pillChapters = [], order = 'desc', komikuChapters = [], mkChapters = [], extraSets = {}) {
  const {
    shinigamiChapters = [],
    ikiruChapters = [],
    kiryuuChapters = [],
    wcChapters = [],
    rawkumaChapters = [],
    komikcastChapters = [],
    asuraChapters = [],
    comickChapters = [],
    klz9Chapters = []
  } = extraSets || {};

  const readableDex = dexChapters
    .filter((c) => !c.isExternal)
    .map((c) => ({ ...c, source: c.source || 'mangadex' }));

  const readableIdKeys = new Set(
    readableDex
      .filter((c) => c.language === 'id')
      .map((c) => chapterNumberKey(c.chapter))
  );
  const readableEnKeys = new Set(
    readableDex
      .filter((c) => c.language === 'en')
      .map((c) => chapterNumberKey(c.chapter))
  );
  const readableJpKeys = new Set(
    readableDex
      .filter((c) => c.language === 'ja' || c.language === 'jp')
      .map((c) => chapterNumberKey(c.chapter))
  );
  const allReadableKeys = new Set(readableDex.map((c) => chapterNumberKey(c.chapter)));

  const injectedKomiku = [];
  for (const kCh of komikuChapters) {
    const key = chapterNumberKey(kCh.chapter);
    if (!readableIdKeys.has(key)) {
      readableIdKeys.add(key);
      allReadableKeys.add(key);
      injectedKomiku.push({
        ...kCh,
        language: 'id',
        group: 'Auto-Fill • Sub Indo',
        isHybridFill: true,
        source: 'komiku'
      });
    }
  }

  const injectedShinigami = [];
  for (const shCh of shinigamiChapters) {
    const key = chapterNumberKey(shCh.number ?? shCh.chapter);
    if (!readableIdKeys.has(key)) {
      readableIdKeys.add(key);
      allReadableKeys.add(key);
      injectedShinigami.push({
        ...shCh,
        chapter: String(shCh.number ?? shCh.chapter ?? '0'),
        language: 'id',
        group: 'Auto-Fill • Shinigami Sub Indo',
        isHybridFill: true,
        source: 'shinigami'
      });
    }
  }

  const injectedIkiru = [];
  for (const ikCh of ikiruChapters) {
    const key = chapterNumberKey(ikCh.number ?? ikCh.chapter);
    if (!readableIdKeys.has(key)) {
      readableIdKeys.add(key);
      allReadableKeys.add(key);
      injectedIkiru.push({
        ...ikCh,
        chapter: String(ikCh.number ?? ikCh.chapter ?? '0'),
        language: 'id',
        group: 'Auto-Fill • Ikiru Sub Indo',
        isHybridFill: true,
        source: 'ikiru'
      });
    }
  }

  const injectedKiryuu = [];
  for (const krCh of kiryuuChapters) {
    const key = chapterNumberKey(krCh.number ?? krCh.chapter);
    if (!readableIdKeys.has(key)) {
      readableIdKeys.add(key);
      allReadableKeys.add(key);
      injectedKiryuu.push({
        ...krCh,
        chapter: String(krCh.number ?? krCh.chapter ?? '0'),
        language: 'id',
        group: 'Auto-Fill • Kiryuu Sub Indo',
        isHybridFill: true,
        source: 'kiryuu'
      });
    }
  }

  const injectedPill = [];
  for (const pCh of pillChapters) {
    const key = chapterNumberKey(pCh.chapter);
    if (!readableEnKeys.has(key)) {
      readableEnKeys.add(key);
      allReadableKeys.add(key);
      injectedPill.push({
        ...pCh,
        language: 'en',
        group: 'Auto-Fill • Arsip Komplit',
        isHybridFill: true,
        source: 'mangapill'
      });
    }
  }

  const injectedMk = [];
  for (const mCh of mkChapters) {
    const key = chapterNumberKey(mCh.chapter);
    if (!readableEnKeys.has(key)) {
      readableEnKeys.add(key);
      allReadableKeys.add(key);
      injectedMk.push({
        ...mCh,
        language: 'en',
        group: 'Auto-Fill • Arsip Manhwa',
        isHybridFill: true,
        source: 'mangakatana'
      });
    }
  }

  const injectedWc = [];
  for (const wCh of wcChapters) {
    const key = chapterNumberKey(wCh.number ?? wCh.chapter);
    if (!readableEnKeys.has(key)) {
      readableEnKeys.add(key);
      allReadableKeys.add(key);
      injectedWc.push({
        ...wCh,
        chapter: String(wCh.number ?? wCh.chapter ?? '0'),
        language: 'en',
        group: 'Auto-Fill • WeebCentral HD',
        isHybridFill: true,
        source: 'weebcentral'
      });
    }
  }

  const injectedRawkuma = [];
  for (const rCh of rawkumaChapters) {
    const key = chapterNumberKey(rCh.number ?? rCh.chapter);
    if (!readableJpKeys.has(key)) {
      readableJpKeys.add(key);
      allReadableKeys.add(key);
      injectedRawkuma.push({
        ...rCh,
        chapter: String(rCh.number ?? rCh.chapter ?? '0'),
        language: 'jp',
        group: 'Auto-Fill • Raw JP',
        isHybridFill: true,
        source: 'rawkuma'
      });
    }
  }

  const injectProviderChapters = (list, targetKeys, sourceKey, language, groupLabel, chapterField = 'chapter') => {
    const injected = [];
    for (const ch of (list || [])) {
      const rawNum = chapterField === 'number' ? (ch.number ?? ch.chapter) : (ch.chapter ?? ch.number);
      const key = chapterNumberKey(rawNum);
      if (!key || targetKeys.has(key)) continue;
      targetKeys.add(key);
      allReadableKeys.add(key);
      injected.push({
        ...ch,
        chapter: String(rawNum ?? '0'),
        language,
        group: groupLabel,
        isHybridFill: true,
        source: sourceKey
      });
    }
    return injected;
  };

  const injectedKomikcast = injectProviderChapters(komikcastChapters, readableIdKeys, 'komikcast', 'id', 'Auto-Fill • Komikcast Sub Indo', 'number');
  const injectedAsura = injectProviderChapters(asuraChapters, readableEnKeys, 'asura', 'en', 'Auto-Fill • Asura EN', 'number');
  const injectedKlz9 = injectProviderChapters(klz9Chapters, readableJpKeys, 'klz9', 'jp', 'Auto-Fill • Klz9 Raw JP', 'number');

  const comickIdChapters = [];
  const comickEnChapters = [];
  for (const cCh of (comickChapters || [])) {
    const chLang = String(cCh.language || 'en').toLowerCase();
    if (chLang === 'id') comickIdChapters.push(cCh);
    else comickEnChapters.push(cCh);
  }
  const injectedComickId = injectProviderChapters(comickIdChapters, readableIdKeys, 'comick', 'id', 'Auto-Fill • ComicK Sub Indo');
  const injectedComickEn = injectProviderChapters(comickEnChapters, readableEnKeys, 'comick', 'en', 'Auto-Fill • ComicK EN');

  const remainingExternal = dexChapters.filter(
    (c) => c.isExternal && !allReadableKeys.has(chapterNumberKey(c.chapter))
  );

  const combined = [
    ...readableDex,
    ...injectedKomiku,
    ...injectedShinigami,
    ...injectedIkiru,
    ...injectedKiryuu,
    ...injectedKomikcast,
    ...injectedPill,
    ...injectedMk,
    ...injectedWc,
    ...injectedAsura,
    ...injectedComickId,
    ...injectedComickEn,
    ...injectedRawkuma,
    ...injectedKlz9,
    ...remainingExternal
  ];
  const langRank = { id: 0, en: 1, jp: 2, ja: 2 };

  combined.sort((a, b) => {
    const numA = parseFloat(a.chapter);
    const numB = parseFloat(b.chapter);
    const validA = !Number.isNaN(numA);
    const validB = !Number.isNaN(numB);
    if (validA && validB && numA !== numB) {
      return order === 'asc' ? numA - numB : numB - numA;
    }
    const rankA = langRank[a.language] ?? 3;
    const rankB = langRank[b.language] ?? 3;
    return rankA - rankB;
  });

  return {
    chapters: combined,
    addedFromPill: injectedPill.length,
    addedFromKomiku: injectedKomiku.length,
    addedFromShinigami: injectedShinigami.length,
    addedFromIkiru: injectedIkiru.length,
    addedFromMk: injectedMk.length,
    addedFromKiryuu: injectedKiryuu.length,
    addedFromWc: injectedWc.length,
    addedFromRawkuma: injectedRawkuma.length,
    addedFromKomikcast: injectedKomikcast.length,
    addedFromAsura: injectedAsura.length,
    addedFromComick: injectedComickId.length + injectedComickEn.length,
    addedFromKlz9: injectedKlz9.length
  };
}

async function searchPillAndMatch(dexMeta, queryText) {
  const cleanQ = String(queryText || '').trim();
  if (!cleanQ) return null;
  const searchRes = await Promise.race([
    mangapill.searchMangaPill(cleanQ, 1),
    new Promise((_, reject) => setTimeout(() => reject(new Error('MangaPill match timeout')), 4500))
  ]);
  return findBestMangaPillMatch(dexMeta, searchRes?.data || []);
}

async function resolveMangaPillMatchForDex(dexId, hintTitle = '') {
  const mapKey = `hybrid_map_${dexId}`;
  const cachedPillId = cache.get(mapKey);
  if (cachedPillId === '__NONE__') return null;
  if (cachedPillId) return cachedPillId;

  let dexMeta = cache.get(`manga_detail_${dexId}`);
  if (!dexMeta && hintTitle) {
    dexMeta = { id: dexId, title: hintTitle, altTitles: [], links: {} };
  }
  if (!dexMeta) {
    try {
      const mRes = await resilientFetch(`${MANGADEX_API}/manga/${dexId}?includes[]=cover_art`);
      if (mRes?.data) {
        dexMeta = formatManga(mRes.data);
        cache.set(`manga_detail_${dexId}`, dexMeta, 1800);
      }
    } catch (_) {}
  }

  if (!dexMeta || !dexMeta.title) return null;

  const pickLatinQueries = (titles) => {
    const out = [];
    const seen = new Set();
    for (const t of titles) {
      const s = String(t || '').trim();
      const norm = normalizeTitleForMatch(s);
      if (s.length >= 3 && s.length <= 65 && /[a-zA-Z]{2,}/.test(s) && norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(s);
      }
    }
    return out;
  };

  try {
    const triedNorms = new Set();
    const initialQueries = pickLatinQueries([dexMeta.title, ...(dexMeta.altTitles || [])]).slice(0, 2);

    for (const q of initialQueries) {
      triedNorms.add(normalizeTitleForMatch(q));
      const matched = await searchPillAndMatch(dexMeta, q).catch(() => null);
      if (matched && matched.pillId) {
        cache.set(mapKey, matched.pillId, 86400);
        return matched.pillId;
      }
    }

    // If initial query (e.g. only hintTitle or missing altTitles) failed, fetch full metadata & AniList aliases
    if (!dexMeta.altTitles || dexMeta.altTitles.length === 0) {
      try {
        const mRes = await resilientFetch(`${MANGADEX_API}/manga/${dexId}?includes[]=cover_art`);
        if (mRes?.data) {
          dexMeta = formatManga(mRes.data);
          cache.set(`manga_detail_${dexId}`, dexMeta, 1800);
        }
      } catch (_) {}
    }

    let extraMeta = cache.get(`manga_enrich_${dexId}`);
    if (!extraMeta) {
      extraMeta = await enrichment.getEnrichedMetadata({
        title: dexMeta.title,
        altTitles: dexMeta.altTitles || [],
        links: dexMeta.links || {}
      }).catch(() => null);
    }

    if (extraMeta && Array.isArray(extraMeta.synonyms) && extraMeta.synonyms.length > 0) {
      dexMeta = {
        ...dexMeta,
        altTitles: Array.from(new Set([...(dexMeta.altTitles || []), ...extraMeta.synonyms]))
      };
    }

    const secondaryQueries = pickLatinQueries([dexMeta.title, ...(dexMeta.altTitles || [])])
      .filter((q) => !triedNorms.has(normalizeTitleForMatch(q)))
      .slice(0, 2);

    for (const q of secondaryQueries) {
      const matched = await searchPillAndMatch(dexMeta, q).catch(() => null);
      if (matched && matched.pillId) {
        cache.set(mapKey, matched.pillId, 86400);
        return matched.pillId;
      }
    }

    cache.set(mapKey, '__NONE__', 1800);
  } catch (_) {}

  return null;
}

function findBestKomikuMatch(targetManga, komikuCandidates = []) {
  return findBestMangaPillMatch(targetManga, komikuCandidates);
}

async function searchKomikuWithCircuit(queryText, page = 1) {
  if (providers.isCircuitOpen('komiku.org')) {
    return { success: false, data: [], skipped: true };
  }
  try {
    const res = await Promise.race([
      komiku.searchKomiku(queryText, page),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Komiku match timeout')), 6500))
    ]);
    providers.recordUpstreamSuccess('komiku.org');
    return res;
  } catch (err) {
    providers.recordUpstreamFailure('komiku.org', err);
    throw err;
  }
}

async function browseKomikuWithCircuit({ type = 'all', sort = 'popular', page = 1 } = {}) {
  if (providers.isCircuitOpen('komiku.org')) {
    return { success: false, data: [], skipped: true };
  }
  try {
    const res = await Promise.race([
      komiku.browseKomiku({ type, sort, page }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Komiku browse timeout')), 5000))
    ]);
    providers.recordUpstreamSuccess('komiku.org');
    return res;
  } catch (err) {
    providers.recordUpstreamFailure('komiku.org', err);
    throw err;
  }
}

async function getKomikuDetailWithCircuit(slug) {
  if (providers.isCircuitOpen('komiku.org')) {
    return null;
  }
  try {
    const res = await Promise.race([
      komiku.getKomikuDetail(slug),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Komiku detail timeout')), 5500))
    ]);
    providers.recordUpstreamSuccess('komiku.org');
    return res;
  } catch (err) {
    providers.recordUpstreamFailure('komiku.org', err);
    throw err;
  }
}

async function searchKomikuAndMatch(dexMeta, queryText) {
  const cleanQ = String(queryText || '').trim();
  if (!cleanQ || providers.isCircuitOpen('komiku.org')) return null;
  const searchRes = await searchKomikuWithCircuit(cleanQ, 1);
  return findBestKomikuMatch(dexMeta, searchRes?.data || []);
}

function pickLatinTitleQueries(titles = []) {
  const out = [];
  const seen = new Set();
  for (const t of titles) {
    const s = String(t || '').trim();
    const norm = normalizeTitleForMatch(s);
    if (s.length >= 3 && s.length <= 65 && /[a-zA-Z]{2,}/.test(s) && norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(s);
    }
  }
  return out;
}

async function resolveSlugMatchForDex({ dexId, hintTitle = '', mapPrefix, slugField, searchAndMatchFn }) {
  const mapKey = `${mapPrefix}${dexId}`;
  const cachedSlug = cache.get(mapKey);
  if (cachedSlug === '__NONE__') return null;
  if (cachedSlug) return cachedSlug;

  let dexMeta = cache.get(`manga_detail_${dexId}`);
  if (!dexMeta || !Array.isArray(dexMeta.altTitles) || dexMeta.altTitles.length === 0) {
    try {
      const mRes = await resilientFetch(`${MANGADEX_API}/manga/${dexId}?includes[]=cover_art`);
      if (mRes?.data) {
        dexMeta = formatManga(mRes.data);
        cache.set(`manga_detail_${dexId}`, dexMeta, 1800);
      }
    } catch (_) {}
  }

  if (!dexMeta && hintTitle) {
    dexMeta = { id: dexId, title: hintTitle, altTitles: [], links: {} };
  }
  if (!dexMeta || !dexMeta.title) return null;

  try {
    const initialQueries = pickLatinTitleQueries([dexMeta.title, ...(dexMeta.altTitles || [])]).slice(0, 5);
    const triedNorms = new Set(initialQueries.map((q) => normalizeTitleForMatch(q)));

    const initialOutcomes = await Promise.allSettled(
      initialQueries.map((q) => searchAndMatchFn(dexMeta, q))
    );
    let hadTransientError = initialOutcomes.some((o) => o.status === 'rejected');

    for (const outcome of initialOutcomes) {
      if (outcome.status === 'fulfilled' && outcome.value && outcome.value[slugField]) {
        const foundSlug = outcome.value[slugField];
        cache.set(mapKey, foundSlug, 86400);
        return foundSlug;
      }
    }

    let extraMeta = cache.get(`manga_enrich_${dexId}`);
    if (!extraMeta) {
      extraMeta = await enrichment.getEnrichedMetadata({
        title: dexMeta.title,
        altTitles: dexMeta.altTitles || [],
        links: dexMeta.links || {}
      }).catch(() => null);
    }

    if (extraMeta && Array.isArray(extraMeta.synonyms) && extraMeta.synonyms.length > 0) {
      dexMeta = {
        ...dexMeta,
        altTitles: Array.from(new Set([...(dexMeta.altTitles || []), ...extraMeta.synonyms]))
      };
    }

    const secondaryQueries = pickLatinTitleQueries([dexMeta.title, ...(dexMeta.altTitles || [])])
      .filter((q) => !triedNorms.has(normalizeTitleForMatch(q)))
      .slice(0, 3);

    if (secondaryQueries.length > 0) {
      const secOutcomes = await Promise.allSettled(
        secondaryQueries.map((q) => searchAndMatchFn(dexMeta, q))
      );
      if (secOutcomes.some((o) => o.status === 'rejected')) {
        hadTransientError = true;
      }
      for (const outcome of secOutcomes) {
        if (outcome.status === 'fulfilled' && outcome.value && outcome.value[slugField]) {
          const foundSlug = outcome.value[slugField];
          cache.set(mapKey, foundSlug, 86400);
          return foundSlug;
        }
      }
    }

    if (!hadTransientError) {
      cache.set(mapKey, '__NONE__', 120);
    }
  } catch (_) {}

  return null;
}

async function resolveKomikuMatchForDex(dexId, hintTitle = '') {
  return resolveSlugMatchForDex({
    dexId,
    hintTitle,
    mapPrefix: 'hybrid_komiku_map_',
    slugField: 'komikuSlug',
    searchAndMatchFn: searchKomikuAndMatch
  });
}

function findBestMangaKatanaMatch(targetManga, mkCandidates = []) {
  return findBestMangaPillMatch(targetManga, mkCandidates);
}

async function searchMkAndMatch(dexMeta, queryText) {
  const cleanQ = String(queryText || '').trim();
  if (!cleanQ) return null;
  const searchRes = await Promise.race([
    mangakatana.searchMangaKatana(cleanQ, 1),
    new Promise((_, reject) => setTimeout(() => reject(new Error('MangaKatana match timeout')), 6500))
  ]);
  return findBestMangaKatanaMatch(dexMeta, searchRes?.data || []);
}

async function resolveMangaKatanaMatchForDex(dexId, hintTitle = '') {
  return resolveSlugMatchForDex({
    dexId,
    hintTitle,
    mapPrefix: 'hybrid_mk_map_',
    slugField: 'mkSlug',
    searchAndMatchFn: searchMkAndMatch
  });
}

async function resolveNewProviderMatchForDex(dexId, providerKey, hintTitle = '') {
  const meta = providers.getProviderMeta(providerKey);
  if (!meta) return null;

  const mapKey = `hybrid_${providerKey}_map_${dexId}`;
  const cachedId = cache.get(mapKey);
  if (cachedId === '__NONE__') return null;
  if (cachedId) return cachedId;

  let dexMeta = cache.get(`manga_detail_${dexId}`);
  if (!dexMeta && hintTitle) {
    dexMeta = { id: dexId, title: hintTitle, altTitles: [], links: {} };
  }
  if (!dexMeta) {
    try {
      const mRes = await resilientFetch(`${MANGADEX_API}/manga/${dexId}?includes[]=cover_art`);
      if (mRes?.data) {
        dexMeta = formatManga(mRes.data);
        cache.set(`manga_detail_${dexId}`, dexMeta, 1800);
      }
    } catch (_) {}
  }

  if (!dexMeta || !dexMeta.title) return null;

  const pickQueries = (titles) => {
    const out = [];
    const seen = new Set();
    for (const t of titles) {
      const s = String(t || '').trim();
      const norm = normalizeTitleForMatch(s);
      if (s.length >= 3 && s.length <= 65 && /[a-zA-Z]{2,}/.test(s) && norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(s);
      }
    }
    return out;
  };

  try {
    const candidatesQueries = pickQueries([dexMeta.title, ...(dexMeta.altTitles || [])]).slice(0, 3);
    for (const q of candidatesQueries) {
      const items = await Promise.race([
        meta.scraper.search(q, 1),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${meta.name} match timeout`)), 5500))
      ]).catch(() => []);
      const matched = findBestMangaPillMatch(dexMeta, items || []);
      if (matched && matched.id) {
        cache.set(mapKey, matched.id, 86400);
        return matched.id;
      }
    }
    cache.set(mapKey, '__NONE__', 1800);
  } catch (_) {}

  return null;
}

// ----------------------------------------------------
// AUTHENTICATION & CLOUD SYNC ROUTES
// ----------------------------------------------------

// Middleware: Require Authenticated User
async function requireAuth(req, res, next) {
  await db.ensureReady();
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  const user = db.getUserByToken(token);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Sesi login telah berakhir atau tidak valid.' });
  }
  req.user = user;
  req.token = token;
  next();
}

// 0.1 Register with Brute-Force Rate Limiting
app.post('/api/auth/register', registerLimiter.middleware(), async (req, res) => {
  try {
    await db.ensureReady();
    const { username, email, password } = req.body || {};
    const result = await db.createUser(username, email, password);
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 0.2 Login with Brute-Force Rate Limiting
app.post('/api/auth/login', loginLimiter.middleware(), async (req, res) => {
  try {
    await db.ensureReady();
    const { identifier, password } = req.body || {};
    if (!identifier || !password) {
      return res.status(400).json({ success: false, error: 'Username/email dan kata sandi wajib diisi.' });
    }
    const result = await db.authenticateUser(identifier, password);
    const userData = db.getUserData(result.user.id);
    res.json({ success: true, ...result, data: userData });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 0.3 Get Current User Profile
app.get('/api/auth/me', requireAuth, (req, res) => {
  const userData = db.getUserData(req.user.id);
  res.json({
    success: true,
    user: req.user,
    data: userData,
    storageMode: db.getStorageMode()
  });
});

// 0.4 Sync Bookmarks, Reading History & Settings
app.post('/api/auth/sync', requireAuth, socialWriteLimiter.middleware(), (req, res) => {
  try {
    const {
      bookmarks = [],
      history = [],
      replaceBookmarks = false,
      replaceHistory = false,
      removedBookmarkIds = [],
      removedHistoryIds = [],
      settings = null
    } = req.body || {};

    const synced = db.syncUserData(req.user.id, bookmarks, history, {
      replaceBookmarks,
      replaceHistory,
      removedBookmarkIds,
      removedHistoryIds,
      settings
    });
    res.json({
      success: true,
      data: synced,
      storageMode: db.getStorageMode()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 0.5 Logout
app.post('/api/auth/logout', (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  db.destroySession(token);
  res.setHeader('Clear-Site-Data', '"cookies"');
  res.json({ success: true, message: 'Berhasil keluar.' });
});

// 0.6 Database Storage Info
app.get('/api/auth/storage-info', (req, res) => {
  res.json({
    success: true,
    storageMode: db.getStorageMode(),
    cloudConfigured: db.hasCloudConfig()
  });
});

// ----------------------------------------------------
// COMMUNITY SOCIAL ROUTES (LIKES, RATINGS, COMMENTS)
// Works across both Server 1 (MangaDex) & Server 2 (MangaPill)
// ----------------------------------------------------

// Helper to optionally extract authenticated user
function getOptionalUser(req) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  return token ? db.getUserByToken(token) : null;
}

// Get social stats & comments for a manga
app.get('/api/manga/:id/social', async (req, res) => {
  try {
    await db.ensureReady();
    const { id } = req.params;
    const user = getOptionalUser(req);
    const data = db.getMangaSocial(id, user ? user.id : null);
    res.json({ success: true, data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Toggle Like (Suka) on a manga
app.post('/api/manga/:id/like', requireAuth, socialWriteLimiter.middleware(), (req, res) => {
  try {
    const { id } = req.params;
    const result = db.toggleMangaLike(id, req.user.id);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Rate a manga (1 - 5 stars)
app.post('/api/manga/:id/rate', requireAuth, socialWriteLimiter.middleware(), (req, res) => {
  try {
    const { id } = req.params;
    const { score } = req.body || {};
    const result = db.rateManga(id, req.user.id, score);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Post a comment / review on a manga
app.post('/api/manga/:id/comments', requireAuth, socialWriteLimiter.middleware(), (req, res) => {
  try {
    const { id } = req.params;
    const { text } = req.body || {};
    const result = db.addMangaComment(id, req.user, text);
    res.status(201).json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Delete own comment on a manga
app.delete('/api/manga/:id/comments/:commentId', requireAuth, (req, res) => {
  try {
    const { id, commentId } = req.params;
    const result = db.deleteMangaComment(id, commentId, req.user.id);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// API ROUTES
// ----------------------------------------------------

function setEdgeCache(res, browserSec = 180, edgeSec = 600, swrSec = 1200) {
  res.setHeader('Cache-Control', `public, max-age=${browserSec}, s-maxage=${edgeSec}, stale-while-revalidate=${swrSec}`);
}

// 1. Trending / Popular Manga, Manhwa & Manhua
app.get('/api/trending', async (req, res) => {
  const type = ['manga', 'manhwa', 'manhua'].includes(req.query.type) ? req.query.type : 'all';
  const cacheKey = type === 'all' ? 'trending_manga' : `trending_manga_${type}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 300, 900, 1800);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const mangaList = await coalesce(cacheKey, async () => {
      const params = new URLSearchParams();
      params.set('limit', '14');
      params.set('offset', '0');
      params.append('includes[]', 'cover_art');
      params.append('includes[]', 'author');
      params.append('includes[]', 'artist');
      params.set('order[followedCount]', 'desc');
      params.append('contentRating[]', 'safe');
      params.append('contentRating[]', 'suggestive');
      params.set('hasAvailableChapters', 'true');
      applyComicTypeFilter(params, type);
      if (type !== 'all') {
        params.append('availableTranslatedLanguage[]', 'en');
        params.append('availableTranslatedLanguage[]', 'id');
      }

      const url = `${MANGADEX_API}/manga?${params.toString()}`;
      const [dexOutcome, komikuOutcome] = await Promise.allSettled([
        resilientFetch(url),
        !providers.isCircuitOpen('komiku.org')
          ? browseKomikuWithCircuit({ type, sort: 'popular', page: 1 })
          : Promise.resolve({ data: [] })
      ]);

      if (dexOutcome.status !== 'fulfilled' && (komikuOutcome.status !== 'fulfilled' || !(komikuOutcome.value?.data?.length > 0))) {
        throw dexOutcome.reason || new Error('Trending server unavailable.');
      }

      const dexList = dexOutcome.status === 'fulfilled'
        ? (dexOutcome.value?.data || []).map(formatManga)
        : [];
      const komikuList = komikuOutcome.status === 'fulfilled'
        ? (komikuOutcome.value?.data || [])
        : [];

      const consumedKomikuIds = new Set();
      const enrichedDex = dexList.map((dexItem) => {
        const matched = findBestKomikuMatch(dexItem, komikuList);
        if (matched && matched.komikuSlug) {
          consumedKomikuIds.add(matched.id);
          cache.set(`hybrid_komiku_map_${dexItem.id}`, matched.komikuSlug, 86400);
          return {
            ...dexItem,
            komikuSlug: matched.komikuSlug,
            hasIndoSub: true,
            hasCompleteBackup: true,
            hybridSource: true
          };
        }
        return dexItem;
      });

      const list = [...enrichedDex];
      let addedExtra = 0;
      for (const kItem of komikuList) {
        if (addedExtra >= 6) break;
        if (consumedKomikuIds.has(kItem.id)) continue;
        if (type !== 'all' && kItem.comicType && kItem.comicType !== type) continue;
        const normK = normalizeTitleForMatch(kItem.title);
        const alreadyExists = list.some((m) =>
          [m.title, ...(m.altTitles || [])].map(normalizeTitleForMatch).includes(normK)
        );
        if (!alreadyExists) {
          list.push({ ...kItem, hasIndoSub: true, hasCompleteBackup: true });
          addedExtra++;
        }
      }

      cache.set(cacheKey, list, 900); // 15 min
      return list;
    });

    setEdgeCache(res, 300, 900, 1800);
    res.json({ success: true, data: mangaList, source: 'api' });
  } catch (err) {
    console.error('Trending error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Latest Updates
app.get('/api/latest', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const type = ['manga', 'manhwa', 'manhua'].includes(req.query.type) ? req.query.type : 'all';
  const limit = 20;
  const offset = (page - 1) * limit;
  const cacheKey = type === 'all' ? `latest_manga_${page}` : `latest_manga_${type}_${page}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    if (Array.isArray(cached)) {
      return res.json({ success: true, data: cached, source: 'cache' });
    }
    return res.json({ success: true, data: cached.data, total: cached.total, source: 'cache' });
  }

  try {
    const result = await coalesce(cacheKey, async () => {
      const params = new URLSearchParams();
      params.set('limit', String(limit));
      params.set('offset', String(offset));
      params.append('includes[]', 'cover_art');
      params.set('order[latestUploadedChapter]', 'desc');
      params.append('contentRating[]', 'safe');
      params.append('contentRating[]', 'suggestive');
      params.set('hasAvailableChapters', 'true');
      applyComicTypeFilter(params, type);
      if (type !== 'all') {
        params.append('availableTranslatedLanguage[]', 'en');
        params.append('availableTranslatedLanguage[]', 'id');
      }

      const url = `${MANGADEX_API}/manga?${params.toString()}`;
      const [dexOutcome, komikuOutcome] = await Promise.allSettled([
        resilientFetch(url),
        !providers.isCircuitOpen('komiku.org')
          ? browseKomikuWithCircuit({ type, sort: 'latest', page })
          : Promise.resolve({ data: [] })
      ]);

      if (dexOutcome.status !== 'fulfilled' && (komikuOutcome.status !== 'fulfilled' || !(komikuOutcome.value?.data?.length > 0))) {
        throw dexOutcome.reason || new Error('Latest updates server unavailable.');
      }

      const dexRaw = dexOutcome.status === 'fulfilled' ? dexOutcome.value : null;
      const dexList = (dexRaw?.data || []).map(formatManga);
      const komikuList = komikuOutcome.status === 'fulfilled'
        ? (komikuOutcome.value?.data || [])
        : [];

      const consumedKomikuIds = new Set();
      const enrichedDex = dexList.map((dexItem) => {
        const matched = findBestKomikuMatch(dexItem, komikuList);
        if (matched && matched.komikuSlug) {
          consumedKomikuIds.add(matched.id);
          cache.set(`hybrid_komiku_map_${dexItem.id}`, matched.komikuSlug, 86400);
          return {
            ...dexItem,
            komikuSlug: matched.komikuSlug,
            hasIndoSub: true,
            hasCompleteBackup: true,
            hybridSource: true
          };
        }
        return dexItem;
      });

      const list = [...enrichedDex];
      let addedExtra = 0;
      for (const kItem of komikuList) {
        if (addedExtra >= 6) break;
        if (consumedKomikuIds.has(kItem.id)) continue;
        if (type !== 'all' && kItem.comicType && kItem.comicType !== type) continue;
        const normK = normalizeTitleForMatch(kItem.title);
        const alreadyExists = list.some((m) =>
          [m.title, ...(m.altTitles || [])].map(normalizeTitleForMatch).includes(normK)
        );
        if (!alreadyExists) {
          list.push({ ...kItem, hasIndoSub: true, hasCompleteBackup: true });
          addedExtra++;
        }
      }

      const totalCount = Math.max(Number(dexRaw?.total) || 0, list.length);
      cache.set(cacheKey, { data: list, total: totalCount }, 600); // 10 min
      return { data: list, total: totalCount };
    });

    setEdgeCache(res, 180, 600, 1200);
    res.json({ success: true, data: result.data, total: result.total, source: 'api' });
  } catch (err) {
    console.error('Latest error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Search Manga with Filters
app.get('/api/search', async (req, res) => {
  const { q = '', tags = '', status = '', sort = 'relevance', type: rawType = '', lang = '', page = '1', limit: rawLimit = '24' } = req.query;
  const type = ['manga', 'manhwa', 'manhua'].includes(rawType) ? rawType : '';
  const limit = Math.max(1, Math.min(24, parseInt(rawLimit, 10) || 24));
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const offset = (pageNum - 1) * limit;

  const cacheKey = `search_${q}_${tags}_${status}_${sort}_${type}_${lang}_${pageNum}_${limit}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 120, 300, 600);
    return res.json({ success: true, data: cached.data, total: cached.total, source: 'cache' });
  }

  try {
    const cleanQ = q.replace(/<[^>]*>/g, '').replace(/[<>"'&]/g, '').trim();
    if (q.trim() && !cleanQ) {
      // Entire query was HTML/script tags
      return res.json({ success: true, data: [], total: 0, source: 'sanitized' });
    }

    const result = await coalesce(cacheKey, async () => {
      const params = new URLSearchParams();
      params.set('limit', limit.toString());
      params.set('offset', offset.toString());
      params.append('includes[]', 'cover_art');
      params.append('contentRating[]', 'safe');
      params.append('contentRating[]', 'suggestive');
      params.set('hasAvailableChapters', 'true');

      if (cleanQ) params.set('title', cleanQ);
      if (status) params.append('status[]', status);
      applyComicTypeFilter(params, type);

      if (tags) {
        const tagIds = tags.split(',').filter(Boolean);
        tagIds.forEach((t) => params.append('includedTags[]', t));
      }

      if (lang) {
        params.append('availableTranslatedLanguage[]', lang);
      }

      const effectiveSort = sort === 'relevance' && (type || !cleanQ) ? 'followed' : sort;
      switch (effectiveSort) {
        case 'followed':
          params.set('order[followedCount]', 'desc');
          break;
        case 'rating':
          params.set('order[rating]', 'desc');
          break;
        case 'latest':
          params.set('order[latestUploadedChapter]', 'desc');
          break;
        case 'title':
          params.set('order[title]', 'asc');
          break;
        default:
          params.set('order[relevance]', 'desc');
          break;
      }

      const url = `${MANGADEX_API}/manga?${params.toString()}`;
      const data = await resilientFetch(url);
      const mangaList = (data.data || []).map(formatManga);

      const resObj = { data: mangaList, total: data.total || 0 };
      cache.set(cacheKey, resObj, 600);
      return resObj;
    });

    setEdgeCache(res, 120, 300, 600);
    res.json({ success: true, data: result.data, total: result.total, source: 'api' });
  } catch (err) {
    console.error('Search error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3b. Unified Smart Hybrid Search (Parallel MangaDex + MangaPill with Smart Deduplication)
app.get('/api/hybrid/search', async (req, res) => {
  const { q = '', tags = '', status = '', sort = 'relevance', type: rawType = '', lang = '', page = '1', limit: rawLimit = '24' } = req.query;
  const type = ['manga', 'manhwa', 'manhua'].includes(rawType) ? rawType : '';
  const limit = Math.max(1, Math.min(24, parseInt(rawLimit, 10) || 24));
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const offset = (pageNum - 1) * limit;

  const cleanQ = q.replace(/<[^>]*>/g, '').replace(/[<>"'&]/g, '').trim();
  if (q.trim() && !cleanQ) {
    return res.json({ success: true, data: [], total: 0, source: 'sanitized' });
  }

  const cacheKey = `hybrid_search_${cleanQ.toLowerCase()}_${tags}_${status}_${sort}_${type}_${lang}_${pageNum}_${limit}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 120, 300, 600);
    return res.json({ success: true, data: cached.data, total: cached.total, source: 'cache' });
  }

  try {
    const result = await coalesce(cacheKey, async () => {
      const params = new URLSearchParams();
      params.set('limit', limit.toString());
      params.set('offset', offset.toString());
      params.append('includes[]', 'cover_art');
      params.append('contentRating[]', 'safe');
      params.append('contentRating[]', 'suggestive');
      params.set('hasAvailableChapters', 'true');

      if (cleanQ) params.set('title', cleanQ);
      if (status) params.append('status[]', status);
      applyComicTypeFilter(params, type);

      if (tags) {
        tags.split(',').filter(Boolean).forEach((t) => params.append('includedTags[]', t));
      }
      const reqLangList = lang
        ? lang.split(',').map((l) => l.trim().toLowerCase()).filter(Boolean)
        : [];
      const dexLangs = reqLangList.map((l) => (l === 'jp' ? 'ja' : l));
      if (dexLangs.length > 0) {
        dexLangs.forEach((l) => params.append('availableTranslatedLanguage[]', l));
      } else if (type && !cleanQ) {
        params.append('availableTranslatedLanguage[]', 'en');
        params.append('availableTranslatedLanguage[]', 'id');
      }

      const effectiveSort = sort === 'relevance' && (type || !cleanQ) ? 'followed' : sort;
      switch (effectiveSort) {
        case 'followed': params.set('order[followedCount]', 'desc'); break;
        case 'rating': params.set('order[rating]', 'desc'); break;
        case 'latest': params.set('order[latestUploadedChapter]', 'desc'); break;
        case 'title': params.set('order[title]', 'asc'); break;
        default: params.set('order[relevance]', 'desc'); break;
      }

      // Run MangaDex, MangaPill, Komiku, MangaKatana & active multi-lang providers in parallel
      const shouldQueryExtras = Boolean(cleanQ) && !tags;
      const normReqLangs = reqLangList.map((l) => (l === 'ja' ? 'jp' : l));
      const wantsIdSearch = normReqLangs.length === 0 || normReqLangs.includes('id');
      const wantsEnSearch = normReqLangs.length === 0 || normReqLangs.includes('en');
      const wantsJpSearch = normReqLangs.includes('jp');
      const shouldBrowseKomiku = !cleanQ && !tags && wantsIdSearch;
      const activeHybridSources = [];
      if (wantsIdSearch) activeHybridSources.push('shinigami', 'ikiru', 'kiryuu', 'komikcast');
      if (wantsEnSearch) activeHybridSources.push('weebcentral', 'asura');
      if (wantsIdSearch || wantsEnSearch) activeHybridSources.push('comick');
      if (wantsJpSearch) activeHybridSources.push('rawkuma', 'klz9');

      const [dexOutcome, pillOutcome, komikuOutcome, mkOutcome, extraProvidersOutcome] = await Promise.allSettled([
        resilientFetch(`${MANGADEX_API}/manga?${params.toString()}`),
        shouldQueryExtras && wantsEnSearch
          ? Promise.race([
              mangapill.searchMangaPill(cleanQ, pageNum),
              new Promise((_, reject) => setTimeout(() => reject(new Error('MangaPill search timeout')), 4500))
            ])
          : Promise.resolve({ data: [] }),
        shouldQueryExtras && wantsIdSearch && !providers.isCircuitOpen('komiku.org')
          ? searchKomikuWithCircuit(cleanQ, pageNum)
          : (shouldBrowseKomiku && !providers.isCircuitOpen('komiku.org')
              ? browseKomikuWithCircuit({
                  type: type || 'all',
                  sort: effectiveSort === 'latest' ? 'latest' : 'popular',
                  page: pageNum
                })
              : Promise.resolve({ data: [] })),
        shouldQueryExtras && wantsEnSearch
          ? Promise.race([
              mangakatana.searchMangaKatana(cleanQ, pageNum),
              new Promise((_, reject) => setTimeout(() => reject(new Error('MangaKatana search timeout')), 6000))
            ])
          : Promise.resolve({ data: [] }),
        shouldQueryExtras && activeHybridSources.length > 0
          ? providers.searchMultiProviders(cleanQ, {
              page: pageNum,
              sources: activeHybridSources,
              timeoutMs: 5000
            })
          : Promise.resolve({ results: [] })
      ]);

      let dexRaw = dexOutcome.status === 'fulfilled' ? dexOutcome.value : null;
      const pillList = pillOutcome.status === 'fulfilled' ? (pillOutcome.value?.data || []) : [];
      let komikuList = komikuOutcome.status === 'fulfilled' ? (komikuOutcome.value?.data || []) : [];
      let mkList = mkOutcome.status === 'fulfilled' ? (mkOutcome.value?.data || []) : [];
      let extraList = extraProvidersOutcome.status === 'fulfilled' ? (extraProvidersOutcome.value?.results || []) : [];

      let dexList = (dexRaw?.data || []).map(formatManga);

      // AniList Smart Alias Fallback: if primary search finds nothing
      if (shouldQueryExtras && dexList.length === 0 && komikuList.length === 0 && mkList.length === 0 && extraList.length === 0) {
        try {
          const aliases = await Promise.race([
            enrichment.searchAniListAliases(cleanQ),
            new Promise((resolve) => setTimeout(() => resolve([]), 3500))
          ]);
          const normOrig = normalizeTitleForMatch(cleanQ);
          const altQuery = (aliases || []).find((a) => normalizeTitleForMatch(a) && normalizeTitleForMatch(a) !== normOrig);
          if (altQuery) {
            const retryParams = new URLSearchParams(params.toString());
            retryParams.set('title', altQuery);
            const [retryDex, retryKomiku, retryMk, retryExtra] = await Promise.allSettled([
              resilientFetch(`${MANGADEX_API}/manga?${retryParams.toString()}`),
              wantsIdSearch && !providers.isCircuitOpen('komiku.org')
                ? Promise.race([
                    komiku.searchKomiku(altQuery, pageNum),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Komiku alias timeout')), 4000))
                  ])
                : Promise.resolve({ data: [] }),
              wantsEnSearch
                ? Promise.race([
                    mangakatana.searchMangaKatana(altQuery, pageNum),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('MangaKatana alias timeout')), 4500))
                  ])
                : Promise.resolve({ data: [] }),
              activeHybridSources.length > 0
                ? providers.searchMultiProviders(altQuery, {
                    page: pageNum,
                    sources: activeHybridSources,
                    timeoutMs: 4500
                  })
                : Promise.resolve({ results: [] })
            ]);
            if (retryDex.status === 'fulfilled' && retryDex.value?.data?.length > 0) {
              dexRaw = retryDex.value;
              dexList = retryDex.value.data.map(formatManga);
            }
            if (retryKomiku.status === 'fulfilled' && retryKomiku.value?.data?.length > 0) {
              komikuList = retryKomiku.value.data;
            }
            if (retryMk.status === 'fulfilled' && retryMk.value?.data?.length > 0) {
              mkList = retryMk.value.data;
            }
            if (retryExtra.status === 'fulfilled' && retryExtra.value?.results?.length > 0) {
              extraList = retryExtra.value.results;
            }
          }
        } catch (_) {}
      }

      if (!dexRaw && pillList.length === 0 && komikuList.length === 0 && mkList.length === 0 && extraList.length === 0) {
        throw dexOutcome.reason || new Error('Semua server pencarian sedang sibuk.');
      }

      const consumedPillIds = new Set();
      const consumedKomikuIds = new Set();
      const consumedMkIds = new Set();
      const consumedExtraIds = new Set();
      const extraBySource = new Map();
      for (const item of extraList) {
        if (!item || !item.source) continue;
        if (!extraBySource.has(item.source)) extraBySource.set(item.source, []);
        extraBySource.get(item.source).push(item);
      }

      // Enrich MangaDex items with matched backup sources & warm mapping caches
      const mergedList = dexList.map((dexItem) => {
        const matchedPill = findBestMangaPillMatch(dexItem, pillList);
        const matchedKomiku = findBestKomikuMatch(dexItem, komikuList);
        const matchedMk = findBestMangaKatanaMatch(dexItem, mkList);
        const matchedAlias = cleanQ ? findMatchedAlias(dexItem, cleanQ) : null;
        const enrichedItem = { ...dexItem };

        if (matchedAlias) {
          enrichedItem.matchedAlias = matchedAlias;
        }
        if (matchedPill && matchedPill.pillId) {
          consumedPillIds.add(matchedPill.id);
          cache.set(`hybrid_map_${dexItem.id}`, matchedPill.pillId, 86400);
          enrichedItem.pillId = matchedPill.pillId;
          enrichedItem.hasCompleteBackup = true;
          enrichedItem.hybridSource = true;
        }
        if (matchedKomiku && matchedKomiku.komikuSlug) {
          consumedKomikuIds.add(matchedKomiku.id);
          cache.set(`hybrid_komiku_map_${dexItem.id}`, matchedKomiku.komikuSlug, 86400);
          enrichedItem.komikuSlug = matchedKomiku.komikuSlug;
          enrichedItem.hasIndoSub = true;
          enrichedItem.hasCompleteBackup = true;
          enrichedItem.hybridSource = true;
        }
        if (matchedMk && matchedMk.mkSlug) {
          consumedMkIds.add(matchedMk.id);
          cache.set(`hybrid_mk_map_${dexItem.id}`, matchedMk.mkSlug, 86400);
          enrichedItem.mkSlug = matchedMk.mkSlug;
          enrichedItem.hasCompleteBackup = true;
          enrichedItem.hybridSource = true;
        }
        for (const [srcKey, srcItems] of extraBySource.entries()) {
          const matchedSrc = findBestMangaPillMatch(dexItem, srcItems);
          if (matchedSrc && matchedSrc.id) {
            consumedExtraIds.add(matchedSrc.id);
            cache.set(`hybrid_${srcKey}_map_${dexItem.id}`, matchedSrc.id, 86400);
            if (matchedSrc.language === 'id') enrichedItem.hasIndoSub = true;
            enrichedItem.hasCompleteBackup = true;
            enrichedItem.hybridSource = true;
          }
        }
        return enrichedItem;
      });

      // Append unique Komiku items (respecting comicType filter when set)
      for (const kItem of komikuList) {
        if (consumedKomikuIds.has(kItem.id)) continue;
        if (type && kItem.comicType && kItem.comicType !== type) continue;
        const normK = normalizeTitleForMatch(kItem.title);
        const alreadyExists = mergedList.some((m) => {
          const norms = [m.title, ...(m.altTitles || [])].map(normalizeTitleForMatch);
          return norms.includes(normK);
        });
        if (!alreadyExists) {
          mergedList.push({
            ...kItem,
            hasIndoSub: true,
            hasCompleteBackup: true
          });
        }
      }

      // Append unique MangaKatana items (respecting comicType filter when set)
      for (const mkItem of mkList) {
        if (consumedMkIds.has(mkItem.id)) continue;
        if (type && mkItem.comicType && mkItem.comicType !== type) continue;
        const normMk = normalizeTitleForMatch(mkItem.title);
        const alreadyExists = mergedList.some((m) => {
          const norms = [m.title, ...(m.altTitles || [])].map(normalizeTitleForMatch);
          return norms.includes(normMk);
        });
        if (!alreadyExists) {
          mergedList.push({
            ...mkItem,
            hasCompleteBackup: true
          });
        }
      }

      // Append unique new multi-language provider items (Shinigami ID, Ikiru ID, Kiryuu ID, WeebCentral EN, Rawkuma JP)
      for (const extItem of extraList) {
        if (consumedExtraIds.has(extItem.id)) continue;
        if (type && extItem.comicType && extItem.comicType !== type) continue;
        const normExt = normalizeTitleForMatch(extItem.title);
        const alreadyExists = mergedList.some((m) => {
          const norms = [m.title, ...(m.altTitles || [])].map(normalizeTitleForMatch);
          return norms.includes(normExt) && (!m.language || m.language === extItem.language);
        });
        if (!alreadyExists) {
          mergedList.push({
            ...extItem,
            ...(extItem.language === 'id' ? { hasIndoSub: true } : {}),
            hasCompleteBackup: true
          });
        }
      }

      // Only append standalone MangaPill items when no origin-specific filter is active
      if (!type) {
        for (const pillItem of pillList) {
          if (consumedPillIds.has(pillItem.id)) continue;
          const normPill = normalizeTitleForMatch(pillItem.title);
          const alreadyExists = mergedList.some((m) => {
            const norms = [m.title, ...(m.altTitles || [])].map(normalizeTitleForMatch);
            return norms.includes(normPill);
          });
          if (!alreadyExists) {
            mergedList.push(pillItem);
          }
        }
      }

      if (wantsIdSearch && !wantsEnSearch) {
        mergedList.sort((a, b) => {
          const aId = (a.hasIndoSub || a.language === 'id' || a.source === 'komiku' || a.source === 'shinigami' || a.source === 'ikiru') ? 0 : 1;
          const bId = (b.hasIndoSub || b.language === 'id' || b.source === 'komiku' || b.source === 'shinigami' || b.source === 'ikiru') ? 0 : 1;
          return aId - bId;
        });
      }

      const finalData = mergedList.slice(0, limit);
      const total = Math.max(dexRaw?.total || 0, finalData.length);
      const resObj = { data: finalData, total };
      cache.set(cacheKey, resObj, 600);
      return resObj;
    });

    setEdgeCache(res, 120, 300, 600);
    res.json({ success: true, data: result.data, total: result.total, source: 'hybrid' });
  } catch (err) {
    console.error('Hybrid search error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Genres & Tags List
app.get('/api/tags', async (req, res) => {
  const cacheKey = 'all_tags';
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 3600, 86400, 86400);
    return res.json({ success: true, data: cached });
  }

  try {
    const data = await resilientFetch(`${MANGADEX_API}/manga/tag`);
    const tags = (data.data || []).map((t) => ({
      id: t.id,
      name: t.attributes?.name?.en || 'Unknown',
      group: t.attributes?.group || 'genre'
    })).sort((a, b) => a.name.localeCompare(b.name));

    cache.set(cacheKey, tags, 86400); // 24 hours
    setEdgeCache(res, 3600, 86400, 86400);
    res.json({ success: true, data: tags });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4b. Random Manga Discovery (with instant pool fallback so it never fails)
app.get('/api/random', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const type = ['manga', 'manhwa', 'manhua'].includes(req.query.type) ? req.query.type : 'all';
  try {
    const params = new URLSearchParams();
    params.append('includes[]', 'cover_art');
    params.append('contentRating[]', 'safe');
    params.append('contentRating[]', 'suggestive');
    applyComicTypeFilter(params, type);

    const data = await resilientFetch(`${MANGADEX_API}/manga/random?${params.toString()}`);
    if (data && data.data) {
      const formatted = formatManga(data.data);
      cache.set(`manga_detail_${formatted.id}`, formatted, 1800);
      return res.json({ success: true, data: formatted, source: 'api' });
    }
    throw new Error('Random manga response empty');
  } catch (err) {
    const fallbackPool = [
      ...(cache.get(type === 'all' ? 'trending_manga' : `trending_manga_${type}`) || cache.get('trending_manga') || []),
      ...(cache.get('latest_manga_1') || [])
    ];
    if (fallbackPool.length > 0) {
      const pick = fallbackPool[Math.floor(Math.random() * fallbackPool.length)];
      return res.json({ success: true, data: pick, source: 'fallback-pool' });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Manga Detail
app.get('/api/manga/:id', async (req, res) => {
  const { id } = req.params;
  const cacheKey = `manga_detail_${id}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 300, 900, 1800);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const formatted = await coalesce(cacheKey, async () => {
      const url = `${MANGADEX_API}/manga/${id}?includes[]=cover_art&includes[]=author&includes[]=artist`;
      const [data, statsRes] = await Promise.all([
        resilientFetch(url),
        resilientFetch(`${MANGADEX_API}/statistics/manga/${id}`).catch(() => null)
      ]);
      if (!data.data) throw new Error('Manga not found');

      const item = formatManga(data.data);
      const stats = statsRes?.statistics?.[id];
      if (stats) {
        item.rating = stats.rating?.bayesian ? stats.rating.bayesian.toFixed(2) : null;
        item.follows = stats.follows || 0;
      }

      cache.set(cacheKey, item, 1800); // 30 min
      return item;
    });

    setEdgeCache(res, 300, 900, 1800);
    res.json({ success: true, data: formatted, source: 'api' });
  } catch (err) {
    console.error('Manga detail error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5b. Multi-API Manga Enrichment (AniList Characters/Banners/Relations + Kitsu + MangaDex Recommendations)
app.get('/api/manga/:id/enrichment', async (req, res) => {
  const { id } = req.params;
  const hintTitle = typeof req.query.title === 'string' ? req.query.title.trim() : '';
  const cacheKey = `manga_enrich_${id}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 600, 3600, 7200);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const payload = await coalesce(cacheKey, async () => {
      const matchedNewProvider = providers.resolveProviderFromId(id);
      const isMkId = String(id).startsWith('mk-');
      const isKomikuId = String(id).startsWith('komiku-');
      const isPillId = String(id).startsWith('pill-') || /^\d+$/.test(String(id));
      let baseMeta =
        cache.get(`manga_detail_${id}`) ||
        (matchedNewProvider ? cache.get(`provider:detail:${matchedNewProvider.key}:${id}`) : null) ||
        (isMkId ? cache.get(`mk:manga:${String(id).replace(/^mk-/, '')}`) : null) ||
        (isKomikuId ? cache.get(`komiku:manga:${String(id).replace(/^komiku-/, '')}`) : null) ||
        (isPillId ? cache.get(`pill:manga:${String(id).replace(/^pill-/, '')}`) : null);

      if (!baseMeta) {
        if (matchedNewProvider) {
          baseMeta = await providers.getProviderDetail(matchedNewProvider.key, id).catch(() => null);
          if (baseMeta) cache.set(`provider:detail:${matchedNewProvider.key}:${id}`, baseMeta, 1200);
        } else if (isMkId) {
          const mkRes = await mangakatana.getMangaKatanaDetail(String(id).replace(/^mk-/, '')).catch(() => null);
          baseMeta = mkRes?.data || null;
        } else if (isKomikuId) {
          const kRes = await komiku.getKomikuDetail(String(id).replace(/^komiku-/, '')).catch(() => null);
          baseMeta = kRes?.data || null;
        } else if (isPillId) {
          const pillRes = await mangapill.getMangaPillDetail(String(id).replace(/^pill-/, '')).catch(() => null);
          baseMeta = pillRes?.data || null;
        } else if (/^[0-9a-f-]{20,40}$/i.test(id)) {
          const mRes = await resilientFetch(`${MANGADEX_API}/manga/${id}?includes[]=cover_art&includes[]=author&includes[]=artist`).catch(() => null);
          if (mRes?.data) {
            baseMeta = formatManga(mRes.data);
            cache.set(`manga_detail_${id}`, baseMeta, 1800);
          }
        }
      }

      const targetTitle = baseMeta?.title || hintTitle;
      if (!targetTitle) {
        return {
          anilistId: null,
          malId: null,
          kitsuId: null,
          muId: null,
          countryOfOrigin: null,
          comicType: 'manga',
          bannerUrl: null,
          coverUrlExtra: null,
          anilistScore: null,
          popularity: null,
          totalChaptersKnown: null,
          volumesKnown: null,
          description: '',
          synonyms: [],
          officialLinks: [],
          characters: [],
          relations: [],
          recommendations: []
        };
      }

      const isDexUuid = !isPillId && !isKomikuId && !isMkId && !matchedNewProvider && /^[0-9a-f-]{20,40}$/i.test(id);
      const [enrichedOutcome, dexRecsOutcome] = await Promise.allSettled([
        enrichment.getEnrichedMetadata({
          title: targetTitle,
          altTitles: baseMeta?.altTitles || [],
          links: baseMeta?.links || {}
        }),
        isDexUuid
          ? resilientFetch(`${MANGADEX_API}/manga/${id}/recommendation?limit=8`).catch(() => null)
          : Promise.resolve(null)
      ]);

      const enriched = enrichedOutcome.status === 'fulfilled' && enrichedOutcome.value
        ? enrichedOutcome.value
        : {
            anilistId: null,
            malId: baseMeta?.links?.mal || null,
            kitsuId: baseMeta?.links?.kt || null,
            muId: baseMeta?.links?.mu || null,
            countryOfOrigin: null,
            comicType: baseMeta?.comicType || 'manga',
            bannerUrl: null,
            coverUrlExtra: null,
            anilistScore: null,
            popularity: null,
            totalChaptersKnown: null,
            volumesKnown: null,
            description: '',
            synonyms: [],
            characters: [],
            relations: [],
            recommendations: []
          };

      // Resolve MangaDex direct recommended series IDs in 1 batch call so clicks open directly!
      const directDexRecs = [];
      const recRawList = dexRecsOutcome.status === 'fulfilled' ? (dexRecsOutcome.value?.data || []) : [];
      if (Array.isArray(recRawList) && recRawList.length > 0) {
        const recIds = [];
        for (const entry of recRawList) {
          const targetRel = (entry.relationships || []).find((r) => r.type === 'manga' && r.id && r.id !== id);
          if (targetRel && !recIds.includes(targetRel.id) && recIds.length < 8) {
            recIds.push(targetRel.id);
          }
        }
        if (recIds.length > 0) {
          const batchParams = new URLSearchParams();
          recIds.forEach((rid) => batchParams.append('ids[]', rid));
          batchParams.append('includes[]', 'cover_art');
          batchParams.set('limit', String(recIds.length));
          const batchRes = await resilientFetch(`${MANGADEX_API}/manga?${batchParams.toString()}`).catch(() => null);
          for (const item of (batchRes?.data || [])) {
            const fmt = formatManga(item);
            directDexRecs.push({
              id: fmt.id,
              dexId: fmt.id,
              title: fmt.title,
              score: fmt.rating || null,
              comicType: fmt.comicType,
              coverUrl: fmt.coverUrlSmall || fmt.coverUrl
            });
          }
        }
      }

      // Merge direct MangaDex recommendations (with instant dexId) first, then AniList recommendations deduplicated
      const seenRecTitles = new Set(directDexRecs.map((r) => normalizeTitleForMatch(r.title)));
      const mergedRecs = [...directDexRecs];
      for (const alRec of (enriched.recommendations || [])) {
        const norm = normalizeTitleForMatch(alRec.title);
        if (norm && !seenRecTitles.has(norm)) {
          seenRecTitles.add(norm);
          mergedRecs.push(alRec);
        }
      }

      const finalPayload = {
        ...enriched,
        recommendations: mergedRecs.slice(0, 10)
      };

      cache.set(cacheKey, finalPayload, 3600); // 1 hour
      return finalPayload;
    });

    setEdgeCache(res, 600, 3600, 7200);
    res.json({ success: true, data: payload, source: 'api' });
  } catch (err) {
    console.error('Manga enrichment error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Manga Chapters Feed (Multi-Batch Pagination >500 Chapters + Smart Hybrid Auto-Fill)
app.get('/api/manga/:id/chapters', async (req, res) => {
  const { id } = req.params;
  const lang = req.query.lang || 'en,id';
  const order = req.query.order || 'desc';
  const enableHybrid = req.query.hybrid !== '0';
  const hintTitle = typeof req.query.title === 'string' ? req.query.title.trim() : '';
  const languages = lang.split(',').map((l) => l.trim().toLowerCase()).filter(Boolean);
  const dexLanguages = Array.from(new Set(languages.map((l) => (l === 'jp' ? 'ja' : l))));

  const cacheKey = `chapters_${id}_${lang}_${order}_${enableHybrid ? 'hyb1' : 'hyb0'}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    if (Array.isArray(cached)) {
      return res.json({ success: true, data: cached, total: cached.length, source: 'cache' });
    }
    return res.json({
      success: true,
      data: cached.chapters,
      total: cached.chapters.length,
      hybridMerged: cached.hybridMerged,
      addedFromPill: cached.addedFromPill,
      addedFromKomiku: cached.addedFromKomiku || 0,
      addedFromShinigami: cached.addedFromShinigami || 0,
      addedFromIkiru: cached.addedFromIkiru || 0,
      addedFromMk: cached.addedFromMk || 0,
      addedFromKiryuu: cached.addedFromKiryuu || 0,
      addedFromWc: cached.addedFromWc || 0,
      addedFromRawkuma: cached.addedFromRawkuma || 0,
      addedFromKomikcast: cached.addedFromKomikcast || 0,
      addedFromAsura: cached.addedFromAsura || 0,
      addedFromComick: cached.addedFromComick || 0,
      addedFromKlz9: cached.addedFromKlz9 || 0,
      pillId: cached.pillId,
      komikuSlug: cached.komikuSlug || null,
      mkSlug: cached.mkSlug || null,
      source: 'cache'
    });
  }

  try {
    const payload = await coalesce(cacheKey, async () => {
      const buildFeedUrl = (offset = 0) => {
        const params = new URLSearchParams();
        params.set('limit', '500');
        params.set('offset', String(offset));
        params.append('order[chapter]', order);
        params.append('includes[]', 'scanlation_group');
        params.append('contentRating[]', 'safe');
        params.append('contentRating[]', 'suggestive');
        params.append('contentRating[]', 'erotica');
        dexLanguages.forEach((l) => params.append('translatedLanguage[]', l));
        return `${MANGADEX_API}/manga/${id}/feed?${params.toString()}`;
      };

      const firstData = await resilientFetch(buildFeedUrl(0));
      let rawItems = Array.isArray(firstData.data) ? [...firstData.data] : [];
      const totalFeed = Number(firstData.total) || rawItems.length;

      // Unlock >500 chapter pagination for long-running series (up to 2,500 feed rows)
      if (totalFeed > 500) {
        const extraOffsets = [500, 1000, 1500, 2000].filter((off) => off < totalFeed);
        const batchOutcomes = await Promise.allSettled(
          extraOffsets.map((off) => resilientFetch(buildFeedUrl(off)))
        );
        for (const outcome of batchOutcomes) {
          if (outcome.status === 'fulfilled' && Array.isArray(outcome.value?.data)) {
            rawItems.push(...outcome.value.data);
          }
        }
      }

      const seenChIds = new Set();
      let chapters = [];
      for (const ch of rawItems) {
        if (!ch || !ch.id || seenChIds.has(ch.id)) continue;
        seenChIds.add(ch.id);
        const attrs = ch.attributes || {};
        const scanGroup = (ch.relationships || []).find((r) => r.type === 'scanlation_group');

        chapters.push({
          id: ch.id,
          chapter: attrs.chapter || '0',
          volume: attrs.volume || null,
          title: attrs.title || '',
          language: attrs.translatedLanguage,
          pages: attrs.pages || 0,
          publishAt: attrs.publishAt,
          externalUrl: attrs.externalUrl || null,
          isExternal: Boolean(attrs.externalUrl && (!attrs.pages || attrs.pages === 0)),
          source: 'mangadex',
          group: scanGroup?.attributes?.name || 'Unknown Scanlation'
        });
      }

      let hybridMerged = false;
      let addedFromPill = 0;
      let addedFromKomiku = 0;
      let addedFromShinigami = 0;
      let addedFromIkiru = 0;
      let addedFromMk = 0;
      let addedFromKiryuu = 0;
      let addedFromWc = 0;
      let addedFromRawkuma = 0;
      let addedFromKomikcast = 0;
      let addedFromAsura = 0;
      let addedFromComick = 0;
      let addedFromKlz9 = 0;
      let matchedPillId = null;
      let matchedKomikuSlug = null;
      let matchedMkSlug = null;

      // Automatically patch missing/external chapters across EN, ID, and JP Raw providers in parallel
      if (enableHybrid) {
        const needsGeneralFill = doesChapterFeedNeedAutoFill(chapters, dexLanguages);
        const wantsIndoFill = languages.includes('id') || needsGeneralFill;
        const wantsJpFill = languages.includes('ja') || languages.includes('jp');

        const fetchProviderDetailCached = async (providerKey, resolverFn) => {
          const matchedId = await resolverFn();
          if (!matchedId) return [];
          const dKey = `provider:detail:${providerKey}:${matchedId}`;
          let detail = cache.get(dKey);
          if (!detail) {
            detail = await Promise.race([
              providers.getProviderDetail(providerKey, matchedId),
              new Promise((_, reject) => setTimeout(() => reject(new Error(`${providerKey} detail timeout`)), 6500))
            ]);
            if (detail) cache.set(dKey, detail, 1200);
          }
          return detail?.chapters || [];
        };

        const [pillTask, komikuTask, shinigamiTask, ikiruTask, mkTask, kiryuuTask, wcTask, rawkumaTask, komikcastTask, asuraTask, comickTask, klz9Task] = await Promise.allSettled([
          needsGeneralFill
            ? (async () => {
                const pid = await resolveMangaPillMatchForDex(id, hintTitle);
                if (!pid) return { pillId: null, chapters: [] };
                let pillDetail = cache.get(`pill:manga:${pid}`);
                if (!pillDetail) {
                  const pillRes = await Promise.race([
                    mangapill.getMangaPillDetail(pid),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('MangaPill detail timeout')), 5500))
                  ]);
                  pillDetail = pillRes?.data || null;
                  if (pillDetail) cache.set(`pill:manga:${pid}`, pillDetail, 900);
                }
                return { pillId: pid, chapters: pillDetail?.chapters || [] };
              })()
            : Promise.resolve({ pillId: null, chapters: [] }),
          wantsIndoFill && !providers.isCircuitOpen('komiku.org')
            ? (async () => {
                const kSlug = await resolveKomikuMatchForDex(id, hintTitle);
                if (!kSlug) return { komikuSlug: null, chapters: [] };
                let kDetail = cache.get(`komiku:manga:${kSlug}`);
                if (!kDetail) {
                  const kRes = await getKomikuDetailWithCircuit(kSlug);
                  kDetail = kRes?.data || null;
                  if (kDetail) cache.set(`komiku:manga:${kSlug}`, kDetail, 900);
                }
                return { komikuSlug: kSlug, chapters: kDetail?.chapters || [] };
              })()
            : Promise.resolve({ komikuSlug: null, chapters: [] }),
          wantsIndoFill && !providers.isCircuitOpen('api.shinigami.io')
            ? fetchProviderDetailCached('shinigami', () => resolveNewProviderMatchForDex(id, 'shinigami', hintTitle))
            : Promise.resolve([]),
          wantsIndoFill && !providers.isCircuitOpen('v1.ikiru.wtf')
            ? fetchProviderDetailCached('ikiru', () => resolveNewProviderMatchForDex(id, 'ikiru', hintTitle))
            : Promise.resolve([]),
          needsGeneralFill
            ? (async () => {
                const mSlug = await resolveMangaKatanaMatchForDex(id, hintTitle);
                if (!mSlug) return { mkSlug: null, chapters: [] };
                let mDetail = cache.get(`mk:manga:${mSlug}`);
                if (!mDetail) {
                  const mRes = await Promise.race([
                    mangakatana.getMangaKatanaDetail(mSlug),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('MangaKatana detail timeout')), 6500))
                  ]);
                  mDetail = mRes?.data || null;
                  if (mDetail) cache.set(`mk:manga:${mSlug}`, mDetail, 900);
                }
                return { mkSlug: mSlug, chapters: mDetail?.chapters || [] };
              })()
            : Promise.resolve({ mkSlug: null, chapters: [] }),
          wantsIndoFill && !providers.isCircuitOpen('v7.kiryuu.to')
            ? fetchProviderDetailCached('kiryuu', () => resolveNewProviderMatchForDex(id, 'kiryuu', hintTitle))
            : Promise.resolve([]),
          needsGeneralFill && !providers.isCircuitOpen('weebcentral.com')
            ? fetchProviderDetailCached('weebcentral', () => resolveNewProviderMatchForDex(id, 'weebcentral', hintTitle))
            : Promise.resolve([]),
          wantsJpFill && !providers.isCircuitOpen('rawkuma.net')
            ? fetchProviderDetailCached('rawkuma', () => resolveNewProviderMatchForDex(id, 'rawkuma', hintTitle))
            : Promise.resolve([]),
          wantsIndoFill && !providers.isCircuitOpen('komikcast.bz')
            ? fetchProviderDetailCached('komikcast', () => resolveNewProviderMatchForDex(id, 'komikcast', hintTitle))
            : Promise.resolve([]),
          needsGeneralFill && !providers.isCircuitOpen('asurascans.com')
            ? fetchProviderDetailCached('asura', () => resolveNewProviderMatchForDex(id, 'asura', hintTitle))
            : Promise.resolve([]),
          (wantsIndoFill || needsGeneralFill) && !providers.isCircuitOpen('api.comick.io')
            ? fetchProviderDetailCached('comick', () => resolveNewProviderMatchForDex(id, 'comick', hintTitle))
            : Promise.resolve([]),
          wantsJpFill && !providers.isCircuitOpen('old.klz9.com')
            ? fetchProviderDetailCached('klz9', () => resolveNewProviderMatchForDex(id, 'klz9', hintTitle))
            : Promise.resolve([])
        ]);

        const pillChapters = pillTask.status === 'fulfilled' ? (pillTask.value?.chapters || []) : [];
        matchedPillId = pillTask.status === 'fulfilled' ? pillTask.value?.pillId : null;

        const komikuChapters = komikuTask.status === 'fulfilled' ? (komikuTask.value?.chapters || []) : [];
        matchedKomikuSlug = komikuTask.status === 'fulfilled' ? komikuTask.value?.komikuSlug : null;

        const shinigamiChapters = shinigamiTask.status === 'fulfilled' ? (shinigamiTask.value || []) : [];
        const ikiruChapters = ikiruTask.status === 'fulfilled' ? (ikiruTask.value || []) : [];

        const mkChapters = mkTask.status === 'fulfilled' ? (mkTask.value?.chapters || []) : [];
        matchedMkSlug = mkTask.status === 'fulfilled' ? mkTask.value?.mkSlug : null;

        const kiryuuChapters = kiryuuTask.status === 'fulfilled' ? (kiryuuTask.value || []) : [];
        const wcChapters = wcTask.status === 'fulfilled' ? (wcTask.value || []) : [];
        const rawkumaChapters = rawkumaTask.status === 'fulfilled' ? (rawkumaTask.value || []) : [];
        const komikcastChapters = komikcastTask.status === 'fulfilled' ? (komikcastTask.value || []) : [];
        const asuraChapters = asuraTask.status === 'fulfilled' ? (asuraTask.value || []) : [];
        const comickChapters = comickTask.status === 'fulfilled' ? (comickTask.value || []) : [];
        const klz9Chapters = klz9Task.status === 'fulfilled' ? (klz9Task.value || []) : [];

        if (
          pillChapters.length > 0 ||
          komikuChapters.length > 0 ||
          shinigamiChapters.length > 0 ||
          ikiruChapters.length > 0 ||
          mkChapters.length > 0 ||
          kiryuuChapters.length > 0 ||
          wcChapters.length > 0 ||
          rawkumaChapters.length > 0 ||
          komikcastChapters.length > 0 ||
          asuraChapters.length > 0 ||
          comickChapters.length > 0 ||
          klz9Chapters.length > 0
        ) {
          const merged = mergeHybridChapters(chapters, pillChapters, order, komikuChapters, mkChapters, {
            shinigamiChapters,
            ikiruChapters,
            kiryuuChapters,
            wcChapters,
            rawkumaChapters,
            komikcastChapters,
            asuraChapters,
            comickChapters,
            klz9Chapters
          });
          chapters = merged.chapters;
          addedFromPill = merged.addedFromPill;
          addedFromKomiku = merged.addedFromKomiku;
          addedFromShinigami = merged.addedFromShinigami;
          addedFromIkiru = merged.addedFromIkiru;
          addedFromMk = merged.addedFromMk;
          addedFromKiryuu = merged.addedFromKiryuu;
          addedFromWc = merged.addedFromWc;
          addedFromRawkuma = merged.addedFromRawkuma;
          addedFromKomikcast = merged.addedFromKomikcast;
          addedFromAsura = merged.addedFromAsura;
          addedFromComick = merged.addedFromComick;
          addedFromKlz9 = merged.addedFromKlz9;
          hybridMerged = (
            addedFromPill +
            addedFromKomiku +
            addedFromShinigami +
            addedFromIkiru +
            addedFromMk +
            addedFromKiryuu +
            addedFromWc +
            addedFromRawkuma +
            addedFromKomikcast +
            addedFromAsura +
            addedFromComick +
            addedFromKlz9
          ) > 0;
        }
      }

      const resObj = {
        chapters,
        hybridMerged,
        addedFromPill,
        addedFromKomiku,
        addedFromShinigami,
        addedFromIkiru,
        addedFromMk,
        addedFromKiryuu,
        addedFromWc,
        addedFromRawkuma,
        addedFromKomikcast,
        addedFromAsura,
        addedFromComick,
        addedFromKlz9,
        pillId: matchedPillId,
        komikuSlug: matchedKomikuSlug,
        mkSlug: matchedMkSlug
      };
      cache.set(cacheKey, resObj, 1200); // 20 min
      return resObj;
    });

    setEdgeCache(res, 180, 600, 1200);
    res.json({
      success: true,
      data: payload.chapters,
      total: payload.chapters.length,
      hybridMerged: payload.hybridMerged,
      addedFromPill: payload.addedFromPill,
      addedFromKomiku: payload.addedFromKomiku || 0,
      addedFromShinigami: payload.addedFromShinigami || 0,
      addedFromIkiru: payload.addedFromIkiru || 0,
      addedFromMk: payload.addedFromMk || 0,
      addedFromKiryuu: payload.addedFromKiryuu || 0,
      addedFromWc: payload.addedFromWc || 0,
      addedFromRawkuma: payload.addedFromRawkuma || 0,
      addedFromKomikcast: payload.addedFromKomikcast || 0,
      addedFromAsura: payload.addedFromAsura || 0,
      addedFromComick: payload.addedFromComick || 0,
      addedFromKlz9: payload.addedFromKlz9 || 0,
      pillId: payload.pillId,
      komikuSlug: payload.komikuSlug || null,
      mkSlug: payload.mkSlug || null,
      source: payload.hybridMerged ? 'hybrid' : 'api'
    });
  } catch (err) {
    console.error('Chapters feed error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6b. Smart Reader Auto-Fallback Chapter Resolver (MangaDex failure -> MangaPill exact chapter)
app.get('/api/hybrid/fallback-chapter', async (req, res) => {
  const { mangaId = '', mangaTitle = '', chapter = '' } = req.query;
  const cleanTitle = String(mangaTitle || '').trim();
  const targetChKey = chapterNumberKey(chapter);

  if ((!mangaId && !cleanTitle) || !chapter) {
    return res.status(400).json({ success: false, error: 'Parameter mangaTitle/mangaId dan chapter diperlukan.' });
  }

  const fbCacheKey = `hybrid_fb_${mangaId || cleanTitle.toLowerCase()}_${targetChKey}`;
  const cached = cache.get(fbCacheKey);
  if (cached) {
    setEdgeCache(res, 300, 1800, 3600);
    return res.json({ success: true, data: cached, source: 'mangapill-fallback-cache' });
  }

  try {
    // 1. Try MangaPill fallback first
    let pillId = mangaId ? await resolveMangaPillMatchForDex(String(mangaId), cleanTitle) : null;
    if (!pillId && cleanTitle) {
      const searchRes = await mangapill.searchMangaPill(cleanTitle, 1).catch(() => null);
      const matched = findBestMangaPillMatch({ title: cleanTitle, altTitles: [] }, searchRes?.data || []);
      pillId = matched?.pillId || null;
    }

    if (pillId) {
      let pillDetail = cache.get(`pill:manga:${pillId}`);
      if (!pillDetail) {
        const detailRes = await mangapill.getMangaPillDetail(pillId).catch(() => null);
        pillDetail = detailRes?.data;
        if (pillDetail) cache.set(`pill:manga:${pillId}`, pillDetail, 900);
      }

      const matchedCh = (pillDetail?.chapters || []).find(
        (c) => chapterNumberKey(c.chapter) === targetChKey
      );
      if (matchedCh) {
        const cleanChId = String(matchedCh.id).replace(/^pill-/, '');
        let chPages = cache.get(`pill:chapter:${cleanChId}`);
        if (!chPages) {
          const chRes = await mangapill.getMangaPillChapter(cleanChId, matchedCh.slug || '').catch(() => null);
          chPages = chRes?.data;
          if (chPages) cache.set(`pill:chapter:${cleanChId}`, chPages, 1800);
        }

        if (chPages && chPages.pages && chPages.pages.length > 0) {
          cache.set(fbCacheKey, chPages, 1800);
          setEdgeCache(res, 300, 1800, 3600);
          return res.json({ success: true, data: chPages, source: 'mangapill-fallback' });
        }
      }
    }

    // 2. Try MangaKatana Manhwa/Manga archive fallback
    let mkSlug = mangaId ? await resolveMangaKatanaMatchForDex(String(mangaId), cleanTitle) : null;
    if (!mkSlug && cleanTitle) {
      const mkSearch = await mangakatana.searchMangaKatana(cleanTitle, 1).catch(() => null);
      const matched = findBestMangaKatanaMatch({ title: cleanTitle, altTitles: [] }, mkSearch?.data || []);
      mkSlug = matched?.mkSlug || null;
    }

    if (mkSlug) {
      let mkDetail = cache.get(`mk:manga:${mkSlug}`);
      if (!mkDetail) {
        const detailRes = await mangakatana.getMangaKatanaDetail(mkSlug).catch(() => null);
        mkDetail = detailRes?.data;
        if (mkDetail) cache.set(`mk:manga:${mkSlug}`, mkDetail, 900);
      }

      const matchedMkCh = (mkDetail?.chapters || []).find(
        (c) => chapterNumberKey(c.chapter) === targetChKey
      );
      if (matchedMkCh) {
        const cleanMkId = String(matchedMkCh.id).replace(/^mk-/, '');
        let mkPages = cache.get(`mk:chapter:${cleanMkId}`);
        if (!mkPages) {
          const mkRes = await mangakatana.getMangaKatanaChapter(cleanMkId).catch(() => null);
          mkPages = mkRes?.data;
          if (mkPages) cache.set(`mk:chapter:${cleanMkId}`, mkPages, 1800);
        }

        if (mkPages && mkPages.pages && mkPages.pages.length > 0) {
          cache.set(fbCacheKey, mkPages, 1800);
          setEdgeCache(res, 300, 1800, 3600);
          return res.json({ success: true, data: mkPages, source: 'mangakatana-fallback' });
        }
      }
    }

    // 3. Try Komiku Bahasa Indonesia fallback if MangaPill & MangaKatana missed
    let komikuSlug = mangaId ? await resolveKomikuMatchForDex(String(mangaId), cleanTitle) : null;
    if (!komikuSlug && cleanTitle) {
      const kSearch = await komiku.searchKomiku(cleanTitle, 1).catch(() => null);
      const matched = findBestKomikuMatch({ title: cleanTitle, altTitles: [] }, kSearch?.data || []);
      komikuSlug = matched?.komikuSlug || null;
    }

    if (komikuSlug) {
      let kDetail = cache.get(`komiku:manga:${komikuSlug}`);
      if (!kDetail) {
        const detailRes = await komiku.getKomikuDetail(komikuSlug).catch(() => null);
        kDetail = detailRes?.data;
        if (kDetail) cache.set(`komiku:manga:${komikuSlug}`, kDetail, 900);
      }

      const matchedKCh = (kDetail?.chapters || []).find(
        (c) => chapterNumberKey(c.chapter) === targetChKey
      );
      if (matchedKCh) {
        const cleanKCh = String(matchedKCh.id).replace(/^komiku-/, '');
        let kPages = cache.get(`komiku:chapter:${cleanKCh}`);
        if (!kPages) {
          const kRes = await komiku.getKomikuChapter(cleanKCh).catch(() => null);
          kPages = kRes?.data;
          if (kPages) cache.set(`komiku:chapter:${cleanKCh}`, kPages, 1800);
        }

        if (kPages && kPages.pages && kPages.pages.length > 0) {
          cache.set(fbCacheKey, kPages, 1800);
          setEdgeCache(res, 300, 1800, 3600);
          return res.json({ success: true, data: kPages, source: 'komiku-fallback' });
        }
      }
    }

    return res.status(404).json({ success: false, error: `Chapter ${chapter} belum tersedia di server cadangan.` });
  } catch (err) {
    console.error('Hybrid fallback chapter error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 7. Chapter Pages (MangaDex @ Home)
app.get('/api/chapter/:id', async (req, res) => {
  const { id } = req.params;
  const cacheKey = `chapter_pages_${id}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 60, 300, 600);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    // Fetch chapter metadata and @Home image server in parallel to halve chapter load latency
    const [metaRes, atHomeRes] = await Promise.all([
      resilientFetch(`${MANGADEX_API}/chapter/${id}?includes[]=manga`),
      resilientFetch(`${MANGADEX_API}/at-home/server/${id}?forcePort443=true`).catch(() => null)
    ]);
    const chapterMeta = metaRes.data?.attributes || {};
    const mangaRel = (metaRes.data?.relationships || []).find((r) => r.type === 'manga');
    const mangaId = mangaRel?.id;

    if (chapterMeta.externalUrl && (!chapterMeta.pages || chapterMeta.pages === 0)) {
      return res.status(400).json({
        success: false,
        error: `Chapter ini dihosting di platform eksternal (${chapterMeta.externalUrl})`,
        externalUrl: chapterMeta.externalUrl
      });
    }

    const atHomeData = atHomeRes || await resilientFetch(`${MANGADEX_API}/at-home/server/${id}?forcePort443=true`);
    const baseUrl = atHomeData.baseUrl;
    const hash = atHomeData.chapter?.hash;
    const pageFiles = atHomeData.chapter?.data || [];
    const dataSaverFiles = atHomeData.chapter?.dataSaver || [];

    if (!pageFiles || pageFiles.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Tidak ada halaman gambar yang ditemukan untuk chapter ini.'
      });
    }

    // Construct direct URLs & backend proxy fallbacks
    const pages = pageFiles.map((file, idx) => {
      const directUrl = `${baseUrl}/data/${hash}/${file}`;
      const dataSaverUrl = dataSaverFiles[idx] ? `${baseUrl}/data-saver/${hash}/${dataSaverFiles[idx]}` : directUrl;
      const proxyUrl = `/api/proxy/image?url=${encodeURIComponent(directUrl)}`;
      const proxyDataSaverUrl = `/api/proxy/image?url=${encodeURIComponent(dataSaverUrl)}`;

      return {
        page: idx + 1,
        directUrl,
        dataSaverUrl,
        proxyUrl,
        proxyDataSaverUrl
      };
    });

    const payload = {
      id,
      mangaId,
      chapter: chapterMeta.chapter || '0',
      volume: chapterMeta.volume || null,
      title: chapterMeta.title || '',
      language: chapterMeta.translatedLanguage,
      pages,
      totalPages: pages.length
    };

    // MangaDex @ Home tokens last ~15-20 min, cache for 12 min in memory & 5 min on edge
    cache.set(cacheKey, payload, 720);
    setEdgeCache(res, 60, 300, 600);
    res.json({ success: true, data: payload, source: 'api' });
  } catch (err) {
    console.error('Chapter pages error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// MangaPill Provider Endpoints (Complete Manga Archives)
// ----------------------------------------------------
app.get('/api/mangapill/search', async (req, res) => {
  const q = req.query.q || '';
  if (!q.trim()) {
    return res.json({ success: true, data: [], total: 0, source: 'mangapill' });
  }

  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const cacheKey = `pill:search:${q.trim().toLowerCase()}:${page}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await mangapill.searchMangaPill(q, page);
    cache.set(cacheKey, result.data, 900); // 15 mins cache
    setEdgeCache(res, 180, 600, 1200);
    res.json(result);
  } catch (err) {
    console.error('MangaPill search error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get(['/api/mangapill/manga/:id', '/api/mangapill/manga/:id/:slug'], async (req, res) => {
  const { id, slug } = req.params;
  const cleanId = String(id).replace(/^pill-/, '');
  const cacheKey = `pill:manga:${cleanId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await mangapill.getMangaPillDetail(cleanId, slug || '');
    cache.set(cacheKey, result.data, 900);
    setEdgeCache(res, 180, 600, 1200);
    res.json(result);
  } catch (err) {
    console.error('MangaPill detail error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get(['/api/mangapill/chapter/:chapterId', '/api/mangapill/chapter/:chapterId/:slug'], async (req, res) => {
  const { chapterId, slug } = req.params;
  const cleanChId = String(chapterId).replace(/^pill-/, '');
  const cacheKey = `pill:chapter:${cleanChId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 300, 1800, 3600);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await mangapill.getMangaPillChapter(cleanChId, slug || '');
    cache.set(cacheKey, result.data, 1800); // 30 mins cache
    setEdgeCache(res, 300, 1800, 3600);
    res.json(result);
  } catch (err) {
    console.error('MangaPill chapter error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// Komiku Provider Endpoints (Complete Manhwa/Manhua/Manga Sub Indo)
// ----------------------------------------------------
app.get('/api/komiku/search', async (req, res) => {
  const q = req.query.q || '';
  if (!q.trim()) {
    return res.json({ success: true, data: [], total: 0, source: 'komiku' });
  }

  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const cacheKey = `komiku:search:${q.trim().toLowerCase()}:${page}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await komiku.searchKomiku(q, page);
    cache.set(cacheKey, result.data, 900);
    setEdgeCache(res, 180, 600, 1200);
    res.json(result);
  } catch (err) {
    console.error('Komiku search error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/komiku/manga/:slug', async (req, res) => {
  const cleanSlug = String(req.params.slug || '').replace(/^komiku-/, '');
  if (!cleanSlug) {
    return res.status(400).json({ success: false, error: 'Slug Komiku tidak valid.' });
  }

  const cacheKey = `komiku:manga:${cleanSlug}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await komiku.getKomikuDetail(cleanSlug);
    cache.set(cacheKey, result.data, 900);
    setEdgeCache(res, 180, 600, 1200);
    res.json(result);
  } catch (err) {
    console.error('Komiku detail error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/komiku/chapter/:chapterSlug', async (req, res) => {
  const cleanChSlug = String(req.params.chapterSlug || '').replace(/^komiku-/, '');
  if (!cleanChSlug) {
    return res.status(400).json({ success: false, error: 'Slug chapter Komiku tidak valid.' });
  }

  const cacheKey = `komiku:chapter:${cleanChSlug}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 300, 1800, 3600);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await komiku.getKomikuChapter(cleanChSlug);
    cache.set(cacheKey, result.data, 1800);
    setEdgeCache(res, 300, 1800, 3600);
    res.json(result);
  } catch (err) {
    console.error('Komiku chapter error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// MangaKatana Provider Endpoints (Complete Manhwa/Manhua/Manga Archive)
// ----------------------------------------------------
app.get('/api/mangakatana/search', async (req, res) => {
  const q = req.query.q || '';
  if (!q.trim()) {
    return res.json({ success: true, data: [], total: 0, source: 'mangakatana' });
  }

  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const cacheKey = `mk:search:${q.trim().toLowerCase()}:${page}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await mangakatana.searchMangaKatana(q, page);
    cache.set(cacheKey, result.data, 900);
    setEdgeCache(res, 180, 600, 1200);
    res.json(result);
  } catch (err) {
    console.error('MangaKatana search error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/mangakatana/manga/:slug', async (req, res) => {
  const cleanSlug = String(req.params.slug || '').replace(/^mk-/, '');
  if (!cleanSlug) {
    return res.status(400).json({ success: false, error: 'Slug MangaKatana tidak valid.' });
  }

  const cacheKey = `mk:manga:${cleanSlug}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 600, 1200);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await mangakatana.getMangaKatanaDetail(cleanSlug);
    cache.set(cacheKey, result.data, 900);
    setEdgeCache(res, 180, 600, 1200);
    res.json(result);
  } catch (err) {
    console.error('MangaKatana detail error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/mangakatana/chapter/:compoundId', async (req, res) => {
  const cleanId = String(req.params.compoundId || '').replace(/^mk-/, '');
  if (!cleanId) {
    return res.status(400).json({ success: false, error: 'ID chapter MangaKatana tidak valid.' });
  }

  const cacheKey = `mk:chapter:${cleanId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 300, 1800, 3600);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const result = await mangakatana.getMangaKatanaChapter(cleanId);
    cache.set(cacheKey, result.data, 1800);
    setEdgeCache(res, 300, 1800, 3600);
    res.json(result);
  } catch (err) {
    console.error('MangaKatana chapter error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// Unified Multi-Language Provider Endpoints (ID, EN, JP Raw)
// ----------------------------------------------------
app.get('/api/providers', (req, res) => {
  const lang = typeof req.query.lang === 'string' ? req.query.lang.trim() : '';
  const list = providers.listProviders(lang);
  setEdgeCache(res, 300, 1800, 3600);
  res.json({
    success: true,
    data: list,
    total: list.length
  });
});

app.get('/api/providers/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const lang = typeof req.query.lang === 'string' ? req.query.lang.trim().toLowerCase() : '';
  const sources = typeof req.query.sources === 'string' ? req.query.sources.trim().toLowerCase() : '';

  if (!q) {
    return res.json({ success: true, data: [], total: 0, providersQueried: [], providerErrors: {} });
  }

  const cleanQ = q.replace(/<[^>]*>/g, '').replace(/[<>"'&]/g, '').trim();
  if (!cleanQ) {
    return res.json({ success: true, data: [], total: 0, source: 'sanitized' });
  }

  const cacheKey = `provider:search:${cleanQ.toLowerCase()}:${lang}:${sources}:${page}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 900, 1800);
    return res.json({ success: true, ...cached, cached: true });
  }

  try {
    const payload = await coalesce(cacheKey, async () => {
      const out = await providers.searchMultiProviders(cleanQ, { page, lang, sources });
      const resObj = {
        data: out.results,
        total: out.results.length,
        providersQueried: out.providersQueried,
        providerErrors: out.providerErrors
      };
      cache.set(cacheKey, resObj, 900); // 15 min
      return resObj;
    });

    setEdgeCache(res, 180, 900, 1800);
    res.json({ success: true, ...payload });
  } catch (err) {
    console.error('Multi-provider search error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/providers/:source/search', async (req, res) => {
  const { source } = req.params;
  const meta = providers.getProviderMeta(source);
  if (!meta) {
    return res.status(404).json({ success: false, error: `Provider '${source}' tidak ditemukan.` });
  }

  const q = String(req.query.q || '').trim();
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  if (!q) {
    return res.json({ success: true, data: [], total: 0, source: meta.key, language: meta.language });
  }

  const cacheKey = `provider:single_search:${meta.key}:${q.toLowerCase()}:${page}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 180, 900, 1800);
    return res.json({ success: true, data: cached, total: cached.length, source: meta.key, language: meta.language, cached: true });
  }

  try {
    const out = await coalesce(cacheKey, async () => {
      const resMulti = await providers.searchMultiProviders(q, { page, sources: [meta.key] });
      cache.set(cacheKey, resMulti.results, 900); // 15 min
      return resMulti.results;
    });

    setEdgeCache(res, 180, 900, 1800);
    res.json({ success: true, data: out, total: out.length, source: meta.key, language: meta.language });
  } catch (err) {
    console.error(`Provider ${meta.key} search error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/providers/:source/detail/:id', async (req, res) => {
  const { source, id } = req.params;
  const meta = providers.getProviderMeta(source);
  if (!meta) {
    return res.status(404).json({ success: false, error: `Provider '${source}' tidak ditemukan.` });
  }

  const lang = typeof req.query.lang === 'string' ? req.query.lang.trim().toLowerCase() : '';
  const cacheKey = `provider:detail:${meta.key}:${id}:${lang}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 300, 1200, 2400);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const detail = await coalesce(cacheKey, async () => {
      const d = await providers.getProviderDetail(meta.key, id, { lang });
      cache.set(cacheKey, d, 1200); // 20 min
      cache.set(`provider:detail:${meta.key}:${id}`, d, 1200);
      return d;
    });

    setEdgeCache(res, 300, 1200, 2400);
    res.json({ success: true, data: detail, source: meta.key });
  } catch (err) {
    console.error(`Provider ${meta.key} detail error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/providers/:source/chapter/:chapterId', async (req, res) => {
  const { source, chapterId } = req.params;
  const meta = providers.getProviderMeta(source);
  if (!meta) {
    return res.status(404).json({ success: false, error: `Provider '${source}' tidak ditemukan.` });
  }

  const cacheKey = `provider:chapter:${meta.key}:${chapterId}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    setEdgeCache(res, 300, 1800, 3600);
    return res.json({ success: true, data: cached, source: 'cache' });
  }

  try {
    const chData = await coalesce(cacheKey, async () => {
      const c = await providers.getProviderChapterImages(meta.key, chapterId);
      cache.set(cacheKey, c, 1800); // 30 min
      return c;
    });

    setEdgeCache(res, 300, 1800, 3600);
    res.json({ success: true, data: chData, source: meta.key });
  } catch (err) {
    console.error(`Provider ${meta.key} chapter error:`, err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Resilient Image Proxy (Bypasses CORS, Adblocker, & Referer restrictions with strict SSRF guard & streaming)
const PROXY_ALLOWED_HOSTS = [
  'mangadex.org',
  'mangadex.network',
  'uploads.mangadex.org',
  'placehold.co',
  'mangapill.com',
  'cdn.readdetectiveconan.com',
  'readdetectiveconan.com',
  'komiku.org',
  'img.komiku.org',
  'thumbnail.komiku.org',
  'komiku.id',
  'komiku.co.id',
  'mangaku.top',
  'mangakatana.com',
  'kiryuu.to',
  'kiryuu.io',
  'kiryuu.id',
  'kiryuu.co',
  'komikcast.bz',
  'komikcast.lol',
  'komikcast.cz',
  'komikcast.site',
  'komikcast.com',
  'shinigami.id',
  'shinigami.ae',
  'shinigami.asia',
  'shinigami.gg',
  'shinigami.io',
  'shinigami.mx',
  'shngm.io',
  'ikiru.wtf',
  'ikiru.id',
  'ikiru.app',
  'wp.com',
  'comick.io',
  'comick.fun',
  'comick.pictures',
  'weebcentral.com',
  'compsci88.com',
  'planeptune.us',
  'lowee.us',
  'asurascans.com',
  'asuracomic.net',
  'asuratoon.com',
  'rawkuma.net',
  'rawkuma.com',
  'klz9.com',
  'klmanga.com',
  'klimv1.com',
  'klimv1.xyz',
  'jfimv2.xyz',
  's4.anilist.co',
  'img.anili.st',
  'media.kitsu.app',
  'media.kitsu.io',
  'cdn.myanimelist.net'
];

function isPrivateOrLoopbackHost(host) {
  const hostname = String(host || '').toLowerCase();
  return (
    hostname === 'localhost' ||
    hostname === '0.0.0.0' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost') ||
    /^10\./.test(hostname) ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^169\.254\./.test(hostname)
  );
}

function isAllowedProxyHost(host) {
  const hostname = String(host || '').toLowerCase();
  return PROXY_ALLOWED_HOSTS.some((h) => hostname === h || hostname.endsWith('.' + h));
}

function resolveDefaultReferer(hostname) {
  if (hostname.includes('readdetectiveconan.com') || hostname.includes('mangapill.com')) return 'https://mangapill.com/';
  if (
    hostname === 'komiku.org' ||
    hostname.endsWith('.komiku.org') ||
    hostname === 'komiku.id' ||
    hostname.endsWith('.komiku.id') ||
    hostname === 'komiku.co.id' ||
    hostname.endsWith('.komiku.co.id') ||
    hostname === 'mangaku.top' ||
    hostname.endsWith('.mangaku.top')
  ) return 'https://komiku.org/';
  if (hostname === 'mangakatana.com' || hostname.endsWith('.mangakatana.com')) return 'https://mangakatana.com/';
  if (hostname.includes('weebcentral.com') || hostname.includes('compsci88.com') || hostname.includes('planeptune.us') || hostname.includes('lowee.us')) return 'https://weebcentral.com/';
  if (hostname.includes('kiryuu.')) return 'https://v7.kiryuu.to/';
  if (hostname.includes('komikcast.')) return 'https://komikcast.bz/';
  if (hostname.includes('shinigami.') || hostname.includes('shngm.io')) return 'https://s1.shinigami.mx/';
  if (hostname.includes('ikiru.')) return 'https://v1.ikiru.wtf/';
  if (hostname.includes('comick.')) return 'https://comick.io/';
  if (hostname.includes('asura')) return 'https://asurascans.com/';
  if (hostname.includes('rawkuma.')) return 'https://rawkuma.net/';
  if (hostname.includes('klz9.') || hostname.includes('klmanga.') || hostname.includes('klimv1.') || hostname.includes('jfimv2.')) return 'https://old.klz9.com/';
  return null;
}

const MAX_PROXY_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB cap per image stream

function validateProxyTargetUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, reason: 'Format URL tidak valid' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 403, reason: 'Protokol tidak diizinkan' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(hostname)) {
    return { ok: false, status: 403, reason: 'Akses ke jaringan lokal atau privat dilarang' };
  }

  if (!isAllowedProxyHost(hostname)) {
    return { ok: false, status: 403, reason: 'Domain tidak diizinkan' };
  }

  return { ok: true, parsed, hostname };
}

async function fetchImageWithSafeRedirects(initialUrl, headers, maxHops = 3) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= maxHops; hop++) {
    const check = validateProxyTargetUrl(currentUrl);
    if (!check.ok) {
      const blockErr = new Error(check.reason || 'Domain/jaringan tidak diizinkan');
      blockErr.statusCode = check.status || 403;
      throw blockErr;
    }

    const res = await fetch(currentUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000)
    });

    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel?.().catch(() => {});
      const location = res.headers.get('location');
      if (!location || hop >= maxHops) {
        const redirErr = new Error('Redirect gambar tidak valid atau terlalu banyak redirect');
        redirErr.statusCode = 403;
        throw redirErr;
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        const badLocErr = new Error('URL tujuan redirect tidak valid');
        badLocErr.statusCode = 403;
        throw badLocErr;
      }
      const nextCheck = validateProxyTargetUrl(nextUrl);
      if (!nextCheck.ok) {
        const ssrfErr = new Error('Redirect ke domain/jaringan terlarang ditolak');
        ssrfErr.statusCode = 403;
        throw ssrfErr;
      }
      currentUrl = nextUrl;
      continue;
    }

    return { response: res, finalUrl: currentUrl, finalParsed: check.parsed };
  }

  const maxErr = new Error('Redirect melebihi batas maksimum');
  maxErr.statusCode = 403;
  throw maxErr;
}

app.locals.validateProxyTargetUrl = validateProxyTargetUrl;
app.locals.fetchImageWithSafeRedirects = fetchImageWithSafeRedirects;

app.get('/api/proxy/image', async (req, res) => {
  const imageUrl = req.query.url;
  if (!imageUrl || typeof imageUrl !== 'string') {
    return res.status(400).send('Image URL missing');
  }

  try {
    const urlCheck = validateProxyTargetUrl(imageUrl);
    if (!urlCheck.ok) {
      return res.status(urlCheck.status).send(urlCheck.reason);
    }
    const { parsed, hostname } = urlCheck;

    // 4. Validate optional dynamic Referer against same strict SSRF & host whitelist
    let dynamicReferer = null;
    if (req.query.referer && typeof req.query.referer === 'string') {
      let parsedRef;
      try {
        parsedRef = new URL(req.query.referer);
      } catch {
        return res.status(403).send('Format referer tidak valid');
      }
      const refHost = parsedRef.hostname.toLowerCase();
      if (
        (parsedRef.protocol !== 'http:' && parsedRef.protocol !== 'https:') ||
        isPrivateOrLoopbackHost(refHost) ||
        !isAllowedProxyHost(refHost)
      ) {
        return res.status(403).send('Referer tidak diizinkan');
      }
      dynamicReferer = `${parsedRef.origin}/`;
    }

    const effectiveReferer = dynamicReferer || resolveDefaultReferer(hostname);
    const isMangaDex = hostname === 'mangadex.org' || hostname.endsWith('.mangadex.org') || hostname.endsWith('.mangadex.network');
    const proxyHeaders = {
      'User-Agent': isMangaDex
        ? USER_AGENT
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
    };
    if (effectiveReferer) {
      proxyHeaders.Referer = effectiveReferer;
    }

    let { response } = await fetchImageWithSafeRedirects(imageUrl, proxyHeaders);

    if (!response.ok && hostname === 'uploads.mangadex.org' && /\.(256|512)\.jpg$/i.test(parsed.pathname)) {
      const fullResUrl = imageUrl.replace(/\.(256|512)\.jpg$/i, '');
      const fullRes = await fetchImageWithSafeRedirects(fullResUrl, proxyHeaders);
      response = fullRes.response;
    }

    if (!response.ok) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(response.status).send(`Failed to fetch image: ${response.statusText}`);
    }

    const announcedBytes = Number(response.headers.get('content-length') || '0');
    if (announcedBytes > MAX_PROXY_IMAGE_BYTES) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(413).send('Ukuran gambar melebihi batas maksimum (20MB)');
    }

    let contentType = response.headers.get('content-type') || 'image/jpeg';
    if (/^(text\/html|application\/javascript|text\/javascript|image\/svg\+xml)/i.test(contentType)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(415).send('Tipe konten bukan gambar yang diizinkan');
    }
    if (/^application\/octet-stream/i.test(contentType)) {
      if (/\.png(\?|$)/i.test(parsed.pathname)) contentType = 'image/png';
      else if (/\.webp(\?|$)/i.test(parsed.pathname)) contentType = 'image/webp';
      else contentType = 'image/jpeg';
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');

    // 5. Memory-safe & size-capped streaming directly to client
    if (response.body) {
      const stream = Readable.fromWeb(response.body);
      let bytesTransferred = 0;
      stream.on('data', (chunk) => {
        bytesTransferred += chunk.length;
        if (bytesTransferred > MAX_PROXY_IMAGE_BYTES) {
          stream.destroy(new Error('Image stream exceeded 20MB cap'));
          if (!res.headersSent) {
            res.status(413).send('Ukuran gambar melebihi batas maksimum (20MB)');
          } else {
            res.destroy();
          }
        }
      });
      stream.on('error', (err) => {
        console.warn('[Image Proxy Stream Error]:', err.message);
        if (!res.headersSent) res.status(500).send('Streaming error');
      });
      stream.pipe(res);
    } else {
      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_PROXY_IMAGE_BYTES) {
        return res.status(413).send('Ukuran gambar melebihi batas maksimum (20MB)');
      }
      res.send(Buffer.from(arrayBuffer));
    }
  } catch (err) {
    console.error('Image proxy error:', err.message);
    const errStatus = err.statusCode === 403 || err.statusCode === 413 ? err.statusCode : 500;
    if (!res.headersSent) res.status(errStatus).send(errStatus === 500 ? 'Image proxy error' : err.message);
  }
});

// Fallback SPA route (Express 5 compatible)
app.use((req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`=================================================`);
    console.log(`🚀 MangaFlow Online Server is running on port ${PORT}`);
    console.log(`📡 Rate limiter: Non-blocking token-bucket active (max 8 req/s)`);
    console.log(`🛡️ Resilience layer & TTL In-Memory Cache active`);
    console.log(`🖼️ Image proxy & Data-saver fallback ready`);
    console.log(`🌐 Open http://localhost:${PORT}`);
    console.log(`=================================================`);
  });
}

module.exports = app;
