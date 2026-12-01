'use strict';
// Random bots over real WebSockets.
// Usage: node test/bots.js <baseUrl> <gameId|new> <count> [seconds] [tablesPerBot] [style: normal|allin]
const base = process.argv[2] || 'http://localhost:3000';
let gameId = process.argv[3] || 'new';
const count = +process.argv[4] || 6;
const seconds = +process.argv[5] || 30;
const perBot = +process.argv[6] || 1;
const style = process.argv[7] || 'normal';
const wsUrl = base.replace(/^http/, 'ws') + '/ws';
const stats = { states: 0, actions: 0, errors: [], hands: new Set() };

async function main() {
  if (gameId === 'new') {
    const r = await fetch(base + '/api/games', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Хост', buyIn: 200, settings: { sb: 1, bb: 2, buyIn: 200, maxBuyIn: 400, actionTime: 15, minTable: 2 } }) });
    const j = await r.json();
    gameId = j.id;
    console.log('GAME', gameId, 'HOSTTOKEN', j.token);
  }
  const names = ['Миша', 'Саша', 'Дима', 'Лёша', 'Катя', 'Оля', 'Ваня', 'Петя', 'Аня', 'Женя', 'Коля'];
  for (let i = 0; i < count; i++) bot(names[i % names.length] + (i >= names.length ? i : ''));
  setTimeout(() => {
    console.log(JSON.stringify({ states: stats.states, actions: stats.actions, hands: stats.hands.size, errors: stats.errors.slice(0, 10) }));
    process.exit(0);
  }, seconds * 1000);
}

function bot(name) {
  const ws = new WebSocket(wsUrl);
  const pending = {};
  let opened = false;
  const send = (o) => ws.send(JSON.stringify(o));
  ws.onopen = () => send({ t: 'hello', gameId });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'need_join') send({ t: 'join', name, buyIn: 200 });
    else if (m.t === 'error') stats.errors.push(name + ': ' + m.msg);
    else if (m.t === 'state') {
      stats.states++;
      if (!opened && m.entries.length) {
        opened = true;
        for (let k = 1; k < perBot; k++) send({ t: 'addTable', amount: 200 });
      }
      for (const E of m.entries) handle(E);
    }
  };
  function handle(E) {
    const T = E.table;
    const e = E.id;
    if (E.status === 'sitout' && E.chips <= 0 && pending[e] !== 'rb') { pending[e] = 'rb'; send({ t: 'rebuy', e, amount: 200 }); return; }
    if (E.status === 'sitout' && E.chips > 0 && pending[e] !== 'back') { pending[e] = 'back'; send({ t: 'sitout', e, value: false }); return; }
    if (!T) return;
    stats.hands.add(T.no);
    if (T.rit && T.rit.stage === 'choose' && T.rit.under === T.mySeat && pending[e] !== 'rit' + T.id) {
      pending[e] = 'rit' + T.id;
      setTimeout(() => send({ t: 'rit', e, n: 1 + Math.floor(Math.random() * 3) }), 800);
      return;
    }
    if (T.rit && T.rit.stage === 'accept' && T.rit.fav === T.mySeat && pending[e] !== 'ra' + T.id) {
      pending[e] = 'ra' + T.id;
      setTimeout(() => send({ t: 'ritAnswer', e, yes: true }), 800);
      return;
    }
    if (T.done) { if (Math.random() < 0.3) send({ t: 'next', e }); return; }
    if (T.canFastFold && style === 'normal' && Math.random() < 0.05) { send({ t: 'act', e, kind: 'fold' }); return; }
    const key = T.id + ':' + T.toAct + ':' + T.currentBet + ':' + T.street;
    if (!T.legal || pending[e] === key) return;
    pending[e] = key;
    const L = T.legal;
    setTimeout(() => {
      const r = Math.random();
      stats.actions++;
      let msg;
      if (style === 'allin') {
        if (r < 0.05 && !L.canCheck) msg = { kind: 'fold' };
        else if (r < 0.4 || !L.canRaise) msg = { kind: L.canCheck ? 'check' : 'call' };
        else msg = { kind: 'raise', amount: L.maxRaiseTo };
      } else if (r < 0.3 && !L.canCheck) msg = { kind: 'fold' };
      else if (r < 0.85 || !L.canRaise) msg = { kind: L.canCheck ? 'check' : 'call' };
      else msg = { kind: 'raise', amount: L.minRaiseTo + Math.floor(Math.random() * T.bb * 4) };
      send({ t: 'act', e, ...msg });
    }, 400 + Math.random() * 1200);
  }
  ws.onclose = () => stats.errors.push(name + ' disconnected');
}
main();
