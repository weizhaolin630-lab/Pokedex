/**
 * Module 14: Battle Engine — local turn-based Pokémon battle simulator
 *
 * Implements the Generation III (Ruby/Sapphire/Emerald) damage formula and a
 * deterministic turn loop, so the player can build a team of six and fight
 * the Elite Four + Champion (丰缘联盟, from 《漆黑的魅影》).
 *
 * Design goals (mirroring the rest of the engine):
 *   - 100 % offline, zero npm deps, pure Node built-ins.
 *   - Deterministic: a fixed RNG seed makes a given matchup reproducible.
 *   - Reuses the existing dataset (localDataset) and type chart — the same
 *     single source of truth the compare panel uses, so numbers never fork.
 *
 * Damage formula (Gen III, source: Pokémon damage formula):
 *   damage = floor( floor( floor(2×Level/5 + 2) × Power × Atk/Def ) / 50 ) + 2
 *   then × STAB (1.5 if move type ∈ attacker types)
 *   then × type effectiveness (dual-type product)
 *   then × random (0.85–1.00)
 *
 *   physical moves use Atk vs Def; special moves use SpAtk vs SpDef.
 *   status moves (power 0) are skipped by the move picker (no status system).
 *
 * Stats at level 100 use the Gen III formula:
 *   HP  = floor((2×base + IV + EV/4) × level/100) + level + 10
 *   Other = floor((2×base + IV + EV/4) × level/100) + 5   (no nature bonus)
 */

const config = require('../config');
const dataset = require('./localDataset');

// ── Move metadata ────────────────────────────────────────────
let _moveMeta = null;
function moveMeta() {
  if (_moveMeta) return _moveMeta;
  try {
    _moveMeta = JSON.parse(
      require('fs').readFileSync(
        require('path').join(config.server.dataDir, 'pokemon', 'move_meta.json'),
        'utf8'
      )
    );
  } catch {
    _moveMeta = {};
  }
  return _moveMeta;
}

// ── Deterministic RNG (mulberry32) ───────────────────────────
function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── Stat calculation (Gen III) ───────────────────────────────
// IVs default to 31, EVs to 0 — a flat, fair baseline for both sides.
function calcHp(base, level) {
  return Math.floor(((2 * base + 31 + 0) * level) / 100) + level + 10;
}
function calcStat(base, level) {
  return Math.floor(((2 * base + 31 + 0) * level) / 100) + 5;
}

// ── Fighter construction ─────────────────────────────────────
/**
 * Build a battle-ready fighter from a dataset record.
 * @param {object} record full index.json record
 * @param {number} level
 * @param {string[]} moves 2–4 move names (Chinese)
 */
function buildFighter(record, level, moves) {
  const s = record.stats || {};
  const stats = {
    hp: calcHp(s.hp || 1, level),
    atk: calcStat(s.atk || 1, level),
    def: calcStat(s.def || 1, level),
    spAtk: calcStat(s.spAtk || 1, level),
    spDef: calcStat(s.spDef || 1, level),
    spe: calcStat(s.spe || 1, level),
  };
  const meta = moveMeta();
  const moveList = (moves || []).map((name) => {
    const m = meta[name] || { type: 'normal', type_cn: '一般', power: 40, category: 'physical' };
    return { name, ...m };
  });

  return {
    no: record.no,
    name: record.name,
    enName: record.enName,
    types: record.types || [],
    typeNames: record.typeNames || [],
    level,
    stats,
    maxHp: stats.hp,
    hp: stats.hp,
    moves: moveList,
    sprite: dataset.spriteUrl(record),
    fainted: false,
  };
}

// ── Damage ───────────────────────────────────────────────────
/** Type effectiveness multiplier of `moveType` against a defender's types. */
function typeMultiplier(moveType, defenderTypes) {
  const chart = dataset.getTypeChart().chart;
  let m = 1;
  for (const d of defenderTypes) m *= chart[moveType]?.[d] ?? 1;
  return m;
}

