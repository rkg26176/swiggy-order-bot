window.__gbxBulkLoaded = true;
/**
 * GBX Swiggy Pro — Bulk tab (Tools): Bulk Order, up to 10 UPI orders at once.
 *
 * Select accounts -> Details (the cart by search or by group link, the same for all or per account; the address
 * saved or by link) -> Check (the server builds every cart and reads its Rs 150 Free Cash) -> FC (the carts of Rs 299+
 * without the Rs 150 are claimed in parallel, then priced again on the same cart) -> Pay (UPI, each payment polled
 * until the order is placed).
 *
 * Reset stops EVERYTHING of the running page: every request in flight is aborted (AbortController), every timer is
 * cleared, late answers are dropped (generation counter BK.gen), and the server marks the run reset so its unpaid
 * orders are never checked / finalized again (/api/bulk/reset).
 */

const BK_MAX = 10;
const BK_FC_RS = 150;
const BK_MIN_CART_RS = 299;
const BK_RUN_KEY = 'swiggy_bulk_run';
const BK_WATCH_MS = 20 * 60 * 1000;
const BK_STEPS = ['select', 'setup', 'check', 'fc', 'pay'];
const BK_STEP_LABELS = ['Select', 'Details', 'Check', 'FC', 'Pay'];
const BK_SUBS = {
    select: 'Select accounts to order with',
    setup: 'Add cart, address & payment details',
    check: 'Check carts & Free Cash',
    fc: 'Adding the ₹150 Free Cash',
    pay: 'Pay & track orders',
};
// outline icons (same look as the app's line icons)
const BK_SVG = {
    home: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5"/></svg>',
    card: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M2 10h20"/><path d="M6 15h4"/></svg>',
};

let bkRealSave = null;

const BK = {
    view: 'home', _view: '', gen: 0, ctl: new Set(), timers: new Set(),
    q: '', tab: 'fresh',
    ord: null,
    pick: null,      // { for: 'all' | mobile, snap } while the user adds items on the Search page
    qr: '',
    detail: '',      // mobile whose order page (QR, pay, items, bill) is open
    keepView: false,
};

function bkNewOrd() {
    return {
        step: 'select', sel: new Set(), sameCart: true, sameAddr: true,
        cartMode: 'search', addrMode: 'saved',        // shared modes: cart 'search' | 'link', address 'saved' | 'link'
        cart: null, cartLink: '',
        addrPick: '', addrLink: '', addrLinked: null,
        per: {},                                       // mobile -> { cart, cartMode, cartLink, addr, mode, link, linked }
        saved: null, savedLoading: false,
        runId: '', acc: {}, tick: new Set(), busy: false,
        fcRunning: false, fcDone: false, fcList: [], edit: '',
    };
}
BK.ord = bkNewOrd();

/* ── plumbing: abortable requests, tracked timers, stale-answer guard ── */

