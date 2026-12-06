// Data layer for the admin panel: Firebase (real) or Demo (sample data, in memory).
import { firebaseConfig } from './firebase-config.js';
import { buildSummary, applyGuard, DAY_MS } from './summary.js';

const V = '12.9.0';
const ms = (v) => (v == null ? 0 : typeof v === 'number' ? v : v.toMillis ? v.toMillis() : 0);
export const isDemo = String(firebaseConfig.apiKey).startsWith('PASTE');

function normShop(id, x) {
  return { ...x, id, verifiedUntil: ms(x.verifiedUntil), foundingUntil: ms(x.foundingUntil),
    sponsoredUntil: ms(x.sponsoredUntil), createdAt: ms(x.createdAt), approvedAt: ms(x.approvedAt) };
}

export async function makeBackend() {
  return isDemo ? makeDemo() : makeFirebase();
}

// ---------------------------------------------------------------- Firebase
async function makeFirebase() {
  const { initializeApp } = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-app.js`);
  const A = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-auth.js`);
  const F = await import(`https://www.gstatic.com/firebasejs/${V}/firebase-firestore.js`);
  const app = initializeApp(firebaseConfig);
  const auth = A.getAuth(app);
  const db = F.getFirestore(app);
  const ts = (msv) => F.Timestamp.fromMillis(msv);

  const api = {
    onAuth: (cb) => A.onAuthStateChanged(auth, cb),
    login: () => A.signInWithPopup(auth, new A.GoogleAuthProvider()),
    logout: () => A.signOut(auth),
    async isAdmin(uid) { return (await F.getDoc(F.doc(db, 'admins', uid))).exists(); },

    async shops(status) {
      const statuses = status === 'rejected' ? ['rejected', 'suspended'] : [status];
      const q = F.query(F.collection(db, 'shops'), F.where('status', 'in', statuses), F.orderBy('createdAt', 'desc'), F.limit(300));
      return (await F.getDocs(q)).docs.map((d) => normShop(d.id, d.data()));
    },
    async cityShops(city) {
      const q = F.query(F.collection(db, 'shops'), F.where('city', '==', city));
      return (await F.getDocs(q)).docs.map((d) => normShop(d.id, d.data()));
    },
    async cityRates(city) {
      const q = F.query(F.collection(db, 'rates'), F.where('city', '==', city));
      return (await F.getDocs(q)).docs.map((d) => ({ ...d.data(), t: ms(d.data().updatedAt) }));
    },
    async media(id) { return (await F.getDoc(F.doc(db, 'shopMedia', id))).data() || {}; },

    /** Approve; first N shops per city become Founding Shops (free Verified for X days). */
    async approve(shop, cfg) {
      const now = Date.now();
      await F.runTransaction(db, async (tx) => {
        const cRef = F.doc(db, 'counters', shop.city);
        const sRef = F.doc(db, 'shops', shop.id);
        const c = await tx.get(cRef);
        const s = await tx.get(sRef);
        const cur = s.data() || {};
        const n = c.data()?.foundingCount || 0;
        const upd = { status: 'approved', approvedAt: F.serverTimestamp(), rejectReason: null };
        if (cur.foundingNo == null && n < cfg.foundingLimit) {
          const until = now + cfg.foundingDays * DAY_MS;
          upd.foundingNo = n + 1;
          upd.foundingUntil = ts(until);
          upd.verifiedUntil = ts(Math.max(ms(cur.verifiedUntil), until));
          tx.set(cRef, { foundingCount: n + 1 }, { merge: true });
        }
        tx.update(sRef, upd);
      });
    },
    setStatus: (id, status, reason = null) => F.updateDoc(F.doc(db, 'shops', id), { status, rejectReason: reason }),
    extend: async (id, field, days) => {
      const s = (await F.getDoc(F.doc(db, 'shops', id))).data() || {};
      const base = Math.max(ms(s[field]), Date.now());
      await F.updateDoc(F.doc(db, 'shops', id), { [field]: ts(base + days * DAY_MS) });
    },
    clearField: (id, field) => F.updateDoc(F.doc(db, 'shops', id), { [field]: null }),
    reviewRate: (shopId, ok) => F.updateDoc(F.doc(db, 'rates', shopId), ok ? { reviewed: true } : { rejected: true }),

    async feedback(status) {
      const q = F.query(F.collection(db, 'feedback'), F.where('status', '==', status), F.orderBy('createdAt', 'desc'), F.limit(200));
      return (await F.getDocs(q)).docs.map((d) => ({ id: d.id, ...d.data(), createdAt: ms(d.data().createdAt) }));
    },
    setFeedback: (id, status) => F.updateDoc(F.doc(db, 'feedback', id), { status }),

    async purchases() {
      const q = F.query(F.collection(db, 'purchases'), F.orderBy('createdAt', 'desc'), F.limit(200));
      return (await F.getDocs(q)).docs.map((d) => ({ id: d.id, ...d.data(), createdAt: ms(d.data().createdAt) }));
    },
    async confirmPurchase(p) {
      const field = { verified_seller_monthly: 'verifiedUntil', sponsored_shop_monthly: 'sponsoredUntil' }[p.productId];
      if (field && p.shopId) await api.extend(p.shopId, field, 30);
      if (p.productId === 'boost_post_24h' && p.postId) {
        await F.updateDoc(F.doc(db, 'posts', p.postId), { boostedUntil: ts(Date.now() + DAY_MS) });
      }
      await F.updateDoc(F.doc(db, 'purchases', p.id), { status: 'verified', confirmedBy: 'admin' });
    },
    rejectPurchase: (p) => F.updateDoc(F.doc(db, 'purchases', p.id), { status: 'rejected' }),

    async broadcasts() {
      const q = F.query(F.collection(db, 'broadcasts'), F.orderBy('createdAt', 'desc'), F.limit(30));
      return (await F.getDocs(q)).docs.map((d) => ({ id: d.id, ...d.data(), createdAt: ms(d.data().createdAt) }));
    },
    sendBroadcast: (b) => F.addDoc(F.collection(db, 'broadcasts'), { ...b, createdAt: F.serverTimestamp(), sent: false }),

    async reference() { return (await F.getDoc(F.doc(db, 'market', 'reference'))).data() || {}; },
    setReference: (r) => F.setDoc(F.doc(db, 'market', 'reference'), { ...r, updatedAt: F.serverTimestamp(), source: 'admin' }),
    async config() { return (await F.getDoc(F.doc(db, 'config', 'app'))).data() || {}; },
    setConfig: (c) => F.setDoc(F.doc(db, 'config', 'app'), c, { merge: true }),

    async summary(city) { return (await F.getDoc(F.doc(db, 'cities', city))).data() || null; },
    async recompute(city, cfg) {
      const [shops, rates, prev, hist] = await Promise.all([
        api.cityShops(city), api.cityRates(city),
        F.getDoc(F.doc(db, 'cities', city)), F.getDoc(F.doc(db, 'cities', city, 'meta', 'history')),
      ]);
      const { summary, history } = buildSummary({ cityId: city, shops, rates, now: Date.now(),
        previous: prev.data() || null, history: hist.data() || null, flagPct: cfg.flagPct });
      const b = F.writeBatch(db);
      b.set(F.doc(db, 'cities', city), summary);
      b.set(F.doc(db, 'cities', city, 'meta', 'history'), history);
      await b.commit();
      return summary;
    },
  };
  return api;
}

