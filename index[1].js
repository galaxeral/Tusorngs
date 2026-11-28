const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");

const scryptAsync = promisify(crypto.scrypt);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, methods: ["GET", "POST"] },
  pingInterval: 25000,
  pingTimeout: 20000,
  // Profile images up to 10 MB become ~14 MB as base64 data URLs.
  maxHttpBufferSize: 14 * 1024 * 1024
});

const PORT = Number(process.env.PORT) || 13520;
const PUBLIC_DIR = path.join(__dirname, "public");
const DB_FILE = path.join(__dirname, "database.json");

/* -------------------------------------------------------------------------- */
/* Admin accounts                                                             */
/* -------------------------------------------------------------------------- */
// Only these usernames get the admin panel. Everything is re-checked on the
// server for every admin action; the client flag is cosmetic only.
const ADMIN_NAMES = new Set(["loving", "devlearn"]);

function isAdminName(value) {
  return typeof value === "string" && ADMIN_NAMES.has(value.trim().toLowerCase());
}

/* -------------------------------------------------------------------------- */
/* Profiles, badges and mini games                                             */
/* -------------------------------------------------------------------------- */
// Badge ids are stored in the database; labels stay in the client UI.
const BADGES = new Set(["collector", "champion", "voidwalker"]);
const COLLECTOR_WIN_TARGET = 3;

const MINIGAME_REQUIRED_PLAYERS = Object.freeze({ parkour: 1, meteor_rush: 3 });
const MINIGAME_MAX_PLAYERS = 100;
const MINIGAME_COUNTDOWN_MS = 16000;

function requiredPlayersFor(game) {
  return MINIGAME_REQUIRED_PLAYERS[game] || MINIGAME_REQUIRED_PLAYERS.meteor_rush;
}
const MINIGAME_PAD = { x: 0, y: 0, z: 5 };
const MINIGAME_LOBBY_PAD = { x: -90, y: 0, z: 90 };
const METEOR_RUSH_DURATION_MS = 60000;
const METEOR_RUSH_TARGET_SCORE = 10;
const METEOR_RUSH_SHARD_INTERVAL_MS = 1300;
const METEOR_RUSH_SHARD_LIFETIME_MS = 12000;
const METEOR_RUSH_SHARD_FALL_MS = 1200;
const METEOR_RUSH_COLLECT_RADIUS = 4.2;

/* -------------------------------------------------------------------------- */
/* Passwords                                                                  */
/* -------------------------------------------------------------------------- */
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 100;
const AUTH_MAX_ATTEMPTS = 10; // per socket, per minute
const AUTH_LOCKOUT_MS = 30 * 1000;

// Optional deployment safety: set ADMIN_PASSWORD (both admin names) or
// ADMIN_PASSWORD_LOVING / ADMIN_PASSWORD_DEVLEARN in the environment. When a
// value is present, that admin name can only be logged into with it, and it
// cannot be registered with a different password.
const ADMIN_PASSWORD_ENV = new Map();
for (const name of ADMIN_NAMES) {
  const perName = process.env["ADMIN_PASSWORD_" + name.toUpperCase()];
  const shared = process.env.ADMIN_PASSWORD;
  const value = perName || shared;
  if (typeof value === "string" && value.length > 0) {
    ADMIN_PASSWORD_ENV.set(name, value);
  }
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, 64);
  return { salt, hash: Buffer.from(derived).toString("hex") };
}

async function verifyPassword(password, salt, hash) {
  try {
    if (typeof salt !== "string" || typeof hash !== "string") return false;
    const derived = Buffer.from(await scryptAsync(password, salt, 64));
    const expected = Buffer.from(hash, "hex");
    return expected.length === derived.length && crypto.timingSafeEqual(derived, expected);
  } catch (error) {
    return false;
  }
}

function passwordMatchesEnv(password, expected) {
  const supplied = Buffer.from(String(password), "utf8");
  const target = Buffer.from(String(expected), "utf8");
  return supplied.length === target.length && crypto.timingSafeEqual(supplied, target);
}

function findPlayerByName(name) {
  if (!name) return null;
  const lower = name.toLowerCase();
  for (const key of Object.keys(db.players)) {
    if (key.toLowerCase() !== lower) continue;
    const player = db.players[key];
    if (player && typeof player === "object") return player;
  }
  return null;
}

function takeAuthAttempt(socket) {
  const now = Date.now();
  let state = socket.data.authState;
  if (!state || now > state.resetAt) {
    state = { attempts: 0, resetAt: now + 60 * 1000, blockedUntil: 0 };
  }
  if (state.blockedUntil > now) {
    socket.data.authState = state;
    return { ok: false, waitMs: state.blockedUntil - now };
  }
  state.attempts += 1;
  if (state.attempts > AUTH_MAX_ATTEMPTS) {
    state.blockedUntil = now + AUTH_LOCKOUT_MS;
    socket.data.authState = state;
    return { ok: false, waitMs: AUTH_LOCKOUT_MS };
  }
  socket.data.authState = state;
  return { ok: true };
}

function resetAuthAttempts(socket) {
  socket.data.authState = null;
}


/* -------------------------------------------------------------------------- */
/* Roll cooldown                                                              */
/* -------------------------------------------------------------------------- */
const NORMAL_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutes for normal players
const FAST_COOLDOWN_MS = 2 * 1000; // 2 seconds, toggled from the admin panel

/* -------------------------------------------------------------------------- */
/* Rarities                                                                   */
/* -------------------------------------------------------------------------- */
// Rolls draw a whole number from 1..5,000,000. Every rarity below owns an exact
// slice of that range, so "1 in N" is the true chance. The final "Coal" tier
// takes whatever is left over (about 1 in 3.5) and is the junk roll.
const ROLL_RANGE = 5000000;

// Colours are monochrome for THE VOID UPDATE; names, order, and odds are unchanged.
const RARITIES = [
  { name: "Tuso", chance: 5000000, color: "#ffffff" },
  { name: "Impossible", chance: 2500000, color: "#fafafa" },
  { name: "Glitched", chance: 1250000, color: "#f4f4f4" },
  { name: "Secret", chance: 1000000, color: "#eeeeee" },
  { name: "Omega", chance: 625000, color: "#e8e8e8" },
  { name: "Ethereal", chance: 500000, color: "#e2e2e2" },
  { name: "Transcendent", chance: 250000, color: "#dcdcdc" },
  { name: "Galactic", chance: 125000, color: "#d6d6d6" },
  { name: "Cosmic", chance: 100000, color: "#d0d0d0" },
  { name: "Nebula", chance: 62500, color: "#c8c8c8" },
  { name: "Celestial", chance: 50000, color: "#c0c0c0" },
  { name: "Astral", chance: 25000, color: "#b8b8b8" },
  { name: "Divine", chance: 10000, color: "#b0b0b0" },
  { name: "Mythic", chance: 5000, color: "#a8a8a8" },
  { name: "Super Legendary", chance: 2500, color: "#a0a0a0" },
  { name: "Legendary", chance: 1000, color: "#989898" },
  { name: "Super Epic", chance: 500, color: "#909090" },
  { name: "Epic", chance: 250, color: "#888888" },
  { name: "Super Rare", chance: 100, color: "#808080" },
  { name: "Rare", chance: 50, color: "#787878" },
  { name: "Uncommon", chance: 25, color: "#707070" },
  { name: "Sparkle", chance: 20, color: "#686868" },
  { name: "Frost", chance: 16, color: "#606060" },
  { name: "Plain", chance: 10, color: "#585858" },
  { name: "Scrap", chance: 8, color: "#505050" },
  { name: "Common", chance: 5, color: "#484848" },
  { name: "Coal", chance: null, color: "#3f3f3f" }
];

// Give each rarity an exact numeric slice of 1..5,000,000.
let rangeCursor = 1;
for (const rarity of RARITIES) {
  if (!(Number(rarity.chance) > 0)) continue;
  const span = Math.max(1, Math.round(ROLL_RANGE / rarity.chance));
  rarity.start = rangeCursor;
  rarity.end = rangeCursor + span - 1;
  rangeCursor = rarity.end + 1;
}

const coalTier = RARITIES[RARITIES.length - 1];
coalTier.start = rangeCursor;
coalTier.end = ROLL_RANGE;
{
  const coalSpan = ROLL_RANGE - rangeCursor + 1;
  coalTier.chance = ROLL_RANGE / Math.max(1, coalSpan);
}
if (rangeCursor > ROLL_RANGE) {
  console.warn("Rarity table is larger than the roll range; check the chance list.");
}

const RARITY_BY_NAME = new Map(RARITIES.map(rarity => [rarity.name, rarity]));

function rollRarity() {
  const ticket = 1 + Math.floor(Math.random() * ROLL_RANGE);
  for (const rarity of RARITIES) {
    if (rarity.start !== undefined && ticket >= rarity.start && ticket <= rarity.end) {
      return rarity;
    }
  }
  return coalTier;
}

