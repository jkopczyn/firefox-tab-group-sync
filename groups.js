import { normalizeUrl, MAX_TITLE_LENGTH } from './utils.js';
import { readRecord, getSettings, deviceKeyFor } from './storage.js';

// Session-store key used to tag tabs with their group's stable identity.
export const GID_TAB_KEY = 'tgs_gid';
// A window-close removal older than this without the browser shutting down is
// treated as a real close (the group is not coming back via session restore).
export const PENDING_WINDOW_CLOSE_MAX_AGE_MS = 60000;

export function mintGid() {
  return 'grp_' + crypto.randomUUID();
}

// ---- storage.local accessors ----

export async function getRegistry() {
  const data = await browser.storage.local.get('group_registry');
  return data.group_registry || {};
}

export async function setRegistry(registry) {
  await browser.storage.local.set({ group_registry: registry });
}

export async function getPendingClosed() {
  const data = await browser.storage.local.get('pending_closed');
  return data.pending_closed || {};
}

export async function setPendingClosed(pending) {
  await browser.storage.local.set({ pending_closed: pending });
}

// ---- pure matching helpers ----

/** Fraction of the record's tabs still present in the live tab set. */
export function overlapRatio(liveUrls, recordUrls) {
  if (!recordUrls || recordUrls.length === 0) return 0;
  const live = new Set(liveUrls);
  let hits = 0;
  for (const url of recordUrls) {
    if (live.has(url)) hits++;
  }
  return hits / recordUrls.length;
}

/**
 * Finds the best identity candidate for a live group: exact title match AND
 * tab overlap >= 0.5, ties broken by highest overlap. Candidates whose gid is
 * in usedGids are skipped so each record is claimed at most once.
 */
export function findBestMatch(title, urls, candidates, usedGids = new Set()) {
  let best = null;
  let bestOverlap = 0;
  for (const candidate of candidates) {
    if (!candidate.gid || usedGids.has(candidate.gid)) continue;
    if (candidate.title !== title) continue;
    const overlap = overlapRatio(urls, candidate.tabs);
    if (overlap >= 0.5 && overlap > bestOverlap) {
      best = candidate;
      bestOverlap = overlap;
    }
  }
  return best;
}

