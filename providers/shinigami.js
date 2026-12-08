// ===================================================
// Shinigami ID Provider (Live Public JSON API v1 + CDN)
// Indonesian (id) Manhwa, Manhua & Manga Source
// ===================================================

const {
  fetchJson,
  buildProxyUrl,
  decodeHtmlEntities
} = require('./base/providerUtils');

const BASE_URL = 'https://s1.shinigami.mx';
const API_BASE = 'https://api.shinigami.io/v1';
const DEFAULT_CDN = 'https://cdn.shinigami.gg';
const PREFIX = 'shinigami-';

class ShinigamiProvider {
  constructor() {
    this.key = 'shinigami';
    this.name = 'Shinigami ID';
    this.baseUrl = BASE_URL;
    this.apiBase = API_BASE;
    this.language = 'id';
    this.supportedLanguages = ['id'];
    this.prefix = PREFIX;
  }

  buildHeaders() {
    return {
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/`,
      Accept: 'application/json'
    };
  }

  mapComicType(item) {
    const formatName = String(item?.taxonomy?.Format?.[0]?.name || '').trim().toLowerCase();
    if (formatName.includes('manhwa') || formatName.includes('webtoon')) return 'manhwa';
    if (formatName.includes('manhua')) return 'manhua';
    if (formatName.includes('manga')) return 'manga';

    const country = String(item?.country_id || '').trim().toUpperCase();
    if (country === 'KR') return 'manhwa';
    if (country === 'CN') return 'manhua';
    return 'manga';
  }

  mapStatus(status) {
    if (status === 1 || status === '1') return 'ongoing';
    if (status === 2 || status === '2') return 'completed';
    if (status === 3 || status === '3') return 'hiatus';
    const val = String(status || '').trim().toLowerCase();
    if (val.includes('complete')) return 'completed';
    if (val.includes('hiatus')) return 'hiatus';
    return 'ongoing';
  }

  parseAltTitles(rawAlt) {
    if (Array.isArray(rawAlt)) {
      return rawAlt.map((t) => decodeHtmlEntities(String(t || ''))).filter(Boolean);
    }
    if (typeof rawAlt === 'string' && rawAlt.trim()) {
      return rawAlt
        .split(/[,|;]/)
        .map((t) => decodeHtmlEntities(t))
        .filter(Boolean);
    }
    return [];
  }

  /**
   * Search Shinigami ID via public v1 JSON API.
   * @param {string} query
   * @param {number} [page=1]
   * @returns {Promise<Array<object>>}
   */
  async search(query, page = 1) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limit = 15;
    const offset = (pageNum - 1) * limit;
    const apiUrl = `${this.apiBase}/manga/list?offset=${offset}&limit=${limit}&q=${encodeURIComponent(cleanQ)}`;
    const referer = `${this.baseUrl}/`;

    const json = await fetchJson(apiUrl, {
      referer,
      headers: this.buildHeaders(),
      timeoutMs: 6500
    });
    const rows = Array.isArray(json?.data) ? json.data : [];

    return rows
      .map((item) => {
        const rawId = item.manga_id || item.id;
        if (!rawId) return null;
        const rawCover = item.cover_portrait_url || item.cover_image_url || '';
        const latestCh = item.latest_chapter_number != null ? String(item.latest_chapter_number) : '';
        return {
          id: `${this.prefix}${rawId}`,
          title: decodeHtmlEntities(item.title || ''),
          altTitles: this.parseAltTitles(item.alternative_title),
          cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
          rawCover,
          latestChapter: latestCh,
          status: this.mapStatus(item.status),
          comicType: this.mapComicType(item),
          language: this.language,
          source: this.key,
          sourceName: this.name
        };
      })
      .filter(Boolean);
  }

  /**
   * Fetch all cursor-paginated chapters for a Shinigami manga UUID.
   * @param {string} mangaId
   * @returns {Promise<Array<object>>}
   */
  async fetchAllChapters(mangaId) {
    const referer = `${this.baseUrl}/`;
    const headers = this.buildHeaders();
    const collected = [];
    const seenIds = new Set();
    let cursor = '';
    const maxPages = 15;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const qs = cursor
        ? `limit=100&cursor=${encodeURIComponent(cursor)}`
        : 'limit=100';
      const url = `${this.apiBase}/chapter/${encodeURIComponent(mangaId)}/list?${qs}`;
      const chRes = await fetchJson(url, { referer, headers, timeoutMs: 6500 });
      const rows = Array.isArray(chRes?.data) ? chRes.data : [];

      for (const c of rows) {
        const cid = c.chapter_id || c.id;
        if (!cid || seenIds.has(cid)) continue;
        seenIds.add(cid);
        collected.push(c);
      }

      const meta = chRes?.meta || {};
      if (!meta.has_next || !meta.next_cursor || rows.length === 0) {
        break;
      }
      cursor = String(meta.next_cursor);
    }

    return collected;
  }

  /**
   * Get manga detail & complete chapter list via Shinigami v1 JSON API.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async getDetail(id) {
    const cleanStr = String(id || '')
      .replace(/^shinigami-/, '')
      .replace(/^api--/, '')
      .trim();

    if (!cleanStr || cleanStr.includes('..') || !/^[a-z0-9-]+$/i.test(cleanStr)) {
      throw new Error('ID Shinigami ID tidak valid.');
    }

    const referer = `${this.baseUrl}/`;
    const headers = this.buildHeaders();

    const [detailRes, chRows] = await Promise.all([
      fetchJson(`${this.apiBase}/manga/detail/${encodeURIComponent(cleanStr)}`, {
        referer,
        headers,
        timeoutMs: 6500
      }),
      this.fetchAllChapters(cleanStr)
    ]);

    const d = detailRes?.data || {};
    const mangaId = d.manga_id || cleanStr;
    const rawCover = d.cover_portrait_url || d.cover_image_url || '';
    const genres = Array.isArray(d.taxonomy?.Genre)
      ? d.taxonomy.Genre.map((g) => decodeHtmlEntities(g?.name || g)).filter(Boolean)
      : [];
    const authors = Array.isArray(d.taxonomy?.Author)
      ? d.taxonomy.Author.map((a) => decodeHtmlEntities(a?.name || a)).filter(Boolean)
      : [];
    const artists = Array.isArray(d.taxonomy?.Artist)
      ? d.taxonomy.Artist.map((a) => decodeHtmlEntities(a?.name || a)).filter(Boolean)
      : [];

    const chapters = chRows.map((c) => {
      const chNum = String(c.chapter_number ?? c.number ?? '0');
      const rawTitle = decodeHtmlEntities(c.chapter_title || '').trim();
      const chDate = c.release_date || c.created_at || '';
      return {
        id: `${this.prefix}${c.chapter_id || c.id}`,
        number: chNum,
        chapter: chNum,
        title: rawTitle ? `Chapter ${chNum} - ${rawTitle}` : `Chapter ${chNum}`,
        date: chDate,
        publishedAt: chDate,
        language: this.language,
        source: this.key,
        group: this.name
      };
    });

    return {
      id: `${this.prefix}${mangaId}`,
      title: decodeHtmlEntities(d.title || 'Unknown Title'),
      altTitles: this.parseAltTitles(d.alternative_title),
      synopsis: decodeHtmlEntities(d.description || 'No synopsis available.'),
      cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
      rawCover,
      status: this.mapStatus(d.status),
      genres,
      authors,
      artists,
      comicType: this.mapComicType(d),
      language: this.language,
      source: this.key,
      sourceName: this.name,
      chapters
    };
  }

  /**
   * Get chapter images via Shinigami v1 JSON API.
   * @param {string} chapterId
   * @returns {Promise<object>}
   */
  async getChapterImages(chapterId) {
    const cleanChId = String(chapterId || '')
      .replace(/^shinigami-/, '')
      .replace(/^ch--/, '')
      .trim();

    if (!cleanChId || cleanChId.includes('..') || !/^[a-z0-9-]+$/i.test(cleanChId)) {
      throw new Error('ID chapter Shinigami ID tidak valid.');
    }

    const referer = `${this.baseUrl}/`;
    const json = await fetchJson(`${this.apiBase}/chapter/detail/${encodeURIComponent(cleanChId)}`, {
      referer,
      headers: this.buildHeaders(),
      timeoutMs: 6500
    });

    const chData = json?.data || {};
    const basePath = String(chData.base_url || DEFAULT_CDN).replace(/\/+$/, '');
    const pathSeg = String(chData.chapter?.path || '').replace(/^\/+|\/+$/g, '');
    const rawImgs = Array.isArray(chData.chapter?.data) ? chData.chapter.data : [];

    const images = rawImgs
      .map((file) => {
        const cleanFile = String(file || '').trim();
        if (!cleanFile) return '';
        if (/^https?:\/\//i.test(cleanFile)) return cleanFile;
        const trimmedFile = cleanFile.replace(/^\/+/, '');
        return pathSeg ? `${basePath}/${pathSeg}/${trimmedFile}` : `${basePath}/${trimmedFile}`;
      })
      .filter((u) => /^https?:\/\//i.test(u));

    if (images.length === 0) {
      throw new Error('Halaman gambar chapter Shinigami ID kosong.');
    }

    const prefixedId = `${this.prefix}${cleanChId}`;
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

module.exports = new ShinigamiProvider();
module.exports.ShinigamiProvider = ShinigamiProvider;
