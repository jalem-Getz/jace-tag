// ============================================================================
// Jace Tag — Cloudflare Worker + Durable Object
//   • The Worker serves the game page (static assets) and upgrades /ws requests.
//   • Each room code maps to ONE GameRoom Durable Object that holds the
//     authoritative game state and broadcasts snapshots over WebSockets.
// ============================================================================

const WORLD = { w: 1600, h: 1000 };
const TICK_MS = 50;                 // 20 ticks per second
const DT = TICK_MS / 1000;
const PLAYER_R = 26;
const BASE_SPEED = 270;             // world units per second
const TAG_DIST = PLAYER_R * 2;      // how close to tag
const UNFREEZE_DIST = PLAYER_R * 2.2;
const PICKUP_DIST = PLAYER_R + 18;
const TAGBACK_MS = 1500;            // no instant tag-backs (classic)
const MAX_PLAYERS = 8;

// Static arena obstacles (world space). Sent to clients so the server stays
// the single source of truth for the layout.
const OBSTACLES = [
  { x: 360, y: 290, w: 170, h: 150 },
  { x: 1070, y: 290, w: 170, h: 150 },
  { x: 715, y: 420, w: 170, h: 160 },
  { x: 360, y: 640, w: 170, h: 150 },
  { x: 1070, y: 640, w: 170, h: 150 },
  { x: 170, y: 110, w: 150, h: 60 },
  { x: 1280, y: 830, w: 150, h: 60 },
];

const POWERUP_DUR = { boost: 3500, ghost: 4500, shield: 5000 };
const POWERUP_RESPAWN_MS = 6000;
const SPAWN_POINTS = [
  { x: 200, y: 500 }, { x: 1400, y: 500 }, { x: 800, y: 150 }, { x: 800, y: 850 },
  { x: 300, y: 200 }, { x: 1300, y: 200 }, { x: 300, y: 800 }, { x: 1300, y: 800 },
  { x: 800, y: 500 },
];

function randCode() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
  let s = '';
  for (let i = 0; i < 4; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
}
function pickType() {
  const t = ['boost', 'ghost', 'shield'];
  return t[Math.floor(Math.random() * t.length)];
}
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// ----------------------------------------------------------------------------
// Worker
// ----------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/new') {
      return Response.json({ code: randCode() });
    }

    if (url.pathname === '/ws') {
      const room = (url.searchParams.get('room') || '').toUpperCase();
      if (!/^[A-Z0-9]{4}$/.test(room)) return new Response('bad room code', { status: 400 });
      const id = env.ROOM.idFromName(room);
      return env.ROOM.get(id).fetch(request);
    }

    // Everything else: static assets (the game page).
    return env.ASSETS.fetch(request);
  },
};

