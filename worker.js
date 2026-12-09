// Rebate Pixel - servidor online (Cloudflare Worker + Durable Objects)
// Toda a comunicação por WebSocket é binária (sem JSON); só a API HTTP do ranking usa JSON.
// /ws/queue      -> Lobby (fila de busca de partida)
// /ws/room/<id>  -> Room (sala de uma partida, repassa mensagens entre os 2 jogadores)
// /ws/chat        -> Chat (chat global da tela inicial; usa hibernação, então não gasta enquanto ninguém fala)
// /api/rank/*    -> Rank (ranking REAL: PR de cada jogador guardado aqui, só o servidor altera)
// qualquer outra rota -> o proprio jogo (index.html)
import page from './index.html';

const J = (o) => JSON.stringify(o); // só para as respostas HTTP do ranking
// ---------- protocolo binário (igual ao do cliente; ver index.html) ----------
const TE = new TextEncoder(), TD = new TextDecoder();
class BW {
  constructor(n = 64) { this.u = new Uint8Array(n); this.d = new DataView(this.u.buffer); this.o = 0; }
  g(n) { if (this.o + n > this.u.length) { const u = new Uint8Array(Math.max(this.u.length * 2, this.o + n)); u.set(this.u); this.u = u; this.d = new DataView(u.buffer); } }
  u8(v) { this.g(1); this.d.setUint8(this.o++, v); }
  i8(v) { this.g(1); this.d.setInt8(this.o++, v); }
  u16(v) { this.g(2); this.d.setUint16(this.o, v); this.o += 2; }
  i16(v) { this.g(2); this.d.setInt16(this.o, v); this.o += 2; }
  u32(v) { this.g(4); this.d.setUint32(this.o, v); this.o += 4; }
  f64(v) { this.g(8); this.d.setFloat64(this.o, v); this.o += 8; }
  s(t) { const b = TE.encode(t); this.u16(b.length); this.g(b.length); this.u.set(b, this.o); this.o += b.length; }
  out() { return this.u.slice(0, this.o).buffer; }
}
class BR {
  constructor(b) { this.d = new DataView(b); this.o = 0; }
  u8() { return this.d.getUint8(this.o++); }
  i8() { return this.d.getInt8(this.o++); }
  u16() { const v = this.d.getUint16(this.o); this.o += 2; return v; }
  i16() { const v = this.d.getInt16(this.o); this.o += 2; return v; }
  u32() { const v = this.d.getUint32(this.o); this.o += 4; return v; }
  f64() { const v = this.d.getFloat64(this.o); this.o += 8; return v; }
  s() { const n = this.u16(), t = TD.decode(new Uint8Array(this.d.buffer, this.o, n)); this.o += n; return t; }
}
// "hi": dados do jogador (skin, arma, nome, pr, fps), usado em hi (cliente->sala) e go (sala->cliente)
const wHi = (w, h) => { w.s(h.skin || ''); w.s(h.arma || ''); w.s(h.nome || ''); w.u32(h.pr | 0); w.u8(Math.min(255, h.fps | 0)); };
const rHi = (r) => ({ skin: r.s(), arma: r.s(), nome: r.s(), pr: r.u32(), fps: r.u8() });
const pk = (t, n) => Uint8Array.of(t, n).buffer; // mensagem de 2 bytes: tipo + número

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST,OPTIONS' };
const PATS = [0, 100, 250, 450, 700, 1000, 1400, 2000]; // PR de cada patente (igual ao jogo): ninguém cai de patente
const piso = (pr) => PATS.reduce((a, p) => (pr >= p ? p : a), 0);
const SEED_MAX = 1000;   // quem já tinha PR no aparelho entra no ranking com no máximo isso (ponha 0 para todos começarem do zero)
const MIN_MS = 20000;    // partida mais curta que isso não vale PR
const SWAP_MARGIN = 25;  // o 2º jogador só vira host se a conexão dele for pelo menos isso (em "pontos de ms") melhor que a do 1º
const PAR_MAX = 4;       // máx. de partidas valendo PR contra o mesmo jogador por hora (contra "boost")
const rankStub = (env) => env.RANK.get(env.RANK.idFromName('global'));

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/ws/queue') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('use WebSocket', { status: 426 });
      return env.LOBBY.get(env.LOBBY.idFromName('global'), { locationHint: 'sam' }).fetch(req);
    }
    if (u.pathname === '/ws/chat') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('use WebSocket', { status: 426 });
      return env.CHAT.get(env.CHAT.idFromName('global'), { locationHint: 'sam' }).fetch(req);
    }
    if (u.pathname.startsWith('/ws/room/')) {
      const id = u.pathname.split('/')[3] || '';
      if (!/^[0-9a-f-]{36}$/.test(id)) return new Response('sala invalida', { status: 400 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('use WebSocket', { status: 426 });
      return env.ROOM.get(env.ROOM.idFromName(id), { locationHint: 'sam' }).fetch(req);
    }
    if (u.pathname.startsWith('/api/rank/')) {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      if (req.method !== 'POST' || !/^\/api\/rank\/(entrar|top|bonus|conta|login|sair|salvar|perfil)$/.test(u.pathname)) return new Response('nao encontrado', { status: 404, headers: CORS });
      const body = await req.text();
      if (body.length > 12000) return new Response('grande', { status: 413, headers: CORS });
      const r = await rankStub(env).fetch('https://rank' + u.pathname.replace('/api/rank', ''), { method: 'POST', body, headers: { 'x-ip': req.headers.get('cf-connecting-ip') || '' } });
      return new Response(r.body, { status: r.status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    if (u.pathname === '/api/health') return new Response(J({ ok: true }), { headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/' || u.pathname === '/index.html') return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' } });
    return new Response('nao encontrado', { status: 404 });
  },
};

// ---------- fila: junta dois jogadores e manda os dois para uma sala ----------
export class Lobby {
  constructor() { this.fila = []; }
  async fetch() {
    const [cli, srv] = Object.values(new WebSocketPair());
    srv.accept();
    this.fila = this.fila.filter((w) => w.readyState === 1);
    if (this.fila.length) {
      const outro = this.fila.shift();
      const room = crypto.randomUUID();
      const m = (role) => { const b = new BW(); b.u8(21); b.u8(role); b.s(room); return b.out(); };
      outro.send(m(0)); // role 0 = host (esquerda, azul)
      srv.send(m(1));   // role 1 = convidado (direita, vermelho)
    } else {
      this.fila.push(srv);
      srv.send(pk(20, this.fila.length));
    }
    srv.addEventListener('message', (ev) => {
      if (ev.data instanceof ArrayBuffer && ev.data.byteLength === 1 && new Uint8Array(ev.data)[0] === 7) { try { srv.send(pk(22, this.fila.length)); } catch {} }
    });
    const sai = () => { this.fila = this.fila.filter((w) => w !== srv); };
    srv.addEventListener('close', sai);
    srv.addEventListener('error', sai);
    return new Response(null, { status: 101, webSocket: cli });
  }
}

// ---------- sala: repassa tudo de um jogador para o outro ----------
export class Room {
  constructor(ctx, env) {
    this.env = env; this.s = [null, null]; this.hi = [null, null]; this.iniciou = false;
    this.id = [null, null]; this.res = [null, null]; this.t0 = 0; this.fim = false; this.timer = null; this.room = '';
    this.rt = [[], []]; this.sw = 0; this.espera = null; // rt: tempos de ida e volta de cada jogador até o servidor; sw: 1 = papéis trocados
  }
  async fetch(req) {
    const url = new URL(req.url);
    const role = url.searchParams.get('role') === '1' ? 1 : 0;
    this.room = url.pathname.split('/')[3] || this.room;
    const uid = url.searchParams.get('uid') || '', tok = url.searchParams.get('tok') || '';
    if (/^[0-9a-f]{16}$/.test(uid) && /^[0-9a-f]{32}$/.test(tok)) this.id[role] = { uid, tok };
    const [cli, srv] = Object.values(new WebSocketPair());
    srv.accept();
    const velho = this.s[role];
    this.s[role] = srv;
    if (velho) { try { velho.close(1000, 'substituido'); } catch {} }
    // mede o ping deste jogador até o servidor (5 sondas) para escolher o melhor host
    this.rt[role] = [];
    let ns = 0;
    const sonda = () => { if (this.s[role] !== srv || ns >= 5) return; try { const b = new BW(); b.u8(1); b.u8(ns++); b.f64(Date.now()); srv.send(b.out()); } catch {} setTimeout(sonda, 100); };
    sonda();
    srv.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!(d instanceof ArrayBuffer) || d.byteLength < 1 || d.byteLength > 16000) return;
      const t = new Uint8Array(d)[0];
      if (t >= 8 && t <= 13) { const o = this.s[1 - role]; if (o && o.readyState === 1) { try { o.send(d); } catch {} } return; } // pg, po, rtc, estado, teclas, fim: repassa sem abrir
      try {
        const r = new BR(d); r.u8();
        if (t === 2) { const n = r.u8(), v = Date.now() - r.f64(); if (n > 0 && isFinite(v) && v >= 0 && v < 5000) this.rt[role].push(v); this.tentaIniciar(); } // sq: resposta da sonda de ping
        else if (t === 5) { this.res[role] = r.u8() === 1 ? 1 : 0; this.agenda(); } // res: resultado visto por este jogador (não vai para o outro)
        else if (t === 3) { const h = rHi(r); this.hi[role] = { skin: h.skin.slice(0, 30), arma: h.arma.slice(0, 30), nome: h.nome.slice(0, 20), pr: Math.min(99999, h.pr), fps: Math.min(120, h.fps) }; this.tentaIniciar(); } // hi
      } catch {}
    });
    const sai = () => {
      if (this.s[role] !== srv) return;
      this.s[role] = null;
      const o = this.s[1 - role];
      if (o && o.readyState === 1) { try { o.send(pk(6, 0)); } catch {} }
    };
    srv.addEventListener('close', sai);
    srv.addEventListener('error', sai);
    return new Response(null, { status: 101, webSocket: cli });
  }
  // nota de conexão de um jogador (menor = melhor): ping mediano + oscilação + penalidade se o celular roda com poucos fps
  nota(r) {
    const a = [...this.rt[r]].sort((x, y) => x - y);
    if (a.length < 3) return null;
    let n = a[a.length >> 1] + (a[a.length - 1] - a[0]);
    const f = this.hi[r] ? this.hi[r].fps : 0;
    if (f > 0 && f < 50) n += (60 - f) * 3;
    return n;
  }
  tentaIniciar(forca) {
    if (this.iniciou) return;
    const [a, b] = this.s;
    if (!a || !b || !this.hi[0] || !this.hi[1]) return;
    if (!forca && (this.rt[0].length < 4 || this.rt[1].length < 4)) { // espera as sondas terminarem (no máx. ~1,2 s)
      if (!this.espera) this.espera = setTimeout(() => { this.espera = null; this.tentaIniciar(true); }, 1200);
      return;
    }
    clearTimeout(this.espera);
    this.iniciou = true; this.t0 = Date.now();
    const n0 = this.nota(0), n1 = this.nota(1);
    this.sw = n0 !== null && n1 !== null && n1 + SWAP_MARGIN < n0 ? 1 : 0; // o de conexão claramente melhor vira host
    const go = (h) => { const w = new BW(); w.u8(4); w.u8(this.sw); wHi(w, h); return w.out(); };
    a.send(go(this.hi[1]));
    b.send(go(this.hi[0]));
  }

  // os dois jogadores contam como a partida terminou; se concordam (ou só um chegou a contar), vale PR
  agenda() {
    if (this.fim) return;
    if (this.res[0] !== null && this.res[1] !== null) return this.resolver();
    if (!this.timer) this.timer = setTimeout(() => this.resolver(), 5000);
  }
  async resolver() {
    if (this.fim) return;
    this.fim = true; clearTimeout(this.timer);
    const rs = this.res.filter((x) => x !== null);
    if (!this.iniciou || !rs.length) return;
    let anular = null;
    if (Date.now() - this.t0 < MIN_MS) anular = 'curta';
    else if (rs.length === 2 && rs[0] !== rs[1]) anular = 'discordou';
    const v = rs[0];
    const jog = [];
    for (let r = 0; r < 2; r++) {
      const p = this.id[r]; if (!p) continue;
      const saiu = this.res[r] === null && !(this.s[r] && this.s[r].readyState === 1); // quem some antes do fim perde
      jog.push({ uid: p.uid, tok: p.tok, win: saiu ? false : (this.sw ? 1 - v : v) === r }); // v é o lado do jogo que ganhou; com papéis trocados, lado e conexão se invertem
    }
    try { await rankStub(this.env).fetch('https://rank/interno/resultado', { method: 'POST', body: J({ partida: this.room, modo: 1, anular, jog }) }); } catch {}
  }
}

