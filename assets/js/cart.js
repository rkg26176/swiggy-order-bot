window.__gbxCartLoaded = true;
/**
 * Swiggy Order Food — Cart tab
 * Shows the restaurant cart built in Search (sr.cart in search.js): items, delivery spot,
 * best coupon (auto-applied), bill, order preferences and UPI / Pay-on-Delivery availability.
 * Backend: /api/search/cart, /api/checkout/{coupons,apply_coupon,best_coupon,payment_options,price,place,confirm,payment_status,order_status,one/status}
 */

const SC_PREFS_KEY = 'swiggy_cart_prefs';

const sc = {
    coupons: null,        // list for the coupon sheet
    couponsKey: '',       // scCartKey() it was fetched for (older: shown, then fetched again when the sheet opens)
    couponsFor: '',       // restaurant|account it belongs to
    couponBusy: false,    // a coupon change (POST /api/checkout/price) is running
    couponEpoch: 0,       // sr.cartEpoch it started in: after a cart reset it no longer holds update-carts back
    couponTok: null,
    autoKey: '',          // cart state the best coupon was last picked for
    pay: null,            // payment options
    payKey: '',
    method: 'upi',
    placing: false,
    pollStop: false,
    order: null,
};

const scJsAttr = s => (typeof escJsAttr === 'function')
    ? escJsAttr(s)
    : srEsc(String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, ' '));

function scPrefs() {
    let p = {};
    try { p = JSON.parse(localStorage.getItem(SC_PREFS_KEY) || '{}'); } catch (e) { p = {}; }
    // on by default: every order goes incognito (Swiggy drops it from order history after 3 hours)
    // random receiver is OFF by default
    return { incognito: p.incognito !== false, randomReceiver: p.randomReceiver === true };
}

function scToggleRandomReceiver() {
    const on = !scPrefs().randomReceiver;
    localStorage.setItem(SC_PREFS_KEY, JSON.stringify({ ...scPrefs(), randomReceiver: on }));
    scRenderSections();
    showToast(on ? 'Random receiver on — new addresses get a random number & masked address'
                 : 'Random receiver off — new addresses use the real receiver', !on, 2400);
}

function scRandomReceiverCardHtml() {
    const on = scPrefs().randomReceiver;
    return `<div class="card sc-random ${on ? 'on' : ''}">
        <span class="sc-random-ico"><i class="fa-solid fa-user-secret"></i></span>
        <span class="sc-row-text"><b>Random Receiver Details</b><em>Add random receiver contacts</em></span>
        <button type="button" role="switch" aria-checked="${on}" class="sc-switch ${on ? 'on' : ''}"
            onclick="scToggleRandomReceiver()" title="Random receiver number"><span class="sc-switch-knob"></span></button>
    </div>`;
}

function scToggleIncognito() {
    const on = !scPrefs().incognito;
    localStorage.setItem(SC_PREFS_KEY, JSON.stringify({ ...scPrefs(), incognito: on }));
    scSyncIncogBtn();
    showToast(on ? 'Incognito on — order history deletes in 3 hours' : 'Incognito off — order stays in history', !on, 2000);
    if (sr.cart.lines.length) { sc.autoKey = ''; srSyncCart(); }
}

function scSyncIncogBtn() {
    const btn = scEl('scIncogBtn');
    if (btn) btn.classList.toggle('on', scPrefs().incognito);
}

// our wording for some of Swiggy's bill rows
const SC_BILL_LABELS = {
    total_discount_cart_v2: 'Coupon Discount',
    offerCashReward: 'Free Cash',
};

const scEl = id => document.getElementById(id);
const scMoney = v => '₹' + (Math.round((Number(v) || 0) * 100) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });

/* ── tab entry ─────────────────────────────────────── */

function renderCartView() {
    const has = !!state.activeSession;
    const banner = scEl('cartNoAccountBanner');
    const content = scEl('cartContent');
    if (!banner || !content) return;
    banner.style.display = has ? 'none' : 'flex';
    content.style.display = has ? 'block' : 'none';
    if (!has) return;
    srRestoreCart();   // no-op after the first time on this page load
    // one cart for every account (like Toing): items stay; only the Swiggy side priced on the other account is dropped
    if (sr.cart.mobile && sr.cart.mobile !== String(state.activeMobile)) {
        srCartEpochBump();
        Object.assign(sr.cart, { cartId: '', bill: null, billLines: [], coupon: null, couponCode: '', one: null, planId: '', oos: [], message: '', error: '', pricedKey: '', pricedAt: 0 });
        sr.cart.mobile = String(state.activeMobile);
        srSaveCart();
    }
    scSyncIncogBtn();
    scRenderAddr();
    scRender();
    loadWallet().then(() => { if (state.activeTab === 'cart') scRenderPayBar(); });   // balance vs order fee for the Pay button
    // Priced on open unless it was priced a moment ago and nothing changed since (Toing's rule): then no update-cart,
    // only the usual One / best coupon / payment options decision on the cart as it is. With no spot at all srSyncCart
    // shows "Pick a delivery location" instead of a loader that never ends.
    // Faster open: the Swiggy One status is asked at the same time (remembered per account, and asked on the account
    // switch already), and when it answers in time the ₹1 plan rides in this first update-cart instead of a second one.
    if (sr.cart.lines.length && !sr.cart.syncing && !sc.opening) {
        if (scPricedFresh()) { scOnCartPriced({ success: true, coupon: sr.cart.coupon }); return; }
        const mob = String(state.activeMobile || '');
        const go = () => { sc.opening = false; if (sr.cart.syncing) return; if (scPreOne()) sr.cart.preOne = true; srSyncCart(); };
        if (scOne.mobile !== mob) {
            const p = scOneLoad();   // a remembered answer settles it at once
            if (scOne.mobile === mob) go();
            else { sc.opening = true; Promise.race([p, new Promise(r => setTimeout(r, 600))]).then(go); }
        } else go();
    } else if (sr.cart.lines.length && sr.cart.syncing && sr.cart.dirty && !sr.cart.resync) {
        // changed on another tab while an update was out: that update does not carry it, so one more goes after it
        // (else the bar stays on "Updating" with nothing left to send)
        srSyncCart();
    }
}

// What the price depends on: account, restaurant, every line, the delivery address / spot, the cooking note,
// incognito and the One plan (not Swiggy's cart id: the same cart under a new id is the same cart). scContentKey adds
// the coupon the cart has. Kept short (another device or the bot can change the same Swiggy cart).
const SC_PRICE_FRESH_MS = 5 * 60 * 1000;
function scContentBase() {
    const p = srCartPoint();
    return [state.activeMobile || '', (sr.cart.restaurant && sr.cart.restaurant.id) || '', scLinesKey(),
            (sr.addr && sr.addr.addressId) || '', p ? srLL(p) : '', sr.cart.cooking || '', scPrefs().incognito ? 1 : 0,
            sr.cart.planId || ''].join('|');
}
function scContentKey() { return scContentBase() + '|' + (sr.cart.couponCode || ''); }

// priced for exactly this cart a moment ago, and nothing is pending on it
function scPricedFresh() {
    const c = sr.cart;
    const applied = c.coupon && c.coupon.valid ? c.coupon.code : '';
    return !!(c.cartId && c.bill && !c.dirty && !c.error && !c.syncing && !c.resync && !sc.couponBusy && c.pricedKey
        && (c.couponCode || '') === applied && c.pricedKey === scContentKey() && Date.now() - (c.pricedAt || 0) < SC_PRICE_FRESH_MS);
}

function scRenderAddr() {
    const t = scEl('scAddrTitle'), sub = scEl('scAddrSub');
    if (!t || !sub) return;
    const card = t.closest('.sc-addr-card');
    if (card) card.classList.toggle('pending', !!sc.addrPending);
    if (sc.addrPending) {
        t.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> ' + srEsc(sc.addrPending);
        sub.textContent = 'Please wait…';
        return;
    }
    if (!sr.addr || !sr.addr.addressId) {
        t.textContent = 'Select Delivery Address';
        sub.textContent = sr.loc ? `Prices for ${sr.loc.title}. Pick a saved address to order` : 'Tap to choose a saved address';
        if (card) card.classList.remove('set');
        return;
    }
    t.textContent = `Delivering to ${sr.addr.title}`;
    sub.textContent = sr.addr.sub || '';
    if (card) card.classList.add('set');
}

/* ── delivery address sheet: saved addresses only ── */

// Receiver number of an address. A saved address (our database / map / link) has its OWN receiver: never show the
// account's number for it (that hid wrong / missing receivers). Only a bare searched spot goes to the account holder.
function scOwnsReceiver(a) {
    a = a || {};
    return !!(a.is_global || a.source === 'link' || a.source === 'map' || String(a.id || '').startsWith('global_'));
}
function scRecvPhone(a, fallback) {
    a = a || {};
    return String(a.receiver_mobile || a.phone || a.mobile || (scOwnsReceiver(a) ? '' : (fallback || '')) || '');
}

// same card as the Address tab (renderSingleAddressCard), with a check instead of delete
function scAddrRowHtml(a, i) {
    const tag = String(a.annotation || a.address_type || a.label || 'Home');
    const name = formatTitleCase(a.receiver_name || a.name || (state.activeSession ? state.activeSession.name : '') || 'Receiver');
    const phone = scRecvPhone(a, state.activeMobile) || 'No receiver number';
    const text = scFullAddrText(a, 'Saved Address');
    const on = sr.addr && (
        (!a.is_global && String(sr.addr.addressId || '') === String(a.id)) ||
        (a.is_global && String(sr.addr.savedId || '') === String(a.id))
    );
    return `<div class="addr-card sc-ad-card ${on ? 'active' : ''}" onclick="scPickAddr(${i})">
        <div class="addr-card-content">
            <div class="addr-card-info">
                <span class="addr-label ${tag.toLowerCase() === 'home' ? 'home' : 'work'}">${srEsc(tag)}</span>${a.is_global ? '' : '<span class="addr-acc-tag">Account address</span>'}
                <div class="addr-name-row">${srEsc(name)} ${phone ? `| <span style="font-weight:normal; color:var(--text-muted);">+91 ${srEsc(phone)}</span>` : ''}</div>
                <div class="addr-details-row">${srEsc(text)}</div>
            </div>
            <span class="sc-po-radio"><i class="fa-solid fa-check"></i></span>
        </div>
    </div>`;
}

async function scOpenAddrSheet() {
    if (sc.addrPending) { showToast('Setting the delivery address, one moment…', false, 1400); return; }
    if (!state.activeMobile) { showToast('Select an account first', true); return; }
    const sheet = scEl('scAddrSheet'), list = scEl('scAddrList');
    if (!sheet || !list) return;
    sheet.classList.remove('hidden');
    const mob = String(state.activeMobile);
    const draw = d => {
        const all = ((d && d.addresses) || []).filter(a => a.lat && a.lng);
        // our saved (database) addresses first, then the ones already on the account
        sc.addrs = all.filter(a => a.is_global).concat(all.filter(a => !a.is_global));
        list.innerHTML = sc.addrs.length ? sc.addrs.map(scAddrRowHtml).join('')
            : `<div class="full-page-empty compact"><div class="fpe-title">No saved address</div><div class="fpe-sub">Add one from the Address tab first</div></div>`;
    };
    // the cached list at once; a quiet re-check redraws the open sheet only when the list changed
    if (!addrCacheGet(mob)) list.innerHTML = srLoader('Loading your addresses');
    const d = await addrCached(mob, fresh => {
        if (!fresh.is_expired && String(state.activeMobile) === mob && !sheet.classList.contains('hidden')) draw(fresh);
    }).catch(() => ({}));
    draw(d);
}

// The whole address in one line: house / flat, the full street address, then area / locality / city only when the
// street text doesn't already contain them, PIN and landmark. (It used to show only "house, area, city".)
function scFullAddrText(a, fallback) {
    a = a || {};
    const parts = [];
    const add = v => {
        v = String(v || '').trim().replace(/^[,\s]+|[,\s]+$/g, '');
        if (!v) return;
        const low = v.toLowerCase();
        if (parts.some(p => p.toLowerCase().includes(low))) return;             // already said
        const i = parts.findIndex(p => low.includes(p.toLowerCase()));          // a longer text that says it too
        if (i >= 0) { parts[i] = v; return; }
        parts.push(v);
    };
    add(a.house || a.flat_no);
    add(a.area);
    add(a.formatted_address || a.address_line1 || a.address || a.display);
    add(a.address_line2);
    add(a.locality); add(a.city);
    let t = parts.join(', ') || String(fallback || '');
    if (a.postal_code && !t.includes(String(a.postal_code))) t += ` - ${a.postal_code}`;
    if (a.landmark && !t.toLowerCase().includes(String(a.landmark).toLowerCase())) t += ` (Landmark: ${a.landmark})`;
    return t;
}

function scUseAddr(acc, savedId) {
    const text = scFullAddrText(acc);
    sr.addr = {
        lat: Number(acc.lat), lng: Number(acc.lng),
        title: String(acc.annotation || acc.address_type || acc.label || 'Home'),
        sub: text,
        addressId: String(acc.address_id || acc.id || ''),
        savedId: savedId || '',
        addr: acc,
    };
    try { localStorage.setItem(SR_ADDR_KEY, JSON.stringify(sr.addr)); } catch (e) { /* storage full */ }
}

async function scPickAddr(i) {
    const a = (sc.addrs || [])[i];
    if (!a || sc.addrPending) return;
    srCloseSheet(null, 'scAddrSheet');
    if (!a.is_global) {
        // already on the account: select it and check the cart there
        scUseAddr(a, '');
        showToast('Delivery address updated', false, 1400);
    } else {
        // a database address: reuse the account's copy if it has one, else add it, then select it
        sc.addrPending = 'Adding address to account';
        scRenderAddr(); scRenderSections();
        const d = await srJson('/api/cart/add_address_to_account', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mobile: state.activeMobile, address: a, random_receiver: scPrefs().randomReceiver }),
        }).catch(() => ({ success: false, error: 'Network error' }));
        sc.addrPending = '';
        if (d.success && d.address && d.address.id) {
            const base = d.saved ? { ...a, ...d.saved } : a;   // the server's stored copy (fresh receiver)
            if (d.saved) sc.addrs[i] = base;
            scUseAddr({ ...base, id: String(d.address.id), address_id: String(d.address.id),
                lat: d.address.lat || base.lat, lng: d.address.lng || base.lng }, a.id);
            showToast(d.existing ? 'Delivery address updated' : 'Address added to account & selected', false, 1800);
        } else {
            if (d.gone && sr.addr && String(sr.addr.savedId || '') === String(a.id)) { sr.addr = null; localStorage.removeItem(SR_ADDR_KEY); }
            showToast(d.error || 'Could not add this address to the account', true, 2400);
            scRenderAddr(); scRenderSections();
            return;
        }
    }
    scRenderAddr();
    sc.payKey = '';
    if (sr.cart.lines.length) srSyncCart();
}