/** Full Gen III damage roll. */
function computeDamage(attacker, defender, move, rng) {
  const physical = move.category === 'physical';
  const atk = physical ? attacker.stats.atk : attacker.stats.spAtk;
  const def = physical ? defender.stats.def : defender.stats.spDef;

  let dmg = Math.floor(Math.floor(Math.floor((2 * attacker.level) / 5 + 2) * move.power * (atk / def)) / 50) + 2;

  // STAB: move type matches one of the attacker's types.
  if (attacker.types.includes(move.type)) dmg = Math.floor(dmg * 1.5);

  // Type effectiveness (dual-type product).
  const eff = typeMultiplier(move.type, defender.types);
  dmg = Math.floor(dmg * eff);

  // Random factor 0.85–1.00.
  const rand = 0.85 + rng() * 0.15;
  dmg = Math.floor(dmg * rand);

  return { damage: Math.max(1, dmg), effectiveness: eff, stab: attacker.types.includes(move.type) };
}

// ── Move selection ───────────────────────────────────────────
/**
 * Pick the attacker's best move against the defender: highest expected damage
 * after type effectiveness and STAB (status moves skipped). A simple but
 * faithful AI for the enemy side; the player picks manually in the UI.
 */
function chooseBestMove(attacker, defender) {
  let best = null;
  let bestScore = -1;
  for (const move of attacker.moves) {
    if (move.power <= 0) continue; // skip status moves
    const eff = typeMultiplier(move.type, defender.types);
    const stab = attacker.types.includes(move.type) ? 1.5 : 1.0;
    const score = move.power * eff * stab;
    if (score > bestScore) {
      bestScore = score;
      best = move;
    }
  }
  // Fallback: if every move is a status move, use the first one.
  if (!best) best = attacker.moves[0];
  return best;
}

// ── Battle state machine ─────────────────────────────────────
/**
 * Create a new battle between a player team and an enemy team.
 * @param {Array} playerTeam array of { name|no, level?, moves? }
 * @param {Array} enemyTeam  array of { no, level, moves } (already resolved)
 * @param {number} seed      RNG seed for reproducibility
 */
function createBattle(playerTeam, enemyTeam, seed) {
  const rng = makeRng(seed == null ? (Date.now() & 0xffffffff) : seed);

  const resolveFighter = (spec) => {
    const rec = typeof spec === 'string'
      ? dataset.findPokemon(spec)
      : (spec.record || dataset.findPokemon(spec.no || spec.name));
    if (!rec) return null;
    const level = spec.level || config.battle?.level || 100;
    const moves = spec.moves || defaultMoves(rec.no);
    return buildFighter(rec, level, moves);
  };

  const player = playerTeam.map(resolveFighter).filter(Boolean);
  const enemy = enemyTeam.map(resolveFighter).filter(Boolean);

  if (!player.length) return { ok: false, error: '玩家阵容为空或无法解析' };
  if (!enemy.length) return { ok: false, error: '对手阵容为空或无法解析' };

  return {
    ok: true,
    rng,
    player,
    enemy,
    pi: 0,        // player active index
    ei: 0,        // enemy active index
    turn: 0,
    log: [],
    winner: null,
    over: false,
  };
}

/** Default 4 moves for a Pokémon: highest-power attacking level-up moves. */
function defaultMoves(no) {
  const rec = dataset.getMovesFor(no);
  if (!rec || !rec.moves) return [];
  const meta = moveMeta();
  const byName = new Map();
  for (const m of rec.moves) {
    const info = meta[m.name];
    if (!info || info.power <= 0) continue;
    const prev = byName.get(m.name);
    if (!prev || info.power > prev.power) byName.set(m.name, { name: m.name, power: info.power });
  }
  return [...byName.values()]
    .sort((a, b) => b.power - a.power)
    .slice(0, 4)
    .map((m) => m.name);
}

/**
 * Execute a single turn.
 * @param {object} battle from createBattle()
 * @param {string|null} playerMove player's chosen move name, or null for auto
 * @returns {object} the turn record appended to battle.log
 */
