// web-auth.js
// Discord OAuth2 login for the website, reusing the bot's own Discord
// Application (same Client ID/Secret as DISCORD_TOKEN belongs to). After
// login we ask Discord who the user is, then use the BOT TOKEN (server-side
// only, never exposed to the browser) to look up that user's member record
// in the guild and read their roles — this is what decides "officer",
// "admin", or plain "member" (which now also requires the "Dahalo" role,
// see roleForMember below), not anything the browser claims about itself.
//
// Session = a signed JWT stored in an httpOnly cookie. Nothing is kept in
// server memory, so this is fine across Render restarts/multiple instances.

const jwt = require('jsonwebtoken');
const rosterStore = require('./roster-store');

const DISCORD_CLIENT_ID = process.env.CLIENT_ID; // same var the bot already uses
const {
  DISCORD_CLIENT_SECRET,
  DISCORD_TOKEN,
  GUILD_ID,
  OFFICER_ROLE_ID,
  ADMIN_ROLE_ID,
  SESSION_SECRET,
  PUBLIC_URL, // e.g. https://your-app.onrender.com  (no trailing slash)
} = process.env;

const COOKIE_NAME = 'rod_session';
const SESSION_MAX_AGE = 1000 * 60 * 60 * 24 * 14; // 14 days

// Set once by index.js right after it creates its Client, same as
// api.js's setClient — see the comment there for why this can't just
// require index.js directly. Lets fetchGuildMember below go through
// discord.js's own REST manager (queued, rate-limit-aware) instead of a
// blind fetch(), once the bot's gateway connection is actually up.
let discordClient = null;
function setClient(client) {
  discordClient = client;
}

function redirectUri() {
  return `${PUBLIC_URL}/auth/callback`;
}

function loginUrl(state) {
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: 'identify',
    prompt: 'consent',
    state: state || '',
  });
  return `https://discord.com/api/oauth2/authorize?${params.toString()}`;
}

async function exchangeCode(code) {
  const body = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    client_secret: DISCORD_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
  });
  // A 429 here comes from Discord limiting this server's IP (shared on
  // Render's free plan) — wait what it asks once, if that's short, and retry.
  for (let attempt = 1; ; attempt++) {
    const res = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (res.ok) return res.json();
    const retry = Number(res.headers.get('retry-after'));
    if (res.status === 429 && attempt === 1 && Number.isFinite(retry) && retry <= 6) {
      await new Promise((r) => setTimeout(r, Math.max(500, retry * 1000)));
      continue;
    }
    const err = new Error(`Discord token exchange failed: ${res.status}${res.status === 429 && Number.isFinite(retry) ? ` (retry after ${retry} s)` : ''}`);
    err.status = res.status;
    err.retryAfterSec = Number.isFinite(retry) ? retry : null;
    throw err;
  }
}

