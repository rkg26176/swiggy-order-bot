const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { admin, db } = require(
  fs.existsSync(path.join(__dirname, 'firebase_init.js')) ? './firebase_init' : './firebase-init'
);

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = Number(process.env.PORT || 8080);
const ADMIN_CHAT_ID = 8053042225;
const BUY_ACCOUNT_BOT = '@gbx_cpn_bot';
const MINI_WEB_URL = String(process.env.MINI_WEB_URL || '').trim();
const BOT_TOKEN = String(process.env.BOT_TOKEN || '').trim();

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

// ─── DEVICE SPOOFER (MERGED FROM device_spoofer.py) ───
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
  const snap = await botRef.get().catch(() => null);
  const existing = snap && snap.exists ? String(snap.data().access_key || '').trim().toUpperCase() : '';
  const key = GBX_KEY_RE.test(existing) ? existing : generateDeterministicGbxKey(`tg_user:${uid}`);
  await Promise.all([
    botRef.set({
      user_id: Number(uid) || uid,
      telegramUserId: uid,
      username: username || (snap && snap.exists ? snap.data().username || '' : ''),
      access_key: key,
      verified: true,
      admin_chat_id: ADMIN_CHAT_ID,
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

// ─── PROXY POOL (STORED IN FIRESTORE: config/proxies) ───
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

// ─── TOOLS & BULK OFF FOR NOW ───
app.all('/api/tools/*', (req, res) => {
  res.status(503).json({ success: false, disabled: true, error: 'Tools are currently OFF.' });
});
app.all('/api/bulk/*', (req, res) => {
  res.status(503).json({ success: false, disabled: true, error: 'Bulk tools are currently OFF.' });
});

// ─── FIRESTORE API ROUTES ───
app.get('/api/maintenance', async (req, res) => {
  try {
    const snap = await db.collection('config').doc('maintenance').get();
    const maintenance = snap.exists ? Boolean(snap.data().maintenance) : false;
    res.json({ success: true, maintenance });
  } catch {
    res.json({ success: true, maintenance: false });
  }
});

app.get('/api/me', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const uid = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : ownerKey;
  const [walletSnap, feeSnap] = await Promise.all([
    db.collection('wallets').doc(uid).get().catch(() => null),
    db.collection('config').doc('order_fee').get().catch(() => null)
  ]);
  const baseWallet = walletSnap && walletSnap.exists ? walletSnap.data() : {};
  const fee = feeSnap && feeSnap.exists ? Number(feeSnap.data().fee ?? 0) : Number(baseWallet.fee ?? 0);
  res.json({
    success: true,
    balance: Number(baseWallet.balance ?? 0),
    fee,
    min_deposit: Number(baseWallet.min_deposit ?? 15),
    is_owner: Number(uid) === ADMIN_CHAT_ID || Boolean(baseWallet.is_owner)
  });
});

app.get('/api/auth/validate_key/:key', async (req, res) => {
  const key = String(req.params.key || '').trim().toUpperCase();
  if (!GBX_KEY_RE.test(key) && !LEGACY_KEY_RE.test(key)) {
    return res.json({ valid: false });
  }
  const snap = await db.collection('access_keys').doc(key).get().catch(() => null);
  if (snap && snap.exists) {
    const data = snap.data();
    if (data.active === false) return res.json({ valid: false });
    return res.json({
      valid: true,
      access_key: key,
      telegramUserId: data.telegramUserId || ''
    });
  }
  return res.json({ valid: false });
});

app.post('/api/auth/validate_webapp', async (req, res) => {
  const initData = String(req.body?.init_data || '');
  const verified = BOT_TOKEN ? verifyTelegramInitData(initData, BOT_TOKEN) : { valid: true, userId: extractTelegramUserIdFromInitData(initData) };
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
  await db.collection('users').doc(accessKey).set({
    accessKey,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    channels: CHANNELS,
    adminChatId: ADMIN_CHAT_ID
  }, { merge: true }).catch(() => {});
  return res.json({ valid: true, access_key: accessKey });
});

app.post('/api/auth/check_mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  if (!mobile) return res.json({ success: false, registered: false });
  const snap = await db.collection('sessions')
    .where('ownerKey', '==', ownerKey)
    .where('mobile', '==', mobile)
    .limit(1)
    .get();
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
  const ok = r.ok && Number(r.data?.statusCode ?? 0) === 0;
  if (!ok) {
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
  const snap = await db.collection('sessions')
    .where('ownerKey', '==', ownerKey)
    .where('mobile', '==', mobile)
    .limit(1)
    .get();
  if (snap.empty) return res.json({ success: false, expired: true });
  const profile = snap.docs[0].data();
  res.json({ success: true, expired: false, profile, device: buildDeviceProfile(mobile) });
});

app.get('/api/sessions', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).get();
  const sessions = snap.docs.map(d => d.data());
  res.json({ success: true, sessions });
});

app.post('/api/auth/import_json', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const telegramUserId = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : '';
  const rawKey = String(req.headers['x-user-key'] || '').trim().toUpperCase();
  const mobile = String(req.body?.mobile || req.body?.phone || '').replace(/\D/g, '').slice(-10);
  if (!mobile) return res.json({ success: false, error: 'mobile required' });
  const record = canonicalSessionRecord(ownerKey, telegramUserId, rawKey, mobile, { ...req.body, login_mode: 'json' });
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set(record, { merge: true });
  res.json({ success: true, mobile, device: buildDeviceProfile(mobile) });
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

app.post('/api/accounts/:mobile/delete/start', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const doc = await getSessionDoc(ownerKey, mobile);
  if (!doc) return res.json({ success: false, is_expired: true, error: 'Session not found' });
  const r = await swiggyForward(`${SWIGGY_BASES.profile}/api/v1/delete/user_check`, {
    headers: buildSwiggyHeaders(mobile, doc),
    seed: mobile
  });
  await db.collection('delete_jobs').doc(`${ownerKey}_${mobile}`).set({
    ownerKey, mobile, state: 'ready', updatedAt: new Date().toISOString()
  }, { merge: true }).catch(() => {});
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

app.get('/api/addresses/:mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || 'global');
  const snap = await db.collection('addresses').where('ownerKey', '==', ownerKey).get();
  const all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const global_addresses = all.filter(a => a.is_global);
  const account_addresses = all.filter(a => !a.is_global && String(a.mobile || '') === mobile);
  res.json({ success: true, global_addresses, account_addresses, addresses: [...global_addresses, ...account_addresses] });
});

app.post('/api/addresses/add', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const telegramUserId = ownerKey.startsWith('tg_') ? ownerKey.slice(3) : '';
  const docRef = await db.collection('addresses').add({
    ...req.body,
    ownerKey,
    telegramUserId,
    is_global: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  res.json({ success: true, id: docRef.id });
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
    ownerKey,
    source: 'link',
    link,
    lat: Number(lat),
    lng: Number(lng),
    annotation: 'Home',
    is_global: true,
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

app.post('/api/accounts/remove_all', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).get();
  const batch = db.batch();
  snap.docs.forEach(d => batch.delete(d.ref));
  await batch.commit();
  res.json({ success: true });
});

app.delete('/api/accounts/:mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).delete().catch(() => {});
  res.json({ success: true });
});

app.get('/api/cart/state', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('carts').doc(ownerKey).get();
  const data = snap.exists ? snap.data() : {};
  res.json({ success: true, cart: data.cart || null, loc: data.loc || null });
});

app.put('/api/cart/state', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  await db.collection('carts').doc(ownerKey).set({
    cart: req.body?.cart || null,
    loc: req.body?.loc || null,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  res.json({ success: true });
});

app.post('/api/paylog', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  if (events.length) {
    await db.collection('paylogs').add({
      ownerKey,
      events,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
  }
  res.json({ success: true });
});

app.get('/api/orders/:mobile', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const mobile = String(req.params.mobile || '');
  const snap = await db.collection('orders')
    .where('ownerKey', '==', ownerKey)
    .where('mobile', '==', mobile)
    .get();
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/orders_recent', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const snap = await db.collection('orders').where('ownerKey', '==', ownerKey).limit(50).get();
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/offers/claimed', async (req, res) => {
  const ownerKey = await resolveOwnerKey(req);
  const offer = String(req.query.offer || '');
  const snap = await db.collection('offer_claims')
    .where('ownerKey', '==', ownerKey)
    .where('offer', '==', offer)
    .get();
  res.json({ success: true, mobiles: snap.docs.map(d => String(d.data().mobile)) });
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
  });
  res.json({ success: true, note: 'Firestore backend active.' });
});

