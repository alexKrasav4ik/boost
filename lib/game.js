'use strict';
// A "Boost" pool: players are seated at fresh 2–6 max tables from a queue.
// Folding releases you from the table immediately and puts you back in the queue.
//
// A player can play up to MAX_ENTRIES tables at once. Each table slot is an "entry"
// with its own stack; the pool works with entries, never seating two entries of the
// same player at one table. Chips not assigned to any entry live in player.wallet.
const crypto = require('crypto');
const { Hand } = require('./hand');

const rid = (n = 8) => crypto.randomBytes(n).toString('hex');
const POS = {
  2: ['BTN/SB', 'BB'],
  3: ['BTN', 'SB', 'BB'],
  4: ['BTN', 'SB', 'BB', 'CO'],
  5: ['BTN', 'SB', 'BB', 'HJ', 'CO'],
  6: ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'],
};

const RIT_TIME = 12000; // ms to choose / accept the number of boards
const MAX_ENTRIES = 4;

const DEFAULTS = {
  sb: 1,
  bb: 2,
  buyIn: 200,
  maxBuyIn: 400,
  actionTime: 25, // seconds
  minTable: 4, // min players to start a table while others are still playing
  waitSec: 5, // wait this long for a fuller table
  rit: true, // allow running the board up to 3 times on heads-up all-ins
};

function cleanSettings(input, base) {
  const s = { ...base };
  const int = (v, lo, hi) => {
    const x = Math.floor(Number(v));
    return Number.isFinite(x) && x >= lo && x <= hi ? x : undefined;
  };
  const set = (k, lo, hi) => {
    if (input[k] === undefined) return;
    const v = int(input[k], lo, hi);
    if (v === undefined) throw new Error(`Некорректное значение: ${k}`);
    s[k] = v;
  };
  set('sb', 1, 1e9);
  set('bb', 1, 1e9);
  set('buyIn', 1, 1e12);
  set('maxBuyIn', 1, 1e12);
  set('actionTime', 5, 300);
  set('minTable', 2, 6);
  set('waitSec', 0, 60);
  if (input.rit !== undefined) s.rit = !!input.rit;
  if (s.sb > s.bb) throw new Error('Малый блайнд больше большого');
  if (s.buyIn > s.maxBuyIn) s.maxBuyIn = s.buyIn;
  return s;
}

class Game {
  constructor(id, settings) {
    this.id = id;
    this.settings = cleanSettings(settings || {}, DEFAULTS);
    this.players = new Map();
    this.entries = new Map();
    this.tables = new Map();
    this.queue = []; // entry ids
    this.chat = [];
    this.hostId = null;
    this.paused = false;
    this.handNo = 0;
    this.rev = 0;
    this.noticeSeq = 0;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
  }

  touch() {
    this.rev++;
    this.lastActivity = Date.now();
  }

  notice(p, text) {
    p.notice = { id: ++this.noticeSeq, text };
  }

  // ---------- players & entries
  addPlayer(name, buyIn) {
    name = String(name || '').trim().slice(0, 16);
    if (!name) throw new Error('Введите имя');
    for (const q of this.players.values())
      if (!q.left && q.name.toLowerCase() === name.toLowerCase()) throw new Error('Такое имя уже занято');
    const amt = this.checkAmount(buyIn);
    const p = {
      id: rid(6),
      token: rid(16),
      name,
      buyIn: 0,
      wallet: 0,
      entries: [],
      connected: 0,
      handsPlayed: 0,
      history: [],
      notice: null,
      kicked: false,
      left: false,
    };
    this.players.set(p.id, p);
    if (!this.hostId) this.hostId = p.id;
    this.openEntry(p, amt);
    this.touch();
    return p;
  }

  checkAmount(v) {
    const amt = Math.floor(Number(v));
    if (!Number.isFinite(amt) || amt < 1 || amt > this.settings.maxBuyIn)
      throw new Error(`Сумма от 1 до ${this.settings.maxBuyIn}`);
    return amt;
  }