/* ── address share link -> on the account -> selected (same path as the bot) ─────────── */

let scAddrLinkBusy = false;

async function scAddAddrByLink() {
    const input = scEl('scAddrLinkInput'), btn = scEl('scAddrLinkBtn');
    if (!input) return;
    const v = (input.value || '').trim();
    if (!v) { showToast('Paste an address link first', true); return; }
    if (!state.activeMobile) { showToast('Select an account first', true); return; }
    if (scAddrLinkBusy || sc.addrPending) return;
    scAddrLinkBusy = true;
    if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    sc.addrPending = 'Adding address to account';
    scRenderAddr(); scRenderSections();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);
    let d;
    try {
        d = await srJson('/api/cart/address_by_link', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal,
            body: JSON.stringify({ mobile: state.activeMobile, link: v, random_receiver: scPrefs().randomReceiver }),
        });
    } catch (e) {
        d = { success: false, error: e.name === 'AbortError' ? 'Swiggy took too long to answer. Try again.' : 'Network error' };
    } finally {
        clearTimeout(timer);
        scAddrLinkBusy = false;
        sc.addrPending = '';
        if (btn) btn.innerHTML = '<i class="fa-solid fa-arrow-right"></i>';
    }
    if (!d.success || !d.address || !d.address.id) {
        showToast(d.error || 'Could not add this address', true, 2400);
        scRenderAddr(); scRenderSections();
        return;
    }
    const base = d.saved || {};
    scUseAddr({ ...base, ...d.address, id: String(d.address.id), address_id: String(d.address.id),
        lat: d.address.lat || base.lat, lng: d.address.lng || base.lng }, base.id || '');
    sc.addrs = null;   // the address list changed: reload it next time the sheet opens
    input.value = '';
    showToast(d.existing ? 'Address already on account · selected' : 'Address added to account & selected', false, 1800);
    scRenderAddr(); scRenderSections();
    sc.payKey = '';
    if (sr.cart.lines.length) srSyncCart();
}

/* ── group cart link -> items in this cart ─────────── */

// newest request wins: a link sent while an older one is still loading replaces it, and the older reply is dropped
let scLinkSeq = 0;

async function scFetchGroupLink() {
    const input = scEl('scLinkInput');
    if (!input) return;
    const btn = (input.parentElement && input.parentElement.querySelector('.sc-link-btn-go')) || document.querySelector('.sc-link-btn-go');
    const v = (input.value || '').trim();
    if (!v) { showToast('Paste a group cart link first', true); return; }
    if (!srCartPoint()) { showToast('Select a location first', true); srOpenLocationSheet(); return; }
    const seq = ++scLinkSeq;
    if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    const ask = async leaveOld => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), leaveOld ? 45000 : 30000);   // never leave the field stuck on "loading"
        try {
            return await srJson('/api/cart/import_group', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal,
                body: JSON.stringify({ mobile: state.activeMobile, link: v, address_id: sr.addr?.addressId || '',
                    lat: srCartPoint().lat, lng: srCartPoint().lng, leave_old: !!leaveOld }),
            });
        } catch (e) {
            return { success: false, error: e.name === 'AbortError' ? 'Swiggy took too long to answer. Paste the link again.' : 'Network error' };
        } finally {
            clearTimeout(timer);
        }
    };
    let d = await ask(false);
    if (seq !== scLinkSeq) return;   // a newer link was sent meanwhile; this answer is stale
    if (!d.success && d.already_in_group) {
        // Swiggy keeps an account in one group cart at a time: leave the old one, then join this one
        showToast('Already part of another group cart · leaving it…', true, 2500, true);
        d = await ask(true);
        if (seq !== scLinkSeq) return;
    }
    if (d.success && d.left_old) showToast('Left old group cart · joining new group cart…', 'fa-arrows-rotate', 1800, true);
    if (btn) btn.innerHTML = '<i class="fa-solid fa-arrow-right"></i>';
    if (!d.success) { showToast(d.error || 'Could not read that group cart', true); return; }
    if (!Array.isArray(d.items) || !d.items.length) { showToast('No items found in that group cart', true); return; }
    const rest = d.restaurant || {};
    const afterLeave = d.left_old ? 1900 : 0;   // let the "left old group cart" note show before the items toast

    const apply = replace => {
        if (replace) srResetCart();
        sr.cart.restaurant = rest;
        sr.cart.mobile = String(state.activeMobile);
        const ids = [];
        d.items.forEach(it => {
            const addons = it.addons || [];
            const variants = it.variants || [];
            const key = srLineKey(it.id, addons, variants);
            const line = sr.cart.lines.find(l => l.key === key);
            if (line) line.quantity += it.quantity;
            else sr.cart.lines.push({ key, id: it.id, name: it.name, image_id: it.image_id, price: it.price, is_veg: it.is_veg, addons, variants, quantity: it.quantity });
            ids.push(it.id);
        });
        input.value = '';
        srCartChanged(ids);
        const n = d.items.reduce((t, i) => t + i.quantity, 0);
        setTimeout(() => showToast(`${d.left_old ? 'Joined new group cart · ' : ''}${n} item${n > 1 ? 's' : ''} added from ${rest.name || 'the restaurant'}`, false, 1500), afterLeave);
        if (d.skipped && d.skipped.length) setTimeout(() => showToast(`Unavailable: ${d.skipped.join(', ')}`, true, 1500), afterLeave + 1700);
    };
    const other = sr.cart.restaurant && rest.id && String(sr.cart.restaurant.id) !== String(rest.id) && sr.cart.lines.length;
    if (other) {
        customConfirm('Replace cart items?', `Your cart has items from ${sr.cart.restaurant.name}. Clear it and use ${rest.name || 'this'}'s group cart?`, () => apply(true), 'Replace');
    } else {
        apply(false);
    }
}

// the search decides the delivery spot: the searched spot (or the saved address picked in search) is the cart's address
function scAddrFromSaved(a) {
    return {
        lat: Number(a.lat), lng: Number(a.lng),
        title: String(a.annotation || a.address_type || a.label || 'Saved address'),
        sub: scFullAddrText(a),
        addressId: a.is_global ? '' : String(a.address_id || a.id || ''),
        savedId: a.is_global ? String(a.id || '') : '',
        addr: a,
    };
}

function scAddrFromSpot(loc) {
    const text = loc.full || loc.sub || loc.title || '';
    return {
        lat: Number(loc.lat), lng: Number(loc.lng),
        title: String(loc.title || 'Searched location'),
        sub: text,
        addressId: '', savedId: '',
        addr: { lat: Number(loc.lat), lng: Number(loc.lng), formatted_address: text, area: loc.title || '' },
    };
}

// the account needs the address before Swiggy can place the order: add it now (once), only when ordering
async function scEnsureAddrId() {
    const a = sr.addr;
    if (!a || a.addressId) return true;   // already on the account (added when it was picked): nothing to check
    sc.addrPending = 'Adding address to account';
    scRenderAddr(); scRenderSections();
    // a saved address goes by its id: the server uses the stored copy (its own receiver number)
    const body = a.savedId ? { ...(a.addr || {}), id: a.savedId, is_global: true } : (a.addr || a);
    const d = await srJson('/api/cart/add_address_to_account', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: state.activeMobile, address: body, random_receiver: scPrefs().randomReceiver }),
    }).catch(() => ({ success: false, error: 'Network error' }));
    sc.addrPending = '';
    if (d.success && d.address && d.address.id) {
        const addr = d.saved ? { ...(a.addr || {}), ...d.saved, id: String(d.address.id), address_id: String(d.address.id) } : a.addr;
        sr.addr = { ...sr.addr, addressId: String(d.address.id), addr };
        try { localStorage.setItem(SR_ADDR_KEY, JSON.stringify(sr.addr)); } catch (e) { /* storage full */ }
        scRenderAddr();
        return true;
    }
    if (d.gone) { sr.addr = null; localStorage.removeItem(SR_ADDR_KEY); }
    showToast(d.error || 'Could not add this address to the account', true, 2400);
    scRenderAddr(); scRenderSections();
    return false;
}

// ── cooking request ───────────────────────────────────
// A small option under the items: add / edit a cooking request (e.g. "less spicy"). It is not shown on the cart
// once written; it goes to Swiggy with the cart (orderComment) and the order (orderComments), and shows on the
// order placed page, in order history and in the bot / channel order messages.
function scEditCooking() {
    let m = document.getElementById('scCookModal');
    if (!m) {
        m = document.createElement('div');
        m.id = 'scCookModal';
        m.className = 'confirm-backdrop hidden';
        m.innerHTML = `<div class="confirm-box" style="width:340px">
            <div class="confirm-ico"><i class="fa-solid fa-utensils"></i></div>
            <h3 class="confirm-title">Cooking request</h3>
            <p class="confirm-desc">The restaurant will try to follow it (e.g. less spicy, no onion).</p>
            <textarea id="scCookText" maxlength="200" rows="3" placeholder="e.g. Make it less spicy"
                style="width:100%;box-sizing:border-box;border:1px solid var(--border-color);border-radius:12px;padding:10px 12px;font:inherit;font-size:14px;background:var(--bg-main);color:var(--text-main);resize:none;margin:0 0 14px 0;outline:none"></textarea>
            <div class="confirm-btns">
                <button type="button" class="confirm-btn cancel" id="scCookRemove">Cancel</button>
                <button type="button" class="confirm-btn ok" id="scCookSave">Save</button>
            </div>
        </div>`;
        document.body.appendChild(m);
        m.addEventListener('click', e => { if (e.target === m) m.classList.add('hidden'); });
    }
    const ta = document.getElementById('scCookText');
    ta.value = sr.cart.cooking || '';
    const rm = document.getElementById('scCookRemove');
    rm.textContent = sr.cart.cooking ? 'Remove' : 'Cancel';
    rm.onclick = () => { m.classList.add('hidden'); if (sr.cart.cooking) scSetCooking(''); };
    document.getElementById('scCookSave').onclick = () => { m.classList.add('hidden'); scSetCooking(ta.value); };
    m.classList.remove('hidden');
    setTimeout(() => ta.focus(), 150);
}

function scSetCooking(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (t === (sr.cart.cooking || '')) return;
    sr.cart.cooking = t;
    srSaveCart();
    scRenderOrder();
    showToast(t ? 'Cooking request saved' : 'Cooking request removed', false, 1500);
    scLog('cooking_set', { len: t.length });
    if (sr.cart.lines.length && sr.cart.cartId) srSyncCart();   // Swiggy's cart gets it too (orderComment)
}

/* ── hooks from search.js ──────────────────────────── */

function scLinesKey() { return sr.cart.lines.map(l => l.key + 'x' + l.quantity).join(','); }

function scCartKey() {
    return sr.cart.cartId + '|' + scLinesKey();
}

// what the payment options were fetched for: this Swiggy cart, these quantities and this coupon
function scPayKeyNow() { return scCartKey() + '|' + (sr.cart.coupon?.code || ''); }

// the coupon list belongs to one restaurant on one account
function scCouponsFor() { return String(sr.cart.restaurant?.id || '') + '|' + String(state.activeMobile || ''); }

function scOnCartReset() {
    sc.coupons = null; sc.couponsKey = ''; sc.couponsFor = ''; sc.couponsAsked = ''; sc.couponsLoading = '';
    sc.pay = null; sc.autoKey = ''; sc.autoRetried = ''; sc.payKey = '';
    // a coupon change still out belongs to the old cart: its answer is dropped (scCouponAction) and it holds nothing back
    sc.couponBusy = false; sc.couponTok = null; sc.applyingCode = '';
    scOne.pending = null;
    if (state.activeTab === 'cart') scRender();
}

function scOnCartPriced(d) {
    // the One plan sent in the first update was refused: price the cart once more without it
    if (d && !d.success && !d.is_expired && sr.cart.preOne) { sr.cart.preOne = false; sr.cart.planId = ''; srSyncCart(); return; }
    if (d && d.success) sr.cart.preOne = false;
    if (!d || !d.success || !sr.cart.cartId) { scRenderSections(); return; }
    // a coupon change is running: it brings its own payment options, and nothing else is decided meanwhile
    if (sc.couponBusy) { scRenderSections(); return; }
    if (scOne.mobile !== String(state.activeMobile || '')) { scOne.pending = d; scOneLoad(); return; }
    if (scAutoAddOne()) return;
    const session = String(sr.cart.restaurant?.id || '');   // one auto-coupon try per restaurant cart, not per change
    const coupon = d.coupon || {};
    // auto-apply the highest discount once per restaurant cart, unless a coupon is already on or was removed.
    // One request does it all (coupon, the update that brings Free Cash back, payment options).
    if (!(coupon.code && coupon.valid) && !sr.cart.couponCode && sc.autoKey !== session && sc.declined !== session) {
        sc.autoKey = session;
        scApplyBest(true);
    } else {
        sc.autoKey = session;
        scQueueCheckoutData();   // payment options once the cart has settled, not once per tap
    }
    scRenderSections();
}

// payment options for the current cart, right after it is priced, and only on the cart tab.
// No extra wait: a burst of taps is already folded into one update-cart (450 ms in srCartChanged), so this runs
// once per settled price. The coupon list is fetched when the sheet opens; only a coupon already on (a reload, a
// restored cart) needs it now, once, because a card-only coupon locks UPI / cash through it (scCouponCardOnly).
function scQueueCheckoutData() {
    clearTimeout(sc.dataTimer);
    sc.dataTimer = setTimeout(() => {
        if (state.activeTab !== 'cart' || !sr.cart.cartId || sr.cart.syncing || sc.couponBusy) return;
        scLoadPayments();
        const f = scCouponsFor();
        if (sr.cart.coupon && sr.cart.coupon.valid && (!sc.coupons || sc.couponsFor !== f) && sc.couponsAsked !== f) {
            sc.couponsAsked = f;
            scPrefetchCoupons();
        }
    }, 0);
}

// the coupon list for this restaurant cart in the background (best coupon returns it on the other path)
async function scPrefetchCoupons() {
    const f = scCouponsFor(), key = scCartKey();
    const d = await scPost('/api/checkout/coupons');
    if (scCouponsFor() !== f || !d.success) return;   // another cart / account by now, or the call failed: keep what we have
    scKeepCoupons(d.coupons || [], scCartKey() === key ? key : '');
    const sheet = scEl('scCouponSheet');
    if (sheet && !sheet.classList.contains('hidden')) scRenderCoupons();
    scRenderSections();   // a card-only coupon now locks UPI / cash
}

