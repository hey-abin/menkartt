// Menkartt product pages (/p/<slug>): checkout, payments and tracking, shared with the main store flow.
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
  if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong. Please try again.'), { fields: j.fields, needOtp: j.needOtp });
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

let cfg; let bundle; let P; let payMethod = 'cod'; let prepaidAvailable = true;
let cid = store.sget('cid') || rid(); store.sset('cid', cid);
let currentOrder = null;
const rupee = (n) => Number(n).toLocaleString('en-IN');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const priceFor = (b = bundle, m = payMethod) => (m === 'cod' ? b.cod : b.prepaid);
const bestPrice = (b) => (prepaidAvailable ? b.prepaid : b.cod);

function render() {
  const save = bundle.cod - bundle.prepaid;
  $$('[data-price-prepaid]').forEach((e) => (e.textContent = rupee(bestPrice(bundle))));
  $$('[data-price-cod]').forEach((e) => (e.textContent = rupee(bundle.cod)));
  $$('[data-save]').forEach((e) => (e.textContent = save));
  $$('[data-cta-price]').forEach((e) => (e.textContent = rupee(bestPrice(bundle))));
  $$('[data-sheet-prepaid]').forEach((e) => (e.textContent = rupee(bundle.prepaid)));
  $$('[data-sheet-cod]').forEach((e) => (e.textContent = rupee(bundle.cod)));
  $$('[data-sheet-save]').forEach((e) => (e.textContent = save));
  $$('.pack').forEach((p) => { const on = p.dataset.id === bundle.id; p.classList.toggle('on', on); p.setAttribute('aria-checked', on); });
  $$('.pay-opt').forEach((p) => p.classList.toggle('on', p.dataset.pay === payMethod));
  const total = priceFor();
  $('#sum-label').textContent = `${P.name}`;
  $('#sum-sub').textContent = rupee(bundle.cod);
  $('#sum-disc-row').hidden = payMethod !== 'prepaid';
  $('#sum-disc').textContent = save;
  $('#sum-total').textContent = rupee(total);
  $('#place-btn').textContent = payMethod === 'cod' ? `Place order · ₹${rupee(total)}` : `Pay ₹${rupee(total)} securely`;
  // hide strike-through prices when there is no online offer
  $$('.price-now s, .sb-price s').forEach((s) => (s.hidden = !prepaidAvailable));
}

// checkout pack boxes: COD price first (COD is the default), online price as the saving
function sheetPackHTML(b) {
  return `<button type="button" class="pack" data-id="${b.id}" role="radio">
    ${b.tag ? `<span class="p-tag">${b.tag}</span>` : ''}
    <b>${b.title}</b><span class="p-sub">${b.subtitle}</span>
    <span class="p-price">₹${rupee(b.cod)} <small>COD</small></span>
    <span class="p-each">${prepaidAvailable ? `or ₹${rupee(b.prepaid)} online` : 'Free delivery'}</span></button>`;
}
function packHTML(b) {
  const p = bestPrice(b);
  const each = b.qty > 1 ? `<span class="p-each">₹${Math.round(p / b.qty)} each</span>` : '<span class="p-each">Free delivery</span>';
  return `<button type="button" class="pack" data-id="${b.id}" role="radio">
    ${b.tag ? `<span class="p-tag">${b.tag}</span>` : ''}
    <b>${b.title}</b><span class="p-sub">${b.subtitle}</span>
    <span class="p-price">₹${rupee(p)}${prepaidAvailable ? `<s>₹${rupee(b.cod)}</s>` : ''}</span>${each}</button>`;
}

