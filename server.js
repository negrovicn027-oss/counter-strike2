import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Railway: порт приходит из переменной окружения PORT.
// Локально, если PORT не задан, используется 3000.
const PORT = process.env.PORT || 3000;

const app = express();
const httpServer = createServer(app);

// ВАЖНО для Railway: perMessageDeflate: false, иначе прокси рвёт WS-соединения.
const io = new Server(httpServer, {
  cors: { origin: '*' },
  perMessageDeflate: false,
  pingInterval: 25000,
  pingTimeout: 20000,
});

app.use(express.static(path.join(__dirname, 'public')));

// ---------------- Константы ----------------
const MAX_HP = 100;
const ARENA_HALF = 40;
const FREEZE_TIME = 10000;
const ROUND_TIME = 115000;
const BOMB_TIME = 40000;
const PLANT_TIME = 3000;
const DEFUSE_TIME = 5000;
const POST_ROUND_TIME = 4000;
const ROUNDS_TO_WIN = 8;

const WEAPONS = {
  glock: { name: 'Glock-18', dmgBody: 30, dmgHead: 90,  price: 0,    ammo: 20, reserve: 60, rate: 150, team: 'T'    },
  usp:   { name: 'USP-S',    dmgBody: 35, dmgHead: 95,  price: 0,    ammo: 12, reserve: 36, rate: 170, team: 'CT'   },
  p250:  { name: 'P250',     dmgBody: 35, dmgHead: 96,  price: 300,  ammo: 13, reserve: 52, rate: 150, team: 'both' },
  ak47:  { name: 'AK-47',    dmgBody: 34, dmgHead: 100, price: 2700, ammo: 30, reserve: 90, rate: 100, team: 'T'    },
  m4a1:  { name: 'M4A1-S',   dmgBody: 30, dmgHead: 92,  price: 2900, ammo: 30, reserve: 90, rate: 100, team: 'CT'   },
};

const BOMBSITES = [
  { id: 'A', x:  24, z: -24, r: 5 },
  { id: 'B', x: -24, z: -24, r: 5 },
];

// ---------------- Состояние ----------------
const players = new Map();
let round = {
  phase: 'idle',
  number: 0,
  tScore: 0,
  ctScore: 0,
  endsAt: 0,
  bomb: null,
  reason: '',
};

// ---------------- Утилиты ----------------
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function pickTeam() {
  let ct = 0, t = 0;
  for (const p of players.values()) p.team === 'CT' ? ct++ : t++;
  return ct <= t ? 'CT' : 'T';
}

function spawnPos(team) {
  const baseZ = team === 'CT' ? 32 : -32;
  return { x: (Math.random() - 0.5) * 10, y: 0, z: baseZ + (Math.random() - 0.5) * 4 };
}

function defaultWeapon(team) {
  return team === 'T' ? 'glock' : 'usp';
}

function broadcastScores() {
  io.emit('scores', [...players.values()].map(p => ({
    id: p.id, name: p.name, team: p.team,
    kills: p.kills, deaths: p.deaths, money: p.money, alive: p.alive,
  })));
}

function broadcastRound() {
  io.emit('roundState', {
    phase: round.phase, number: round.number,
    tScore: round.tScore, ctScore: round.ctScore,
    endsAt: round.endsAt,
    bomb: round.bomb
      ? { state: round.bomb.state, x: round.bomb.x, z: round.bomb.z, site: round.bomb.site, plantedAt: round.bomb.plantedAt }
      : null,
    reason: round.reason,
  });
}

function respawnAll() {
  round.bomb = null;

  for (const p of players.values()) {
    const sp = spawnPos(p.team);
    p.x = sp.x; p.y = 0; p.z = sp.z;
    p.yaw = p.team === 'CT' ? Math.PI : 0;
    p.hp = MAX_HP;
    p.alive = true;
    p.hasBomb = false;
    p.plantStart = 0;
    p.defuseStart = 0;
    p.weapon = defaultWeapon(p.team);
    p.ammo = WEAPONS[p.weapon].ammo;
    p.reserve = WEAPONS[p.weapon].reserve;
  }

  const ts = [...players.values()].filter(p => p.team === 'T' && p.alive);
  if (ts.length) ts[Math.floor(Math.random() * ts.length)].hasBomb = true;

  for (const p of players.values()) {
    io.emit('playerMoved', { id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw, alive: p.alive });
    io.to(p.id).emit('roundReset', {
      x: p.x, y: p.y, z: p.z, yaw: p.yaw,
      hp: p.hp, money: p.money, weapon: p.weapon,
      ammo: p.ammo, reserve: p.reserve, hasBomb: p.hasBomb,
    });
  }
}

