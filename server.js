const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[FATAL] unhandledRejection:', err);
});

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

const PORT = Number(process.env.PORT || 8080);
const ADMIN_CHAT_ID = Number(process.env.ADMIN_CHAT_ID || 8053042225);
const MERCHANT_NAME = String(process.env.MERCHANT_NAME || 'Merchant').trim();
const MINI_WEB_URL = String(process.env.MINI_WEB_URL || '').trim();
const BOT_TOKEN = String(process.env.BOT_TOKEN || '').trim();
const MIN_WALLET_TOPUP = 15.0;

// ─── SAFE FIREBASE INIT (NEVER CRASHES FRONTEND) ───
let admin = null;
let db = null;
try {
  const fbPath = fs.existsSync(path.join(__dirname, 'firebase_init.js')) ? './firebase_init' : './firebase-init';
  const fb = require(fbPath);
  admin = fb.admin || null;
  db = fb.db || null;
  console.log('[Firebase] Loaded successfully.');
} catch (err) {
  console.error('[Firebase] Failed to load (frontend will still run):', err && err.message ? err.message : err);
}

function getDb() {
  if (!db) throw new Error('Firebase Firestore is not initialized. Check firebase_init.js and deploy logs.');
  return db;
}

// ─── STATIC / MINI WEB SERVING (ALWAYS FIRST — LOADS EVEN IF FIREBASE FAILS) ───
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.get('/', (req, res) => {
  const idx = path.join(__dirname, 'index.html');
  if (fs.existsSync(idx)) return res.sendFile(idx);
  res.type('html').send('<!doctype html><html><body><h3>GBX Swiggy Pro Mini Web</h3><p>index.html missing.</p></body></html>');
});
app.get('/index.html', (req, res) => {
  const idx = path.join(__dirname, 'index.html');
  if (fs.existsSync(idx)) return res.sendFile(idx);
  res.status(404).send('index.html not found');
});
app.get('/manifest.json', (req, res) => {
  const m = path.join(__dirname, 'manifest.json');
  if (fs.existsSync(m)) return res.sendFile(m);
  res.status(404).end();
});
app.get('/sw.js', (req, res) => {
  const s = path.join(__dirname, 'sw.js');
  if (fs.existsSync(s)) return res.sendFile(s);
  res.status(404).end();
});
app.get('/health', async (req, res) => {
  const pool = await getProxyPool().catch(() => []);
  res.json({
    ok: true,
    service: 'gbx-swiggy-pro-web',
    firebaseReady: Boolean(db),
    proxies: pool.length,
    ts: Date.now()
  });
});

// ─── CONSTANTS ───
const SWIGGY_BASES = {
  profile: 'https://profile.swiggy.com',
  disc: 'https://disc.swiggy.com',
  chkout: 'https://chkout.swiggy.com',
  payments: 'https://payments.swiggy.com',
  maps: 'https://maps.swiggy.com',
  dash: 'https://dash.swiggy.com',
  pos: 'https://pos.swiggy.com'
};

const LATE_NIGHT_OFFER_PAGE = 'https://events.swiggy.com/pick-your-late-night-offer?utm_source=app&utm_medium=share';
const LATE_NIGHT_NOTIFY_URL = 'https://events.swiggy.com/api/notify';
const EVENT_UA =
  'Mozilla/5.0 (Linux; Android 16; CPH2585 Build/TP1A.220905.001; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 ' +
  'Chrome/153.0.8010.36 Mobile Safari/537.36';

let QRCodeLib = null;
try { QRCodeLib = require('qrcode'); } catch {}

// ─── DEVICE SPOOFER ───
const ANDROID_PROFILES = [
  {
    device_model: 'Pixel 8 Pro',
    os_version: '14',
    build_id: 'AP2A.240905.003',
    app_version: '4.68.0',
    user_agent: 'Swiggy-Android/4.68.0 (Android 14; Pixel 8 Pro; build AP2A.240905.003)'
  },
  {
    device_model: 'OnePlus 12R',
    os_version: '14',
    build_id: 'CPH2585_14.0.0.830',
    app_version: '4.68.0',
    user_agent: 'Swiggy-Android/4.68.0 (Android 14; OnePlus 12R; build CPH2585_14.0.0.830)'
  },
  {
    device_model: 'Galaxy S24 Ultra',
    os_version: '14',
    build_id: 'UP1A.231005.007',
    app_version: '4.67.2',
    user_agent: 'Swiggy-Android/4.67.2 (Android 14; SM-S928B; build UP1A.231005.007)'
  }
];

function buildDeviceProfile(seed) {
  const digest = crypto.createHash('sha256').update(String(seed || 'default')).digest('hex');
  const profileIdx = parseInt(digest.slice(16, 20), 16) % ANDROID_PROFILES.length;
  const base = ANDROID_PROFILES[profileIdx];
  const jitterSeed = parseInt(digest.slice(0, 8), 16) / 0xffffffff;
  return {
    device_id: digest.slice(0, 16),
    tid: `tid_${digest.slice(16, 40)}`,
    sid: `sid_${digest.slice(40, 64)}`,
    device_model: base.device_model,
    os_version: base.os_version,
    build_id: base.build_id,
    app_version: base.app_version,
    user_agent: base.user_agent,
    lat_jitter: Number(((jitterSeed - 0.5) * 0.0004).toFixed(6))
  };
}