/* -------------------------------------------------------------------------- */
/* Database                                                                   */
/* -------------------------------------------------------------------------- */
let db = { players: {}, settings: {} };
try {
  if (fs.existsSync(DB_FILE)) {
    const rawDB = fs.readFileSync(DB_FILE, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(rawDB);
    if (parsed && parsed.players && typeof parsed.players === "object") db = parsed;
  }
} catch (error) {
  console.error("Could not read database.json; starting with an empty database:", error);
}
if (!db.settings || typeof db.settings !== "object") db.settings = {};
if (!db.players || typeof db.players !== "object") db.players = {};
if (!db.settings.ipRegistrationBypass || typeof db.settings.ipRegistrationBypass !== "object") {
  db.settings.ipRegistrationBypass = {};
}
if (!db.friendships || typeof db.friendships !== "object") db.friendships = {};
if (!db.friendRequests || typeof db.friendRequests !== "object") db.friendRequests = {};
if (!db.directMessages || typeof db.directMessages !== "object") db.directMessages = {};
let fastCooldown = db.settings.fastCooldown === true;

// Five minutes by default. TUSO_RITUAL_MS is only for local testing.
const TUSO_RITUAL_DURATION_MS = Math.max(
  30000,
  Number(process.env.TUSO_RITUAL_MS) || 5 * 60 * 1000
);
let activeTusoRitual = null;
let ritualEndTimer = null;
let ritualStage2Timer = null;
let ritualMeteorTimer = null;
const ritualMeteorTimeouts = new Set();
const activeMeteorDrops = new Map();

// Final-minute battle phase.
const BATTLE_READY_LEAD_MS = 60000;
const BATTLE_READY_WINDOW_MS = 15000;
const BATTLE_COUNTDOWN_MS = 3500;
const BATTLE_CRAZY_INTERVAL_MS = 1800;
const BATTLE_FALL_MS = 1200;
const BATTLE_HIT_RADIUS = 6.5;
const BATTLE_HIT_COOLDOWN_MS = 350;
const BATTLE_HIT_DAMAGE = 20;
const BATTLE_MAX_HP = 100;
const POSITION_HISTORY_MS = 2500;
const BATTLE_METEOR_POOL = RARITIES.filter(rarity =>
  String(rarity.name).toLowerCase() !== "tuso" && Number(rarity.chance) >= 5000
);
let battleReadyPhase = false;
let battleActive = false;
let battleCombatAt = 0;
let battleReadyTimer = null;
let battleStartTimer = null;
let battleWaiting = new Set();
let battleReadyVotes = new Set();

// The transformed moon triggers a meteor shower. Drops are collectible event
// rewards: they never grant Tuso and never touch normal roll counts or RNG.
const METEOR_STAGE_DELAY_MS = 30000;
const METEOR_INTERVAL_MS = 12000;
const METEOR_FALL_MS = 2200;
const METEOR_DROP_LIFETIME_MS = 90000;
const METEOR_COLLECT_RADIUS = 9;
const METEOR_POOL = RARITIES.filter(rarity =>
  String(rarity.name).toLowerCase() !== "tuso" && Number(rarity.chance) >= 50
);

function publicMeteorDrop(drop) {
  return {
    id: drop.id,
    rarity: drop.rarity,
    chance: drop.chance,
    color: drop.color,
    x: drop.x,
    z: drop.z,
    createdAt: drop.createdAt,
    expiresAt: drop.expiresAt
  };
}

function clearMeteorDrops() {
  for (const drop of activeMeteorDrops.values()) {
    clearTimeout(drop.expireTimer);
    ritualMeteorTimeouts.delete(drop.expireTimer);
  }
  activeMeteorDrops.clear();
}

function clearRitualEventTimers() {
  clearTimeout(ritualStage2Timer);
  ritualStage2Timer = null;
  clearInterval(ritualMeteorTimer);
  ritualMeteorTimer = null;
  clearTimeout(battleReadyTimer);
  battleReadyTimer = null;
  clearTimeout(battleStartTimer);
  battleStartTimer = null;
  battleReadyPhase = false;
  battleActive = false;
  battleCombatAt = 0;
  battleWaiting.clear();
  battleReadyVotes.clear();
  for (const player of Object.values(db.players)) {
    if (!player || typeof player !== "object") continue;
    player.battleHp = BATTLE_MAX_HP;
    player.battleAlive = true;
  }
  for (const timer of ritualMeteorTimeouts) clearTimeout(timer);
  ritualMeteorTimeouts.clear();
  clearMeteorDrops();
}

function broadcastBattleReady() {
  io.emit("battle_ready_update", {
    ready: [...battleReadyVotes],
    waiting: [...battleWaiting],
    total: battleWaiting.size
  });
}

function beginBattleReady() {
  if (!activeTusoRitual || activeTusoRitual.endsAt <= Date.now()) return;
  battleWaiting = new Set(online.keys());
  battleReadyVotes = new Set();
  battleReadyPhase = true;
  io.emit("battle_ready_phase", {
    endsAt: activeTusoRitual.endsAt,
    windowMs: BATTLE_READY_WINDOW_MS,
    players: [...battleWaiting]
  });
  broadcastBattleReady();
  // Solo players don't have to wait for imaginary teammates.
  battleReadyTimer = setTimeout(
    startBattle,
    battleWaiting.size <= 1 ? 1200 : BATTLE_READY_WINDOW_MS
  );
  console.log("[event] final-minute ready check started");
}

function markBattleReady(username) {
  if (!battleReadyPhase || !battleWaiting.has(username)) return;
  battleReadyVotes.add(username);
  broadcastBattleReady();
  if (battleReadyVotes.size >= battleWaiting.size) startBattle();
}

function startBattle() {
  if (battleActive) return;
  clearTimeout(battleReadyTimer);
  battleReadyTimer = null;
  battleReadyPhase = false;
  battleActive = true;
  const now = Date.now();
  battleCombatAt = now + BATTLE_COUNTDOWN_MS;

  for (const [username] of online) {
    const player = db.players[username];
    if (!player) continue;
    player.battleHp = BATTLE_MAX_HP;
    player.battleAlive = true;
  }

  clearInterval(ritualMeteorTimer);
  ritualMeteorTimer = setInterval(emitRitualMeteor, BATTLE_CRAZY_INTERVAL_MS);
  emitRitualMeteor();
  emitRitualMeteor();

  io.emit("battle_start", {
    startedAt: now,
    combatAt: battleCombatAt,
    endsAt: activeTusoRitual ? activeTusoRitual.endsAt : now + 60000
  });
  console.log("[event] battle began — rare meteor frenzy");
}

function battleStateFor(username) {
  return {
    active: battleActive,
    readyPhase: battleReadyPhase,
    combatAt: battleCombatAt,
    hp: (db.players[username] && Number(db.players[username].battleHp)) || BATTLE_MAX_HP,
    alive: !db.players[username] || db.players[username].battleAlive !== false,
    ready: battleReadyVotes.has(username),
    readyPlayers: [...battleReadyVotes],
    waiting: [...battleWaiting]
  };
}

function endBattle() {
  if (!battleActive && !battleReadyPhase) return;
  clearTimeout(battleReadyTimer);
  battleReadyTimer = null;
  battleReadyPhase = false;
  battleActive = false;
  battleCombatAt = 0;
  battleWaiting.clear();
  battleReadyVotes.clear();
  for (const player of Object.values(db.players)) {
    if (!player || typeof player !== "object") continue;
    player.battleHp = BATTLE_MAX_HP;
    player.battleAlive = true;
  }
  io.emit("battle_end", { endedAt: Date.now() });
  console.log("[event] battle ended — everyone respawned");
}

function positionAtTime(player, time) {
  const history = player && player.positionHistory;
  if (!Array.isArray(history) || !history.length) return null;
  let best = null;
  for (const entry of history) {
    if (entry.t > time) break;
    best = entry;
  }
  return best;
}

function handleBattleAttack(socket, username, data) {
  if (!battleActive || Date.now() < battleCombatAt) return;
  const attacker = db.players[username];
  if (!attacker || attacker.battleAlive === false) return;
  const now = Date.now();
  if (now - (socket.data.lastBattleAttackAt || 0) < BATTLE_HIT_COOLDOWN_MS) return;
  socket.data.lastBattleAttackAt = now;
  io.emit("battle_attack", { username });

  // Use the attacker's live swing position instead of the last 10Hz move tick.
  const payload = data && typeof data === "object" ? data : {};
  const givenX = Number(payload.x);
  const givenZ = Number(payload.z);
  const givenRotation = Number(payload.rotation);
  const ax = Number.isFinite(givenX) ? Math.max(-500, Math.min(500, givenX)) : (Number(attacker.x) || 0);
  const az = Number.isFinite(givenZ) ? Math.max(-500, Math.min(500, givenZ)) : (Number(attacker.z) || 0);
  const facing = Number.isFinite(givenRotation) ? givenRotation : (Number(attacker.rotation) || 0);
  attacker.x = ax;
  attacker.z = az;
  attacker.rotation = facing;

  // Lag compensation: check targets where the attacker actually saw them.
  const ping = Math.max(0, Math.min(400,
    Number(payload.ping) || Number(socket.data.pingMs) || 0
  ));
  const rewindTo = now - ping - 60;
  let targetName = null;
  let bestDistance = BATTLE_HIT_RADIUS;

  for (const [name] of online) {
    if (name === username) continue;
    const target = db.players[name];
    if (!target || target.battleAlive === false) continue;
    const past = positionAtTime(target, rewindTo);
    const tx = past ? past.x : (Number(target.x) || 0);
    const tz = past ? past.z : (Number(target.z) || 0);
    const dx = tx - ax;
    const dz = tz - az;
    const distance = Math.hypot(dx, dz);
    if (distance > bestDistance || distance < 0.01) continue;
    // Wider cone so a slightly laggy swing still counts in front.
    const dot = (Math.sin(facing) * dx + Math.cos(facing) * dz) / distance;
    if (dot < -0.2) continue;
    targetName = name;
    bestDistance = distance;
  }
  if (!targetName) return;

  const target = db.players[targetName];
  target.battleHp = Math.max(0, Number(target.battleHp) - BATTLE_HIT_DAMAGE);
  io.emit("battle_hit", {
    by: username, target: targetName, hp: target.battleHp, maxHp: BATTLE_MAX_HP
  });
  if (target.battleHp <= 0) {
    target.battleAlive = false;
    io.emit("battle_death", { username: targetName, by: username });
    console.log(`[event] ${targetName} was eliminated by ${username}`);
  }
}

function createMeteorDrop(meteor) {
  const now = Date.now();
  if (!activeTusoRitual || activeTusoRitual.endsAt <= now) return;
  const selected = RARITY_BY_NAME.get(meteor.rarity);
  if (!selected || String(selected.name).toLowerCase() === "tuso") return;

  const drop = {
    id: String(meteor.id),
    rarity: selected.name,
    chance: Number(meteor.chance) || 0,
    color: selected.color,
    x: Number(meteor.x) || 0,
    z: Number(meteor.z) || 0,
    createdAt: now,
    expiresAt: now + METEOR_DROP_LIFETIME_MS,
    expireTimer: null
  };
  drop.expireTimer = setTimeout(() => {
    if (activeMeteorDrops.get(drop.id) !== drop) return;
    ritualMeteorTimeouts.delete(drop.expireTimer);
    activeMeteorDrops.delete(drop.id);
    io.emit("void_meteor_expired", { id: drop.id, reason: "expired" });
  }, METEOR_DROP_LIFETIME_MS);
  ritualMeteorTimeouts.add(drop.expireTimer);
  activeMeteorDrops.set(drop.id, drop);

  io.emit("void_meteor_drop", publicMeteorDrop(drop));
  console.log(`[event] meteor drop ${drop.rarity} (1/${drop.chance}) landed at ${drop.x},${drop.z}`);
}

function collectMeteorDrop(socket, username, rawId) {
  const id = typeof rawId === "string" ? rawId : String(rawId || "");
  const drop = activeMeteorDrops.get(id);
  if (!drop) return;
  const player = db.players[username];
  if (!player) return;

  const now = Date.now();
  if (now > drop.expiresAt) {
    ritualMeteorTimeouts.delete(drop.expireTimer);
    activeMeteorDrops.delete(id);
    io.emit("void_meteor_expired", { id, reason: "expired" });
    return;
  }

  // The client only emits a collect request when the avatar is physically on
  // the drop. Do not reject it from a possibly stale 10Hz position snapshot.
  clearTimeout(drop.expireTimer);
  ritualMeteorTimeouts.delete(drop.expireTimer);
  activeMeteorDrops.delete(id);
  io.emit("void_meteor_collected", { id, username });

  const selected = RARITY_BY_NAME.get(drop.rarity);
  if (!selected || String(selected.name).toLowerCase() === "tuso") return;
  const chance = Number(drop.chance) || 0;
  const improved = chance > (Number(player.bestChance) || 0);
  if (improved) {
    player.bestRoll = selected.name;
    player.bestChance = chance;
    saveDB();
  }

  socket.emit("roll_result", {
    player: username,
    name: selected.name,
    chance,
    color: selected.color,
    isNewBest: improved,
    isMeteorDrop: true,
    totalRolls: Number(player.totalRolls) || 0,
    lastRoll: Number(player.lastRoll) || 0,
    nextRollAt: nextRollAtFor(player),
    cooldownMs: currentCooldownMs()
  });
  socket.emit("player_stats", playerStatsFor(player));
  io.emit("leaderboard_update", leaderboard());
  io.emit("chat_message", {
    username: "VOID",
    message: `${username} collected ${selected.name} (1 in ${chance}) from a meteor drop.`,
    timestamp: now
  });
  console.log(`[event] ${username} collected meteor drop ${selected.name} (1/${chance})`);
}

// Use the real rarity odds for meteor rewards instead of picking uniformly
// from the list (which made Impossible/Secret drops far too common). Tuso is
// excluded; the battle pool only contains genuinely hard-to-get rolls.
function rollMeteorRarity(pool) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const selected = rollRarity();
    if (pool.includes(selected)) return selected;
  }
  return pool[pool.length - 1];
}

