// api.js
// All the HTTP surface the website needs. Mounted onto the bot's existing
// Express app in index.js. Everything here shares the same Upstash Redis
// database as the Discord bot (via storage.js / builds-store.js /
// home-store.js / comps.js) — a comp or build created in Discord shows up
// on the site and vice versa.

const express = require('express');
const storage = require('./storage');
const path = require('path');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');

const auth = require('./web-auth');
const buildsStore = require('./builds-store');
const homeStore = require('./home-store');
const comps = require('./comps');
const activityStore = require('./activity-store');
const eventsStore = require('./events-store');
const eventRender = require('./event-render');
const eventTime = require('./event-time');
const itemMap = require('./item-map');
const lootStore = require('./loot-store');
const lootRender = require('./loot-render');
const rosterStore = require('./roster-store');
const weaponEmojiStore = require('./weapon-emoji-store');
const weaponAliasStore = require('./weapon-alias-store');
const buildSpellStore = require('./build-spell-store');
const spellMap = require('./spell-map');
const themeStore = require('./theme-store');
const userPrefs = require('./user-prefs-store');
const vodStore = require('./vod-store');
const vodWs = require('./vod-ws');
const announcementsStore = require('./announcements-store');
const announcementRender = require('./announcement-render');
const giveawayStore = require('./giveaway-store');
const giveawayRender = require('./giveaway-render');
const giveawayLive = require('./giveaway-live');
const killboardStore = require('./killboard-store');
const albion = require('./albion-api');
const killboardBattles = require('./killboard-battles');

const router = express.Router();

// ── ASYNC ERROR SAFETY NET ──────────────────────────────────────────────
// Express 4 doesn't catch a rejected promise from an async route handler —
// the request just hangs with no response. Storage reads/writes now throw
// when Redis can't be reached (instead of quietly pretending the data was
// empty — see storage.js), so every handler registered below is wrapped to
// pass any such error on to the JSON error handler at the bottom of this
// file. Handlers that already catch their own errors are unaffected.
function wrapAsync(fn) {
  if (typeof fn !== 'function' || fn.length === 4) return fn; // leave error handlers alone
  return function wrappedHandler(req, res, next) {
    try {
      const result = fn(req, res, next);
      if (result && typeof result.then === 'function') result.catch(next);
    } catch (err) {
      next(err);
    }
  };
}
for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
  const original = router[method].bind(router);
  router[method] = (routePath, ...handlers) => original(routePath, ...handlers.flat().map(wrapAsync));
}

router.use(cookieParser());
router.use(express.json());
router.use(auth.attachUser);

// ── DISCORD CLIENT WIRING ──────────────────────────────────────────────
// Set once by index.js right after it creates its Client (see the comment
// there) — this file can't require index.js directly, since index.js is the
// process entry point and re-running it would double-start the bot/server.
// Anything here that needs to post/edit a live Discord message (creating a
// site event, "Ping") goes through this instead, and fails gracefully with
// a clear error if the bot isn't connected yet rather than throwing.
let discordClient = null;
function setClient(client) {
  discordClient = client;
}
function requireDiscordClient(res) {
  if (!discordClient || !discordClient.isReady || !discordClient.isReady()) {
    res.status(503).json({ error: 'The bot is still starting up — try again in a few seconds.' });
    return null;
  }
  return discordClient;
}

// ── AUTH ────────────────────────────────────────────────────────────────

