const express = require('express');
const crypto = require('crypto');
const { admin, db } = require('./firebase_init');

const app = express();
app.use(express.json({ limit: '2mb' }));

const PORT = Number(process.env.PORT || 8080);
const ADMIN_CHAT_ID = 8053042225;

const CHANNELS = {
  "-1003332858806": { name: "📢 GBX LOOT", url: "https://t.me/+6ByfGDRBKgsxMjZl" },
  "-1003630519339": { name: "📢 GBX EARN", url: "https://t.me/+OWrCoeF-JutmNjg1" },
  "-1003197501531": { name: "📢 GBX ZONE", url: "https://t.me/+f2mWfDs6EUIxYTBl" },
  "-1003862251237": { name: "💬 Join Group Chat (GC)", url: "https://t.me/+O_-kEF2f5f1kMjdl" }
};

function getKey(req) {
  return String(req.headers['x-user-key'] || 'default_guest').trim();
}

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
  res.json({ success: true, note: 'Firestore backend stub active; connect Swiggy upstream here.' });
});

app.listen(PORT, () => {
  console.log(`GBX Swiggy Pro server listening on port ${PORT}`);
});
