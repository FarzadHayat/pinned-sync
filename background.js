// One sync key per site (see originOf): "pin:<origin>" = ts. Positive = pinned, negative = unpinned (tombstone).
// Local tab events write keys; remote key changes are applied one site at a time.
// Each tab keeps the site it was pinned as (tab id -> origin, in session storage),
// so navigating inside a pinned tab never changes its identity.
// Tab ids change on a browser restart, so each pinned tab's last URL is also kept
// (url -> origin, in local storage) to know restored tabs again. Without it, a pin that
// redirects to another site (a login page) would look missing and be opened again.
const PREFIX = "pin:";
const TOMBSTONE_TTL = 30 * 24 * 3600 * 1000;
const MAP_KEY = "tabOrigins";
const ORDER_KEY = "order";
const RESTORE_KEY = "restoreUrls";
const FRESH_KEY = "freshTabs";
const FRESH_MS = 20000;

// Hosts that serve many separate apps under one origin get one pin per first path segment.
const SHARED_HOSTS = new Set(["www.google.com"]);
const originOf = (u) => {
  try {
    const { protocol, origin, hostname, pathname } = new URL(u);
    if (!/^https?:$/.test(protocol)) return null;
    const seg = pathname.split("/")[1];
    return SHARED_HOSTS.has(hostname) && seg ? `${origin}/${seg}` : origin;
  } catch {
    return null;
  }
};

// Run handlers one at a time so they never interleave.
let chain = Promise.resolve();
const enqueue = (fn) => {
  chain = chain.then(fn).catch((e) => console.warn("pinned-sync:", e));
  return chain;
};

const getMap = async () => (await chrome.storage.session.get(MAP_KEY))[MAP_KEY] || {};
const setMap = (map) => chrome.storage.session.set({ [MAP_KEY]: map });
const getRestore = async () => (await chrome.storage.local.get(RESTORE_KEY))[RESTORE_KEY] || {};
const keyOf = (tab, map, restore = {}) =>
  map[tab.id] || restore[tab.pendingUrl || tab.url] || originOf(tab.pendingUrl || tab.url);
const getRemote = async (origin) => (await chrome.storage.sync.get(PREFIX + origin))[PREFIX + origin];

async function writeRemote(origin, ts) {
  try {
    await chrome.storage.sync.set({ [PREFIX + origin]: ts });
    chrome.action?.setBadgeText?.({ text: "" });
  } catch (e) {
    console.warn("pinned-sync: write failed", e);
    chrome.action?.setBadgeText?.({ text: "!" });
  }
}

const usable = (tab) => tab && !tab.incognito;
const pinnedTabs = async () => (await chrome.tabs.query({ pinned: true })).filter(usable);

// Remember each pinned tab's current URL, so it is known again after a restart.
async function saveRestore() {
  const map = await getMap();
  const restore = {};
  for (const t of await pinnedTabs()) {
    const url = t.pendingUrl || t.url;
    if (map[t.id] && url) restore[url] = map[t.id];
  }
  await chrome.storage.local.set({ [RESTORE_KEY]: restore });
}

// A tab this extension just opened for a site landed on another site: a redirect.
// If that other site has its own pin, it is a stale twin from an earlier restart: remove it.
async function dropRedirectTwin(tab) {
  const fresh = (await chrome.storage.session.get(FRESH_KEY))[FRESH_KEY] || {};
  const f = fresh[tab.id];
  if (!f || Date.now() - f.at > FRESH_MS) return;
  const landed = originOf(tab.url);
  if (!landed || landed === f.key) return;
  if ((await getRemote(landed)) > 0) await writeRemote(landed, -Date.now());
}

// Record a pinned tab's site. userPin: the user just pinned it, so it beats a tombstone.
async function register(tab, userPin) {
  if (!usable(tab)) return;
  const map = await getMap();
  let origin = map[tab.id];
  if (!origin) {
    origin = keyOf(tab, map, await getRestore());
    if (!origin) return;
    map[tab.id] = origin;
    await setMap(map);
  }
  const cur = await getRemote(origin);
  if (cur > 0) return;
  if (cur === undefined || userPin) await writeRemote(origin, Date.now());
}

// A tab stopped being a pinned tab for its site (unpinned or closed).
async function release(tabId) {
  const map = await getMap();
  const origin = map[tabId];
  if (!origin) return;
  delete map[tabId];
  await setMap(map);
  if (Object.values(map).includes(origin)) return;
  const cur = await getRemote(origin);
  if (cur > 0) await writeRemote(origin, -Date.now());
}

async function normalWindowId() {
  const wins = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter((w) => !w.incognito);
  return (wins.find((w) => w.focused) || wins[0])?.id;
}

