'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const W = 1200, H = 630, S = 2, BW = W * S, BH = H * S;
const buf = Buffer.alloc(BW * BH * 3);
function setPx(x, y, r, g, b){
if (x < 0 || y < 0 || x >= BW || y >= BH) return;
const o = (y * BW + x) * 3;
buf[o] = r; buf[o+1] = g; buf[o+2] = b;
}
const GLOWS = [
{ x: 250, y: 170, r: 520, c: [120, 8, 16], a: 0.55 },
{ x: 980, y: 470, r: 560, c: [16, 60, 120], a: 0.55 },
{ x: 600, y: 620, r: 420, c: [90, 66, 18], a: 0.28 }
];
let seed = 20261222;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
for (let y = 0; y < BH; y++){
const v = y / (BH - 1);
for (let x = 0; x < BW; x++){
const u = x / (BW - 1);
let r = 7 + 11 * v, g = 21 + 38 * v, b = 40 + 69 * v;
for (const gl of GLOWS){
const dx = (x / S - gl.x) / gl.r, dy = (y / S - gl.y) / gl.r;
const d = Math.sqrt(dx * dx + dy * dy);
if (d < 1){ const f = (1 - d) * (1 - d) * gl.a; r += gl.c[0] * f; g += gl.c[1] * f; b += gl.c[2] * f; }
}
const vx = (u - 0.5) * 2, vy = (v - 0.5) * 2;
const vig = Math.max(0.42, 1 - 0.42 * (vx * vx + vy * vy));
const n = (rnd() - 0.5) * 6;
setPx(x, y,
Math.max(0, Math.min(255, Math.round(r * vig + n))),
Math.max(0, Math.min(255, Math.round(g * vig + n))),
Math.max(0, Math.min(255, Math.round(b * vig + n))));
}
}
function box(cx, cy, hw, hh, c){
const x0 = Math.round((cx - hw) * S), x1 = Math.round((cx + hw) * S);
const y0 = Math.round((cy - hh) * S), y1 = Math.round((cy + hh) * S);
for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) setPx(x, y, c[0], c[1], c[2]);
}
function disc(cx, cy, r, c){
const x0 = Math.floor((cx - r) * S), x1 = Math.ceil((cx + r) * S);
const y0 = Math.floor((cy - r) * S), y1 = Math.ceil((cy + r) * S);
const R = r * S, CX = cx * S, CY = cy * S;
for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++){
const dx = x - CX, dy = y - CY;
if (dx * dx + dy * dy <= R * R) setPx(x, y, c[0], c[1], c[2]);
}
}
function tri(cx, cy, hw, hh, c){
const y0 = Math.round((cy - hh) * S), y1 = Math.round((cy + hh) * S);
for (let y = y0; y <= y1; y++){
const t = (y / S - (cy - hh)) / (2 * hh);
const w = hw * t * S, CX = cx * S;
for (let x = Math.round(CX - w); x <= Math.round(CX + w); x++) setPx(x, y, c[0], c[1], c[2]);
}
}
function dia(cx, cy, rx, ry, c){
const y0 = Math.round((cy - ry) * S), y1 = Math.round((cy + ry) * S);
for (let y = y0; y <= y1; y++){
const w = rx * (1 - Math.abs(y / S - cy) / ry) * S, CX = cx * S;
for (let x = Math.round(CX - w); x <= Math.round(CX + w); x++) setPx(x, y, c[0], c[1], c[2]);
}
}
function seg(x1, y1, x2, y2, w, c){
const hw = w / 2 * S;
const ax = x1 * S, ay = y1 * S, bx = x2 * S, by = y2 * S;
const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1;
const x0 = Math.floor(Math.min(ax, bx) - hw), x1i = Math.ceil(Math.max(ax, bx) + hw);
const y0 = Math.floor(Math.min(ay, by) - hw), y1i = Math.ceil(Math.max(ay, by) + hw);
for (let y = y0; y <= y1i; y++) for (let x = x0; x <= x1i; x++){
let t = ((x - ax) * dx + (y - ay) * dy) / len2;
t = t < 0 ? 0 : t > 1 ? 1 : t;
const ex = x - (ax + t * dx), ey = y - (ay + t * dy);
if (ex * ex + ey * ey <= hw * hw) setPx(x, y, c[0], c[1], c[2]);
}
}
const RAD = Math.PI / 180;
function arc(cx, cy, r, a0, a1, w, c){
const R = r * S, CX = cx * S, CY = cy * S, hw = w / 2 * S;
const x0 = Math.floor(CX - R - hw), x1 = Math.ceil(CX + R + hw);
const y0 = Math.floor(CY - R - hw), y1 = Math.ceil(CY + R + hw);
const norm = a => { while (a < 0) a += Math.PI * 2; while (a >= Math.PI * 2) a -= Math.PI * 2; return a; };
const s = norm(a0 * RAD), span = norm(norm(a1 * RAD) - s);
for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++){
const dx = x - CX, dy = y - CY, d = Math.sqrt(dx * dx + dy * dy);
if (Math.abs(d - R) > hw) continue;
if (norm(Math.atan2(dy, dx) - s) <= span) setPx(x, y, c[0], c[1], c[2]);
}
}
const G = {
'К': [['s',0,0,0,10],['s',0,5.2,5,0],['s',0,4.8,5,10]],
'В': [['s',0,0,0,10],['s',0,0,2.6,0],['s',0,5,2.6,5],['s',0,10,2.6,10],['a',2.6,2.5,2.5,-90,90],['a',2.6,7.5,2.5,-90,90]],
'И': [['s',0,0,0,10],['s',5,0,5,10],['s',0,10,5,0]],
'З': [['a',2.5,2.6,2.6,-140,80],['a',2.5,7.4,2.6,-80,140],['s',1.6,5,3.2,5]],
'А': [['s',0,10,2.5,0],['s',2.5,0,5,10],['s',1.05,6.4,3.95,6.4]],
'М': [['s',0,10,0,0],['s',0,0,2.5,5.2],['s',2.5,5.2,5,0],['s',5,0,5,10]],
'Н': [['s',0,0,0,10],['s',5,0,5,10],['s',0,5,5,5]],
'У': [['s',0,0,2.7,5.6],['s',5,0,1.4,10]],
'Т': [['s',0,0,5,0],['s',2.5,0,2.5,10]],
'1': [['s',0.8,2.2,2.6,0],['s',2.6,0,2.6,10],['s',1,10,4.2,10]],
'5': [['s',0.6,0,4.6,0],['s',0.6,0,0.6,4.8],['s',0.6,4.8,2.6,4.8],['a',2.4,7.3,2.6,-85,120]],
' ': []
};
function textWidth(str, cap, track){ const sc = cap / 10; return str.length * (5.6 * sc + track) - track; }
function drawText(str, cx, top, cap, track, colorOf){
const sc = cap / 10, adv = 5.6 * sc + track, w = 0.95 * sc;
let x = cx - textWidth(str, cap, track) / 2;
for (let i = 0; i < str.length; i++){
const ch = str[i], ops = G[ch] || [], c = colorOf(i, ch);
for (const o of ops){
if (o[0] === 's') seg(x + o[1] * sc, top + o[2] * sc, x + o[3] * sc, top + o[4] * sc, w, c);
else arc(x + o[1] * sc, top + o[2] * sc, o[3] * sc, o[4], o[5], w, c);
}
x += adv;
}
}
const RED = [227,6,19], BLUE = [46,124,214], GOLD = [242,193,78], ICE = [143,184,232], SILVER = [201,214,226], WHITE = [245,248,252];
tri(456, 158, 27, 27, RED);
dia(552, 158, 27, 27, BLUE);
disc(648, 158, 26, GOLD);
box(744, 158, 25, 25, ICE);
drawText('КВИЗ ЗА', 600, 248, 62, 10, () => SILVER);
drawText('15 МИНУТ', 600, 336, 118, 14, (i) => i < 2 ? RED : WHITE);
box(600, 488, 180, 2.5, GOLD);
[RED, BLUE, GOLD, ICE, SILVER].forEach((c, i) => disc(540 + i * 30, 548, 6, c));
const out = Buffer.alloc(W * H * 3);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++){
let r = 0, g = 0, b = 0;
for (let dy = 0; dy < S; dy++) for (let dx = 0; dx < S; dx++){
const o = ((y * S + dy) * BW + (x * S + dx)) * 3;
r += buf[o]; g += buf[o+1]; b += buf[o+2];
}
const n = S * S, q = (y * W + x) * 3;
out[q] = Math.round(r / n); out[q+1] = Math.round(g / n); out[q+2] = Math.round(b / n);
}
const CRC_T = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++){ let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(b){ let c = -1; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data){
const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
return Buffer.concat([len, td, crc]);
}
const raw = Buffer.alloc(H * (W * 3 + 1));
for (let y = 0; y < H; y++){ raw[y * (W * 3 + 1)] = 0; out.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3); }
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
const png = Buffer.concat([
Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),
chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
]);
fs.writeFileSync(path.join(__dirname, '..', 'public', 'og-image.png'), png);
console.log('og-image.png: ' + W + 'x' + H + ', ' + Math.round(png.length / 1024) + ' КБ');