function buildSwiggyHeaders(mobile, sessionOrToken = null, extra = null) {
  const profile = buildDeviceProfile(mobile || 'guest');
  const session = typeof sessionOrToken === 'object' && sessionOrToken !== null ? sessionOrToken : null;
  const sessionToken = session ? (session.token || session.tid || '') : sessionOrToken;
  const deviceId = String(session?.deviceId || session?.device_id || profile.device_id);
  const tid = String(session?.tid || profile.tid);
  const sid = String(session?.sid || profile.sid);

  const headers = {
    'User-Agent': profile.user_agent,
    'X-Device-Id': deviceId,
    deviceid: deviceId,
    swuid: deviceId,
    'X-Tid': tid,
    'X-Sid': sid,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
  if (sessionToken) {
    headers.Authorization = `Bearer ${sessionToken}`;
    headers.token = String(sessionToken);
    headers['x-swiggy-auth'] = String(sessionToken);
  }
  if (session?.tid) headers.tid = String(session.tid);
  if (session?.sid) headers.sid = String(session.sid);
  if (session?.customerId) {
    headers.customerId = String(session.customerId);
    headers.userId = String(session.customerId);
  }
  if (extra && typeof extra === 'object') Object.assign(headers, extra);
  return headers;
}

const GBX_KEY_RE = /^GBX-SWG-[A-Z0-9]{4}-[A-Z0-9]{3}$/;
const LEGACY_KEY_RE = /^(SWG|TNG)-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateDeterministicGbxKey(seed) {
  const digest = crypto.createHash('sha256').update(String(seed || '')).digest();
  let p1 = '';
  let p2 = '';
  for (let i = 0; i < 4; i++) p1 += ALPHABET[digest[i] % ALPHABET.length];
  for (let i = 4; i < 7; i++) p2 += ALPHABET[digest[i] % ALPHABET.length];
  return `GBX-SWG-${p1}-${p2}`;
}

function extractTelegramUserIdFromInitData(initData) {
  const raw = String(initData || '').trim();
  if (!raw) return '';
  try {
    const params = new URLSearchParams(raw);
    const userJson = params.get('user');
    if (userJson) {
      const parsed = JSON.parse(userJson);
      if (parsed && parsed.id != null) return String(parsed.id);
    }
  } catch {}
  const m = raw.match(/"id"\s*:\s*(\d+)/);
  return m ? m[1] : '';
}

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return { valid: false, userId: '' };
  try {
    const params = new URLSearchParams(initData);
    const hash = String(params.get('hash') || '').toLowerCase();
    if (!hash) return { valid: false, userId: '' };
    const pairs = [];
    for (const [k, v] of params.entries()) {
      if (k === 'hash') continue;
      pairs.push(`${k}=${v}`);
    }
    pairs.sort();
    const checkString = pairs.join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const computed = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');
    const ok = computed.length === hash.length &&
      crypto.timingSafeEqual(Buffer.from(computed, 'utf8'), Buffer.from(hash, 'utf8'));
    return { valid: ok, userId: extractTelegramUserIdFromInitData(initData) };
  } catch {
    return { valid: false, userId: '' };
  }
}