// Where to send someone after login: only a path on this site. Anything
// else — a full URL, a protocol-relative "//evil.example", a backslash
// variant browsers treat the same way, or control characters — falls back
// to the home page, so the login link can't be used to bounce a guild
// member to an outside site straight after they sign in.
function safeReturnTo(value) {
  if (typeof value !== 'string' || value.length > 512) return '/';
  if (!value.startsWith('/')) return '/';
  if (value.startsWith('//') || value.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return '/';
  return value;
}

router.get('/auth/login', (req, res) => {
  const state = crypto.randomBytes(16).toString('hex');
  const returnTo = safeReturnTo(req.query.returnTo);
  res.cookie('rod_oauth_state', JSON.stringify({ state, returnTo }), {
    httpOnly: true, secure: true, sameSite: 'lax', maxAge: 5 * 60 * 1000, path: '/',
  });
  res.redirect(auth.loginUrl(state));
});

router.get('/auth/callback', async (req, res) => {
  try {
    const raw = req.cookies && req.cookies.rod_oauth_state;
    const saved = raw ? JSON.parse(raw) : null;
    if (!saved || saved.state !== req.query.state) {
      return res.status(400).send('Login failed: state mismatch. Please try again.');
    }

    const tokenData = await auth.exchangeCode(req.query.code);
    const discordUser = await auth.fetchDiscordUser(tokenData.access_token);
    const member = await auth.fetchGuildMember(discordUser.id);
    const role = await auth.roleForMember(member);

    if (!role) {
      return res.status(403).send("You don't have access to this site — you need the Dahalo role and an active roster status.");
    }

    auth.makeSessionCookie(res, {
      id: discordUser.id,
      username: member.nick || discordUser.global_name || discordUser.username,
      avatar: discordUser.avatar,
      role,
    });

    res.clearCookie('rod_oauth_state', { path: '/' });
    res.redirect(safeReturnTo(saved.returnTo));
  } catch (err) {
    console.error('OAuth callback error:', err);
    if (err.status === 429 || (err.code === 429) || err.status === 503) {
      const wait = err.retryAfterSec ? ` Try again in about ${Math.max(1, Math.ceil(err.retryAfterSec / 60))} min.` : ' Try again in a few minutes.';
      return res.status(503).send(`Login failed: Discord is limiting requests from the site right now.${wait}`);
    }
    res.status(500).send('Login failed. Please try again.');
  }
});

router.get('/auth/logout', (req, res) => {
  res.clearCookie(auth.COOKIE_NAME, { path: '/' });
  res.redirect('/');
});

router.get('/auth/me', async (req, res) => {
  if (!req.user) return res.json({ user: null });
  // Computed fresh from the current ROSTER_ADMIN_IDS/name list (and same
  // for EMOJI_ADMIN_IDS/name, and the roster's gm/right_hand seat for
  // themeManager) on every call rather than baked into the session JWT, so
  // revoking/granting access takes effect immediately without forcing a
  // re-login.
  res.json({
    user: {
      ...req.user,
      rosterAdmin: auth.isRosterAdmin(req.user),
      emojiAdmin: auth.isEmojiAdmin(req.user),
      killboard: true, // every logged-in member
      battleboard: auth.hasKillboardAccess(req.user), // officers and admins
      killboardPost: auth.canPostKills(req.user),
      // A roster read failure shouldn't make the whole site look logged
      // out — just don't offer the theme switch until it can be checked.
      themeManager: await auth.isThemeManager(req.user).catch((err) => {
        console.error('auth/me: theme manager check failed', err);
        return false;
      }),
    },
  });
});

// ── MY PREFERENCES (per member) ──────────────────────────────────────────
// buildPing: whether Beau pings you with your role's build card in an event
// thread after you pick a role. Defaults to on. Changing it re-syncs open
// events right away (turning it off deletes your existing build messages;
// turning it on posts them for events you're already signed up to).
router.get('/api/me/prefs', auth.requireMember, async (req, res) => {
  try {
    res.json(await userPrefs.getPrefs(req.user.id));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load your preferences.' });
  }
});

router.put('/api/me/prefs', auth.requireMember, async (req, res) => {
  try {
    const { buildPing } = req.body || {};
    if (typeof buildPing !== 'boolean') {
      return res.status(400).json({ error: 'buildPing must be true or false.' });
    }
    const prefs = await userPrefs.setPrefs(req.user.id, { buildPing });
    eventsStore.requestSync();
    res.json(prefs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save your preferences.' });
  }
});

// ── SITE THEME (global — same for every visitor) ─────────────────────────
// GET is public so every page can pick up the current theme. Switching it
// is restricted to whoever currently holds the GM or Right Hand roster
// seat (see web-auth.js's requireThemeManager).
// ── STATUS (public, nothing secret) ─────────────────────────────────────
// Says whether the bot is connected to Discord and, if Discord is refusing
// the bot's calls, the HTTP status Discord answers with (401 = token
// rejected, 429 = rate limited / IP blocked). One real Discord call at most
// every 30 s, however often this is opened.
let statusProbe = { at: 0, result: null, pending: null };
async function probeDiscordRest() {
  if (statusProbe.result && Date.now() - statusProbe.at < 30000) return statusProbe.result;
  // While Discord has the IP blocked, don't ask again before the block
  // ends: each refused request counts against us.
  if (statusProbe.result && statusProbe.result.blockedUntil && Date.now() < statusProbe.result.blockedUntil) {
    return { ...statusProbe.result, retryAfterSec: Math.round((statusProbe.result.blockedUntil - Date.now()) / 1000) };
  }
  if (!statusProbe.pending) {
    statusProbe.pending = (async () => {
      let result;
      try {
        const r = await fetch('https://discord.com/api/v10/users/@me', {
          headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
          signal: AbortSignal.timeout(8000),
        });
        result = { ok: r.ok, status: r.status };
        if (!r.ok) {
          const text = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
          result.detail = text;
          const retry = r.headers.get('retry-after');
          if (retry) {
            result.retryAfterSec = Number(retry);
            if (r.status === 429 && Number(retry) > 0) {
              result.blockedUntil = Date.now() + Number(retry) * 1000;
              result.blockedUntilUtc = new Date(result.blockedUntil).toISOString();
            }
          }
          result.ipBlocked = /blocked from accessing our API|error code: 1015/i.test(text);
          result.global = r.headers.get('x-ratelimit-global') === 'true';
          result.cloudflare = /error code: 10\d\d|cloudflare/i.test(text);
        }
      } catch (err) {
        result = { ok: false, status: null, detail: String(err && err.message || err).slice(0, 160) };
      }
      statusProbe = { at: Date.now(), result, pending: null };
      return result;
    })();
  }
  return statusProbe.pending;
}

router.get('/api/status', async (req, res) => {
  const c = discordClient;
  const ready = Boolean(c && c.isReady && c.isReady());
  res.json({
    uptimeSec: Math.round(process.uptime()),
    bot: {
      ready,
      wsStatus: c && c.ws ? c.ws.status : null,
      pingMs: ready ? c.ws.ping : null,
      guildCached: ready ? Boolean(c.guilds.cache.get(process.env.GUILD_ID)) : false,
    },
    discordRest: await probeDiscordRest(),
    memberList: memberListStatus(),
    health: require('./health').summary(),
  });
});

router.get('/api/theme', async (req, res) => {
  try {
    res.json({ theme: await themeStore.loadTheme() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the site theme.' });
  }
});

router.post('/api/theme', auth.requireThemeManager, async (req, res) => {
  try {
    const { theme } = req.body || {};
    if (!themeStore.THEMES.includes(theme)) {
      return res.status(400).json({ error: `Theme must be one of: ${themeStore.THEMES.join(', ')}` });
    }
    const saved = await themeStore.saveTheme(theme);
    activityStore.log(req.user, 'theme.update', `Switched the site theme to "${saved}"`);
    res.json({ theme: saved });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to switch the site theme.' });
  }
});

// ── BUILDS ──────────────────────────────────────────────────────────────

router.get('/api/builds', async (req, res) => {
  try {
    res.json(await buildsStore.loadAllBuilds());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load builds.' });
  }
});

// ── BUILD CATEGORIES (officer/admin only) ─────────────────────────────────
// IMPORTANT: These routes must come BEFORE /api/builds/:tab to avoid route conflicts

router.get('/api/builds/categories', async (req, res) => {
  try {
    res.json(await buildsStore.loadCategories());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load categories.' });
  }
});

router.post('/api/builds/categories', auth.requireOfficer, async (req, res) => {
  try {
    const { label } = req.body;
    if (!label || typeof label !== 'string' || !label.trim()) {
      return res.status(400).json({ error: 'Category label is required.' });
    }
    
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (!id) return res.status(400).json({ error: 'Category label needs at least one letter or number.' });

    // Check + add as one locked step (buildsStore.updateCategories), so two
    // categories created at the same moment can't overwrite each other.
    const newCategory = await buildsStore.updateCategories((categories) => {
      if (categories.some(c => c.id === id)) return null;
      const created = { id, label: label.trim(), order: categories.length };
      categories.push(created);
      return created;
    });
    if (!newCategory) {
      return res.status(400).json({ error: 'A category with this name already exists.' });
    }
    activityStore.log(req.user, 'builds.category.create', `Created category: ${label}`);
    
    // Secondary/optional: reset this id's builds list to empty. This must
    // never turn a successful category creation into a 500 — the category
    // itself is already saved above, so a hiccup here is non-fatal to the
    // response — but it retries and verifies the write so a same-named
    // category reused after a deletion can't inherit old leftover builds.
    try {
      const reset = await buildsStore.purgeOrResetCategoryBuilds(id, []);
      if (!reset) {
        console.error(`builds.category.create: could not confirm builds reset for "${id}" after retries`);
      }
    } catch (secondaryErr) {
      console.error('builds.category.create: secondary builds init failed (non-fatal)', secondaryErr);
    }
    
    res.json(newCategory);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create category.' });
  }
});

router.put('/api/builds/categories/:id', auth.requireOfficer, async (req, res) => {
  try {
    const { label } = req.body;
    if (!label || typeof label !== 'string' || !label.trim()) {
      return res.status(400).json({ error: 'Category label is required.' });
    }
    
    const category = await buildsStore.updateCategories((categories) => {
      const found = categories.find(c => c.id === req.params.id);
      if (found) found.label = label.trim();
      return found || null;
    });

    if (!category) {
      return res.status(404).json({ error: 'Category not found.' });
    }
    activityStore.log(req.user, 'builds.category.update', `Renamed category: ${req.params.id} to ${label}`);
    res.json(category);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update category.' });
  }
});

router.delete('/api/builds/categories/:id', auth.requireOfficer, async (req, res) => {
  try {
    // Default categories are deletable like any other. The only hard rule is
    // that the list can never be emptied: loadCategories() re-seeds the
    // built-in defaults whenever it finds an empty list, so deleting the last
    // category would silently resurrect all seven of them.
    const outcome = await buildsStore.updateCategories((categories) => {
      const index = categories.findIndex(c => c.id === req.params.id);
      if (index === -1) return 'not_found';
      if (categories.length <= 1) return 'last_one';
      categories.splice(index, 1);
      return 'deleted';
    });

    if (outcome === 'not_found') {
      return res.status(404).json({ error: 'Category not found.' });
    }
    if (outcome === 'last_one') {
      return res.status(400).json({ error: 'You must keep at least one category.' });
    }
    activityStore.log(req.user, 'builds.category.delete', `Deleted category: ${req.params.id}`);
    
    // Secondary/optional: clean up that category's builds data. Non-fatal to
    // this response — the category is already gone from the list — but this
    // retries and verifies the write actually landed, so the builds don't
    // silently survive in storage and reappear if the category is recreated.
    try {
      const purged = await buildsStore.purgeOrResetCategoryBuilds(req.params.id);
      if (!purged) {
        console.error(`builds.category.delete: could not confirm builds purge for "${req.params.id}" after retries`);
      }
    } catch (secondaryErr) {
      console.error('builds.category.delete: secondary builds cleanup failed (non-fatal)', secondaryErr);
    }
    
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete category.' });
  }
});

// Whitelists what a build may contain before it's stored: only the known
// fields, every value a plain string of sane length, and a known role. The
// builds page renders these into HTML for every visitor, so nothing an
// officer's request body carries beyond that shape is kept.
const BUILD_ROLES = new Set(['tank', 'dps', 'healer', 'support', 'gank']);
const BUILD_GEAR_FIELDS = ['weapon', 'offhand', 'head', 'chest', 'feet', 'cape', 'food', 'potion'];
const BUILD_GEAR_MAX = 80;
const BUILD_NOTE_MAX = 500;
const BUILDS_PER_TAB_MAX = 300;

function sanitizeBuild(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Each build must be an object.');
  if (!BUILD_ROLES.has(raw.role)) throw new Error(`Unknown build role: ${String(raw.role).slice(0, 20)}`);
  const out = { role: raw.role };
  for (const field of BUILD_GEAR_FIELDS) {
    const v = raw[field] == null ? '' : raw[field];
    if (typeof v !== 'string') throw new Error(`Build field "${field}" must be text.`);
    if (v.length > BUILD_GEAR_MAX) throw new Error(`Build field "${field}" is too long.`);
    out[field] = v.trim();
  }
  const note = raw.note == null ? '' : raw.note;
  if (typeof note !== 'string') throw new Error('Build note must be text.');
  if (note.length > BUILD_NOTE_MAX) throw new Error(`Build note is too long (max ${BUILD_NOTE_MAX} characters).`);
  out.note = note;
  return out;
}

router.put('/api/builds/:tab', auth.requireOfficer, async (req, res) => {
  try {
    if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Body must be an array of builds.' });
    if (req.body.length > BUILDS_PER_TAB_MAX) return res.status(400).json({ error: `Too many builds in one tab (max ${BUILDS_PER_TAB_MAX}).` });
    let clean;
    try {
      clean = req.body.map(sanitizeBuild);
    } catch (validationErr) {
      return res.status(400).json({ error: validationErr.message });
    }
    const saved = await buildsStore.saveTab(req.params.tab, clean);
    activityStore.log(req.user, 'builds.update', `Updated the "${req.params.tab}" build list (${saved.length} build${saved.length === 1 ? '' : 's'})`);
    res.json(saved);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message });
  }
});

// ── COMPS (officer/admin only, view + edit) ──────────────────────────────

router.get('/api/comps', auth.requireOfficer, async (req, res) => {
  try {
    const compsList = await comps.listComps();
    // Enrich with creator usernames — optional: if Discord can't be reached
    // the comps still load, just with "Unknown" as the creator.
    const members = await fetchDahaloMembers().catch((err) => {
      console.warn('Comps: creator names unavailable —', err.message);
      return [];
    });
    const memberMap = new Map(members.map(m => [m.id, m.username]));
    
    const enriched = compsList.map(c => ({
      ...c,
      createdByUsername: memberMap.get(c.createdBy) || 'Unknown'
    }));
    
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load compositions.' });
  }
});

router.get('/api/comps/:key', auth.requireOfficer, async (req, res) => {
  const comp = await comps.getCompByKey(req.params.key);
  if (!comp) return res.status(404).json({ error: 'Composition not found.' });
  res.json(comp);
});

router.post('/api/comps', auth.requireOfficer, async (req, res) => {
  const { label, categories, eventType, iconWeapon } = req.body || {};
  if (!label || !categories) return res.status(400).json({ error: 'label and categories are required.' });
  const result = await comps.createCompStructured({ label, categories, eventType, iconWeapon, userId: req.user.id });
  if (!result) return res.status(400).json({ error: 'A composition with that name already exists, or it had no items.' });
  activityStore.log(req.user, 'comp.create', `Created composition "${label}"`);
  res.status(201).json(result);
});

router.put('/api/comps/:key', auth.requireOfficer, async (req, res) => {
  const { newLabel, categories, eventType, iconWeapon } = req.body || {};
  if (!newLabel || !categories) return res.status(400).json({ error: 'newLabel and categories are required.' });
  const result = await comps.updateCompStructured({
    key: req.params.key, newLabel, categories, eventType, iconWeapon, userId: req.user.id,
  });
  if (!result) return res.status(400).json({ error: 'Composition not found, name collision, or no items.' });
  activityStore.log(req.user, 'comp.update', `Updated composition "${newLabel}"`);
  res.json(result);
});

router.delete('/api/comps/:key', auth.requireOfficer, async (req, res) => {
  const existing = await comps.getCompByKey(req.params.key);
  const ok = await comps.deleteComp(req.params.key);
  if (!ok) return res.status(404).json({ error: 'Composition not found.' });
  activityStore.log(req.user, 'comp.delete', `Deleted composition "${existing ? existing.label : req.params.key}"`);
  res.status(204).end();
});

router.get('/api/comps-build-options', auth.requireOfficer, async (req, res) => {
  res.json(await buildsStore.listAllForLinking());
});

// ── SERVER EMOJIS (for the comp editor's emoji picker) ────────────────────
// Uses the BOT token, same pattern as web-auth.js's guild member lookup —
// no dependency on the live discord.js Client, so this works regardless of
// bot process timing and can't affect the bot's own connection.
let emojiCache = { data: null, fetchedAt: 0, pending: null };
const EMOJI_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min - avoids hammering Discord on every page load

// Reads straight from the bot's own live gateway cache instead of ever
// calling Discord's REST API — client.application.emojis.cache is kept in
// sync automatically once the bot's connected, so there's nothing to fetch
// here at all in the normal case, and this can never contribute to a rate
// limit. Falls back to the raw REST call (with the caching+dedup below)
// only if the bot's gateway connection isn't up yet, so this route still
// works during the brief window right after a deploy.
//
// Application emojis (not this guild's own emojis) on purpose — see
// weapon-emoji.js for why: this is what /emoji-sync-weapons populated with
// all 136 weapon icons, and the comp editor's emoji picker is specifically
// for per-weapon-line icons, not the Tank/DPS/Healer/Support role emojis
// (those are a separate guild-emoji lookup, findCustomRoleEmoji in
// event-render.js, used only when the bot builds its own embeds).
router.get('/api/discord-emojis', auth.requireOfficer, async (req, res) => {
  try {
    if (discordClient && discordClient.isReady && discordClient.isReady() && discordClient.application) {
      const emojis = discordClient.application.emojis.cache.map((e) => ({
        id: e.id,
        name: e.name,
        animated: !!e.animated,
        tag: `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`,
        url: e.imageURL({ extension: e.animated ? 'gif' : 'png', size: 32 }),
      }));
      return res.json(emojis);
    }

    if (emojiCache.data && Date.now() - emojiCache.fetchedAt < EMOJI_CACHE_TTL_MS) {
      return res.json(emojiCache.data);
    }
    // Concurrent requests during a cold cache (e.g. several officers
    // loading a page right after a fresh deploy, when the in-memory cache
    // resets) share this same in-flight fetch instead of each hitting
    // Discord separately — that stampede is what trips Discord's 429 rate
    // limit even with the TTL cache above in place.
    if (!emojiCache.pending) {
      emojiCache.pending = (async () => {
        const discordRes = await fetch(`https://discord.com/api/v10/applications/${process.env.CLIENT_ID}/emojis`, {
          headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
        });
        if (!discordRes.ok) throw new Error(`Discord emoji lookup failed: ${discordRes.status}`);
        const { items: raw } = await discordRes.json();
        const emojis = raw.map((e) => ({
          id: e.id,
          name: e.name,
          animated: !!e.animated,
          tag: `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`,
          url: `https://cdn.discordapp.com/emojis/${e.id}.${e.animated ? 'gif' : 'png'}?size=32`,
        }));
        emojiCache = { data: emojis, fetchedAt: Date.now(), pending: null };
        return emojis;
      })().catch((err) => {
        emojiCache.pending = null; // let the next request retry instead of staying stuck on a failed fetch
        throw err;
      });
    }
    res.json(await emojiCache.pending);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load weapon emojis.' });
  }
});

// ── WEAPON EMOJI LINKS ──────────────────────────────────────────────────
// The persistent weapon-name -> emoji map the (Shin7aro-only) Emoji
// Linking page maintains. Read side is any officer/admin, same as
// /api/discord-emojis above — the comp editor loads this on every page
// visit to auto-fill a line's emoji the moment a weapon's picked, so it no
// longer needs its own per-line emoji picker. Write side is
// requireEmojiAdmin, not requireAdmin — this is intentionally narrower
// than the site's admin role.

router.get('/api/weapon-emojis', auth.requireOfficer, async (req, res) => {
  res.json(await weaponEmojiStore.loadWeaponEmojis());
});

router.put('/api/weapon-emojis/:weapon', auth.requireEmojiAdmin, async (req, res) => {
  const weapon = decodeURIComponent(req.params.weapon);
  if (!itemMap.WEAPON_NAMES.includes(weapon)) return res.status(400).json({ error: 'Unknown weapon.' });
  const emoji = (req.body && typeof req.body.emoji === 'string' && req.body.emoji.trim()) || null;
  const map = await weaponEmojiStore.setWeaponEmoji(weapon, emoji);
  activityStore.log(req.user, 'weapon-emoji.update', `${emoji ? 'Linked' : 'Unlinked'} emoji for "${weapon}"`);
  res.json(map);
});

// ── WEAPON DISPLAY-NAME ALIASES ─────────────────────────────────────────
// The persistent weapon-name -> short custom display-name map the (same
// Shin7aro-only) Emoji Linking page maintains — lets a weapon show up as
// whatever short name guild members actually call it ("GA" for "Great
// Arcane Staff") wherever its name is shown in the comp editor and on
// event pages, instead of the official in-game name. Read side is public
// (no auth) — unlike /api/weapon-emojis, this needs to render correctly
// on the events page for anyone viewing it, not just officers. Write side
// is requireEmojiAdmin, same as the emoji map above.

router.get('/api/weapon-aliases', async (req, res) => {
  res.json(await weaponAliasStore.loadWeaponAliases());
});

router.put('/api/weapon-aliases/:weapon', auth.requireEmojiAdmin, async (req, res) => {
  const weapon = decodeURIComponent(req.params.weapon);
  if (!itemMap.WEAPON_NAMES.includes(weapon)) return res.status(400).json({ error: 'Unknown weapon.' });
  const alias = (req.body && typeof req.body.alias === 'string' && req.body.alias.trim().slice(0, 24)) || null;
  const map = await weaponAliasStore.setWeaponAlias(weapon, alias);
  activityStore.log(req.user, 'weapon-alias.update', alias ? `Renamed "${weapon}" to "${alias}"` : `Cleared custom name for "${weapon}"`);
  res.json(map);
});

// ── BUILD SPELL CHOICES ──────────────────────────────────────────────────
// The persistent per-build spell-row choices, now surfaced on the real
// Builds page (public/js/builds.js) — every gear slot shows the spell
// chosen for THAT build, independent of any other build using the same
// gear (see build-spell-store.js's header: keyed by "<tab>:<index>", one
// entry per build, not per gear piece). See spell-map.js for the
// underlying gear -> spell-row data (generated from Albion's binary
// dumps + hand-verified corrections). Read is public — same as
// /api/builds above, everyone viewing a build sees its spell choices —
// write is requireOfficer, matching how build edits themselves are
// gated (PUT /api/builds/:tab below).

router.get('/api/build-spells', async (req, res) => {
  res.json(await buildSpellStore.loadAllBuildSpells());
});

router.put('/api/build-spells/:tab/:index', auth.requireOfficer, async (req, res) => {
  const { tab, index } = req.params;
  const idx = parseInt(index, 10);
  if (!Number.isInteger(idx) || idx < 0) return res.status(400).json({ error: 'Invalid build index.' });

  const { slot, group, spell } = req.body || {};
  if (!slot || !group) return res.status(400).json({ error: 'Missing slot or group.' });

  const allBuilds = await buildsStore.loadAllBuilds();
  const build = (allBuilds[tab] || [])[idx];
  if (!build) return res.status(404).json({ error: 'Build not found.' });

  // The row a click belongs to depends on which gear piece is actually
  // equipped in that slot on this build — look its spell rows up fresh
  // rather than trusting the client, so a stale page can't save a spell
  // that doesn't belong to this build's current gear.
  const gearName = build[slot];
  const gearEntry = gearName && spellMap.SPELL_MAP[gearName];
  const groupDef = gearEntry && gearEntry.groups.find((g) => g.key === group);
  if (!groupDef) return res.status(400).json({ error: `"${gearName || '(empty)'}" has no "${group}" spell row.` });

  const spellId = (typeof spell === 'string' && spell.trim()) || null;
  if (spellId && !groupDef.spells.some((s) => s.spell === spellId)) {
    return res.status(400).json({ error: 'That spell is not a valid choice for this row.' });
  }

  const buildKey = `${tab}:${idx}`;
  const saved = await buildSpellStore.setBuildSpellChoice(buildKey, slot, group, spellId);
  activityStore.log(req.user, 'build-spell.update', spellId
    ? `Set "${gearName}"'s ${groupDef.label} to ${spellId} on ${tab}#${idx}`
    : `Cleared "${gearName}"'s ${groupDef.label} on ${tab}#${idx}`);
  res.json(saved);
});

// ── HOME PAGE CONTENT ─────────────────────────────────────────────────────

router.get('/api/home', async (req, res) => {
  res.json(await homeStore.loadHomeContent());
});

router.put('/api/home', auth.requireAdmin, async (req, res) => {
  if (!req.body || typeof req.body !== 'object') return res.status(400).json({ error: 'Invalid body.' });
  const saved = await homeStore.saveHomeContent(req.body);
  activityStore.log(req.user, 'home.update', 'Updated home page content');
  res.json(saved);
});

// ── HISTORY (admin only) ──────────────────────────────────────────────────

router.get('/api/history', auth.requireAdmin, async (req, res) => {
  try {
    res.json(await activityStore.listEntries());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load history.' });
  }
});

// ── EVENTS ──────────────────────────────────────────────────────────────
// Viewing is public, same as builds — anyone with the link can see what's
// posted. Signing up / leaving needs to be a logged-in Discord member
// (auth.requireMember) since it records a real Discord user id. Creating,
// editing, closing, refreshing, and pinging are officer/admin only, mirrors
// the organizer-or-server-manager check the bot's own /event commands use.

// Resolves signed-up user ids to display names via the live bot client.
// Falls back to showing the raw id if the bot isn't connected or a lookup
// fails — never blocks the response on this.
// Resolves each signed-up user's SERVER display name — their nickname in
// this guild if they have one, else their global display name, else their
// bare username — same precedence the site's login already uses for
// organizerTag (see api.js's /auth/callback). Discord mentions (<@id>) in
// the bot's own embed already show the server nickname automatically; this
// is what makes the site's roster/signups match that instead of showing
// everyone's raw Discord username.
// Resolves both display name and avatar URL for each Discord user ID. Uses
// discord.js's own displayAvatarURL() (guild avatar > user avatar > Discord's
// built-in default avatar) so we don't have to hand-roll that fallback logic.
async function resolveUserInfo(ids) {
  if (!discordClient || ids.length === 0) return Object.fromEntries(ids.map((id) => [id, { username: id, avatarUrl: null }]));
  const guild = discordClient.guilds.cache.get(process.env.GUILD_ID);
  const entries = await Promise.all(
    ids.map(async (id) => {
      try {
        if (guild) {
          const member = await guild.members.fetch(id);
          return [id, { username: member.displayName, avatarUrl: member.displayAvatarURL({ extension: 'png', size: 64 }) }];
        }
        const u = await discordClient.users.fetch(id);
        return [id, { username: u.globalName || u.username, avatarUrl: u.displayAvatarURL({ extension: 'png', size: 64 }) }];
      } catch {
        return [id, { username: id, avatarUrl: null }];
      }
    })
  );
  return Object.fromEntries(entries);
}

// Per-role filled/total counts, in CATEGORY_ORDER — powers the role fill
// bars on the events list's cards and its "Next up" panel. Additive only:
// signedCount/totalSlots below are unchanged.
function roleFillFor(rows) {
  const byCat = new Map();
  for (const r of rows) {
    if (!byCat.has(r.category)) byCat.set(r.category, { category: r.category, filled: 0, total: 0 });
    const c = byCat.get(r.category);
    c.total += 1;
    if (r.signedUserId) c.filled += 1;
  }
  return eventsStore.CATEGORY_ORDER.filter((cat) => byCat.has(cat)).map((cat) => byCat.get(cat));
}

function summarizeEvent(event) {
  const rows = comps.expandAllCategoryRows(event.categories, eventsStore.CATEGORY_ORDER);
  return {
    roleFill: roleFillFor(rows),
    id: event.id,
    title: event.title,
    type: event.type,
    typeEmoji: eventsStore.EVENT_TYPE_EMOJI[event.type] || '🔷',
    time: event.time,
    startsAt: event.startsAt || null,
    mass: event.mass,
    sets: event.sets,
    gifUrl: event.gifUrl || null,
    gifCaption: event.gifCaption || null,
    closed: event.closed,
    cancelled: event.cancelled || false,
    organizerTag: event.organizerTag,
    compLabel: event.compLabel,
    signedCount: rows.filter((r) => r.signedUserId).length,
    totalSlots: rows.length,
    createdAt: event.createdAt,
  };
}

async function detailEvent(event) {
  const rows = comps.expandAllCategoryRows(event.categories, eventsStore.CATEGORY_ORDER).map((row) => ({
    ...row,
    iconUrl: row.name ? itemMap.itemImageUrl(row.name) : null,
    options: row.options
      ? row.options.map((o) => ({ ...o, iconUrl: itemMap.itemImageUrl(o.name) }))
      : null,
  }));
  const userIds = [...new Set(rows.map((r) => r.signedUserId).filter(Boolean))];
  const userInfo = await resolveUserInfo(userIds);
  const rowsWithNames = rows.map((r) => ({
    ...r,
    signedUsername: r.signedUserId ? userInfo[r.signedUserId].username : null,
    signedAvatarUrl: r.signedUserId ? userInfo[r.signedUserId].avatarUrl : null,
  }));

  // Per-category summary so the site can render a "sign up" dropdown for
  // legacy quota-mode categories (most comps are items-mode, where each row
  // above is already its own pickable slot).
  const categorySummary = {};
  for (const cat of eventsStore.CATEGORY_ORDER) {
    const c = event.categories[cat];
    if (!c) continue;
    categorySummary[cat] =
      c.mode === 'quota'
        ? { mode: 'quota', capacity: c.capacity, weaponOptions: c.weaponOptions, signedCount: c.signups.length }
        : { mode: 'items' };
  }

  return {
    ...summarizeEvent(event),
    organizerId: event.organizerId,
    channelId: event.channelId,
    compKey: event.compKey,
    noShows: event.noShows || [],
    rows: rowsWithNames,
    categories: categorySummary,
  };
}

router.get('/api/events', auth.requireMember, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const list = Object.values(events)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map(summarizeEvent);
    res.json(list);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load events.' });
  }
});

router.get('/api/events/:id', auth.requireMember, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load event.' });
  }
});

// Comp picker for the create/edit forms — reuses the same officer-gated
// comp list the compositions page already exposes.
router.get('/api/events-comp-options', auth.requireOfficer, async (req, res) => {
  try {
    res.json(await comps.listComps());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load compositions.' });
  }
});

// Channel picker for the create form — text-postable channels only.
// Uses the bot token directly (same pattern as web-auth.js's guild member
// lookup), so this works even before the live Client has finished connecting.
// Only these channels are offered when creating an event from the site —
// keeps organizers from accidentally posting an event somewhere it doesn't
// belong. Update this list if the channel names change or more get added.
const EVENT_CHANNEL_NAMES = ['chill-activities', 'cta', 'beau-bot-phase-de-test'];

