import { jest } from '@jest/globals';
import {
  overlapRatio,
  findBestMatch,
  majorityGid,
  assignIdentities,
  handleGroupRemoved,
  composeDeviceState,
  reconcileOnStartup,
  getRegistry,
  getPendingClosed,
  GID_TAB_KEY,
} from './groups.js';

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
  MAX_TITLE_LENGTH: 100,
  compressData: jest.fn(async (obj) => JSON.stringify(obj)),
  decompressData: jest.fn(async (str) => JSON.parse(str)),
}));

if (!global.crypto) global.crypto = {};
if (!global.crypto.randomUUID) {
  let counter = 0;
  global.crypto.randomUUID = () => `uuid-${++counter}`;
}

// Stateful storage fake: the real modules read and write several keys per
// call, which per-call mockResolvedValue can't express.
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

const deviceInfo = { device_id: 'dev_test', device_name: 'TestBox' };

let localArea;
let syncArea;
let sessionValues; // Map<`${tabId}`, gid>

function seedLiveGroups(groups) {
  // groups: [{ id, title, color, tabs: [{ id, url }] }]
  browser.tabGroups.query.mockResolvedValue(
    groups.map(g => ({ id: g.id, title: g.title, color: g.color }))
  );
  const allTabs = [];
  for (const g of groups) {
    for (const t of g.tabs) allTabs.push({ id: t.id, url: t.url, groupId: g.id });
  }
  browser.tabs.query.mockResolvedValue(allTabs);
}

beforeEach(() => {
  jest.clearAllMocks();
  localArea = fakeStorageArea();
  syncArea = fakeStorageArea();
  global.browser.storage.local = localArea;
  global.browser.storage.sync = syncArea;

  if (!global.browser.tabGroups) global.browser.tabGroups = {};
  global.browser.tabGroups.query = jest.fn().mockResolvedValue([]);
  global.browser.tabs.query = jest.fn().mockResolvedValue([]);

  sessionValues = new Map();
  global.browser.sessions = {
    getTabValue: jest.fn(async (tabId, key) =>
      key === GID_TAB_KEY ? sessionValues.get(tabId) : undefined),
    setTabValue: jest.fn(async (tabId, key, value) => {
      if (key === GID_TAB_KEY) sessionValues.set(tabId, value);
    }),
  };
});

describe('matching helpers', () => {
  it('overlapRatio measures record coverage by live urls', () => {
    expect(overlapRatio(['https://a.com', 'https://b.com'], ['https://a.com', 'https://c.com'])).toBe(0.5);
    expect(overlapRatio([], ['https://a.com'])).toBe(0);
    expect(overlapRatio(['https://a.com'], [])).toBe(0);
  });

  it('findBestMatch requires exact title and >= 0.5 overlap, skips used gids', () => {
    const candidates = [
      { gid: 'grp_1', title: 'Fic', tabs: ['https://a.com', 'https://b.com'] },
      { gid: 'grp_2', title: 'Fic', tabs: ['https://a.com', 'https://b.com', 'https://c.com', 'https://d.com'] },
      { gid: 'grp_3', title: 'Other', tabs: ['https://a.com'] },
    ];
    const live = ['https://a.com', 'https://b.com'];
    expect(findBestMatch('Fic', live, candidates).gid).toBe('grp_1');
    expect(findBestMatch('Fic', live, candidates, new Set(['grp_1'])).gid).toBe('grp_2');
    expect(findBestMatch('Missing', live, candidates)).toBeNull();
    // Below 0.5 overlap: no match
    expect(findBestMatch('Fic', ['https://x.com', 'https://y.com', 'https://z.com'], [candidates[0]])).toBeNull();
  });

  it('majorityGid needs a strict majority of tagged tabs', () => {
    expect(majorityGid(['grp_a', 'grp_a', 'grp_b'])).toBe('grp_a');
    expect(majorityGid(['grp_a', 'grp_b'])).toBeNull();
    expect(majorityGid([undefined, 'grp_a'])).toBe('grp_a');
    expect(majorityGid([])).toBeNull();
  });
});

