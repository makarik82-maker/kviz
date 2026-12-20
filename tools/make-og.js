'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const W = 1200, H = 630;
const px = Buffer.alloc(W * H * 3);
function set(x, y, r, g, b){ const o = (y * W + x) * 3; px[o] = r; px[o+1] = g; px[o+2] = b; }
for (let y = 0; y < H; y++){
const t = y / (H - 1);
const r = Math.round(7 + 11 * t), g = Math.round(21 + 38 * t), b = Math.round(40 + 69 * t);
for (let x = 0; x < W; x++) set(x, y, r, g, b);
}
function tri(cx, ty, by, hw, c){ for (let y = ty; y <= by; y++){ const w = (y - ty) / (by - ty) * hw; for (let x = Math.round(cx - w); x <= Math.round(cx + w); x++) if (x >= 0 && x < W) set(x, y, c[0], c[1], c[2]); } }
function dia(cx, cy, rx, ry, c){ for (let y = cy - ry; y <= cy + ry; y++){ const w = rx * (1 - Math.abs(y - cy) / ry); for (let x = Math.round(cx - w); x <= Math.round(cx + w); x++) if (x >= 0 && x < W && y >= 0 && y < H) set(x, y, c[0], c[1], c[2]); } }
function cir(cx, cy, rr, c){ for (let y = cy - rr; y <= cy + rr; y++){ const dx = Math.sqrt(Math.max(0, rr * rr - (y - cy) * (y - cy))); for (let x = Math.round(cx - dx); x <= Math.round(cx + dx); x++) if (x >= 0 && x < W && y >= 0 && y < H) set(x, y, c[0], c[1], c[2]); } }
function sq(cx, cy, hw, hh, c){ for (let y = cy - hh; y <= cy + hh; y++) for (let x = cx - hw; x <= cx + hw; x++) if (x >= 0 && x < W && y >= 0 && y < H) set(x, y, c[0], c[1], c[2]); }
tri(300, 250, 380, 70, [227, 6, 19]);
dia(500, 315, 70, 70, [46, 124, 214]);
cir(700, 315, 70, [242, 193, 78]);
sq(900, 315, 65, 65, [143, 184, 232]);
const CRC_T = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++){ let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf){ let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data){ const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
const raw = Buffer.alloc(H * (W * 3 + 1));
for (let y = 0; y < H; y++){ raw[y * (W * 3 + 1)] = 0; px.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3); }
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, {level:9})), chunk('IEND', Buffer.alloc(0))]);
fs.writeFileSync(path.join(__dirname, '..', 'public', 'og-image.png'), png);
console.log('og-image.png: ' + png.length + ' bytes');
