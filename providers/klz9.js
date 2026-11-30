// ===================================================
// Klz9 Raw Japanese Provider (Fallback Raw JP Archive)
// Supports klz9.com + old.klz9.com classic HTML structure
// ===================================================

const cheerio = require('cheerio');
const {
  fetchText,
  fetchJson,
  decodeHtmlEntities,
  resolveAbsoluteUrl,
  encodePathId,
  decodePathId,
  buildProxyUrl,
  extractChapterNumber,
  isJunkReaderImage
} = require('./base/providerUtils');

const KLZ9_BASE = 'https://old.klz9.com';
const KLZ9_API_BASE = 'https://klz9.com';
const KLZ9_REFERER = `${KLZ9_BASE}/`;

class Klz9Provider {
  constructor() {
    this.key = 'klz9';
    this.name = 'Klz9';
    this.baseUrl = KLZ9_BASE;
    this.language = 'jp';
    this.prefix = 'klz9-';
  }

  /**
   * Parse classic Klz9 `.thumb-item-flow` HTML search cards.
   * @param {string} html
   * @returns {Array<object>}
   */
  parseSearchHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const $ = cheerio.load(html);
    const results = [];
    const seen = new Set();

    $('.thumb-item-flow, .list-truyen-item-wrap').each((_, el) => {
      const $card = $(el);
      const $link = $card.find('.series-title a, .thumb-detail a, a').first();
      const href = $link.attr('href') || $card.find('a').first().attr('href') || '';
      const id = encodePathId(this.prefix, href, KLZ9_BASE);
      if (!id || seen.has(id)) return;
      seen.add(id);

      const title = decodeHtmlEntities(
        $card.find('.series-title, h3, h4').first().text() ||
        $link.attr('title') ||
        $link.text()
      );
      if (!title) return;

      const $bgEl = $card.find('[data-bg], .content').first();
      const rawBg = decodeHtmlEntities($bgEl.attr('data-bg') || '');
      const rawImg = decodeHtmlEntities(
        $card.find('img').first().attr('data-src') ||
        $card.find('img').first().attr('src') ||
        ''
      );
      const rawCover = resolveAbsoluteUrl(rawBg || rawImg, KLZ9_BASE);

      const latestText = decodeHtmlEntities($card.find('.chapter-title, .thumb-chapter').first().text());
      const latestChapter = latestText ? extractChapterNumber(latestText) : null;

      results.push({
        id,
        title,
        cover: rawCover ? buildProxyUrl(rawCover, KLZ9_REFERER) : '',
        rawCover,
        latestChapter: latestChapter && latestChapter !== '0' ? latestChapter : null,
        language: this.language,
        source: this.key
      });
    });

