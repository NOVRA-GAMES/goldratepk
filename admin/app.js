import { makeBackend, isDemo, applyGuard } from './backend.js';
import { CITIES } from './firebase-config.js';
import { median, KARATS } from './summary.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = (v) => (v ? 'Rs ' + Math.round(v).toLocaleString('en-PK') : '—');
const date = (ms) => (ms ? new Date(ms).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const DEFAULTS = { flagPct: 3, sponsoredMax: 3, foundingLimit: 100, foundingDays: 90, adsForPremium: 3, streakDays: 7, serverReminders: false };

let api, cfg = { ...DEFAULTS };
let tab = 'shops', shopFilter = 'pending', fbFilter = 'new';

function status(msg, isErr = false) {
  const el = $('#status');
  el.textContent = msg;
  el.className = isErr ? 'err' : 'muted';
}

async function guard(fn, okMsg) {
  try {
    status('Working…');
    await fn();
    status(okMsg || 'Done');
  } catch (e) {
    console.error(e);
    status(e.message || String(e), true);
  }
}

function confirmDlg(title, bodyHtml) {
  return new Promise((resolve) => {
    $('#dlgTitle').textContent = title;
    $('#dlgBody').innerHTML = bodyHtml;
    const d = $('#dlg');
    d.onclose = () => resolve(d.returnValue === 'ok' ? d : null);
    d.showModal();
  });
}

// ---------------------------------------------------------------- shops
async function renderShops() {
  const list = await api.shops(shopFilter);
  const city = $('#city').value;
  const rows = list.filter((s) => shopFilter === 'pending' || s.city === city);
  $('#shopList').innerHTML = rows.length ? '' : '<p class="muted">Nothing here.</p>';
  const now = Date.now();
  for (const s of rows) {
    const el = document.createElement('div');
    el.className = 'card';
    const badges = [
      s.foundingNo != null ? `<span class="tag gold">Founding #${s.foundingNo}</span>` : '',
      (s.verifiedUntil > now || s.foundingUntil > now) ? `<span class="tag blue">Verified till ${date(Math.max(s.verifiedUntil, s.foundingUntil))}</span>` : '',
      s.sponsoredUntil > now ? `<span class="tag orange">Sponsored till ${date(s.sponsoredUntil)}</span>` : '',
    ].join(' ');
    el.innerHTML = `
      <div class="row"><div class="grow">
        <h3>${esc(s.name)} <small class="muted">${esc(CITIES[s.city] || s.city)}</small></h3>
        <div>${esc(s.owner)} · ${esc(s.bazaar)}</div>
        <div class="muted">${esc(s.address)}</div>
        <div>Phone <a href="tel:${esc(s.phone)}">${esc(s.phone)}</a> · WhatsApp ${esc(s.whatsapp)}
          ${s.lat ? ` · <a target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${s.lat},${s.lng}">map pin</a>` : ' · <span class="err">no map pin</span>'}</div>
        <div class="muted">Registered ${date(s.createdAt)} ${s.rejectReason ? '· Reason: ' + esc(s.rejectReason) : ''}</div>
        <div>${badges}</div>
      </div><div class="photo" data-photo></div></div>
      <div class="actions"></div>`;
    const act = el.querySelector('.actions');
    const btn = (label, cls, fn) => {
      const b = document.createElement('button');
      b.textContent = label;
      if (cls) b.className = cls;
      b.onclick = fn;
      act.appendChild(b);
    };
    btn('Photos', '', async () => {
      const m = await api.media(s.id);
      el.querySelector('[data-photo]').innerHTML =
        (m.photo ? `<img src="data:image/jpeg;base64,${m.photo}" alt="shop">` : '') +
        (m.logo ? `<img src="data:image/jpeg;base64,${m.logo}" alt="logo" class="logo">` : '') || '<span class="muted">No photos</span>';
    });
    if (s.status !== 'approved') {
      btn('Approve', 'primary', () => guard(async () => {
        await api.approve(s, cfg);
        await api.recompute(s.city, cfg);
        await refresh();
      }, `${s.name} approved`));
    }
    if (s.status === 'pending' || s.status === 'approved') {
      btn(s.status === 'pending' ? 'Reject' : 'Suspend', 'danger', async () => {
        const d = await confirmDlg(s.status === 'pending' ? 'Reject shop' : 'Suspend shop',
          '<label>Reason (shown to the shop)<input id="reason" maxlength="120"></label>');
        if (!d) return;
        const reason = d.querySelector('#reason').value || 'Details could not be verified';
        guard(async () => {
          await api.setStatus(s.id, s.status === 'pending' ? 'rejected' : 'suspended', reason);
          await api.recompute(s.city, cfg);
          await refresh();
        });
      });
    }
    if (s.status === 'approved') {
      btn('+30 days Verified', '', () => guard(async () => { await api.extend(s.id, 'verifiedUntil', 30); await refresh(); }));
      btn('+30 days Sponsored', '', () => guard(async () => { await api.extend(s.id, 'sponsoredUntil', 30); await refresh(); }));
      if (s.sponsoredUntil > now) btn('Stop sponsored', '', () => guard(async () => { await api.clearField(s.id, 'sponsoredUntil'); await refresh(); }));
    }
    $('#shopList').appendChild(el);
  }
  const pend = shopFilter === 'pending' ? rows.length : (await api.shops('pending')).length;
  $('#cntPending').textContent = pend || '';
}

// ---------------------------------------------------------------- flagged
async function renderFlagged() {
  const city = $('#city').value;
  const [shops, rates] = await Promise.all([api.cityShops(city), api.cityRates(city)]);
  const approved = new Map(shops.filter((s) => s.status === 'approved').map((s) => [s.id, s]));
  const pool = rates.filter((r) => approved.has(r.shopId));
  const { flagged } = applyGuard(pool, Date.now(), cfg.flagPct);
  const med = median(pool.filter((r) => !r.rejected).map((r) => r.sell?.k24 || 0).filter((x) => x > 0));
  $('#cntFlagged').textContent = flagged.length || '';
  $('#flaggedList').innerHTML = flagged.length ? '' : '<p class="muted">No flagged rates in this city.</p>';
  for (const { rate, dev } of flagged) {
    const s = approved.get(rate.shopId);
    const el = document.createElement('div');
    el.className = 'card';
    el.innerHTML = `<h3>${esc(s?.name)} <span class="tag red">${dev.toFixed(1)}% off</span></h3>
      <div>24K sell ${rs(rate.sell?.k24)} · city median ${rs(med)} · updated ${date(rate.t)}</div>
      <div class="muted">${KARATS.map((k) => `${k.slice(1)}K ${rs(rate.sell?.[k])}`).join(' · ')}</div>
      <div class="actions"><button class="primary" data-ok>Rate is real: show it</button><button class="danger" data-no>Fake: keep hidden</button>
      <a href="tel:${esc(s?.phone)}">Call shop</a></div>`;
    el.querySelector('[data-ok]').onclick = () => guard(async () => { await api.reviewRate(rate.shopId, true); await api.recompute(city, cfg); await renderFlagged(); });
    el.querySelector('[data-no]').onclick = () => guard(async () => { await api.reviewRate(rate.shopId, false); await api.recompute(city, cfg); await renderFlagged(); });
    $('#flaggedList').appendChild(el);
  }
}

// ---------------------------------------------------------------- feedback
async function renderFeedback() {
  const list = await api.feedback(fbFilter);
  if (fbFilter === 'new') $('#cntFeedback').textContent = list.length || '';
  $('#feedbackList').innerHTML = list.length ? '' : '<p class="muted">Nothing here.</p>';
  for (const f of list) {
    const el = document.createElement('div');
    el.className = 'card';
    el.innerHTML = `<div><span class="tag ${f.kind === 'report' ? 'red' : 'blue'}">${esc(f.kind)}</span>
      ${f.fromShopOwner ? '<span class="tag gold">shop owner</span>' : ''} <span class="muted">${date(f.createdAt)} · ${esc(CITIES[f.city] || f.city)} · v${esc(f.appVersion)}</span></div>
      <p class="pre">${esc(f.text)}</p>
      <div class="muted">${f.contact ? 'Contact: ' + esc(f.contact) : ''} ${f.shopId ? '· Shop: ' + esc(f.shopId) : ''}</div>
      <div class="actions"><button data-t>${f.status === 'new' ? 'Mark done' : 'Move to new'}</button></div>`;
    el.querySelector('[data-t]').onclick = () => guard(async () => { await api.setFeedback(f.id, f.status === 'new' ? 'done' : 'new'); await renderFeedback(); });
    $('#feedbackList').appendChild(el);
  }
}

// ---------------------------------------------------------------- purchases
async function renderPurchases() {
  const list = await api.purchases();
  const open = list.filter((p) => p.status === 'pending' || p.status === 'needs_review');
  $('#cntPurchases').textContent = open.length || '';
  $('#purchaseList').innerHTML = list.length ? '' : '<p class="muted">No payments yet.</p>';
  for (const p of list) {
    const el = document.createElement('div');
    el.className = 'card';
    el.innerHTML = `<div><b>${esc(p.productId)}</b> <span class="tag ${p.status === 'verified' ? 'blue' : p.status === 'rejected' ? 'red' : 'orange'}">${esc(p.status)}</span>
      <span class="muted">${date(p.createdAt)}</span></div>
      <div class="muted">shop ${esc(p.shopId || '—')} · order ${esc(p.orderId || '—')} ${p.error ? '· ' + esc(p.error) : ''}</div>
      <div class="actions"></div>`;
    if (p.status === 'pending' || p.status === 'needs_review') {
      const a = el.querySelector('.actions');
      const ok = document.createElement('button'); ok.className = 'primary'; ok.textContent = 'Confirm (+30 days)';
      ok.onclick = () => guard(async () => { await api.confirmPurchase(p); await renderPurchases(); });
      const no = document.createElement('button'); no.className = 'danger'; no.textContent = 'Reject';
      no.onclick = () => guard(async () => { await api.rejectPurchase(p); await renderPurchases(); });
      a.append(ok, no);
    }
    $('#purchaseList').appendChild(el);
  }
}

// ---------------------------------------------------------------- broadcasts
async function renderBroadcasts() {
  const list = await api.broadcasts();
  $('#bcList').innerHTML = list.length ? '' : '<p class="muted">Nothing sent yet.</p>';
  for (const b of list) {
    const el = document.createElement('div');
    el.className = 'card';
    el.innerHTML = `<b>${esc(b.title)}</b> <span class="muted">${date(b.createdAt)} · ${esc(b.city === 'all' ? 'All users' : CITIES[b.city] || b.city)} · ${b.sent ? 'push sent' : 'in-app only'}</span><p>${esc(b.body)}</p>`;
    $('#bcList').appendChild(el);
  }
}

// ---------------------------------------------------------------- settings
async function renderSettings() {
  const r = await api.reference();
  $('#refGold').value = r.goldUsdOz || '';
  $('#refSilver').value = r.silverUsdOz || '';
  $('#refPkr').value = r.usdPkr || '';
  $('#cfgFlag').value = cfg.flagPct;
  $('#cfgSponsored').value = cfg.sponsoredMax;
  $('#cfgFoundingLimit').value = cfg.foundingLimit;
  $('#cfgFoundingDays').value = cfg.foundingDays;
  $('#cfgAds').value = cfg.adsForPremium ?? 3;
  $('#cfgStreak').value = cfg.streakDays ?? 7;
  $('#cfgServerReminders').checked = !!cfg.serverReminders;
  const s = await api.summary($('#city').value);
  $('#summaryView').textContent = s
    ? `Day ${s.day} · ${s.count} shops in average · ${s.flaggedCount} flagged\n24K sell avg ${rs(s.sell?.k24?.avg)} (min ${rs(s.sell?.k24?.min)}, max ${rs(s.sell?.k24?.max)})\nUpdated ${date(s.updatedAt)}`
    : 'No summary yet for this city.';
}

// ---------------------------------------------------------------- wiring
async function refresh() {
  const render = { shops: renderShops, flagged: renderFlagged, feedback: renderFeedback, purchases: renderPurchases, notify: renderBroadcasts, settings: renderSettings }[tab];
  await guard(render, 'Up to date ' + new Date().toLocaleTimeString());
}

function wire() {
  for (const [id, name] of Object.entries(CITIES)) {
    $('#city').add(new Option(name, id));
    $('#bcCity').add(new Option(name, id));
  }
  $$('#tabs button').forEach((b) => (b.onclick = () => {
    tab = b.dataset.tab;
    $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    $$('[data-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.panel !== tab));
    refresh();
  }));
  $$('[data-filter]').forEach((b) => (b.onclick = () => {
    shopFilter = b.dataset.filter;
    $$('[data-filter]').forEach((x) => x.classList.toggle('active', x === b));
    refresh();
  }));
  $$('[data-fb]').forEach((b) => (b.onclick = () => {
    fbFilter = b.dataset.fb;
    $$('[data-fb]').forEach((x) => x.classList.toggle('active', x === b));
    refresh();
  }));
  $('#city').onchange = refresh;
  $('#btnRefresh').onclick = refresh;
  $('#btnSend').onclick = () => {
    const title = $('#bcTitle').value.trim(), body = $('#bcBody').value.trim();
    if (!title || !body) return status('Title and message are required', true);
    guard(async () => {
      await api.sendBroadcast({ title, body, city: $('#bcCity').value });
      $('#bcTitle').value = ''; $('#bcBody').value = '';
      await renderBroadcasts();
    }, 'Sent');
  };
  $('#btnRef').onclick = () => guard(() => api.setReference({
    goldUsdOz: +$('#refGold').value, silverUsdOz: +$('#refSilver').value, usdPkr: +$('#refPkr').value }), 'Reference saved');
  $('#btnCfg').onclick = () => guard(async () => {
    cfg = { flagPct: +$('#cfgFlag').value || 3, sponsoredMax: +$('#cfgSponsored').value || 3,
      foundingLimit: +$('#cfgFoundingLimit').value || 100, foundingDays: +$('#cfgFoundingDays').value || 90,
      adsForPremium: +$('#cfgAds').value || 3, streakDays: +$('#cfgStreak').value || 7,
      serverReminders: $('#cfgServerReminders').checked };
    await api.setConfig(cfg);
  }, 'Rules saved');
  $('#btnRecompute').onclick = () => guard(async () => { await api.recompute($('#city').value, cfg); await renderSettings(); }, 'Summary rebuilt');
  $('#btnLogin').onclick = () => api.login().catch((e) => ($('#loginMsg').textContent = e.message));
}

async function start() {
  wire();
  api = await makeBackend();
  if (isDemo) $('#demoBanner').classList.remove('hidden');
  api.onAuth(async (user) => {
    if (!user) {
      $('#login').classList.remove('hidden');
      $('#main').classList.add('hidden');
      $('#who').innerHTML = '';
      return;
    }
    if (!(await api.isAdmin(user.uid))) {
      $('#login').classList.remove('hidden');
      $('#loginMsg').innerHTML = `This account is not an admin. In Firebase console &gt; Firestore, create document <code>admins/${esc(user.uid)}</code> (any field), then reload.`;
      return;
    }
    $('#login').classList.add('hidden');
    $('#main').classList.remove('hidden');
    $('#who').innerHTML = `${esc(user.email || user.uid)} <button id="btnLogout">Log out</button>`;
    $('#btnLogout').onclick = () => api.logout();
    cfg = { ...DEFAULTS, ...(await api.config()) };
    await refresh();
    // counters for the other tabs
    renderFlagged().catch(() => {});
    renderFeedback().catch(() => {});
    renderPurchases().catch(() => {});
  });
}

start();