  // take chips for a player: free chips (wallet) first, the rest is a new buy-in
  fund(p, amt) {
    const fromWallet = Math.min(p.wallet, amt);
    p.wallet -= fromWallet;
    p.buyIn += amt - fromWallet;
    return amt - fromWallet;
  }

  openEntry(p, amt) {
    const open = p.entries.map((id) => this.entries.get(id)).filter(Boolean);
    if (open.length >= MAX_ENTRIES) throw new Error(`Можно играть максимум ${MAX_ENTRIES} стола`);
    const bought = this.fund(p, amt);
    const e = {
      id: rid(5),
      pid: p.id,
      stack: amt,
      status: 'sitout',
      tableId: null,
      queuedAt: 0,
      handsSinceBB: 0,
      wantSitOut: false,
      sitOutBB: false,
      closing: false,
      createdAt: Date.now(),
    };
    this.entries.set(e.id, e);
    p.entries.push(e.id);
    p.left = false;
    this.enqueue(e);
    return { e, bought };
  }

  entriesOf(p) {
    return p.entries.map((id) => this.entries.get(id)).filter(Boolean);
  }

  byToken(token) {
    for (const p of this.players.values()) if (p.token === token) return p;
    return null;
  }

  ownEntry(p, id) {
    const e = this.entries.get(id);
    if (!e || e.pid !== p.id) throw new Error('Стол не найден');
    return e;
  }

  seatOf(e) {
    if (!e || !e.tableId) return null;
    const t = this.tables.get(e.tableId);
    if (!t) return null;
    const i = t.pids.indexOf(e.id);
    if (i < 0 || t.released[i]) return null;
    return { t, i };
  }

  entryChips(e) {
    const so = this.seatOf(e);
    return e.stack + (so ? so.t.hand.seats[so.i].stack - so.t.credited[so.i] : 0);
  }

  chipsOf(p) {
    return p.wallet + this.entriesOf(p).reduce((a, e) => a + this.entryChips(e), 0);
  }

  playerStatus(p) {
    if (p.left) return 'left';
    const es = this.entriesOf(p);
    if (es.some((e) => e.status === 'table')) return 'table';
    if (es.some((e) => e.status === 'queue')) return 'queue';
    return 'sitout';
  }

  setConnected(p, delta) {
    p.connected = Math.max(0, p.connected + delta);
    for (const e of this.entriesOf(p)) {
      if (p.connected === 0 && e.status === 'queue') {
        this.dequeue(e);
        e.status = 'sitout';
      } else if (p.connected > 0 && e.status === 'sitout' && !e.wantSitOut) {
        this.enqueue(e);
      }
    }
    this.touch();
  }

  enqueue(e) {
    if (e.status === 'table') return;
    const p = this.players.get(e.pid);
    if (e.wantSitOut || e.stack <= 0 || !p || p.connected === 0 || p.left) {
      this.dequeue(e);
      e.status = 'sitout';
      return;
    }
    if (e.status !== 'queue') {
      e.status = 'queue';
      e.queuedAt = Date.now();
      this.queue.push(e.id);
    }
  }

  dequeue(e) {
    const k = this.queue.indexOf(e.id);
    if (k >= 0) this.queue.splice(k, 1);
  }

  // close a table slot: its chips go back to the player's free chips
  closeEntry(e) {
    const so = this.seatOf(e);
    if (so) {
      const { t, i } = so;
      const h = t.hand;
      const s = h.seats[i];
      e.closing = true;
      if (h.done || s.folded) this.releaseSeat(t, i);
      else if (!(s.allIn || h.runout)) {
        if (h.toAct === i) h.act(i, 'fold');
        else h.fastFold(i);
        this.releaseSeat(t, i);
        this.sync(t, Date.now());
      } // all-in: closed when the hand ends
      return;
    }
    this.finalizeClose(e);
  }

