// Joins the vendored player and the card into the one file HACS installs.
import { readFileSync, writeFileSync } from 'node:fs';
const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const banner = '/*! CamDeck, MIT. Includes video-rtc.js, Copyright (c) 2023 Alexey Khit, MIT (see LICENSE). */\n';
writeFileSync(new URL('dist/camdeck-card.js', import.meta.url),
  `${banner}(() => {\n${read('src/video-rtc.js')}\n${read('src/card.js')}\n})();\n`);
