// ============================================================================
// Jace Tag — Cloudflare Worker + Durable Object (v2)
//   • The Worker serves the game page, upgrades /ws, and exposes /api/scores.
//   • Each room code maps to ONE GameRoom Durable Object (authoritative state).
//   • A singleton GameRoom instance named "__scores__" stores the last-10 board.
// ============================================================================

const WORLD = { w: 1600, h: 1000 };
const TICK_MS = 50;                 // 20 ticks per second
const DT = TICK_MS / 1000;
const PLAYER_R = 26;
const BASE_SPEED = 270;             // world units per second
const IT_SPEED_MULT = 1.10;         // "it" / taggers move 10% faster
const TAG_DIST = PLAYER_R * 2;
const UNFREEZE_DIST = PLAYER_R * 2.2;
const PICKUP_DIST = PLAYER_R + 18;
const TAGBACK_MS = 1500;
const MAX_PLAYERS = 8;              // humans
const MAX_BOTS = 8;
const MAX_PLAYERS_VIDEO = 4;        // when host enables video/mic chat, cap the room at 4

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

const BOT_NAMES = ['BOLT', 'ZAP', 'RUST', 'GIZMO', 'COG', 'BYTE', 'PIXEL', 'NUT'];
const BOT_COLORS = ['#00e5ff', '#ff5252', '#ffeb3b', '#69f0ae', '#e040fb', '#ff9100', '#40c4ff', '#b2ff59'];