// Discord's per-channel emoji icon (set via right-click a channel > Edit
// Channel > pick an emoji) isn't cosmetic-only — it's actually prepended
// straight into the channel's `name` string the API returns, e.g.
// "🎙chill-activities" instead of "chill-activities". Strip any leading
// run of non-alphanumeric characters before comparing so a channel that
// has one of these icons set still matches its plain name in the list
// above, instead of silently failing an exact-string match.
function stripLeadingChannelIcon(name) {
  return String(name || '').toLowerCase().replace(/^[^a-z0-9]+/, '');
}

// Same TTL-cache-plus-in-flight-dedup pattern as emojiCache above — this
// route used to have no caching at all, hitting Discord fresh on every
// single request, which is exactly what was tripping Discord's 429 rate
// limit whenever a few officers loaded the "new event" form around the
// same time (especially right after a deploy, when the cache is cold).
let discordChannelsCache = { data: null, fetchedAt: 0, pending: null };
const DISCORD_CHANNELS_CACHE_TTL_MS = 5 * 60 * 1000;

router.get('/api/discord-channels', auth.requireOfficer, async (req, res) => {
  try {
    // Same "read the bot's live gateway cache instead of calling Discord's
    // REST API" approach as /api/discord-emojis above — the Guilds intent
    // keeps guild.channels.cache in sync automatically, so the normal case
    // costs zero Discord API calls. Falls back to the raw REST call (with
    // caching+dedup) only while the client isn't connected yet.
    const guild = discordClient && discordClient.isReady && discordClient.isReady()
      ? discordClient.guilds.cache.get(process.env.GUILD_ID)
      : null;
    if (guild) {
      // type 0 = text, 5 = announcement — the only channel types a bot can
      // post a plain message + buttons into — further narrowed to just the
      // approved event channels.
      const channels = guild.channels.cache
        .filter((c) => (c.type === 0 || c.type === 5) && EVENT_CHANNEL_NAMES.includes(stripLeadingChannelIcon(c.name)))
        .map((c) => ({ id: c.id, name: c.name }));
      return res.json(channels);
    }

    if (discordChannelsCache.data && Date.now() - discordChannelsCache.fetchedAt < DISCORD_CHANNELS_CACHE_TTL_MS) {
      return res.json(discordChannelsCache.data);
    }
    if (!discordChannelsCache.pending) {
      discordChannelsCache.pending = (async () => {
        const discordRes = await fetch(`https://discord.com/api/v10/guilds/${process.env.GUILD_ID}/channels`, {
          headers: { Authorization: `Bot ${process.env.DISCORD_TOKEN}` },
        });
        if (!discordRes.ok) {
          // Surface what Discord actually said (401 = bad/expired token, 403 =
          // bot isn't in that guild or lacks View Channel, 429 = rate-limited,
          // etc.) instead of a bare status code — this is what used to show up
          // as a generic "Failed to load channels." toast with the real reason
          // only visible in the Render logs.
          const detail = await discordRes.text().catch(() => '');
          throw new Error(`Discord channel lookup failed: ${discordRes.status} ${detail}`.trim());
        }
        const raw = await discordRes.json();
        const channels = raw
          .filter((c) => (c.type === 0 || c.type === 5) && EVENT_CHANNEL_NAMES.includes(stripLeadingChannelIcon(c.name)))
          .map((c) => ({ id: c.id, name: c.name }));
        discordChannelsCache = { data: channels, fetchedAt: Date.now(), pending: null };
        return channels;
      })().catch((err) => {
        discordChannelsCache.pending = null; // let the next request retry instead of staying stuck on a failed fetch
        throw err;
      });
    }
    res.json(await discordChannelsCache.pending);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: `Failed to load channels: ${err.message}` });
  }
});

// Guild members with the "Dahalo" role — powers the officer/admin-only
// "assign a player" dropdown on the events page (manual add, mirroring the
// Discord thread command in index.js), the roster hierarchy editor, and
// every profile page (any logged-in member, not just officers, so this is
// hit far more often than the other raw-REST routes above). The member
// list itself still needs a raw REST call — it doesn't need the privileged
// GUILD_MEMBERS gateway intent (the List Guild Members REST endpoint
// doesn't require it, only the gateway/cache-based discord.js helpers do),
// but the role lookup that precedes it can skip Discord's API entirely and
// read the bot's live guild.roles.cache instead, same as the channels/
// emojis routes above. Cached + de-duped the same way as those too.
let dahaloMembersRawCache = { data: null, ts: 0, pending: null };
// Fresh for 5 minutes. After that the list is refreshed, but if Discord
// refuses (429 rate limit, outage) the last good list is served instead of
// failing the page — comps, roster, events and profiles keep working. The
// last good list is also kept in Redis so a restart doesn't start empty.
const DAHALO_MEMBERS_CACHE_TTL = 5 * 60 * 1000;
const MEMBERS_SAVED_KEY = 'discord_members_cache';
const MEMBERS_SAVED_PATH = path.join(__dirname, 'discord-members-cache.json');
// While Discord is rate limiting us, don't ask again until it says we may:
// every refused call counts toward Discord's invalid-request limit, which
// blocks the whole server IP for an hour when hit.
let membersCooldownUntil = 0;
let membersLastError = null;
let membersSavedLoaded = false;

class DiscordHttpError extends Error {
  constructor(what, res) {
    super(`${what}: ${res.status}`);
    this.status = res.status;
    const retry = Number(res.headers.get('retry-after'));
    this.retryAfterMs = Number.isFinite(retry) && retry > 0 ? retry * 1000 : null;
  }
}

function memberListStatus() {
  return {
    cachedMembers: dahaloMembersRawCache.data ? dahaloMembersRawCache.data.length : 0,
    ageSec: dahaloMembersRawCache.ts ? Math.round((Date.now() - dahaloMembersRawCache.ts) / 1000) : null,
    coolingDownSec: membersCooldownUntil > Date.now() ? Math.round((membersCooldownUntil - Date.now()) / 1000) : 0,
    lastError: membersLastError,
  };
}

async function loadSavedMembers() {
  if (membersSavedLoaded) return;
  membersSavedLoaded = true;
  try {
    const saved = await storage.loadJSON(MEMBERS_SAVED_KEY, MEMBERS_SAVED_PATH);
    if (!dahaloMembersRawCache.data && saved && Array.isArray(saved.members) && saved.members.length) {
      dahaloMembersRawCache = { data: saved.members, ts: Number(saved.ts) || 1, pending: null };
    }
  } catch (err) {
    console.warn('Member list: could not read the saved copy —', err.message);
  }
}

// The full Dahalo-role member list straight from Discord, no roster-store
// filtering applied — this is the only place that should ever see someone
// the roster managers have marked inactive (the hierarchy editor, so they
// can find and reactivate them again).
async function fetchDahaloMembersRaw() {
  await loadSavedMembers();
  const cached = dahaloMembersRawCache.data;
  if (cached && Date.now() - dahaloMembersRawCache.ts < DAHALO_MEMBERS_CACHE_TTL) return cached;
  if (cached && Date.now() < membersCooldownUntil) return cached;
  if (!cached && Date.now() < membersCooldownUntil) {
    throw new Error(`Discord is rate limiting the bot — try again in ${Math.ceil((membersCooldownUntil - Date.now()) / 1000)} s.`);
  }
  if (!dahaloMembersRawCache.pending) {
    dahaloMembersRawCache.pending = (async () => {
      const guildId = process.env.GUILD_ID;
      const botAuth = { Authorization: `Bot ${process.env.DISCORD_TOKEN}` };

      const cachedGuild = discordClient && discordClient.isReady && discordClient.isReady()
        ? discordClient.guilds.cache.get(guildId)
        : null;
      let dahaloRoleId;
      if (cachedGuild) {
        const role = cachedGuild.roles.cache.find((r) => (r.name || '').toLowerCase() === 'dahalo');
        dahaloRoleId = role ? role.id : null;
      } else {
        const rolesRes = await fetch(`https://discord.com/api/v10/guilds/${guildId}/roles`, { headers: botAuth });
        if (!rolesRes.ok) throw new DiscordHttpError('Discord role lookup failed', rolesRes);
        const roles = await rolesRes.json();
        const role = roles.find((r) => (r.name || '').toLowerCase() === 'dahalo');
        dahaloRoleId = role ? role.id : null;
      }
      if (!dahaloRoleId) {
        dahaloMembersRawCache = { data: [], ts: Date.now(), pending: null };
        return [];
      }

      const members = [];
      let after = '0';
      for (;;) {
        const membersRes = await fetch(
          `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000&after=${after}`,
          { headers: botAuth }
        );
        if (!membersRes.ok) throw new DiscordHttpError('Discord member list failed', membersRes);
        const page = await membersRes.json();
        if (page.length === 0) break;

        for (const m of page) {
          if (m.user && !m.user.bot && (m.roles || []).includes(dahaloRoleId)) {
            members.push({
              id: m.user.id,
              username: m.nick || m.user.global_name || m.user.username,
              avatar: m.user.avatar || null,
              joinedAt: m.joined_at || null,
            });
          }
        }

        if (page.length < 1000) break;
        after = page[page.length - 1].user.id;
      }

      members.sort((a, b) => a.username.localeCompare(b.username));
      dahaloMembersRawCache = { data: members, ts: Date.now(), pending: null };
      membersLastError = null;
      storage.saveJSONBestEffort(MEMBERS_SAVED_KEY, MEMBERS_SAVED_PATH, { ts: Date.now(), members });
      return members;
    })().catch((err) => {
      dahaloMembersRawCache.pending = null;
      // 429: wait what Discord asks (at least 60 s); other failures: 30 s.
      const wait = err.status === 429 ? Math.max(60000, err.retryAfterMs || 0) : 30000;
      membersCooldownUntil = Date.now() + Math.min(wait, 15 * 60 * 1000);
      membersLastError = { at: new Date().toISOString(), message: err.message };
      const stale = dahaloMembersRawCache.data;
      console.warn(`Member list: ${err.message} — ${stale ? `using the copy from ${Math.round((Date.now() - dahaloMembersRawCache.ts) / 60000)} min ago` : 'no saved copy yet'}; not asking Discord again for ${Math.round(wait / 1000)} s`);
      if (stale) return stale;
      throw err;
    });
  }
  return dahaloMembersRawCache.pending;
}

// Same as fetchDahaloMembersRaw(), minus anyone marked inactive.
async function fetchDahaloMembers() {
  const raw = await fetchDahaloMembersRaw();
  const positions = await rosterStore.loadPositions();
  return raw.filter((m) => !rosterStore.getEntry(positions, m.id).inactive);
}

router.get('/api/discord-members', auth.requireOfficer, async (req, res) => {
  try {
    res.json(await fetchDahaloMembers());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load guild members.' });
  }
});

// ── ROSTER (family-tree hierarchy page) ─────────────────────────────────
// Public read — anyone can see the guild's chain of command, same as the
// War Ledger. Never includes anyone marked inactive; that's enforced by
// building this off fetchDahaloMembers(), the already-filtered list.
router.get('/api/roster', async (req, res) => {
  try {
    const [members, positions, attendanceCounts] = await Promise.all([
      fetchDahaloMembers(),
      rosterStore.loadPositions(),
      computeAttendanceCounts(),
    ]);

    const attendanceTotal = (userId) => {
      const c = attendanceCounts.get(userId);
      return c ? c.all.PVP + c.all.PVE + c.all.Gank : 0;
    };

    const enriched = members.map((m) => {
      const entry = rosterStore.getEntry(positions, m.id);
      return {
        id: m.id,
        username: m.username,
        avatar: m.avatar,
        tier: entry.tier,
        order: entry.order,
        attendance: attendanceTotal(m.id),
      };
    });

    // Within each tier, the people who show up most come first. Manual
    // hierarchy order (and then name) only breaks attendance ties.
    const byTier = (tier) =>
      enriched
        .filter((m) => m.tier === tier)
        .sort((a, b) => b.attendance - a.attendance || a.order - b.order || a.username.localeCompare(b.username));

    // Attendance is used only as a sort key here; the roster endpoint is
    // public, so keep the exact counts out of the response.
    const publicMember = (m) => ({
      id: m.id,
      username: m.username,
      avatar: m.avatar,
      tier: m.tier,
      order: m.order,
    });

    res.json({
      gm: byTier('gm').map(publicMember),
      rightHand: byTier('right_hand').map(publicMember),
      officers: byTier('officer').map(publicMember),
      members: byTier('member').map(publicMember),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the roster.' });
  }
});

// Roster-manager-only view: every Dahalo-role member, including inactive
// ones (so Shin7aro/Erdan can find and reactivate someone), with their
// current tier/order/inactive status attached — powers the hierarchy
// editor on the roster page.
router.get('/api/roster/admin', auth.requireRosterAdmin, async (req, res) => {
  try {
    const raw = await fetchDahaloMembersRaw();
    const positions = await rosterStore.loadPositions();
    const enriched = raw
      .map((m) => {
        const entry = rosterStore.getEntry(positions, m.id);
        return { id: m.id, username: m.username, avatar: m.avatar, tier: entry.tier, order: entry.order, inactive: entry.inactive };
      })
      .sort((a, b) => a.username.localeCompare(b.username));
    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the roster.' });
  }
});

// Reassigns the manual ordering within one tier in one shot. Body:
// { tier, orderedIds: [userId, ...] } — the tier's members in the order
// they should appear. Defined BEFORE the /:userId route below — Express
// matches routes in order, and "reorder" would otherwise be swallowed by
// :userId.
router.put('/api/roster/admin/reorder', auth.requireRosterAdmin, async (req, res) => {
  const { tier, orderedIds } = req.body || {};
  if (!rosterStore.TIERS.includes(tier) || !Array.isArray(orderedIds)) {
    return res.status(400).json({ error: 'Invalid reorder request.' });
  }
  try {
    await rosterStore.setTierOrder(tier, orderedIds);
    const tierLabel = { gm: 'GM', right_hand: 'Right Hand', officer: 'Officer', member: 'Member' }[tier] || tier;
    await activityStore.log(req.user, 'roster.reorder', `Reordered the ${tierLabel} tier`);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reorder the roster.' });
  }
});

// Set one member's tier and/or active status. Roster-manager-only —
// enforced separately from (and more narrowly than) the officer/admin
// Discord roles, per web-auth.js's requireRosterAdmin.
router.put('/api/roster/admin/:userId', auth.requireRosterAdmin, async (req, res) => {
  const { userId } = req.params;
  const { tier, inactive, username } = req.body || {};

  if (tier !== undefined && !rosterStore.TIERS.includes(tier)) {
    return res.status(400).json({ error: 'Invalid tier.' });
  }

  const patch = {};
  if (tier !== undefined) patch.tier = tier;
  if (inactive !== undefined) patch.inactive = Boolean(inactive);

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'Nothing to update.' });
  }

  try {
    const updated = await rosterStore.setEntry(userId, patch);
    const who = username || userId;
    if (inactive !== undefined) {
      await activityStore.log(
        req.user,
        inactive ? 'roster.deactivate' : 'roster.reactivate',
        inactive ? `Moved ${who} to inactive` : `Reactivated ${who}`
      );
    } else {
      const tierLabel = { gm: 'GM', right_hand: 'Right Hand', officer: 'Officer', member: 'Member' }[tier] || tier;
      await activityStore.log(req.user, 'roster.tier', `Set ${who}'s roster tier to ${tierLabel}`);
    }
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update the roster.' });
  }
});

// Same roster as above, but open to any logged-in member (not just
// officers/admins) — powers the participant picker on the Loot Manager
// page, which every member can use.
router.get('/api/loot/members', auth.requireMember, async (req, res) => {
  try {
    res.json(await fetchDahaloMembers());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load guild members.' });
  }
});

// ── PROFILE ──────────────────────────────────────────────────────────────
// Maps the old, pre-PVP/PVE/Gank event "type" values (see events-store.js's
// EVENT_TYPES comment) onto the three attendance buckets below, so events
// created before that change still count toward attendance instead of
// being silently dropped. "Other" has no sensible bucket and is
// intentionally left uncounted — same as the retired "Economy" type
// (and its old "Tracking" alias), which no longer has a bucket to land in.
const LEGACY_EVENT_TYPE_BUCKET = {
  CTA: 'PVP',
  'Group Dungeon': 'PVE',
  'Ava Dungeon': 'PVE',
};

function attendanceBucketFor(type) {
  if (eventsStore.EVENT_TYPES.includes(type)) return type;
  return LEGACY_EVENT_TYPE_BUCKET[type] || null;
}

function emptyAttendanceBucket() {
  return { PVP: 0, PVE: 0, Gank: 0 };
}

// Guild-wide attendance tally in one pass over the event list. Shared by the
// officer leaderboard and the public roster ordering, so both use the exact
// same rule: closed, non-canceled events where the member signed up and was
// not marked as a no-show.
async function computeAttendanceCounts() {
  const events = await eventsStore.loadEvents();
  const weekCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const monthCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  // userId -> { all, week, month }, each a {PVP,PVE,Gank} counter.
  const counts = new Map();

  for (const event of Object.values(events)) {
    if (!event.closed) continue;
    if (event.cancelled) continue;
    const bucket = attendanceBucketFor(event.type);
    if (!bucket) continue;
    const noShows = new Set(event.noShows || []);
    const createdAt = event.createdAt || 0;
    for (const userId of eventsStore.getSignedUpUserIds(event)) {
      if (noShows.has(userId)) continue;
      if (!counts.has(userId)) counts.set(userId, { all: emptyAttendanceBucket(), week: emptyAttendanceBucket(), month: emptyAttendanceBucket() });
      const c = counts.get(userId);
      c.all[bucket] += 1;
      if (createdAt >= monthCutoff) c.month[bucket] += 1;
      if (createdAt >= weekCutoff) c.week[bucket] += 1;
    }
  }

  return counts;
}

