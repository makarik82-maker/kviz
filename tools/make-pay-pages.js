'use strict';
const fs = require('fs'), path = require('path');
const OUT = path.join(__dirname, '..', 'public');
const CSS = "*{margin:0;padding:0;box-sizing:border-box}body{font-family:'Inter',system-ui,sans-serif;background:#071528;color:#F5F8FC;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}.card{max-width:520px;width:100%;background:rgba(255,255,255,.05);border:1px solid rgba(185,199,216,.22);border-radius:20px;padding:32px;text-align:center}.ico{font-size:3rem;margin-bottom:12px}h1{font-size:1.5rem;margin-bottom:10px}p{color:#C9D6E2;line-height:1.6;margin-bottom:10px}.meta{color:#8FB8E8;font-weight:700;margin:8px 0}.btn{display:inline-block;margin-top:16px;padding:14px 26px;border-radius:12px;background:linear-gradient(135deg,#E30613,#A8000E);color:#fff;text-decoration:none;font-weight:700}.hint{color:#7C8CA0;font-size:.85rem;margin-top:14px}a{color:#8FB8E8}";
function page(kind, title, ico, text){
const js = "var q=new URLSearchParams(location.search);"
+ "var inv=q.get('InvId')||q.get('inv')||'';"
+ "var sum=q.get('OutSum')||'';"
+ "document.getElementById('ord').textContent=inv?('Заказ №'+inv):'';"
+ "document.getElementById('sum').textContent=sum?(sum+' ₽'):'';"
+ "var t='/?pay=" + kind + "'+(inv?('&inv='+encodeURIComponent(inv)):'');"
+ "document.getElementById('go').href=t;"
+ "setTimeout(function(){location.href=t;},4000);";
return '<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><meta name="robots" content="noindex,follow">'
+ '<meta name="viewport" content="width=device-width,initial-scale=1">'
+ '<title>' + title + ' — Квизоскоп</title><style>' + CSS + '</style></head><body>'
+ '<div class="card"><div class="ico">' + ico + '</div><h1>' + title + '</h1>'
+ '<p>' + text + '</p><div class="meta" id="ord"></div><div class="meta" id="sum"></div>'
+ '<a class="btn" id="go" href="/">Вернуться на сайт</a>'
+ '<p class="hint">Через 4 секунды вы будете перенаправлены автоматически.</p>'
+ '<p class="hint">Вопросы по оплате: <a href="mailto:kvizoskop@yandex.ru">kvizoskop@yandex.ru</a></p>'
+ '</div><script>' + js + '</script></body></html>';
}
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'pay-success.html'), page('ok', 'Оплата получена', '✅', 'Спасибо! Платёж обрабатывается. Код доступа появится в окне проверки оплаты на сайте.'), 'utf8');
fs.writeFileSync(path.join(OUT, 'pay-fail.html'), page('fail', 'Оплата не завершена', '⚠️', 'Платёж отменён или не прошёл. Попробуйте ещё раз или напишите нам.'), 'utf8');
console.log('создано: public/pay-success.html, public/pay-fail.html');
