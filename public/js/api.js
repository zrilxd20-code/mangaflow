// ===================================================
// MangaFlow API Client with Anti-Fail & Fallback Logic
// ===================================================

const Api = {
  baseUrl: '/api',

  token: null,
  _cache: new Map(),
  _inflight: new Map(),

  setToken(token) {
    this.token = token;
  },

  _getCached(key) {
    const entry = this._cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this._cache.delete(key);
      return null;
    }
    return entry.data;
  },

  _setCached(key, data, ttlMs) {
    if (!ttlMs || ttlMs <= 0) return;
    if (this._cache.size > 120) {
      const firstKey = this._cache.keys().next().value;
      if (firstKey) this._cache.delete(firstKey);
    }
    this._cache.set(key, { data, expiresAt: Date.now() + ttlMs });
  },

  async request(endpoint, options = {}) {
    const { cacheTtl = 0, ...fetchOptions } = options;
    const isGet = !fetchOptions.method || fetchOptions.method.toUpperCase() === 'GET';
    const cacheKey = isGet && cacheTtl > 0 ? endpoint : null;

    if (cacheKey) {
      const hit = this._getCached(cacheKey);
      if (hit) return hit;
      if (!fetchOptions.signal && this._inflight.has(cacheKey)) {
        return this._inflight.get(cacheKey);
      }
    }

    const exec = (async () => {
      try {
        const headers = {
          'Content-Type': 'application/json',
          ...(fetchOptions.headers || {})
        };

        if (this.token) {
          headers['Authorization'] = `Bearer ${this.token}`;
        }

        const res = await fetch(`${this.baseUrl}${endpoint}`, {
          ...fetchOptions,
          headers
        });

        if (!res.ok) {
          const errorData = await res.json().catch(() => ({ error: res.statusText }));
          const apiErr = new Error(errorData.error || `HTTP ${res.status}`);
          apiErr.status = res.status;
          throw apiErr;
        }
        const json = await res.json();
        if (cacheKey && json && json.success) {
          this._setCached(cacheKey, json, cacheTtl);
        }
        return json;
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.error(`[API Error] ${endpoint}:`, err);
        }
        throw err;
      } finally {
        if (cacheKey) this._inflight.delete(cacheKey);
      }
    })();

    if (cacheKey && !fetchOptions.signal) {
      this._inflight.set(cacheKey, exec);
    }
    return exec;
  },

  // ---------------- Authentication & Cloud Sync ----------------
  async register(username, email, password) {
    return this.request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, email, password })
    });
  },

  async login(identifier, password) {
    return this.request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier, password })
    });
  },

  async getMe() {
    return this.request('/auth/me');
  },

  async syncUserData(bookmarks, history, options = {}) {
    return this.request('/auth/sync', {
      method: 'POST',
      body: JSON.stringify({
        bookmarks,
        history,
        ...options
      })
    });
  },

  async getStorageInfo() {
    return this.request('/auth/storage-info');
  },

  async logout() {
    try {
      await this.request('/auth/logout', { method: 'POST' });
    } catch (_) {}
    this.token = null;
  },

  // ---------------- Community Social (Likes, Ratings, Comments) ----------------
  async getMangaSocial(mangaId) {
    return this.request(`/manga/${encodeURIComponent(mangaId)}/social`);
  },

  async toggleMangaLike(mangaId) {
    return this.request(`/manga/${encodeURIComponent(mangaId)}/like`, {
      method: 'POST'
    });
  },

  async rateManga(mangaId, score) {
    return this.request(`/manga/${encodeURIComponent(mangaId)}/rate`, {
      method: 'POST',
      body: JSON.stringify({ score })
    });
  },

  async addMangaComment(mangaId, text) {
    return this.request(`/manga/${encodeURIComponent(mangaId)}/comments`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
  },

  async deleteMangaComment(mangaId, commentId) {
    return this.request(`/manga/${encodeURIComponent(mangaId)}/comments/${encodeURIComponent(commentId)}`, {
      method: 'DELETE'
    });
  },

  // 1. Trending
  async getTrending(type = 'all') {
    const typeQs = type && type !== 'all' ? `?type=${encodeURIComponent(type)}` : '';
    return this.request(`/trending${typeQs}`, { cacheTtl: 5 * 60 * 1000 });
  },

  // 2. Latest Updates
  async getLatest(page = 1, type = 'all') {
    const typeQs = type && type !== 'all' ? `&type=${encodeURIComponent(type)}` : '';
    return this.request(`/latest?page=${page}${typeQs}`, { cacheTtl: 3 * 60 * 1000 });
  },

  // 3. Search with filters
  async search(params = {}, signal = null) {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.tags) qs.set('tags', params.tags);
    if (params.status) qs.set('status', params.status);
    if (params.sort) qs.set('sort', params.sort);
    if (params.type && params.type !== 'all') qs.set('type', params.type);
    if (params.lang) qs.set('lang', params.lang);
    if (params.page) qs.set('page', params.page);
    if (params.limit) qs.set('limit', params.limit);

    const opts = { cacheTtl: 2 * 60 * 1000 };
    if (signal) opts.signal = signal;
    return this.request(`/search?${qs.toString()}`, opts);
  },

  // 3b. Unified Smart Hybrid Search (MangaDex + MangaPill Auto-Merge)
  async searchHybrid(params = {}, signal = null) {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.tags) qs.set('tags', params.tags);
    if (params.status) qs.set('status', params.status);
    if (params.sort) qs.set('sort', params.sort);
    if (params.type && params.type !== 'all') qs.set('type', params.type);
    if (params.lang) qs.set('lang', params.lang);
    if (params.page) qs.set('page', params.page);
    if (params.limit) qs.set('limit', params.limit);

    const opts = { cacheTtl: 2 * 60 * 1000 };
    if (signal) opts.signal = signal;
    return this.request(`/hybrid/search?${qs.toString()}`, opts);
  },

  // 4. Tags
  async getTags() {
    return this.request('/tags', { cacheTtl: 30 * 60 * 1000 });
  },

  // 4b. Random Manga
  async getRandomManga(type = 'all') {
    const typeQs = type && type !== 'all' ? `?type=${encodeURIComponent(type)}` : '';
    return this.request(`/random${typeQs}`);
  },

  // Warm manga detail & chapters into memory cache on hover/touch for instant navigation
  _prefetchedIds: new Set(),
  prefetchManga(id, lang = 'en,id') {
    if (!id || this._prefetchedIds.has(id)) return;
    if (typeof navigator !== 'undefined' && navigator.connection && navigator.connection.saveData) {
      return;
    }
    this._prefetchedIds.add(id);
    if (this._prefetchedIds.size > 60) {
      const oldest = this._prefetchedIds.values().next().value;
      if (oldest) this._prefetchedIds.delete(oldest);
    }
    const run = () => {
      this.getManga(id).catch(() => {});
      this.getChapters(id, lang).catch(() => {});
    };
    if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
      window.requestIdleCallback(run, { timeout: 600 });
    } else {
      setTimeout(run, 80);
    }
  },

  _matchNewProviderPrefix(id) {
    const m = String(id || '').match(/^(kiryuu|komikcast|shinigami|ikiru|comick|weebcentral|asura|rawkuma|klz9)-/);
    return m ? m[1] : null;
  },

  async getProviders(lang = '') {
    const langQs = lang ? `?lang=${encodeURIComponent(lang)}` : '';
    return this.request(`/providers${langQs}`, { cacheTtl: 10 * 60 * 1000 });
  },

  async searchProviders(params = {}, signal = null) {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.page) qs.set('page', params.page);
    if (params.lang) qs.set('lang', params.lang);
    if (params.sources) qs.set('sources', params.sources);
    const opts = { cacheTtl: 3 * 60 * 1000 };
    if (signal) opts.signal = signal;
    return this.request(`/providers/search?${qs.toString()}`, opts);
  },

  // 5. Manga Details
  async getManga(id) {
    const newSource = this._matchNewProviderPrefix(id);
    if (newSource) {
      return this.request(`/providers/${encodeURIComponent(newSource)}/detail/${encodeURIComponent(id)}`, { cacheTtl: 5 * 60 * 1000 });
    }
    if (String(id).startsWith('mk-')) {
      return this.getMangaKatanaDetail(id);
    }
    if (String(id).startsWith('komiku-')) {
      return this.getKomikuDetail(id);
    }
    if (String(id).startsWith('pill-') || /^\d+$/.test(String(id))) {
      return this.getMangaPillDetail(id);
    }
    return this.request(`/manga/${encodeURIComponent(id)}`, { cacheTtl: 5 * 60 * 1000 });
  },

  // 5b. Multi-API Manga Enrichment (AniList + Kitsu + Recommendations)
  async getMangaEnrichment(id, title = '') {
    const titleQs = title ? `?title=${encodeURIComponent(title)}` : '';
    return this.request(`/manga/${encodeURIComponent(id)}/enrichment${titleQs}`, { cacheTtl: 10 * 60 * 1000 });
  },

  // 6. Manga Chapters (supports Smart Hybrid Auto-Fill by default)
  async getChapters(mangaId, lang = 'en,id', order = 'desc', options = {}) {
    const newSource = this._matchNewProviderPrefix(mangaId);
    if (newSource) {
      const res = await this.request(`/providers/${encodeURIComponent(newSource)}/detail/${encodeURIComponent(mangaId)}`, { cacheTtl: 5 * 60 * 1000 });
      let chapters = res.data?.chapters || [];
      if (order === 'asc') {
        chapters = [...chapters].reverse();
      }
      return { success: true, data: chapters, total: chapters.length };
    }
    if (String(mangaId).startsWith('mk-')) {
      const res = await this.getMangaKatanaDetail(mangaId);
      let chapters = res.data?.chapters || [];
      if (order === 'asc') {
        chapters = [...chapters].reverse();
      }
      return { success: true, data: chapters, total: chapters.length };
    }
    if (String(mangaId).startsWith('komiku-')) {
      const res = await this.getKomikuDetail(mangaId);
      let chapters = res.data?.chapters || [];
      if (order === 'asc') {
        chapters = [...chapters].reverse();
      }
      return { success: true, data: chapters, total: chapters.length };
    }
    if (String(mangaId).startsWith('pill-') || /^\d+$/.test(String(mangaId))) {
      const res = await this.getMangaPillDetail(mangaId);
      let chapters = res.data?.chapters || [];
      if (order === 'asc') {
        chapters = [...chapters].reverse();
      }
      return { success: true, data: chapters, total: chapters.length };
    }
    const qs = new URLSearchParams({
      lang,
      order,
      hybrid: options.hybrid === false ? '0' : '1'
    });
    if (options.title) {
      qs.set('title', options.title);
    }
    return this.request(`/manga/${encodeURIComponent(mangaId)}/chapters?${qs.toString()}`, { cacheTtl: 3 * 60 * 1000 });
  },

  // 6b. Smart Reader Auto-Fallback Chapter Resolver
  async getFallbackChapterPages({ mangaId = '', mangaTitle = '', chapter = '' } = {}) {
    const qs = new URLSearchParams();
    if (mangaId) qs.set('mangaId', mangaId);
    if (mangaTitle) qs.set('mangaTitle', mangaTitle);
    if (chapter !== undefined && chapter !== null) qs.set('chapter', String(chapter));
    return this.request(`/hybrid/fallback-chapter?${qs.toString()}`, { cacheTtl: 5 * 60 * 1000 });
  },

  // 7. Chapter Pages
  async getChapterPages(chapterId) {
    const newSource = this._matchNewProviderPrefix(chapterId);
    if (newSource) {
      return this.request(`/providers/${encodeURIComponent(newSource)}/chapter/${encodeURIComponent(chapterId)}`, { cacheTtl: 10 * 60 * 1000 });
    }
    if (String(chapterId).startsWith('mk-')) {
      return this.getMangaKatanaChapter(chapterId);
    }
    if (String(chapterId).startsWith('komiku-')) {
      return this.getKomikuChapter(chapterId);
    }
    if (String(chapterId).startsWith('pill-')) {
      return this.getMangaPillChapter(chapterId);
    }
    return this.request(`/chapter/${chapterId}`, { cacheTtl: 5 * 60 * 1000 });
  },

  // ---------------- MangaKatana (Complete Manhwa/Manhua/Manga Provider) ----------------
  async getMangaKatanaDetail(id) {
    const cleanSlug = String(id).replace(/^mk-/, '');
    return this.request(`/mangakatana/manga/${encodeURIComponent(cleanSlug)}`, { cacheTtl: 5 * 60 * 1000 });
  },

  async getMangaKatanaChapter(chapterId) {
    const cleanId = String(chapterId).replace(/^mk-/, '');
    return this.request(`/mangakatana/chapter/${encodeURIComponent(cleanId)}`, { cacheTtl: 10 * 60 * 1000 });
  },

  // ---------------- Komiku (Complete Manhwa/Manhua Sub Indo Provider) ----------------
  async getKomikuDetail(id) {
    const cleanSlug = String(id).replace(/^komiku-/, '');
    return this.request(`/komiku/manga/${encodeURIComponent(cleanSlug)}`, { cacheTtl: 5 * 60 * 1000 });
  },

  async getKomikuChapter(chapterId) {
    const cleanChSlug = String(chapterId).replace(/^komiku-/, '');
    return this.request(`/komiku/chapter/${encodeURIComponent(cleanChSlug)}`, { cacheTtl: 10 * 60 * 1000 });
  },

  // ---------------- MangaPill (Complete Chapters Provider) ----------------
  async searchMangaPill(q, page = 1, signal = null) {
    const pageParam = page > 1 ? `&page=${page}` : '';
    const opts = { cacheTtl: 3 * 60 * 1000 };
    if (signal) opts.signal = signal;
    return this.request(`/mangapill/search?q=${encodeURIComponent(q)}${pageParam}`, opts);
  },

  async getMangaPillDetail(id, slug = '') {
    const cleanId = String(id).replace(/^pill-/, '');
    return this.request(`/mangapill/manga/${cleanId}${slug ? '/' + slug : ''}`, { cacheTtl: 5 * 60 * 1000 });
  },

  async getMangaPillChapter(chapterId, slug = '') {
    const cleanChId = String(chapterId).replace(/^pill-/, '');
    return this.request(`/mangapill/chapter/${cleanChId}${slug ? '/' + slug : ''}`, { cacheTtl: 10 * 60 * 1000 });
  },

  // ---------------- Image Resilience Helper ----------------
  // Bypasses ISP blocks, MangaDex 404s, CORS, or broken mirrors
  setupImageResilience(imgElement, pageData) {
    if (!imgElement || !pageData) return;

    // Deduplicate candidate failover URLs so identical proxy URLs (e.g. MangaPill) aren't retried redundantly
    const candidates = Array.from(
      new Set([
        pageData.proxyUrl,
        pageData.dataSaverUrl,
        pageData.proxyDataSaverUrl
      ].filter(Boolean))
    );
    let step = 0;

    const handleError = () => {
      const currentSrc = imgElement.getAttribute('src') || '';
      while (step < candidates.length && candidates[step] === currentSrc) {
        step++;
      }

      if (step < candidates.length) {
        const nextUrl = candidates[step++];
        console.warn(`[Image Failover Step ${step}] Retrying page ${pageData.page}`);
        imgElement.src = nextUrl;
      } else {
        // Complete failure fallback: sleek dark placeholder with working re-armed retry
        imgElement.onerror = null;
        imgElement.src = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200" viewBox="0 0 800 1200"><rect fill="%2311141c" width="800" height="1200"/><text fill="%23818cf8" font-family="sans-serif" font-size="28" x="50%" y="48%" text-anchor="middle">Halaman ' + pageData.page + ' Tidak Tersedia</text><text fill="%2364748b" font-family="sans-serif" font-size="18" x="50%" y="52%" text-anchor="middle">Klik untuk memuat ulang</text></svg>';
        imgElement.style.cursor = 'pointer';
        imgElement.onclick = (e) => {
          e.stopPropagation();
          step = 0;
          imgElement.style.cursor = '';
          imgElement.onclick = null;
          imgElement.onerror = handleError;
          const retryBase = pageData.proxyUrl || pageData.directUrl;
          const sep = retryBase.includes('?') ? '&' : '?';
          imgElement.src = `${retryBase}${sep}t=${Date.now()}`;
        };
      }
    };

    imgElement.onerror = handleError;
  }
};
