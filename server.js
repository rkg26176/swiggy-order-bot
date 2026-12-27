const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { admin, db } = require(
  fs.existsSync(path.join(__dirname, 'firebase_init.js')) ? './firebase_init' : './firebase-init'
);

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

const PORT = Number(process.env.PORT || 8080);
const ADMIN_CHAT_ID = Number(process.env.ADMIN_CHAT_ID || 8053042225);
const BUY_ACCOUNT_BOT = String(process.env.BUY_ACCOUNT_BOT || '@gbx_cpn_bot').trim();
const SUPPORT_BOT_URL = String(process.env.SUPPORT_BOT_URL || 'https://t.me/gbx_support_bot').trim();
const MERCHANT_NAME = String(process.env.MERCHANT_NAME || 'Merchant').trim();
const MINI_WEB_URL = String(process.env.MINI_WEB_URL || '').trim();
const BOT_TOKEN = String(process.env.BOT_TOKEN || '').trim();

const MIN_WALLET_TOPUP = 15.0;
const MAX_WALLET_TOPUP = 50000.0;
const PAYMENT_SESSION_TTL_SECONDS = 15 * 60;

const SWIGGY_BASES = {
  profile: 'https://profile.swiggy.com',
  disc: 'https://disc.swiggy.com',
  chkout: 'https://chkout.swiggy.com',
  payments: 'https://payments.swiggy.com',
  maps: 'https://maps.swiggy.com',
  dash: 'https://dash.swiggy.com',
  pos: 'https://pos.swiggy.com'
};

const CHANNELS = {
  '-1003332858806': { name: '📢 GBX LOOT', url: 'https://t.me/+6ByfGDRBKgsxMjZl' },
  '-1003630519339': { name: '📢 GBX EARN', url: 'https://t.me/+OWrCoeF-JutmNjg1' },
  '-1003197501531': { name: '📢 GBX ZONE', url: 'https://t.me/+f2mWfDs6EUIxYTBl' },
  '-1003862251237': { name: '💬 Join Group Chat (GC)', url: 'https://t.me/+O_-kEF2f5f1kMjdl' }
};

// Optional proxy agents (if installed in node_modules)
let HttpsProxyAgent = null;
let SocksProxyAgent = null;
try { ({ HttpsProxyAgent } = require('https-proxy-agent')); } catch {}
try { ({ SocksProxyAgent } = require('socks-proxy-agent')); } catch {}

// Optional QR library (fallback to SVG data URL if not installed)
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
    }, { merge: true }).catch(() => {}),
    walletRef.set({
      balance: prevBalance,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {}),
    db.collection('access_keys').doc(key).set({
      key,
      telegramUserId: uid,
      ownerKey: `tg_${uid}`,
      active: true,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {}),
    db.collection('users').doc(key).set({
      accessKey: key,
      telegramUserId: uid,
      ownerKey: `tg_${uid}`,
      channels: CHANNELS,
      adminChatId: ADMIN_CHAT_ID,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true }).catch(() => {})
  ]);
  return key;
}

async function resolveOwnerKey(req) {
  const rawKey = String(req.headers['x-user-key'] || '').trim().toUpperCase();
  if (!rawKey) return 'default_guest';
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

// ─── PROXY POOL (FIRESTORE: config/proxies) ───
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
  const snap = await db.collection('config').doc('proxies').get().catch(() => null);
  const list = snap && snap.exists && Array.isArray(snap.data().list) ? snap.data().list : [];
  return list.map(normalizeProxyLine).filter(Boolean);
}

async function saveProxyPool(list) {
  const clean = Array.from(new Set((list || []).map(normalizeProxyLine).filter(Boolean)));
  await db.collection('config').doc('proxies').set({
    list: clean,
    count: clean.length,
    updatedBy: ADMIN_CHAT_ID,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: false });
  return clean;
}

function pickProxyForSeed(pool, seed) {
  if (!Array.isArray(pool) || !pool.length) return '';
  const digest = crypto.createHash('sha256').update(String(seed || 'default')).digest();
  return pool[digest[0] % pool.length];
}

function makeProxyAgent(proxyUrl) {
  if (!proxyUrl) return undefined;
  const low = proxyUrl.toLowerCase();
  if (low.startsWith('socks') && SocksProxyAgent) return new SocksProxyAgent(proxyUrl);
  if (HttpsProxyAgent) return new HttpsProxyAgent(proxyUrl);
  return undefined;
}

