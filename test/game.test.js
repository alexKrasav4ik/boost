'use strict';
// Simulates a 6-player Boost pool where people play 1–4 tables each, with random bots and a fake clock.
const assert = require('assert');
let clock = 1_000_000;
Date.now = () => clock;
const { Game } = require('../lib/game');

function invariant(g) {
  let sum = 0;
  for (const p of g.players.values()) sum += p.wallet;
  for (const e of g.entries.values()) sum += e.stack;
  for (const t of g.tables.values()) {
    if (t.finished) continue;
    t.hand.seats.forEach((s, i) => (sum += s.stack - t.credited[i]));
    sum += t.hand.potTotal;
  }
  const buy = [...g.players.values()].reduce((a, p) => a + p.buyIn, 0);
  assert.strictEqual(sum, buy, `chips leak: ${sum} vs ${buy}`);
}

const g = new Game('test', { sb: 1, bb: 2, buyIn: 200, maxBuyIn: 400, actionTime: 20 });
const ps = [];
for (let i = 0; i < 6; i++) {
  const p = g.addPlayer('bot' + i, 200);
  g.setConnected(p, +1);
  ps.push(p);
}
const st = { multi: 0, maxTables: 0, folds: 0, actions: 0, rebuys: 0, opened: 0, closed: 0, bbOuts: 0, maxEntries: 0 };
const handsSeen = new Set();
for (let step = 0; step < 60000; step++) {
  clock += 100;
  g.tick(clock);
  st.maxTables = Math.max(st.maxTables, g.tables.size);
  for (const p of ps) {
    if (p.left) continue;
    const es = g.entriesOf(p);
    st.maxEntries = Math.max(st.maxEntries, es.length);
    if (es.length < 4 && Math.random() < 0.0008) { g.command(p, { t: 'addTable', amount: 150 }); st.opened++; }
    if (es.length > 1 && Math.random() < 0.0004) { g.command(p, { t: 'closeTable', e: es[0].id }); st.closed++; continue; }
    for (const e of g.entriesOf(p)) {
      if (e.status === 'sitout' && e.stack <= 0) { g.command(p, { t: 'rebuy', e: e.id, amount: 200 }); st.rebuys++; }
      if (e.status === 'sitout' && e.wantSitOut && Math.random() < 0.05) g.command(p, { t: 'sitout', e: e.id, value: false });
      if (!e.sitOutBB && Math.random() < 0.0005) { g.command(p, { t: 'sitoutBB', e: e.id, value: true }); st.bbOuts++; }
      const so = g.seatOf(e);
      if (!so) continue;
      const { t, i } = so;
      handsSeen.add(t.no);
      // a player never sits twice at one table
      assert.strictEqual(new Set(t.owners).size, t.owners.length);
      const h = t.hand;
      if (h.done) { if (Math.random() < 0.3) g.command(p, { t: 'next', e: e.id }); continue; }
      const view = g.stateFor(p).entries.find((x) => x.id === e.id).table;
      assert(view, 'seated entry sees its table');
      view.seats.forEach((s, j) => {
        if (j !== i && !h.seats[j].shown && s.cards) assert.deepStrictEqual(s.cards, ['??', '??']);
      });
      if (h.ritPending && Math.random() < 0.2) {
        if (h.rit.stage === 'choose' && h.rit.under === i) g.command(p, { t: 'rit', e: e.id, n: 1 + Math.floor(Math.random() * 3) });
        else if (h.rit.stage === 'accept' && h.rit.fav === i) { g.command(p, { t: 'ritAnswer', e: e.id, yes: true }); st.multi++; }
        continue;
      }
      if (view.canFastFold && Math.random() < 0.02) { g.command(p, { t: 'act', e: e.id, kind: 'fold' }); st.folds++; continue; }
      if (h.toAct !== i || Math.random() < 0.3) continue;
      const la = h.legal(i);
      const r = Math.random();
      st.actions++;
      if (r < 0.35 && !la.canCheck) { g.command(p, { t: 'act', e: e.id, kind: 'fold' }); st.folds++; }
      else if (r < 0.8 || !la.canRaise) g.command(p, { t: 'act', e: e.id, kind: la.canCheck ? 'check' : 'call' });
      else g.command(p, { t: 'act', e: e.id, kind: 'raise', amount: Math.random() < 0.15 ? la.maxRaiseTo : la.minRaiseTo + Math.floor(Math.random() * 3 * h.bb) });
    }
  }
  invariant(g);
  for (const e of g.entries.values()) {
    assert(g.queue.filter((id) => id === e.id).length <= 1);
    if (g.queue.includes(e.id)) assert.strictEqual(e.status, 'queue');
    if (e.status === 'table') assert(g.tables.get(e.tableId));
  }
  if (step === 40000) {
    g.command(ps[0], { t: 'kick', id: ps[5].id });
    g.command(ps[4], { t: 'leave' });
  }
}
invariant(g);
console.log({ hands: handsSeen.size, ...st });
assert(handsSeen.size > 500, 'enough hands played');
assert(st.maxTables >= 3, 'pool runs parallel tables');
assert(st.maxEntries >= 3, 'multi-tabling happened');
assert(ps[5].left && ps[4].left);
for (let k = 0; k < 200; k++) { clock += 1000; g.tick(clock); }
assert.strictEqual(g.entriesOf(ps[4]).length, 0, 'leaver has no tables');
const ledger = g.stateFor(ps[0]).players;
const net = ledger.reduce((a, p) => a + p.net, 0);
const inPots = [...g.tables.values()].filter((t) => !t.finished).reduce((a, t) => a + t.hand.potTotal, 0);
console.log('ledger net sum', net, 'chips in live pots', inPots);
assert.strictEqual(net + inPots, 0);
console.log('game sim ok');
