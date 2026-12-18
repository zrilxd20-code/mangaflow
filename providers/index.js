// ===================================================
// Multi-Language Modular Provider Registry (MangaFlow v2.8.1)
// Unites ID (Komiku, Shinigami, Ikiru, Kiryuu, Komikcast), EN (ComicK, WeebCentral, Asura), JP (Rawkuma, Klz9)
// ===================================================

const ThemesiaScraper = require('./base/ThemesiaScraper');
const { THEMESIA_PROVIDERS } = require('./base/themesiaConfig');
const {
  buildProxyUrl,
  inferComicType,
  normalizeLangCode,
  getHostCircuitKey,
  isCircuitOpen,
  recordUpstreamFailure,
  recordUpstreamSuccess,
  getCircuitStatus,
  resetAllCircuits
} = require('./base/providerUtils');

const komiku = require('./komiku');
const shinigami = require('./shinigami');
const ikiru = require('./ikiru');
const comick = require('./comick');
const weebcentral = require('./weebcentral');
const klz9 = require('./klz9');

const kiryuu = new ThemesiaScraper(THEMESIA_PROVIDERS.kiryuu);
const komikcast = new ThemesiaScraper(THEMESIA_PROVIDERS.komikcast);
const asura = new ThemesiaScraper(THEMESIA_PROVIDERS.asura);
const rawkuma = new ThemesiaScraper(THEMESIA_PROVIDERS.rawkuma);

const PROVIDER_LIST = [
  komiku,
  shinigami,
  ikiru,
  kiryuu,
  komikcast,
  comick,
  weebcentral,
  asura,
  rawkuma,
  klz9
];

const PROVIDERS = Object.freeze(
  Object.fromEntries(
    PROVIDER_LIST.map((scraper) => [
      scraper.key,
      {
        key: scraper.key,
        name: scraper.name,
        language: scraper.language,
        supportedLanguages: Array.isArray(scraper.supportedLanguages)
          ? scraper.supportedLanguages
          : [scraper.language],
        baseUrl: scraper.baseUrl,
        prefix: scraper.prefix,
        scraper
      }
    ])
  )
);

const SOURCE_GROUP_LABELS = {
  komiku: 'Komiku • Sub Indo',
  shinigami: 'Shinigami ID • Sub Indo',
  ikiru: 'Ikiru ID • Sub Indo',
  kiryuu: 'Kiryuu • Sub Indo',
  komikcast: 'Komikcast • Sub Indo',
  comick: 'ComicK Multi-Lang',
  weebcentral: 'WeebCentral • EN HD',
  asura: 'Asura Scans • EN',
  rawkuma: 'Rawkuma • Raw JP',
  klz9: 'Klz9 • Raw JP'
};

function getProviderMeta(sourceKey) {
  const key = String(sourceKey || '').trim().toLowerCase();
  return PROVIDERS[key] || null;
}

function resolveProviderFromId(id) {
  const raw = String(id || '').trim();
  for (const meta of Object.values(PROVIDERS)) {
    if (raw.startsWith(meta.prefix)) {
      return meta;
    }
  }
  return null;
}

function listProviders(langFilter = '') {
  const cleanLang = normalizeLangCode(langFilter);
  const langList = cleanLang ? cleanLang.split(',').map((s) => normalizeLangCode(s)).filter(Boolean) : [];

  return Object.values(PROVIDERS)
    .filter((p) => {
      if (langList.length === 0 || langList.includes('all')) return true;
      return langList.some((l) => p.language === l || p.supportedLanguages.includes(l));
    })
    .map((p) => ({
      key: p.key,
      name: p.name,
      language: p.language,
      supportedLanguages: p.supportedLanguages,
      baseUrl: p.baseUrl,
      prefix: p.prefix
    }));
}

