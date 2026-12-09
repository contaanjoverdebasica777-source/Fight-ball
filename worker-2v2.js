// Rebate Pixel - servidor 2 contra 2 (Cloudflare Worker + Durable Objects)
// Protocolo em JSON (é o que o cliente usa no modo 2v2).
// /ws/queue?skin&arma&nome&pr -> Fila (junta 4 jogadores e manda os 4 para uma sala)
// /ws/room/<id>?role=0..3     -> Sala (repassa mensagens entre os 4; role 0 = host)
// Equipes: roles 0 e 2 (azul) contra 1 e 3 (vermelho)  ->  equipe = role % 2
// O PR é gravado no ranking do servidor 1v1 (binding RANK, ver wrangler-2v2.toml).
// qualquer outra rota -> o proprio jogo (index.html)
import page from './index.html';

const J = (o) => JSON.stringify(o);
const MIN_MS = 20000; // partida mais curta que isso não vale PR
const JOGADORES = 4;
const rankStub = (env) => (env.RANK ? env.RANK.get(env.RANK.idFromName('global')) : null);
const limpa = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 30);
const nomeOk = (n) => String(n || '').replace(/[^\p{L}\p{N} _.-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 20);

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/ws/queue') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('use WebSocket', { status: 426 });
      return env.FILA.get(env.FILA.idFromName('global'), { locationHint: 'sam' }).fetch(req);
    }
    if (u.pathname.startsWith('/ws/room/')) {
      const id = u.pathname.split('/')[3] || '';
      if (!/^[0-9a-f-]{36}$/.test(id)) return new Response('sala invalida', { status: 400 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('use WebSocket', { status: 426 });
      return env.SALA.get(env.SALA.idFromName(id), { locationHint: 'sam' }).fetch(req);
    }
    if (u.pathname === '/api/health') return new Response(J({ ok: true }), { headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/' || u.pathname === '/index.html') return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' } });
    return new Response('nao encontrado', { status: 404 });
  },
};

// ---------- fila: junta 4 jogadores e manda os 4 para uma sala ----------
export class Fila {
  constructor() { this.fila = []; } // cada item: { ws, info: { skin, arma, nome, pr } }
  async fetch(req) {
    const q = new URL(req.url).searchParams;
    const info = {
      skin: limpa(q.get('skin')),
      arma: limpa(q.get('arma')),
      nome: nomeOk(q.get('nome')) || 'Jogador',
      pr: Math.max(0, Math.min(99999, parseInt(q.get('pr'), 10) || 0)),
    };
    const [cli, srv] = Object.values(new WebSocketPair());
    srv.accept();
    const item = { ws: srv, info };
    this.fila.push(item);
    srv.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string' && ev.data.length < 200 && ev.data.includes('ping')) { try { srv.send(J({ t: 'pong', n: this.fila.length })); } catch {} }
    });
    const sai = () => {
      const antes = this.fila.length;
      this.fila = this.fila.filter((x) => x !== item);
      if (this.fila.length !== antes) this.avisa();
    };
    srv.addEventListener('close', sai);
    srv.addEventListener('error', sai);
    this.junta();
    return new Response(null, { status: 101, webSocket: cli });
  }
  // diz a quem está esperando quantos jogadores já há na fila (o cliente mostra "n/4")
  avisa() {
    const m = J({ t: 'wait', n: this.fila.length });
    for (const x of this.fila) { try { x.ws.send(m); } catch {} }
  }
  junta() {
    this.fila = this.fila.filter((x) => x.ws.readyState === 1);
    if (this.fila.length >= JOGADORES) {
      const g = this.fila.splice(0, JOGADORES); // os 4 mais antigos; o 1º da fila vira host (role 0)
      const room = crypto.randomUUID();
      const ops = g.map((x) => x.info); // ops[role] = dados do jogador daquele role (o cliente usa na tela de versus)
      g.forEach((x, role) => { try { x.ws.send(J({ t: 'match', room, role, ops })); } catch {} });
    }
    this.avisa();
  }
}