  finalizeClose(e) {
    const p = this.players.get(e.pid);
    this.dequeue(e);
    if (p) {
      p.wallet += e.stack;
      p.entries = p.entries.filter((id) => id !== e.id);
    }
    e.stack = 0;
    e.status = 'closed';
    this.entries.delete(e.id);
  }

  // ---------- tables
  tryFormTables(now) {
    if (this.paused) return;
    this.queue = this.queue.filter((id) => this.entries.get(id)?.status === 'queue');
    for (let guard = 0; guard < 50; guard++) {
      // candidates: queue order, one entry per player
      const seen = new Set();
      const cand = [];
      for (const id of this.queue) {
        const e = this.entries.get(id);
        if (seen.has(e.pid)) continue;
        seen.add(e.pid);
        cand.push(e);
      }
      if (cand.length < 2) return;
      const inHands = [...this.entries.values()].filter((e) => e.status === 'table').length;
      const oldestWait = now - cand[0].queuedAt;
      const { minTable, waitSec } = this.settings;
      let take = 0;
      if (cand.length >= 6) take = 6;
      else if (inHands === 0) take = cand.length; // nobody else is coming back soon
      else if (cand.length >= minTable && oldestWait >= waitSec * 1000) take = cand.length;
      else if (oldestWait >= Math.max(12, waitSec * 4) * 1000) take = cand.length;
      if (!take) return;
      const picked = cand.slice(0, take);
      for (const e of picked) this.dequeue(e);
      this.formTable(picked, now);
    }
  }

  formTable(es, now) {
    es = es.slice();
    // shuffle, then the entry that has waited longest for the big blind gets it
    for (let i = es.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [es[i], es[j]] = [es[j], es[i]];
    }
    es.sort((a, b) => b.handsSinceBB - a.handsSinceBB);
    // "sit out at the big blind": leave instead of posting it
    if (es[0].sitOutBB) {
      const out = es.shift();
      out.sitOutBB = false;
      out.wantSitOut = true;
      out.status = 'sitout';
      const p = this.players.get(out.pid);
      if (p) this.notice(p, 'Вы вне игры: подошёл ваш большой блайнд');
      // others go back to the front of the queue, keeping their waiting time
      this.queue.unshift(...es.map((e) => e.id));
      return;
    }
    const [bbE, sbE, ...rest] = es;
    const order = es.length === 2 ? [sbE, bbE] : [rest[0], sbE, bbE, ...rest.slice(1)];
    const hand = new Hand({
      players: order.map((e) => ({ id: e.id, name: this.players.get(e.pid).name, stack: e.stack })),
      sb: this.settings.sb,
      bb: this.settings.bb,
      multiRun: this.settings.rit !== false,
    });
    const t = {
      id: rid(5),
      no: ++this.handNo,
      hand,
      pids: order.map((e) => e.id), // entry ids by seat
      owners: order.map((e) => e.pid), // player ids by seat
      released: order.map(() => false),
      credited: order.map(() => 0),
      turnKey: '',
      turnStart: now,
      nextRunoutAt: 0,
      endAt: 0,
      finished: false,
    };
    for (const e of order) {
      e.stack = 0;
      e.status = 'table';
      e.tableId = t.id;
      e.handsSinceBB = e === bbE ? 0 : e.handsSinceBB + 1;
      const p = this.players.get(e.pid);
      if (p) p.handsPlayed++;
    }
    this.tables.set(t.id, t);
    hand.start();
    this.sync(t, now);
  }