function normalizeSearchItem(rawItem, providerMeta) {
  const referer = `${providerMeta.baseUrl}/`;
  const language = normalizeLangCode(rawItem.language || providerMeta.language);
  const rawCover = rawItem.rawCover || '';
  let cover = rawItem.cover || '';
  if (!cover && rawCover) {
    cover = buildProxyUrl(rawCover, referer);
  }
  const fallbackCover = cover || `https://placehold.co/400x600/181a20/818cf8?text=${encodeURIComponent(String(rawItem.title || 'Manga').slice(0, 20))}`;
  const comicType = rawItem.comicType || inferComicType([rawItem.type || '', rawItem.title || '']);

  return {
    // Required Unified Schema fields
    id: rawItem.id,
    title: rawItem.title,
    cover: fallbackCover,
    latestChapter: rawItem.latestChapter ?? null,
    language,
    source: rawItem.source || providerMeta.key,
    // Frontend UI compatibility fields
    coverUrl: fallbackCover,
    coverUrlSmall: fallbackCover,
    rawCover: rawCover || fallbackCover,
    altTitles: Array.isArray(rawItem.altTitles) ? rawItem.altTitles : [],
    comicType,
    status: rawItem.status || 'ongoing',
    hasIndoSub: language === 'id',
    tags: [
      providerMeta.name,
      language.toUpperCase(),
      rawItem.type || (comicType === 'manhwa' ? 'Manhwa' : (comicType === 'manhua' ? 'Manhua' : 'Manga'))
    ].filter(Boolean)
  };
}

/**
 * Search across multiple providers in parallel using Promise.allSettled.
 * A single provider failure or timeout never crashes the search request.
 */
async function searchMultiProviders(query, options = {}) {
  const cleanQ = String(query || '').trim();
  if (!cleanQ) {
    return { results: [], providersQueried: [], providerErrors: {} };
  }

  const page = Math.max(1, parseInt(options.page || '1', 10) || 1);
  const timeoutMs = Math.max(1500, parseInt(options.timeoutMs || '6500', 10) || 6500);
  const registry = options.registry || PROVIDERS;

  const langList = options.lang
    ? String(options.lang)
        .split(',')
        .map((l) => normalizeLangCode(l))
        .filter((l) => l && l !== 'all')
    : [];

  const sourceList = Array.isArray(options.sources)
    ? options.sources.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : (typeof options.sources === 'string' && options.sources.trim()
        ? options.sources.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : []);

  const selected = Object.values(registry).filter((p) => {
    const matchesSource = sourceList.length === 0 || sourceList.includes(p.key);
    const matchesLang =
      langList.length === 0 ||
      langList.some((l) => p.language === l || (Array.isArray(p.supportedLanguages) && p.supportedLanguages.includes(l)));
    return matchesSource && matchesLang;
  });

  const preferredLang = langList.length === 1 ? langList[0] : '';
  const skipOpenCircuits = sourceList.length !== 1 && !options.registry;
  const results = [];
  const providerErrors = {};
  const activeProviders = [];

  for (const meta of selected) {
    if (skipOpenCircuits) {
      const hostKeys = [meta.baseUrl, meta.scraper && meta.scraper.apiBase]
        .filter(Boolean)
        .map((u) => getHostCircuitKey(u));
      if (hostKeys.some((hostKey) => hostKey && isCircuitOpen(hostKey))) {
        providerErrors[meta.key] = 'Circuit open (cooldown)';
        continue;
      }
    }
    activeProviders.push(meta);
  }

  const outcomes = await Promise.allSettled(
    activeProviders.map((meta) =>
      Promise.race([
        meta.scraper.search(cleanQ, page, { lang: preferredLang }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`${meta.name} timeout (${timeoutMs}ms)`)), timeoutMs)
        )
      ])
    )
  );

  outcomes.forEach((outcome, idx) => {
    const meta = activeProviders[idx];
    if (outcome.status === 'fulfilled' && Array.isArray(outcome.value)) {
      for (const item of outcome.value) {
        if (item && item.id && item.title) {
          results.push(normalizeSearchItem(item, meta));
        }
      }
    } else {
      providerErrors[meta.key] = outcome.status === 'rejected'
        ? (outcome.reason?.message || 'Unknown error')
        : 'Invalid response';
    }
  });

  // Prioritize requested language order when mixed: id / en / jp
  const langOrder = { id: 0, en: 1, jp: 2 };
  if (preferredLang) {
    results.sort((a, b) => {
      const aMatch = a.language === preferredLang ? 0 : 1;
      const bMatch = b.language === preferredLang ? 0 : 1;
      return aMatch - bMatch;
    });
  } else {
    results.sort((a, b) => (langOrder[a.language] ?? 3) - (langOrder[b.language] ?? 3));
  }

  return {
    results,
    providersQueried: selected.map((p) => p.key),
    providerErrors
  };
}

