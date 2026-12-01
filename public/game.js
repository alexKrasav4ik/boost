'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmt = (n) => Number(n).toLocaleString('ru-RU');
  const netCls = (n) => (n > 0 ? 'pos-net' : n < 0 ? 'neg-net' : 'muted');
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  };

  // ---------- personal display settings
  const prefs = {
    inBB: store.get('bp:inBB') === '1',
    muted: store.get('bp:muted') === '1',
    layout: store.get('bp:layout') || 'auto', // auto | grid | row | col
    shape: store.get('bp:shape') || 'auto', // auto | land | port
  };
  const shapeFor = (w, h) => (prefs.shape !== 'auto' ? prefs.shape : w / h < 0.85 ? 'port' : 'land');
  const curBB = () => (S ? S.game.settings.bb : 1);
  // amount as chips or in big blinds
  function A(n, bb = curBB()) {
    if (!prefs.inBB) return fmt(n);
    const v = Math.round((n / bb) * 10) / 10;
    return v.toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' ББ';
  }
  const signedA = (n, bb) => (n > 0 ? '+' : n < 0 ? '−' : '') + A(Math.abs(n), bb);

  const gameId = location.pathname.split('/')[2];
  let token = store.get('bp:' + gameId);
  const hashTok = new URLSearchParams(location.hash.slice(1)).get('t');
  if (hashTok) {
    token = hashTok;
    store.set('bp:' + gameId, token);
    history.replaceState(null, '', location.pathname); // never leak the token in a shared link
  }

  let S = null; // last state
  let offset = 0; // serverNow - clientNow
  let sock = null;
  let retry = 0;
  let tab = 'chat';
  let lastNotice = 0;
  let lastChatLen = 0;
  let activeTab = null; // entry shown on phones
  let hoverE = null; // entry under the mouse
  const sNow = () => Date.now() + offset;

  // ---------- connection
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    sock = new WebSocket(`${proto}://${location.host}/ws`);
    sock.onopen = () => {
      retry = 0;
      $('banner').classList.add('hidden');
      send({ t: 'hello', gameId, token });
    };
    sock.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'state') { offset = m.now - Date.now(); S = m; render(); }
      else if (m.t === 'need_join') showJoin(m.settings);
      else if (m.t === 'joined') { token = m.token; store.set('bp:' + gameId, token); closeModal(); }
      else if (m.t === 'nogame') fatal('Игра не найдена', 'Возможно, сервер перезапускался и игра удалилась. Создайте новую.');
      else if (m.t === 'kicked') fatal('Вы удалены из игры', 'Хост убрал вас из этой игры.');
      else if (m.t === 'error') toast(m.msg);
    };
    sock.onclose = () => {
      if (fatalShown) return;
      $('banner').classList.remove('hidden');
      setTimeout(connect, Math.min(5000, 500 * 2 ** retry++));
    };
  }
  const send = (o) => { if (sock && sock.readyState === 1) sock.send(JSON.stringify(o)); };
  // keep free hosting awake while someone has the page open
  setInterval(() => fetch('/ping').catch(() => {}), 4 * 60 * 1000);

  let fatalShown = false;
  function fatal(title, text) {
    fatalShown = true;
    $('app').classList.add('hidden');
    modal(`<h3>${esc(title)}</h3><div class="muted">${esc(text)}</div><div class="btns"><button class="primary" onclick="location.href='/'">На главную</button></div>`, false);
  }

  // ---------- modal / toast
  function modal(html, closable = true) {
    $('modalRoot').innerHTML = `<div class="modal-bg"><div class="modal">${html}</div></div>`;
    const bg = $('modalRoot').firstChild;
    if (closable) bg.addEventListener('mousedown', (e) => { if (e.target === bg) closeModal(); });
    return bg.firstChild;
  }
  function closeModal() { $('modalRoot').innerHTML = ''; }
  let toastT = 0;
  function toast(text, ms = 3000) {
    const t = $('toast');
    t.textContent = text;
    t.classList.remove('hidden');
    clearTimeout(toastT);
    toastT = setTimeout(() => t.classList.add('hidden'), ms);
  }

  function showJoin(st) {
    const m = modal(`
      <h3>Присоединиться к игре</h3>
      <div class="muted">Блайнды ${fmt(st.sb)}/${fmt(st.bb)} · закуп до ${fmt(st.maxBuyIn)}</div>
      <form class="form" id="joinForm" style="padding:0;border:0;background:none">
        <label>Ваше имя<input type="text" id="jName" maxlength="16" required autocomplete="nickname"></label>
        <label>Закуп<input type="number" id="jBuy" min="1" max="${st.maxBuyIn}" value="${st.buyIn}" required></label>
        <button class="primary">Сесть за стол</button>
      </form>`, false);
    $('jName').value = store.get('bp:name') || '';
    $('jName').focus();
    m.querySelector('#joinForm').addEventListener('submit', (e) => {
      e.preventDefault();
      store.set('bp:name', $('jName').value);
      send({ t: 'join', name: $('jName').value, buyIn: +$('jBuy').value });
    });
  }

  // ---------- cards (Pokerdom-style four-colour). New cards get a deal/flip animation;
  // a negative animation-delay keeps it smooth across re-renders.
  const SUIT = { s: '♠', h: '♥', d: '♦', c: '♣' };
  const seenAt = new Map();
  function cardHtml(c, cls = '', animKey = null, stagger = 0, anim = 'deal') {
    let style = '';
    if (animKey) {
      const now = performance.now();
      if (!seenAt.has(animKey)) {
        if (seenAt.size > 3000) seenAt.clear();
        seenAt.set(animKey, now);
      }
      const el = now - seenAt.get(animKey);
      if (el < 600 + stagger) {
        cls += ' ' + anim;
        style = ` style="animation-delay:${Math.round(stagger - el)}ms"`;
      }
    }
    if (!c || c === '??') return `<div class="card back ${cls}"${style}></div>`;
    const r = c[0] === 'T' ? '10' : c[0];
    return `<div class="card s-${c[1]} ${cls}"${style}><span class="ci"><b>${r}</b><i>${SUIT[c[1]]}</i></span><em${r === '10' ? ' class="ten"' : ''}>${r}</em></div>`;
  }

  // ---------- tiles: one per open table slot
  const tiles = new Map(); // entryId -> tile state
  const DIMS = { land: [1000, 660], port: [440, 860] };

  function makeTile(id) {
    const el = document.createElement('section');
    el.className = 'tile';
    el.dataset.e = id;
    const t = { id, el, mode: '', actionKey: '', tbarKey: '', raiseTo: 0, L: null, T: null, E: null, wasTurn: false, q: null };
    el.addEventListener('click', (ev) => onTileClick(t, ev));
    el.addEventListener('input', (ev) => onTileInput(t, ev));
    el.addEventListener('change', (ev) => onTileChange(t, ev));
    el.addEventListener('mouseenter', () => (hoverE = id));
    el.addEventListener('mouseleave', () => { if (hoverE === id) hoverE = null; });
    tiles.set(id, t);
    return t;
  }

  function buildStage(t) {
    t.el.innerHTML = `<div class="stage ${t.mode}">
      <div class="tbar"></div>
      <div class="twrap"><div class="felt"></div>
        <div class="center"><div class="handno"></div><div class="boards"></div><div class="potbox"></div><div class="rbanner"></div></div>
        <div class="seats"></div><div class="waiting hidden"></div></div>
      <div class="actions"></div></div>`;
    t.q = (sel) => t.el.querySelector(sel);
    t.actionKey = '';
    t.tbarKey = '';
  }

  // scale the fixed-size stage to fit its tile; pick the portrait layout for tall tiles
  function fit(t) {
    const w = t.el.clientWidth;
    const h = t.el.clientHeight;
    if (!w || !h) return;
    const mode = shapeFor(w, h);
    if (mode !== t.mode) {
      t.mode = mode;
      buildStage(t);
    }
    const [dw, dh] = DIMS[mode];
    const s = Math.min(w / dw, h / dh, 1.6);
    t.q('.stage').style.transform = `translate(${(w - dw * s) / 2}px, ${(h - dh * s) / 2}px) scale(${s})`;
  }
  window.addEventListener('resize', () => { if (S) render(); });

  // ---------- render
  function render() {
    if (!S || fatalShown) return;
    if (S.me.kicked) return fatal('Вы удалены из игры', 'Хост убрал вас из этой игры.');
    $('app').classList.remove('hidden');
    const { me, game, pool } = S;
    const st = game.settings;
    $('blinds').innerHTML = `Блайнды <b>${fmt(st.sb)}/${fmt(st.bb)}</b>${game.paused ? ' · <b>пауза</b>' : ''}`;
    $('poolChip').innerHTML = `Столов <b>${pool.tables}</b> · в очереди <b>${pool.queue}</b> · играют <b>${pool.playing}</b>`;
    $('myChips').textContent = A(me.chips);
    const net = me.chips - me.buyIn;
    $('myNet').innerHTML = `<span class="${netCls(net)}">${signedA(net)}</span>${me.wallet > 0 ? ` <span class="muted">· своб. ${A(me.wallet)}</span>` : ''}`;
    $('btnHost').classList.toggle('hidden', !me.isHost);
    $('btnAdd').disabled = me.left || S.entries.length >= game.maxTables;
    $('btnLeave').classList.toggle('hidden', me.left);

    if (me.notice && me.notice.id !== lastNotice) {
      toast(me.notice.text, 5000);
      lastNotice = me.notice.id;
    }
    layout();
    renderSide();
    const anyTurn = S.entries.some(isMyTurn);
    document.title = anyTurn ? '● Ваш ход — Boost Poker' : 'Boost Poker';
  }

  const ritMine = (T) => T.rit && ((T.rit.stage === 'choose' && T.rit.under === T.mySeat) || (T.rit.stage === 'accept' && T.rit.fav === T.mySeat));
  const isMyTurn = (E) => !!(E && E.table && (E.table.legal || ritMine(E.table)));

  function layout() {
    const grid = $('grid');
    const entries = S.entries;
    const ids = entries.map((E) => E.id);
    for (const [id, t] of tiles) if (!ids.includes(id)) { t.el.remove(); tiles.delete(id); }
    if (S.me.left || !entries.length) {
      grid.style.gridTemplateColumns = '1fr';
      grid.style.gridTemplateRows = '1fr';
      $('tabsBar').classList.add('hidden');
      let box = grid.querySelector('.empty');
      if (!box) { grid.innerHTML = '<div class="empty"></div>'; box = grid.querySelector('.empty'); }
      const html = S.me.left
        ? `<div><h2>Вы вышли из игры</h2><p class="muted">Ваш результат сохранён в «Итогах».</p><button class="primary" id="eRejoin">Вернуться в игру</button></div>`
        : `<div><h2>У вас нет открытых столов</h2><p class="muted">Откройте стол, чтобы играть.</p><button class="primary" id="eOpen">Открыть стол</button></div>`;
      if (box.dataset.html !== html) {
        box.innerHTML = html;
        box.dataset.html = html;
        const r = $('eRejoin'); if (r) r.onclick = () => send({ t: 'rejoin' });
        const o = $('eOpen'); if (o) o.onclick = openAddTable;
      }
      return;
    }
    const emptyBox = grid.querySelector('.empty');
    if (emptyBox) emptyBox.remove();

    const mobile = window.innerWidth < 700;
    if (!ids.includes(activeTab)) activeTab = ids[0];
    // on phones jump to the table that needs a decision
    if (mobile && !isMyTurn(entries.find((E) => E.id === activeTab))) {
      const urgent = entries.find(isMyTurn);
      if (urgent) activeTab = urgent.id;
    }
    const visible = mobile ? entries.filter((E) => E.id === activeTab) : entries;

    const tb = $('tabsBar');
    const showTabs = mobile && entries.length > 1;
    tb.classList.toggle('hidden', !showTabs);
    if (showTabs) {
      const html = entries.map((E, k) => `<button data-tab-e="${E.id}" class="${E.id === activeTab ? 'on' : ''} ${isMyTurn(E) ? 'turn' : ''}">Стол ${k + 1}${isMyTurn(E) ? ' ●' : ''}</button>`).join('');
      if (tb.dataset.html !== html) {
        tb.innerHTML = html;
        tb.dataset.html = html;
        tb.querySelectorAll('[data-tab-e]').forEach((b) => (b.onclick = () => { activeTab = b.dataset.tabE; render(); }));
      }
    }

    const n = visible.length;
    const W = grid.clientWidth || window.innerWidth;
    const H = grid.clientHeight || window.innerHeight;
    // choose the arrangement that gives the biggest tables
    const scaleFor = (w, h) => {
      const [dw, dh] = DIMS[shapeFor(w, h)];
      return Math.min(w / dw, h / dh);
    };
    let cols = 1, rows = 1;
    if (prefs.layout === 'row') cols = n;
    else if (prefs.layout === 'col') rows = n;
    else if (prefs.layout === 'grid') { cols = Math.min(n, 2); rows = Math.ceil(n / 2); }
    else if (n === 2) {
      if (scaleFor(W / 2, H) >= scaleFor(W, H / 2)) cols = 2; else rows = 2;
    } else if (n >= 3) {
      const opts = [[2, 2], [4, 1], [1, 4]].filter(([c, r]) => c * r >= n);
      [cols, rows] = opts.reduce((a, b) => (scaleFor(W / b[0], H / b[1]) > scaleFor(W / a[0], H / a[1]) ? b : a));
    }
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;

    entries.forEach((E, k) => {
      const t = tiles.get(E.id) || makeTile(E.id);
      t.index = k;
      t.E = E;
      if (!visible.includes(E) && t.el.parentNode) t.el.remove();
    });
    visible.forEach((E, k) => {
      const t = tiles.get(E.id);
      if (grid.children[k] !== t.el) grid.insertBefore(t.el, grid.children[k] || null);
    });
    visible.forEach((E) => {
      const t = tiles.get(E.id);
      fit(t);
      renderTile(t, E);
    });
    // turn alerts for every table, visible or not
    entries.forEach((E) => {
      const t = tiles.get(E.id);
      const turn = isMyTurn(E);
      if (turn && !t.wasTurn) beep();
      t.wasTurn = turn;
    });
  }

  const seatXY = (v, n, r) => {
    const a = Math.PI / 2 + (v * 2 * Math.PI) / n;
    return [50 + r[0] * Math.cos(a), 50 + r[1] * Math.sin(a)];
  };

  function renderTile(t, E) {
    t.E = E;
    if (!t.q) return;
    t.el.classList.toggle('myturn', isMyTurn(E));
    renderTbar(t, E);
    if (E.table) {
      t.q('.waiting').classList.add('hidden');
      renderTable(t, E.table);
    } else {
      t.T = null;
      t.q('.seats').innerHTML = '';
      t.q('.boards').innerHTML = '';
      t.q('.potbox').innerHTML = '';
      t.q('.rbanner').innerHTML = '';
      t.q('.handno').textContent = '';
      renderWaiting(t, E);
    }
    renderActions(t, E);
  }

  function renderTbar(t, E) {
    const name = `Стол ${t.index + 1}`;
    const key = JSON.stringify([name, E.chips, E.sitOutBB, E.wantSitOut, E.closing, E.table && E.table.no, prefs.inBB, t.mode]);
    if (key === t.tbarKey) return;
    t.tbarKey = key;
    const port = t.mode === 'port';
    t.q('.tbar').innerHTML = `
      <span class="tname">${name}</span>${E.table && !port ? `<span class="muted">#${E.table.no}</span>` : ''}
      <span class="tstack">${A(E.chips)}</span>
      <span class="spacer"></span>
      <label title="Встать из-за стола, когда подойдёт ваш большой блайнд"><input type="checkbox" data-a="sitbb" ${E.sitOutBB ? 'checked' : ''}>Вне игры на ББ</label>
      <button data-a="sit">${E.wantSitOut ? 'Вернуться' : port ? 'Пропуск' : 'Пропускать'}</button>
      <button data-a="rebuy">${port ? 'Докуп' : 'Докупить'}</button>
      <button data-a="close" class="x" title="Закрыть стол">✕</button>`;
  }

  function renderTable(t, T) {
    t.T = T;
    const port = t.mode === 'port';
    const bb = T.bb;
    t.q('.handno').textContent = T.boards && T.boards.length > 1 ? '' : `Раздача #${T.no}`;
    const R = port ? [38, 40] : [44, 37];
    const RB = port ? [16, 19] : [30, 19];
    const me = T.mySeat < 0 ? 0 : T.mySeat;
    const results = T.done && T.runResults ? T.runResults : null;
    const multi = T.boards && T.boards.length > 1;
    const winCards = (r) => new Set(results && results[r] ? results[r].cards : []);
    const seatWinCards = (i) => {
      const set = new Set();
      if (results) results.forEach((rr) => rr && rr.winners.includes(i) && rr.cards.forEach((c) => set.add(c)));
      return set;
    };

    let html = '';
    T.seats.forEach((s, i) => {
      const v = (i - me + T.n) % T.n;
      const [x, y] = seatXY(v, T.n, R);
      const cls = ['seat', s.me && 'me', s.turn && 'turn', s.folded && 'folded', T.done && s.won > 0 && 'winner', !s.connected && 'off'].filter(Boolean).join(' ');
      let cards = '';
      if (s.cards) {
        const wc = seatWinCards(i);
        cards = s.cards.map((c, k) => cardHtml(c, results && wc.has(c) ? 'hl' : '', `${T.id}:h${i}:${c === '??' ? k : c}`, k * 90, 'flip')).join('');
      }
      let tag = '';
      if (T.done && s.won > 0) tag = `<div class="tag win">+${A(s.won, bb)}${s.handName && !multi ? ' · ' + esc(s.handName) : ''}</div>`;
      else if (T.done && s.handName && !multi) tag = `<div class="tag">${esc(s.handName)}</div>`;
      else if (s.equity != null) tag = `<div class="tag eq ${s.equity >= 50 ? 'up' : ''}">${s.allIn ? 'Олл-ин · ' : ''}${s.equity}%</div>`;
      else if (s.allIn) tag = `<div class="tag">Олл-ин</div>`;
      else if (s.lastAction && !/^(SB|BB) /.test(s.lastAction)) tag = `<div class="tag">${esc(actionText(s.lastAction, bb))}</div>`;
      const timer = s.turn ? `<div class="timer"><i data-timer></i></div>` : '';
      html += `<div class="${cls}" style="left:${x}%;top:${y}%">
        <div class="hole">${cards}</div>
        <div class="plate"><span class="ps">${s.pos}</span><div class="nm">${esc(s.name)}</div><div class="st">${s.allIn && !T.done ? 'ALL-IN' : A(s.stack, bb)}</div>${timer}</div>
        ${tag}</div>`;
      if (s.bet > 0) {
        const [bx, by] = seatXY(v, T.n, RB);
        html += `<div class="bet" style="left:${bx}%;top:${by}%">${A(s.bet, bb)}</div>`;
      }
      if (i === 0) {
        const [dx, dy] = seatXY(v + T.n / 18, T.n, [R[0] * 0.8, R[1] * 0.74]);
        html += `<div class="dealer" style="left:${dx}%;top:${dy}%">D</div>`;
      }
    });
    t.q('.seats').innerHTML = html;

    const boards = T.boards && T.boards.length ? T.boards : [T.board];
    let bh = '';
    boards.forEach((b, r) => {
      const wc = winCards(r);
      const cardsH = b.map((c, k) => {
        const cls = results ? (wc.has(c) ? 'hl' : 'dim') : '';
        const stagger = b.length === 3 ? k * 160 : 0;
        return cardHtml(c, cls, `${T.id}:b${r}:${c}`, stagger);
      }).join('');
      const slots = Array.from({ length: 5 - b.length }, () => '<div class="card slot"></div>').join('');
      let label = '';
      if (multi) {
        const rr = results && results[r];
        label = rr
          ? `<div class="run-res">${rr.winners.map((w) => esc(T.seats[w].name)).join(', ')} · ${esc(rr.name)}</div>`
          : `<div class="run-res muted">${r === T.runIdx && !T.done ? 'крутим…' : r < T.runIdx ? '' : 'ждёт'}</div>`;
      }
      bh += `<div class="board${multi ? ' small' : ''}">${multi ? `<span class="run-no">${r + 1}</span>` : ''}${cardsH}${slots}${label}</div>`;
    });
    t.q('.boards').innerHTML = bh;

    let pot = '';
    if (T.done && T.pots) {
      pot = T.pots.length > 1
        ? `<div class="pot">${T.pots.map((p, k) => `${k ? 'Сайд' : 'Банк'} ${A(p.amount, bb)}`).join(' · ')}</div>`
        : `<div class="pot">Банк ${A(T.pots[0].amount, bb)}</div>`;
    } else if (T.potTotal > 0) pot = `<div class="pot">Банк ${A(T.potTotal, bb)}</div>`;
    t.q('.potbox').innerHTML = pot;

    let banner = '';
    if (T.done) {
      const mine = T.seats[T.mySeat];
      if (mine) banner = `<div class="result-banner">Вы: <b class="${netCls(mine.net)}">${signedA(mine.net, bb)}</b></div>`;
    } else if (T.rit && T.rit.stage !== 'done') {
      banner = `<div class="result-banner">Олл-ин · ${T.rit.stage === 'choose' ? `${esc(T.seats[T.rit.under].name)} выбирает, сколько раз крутить` : `${esc(T.seats[T.rit.fav].name)} решает: крутить ${T.rit.offer} раза?`}</div>`;
    } else if (T.runout && multi) banner = `<div class="result-banner">Крутим ${boards.length} раза</div>`;
    t.q('.rbanner').innerHTML = banner;
  }

  // "Рейз 30" -> "Рейз 15 ББ" when amounts are shown in big blinds
  function actionText(s, bb) {
    if (!prefs.inBB) return s;
    return s.replace(/(\d[\d\s]*)$/, (m) => A(+m.replace(/\s/g, ''), bb));
  }

  function renderWaiting(t, E) {
    const w = t.q('.waiting');
    w.classList.remove('hidden');
    const { pool, game } = S;
    let html;
    if (E.closing) html = `<h2>Стол закрывается</h2><div class="muted">Фишки вернутся после текущей раздачи.</div>`;
    else if (E.status === 'sitout' && E.chips <= 0) html = `<h2>Фишки закончились</h2><div class="muted">Докупитесь, чтобы играть на этом столе.</div><button class="primary" data-a="rebuy">Докупить</button>`;
    else if (E.status === 'sitout') html = `<div class="pulse">II</div><h2>Вы пропускаете раздачи</h2><div class="muted">Стек: ${A(E.chips)}</div><button class="primary" data-a="back">Вернуться в игру</button>`;
    else {
      const waited = Math.max(0, Math.floor((sNow() - E.queuedAt) / 1000));
      html = `<div class="pulse">${pool.queue}</div><h2>${game.paused ? 'Игра на паузе' : 'Ищем стол…'}</h2>
        <div class="muted">${game.paused ? 'Хост скоро продолжит игру' : 'Стол соберётся, как только освободятся игроки'}</div>
        <div class="pool-stats"><span class="chip">В очереди <b>${pool.queue}</b></span><span class="chip">Играют <b>${pool.playing}</b></span><span class="chip">Ждёте <b data-wait>${waited}</b> с</span></div>`;
    }
    const key = html.replace(/data-wait>\d+/, '');
    if (w.dataset.key !== key) { w.innerHTML = `<div>${html}</div>`; w.dataset.key = key; }
  }

  // ---------- actions (per tile)
  function presets(T, L) {
    const bb = T.bb;
    const out = [];
    const clamp = (x) => Math.max(L.minRaiseTo, Math.min(L.maxRaiseTo, Math.round(x)));
    const potAfterCall = T.potTotal + L.callAmount;
    if (T.street === 'preflop' && T.currentBet <= bb) {
      out.push(['2x', clamp(bb * 2)], ['2.5x', clamp(bb * 2.5)], ['3x', clamp(bb * 3)]);
    } else if (T.street === 'preflop') {
      out.push(['3x', clamp(T.currentBet * 3)]);
    } else {
      out.push(['⅓', clamp(T.currentBet + potAfterCall / 3)], ['½', clamp(T.currentBet + potAfterCall / 2)], ['⅔', clamp(T.currentBet + (potAfterCall * 2) / 3)]);
    }
    out.push(['Пот', clamp(T.currentBet + potAfterCall)], ['Олл-ин', L.maxRaiseTo]);
    return out;
  }

  function renderActions(t, E) {
    const el = t.q('.actions');
    const T = E.table;
    let mode, key;
    if (!T) { mode = 'none'; key = 'none' + E.status; }
    else if (T.rit && T.rit.stage === 'choose' && T.rit.under === T.mySeat) { mode = 'ritChoose'; key = 'rc' + T.id; }
    else if (T.rit && T.rit.stage === 'accept' && T.rit.fav === T.mySeat) { mode = 'ritAccept'; key = 'ra' + T.id; }
    else if (T.done) { mode = 'done'; key = 'done' + T.id; }
    else if (T.legal) { mode = 'turn'; key = ['turn', T.id, T.street, T.currentBet, JSON.stringify(T.legal)].join('|'); }
    else if (T.canFastFold) { mode = 'ff'; key = 'ff' + T.id; }
    else { mode = 'wait'; key = 'wait' + T.id + (T.rit ? T.rit.stage : '') + T.runout; }
    key += '|' + prefs.inBB + t.mode;
    if (key === t.actionKey) return;
    t.actionKey = key;
    t.L = null;

    if (mode === 'none') {
      el.innerHTML = E.status === 'queue' ? `<span class="hint">Фолд = мгновенный переход за новый стол. Клавиши: F — фолд, C — чек/колл, R — рейз.</span>` : '';
      return;
    }
    if (mode === 'ritChoose') {
      const eq = T.seats[T.mySeat].equity;
      el.innerHTML = `<span class="rit-q">Олл-ин${eq != null ? ` · у вас ${eq}%` : ''}. Сколько раз крутить?</span>
        <button class="big btn-call" data-a="runs" data-n="1">1 раз</button><button class="big btn-raise" data-a="runs" data-n="2">2 раза</button><button class="big btn-raise" data-a="runs" data-n="3">3 раза</button>
        <span class="hint" data-rit-left></span>`;
      return;
    }
    if (mode === 'ritAccept') {
      const eq = T.seats[T.mySeat].equity;
      el.innerHTML = `<span class="rit-q">Соперник предлагает крутить <b>${T.rit.offer}</b> раза${eq != null ? ` (у вас ${eq}%)` : ''}</span>
        <button class="big btn-raise" data-a="ritYes">Принять</button><button class="big btn-fold" data-a="ritNo">Отказать</button><span class="hint" data-rit-left></span>`;
      return;
    }
    if (mode === 'done') {
      el.innerHTML = `<button class="big primary" data-a="next">Дальше <span data-left></span></button>`;
      return;
    }
    if (mode === 'ff') {
      el.innerHTML = `<button class="big btn-ff" data-a="fold">Быстрый фолд<kbd>F</kbd></button><span class="hint">Сбросить сейчас и сразу перейти за новый стол</span>`;
      return;
    }
    if (mode === 'wait') {
      const rp = T.rit && T.rit.stage !== 'done';
      el.innerHTML = `<span class="hint">${rp ? 'Соперник выбирает количество досок… <span data-rit-left></span>' : T.runout ? 'Раскладываем борд…' : 'Ждём соперников…'}</span>`;
      return;
    }
    const L = T.legal;
    const bb = T.bb;
    t.L = L;
    t.raiseTo = L.minRaiseTo;
    let html = `<button class="big btn-fold" data-a="fold">Фолд<kbd>F</kbd></button>`;
    html += L.canCheck
      ? `<button class="big btn-call" data-a="call">Чек<kbd>C</kbd></button>`
      : `<button class="big btn-call" data-a="call">Колл ${A(L.callAmount, bb)}<kbd>C</kbd></button>`;
    if (L.canRaise) {
      const word = L.isBet ? 'Бет' : 'Рейз до';
      html += `<button class="big btn-raise" data-a="raise">${word} <span class="raiseLbl">${A(t.raiseTo, bb)}</span><kbd>R</kbd></button>`;
      if (L.maxRaiseTo > L.minRaiseTo) {
        const toIn = (v) => (prefs.inBB ? Math.round((v / bb) * 10) / 10 : v);
        html += `<div class="sizing">${presets(T, L).map(([lbl, v]) => `<button data-a="preset" data-v="${v}">${lbl}</button>`).join('')}
          <input type="range" class="raiseRange" min="${L.minRaiseTo}" max="${L.maxRaiseTo}" step="1" value="${t.raiseTo}">
          <input type="number" class="raiseNum" min="${toIn(L.minRaiseTo)}" max="${toIn(L.maxRaiseTo)}" step="${prefs.inBB ? 0.1 : 1}" value="${toIn(t.raiseTo)}"></div>`;
      }
    }
    el.innerHTML = html;
  }

  function setRaise(t, v, from) {
    const L = t.L;
    const T = t.T;
    if (!L || !T) return;
    v = Math.max(L.minRaiseTo, Math.min(L.maxRaiseTo, Math.round(+v || 0)));
    t.raiseTo = v;
    const lbl = t.q('.raiseLbl');
    if (lbl) lbl.textContent = v === L.maxRaiseTo ? `${A(v, T.bb)} (олл-ин)` : A(v, T.bb);
    const range = t.q('.raiseRange');
    const num = t.q('.raiseNum');
    if (range && from !== 'range') range.value = v;
    if (num && from !== 'num') num.value = prefs.inBB ? Math.round((v / T.bb) * 10) / 10 : v;
  }

  function act(t, a, data = {}) {
    const E = t.E;
    if (!E) return;
    const T = E.table;
    switch (a) {
      case 'fold':
        if (T && T.legal && T.legal.canCheck && !confirm('Можно чекнуть бесплатно. Всё равно сбросить?')) return;
        return send({ t: 'act', e: E.id, kind: 'fold' });
      case 'call': return T && T.legal && send({ t: 'act', e: E.id, kind: T.legal.canCheck ? 'check' : 'call' });
      case 'raise': return send({ t: 'act', e: E.id, kind: 'raise', amount: t.raiseTo });
      case 'next': return send({ t: 'next', e: E.id });
      case 'runs': return send({ t: 'rit', e: E.id, n: +data.n });
      case 'ritYes': return send({ t: 'ritAnswer', e: E.id, yes: true });
      case 'ritNo': return send({ t: 'ritAnswer', e: E.id, yes: false });
      case 'sit': return send({ t: 'sitout', e: E.id, value: !E.wantSitOut });
      case 'back': return send({ t: 'sitout', e: E.id, value: false });
      case 'rebuy': return openRebuy(E);
      case 'close': {
        const msg = E.table ? 'Закрыть этот стол? Карты будут сброшены, фишки вернутся в свободные.' : 'Закрыть этот стол? Фишки вернутся в свободные.';
        if (confirm(msg)) send({ t: 'closeTable', e: E.id });
        return;
      }
    }
  }

  function onTileClick(t, ev) {
    const b = ev.target.closest('[data-a]');
    if (!b || b.tagName === 'INPUT') return;
    const a = b.dataset.a;
    if (a === 'preset') return setRaise(t, b.dataset.v);
    act(t, a, b.dataset);
  }
  function onTileInput(t, ev) {
    const el = ev.target;
    if (el.classList.contains('raiseRange')) setRaise(t, el.value, 'range');
    else if (el.classList.contains('raiseNum') && t.T && t.L) {
      const v = prefs.inBB ? Math.round(+el.value * t.T.bb) : +el.value;
      t.raiseTo = Math.max(t.L.minRaiseTo, Math.min(t.L.maxRaiseTo, v || 0));
      const lbl = t.q('.raiseLbl');
      if (lbl) lbl.textContent = A(t.raiseTo, t.T.bb);
      const range = t.q('.raiseRange');
      if (range) range.value = t.raiseTo;
    }
  }
  function onTileChange(t, ev) {
    const el = ev.target;
    if (el.dataset.a === 'sitbb') send({ t: 'sitoutBB', e: t.id, value: el.checked });
    else if (el.classList.contains('raiseNum') && t.T) setRaise(t, prefs.inBB ? +el.value * t.T.bb : el.value, 'num');
  }

  // hotkeys go to the hovered table if it needs you, otherwise to the most urgent one
  function hotTarget() {
    const hov = tiles.get(hoverE);
    if (hov && hov.E && hov.E.table && hov.E.table.legal) return hov;
    let best = null;
    for (const t of tiles.values()) {
      const T = t.E && t.E.table;
      if (T && T.legal && (!best || T.deadline < best.E.table.deadline)) best = t;
    }
    return best;
  }
  document.addEventListener('keydown', (e) => {
    if (!S) return;
    if (e.target.tagName === 'INPUT') {
      if (e.key === 'Enter' && e.target.classList.contains('raiseNum')) {
        const t = tiles.get(e.target.closest('.tile').dataset.e);
        if (t && t.T) { setRaise(t, prefs.inBB ? +e.target.value * t.T.bb : e.target.value, 'num'); act(t, 'raise'); }
      }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || $('modalRoot').firstChild) return;
    const k = e.key.toLowerCase();
    const t = hotTarget();
    if (k === 'f' || k === 'а') {
      if (t) act(t, 'fold');
      else {
        const hov = tiles.get(hoverE);
        if (hov && hov.E && hov.E.table && hov.E.table.canFastFold) act(hov, 'fold');
      }
    } else if ((k === 'c' || k === 'с' || k === 'k' || k === 'л') && t) act(t, 'call');
    else if ((k === 'r' || k === 'к') && t && t.L && t.L.canRaise) act(t, 'raise');
    else if (k === ' ' || k === 'enter') {
      const done = [...tiles.values()].find((x) => x.E && x.E.table && x.E.table.done && (!hoverE || x.id === hoverE));
      if (done) { e.preventDefault(); act(done, 'next'); }
    }
  });

  // ---------- timers (smooth)
  function frame() {
    if (S) {
      for (const t of tiles.values()) {
        if (!t.el.isConnected || !t.E) continue;
        const T = t.E.table;
        if (T) {
          const bar = t.el.querySelector('[data-timer]');
          if (bar && T.deadline) {
            const left = Math.max(0, T.deadline - sNow());
            bar.style.width = ((T.turnLimit ? left / T.turnLimit : 0) * 100).toFixed(1) + '%';
            bar.classList.toggle('low', left < 6000);
          }
          const nl = t.el.querySelector('[data-left]');
          if (nl && T.endAt) nl.textContent = `(${Math.max(0, Math.ceil((T.endAt - sNow()) / 1000))})`;
          const rl = t.el.querySelector('[data-rit-left]');
          if (rl && T.rit && T.rit.deadline) rl.textContent = `${Math.max(0, Math.ceil((T.rit.deadline - sNow()) / 1000))} с`;
        } else {
          const w = t.el.querySelector('[data-wait]');
          if (w && t.E.queuedAt) w.textContent = Math.max(0, Math.floor((sNow() - t.E.queuedAt) / 1000));
        }
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- sound
  let actx = null;
  function beep() {
    if (prefs.muted) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, actx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.15, actx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + 0.25);
      o.connect(g).connect(actx.destination);
      o.start();
      o.stop(actx.currentTime + 0.3);
    } catch {}
  }

  // ---------- side drawer
  document.querySelectorAll('.tabs button[data-tab]').forEach((b) => (b.onclick = () => {
    tab = b.dataset.tab;
    document.querySelectorAll('.tabs button[data-tab]').forEach((x) => x.classList.toggle('on', x === b));
    renderSide(true);
  }));
  function focusTable() {
    const ids = [hoverE, activeTab, ...S.entries.map((E) => E.id)];
    for (const id of ids) {
      const E = S.entries.find((x) => x.id === id);
      if (E && E.table) return E.table;
    }
    return null;
  }
  function renderSide(force) {
    const pane = $('pane');
    const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 40;
    $('chatForm').classList.toggle('hidden', tab !== 'chat');
    let html = '';
    if (tab === 'chat') {
      html = S.chat.map((m) => (m.sys ? `<div class="msg sys">${esc(m.text)}</div>` : `<div class="msg"><b>${esc(m.name)}:</b> ${esc(m.text)}</div>`)).join('') || '<div class="muted">Пока тихо.</div>';
      if (S.chat.length !== lastChatLen && lastChatLen && !$('side').classList.contains('open')) {
        const last = S.chat[S.chat.length - 1];
        if (last && !last.sys) $('btnSide').classList.add('dot');
      }
      lastChatLen = S.chat.length;
    } else if (tab === 'log') {
      const T = focusTable();
      html = T ? T.log.map((l) => `<div class="msg">${esc(l)}</div>`).join('') : '<div class="muted">Вы сейчас не за столом.</div>';
    } else {
      html = S.me.history.map((h) => `<div class="hist"><div class="mini">${h.cards.map((c) => cardHtml(c)).join('')}</div>
        <div class="meta"><div>#${h.no} · ${esc(h.pos)} · ${esc(h.result || '')}</div><div class="muted">${h.board.length ? h.board.map((c) => (c[0] === 'T' ? '10' : c[0]) + SUIT[c[1]]).join(' ') : 'до флопа'}</div></div>
        <b class="${netCls(h.net)}">${signedA(h.net)}</b></div>`).join('') || '<div class="muted">Раздач ещё не было.</div>';
    }
    if (pane.dataset.html !== html) {
      pane.innerHTML = html;
      pane.dataset.html = html;
      if (tab !== 'hist' && (atBottom || force)) pane.scrollTop = pane.scrollHeight;
    }
  }
  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('chatInput').value.trim();
    if (v) send({ t: 'chat', text: v });
    $('chatInput').value = '';
  });
  $('btnSide').onclick = () => {
    $('side').classList.toggle('open');
    $('btnSide').classList.remove('dot');
    if (S) renderSide(true);
  };
  $('sideClose').onclick = () => $('side').classList.remove('open');

  // ---------- top buttons
  $('btnInvite').onclick = async () => {
    const url = location.origin + '/g/' + gameId;
    try { await navigator.clipboard.writeText(url); toast('Ссылка скопирована: ' + url); }
    catch { modal(`<h3>Ссылка для друзей</h3><input type="text" value="${esc(url)}" onclick="this.select()" readonly><div class="btns"><button onclick="document.getElementById('modalRoot').innerHTML=''">Закрыть</button></div>`); }
  };
  $('btnLeave').onclick = () => {
    if (confirm('Выйти из игры? Все ваши столы закроются (раздачи, где вы в олл-ине, доиграются). Результат сохранится в «Итогах», вернуться можно по ссылке.')) send({ t: 'leave' });
  };
  $('btnAdd').onclick = openAddTable;

  function openAddTable() {
    const st = S.game.settings;
    const n = S.entries.length;
    if (n >= S.game.maxTables) return toast(`Можно играть максимум ${S.game.maxTables} стола`);
    const def = S.me.wallet > 0 ? Math.min(S.me.wallet, st.maxBuyIn) : st.buyIn;
    const m = modal(`<h3>Открыть ${n ? 'ещё один ' : ''}стол</h3>
      <div class="muted">Сколько фишек взять на стол (до ${fmt(st.maxBuyIn)}).${S.me.wallet > 0 ? ` Сначала берутся свободные фишки (${fmt(S.me.wallet)}), остальное — докупка.` : ' Это будет докупка, она попадёт в «Итоги».'}</div>
      <input type="number" id="atAmt" min="1" max="${st.maxBuyIn}" value="${def}">
      <div class="btns"><button id="atCancel">Отмена</button><button class="primary" id="atGo">Открыть стол</button></div>`);
    $('atAmt').focus();
    $('atCancel').onclick = closeModal;
    $('atGo').onclick = () => { send({ t: 'addTable', amount: +$('atAmt').value }); closeModal(); };
    m.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('atGo').click(); });
  }

  function openRebuy(E) {
    const st = S.game.settings;
    const max = st.maxBuyIn - E.chips;
    if (max <= 0) return toast(`Стек на этом столе уже не меньше максимума (${fmt(st.maxBuyIn)})`);
    const m = modal(`<h3>Докупить фишки на стол</h3>
      <div class="muted">Сейчас на столе ${fmt(E.chips)}, максимум — ${fmt(st.maxBuyIn)}.${S.me.wallet > 0 ? ` Сначала берутся свободные фишки (${fmt(S.me.wallet)}).` : ''} Если вы в раздаче, фишки добавятся к следующей.</div>
      <input type="number" id="rbAmt" min="1" max="${max}" value="${Math.min(max, st.buyIn)}">
      <div class="btns"><button id="rbMax">До максимума (${fmt(max)})</button><button class="primary" id="rbGo">Докупить</button></div>`);
    $('rbAmt').focus();
    $('rbMax').onclick = () => ($('rbAmt').value = max);
    $('rbGo').onclick = () => { send({ t: 'rebuy', e: E.id, amount: +$('rbAmt').value }); closeModal(); };
    m.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('rbGo').click(); });
  }

  $('btnPrefs').onclick = () => {
    modal(`<h3>Настройки отображения</h3>
      <label class="check"><input type="checkbox" id="pfBB" ${prefs.inBB ? 'checked' : ''}> Показывать банк, ставки и стеки в больших блайндах (ББ)</label>
      <label class="check"><input type="checkbox" id="pfSound" ${!prefs.muted ? 'checked' : ''}> Звук, когда ваш ход</label>
      <div><b>Расположение столов</b><div class="seg" id="pfLayout">
        ${[['auto', 'Авто'], ['grid', 'Сетка 2×2'], ['row', 'В ряд'], ['col', 'Друг под другом']].map(([v, l]) => `<button data-v="${v}" class="${prefs.layout === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
      <div><b>Форма стола</b><div class="seg" id="pfShape">
        ${[['auto', 'Авто'], ['land', 'Горизонтальный'], ['port', 'Вертикальный']].map(([v, l]) => `<button data-v="${v}" class="${prefs.shape === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
      <div class="muted" style="font-size:13px">Эти настройки только для вас и сохраняются в этом браузере.</div>
      <div class="btns"><button class="primary" id="pfOk">Готово</button></div>`);
    $('pfBB').onchange = (e) => { prefs.inBB = e.target.checked; store.set('bp:inBB', prefs.inBB ? '1' : '0'); render(); };
    $('pfSound').onchange = (e) => { prefs.muted = !e.target.checked; store.set('bp:muted', prefs.muted ? '1' : '0'); if (!prefs.muted) beep(); };
    const seg = (id, key) => $(id).querySelectorAll('button').forEach((b) => (b.onclick = () => {
      prefs[key] = b.dataset.v;
      store.set('bp:' + key, b.dataset.v);
      $(id).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      render();
    }));
    seg('pfLayout', 'layout');
    seg('pfShape', 'shape');
    $('pfOk').onclick = closeModal;
  };

  $('btnLedger').onclick = () => openLedger();
  const STATUS = { table: ['за столом', 'g'], queue: ['ждёт стол', 'g'], sitout: ['пропускает', 'y'], left: ['вышел', 'r'] };
  function openLedger() {
    const isHost = S.me.isHost;
    const rows = [...S.players].sort((a, b) => b.net - a.net);
    const totalNet = rows.reduce((a, p) => a + p.net, 0);
    const sg = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n));
    const m = modal(`<h3>Итоги игры</h3>
      <table class="ledger"><thead><tr><th>Игрок</th><th>Закуп</th><th>Фишки</th><th>Итог</th>${isHost ? '<th></th>' : ''}</tr></thead><tbody>
      ${rows.map((p) => {
        const [sl, sc] = STATUS[p.status] || ['', ''];
        const on = p.connected || p.status === 'left';
        return `<tr><td>${esc(p.name)}${p.isHost ? '<span class="badge">хост</span>' : ''}<span class="badge ${on ? sc : 'r'}">${on ? sl : 'офлайн'}</span>${p.tables > 1 ? `<span class="badge">${p.tables} стола</span>` : ''}</td>
          <td>${fmt(p.buyIn)}</td><td>${fmt(p.chips)}</td><td class="${netCls(p.net)}"><b>${sg(p.net)}</b></td>
          ${isHost ? `<td class="act"><button data-adj="${p.id}" title="Добавить/снять фишки">±</button>${p.id !== S.me.id ? ` <button data-host="${p.id}" title="Сделать хостом">♛</button> <button class="danger" data-kick="${p.id}" title="Удалить">✕</button>` : ''}</td>` : ''}</tr>`;
      }).join('')}
      </tbody></table>
      ${totalNet !== 0 ? `<div class="muted" style="font-size:12px">Сумма не равна нулю на ${fmt(Math.abs(totalNet))} — эти фишки сейчас в банках раздач.</div>` : ''}
      <div class="btns"><button id="lgCopy">Скопировать итоги</button><button class="primary" id="lgClose">Закрыть</button></div>`);
    $('lgClose').onclick = closeModal;
    $('lgCopy').onclick = async () => {
      const txt = rows.map((p) => `${p.name}: ${(p.net > 0 ? '+' : '') + p.net} (закуп ${p.buyIn}, фишки ${p.chips})`).join('\n');
      try { await navigator.clipboard.writeText(txt); toast('Итоги скопированы'); } catch { toast('Не удалось скопировать'); }
    };
    m.querySelectorAll('[data-adj]').forEach((b) => (b.onclick = () => {
      const v = prompt('Сколько фишек добавить игроку (отрицательное число — снять)? Учитывается в закупе.');
      if (v && +v) send({ t: 'adjust', id: b.dataset.adj, amount: +v });
      setTimeout(openLedger, 300);
    }));
    m.querySelectorAll('[data-kick]').forEach((b) => (b.onclick = () => {
      if (confirm('Удалить игрока? Его результат останется в итогах.')) { send({ t: 'kick', id: b.dataset.kick }); setTimeout(openLedger, 300); }
    }));
    m.querySelectorAll('[data-host]').forEach((b) => (b.onclick = () => {
      if (confirm('Передать права хоста?')) { send({ t: 'makeHost', id: b.dataset.host }); closeModal(); }
    }));
  }

  $('btnHost').onclick = () => {
    const st = S.game.settings;
    const f = (k, label, extra = '') => `<label>${label}<input type="number" id="st_${k}" value="${st[k]}" ${extra}></label>`;
    modal(`<h3>Настройки хоста</h3>
      <div class="form" style="padding:0;border:0;background:none">
        <div class="row2">${f('sb', 'Малый блайнд', 'min=1')}${f('bb', 'Большой блайнд', 'min=1')}</div>
        <div class="row2">${f('buyIn', 'Стартовый закуп', 'min=1')}${f('maxBuyIn', 'Макс. стек на столе', 'min=1')}</div>
        <div class="row2">${f('actionTime', 'Время на ход, сек', 'min=5 max=300')}${f('minTable', 'Мин. игроков за столом', 'min=2 max=6')}</div>
        ${f('waitSec', 'Сколько секунд ждать полный стол, прежде чем сажать неполный', 'min=0 max=60')}
        <label class="check" style="color:var(--text)"><input type="checkbox" id="st_rit" ${st.rit !== false ? 'checked' : ''}> Мультиборд при олл-ине один на один (до 3 досок)</label>
        <div class="muted" style="font-size:13px">Новые блайнды действуют со следующей раздачи. Если игроков мало, уменьшите «Мин. игроков за столом».</div>
      </div>
      <div class="btns"><button id="stPause">${S.game.paused ? 'Продолжить игру' : 'Пауза'}</button><button id="stCancel">Отмена</button><button class="primary" id="stSave">Сохранить</button></div>`);
    $('stCancel').onclick = closeModal;
    $('stPause').onclick = () => { send({ t: 'pause', value: !S.game.paused }); closeModal(); };
    $('stSave').onclick = () => {
      const keys = ['sb', 'bb', 'buyIn', 'maxBuyIn', 'actionTime', 'minTable', 'waitSec'];
      const settings = Object.fromEntries(keys.map((k) => [k, +$('st_' + k).value]));
      settings.rit = $('st_rit').checked;
      send({ t: 'settings', settings });
      closeModal();
    };
  };

  connect();
})();
