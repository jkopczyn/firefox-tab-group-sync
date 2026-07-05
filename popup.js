import { createGroupCard, createClosedGroupCard, normalizeUrl, formatAge } from './utils.js';
import {
  readRecord,
  removeRecord,
  estimateSyncUsage,
  getSettings,
  setSettings,
  getSyncHealth,
  isDeviceKey,
  isSnapshotKey,
  deviceKeyFor,
  SYNC_WARN_BYTES,
} from './storage.js';

// Selector key for the live view of this machine (never a storage.sync key).
const LIVE_KEY = '__live__';
// Records older than this get the amber "stale" hint: Firefox Sync usually
// delivers within minutes, so beyond this the data may not be current.
const STALE_MS = 15 * 60 * 1000;

document.addEventListener('DOMContentLoaded', () => {
  const listContainer = document.getElementById('group-list');
  const syncBtn = document.getElementById('sync-btn');
  const statusMsg = document.getElementById('status-msg');
  const deviceLabel = document.getElementById('device-label');
  const selectorContainer = document.getElementById('selector-container');
  const deviceNameInput = document.getElementById('device-name-input');
  const saveDeviceNameBtn = document.getElementById('save-device-name');
  const forceSyncBtn = document.getElementById('force-sync-btn');
  const deviceSyncStatus = document.getElementById('device-sync-status');
  const sourceLink = document.getElementById('source-link');
  const kofiLink = document.getElementById('kofi-link');
  const versionLabel = document.getElementById('version-label');
  const mirrorCheckbox = document.getElementById('mirror-checkbox');
  const syncRow = document.querySelector('.sync-row');
  const themeButtons = Array.from(document.querySelectorAll('.theme-btn'));
  const bulkActions = document.getElementById('bulk-actions');
  const masterCheckbox = document.getElementById('master-checkbox');
  const snapshotNameInput = document.getElementById('snapshot-name-input');
  const saveSnapshotBtn = document.getElementById('save-snapshot-btn');
  const thresholdInput = document.getElementById('closed-threshold-input');
  const syncHealthEl = document.getElementById('sync-health');
  const quotaFill = document.getElementById('quota-fill');
  const quotaText = document.getElementById('quota-text');

  // Open GitHub repo in a new tab when the footer link is clicked
  if (sourceLink) {
    sourceLink.addEventListener('click', (e) => {
      e.preventDefault();
      const url = sourceLink.getAttribute('href');
      if (url) {
        browser.tabs.create({ url });
      }
    });
  }

  // Open Ko-fi link in a new tab when the donate button is clicked
  if (kofiLink) {
    kofiLink.addEventListener('click', (e) => {
      e.preventDefault();
      const url = kofiLink.getAttribute('href');
      if (url) {
        browser.tabs.create({ url });
      }
    });
  }

  if (versionLabel) {
    const manifest = browser.runtime.getManifest();
    versionLabel.textContent = `Version ${manifest.version}`;
  }

  const applyTheme = (pref) => {
    if (!document.body) return;
    document.body.dataset.theme = pref;
    themeButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.theme === pref);
    });
  };

  const setStatusMsg = (message) => {
    if (statusMsg) {
      statusMsg.textContent = message || '';
    }
  };

  const showConfirm = (message) => {
    return new Promise((resolve) => {
      const modal = document.getElementById('confirm-modal');
      const msgEl = document.getElementById('confirm-message');
      const okBtn = document.getElementById('confirm-ok');
      const cancelBtn = document.getElementById('confirm-cancel');

      if (!modal || !msgEl || !okBtn || !cancelBtn) {
        resolve(confirm(message));
        return;
      }

      msgEl.textContent = message;
      modal.classList.add('show');

      const cleanup = () => {
        modal.classList.remove('show');
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        modal.onclick = null;
      };

      okBtn.onclick = () => {
        cleanup();
        resolve(true);
      };

      cancelBtn.onclick = () => {
        cleanup();
        resolve(false);
      };

      // Also close on background click
      modal.onclick = (e) => {
        if (e.target === modal) {
          cleanup();
          resolve(false);
        }
      };
    });
  };

  const updateSyncUIState = () => {
    if (!listContainer) return;
    const allTabs = listContainer.querySelectorAll('.tab-checkbox');
    const selectedTabs = listContainer.querySelectorAll('.tab-checkbox:checked');
    const hasSelection = selectedTabs.length > 0;

    if (masterCheckbox) {
      const total = allTabs.length;
      const selected = selectedTabs.length;
      masterCheckbox.checked = total > 0 && selected === total;
      masterCheckbox.indeterminate = selected > 0 && selected < total;
    }

    if (mirrorCheckbox) {
      mirrorCheckbox.disabled = !hasSelection;
      if (!hasSelection) {
        mirrorCheckbox.checked = false;
      }
    }

    if (syncBtn) {
      syncBtn.disabled = !hasSelection;
    }
  };

  if (themeButtons.length > 0) {
    browser.storage.local.get(['theme_pref']).then((data) => {
      const pref = data.theme_pref || 'light';
      applyTheme(pref);
    });

    themeButtons.forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pref = btn.dataset.theme;
        await browser.storage.local.set({ theme_pref: pref });
        applyTheme(pref);
      });
    });
  }

  if (masterCheckbox) {
    masterCheckbox.addEventListener('change', () => {
      const isChecked = masterCheckbox.checked;
      const groupCheckboxes = listContainer.querySelectorAll('.sync-checkbox');
      groupCheckboxes.forEach(cb => {
        if (cb.checked !== isChecked || cb.indeterminate) {
          cb.checked = isChecked;
          cb.indeterminate = false;
          cb.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      updateSyncUIState();
    });
  }

  saveDeviceNameBtn.addEventListener('click', async () => {
    // Security enhancement: Truncate device name to 32 chars to prevent storage bloat
    const newName = deviceNameInput.value.trim().substring(0, 32);
    if (newName) {
      await browser.storage.local.set({ device_name: newName });
      saveDeviceNameBtn.textContent = "Saved!";
      // Push right away so the new name reaches other devices without
      // waiting for the next tab event.
      browser.runtime.sendMessage({ type: "forceSync" }).catch(() => {});
      setTimeout(() => {
        saveDeviceNameBtn.textContent = "Rename";
        initializeSyncUI();
      }, 1500);
    }
  });

  if (saveSnapshotBtn) {
    saveSnapshotBtn.addEventListener('click', async () => {
      const name = snapshotNameInput ? snapshotNameInput.value.trim() : '';
      if (!name) {
        setStatusMsg("Give the snapshot a name first.");
        return;
      }
      saveSnapshotBtn.disabled = true;
      saveSnapshotBtn.textContent = "Saving…";
      try {
        const response = await browser.runtime.sendMessage({ type: "saveSnapshot", name });
        if (response && response.status === "success") {
          setStatusMsg(`Snapshot "${name}" saved (${response.groupCount} group(s)).`);
          if (snapshotNameInput) snapshotNameInput.value = '';
          initializeSyncUI();
        } else {
          setStatusMsg(`Error: ${(response && response.message) || 'Snapshot failed.'}`);
        }
      } catch (error) {
        setStatusMsg(`Error: ${error.message}`);
      } finally {
        saveSnapshotBtn.disabled = false;
        saveSnapshotBtn.textContent = "Save snapshot";
        setTimeout(() => setStatusMsg(""), 4000);
      }
    });
  }

  if (thresholdInput) {
    getSettings().then((settings) => {
      thresholdInput.value = settings.closedTabThreshold;
    });
    thresholdInput.addEventListener('change', async () => {
      const value = Math.max(0, Math.min(99, parseInt(thresholdInput.value, 10) || 0));
      thresholdInput.value = value;
      await setSettings({ closedTabThreshold: value });
    });
  }

  if (forceSyncBtn) {
    forceSyncBtn.disabled = true;
  }

  const waitForAutoSave = async () => {
    if (!forceSyncBtn) return;
    try {
      const response = await browser.runtime.sendMessage({ type: "waitForAutoSave" });
      if (response && response.status === "success") {
        forceSyncBtn.disabled = false;
      } else {
        const message = response && response.message ? response.message : "Auto-sync pending.";
        if (deviceSyncStatus) {
          deviceSyncStatus.textContent = message;
        }
      }
    } catch (error) {
    }
  };

  if (forceSyncBtn) {
    forceSyncBtn.addEventListener('click', async () => {
      const originalText = forceSyncBtn.textContent;
      forceSyncBtn.disabled = true;
      forceSyncBtn.textContent = "Syncing...";
      setStatusMsg("Pushing current groups to sync...");
      if (deviceSyncStatus) {
        deviceSyncStatus.textContent = "Syncing...";
      }

      try {
        const response = await browser.runtime.sendMessage({ type: "forceSync" });
        if (response && response.status === "success") {
          const countText = typeof response.count === 'number'
            ? `${response.count} group(s) synced.`
            : "Groups synced.";
          setStatusMsg(countText);
          if (deviceSyncStatus) {
            deviceSyncStatus.textContent = countText;
            setTimeout(() => {
              if (deviceSyncStatus.textContent === countText) {
                deviceSyncStatus.textContent = "";
              }
            }, 4000);
          }
        } else {
          const message = response && response.message ? response.message : "Sync failed.";
          setStatusMsg(`Error: ${message}`);
          if (deviceSyncStatus) {
            deviceSyncStatus.textContent = "Sync failed.";
          }
        }
      } catch (error) {
        setStatusMsg(`Error: ${error.message}`);
        if (deviceSyncStatus) {
          deviceSyncStatus.textContent = "Sync failed.";
        }
      } finally {
        forceSyncBtn.textContent = originalText;
        forceSyncBtn.disabled = false;
        setTimeout(() => { setStatusMsg(""); }, 2000);
      }
    });
  }

  // ---- freshness + quota footer ----

  let lastSyncData = null;

  const renderSyncHealth = async () => {
    if (!syncHealthEl) return;
    const health = await getSyncHealth();
    syncHealthEl.textContent = '';
    const pushSpan = document.createElement('span');
    pushSpan.textContent = `Last push: ${formatAge(health.lastPushAt)}`;
    const sep = document.createTextNode(' · ');
    const recvSpan = document.createElement('span');
    recvSpan.textContent = `Last received: ${formatAge(health.lastRemoteChangeAt)}`;
    if (!health.lastRemoteChangeAt || Date.now() - health.lastRemoteChangeAt > STALE_MS) {
      recvSpan.className = 'stale';
      recvSpan.title = 'Nothing has arrived from Firefox Sync recently. Cross-device sync runs on Firefox’s own schedule (typically minutes).';
    }
    syncHealthEl.appendChild(pushSpan);
    syncHealthEl.appendChild(sep);
    syncHealthEl.appendChild(recvSpan);
  };

  const renderQuota = (allData) => {
    if (!quotaFill || !quotaText || !allData) return;
    const { used, budget, pct } = estimateSyncUsage(allData);
    quotaFill.style.width = `${Math.min(100, pct)}%`;
    quotaFill.classList.toggle('warn', used >= SYNC_WARN_BYTES);
    quotaText.textContent = `${Math.round(used / 1024)} / ${Math.round(budget / 1024)} KB`;
  };

  setInterval(() => {
    renderSyncHealth();
    renderQuota(lastSyncData);
  }, 10000);

  // ---- main UI ----

  let entries = new Map();
  let currentSnapshotKey = LIVE_KEY;

  async function buildEntries() {
    const localData = await browser.storage.local.get(['device_id', 'device_name', 'last_selected_snapshot_key']);
    const currentDeviceId = localData.device_id || 'unknown';
    const allData = await browser.storage.sync.get(null);
    lastSyncData = allData;

    const built = new Map();
    const ownKey = deviceKeyFor(currentDeviceId);

    const payloads = {};
    for (const key of Object.keys(allData)) {
      if (!isDeviceKey(key) && !isSnapshotKey(key)) continue;
      try {
        payloads[key] = await readRecord(allData, key);
      } catch (e) {
        console.error('Failed to read record', key, e);
      }
    }

    // Live view of this machine: current open groups straight from the
    // browser, plus this device's closed groups from its synced record.
    const liveGroupsList = await browser.tabGroups.query({});
    const localTabs = await browser.tabs.query({});
    const tabsByGroup = {};
    for (const t of localTabs) {
      if (!tabsByGroup[t.groupId]) tabsByGroup[t.groupId] = [];
      tabsByGroup[t.groupId].push(t);
    }
    const liveOpen = [];
    for (const g of liveGroupsList) {
      const tabs = (tabsByGroup[g.id] || []).map(t => t.url).filter(u => normalizeUrl(u));
      if (tabs.length === 0) continue;
      liveOpen.push({ title: g.title || 'Untitled Group', color: g.color || 'grey', tabs });
    }
    const own = payloads[ownKey];
    const ownClosed = own && Array.isArray(own.groups) ? own.groups.filter(g => g.state === 'closed') : [];
    built.set(LIVE_KEY, {
      key: LIVE_KEY,
      kind: 'live',
      label: `${localData.device_name || currentDeviceId} (This Device)`,
      timestamp: Date.now(),
      openGroups: liveOpen,
      closedGroups: ownClosed,
      recordKey: ownKey,
      deletable: false,
    });

    for (const [key, payload] of Object.entries(payloads)) {
      if (key === ownKey || !payload || !Array.isArray(payload.groups)) continue;
      if (isDeviceKey(key)) {
        built.set(key, {
          key,
          kind: 'device',
          label: payload.deviceName || key.replace('state_', ''),
          timestamp: payload.timestamp,
          openGroups: payload.groups.filter(g => g.state !== 'closed'),
          closedGroups: payload.groups.filter(g => g.state === 'closed'),
          recordKey: key,
          deletable: true,
        });
      } else {
        built.set(key, {
          key,
          kind: 'snapshot',
          label: payload.name || key,
          timestamp: payload.timestamp,
          openGroups: payload.groups,
          closedGroups: [],
          recordKey: key,
          deletable: true,
        });
      }
    }
    return { built, localData, currentDeviceId, liveGroupsList, localTabs };
  }

  // Re-applies checkbox selections after an automatic re-render so a
  // storage.onChanged refresh doesn't wipe an in-progress selection.
  function captureSelection() {
    const selection = new Map();
    listContainer.querySelectorAll('.tab-checkbox').forEach(cb => {
      selection.set(`${cb.dataset.groupTitle}|${cb.dataset.tabUrl}`, cb.checked);
    });
    return selection;
  }

  function applySelection(selection) {
    if (!selection || selection.size === 0) return;
    listContainer.querySelectorAll('.tab-checkbox').forEach(cb => {
      const remembered = selection.get(`${cb.dataset.groupTitle}|${cb.dataset.tabUrl}`);
      if (remembered !== undefined) cb.checked = remembered;
    });
    listContainer.querySelectorAll('.group-card').forEach(card => {
      const groupCheckbox = card.querySelector('.sync-checkbox');
      if (!groupCheckbox) return;
      const tabCbs = Array.from(card.querySelectorAll('.tab-checkbox'));
      const checked = tabCbs.filter(cb => cb.checked).length;
      groupCheckbox.checked = tabCbs.length > 0 && checked === tabCbs.length;
      groupCheckbox.indeterminate = checked > 0 && checked < tabCbs.length;
      const tabCount = card.querySelector('.tab-count');
      if (tabCount && tabCbs.length > 0) {
        tabCount.textContent = `${checked}/${tabCbs.length} tabs selected`;
      }
    });
    updateSyncUIState();
  }

  let initializing = false;
  let reinitQueued = false;

  async function initializeSyncUI(preserveSelection = false) {
    if (initializing) {
      reinitQueued = true;
      return;
    }
    initializing = true;
    const previousSelection = preserveSelection ? captureSelection() : null;
    try {
      // --- API Check ---
      if (!browser.tabGroups) {
        throw new Error("The Tab Groups API is not enabled. Please enable 'extensions.tabGroups.enabled' in about:config.");
      }

      const { built, localData, currentDeviceId, liveGroupsList, localTabs } = await buildEntries();
      entries = built;
      deviceNameInput.value = localData.device_name || '';
      deviceLabel.textContent = `ID: ${currentDeviceId}`;

      renderSyncHealth();
      renderQuota(lastSyncData);

      const localGroups = new Map(liveGroupsList.map(g => [g.title, g]));

      listContainer.textContent = '';
      selectorContainer.innerHTML = ''; // Clear previous selector to prevent duplicates

      currentSnapshotKey = localData.last_selected_snapshot_key && entries.has(localData.last_selected_snapshot_key)
        ? localData.last_selected_snapshot_key
        : LIVE_KEY;

      const customSelect = document.createElement('div');
      customSelect.className = 'custom-select';

      const trigger = document.createElement('div');
      trigger.className = 'select-trigger';
      customSelect.appendChild(trigger);

      const optionsContainer = document.createElement('div');
      optionsContainer.className = 'select-options';
      customSelect.appendChild(optionsContainer);

      const entryDisplayText = (entry) => {
        const age = entry.kind === 'live' ? 'live' : formatAge(entry.timestamp);
        return `${entry.label} - ${age}`;
      };

      const createOption = (entry) => {
        const option = document.createElement('div');
        option.className = 'select-option';
        if (entry.key === currentSnapshotKey) option.classList.add('selected');

        const text = document.createElement('span');
        text.textContent = entry.kind === 'snapshot' ? `📌 ${entry.label}` : entry.label;
        option.appendChild(text);

        const age = document.createElement('span');
        age.className = 'record-age';
        age.textContent = entry.kind === 'live' ? ' live' : ` ${formatAge(entry.timestamp)}`;
        if (entry.kind === 'device' && entry.timestamp && Date.now() - entry.timestamp > STALE_MS) {
          age.classList.add('stale');
          age.title = 'This record may be stale: nothing newer has arrived via Firefox Sync.';
        }
        option.appendChild(age);

        if (entry.deletable) {
          const deleteBtn = document.createElement('button');
          deleteBtn.className = 'delete-btn';
          deleteBtn.innerHTML = '&times;';
          deleteBtn.title = entry.kind === 'snapshot' ? 'Delete this snapshot' : 'Delete this device record';
          deleteBtn.onclick = async (e) => {
            e.stopPropagation();
            const what = entry.kind === 'snapshot' ? `the snapshot "${entry.label}"` : `the record for "${entry.label}"`;
            if (await showConfirm(`Are you sure you want to delete ${what}?`)) {
              await removeRecord(entry.key);
              initializeSyncUI();
            }
          };
          option.appendChild(deleteBtn);
        }

        option.onclick = async () => {
          currentSnapshotKey = entry.key;
          await browser.storage.local.set({ last_selected_snapshot_key: entry.key });
          trigger.textContent = entryDisplayText(entry);
          Array.from(optionsContainer.children).forEach(child => child.classList.remove('selected'));
          option.classList.add('selected');
          customSelect.classList.remove('open');
          renderGroups(entry.key);
        };

        return option;
      };

      const deviceEntries = [...entries.values()].filter(e => e.kind === 'device')
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      const snapshotEntries = [...entries.values()].filter(e => e.kind === 'snapshot')
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

      optionsContainer.appendChild(createOption(entries.get(LIVE_KEY)));
      deviceEntries.forEach(entry => optionsContainer.appendChild(createOption(entry)));
      if (snapshotEntries.length > 0) {
        const separator = document.createElement('div');
        separator.className = 'select-separator';
        optionsContainer.appendChild(separator);
        snapshotEntries.forEach(entry => optionsContainer.appendChild(createOption(entry)));
      }

      trigger.textContent = entryDisplayText(entries.get(currentSnapshotKey));

      trigger.onclick = (e) => {
        e.stopPropagation();
        customSelect.classList.toggle('open');
      };

      selectorContainer.appendChild(customSelect);

      const isGroupSynced = (remoteGroup) => {
        const localGroup = localGroups.get(remoteGroup.title);
        if (!localGroup) return false;
        const localGroupTabs = localTabs.filter(t => t.groupId === localGroup.id);
        const localUrls = new Set(localGroupTabs.map(t => normalizeUrl(t.url)).filter(u => u !== null));
        const remoteUrls = new Set(
          (remoteGroup.tabs || [])
            .map(t => normalizeUrl(typeof t === 'string' ? t : t.url))
            .filter(u => u !== null)
        );
        return remoteUrls.size > 0 && [...remoteUrls].every(url => localUrls.has(url));
      };

      const openGroupHere = async (group) => {
        setStatusMsg(`Opening "${group.title}" here...`);
        try {
          await browser.runtime.sendMessage({
            type: "syncGroups",
            groups: [{ title: group.title, color: group.color, tabs: group.tabs }],
            mirror: false
          });
          setStatusMsg(`Opened "${group.title}".`);
          setTimeout(() => { setStatusMsg(""); initializeSyncUI(); }, 1500);
        } catch (error) {
          setStatusMsg(`Error: ${error.message}`);
        }
      };

      const deleteClosedGroup = async (entry, group) => {
        if (!(await showConfirm(`Forget the closed group "${group.title}" (${group.tabs.length} tabs)? This removes it from sync for every device.`))) {
          return;
        }
        try {
          const response = await browser.runtime.sendMessage({
            type: "deleteClosedGroup",
            recordKey: entry.recordKey,
            gid: group.gid
          });
          if (response && response.status === "success") {
            initializeSyncUI();
          } else {
            setStatusMsg(`Error: ${(response && response.message) || 'Delete failed.'}`);
          }
        } catch (error) {
          setStatusMsg(`Error: ${error.message}`);
        }
      };

      const renderGroups = (entryKey) => {
        const entry = entries.get(entryKey);
        listContainer.textContent = '';
        setStatusMsg('');

        if (!entry) {
          listContainer.textContent = 'Nothing to show.';
          if (syncRow) syncRow.style.display = 'none';
          if (bulkActions) bulkActions.style.display = 'none';
          return;
        }

        const openGroups = entry.openGroups || [];
        const closedGroups = entry.closedGroups || [];
        const isLive = entry.kind === 'live';

        if (openGroups.length === 0 && closedGroups.length === 0) {
          const p = document.createElement('p');
          p.textContent = isLive ? 'No tab groups on this machine yet.' : 'No groups in this record.';
          p.style.color = '#666';
          listContainer.appendChild(p);
        }

        let anyUnsynced = false;
        const sortedGroups = openGroups
          .map(group => ({ group, synced: isGroupSynced(group) }))
          .sort((a, b) => {
            if (a.synced !== b.synced) return a.synced ? -1 : 1;
            return a.group.title.localeCompare(b.group.title);
          });

        sortedGroups.forEach(({ group, synced }) => {
          const card = createGroupCard(group, localGroups, localTabs);
          listContainer.appendChild(card);
          if (!synced) anyUnsynced = true;
        });

        if (closedGroups.length > 0) {
          const section = document.createElement('div');
          section.className = 'closed-section';

          const header = document.createElement('div');
          header.className = 'closed-section-header';
          const headerText = document.createElement('span');
          headerText.textContent = 'Closed groups';
          const badge = document.createElement('span');
          badge.className = 'count-badge';
          badge.textContent = String(closedGroups.length);
          header.appendChild(headerText);
          header.appendChild(badge);
          section.appendChild(header);

          const closedList = document.createElement('div');
          const sortedClosed = [...closedGroups].sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
          sortedClosed.forEach((group) => {
            const card = createClosedGroupCard(group, {
              onOpenHere: (g) => openGroupHere(g),
              onDelete: group.gid ? (g) => deleteClosedGroup(entry, g) : undefined,
            });
            closedList.appendChild(card);
          });
          section.appendChild(closedList);

          header.addEventListener('click', () => {
            closedList.style.display = closedList.style.display === 'none' ? '' : 'none';
          });

          listContainer.appendChild(section);
        }

        // Syncing tabs from the live view into itself is meaningless: the
        // open groups shown ARE this machine's state. Closed groups still get
        // their own "Open here" buttons above.
        const showSyncControls = !isLive && openGroups.length > 0;
        if (syncRow) syncRow.style.display = showSyncControls ? 'flex' : 'none';
        if (bulkActions) bulkActions.style.display = showSyncControls ? 'flex' : 'none';
        if (showSyncControls) {
          syncBtn.textContent = "Sync Selected Tabs";
          if (!anyUnsynced) {
            setStatusMsg('Already in sync');
          }
        }

        updateSyncUIState();
      };

      renderGroups(currentSnapshotKey);
      if (previousSelection) applySelection(previousSelection);
      listContainer.onchange = updateSyncUIState;

      // Use onclick to avoid duplicate listeners when initializeSyncUI is called again
      syncBtn.onclick = async () => {
        const selectedTabCheckboxes = Array.from(listContainer.querySelectorAll('.tab-checkbox:checked'));
        const selectedTabsByGroup = new Map();
        const mirrorEnabled = mirrorCheckbox && mirrorCheckbox.checked;

        selectedTabCheckboxes.forEach((cb) => {
          const groupTitle = cb.dataset.groupTitle;
          const tabUrl = cb.dataset.tabUrl;
          if (!selectedTabsByGroup.has(groupTitle)) {
            selectedTabsByGroup.set(groupTitle, new Set());
          }
          selectedTabsByGroup.get(groupTitle).add(tabUrl);
        });

        if (selectedTabsByGroup.size === 0) {
          setStatusMsg("No tabs selected.");
          return;
        }

        syncBtn.disabled = true;
        syncBtn.textContent = "Syncing...";
        setStatusMsg(`Syncing ${selectedTabsByGroup.size} group(s)...`);

        try {
          const entry = entries.get(currentSnapshotKey);
          const groupsToSync = (entry ? entry.openGroups : [])
            .filter(g => selectedTabsByGroup.has(g.title))
            .map(g => ({
              title: g.title,
              color: g.color,
              tabs: mirrorEnabled ? g.tabs : Array.from(selectedTabsByGroup.get(g.title))
            }));

          await browser.runtime.sendMessage({
            type: "syncGroups",
            groups: groupsToSync,
            mirror: mirrorEnabled
          });

          setStatusMsg("Sync successful!");
          setTimeout(() => {
            setStatusMsg("");
            initializeSyncUI(); // Re-initialize to update synced status
          }, 2000);

        } catch (error) {
          console.error("Sync failed:", error);
          setStatusMsg(`Error: ${error.message}`);
          syncBtn.disabled = false;
          syncBtn.textContent = "Sync Selected Tabs";
        }
      };

    } catch (error) {
      console.error("Initialization failed:", error);
      listContainer.textContent = '';
      const errorP = document.createElement('p');
      errorP.textContent = `Error: ${error.message}`;
      errorP.style.color = 'red';
      errorP.style.fontWeight = 'bold';
      listContainer.appendChild(errorP);
      if (syncRow) syncRow.style.display = 'flex';
      syncBtn.disabled = true;
      syncBtn.textContent = "Error";
    } finally {
      initializing = false;
      if (reinitQueued) {
        reinitQueued = false;
        initializeSyncUI(true);
      }
    }
  }

  // Refresh open popup when new data arrives from Firefox Sync (or this
  // device pushes), keeping any in-progress selection.
  let refreshTimer;
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => initializeSyncUI(true), 400);
  });

  initializeSyncUI();
  waitForAutoSave();

  // Close custom dropdown when clicking outside
  document.addEventListener('click', (e) => {
    const customSelect = document.querySelector('.custom-select');
    if (customSelect && !customSelect.contains(e.target)) {
      customSelect.classList.remove('open');
    }
  });
});