// ----------------------------------------------------------------------------
// GameRoom Durable Object
// ----------------------------------------------------------------------------
export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.players = new Map();   // id -> player object
    this.sockets = new Map();   // id -> WebSocket
    this.state = 'lobby';       // 'lobby' | 'playing' | 'ended'
    this.mode = 'classic';      // 'classic' | 'freeze' | 'zombie'
    this.roundMs = 120000;
    this.timeLeft = 0;
    this.hostId = null;
    this.code = '';
    this.loop = null;
    this.powerups = [];
    this.results = null;
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
    const url = new URL(request.url);
    this.code = (url.searchParams.get('room') || '').toUpperCase();

    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    server.accept();

    const id = crypto.randomUUID();
    this.sockets.set(id, server);

    server.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      this.onMessage(id, msg);
    });
    const bye = () => this.onClose(id);
    server.addEventListener('close', bye);
    server.addEventListener('error', bye);

    // Tell the new socket who it is + the static world layout.
    this.sendTo(id, { t: 'welcome', id, world: WORLD, obstacles: OBSTACLES, dur: POWERUP_DUR });

    return new Response(null, { status: 101, webSocket: client });
  }

  onMessage(id, msg) {
    switch (msg.t) {
      case 'join': {
        if (this.state !== 'lobby') { this.sendTo(id, { t: 'inprogress' }); return; }
        if (this.players.size >= MAX_PLAYERS && !this.players.has(id)) {
          this.sendTo(id, { t: 'full' });
          return;
        }
        const name = String(msg.name || 'Player').slice(0, 12) || 'Player';
        const color = /^#[0-9a-fA-F]{6}$/.test(msg.color || '') ? msg.color : '#e74c3c';
        const avatar = clamp(parseInt(msg.avatar, 10) || 0, 0, 4);
        const p = this.players.get(id) || this.freshPlayer(id);
        p.name = name; p.color = color; p.avatar = avatar;
        this.players.set(id, p);
        if (!this.hostId) this.hostId = id;
        this.broadcastLobby();
        break;
      }
      case 'input': {
        const p = this.players.get(id); if (!p) return;
        let dx = +msg.dx || 0, dy = +msg.dy || 0;
        const m = Math.hypot(dx, dy);
        if (m > 1) { dx /= m; dy /= m; }
        p.in = { dx, dy };
        break;
      }
      case 'start': {
        if (id !== this.hostId || this.state === 'playing') return;
        if (this.players.size < 2) { this.sendTo(id, { t: 'needplayers' }); return; }
        this.mode = ['classic', 'freeze', 'zombie'].includes(msg.mode) ? msg.mode : 'classic';
        this.roundMs = clamp(parseInt(msg.roundMs, 10) || 120000, 30000, 300000);
        this.startGame();
        break;
      }
      case 'rematch': {
        if (id !== this.hostId) return;
        this.toLobby();
        break;
      }
    }
  }

  onClose(id) {
    this.sockets.delete(id);
    this.players.delete(id);
    if (this.hostId === id) this.hostId = this.players.keys().next().value || null;

    if (this.players.size === 0) {
      this.stopLoop();
      this.state = 'lobby';
      return;
    }
    if (this.state === 'lobby' || this.state === 'ended') this.broadcastLobby();
  }

  freshPlayer(id) {
    return {
      id, name: 'Player', color: '#e74c3c', avatar: 0,
      x: WORLD.w / 2, y: WORLD.h / 2, in: { dx: 0, dy: 0 },
      isIt: false, role: 'runner', frozen: false,
      fx: { boost: 0, ghost: 0, shield: 0 },
      lockWith: null, lockUntil: 0,
      itMs: 0, aliveMs: 0, freezes: 0,
    };
  }

  // ---- game lifecycle ----
  startGame() {
    const list = [...this.players.values()];
    // spawn spread around the arena
    list.forEach((p, i) => {
      const a = (i / list.length) * Math.PI * 2;
      p.x = WORLD.w / 2 + Math.cos(a) * 360;
      p.y = WORLD.h / 2 + Math.sin(a) * 240;
      p.in = { dx: 0, dy: 0 };
      p.isIt = false; p.role = 'runner'; p.frozen = false;
      p.fx = { boost: 0, ghost: 0, shield: 0 };
      p.lockWith = null; p.lockUntil = 0;
      p.itMs = 0; p.aliveMs = 0; p.freezes = 0;
    });

    if (this.mode === 'classic') {
      list[Math.floor(Math.random() * list.length)].isIt = true;
    } else if (this.mode === 'zombie') {
      list[Math.floor(Math.random() * list.length)].isIt = true; // patient zero
    } else if (this.mode === 'freeze') {
      const taggers = Math.max(1, Math.floor(list.length / 4));
      const idx = new Set();
      while (idx.size < taggers) idx.add(Math.floor(Math.random() * list.length));
      list.forEach((p, i) => { if (idx.has(i)) { p.role = 'tagger'; p.isIt = true; } });
    }

    // powerups
    this.powerups = SPAWN_POINTS.map((s, i) => ({
      id: i, x: s.x, y: s.y, type: pickType(), active: true, respawnAt: 0,
    }));

    this.state = 'playing';
    this.timeLeft = this.roundMs;
    this.results = null;
    this.broadcast({ t: 'go', mode: this.mode });
    this.startLoop();
  }

  startLoop() {
    this.stopLoop();
    this.loop = setInterval(() => this.tick(), TICK_MS);
  }
  stopLoop() {
    if (this.loop) { clearInterval(this.loop); this.loop = null; }
  }

  tick() {
    if (this.state !== 'playing') return;
    const now = Date.now();
    this.timeLeft -= TICK_MS;

    const list = [...this.players.values()];

    // move + collide
    for (const p of list) {
      const speed = BASE_SPEED * (p.fx.boost > now ? 1.65 : 1);
      if (!p.frozen) {
        p.x += p.in.dx * speed * DT;
        p.y += p.in.dy * speed * DT;
      }
      p.x = clamp(p.x, PLAYER_R, WORLD.w - PLAYER_R);
      p.y = clamp(p.y, PLAYER_R, WORLD.h - PLAYER_R);
      this.resolveObstacles(p);
    }

    // powerup pickups + respawns
    for (const pu of this.powerups) {
      if (pu.active) {
        for (const p of list) {
          if (p.frozen) continue;
          if (Math.hypot(p.x - pu.x, p.y - pu.y) < PICKUP_DIST) {
            p.fx[pu.type] = now + POWERUP_DUR[pu.type];
            pu.active = false; pu.respawnAt = now + POWERUP_RESPAWN_MS;
            break;
          }
        }
      } else if (now >= pu.respawnAt) {
        pu.active = true; pu.type = pickType();
      }
    }

    // tagging
    const immune = (p) => p.fx.shield > now;
    if (this.mode === 'classic') {
      const its = list.filter(p => p.isIt);
      for (const it of its) {
        for (const t of list) {
          if (t === it || t.isIt || immune(t)) continue;
          if (it.lockWith === t.id && now < it.lockUntil) continue;
          if (Math.hypot(it.x - t.x, it.y - t.y) < TAG_DIST) {
            it.isIt = false; t.isIt = true;
            it.lockWith = t.id; it.lockUntil = now + TAGBACK_MS;
            t.lockWith = it.id; t.lockUntil = now + TAGBACK_MS;
            this.broadcast({ t: 'tag', who: t.name });
            break;
          }
        }
      }
    } else if (this.mode === 'zombie') {
      const zombies = list.filter(p => p.isIt);
      for (const z of zombies) {
        for (const t of list) {
          if (t.isIt || immune(t)) continue;
          if (Math.hypot(z.x - t.x, z.y - t.y) < TAG_DIST) {
            t.isIt = true;
            this.broadcast({ t: 'tag', who: t.name, zombie: true });
          }
        }
      }
    } else if (this.mode === 'freeze') {
      const taggers = list.filter(p => p.role === 'tagger');
      for (const tg of taggers) {
        for (const r of list) {
          if (r.role === 'tagger' || r.frozen || immune(r)) continue;
          if (Math.hypot(tg.x - r.x, tg.y - r.y) < TAG_DIST) {
            r.frozen = true; tg.freezes++;
            this.broadcast({ t: 'tag', who: r.name, freeze: true });
          }
        }
      }
      // runners free their frozen friends
      for (const f of list) {
        if (!f.frozen) continue;
        for (const r of list) {
          if (r.role === 'tagger' || r.frozen || r === f) continue;
          if (Math.hypot(r.x - f.x, r.y - f.y) < UNFREEZE_DIST) { f.frozen = false; break; }
        }
      }
    }

    // scoring
    for (const p of list) {
      if (this.mode === 'classic') { if (p.isIt) p.itMs += TICK_MS; }
      else if (this.mode === 'zombie') { if (!p.isIt) p.aliveMs += TICK_MS; }
      else if (this.mode === 'freeze') { if (p.role === 'runner' && !p.frozen) p.aliveMs += TICK_MS; }
    }

    // win conditions
    let over = this.timeLeft <= 0;
    if (this.mode === 'zombie' && list.every(p => p.isIt)) over = true;
    if (this.mode === 'freeze' && list.filter(p => p.role === 'runner').every(p => p.frozen)
        && list.some(p => p.role === 'runner')) over = true;
    if (over) { this.endGame(); return; }

    this.broadcastState();
  }

  resolveObstacles(p) {
    for (const o of OBSTACLES) {
      const nx = clamp(p.x, o.x, o.x + o.w);
      const ny = clamp(p.y, o.y, o.y + o.h);
      const dx = p.x - nx, dy = p.y - ny;
      const d2 = dx * dx + dy * dy;
      if (d2 < PLAYER_R * PLAYER_R) {
        const d = Math.sqrt(d2) || 0.0001;
        const push = PLAYER_R - d;
        if (d2 === 0) {
          // center inside rect: push out the nearest edge
          const left = p.x - o.x, right = o.x + o.w - p.x;
          const top = p.y - o.y, bot = o.y + o.h - p.y;
          const m = Math.min(left, right, top, bot);
          if (m === left) p.x = o.x - PLAYER_R;
          else if (m === right) p.x = o.x + o.w + PLAYER_R;
          else if (m === top) p.y = o.y - PLAYER_R;
          else p.y = o.y + o.h + PLAYER_R;
        } else {
          p.x += (dx / d) * push;
          p.y += (dy / d) * push;
        }
      }
    }
  }

  endGame() {
    this.stopLoop();
    this.state = 'ended';
    const list = [...this.players.values()];
    let rows;

    if (this.mode === 'classic') {
      rows = list.map(p => ({ p, score: -p.itMs, stat: 'IT for ' + (p.itMs / 1000).toFixed(0) + 's' }));
      rows.sort((a, b) => b.score - a.score);
    } else if (this.mode === 'zombie') {
      rows = list.map(p => ({
        p, score: p.aliveMs + (!p.isIt ? 1e9 : 0),
        stat: p.isIt ? 'turned — survived ' + (p.aliveMs / 1000).toFixed(0) + 's'
                     : 'SURVIVED ' + (p.aliveMs / 1000).toFixed(0) + 's',
      }));
      rows.sort((a, b) => b.score - a.score);
    } else { // freeze
      rows = list.map(p => p.role === 'tagger'
        ? { p, score: -1, stat: 'Tagger — ' + p.freezes + ' freezes' }
        : { p, score: p.aliveMs + (!p.frozen ? 1e9 : 0), stat: (p.frozen ? 'frozen — ' : 'free! ') + (p.aliveMs / 1000).toFixed(0) + 's' });
      rows.sort((a, b) => b.score - a.score);
    }

    this.results = rows.map((r, i) => ({
      id: r.p.id, name: r.p.name, color: r.p.color, avatar: r.p.avatar,
      rank: i + 1, stat: r.stat,
    }));
    this.broadcast({ t: 'end', mode: this.mode, results: this.results });
  }

  toLobby() {
    this.stopLoop();
    this.state = 'lobby';
    this.results = null;
    this.broadcastLobby();
  }

  // ---- messaging ----
  sendTo(id, obj) {
    const ws = this.sockets.get(id);
    if (ws) { try { ws.send(JSON.stringify(obj)); } catch {} }
  }
  broadcast(obj) {
    const s = JSON.stringify(obj);
    for (const ws of this.sockets.values()) { try { ws.send(s); } catch {} }
  }
  broadcastLobby() {
    this.broadcast({
      t: 'lobby',
      code: this.code,
      state: this.state,
      hostId: this.hostId,
      max: MAX_PLAYERS,
      players: [...this.players.values()].map(p => ({ id: p.id, name: p.name, color: p.color, avatar: p.avatar })),
    });
  }
  broadcastState() {
    const now = Date.now();
    this.broadcast({
      t: 's',
      tl: Math.max(0, this.timeLeft),
      mode: this.mode,
      pl: [...this.players.values()].map(p => ({
        id: p.id, n: p.name, c: p.color, a: p.avatar,
        x: Math.round(p.x), y: Math.round(p.y),
        it: p.isIt ? 1 : 0, fr: p.frozen ? 1 : 0, rl: p.role === 'tagger' ? 1 : 0,
        b: p.fx.boost > now ? 1 : 0, g: p.fx.ghost > now ? 1 : 0, sh: p.fx.shield > now ? 1 : 0,
      })),
      pu: this.powerups.filter(p => p.active).map(p => ({ i: p.id, x: p.x, y: p.y, t: p.type })),
    });
  }
}