  // called after every change to a hand
  sync(t, now) {
    const h = t.hand;
    if (h.toAct >= 0) {
      const key = `${h.street}:${h.toAct}:${h.currentBet}:${h.version}`;
      const prevActor = t.turnKey.split(':')[1];
      if (prevActor !== String(h.toAct) || !t.turnKey.startsWith(h.street + ':')) t.turnStart = now;
      t.turnKey = key;
    } else t.turnKey = '';
    const ritKey = h.ritPending ? h.rit.stage : '';
    if (ritKey !== (t.ritKey || '')) {
      t.ritKey = ritKey;
      t.ritStart = now;
      if (!ritKey) t.nextRunoutAt = now + 700; // decision made — start dealing soon
    }
    if (h.runout && !t.nextRunoutAt) t.nextRunoutAt = now + 1000;
    if (h.done && !t.finished) this.finishHand(t, now);
    this.touch();
  }

  credit(t, i) {
    const e = this.entries.get(t.pids[i]);
    const s = t.hand.seats[i];
    const c = s.stack - t.credited[i];
    t.credited[i] = s.stack;
    if (e) e.stack += c;
    else {
      // entry already closed (e.g. fast-folded BB who won): pay the player's free chips
      const p = this.players.get(t.owners[i]);
      if (p) p.wallet += c;
    }
    return c;
  }

  recordHistory(t, i) {
    const p = this.players.get(t.owners ? t.owners[i] : null);
    if (!p) return;
    const h = t.hand;
    const s = h.seats[i];
    const e = {
      no: t.no,
      pos: POS[h.n][i],
      cards: s.cards,
      board: h.board.slice(),
      net: s.stack - s.startStack,
      result: s.handName || (s.won ? 'забрал банк' : s.folded || s.fastFolded ? 'фолд' : ''),
    };
    const k = p.history.findIndex((x) => x.no === t.no);
    if (k >= 0) p.history[k] = e;
    else p.history.unshift(e);
    if (p.history.length > 40) p.history.length = 40;
  }

  releaseSeat(t, i) {
    if (t.released[i]) return;
    t.released[i] = true;
    this.credit(t, i);
    this.recordHistory(t, i);
    const e = this.entries.get(t.pids[i]);
    if (e && e.tableId === t.id) {
      e.tableId = null;
      e.status = 'idle';
      const p = this.players.get(e.pid);
      if (e.closing || !p || p.left) this.finalizeClose(e);
      else {
        if (e.stack <= 0) this.notice(p, 'Фишки на столе закончились — нажмите «Докупить»');
        this.enqueue(e);
      }
    }
    this.maybeDropTable(t);
  }

  finishHand(t, now) {
    t.finished = true;
    const h = t.hand;
    for (let i = 0; i < h.n; i++) {
      this.credit(t, i); // also pays fast-folders who won uncontested (e.g. BB)
      this.recordHistory(t, i);
    }
    t.endAt = now + (h.showdown ? 5000 + 1500 * (h.boards.length - 1) : 1800);
  }

  maybeDropTable(t) {
    if (t.finished && t.released.every(Boolean)) this.tables.delete(t.id);
  }