async function fetchDiscordUser(accessToken) {
  const res = await fetch('https://discord.com/api/users/@me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) { const err = new Error(`Discord /users/@me failed: ${res.status}`); err.status = res.status; throw err; }
  return res.json();
}

// Uses the BOT token (not the user's OAuth token) to read the user's guild
// member record — this is how we get their roles without needing the
// guilds.members.read scope, which requires per-user approval in Discord's
// Linked Roles flow. The bot is already in the guild, so this just works.
// Prefers going through the real discord.js client (queued + rate-limit-
// aware, and free if the member's already cached from something else),
// falling back to a raw fetch() only in the narrow window right after a
// deploy before the bot's gateway connection is up — login still works
// during that window, just without the REST manager's protections.
function normalizeMember(member) {
  if (!member) return null;
  return {
    user: {
      id: member.user.id,
      username: member.user.username,
      global_name: member.user.globalName ?? member.user.global_name ?? null,
      avatar: member.user.avatar,
      bot: !!member.user.bot,
    },
    nick: member.nickname || null,
    roles: [...member.roles.cache.keys()],
  };
}

async function fetchGuildMember(userId) {
  if (discordClient && discordClient.isReady && discordClient.isReady()) {
    const guild = discordClient.guilds.cache.get(GUILD_ID);
    if (guild) {
      try {
        return normalizeMember(await guild.members.fetch(userId));
      } catch (e) {
        // Discord's "Unknown Member" error (not a raw HTTP 404 — discord.js
        // throws instead of returning null) — same "not in this guild"
        // case the raw-REST fallback below handles with res.status === 404.
        if (e.code === 10007 || e.status === 404) return null;
        throw e;
      }
    }
  }
  const res = await fetch(`https://discord.com/api/guilds/${GUILD_ID}/members/${userId}`, {
    headers: { Authorization: `Bot ${DISCORD_TOKEN}` },
  });
  if (res.status === 404) return null; // not a member of the guild
  if (!res.ok) { const err = new Error(`Discord guild member lookup failed: ${res.status}`); err.status = res.status; throw err; }
  return res.json();
}

// Resolves the "Dahalo" role's Discord ID by name — same lookup
// findDahaloRole() (event-render.js) and fetchDahaloMembersRaw() (api.js)
// already do, so no separate DAHALO_ROLE_ID env var is needed. The
// trade-off: unlike ADMIN_ROLE_ID/OFFICER_ROLE_ID (fixed IDs), renaming
// that Discord role silently breaks this — the role stops resolving,
// roleForMember() below then finds no ordinary member has it, and every
// non-officer/admin guild member is locked out until the role is either
// renamed back or this lookup is pointed at a real ID. Cached briefly
// since it's one extra Discord API call per resolution.
let dahaloRoleIdCache = { id: null, ts: 0, pending: null };
const DAHALO_ROLE_ID_CACHE_TTL = 60 * 1000;

async function fetchDahaloRoleId() {
  if (dahaloRoleIdCache.id && Date.now() - dahaloRoleIdCache.ts < DAHALO_ROLE_ID_CACHE_TTL) {
    return dahaloRoleIdCache.id;
  }
  // Same in-flight de-dup as api.js's Discord-lookup routes — several
  // people logging in around the same time on a cold cache would otherwise
  // each fire their own Discord call here.
  if (!dahaloRoleIdCache.pending) {
    dahaloRoleIdCache.pending = (async () => {
      const res = await fetch(`https://discord.com/api/v10/guilds/${GUILD_ID}/roles`, {
        headers: { Authorization: `Bot ${DISCORD_TOKEN}` },
      });
      if (!res.ok) throw new Error(`Discord role lookup failed: ${res.status}`);
      const roles = await res.json();
      const dahalo = roles.find((r) => (r.name || '').toLowerCase() === 'dahalo');
      dahaloRoleIdCache = { id: dahalo ? dahalo.id : null, ts: Date.now(), pending: null };
      return dahaloRoleIdCache.id;
    })().catch((err) => {
      dahaloRoleIdCache.pending = null;
      throw err;
    });
  }
  return dahaloRoleIdCache.pending;
}

// 'admin'/'officer' for those roles. Everyone else needs the "Dahalo" role
// specifically to get in at all — just being in the guild isn't enough by
// itself anymore (an ally, alt, or applicant without that role is treated
// exactly like someone who isn't a guild member: null, blocked at login).
// Admins/officers bypass this Dahalo check entirely — those Discord roles
// already imply trust on their own.
//
// A roster manager marking someone inactive (see roster-store.js) then
// overrides ALL of the above, admin/officer included — inactive means no
// site access at all, on top of already being hidden from the roster tree
// and assign-player picker, until a roster manager flips them back.
async function roleForMember(member) {
  if (!member) return null;
  const roles = member.roles || [];

  let baseRole = null;
  if (ADMIN_ROLE_ID && roles.includes(ADMIN_ROLE_ID)) baseRole = 'admin';
  else if (OFFICER_ROLE_ID && roles.includes(OFFICER_ROLE_ID)) baseRole = 'officer';
  else {
    const dahaloRoleId = await fetchDahaloRoleId();
    if (dahaloRoleId && roles.includes(dahaloRoleId)) baseRole = 'member';
  }
  if (!baseRole) return null;

  const userId = member.user && member.user.id;
  if (userId) {
    const positions = await rosterStore.loadPositions();
    if (rosterStore.getEntry(positions, userId).inactive) return null;
  }

  return baseRole;
}

// The session's role is re-checked against Discord (and the roster's
// inactive flag) at most this often — see attachUser below. Before, the
// role baked into the cookie at login was trusted for the full 14 days,
// so a demoted officer or a removed member kept their access until it
// expired.
const ROLE_RECHECK_MS = 10 * 60 * 1000;

// `expiresAtSec` keeps a refreshed cookie on the original login's expiry
// (a role re-check isn't a fresh login, so it doesn't extend the session).
function makeSessionCookie(res, payload, expiresAtSec) {
  const body = { id: payload.id, username: payload.username, avatar: payload.avatar, role: payload.role, rc: Date.now() };
  let token;
  let maxAge = SESSION_MAX_AGE;
  if (expiresAtSec) {
    token = jwt.sign({ ...body, exp: expiresAtSec }, SESSION_SECRET);
    maxAge = Math.max(0, expiresAtSec * 1000 - Date.now());
  } else {
    token = jwt.sign(body, SESSION_SECRET, { expiresIn: '14d' });
  }
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge,
    path: '/',
  });
}