/**
 * Fetch detail & chapter list from a specific provider (by source key or prefixed ID).
 */
async function getProviderDetail(sourceOrId, rawId = '', options = {}) {
  let meta = getProviderMeta(sourceOrId);
  let targetId = rawId || sourceOrId;
  if (!meta) {
    meta = resolveProviderFromId(targetId);
  }
  if (!meta) {
    throw new Error(`Provider tidak dikenal untuk detail: ${sourceOrId}`);
  }

  const raw = await meta.scraper.getDetail(targetId, options);
  const referer = `${meta.baseUrl}/`;
  const language = normalizeLangCode(raw.language || meta.language);
  const cover = raw.cover || (raw.rawCover ? buildProxyUrl(raw.rawCover, referer) : '');
  const genres = Array.isArray(raw.genres) ? raw.genres : [];
  const comicType = raw.comicType || inferComicType([raw.title, ...genres]);
  const rawChapters = Array.isArray(raw.chapters) ? raw.chapters : [];

  const chapters = rawChapters.map((ch) => {
    const num = String(ch.number ?? ch.chapter ?? '0');
    const chLang = normalizeLangCode(ch.language || language);
    return {
      // Required Unified Schema chapter fields
      id: ch.id,
      number: num,
      title: ch.title || `Chapter ${num}`,
      date: ch.date ?? null,
      // Frontend compatibility aliases
      chapter: num,
      volume: null,
      publishAt: ch.date ?? null,
      language: chLang,
      source: meta.key,
      isExternal: false,
      externalUrl: null,
      group: SOURCE_GROUP_LABELS[meta.key] || meta.name
    };
  });

  return {
    // Required Unified Schema detail fields
    id: raw.id || targetId,
    title: raw.title || 'Unknown Title',
    altTitles: Array.isArray(raw.altTitles) ? raw.altTitles : [],
    synopsis: raw.synopsis || 'No synopsis available.',
    cover,
    status: raw.status || 'ongoing',
    year: raw.year ?? null,
    genres,
    language,
    source: meta.key,
    chapters,
    // Frontend UI compatibility fields
    description: raw.synopsis || 'No synopsis available.',
    coverUrl: cover,
    coverUrlSmall: cover,
    rawCover: raw.rawCover || cover,
    tags: genres,
    comicType,
    authors: Array.isArray(raw.authors) ? raw.authors : [],
    artists: Array.isArray(raw.artists) ? raw.artists : [],
    totalChapters: chapters.length
  };
}

/**
 * Fetch chapter image URLs + referer header from a specific provider.
 */
async function getProviderChapterImages(sourceOrId, rawChapterId = '') {
  let meta = getProviderMeta(sourceOrId);
  let targetChId = rawChapterId || sourceOrId;
  if (!meta) {
    meta = resolveProviderFromId(targetChId);
  }
  if (!meta) {
    throw new Error(`Provider tidak dikenal untuk chapter: ${sourceOrId}`);
  }

  const raw = await meta.scraper.getChapterImages(targetChId);
  const referer = raw.referer || `${meta.baseUrl}/`;
  const images = Array.isArray(raw.images) ? raw.images : [];
  const language = normalizeLangCode(raw.language || meta.language);

  const pages = images.map((imgUrl, idx) => {
    const proxyUrl = buildProxyUrl(imgUrl, referer);
    return {
      page: idx + 1,
      directUrl: proxyUrl,
      dataSaverUrl: proxyUrl,
      proxyUrl,
      proxyDataSaverUrl: proxyUrl
    };
  });

  return {
    id: String(targetChId).startsWith(meta.prefix) ? targetChId : `${meta.prefix}${targetChId}`,
    chapterId: targetChId,
    source: meta.key,
    language,
    referer,
    headers: { referer },
    images,
    pages,
    totalPages: pages.length
  };
}

module.exports = {
  PROVIDERS,
  getProviderMeta,
  resolveProviderFromId,
  listProviders,
  searchMultiProviders,
  getProviderDetail,
  getProviderChapterImages,
  isCircuitOpen,
  recordUpstreamFailure,
  recordUpstreamSuccess,
  getCircuitStatus,
  resetAllCircuits,
  // Named instances exported directly for convenience & unit tests
  komiku,
  shinigami,
  ikiru,
  kiryuu,
  komikcast,
  comick,
  weebcentral,
  asura,
  rawkuma,
  klz9
};
