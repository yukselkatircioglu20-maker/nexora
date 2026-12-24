// Saf hesaplama fonksiyonları. Komisyon daima nominal değer (fiyat × miktar) üzerinden.
const dir = side => side === 'LONG' ? 1 : -1;
const fee = (price, qty, rate, bnb = false) => price * qty * rate * (bnb ? 0.9 : 1);
const gross = (side, entry, exit, qty) => dir(side) * (exit - entry) * qty;
// Pozitif oran: LONG öder, SHORT alır. Sonuç işaretlidir (negatif = ödeme).
const funding = (side, qty, mark, rate) => -dir(side) * qty * mark * rate;
const marginFor = s => (s.tradePct ?? 10) / 100 * (s.mode === 'initial' ? s.initialBalance : s.balance);
// Izole marjin için yaklaşık likidasyon fiyatı (kademeli bakım marjini hesaba katılmaz).
const liqPrice = (side, entry, lev, mmr) =>
  Math.max(0, entry * (1 - dir(side) / lev) / (1 - dir(side) * mmr));
const floorStep = (q, step) => {
  const d = (String(step).split('.')[1] || '').replace(/0+$/, '').length;
  return Number((Math.floor(q / step + 1e-9) * step).toFixed(d));
};
// Stop gerçekleşirse tahmini toplam zarar (iki komisyon dahil).
const riskAtStop = (side, entry, stop, qty, rate, bnb) =>
  -gross(side, entry, stop, qty) + fee(entry, qty, rate, bnb) + fee(stop, qty, rate, bnb);
function maxDrawdown(start, nets) {
  let eq = start, peak = start, dd = 0;
  for (const n of nets) { eq += n; peak = Math.max(peak, eq); if (peak > 0) dd = Math.max(dd, (peak - eq) / peak); }
  return dd * 100;
}
// Türkiye saati (UTC+3) ile gün / hafta (Pazartesi) / ay başlangıcı
function periodStart(kind, now = Date.now()) {
  const d = new Date(now + 3 * 3600e3);
  d.setUTCHours(0, 0, 0, 0);
  if (kind === 'week') d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
  if (kind === 'month') d.setUTCDate(1);
  return d.getTime() - 3 * 3600e3;
}
// Uygulama kapalıyken 1 dakikalık mumlarda ilk tetiklenen seviye. Aynı mumda ikisi varsa Stop Loss sayılır.
function firstHit(p, candles) {
  const d = dir(p.side);
  for (const k of candles) {
    const [t, o, h, l] = k.slice(0, 4).map(Number);
    if (t + 60000 <= p.checkedUntil || t < (p.openedAt || 0)) continue; // açılış mumu hariç
    const partial = t < p.checkedUntil, time = Math.max(t, p.checkedUntil);
    const worst = d > 0 ? l : h, bestPx = d > 0 ? h : l;
    if (d * (worst - p.stop) <= 0) {
      const price = partial ? p.stop : d > 0 ? Math.min(o, p.stop) : Math.max(o, p.stop); // boşluk varsa daha kötü fiyat
      return { time, price, reason: (d * (price - p.liq) <= 0 ? 'Likidasyon' : 'Stop Loss') + ' (uygulama kapalıyken)' };
    }
    if (d * (bestPx - p.takeProfit) >= 0) return { time, price: p.takeProfit, reason: 'Take Profit (uygulama kapalıyken)' };
  }
  return null;
}


const C = { dir, fee, gross, funding, marginFor, liqPrice, floorStep, riskAtStop, maxDrawdown, periodStart, firstHit };
const DEFAULTS = {
  initialBalance: 1000, balance: 1000, mode: 'current',
  takerPct: 0.05, makerPct: 0.02, bnbDiscount: false, mmrPct: 0.5,
  maxLeverage: 3, maxPositions: 3, maxTotalMarginPct: 30, maxRiskPct: 2,
  dailyLossPct: 3, weeklyLossPct: 8, maxSpreadPct: 0.05,
  emergency: false, emergencyAction: 'keep',
  botOn: false, botSince: 0, botNote: '', botLeverage: 2, minScore: 7, atrStopMult: 1.5, rr: 2, maxConsecLosses: 3, cooldownMin: 15, maxAtrPct: 1.5, minAtrPct: 0.1, minStopPct: 0.6, maxSameSide: 10, scanCount: 30, minVolumeM: 50, maxRangePct: 30, tradePct: 10
};
const RANGES = { takerPct: [0, 1], makerPct: [0, 1], mmrPct: [0, 10], maxLeverage: [1, 20], maxPositions: [1, 30], tradePct: [1, 10],
  maxTotalMarginPct: [1, 100], maxRiskPct: [0.1, 100], dailyLossPct: [0.1, 100], weeklyLossPct: [0.1, 100], maxSpreadPct: [0.001, 5],
  botLeverage: [1, 20], minScore: [5, 10], atrStopMult: [0.5, 5], rr: [1, 5], maxConsecLosses: [1, 20], cooldownMin: [0, 240], maxAtrPct: [0.1, 10], minAtrPct: [0, 1], minStopPct: [0.2, 5], maxSameSide: [1, 30], scanCount: [5, 60], minVolumeM: [1, 10000], maxRangePct: [5, 500] };
const must = (ok, msg) => { if (!ok) throw Object.assign(new Error(msg), { user: true }); };
const num = v => { const n = Number(v); must(v !== '' && v !== null && Number.isFinite(n), 'Geçersiz sayı'); return n; };