/** Majority vote over per-tab gid tags; null when no tag wins. */
export function majorityGid(tagValues) {
  const counts = new Map();
  let total = 0;
  for (const value of tagValues) {
    if (typeof value !== 'string' || !value.startsWith('grp_')) continue;
    total++;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  for (const [gid, count] of counts) {
    if (count * 2 > total) return gid;
  }
  return null;
}

// ---- live capture ----

/**
 * Snapshots all open groups: normalized http/https tabs only, groups with no
 * valid tabs skipped (matching historical save behavior).
 */
export async function captureLiveGroups() {
  const groups = await browser.tabGroups.query({});
  const allTabs = await browser.tabs.query({});

  const tabsByGroup = {};
  for (const tab of allTabs) {
    if (!tabsByGroup[tab.groupId]) tabsByGroup[tab.groupId] = [];
    tabsByGroup[tab.groupId].push(tab);
  }

  const live = [];
  for (const group of groups) {
    const tabs = (tabsByGroup[group.id] || []).filter(t => normalizeUrl(t.url));
    if (tabs.length === 0) continue;
    live.push({
      browserGroupId: group.id,
      title: (group.title || 'Untitled Group').substring(0, MAX_TITLE_LENGTH),
      color: group.color || 'grey',
      tabs: tabs.map(t => t.url),
      tabIds: tabs.map(t => t.id),
    });
  }
  return live;
}

async function readTabGid(tabId) {
  if (!browser.sessions || !browser.sessions.getTabValue) return null;
  try {
    return await browser.sessions.getTabValue(tabId, GID_TAB_KEY);
  } catch (e) {
    return null;
  }
}

async function tagGroupTabs(gid, tabIds) {
  if (!browser.sessions || !browser.sessions.setTabValue) return;
  for (const tabId of tabIds) {
    try {
      await browser.sessions.setTabValue(tabId, GID_TAB_KEY, gid);
    } catch (e) {
      // Tab may have closed mid-flight; identity still holds via the registry.
    }
  }
}

// ---- identity assignment ----

/**
 * Resolves a stable gid for every live group. Resolution order:
 * 1. registry entry with the same browser group id (cheap, covers mid-session),
 * 2. majority session-tag vote over the group's tabs,
 * 3. title + tab-overlap match against registry entries and record groups,
 * 4. mint a new gid.
 * Returns [{ ...liveGroup, gid }] without touching storage.
 */
export async function assignIdentities(live, registry, recordGroups) {
  const used = new Set();
  const byBrowserId = new Map();
  for (const [gid, entry] of Object.entries(registry)) {
    if (entry.browserGroupId !== undefined && entry.browserGroupId !== null) {
      byBrowserId.set(entry.browserGroupId, gid);
    }
  }

  const assigned = [];
  const unresolved = [];
  for (const group of live) {
    const gid = byBrowserId.get(group.browserGroupId);
    if (gid && !used.has(gid)) {
      used.add(gid);
      assigned.push({ ...group, gid });
    } else {
      unresolved.push(group);
    }
  }

  const registryCandidates = Object.entries(registry).map(([gid, entry]) => ({ ...entry, gid }));
  const normalizedUrls = tabs => tabs.map(normalizeUrl).filter(u => u !== null);

  for (const group of unresolved) {
    let gid = null;

    const tags = await Promise.all(group.tabIds.map(readTabGid));
    const tagged = majorityGid(tags);
    if (tagged && !used.has(tagged)) gid = tagged;

    if (!gid) {
      const urls = normalizedUrls(group.tabs);
      const match =
        findBestMatch(group.title, urls, registryCandidates, used) ||
        findBestMatch(group.title, urls, recordGroups || [], used);
      if (match) gid = match.gid;
    }

    if (!gid) gid = mintGid();
    used.add(gid);
    assigned.push({ ...group, gid });
  }
  return assigned;
}

/**
 * Refreshes the live-group registry in storage.local. Entries for groups that
 * are no longer open are kept untouched — only the removal handler and
 * reconciliation may take groups out of the registry, so their last-known
 * tabs stay available when tabGroups.onRemoved fires after the tabs are gone.
 */
export async function refreshRegistry(recordGroups = []) {
  const registry = await getRegistry();
  const live = await captureLiveGroups();
  const assigned = await assignIdentities(live, registry, recordGroups);

  const now = Date.now();
  for (const group of assigned) {
    // Overwriting drops any pendingWindowClose flag: the group is live again.
    registry[group.gid] = {
      browserGroupId: group.browserGroupId,
      title: group.title,
      color: group.color,
      tabs: group.tabs,
      lastSeenAt: now,
    };
    await tagGroupTabs(group.gid, group.tabIds);
  }
  await setRegistry(registry);
  return { registry, assigned };
}

// ---- closed-group lifecycle ----

function makeClosedRecord(entry, gid, closedAt) {
  return {
    gid,
    title: entry.title,
    color: entry.color,
    tabs: entry.tabs,
    state: 'closed',
    closedAt,
    updatedAt: closedAt,
  };
}

/**
 * Handles tabGroups.onRemoved. The group's tabs are already gone by the time
 * this fires, so the last-known state comes from the registry. Returns the
 * action taken: 'deferred' (window closing), 'closed', 'dropped', or 'unknown'.
 */
export async function handleGroupRemoved(group, removeInfo) {
  const registry = await getRegistry();
  let gid = Object.keys(registry).find(k => registry[k].browserGroupId === group.id);
  if (!gid) {
    // Fallback: the registry may be behind by one refresh; match on title.
    gid = Object.keys(registry).find(k => registry[k].title === (group.title || 'Untitled Group'));
  }
  if (!gid) return 'unknown';

  if (removeInfo && removeInfo.isWindowClosing) {
    registry[gid].pendingWindowClose = Date.now();
    await setRegistry(registry);
    return 'deferred';
  }

  const settings = await getSettings();
  const entry = registry[gid];
  delete registry[gid];
  await setRegistry(registry);

  if (entry.tabs.length <= settings.closedTabThreshold) {
    return 'dropped';
  }
  const pending = await getPendingClosed();
  pending[gid] = makeClosedRecord(entry, gid, Date.now());
  await setPendingClosed(pending);
  return 'closed';
}

/**
 * Applies the close-vs-delete threshold rule to a registry entry that is
 * confirmed gone. Mutates registry/pending in place.
 */
function settleMissingEntry(gid, registry, pending, settings, now) {
  const entry = registry[gid];
  delete registry[gid];
  if (entry.tabs.length > settings.closedTabThreshold) {
    pending[gid] = makeClosedRecord(entry, gid, now);
  }
}

/**
 * Composes the V4 device payload: live open groups plus closed groups. Closed
 * groups come from the device's own current synced record (re-read every time,
 * so deletions made from another machine stick) merged with the local
 * pending-closed queue. Also lazily settles stale pendingWindowClose entries.
 * Returns { payload, consumedPendingGids }.
 */
export async function composeDeviceState(deviceInfo) {
  const settings = await getSettings();
  const now = Date.now();

  const allData = await browser.storage.sync.get(null);
  let base = null;
  try {
    base = await readRecord(allData, deviceKeyFor(deviceInfo.device_id));
  } catch (e) {
    console.warn('[Compose] Could not read own synced record, starting fresh:', e.message);
  }
  const baseGroups = base && Array.isArray(base.groups) ? base.groups : [];
  const baseClosed = baseGroups.filter(g => g.state === 'closed');

  const { registry, assigned } = await refreshRegistry(baseClosed);
  const pending = await getPendingClosed();

  // Settle window-close removals that never came back and any registry entry
  // whose group silently vanished (missed events while the event page slept).
  const liveGids = new Set(assigned.map(g => g.gid));
  let registryChanged = false;
  for (const gid of Object.keys(registry)) {
    if (liveGids.has(gid)) continue; // refreshRegistry already renewed it
    const pendingSince = registry[gid].pendingWindowClose;
    const staleSince = registry[gid].lastSeenAt;
    const confirmedGone =
      (pendingSince && now - pendingSince > PENDING_WINDOW_CLOSE_MAX_AGE_MS) ||
      (!pendingSince && staleSince && now - staleSince > PENDING_WINDOW_CLOSE_MAX_AGE_MS);
    if (confirmedGone) {
      settleMissingEntry(gid, registry, pending, settings, now);
      registryChanged = true;
    }
  }
  if (registryChanged) {
    await setRegistry(registry);
    await setPendingClosed(pending);
  }

  const groups = assigned.map(g => ({
    gid: g.gid,
    title: g.title,
    color: g.color,
    tabs: g.tabs,
    state: 'open',
    updatedAt: now,
  }));

  // Closed groups: pending queue wins over the synced base for the same gid.
  const closedByGid = new Map();
  for (const g of baseClosed) {
    if (g.gid) closedByGid.set(g.gid, g);
  }
  for (const [gid, record] of Object.entries(pending)) {
    closedByGid.set(gid, record);
  }
  const consumedPendingGids = Object.keys(pending);

  for (const [gid, record] of closedByGid) {
    if (liveGids.has(gid)) continue; // reopened: the open entry replaces it
    groups.push(record);
  }

  const payload = {
    v: 4,
    timestamp: now,
    deviceName: deviceInfo.device_name ? deviceInfo.device_name.substring(0, 32) : null,
    groups,
  };
  return { payload, consumedPendingGids };
}

/** Clears pending-closed entries that made it into a successful sync write. */
export async function clearConsumedPending(gids) {
  if (!gids || gids.length === 0) return;
  const pending = await getPendingClosed();
  let changed = false;
  for (const gid of gids) {
    if (pending[gid]) {
      delete pending[gid];
      changed = true;
    }
  }
  if (changed) await setPendingClosed(pending);
}

/**
 * Startup reconciliation — the authority pass after a browser launch. Session
 * restore is settled by the caller's delay. Every group the registry or the
 * synced record believes is open must either be matched to a live group or be
 * settled through the threshold rule; pendingWindowClose entries whose group
 * reappeared are cleared. The registry is rebuilt from live groups only.
 */
export async function reconcileOnStartup(deviceInfo) {
  const settings = await getSettings();
  const now = Date.now();

  const allData = await browser.storage.sync.get(null);
  let base = null;
  try {
    base = await readRecord(allData, deviceKeyFor(deviceInfo.device_id));
  } catch (e) {
    console.warn('[Reconcile] Could not read own synced record:', e.message);
  }
  const baseGroups = base && Array.isArray(base.groups) ? base.groups : [];

  const registry = await getRegistry();
  const pending = await getPendingClosed();
  const live = await captureLiveGroups();
  // Match against everything known: registry entries and all record groups
  // (closed ones included, so reopened saved groups get their old identity).
  const assigned = await assignIdentities(live, registry, baseGroups);
  const liveGids = new Set(assigned.map(g => g.gid));

  // Anything believed open (registry ∪ record-open) that did not reappear is
  // settled: kept as closed above the threshold, dropped at or below it.
  for (const gid of Object.keys(registry)) {
    if (!liveGids.has(gid)) {
      settleMissingEntry(gid, registry, pending, settings, now);
    }
  }
  for (const group of baseGroups) {
    if (group.state !== 'open' || !group.gid) continue;
    if (liveGids.has(group.gid) || pending[group.gid]) continue;
    if (group.tabs.length > settings.closedTabThreshold) {
      pending[group.gid] = { ...group, state: 'closed', closedAt: now, updatedAt: now };
    }
    // else: dropped — it simply won't be in the next composed payload.
  }

  // Rebuild the registry from live groups only.
  const rebuilt = {};
  for (const group of assigned) {
    rebuilt[group.gid] = {
      browserGroupId: group.browserGroupId,
      title: group.title,
      color: group.color,
      tabs: group.tabs,
      lastSeenAt: now,
    };
    await tagGroupTabs(group.gid, group.tabIds);
  }
  await setRegistry(rebuilt);
  await setPendingClosed(pending);
}
