// Menkartt home page: product list + tracking.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  sget(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
  sset(k, v) { try { sessionStorage.setItem(k, v); } catch {} },
};
const rid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/-/g, '').slice(0, 24);
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------- visitor + attribution ----------
let vid = store.get('vid'); if (!vid) { vid = rid(); store.set('vid', vid); }
let sid = store.sget('sid'); if (!sid) { sid = rid(); store.sset('sid', sid); }
const qs = new URLSearchParams(location.search);
let attribution;
if (qs.get('utm_source') || qs.get('fbclid') || !store.sget('attr')) {
  attribution = {
    source: qs.get('utm_source') || '', medium: qs.get('utm_medium') || '', campaign: qs.get('utm_campaign') || '',
    content: qs.get('utm_content') || '', fbclid: qs.get('fbclid') || '',
    referrer: document.referrer && !document.referrer.startsWith(location.origin) ? document.referrer : '',
    landing: location.pathname + location.search,
  };
  store.sset('attr', JSON.stringify(attribution));
} else {
  try { attribution = JSON.parse(store.sget('attr')); } catch { attribution = {}; }
}
const device = /Mobi|Android|iPhone/i.test(navigator.userAgent) ? 'mobile' : 'desktop';

const sentOnce = new Set();
function track(type, data = {}, once = false) {
  if (once) { if (sentOnce.has(type)) return; sentOnce.add(type); }
  const body = JSON.stringify({ vid, sid, type, data, attribution, device });
  try {
    if (navigator.sendBeacon) navigator.sendBeacon('/api/track', new Blob([body], { type: 'application/json' }));
    else fetch('/api/track', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true });
  } catch {}
}
const api = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong. Please try again.'), { fields: j.fields });
  return j;
};

// ---------- Meta Pixel (optional) ----------
function pixel(...args) { if (window.fbq) window.fbq(...args); }
function loadPixel(id) {
  /* eslint-disable */
  !function (f, b, e, v, n, t, s) { if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments) };
    if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = []; t = b.createElement(e); t.async = !0;
    t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s) }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
  window.fbq('init', id); window.fbq('track', 'PageView');
}

const rupee = (n) => Number(n).toLocaleString('en-IN');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// One card per product. The belt keeps its own page at /store; the others are /p/<slug>.
const CARDS = [
  { bundle: 'single', href: '/store', img: '/media/belt-back.jpg', name: 'Posture Corrector Belt', line: 'Adjustable shoulder & back support belt for men and women.' },
  { bundle: 'cleaner1', href: '/p/jewellery-cleaner', img: '/media/p/cleaner-1.jpg', name: 'Ultrasonic Jewellery Cleaner', line: 'Portable cleaner for rings, chains, silver and glasses.' },
  { bundle: 'visor1', href: '/p/bike-phone-holder', img: '/media/p/visor-2.jpg', name: 'Cat Visor Phone Holder', line: 'Cute sun-visor phone holder for bikes, scooters and cycles.' },
];

(async function boot() {
  track('page_view', { path: location.pathname });
  let cfg; try { cfg = await (await fetch('/api/config')).json(); } catch { cfg = null; }
  if (!cfg) return;
  if (cfg.metaPixelId) loadPixel(cfg.metaPixelId);
  const B = cfg.business;
  const online = !!(cfg.razorpayKeyId || cfg.paymentMock);
  $$('[data-brand]').forEach((e) => (e.textContent = cfg.brand));
  $$('[data-repl]').forEach((e) => (e.textContent = cfg.replacementDays));
  $$('[data-email]').forEach((a) => (a.href = `mailto:${B.email}`));
  $$('[data-email-text]').forEach((a) => (a.textContent = B.email));
  $$('[data-legal]').forEach((e) => (e.textContent = [`© ${new Date().getFullYear()} ${B.legalName || cfg.brand}`, B.address].filter(Boolean).join(' · ')));
  if (B.whatsapp) {
    const wa = `https://wa.me/${B.whatsapp}?text=${encodeURIComponent('Hi ' + cfg.brand + ', I have a question')}`;
    $$('[data-wa-wrap]').forEach((e) => (e.hidden = false));
    $$('[data-whatsapp]').forEach((a) => { a.href = wa; a.target = '_blank'; a.rel = 'noopener'; });
  }
  $('#pgrid').innerHTML = CARDS.map((c) => {
    const b = cfg.bundles.find((x) => x.id === c.bundle);
    if (!b) return '';
    const price = online ? `₹${rupee(b.prepaid)}<s>₹${rupee(b.cod)}</s>` : `₹${rupee(b.cod)}`;
    return `<a class="pcard" href="${c.href}" data-pid="${b.id}">
      <span class="pc-badge ${b.soon ? 'soon' : ''}">${b.soon ? 'Launching soon' : 'Available now'}</span>
      <img src="${c.img}" alt="${esc(c.name)}" loading="lazy" width="600" height="600">
      <div class="pcard-body"><h3>${esc(c.name)}</h3><p>${esc(c.line)}</p>
        <div class="pc-price">${price}</div>
        <span class="btn ${b.soon ? 'is-soon' : 'btn-buy'}">${b.soon ? 'View details' : 'Shop now'}</span></div></a>`;
  }).join('');
  $('#pgrid').addEventListener('click', (e) => { const c = e.target.closest('.pcard'); if (c) track('home_product_click', { product: c.dataset.pid }); });
})();