// ---------- product content ----------
const slug = (qs.get('p') || '').toLowerCase();
function fillContent() {
  document.title = P.title;
  $('meta[name="description"]').content = P.description;
  $('meta[property="og:title"]').content = P.title;
  $('meta[property="og:description"]').content = P.description;
  $('meta[property="og:image"]').content = location.origin + P.images[0][0];
  $('#eyebrow').textContent = P.eyebrow; $('#p-name').textContent = P.name; $('#p-sub').textContent = P.subtitle; $('#p-lead').textContent = P.lead;
  $('#slides').innerHTML = P.images.map(([src, alt], i) => `<figure class="g-slide g-white"><img src="${src}" alt="${esc(alt)}" width="1500" height="1500" ${i ? 'loading="lazy"' : 'fetchpriority="high"'}></figure>`).join('');
  $('#img-note').textContent = P.imageNote;
  const dbl = (s) => s + s;
  const strip = P.strip.map((t) => `<span><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> ${esc(t)}</span>`).join('');
  $('#strip').innerHTML = dbl(strip);
  $('#pb-kicker').textContent = P.problem.kicker; $('#pb-h').innerHTML = P.problem.h;
  $('#pb-points').innerHTML = P.problem.points.map((t) => `<li>${t}</li>`).join('');
  $('#pb-bridge').innerHTML = P.problem.bridge;
  const ic = ['#i-check', '#i-spine', '#i-clock'];
  $('#features').innerHTML = P.features.map(([b, t], i) => `<div class="feature"><span class="f-ico"><svg class="ic" aria-hidden="true"><use href="${ic[i % 3]}"/></svg></span><div><b>${esc(b)}</b><p>${esc(t)}</p></div></div>`).join('');
  $('#steps').innerHTML = P.steps.map(([b, t], i) => `<li><span class="s-num">${i + 1}</span><b>${esc(b)}</b><p>${esc(t)}</p></li>`).join('');
  const bi = ['#i-check', '#i-shield', '#i-wind', '#i-person', '#i-users', '#i-ruler'];
  $('#benefits').innerHTML = P.benefits.map(([b, t], i) => `<div class="benefit"><span class="b-ico"><svg class="ic" aria-hidden="true"><use href="${bi[i % 6]}"/></svg></span><b>${esc(b)}</b><p>${esc(t)}</p></div>`).join('');
  // photo carousel + optional video, like the belt page
  $('#vcar').innerHTML = P.images.map(([src, alt]) => `<figure class="v-card v-img"><img src="${src}" alt="${esc(alt)}" loading="lazy" width="1500" height="1500"><figcaption>${esc(alt)}</figcaption></figure>`).join('');
  if (P.video) {
    const v = $('#pvideo'); v.src = P.video.src; if (P.video.poster) v.poster = P.video.poster;
    $('#vid-kicker').textContent = P.video.kicker || 'Watch'; $('#vid-note').textContent = P.video.note || '';
    $('#video').hidden = false;
    v.addEventListener('play', () => track('video_play', { where: 'page', product: slug }), { once: true });
  }
  $('#faqs').innerHTML = P.faqs.map(([q, t]) => `<details><summary>${esc(q)}</summary><p>${t}</p></details>`).join('');
  $('#offer-cards').innerHTML = `<div class="o-card best"><img src="${P.images[0][0]}" alt="" loading="lazy" width="900" height="900"><div><h3>${esc(P.name)}</h3>
    <div class="o-price">₹${rupee(bestPrice(bundle))}${prepaidAvailable ? `<s>₹${rupee(bundle.cod)}</s>` : ''}</div>
    <p class="o-sub">${prepaidAvailable ? `With online payment · or ₹${rupee(bundle.cod)} Cash on Delivery` : 'Cash on Delivery · Free delivery'}</p>
    <button class="btn btn-buy shine" data-buy>Get it now</button></div></div>`;
}

function fillBusiness() {
  const B = cfg.business;
  $$('[data-brand]').forEach((e) => (e.textContent = cfg.brand));
  $$('[data-repl]').forEach((e) => (e.textContent = cfg.replacementDays));
  if (B.whatsapp) {
    const wa = `https://wa.me/${B.whatsapp}?text=${encodeURIComponent(P.waText)}`;
    $$('[data-wa-wrap]').forEach((e) => (e.hidden = false));
    $$('[data-whatsapp]').forEach((a) => { a.href = wa; a.target = '_blank'; a.rel = 'noopener'; a.addEventListener('click', () => track('whatsapp_click')); });
  }
  $$('[data-email]').forEach((a) => (a.href = `mailto:${B.email}`));
  $$('[data-email-text]').forEach((a) => (a.textContent = B.email));
  $$('[data-legal]').forEach((e) => (e.textContent = [`© ${new Date().getFullYear()} ${B.legalName || cfg.brand}`, B.address].filter(Boolean).join(' · ')));
  if (!cfg.codEnabled) { payMethod = 'prepaid'; const pr = $('input[name="payMethod"][value="prepaid"]'); if (pr) pr.checked = true; $('#cod-opt').hidden = true; $$('.cta-note').forEach((e) => (e.hidden = true)); }
  // Online payment not set up → only COD, priced at the regular price
  if (!cfg.razorpayKeyId && !cfg.paymentMock && cfg.codEnabled) {
    prepaidAvailable = false;
    $('.pay-opt[data-pay="prepaid"]').hidden = true;
    $('input[name="payMethod"][value="cod"]').checked = true; payMethod = 'cod';
    $$('.offer-chip').forEach((e) => (e.hidden = true));
    $('.price-label').textContent = 'Inclusive of all taxes · Cash on Delivery';
  }
}