describe('assignIdentities', () => {
  it('reuses gid via browserGroupId, then session tags, then overlap, else mints', async () => {
    const registry = {
      grp_byid: { browserGroupId: 10, title: 'ById', tabs: ['https://a.com'] },
      grp_bytag: { browserGroupId: 999, title: 'ByTag', tabs: ['https://b.com'] },
      grp_bymatch: { browserGroupId: 998, title: 'ByMatch', tabs: ['https://c.com', 'https://d.com'] },
    };
    sessionValues.set(21, 'grp_bytag');
    const live = [
      { browserGroupId: 10, title: 'ById', color: 'blue', tabs: ['https://a.com'], tabIds: [11] },
      { browserGroupId: 20, title: 'ByTag', color: 'red', tabs: ['https://b.com'], tabIds: [21] },
      { browserGroupId: 30, title: 'ByMatch', color: 'green', tabs: ['https://c.com', 'https://d.com'], tabIds: [31] },
      { browserGroupId: 40, title: 'Brand New', color: 'grey', tabs: ['https://e.com'], tabIds: [41] },
    ];
    const assigned = await assignIdentities(live, registry, []);
    const byTitle = Object.fromEntries(assigned.map(g => [g.title, g.gid]));
    expect(byTitle['ById']).toBe('grp_byid');
    expect(byTitle['ByTag']).toBe('grp_bytag');
    expect(byTitle['ByMatch']).toBe('grp_bymatch');
    expect(byTitle['Brand New']).toMatch(/^grp_/);
    expect(Object.values(byTitle)).not.toContain(undefined);
  });

  it('matches reopened groups against record groups (closed records)', async () => {
    const recordGroups = [
      { gid: 'grp_closed', title: 'Novel', tabs: ['https://a.com', 'https://b.com'], state: 'closed' },
    ];
    const live = [
      { browserGroupId: 50, title: 'Novel', color: 'purple', tabs: ['https://a.com', 'https://b.com'], tabIds: [51, 52] },
    ];
    const assigned = await assignIdentities(live, {}, recordGroups);
    expect(assigned[0].gid).toBe('grp_closed');
  });
});

describe('handleGroupRemoved', () => {
  const threeTabs = ['https://a.com', 'https://b.com', 'https://c.com'];

  beforeEach(() => {
    localArea._seed({
      group_registry: {
        grp_x: { browserGroupId: 7, title: 'Writing', color: 'blue', tabs: threeTabs, lastSeenAt: Date.now() },
      },
    });
  });

  it('keeps groups above the threshold as pending-closed', async () => {
    const action = await handleGroupRemoved({ id: 7, title: 'Writing' }, { isWindowClosing: false });
    expect(action).toBe('closed');
    const pending = await getPendingClosed();
    expect(pending.grp_x.state).toBe('closed');
    expect(pending.grp_x.tabs).toEqual(threeTabs);
    expect(await getRegistry()).toEqual({});
  });

  it('drops groups at or below the threshold', async () => {
    localArea._seed({
      group_registry: {
        grp_small: { browserGroupId: 8, title: 'Tiny', color: 'red', tabs: ['https://a.com', 'https://b.com'], lastSeenAt: Date.now() },
      },
      settings: { closedTabThreshold: 2 },
    });
    const action = await handleGroupRemoved({ id: 8, title: 'Tiny' }, { isWindowClosing: false });
    expect(action).toBe('dropped');
    expect(await getPendingClosed()).toEqual({});
    expect(await getRegistry()).toEqual({});
  });

  it('defers the decision when the window is closing', async () => {
    const action = await handleGroupRemoved({ id: 7, title: 'Writing' }, { isWindowClosing: true });
    expect(action).toBe('deferred');
    const registry = await getRegistry();
    expect(registry.grp_x.pendingWindowClose).toEqual(expect.any(Number));
    expect(await getPendingClosed()).toEqual({});
  });

  it('falls back to title matching when the registry is one refresh behind', async () => {
    const action = await handleGroupRemoved({ id: 999, title: 'Writing' }, { isWindowClosing: false });
    expect(action).toBe('closed');
  });

  it('reports unknown groups without changing state', async () => {
    const action = await handleGroupRemoved({ id: 999, title: 'Never Seen' }, { isWindowClosing: false });
    expect(action).toBe('unknown');
    expect((await getRegistry()).grp_x).toBeDefined();
  });
});

