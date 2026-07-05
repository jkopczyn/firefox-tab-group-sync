import {
  getDeviceInfo,
  saveStateToCloud as saveStateLogic,
  syncGroupsFromRemote,
  saveNamedSnapshot,
  deleteClosedGroup,
} from './background.logic.js';
import { handleGroupRemoved, reconcileOnStartup, refreshRegistry } from './groups.js';
import { recordRemoteChange, deviceKeyFor } from './storage.js';

/**
 * Firefox Tab Group Syncer - Background Script
 * * PREREQUISITE:
 * You must enable 'extensions.tabGroups.enabled' or 'browser.tabs.groups.enabled'
 * in 'about:config' for this to work.
 */

// Global debounce timer to prevent spamming the sync API
let debounceTimer;
let lastAutoSave = Promise.resolve();
let actionStatus = "pending";
const baseIconBitmaps = new Map();

const ACTION_ICON_SIZES = [16, 32];
const ACTION_ICON_PATHS = {
  16: "icons/icon-16.png",
  32: "icons/icon-32.png"
};

const ACTION_STATUS = {
  pending: {
    bgColor: "#f59e0b",
    title: "Sync pending"
  },
  synced: {
    bgColor: "#22c55e",
    title: "All groups synced"
  },
  error: {
    bgColor: "#f59e0b",
    title: "Sync failed"
  }
};

async function getBaseIconBitmap(size) {
  if (baseIconBitmaps.has(size)) {
    return baseIconBitmaps.get(size);
  }
  const path = ACTION_ICON_PATHS[size];
  const response = await fetch(browser.runtime.getURL(path));
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  baseIconBitmaps.set(size, bitmap);
  return bitmap;
}

async function setActionIconStatus(status) {
  const config = ACTION_STATUS[status] || ACTION_STATUS.pending;
  const imageDataBySize = {};

  await Promise.all(ACTION_ICON_SIZES.map(async (size) => {
    const canvas = typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(size, size)
      : Object.assign(document.createElement("canvas"), { width: size, height: size });
    const ctx = canvas.getContext("2d");
    const baseBitmap = await getBaseIconBitmap(size);
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = config.bgColor;
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(baseBitmap, 0, 0, size, size);

    imageDataBySize[size] = ctx.getImageData(0, 0, size, size);
  }));

  await browser.action.setIcon({ imageData: imageDataBySize });
}

function setActionStatus(status) {
  actionStatus = status;
  const config = ACTION_STATUS[status] || ACTION_STATUS.pending;
  browser.action.setBadgeText({ text: "" });
  browser.action.setTitle({ title: config.title });
  setActionIconStatus(status);
}

// --- CORE LOGIC ---

// Saves are gated behind startup reconciliation: right after a browser launch
// the session is still restoring, and pushing that partial state would mark
// every not-yet-restored group as closed. Mid-session event-page wakes don't
// fire onStartup, so the gate stays open there.
let reconcileGate = Promise.resolve();

function scheduleReconcile(delayMs) {
  reconcileGate = (async () => {
    await new Promise(resolve => setTimeout(resolve, delayMs));
    const deviceInfo = await getDeviceInfo();
    await reconcileOnStartup(deviceInfo);
  })().catch((error) => {
    console.error("Reconcile Error:", error);
  });
  reconcileGate.then(() => triggerAutoSave());
}

if (browser.runtime.onStartup) {
  // Give session restore time to reopen windows and groups before judging
  // which groups are gone.
  browser.runtime.onStartup.addListener(() => scheduleReconcile(8000));
}
if (browser.runtime.onInstalled) {
  // Also runs the lazy V4 migration: the first composed save rewrites the
  // device record in the new format.
  browser.runtime.onInstalled.addListener(() => scheduleReconcile(1000));
}

async function saveStateToCloud() {
  try {
    await reconcileGate;
    const count = await saveStateLogic();
    if (count !== undefined && count !== null) {
      setActionStatus("synced");
      return count;
    } else {
      setActionStatus("error");
    }
  } catch (error) {
    console.error("Save Error:", error);
    setActionStatus("error");
  }
  return null;
}

// --- SECTION 4: EVENTS & LISTENERS ---

function triggerAutoSave() {
  clearTimeout(debounceTimer);
  setActionStatus("pending");
  lastAutoSave = new Promise((resolve) => {
    debounceTimer = setTimeout(async () => {
      const count = await saveStateToCloud();
      resolve(count);
    }, 2000);
  });
}