async function getOrCreateTelegramAccessKey(telegramUserId, username = '') {
  const uid = String(telegramUserId || '').trim();
  if (!uid) return '';
  if (!db) return generateDeterministicGbxKey(`tg_user:${uid}`);
  const botRef = db.collection('bot_users').doc(uid);
  const walletRef = db.collection('wallets').doc(uid);
  const [snap, wSnap] = await Promise.all([
    botRef.get().catch(() => null),
    walletRef.get().catch(() => null)
  ]);

  let existing = snap && snap.exists ? String(snap.data().access_key || '').trim().toUpperCase() : '';
  if (!GBX_KEY_RE.test(existing) && !LEGACY_KEY_RE.test(existing)) {
    const keyQuery = await db.collection('access_keys').where('telegramUserId', '==', uid).limit(1).get().catch(() => ({ empty: true, docs: [] }));
    if (!keyQuery.empty) {
      const kDoc = String(keyQuery.docs[0].id || '').trim().toUpperCase();
      if (GBX_KEY_RE.test(kDoc) || LEGACY_KEY_RE.test(kDoc)) existing = kDoc;
    }
  }
  const key = (GBX_KEY_RE.test(existing) || LEGACY_KEY_RE.test(existing))
    ? existing
    : generateDeterministicGbxKey(`tg_user:${uid}`);
  const prevBalance = Number(
    (wSnap && wSnap.exists ? wSnap.data().balance : undefined) ??
    (snap && snap.exists ? snap.data().balance : undefined) ??
    0
  );

  await Promise.all([
    botRef.set({
      user_id: Number(uid) || uid,
      telegramUserId: uid,
      username: username || (snap && snap.exists ? snap.data().username || '' : ''),
      access_key: key,
      balance: prevBalance,
      verified: true,
      admin_chat_id: ADMIN_CHAT_ID,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch((e) => console.error('[DB] bot_users set:', e.message)),
    walletRef.set({
      balance: prevBalance,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch((e) => console.error('[DB] wallets set:', e.message)),
    db.collection('access_keys').doc(key).set({
      key,
      telegramUserId: uid,
      ownerKey: `tg_${uid}`,
      active: true,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch((e) => console.error('[DB] access_keys set:', e.message)),
    db.collection('users').doc(key).set({
      accessKey: key,
      telegramUserId: uid,
      ownerKey: `tg_${uid}`,
      adminChatId: ADMIN_CHAT_ID,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch((e) => console.error('[DB] users set:', e.message))
  ]);
  return key;
}

async function resolveOwnerKey(req) {
  const rawKey = String(req.headers['x-user-key'] || '').trim().toUpperCase();
  if (!rawKey) return 'default_guest';
  if (!db) return rawKey;
  if (GBX_KEY_RE.test(rawKey) || LEGACY_KEY_RE.test(rawKey)) {
    const keySnap = await db.collection('access_keys').doc(rawKey).get().catch(() => null);
    if (keySnap && keySnap.exists && keySnap.data().telegramUserId) {
      return `tg_${String(keySnap.data().telegramUserId)}`;
    }
    const userSnap = await db.collection('users').doc(rawKey).get().catch(() => null);
    if (userSnap && userSnap.exists && userSnap.data().telegramUserId) {
      return `tg_${String(userSnap.data().telegramUserId)}`;
    }
  }
  return rawKey;
}

// ─── PROXY POOL ───
function normalizeProxyLine(line) {
  const raw = String(line || '').trim().replace(/^[`"'"]|[`"'"]$/g, '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (low.startsWith('http://') || low.startsWith('socks5://') || low.startsWith('socks4://')) return raw;
  if (low.startsWith('https://')) return 'http://' + raw.slice(8);
  const parts = raw.split(':');
  if (parts.length === 4 && /^\d+$/.test(parts[1])) {
    const [h, p, u, pw] = parts;
    return `http://${u}:${pw}@${h}:${p}`;
  }
  if (raw.includes('@')) return `http://${raw}`;
  if (parts.length === 2 && /^\d+$/.test(parts[1])) return `http://${raw}`;
  return '';
}

async function getProxyPool() {
  if (!db) return [];
  const snap = await db.collection('config').doc('proxies').get().catch(() => null);
  const list = snap && snap.exists && Array.isArray(snap.data().list) ? snap.data().list : [];
  return list.map(normalizeProxyLine).filter(Boolean);
}

function pickProxyForSeed(pool, seed) {
  if (!Array.isArray(pool) || !pool.length) return '';
  const digest = crypto.createHash('sha256').update(String(seed || 'default')).digest();
  return pool[digest[0] % pool.length];
}

async function swiggyForward(url, { method = 'GET', headers = {}, body = null, seed = 'guest', timeoutMs = 20000 } = {}) {
  const pool = await getProxyPool();
  const pinnedProxy = pickProxyForSeed(pool, seed);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { _raw: text.slice(0, 400) }; }
    return { ok: resp.ok, status: resp.status, data, proxy: pinnedProxy };
  } catch (err) {
    return { ok: false, status: 0, data: { error: String(err?.message || err) }, proxy: pinnedProxy };
  } finally {
    clearTimeout(timer);
  }
}

async function getSessionDoc(ownerKey, mobile) {
  if (!db) return null;
  const clean = String(mobile || '').replace(/\D/g, '').slice(-10);
  if (!clean) return null;
  const snap = await db.collection('sessions').doc(`${ownerKey}_${clean}`).get().catch(() => null);
  return snap?.exists ? snap.data() : null;
}

function canonicalSessionRecord(ownerKey, telegramUserId, accessKey, mobile, raw = {}) {
  const cleanMobile = String(mobile || raw.mobile || raw.phone || '').replace(/\D/g, '').slice(-10);
  const dev = buildDeviceProfile(cleanMobile || ownerKey);
  const tid = String(raw.tid || raw.token || '').trim();
  const token = String(raw.token || raw.tid || '').trim();
  return {
    mobile: cleanMobile,
    name: String(raw.name || raw.customerName || 'GBX').trim(),
    customerId: String(raw.customerId || raw.userid || raw.user_id || '').trim(),
    deviceId: String(raw.deviceId || raw.device_id || dev.device_id).trim(),
    device_model: String(raw.device_model || dev.device_model).trim(),
    sid: String(raw.sid || '').trim(),
    tid,
    token,
    login_mode: String(raw.login_mode || 'otp'),
    ownerKey,
    telegramUserId,
    accessKey,
    updatedAt: new Date().toISOString()
  };
}

// ─── CONFIG HELPERS ───
async function getConfigDoc(id, fallback = {}) {
  if (!db) return fallback;
  const snap = await db.collection('config').doc(id).get().catch(() => null);
  return snap && snap.exists ? snap.data() : fallback;
}

async function getActiveUpiId() {
  const cfg = await getConfigDoc('upi', {});
  const val = String(cfg.upi_id || process.env.UPI_ID || 'merchant@upi').trim();
  return val || 'merchant@upi';
}

async function getOrderFee() {
  const cfg = await getConfigDoc('order_fee', {});
  const n = Number(cfg.fee ?? 0);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function buildUpiUrl(amount, txid, upiId) {
  const params = new URLSearchParams({
    pa: upiId,
    pn: MERCHANT_NAME,
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tn: txid
  });
  return `upi://pay?${params.toString()}`;
}

async function getWalletBalance(uid) {
  if (!db) return 0;
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return 0;
  const [wSnap, uSnap] = await Promise.all([
    db.collection('wallets').doc(cleanUid).get().catch(() => null),
    db.collection('bot_users').doc(cleanUid).get().catch(() => null)
  ]);
  const wBal = wSnap && wSnap.exists ? Number(wSnap.data().balance) : NaN;
  if (Number.isFinite(wBal)) return Number(wBal.toFixed(2));
  const uBal = uSnap && uSnap.exists ? Number(uSnap.data().balance) : NaN;
  return Number.isFinite(uBal) ? Number(uBal.toFixed(2)) : 0;
}

// ─── LATE-NIGHT OFFER CAMPAIGN & CLAIM ENGINE ───
let _nightCampaignCache = { campaign: '', expiresAt: 0 };

async function resolveLateNightCampaign() {
  if (_nightCampaignCache.campaign && Date.now() < _nightCampaignCache.expiresAt) {
    return _nightCampaignCache.campaign;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const resp = await fetch(LATE_NIGHT_OFFER_PAGE, {
      headers: { 'User-Agent': EVENT_UA, Accept: 'text/html' },
      signal: ctrl.signal
    });
    if (!resp.ok) throw new Error(`page HTTP ${resp.status}`);
    const htmlText = await resp.text();
    const match = htmlText.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (!match) throw new Error('__NEXT_DATA__ missing');
    const nd = JSON.parse(match[1]);

    let prefix = '';
    let boundaries = [];
    const walk = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) {
        obj.forEach(walk);
        return;
      }
      if (obj.notifyCampaignIdPrefix && !prefix) {
        prefix = String(obj.notifyCampaignIdPrefix);
        boundaries = Array.isArray(obj.dayBoundaries) ? obj.dayBoundaries : [];
      }
      Object.values(obj).forEach(walk);
    };
    walk(nd);

    const serverTime = nd?.props?.pageProps?.serverCurrentTime;
    if (!prefix || !serverTime) throw new Error('campaign metadata missing');

    const nowMs = Date.parse(String(serverTime));
    let day = 0;
    for (const b of boundaries) {
      const sMs = Date.parse(String(b?.startTime || ''));
      const eMs = Date.parse(String(b?.endTime || ''));
      if (Number.isFinite(sMs) && Number.isFinite(eMs) && nowMs >= sMs && nowMs < eMs) {
        day = Number(b?.day || 0);
        break;
      }
    }
    if (!day) throw new Error('outside day boundaries');

    const campaign = `${prefix}${day}`;
    _nightCampaignCache = { campaign, expiresAt: Date.now() + 5 * 60 * 1000 };
    return campaign;
  } finally {
    clearTimeout(timer);
  }
}

async function claimLateNightForSession(ownerKey, mobile, slot = 1) {
  const cleanMobile = String(mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, cleanMobile);
  if (!doc || !doc.tid) {
    return { mobile: cleanMobile, success: false, error: 'Session missing or tid not found' };
  }

  let campaign = '';
  try {
    campaign = await resolveLateNightCampaign();
  } catch (err) {
    return { mobile: cleanMobile, success: false, error: `Campaign error: ${err?.message || err}` };
  }

  const devFallback = buildDeviceProfile(cleanMobile);
  const deviceId = String(doc.deviceId || doc.device_id || devFallback.device_id);
  const headers = {
    Host: 'events.swiggy.com',
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    Origin: 'https://events.swiggy.com',
    Referer: LATE_NIGHT_OFFER_PAGE,
    token: String(doc.token || doc.tid || ''),
    tid: String(doc.tid || ''),
    'User-Agent': EVENT_UA,
    'x-requested-with': 'in.swiggy.android'
  };
  if (doc.sid) headers.sid = String(doc.sid);
  if (deviceId) {
    headers.deviceid = deviceId;
    headers.swuid = deviceId;
  }

  const checkCtrl = new AbortController();
  const checkTimer = setTimeout(() => checkCtrl.abort(), 12000);
  const checkResp = await fetch(`${LATE_NIGHT_NOTIFY_URL}?campaign=${encodeURIComponent(campaign)}`, {
    headers,
    signal: checkCtrl.signal
  }).catch(() => null).finally(() => clearTimeout(checkTimer));
  if (checkResp && checkResp.ok) {
    const checkJson = await checkResp.json().catch(() => ({}));
    if (checkJson?.shouldNotify === true && checkJson?.value) {
      if (db) {
        await db.collection('offer_claims').add({
          ownerKey, mobile: cleanMobile, offer: 'night', status: 'already', campaign, createdAt: new Date().toISOString()
        }).catch((e) => console.error('[DB] offer_claims add:', e.message));
      }
      return { mobile: cleanMobile, success: true, status: 'already', message: 'Already voted' };
    }
  }

  const voteCtrl = new AbortController();
  const voteTimer = setTimeout(() => voteCtrl.abort(), 15000);
  let voteResp;
  try {
    voteResp = await fetch(LATE_NIGHT_NOTIFY_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ campaign, value: Number(slot) || 1, note: '' }),
      signal: voteCtrl.signal
    });
  } catch (err) {
    return { mobile: cleanMobile, success: false, error: `network: ${err?.message || err}` };
  } finally {
    clearTimeout(voteTimer);
  }
  const voteJson = await voteResp.json().catch(() => ({}));
  const msg = String(voteJson?.status_message || voteJson?.message || `HTTP ${voteResp.status}`);
  const ok =
    voteResp.ok &&
    (voteJson?.success === true ||
      voteJson?.status_code === 0 ||
      voteJson?.status_code === 1 ||
      /success|subscribed|notify/i.test(msg));

  if (!ok) {
    return { mobile: cleanMobile, success: false, error: `rejected: ${msg}` };
  }

  if (db) {
    await db.collection('offer_claims').add({
      ownerKey, mobile: cleanMobile, offer: 'night', status: 'claimed', campaign, createdAt: new Date().toISOString()
    }).catch((e) => console.error('[DB] offer_claims add:', e.message));
  }
  return { mobile: cleanMobile, success: true, status: 'claimed', message: 'Claimed for tonight' };
}

// ─── QR & UPI REDIRECT HELPERS ───
app.get('/api/pay/qr', async (req, res) => {
  const u = String(req.query.u || 'upi://pay').trim();
  if (QRCodeLib) {
    try {
      const buf = await QRCodeLib.toBuffer(u, { width: 300, margin: 2 });
      res.type('image/png').send(buf);
      return;
    } catch {}
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240"><rect width="240" height="240" fill="#fff"/><rect x="20" y="20" width="200" height="200" fill="none" stroke="#0f172a" stroke-width="8"/><text x="120" y="115" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#0f172a">UPI QR</text><text x="120" y="140" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#64748b">${u.slice(0, 32).replace(/[<>&"]/g, '')}</text></svg>`;
  res.type('image/svg+xml').send(svg);
});

app.get('/api/pay/upi', (req, res) => {
  const u = String(req.query.u || '').trim();
  const pkg = String(req.query.pkg || '').trim();
  if (!u.startsWith('upi://')) return res.status(400).send('Invalid UPI URL');
  const intent = `intent://${u.slice('upi://'.length)}#Intent;scheme=upi;${pkg ? `package=${pkg};` : ''}end`;
  res.type('html').send(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pay via UPI</title></head><body style="font-family:sans-serif;text-align:center;padding:32px"><h3>Opening UPI App...</h3><p><a id="go" href="${u.replace(/"/g, '&quot;')}">Tap here if not opened</a></p><script>location.href=${JSON.stringify(/Android/i.test(navigator.userAgent) ? intent : u)};</script></body></html>`);
});

// ─── MAINTENANCE & AUTH ───
app.get('/api/maintenance', async (req, res) => {
  try {
    const snap = await getDb().collection('config').doc('maintenance').get();
    res.json({ success: true, maintenance: snap.exists ? Boolean(snap.data().maintenance) : false });
  } catch {
    res.json({ success: true, maintenance: false });
  }
});

app.get('/api/me', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : ownerKey;
  const [balance, fee, uSnap] = await Promise.all([
    getWalletBalance(uid),
    getOrderFee(),
    db ? db.collection('bot_users').doc(uid).get().catch(() => null) : Promise.resolve(null)
  ]);
  const u = uSnap && uSnap.exists ? uSnap.data() : {};
  res.json({
    success: true,
    balance,
    fee,
    min_deposit: MIN_WALLET_TOPUP,
    is_owner: Number(uid) === ADMIN_CHAT_ID || Boolean(u.is_owner)
  });
});

app.get('/api/auth/validate_key/:key', async (req, res) => {
  const key = String(req.params.key || '').trim().toUpperCase();
  if (!GBX_KEY_RE.test(key) && !LEGACY_KEY_RE.test(key)) return res.json({ valid: false });
  if (!db) return res.json({ valid: false, error: 'Firebase unavailable' });
  const snap = await db.collection('access_keys').doc(key).get().catch(() => null);
  if (!snap || !snap.exists || snap.data().active === false) return res.json({ valid: false });
  res.json({ valid: true, access_key: key, telegramUserId: snap.data().telegramUserId || '' });
});

app.post('/api/auth/validate_webapp', async (req, res) => {
  const initData = String(req.body?.init_data || '');
  const verified = BOT_TOKEN
    ? verifyTelegramInitData(initData, BOT_TOKEN)
    : { valid: true, userId: extractTelegramUserIdFromInitData(initData) };
  const uid = verified.userId || extractTelegramUserIdFromInitData(initData);
  if (uid) {
    const accessKey = await getOrCreateTelegramAccessKey(uid);
    return res.json({ valid: true, access_key: accessKey, telegramUserId: uid, verified: verified.valid });
  }
  const hash = crypto.createHash('sha256').update(initData || 'tg').digest('hex').toUpperCase();
  const accessKey = `GBX-SWG-${hash.slice(0, 4)}-${hash.slice(4, 7)}`;
  if (db) {
    await db.collection('access_keys').doc(accessKey).set({
      key: accessKey,
      active: true,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch((e) => console.error('[DB] access_keys set:', e.message));
  }
  return res.json({ valid: true, access_key: accessKey });
});

app.post('/api/auth/check_mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  if (!mobile || !db) return res.json({ success: false, registered: false });
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).where('mobile', '==', mobile).limit(1).get().catch(() => ({ empty: true }));
  res.json({ success: true, registered: !snap.empty });
});

app.post('/api/auth/send_otp', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  if (mobile.length !== 10) return res.status(400).json({ success: false, error: 'Valid 10-digit mobile number required.' });
  const dev = buildDeviceProfile(mobile);
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v3/app/sms_otp?mobile=${mobile}`, {
    headers: buildSwiggyHeaders(mobile, { deviceId: dev.device_id }),
    seed: mobile
  });
  const tid = r.data?.tid || '';
  const sid = r.data?.sid || '';
  if (db) {
    await db.collection('otp_pending').doc(`${ownerKey}_${mobile}`).set({
      ownerKey, mobile, tid, sid, device_id: dev.device_id, updatedAt: new Date().toISOString()
    }, { merge: true }).catch((e) => console.error('[DB] otp_pending set:', e.message));
  }
  res.json({
    success: r.ok && Number(r.data?.statusCode ?? 0) === 0,
    sid,
    tid,
    device_id: dev.device_id,
    error: r.data?.statusMessage || r.data?.error || ''
  });
});

app.post('/api/auth/verify_otp', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : '';
  const rawKey = String(req.headers['x-user-key'] || '').trim().toUpperCase();
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  const otp = String(req.body?.otp || '').trim();
  if (mobile.length !== 10 || !otp) return res.status(400).json({ success: false, error: 'Mobile and OTP are required.' });

  const pendSnap = db ? await db.collection('otp_pending').doc(`${ownerKey}_${mobile}`).get().catch(() => null) : null;
  const pend = pendSnap?.exists ? pendSnap.data() : {};
  const headers = buildSwiggyHeaders(mobile, {
    deviceId: req.body?.device_id || pend.device_id,
    tid: req.body?.tid || pend.tid,
    sid: req.body?.sid || pend.sid
  });
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v3/app/login/verify?otp_source=Sms-manual`, {
    method: 'POST',
    headers,
    body: { otp, cloningSignalsData: { packageName: 'in.swiggy.android' } },
    seed: mobile
  });
  const inner = r.data?.data && typeof r.data.data === 'object' ? r.data.data : {};
  if (!r.ok || Number(r.data?.statusCode ?? 0) !== 0) {
    return res.json({ success: false, error: r.data?.statusMessage || r.data?.error || 'Invalid OTP.' });
  }
  const record = canonicalSessionRecord(ownerKey, uid, rawKey, mobile, {
    ...r.data,
    ...inner,
    tid: r.data?.tid || req.body?.tid || pend.tid || '',
    sid: r.data?.sid || req.body?.sid || pend.sid || '',
    deviceId: r.data?.deviceId || req.body?.device_id || pend.device_id || '',
    name: inner.name || inner.customerName || 'GBX',
    login_mode: 'otp'
  });
  if (db) {
    await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set(record, { merge: true }).catch((e) => console.error('[DB] sessions set:', e.message));
  }
  res.json({ success: true, mobile, session: record });
});

