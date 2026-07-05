import { compressData, decompressData } from './utils.js';

// storage.sync quotas: ~100KB total, ~8KB per item, 512 items.
export const CHUNK_SIZE = 8000; // Leave room for overhead
export const SYNC_TOTAL_BUDGET = 102400;
export const SYNC_WARN_BYTES = 81920; // 80 KB: show warning in UI
export const SYNC_REFUSE_BYTES = 97280; // 95 KB: refuse non-device writes
export const DEVICE_RECORD_MAX_BYTES = 24576; // per-device compressed cap (~3 chunks)

export const DEFAULT_SETTINGS = {
  closedTabThreshold: 2,
  maxClosedGroupsPerDevice: 15,
  maxSnapshots: 5,
};

export function isChunkKey(key) {
  return key.includes('_chunk_');
}

export function isDeviceKey(key) {
  return key.startsWith('state_') && !isChunkKey(key);
}

export function isSnapshotKey(key) {
  return key.startsWith('snap_') && !isChunkKey(key);
}

export function deviceKeyFor(deviceId) {
  return `state_${deviceId}`;
}

export async function getSettings() {
  const data = await browser.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
}

export async function setSettings(partial) {
  const current = await getSettings();
  await browser.storage.local.set({ settings: { ...current, ...partial } });
}

// ---- sync health (freshness tracking) ----

export async function getSyncHealth() {
  const data = await browser.storage.local.get('sync_health');
  return data.sync_health || { lastPushAt: null, lastRemoteChangeAt: null };
}

export async function recordPush() {
  const health = await getSyncHealth();
  health.lastPushAt = Date.now();
  await browser.storage.local.set({ sync_health: health });
}

export async function recordRemoteChange() {
  const health = await getSyncHealth();
  health.lastRemoteChangeAt = Date.now();
  await browser.storage.local.set({ sync_health: health });
}

/**
 * Reads a record (device state or named snapshot) out of a full
 * storage.sync.get(null) result, handling every historical format:
 * V1 raw object, V2 uncompressed chunks, V3 compressed single/chunked,
 * V4 envelope. Returns the decompressed payload, or null if absent.
 * Throws if reassembly/decompression fails.
 */
export async function readRecord(allData, key) {
  const envelope = allData[key];
  if (!envelope) return null;

  let payload;
  if (envelope.chunkCount) {
    let assembled = '';
    for (let i = 0; i < envelope.chunkCount; i++) {
      assembled += allData[`${key}_chunk_${i}`] || '';
    }
    try {
      payload = envelope.isCompressed ? await decompressData(assembled) : JSON.parse(assembled);
    } catch (e) {
      throw new Error(`Failed to reassemble/decompress chunked record "${key}": ${e.message}`);
    }
  } else if (envelope.isCompressed) {
    try {
      payload = await decompressData(envelope.data);
    } catch (e) {
      throw new Error(`Failed to decompress record "${key}": ${e.message}`);
    }
  } else {
    // V1: the stored object is the payload itself.
    payload = envelope;
  }

  if (payload.timestamp === undefined && envelope.timestamp !== undefined) {
    payload.timestamp = envelope.timestamp;
  }
  if (payload.deviceName === undefined && envelope.deviceName !== undefined) {
    payload.deviceName = envelope.deviceName;
  }
  if (payload.name === undefined && envelope.name !== undefined) {
    payload.name = envelope.name;
  }
  // Pre-V4 records have no lifecycle state: treat every group as open.
  if (Array.isArray(payload.groups)) {
    for (const group of payload.groups) {
      if (!group.state) group.state = 'open';
    }
  }
  return payload;
}

/**
 * Writes a payload as a V4 envelope (always compressed), chunking when it
 * exceeds the per-item quota, and cleans up stale chunks from earlier saves.
 * `meta` carries envelope-visible fields: kind, deviceName or name.
 * Returns the compressed size in characters.
 */