function stepTurn(battle, playerMove) {
  if (battle.over) return null;

  const player = battle.player[battle.pi];
  const enemy = battle.enemy[battle.ei];
  battle.turn++;

  // Determine move order by speed (no priority/items in this engine).
  const playerGoesFirst = player.stats.spe >= enemy.stats.spe;

  const pMoveName = playerMove || (chooseBestMove(player, enemy)?.name);
  const pMove = player.moves.find((m) => m.name === pMoveName) || chooseBestMove(player, enemy);
  const eMove = chooseBestMove(enemy, player);

  const record = {
    turn: battle.turn,
    player: { name: player.name, hp: player.hp, maxHp: player.maxHp },
    enemy: { name: enemy.name, hp: enemy.hp, maxHp: enemy.maxHp },
    events: [],
  };

  const attack = (attacker, defender, move, side) => {
    const { damage, effectiveness, stab } = computeDamage(attacker, defender, move, battle.rng);
    defender.hp = Math.max(0, defender.hp - damage);
    const effLabel = effectiveness === 0 ? '无效' : effectiveness >= 2 ? '效果绝佳' : effectiveness <= 0.5 ? '效果不佳' : '';
    record.events.push({
      side,                       // 'player' | 'enemy'
      attacker: attacker.name,
      move: move.name,
      moveType: move.type_cn,
      damage,
      effectiveness,
      effLabel,
      stab,
      defenderHp: defender.hp,
      defenderMaxHp: defender.maxHp,
      fainted: defender.hp === 0,
    });
  };

  const order = playerGoesFirst ? ['player', 'enemy'] : ['enemy', 'player'];
  for (const side of order) {
    const attacker = side === 'player' ? player : enemy;
    const defender = side === 'player' ? enemy : player;
    if (attacker.hp <= 0) continue;
    const move = side === 'player' ? pMove : eMove;
    attack(attacker, defender, move, side);
    if (defender.hp <= 0) break;
  }

  record.player.hp = player.hp;
  record.enemy.hp = enemy.hp;

  // Advance fainted fighters and check victory.
  const playerFainted = player.hp <= 0;
  const enemyFainted = enemy.hp <= 0;

  if (playerFainted) {
    player.fainted = true;
    if (battle.player.slice(battle.pi + 1).some((f) => !f.fainted)) {
      battle.pi = battle.player.findIndex((f, i) => i > battle.pi && !f.fainted);
      record.playerSwitchedTo = battle.player[battle.pi].name;
    } else {
      battle.winner = 'enemy';
      battle.over = true;
    }
  }
  if (enemyFainted) {
    enemy.fainted = true;
    if (battle.enemy.slice(battle.ei + 1).some((f) => !f.fainted)) {
      battle.ei = battle.enemy.findIndex((f, i) => i > battle.ei && !f.fainted);
      record.enemySwitchedTo = battle.enemy[battle.ei].name;
    } else {
      battle.winner = 'player';
      battle.over = true;
    }
  }

  battle.log.push(record);
  return record;
}

/**
 * Run the enemy's AI to completion (both sides auto-pick moves). Used by the
 * "auto battle" button and tests. Unlike the interactive loop, it does not
 * pause on player-switch — it runs until a winner is decided.
 */
function autoResolve(battle) {
  while (!battle.over) {
    stepTurn(battle, null);
  }
  return battle;
}

// ── Snapshot (render-ready) ──────────────────────────────────
function snapshot(battle) {
  return {
    over: battle.over,
    winner: battle.winner,
    turn: battle.turn,
    player_active: battle.player[battle.pi] ? fighterView(battle.player[battle.pi]) : null,
    enemy_active: battle.enemy[battle.ei] ? fighterView(battle.enemy[battle.ei]) : null,
    player_team: battle.player.map(fighterView),
    enemy_team: battle.enemy.map(fighterView),
  };
}

function fighterView(f) {
  return {
    no: f.no, name: f.name, enName: f.enName,
    types: f.types, typeNames: f.typeNames,
    level: f.level, hp: f.hp, maxHp: f.maxHp,
    stats: f.stats, moves: f.moves.map((m) => ({ name: m.name, type: m.type, type_cn: m.type_cn, power: m.power, category: m.category })),
    sprite: f.sprite, fainted: f.fainted,
  };
}

module.exports = {
  createBattle, stepTurn, autoResolve, snapshot,
  buildFighter, defaultMoves, computeDamage, typeMultiplier, chooseBestMove,
  calcHp, calcStat, makeRng, moveMeta,
};