// ─── TELEGRAM BOT (FORCE-SUB + /START + /KEY + /ADMIN + PROXY MANAGER + BULK LOGIN/EXPORT) ───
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
      if (!res?.ok || status === 'left' || status === 'kicked') {
        unjoined.push(info);
      }
    } catch {
      unjoined.push(info);
    }
  }
  return unjoined;
}

function buildMainMenuReplyMarkup() {
  const row0 = MINI_WEB_URL.startsWith('https://')
    ? [{ text: '🚀 Open GBX Swiggy Pro', web_app: { url: MINI_WEB_URL } }]
    : [{ text: '🚀 Open GBX Swiggy Pro' }];
  return {
    keyboard: [
      row0,
      [{ text: '💰 Wallet' }, { text: '🛒 Buy Account' }],
      [{ text: '📥 Bulk Login' }, { text: '📤 Bulk Export' }]
    ],
    resize_keyboard: true
  };
}

function buildAdminPanelMarkup() {
  return {
    inline_keyboard: [
      [{ text: '🌐 Proxy', callback_data: 'admin_proxy_menu' }],
      [{ text: '👥 User List', callback_data: 'admin_user_list' }]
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

async function sendAdminMenu(chatId, messageId = null) {
  const pool = await getProxyPool();
  const text =
    `🛡️ <b>Admin Control Panel</b>\n\n` +
    `🌐 <b>Saved Proxies:</b> <b>${pool.length}</b>`;
  if (messageId) {
    await tgApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      reply_markup: buildAdminPanelMarkup()
    });
  } else {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_markup: buildAdminPanelMarkup()
    });
  }
}

