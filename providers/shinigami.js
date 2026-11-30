// ===================================================
// Shinigami ID Provider (Madara Base + Shngm JSON API Hybrid)
// Indonesian (id) Manhwa, Manhua & Manga Source
// ===================================================

const MadaraScraper = require('./base/MadaraScraper');
const {
  fetchJson,
  buildProxyUrl,
  decodeHtmlEntities,
  decodePathId
} = require('./base/providerUtils');

const SHINIGAMI_CONFIG = {
  key: 'shinigami',
  name: 'Shinigami ID',
  baseUrl: 'https://shinigami.ae',
  apiBase: 'https://api.shngm.io/v1',
  language: 'id',
  prefix: 'shinigami-'
};

class ShinigamiProvider extends MadaraScraper {
  constructor() {
    super(SHINIGAMI_CONFIG);
    this.apiBase = SHINIGAMI_CONFIG.apiBase;
  }

  /**
   * Search Shinigami ID via public API first, falling back to Madara HTML search.
   * @param {string} query
   * @param {number} [page=1]
   * @returns {Promise<Array<object>>}
   */
  async search(query, page = 1) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    try {
      const apiUrl = `${this.apiBase}/manga/list?q=${encodeURIComponent(cleanQ)}&page=${Math.max(1, parseInt(page, 10) || 1)}&page_size=15`;
      const json = await fetchJson(apiUrl, { referer: `${this.baseUrl}/`, timeoutMs: 6500 });
      const rows = Array.isArray(json?.data) ? json.data : [];
      if (rows.length > 0) {
        const referer = `${this.baseUrl}/`;
        return rows
          .map((item) => {
            const rawId = item.manga_id || item.id || item.slug;
            if (!rawId) return null;
            const rawCover = item.cover_portrait_url || item.cover_image_url || item.cover || '';
            return {
              id: `${this.prefix}api--${rawId}`,
              title: decodeHtmlEntities(item.title || ''),
              cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
              rawCover,
              latestChapter: item.latest_chapter_number != null ? String(item.latest_chapter_number) : null,
              language: this.language,
              source: this.key
            };
          })
          .filter(Boolean);
      }
    } catch (_) {}

    return super.search(cleanQ, page);
  }

  /**
   * Get manga detail & chapter list via Shinigami API when `api--` ID, else Madara HTML/AJAX.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async getDetail(id) {
    const cleanStr = String(id || '').replace(new RegExp(`^${this.prefix}`), '');
    const apiMatch = cleanStr.match(/^api--([a-z0-9-]+)$/i) || (/^[0-9a-f-]{32,40}$/i.test(cleanStr) ? [null, cleanStr] : null);

    if (apiMatch) {
      const mangaUuid = apiMatch[1];
      const referer = `${this.baseUrl}/`;
      const [detailRes, chListRes] = await Promise.all([
        fetchJson(`${this.apiBase}/manga/detail/${encodeURIComponent(mangaUuid)}`, { referer }),
        fetchJson(`${this.apiBase}/chapter/${encodeURIComponent(mangaUuid)}/list?page=1&page_size=500&sort_by=chapter_number&sort_order=desc`, { referer })
      ]);

      const d = detailRes?.data || {};
      const chRows = Array.isArray(chListRes?.data) ? chListRes.data : [];
      const rawCover = d.cover_portrait_url || d.cover_image_url || '';
      const altTitles = Array.isArray(d.alternative_title)
        ? d.alternative_title.filter(Boolean)
        : (typeof d.alternative_title === 'string' && d.alternative_title ? d.alternative_title.split(/[,;]/).map((s) => s.trim()).filter(Boolean) : []);
      const genres = Array.isArray(d.taxonomy?.Genre)
        ? d.taxonomy.Genre.map((g) => g.name || g).filter(Boolean)
        : [];
      const statusVal = String(d.status || '').toLowerCase();

      return {
        id: `${this.prefix}api--${mangaUuid}`,
        title: decodeHtmlEntities(d.title || 'Unknown Title'),
        altTitles,
        synopsis: decodeHtmlEntities(d.description || 'No synopsis available.'),
        cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
        rawCover,
        status: statusVal === '1' || statusVal.includes('complete') ? 'completed' : 'ongoing',
        genres,
        language: this.language,
        source: this.key,
        chapters: chRows.map((c) => {
          const num = String(c.chapter_number ?? c.number ?? '0');
          return {
            id: `${this.prefix}ch--${c.chapter_id || c.id}`,
            number: num,
            title: decodeHtmlEntities(c.chapter_title || `Chapter ${num}`),
            date: c.release_date || c.created_at || null
          };
        })
      };
    }

    return super.getDetail(id);
  }

  /**
   * Get chapter images via Shinigami API or Madara `.reading-content img` fallback.
   * @param {string} chapterId
   * @returns {Promise<{ images: string[], referer: string, headers: { referer: string }, source: string, language: string }>}
   */
  async getChapterImages(chapterId) {
    const cleanStr = String(chapterId || '').replace(new RegExp(`^${this.prefix}`), '');
    const apiChMatch = cleanStr.match(/^ch--([a-z0-9-]+)$/i);
    if (apiChMatch) {
      const chUuid = apiChMatch[1];
      const referer = `${this.baseUrl}/`;
      const json = await fetchJson(`${this.apiBase}/chapter/detail/${encodeURIComponent(chUuid)}`, { referer });
      const chData = json?.data || {};
      const basePath = String(chData.base_url || '').replace(/\/+$/, '');
      const pathSeg = String(chData.chapter?.path || '').replace(/^\/+|\/+$/g, '');
      const rawImgs = Array.isArray(chData.chapter?.data) ? chData.chapter.data : [];

      const images = rawImgs
        .map((file) => {
          if (/^https?:\/\//i.test(file)) return file;
          if (basePath && pathSeg) return `${basePath}/${pathSeg}/${file}`;
          if (basePath) return `${basePath}/${String(file).replace(/^\/+/, '')}`;
          return '';
        })
        .filter((u) => /^https?:\/\//i.test(u));

      if (images.length === 0) {
        throw new Error('Halaman gambar chapter Shinigami ID kosong.');
      }

      return {
        images,
        referer,
        headers: { referer },
        source: this.key,
        language: this.language
      };
    }

    return super.getChapterImages(chapterId);
  }
}

module.exports = new ShinigamiProvider();
module.exports.ShinigamiProvider = ShinigamiProvider;
