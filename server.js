const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { admin, db } = require('./firebase-init');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = Number(process.env.PORT || 8080);
const ADMIN_CHAT_ID = 8053042225;
const BUY_ACCOUNT_BOT = '@gbx_cpn_bot';
const MINI_WEB_URL = String(process.env.MINI_WEB_URL || '').trim();
const BOT_TOKEN = String(process.env.BOT_TOKEN || '').trim();

const CHANNELS = {
  "-1003332858806": { name: "📢 GBX LOOT", url: "https://t.me/+6ByfGDRBKgsxMjZl" },
  "-1003630519339": { name: "📢 GBX EARN", url: "https://t.me/+OWrCoeF-JutmNjg1" },
  "-1003197501531": { name: "📢 GBX ZONE", url: "https://t.me/+f2mWfDs6EUIxYTBl" },
  "-1003862251237": { name: "💬 Join Group Chat (GC)", url: "https://t.me/+O_-kEF2f5f1kMjdl" }
};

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

function getKey(req) {
  return String(req.headers['x-user-key'] || 'default_guest').trim();
}

// ─── FIRESTORE API ROUTES ───
app.get('/api/maintenance', async (req, res) => {
  try {
    const snap = await db.collection('config').doc('maintenance').get();
    const maintenance = snap.exists ? Boolean(snap.data().maintenance) : false;
    res.json({ success: true, maintenance });
  } catch (e) {
    res.json({ success: true, maintenance: false });
  }
});

app.get('/api/me', async (req, res) => {
  const key = getKey(req);
  const snap = await db.collection('wallets').doc(key).get();
  const data = snap.exists ? snap.data() : { balance: 0, fee: 0, min_deposit: 9, is_owner: false };
  res.json({ success: true, ...data });
});

app.get('/api/auth/validate_key/:key', async (req, res) => {
  const key = String(req.params.key || '').trim().toUpperCase();
  const snap = await db.collection('access_keys').doc(key).get();
  if (snap.exists && snap.data().active !== false) {
    return res.json({ valid: true, access_key: key });
  }
  res.json({ valid: false });
});

app.post('/api/auth/validate_webapp', async (req, res) => {
  const initData = String(req.body?.init_data || '');
  const hash = crypto.createHash('sha256').update(initData || 'tg').digest('hex').slice(0, 12);
  const accessKey = `SWG-${hash.slice(0, 4).toUpperCase()}-${hash.slice(4, 8).toUpperCase()}-${hash.slice(8, 12).toUpperCase()}`;
  await db.collection('users').doc(accessKey).set({
    accessKey,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    channels: CHANNELS,
    adminChatId: ADMIN_CHAT_ID
  }, { merge: true });
  res.json({ valid: true, access_key: accessKey });
});

app.post('/api/auth/check_mobile', async (req, res) => {
  const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
  if (!mobile) return res.json({ success: false, registered: false });
  const snap = await db.collection('sessions').where('mobile', '==', mobile).limit(1).get();
  res.json({ success: true, registered: !snap.empty });
});

app.get('/api/profile/:mobile', async (req, res) => {
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  const snap = await db.collection('sessions').where('mobile', '==', mobile).limit(1).get();
  if (snap.empty) return res.json({ success: false, expired: true });
  res.json({ success: true, expired: false, profile: snap.docs[0].data() });
});

app.get('/api/sessions', async (req, res) => {
  const owner = getKey(req);
  const snap = await db.collection('sessions').where('ownerKey', '==', owner).get();
  const sessions = snap.docs.map(d => d.data());
  res.json({ success: true, sessions });
});

app.post('/api/auth/import_json', async (req, res) => {
  const ownerKey = getKey(req);
  const mobile = String(req.body?.mobile || req.body?.phone || '').replace(/\D/g, '').slice(-10);
  if (!mobile) return res.json({ success: false, error: 'mobile required' });
  const record = { ...req.body, mobile, ownerKey, updatedAt: new Date().toISOString() };
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).set(record, { merge: true });
  res.json({ success: true, mobile });
});

app.get('/api/addresses/:mobile', async (req, res) => {
  const ownerKey = getKey(req);
  const mobile = String(req.params.mobile || 'global');
  const snap = await db.collection('addresses').where('ownerKey', '==', ownerKey).get();
  const all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  const global_addresses = all.filter(a => a.is_global);
  const account_addresses = all.filter(a => !a.is_global && String(a.mobile || '') === mobile);
  res.json({ success: true, global_addresses, account_addresses, addresses: [...global_addresses, ...account_addresses] });
});