// header shadow, sticky buy bar, back-to-top
function initPageFX() {
  const header = $('#header'); const sticky = $('#sticky'); const heroCta = $('#hero-cta'); const toTop = $('#to-top');
  let heroCtaVisible = false;
  new IntersectionObserver(([e]) => { heroCtaVisible = e.isIntersecting; updateSticky(); }, { threshold: 0.3 }).observe(heroCta);
  function updateSticky() { sticky.classList.toggle('show', !heroCtaVisible && $('#sheet').hidden); }
  window.updateSticky = updateSticky;
  addEventListener('scroll', () => { header.classList.toggle('scrolled', scrollY > 10); toTop.classList.toggle('show', scrollY > 700); }, { passive: true });
  toTop.addEventListener('click', () => scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' }));
  new IntersectionObserver(([e]) => { if (e.isIntersecting) { track('view_content', { product: slug }, true); if (!sentOnce.has('pixel_vc')) { sentOnce.add('pixel_vc'); pixel('track', 'ViewContent', { value: bestPrice(bundle), currency: 'INR', content_type: 'product', content_ids: [bundle.id] }); } } }, { threshold: 0.5 }).observe($('#offer'));
  setTimeout(updateSticky, 300);
}

// ---------- gallery ----------
function initGallery() {
  const slides = $('#slides'); const thumbs = $('#thumbs'); const items = $$('.g-slide', slides);
  thumbs.innerHTML = items.map((s, i) => `<button aria-label="Image ${i + 1}" data-i="${i}"><img src="${$('img', s).src}" alt="" loading="lazy"></button>`).join('');
  let idx = 0; let timer;
  const go = (i) => { idx = (i + items.length) % items.length; slides.scrollTo({ left: idx * slides.clientWidth, behavior: 'smooth' }); };
  const sync = () => {
    idx = Math.round(slides.scrollLeft / slides.clientWidth);
    items.forEach((s, j) => s.classList.toggle('active', j === idx));
    $$('button', thumbs).forEach((b, j) => b.classList.toggle('on', j === idx));
    // Scroll ONLY the thumbnail strip sideways. (scrollIntoView would also scroll the whole page back up to the gallery.)
    const t = $$('button', thumbs)[idx];
    if (t) thumbs.scrollTo({ left: t.offsetLeft - thumbs.clientWidth / 2 + t.offsetWidth / 2, behavior: 'smooth' });
  };
  // Autoplay only while the gallery is on screen
  let galleryVisible = true;
  new IntersectionObserver(([e]) => { galleryVisible = e.isIntersecting; }, { threshold: 0.3 }).observe(slides);
  const auto = () => { clearInterval(timer); if (!reduceMotion) timer = setInterval(() => { if (galleryVisible && !document.hidden) go(idx + 1); }, 4200); };
  slides.addEventListener('scroll', () => requestAnimationFrame(sync), { passive: true });
  thumbs.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { go(+b.dataset.i); auto(); } });
  $('.g-prev').addEventListener('click', () => { go(idx - 1); auto(); });
  $('.g-next').addEventListener('click', () => { go(idx + 1); auto(); });
  ['pointerdown', 'touchstart'].forEach((ev) => slides.addEventListener(ev, () => clearInterval(timer), { passive: true }));
  slides.addEventListener('touchend', auto, { passive: true });
  sync(); auto();
}

