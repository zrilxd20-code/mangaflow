// ===================================================
// Themesia / MangaStream Base Scraper Class
// Supports Kiryuu, Komikcast, Asura Scans, Rawkuma + Natsume WP-JSON/HTMX fallbacks
// ===================================================

const cheerio = require('cheerio');
const {
  decodeHtmlEntities,
  resolveAbsoluteUrl,
  fetchText,
  fetchJson,
  encodePathId,
  decodePathId,
  buildProxyUrl,
  extractChapterNumber,
  isJunkReaderImage
} = require('./providerUtils');

class ThemesiaScraper {
  /**
   * @param {object} config Entry from themesiaConfig.js
   */
  constructor(config) {
    if (!config || !config.key || !config.baseUrl) {
      throw new Error('ThemesiaScraper memerlukan konfigurasi provider yang valid.');
    }
    this.key = config.key;
    this.name = config.name || config.key;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.language = config.language || 'en';
    this.prefix = config.prefix || `${this.key}-`;
    this.selectors = config.selectors || {};
  }

  /**
   * Resolve image attribute prioritizing data-src before data-lazy-src and src.
   * @param {import('cheerio').Cheerio<any>} $img
   * @returns {string}
   */
  resolveImgAttr($img) {
    if (!$img || !$img.length) return '';
    const candidates = [
      $img.attr('data-src'),
      $img.attr('data-lazy-src'),
      $img.attr('data-original'),
      $img.attr('src')
    ];
    for (const raw of candidates) {
      const trimmed = decodeHtmlEntities(raw || '').trim();
      if (!trimmed || /^data:image\/(?:gif|svg\+xml)/i.test(trimmed)) continue;
      if (/loading|spinner|blank\.gif|placeholder/i.test(trimmed)) continue;
      const abs = resolveAbsoluteUrl(trimmed, this.baseUrl);
      if (abs && /^https?:\/\//i.test(abs)) return abs;
    }
    return '';
  }

  /**
   * Parse Themesia / Komikcast search result HTML using configured selectors.
   * @param {string} html
   * @returns {Array<object>}
   */
  parseSearchHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const $ = cheerio.load(html);
    const s = this.selectors;
    const referer = `${this.baseUrl}/`;
    const results = [];
    const seenIds = new Set();

    $(s.listCard).each((_, el) => {
      const $card = $(el);
      const $link = s.listLink ? $card.find(s.listLink).first() : $card.is('a') ? $card : $card.find('a').first();
      const href = $link.attr('href') || $card.find('a').first().attr('href') || '';
      const id = encodePathId(this.prefix, href, this.baseUrl);
      if (!id || seenIds.has(id)) return;
      seenIds.add(id);

      const $titleEl = $card.find(s.listTitle).first();
      const title = decodeHtmlEntities(
        ($titleEl.length ? $titleEl.text() : '') ||
        $link.attr('title') ||
        $link.text()
      );
      if (!title) return;

      const $img = $card.find(s.listCover).first();
      const rawCover = this.resolveImgAttr($img);
      const cover = rawCover ? buildProxyUrl(rawCover, referer) : '';

      const latestRaw = decodeHtmlEntities(
        $card.find('.epxs, .chapter, .list-update_item-info .chapter, .adds .epxs').first().text()
      );
      const latestChapter = latestRaw ? extractChapterNumber(latestRaw) : null;

      results.push({
        id,
        title,
        cover,
        rawCover,
        latestChapter: latestChapter && latestChapter !== '0' ? latestChapter : null,
        language: this.language,
        source: this.key
      });
    });

    // Fallback for Asura-style /comics?query= grid links if standard Themesia cards are absent
    if (results.length === 0 && this.key === 'asura') {
      $('a[href*="/comics/"]').each((_, el) => {
        const $a = $(el);
        const href = $a.attr('href') || '';
        if (/\/chapter\//i.test(href)) return;
        const id = encodePathId(this.prefix, href, this.baseUrl);
        if (!id || seenIds.has(id)) return;
        seenIds.add(id);

        const title = decodeHtmlEntities($a.find('span.font-bold, span.block, h3, .tt').first().text() || $a.attr('title') || '');
        if (!title) return;
        const rawCover = this.resolveImgAttr($a.find('img').first());
        results.push({
          id,
          title,
          cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
          rawCover,
          latestChapter: null,
          language: this.language,
          source: this.key
        });
      });
    }

    return results;
  }

  /**
   * Search comics on this Themesia provider.
   * Falls back to WP REST `/wp-json/wp/v2/manga` for Natsume-Themesia builds (e.g. Kiryuu v7, Rawkuma).
   * @param {string} query
   * @param {number} [page=1]
   * @returns {Promise<Array<object>>}
   */
  async search(query, page = 1) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const searchPath = this.selectors.searchPath || '/?s=';
    const pagePrefix = pageNum > 1 ? `/page/${pageNum}` : '';
    const searchUrl = `${this.baseUrl}${pagePrefix}${searchPath}${encodeURIComponent(cleanQ)}`;

    let htmlResults = [];
    let lastError = null;

    try {
      const { html } = await fetchText(searchUrl, { referer: `${this.baseUrl}/` });
      htmlResults = this.parseSearchHtml(html);
    } catch (err) {
      lastError = err;
    }

    if (htmlResults.length > 0) {
      return htmlResults;
    }

    // Fallback 1: Asura custom /comics?query= endpoint
    if (this.key === 'asura') {
      try {
        const asuraUrl = `${this.baseUrl}/comics?page=${pageNum}&name=${encodeURIComponent(cleanQ)}`;
        const { html } = await fetchText(asuraUrl, { referer: `${this.baseUrl}/` });
        const asuraResults = this.parseSearchHtml(html);
        if (asuraResults.length > 0) return asuraResults;
      } catch (err) {
        lastError = err;
      }
    }

    // Fallback 2: WP REST API (used by Natsume-Themesia / Kiryuu v7 & Rawkuma)
    try {
      const wpUrl = `${this.baseUrl}/wp-json/wp/v2/manga?search=${encodeURIComponent(cleanQ)}&page=${pageNum}&per_page=15&_embed=1`;
      const wpItems = await fetchJson(wpUrl, { referer: `${this.baseUrl}/` });
      if (Array.isArray(wpItems) && wpItems.length > 0) {
        const referer = `${this.baseUrl}/`;
        return wpItems
          .map((post) => {
            const id = encodePathId(this.prefix, post.link || `/manga/${post.slug}`, this.baseUrl);
            const title = decodeHtmlEntities(post.title?.rendered || post.slug || '');
            if (!id || !title) return null;
            const rawCover =
              post._embedded?.['wp:featuredmedia']?.[0]?.source_url ||
              post.yoast_head_json?.og_image?.[0]?.url ||
              '';
            return {
              id,
              title,
              cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
              rawCover,
              latestChapter: null,
              language: this.language,
              source: this.key
            };
          })
          .filter(Boolean);
      }
    } catch (err) {
      if (!lastError) lastError = err;
    }

    if (lastError && htmlResults.length === 0) {
      throw lastError;
    }
    return htmlResults;
  }