app.get('/api/profile/:mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.json({ success: false, expired: true });
  res.json({ success: true, expired: false, profile: doc, device: buildDeviceProfile(mobile) });
});

app.get('/api/sessions', async (req, res) => {
  if (!db) return res.json({ success: true, sessions: [] });
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] }));
  res.json({ success: true, sessions: snap.docs.map(d => d.data()) });
});

app.post('/api/auth/import_json', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : '';
  const rawKey = String(req.headers['x-user-key'] || '').trim().toUpperCase();
  const mobile = String(req.body?.mobile || req.body?.phone || '').replace(/\D/g, '').slice(-10);
  if (!mobile) return res.json({ success: false, error: 'Mobile number is required.' });
  const record = canonicalSessionRecord(ownerKey, uid, rawKey, mobile, { ...req.body, login_mode: 'json' });
  if (db) {
    await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set(record, { merge: true }).catch((e) => console.error('[DB] import_json:', e.message));
  }
  res.json({ success: true, mobile, device: buildDeviceProfile(mobile) });
});

app.post('/api/login/json', async (req, res) => {
  if (!db) return res.json({ success: false, error: 'Firebase unavailable.' });
  const raw = String(req.body?.json_data || '').trim().toUpperCase();
  const snap = await db.collection('access_keys').doc(raw).get().catch(() => null);
  if (!snap || !snap.exists || snap.data().active === false) {
    return res.json({ success: false, error: 'Invalid access key.' });
  }
  const uid = String(snap.data().telegramUserId || '');
  const sSnap = await db.collection('sessions').where('ownerKey', '==', `tg_${uid}`).limit(1).get().catch(() => ({ empty: true, docs: [] }));
  const mobile = !sSnap.empty ? String(sSnap.docs[0].data().mobile || '') : '';
  res.json({ success: true, mobile, access_key: raw });
});