// ---------- checkout sheet ----------
const sheet = $('#sheet'); const backdrop = $('#sheet-backdrop'); const form = $('#checkout');
function showPanel(which) {
  form.hidden = which !== 'form'; $('#pay-retry').hidden = which !== 'retry'; $('#thanks').hidden = which !== 'thanks'; $('#otp').hidden = which !== 'otp';
  $('#sheet-title').textContent = which === 'thanks' ? 'Thank you!' : which === 'retry' ? 'Almost done' : which === 'otp' ? 'Verify your number' : 'Complete your order';
}
function openSheet(src) {
  track('add_to_cart', { bundle: bundle.id, from: src });
  pixel('track', 'AddToCart', { value: bestPrice(bundle), currency: 'INR', content_name: P.name, content_type: 'product', content_ids: [bundle.id] });
  if (!currentOrder || currentOrder.done) showPanel('form');
  sheet.hidden = false; backdrop.hidden = false; document.body.classList.add('lock'); window.updateSticky?.();
  setTimeout(() => { if (!form.hidden && !form.name.value && matchMedia('(min-width: 700px)').matches) form.name.focus({ preventScroll: true }); }, 300);
}
function closeSheet() { sheet.hidden = true; backdrop.hidden = true; document.body.classList.remove('lock'); window.updateSticky?.(); }
$('#sheet-close').addEventListener('click', closeSheet);
backdrop.addEventListener('click', closeSheet);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sheet.hidden) closeSheet(); });

function selectBundle(id) { bundle = cfg.bundles.find((b) => b.id === id) || cfg.bundles[0]; render(); }
document.addEventListener('click', (e) => {
  const p = e.target.closest('.pack'); if (p) { selectBundle(p.dataset.id); saveProgress(); }
  const b = e.target.closest('[data-buy]');
  if (b) {
    if (b.dataset.bundle) selectBundle(b.dataset.bundle);
    openSheet(b.closest('.sticky-bar') ? 'sticky' : b.closest('.header') ? 'header' : b.closest('.offer') ? 'offer' : 'hero');
  }
});
$$('input[name="payMethod"]').forEach((r) => r.addEventListener('change', () => { payMethod = r.value; render(); saveProgress(); }));

const FIELDS = ['name', 'phone', 'pincode', 'city', 'state', 'address', 'area', 'landmark'];
try { const saved = JSON.parse(store.get('form') || '{}'); FIELDS.forEach((f) => { if (saved[f]) form[f].value = saved[f]; }); } catch {}

let progressTimer;
function saveProgress() {
  store.set('form', JSON.stringify(Object.fromEntries(FIELDS.map((f) => [f, form[f].value]))));
  clearTimeout(progressTimer);
  progressTimer = setTimeout(() => {
    const phone = form.phone.value.replace(/\D/g, '');
    if (!/^[6-9]\d{9}$/.test(phone)) return;
    track('checkout_start', {}, true);
    if (!sentOnce.has('pixel_ic')) { sentOnce.add('pixel_ic'); pixel('track', 'InitiateCheckout', { value: priceFor(), currency: 'INR', num_items: bundle.qty }); }
    api('/api/checkout/progress', { cid, vid, phone, name: form.name.value, pincode: form.pincode.value, city: form.city.value, bundleId: bundle.id, payMethod, attribution }).catch(() => {});
  }, 600);
}
form.addEventListener('input', (e) => { e.target.classList.remove('bad'); saveProgress(); });
form.phone.addEventListener('input', () => { form.phone.value = form.phone.value.replace(/\D/g, '').slice(0, 10); });

let lastPin = '';
const pinLookup = async () => {
  form.pincode.value = form.pincode.value.replace(/\D/g, '').slice(0, 6);
  if (form.pincode.value.length !== 6 || form.pincode.value === lastPin) return;
  lastPin = form.pincode.value;
  try {
    const r = await (await fetch(`https://api.postalpincode.in/pincode/${form.pincode.value}`)).json();
    const po = r?.[0]?.PostOffice?.[0];
    if (po) {
      if (!form.city.value) form.city.value = po.District;
      if (!form.state.value) form.state.value = po.State;
      saveProgress();
    } else { form.pincode.classList.add('bad'); }
  } catch { lastPin = ''; }
};
['input', 'change', 'blur', 'keyup'].forEach((ev) => form.pincode.addEventListener(ev, pinLookup));
if (form.pincode.value.length === 6) pinLookup();

function validate() {
  const v = Object.fromEntries(FIELDS.map((f) => [f, form[f].value.trim()]));
  const bad = [];
  if (v.name.length < 2) bad.push('name');
  if (!/^[6-9]\d{9}$/.test(v.phone)) bad.push('phone');
  if (!/^\d{6}$/.test(v.pincode)) bad.push('pincode');
  if (!v.city) bad.push('city');
  if (!v.state) bad.push('state');
  if (v.address.length < 2) bad.push('address');
  if (v.area.length < 3) bad.push('area');
  return { v, bad };
}

