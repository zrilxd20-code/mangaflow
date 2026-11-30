// ===================================================
// Multi-Language Provider & Themesia/Madara Architecture Tests
// ===================================================

const http = require('http');
const app = require('../server');
const providers = require('../providers');
const ThemesiaScraper = require('../providers/base/ThemesiaScraper');
const MadaraScraper = require('../providers/base/MadaraScraper');
const { THEMESIA_PROVIDERS } = require('../providers/base/themesiaConfig');

async function runProviderTests() {
  console.log('\n====================================================');
  console.log('🌐 MEMULAI PENGUJIAN ARSITEKTUR 8 PROVIDER MULTI-BAHASA');
  console.log('====================================================\n');

  let passed = 0;
  let total = 0;

  function assertTest(name, condition, detail = '') {
    total++;
    if (condition) {
      passed++;
      console.log(`  🟢 [PASS] ${name}${detail ? ' - ' + detail : ''}`);
    } else {
      console.error(`  🔴 [FAIL] ${name}${detail ? ' - ' + detail : ''}`);
    }
  }

  // ----------------------------------------------------
  // [1/4] THEMESIA DEFAULT & KOMIKCAST OVERRIDE SELECTORS
  // ----------------------------------------------------
  console.log('--- [1/4] UJI SELECTOR THEMESIA & KOMIKCAST OVERRIDE ---');
  const kiryuuScraper = new ThemesiaScraper(THEMESIA_PROVIDERS.kiryuu);
  const komikcastScraper = new ThemesiaScraper(THEMESIA_PROVIDERS.komikcast);

  const themesiaSearchFixture = `
    <div class="listupd">
      <div class="bs"><div class="bsx">
        <a href="https://v7.kiryuu.to/manga/solo-swordmaster/" title="Solo Swordmaster">
          <img src="https://v7.kiryuu.to/loading.gif" data-src="https://v7.kiryuu.to/cover.jpg" />
          <div class="tt">Solo Swordmaster</div>
          <div class="epxs">Chapter 28</div>
        </a>
      </div></div>
    </div>
  `;
  const parsedThSearch = kiryuuScraper.parseSearchHtml(themesiaSearchFixture);
  assertTest(
    'Themesia Default Search: .listupd .bs .bsx & Prioritas data-src > src',
    parsedThSearch.length === 1 &&
    parsedThSearch[0].title === 'Solo Swordmaster' &&
    parsedThSearch[0].cover.includes(encodeURIComponent('https://v7.kiryuu.to/cover.jpg')) &&
    !parsedThSearch[0].cover.includes('loading.gif') &&
    parsedThSearch[0].latestChapter === '28' &&
    parsedThSearch[0].language === 'id' &&
    parsedThSearch[0].source === 'kiryuu'
  );

  const komikcastSearchFixture = `
    <div class="list-update_item">
      <a href="https://komikcast.bz/komik/solo-max-level-newbie/">
        <img data-src="https://komikcast.bz/thumb.webp" src="https://komikcast.bz/spinner.gif" />
        <h3 class="title">Solo Max-Level Newbie</h3>
        <div class="chapter">Ch. 150</div>
      </a>
    </div>
  `;
  const parsedKcSearch = komikcastScraper.parseSearchHtml(komikcastSearchFixture);
  assertTest(
    'Komikcast Override Search: .list-update_item & .title',
    parsedKcSearch.length === 1 &&
    parsedKcSearch[0].title === 'Solo Max-Level Newbie' &&
    parsedKcSearch[0].cover.includes(encodeURIComponent('https://komikcast.bz/thumb.webp')) &&
    parsedKcSearch[0].latestChapter === '150' &&
    parsedKcSearch[0].language === 'id'
  );

  const komikcastDetailFixture = `
    <h1 class="komik_info-content-body-title">Solo Max-Level Newbie Bahasa Indonesia</h1>
    <div class="komik_info-content-thumbnail"><img data-src="https://komikcast.bz/poster.jpg" src="blank.gif"></div>
    <div class="komik_info-description-sinopsis"><p>Jinhyuk sang veteran menara.</p></div>
    <div class="komik_info-content-genre"><a>Action</a><a>Fantasy</a></div>
    <div class="komik_info-content-meta"><span>Status: Ongoing</span></div>
    <ul id="chapter-wrapper">
      <li class="komik_info-chapters-item">
        <a class="chapter-link-item" href="https://komikcast.bz/chapter/solo-max-chapter-150/">Chapter 150</a>
        <div class="chapter-link-time">2 jam lalu</div>
      </li>
    </ul>
  `;
  const parsedKcDetail = komikcastScraper.parseDetailHtml(komikcastDetailFixture, 'komikcast-komik--solo-max-level-newbie');
  assertTest(
    'Komikcast Override Detail: Metadata + Chapters #chapter-wrapper li.komik_info-chapters-item',
    parsedKcDetail.title === 'Solo Max-Level Newbie Bahasa Indonesia' &&
    parsedKcDetail.genres.includes('Action') &&
    parsedKcDetail.synopsis.includes('Jinhyuk') &&
    parsedKcDetail.chapters.length === 1 &&
    parsedKcDetail.chapters[0].number === '150' &&
    parsedKcDetail.chapters[0].date === '2 jam lalu'
  );

  // ----------------------------------------------------
  // [2/4] TS_READER JSON EXTRACTION & DOM FALLBACK FILTERING
  // ----------------------------------------------------
  console.log('\n--- [2/4] UJI EKSTRAKSI READER JSON (ts_reader.run) & DOM FALLBACK ---');
  const tsReaderFixture = `
    <html><body>
      <div id="readerarea"><img src="https://v7.kiryuu.to/fallback-only.jpg" /></div>
      <script>
        ts_reader.run({"post_id":123,"sources":[{"source":"Server1","images":["https://cdn.kiryuu.io/p1.jpg","https://cdn.kiryuu.io/loading.gif","https://cdn.kiryuu.io/p2.jpg","https://s10.histats.com/0.gif"]}]});
      </script>
    </body></html>
  `;
  const tsImages = kiryuuScraper.parseChapterImagesHtml(tsReaderFixture);
  assertTest(
    'Prioritas Ekstraksi ts_reader.run JSON > DOM & Filter loading/histats',
    tsImages.length === 2 &&
    tsImages[0] === 'https://cdn.kiryuu.io/p1.jpg' &&
    tsImages[1] === 'https://cdn.kiryuu.io/p2.jpg'
  );

  const domFallbackFixture = `
    <div class="main-reading-area">
      <img data-src="https://komikcast.bz/img/01.jpg" src="https://komikcast.bz/loading.png" />
      <img src="https://komikcast.bz/histats-tracker.gif" />
      <img data-src="https://komikcast.bz/img/02.jpg" />
    </div>
  `;
  const kcFallbackImages = komikcastScraper.parseChapterImagesHtml(domFallbackFixture);
  assertTest(
    'DOM Fallback (.main-reading-area img) Prioritaskan data-src & Tolak loading/histats',
    kcFallbackImages.length === 2 &&
    kcFallbackImages[0] === 'https://komikcast.bz/img/01.jpg' &&
    kcFallbackImages[1] === 'https://komikcast.bz/img/02.jpg'
  );

  const madaraScraper = new MadaraScraper({
    key: 'shinigami',
    name: 'Shinigami ID',
    baseUrl: 'https://shinigami.ae',
    language: 'id',
    prefix: 'shinigami-'
  });
  const madaraChaptersFixture = `
    <ul class="main version-chap">
      <li class="wp-manga-chapter">
        <a href="https://shinigami.ae/series/solo-leveling/chapter-10/">Chapter 10</a>
        <span class="chapter-release-date"><i>Nov 20, 2026</i></span>
      </li>
    </ul>
  `;
  const madaraChs = madaraScraper.parseAjaxChaptersHtml(madaraChaptersFixture);
  const madaraImgs = madaraScraper.parseChapterImagesHtml(
    '<div class="reading-content"><div class="page-break"><img data-src="https://shinigami.ae/ch/1.webp" /></div></div>'
  );
  assertTest(
    'Madara Base Scraper (Shinigami ID): AJAX Chapter List & Reading Content Images',
    madaraChs.length === 1 &&
    madaraChs[0].number === '10' &&
    madaraImgs.length === 1 &&
    madaraImgs[0] === 'https://shinigami.ae/ch/1.webp'
  );

  // ----------------------------------------------------
  // [3/4] REGISTRY SCHEMA & PROMISE.ALLSETTLED FAULT TOLERANCE
  // ----------------------------------------------------
  console.log('\n--- [3/4] UJI REGISTRY 8 PROVIDER & ISOLASI ERROR (Promise.allSettled) ---');
  const allList = providers.listProviders();
  const keys = allList.map((p) => p.key);
  const expectedKeys = ['kiryuu', 'komikcast', 'shinigami', 'comick', 'weebcentral', 'asura', 'rawkuma', 'klz9'];
  assertTest(
    'Registry Mencakup Seluruh 8 Provider Baru (ID, EN, JP Raw)',
    expectedKeys.every((k) => keys.includes(k)) &&
    providers.listProviders('id').some((p) => p.key === 'comick') &&
    providers.listProviders('jp').map((p) => p.key).includes('rawkuma') &&
    providers.listProviders('jp').map((p) => p.key).includes('klz9')
  );

  const mockRegistry = {
    broken_one: {
      key: 'broken_one',
      name: 'Broken Provider',
      language: 'id',
      supportedLanguages: ['id'],
      baseUrl: 'https://komikcast.bz',
      prefix: 'broken-',
      scraper: {
        search: async () => {
          throw new Error('Simulasi timeout / 502 server mati');
        }
      }
    },
    healthy_one: {
      key: 'healthy_one',
      name: 'Healthy Provider',
      language: 'id',
      supportedLanguages: ['id'],
      baseUrl: 'https://v7.kiryuu.to',
      prefix: 'kiryuu-',
      scraper: {
        search: async () => [
          {
            id: 'kiryuu-manga--solo-test',
            title: 'Solo Test',
            cover: '/api/proxy/image?url=https%3A%2F%2Fv7.kiryuu.to%2Fcover.jpg&referer=https%3A%2F%2Fv7.kiryuu.to%2F',
            latestChapter: '12',
            language: 'id',
            source: 'kiryuu'
          }
        ]
      }
    }
  };
  const settledOut = await providers.searchMultiProviders('solo', { lang: 'id', registry: mockRegistry });
  assertTest(
    'Promise.allSettled Tahan Gagal: Provider Sehat Tetap Mengembalikan Hasil Saat Provider Lain Error',
    settledOut.results.length === 1 &&
    settledOut.results[0].title === 'Solo Test' &&
    Boolean(settledOut.providerErrors.broken_one)
  );

  // ----------------------------------------------------
  // [4/4] LIVE HTTP INTEGRATION AGAINST SERVER.JS
  // ----------------------------------------------------
  console.log('\n--- [4/4] UJI INTEGRASI LIVE HTTP SERVER (ID, EN, JP & DYNAMIC REFERER PROXY) ---');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const baseUrl = `http://localhost:${server.address().port}`;

  try {
    const rProvList = await fetch(`${baseUrl}/api/providers`);
    const jProvList = await rProvList.json();
    assertTest(
      'GET /api/providers Mengembalikan Daftar 8 Provider dengan Tag Bahasa (id, en, jp)',
      rProvList.status === 200 && jProvList.success === true && jProvList.total === 8
    );

    // Live EN: WeebCentral
    const rWcSearch = await fetch(`${baseUrl}/api/providers/weebcentral/search?q=Solo+Leveling`);
    const jWcSearch = await rWcSearch.json();
    const wcItem = jWcSearch.data?.[0];
    let wcDetailOk = false;
    let wcImgOk = false;
    let dynamicProxyOk = false;
    if (wcItem && wcItem.id) {
      const rWcDet = await fetch(`${baseUrl}/api/providers/weebcentral/detail/${encodeURIComponent(wcItem.id)}`);
      const jWcDet = await rWcDet.json();
      const ch0 = jWcDet.data?.chapters?.[jWcDet.data.chapters.length - 1];
      wcDetailOk = rWcDet.status === 200 && jWcDet.data?.language === 'en' && (jWcDet.data?.chapters?.length || 0) >= 150;
      if (ch0?.id) {
        const rWcCh = await fetch(`${baseUrl}/api/providers/weebcentral/chapter/${encodeURIComponent(ch0.id)}`);
        const jWcCh = await rWcCh.json();
        const firstUrl = jWcCh.data?.images?.[0];
        wcImgOk = rWcCh.status === 200 && (jWcCh.data?.images?.length || 0) >= 5 && jWcCh.data?.headers?.referer === 'https://weebcentral.com/';
        if (firstUrl) {
          const rDynImg = await fetch(
            `${baseUrl}/api/proxy/image?url=${encodeURIComponent(firstUrl)}&referer=${encodeURIComponent(jWcCh.data.referer)}`
          );
          const ct = rDynImg.headers.get('content-type') || '';
          dynamicProxyOk = rDynImg.status === 200 && ct.startsWith('image/');
        }
      }
    }
    assertTest(
      'Live EN (WeebCentral): Search + Detail (150+ Ch) + Chapter Images + Dynamic Referer Image Proxy',
      Boolean(wcItem) && wcDetailOk && wcImgOk && dynamicProxyOk
    );

    // Security check on forged Referer in /api/proxy/image
    const rBadRef = await fetch(
      `${baseUrl}/api/proxy/image?url=${encodeURIComponent('https://weebcentral.com/static/images/chapter-badge-official.svg')}&referer=${encodeURIComponent('http://127.0.0.1:8080/evil')}`
    );
    assertTest(
      'Keamanan Dynamic Referer Proxy: Tolak Referer Privat / Tak Terotorisasi (HTTP 403)',
      rBadRef.status === 403
    );

    // Live ID: Kiryuu
    const rKrSearch = await fetch(`${baseUrl}/api/providers/kiryuu/search?q=solo`);
    const jKrSearch = await rKrSearch.json();
    const krItem = jKrSearch.data?.[0];
    let krDetailOk = false;
    let krImgOk = false;
    if (krItem && krItem.id) {
      const rKrDet = await fetch(`${baseUrl}/api/providers/kiryuu/detail/${encodeURIComponent(krItem.id)}`);
      const jKrDet = await rKrDet.json();
      const chKr = jKrDet.data?.chapters?.[0];
      krDetailOk = rKrDet.status === 200 && jKrDet.data?.language === 'id' && (jKrDet.data?.chapters?.length || 0) >= 1;
      if (chKr?.id) {
        const rKrCh = await fetch(`${baseUrl}/api/providers/kiryuu/chapter/${encodeURIComponent(chKr.id)}`);
        const jKrCh = await rKrCh.json();
        krImgOk = rKrCh.status === 200 && (jKrCh.data?.images?.length || 0) >= 3 && jKrCh.data?.referer === 'https://v7.kiryuu.to/';
      }
    }
    assertTest(
      'Live ID (Kiryuu): Search + Detail Sub Indo + Ekstraksi Gambar Chapter & Referer',
      Boolean(krItem) && krDetailOk && krImgOk
    );

    // Live JP Raw: Rawkuma
    const rRkSearch = await fetch(`${baseUrl}/api/providers/rawkuma/search?q=conan`);
    const jRkSearch = await rRkSearch.json();
    const rkItem = jRkSearch.data?.[0];
    let rkDetailOk = false;
    let rkImgOk = false;
    if (rkItem && rkItem.id) {
      const rRkDet = await fetch(`${baseUrl}/api/providers/rawkuma/detail/${encodeURIComponent(rkItem.id)}`);
      const jRkDet = await rRkDet.json();
      const chRk = jRkDet.data?.chapters?.[0];
      rkDetailOk = rRkDet.status === 200 && jRkDet.data?.language === 'jp' && (jRkDet.data?.chapters?.length || 0) >= 1;
      if (chRk?.id) {
        const rRkCh = await fetch(`${baseUrl}/api/providers/rawkuma/chapter/${encodeURIComponent(chRk.id)}`);
        const jRkCh = await rRkCh.json();
        rkImgOk = rRkCh.status === 200 && (jRkCh.data?.images?.length || 0) >= 3 && jRkCh.data?.referer === 'https://rawkuma.net/';
      }
    }
    assertTest(
      'Live JP Raw (Rawkuma): Search + Detail Raw JP + Ekstraksi Gambar Chapter & Referer',
      Boolean(rkItem) && rkDetailOk && rkImgOk
    );
  } finally {
    server.close();
  }

  console.log('\n====================================================');
  console.log(`📊 HASIL PENGUJIAN PROVIDER MULTI-BAHASA: ${passed} DARI ${total} TEST LULUS (${Math.round((passed / total) * 100)}%)`);
  console.log('====================================================\n');

  if (passed !== total) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runProviderTests();
