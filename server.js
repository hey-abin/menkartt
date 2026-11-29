import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { adminIndex, adminLogin } from './admin/pages.js';
import { config, publicConfig, bundleById } from './src/config.js';
import { db, initDb } from './src/db.js';
import { razorpayEnabled, createRazorpayOrder, verifyPaymentSignature, verifyWebhookSignature } from './src/razorpay.js';
import { login, logout, requireAdmin, isAdmin } from './src/auth.js';
import { sendOrderAlert, istDayStart, alertsEnabled } from './src/notify.js';
import { otpEnabled, sendOtp, verifyOtp, tokenValid, skipAllowed } from './src/otp.js';

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const ROOT = import.meta.dirname;
// Dashboard HTML lives in a JS module so it is always bundled (Vercel does not ship loose .html files with the function)
const PAGES = { adminIndex, adminLogin };

// Connect to the database once, on the first request (works for a normal server and for Vercel functions)
let dbReady;
app.use(async (_req, res, next) => {
  try { await (dbReady ??= initDb()); next(); }
  catch (e) { dbReady = null; console.error('DB init failed', e); res.status(503).json({ error: 'Store is starting, please try again in a moment.' }); }
});

// ---------- security headers ----------
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' https://checkout.razorpay.com https://connect.facebook.net",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: https://www.facebook.com https://*.facebook.com https://*.razorpay.com",
    "media-src 'self'",
    "connect-src 'self' https://api.postalpincode.in https://*.razorpay.com https://www.facebook.com https://connect.facebook.net",
    "frame-src https://api.razorpay.com https://checkout.razorpay.com https://www.facebook.com",
  ].join('; '));
  next();
});

