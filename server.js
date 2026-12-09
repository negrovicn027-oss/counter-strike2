import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';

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

app.use(express.json({ limit: '16kb' }));

// Persistent account store. On ephemeral hosts, mount a persistent volume and set DATA_DIR.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
let accountStore = { users: [] };
try { accountStore = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); } catch {}
if (!Array.isArray(accountStore.users)) accountStore = { users: [] };
function saveAccounts() {
  const tmp = ACCOUNTS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(accountStore, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, ACCOUNTS_FILE);
}
const findUser = id => accountStore.users.find(u => u.id === id);
const WEAPON_IDS = new Set(['glock','usp','p250','ak47','m4a1','awp','deagle']);
const SKIN_CATALOG = [
  { id:'ak47_redline', weapon:'ak47', name:'AK-47 | Redline' }, { id:'ak47_gold', weapon:'ak47', name:'AK-47 | Gold Sand' },
  { id:'m4a1_blue', weapon:'m4a1', name:'M4A1-S | Blue Phosphor' }, { id:'m4a1_emerald', weapon:'m4a1', name:'M4A1-S | Emerald' },
  { id:'usp_purple', weapon:'usp', name:'USP-S | Purple DDPAT' }, { id:'glock_neon', weapon:'glock', name:'Glock-18 | Neon' },
  { id:'p250_sand', weapon:'p250', name:'P250 | Sand Dune' },
  { id:'awp_asiimov', weapon:'awp', name:'AWP | Asiimov' },
  { id:'deagle_cobalt', weapon:'deagle', name:'Desert Eagle | Cobalt' }
];
const safeUser = u => ({ id:u.id, username:u.username, role:u.role, createdAt:u.createdAt,
  kills:u.kills, deaths:u.deaths, wins:u.wins, money:Number.isFinite(u.money)?u.money:800, banned:!!u.banned, lastSeen:u.lastSeen,
  skins:Array.isArray(u.skins)?u.skins:[], equippedSkins:u.equippedSkins && typeof u.equippedSkins === 'object' ? u.equippedSkins : {} });
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function verifyPassword(password, user) {
  // hashPassword stores the digest as "hash"; accept "passwordHash" for
  // compatibility with any older account records.
  if (!user || typeof user.salt !== 'string') return false;
  const storedHash = typeof user.hash === 'string' ? user.hash :
    (typeof user.passwordHash === 'string' ? user.passwordHash : '');
  if (!/^[0-9a-f]{128}$/i.test(storedHash)) return false;
  const candidate = crypto.scryptSync(password, user.salt, 64);
  const expected = Buffer.from(storedHash, 'hex');
  return expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
}
if (process.env.NODE_ENV === 'production' && !process.env.AUTH_SECRET)
  throw new Error('AUTH_SECRET must be set in production');
if (process.env.NODE_ENV === 'production' && (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 8))
  throw new Error('Set ADMIN_USERNAME and an ADMIN_PASSWORD of at least 8 characters in production');
const AUTH_SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');
function issueToken(user) {
  const payload = Buffer.from(JSON.stringify({ id:user.id, v:user.tokenVersion || 0,
    exp:Date.now() + 1000*60*60*24*14 })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function tokenUser(token) {
  try {
    const [payload, sig] = String(token || '').split('.');
    if (!payload || !sig) return null;
    const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest();
    const actual = Buffer.from(sig, 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const user = findUser(data.id);
    if (!user || user.banned || data.exp < Date.now() || data.v !== (user.tokenVersion || 0)) return null;
    return user;
  } catch { return null; }
}
function cookieToken(header = '') {
  const item = header.split(';').map(v => v.trim()).find(v => v.startsWith('mini_cs2_session='));
  return item ? decodeURIComponent(item.slice('mini_cs2_session='.length)) : '';
}
function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', 'mini_cs2_session=' + encodeURIComponent(token) +
    '; HttpOnly; SameSite=Lax; Path=/; Max-Age=1209600' + secure);
}
function requireAuth(req, res, next) {
  const user = tokenUser(cookieToken(req.headers.cookie || ''));
  if (!user) return res.status(401).json({ error:'Требуется вход в аккаунт' });
  req.user = user; next();
}
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error:'Недостаточно прав' });
  next();
}
function authResponse(res, user) {
  setSessionCookie(res, issueToken(user));
  res.json({ user:safeUser(user) });
}

