/**
 * ChatGPT Bookmarker — Popup Script
 *
 * Controls the extension popup UI:
 *   - Displays total bookmark count across all conversations
 *   - Clear all bookmarks with confirmation
 */
(() => {
    'use strict';

    const STORAGE_KEY = 'cgb_bookmarks';

    /**
     * Count total bookmarks across all conversations.
     * Supports both old format (arrays) and new format ({ title, items }).
     * @param {object} allBookmarks - The full bookmarks object
     * @returns {number}
     */
    const countTotal = (allBookmarks) => {
        return Object.values(allBookmarks).reduce((sum, entry) => {
            if (Array.isArray(entry)) return sum + entry.length;
            if (entry?.items && Array.isArray(entry.items)) return sum + entry.items.length;
            return sum;
        }, 0);
    };

    /**
     * Load and display the bookmark count.
     */
    const loadCount = async () => {
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const allBookmarks = result[STORAGE_KEY] || {};
            const total = countTotal(allBookmarks);
            document.getElementById('total-count').textContent = total;
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Popup load error:', err);
            document.getElementById('total-count').textContent = '—';
        }
    };

    /**
     * Clear all bookmarks with confirmation.
     */
    const clearAll = async () => {
        const confirmed = confirm(
            'Are you sure you want to delete ALL bookmarks across all conversations? This cannot be undone.'
        );
        if (!confirmed) return;

        try {
            await chrome.storage.local.set({ [STORAGE_KEY]: {} });
            document.getElementById('total-count').textContent = '0';
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Clear error:', err);
            alert('Failed to clear bookmarks.');
        }
    };

    // --- Event Listeners ---
    document.getElementById('clear-btn')?.addEventListener('click', clearAll);

    // --- Init ---
    loadCount();

    // Update count if storage changes while popup is open
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[STORAGE_KEY]) {
            loadCount();
        }
    });
})();
