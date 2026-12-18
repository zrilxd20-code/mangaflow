// ===================================================
// ComicK Public REST API Provider (Multi-Language: EN & ID)
// ===================================================

const {
  fetchJson,
  buildProxyUrl,
  decodeHtmlEntities
} = require('./base/providerUtils');

const COMICK_API_MIRRORS = ['https://api.comick.io', 'https://api.comick.fun'];
const COMICK_REFERER = 'https://comick.io/';
const COMICK_IMG_CDN = 'https://meo.comick.pictures';

function mapComicType(country) {
  const c = String(country || '').trim().toLowerCase();
  if (c === 'kr' || c === 'ko' || c === 'korea' || c === 'south korea') return 'manhwa';
  if (c === 'cn' || c === 'zh' || c === 'tw' || c === 'china' || c === 'taiwan') return 'manhua';
  return 'manga';
}

class ComickProvider {
  constructor() {
    this.key = 'comick';
    this.name = 'ComicK';
    this.baseUrl = 'https://comick.io';
    this.language = 'en';
    this.supportedLanguages = ['en', 'id'];
    this.prefix = 'comick-';
  }

  buildCoverUrl(mdCovers) {
    if (!Array.isArray(mdCovers) || mdCovers.length === 0) return '';
    const first = mdCovers[0];
    const b2key = first?.b2key;
    if (!b2key) return '';
    return `${COMICK_IMG_CDN}/${String(b2key).replace(/^\/+/, '')}`;
  }