async function sendProxyMenu(chatId, messageId = null) {
  const pool = await getProxyPool();
  const preview = pool.length
    ? pool.slice(0, 20).map((p, i) => `${i + 1}. <code>${p}</code>`).join('\n')
    : 'No proxies saved in Firebase.';
  const text =
    `🌐 <b>Proxy Manager (Firebase)</b>\n\n` +
    `Total: <b>${pool.length}</b>\n\n${preview}`;
  if (messageId) {
    await tgApi('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      reply_markup: buildProxyMenuMarkup()
    });
  } else {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      reply_markup: buildProxyMenuMarkup()
    });
  }
}

async function getUserStats(userId) {
  const uid = String(userId);
  const ownerKey = `tg_${uid}`;
  const [userSnap, walletSnap, sessionsSnap, ordersSnap, feeSnap] = await Promise.all([
    db.collection('bot_users').doc(uid).get().catch(() => null),
    db.collection('wallets').doc(uid).get().catch(() => null),
    db.collection('sessions').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] })),
    db.collection('orders').where('ownerKey', '==', ownerKey).get().catch(() => ({ docs: [] })),
    db.collection('config').doc('order_fee').get().catch(() => null),
  ]);
  const u = userSnap?.exists ? userSnap.data() : {};
  const w = walletSnap?.exists ? walletSnap.data() : {};
  const sessions = sessionsSnap.docs.map(d => d.data());
  const orderFee = feeSnap && feeSnap.exists ? Number(feeSnap.data().fee ?? 0) : Number(w.fee ?? u.order_fee ?? 0);
  return {
    status: u.verified === false ? 'Pending' : 'Active',
    accounts: sessions.length || Number(u.accounts_count || 0),
    orders: ordersSnap.docs?.length || Number(u.orders_count || 0),
    balance: Number(w.balance ?? u.balance ?? 0),
    orderFee,
    accessKey: u.access_key || generateDeterministicGbxKey(`tg_user:${uid}`),
    sessions
  };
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
      let depth = 0;
      let quote = null;
      let escape = false;
      let j = i;
      let end = -1;
      while (j < n) {
        const c = raw[j];
        if (escape) {
          escape = false;
        } else if (c === '\\' && quote) {
          escape = true;
        } else if (quote) {
          if (c === quote) quote = null;
        } else {
          if (c === '"' || c === "'" || c === '`') quote = c;
          else if (c === openCh) depth++;
          else if (c === closeCh) {
            depth--;
            if (depth === 0) { end = j; break; }
          }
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

async function sendStartWelcome(chatId, user) {
  const stats = await getUserStats(user.id);
  const text =
    `Welcome to GBX Swiggy Pro Bot\n` +
    `You can use mini web for orders.\n\n` +
    `Status: ${stats.status}\n` +
    `Total Accounts: ${stats.accounts}\n` +
    `Total Orders: ${stats.orders}\n` +
    `Balance: ₹${stats.balance.toFixed(2)}\n` +
    `Order Fee: ₹${stats.orderFee.toFixed(2)}`;
  await tgApi('sendMessage', { chat_id: chatId, text, reply_markup: buildMainMenuReplyMarkup() });
}

async function handleTelegramUpdate(update) {
  if (update.callback_query) {
    const q = update.callback_query;
    const user = q.from;
    const chatId = q.message?.chat?.id;
    const messageId = q.message?.message_id;
    if (q.data === 'verify_subs' && chatId) {
      const unjoined = await getUnjoinedChannels(user.id);
      if (unjoined.length) {
        await tgApi('answerCallbackQuery', {
          callback_query_id: q.id,
          text: 'Abhi sabhi channels/group join nahi hue hain.',
          show_alert: true
        });
        return;
      }
      await getOrCreateTelegramAccessKey(user.id, user.username || '');
      await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Verified!' });
      await sendStartWelcome(chatId, user);
      return;
    }

    if (chatId && Number(user.id) === ADMIN_CHAT_ID) {
      if (q.data === 'admin_back') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await sendAdminMenu(chatId, messageId);
        return;
      }
      if (q.data === 'admin_proxy_menu') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await sendProxyMenu(chatId, messageId);
        return;
      }
      if (q.data === 'admin_proxy_add') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'await_proxy_add' }, { merge: true }).catch(() => {});
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '➕ Proxy bhejein (ek ya multiple lines, `ip:port:user:pass` ya `http://...`). Save hote hi Firebase mein store hoga.',
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: 'admin_proxy_menu' }]] }
        });
        return;
      }
      if (q.data === 'admin_proxy_remove') {
        await db.collection('bot_users').doc(String(user.id)).set({ admin_state: 'await_proxy_remove' }, { merge: true }).catch(() => {});
        const pool = await getProxyPool();
        const listing = pool.length ? pool.map((p, i) => `${i + 1}. <code>${p}</code>`).join('\n') : 'Empty';
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `🗑️ Remove karne ke liye proxy number (e.g. <code>1</code>), exact proxy line, ya <code>ALL</code> bhejein:\n\n${listing}`,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: 'admin_proxy_menu' }]] }
        });
        return;
      }
      if (q.data === 'admin_user_list') {
        const snap = await db.collection('bot_users').limit(50).get().catch(() => ({ docs: [] }));
        const ids = snap.docs.map(d => d.id);
        await tgApi('answerCallbackQuery', { callback_query_id: q.id });
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `👥 Users (${ids.length}):\n${ids.join(', ') || 'None'}`,
          reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: 'admin_back' }]] }
        });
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
    const unjoined = await getUnjoinedChannels(user.id);
    if (unjoined.length) {
      const rows = unjoined.map(c => [{ text: c.name, url: c.url }]);
      rows.push([{ text: '✅ Joined / Verify', callback_data: 'verify_subs' }]);
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: 'Bot use karne ke liye pehle niche diye gaye channels/group join karein:',
        reply_markup: { inline_keyboard: rows }
      });
      return;
    }
    await getOrCreateTelegramAccessKey(user.id, user.username || '');
    await sendStartWelcome(chatId, user);
    return;
  }

  if (text === '/key') {
    const key = await getOrCreateTelegramAccessKey(user.id, user.username || '');
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Here Is Your Access Key\n<code>${key}</code>`,
      parse_mode: 'HTML'
    });
    return;
  }

  if (text === '/admin' && Number(user.id) === ADMIN_CHAT_ID) {
    await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
    await sendAdminMenu(chatId);
    return;
  }

  if (Number(user.id) === ADMIN_CHAT_ID && text) {
    const uSnap = await db.collection('bot_users').doc(String(user.id)).get().catch(() => null);
    const adminState = uSnap?.exists ? String(uSnap.data().admin_state || '') : '';
    if (adminState === 'await_proxy_add') {
      const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      const cur = await getProxyPool();
      const updated = await saveProxyPool([...cur, ...lines]);
      await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Proxies updated in Firebase! Total: <b>${updated.length}</b>`,
        parse_mode: 'HTML',
        reply_markup: buildProxyMenuMarkup()
      });
      return;
    }
    if (adminState === 'await_proxy_remove') {
      const cur = await getProxyPool();
      let next = cur;
      if (text.toUpperCase() === 'ALL') {
        next = [];
      } else if (/^\d+$/.test(text)) {
        const idx = Number(text) - 1;
        next = cur.filter((_, i) => i !== idx);
      } else {
        const norm = normalizeProxyLine(text);
        next = cur.filter(p => p !== norm && p !== text);
      }
      const updated = await saveProxyPool(next);
      await db.collection('bot_users').doc(String(user.id)).set({ admin_state: '' }, { merge: true }).catch(() => {});
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `🗑️ Proxy list updated in Firebase! Total: <b>${updated.length}</b>`,
        parse_mode: 'HTML',
        reply_markup: buildProxyMenuMarkup()
      });
      return;
    }
  }

  if (text === '💰 Wallet') {
    const stats = await getUserStats(user.id);
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `💰 Wallet\nBalance: ₹${stats.balance.toFixed(2)}\nOrder Fee: ₹${stats.orderFee.toFixed(2)}`
    });
    return;
  }

  if (text === '🛒 Buy Account') {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Account lene ke liye ${BUY_ACCOUNT_BOT} par jayein:`,
      reply_markup: { inline_keyboard: [[{ text: '🛒 Buy Account', url: `https://t.me/${BUY_ACCOUNT_BOT.replace('@', '')}` }]] }
    });
    return;
  }

  if (text === '📥 Bulk Login') {
    await db.collection('bot_users').doc(String(user.id)).set({ awaiting_bulk_login: true }, { merge: true });
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: '📥 Bulk Login: Koi bhi file (.js, .json, .txt, .zip) bhejein, usme se JSON sessions nikal kar save kar dunga.'
    });
    return;
  }

  if (text === '📤 Bulk Export') {
    const stats = await getUserStats(user.id);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', `📤 Bulk Export (${stats.sessions.length} sessions)`);
    form.append('document', new Blob([JSON.stringify(stats.sessions, null, 2)], { type: 'text/plain' }), `bulk_export_${user.id}.txt`);
    if (BOT_TOKEN) {
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, { method: 'POST', body: form }).catch(() => {});
    }
    return;
  }

  if (msg.document && BOT_TOKEN) {
    const uSnap = await db.collection('bot_users').doc(String(user.id)).get().catch(() => null);
    if (!uSnap?.exists || !uSnap.data().awaiting_bulk_login) return;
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
        ...s,
        mobile: mobile || s.mobile || '',
        ownerKey,
        telegramUserId: String(user.id),
        accessKey,
        device_model: s.device_model || device.device_model,
        device_id: s.device_id || device.device_id,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    }
    batch.set(db.collection('bot_users').doc(String(user.id)), {
      awaiting_bulk_login: false,
      accounts_count: sessions.length
    }, { merge: true });
    await batch.commit();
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