// Attendance only counts CLOSED events — `noShows` is only known once an
// event is closed, so an open event's sign-up is just intent, not
// attendance yet. A no-show on a closed event doesn't count either, per
// its name.
//
// Also derives, from that same closed-event history:
//   - favoriteRole: whichever CATEGORY_ORDER role (Tank/Support/DPS/
//     Healer/Battlemount) this member's signed-up slot fell under most
//     often — ties keep whichever role was seen first.
//   - recentCampaigns: every closed event they attended (not a no-show
//     on), newest first.
//   - topWeaponsPvp / topWeaponsPve: every weapon they've actually signed
//     up and played across that same closed-event history, tallied
//     separately per bucket (a PVP signup only ever feeds topWeaponsPvp,
//     a PVE one only topWeaponsPve — Gank signups don't have a weapon
//     grid of their own and are left out of both), each sorted by play
//     count desc (ties keep whichever weapon was seen first) — the full
//     history, not capped, since both the profile page's grids and the
//     events-page snippet scroll/wrap this list rather than truncating
//     it. Every entry also carries `events`: the distinct closed events
//     that weapon was played in, newest first, so the profile page can
//     list them on hover and link each one back to the events page. A
//     multi-choice row (options) has no name of its own — the weapon
//     actually played lives at options[signedOptionIndex], same lookup
//     renderInfoCol's mySignedChoice uses on the events page.
// profile.js (the frontend) renders both of these directly, so they need
// to always be present — an empty roleCounts/campaigns list still
// resolves to `null`/`[]` rather than `undefined`.
async function computeProfileStats(userId) {
  const events = await eventsStore.loadEvents();
  const attendance = { PVP: 0, PVE: 0, Gank: 0 };
  // Same all-time attendance loop below also tallies the last-7-days and
  // last-30-days subsets as it goes, rather than extra passes over every
  // event — the profile page's all-time/weekly/monthly switch (officer/
  // admin only) then just swaps which of the three objects it displays,
  // client-side, no extra request.
  const attendanceWeek = { PVP: 0, PVE: 0, Gank: 0 };
  const attendanceMonth = { PVP: 0, PVE: 0, Gank: 0 };
  const weekCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const monthCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const roleCounts = {};
  const weaponCountsByBucket = { PVP: {}, PVE: {} };
  const weaponEventsByBucket = { PVP: {}, PVE: {} };
  // Which role slot each weapon was played in, per bucket — lets the
  // profile page tag every weapon with the role it's usually played as
  // (a weapon can sit in different categories across comps).
  const weaponRolesByBucket = { PVP: {}, PVE: {} };
  const campaigns = [];

  for (const event of Object.values(events)) {
    if (!event.closed) continue;
    if (event.cancelled) continue;
    if (!eventsStore.getSignedUpUserIds(event).includes(userId)) continue;
    const noShows = new Set(event.noShows || []);
    if (noShows.has(userId)) continue;

    const bucket = attendanceBucketFor(event.type);
    if (bucket) {
      attendance[bucket] += 1;
      const createdAt = event.createdAt || 0;
      if (createdAt >= monthCutoff) attendanceMonth[bucket] += 1;
      if (createdAt >= weekCutoff) attendanceWeek[bucket] += 1;
    }

    const rows = comps.expandAllCategoryRows(event.categories);
    for (const row of rows) {
      if (row.signedUserId === userId) {
        roleCounts[row.category] = (roleCounts[row.category] || 0) + 1;

        const weaponName = row.options
          ? (row.options[row.signedOptionIndex] && row.options[row.signedOptionIndex].name)
          : row.name;
        const weaponCounts = weaponCountsByBucket[bucket];
        if (weaponName && weaponCounts) {
          weaponCounts[weaponName] = (weaponCounts[weaponName] || 0) + 1;
          const roleTally = weaponRolesByBucket[bucket][weaponName] ||
            (weaponRolesByBucket[bucket][weaponName] = {});
          roleTally[row.category] = (roleTally[row.category] || 0) + 1;
          // One row per event per weapon, even if the player happened to
          // fill two slots with the same weapon in that event.
          const byEvent = weaponEventsByBucket[bucket][weaponName] ||
            (weaponEventsByBucket[bucket][weaponName] = new Map());
          if (!byEvent.has(event.id)) {
            byEvent.set(event.id, {
              id: event.id,
              title: event.title,
              type: event.type,
              createdAt: event.createdAt || 0,
            });
          }
        }
      }
    }

    campaigns.push({ id: event.id, title: event.title, type: event.type, createdAt: event.createdAt, startsAt: event.startsAt || null });
  }

  campaigns.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  let favoriteRole = null;
  let bestCount = 0;
  for (const role of comps.CATEGORY_ORDER) {
    const count = roleCounts[role] || 0;
    if (count > bestCount) {
      bestCount = count;
      favoriteRole = role;
    }
  }

  // Most-played role for one weapon in one bucket — ties keep the
  // CATEGORY_ORDER order, same as favoriteRole above.
  const weaponRoleFor = (bucket, name) => {
    const tally = weaponRolesByBucket[bucket][name] || {};
    let best = null;
    let bestN = 0;
    for (const role of comps.CATEGORY_ORDER) {
      if ((tally[role] || 0) > bestN) { bestN = tally[role]; best = role; }
    }
    return best;
  };

  const topWeaponsFrom = (bucket) => Object.entries(weaponCountsByBucket[bucket])
    .map(([name, count]) => ({
      name,
      count,
      role: weaponRoleFor(bucket, name),
      events: [...(weaponEventsByBucket[bucket][name] || new Map()).values()]
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
    }))
    .sort((a, b) => b.count - a.count);

  const topWeaponsPvp = topWeaponsFrom('PVP');
  const topWeaponsPve = topWeaponsFrom('PVE');

  // Every role always present (0 when never played) so the profile's role
  // chart can draw all five axes without guarding for missing keys.
  const roleCountsOut = {};
  for (const role of comps.CATEGORY_ORDER) roleCountsOut[role] = roleCounts[role] || 0;

  return { attendance, attendanceWeek, attendanceMonth, favoriteRole, roleCounts: roleCountsOut, recentCampaigns: campaigns, topWeaponsPvp, topWeaponsPve };
}