// ---------- tiny per-IP rate limiter ----------
const buckets = new Map();
function rateLimit(name, max, windowMs) {
  return (req, res, next) => {
    const key = `${name}:${req.ip}`; const now = Date.now();
    const b = buckets.get(key) || { n: 0, reset: now + windowMs };
    if (now > b.reset) { b.n = 0; b.reset = now + windowMs; }
    b.n += 1; buckets.set(key, b);
    if (b.n > max) return res.status(429).json({ error: 'Too many requests, please slow down.' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60_000).unref();

// Razorpay webhook needs the raw body, so it is registered before express.json()
app.post('/api/razorpay/webhook', express.raw({ type: '*/*', limit: '200kb' }), async (req, res) => {
  try {
    if (!verifyWebhookSignature(req.body, req.headers['x-razorpay-signature'])) return res.status(400).send('bad signature');
    const evt = JSON.parse(req.body.toString('utf8'));
    const pay = evt?.payload?.payment?.entity;
    if (pay?.order_id) {
      const order = await db.findOne('orders', { razorpayOrderId: pay.order_id });
      if (order && evt.event === 'payment.captured' && order.paymentStatus !== 'paid') {
        await markPaid(order, pay.id, 'webhook');
      } else if (order && evt.event === 'payment.failed' && order.paymentStatus !== 'paid') {
        await db.updateOne('orders', { _id: order._id }, {
          paymentStatus: 'failed', lastPaymentError: pay.error_description || 'failed', updatedAt: new Date(),
          history: [...(order.history || []), { ts: new Date(), msg: `Payment failed (webhook): ${pay.error_description || ''}` }],
        });
      }
    }
    res.json({ ok: true });
  } catch (e) { console.error('webhook', e); res.status(500).send('error'); }
});

app.use(express.json({ limit: '20kb' }));

// ---------- helpers ----------
const clean = (v, max = 200) => String(v ?? '').replace(/[<>]/g, '').trim().slice(0, max);
const isPhone = (p) => /^[6-9]\d{9}$/.test(p);
const isPin = (p) => /^\d{6}$/.test(p);
const id = (n = 10) => crypto.randomBytes(n).toString('hex');
const smallData = (d) => Object.fromEntries(Object.entries(d && typeof d === 'object' ? d : {}).slice(0, 8)
  .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => [clean(k, 30), typeof v === 'string' ? clean(v, 120) : v]));
const normPhone =(p) => String(p || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');

function attributionFrom(a = {}) {
  const source = clean(a.source, 60).toLowerCase();
  const fbclid = clean(a.fbclid, 300);
  const isAd = Boolean(fbclid) || ['facebook', 'fb', 'instagram', 'ig', 'meta'].includes(source) || clean(a.medium, 40).toLowerCase().includes('paid');
  let src = source || (a.referrer ? (() => { try { return new URL(a.referrer).hostname.replace(/^www\./, ''); } catch { return 'referral'; } })() : 'direct');
  if (isAd && !source) src = 'meta-ad';
  if (['facebook', 'fb', 'instagram', 'ig', 'meta'].includes(src)) src = isAd ? 'meta-ad' : src;
  return {
    src, isAd,
    campaign: clean(a.campaign, 120), medium: clean(a.medium, 60), content: clean(a.content, 120),
    referrer: clean(a.referrer, 300), landing: clean(a.landing, 300), fbclid: fbclid ? 'yes' : '',
  };
}

// counts for the owner alert: real orders = COD or paid online
async function orderCounts() {
  const real = { paymentStatus: { $in: ['cod', 'paid'] } };
  const [todayCount, totalCount] = await Promise.all([
    db.countDocuments('orders', { ...real, createdAt: { $gte: istDayStart() } }),
    db.countDocuments('orders', real),
  ]);
  return { todayCount: Math.max(todayCount, 1), totalCount: Math.max(totalCount, 1) };
}
async function alertOwner(orderNo) {
  try {
    if (!alertsEnabled()) return;
    const order = await db.findOne('orders', { _id: orderNo });
    if (order) await sendOrderAlert(order, await orderCounts());
  } catch (e) { console.error('alertOwner', e.message); }
}

async function markPaid(order, paymentId, via) {
  const now = new Date();
  // only the first confirmation wins (verify call and Razorpay webhook can arrive together)
  const upgrade = order.payMethod === 'cod' && order.prepayAmount;
  const amount = upgrade ? order.prepayAmount : order.amount;
  const updated = await db.updateOne('orders', { _id: order._id, paymentStatus: { $ne: 'paid' } }, {
    paymentStatus: 'paid', payMethod: 'prepaid', amount, razorpayPaymentId: paymentId, paidAt: now, updatedAt: now,
    status: ['new', 'pending_payment'].includes(order.status) ? 'new' : order.status,
    history: [...(order.history || []), { ts: now, msg: `Paid online ₹${amount}${upgrade ? ' (switched from COD, ₹' + (order.amount - amount) + ' saved)' : ''} (${via})` }],
  });
  if (!updated) return;
  await alertOwner(order.orderNo);
  if (order.customer?.phone) await supersedeUnpaid(order.customer.phone, order.orderNo);
  if (order.cid) await db.updateOne('checkouts', { _id: order.cid }, { status: 'converted', orderNo: order.orderNo, updatedAt: now });
  await db.insertOne('events', { _id: id(), vid: order.vid, type: 'purchase', ts: now, src: order.src, data: { orderNo: order.orderNo, amount: order.amount, payMethod: 'prepaid' } });
}

// ---------- public API ----------
app.get('/api/config', (_req, res) => res.json(publicConfig()));

const EVENT_TYPES = new Set(['home_product_click', 'page_view', 'view_content', 'video_play', 'add_to_cart', 'checkout_start',
  'payment_initiated', 'payment_failed', 'payment_cancelled', 'cod_switch', 'whatsapp_click', 'cod_nudge_shown', 'cod_nudge_to_online', 'cod_upgrade_shown', 'cod_upgrade_click', 'cod_upgrade_paid']);

app.post('/api/track', rateLimit('track', 120, 60_000), async (req, res) => {
  try {
    const b = req.body || {};
    const vid = clean(b.vid, 40); const type = clean(b.type, 40);
    if (!vid || !EVENT_TYPES.has(type)) return res.status(400).json({ error: 'bad event' });
    const attr = attributionFrom(b.attribution);
    const now = new Date();
    await db.insertOne('events', { _id: id(), vid, sid: clean(b.sid, 40), type, ts: now, src: attr.src, isAd: attr.isAd, campaign: attr.campaign, data: smallData(b.data) });
    if (type === 'page_view') {
      const existing = await db.findOne('visitors', { vid });
      if (!existing) {
        await db.insertOne('visitors', { _id: vid, vid, firstSeen: now, lastSeen: now, ...attr, device: clean(b.device, 30), visits: 1 });
      } else {
        await db.updateOne('visitors', { vid }, { lastSeen: now, visits: (existing.visits || 1) + 1, ...(attr.isAd ? { lastAdClick: now } : {}) });
      }
    }
    res.json({ ok: true });
  } catch (e) { console.error('track', e); res.json({ ok: false }); }
});

// Saves checkout progress once a valid phone number is typed (used for abandoned-checkout follow-up)
app.post('/api/checkout/progress', rateLimit('progress', 40, 60_000), async (req, res) => {
  const b = req.body || {};
  const cid = clean(b.cid, 40); const phone = normPhone(b.phone);
  if (!cid || !isPhone(phone)) return res.json({ ok: false });
  const attr = attributionFrom(b.attribution);
  const existing = await db.findOne('checkouts', { _id: cid });
  if (existing?.status === 'converted') return res.json({ ok: true });
  const now = new Date();
  await db.updateOne('checkouts', { _id: cid }, {
    _id: cid, vid: clean(b.vid, 40), phone, name: clean(b.name, 80), pincode: clean(b.pincode, 6), city: clean(b.city, 60),
    bundleId: bundleById(b.bundleId) ? b.bundleId : 'single', payMethod: b.payMethod === 'cod' ? 'cod' : 'prepaid',
    src: attr.src, campaign: attr.campaign, status: existing?.status || 'open', updatedAt: now, createdAt: existing?.createdAt || now,
  }, { upsert: true });
  res.json({ ok: true });
});

// ---------- duplicate protection ----------
const DUP_WINDOW_MS = 30 * 60_000;
// A COD order from the same phone in the last 30 min that is still open → reuse it instead of creating another
async function recentOpenCodOrder(phone) {
  const since = new Date(Date.now() - DUP_WINDOW_MS);
  const list = await db.find('orders', { 'customer.phone': phone, payMethod: 'cod', createdAt: { $gte: since } }, { sort: { createdAt: -1 }, limit: 5 });
  return list.find((o) => o.paymentStatus === 'cod' && ['new', 'confirmed'].includes(o.status)) || null;
}
// Once a real order exists, older unfinished online attempts from the same phone are just noise → cancel them
async function supersedeUnpaid(phone, keepOrderNo) {
  const since = new Date(Date.now() - 7 * 864e5);
  const list = await db.find('orders', { 'customer.phone': phone, createdAt: { $gte: since } }, { limit: 50 });
  const now = new Date();
  for (const o of list) {
    if (o.orderNo === keepOrderNo || !['awaiting', 'failed'].includes(o.paymentStatus) || o.status !== 'pending_payment') continue;
    await db.updateOne('orders', { _id: o._id, paymentStatus: { $in: ['awaiting', 'failed'] } }, {
      status: 'cancelled', updatedAt: now,
      history: [...(o.history || []), { ts: now, msg: `Cancelled automatically – replaced by ${keepOrderNo}` }],
    });
  }
}

// ---------- phone OTP (Cash on Delivery only) ----------
app.post('/api/otp/send', rateLimit('otpsend', 10, 10 * 60_000), async (req, res) => {
  const phone = normPhone(req.body?.phone);
  if (!otpEnabled()) return res.json({ skip: true });
  if (!isPhone(phone)) return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
  const r = await sendOtp(phone);
  if (r.error) return res.status(429).json({ error: r.error });
  res.json(r);
});
app.post('/api/otp/verify', rateLimit('otpverify', 20, 10 * 60_000), async (req, res) => {
  const phone = normPhone(req.body?.phone);
  if (!isPhone(phone)) return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
  const r = await verifyOtp(phone, req.body?.code);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ ok: true, token: r.token });
});

app.post('/api/orders', rateLimit('orders', 8, 10 * 60_000), async (req, res) => {
  try {
    const b = req.body || {};
    const bundle = bundleById(b.bundleId);
    const payMethod = b.payMethod === 'cod' ? 'cod' : 'prepaid';
    if (!bundle) return res.status(400).json({ error: 'Please choose a pack.' });
    if (bundle.soon) return res.status(400).json({ error: 'This product is launching soon. Please check back later.' });
    if (payMethod === 'cod' && !config.codEnabled) return res.status(400).json({ error: 'Cash on Delivery is not available right now.' });
    const c = b.customer || {};
    const customer = {
      name: clean(c.name, 80), phone: normPhone(c.phone), email: clean(c.email, 120),
      address: clean(c.address, 300), area: clean(c.area, 160), landmark: clean(c.landmark, 120),
      city: clean(c.city, 60), state: clean(c.state, 60), pincode: clean(c.pincode, 6),
    };
    const errs = [];
    if (customer.name.length < 2) errs.push('name');
    if (!isPhone(customer.phone)) errs.push('phone');
    // house no. can be short ("12") now that road/area is its own field; old pages send everything in address
    if (!customer.address || `${customer.address} ${customer.area}`.trim().length < 6) errs.push('address');
    if (!customer.city) errs.push('city');
    if (!customer.state) errs.push('state');
    if (!isPin(customer.pincode)) errs.push('pincode');
    if (errs.length) return res.status(400).json({ error: 'Please check: ' + errs.join(', '), fields: errs });

    // COD needs a verified phone (OTP). If the SMS provider is down we let the order through, flagged "not verified".
    let phoneNote = '';
    if (payMethod === 'cod' && otpEnabled()) {
      if (tokenValid(customer.phone, b.otpToken)) phoneNote = ' · phone verified by OTP';
      else if (await skipAllowed(customer.phone)) phoneNote = ' · ⚠ phone NOT verified (SMS could not be sent)';
      else return res.status(400).json({ error: 'Please verify your mobile number with the code we send by SMS.', needOtp: true });
    }
    const attr = attributionFrom(b.attribution);
    const now = new Date();
    if (payMethod === 'cod') {
      const dup = await recentOpenCodOrder(customer.phone);
      if (dup) {
        const changed = dup.bundleId !== bundle.id || JSON.stringify(dup.customer) !== JSON.stringify(customer);
        await db.updateOne('orders', { _id: dup._id }, {
          bundleId: bundle.id, bundleTitle: bundle.title, qty: bundle.qty, amount: bundle.cod, customer, updatedAt: now,
          ...(clean(b.vid, 40) ? { vid: clean(b.vid, 40) } : {}),
          history: [...(dup.history || []), { ts: now, msg: changed ? 'Customer submitted again – details/pack updated (no duplicate order created)' : 'Customer submitted again – no duplicate order created' }],
        });
        const cidNow = clean(b.cid, 40);
        if (cidNow) await db.updateOne('checkouts', { _id: cidNow }, { status: 'converted', orderNo: dup.orderNo, updatedAt: now });
        await supersedeUnpaid(customer.phone, dup.orderNo);
        return res.json({ orderNo: dup.orderNo, amount: bundle.cod, payMethod: 'cod', reused: true });
      }
    }
    const orderNo = `MK${await db.nextSeq('order')}`;
    const amount = payMethod === 'cod' ? bundle.cod : bundle.prepaid;
    const order = {
      _id: orderNo, orderNo, createdAt: now, updatedAt: now,
      vid: clean(b.vid, 40), cid: clean(b.cid, 40),
      bundleId: bundle.id, bundleTitle: bundle.title, qty: bundle.qty, amount, payMethod,
      paymentStatus: payMethod === 'cod' ? 'cod' : 'awaiting',
      status: payMethod === 'cod' ? 'new' : 'pending_payment',
      customer, src: attr.src, isAd: attr.isAd, campaign: attr.campaign,
      history: [{ ts: now, msg: `Order placed – ${payMethod === 'cod' ? 'Cash on Delivery' : 'Online payment'} ₹${amount}${phoneNote}` }],
    };

    if (payMethod === 'prepaid') {
      if (razorpayEnabled()) {
        const rz = await createRazorpayOrder({ amountRupees: amount, receipt: orderNo, notes: { orderNo, phone: customer.phone } });
        order.razorpayOrderId = rz.id;
      } else if (!config.paymentMock) {
        return res.status(503).json({ error: 'Online payment is not set up yet. Please choose Cash on Delivery.' });
      } else {
        order.razorpayOrderId = `mock_${id(6)}`;
      }
    }
    await db.insertOne('orders', order);

    if (payMethod === 'cod') {
      if (order.cid) await db.updateOne('checkouts', { _id: order.cid }, { status: 'converted', orderNo, updatedAt: now });
      await db.insertOne('events', { _id: id(), vid: order.vid, type: 'purchase', ts: now, src: order.src, data: { orderNo, amount, payMethod } });
      await alertOwner(orderNo);
      await supersedeUnpaid(customer.phone, orderNo);
      return res.json({ orderNo, amount, payMethod });
    }
    res.json({
      orderNo, amount, payMethod,
      razorpay: { orderId: order.razorpayOrderId, keyId: config.razorpayKeyId || null, amountPaise: amount * 100, mock: !razorpayEnabled() },
    });
  } catch (e) {
    console.error('order', e);
    res.status(500).json({ error: 'Could not place the order. Please try again.' });
  }
});

// ---------- pay links: menkartt.in/pay/MK1004 lets a customer finish an unpaid online order ----------
// Never expires: each visit creates a fresh Razorpay order for the same amount, so paying marks THIS order paid.
const payable = (o) => o && o.payMethod === 'prepaid' && ['awaiting', 'failed'].includes(o.paymentStatus) && !['cancelled', 'rto'].includes(o.status);
app.get('/api/pay/:orderNo', rateLimit('payinfo', 60, 10 * 60_000), async (req, res) => {
  const order = await db.findOne('orders', { _id: clean(req.params.orderNo, 20).toUpperCase() });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.paymentStatus === 'paid') return res.json({ paid: true, orderNo: order.orderNo });
  if (!payable(order)) return res.status(400).json({ error: 'This order can’t be paid online. Please contact us.' });
  // only what the customer needs to recognise their order – no phone or full address
  res.json({ orderNo: order.orderNo, amount: order.amount, bundleTitle: order.bundleTitle, qty: order.qty, firstName: (order.customer?.name || '').split(' ')[0], city: order.customer?.city || '' });
});
app.post('/api/pay/:orderNo/start', rateLimit('paystart', 20, 10 * 60_000), async (req, res) => {
  const order = await db.findOne('orders', { _id: clean(req.params.orderNo, 20).toUpperCase() });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.paymentStatus === 'paid') return res.json({ paid: true, orderNo: order.orderNo });
  if (!payable(order)) return res.status(400).json({ error: 'This order can’t be paid online.' });
  let rzId;
  if (razorpayEnabled()) {
    const rz = await createRazorpayOrder({ amountRupees: order.amount, receipt: order.orderNo, notes: { orderNo: order.orderNo, via: 'pay-link' } });
    rzId = rz.id;
  } else if (config.paymentMock) {
    rzId = `mock_${id(6)}`;
  } else {
    return res.status(503).json({ error: 'Online payment is not available right now.' });
  }
  const now = new Date();
  await db.updateOne('orders', { _id: order._id }, {
    razorpayOrderId: rzId, updatedAt: now,
    history: [...(order.history || []), { ts: now, msg: 'Customer opened the pay link' }],
  });
  res.json({ orderNo: order.orderNo, amount: order.amount, razorpay: { orderId: rzId, keyId: config.razorpayKeyId || null, amountPaise: order.amount * 100, mock: !razorpayEnabled() } });
});

