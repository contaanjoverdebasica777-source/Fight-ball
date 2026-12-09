// Rebate Pixel - servidor online (Cloudflare Worker + Durable Objects)
// /ws/queue      -> Lobby (fila de busca de partida)
// /ws/room/<id>  -> Room (sala de uma partida, repassa mensagens entre os 2 jogadores)
// qualquer outra rota -> o proprio jogo (index.html)
import page from './index.html';

const J = (o) => JSON.stringify(o);

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/ws/queue') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('use WebSocket', { status: 426 });
      return env.LOBBY.get(env.LOBBY.idFromName('global'), { locationHint: 'sam' }).fetch(req);
    }
    if (u.pathname.startsWith('/ws/room/')) {
      const id = u.pathname.split('/')[3] || '';
      if (!/^[0-9a-f-]{36}$/.test(id)) return new Response('sala invalida', { status: 400 });
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('use WebSocket', { status: 426 });
      return env.ROOM.get(env.ROOM.idFromName(id), { locationHint: 'sam' }).fetch(req);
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
      outro.send(J({ t: 'match', room, role: 0 })); // role 0 = host (esquerda, azul)
      srv.send(J({ t: 'match', room, role: 1 }));   // role 1 = convidado (direita, vermelho)
    } else {
      this.fila.push(srv);
      srv.send(J({ t: 'wait', n: this.fila.length }));
    }
    srv.addEventListener('message', (ev) => {
      if (String(ev.data).length < 200 && String(ev.data).includes('ping')) { try { srv.send(J({ t: 'pong', n: this.fila.length })); } catch {} }
    });
    const sai = () => { this.fila = this.fila.filter((w) => w !== srv); };
    srv.addEventListener('close', sai);
    srv.addEventListener('error', sai);
    return new Response(null, { status: 101, webSocket: cli });
  }
}

// ---------- sala: repassa tudo de um jogador para o outro ----------
export class Room {
  constructor() { this.s = [null, null]; this.hi = [null, null]; this.iniciou = false; }
  async fetch(req) {
    const role = new URL(req.url).searchParams.get('role') === '1' ? 1 : 0;
    const [cli, srv] = Object.values(new WebSocketPair());
    srv.accept();
    const velho = this.s[role];
    this.s[role] = srv;
    if (velho) { try { velho.close(1000, 'substituido'); } catch {} }
    srv.addEventListener('message', (ev) => {
      const txt = String(ev.data);
      if (txt.length > 16000) return;
      let m; try { m = JSON.parse(txt); } catch { return; }
      if (m.t === 'ping') return;
      if (m.t === 'hi') {
        this.hi[role] = { skin: String(m.skin || '').slice(0, 30), arma: String(m.arma || '').slice(0, 30) };
        this.tentaIniciar();
        return;
      }
      const o = this.s[1 - role];
      if (o && o.readyState === 1) { try { o.send(txt); } catch {} }
    });
    const sai = () => {
      if (this.s[role] !== srv) return;
      this.s[role] = null;
      const o = this.s[1 - role];
      if (o && o.readyState === 1) { try { o.send(J({ t: 'sai' })); } catch {} }
    };
    srv.addEventListener('close', sai);
    srv.addEventListener('error', sai);
    return new Response(null, { status: 101, webSocket: cli });
  }
  tentaIniciar() {
    if (this.iniciou) return;
    const [a, b] = this.s;
    if (!a || !b || !this.hi[0] || !this.hi[1]) return;
    this.iniciou = true;
    a.send(J({ t: 'go', op: this.hi[1] }));
    b.send(J({ t: 'go', op: this.hi[0] }));
  }
}
