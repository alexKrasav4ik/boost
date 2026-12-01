'use strict';
const crypto = require('crypto');

const RANKS = '23456789TJQKA';
const SUITS = 'shdc';

function newDeck() {
  const d = [];
  for (const r of RANKS) for (const s of SUITS) d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

const rv = (c) => RANKS.indexOf(c[0]) + 2;
const RN = { 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };

const CAT_NAMES = ['Старшая карта', 'Пара', 'Две пары', 'Сет', 'Стрит', 'Флеш', 'Фулл-хаус', 'Каре', 'Стрит-флеш'];

function eval5(cs) {
  const ranks = cs.map(rv).sort((a, b) => b - a);
  const flush = cs.every((c) => c[1] === cs[0][1]);
  const uniq = new Set(ranks);
  let straightHigh = 0;
  if (uniq.size === 5) {
    if (ranks[0] - ranks[4] === 4) straightHigh = ranks[0];
    else if (ranks[0] === 14 && ranks[1] === 5) straightHigh = 5;
  }
  const cnt = {};
  for (const r of ranks) cnt[r] = (cnt[r] || 0) + 1;
  const groups = Object.entries(cnt)
    .map(([r, c]) => [+r, c])
    .sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  let cat, kick;
  if (straightHigh && flush) { cat = 8; kick = [straightHigh]; }
  else if (groups[0][1] === 4) { cat = 7; kick = [groups[0][0], groups[1][0]]; }
  else if (groups[0][1] === 3 && groups[1][1] === 2) { cat = 6; kick = [groups[0][0], groups[1][0]]; }
  else if (flush) { cat = 5; kick = ranks; }
  else if (straightHigh) { cat = 4; kick = [straightHigh]; }
  else if (groups[0][1] === 3) { cat = 3; kick = groups.map((g) => g[0]); }
  else if (groups[0][1] === 2 && groups[1][1] === 2) { cat = 2; kick = groups.map((g) => g[0]); }
  else if (groups[0][1] === 2) { cat = 1; kick = groups.map((g) => g[0]); }
  else { cat = 0; kick = ranks; }
  let score = cat;
  for (let i = 0; i < 5; i++) score = score * 15 + (kick[i] || 0);
  return { score, cat, kick };
}

function describe(cat, kick) {
  const n = CAT_NAMES[cat];
  switch (cat) {
    case 0: return `${n} ${RN[kick[0]]}`;
    case 1: return `Пара ${RN[kick[0]]}`;
    case 2: return `Две пары ${RN[kick[0]]} и ${RN[kick[1]]}`;
    case 3: return `Сет ${RN[kick[0]]}`;
    case 4: return `Стрит до ${RN[kick[0]]}`;
    case 5: return `Флеш, старшая ${RN[kick[0]]}`;
    case 6: return `Фулл-хаус ${RN[kick[0]]} на ${RN[kick[1]]}`;
    case 7: return `Каре ${RN[kick[0]]}`;
    case 8: return kick[0] === 14 ? 'Роял-флеш' : `Стрит-флеш до ${RN[kick[0]]}`;
  }
  return n;
}

// Best 5-card hand out of 5..7 cards
function evalBest(cards) {
  let best = null;
  const n = cards.length;
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++)
      for (let c = b + 1; c < n; c++)
        for (let d = c + 1; d < n; d++)
          for (let e = d + 1; e < n; e++) {
            const five = [cards[a], cards[b], cards[c], cards[d], cards[e]];
            const r = eval5(five);
            if (!best || r.score > best.score) best = { ...r, five };
          }
  best.name = describe(best.cat, best.kick);
  return best;
}