// Bootstrap the first administrator once. Never expose an admin-registration endpoint.
if (process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
  const username = process.env.ADMIN_USERNAME.trim().toLowerCase();
  let admin = accountStore.users.find(u => u.username.toLowerCase() === username);
  if (!admin) {
    const credentials = hashPassword(process.env.ADMIN_PASSWORD);
    admin = { id:crypto.randomUUID(), username, ...credentials, role:'admin',
      tokenVersion:0, createdAt:Date.now(), kills:0, deaths:0, wins:0, money:800, banned:false };
    accountStore.users.push(admin); saveAccounts();
    console.log('Initial administrator account created:', username);
  } else if (admin.role !== 'admin') {
    admin.role = 'admin'; saveAccounts();
  }
}


const authAttempts = new Map();
function authRateLimited(req) {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let state = authAttempts.get(key);
  if (!state || now - state.startedAt > 15 * 60 * 1000) state = { startedAt:now, count:0 };
  state.count++;
  authAttempts.set(key, state);
  if (authAttempts.size > 5000) {
    for (const [k,v] of authAttempts) if (now - v.startedAt > 15*60*1000) authAttempts.delete(k);
  }
  return state.count > 12;
}

app.post('/api/auth/register', (req, res) => {
  if (authRateLimited(req)) return res.status(429).json({ error:'Слишком много попыток. Попробуйте через 15 минут.' });
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!/^[a-zA-Z0-9_]{3,16}$/.test(username))
    return res.status(400).json({ error:'Ник: 3–16 символов, латиница, цифры и _' });
  if (password.length < 8 || password.length > 128)
    return res.status(400).json({ error:'Пароль должен содержать от 8 до 128 символов' });
  if (accountStore.users.some(u => u.username.toLowerCase() === username.toLowerCase()))
    return res.status(409).json({ error:'Такой ник уже занят' });
  if (accountStore.users.length >= 10000) return res.status(503).json({ error:'Регистрация временно закрыта' });
  const credentials = hashPassword(password);
  const user = { id:crypto.randomUUID(), username, ...credentials, role:'user',
    tokenVersion:0, createdAt:Date.now(), kills:0, deaths:0, wins:0, banned:false };
  accountStore.users.push(user); saveAccounts(); authResponse(res, user);
});
app.post('/api/auth/login', (req, res) => {
  if (authRateLimited(req)) return res.status(429).json({ error:'Слишком много попыток. Попробуйте через 15 минут.' });
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = accountStore.users.find(u => u.username.toLowerCase() === username);
  if (!user || !verifyPassword(password, user)) return res.status(401).json({ error:'Неверный ник или пароль' });
  if (user.banned) return res.status(403).json({ error:'Аккаунт заблокирован' });
  user.lastSeen = Date.now(); saveAccounts(); authResponse(res, user);
});
app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'mini_cs2_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok:true });
});
app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user:safeUser(req.user) }));
app.get('/api/profile', requireAuth, (req, res) => res.json({ user:safeUser(req.user), catalog:SKIN_CATALOG }));
app.post('/api/inventory/equip', requireAuth, (req, res) => {
  const skinId = String(req.body?.skinId || '');
  const skin = SKIN_CATALOG.find(item => item.id === skinId);
  if (!skin) return res.status(400).json({ error:'Неизвестный скин' });
  const owned = Array.isArray(req.user.skins) && req.user.skins.some(item => item.id === skinId);
  if (!owned) return res.status(403).json({ error:'Этого скина нет в вашем инвентаре' });
  req.user.equippedSkins = req.user.equippedSkins && typeof req.user.equippedSkins === 'object' ? req.user.equippedSkins : {};
  req.user.equippedSkins[skin.weapon] = skin.id;
  saveAccounts();
  const activePlayer = [...players.values()].find(p => p.accountId === req.user.id && p.weapon === skin.weapon);
  if (activePlayer) { activePlayer.weaponSkin = skin.id; io.to(activePlayer.id).emit('skinEquipped', { weapon:skin.weapon, weaponSkin:skin.id }); }
  res.json({ user:safeUser(req.user) });
});
app.post('/api/inventory/unequip', requireAuth, (req, res) => {
  const weapon = String(req.body?.weapon || '');
  if (!WEAPON_IDS.has(weapon)) return res.status(400).json({ error:'Неизвестное оружие' });
  req.user.equippedSkins = req.user.equippedSkins && typeof req.user.equippedSkins === 'object' ? req.user.equippedSkins : {};
  delete req.user.equippedSkins[weapon];
  saveAccounts();
  const activePlayer = [...players.values()].find(p => p.accountId === req.user.id && p.weapon === weapon);
  if (activePlayer) { activePlayer.weaponSkin = null; io.to(activePlayer.id).emit('skinEquipped', { weapon, weaponSkin:null }); }
  res.json({ user:safeUser(req.user) });
});
app.get('/api/leaderboard', (req, res) => res.json(accountStore.users
  .filter(u => !u.banned).sort((a,b) => b.kills-a.kills).slice(0,50).map(safeUser)));