app.post('/api/accounts/:mobile/login_key', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc || !doc.accessKey) return res.status(404).json({ success: false, detail: 'Login key not found.' });
  res.json({ success: true, login_key: doc.accessKey });
});

app.post('/api/accounts/:mobile/export', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.status(404).json({ success: false, error: 'Session not found.' });
  res.json({
    success: true,
    export: {
      customerId: doc.customerId || '',
      deviceId: doc.deviceId || '',
      mobile: doc.mobile || mobile,
      sid: doc.sid || '',
      tid: doc.tid || '',
      token: doc.token || doc.tid || ''
    }
  });
});

app.post('/api/accounts/:mobile/mark_used', async (req, res) => {
  if (db) {
    const ownerKey = await resolveOwnerKey(req);
    const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
    await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set({ is_done: true, order_count: 1 }, { merge: true }).catch(() => {});
  }
  res.json({ success: true });
});

app.post('/api/accounts/:mobile/mark_fresh', async (req, res) => {
  if (db) {
    const ownerKey = await resolveOwnerKey(req);
    const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
    await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set({ is_done: false, is_ordered: false, order_count: 0 }, { merge: true }).catch(() => {});
  }
  res.json({ success: true });
});

app.post('/api/accounts/:mobile/check_fc', async (req, res) => {
  res.json({ success: true, fc: null });
});

app.post('/api/accounts/:mobile/delete/start', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.json({ success: false, is_expired: true, error: 'Session not found.' });
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v1/delete/user_check`, {
    headers: buildSwiggyHeaders(mobile, doc),
    seed: mobile
  });
  if (db) {
    await db.collection('delete_jobs').doc(`${ownerKey}_${mobile}`).set({ ownerKey, mobile, state: 'ready', updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
  }
  res.json({ success: r.ok && Number(r.data?.statusCode ?? -1) === 28, data: r.data, error: r.data?.statusMessage || r.data?.error || '' });
});

app.post('/api/accounts/:mobile/delete/confirm', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const otp = String(req.body?.otp || '').trim();
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.json({ success: false, is_expired: true, error: 'Session not found.' });
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v1/delete/user`, {
    method: 'POST',
    headers: buildSwiggyHeaders(mobile, doc),
    body: { otp },
    seed: mobile
  });
  const ok = r.ok && Number(r.data?.statusCode ?? -1) === 33;
  if (ok && db) {
    await db.collection('sessions').doc(`${ownerKey}_${mobile}`).delete().catch(() => {});
    await db.collection('delete_jobs').doc(`${ownerKey}_${mobile}`).set({ state: 'archived' }, { merge: true }).catch(() => {});
  }
  res.json({ success: ok, data: r.data, error: r.data?.statusMessage || r.data?.error || '' });
});