function emitRitualMeteor() {
  const now = Date.now();
  if (!activeTusoRitual || activeTusoRitual.endsAt <= now) return;
  const pool = battleActive ? BATTLE_METEOR_POOL : METEOR_POOL;
  const fallMs = battleActive ? BATTLE_FALL_MS : METEOR_FALL_MS;
  const selected = rollMeteorRarity(pool);
  const meteor = {
    id: `${now}-${Math.floor(Math.random() * 100000)}`,
    x: Math.round((Math.random() * 2 - 1) * 26 * 10) / 10,
    z: Math.round((Math.random() * 2 - 1) * 26 * 10) / 10,
    rarity: selected.name,
    chance: Number(selected.chance) || 50,
    color: selected.color,
    fallMs,
    startedAt: now,
    impactAt: now + fallMs
  };
  io.emit("void_meteor", meteor);
  const timer = setTimeout(() => {
    ritualMeteorTimeouts.delete(timer);
    createMeteorDrop(meteor);
  }, fallMs + 60);
  ritualMeteorTimeouts.add(timer);
  console.log(`[event] meteor ${meteor.rarity} (1/${meteor.chance}) falls toward ${meteor.x},${meteor.z}`);
}

function startTusoRitual(playerName) {
  const now = Date.now();
  if (activeTusoRitual && activeTusoRitual.endsAt > now) return;
  activeTusoRitual = {
    startedAt: now,
    endsAt: now + TUSO_RITUAL_DURATION_MS,
    durationMs: TUSO_RITUAL_DURATION_MS,
    player: String(playerName || "A player")
  };
  clearRitualEventTimers();
  ritualEndTimer = setTimeout(() => {
    endBattle();
    clearRitualEventTimers();
    activeTusoRitual = null;
    io.emit("tuso_ritual_end", { endedAt: Date.now() });
    console.log("[event] TUSO ritual ended");
  }, TUSO_RITUAL_DURATION_MS + 50);

  // One minute before the event ends, everyone must click READY.
  battleStartTimer = setTimeout(
    beginBattleReady,
    Math.max(1000, TUSO_RITUAL_DURATION_MS - BATTLE_READY_LEAD_MS)
  );

  // At 30 seconds the moon transforms and the sky starts dropping meteors.
  ritualStage2Timer = setTimeout(() => {
    if (!activeTusoRitual || activeTusoRitual.endsAt <= Date.now()) return;
    io.emit("void_ritual_stage2", { at: Date.now(), endsAt: activeTusoRitual.endsAt });
    emitRitualMeteor();
    ritualMeteorTimer = setInterval(emitRitualMeteor, METEOR_INTERVAL_MS);
    console.log("[event] the moon transformed — meteor shower begun");
  }, Math.min(METEOR_STAGE_DELAY_MS, Math.max(1000, TUSO_RITUAL_DURATION_MS - 2000)));

  io.emit("tuso_ritual_start", activeTusoRitual);
  console.log(`[event] TUSO ritual started by ${activeTusoRitual.player} for ${Math.round(TUSO_RITUAL_DURATION_MS / 1000)}s`);
}


// Migrate older saves where chance was stored as a probability (0.01)
// instead of the denominator (100), and fill in fields added later.
for (const player of Object.values(db.players)) {
  if (!player || typeof player !== "object") continue;
  const oldChance = Number(player.bestChance);
  if (Number.isFinite(oldChance) && oldChance > 0 && oldChance < 1) {
    player.bestChance = Math.round(1 / oldChance);
  }
  player.totalRolls = Math.max(0, Math.floor(Number(player.totalRolls) || 0));
  if (!Array.isArray(player.adminPendingRewards)) player.adminPendingRewards = [];
  if (!player.profile || typeof player.profile !== "object") {
    player.profile = { bannerUrl: "", pfpUrl: "" };
  }
  player.profile.bannerUrl = typeof player.profile.bannerUrl === "string" ? player.profile.bannerUrl : "";
  player.profile.pfpUrl = typeof player.profile.pfpUrl === "string" ? player.profile.pfpUrl : "";
  if (!Array.isArray(player.badges)) player.badges = [];
  player.badges = [...new Set(player.badges.filter(badge => BADGES.has(badge)))];
  player.minigameWins = Math.max(0, Math.floor(Number(player.minigameWins) || 0));
  player.title = typeof player.title === "string" ? player.title : null;
  player.registrationIp = typeof player.registrationIp === "string" ? player.registrationIp : null;
  player.createdAt = Number(player.createdAt) || 0;
  player.lastSeen = Number(player.lastSeen) || 0;
}

let saveTimer = null;
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tempFile = DB_FILE + ".tmp";
    try {
      fs.writeFileSync(tempFile, JSON.stringify(db, null, 2));
      fs.renameSync(tempFile, DB_FILE);
    } catch (error) {
      console.error("Database save failed:", error);
    }
  }, 100);
}

