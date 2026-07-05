import { jest } from '@jest/globals';
import { saveNamedSnapshot, deleteClosedGroup, saveStateToCloud } from './background.logic.js';
import { getPendingClosed } from './groups.js';

jest.mock('./utils.js', () => ({
  normalizeUrl: jest.fn((url) => {
    try {
      const u = new URL(url);
      if (!['http:', 'https:'].includes(u.protocol)) return null;
      return u.href.replace(/\/$/, '');
    } catch (e) {
      return null;
    }
  }),
  VALID_COLORS: ['blue', 'red', 'green', 'orange', 'yellow', 'purple', 'pink', 'cyan', 'grey'],
  MAX_TITLE_LENGTH: 100,
  compressData: jest.fn(async (obj) => JSON.stringify(obj)),
  decompressData: jest.fn(async (str) => JSON.parse(str)),
}));

if (!global.crypto) global.crypto = {};
if (!global.crypto.randomUUID) {
  let counter = 0;
  global.crypto.randomUUID = () => `uuid-${++counter}`;
}

function fakeStorageArea() {
  let store = {};
  return {
    get: jest.fn(async (keys) => {
      if (keys === null || keys === undefined) return { ...store };
      if (typeof keys === 'string') {
        return store[keys] !== undefined ? { [keys]: store[keys] } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (store[k] !== undefined) out[k] = store[k];
        return out;
      }
      const out = {};
      for (const [k, fallback] of Object.entries(keys)) {
        out[k] = store[k] !== undefined ? store[k] : fallback;
      }
      return out;
    }),
    set: jest.fn(async (obj) => { Object.assign(store, obj); }),
    remove: jest.fn(async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    }),
    _seed: (obj) => { store = { ...obj }; },
    _dump: () => ({ ...store }),
  };
}

let localArea;
let syncArea;

beforeEach(() => {
  jest.clearAllMocks();
  localArea = fakeStorageArea();
  syncArea = fakeStorageArea();
  global.browser.storage.local = localArea;
  global.browser.storage.sync = syncArea;
  localArea._seed({ device_id: 'dev_me', device_name: 'Desktop' });

  if (!global.browser.tabGroups) global.browser.tabGroups = {};
  global.browser.tabGroups.query = jest.fn().mockResolvedValue([]);
  global.browser.tabs.query = jest.fn().mockResolvedValue([]);
  global.browser.sessions = {
    getTabValue: jest.fn(async () => undefined),
    setTabValue: jest.fn(async () => {}),
  };
});

describe('saveNamedSnapshot (Save As)', () => {
  it('creates a new snap_ record without touching the device record', async () => {
    browser.tabGroups.query.mockResolvedValue([{ id: 1, title: 'Work', color: 'blue' }]);
    browser.tabs.query.mockResolvedValue([{ id: 11, url: 'https://work.com', groupId: 1 }]);

    const result = await saveNamedSnapshot('  before-vacation  ');

    expect(result.key).toMatch(/^snap_/);
    expect(result.groupCount).toBe(1);
    const stored = syncArea._dump();
    const envelope = stored[result.key];
    expect(envelope.kind).toBe('snapshot');
    expect(envelope.name).toBe('before-vacation');
    const payload = JSON.parse(envelope.data);
    expect(payload.sourceDeviceName).toBe('Desktop');
    expect(payload.groups).toEqual([{ title: 'Work', color: 'blue', tabs: ['https://work.com'] }]);
    expect(stored.state_dev_me).toBeUndefined(); // Save As, not Save
  });

  it('creates distinct records on repeated saves (never renames/overwrites)', async () => {
    browser.tabGroups.query.mockResolvedValue([{ id: 1, title: 'Work', color: 'blue' }]);
    browser.tabs.query.mockResolvedValue([{ id: 11, url: 'https://work.com', groupId: 1 }]);

    const first = await saveNamedSnapshot('v1');
    const second = await saveNamedSnapshot('v2');

    expect(first.key).not.toBe(second.key);
    const stored = syncArea._dump();
    expect(stored[first.key].name).toBe('v1');
    expect(stored[second.key].name).toBe('v2');
  });

  it('rejects empty names', async () => {
    await expect(saveNamedSnapshot('   ')).rejects.toThrow(/name is required/i);
  });

  it('refuses beyond the snapshot cap', async () => {
    localArea._seed({
      device_id: 'dev_me',
      settings: { maxSnapshots: 1 },
    });
    syncArea._seed({ snap_existing: { v: 4, kind: 'snapshot' } });
    await expect(saveNamedSnapshot('one-too-many')).rejects.toThrow(/Snapshot limit/);
  });
});