app.post('/api/payments/verify', rateLimit('verify', 20, 10 * 60_000), async (req, res) => {
  const b = req.body || {};
  const order = await db.findOne('orders', { _id: clean(b.orderNo, 20) });
  if (!order || order.razorpayOrderId !== b.razorpay_order_id) return res.status(400).json({ error: 'Order not found' });
  if (order.paymentStatus === 'paid') return res.json({ ok: true, orderNo: order.orderNo });
  if (!verifyPaymentSignature(b)) return res.status(400).json({ error: 'Payment could not be verified' });
  await markPaid(order, clean(b.razorpay_payment_id, 60), 'checkout');
  res.json({ ok: true, orderNo: order.orderNo });
});

// Local testing only (no Razorpay keys): simulate a successful online payment
app.post('/api/payments/mock-success', async (req, res) => {
  if (!config.paymentMock || razorpayEnabled()) return res.status(404).end();
  const order = await db.findOne('orders', { _id: clean(req.body?.orderNo, 20) });
  if (!order || order.paymentStatus === 'paid') return res.status(400).json({ error: 'bad order' });
  await markPaid(order, `mockpay_${id(5)}`, 'test mode');
  res.json({ ok: true, orderNo: order.orderNo });
});

app.post('/api/payments/failed', rateLimit('failed', 20, 10 * 60_000), async (req, res) => {
  const order = await db.findOne('orders', { _id: clean(req.body?.orderNo, 20) });
  if (!order || order.paymentStatus === 'paid') return res.json({ ok: true });
  const reason = clean(req.body?.reason, 200) || 'Payment not completed';
  await db.updateOne('orders', { _id: order._id }, {
    paymentStatus: 'failed', lastPaymentError: reason, updatedAt: new Date(),
    history: [...(order.history || []), { ts: new Date(), msg: `Payment not completed: ${reason}` }],
  });
  res.json({ ok: true });
});