function scKeepCoupons(list, key) {
    sc.coupons = list; sc.couponsKey = key; sc.couponsFor = scCouponsFor();
}

/* ── API calls ─────────────────────────────────────── */

function scBodyObj(extra = {}) {
    return {
        mobile: state.activeMobile, cart_id: sr.cart.cartId, address_id: sr.addr?.addressId || '',
        lat: srCartPoint()?.lat, lng: srCartPoint()?.lng, restaurant_id: sr.cart.restaurant?.id || '',
        cart_value: sr.cart.cartValue || sr.cart.bill?.item_total || 0, ...extra,
    };
}

function scBody(extra = {}) { return JSON.stringify(scBodyObj(extra)); }

const scPost = (url, extra) => srJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: scBody(extra) })
    .catch(() => ({ success: false, error: 'Network error' }));

function scTakeCart(d) {
    sr.cart.bill = d.bill; sr.cart.billLines = d.bill_lines || []; sr.cart.coupon = d.coupon; sr.cart.cartValue = d.cart_value;
    srSaveCart(); srUpdateCartBar();
}

/* ── coupon changes: one request ──────────────────────
   POST /api/checkout/price runs Swiggy's coupon call, the update-cart that names the result (it brings Free Cash
   back: apply / remove-coupon drop it) and the payment options in one server thread: one account read and one
   round trip instead of three or four. No update-cart is sent while it runs (srSyncCart folds taps into one after it). */

const SC_PRICE_MS = 90000;   // the chain can take a while: fetch-coupons, a few apply tries, the update, the options

async function scApplyBest(silent) { return scCouponAction('best', '', silent); }

async function scApply(code) { return scCouponAction('apply', code, false); }

// remove the applied coupon: this cart is priced and paid without it until its items change
async function scRemoveCoupon() {
    const code = sr.cart.coupon && sr.cart.coupon.valid ? sr.cart.coupon.code : '';
    if (!code || sc.couponBusy) return null;
    return scCouponAction('remove', code, false);
}

async function scCouponAction(action, code, silent) {
    if (!sr.cart.cartId || sc.couponBusy) return null;
    const tok = sc.couponTok = {}, epoch = sr.cartEpoch;
    sc.couponBusy = true; sc.couponEpoch = epoch; sc.applyingCode = action === 'apply' ? code : '';
    scRenderSections(); scRenderCoupons();
    const gone = () => sc.couponTok !== tok || sr.cartEpoch !== epoch;   // the cart was reset / the account switched meanwhile
    let d = null;
    try {
        // an update-cart still out lands first: two cart calls at once could drop the coupon
        if (sr.cart.syncing && sr.syncP) await sr.syncP;
        if (gone()) return null;
        if (!sr.cart.cartId || sr.cart.error || !sr.cart.bill) {   // that update failed: its error is on screen already
            if (!silent) showToast(sr.cart.error || 'Cart is not ready yet', true, 2200);
            return null;
        }
        const sent = { base: scContentBase(), lines: scLinesKey() };
        d = await scPriceCall(action, code);
        if (gone()) { d = null; return null; }
        scTakePriceAnswer(d, action, code, silent, sent);
        return d;
    } finally {
        if (sc.couponTok === tok) {
            sc.couponTok = null; sc.couponBusy = false; sc.applyingCode = '';
            // not really tried (no answer, or the server ran out of time): once more on a later price of this cart
            const rest = String(sr.cart.restaurant?.id || '');
            if (action === 'best' && !(d && d.best && d.best.tried) && sc.autoRetried !== rest) { sc.autoRetried = rest; sc.autoKey = ''; }
            // taps made meanwhile (and a Free Cash re-sync) go in one update now; else the options for the cart as it is
            if (sr.cart.resync || sr.cart.dirty) srSyncCart();
            else if (state.activeTab === 'cart' && sr.cart.cartId && !sr.cart.error && !scAutoAddOne()) scLoadPayments();
            scRenderSections(); scRenderCoupons();
        }
    }
}

async function scPriceCall(action, code) {
    if (!srCartPoint()) return { success: false, action_failed: true, error: 'Pick a delivery location first' };
    const body = JSON.stringify({ ...srCartBody(), ...scBodyObj(), action, code: code || '', want_payments: state.activeTab === 'cart' });
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), SC_PRICE_MS);   // our own signal turns the fetch wrapper's 60 s limit off
    let d;
    try {
        d = await srJson('/api/checkout/price', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: ctl.signal });
    } catch (e) {
        return { success: false, error: e && e.name === 'AbortError' ? 'Swiggy took too long to answer' : 'Network error' };
    } finally {
        clearTimeout(timer);
    }
    // a server without this route yet (a deploy in progress): the separate calls, same answer shape
    if (d && !d.success && d.detail === 'Not Found') return scPriceLegacy(action, code);
    return d;
}

async function scPriceLegacy(action, code) {
    if (action === 'best') {
        const b = await scPost('/api/checkout/best_coupon');
        if (b.is_expired) return b;
        const best = { tried: true, applied: !!b.success, code: b.success ? ((b.coupon || {}).code || '') : '', error: b.error || '' };
        // applied (Free Cash dropped): the update that names the code follows (free_cash_pending)
        return b.success ? { ...b, free_cash_pending: true, best }
            : { success: false, action_failed: true, error: b.error || '', coupons: b.coupons || null, best };
    }
    const a = await scPost(action === 'apply' ? '/api/checkout/apply_coupon' : '/api/checkout/remove_coupon', { code });
    if (a.is_expired) return a;
    return a.success ? { ...a, free_cash_pending: true } : { ...a, success: false, action_failed: true };
}

// the /api/checkout/price answer: the same priced-cart handling as srSyncCart (never another auto best coupon)
function scTakePriceAnswer(d, action, code, silent, sent) {
    d = d || {};
    // the ranked list best coupon fetched (an empty one only from a good answer: a failed fetch also says [])
    if (Array.isArray(d.coupons) && (d.coupons.length || d.success)) scKeepCoupons(d.coupons, scCartKey());
    if (!d.success) {
        if (d.is_expired) srTakePriced(d, '', '');   // session gone: shown like any failed price
        else {
            // Swiggy refused the coupon step (or the answer was lost): the bill and cart id stay. A refused call may
            // still have dropped Free Cash, so this cart is priced again on the next Cart-tab open; an unknown answer
            // is checked now (one update naming the coupon the cart has, which also undoes anything half done)
            sr.cart.pricedKey = '';
            // a refused best whose Free-Cash restore also failed says free_cash_pending: price it again now
            if (!d.action_failed || d.free_cash_pending) sr.cart.resync = true;
            if (!silent) {
                const why = action === 'apply' ? `${code} could not be applied` : action === 'remove' ? 'Could not remove the coupon'
                    : 'No coupon applies to this cart';
                showToast(d.error || why, true, action === 'remove' ? 2500 : 2200);
            }
        }
        srSaveCart(); srUpdateCartBar();
        const cartSheet = srEl('srCartSheet');
        if (cartSheet && !cartSheet.classList.contains('hidden')) srRenderCartSheet();
        return;
    }
    sr.cart.preOne = false;
    // free_cash_pending: the coupon is on but the update that names it failed, so Free Cash is not back yet: one more
    // update from here (it names the coupon the cart has now)
    srTakePriced(d, '', d.free_cash_pending ? '' : sent.base);
    if (d.free_cash_pending) sr.cart.resync = true;
    if (d.payments) {
        scTakePay(d.payments);
        sc.payKey = sr.cart.cartId + '|' + sent.lines + '|' + (sr.cart.coupon?.code || '');
    }
    const cp = sr.cart.coupon || {};
    if (action === 'best') {
        if (d.best && d.best.applied && cp.valid) {
            if (cp.discount > 0) showToast(`${cp.code} applied · ${scMoney(cp.discount)} off`, 'fa-ticket', 1800);
        } else if (!silent) showToast((d.best && d.best.error) || 'No coupon applies to this cart', true);
    } else if (action === 'apply') {
        if (cp.valid) {
            srCloseSheet(null, 'scCouponSheet');
            const codeEl = scEl('scCouponCode');
            if (codeEl) codeEl.value = '';
            showToast(`${cp.code || code} applied · ${scMoney(cp.discount)} off`, 'fa-ticket', 1800);
        } else showToast(`${code} could not be applied`, true, 2200);
    } else {
        sc.declined = String(sr.cart.restaurant?.id || '');   // do not auto-apply a coupon again in this restaurant cart
        showToast(`${code} removed`, 'fa-ticket', 1800);
    }
    srSaveCart(); srUpdateCartBar();
    const cartSheet = srEl('srCartSheet');
    if (cartSheet && !cartSheet.classList.contains('hidden')) srRenderCartSheet();
}

// stale-while-revalidate: the list already here shows at once; it is fetched again when it was for another cart state
async function scOpenCoupons() {
    const sheet = scEl('scCouponSheet'), listEl = scEl('scCouponList');
    if (!sheet || !listEl) return;
    sheet.classList.remove('hidden');
    const key = scCartKey(), f = scCouponsFor();
    const have = sc.coupons && sc.couponsFor === f;
    if (have) scRenderCoupons(); else listEl.innerHTML = srLoader('Loading coupons');
    if ((have && sc.couponsKey === key) || sc.couponsLoading === key) return;
    sc.couponsLoading = key;
    const d = await scPost('/api/checkout/coupons');
    if (sc.couponsLoading === key) sc.couponsLoading = '';
    if (scCouponsFor() !== f) return;   // another cart / account by now
    if (d.success) scKeepCoupons(d.coupons || [], scCartKey() === key ? key : '');
    else if (!have) scKeepCoupons([], '');   // shows "No coupons for this cart"; asked again next time
    if (!sheet.classList.contains('hidden')) scRenderCoupons();
    scRenderSections();
}

// the payment options answer (alone or inside /api/checkout/price), with the method kept usable
function scTakePay(d) {
    sc.pay = d && d.success ? d : { error: (d && d.error) || 'Could not load payment options' };
    if (sc.pay.upi && !sc.pay.upi.enabled && sc.pay.cod?.enabled) sc.method = 'cod';
    if (sc.pay.cod && !sc.pay.cod.enabled && sc.method === 'cod') sc.method = 'upi';
}

async function scLoadPayments() {
    if (!sr.cart.cartId || sc.couponBusy) return;   // a coupon change brings its own options
    const key = scPayKeyNow();
    if (sc.payKey === key && sc.pay) return;
    sc.payKey = key;
    sc.pay = { loading: true };
    scRenderSections();
    const d = await scPost('/api/checkout/payment_options');
    if (sc.payKey !== key) return;
    scTakePay(d);
    scRenderSections();
}

// A coupon made for card payments (its allowed methods are only cards, or "using ... card") locks UPI and cash.
function scCouponCardOnly() {
    const code = sr.cart.coupon && sr.cart.coupon.valid ? sr.cart.coupon.code : '';
    const c = code && (sc.coupons || []).find(x => x.code === code);
    if (!c) return '';
    const pm = String(c.payment || '').split(',').map(x => x.trim()).filter(Boolean);
    const text = `${c.subtitle || ''} ${c.description || ''}`;
    const only = pm.length > 0 && pm.every(x => /card/i.test(x) && !/upi|cod|cash|wallet|netbank/i.test(x));
    const using = /\b(using|on|with)\b[^.]{0,40}\b(?:(?:credit|debit)\s+)?cards?\b/i.test(text) && !/\b(upi|cod|cash|wallet|netbank)\b/i.test(text);
    return only || using ? code : '';
}

// the payment option as the buyer can use it now (a card-only coupon blocks UPI and cash)
function scPayOpt(key) {
    const m = sc.pay && sc.pay[key];
    if (!m) return m;
    const code = scCouponCardOnly();
    if (code && key !== 'card') return { ...m, enabled: false, coupon_locked: true, message: `Coupon ${code} works only with card payment` };
    return m;
}

// keep the chosen method usable: after a card coupon, pay by card
function scFixMethod() {
    if (!sc.pay || sc.pay.loading || sc.pay.error) return;
    const ok = k => (scPayOpt(k) || {}).enabled;
    if (ok(sc.method)) return;
    const next = ['card', 'upi', 'cod'].find(ok);
    if (next) sc.method = next;
}

function scPick(method) {
    const m = scPayOpt(method);
    if (m && !m.enabled) { showToast(m.message, true, 2200); return; }
    sc.method = method;
    scRenderSections();
}

/* ── placing the order: payment page + order placed page ── */

const SC_STATUS_STEPS = ['Placed', 'Confirmed', 'Preparing', 'On the way', 'Delivered'];

// the order fee is more than the wallet holds (the cached numbers; low ones are read again before refusing)
function scFeeLow() {
    const w = state.wallet;
    return !!w && w.fee > 0 && w.balance < w.fee;
}

// "Processing" shows at the tap. The server reads the balance fresh on place and refuses a low one, so the tap does
// not wait for a balance read; only cached numbers that already say "low" are read again first (a deposit in the bot
// may have come in since).
async function scPay() {
    const b = sr.cart.bill;
    if (!b || sc.placing) return;
    if (!sr.addr || !sr.addr.addressId) { showToast('Select a saved delivery address to order', true); scOpenAddrSheet(); return; }
    scFixMethod();
    const m = scPayOpt(sc.method);
    if (m && !m.enabled) { showToast(m.message, true); return; }
    if (sc.method === 'card') { const ce = scCardError(); if (ce) { showToast(ce, true, 2500); return; } }
    sc.placing = true; sc.pollStop = false;   // set before any wait: a second tap returns above, the button is disabled
    scRenderPayBar();
    showToast('Processing your order…', false, 1500);
    const prev = sc.order, mob = String(state.activeMobile || ''), cid = sr.cart.cartId;
    try {
        if (scFeeLow()) {
            await loadWallet(true);
            if (scFeeLow()) {
                sc.placing = false; scRenderPayBar();
                showToast(`Add ₹${state.wallet.fee} order fee from the bot (min ₹${state.wallet.min_deposit || 15} deposit)`, true, 2500);
                return;
            }
            // the account, the cart or the tab changed during the read: this tap is void
            if (String(state.activeMobile || '') !== mob || sr.cart.cartId !== cid || state.activeTab !== 'cart') {
                sc.placing = false; scRenderPayBar();
                return;
            }
        } else if (!state.wallet) loadWallet();   // no numbers yet (the first read failed): for the Pay button only, not awaited
        await scPlace({ held: true });
    } catch (e) {
        // the order already exists at Swiggy: never invite a second one
        if (sc.order && sc.order !== prev && sc.order.order_id) { showToast('Order created, check the Orders tab', true, 3500); return; }
        sc.placing = false; scRenderPayBar();
        showToast('Could not place the order, try again', true, 2500);
    }
}