// ---------- chat global: uma sala só, com hibernação (o objeto dorme entre uma mensagem e outra) ----------
const CHAT_MAX_TXT = 140;   // tamanho máximo de uma mensagem
const CHAT_HIST = 60;       // quantas mensagens ficam guardadas
const CHAT_ENVIA = 40;      // quantas o jogador recebe ao entrar
const CHAT_VIDA = 10000;    // quanto tempo uma mensagem fica visível (ms) — o cliente usa o mesmo valor
const CHAT_GAP = 1200;      // intervalo mínimo entre duas mensagens do mesmo jogador (ms)
const CHAT_RAJADA = 5;      // no máx. isso de mensagens a cada 15 s
const limpaChat = (v) => String(v || '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX_TXT);
const temLink = (t) => /(https?:|www\.|\b[a-z0-9-]{2,}\.(com|net|org|br|io|gg|xyz|ly|me|tv|co|app|link|info)\b|discord\.gg)/i.test(t.replace(/\s*[.,]\s*/g, '.').replace(/\s+/g, ''));

// uma mensagem do chat: id, uid, nome, pr, texto, hora
const cw = (w, r) => { w.u32(r.id); w.s(r.u); w.s(r.n); w.u32(r.pr); w.s(r.x); w.f64(r.t); };

export class Chat {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS msg (id INTEGER PRIMARY KEY AUTOINCREMENT, u TEXT NOT NULL, n TEXT NOT NULL, pr INTEGER NOT NULL, x TEXT NOT NULL, t INTEGER NOT NULL)');
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // o ping do celular não acorda o objeto
  }
  async fetch(req) {
    const u = new URL(req.url);
    const uid = u.searchParams.get('uid') || '', tok = u.searchParams.get('tok') || '';
    if (!/^[0-9a-f]{16}$/.test(uid) || !/^[0-9a-f]{32}$/.test(tok)) return new Response('id', { status: 400 });
    let q = null;
    try { q = await (await rankStub(this.env).fetch('https://rank/interno/quem', { method: 'POST', body: J({ uid, tok }) })).json(); } catch {}
    if (!q || !q.ok) return new Response('auth', { status: 403 }); // só quem já está registrado no ranking (convidado também) entra
    const [cli, srv] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(srv);
    srv.serializeAttachment({ uid: q.uid, n: q.nome, pr: q.pr | 0, ts: [], h: '' });
    const agoraH = Date.now();
    this.sql.exec('DELETE FROM msg WHERE t < ?', agoraH - CHAT_VIDA); // mensagem velha não fica guardada
    const hist = this.sql.exec('SELECT id, u, n, pr, x, t FROM (SELECT * FROM msg ORDER BY id DESC LIMIT ?) ORDER BY id ASC', CHAT_ENVIA).toArray();
    const hw = new BW(256); hw.u8(41); hw.u16(this.online(null)); hw.u16(hist.length);
    for (const r of hist) { cw(hw, r); hw.u32(agoraH - r.t); } // no fim de cada mensagem: idade dela (ms)
    srv.send(hw.out());
    this.avisaOnline(srv, null);
    return new Response(null, { status: 101, webSocket: cli });
  }
  online(fora) { const s = new Set(); for (const w of this.ctx.getWebSockets()) { if (w === fora) continue; const a = w.deserializeAttachment(); if (a && a.uid) s.add(a.uid); } return s.size; }
  avisaOnline(pular, fora) { const n = this.online(fora), mw = new BW(4); mw.u8(43); mw.u16(n); const msg = mw.out(); for (const w of this.ctx.getWebSockets()) { if (w === pular) continue; try { w.send(msg); } catch {} } }
  async webSocketMessage(ws, raw) {
    if (typeof raw === 'string' || raw.byteLength < 2 || raw.byteLength > 600 || new Uint8Array(raw)[0] !== 40) return; // só aceita mensagem binária de chat
    const a = ws.deserializeAttachment(); if (!a || !a.uid) return;
    const x = limpaChat(TD.decode(new Uint8Array(raw, 1))); if (!x) return;
    const agora = Date.now(), ts = (a.ts || []).filter((v) => agora - v < 15000);
    const erro = (e) => { try { ws.send(pk(44, e)); } catch {} }; // 0 rápido, 1 repetida, 2 link
    if ((ts.length && agora - ts[ts.length - 1] < CHAT_GAP) || ts.length >= CHAT_RAJADA) return erro(0);
    if (a.h && a.h === x.toLowerCase()) return erro(1);
    if (temLink(x)) return erro(2);
    ts.push(agora); a.ts = ts; a.h = x.toLowerCase(); ws.serializeAttachment(a);
    const id = this.sql.exec('INSERT INTO msg (u, n, pr, x, t) VALUES (?, ?, ?, ?, ?) RETURNING id', a.uid, a.n, a.pr, x, agora).one().id;
    this.sql.exec('DELETE FROM msg WHERE id <= ?', id - CHAT_HIST);
    const ow = new BW(); ow.u8(42); cw(ow, { id, u: a.uid, n: a.n, pr: a.pr, x, t: agora }); const out = ow.out();
    for (const w of this.ctx.getWebSockets()) { try { w.send(out); } catch {} }
  }
  async webSocketClose(ws) { try { ws.close(1000, 'ok'); } catch {} this.avisaOnline(ws, ws); }
  async webSocketError(ws) { this.avisaOnline(ws, ws); }
}