// After a COD order is placed the customer may choose to pay online now (online price). If they close the
// payment window nothing changes – it stays a COD order.
app.post('/api/orders/:orderNo/prepay', rateLimit('prepay', 10, 10 * 60_000), async (req, res) => {
  const order = await db.findOne('orders', { _id: clean(req.params.orderNo, 20) });
  if (!order || order.vid !== clean(req.body?.vid, 40) || order.payMethod !== 'cod' || order.paymentStatus !== 'cod' || !['new', 'confirmed'].includes(order.status)) {
    return res.status(400).json({ error: 'This order can’t be switched to online payment.' });
  }
  const bundle = bundleById(order.bundleId);
  const prepayAmount = bundle.prepaid;
  let rzId;
  if (razorpayEnabled()) {
    const rz = await createRazorpayOrder({ amountRupees: prepayAmount, receipt: order.orderNo, notes: { orderNo: order.orderNo, via: 'cod-upgrade' } });
    rzId = rz.id;
  } else if (config.paymentMock) {
    rzId = `mock_${id(6)}`;
  } else {
    return res.status(503).json({ error: 'Online payment is not available right now.' });
  }
  const now = new Date();
  await db.updateOne('orders', { _id: order._id }, {
    razorpayOrderId: rzId, prepayAmount, updatedAt: now,
    history: [...(order.history || []), { ts: now, msg: `Customer opened “pay ₹${prepayAmount} now” after the COD order` }],
  });
  res.json({ orderNo: order.orderNo, amount: prepayAmount, razorpay: { orderId: rzId, keyId: config.razorpayKeyId || null, amountPaise: prepayAmount * 100, mock: !razorpayEnabled() } });
});

