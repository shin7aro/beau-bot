// builds-store.js
// Shared storage for the War Ledger build lists, using the same
// storage.js (Upstash Redis, JSON-blob-per-key) the bot already uses for
// comps/events. Seeded once from builds-seed.json on first read.
//
// The "nothing saved yet → write the seed/defaults" branches below are only
// reached when the key truly doesn't exist: storage.loadJSON throws when
// Redis can't be read (it used to return {} there, which made a single
// failed read on a public page view overwrite every build with the seed).

const path = require('path');
const fs = require('fs');
const storage = require('./storage');

const DB_PATH = path.join(__dirname, 'builds.json'); // local fallback path only
const REDIS_KEY = 'builds';
const CATEGORIES_REDIS_KEY = 'build_categories';
const CATEGORIES_DB_PATH = path.join(__dirname, 'build-categories.json');
const SEED_PATH = path.join(__dirname, 'builds-seed.json');

const DEFAULT_TABS = ['brawl', 'gank', 'kite', 'brawlclap', 'tracking', 'groupdungeon', 'avadungeon'];
const DEFAULT_CATEGORIES = [
  { id: 'brawl', label: 'Brawl', order: 0 },
  { id: 'gank', label: 'Gank', order: 1 },
  { id: 'kite', label: 'Kite & Clap', order: 2 },
  { id: 'brawlclap', label: 'Brawl & Clap', order: 3 },
  { id: 'tracking', label: 'Tracking', order: 4 },
  { id: 'groupdungeon', label: 'Group Dungeon', order: 5 },
  { id: 'avadungeon', label: 'Ava Dungeon', order: 6 },
];

function seedData() {
  return JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
}

// Every read-modify-write below runs under storage.withKeyLock (one at a
// time per key) — see storage.js for why.
async function loadCategories() {
  return storage.withKeyLock(CATEGORIES_REDIS_KEY, async () => {
    const data = await storage.loadJSON(CATEGORIES_REDIS_KEY, CATEGORIES_DB_PATH);
    if (!data || !Array.isArray(data) || data.length === 0) {
      const defaults = JSON.parse(JSON.stringify(DEFAULT_CATEGORIES));
      await storage.saveJSON(CATEGORIES_REDIS_KEY, CATEGORIES_DB_PATH, defaults);
      return defaults;
    }
    return data;
  });
}

// Load → change → save the category list as one locked step, so two
// officers creating/renaming/deleting categories at once can't undo each
// other. `mutate(categories)` edits the array in place; throwing aborts
// without saving.
async function updateCategories(mutate) {
  return storage.withKeyLock(CATEGORIES_REDIS_KEY, async () => {
    const categories = await loadCategories();
    const result = await mutate(categories);
    await storage.saveJSON(CATEGORIES_REDIS_KEY, CATEGORIES_DB_PATH, categories);
    return result;
  });
}

async function saveCategories(categories) {
  await storage.saveJSON(CATEGORIES_REDIS_KEY, CATEGORIES_DB_PATH, categories);
  return categories;
}

async function loadAllBuilds() {
  return storage.withKeyLock(REDIS_KEY, loadAllBuildsLocked);
}

async function loadAllBuildsLocked() {
  const data = await storage.loadJSON(REDIS_KEY, DB_PATH);
  const categories = await loadCategories();
  const allTabIds = categories.map(c => c.id);
  
  if (!data || Object.keys(data).length === 0) {
    const seed = seedData();
    await storage.saveJSON(REDIS_KEY, DB_PATH, seed);
    return seed;
  }
  
  // Make sure all category tabs are present in builds data
  let changed = false;
  for (const tabId of allTabIds) {
    if (!Array.isArray(data[tabId])) { data[tabId] = []; changed = true; }
  }
  if (changed) await storage.saveJSON(REDIS_KEY, DB_PATH, data);
  return data;
}

async function saveTab(tab, list) {
  const categories = await loadCategories();
  const validTabs = categories.map(c => c.id);
  if (!validTabs.includes(tab)) throw new Error(`Unknown build tab: ${tab}`);
  // Only this tab changes, but the whole blob is rewritten — locked so a
  // save to another tab landing at the same time isn't lost.
  return storage.withKeyLock(REDIS_KEY, async () => {
    const all = await loadAllBuilds();
    all[tab] = list;
    await storage.saveJSON(REDIS_KEY, DB_PATH, all);
    return all[tab];
  });
}

// Permanently clears a category's builds from storage — used when a
// category is deleted (newValue left undefined, drops the key entirely)
// and when a category is created/reused (newValue = [], guarantees a
// fresh id never inherits a previous category's leftover builds).
//
// A failed cleanup here would otherwise be silent and permanent: the
// category would vanish from the list while its old builds stayed behind
// in Redis, ready to reappear the moment someone recreated a category with
// the same name. So this retries a few times and reads the value back to
// confirm the write landed before giving up, so "deleted" means deleted.
// storage.loadJSON/saveJSON throw on failure (see storage.js) — a failed
// attempt just counts as "didn't land" and the loop tries again.
async function purgeOrResetCategoryBuilds(id, newValue, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    try {
      await storage.withKeyLock(REDIS_KEY, async () => {
        const all = await loadAllBuilds();
        if (newValue === undefined) delete all[id]; else all[id] = newValue;
        await storage.saveJSON(REDIS_KEY, DB_PATH, all);
      });

      const verify = await storage.loadJSON(REDIS_KEY, DB_PATH);
      const landed = newValue === undefined
        ? !(id in verify)
        : Array.isArray(verify[id]) && verify[id].length === newValue.length;
      if (landed) return true;
    } catch (err) {
      console.error(`builds-store: purge/reset attempt ${i + 1} for "${id}" failed`, err);
    }
  }
  return false;
}

// Flat, cross-tab list used by the comps editor's "link to a build" picker.
async function listAllForLinking() {
  const all = await loadAllBuilds();
  const categories = await loadCategories();
  const rows = [];
  for (const cat of categories) {
    for (let i = 0; i < (all[cat.id] || []).length; i++) {
      const b = all[cat.id][i];
      rows.push({
        tab: cat.id, index: i, role: b.role, weapon: b.weapon || 'Unnamed build',
        // Gear slots included so the comp editor's build-link picker can show
        // icon snippets that tell apart multiple builds of the same weapon
        // in the same category, instead of just a bracketed tab label.
        offhand: b.offhand || '', head: b.head || '', chest: b.chest || '', feet: b.feet || '', cape: b.cape || '',
      });
    }
  }
  return rows;
}

module.exports = { 
  DEFAULT_TABS, 
  loadAllBuilds, 
  saveTab, 
  listAllForLinking,
  loadCategories,
  saveCategories,
  updateCategories,
  purgeOrResetCategoryBuilds
};