// ---------------------------------------------------------------- Demo
function makeDemo() {
  const now = Date.now();
  const city = 'rahim-yar-khan';
  const names = ['Al-Madina Jewellers', 'Haji Bashir Gold House', 'Noor Jewellers', 'Royal Gold Smith', 'Bismillah Jewellers', 'Zam Zam Gold'];
  const shops = new Map();
  const rates = new Map();
  names.forEach((n, i) => {
    const id = 'demo' + i;
    shops.set(id, { id, name: n, owner: 'Owner ' + (i + 1), city, bazaar: 'Sarafa Bazaar', address: 'Sarafa Bazaar, RYK',
      phone: '+9230011' + (10000 + i), whatsapp: '+9230011' + (10000 + i), status: 'approved', foundingNo: i + 1,
      foundingUntil: now + 80 * DAY_MS, verifiedUntil: now + 80 * DAY_MS, sponsoredUntil: i === 1 ? now + 20 * DAY_MS : 0,
      createdAt: now - 9 * DAY_MS, lat: 28.42, lng: 70.29 });
    const k24 = i === 5 ? 372000 : 398000 + i * 300;
    rates.set(id, { shopId: id, city, t: now - i * 3600000, sell: { k24, k22: Math.round(k24 * 22 / 24) }, buy: { k24: k24 - 4000 }, reviewed: false, rejected: false });
  });
  shops.set('new1', { id: 'new1', name: 'New Star Jewellers', owner: 'Ali Raza', city, bazaar: 'Shahi Bazaar', address: 'Shop 12, Shahi Bazaar',
    phone: '+923001112233', whatsapp: '+923001112233', status: 'pending', createdAt: now - 3600000, lat: 28.421, lng: 70.296 });
  shops.set('new2', { id: 'new2', name: 'Faisal Gold', owner: 'Faisal', city, bazaar: 'Model Town', address: 'Model Town Road',
    phone: '+923004445566', whatsapp: '+923004445566', status: 'pending', createdAt: now - 7200000 });
  const feedback = [
    { id: 'f1', kind: 'suggest', text: 'Please add Sadiqabad shops too.', contact: '', city, status: 'new', createdAt: now - 5000000, appVersion: '1.0.0+1' },
    { id: 'f2', kind: 'report', text: 'Shop rate looks too low, please check.', shopId: 'demo5', city, status: 'new', createdAt: now - 9000000, appVersion: '1.0.0+1' },
  ];
  const purchases = [{ id: 'pu1', productId: 'verified_seller_monthly', shopId: 'demo2', status: 'needs_review', error: 'demo', createdAt: now - 3000000 }];
  const broadcasts = [];
  let reference = { goldUsdOz: 3795.1, silverUsdOz: 46.35, usdPkr: 276.1 };
  let config = {};
  let summary = null;
  let counter = 6;
  const later = (v) => new Promise((r) => setTimeout(() => r(v), 120));

  const api = {
    onAuth: (cb) => setTimeout(() => cb({ uid: 'demo-admin', email: 'demo@admin' }), 50),
    login: async () => {}, logout: async () => location.reload(),
    isAdmin: async () => true,
    shops: async (status) => later([...shops.values()].filter((s) => (status === 'rejected' ? ['rejected', 'suspended'] : [status]).includes(s.status))),
    cityShops: async (c) => later([...shops.values()].filter((s) => s.city === c)),
    cityRates: async (c) => later([...rates.values()].filter((r) => r.city === c)),
    media: async () => ({}),
    async approve(shop, cfg) {
      const s = shops.get(shop.id);
      s.status = 'approved'; s.rejectReason = null;
      if (s.foundingNo == null && counter < cfg.foundingLimit) {
        counter++; s.foundingNo = counter; s.foundingUntil = Date.now() + cfg.foundingDays * DAY_MS;
        s.verifiedUntil = Math.max(s.verifiedUntil || 0, s.foundingUntil);
      }
    },
    setStatus: async (id, status, reason = null) => { Object.assign(shops.get(id), { status, rejectReason: reason }); },
    extend: async (id, field, days) => { const s = shops.get(id); s[field] = Math.max(s[field] || 0, Date.now()) + days * DAY_MS; },
    clearField: async (id, field) => { shops.get(id)[field] = 0; },
    reviewRate: async (id, ok) => { Object.assign(rates.get(id), ok ? { reviewed: true } : { rejected: true }); },
    feedback: async (st) => later(feedback.filter((f) => f.status === st)),
    setFeedback: async (id, st) => { feedback.find((f) => f.id === id).status = st; },
    purchases: async () => later(purchases),
    confirmPurchase: async (p) => { if (p.shopId) await api.extend(p.shopId, 'verifiedUntil', 30); p.status = 'verified'; },
    rejectPurchase: async (p) => { p.status = 'rejected'; },
    broadcasts: async () => later(broadcasts),
    sendBroadcast: async (b) => { broadcasts.unshift({ ...b, id: 'b' + broadcasts.length, createdAt: Date.now(), sent: false }); },
    reference: async () => reference,
    setReference: async (r) => { reference = r; },
    config: async () => config,
    setConfig: async (c) => { config = { ...config, ...c }; },
    summary: async () => summary,
    async recompute(c, cfg) {
      summary = buildSummary({ cityId: c, shops: [...shops.values()], rates: [...rates.values()], now: Date.now(), previous: summary, history: null, flagPct: cfg.flagPct }).summary;
      return summary;
    },
  };
  return api;
}

export { applyGuard };