// Make this device match one remote entry.
async function apply(origin, ts) {
  const map = await getMap();
  const tabs = await pinnedTabs();
  const mine = tabs.filter((t) => keyOf(t, map) === origin);
  if (ts > 0) {
    if (mine.length) return;
    const windowId = await normalWindowId();
    if (windowId === undefined) return;
    const all = (await chrome.tabs.query({ windowId })).filter(usable);
    const open = all.find((t) => !t.pinned && t.url === origin + "/");
    let tab;
    if (open) tab = await chrome.tabs.update(open.id, { pinned: true });
    else tab = await chrome.tabs.create({ windowId, url: origin + "/", pinned: true, active: false });
    map[tab.id] = origin;
    await setMap(map);
    const fresh = (await chrome.storage.session.get(FRESH_KEY))[FRESH_KEY] || {};
    fresh[tab.id] = { key: origin, at: Date.now() };
    await chrome.storage.session.set({ [FRESH_KEY]: fresh });
    await reorder();
  } else {
    for (const t of mine) {
      try {
        await chrome.tabs.update(t.id, { pinned: false });
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
        await chrome.tabs.update(t.id, { pinned: false });
      }
      delete map[t.id];
    }
    await setMap(map);
  }
}


// Pinned tab order is one synced list of site keys, left to right.
async function localOrder() {
  const map = await getMap();
  const tabs = (await pinnedTabs()).sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  const keys = tabs.map((t) => keyOf(t, map)).filter(Boolean);
  return [...new Set(keys)];
}

async function pushOrder() {
  const local = await localOrder();
  const remote = (await chrome.storage.sync.get(ORDER_KEY))[ORDER_KEY] || [];
  const inLocal = new Set(local);
  const rest = [];
  for (const k of remote) if (!inLocal.has(k) && (await getRemote(k)) > 0) rest.push(k);
  const next = [...local, ...rest];
  if (JSON.stringify(next) === JSON.stringify(remote)) return;
  try {
    await chrome.storage.sync.set({ [ORDER_KEY]: next });
  } catch (e) {
    console.warn("pinned-sync: order write failed", e);
  }
}

// Move local pinned tabs to match the synced order. Unknown sites keep their place at the end.
async function reorder() {
  const order = (await chrome.storage.sync.get(ORDER_KEY))[ORDER_KEY] || [];
  const map = await getMap();
  const byWindow = new Map();
  for (const t of await pinnedTabs()) {
    if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
    byWindow.get(t.windowId).push(t);
  }
  const rank = (t) => {
    const i = order.indexOf(keyOf(t, map));
    return i < 0 ? order.length : i;
  };
  for (const tabs of byWindow.values()) {
    tabs.sort((a, b) => rank(a) - rank(b) || a.index - b.index);
    for (let i = 0; i < tabs.length; i++) {
      const cur = await chrome.tabs.get(tabs[i].id);
      if (cur.index !== i) await chrome.tabs.move(cur.id, { index: i });
    }
  }
}

// Startup/install/update: know the open pinned tabs again, pull everything remote,
// upload local-only pins, drop old tombstones.
async function initialMerge() {
  await new Promise((r) => setTimeout(r, 5000));
  const restore = await getRestore();
  const claimed = {};
  for (const t of await pinnedTabs()) {
    const key = keyOf(t, {}, restore);
    if (key) claimed[t.id] = key;
  }
  await setMap(claimed);
  await chrome.storage.sync.remove(["pinned", "pinnedSites", "pin:https://www.google.com"]);
  const all = await chrome.storage.sync.get(null);
  const now = Date.now();
  for (const [k, ts] of Object.entries(all)) {
    if (!k.startsWith(PREFIX)) continue;
    if (ts < 0 && now + ts > TOMBSTONE_TTL) {
      await chrome.storage.sync.remove(k);
      continue;
    }
    try {
      await apply(k.slice(PREFIX.length), ts);
    } catch (e) {
      console.warn("pinned-sync: apply failed", k, e);
    }
  }
  await reorder();
  for (const tab of await pinnedTabs()) await register(tab, false);
  await saveRestore();
}

chrome.runtime.onInstalled.addListener((d) => {
  // An update clears session storage, so the tab map must be rebuilt then too.
  if (d.reason === "install" || d.reason === "update") enqueue(initialMerge);
});
chrome.runtime.onStartup.addListener(() => enqueue(initialMerge));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  for (const [k, { oldValue, newValue }] of Object.entries(changes)) {
    if (newValue === undefined || newValue === oldValue) continue;
    if (k === ORDER_KEY) enqueue(reorder);
    else if (k.startsWith(PREFIX)) enqueue(() => apply(k.slice(PREFIX.length), newValue));
  }
});

chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (info.pinned === true)
    enqueue(async () => {
      await register(tab, true);
      await saveRestore();
      await pushOrder();
    });
  else if (info.pinned === false)
    enqueue(async () => {
      await release(id);
      await saveRestore();
      await pushOrder();
    });
  else if (info.url && tab.pinned)
    enqueue(async () => {
      await register(tab, false);
      await dropRedirectTwin(tab);
      await saveRestore();
    });
});
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.pinned) enqueue(() => register(tab, false));
});
chrome.tabs.onRemoved.addListener((id, info) => {
  if (info.isWindowClosing) return;
  enqueue(async () => {
    await release(id);
    await saveRestore();
    await pushOrder();
  });
});
chrome.tabs.onMoved.addListener((id) =>
  enqueue(async () => {
    if ((await chrome.tabs.get(id)).pinned) await pushOrder();
  })
);