  /**
   * Parse chapter list items from either detail HTML or Natsume AJAX chapter_list HTML.
   * @param {import('cheerio').CheerioAPI} $
   * @param {string} [mangaRelPath]
   * @returns {Array<object>}
   */
  extractChaptersFromDom($, mangaRelPath = '') {
    const s = this.selectors;
    const chapters = [];
    const seenIds = new Set();

    const pushChapter = ($linkEl, titleText, dateText) => {
      const href = $linkEl.attr('href') || '';
      const chId = encodePathId(this.prefix, href, this.baseUrl);
      if (!chId || seenIds.has(chId)) return;
      seenIds.add(chId);

      const cleanTitle = decodeHtmlEntities(titleText || $linkEl.text() || '');
      const chNum = extractChapterNumber(cleanTitle || href);
      chapters.push({
        id: chId,
        number: chNum,
        title: cleanTitle || `Chapter ${chNum}`,
        date: decodeHtmlEntities(dateText || '') || null
      });
    };

    // 1. Primary Themesia / Komikcast selector
    $(s.chapterList).each((_, el) => {
      const $row = $(el);
      const $link = $row.find(s.chapterLink).first();
      if (!$link.length) return;
      const titleText = s.chapterTitle === s.chapterLink
        ? $link.text()
        : ($row.find(s.chapterTitle).first().text() || $link.text());
      const dateText = $row.find(s.chapterDate).first().text();
      pushChapter($link, titleText, dateText);
    });

    // 2. Fallback: Natsume / AJAX anchor scan scoped to chapter links
    if (chapters.length === 0) {
      const slugHint = mangaRelPath ? mangaRelPath.split('/').pop() : '';
      $('a[href]').each((_, el) => {
        const $a = $(el);
        const href = $a.attr('href') || '';
        if (!/chapter[-_/]?\d+/i.test(href)) return;
        if (slugHint && !href.toLowerCase().includes(slugHint.toLowerCase())) return;
        if ($a.closest('header, nav, footer, .sidebar, #sidebar').length > 0) return;

        const titleText = $a.find('span').first().text() || $a.text();
        const dateText = $a.find('time').first().attr('datetime') || $a.find('time').first().text() || '';
        pushChapter($a, titleText, dateText);
      });
    }

    return chapters;
  }

