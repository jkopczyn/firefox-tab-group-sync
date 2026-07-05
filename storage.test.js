import { jest } from '@jest/globals';
import {
  readRecord,
  writeRecord,
  writeDeviceRecord,
  writeSnapshotRecord,
  removeRecord,
  estimateSyncUsage,
  isDeviceKey,
  isSnapshotKey,
  isChunkKey,
  CHUNK_SIZE,
  SYNC_REFUSE_BYTES,
  DEVICE_RECORD_MAX_BYTES,
  DEFAULT_SETTINGS,
} from './storage.js';

// Mock compression as identity JSON so sizes are controllable in tests
jest.mock('./utils.js', () => ({
  compressData: jest.fn(async (obj) => JSON.stringify(obj)),
  decompressData: jest.fn(async (str) => JSON.parse(str)),
}));

describe('storage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    browser.storage.sync.get.mockResolvedValue({});
  });

  describe('key helpers', () => {
    it('classifies keys', () => {
      expect(isDeviceKey('state_dev_abc')).toBe(true);
      expect(isDeviceKey('state_dev_abc_chunk_0')).toBe(false);
      expect(isSnapshotKey('snap_123')).toBe(true);
      expect(isSnapshotKey('state_dev_abc')).toBe(false);
      expect(isChunkKey('snap_123_chunk_2')).toBe(true);
    });
  });

  describe('readRecord', () => {
    it('reads a V1 raw record and defaults group state to open', async () => {
      const allData = {
        state_a: { timestamp: 1, deviceName: 'Old', groups: [{ title: 'G', color: 'blue', tabs: ['https://a.com'] }] },
      };
      const payload = await readRecord(allData, 'state_a');
      expect(payload.deviceName).toBe('Old');
      expect(payload.groups[0].state).toBe('open');
    });

    it('reads a V2 uncompressed chunked record', async () => {
      const json = JSON.stringify({ timestamp: 2, groups: [{ title: 'G', tabs: [] }] });
      const allData = {
        state_b: { timestamp: 2, deviceName: 'B', chunkCount: 2 },
        state_b_chunk_0: json.slice(0, 10),
        state_b_chunk_1: json.slice(10),
      };
      const payload = await readRecord(allData, 'state_b');
      expect(payload.groups[0].title).toBe('G');
      expect(payload.deviceName).toBe('B'); // inherited from envelope
    });

    it('reads a V3 compressed single record', async () => {
      const inner = { timestamp: 3, groups: [{ title: 'C', tabs: ['https://c.com'] }] };
      const allData = {
        state_c: { timestamp: 3, deviceName: 'C', isCompressed: true, data: JSON.stringify(inner) },
      };
      const payload = await readRecord(allData, 'state_c');
      expect(payload.groups[0].title).toBe('C');
    });

    it('reads a V4 record preserving explicit group state', async () => {
      const inner = {
        v: 4, timestamp: 4, deviceName: 'D',
        groups: [
          { gid: 'grp_1', title: 'Open', tabs: ['https://o.com'], state: 'open' },
          { gid: 'grp_2', title: 'Closed', tabs: ['https://c.com'], state: 'closed', closedAt: 10 },
        ],
      };
      const allData = {
        state_d: { v: 4, kind: 'device', timestamp: 4, deviceName: 'D', isCompressed: true, data: JSON.stringify(inner) },
      };
      const payload = await readRecord(allData, 'state_d');
      expect(payload.groups[1].state).toBe('closed');
    });

    it('returns null for a missing key', async () => {
      expect(await readRecord({}, 'state_missing')).toBeNull();
    });

    it('throws on corrupt compressed data', async () => {
      const allData = { state_x: { isCompressed: true, data: '{not json' } };
      await expect(readRecord(allData, 'state_x')).rejects.toThrow(/decompress/);
    });
  });

  describe('writeRecord', () => {
    it('writes a small payload as a single V4 envelope', async () => {
      const payload = { v: 4, timestamp: 5, groups: [] };
      await writeRecord('state_e', payload, { kind: 'device', deviceName: 'E' });

      const written = browser.storage.sync.set.mock.calls[0][0];
      expect(written.state_e.v).toBe(4);
      expect(written.state_e.kind).toBe('device');
      expect(written.state_e.deviceName).toBe('E');
      expect(written.state_e.isCompressed).toBe(true);
      expect(written.state_e.data).toBeDefined();
      expect(written.state_e.chunkCount).toBeUndefined();
    });

    it('chunks a large payload and cleans up stale chunks', async () => {
      const payload = {
        v: 4, timestamp: 6,
        groups: [{ title: 'Big', tabs: Array.from({ length: 400 }, (_, i) => `https://example.com/long/path/${i}`) }],
      };
      // Simulate an older, larger save that left extra chunks behind
      browser.storage.sync.get.mockResolvedValue({
        state_f_chunk_0: 'x', state_f_chunk_1: 'x', state_f_chunk_2: 'x',
        state_f_chunk_3: 'stale', state_f_chunk_4: 'stale', state_f_chunk_5: 'stale',
        state_f_chunk_6: 'stale', state_f_chunk_7: 'stale', state_f_chunk_8: 'stale',
        state_f_chunk_9: 'stale',
      });

      await writeRecord('state_f', payload, { kind: 'device' });

      const written = browser.storage.sync.set.mock.calls[0][0];
      expect(written.state_f.chunkCount).toBeGreaterThan(1);
      expect(written.state_f_chunk_0.length).toBeLessThanOrEqual(CHUNK_SIZE);

      const removed = browser.storage.sync.remove.mock.calls[0][0];
      expect(removed).toContain(`state_f_chunk_${written.state_f.chunkCount}`);
      expect(removed).not.toContain('state_f_chunk_0');
    });
  });

  describe('writeDeviceRecord', () => {
    const openGroup = { gid: 'grp_o', title: 'Open', tabs: ['https://o.com'], state: 'open' };
    const closedGroup = (n, closedAt) => ({
      gid: `grp_${n}`, title: `Closed ${n}`, tabs: ['https://c.com'], state: 'closed', closedAt,
    });

    it('evicts oldest closed groups beyond the count cap', async () => {
      const settings = { ...DEFAULT_SETTINGS, maxClosedGroupsPerDevice: 2 };
      const payload = {
        v: 4, timestamp: 7,
        groups: [openGroup, closedGroup(1, 100), closedGroup(2, 300), closedGroup(3, 200)],
      };
      const { evicted } = await writeDeviceRecord('state_g', payload, {}, settings);

      expect(evicted).toBe(1);
      const gids = payload.groups.map(g => g.gid);
      expect(gids).toContain('grp_o');
      expect(gids).not.toContain('grp_1'); // oldest closedAt evicted
      expect(gids).toContain('grp_2');
      expect(gids).toContain('grp_3');
    });

    it('evicts closed groups until the compressed size cap is met', async () => {
      const hugeTabs = Array.from({ length: 600 }, (_, i) => `https://example.com/very/long/url/${i}/padding/padding`);
      const payload = {
        v: 4, timestamp: 8,
        groups: [
          { ...openGroup, tabs: ['https://keep.com'] },
          { ...closedGroup(1, 100), tabs: hugeTabs },
          { ...closedGroup(2, 200), tabs: ['https://small.com'] },
        ],
      };
      expect(JSON.stringify(payload).length).toBeGreaterThan(DEVICE_RECORD_MAX_BYTES);

      const { evicted } = await writeDeviceRecord('state_h', payload, {}, DEFAULT_SETTINGS);

      expect(evicted).toBeGreaterThanOrEqual(1);
      expect(payload.groups.map(g => g.gid)).toContain('grp_o'); // open groups never evicted
      expect(JSON.stringify(payload).length).toBeLessThanOrEqual(DEVICE_RECORD_MAX_BYTES);
    });
  });

  describe('writeSnapshotRecord', () => {
    it('refuses when the snapshot limit is reached', async () => {
      const settings = { ...DEFAULT_SETTINGS, maxSnapshots: 1 };
      browser.storage.sync.get.mockResolvedValue({ snap_existing: { v: 4 } });
      await expect(
        writeSnapshotRecord('snap_new', { v: 4, name: 'n', timestamp: 1, groups: [] }, settings)
      ).rejects.toThrow(/Snapshot limit/);
      expect(browser.storage.sync.set).not.toHaveBeenCalled();
    });

    it('refuses when sync storage is nearly full', async () => {
      browser.storage.sync.get.mockResolvedValue({
        state_big: { data: 'x'.repeat(SYNC_REFUSE_BYTES) },
      });
      await expect(
        writeSnapshotRecord('snap_new', { v: 4, name: 'n', timestamp: 1, groups: [] }, DEFAULT_SETTINGS)
      ).rejects.toThrow(/nearly full/);
    });

    it('writes a snapshot envelope with kind and name', async () => {
      await writeSnapshotRecord('snap_ok', { v: 4, name: 'before-vacation', timestamp: 9, groups: [] }, DEFAULT_SETTINGS);
      const written = browser.storage.sync.set.mock.calls[0][0];
      expect(written.snap_ok.kind).toBe('snapshot');
      expect(written.snap_ok.name).toBe('before-vacation');
    });
  });

  describe('removeRecord', () => {
    it('removes the record and all its chunks', async () => {
      browser.storage.sync.get.mockResolvedValue({
        snap_z: { chunkCount: 2 },
        snap_z_chunk_0: 'a',
        snap_z_chunk_1: 'b',
        snap_other: {},
      });
      await removeRecord('snap_z');
      const removed = browser.storage.sync.remove.mock.calls[0][0];
      expect(removed.sort()).toEqual(['snap_z', 'snap_z_chunk_0', 'snap_z_chunk_1']);
    });
  });

  describe('estimateSyncUsage', () => {
    it('sums key and serialized value lengths', () => {
      const { used, pct } = estimateSyncUsage({ ab: 'xyz' }); // 2 + 5 ("xyz" quoted)
      expect(used).toBe(7);
      expect(pct).toBe(0);
    });
  });
});
