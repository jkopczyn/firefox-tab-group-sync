import { normalizeUrl, VALID_COLORS } from './utils.js';
import {
  readRecord,
  writeRecord,
  writeDeviceRecord,
  writeSnapshotRecord,
  getSettings,
  deviceKeyFor,
  recordPush,
} from './storage.js';
import {
  composeDeviceState,
  clearConsumedPending,
  captureLiveGroups,
  getRegistry,
  setRegistry,
  getPendingClosed,
  setPendingClosed,
} from './groups.js';

export async function getDeviceInfo() {
  let info = await browser.storage.local.get(["device_id", "device_name"]);
  if (!info.device_id) {
    // Security enhancement: Use crypto.randomUUID for better uniqueness and security.
    // Verified: Strong RNG used (no Math.random).
    info.device_id = "dev_" + crypto.randomUUID();
    await browser.storage.local.set({ device_id: info.device_id });
  }
  return info;
}

export async function saveStateToCloud() {
  try {
    const deviceInfo = await getDeviceInfo();

    if (!browser.tabGroups) {
      console.warn("Tab Groups API is not enabled. Please check about:config.");
      return;
    }

    const settings = await getSettings();
    const { payload, consumedPendingGids } = await composeDeviceState(deviceInfo);
    const key = deviceKeyFor(deviceInfo.device_id);

    const { bytes, evicted } = await writeDeviceRecord(
      key, payload, { deviceName: payload.deviceName }, settings
    );
    await clearConsumedPending(consumedPendingGids);
    await recordPush();

    const openCount = payload.groups.filter(g => g.state === 'open').length;
    const closedCount = payload.groups.length - openCount;
    console.log(`[Auto-Save] Synced ${openCount} open + ${closedCount} closed groups. Compressed size: ${bytes} chars.${evicted ? ` Evicted ${evicted} old closed group(s) for quota.` : ''}`);
    return openCount;

  } catch (error) {
    console.error("Save Error:", error);
    return null;
  }
}

/**
 * "Save As": captures the current open groups into a new, immutable named
 * snapshot record. Throws when the snapshot cap or quota would be exceeded.
 */
export async function saveNamedSnapshot(name) {
  const trimmed = (name || '').trim().substring(0, 64);
  if (!trimmed) {
    throw new Error('Snapshot name is required.');
  }
  const deviceInfo = await getDeviceInfo();
  const live = await captureLiveGroups();
  const payload = {
    v: 4,
    name: trimmed,
    timestamp: Date.now(),
    sourceDeviceName: deviceInfo.device_name ? deviceInfo.device_name.substring(0, 32) : null,
    groups: live.map(({ title, color, tabs }) => ({ title, color, tabs })),
  };
  const key = `snap_${crypto.randomUUID()}`;
  await writeSnapshotRecord(key, payload, await getSettings());
  return { key, groupCount: payload.groups.length };
}

/**
 * Removes one closed group from a device record — works on this device's
 * record or a remote one (the record is rewritten in place; the base-re-read
 * in composeDeviceState makes the deletion stick on the owning device too).
 */
export async function deleteClosedGroup(recordKey, gid) {
  const allData = await browser.storage.sync.get(null);
  const payload = await readRecord(allData, recordKey);
  if (!payload || !Array.isArray(payload.groups)) {
    throw new Error(`Record "${recordKey}" not found.`);
  }
  const before = payload.groups.length;
  payload.groups = payload.groups.filter(g => !(g.gid === gid && g.state === 'closed'));
  if (payload.groups.length === before) {
    throw new Error('Closed group not found in that record.');
  }
  payload.timestamp = Date.now();
  await writeRecord(recordKey, payload, { kind: 'device', deviceName: payload.deviceName });

  // If it was ours, purge local traces so a pending queue can't resurrect it.
  const deviceInfo = await getDeviceInfo();
  if (recordKey === deviceKeyFor(deviceInfo.device_id)) {
    const pending = await getPendingClosed();
    if (pending[gid]) {
      delete pending[gid];
      await setPendingClosed(pending);
    }
    const registry = await getRegistry();
    if (registry[gid]) {
      delete registry[gid];
      await setRegistry(registry);
    }
  }
}