app.get('/api/accounts/:mobile/delete/status', async (req, res) => {
  if (!db) return res.json({ state: 'idle' });
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const snap = await db.collection('delete_jobs').doc(`${ownerKey}_${mobile}`).get().catch(() => null);
  res.json({ state: snap?.exists ? snap.data().state || 'idle' : 'idle' });
});

app.post('/api/accounts/remove_all', async (req, res) => {
  if (db) {
    const ownerKey = await resolveOwnerKey(req);
    const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] }));
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit().catch(() => {});
  }
  res.json({ success: true });
});

app.delete('/api/accounts/:mobile', async (req, res) => {
  if (db) {
    const ownerKey = await resolveOwnerKey(req);
    const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
    await db.collection('sessions').doc(`${ownerKey}_${mobile}`).delete().catch(() => {});
  }
  res.json({ success: true });
});

// ─── ADDRESSES ───
app.get('/api/addresses/:mobile', async (req, res) => {
  if (!db) return res.json({ success: true, global_addresses: [], account_addresses: [], addresses: [] });
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || 'global');
  const snap = await db.collection('addresses').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] }));
  const all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const global_addresses = all.filter(a => a.is_global);
  const account_addresses = all.filter(a => !a.is_global && String(a.mobile || '') === mobile);
  res.json({ success: true, global_addresses, account_addresses, addresses: [...global_addresses, ...account_addresses] });
});

app.post('/api/addresses/add', async (req, res) => {
  if (!db) return res.json({ success: false, error: 'Firebase unavailable.' });
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : '';
  const docRef = await db.collection('addresses').add({
    ...req.body,
    ownerKey,
    telegramUserId: uid,
    is_global: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  res.json({ success: true, id: docRef.id });
});

app.put('/api/addresses/edit', async (req, res) => {
  if (!db) return res.json({ success: false, error: 'Firebase unavailable.' });
  const ownerKey = await resolveOwnerKey(req);
  const addressId = String(req.body?.address_id || '').trim();
  if (!addressId) return res.json({ success: false, error: 'address_id is required.' });
  const ref = db.collection('addresses').doc(addressId);
  const snap = await ref.get().catch(() => null);
  if (!snap || !snap.exists) return res.json({ success: false, error: 'Address not found.' });
  if (snap.data().ownerKey && snap.data().ownerKey !== ownerKey) return res.status(403).json({ success: false, error: 'Forbidden.' });
  const updates = {};
  for (const k of ['name', 'receiver_mobile', 'house', 'area', 'annotation', 'landmark', 'instructions']) {
    if (req.body[k] !== undefined) updates[k] = req.body[k];
  }
  await ref.set(updates, { merge: true });
  res.json({ success: true });
});

app.post('/api/addresses/add_link', async (req, res) => {
  if (!db) return res.json({ success: false, error: 'Firebase unavailable.' });
  const ownerKey = await resolveOwnerKey(req);
  const link = String(req.body?.link || req.body?.url || '').trim();
  const m = link.match(/[-+]?\d+\.\d+[,/]\s*[-+]?\d+\.\d+/);
  const lat = req.body?.lat ?? (m ? Number(m[0].split(/[,/]/)[0]) : null);
  const lng = req.body?.lng ?? (m ? Number(m[0].split(/[,/]/)[1]) : null);
  if (lat == null || lng == null || Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) {
    return res.json({ success: false, error: 'Could not extract lat/lng from link.' });
  }
  const addr = {
    ownerKey, source: 'link', link, lat: Number(lat), lng: Number(lng), annotation: 'Home', is_global: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  };
  const docRef = await db.collection('addresses').add(addr);
  res.json({ success: true, id: docRef.id, address: { id: docRef.id, ...addr } });
});

app.delete('/api/addresses/delete', async (req, res) => {
  if (!db) return res.json({ success: false, error: 'Firebase unavailable.' });
  const ownerKey = await resolveOwnerKey(req);
  const addressId = String(req.body?.address_id || '').trim();
  if (!addressId) return res.json({ success: false, error: 'address_id is required.' });
  const ref = db.collection('addresses').doc(addressId);
  const snap = await ref.get().catch(() => null);
  if (snap && snap.exists && snap.data().ownerKey && snap.data().ownerKey !== ownerKey) {
    return res.status(403).json({ success: false, error: 'Forbidden.' });
  }
  await ref.delete().catch(() => {});
  res.json({ success: true, statusCode: 0 });
});

// ─── LOCATION & SEARCH ───
app.get('/api/location/reverse', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const { lat, lng, mobile } = req.query;
  const doc = await getSessionDoc(ownerKey, mobile);
  const r = await swiggyForward(`${SWIGGY_BASES.maps}/addresses/nearby?lat_long=${lat},${lng}&radius_mtr=50000`, {
    headers: buildSwiggyHeaders(mobile, doc),
    seed: mobile || ownerKey
  });
  const first = Array.isArray(r.data?.data) ? r.data.data[0] : null;
  res.json({
    success: true,
    location: {
      area: first?.area || first?.locality || 'Pinned Location',
      address: first?.formatted_address || first?.address || `${lat}, ${lng}`
    }
  });
});

app.get('/api/location/search', async (req, res) => {
  const q = String(req.query.query || '').trim();
  if (!q) return res.json({ success: true, results: [] });
  try {
    const resp = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6&q=${encodeURIComponent(q)}`, {
      headers: { 'User-Agent': 'GBX-Swiggy-Pro/1.0' }
    });
    const arr = await resp.json();
    const results = (Array.isArray(arr) ? arr : []).map(x => ({
      main_text: x.display_name?.split(',')[0] || q,
      secondary_text: x.display_name || '',
      description: x.display_name || q,
      lat: Number(x.lat),
      lng: Number(x.lon)
    }));
    res.json({ success: true, results });
  } catch {
    res.json({ success: true, results: [] });
  }
});

app.get('/api/location/autocomplete', async (req, res) => {
  const q = String(req.query.query || '').trim();
  if (!q) return res.json({ success: true, results: [] });
  try {
    const resp = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6&q=${encodeURIComponent(q)}`, {
      headers: { 'User-Agent': 'GBX-Swiggy-Pro/1.0' }
    });
    const arr = await resp.json();
    const results = (Array.isArray(arr) ? arr : []).map(x => ({
      main_text: x.display_name?.split(',')[0] || q,
      secondary_text: x.display_name || '',
      description: x.display_name || q,
      place_id: String(x.place_id || ''),
      lat: Number(x.lat),
      lng: Number(x.lon)
    }));
    res.json({ success: true, results });
  } catch {
    res.json({ success: true, results: [] });
  }
});

