// ===================================================
// Madara WordPress Theme Base Scraper Class
// Supports Shinigami ID & WordPress Madara HTML / AJAX chapter loaders
// ===================================================

const cheerio = require('cheerio');
const {
  decodeHtmlEntities,
  resolveAbsoluteUrl,
  fetchText,
  encodePathId,
  decodePathId,
  buildProxyUrl,
  extractChapterNumber,
  isJunkReaderImage
} = require('./providerUtils');

class MadaraScraper {
  /**
   * @param {object} config
   */
  constructor(config) {
    if (!config || !config.key || !config.baseUrl) {
      throw new Error('MadaraScraper memerlukan konfigurasi provider yang valid.');
    }
    this.key = config.key;
    this.name = config.name || config.key;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.language = config.language || 'id';
    this.prefix = config.prefix || `${this.key}-`;
  }

  resolveImgAttr($img) {
    if (!$img || !$img.length) return '';
    const candidates = [
      $img.attr('data-src'),
      $img.attr('data-lazy-src'),
      $img.attr('data-full-url'),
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

  parseSearchHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const $ = cheerio.load(html);
    const referer = `${this.baseUrl}/`;
    const results = [];
    const seenIds = new Set();

    $('.c-tabs-item__content, .page-item-detail').each((_, el) => {
      const $card = $(el);
      const $link = $card.find('.post-title h3 a, .post-title h4 a, .post-title a, .tab-thumb a').first();
      const href = $link.attr('href') || '';
      const id = encodePathId(this.prefix, href, this.baseUrl);
      if (!id || seenIds.has(id)) return;
      seenIds.add(id);

      const title = decodeHtmlEntities($link.text() || $link.attr('title') || '');
      if (!title) return;

      const rawCover = this.resolveImgAttr($card.find('.tab-thumb img, .item-thumb img, img').first());
      const latestText = decodeHtmlEntities($card.find('.latest-chap .chapter a, .chapter-item .chapter a').first().text());
      const latestChapter = latestText ? extractChapterNumber(latestText) : null;

      results.push({
        id,
        title,
        cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
        rawCover,
        latestChapter: latestChapter && latestChapter !== '0' ? latestChapter : null,
        language: this.language,
        source: this.key
      });
    });

    return results;
  }

  async search(query, page = 1) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pagePrefix = pageNum > 1 ? `/page/${pageNum}` : '';
    const url = `${this.baseUrl}${pagePrefix}/?s=${encodeURIComponent(cleanQ)}&post_type=wp-manga`;
    const { html } = await fetchText(url, { referer: `${this.baseUrl}/` });
    return this.parseSearchHtml(html);
  }

  parseAjaxChaptersHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const $ = cheerio.load(html);
    const chapters = [];
    const seen = new Set();

    $('li.wp-manga-chapter, .listing-chapters_wrap li').each((_, el) => {
      const $row = $(el);
      const $link = $row.find('a').first();
      const href = $link.attr('href') || '';
      const chId = encodePathId(this.prefix, href, this.baseUrl);
      if (!chId || seen.has(chId)) return;
      seen.add(chId);

      const title = decodeHtmlEntities($link.text());
      const num = extractChapterNumber(title || href);
      const date = decodeHtmlEntities($row.find('.chapter-release-date i, .chapter-release-date').first().text()) || null;

      chapters.push({
        id: chId,
        number: num,
        title: title || `Chapter ${num}`,
        date
      });
    });