// ---------- phone OTP for Cash on Delivery (SMS code; token proves the phone for 30 min) ----------
let otpToken = ''; let otpPhone = '';
const otpVerified = (phone) => !cfg.otpCod || (otpToken && otpPhone === phone);
let otpTimer;
function runOtp(phone) {
  return new Promise(async (resolve, reject) => {
    const err = (m) => { $('#otp-error').textContent = m || ''; $('#otp-error').hidden = !m; };
    const cool = () => {
      clearInterval(otpTimer); let n = 30; const b = $('#otp-resend'); b.disabled = true; b.textContent = `Resend code (${n}s)`;
      otpTimer = setInterval(() => { n -= 1; if (n <= 0) { clearInterval(otpTimer); b.disabled = false; b.textContent = 'Resend code'; } else b.textContent = `Resend code (${n}s)`; }, 1000);
    };
    const send = async () => {
      err(''); const r = await api('/api/otp/send', { phone });
      if (r.skip) { clearInterval(otpTimer); resolve(''); return false; }   // SMS not available → server allows a flagged order
      if (r.mockCode) { $('#otp-mock').hidden = false; $('#otp-mock').textContent = `Test mode: code is ${r.mockCode}`; }
      cool(); return true;
    };
    try { if (!(await send())) return; } catch (e) { showError(e.message); return reject(e); }
    $('#otp-phone').textContent = '+91 ' + phone; $('#otp-code').value = ''; showPanel('otp'); $('#otp-code').focus();
    const done = (fn, v) => { clearInterval(otpTimer); ['otp-ok', 'otp-resend', 'otp-back'].forEach((id) => { const el = $('#' + id); el.onclick = null; }); fn(v); };
    $('#otp-ok').onclick = async () => {
      const btn = $('#otp-ok'); const code = $('#otp-code').value.replace(/\D/g, '');
      if (code.length !== 4) return err('Please enter the 4-digit code.');
      btn.disabled = true; err('');
      try { const r = await api('/api/otp/verify', { phone, code }); otpToken = r.token; otpPhone = phone; track('otp_verified', {}, true); done(resolve, r.token); }
      catch (e) { err(e.message); } finally { btn.disabled = false; }
    };
    $('#otp-resend').onclick = async () => { try { await send(); } catch (e) { err(e.message); } };
    $('#otp-back').onclick = () => { showPanel('form'); done(reject, new Error('cancelled')); };
    $('#otp-code').oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4); if (e.target.value.length === 4) $('#otp-ok').click(); };
  });
}

function showError(msg, fields = []) {
  const box = $('#form-error'); box.textContent = msg; box.hidden = !msg;
  fields.forEach((f) => form[f]?.classList.add('bad'));
  if (fields[0] && form[fields[0]]) form[fields[0]].focus();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  const { v, bad } = validate();
  if (bad.length) {
    const names = { name: 'your name', phone: 'a valid 10-digit mobile number', pincode: 'a 6-digit PIN code', city: 'city', state: 'state', address: 'house no. / building', area: 'road / area / colony' };
    return showError(`Please enter ${bad.map((b) => names[b]).join(', ')}.`, bad);
  }
  const btn = $('#place-btn'); btn.disabled = true; const label = btn.textContent; btn.textContent = 'Please wait…';
  try {
    if (payMethod === 'cod' && !otpVerified(v.phone)) { try { await runOtp(v.phone); } catch { return; } showPanel('form'); }
    const res = await api('/api/orders', { cid, vid, bundleId: bundle.id, payMethod, customer: v, attribution, otpToken: otpPhone === v.phone ? otpToken : '' });
    currentOrder = { ...res, customer: v, bundle };
    if (res.payMethod === 'cod') return orderDone();
    pixel('track', 'AddPaymentInfo', { value: res.amount, currency: 'INR' });
    openPayment();
  } catch (err) {
    if (err.needOtp) { otpToken = ''; }
    showError(err.message, err.fields || []);
  } finally { btn.disabled = false; btn.textContent = label; }
});