app.get('/api/location/place', (req, res) => res.json({ success: false, error: 'Use autocomplete coordinates.' }));
app.get('/api/location/details', (req, res) => res.json({ success: false, error: 'Use autocomplete coordinates.' }));

app.post('/api/search/restaurants', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.query.mobile || req.body?.mobile || '');
  const q = String(req.query.q || req.body?.q || req.body?.query || '');
  const lat = req.query.lat ?? req.body?.lat;
  const lng = req.query.lng ?? req.body?.lng;
  const doc = await getSessionDoc(ownerKey, mobile);
  const r = await swiggyForward(`${SWIGGY_BASES.disc}/api/v3/search/?lat=${lat}&lng=${lng}`, {
    method: 'POST',
    headers: buildSwiggyHeaders(mobile, doc),
    body: { query: q.trim(), categoryPage: 'FOOD' },
    seed: mobile || ownerKey
  });
  res.json({ success: r.ok, restaurants: r.data?.restaurants || [], error: r.data?.error || '' });
});

app.post('/api/search/menu', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const { mobile, restaurant_id, query = '', lat, lng } = req.body || {};
  const doc = await getSessionDoc(ownerKey, mobile);
  const r = await swiggyForward(`${SWIGGY_BASES.disc}/api/v2/menu/${restaurant_id}?complete-menu=true&lat=${lat}&lng=${lng}`, {
    method: 'POST',
    headers: buildSwiggyHeaders(mobile, doc),
    body: { query, source: 'SEARCH', takeaway: 0 },
    seed: mobile || ownerKey
  });
  res.json({ success: r.ok, restaurant: r.data?.restaurant || {}, categories: r.data?.categories || [], error: r.data?.error || '' });
});

app.post('/api/search/menu_search', (req, res) => res.json({ success: true, items: [] }));
app.post('/api/search/outlets', (req, res) => res.json({ success: true, outlets: [] }));

app.post('/api/search/cart', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const { mobile, restaurant = {}, items = [], address_id = '', lat, lng, cooking = '' } = req.body || {};
  const doc = await getSessionDoc(ownerKey, mobile);
  const r = await swiggyForward(`${SWIGGY_BASES.payments}/api/v3/update-cart`, {
    method: 'POST',
    headers: buildSwiggyHeaders(mobile, doc),
    body: {
      restaurantId: String(restaurant.id || ''),
      restaurantName: String(restaurant.name || ''),
      cartItems: items,
      address_id: String(address_id || ''),
      cartLatLong: { lat: Number(lat), lng: Number(lng) },
      orderComment: String(cooking || '')
    },
    seed: mobile || ownerKey
  });
  res.json({ success: r.ok, cart_id: r.data?.data?.cartId || '', bill: r.data?.data || null, error: r.data?.error || '' });
});

// ─── CART STATE, CHECKOUT & BULK ───
app.get('/api/cart/state', async (req, res) => {
  if (!db) return res.json({ success: true, cart: null, loc: null });
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('carts').doc(ownerKey).get().catch(() => null);
  const data = snap && snap.exists ? snap.data() : {};
  res.json({ success: true, cart: data.cart || null, loc: data.loc || null });
});