// One member's profile — role, attendance, and loot earned. Gated the
// same way events/loot data already is (auth.requireMember): the roster
// page's list of names is public, but the stats behind each name follow
// the same members-only boundary as the events/loot pages they're drawn
// from.
router.get('/api/profile/:userId', auth.requireMember, async (req, res) => {
  try {
    const { userId } = req.params;
    const raw = await fetchDahaloMembersRaw();
    const found = raw.find((m) => m.id === userId);

    const positions = await rosterStore.loadPositions();
    const entry = rosterStore.getEntry(positions, userId);

    const totals = await lootStore.getTotals();
    const lootRecord = totals.perMember[userId];

    const { attendance, attendanceWeek, attendanceMonth, favoriteRole, roleCounts, recentCampaigns, topWeaponsPvp, topWeaponsPve } = await computeProfileStats(userId);

    // Where this member's loot total ranks in the guild — same ordering as
    // the loot page's leaderboard (totalReceived, highest first).
    const lootRanked = Object.entries(totals.perMember || {})
      .filter(([, rec]) => rec && rec.totalReceived > 0)
      .sort((a, b) => b[1].totalReceived - a[1].totalReceived);
    const lootRankIndex = lootRanked.findIndex(([id]) => id === userId);

    res.json({
      id: userId,
      username: (found && found.username) || (lootRecord && lootRecord.username) || userId,
      avatar: (found && found.avatar) || null,
      tier: entry.tier,
      inactive: entry.inactive,
      inGuild: Boolean(found),
      memberSince: (found && found.joinedAt) || null,
      attendance,
      attendanceWeek,
      attendanceMonth,
      favoriteRole,
      roleCounts,
      recentCampaigns,
      topWeaponsPvp,
      topWeaponsPve,
      totalLootEarned: lootRecord ? lootRecord.totalReceived : 0,
      lootSplits: lootRecord ? lootRecord.splitsParticipated || 0 : 0,
      lootRank: lootRankIndex >= 0 ? lootRankIndex + 1 : null,
      lootRankOf: lootRanked.length,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load profile.' });
  }
});

// ── ATTENDANCE LEADERBOARD (officer/admin only) ─────────────────────────
// Same "closed events, not a no-show" attendance rule as computeProfileStats
// above, but tallied for every active guild member in one pass over the
// event list instead of one member at a time — computeProfileStats stays
// as-is for the single-member profile page, this is the guild-wide view.
async function computeAttendanceLeaderboard() {
  const counts = await computeAttendanceCounts();
  const members = await fetchDahaloMembers();
  const positions = await rosterStore.loadPositions();
  const withTotal = (b) => ({ ...b, total: b.PVP + b.PVE + b.Gank });

  const rows = members.map((m) => {
    const c = counts.get(m.id) || { all: emptyAttendanceBucket(), week: emptyAttendanceBucket(), month: emptyAttendanceBucket() };
    return {
      id: m.id,
      username: m.username,
      avatar: m.avatar,
      tier: rosterStore.getEntry(positions, m.id).tier,
      all: withTotal(c.all),
      week: withTotal(c.week),
      month: withTotal(c.month),
    };
  });

  rows.sort((a, b) => b.all.total - a.all.total || a.username.localeCompare(b.username));
  return rows;
}

router.get('/api/attendance-leaderboard', auth.requireOfficer, async (req, res) => {
  try {
    res.json(await computeAttendanceLeaderboard());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the attendance leaderboard.' });
  }
});

// ── GIVEAWAYS (officer page) ───────────────────────────────────────────
// Officers/admins only, every route. The entrant list is always worked out
// here from the settings — never taken from the browser — so the odds the
// page shows are exactly the ones the draw uses.

const GIVEAWAY_MAX_WINNERS = 20;
const GIVEAWAY_PRIZE_MAX = 120;
const GIVEAWAY_REASON_MAX = 200;
const GIVEAWAY_RECENT_WINNER_DAYS = 30;
const GIVEAWAY_ID_RE = /^[0-9a-f-]{36}$/;
const DISCORD_ID_RE = /^\d{5,25}$/;
const OFFICER_TIERS = new Set(['gm', 'right_hand', 'officer']);
const DAY_MS = 24 * 60 * 60 * 1000;

// "YYYY-MM-DD" → ms at the start of that UTC day, or null.
function parseDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function fmtDay(ms) {
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

// Validates the "who can enter" settings from the page. Returns
// { config } with clean values, or { error } with a message for the officer.
function cleanGiveawayConfig(body) {
  const pool = (body && body.pool) || {};
  const exclude = (body && body.exclude) || {};
  const config = {
    tickets: body && body.tickets === 'per_op' ? 'per_op' : 'equal',
    exclude: {
      officers: exclude.officers === true,
      recentWinners: exclude.recentWinners === true,
      inactive: exclude.inactive !== false,
    },
  };
  if (pool.mode === 'event') {
    if (!pool.eventId || typeof pool.eventId !== 'string') return { error: 'Pick an event.' };
    config.pool = { mode: 'event', eventId: pool.eventId };
  } else if (pool.mode === 'attendance') {
    const minOps = Math.floor(Number(pool.minOps));
    if (!Number.isFinite(minOps) || minOps < 1 || minOps > 1000) return { error: 'Minimum ops must be a whole number from 1 to 1000.' };
    const window = ['7d', '30d', 'month', 'custom', 'all'].includes(pool.window) ? pool.window : '30d';
    const now = Date.now();
    let from = 0;
    let to = now;
    if (window === '7d') from = now - 7 * DAY_MS;
    else if (window === '30d') from = now - 30 * DAY_MS;
    else if (window === 'month') { const d = new Date(now); from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); }
    else if (window === 'custom') {
      from = parseDay(pool.from);
      const toDay = parseDay(pool.to);
      if (from == null || toDay == null) return { error: 'Pick a start and end date.' };
      to = toDay + DAY_MS - 1; // the end date counts in full
      if (to < from) return { error: 'The end date is before the start date.' };
    }
    config.pool = { mode: 'attendance', window, from, to, minOps };
  } else if (pool.mode === 'signup') {
    config.pool = { mode: 'signup' };
    config.tickets = 'equal'; // everyone who presses Enter gets one ticket
  } else if (pool.mode === 'manual') {
    const ids = Array.isArray(pool.userIds) ? [...new Set(pool.userIds.map(String).filter((id) => DISCORD_ID_RE.test(id)))] : [];
    if (!ids.length) return { error: 'Pick at least one person.' };
    if (ids.length > 500) return { error: 'Too many people picked.' };
    config.pool = { mode: 'manual', userIds: ids };
    config.tickets = 'equal'; // no attendance window to weigh by
  } else {
    return { error: 'Choose who can enter.' };
  }
  // People officers quietly keep out of a draw-now giveaway. They still
  // show in the officers' list (to put them back), but can't be drawn.
  if (config.pool.mode !== 'signup' && Array.isArray(body && body.keepOut) && body.keepOut.length) {
    const ids = [...new Set(body.keepOut.map(String).filter((id) => DISCORD_ID_RE.test(id)))];
    if (ids.length > 500) return { error: 'Too many people kept out.' };
    if (ids.length) config.keepOut = ids;
  }
  return { config };
}

// Works out who's in for a set of (clean) settings: only people who still
// hold the Dahalo role can win, minus whatever the "leave out" options
// remove. Returns { entrants, totalTickets, left, scopeLabel } or { error }.
async function computeGiveawayEntrants(config) {
  const [members, positions, events] = await Promise.all([
    fetchDahaloMembersRaw(),
    rosterStore.loadPositions(),
    eventsStore.loadEvents(),
  ]);
  const byId = new Map(members.map((m) => [m.id, m]));
  const ops = new Map(); // userId -> ops counted for this giveaway
  let scopeLabel = '';

  const attendedBy = (event) => {
    const noShows = new Set(event.noShows || []);
    return eventsStore.getSignedUpUserIds(event).filter((id) => !noShows.has(id));
  };

  if (config.pool.mode === 'event') {
    const event = events[config.pool.eventId];
    if (!event) return { error: 'That event no longer exists.' };
    if (!event.closed || event.cancelled) return { error: 'Pick a closed event — no-shows are only known once an event is closed.' };
    for (const id of attendedBy(event)) ops.set(id, 1);
    scopeLabel = `Attended "${event.title}"`;
  } else if (config.pool.mode === 'attendance') {
    const { from, to, minOps, window } = config.pool;
    for (const event of Object.values(events)) {
      if (!event.closed || event.cancelled) continue;
      const at = event.createdAt || 0; // same clock as the attendance page
      if (at < from || at > to) continue;
      for (const id of attendedBy(event)) ops.set(id, (ops.get(id) || 0) + 1);
    }
    for (const [id, n] of ops) if (n < minOps) ops.delete(id);
    const range = window === '7d' ? 'in the last 7 days'
      : window === '30d' ? 'in the last 30 days'
      : window === 'month' ? 'this month'
      : window === 'all' ? 'all-time'
      : `from ${fmtDay(from)} to ${fmtDay(to)}`;
    scopeLabel = `${minOps}+ ${minOps === 1 ? 'op' : 'ops'} attended ${range}`;
  } else {
    // Hand-picked: show each person's all-time attendance for context.
    for (const id of config.pool.userIds) ops.set(id, 0);
    for (const event of Object.values(events)) {
      if (!event.closed || event.cancelled) continue;
      for (const id of attendedBy(event)) if (ops.has(id)) ops.set(id, ops.get(id) + 1);
    }
    scopeLabel = 'Picked by hand';
  }

  const recent = config.exclude.recentWinners
    ? await giveawayStore.recentWinnerIds(Date.now() - GIVEAWAY_RECENT_WINNER_DAYS * DAY_MS)
    : new Set();
  const left = { notInGuild: 0, officers: 0, inactive: 0, recentWinners: 0, hidden: 0 };
  const keepOut = new Set(config.keepOut || []);
  const entrants = [];
  const keptOut = [];
  for (const [id, count] of ops) {
    const member = byId.get(id);
    if (!member) { left.notInGuild += 1; continue; }
    const entry = rosterStore.getEntry(positions, id);
    if (config.exclude.officers && OFFICER_TIERS.has(entry.tier)) { left.officers += 1; continue; }
    if (config.exclude.inactive && entry.inactive) { left.inactive += 1; continue; }
    if (recent.has(id)) { left.recentWinners += 1; continue; }
    const person = {
      id,
      username: member.username,
      avatar: member.avatar || null,
      tier: entry.tier,
      ops: count,
      tickets: config.tickets === 'per_op' ? Math.max(1, count) : 1,
    };
    if (keepOut.has(id)) { left.hidden += 1; keptOut.push(person); continue; }
    entrants.push(person);
  }
  const byOdds = (a, b) => b.tickets - a.tickets || b.ops - a.ops || a.username.localeCompare(b.username);
  entrants.sort(byOdds);
  keptOut.sort(byOdds);
  const totalTickets = entrants.reduce((sum, e) => sum + e.tickets, 0);
  return { entrants, keptOut, totalTickets, left, scopeLabel };
}

// The @Dahalo role's id in the channel's server, for giveaway pings.
function dahaloRoleIdFor(channel) {
  const role = eventRender.findDahaloRole(channel && channel.guild);
  return role ? role.id : null;
}

// A text/announcement channel the bot can post an embed in, or null.
function giveawayChannel(client, channelId) {
  if (!DISCORD_ID_RE.test(String(channelId || ''))) return null;
  const guild = client.guilds.cache.get(process.env.GUILD_ID);
  const channel = guild && guild.channels.cache.get(String(channelId));
  if (!channel || (channel.type !== 0 && channel.type !== 5)) return null;
  const me = guild.members.me;
  const perms = me ? channel.permissionsFor(me) : null;
  if (perms && !perms.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) return null;
  return channel;
}

const giveawayUser = (req) => ({ id: req.user.id, username: req.user.username });

router.get('/api/giveaways/options', auth.requireOfficer, async (req, res) => {
  try {
    const client = discordClient && discordClient.isReady && discordClient.isReady() ? discordClient : null;
    const guild = client ? client.guilds.cache.get(process.env.GUILD_ID) : null;
    const me = guild ? guild.members.me : null;
    const channels = guild
      ? [...guild.channels.cache.values()]
        .filter((c) => c.type === 0 || c.type === 5)
        .filter((c) => { const p = me ? c.permissionsFor(me) : null; return p ? p.has(['ViewChannel', 'SendMessages', 'EmbedLinks']) : true; })
        .sort((a, b) => ((a.parent ? a.parent.rawPosition : -1) - (b.parent ? b.parent.rawPosition : -1)) || (a.rawPosition - b.rawPosition))
        .map((c) => ({ id: c.id, name: c.name, category: c.parent ? c.parent.name : null }))
      : [];
    const [events, members, positions] = await Promise.all([
      eventsStore.loadEvents(),
      fetchDahaloMembers(),
      rosterStore.loadPositions(),
    ]);
    const closedEvents = Object.values(events)
      .filter((e) => e.closed && !e.cancelled)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 150)
      .map((e) => ({ id: e.id, title: e.title, type: e.type, createdAt: e.createdAt || null, startsAt: e.startsAt || null }));
    res.json({
      botReady: Boolean(guild),
      channels,
      events: closedEvents,
      members: members.map((m) => ({ id: m.id, username: m.username, tier: rosterStore.getEntry(positions, m.id).tier })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load giveaway options.' });
  }
});

router.post('/api/giveaways/preview', auth.requireOfficer, async (req, res) => {
  const { config, error } = cleanGiveawayConfig(req.body);
  if (error) return res.status(400).json({ error });
  const result = await computeGiveawayEntrants(config);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});

router.get('/api/giveaways', auth.requireOfficer, async (req, res) => {
  res.json(await giveawayStore.list());
});

// ── Open giveaways (members press "Enter giveaway") ──
const GIVEAWAY_MAX_OPEN_DAYS = 60;
// Reminder choices for #event-reminders, in minutes (0 = off).
const GIVEAWAY_REMINDER_CHOICES = [0, 30, 60, 180, 360, 720, 1440];

// Shared checks for an open giveaway's editable settings. Every field is
// optional (only what's sent is checked); returns { patch } or { error }.
function cleanOpenSettings(body, { requireAll = false } = {}) {
  const patch = {};
  if (requireAll || body.prize !== undefined) {
    const prize = String(body.prize || '').trim();
    if (!prize) return { error: 'Name the prize.' };
    if (prize.length > GIVEAWAY_PRIZE_MAX) return { error: `Keep the prize under ${GIVEAWAY_PRIZE_MAX} characters.` };
    patch.prize = prize;
  }
  if (requireAll || body.winners !== undefined) {
    const count = Math.floor(Number(body.winners));
    if (!Number.isFinite(count) || count < 1 || count > GIVEAWAY_MAX_WINNERS) return { error: `Number of winners must be 1 to ${GIVEAWAY_MAX_WINNERS}.` };
    patch.winnersRequested = count;
  }
  if (requireAll || body.endsAt !== undefined) {
    const endsAt = Math.floor(Number(body.endsAt));
    if (!Number.isFinite(endsAt) || endsAt < Date.now() + 60 * 1000) return { error: 'Pick an end date and time at least a minute from now.' };
    if (endsAt > Date.now() + GIVEAWAY_MAX_OPEN_DAYS * DAY_MS) return { error: `The end date can be at most ${GIVEAWAY_MAX_OPEN_DAYS} days away.` };
    patch.endsAt = endsAt;
  }
  if (requireAll || body.reminderEveryMin !== undefined) {
    const every = Number(body.reminderEveryMin || 0);
    if (!GIVEAWAY_REMINDER_CHOICES.includes(every)) return { error: 'Pick how often to send reminders.' };
    patch.reminderEveryMin = every;
  }
  if (body.exclude !== undefined) {
    const ex = body.exclude || {};
    patch.exclude = { officers: ex.officers === true, recentWinners: ex.recentWinners === true, inactive: ex.inactive !== false };
  }
  return { patch };
}

// Starts one: saves it as open and posts the message with the Enter button
// in the channel the officer picked (required — it's how people enter).
router.post('/api/giveaways/open', auth.requireOfficer, async (req, res) => {
  const body = req.body || {};
  const settings = cleanOpenSettings(body, { requireAll: true });
  if (settings.error) return res.status(400).json({ error: settings.error });
  const { prize, winnersRequested: count, endsAt, reminderEveryMin } = settings.patch;
  const { config, error } = cleanGiveawayConfig({ ...body, pool: { mode: 'signup' } });
  if (error) return res.status(400).json({ error });

  const client = requireDiscordClient(res);
  if (!client) return;
  const channel = giveawayChannel(client, body.channelId);
  if (!channel) return res.status(400).json({ error: 'Pick a channel the bot can post in — people enter from that message.' });

  const record = await giveawayStore.create({
    source: 'site',
    status: 'open',
    prize,
    winnersRequested: count,
    config,
    scopeLabel: 'Everyone who pressed Enter giveaway',
    endsAt,
    reminderEveryMin,
    lastReminderAt: null,
    hidden: [],
    entries: [],
    entrants: [],
    totalTickets: 0,
    winners: [],
    drawnBy: giveawayUser(req),
  });

  let message;
  try {
    message = await channel.send(giveawayRender.buildOpenMessage(record, { pingRoleId: dahaloRoleIdFor(channel) }));
  } catch (err) {
    console.error('Failed to post the giveaway message', err);
    await giveawayStore.update(record.id, (r) => { r.status = 'cancelled'; r.cancelledAt = Date.now(); r.cancelledBy = giveawayUser(req); });
    return res.status(400).json({ error: "Couldn't post in that channel — check the bot has access to it." });
  }
  const updated = await giveawayStore.update(record.id, (r) => {
    r.channelId = channel.id;
    r.channelName = channel.name;
    r.messageId = message.id;
    r.postedAt = Date.now();
  });
  activityStore.log(req.user, 'giveaway.open', `Started the "${prize}" giveaway in #${channel.name}, ending ${new Date(endsAt).toISOString()}`);
  res.status(201).json(updated ? updated.record : record);
});

// Any logged-in member: the giveaways they can enter right now, and
// whether they're already in.
router.get('/api/giveaways/open', auth.requireMember, async (req, res) => {
  const open = await giveawayStore.listOpen();
  const out = [];
  for (const r of open) {
    const entered = (r.entries || []).some((e) => e.id === req.user.id);
    out.push({
      id: r.id,
      prize: r.prize,
      winnersRequested: r.winnersRequested,
      endsAt: r.endsAt,
      entryCount: (r.entries || []).length,
      entered,
      cantEnter: entered ? null : await giveawayLive.eligibilityReason(r, req.user.id),
      excluded: giveawayRender.exclusionsLine(r.config && r.config.exclude),
      channelName: r.channelName || null,
    });
  }
  res.json(out);
});

router.post('/api/giveaways/:id/enter', auth.requireMember, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const user = { id: req.user.id, username: req.user.username };
  const out = await giveawayStore.enter(req.params.id, user, (record) => giveawayLive.eligibilityReason(record, user.id));
  if (out.error === 'not_found') return res.status(404).json({ error: 'Giveaway not found.' });
  if (out.error === 'closed') return res.status(400).json({ error: 'This giveaway has ended.' });
  if (out.error === 'not_eligible') return res.status(403).json({ error: out.reason });
  if (!out.already) giveawayLive.scheduleRefresh(req.params.id);
  res.json({ entered: true, entryCount: (out.record.entries || []).length });
});

router.post('/api/giveaways/:id/leave', auth.requireMember, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const out = await giveawayStore.leave(req.params.id, req.user.id);
  if (out.error === 'not_found') return res.status(404).json({ error: 'Giveaway not found.' });
  if (out.error === 'closed') return res.status(400).json({ error: 'This giveaway has ended.' });
  if (out.removed) giveawayLive.scheduleRefresh(req.params.id);
  res.json({ entered: false, entryCount: (out.record.entries || []).length });
});

// Officer: change an open giveaway's settings while it runs. The Discord
// message is updated to match; entries are kept (the "leave out" rules
// are applied again at the draw, and the entry list shows who they'd stop).
router.patch('/api/giveaways/:id/settings', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const { patch, error } = cleanOpenSettings(req.body || {});
  if (error) return res.status(400).json({ error });
  const changes = [];
  const out = await giveawayStore.update(req.params.id, (r) => {
    if (giveawayStore.statusOf(r) !== 'open') return { error: 'not_open' };
    if (patch.prize !== undefined && patch.prize !== r.prize) { changes.push(`prize "${r.prize}" → "${patch.prize}"`); r.prize = patch.prize; }
    if (patch.winnersRequested !== undefined && patch.winnersRequested !== r.winnersRequested) { changes.push(`winners ${r.winnersRequested} → ${patch.winnersRequested}`); r.winnersRequested = patch.winnersRequested; }
    if (patch.endsAt !== undefined && patch.endsAt !== r.endsAt) { changes.push('deadline'); r.endsAt = patch.endsAt; }
    if (patch.reminderEveryMin !== undefined && patch.reminderEveryMin !== (r.reminderEveryMin || 0)) { changes.push('reminders'); r.reminderEveryMin = patch.reminderEveryMin; }
    if (patch.exclude) {
      const before = JSON.stringify((r.config && r.config.exclude) || {});
      r.config = { ...(r.config || {}), exclude: patch.exclude };
      if (JSON.stringify(patch.exclude) !== before) changes.push('who can enter');
    }
    return {};
  });
  if (!out) return res.status(404).json({ error: 'Giveaway not found.' });
  if (out.result.error) return res.status(400).json({ error: "This giveaway isn't open any more." });
  if (changes.length) {
    giveawayLive.scheduleRefresh(req.params.id);
    activityStore.log(req.user, 'giveaway.edit', `Edited the "${out.record.prize}" giveaway: ${changes.join(', ')}`);
  }
  res.json({ ...out.record, entries: await giveawayLive.annotateEntries(out.record) });
});

// Officer: quietly keep someone out of the draw (or put them back). They
// still see themselves as entered; nothing is posted anywhere.
router.post('/api/giveaways/:id/hide', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const userId = String((req.body && req.body.userId) || '');
  const hidden = Boolean(req.body && req.body.hidden);
  const out = await giveawayStore.setHidden(req.params.id, userId, hidden);
  if (out.error === 'not_found') return res.status(404).json({ error: 'Giveaway not found.' });
  if (out.error === 'not_open') return res.status(400).json({ error: "This giveaway isn't open any more." });
  if (out.error === 'not_entered') return res.status(400).json({ error: "That person hasn't entered this giveaway." });
  const who = (out.record.entries || []).find((e) => e.id === userId);
  activityStore.log(req.user, 'giveaway.hide', `${hidden ? 'Kept' : 'Put'} ${who ? who.username : userId} ${hidden ? 'out of' : 'back in'} the "${out.record.prize}" draw`);
  res.json({ ...out.record, entries: await giveawayLive.annotateEntries(out.record) });
});

// Officer: post a reminder in #event-reminders right now.
router.post('/api/giveaways/:id/remind', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  if (!requireDiscordClient(res)) return;
  let out;
  try {
    out = await giveawayLive.sendReminder(req.params.id, { manual: true, by: giveawayUser(req) });
  } catch (err) {
    console.error('Failed to send giveaway reminder', err);
    return res.status(400).json({ error: "Couldn't post in #event-reminders — check the bot has access to it." });
  }
  if (out.error === 'not_found') return res.status(404).json({ error: 'Giveaway not found.' });
  if (out.error === 'not_open') return res.status(400).json({ error: "This giveaway isn't open any more." });
  if (out.error === 'too_soon') return res.status(429).json({ error: 'A reminder went out less than 2 minutes ago.' });
  if (out.error === 'no_channel') return res.status(400).json({ error: 'There is no #event-reminders channel to post in.' });
  if (out.error === 'bot_offline') return res.status(503).json({ error: 'The bot is still starting up — try again in a few seconds.' });
  res.json({ ...out.record, entries: await giveawayLive.annotateEntries(out.record) });
});

// Officer: draw an open giveaway now instead of waiting for its deadline.
router.post('/api/giveaways/:id/end-now', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  if (!requireDiscordClient(res)) return;
  const record = await giveawayLive.closeAndDraw(req.params.id, { force: true, by: giveawayUser(req) });
  if (!record) return res.status(400).json({ error: "This giveaway isn't open any more." });
  res.json(record);
});

router.post('/api/giveaways/:id/cancel', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const out = await giveawayLive.cancel(req.params.id, giveawayUser(req));
  if (out.error === 'not_found') return res.status(404).json({ error: 'Giveaway not found.' });
  if (out.error === 'not_open') return res.status(400).json({ error: "This giveaway isn't open any more." });
  res.json(out.record);
});

router.get('/api/giveaways/:id', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const record = await giveawayStore.get(req.params.id);
  if (!record) return res.status(404).json({ error: 'Giveaway not found.' });
  if (giveawayStore.statusOf(record) === 'open') return res.json({ ...record, entries: await giveawayLive.annotateEntries(record) });
  res.json(record);
});

// Draws winners. `test: true` draws from the same entrants but saves
// nothing, posts nothing and pings no one — for trying the page out.
router.post('/api/giveaways/draw', auth.requireOfficer, async (req, res) => {
  const body = req.body || {};
  const test = body.test === true;
  const prize = String(body.prize || '').trim();
  if (!prize) return res.status(400).json({ error: 'Name the prize.' });
  if (prize.length > GIVEAWAY_PRIZE_MAX) return res.status(400).json({ error: `Keep the prize under ${GIVEAWAY_PRIZE_MAX} characters.` });
  const count = Math.floor(Number(body.winners));
  if (!Number.isFinite(count) || count < 1 || count > GIVEAWAY_MAX_WINNERS) {
    return res.status(400).json({ error: `Number of winners must be 1 to ${GIVEAWAY_MAX_WINNERS}.` });
  }
  const { config, error } = cleanGiveawayConfig(body);
  if (error) return res.status(400).json({ error });
  if (config.pool.mode === 'signup') return res.status(400).json({ error: 'Giveaways people enter themselves are started with "Start giveaway", not drawn straight away.' });

  // Check the channel before drawing, so a bad pick doesn't leave a saved
  // draw that never got announced.
  let channel = null;
  if (!test && body.channelId) {
    const client = requireDiscordClient(res);
    if (!client) return;
    channel = giveawayChannel(client, body.channelId);
    if (!channel) return res.status(400).json({ error: "The bot can't post in that channel — pick another." });
  }

  const pool = await computeGiveawayEntrants(config);
  if (pool.error) return res.status(400).json({ error: pool.error });
  if (!pool.entrants.length) return res.status(400).json({ error: 'Nobody can enter with these settings.' });

  const picked = giveawayStore.drawWeighted(pool.entrants, count);
  const winners = picked.map((w) => ({ id: w.id, username: w.username, tickets: w.tickets }));

  if (test) {
    return res.json({
      test: true,
      prize,
      winners,
      winnersRequested: count,
      entrantCount: pool.entrants.length,
      keptOutCount: pool.keptOut.length,
      totalTickets: pool.totalTickets,
      scopeLabel: pool.scopeLabel,
    });
  }

  const record = await giveawayStore.create({
    source: 'site',
    prize,
    winnersRequested: count,
    config,
    scopeLabel: pool.scopeLabel,
    entrants: pool.entrants.map(({ avatar, ...e }) => e),
    keptOut: pool.keptOut.map(({ avatar, ...e }) => e),
    totalTickets: pool.totalTickets,
    left: pool.left,
    winners,
    drawnBy: giveawayUser(req),
  });
  activityStore.log(
    req.user,
    'giveaway.draw',
    `Drew ${winners.length} winner${winners.length === 1 ? '' : 's'} for "${prize}" (${pool.scopeLabel}, ${pool.entrants.length} entered${pool.keptOut.length ? `, ${pool.keptOut.length} kept out` : ''})`
  );

  let postError = null;
  let saved = record;
  if (channel) {
    try {
      const message = await channel.send(giveawayRender.buildResultMessage(record, { pingRoleId: dahaloRoleIdFor(channel) }));
      const updated = await giveawayStore.update(record.id, (r) => {
        r.channelId = channel.id;
        r.channelName = channel.name;
        r.messageId = message.id;
        r.postedAt = Date.now();
      });
      if (updated) saved = updated.record;
    } catch (err) {
      console.error('Failed to post giveaway result to Discord', err);
      postError = "The draw is saved, but posting to Discord failed — use \"Post winners to Discord\" to try again.";
    }
  }
  res.status(201).json({ ...saved, postError });
});