async function bkPost(url, body, gen = BK.gen) {
    const ctl = new AbortController();
    BK.ctl.add(ctl);
    try {
        const res = await fetch(url, { method: body === undefined ? 'GET' : 'POST', signal: ctl.signal,
            headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        let d = {};
        try { d = await res.json(); } catch (e) { /* not json */ }
        if (!res.ok && !d.error) d.error = d.detail || `Request failed (${res.status})`;
        return gen === BK.gen ? d : null;          // reset meanwhile: drop the answer
    } catch (e) {
        return gen === BK.gen ? { success: false, error: e.name === 'AbortError' ? 'Stopped' : 'Network error' } : null;
    } finally { BK.ctl.delete(ctl); }
}

function bkLater(fn, ms) {
    const t = setTimeout(() => { BK.timers.delete(t); fn(); }, ms);
    BK.timers.add(t);
    return t;
}

function bkStopAll() {
    BK.gen++;
    BK.ctl.forEach(c => { try { c.abort(); } catch (e) { /* done */ } });
    BK.ctl.clear();
    BK.timers.forEach(t => clearTimeout(t));
    BK.timers.clear();
}

async function bkPool(list, limit, fn) {
    let i = 0;
    const gen = BK.gen;
    const worker = async () => { while (i < list.length && gen === BK.gen) { const x = list[i++]; await fn(x); } };
    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
}

const bkE = s => (typeof srEsc === 'function' ? srEsc(s) : String(s ?? ''));
const bkRs = v => '₹' + (Math.round(Number(v || 0) * 100) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const bkAcc = m => (state.sessions || []).find(s => String(s.mobile) === String(m)) || { mobile: m };
const bkAll = () => (state.sessions || []).filter(s => s && s.mobile);
const bkPer = m => {
    const o = BK.ord;
    if (!o.per[m]) o.per[m] = { cart: null, cartMode: 'search', cartLink: '', addr: '', mode: '', link: '', linked: null };
    return o.per[m];
};

/* ── the accounts list (the order's account picker) ── */

function bkTabs() { return [['fresh', 'Fresh'], ['used', 'Used'], ['all', 'All']]; }

// Fresh / Used = the app-wide rule (accIsOrdered in app.js: an order placed or marked Used -> Used)
function bkInTab(s, tab) {
    if (tab === 'fresh') return !accIsOrdered(s) && !accIsExpired(s);
    if (tab === 'used') return accIsOrdered(s);
    return true;
}

function bkList() {
    const q = BK.q.toLowerCase().trim();
    return bkAll().filter(s => bkInTab(s, BK.tab) && (!q || String(s.mobile).includes(q) || String(s.name || '').toLowerCase().includes(q)))
        .sort((a, b) => (accIsExpired(a) - accIsExpired(b)));
}

function bkTabsHtml() {
    return bkTabs().map(([k, l]) => `<button type="button" class="bk-fchip ${BK.tab === k ? 'on' : ''}" onclick="bkSetTab('${k}')">${l} <b>${bkAll().filter(s => bkInTab(s, k)).length}</b></button>`).join('');
}

function bkSetTab(t) { BK.tab = t; bkRender(); }
function bkSearch(v) { BK.q = v; bkRenderList(); }
function bkClearSearch() { BK.q = ''; const i = document.getElementById('bkQ'); if (i) { i.value = ''; i.focus(); } bkRenderList(); }

function bkEligible(s) { return !accIsExpired(s); }

function bkToggle(m) {
    const s = bkAcc(m), sel = BK.ord.sel;
    if (BK.ord.step !== 'select') return;
    if (accIsExpired(s)) { showToast(`+91 ${m} login expired`, true); return; }
    if (sel.has(m)) sel.delete(m);
    else {
        if (sel.size >= BK_MAX) { showToast(`Up to ${BK_MAX} accounts per bulk order`, true, 2000); return; }
        sel.add(m);
    }
    bkRenderList();
}

// Select all works on the tab the user is on, capped at BK_MAX
function bkSelectAll() {
    const sel = BK.ord.sel;
    const pool = bkList().filter(bkEligible).map(s => String(s.mobile));
    const allIn = pool.length && pool.every(m => sel.has(m));
    if (allIn) pool.forEach(m => sel.delete(m));
    else {
        for (const m of pool) {
            if (sel.size >= BK_MAX) break;
            sel.add(m);
        }
        if (pool.some(m => !sel.has(m))) showToast(`Selected up to ${BK_MAX} accounts`, false, 1600);
    }
    bkRenderList();
}

function bkClearSel() { BK.ord.sel.clear(); bkRenderList(); }

function bkEmpty(icon, title, sub) {
    return `<div class="full-page-empty bk-empty-st"><div class="fpe-ring"><i class="fa-solid ${icon}"></i></div>
        <div class="fpe-title">${title}</div><div class="fpe-sub">${sub}</div></div>`;
}

function bkRowHtml(s) {
    const m = String(s.mobile), sel = BK.ord.sel.has(m), exp = accIsExpired(s);
    const title = !exp && s.name ? formatTitleCase(s.name) : `+91 ${m}`;
    const sub = exp ? 'Login expired' : s.name ? `+91 ${m}` : 'Swiggy account';
    const pill = exp ? '' : accIsOrdered(s) ? '<span class="bk-pill-tag used">Used</span>' : '<span class="bk-pill-tag ok">Fresh</span>';
    return `<div class="bk-acc ${sel ? 'sel' : ''} ${exp ? 'off' : ''}" onclick="bkToggle('${m}')">
        <div class="acc-avatar ${exp ? 'expired' : ''}"><i class="fa-solid ${exp ? 'fa-user-slash' : 'fa-user'}"></i></div>
        <div class="bk-acc-main"><div class="bk-num">${bkE(title)}</div><div class="bk-sub ${exp ? 'bad' : ''}">${bkE(sub)}</div></div>
        ${pill}<span class="bk-radio"><i class="fa-solid fa-check"></i></span>
    </div>`;
}

function bkPickerHtml() {
    return `<div class="bk-findbox">
            <div class="bk-search">
                <span class="bk-search-ic"><i class="fa-solid fa-magnifying-glass"></i></span>
                <input type="text" id="bkQ" placeholder="Search accounts" value="${bkE(BK.q)}" oninput="bkSearch(this.value)">
                <button type="button" class="bk-search-x" aria-label="Clear" onclick="bkClearSearch()"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div class="bk-fchips">${bkTabsHtml()}</div>
            <div class="bk-actions" id="bkActs"></div>
        </div>
        <div class="bk-list" id="bkList"></div>`;
}

function bkActionsHtml() {
    const canAll = bkList().some(bkEligible);
    const n = BK.ord.sel.size;
    return (canAll ? '<button type="button" class="bk-link" onclick="bkSelectAll()"><i class="fa-solid fa-check-double"></i> Select all</button>' : '<span></span>')
        + (n ? '<button type="button" class="bk-link muted" onclick="bkClearSel()"><i class="fa-solid fa-rotate-left"></i> Clear</button>' : '');
}

function bkRenderList() {
    const box = document.getElementById('bkList');
    if (!box) { bkRender(); return; }
    const list = bkList();
    const q = BK.q.trim();
    const emptyMap = {
        fresh: ['fa-user', 'No Fresh Accounts', 'Every account has ordered. Check the Used tab.'],
        used: ['fa-user', 'No Used Accounts', 'None of your accounts has ordered yet.'],
    };
    const [ico, t, sub] = q ? ['fa-magnifying-glass', 'Nothing Found', `No account matches "${bkE(q)}".`]
        : (emptyMap[BK.tab] || ['fa-user', 'No Accounts', 'Login an account first.']);
    box.innerHTML = list.length ? list.map(bkRowHtml).join('') : bkEmpty(ico, t, sub);
    const acts = document.getElementById('bkActs');
    if (acts) acts.innerHTML = bkActionsHtml();
    bkRenderDock();
}

/* ── render ── */

// the floating card / buttons live on <body>: inside the tab they would scroll away with a long list
function bkDockEl() {
    let d = document.getElementById('bkDock');
    if (!d) { d = document.createElement('div'); d.id = 'bkDock'; d.className = 'bk-dock'; document.body.appendChild(d); }
    return d;
}

function bkRender() {
    const root = document.getElementById('bulkRoot');
    if (!root) return;
    const o = BK.ord;
    const key = BK.view + ':' + (BK.view === 'order' ? o.step + (BK.detail ? ':d:' + BK.detail : '') : '');
    const anim = key !== BK._view;
    BK._view = key;
    let html = '';
    if (BK.view === 'home') html = bkHomeHtml();
    else if (BK.detail && o.acc[BK.detail]) html = bkDetailHtml(BK.detail);
    else html = bkOrderHtml();
    root.innerHTML = `<div class="bk-wrap ${anim ? 'anim' : ''} ${BK.view === 'home' ? 'home' : ''}">${html}</div>`;
    // the Bulk order takes the whole Tools tab: the offer cards go away while it is open
    const offers = document.getElementById('tlOffers');
    if (offers) offers.style.display = BK.view === 'order' ? 'none' : '';
    if (document.getElementById('bkList')) bkRenderList();
    bkRenderDock();
}

function bkHead(title, sub, idx, doneAhead) {
    const showReset = BK.view === 'order' && (BK.ord.step !== 'select' || BK.ord.sel.size || BK.ord.runId);
    return `<div class="bk-hero">
        <div class="bk-hero-row">
            <button type="button" class="bk-top-ic" onclick="bkStepBack()" title="Back" aria-label="Back"><i class="fa-solid fa-arrow-left"></i></button>
            <div class="bk-acc-main"><div class="bk-top-t"><i class="fa-solid fa-bolt"></i> ${title}</div><div class="bk-sub">${sub}</div></div>
            <span class="bk-hero-n">${idx + 1}<small>/${BK_STEPS.length}</small></span>
            ${showReset ? '<button type="button" class="bk-reset" onclick="bkAskReset()"><i class="fa-solid fa-rotate-left"></i> Reset</button>' : ''}
        </div>
        <div class="bk-prog" style="grid-template-columns:repeat(${BK_STEPS.length},1fr)">${BK_STEP_LABELS.map((t, i) => {
            const isDone = i < idx || doneAhead.includes(i);
            return `<div class="bk-prog-s ${isDone ? 'done' : i === idx ? 'on' : ''}"><span class="bk-prog-bar"></span><span class="bk-prog-t">${t}</span></div>`;
        }).join('')}</div>
    </div>`;
}

function bkOrderHtml() {
    const o = BK.ord;
    const idx = BK_STEPS.indexOf(o.step);
    const doneAhead = o.fcDone && idx < 3 ? [3] : [];   // the FC step is done once; the review after it shows that
    let body = '';
    if (o.step === 'select') body = bkPickerHtml();
    else if (o.step === 'setup') body = bkSetupHtml();
    else if (o.step === 'fc') body = bkFcHtml();
    else body = bkReviewHtml();                          // check, pay
    return bkHead('Bulk Order', BK_SUBS[o.step], idx, doneAhead) + body;
}

function bkContCard(n, title, sub, go, onclick) {
    return `<div class="bk-cont ${go ? '' : 'work'}" ${onclick ? `onclick="${onclick}"` : ''}>
        <span class="bk-cont-n">${n}</span>
        <div class="bk-acc-main"><div class="bk-cont-t">${title}</div><div class="bk-cont-s">${sub}</div></div>
        ${go ? `<span class="bk-cont-go">${go}</span>` : ''}</div>`;
}

// the accounts whose cart is Rs 299+ and has no Rs 150 Free Cash yet (the FC step claims them)
function bkFcList() {
    const o = BK.ord;
    return Object.keys(o.acc).filter(m => o.acc[m].res && o.acc[m].status === 'no_fc');
}

function bkRenderDock() {
    const dock = bkDockEl();
    const o = BK.ord;
    let html = '', card = false;
    if (state.activeTab === 'tools' && BK.view === 'order' && !BK.detail) {
        if (o.step === 'select' && o.sel.size) {
            const n = o.sel.size, used = [...o.sel].filter(m => accIsOrdered(bkAcc(m))).length;
            card = true;
            html = bkContCard(n, `Account${n === 1 ? '' : 's'} selected`,
                [n - used ? `${n - used} fresh` : '', used ? `${used} used` : '', `max ${BK_MAX}`].filter(Boolean).join(' · '),
                'Continue <i class="fa-solid fa-arrow-right"></i>', 'bkToSetup()');
        } else if (o.step === 'setup') {
            const why = bkSetupMissing();
            html = `<button class="bk-ghost" onclick="bkBack('select')"><i class="fa-solid fa-arrow-left"></i></button>
                <button class="bk-go ${why ? 'locked' : ''}" onclick="bkToCheck()">Check carts<i class="fa-solid fa-arrow-right"></i></button>`;
        } else if (o.step === 'check') {
            const ticked = [...o.tick].filter(m => o.acc[m] && o.acc[m].res);
            const total = ticked.reduce((n, m) => n + Number(o.acc[m].res.to_pay || 0), 0);
            const busy = Object.values(o.acc).some(a => a.state === 'prep');
            const noFc = bkFcList();
            if (noFc.length && !o.fcDone && !busy) {
                html = `<button class="bk-go bk-fc-go" onclick="bkFcStart()"><i class="fa-solid fa-bolt"></i>Add ₹150 FC in ${noFc.length} account${noFc.length === 1 ? '' : 's'}</button>
                    <button class="bk-link" onclick="bkSkipFc()">Skip, place without</button>`;
            } else {
                html = `<button class="bk-ghost" onclick="bkBack('setup')"><i class="fa-solid fa-arrow-left"></i></button>
                    <button class="bk-go ${busy || !ticked.length ? 'locked' : ''}" onclick="bkPlaceAll()">${busy ? '<i class="bk-spin"></i>Checking…' : `Place <b class="bk-n">${ticked.length}</b> · ${bkRs(total)}`}</button>`;
            }
        } else if (o.step === 'fc') {
            if (o.fcRunning) {
                const done = o.fcList.filter(m => ['done', 'failed'].includes(o.acc[m].fcState)).length;
                card = true;
                html = bkContCard('<span class="bk-spin"></span>', 'Adding the ₹150 FC', `${done} of ${o.fcList.length} done`, '', '');
            } else {
                const failed = o.fcList.filter(m => o.acc[m].fcState === 'failed').length;
                html = `<div class="bk-dockcol">${failed ? `<button class="bk-go" onclick="bkFcRetry()"><i class="fa-solid fa-rotate-right"></i>Retry ${failed} failed</button>` : ''}`
                    + `<button class="bk-go" onclick="bkFcDone()"><i class="fa-solid fa-arrow-right"></i>Continue</button></div>`;
            }
        } else if (o.step === 'pay') {
            const a = Object.values(o.acc).filter(x => x.state && x.state !== 'skip' && x.state !== 'ready');
            if (!a.some(x => x.state === 'pay' || x.state === 'placing')) html = `<button class="bk-go" onclick="bkNewOrder()"><i class="fa-solid fa-plus"></i>New bulk order</button>`;
        }
    }
    if (html) dock.innerHTML = html;
    dock.classList.toggle('card', card);
    dock.classList.toggle('show', !!html);
}

// header back: one step back (pay -> check stops every payment and checks the carts again)
function bkStepBack() {
    if (BK.detail) { bkCloseDetail(); return; }
    if (BK.view !== 'order') { bkGo('home'); return; }
    const o = BK.ord;
    if (o.step === 'select') { bkGo('home'); return; }
    if (o.step === 'setup') { bkBack('select'); return; }
    if (o.step === 'check') { bkBack('setup'); return; }
    if (o.step === 'fc') { if (!o.fcRunning) { o.step = 'check'; bkRender(); } return; }
    bkPayBack();
}

// leave the pay step: stop all checking, cancel the unpaid payments on the server, then check the carts again
// (the accounts already placed are left out)
async function bkPayBack() {
    const o = BK.ord;
    const placed = Object.keys(o.acc).filter(m => o.acc[m].state === 'placed');
    const run = o.runId;
    bkStopAll();
    bkCloseQr();
    BK.detail = '';
    if (run) fetch('/api/bulk/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run_id: run }) }).catch(() => {});
    localStorage.removeItem(BK_RUN_KEY);
    placed.forEach(m => o.sel.delete(m));
    o.runId = ''; o.acc = {}; o.tick = new Set(); o.busy = false; o.fcDone = false; o.fcList = [];
    if (!o.sel.size) { o.step = 'select'; bkRender(); showToast('All orders were placed', 'fa-circle-check', 1600); return; }
    if (placed.length) showToast(`${placed.length} placed order${placed.length > 1 ? 's' : ''} left out`, false, 1800);
    o.step = 'setup';
    await bkToCheck();
}

function bkGo(view) {
    if (view === 'order' && !bkAll().length) { showToast('Login an account first', true, 2400); return; }
    const fresh = view !== BK.view && view !== 'home';
    BK.view = view;
    if (fresh) { BK.tab = 'fresh'; BK.q = ''; }
    if (view === 'order' && BK.ord.step === 'setup') bkLoadSaved();
    bkRender();
}

function bkBack(step) {
    const o = BK.ord;
    if (o.fcRunning) { showToast('Adding the FC, one moment', false, 1400); return; }
    if (step === 'setup' && o.runId) {   // the checked carts belong to a run: going back drops that run
        const run = o.runId;
        bkStopAll();
        bkPost('/api/bulk/reset', { run_id: run }, BK.gen);
        o.runId = ''; o.acc = {}; o.tick = new Set(); o.fcDone = false; o.fcList = [];
    }
    o.step = step;
    if (step === 'setup') bkLoadSaved();
    bkRender();
}

/* ── home ── */

function bkHomeHtml() {
    const fresh = bkAll().filter(s => bkInTab(s, 'fresh')).length;
    const live = BK.ord.runId && Object.values(BK.ord.acc).some(a => a.state === 'pay');
    return `<div class="tl-offers bk-home">
            <button type="button" class="tl-offer" onclick="bkGo('order')">
                <span class="tl-offer-ico pulse"><i class="fa-solid fa-bolt"></i></span>
                <div class="tl-offer-text"><b>Bulk Order</b><small>Order from many accounts at once</small>
                    <span class="tl-pill">${live ? '<i class="bk-dot"></i>Payments running' : `<i class="fa-solid fa-bolt"></i>${fresh} fresh accounts`}</span></div>
                <div class="tl-offer-amt"><b>${BK_MAX}</b><small>max at once</small></div>
                <i class="fa-solid fa-chevron-right tl-offer-go"></i>
            </button>
        </div>`;
}

/* ── setup: the cart (by search or by group link) ── */

function bkCartFor(m) { return BK.ord.sameCart ? BK.ord.cart : bkPer(m).cart; }

function bkCartBox(c, forKey) {
    if (!c) return `<button class="bk-add" onclick="bkPick('${forKey}')"><i class="fa-solid fa-plus"></i><b>Add items</b></button>`;
    // the same pieces as the cart page: restaurant row, then each item with veg mark, options, quantity and price
    const r = c.restaurant || {};
    const lines = c.lines && c.lines.length ? c.lines : [];
    const n = lines.reduce((t, l) => t + l.quantity, 0);
    const extras = l => (typeof srLineExtras === 'function' ? srLineExtras(l) : []).filter(Boolean);
    return `<div class="bk-cartbox sc-like">
        <div class="sc-rest">
            <span class="sc-rest-img">${r.image ? `<img src="${bkE(r.image)}" alt="" onerror="this.remove()">` : ''}<i class="fa-solid fa-store"></i></span>
            <span class="sc-rest-text"><b>${bkE(r.name || 'Restaurant')}</b><small>${n} item${n > 1 ? 's' : ''} · ${bkRs(c.total)}</small></span>
            <button type="button" class="bk-mini" onclick="bkPick('${forKey}')"><i class="fa-solid fa-pen"></i> Edit</button>
        </div>
        ${lines.map(l => `<div class="sc-line">
            <span class="sr-diet ${l.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
            <div class="sc-line-info"><div class="sc-line-name">${bkE(l.name)}</div>
                ${extras(l).length ? `<div class="sc-line-addons">${bkE(extras(l).join(', '))}</div>` : ''}</div>
            <span class="bk-qty">× ${l.quantity}</span>
            <div class="sc-line-price">${bkRs(srLinePrice(l) * l.quantity / 100)}</div>
        </div>`).join('')}
    </div>`;
}

// the cart section: two cards, By search (default) and By link; the box below shows the cart for the card chosen
function bkModeHtml(forKey) {
    const o = BK.ord, p = forKey === 'all' ? null : bkPer(forKey);
    const mode = forKey === 'all' ? o.cartMode : p.cartMode;
    const cart = forKey === 'all' ? o.cart : p.cart;
    const link = forKey === 'all' ? o.cartLink : p.cartLink;
    const cards = `<div class="bk-modes">
        <button type="button" class="bk-mode ${mode === 'search' ? 'on' : ''}" onclick="bkCartMode('${forKey}', 'search')"><i class="fa-solid fa-magnifying-glass"></i> By search</button>
        <button type="button" class="bk-mode ${mode === 'link' ? 'on' : ''}" onclick="bkCartMode('${forKey}', 'link')"><i class="fa-solid fa-link"></i> By link</button></div>`;
    let box = '';
    if (mode === 'link') {
        box = `<div class="bk-inrow"><input class="bk-input" id="${forKey === 'all' ? 'bkCartLinkIn' : 'bkCartLink_' + forKey}" placeholder="Paste a Swiggy group cart link" value="${bkE(link || '')}" autocomplete="off">
            <button type="button" class="bk-in-go" onclick="bkCartLinkUse('${forKey}')">Use</button></div>`;
    }
    if (cart) box += bkCartBox(cart, forKey);
    else if (mode !== 'link') box += `<button class="bk-add" onclick="bkPick('${forKey}')"><i class="fa-solid fa-plus"></i><b>Add items</b></button>`;
    return cards + box;
}

function bkCartMode(forKey, mode) {
    const o = BK.ord;
    if (forKey === 'all') o.cartMode = mode; else bkPer(forKey).cartMode = mode;
    bkRender();
}

// a Swiggy group cart link -> its items, as the cart of the chosen card (the same read as the cart page)
async function bkCartLinkUse(forKey) {
    const o = BK.ord;
    const inp = document.getElementById(forKey === 'all' ? 'bkCartLinkIn' : 'bkCartLink_' + forKey);
    const link = String(inp ? inp.value : '').trim();
    if (!link) { showToast('Paste a group cart link first', true); return; }
    const addrId = forKey === 'all' ? bkSharedAddrId() : bkPer(forKey).addr;
    const addr = bkAddrObj(addrId, forKey);
    if (!addr || !addr.lat || !addr.lng) { showToast('Choose the delivery address first', true); return; }
    const reader = forKey === 'all' ? [...o.sel][0] : forKey;
    showToast('Reading the group cart…', false, 1400);
    const d = await bkPost('/api/cart/import_group', { mobile: reader, link, address_id: '',
        lat: Number(addr.lat), lng: Number(addr.lng), leave_old: false, keep_saved: true });
    if (!d) return;
    if (!d.success) {
        // a group this account already belongs to is never left from here: the user does that in the app
        showToast(d.already_in_group ? `${bkName(reader)} is already in another group cart: leave it in the app first` : (d.error || 'Could not read that group cart'), true, 3200, true);
        return;
    }
    const lines = (d.items || []).map(it => ({ key: srLineKey(it.id, it.addons || [], it.variants || []), id: it.id, name: it.name,
        image_id: it.image_id, price: it.price, is_veg: it.is_veg, addons: it.addons || [], variants: it.variants || [], quantity: it.quantity }));
    const cart = {
        restaurant: JSON.parse(JSON.stringify(d.restaurant || {})), lines, items: srItemsBody(lines),
        lat: Number(addr.lat), lng: Number(addr.lng), cooking: '',
        total: lines.reduce((t, l) => t + srLinePrice(l) * l.quantity, 0) / 100,
    };
    if (forKey === 'all') { o.cart = cart; o.cartLink = link; }
    else { const p = bkPer(forKey); p.cart = cart; p.cartLink = link; o.edit = forKey; }
    if (d.skipped && d.skipped.length) showToast(`Unavailable: ${d.skipped.join(', ')}`, true, 2400);
    else showToast(`${lines.reduce((t, l) => t + l.quantity, 0)} items added from ${d.restaurant.name || 'the restaurant'}`, false, 1600);
    bkRender();
}

function bkName(m) { const s = bkAcc(m); return s.name ? formatTitleCase(s.name) : `+91 ${m}`; }

/* ── setup: the address (saved, or by link) ── */

async function bkLoadSaved() {
    const o = BK.ord;
    if (o.saved || o.savedLoading) return;
    o.savedLoading = true;
    // the shared address cache ('none' = our saved addresses only, no Swiggy call): instant, refreshed quietly
    const d = await addrCached('none').catch(() => null);
    o.savedLoading = false;
    if (BK.ord !== o) return;   // a new order was started meanwhile
    o.saved = ((d && d.global_addresses) || []).filter(a => a.lat && a.lng);
    if (!o.addrPick && o.saved.length) o.addrPick = o.saved[0].id;
    if (!o.saved.length) o.addrMode = 'link';
    if (BK.view === 'order' && o.step === 'setup') bkRender();
}

function bkSaRow(a, on, onclick, tail) {
    const cap = t => String(t || '').replace(/\b\w/g, c => c.toUpperCase());
    const name = a.receiver_name || a.name || a.annotation || 'Address';
    const phone = a.receiver_mobile || a.phone || a.mobile || '';
    const fallback = a.display || a.formatted_address || a.address || '';
    const text = typeof scFullAddrText === 'function' ? scFullAddrText(a, fallback) : fallback;
    const tag = String(a.annotation || a.address_type || a.label || 'Home');
    return `<div class="bk-sa ${on ? 'sel' : ''}" ${onclick ? `onclick="${onclick}"` : ''}>
        <div class="bk-acc-main">
            <span class="addr-label ${tag.toLowerCase() === 'home' ? 'home' : 'work'} bk-sa-tag">${bkE(tag)}</span>
            <div class="bk-sa-name">${bkE(cap(name))}${phone ? ` <span>| +91 ${bkE(String(phone).replace(/\D/g, '').replace(/^91(?=\d{10}$)/, ''))}</span>` : ''}</div>
            <div class="bk-sa-addr">${bkE(cap(text))}</div>
        </div>
        ${tail || '<span class="bk-radio"><i class="fa-solid fa-check"></i></span>'}
    </div>`;
}

function bkSharedAddrId() {
    const o = BK.ord;
    return o.addrMode === 'link' ? (o.addrLinked ? o.addrLinked.id : '') : o.addrPick;
}

function bkAddrFor(m) { return BK.ord.sameAddr ? bkSharedAddrId() : bkPer(m).addr; }

// the address object behind an id: a saved one, or the one read from a link
function bkAddrObj(id, forKey) {
    const o = BK.ord;
    const pool = [...(o.saved || []), o.addrLinked];
    if (forKey !== 'all') pool.push(bkPer(forKey).linked);
    return pool.find(a => a && String(a.id) === String(id)) || null;
}

function bkAddrList(id, forKey) {
    const o = BK.ord;
    if (!o.saved) return '<div class="bk-sa-empty work"><span class="bk-spin"></span> Loading saved addresses…</div>';
    if (!o.saved.length) return `<div class="bk-sa-empty"><i class="fa-solid fa-location-dot"></i>
        <div><b>No saved addresses</b><span>Save one on the Address tab, or use a link</span></div></div>`;
    return `<div class="bk-sa-list full">${o.saved.map(a => bkSaRow(a, a.id === id, `bkAddrPick('${forKey}', '${bkE(a.id)}')`)).join('')}</div>`;
}

function bkAddrPick(forKey, id) {
    const o = BK.ord;
    if (forKey === 'all') o.addrPick = id;
    else { const p = bkPer(forKey); p.addr = id; p.mode = 'saved'; o.edit = forKey; }
    bkRender();
}

function bkAddrModeSet(forKey, mode) {
    const o = BK.ord;
    if (forKey === 'all') o.addrMode = mode;
    else bkPer(forKey).mode = mode;
    bkRender();
}

// the address section: two cards, Saved address (default) and By link
function bkAddrHtml(forKey) {
    const o = BK.ord, p = forKey === 'all' ? null : bkPer(forKey);
    const mode = forKey === 'all' ? o.addrMode : (p.mode || ((o.saved || []).length ? 'saved' : 'link'));
    const linked = forKey === 'all' ? o.addrLinked : p.linked;
    const link = forKey === 'all' ? o.addrLink : p.link;
    const cards = `<div class="bk-modes">
        <button type="button" class="bk-mode ${mode === 'saved' ? 'on' : ''}" onclick="bkAddrModeSet('${forKey}', 'saved')">${BK_SVG.home} Saved address</button>
        <button type="button" class="bk-mode ${mode === 'link' ? 'on' : ''}" onclick="bkAddrModeSet('${forKey}', 'link')"><i class="fa-solid fa-link"></i> By link</button></div>`;
    if (mode === 'saved') return cards + bkAddrList(forKey === 'all' ? o.addrPick : p.addr, forKey);
    return cards + `<div class="bk-inrow"><input class="bk-input" id="${forKey === 'all' ? 'bkLinkIn' : 'bkLink_' + forKey}" placeholder="Paste address link" value="${bkE(link || '')}" autocomplete="off">
            <button type="button" class="bk-in-go" onclick="bkUseLink('${forKey}')">Use</button></div>`
        + (linked ? `<div class="bk-sa-list">${bkSaRow(linked, true, '')}</div>` : '');
}

async function bkResolveLink(link, mobile) {
    link = String(link || '').trim();
    if (!link) { showToast('Paste an address link first', true); return null; }
    if (!mobile) { showToast('Select an account first', true); return null; }
    showToast('Reading the address link…', false, 1200);
    const d = await bkPost('/api/addresses/add_link', { mobile, link });
    if (!d) return null;
    if (!d.success || !d.address) { showToast(d.error || 'Could not read that address link', true, 2400); return null; }
    BK.ord.saved = null;   // the link was saved: refresh the saved list
    bkLoadSaved();
    return d.address;
}

async function bkUseLink(forKey) {
    const o = BK.ord;
    const inp = document.getElementById(forKey === 'all' ? 'bkLinkIn' : 'bkLink_' + forKey);
    const link = String(inp ? inp.value : '').trim();
    const a = await bkResolveLink(link, forKey === 'all' ? [...o.sel][0] : forKey);
    if (!a) return;
    if (forKey === 'all') { o.addrLinked = a; o.addrLink = link; }
    else { const p = bkPer(forKey); p.linked = a; p.addr = a.id; p.link = link; p.mode = 'link'; o.edit = forKey; }
    bkRender();
}

function bkSwitch(key, on, label) {
    return `<label class="bk-sw-row"><span>${label}</span><button class="bk-switch ${on ? 'on' : ''}" onclick="bkFlip('${key}')"><i></i></button></label>`;
}

// carts never carry over: shared one or each account's own, picked fresh; the same for addresses
function bkFlip(key) {
    const o = BK.ord;
    o[key] = !o[key];
    o.edit = '';
    if (key === 'sameCart') {
        o.cart = null;
        [...o.sel].forEach(m => { bkPer(m).cart = null; });
    }
    if (key === 'sameAddr') {
        o.addrPick = ''; o.addrLinked = null; o.addrLink = '';
        [...o.sel].forEach(m => { const p = bkPer(m); p.addr = ''; p.link = ''; p.linked = null; });
    }
    bkRender();
}

function bkPerCardHtml(m) {
    const o = BK.ord, p = bkPer(m), acc = bkAcc(m);
    const needCart = !o.sameCart, needAddr = !o.sameAddr;
    const cartOk = !needCart || !!p.cart, addrOk = !needAddr || !!p.addr;
    // one card open at a time: the tapped one, else the first account that still needs something
    const open = o.edit ? o.edit === m : [...o.sel].find(x => (!o.sameCart && !bkPer(x).cart) || (!o.sameAddr && !bkPer(x).addr)) === m;
    const chip = (ok, icon, label) => `<span class="bk-pc-chip ${ok ? 'ok' : ''}"><i class="fa-solid ${ok ? 'fa-circle-check' : icon}"></i>${label}</span>`;
    const title = acc.name ? formatTitleCase(acc.name) : `+91 ${m}`;
    let body = '';
    if (open) {
        if (needCart) body += `<div class="bk-pc-lbl"><i class="fa-solid fa-cart-shopping"></i> Cart</div>${bkModeHtml(m)}`;
        if (needAddr) body += `<div class="bk-pc-lbl"><i class="fa-solid fa-location-dot"></i> Delivery address</div>${bkAddrHtml(m)}`;
        body = `<div class="bk-pc-body">${body}</div>`;
    }
    return `<div class="bk-pc ${open ? 'open' : ''} ${cartOk && addrOk ? 'done' : ''}">
        <div class="bk-pc-h" onclick="bkPerEdit('${m}')">
            <div class="acc-avatar"><i class="fa-solid fa-user"></i></div>
            <div class="bk-acc-main"><div class="bk-num">${bkE(title)}</div><div class="bk-sub">${acc.name ? `+91 ${m}` : 'Swiggy account'}</div></div>
            <div class="bk-pc-chips">${needCart ? chip(cartOk, 'fa-cart-shopping', 'Cart') : ''}${needAddr ? chip(addrOk, 'fa-location-dot', 'Address') : ''}</div>
            <i class="fa-solid fa-chevron-down bk-pc-chev"></i>
        </div>${body}</div>`;
}

function bkPerEdit(m) { BK.ord.edit = BK.ord.edit === m ? '__none__' : m; bkRender(); }

function bkSetupHtml() {
    const o = BK.ord, ms = [...o.sel];
    const fee = (state.wallet && state.wallet.fee) || 0;
    const ready = ms.filter(m => (o.sameCart || bkPer(m).cart) && (o.sameAddr || bkPer(m).addr)).length;
    const perCards = (!o.sameCart || !o.sameAddr)
        ? `<div class="bk-sec"><div class="bk-sec-h"><i class="fa-solid fa-users"></i>Per account<small class="bk-sec-n">${ready}/${ms.length} ready</small></div><div class="bk-pcs">${ms.map(bkPerCardHtml).join('')}</div></div>`
        : '';
    return `<div class="bk-sec"><div class="bk-sec-h"><i class="fa-solid fa-cart-shopping"></i>Cart</div>
            ${bkSwitch('sameCart', o.sameCart, 'Same cart for all accounts')}
            ${o.sameCart ? bkModeHtml('all') : ''}</div>
        <div class="bk-sec"><div class="bk-sec-h"><i class="fa-solid fa-location-dot"></i>Delivery Address</div>
            ${bkSwitch('sameAddr', o.sameAddr, 'Same address for all orders')}
            ${o.sameAddr ? bkAddrHtml('all') : ''}</div>
        ${perCards}
        <div class="bk-sec"><div class="bk-sec-h"><span class="bk-ic-pay">${BK_SVG.card}</span>Payment Method</div>
            <div class="sc-po-list"><div class="sc-po active">
                <span class="sc-po-icon"><i class="fa-solid fa-qrcode"></i></span>
                <span class="sc-po-body"><span class="sc-po-title">UPI / QR</span><span class="sc-po-sub">Pay with any UPI app or by QR scan</span>${fee ? `<span class="bk-po-fee">Order fee ${bkRs(fee)} × ${ms.length} = <b>${bkRs(fee * ms.length)}</b></span>` : ''}</span>
                <span class="sc-po-radio"><i class="fa-solid fa-check"></i></span></div></div>
        </div>`;
}

function bkSetupMissing() {
    const ms = [...BK.ord.sel];
    const noCart = ms.filter(m => !bkCartFor(m));
    if (noCart.length) return BK.ord.sameCart ? 'Add items to the cart first' : `Add items for +91 ${noCart[0]}`;
    const noAddr = ms.filter(m => !bkAddrFor(m));
    if (noAddr.length) return BK.ord.sameAddr ? 'Choose the delivery address' : `Choose an address for +91 ${noAddr[0]}`;
    return '';
}

function bkToSetup() {
    const o = BK.ord;
    if (!o.sel.size) return;
    o.step = 'setup';
    bkLoadSaved();
    bkRender();
}

/* ── pick mode: the normal Search page builds the items, a floating pill brings them back here ── */

function bkPick(forKey) {
    const o = BK.ord;
    const have = forKey === 'all' ? o.cart : bkPer(forKey).cart;
    BK.pick = { for: forKey, snap: JSON.parse(JSON.stringify(sr.cart || {})) };
    // the cart being edited: this choice's own items (or empty), never the user's normal cart or another account's
    sr.cart = have && have.lines
        ? { ...JSON.parse(JSON.stringify(have.cart || {})), restaurant: JSON.parse(JSON.stringify(have.restaurant)), lines: JSON.parse(JSON.stringify(have.lines)), cartId: '', bill: null, message: '' }
        : { restaurant: null, lines: [], cartId: '', bill: null, message: '' };
    if (sr.menuItems) Object.keys(sr.menuItems).forEach(id => { try { srRefreshAct(id); } catch (e) { /* not drawn */ } });
    if (!state.activeSession) {
        const first = [...o.sel][0];
        if (first) setActiveAccount(first, true);
    }
    document.body.classList.add('bk-picking');
    switchTab('search');
    bkPill();
}

// leave pick mode: the user's own cart comes back exactly as it was
function bkPickEnd() {
    bkPickItemsClose();
    const snap = BK.pick && BK.pick.snap;
    BK.pick = null;
    document.body.classList.remove('bk-picking');
    if (snap) {
        sr.cart = snap.lines ? snap : { restaurant: null, lines: [], cartId: '', bill: null, message: '' };
        // the picks may have priced this account's Swiggy cart meanwhile: price the restored cart again before it is shown
        Object.assign(sr.cart, { pricedKey: '', pricedAt: 0, bestTried: '' });
        bkRealSave && bkRealSave();
        if (sr.menuItems) Object.keys(sr.menuItems).forEach(id => { try { srRefreshAct(id); } catch (e) { /* not drawn */ } });
        if (window.scOnCartReset) scOnCartReset();
        srUpdateCartBar();
    }
    bkPill();
}

function bkPill() {
    let p = document.getElementById('bkPickPill');
    const show = BK.pick && (state.activeTab === 'search' || state.activeTab === 'cart');
    if (!show) { if (p) p.classList.remove('show'); return; }
    if (!p) { p = document.createElement('div'); p.id = 'bkPickPill'; p.className = 'bk-pill'; document.body.appendChild(p); }
    const who = BK.pick.for === 'all' ? `All ${BK.ord.sel.size} accounts` : `+91 ${BK.pick.for}`;
    const lines = sr.cart.lines || [];
    const n = lines.reduce((s, l) => s + l.quantity, 0);
    const sub = lines.reduce((t, l) => t + srLinePrice(l) * l.quantity, 0);
    p.innerHTML = `<button class="bk-pill-x" onclick="bkPickCancel()" title="Cancel"><i class="fa-solid fa-xmark"></i></button>
        <div class="bk-pill-t" ${n ? 'onclick="bkPickItems()"' : ''}><b>${n ? `${n} item${n === 1 ? '' : 's'} · ${srRs(sr.cart.bill ? sr.cart.bill.to_pay * 100 : sub)}` : 'Search & add items'}${n ? ' <i class="fa-solid fa-chevron-up"></i>' : ''}</b>
            <small>${n ? 'Tap to change items · ' : ''}${bkE(n && sr.cart.restaurant ? sr.cart.restaurant.name + ' · ' : '')}for ${bkE(who)}</small></div>
        <button class="bk-pill-ok ${n ? '' : 'off'}" onclick="bkPickDone()">Done <i class="fa-solid fa-check"></i></button>`;
    requestAnimationFrame(() => p.classList.add('show'));
}

// the items picked so far, with − / + (the search page is hidden while picking)
function bkPickItems() {
    const lines = sr.cart.lines || [];
    let sh = document.getElementById('bkItemSheet');
    if (!lines.length) { if (sh) sh.classList.remove('show'); return; }
    if (!sh) { sh = document.createElement('div'); sh.id = 'bkItemSheet'; sh.className = 'bk-sheet bk-asheet'; document.body.appendChild(sh); }
    const extras = l => (typeof srLineExtras === 'function' ? srLineExtras(l) : []).filter(Boolean);
    const total = lines.reduce((t, l) => t + srLinePrice(l) * l.quantity, 0);
    sh.innerHTML = `<div class="bk-sheet-bg" onclick="bkPickItemsClose()"></div><div class="bk-sheet-box">
        <div class="bk-as-head"><b>${bkE((sr.cart.restaurant || {}).name || 'Items')}</b><small>${lines.reduce((t, l) => t + l.quantity, 0)} items · ${srRs(total)}</small>
            <button type="button" class="bk-icon sm" onclick="bkPickItemsClose()"><i class="fa-solid fa-xmark"></i></button></div>
        <div class="bk-as-list">${lines.map((l, i) => `<div class="sc-line">
            <span class="sr-diet ${l.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
            <div class="sc-line-info"><div class="sc-line-name">${bkE(l.name)}</div>
                ${extras(l).length ? `<div class="sc-line-addons">${bkE(extras(l).join(', '))}</div>` : ''}</div>
            <div class="sc-qty">
                <button type="button" onclick="bkPickStep(${i},-1)"><i class="fa-solid ${l.quantity === 1 ? 'fa-trash-can' : 'fa-minus'}"></i></button>
                <span>${l.quantity}</span>
                <button type="button" onclick="bkPickStep(${i},1)"><i class="fa-solid fa-plus"></i></button>
            </div>
            <div class="sc-line-price">${srRs(srLinePrice(l) * l.quantity)}</div></div>`).join('')}</div>
        <button type="button" class="bk-go" onclick="bkPickItemsClose()"><i class="fa-solid fa-plus"></i> Add more items</button></div>`;
    requestAnimationFrame(() => sh.classList.add('show'));
}

function bkPickStep(i, d) {
    srCartStep(i, d);     // the same as the cart page: the cart is priced again, the bar updates itself
    bkPickItems();        // redraw (closes itself when the last item is removed)
}

function bkPickItemsClose() { const sh = document.getElementById('bkItemSheet'); if (sh) sh.classList.remove('show'); }

function bkPickCancel() { bkPickEnd(); BK.keepView = true; switchTab('tools'); }

function bkPickDone() {
    const c = sr.cart;
    if (!c || !c.restaurant || !c.lines.length) { showToast('Add at least one item first', true); return; }
    const pt = srCartPoint() || {};
    const sub = c.lines.reduce((n, l) => n + srLinePrice(l) * l.quantity, 0) / 100;
    const cart = {
        restaurant: JSON.parse(JSON.stringify(c.restaurant)),
        lines: JSON.parse(JSON.stringify(c.lines)),          // to edit it again later exactly as it was
        items: srItemsBody(c.lines),
        lat: pt.lat, lng: pt.lng, cooking: c.cooking || '',
        total: c.bill ? c.bill.to_pay : sub,
    };
    const o = BK.ord, forKey = BK.pick.for;
    if (forKey === 'all') o.cart = cart;
    else { const p = bkPer(forKey); p.cart = cart; o.edit = forKey; }
    bkPickEnd();
    BK.keepView = true;
    switchTab('tools');
    showToast('Items saved', 'fa-circle-check', 1400);
}

/* ── check: build every cart on the server ── */

async function bkToCheck() {
    const why = bkSetupMissing();
    if (why) { showToast(why, true, 2000); return; }
    const o = BK.ord, ms = [...o.sel];
    if (o.busy) return;
    o.busy = true;
    const gen = BK.gen;
    const st = await bkPost('/api/bulk/start', { count: ms.length }, gen);
    o.busy = false;
    if (!st) return;
    if (!st.success) { showToast(st.error || 'Could not start', true, 3200, true); return; }
    o.runId = st.run_id;
    o.step = 'check';
    o.acc = {};
    o.tick = new Set();
    o.fcDone = false;
    o.fcList = [];
    ms.forEach(m => { o.acc[m] = { state: 'prep' }; });
    bkRender();
    bkSave();
    await bkPool(ms, BK_MAX, m => bkPrepareOne(m, gen));   // every account at once (a run has at most BK_MAX)
}

// one account's cart on the server. cartId: price THAT cart again (the FC step), else a new cart is made
async function bkPrepare(m, extra = {}, gen = BK.gen) {
    const o = BK.ord, c = bkCartFor(m) || {};
    return bkPost('/api/bulk/prepare', {
        run_id: o.runId, mobile: m, restaurant: c.restaurant, items: c.items || [], saved_address_id: bkAddrFor(m),
        lat: c.lat, lng: c.lng, cooking: c.cooking || '',
        random_receiver: !!(typeof scPrefs === 'function' && scPrefs().randomReceiver), ...extra,
    }, gen);
}

async function bkPrepareOne(m, gen = BK.gen) {
    const o = BK.ord;
    o.acc[m] = { ...(o.acc[m] || {}), state: 'prep' };
    bkRender();
    const d = await bkPrepare(m, {}, gen);
    if (!d) return;
    o.acc[m] = { ...o.acc[m], state: d.success ? 'ready' : 'error', res: d.success ? d : null,
        error: d.error || '', status: d.status || 'error', open: d.open_order || null };
    if (d.success && d.status === 'ok') o.tick.add(m);
    bkRender();
    bkSave();
}

const BK_CHIP = {
    ok: ['ok', 'fa-circle-check', 'FC ₹150'],
    no_fc: ['warn', 'fa-coins', 'No FC'],
    low_cart: ['soft', 'fa-cart-shopping', 'Under ₹299'],
    short: ['bad', 'fa-box-open', 'Short stock'],
    error: ['bad', 'fa-triangle-exclamation', 'Error'],
};

// a server / Swiggy reason in a few words for the red tag (the full text on long-press)
function bkShortErr(e) {
    let t = String(e || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    if (/expired|login again/i.test(t)) return 'Login expired';
    if (/address/i.test(t) && /no longer exists|pick/i.test(t)) return 'Address missing';
    if (/receiver number/i.test(t)) return 'No receiver number';
    if (/network/i.test(t)) return 'Network error';
    if (/reset/i.test(t)) return 'Reset';
    if (/unpaid order .* still open/i.test(t)) return 'Unpaid order open';
    if (/transaction failed|payment failed|payment (state_)?fail/i.test(t)) return 'Payment failed';
    if (/time ran out|expired/i.test(t)) return 'Payment timed out';
    if (/address/i.test(t)) return 'Address failed';
    if (/not right with your cart|cart could not|cart update failed/i.test(t)) return 'Cart failed';
    if (/closed|not accepting|unserviceable|not deliver/i.test(t)) return 'Restaurant closed';
    if (/^not found$|request failed \(404\)/i.test(t)) return 'Restart the bot';
    t = t.replace(/[.!].*$/, '');
    return t.length > 22 ? t.slice(0, 21) + '…' : t;
}

function bkReviewCard(m) {
    const o = BK.ord, a = o.acc[m] || {}, r = a.res;
    const s = bkAcc(m);
    const title = s.name ? formatTitleCase(s.name) : `+91 ${m}`;
    const check = o.step === 'check';
    const sel = check && o.tick.has(m);
    const working = a.state === 'prep' || a.state === 'placing';
    const blocked = ['error', 'failed', 'expired', 'skip'].includes(a.state) || (check && r && a.status === 'short');
    const nItems = r ? (r.items || []).filter(i => !i.free).reduce((t, i) => t + Number(i.quantity || 0), 0) : 0;
    const amt = r ? `<b class="bk-amt-s">${bkRs(r.to_pay)}</b>` : '';
    const avatar = blocked ? '<div class="acc-avatar expired"><i class="fa-solid fa-user-slash"></i></div>'
        : a.state === 'placed' ? '<div class="acc-avatar bk-av-done"><i class="fa-solid fa-circle-check"></i></div>'
        : a.state === 'pay' ? '<div class="acc-avatar bk-av-pay"><i class="fa-solid fa-qrcode"></i></div>'
        : working ? '<div class="acc-avatar"><span class="bk-spin"></span></div>'
        : '<div class="acc-avatar"><i class="fa-solid fa-user"></i></div>';
    let right = '', info = '';
    if (working) right = `<span class="bk-rc-run"><span class="bk-spin"></span>${a.state === 'prep' ? 'Checking' : 'Creating payment'}</span>`;
    else if (check && r) {
        const T = BK_CHIP[a.status] || BK_CHIP.error;
        const cls = T[0] === 'ok' ? 'ok' : T[0] === 'bad' ? 'err' : 'err soft';
        const label = a.status === 'ok' && r.fc ? `FC ${bkRs(r.fc)}` : T[2];   // the real amount: ₹150, or what the bill allows
        right = `<div class="bk-bill-col"><span class="bk-rc-${cls.split(' ')[0]} ${cls.includes('soft') ? 'soft' : ''}"><i class="fa-solid ${T[1]}"></i>${label}</span>${amt}</div>`;
        info = (r.short || []).length ? r.short.map(x => `${x.name}: ${x.why}`).join(' · ')
            : `${nItems} item${nItems === 1 ? '' : 's'}${r.fc ? ` · FC ${bkRs(r.fc)}` : ''}${r.coupon && r.coupon.valid ? ` · ${r.coupon.code}${r.coupon.discount ? ` −${bkRs(r.coupon.discount)}` : ''}` : ''}${r.one === 'added' ? ' · Swiggy One ₹1' : ''}`;
    } else if (a.state === 'pay') {
        right = `${amt}<button type="button" class="bk-paybtn" onclick="event.stopPropagation();bkOpenPay('${m}')"><i class="fa-solid fa-bolt"></i> Pay</button>
            <button type="button" class="bk-icon sm" title="QR" onclick="event.stopPropagation();bkOpenDetail('${m}')"><i class="fa-solid fa-qrcode"></i></button>
            <button type="button" class="bk-icon sm" title="Check payment" onclick="event.stopPropagation();bkCheck('${m}', true)"><i class="fa-solid fa-rotate ${a.mcheck ? 'fa-spin' : ''}"></i></button>`;
        info = `${nItems} item${nItems === 1 ? '' : 's'} · waiting for payment`;
    } else if (a.state === 'placed') {
        right = `${amt}<span class="bk-rc-ok"><i class="fa-solid fa-circle-check"></i>Placed</span>`;
        info = a.order_id ? `#${a.order_id}` : 'Paid & placed';
    } else {
        const L = { skip: ['fa-ban', 'Not selected'], expired: ['fa-clock', 'Timed out'], failed: ['fa-circle-exclamation', 'Failed'], error: ['fa-circle-exclamation', 'Error'] }[a.state] || ['fa-circle-exclamation', 'Failed'];
        const short = bkShortErr(a.error) || L[1];
        right = `<span class="bk-rc-err" title="${bkE(a.error || L[1])}"><i class="fa-solid ${L[0]}"></i>${bkE(short)}</span>`
            + (check && a.state === 'error' && a.open ? `<button type="button" class="bk-cancelbtn" onclick="event.stopPropagation();bkCloseOpen('${m}')" ${a.closing ? 'disabled' : ''}>${a.closing ? '<span class="bk-spin"></span>' : '<i class="fa-solid fa-xmark"></i>'} Cancel</button>`
               : check && a.state === 'error' ? `<button type="button" class="bk-icon sm" title="Retry" onclick="event.stopPropagation();bkPrepareOne('${m}')"><i class="fa-solid fa-rotate-right"></i></button>` : '');
        info = a.error || (r ? `${nItems} item${nItems === 1 ? '' : 's'}` : '');
    }
    // under the name always the number; the details (stock reason, error) go in the tooltip
    const why = info;
    info = s.name ? `+91 ${m}` : 'Swiggy account';
    const dim = check && r && a.status !== 'ok' && !sel;
    return `<div title="${bkE(why)}" class="bk-acc bk-rc ${sel ? 'sel' : ''} ${blocked ? 'off' : ''} ${dim ? 'dim' : ''} ${working ? 'work' : ''}" ${check && r ? `onclick="bkTick('${m}')"` : (!check && a.pay) || a.state === 'placed' ? `onclick="bkOpenDetail('${m}')"` : ''}>
        <div class="bk-av-wrap">${avatar}${sel ? '<span class="bk-av-tick"><i class="fa-solid fa-check"></i></span>' : ''}</div>
        <div class="bk-acc-main"><div class="bk-num">${bkE(title)}</div><div class="bk-sub bk-bill-info">${bkE(info)}</div></div>
        <div class="bk-right">${right}</div>
    </div>`;
}

function bkTick(m) {
    const o = BK.ord;
    if (o.tick.has(m)) o.tick.delete(m);
    else {
        const st = o.acc[m] && o.acc[m].status;
        o.tick.add(m);
        if (st !== 'ok') showToast(`${bkName(m)}: ${(BK_CHIP[st] || BK_CHIP.error)[2]} — selected anyway`, false, 1800);
    }
    bkRender();
}

// Select all ready: only the accounts with the Rs 150 Free Cash (the others only by a tap)
function bkTickAll() {
    const o = BK.ord;
    const ok = Object.keys(o.acc).filter(m => o.acc[m].status === 'ok' && o.acc[m].res);
    const all = ok.length && ok.every(m => o.tick.has(m));
    o.tick = all ? new Set() : new Set(ok);
    bkRender();
}

function bkReviewHtml() {
    const o = BK.ord, ms = Object.keys(o.acc);
    const st = k => ms.filter(m => o.acc[m].state === k).length;
    const ready = ms.filter(m => o.acc[m].res && o.acc[m].status === 'ok').length;
    const noFc = bkFcList().length;
    const blocked = ms.filter(m => o.acc[m].state === 'error' || (o.acc[m].res && o.acc[m].status === 'short')).length;
    const stats = o.step === 'check'
        ? [['', ms.length, 'Accounts'], ['ok', ready, 'Ready'], ['pay', o.tick.size, 'Selected'], ['warn', noFc, 'No FC'], ['bad', blocked, 'Blocked']]
        : [['', ms.length, 'Accounts'], ['ok', st('placed'), 'Placed'], ['pay', st('pay'), 'To pay'], ['bad', st('failed') + st('expired') + st('error'), 'Failed']];
    // ready first, then the rest
    const rank = m => { const a = o.acc[m]; return ['pay', 'placed', 'placing'].includes(a.state) ? 0 : a.status === 'ok' ? 0 : a.state === 'prep' ? 1 : a.res ? 2 : 3; };
    const list = ms.map((m, i) => [m, i]).sort((x, y) => rank(x[0]) - rank(y[0]) || x[1] - y[1]).map(x => x[0]);
    const banner = o.step === 'check' && noFc && !o.fcDone
        ? `<div class="bk-fc-banner"><i class="fa-solid fa-bolt"></i><div><b>${noFc} account${noFc === 1 ? '' : 's'} without the ₹150 Free Cash</b></div></div>`
        : '';
    return `<div class="bk-stats ${o.step === 'check' ? 'five' : ''}">${stats.map(([c, n, l]) => `<div class="${c}"><b>${n}</b><span>${l}</span></div>`).join('')}</div>
        ${banner}
        ${o.step === 'check' && ready ? `<div class="bk-actions"><button type="button" class="bk-link" onclick="bkTickAll()"><i class="fa-solid fa-check-double"></i> Select all ready</button></div>` : ''}
        <div class="bk-list">${list.map(bkReviewCard).join('')}</div>`;
}

/* ── the FC step: claim the Rs 150 on the carts that lack it, all in parallel ── */

function bkFcStart() {
    const o = BK.ord, list = bkFcList();
    if (!list.length || o.fcRunning || o.busy) return;
    o.fcRunning = true;
    o.fcList = list;
    o.step = 'fc';
    list.forEach(m => { o.acc[m].fcState = 'wait'; o.acc[m].fcErr = ''; });
    bkRender();
    bkSave();
    bkFcRun(list);
}

async function bkFcRun(list) {
    const o = BK.ord, gen = BK.gen;
    await bkPool(list, list.length, async m => {
        const a = o.acc[m], r = a.res;
        const cl = await bkClaimOne(m, gen);
        if (!cl) return;   // reset meanwhile
        // the bill decides, not the claim's answer: the same cart is priced again (its group stays on it) with the
        // address, Swiggy One plan and coupon it already has: one update-cart on the server
        const d = await bkPrepare(m, { cart_id: r.cart_id, address_id: r.address_id, lat: r.lat, lng: r.lng,
            plan_id: r.plan_id || '', coupon_code: (r.coupon && r.coupon.code) || '' }, gen);
        if (!d) return;
        if (d.success) {
            a.res = { ...r, ...d }; a.status = d.status; a.error = '';   // the address of the first check is kept
            a.fcState = d.status === 'ok' ? 'done' : 'failed';
            a.fcErr = d.status === 'ok' ? '' : (cl.error || 'The bill has no ₹150 Free Cash yet');
            if (d.status === 'ok') o.tick.add(m);
        } else {
            a.fcState = 'failed';
            a.fcErr = cl.error || d.error || 'Could not price the cart again';
        }
        bkSave();
        bkRender();
    });
    if (gen !== BK.gen) return;
    o.fcRunning = false;
    o.fcDone = true;
    bkSave();
    bkRender();
}

// one account's claim, asked again by the page itself (twice) when Swiggy or the proxy did not answer. A cart that cannot
// get the Rs 150 at all (under Rs 299, no items) is not asked again.
const BK_CLAIM_RETRIES = 2;

async function bkClaimOne(m, gen) {
    const a = BK.ord.acc[m], c = bkCartFor(m) || {}, r = a.res;
    let cl = null;
    for (let i = 0; i <= BK_CLAIM_RETRIES; i++) {
        if (i) {
            a.fcState = 'retrying';
            a.fcErr = (cl && cl.error) || '';
            bkRender();
            await new Promise(res => setTimeout(res, 2000 * i));
            if (gen !== BK.gen) return null;
        }
        a.fcState = 'claiming';
        bkRender();
        cl = await bkPost('/api/claim_fc', {
            mobile: m, restaurant: c.restaurant, items: c.items || [], address_id: r.address_id,
            lat: r.lat, lng: r.lng, cart_id: r.cart_id, plan_id: r.plan_id || '', coupon_code: (r.coupon && r.coupon.code) || '',
            fc_before: Number(r.fc || 0),   // the account's own wallet Free Cash: the claim counts only what the group adds
            incognito: true, cooking: c.cooking || '' }, gen);
        if (!cl) return null;                         // reset meanwhile
        if (cl.success || cl.claimed || cl.offer_off || /already running|no restaurant|no items|cart is Rs/i.test(cl.error || '')) break;
    }
    return cl;
}

// the failed accounts (or one of them) are claimed again; the others keep their result
function bkFcRetry(only) {
    const o = BK.ord;
    if (o.fcRunning) return;
    const list = only ? [only] : o.fcList.filter(m => o.acc[m].fcState === 'failed');
    if (!list.length) return;
    o.fcRunning = true;
    o.step = 'fc';
    list.forEach(m => { o.acc[m].fcState = 'wait'; o.acc[m].fcErr = ''; });
    bkRender();
    bkSave();
    bkFcRun(list);
}

function bkFcDone() {
    const o = BK.ord;
    if (o.fcRunning) return;
    o.step = 'check';
    bkRender();
    bkSave();
}

// place without the Rs 150 on those accounts: the review shows them as No FC, the user still chooses
function bkSkipFc() {
    const o = BK.ord;
    if (o.busy || o.fcRunning) return;
    o.fcDone = true;
    bkRender();
}

function bkFcHtml() {
    const o = BK.ord, list = o.fcList || [];
    const cards = list.map(m => {
        const a = o.acc[m], s = bkAcc(m), r = a.res || {};
        const title = s.name ? formatTitleCase(s.name) : `+91 ${m}`;
        let right = '';
        if (a.fcState === 'done') right = `<span class="bk-rc-ok"><i class="fa-solid fa-circle-check"></i>FC ${bkRs(r.fc || 150)}</span>`;
        else if (a.fcState === 'failed') right = `<span class="bk-rc-err" title="${bkE(a.fcErr || '')}"><i class="fa-solid fa-circle-exclamation"></i>${bkE(bkShortErr(a.fcErr) || 'Not added')}</span>`
            + (o.fcRunning ? '' : `<button type="button" class="bk-icon sm" title="Retry" onclick="event.stopPropagation();bkFcRetry('${m}')"><i class="fa-solid fa-rotate-right"></i></button>`);
        else if (a.fcState === 'claiming') right = '<span class="bk-rc-run"><span class="bk-spin"></span>Adding FC</span>';
        else if (a.fcState === 'retrying') right = '<span class="bk-rc-run"><span class="bk-spin"></span>Asking again</span>';
        else right = '<span class="bk-rc-run">Waiting</span>';
        return `<div class="bk-acc bk-rc ${a.fcState === 'failed' ? 'dim' : ''}">
            <div class="bk-av-wrap"><div class="acc-avatar"><i class="fa-solid fa-user"></i></div></div>
            <div class="bk-acc-main"><div class="bk-num">${bkE(title)}</div><div class="bk-sub">${r.to_pay != null ? `To pay ${bkRs(r.to_pay)} now` : bkE('+91 ' + m)}</div></div>
            <div class="bk-right">${right}</div></div>`;
    }).join('');
    const got = list.filter(m => o.acc[m].fcState === 'done').length;
    const doneN = list.filter(m => ['done', 'failed'].includes(o.acc[m].fcState)).length;
    const sub = o.fcRunning ? `${doneN} of ${list.length} done` : `${got} of ${list.length} got the ₹150 Free Cash`;
    return `<div class="bk-sec"><div class="bk-sec-h"><i class="fa-solid fa-bolt"></i>Adding the ₹150 Free Cash<small class="bk-sec-n">${bkE(sub)}</small></div>
        <div class="bk-list">${cards}</div></div>`;
}

/* ── place + pay ── */

// the order's snapshot, shaped like the cart page's own (the order messages read it)
function bkSnap(m) {
    const o = BK.ord, r = o.acc[m].res || {}, c = bkCartFor(m) || {}, a = r.address || {};
    const cap = t => String(t || '').replace(/\b\w/g, ch => ch.toUpperCase());
    return {
        restaurant: (c.restaurant && c.restaurant.name) || '',
        account_name: bkAcc(m).name || '',
        items: (c.lines || []).map(l => ({ name: l.name, quantity: l.quantity, price: srLinePrice(l) * l.quantity / 100, veg: !!l.is_veg,
            variants: (l.variants || []).map(v => v.name), addons: (l.addons || []).map(x => ({ name: x.name, price: (x.price || 0) / 100 })) })),
        bill_lines: (r.bill_lines || []).map(l => ({ label: (typeof SC_BILL_LABELS === 'object' && SC_BILL_LABELS[l.key]) || l.label,
            value: l.value, negative: !!l.negative, total: !!l.total })),
        coupon: (r.coupon && r.coupon.valid && r.coupon.code) || '',   // place picks the UPI app this coupon needs
        cooking: String(c.cooking || '').trim(),
        address: {
            text: cap(typeof scFullAddrText === 'function' ? scFullAddrText(a, '') : (a.display || '')),
            name: cap(a.receiver_name || a.name || bkAcc(m).name || ''),
            phone: typeof scRecvPhone === 'function' ? scRecvPhone(a, m) : String(a.receiver_mobile || a.phone || m),
        },
    };
}

async function bkPlaceAll() {
    const o = BK.ord;
    const list = [...o.tick].filter(m => o.acc[m] && o.acc[m].res);
    if (!list.length || Object.values(o.acc).some(a => a.state === 'prep')) return;
    Object.keys(o.acc).forEach(m => { if (!o.tick.has(m)) o.acc[m].state = 'skip'; });
    o.step = 'pay';
    const gen = BK.gen;
    bkRender();
    bkSave();
    await bkPool(list, BK_MAX, async m => {   // every selected account at once (different Swiggy accounts)
        const r = o.acc[m].res;
        o.acc[m].state = 'placing';
        bkRender();
        const d = await bkPost('/api/bulk/place', {
            run_id: o.runId, mobile: m, cart_id: r.cart_id, address_id: r.address_id, lat: r.lat, lng: r.lng,
            amount: r.to_pay, app_package: '', app_name: '', snap: bkSnap(m), cooking: (bkCartFor(m) || {}).cooking || '',
        }, gen);
        if (!d) return;
        if (d.success && d.upi_url) {
            Object.assign(o.acc[m], { state: 'pay', order_id: d.order_id, pay: { upi: d.upi_url, txn: d.txn_id, pkg: d.upi_pkg || '', at: Date.now(), n: 0 } });
            bkSave();
            bkWatch(m, gen);
        } else {
            Object.assign(o.acc[m], { state: 'failed', error: d.error || 'Could not create the payment' });
            if (d.low_balance) showToast(d.error, true, 3200, true);
        }
        bkRender();
    });
    if (typeof markWalletStale === 'function') markWalletStale();
}

function bkPayBody(m, extra = {}) {
    const a = BK.ord.acc[m], r = a.res;
    return { mobile: m, txn_id: a.pay.txn, order_id: a.order_id, cart_id: r.cart_id, address_id: r.address_id, lat: r.lat, lng: r.lng, method: 'upi', ...extra };
}

function bkWatch(m, gen = BK.gen) {
    const a = BK.ord.acc[m];
    if (!a || a.state !== 'pay' || gen !== BK.gen) return;
    const age = Date.now() - a.pay.at;
    if (age > BK_WATCH_MS) { a.state = 'expired'; bkSave(); bkRender(); return; }
    const wait = age < 60000 ? 5000 : age < 180000 ? 10000 : 20000;
    bkLater(async () => {
        if (gen !== BK.gen) return;
        await bkCheck(m, false, gen);
        bkWatch(m, gen);
    }, wait);
}

async function bkCheck(m, manual, gen = BK.gen) {
    const a = BK.ord.acc[m];
    if (!a || a.state !== 'pay') return;
    // a tap always runs (even while an automatic check is on its way) and is the only thing that shows a spinner;
    // the automatic checks stay silent
    const flag = manual ? 'mcheck' : 'checking';
    if (a[flag]) { if (manual) showToast('Already checking, one moment…', false, 1400); return; }
    a[flag] = true;
    a.pay.n++;
    const before = a.state;
    if (manual) {
        showToast(`Checking payment · +91 ${m}…`, 'fa-rotate', 1800);
        bkRender();
    }
    // never sends order/confirm on its own (that fails an unpaid UPI order); the server confirms once Swiggy has the money
    const d = await bkPost('/api/checkout/payment_status', bkPayBody(m, { manual: false, deep: !!manual || a.pay.n % 4 === 0 }), gen);
    a[flag] = false;
    if (!d) { if (manual) bkRender(); return; }
    if (a.state !== 'pay') { bkRender(); return; }
    const who = bkAcc(m).name ? `${formatTitleCase(bkAcc(m).name)} (+91 ${m})` : `+91 ${m}`;
    if (d.reset) { a.state = 'failed'; a.error = 'Reset'; }
    else if (d.confirmed || d.finalized) {
        a.state = 'placed';
        const acc = bkAcc(m);   // an order placed = Used: the tabs move it at once
        if (acc.mobile) { acc.is_done = true; acc.order_count = Math.max(1, Number(acc.order_count) || 0); }
        showToast(`${who}: order placed`, 'fa-circle-check', 2200);
    }
    else if (d.failed || d.order_failed || (d.is_expired && !d.paid)) {
        a.state = 'failed';
        a.error = d.reason || (d.is_expired ? 'Payment time ran out' : 'Payment failed');
        showToast(`${who}: ${a.error}`, true, 3500, true);
    } else if (manual) {
        if (d.success === false && d.error) showToast(`${who}: could not check · ${d.error}`, true, 3000, true);
        else if (d.inconclusive) showToast(`${who}: could not check right now, it keeps checking`, false, 2400);
        else if (d.paid) showToast(`${who}: payment received, placing the order…`, false, 2400);
        else showToast(`${who}: payment not received yet`, false, 2400);
    }
    bkSave();
    if (manual || a.state !== before) bkRender();   // automatic checks redraw only when something changed
}

function bkOpenDetail(m) {
    if (!BK.ord.acc[m] || !BK.ord.acc[m].res) return;
    BK.detail = m;
    bkRender();
    try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
}

function bkCloseDetail() { BK.detail = ''; bkRender(); }

function bkDetailHtml(m) {
    const a = BK.ord.acc[m], r = a.res || {}, c = bkCartFor(m) || {};
    const acc = bkAcc(m), who = acc.name ? `${formatTitleCase(acc.name)} · +91 ${m}` : `+91 ${m}`;
    const money = v => (typeof scMoney === 'function' ? scMoney(v) : bkRs(v));
    let top = '';
    if (a.state === 'pay' && a.pay) {
        top = `<div class="sp-title">Scan to Pay with UPI</div>
            <div class="sp-sub">Pay with GPay, PhonePe, Paytm or any UPI App</div>
            <div class="sp-qr"><img src="${BASE_PATH}/api/pay/qr?u=${encodeURIComponent(a.pay.upi)}" alt="UPI QR Code"></div>
            <div class="sp-amount">${money(r.to_pay)}</div>
            <div class="sp-btns">
                <a href="#" onclick="event.preventDefault();bkOpenPay('${m}')" class="sp-pay-btn"><i class="fa-solid fa-bolt"></i> Pay via UPI App</a>
                <button type="button" class="sp-check-btn" onclick="bkCheck('${m}', true)" ${a.mcheck ? 'disabled' : ''}>
                    <i class="fa-solid fa-rotate ${a.mcheck ? 'fa-spin' : ''}"></i> ${a.mcheck ? 'Checking payment…' : 'Check Payment'}</button>
            </div>
            <div class="sp-wait"><i class="bk-dot"></i> Checking automatically · ${bkE(who)}</div>`;
    } else if (a.state === 'placed') {
        top = `<div class="bk-dt-ok"><i class="fa-solid fa-circle-check"></i></div><div class="sp-title">Order placed</div>
            <div class="sp-sub">${bkE(who)}${a.order_id ? ` · #${bkE(a.order_id)}` : ''}</div><div class="sp-amount">${money(r.to_pay)}</div>`;
    } else {
        top = `<div class="bk-dt-bad"><i class="fa-solid fa-circle-xmark"></i></div><div class="sp-title">${bkE(bkShortErr(a.error) || 'Not placed')}</div>
            <div class="sp-sub">${bkE(a.error || who)}</div><div class="sp-amount">${money(r.to_pay)}</div>`;
    }
    const addr = r.address && typeof scAddrCardHtml === 'function'
        ? scAddrCardHtml({ loc: { addr: r.address, sub: '' }, name: '', phone: '' }) : '<div class="sp-muted">No address</div>';
    const lines = c.lines || [];
    const extras = l => (typeof srLineExtras === 'function' ? srLineExtras(l) : []).filter(Boolean);
    const items = lines.map(l => `<div class="sc-line sp-line">
            <span class="sr-diet ${l.is_veg ? 'veg' : 'nonveg'}"><i></i></span>
            <div class="sc-line-info"><div class="sc-line-name">${bkE(l.name)}</div>
                ${extras(l).length ? `<div class="sc-line-addons">${bkE(extras(l).join(', '))}</div>` : ''}</div>
            <span class="sp-qty">× ${l.quantity}</span>
            <div class="sc-line-price">${money(srLinePrice(l) * l.quantity / 100)}</div></div>`).join('');
    const num = v => /^[\d.,]+$/.test(String(v)) ? money(parseFloat(String(v).replace(/,/g, ''))) : bkE(v);
    const labels = typeof SC_BILL_LABELS === 'object' ? SC_BILL_LABELS : {};
    const bill = (r.bill_lines || []).map(l => `<div class="sc-bill-row ${l.total ? 'total' : ''} ${l.negative ? 'save' : ''}">
            <span>${bkE(labels[l.key] || l.label)}${l.note ? `<i class="sc-bill-note">${bkE(l.note)}</i>` : ''}</span>
            <span>${l.strike ? `<s>${num(l.strike)}</s>` : ''}${l.negative ? '−' : ''}${num(l.value)}</span></div>`).join('')
        || `<div class="sc-bill-row total"><span>To Pay</span><span>${money(r.to_pay)}</span></div>`;
    return `<button type="button" class="sp-back" onclick="bkCloseDetail()"><i class="fa-solid fa-arrow-left"></i> Back to orders</button>
        <div class="card sp-qr-card">${top}</div>
        <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-location-dot"></i> Selected Delivery Address</div>${addr}</div>
        <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-basket-shopping"></i> Order Items Summary · ${bkE((c.restaurant || {}).name || '')}</div>${items}</div>
        <div class="card sp-card"><div class="sp-card-title"><i class="fa-solid fa-file-invoice-dollar"></i> Bill Details Breakdown</div>${bill}</div>`;
}

// "Cancel" on an account whose earlier unpaid order is still open: close it at Swiggy, then check this account again
async function bkCloseOpen(m) {
    const a = BK.ord.acc[m];
    if (!a || !a.open || a.closing) return;
    a.closing = true;
    bkRender();
    showToast(`Closing unpaid order · +91 ${m}…`, 'fa-rotate', 1800);
    const d = await bkPost('/api/bulk/close_order', { order_id: a.open.order_id });
    a.closing = false;
    if (!d) return;
    if (d.success || d.closed) { showToast(`+91 ${m}: unpaid order closed, checking the cart again…`, 'fa-circle-check', 2200); bkPrepareOne(m); return; }
    if (d.paid) { showToast(`+91 ${m}: ${d.error || 'that order is paid'}`, false, 3000); bkPrepareOne(m); return; }
    showToast(`+91 ${m}: ${d.error || 'could not close it'}`, true, 3000);
    bkRender();
}

function bkOpenPay(m) {
    const a = BK.ord.acc[m];
    if (!a || !a.pay) return;
    // exactly what the cart page does: the phone's own UPI app list, any app can pay (the same as the QR)
    if (typeof scOpenUpi === 'function') scOpenUpi(a.pay.upi, a.pay.pkg || '');
    else window.location.href = a.pay.upi;
}

function bkShowQr(m) {
    const a = BK.ord.acc[m];
    if (!a || !a.pay) return;
    let s = document.getElementById('bkQr');
    if (!s) { s = document.createElement('div'); s.id = 'bkQr'; s.className = 'bk-sheet'; document.body.appendChild(s); }
    BK.qr = m;
    s.innerHTML = `<div class="bk-sheet-bg" onclick="bkCloseQr()"></div><div class="bk-sheet-box">
        <b>Scan to pay ${bkRs(a.res && a.res.to_pay)}</b><small>+91 ${m}</small>
        <div class="bk-qr"><img src="${BASE_PATH}/api/pay/qr?u=${encodeURIComponent(a.pay.upi)}" alt="UPI QR"><i class="bk-scan"></i></div>
        <button class="bk-go" onclick="bkCheck('${m}', true)"><i class="fa-solid fa-rotate"></i>I have paid, check</button></div>`;
    requestAnimationFrame(() => s.classList.add('show'));
}

function bkCloseQr() { const s = document.getElementById('bkQr'); if (s) s.classList.remove('show'); BK.qr = ''; }

/* ── reset / new / resume ── */

function bkAskReset() {
    const live = BK.view === 'order' && Object.values(BK.ord.acc).some(a => a.state === 'pay' || a.state === 'placing');
    customConfirm('Reset everything?', live
        ? 'Unpaid payments will be cancelled.'
        : 'This clears everything.', bkReset, 'Reset');
}

function bkReset() {
    const run = BK.ord.runId;
    bkStopAll();
    if (run) fetch('/api/bulk/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run_id: run }) }).catch(() => {});
    localStorage.removeItem(BK_RUN_KEY);
    bkCloseQr();
    BK.ord = bkNewOrd();
    if (BK.pick) bkPickEnd();
    BK.detail = '';
    BK.tab = 'fresh'; BK.q = '';
    bkPill();
    bkRender();
    showToast('Reset — everything stopped', 'fa-rotate-left', 1600);
}

function bkNewOrder() { bkReset(); }

function bkSave() {
    const o = BK.ord;
    if (!o.runId) return;
    const acc = {};
    Object.entries(o.acc).forEach(([m, a]) => { acc[m] = { state: a.state, status: a.status, res: a.res, order_id: a.order_id, pay: a.pay, error: a.error }; });
    try { localStorage.setItem(BK_RUN_KEY, JSON.stringify({ runId: o.runId, step: o.step, sel: [...o.sel], acc, at: Date.now() })); } catch (e) { /* full */ }
}

function bkResume() {
    // Bulk always starts on its own home card after the app is opened again: no step is restored.
    // Orders of an earlier run are not lost: the server's background checker still places any that get paid.
    try { localStorage.removeItem(BK_RUN_KEY); } catch (e) { /* ignore */ }
    BK.view = 'home';
}

/* ── tab hook ── */

(function bkInit() {
    const orig = window.switchTab;
    window.switchTab = function (tabId, ...rest) {
        const back = BK.keepView;
        BK.keepView = false;
        if (!back && !BK.pick && BK.view !== 'home') { BK.view = 'home'; BK.detail = ''; bkCloseQr(); }   // any tab tap: Bulk opens on its home again
        orig(tabId, ...rest);
        if (tabId === 'tools') { if (!state.wallet && window.loadWallet) loadWallet(); bkRender(); }
        else bkRenderDock();   // the floating bar only shows on the Bulk tab
        bkPill();
    };
    // while picking, nothing is saved over the user's own cart (localStorage / server copy)
    if (window.srRestoreCart) { const origRestore = window.srRestoreCart; window.srRestoreCart = function (...x) { if (!BK.pick) origRestore(...x); }; }
    if (window.srSaveCart) { bkRealSave = window.srSaveCart; window.srSaveCart = function (...a) { if (!BK.pick) bkRealSave(...a); }; }
    // the pick-mode bar shows the live item count
    const origBar = window.srUpdateCartBar;
    if (origBar) window.srUpdateCartBar = function (...a) { origBar(...a); if (BK.pick) bkPill(); };
    bkResume();
    document.addEventListener('DOMContentLoaded', () => { if (state.activeTab === 'tools') bkRender(); });
})();