  // ---------- player commands
  command(p, msg) {
    const now = Date.now();
    const entry = () => this.ownEntry(p, msg.e);
    switch (msg.t) {
      case 'act': return this.cmdAct(entry(), msg, now);
      case 'rit':
      case 'ritAnswer': {
        const so = this.seatOf(entry());
        if (!so) throw new Error('Вы сейчас не за этим столом');
        if (msg.t === 'rit') so.t.hand.chooseRuns(so.i, msg.n);
        else so.t.hand.answerRuns(so.i, !!msg.yes);
        this.sync(so.t, now);
        break;
      }
      case 'next': {
        const so = this.seatOf(entry());
        if (so && so.t.hand.done) this.releaseSeat(so.t, so.i);
        break;
      }
      case 'sitout': {
        // one table (msg.e) or all tables
        const es = msg.e ? [entry()] : this.entriesOf(p);
        for (const e of es) {
          e.wantSitOut = !!msg.value;
          if (e.wantSitOut) {
            if (e.status === 'queue') {
              this.dequeue(e);
              e.status = 'sitout';
            }
          } else {
            e.sitOutBB = false;
            if (e.status === 'sitout') this.enqueue(e);
          }
        }
        break;
      }
      case 'sitoutBB': {
        const es = msg.e ? [entry()] : this.entriesOf(p);
        for (const e of es) e.sitOutBB = !!msg.value;
        break;
      }
      case 'rebuy': {
        const e = entry();
        const amt = Math.floor(Number(msg.amount));
        const max = this.settings.maxBuyIn - this.entryChips(e);
        if (!Number.isFinite(amt) || amt < 1) throw new Error('Некорректная сумма');
        if (amt > max) throw new Error(max > 0 ? `Можно докупить максимум ${max}` : `Стек уже не меньше максимума (${this.settings.maxBuyIn})`);
        const bought = this.fund(p, amt);
        e.stack += amt;
        if (bought > 0) this.chatSys(`${p.name} докупил ${bought}`);
        if (e.status === 'sitout' && !e.wantSitOut) this.enqueue(e);
        break;
      }
      case 'addTable': {
        if (p.left || p.kicked) throw new Error('Вы не в игре');
        const amt = this.checkAmount(msg.amount);
        const { bought } = this.openEntry(p, amt);
        if (bought > 0) this.chatSys(`${p.name} открыл ещё стол (докупка ${bought})`);
        break;
      }
      case 'closeTable': {
        this.closeEntry(entry());
        break;
      }
      case 'leave': return this.removePlayer(p, false);
      case 'rejoin': {
        if (!p.left || p.kicked) break;
        p.left = false;
        if (p.wallet > 0) this.openEntry(p, Math.min(p.wallet, this.settings.maxBuyIn));
        this.chatSys(`${p.name} вернулся в игру`);
        break;
      }
      case 'chat': {
        const text = String(msg.text || '').trim().slice(0, 200);
        if (!text) break;
        this.chat.push({ name: p.name, text, ts: now });
        if (this.chat.length > 80) this.chat.shift();
        break;
      }
      // ---- host
      case 'settings':
        this.mustHost(p);
        this.settings = cleanSettings(msg.settings || {}, this.settings);
        this.chatSys(`Настройки обновлены: блайнды ${this.settings.sb}/${this.settings.bb}`);
        break;
      case 'pause':
        this.mustHost(p);
        this.paused = !!msg.value;
        this.chatSys(this.paused ? 'Игра на паузе (текущие раздачи доигрываются)' : 'Игра продолжается');
        break;
      case 'adjust': {
        this.mustHost(p);
        const q = this.players.get(msg.id);
        const amt = Math.floor(Number(msg.amount));
        if (!q || !Number.isFinite(amt) || amt === 0) throw new Error('Некорректно');
        // free chips first, then the first table that is not in a hand
        let target = null;
        if (amt < 0 && q.wallet + amt < 0) {
          target = this.entriesOf(q).find((e) => e.status !== 'table' && e.stack + amt >= 0);
          if (!target) throw new Error('Нельзя снять больше, чем фишек вне раздачи');
        } else if (amt > 0) {
          target = this.entriesOf(q).find((e) => e.status !== 'table') || null;
        }
        if (target) target.stack += amt;
        else q.wallet += amt;
        q.buyIn += amt;
        this.chatSys(`Хост ${amt > 0 ? 'добавил' : 'снял'} ${Math.abs(amt)} ${amt > 0 ? 'игроку' : 'у игрока'} ${q.name}`);
        for (const e of this.entriesOf(q)) if (e.status === 'sitout' && !e.wantSitOut) this.enqueue(e);
        break;
      }
      case 'kick': {
        this.mustHost(p);
        const q = this.players.get(msg.id);
        if (!q || q === p) throw new Error('Некорректно');
        this.removePlayer(q, true);
        break;
      }
      case 'makeHost': {
        this.mustHost(p);
        const q = this.players.get(msg.id);
        if (!q || q.left) throw new Error('Некорректно');
        this.hostId = q.id;
        this.chatSys(`${q.name} теперь хост`);
        break;
      }
      default:
        throw new Error('Неизвестная команда');
    }
    this.touch();
  }

