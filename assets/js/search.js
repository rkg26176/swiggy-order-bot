/**
 * GBX Swiggy Pro — Restaurant search tab
 * location -> restaurant suggestions (restaurants only) -> menu -> cart with +/- steppers
 * Backend: /api/search/restaurants, /api/search/menu, /api/search/cart (see swiggy_search.har)
 */

const SR_LOC_KEY = 'swiggy_search_loc';
const SR_ADDR_KEY = 'swiggy_cart_addr';        // saved address picked in the cart (the only thing an order can use)
const SR_OWNER_KEY = 'swiggy_search_owner';    // account the saved search / cart / address belong to

const sr = {
    loc: null,            // search location { lat, lng, title, sub }: where restaurants / prices are looked up
    addr: null,           // cart delivery address { addressId, lat, lng, title, sub, addr }: chosen from saved addresses in the cart
    owner: '',
    query: '',
    seq: 0,               // guards against out-of-order responses
    timer: null,
    results: [],
    restaurant: null,     // restaurant currently open in the menu view
    metadata: '',
    categories: [],
    menuItems: {},        // id -> dish
    cart: { restaurant: null, lines: [], cartId: '', bill: null, message: '' },
    cartTimer: null,
    cartSeq: 0,
    cartEpoch: 0,         // bumped when the cart's Swiggy side is reset: an update-cart still out is then dropped
    syncP: null,          // the update-cart in flight (one at a time)
    trail: null,          // callers folded into the next update-cart: { p, res }
    addon: null,          // item being customised
};

const SR_PIN_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/></svg>';
const SR_NAV_PIN = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/></svg>';
const SR_MAP_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4 3 6.5v13.5l6-2.5 6 2.5 6-2.5V4l-6 2.5z"/><path d="M9 4v13.5"/><path d="M15 6.5v5"/><path d="M18.5 14.2c0 2.2-3 4.8-3 4.8s-3-2.6-3-4.8a3 3 0 0 1 6 0z" fill="currentColor" stroke="none"/><circle cx="15.5" cy="14.2" r="1" fill="var(--bg-card)" stroke="none"/></svg>';
const srLoader = text => `<div class="inline-loader"><span class="ring"></span><span class="il-text">${text}</span></div>`;
const srEsc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const srRs = paise => '₹' + (Math.round(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const srEl = id => document.getElementById(id);
const srJson = async (url, opts) => {
    const res = await fetch(url, opts);
    let data = {};
    try { data = await res.json(); } catch (e) { /* non-json */ }
    if (!res.ok && !data.error) data.error = data.detail || `Request failed (${res.status})`;
    if (data.is_expired || res.status === 401) data.is_expired = true;
    return data;
};

/* ── browser cache for the catalogue: restaurant search, menus, outlets, dish search, places ──
   Everything here is kept 15 minutes in this browser (memory + localStorage), so a repeated search or a
   reopened restaurant shows instantly with no server or proxy call. A cached answer is still re-checked
   quietly (at most once a minute per request, every 5 minutes for restaurant search and menus); the screen
   is redrawn only when the new answer differs.
   Cart, coupons, payment and addresses never go through this cache. */
const SR_CACHE_PREFIX = 'ssc1:';
const SR_CACHE_TTL = 15 * 60 * 1000;
const SR_CACHE_RECHECK = 60 * 1000;
const SR_CATALOGUE_RECHECK = 5 * 60 * 1000;   // restaurant search and menus: update-cart is the truth for price / stock
const SR_CACHE_MAX_ITEM = 400000;        // characters; a bigger answer stays in memory only
const SR_CACHE_CAP = 1500000;            // characters for all catalogue entries together: the cart / payment keys always fit
const SR_IDX_KEY = 'ssc1idx';            // key -> [at, ttl, size], so pruning never has to read the big entries
const srMem = new Map();
let srIdx = null;
const srRevalidating = new Set();
const srLL = p => p ? `${Number(p.lat).toFixed(4)},${Number(p.lng).toFixed(4)}` : '';

function srIdxLoad() {
    if (srIdx) return srIdx;
    try { srIdx = JSON.parse(localStorage.getItem(SR_IDX_KEY) || '{}') || {}; } catch (e) { srIdx = {}; }
    return srIdx;
}
function srIdxSave() { try { localStorage.setItem(SR_IDX_KEY, JSON.stringify(srIdxLoad())); } catch (e) { /* ignore */ } }

function srCacheDrop(key) {
    srMem.delete(key);
    try { localStorage.removeItem(SR_CACHE_PREFIX + key); } catch (e) { /* ignore */ }
    delete srIdxLoad()[key];
}

function srCacheGet(key) {
    let v = srMem.get(key);
    if (!v) {
        try { v = JSON.parse(localStorage.getItem(SR_CACHE_PREFIX + key) || 'null'); } catch (e) { v = null; }
        if (v) srMem.set(key, v);
    }
    if (v && Date.now() - v.at < v.ttl) return v;
    if (v) { srCacheDrop(key); srIdxSave(); }
    return null;
}

// Drop expired entries (and strays without an index row), then the oldest until `need` more fits under the cap.
function srCachePrune(need = 0) {
    const idx = srIdxLoad(), now = Date.now();
    for (const [k, r] of Object.entries(idx)) if (now - r[0] >= r[1]) srCacheDrop(k);
    try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (k && k.startsWith(SR_CACHE_PREFIX) && !(k.slice(SR_CACHE_PREFIX.length) in idx)) localStorage.removeItem(k);
        }
    } catch (e) { /* ignore */ }
    let total = Object.values(idx).reduce((t, r) => t + (r[2] || 0), 0);
    const oldest = Object.entries(idx).sort((a, b) => a[1][0] - b[1][0]);
    while (total + need > SR_CACHE_CAP && oldest.length) {
        const [k, r] = oldest.shift();
        total -= r[2] || 0;
        srCacheDrop(k);
    }
    srIdxSave();
}

function srCachePut(key, data, ttl = SR_CACHE_TTL) {
    const v = { at: Date.now(), ttl, data };
    srMem.set(key, v);
    if (srMem.size > 400) srMem.delete(srMem.keys().next().value);   // oldest first
    let raw;
    try { raw = JSON.stringify(v); } catch (e) { return; }
    if (raw.length > SR_CACHE_MAX_ITEM) return;
    delete srIdxLoad()[key];        // the old copy of this key is replaced below
    srCachePrune(raw.length);       // stays under the cap, so the cart / payment keys always have room
    try {
        localStorage.setItem(SR_CACHE_PREFIX + key, raw);
        srIdx[key] = [v.at, ttl, raw.length];
        srIdxSave();
    } catch (e) { /* storage full anyway: memory copy only */ }
}

// The cached answer at once if there is one (then a quiet re-check calls onFresh only when it changed),
// else a normal request whose good answer is cached. Failed / expired answers are never cached.
const srCacheOk = d => !!(d && d.success && !d.is_expired);
async function srCachedJson(key, url, opts, { ttl = SR_CACHE_TTL, onFresh = null, recheck = true, ok = srCacheOk, recheckMs = SR_CACHE_RECHECK } = {}) {
    const hit = srCacheGet(key);
    if (hit) {
        if (recheck && Date.now() - hit.at > recheckMs && !srRevalidating.has(key)) {
            srRevalidating.add(key);
            // the quiet re-check is not tied to the caller's request: a newer keystroke must not abort it
            const { signal, ...bg } = opts || {};
            srJson(url, bg).then(d => {
                if (!ok(d)) return;
                const changed = JSON.stringify(d) !== JSON.stringify(hit.data);
                srCachePut(key, d, ttl);
                if (changed && onFresh) onFresh(d);
            }).catch(() => { /* keep the cached answer */ }).finally(() => srRevalidating.delete(key));
        }
        return hit.data;
    }
    const d = await srJson(url, opts);
    if (ok(d)) srCachePut(key, d, ttl);
    return d;
}
setTimeout(() => { try { srCachePrune(); } catch (e) { /* ignore */ } }, 4000);   // drop expired entries once per load


// where the cart is priced: the chosen delivery address, else the spot the cart was built from, else the search location
// (same as Toing: after an account switch the cart still has its own spot, so it can be priced on the new account)
const srCartPoint = () => sr.addr || (sr.cart && sr.cart.lines && sr.cart.lines.length && sr.cart.loc) || sr.loc;

// switching account clears the old account's places (search location + cart address) and search;
// the cart's items stay, only its Swiggy side (cart id, bill, coupon) is redone on the new account
function srAccountChanged(mobile) {
    mobile = String(mobile || '');
    if (sr.owner && sr.owner !== mobile) {
        clearTimeout(sr.timer); clearTimeout(sr.cartTimer);
        sr.seq++; sr.cartSeq++;
        sr.addr = null;   // the search location (lat / lng) stays until the user changes it; only the account's own address goes
        sr.query = ''; sr.results = []; sr.restaurant = null; sr.metadata = ''; sr.categories = []; sr.menuItems = {}; sr._addrs = null; sr._places = null;
        localStorage.removeItem(SR_ADDR_KEY);
        // the cart's items, restaurant and its own location stay; only the Swiggy side is redone on the new account
        srRefreshServerCart();
        if (window.scOnCartReset) scOnCartReset();
        srUpdateCartBar();
        const q = srEl('srQuery') || document.querySelector('#view-search input[type="text"]');
        if (q) q.value = '';
        if (window.srBackToResults) { try { srBackToResults(); } catch (e) { /* menu view not open */ } }
        srRenderLoc();
        if (window.scRenderAddr) scRenderAddr();
        if (window.srRenderResults && state.activeTab === 'search') { try { srRenderResults(); } catch (e) { /* nothing to draw yet */ } }
    }
    sr.owner = mobile;
    localStorage.setItem(SR_OWNER_KEY, mobile);
}

/* ── init / tab hook ───────────────────────────────── */

(function srInit() {
    try { sr.loc = JSON.parse(localStorage.getItem(SR_LOC_KEY) || 'null'); } catch (e) { sr.loc = null; }
    try { sr.addr = JSON.parse(localStorage.getItem(SR_ADDR_KEY) || 'null'); } catch (e) { sr.addr = null; }
    sr.owner = localStorage.getItem(SR_OWNER_KEY) || '';
    // older versions kept the address inside the search location: the location stays, the address must be picked again
    if (sr.loc && sr.loc.addressId) { sr.loc = { ...sr.loc, addressId: '', addr: null }; localStorage.setItem(SR_LOC_KEY, JSON.stringify(sr.loc)); }
    try { const c = JSON.parse(localStorage.getItem('swiggy_search_cart') || 'null'); if (c && c.lines) sr.cart = c; } catch (e) { /* fresh cart */ }
    const orig = window.switchTab;
    window.switchTab = function (tabId, ...rest) {
        orig(tabId, ...rest);
        if (tabId === 'search') srOnShow();
        if (tabId !== 'search') srEl('srCartBar') && (srEl('srCartBar').style.display = 'none');
        else srUpdateCartBar();
    };
    document.addEventListener('DOMContentLoaded', () => { srRenderLoc(); if (state.activeTab === 'search') srOnShow(); });
})();