app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) =>
  res.json({ users:accountStore.users.map(safeUser), skins:SKIN_CATALOG }));
app.patch('/api/admin/users/:id', requireAuth, requireAdmin, (req, res) => {
  const target = findUser(req.params.id);
  if (!target) return res.status(404).json({ error:'Игрок не найден' });
  if (target.id === req.user.id && (req.body?.banned === true || req.body?.role === 'user'))
    return res.status(400).json({ error:'Нельзя снять собственные права или заблокировать себя' });
  if (Number.isInteger(req.body?.addMoney) && req.body.addMoney >= 1 && req.body.addMoney <= 16000) {
    target.money = Math.min(16000, (Number.isFinite(target.money) ? target.money : 800) + req.body.addMoney);
    const online = [...players.values()].find(p => p.accountId === target.id);
    if (online) { online.money = target.money; io.to(online.id).emit('adminMoney', { money:online.money }); }
  }
  if (typeof req.body?.banned === 'boolean') {
    target.banned = req.body.banned;
    target.tokenVersion = (target.tokenVersion || 0) + 1;
    if (target.banned) for (const [sid, sock] of io.of('/').sockets)
      if (sock.data.account?.id === target.id) sock.disconnect(true);
  }
  if (req.body?.role === 'admin' || req.body?.role === 'user') target.role = req.body.role;
  if (typeof req.body?.grantSkin === 'string') {
    const skin = SKIN_CATALOG.find(item => item.id === req.body.grantSkin);
    if (!skin) return res.status(400).json({ error:'Неизвестный скин' });
    target.skins = Array.isArray(target.skins) ? target.skins : [];
    if (!target.skins.some(item => item.id === skin.id)) target.skins.push({ id:skin.id, weapon:skin.weapon, name:skin.name });
  }
  if (typeof req.body?.revokeSkin === 'string') {
    target.skins = (target.skins || []).filter(item => item.id !== req.body.revokeSkin);
    if (target.equippedSkins && typeof target.equippedSkins === 'object') {
      for (const [weapon, id] of Object.entries(target.equippedSkins)) if (id === req.body.revokeSkin) delete target.equippedSkins[weapon];
    }
  }
  saveAccounts(); res.json({ user:safeUser(target) });
});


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
  awp:   { name: 'AWP',      dmgBody: 85, dmgHead: 100, price: 4750, ammo: 10, reserve: 30, rate: 1200, team: 'both' },
  deagle:{ name: 'Desert Eagle',dmgBody: 53, dmgHead: 100, price: 700, ammo: 7, reserve: 35, rate: 350, team: 'both' },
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
    p.weaponSkin = findUser(p.accountId)?.equippedSkins?.[p.weapon] || null;
    p.ammo = WEAPONS[p.weapon].ammo;
    p.reserve = WEAPONS[p.weapon].reserve;
  }

  const ts = [...players.values()].filter(p => p.team === 'T' && p.alive);
  if (ts.length) ts[Math.floor(Math.random() * ts.length)].hasBomb = true;

  for (const p of players.values()) {
    io.emit('playerMoved', { id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw, alive: p.alive });
    io.to(p.id).emit('roundReset', {
      x: p.x, y: p.y, z: p.z, yaw: p.yaw,
      hp: p.hp, money: p.money, weapon: p.weapon, weaponSkin:p.weaponSkin || null,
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
    if (p.team === winner) {
      p.money = Math.min(16000, p.money + 3250);
      const account = findUser(p.accountId);
      if (account) { account.wins = (account.wins || 0) + 1; account.money = p.money; saveAccounts(); }
    }
    else p.money = Math.min(16000, p.money + 1400);
    const account = findUser(p.accountId); if (account) account.money = p.money;
  }

  saveAccounts();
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

io.use((socket, next) => {
  const user = tokenUser(cookieToken(socket.handshake.headers.cookie || ''));
  if (!user) return next(new Error('AUTH_REQUIRED'));
  socket.data.account = user;
  next();
});

io.on('connection', (socket) => {

  socket.on('join', (data = {}) => {
    if (players.has(socket.id)) return;
    const account = socket.data.account;
    if (!account || account.banned) return socket.disconnect(true);
    const team = pickTeam();
    const sp = spawnPos(team);
    const weapon = defaultWeapon(team);

    const p = {
      id: socket.id,
      accountId: account.id,
      name: account.username,
      team, x: sp.x, y: 0, z: sp.z,
      yaw: team === 'CT' ? Math.PI : 0,
      hp: MAX_HP, alive: true,
      kills: 0, deaths: 0, money: Number.isFinite(account.money) ? account.money : 800,
      weapon, ammo: WEAPONS[weapon].ammo, reserve: WEAPONS[weapon].reserve,
      weaponSkin:account.equippedSkins?.[weapon] || null,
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
      money: p.money, weapon: p.weapon, weaponSkin:p.weaponSkin || null, ammo: p.ammo, reserve: p.reserve, hasBomb: p.hasBomb,
      skins: Array.isArray(account.skins) ? account.skins : [],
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
    if (round.phase === 'freeze') { p.yaw = Number(d.yaw) || 0; socket.broadcast.emit('playerMoved', { id:p.id,x:p.x,y:p.y,z:p.z,yaw:p.yaw }); return; }
    if (round.phase !== 'live') return;
    p.x = clamp(Number(d.x) || 0, -ARENA_HALF, ARENA_HALF);
    p.y = clamp(Number(d.y) || 0, -5, 10);
    p.z = clamp(Number(d.z) || 0, -ARENA_HALF, ARENA_HALF);
    p.yaw = Number(d.yaw) || 0;
    socket.broadcast.emit('playerMoved', { id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw });
  });

  socket.on('shoot', () => {
    const p = players.get(socket.id);
    if (!p || !p.alive || round.phase !== 'live') return;
    const weapon = WEAPONS[p.weapon];
    const now = Date.now();
    if (!weapon || p.ammo <= 0 || now - (p.lastShotAt || 0) < weapon.rate) return;
    p.ammo--;
    p.lastShotAt = now;
    p.lastShotHit = false;
    socket.broadcast.emit('playerShot', { id: socket.id });
  });

  socket.on('hit', (data = {}) => {
    const sh = players.get(socket.id);
    const v = players.get(data.targetId);
    if (!sh || !v || !sh.alive || !v.alive) return;
    if (sh.team === v.team) return;
    if (round.phase !== 'live') return;
    // Damage is only accepted after a server-approved shot; clients cannot emit free hit events.
    if (!sh.lastShotAt || Date.now() - sh.lastShotAt > 350 || sh.lastShotHit) return;
    if (Math.hypot(sh.x - v.x, sh.z - v.z) > 120) return;
    sh.lastShotHit = true;

    const w = WEAPONS[sh.weapon];
    if (!w) return;
    const dmg = data.headshot ? w.dmgHead : w.dmgBody;
    v.hp -= dmg;

    if (v.hp <= 0) {
      v.hp = 0;
      v.alive = false;
      v.deaths++;
      sh.kills++;
      const killerAccount = findUser(sh.accountId);
      const victimAccount = findUser(v.accountId);
      if (killerAccount) { killerAccount.kills++; saveAccounts(); }
      if (victimAccount) { victimAccount.deaths++; saveAccounts(); }
      sh.money = Math.min(16000, sh.money + 300);
      if (killerAccount) { killerAccount.money = sh.money; saveAccounts(); }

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
    const account = findUser(p.accountId); if (account) { account.money = p.money; saveAccounts(); }
    p.weapon = data.weapon;
    p.weaponSkin = findUser(p.accountId)?.equippedSkins?.[data.weapon] || null;
    p.ammo = w.ammo;
    p.reserve = w.reserve;

    io.to(p.id).emit('bought', { money: p.money, weapon: p.weapon, ammo: p.ammo, reserve: p.reserve, weaponSkin:p.weaponSkin });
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
    const account = findUser(p.accountId);
    if (account) { account.lastSeen = Date.now(); saveAccounts(); }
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
