# MovieBox scraper

Plain-HTTP Node.js scraper for MovieBox (movieboxhd.net, moviebox01.com, moviebox.ph, h5.aoneroom.com). No Puppeteer/Playwright and no dependencies; Node 18+.

Mirrors are tried in order: `moviebox01.com`, `movieboxhd.net`, then `h5-api.aoneroom.com` (moviebox.ph redirects to movieboxhd.net).

## API

```js
const MovieBox = require('./moviebox');
const mb = new MovieBox(); // { hosts, timezone, lang, timeout, dispatcher }

await mb.search('avatar', { type: 'movie', page: 1, perPage: 20 }); // type: all | movie | tv
await mb.suggest('spid');
await mb.trending({ page: 0 });
await mb.hotSearches();
await mb.details('avatar-WLDIi21IUBa');         // or https://movieboxhd.net/detail/avatar-WLDIi21IUBa
const links = await mb.downloads('squid-game-4CyZm1LfdG3', { season: 2, episode: 3 });
// links.qualities -> [{ quality: '2160p', size, sizeText, codec, url }, ...] (every quality, best first)
// links.subtitles -> [{ language, code, url }]
// links.headers   -> headers the CDN expects (Referer/Origin/User-Agent)

await mb.download('avatar-WLDIi21IUBa', { quality: '720', dir: './downloads', subtitles: 'en', onProgress: console.log });
const { body } = await mb.stream(links.qualities[0].url, links.headers); // Readable, e.g. for a bot upload
```

## CLI

```
node cli.js search "squid game" --type tv
node cli.js trending
node cli.js details squid-game-4CyZm1LfdG3
node cli.js links squid-game-4CyZm1LfdG3 --season 1 --episode 1
node cli.js download avatar-WLDIi21IUBa --quality 1080 --subs en --dir ./downloads
```

## How it works

- `X-Client-Token` = `<unix ts>,md5(<ts reversed>)`; any GET returns a guest JWT in the `x-user` header, which is then sent as `Authorization: Bearer`.
- `/wefeed-h5api-bff/subject/play` only returns streams when `Referer` is a mirror's `/detail/<detailPath>` page.
- Media URLs on `*.hakunaymatata.com` are signed and expire; fetch them soon after calling `downloads()`.

## Region note

The video CDN rejects some regions and datacenter IPs (HTTP 426/428/429). From a blocked server, use a proxy in an allowed region:

```
NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://user:pass@host:port node cli.js download ...
```

or pass an undici `ProxyAgent` as `new MovieBox({ dispatcher })`. Search, trending, details, link and subtitle extraction work from anywhere.