// Pushes without the debounce, for deliberate user actions (closing a group,
// force sync, renames) where waiting 2s just looks broken.
function triggerImmediateSave() {
  clearTimeout(debounceTimer);
  setActionStatus("pending");
  lastAutoSave = saveStateToCloud();
  return lastAutoSave;
}

// The registry in storage.local mirrors open groups so that when a group is
// removed (its tabs are already gone by then) we still know what was in it.
// Refreshed on a short debounce, separate from the slower sync push.
let registryTimer;
function triggerRegistryRefresh() {
  clearTimeout(registryTimer);
  registryTimer = setTimeout(() => {
    refreshRegistry().catch((error) => console.error("Registry refresh failed:", error));
  }, 300);
}

// Add listeners to auto-save on any change to tabs or groups.
if (browser.tabGroups) {
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    // Trigger on page load completion or URL change.
    if (changeInfo.status === 'complete' || changeInfo.url) {
      triggerRegistryRefresh();
      triggerAutoSave();
    }
  });
  browser.tabs.onMoved.addListener(() => {
    triggerRegistryRefresh();
    triggerAutoSave();
  });
  browser.tabs.onRemoved.addListener(triggerAutoSave);
  browser.tabGroups.onUpdated.addListener(() => {
    triggerRegistryRefresh();
    triggerAutoSave();
  });
  browser.tabGroups.onCreated.addListener(() => {
    triggerRegistryRefresh();
    triggerAutoSave();
  });
  browser.tabGroups.onRemoved.addListener(async (group, removeInfo) => {
    try {
      const action = await handleGroupRemoved(group, removeInfo);
      if (action === 'closed' || action === 'dropped') {
        // Deliberate user action: record the closure right away.
        await triggerImmediateSave();
      } else {
        triggerAutoSave();
      }
    } catch (error) {
      console.error("Group removal handling failed:", error);
      setActionStatus("error");
    }
  });
}

// Track when data last arrived from Firefox Sync, so the popup can show
// whether cross-device sync is actually delivering.
browser.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== 'sync') return;
  try {
    const { device_id } = await browser.storage.local.get('device_id');
    const ownPrefix = deviceKeyFor(device_id || '');
    if (Object.keys(changes).some(k => !k.startsWith(ownPrefix))) {
      await recordRemoteChange();
    }
  } catch (error) {
    console.error("Sync-health tracking failed:", error);
  }
});

// Listen for messages from the popup.
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "syncGroups" && message.groups) {
    syncGroupsFromRemote(message.groups, { mirror: !!message.mirror })
      .then(() => sendResponse({ status: "success" }))
      .catch((err) => {
        console.error("Sync failed:", err);
        sendResponse({ status: "error", message: err.toString() });
      });
    return true; // Required for async sendResponse.
  }
  if (message.type === "forceSync") {
    saveStateToCloud()
      .then((count) => {
        if (typeof count === 'number') {
          sendResponse({ status: "success", count });
        } else {
          sendResponse({ status: "error", message: "Sync failed." });
        }
      })
      .catch((err) => {
        console.error("Force sync failed:", err);
        sendResponse({ status: "error", message: err.toString() });
      });
    return true; // Required for async sendResponse.
  }
  if (message.type === "saveSnapshot") {
    saveNamedSnapshot(message.name)
      .then((result) => sendResponse({ status: "success", ...result }))
      .catch((err) => {
        console.error("Snapshot save failed:", err);
        sendResponse({ status: "error", message: err.message });
      });
    return true; // Required for async sendResponse.
  }
  if (message.type === "deleteClosedGroup") {
    deleteClosedGroup(message.recordKey, message.gid)
      .then(() => sendResponse({ status: "success" }))
      .catch((err) => {
        console.error("Closed-group delete failed:", err);
        sendResponse({ status: "error", message: err.message });
      });
    return true; // Required for async sendResponse.
  }
  if (message.type === "waitForAutoSave") {
    lastAutoSave
      .then((count) => {
        if (typeof count === 'number') {
          sendResponse({ status: "success", count });
        } else {
          sendResponse({ status: "error", message: "Auto-sync pending." });
        }
      })
      .catch((err) => {
        console.error("Auto-save check failed:", err);
        sendResponse({ status: "error", message: err.toString() });
      });
    return true; // Required for async sendResponse.
  }
});

// Initial save on load goes through the debounce rather than running
// immediately: at browser launch, onStartup fires after module evaluation and
// swaps in the reconciliation gate — an immediate save here would race past
// it and push the still-restoring (partial) session state.
setActionStatus("pending");
triggerAutoSave();