function startRound() {
  if (round.phase === 'freeze' || round.phase === 'live') return;
  if (round.tScore >= ROUNDS_TO_WIN || round.ctScore >= ROUNDS_TO_WIN) {
    io.emit('gameOver', {
      tScore: round.tScore, ctScore: round.ctScore,
      winner: round.tScore > round.ctScore ? 'T' : 'CT',
    });
    round.phase = 'ended';
    return;
  }

  round.number++;
  round.phase = 'freeze';
  round.reason = '';
  round.endsAt = Date.now() + FREEZE_TIME;

  respawnAll();
  broadcastRound();
  broadcastScores();

  setTimeout(() => {
    if (round.phase !== 'freeze') return;
    round.phase = 'live';
    round.endsAt = Date.now() + ROUND_TIME;
    broadcastRound();
    startTick();
  }, FREEZE_TIME);
}

function endRound(winner, reason) {
  if (round.phase === 'ended' || round.phase === 'idle') return;
  round.phase = 'ended';
  round.reason = reason;
  if (winner === 'T') round.tScore++;
  else if (winner === 'CT') round.ctScore++;

  for (const p of players.values()) {
    if (p.team === winner) p.money = Math.min(16000, p.money + 3250);
    else p.money = Math.min(16000, p.money + 1400);
  }

  broadcastRound();
  broadcastScores();
  setTimeout(startRound, POST_ROUND_TIME);
}

let tickHandle = null;
function startTick() {
  if (tickHandle) clearInterval(tickHandle);
  tickHandle = setInterval(() => {
    if (round.phase !== 'live') { clearInterval(tickHandle); tickHandle = null; return; }

    const aliveT = [...players.values()].filter(p => p.team === 'T' && p.alive).length;
    const aliveCT = [...players.values()].filter(p => p.team === 'CT' && p.alive).length;

    if (aliveT === 0 && aliveCT > 0) { endRound('CT', 'All terrorists eliminated'); return; }
    if (aliveCT === 0 && aliveT > 0) { endRound('T', 'All CTs eliminated'); return; }

    if (round.bomb && round.bomb.state === 'planted') {
      const elapsed = Date.now() - round.bomb.plantedAt;
      if (elapsed >= BOMB_TIME) {
        round.bomb.state = 'exploded';
        io.emit('bombExploded', { x: round.bomb.x, z: round.bomb.z });
        endRound('T', 'Bomb exploded');
        return;
      }
    } else if (Date.now() >= round.endsAt) {
      endRound('CT', 'Time ran out');
      return;
    }

    broadcastRound();
  }, 500);
}