app.put('/api/cart/state', async (req, res) => {
  if (db) {
    const ownerKey = await resolveOwnerKey(req);
    await db.collection('carts').doc(ownerKey).set({
      cart: req.body?.cart || null,
      loc: req.body?.loc || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {});
  }
  res.json({ success: true });
});

app.post('/api/cart/add_address_to_account', (req, res) => {
  const addr = req.body?.address || {};
  const id = String(addr.id || addr.address_id || `acc_${Date.now()}`);
  res.json({ success: true, existing: true, address: { id, lat: addr.lat, lng: addr.lng } });
});

app.post('/api/cart/address_by_link', async (req, res) => {
  if (!db) return res.json({ success: false, error: 'Firebase unavailable.' });
  const ownerKey = await resolveOwnerKey(req);
  const link = String(req.body?.link || '').trim();
  const m = link.match(/[-+]?\d+\.\d+[,/]\s*[-+]?\d+\.\d+/);
  if (!m) return res.json({ success: false, error: 'Invalid address link.' });
  const [lat, lng] = m[0].split(/[,/]/).map(Number);
  const docRef = await db.collection('addresses').add({
    ownerKey, link, lat, lng, annotation: 'Home', is_global: true, createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  res.json({ success: true, address: { id: docRef.id, lat, lng } });
});

app.post('/api/cart/import_group', (req, res) => res.json({ success: false, error: 'Group cart import requires a live Swiggy group session.' }));
app.post('/api/checkout/one/status', (req, res) => res.json({ success: true, active: false }));
app.post('/api/checkout/coupons', (req, res) => res.json({ success: true, coupons: [] }));
app.post('/api/checkout/payment_options', (req, res) => res.json({
  success: true,
  upi: { enabled: true, apps: ['GPay', 'PhonePe', 'Paytm'] },
  card: { enabled: true },
  cod: { enabled: true }
}));
app.post('/api/checkout/price', (req, res) => res.json({ success: false, action_failed: true, error: 'Coupon pricing unavailable on this endpoint.' }));

app.post('/api/checkout/place', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : ownerKey;
  const fee = await getOrderFee();
  const bal = await getWalletBalance(uid);
  if (fee > 0 && bal < fee) {
    return res.json({ success: false, low_balance: true, fee, balance: bal, error: `Please add ₹${fee} order fee from the bot.` });
  }
  const amount = Number(req.body?.amount || 0);
  const method = String(req.body?.method || 'upi');
  const orderId = `SWG${Date.now()}`;
  const txnId = `TXN${Date.now()}`;
  const upiId = await getActiveUpiId();
  const upiUrl = buildUpiUrl(amount, txnId, upiId);
  if (db) {
    await db.collection('orders').add({
      ownerKey,
      mobile: String(req.body?.mobile || ''),
      order_id: orderId,
      txn_id: txnId,
      amount,
      payment_method: method,
      status_label: method === 'cod' ? 'Placed' : 'Payment Pending',
      restaurant: req.body?.snap?.restaurant || 'Swiggy Order',
      items: req.body?.snap?.items || [],
      bill_lines: req.body?.snap?.bill_lines || [],
      address: req.body?.snap?.address || {},
      created_at: new Date().toISOString()
    }).catch((e) => console.error('[DB] orders add:', e.message));
  }
  res.json({ success: true, order_id: orderId, txn_id: txnId, method, upi_url: upiUrl });
});

app.post('/api/checkout/payment_status', (req, res) => res.json({ success: true, paid: false, confirmed: false, state: 'pending' }));
app.post('/api/checkout/confirm', (req, res) => res.json({ success: true, confirmed: true, how: 'manual' }));
app.post('/api/checkout/order_status', (req, res) => res.json({ success: true, status: 'Placed', final: false }));
app.post('/api/claim_fc', (req, res) => res.json({ success: false, claimed: false, error: 'FC claim is currently disabled.' }));
app.post('/api/bulk/start', (req, res) => res.json({ success: true, run_id: `run_${Date.now()}` }));
app.post('/api/bulk/prepare', (req, res) => res.json({ success: false, status: 'error', error: 'Bulk prepare is currently OFF.' }));
app.post('/api/bulk/place', (req, res) => res.json({ success: false, error: 'Bulk place is currently OFF.' }));
app.post('/api/bulk/reset', (req, res) => res.json({ success: true }));
app.post('/api/bulk/close_order', (req, res) => res.json({ success: false, error: 'Not supported.' }));
app.post('/api/order/eligible_addresses', (req, res) => res.json({ success: true, eligible_ids: [] }));
app.post('/api/order/change_address', (req, res) => res.json({ success: false, error: 'Change address is not supported.' }));
app.post('/api/order_link/:mobile/:orderId', (req, res) => res.json({ success: false, error: 'Tracking link not available yet.' }));

app.get('/api/order_detail/:mobile/:orderId', async (req, res) => {
  if (!db) return res.json({ success: false, error: 'Firebase unavailable.' });
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('orders')
    .where('ownerKey', '==', ownerKey)
    .where('order_id', '==', String(req.params.orderId))
    .limit(1).get().catch(() => ({ empty: true, docs: [] }));
  if (snap.empty) return res.json({ success: false, error: 'Order not found.' });
  res.json({ success: true, order: snap.docs[0].data() });
});

app.post('/api/rating/:mobile/:orderId', (req, res) => res.json({ success: true, rated: true }));

app.post('/api/paylog', async (req, res) => {
  if (db) {
    const ownerKey = await resolveOwnerKey(req);
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    if (events.length) {
      await db.collection('paylogs').add({ ownerKey, events, createdAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    }
  }
  res.json({ success: true });
});

app.get('/api/orders/:mobile', async (req, res) => {
  if (!db) return res.json({ success: true, orders: [] });
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '');
  const snap = await db.collection('orders').where('ownerKey', '==', ownerKey).where('mobile', '==', mobile).get().catch(() => ({ docs: [] }));
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/orders_recent', async (req, res) => {
  if (!db) return res.json({ success: true, orders: [] });
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('orders').where('ownerKey', '==', ownerKey).limit(50).get().catch(() => ({ docs: [] }));
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/offers/claimed', async (req, res) => {
  if (!db) return res.json({ success: true, mobiles: [] });
  const ownerKey = await resolveOwnerKey(req);
  const offer = String(req.query.offer || '');
  const snap = await db.collection('offer_claims').where('ownerKey', '==', ownerKey).where('offer', '==', offer).get().catch(() => ({ docs: [] }));
  res.json({ success: true, mobiles: snap.docs.map(d => String(d.data().mobile)) });
});

// ─── TOOLS (NIGHT ENABLED; BREAKFAST & XMAS OFF) ───
app.post('/api/tools/night_claim', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobiles = Array.isArray(req.body?.mobiles) ? req.body.mobiles : [];
  const slot = Number(req.body?.slot || 1);
  const results = await Promise.all(mobiles.map(m => claimLateNightForSession(ownerKey, m, slot)));
  res.json({ success: true, results });
});

app.post('/api/tools/batch', async (req, res) => {
  const action = String(req.body?.action || '').toLowerCase();
  if (action !== 'night') {
    return res.status(503).json({ success: false, disabled: true, error: `${action || 'Tool'} is currently OFF.` });
  }
  const ownerKey = await resolveOwnerKey(req);
  const mobiles = Array.isArray(req.body?.mobiles) ? req.body.mobiles : [];
  const slot = Number(req.body?.slot || 1);
  const results = await Promise.all(mobiles.map(m => claimLateNightForSession(ownerKey, m, slot)));
  res.json({ success: true, results });
});

app.all('/api/tools/*', (req, res) => {
  res.status(503).json({ success: false, disabled: true, error: 'Tools are currently OFF.' });
});

app.all('/api/*', async (req, res) => {
  if (db) {
    const ownerKey = await resolveOwnerKey(req);
    const mobile = String(req.body?.mobile || req.query?.mobile || '');
    const requestHeadersPreview = buildSwiggyHeaders(mobile);
    await db.collection('api_audit').add({
      ownerKey,
      method: req.method,
      path: req.path,
      deviceId: requestHeadersPreview['X-Device-Id'],
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => {});
  }
  res.json({ success: true, note: 'Firestore Mini Web backend active.' });
});

// ─── OPTIONAL SINGLE-REPO BOT CHILD PROCESS ───
let botProc = null;
function startBotChildIfEnabled() {
  if (process.env.TELEGRAM_POLLING !== '1') return;
  if (!BOT_TOKEN) {
    console.warn('[BOT] TELEGRAM_POLLING=1 set, but BOT_TOKEN is missing.');
    return;
  }
  const pyBin = process.env.PYTHON_BIN || 'python3';
  const botPath = path.join(__dirname, 'bot.py');
  if (!fs.existsSync(botPath)) return;

  const launch = () => {
    botProc = spawn(pyBin, [botPath], {
      stdio: 'inherit',
      env: { ...process.env, PYTHONUNBUFFERED: '1' }
    });
    botProc.on('exit', (code, sig) => {
      console.warn(`[BOT] exited (code=${code}, sig=${sig}); restarting in 5s...`);
      botProc = null;
      setTimeout(launch, 5000);
    });
  };
  launch();
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`GBX Swiggy Pro Mini Web server listening on 0.0.0.0:${PORT}`);
  startBotChildIfEnabled();
});