// Customer closed/failed online payment → switch the same order to Cash on Delivery (saves the sale)
app.post('/api/orders/:orderNo/switch-cod', rateLimit('switch', 10, 10 * 60_000), async (req, res) => {
  if (!config.codEnabled) return res.status(400).json({ error: 'COD not available' });
  const order = await db.findOne('orders', { _id: clean(req.params.orderNo, 20) });
  if (!order || order.vid !== clean(req.body?.vid, 40) || order.paymentStatus === 'paid' || order.payMethod === 'cod') {
    return res.status(400).json({ error: 'Cannot switch this order' });
  }
  const bundle = bundleById(order.bundleId);
  let phoneNote = '';
  if (otpEnabled()) {
    if (tokenValid(order.customer?.phone, req.body?.otpToken)) phoneNote = ' · phone verified by OTP';
    else if (await skipAllowed(order.customer?.phone)) phoneNote = ' · ⚠ phone NOT verified (SMS could not be sent)';
    else return res.status(400).json({ error: 'Please verify your mobile number with the code we send by SMS.', needOtp: true });
  }
  const now = new Date();
  await db.updateOne('orders', { _id: order._id }, {
    payMethod: 'cod', amount: bundle.cod, paymentStatus: 'cod', status: 'new', updatedAt: now,
    history: [...(order.history || []), { ts: now, msg: `Switched to Cash on Delivery ₹${bundle.cod}${phoneNote}` }],
  });
  if (order.cid) await db.updateOne('checkouts', { _id: order.cid }, { status: 'converted', orderNo: order.orderNo, updatedAt: now });
  await db.insertOne('events', { _id: id(), vid: order.vid, type: 'purchase', ts: now, src: order.src, data: { orderNo: order.orderNo, amount: bundle.cod, payMethod: 'cod' } });
  await alertOwner(order.orderNo);
  if (order.customer?.phone) await supersedeUnpaid(order.customer.phone, order.orderNo);
  res.json({ ok: true, orderNo: order.orderNo, amount: bundle.cod, payMethod: 'cod' });
});

// Reviews: only real customers (order number + phone) can post; you approve them in the dashboard
app.get('/api/reviews', async (_req, res) => {
  const r = await db.find('reviews', { approved: true }, { sort: { createdAt: -1 }, limit: 50 });
  res.json(r.map(({ name, city, rating, text, createdAt }) => ({ name, city, rating, text, createdAt })));
});

app.post('/api/reviews', rateLimit('reviews', 5, 60 * 60_000), async (req, res) => {
  const b = req.body || {};
  const order = await db.findOne('orders', { _id: clean(b.orderNo, 20).toUpperCase() });
  if (!order || order.customer.phone !== normPhone(b.phone)) return res.status(400).json({ error: 'Order number and phone do not match.' });
  const rating = Math.min(5, Math.max(1, Number(b.rating) || 0));
  const text = clean(b.text, 600);
  if (!rating || text.length < 5) return res.status(400).json({ error: 'Please add a rating and a few words.' });
  await db.insertOne('reviews', { _id: id(), orderNo: order.orderNo, name: clean(b.name, 40) || order.customer.name.split(' ')[0], city: order.customer.city, rating, text, approved: false, createdAt: new Date() });
  res.json({ ok: true });
});