  /**
   * Parse Themesia / Komikcast manga detail HTML using configured selectors.
   * @param {string} html
   * @param {string} id
   * @returns {object}
   */
  parseDetailHtml(html, id) {
    const $ = cheerio.load(html || '');
    const s = this.selectors;
    const referer = `${this.baseUrl}/`;
    const prefixedId = String(id).startsWith(this.prefix) ? String(id) : `${this.prefix}${id}`;

    const rawTitle =
      $(s.detailTitle).first().text() ||
      $('h1').first().text() ||
      $('meta[property="og:title"]').attr('content') ||
      '';
    const title = decodeHtmlEntities(rawTitle).replace(/\s*[-|]\s*(Kiryuu|Komikcast|Rawkuma|Asura).*$/i, '').trim();

    const $coverEl = $(s.detailCover).first();
    const rawCover =
      this.resolveImgAttr($coverEl) ||
      decodeHtmlEntities($('meta[property="og:image"]').attr('content') || '');
    const cover = rawCover ? buildProxyUrl(rawCover, referer) : '';

    const synopsis = decodeHtmlEntities(
      $(s.detailSynopsis).text() ||
      $('.entry-content p').text() ||
      $('meta[property="og:description"]').attr('content') ||
      ''
    );

    const genres = [];
    $(s.detailGenres).each((_, el) => {
      const g = decodeHtmlEntities($(el).text());
      if (g && !genres.includes(g)) genres.push(g);
    });

    const altRaw = decodeHtmlEntities(
      $('.alternative, .komik_info-content-native, .wd-full span').first().text()
    );
    const altTitles = altRaw
      ? altRaw.split(/[,;|/]/).map((t) => t.trim()).filter((t) => t && t !== title).slice(0, 10)
      : [];

    const infoText = decodeHtmlEntities(
      $('.tsinfo, .spe, .komik_info-content-meta').text()
    ).toLowerCase();
    let status = 'ongoing';
    if (infoText.includes('completed') || infoText.includes('tamat') || infoText.includes('end')) {
      status = 'completed';
    } else if (infoText.includes('hiatus')) {
      status = 'hiatus';
    }

    let relPath = '';
    try {
      relPath = decodePathId(this.prefix, prefixedId);
    } catch (_) {}

    const chapters = this.extractChaptersFromDom($, relPath);

    return {
      id: prefixedId,
      title: title || 'Unknown Title',
      altTitles,
      synopsis: synopsis || 'No synopsis available.',
      cover,
      rawCover,
      status,
      genres,
      language: this.language,
      source: this.key,
      chapters
    };
  }