// ---------- ranking real: um registro por jogador, PR só muda por aqui ----------
const sha = async (t) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const nomeOk = (n) => String(n || '').replace(/[^\p{L}\p{N} _.-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 16);
const hexDe = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const aleat = (n) => hexDe(crypto.getRandomValues(new Uint8Array(n)));
const hashSenha = async (senha, saltHex) => {
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(senha), 'PBKDF2', false, ['deriveBits']);
  return hexDe(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, k, 256)));
};
const igual = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const limpa = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 24);
const SAVE_KEYS = ['moedas', 'tem', 'skin', 'espada', 'recRank', 'rolDia', 'presente'];
const R = (o, st = 200) => new Response(J(o), { status: st, headers: { 'content-type': 'application/json' } });

export class Rank {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS jog (uid TEXT PRIMARY KEY, tokh TEXT NOT NULL, nome TEXT NOT NULL, pr INTEGER NOT NULL DEFAULT 0, jogos INTEGER NOT NULL DEFAULT 0, vit INTEGER NOT NULL DEFAULT 0, t INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS jog_pr ON jog(pr DESC, t ASC);
      CREATE TABLE IF NOT EXISTS bil (partida TEXT NOT NULL, uid TEXT NOT NULL, win INTEGER NOT NULL, antes INTEGER NOT NULL, base INTEGER NOT NULL, depois INTEGER NOT NULL, anul TEXT, usado INTEGER NOT NULL DEFAULT 0, bon INTEGER NOT NULL DEFAULT 0, t INTEGER NOT NULL, PRIMARY KEY (partida, uid));
      CREATE TABLE IF NOT EXISTS par (a TEXT NOT NULL, b TEXT NOT NULL, t INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS par_ab ON par (a, b, t);
      CREATE TABLE IF NOT EXISTS sess (tokh TEXT PRIMARY KEY, uid TEXT NOT NULL, t INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sess_uid ON sess (uid, t);
      CREATE TABLE IF NOT EXISTS lim (k TEXT PRIMARY KEY, n INTEGER NOT NULL, t INTEGER NOT NULL);
    `);
    // colunas novas (conta, perfil, nuvem); se já existem, o ALTER falha e segue
    for (const c of ['usuario TEXT', 'salt TEXT', 'senhah TEXT', 'melhor INTEGER NOT NULL DEFAULT 0', 'criado INTEGER NOT NULL DEFAULT 0', 'skin TEXT', 'arma TEXT', 'nuvem TEXT']) {
      try { this.sql.exec('ALTER TABLE jog ADD COLUMN ' + c); } catch {}
    }
    this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS jog_usu ON jog (usuario)');
    this.sql.exec('UPDATE jog SET melhor = pr WHERE melhor < pr');
  }
  limite(k, max, janela) { const r = this.sql.exec('SELECT n, t FROM lim WHERE k = ?', k).toArray()[0]; return !!r && Date.now() - r.t <= janela && r.n >= max; }
  conta(k, janela) {
    const agora = Date.now(), r = this.sql.exec('SELECT n, t FROM lim WHERE k = ?', k).toArray()[0];
    this.sql.exec('INSERT OR REPLACE INTO lim (k, n, t) VALUES (?, ?, ?)', k, !r || agora - r.t > janela ? 1 : r.n + 1, !r || agora - r.t > janela ? agora : r.t);
  }
  novaSessao(uid) {
    const tok = aleat(16);
    return sha(tok).then((h) => {
      this.sql.exec('INSERT INTO sess (tokh, uid, t) VALUES (?, ?, ?)', h, uid, Date.now());
      this.sql.exec('DELETE FROM sess WHERE uid = ? AND tokh NOT IN (SELECT tokh FROM sess WHERE uid = ? ORDER BY t DESC LIMIT 10)', uid, uid); // até 10 aparelhos
      return tok;
    });
  }
  resumo(j) { return { uid: j.uid, nome: j.nome, usuario: j.usuario || null, pr: j.pr, pos: this.pos(j), total: this.total() }; }
  jogador(uid) { return this.sql.exec('SELECT * FROM jog WHERE uid = ?', uid).toArray()[0] || null; }
  async auth(uid, tok) {
    if (!/^[0-9a-f]{16}$/.test(String(uid)) || !/^[0-9a-f]{32}$/.test(String(tok))) return null;
    const j = this.jogador(uid);
    if (!j) return null;
    const h = await sha(tok);
    if (j.tokh === h) return j;
    return this.sql.exec('SELECT 1 FROM sess WHERE tokh = ? AND uid = ?', h, uid).toArray().length ? j : null;
  }
  pos(j) { if (!j.usuario) return 0; return this.sql.exec('SELECT COUNT(*) AS n FROM jog WHERE usuario IS NOT NULL AND (pr > ? OR (pr = ? AND t < ?))', j.pr, j.pr, j.t).one().n + 1; } // convidado não tem posição (0)
  total() { return this.sql.exec('SELECT COUNT(*) AS n FROM jog WHERE usuario IS NOT NULL').one().n; }

  async fetch(req) {
    const path = new URL(req.url).pathname;
    let b; try { b = JSON.parse(await req.text()); } catch { return R({ ok: false, erro: 'json' }, 400); }
    this.ip = (await sha(req.headers.get('x-ip') || 'sem-ip')).slice(0, 16);
    if (path === '/entrar') return this.entrar(b);
    if (path === '/conta') return this.criarConta(b);
    if (path === '/login') return this.login(b);
    if (path === '/sair') return this.sair(b);
    if (path === '/salvar') return this.salvar(b);
    if (path === '/perfil') return this.perfil(b);
    if (path === '/top') return this.top(b);
    if (path === '/bonus') return this.bonus(b);
    if (path === '/interno/resultado') return this.resultado(b);
    if (path === '/interno/quem') { const j = await this.auth(b.uid, b.tok); return j ? R({ ok: true, uid: j.uid, nome: j.nome, pr: j.pr }) : R({ ok: false }, 403); } // usado pelo Chat para saber quem é o jogador
    return R({ ok: false }, 404);
  }

  async entrar(b) {
    const uid = String(b.uid || ''), tok = String(b.tok || '');
    if (!/^[0-9a-f]{16}$/.test(uid) || !/^[0-9a-f]{32}$/.test(tok)) return R({ ok: false, erro: 'id' }, 400);
    const nome = nomeOk(b.nome);
    if (nome.length < 3) return R({ ok: false, erro: 'nome' }, 400);
    let j = this.jogador(uid);
    if (j) {
      if (!(await this.auth(uid, tok))) return R({ ok: false, erro: 'auth' }, 403);
      this.sql.exec('UPDATE jog SET nome = ?, skin = ?, arma = ? WHERE uid = ?', nome, limpa(b.skin) || j.skin, limpa(b.arma) || j.arma, uid);
    } else {
      if (this.limite('n:' + this.ip, 60, 3600000)) return R({ ok: false, erro: 'limite' }, 429);
      this.conta('n:' + this.ip, 3600000);
      const seed = Math.max(0, Math.min(SEED_MAX, Math.floor(+b.seed) || 0));
      this.sql.exec('INSERT INTO jog (uid, tokh, nome, pr, melhor, t, criado, skin, arma) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', uid, await sha(tok), nome, seed, seed, Date.now(), Date.now(), limpa(b.skin), limpa(b.arma));
    }
    j = this.jogador(uid);
    return R({ ok: true, ...this.resumo(j) });
  }

  // cria a conta: se o jogador já era convidado, a conta herda o PR dele
  async criarConta(b) {
    const usuario = String(b.usuario || '').toLowerCase(), senha = String(b.senha || '');
    if (!/^[a-z0-9_]{3,16}$/.test(usuario)) return R({ ok: false, erro: 'usuario' }, 400);
    if (senha.length < 6 || senha.length > 64) return R({ ok: false, erro: 'senha' }, 400);
    let nome = nomeOk(b.nome); if (nome.length < 3) nome = usuario;
    if (this.limite('c:' + this.ip, 5, 3600000)) return R({ ok: false, erro: 'limite' }, 429);
    if (this.sql.exec('SELECT 1 FROM jog WHERE usuario = ?', usuario).toArray().length) return R({ ok: false, erro: 'ocupado' }, 409);
    const salt = aleat(16), senhah = await hashSenha(senha, salt);
    const nuvem = this.limpaSave(b.save);
    this.conta('c:' + this.ip, 3600000);
    const convidado = await this.auth(b.uid, b.tok);
    let uid, tok;
    if (convidado && !convidado.usuario) {
      uid = convidado.uid; tok = String(b.tok);
      const h = await sha(tok);
      this.sql.exec('UPDATE jog SET usuario = ?, salt = ?, senhah = ?, nome = ?, tokh = ?, nuvem = ? WHERE uid = ?', usuario, salt, senhah, nome, aleat(16), nuvem, uid);
      this.sql.exec('INSERT OR REPLACE INTO sess (tokh, uid, t) VALUES (?, ?, ?)', h, uid, Date.now());
    } else {
      uid = aleat(8);
      const seed = Math.max(0, Math.min(SEED_MAX, Math.floor(+b.seed) || 0));
      this.sql.exec('INSERT INTO jog (uid, tokh, nome, pr, melhor, t, criado, usuario, salt, senhah, nuvem) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', uid, aleat(16), nome, seed, seed, Date.now(), Date.now(), usuario, salt, senhah, nuvem);
      tok = await this.novaSessao(uid);
    }
    return R({ ok: true, tok, ...this.resumo(this.jogador(uid)) });
  }

  async login(b) {
    const usuario = String(b.usuario || '').toLowerCase(), senha = String(b.senha || '');
    if (!/^[a-z0-9_]{3,16}$/.test(usuario) || senha.length < 1 || senha.length > 64) return R({ ok: false, erro: 'credenciais' }, 400);
    if (this.limite('l:' + usuario, 5, 600000) || this.limite('li:' + this.ip, 20, 600000)) return R({ ok: false, erro: 'limite' }, 429);
    const j = this.sql.exec('SELECT * FROM jog WHERE usuario = ?', usuario).toArray()[0];
    const certo = j ? igual(await hashSenha(senha, j.salt), j.senhah) : (await hashSenha(senha, '00'.repeat(16)), false); // gasta o mesmo tempo
    if (!certo) { this.conta('l:' + usuario, 600000); this.conta('li:' + this.ip, 600000); return R({ ok: false, erro: 'credenciais' }, 403); }
    this.sql.exec('DELETE FROM lim WHERE k = ?', 'l:' + usuario);
    const velho = await this.auth(b.uid, b.tok); // convidado deste aparelho sem nenhuma partida some, para não sobrar fantasma no ranking
    if (velho && !velho.usuario && velho.uid !== j.uid && velho.jogos === 0) { this.sql.exec('DELETE FROM jog WHERE uid = ?', velho.uid); this.sql.exec('DELETE FROM sess WHERE uid = ?', velho.uid); }
    const tok = await this.novaSessao(j.uid);
    let nuvem = null; try { nuvem = j.nuvem ? JSON.parse(j.nuvem) : null; } catch {}
    this.sql.exec('DELETE FROM sess WHERE t < ?', Date.now() - 60 * 86400000);
    return R({ ok: true, tok, nuvem, ...this.resumo(j) });
  }

  async sair(b) {
    const j = await this.auth(b.uid, b.tok);
    if (!j) return R({ ok: true });
    this.sql.exec('DELETE FROM sess WHERE tokh = ?', await sha(String(b.tok)));
    return R({ ok: true });
  }

  limpaSave(v) {
    let o = v; if (typeof v === 'string') { try { o = JSON.parse(v); } catch { return null; } }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    const out = {}; for (const k of SAVE_KEYS) if (k in o) out[k] = o[k];
    const t = JSON.stringify(out);
    return t.length <= 6000 ? t : null;
  }
  // progresso (moedas, skins, armas...) guardado na conta, para entrar em outro aparelho
  async salvar(b) {
    const j = await this.auth(b.uid, b.tok);
    if (!j) return R({ ok: false, erro: 'auth' }, 403);
    if (!j.usuario) return R({ ok: false, erro: 'convidado' }, 403);
    const t = this.limpaSave(b.save);
    if (!t) return R({ ok: false, erro: 'save' }, 400);
    const o = JSON.parse(t);
    this.sql.exec('UPDATE jog SET nuvem = ?, skin = ?, arma = ? WHERE uid = ?', t, limpa(o.skin) || j.skin, limpa(o.espada) || j.arma, j.uid);
    return R({ ok: true });
  }

  // perfil público de qualquer jogador (alvo) ou o seu
  async perfil(b) {
    const eu = await this.auth(b.uid, b.tok);
    if (!eu) return R({ ok: false, erro: 'auth' }, 403);
    const alvo = String(b.alvo || eu.uid);
    if (!/^[0-9a-f]{16}$/.test(alvo)) return R({ ok: false, erro: 'id' }, 400);
    const j = this.jogador(alvo);
    if (!j) return R({ ok: false, erro: 'nao_existe' }, 404);
    return R({ ok: true, eu: j.uid === eu.uid, uid: j.uid, nome: j.nome, usuario: j.uid === eu.uid ? j.usuario : null, conta: !!j.usuario, pr: j.pr, melhor: Math.max(j.melhor, j.pr), jogos: j.jogos, vit: j.vit, criado: j.criado, skin: j.skin, arma: j.arma, pos: this.pos(j), total: this.total() });
  }

  async top(b) {
    const j = await this.auth(b.uid, b.tok);
    if (!j) return R({ ok: false, erro: 'auth' }, 403);
    const lista = this.sql.exec('SELECT uid, nome AS n, pr FROM jog WHERE usuario IS NOT NULL ORDER BY pr DESC, t ASC LIMIT 50').toArray();
    return R({ ok: true, lista, pr: j.pr, pos: this.pos(j), total: this.total() });
  }

  // chamado só pelas salas (Room / Sala 2v2), nunca por um jogador
  async resultado(b) {
    const modo = b.modo === 2 ? 2 : 1;
    const partida = String(b.partida || '').slice(0, 40);
    if (!partida || !Array.isArray(b.jog)) return R({ ok: false }, 400);
    const agora = Date.now();
    const ok = [];
    for (const p of b.jog.slice(0, 4)) { const j = await this.auth(p.uid, p.tok); if (j) ok.push({ j, win: !!p.win }); }
    let anul = b.anular ? String(b.anular).slice(0, 20) : null;
    if (!anul && modo === 1 && ok.length === 2) { // contra boost: o mesmo par jogando sem parar não vale PR
      const [a, c] = [ok[0].j.uid, ok[1].j.uid].sort();
      const n = this.sql.exec('SELECT COUNT(*) AS n FROM par WHERE a = ? AND b = ? AND t > ?', a, c, agora - 3600000).one().n;
      if (n >= PAR_MAX) anul = 'repetida'; else this.sql.exec('INSERT INTO par (a, b, t) VALUES (?, ?, ?)', a, c, agora);
      this.sql.exec('DELETE FROM par WHERE t < ?', agora - 86400000);
    }
    for (const { j, win } of ok) {
      if (this.sql.exec('SELECT 1 FROM bil WHERE partida = ? AND uid = ?', partida, j.uid).toArray().length) continue; // já contada
      const base = anul ? 0 : win ? (modo === 2 ? 35 : 30) : -10;
      const depois = anul ? j.pr : Math.max(j.pr + base, piso(j.pr));
      this.sql.exec('INSERT INTO bil (partida, uid, win, antes, base, depois, anul, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', partida, j.uid, win ? 1 : 0, j.pr, base, depois, anul, agora);
      if (!anul) this.sql.exec('UPDATE jog SET pr = ?, melhor = MAX(melhor, ?), jogos = jogos + 1, vit = vit + ?, t = ? WHERE uid = ?', depois, depois, win ? 1 : 0, agora, j.uid);
    }
    this.sql.exec('DELETE FROM bil WHERE t < ?', agora - 86400000);
    return R({ ok: true });
  }

  // o jogador busca o resultado da partida; o bônus de desempenho (0 a 20) vem dele, o resto é do servidor
  async bonus(b) {
    const j = await this.auth(b.uid, b.tok);
    if (!j) return R({ ok: false, erro: 'auth' }, 403);
    const partida = String(b.partida || '').slice(0, 40);
    const t = this.sql.exec('SELECT * FROM bil WHERE partida = ? AND uid = ?', partida, j.uid).toArray()[0];
    if (!t) return R({ ok: false, pendente: true });
    let bon = t.bon;
    if (!t.usado) {
      bon = t.anul ? 0 : Math.max(0, Math.min(20, Math.floor(+b.bonus) || 0));
      if (bon) {
        const final = Math.max(t.antes + t.base + bon, piso(t.antes));
        this.sql.exec('UPDATE jog SET pr = pr + ?, melhor = MAX(melhor, pr + ?), t = ? WHERE uid = ?', final - t.depois, final - t.depois, Date.now(), j.uid);
      }
      this.sql.exec('UPDATE bil SET usado = 1, bon = ? WHERE partida = ? AND uid = ?', bon, partida, j.uid);
    }
    const a = this.jogador(j.uid);
    return R({ ok: true, antes: t.antes, base: t.base, bon, pr: a.pr, win: !!t.win, anul: t.anul, pos: this.pos(a), total: this.total() });
  }
}