describe('deleteClosedGroup', () => {
  const record = () => ({
    v: 4,
    timestamp: 1,
    deviceName: 'Laptop',
    groups: [
      { gid: 'grp_open', title: 'Open', color: 'blue', tabs: ['https://o.com'], state: 'open' },
      { gid: 'grp_dead', title: 'Dead', color: 'red', tabs: ['https://d.com', 'https://d2.com', 'https://d3.com'], state: 'closed', closedAt: 5 },
    ],
  });

  it('removes the closed group from a remote device record', async () => {
    syncArea._seed({ state_dev_laptop: record() });

    await deleteClosedGroup('state_dev_laptop', 'grp_dead');

    const envelope = syncArea._dump().state_dev_laptop;
    expect(envelope.v).toBe(4);
    const payload = JSON.parse(envelope.data);
    expect(payload.groups.map(g => g.gid)).toEqual(['grp_open']);
    expect(envelope.deviceName).toBe('Laptop');
  });

  it('purges local pending/registry traces when deleting from the own record', async () => {
    syncArea._seed({ state_dev_me: record() });
    localArea._seed({
      device_id: 'dev_me',
      pending_closed: { grp_dead: { gid: 'grp_dead', state: 'closed' } },
      group_registry: { grp_dead: { browserGroupId: 1, title: 'Dead', tabs: [] } },
    });

    await deleteClosedGroup('state_dev_me', 'grp_dead');

    expect(await getPendingClosed()).toEqual({});
    const local = localArea._dump();
    expect(local.group_registry).toEqual({});
  });

  it('throws for unknown records or gids', async () => {
    await expect(deleteClosedGroup('state_missing', 'grp_x')).rejects.toThrow(/not found/);
    syncArea._seed({ state_dev_laptop: record() });
    await expect(deleteClosedGroup('state_dev_laptop', 'grp_open')).rejects.toThrow(/not found/);
  });
});

describe('V4 migration of the own record', () => {
  it('rewrites a V1 record as V4 on the next save, preserving groups as open', async () => {
    // Old V1 record written by extension <= 1.6.0
    syncArea._seed({
      state_dev_me: {
        timestamp: 1000,
        deviceName: 'Desktop',
        groups: [{ title: 'Legacy', color: 'green', tabs: ['https://legacy.com'] }],
      },
    });
    browser.tabGroups.query.mockResolvedValue([{ id: 1, title: 'Legacy', color: 'green' }]);
    browser.tabs.query.mockResolvedValue([{ id: 11, url: 'https://legacy.com', groupId: 1 }]);

    const count = await saveStateToCloud();

    expect(count).toBe(1);
    const envelope = syncArea._dump().state_dev_me;
    expect(envelope.v).toBe(4);
    expect(envelope.isCompressed).toBe(true);
    const payload = JSON.parse(envelope.data);
    expect(payload.groups).toHaveLength(1);
    expect(payload.groups[0]).toMatchObject({ title: 'Legacy', state: 'open' });
    expect(payload.groups[0].gid).toMatch(/^grp_/);
  });

  it('keeps a legacy group open (not closed) even though it has no gid yet', async () => {
    // A V1 record lists a group that is currently open: identity comes from
    // title+overlap matching, so it must not be duplicated or marked closed.
    syncArea._seed({
      state_dev_me: {
        timestamp: 1000,
        groups: [
          { title: 'Both', color: 'blue', tabs: ['https://both.com'] },
          { title: 'OnlyInRecord', color: 'red', tabs: ['https://gone1.com', 'https://gone2.com', 'https://gone3.com'] },
        ],
      },
    });
    browser.tabGroups.query.mockResolvedValue([{ id: 1, title: 'Both', color: 'blue' }]);
    browser.tabs.query.mockResolvedValue([{ id: 11, url: 'https://both.com', groupId: 1 }]);

    await saveStateToCloud();

    const payload = JSON.parse(syncArea._dump().state_dev_me.data);
    const titles = payload.groups.map(g => g.title);
    expect(titles).toEqual(['Both']);
    // Pre-V4 groups have no gid, so a vanished legacy group cannot be
    // settled as closed — it is simply dropped by the migration save.
    expect(payload.groups[0].state).toBe('open');
  });
});