function srSyncLocBar() {
    const bar = srEl('srLocBar');
    if (!bar) return;
    const inMenu = srEl('srMenuView') && srEl('srMenuView').style.display !== 'none';
    bar.classList.toggle('sr-hide', inMenu || !!sr.query);
    // a restaurant page is full screen: no web header while it is open
    const header = document.querySelector('.app-header');
    if (header && state.activeTab === 'search') header.style.display = inMenu ? 'none' : 'flex';
}

function srOnShow() {
    const has = !!state.activeSession;
    srEl('srNoAccount').style.display = has ? 'none' : 'flex';
    srEl('srContent').style.display = has ? 'block' : 'none';
    if (!has) return;
    // the cart is never cleared automatically (account switch, refresh, order placed): only the user removes it
    srRestoreCart();   // once per page load: brings back the server copy when this browser has none
    srRenderLoc();
    if (!sr.loc) srOpenLocationSheet();
    else if (!sr.query) srRenderResults();
    srUpdateCartBar();
    srSyncLocBar();
}

/* ── location ──────────────────────────────────────── */

function srRenderLoc() {
    const t = srEl('srLocTitle'), s = srEl('srLocSub');
    if (!t) return;
    t.textContent = sr.loc ? sr.loc.title : 'Select your location';
    s.textContent = sr.loc ? sr.loc.sub : 'Tap to choose where to deliver';
}

function srSetLocation(loc, savedAddr) {
    const changed = !sr.loc || sr.loc.lat !== loc.lat || sr.loc.lng !== loc.lng;
    sr.loc = loc;
    localStorage.setItem(SR_LOC_KEY, JSON.stringify(loc));
    // the search decides the delivery spot: the searched spot (or the saved address picked here) is the cart's address.
    // Nothing is saved to the account here; that only happens when the order is placed (scEnsureAddrId in cart.js)
    if (changed || savedAddr) {
        sr.addr = savedAddr ? scAddrFromSaved(savedAddr) : scAddrFromSpot(loc);
        localStorage.setItem(SR_ADDR_KEY, JSON.stringify(sr.addr));
        if (typeof sc !== 'undefined') sc.autoKey = '';
        if (sr.cart.lines.length) {
            sr.cart.loc = { lat: loc.lat, lng: loc.lng, title: loc.title, sub: loc.sub };
            // new spot: priced again on the Cart tab, not from the search page
            if (state.activeTab === 'cart') { srSaveCart(); srSyncCart(); }
            else { Object.assign(sr.cart, { bill: null, billLines: [], message: '', error: '', dirty: true }); srSaveCart(); srUpdateCartBar(); }
        }
    }
    srRenderLoc();
    srCloseSheet(null, 'srLocSheet');
    if (window.scRenderAddr) scRenderAddr();
    if (changed && state.activeTab === 'search') {
        srBackToResults();
        if (sr.query.length >= 2) srRunSearch(sr.query);
        else srRenderResults();
    }
}

async function srOpenLocationSheet() {
    srEl('srLocSheet').classList.remove('hidden');
    const list = srEl('srLocList');
    const mob = String(state.activeMobile);
    // the cached list at once; a quiet re-check redraws the open sheet only when the list changed
    if (!addrCacheGet(mob)) list.innerHTML = srLoader('Loading your addresses');
    try {
        const data = await addrCached(mob, fresh => {
            if (!fresh.is_expired && String(state.activeMobile) === mob && !srEl('srLocSheet').classList.contains('hidden')) srDrawLocAddrs(list, fresh);
        });
        srDrawLocAddrs(list, data);
    } catch (e) {
        list.innerHTML = '<div class="sr-empty-line">Could not load saved addresses</div>';
    }
}

function srDrawLocAddrs(list, data) {
    const addrs = ((data && data.addresses) || []).filter(a => a.lat && a.lng);
    sr._addrs = addrs;
    if (!addrs.length) {
        list.innerHTML = '<div class="sr-empty-line"><i class="fa-solid fa-location-dot"></i> No saved addresses — use current location</div>';
        return;
    }
    list.innerHTML = addrs.map((a, i) => {
        const tag = String(a.annotation || a.address_type || a.label || 'Home');
        const tagClass = tag.toLowerCase() === 'home' ? 'home' : 'work';
        const name = a.receiver_name || a.name || '';
        const phone = a.receiver_mobile || a.phone || a.mobile || '';
        const text = a.display || a.formatted_address || a.address || a.house || '';
        const on = sr.loc && Math.abs(sr.loc.lat - a.lat) < 1e-6 && Math.abs(sr.loc.lng - a.lng) < 1e-6;
        return `<button type="button" class="sr-addr-row sr-saved ${on ? 'on' : ''}" style="animation-delay:${i * 30}ms" onclick="srPickAddress(${i})">
            <span class="sr-addr-ico pin">${SR_NAV_PIN}</span>
            <span class="sr-addr-body">
                <span class="sr-saved-top"><span class="addr-label ${tagClass}">${srEsc(tag)}</span>${a.is_global ? '' : '<span class="addr-acc-tag">Account address</span>'}</span>
                ${name ? `<span class="sr-saved-name">${srEsc(name)}${phone ? ` <em>| +91 ${srEsc(phone)}</em>` : ''}</span>` : ''}
                <small>${srEsc(text)}</small>
            </span>
            ${on ? '<i class="fa-solid fa-circle-check sr-addr-check"></i>' : ''}
        </button>`;
    }).join('');
}

function srPickAddress(i) {
    const a = (sr._addrs || [])[i];
    if (!a) return;
    const text = a.formatted_address || a.address || a.house || '';
    srSetLocation({
        lat: Number(a.lat), lng: Number(a.lng),
        title: (a.annotation || a.label || 'Saved address').toString(),
        sub: text.length > 60 ? text.slice(0, 60) + '…' : text,
    }, a);
}

async function srGeoDone(lat, lng) {
    let title = 'Current location', text = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
    try {
        const d = await srCachedJson(`rev|${srLL({ lat, lng })}`, `/api/location/reverse?lat=${lat}&lng=${lng}&mobile=${encodeURIComponent(state.activeMobile || '')}`,
            undefined, { ttl: 24 * 60 * 60 * 1000, recheck: false,
                         ok: x => srCacheOk(x) && !!(x.location && (x.location.address || x.location.formatted_address)) });
        const l = d.location || {};
        const full = l.address || l.formatted_address || '';
        if (full) { title = l.area || l.city || full.split(',')[0] || title; text = full.length > 60 ? full.slice(0, 60) + '…' : full; }
    } catch (e) { /* keep coordinates */ }
    srEl('srGpsSub').textContent = 'Using GPS';
    srSetLocation({ lat, lng, title, sub: text, full: text });
}

function srGeoFail(msg) {
    srEl('srGpsSub').textContent = 'Using GPS';
    showToast(msg, true, 3500);
    srEl('srPlaceQuery').focus();
}