    return chapters;
  }

  parseDetailHtml(html, id) {
    const $ = cheerio.load(html || '');
    const referer = `${this.baseUrl}/`;
    const prefixedId = String(id).startsWith(this.prefix) ? String(id) : `${this.prefix}${id}`;

    const title = decodeHtmlEntities(
      $('.post-title h1').first().text() ||
      $('h1').first().text() ||
      $('meta[property="og:title"]').attr('content') ||
      ''
    );

    const rawCover =
      this.resolveImgAttr($('.summary_image img').first()) ||
      decodeHtmlEntities($('meta[property="og:image"]').attr('content') || '');

    const synopsis = decodeHtmlEntities(
      $('.summary__content p, .description-summary .summary__content').text() ||
      $('meta[property="og:description"]').attr('content') ||
      ''
    );

    const genres = [];
    $('.genres-content a').each((_, el) => {
      const g = decodeHtmlEntities($(el).text());
      if (g && !genres.includes(g)) genres.push(g);
    });

    let altTitles = [];
    let status = 'ongoing';
    $('.post-content_item').each((_, el) => {
      const heading = decodeHtmlEntities($(el).find('.summary-heading').text()).toLowerCase();
      const val = decodeHtmlEntities($(el).find('.summary-content').text());
      if (!val) return;
      if (heading.includes('alternative') || heading.includes('alternatif')) {
        altTitles = val.split(/[,;|/]/).map((t) => t.trim()).filter((t) => t && t !== title).slice(0, 10);
      } else if (heading.includes('status')) {
        const lower = val.toLowerCase();
        if (lower.includes('completed') || lower.includes('tamat') || lower.includes('end')) status = 'completed';
        else if (lower.includes('hiatus')) status = 'hiatus';
      }
    });

    const chapters = this.parseAjaxChaptersHtml(html);

    return {
      id: prefixedId,
      title: title || 'Unknown Title',
      altTitles,
      synopsis: synopsis || 'No synopsis available.',
      cover: rawCover ? buildProxyUrl(rawCover, referer) : '',
      rawCover,
      status,
      genres,
      language: this.language,
      source: this.key,
      chapters
    };
  }

  async getDetail(id) {
    const relPath = decodePathId(this.prefix, id);
    const mangaPath = relPath.includes('/') ? relPath : `manga/${relPath}`;
    const detailUrl = `${this.baseUrl}/${mangaPath}/`;
    const { html } = await fetchText(detailUrl, { referer: `${this.baseUrl}/`, timeoutMs: 8500 });
    const detail = this.parseDetailHtml(html, id);

    // Madara AJAX chapter fallback (`POST {detailUrl}ajax/chapters/` then `admin-ajax.php`)
    if (detail.chapters.length === 0) {
      try {
        const { html: ajaxHtml } = await fetchText(`${detailUrl}ajax/chapters/`, {
          method: 'POST',
          referer: detailUrl,
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
          timeoutMs: 7500
        });
        detail.chapters = this.parseAjaxChaptersHtml(ajaxHtml);
      } catch (_) {}
    }

    if (detail.chapters.length === 0) {
      const $ = cheerio.load(html);
      const postId = $('#manga-chapters-holder').attr('data-id') || (html.match(/manga_id\s*[:=]\s*['"]?(\d+)/i) || [])[1];
      if (postId) {
        try {
          const { html: wpAjaxHtml } = await fetchText(`${this.baseUrl}/wp-admin/admin-ajax.php`, {
            method: 'POST',
            referer: detailUrl,
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'X-Requested-With': 'XMLHttpRequest'
            },
            body: `action=manga_get_chapters&manga=${encodeURIComponent(postId)}`,
            timeoutMs: 7500
          });
          detail.chapters = this.parseAjaxChaptersHtml(wpAjaxHtml);
        } catch (_) {}
      }
    }

    return detail;
  }

  parseChapterImagesHtml(html) {
    if (!html || typeof html !== 'string') return [];
    const $ = cheerio.load(html);
    const images = [];
    const seen = new Set();

    $('.reading-content .page-break img, .reading-content img.wp-manga-chapter-img, .reading-content img').each((_, el) => {
      const abs = this.resolveImgAttr($(el));
      if (!abs || isJunkReaderImage(abs) || seen.has(abs)) return;
      seen.add(abs);
      images.push(abs);
    });

    return images;
  }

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

module.exports = MadaraScraper;