// ---------- sala: começa quando os 4 entram e repassa as mensagens ----------
export class Sala {
  constructor(ctx, env) {
    this.env = env; this.room = '';
    this.s = [null, null, null, null];   // websocket de cada role
    this.id = [null, null, null, null];  // { uid, tok } de cada role (para gravar o PR)
    this.res = [null, null, null, null]; // equipe vencedora vista por cada jogador
    this.iniciou = false; this.t0 = 0; this.fim = false; this.timer = null;
  }
  async fetch(req) {
    const url = new URL(req.url);
    const role = parseInt(url.searchParams.get('role'), 10);
    if (!(role >= 0 && role < JOGADORES)) return new Response('role invalido', { status: 400 });
    this.room = url.pathname.split('/')[3] || this.room;
    const uid = url.searchParams.get('uid') || '', tok = url.searchParams.get('tok') || '';
    if (/^[0-9a-f]{16}$/.test(uid) && /^[0-9a-f]{32}$/.test(tok)) this.id[role] = { uid, tok };
    const [cli, srv] = Object.values(new WebSocketPair());
    srv.accept();
    const velho = this.s[role];
    this.s[role] = srv;
    if (velho) { try { velho.close(1000, 'substituido'); } catch {} }
    srv.addEventListener('message', (ev) => this.msg(role, srv, ev.data));
    const sai = () => {
      if (this.s[role] !== srv) return;
      this.s[role] = null;
      this.para((r) => r !== role, J({ t: 'sai', r: role })); // o cliente usa r para saber quem saiu (host põe um bot no lugar)
    };
    srv.addEventListener('close', sai);
    srv.addEventListener('error', sai);
    this.tentaIniciar();
    return new Response(null, { status: 101, webSocket: cli });
  }
  // manda txt para todos os roles em que filtro(r) for verdadeiro e o socket estiver aberto
  para(filtro, txt) {
    for (let r = 0; r < JOGADORES; r++) {
      const w = this.s[r];
      if (filtro(r) && w && w.readyState === 1) { try { w.send(txt); } catch {} }
    }
  }
  // o 2v2 não manda "hi" (os dados de cada jogador já foram dados na fila); basta os 4 estarem conectados
  tentaIniciar() {
    if (this.iniciou) return;
    if (!this.s.every((w) => w && w.readyState === 1)) return;
    this.iniciou = true; this.t0 = Date.now();
    this.para(() => true, J({ t: 'go' }));
  }
  msg(role, srv, data) {
    if (this.s[role] !== srv || typeof data !== 'string' || data.length > 16000) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m.t !== 'string' || m.t === 'ping' || m.t === 'sq' || m.t === 'hi') return;
    if (m.t === 'res') { this.res[role] = m.v === 1 ? 1 : 0; this.agenda(); return; } // equipe vencedora vista por este jogador (não vai para os outros)
    if (role === 0) { // host -> convidados
      if (m.t === 'rtc') { const k = m.to | 0; if (k >= 1 && k < JOGADORES) this.para((r) => r === k, data); } // sinal WebRTC só para o convidado certo
      else if (m.t === 'po') { const k = m.r | 0; if (k >= 1 && k < JOGADORES) this.para((r) => r === k, data); } // resposta de ping só para quem pingou
      else this.para((r) => r !== 0, data); // estado (s), fim...: todos os convidados
    } else {
      this.para((r) => r === 0, data); // convidado -> só o host (teclas, ping, sinal WebRTC)
    }
  }

  // os jogadores contam qual equipe ganhou; se concordam (ou só um chegou a contar), vale PR
  agenda() {
    if (this.fim) return;
    if (this.res.every((x) => x !== null)) return this.resolver();
    if (!this.timer) this.timer = setTimeout(() => this.resolver(), 5000);
  }
  async resolver() {
    if (this.fim) return;
    this.fim = true; clearTimeout(this.timer);
    const rs = this.res.filter((x) => x !== null);
    if (!this.iniciou || !rs.length) return;
    let anular = null;
    if (Date.now() - this.t0 < MIN_MS) anular = 'curta';
    else if (rs.some((x) => x !== rs[0])) anular = 'discordou';
    const v = rs[0]; // equipe vencedora (0 = azul: roles 0 e 2; 1 = vermelha: roles 1 e 3)
    const jog = [];
    for (let r = 0; r < JOGADORES; r++) {
      const p = this.id[r]; if (!p) continue;
      const saiu = this.res[r] === null && !(this.s[r] && this.s[r].readyState === 1); // quem some antes do fim perde
      jog.push({ uid: p.uid, tok: p.tok, win: saiu ? false : r % 2 === v });
    }
    const rk = rankStub(this.env);
    if (!rk) return;
    try { await rk.fetch('https://rank/interno/resultado', { method: 'POST', body: J({ partida: this.room, modo: 2, anular, jog }) }); } catch {}
  }
}