describe('composeDeviceState', () => {
  it('emits live groups as open plus closed groups from base and pending', async () => {
    syncArea._seed({
      state_dev_test: {
        timestamp: 1,
        groups: [
          { gid: 'grp_old', title: 'Old Closed', color: 'grey', tabs: ['https://old.com', 'https://old2.com', 'https://old3.com'], state: 'closed', closedAt: 100 },
        ],
      },
    });
    localArea._seed({
      pending_closed: {
        grp_pending: { gid: 'grp_pending', title: 'Just Closed', color: 'red', tabs: ['https://p1.com', 'https://p2.com', 'https://p3.com'], state: 'closed', closedAt: 200 },
      },
    });
    seedLiveGroups([
      { id: 1, title: 'Live', color: 'blue', tabs: [{ id: 11, url: 'https://live.com' }] },
    ]);

    const { payload, consumedPendingGids } = await composeDeviceState(deviceInfo);

    expect(payload.v).toBe(4);
    expect(payload.deviceName).toBe('TestBox');
    const byGid = Object.fromEntries(payload.groups.map(g => [g.gid, g]));
    expect(Object.values(byGid).filter(g => g.state === 'open')).toHaveLength(1);
    expect(byGid.grp_old.state).toBe('closed');
    expect(byGid.grp_pending.state).toBe('closed');
    expect(consumedPendingGids).toEqual(['grp_pending']);
  });

  it('omits a closed record when its group is live again (reopen dedupe)', async () => {
    syncArea._seed({
      state_dev_test: {
        timestamp: 1,
        groups: [
          { gid: 'grp_novel', title: 'Novel', color: 'purple', tabs: ['https://a.com', 'https://b.com'], state: 'closed', closedAt: 100 },
        ],
      },
    });
    seedLiveGroups([
      { id: 2, title: 'Novel', color: 'purple', tabs: [{ id: 21, url: 'https://a.com' }, { id: 22, url: 'https://b.com' }] },
    ]);

    const { payload } = await composeDeviceState(deviceInfo);

    const novels = payload.groups.filter(g => g.title === 'Novel');
    expect(novels).toHaveLength(1);
    expect(novels[0].state).toBe('open');
    expect(novels[0].gid).toBe('grp_novel');
  });

  it('does not resurrect closed groups deleted from another machine', async () => {
    // Base record no longer contains grp_deleted (machine B removed it).
    syncArea._seed({ state_dev_test: { timestamp: 1, groups: [] } });
    localArea._seed({
      group_registry: {},
      pending_closed: {},
    });
    const { payload } = await composeDeviceState(deviceInfo);
    expect(payload.groups).toEqual([]);
  });

  it('settles stale pendingWindowClose entries via the threshold rule', async () => {
    const old = Date.now() - 120000;
    localArea._seed({
      group_registry: {
        grp_big: { browserGroupId: 5, title: 'Big', color: 'blue', tabs: ['https://a.com', 'https://b.com', 'https://c.com'], lastSeenAt: old, pendingWindowClose: old },
        grp_small: { browserGroupId: 6, title: 'Small', color: 'red', tabs: ['https://x.com'], lastSeenAt: old, pendingWindowClose: old },
      },
    });
    const { payload } = await composeDeviceState(deviceInfo);
    const byTitle = Object.fromEntries(payload.groups.map(g => [g.title, g]));
    expect(byTitle['Big'].state).toBe('closed');
    expect(byTitle['Small']).toBeUndefined();
    expect(await getRegistry()).toEqual({});
  });

  it('settles registry entries whose group vanished without any event', async () => {
    const old = Date.now() - 120000;
    localArea._seed({
      group_registry: {
        grp_lost: { browserGroupId: 9, title: 'Lost', color: 'green', tabs: ['https://a.com', 'https://b.com', 'https://c.com'], lastSeenAt: old },
      },
    });
    const { payload } = await composeDeviceState(deviceInfo);
    expect(payload.groups[0]).toMatchObject({ gid: 'grp_lost', state: 'closed' });
  });
});