const GAP = 15000;
function createEngine(store, now = Date.now) {
  const raw = store.load();
  let D = raw ? JSON.parse(raw) : { s: {}, positions: [], trades: [], ledger: [], log: [] };
  D.s = { ...DEFAULTS, ...D.s };
  let s = D.s, depth = 0;
  const market = {};
  const flush = () => { if (!depth) store.save(JSON.stringify(D)); };
  const save = flush;
  const log = msg => { D.log.unshift({ t: now(), msg }); D.log.length = Math.min(D.log.length, 1000); flush(); };
  const move = (type, amount, note, t = now()) => { s.balance += amount; D.ledger.push({ t, type, amount, balance: s.balance, note }); flush(); };
  // Tek seferde yazılır; hata olursa bellekteki durum geri alınır.
  const atomic = fn => {
    const before = JSON.stringify(D);
    depth++;
    try { const r = fn(); store.save(JSON.stringify(D)); return r; }
    catch (e) { D = JSON.parse(before); s = D.s; throw e; }
    finally { depth--; }
  };
  const positions = () => D.positions.map(p => ({ ...p }));
  const putPos = p => { const i = D.positions.findIndex(x => x.symbol === p.symbol); if (i < 0) D.positions.push(p); else D.positions[i] = p; flush(); };
  const trades = () => D.trades;
  const fresh = sym => market[sym] && now() - market[sym].t < 10000;
  const exitPrice = p => p.side === 'LONG' ? market[p.symbol].bid : market[p.symbol].ask;
  const feeRate = () => s.takerPct / 100;

  function view(p) {
    const stale = !fresh(p.symbol);
    const price = market[p.symbol] ? exitPrice(p) : p.entry;
    const g = C.gross(p.side, p.entry, price, p.qty);
    const closeFee = C.fee(price, p.qty, feeRate(), s.bnbDiscount);
    const net = g - p.openFee - closeFee + p.funding;
    return { ...p, price, stale, notional: price * p.qty, gross: g, closeFee, net, roi: net / p.margin * 100 };
  }
  const realizedSince = t => D.ledger.reduce((a, l) => a + (l.t >= t && ['pnl', 'fee', 'funding'].includes(l.type) ? l.amount : 0), 0);

  function lossGuard(extra = 0) {
    const open = positions().map(view).reduce((a, p) => a + Math.min(0, p.gross - p.closeFee), 0);
    for (const [kind, pct, label] of [['day', s.dailyLossPct, 'Günlük'], ['week', s.weeklyLossPct, 'Haftalık']]) {
      const loss = -(realizedSince(C.periodStart(kind, now())) + open) + extra;
      must(loss < s.balance * pct / 100, `${label} zarar sınırı: yeni işlem açılamaz`);
    }
  }

  function open({ symbol, side, leverage, stop, takeProfit, source, meta }) {
    must(!s.emergency, 'Acil durdurma etkin');
    must(market[symbol], 'Desteklenmeyen parite veya fiyat yok');
    must(side === 'LONG' || side === 'SHORT', 'Geçersiz yön');
    must(fresh(symbol), 'Güncel piyasa verisi yok: işlem engellendi');
    const m = market[symbol], lev = num(leverage);
    stop = num(stop); takeProfit = num(takeProfit);
    must(Number.isInteger(lev) && lev >= 1 && lev <= s.maxLeverage, `Kaldıraç 1 ile ${s.maxLeverage} arasında olmalı`);
    must((m.ask - m.bid) / m.bid * 100 <= s.maxSpreadPct, 'Spread çok yüksek');
    const open = positions();
    must(!open.some(p => p.symbol === symbol), 'Bu paritede zaten açık pozisyon var');
    must(open.length < s.maxPositions, 'Maksimum açık pozisyon sayısına ulaşıldı');
    const entry = side === 'LONG' ? m.ask : m.bid, margin = C.marginFor(s);
    const qty = C.floorStep(margin * lev / entry, m.step);
    must(qty > 0 && qty * entry >= m.minNotional, `İşlem büyüklüğü borsanın minimumunun altında (${m.minNotional} USDT)`);
    const used = open.reduce((a, p) => a + p.margin, 0), realMargin = qty * entry / lev;
    const openFee = C.fee(entry, qty, feeRate(), s.bnbDiscount);
    must(realMargin + openFee <= s.balance - used, 'Yetersiz bakiye');
    must(used + realMargin <= s.balance * s.maxTotalMarginPct / 100 + 1e-9, 'Maksimum toplam marjin aşılıyor');
    const d = C.dir(side), liq = C.liqPrice(side, entry, lev, s.mmrPct / 100);
    const out = side === 'LONG' ? m.bid : m.ask;
    must(stop > 0 && d * (out - stop) > 0, 'Stop Loss yanlış tarafta');
    must(d * (takeProfit - entry) > 0, 'Take Profit yanlış tarafta');
    must(d * (stop - liq) > 0, 'Stop Loss likidasyon fiyatının ötesinde');
    const risk = C.riskAtStop(side, entry, stop, qty, feeRate(), s.bnbDiscount);
    must(risk <= s.balance * s.maxRiskPct / 100, `Risk ${risk.toFixed(2)} USDT, işlem başı sınır ${(s.balance * s.maxRiskPct / 100).toFixed(2)} USDT`);
    lossGuard(risk);
    atomic(() => {
      putPos({ source: source === 'Bot' ? 'Bot' : 'Manuel', meta, symbol, side, entry, qty, margin: realMargin, leverage: lev, stop, takeProfit, liq, openFee, funding: 0, fundingUntil: now(), checkedUntil: now(), openedAt: now() });
      move('fee', -openFee, `${symbol} açılış komisyonu`);
      log(`${symbol} ${side} açıldı @ ${entry} (marjin ${realMargin.toFixed(2)}, stopta risk ${risk.toFixed(2)} USDT)`);
    });
  }

  // at: uygulama kapalıyken tetiklenen seviye için {price, time}
  function close(symbol, reason = 'Manuel', at) {
    const p = positions().find(x => x.symbol === symbol);
    must(p, 'Açık pozisyon bulunamadı');
    if (!at) {
      must(fresh(symbol), 'Güncel fiyat yok: kapatılamadı');
      must(now() - p.checkedUntil <= GAP, 'Geçmiş fiyatlar kontrol ediliyor, birkaç saniye sonra deneyin');
    }
    const exit = at ? at.price : exitPrice(p), time = at ? at.time : now();
    let g = C.gross(p.side, p.entry, exit, p.qty);
    const closeFee = C.fee(exit, p.qty, feeRate(), s.bnbDiscount);
    // İzole marjin: likidasyonda zarar marjini aşamaz.
    if (reason.startsWith('Likidasyon')) g = Math.max(g, closeFee - p.margin);
    atomic(() => {
      D.positions = D.positions.filter(x => x.symbol !== symbol);
      move('pnl', g, `${symbol} brüt PNL`, time);
      move('fee', -closeFee, `${symbol} kapanış komisyonu`, time);
      const t = { ...p, exit, closedAt: time, gross: g, closeFee, net: g - p.openFee - closeFee + p.funding, reason };
      D.trades.push(t);
      log(`${symbol} kapatıldı (${reason}) net ${t.net.toFixed(2)} USDT`);
    });
  }

  function touch(symbol) {
    const p = positions().find(x => x.symbol === symbol);
    if (p) putPos({ ...p, checkedUntil: now() });
  }

  // events: [{fundingTime, fundingRate, markPrice}] — borsanın gerçekleşen fonlama kayıtları
  function applyFunding(symbol, events) {
    for (const e of [...events].sort((a, b) => a.fundingTime - b.fundingTime)) {
      const p = positions().find(x => x.symbol === symbol);
      if (!p || e.fundingTime <= p.fundingUntil || e.fundingTime > now()) continue;
      const mark = Number(e.markPrice) || market[symbol]?.mark;
      if (!mark) return;
      const amt = C.funding(p.side, p.qty, mark, Number(e.fundingRate));
      atomic(() => { putPos({ ...p, funding: p.funding + amt, fundingUntil: e.fundingTime }); move('funding', amt, `${symbol} fonlama`); });
    }
  }

  function monitor() {
    for (const p of positions()) {
      if (!fresh(p.symbol)) continue;
      if (now() - p.checkedUntil > GAP) continue;
      const d = C.dir(p.side), price = exitPrice(p), mark = market[p.symbol].mark;
      if (d * (mark - p.liq) <= 0) close(p.symbol, 'Likidasyon');
      else if (d * (price - p.stop) <= 0) close(p.symbol, 'Stop Loss');
      else if (d * (price - p.takeProfit) >= 0) close(p.symbol, 'Take Profit');
    }
  }

  function balanceChange(type, value) {
    const v = num(value);
    must(v >= 0 && v <= 1e9, 'Geçersiz tutar');
    const used = positions().reduce((a, p) => a + p.margin, 0);
    atomic(() => {
      if (type === 'initial') { must(v > 0, 'Tutar sıfırdan büyük olmalı'); log(`Giriş bakiyesi ${s.initialBalance} → ${v}`); s.initialBalance = v; save(); }
      else if (type === 'set') { must(v >= used, 'Kullanılan marjinin altına inemez'); move('adjust', v - s.balance, 'Bakiye düzenleme'); }
      else if (type === 'deposit') move('deposit', v, 'Para ekleme');
      else if (type === 'withdraw') { must(v <= s.balance - used, 'Kullanılabilir bakiyeden fazla çekilemez'); move('withdraw', -v, 'Para çekme'); }
      else must(false, 'Geçersiz işlem');
    });
  }

  function settings(patch) {
    const next = {};
    for (const [k, v] of Object.entries(patch)) {
      if (RANGES[k]) { const n = num(v), [a, b] = RANGES[k]; must(n >= a && n <= b, `${k}: ${a}–${b} arası olmalı`); next[k] = n; }
      else if (k === 'mode') { must(v === 'current' || v === 'initial', 'Geçersiz mod'); next[k] = v; }
      else if (k === 'bnbDiscount') next[k] = v === true;
      else if (k === 'emergencyAction') { must(v === 'keep' || v === 'close', 'Geçersiz seçim'); next[k] = v; }
      else must(false, `Bilinmeyen ayar: ${k}`);
    }
    atomic(() => { Object.assign(s, next); save(); log('Ayarlar güncellendi: ' + JSON.stringify(next)); });
  }

  function emergency(on) {
    atomic(() => { s.emergency = on === true; if (s.emergency) { s.botOn = false; s.botNote = ''; } save(); log(s.emergency ? 'ACİL DURDURMA etkin' : 'Acil durdurma kaldırıldı'); });
    if (s.emergency && s.emergencyAction === 'close')
      for (const p of positions()) { try { close(p.symbol, 'Acil durdurma'); } catch (e) { log(`${p.symbol}: ${e.message}. Yeniden denenecek.`); } }
  }

  function bot(on, why = '') {
    must(!on || !s.emergency, 'Önce acil durdurmayı kaldırın');
    atomic(() => { s.botOn = on === true; s.botNote = why; if (s.botOn) s.botSince = now(); save(); log(s.botOn ? 'Bot başlatıldı' : why || 'Bot durduruldu'); });
  }

  // Acil durdurma "kapat" seçiliyken veri yoksa kapanış sonraki döngüde yeniden denenir.
  function tick() {
    if (s.emergency && s.emergencyAction === 'close')
      for (const p of positions()) if (fresh(p.symbol)) close(p.symbol, 'Acil durdurma');
    monitor();
  }

  function state() {
    const pos = positions().map(view), tr = trades();
    const sum = (a, f) => a.reduce((x, y) => x + f(y), 0);
    const wins = tr.filter(t => t.net > 0), losses = tr.filter(t => t.net < 0);
    const used = sum(pos, p => p.margin);
    const fees = sum(tr, t => t.openFee + t.closeFee) + sum(pos, p => p.openFee);
    const fund = sum(tr, t => t.funding) + sum(pos, p => p.funding);
    const unreal = sum(pos, p => p.gross);
    return {
      settings: s, market, positions: pos, trades: tr,
      stats: {
        available: s.balance - used, nextMargin: C.marginFor(s), positionValue: sum(pos, p => p.notional),
        profit: sum(wins, t => t.net), loss: sum(losses, t => t.net), unrealized: unreal, fees, funding: fund,
        netTotal: sum(tr, t => t.net) + sum(pos, p => p.net),
        addedNet: D.ledger.reduce((a, l) => a + (['deposit', 'withdraw', 'adjust'].includes(l.type) ? l.amount : 0), 0),
        grossWin: sum(tr, t => Math.max(0, t.gross)), grossLoss: sum(tr, t => Math.min(0, t.gross)),
        day: realizedSince(C.periodStart('day', now())), week: realizedSince(C.periodStart('week', now())), month: realizedSince(C.periodStart('month', now())),
        count: tr.length, wins: wins.length, losses: losses.length, winRate: tr.length ? wins.length / tr.length * 100 : null,
        avgWin: wins.length ? sum(wins, t => t.net) / wins.length : null, avgLoss: losses.length ? sum(losses, t => t.net) / losses.length : null,
        best: wins.length ? Math.max(...wins.map(t => t.net)) : null, worst: losses.length ? Math.min(...losses.map(t => t.net)) : null,
        maxDrawdown: C.maxDrawdown(s.initialBalance, tr.map(t => t.net))
      },
      ledger: D.ledger.filter(l => ['deposit', 'withdraw', 'adjust'].includes(l.type)).slice(-100).reverse(),
      log: D.log.slice(0, 100)
    };
  }

  // Yeni deneme: ayarlar kalır; bakiye, pozisyonlar ve geçmiş sıfırlanır.
  function reset(value) {
    const v = num(value);
    must(v > 0 && v <= 1e9, 'Tutar sıfırdan büyük olmalı');
    atomic(() => {
      Object.assign(D, { positions: [], trades: [], ledger: [], log: [], diag: undefined });
      Object.assign(s, { initialBalance: v, balance: v, botOn: false, botSince: 0, botNote: '' });
      log(`Yeni deneme başlatıldı: ${v} USDT`);
    });
  }

  function diag(fn) { D.diag ||= { since: now(), scans: 0, reasons: {} }; fn(D.diag); flush(); }

  // Bulut modunda telefon, sunucudaki veriyi buradan yükler.
  function replace(json) { D = JSON.parse(json); D.s = { ...DEFAULTS, ...D.s }; s = D.s; }

  return { market, replace, reset, diag, data: () => JSON.parse(JSON.stringify(D)), bot, cfg: () => ({ ...s }), trades: () => D.trades.slice(), touch, raw: () => JSON.stringify(D), open, close, applyFunding, tick, balanceChange, settings, emergency, state, positions, log };
}