// Fast 7-card score (same encoding as eval5/evalBest), used for equity.
const RV = {};
const SV = {};
for (const r of RANKS) for (const su of SUITS) { RV[r + su] = RANKS.indexOf(r) + 2; SV[r + su] = SUITS.indexOf(su); }
function straightHigh(m) {
  if (m & (1 << 14)) m |= 2;
  for (let h = 14; h >= 5; h--) {
    const need = 0b11111 << (h - 4);
    if ((m & need) === need) return h;
  }
  return 0;
}
function enc(cat, k) {
  let s = cat;
  for (let i = 0; i < 5; i++) s = s * 15 + (k[i] || 0);
  return s;
}
function score7(cards) {
  const cnt = new Array(15).fill(0);
  const sm = [0, 0, 0, 0];
  const sc = [0, 0, 0, 0];
  let mask = 0;
  for (const c of cards) {
    const r = RV[c], su = SV[c];
    cnt[r]++; sm[su] |= 1 << r; sc[su]++; mask |= 1 << r;
  }
  let fs = -1;
  for (let su = 0; su < 4; su++) if (sc[su] >= 5) fs = su;
  if (fs >= 0) { const sh = straightHigh(sm[fs]); if (sh) return enc(8, [sh]); }
  let quad = 0; const trips = []; const pairs = []; const singles = [];
  for (let r = 14; r >= 2; r--) {
    if (cnt[r] === 4) quad = r;
    else if (cnt[r] === 3) trips.push(r);
    else if (cnt[r] === 2) pairs.push(r);
    else if (cnt[r] === 1) singles.push(r);
  }
  const top = (excl, n) => {
    const out = [];
    for (let r = 14; r >= 2 && out.length < n; r--) if (cnt[r] && !excl.includes(r)) out.push(r);
    return out;
  };
  if (quad) return enc(7, [quad, ...top([quad], 1)]);
  if (trips.length && (trips.length > 1 || pairs.length)) return enc(6, [trips[0], trips.length > 1 ? Math.max(trips[1], pairs[0] || 0) : pairs[0]]);
  if (fs >= 0) {
    const k = [];
    for (let r = 14; r >= 2 && k.length < 5; r--) if (sm[fs] & (1 << r)) k.push(r);
    return enc(5, k);
  }
  const sh = straightHigh(mask);
  if (sh) return enc(4, [sh]);
  if (trips.length) return enc(3, [trips[0], ...top([trips[0]], 2)]);
  if (pairs.length >= 2) return enc(2, [pairs[0], pairs[1], ...top([pairs[0], pairs[1]], 1)]);
  if (pairs.length) return enc(1, [pairs[0], ...top([pairs[0]], 3)]);
  return enc(0, top([], 5));
}

// Pot share (0..100) of each hand given a partial board. Exact for ≤2 cards to come, Monte Carlo otherwise.
function equity(holes, board, dead = []) {
  const known = new Set([...holes.flat(), ...board, ...dead]);
  const rest = [];
  for (const r of RANKS) for (const s of SUITS) if (!known.has(r + s)) rest.push(r + s);
  const need = 5 - board.length;
  const share = holes.map(() => 0);
  let trials = 0;
  const run = (extra) => {
    const b = board.concat(extra);
    const scores = holes.map((h) => score7(h.concat(b)));
    const best = Math.max(...scores);
    const w = scores.filter((x) => x === best).length;
    scores.forEach((x, i) => { if (x === best) share[i] += 1 / w; });
    trials++;
  };
  if (need === 0) run([]);
  else if (need === 1) for (const a of rest) run([a]);
  else if (need === 2) {
    for (let i = 0; i < rest.length; i++) for (let j = i + 1; j < rest.length; j++) run([rest[i], rest[j]]);
  } else {
    const deck = rest.slice();
    for (let t = 0; t < 2500; t++) {
      for (let k = 0; k < need; k++) {
        const j = k + Math.floor(Math.random() * (deck.length - k));
        [deck[k], deck[j]] = [deck[j], deck[k]];
      }
      run(deck.slice(0, need));
    }
  }
  return share.map((x) => Math.round((x / trials) * 100));
}

module.exports = { newDeck, evalBest, eval5, score7, equity, RANKS, SUITS };