describe('reconcileOnStartup', () => {
  it('keeps reappeared groups open and closes the missing ones', async () => {
    syncArea._seed({
      state_dev_test: {
        timestamp: 1,
        groups: [
          { gid: 'grp_back', title: 'Comes Back', color: 'blue', tabs: ['https://a.com', 'https://b.com'], state: 'open' },
          { gid: 'grp_gone', title: 'Gone', color: 'red', tabs: ['https://c.com', 'https://d.com', 'https://e.com'], state: 'open' },
          { gid: 'grp_tiny', title: 'Tiny Gone', color: 'grey', tabs: ['https://f.com'], state: 'open' },
        ],
      },
    });
    // Browser restarted: registry has stale browser ids and pending flags.
    localArea._seed({
      group_registry: {
        grp_back: { browserGroupId: 1, title: 'Comes Back', color: 'blue', tabs: ['https://a.com', 'https://b.com'], lastSeenAt: 1, pendingWindowClose: 1 },
        grp_gone: { browserGroupId: 2, title: 'Gone', color: 'red', tabs: ['https://c.com', 'https://d.com', 'https://e.com'], lastSeenAt: 1, pendingWindowClose: 1 },
        grp_tiny: { browserGroupId: 3, title: 'Tiny Gone', color: 'grey', tabs: ['https://f.com'], lastSeenAt: 1 },
      },
    });
    seedLiveGroups([
      { id: 101, title: 'Comes Back', color: 'blue', tabs: [{ id: 11, url: 'https://a.com' }, { id: 12, url: 'https://b.com' }] },
    ]);

    await reconcileOnStartup(deviceInfo);

    const registry = await getRegistry();
    expect(Object.keys(registry)).toEqual(['grp_back']);
    expect(registry.grp_back.browserGroupId).toBe(101);
    expect(registry.grp_back.pendingWindowClose).toBeUndefined();

    const pending = await getPendingClosed();
    expect(pending.grp_gone.state).toBe('closed');
    expect(pending.grp_tiny).toBeUndefined(); // at/below threshold: dropped

    // The composed payload reflects the settled state.
    const { payload } = await composeDeviceState(deviceInfo);
    const byGid = Object.fromEntries(payload.groups.map(g => [g.gid, g]));
    expect(byGid.grp_back.state).toBe('open');
    expect(byGid.grp_gone.state).toBe('closed');
    expect(byGid.grp_tiny).toBeUndefined();
  });

  it('reclaims identity for a natively-restored saved group via session tags', async () => {
    syncArea._seed({
      state_dev_test: {
        timestamp: 1,
        groups: [
          { gid: 'grp_saved', title: 'Renamed Meanwhile', color: 'purple', tabs: ['https://a.com', 'https://b.com', 'https://c.com'], state: 'closed', closedAt: 5 },
        ],
      },
    });
    localArea._seed({});
    // The restored tabs still carry their session tags even though the title changed.
    sessionValues.set(31, 'grp_saved');
    sessionValues.set(32, 'grp_saved');
    seedLiveGroups([
      { id: 300, title: 'New Title', color: 'purple', tabs: [{ id: 31, url: 'https://a.com' }, { id: 32, url: 'https://b.com' }] },
    ]);

    await reconcileOnStartup(deviceInfo);

    const registry = await getRegistry();
    expect(Object.keys(registry)).toEqual(['grp_saved']);
  });
});