function flushDB() {
  clearTimeout(saveTimer);
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (error) {
    console.error("Database flush failed:", error);
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */
const online = new Map(); // username -> socket id
const socketUsers = new Map(); // socket id -> username
const chatHistory = [];
const CHAT_MAX_LENGTH = 180;
const CHAT_COOLDOWN_MS = 900;
const DM_MAX_LENGTH = 500;
const DM_HISTORY_MAX = 200;
const FRIEND_REQUEST_LIMIT = 40;
const DM_COOLDOWN_MS = 220;

/* -------------------------------------------------------------------------- */
function currentCooldownMs() {
  return fastCooldown ? FAST_COOLDOWN_MS : NORMAL_COOLDOWN_MS;
}

function nextRollAtFor(player) {
  const lastRoll = Number(player.lastRoll) || 0;
  return lastRoll > 0 ? lastRoll + currentCooldownMs() : 0;
}

function ensurePlayer(username) {
  let player = db.players[username];
  if (!player) {
    player = db.players[username] = {
      username,
      x: 0, y: 0, z: 5, rotation: 0, color: 0xff3366,
      bestRoll: null, bestChance: 0, lastRoll: 0, totalRolls: 0,
      profile: { bannerUrl: "", pfpUrl: "" }, badges: [], minigameWins: 0,
      title: null, registrationIp: null,
      createdAt: Date.now(), lastSeen: Date.now()
    };
  }
  player.username = username;
  player.totalRolls = Math.max(0, Math.floor(Number(player.totalRolls) || 0));
  if (!Array.isArray(player.adminPendingRewards)) player.adminPendingRewards = [];
  if (!player.profile || typeof player.profile !== "object") {
    player.profile = { bannerUrl: "", pfpUrl: "" };
  }
  if (!Array.isArray(player.badges)) player.badges = [];
  player.badges = [...new Set(player.badges.filter(badge => BADGES.has(badge)))];
  player.minigameWins = Math.max(0, Math.floor(Number(player.minigameWins) || 0));
  player.title = typeof player.title === "string" ? player.title : null;
  player.registrationIp = typeof player.registrationIp === "string" ? player.registrationIp : null;
  player.createdAt = Number(player.createdAt) || Date.now();
  return player;
}

function publicPlayer(player) {
  return {
    username: player.username,
    x: Number(player.x) || 0,
    y: Math.max(0, Math.min(6, Number(player.y) || 0)),
    z: Number(player.z) || 5,
    rotation: Number(player.rotation) || 0,
    color: Number(player.color) || 0xff3366,
    title: typeof player.title === "string" ? player.title : null,
    badges: Array.isArray(player.badges) ? [...player.badges] : [],
    profile: {
      bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
      pfpUrl: String((player.profile && player.profile.pfpUrl) || ""),
    }
  };
}

function onlinePlayersSnapshot() {
  const result = {};
  for (const [username] of online) {
    const player = db.players[username];
    if (player) result[username] = publicPlayer(player);
  }
  return result;
}

function playerStatsFor(player) {
  const rarity = player.bestRoll ? RARITY_BY_NAME.get(player.bestRoll) : null;
  return {
    username: player.username,
    bestRoll: player.bestRoll || null,
    bestChance: Number(player.bestChance) || 0,
    bestColor: rarity ? rarity.color : "#e6e6e6",
    totalRolls: Number(player.totalRolls) || 0,
    lastRoll: Number(player.lastRoll) || 0,
    nextRollAt: nextRollAtFor(player),
    cooldownMs: currentCooldownMs(),
    online: online.has(player.username),
    isAdmin: isAdminName(player.username),
    profile: {
      bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
      pfpUrl: String((player.profile && player.profile.pfpUrl) || ""),
    },
    badges: Array.isArray(player.badges) ? [...player.badges] : [],
    title: typeof player.title === "string" ? player.title : null,
    minigameWins: Math.max(0, Math.floor(Number(player.minigameWins) || 0)),
    createdAt: Number(player.createdAt) || 0,
    lastSeen: Number(player.lastSeen) || 0
  };
}

function leaderboard() {
  return Object.values(db.players)
    .filter(player => player && player.bestRoll && Number(player.bestChance) > 0)
    .sort((a, b) => {
      const byChance = Number(b.bestChance) - Number(a.bestChance);
      if (byChance !== 0) return byChance;
      return (Number(b.totalRolls) || 0) - (Number(a.totalRolls) || 0);
    })
    .slice(0, 10)
    .map((player, index) => {
      const rarity = RARITY_BY_NAME.get(player.bestRoll);
      return {
        rank: index + 1,
        username: player.username,
        bestRoll: player.bestRoll,
        bestChance: Number(player.bestChance),
        color: rarity ? rarity.color : "#e6e6e6",
        totalRolls: Number(player.totalRolls) || 0,
      };
    });
}

function gameConfig() {
  return {
    cooldownMs: currentCooldownMs(),
    fastCooldown,
    normalCooldownMs: NORMAL_COOLDOWN_MS,
    fastCooldownMs: FAST_COOLDOWN_MS,
    rarities: RARITIES.map(rarity => ({
      name: rarity.name,
      chance: rarity.chance,
      color: rarity.color
    }))
  };
}

function isAdminSocket(socket, username) {
  return Boolean(username) && online.get(username) === socket.id && isAdminName(username);
}

function sendAck(ack, payload) {
  if (typeof ack === "function") ack(payload);
}

/* -------------------------------------------------------------------------- */
/* Chat filtering                                                             */
/* -------------------------------------------------------------------------- */
// Normalize common evasion patterns (case, accents, punctuation, spaces, leetspeak).
function normalizeChatText(value) {
  return String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[0@]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/[3]/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/[7+]/g, "t")
    .replace(/[^a-z0-9]/g, "")
    .replace(/(.)\1{2,}/g, "$1$1");
}

// Keep the blocked terms private; compare normalized whole words/tokens and
// common disguised spellings. This is a baseline filter, not a substitute for moderation.
const BLOCKED_CHAT_TERMS = new Set([
  "nigger", "niggers", "nigga", "niggas", "nogger",
  "faggot", "fag", "faggots", "kike", "chink", "spic", "wetback",
  "tranny", "retard", "retarded"
]);
function containsBlockedSlur(message) {
  const words = String(message).split(/\s+/).map(normalizeChatText).filter(Boolean);
  const compact = normalizeChatText(message);
  return words.some(word => BLOCKED_CHAT_TERMS.has(word)) ||
    [...BLOCKED_CHAT_TERMS].some(term => compact.includes(term));
}

function safeUsername(value) {
  return typeof value === "string" &&
    /^[A-Za-z0-9_]{3,16}$/.test(value.trim())
    ? value.trim()
    : null;
}

/* -------------------------------------------------------------------------- */
/* Friends and direct messages                                                 */
/* -------------------------------------------------------------------------- */
function friendKey(a, b) {
  return [a, b].sort().join("::");
}
function hasFriend(a, b) {
  return Boolean(db.friendships[a] && db.friendships[a][b]);
}
function summaryForUsername(username) {
  const player = db.players[username];
  if (!player) return null;
  return {
    username,
    profile: {
      bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
      pfpUrl: String((player.profile && player.profile.pfpUrl) || "")
    },
    badges: Array.isArray(player.badges) ? [...player.badges] : [],
    title: player.title || null,
    online: online.has(username)
  };
}
function friendSummary(username, viewer) {
  const base = summaryForUsername(username);
  if (!base || !viewer) return base;
  return {
    ...base,
    friend: hasFriend(viewer, username),
    requestIn: Boolean(db.friendRequests[username] && db.friendRequests[username][viewer]),
    requestOut: Boolean(db.friendRequests[viewer] && db.friendRequests[viewer][username])
  };
}
function friendsOf(username) {
  return Object.keys(db.friendships[username] || {})
    .filter(name => name !== username && db.players[name])
    .sort((a, b) => a.localeCompare(b));
}
function incomingRequests(username) {
  return Object.keys(db.friendRequests)
    .filter(from => from !== username && db.players[from] && db.friendRequests[from] && db.friendRequests[from][username])
    .sort((a, b) => a.localeCompare(b));
}
function outgoingRequests(username) {
  return Object.keys(db.friendRequests[username] || {})
    .filter(to => to !== username && db.players[to])
    .sort((a, b) => a.localeCompare(b));
}
function friendsStateFor(username) {
  return {
    friends: friendsOf(username).map(name => friendSummary(name, username)),
    requestsIn: incomingRequests(username).map(name => friendSummary(name, username)),
    requestsOut: outgoingRequests(username).map(name => friendSummary(name, username)),
    players: Object.keys(db.players)
      .filter(name => name !== username)
      .sort((a, b) => a.localeCompare(b))
      .map(name => friendSummary(name, username))
  };
}
function emitFriendsUpdate(username) {
  const socketId = online.get(username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit("friends:update", friendsStateFor(username));
}
function emitPendingFriendRequests(socket, username) {
  for (const name of incomingRequests(username)) {
    const summary = friendSummary(name, username);
    socket.emit("friend_request", { username: name, profile: summary.profile });
  }
}
function cleanDirectMessage(raw) {
  const text = String(raw == null ? "" : raw)
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, DM_MAX_LENGTH);
  return text || null;
}
function directMessagesBetween(a, b) {
  return db.directMessages[friendKey(a, b)] || [];
}
function emitFriendsPresence(username, isOnline) {
  io.emit("friends:presence", { username, online: isOnline });
}
function notifyUser(username, message) {
  const socketId = online.get(username);
  const socket = socketId && io.sockets.sockets.get(socketId);
  if (socket && socket.connected) socket.emit("friend_notice", String(message));
}
function acceptFriendRequest(a, b) {
  if (db.friendRequests[a]) delete db.friendRequests[a][b];
  if (db.friendRequests[b]) delete db.friendRequests[b][a];
  if (!db.friendships[a] || typeof db.friendships[a] !== "object") db.friendships[a] = {};
  if (!db.friendships[b] || typeof db.friendships[b] !== "object") db.friendships[b] = {};
  db.friendships[a][b] = Date.now();
  db.friendships[b][a] = Date.now();
  saveDB();
  emitFriendsUpdate(a);
  emitFriendsUpdate(b);
  notifyUser(b, `${a} is now your friend. You can send messages!`);
  notifyUser(a, `You and ${b} are now friends.`);
}

/* -------------------------------------------------------------------------- */
/* Registration IP and profile helpers                                        */
/* -------------------------------------------------------------------------- */
function socketIp(socket) {
  return String(socket.handshake.address || socket.conn.remoteAddress || "");
}

function normalizeIp(value) {
  let ip = String(value || "").trim();
  // Socket.IO may report IPv4-mapped IPv6 addresses for ordinary IPv4 clients.
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) return mapped[1];
  if (ip === "::1") return "127.0.0.1";
  return ip;
}

function ipBypassEnabled(ipKey) {
  if (!ipKey) return false;
  return db.settings.ipRegistrationBypass[ipKey] === true;
}

function accountOwnerForIp(ipKey, exceptUsername) {
  if (!ipKey) return null;
  for (const player of Object.values(db.players)) {
    if (!player || player.registrationIp !== ipKey) continue;
    if (exceptUsername && player.username === exceptUsername) continue;
    return player.username;
  }
  return null;
}

function sanitizeProfileImage(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return "";
  if (text.length > 14 * 1024 * 1024) return null;
  if (/^https:\/\//i.test(text) || /^http:\/\//i.test(text)) {
    return text.length <= 1000 ? text : null;
  }
  // Small uploaded images are stored as data URLs in the player's own profile.
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(text)) return text;
  return null;
}

function broadcastPlayerProfile(username) {
  const player = db.players[username];
  if (!player) return;
  const data = publicPlayer(player);
  io.emit("player_profile_updated", data);
  // Friends, requesters and pending targets see the new pfp/banner immediately.
  const related = new Set([
    ...friendsOf(username),
    ...incomingRequests(username),
    ...outgoingRequests(username)
  ]);
  for (const name of related) emitFriendsUpdate(name);
}

/* -------------------------------------------------------------------------- */
/* Multiplayer mini game lobby                                                */
/* -------------------------------------------------------------------------- */
// Clicking a mini game puts the player in a lobby. Parkour starts as soon as
// one player is ready; Meteor Rush waits for three players, then starts a
// shared 16-second countdown while more players may still join.
const miniGame = {
  lobby: new Map(), // username -> game id
  lobbyId: { parkour: 0, meteor_rush: 0 },
  countdown: null, // { game, endsAt, timer }
  active: null // { game, participants, scores, shards, endsAt, timers, ... }
};

function isAuthedSocket(socket, username) {
  return Boolean(username) && online.get(username) === socket.id;
}

function miniGamePlayers(game) {
  const names = [];
  for (const [name, activeGame] of miniGame.lobby) {
    if (activeGame === game && online.has(name)) names.push(name);
  }
  return names;
}

function miniGameSocket(name) {
  const id = online.get(name);
  return id ? io.sockets.sockets.get(id) : null;
}

function emitMiniGameLobby(game) {
  const players = miniGamePlayers(game);
  const data = {
    game,
    players,
    count: players.length,
    max: MINIGAME_MAX_PLAYERS,
    required: requiredPlayersFor(game),
    lobbyId: miniGame.lobbyId[game],
    countdown: miniGame.countdown && miniGame.countdown.game === game
      ? { endsAt: miniGame.countdown.endsAt, ms: MINIGAME_COUNTDOWN_MS }
      : null
  };
  for (const name of players) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:lobby", data);
  }

  // Everyone in the main void or parkour sees the invitation with the live
  // player count. Players already in a lobby/game or the Tuso battle do not.
  const canInvite = !miniGame.active && !(miniGame.countdown && miniGame.countdown.game === game);
  if (!canInvite || players.length === 0 || players.length >= MINIGAME_MAX_PLAYERS) {
    io.emit("minigame:invite_cancel", { game, reason: players.length === 0 ? "EMPTY" : "CLOSED" });
    return;
  }
  for (const [name] of online) {
    if (players.includes(name)) continue;
    if (miniGame.lobby.has(name)) continue;
    if (battleActive || battleReadyPhase) continue;
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:invite_update", data);
  }
}

function cancelMiniGameCountdown(reason) {
  if (!miniGame.countdown) return;
  const game = miniGame.countdown.game;
  clearTimeout(miniGame.countdown.timer);
  miniGame.countdown = null;
  for (const name of miniGamePlayers(game)) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:countdown_cancel", { game, reason });
  }
  emitMiniGameLobby(game);
}