// ---------- admin ----------
app.post('/api/admin/login', rateLimit('login', 20, 15 * 60_000), login);
app.post('/api/admin/logout', logout);
const AP = config.adminPath;
app.get(`${AP}/login`, (req, res) => (isAdmin(req) ? res.redirect(AP) : res.type('html').set('Cache-Control', 'no-store').send(PAGES.adminLogin)));
app.get([AP, `${AP}/`], requireAdmin, (_req, res) => res.type('html').set('Cache-Control', 'no-store').send(PAGES.adminIndex));
app.use('/api/admin', requireAdmin);

const IST = 330 * 60_000;
const dayKey = (d) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 10);
const VALID_ORDER = (o) => o.status !== 'pending_payment' && !['cancelled'].includes(o.status);
// Real money: paid online, or a COD order the owner has actually placed on Meesho (or later). Never cancelled/RTO.
const REAL_MONEY = (o) => !['cancelled', 'rto', 'pending_payment'].includes(o.status)
  && (o.paymentStatus === 'paid' || o.paymentStatus === 'cod_collected' || ['meesho_ordered', 'shipped', 'delivered'].includes(o.status));
const realAmount = (o) => (REAL_MONEY(o) ? o.amount : 0);

function range(q) {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 7 * 864e5);
  return { from, to };
}

// Send a clearly-marked TEST alert to the owner's inbox (no order is created)
app.post('/api/admin/test-alert', async (_req, res) => {
  if (!alertsEnabled()) return res.status(400).json({ error: 'Email alerts are not set up yet: add ALERT_WEBHOOK_URL (or ORDER_ALERT_TO, SMTP_USER and SMTP_PASS) in Vercel, then redeploy.' });
  const sample = {
    orderNo: 'TEST', payMethod: 'cod', amount: 449, bundleTitle: '1 Belt', qty: 1, createdAt: new Date(), src: 'test',
    customer: { name: 'Test Customer', phone: '9999999999', address: 'Test address', city: 'Thrissur', state: 'Kerala', pincode: '680001' },
  };
  const counts = await orderCounts().catch(() => ({ todayCount: 1, totalCount: 1 }));
  const r = await sendOrderAlert(sample, counts, { test: true });
  if (!r.sent) return res.status(502).json({ error: `Email not sent: ${r.reason}` });
  res.json({ ok: true });
});

app.get('/api/admin/stats', async (req, res) => {
  const { from, to } = range(req.query);
  const tf = { $gte: from, $lte: to };
  const [events, orders, checkouts] = await Promise.all([
    db.find('events', { ts: tf }),
    db.find('orders', { createdAt: tf }),
    db.find('checkouts', { updatedAt: tf }),
  ]);
  const uniq = (type, pred = () => true) => new Set(events.filter((e) => e.type === type && pred(e)).map((e) => e.vid)).size;
  const valid = orders.filter(VALID_ORDER);
  const delivered = valid.filter((o) => o.status === 'delivered');
  const rto = orders.filter((o) => o.status === 'rto');
  const real = valid.filter(REAL_MONEY);
  const revenue = real.reduce((s, o) => s + o.amount, 0);
  const revenuePrepaid = real.filter((o) => o.paymentStatus === 'paid').reduce((s, o) => s + o.amount, 0);
  const revenueCod = revenue - revenuePrepaid;
  const pendingCod = valid.filter((o) => o.payMethod === 'cod' && ['new', 'confirmed'].includes(o.status));
  const prepaid = valid.filter((o) => o.payMethod === 'prepaid');
  const abandonedCut = Date.now() - 20 * 60_000;
  const abandoned = checkouts.filter((c) => c.status !== 'converted' && new Date(c.updatedAt).getTime() < abandonedCut);

  const funnel = {
    adClicks: uniq('page_view', (e) => e.isAd),
    visitors: uniq('page_view'),
    viewedOffer: uniq('view_content'),
    addToCart: uniq('add_to_cart'),
    checkoutStarted: uniq('checkout_start'),
    paymentInitiated: uniq('payment_initiated'),
    orders: valid.length,
  };

  // per-day series
  const days = {};
  for (let t = new Date(dayKey(from)).getTime(); t <= new Date(dayKey(to)).getTime(); t += 864e5) {
    days[new Date(t).toISOString().slice(0, 10)] = { visitors: new Set(), orders: 0, revenue: 0 };
  }
  events.filter((e) => e.type === 'page_view').forEach((e) => days[dayKey(e.ts)]?.visitors.add(e.vid));
  valid.forEach((o) => { const d = days[dayKey(o.createdAt)]; if (d) { d.orders += 1; d.revenue += realAmount(o); } });
  const daily = Object.entries(days).map(([date, d]) => ({ date, visitors: d.visitors.size, orders: d.orders, revenue: d.revenue }));

  // per-source table
  const sources = {};
  const S = (k) => (sources[k] ??= { source: k, visitors: new Set(), addToCart: new Set(), orders: 0, revenue: 0 });
  events.forEach((e) => {
    if (e.type === 'page_view') S(e.src || 'direct').visitors.add(e.vid);
    if (e.type === 'add_to_cart') S(e.src || 'direct').addToCart.add(e.vid);
  });
  valid.forEach((o) => { const s = S(o.src || 'direct'); s.orders += 1; s.revenue += realAmount(o); });
  const campaigns = {};
  valid.forEach((o) => { if (o.campaign) { const c = (campaigns[o.campaign] ??= { campaign: o.campaign, orders: 0, revenue: 0 }); c.orders += 1; c.revenue += realAmount(o); } });

  res.json({
    from, to, funnel, revenue, revenuePrepaid, revenueCod, realOrders: real.length,
    pendingCodCount: pendingCod.length, pendingCodAmount: pendingCod.reduce((s, o) => s + o.amount, 0),
    ordersCount: valid.length, prepaidCount: prepaid.length, codCount: valid.length - prepaid.length,
    aov: real.length ? Math.round(revenue / real.length) : 0,
    deliveredCount: delivered.length, rtoCount: rto.length,
    awaitingPayment: orders.filter((o) => o.status === 'pending_payment').length,
    failedPayments: orders.filter((o) => o.paymentStatus === 'failed').length,
    abandonedCount: abandoned.length,
    conversionRate: funnel.visitors ? +(100 * valid.length / funnel.visitors).toFixed(2) : 0,
    daily,
    sources: Object.values(sources).map((s) => ({ source: s.source, visitors: s.visitors.size, addToCart: s.addToCart.size, orders: s.orders, revenue: s.revenue }))
      .sort((a, b) => b.visitors - a.visitors),
    campaigns: Object.values(campaigns).sort((a, b) => b.revenue - a.revenue),
  });
});