function createPoller(engine, onStatus, base = 'https://fapi.binance.com', shared = {}, readOnly = () => false) {
  const filters = shared.filters ||= {};
  let busy = false, lastFunding = 0;
  const get = async path => {
    if (Date.now() < shared.waitUntil) throw new Error('istek sınırı, bekleniyor');
    const r = await fetch(base + path, { signal: AbortSignal.timeout(6000) });
    if (r.status === 429 || r.status === 418) shared.waitUntil = Date.now() + 1000 * Number(r.headers.get('retry-after') || 60);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  };
  const fundingSince = p => get(`/fapi/v1/fundingRate?symbol=${p.symbol}&startTime=${p.fundingUntil + 1}&limit=1000`);

  async function catchUp(p) {
    let from = Math.floor(p.checkedUntil / 60000) * 60000, hit = null;
    while (!hit && from < Date.now()) {
      const k = await get(`/fapi/v1/klines?symbol=${p.symbol}&interval=1m&startTime=${from}&limit=1500`);
      hit = C.firstHit(p, k);
      if (k.length < 1500) break;
      from = k[k.length - 1][0] + 60000;
    }
    const events = await fundingSince(p);
    engine.applyFunding(p.symbol, events.filter(e => !hit || e.fundingTime <= hit.time));
    if (hit) engine.close(p.symbol, hit.reason, hit);
    else engine.touch(p.symbol);
  }

  poll.get = get;
  return poll;
  async function poll() {
    if (busy || Date.now() < shared.waitUntil) return;
    busy = true;
    try {
      if (!(Date.now() - shared.lastInfo < 3600e3)) {
        const info = await get('/fapi/v1/exchangeInfo');
        const held = new Set(engine.positions().map(p => p.symbol)), next = {};
        for (const x of info.symbols) {
          const usable = /^[A-Z0-9]+USDT$/.test(x.symbol) && (x.contractType || 'PERPETUAL') === 'PERPETUAL' && (x.status || 'TRADING') === 'TRADING';
          if (!usable && !held.has(x.symbol)) continue;
          const f = t => x.filters.find(y => y.filterType === t);
          next[x.symbol] = { step: Number((f('MARKET_LOT_SIZE') || f('LOT_SIZE')).stepSize), minNotional: Number(f('MIN_NOTIONAL')?.notional || 5) };
        }
        for (const k of Object.keys(filters)) { delete filters[k]; if (!next[k]) delete engine.market[k]; }
        Object.assign(filters, next);
        shared.lastInfo = Date.now();
      }
      const started = Date.now();
      const [book, prem] = await Promise.all([get('/fapi/v1/ticker/bookTicker'), get('/fapi/v1/premiumIndex')]);
      if (Date.now() - started > 8000) return; // telefon uyuduysa bayat cevabı kullanma
      const books = new Map(book.map(x => [x.symbol, x])), marks = new Map(prem.map(x => [x.symbol, x]));
      for (const sym in filters) {
        const b = books.get(sym), p = marks.get(sym);
        if (!b || !p || !(+b.bidPrice > 0)) { delete engine.market[sym]; continue; }
        engine.market[sym] = { bid: +b.bidPrice, ask: +b.askPrice, mark: +p.markPrice, rate: +p.lastFundingRate, ...filters[sym], t: Date.now() };
      }
      onStatus({ connected: true, error: null });
      if (readOnly()) return; // bulut modunda işlemleri sunucu yönetir
      const gapped = engine.positions().filter(p => Date.now() - p.checkedUntil > GAP);
      if (gapped.length) { for (const p of gapped) await catchUp(p); return; } // sonraki turda güncel fiyatla devam
      if (Date.now() - lastFunding > 30000) {
        for (const p of engine.positions()) engine.applyFunding(p.symbol, await fundingSince(p));
        lastFunding = Date.now();
      }
      engine.tick();
      for (const p of engine.positions()) if (engine.market[p.symbol] && Date.now() - engine.market[p.symbol].t < 10000) engine.touch(p.symbol);
    } catch (e) {
      onStatus({ connected: false, error: e.message });
    } finally { busy = false; }
  };
}