  mustHost(p) {
    if (p.id !== this.hostId) throw new Error('Только для хоста');
  }

  chatSys(text) {
    this.chat.push({ name: '', text, ts: Date.now(), sys: true });
    if (this.chat.length > 80) this.chat.shift();
  }

  removePlayer(p, kicked) {
    if (kicked) p.kicked = true;
    p.left = true;
    for (const e of this.entriesOf(p)) this.closeEntry(e);
    this.chatSys(kicked ? `${p.name} удалён из игры` : `${p.name} вышел из игры`);
    this.touch();
  }

  cmdAct(e, msg, now) {
    const so = this.seatOf(e);
    if (!so) throw new Error('Вы сейчас не за этим столом');
    const { t, i } = so;
    const h = t.hand;
    if (msg.kind === 'fold') {
      if (h.done) return this.releaseSeat(t, i);
      if (h.toAct === i) h.act(i, 'fold');
      else if (!h.fastFold(i)) throw new Error('Сейчас нельзя сбросить');
      this.releaseSeat(t, i); // Boost: straight to the next table
    } else {
      h.act(i, msg.kind, msg.amount);
    }
    this.sync(t, now);
  }

  // ---------- clock
  ownerOf(t, i) {
    return this.players.get(t.owners[i]);
  }

  actorOnline(t, i) {
    const p = this.ownerOf(t, i);
    return !!(p && p.connected > 0 && !p.left);
  }

  tick(now) {
    const before = this.rev;
    for (const t of [...this.tables.values()]) {
      const h = t.hand;
      if (!h.done && h.toAct >= 0) {
        const limit = this.actorOnline(t, h.toAct) ? this.settings.actionTime * 1000 : 6000;
        if (now - t.turnStart >= limit) {
          const i = h.toAct;
          const la = h.legal(i);
          if (la.canCheck) h.act(i, 'check');
          else {
            h.act(i, 'fold');
            const e = this.entries.get(t.pids[i]);
            const p = this.ownerOf(t, i);
            if (e) e.wantSitOut = true;
            if (p) this.notice(p, 'Время на ход вышло — на этом столе вы пропускаете раздачи. Нажмите «Вернуться».');
            this.releaseSeat(t, i);
          }
          this.sync(t, now);
        }
      }
      if (h.ritPending) {
        const r = h.rit;
        const limit = this.actorOnline(t, r.stage === 'choose' ? r.under : r.fav) ? RIT_TIME : 3000;
        if (now - t.ritStart >= limit) {
          if (r.stage === 'choose') h.chooseRuns(r.under, 1);
          else h.answerRuns(r.fav, false);
          this.sync(t, now);
        }
      } else if (h.runout && t.nextRunoutAt && now >= t.nextRunoutAt) {
        h.runoutStep();
        t.nextRunoutAt = h.runout ? now + 1300 : 0;
        this.sync(t, now);
      }
      if (t.finished && now >= t.endAt) {
        for (let i = 0; i < h.n; i++) this.releaseSeat(t, i);
        this.tables.delete(t.id);
        this.touch();
      }
    }
    const qBefore = this.queue.length;
    this.tryFormTables(now);
    if (this.queue.length !== qBefore) this.touch();
    return this.rev !== before;
  }

