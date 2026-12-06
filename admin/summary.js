// COPY of functions/summary.js (keep in sync). Used by the admin panel to
// find flagged rates and to recompute a city summary by hand.
// Inputs use plain numbers: shop.*Until and rate.t are milliseconds.

export const KARATS = ['k24', 'k22', 'k21', 'k18'];
export const DAY_MS = 86400000;

export function dayKey(ms) {
  const d = new Date(ms + 5 * 3600000); // Pakistan time, UTC+5
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

export function median(v) {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Returns {ok:[rate], flagged:[{rate, dev}]} */
export function applyGuard(rates, now, flagPct = 3, minShops = 3) {
  const valid = rates.filter((r) => !r.rejected && (r.sell?.k24 || 0) > 0);
  const fresh = valid.filter((r) => now - r.t < DAY_MS);
  const pool = fresh.length ? fresh : valid;
  const med = {};
  for (const k of KARATS) med[k] = median(pool.map((r) => r.sell?.[k] || 0).filter((x) => x > 0));
  const ok = [], flagged = [];
  for (const r of valid) {
    let dev = 0;
    if (pool.length >= minShops) {
      for (const k of KARATS) {
        const v = r.sell?.[k] || 0, m = med[k] || 0;
        if (v > 0 && m > 0) dev = Math.max(dev, (Math.abs(v - m) / m) * 100);
      }
    }
    if (dev > flagPct && !r.reviewed) flagged.push({ rate: r, dev });
    else ok.push(r);
  }
  return { ok, flagged };
}

function stat(pool, get) {
  let sum = 0, n = 0, mn = Infinity, mx = 0, mnS = null, mxS = null;
  for (const r of pool) {
    const v = get(r);
    if (!v || v <= 0) continue;
    sum += v; n++;
    if (v < mn) { mn = v; mnS = r.shopId; }
    if (v > mx) { mx = v; mxS = r.shopId; }
  }
  if (!n) return null;
  return { avg: Math.round(sum / n), min: mn, max: mx, n, minShop: mnS, maxShop: mxS };
}

/**
 * shops: [{id,name,bazaar,phone,whatsapp,lat,lng,status,city,verifiedUntil,foundingUntil,foundingNo,sponsoredUntil}]
 * rates: [{shopId,city,sell,buy,silverSell,silverBuy,t,reviewed,rejected}]
 * previous: previous summary doc or null; history: {days,k24,...} or null
 * Returns {summary, history, flagged}
 */
export function buildSummary({ cityId, shops, rates, now, previous, history, flagPct = 3 }) {
  const approved = new Map(shops.filter((s) => s.status === 'approved' && s.city === cityId).map((s) => [s.id, s]));
  const cityRates = rates.filter((r) => approved.has(r.shopId));
  const guard = applyGuard(cityRates, now, flagPct);
  const fresh = guard.ok.filter((r) => now - r.t < DAY_MS);
  const avgPool = fresh.length ? fresh : guard.ok;

  const sell = {}, buy = {};
  for (const k of KARATS) {
    const s = stat(avgPool, (r) => r.sell?.[k]); if (s) sell[k] = s;
    const b = stat(avgPool, (r) => r.buy?.[k]); if (b) buy[k] = b;
  }
  const silver = stat(avgPool, (r) => r.silverSell);
  const today = dayKey(now);

  // history: upsert today, keep 400 days
  const h = history || {};
  const days = [...(h.days || [])];
  const vals = {};
  for (const k of [...KARATS, 'b24']) {
    vals[k] = [...(h[k] || [])];
    while (vals[k].length < days.length) vals[k].push(0);
  }
  if (sell.k24) {
    const idx = days.length && days[days.length - 1] === today ? days.length - 1 : -1;
    if (idx < 0) days.push(today);
    for (const k of KARATS) {
      const v = sell[k]?.avg || 0;
      if (idx < 0) vals[k].push(v); else vals[k][idx] = v;
    }
    const b = buy.k24?.avg || 0;
    if (idx < 0) vals.b24.push(b); else vals.b24[idx] = b;
  }
  while (days.length > 400) { days.shift(); for (const k in vals) vals[k].shift(); }

  const prev = { sell: {}, buy: {}, day: null };
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i] < today) {
      prev.day = days[i];
      for (const k of KARATS) if (vals[k][i] > 0) prev.sell[k] = vals[k][i];
      if (vals.b24[i] > 0) prev.buy.k24 = vals.b24[i];
      break;
    }
  }

  const intraday = previous && previous.day === today ? [...(previous.intraday || [])] : [];
  const avg24 = sell.k24?.avg;
  if (avg24 && (!intraday.length || intraday[intraday.length - 1].v !== avg24)) intraday.push({ t: now, v: avg24 });
  while (intraday.length > 60) intraday.shift();

  const rateById = new Map(guard.ok.map((r) => [r.shopId, r]));
  const shopsOut = [];
  for (const s of approved.values()) {
    const r = rateById.get(s.id);
    if (!r) continue;
    shopsOut.push({
      id: s.id, name: s.name || '', bazaar: s.bazaar || '', phone: s.phone || '',
      wa: s.whatsapp || s.phone || '', lat: s.lat ?? null, lng: s.lng ?? null,
      v: (s.verifiedUntil || 0) > now || (s.foundingUntil || 0) > now,
      f: s.foundingNo != null,
      s: (s.sponsoredUntil || 0) > now,
      sell: r.sell || {}, buy: r.buy || {}, ag: r.silverSell ?? null, t: r.t,
    });
  }
  shopsOut.sort((a, b) => (a.sell.k24 || 1e12) - (b.sell.k24 || 1e12));

  const summary = {
    cityId, day: today, updatedAt: now, count: avgPool.length,
    flaggedCount: guard.flagged.length, stale: fresh.length === 0,
    sell, buy, silver, prev, shops: shopsOut, intraday,
  };
  return { summary, history: { days, ...vals }, flagged: guard.flagged };
}