function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

function readSession(req) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return null;
  try {
    return jwt.verify(token, SESSION_SECRET);
  } catch {
    return null;
  }
}

// Fresh role lookups, shared across requests: one Discord call per user per
// ROLE_RECHECK_MS no matter how many requests (or cookies still carrying an
// older check time) arrive meanwhile, and concurrent requests wait on the
// same in-flight lookup instead of each firing their own.
const roleChecks = new Map(); // userId -> { role, at } | { pending }

async function currentRoleFor(userId) {
  const cached = roleChecks.get(userId);
  if (cached && cached.pending) return cached.pending;
  if (cached && Date.now() - cached.at < ROLE_RECHECK_MS) return cached.role;
  const pending = (async () => {
    const member = await fetchGuildMember(userId);
    return roleForMember(member);
  })();
  roleChecks.set(userId, { pending });
  try {
    const role = await pending;
    roleChecks.set(userId, { role, at: Date.now() });
    return role;
  } catch (err) {
    roleChecks.delete(userId);
    throw err;
  }
}

// When the session was last checked against Discord: `rc` on cookies
// issued since role re-checks exist, the login time (iat) on older ones.
function sessionCheckedAt(session) {
  if (session.rc) return session.rc;
  return session.iat ? session.iat * 1000 : 0;
}

// Session → the user as of now, or null if they've lost access. Re-checks
// the role when it's older than ROLE_RECHECK_MS. If Discord can't be
// reached, the existing role is kept and the check is retried on the next
// request, so a Discord outage doesn't log the whole guild out.
// `res` (optional) receives a refreshed cookie, or a cleared one.
async function resolveSessionUser(session, res) {
  if (!session || !session.id) return null;
  const user = { id: session.id, username: session.username, avatar: session.avatar, role: session.role };
  if (Date.now() - sessionCheckedAt(session) < ROLE_RECHECK_MS) return user;
  let role;
  try {
    role = await currentRoleFor(session.id);
  } catch (err) {
    console.warn(`Session role re-check failed for ${session.id} (keeping current role):`, err.message);
    return user;
  }
  if (!role) {
    if (res) clearSessionCookie(res);
    return null;
  }
  user.role = role;
  if (res) makeSessionCookie(res, user, session.exp);
  return user;
}

// Attaches req.user = { id, username, avatar, role } or null. Never blocks
// the request — at worst it waits on one Discord lookup every few minutes.
async function attachUser(req, res, next) {
  try {
    req.user = await resolveSessionUser(readSession(req), res);
  } catch (err) {
    console.error('attachUser failed:', err);
    req.user = null;
  }
  next();
}

// Any logged-in guild member — officer/admin included, since they're also
// members. Used for actions any Discord member should be able to do on the
// site (currently: viewing + signing up for events), as opposed to
// requireOfficer/requireAdmin which gate management actions.
function requireMember(req, res, next) {
  if (!req.user) {
    return res.status(403).json({ error: 'You need to be logged in with Discord to do that.' });
  }
  next();
}

function requireOfficer(req, res, next) {
  if (!req.user || (req.user.role !== 'officer' && req.user.role !== 'admin')) {
    return res.status(403).json({ error: 'Officer or admin access required.' });
  }
  next();
}

