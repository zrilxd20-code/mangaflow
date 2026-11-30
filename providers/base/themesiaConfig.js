// ===================================================
// Themesia / MangaStream Provider Configurations & Selector Maps
// ===================================================

const DEFAULT_THEMESIA_SELECTORS = {
  searchPath: '/?s=',
  listCard: '.listupd .bs .bsx',
  listTitle: '.tt',
  listCover: 'img',
  listLink: 'a',
  detailTitle: 'h1.entry-title',
  detailCover: '.thumb img',
  detailSynopsis: '.entry-content[itemprop="description"]',
  detailGenres: '.mgen a',
  chapterList: '#chapterlist ul li',
  chapterLink: '.eph-num a',
  chapterTitle: '.chapternum',
  chapterDate: '.chapterdate',
  readerImages: '#readerarea img'
};

const KOMIKCAST_OVERRIDES = {
  listCard: '.list-update_item',
  listTitle: '.title',
  detailTitle: 'h1.komik_info-content-body-title',
  detailCover: '.komik_info-content-thumbnail img',
  detailSynopsis: '.komik_info-description-sinopsis',
  detailGenres: '.komik_info-content-genre a',
  chapterList: '#chapter-wrapper li.komik_info-chapters-item',
  chapterLink: 'a.chapter-link-item',
  chapterTitle: 'a.chapter-link-item',
  chapterDate: '.chapter-link-time',
  readerImages: '.main-reading-area img'
};

const THEMESIA_PROVIDERS = {
  kiryuu: {
    key: 'kiryuu',
    name: 'Kiryuu',
    baseUrl: 'https://v7.kiryuu.to',
    language: 'id',
    prefix: 'kiryuu-',
    selectors: { ...DEFAULT_THEMESIA_SELECTORS }
  },
  komikcast: {
    key: 'komikcast',
    name: 'Komikcast',
    baseUrl: 'https://komikcast.bz',
    language: 'id',
    prefix: 'komikcast-',
    selectors: { ...DEFAULT_THEMESIA_SELECTORS, ...KOMIKCAST_OVERRIDES }
  },
  asura: {
    key: 'asura',
    name: 'Asura Scans',
    baseUrl: 'https://asurascans.com',
    language: 'en',
    prefix: 'asura-',
    selectors: { ...DEFAULT_THEMESIA_SELECTORS }
  },
  rawkuma: {
    key: 'rawkuma',
    name: 'Rawkuma',
    baseUrl: 'https://rawkuma.net',
    language: 'jp',
    prefix: 'rawkuma-',
    selectors: { ...DEFAULT_THEMESIA_SELECTORS }
  }
};

module.exports = {
  DEFAULT_THEMESIA_SELECTORS,
  KOMIKCAST_OVERRIDES,
  THEMESIA_PROVIDERS
};