router.post('/api/giveaways/:id/reroll', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const winnerId = String((req.body && req.body.winnerId) || '');
  const reason = String((req.body && req.body.reason) || '').trim().slice(0, GIVEAWAY_REASON_MAX);
  const out = await giveawayStore.reroll(req.params.id, winnerId, { by: giveawayUser(req), reason });
  if (out.error === 'not_found') return res.status(404).json({ error: 'Giveaway not found.' });
  if (out.error === 'not_a_winner') return res.status(400).json({ error: "That person isn't a current winner of this giveaway." });
  if (out.error === 'no_one_left') return res.status(400).json({ error: "There's nobody left to draw — every entrant has already won this one." });

  const record = out.record;
  const lastReroll = record.rerolls[record.rerolls.length - 1];
  activityStore.log(
    req.user,
    'giveaway.reroll',
    `Rerolled "${record.prize}": ${out.replaced.username} → ${out.replacement.username}${reason ? ` (${reason})` : ''}`
  );

  let postError = null;
  if (record.channelId && discordClient && discordClient.isReady && discordClient.isReady()) {
    const channel = giveawayChannel(discordClient, record.channelId);
    try {
      if (!channel) throw new Error('channel unavailable');
      await channel.send(giveawayRender.buildRerollMessage(record, lastReroll));
    } catch (err) {
      console.error('Failed to post giveaway reroll to Discord', err);
      postError = "The reroll is saved, but the Discord announcement failed.";
    }
  }
  res.json({ ...record, postError });
});

router.post('/api/giveaways/:id/post', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  const client = requireDiscordClient(res);
  if (!client) return;
  const channel = giveawayChannel(client, req.body && req.body.channelId);
  if (!channel) return res.status(400).json({ error: "The bot can't post in that channel — pick another." });
  const record = await giveawayStore.get(req.params.id);
  if (!record) return res.status(404).json({ error: 'Giveaway not found.' });
  let message;
  try {
    message = await channel.send(giveawayRender.buildResultMessage(record, { pingRoleId: dahaloRoleIdFor(channel) }));
  } catch (err) {
    console.error('Failed to post giveaway result to Discord', err);
    return res.status(400).json({ error: "Couldn't post to that channel — check the bot has access to it." });
  }
  const updated = await giveawayStore.update(record.id, (r) => {
    r.channelId = channel.id;
    r.channelName = channel.name;
    r.messageId = message.id;
    r.postedAt = Date.now();
  });
  activityStore.log(req.user, 'giveaway.post', `Posted the "${record.prize}" giveaway winners in #${channel.name}`);
  res.json(updated ? updated.record : record);
});

router.patch('/api/giveaways/:id', auth.requireOfficer, async (req, res) => {
  if (!GIVEAWAY_ID_RE.test(req.params.id)) return res.status(404).json({ error: 'Giveaway not found.' });
  if (typeof (req.body && req.body.prizeGiven) !== 'boolean') return res.status(400).json({ error: 'Nothing to change.' });
  const given = req.body.prizeGiven;
  const out = await giveawayStore.update(req.params.id, (r) => {
    r.prizeGiven = given;
    r.prizeGivenAt = given ? Date.now() : null;
    r.prizeGivenBy = given ? giveawayUser(req) : null;
  });
  if (!out) return res.status(404).json({ error: 'Giveaway not found.' });
  activityStore.log(req.user, 'giveaway.prize', `Marked the "${out.record.prize}" prize as ${given ? 'handed out' : 'not handed out'}`);
  res.json(giveawayStore.summarize(out.record));
});

// ── KILLBOARD / BATTLEBOARD (preview — KILLBOARD_USER_IDS only) ─────────
// Data comes from Albion's official API (Europe server) via
// killboard-poller.js (kills & deaths, stored) and killboard-battles.js
// (battles, cached). These routes only read those copies.
const KB_RANGES = { '24h': 24 * 3600e3, '7d': 7 * 24 * 3600e3, '30d': 30 * 24 * 3600e3, all: Infinity };
const KB_PAGE_MAX = 100;

router.get('/api/killboard/summary', auth.requireMember, async (req, res) => {
  const s = await killboardStore.getState();
  const now = Date.now();
  const within = (ms) => s.events.filter((e) => now - e.ts <= ms);
  const week = within(KB_RANGES['7d']);
  res.json({
    // Albion's guild data doesn't always carry a member count; fall back to
    // the size of the member list from the last death sweep.
    guild: s.guild && s.guild.members == null && s.sweep && s.sweep.members
      ? { ...s.guild, members: s.sweep.members }
      : s.guild,
    guildFetchedAt: s.guildFetchedAt,
    lastPollAt: s.lastPollAt,
    lastPollError: s.lastPollError,
    sweep: s.sweep,
    value: require('./killboard-value').status,
    stored: s.events.length,
    oldest: s.events.length ? s.events[s.events.length - 1].ts : null,
    week: {
      kills: week.filter((e) => e.kind === 'kill').length,
      deaths: week.filter((e) => e.kind === 'death').length,
      assists: week.filter((e) => e.kind === 'assist').length,
      killFame: week.filter((e) => e.kind === 'kill').reduce((a, e) => a + e.fame, 0),
      deathFame: week.filter((e) => e.kind === 'death').reduce((a, e) => a + e.fame, 0),
    },
  });
});

// The kill/death feed. ?kind=all|kill|death|assist &range=24h|7d|30d|all
// &q=player name &before=<ts> (paging) — newest first, light rows (no gear).
router.get('/api/killboard/events', auth.requireMember, async (req, res) => {
  const s = await killboardStore.getState();
  const kind = ['kill', 'death', 'assist'].includes(req.query.kind) ? req.query.kind : 'all';
  const range = KB_RANGES[req.query.range] || KB_RANGES['7d'];
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 40);
  const before = Number(req.query.before) || Infinity;
  const now = Date.now();
  const matches = s.events.filter((e) =>
    (kind === 'all' || e.kind === kind) &&
    now - e.ts <= range &&
    e.ts < before &&
    (!q || e.killer.name.toLowerCase().includes(q) || e.victim.name.toLowerCase().includes(q) ||
      (e.helpers || []).some((h) => h.name && h.name.toLowerCase().includes(q))));
  const page = matches.slice(0, KB_PAGE_MAX);
  const light = (p) => ({ id: p.id, name: p.name, guild: p.guild, alliance: p.alliance, ip: p.ip, main: p.gear.main || null });
  const guildName = (s.guild && s.guild.name) || 'Rise Of Dahalo';
  res.json({
    events: page.map((e) => ({ id: e.id, ts: e.ts, kind: e.kind, fame: e.fame, players: e.players, battleId: e.battleId, lost: typeof e.lost === 'number' ? e.lost : null, battlePlayers: e.battlePlayers || null, killer: light(e.killer), victim: light(e.victim), assists: ourHelpers(e, guildName), helper: e.kind === 'assist' ? leadHelper(e, guildName) : undefined })),
    total: matches.length,
    hasMore: matches.length > page.length,
  });
});

// Names of guild members who helped on a kill without landing the final
// blow. Events saved before helpers were flagged fall back to the guild name.
function ourHelpers(e, guildName) {
  if (e.kind === 'death') return [];
  return (e.helpers || []).filter((h) => (h.ours !== undefined ? h.ours : h.guild === guildName)).map((h) => h.name);
}
// On an assist, the member shown in the killer's place: whoever of ours
// did the most damage (or healing, for a support-only fight).
function leadHelper(e, guildName) {
  const ours = (e.helpers || []).filter((h) => (h.ours !== undefined ? h.ours : h.guild === guildName));
  if (!ours.length) return null;
  const h = ours.slice().sort((a, b) => (b.damage - a.damage) || (b.healing - a.healing))[0];
  return { id: h.id || '', name: h.name, guild: h.guild, alliance: h.alliance || '', ip: h.ip || 0, main: h.main || null };
}

router.get('/api/killboard/events/:id', auth.requireMember, async (req, res) => {
  const s = await killboardStore.getState();
  const ev = s.events.find((e) => String(e.id) === String(req.params.id));
  if (ev) return res.json(ev);
  // Kills in a battle report that the guild wasn't part of aren't stored;
  // Battleboard users get them straight from Albion.
  if (!auth.hasKillboardAccess(req.user) || !/^\d{1,15}$/.test(req.params.id)) return res.status(404).json({ error: 'That kill is no longer on the killboard.' });
  try {
    res.json(await kbOutsideKill(req.params.id));
  } catch (err) {
    res.status(err.status === 404 ? 404 : 503).json({ error: err.status === 404 ? 'Albion has no record of that kill.' : "Albion's servers aren't answering — try again in a minute." });
  }
});

const kbOutsideCache = new Map(); // eventId -> event (killboard shape)
async function kbOutsideKill(id) {
  if (kbOutsideCache.has(id)) return kbOutsideCache.get(id);
  const raw = await albion.event(id);
  const ours = killboardStore.compactEvent(raw, albion.GUILD_ID);
  const ev = ours || { ...killboardStore.compactEvent(raw, (raw.Killer && raw.Killer.GuildId) || ''), kind: 'other' };
  const prices = require('./killboard-prices');
  const entries = [...Object.values(ev.victim.gear || {}), ...(ev.inv || [])];
  await prices.ensurePrices(entries.map(prices.itemIdOf));
  if (prices.hasPrices(entries.map(prices.itemIdOf))) ev.lost = prices.valueOf(entries).total;
  kbOutsideCache.set(id, ev);
  if (kbOutsideCache.size > 300) kbOutsideCache.delete(kbOutsideCache.keys().next().value);
  return ev;
}

// The victim's inventory isn't stored (it would make every saved kill
// several times bigger); it's read from Albion when a kill is opened, as a
// separate request so the rest of the pop-up doesn't wait for it.
router.get('/api/killboard/events/:id/inventory', auth.requireMember, async (req, res) => {
  const s = await killboardStore.getState();
  let ev = s.events.find((e) => String(e.id) === String(req.params.id));
  if (!ev && auth.hasKillboardAccess(req.user) && /^\d{1,15}$/.test(req.params.id)) {
    try { ev = await kbOutsideKill(req.params.id); } catch { /* answered below */ }
  }
  if (!ev) return res.status(404).json({ error: 'That kill is no longer on the killboard.' });
  if (Array.isArray(ev.inv)) return res.json({ items: ev.inv });
  try {
    res.json({ items: await kbVictimInventory(ev.id) });
  } catch (err) {
    res.status(503).json({ error: "Albion's servers didn't send the inventory. Close this and open it again in a minute." });
  }
});

// "Post this" in the pop-up: posts the kill card to the killboard's Discord
// channel (see killboard-discord.js). Only for KILLBOARD_POST_USER_IDS.
router.post('/api/killboard/events/:id/post', auth.requireMember, async (req, res) => {
  if (!auth.canPostKills(req.user)) return res.status(404).json({ error: 'Not found.' });
  const s = await killboardStore.getState();
  const ev = s.events.find((e) => String(e.id) === String(req.params.id));
  if (!ev) return res.status(404).json({ error: 'That kill is no longer on the killboard.' });
  let inventory = Array.isArray(ev.inv) ? ev.inv : null;
  if (!inventory) {
    try { inventory = await kbVictimInventory(ev.id); } catch { inventory = []; }
  }
  const channelId = req.body && req.body.channelId ? String(req.body.channelId) : '';
  if (channelId && !DISCORD_ID_RE.test(channelId)) return res.status(400).json({ error: 'Pick a channel.' });
  try {
    const channelName = await require('./killboard-discord').postEvent(ev, { inventory, channelId });
    res.json({ ok: true, channelName });
  } catch (err) {
    res.status(503).json({ error: err.message || "Couldn't post it to Discord." });
  }
});

// Channels the "Post this" picker offers: text channels the bot can post
// images in. The default is where the automatic posts go.
router.get('/api/killboard/post-channels', auth.requireMember, (req, res) => {
  if (!auth.canPostKills(req.user)) return res.status(404).json({ error: 'Not found.' });
  res.json(require('./killboard-discord').postableChannels());
});

const kbInventoryCache = new Map(); // eventId -> ["TYPE:QUALITY:COUNT", …]
async function kbVictimInventory(eventId) {
  const key = String(eventId);
  if (kbInventoryCache.has(key)) return kbInventoryCache.get(key);
  const raw = await albion.event(eventId);
  const items = ((raw && raw.Victim && raw.Victim.Inventory) || [])
    .filter((it) => it && it.Type)
    .map((it) => `${it.Type}:${it.Quality || 0}:${it.Count || 1}`);
  kbInventoryCache.set(key, items);
  if (kbInventoryCache.size > 300) kbInventoryCache.delete(kbInventoryCache.keys().next().value);
  return items;
}

// Battleboard: the guild's PVP events with the battles fought in the 2
// hours after each start (see killboard-pvp.js).
router.get('/api/killboard/battles', auth.requireKillboardAccess, async (req, res) => {
  try {
    res.json(await require('./killboard-pvp').eventsWithBattles());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Couldn't load the battleboard." });
  }
});

router.get('/api/killboard/battles/:id', auth.requireKillboardAccess, async (req, res) => {
  if (!/^\d{1,15}$/.test(req.params.id)) return res.status(404).json({ error: 'Battle not found.' });
  try {
    res.json(await killboardBattles.battleReport(req.params.id));
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ error: 'Albion has no record of that battle.' });
    res.status(503).json({ error: "Albion's servers aren't answering right now — try again in a minute." });
  }
});

// ── LOOT MANAGER ────────────────────────────────────────────────────────
// Open to any logged-in member, not just officers/admins — anyone in the
// guild can run a split. Posting still goes through the live Discord bot
// (loot-render.js), same "site triggers the exact same message the /loot
// command would" approach the events feature uses above.

router.get('/api/loot', auth.requireMember, async (req, res) => {
  try {
    const [recent, totals] = await Promise.all([lootStore.listRecent(50), lootStore.getTotals()]);
    res.json({ recent, totals });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load loot splits.' });
  }
});

router.get('/api/loot/stats', auth.requireMember, async (req, res) => {
  try {
    const [totals, leaderboard] = await Promise.all([lootStore.getTotals(), lootStore.leaderboard(20)]);
    res.json({ totals, leaderboard });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load loot stats.' });
  }
});

router.post('/api/loot', auth.requireMember, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;

  const { lootName, lootLocation, lootValue, participantIds, taxed } = req.body || {};
  if (!Array.isArray(participantIds) || participantIds.length === 0) {
    return res.status(400).json({ error: 'Pick at least one participant.' });
  }

  let participants;
  try {
    const roster = await fetchDahaloMembers();
    const byId = new Map(roster.map((m) => [m.id, m]));
    participants = participantIds.map((id) => ({ userId: id, username: byId.get(id)?.username || null }));
  } catch (err) {
    console.error('Failed to resolve participants for loot split', err);
    return res.status(500).json({ error: 'Failed to load the member list — try again shortly.' });
  }

  const { split, error } = lootStore.createSplit({
    lootName,
    lootLocation,
    lootValue,
    participants,
    taxed: taxed !== false, // defaults to true unless the form explicitly unchecked it
    createdBy: { id: req.user.id, username: req.user.username },
    guildId: process.env.GUILD_ID,
  });

  if (error === 'loot_name_required') return res.status(400).json({ error: 'Loot name is required.' });
  if (error === 'invalid_value') return res.status(400).json({ error: 'Loot value has to be a positive number.' });
  if (error === 'no_participants') return res.status(400).json({ error: 'Pick at least one participant.' });
  if (error) return res.status(400).json({ error: 'Something about that split was invalid.' });

  const postResult = await lootRender.postSplit(client, split, process.env.GUILD_ID);
  if (postResult.error === 'no_payout_channel') {
    return res.status(400).json({ error: 'No "payout" channel found in the server — ask an admin to create one.' });
  }

  await lootStore.saveNewSplit(split);
  activityStore.log(
    { id: req.user.id, username: req.user.username },
    'loot.create',
    `Posted a loot split for "${split.lootName}" (${lootRender.formatSilver(split.lootValue)}, ${
      split.participants.length
    } participants)`
  );

  res.json({ split });
});

// Manual "mark this person claimed" — for when someone actually took their
// share but forgot to react. Same organizer-or-officer/admin gate as the
// reminder route above.
router.post('/api/loot/:id/claim', auth.requireMember, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;

  const split = await lootStore.findSplit(req.params.id);
  if (!split) return res.status(404).json({ error: 'Loot split not found.' });

  const isCreator = split.createdBy && split.createdBy.id === req.user.id;
  const isManager = req.user.role === 'officer' || req.user.role === 'admin';
  if (!isCreator && !isManager) {
    return res.status(403).json({ error: 'Only the person who posted this split (or an officer/admin) can mark someone as claimed.' });
  }

  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ error: 'userId is required.' });

  const result = lootStore.markClaimed(split, userId);
  if (result.error === 'not_participant') return res.status(400).json({ error: 'That person is not a participant on this split.' });
  if (result.error === 'already_donated') return res.status(400).json({ error: 'That share was already donated to the guild.' });
  if (result.alreadyClaimed) return res.json({ split, alreadyClaimed: true });

  await lootStore.persistSplit(split);
  await lootRender.updateSplitMessage(client, split);
  if (result.allResolved) await lootRender.celebrateCompletedThread(client, split);

  const claimedParticipant = split.participants.find((p) => p.userId === userId);
  activityStore.log(
    { id: req.user.id, username: req.user.username },
    'loot.mark_claimed',
    `Marked ${claimedParticipant?.username || userId} as having claimed their split of "${split.lootName}"`
  );

  res.json({ split });
});