  async fetchComickApi(pathAndQuery, timeoutMs = 5500) {
    let lastError = null;
    for (const mirror of COMICK_API_MIRRORS) {
      try {
        return await fetchJson(`${mirror}${pathAndQuery}`, {
          referer: COMICK_REFERER,
          timeoutMs
        });
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('ComicK REST API tidak dapat dijangkau.');
  }

  /**
   * Search ComicK REST API across EN & ID catalog.
   * @param {string} query
   * @param {number} [page=1]
   * @param {object} [options]
   * @returns {Promise<Array<object>>}
   */
  async search(query, page = 1, options = {}) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const reqLang = String(options.lang || '').toLowerCase();
    const outLang = reqLang === 'id' ? 'id' : this.language;
    const rows = await this.fetchComickApi(
      `/v1.0/search?q=${encodeURIComponent(cleanQ)}&page=${pageNum}&limit=15&tachiyomi=true`
    );

    if (!Array.isArray(rows)) return [];

    return rows
      .map((item) => {
        const slugOrHid = item.hid || item.slug;
        if (!slugOrHid) return null;
        const rawCover = this.buildCoverUrl(item.md_covers);
        return {
          id: `${this.prefix}${slugOrHid}`,
          title: decodeHtmlEntities(item.title || item.slug || ''),
          cover: rawCover ? buildProxyUrl(rawCover, COMICK_REFERER) : '',
          rawCover,
          latestChapter: item.last_chapter != null ? String(item.last_chapter) : null,
          comicType: mapComicType(item.country || item.original_language),
          language: outLang,
          source: this.key
        };
      })
      .filter(Boolean);
  }

  /**
   * Fetch ComicK series detail and multi-language chapters (`en` & `id`).
   * @param {string} id
   * @param {object} [options]
   * @returns {Promise<object>}
   */
  async getDetail(id, options = {}) {
    const cleanId = String(id || '').replace(/^comick-/, '').trim();
    if (!cleanId || cleanId.includes('..')) {
      throw new Error('ID ComicK tidak valid.');
    }

    const detailJson = await this.fetchComickApi(`/comic/${encodeURIComponent(cleanId)}?tachiyomi=true`);
    const comic = detailJson?.comic || detailJson || {};
    const hid = comic.hid || cleanId;

    const targetLang = options.lang && (options.lang === 'en' || options.lang === 'id')
      ? options.lang
      : 'en,id';

    // Paginate through all chapters so long series (300+ chapters, EN + ID) stay complete
    const rawChapters = [];
    const seenChapterKeys = new Set();
    const perPage = 100;
    const maxPages = 25;
    let expectedTotal = null;
    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      let chJson = { chapters: [] };
      try {
        chJson = await this.fetchComickApi(
          `/comic/${encodeURIComponent(hid)}/chapters?lang=${encodeURIComponent(targetLang)}&limit=${perPage}&page=${pageNum}`
        );
      } catch (_) {
        break;
      }
      const rows = Array.isArray(chJson?.chapters) ? chJson.chapters : [];
      const total = Number(chJson?.total);
      if (Number.isFinite(total) && total > 0) expectedTotal = total;

      let addedOnPage = 0;
      for (const ch of rows) {
        const key = ch?.hid || `${ch?.chap}-${ch?.lang}-${ch?.vol}`;
        if (!key || seenChapterKeys.has(key)) continue;
        seenChapterKeys.add(key);
        rawChapters.push(ch);
        addedOnPage++;
      }
      if (rows.length < perPage || addedOnPage === 0) break;
      if (expectedTotal && rawChapters.length >= expectedTotal) break;
    }
    const altTitles = Array.isArray(comic.md_titles)
      ? comic.md_titles.map((t) => decodeHtmlEntities(t?.title || '')).filter(Boolean)
      : [];
    const genres = Array.isArray(comic.md_comic_md_genres)
      ? comic.md_comic_md_genres.map((g) => decodeHtmlEntities(g?.md_genres?.name || '')).filter(Boolean)
      : [];
    const rawCover = this.buildCoverUrl(comic.md_covers);

    let status = 'ongoing';
    if (comic.status === 2) status = 'completed';
    else if (comic.status === 4) status = 'hiatus';

    return {
      id: `${this.prefix}${comic.slug || hid}`,
      title: decodeHtmlEntities(comic.title || 'Unknown Title'),
      altTitles: [...new Set(altTitles)],
      synopsis: decodeHtmlEntities(comic.desc || 'No synopsis available.'),
      cover: rawCover ? buildProxyUrl(rawCover, COMICK_REFERER) : '',
      rawCover,
      status,
      genres,
      comicType: mapComicType(comic.country),
      year: comic.year || null,
      language: options.lang === 'id' ? 'id' : this.language,
      source: this.key,
      chapters: rawChapters.map((ch) => {
        const chNum = ch.chap != null ? String(ch.chap) : '0';
        return {
          id: `${this.prefix}${ch.hid}`,
          number: chNum,
          title: decodeHtmlEntities(ch.title || `Chapter ${chNum}`),
          date: ch.created_at || null,
          language: ch.lang || 'en'
        };
      })
    };
  }

  /**
   * Fetch ordered chapter images from ComicK `/chapter/:hid`.
   * @param {string} chapterId
   * @returns {Promise<{ images: string[], referer: string, headers: { referer: string }, source: string, language: string }>}
   */
  async getChapterImages(chapterId) {
    const cleanChId = String(chapterId || '').replace(/^comick-/, '').trim();
    if (!cleanChId || cleanChId.includes('..')) {
      throw new Error('ID chapter ComicK tidak valid.');
    }

    const json = await this.fetchComickApi(`/chapter/${encodeURIComponent(cleanChId)}?tachiyomi=true`);
    const chapter = json?.chapter || {};
    const mdImages = Array.isArray(chapter.md_images) ? chapter.md_images : [];
    const images = mdImages
      .map((img) => (img?.b2key ? `${COMICK_IMG_CDN}/${String(img.b2key).replace(/^\/+/, '')}` : ''))
      .filter((u) => /^https?:\/\//i.test(u));

    if (images.length === 0) {
      throw new Error('Halaman gambar chapter ComicK tidak ditemukan.');
    }

    return {
      images,
      referer: COMICK_REFERER,
      headers: { referer: COMICK_REFERER },
      source: this.key,
      language: chapter.lang || this.language
    };
  }
}

module.exports = new ComickProvider();
module.exports.ComickProvider = ComickProvider;