export async function writeRecord(key, payload, meta = {}) {
  const compressed = await compressData(payload);
  const envelope = {
    v: 4,
    kind: meta.kind || 'device',
    timestamp: payload.timestamp,
    isCompressed: true,
  };
  if (meta.deviceName !== undefined) envelope.deviceName = meta.deviceName;
  if (meta.name !== undefined) envelope.name = meta.name;

  let chunkCount = 0;
  const storagePayload = {};
  if (compressed.length < CHUNK_SIZE) {
    envelope.data = compressed;
  } else {
    for (let i = 0; i < compressed.length; i += CHUNK_SIZE) {
      storagePayload[`${key}_chunk_${chunkCount}`] = compressed.substring(i, i + CHUNK_SIZE);
      chunkCount++;
    }
    envelope.chunkCount = chunkCount;
  }
  storagePayload[key] = envelope;
  await browser.storage.sync.set(storagePayload);

  // Cleanup chunks left over from previous larger saves
  const allData = await browser.storage.sync.get(null);
  const staleKeys = Object.keys(allData).filter(k =>
    k.startsWith(`${key}_chunk_`) &&
    parseInt(k.split('_chunk_')[1], 10) >= chunkCount
  );
  if (staleKeys.length > 0) {
    await browser.storage.sync.remove(staleKeys);
  }
  return compressed.length;
}

/**
 * Writes a device payload, evicting oldest-closed groups to respect both the
 * closed-group count cap and the compressed-size cap. Device saves must never
 * hard-fail on quota. Returns { bytes, evicted }.
 */
export async function writeDeviceRecord(key, payload, meta, settings = DEFAULT_SETTINGS) {
  let evicted = 0;
  const closedByAge = () => payload.groups
    .filter(g => g.state === 'closed')
    .sort((a, b) => (a.closedAt || 0) - (b.closedAt || 0));

  let closed = closedByAge();
  while (closed.length > settings.maxClosedGroupsPerDevice) {
    payload.groups.splice(payload.groups.indexOf(closed[0]), 1);
    evicted++;
    closed = closedByAge();
  }

  let compressed = await compressData(payload);
  while (compressed.length > DEVICE_RECORD_MAX_BYTES && closed.length > 0) {
    payload.groups.splice(payload.groups.indexOf(closed[0]), 1);
    evicted++;
    closed = closedByAge();
    compressed = await compressData(payload);
  }

  const bytes = await writeRecord(key, payload, { ...meta, kind: 'device' });
  return { bytes, evicted };
}

/**
 * Writes a named snapshot, refusing (with a thrown Error) rather than
 * evicting: user-named data is never silently discarded.
 */
export async function writeSnapshotRecord(key, payload, settings = DEFAULT_SETTINGS) {
  const allData = await browser.storage.sync.get(null);
  const snapshotCount = Object.keys(allData).filter(isSnapshotKey).length;
  if (snapshotCount >= settings.maxSnapshots) {
    throw new Error(`Snapshot limit reached (${settings.maxSnapshots}). Delete an old snapshot first.`);
  }
  const { used } = estimateSyncUsage(allData);
  if (used >= SYNC_REFUSE_BYTES) {
    throw new Error('Sync storage is nearly full. Delete old snapshots or closed groups first.');
  }
  return writeRecord(key, payload, { kind: 'snapshot', name: payload.name });
}

/** Removes a record and all of its chunks. */
export async function removeRecord(key) {
  const allData = await browser.storage.sync.get(null);
  const keysToRemove = Object.keys(allData).filter(k => k === key || k.startsWith(`${key}_chunk_`));
  if (keysToRemove.length > 0) {
    await browser.storage.sync.remove(keysToRemove);
  }
}

/**
 * Estimates total storage.sync usage. Firefox's getBytesInUse support is
 * inconsistent, so approximate the way the quota is accounted: key length
 * plus JSON-serialized value length.
 */
export function estimateSyncUsage(allData) {
  let used = 0;
  for (const [key, value] of Object.entries(allData)) {
    used += key.length + JSON.stringify(value).length;
  }
  return { used, budget: SYNC_TOTAL_BUDGET, pct: Math.round((used / SYNC_TOTAL_BUDGET) * 100) };
}