// Manual "mark this person donated" — the site-side equivalent of the
// Discord "Donate my share to the guild" button, for when someone told
// the organizer/an officer they wanted to donate but never pressed it
// themselves. Same organizer-or-officer/admin gate as the claim route
// above, and same mutual-exclusivity rules (lootStore.donateShare handles
// both the participant flag and folding the share into totalDonated).
router.post('/api/loot/:id/donate', auth.requireMember, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;

  const split = await lootStore.findSplit(req.params.id);
  if (!split) return res.status(404).json({ error: 'Loot split not found.' });

  const isCreator = split.createdBy && split.createdBy.id === req.user.id;
  const isManager = req.user.role === 'officer' || req.user.role === 'admin';
  if (!isCreator && !isManager) {
    return res.status(403).json({ error: 'Only the person who posted this split (or an officer/admin) can mark someone as donated.' });
  }

  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ error: 'userId is required.' });

  const result = await lootStore.donateShare(split, userId);
  if (result.error === 'not_participant') return res.status(400).json({ error: 'That person is not a participant on this split.' });
  if (result.error === 'already_claimed') return res.status(400).json({ error: 'That share was already claimed by that person.' });
  if (result.alreadyDonated) return res.json({ split, alreadyDonated: true });

  await lootRender.updateSplitMessage(client, split);
  if (result.allResolved) await lootRender.celebrateCompletedThread(client, split);

  const donatedParticipant = split.participants.find((p) => p.userId === userId);
  activityStore.log(
    { id: req.user.id, username: req.user.username },
    'loot.mark_donated',
    `Marked ${donatedParticipant?.username || userId} as having donated their split of "${split.lootName}" to the guild`
  );

  res.json({ split });
});

// Manual "ping unclaimed now" — same organizer-or-server-manager gate the
// bot's /loot remind command uses, checked here via the site's officer/admin
// roles instead of a live Discord permission check (the site doesn't have
// one to check against for a background HTTP request).
router.post('/api/loot/:id/remind', auth.requireMember, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;

  const split = await lootStore.findSplit(req.params.id);
  if (!split) return res.status(404).json({ error: 'Loot split not found.' });

  const isCreator = split.createdBy && split.createdBy.id === req.user.id;
  const isManager = req.user.role === 'officer' || req.user.role === 'admin';
  if (!isCreator && !isManager) {
    return res.status(403).json({ error: 'Only the person who posted this split (or an officer/admin) can send a reminder.' });
  }

  const unclaimed = lootStore.unclaimedParticipants(split);
  if (unclaimed.length === 0) return res.status(400).json({ error: 'Everyone has already claimed their split.' });
  if (!split.threadId) return res.status(400).json({ error: "This split doesn't have a thread to post in." });

  try {
    const thread = await client.channels.fetch(split.threadId);
    const mentionText = unclaimed.map((p) => `<@${p.userId}>`).join(' ');
    await lootRender.deletePreviousReminder(thread, split.lastReminderMessageId);
    const sent = await thread.send(
      `⏰ Still waiting on your split from **${split.lootName}** (${lootRender.formatSilver(split.shareAmount)} each): ${mentionText}`
    );
    split.lastReminderAt = Date.now();
    split.lastReminderMessageId = sent.id;
    await lootStore.persistSplit(split);
    res.json({ ok: true });
  } catch (err) {
    console.error('Manual loot reminder failed', err);
    res.status(500).json({ error: 'Failed to send the reminder — try again shortly.' });
  }
});

// Deletes a split entirely — for clearing out test splits. Stricter than
// remind/mark-claimed on purpose: officer/admin only, no "or whoever
// created it" exception, since this also wipes the split out of the
// all-time totals (see lootStore.deleteSplit). Doesn't hard-require a live
// Discord client — the split data still gets deleted even if the bot isn't
// connected right now; the Discord message just won't get cleaned up until
// it reconnects (or someone deletes it by hand).
router.delete('/api/loot/:id', auth.requireOfficer, async (req, res) => {
  const result = await lootStore.deleteSplit(req.params.id);
  if (result.error === 'not_found') return res.status(404).json({ error: 'Loot split not found.' });

  const split = result.split;
  if (discordClient && discordClient.isReady && discordClient.isReady() && split.channelId && split.messageId) {
    try {
      const channel = await discordClient.channels.fetch(split.channelId);
      const message = await channel.messages.fetch(split.messageId);
      await message.delete();
    } catch (err) {
      console.error('Failed to delete loot split Discord message', err);
    }
  }

  activityStore.log(
    { id: req.user.id, username: req.user.username },
    'loot.delete',
    `Deleted the loot split for "${split.lootName}" (${lootRender.formatSilver(split.lootValue)})`
  );

  res.json({ ok: true });
});

// ── EVENT GIF (Shin7aro-only test) ─────────────────────────────────────
// Optional GIF + caption shown at the end of an event's Discord embed. Only
// the emoji admin (Shin7aro) can set it — enforced here, not just by hiding
// the form fields, so nobody else can send gifUrl/gifCaption by hand.
// Returns { gifUrl, gifCaption } (only the keys that were actually sent) or
// { error } if the URL isn't a plain https link.
// Turns a Giphy *page* link (giphy.com/gifs/some-title-AbC123, /embed/ID,
// /stickers/..., i.giphy.com/ID.gif) into the direct image link Discord
// needs (https://media.giphy.com/media/ID/giphy.gif). Already-direct media
// links and every non-Giphy link are returned untouched.
function normalizeGifUrl(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  const host = u.hostname.toLowerCase();
  if (host !== 'giphy.com' && !host.endsWith('.giphy.com')) return url;
  const parts = u.pathname.split('/').filter(Boolean);
  let id = null;
  if (host === 'i.giphy.com') {
    id = (parts[0] || '').replace(/\.[a-z0-9]+$/i, '');
  } else if (host === 'giphy.com' || host === 'www.giphy.com') {
    if (['gifs', 'stickers', 'embed'].includes(parts[0]) && parts.length >= 2) {
      id = parts[parts.length - 1].split('-').pop();
    }
  } else {
    return url; // media.giphy.com etc. — already a direct link
  }
  return id && /^[A-Za-z0-9]+$/.test(id) ? `https://media.giphy.com/media/${id}/giphy.gif` : url;
}

function parseEventGif(body, user) {
  const out = {};
  if (!auth.isEmojiAdmin(user)) return out;
  const { gifUrl, gifCaption } = body || {};
  if (gifUrl !== undefined) {
    const url = String(gifUrl || '').trim();
    if (url) {
      let ok = url.length <= 2000;
      try { ok = ok && new URL(url).protocol === 'https:'; } catch { ok = false; }
      if (!ok) return { error: 'The GIF link must be a direct https:// image link.' };
    }
    out.gifUrl = url ? normalizeGifUrl(url) : '';
  }
  if (gifCaption !== undefined) out.gifCaption = String(gifCaption || '').trim().slice(0, 200);
  return out;
}

router.post('/api/events', auth.requireOfficer, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;

  const { type, title, time, startsAt: startsAtRaw, mass, sets, channelId, compKey, categories, compositionRaw } = req.body || {};
  if (!type || !eventsStore.EVENT_TYPES.includes(type)) {
    return res.status(400).json({ error: 'type must be PVP, PVE, or Gank.' });
  }

  let startsAt = null;
  if (startsAtRaw !== undefined && startsAtRaw !== null && startsAtRaw !== '') {
    startsAt = Number(startsAtRaw);
    if (!Number.isFinite(startsAt) || startsAt <= 0) {
      return res.status(400).json({ error: 'startsAt must be a valid timestamp.' });
    }
  }
  if (!startsAt && (!time || !String(time).trim())) {
    return res.status(400).json({ error: 'time or startsAt is required.' });
  }
  if (!channelId) return res.status(400).json({ error: 'channelId is required.' });
  if (!compKey && !categories && !compositionRaw) {
    return res.status(400).json({ error: 'Provide compKey, categories, or compositionRaw.' });
  }

  const gif = parseEventGif(req.body, req.user);
  if (gif.error) return res.status(400).json({ error: gif.error });

  const meta = {
    type,
    title: title && title.trim() ? title.trim() : type,
    time: startsAt ? eventTime.formatUtcDateTime(startsAt) : String(time).trim(),
    startsAt,
    mass,
    sets,
    gifUrl: gif.gifUrl,
    gifCaption: gif.gifCaption,
    organizerId: req.user.id,
    organizerTag: req.user.username,
    channelId,
    guildId: process.env.GUILD_ID,
  };

  let result;
  if (compKey) {
    result = await eventsStore.createEventFromComp({ compKey, ...meta });
  } else if (compositionRaw) {
    const guild = client.guilds.cache.get(process.env.GUILD_ID) || null;
    result = eventsStore.createEventFromRawText({ compositionRaw, guild, ...meta });
  } else {
    result = eventsStore.createEventManual({ categories, ...meta });
  }

  if (result.error === 'comp_not_found') return res.status(400).json({ error: "That saved composition couldn't be found." });
  if (result.error === 'empty_composition') {
    return res.status(400).json({
      error: "Couldn't find any items under a Tank/DPS/Healer/Support/Battlemount header — check the format.",
    });
  }

  const event = result.event;
  let channel, message;
  try {
    channel = await client.channels.fetch(channelId);
    // The embed/buttons below still have event.id === null baked into the
    // footer text and every button's customId — a message's real id only
    // exists after it's posted. Same two-step dance the Discord-native
    // /event create flow already does: post once, learn the real id from
    // the sent message, then edit it in place so the id is finally correct
    // everywhere it's referenced.
    message = await channel.send({
      content: eventRender.dahaloPingContent(channel.guild) || undefined,
      embeds: [eventRender.buildEmbed(event, channel.guild)],
      components: eventRender.buildButtons(event, channel.guild),
    });
    event.id = message.id;
    await message.edit({
      embeds: [eventRender.buildEmbed(event, channel.guild)],
      components: eventRender.buildButtons(event, channel.guild),
    });
    await eventRender.createEventThread(message, event);
  } catch (err) {
    console.error('Failed to post site-created event to Discord', err);
    return res.status(400).json({ error: "Couldn't post to that channel — check the bot has access to it." });
  }

  const events = await eventsStore.loadEvents();
  events[event.id] = event;
  await eventsStore.saveEvents(events);
  activityStore.log(req.user, 'event.create', `Created event "${event.title}" (${event.type}) from the site`);
  res.status(201).json(await detailEvent(event));
});

router.put('/api/events/:id', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    const { title, time, type, startsAt: startsAtRaw, mass, sets, compKey, categories, compositionRaw } = req.body || {};
    if (type && !eventsStore.EVENT_TYPES.includes(type)) {
      return res.status(400).json({ error: 'type must be PVP, PVE, or Gank.' });
    }

    let startsAt;
    if (startsAtRaw !== undefined) {
      if (startsAtRaw === null || startsAtRaw === '') {
        startsAt = null;
      } else {
        startsAt = Number(startsAtRaw);
        if (!Number.isFinite(startsAt) || startsAt <= 0) {
          return res.status(400).json({ error: 'startsAt must be a valid timestamp.' });
        }
      }
    }

    const patch = { title, time, type };
    if (startsAt !== undefined) {
      patch.startsAt = startsAt;
      if (startsAt) patch.time = eventTime.formatUtcDateTime(startsAt);
    }
    if (mass !== undefined) patch.mass = mass;
    if (sets !== undefined) patch.sets = sets;
    const gif = parseEventGif(req.body, req.user);
    if (gif.error) return res.status(400).json({ error: gif.error });
    if (gif.gifUrl !== undefined) patch.gifUrl = gif.gifUrl;
    if (gif.gifCaption !== undefined) patch.gifCaption = gif.gifCaption;
    eventsStore.applyMetaEdits(event, patch);

    let dropped = [];
    if (compKey) {
      const result = await eventsStore.relinkComp(event, compKey);
      if (result.error === 'comp_not_found') return res.status(400).json({ error: "That saved composition couldn't be found." });
      dropped = result.dropped;
    } else if (compositionRaw) {
      const guild = discordClient ? discordClient.guilds.cache.get(process.env.GUILD_ID) : null;
      const result = eventsStore.applyRawTextCategories(event, compositionRaw, guild);
      if (result.error === 'empty_composition') {
        return res.status(400).json({ error: "Couldn't find any items under a Tank/DPS/Healer/Support/Battlemount header — check the format." });
      }
      dropped = result.dropped;
    } else if (categories) {
      const result = eventsStore.applyManualCategories(event, categories);
      if (result.error === 'empty_composition') return res.status(400).json({ error: 'The composition has no items.' });
      dropped = result.dropped;
    }

    await eventsStore.saveEvents(events);
    activityStore.log(req.user, 'event.edit', `Edited event "${event.title}" from the site`);

    if (discordClient) {
      try {
        await eventRender.updateEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord message after site edit', e);
      }
    }

    res.json({ ...(await detailEvent(event)), dropped });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to edit event.' });
  }
});

// Links (or unlinks, if buildTab/buildId are omitted) a build to one role
// line on THIS event only — it doesn't touch the saved composition the
// event may have come from, same way sign-ups are event-specific. A
// multi-choice line has no single build of its own, so req.body.optionIndex
// says which of its options the link applies to. Anyone can already see a
// linked build (see detailEvent's row.options[].buildTab/buildId, or GET
// /api/builds, both public); only officers/admins can change the link.
router.put('/api/events/:id/rows/:category/:itemIndex/build', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    const catData = event.categories[req.params.category];
    if (!catData || catData.mode !== 'items') return res.status(400).json({ error: 'Invalid category.' });
    const idx = Number(req.params.itemIndex);
    const item = catData.items[idx];
    if (!item) return res.status(404).json({ error: 'Role line not found.' });

    const { buildTab, buildId, optionIndex } = req.body || {};
    // Multi-choice lines have no single weapon of their own — the caller
    // must say which option's build they mean instead.
    let target = item;
    if (item.options) {
      if (optionIndex === undefined || optionIndex === null || !item.options[optionIndex]) {
        return res.status(400).json({ error: 'Provide a valid optionIndex for a multi-choice line.' });
      }
      target = item.options[optionIndex];
    }

    if (buildTab && buildId !== undefined && buildId !== null) {
      target.buildTab = buildTab;
      target.buildId = Number(buildId);
    } else {
      target.buildTab = null;
      target.buildId = null;
    }

    await eventsStore.saveEvents(events);
    activityStore.log(
      req.user,
      'event.link-build',
      `${target.buildTab ? 'Linked' : 'Unlinked'} a build for "${comps.itemLabel(item)}" (${req.params.category}) on event "${event.title}"`
    );

    if (discordClient) {
      try {
        await eventRender.updateEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord message after build link change', e);
      }
    }

    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update the build link.' });
  }
});

// Manual "assign a player to an open slot" — the site equivalent of
// mentioning someone + a role name in an event's Discord thread (see
// index.js). Officer/admin only. Only covers items-mode categories, same
// restriction as the build-link route above — quota-mode roles keep using
// their own self-serve "pick a weapon, sign up" section, since there's no
// single slot to assign into.
router.post('/api/events/:id/rows/:category/:itemIndex/assign', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    if (event.closed || event.cancelled) return res.status(400).json({ error: 'This event is no longer open.' });

    const catData = event.categories[req.params.category];
    if (!catData || catData.mode !== 'items') return res.status(400).json({ error: 'Invalid category.' });
    const idx = Number(req.params.itemIndex);
    const item = catData.items[idx];
    if (!item) return res.status(404).json({ error: 'Role line not found.' });
    if (item.signups.length > 0) return res.status(400).json({ error: 'That slot is already filled.' });

    const { userId, optionIndex } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'userId is required.' });

    // Multi-choice line — the officer also has to say which weapon the
    // player is taking, same as a self-signup would.
    let label = item.name;
    if (item.options) {
      const idxNum = Number(optionIndex);
      if (!Number.isInteger(idxNum) || !item.options[idxNum]) {
        return res.status(400).json({ error: 'optionIndex is required for a multi-choice line.' });
      }
      eventsStore.removeUserFromEvent(event, userId);
      item.signups.push(userId);
      item.signedOptionIndex = idxNum;
      label = item.options[idxNum].name;
    } else {
      eventsStore.removeUserFromEvent(event, userId);
      item.signups.push(userId);
    }

    await eventsStore.saveEvents(events);
    activityStore.log(
      req.user,
      'event.assign',
      `Assigned <@${userId}> to "${label}" (${req.params.category}) on event "${event.title}"`
    );

    if (discordClient) {
      try {
        await eventRender.updateEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord message after manual assign', e);
      }
    }

    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to assign player.' });
  }
});

