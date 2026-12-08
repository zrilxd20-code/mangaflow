// ===================================================
// Ikiru ID Provider (Public JSON API v1 + CDN)
// Indonesian (id) Manhwa, Manhua & Manga Source
// ===================================================

const {
  fetchJson,
  buildProxyUrl,
  decodeHtmlEntities
} = require('./base/providerUtils');

const BASE_URL = 'https://v1.ikiru.wtf';
const API_BASE = 'https://v1.ikiru.wtf/api/v1';
const PREFIX = 'ikiru-';

function stripHtml(html) {
  if (!html) return '';
  return decodeHtmlEntities(
    String(html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function mapComicType(type) {
  const t = String(type || '').trim().toUpperCase();
  if (t === 'MANHWA' || t === 'WEBTOON') return 'manhwa';
  if (t === 'MANHUA') return 'manhua';
  return 'manga';
}

function mapStatus(status) {
  const s = String(status || '').trim().toUpperCase();
  if (s === 'COMPLETED' || s === 'END' || s === 'FINISHED') return 'completed';
  if (s === 'HIATUS' || s === 'ON_HOLD') return 'hiatus';
  return 'ongoing';
}

class IkiruProvider {
  constructor() {
    this.key = 'ikiru';
    this.name = 'Ikiru ID';
    this.baseUrl = BASE_URL;
    this.apiBase = API_BASE;
    this.language = 'id';
    this.supportedLanguages = ['id'];
    this.prefix = PREFIX;
  }

  /**
   * Search Ikiru ID via public JSON API.
   * @param {string} query
   * @param {number} [page=1]
   * @returns {Promise<Array<object>>}
   */
  async search(query, page = 1) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const referer = `${this.baseUrl}/`;
    const apiUrl = `${this.apiBase}/series?page=${pageNum}&q=${encodeURIComponent(cleanQ)}`;

    const json = await fetchJson(apiUrl, { referer, timeoutMs: 6500 });
    const rows = Array.isArray(json?.data) ? json.data : [];

    return rows
      .map((item) => {
        const slug = String(item.slug || '').trim();
        if (!slug) return null;
        const rawCover = item.coverUrl || item.img || item.thumb || '';
        const latestCh = item.latestChapter != null ? String(item.latestChapter) : '';
        return {
          id: `${this.prefix}${slug}`,
          title: decodeHtmlEntities(item.title || slug),
          altTitles: Array.isArray(item.altTitles)
            ? item.altTitles.map((t) => decodeHtmlEntities(String(t || ''))).filter(Boolean)
            : [],
          cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
          rawCover,
          latestChapter: latestCh,
          status: mapStatus(item.status),
          comicType: mapComicType(item.type),
          language: this.language,
          source: this.key,
          sourceName: this.name
        };
      })
      .filter(Boolean);
  }

  /**
   * Get Ikiru ID series detail & complete chapter list in 1 request.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async getDetail(id) {
    const slug = String(id || '').replace(/^ikiru-/, '').trim();
    if (!slug || slug.includes('..') || !/^[a-z0-9._-]+$/i.test(slug)) {
      throw new Error('ID Ikiru ID tidak valid.');
    }

    const referer = `${this.baseUrl}/`;
    const json = await fetchJson(`${this.apiBase}/series/${encodeURIComponent(slug)}`, {
      referer,
      timeoutMs: 6500
    });

    const d = json?.data || {};
    if (!d || !d.slug) {
      throw new Error('Detail komik Ikiru ID tidak ditemukan.');
    }

    const rawCover = d.coverUrl || d.img || d.thumb || '';
    const genres = Array.isArray(d.genreNames) && d.genreNames.length > 0
      ? d.genreNames.map((g) => decodeHtmlEntities(String(g || ''))).filter(Boolean)
      : (Array.isArray(d.genres) ? d.genres.map((g) => decodeHtmlEntities(String(g?.name || g || ''))).filter(Boolean) : []);
    const authors = d.author ? [decodeHtmlEntities(String(d.author))] : [];
    const artists = d.artist ? [decodeHtmlEntities(String(d.artist))] : [];
    const rawChapters = Array.isArray(d.chapters) ? d.chapters : [];

    const chapters = rawChapters.map((c) => {
      const chNum = String(c.chapterNumber ?? '0');
      const chDate = c.publishedAt || c.relativeTime || '';
      return {
        id: `${this.prefix}${d.slug}--ch--${chNum}`,
        number: chNum,
        chapter: chNum,
        title: decodeHtmlEntities(c.title || `Chapter ${chNum}`),
        date: chDate,
        publishedAt: c.publishedAt || '',
        language: this.language,
        source: this.key,
        group: this.name
      };
    });

    return {
      id: `${this.prefix}${d.slug}`,
      title: decodeHtmlEntities(d.title || 'Unknown Title'),
      altTitles: Array.isArray(d.altTitles)
        ? d.altTitles.map((t) => decodeHtmlEntities(String(t || ''))).filter(Boolean)
        : [],
      synopsis: stripHtml(d.synopsis) || 'No synopsis available.',
      cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
      rawCover,
      status: mapStatus(d.status),
      genres,
      authors,
      artists,
      comicType: mapComicType(d.type),
      language: this.language,
      source: this.key,
      sourceName: this.name,
      chapters
    };
  }

  /**
   * Get chapter images from Ikiru ID (`/series/:slug/chapters/:chapterNumber`).
   * @param {string} chapterId
   * @returns {Promise<object>}
   */
  async getChapterImages(chapterId) {
    const clean = String(chapterId || '').replace(/^ikiru-/, '').trim();
    const parts = clean.split('--ch--');
    if (parts.length !== 2 || !parts[0] || !parts[1] || clean.includes('..')) {
      throw new Error('Format chapterId Ikiru ID tidak valid.');
    }

    const [slug, chapterNumber] = parts;
    const referer = `${this.baseUrl}/`;
    const apiUrl = `${this.apiBase}/series/${encodeURIComponent(slug)}/chapters/${encodeURIComponent(chapterNumber)}`;

    const json = await fetchJson(apiUrl, { referer, timeoutMs: 6500 });
    const rawPages = Array.isArray(json?.data?.pages) ? [...json.data.pages] : [];

    rawPages.sort((a, b) => (Number(a?.pageNumber) || 0) - (Number(b?.pageNumber) || 0));

    const images = rawPages
      .map((p) => String(p?.imageUrl || p?.url || '').trim())
      .filter((u) => /^https?:\/\//i.test(u));

    if (images.length === 0) {
      throw new Error('Halaman gambar chapter Ikiru ID kosong.');
    }

    const prefixedId = `${this.prefix}${clean}`;
    return {
      chapterId: prefixedId,
      source: this.key,
      language: this.language,
      referer,
      headers: { referer },
      images,
      pages: images.map((url, idx) => ({
        index: idx + 1,
        originalUrl: url,
        proxyUrl: buildProxyUrl(url, referer)
      }))
    };
  }
}

module.exports = new IkiruProvider();
module.exports.IkiruProvider = IkiruProvider;