// Where an order is in the owner's workflow
function sectionOf(o) {
  if (['cancelled', 'rto'].includes(o.status)) return 'closed';
  if (['awaiting', 'failed'].includes(o.paymentStatus) || o.status === 'pending_payment') return 'unpaid';
  if (o.status === 'delivered') return 'delivered';
  if (o.status === 'shipped') return 'shipped';
  if (o.status === 'meesho_ordered' || o.status === 'confirmed' || (o.status === 'new' && o.paymentStatus === 'paid')) return 'meesho';
  return 'to_confirm';
}
app.get('/api/admin/order-counts', async (_req, res) => {
  const list = await db.find('orders', {}, { sort: { createdAt: -1 }, limit: 2000 });
  const counts = {};
  for (const o of list) { const k = sectionOf(o); counts[k] = (counts[k] || 0) + 1; if (k === 'meesho' && o.status !== 'meesho_ordered') counts.meesho_todo = (counts.meesho_todo || 0) + 1; }
  counts.all = list.length;
  res.json(counts);
});
app.get('/api/admin/orders', async (req, res) => {
  const sec = clean(req.query.section || req.query.status || 'to_confirm', 30);
  let list = await db.find('orders', {}, { sort: { createdAt: -1 }, limit: 2000 });
  if (sec === 'real') list = list.filter((o) => ['cod', 'paid', 'cod_collected'].includes(o.paymentStatus));
  else if (sec !== 'all') list = list.filter((o) => sectionOf(o) === sec);
  // Meesho section: the ones still to place first
  if (sec === 'meesho') list.sort((a, b) => (a.status === 'meesho_ordered') - (b.status === 'meesho_ordered'));
  const q = clean(req.query.q, 60).toLowerCase();
  if (q) list = list.filter((o) => [o.orderNo, o.customer.name, o.customer.phone, o.customer.city, o.customer.pincode].join(' ').toLowerCase().includes(q));
  res.json(list);
});

