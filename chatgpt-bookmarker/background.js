/**
 * ChatGPT Bookmarker — Background Service Worker
 *
 * Responsibilities:
 *   1. Update the extension badge with the current bookmark count
 *   2. Respond to storage changes in real-time
 *
 * This file is intentionally minimal. All DOM logic lives in content.js.
 */

/**
 * Update the badge text to reflect the total number of bookmarks.
 * Called on extension install/startup and whenever storage changes.
 */
const updateBadge = async () => {
  try {
    const result = await chrome.storage.local.get('cgb_bookmarks');
    const bookmarks = result.cgb_bookmarks || {};

    // Count total bookmarks across all conversations
    const total = Object.values(bookmarks).reduce(
      (sum, convBookmarks) => sum + (Array.isArray(convBookmarks) ? convBookmarks.length : 0),
      0
    );

    await chrome.action.setBadgeText({ text: total > 0 ? String(total) : '' });
    await chrome.action.setBadgeBackgroundColor({ color: '#F59E0B' }); // Amber
  } catch (err) {
    console.error('[ChatGPT Bookmarker] Badge update error:', err);
  }
};

// --- Lifecycle Events ---

// Update badge when extension is installed or updated
chrome.runtime.onInstalled.addListener(updateBadge);

// Update badge when service worker starts
chrome.runtime.onStartup.addListener(updateBadge);

// Update badge whenever storage changes
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.cgb_bookmarks) {
    updateBadge();
  }
});