async function swiggyForward(url, { method = 'GET', headers = {}, body = null, seed = 'guest', timeoutMs = 20000 } = {}) {
  const pool = await getProxyPool();
  const pinnedProxy = pickProxyForSeed(pool, seed);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const agent = makeProxyAgent(pinnedProxy);
    const resp = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      ...(agent ? { agent } : {})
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

// ─── CONFIG HELPERS (UPI ID, ORDER FEE, MAINTENANCE) ───
async function getConfigDoc(id, fallback = {}) {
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

async function adjustWalletBalance(uid, delta) {
  const cleanUid = String(uid || '').trim();
  const amt = Number(delta || 0);
  const wRef = db.collection('wallets').doc(cleanUid);
  const bRef = db.collection('bot_users').doc(cleanUid);
  const newBal = await db.runTransaction(async (tx) => {
    const snap = await tx.get(wRef);
    const cur = snap.exists ? Number(snap.data().balance || 0) : 0;
    const next = Number((cur + amt).toFixed(2));
    tx.set(wRef, { balance: next, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    tx.set(bRef, { balance: next, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return next;
  });
  return newBal;
}

// ─── STATIC / MINI WEB SERVING ───
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.get('/', (req, res) => {
  const idx = path.join(__dirname, 'index.html');
  if (fs.existsSync(idx)) return res.sendFile(idx);
  res.json({ ok: true, service: 'GBX Swiggy Pro Server' });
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
    const snap = await db.collection('config').doc('maintenance').get();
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
    db.collection('bot_users').doc(uid).get().catch(() => null)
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
  await db.collection('access_keys').doc(accessKey).set({
    key: accessKey,
    active: true,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true }).catch(() => {});
  return res.json({ valid: true, access_key: accessKey });
});

app.post('/api/auth/check_mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  if (!mobile) return res.json({ success: false, registered: false });
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).where('mobile', '==', mobile).limit(1).get();
  res.json({ success: true, registered: !snap.empty });
});

app.post('/api/auth/send_otp', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  if (mobile.length !== 10) return res.status(400).json({ success: false, error: 'Valid 10-digit mobile required' });
  const dev = buildDeviceProfile(mobile);
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v3/app/sms_otp?mobile=${mobile}`, {
    headers: buildSwiggyHeaders(mobile, { deviceId: dev.device_id }),
    seed: mobile
  });
  const tid = r.data?.tid || '';
  const sid = r.data?.sid || '';
  await db.collection('otp_pending').doc(`${ownerKey}_${mobile}`).set({
    ownerKey, mobile, tid, sid, device_id: dev.device_id, updatedAt: new Date().toISOString()
  }, { merge: true }).catch(() => {});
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
  if (mobile.length !== 10 || !otp) return res.status(400).json({ success: false, error: 'mobile and otp required' });

  const pendSnap = await db.collection('otp_pending').doc(`${ownerKey}_${mobile}`).get().catch(() => null);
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
    return res.json({ success: false, error: r.data?.statusMessage || r.data?.error || 'Invalid OTP' });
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
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set(record, { merge: true });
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
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] }));
  res.json({ success: true, sessions: snap.docs.map(d => d.data()) });
});

app.post('/api/auth/import_json', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : '';
  const rawKey = String(req.headers['x-user-key'] || '').trim().toUpperCase();
  const mobile = String(req.body?.mobile || req.body?.phone || '').replace(/\D/g, '').slice(-10);
  if (!mobile) return res.json({ success: false, error: 'mobile required' });
  const record = canonicalSessionRecord(ownerKey, uid, rawKey, mobile, { ...req.body, login_mode: 'json' });
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set(record, { merge: true });
  res.json({ success: true, mobile, device: buildDeviceProfile(mobile) });
});

app.post('/api/login/json', async (req, res) => {
  const raw = String(req.body?.json_data || '').trim().toUpperCase();
  const snap = await db.collection('access_keys').doc(raw).get().catch(() => null);
  if (!snap || !snap.exists || snap.data().active === false) {
    return res.json({ success: false, error: 'Invalid access key' });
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
  if (!doc || !doc.accessKey) return res.status(404).json({ success: false, detail: 'Login key not found' });
  res.json({ success: true, login_key: doc.accessKey });
});

app.post('/api/accounts/:mobile/export', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.status(404).json({ success: false, error: 'Session not found' });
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
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set({ is_done: true, order_count: 1 }, { merge: true }).catch(() => {});
  res.json({ success: true });
});

app.post('/api/accounts/:mobile/mark_fresh', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set({ is_done: false, is_ordered: false, order_count: 0 }, { merge: true }).catch(() => {});
  res.json({ success: true });
});

app.post('/api/accounts/:mobile/check_fc', async (req, res) => {
  res.json({ success: true, fc: null });
});

app.post('/api/accounts/:mobile/delete/start', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.json({ success: false, is_expired: true, error: 'Session not found' });
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v1/delete/user_check`, {
    headers: buildSwiggyHeaders(mobile, doc),
    seed: mobile
  });
  await db.collection('delete_jobs').doc(`${ownerKey}_${mobile}`).set({ ownerKey, mobile, state: 'ready', updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
  res.json({ success: r.ok && Number(r.data?.statusCode ?? -1) === 28, data: r.data, error: r.data?.statusMessage || r.data?.error || '' });
});

app.post('/api/accounts/:mobile/delete/confirm', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const otp = String(req.body?.otp || '').trim();
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.json({ success: false, is_expired: true, error: 'Session not found' });
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v1/delete/user`, {
    method: 'POST',
    headers: buildSwiggyHeaders(mobile, doc),
    body: { otp },
    seed: mobile
  });
  const ok = r.ok && Number(r.data?.statusCode ?? -1) === 33;
  if (ok) {
    await db.collection('sessions').doc(`${ownerKey}_${mobile}`).delete().catch(() => {});
    await db.collection('delete_jobs').doc(`${ownerKey}_${mobile}`).set({ state: 'archived' }, { merge: true }).catch(() => {});
  }
  res.json({ success: ok, data: r.data, error: r.data?.statusMessage || r.data?.error || '' });
});

app.get('/api/accounts/:mobile/delete/status', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const snap = await db.collection('delete_jobs').doc(`${ownerKey}_${mobile}`).get().catch(() => null);
  res.json({ state: snap?.exists ? snap.data().state || 'idle' : 'idle' });
});

app.post('/api/accounts/remove_all', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] }));
  const batch = db.batch();
  snap.docs.forEach(d => batch.delete(d.ref));
  await batch.commit().catch(() => {});
  res.json({ success: true });
});

app.delete('/api/accounts/:mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).delete().catch(() => {});
  res.json({ success: true });
});

// ─── ADDRESSES ───
app.get('/api/addresses/:mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || 'global');
  const snap = await db.collection('addresses').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] }));
  const all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const global_addresses = all.filter(a => a.is_global);
  const account_addresses = all.filter(a => !a.is_global && String(a.mobile || '') === mobile);
  res.json({ success: true, global_addresses, account_addresses, addresses: [...global_addresses, ...account_addresses] });
});

app.post('/api/addresses/add', async (req, res) => {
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
  const ownerKey = await resolveOwnerKey(req);
  const addressId = String(req.body?.address_id || '').trim();
  if (!addressId) return res.json({ success: false, error: 'address_id required' });
  const ref = db.collection('addresses').doc(addressId);
  const snap = await ref.get().catch(() => null);
  if (!snap || !snap.exists) return res.json({ success: false, error: 'Address not found' });
  if (snap.data().ownerKey && snap.data().ownerKey !== ownerKey) return res.status(403).json({ success: false, error: 'forbidden' });
  const updates = {};
  for (const k of ['name', 'receiver_mobile', 'house', 'area', 'annotation', 'landmark', 'instructions']) {
    if (req.body[k] !== undefined) updates[k] = req.body[k];
  }
  await ref.set(updates, { merge: true });
  res.json({ success: true });
});

app.post('/api/addresses/add_link', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const link = String(req.body?.link || req.body?.url || '').trim();
  const m = link.match(/[-+]?\d+\.\d+[,/]\s*[-+]?\d+\.\d+/);
  const lat = req.body?.lat ?? (m ? Number(m[0].split(/[,/]/)[0]) : null);
  const lng = req.body?.lng ?? (m ? Number(m[0].split(/[,/]/)[1]) : null);
  if (lat == null || lng == null || Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) {
    return res.json({ success: false, error: 'Could not extract lat/lng from link' });
  }
  const addr = {
    ownerKey, source: 'link', link, lat: Number(lat), lng: Number(lng), annotation: 'Home', is_global: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  };
  const docRef = await db.collection('addresses').add(addr);
  res.json({ success: true, id: docRef.id, address: { id: docRef.id, ...addr } });
});

app.delete('/api/addresses/delete', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const addressId = String(req.body?.address_id || '').trim();
  if (!addressId) return res.json({ success: false, error: 'address_id required' });
  const ref = db.collection('addresses').doc(addressId);
  const snap = await ref.get().catch(() => null);
  if (snap && snap.exists && snap.data().ownerKey && snap.data().ownerKey !== ownerKey) {
    return res.status(403).json({ success: false, error: 'forbidden' });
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
    seed: mobile || `${lat},${lng}`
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

app.get('/api/location/place', async (req, res) => {
  res.json({ success: false, error: 'Use autocomplete coordinates' });
});
app.get('/api/location/details', async (req, res) => {
  res.json({ success: false, error: 'Use autocomplete coordinates' });
});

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
    seed: mobile || q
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
    seed: mobile || restaurant_id
  });
  res.json({ success: r.ok, restaurant: r.data?.restaurant || {}, categories: r.data?.categories || [], error: r.data?.error || '' });
});

app.post('/api/search/menu_search', async (req, res) => {
  res.json({ success: true, items: [] });
});

app.post('/api/search/outlets', async (req, res) => {
  res.json({ success: true, outlets: [] });
});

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
    seed: mobile || restaurant.id
  });
  res.json({ success: r.ok, cart_id: r.data?.data?.cartId || '', bill: r.data?.data || null, error: r.data?.error || '' });
});

// ─── CART STATE, CHECKOUT & BULK ───
app.get('/api/cart/state', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('carts').doc(ownerKey).get().catch(() => null);
  const data = snap && snap.exists ? snap.data() : {};
  res.json({ success: true, cart: data.cart || null, loc: data.loc || null });
});

app.put('/api/cart/state', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  await db.collection('carts').doc(ownerKey).set({
    cart: req.body?.cart || null,
    loc: req.body?.loc || null,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true }).catch(() => {});
  res.json({ success: true });
});

app.post('/api/cart/add_address_to_account', async (req, res) => {
  const addr = req.body?.address || {};
  const id = String(addr.id || addr.address_id || `acc_${Date.now()}`);
  res.json({ success: true, existing: true, address: { id, lat: addr.lat, lng: addr.lng } });
});

app.post('/api/cart/address_by_link', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const link = String(req.body?.link || '').trim();
  const m = link.match(/[-+]?\d+\.\d+[,/]\s*[-+]?\d+\.\d+/);
  if (!m) return res.json({ success: false, error: 'Invalid address link' });
  const [lat, lng] = m[0].split(/[,/]/).map(Number);
  const docRef = await db.collection('addresses').add({
    ownerKey, link, lat, lng, annotation: 'Home', is_global: true, createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  res.json({ success: true, address: { id: docRef.id, lat, lng } });
});

app.post('/api/cart/import_group', async (req, res) => {
  res.json({ success: false, error: 'Group cart import requires live Swiggy group session.' });
});

app.post('/api/checkout/one/status', async (req, res) => {
  res.json({ success: true, active: false });
});

app.post('/api/checkout/coupons', async (req, res) => {
  res.json({ success: true, coupons: [] });
});

app.post('/api/checkout/payment_options', async (req, res) => {
  res.json({
    success: true,
    upi: { enabled: true, apps: ['GPay', 'PhonePe', 'Paytm'] },
    card: { enabled: true },
    cod: { enabled: true }
  });
});

app.post('/api/checkout/price', async (req, res) => {
  res.json({ success: false, action_failed: true, error: 'Coupon pricing unavailable on this endpoint.' });
});

app.post('/api/checkout/place', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : ownerKey;
  const fee = await getOrderFee();
  const bal = await getWalletBalance(uid);
  if (fee > 0 && bal < fee) {
    return res.json({ success: false, low_balance: true, fee, balance: bal, error: `Add ₹${fee} order fee from the bot` });
  }
  const amount = Number(req.body?.amount || 0);
  const method = String(req.body?.method || 'upi');
  const orderId = `SWG${Date.now()}`;
  const txnId = `TXN${Date.now()}`;
  const upiId = await getActiveUpiId();
  const upiUrl = buildUpiUrl(amount, txnId, upiId);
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
  }).catch(() => {});
  res.json({ success: true, order_id: orderId, txn_id: txnId, method, upi_url: upiUrl });
});

app.post('/api/checkout/payment_status', async (req, res) => {
  res.json({ success: true, paid: false, confirmed: false, state: 'pending' });
});

app.post('/api/checkout/confirm', async (req, res) => {
  res.json({ success: true, confirmed: true, how: 'manual' });
});

app.post('/api/checkout/order_status', async (req, res) => {
  res.json({ success: true, status: 'Placed', final: false });
});

app.post('/api/claim_fc', async (req, res) => {
  res.json({ success: false, claimed: false, error: 'FC claim is disabled.' });
});

app.post('/api/bulk/start', async (req, res) => {
  res.json({ success: true, run_id: `run_${Date.now()}` });
});

app.post('/api/bulk/prepare', async (req, res) => {
  res.json({ success: false, status: 'error', error: 'Bulk prepare is currently OFF.' });
});

app.post('/api/bulk/place', async (req, res) => {
  res.json({ success: false, error: 'Bulk place is currently OFF.' });
});

app.post('/api/bulk/reset', async (req, res) => {
  res.json({ success: true });
});

app.post('/api/bulk/close_order', async (req, res) => {
  res.json({ success: false, error: 'Not supported.' });
});

app.post('/api/order/eligible_addresses', async (req, res) => {
  res.json({ success: true, eligible_ids: [] });
});

app.post('/api/order/change_address', async (req, res) => {
  res.json({ success: false, error: 'Change address not supported.' });
});

app.post('/api/order_link/:mobile/:orderId', async (req, res) => {
  res.json({ success: false, error: 'Tracking link not available yet.' });
});

app.get('/api/order_detail/:mobile/:orderId', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('orders')
    .where('ownerKey', '==', ownerKey)
    .where('order_id', '==', String(req.params.orderId))
    .limit(1).get().catch(() => ({ empty: true, docs: [] }));
  if (snap.empty) return res.json({ success: false, error: 'Order not found' });
  res.json({ success: true, order: snap.docs[0].data() });
});

app.post('/api/rating/:mobile/:orderId', async (req, res) => {
  res.json({ success: true, rated: true });
});

app.post('/api/paylog', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  if (events.length) {
    await db.collection('paylogs').add({ ownerKey, events, createdAt: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
  }
  res.json({ success: true });
});

app.get('/api/orders/:mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '');
  const snap = await db.collection('orders').where('ownerKey', '==', ownerKey).where('mobile', '==', mobile).get().catch(() => ({ docs: [] }));
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/orders_recent', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('orders').where('ownerKey', '==', ownerKey).limit(50).get().catch(() => ({ docs: [] }));
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/offers/claimed', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const offer = String(req.query.offer || '');
  const snap = await db.collection('offer_claims').where('ownerKey', '==', ownerKey).where('offer', '==', offer).get().catch(() => ({ docs: [] }));
  res.json({ success: true, mobiles: snap.docs.map(d => String(d.data().mobile)) });
});

app.all('/api/tools/*', (req, res) => {
  res.status(503).json({ success: false, disabled: true, error: 'Tools are currently OFF.' });
});

app.all('/api/*', async (req, res) => {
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
  res.json({ success: true, note: 'Firestore backend active.' });
});

// ─── UNIFIED TELEGRAM BOT (MERGED FROM bot.py + server.js) ───
async function tgApi(method, payload) {
  if (!BOT_TOKEN) return null;
  const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return resp.json().catch(() => null);
}

async function getUnjoinedChannels(userId) {
  const unjoined = [];
  for (const [chatId, info] of Object.entries(CHANNELS)) {
    try {
      const res = await tgApi('getChatMember', { chat_id: Number(chatId), user_id: Number(userId) });
      const status = res?.result?.status;
      if (!res?.ok || status === 'left' || status === 'kicked') unjoined.push(info);
    } catch {
      unjoined.push(info);
    }
  }
  return unjoined;
}

function buildForceSubMarkup(unjoined) {
  const rows = unjoined.map(c => [{ text: c.name, url: c.url }]);
  rows.push([{ text: '✅ Joined / Verify', callback_data: 'verify_subs' }]);
  return { inline_keyboard: rows };
}

function buildMainMenuReplyMarkup() {
  const webUrl = MINI_WEB_URL.startsWith('https://') ? MINI_WEB_URL : 'https://swiggy-order-bot-production.up.railway.app/';
  return {
    keyboard: [
      [{ text: '🚀 Open GBX Swiggy Pro', web_app: { url: webUrl } }],
      [{ text: '💰 Wallet' }, { text: '🛒 Buy Account' }],
      [{ text: '📥 Bulk Login' }, { text: '📤 Bulk Export' }]
    ],
    resize_keyboard: true
  };
}

function buildWalletMarkup() {
  return {
    inline_keyboard: [
      [{ text: '🎟️ Claim Coupon', callback_data: 'wallet_claim_coupon' }],
      [
        { text: '₹15', callback_data: 'wallet_amt:15' },
        { text: '₹50', callback_data: 'wallet_amt:50' }
      ],
      [{ text: '✏️ Custom Amount', callback_data: 'wallet_custom' }],
      [{ text: '❌ Cancel', callback_data: 'back_to_home' }]
    ]
  };
}

function buildAdminPanelMarkup() {
  return {
    inline_keyboard: [
      [{ text: '📢 Broadcast', callback_data: 'admin_broadcast' }, { text: '👥 User List', callback_data: 'admin_user_list' }],
      [{ text: '💸 Change Order Fee', callback_data: 'admin_change_fee' }, { text: '🏦 Update UPI ID', callback_data: 'admin_update_upi' }],
      [{ text: '🎟️ Create Coupon', callback_data: 'admin_create_coupon' }, { text: '➖ Revoke Balance', callback_data: 'admin_revoke_balance' }],
      [{ text: '🌐 Proxy', callback_data: 'admin_proxy_menu' }]
    ]
  };
}

function buildProxyMenuMarkup() {
  return {
    inline_keyboard: [
      [
        { text: '➕ Add', callback_data: 'admin_proxy_add' },
        { text: '🗑️ Remove', callback_data: 'admin_proxy_remove' }
      ],
      [{ text: '⬅️ Back', callback_data: 'admin_back' }]
    ]
  };
}

async function clearAdminState(uid) {
  await db.collection('bot_users').doc(String(uid)).set({
    admin_state: '',
    awaiting_bulk_login: false,
    awaiting_promo_coupon: false,
    awaiting_wallet_amount: false,
    awaiting_utr_txid: ''
  }, { merge: true }).catch(() => {});
}

async function sendAdminMenu(chatId, messageId = null) {
  const [pool, fee, upiId] = await Promise.all([getProxyPool(), getOrderFee(), getActiveUpiId()]);
  const text =
    `🛡️ <b>Admin Control Panel</b>\n\n` +
    `💸 <b>Order Fee:</b> <b>₹${fee.toFixed(2)}</b>\n` +
    `🏦 <b>UPI ID:</b> <code>${upiId}</code>\n` +
    `🌐 <b>Saved Proxies:</b> <b>${pool.length}</b>`;
  if (messageId) {
    await tgApi('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', reply_markup: buildAdminPanelMarkup() });
  } else {
    await tgApi('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: buildAdminPanelMarkup() });
  }
}

async function sendProxyMenu(chatId, messageId = null) {
  const pool = await getProxyPool();
  const preview = pool.length ? pool.slice(0, 20).map((p, i) => `${i + 1}. <code>${p}</code>`).join('\n') : 'No proxies saved in Firebase.';
  const text = `🌐 <b>Proxy Manager (Firebase)</b>\n\nTotal: <b>${pool.length}</b>\n\n${preview}`;
  if (messageId) {
    await tgApi('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', reply_markup: buildProxyMenuMarkup() });
  } else {
    await tgApi('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: buildProxyMenuMarkup() });
  }
}

async function sendStartWelcome(chatId, user) {
  const uid = String(user.id);
  const key = await getOrCreateTelegramAccessKey(uid, user.username || '');
  const [balance, fee, sessionsSnap, ordersSnap] = await Promise.all([
    getWalletBalance(uid),
    getOrderFee(),
    db.collection('sessions').where('ownerKey', '==', `tg_${uid}`).get().catch(() => ({ docs: [] })),
    db.collection('orders').where('ownerKey', '==', `tg_${uid}`).get().catch(() => ({ docs: [] }))
  ]);
  const text =
    `🚀 <b>Welcome to GBX Swiggy Pro Bot</b>\n\n` +
    `📱 <b>You can use mini web for orders.</b>\n\n` +
    `🟢 <b>Status:</b> <b>Active</b>\n` +
    `👤 <b>Total Accounts:</b> <b>${sessionsSnap.docs.length}</b>\n` +
    `📦 <b>Total Orders:</b> <b>${ordersSnap.docs.length}</b>\n` +
    `💰 <b>Balance:</b> <b>₹${balance.toFixed(2)}</b>\n` +
    `💸 <b>Order Fee:</b> <b>₹${fee.toFixed(2)}</b>\n` +
    `🔑 <b>Key:</b> <code>${key}</code>`;
  await tgApi('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: buildMainMenuReplyMarkup() });
}

async function sendWalletQr(chatId, uid, amount) {
  const txid = `TXN${Date.now()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const upiId = await getActiveUpiId();
  const upiUrl = buildUpiUrl(amount, txid, upiId);
  await db.collection('wallet_deposits').doc(txid).set({
    txid,
    user_id: String(uid),
    chat_id: chatId,
    amount: Number(amount),
    upi_id: upiId,
    status: 'pending',
    expires_at: Math.floor(Date.now() / 1000) + PAYMENT_SESSION_TTL_SECONDS,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  }).catch(() => {});
  await db.collection('bot_users').doc(String(uid)).set({ awaiting_utr_txid: txid }, { merge: true }).catch(() => {});

  const qrUrl = `${(MINI_WEB_URL || '').replace(/\/$/, '')}/api/pay/qr?u=${encodeURIComponent(upiUrl)}`;
  const caption =
    `🧾 <b>Wallet Top-Up QR</b>\n\n` +
    `🔖 <b>Txn ID:</b> <code>${txid}</code>\n` +
    `💰 <b>Amount:</b> <b>₹${Number(amount).toFixed(2)}</b>\n` +
    `🏦 <b>UPI ID:</b> <code>${upiId}</code>\n\n` +
    `📲 <b>Pay karein aur 12-digit UTR/Ref number bhejein.</b>`;

  if (QRCodeLib) {
    try {
      const buf = await QRCodeLib.toBuffer(upiUrl, { width: 300, margin: 2 });
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      form.append('photo', new Blob([buf], { type: 'image/png' }), 'qr.png');
      if (BOT_TOKEN) {
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, { method: 'POST', body: form }).catch(() => {});
        return;
      }
    } catch {}
  }
  await tgApi('sendMessage', {
    chat_id: chatId,
    text: `${caption}\n🔗 <code>${upiUrl}</code>\n🖼 ${qrUrl}`,
    parse_mode: 'HTML'
  });
}

async function createPromoCoupon(amount, maxUsers) {
  let code = '';
  for (let i = 0; i < 10; i++) {
    code = `GBX-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    const snap = await db.collection('bot_promo_coupons').doc(code).get().catch(() => null);
    if (!snap || !snap.exists) break;
  }
  const doc = {
    code,
    amount: Number(amount),
    max_users: Number(maxUsers),
    claimed_count: 0,
    claimed_by: {},
    active: true,
    createdAt: new Date().toISOString()
  };
  await db.collection('bot_promo_coupons').doc(code).set(doc);
  return doc;
}

async function redeemPromoCoupon(uid, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,40}$/.test(code)) return { ok: false, reason: 'Invalid coupon code format.' };
  const ref = db.collection('bot_promo_coupons').doc(code);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { ok: false, reason: 'Coupon not found.' };
    const c = snap.data();
    if (c.active === false) return { ok: false, reason: 'Coupon is inactive.' };
    const claimedBy = c.claimed_by && typeof c.claimed_by === 'object' ? c.claimed_by : {};
    if (claimedBy[String(uid)]) return { ok: false, reason: 'Already claimed.' };
    const maxUsers = Number(c.max_users || 0);
    const count = Number(c.claimed_count || 0);
    if (count >= maxUsers) return { ok: false, reason: 'Coupon claim limit reached.' };
    const amt = Number(c.amount || 0);
    claimedBy[String(uid)] = { at: new Date().toISOString(), amount: amt };
    tx.set(ref, { claimed_by: claimedBy, claimed_count: count + 1, active: count + 1 < maxUsers }, { merge: true });
    const wRef = db.collection('wallets').doc(String(uid));
    const wSnap = await tx.get(wRef);
    const curBal = wSnap.exists ? Number(wSnap.data().balance || 0) : 0;
    const nextBal = Number((curBal + amt).toFixed(2));
    tx.set(wRef, { balance: nextBal, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    tx.set(db.collection('bot_users').doc(String(uid)), { balance: nextBal }, { merge: true });
    return { ok: true, code, amount: amt, balance: nextBal };
  }).catch(() => ({ ok: false, reason: 'Could not redeem coupon right now.' }));
}

function extractJsonObjectsFromText(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const found = [];
  const n = raw.length;
  let i = 0;
  while (i < n) {
    const ch = raw[i];
    if (ch === '{' || ch === '[') {
      const openCh = ch;
      const closeCh = ch === '{' ? '}' : ']';
      let depth = 0, quote = null, escape = false, j = i, end = -1;
      while (j < n) {
        const c = raw[j];
        if (escape) escape = false;
        else if (c === '\\' && quote) escape = true;
        else if (quote) { if (c === quote) quote = null; }
        else {
          if (c === '"' || c === "'" || c === '`') quote = c;
          else if (c === openCh) depth++;
          else if (c === closeCh) { depth--; if (depth === 0) { end = j; break; } }
        }
        j++;
      }
      if (end !== -1) {
        const slice = raw.slice(i, end + 1).trim();
        try {
          const parsed = JSON.parse(slice);
          if (Array.isArray(parsed)) found.push(...parsed.filter(x => x && typeof x === 'object'));
          else if (parsed && typeof parsed === 'object') found.push(parsed);
          i = end + 1;
          continue;
        } catch {}
      }
    }
    i++;
  }
  return found;
}

async function handleTelegramUpdate(update) {
  if (update.callback_query) {
    const q = update.callback_query;
    const user = q.from;
    const chatId = q.message?.chat?.id;
    const messageId = q.message?.message_id;
    const data = String(q.data || '');

    if (data === 'verify_subs' && chatId) {
      const unjoined = await getUnjoinedChannels(user.id);
      if (unjoined.length) {
        await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Abhi sabhi channels/group join nahi hue hain.', show_alert: true });
        return;
      }
      await getOrCreateTelegramAccessKey(user.id, user.username || '');
      await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Verified!' });
      await sendStartWelcome(chatId, user);
      return;
    }

    if (data === 'back_to_home' && chatId) {
      await clearAdminState(user.id);
      await tgApi('answerCallbackQuery', { callback_query_id: q.id });
      await sendStartWelcome(chatId, user);
      return;
    }

    if (data === 'wallet_claim_coupon' && chatId) {
      await db.collection('bot_users').doc(String(user.id)).set({ awaiting_promo_coupon: true }, { merge: true }).catch(() => {});
      await tgApi('answerCallbackQuery', { callback_query_id: q.id });
      await tgApi('sendMessage', { chat_id: chatId, text: '🎟️ Coupon code bhejein (e.g. <code>GBX-XXXXXXXXXX</code>):', parse_mode: 'HTML' });
      return;
    }

    if (data.startsWith('wallet_amt:') && chatId) {
      const amt = Number(data.split(':')[1] || 0);
      await tgApi('answerCallbackQuery', { callback_query_id: q.id });
      if (amt >= MIN_WALLET_TOPUP) await sendWalletQr(chatId, user.id, amt);
      return;
    }

    if (data === 'wallet_custom' && chatId) {
      await db.collection('bot_users').doc(String(user.id)).set({ awaiting_wallet_amount: true }, { merge: true }).catch(() => {});
      await tgApi('answerCallbackQuery', { callback_query_id: q.id });
      await tgApi('sendMessage', { chat_id: chatId, text: `✏️ Amount bhejein (₹${MIN_WALLET_TOPUP} - ₹${MAX_WALLET_TOPUP}):` });
      return;
    }

    if (chatId && Number(user.id) === ADMIN_CHAT_ID) {
      if (data.startsWith('dep_approve:') || data.startsWith('dep_reject:')) {
        const [action, txid] = data.split(':');
        const depRef = db.collection('wallet_deposits').doc(txid);
        const snap = await depRef.get().catch(() => null);
        if (!snap || !snap.exists) {
          await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Deposit not found', show_alert: true });
          return;
        }
        const dep = snap.data();
        if (dep.status === 'approved' || dep.status === 'rejected') {
          await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: `Already ${dep.status}` });
          return;
        }
        if (action === 'dep_approve') {
          const newBal = await adjustWalletBalance(dep.user_id, Number(dep.amount || 0));
          await depRef.set({ status: 'approved', approvedAt: new Date().toISOString() }, { merge: true });
          await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Approved!' });
          await tgApi('sendMessage', { chat_id: dep.chat_id || dep.user_id, text: `✅ Deposit approved! +₹${Number(dep.amount).toFixed(2)} credited. Balance: ₹${newBal.toFixed(2)}` });
          if (messageId) {
            await tgApi('editMessageText', { chat_id: chatId, message_id: messageId, text: `${q.message.text || ''}\n\n✅ <b>APPROVED</b> (UTR: <code>${dep.utr || '-'}</code>)`, parse_mode: 'HTML' }).catch(() => {});
          }
        } else {
          await depRef.set({ status: 'rejected', rejectedAt: new Date().toISOString() }, { merge: true });
          await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Rejected' });
          await tgApi('sendMessage', { chat_id: dep.chat_id || dep.user_id, text: `❌ Deposit rejected for Txn <code>${txid}</code>.`, parse_mode: 'HTML' });
        }
        return;
      }

      if (data === 'admin_back') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await sendAdminMenu(chatId, messageId);
        return;
      }
      if (data === 'admin_proxy_menu') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await sendProxyMenu(chatId, messageId);
        return;
      }
      if (data === 'admin_proxy_add') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'await_proxy_add' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: '➕ Proxy bhejein (ek ya multiple lines).', reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: 'admin_proxy_menu' }]] } });
        return;
      }
      if (data === 'admin_proxy_remove') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'await_proxy_remove' }, { merge: true }).catch(() => {});
        const pool = await getProxyPool();
        const listing = pool.length ? pool.map((p, i) => `${i + 1}. <code>${p}</code>`).join('\n') : 'Empty';
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: `🗑️ Number, exact line, ya <code>ALL</code> bhejein:\n\n${listing}`, parse_mode: 'HTML' });
        return;
      }
      if (data === 'admin_user_list') {
        const snap = await db.collection('bot_users').limit(100).get().catch(() => ({ docs: [] }));
        const rows = snap.docs.map((d, i) => `${i + 1}. <code>${d.id}</code> — ₹${Number(d.data()?.balance ?? 0).toFixed(2)}`);
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: `👥 <b>Users (${snap.docs.length})</b>:\n\n${rows.join('\n') || 'None'}`, parse_mode: 'HTML' });
        return;
      }
      if (data === 'admin_change_fee') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'change_fee' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: '💸 Naya order fee bhejein (e.g. <code>5</code> ya <code>0</code>):', parse_mode: 'HTML' });
        return;
      }
      if (data === 'admin_update_upi') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'update_upi' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: '🏦 Naya UPI ID bhejein:', parse_mode: 'HTML' });
        return;
      }
      if (data === 'admin_create_coupon') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'coupon_amount' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: '🎟️ Coupon amount (₹) bhejein:' });
        return;
      }
      if (data === 'admin_revoke_balance') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'revoke_balance' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: '➖ Format: <code>user_id amount</code>', parse_mode: 'HTML' });
        return;
      }
      if (data === 'admin_broadcast') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'broadcast_msg' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', { chat_id: chatId, text: '📢 Broadcast message bhejein:' });
        return;
      }
    }
    return;
  }

  const msg = update.message;
  if (!msg || msg.chat?.type !== 'private') return;
  const chatId = msg.chat.id;
  const user = msg.from;
  const text = String(msg.text || '').trim();

  if (text === '/start') {
    await clearAdminState(user.id);
    const unjoined = await getUnjoinedChannels(user.id);
    if (unjoined.length) {
      await tgApi('sendMessage', { chat_id: chatId, text: 'Bot use karne ke liye pehle niche diye gaye channels/group join karein:', reply_markup: buildForceSubMarkup(unjoined) });
      return;
    }
    await sendStartWelcome(chatId, user);
    return;
  }

  if (text === '/key') {
    const key = await getOrCreateTelegramAccessKey(user.id, user.username || '');
    await tgApi('sendMessage', { chat_id: chatId, text: `🔑 <b>Here Is Your Access Key</b>\n<code>${key}</code>`, parse_mode: 'HTML' });
    return;
  }

  if (text === '/support') {
    await tgApi('sendMessage', { chat_id: chatId, text: `💬 Support: ${SUPPORT_BOT_URL}` });
    return;
  }

  if (text === '/admin' && Number(user.id) === ADMIN_CHAT_ID) {
    await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
    await sendAdminMenu(chatId);
    return;
  }

  const uSnap = await db.collection('bot_users').doc(String(user.id)).get().catch(() => null);
  const uData = uSnap && uSnap.exists ? uSnap.data() : {};

  // Admin states
  if (Number(user.id) === ADMIN_CHAT_ID && uData.admin_state && text) {
    const st = String(uData.admin_state);
    await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});

    if (st === 'await_proxy_add') {
      const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      const cur = await getProxyPool();
      const updated = await saveProxyPool([...cur, ...lines]);
      await tgApi('sendMessage', { chat_id: chatId, text: `✅ Proxies updated! Total: <b>${updated.length}</b>`, parse_mode: 'HTML', reply_markup: buildProxyMenuMarkup() });
      return;
    }
    if (st === 'await_proxy_remove') {
      const cur = await getProxyPool();
      let next = cur;
      if (text.toUpperCase() === 'ALL') next = [];
      else if (/^\d+$/.test(text)) next = cur.filter((_, i) => i !== Number(text) - 1);
      else next = cur.filter(p => p !== normalizeProxyLine(text) && p !== text);
      const updated = await saveProxyPool(next);
      await tgApi('sendMessage', { chat_id: chatId, text: `🗑️ Proxy list updated! Total: <b>${updated.length}</b>`, parse_mode: 'HTML', reply_markup: buildProxyMenuMarkup() });
      return;
    }
    if (st === 'change_fee') {
      const fee = Number(text.replace(/[₹,\s]/g, ''));
      if (!Number.isFinite(fee) || fee < 0) {
        await tgApi('sendMessage', { chat_id: chatId, text: '❌ Invalid fee.' });
        return;
      }
      await db.collection('config').doc('order_fee').set({ fee: Number(fee.toFixed(2)) }, { merge: true });
      await tgApi('sendMessage', { chat_id: chatId, text: `✅ Order Fee updated to <b>₹${fee.toFixed(2)}</b>`, parse_mode: 'HTML' });
      return;
    }
    if (st === 'update_upi') {
      await db.collection('config').doc('upi').set({ upi_id: text }, { merge: true });
      await tgApi('sendMessage', { chat_id: chatId, text: `✅ UPI ID updated to <code>${text}</code>`, parse_mode: 'HTML' });
      return;
    }
    if (st === 'coupon_amount') {
      const amt = Number(text.replace(/[₹,\s]/g, ''));
      if (!Number.isFinite(amt) || amt <= 0) {
        await tgApi('sendMessage', { chat_id: chatId, text: '❌ Invalid amount.' });
        return;
      }
      await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'coupon_users', coupon_draft_amount: amt }, { merge: true });
      await tgApi('sendMessage', { chat_id: chatId, text: '👥 Max users kitne hain?' });
      return;
    }
    if (st === 'coupon_users') {
      const maxUsers = parseInt(text, 10);
      const amt = Number(uData.coupon_draft_amount || 0);
      if (!maxUsers || maxUsers < 1 || amt <= 0) {
        await tgApi('sendMessage', { chat_id: chatId, text: '❌ Invalid input.' });
        return;
      }
      const cp = await createPromoCoupon(amt, maxUsers);
      await tgApi('sendMessage', { chat_id: chatId, text: `🎉 Coupon Created: <code>${cp.code}</code> — ₹${cp.amount} (${cp.max_users} users)`, parse_mode: 'HTML' });
      return;
    }
    if (st === 'revoke_balance') {
      const [targetUid, rawAmt] = text.split(/\s+/);
      const amt = Number(rawAmt || 0);
      if (!targetUid || !Number.isFinite(amt) || amt <= 0) {
        await tgApi('sendMessage', { chat_id: chatId, text: '❌ Format: <code>user_id amount</code>', parse_mode: 'HTML' });
        return;
      }
      const nextBal = await adjustWalletBalance(targetUid, -amt);
      await tgApi('sendMessage', { chat_id: chatId, text: `✅ Revoked ₹${amt.toFixed(2)} from <code>${targetUid}</code>. New balance: ₹${nextBal.toFixed(2)}`, parse_mode: 'HTML' });
      return;
    }
    if (st === 'broadcast_msg') {
      const snap = await db.collection('bot_users').limit(500).get().catch(() => ({ docs: [] }));
      let sent = 0;
      for (const d of snap.docs) {
        const res = await tgApi('sendMessage', { chat_id: d.id, text });
        if (res && res.ok) sent++;
      }
      await tgApi('sendMessage', { chat_id: chatId, text: `📢 Broadcast sent to ${sent}/${snap.docs.length} users.` });
      return;
    }
  }

  // Menu buttons
  if (text === '💰 Wallet') {
    await clearAdminState(user.id);
    const bal = await getWalletBalance(user.id);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `💰 <b>My Wallet</b>\n\n💵 <b>Balance:</b> <b>₹${bal.toFixed(2)}</b>\n➕ <b>Min Top-Up:</b> <b>₹${MIN_WALLET_TOPUP}</b>`,
      parse_mode: 'HTML',
      reply_markup: buildWalletMarkup()
    });
    return;
  }

  if (text === '🛒 Buy Account') {
    await clearAdminState(user.id);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Account lene ke liye ${BUY_ACCOUNT_BOT} par jayein:`,
      reply_markup: { inline_keyboard: [[{ text: '🛒 Buy Account', url: `https://t.me/${BUY_ACCOUNT_BOT.replace('@', '')}` }]] }
    });
    return;
  }

  if (text === '📥 Bulk Login') {
    await clearAdminState(user.id);
    await db.collection('bot_users').doc(String(user.id)).set({ awaiting_bulk_login: true }, { merge: true }).catch(() => {});
    await tgApi('sendMessage', { chat_id: chatId, text: '📥 Bulk Login: Koi bhi file (.js, .json, .txt, .zip) bhejein.' });
    return;
  }

  if (text === '📤 Bulk Export') {
    await clearAdminState(user.id);
    const snap = await db.collection('sessions').where('ownerKey', '==', `tg_${user.id}`).get().catch(() => ({ docs: [] }));
    const sessions = snap.docs.map(d => d.data());
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', `📤 Bulk Export (${sessions.length} sessions)`);
    form.append('document', new Blob([JSON.stringify(sessions, null, 2)], { type: 'text/plain' }), `bulk_export_${user.id}.txt`);
    if (BOT_TOKEN) await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, { method: 'POST', body: form }).catch(() => {});
    return;
  }

  // User pending inputs
  if (uData.awaiting_promo_coupon && text) {
    await db.collection('bot_users').doc(String(user.id)).set({ awaiting_promo_coupon: false }, { merge: true }).catch(() => {});
    const res = await redeemPromoCoupon(user.id, text);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: res.ok ? `🎉 Claimed <b>₹${res.amount.toFixed(2)}</b>! Balance: <b>₹${res.balance.toFixed(2)}</b>` : `❌ ${res.reason}`,
      parse_mode: 'HTML'
    });
    return;
  }

  if (uData.awaiting_wallet_amount && text) {
    await db.collection('bot_users').doc(String(user.id)).set({ awaiting_wallet_amount: false }, { merge: true }).catch(() => {});
    const amt = Number(text.replace(/[₹,\s]/g, ''));
    if (!Number.isFinite(amt) || amt < MIN_WALLET_TOPUP || amt > MAX_WALLET_TOPUP) {
      await tgApi('sendMessage', { chat_id: chatId, text: `❌ Amount ₹${MIN_WALLET_TOPUP} se ₹${MAX_WALLET_TOPUP} ke beech hona chahiye.` });
      return;
    }
    await sendWalletQr(chatId, user.id, amt);
    return;
  }

  if (uData.awaiting_utr_txid && /^\d{12}$/.test(text)) {
    const txid = String(uData.awaiting_utr_txid);
    await db.collection('wallet_deposits').doc(txid).set({ utr: text, status: 'utr_submitted', updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
    await db.collection('bot_users').doc(String(user.id)).set({ awaiting_utr_txid: '' }, { merge: true }).catch(() => {});
    const depSnap = await db.collection('wallet_deposits').doc(txid).get().catch(() => null);
    const dep = depSnap && depSnap.exists ? depSnap.data() : {};
    await tgApi('sendMessage', { chat_id: chatId, text: `⏳ UTR <code>${text}</code> submit ho gaya. Admin approval ka wait karein.`, parse_mode: 'HTML' });
    await tgApi('sendMessage', {
      chat_id: ADMIN_CHAT_ID,
      text: `💳 <b>Deposit Verification</b>\n\n👤 User: <code>${user.id}</code>\n🔖 Txn: <code>${txid}</code>\n💰 Amount: <b>₹${Number(dep.amount || 0).toFixed(2)}</b>\n🧾 UTR: <code>${text}</code>`,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Approve', callback_data: `dep_approve:${txid}` },
          { text: '❌ Reject', callback_data: `dep_reject:${txid}` }
        ]]
      }
    });
    return;
  }

  if (msg.document && BOT_TOKEN) {
    if (!uData.awaiting_bulk_login) return;
    const fRes = await tgApi('getFile', { file_id: msg.document.file_id });
    const filePath = fRes?.result?.file_path;
    if (!filePath) return;
    const rawResp = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`);
    const rawText = await rawResp.text();
    const sessions = extractJsonObjectsFromText(rawText);
    const accessKey = await getOrCreateTelegramAccessKey(user.id, user.username || '');
    const ownerKey = `tg_${user.id}`;
    const batch = db.batch();
    let count = 0;
    for (const s of sessions) {
      const mobile = String(s.mobile || s.phone || '').replace(/\D/g, '').slice(-10);
      const docId = mobile ? `${ownerKey}_${mobile}` : `${ownerKey}_${++count}`;
      const device = buildDeviceProfile(mobile || count);
      batch.set(db.collection('sessions').doc(docId), {
        ...s, mobile: mobile || s.mobile || '', ownerKey, telegramUserId: String(user.id), accessKey,
        device_model: s.device_model || device.device_model, device_id: s.device_id || device.device_id,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    }
    batch.set(db.collection('bot_users').doc(String(user.id)), { awaiting_bulk_login: false, accounts_count: sessions.length }, { merge: true });
    await batch.commit().catch(() => {});
    await tgApi('sendMessage', { chat_id: chatId, text: `✅ Bulk Login complete! Saved ${sessions.length} sessions.` });
  }
}

app.post('/telegram/webhook', async (req, res) => {
  res.json({ ok: true });
  try { await handleTelegramUpdate(req.body || {}); } catch (e) { console.error(e); }
});

let pollingOffset = 0;
async function startBotPolling() {
  if (!BOT_TOKEN) return;
  await tgApi('setMyCommands', {
    commands: [
      { command: 'start', description: 'Start bot & open menu' },
      { command: 'key', description: 'Get Your Access Key' },
      { command: 'support', description: 'Support bot' },
      { command: 'admin', description: 'Admin panel (admin only)' }
    ]
  }).catch(() => {});
  while (true) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?timeout=25&offset=${pollingOffset}`);
      const data = await res.json();
      if (data?.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          pollingOffset = upd.update_id + 1;
          await handleTelegramUpdate(upd);
        }
      }
    } catch {
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

app.listen(PORT, () => {
  console.log(`GBX Swiggy Pro server listening on port ${PORT}`);
  if (process.env.TELEGRAM_POLLING === '1') startBotPolling();
});