// a later "already finalized" answer must not wipe what the first one told us
function scMerge(d) {
    if (!sc.order) return;
    const f = d && d.finalized;
    const keep = sc.order.finalized;
    Object.assign(sc.order, d);
    if (keep && (!f || f.already)) sc.order.finalized = { ...keep, ...(f || {}), address_deleted: keep.address_deleted || (f && f.address_deleted), address_deleting: keep.address_deleting || (f && f.address_deleting) };
}

async function scCall(path, extra = {}) {
    return srJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: scBody(extra) })
        .catch(() => ({ success: false, error: 'Network error' }));
}

// what the payment / success pages show, kept after the cart is cleared
function scSnapshot() {
    const c = sr.cart;
    return {
        restaurant: c.restaurant?.name || '',
        loc: sr.addr ? { title: sr.addr.title, sub: sr.addr.sub, addr: sr.addr.addr || null } : null,
        itemsHtml: c.lines.map(l => `
            <div class="sc-line sp-line">
                <div class="sc-line-info"><div class="sc-line-name">${srEsc(l.name)}</div>
                ${srLineExtras(l).length ? `<div class="sc-line-addons">${srEsc(srLineExtras(l).join(', '))}</div>` : ''}</div>
                <span class="sp-qty">× ${l.quantity}</span>
                <div class="sc-line-price">${srRs(srLinePrice(l) * l.quantity)}</div>
            </div>`).join(''),
        billHtml: scFullBillHtml(),
        name: state.activeSession?.name || '',
        phone: state.activeMobile,
        server: scServerSnap(),
    };
}

function scServerSnap() {
    const c = sr.cart, a = sr.addr?.addr || {};
    const cap = t => String(t || '').replace(/\b\w/g, ch => ch.toUpperCase());
    return {
        restaurant: c.restaurant?.name || '',
        account_name: state.activeSession?.name || '',
        items: c.lines.map(l => ({ name: l.name, quantity: l.quantity, price: srLinePrice(l) * l.quantity / 100, veg: !!l.is_veg, variants: (l.variants || []).map(v => v.name), addons: (l.addons || []).map(x => ({ name: x.name, price: (x.price || 0) / 100 })) })),
        bill_lines: (c.billLines || []).map(l => ({ label: SC_BILL_LABELS[l.key] || l.label, value: l.value, negative: !!l.negative, total: !!l.total })),
        coupon: c.coupon && c.coupon.valid ? c.coupon.code : '',
        cooking: String(c.cooking || '').trim(),
        address: {
            text: cap(scFullAddrText(a, sr.addr?.sub || '')),
            name: cap(a.receiver_name || a.name || state.activeSession?.name || ''),
            phone: scRecvPhone(a, state.activeMobile),
        },
    };
}

function scFullBillHtml() { return scBillHtml(); }

// blinkit_bot layout: "Deliver To" (short address) then "Receiver Contact" under a dashed line
function scAddrCardHtml(snap) {
    const l = snap.loc;
    if (!l) return '<div class="sp-muted">No address</div>';
    const a = l.addr || {};
    const cap = t => String(t || '').replace(/\b\w/g, ch => ch.toUpperCase());
    const name = cap(a.receiver_name || a.name || snap.name || 'Receiver');
    const phone = scRecvPhone(a, snap.phone);
    const text = scFullAddrText(a, l.sub || '');
    return `<div class="sp-addr">
        <div class="sp-addr-row"><span>Deliver To:</span><div>${srEsc(cap(text))}</div></div>
        <div class="sp-addr-row sp-addr-recv"><span>Receiver Contact:</span><div>${srEsc(name)}${phone ? ` | ${srEsc(phone)}` : ''}</div></div>
    </div>`;
}

// A coupon that works only with some UPI apps needs the order placed for one of them. The options loaded for exactly
// this cart and coupon already say which, so the server can skip its own payment-options lookup before placing.
function scUpiHint() {
    const cpn = sr.cart.coupon && sr.cart.coupon.valid ? sr.cart.coupon.code : '';
    if (sc.method !== 'upi' || !cpn || !sc.pay || sc.pay.loading || sc.pay.error || sc.payKey !== scCartKey() + '|' + cpn) return null;
    const ca = (sc.pay.upi && sc.pay.upi.coupon_apps) || [];
    if (ca.length && ca[0].package) return { app_package: ca[0].package, app_name: ca[0].name || '' };
    return { coupon_apps_checked: true };   // Swiggy said any UPI app works with this coupon
}

// opts.amount / opts.card: set when retrying after the user accepted a new price
// opts.held: scPay already shows "Processing" (sc.placing) and checked the card form; every way out here lets it go
async function scPlace(opts = {}) {
    const b = sr.cart.bill;
    const held = !!opts.held;
    if (!b) { if (held) { sc.placing = false; scRenderPayBar(); } return; }   // the bill went meanwhile (sync error, account switch)
    if (sc.placing && !held) return;
    if (!held && sc.method === 'card' && !opts.card) { const ce = scCardError(); if (ce) { showToast(ce, true, 2500); return; } }
    sc.placing = true; sc.pollStop = false;
    const amount = opts.amount ?? b.to_pay;
    const card = sc.method === 'card' ? (opts.card || { ...SC_CARD }) : null;
    scRenderPayBar();
    if (!(await scEnsureAddrId())) { sc.placing = false; scRenderPayBar(); return; }
    sc.order = { amount, method: sc.method, restaurant: sr.cart.restaurant?.name || '', snap: scSnapshot() };
    const pt = srCartPoint();
    sc.order.ctx = { mobile: state.activeMobile, cart_id: sr.cart.cartId, address_id: sr.addr?.addressId || '', lat: pt?.lat, lng: pt?.lng };
    scRenderPayBar();
    if (!held) showToast('Processing your order…', false, 1500);
    const hint = scUpiHint();
    const d = await scCall('/api/checkout/place', { amount, method: sc.method, snap: sc.order.snap.server,
        ...(hint || {}), ...(card ? { card } : {}) });
    // the Swiggy cart was used for an order (or refused one): it is priced again on the next Cart-tab open
    sr.cart.pricedKey = ''; srSaveCart();
    if (d.amount_changed) {
        sc.placing = false; scRenderPayBar();
        const price = scMoney(d.new_amount);
        customConfirm('This card is not eligible for this discount', `Pay without the coupon at ${price}?`,
            () => scPayWithoutCoupon(d.new_amount, card), `Pay ${price}`, null, 'Cancel');
        return;
    }
    if (sc.method === 'card') { SC_CARD.number = SC_CARD.cvv = SC_CARD.expiry = ''; }
    scLog('place_result', { ok: !!d.success, error: d.error || '', order_id: d.order_id || '', unconfirmed: !!d.unconfirmed,
        upi: !!d.upi_url, upi_pkg: d.upi_pkg || '', cod_check: d.cod_check || null, low_balance: !!d.low_balance,
        hint: hint ? (hint.app_package || 'any_app') : '' });
    if (!d.success) {
        sc.placing = false;
        if (d.low_balance) {
            // the server's fresh numbers: the button turns into "Add order fee"; the exact wallet follows quietly
            const w = state.wallet || {};
            state.wallet = { ...w, fee: Number(d.fee) || Number(w.fee) || 0, balance: d.balance != null ? Number(d.balance) : 0, _at: Date.now() };
            scRenderPayBar();
            showToast(d.error || `Add ₹${state.wallet.fee} order fee from the bot`, true, 2500);
            loadWallet(true).then(() => scRenderPayBar()).catch(() => {});
            return;
        }
        if (hint && !d.is_expired) sc.payKey = '';   // the next tap sends no app: the server looks it up itself
        scRenderPayBar();
        if (d.unconfirmed) {
            // the cash order exists at Swiggy but was not confirmed: don't let them place it twice blindly
            customConfirm('Order not confirmed yet', d.error, () => switchTab('orders'), 'Open Orders', null, 'Close');
            return;
        }
        showToast(d.error || 'Could not place the order', true, 3500);
        return;
    }
    scMerge(d);
    if (d.method === 'cod') { scOrderPlaced(); return; }
    scShowPaymentPage();
    if (d.method === 'card') scOpenBank();
    showToast(`Order #${d.order_id} created. Complete the payment`, false, 2500);
}

// the coupon was refused for this card: drop it, keep this cart on the bill without it, and pay at the new price
function scPayWithoutCoupon(amount, card) {
    sc.declined = String(sr.cart.restaurant?.id || '');
    sr.cart.couponCode = '';
    sr.cart.coupon = {};
    srSaveCart(); scRenderSections();
    showToast('Coupon removed', false, 1500);
    return scPlace({ amount, card });
}

/* payment page (UPI) */

function scShowPaymentPage() {
    const o = sc.order, payPage = scEl('scPayPage');
    if (!o || !payPage) return;
    const snap = o.snap || {};
    const card = o.method === 'card';
    const url = o.upi_url || '';
    const base = typeof BASE_PATH === 'string' ? BASE_PATH : '';
    const qr = url ? `${base}/api/pay/qr?u=${encodeURIComponent(url)}` : '';
    payPage.innerHTML = `
        <button type="button" class="sp-back" onclick="scLeavePayment()"><i class="fa-solid fa-arrow-left"></i> Back to Cart</button>
        ${card ? `<div class="card sp-qr-card">
            <div class="sp-title">Complete the card payment</div>
            <div class="sp-sub">Enter the OTP on your bank's page, then come back here</div>
            <div class="sp-amount">${scMoney(o.amount)}</div>
            <div class="sp-btns">
                <a href="#" onclick="scOpenBank(event)" class="sp-pay-btn"><i class="fa-solid fa-building-columns"></i> Open Bank Page</a>
                <button type="button" id="scCheckBtn" class="sp-check-btn" onclick="scCheckPaymentNow()"><i class="fa-solid fa-circle-check"></i> I&#39;ve Paid</button>
            </div>
            <div class="sp-wait" id="scPayState" style="display:none"></div>
        </div>` : `<div class="card sp-qr-card">
            <div class="sp-title">Scan to Pay with UPI</div>
            <div class="sp-sub">Pay with GPay, PhonePe, Paytm or any UPI App</div>
            <div class="sp-qr">${qr ? `<img src="${qr}" alt="UPI QR Code">` : '<i class="fa-solid fa-qrcode"></i>'}</div>
            <div class="sp-amount">${scMoney(o.amount)}</div>
            <div class="sp-btns">
                <a href="#" onclick="scOpenUpiApp(event)" class="sp-pay-btn"><i class="fa-solid fa-bolt"></i> Pay via UPI App</a>
                <button type="button" id="scCheckBtn" class="sp-check-btn" onclick="scCheckPaymentNow()"><i class="fa-solid fa-circle-check"></i> I&#39;ve Paid</button>
            </div>
            <div class="sp-wait" id="scPayState" style="display:none"></div>
        </div>`}
        <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-location-dot"></i> Selected Delivery Address</div>${scAddrCardHtml(snap)}</div>
        <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-basket-shopping"></i> Order Items Summary</div>${snap.itemsHtml || ''}</div>
        <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-file-invoice-dollar"></i> Bill Details Breakdown</div>${snap.billHtml || ''}</div>`;
    switchTab('payment');
    scStartWatch();
}

// the bank's 3-D Secure page needs a real browser tab (Telegram's in-app view can't hold the OTP flow)
function scOpenBank(e) {
    if (e) e.preventDefault();
    const u = sc.order && sc.order.auth_url;
    if (!u) { showToast('No bank page available', true); return; }
    const tg = window.Telegram && window.Telegram.WebApp;
    if (tg && tg.initData && tg.openLink) tg.openLink(u);
    else window.open(u, '_blank');
}

function scLeavePayment() {
    if (sc.order) { sc.order.left = true; scSavePending(); }   // back out: keep checking quietly, no page on reload
    sc.pollStop = true; sc.placing = false;   // the payment watch keeps running: a late payment still gets confirmed
    switchTab('cart');
}

// open the UPI app (same as blinkit_bot). Telegram's in-app browser can't open upi:// or intent://
// (ERR_UNKNOWN_URL_SCHEME), so inside Telegram open our /api/pay/upi page in the phone's real browser
// (openLink only takes https) and that page hands the payment to GPay / PhonePe / Paytm.
// sc.order.upi_pkg = the app the order was placed for (BHIM for a BHIM coupon); empty = let the phone choose
function scUpiPayPage(u, pkgArg) {
    const pkg = pkgArg !== undefined ? pkgArg : (sc.order && sc.order.upi_pkg);
    return window.location.origin + location.pathname.replace(/\/[^/]*$/, '') + '/api/pay/upi?u=' + encodeURIComponent(u)
        + (pkg ? '&pkg=' + encodeURIComponent(pkg) : '');
}

// Inside Telegram: first hand the plain upi:// link to the phone straight from the mini app (newer Telegram
// versions pass it to Android / iOS, which show the installed UPI apps; after paying the user is back in the bot).
// It is tried in a hidden iframe: when this Telegram version refuses the link nothing breaks, and the browser
// page (/api/pay/upi, which sends the user back to Telegram after paying) is the fallback. Whether the direct
// way worked is remembered per Telegram version + platform, so the next payment doesn't wait for the test.
const SC_DIRECT_KEY = 'swiggy_upi_direct2';
function scDirectKey(tg) { return SC_DIRECT_KEY + ':' + (tg.platform || '') + ':' + (tg.version || ''); }

function scTryDirectUpi(u, tg) {
    return new Promise(resolve => {
        let left = false, done = false;
        const mark = () => { if (document.hidden || !document.hasFocus()) left = true; };
        const finish = () => {
            if (done) return; done = true;
            document.removeEventListener('visibilitychange', mark);
            window.removeEventListener('blur', onBlur);
            try { f.remove(); } catch (e) { /* gone */ }
            resolve(left);
        };
        const onBlur = () => { left = true; };
        document.addEventListener('visibilitychange', mark);
        window.addEventListener('blur', onBlur);
        const f = document.createElement('iframe');
        f.style.display = 'none';
        f.src = u;
        document.body.appendChild(f);
        setTimeout(() => { mark(); finish(); }, 1600);
    });
}

async function scOpenUpiApp(e) {
    if (e) e.preventDefault();
    return scOpenUpi(sc.order && sc.order.upi_url, sc.order && sc.order.upi_pkg);
}

