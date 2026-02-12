/**
 * ChatGPT Bookmarker — Content Script
 *
 * This is the main content script injected into ChatGPT pages.
 * Wrapped in an IIFE to avoid any global scope pollution.
 *
 * Sections:
 *   1. Constants & State
 *   2. Utility Helpers
 *   3. Storage Layer
 *   4. Bookmark Button Injection
 *   5. Targeted MutationObserver
 *   6. Floating Side Panel
 *   7. Scroll & Highlight
 *   8. SPA Navigation Handling
 *   9. Initialization
 */
(() => {
    'use strict';

    // =============================================================
    // 1. CONSTANTS & STATE
    // =============================================================

    /** Prefix for all extension-related DOM attributes and storage keys */
    const PREFIX = 'cgb';

    /** Storage key for all bookmarks */
    const STORAGE_KEY = `${PREFIX}_bookmarks`;

    /** Data attribute to mark messages that already have a bookmark button */
    const INJECTED_ATTR = `data-${PREFIX}-injected`;

    /** Data attribute for fallback IDs on messages without data-message-id */
    const FALLBACK_ID_ATTR = `data-${PREFIX}-id`;

    /** Debounce delay for MutationObserver callback (ms) */
    const OBSERVER_DEBOUNCE_MS = 100;

    /** Max preview length for bookmark text */
    const PREVIEW_MAX_LENGTH = 60;

    /** Current bookmarks for active conversation: Map<id, BookmarkObject> */
    let currentBookmarks = new Map();

    /** Reference to the active MutationObserver (for disconnect on navigation) */
    let activeObserver = null;

    /** Reference to the debounce timer */
    let debounceTimer = null;

    /** Accumulated nodes from mutations waiting to be processed (prevents lost mutations during debounce) */
    let pendingNodes = new Set();

    /** Current conversation ID (extracted from URL) */
    let currentConversationId = null;

    /** Panel DOM element reference */
    let panelEl = null;

    /** Toggle button DOM element reference */
    let toggleBtnEl = null;

    // =============================================================
    // 2. UTILITY HELPERS
    // =============================================================

    /**
     * Generate a deterministic ID for a message element that lacks data-message-id.
     * Uses a simple hash of the text content + its position in the DOM.
     * @param {HTMLElement} el - The message element
     * @returns {string} A deterministic unique ID
     */
    const generateFallbackId = (el) => {
        const text = el.textContent?.trim().slice(0, 200) || '';
        const siblings = el.parentElement
            ? Array.from(el.parentElement.children).indexOf(el)
            : 0;

        // Simple djb2 hash
        let hash = 5381;
        const input = `${text}::${siblings}`;
        for (let i = 0; i < input.length; i++) {
            hash = ((hash << 5) + hash + input.charCodeAt(i)) & 0xffffffff;
        }
        return `${PREFIX}-${Math.abs(hash).toString(36)}`;
    };

    /**
     * Get the unique ID for a message element.
     * Uses data-message-id if available, otherwise generates and assigns a fallback.
     * @param {HTMLElement} el - The message element
     * @returns {string} The message ID
     */
    const getMessageId = (el) => {
        const nativeId = el.getAttribute('data-message-id');
        if (nativeId) return nativeId;

        let fallbackId = el.getAttribute(FALLBACK_ID_ATTR);
        if (!fallbackId) {
            fallbackId = generateFallbackId(el);
            el.setAttribute(FALLBACK_ID_ATTR, fallbackId);
        }
        return fallbackId;
    };

    /**
     * Extract the current conversation ID from the URL.
     * ChatGPT URLs: /c/<uuid> or /g/<uuid> or /chat/<uuid>
     * @returns {string|null}
     */
    const getConversationId = () => {
        const match = window.location.pathname.match(/\/(?:c|g|chat)\/([a-f0-9-]+)/i);
        return match?.[1] || '_default';
    };

    /**
     * Get a short text preview of a message element.
     * @param {HTMLElement} el - The message element
     * @returns {string}
     */
    const getPreview = (el) => {
        const text = el.textContent?.trim() || '(empty message)';
        return text.length > PREVIEW_MAX_LENGTH
            ? text.slice(0, PREVIEW_MAX_LENGTH) + '…'
            : text;
    };

    /**
     * Format a timestamp into a readable string.
     * @param {number} ts - Unix timestamp in ms
     * @returns {string}
     */
    const formatTime = (ts) => {
        try {
            return new Date(ts).toLocaleString(undefined, {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            });
        } catch {
            return '';
        }
    };

    /**
     * Find a message element by its ID (native or fallback).
     * @param {string} id - The message ID
     * @returns {HTMLElement|null}
     */
    const findMessageById = (id) => {
        return (
            document.querySelector(`[data-message-id="${id}"]`) ||
            document.querySelector(`[${FALLBACK_ID_ATTR}="${id}"]`)
        );
    };

    // =============================================================
    // 3. STORAGE LAYER
    // =============================================================

    /**
     * Load bookmarks for the current conversation from chrome.storage.local.
     * @returns {Promise<Map<string, object>>}
     */
    const loadBookmarks = async () => {
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const allBookmarks = result[STORAGE_KEY] || {};
            const convBookmarks = allBookmarks[currentConversationId] || [];
            currentBookmarks = new Map(convBookmarks.map((b) => [b.id, b]));
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Load error:', err);
            currentBookmarks = new Map();
        }
        return currentBookmarks;
    };

    /**
     * Save current conversation's bookmarks to chrome.storage.local.
     * Merges into the global bookmarks object to preserve other conversations.
     */
    const saveBookmarks = async () => {
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const allBookmarks = result[STORAGE_KEY] || {};
            allBookmarks[currentConversationId] = Array.from(currentBookmarks.values());
            await chrome.storage.local.set({ [STORAGE_KEY]: allBookmarks });
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Save error:', err);
        }
    };

    /**
     * Add a bookmark. Returns false if duplicate.
     * @param {string} id
     * @param {string} preview
     * @returns {Promise<boolean>}
     */
    const addBookmark = async (id, preview) => {
        if (currentBookmarks.has(id)) return false; // Duplicate protection

        currentBookmarks.set(id, {
            id,
            preview,
            timestamp: Date.now(),
        });
        await saveBookmarks();
        return true;
    };

    /**
     * Remove a bookmark by ID.
     * @param {string} id
     */
    const removeBookmark = async (id) => {
        currentBookmarks.delete(id);
        await saveBookmarks();
    };

    // =============================================================
    // 4. BOOKMARK BUTTON INJECTION
    // =============================================================

    /**
     * Create a bookmark star button for a message element.
     * @param {HTMLElement} messageEl - The message element
     */
    const injectBookmarkButton = (messageEl) => {
        // Skip if already injected
        if (messageEl.hasAttribute(INJECTED_ATTR)) return;

        const id = getMessageId(messageEl);

        // Create button
        const btn = document.createElement('button');
        btn.className = 'cgb-bookmark-btn';
        btn.title = 'Bookmark this message';
        btn.setAttribute('aria-label', 'Bookmark this message');
        btn.textContent = '☆';

        // If already bookmarked, show filled star
        if (currentBookmarks.has(id)) {
            btn.textContent = '★';
            btn.classList.add('cgb-bookmarked');
        }

        // Click handler
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            e.preventDefault();

            if (currentBookmarks.has(id)) {
                // Already bookmarked — remove it
                await removeBookmark(id);
                btn.textContent = '☆';
                btn.classList.remove('cgb-bookmarked');
                btn.title = 'Bookmark this message';
                renderPanelList();
            } else {
                // Add bookmark
                const preview = getPreview(messageEl);
                const added = await addBookmark(id, preview);
                if (added) {
                    btn.textContent = '★';
                    btn.classList.add('cgb-bookmarked', 'cgb-just-bookmarked');
                    btn.title = 'Remove bookmark';
                    // Remove animation class after it plays
                    setTimeout(() => btn.classList.remove('cgb-just-bookmarked'), 400);
                    renderPanelList();
                }
            }
        });

        // Ensure the message container has relative positioning
        const computedPosition = window.getComputedStyle(messageEl).position;
        if (computedPosition === 'static') {
            messageEl.style.position = 'relative';
        }

        messageEl.setAttribute(INJECTED_ATTR, 'true');
        messageEl.appendChild(btn);
    };

    /**
     * Process a single DOM node: check if it's a message or contains messages.
     * This is the core of the targeted MutationObserver strategy.
     * @param {Node} node - A DOM node from MutationRecord.addedNodes
     */
    const processNode = (node) => {
        // Only process Element nodes
        if (node.nodeType !== Node.ELEMENT_NODE) return;

        // Check if the node itself is a message element
        if (node.hasAttribute?.('data-message-id') || node.hasAttribute?.(FALLBACK_ID_ATTR)) {
            injectBookmarkButton(node);
        }

        // Check descendants within this node only (NOT full document scan)
        const messageEls = node.querySelectorAll?.('[data-message-id]');
        messageEls?.forEach((el) => injectBookmarkButton(el));
    };

    /**
     * Do an initial scan of all existing messages on the page.
     * Called once during initialization and on SPA navigation.
     * This is the ONLY time we scan the full document.
     */
    const initialScan = () => {
        const messageEls = document.querySelectorAll('[data-message-id]');
        messageEls.forEach((el) => injectBookmarkButton(el));
    };

    // =============================================================
    // 5. TARGETED MUTATION OBSERVER
    // =============================================================

    /**
     * Start observing the DOM for new message elements.
     * Uses a debounced callback that only processes addedNodes,
     * never rescanning the full document.
     */
    const startObserver = () => {
        // Disconnect any existing observer
        stopObserver();

        const callback = (mutations) => {
            // Accumulate all added nodes across debounce cycles
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        pendingNodes.add(node);
                    }
                }
            }

            // Debounce: process accumulated nodes in one batch
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                const batch = Array.from(pendingNodes);
                pendingNodes.clear();
                for (const node of batch) {
                    processNode(node);
                }
            }, OBSERVER_DEBOUNCE_MS);
        };

        activeObserver = new MutationObserver(callback);

        // Observe the main content area (narrow scope when possible)
        const target = document.querySelector('main') || document.body;
        activeObserver.observe(target, {
            childList: true,
            subtree: true,
        });
    };

    /**
     * Disconnect the active MutationObserver and clear timers.
     * Called on SPA navigation to prevent memory leaks.
     */
    const stopObserver = () => {
        if (activeObserver) {
            activeObserver.disconnect();
            activeObserver = null;
        }
        clearTimeout(debounceTimer);
        debounceTimer = null;
    };

    // =============================================================
    // 6. FLOATING SIDE PANEL
    // =============================================================

    /**
     * Create the floating side panel and toggle button.
     * Called once during initialization.
     */
    const createPanel = () => {
        // Avoid duplicates
        if (document.getElementById('cgb-panel')) return;

        // --- Panel ---
        panelEl = document.createElement('div');
        panelEl.id = 'cgb-panel';
        panelEl.className = 'cgb-panel';

        panelEl.innerHTML = `
      <div class="cgb-panel-header">
        <span class="cgb-panel-title">
          <span class="cgb-panel-title-icon">⭐</span>
          Bookmarks
          <span class="cgb-panel-count" id="cgb-count">0</span>
        </span>
        <button class="cgb-panel-close" id="cgb-panel-close" title="Close panel" aria-label="Close bookmark panel">✕</button>
      </div>
      <div class="cgb-search-wrap">
        <input type="text" class="cgb-search" id="cgb-search" placeholder="Search bookmarks…" autocomplete="off" />
      </div>
      <div class="cgb-panel-list" id="cgb-list"></div>
      <div class="cgb-panel-footer">
        <span id="cgb-footer-text">ChatGPT Bookmarker</span>
        <button class="cgb-panel-footer-btn" id="cgb-export-btn" title="Export bookmarks as JSON">📥 Export</button>
      </div>
    `;

        document.body.appendChild(panelEl);

        // --- Toggle Button ---
        toggleBtnEl = document.createElement('button');
        toggleBtnEl.id = 'cgb-toggle';
        toggleBtnEl.className = 'cgb-toggle-btn';
        toggleBtnEl.title = 'Open Bookmarks';
        toggleBtnEl.setAttribute('aria-label', 'Toggle bookmark panel');
        toggleBtnEl.textContent = '⭐';
        document.body.appendChild(toggleBtnEl);

        // --- Event Listeners ---

        // Toggle panel
        toggleBtnEl.addEventListener('click', () => togglePanel(true));

        // Close panel
        document.getElementById('cgb-panel-close')?.addEventListener('click', () => togglePanel(false));

        // Search
        document.getElementById('cgb-search')?.addEventListener('input', (e) => {
            renderPanelList(e.target.value.trim().toLowerCase());
        });

        // Export
        document.getElementById('cgb-export-btn')?.addEventListener('click', exportBookmarks);

        // Render initial list
        renderPanelList();
    };

    /**
     * Toggle the panel open or closed.
     * @param {boolean} open
     */
    const togglePanel = (open) => {
        panelEl?.classList.toggle('cgb-panel-open', open);
        toggleBtnEl?.classList.toggle('cgb-toggle-hidden', open);

        if (open) {
            renderPanelList();
            document.getElementById('cgb-search')?.focus();
        }
    };

    /**
     * Render the bookmark list inside the panel.
     * @param {string} [filter=''] - Optional search filter
     */
    const renderPanelList = (filter = '') => {
        const listEl = document.getElementById('cgb-list');
        const countEl = document.getElementById('cgb-count');
        if (!listEl) return;

        // Get current search filter if not provided
        if (!filter) {
            const searchEl = document.getElementById('cgb-search');
            filter = searchEl?.value?.trim().toLowerCase() || '';
        }

        // Filter bookmarks
        let bookmarks = Array.from(currentBookmarks.values());
        if (filter) {
            bookmarks = bookmarks.filter((b) =>
                b.preview.toLowerCase().includes(filter)
            );
        }

        // Sort by timestamp (newest first)
        bookmarks.sort((a, b) => b.timestamp - a.timestamp);

        // Update count
        if (countEl) countEl.textContent = currentBookmarks.size;

        // Empty state
        if (bookmarks.length === 0) {
            listEl.innerHTML = `
        <div class="cgb-panel-empty">
          <span class="cgb-panel-empty-icon">📑</span>
          <span>${filter ? 'No bookmarks match your search' : 'No bookmarks yet'}</span>
          <span style="font-size: 11px; opacity: 0.7;">Click ☆ on any message to bookmark it</span>
        </div>
      `;
            return;
        }

        // Build list
        listEl.innerHTML = '';
        for (const bookmark of bookmarks) {
            const item = document.createElement('div');
            item.className = 'cgb-bookmark-item';
            item.setAttribute('role', 'button');
            item.setAttribute('tabindex', '0');
            item.setAttribute('aria-label', `Scroll to: ${bookmark.preview}`);

            item.innerHTML = `
        <div class="cgb-bookmark-content">
          <div class="cgb-bookmark-preview">${escapeHtml(bookmark.preview)}</div>
          <div class="cgb-bookmark-time">${formatTime(bookmark.timestamp)}</div>
        </div>
        <button class="cgb-bookmark-delete" title="Remove bookmark" aria-label="Remove bookmark">✕</button>
      `;

            // Click to scroll
            item.addEventListener('click', (e) => {
                if (e.target.closest('.cgb-bookmark-delete')) return;
                scrollToMessage(bookmark.id);
            });

            // Keyboard support
            item.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    scrollToMessage(bookmark.id);
                }
            });

            // Delete button
            const deleteBtn = item.querySelector('.cgb-bookmark-delete');
            deleteBtn?.addEventListener('click', async (e) => {
                e.stopPropagation();
                await removeBookmark(bookmark.id);

                // Reset the star button on the message
                const messageEl = findMessageById(bookmark.id);
                if (messageEl) {
                    const starBtn = messageEl.querySelector('.cgb-bookmark-btn');
                    if (starBtn) {
                        starBtn.textContent = '☆';
                        starBtn.classList.remove('cgb-bookmarked');
                        starBtn.title = 'Bookmark this message';
                    }
                }

                renderPanelList();
            });

            listEl.appendChild(item);
        }
    };

    /**
     * Escape HTML special characters to prevent XSS in previews.
     * @param {string} str
     * @returns {string}
     */
    const escapeHtml = (str) => {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    };

    /**
     * Export all bookmarks (all conversations) as a JSON file download.
     */
    const exportBookmarks = async () => {
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const allBookmarks = result[STORAGE_KEY] || {};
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
        }
    };

    // =============================================================
    // 7. SCROLL & HIGHLIGHT
    // =============================================================

    /**
     * Scroll to a bookmarked message and briefly highlight it.
     * @param {string} id - The message ID
     */
    const scrollToMessage = (id) => {
        const el = findMessageById(id);
        if (!el) {
            console.warn(`[ChatGPT Bookmarker] Message not found: ${id}`);
            return;
        }

        // Smooth scroll into view
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });

        // Add highlight animation
        el.classList.add('cgb-highlight');
        el.addEventListener(
            'animationend',
            () => el.classList.remove('cgb-highlight'),
            { once: true }
        );
    };

    // =============================================================
    // 8. SPA NAVIGATION HANDLING
    // =============================================================

    /**
     * Handle SPA navigation (ChatGPT is a SPA — URL changes without reload).
     * Detects URL changes via pushState/replaceState override + popstate.
     */
    const setupNavigationListener = () => {
        let lastUrl = window.location.href;

        const handleNavigation = () => {
            const newUrl = window.location.href;
            if (newUrl === lastUrl) return;
            lastUrl = newUrl;

            // Re-initialize for the new conversation
            reinitialize();
        };

        // Override pushState and replaceState to detect SPA navigation
        const wrapHistoryMethod = (method) => {
            const original = history[method];
            history[method] = function (...args) {
                const result = original.apply(this, args);
                handleNavigation();
                return result;
            };
        };

        wrapHistoryMethod('pushState');
        wrapHistoryMethod('replaceState');

        // Also listen for back/forward navigation
        window.addEventListener('popstate', handleNavigation);
    };

    /**
     * Re-initialize the extension for a new conversation.
     * Disconnects old observer, loads new bookmarks, rescans DOM.
     */
    const reinitialize = async () => {
        // Stop observing old conversation
        stopObserver();

        // Update conversation ID
        currentConversationId = getConversationId();

        // Clean up injected attributes from old conversation
        document.querySelectorAll(`[${INJECTED_ATTR}]`).forEach((el) => {
            el.removeAttribute(INJECTED_ATTR);
            el.querySelector('.cgb-bookmark-btn')?.remove();
        });

        // Load bookmarks for new conversation
        await loadBookmarks();

        // Re-scan and re-inject
        // Small delay to let ChatGPT render the new conversation
        setTimeout(() => {
            initialScan();
            startObserver();
            renderPanelList();
        }, 300);
    };

    // =============================================================
    // 9. INITIALIZATION
    // =============================================================

    /**
     * Main initialization function.
     * Called when the content script first loads.
     */
    const init = async () => {
        // Set current conversation
        currentConversationId = getConversationId();

        // Load bookmarks from storage
        await loadBookmarks();

        // Create the floating panel
        createPanel();

        // Initial scan of existing messages
        initialScan();

        // Start observing for new messages
        startObserver();

        // Set up SPA navigation handling
        setupNavigationListener();

        // Listen for storage changes from other tabs
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes[STORAGE_KEY]) {
                // Reload bookmarks if changed externally
                loadBookmarks().then(() => {
                    renderPanelList();
                    // Update button states
                    document.querySelectorAll(`[${INJECTED_ATTR}]`).forEach((el) => {
                        const id = getMessageId(el);
                        const btn = el.querySelector('.cgb-bookmark-btn');
                        if (!btn) return;
                        if (currentBookmarks.has(id)) {
                            btn.textContent = '★';
                            btn.classList.add('cgb-bookmarked');
                        } else {
                            btn.textContent = '☆';
                            btn.classList.remove('cgb-bookmarked');
                        }
                    });
                });
            }
        });

        console.log('[ChatGPT Bookmarker] Initialized ✓');
    };

    // --- Start the extension ---
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