function srUseCurrentLocation() {
    srEl('srGpsSub').textContent = 'Locating you…';
    const tg = window.Telegram && window.Telegram.WebApp;
    const lm = tg && tg.LocationManager;
    // Telegram's own location API — only used when the browser GPS call fails
    const telegramGeo = fallbackMsg => {
        if (!(lm && lm.init)) { srGeoFail(fallbackMsg); return; }
        lm.init(() => {
            if (!lm.isInited || !lm.isLocationAvailable) { srGeoFail(fallbackMsg); return; }
            lm.getLocation(loc => {
                if (loc) srGeoDone(loc.latitude, loc.longitude);
                else srGeoFail('Allow location access for this app in Telegram settings, or search your area above');
            });
        });
    };
    if (!navigator.geolocation) { telegramGeo('GPS not available here — search your area above'); return; }
    // same call the Add-address map uses (that one works in the mini app)
    navigator.geolocation.getCurrentPosition(
        pos => srGeoDone(pos.coords.latitude, pos.coords.longitude),
        err => telegramGeo(err.code === 1
            ? 'Location permission denied — allow it in settings, or search your area above'
            : 'Could not get your GPS position — search your area above'),
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
}

/* place search — same calls as the Swiggy app (swiggy_location.har):
   maps.swiggy.com/place/autocomplete (biased to a nearby point) -> address/recommend?place_id */

let srPlaceTimer = null, srPlaceSeq = 0;

function srBiasPoint() {
    if (sr.loc) return sr.loc;
    const a = (sr._addrs || [])[0];
    return a ? { lat: Number(a.lat), lng: Number(a.lng) } : null;
}

function srPlaceIcon(types = []) {
    if (types.includes('food') || types.includes('restaurant')) return 'fa-utensils';
    if (types.includes('lodging')) return 'fa-hotel';
    if (types.includes('establishment')) return 'fa-building';
    if (types.includes('route')) return 'fa-road';
    return 'fa-map-pin';
}

function srClearPlace() {
    const inp = srEl('srPlaceQuery');
    inp.value = '';
    srOnPlaceQuery('');
    inp.focus();
}

function srOnPlaceQuery(v) {
    const q = v.trim();
    srEl('srPlaceClear').style.display = v ? 'grid' : 'none';
    clearTimeout(srPlaceTimer);
    srEl('srLocDefault').style.display = q ? 'none' : 'block';
    const box = srEl('srPlaceResults');
    if (q.length < 3) { box.innerHTML = ''; srPlaceSeq++; return; }
    box.innerHTML = srLoader('Finding places');
    srPlaceTimer = setTimeout(async () => {
        const my = ++srPlaceSeq;
        const bias = srBiasPoint();
        const url = `/api/location/autocomplete?query=${encodeURIComponent(q)}&mobile=${encodeURIComponent(state.activeMobile || '')}` +
            (bias ? `&lat=${bias.lat}&lng=${bias.lng}` : '');
        const d = await srCachedJson(`ac|${q.toLowerCase()}|${srLL(bias)}`, url, undefined,
            { recheck: false, ok: x => srCacheOk(x) && (x.results || []).length > 0 }).catch(() => ({}));
        if (my !== srPlaceSeq) return;
        sr._places = d.results || [];
        box.innerHTML = sr._places.length ? sr._places.map((p, i) => `
            <button type="button" class="sr-addr-row" style="animation-delay:${i * 30}ms" onclick="srPickPlace(${i})">
                <span class="sr-addr-ico pin">${SR_PIN_SVG}</span>
                <span class="sr-addr-body"><b>${srHighlight(p.main_text || p.description || '', q)}</b><small>${srEsc(p.secondary_text || p.description)}</small></span>
                <i class="fa-solid fa-arrow-right sr-brand-go"></i>
            </button>`).join('') : srMsg('fa-map-location-dot', 'No places found', 'Try a nearby landmark, area or street');
    }, 300);
}

async function srPickPlace(i) {
    const p = (sr._places || [])[i];
    if (!p) return;
    const box = srEl('srPlaceResults');
    const row = box.querySelectorAll('.sr-addr-row')[i];
    if (row) row.classList.add('loading');
    let lat = Number(p.lat), lng = Number(p.lng), full = p.description || p.main_text || '', area = '';
    if (!(lat && lng)) {
        const d = await srCachedJson(`place|${p.place_id || ''}`, `/api/location/place?place_id=${encodeURIComponent(p.place_id || '')}&mobile=${encodeURIComponent(state.activeMobile || '')}`,
            undefined, { ttl: 24 * 60 * 60 * 1000, recheck: false }).catch(() => ({}));
        if (row) row.classList.remove('loading');
        if (!d.success || !d.details || !d.details.lat) { showToast('Could not load that place', true); return; }
        lat = Number(d.details.lat); lng = Number(d.details.lng); full = d.details.address || full; area = d.details.area || '';
    }
    srEl('srPlaceQuery').value = '';
    srEl('srPlaceClear').style.display = 'none';
    box.innerHTML = '';
    srEl('srLocDefault').style.display = 'block';
    srSetLocation({ lat, lng, title: p.main_text || area || full.split(',')[0], sub: full.length > 60 ? full.slice(0, 60) + '…' : full, full });
}

function srCloseSheet(e, id) {
    if (e && e.target !== e.currentTarget) return;
    srEl(id).classList.add('hidden');
}

/* ── restaurant suggestions ────────────────────────── */

function srOnQuery(v) {
    const prev = sr.query;
    sr.query = v.trim();
    srEl('srClearBtn').style.display = v ? 'grid' : 'none';
    srSyncLocBar();
    if (sr.query === prev && sr.query.length >= 2 && sr.searchCtl) return;   // only a space added: that search is already out
    clearTimeout(sr.timer);
    sr.seq++;   // an answer for the older text is not drawn any more
    if (sr.query.length < 2) { sr.results = []; srRenderResults(); return; }
    // searched before: drawn at the keystroke (and re-checked at once). Else what a shorter search already found,
    // narrowed to this text, until Swiggy answers after a short typing pause (each search is many proxy calls)
    const hit = sr.loc && srCacheGet(srRestKey(sr.query));
    const cached = !!(hit && hit.data && hit.data.success);
    if (cached) { sr.results = hit.data.restaurants || []; srRenderResults(); }
    else {
        const pre = sr.loc ? srPrefixHit(sr.query) : null, ql = sr.query.toLowerCase();
        const near = pre ? pre.filter(r => String(r.name || '').toLowerCase().includes(ql)) : [];
        if (near.length) { sr.results = near; srRenderResults(); }
        else srEl('srResults').innerHTML = '<div class="sr-skel"></div><div class="sr-skel"></div><div class="sr-skel"></div>';
    }
    sr.timer = setTimeout(() => srRunSearch(sr.query), cached ? 0 : 320);
}

// the cached results of the longest shorter search ("pizz" while typing "pizza"), or null
function srPrefixHit(q) {
    q = q.toLowerCase();
    for (let n = q.length - 1; n >= 2; n--) {
        const h = srCacheGet(srRestKey(q.slice(0, n)));
        if (h && h.data && h.data.success) return h.data.restaurants || [];
    }
    return null;
}

function srClearQuery() {
    srEl('srQuery').value = '';
    srOnQuery('');
    srEl('srQuery').focus();
}

function srQuick(q) {
    srEl('srQuery').value = q;
    srOnQuery(q);
}

const srRestKey = q => `rest|${String(q).trim().toLowerCase()}|${srLL(sr.loc)}`;

async function srRunSearch(q) {
    if (!sr.loc) { srOpenLocationSheet(); return; }
    const my = ++sr.seq;
    // a newer search replaces the one still loading (its answer would be dropped anyway)
    if (sr.searchCtl) sr.searchCtl.abort();
    const ctl = sr.searchCtl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);   // our own signal turns the fetch wrapper's time limit off
    let d;
    try {
        d = await srCachedJson(srRestKey(q),
            `/api/search/restaurants?mobile=${encodeURIComponent(state.activeMobile)}&q=${encodeURIComponent(q)}&lat=${sr.loc.lat}&lng=${sr.loc.lng}`,
            { signal: ctl.signal }, { recheckMs: SR_CATALOGUE_RECHECK, onFresh: fresh => {   // a quiet re-check found new results: redraw if this search is still on screen
                if (my === sr.seq && sr.query === q && srEl('srMenuView').style.display !== 'block') { sr.results = fresh.restaurants || []; srRenderResults(); }
            } });
    } catch (e) {
        d = { error: e && e.name === 'AbortError' ? 'Swiggy took too long to answer' : 'Network error' };
    } finally {
        clearTimeout(timer);
        if (sr.searchCtl === ctl) sr.searchCtl = null;
    }
    if (my !== sr.seq) return;   // replaced by a newer search (aborted or not): nothing to draw
    if (d.is_expired) { srEl('srResults').innerHTML = srMsg('fa-user-lock', 'Session expired', 'Login again with this number'); return; }
    if (!d.success) { srEl('srResults').innerHTML = srMsg('fa-triangle-exclamation', 'Search failed', d.error || 'Try again'); return; }
    sr.results = d.restaurants || [];
    srRenderResults();
}


const SR_BRANDS = ["Domino's", 'KFC', "McDonald's", 'Pizza Hut', 'Burger King', 'Subway', 'Wow! Momo', 'Haldiram'];

// idle state — same empty-state card the other tabs use (blinkit_bot style) + restaurant chips
function srHomeHtml() {
    return `
        <div class="full-page-empty compact">
            <div class="fpe-ring">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l1.5-5h15L21 9"/><path d="M3 9h18v1a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0z"/><path d="M5 12.5V20h14v-7.5"/><path d="M10 20v-4h4v4"/></svg>
            </div>
            <div class="fpe-title">Search Restaurants</div>
            <div class="fpe-sub">Type a restaurant name to see its menu and add dishes to your cart</div>
        </div>
        <div class="sr-quick-label">Popular restaurants</div>
        <div class="sr-quick">${SR_BRANDS.map(q => `<button type="button" class="sr-quick-chip" onclick="srQuick(this.dataset.q)" data-q="${srEsc(q)}">${srEsc(q)}</button>`).join('')}</div>`;
}

function srMsg(icon, title, sub) {
    return `<div class="sr-msg"><div class="sr-msg-ico"><i class="fa-solid ${icon}"></i></div><div class="sr-msg-title">${srEsc(title)}</div><div class="sr-msg-sub">${srEsc(sub)}</div></div>`;
}

function srHighlight(name, q) {
    const i = name.toLowerCase().indexOf(q.toLowerCase());
    if (i < 0 || !q) return srEsc(name);
    return srEsc(name.slice(0, i)) + '<mark>' + srEsc(name.slice(i, i + q.length)) + '</mark>' + srEsc(name.slice(i + q.length));
}

function srStatusPill(a, cls = 'sr-rcard-status') {
    if (!a || a.opened === null || a.opened === undefined || !a.text) return '';
    const st = a.opened === false ? 'closed' : a.closing_soon ? 'soon' : 'open';
    return `<span class="${cls} ${st}"><span class="sr-status-dot"></span>${srEsc(a.text)}${a.sub ? `<em>${srEsc(a.sub)}</em>` : ''}</span>`;
}

function srResultCard(r, i, click = `srOpenRestaurant(${i})`) {
    const a = r.availability || {};
    const closed = a.opened === false;
    const place = [r.area, r.distance].filter(Boolean).map(srEsc).join('<span class="sr-dot"></span>');
    let status = '';
    if (closed) status = `<span class="sr-rc-state closed"><i class="fa-solid fa-moon"></i>${srEsc(a.sub || 'Closed now')}</span>`;
    return `<button type="button" class="sr-rc ${closed ? 'closed' : ''}" style="animation-delay:${Math.min(i, 10) * 45}ms" onclick="${click}">
        <span class="sr-rc-img">
            ${r.image ? `<img src="${srEsc(r.image)}" loading="lazy" alt="" onerror="this.remove()">` : ''}
            <i class="fa-solid fa-store"></i>
            ${closed ? '<span class="sr-rc-closed">CLOSED</span>' : ''}
        </span>
        <span class="sr-rc-body">
            <span class="sr-rc-name">${srHighlight(r.name, sr.query)}</span>
            <span class="sr-rc-meta">
                ${r.rating ? `<span class="sr-rc-rating"><i class="fa-solid fa-star"></i>${srEsc(r.rating)}</span>` : ''}
                ${r.ratings_count ? `<span class="sr-muted">${srEsc(r.ratings_count)} ratings</span>` : ''}
                ${r.sla && !closed ? `<span class="sr-rc-time"><i class="fa-regular fa-clock"></i>${srEsc(r.sla.toLowerCase())}</span>` : ''}
            </span>
            ${(r.cuisines || []).length ? `<span class="sr-rc-line">${srEsc(r.cuisines.slice(0, 3).join(', '))}</span>` : ''}
            ${place ? `<span class="sr-rc-line"><i class="fa-solid fa-location-dot"></i>${place}</span>` : ''}
            ${status}
        </span>
        <span class="sr-rc-go"><i class="fa-solid fa-chevron-right"></i></span>
    </button>`;
}

function srRenderResults() {
    const box = srEl('srResults');
    if (sr.query.length < 2) { box.innerHTML = srHomeHtml(); return; }
    if (!sr.results.length) { box.innerHTML = srMsg('fa-store-slash', 'No restaurants found', `Nothing matches “${sr.query}” here`); return; }
    const open = sr.results.filter(r => r.availability && r.availability.opened !== false).length;
    box.innerHTML = `<div class="sr-count"><b>${sr.results.length}</b>&nbsp;restaurant${sr.results.length > 1 ? 's' : ''}<span class="sr-count-open"><span class="sr-status-dot"></span>${open} open now</span></div>` +
        sr.results.map((r, i) => srResultCard(r, i)).join('');
}

