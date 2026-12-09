// Fight Ball - servidor do 2 contra 2 (Cloudflare Worker + Durable Objects)
// Worker SEPARADO do 1 contra 1: nada aqui altera o servidor atual.
// Regra de repasse (sem ler nem converter nada, para não gerar delay):
//   - mensagem do host (papel 0) -> vai para os 3 convidados
//   - mensagem de convidado      -> vai só para o host
// Papéis: 0 e 2 = time azul, 1 e 3 = time vermelho.

const limpa = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 24);

export class Fila {
  constructor(state, env) {
    this.fila = [];
  }

  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('ws', { status: 426 });
    const u = new URL(req.url);
    const [cli, srv] = Object.values(new WebSocketPair());
    srv.accept();
    const ent = { ws: srv, skin: limpa(u.searchParams.get('skin')), arma: limpa(u.searchParams.get('arma')), nome: String(u.searchParams.get('nome') || '').slice(0, 20), pr: Math.max(0, Math.min(99999, (u.searchParams.get('pr') | 0))) };
    this.fila.push(ent);
    const sair = () => {
      const antes = this.fila.length;
      this.fila = this.fila.filter((x) => x !== ent);
      if (this.fila.length !== antes) this.avisar();
    };
    srv.addEventListener('message', (e) => {
      if (typeof e.data === 'string' && e.data.length < 20 && e.data.includes('ping')) {
        try { srv.send('{"t":"pong","n":' + this.fila.length + '}'); } catch (x) {}
      }
    });
    srv.addEventListener('close', sair);
    srv.addEventListener('error', sair);
    this.tentar();
    return new Response(null, { status: 101, webSocket: cli });
  }

  tentar() {
    this.fila = this.fila.filter((x) => x.ws.readyState === 1);
    while (this.fila.length >= 4) {
      const g = this.fila.splice(0, 4);
      const room = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      const ops = g.map((x) => ({ skin: x.skin, arma: x.arma, nome: x.nome, pr: x.pr }));
      g.forEach((x, role) => {
        try { x.ws.send(JSON.stringify({ t: 'match', room, role, ops })); } catch (e) {}
      });
    }
    this.avisar();
  }

  avisar() {
    const m = '{"t":"wait","n":' + this.fila.length + '}';
    for (const x of this.fila) { try { x.ws.send(m); } catch (e) {} }
  }
}

export class Sala {
  constructor(state, env) {
    this.s = [null, null, null, null];
    this.iniciou = false;
  }

  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('ws', { status: 426 });
    const role = parseInt(new URL(req.url).searchParams.get('role'), 10);
    if (!(role >= 0 && role < 4)) return new Response('papel invalido', { status: 400 });
    const [cli, srv] = Object.values(new WebSocketPair());
    srv.accept();
    const velho = this.s[role];
    this.s[role] = srv;
    if (velho) { try { velho.close(); } catch (e) {} }

    srv.addEventListener('message', (e) => this.repassa(role, e.data));
    const sair = () => {
      if (this.s[role] !== srv) return;
      this.s[role] = null;
      const m = '{"t":"sai","r":' + role + '}';
      for (const w of this.s) { try { w && w.send(m); } catch (x) {} }
      if (role === 0) for (const w of this.s) { try { w && w.close(); } catch (x) {} }
    };
    srv.addEventListener('close', sair);
    srv.addEventListener('error', sair);

    if (!this.iniciou && this.s.every(Boolean)) {
      this.iniciou = true;
      for (const w of this.s) { try { w.send('{"t":"go"}'); } catch (e) {} }
    }
    return new Response(null, { status: 101, webSocket: cli });
  }

  repassa(role, d) {
    if (typeof d === 'string' && d.length < 20 && d.includes('ping')) return; // keepalive
    if (role === 0) {
      for (let i = 1; i < 4; i++) {
        const w = this.s[i];
        if (w && w.readyState === 1) { try { w.send(d); } catch (e) {} }
      }
    } else {
      const h = this.s[0];
      if (h && h.readyState === 1) { try { h.send(d); } catch (e) {} }
    }
  }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/ws/queue') return env.FILA.get(env.FILA.idFromName('global')).fetch(req);
    const m = u.pathname.match(/^\/ws\/room\/([\w-]{1,40})$/);
    if (m) return env.SALA.get(env.SALA.idFromName(m[1])).fetch(req);
    return new Response('Fight Ball 2v2 ok');
  },
};