app.post('/api/addresses/add', async (req, res) => {
  const ownerKey = getKey(req);
  const docRef = await db.collection('addresses').add({
    ...req.body,
    ownerKey,
    is_global: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  res.json({ success: true, id: docRef.id });
});

app.delete('/api/addresses/delete', async (req, res) => {
  const addressId = String(req.body?.address_id || '').trim();
  if (!addressId) return res.json({ success: false, error: 'address_id required' });
  await db.collection('addresses').doc(addressId).delete().catch(() => {});
  res.json({ success: true, statusCode: 0 });
});

app.post('/api/accounts/remove_all', async (req, res) => {
  const ownerKey = getKey(req);
  const snap = await db.collection('sessions').where('ownerKey', '==', ownerKey).get();
  const batch = db.batch();
  snap.docs.forEach(d => batch.delete(d.ref));
  await batch.commit();
  res.json({ success: true });
});

app.delete('/api/accounts/:mobile', async (req, res) => {
  const ownerKey = getKey(req);
  const mobile = String(req.params.mobile || '').replace(/\D/g, '').slice(-10);
  await db.collection('sessions').doc(`${ownerKey}_${mobile}`).delete().catch(() => {});
  res.json({ success: true });
});

app.get('/api/cart/state', async (req, res) => {
  const ownerKey = getKey(req);
  const snap = await db.collection('carts').doc(ownerKey).get();
  const data = snap.exists ? snap.data() : {};
  res.json({ success: true, cart: data.cart || null, loc: data.loc || null });
});

app.put('/api/cart/state', async (req, res) => {
  const ownerKey = getKey(req);
  await db.collection('carts').doc(ownerKey).set({
    cart: req.body?.cart || null,
    loc: req.body?.loc || null,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  res.json({ success: true });
});

app.post('/api/paylog', async (req, res) => {
  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  if (events.length) {
    await db.collection('paylogs').add({
      ownerKey: getKey(req),
      events,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
  }
  res.json({ success: true });
});

app.get('/api/orders/:mobile', async (req, res) => {
  const ownerKey = getKey(req);
  const mobile = String(req.params.mobile || '');
  const snap = await db.collection('orders')
    .where('ownerKey', '==', ownerKey)
    .where('mobile', '==', mobile)
    .get();
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/orders_recent', async (req, res) => {
  const ownerKey = getKey(req);
  const snap = await db.collection('orders').where('ownerKey', '==', ownerKey).limit(50).get();
  res.json({ success: true, orders: snap.docs.map(d => d.data()) });
});

app.get('/api/offers/claimed', async (req, res) => {
  const ownerKey = getKey(req);
  const offer = String(req.query.offer || '');
  const snap = await db.collection('offer_claims')
    .where('ownerKey', '==', ownerKey)
    .where('offer', '==', offer)
    .get();
  res.json({ success: true, mobiles: snap.docs.map(d => String(d.data().mobile)) });
});

app.all('/api/*', async (req, res) => {
  await db.collection('api_audit').add({
    ownerKey: getKey(req),
    method: req.method,
    path: req.path,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
  res.json({ success: true, note: 'Firestore backend active.' });
});

// ─── TELEGRAM BOT (FORCE-SUB + /START MENU + BULK LOGIN/EXPORT IN SERVER.JS) ───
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

async function getUserStats(userId) {
  const uid = String(userId);
  const [userSnap, walletSnap, sessionsSnap, ordersSnap] = await Promise.all([
    db.collection('bot_users').doc(uid).get().catch(() => null),
    db.collection('wallets').doc(uid).get().catch(() => null),
    db.collection('sessions').where('telegramUserId', '==', uid).get().catch(() => ({ docs: [] })),
    db.collection('orders').where('telegramUserId', '==', uid).get().catch(() => ({ docs: [] })),
  ]);
  const u = userSnap?.exists ? userSnap.data() : {};
  const w = walletSnap?.exists ? walletSnap.data() : {};
  const sessions = sessionsSnap.docs.map(d => d.data());
  return {
    status: u.verified === false ? 'Pending' : 'Active',
    accounts: sessions.length || Number(u.accounts_count || 0),
    orders: ordersSnap.docs?.length || Number(u.orders_count || 0),
    balance: Number(w.balance ?? u.balance ?? 0),
    orderFee: Number(w.fee ?? u.order_fee ?? 0),
    sessions
  };
}

function extractJsonObjectsFromText(text) {
  const raw = String(text || '').replace(/^﻿/, '');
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
      await db.collection('bot_users').doc(String(user.id)).set({
        user_id: user.id,
        username: user.username || '',
        verified: true,
        admin_chat_id: ADMIN_CHAT_ID,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      await tgApi('answerCallbackQuery', { callback_query_id: q.id, text: 'Verified!' });
      await sendStartWelcome(chatId, user);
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
    await db.collection('bot_users').doc(String(user.id)).set({
      user_id: user.id,
      username: user.username || '',
      verified: true,
      admin_chat_id: ADMIN_CHAT_ID,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    await sendStartWelcome(chatId, user);
    return;
  }

  if (text === '/admin' && Number(user.id) === ADMIN_CHAT_ID) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Admin ID: ${ADMIN_CHAT_ID}\nChannels: ${JSON.stringify(CHANNELS, null, 2)}`
    });
    return;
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
    const content = Buffer.from(JSON.stringify(stats.sessions, null, 2), 'utf-8').toString('base64');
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
    const ownerKey = `tg_${user.id}`;
    const batch = db.batch();
    let count = 0;
    for (const s of sessions) {
      const mobile = String(s.mobile || s.phone || '').replace(/\D/g, '').slice(-10);
      const docId = mobile ? `${ownerKey}_${mobile}` : `${ownerKey}_${++count}`;
      batch.set(db.collection('sessions').doc(docId), {
        ...s,
        mobile: mobile || s.mobile || '',
        ownerKey,
        telegramUserId: String(user.id),
        updatedAt: new Date().toISOString()
      }, { merge: true });
    }
    batch.set(db.collection('bot_users').doc(String(user.id)), { awaiting_bulk_login: false }, { merge: true });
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
