// killboard-report.js
// ──────────────────────────────────────────────────────────────────────
// The full battle report behind the Battleboard pop-up, in the spirit of
// albionzvz.com: guild table (players, kills, deaths, average IP, fame,
// silver net), highlight cards, every player, every kill (shaped like the
// killboard feed, from our guild's point of view) and each party's builds.
//
// Sources: Albion's /battles/{id} (everyone in the fight with kills,
// deaths and fame) and /events/battle/{id} (each kill with the killer's,
// victim's and up to 4 participants' gear, and the killer's party).
// Gear and item power are only known for players who show up in a kill,
// so average IP, roles and builds cover those players. Silver uses
// killboard-prices.js.
// ──────────────────────────────────────────────────────────────────────

const albion = require('./albion-api');
const prices = require('./killboard-prices');
const store = require('./killboard-store');

const EVENT_PAGES = 10; // up to 510 kills
const num = (v) => Number(v) || 0;

// ── roles from gear ─────────────────────────────────────────────────────
// Rough, from the main-hand weapon family (and a battle mount when one is
// equipped). Tanks: maces, hammers and their artifacts; healers: holy and
// nature staffs; support: arcane staffs; everything else DPS.
const ROLES = ['tank', 'support', 'healer', 'dps', 'battlemount'];
function baseId(type) {
  return String(type || '').split(':')[0].replace(/^T\d+_/, '').replace(/@\d+$/, '');
}
function roleOf(gear) {
  const mount = baseId(gear && gear.mount);
  if (/_BATTLE|SIEGE|BASTION|JUGGERNAUT|COLOSSUS|BEHEMOTH|_ENT_|TITAN|ROYAL_ARMORED/.test(mount)) return 'battlemount';
  const w = baseId(gear && gear.main);
  if (!w) return null;
  if (/MACE|HAMMER|FLAIL|_RAM_|COMBATSTAFF_MORGANA|QUARTERSTAFF_AVALON/.test(w)) return 'tank';
  if (/HOLYSTAFF|NATURESTAFF|WILDSTAFF|DIVINESTAFF/.test(w)) return 'healer';
  if (/ARCANESTAFF|ENIGMATIC/.test(w)) return 'support';
  return 'dps';
}

const roleRank = (r) => (ROLES.includes(r) ? ROLES.indexOf(r) : 99); // unknown last

function gearOf(p) {
  const out = {};
  for (const [slot, key] of Object.entries(store.SLOTS)) {
    const it = p && p.Equipment && p.Equipment[slot];
    if (it && it.Type) out[key] = `${it.Type}:${it.Quality || 0}${it.Count > 1 ? `:${it.Count}` : ''}`;
  }
  return out;
}

function inventoryOf(p) {
  return store.compactInventory(p && p.Inventory);
}