// open the UPI app for a upi:// link. pkg: the one app a coupon needs (BHIM for BHIMNEW), '' = the phone's own UPI app
// list. The Cart page and the bulk page both use it.
async function scOpenUpi(u, pkg) {
    pkg = pkg || '';
    if (!u || !u.startsWith('upi://')) { showToast('No UPI link available yet', true); return; }
    const tg = window.Telegram && window.Telegram.WebApp;
    if (tg && tg.initData && tg.openLink) {
        if (sc.upiOpening) return;
        const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || /android|ios/i.test(tg.platform || '');
        let known = null;
        try { known = localStorage.getItem(scDirectKey(tg)); } catch (err) { /* private mode */ }
        // a coupon locked to one app (BHIM) needs the package-specific link: only the browser page can do that
        if (mobile && !pkg && known !== '0') {
            sc.upiOpening = true;
            showToast('Opening your UPI apps…', false, 1500);
            let ok = await scTryDirectUpi(u, tg);
            if (!ok && /android/i.test((tg.platform || '') + navigator.userAgent)) {
                ok = await scTryDirectUpi('intent://' + u.slice('upi://'.length) + '#Intent;scheme=upi;end', tg);
            }
            sc.upiOpening = false;
            try { localStorage.setItem(scDirectKey(tg), ok ? '1' : '0'); } catch (err) { /* ignore */ }
            scLog('upi_direct', { ok, known });
            if (ok) return;   // the phone took it: the payment watch picks the payment up when they come back
        }
        scLog('upi_fallback_page', { pkg });
        tg.openLink(scUpiPayPage(u, pkg));
        showToast(pkg ? 'Opening BHIM…' : 'Opening your UPI apps…', false, 1500);
        return;
    }
    scLog('upi_open_browser', { ua: navigator.userAgent.slice(0, 120) });
    if (/Android/i.test(navigator.userAgent)) {
        // the phone's own UPI app chooser (package only for a coupon locked to one app)
        window.location.href = 'intent://' + u.slice('upi://'.length) + '#Intent;scheme=upi;' + (pkg ? 'package=' + pkg + ';' : '')
            + 'S.browser_fallback_url=' + encodeURIComponent(scUpiPayPage(u, pkg)) + ';end';
    } else if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
        window.location.href = u;
    } else {
        window.location.href = u;
        showToast('On a computer? Scan the QR code with your phone', false, 3000);
    }
}

function scPayState(html, bad) {
    const el = scEl('scPayState');
    if (!el) return;
    el.innerHTML = html || '';
    el.style.display = html ? 'flex' : 'none';
    el.classList.toggle('bad', !!bad);
}

// ── payment log (what this page did / showed, next to the server's raw log: core/paylog.py) ─────
// Sent in batches (25 events or 20 s of quiet); the outcomes go at once, and hiding / leaving the page sends the rest.
const SC_LOG_Q = [];
const SC_LOG_NOW = new Set(['place_result', 'order_confirmed', 'order_placed_shown', 'order_placed_quiet', 'pay_failed_shown', 'watch_timeout']);
function scLog(ev, data = {}) {
    try {
        const o = sc.order || {};
        SC_LOG_Q.push({
            ev, at: new Date().toISOString(), order_id: String(o.order_id || data.order_id || ''),
            mobile: String((o.ctx && o.ctx.mobile) || state.activeMobile || ''), txn_id: String(o.txn_id || ''),
            method: o.method || '', amount: o.amount, age_s: o.created_at ? Math.round((Date.now() - o.created_at) / 1000) : null,
            vis: document.visibilityState, tg: (window.Telegram && Telegram.WebApp) ? `${Telegram.WebApp.platform || ''} ${Telegram.WebApp.version || ''}` : '',
            ...data,
        });
        clearTimeout(sc.logTimer);
        if (SC_LOG_Q.length >= 25 || SC_LOG_NOW.has(ev)) scLogFlush();
        else sc.logTimer = setTimeout(scLogFlush, 20000);
    } catch (e) { /* logging must never break the payment */ }
}
function scLogFlush() {
    clearTimeout(sc.logTimer);
    if (!SC_LOG_Q.length) return;
    const events = SC_LOG_Q.splice(0, SC_LOG_Q.length);
    try {
        fetch('/api/paylog', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ events }) }).catch(() => {});
    } catch (e) { /* ignore */ }
}
document.addEventListener('visibilitychange', () => {
    if (sc.order && sc.order.order_id && sc.watchId) scLog(document.hidden ? 'page_hidden' : 'page_visible');
    if (document.hidden) scLogFlush();          // the user is going to the UPI app: send what we have now
});
window.addEventListener('pagehide', scLogFlush);

// ── payment watch ─────────────────────────────────────
// Checks the payment by itself until it is paid / failed (every 5s for 3 min, then every 10s, then 20s, up to
// 20 min; after the first 3 min at least 15s while the page is hidden), right away when the user comes back from the UPI app, and keeps going when they leave the payment page
// or reopen the app (the pending payment is kept in localStorage). Every call uses the account / cart / address
// the order was placed with, not whatever account is active now.
// Every 4th automatic check is a "deep" one: the server also reads the order's own record (read-only, no confirm
// on an order that may still be unpaid). order/confirm is only sent when the payment says paid, when the record
// shows the money arrived, or when the user taps the button (the sweeper on the server does the rest).
const SC_PAY_KEY = 'swiggy_pending_pay';
const SC_WATCH_MS = 20 * 60000;
const SC_CHECK_LABEL = `<i class="fa-solid fa-circle-check"></i> I've Paid`;

function scPayExtra(extra = {}) {
    const o = sc.order || {};
    return { ...(o.ctx || {}), txn_id: o.txn_id, order_id: o.order_id, method: o.method, ...extra };
}

function scSavePending() {
    try { if (sc.order) localStorage.setItem(SC_PAY_KEY, JSON.stringify(sc.order)); } catch (e) { /* full / private mode */ }
}

function scClearPending() {
    try { localStorage.removeItem(SC_PAY_KEY); } catch (e) { /* ignore */ }
}

// one check at a time: a second caller waits for the running one; a tap (asks the order too) still runs its
// own check afterwards unless the running one already answered paid / failed
async function scPayCheck(id, manual, deep) {
    const prev = sc.checkP;
    if (prev) {
        const r = await prev;
        if (!manual || prev.manual || (r && (r.paid || r.failed))) return r;
        if (sc.checkP && sc.checkP !== prev) return scPayCheck(id, manual, deep);
    }
    if (!sc.order || sc.order.order_id !== id) return null;
    const p = scCall('/api/checkout/payment_status', scPayExtra({ manual: !!manual, deep: !!deep }));
    p.manual = !!manual;
    sc.checkP = p;
    try {
        const d = await p;
        // logged when the outcome changes, and every 6th check (the server logs every payment_status request itself)
        const ent = { manual: !!manual, deep: !!deep, ok: !!(d && d.success), paid: !!(d && d.paid), failed: !!(d && d.failed),
            confirmed: !!(d && d.confirmed), unknown: !!(d && d.unknown), inconclusive: !!(d && d.inconclusive),
            order_failed: !!(d && d.order_failed), state: d && d.state, error: d && (d.error || d.detail || ''), expired: !!(d && d.is_expired) };
        const lg = sc.checkLog && sc.checkLog.id === id ? sc.checkLog : (sc.checkLog = { id, n: 0, last: '' });
        const out = [ent.ok, ent.paid, ent.failed, ent.confirmed, ent.unknown, ent.inconclusive, ent.order_failed, ent.state, ent.error, ent.expired].join('|');
        lg.n++;
        if (out !== lg.last || lg.n % 6 === 0) { lg.last = out; scLog('check', { ...ent, n: lg.n }); }
        return d;
    } finally { if (sc.checkP === p) sc.checkP = null; }
}

function scWatching(id) { return !!id && sc.watchId === id && !!sc.order && sc.order.order_id === id; }

function scStopWatch() {
    sc.watchId = null;
    clearTimeout(sc.watchTimer);
}

function scStartWatch() {
    if (!sc.order || !sc.order.order_id) return;
    const id = sc.order.order_id;
    if (!sc.order.created_at) sc.order.created_at = Date.now();
    scSavePending();
    sc.watchId = id; sc.watchN = 0;
    clearTimeout(sc.watchTimer);
    sc.watchTimer = setTimeout(() => scWatchTick(id), 4000);
    scLog('watch_start');
}

// handle a payment_status answer; true = finished (paid / failed / expired) or no longer watched
function scHandlePay(id, d) {
    if (!scWatching(id)) return true;
    if (!d) return false;
    if (d.is_expired) {
        scStopWatch();
        scLog('shown', { msg: 'session expired' });
        showToast(d.error || 'Session expired. Please login again.', true, 3500);
        return true;
    }
    if (!d.success) return false;
    scMerge(d);
    scSavePending();
    if (d.paid) { scStopWatch(); scConfirmOrder(d); return true; }
    if (d.failed) { scStopWatch(); scPayFailed('Payment failed. Any amount deducted is refunded.'); return true; }
    return false;
}

async function scWatchTick(id) {
    clearTimeout(sc.watchTimer);
    if (!scWatching(id)) return;
    const age = Date.now() - (sc.order.created_at || Date.now());
    if (age > SC_WATCH_MS) {
        scStopWatch(); scClearPending();
        scLog('watch_timeout');
        scPayState(`<i class="fa-solid fa-hourglass-half"></i> Payment not received. Paid already? Tap the button below or see the Orders tab.`);
        return;
    }
    sc.watchN = (sc.watchN || 0) + 1;
    const deep = age > 30000 && sc.watchN % 4 === 0;   // every 4th check also reads the order's own record
    const d = await scPayCheck(id, false, deep);
    if (scHandlePay(id, d)) return;
    if (d && d.inconclusive && scWatching(id)) {
        scPayState('<span class="sp-ring"></span> Verifying your payment with Swiggy... If you paid, don\'t pay again: we keep checking.');
    }
    clearTimeout(sc.watchTimer);
    // the first 3 minutes stay quick even while hidden: the user is in the UPI app, and only this page confirms that fast
    const base = age < 180000 ? 5000 : age < 600000 ? 10000 : 20000;
    sc.watchTimer = setTimeout(() => scWatchTick(id), document.hidden && age >= 180000 ? Math.max(base, 15000) : base);
}

// back from the UPI app (page visible again): check right away instead of waiting for the next tick
function scOnBack() {
    if (document.visibilityState !== 'visible' || !sc.watchId) return;
    if (Date.now() - (sc.lastBackCheck || 0) < 2500) return;
    sc.lastBackCheck = Date.now();
    scWatchTick(sc.watchId);
}
document.addEventListener('visibilitychange', scOnBack);
window.addEventListener('focus', scOnBack);

async function scCheckPaymentNow() {
    const btn = scEl('scCheckBtn');
    if ((btn && btn.disabled) || !sc.order) return;
    const id = sc.order.order_id;
    scLog('tap_check');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-rotate fa-spin"></i> Checking...'; }
    const reset = () => { const b = scEl('scCheckBtn'); if (b) { b.disabled = false; b.innerHTML = SC_CHECK_LABEL; } };
    if (!sc.watchId) { sc.watchId = id; sc.watchN = 0; sc.order.created_at = Date.now(); }   // the watch had run out: a tap brings it back
    const d = await scPayCheck(id, true, true);
    reset();
    if (!d) { showToast('Could not check the payment, try again', true, 2500); return; }
    if (d.is_expired || (d.success && (d.paid || d.failed))) {
        if (d.paid) showToast('Payment received', false, 2000);
        scHandlePay(id, d);
        return;
    }
    let msg;
    if (d.inconclusive) {
        // Swiggy could not be asked right now (busy / blocked connection): this is NOT "unpaid"
        msg = 'Could not verify the payment right now (Swiggy is slow). Rechecking automatically, don\'t pay again.';
        scPayState('<span class="sp-ring"></span> Verifying your payment with Swiggy... If you paid, don\'t pay again: we keep checking.');
    } else if (!d.success) msg = d.error || 'Could not check the payment, try again';
    else if (d.order_failed) msg = 'Swiggy has not received this payment. If money was deducted, your bank returns it automatically.';
    else msg = 'Payment not received yet. We keep checking automatically.';
    showToast(msg, true, 4000);
    scLog('shown', { msg });
    if (scWatching(id)) { clearTimeout(sc.watchTimer); sc.watchTimer = setTimeout(() => scWatchTick(id), 5000); }
}

// paid: confirm the order (the server may already have done it inside payment_status). A failed confirm is
// retried and the payment is never dropped: after the retries the watch goes on and asks the order itself.
// the "Order Placed" page only opens for the one still looking at this payment; someone who went back to work on
// another account just gets a toast (the bot + channel messages are sent by the server either way)
function scOnPayPage(o) {
    return !!(o && !o.left && state.activeTab === 'payment');
}

function scMarkAccountUsedLocal(mob) {
    if (!mob) return;
    const s = (state.sessions || []).find(x => String(x.mobile) === String(mob));
    if (s) {
        s.is_done = true;
        s.is_ordered = true;
        const nextCnt = Math.max(1, Number(s.order_count || s.orders_count || s.total_orders || 0));
        s.order_count = nextCnt;
        s.orders_count = nextCnt;
        s.total_orders = nextCnt;
        s.fc = null;
        if (window.renderAccountsList) renderAccountsList();
    }
}

function scPlacedOrQuiet() {
    if (scOnPayPage(sc.order)) { scOrderPlaced(); return; }
    const o = sc.order || {};
    scLog('order_placed_quiet', { order_id: o.order_id || '' });
    scStopWatch(); scClearPending();
    sc.placing = false;
    const mob = (o.ctx && o.ctx.mobile) || '';
    // the order used a Swiggy cart and may have bought One; the fee is taken: nothing of that is "fresh" any more
    if (sr.cart.pricedKey) { sr.cart.pricedKey = ''; srSaveCart(); }
    scOneForget(mob);
    if (window.markWalletStale) markWalletStale();
    const amt = o.amount ? ` · ${scMoney(o.amount)}` : '';
    showToast(`Order placed${mob ? ' on +91 ' + mob : ''}${o.order_id ? ' (#' + o.order_id + ')' : ''}${amt}`, 'fa-circle-check', 4000, true);
    scMarkAccountUsedLocal(mob);   // that account is used now (the server marked it too); the active account and cart stay untouched
    if (window.loadHourOrdersCount) { try { loadHourOrdersCount(); } catch (e) { /* ignore */ } }
    if (sc.order && sc.order.order_id === o.order_id) sc.order = null;
}