// ---------- after a COD order: optional "pay ₹399 now, save ₹50" (closable; skipping keeps the COD order) ----------
function showCodUpgrade() {
  const o = currentOrder;
  if (!o || o.payMethod !== 'cod' || !prepaidAvailable || !(o.bundle.cod > o.bundle.prepaid)) return;
  $('#cu-no').textContent = '#' + o.orderNo;
  $('#cu-cod').textContent = rupee(o.bundle.cod);
  $$('.cu-cod2').forEach((e) => (e.textContent = rupee(o.bundle.cod)));
  $$('.cu-pre').forEach((e) => (e.textContent = rupee(o.bundle.prepaid)));
  $$('.cu-save').forEach((e) => (e.textContent = rupee(o.bundle.cod - o.bundle.prepaid)));
  $('#cod-up').hidden = false;
  track('cod_upgrade_shown', { orderNo: o.orderNo });
}
const closeCodUpgrade = () => { $('#cod-up').hidden = true; };
$('#cu-close').addEventListener('click', closeCodUpgrade);
$('#cu-skip').addEventListener('click', closeCodUpgrade);
$('#cod-up').addEventListener('click', (e) => { if (e.target.id === 'cod-up') closeCodUpgrade(); });
$('#cu-pay').addEventListener('click', async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  try {
    const r = await api(`/api/orders/${currentOrder.orderNo}/prepay`, { vid });
    track('cod_upgrade_click', { orderNo: currentOrder.orderNo });
    currentOrder.razorpay = r.razorpay; currentOrder.upgrading = true; currentOrder.upgradeAmount = r.amount;
    closeCodUpgrade();
    openPayment();
  } catch (err) { alert(err.message); } finally { btn.disabled = false; }
});
function upgradePaid() {
  const o = currentOrder; o.upgrading = false;
  o.payMethod = 'prepaid'; o.amount = o.upgradeAmount;
  track('cod_upgrade_paid', { orderNo: o.orderNo });
  orderDone({ skipPixel: true });
}

// ---------- payment ----------
let rzpLoading;
function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve();
  rzpLoading ??= new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://checkout.razorpay.com/v1/checkout.js'; s.onload = res; s.onerror = () => { rzpLoading = null; rej(new Error('Could not load the payment window. Check your internet and try again.')); }; document.head.appendChild(s); });
  return rzpLoading;
}

async function openPayment() {
  const o = currentOrder;
  track('payment_initiated', { orderNo: o.orderNo, amount: o.amount });
  if (o.razorpay.mock) { $('#mockpay').hidden = false; return; }
  try { await loadRazorpay(); } catch (e) { return paymentNotDone(e.message); }
  const rzp = new window.Razorpay({
    key: o.razorpay.keyId, order_id: o.razorpay.orderId, amount: o.razorpay.amountPaise, currency: 'INR',
    name: cfg.brand, description: `${P.name}`, image: P.images[0][0],
    prefill: { name: o.customer.name, contact: '+91' + o.customer.phone },
    notes: { orderNo: o.orderNo }, theme: { color: '#ff2e63' },
    handler: async (resp) => {
      try { await api('/api/payments/verify', { orderNo: o.orderNo, ...resp }); if (o.upgrading) upgradePaid(); else orderDone(); }
      catch { paymentNotDone(`We could not confirm the payment. If money was deducted it will be auto-confirmed shortly – email ${cfg.business.email} with your order number.`); }
    },
    modal: { ondismiss: () => { if (o.upgrading) { o.upgrading = false; return; } if (!currentOrder.done) { api('/api/payments/failed', { orderNo: o.orderNo, reason: 'Payment window closed' }).catch(() => {}); track('payment_cancelled', { orderNo: o.orderNo }); paymentNotDone(); } } },
  });
  rzp.on('payment.failed', (r) => { track('payment_failed', { orderNo: o.orderNo, reason: r?.error?.description || '' }); });
  rzp.open();
}