/* ── search inside the restaurant (Swiggy's menu/search, as you type) ─────── */

function srMsReset() {
    if (sr.ms) clearTimeout(sr.ms.timer);
    // pending: a Swiggy search is armed or out (the "Searching…" / skeleton state); srv: its last list { q, veg, items }
    sr.ms = { q: '', seq: (sr.ms && sr.ms.seq) || 0, timer: null, items: null, loading: false, pending: false, srv: null, cat: '' };
    const inp = srEl('srMsInput');
    if (inp) inp.value = '';
    srMsShowClear();
    srMsHideSugg();
}

function srMsShowClear() { const b = srEl('srMsClear'); if (b) b.style.display = sr.ms && sr.ms.q ? '' : 'none'; }

// what the loaded menu already has: instant results while Swiggy answers
function srMsLocal(q) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    sr.categories.forEach(c => c.items.forEach(it => {
        const name = it.name.toLowerCase(), cat = (c.name || '').toLowerCase();
        const nameWords = name.split(/[^a-z0-9]+/);
        let score = 0;
        if (name.startsWith(words.join(' '))) score += 4;
        words.forEach(w => {
            if (nameWords.some(x => x.startsWith(w))) score += 2;
            else if (name.includes(w)) score += 1;
            else if (cat.includes(w)) score += 0.5;
            else score -= 10;
        });
        if (score > 0) out.push({ it, score });
    }));
    return out.sort((a, b) => b.score - a.score).map(x => x.it);
}

function srMsMark(text, q) {
    const s = srEsc(text);
    const w = q.trim().split(/\s+/).filter(x => x.length > 0).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return w.length ? s.replace(new RegExp(`(${w.join('|')})`, 'ig'), '<mark>$1</mark>') : s;
}

// Swiggy's dish search only when the loaded menu finds little: 3+ letters and fewer than 4 dishes here.
// (Its search knows synonyms, e.g. "coke" -> Coca Cola; everything else the menu already has.)
function srMsNeedsServer(q) {
    if (!q || q.length < 3) return false;
    const veg = srEl('srVegOnly').checked;
    return srMsLocal(q).filter(it => !veg || it.is_veg).length < 4;
}

function srMsInput(v) {
    sr.ms.q = v.trim();
    sr.ms.cat = '';
    srMsShowClear();
    clearTimeout(sr.ms.timer);
    sr.ms.seq++; sr.ms.loading = false;   // an answer for the old text is dropped
    sr.ms.items = null;
    sr.ms.pending = srMsNeedsServer(sr.ms.q);
    if (sr.ms.pending) sr.ms.timer = setTimeout(srMsFetch, 450);
    srMsSuggest();
    srRenderMenu();
}

// also run by the veg switch (index.html), which clears sr.ms.items first
async function srMsFetch() {
    const q = sr.ms.q;
    clearTimeout(sr.ms.timer);
    const veg = srEl('srVegOnly').checked;
    // a list Swiggy gave for this text without the veg filter already holds the veg dishes: filtered here
    const srv = sr.ms.srv;
    const covered = !!(srv && srv.q === q && (srv.veg === veg || !srv.veg));
    if (covered && !sr.ms.cat) sr.ms.items = srv.items;
    if (!q || sr.ms.cat || covered || !srMsNeedsServer(q)) {
        sr.ms.seq++; sr.ms.pending = false; sr.ms.loading = false;   // one still out is not needed any more
        srMsSuggest();
        srRenderMenu();
        return;
    }
    const my = ++sr.ms.seq;
    sr.ms.loading = true; sr.ms.pending = true;
    const d = await srCachedJson(`ms|${sr.restaurant.id}|${q.toLowerCase()}|${veg ? 1 : 0}|${srLL(sr.loc)}`, '/api/search/menu_search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: state.activeMobile, restaurant_id: sr.restaurant.id, query: q, veg,
                               lat: sr.loc.lat, lng: sr.loc.lng }),
    }, { recheck: false }).catch(() => ({}));
    if (my !== sr.ms.seq || q !== sr.ms.q) return;   // typed again meanwhile (that reset the flags)
    sr.ms.loading = false; sr.ms.pending = false;
    if (d.success) {
        // reuse the menu's item objects so ADD / +/- stay in sync with the menu
        sr.ms.items = (d.items || []).map(it => sr.menuItems[it.id] || (sr.menuItems[it.id] = it));
        sr.ms.srv = { q, veg, items: sr.ms.items };
    }
    srMsSuggest();
    srRenderMenu();
}

function srMsResults() {
    if (sr.ms.cat) return (sr.categories.find(c => c.name === sr.ms.cat) || { items: [] }).items;
    const local = srMsLocal(sr.ms.q);
    if (!sr.ms.items) return local;
    // Swiggy's order first, then anything only the local match found
    const ids = new Set(sr.ms.items.map(i => i.id));
    return [...sr.ms.items, ...local.filter(i => !ids.has(i.id))];
}

function srMsFocus() {
    srMsSuggest();
}

function srMsHideSugg() { const s = srEl('srMsSugg'); if (s) { s.innerHTML = ''; s.classList.remove('open'); } }

function srMsBlur() { setTimeout(srMsHideSugg, 180); }   // let a tap on a suggestion land first

