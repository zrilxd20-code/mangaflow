// ===================================================
// WeebCentral Provider (High-Speed EN Manga, Manhwa & Manhua)
// ===================================================

const cheerio = require('cheerio');
const {
  fetchText,
  decodeHtmlEntities,
  resolveAbsoluteUrl,
  buildProxyUrl,
  extractChapterNumber,
  isJunkReaderImage
} = require('./base/providerUtils');

const WC_BASE = 'https://weebcentral.com';
const WC_REFERER = `${WC_BASE}/`;
const WC_CDN_COVER = 'https://temp.compsci88.com/cover/normal';

class WeebCentralProvider {
  constructor() {
    this.key = 'weebcentral';
    this.name = 'WeebCentral';
    this.baseUrl = WC_BASE;
    this.language = 'en';
    this.prefix = 'weebcentral-';
  }

  /**
   * Parse WeebCentral search HTML fragment (`<article>` cards).
   * @param {string} html
   * @returns {Array<object>}
   */
  parseSearchHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const $ = cheerio.load(html);
    const results = [];
    const seen = new Set();

    $('article.bg-base-300, section > article').each((_, el) => {
      const $art = $(el);
      const $link = $art.find('a[href*="/series/"]').first();
      const href = $link.attr('href') || '';
      const match = href.match(/\/series\/([A-Z0-9]+)(?:\/([^\/?#]+))?/i);
      if (!match) return;

      const ulid = match[1].trim();
      const id = `${this.prefix}${ulid}`;
      if (seen.has(id)) return;
      seen.add(id);

      const title = decodeHtmlEntities(
        $art.find('.text-ellipsis, .truncate, h2, h3').first().text() ||
        ($art.find('img').first().attr('alt') || '').replace(/\s+cover$/i, '') ||
        (match[2] ? match[2].replace(/-/g, ' ') : '')
      );
      if (!title) return;

      const rawCover =
        decodeHtmlEntities($art.find('source[type="image/webp"]').first().attr('srcset') || '') ||
        decodeHtmlEntities($art.find('img').first().attr('src') || '') ||
        `${WC_CDN_COVER}/${ulid}.webp`;

      const typeTip = decodeHtmlEntities($art.find('[data-tip]').first().attr('data-tip') || '');
      results.push({
        id,
        title,
        cover: rawCover ? buildProxyUrl(rawCover, WC_REFERER) : '',
        rawCover,
        latestChapter: null,
        type: typeTip || 'Manga',
        language: this.language,
        source: this.key
      });
    });

    return results;
  }

  /**
   * Search WeebCentral catalog.
   * @param {string} query
   * @param {number} [page=1]
   * @returns {Promise<Array<object>>}
   */
  async search(query, page = 1) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const offset = (pageNum - 1) * 15;
    const url = `${WC_BASE}/search/data?limit=15&offset=${offset}&text=${encodeURIComponent(cleanQ)}&sort=Best+Match&order=Descending&official=Any&anime=Any&adult=Any&display_mode=Full+Display`;

    const { html } = await fetchText(url, {
      referer: WC_REFERER,
      headers: { 'HX-Request': 'true' }
    });
    return this.parseSearchHtml(html);
  }

  /**
   * Fetch series metadata & complete chapter list from WeebCentral.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async getDetail(id) {
    const clean = String(id || '').replace(/^weebcentral-/, '').trim();
    const ulid = clean.split(/--|\/+/)[0];
    if (!ulid || !/^[A-Z0-9]+$/i.test(ulid)) {
      throw new Error('ID WeebCentral tidak valid.');
    }

    const seriesUrl = `${WC_BASE}/series/${encodeURIComponent(ulid)}`;
    const chListUrl = `${WC_BASE}/series/${encodeURIComponent(ulid)}/full-chapter-list`;

    const [detailRes, chRes] = await Promise.all([
      fetchText(seriesUrl, { referer: WC_REFERER, timeoutMs: 8500 }),
      fetchText(chListUrl, { referer: seriesUrl, headers: { 'HX-Request': 'true' }, timeoutMs: 8500 })
    ]);

    const $d = cheerio.load(detailRes.html);
    const title = decodeHtmlEntities($d('h1').first().text() || $d('meta[property="og:title"]').attr('content') || '');
    const rawCover =
      decodeHtmlEntities($d('section img[alt*="cover" i], picture img').first().attr('src') || '') ||
      `${WC_CDN_COVER}/${ulid}.webp`;

    let synopsis = '';
    $d('section li, section div').each((_, el) => {
      const $el = $d(el);
      if ($el.find('strong').first().text().trim().toLowerCase().includes('description')) {
        const pText = decodeHtmlEntities($el.find('p').first().text());
        if (pText) synopsis = pText;
      }
    });
    if (!synopsis) {
      synopsis = decodeHtmlEntities($d('meta[name="description"], meta[property="og:description"]').attr('content') || '');
    }

    const genres = [];
    $d('a[href*="included_tag="]').each((_, el) => {
      const g = decodeHtmlEntities($d(el).text());
      if (g && !genres.includes(g)) genres.push(g);
    });

    const pageText = detailRes.html.toLowerCase();
    let status = 'ongoing';
    if (/>complete</i.test(detailRes.html) || pageText.includes('status: complete')) {
      status = 'completed';
    } else if (/>hiatus</i.test(detailRes.html)) {
      status = 'hiatus';
    }

    const altTitles = [];
    $d('li').each((_, el) => {
      const label = $d(el).find('strong').first().text().toLowerCase();
      if (label.includes('associated name')) {
        $d(el).find('li, span').each((__, sub) => {
          const val = decodeHtmlEntities($d(sub).text());
          if (val && val !== title && !altTitles.includes(val)) altTitles.push(val);
        });
      }
    });

    const $c = cheerio.load(chRes.html);
    const chapters = [];
    const seenCh = new Set();
    $c('a[href*="/chapters/"]').each((_, el) => {
      const $a = $c(el);
      const href = $a.attr('href') || '';
      const chMatch = href.match(/\/chapters\/([A-Z0-9]+)/i);
      if (!chMatch) return;
      const chId = `${this.prefix}${chMatch[1]}`;
      if (seenCh.has(chId)) return;
      seenCh.add(chId);

      const chTitle = decodeHtmlEntities(
        $a.find('span.grow span').first().text() ||
        $a.find('span').not(':has(*)').first().text() ||
        $a.text()
      );
      const num = extractChapterNumber(chTitle || chMatch[1]);
      const dateRaw =
        $a.find('time').first().attr('datetime') ||
        $a.parent().find('time').first().attr('datetime') ||
        null;

      chapters.push({
        id: chId,
        number: num,
        title: chTitle || `Chapter ${num}`,
        date: dateRaw
      });
    });

    return {
      id: `${this.prefix}${ulid}`,
      title: title || 'Unknown Title',
      altTitles: altTitles.slice(0, 10),
      synopsis: synopsis || 'No synopsis available.',
      cover: buildProxyUrl(rawCover, WC_REFERER),
      rawCover,
      status,
      genres,
      language: this.language,
      source: this.key,
      chapters
    };
  }

  /**
   * Fetch ordered chapter image URLs from WeebCentral `/chapters/:id/images`.
   * @param {string} chapterId
   * @returns {Promise<{ images: string[], referer: string, headers: { referer: string }, source: string, language: string }>}
   */
  async getChapterImages(chapterId) {
    const chUlid = String(chapterId || '').replace(/^weebcentral-/, '').trim();
    if (!chUlid || !/^[A-Z0-9]+$/i.test(chUlid)) {
      throw new Error('ID chapter WeebCentral tidak valid.');
    }

    const url = `${WC_BASE}/chapters/${encodeURIComponent(chUlid)}/images?is_prev=False&current_page=1&reading_style=long_strip`;
    const { html } = await fetchText(url, {
      referer: `${WC_BASE}/chapters/${encodeURIComponent(chUlid)}`,
      headers: { 'HX-Request': 'true' },
      timeoutMs: 9000
    });

    const $ = cheerio.load(html);
    const images = [];
    const seen = new Set();

    $('section#chapter-images img, img').each((_, el) => {
      const raw = decodeHtmlEntities($(el).attr('src') || $(el).attr('data-src') || '');
      const abs = resolveAbsoluteUrl(raw, WC_BASE);
      if (!abs || isJunkReaderImage(abs) || seen.has(abs)) return;
      seen.add(abs);
      images.push(abs);
    });

    if (images.length === 0) {
      throw new Error('Halaman gambar chapter WeebCentral tidak ditemukan.');
    }

    return {
      images,
      referer: WC_REFERER,
      headers: { referer: WC_REFERER },
      source: this.key,
      language: this.language
    };
  }
}

module.exports = new WeebCentralProvider();
module.exports.WeebCentralProvider = WeebCentralProvider;