// Göstergeler yalnızca kapanmış mumlarla hesaplanır. Bu bir yapay zekâ tahmini değil, kural tabanlı puanlamadır.
function emaSeries(v, n) {
  const k = 2 / (n + 1);
  let e = v.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const out = [e];
  for (const x of v.slice(n)) { e += k * (x - e); out.push(e); }
  return out;
}
function rsi(c, n = 14) {
  let g = 0, l = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= n) { g += up / n; l += dn / n; } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; }
  }
  return l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l);
}
function macdHist(c) {
  const a = emaSeries(c, 12), b = emaSeries(c, 26);
  const m = b.map((x, i) => a[i + 14] - x), s = emaSeries(m, 9);
  return [m.at(-2) - s.at(-2), m.at(-1) - s.at(-1)];
}
function atr(k, n = 14) {
  let a = 0;
  for (let i = 1; i < k.length; i++) {
    const t = Math.max(k[i].h - k[i].l, Math.abs(k[i].h - k[i - 1].c), Math.abs(k[i].l - k[i - 1].c));
    a = i <= n ? a + t / n : (a * (n - 1) + t) / n;
  }
  return a;
}
function bollinger(c, n = 20) {
  const x = c.slice(-n), mid = x.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(x.reduce((a, b) => a + (b - mid) ** 2, 0) / n);
  return { upper: mid + 2 * sd, lower: mid - 2 * sd };
}
function trend(k) {
  const c = k.map(x => x.c), a = emaSeries(c, 9).at(-1), b = emaSeries(c, 21).at(-1), d = emaSeries(c, 50).at(-1), p = c.at(-1);
  return a > b && b > d && p > d ? 1 : a < b && b < d && p < d ? -1 : 0;
}