// ── the report ──────────────────────────────────────────────────────────
async function buildReport(raw, events) {
  const players = new Map(); // id -> row
  for (const p of Object.values(raw.players || {})) {
    players.set(p.id, {
      id: p.id, name: p.name, guild: p.guildName || '', guildId: p.guildId || '',
      alliance: p.allianceName || '', allianceId: p.allianceId || '',
      kills: num(p.kills), deaths: num(p.deaths), fame: num(p.killFame),
      ipSum: 0, ipN: 0, gear: null, gearFromDeath: false, role: null,
    });
  }
  const seen = (p, { died = false } = {}) => {
    if (!p || !p.Id) return;
    let row = players.get(p.Id);
    if (!row) {
      // Albion sometimes leaves a participant out of the battle's list.
      row = { id: p.Id, name: p.Name, guild: p.GuildName || '', guildId: p.GuildId || '', alliance: p.AllianceName || '', allianceId: p.AllianceId || '', kills: 0, deaths: 0, fame: 0, ipSum: 0, ipN: 0, gear: null, gearFromDeath: false, role: null };
      players.set(p.Id, row);
    }
    const ip = Number(p.AverageItemPower);
    if (ip > 0) { row.ipSum += ip; row.ipN += 1; }
    if (p.Equipment && (died || !row.gearFromDeath)) {
      const g = gearOf(p);
      if (g.main || !row.gear) { row.gear = g; row.gearFromDeath = died; }
    }
  };

  const evs = events.slice().sort((a, b) => Date.parse(a.TimeStamp) - Date.parse(b.TimeStamp));
  for (const e of evs) {
    seen(e.Killer);
    for (const p of e.Participants || []) if (p && p.Id !== (e.Killer && e.Killer.Id)) seen(p);
    seen(e.Victim, { died: true });
  }
  for (const row of players.values()) row.role = row.gear ? roleOf(row.gear) : null;

  // Silver: what each victim had on them.
  const victimItems = evs.map((e) => [...Object.values(gearOf(e.Victim)), ...inventoryOf(e.Victim)]);
  await prices.ensurePrices([...new Set(victimItems.flat().map(prices.itemIdOf))]);

  const start = Date.parse(raw.startTime) || (evs[0] && Date.parse(evs[0].TimeStamp)) || Date.now();
  const end = Date.parse(raw.endTime) || start;
  const side = (p) => ({ name: p.Name, guild: p.GuildName || '', alliance: p.AllianceName || '', ip: Math.round(num(p.AverageItemPower)), main: (gearOf(p).main) || null });
  const ourId = albion.GUILD_ID;
  // Each kill from our point of view, like the killboard feed: kill, death,
  // assist (someone outside the guild got it, members helped) or other.
  const ourHelpers = (e) => (e.Participants || []).filter((p) => p && p.GuildId === ourId && p.Id !== (e.Killer && e.Killer.Id));
  const kindOf = (e) => ((e.Killer && e.Killer.GuildId === ourId) ? 'kill' : (e.Victim && e.Victim.GuildId === ourId) ? 'death' : ourHelpers(e).length ? 'assist' : 'other');
  const kills = evs.map((e, i) => ({
    id: e.EventId,
    kind: kindOf(e),
    assists: ourHelpers(e).map((p) => p.Name),
    helper: (() => {
      const h = ourHelpers(e).sort((a, b) => num(b.DamageDone) - num(a.DamageDone) || num(b.SupportHealingDone) - num(a.SupportHealingDone))[0];
      return h && kindOf(e) === 'assist' ? side(h) : undefined;
    })(),
    ts: Date.parse(e.TimeStamp),
    t: Math.max(0, Date.parse(e.TimeStamp) - start),
    fame: num(e.TotalVictimKillFame),
    silver: prices.valueOf(victimItems[i]).total,
    killer: side(e.Killer || {}),
    victim: side(e.Victim || {}),
    killerGuildId: (e.Killer && e.Killer.GuildId) || '',
    victimGuildId: (e.Victim && e.Victim.GuildId) || '',
    killerAllianceId: (e.Killer && e.Killer.AllianceId) || '',
    victimAllianceId: (e.Victim && e.Victim.AllianceId) || '',
    killerAlliance: (e.Killer && e.Killer.AllianceName) || '',
    victimAlliance: (e.Victim && e.Victim.AllianceName) || '',
    victimGear: gearOf(e.Victim),
    victimRole: roleOf(gearOf(e.Victim)),
  }));

  // Guilds and alliances. A guild without an alliance is its own "side".
  const guildRows = new Map();
  for (const g of Object.values(raw.guilds || {})) {
    guildRows.set(g.id, { id: g.id, name: g.name, alliance: g.alliance || '', allianceId: g.allianceId || '', kills: num(g.kills), deaths: num(g.deaths), fame: num(g.killFame), players: 0, ipSum: 0, ipN: 0, silverKilled: 0, silverLost: 0 });
  }
  const sideKey = (allianceId, guildId) => allianceId ? `a:${allianceId}` : `g:${guildId}`;
  const sideRows = new Map();
  for (const g of guildRows.values()) {
    const k = sideKey(g.allianceId, g.id);
    if (!sideRows.has(k)) {
      const a = g.allianceId && raw.alliances && raw.alliances[g.allianceId];
      sideRows.set(k, { key: k, name: g.allianceId ? (a ? a.name : g.alliance) : g.name, isGuild: !g.allianceId, kills: 0, deaths: 0, fame: 0, players: 0, ipSum: 0, ipN: 0, silverKilled: 0, silverLost: 0 });
    }
    const s = sideRows.get(k);
    s.kills += g.kills; s.deaths += g.deaths; s.fame += g.fame;
  }
  for (const p of players.values()) {
    const g = guildRows.get(p.guildId);
    const s = sideRows.get(sideKey(p.allianceId, p.guildId));
    for (const row of [g, s]) {
      if (!row) continue;
      row.players += 1;
      if (p.ipN) { row.ipSum += p.ipSum / p.ipN; row.ipN += 1; }
    }
  }
  for (const k of kills) {
    const add = (gid, aid, field) => {
      const g = guildRows.get(gid); if (g) g[field] += k.silver;
      const s = sideRows.get(sideKey(aid, gid)); if (s) s[field] += k.silver;
    };
    add(k.killerGuildId, k.killerAllianceId, 'silverKilled');
    add(k.victimGuildId, k.victimAllianceId, 'silverLost');
  }
  const finish = (r) => ({ ...r, avgIp: r.ipN ? Math.round(r.ipSum / r.ipN) : null, net: r.silverKilled - r.silverLost, ipSum: undefined, ipN: undefined });
  const guilds = [...guildRows.values()].map(finish).sort((a, b) => b.players - a.players || b.kills - a.kills);
  const sides = [...sideRows.values()].map(finish).sort((a, b) => b.players - a.players || b.kills - a.kills);

  const playerList = [...players.values()].map((p) => ({
    id: p.id, name: p.name, guild: p.guild, guildId: p.guildId, alliance: p.alliance,
    kills: p.kills, deaths: p.deaths, fame: p.fame, ip: p.ipN ? Math.round(p.ipSum / p.ipN) : null, role: p.role, gear: p.gear,
  }));

  // Highlight cards.
  const pick = (list, score) => list.reduce((best, p) => (score(p) > (best ? score(best) : -Infinity) ? p : best), null);
  const mostKills = pick(playerList.filter((p) => p.kills > 0), (p) => p.kills * 1e12 + p.fame);
  const highestIp = pick(playerList.filter((p) => p.ip), (p) => p.ip);
  const mostFame = pick(playerList.filter((p) => p.fame > 0), (p) => p.fame);
  const bigDeath = kills.reduce((best, k) => (!best || k.fame > best.fame ? k : best), null);
  const card = (p) => p && { name: p.name, guild: p.guild, alliance: p.alliance, gear: p.gear || {}, kills: p.kills, deaths: p.deaths, fame: p.fame, ip: p.ip };
  const highlights = {
    mostKills: card(mostKills),
    biggestDeath: bigDeath && { name: bigDeath.victim.name, guild: bigDeath.victim.guild, alliance: bigDeath.victim.alliance, gear: bigDeath.victimGear, fame: bigDeath.fame, silver: bigDeath.silver, killId: bigDeath.id },
    highestIp: card(highestIp),
    mostFame: card(mostFame),
  };

  // Parties: players listed together in a kill's GroupMembers (the
  // killer's party nearby) were in the same party. Linked up across kills;
  // players never seen in a party are grouped by guild.
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { if (!parent.has(a)) parent.set(a, a); if (!parent.has(b)) parent.set(b, b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const e of evs) {
    const ids = (e.GroupMembers || []).map((m) => m && m.Id).filter((id) => id && players.has(id));
    if (ids.length) { if (!parent.has(ids[0])) parent.set(ids[0], ids[0]); }
    for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }
  const groups = new Map();
  for (const p of playerList) {
    const key = parent.has(p.id) ? `p:${find(p.id)}` : `g:${p.guildId || p.guild}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const parties = [...groups.entries()].map(([key, members]) => {
    const tally = new Map();
    for (const m of members) tally.set(m.guildId, (tally.get(m.guildId) || 0) + 1);
    const mainGuild = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const g = guildRows.get(mainGuild);
    return {
      key,
      seenTogether: key.startsWith('p:'),
      guildId: mainGuild,
      guild: g ? g.name : (members[0].guild || 'No guild'),
      alliance: g ? g.alliance : (members[0].alliance || ''),
      members: members
        .map((m) => ({ id: m.id, name: m.name, guild: m.guild, guildId: m.guildId, alliance: m.alliance, role: m.role, gear: m.gear, kills: m.kills, deaths: m.deaths, ip: m.ip }))
        .sort((a, b) => roleRank(a.role) - roleRank(b.role) || String((a.gear && a.gear.main) || '~').localeCompare(String((b.gear && b.gear.main) || '~')) || a.name.localeCompare(b.name)),
    };
  }).sort((a, b) => b.seenTogether - a.seenTogether || b.members.length - a.members.length);

  return {
    id: raw.id,
    start, end,
    durationSec: Math.max(0, Math.round((end - start) / 1000)),
    cluster: raw.clusterName || null,
    players: players.size,
    kills: num(raw.totalKills) || kills.length,
    fame: num(raw.totalFame),
    ourGuildId: albion.GUILD_ID,
    sides,
    guilds,
    playerList,
    killList: kills.map(({ victimGear, killerAllianceId, victimAllianceId, victimRole, ...k }) => k),
    highlights,
    parties,
    roles: ROLES,
  };
}

module.exports = { buildReport, roleOf };