  /**
   * Fetch manga detail and full chapter list for a given ID.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async getDetail(id) {
    const relPath = decodePathId(this.prefix, id);
    const candidatePaths = relPath.includes('/')
      ? [relPath]
      : this.key === 'komikcast'
      ? [`komik/${relPath}`, `manga/${relPath}`]
      : this.key === 'asura'
      ? [`comics/${relPath}`, `manga/${relPath}`]
      : [`manga/${relPath}`];

    let html = '';
    let lastError = null;
    for (const candidate of candidatePaths) {
      const url = `${this.baseUrl}/${candidate}/`.replace(/([^:])\/\/+$/, '$1/');
      try {
        const res = await fetchText(url, { referer: `${this.baseUrl}/`, timeoutMs: 8500 });
        html = res.html;
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (!html) {
      throw lastError || new Error(`Detail komik ${this.name} tidak ditemukan.`);
    }

    const detail = this.parseDetailHtml(html, id);

    // Fallback for Natsume-Themesia sites loading chapters asynchronously via admin-ajax.php
    if (detail.chapters.length === 0) {
      const mangaIdMatch =
        html.match(/manga_id=(\d+)/i) ||
        html.match(/postid-(\d+)/i) ||
        html.match(/"postId":\s*(\d+)/i);
      if (mangaIdMatch) {
        try {
          const ajaxUrl = `${this.baseUrl}/wp-admin/admin-ajax.php?manga_id=${mangaIdMatch[1]}&page=1&action=chapter_list`;
          const { html: ajaxHtml } = await fetchText(ajaxUrl, {
            referer: `${this.baseUrl}/`,
            headers: { 'X-Requested-With': 'XMLHttpRequest' },
            timeoutMs: 7000
          });
          const $ajax = cheerio.load(ajaxHtml);
          const ajaxChapters = this.extractChaptersFromDom($ajax, relPath);
          if (ajaxChapters.length > 0) {
            detail.chapters = ajaxChapters;
          }
        } catch (_) {}
      }
    }

    return detail;
  }

  /**
   * Extract ordered chapter image URLs from HTML.
   * Priority 1: `ts_reader.run({...});` JSON payload (`data.sources[0].images`).
   * Priority 2: DOM fallback (`readerImages` selector or Natsume reader container), filtering junk images.
   * @param {string} html
   * @returns {string[]}
   */
  parseChapterImagesHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const seen = new Set();
    const images = [];

    const addImage = (rawUrl) => {
      const abs = resolveAbsoluteUrl(rawUrl, this.baseUrl);
      if (!abs || isJunkReaderImage(abs) || seen.has(abs)) return;
      seen.add(abs);
      images.push(abs);
    };

    // Priority 1: Parse ts_reader.run({...}); JSON
    const tsMatch = html.match(/ts_reader\.run\((\{.*?\})\);/s);
    if (tsMatch && tsMatch[1]) {
      try {
        const parsed = JSON.parse(tsMatch[1]);
        const primarySource = Array.isArray(parsed?.sources) ? parsed.sources[0] : null;
        if (primarySource && Array.isArray(primarySource.images)) {
          for (const imgUrl of primarySource.images) {
            addImage(imgUrl);
          }
        }
      } catch (_) {}
    }

    if (images.length > 0) {
      return images;
    }

    // Priority 2: DOM Fallback
    const $ = cheerio.load(html);
    const s = this.selectors;
    const selectorCandidates = [s.readerImages, 'main section img, article img, .chapter-content img'].filter(Boolean);

    for (const sel of selectorCandidates) {
      $(sel).each((_, el) => {
        const abs = this.resolveImgAttr($(el));
        if (abs && !isJunkReaderImage(abs) && !seen.has(abs)) {
          seen.add(abs);
          images.push(abs);
        }
      });
      if (images.length > 0) break;
    }

    return images;
  }

  /**
   * Fetch ordered chapter image URLs along with required Referer header.
   * @param {string} chapterId
   * @returns {Promise<{ images: string[], referer: string, headers: { referer: string }, source: string, language: string }>}
   */
  async getChapterImages(chapterId) {
    const relPath = decodePathId(this.prefix, chapterId);
    const url = `${this.baseUrl}/${relPath}/`;
    const referer = `${this.baseUrl}/`;

    const { html } = await fetchText(url, { referer, timeoutMs: 9000 });
    const images = this.parseChapterImagesHtml(html);

    if (images.length === 0) {
      throw new Error(`Halaman gambar chapter ${this.name} tidak ditemukan.`);
    }

    return {
      images,
      referer,
      headers: { referer },
      source: this.key,
      language: this.language
    };
  }
}

module.exports = ThemesiaScraper;