function analyze(tf, cfg) {
  if (['1m', '5m', '15m', '1h'].some(i => !tf[i] || tf[i].length < 60)) return { signal: false, side: null, score: 0, why: 'Yeterli mum verisi yok' };
  const k5 = tf['5m'], c5 = k5.map(x => x.c), last = k5.at(-1), price = tf['1m'].at(-1).c;
  const e9 = emaSeries(c5, 9).at(-1), e21 = emaSeries(c5, 21).at(-1), e50 = emaSeries(c5, 50).at(-1);
  const r = rsi(c5), [h0, h1] = macdHist(c5), a = atr(k5), bb = bollinger(c5);
  const vol = k5.slice(-21, -1).reduce((s, x) => s + x.v, 0) / 20;
  const t1h = trend(tf['1h']), t15 = trend(tf['15m']);
  const m1 = tf['1m'].map(x => x.c), m9 = emaSeries(m1, 9).at(-1);
  const old = tf['15m'].slice(-51, -3), res = Math.max(...old.map(x => x.h)), sup = Math.min(...old.map(x => x.l));

  const results = [1, -1].map(d => {
    const pts = [
      [t1h === d, 2, '1s trend'], [t15 === d, 2, '15dk trend'],
      [d * (e9 - e21) > 0, 1, 'EMA 9/21'], [d * (last.c - e50) > 0, 1, 'EMA 50'],
      [d * h1 > 0 && d * (h1 - h0) > 0, 1, 'MACD'],
      [d > 0 ? r >= 50 && r <= 68 : r >= 32 && r <= 50, 1, 'RSI'],
      [last.v > vol * 1.1, 1, 'hacim'], [d * (price - m9) > 0, 1, '1dk ivme']
    ];
    const hit = pts.filter(x => x[0]);
    const blocks = [];
    if (t1h === -d) blocks.push('1 saatlik trend ters');
    if (d > 0 ? r > 75 : r < 25) blocks.push('RSI aşırı bölgede');
    if (d > 0 ? price > bb.upper : price < bb.lower) blocks.push('fiyat Bollinger bandı dışında');
    if (a / price * 100 > cfg.maxAtrPct) blocks.push('aşırı oynaklık');
    if (a / price * 100 < cfg.minAtrPct) blocks.push('oynaklık çok düşük');
    if (last.h - last.l > 3 * a) blocks.push('ani sert hareket');
    const level = d > 0 ? res : sup;
    if (d * (level - price) > 0 && d * (level - price) < a) blocks.push(d > 0 ? 'direnç çok yakın' : 'destek çok yakın');
    return { side: d > 0 ? 'LONG' : 'SHORT', score: hit.reduce((s, x) => s + x[1], 0), used: hit.map(x => x[2]), blocks };
  });
  const best = results[0].score >= results[1].score ? results[0] : results[1];
  const signal = best.score >= cfg.minScore && !best.blocks.length;
  return {
    signal, side: best.side, score: best.score, rsi: r, atrPct: a / price * 100,
    stopDist: Math.max(cfg.atrStopMult * a, price * cfg.minStopPct / 100), // çok dar stop komisyona yenilir
    why: signal ? best.used.join(', ') : best.blocks[0] || `puan yetersiz (${best.score}/${cfg.minScore})`
  };
}