// Manual "remove whoever's in this slot" — the site equivalent of the
// remove path in the same Discord thread command.
router.delete('/api/events/:id/rows/:category/:itemIndex/assign', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    if (event.closed || event.cancelled) return res.status(400).json({ error: 'This event is no longer open.' });

    const catData = event.categories[req.params.category];
    if (!catData || catData.mode !== 'items') return res.status(400).json({ error: 'Invalid category.' });
    const idx = Number(req.params.itemIndex);
    const item = catData.items[idx];
    if (!item) return res.status(404).json({ error: 'Role line not found.' });

    const removedUserId = item.signups[0] || null;
    item.signups = [];
    if (item.options) item.signedOptionIndex = null;

    await eventsStore.saveEvents(events);
    activityStore.log(
      req.user,
      'event.unassign',
      `Removed ${removedUserId ? `<@${removedUserId}>` : 'a player'} from "${item.name}" (${req.params.category}) on event "${event.title}"`
    );

    if (discordClient) {
      try {
        await eventRender.updateEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord message after manual unassign', e);
      }
    }

    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to remove player.' });
  }
});

router.post('/api/events/:id/refresh', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    const result = await eventsStore.refreshFromLinkedComp(event);
    if (result.error === 'no_linked_comp') return res.status(400).json({ error: 'This event was not created from a saved comp.' });
    if (result.error === 'comp_not_found') return res.status(400).json({ error: "The linked composition couldn't be found anymore." });

    await eventsStore.saveEvents(events);
    activityStore.log(req.user, 'event.refresh', `Refreshed event "${event.title}" from the site`);

    if (discordClient) {
      try {
        await eventRender.updateEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord message after site refresh', e);
      }
    }

    res.json({ ...(await detailEvent(event)), dropped: result.dropped });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to refresh event.' });
  }
});

router.post('/api/events/:id/close', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    if (event.cancelled) return res.status(400).json({ error: 'This event was canceled and can no longer be closed.' });
    if (event.closed) return res.status(400).json({ error: 'This event is already closed.' });

    const noShowIds = Array.isArray(req.body && req.body.noShowIds) ? req.body.noShowIds : [];
    event.closed = true;
    event.noShows = noShowIds;
    await eventsStore.saveEvents(events);
    activityStore.log(
      req.user,
      'event.close',
      `Closed event "${event.title}" from the site${noShowIds.length ? ` — ${noShowIds.length} no-show${noShowIds.length === 1 ? '' : 's'}` : ''}`
    );

    if (discordClient) {
      try {
        await eventRender.deleteEventReminder(discordClient, event);
        await eventRender.updateEventMessage(discordClient, event);
        await eventRender.postEventCloseSummary(discordClient, event, noShowIds);
      } catch (e) {
        console.error('Failed to update Discord after site close', e);
      }
    }

    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to close event.' });
  }
});

// Cancels an event without deleting it — the roster stays visible as a
// record, but the event is excluded from profiles, attendance, and weapon
// stats. Works on open events and retroactively on already-closed ones.
router.post('/api/events/:id/cancel', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    if (event.cancelled) return res.status(400).json({ error: 'This event is already canceled.' });

    event.cancelled = true;
    await eventsStore.saveEvents(events);
    activityStore.log(req.user, 'event.cancel', `Canceled event "${event.title}" (${event.type}) from the site`);

    if (discordClient) {
      try {
        await eventRender.deleteEventReminder(discordClient, event);
        await eventRender.updateEventMessage(discordClient, event);
        await eventRender.postEventCancelSummary(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord after site cancel', e);
      }
    }

    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to cancel event.' });
  }
});

// Deletes an event outright — data is gone, and (best-effort) the posted
// Discord message/thread too. Distinct from close: closing just stops new
// sign-ups and keeps the event around for the record; delete is for
// getting rid of it entirely, e.g. test events that shouldn't linger in
// the events list forever just because they got closed.
router.delete('/api/events/:id', auth.requireOfficer, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });

    delete events[req.params.id];
    await eventsStore.saveEvents(events);
    activityStore.log(req.user, 'event.delete', `Deleted event "${event.title}" (${event.type}) from the site`);

    if (discordClient) {
      try {
        await eventRender.deleteEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to delete Discord message after site delete', e);
      }
    }

    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete event.' });
  }
});

// Manual, immediate version of the bot's 30-minute auto-reminder — same
// "still missing" summary. Posted to the dedicated #event-reminders
// channel with a jump link back to the event's embed message — a role
// mention dropped inside a thread only notifies members already in that
// thread once the role passes ~100 members (see dahaloPingContent in
// event-render.js), which silently breaks the ping for a guild-wide role
// like Dahalo.
router.post('/api/events/:id/ping', auth.requireOfficer, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;

  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    if (event.closed || event.cancelled) return res.status(400).json({ error: 'This event is closed.' });

    const missing = eventsStore.getMissingRolesSummary(event);
    if (missing.length === 0) return res.status(400).json({ error: 'Every slot is already filled.' });

    const guild = client.guilds.cache.get(event.guildId);
    const remindersChannel = eventRender.findEventRemindersChannel(guild);
    if (!remindersChannel) {
      return res.status(400).json({ error: 'No #event-reminders channel found in this server — create one first.' });
    }

    await eventRender.deletePreviousReminder(remindersChannel, event.lastReminderMessageId);
    const sent = await remindersChannel.send(eventRender.buildReminderMessage(event, guild, missing, req.user.username));
    event.lastReminderMessageId = sent.id;
    await eventsStore.saveEvents(events);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to send the reminder.' });
  }
});

router.post('/api/events/:id/signup', auth.requireMember, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    if (event.closed || event.cancelled) return res.status(400).json({ error: 'This event is no longer open.' });

    const { category, weapon, itemIndex, optionIndex } = req.body || {};
    if (!category) return res.status(400).json({ error: 'category is required.' });
    const choice = weapon !== undefined ? { weapon } : { itemIndex, optionIndex };
    const result = eventsStore.signUp(event, req.user.id, category, choice);
    if (result.error) {
      const messages = {
        no_category: 'That role does not exist on this event.',
        full: 'That slot just filled up — try another.',
        invalid_choice: 'Invalid choice.',
      };
      return res.status(400).json({ error: messages[result.error] || 'Could not sign up.' });
    }

    await eventsStore.saveEvents(events);

    if (discordClient) {
      try {
        await eventRender.updateEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord message after site sign-up', e);
      }
    }

    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to sign up.' });
  }
});

router.post('/api/events/:id/leave', auth.requireMember, async (req, res) => {
  try {
    const events = await eventsStore.loadEvents();
    const event = events[req.params.id];
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    // Same rule as sign-up: a closed event's roster is its attendance
    // record, so it can't be left after the fact.
    if (event.closed || event.cancelled) return res.status(400).json({ error: 'This event is no longer open.' });

    eventsStore.leave(event, req.user.id);
    await eventsStore.saveEvents(events);

    if (discordClient) {
      try {
        await eventRender.updateEventMessage(discordClient, event);
      } catch (e) {
        console.error('Failed to update Discord message after site leave', e);
      }
    }

    res.json(await detailEvent(event));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to leave event.' });
  }
});

// ── VOD REVIEW (beta) ──────────────────────────────────────────────────
// Any logged-in member can submit a request or take part once a review is
// live (drawing/commenting); only officers/admins can start, end, or
// cancel one. Currently only linked from the officer/admin profile
// dropdown (see public/js/auth.js) while it's being tried out — see the
// note at the top of vod-store.js.
//
// The live part (playback sync, drawings, comments appearing in real
// time for everyone watching) all happens over the websocket in vod-ws.js,
// not here — these routes only cover the request queue and lifecycle, plus
// a plain snapshot fetch for a request that isn't currently live (so a
// finished review can still be scrubbed back through afterwards).

router.get('/api/vod/requests', auth.requireMember, async (req, res) => {
  try {
    res.json(await vodStore.listRequests());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load VOD requests.' });
  }
});

router.post('/api/vod/requests', auth.requireMember, async (req, res) => {
  try {
    const { youtubeUrl, title } = req.body || {};
    const { request, error } = await vodStore.createRequest({
      youtubeUrl,
      title,
      userId: req.user.id,
      username: req.user.username,
    });
    if (error === 'invalid_youtube_url') {
      return res.status(400).json({ error: 'That doesn\u2019t look like a valid YouTube link.' });
    }
    activityStore.log(req.user, 'vod.request.create', `Requested a VOD review${request.title ? `: "${request.title}"` : ''}`);
    vodWs.broadcastLobbyChanged();
    res.json(request);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to submit that VOD request.' });
  }
});

router.get('/api/vod/requests/:id', auth.requireMember, async (req, res) => {
  try {
    const request = await vodStore.getRequest(req.params.id);
    if (!request) return res.status(404).json({ error: 'VOD request not found.' });
    const reviewData = await vodStore.getReviewData(req.params.id);
    res.json({ ...request, ...reviewData });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load that VOD request.' });
  }
});

router.post('/api/vod/requests/:id/start', auth.requireOfficer, async (req, res) => {
  try {
    const { request, error } = await vodStore.startReview(req.params.id, {
      userId: req.user.id,
      username: req.user.username,
    });
    if (error === 'not_found') return res.status(404).json({ error: 'VOD request not found.' });
    if (error === 'not_pending') return res.status(409).json({ error: 'That review has already been started or finished.' });
    activityStore.log(req.user, 'vod.review.start', `Started reviewing "${request.title || request.youtubeUrl}"`);
    vodWs.broadcastLobbyChanged();
    res.json(request);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to start that review.' });
  }
});

router.post('/api/vod/requests/:id/end', auth.requireOfficer, async (req, res) => {
  try {
    const { request, error } = await vodStore.endReview(req.params.id);
    if (error === 'not_found') return res.status(404).json({ error: 'VOD request not found.' });
    if (error === 'not_reviewing') return res.status(409).json({ error: 'That review isn\u2019t currently live.' });
    activityStore.log(req.user, 'vod.review.end', `Ended the review of "${request.title || request.youtubeUrl}"`);
    vodWs.notifyRoomLifecycle(req.params.id, 'ended', { status: 'done' });
    vodWs.broadcastLobbyChanged();
    res.json(request);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to end that review.' });
  }
});

router.delete('/api/vod/requests/:id', auth.requireOfficer, async (req, res) => {
  try {
    const { ok, error, request } = await vodStore.deleteRequest(req.params.id);
    if (error === 'not_found') return res.status(404).json({ error: 'VOD request not found.' });
    if (ok) {
      activityStore.log(req.user, 'vod.request.delete', `Deleted a VOD request${request && request.title ? `: "${request.title}"` : ''}`);
      if (request && request.status === 'reviewing') {
        // Anyone currently watching gets kicked out immediately rather than
        // left talking to a room whose underlying data no longer exists.
        vodWs.notifyRoomLifecycle(req.params.id, 'deleted', { status: 'deleted' });
      }
      vodWs.broadcastLobbyChanged();
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete that VOD request.' });
  }
});

// ── ANNOUNCEMENTS (Shin7aro-only) ───────────────────────────────────────
// Everything below is requireEmojiAdmin (the same single-account gate as
// the Emoji Linking / Spell Picker pages). The poster's identity is stored
// with each record but is only ever returned by these routes — it is never
// put on the Discord embed and never logged to the shared activity history
// (activityStore), which other admins can read.

const ANNOUNCEMENT_ID_RE = /^\d{5,25}$/;

// Same https-only + Giphy-page-link handling as the event GIF field.
function cleanGifUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) return { url: '' };
  let ok = url.length <= 2000;
  try { ok = ok && new URL(url).protocol === 'https:'; } catch { ok = false; }
  if (!ok) return { error: 'The GIF link must be a direct https:// image link.' };
  return { url: normalizeGifUrl(url) };
}

// Everything the form needs in one call: every channel the bot can post in
// (no allow-list, unlike the events form), every role, and the Dahalo
// members for the "ping a person" picker.
router.get('/api/announcements/options', auth.requireEmojiAdmin, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;
  try {
    const guild = client.guilds.cache.get(process.env.GUILD_ID);
    if (!guild) return res.status(500).json({ error: "The bot can't see the guild." });
    const me = guild.members.me;

    const channels = [...guild.channels.cache.values()]
      .filter((c) => c.type === 0 || c.type === 5)
      .filter((c) => {
        if (!me) return true;
        const perms = c.permissionsFor(me);
        return perms ? perms.has(['ViewChannel', 'SendMessages', 'EmbedLinks']) : false;
      })
      .sort(
        (a, b) =>
          ((a.parent ? a.parent.rawPosition : -1) - (b.parent ? b.parent.rawPosition : -1)) ||
          (a.rawPosition - b.rawPosition)
      )
      .map((c) => ({ id: c.id, name: c.name, category: c.parent ? c.parent.name : null }));

    const roles = [...guild.roles.cache.values()]
      .filter((r) => r.id !== guild.id && !r.managed)
      .sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: r.name, color: r.hexColor }));

    const members = await fetchDahaloMembers().catch(() => []);
    res.json({ channels, roles, members: members.map((m) => ({ id: m.id, username: m.username })) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load announcement options.' });
  }
});

router.get('/api/announcements', auth.requireEmojiAdmin, async (req, res) => {
  try {
    const all = await announcementsStore.loadAnnouncements();
    res.json(Object.values(all).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load announcements.' });
  }
});

router.post('/api/announcements', auth.requireEmojiAdmin, async (req, res) => {
  const client = requireDiscordClient(res);
  if (!client) return;

  try {
    const guild = client.guilds.cache.get(process.env.GUILD_ID);
    if (!guild) return res.status(500).json({ error: "The bot can't see the guild." });

    const { pings: pingsRaw, text: textRaw, gifUrl: gifUrlRaw, gifCaption: gifCaptionRaw, channelId } = req.body || {};

    // Pings: users, roles, @everyone, @here — validated and de-duplicated.
    const members = await fetchDahaloMembers().catch(() => []);
    const pings = [];
    const seen = new Set();
    for (const p of Array.isArray(pingsRaw) ? pingsRaw.slice(0, 50) : []) {
      if (!p || typeof p !== 'object') continue;
      let ping = null;
      if (p.type === 'everyone') ping = { type: 'everyone', label: '@everyone' };
      else if (p.type === 'here') ping = { type: 'here', label: '@here' };
      else if (p.type === 'role' && ANNOUNCEMENT_ID_RE.test(String(p.id))) {
        const role = guild.roles.cache.get(String(p.id));
        if (!role) continue;
        ping = { type: 'role', id: role.id, label: `@${role.name}` };
      } else if (p.type === 'user' && ANNOUNCEMENT_ID_RE.test(String(p.id))) {
        const member = members.find((m) => m.id === String(p.id));
        ping = { type: 'user', id: String(p.id), label: member ? `@${member.username}` : `@${p.id}` };
      }
      if (!ping) continue;
      const key = `${ping.type}:${ping.id || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pings.push(ping);
    }

    const text = String(textRaw || '').replace(/\r\n/g, '\n').trim();
    const gif = cleanGifUrl(gifUrlRaw);
    if (gif.error) return res.status(400).json({ error: gif.error });
    const gifCaption = String(gifCaptionRaw || '').trim().slice(0, 200);
    if (!text && !gif.url) return res.status(400).json({ error: 'Write something or add a GIF first.' });

    const channel = ANNOUNCEMENT_ID_RE.test(String(channelId)) ? guild.channels.cache.get(String(channelId)) : null;
    if (!channel || (channel.type !== 0 && channel.type !== 5)) {
      return res.status(400).json({ error: 'Pick a channel to post in.' });
    }

    const record = {
      id: null,
      guildId: guild.id,
      channelId: channel.id,
      channelName: channel.name,
      pings,
      text,
      gifUrl: gif.url || null,
      gifCaption: gif.url && gifCaption ? gifCaption : null,
      createdAt: Date.now(),
      posterId: req.user.id,
      posterTag: req.user.username,
    };

    if (announcementRender.buildDescription(record).length > announcementRender.MAX_DESCRIPTION) {
      return res.status(400).json({ error: "That's too long for one Discord embed (4096 characters max). Shorten it a bit." });
    }

    let message;
    try {
      message = await channel.send(announcementRender.buildAnnouncementMessage(record));
    } catch (err) {
      console.error('Failed to post announcement to Discord', err);
      return res.status(400).json({ error: "Couldn't post to that channel — check the bot has access to it." });
    }

    record.id = message.id;
    const all = await announcementsStore.loadAnnouncements();
    all[record.id] = record;
    await announcementsStore.saveAnnouncements(all);
    // Intentionally NOT logged to activityStore — that history shows
    // usernames to other admins, and who posted must stay private.
    res.status(201).json(record);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to post the announcement.' });
  }
});

// Removes the announcement from the site AND deletes the Discord message
// (best-effort — if the message is already gone, the record is still removed).
router.delete('/api/announcements/:id', auth.requireEmojiAdmin, async (req, res) => {
  try {
    const all = await announcementsStore.loadAnnouncements();
    const record = all[req.params.id];
    if (!record) return res.status(404).json({ error: 'Announcement not found.' });

    if (discordClient && discordClient.isReady && discordClient.isReady()) {
      try {
        const channel = await discordClient.channels.fetch(record.channelId);
        await channel.messages.delete(record.id);
      } catch (e) {
        console.error('Could not delete announcement message (already gone?)', e.message);
      }
    }

    delete all[record.id];
    await announcementsStore.saveAnnouncements(all);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete the announcement.' });
  }
});

// Catches anything a route passed to next(err) — including storage
// failures caught by wrapAsync above — and answers with a plain JSON error
// instead of Express's default HTML error page (or a hung request).
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  console.error(`API error on ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) return;
  const isStorage = err && err.name === 'StorageError';
  res.status(isStorage ? 503 : 500).json({
    error: isStorage
      ? "The database didn't respond — try again in a moment."
      : 'Something went wrong — please try again.',
  });
});

router.setClient = setClient;
module.exports = router;