export async function syncGroupsFromRemote(groupsToSync, options = {}) {
  const { mirror = false } = options;
  console.log(`[Sync] Starting sync for ${groupsToSync.length} groups...`);

  // Optimization: Fetch all local groups once and map them by title
  const allLocalGroups = await browser.tabGroups.query({});
  const localGroupsByTitle = new Map();
  for (const g of allLocalGroups) {
    if (g.title) {
      if (!localGroupsByTitle.has(g.title)) {
        localGroupsByTitle.set(g.title, []);
      }
      localGroupsByTitle.get(g.title).push(g);
    }
  }

  for (const remoteGroup of groupsToSync) {
    const normalizedRemoteTabs = (remoteGroup.tabs || [])
      .map(t => normalizeUrl(typeof t === 'string' ? t : t.url))
      .filter(u => u !== null);
    
    // O(1) Lookup
    const localGroups = localGroupsByTitle.get(remoteGroup.title) || [];
    let targetGroupId;

    if (localGroups.length > 0) {
      targetGroupId = localGroups[0].id;
    } else {
      if (normalizedRemoteTabs.length === 0) continue;

      // Security: Use normalized URL
      const firstTabUrl = normalizedRemoteTabs[0];
      const firstTab = await browser.tabs.create({ url: firstTabUrl, active: false });
      targetGroupId = await browser.tabs.group({ tabIds: firstTab.id });

      // Security: Validate color
      const safeColor = VALID_COLORS.includes(remoteGroup.color) ? remoteGroup.color : 'grey';

      await browser.tabGroups.update(targetGroupId, {
        title: remoteGroup.title,
        color: safeColor
      });
    }

    const localTabs = await browser.tabs.query({ groupId: targetGroupId });
    const localUrls = new Set();
    localTabs.forEach(t => {
      const n = normalizeUrl(t.url);
      if (n) localUrls.add(n);
    });

    if (mirror) {
      if (normalizedRemoteTabs.length === 0) {
        if (localTabs.length > 0) {
          await browser.tabs.remove(localTabs.map(t => t.id));
        }
        continue;
      }

      // Map local tabs by their normalized URL to handle duplicates correctly
      const localTabsByUrl = new Map();
      localTabs.forEach(t => {
        const n = normalizeUrl(t.url);
        if (n) {
          if (!localTabsByUrl.has(n)) localTabsByUrl.set(n, []);
          localTabsByUrl.get(n).push(t);
        }
      });

      const tabsToCreate = [];
      const tabsToKeepIds = new Set();

      // For each remote URL, try to find a matching local tab to keep
      for (const url of normalizedRemoteTabs) {
        const availableTabs = localTabsByUrl.get(url);
        if (availableTabs && availableTabs.length > 0) {
          const tab = availableTabs.shift();
          tabsToKeepIds.add(tab.id);
        } else {
          // No local tab matches this instance of the URL, so we must create it
          tabsToCreate.push(url);
        }
      }

      // Any local tab not matched is extra and should be removed
      const tabsToRemoveIds = localTabs
        .filter(t => !tabsToKeepIds.has(t.id))
        .map(t => t.id);

      if (tabsToCreate.length > 0) {
        // Ensure we have a window to create tabs in
        const windowId = localTabs.length > 0 ? localTabs[0].windowId : (await browser.windows.getLastFocused()).id;
        const newTabs = await Promise.all(tabsToCreate.map(url => browser.tabs.create({
          url,
          active: false,
          windowId
        })));
        await browser.tabs.group({ groupId: targetGroupId, tabIds: newTabs.map(t => t.id) });
      }

      if (tabsToRemoveIds.length > 0) {
        await browser.tabs.remove(tabsToRemoveIds);
      }
    } else {
      for (const remoteUrl of remoteGroup.tabs) {
        const normalizedRemote = normalizeUrl(remoteUrl);

        // Security Check: normalizedRemote is null if protocol is not http/https (e.g. file://, javascript:).
        // This prevents syncing malicious URLs.
        if (normalizedRemote && !localUrls.has(normalizedRemote)) {
          console.log(`[Sync] Adding missing tab: ${normalizedRemote}`);

          const newTab = await browser.tabs.create({ url: normalizedRemote, active: false });
          await browser.tabs.group({ tabIds: newTab.id, groupId: targetGroupId });

          localUrls.add(normalizedRemote);
        }
      }
    }
  }
  console.log("[Sync] Sync process complete.");
}

export async function restoreFromCloud(snapshotKey, selectedGroups, options = {}) {
  const { mirror = false } = options;
  console.log("[Sync] Starting restore process for selected groups...");

  const allData = await browser.storage.sync.get(null);
  const snapshot = await readRecord(allData, snapshotKey);

  if (!snapshot) {
    throw new Error(`Snapshot key "${snapshotKey}" not found.`);
  }

  const groupsToSync = snapshot.groups.filter(g => selectedGroups.includes(g.title));
  console.log(`[Sync] Found ${groupsToSync.length} selected groups to merge from ${snapshotKey}.`);
  
  return await syncGroupsFromRemote(groupsToSync, options);
}
