'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto'), http = require('http');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'pay-config.json'), 'utf8'));
const invId = process.argv[2];
const sum = Number(process.argv[3] || 0).toFixed(2);
if (!invId || !Number(sum)) { console.error('Использование: node tools/pay-selftest.js НОМЕР_ЗАКАЗА СУММА'); process.exit(1); }
if (!cfg.test) { console.error('Отказ: скрипт работает только при "test": true'); process.exit(1); }
const sig = crypto.createHash(cfg.hash || 'md5').update(sum + ':' + invId + ':' + cfg.pass2, 'utf8').digest('hex');
const body = new URLSearchParams({ OutSum: sum, InvId: String(invId), SignatureValue: sig }).toString();
const req = http.request({ host: '127.0.0.1', port: 3000, path: '/api/pay/result', method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } }, res => {
  let d = ''; res.on('data', c => d += c); res.on('end', () => console.log('HTTP', res.statusCode, '→', d));
});
req.on('error', e => console.error('Ошибка:', e.message));
req.end(body);
