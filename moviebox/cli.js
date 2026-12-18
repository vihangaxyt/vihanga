#!/usr/bin/env node
'use strict';
const MovieBox = require('./index');

const HELP = `MovieBox CLI

  node cli.js search <keyword> [--type movie|tv] [--page N]
  node cli.js trending [--page N]
  node cli.js details <detailPath|url>
  node cli.js links <detailPath|url> [--season N --episode N]
  node cli.js download <detailPath|url> [--quality best|worst|1080|720|480|360] [--season N --episode N] [--dir ./downloads] [--subs en|all]

Proxy (Node >= 24): NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://host:port node cli.js ...`;

function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else args.push(argv[i]);
  }
  return { args, flags };
}

const line = (s) => `${s.title} (${s.year || '?'}) [${s.type}] ⭐${s.imdbRating || '-'}  → ${s.detailPath}`;

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  const { args, flags } = parse(rest);
  const mb = new MovieBox();
  switch (cmd) {
    case 'search': {
      const r = await mb.search(args.join(' '), { type: flags.type, page: Number(flags.page) || 1 });
      console.log(`${r.total} results (page ${r.page}${r.hasMore ? ', more available' : ''})`);
      r.items.forEach((s, i) => console.log(`${i + 1}. ${line(s)}`));
      break;
    }
    case 'trending': {
      const r = await mb.trending({ page: Number(flags.page) || 0 });
      r.items.forEach((s, i) => console.log(`${i + 1}. ${line(s)}`));
      break;
    }
    case 'details': {
      const d = await mb.details(args[0]);
      delete d.raw;
      console.log(JSON.stringify(d, null, 2));
      break;
    }
    case 'links': {
      const l = await mb.downloads(args[0], { season: flags.season, episode: flags.episode });
      console.log(`${l.title}${l.type === 'tv' ? ` S${l.season}E${l.episode}` : ''}`);
      l.qualities.forEach((q) => console.log(`  ${q.quality.padEnd(6)} ${q.codec} ${q.sizeText.padStart(9)}  ${q.url}`));
      if (l.subtitles.length) console.log(`  subtitles: ${l.subtitles.map((s) => s.code).join(', ')}`);
      console.log(`  required headers: ${JSON.stringify(l.headers)}`);
      break;
    }
    case 'download': {
      let last = -1;
      const r = await mb.download(args[0], {
        quality: flags.quality,
        season: flags.season,
        episode: flags.episode,
        dir: flags.dir || './downloads',
        subtitles: flags.subs,
        onProgress: (p) => {
          if (Math.floor(p.percent) !== last) {
            last = Math.floor(p.percent);
            process.stdout.write(`\r${p.percent}%  ${MovieBox.formatSize(p.downloaded)} / ${MovieBox.formatSize(p.total)}   `);
          }
        },
      });
      console.log(`\nSaved ${r.file} (${r.quality}, ${MovieBox.formatSize(r.size)})`);
      break;
    }
    default:
      console.log(HELP);
  }
})().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