async function scConfirmOrder(d) {
    if (d && d.confirmed) { scLog('order_confirmed', { how: d.how || 'payment_status' }); scClearPending(); scPlacedOrQuiet(); return; }
    if (!sc.order) return;
    const id = sc.order.order_id;
    scPayState('<span class="sp-ring"></span> Payment received, confirming your order...');
    let r = null;
    for (let i = 0; i < 4; i++) {
        if (i) await new Promise(res => setTimeout(res, 3000));
        if (!sc.order || sc.order.order_id !== id) return;
        r = await scCall('/api/checkout/confirm', scPayExtra());
        scLog('confirm', { attempt: i + 1, ok: !!r.success, confirmed: !!r.confirmed, how: r.how || '', order_failed: !!r.order_failed,
            inconclusive: !!r.inconclusive, error: r.error || '', detail: r.detail || '', post_status: r.post_status || '' });
        if (r.success && r.confirmed) { scMerge(r); scClearPending(); scPlacedOrQuiet(); return; }
        if (r.is_expired) break;
        if (r.order_failed) {
            // the order's own record says Swiggy failed it: the money comes back by itself, say so plainly
            scPayFailed('Swiggy could not place this order. The amount is refunded automatically by Swiggy (usually within a few hours).');
            return;
        }
    }
    if (!sc.order || sc.order.order_id !== id) return;
    if (scOnPayPage(sc.order)) showToast('Payment received. Order confirmation is taking longer, still checking...', true, 3500);
    scPayState('<span class="sp-ring"></span> Payment received, confirming your order with Swiggy... Don\'t pay again: we keep checking.');
    sc.watchId = id; sc.watchN = 3;     // the next tick is a deep one (reads the order record)
    clearTimeout(sc.watchTimer);
    sc.watchTimer = setTimeout(() => scWatchTick(id), 8000);
}

function scPayFailed(msg) {
    sc.placing = false; sc.pollStop = true;
    scStopWatch(); scClearPending();
    scLog('pay_failed_shown', { msg });
    showToast(msg, true, 3500);
    scPayState(`<i class="fa-solid fa-circle-xmark"></i> ${srEsc(msg)} <button type="button" class="sp-retry" onclick="scLeavePayment()">Try again</button>`, true);
}

// app reopened (Telegram often closes the mini app while the user is in the UPI app): pick the payment up again
function scResumePending() {
    let o = null;
    try { o = JSON.parse(localStorage.getItem(SC_PAY_KEY) || 'null'); } catch (e) { /* bad json */ }
    if (!o || !o.order_id || !o.snap || Date.now() - (o.created_at || 0) > SC_WATCH_MS) { scClearPending(); return; }
    if (sc.order && sc.order.order_id) return;
    sc.order = o;
    if (o.left) { scLog('resume_pending_quiet'); scStartWatch(); return; }   // the user backed out: do not reopen the page
    scLog('resume_pending');
    try { scShowPaymentPage(); } catch (e) { scStartWatch(); }
    showToast(`Checking payment for order #${o.order_id}…`, false, 2500);
    scWatchTick(o.order_id);
}
document.addEventListener('DOMContentLoaded', () => setTimeout(scResumePending, 1500));

/* order placed page */

function scOrderPlaced() {
    if (!sc.order) return;
    scLog('order_placed_shown');
    sc.placing = false; sc.pollStop = false;
    scStopWatch(); scClearPending();
    const o = sc.order, snap = o.snap || {};
    const orderMob = (o.ctx && o.ctx.mobile) || state.activeMobile;
    scOneForget(orderMob);   // a ₹1 One plan in this order changes the status
    if (window.markWalletStale) markWalletStale();   // the fee is taken: the next wallet read goes to the server
    if (sr.cart.cooking) { sr.cart.cooking = ''; srSaveCart(); }
    scMarkAccountUsedLocal(orderMob);
    const fin = o.finalized || {};
    o.track = (fin.tracking_link || '').includes('/ofo/track/') ? fin.tracking_link : '';   // no fallback link: the real one or a Get link button
    scAfterOrderAddress(fin);
    // the cart stays after an order (like Toing): the same items can go again from another account. Only its Swiggy
    // side (cart id, bill, coupon, One plan) is dropped; it is priced again when the Cart tab is next opened.
    srCartEpochBump();   // an update-cart still out was for the cart that became this order
    Object.assign(sr.cart, { cartId: '', bill: null, billLines: [], coupon: null, couponCode: '', one: null, planId: '', oos: [], message: '', error: '', dirty: false, syncing: false, pricedKey: '', pricedAt: 0 });
    srSaveCart();
    scOnCartReset();
    srUpdateCartBar();
    const donePage = scEl('scDonePage');
    if (donePage) {
        donePage.innerHTML = `
            <div id="scConfetti" class="sp-confetti"></div>
            <div class="sp-hero">
                <div class="sp-check"><i class="fa-solid fa-check"></i><span></span></div>
                <h2>Order Placed!</h2>
                <div class="odp-rest"><i class="fa-solid fa-store"></i>${srEsc(o.restaurant)}</div>
                <p>${o.eta_min ? `Arriving in about ${srEsc(o.eta_min)} minutes 🛵` : 'Your food is on its way soon 🛵'}</p>
            </div>
            <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-file-invoice"></i> Order Information</div>
                <div class="sp-row"><span>Order ID</span><b><span class="sp-id">#${srEsc(o.order_id)}</span><button type="button" class="odk-copy" onclick="scCopy('${scJsAttr(o.order_id)}', 'Order ID copied')" title="Copy"><i class="fa-regular fa-copy"></i></button></b></div>
                <div class="sp-row"><span>Paid Via</span><b><span class="odk-pay">${o.method === 'cod' ? 'Cash on Delivery' : o.method === 'card' ? 'Card' : 'UPI'}</span></b></div>
                ${snap.server && snap.server.cooking ? `<div class="sp-row"><span>Cooking Request</span><b>${srEsc(snap.server.cooking)}</b></div>` : ''}
                <div class="sp-row"><span>Placed On</span><b>${srEsc(window.odTime ? odTime(Date.now()) : new Date().toLocaleString('en-IN'))}</b></div>
                <div class="sp-row"><span>Tracking</span><b id="scTrackCell">${scTrackCellHtml()}</b></div>
                <div class="sp-row" id="scDeRow"><span>Delivery Partner</span><b id="scDeName"><span class="od-muted">Not assigned yet</span></b></div>
                <div class="sp-row sp-dash"><span>Live status</span><b id="scLiveStatus">Placed</b></div>
            </div>
            <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-location-dot"></i> Delivery Address</div>${scAddrCardHtml(snap)}</div>
            <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-basket-shopping"></i> Ordered Items Summary</div>${snap.itemsHtml || ''}</div>
            <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-receipt"></i> Payment &amp; Bill Summary</div>${snap.billHtml || ''}</div>
            <button type="button" class="sp-btn primary sp-full" onclick="scCloseDone()"><i class="fa-solid fa-house"></i> Back to Home</button>`;
    }
    scRenderSteps(0);
    switchTab('success');
    scConfetti();
    scTrackStatus();
}

// the address this order used is deleted from the Swiggy account: tell the user and stop using it
function scAfterOrderAddress(fin) {
    // the server deletes every address on the Swiggy account in the background (the one this order used included)
    if (!fin.address_deleted && !fin.address_deleting) return;
    showToast('Addresses removed from account', false, 1500);
    addrCacheDropAll();   // the cached lists still show them: loaded again next time
    setTimeout(addrCacheDropAll, 10000);   // and once more after the background delete has finished
    if (sr.addr) {
        sr.addr = null;
        localStorage.removeItem(SR_ADDR_KEY);
        if (window.scRenderAddr) scRenderAddr();
    }
    sc.addrs = null;
}

// Tracking cell of the Order Placed page: the real link, or a Get link button until Swiggy gives it
function scTrackCellHtml() {
    if (sc.order && sc.order.track) return `<span class="od-trk"><button type="button" class="sp-track" id="scTrackLink" onclick="scOpenTrack()"><i class="fa-solid fa-location-crosshairs"></i> Track order</button>
                <button type="button" class="odk-copy" onclick="scCopy(sc.order.track, 'Tracking link copied')" title="Copy link"><i class="fa-regular fa-copy"></i></button></span>`;
    return `<button type="button" class="sp-track ghost" id="scGetLinkBtn" onclick="scGetLink()"><i class="fa-solid fa-arrows-rotate"></i> Get link</button>`;
}

function scSetTrack(link) {
    if (!sc.order || !link || !link.includes('/ofo/track/') || sc.order.track === link) return;
    sc.order.track = link;
    const cell = scEl('scTrackCell');
    if (cell) cell.innerHTML = scTrackCellHtml();
}