function scheduleMiniGameStart(game) {
  if (miniGame.countdown || miniGame.active) return;
  const players = miniGamePlayers(game);
  const required = requiredPlayersFor(game);
  if (players.length < required) return;

  // Parkour is solo-friendly: one player is enough, so it starts immediately
  // instead of showing a countdown or a "need 3 players" lobby.
  if (game === "parkour") {
    startMiniGame(game);
    return;
  }

  const endsAt = Date.now() + MINIGAME_COUNTDOWN_MS;
  const timer = setTimeout(() => {
    if (miniGame.countdown && miniGame.countdown.game === game) miniGame.countdown = null;
    if (miniGamePlayers(game).length < required) {
      emitMiniGameLobby(game);
      return;
    }
    startMiniGame(game);
  }, MINIGAME_COUNTDOWN_MS);

  miniGame.countdown = { game, endsAt, timer };
  for (const name of players) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:countdown", {
      game,
      endsAt,
      ms: MINIGAME_COUNTDOWN_MS,
      players
    });
  }
  emitMiniGameLobby(game);
  io.emit("minigame:invite_cancel", { game, reason: "STARTED" });
  console.log(`[minigame] ${game} lobby ready — 16 second countdown started`);
}

function clearMiniGameTimers(game) {
  if (!game) return;
  for (const timer of game.timers) clearTimeout(timer);
  game.timers.clear();
  if (game.interval) clearInterval(game.interval);
  game.interval = null;
  if (game.stateInterval) clearInterval(game.stateInterval);
  game.stateInterval = null;
  if (game.shards) {
    for (const shard of game.shards.values()) clearTimeout(shard.expireTimer);
    game.shards.clear();
  }
}

function endMiniGame(winner, reason) {
  const game = miniGame.active;
  if (!game) return;
  clearMiniGameTimers(game);
  miniGame.active = null;

  const scores = {};
  for (const [name, score] of game.scores) scores[name] = score;
  const payload = {
    game: game.game,
    winner: winner || null,
    reason: reason || "TIME",
    scores,
    participants: [...game.participants]
  };

  for (const name of game.participants) {
    const target = miniGameSocket(name);
    if (target) target.emit("minigame:end", payload);
    if (miniGame.lobby.get(name) === game.game) miniGame.lobby.delete(name);
  }
  emitMiniGameLobby(game.game);
  io.emit("minigame:invite_cancel", { game: game.game, reason: "ENDED" });

  if (winner && game.game === "meteor_rush") {
    const player = db.players[winner];
    if (player) {
      player.minigameWins = Math.max(0, Math.floor(Number(player.minigameWins) || 0)) + 1;
      player.title = "METEOR RUSH CHAMPION";
      let earnedBadge = false;
      if (player.minigameWins >= COLLECTOR_WIN_TARGET) {
        earnedBadge = !player.badges.includes("collector");
        if (earnedBadge) player.badges.push("collector");
        player.title = "COLLECTOR";
      }
      saveDB();
      const target = miniGameSocket(winner);
      if (target) target.emit("player_stats", playerStatsFor(player));
      broadcastPlayerProfile(winner);
      io.emit("chat_message", {
        username: "VOID",
        message: earnedBadge
          ? `${winner} won METEOR RUSH 3 times and earned the COLLECTOR badge!`
          : `${winner} won METEOR RUSH (${player.minigameWins}/${COLLECTOR_WIN_TARGET} wins toward COLLECTER).`,
        timestamp: Date.now()
      });
    }
  }
  console.log(`[minigame] ${game.game} ended — winner: ${winner || "none"} (${reason})`);
}

function startMiniGame(gameId) {
  if (miniGame.active) return false;
  const names = miniGamePlayers(gameId);
  if (names.length < requiredPlayersFor(gameId)) return false;

  if (gameId === "parkour") {
    miniGame.active = {
      game: "parkour",
      participants: new Set(names),
      scores: new Map(names.map(name => [name, 0])),
      shards: new Map(),
      endsAt: 0,
      timers: new Set(),
      interval: null,
      stateInterval: null
    };
    for (const name of names) {
      const target = miniGameSocket(name);
      if (target) target.emit("minigame:begin", {
        game: "parkour",
        participants: names,
        startedAt: Date.now()
      });
    }
    io.emit("minigame:invite_cancel", { game: gameId, reason: "STARTED" });
    io.emit("chat_message", {
      username: "VOID",
      message: `PARKOUR started with ${names.length} players: ${names.join(", ")}.`,
      timestamp: Date.now()
    });
    console.log(`[minigame] parkour started with ${names.length} players`);
    return true;
  }

  if (gameId === "meteor_rush") {
    const now = Date.now();
    const game = {
      game: "meteor_rush",
      participants: new Set(names),
      scores: new Map(names.map(name => [name, 0])),
      shards: new Map(),
      startedAt: now,
      shardSeq: 0,
      endsAt: now + METEOR_RUSH_DURATION_MS,
      timers: new Set(),
      interval: null,
      stateInterval: null
    };
    miniGame.active = game;

    // Everyone spawns on the void pad. This is cosmetic movement state only;
    // rolls, cooldowns, rarities and leaderboard data are untouched.
    for (const name of names) {
      const player = db.players[name];
      if (!player) continue;
      player.x = MINIGAME_PAD.x;
      player.y = MINIGAME_PAD.y;
      player.z = MINIGAME_PAD.z;
      const target = miniGameSocket(name);
      if (target) {
        target.emit("minigame:teleport", { x: player.x, y: player.y, z: player.z });
        target.emit("minigame:begin", {
          game: "meteor_rush",
          participants: names,
          startedAt: now,
          endsAt: game.endsAt,
          durationMs: METEOR_RUSH_DURATION_MS,
          targetScore: METEOR_RUSH_TARGET_SCORE,
          origin: MINIGAME_PAD
        });
      }
    }

    game.interval = setInterval(() => {
      if (miniGame.active !== game) return;
      const shardId = `${game.startedAt}-${++game.shardSeq}`;
      const angle = Math.random() * Math.PI * 2;
      const distance = 7 + Math.random() * 17;
      const shard = {
        id: shardId,
        x: Math.round((MINIGAME_PAD.x + Math.cos(angle) * distance) * 10) / 10,
        z: Math.round((MINIGAME_PAD.z + Math.sin(angle) * distance) * 10) / 10,
        createdAt: Date.now(),
        expiresAt: Date.now() + METEOR_RUSH_SHARD_LIFETIME_MS,
        expireTimer: null
      };
      shard.expireTimer = setTimeout(() => {
        game.timers.delete(shard.expireTimer);
        if (game.shards.get(shard.id) !== shard) return;
        game.shards.delete(shard.id);
        for (const name of game.participants) {
          const target = miniGameSocket(name);
          if (target) target.emit("meteor_rush:shard_expired", { id: shard.id });
        }
      }, METEOR_RUSH_SHARD_LIFETIME_MS);
      game.timers.add(shard.expireTimer);
      game.shards.set(shard.id, shard);

      const shardData = {
        id: shard.id, x: shard.x, z: shard.z,
        createdAt: shard.createdAt, expiresAt: shard.expiresAt,
        fallMs: METEOR_RUSH_SHARD_FALL_MS
      };
      for (const name of game.participants) {
        const target = miniGameSocket(name);
        if (target) target.emit("meteor_rush:shard", shardData);
      }
    }, METEOR_RUSH_SHARD_INTERVAL_MS);

    const endTimer = setTimeout(() => endMiniGame(null, "TIME"), METEOR_RUSH_DURATION_MS);
    game.timers.add(endTimer);

    game.stateInterval = setInterval(() => {
      if (miniGame.active !== game) return;
      const scores = {};
      for (const [name, score] of game.scores) scores[name] = score;
      for (const name of game.participants) {
        const target = miniGameSocket(name);
        if (target) target.emit("minigame:state", {
          game: "meteor_rush",
          endsAt: game.endsAt,
          scores,
          participants: [...game.participants]
        });
      }
    }, 500);

    io.emit("chat_message", {
      username: "VOID",
      message: `METEOR RUSH started with ${names.length} players — first to ${METEOR_RUSH_TARGET_SCORE} shards wins!`,
      timestamp: Date.now()
    });
    console.log(`[minigame] meteor rush started with ${names.length} players`);
    return true;
  }

  return false;
}

function leaveMiniGame(username) {
  const gameId = miniGame.lobby.get(username);
  if (!gameId) return;
  miniGame.lobby.delete(username);

  const waiting = miniGamePlayers(gameId);
  if (miniGame.countdown && miniGame.countdown.game === gameId && waiting.length < requiredPlayersFor(gameId)) {
    cancelMiniGameCountdown("NOT_ENOUGH_PLAYERS");
  }
  emitMiniGameLobby(gameId);

  const active = miniGame.active;
  if (active && active.game === gameId && active.participants.has(username)) {
    active.participants.delete(username);
    active.scores.delete(username);
    if (active.participants.size < requiredPlayersFor(gameId)) {
      endMiniGame(null, "PLAYER_LEFT");
    }
  }
}

function collectRushShard(socket, username, rawId) {
  if (!isAuthedSocket(socket, username)) return;
  const game = miniGame.active;
  if (!game || game.game !== "meteor_rush" || !game.participants.has(username)) return;
  const id = typeof rawId === "string" ? rawId : String(rawId || "");
  const shard = game.shards.get(id);
  if (!shard || Date.now() > shard.expiresAt) return;

  const player = db.players[username];
  if (!player) return;
  const distance = Math.hypot((Number(player.x) || 0) - shard.x, (Number(player.z) || 0) - shard.z);
  if (distance > METEOR_RUSH_COLLECT_RADIUS) return;

  clearTimeout(shard.expireTimer);
  game.timers.delete(shard.expireTimer);
  game.shards.delete(id);
  const score = (Number(game.scores.get(username)) || 0) + 1;
  game.scores.set(username, score);
  const scores = {};
  for (const [name, value] of game.scores) scores[name] = value;

  for (const name of game.participants) {
    const target = miniGameSocket(name);
    if (target) target.emit("meteor_rush:collected", { id, username, score, scores });
  }

  if (score >= METEOR_RUSH_TARGET_SCORE) endMiniGame(username, "TARGET_SCORE");
}

/* -------------------------------------------------------------------------- */
/* HTTP routes                                                                */
/* -------------------------------------------------------------------------- */
app.use(express.static(PUBLIC_DIR, { extensions: ["html"] }));
app.get("/api/leaderboard", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(leaderboard());
});
app.get("/api/rarities", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(gameConfig().rarities);
});
app.get("/", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));

