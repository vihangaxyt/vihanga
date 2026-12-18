'use strict';
/**
 * MovieBox scraper (movieboxhd.net, moviebox01.com, moviebox.ph, h5.aoneroom.com).
 * Plain HTTP only: Node >= 18 global fetch, no browser automation, no dependencies.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

// moviebox.ph redirects to movieboxhd.net; moviebox.xyz is currently unreachable.
const DEFAULT_HOSTS = ['https://moviebox01.com', 'https://movieboxhd.net', 'https://h5-api.aoneroom.com'];
const API = '/wefeed-h5api-bff';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TYPES = { all: 0, movie: 1, movies: 1, tv: 2, series: 2, music: 6 };

class MovieBoxError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = 'MovieBoxError';
    Object.assign(this, extra);
  }
}

/** Accepts a detailPath, a /detail/<path> URL from any mirror, or a subject object. */
function toDetailPath(input) {
  if (!input) throw new MovieBoxError('detailPath or URL is required');
  if (typeof input === 'object') return input.detailPath;
  const s = String(input).trim();
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(s);
    return u.searchParams.get('detailPath') || u.pathname.split('/').filter(Boolean).pop();
  }
  return s;
}

function clientToken() {
  const ts = Math.floor(Date.now() / 1000);
  const md5 = crypto.createHash('md5').update(String(ts).split('').reverse().join('')).digest('hex');
  return `${ts},${md5}`;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i > 1 ? 2 : 0)} ${u[i]}`;
}

function mapSubject(s) {
  if (!s) return null;
  const host = s._host || DEFAULT_HOSTS[0];
  return {
    id: s.subjectId,
    title: s.title,
    type: s.subjectType === 2 ? 'tv' : s.subjectType === 1 ? 'movie' : String(s.subjectType),
    subjectType: s.subjectType,
    detailPath: s.detailPath,
    url: s.detailPath ? `${host}/detail/${s.detailPath}` : '',
    description: s.description || '',
    releaseDate: s.releaseDate || '',
    year: (s.releaseDate || '').slice(0, 4),
    genres: s.genre ? s.genre.split(',').map((g) => g.trim()).filter(Boolean) : [],
    country: s.countryName || '',
    imdbRating: s.imdbRatingValue || '',
    imdbVotes: s.imdbRatingCount || 0,
    duration: s.duration || 0,
    cover: s.cover?.url || '',
    hasResource: !!s.hasResource,
    subtitles: s.subtitles ? s.subtitles.split(',').filter(Boolean) : [],
    corner: s.corner || '',
  };
}

class MovieBox {
  /**
   * @param {object} [opts]
   * @param {string[]} [opts.hosts] mirrors tried in order
   * @param {string} [opts.timezone]
   * @param {string} [opts.lang]
   * @param {number} [opts.timeout] ms per API request
   * @param {object} [opts.dispatcher] undici dispatcher (e.g. ProxyAgent) passed to fetch
   */
  constructor(opts = {}) {
    this.hosts = (opts.hosts || DEFAULT_HOSTS).map((h) => h.replace(/\/$/, ''));
    this.timezone = opts.timezone || 'Asia/Colombo';
    this.lang = opts.lang || 'en';
    this.timeout = opts.timeout || 20000;
    this.dispatcher = opts.dispatcher;
    this.tokens = {}; // per host bearer
  }

  _headers(host, extra = {}) {
    const h = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'X-Client-Info': JSON.stringify({ timezone: this.timezone }),
      'X-Request-Lang': this.lang,
      ...extra,
    };
    const tok = this.tokens[host];
    if (tok) h.Authorization = `Bearer ${tok}`;
    else h['X-Client-Token'] = clientToken();
    return h;
  }

  async _fetch(url, init = {}) {
    return fetch(url, {
      ...init,
      signal: init.signal || AbortSignal.timeout(this.timeout),
      ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
    });
  }

  async _call(host, p, { method = 'GET', body, headers } = {}) {
    // Any guest request without a token returns one in `x-user`; it is required for POST endpoints.
    if (!this.tokens[host] && method !== 'GET') await this._call(host, `${API}/country-code`);
    const res = await this._fetch(host + p, {
      method,
      headers: this._headers(host, headers),
      body: body ? JSON.stringify(body) : undefined,
    });
    const xu = res.headers.get('x-user');
    if (xu) {
      try { this.tokens[host] = JSON.parse(xu).token || this.tokens[host]; } catch { /* ignore */ }
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch {
      throw new MovieBoxError(`Non-JSON response (${res.status}) from ${host}${p}`, { status: res.status });
    }
    if (json.code !== 0) {
      if (/token/i.test(json.message || '')) delete this.tokens[host];
      throw new MovieBoxError(json.message || `API error ${json.code}`, { code: json.code, status: res.status });
    }
    return json.data;
  }

  /** Tries each mirror until one answers. */
  async _api(p, opts) {
    let lastErr;
    for (const host of this.hosts) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const data = await this._call(host, typeof p === 'function' ? p(host) : p, typeof opts === 'function' ? opts(host) : opts);
          return { data, host };
        } catch (e) {
          lastErr = e;
          if (!/token/i.test(e.message)) break; // retry once only on expired token
        }
      }
    }
    throw lastErr;
  }

  /**
   * Search movies / TV.
   * @param {string} keyword
   * @param {{page?:number, perPage?:number, type?:'all'|'movie'|'tv'}} [o]
   */
  async search(keyword, o = {}) {
    if (!keyword) throw new MovieBoxError('keyword is required');
    const body = { keyword: String(keyword), page: o.page || 1, perPage: o.perPage || 20, subjectType: TYPES[o.type || 'all'] ?? 0 };
    const { data, host } = await this._api(`${API}/subject/search`, { method: 'POST', body });
    return {
      page: Number(data.pager?.page) || body.page,
      hasMore: !!data.pager?.hasMore,
      total: data.pager?.totalCount || 0,
      items: (data.items || []).map((s) => mapSubject({ ...s, _host: host })),
    };
  }

  /** Autocomplete keywords. */
  async suggest(keyword, perPage = 10) {
    const { data } = await this._api(`${API}/subject/search-suggest`, { method: 'POST', body: { keyword: String(keyword), perPage } });
    return (data.items || []).map((i) => i.word).filter(Boolean);
  }

  /** Trending list. */
  async trending(o = {}) {
    const page = o.page ?? 0;
    const perPage = o.perPage || 18;
    const { data, host } = await this._api(`${API}/subject/trending?page=${page}&perPage=${perPage}`);
    return {
      page,
      hasMore: !!data.pager?.hasMore,
      items: (data.subjectList || []).map((s) => mapSubject({ ...s, _host: host })),
    };
  }

  /** "Everyone is searching" hot keywords. */
  async hotSearches() {
    const { data } = await this._api(`${API}/subject/everyone-search`);
    return (data.everyoneSearch || []).map((i) => i.title);
  }

  /** Home page sections (banners, rows, ranking lists). Raw API shape. */
  async home() {
    const { data } = await this._api((h) => `${API}/home?host=${new URL(h).host}`);
    return data;
  }

  /**
   * Full details: info, cast, seasons/episodes with available qualities, audio dubs.
   * @param {string|object} input detailPath, detail URL or search item
   */
  async details(input) {
    const detailPath = toDetailPath(input);
    const { data, host } = await this._api(`${API}/detail?detailPath=${encodeURIComponent(detailPath)}`);
    const s = data.subject || {};
    const seasons = (data.resource?.seasons || []).map((x) => ({
      season: x.se,
      episodes: x.maxEp,
      qualities: (x.resolutions || []).map((r) => `${r.resolution}p`),
    }));
    return {
      ...mapSubject({ ...s, _host: host }),
      trailer: s.trailer?.videoAddress?.url || '',
      stills: s.stills?.url || '',
      cast: (data.stars || []).map((c) => ({ name: c.name, character: c.character, avatar: c.avatarUrl || '', staffId: c.staffId })),
      dubs: (s.dubs || []).map((d) => ({ id: d.subjectId, language: d.lanName, code: d.lanCode, original: !!d.original, detailPath: d.detailPath })),
      seasons,
      source: data.resource?.source || '',
      uploadBy: data.resource?.uploadBy || '',
      raw: data,
    };
  }

  /**
   * Download links for every available quality.
   * Movies: no season/episode. TV: season + episode (default 1/1).
   * @returns {Promise<{subjectId, detailPath, season, episode, title, qualities: Array, dash: Array, subtitles: Array, headers: object}>}
   */
  async downloads(input, o = {}) {
    let detailPath = toDetailPath(input);
    let subjectId = typeof input === 'object' ? input.id || input.subjectId : o.subjectId;
    let info = o.details;
    if (!subjectId || !info) {
      info = info || (await this.details(detailPath));
      subjectId = info.id;
      detailPath = info.detailPath || detailPath;
    }
    const isTv = info.subjectType === 2 || info.type === 'tv';
    const se = isTv ? Number(o.season || 1) : 0;
    const ep = isTv ? Number(o.episode || 1) : 0;

    // The play endpoint only returns streams when the Referer is a mirror's detail page.
    const { data, host } = await this._api(
      `${API}/subject/play?subjectId=${subjectId}&se=${se}&ep=${ep}&detailPath=${encodeURIComponent(detailPath)}&streamSignType=1`,
      (h) => ({ headers: { Referer: `${h}/detail/${detailPath}`, 'X-Source': '' } })
    );
    if (!data.hasResource && !(data.streams || []).length) {
      throw new MovieBoxError('No downloadable streams (not released yet, region-blocked, or wrong season/episode)', { data });
    }
    const referer = `${host}/detail/${detailPath}`;
    const qualities = (data.streams || [])
      .map((s) => ({
        quality: `${s.resolutions}p`,
        resolution: Number(s.resolutions),
        format: s.format,
        codec: s.codecName,
        size: Number(s.size) || 0,
        sizeText: formatSize(s.size),
        duration: s.duration,
        url: s.url,
        streamId: s.id,
        vipLocked: !!s.vipLocked,
      }))
      .sort((a, b) => b.resolution - a.resolution);
    const dash = (data.dash || []).concat(data.hls || []).map((s) => ({
      format: s.format,
      qualities: String(s.resolutions).split(',').map((r) => `${r}p`),
      codec: s.codecName,
      size: Number(s.size) || 0,
      url: s.url,
      cookie: s.signCookie || '',
      cookieHeader: s.signHeaderKey || '',
    }));

    let subtitles = [];
    if (qualities[0] && o.subtitles !== false) {
      subtitles = await this.subtitles(subjectId, qualities[0].streamId, detailPath).catch(() => []);
    }
    return {
      subjectId,
      detailPath,
      title: info.title,
      type: isTv ? 'tv' : 'movie',
      season: se,
      episode: ep,
      qualities,
      dash,
      subtitles,
      // Pass these when fetching the media URLs yourself.
      headers: { 'User-Agent': UA, Referer: referer, Origin: host },
    };
  }

  /** Subtitle (.srt) links for a stream. */
  async subtitles(subjectId, streamId, detailPath) {
    const { data } = await this._api(
      `${API}/subject/caption?format=MP4&id=${streamId}&subjectId=${subjectId}&detailPath=${encodeURIComponent(detailPath)}`,
      (h) => ({ headers: { Referer: `${h}/detail/${detailPath}` } })
    );
    return (data.captions || []).map((c) => ({ language: c.lanName, code: c.lan, url: c.url, size: Number(c.size) || 0 }));
  }

  /**
   * Picks one quality from a downloads() result.
   * quality: 'best' | 'worst' | '1080' | '1080p' | 720 ... (falls back to the closest lower, then higher).
   */
  static pickQuality(links, quality = 'best') {
    const list = links.qualities || links;
    if (!list.length) return null;
    if (quality === 'best') return list[0];
    if (quality === 'worst') return list[list.length - 1];
    const want = parseInt(quality, 10);
    return list.find((q) => q.resolution === want) || list.find((q) => q.resolution < want) || list[list.length - 1];
  }

  /** Opens the media as a Node Readable stream (for piping to a bot/upload). */
  async stream(url, headers = {}, { start = 0 } = {}) {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: '*/*', ...headers, ...(start ? { Range: `bytes=${start}-` } : {}) },
      ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
    });
    if (!res.ok) {
      throw new MovieBoxError(
        `CDN refused the file (HTTP ${res.status}).${[426, 428, 429].includes(res.status) ? ' This CDN blocks some regions/datacenter IPs; try a proxy in an allowed region.' : ''}`,
        { status: res.status }
      );
    }
    return { res, body: Readable.fromWeb(res.body), size: Number(res.headers.get('content-length')) || 0 };
  }

  /**
   * Downloads a movie/episode to disk. Resumes partial files.
   * @param {string|object} input detailPath / URL / search item
   * @param {{quality?:string, season?:number, episode?:number, dir?:string, filename?:string, onProgress?:Function, subtitles?:boolean|string}} [o]
   */
  async download(input, o = {}) {
    const links = o.links || (await this.downloads(input, o));
    const q = MovieBox.pickQuality(links, o.quality || 'best');
    if (!q) throw new MovieBoxError('No quality available');
    const dir = o.dir || process.cwd();
    fs.mkdirSync(dir, { recursive: true });
    const safe = (links.title || 'video').replace(/[\\/:*?"<>|]+/g, '').trim();
    const tag = links.type === 'tv' ? ` S${String(links.season).padStart(2, '0')}E${String(links.episode).padStart(2, '0')}` : '';
    const file = path.join(dir, o.filename || `${safe}${tag} [${q.quality}].mp4`);

    const have = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (q.size && have === q.size) return { file, quality: q.quality, size: have, skipped: true };
    const { res, body } = await this.stream(q.url, links.headers, { start: have });
    const resumed = have > 0 && res.status === 206;
    const total = q.size || Number(res.headers.get('content-length')) + (resumed ? have : 0);
    let done = resumed ? have : 0;
    if (o.onProgress) {
      body.on('data', (c) => {
        done += c.length;
        o.onProgress({ downloaded: done, total, percent: total ? +((done / total) * 100).toFixed(1) : 0 });
      });
    }
    await pipeline(body, fs.createWriteStream(file, { flags: resumed ? 'a' : 'w' }));

    const subs = [];
    if (o.subtitles) {
      const want = o.subtitles === true ? ['en'] : String(o.subtitles).split(',');
      for (const s of links.subtitles.filter((x) => want.includes('all') || want.includes(x.code))) {
        const r = await fetch(s.url, { headers: { 'User-Agent': UA } });
        if (!r.ok) continue;
        const sf = file.replace(/\.mp4$/, `.${s.code}.srt`);
        fs.writeFileSync(sf, Buffer.from(await r.arrayBuffer()));
        subs.push(sf);
      }
    }
    return { file, quality: q.quality, size: fs.statSync(file).size, subtitles: subs };
  }
}

module.exports = MovieBox;
module.exports.MovieBox = MovieBox;
module.exports.MovieBoxError = MovieBoxError;
module.exports.toDetailPath = toDetailPath;
module.exports.formatSize = formatSize;
