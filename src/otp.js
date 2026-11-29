// SMS OTP for Cash on Delivery orders (stops fake / prank orders).
// Provider: Fast2SMS "Quick SMS" route (route=q): works WITHOUT DLT registration, costs about ₹7 per SMS,
// and needs ₹100 of total recharges on the account before the API answers.
// The API key comes from the FAST2SMS_API_KEY environment variable (never commit it).
import crypto from 'node:crypto';
import { config } from './config.js';
import { db } from './db.js';
import { istDayStart } from './notify.js';

const TTL_MS = 5 * 60_000;       // code is valid for 5 minutes
const MAX_TRIES = 5;             // wrong guesses allowed per code
const TOKEN_TTL_MS = 30 * 60_000; // a verified phone can place orders for 30 minutes
const COOLDOWN_MS = 30_000;      // minimum gap between two SMS to the same phone
const PER_HOUR = 3;              // max SMS per phone per hour

const secret = () => config.sessionSecret || 'dev-only-secret-change-me';
const hmac = (s) => crypto.createHmac('sha256', secret()).update(s).digest('hex');
const codeHash = (phone, code) => hmac(`otp:${phone}:${code}`);

export const otpEnabled = () => config.otpCod;

async function sendSms(phone, code) {
  const message = `Menkartt: your order verification code is ${code}. Valid for 5 minutes. Do not share it with anyone.`;
  const url = `https://www.fast2sms.com/dev/bulkV2?route=q&numbers=${phone}&message=${encodeURIComponent(message)}`;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { headers: { authorization: config.fast2smsKey }, signal: ctl.signal });
    const j = await r.json().catch(() => ({}));
    if (j.return === true) return { ok: true };
    return { ok: false, reason: String(j.message?.[0] || j.message || `HTTP ${r.status}`).slice(0, 120) };
  } catch (e) {
    return { ok: false, reason: e.name === 'AbortError' ? 'timeout' : 'network error' };
  } finally { clearTimeout(t); }
}

// Returns { ok:true, mockCode? } | { skip:true } (SMS provider failed, order may go ahead unverified) | { error }
export async function sendOtp(phone) {
  const now = Date.now();
  const recent = await db.find('otps', { phone, createdAt: { $gte: new Date(now - 60 * 60_000) } }, { sort: { createdAt: -1 }, limit: 10 });
  if (recent[0] && now - new Date(recent[0].createdAt).getTime() < COOLDOWN_MS) return { error: 'Please wait 30 seconds before asking for a new code.' };
  if (recent.length >= PER_HOUR) return { error: 'Too many codes requested for this number. Please try again in an hour.' };
  // global daily cap keeps the SMS bill bounded; past the cap we let orders through unverified (flagged)
  const today = await db.countDocuments('otps', { createdAt: { $gte: istDayStart() } });
  const doc = { _id: crypto.randomUUID(), phone, createdAt: new Date(now), expiresAt: new Date(now + TTL_MS), tries: 0, status: 'sent' };
  if (today >= config.otpDailyCap) {
    await db.insertOne('otps', { ...doc, status: 'send_failed', reason: 'daily cap reached' });
    return config.otpFailOpen ? { skip: true } : { error: 'We could not send the code right now. Please try again later.' };
  }
  const code = String(crypto.randomInt(1000, 10000));
  doc.hash = codeHash(phone, code);
  if (config.fast2smsKey) {
    const r = await sendSms(phone, code);
    if (!r.ok) {
      console.warn('OTP SMS failed:', r.reason);
      await db.insertOne('otps', { ...doc, status: 'send_failed', reason: r.reason });
      return config.otpFailOpen ? { skip: true } : { error: 'We could not send the code right now. Please try again later.' };
    }
    await db.insertOne('otps', doc);
    return { ok: true };
  }
  // local testing without a key: print the code, never send anything
  await db.insertOne('otps', doc);
  console.log(`[OTP test mode] code for ${phone}: ${code}`);
  return { ok: true, mockCode: config.isProd ? undefined : code };
}

export async function verifyOtp(phone, code) {
  const doc = (await db.find('otps', { phone, status: 'sent' }, { sort: { createdAt: -1 }, limit: 1 }))[0];
  if (!doc || new Date(doc.expiresAt).getTime() < Date.now()) return { error: 'That code has expired. Please ask for a new one.' };
  if (doc.tries >= MAX_TRIES) return { error: 'Too many wrong attempts. Please ask for a new code.' };
  const given = Buffer.from(codeHash(phone, String(code || '').replace(/\D/g, '')));
  const real = Buffer.from(doc.hash);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    await db.updateOne('otps', { _id: doc._id }, { tries: doc.tries + 1 });
    return { error: 'That code is not right. Please check and try again.' };
  }
  await db.updateOne('otps', { _id: doc._id }, { status: 'used', usedAt: new Date() });
  const exp = Date.now() + TOKEN_TTL_MS;
  return { ok: true, token: `${exp}.${hmac(`tok:${phone}:${exp}`)}` };
}

export function tokenValid(phone, token) {
  const [exp, sig] = String(token || '').split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = Buffer.from(hmac(`tok:${phone}:${exp}`)); const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

// SMS provider failed for this phone in the last 15 minutes → we let the order through, flagged "not verified"
export async function skipAllowed(phone) {
  if (!config.otpFailOpen) return false;
  const d = await db.findOne('otps', { phone, status: 'send_failed', createdAt: { $gte: new Date(Date.now() - 15 * 60_000) } });
  return !!d;
}
