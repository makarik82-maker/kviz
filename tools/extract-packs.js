'use strict';
/* Извлекает встроенные наборы из public/index.html в data/packs-seed.json.
   Запускать ОДИН РАЗ, пока в index.html ещё есть массив PACKS. */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const HTML = path.join(ROOT, 'public', 'index.html');
const OUT = path.join(ROOT, 'data', 'packs-seed.json');

const src = fs.readFileSync(HTML, 'utf8');
const i0 = src.indexOf('const svgUrl = s =>');
const i1 = src.indexOf('let customPacks = [];');
if (i0 < 0 || i1 < 0 || i1 <= i0) { console.error('Не нашёл маркеры: в index.html нет PACKS?'); process.exit(1); }
const segment = src.slice(i0, i1);
const PACKS = new Function(segment + '\nreturn PACKS;')();
if (!Array.isArray(PACKS) || !PACKS.length) { console.error('Не удалось извлечь PACKS.'); process.exit(1); }

const SECTION_BY_PACK = {
  dmitrov: 'cities', moscow: 'cities',
  'ussr-cinema': 'cinema', 'klukvenny-sherbet': 'cinema',
  'korol-shut': 'music', 'laskoviy-may': 'music',
  science: 'science',
  erudit: 'mix', cinema: 'mix'
};
const now = Date.now();
const packs = PACKS.map(p => ({
  id: p.id, name: p.name, emoji: p.emoji,
  section: SECTION_BY_PACK[p.id] || 'mix',
  source: 'official', owner: 'owner', version: 1, status: 'published',
  custom: true, server: true, updatedAt: now,
  questions: p.questions, final: p.final || null
}));
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(packs, null, 1));
console.log('OK: ' + OUT + ' — наборов: ' + packs.length);
packs.forEach(p => console.log('  - ' + p.id + ' [' + p.section + '] вопросов: ' + p.questions.length));