function paymentNotDone(msg) {
  const o = currentOrder;
  $('#retry-amt').textContent = rupee(o.amount);
  $('#switch-amt').textContent = rupee(o.bundle.cod);
  $('#switch-cod').hidden = !cfg.codEnabled;
  if (msg) $('#pay-retry p').textContent = msg;
  showPanel('retry');
  sheet.hidden = false; backdrop.hidden = false; document.body.classList.add('lock');
}
$('#retry-pay').addEventListener('click', openPayment);
$('#switch-cod').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    const ph = currentOrder.customer?.phone;
    if (ph && !otpVerified(ph)) { try { await runOtp(ph); } catch { return; } showPanel('retry'); }
    const r = await api(`/api/orders/${currentOrder.orderNo}/switch-cod`, { vid, otpToken: otpPhone === ph ? otpToken : '' });
    Object.assign(currentOrder, r); track('cod_switch', { orderNo: r.orderNo }); orderDone();
  } catch (err) { alert(err.message); } finally { e.target.disabled = false; }
});
$('#mock-ok').addEventListener('click', async () => {
  $('#mockpay').hidden = true;
  try { await api('/api/payments/mock-success', { orderNo: currentOrder.orderNo }); if (currentOrder.upgrading) upgradePaid(); else orderDone(); } catch (e) { paymentNotDone(e.message); }
});
$('#mock-fail').addEventListener('click', () => {
  $('#mockpay').hidden = true;
  if (currentOrder.upgrading) { currentOrder.upgrading = false; return; }
  api('/api/payments/failed', { orderNo: currentOrder.orderNo, reason: 'Test: payment closed' }).catch(() => {});
  track('payment_cancelled', { orderNo: currentOrder.orderNo }); paymentNotDone();
});

function orderDone(opts = {}) {
  const o = currentOrder; o.done = true;
  if (!opts.skipPixel) pixel('track', 'Purchase', { value: o.amount, currency: 'INR', content_ids: [o.bundle.id], content_type: 'product', num_items: o.bundle.qty }, { eventID: o.orderNo });
  store.set('form', '{}'); cid = rid(); store.sset('cid', cid);
  $('#t-order').textContent = '#' + o.orderNo;
  const cod = o.payMethod === 'cod';
  $('#t-box').innerHTML = `<div><span>${esc(P.name)}</span><b>₹${rupee(o.amount)}</b></div>
    <div><span>Payment</span><b>${cod ? 'Cash on Delivery' : 'Paid online ✓'}</b></div>
    <div><span>Deliver to</span><b>${esc(o.customer.name)}, ${esc(o.customer.city)} ${esc(o.customer.pincode)}</b></div>`;
  $('#t-next').innerHTML = (cod
    ? [`Our team will WhatsApp you on <b>+91 ${esc(o.customer.phone)}</b> to confirm.`, `Keep <b>₹${rupee(o.amount)}</b> ready when the parcel arrives.`]
    : ['Payment received.'])
    .concat(['Delivery time depends on your PIN code. Email us your order number for an update.', ...P.thanksTips]).map((t) => `<li>${t}</li>`).join('');
  $('#t-help').href = `mailto:${cfg.business.email}?subject=${encodeURIComponent(`Order ${o.orderNo}`)}`;
  showPanel('thanks');
  sheet.hidden = false; backdrop.hidden = false; document.body.classList.add('lock');
  sheet.scrollTop = 0;
  if (o.payMethod === 'cod' && !opts.skipPixel) setTimeout(showCodUpgrade, 700);
}

// ---------- boot ----------
(async function boot() {
  const { PRODUCTS } = await import('/products.js');
  P = PRODUCTS[slug];
  if (!P) { location.replace('/store'); return; }
  track('page_view', { path: location.pathname, product: slug });
  try { cfg = await (await fetch('/api/config')).json(); } catch { cfg = null; }
  if (!cfg) return;
  if (cfg.metaPixelId) loadPixel(cfg.metaPixelId);
  bundle = cfg.bundles.find((b) => b.id === P.bundle);
  if (!bundle) { location.replace('/store'); return; }
  cfg.bundles = [bundle];
  fillBusiness();
  fillContent();
  $('#sheet-packs').innerHTML = sheetPackHTML(bundle);
  render(); initGallery(); initPageFX();
  if (bundle.soon) {
    // ordering is switched off until we hold stock (the server refuses these orders too)
    $$('[data-buy]').forEach((el) => { el.disabled = true; el.classList.add('is-soon'); el.textContent = 'Launching soon'; });
    $('#offer').insertAdjacentHTML('beforeend', `<p class="soon-note"><b>Launching soon.</b> We are not taking orders for this product yet. Email <a href="mailto:${esc(cfg.business.email)}?subject=${encodeURIComponent('Notify me: ' + P.name)}">${esc(cfg.business.email)}</a> and we’ll let you know when it is available.</p>`);
    $$('.cta-note, .mini-trust').forEach((e) => (e.hidden = true));
    $('#sticky').hidden = true;
  }
  if (location.hash === '#buy') openSheet('link');
})();