// 1. aşama: tüm coinleri tek istekle ele, en hareketlileri seç.
function pickMovers(tickers, market, cfg) {
  const lev = Math.min(cfg.botLeverage, cfg.maxLeverage), notional = C.marginFor(cfg) * lev;
  const eligible = [];
  for (const t of tickers) {
    const m = market[t.symbol];
    if (!m || !(+t.lowPrice > 0)) continue;
    const volume = +t.quoteVolume, range = (t.highPrice - t.lowPrice) / t.lowPrice * 100;
    if (volume < cfg.minVolumeM * 1e6 || range > cfg.maxRangePct) continue; // sığ veya aşırı oynak
    if ((m.ask - m.bid) / m.bid * 100 > cfg.maxSpreadPct) continue;
    if (C.floorStep(notional / m.ask, m.step) * m.ask < m.minNotional) continue; // bu bakiyeyle açılamaz
    eligible.push({ sym: t.symbol, range, volume });
  }
  eligible.sort((a, b) => b.range - a.range);
  return { total: Object.keys(market).length, eligible: eligible.length, selected: eligible.slice(0, cfg.scanCount) };
}

function createBot(engine, get, ready, now = Date.now, cache = {}, refresh = async () => {}) {
  const view = { status: 'Kapalı', signals: {}, universe: null, pickedAt: 0, pickedKey: '' };
  const logged = {};
  let busy = false;
  const LEN = { '1m': 6e4, '5m': 3e5, '15m': 9e5, '1h': 36e5 };
  const note = (sym, msg) => { if (logged[sym] !== msg) { logged[sym] = msg; engine.log(`Bot ${sym}: ${msg}`); } };
  // Yeni mum kapanana kadar aynı veri tekrar indirilmez (internet ve istek sınırı tasarrufu).
  const candles = async (sym, i) => {
    const c = cache[sym + i];
    if (c && now() < c.until) return c.k;
    const raw = (await get(`/fapi/v1/klines?symbol=${sym}&interval=${i}&limit=200`)).filter(x => x[6] < now());
    const k = raw.map(x => ({ h: +x[2], l: +x[3], c: +x[4], v: +x[5] }));
    if (raw.length) cache[sym + i] = { k, until: raw.at(-1)[6] + LEN[i] + 1000 };
    return k;
  };

  view.scan = async function () {
    const cfg = engine.cfg();
    if (!cfg.botOn) { view.status = cfg.botNote || 'Kapalı'; return; }
    if (busy) return;
    const recent = engine.trades().filter(t => t.source === 'Bot' && t.closedAt >= cfg.botSince).slice(-cfg.maxConsecLosses);
    if (recent.length >= cfg.maxConsecLosses && recent.every(t => t.net < 0)) {
      engine.bot(false, `Risk nedeniyle durduruldu: art arda ${cfg.maxConsecLosses} zarar`);
      view.status = engine.cfg().botNote; return;
    }
    if (!ready() || engine.positions().some(p => now() - p.checkedUntil > GAP)) { view.status = 'Bağlantı bekleniyor'; return; }
    busy = true; view.status = 'Piyasayı tarıyor';
    try {
      const found = [], started = now();
      const key = [cfg.botSince, cfg.scanCount, cfg.minVolumeM, cfg.maxRangePct, cfg.maxSpreadPct, cfg.botLeverage, cfg.maxLeverage, cfg.mode].join();
      if (!view.universe || !view.universe.selected.length || key !== view.pickedKey || now() - view.pickedAt > 3e5) {
        view.universe = pickMovers(await get('/fapi/v1/ticker/24hr'), engine.market, cfg);
        view.pickedAt = now(); view.pickedKey = key;
        engine.log(`Bot: ${view.universe.total} coin tarandı, ${view.universe.eligible} uygun, en hareketli ${view.universe.selected.length} tanesi inceleniyor`);
      }
      const list = view.universe.selected.map(x => x.sym).filter(s => engine.market[s]);
      for (const s of Object.keys(view.signals)) if (!list.includes(s)) delete view.signals[s];
      let failed = '', fails = 0;
      for (let n = 0; n < list.length; n += 4) {
        await Promise.all(list.slice(n, n + 4).map(async sym => {
          try {
            const tf = {};
            await Promise.all(['1m', '5m', '15m', '1h'].map(async i => { tf[i] = await candles(sym, i); }));
            const a = analyze(tf, cfg);
            view.signals[sym] = a;
            if (a.signal) found.push({ sym, ...a });
          } catch (e) { fails++; failed = `${sym}: ${e.message}`; delete view.signals[sym]; }
        }));
      }
      if (failed) note('veri', `mum verisi alınamadı (${fails} parite), son hata ${failed}`);
      if (!list.length || fails === list.length) { view.status = 'Bağlantı bekleniyor'; return; }
      if (now() - started > 60000 || !ready()) { view.status = 'Bağlantı bekleniyor'; return; }
      if (found.length) await refresh();
      for (const f of found.sort((a, b) => b.score - a.score)) {
        const s = engine.cfg(); // tarama sırasında durdurulmuş olabilir
        if (!s.botOn || s.emergency) break;
        const open = engine.positions(), m = engine.market[f.sym];
        if (!m || open.some(p => p.symbol === f.sym)) continue;
        if (open.length >= s.maxPositions) { view.signals[f.sym].why = 'maksimum açık pozisyon sayısı dolu'; continue; }
        if (open.filter(p => p.side === f.side).length >= s.maxSameSide) { view.signals[f.sym].why = 'aynı yönde pozisyon sınırı dolu'; continue; }
        const last = engine.trades().filter(t => t.symbol === f.sym).at(-1);
        if (last && now() - last.closedAt < s.cooldownMin * 60000) { view.signals[f.sym].why = 'kapanış sonrası bekleme süresi'; continue; }
        const d = f.side === 'LONG' ? 1 : -1, entry = d > 0 ? m.ask : m.bid;
        view.status = 'İşlem açılıyor';
        try {
          engine.open({ symbol: f.sym, side: f.side, leverage: Math.min(s.botLeverage, s.maxLeverage),
            stop: entry - d * f.stopDist, takeProfit: entry + d * f.stopDist * s.rr, source: 'Bot',
            meta: { range24h: +(view.universe.selected.find(x => x.sym === f.sym)?.range || 0).toFixed(1), score: f.score, why: f.why, rsi: +f.rsi.toFixed(1), atrPct: +f.atrPct.toFixed(3), stopPct: +(f.stopDist / entry * 100).toFixed(3) } });
          engine.log(`Bot ${f.sym}: ${f.side} puan ${f.score}/10 (${f.why})`);
          delete logged[f.sym];
        } catch (e) {
          if (!e.user) throw e;
          view.signals[f.sym].why = e.message;
          note(f.sym, `sinyal var ama açılmadı: ${e.message.replace(/Risk [\d.]+ USDT, .*/, 'işlem başı risk sınırı')}`);
        }
      }
      const held = engine.positions().map(p => p.symbol);
      engine.diag(d => {
        d.scans++;
        for (const [sym, g] of Object.entries(view.signals)) {
          if (held.includes(sym)) continue;
          const key = g.why.replace(/ \(.*\)/, '').replace(/[\d.,]+/g, 'N');
          d.reasons[key] = (d.reasons[key] || 0) + 1;
        }
      });
      view.status = engine.positions().length ? 'Pozisyon yönetiliyor' : 'Sinyal bekliyor';
    } catch (e) {
      note('hata', `tarama hatası: ${e.message}`);
      view.status = 'Bağlantı bekleniyor';
    } finally { busy = false; }
  };
  return view;
}