// ── KILLBOARD PREVIEW ACCESS ─────────────────────────────────────────────
// The Killboard / Battleboard pages are being tuned before going public, so
// only the Discord accounts listed in KILLBOARD_USER_IDS (comma-separated)
// can see them — by default just the GM's own account. Checked by id, never
// by name. Set the env var to open it to more people later.
const KILLBOARD_USER_IDS = new Set(
  (process.env.KILLBOARD_USER_IDS || '312233775192997889').split(',').map((s) => s.trim()).filter(Boolean)
);
// Battleboard access: officers and admins (role re-checked with Discord
// every 10 minutes), plus anyone listed in KILLBOARD_USER_IDS.
function hasKillboardAccess(user) {
  if (!user) return false;
  return user.role === 'officer' || user.role === 'admin' || KILLBOARD_USER_IDS.has(String(user.id));
}
// Who may post a kill to Discord by hand ("Post this" in the pop-up).
const KILLBOARD_POST_USER_IDS = new Set((process.env.KILLBOARD_POST_USER_IDS || '312233775192997889').split(',').map((x) => x.trim()).filter(Boolean));
function canPostKills(user) { return Boolean(user && KILLBOARD_POST_USER_IDS.has(String(user.id))); }
function requireKillboardAccess(req, res, next) {
  // 404 rather than 403, so members don't see an officer-only page advertised.
  if (!hasKillboardAccess(req.user)) return res.status(404).json({ error: 'Not found.' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
}

// ── ROSTER HIERARCHY MANAGERS ───────────────────────────────────────────
// A small, hand-picked pair of people who can restructure the roster tree
// (who's GM/Right Hand/Officer) and retire someone from the roster
// entirely — separate from, and narrower than, the officer/admin Discord
// roles above. This is intentionally not tied to a Discord role: it's two
// specific people, full stop.
//
// Prefer ROSTER_ADMIN_IDS (comma-separated Discord user IDs) once you have
// them — right-click each person in Discord > Copy User ID (Developer Mode
// must be on). IDs survive nickname/username changes; the name fallback
// below does not, so treat it as a bootstrap default, not a long-term setup.
const ROSTER_ADMIN_IDS = (process.env.ROSTER_ADMIN_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const ROSTER_ADMIN_NAMES = ['Shin7aro 👑', 'Erdan Silentread'];

function isRosterAdmin(user) {
  if (!user) return false;
  if (ROSTER_ADMIN_IDS.length > 0) return ROSTER_ADMIN_IDS.includes(user.id);
  return ROSTER_ADMIN_NAMES.includes(user.username);
}

function requireRosterAdmin(req, res, next) {
  if (!isRosterAdmin(req.user)) {
    return res.status(403).json({ error: 'Only the roster managers can do that.' });
  }
  next();
}

// ── SITE THEME SWITCH ───────────────────────────────────────────────────
// Unlike ROSTER_ADMIN above (a fixed hand-picked pair), this tracks
// whoever *currently* holds the "gm" or "right_hand" seat in the roster
// tree (see roster-store.js) — so the right people can always switch the
// site theme without an env var edit every time leadership changes.
async function isThemeManager(user) {
  if (!user) return false;
  const positions = await rosterStore.loadPositions();
  const tier = rosterStore.getEntry(positions, user.id).tier;
  return tier === 'gm' || tier === 'right_hand';
}

async function requireThemeManager(req, res, next) {
  try {
    if (!(await isThemeManager(req.user))) {
      return res.status(403).json({ error: 'Only the Guild Master or Right Hand can change the site theme.' });
    }
    next();
  } catch (err) {
    next(err);
  }
}

// ── EMOJI LINKING PAGE ──────────────────────────────────────────────────
// One person, full stop — same shape as ROSTER_ADMIN above (ID list wins if
// set, name fallback otherwise), but narrower: this gates the secret
// "Emoji Linking" nav page (public/emoji-linking.html) that maps each of
// the 136 weapons to a bot emoji, plus the write side of the
// /api/weapon-emojis route it saves to. Reading that map (so the comp
// editor can auto-resolve an emoji when a weapon's picked) still only
// needs requireOfficer — see api.js.
//
// Prefer EMOJI_ADMIN_IDS (comma-separated Discord user IDs) once you have
// them, for the same reason ROSTER_ADMIN_IDS is preferred above.
const EMOJI_ADMIN_IDS = (process.env.EMOJI_ADMIN_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const EMOJI_ADMIN_NAMES = ['Shin7aro 👑'];

function isEmojiAdmin(user) {
  if (!user) return false;
  if (EMOJI_ADMIN_IDS.length > 0) return EMOJI_ADMIN_IDS.includes(user.id);
  return EMOJI_ADMIN_NAMES.includes(user.username);
}

function requireEmojiAdmin(req, res, next) {
  if (!isEmojiAdmin(req.user)) {
    return res.status(403).json({ error: 'Only Shin7aro can do that.' });
  }
  next();
}

module.exports = {
  COOKIE_NAME,
  setClient,
  loginUrl,
  exchangeCode,
  fetchDiscordUser,
  fetchGuildMember,
  roleForMember,
  makeSessionCookie,
  clearSessionCookie,
  readSession,
  resolveSessionUser,
  attachUser,
  requireMember,
  requireOfficer,
  hasKillboardAccess,
  canPostKills,
  requireKillboardAccess,
  requireAdmin,
  isRosterAdmin,
  requireRosterAdmin,
  isThemeManager,
  requireThemeManager,
  isEmojiAdmin,
  requireEmojiAdmin,
};