async function scGetLink() {
    const o = sc.order, btn = scEl('scGetLinkBtn');
    if (!o || (btn && btn.disabled)) return;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-arrows-rotate fa-spin"></i> Fetching…'; }
    const mob = (o.ctx && o.ctx.mobile) || state.activeMobile || '';
    let d = null;
    try {
        d = await (await fetch(`/api/order_link/${encodeURIComponent(mob)}/${encodeURIComponent(o.order_id)}`, { method: 'POST' })).json();
    } catch (e) { d = null; }
    if (d && d.success && d.tracking_link) { scSetTrack(d.tracking_link); showToast('Tracking link ready'); return; }
    const b = scEl('scGetLinkBtn');
    if (b) { b.disabled = false; b.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> Get link'; }
    showToast((d && d.error) || 'Could not get the link. Try again.', true);
}

// tracking link in the real browser (Telegram mini app too), copy helpers
function scOpenTrack() {
    if (!sc.order || !sc.order.track) return;
    if (window.odOpenLink) odOpenLink(sc.order.track); else window.open(sc.order.track, '_blank', 'noopener');
}

function scCopy(text, msg) {
    if (!text) return;
    (navigator.clipboard ? navigator.clipboard.writeText(String(text)) : Promise.reject()).then(() => showToast(msg, 'fa-circle-check')).catch(() => showToast(String(text), 'fa-copy'));
}

function scCloseDone() {
    sc.pollStop = true;
    switchTab('home');
}

function scConfetti() {
    fireConfetti(scEl('scConfetti'));
}

// celebration burst inside any .sp-confetti overlay box (order placed, rating completed)
function fireConfetti(box) {
    if (!box) return;
    const colors = ['#fc8019', '#10b981', '#00A3FF', '#f2d74e', '#e879f9', '#ff6b6b'];
    for (let i = 0; i < 44; i++) {
        const c = document.createElement('i');
        const sz = 5 + Math.random() * 6;
        c.style.cssText = `left:${Math.random() * 100}%;width:${sz}px;height:${sz}px;background:${colors[i % colors.length]};` +
            `border-radius:${Math.random() > .5 ? '50%' : '2px'};animation-duration:${2.2 + Math.random() * 2.2}s;animation-delay:${Math.random() * .8}s`;
        box.appendChild(c);
    }
    setTimeout(() => { box.innerHTML = ''; }, 6000);
}

// state = Swiggy's own code; the words are only used while it says nothing useful ("processing")
const SC_STATE_STEP = { delivered: 4, reached: 3, pickedup: 3, arrived: 2, assigned: 2, confirmed: 1 };
function scStepIndex(status, state) {
    const known = SC_STATE_STEP[String(state || '').toLowerCase()];
    if (known) return known;
    const t = String(status || '').toLowerCase();
    if (/deliver/.test(t) && !/out|way|will|partner|assign/.test(t)) return 4;
    if (/arrived|reached|out for|on the way|picked|pick|dispatch/.test(t)) return 3;
    if (/prepar|assign|restaurant|ready|transfer/.test(t)) return 2;
    if (/confirm|accept|process/.test(t)) return 1;
    return 0;
}

function scRenderSteps(idx) {
    const el = scEl('scSteps');
    if (el) el.innerHTML = SC_STATUS_STEPS.map((t, i) => `<div class="sc-ord-step ${i <= idx ? 'done' : ''}"><span></span><em>${t}</em></div>`).join('');
}

// only while this page is open and looked at: quick at first, every 20s for the first minutes, then every minute.
// Leaving the page stops it (the Orders tab loads fresh on open; the server watches the rider either way).
async function scTrackStatus() {
    if (!sc.order || !sc.order.order_id) return;
    const id = sc.order.order_id;
    const gap = i => i < 2 ? 5000 : i < 10 ? 20000 : 60000;
    for (let i = 0; i < 60 && !sc.pollStop && sc.order && sc.order.order_id === id; i++) {
        await new Promise(r => setTimeout(r, gap(i)));
        if (sc.pollStop || !sc.order || sc.order.order_id !== id || state.activeTab !== 'success') return;
        if (document.hidden) continue;   // nobody is looking: the next visible round updates it
        const d = await scCall('/api/checkout/order_status', { order_id: id });
        if (!d.success) continue;
        if (d.status) {
            const lbl = scEl('scLiveStatus');
            if (lbl) lbl.textContent = d.status + (d.eta && !d.final ? ' · ' + d.eta : '');
            scRenderSteps(d.final && /deliver/i.test(d.status) ? 4 : scStepIndex(d.status, d.state));
        }
        if (d.tracking_link) scSetTrack(d.tracking_link);
        const de = scEl('scDeName');
        if (de && (d.de_name || d.de_phone)) {
            const cap = t => String(t || '').toLowerCase().replace(/\b\w/g, ch => ch.toUpperCase());
            de.textContent = [cap(d.de_name || 'Delivery partner'), d.de_phone].filter(Boolean).join(' | ');
        }
        if (d.final) return;
    }
}

/* ── rendering ─────────────────────────────────────── */

// busy = a change is waiting to sync, the cart is syncing, or a coupon is being applied
function scBusy() { return !!(sr.cart.dirty || sr.cart.syncing || sc.couponBusy || sc.addrPending); }

function scRefresh() {
    if (scBusy()) { showToast('Cart is syncing, please wait…', false, 1400); return; }
    if (!sr.cart.lines.length) return;
    sc.payKey = '';
    srSyncCart();
}

function scRender() {
    const box = scEl('scCart');
    if (!box || state.activeTab !== 'cart') return;
    const c = sr.cart;
    if (!c.lines || !c.lines.length) {
        box.dataset.mode = 'empty';
        box.innerHTML = `
            <div class="full-page-empty compact">
                <div class="fpe-ring">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg>
                </div>
                <div class="fpe-title">Your cart is empty</div>
                <div class="fpe-sub">Search a restaurant and add dishes to see them here</div>
            </div>`;
        scRenderPayBar();
        return;
    }
    // build the sections once; afterwards each one updates in place (no full-page redraw)
    if (box.dataset.mode !== 'cart') {
        box.dataset.mode = 'cart';
        box.innerHTML = `
            <div class="sc-head">Your Order<span id="scOrderHead"></span></div>
            <div class="card sc-order">
                <div id="scOrderBody"></div>
            </div>
            <div id="scErrorBox"></div>
            <div id="scCouponBox"></div>
            <div id="scRandomBox"></div>
            <div id="scOneBox"></div>
            <div class="card sc-bill" id="scBillCard">
                <div class="sc-sec-head">
                    <span class="sc-card-title"><i class="fa-solid fa-receipt"></i> Bill Details</span>
                    <span id="scClaimSlot" class="sc-fc-slot"></span>
                    <button type="button" id="scBillRefresh" class="sc-refresh icon" onclick="scRefresh()" title="Refresh bill"><i class="fa-solid fa-arrows-rotate"></i></button>
                </div>
                <div id="scClaimBox"></div>
                <div id="scBillBody"></div>
            </div>
            <div class="card sc-pay" id="scPayCard">
                <div class="sc-card-title"><i class="fa-solid fa-wallet"></i> Payment Method</div>
                <div id="scPayBody"></div>
            </div>
            <div style="height:70px"></div>`;
    }
    scRenderOrder();
    scRenderSections();
}

function scRenderOrder() {
    const body = scEl('scOrderBody');
    if (!body) return;
    const c = sr.cart, r = c.restaurant || {};
    const count = c.lines.reduce((n, l) => n + l.quantity, 0);
    const total = c.lines.reduce((n, l) => n + srLinePrice(l) * l.quantity, 0);
    const head = scEl('scOrderHead');
    if (head) head.textContent = `${count} item${count > 1 ? 's' : ''} · ${srRs(total)}`;
    body.innerHTML = `
        <div class="sc-rest">
            <span class="sc-rest-img">${r.image ? `<img src="${srEsc(r.image)}" alt="" onerror="this.remove()">` : ''}<i class="fa-solid fa-store"></i></span>
            <span class="sc-rest-text"><b>${srEsc(r.name || '')}</b><small>${srEsc([r.area, r.sla && r.sla.toLowerCase()].filter(Boolean).join(' · '))}</small></span>
            <button type="button" class="sc-icon-btn" onclick="srClearCart()" title="Clear cart"><i class="fa-solid fa-trash-can"></i></button>
        </div>
        ${c.lines.map((l, i) => `
        <div class="sc-line ${(sr.cart.oos || []).includes(String(l.id)) ? 'oos' : ''}">
            <span class="sr-diet ${l.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
            <div class="sc-line-info">
                <div class="sc-line-name">${srEsc(l.name)}${(sr.cart.oos || []).includes(String(l.id)) ? '<span class="sc-oos">Out of stock</span>' : ''}</div>
                ${srLineExtras(l).length ? `<div class="sc-line-addons">${srEsc(srLineExtras(l).join(', '))}</div>` : ''}
            </div>
            <div class="sc-qty">
                <button type="button" onclick="srCartStep(${i},-1)"><i class="fa-solid ${l.quantity === 1 ? 'fa-trash-can' : 'fa-minus'}"></i></button>
                <span>${l.quantity}</span>
                <button type="button" onclick="srCartStep(${i},1)"><i class="fa-solid fa-plus"></i></button>
            </div>
            <div class="sc-line-price">${srRs(srLinePrice(l) * l.quantity)}</div>
        </div>`).join('')}
        <button type="button" class="sc-add-more sc-cook" onclick="scEditCooking()"><i class="fa-solid ${c.cooking ? 'fa-circle-check' : 'fa-utensils'}"></i> ${c.cooking ? 'Edit cooking request' : 'Add cooking request'}</button>`;
}

// everything below the item list: error, coupon, bill, payment, locks, pay bar
function scRenderSections() {
    if (state.activeTab !== 'cart' || !scEl('scBillBody')) return;
    const c = sr.cart, busy = scBusy();
    scEl('scErrorBox').innerHTML = c.error && !busy
        ? `<div class="sc-error"><i class="fa-solid fa-circle-exclamation"></i><span>${srEsc(c.error)}<small>Remove that item or re-add it from the menu, then try again.</small></span>
            <button type="button" onclick="scRefresh()">Retry</button></div>` : '';
    scEl('scCouponBox').innerHTML = scCouponCardHtml();
    scEl('scRandomBox').innerHTML = scRandomReceiverCardHtml();
    scEl('scOneBox').innerHTML = scOneCardHtml();
    if (scEl('scClaimSlot')) scEl('scClaimSlot').innerHTML = scClaimChipHtml();
    if (scEl('scClaimBox')) scEl('scClaimBox').innerHTML = scClaimMsgHtml();
    scEl('scBillBody').innerHTML = scBillHtml();
    // like blinkit_bot: payment choices only once the cart is settled
    const oos = (c.oos || []).length;
    if (oos && !busy && !c.error) {
        scEl('scErrorBox').innerHTML = `<div class="sc-error"><i class="fa-solid fa-box-open"></i><span>${oos} item${oos > 1 ? 's are' : ' is'} out of stock<small>Remove ${oos > 1 ? 'them' : 'it'} to continue with this order.</small></span></div>`;
    }
    // the bill stays readable; the payment card is what gets blocked until the new price is confirmed
    const lock = busy || !!(sc.pay && sc.pay.loading);
    const showPay = c.cartId && !c.error && c.bill;
    scEl('scPayCard').style.display = showPay ? '' : 'none';
    // restored cart / reset state: fetch the options now, unless an update, a coupon change or a priced cart waiting
    // for its One status is about to bring (or need) them
    if (showPay && !sc.pay && !busy && !scOne.pending) setTimeout(() => {
        if (state.activeTab === 'cart' && !sc.pay && !scBusy() && !scOne.pending) scLoadPayments();
    }, 0);
    if (showPay) {
        const ready = sc.pay && !sc.pay.loading;
        const inner = ready ? scPaymentHtml() : srLoader('Checking payment options');
        scEl('scPayBody').innerHTML = lock && ready
            ? `<div class="sc-updating"><div class="sc-updating-body">${inner}</div><span class="sc-updating-chip"><span class="ring sm"></span>Updating bill</span></div>`
            : inner;
    }
    ['scCartRefresh', 'scBillRefresh'].forEach(id => {
        const btn = scEl(id);
        if (!btn) return;
        btn.disabled = lock;
        btn.classList.toggle('locked', lock);
        const ic = btn.querySelector('i');
        if (ic) ic.classList.toggle('fa-spin', lock);
    });
    scRenderPayBar();
}

function scCouponCardHtml() {
    const cp = sr.cart.coupon || {};
    if (sc.couponBusy) {
        return `<div class="card sc-coupon busy"><span class="sc-coupon-ico"><i class="fa-solid fa-ticket"></i></span>
            <span class="sc-row-text"><b>Finding the best coupon</b><em>${srLoader('Checking offers for this cart')}</em></span></div>`;
    }
    if (cp.code && cp.valid) {
        return `<div class="card sc-coupon applied">
            <span class="sc-coupon-ico"><i class="fa-solid fa-tags"></i></span>
            <span class="sc-row-text"><b>Coupon '${srEsc(cp.code)}' applied</b><em>${scMoney(cp.discount)} off</em></span>
            <span class="sc-coupon-actions">
                <button type="button" class="sc-coupon-ibtn" title="Change coupon" aria-label="Change coupon" onclick="event.stopPropagation(); scOpenCoupons()"><i class="fa-solid fa-pen"></i></button>
                <button type="button" class="sc-coupon-ibtn danger" title="Remove coupon" aria-label="Remove coupon" onclick="event.stopPropagation(); scRemoveCoupon()"><i class="fa-solid fa-trash-can"></i></button>
            </span>
        </div>`;
    }
    return `<div class="card sc-coupon" onclick="${sr.cart.cartId && !sr.cart.error ? 'scOpenCoupons()' : ''}">
        <span class="sc-coupon-ico"><i class="fa-solid fa-ticket"></i></span>
        <span class="sc-row-text"><b>Apply coupon</b><em>${sr.cart.cartId && !sr.cart.error ? 'See offers for this restaurant' : sr.cart.error ? 'Available once the cart is priced' : 'Pricing your cart…'}</em></span>
        <i class="fa-solid fa-chevron-right sc-row-go"></i>
    </div>`;
}

/* ── Swiggy One (swiggy_one.har): plan sent as a subscription item on the cart ── */

const SC_ONE_PLAN_ID = '773';
const SC_ONE_MEMO_MS = 10 * 60 * 1000;   // as long as the server keeps it (account_cache)
const scOne = { mobile: '', active: null, pending: null };   // status of the active account; pending: a priced cart waiting for it
const scOneMem = {};      // mobile -> { active, at }: switching back to an account asks nothing
const scOneFlight = {};   // mobile -> its /one/status request: a fast A -> B -> C switch never waits on A's answer

function scOneAsk(mob) {
    const m = scOneMem[mob];
    if (m && Date.now() - m.at < SC_ONE_MEMO_MS) return Promise.resolve(m.active);
    if (scOneFlight[mob]) return scOneFlight[mob];
    return scOneFlight[mob] = srJson('/api/checkout/one/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: mob }) })
        .catch(() => ({})).then(d => {
            delete scOneFlight[mob];
            if (!d || !d.success) return null;
            scOneMem[mob] = { active: !!d.active, at: Date.now() };
            return !!d.active;
        });
}

// app.js calls this on an account switch when the cart has items: the cart open then finds the answer ready
window.scOnePrefetch = mobile => {
    const mob = String(mobile || '');
    return mob ? scOneAsk(mob) : Promise.resolve(null);
};

// an order (it may have bought One with the ₹1 plan) or a One purchase: that account is asked again next time
function scOneForget(mobile) {
    const mob = String(mobile || '');
    if (!mob) return;
    delete scOneMem[mob];
    if (scOne.mobile === mob) { scOne.mobile = ''; scOne.active = null; }
}

// the status is known: the ₹1 plan goes on if the account has no One, else a priced cart that waited goes on
function scOneSettle() {
    const p = scOne.pending; scOne.pending = null;
    if (scAutoAddOne()) return;
    scRenderSections();
    if (p) scOnCartPriced(p);
}

function scOneLoad() {
    const mob = String(state.activeMobile || '');
    if (!mob || scOne.mobile === mob) return Promise.resolve();
    const m = scOneMem[mob];
    if (m && Date.now() - m.at < SC_ONE_MEMO_MS) {
        scOne.mobile = mob; scOne.active = m.active;
        return Promise.resolve().then(scOneSettle);   // not inside the render that may have asked
    }
    return scOneAsk(mob).then(active => {
        if (String(state.activeMobile || '') !== mob || scOne.mobile === mob) return;   // another account by now
        scOne.mobile = mob; scOne.active = active;
        scOneSettle();
    });
}

function scOneCardHtml() {
    if (!sr.cart.lines.length || !sr.cart.cartId || sr.cart.error) return '';
    scOneLoad();
    if (scOne.mobile !== String(state.activeMobile || '') || scOne.active === null) return '';
    if (scOne.active) {
        return `<div class="card sc-one on"><span class="sc-one-logo"><b>ONE</b></span>
            <span class="sc-row-text"><b>Swiggy One active</b><em>Free deliveries and extra offers on this account</em></span></div>`;
    }
    const added = !!sr.cart.planId;
    return `<div class="card sc-one ${added ? 'on' : ''}">
        <span class="sc-one-logo"><b>ONE</b></span>
        <span class="sc-row-text"><b>${added ? 'Swiggy One added' : 'Add Swiggy One'} <span class="sc-one-price">₹1</span></b>
            <em>${added ? 'Included in your bill, pay together' : '3 months of free deliveries and extra offers'}</em></span>
        <button type="button" class="sc-one-btn ${added ? 'remove' : ''}" ${scBusy() ? 'disabled' : ''} onclick="scToggleOne()">${added ? 'Remove' : 'Add'}</button>
    </div>`;
}

// before the first update-cart: put the ₹1 One plan in it when the account has no One (no extra update later)
function scPreOne() {
    if (scOne.active !== false || scOne.mobile !== String(state.activeMobile || '')) return false;
    if (sr.cart.planId || !sr.cart.lines.length) return false;
    const key = scOneAutoKey();
    if (sr.cart.oneAuto === key) return false;
    sr.cart.oneAuto = key;
    sr.cart.planId = SC_ONE_PLAN_ID;
    sc.payKey = '';
    return true;
}

function scOneAutoKey() { return `${state.activeMobile}|${sr.cart.restaurant?.id || ''}`; }

function scAutoAddOne() {
    if (scOne.active !== false || scOne.mobile !== String(state.activeMobile || '')) return false;
    if (sr.cart.planId || sr.cart.error || !sr.cart.cartId || !sr.cart.lines.length) return false;
    const key = scOneAutoKey();
    if (sr.cart.oneAuto === key) return false;
    sr.cart.oneAuto = key;
    sr.cart.planId = SC_ONE_PLAN_ID;
    sc.payKey = '';
    showToast('Swiggy One added for ₹1', false, 1200);
    srSyncCart();
    return true;
}

// Claim 150 FC (handlers/fc_claim.py): the account hosts a group cart, three Toing accounts join and add the same items,
// then the cart is priced again. "Claimed" lives in this page only, for a few minutes (the group discount is short-lived).
const scClaim = { mobile: '', busy: false, doneAt: 0, error: '' };
const SC_CLAIM_SHOW_MS = 5 * 60 * 1000;
const scClaimDone = () => !!scClaim.doneAt && Date.now() - scClaim.doneAt < SC_CLAIM_SHOW_MS;
// the chip sits in the Bill Details header and copies Toing's "Claim ₹50 FC" chip (the .sc-fc-chip rules in style.css)
// Free Cash on the priced bill, in rupees (the group's Rs 150 comes in on the Free Cash row, key offerCashReward)
function scBillFreeCash() {
    let best = 0;
    (sr.cart && sr.cart.billLines || []).forEach(l => {
        if (l.key !== 'offerCashReward' && !/free\s*cash/i.test(String(l.label || ''))) return;
        const amt = Math.abs(parseFloat(String(l.value || '').replace(/[^0-9.]/g, ''))) || 0;
        if (amt > best) best = amt;
    });
    return best;
}
// the claim needs a cart of Rs 299 or more (the items, added up the way the cart header adds them); below that no chip shows
const SC_CLAIM_MIN_RS = 299;
function scCartRupees() {
    return (sr.cart.lines || []).reduce((n, l) => n + srLinePrice(l) * l.quantity, 0) / 100;
}
// the group's Free Cash this bill allows: ₹150, but never more than the items left after the coupon (₹309 − ₹160 = ₹149);
// the server uses the same rule (handlers/fc_claim.py fc_target / fc_applied)
function scFcTarget() {
    const b = sr.cart.bill || {};
    return Math.max(0, Math.min(150, Number(b.item_total || 0) - Number(b.coupon_discount || 0)));
}
function scFcClaimed() {
    const fc = scBillFreeCash(), t = scFcTarget();
    return fc >= 149 || (fc > 0 && t >= 1 && fc >= t - 1);   // the full ₹150 always counts (₹1 rounding)
}
const scRs0 = v => '₹' + Math.round(Number(v || 0));
function scClaimChipHtml() {
    if (!sr.cart || !sr.cart.cartId || !(sr.cart.lines || []).length) return '';
    if (scCartRupees() < SC_CLAIM_MIN_RS) return '';
    const mobile = String(state.activeMobile || '');
    if (scClaim.mobile !== mobile) Object.assign(scClaim, { mobile, busy: false, doneAt: 0, error: '' });
    if (scClaim.busy) return '<span class="sc-fc-chip busy"><i class="fa-solid fa-spinner fa-spin"></i> Claiming</span>';
    if (scClaimDone() || scFcClaimed()) {
        const amt = scBillFreeCash() || scClaim.fc || 150;   // the real amount: ₹150, or what the bill allows (₹149)
        return `<span class="sc-fc-chip done" title="Group Free Cash on this bill">Claimed ${scRs0(amt)} FC</span>`;
    }
    if (sr.cart.bill && Number(sr.cart.bill.item_total || 0) > 0 && scFcTarget() < 1) return '';   // the coupon covers the items: no Free Cash fits
    const disabled = scBusy() ? 'disabled' : '';
    return `<button type="button" class="sc-fc-chip" ${disabled} onclick="scClaimFc()" title="Claim ₹150 FC for this account"><i class="fa-solid fa-bolt"></i> Claim ₹150 FC</button>`;
}
// the error text of the last claim, under the bill header
function scClaimMsgHtml() {
    if (scClaim.busy || scClaimDone() || scFcClaimed() || !scClaim.error) return '';
    return `<div class="sc-claim-msg">${srEsc(scClaim.error)}</div>`;
}
async function scClaimFc() {
    if (scClaim.busy || scClaimDone() || scFcClaimed() || scCartRupees() < SC_CLAIM_MIN_RS || scBusy()) return;
    Object.assign(scClaim, { busy: true, error: '' });
    scRenderSections();
    // the Free Cash the bill has now (an account's own wallet Free Cash): the claim counts only what the group adds
    const body = { ...srCartBody(), ...scBodyObj(), fc_before: scBillFreeCash() };
    const d = await srJson('/api/claim_fc', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body) }).catch(() => ({ success: false, error: 'Network error' }));
    const ok = !!d.claimed;
    Object.assign(scClaim, { busy: false, doneAt: ok ? Date.now() : 0, fc: ok ? Number(d.free_cash || 0) : 0,
        error: ok ? '' : (d.error || 'Claim failed') });
    scRenderSections();
    if (ok) scRefresh();   // the bill now carries the group discount: price the cart again
}

