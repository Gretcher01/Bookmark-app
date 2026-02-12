/**
 * ChatGPT Bookmarker — Popup Script
 *
 * Controls the extension popup UI:
 *   - Displays total bookmark count across all conversations
 *   - Export all bookmarks as JSON file
 *   - Clear all bookmarks with confirmation
 */
(() => {
    'use strict';

    const STORAGE_KEY = 'cgb_bookmarks';

    /**
     * Count total bookmarks across all conversations.
     * @param {object} allBookmarks - The full bookmarks object
     * @returns {number}
     */
    const countTotal = (allBookmarks) => {
        return Object.values(allBookmarks).reduce(
            (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
            0
        );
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
     * Export all bookmarks as a JSON file download.
     */
    const exportAll = async () => {
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const allBookmarks = result[STORAGE_KEY] || {};

            if (countTotal(allBookmarks) === 0) {
                alert('No bookmarks to export.');
                return;
            }

            const blob = new Blob([JSON.stringify(allBookmarks, null, 2)], {
                type: 'application/json',
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `chatgpt-bookmarks-${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Export error:', err);
            alert('Failed to export bookmarks.');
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
    document.getElementById('export-btn')?.addEventListener('click', exportAll);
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