function randCode() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i = 0; i < 4; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
}
function pickType() { const t = ['boost', 'ghost', 'shield']; return t[Math.floor(Math.random() * t.length)]; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// ----------------------------------------------------------------------------
// Worker
// ----------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/new') return Response.json({ code: randCode() });

    if (url.pathname === '/api/scores') {
      const stub = env.ROOM.get(env.ROOM.idFromName('__scores__'));
      return stub.fetch(new Request('https://do/__list__'));
    }

    if (url.pathname === '/ws') {
      const room = (url.searchParams.get('room') || '').toUpperCase();
      if (!/^[A-Z0-9]{4}$/.test(room)) return new Response('bad room code', { status: 400 });
      return env.ROOM.get(env.ROOM.idFromName(room)).fetch(request);
    }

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
    this.players = new Map();
    this.sockets = new Map();
    this.state = 'lobby';
    this.mode = 'classic';
    this.roundMs = 120000;
    this.timeLeft = 0;
    this.hostId = null;
    this.code = '';
    this.loop = null;
    this.powerups = [];
    this.results = null;
    this.botCount = 0;
    this.chaos = 50;
    this.videoEnabled = false;
  }

  maxHumans() { return this.videoEnabled ? MAX_PLAYERS_VIDEO : MAX_PLAYERS; }

  async fetch(request) {
    const url = new URL(request.url);

    // ---- global leaderboard endpoints (used only by the "__scores__" instance) ----
    if (url.pathname === '/__list__') {
      const top = (await this.ctx.storage.get('top')) || [];
      return Response.json(top);
    }
    if (url.pathname === '/__record__') {
      const body = await request.json();
      let top = (await this.ctx.storage.get('top')) || [];
      top = (body.entries || []).concat(top).slice(0, 10);
      await this.ctx.storage.put('top', top);
      return Response.json({ ok: true });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }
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

    this.sendTo(id, { t: 'welcome', id, world: WORLD, obstacles: OBSTACLES, dur: POWERUP_DUR, maxBots: MAX_BOTS, maxVideo: MAX_PLAYERS_VIDEO, video: this.videoEnabled });
    return new Response(null, { status: 101, webSocket: client });
  }

  onMessage(id, msg) {
    switch (msg.t) {
      case 'join': {
        if (this.state !== 'lobby') { this.sendTo(id, { t: 'inprogress' }); return; }
        if (this.players.size >= this.maxHumans() && !this.players.has(id)) { this.sendTo(id, { t: 'full', max: this.maxHumans() }); return; }
        const name = String(msg.name || 'Player').slice(0, 12) || 'Player';
        const color = /^#[0-9a-fA-F]{6}$/.test(msg.color || '') ? msg.color : '#e74c3c';
        const avatar = clamp(parseInt(msg.avatar, 10) || 0, 0, 4);
        const p = this.players.get(id) || this.freshPlayer(id);
        p.name = name; p.color = color; p.avatar = avatar; p.human = true;
        this.players.set(id, p);
        if (!this.hostId) this.hostId = id;
        this.broadcastLobby();
        break;
      }
      case 'input': {
        const p = this.players.get(id); if (!p) return;
        let dx = +msg.dx || 0, dy = +msg.dy || 0;
        const m = Math.hypot(dx, dy); if (m > 1) { dx /= m; dy /= m; }
        p.in = { dx, dy };
        break;
      }
      case 'start': {
        if (id !== this.hostId || this.state === 'playing') return;
        const humans = [...this.players.values()].filter(p => p.human).length;
        const bots = clamp(parseInt(msg.bots, 10) || 0, 0, MAX_BOTS);
        if (humans < 1 || humans + bots < 2) { this.sendTo(id, { t: 'needplayers' }); return; }
        this.mode = ['classic', 'freeze', 'zombie'].includes(msg.mode) ? msg.mode : 'classic';
        this.roundMs = clamp(parseInt(msg.roundMs, 10) || 120000, 30000, 300000);
        this.botCount = bots;
        this.chaos = clamp(parseInt(msg.chaos, 10) || 0, 0, 100);
        this.startGame();
        break;
      }
      case 'setvideo': {
        if (id !== this.hostId || this.state !== 'lobby') return;
        const on = !!msg.on;
        if (on) {
          const humans = [...this.players.values()].filter(p => p.human).length;
          if (humans > MAX_PLAYERS_VIDEO) { this.sendTo(id, { t: 'videotoomany', max: MAX_PLAYERS_VIDEO }); return; }
        }
        this.videoEnabled = on;
        this.broadcastLobby();
        break;
      }
      case 'rtc': {                                   // relay a WebRTC offer/answer/ICE candidate to one peer
        if (!this.videoEnabled) return;
        const to = msg.to;
        if (typeof to === 'string' && this.sockets.has(to) && this.players.has(id)) {
          this.sendTo(to, { t: 'rtc', from: id, data: msg.data });
        }
        break;
      }
      case 'rematch': { if (id === this.hostId) this.toLobby(); break; }
    }
  }

  onClose(id) {
    this.sockets.delete(id);
    this.players.delete(id);
    if (this.hostId === id) {
      const nextHuman = [...this.players.entries()].find(([, p]) => p.human);
      this.hostId = nextHuman ? nextHuman[0] : null;
    }
    const humans = [...this.players.values()].filter(p => p.human).length;
    if (humans === 0) { this.stopLoop(); this.removeBots(); this.state = 'lobby'; return; }
    if (this.state === 'lobby' || this.state === 'ended') this.broadcastLobby();
  }

  freshPlayer(id) {
    return {
      id, name: 'Player', color: '#e74c3c', avatar: 0, human: true, bot: false,
      x: WORLD.w / 2, y: WORLD.h / 2, in: { dx: 0, dy: 0 },
      isIt: false, role: 'runner', frozen: false,
      fx: { boost: 0, ghost: 0, shield: 0 },
      lockWith: null, lockUntil: 0,
      itMs: 0, aliveMs: 0, freezes: 0,
      botHeading: Math.random() * Math.PI * 2, botTimer: 0,
    };
  }
  removeBots() { for (const [id, p] of [...this.players]) if (p.bot) this.players.delete(id); }

  // ---- lifecycle ----
  startGame() {
    this.removeBots();
    // add bots
    for (let i = 0; i < this.botCount; i++) {
      const b = this.freshPlayer('bot-' + i + '-' + Math.random().toString(36).slice(2, 6));
      b.bot = true; b.human = false;
      b.name = BOT_NAMES[i % BOT_NAMES.length];
      b.color = BOT_COLORS[i % BOT_COLORS.length];
      this.players.set(b.id, b);
    }

    const list = [...this.players.values()];
    list.forEach((p, i) => {
      const a = (i / list.length) * Math.PI * 2;
      p.x = WORLD.w / 2 + Math.cos(a) * 380;
      p.y = WORLD.h / 2 + Math.sin(a) * 250;
      p.in = { dx: 0, dy: 0 };
      p.isIt = false; p.role = 'runner'; p.frozen = false;
      p.fx = { boost: 0, ghost: 0, shield: 0 };
      p.lockWith = null; p.lockUntil = 0;
      p.itMs = 0; p.aliveMs = 0; p.freezes = 0;
      p.botHeading = Math.random() * Math.PI * 2; p.botTimer = 0;
    });

    const humans = list.filter(p => p.human);
    const bots = list.filter(p => p.bot);
    const rand = (arr) => arr[Math.floor(Math.random() * arr.length)];

    if (this.mode === 'classic') {
      rand(humans).isIt = true;                       // a human starts as IT
    } else if (this.mode === 'zombie') {
      (bots.length ? rand(bots) : rand(humans)).isIt = true; // a bot is patient zero if available
    } else if (this.mode === 'freeze') {
      const taggerN = Math.max(1, Math.floor(list.length / 4));
      const pool = humans.length ? humans : list;
      const chosen = new Set();
      while (chosen.size < Math.min(taggerN, pool.length)) chosen.add(rand(pool).id);
      list.forEach(p => { if (chosen.has(p.id)) { p.role = 'tagger'; p.isIt = true; } });
    }

    this.powerups = SPAWN_POINTS.map((s, i) => ({ id: i, x: s.x, y: s.y, type: pickType(), active: true, respawnAt: 0 }));
    this.state = 'playing';
    this.timeLeft = this.roundMs;
    this.results = null;
    this.broadcast({ t: 'go', mode: this.mode, video: this.videoEnabled });
    this.startLoop();
  }

  startLoop() { this.stopLoop(); this.loop = setInterval(() => this.tick(), TICK_MS); }
  stopLoop() { if (this.loop) { clearInterval(this.loop); this.loop = null; } }

  tick() {
    if (this.state !== 'playing') return;
    const now = Date.now();
    this.timeLeft -= TICK_MS;
    const list = [...this.players.values()];

    // bot brains
    for (const p of list) if (p.bot && !p.frozen) this.botThink(p, list, now);

    // move + collide ("it"/taggers are 10% faster)
    for (const p of list) {
      const chaser = p.isIt || p.role === 'tagger';
      const speed = BASE_SPEED * (p.fx.boost > now ? 1.65 : 1) * (chaser ? IT_SPEED_MULT : 1);
      if (!p.frozen) { p.x += p.in.dx * speed * DT; p.y += p.in.dy * speed * DT; }
      p.x = clamp(p.x, PLAYER_R, WORLD.w - PLAYER_R);
      p.y = clamp(p.y, PLAYER_R, WORLD.h - PLAYER_R);
      this.resolveObstacles(p);
    }

    // powerups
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
      } else if (now >= pu.respawnAt) { pu.active = true; pu.type = pickType(); }
    }

    // tagging
    const immune = (p) => p.fx.shield > now;
    if (this.mode === 'classic') {
      for (const it of list.filter(p => p.isIt)) {
        for (const t of list) {
          if (t === it || t.isIt || immune(t)) continue;
          if (it.lockWith === t.id && now < it.lockUntil) continue;
          if (Math.hypot(it.x - t.x, it.y - t.y) < TAG_DIST) {
            it.isIt = false; t.isIt = true;
            it.lockWith = t.id; it.lockUntil = now + TAGBACK_MS;
            t.lockWith = it.id; t.lockUntil = now + TAGBACK_MS;
            this.broadcast({ t: 'tag', who: t.name }); break;
          }
        }
      }
    } else if (this.mode === 'zombie') {
      for (const z of list.filter(p => p.isIt)) {
        for (const t of list) {
          if (t.isIt || immune(t)) continue;
          if (Math.hypot(z.x - t.x, z.y - t.y) < TAG_DIST) { t.isIt = true; this.broadcast({ t: 'tag', who: t.name, zombie: true }); }
        }
      }
    } else if (this.mode === 'freeze') {
      for (const tg of list.filter(p => p.role === 'tagger')) {
        for (const r of list) {
          if (r.role === 'tagger' || r.frozen || immune(r)) continue;
          if (Math.hypot(tg.x - r.x, tg.y - r.y) < TAG_DIST) { r.frozen = true; tg.freezes++; this.broadcast({ t: 'tag', who: r.name, freeze: true }); }
        }
      }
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

    // win conditions (human-centric so bots just add chaos)
    let over = this.timeLeft <= 0;
    const humanRunners = list.filter(p => p.human && (this.mode !== 'freeze' || p.role === 'runner'));
    if (this.mode === 'zombie' && humanRunners.length && humanRunners.every(p => p.isIt)) over = true;
    if (this.mode === 'freeze' && humanRunners.length && humanRunners.every(p => p.frozen)) over = true;
    if (over) { this.endGame(); return; }

    this.broadcastState();
  }

  botThink(b, list, now) {
    const c = this.chaos / 100;
    b.botTimer -= DT;
    const chaser = b.isIt || b.role === 'tagger';
    if (b.botTimer <= 0) {
      b.botTimer = (1.3 - c * 1.05) * (0.5 + Math.random());
      if (chaser) {
        let tgt = null, best = 1e9;
        for (const o of list) {
          if (o === b) continue;
          if (b.role === 'tagger') { if (o.role === 'tagger' || o.frozen) continue; }
          else if (o.isIt) continue;
          const d = Math.hypot(o.x - b.x, o.y - b.y);
          if (d < best) { best = d; tgt = o; }
        }
        b.botHeading = tgt ? Math.atan2(tgt.y - b.y, tgt.x - b.x) : Math.random() * Math.PI * 2;
      } else {
        b.botHeading = Math.random() * Math.PI * 2;
      }
    }
    b.botHeading += (Math.random() - 0.5) * c * 2.4 * DT; // jitter scales with chaos
    b.in = { dx: Math.cos(b.botHeading), dy: Math.sin(b.botHeading) };
    if (c > 0.55 && Math.random() < 0.03 * c) b.fx.boost = Math.max(b.fx.boost, now + 500); // chaotic dashes
  }

  resolveObstacles(p) {
    for (const o of OBSTACLES) {
      const nx = clamp(p.x, o.x, o.x + o.w), ny = clamp(p.y, o.y, o.y + o.h);
      const dx = p.x - nx, dy = p.y - ny, d2 = dx * dx + dy * dy;
      if (d2 < PLAYER_R * PLAYER_R) {
        if (d2 === 0) {
          const l = p.x - o.x, r = o.x + o.w - p.x, t = p.y - o.y, bo = o.y + o.h - p.y, m = Math.min(l, r, t, bo);
          if (m === l) p.x = o.x - PLAYER_R; else if (m === r) p.x = o.x + o.w + PLAYER_R;
          else if (m === t) p.y = o.y - PLAYER_R; else p.y = o.y + o.h + PLAYER_R;
        } else { const d = Math.sqrt(d2); p.x += (dx / d) * (PLAYER_R - d); p.y += (dy / d) * (PLAYER_R - d); }
      }
    }
  }

  endGame() {
    this.stopLoop();
    this.state = 'ended';
    const list = [...this.players.values()];
    const sec = (ms) => Math.round(ms / 1000);
    let rows;
    if (this.mode === 'classic') {
      rows = list.map(p => { const pts = Math.max(0, sec(this.roundMs - p.itMs)); return { p, pts, score: -p.itMs, stat: 'IT for ' + sec(p.itMs) + 's' }; });
      rows.sort((a, b) => b.score - a.score);
    } else if (this.mode === 'zombie') {
      rows = list.map(p => { const pts = sec(p.aliveMs) + (!p.isIt ? 30 : 0); return { p, pts, score: p.aliveMs + (!p.isIt ? 1e9 : 0), stat: p.isIt ? 'turned — ' + sec(p.aliveMs) + 's' : 'SURVIVED ' + sec(p.aliveMs) + 's' }; });
      rows.sort((a, b) => b.score - a.score);
    } else {
      rows = list.map(p => p.role === 'tagger'
        ? { p, pts: p.freezes * 15, score: -1, stat: 'Tagger — ' + p.freezes + ' freezes' }
        : { p, pts: sec(p.aliveMs) + (!p.frozen ? 20 : 0), score: p.aliveMs + (!p.frozen ? 1e9 : 0), stat: (p.frozen ? 'frozen — ' : 'free! ') + sec(p.aliveMs) + 's' });
      rows.sort((a, b) => b.score - a.score);
    }

    this.results = rows.map((r, i) => ({
      id: r.p.id, name: r.p.name, color: r.p.color, avatar: r.p.avatar,
      bot: r.p.bot, human: r.p.human, pts: r.pts, rank: i + 1, stat: r.stat,
    }));
    this.broadcast({ t: 'end', mode: this.mode, results: this.results });
    this.recordScores();
  }

  recordScores() {
    const entries = (this.results || []).filter(r => r.human).map(r => ({ name: r.name, score: r.pts, mode: this.mode, ts: Date.now() }));
    if (!entries.length) return;
    const stub = this.env.ROOM.get(this.env.ROOM.idFromName('__scores__'));
    stub.fetch(new Request('https://do/__record__', { method: 'POST', body: JSON.stringify({ entries }) })).catch(() => {});
  }

  toLobby() { this.stopLoop(); this.removeBots(); this.state = 'lobby'; this.results = null; this.broadcastLobby(); }

  // ---- messaging ----
  sendTo(id, obj) { const ws = this.sockets.get(id); if (ws) { try { ws.send(JSON.stringify(obj)); } catch {} } }
  broadcast(obj) { const s = JSON.stringify(obj); for (const ws of this.sockets.values()) { try { ws.send(s); } catch {} } }
  broadcastLobby() {
    this.broadcast({
      t: 'lobby', code: this.code, state: this.state, hostId: this.hostId, max: MAX_PLAYERS, maxBots: MAX_BOTS, maxVideo: MAX_PLAYERS_VIDEO, video: this.videoEnabled,
      players: [...this.players.values()].filter(p => p.human).map(p => ({ id: p.id, name: p.name, color: p.color, avatar: p.avatar })),
    });
  }
  broadcastState() {
    const now = Date.now();
    this.broadcast({
      t: 's', tl: Math.max(0, this.timeLeft), mode: this.mode,
      pl: [...this.players.values()].map(p => ({
        id: p.id, n: p.name, c: p.color, a: p.avatar,
        x: Math.round(p.x), y: Math.round(p.y),
        it: p.isIt ? 1 : 0, fr: p.frozen ? 1 : 0, rl: p.role === 'tagger' ? 1 : 0, bt: p.bot ? 1 : 0,
        b: p.fx.boost > now ? 1 : 0, g: p.fx.ghost > now ? 1 : 0, sh: p.fx.shield > now ? 1 : 0,
      })),
      pu: this.powerups.filter(p => p.active).map(p => ({ i: p.id, x: p.x, y: p.y, t: p.type })),
    });
  }
}
