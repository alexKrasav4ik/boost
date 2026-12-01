'use strict';
const assert = require('assert');
const { newDeck, evalBest, score7, equity } = require('../lib/cards');
for (let i = 0; i < 30000; i++) {
  const d = newDeck();
  const n = 5 + Math.floor(Math.random() * 3);
  const c = d.slice(0, n);
  assert.strictEqual(score7(c), evalBest(c).score, c.join(' '));
}
let t = Date.now();
const e = equity([['Ah', 'Ad'], ['Kh', 'Qh']], []);
console.log('AA vs KQs', e, Date.now() - t, 'ms');
assert(e[0] > 75 && e[0] < 88);
t = Date.now();
const f = equity([['Ah', 'Ad'], ['Kh', 'Qh']], ['Jh', 'Th', '2c']);
console.log('flop', f, Date.now() - t, 'ms');
assert.deepStrictEqual(equity([['Ah', 'Ad'], ['Kh', 'Qh']], ['Jh', 'Th', '2c', '3d', '9h']), [0, 100]);
console.log('cards ok');