// the dropdown: dishes + matching categories while typing, category chips when empty
function srMsSuggest() {
    const box = srEl('srMsSugg');
    if (!box || document.activeElement !== srEl('srMsInput')) return;
    const q = sr.ms.q;
    let html = '';
    if (!q) {
        const cats = sr.categories.filter(c => c.items.length).slice(0, 10);
        if (cats.length) html = `<div class="sr-ms-sh">Explore this menu</div><div class="sr-ms-chips">${cats.map(c =>
            `<button type="button" class="sr-ms-chip" onmousedown="event.preventDefault()" onclick="srMsCategory('${srEsc(c.name).replace(/'/g, "\\'")}')">${srEsc(c.name)}<em>${c.items.length}</em></button>`).join('')}</div>`;
    } else {
        const veg = srEl('srVegOnly').checked;
        const dishes = srMsResults().filter(it => !veg || it.is_veg).slice(0, 6);
        const lq = q.toLowerCase();
        const cats = sr.categories.filter(c => c.name.toLowerCase().includes(lq)).slice(0, 2);
        html = dishes.map(it => `<button type="button" class="sr-ms-row" onmousedown="event.preventDefault()" onclick="srMsPick('${srEsc(it.id)}')">
                <span class="sr-diet ${it.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
                <span class="sr-ms-row-t"><b>${srMsMark(it.name, q)}</b><small>${srEsc(it.category || '')}</small></span>
                <span class="sr-ms-row-p">${srRs(it.final_price || it.price)}</span>
                ${it.image ? `<img src="${srEsc(it.image)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
            </button>`).join('')
            + cats.map(c => `<button type="button" class="sr-ms-row cat" onmousedown="event.preventDefault()" onclick="srMsCategory('${srEsc(c.name).replace(/'/g, "\\'")}')">
                <span class="sr-ms-cat-ico"><i class="fa-solid fa-layer-group"></i></span>
                <span class="sr-ms-row-t"><b>See all in ${srMsMark(c.name, q)}</b><small>${c.items.length} items</small></span>
                <i class="fa-solid fa-chevron-right sr-ms-go"></i></button>`).join('');
        if (!html) html = sr.ms.loading || sr.ms.pending
            ? `<div class="sr-ms-none"><i class="fa-solid fa-spinner fa-spin"></i> Searching…</div>`
            : `<div class="sr-ms-none">No dishes match "${srEsc(q)}"</div>`;
    }
    box.innerHTML = html;
    box.classList.toggle('open', !!html);
}

function srMsPick(id) {
    const it = sr.menuItems[id];
    if (!it) return;
    const inp = srEl('srMsInput');
    inp.value = it.name;
    inp.blur();
    srMsInput(it.name);
    srMsHideSugg();
}

function srMsCategory(name) {
    const inp = srEl('srMsInput');
    inp.value = name;
    inp.blur();
    clearTimeout(sr.ms.timer);
    sr.ms.seq++; sr.ms.pending = false; sr.ms.loading = false;
    sr.ms.q = name; sr.ms.cat = name; sr.ms.items = null;
    srMsShowClear();
    srMsHideSugg();
    srRenderMenu();
}

function srMsClear() {
    srMsReset();
    srRenderMenu();
    srEl('srMsInput').focus();
}

// price low -> high toggle (menu + dish search)
function srPriceOf(it) { return Number(it.final_price || it.price) || 0; }
function srSortItems(items) {
    if (!sr.sortLow) return items;
    return items.slice().sort((a, b) => srPriceOf(a) - srPriceOf(b));
}
function srToggleSortLow() {
    sr.sortLow = !sr.sortLow;
    const b = srEl('srSortLow');
    if (b) b.classList.toggle('on', !!sr.sortLow);
    srRenderMenu();
}

function srMsResultsHtml() {
    const veg = srEl('srVegOnly').checked;
    const items = srSortItems(srMsResults().filter(it => !veg || it.is_veg));
    const label = sr.ms.cat ? `in <b>${srEsc(sr.ms.cat)}</b>` : `for <b>"${srEsc(sr.ms.q)}"</b>`;
    const busy = !sr.ms.cat && !!(sr.ms.pending || sr.ms.loading);
    if (!items.length) {
        return busy ? '<div class="sr-skel"></div><div class="sr-skel"></div>'
            : srMsg('fa-magnifying-glass', 'No dishes found', `Nothing ${sr.ms.cat ? 'in' : 'matches'} "${sr.ms.q}"${veg ? ' (veg only)' : ''} in this menu`);
    }
    return `<div class="sr-ms-count">${items.length} result${items.length > 1 ? 's' : ''} ${label}${busy ? '<i class="fa-solid fa-spinner fa-spin"></i>' : ''}</div>
        <div class="sr-ms-results">${items.map(srDishHtml).join('')}</div>`;
}

/* ── menu ──────────────────────────────────────────── */

function srBackToResults() {
    srEl('srMenuView').style.display = 'none';
    srEl('srSearchView').style.display = 'block';
    srSyncLocBar();
}

function srOpenRestaurant(i) { srOpenRest(sr.results[i]); }

async function srOpenRest(r) {
    if (!r) return;
    srEl('srSearchView').style.display = 'none';
    srEl('srMenuView').style.display = 'block';
    srSyncLocBar();
    srEl('srMenuTopTitle').textContent = '';
    srMsReset();
    sr.outlets = [];
    srEl('srMenuSearch').style.display = 'none';   // the dish search only makes sense once the menu is here
    srEl('srMenuHeader').innerHTML = '<div class="sr-skel tall"></div>';
    srEl('srMenuList').innerHTML = '<div class="sr-skel"></div><div class="sr-skel"></div><div class="sr-skel"></div><div class="sr-skel"></div>';
    window.scrollTo({ top: 0 });

    const myMenu = sr.menuSeq = (sr.menuSeq || 0) + 1;   // a slower answer for a restaurant already left is ignored
    const d = await srCachedJson(`menu|${r.id}|${srLL(sr.loc)}`, '/api/search/menu', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: state.activeMobile, restaurant_id: r.id, query: sr.query || r.name, metadata: r.metadata || '', lat: sr.loc.lat, lng: sr.loc.lng }),
    }, { recheckMs: SR_CATALOGUE_RECHECK, onFresh: fresh => {   // a quiet re-check found a changed menu: redraw it if this restaurant is still open
        if (myMenu !== sr.menuSeq || !sr.restaurant || String(sr.restaurant.id) !== String(r.id)) return;
        const y = window.scrollY;
        srApplyMenu(r, fresh, false);
        window.scrollTo({ top: y });
    } }).catch(() => ({ error: 'Network error' }));
    if (myMenu !== sr.menuSeq) return;
    if (!d.success) {
        srEl('srMenuHeader').innerHTML = '';
        srEl('srMenuList').innerHTML = srMsg('fa-triangle-exclamation', d.is_expired ? 'Session expired' : 'Menu unavailable', d.error || 'Try again');
        return;
    }
    srApplyMenu(r, d, true);
}

// draw a menu answer (first load, or a changed one from the quiet re-check)
function srApplyMenu(r, d, first) {
    sr.restaurant = { ...r, ...d.restaurant, id: r.id, parent_id: d.restaurant.parent_id || r.parent_id, name: d.restaurant.name || r.name };
    sr.categories = d.categories || [];
    sr.menuItems = {};
    sr.categories.forEach(c => c.items.forEach(it => { sr.menuItems[it.id] = it; }));
    srEl('srMenuTopTitle').textContent = sr.restaurant.name;
    srEl('srMenuSearch').style.display = '';
    srRenderMenuHeader();
    srRenderMenu();
    if (first) srLoadOutlets(r.id);
}

/* ── other outlets of the same brand (outlet.har: MENU_MULTI_OUTLET) ─────── */

async function srLoadOutlets(id) {
    const d = await srCachedJson(`outlets|${id}|${srLL(sr.loc)}`, '/api/search/outlets', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: state.activeMobile, restaurant_id: id, lat: sr.loc.lat, lng: sr.loc.lng }),
    }, { recheck: false }).catch(() => ({}));
    if (!sr.restaurant || String(sr.restaurant.id) !== String(id)) return;   // switched away meanwhile
    sr.outlets = d.success ? (d.outlets || []) : [];
    if (sr.outlets.length) srRenderMenuHeader();
}

function srOpenOutletSheet() {
    if (!sr.outlets || !sr.outlets.length) return;
    const cur = sr.restaurant;
    srEl('srOutletCurrent').innerHTML = `<i class="fa-solid fa-circle-check"></i> Now viewing <b>${srEsc([cur.area, cur.distance].filter(Boolean).join(' · ') || cur.name)}</b>`;
    srEl('srOutletList').innerHTML = sr.outlets.map((o, i) => srResultCard(o, i, `srPickOutlet(${i})`)).join('');
    srEl('srOutletSheet').classList.remove('hidden');
}

function srPickOutlet(i) {
    const o = (sr.outlets || [])[i];
    if (!o) return;
    srCloseSheet(null, 'srOutletSheet');
    srOpenRest({ ...o, metadata: '' });
}

function srIsClosed() { return !!(sr.restaurant && sr.restaurant.availability && sr.restaurant.availability.opened === false); }

function srRenderMenuHeader() {
    const r = sr.restaurant;
    const a = r.availability || {};
    const closed = a.opened === false;
    const cover = r.cover || r.image;
    const outlet = [r.area, r.city].filter(Boolean).join(', ');
    const m = (r.sla || '').toLowerCase().match(/^([\d\s\-–]+)\s*(.*)$/);
    const etaNum = m ? m[1].trim() : '';
    const etaUnit = m ? (m[2] || 'mins') : '';
    srEl('srMenuHeader').innerHTML = `
        <div class="sr-rh ${closed ? 'closed' : ''}">
            ${cover ? `<img class="sr-rh-bg" src="${srEsc(cover)}" alt="" onerror="this.remove()">` : ''}
            <div class="sr-rh-shade"></div>
            <div class="sr-rh-content">
                <div class="sr-rh-top">
                    <div class="sr-rh-name">${srEsc(r.name)}</div>
                    ${r.rating ? `<span class="sr-rh-rating"><i class="fa-solid fa-star"></i>${srEsc(r.rating)}${r.ratings_count ? `<small>${srEsc(r.ratings_count.replace(/\s*ratings?/i, ''))}</small>` : ''}</span>` : ''}
                </div>
                <div class="sr-rh-info">
                    ${(sr.outlets || []).length ? `<button type="button" class="sr-rh-cell grow sr-rh-outlet" onclick="srOpenOutletSheet()">
                        <span class="sr-rh-ico"><i class="fa-solid fa-store"></i></span>
                        <span class="sr-rh-txt"><small>Outlet · ${sr.outlets.length} more</small><b>${srEsc(outlet || '—')} <i class="fa-solid fa-chevron-down"></i></b></span>
                    </button>` : `<div class="sr-rh-cell grow">
                        <span class="sr-rh-ico"><i class="fa-solid fa-store"></i></span>
                        <span class="sr-rh-txt"><small>Outlet</small><b>${srEsc(outlet || '—')}</b></span>
                    </div>`}
                    ${etaNum ? `<div class="sr-rh-sep"></div>
                    <div class="sr-rh-cell">
                        <span class="sr-rh-txt right"><small>${srEsc(r.distance || 'Delivery')}</small><b>${srEsc(etaNum)} <em>${srEsc(etaUnit)}</em></b></span>
                    </div>` : ''}
                </div>
                ${closed ? `<div class="sr-rh-closed"><i class="fa-solid fa-moon"></i><b>Closed now</b>${a.sub ? `<span>${srEsc(a.sub)}</span>` : ''}</div>` : ''}
            </div>
        </div>
        ${r.serviceable === false ? '<div class="sr-warn"><i class="fa-solid fa-circle-exclamation"></i> Not deliverable to your location</div>' : ''}`;
}

function srRenderMenu() {
    const veg = srEl('srVegOnly').checked;
    if (sr.ms && sr.ms.q) { srEl('srMenuList').innerHTML = srMsResultsHtml(); return; }
    if (sr.sortLow) {
        // whole menu as one list, cheapest first (categories shown again when the toggle is off)
        const seen = new Set(), all = [];
        for (const c of sr.categories) for (const it of c.items) {
            if (seen.has(it.id) || (veg && !it.is_veg)) continue;
            seen.add(it.id); all.push(it);
        }
        srEl('srMenuList').innerHTML = all.length
            ? `<section class="sr-mc open"><div class="sr-mc-body">${srSortItems(all).map(srDishHtml).join('')}</div></section>`
            : srMsg('fa-bowl-food', 'No items', veg ? 'No veg items in this menu' : 'This menu is empty');
        return;
    }
    const html = sr.categories.map((c, ci) => {
        const items = c.items.filter(it => !veg || it.is_veg);
        if (!items.length) return '';
        return `<section class="sr-mc ${ci < 2 ? 'open' : ''}">
            <button type="button" class="sr-mc-head" onclick="this.parentElement.classList.toggle('open')">
                <span class="sr-mc-name">${srEsc(c.name)}</span><span class="sr-mc-count">${items.length}</span>
                <i class="fa-solid fa-chevron-down"></i>
            </button>
            <div class="sr-mc-body">${items.map(srDishHtml).join('')}</div>
        </section>`;
    }).join('');
    srEl('srMenuList').innerHTML = html || srMsg('fa-bowl-food', 'No items', veg ? 'No veg items in this menu' : 'This menu is empty');
}

function srDishHtml(it) {
    const price = it.final_price || it.price;
    const off = it.final_price ? Math.round((1 - it.final_price / it.price) * 100) : 0;
    const custom = srIsCustom(it);
    return `<div class="sr-dc ${it.in_stock ? '' : 'oos'} ${it.image ? '' : 'noimg'}" data-id="${srEsc(it.id)}">
        <div class="sr-dc-info">
            <span class="sr-diet ${it.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
            <div class="sr-dc-name">${srEsc(it.name)}</div>
            <div class="sr-dc-price"><b>${srRs(price)}</b>${off > 0 ? `<s>${srRs(it.price)}</s><span class="sr-dc-off">${off}% OFF</span>` : ''}</div>
            ${it.description ? `<div class="sr-dc-desc">${srEsc(it.description)}</div>` : ''}
        </div>
        <div class="sr-dc-side">
            ${it.image ? `<div class="sr-dc-img"><img src="${srEsc(it.image)}" loading="lazy" alt="" onerror="this.parentElement.remove()"></div>` : ''}
            <div class="sr-dc-act" id="srAct-${srEsc(it.id)}">${srActHtml(it)}</div>
            ${custom && it.in_stock ? '<div class="sr-dc-custom">Customisable</div>' : ''}
        </div>
    </div>`;
}

function srQtyOf(id) { return sr.cart.lines.filter(l => l.id === id).reduce((n, l) => n + l.quantity, 0); }

function srActHtml(it) {
    if (!it.in_stock) return '<span class="sr-dc-soldout">Sold out</span>';
    if (srIsClosed() && !srQtyOf(it.id)) return '<button type="button" class="sr-add off" disabled>CLOSED</button>';
    const q = srQtyOf(it.id);
    if (!q) return `<button type="button" class="sr-add" onclick="srAdd('${srEsc(it.id)}')">ADD</button>`;
    return `<div class="sr-step">
        <button type="button" onclick="srStep('${srEsc(it.id)}',-1)" aria-label="Decrease"><i class="fa-solid fa-minus"></i></button>
        <span>${q}</span>
        <button type="button" onclick="srStep('${srEsc(it.id)}',1)" aria-label="Increase"><i class="fa-solid fa-plus"></i></button>
    </div>`;
}

function srRefreshAct(id) {
    const it = sr.menuItems[id], el = srEl('srAct-' + id);
    if (!it || !el) return;
    el.innerHTML = srActHtml(it);
    el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
}

/* ── cart state ────────────────────────────────────── */

const SR_CART_KEY = 'swiggy_search_cart';
const SR_PERSIST_MS = 3000;           // the server copy follows the cart a few seconds later: one PUT per burst of taps
const SR_PERSIST_MAX_MS = 10000;      // ...and never later than this while changes keep coming
// what the server copy was last given (per user of this browser), so a page load sends nothing when it is the same
const srPersistedKey = () => 'swiggy_cart_persisted:' + (state.accessKey || '').slice(-8);

function srSaveCart() {
    const { syncing, dirty, resync, ...keep } = sr.cart;
    // never throws: it runs right after an order is placed, and a full storage there must not look like a failed order
    try {
        if (keep.lines && keep.lines.length) localStorage.setItem(SR_CART_KEY, JSON.stringify(keep));
        else localStorage.removeItem(SR_CART_KEY);
    } catch (e) { /* storage full / blocked: the cart in memory and on the server is still there */ }
    srPersistCart();
}

// What the server keeps: only what rebuilds the cart on another device. The priced and per-account parts (bill,
// coupon, One plan, account, priced key) are redone by the next pricing; they changed on every account switch,
// coupon and order, so each of those used to send a PUT.
function srServerCartBody(c, loc) {
    c = c || {};
    return JSON.stringify({ cart: { restaurant: c.restaurant || null, lines: c.lines || [], cooking: c.cooking || '' },
                            loc: loc || c.loc || null });
}

// the cart is also kept on the server (per Swiggy user): survives a refresh and a new tunnel address.
// Nothing is sent before the server copy was looked at, so an empty start can never overwrite it.
// now: send at once; leaving: the page is going away (keepalive lets the send finish after it)
function srPersistCart(now, leaving) {
    if (!sr.cartRestored) return;
    clearTimeout(sr.persistTimer); sr.persistTimer = null;
    if (!now) {
        if (!sr.persistSince) sr.persistSince = Date.now();
        const wait = Math.min(SR_PERSIST_MS, Math.max(0, sr.persistSince + SR_PERSIST_MAX_MS - Date.now()));
        sr.persistTimer = setTimeout(() => srPersistCart(true), wait);
        return;
    }
    sr.persistSince = 0;
    const body = srServerCartBody(sr.cart, sr.cart.loc);
    // only when what the server keeps really changed (or is not already on its way)
    if (body === sr.persistedBody || body === sr.persistingBody) return;
    let keep = false;
    if (leaving) {   // browsers cap keepalive bodies near 64 KB (shared with the payment log's flush)
        let bytes = body.length * 3;
        try { bytes = new TextEncoder().encode(body).length; } catch (e) { /* old browser: assume the worst */ }
        keep = bytes < 60000;
    }
    sr.persistingBody = body;
    srJson('/api/cart/state', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, ...(keep ? { keepalive: true } : {}),
    }).then(d => {
        if (!d || !d.success) return;
        sr.persistedBody = body;
        try { localStorage.setItem(srPersistedKey(), body); } catch (e) { /* storage full: sent again next load */ }
    }).catch(() => { /* offline: the local copy is still there */ })
      .finally(() => { if (sr.persistingBody === body) sr.persistingBody = ''; });
}
// leaving or hiding the mini app: a change still waiting goes now
document.addEventListener('visibilitychange', () => { if (document.hidden && sr.persistTimer) srPersistCart(true, true); });
window.addEventListener('pagehide', () => { if (sr.persistTimer) srPersistCart(true, true); });

function srRestoreCart() {
    if (sr.cartRestored || sr.restoring) return;
    if (sr.cart.lines && sr.cart.lines.length) {
        // this browser has a cart, so the server copy would not be used: it is not read at all (one DB read less
        // per page load). What the server was last given is remembered, so nothing is sent unless the cart changed.
        try { sr.persistedBody = localStorage.getItem(srPersistedKey()) || undefined; } catch (e) { sr.persistedBody = undefined; }
        sr.cartRestored = true;
        srPersistCart();
        return;
    }
    sr.restoring = true;
    srJson('/api/cart/state').then(d => {
        if (!d || !d.success) return;   // not read: the local cart is sent as it is
        sr.persistedBody = srServerCartBody(d.cart, d.loc);
        const saved = d.cart;
        if (!sr.cart.lines.length && saved && saved.lines && saved.lines.length) {
            // a cart from another device: items, restaurant, cooking note and spot come back; the coupon and the One
            // plan are picked again by the first pricing, on the account in use here
            sr.cart = Object.assign({ restaurant: null, lines: [], cartId: '', bill: null, message: '' }, saved,
                { cartId: '', bill: null, billLines: [], coupon: null, couponCode: '', planId: '', oneAuto: '',
                  mobile: String(state.activeMobile || ''), oos: [], message: '', error: '', dirty: false, syncing: false,
                  resync: false, pricedKey: '', pricedAt: 0 });
            if (d.loc) sr.cart.loc = d.loc;
            srSaveCart();
            Object.keys(sr.menuItems).forEach(srRefreshAct);
            // priced when the Cart tab is opened (renderCartView), not at start-up
            if (sr.cart.lines.length && srCartPoint() && state.activeTab === 'cart') srSyncCart();
            if (window.scRender) scRender();
        }
    }).catch(() => { /* no server copy: keep the local cart */ })
      .finally(() => { sr.cartRestored = true; sr.restoring = false; srUpdateCartBar(); srPersistCart(); });
}

// keeps the items, restaurant and cart location; drops only the Swiggy side (cart id, bill, coupon, One plan)
// and prices the cart again on the current account / address
function srRefreshServerCart() {
    srCartEpochBump();
    // mobile: the cart now belongs to this account, so the Cart tab does not reset it (and sync it) a second time
    Object.assign(sr.cart, { cartId: '', bill: null, billLines: [], coupon: null, couponCode: '', one: null, planId: '', oos: [], message: '', error: '', dirty: false, syncing: false, pricedKey: '', pricedAt: 0, mobile: String(state.activeMobile || '') });
    srSaveCart();
    srUpdateCartBar();
    // an account switch makes no Swiggy call: the cart is priced again when the Cart tab is opened
    if (sr.cart.lines.length && srCartPoint() && state.activeTab === 'cart') srSyncCart();
}

// The cart's Swiggy side is reset (account switch, cart cleared, order placed): an update-cart still out is for the
// old cart, so its answer is dropped. The flags it held are cleared here, and callers waiting on a queued sync go.
function srCartEpochBump() {
    sr.cartEpoch = (sr.cartEpoch || 0) + 1;
    if (sr.cart) { sr.cart.syncing = false; sr.cart.resync = false; }
    const t = sr.trail;
    sr.trail = null;
    if (t) t.res(null);
}

// The fetch wrapper (app.js) calls this around a place / confirm / payment check / tool request: the Swiggy cart may
// be in use, so a cart priced before is not "fresh" any more and the next Cart-tab open prices it again.
window.srInvalidatePriced = () => {
    if (!sr.cart || !sr.cart.pricedKey) return;
    sr.cart.pricedKey = '';
    try { srSaveCart(); } catch (e) { /* storage full: the memory copy is cleared */ }
};

function srResetCart() {
    srCartEpochBump();
    sr.cart = { restaurant: null, lines: [], cartId: '', bill: null, message: '' };
    srSaveCart();
    if (window.scOnCartReset) scOnCartReset();
    srUpdateCartBar();
    Object.keys(sr.menuItems).forEach(srRefreshAct);
}

function srLineKey(id, addons, variants = []) {
    return id + '|' + variants.map(v => v.group_id + '=' + v.variation_id).sort().join(',') + '|' + addons.map(a => a.group_id + ':' + a.choice_id).sort().join(',');
}

// variants (size / crust ...) and add-ons both open the customisation sheet
const srIsCustom = it => (it.addon_groups || []).length > 0 || (it.variant_groups || []).length > 0;

// choices of a variant group that fit the other picks (some only exist for one size)
function srVChoices(g, vpicks) { return g.choices.filter(c => !c.depends || vpicks[c.depends.group_id] === c.depends.variation_id); }

// item price for these variant picks, before add-ons (paise)
//   v1: item price + each picked choice's price;  v2: the price Swiggy lists for that exact combination
function srVariantPrice(it, vpicks) {
    if (it.variant_mode === 'v2') {
        const m = (it.variant_pricing || []).find(p => Object.entries(p.combo).every(([g, v]) => vpicks[g] === v));
        return m ? (m.final_price || m.price) : (it.final_price || it.price);
    }
    let t = it.final_price || it.price;
    (it.variant_groups || []).forEach(g => { const c = g.choices.find(x => x.id === vpicks[g.id]); if (c) t += c.price; });
    return t;
}

// keep every group on a valid pick: Swiggy's preselected choice, else the first one in stock
function srFixVPicks(it, vpicks) {
    (it.variant_groups || []).forEach(g => {
        const list = srVChoices(g, vpicks).filter(c => c.in_stock);
        if (!list.some(c => c.id === vpicks[g.id])) {
            const pick = list.find(c => c.default) || list[0];
            if (pick) vpicks[g.id] = pick.id; else delete vpicks[g.id];
        }
    });
    return vpicks;
}

// names shown under a cart line: "Medium, Cheese Burst, Extra Cheese"
function srLineExtras(l) { return [...(l.variants || []).map(v => v.name), ...(l.addons || []).map(a => a.name)]; }
function srLinePrice(l) { return l.price + l.addons.reduce((n, a) => n + a.price, 0); }

function srAdd(id) {
    const it = sr.menuItems[id];
    if (!it) return;
    if (srIsClosed()) { showToast(`${sr.restaurant.name} is currently closed`, true); return; }
    if (sr.restaurant.serviceable === false) { showToast('This restaurant does not deliver to your location', true); return; }
    if (srIsCustom(it)) { srOpenAddons(it); return; }
    srAddLine(it, []);
}

function srStep(id, delta) {
    const it = sr.menuItems[id];
    const mine = sr.cart.lines.filter(l => l.id === id);
    if (!mine.length) { if (delta > 0) srAdd(id); return; }
    const line = mine[mine.length - 1];   // +/- acts on the most recently added variant
    if (delta > 0) {
        // customised dish: ask which combination to add (pre-filled with the last one, so one tap repeats it)
        if (srIsCustom(it)) { srOpenAddonsFrom(it, line); return; }
        line.quantity += 1;
    } else {
        line.quantity -= 1;
        if (line.quantity <= 0) sr.cart.lines = sr.cart.lines.filter(l => l !== line);
    }
    srCartChanged([id]);
}

// customisation sheet opened with an existing cart line's choices already picked
function srOpenAddonsFrom(it, line) {
    srOpenAddons(it);
    const s = sr.addon;
    (line.variants || []).forEach(v => { s.vpicks[v.group_id] = v.variation_id; });
    s.vpicks = srFixVPicks(it, s.vpicks);
    it.addon_groups.forEach(g => { s.picks[g.id] = (line.addons || []).filter(a => a.group_id === g.id).map(a => a.choice_id); });
    srRenderAddons();
}

function srAddLine(it, addons, repeat = false, variants = []) {
    // one cart holds one restaurant; ask before replacing
    if (sr.cart.restaurant && sr.cart.restaurant.id !== sr.restaurant.id && sr.cart.lines.length) {
        customConfirm('Replace cart items?',
            `Your cart has items from ${sr.cart.restaurant.name}. Clear it and start a new cart from ${sr.restaurant.name}?`,
            () => { srResetCart(); _srAddLineNow(it, addons, repeat, variants); }, 'Replace');
        return;
    }
    _srAddLineNow(it, addons, repeat, variants);
}

function _srAddLineNow(it, addons, repeat = false, variants = []) {
    sr.cart.restaurant = { id: sr.restaurant.id, parent_id: sr.restaurant.parent_id, name: sr.restaurant.name, image: sr.restaurant.image || '', area: sr.restaurant.area || '', sla: sr.restaurant.sla || '', request_contexts: sr.restaurant.request_contexts || [] };
    sr.cart.mobile = String(state.activeMobile);
    // the cart takes the spot it was built from: adding from a new search location moves the cart there
    if (sr.loc && (!sr.cart.loc || sr.cart.loc.lat !== sr.loc.lat || sr.cart.loc.lng !== sr.loc.lng)) {
        sr.cart.loc = { lat: sr.loc.lat, lng: sr.loc.lng, title: sr.loc.title, sub: sr.loc.sub };
        if (sr.addr && (Math.abs(sr.addr.lat - sr.loc.lat) > 1e-6 || Math.abs(sr.addr.lng - sr.loc.lng) > 1e-6)) {
            sr.addr = null;               // that saved address belonged to the old spot
            localStorage.removeItem(SR_ADDR_KEY);
        }
    }
    const key = srLineKey(it.id, addons, variants);
    const vpicks = Object.fromEntries(variants.map(v => [v.group_id, v.variation_id]));
    let line = sr.cart.lines.find(l => l.key === key);
    if (line) line.quantity += 1;
    else sr.cart.lines.push({ key, id: it.id, name: it.name, image_id: it.image_id, is_veg: it.is_veg, quantity: 1,
        price: variants.length ? srVariantPrice(it, vpicks) : (it.final_price || it.price),
        base_price: it.base_price ?? (it.final_price || it.price),
        variants: variants.map(v => ({ ...v })), addons: addons.map(a => ({ ...a })),
        // menu offer data echoed in update-cart so Swiggy applies the dish's offer
        cart_context: it.cart_context || '', offer_ids: it.offer_ids || [], nudge_type: it.nudge_type || '' });
    srCartChanged([it.id]);
}

function srCartChanged(ids) {
    ids.forEach(srRefreshAct);
    if (!sr.cart.lines.length) { sr.cart.bill = null; sr.cart.cartId = ''; }
    sr.cart.dirty = sr.cart.lines.length > 0;   // waiting for the sync on the Cart tab
    const onCart = state.activeTab === 'cart';
    // outside the Cart tab the change is local only: the old Swiggy bill no longer matches, so it is dropped
    if (!onCart) Object.assign(sr.cart, { bill: null, billLines: [], message: '', error: '' });
    srSaveCart();
    if (window.scRender) scRender();
    srUpdateCartBar();
    if (!srEl('srCartSheet').classList.contains('hidden')) srRenderCartSheet();
    clearTimeout(sr.cartTimer);
    // Swiggy's update-cart runs only on the Cart tab (renderCartView prices it when the tab opens)
    if (sr.cart.lines.length && onCart) sr.cartTimer = setTimeout(srSyncCart, 450);
}

// the update-cart body (also the base of /api/checkout/price, cart.js): items, spot, cooking note, One plan and the
// coupon the cart has (one update-cart keeps it, and Free Cash rides in the same call)
// the cart's lines as the server takes them (the cart, the claim and the bulk page all send this shape)
function srItemsBody(lines) {
    return (lines || []).map(l => ({ id: l.id, name: l.name, image_id: l.image_id, price: l.price, base_price: l.base_price, quantity: l.quantity, addons: l.addons, variants: l.variants || [], cart_context: l.cart_context || '', offer_ids: l.offer_ids || [], nudge_type: l.nudge_type || '' }));
}

function srCartBody() {
    const p = srCartPoint() || {};
    return {
        mobile: state.activeMobile, restaurant: sr.cart.restaurant,
        items: srItemsBody(sr.cart.lines),
        address_id: sr.addr?.addressId || '', cart_id: sr.cart.cartId, lat: p.lat, lng: p.lng,
        cooking: sr.cart.cooking || '',
        incognito: window.scPrefs ? scPrefs().incognito : true,
        plan_id: sr.cart.planId || '',
        coupon_code: sr.cart.couponCode || '',
    };
}

// A priced cart (update-cart, or the coupon chain of /api/checkout/price) into the cart state. named = the coupon the
// request named (said so when it stopped applying); base = what was priced (cart.js scContentBase), so the next
// Cart-tab open does not price an unchanged cart again.
function srTakePriced(d, named, base) {
    const c = sr.cart;
    if (d && d.success) {
        c.cartId = d.cart_id || c.cartId; c.bill = d.bill; c.billLines = d.bill_lines || []; c.coupon = d.coupon; c.one = d.swiggy_one || null; c.cartValue = d.cart_value; c.oos = (d.items || []).filter(i => !i.in_stock && !i.free).map(i => String(i.id)); c.message = d.message || ''; c.error = '';
        // what the cart has now goes with the next update; a coupon that stopped applying is dropped and said so
        c.couponCode = d.coupon && d.coupon.valid ? d.coupon.code : '';
        if (named && !c.couponCode) showToast((d.coupon && d.coupon.error) || `${named} no longer applies to this cart`, true, 2200);
        // a cart being ordered right now is never "fresh": its Swiggy cart turns into the order
        const placing = typeof sc !== 'undefined' && sc.placing;
        c.pricedKey = base && !placing ? base + '|' + c.couponCode : '';
        c.pricedAt = c.pricedKey ? Date.now() : 0;
    } else {
        d = d || {};
        c.error = d.error || 'Could not price your cart'; c.bill = null; c.billLines = []; c.pricedKey = ''; c.pricedAt = 0;
        if (d.is_expired) showToast('Session expired — login again', true);
    }
}

// One update-cart at a time per cart. Changes made while one is out (or while a coupon change runs, which sends its
// own) are folded into ONE more, sent when it lands and naming the coupon the cart has by then: two at once could
// drop a just-applied coupon or leave Swiggy on older quantities. The promise gives the answer of the update that
// carries the caller's change (null: the cart was reset meanwhile).
function srSyncCart() {
    if (!srCartPoint()) {   // e.g. right after switching account: the items wait until a location is picked
        srCartEpochBump();
        sr.cart.dirty = false; sr.cart.bill = null; sr.cart.pricedKey = '';
        sr.cart.error = 'Pick a delivery location to price your cart';
        if (window.scRenderSections) scRenderSections();
        srUpdateCartBar();
        return Promise.resolve({ success: false, error: sr.cart.error });
    }
    const flying = sr.cart.syncing && sr.syncEpoch === sr.cartEpoch;
    const couponRun = typeof sc !== 'undefined' && sc.couponBusy && sc.couponEpoch === sr.cartEpoch;
    if (flying || couponRun) {
        sr.cart.resync = true; sr.cart.dirty = true;
        if (window.scRenderSections) scRenderSections();
        if (!sr.trail) { let res; const p = new Promise(r => { res = r; }); sr.trail = { p, res }; }
        return sr.trail.p;
    }
    const waiting = sr.trail;   // folded callers: this update carries their change
    sr.trail = null;
    const p = sr.syncP = srSyncOnce();
    if (waiting) p.then(waiting.res, () => waiting.res(null));
    return p;
}

async function srSyncOnce() {
    const epoch = sr.syncEpoch = sr.cartEpoch;
    ++sr.cartSeq;
    clearTimeout(sr.cartTimer);   // this update carries the newest lines: a tap's pending one would only repeat it
    sr.cart.syncing = true;
    sr.cart.dirty = false;
    sr.cart.resync = false;
    if (window.scRenderSections) scRenderSections();
    if (!srEl('srCartSheet').classList.contains('hidden')) srRenderCartSheet();
    const named = sr.cart.couponCode || '';
    const base = window.scContentBase ? scContentBase() : '';
    const d = await srJson('/api/search/cart', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(srCartBody()),
    }).catch(() => ({ error: 'Network error' }));
    if (epoch !== sr.cartEpoch) return null;   // account switched / cart reset meanwhile: that reset cleared the flags
    sr.cart.syncing = false;
    srTakePriced(d, named, base);   // the cart id and coupon it learned count even when more changes are waiting
    // changes made meanwhile: one more update with the newest lines. Not while a coupon change runs: it waits for
    // this answer, and the update after it carries them.
    const couponRun = typeof sc !== 'undefined' && sc.couponBusy && sc.couponEpoch === sr.cartEpoch;
    if (sr.cart.resync && !couponRun) return srSyncCart();
    srSaveCart();
    if (window.scOnCartPriced) scOnCartPriced(d);
    srUpdateCartBar();
    if (!srEl('srCartSheet').classList.contains('hidden')) srRenderCartSheet();
    return d;
}

/* ── cart bar + sheet ──────────────────────────────── */

function srUpdateCartBar() {
    const bar = srEl('srCartBar');
    if (!bar) return;
    const count = sr.cart.lines.reduce((n, l) => n + l.quantity, 0);
    if (!count || state.activeTab !== 'search') { bar.style.display = 'none'; return; }
    const sub = sr.cart.lines.reduce((n, l) => n + srLinePrice(l) * l.quantity, 0);
    srEl('srCartBarCount').textContent = `${count} item${count > 1 ? 's' : ''} · ${sr.cart.restaurant.name}`;
    srEl('srCartBarTotal').textContent = srRs(sr.cart.bill ? sr.cart.bill.to_pay * 100 : sub);
    bar.style.display = 'flex';
}

function srOpenCartSheet() { switchTab('cart'); }

function srCartStep(i, delta) {
    const l = sr.cart.lines[i];
    if (!l) return;
    l.quantity += delta;
    if (l.quantity <= 0) sr.cart.lines.splice(i, 1);
    srCartChanged([l.id]);
    if (!sr.cart.lines.length) srCloseSheet(null, 'srCartSheet');
}

function srClearCart() {
    customConfirm('Remove everything from your cart?', 'All items will be removed from your cart.',
        () => { srResetCart(); srCloseSheet(null, 'srCartSheet'); }, 'Remove');
}

function srRenderCartSheet() {
    const c = sr.cart;
    if (!c.lines.length) { srEl('srCartBody').innerHTML = srMsg('fa-cart-shopping', 'Cart is empty', 'Add something tasty'); return; }
    const b = c.bill;
    const row = (icon, label, val, cls = '') => val ? `<div class="sr-bill-row ${cls}"><span><i class="fa-solid ${icon}"></i>${label}</span><span>${cls === 'disc' ? '−' : ''}₹${val}</span></div>` : '';
    const count = c.lines.reduce((n, l) => n + l.quantity, 0);
    srEl('srCartBody').innerHTML = `
        <div class="sr-cart-head">
            <span class="sr-cart-head-ico"><i class="fa-solid fa-store"></i></span>
            <div class="sr-cart-head-text"><div class="sr-cart-rest">${srEsc(c.restaurant.name)}</div>
            <div class="sr-cart-loc"><i class="fa-solid fa-location-dot"></i>${srEsc(sr.loc?.title || '')}<span class="sr-dot"></span>${count} item${count > 1 ? 's' : ''}</div></div>
            <button type="button" class="sr-link-danger" onclick="srClearCart()"><i class="fa-solid fa-trash-can"></i></button>
        </div>
        <div class="sr-cart-lines">${c.lines.map((l, i) => `
            <div class="sr-cart-line">
                <span class="sr-diet ${l.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
                <div class="sr-cart-line-info">
                    <div class="sr-cart-line-name">${srEsc(l.name)}</div>
                    ${srLineExtras(l).length ? `<div class="sr-cart-line-addons">${srEsc(srLineExtras(l).join(', '))}</div>` : ''}
                    <div class="sr-cart-line-price">${srRs(srLinePrice(l) * l.quantity)}</div>
                </div>
                <div class="sr-step sm">
                    <button type="button" onclick="srCartStep(${i},-1)" aria-label="Decrease"><i class="fa-solid ${l.quantity === 1 ? 'fa-trash-can' : 'fa-minus'}"></i></button>
                    <span>${l.quantity}</span>
                    <button type="button" onclick="srCartStep(${i},1)" aria-label="Increase"><i class="fa-solid fa-plus"></i></button>
                </div>
            </div>`).join('')}</div>
        ${c.error ? `<div class="sr-warn"><i class="fa-solid fa-circle-exclamation"></i> ${srEsc(c.error)}</div>` : ''}
        ${c.message ? `<div class="sr-bill-msg"><i class="fa-solid fa-tags"></i> ${srEsc(c.message)}</div>` : ''}
        <div class="sr-bill ${c.syncing ? 'loading' : ''}">
            <div class="sr-bill-title"><i class="fa-solid fa-receipt"></i>Bill details ${c.syncing ? '<span class="sr-sync"><i class="fa-solid fa-rotate fa-spin"></i>Updating</span>' : ''}</div>
            ${b ? `${row('fa-basket-shopping', 'Item total', b.item_total)}${row('fa-tag', 'Discount', b.discount, 'disc')}${row('fa-motorcycle', 'Delivery fee', b.delivery)}${row('fa-box', 'Packing', b.packing)}${row('fa-file-invoice', 'GST & charges', b.charges)}
            <div class="sr-bill-row total"><span>To pay</span><span>₹${b.to_pay}</span></div>`
            : `${row('fa-basket-shopping', 'Item total', (c.lines.reduce((n, l) => n + srLinePrice(l) * l.quantity, 0) / 100).toFixed(2))}
               <div class="sr-bill-hint"><span class="sr-live-dot"></span>${state.activeTab === 'cart' ? 'Fetching final price from Swiggy…' : 'Final price shows on the Cart page'}</div>`}
        </div>`;
}

/* ── customisation sheet ───────────────────────────── */

function srOpenAddons(it) {
    sr.addon = { item: it, picks: {}, vpicks: srFixVPicks(it, {}) };
    // start from Swiggy's preselected choices; required groups without one get the first in-stock option
    it.addon_groups.forEach(g => {
        const limit = g.max > 0 ? g.max : Infinity;
        let picks = g.choices.filter(x => x.default && x.in_stock).map(x => x.id).slice(0, limit);
        if (!picks.length && g.min >= 1) picks = g.choices.filter(x => x.in_stock).slice(0, g.min).map(x => x.id);
        sr.addon.picks[g.id] = picks;
    });
    srRenderAddons();
    srEl('srAddonSheet').classList.remove('hidden');
}

function srAddonTotal() {
    const { item, picks, vpicks } = sr.addon;
    let t = srVariantPrice(item, vpicks);
    item.addon_groups.forEach(g => (picks[g.id] || []).forEach(cid => { const c = g.choices.find(x => x.id === cid); if (c) t += c.price; }));
    return t;
}

function srAddonValid() {
    const { item, picks, vpicks } = sr.addon;
    const variantsOk = (item.variant_groups || []).every(g => !srVChoices(g, vpicks).some(c => c.in_stock) || srVChoices(g, vpicks).some(c => c.id === vpicks[g.id]));
    return variantsOk && item.addon_groups.every(g => (picks[g.id] || []).length >= g.min);
}

// variant group: one choice, required (Size, Crust ...)
function srVariantGroupsHtml(item, vpicks) {
    return (item.variant_groups || []).map(g => {
        const list = srVChoices(g, vpicks);
        if (!list.length) return '';
        return `<div class="sr-ag"><div class="sr-ag-head"><b>${srEsc(g.name)}</b><small>Required · choose 1</small></div>
            ${list.map(c => {
                const on = vpicks[g.id] === c.id;
                // v2 lists the full price of each option; v1 the extra it adds
                const price = item.variant_mode === 'v2' ? srRs(srVariantPrice(item, srFixVPicks(item, { ...vpicks, [g.id]: c.id })))
                    : (c.price ? '+' + srRs(c.price) : '');
                return `<button type="button" class="sr-choice ${on ? 'on' : ''}" ${c.in_stock ? '' : 'disabled'} onclick="srVPick('${srEsc(g.id)}','${srEsc(c.id)}')">
                    <span class="sr-diet ${c.is_veg || item.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
                    <span class="sr-choice-name">${srEsc(c.name)}</span>
                    ${price ? `<span class="sr-choice-price">${price}</span>` : ''}
                    <span class="sr-tick"><i class="fa-solid fa-check"></i></span>
                </button>`;
            }).join('')}</div>`;
    }).join('');
}

function srVPick(gid, cid) {
    sr.addon.vpicks[gid] = cid;
    srFixVPicks(sr.addon.item, sr.addon.vpicks);   // a crust that needs another size moves to a valid one
    srRenderAddons();
}

function srRenderAddons() {
    const { item, picks, vpicks } = sr.addon;
    srEl('srAddonBody').innerHTML = `
        <div class="sr-addon-title"><span class="sr-diet ${item.is_veg ? 'veg' : 'nonveg'}"><i></i></span>${srEsc(item.name)}</div>
        <div class="sr-addon-groups">${srVariantGroupsHtml(item, vpicks)}${item.addon_groups.map(g => {
            const multi = g.max !== 1;
            const hint = g.min >= 1 ? 'Required' : 'Optional';
            const lim = multi && g.max > 0 ? ` · up to ${g.max}` : '';
            return `<div class="sr-ag"><div class="sr-ag-head"><b>${srEsc(g.name)}</b><small>${hint}${lim}</small></div>
                ${g.choices.map(c => {
                    const on = (picks[g.id] || []).includes(c.id);
                    return `<button type="button" class="sr-choice ${on ? 'on' : ''}" ${c.in_stock ? '' : 'disabled'} onclick="srPick('${srEsc(g.id)}','${srEsc(c.id)}')">
                        <span class="sr-diet ${c.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
                        <span class="sr-choice-name">${srEsc(c.name)}</span>
                        ${c.price ? `<span class="sr-choice-price">+${srRs(c.price)}</span>` : ''}
                        <span class="sr-tick ${multi ? 'sq' : ''}"><i class="fa-solid fa-check"></i></span>
                    </button>`;
                }).join('')}</div>`;
        }).join('')}</div>
        <button type="button" class="sr-addon-go" ${srAddonValid() ? '' : 'disabled'} onclick="srConfirmAddons()">
            <span>Add item</span><span>${srRs(srAddonTotal())}</span>
        </button>`;
}

function srPick(gid, cid) {
    const g = sr.addon.item.addon_groups.find(x => x.id === gid);
    let cur = sr.addon.picks[gid] || [];
    if (cur.includes(cid)) { if (!(g.max === 1 && g.min >= 1)) cur = cur.filter(x => x !== cid); }
    else if (g.max === 1) cur = [cid];
    else if (g.max > 0 && cur.length >= g.max) { showToast(`Choose up to ${g.max}`, true); return; }
    else cur = [...cur, cid];
    sr.addon.picks[gid] = cur;
    srRenderAddons();
}

function srConfirmAddons() {
    if (!srAddonValid()) return;
    const { item, picks, vpicks } = sr.addon;
    const variants = [];
    (item.variant_groups || []).forEach(g => {
        const c = g.choices.find(x => x.id === vpicks[g.id]);
        if (c) variants.push({ group_id: g.id, variation_id: c.id, name: c.name, group_name: g.name, price: c.price });
    });
    const addons = [];
    item.addon_groups.forEach(g => (picks[g.id] || []).forEach(cid => {
        const c = g.choices.find(x => x.id === cid);
        if (c) addons.push({ group_id: g.id, choice_id: c.id, name: c.name, price: c.price });
    }));
    srCloseSheet(null, 'srAddonSheet');
    srAddLine(item, addons, false, variants);
}