function scToggleOne() {
    if (scBusy()) return;
    sr.cart.oneAuto = scOneAutoKey();
    sr.cart.planId = sr.cart.planId ? '' : SC_ONE_PLAN_ID;
    showToast(sr.cart.planId ? 'Swiggy One added' : 'Swiggy One removed', false, 1200);
    sc.payKey = '';
    srSyncCart();
}

function scBillHtml() {
    const b = sr.cart.bill;
    const row = (label, v, cls = '') => v ? `<div class="sc-bill-row ${cls}"><span>${label}</span><span>${cls === 'save' ? '−' : ''}${scMoney(v)}</span></div>` : '';
    if (!b) {
        if (sr.cart.error && !scBusy()) return '<div class="sc-bill-fail">Final price shows once Swiggy accepts the cart</div>';
        return srLoader('Getting the final price from Swiggy');
    }
    // Swiggy's own bill rows (rendering_details) when present
    const lines = sr.cart.billLines || [];
    const num = v => { const s = String(v ?? ''); return /^[\d.,]+$/.test(s) ? scMoney(parseFloat(s.replace(/,/g, ''))) : srEsc(s); };
    const body = lines.length ? lines.map(l => `
        <div class="sc-bill-row ${l.total ? 'total' : ''} ${l.negative ? 'save' : ''}">
            <span>${srEsc(SC_BILL_LABELS[l.key] || l.label)}${l.note ? `<i class="sc-bill-note">${srEsc(l.note)}</i>` : ''}</span>
            <span>${l.strike ? `<s>${num(l.strike)}</s>` : ''}${l.negative ? '−' : ''}${num(l.value)}</span>
        </div>`).join('')
        : `${row('Item total', b.item_total)}${row('Discounts', b.discount, 'save')}${row('Delivery fee', b.delivery)}${row('GST & other charges', b.charges)}
           <div class="sc-bill-row total"><span>To Pay</span><span>${scMoney(b.to_pay)}</span></div>`;
    return body;
}

// card details live only in this form and in the one request that places the order; never saved
const SC_CARD = { number: '', name: '', expiry: '', cvv: '' };

function scCardFormHtml() {
    const f = (id, label, ph, extra = '') => `<label class="sc-card-f"><span>${label}</span>
        <input id="scCard_${id}" value="${srEsc(SC_CARD[id])}" placeholder="${ph}" ${extra} oninput="scCardInput('${id}', this)"></label>`;
    return `<div class="sc-card-form">
        ${f('number', 'Card number', '1234 5678 9012 3456', 'inputmode="numeric" autocomplete="cc-number" maxlength="23"')}
        ${f('name', 'Name on card', 'As printed on the card', 'autocomplete="cc-name"')}
        <div class="sc-card-row">
            ${f('expiry', 'Expiry', 'MM/YY', 'inputmode="numeric" autocomplete="cc-exp" maxlength="5"')}
            ${f('cvv', 'CVV', '•••', 'inputmode="numeric" type="password" autocomplete="cc-csc" maxlength="4"')}
        </div>
        <div class="sc-card-note"><i class="fa-solid fa-lock"></i> Sent straight to Swiggy's payment partner. We don't store card details.</div>
    </div>`;
}

function scCardInput(id, el) {
    let v = el.value;
    if (id === 'number') v = v.replace(/\D/g, '').slice(0, 19).replace(/(.{4})/g, '$1 ').trim();
    else if (id === 'expiry') { v = v.replace(/\D/g, '').slice(0, 4); if (v.length > 2) v = v.slice(0, 2) + '/' + v.slice(2); }
    else if (id === 'cvv') v = v.replace(/\D/g, '').slice(0, 4);
    else v = v.replace(/[^A-Za-z .'-]/g, '').slice(0, 40);
    SC_CARD[id] = v;
    if (el.value !== v) el.value = v;
}

function scCardError() {
    const num = SC_CARD.number.replace(/\D/g, '');
    if (num.length < 13) return 'Enter the card number';
    if (!SC_CARD.name.trim()) return 'Enter the name on the card';
    const m = SC_CARD.expiry.match(/^(\d{2})\/(\d{2})$/);
    if (!m || +m[1] < 1 || +m[1] > 12) return 'Enter the expiry as MM/YY';
    if (SC_CARD.cvv.length < 3) return 'Enter the CVV';
    return '';
}

function scPaymentHtml() {
    const p = sc.pay;
    scFixMethod();
    let body;
    if (sr.cart.error && !sr.cart.bill) body = '<div class="sc-bill-fail">Payment options show once the cart is priced</div>';
    else if (!sr.cart.cartId || !p || p.loading) body = srLoader('Checking payment options');
    else if (p.error) body = `<div class="sc-hint"><i class="fa-solid fa-circle-exclamation"></i> ${srEsc(p.error)}</div>`;
    else {
        // same layout as blinkit_bot's payment list: round icon, title, line under it, check radio
        const opt = (key, icon, title, sub) => {
            const m = scPayOpt(key) || { enabled: false, message: 'Not available' };
            const on = sc.method === key && m.enabled;
            return `<div class="sc-po ${on ? 'active' : ''} ${m.enabled ? '' : 'disabled'}" onclick="scPick('${key}')">
                <span class="sc-po-icon"><i class="fa-solid ${icon}"></i></span>
                <span class="sc-po-body"><span class="sc-po-title">${title}</span><span class="sc-po-sub ${m.enabled ? '' : 'bad'}">${srEsc(m.enabled ? sub : 'Not available · ' + m.message)}</span></span>
                <span class="sc-po-radio"><i class="fa-solid fa-check"></i></span>
            </div>`;
        };
        const apps = (p.upi && p.upi.apps || []).map(a => a.replace(/\s*UPI$/i, '')).slice(0, 3);
        const only = p.upi && p.upi.coupon_apps && p.upi.coupon_apps.length;   // the coupon works with these apps only
        body = `<div class="sc-po-list">
            ${opt('upi', 'fa-qrcode', 'UPI / QR', only ? `Pays with ${apps.join(', ')} only (coupon)` : apps.length ? `${apps.join(', ')} & any UPI app` : 'GPay, PhonePe, Paytm & any UPI app')}
            ${opt('card', 'fa-credit-card', 'Credit / Debit Card', 'Visa, Mastercard, RuPay · OTP at your bank')}
            ${sc.method === 'card' && (p.card || {}).enabled ? scCardFormHtml() : ''}
            ${opt('cod', 'fa-hand-holding-dollar', 'Cash on Delivery', 'Pay cash or ask for QR code when it arrives')}
        </div>`;
    }
    return body;
}

function scRenderPayBar() {
    let bar = scEl('scPayBar');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'scPayBar';
        bar.className = 'sc-pay-bar';
        document.body.appendChild(bar);
    }
    const b = sr.cart.bill;
    if (state.activeTab !== 'cart' || !sr.cart.lines.length) { bar.style.display = 'none'; return; }
    scFixMethod();
    const m = scPayOpt(sc.method);
    const busy = scBusy() || !!(sc.pay && sc.pay.loading);
    const placing = !!sc.placing;
    const base = !placing && b && !sr.cart.error && !busy && m && m.enabled && !(sr.cart.oos || []).length;
    const hasAddr = !!(sr.addr && sr.addr.addressId);
    const ready = base && hasAddr;
    const needAddr = base && !hasAddr;
    bar.style.display = 'flex';
    bar.innerHTML = `
        <div class="sc-pay-bar-left"><small>${sc.method === 'cod' ? 'Pay on Delivery' : sc.method === 'card' ? 'Pay by Card' : 'Pay using UPI'}</small><b>${b && !scBusy() ? scMoney(b.to_pay) : '—'}</b></div>
        <button type="button" class="sc-pay-btn${ready && scFeeLow() ? ' low' : ''}" ${ready || needAddr ? '' : 'disabled'} onclick="scPay()">${needAddr ? '<i class="fa-solid fa-location-dot"></i> Select Address' : placing ? '<i class="fa-solid fa-spinner fa-spin"></i> Processing' : busy ? '<i class="fa-solid fa-spinner fa-spin"></i> Updating' : ready && scFeeLow() ? '<i class="fa-solid fa-wallet"></i> Add order fee' : `${sc.method === 'cod' ? 'Place Order' : 'Pay Now'} <i class="fa-solid fa-arrow-right"></i>`}</button>`;
}

function scApplyTyped() {
    const codeEl = scEl('scCouponCode');
    if (!codeEl) return;
    const v = (codeEl.value || '').trim();
    if (!v) { showToast('Enter a coupon code first', true); return; }
    scApply(v.toUpperCase());
}

function scRenderCoupons() {
    const list = scEl('scCouponList');
    if (!list || !sc.coupons) return;
    const applied = sr.cart.coupon?.valid ? sr.cart.coupon.code : '';
    if (!sc.coupons.length) { list.innerHTML = '<div class="sr-empty-line">No coupons for this cart</div>'; return; }
    const usable = sc.coupons.filter(c => c.applicable), locked = sc.coupons.filter(c => !c.applicable);
    const applying = sc.applyingCode || '';
    const row = c => {
        const on = applied === c.code;
        const safeCodeJs = scJsAttr(c.code);
        const action = on ? '<span class="sc-cpr-done"><i class="fa-solid fa-circle-check"></i></span>'
            : c.applicable ? (applying === c.code
                ? '<button type="button" class="sc-cpr-apply busy" disabled><i class="fa-solid fa-spinner fa-spin"></i> Applying...</button>'
                : `<button type="button" class="sc-cpr-apply" ${sc.couponBusy ? 'disabled' : ''} onclick="event.stopPropagation(); scApply('${safeCodeJs}')">Apply</button>`)
            : '<span class="sc-cpr-lock"><i class="fa-solid fa-lock"></i></span>';
        const tap = c.applicable && !on && !sc.couponBusy ? ` onclick="scApply('${safeCodeJs}')"` : '';
        return `<div class="sc-cpr ${c.applicable ? '' : 'off'} ${on ? 'on' : ''} ${applying === c.code ? 'busy' : ''} ${c.applicable && !on ? 'tap' : ''}"${tap} title="${srEsc(c.description)}">
            <span class="sc-cpr-ico"><i class="fa-solid fa-ticket"></i></span>
            <span class="sc-cpr-text">
                <span class="sc-cpr-top"><b>${srEsc(c.code)}</b>${c.ribbon ? `<em>${srEsc(c.ribbon)}</em>` : ''}</span>
                <small>${srEsc(c.subtitle || c.description)}</small>
            </span>
            ${action}
        </div>`;
    };
    list.innerHTML =
        (usable.length ? `<div class="sc-cpr-head">Available coupons <span>${usable.length}</span></div>${usable.map(row).join('')}` : '') +
        (locked.length ? `<div class="sc-cpr-head">More offers <span>${locked.length}</span></div>${locked.map(row).join('')}` : '');
}

// leaving the tab hides the floating pay bar
(function scInit() {
    const orig = window.switchTab;
    window.switchTab = function (tabId, ...rest) {
        if (state.activeTab === 'success' && tabId !== 'success') sc.pollStop = true;   // the order status poll ends with the page
        // leaving the payment page any way (nav tab, back, account switch): the payment is still watched, quietly
        if (state.activeTab === 'payment' && tabId !== 'payment' && tabId !== 'success' && sc.order && !sc.order.left) {
            sc.order.left = true; scSavePending();
            sc.pollStop = true; sc.placing = false;
            scLog('pay_page_left', { to: tabId });
        }
        orig(tabId, ...rest);
        if (tabId !== 'cart') { const bar = scEl('scPayBar'); if (bar) bar.style.display = 'none'; }
        if (tabId === 'payment' || tabId === 'success') {
            document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
            const n = scEl('nav-cart'); if (n) n.classList.add('active');
        }
    };
})();