  // ---------- views
  tableView(t, e, now) {
    const h = t.hand;
    const me = t.pids.indexOf(e.id);
    const seats = h.seats.map((s, i) => {
      const isMe = i === me;
      const visibleFolded = s.folded; // fast-folds stay hidden from others until their turn
      return {
        name: s.name,
        stack: s.stack,
        bet: s.bet,
        folded: visibleFolded,
        allIn: s.allIn,
        lastAction: s.lastAction,
        pos: POS[h.n][i],
        me: isMe,
        turn: i === h.toAct,
        cards: isMe || s.shown ? s.cards : visibleFolded ? null : ['??', '??'],
        won: h.done ? s.won : 0,
        net: h.done ? s.stack - s.startStack : 0,
        handName: h.done && s.shown ? s.handName : '',
        best5: h.done && s.shown ? s.best5 || [] : [],
        connected: this.actorOnline(t, i),
        equity: h.equity && h.equity[i] != null && !h.done ? h.equity[i] : null,
      };
    });
    const limit = h.toAct < 0 ? 0 : this.actorOnline(t, h.toAct) ? this.settings.actionTime * 1000 : 6000;
    const betsSum = h.seats.reduce((a, s) => a + s.bet, 0);
    return {
      id: t.id,
      no: t.no,
      n: h.n,
      street: h.street,
      board: h.board,
      boards: h.boards,
      runIdx: h.runIdx,
      runResults: h.runResults,
      rit: h.rit
        ? {
            stage: h.rit.stage,
            under: h.rit.under,
            fav: h.rit.fav,
            offer: h.rit.offer,
            runs: h.rit.runs,
            deadline: h.ritPending ? (t.ritStart || now) + RIT_TIME : 0,
            limit: RIT_TIME,
          }
        : null,
      seats,
      mySeat: me,
      toAct: h.toAct,
      deadline: h.toAct >= 0 ? t.turnStart + limit : 0,
      turnLimit: limit,
      potTotal: h.potTotal,
      potCenter: h.potTotal - betsSum,
      currentBet: h.currentBet,
      bb: h.bb,
      legal: me >= 0 && me === h.toAct ? h.legal(me) : null,
      canFastFold: me >= 0 && !h.done && !h.runout && me !== h.toAct && !h.seats[me].folded && !h.seats[me].allIn && !h.seats[me].fastFolded,
      done: h.done,
      showdown: h.showdown,
      runout: h.runout,
      pots: h.done && h.pots ? h.pots.map((x) => ({ amount: x.amount, winners: x.winners })) : null,
      endAt: t.endAt,
      log: h.log.slice(-30),
    };
  }

  stateFor(p, now = Date.now()) {
    const all = [...this.players.values()];
    const allEntries = [...this.entries.values()];
    return {
      t: 'state',
      now,
      game: { id: this.id, settings: this.settings, paused: this.paused, hostId: this.hostId, maxTables: MAX_ENTRIES },
      me: {
        id: p.id,
        name: p.name,
        wallet: p.wallet,
        chips: this.chipsOf(p),
        buyIn: p.buyIn,
        status: this.playerStatus(p),
        left: p.left,
        isHost: p.id === this.hostId,
        kicked: p.kicked,
        history: p.history.slice(0, 25),
        notice: p.notice,
      },
      entries: this.entriesOf(p).map((e) => {
        const so = this.seatOf(e);
        return {
          id: e.id,
          stack: e.stack,
          chips: this.entryChips(e),
          status: e.status,
          wantSitOut: e.wantSitOut,
          sitOutBB: e.sitOutBB,
          closing: e.closing,
          queuePos: e.status === 'queue' ? this.queue.indexOf(e.id) + 1 : 0,
          queuedAt: e.queuedAt,
          table: so ? this.tableView(so.t, e, now) : null,
        };
      }),
      pool: {
        queue: this.queue.length,
        playing: allEntries.filter((e) => e.status === 'table').length,
        tables: this.tables.size,
      },
      players: all.map((q) => {
        const chips = this.chipsOf(q);
        return {
          id: q.id,
          name: q.name,
          status: this.playerStatus(q),
          tables: this.entriesOf(q).length,
          chips,
          buyIn: q.buyIn,
          net: chips - q.buyIn,
          connected: q.connected > 0,
          hands: q.handsPlayed,
          isHost: q.id === this.hostId,
        };
      }),
      chat: this.chat.slice(-50),
    };
  }
}

module.exports = { Game, DEFAULTS, cleanSettings, MAX_ENTRIES };