const ORDER_STATUSES = ['pending_payment', 'new', 'confirmed', 'meesho_ordered', 'shipped', 'delivered', 'cancelled', 'rto'];
const STATUS_LABEL = { pending_payment: 'Payment not completed', new: 'New', confirmed: 'Confirmed by customer', meesho_ordered: 'Ordered on Meesho', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled', rto: 'Returned (RTO)' };
app.patch('/api/admin/orders/:orderNo', async (req, res) => {
  const order = await db.findOne('orders', { _id: clean(req.params.orderNo, 20) });
  if (!order) return res.status(404).json({ error: 'not found' });
  const b = req.body || {}; const set = { updatedAt: new Date() }; const notes = [];
  if (b.status && ORDER_STATUSES.includes(b.status) && b.status !== order.status) { set.status = b.status; notes.push(`Status → ${STATUS_LABEL[b.status]}`); }
  if (b.meeshoOrderId !== undefined && clean(b.meeshoOrderId, 60) !== (order.meeshoOrderId || '')) { set.meeshoOrderId = clean(b.meeshoOrderId, 60); notes.push(`Meesho order ID: ${set.meeshoOrderId}`); }
  if (b.customer && typeof b.customer === 'object') {
    const cu = { ...order.customer };
    for (const [k, n] of [['name', 80], ['address', 300], ['area', 160], ['landmark', 120], ['city', 60], ['state', 60], ['pincode', 6]]) if (b.customer[k] !== undefined) cu[k] = clean(b.customer[k], n);
    if (b.customer.phone !== undefined && isPhone(normPhone(b.customer.phone))) cu.phone = normPhone(b.customer.phone);
    if (JSON.stringify(cu) !== JSON.stringify(order.customer)) { set.customer = cu; notes.push('Customer details edited'); }
  }
  if (b.trackingId !== undefined && clean(b.trackingId, 80) !== (order.trackingId || '')) { set.trackingId = clean(b.trackingId, 80); notes.push(`Tracking: ${set.trackingId}`); }
  if (b.courier !== undefined) set.courier = clean(b.courier, 60);
  if (b.note) notes.push(`Note: ${clean(b.note, 300)}`);
  if (b.codCollected === true && order.payMethod === 'cod') { set.paymentStatus = 'cod_collected'; notes.push('COD cash collected'); }
  if (set.status === 'delivered' && order.payMethod === 'cod') set.paymentStatus = 'cod_collected';
  set.history = [...(order.history || []), ...notes.map((msg) => ({ ts: new Date(), msg }))];
  res.json(await db.updateOne('orders', { _id: order._id }, set));
});

app.get('/api/admin/abandoned', async (_req, res) => {
  const cut = new Date(Date.now() - 20 * 60_000);
  const list = await db.find('checkouts', { status: { $ne: 'converted' }, updatedAt: { $lte: cut } }, { sort: { updatedAt: -1 }, limit: 200 });
  res.json(list);
});
app.patch('/api/admin/checkouts/:cid', async (req, res) => {
  res.json(await db.updateOne('checkouts', { _id: clean(req.params.cid, 40) }, { status: req.body?.status === 'contacted' ? 'contacted' : 'open', contactedAt: new Date() }));
});

app.get('/api/admin/reviews', async (_req, res) => res.json(await db.find('reviews', {}, { sort: { createdAt: -1 }, limit: 200 })));
app.patch('/api/admin/reviews/:rid', async (req, res) => {
  res.json(await db.updateOne('reviews', { _id: clean(req.params.rid, 40) }, { approved: Boolean(req.body?.approved) }));
});

app.get('/api/admin/orders.csv', async (_req, res) => {
  const list = await db.find('orders', {}, { sort: { createdAt: -1 } });
  const cols = ['orderNo', 'createdAt', 'status', 'payMethod', 'paymentStatus', 'amount', 'bundleTitle', 'qty', 'name', 'phone', 'address', 'area', 'landmark', 'city', 'state', 'pincode', 'src', 'campaign', 'meeshoOrderId', 'courier', 'trackingId'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = list.map((o) => cols.map((c) => esc(c === 'createdAt' ? new Date(o.createdAt).toISOString() : (o[c] ?? o.customer?.[c]))).join(','));
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="orders-${dayKey(new Date())}.csv"`);
  res.send([cols.join(','), ...rows].join('\n'));
});

// ---------- storefront ----------
app.use(express.static(path.join(ROOT, 'public'), { maxAge: config.isProd ? '7d' : 0, setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); } }));
// Local server: page routes (on Vercel these are served directly from public/ – see vercel.json)
const STORE_FILE = path.join(ROOT, 'public/store.html');
const HOME_FILE = path.join(ROOT, 'public/home.html');
// "/" is the home page, but ad traffic (fbclid / utm_*) still lands on the belt page so running ads keep converting
const isAdVisit = (q) => 'fbclid' in q || Object.keys(q).some((k) => k.startsWith('utm_'));
function servePage(file, fallback) {
  return (req, res) => {
    try { return res.type('html').set('Cache-Control', 'public, max-age=0, s-maxage=300').send(fs.readFileSync(file, 'utf8')); } catch { /* not bundled with the function: redirect to the CDN copy */ }
    const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(302, fallback + q);
  };
}
const sendStore = servePage(STORE_FILE, '/store'); const sendHome = servePage(HOME_FILE, '/home');
app.get('/store', sendStore);
app.get('/', (req, res, next) => (isAdVisit(req.query) ? sendStore(req, res, next) : sendHome(req, res, next)));
app.get('/home', sendHome);
app.get(['/policies', '/review', '/product'], (req, res) => res.sendFile(path.join(ROOT, `public${req.path}.html`)));
// extra product pages: /p/<slug> → the shared product template (on Vercel public/*.html is served by the CDN)
const PRODUCT_SLUGS = new Set(['jewellery-cleaner', 'bike-phone-holder']);
app.get('/p/:slug', (req, res) => (PRODUCT_SLUGS.has(req.params.slug) ? res.redirect(302, `/product?p=${req.params.slug}`) : res.redirect(302, '/store')));
app.get('/p', (_req, res) => res.redirect(302, '/'));
// pretty link /pay/MK1004 → the static pay page (on Vercel, public/*.html is served by the CDN, not this function)
app.get('/pay/:orderNo', (req, res) => res.redirect(302, `/pay?o=${encodeURIComponent(clean(req.params.orderNo, 20).toUpperCase())}`));
app.use((req, res) => (req.path.startsWith('/api/') ? res.status(404).json({ error: 'Not found' }) : res.redirect(302, '/')));

if (config.isProd && (!config.adminPassword || !config.sessionSecret)) {
  console.error('⚠ ADMIN_PASSWORD and SESSION_SECRET are not set – the dashboard stays locked until you add them.');
}

// On Vercel the platform runs the exported app; locally we start a normal server.
export default app;
if (!process.env.VERCEL) {
  app.listen(config.port, () => {
    console.log(`Store running → http://localhost:${config.port}`);
    console.log(`Dashboard     → http://localhost:${config.port}/admin`);
    if (!razorpayEnabled()) console.log(config.paymentMock ? '⚠ Razorpay keys not set – online payments run in TEST MODE (simulated).' : '⚠ Razorpay keys not set – online payment disabled.');
  });
}