// Supabase Edge Function: botu sunucuda çalıştırır. Yalnızca PAPER (sanal) işlem; Binance'e emir gönderen kod yoktur.
const env = k => Deno.env.get(k);
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY') || JSON.parse(env('SUPABASE_SECRET_KEYS') || '{}').default;
const BINANCE = env('BINANCE_URL') || 'https://fapi.binance.com';
const shared = {}, candleCache = {}; // sıcak sunucu örneğinde tekrar indirmeyi azaltır

async function db(query, body) {
  const headers = { apikey: SERVICE_KEY, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  if (SERVICE_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + SERVICE_KEY;
  const r = await fetch(`${env('SUPABASE_URL')}/rest/v1/nexora?id=eq.1${query}`, { method: body ? 'PATCH' : 'GET', headers, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`Veritabanı hatası ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
const sha = async x => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)));
const same = async (a, b) => { const [x, y] = await Promise.all([sha(a), sha(b)]); return x.reduce((d, v, i) => d | (v ^ y[i]), 0) === 0; };

async function lock(wait) {
  const token = crypto.randomUUID(), end = Date.now() + wait;
  do {
    const now = new Date();
    const rows = await db(`&or=(lock_until.is.null,lock_until.lt.${now.toISOString()})`, { lock_token: token, lock_until: new Date(+now + 90000).toISOString() });
    if (rows.length) return { token, row: rows[0] };
    await new Promise(r => setTimeout(r, 700));
  } while (Date.now() < end);
  return null;
}

async function run(action, args, row) {
  let raw = row.data, view = row.view ? JSON.parse(row.view) : {};
  const fail = m => { throw Object.assign(new Error(m), { user: true }); };
  if (action === 'import') {
    const d = args.data;
    if (!d || typeof d.s !== 'object' || !Number.isFinite(d.s.balance) || !['positions', 'trades', 'ledger', 'log'].every(k => Array.isArray(d[k]))) fail('Geçersiz yedek');
    d.s.botOn = false;
    raw = JSON.stringify(d); view = {};
  }
  const engine = createEngine({ load: () => raw, save: v => { raw = v; } });
  let conn = view.conn || { connected: false, error: null };
  const poll = createPoller(engine, c => {
    if (c.connected !== conn.connected) engine.log(c.connected ? 'Sunucu: Binance verisi bağlandı' : 'Sunucu: Binance verisi alınamadı: ' + c.error);
    conn = c;
  }, BINANCE, shared);
  const refresh = async () => {
    await poll();
    if (engine.positions().some(p => Date.now() - p.checkedUntil > GAP)) await poll(); // ilk tur geçmişi kontrol eder, ikincisi güncel fiyatı
  };
  const active = engine.cfg().botOn || engine.positions().length;
  if (action === 'tick' && !active) {
    view.status = engine.cfg().botNote || 'Kapalı';
  } else if (action !== 'import') {
    await refresh();
    if (action === 'tick') {
      const bot = createBot(engine, poll.get, () => conn.connected, Date.now, candleCache, refresh);
      for (const k of ['signals', 'universe', 'pickedAt', 'pickedKey']) if (view[k] != null) bot[k] = view[k];
      await bot.scan();
      Object.assign(view, { status: bot.status, signals: bot.signals, universe: bot.universe, pickedAt: bot.pickedAt, pickedKey: bot.pickedKey });
    } else {
      const commands = {
        open: () => engine.open(args), close: () => engine.close(args.symbol), balanceChange: () => engine.balanceChange(args.type, args.amount),
        settings: () => engine.settings(args), emergency: () => engine.emergency(args.on), bot: () => engine.bot(args.on), reset: () => engine.reset(args.amount)
      };
      if (!Object.hasOwn(commands, action)) fail('Bilinmeyen komut');
      commands[action]();
      if (action === 'reset') view = {};
      if (action === 'bot') view.status = args.on ? 'Sunucu taramaya hazırlanıyor' : 'Kapalı';
    }
  }
  view.conn = conn;
  if (action === 'tick') view.lastTick = Date.now();
  return { raw, view };
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, x-nexora-key', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const reply = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { ...CORS, 'Content-Type': 'application/json' } });

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  let held = null;
  try {
    if (req.method !== 'POST') return reply(405, { error: 'POST gerekli' });
    const [row] = await db('');
    if (!row) return reply(500, { error: 'Kurulum SQL dosyası çalıştırılmamış' });
    if (!await same(req.headers.get('x-nexora-key') || '', row.secret)) return reply(401, { error: 'Bot şifresi yanlış' });
    const { action, args = {} } = await req.json();
    if (action === 'state') {
      const view = row.view ? JSON.parse(row.view) : {};
      if (!args.full && args.rev === row.rev) return reply(200, { view, rev: row.rev, started: !!row.data });
      let data = row.data;
      if (data && !args.full) { const d = JSON.parse(data); d.log = d.log.slice(0, 150); data = JSON.stringify(d); }
      return reply(200, { data, view, rev: row.rev, started: !!row.data });
    }
    held = await lock(action === 'tick' ? 0 : 25000);
    if (!held) return action === 'tick' ? reply(200, { skipped: true }) : reply(409, { error: 'Sunucu meşgul, tekrar deneyin' });
    const { raw, view } = await run(action, args, held.row);
    const saved = await db(`&lock_token=eq.${held.token}`, { data: raw, view: JSON.stringify(view), rev: held.row.rev + (raw !== held.row.data ? 1 : 0), lock_token: null, lock_until: null });
    held = null;
    if (!saved.length) throw new Error('Kayıt yazılamadı (kilit süresi doldu)');
    return reply(200, { ok: true });
  } catch (e) {
    if (!e.user) console.error(e);
    if (held) await db(`&lock_token=eq.${held.token}`, { lock_token: null, lock_until: null }).catch(() => {});
    return reply(e.user ? 400 : 500, { error: e.message });
  }
});