// ---------------- Socket.io ----------------
io.on('connection', (socket) => {

  socket.on('join', (data = {}) => {
    if (players.has(socket.id)) return;
    const team = pickTeam();
    const sp = spawnPos(team);
    const weapon = defaultWeapon(team);

    const p = {
      id: socket.id,
      name: String(data.name || 'Player').slice(0, 16),
      team, x: sp.x, y: 0, z: sp.z,
      yaw: team === 'CT' ? Math.PI : 0,
      hp: MAX_HP, alive: true,
      kills: 0, deaths: 0, money: 800,
      weapon, ammo: WEAPONS[weapon].ammo, reserve: WEAPONS[weapon].reserve,
      hasBomb: false, plantStart: 0, defuseStart: 0,
    };
    players.set(socket.id, p);

    socket.emit('init', {
      id: p.id, name: p.name, team: p.team,
      x: p.x, y: p.y, z: p.z, yaw: p.yaw,
      players: [...players.values()].filter(o => o.id !== p.id).map(o => ({
        id: o.id, name: o.name, team: o.team,
        x: o.x, y: o.y, z: o.z, yaw: o.yaw, alive: o.alive,
      })),
      round: {
        phase: round.phase, number: round.number,
        tScore: round.tScore, ctScore: round.ctScore, endsAt: round.endsAt,
        bomb: round.bomb ? { state: round.bomb.state, x: round.bomb.x, z: round.bomb.z, site: round.bomb.site, plantedAt: round.bomb.plantedAt } : null,
      },
      money: p.money, weapon: p.weapon, ammo: p.ammo, reserve: p.reserve, hasBomb: p.hasBomb,
    });

    socket.broadcast.emit('playerJoined', {
      id: p.id, name: p.name, team: p.team,
      x: p.x, y: p.y, z: p.z, yaw: p.yaw, alive: true,
    });

    broadcastScores();

    if (round.phase === 'idle') startRound();
    else broadcastRound();
  });

  socket.on('move', (d = {}) => {
    const p = players.get(socket.id);
    if (!p || !p.alive) return;
    p.x = clamp(Number(d.x) || 0, -ARENA_HALF, ARENA_HALF);
    p.y = clamp(Number(d.y) || 0, -5, 10);
    p.z = clamp(Number(d.z) || 0, -ARENA_HALF, ARENA_HALF);
    p.yaw = Number(d.yaw) || 0;
    socket.broadcast.emit('playerMoved', { id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw });
  });

  socket.on('shoot', () => {
    if (!players.has(socket.id)) return;
    socket.broadcast.emit('playerShot', { id: socket.id });
  });

  socket.on('hit', (data = {}) => {
    const sh = players.get(socket.id);
    const v = players.get(data.targetId);
    if (!sh || !v || !sh.alive || !v.alive) return;
    if (sh.team === v.team) return;
    if (round.phase !== 'live') return;

    const w = WEAPONS[sh.weapon];
    if (!w) return;
    const dmg = data.headshot ? w.dmgHead : w.dmgBody;
    v.hp -= dmg;

    if (v.hp <= 0) {
      v.hp = 0;
      v.alive = false;
      v.deaths++;
      sh.kills++;
      sh.money = Math.min(16000, sh.money + 300);

      if (v.hasBomb) {
        v.hasBomb = false;
        round.bomb = null;
        io.emit('bombDropped');
      }

      io.to(v.id).emit('youDied', { killer: sh.name });
      io.emit('kill', {
        killerId: sh.id, killerName: sh.name, killerTeam: sh.team,
        victimId: v.id, victimName: v.name, victimTeam: v.team,
        headshot: !!data.headshot,
      });
      broadcastScores();
    } else {
      io.to(v.id).emit('damaged', { hp: v.hp, by: sh.name });
    }
  });

  socket.on('reload', () => {
    const p = players.get(socket.id);
    if (!p) return;
    const w = WEAPONS[p.weapon];
    if (!w) return;
    const need = w.ammo - p.ammo;
    const take = Math.min(need, p.reserve);
    p.ammo += take;
    p.reserve -= take;
    io.to(p.id).emit('reloaded', { ammo: p.ammo, reserve: p.reserve });
  });

  socket.on('buy', (data = {}) => {
    const p = players.get(socket.id);
    if (!p) return;
    if (round.phase !== 'freeze') return;

    const w = WEAPONS[data.weapon];
    if (!w) return;
    if (w.team !== 'both' && w.team !== p.team) return;
    if (p.money < w.price) { io.to(p.id).emit('buyDenied', { reason: 'Not enough money' }); return; }

    p.money -= w.price;
    p.weapon = data.weapon;
    p.ammo = w.ammo;
    p.reserve = w.reserve;

    io.to(p.id).emit('bought', { money: p.money, weapon: p.weapon, ammo: p.ammo, reserve: p.reserve });
    broadcastScores();
  });

  socket.on('plantStart', () => {
    const p = players.get(socket.id);
    if (!p || !p.alive || p.team !== 'T' || !p.hasBomb) return;
    if (round.phase !== 'live' || round.bomb) return;
    const site = BOMBSITES.find(s => Math.hypot(p.x - s.x, p.z - s.z) < s.r);
    if (!site) return;
    p.plantStart = Date.now();
    io.to(p.id).emit('planting', { site: site.id });
  });

  socket.on('plantFinish', () => {
    const p = players.get(socket.id);
    if (!p || !p.alive || p.team !== 'T' || !p.hasBomb) return;
    if (round.phase !== 'live' || round.bomb) return;
    if (Date.now() - p.plantStart < PLANT_TIME) return;
    const site = BOMBSITES.find(s => Math.hypot(p.x - s.x, p.z - s.z) < s.r);
    if (!site) return;

    p.hasBomb = false;
    round.bomb = { state: 'planted', x: p.x, z: p.z, site: site.id, plantedAt: Date.now() };
    io.emit('bombPlanted', { x: p.x, z: p.z, site: site.id, by: p.name });
    broadcastRound();
  });

  socket.on('defuseStart', () => {
    const p = players.get(socket.id);
    if (!p || !p.alive || p.team !== 'CT') return;
    if (!round.bomb || round.bomb.state !== 'planted') return;
    if (Math.hypot(p.x - round.bomb.x, p.z - round.bomb.z) > 2.5) return;
    p.defuseStart = Date.now();
    io.to(p.id).emit('defusing');
  });

  socket.on('defuseFinish', () => {
    const p = players.get(socket.id);
    if (!p || !p.alive || p.team !== 'CT') return;
    if (!round.bomb || round.bomb.state !== 'planted') return;
    if (Math.hypot(p.x - round.bomb.x, p.z - round.bomb.z) > 2.5) return;
    if (Date.now() - p.defuseStart < DEFUSE_TIME) return;

    round.bomb.state = 'defused';
    io.emit('bombDefused', { by: p.name });
    endRound('CT', 'Bomb defused');
  });

  socket.on('disconnect', () => {
    const p = players.get(socket.id);
    if (!p) return;
    players.delete(socket.id);
    io.emit('playerLeft', { id: socket.id });
    broadcastScores();

    if (players.size === 0) {
      if (tickHandle) { clearInterval(tickHandle); tickHandle = null; }
      round = {
        phase: 'idle', number: 0, tScore: 0, ctScore: 0,
        endsAt: 0, bomb: null, reason: '',
      };
    }
  });
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Mini CS 2 running on port ${PORT}`);
});