/* -------------------------------------------------------------------------- */
/* Socket handling                                                            */
/* -------------------------------------------------------------------------- */
io.on("connection", socket => {
  let currentUsername = null;

  socket.emit("chat_history", chatHistory);

  socket.on("chat_message", rawMessage => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    if (typeof rawMessage !== "string") return;
    const message = rawMessage.trim();
    if (!message || message.length > CHAT_MAX_LENGTH) {
      socket.emit("chat_notice", "Messages must be 1–180 characters.");
      return;
    }

    const now = Date.now();
    const lastSent = socket.data.lastChatAt || 0;
    if (now - lastSent < CHAT_COOLDOWN_MS) {
      socket.emit("chat_notice", "You're sending messages too quickly.");
      return;
    }
    socket.data.lastChatAt = now;

    if (containsBlockedSlur(message)) {
      socket.emit("chat_notice", "That message was blocked because it contains a slur or disguised slur.");
      return;
    }

    // Strip control characters; render on clients using textContent, never HTML.
    const cleanMessage = message.replace(/[\u0000-\u001F\u007F]/g, "").slice(0, CHAT_MAX_LENGTH);
    if (!cleanMessage) return;
    const chatEntry = { username: currentUsername, message: cleanMessage, timestamp: now };
    chatHistory.push(chatEntry);
    if (chatHistory.length > 60) chatHistory.shift();
    io.emit("chat_message", chatEntry);
  });

  /* Friends and direct messages -------------------------------------------- */
  function requireFriendsAuth(ack) {
    if (!currentUsername || online.get(currentUsername) !== socket.id) {
      sendAck(ack, { ok: false, error: "Log in first." });
      return false;
    }
    return true;
  }
  function friendsNotice(message) {
    socket.emit("friend_notice", String(message));
  }

  socket.on("friends:get", (payload, ack) => {
    if (typeof payload === "function") { ack = payload; payload = {}; }
    if (!requireFriendsAuth(ack)) return;
    sendAck(ack, { ok: true, ...friendsStateFor(currentUsername) });
  });

  socket.on("friends:add", (payload) => {
    if (!requireFriendsAuth()) return;
    const target = safeUsername(payload && (payload.username || payload.target));
    if (!target || !db.players[target]) { friendsNotice("Choose a real player."); return; }
    if (target === currentUsername) { friendsNotice("You cannot add yourself."); return; }
    if (hasFriend(currentUsername, target)) { friendsNotice("You are already friends."); return; }
    // Two pending requests count as a mutual accept.
    if (db.friendRequests[target] && db.friendRequests[target][currentUsername]) {
      acceptFriendRequest(currentUsername, target);
      return;
    }
    if (db.friendRequests[currentUsername] && db.friendRequests[currentUsername][target]) {
      friendsNotice(`Friend request to ${target} is already pending.`);
      return;
    }
    if (outgoingRequests(currentUsername).length >= FRIEND_REQUEST_LIMIT) {
      friendsNotice("You have too many pending requests. Try again later.");
      return;
    }
    if (!db.friendRequests[currentUsername] || typeof db.friendRequests[currentUsername] !== "object") {
      db.friendRequests[currentUsername] = {};
    }
    db.friendRequests[currentUsername][target] = Date.now();
    saveDB();
    emitFriendsUpdate(currentUsername);
    emitFriendsUpdate(target);
    const targetId = online.get(target);
    const targetSocket = targetId && io.sockets.sockets.get(targetId);
    if (targetSocket && targetSocket.connected) {
      const summary = friendSummary(currentUsername, target);
      targetSocket.emit("friend_request", {
        username: currentUsername,
        profile: summary ? summary.profile : { bannerUrl: "", pfpUrl: "" }
      });
    }
    friendsNotice(`Friend request sent to ${target}.`);
  });

  socket.on("friends:respond", (payload) => {
    if (!requireFriendsAuth()) return;
    const from = safeUsername(payload && payload.username);
    if (!from || !db.friendRequests[from] || !db.friendRequests[from][currentUsername]) {
      friendsNotice("That friend request is no longer pending.");
      return;
    }
    if (payload && payload.accept === true) {
      acceptFriendRequest(currentUsername, from);
      return;
    }
    delete db.friendRequests[from][currentUsername];
    saveDB();
    emitFriendsUpdate(currentUsername);
    emitFriendsUpdate(from);
    notifyUser(from, `${currentUsername} declined your friend request.`);
    friendsNotice(`You denied ${from}'s friend request.`);
  });

  socket.on("friends:remove", (payload) => {
    if (!requireFriendsAuth()) return;
    const target = safeUsername(payload && (payload.username || payload.target));
    if (!target || !db.players[target]) return;
    let changed = false;
    if (db.friendships[currentUsername] && db.friendships[currentUsername][target]) {
      delete db.friendships[currentUsername][target];
      changed = true;
    }
    if (db.friendships[target] && db.friendships[target][currentUsername]) {
      delete db.friendships[target][currentUsername];
      changed = true;
    }
    if (db.friendRequests[currentUsername] && db.friendRequests[currentUsername][target]) {
      delete db.friendRequests[currentUsername][target];
      changed = true;
    }
    if (db.friendRequests[target] && db.friendRequests[target][currentUsername]) {
      delete db.friendRequests[target][currentUsername];
      changed = true;
    }
    if (!changed) return;
    saveDB();
    emitFriendsUpdate(currentUsername);
    emitFriendsUpdate(target);
    friendsNotice(`${target} was removed.`);
  });

  socket.on("dm:get", (payload, ack) => {
    if (typeof payload === "function") { ack = payload; payload = {}; }
    if (!requireFriendsAuth(ack)) return;
    const target = safeUsername(payload && (payload.username || payload.with));
    if (!target || !db.players[target]) {
      sendAck(ack, { ok: false, error: "Choose a real player." });
      return;
    }
    if (!hasFriend(currentUsername, target)) {
      sendAck(ack, { ok: false, error: "Add them as a friend first." });
      return;
    }
    const messages = directMessagesBetween(currentUsername, target)
      .filter(entry => entry && typeof entry.message === "string" && typeof entry.from === "string")
      .slice(-DM_HISTORY_MAX)
      .map(entry => ({
        from: entry.from,
        message: entry.message,
        timestamp: Number(entry.timestamp) || Date.now()
      }));
    sendAck(ack, { ok: true, username: target, messages });
  });

  socket.on("dm:send", (payload) => {
    if (!requireFriendsAuth()) return;
    if (!payload || typeof payload !== "object") return;
    const target = safeUsername(payload.username || payload.to || payload.with);
    const message = cleanDirectMessage(payload.message);
    if (!target || !db.players[target]) { friendsNotice("Choose a real player."); return; }
    if (!hasFriend(currentUsername, target)) { friendsNotice("Add them as a friend first."); return; }
    if (!message) { friendsNotice("Messages must be 1–500 characters."); return; }
    const now = Date.now();
    if (now - (socket.data.lastDmAt || 0) < DM_COOLDOWN_MS) {
      friendsNotice("You're sending messages too quickly.");
      return;
    }
    if (containsBlockedSlur(message)) {
      friendsNotice("That message was blocked because it contains a slur or disguised slur.");
      return;
    }
    socket.data.lastDmAt = now;
    const key = friendKey(currentUsername, target);
    if (!Array.isArray(db.directMessages[key])) db.directMessages[key] = [];
    db.directMessages[key].push({
      from: currentUsername,
      to: target,
      message,
      timestamp: now
    });
    while (db.directMessages[key].length > DM_HISTORY_MAX) db.directMessages[key].shift();
    saveDB();

    const outgoing = { with: target, from: currentUsername, message, timestamp: now };
    socket.emit("dm:message", outgoing);
    const targetId = online.get(target);
    const targetSocket = targetId && io.sockets.sockets.get(targetId);
    if (targetSocket && targetSocket.connected) {
      targetSocket.emit("dm:message", { ...outgoing, with: currentUsername });
    }
  });

  // Attach an authenticated account to this socket and broadcast its arrival.
  function doJoin(username) {
    // One account per socket: drop a previous name if this socket switched.
    if (currentUsername && currentUsername !== username) {
      leaveMiniGame(currentUsername);
      if (online.get(currentUsername) === socket.id) {
        const oldName = currentUsername;
        online.delete(oldName);
        io.emit("player_left", oldName);
        emitFriendsPresence(oldName, false);
      }
    }

    // If the same account reconnects elsewhere, remove its previous live avatar.
    const previousSocketId = online.get(username);
    if (previousSocketId && previousSocketId !== socket.id) {
      const previousSocket = io.sockets.sockets.get(previousSocketId);
      // A socket that is already gone is just a reload race, not a real
      // second session — never log the fresh page out for it.
      if (previousSocket && previousSocket.connected) {
        previousSocket.emit("session_replaced");
        previousSocket.disconnect(true);
      }
      socketUsers.delete(previousSocketId);
    }

    currentUsername = username;
    online.set(username, socket.id);
    socketUsers.set(socket.id, username);
    socket.emit("friends:update", friendsStateFor(username));
    emitPendingFriendRequests(socket, username);
    emitFriendsPresence(username, true);

    const player = ensurePlayer(username);
    player.x = 0;
    player.y = 0;
    player.z = 5;
    player.lastSeen = Date.now();
    saveDB();

    socket.emit("game_config", gameConfig());
    socket.emit("init_state", onlinePlayersSnapshot());
    socket.emit("player_stats", playerStatsFor(player));
    socket.emit("admin_status", {
      isAdmin: isAdminName(username),
      admins: [...ADMIN_NAMES]
    });
    socket.broadcast.emit("player_joined", publicPlayer(player));
    socket.emit("leaderboard_update", leaderboard());
    if (activeTusoRitual && activeTusoRitual.endsAt > Date.now()) {
      socket.emit("tuso_ritual_start", activeTusoRitual);
      if (activeMeteorDrops.size) {
        socket.emit("void_meteor_state", [...activeMeteorDrops.values()].map(publicMeteorDrop));
      }
    } else {
      activeTusoRitual = null;
    }
    if (battleReadyPhase || battleActive) {
      if (battleReadyPhase && !battleWaiting.has(username)) {
        battleWaiting.add(username);
        broadcastBattleReady();
      }
      if (battleActive) {
        player.battleHp = BATTLE_MAX_HP;
        player.battleAlive = true;
      }
      socket.emit("battle_state", battleStateFor(username));
    }

    // Deliver admin-spawned rewards queued while this player was offline.
    if (player.adminPendingRewards.length) {
      const pending = player.adminPendingRewards.splice(0, 20);
      saveDB();
      for (const reward of pending) socket.emit("roll_result", reward);
      socket.emit("player_stats", playerStatsFor(player));
    }
  }

  socket.on("auth", async (payload, ack) => {
    const throttle = takeAuthAttempt(socket);
    if (!throttle.ok) {
      sendAck(ack, {
        ok: false,
        error: `Too many attempts. Try again in ${Math.ceil(throttle.waitMs / 1000)}s.`
      });
      return;
    }

    if (socket.data.authBusy) {
      sendAck(ack, { ok: false, error: "A login is already in progress." });
      return;
    }
    socket.data.authBusy = true;

    try {
      if (!payload || typeof payload !== "object") {
        sendAck(ack, { ok: false, error: "Bad login request." });
        return;
      }
      const mode = payload.mode === "register" ? "register" : "login";
      const username = safeUsername(payload.username);
      const password = typeof payload.password === "string" ? payload.password : "";

      if (!username) {
        sendAck(ack, { ok: false, error: "Username must be 3–16 characters (letters, numbers or _)." });
        return;
      }
      if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
        sendAck(ack, { ok: false, error: `Password must be ${PASSWORD_MIN}–${PASSWORD_MAX} characters.` });
        return;
      }

      const existing = findPlayerByName(username);
      const canonical = existing ? existing.username : username;
      const adminPassword = ADMIN_PASSWORD_ENV.get(canonical.toLowerCase());

      // A configured admin password always wins, so a deployed admin name
      // cannot be taken over by registering it.
      if (adminPassword && !passwordMatchesEnv(password, adminPassword)) {
        sendAck(ack, { ok: false, error: "Wrong password." });
        return;
      }

      if (mode === "register") {
        if (existing && existing.passwordHash) {
          sendAck(ack, { ok: false, error: "That username is already taken. Try logging in instead." });
          return;
        }

        // One account per IP by default. An admin can allow extra accounts
        // from their own IP with the admin panel toggle.
        const ipKey = normalizeIp(socketIp(socket));
        if (!ipBypassEnabled(ipKey)) {
          const owner = accountOwnerForIp(ipKey, existing ? canonical : null);
          if (owner) {
            sendAck(ack, {
              ok: false,
              error: "Only one account can be created from this IP. Ask an admin to allow multiple accounts on this network."
            });
            return;
          }
        }

        const player = existing || ensurePlayer(canonical);
        if (!adminPassword) {
          const { salt, hash } = await hashPassword(password);
          player.passwordSalt = salt;
          player.passwordHash = hash;
          player.passwordUpdatedAt = Date.now();
        }
        if (ipKey) player.registrationIp = ipKey;
        player.lastSeen = Date.now();
        saveDB();

        resetAuthAttempts(socket);
        // Reply before joining so the client knows its own username when the
        // state packets arrive.
        sendAck(ack, {
          ok: true,
          username: player.username,
          isAdmin: isAdminName(player.username),
          created: true
        });
        doJoin(player.username);
        return;
      }

      // Login
      if (!existing) {
        sendAck(ack, { ok: false, error: "No account with that username. Use Create Account first." });
        return;
      }
      if (!adminPassword) {
        if (!existing.passwordHash) {
          sendAck(ack, {
            ok: false,
            error: "This account has no password yet. Use Create Account to set one."
          });
          return;
        }
        const valid = await verifyPassword(password, existing.passwordSalt, existing.passwordHash);
        if (!valid) {
          sendAck(ack, { ok: false, error: "Wrong password." });
          return;
        }
      }

      // Older accounts may not have an IP recorded yet. Claim it only when
      // no other account already owns this IP so normal logins still work.
      if (!existing.registrationIp) {
        const ipKey = normalizeIp(socketIp(socket));
        if (ipKey && !accountOwnerForIp(ipKey, existing.username)) {
          existing.registrationIp = ipKey;
          saveDB();
        }
      }

      resetAuthAttempts(socket);
      sendAck(ack, {
        ok: true,
        username: existing.username,
        isAdmin: isAdminName(existing.username),
        created: false
      });
      doJoin(existing.username);
    } catch (error) {
      console.error("Login failed:", error);
      sendAck(ack, { ok: false, error: "The server could not complete the login. Try again." });
    } finally {
      socket.data.authBusy = false;
    }
  });

  socket.on("move", data => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    if (!data || !["x", "y", "z", "rotation"].every(k => Number.isFinite(Number(data[k])))) return;

    const player = db.players[currentUsername];
    if (!player) return;
    player.x = Math.max(-500, Math.min(500, Number(data.x)));
    // Y is the jump height so remote players can see each other jump.
    player.y = Math.max(0, Math.min(6, Number(data.y) || 0));
    player.z = Math.max(-500, Math.min(500, Number(data.z)));
    player.rotation = Number(data.rotation);
    const moveAt = Date.now();
    if (!Array.isArray(player.positionHistory)) player.positionHistory = [];
    player.positionHistory.push({ t: moveAt, x: player.x, z: player.z });
    while (player.positionHistory.length > 40 ||
           (player.positionHistory.length && moveAt - player.positionHistory[0].t > POSITION_HISTORY_MS)) {
      player.positionHistory.shift();
    }
    socket.broadcast.emit("player_moved", {
      username: currentUsername,
      x: player.x, y: player.y, z: player.z, rotation: player.rotation
    });
  });

  socket.on("change_skin", color => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    const allowed = [0xff3366, 0x3366ff, 0x33ff66, 0xffcc00, 0xcc33ff];
    const numericColor = Number(color);
    if (!allowed.includes(numericColor)) return;
    const player = db.players[currentUsername];
    if (!player) return;
    player.color = numericColor;
    saveDB();
    socket.broadcast.emit("player_skin_changed", { username: currentUsername, color: numericColor });
  });

  /* ------------------------------ Rolling ------------------------------- */
  socket.on("roll", () => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    const player = ensurePlayer(currentUsername);
    const now = Date.now();
    const cooldownMs = currentCooldownMs();
    const nextRollAt = nextRollAtFor(player);

    if (now < nextRollAt) {
      socket.emit("roll_denied", {
        remainingMs: nextRollAt - now,
        nextRollAt,
        cooldownMs
      });
      return;
    }

    const selected = rollRarity();
    player.lastRoll = now;
    player.lastSeen = now;
    player.totalRolls += 1;

    const previousBest = Number(player.bestChance) || 0;
    const improved = Number(selected.chance) > previousBest;
    if (improved) {
      player.bestRoll = selected.name;
      player.bestChance = selected.chance;
    }
    saveDB();

    const result = {
      player: currentUsername,
      name: selected.name,
      chance: selected.chance,
      color: selected.color,
      isNewBest: improved,
      totalRolls: player.totalRolls,
      lastRoll: now,
      nextRollAt: now + cooldownMs,
      cooldownMs
    };

    socket.emit("roll_result", result);
    if (String(selected.name).toLowerCase() === "tuso") startTusoRitual(currentUsername);
    socket.emit("player_stats", playerStatsFor(player));
    if (improved) io.emit("global_announcement", result);
    io.emit("leaderboard_update", leaderboard());

    // Let an open admin panel see fresh numbers right away.
    for (const [adminName] of online) {
      if (!isAdminName(adminName)) continue;
      const adminSocket = io.sockets.sockets.get(online.get(adminName));
      if (adminSocket) adminSocket.emit("admin:activity", { username: currentUsername });
    }
  });

  /* --------------------------- Admin panel ------------------------------- */
  socket.on("admin:get_players", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }

    const search = payload && typeof payload.search === "string"
      ? payload.search.trim().toLowerCase()
      : "";

    const players = Object.values(db.players)
      .filter(player => player && player.username)
      .map(playerStatsFor)
      .filter(player => !search || player.username.toLowerCase().includes(search))
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        const byChance = b.bestChance - a.bestChance;
        if (byChance !== 0) return byChance;
        return a.username.localeCompare(b.username);
      });

    sendAck(ack, {
      ok: true,
      players,
      totalPlayers: Object.keys(db.players).length,
      onlinePlayers: online.size,
      fastCooldown,
      cooldownMs: currentCooldownMs(),
      normalCooldownMs: NORMAL_COOLDOWN_MS,
      fastCooldownMs: FAST_COOLDOWN_MS,
      ipBypassEnabled: ipBypassEnabled(normalizeIp(socketIp(socket)))
    });
  });

  socket.on("admin:spawn_item", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }

    const targetName = safeUsername(payload && payload.username);
    const rarityName = typeof (payload && payload.rarity) === "string" ? payload.rarity.trim() : "";
    const selected = RARITY_BY_NAME.get(rarityName);
    const customChance = Number(payload && payload.chance);
    if (!targetName) {
      sendAck(ack, { ok: false, error: "Enter a valid username (3–16 letters, numbers or underscores)." });
      return;
    }
    if (!selected) {
      sendAck(ack, { ok: false, error: "Choose a valid rarity." });
      return;
    }
    if (!Number.isSafeInteger(customChance) || customChance < 1 || customChance > 1000000000) {
      sendAck(ack, { ok: false, error: "Chance must be a whole number from 1 to 1,000,000,000." });
      return;
    }

    const target = db.players[targetName];
    if (!target) {
      sendAck(ack, { ok: false, error: "That player has not created an account yet." });
      return;
    }

    const now = Date.now();
    const improved = customChance > (Number(target.bestChance) || 0);
    if (improved) {
      target.bestRoll = selected.name;
      target.bestChance = customChance;
    }
    target.lastSeen = Number(target.lastSeen) || now;

    const result = {
      player: targetName,
      name: selected.name,
      chance: customChance,
      color: selected.color,
      isNewBest: improved,
      isAdminSpawn: true,
      totalRolls: Number(target.totalRolls) || 0,
      lastRoll: Number(target.lastRoll) || 0,
      nextRollAt: nextRollAtFor(target),
      cooldownMs: currentCooldownMs()
    };

    const targetSocketId = online.get(targetName);
    if (targetSocketId) {
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (targetSocket) {
        targetSocket.emit("roll_result", result);
        targetSocket.emit("player_stats", playerStatsFor(target));
      }
    } else {
      if (!Array.isArray(target.adminPendingRewards)) target.adminPendingRewards = [];
      target.adminPendingRewards.push(result);
      if (target.adminPendingRewards.length > 20) target.adminPendingRewards.shift();
    }

    // An admin-spawned Tuso is a global event even if the target is offline.
    if (String(selected.name).toLowerCase() === "tuso") startTusoRitual(targetName);

    saveDB();
    io.emit("leaderboard_update", leaderboard());
    for (const [adminName] of online) {
      if (!isAdminName(adminName)) continue;
      const adminSocket = io.sockets.sockets.get(online.get(adminName));
      if (adminSocket) adminSocket.emit("admin:activity", { username: targetName });
    }
    console.log(`[admin] ${currentUsername} spawned ${selected.name} (1 in ${customChance}) for ${targetName}`);
    sendAck(ack, { ok: true, username: targetName, name: selected.name, chance: customChance, online: Boolean(targetSocketId), improved });
  });

  socket.on("admin:set_cooldown_mode", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const fast = Boolean(payload && payload.fast);
    fastCooldown = fast;
    db.settings.fastCooldown = fast;
    saveDB();

    const config = gameConfig();
    io.emit("game_config", config);
    console.log(`[admin] ${currentUsername} set cooldown to ${fast ? "2 seconds" : "2 minutes"}`);

    sendAck(ack, {
      ok: true,
      fastCooldown: fast,
      cooldownMs: config.cooldownMs,
      normalCooldownMs: NORMAL_COOLDOWN_MS,
      fastCooldownMs: FAST_COOLDOWN_MS
    });
  });

  socket.on("admin:reset_cooldown", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const targetName = safeUsername(payload && payload.username);
    const target = targetName ? db.players[targetName] : null;
    if (!target) {
      sendAck(ack, { ok: false, error: "That player does not exist." });
      return;
    }

    target.lastRoll = 0;
    saveDB();

    const targetSocketId = online.get(targetName);
    if (targetSocketId) {
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (targetSocket) {
        targetSocket.emit("cooldown_reset", {
          nextRollAt: 0,
          cooldownMs: currentCooldownMs()
        });
        targetSocket.emit("player_stats", playerStatsFor(target));
      }
    }

    console.log(`[admin] ${currentUsername} skipped the cooldown for ${targetName}`);
    sendAck(ack, { ok: true, username: targetName });
  });

  socket.on("admin:set_badge", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const targetName = safeUsername(payload && payload.username);
    const badge = String((payload && payload.badge) || "").trim().toLowerCase();
    const enabled = Boolean(payload && payload.enabled);
    if (!targetName || !db.players[targetName]) {
      sendAck(ack, { ok: false, error: "That player does not exist." });
      return;
    }
    if (!BADGES.has(badge)) {
      sendAck(ack, { ok: false, error: "Choose a valid badge." });
      return;
    }

    const target = db.players[targetName];
    if (!Array.isArray(target.badges)) target.badges = [];
    const hadBadge = target.badges.includes(badge);
    if (enabled && !hadBadge) target.badges.push(badge);
    if (!enabled && hadBadge) target.badges = target.badges.filter(item => item !== badge);
    saveDB();

    const targetSocketId = online.get(targetName);
    if (targetSocketId) {
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (targetSocket) targetSocket.emit("player_stats", playerStatsFor(target));
    }
    broadcastPlayerProfile(targetName);
    console.log(`[admin] ${currentUsername} ${enabled ? "gave" : "removed"} ${badge} for ${targetName}`);
    sendAck(ack, { ok: true, username: targetName, badge, enabled });
  });

  socket.on("admin:set_ip_bypass", (payload, ack) => {
    if (!isAdminSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "You are not authorized to use the admin panel." });
      return;
    }
    const enabled = Boolean(payload && payload.enabled);
    const ipKey = normalizeIp(socketIp(socket));
    if (!ipKey) {
      sendAck(ack, { ok: false, error: "Could not detect your IP address." });
      return;
    }
    if (enabled) db.settings.ipRegistrationBypass[ipKey] = true;
    else delete db.settings.ipRegistrationBypass[ipKey];
    saveDB();
    console.log(`[admin] ${currentUsername} ${enabled ? "allowed" : "blocked"} multiple accounts from their IP`);
    sendAck(ack, { ok: true, enabled });
  });

  /* ------------------------------ Ping ------------------------------------ */
  socket.on("ping:check", (payload, ack) => {
    const sentAt = Number(payload && payload.t) || Date.now();
    const rtt = Math.max(0, Math.min(1000, Date.now() - sentAt));
    socket.data.pingMs = rtt;
    sendAck(ack, { ok: true, t: sentAt, serverTime: Date.now(), ping: rtt });
  });

  /* ------------------------------ Profiles -------------------------------- */
  socket.on("profile:get", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to view your profile." });
      return;
    }
    const player = db.players[currentUsername];
    if (!player) {
      sendAck(ack, { ok: false, error: "Profile not found." });
      return;
    }
    sendAck(ack, {
      ok: true,
      username: currentUsername,
      profile: {
        bannerUrl: String((player.profile && player.profile.bannerUrl) || ""),
        pfpUrl: String((player.profile && player.profile.pfpUrl) || "")
      },
      badges: [...(Array.isArray(player.badges) ? player.badges : [])],
      title: player.title || null,
      minigameWins: Math.max(0, Math.floor(Number(player.minigameWins) || 0))
    });
  });

  socket.on("profile:save", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to edit your profile." });
      return;
    }
    const player = db.players[currentUsername];
    if (!player) {
      sendAck(ack, { ok: false, error: "Profile not found." });
      return;
    }
    const banner = sanitizeProfileImage(payload && payload.bannerUrl);
    const pfp = sanitizeProfileImage(payload && payload.pfpUrl);
    if (banner === null || pfp === null) {
      sendAck(ack, {
        ok: false,
        error: "Use http(s) image links or uploaded PNG/JPG/GIF/WEBP images up to 10 MB."
      });
      return;
    }
    if (!player.profile || typeof player.profile !== "object") {
      player.profile = { bannerUrl: "", pfpUrl: "" };
    }
    if (banner !== undefined) player.profile.bannerUrl = banner;
    if (pfp !== undefined) player.profile.pfpUrl = pfp;
    // Profile changes are written straight away: a later quick save or a
    // restart must never lose the picture the player just chose.
    flushDB();
    sendAck(ack, { ok: true, profile: { ...player.profile } });
    socket.emit("player_stats", playerStatsFor(player));
    broadcastPlayerProfile(currentUsername);
  });

  /* ------------------------------ Mini games ------------------------------ */
  socket.on("minigame:join", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to play mini games." });
      return;
    }
    const gameId = String((payload && payload.game) || "");
    if (!["parkour", "meteor_rush"].includes(gameId)) {
      sendAck(ack, { ok: false, error: "Unknown mini game." });
      return;
    }
    if (battleActive || battleReadyPhase) {
      sendAck(ack, { ok: false, error: "Finish the Tuso battle first." });
      return;
    }
    if (miniGame.active) {
      sendAck(ack, { ok: false, error: "The mini game already started. You can't join now." });
      return;
    }
    if (miniGame.countdown) {
      sendAck(ack, { ok: false, error: "The countdown already started. You can't join now." });
      return;
    }
    if (miniGamePlayers(gameId).length >= MINIGAME_MAX_PLAYERS) {
      sendAck(ack, { ok: false, error: "This mini game lobby is full." });
      return;
    }
    if (miniGame.lobby.get(currentUsername) && miniGame.lobby.get(currentUsername) !== gameId) {
      leaveMiniGame(currentUsername);
    }
    if (!miniGame.lobby.has(currentUsername)) {
      if (miniGamePlayers(gameId).length === 0) miniGame.lobbyId[gameId] = Date.now();
      miniGame.lobby.set(currentUsername, gameId);
      // Entering the lobby teleports the player to the waiting pad.
      const player = db.players[currentUsername];
      if (player) {
        player.x = MINIGAME_LOBBY_PAD.x;
        player.y = MINIGAME_LOBBY_PAD.y;
        player.z = MINIGAME_LOBBY_PAD.z;
      }
      socket.emit("minigame:teleport", { ...MINIGAME_LOBBY_PAD, lobby: true });
    }

    const waiting = miniGamePlayers(gameId);
    sendAck(ack, {
      ok: true,
      joined: true,
      game: gameId,
      count: waiting.length,
      max: MINIGAME_MAX_PLAYERS,
      required: requiredPlayersFor(gameId),
      lobbyId: miniGame.lobbyId[gameId],
      countdown: null
    });
    emitMiniGameLobby(gameId);
    if (!miniGame.countdown && !miniGame.active) scheduleMiniGameStart(gameId);
  });

  socket.on("minigame:leave", (payload, ack) => {
    if (!isAuthedSocket(socket, currentUsername)) {
      sendAck(ack, { ok: false, error: "Log in to play mini games." });
      return;
    }
    leaveMiniGame(currentUsername);
    socket.emit("minigame:teleport", { ...MINIGAME_PAD, lobby: false });
    sendAck(ack, { ok: true });
  });

  socket.on("minigame:collect_shard", (payload) => {
    collectRushShard(socket, currentUsername, payload && payload.id);
  });

  socket.on("minigame:parkour_complete", () => {
    if (!isAuthedSocket(socket, currentUsername)) return;
    const game = miniGame.active;
    if (!game || game.game !== "parkour" || !game.participants.has(currentUsername)) return;
    endMiniGame(currentUsername, "COMPLETED");
  });

  function leaveCurrentSocket() {
    if (!currentUsername) return;
    leaveMiniGame(currentUsername);
    if (battleReadyPhase) {
      battleWaiting.delete(currentUsername);
      battleReadyVotes.delete(currentUsername);
      broadcastBattleReady();
    }
    if (online.get(currentUsername) === socket.id) {
      const leavingName = currentUsername;
      online.delete(leavingName);
      socketUsers.delete(socket.id);
      const player = db.players[leavingName];
      if (player) {
        player.lastSeen = Date.now();
        saveDB();
      }
      io.emit("player_left", leavingName);
      emitFriendsPresence(leavingName, false);
    }
    currentUsername = null;
  }

  // Quit / Change Username keeps the socket alive so the next login reuses it
  // instead of dropping into a stale, half-disconnected state.
  socket.on("logout", () => leaveCurrentSocket());

  socket.on("void:collect_meteor", (payload) => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    collectMeteorDrop(socket, currentUsername, payload && payload.id);
  });

  socket.on("battle:ready", () => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    markBattleReady(currentUsername);
  });

  socket.on("battle:attack", (payload) => {
    if (!currentUsername || online.get(currentUsername) !== socket.id) return;
    handleBattleAttack(socket, currentUsername, payload);
  });

  socket.on("disconnect", () => {
    if (battleReadyPhase && currentUsername) {
      battleWaiting.delete(currentUsername);
      battleReadyVotes.delete(currentUsername);
      broadcastBattleReady();
    }
    leaveCurrentSocket();
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Tuso RNG server listening on ${PORT}`);
  console.log(`Admins: ${[...ADMIN_NAMES].join(", ")}`);
  console.log("Accounts are password-protected.");
  if (ADMIN_PASSWORD_ENV.size > 0) {
    console.log(`Admin password override active for: ${[...ADMIN_PASSWORD_ENV.keys()].join(", ")}`);
  } else {
    console.log("Tip: set ADMIN_PASSWORD (or ADMIN_PASSWORD_LOVING / ADMIN_PASSWORD_DEVLEARN) to protect admin names.");
  }
  console.log(`Cooldown: ${fastCooldown ? "2 seconds (fast)" : "2 minutes (normal)"}`);
});

process.on("SIGINT", () => {
  flushDB();
  process.exit(0);
});
process.on("SIGTERM", () => {
  flushDB();
  process.exit(0);
});