    return results;
  }

  /**
   * Search Klz9 Raw JP catalog (uses `old.klz9.com/manga-list.html?name=` first, then `/api/manga?q=`).
   * @param {string} query
   * @param {number} [page=1]
   * @returns {Promise<Array<object>>}
   */
  async search(query, page = 1) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const url = `${KLZ9_BASE}/manga-list.html?name=${encodeURIComponent(cleanQ)}&page=${pageNum}`;

    try {
      const { html } = await fetchText(url, { referer: KLZ9_REFERER, timeoutMs: 7500 });
      const items = this.parseSearchHtml(html);
      if (items.length > 0) return items;
    } catch (_) {}

    // Fallback to Klz9 SPA paginated endpoint filtered locally if HTML returned empty
    try {
      const json = await fetchJson(
        `${KLZ9_API_BASE}/api/manga?q=${encodeURIComponent(cleanQ)}&page=${pageNum}&limit=20`,
        { referer: `${KLZ9_API_BASE}/`, timeoutMs: 6500 }
      );
      const qLower = cleanQ.toLowerCase();
      const rawItems = Array.isArray(json?.items) ? json.items : [];
      const matched = rawItems.filter((item) => {
        const hay = `${item.name || ''} ${item.other_name || ''} ${item.slug || ''}`.toLowerCase();
        return qLower.split(/\s+/).every((tok) => hay.includes(tok));
      });
      return (matched.length > 0 ? matched : rawItems.slice(0, 10)).map((item) => ({
        id: `${this.prefix}${item.slug}`,
        title: decodeHtmlEntities(item.name || item.slug || ''),
        cover: item.cover ? buildProxyUrl(item.cover, `${KLZ9_API_BASE}/`) : '',
        rawCover: item.cover || '',
        latestChapter: item.last_chapter != null ? String(item.last_chapter) : null,
        language: this.language,
        source: this.key
      }));
    } catch (_) {
      return [];
    }
  }

  /**
   * Parse Klz9 detail HTML for series metadata & chapter list.
   * @param {string} html
   * @param {string} id
   * @returns {object}
   */
  parseDetailHtml(html, id) {
    const $ = cheerio.load(html || '');
    const prefixedId = String(id).startsWith(this.prefix) ? String(id) : `${this.prefix}${id}`;

    const title = decodeHtmlEntities(
      $('ul.manga-info h3, .manga-info h1, .manga-info h3, h1, h3[style*="font-weight"]').first().text()
    );
    const rawCover = resolveAbsoluteUrl(
      decodeHtmlEntities($('img.thumbnail, .info-cover img').first().attr('data-src') || $('img.thumbnail, .info-cover img').first().attr('src') || ''),
      KLZ9_BASE
    );
    const synopsis = decodeHtmlEntities(
      $('h3:contains("Description")').nextAll('p').first().text() ||
      $('.row-content-chapter').prev('p').text() ||
      ''
    );

    const genres = [];
    $('a[href*="manga-list-genre-"]').each((_, el) => {
      const g = decodeHtmlEntities($(el).text());
      if (g && !genres.includes(g)) genres.push(g);
    });

    const altText = decodeHtmlEntities($('.manga-info li:contains("Other"), li:contains("Other name")').text())
      .replace(/^other\s*name[s]?\s*:\s*/i, '');
    const altTitles = altText
      ? altText.split(/[,;]/).map((s) => s.trim()).filter((s) => s && s !== title).slice(0, 10)
      : [];

    const infoAll = $('.manga-info').text().toLowerCase();
    const status = infoAll.includes('completed') ? 'completed' : 'ongoing';

    // Scope chapters cleanly to avoid picking sidebar "Maybe coming in" links
    const $chScope = $('#list-chapters, .list-chapters, table.table, #listchapter').length
      ? $('#list-chapters, .list-chapters, table.table, #listchapter').parent()
      : $('body');

    const chapters = [];
    const seenCh = new Set();
    $chScope.find('a[href*="chapter-"]').each((_, el) => {
      const $a = $(el);
      if ($a.closest('.sidebar, .widget, .related').length > 0) return;
      const href = $a.attr('href') || '';
      const chId = encodePathId(this.prefix, href, KLZ9_BASE);
      if (!chId || seenCh.has(chId)) return;
      seenCh.add(chId);

      const chTitle = decodeHtmlEntities($a.text() || $a.attr('title') || '');
      const chNum = extractChapterNumber(chTitle || href);
      const dateText = decodeHtmlEntities($a.closest('tr, li').find('time, td:last-child, .chapter-time').first().text()) || null;
      chapters.push({
        id: chId,
        number: chNum,
        title: chTitle || `Chapter ${chNum}`,
        date: dateText
      });
    });

    return {
      id: prefixedId,
      title: title || 'Unknown Title',
      altTitles,
      synopsis: synopsis || 'No synopsis available.',
      cover: rawCover ? buildProxyUrl(rawCover, KLZ9_REFERER) : '',
      rawCover,
      status,
      genres,
      language: this.language,
      source: this.key,
      chapters
    };
  }

  async getDetail(id) {
    let relPath = decodePathId(this.prefix, id);
    if (!relPath.endsWith('.html')) {
      relPath = `${relPath}.html`;
    }
    const url = `${KLZ9_BASE}/${relPath.replace(/^\/+/, '')}`;
    const { html } = await fetchText(url, { referer: KLZ9_REFERER, timeoutMs: 8500 });
    return this.parseDetailHtml(html, id);
  }

  /**
   * Extract ordered chapter page URLs from Klz9 chapter HTML.
   * @param {string} html
   * @returns {string[]}
   */
  parseChapterImagesHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const $ = cheerio.load(html);
    const images = [];
    const seen = new Set();

    $('img.chapter-img, .chapter-content img, #chapter-content img, main img').each((_, el) => {
      const $img = $(el);
      const raw =
        decodeHtmlEntities($img.attr('data-src') || '') ||
        decodeHtmlEntities($img.attr('data-aload') || '') ||
        decodeHtmlEntities($img.attr('data-original') || '') ||
        decodeHtmlEntities($img.attr('src') || '');
      const abs = resolveAbsoluteUrl(raw, KLZ9_BASE);
      if (!abs || isJunkReaderImage(abs) || seen.has(abs)) return;
      seen.add(abs);
      images.push(abs);
    });

    return images;
  }

  async getChapterImages(chapterId) {
    let relPath = decodePathId(this.prefix, chapterId);
    if (!relPath.endsWith('.html')) {
      relPath = `${relPath}.html`;
    }
    const url = `${KLZ9_BASE}/${relPath.replace(/^\/+/, '')}`;
    const { html } = await fetchText(url, { referer: KLZ9_REFERER, timeoutMs: 9000 });
    const images = this.parseChapterImagesHtml(html);

    if (images.length === 0) {
      throw new Error('Halaman gambar chapter Klz9 tidak ditemukan.');
    }

    return {
      images,
      referer: KLZ9_REFERER,
      headers: { referer: KLZ9_REFERER },
      source: this.key,
      language: this.language
    };
  }
}

module.exports = new Klz9Provider();
module.exports.Klz9Provider = Klz9Provider;
