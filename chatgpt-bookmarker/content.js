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

    /** Scroll offset in px to clear ChatGPT's sticky header */
    const SCROLL_TOP_OFFSET_PX = 80;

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

    /** Cache of conversation titles: Map<convId, string> */
    let conversationTitles = new Map();

    /** Cached copy of all bookmarks across conversations (for panel rendering) */
    let allBookmarksCache = {};

    /** Set of conversation IDs whose folder is collapsed in the panel (in-memory only) */
    let collapsedConversations = new Set();

    /**
     * Check if the extension context is still valid.
     * After a reload/update, the old content script's chrome.* APIs are invalidated.
     * @returns {boolean}
     */
    const isContextValid = () => {
        try {
            return !!chrome.runtime?.id;
        } catch {
            return false;
        }
    };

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
        const match = window.location.pathname.match(/\/(?:c|g|chat|gpt|gpts)\/([a-f0-9-]+)/i);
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

    /**
     * Get a human-readable title for the current conversation.
     * Tries to extract from ChatGPT's sidebar nav; falls back to truncated ID.
     * @param {string} [convId] - Conversation ID (defaults to current)
     * @returns {string}
     */
    const getConversationTitle = (convId) => {
        const id = convId || currentConversationId;

        // Return cached title if available
        if (conversationTitles.has(id)) return conversationTitles.get(id);

        if (id === currentConversationId) {
            // Priority 1: h1 heading inside the main chat view (most reliable)
            const h1 = document.querySelector('main h1');
            if (h1) {
                const h1Text = h1.textContent?.trim();
                if (h1Text && h1Text.length > 0) {
                    conversationTitles.set(id, h1Text);
                    return h1Text;
                }
            }

            // Priority 2: Sidebar active conversation nav link
            try {
                const navLink = document.querySelector(
                    `nav a[href*="${id}"]`
                );
                if (navLink) {
                    const navText = navLink.textContent?.trim();
                    if (navText && navText.length > 0) {
                        conversationTitles.set(id, navText);
                        return navText;
                    }
                }
            } catch {
                // Defensive: malformed id in selector
            }
        }

        // Fallback
        if (id === '_default') return 'New Chat';
        return 'Untitled Chat';
    };

    // =============================================================
    // 3. STORAGE LAYER
    // =============================================================

    /**
     * Migrate a single conversation entry from old format (array) to new format ({ title, items }).
     * @param {string} convId
     * @param {*} entry - The stored entry (array or object)
     * @returns {{ title: string, items: Array, migrated: boolean }}
     */
    const migrateEntry = (convId, entry) => {
        if (Array.isArray(entry)) {
            return { title: getConversationTitle(convId), customTitle: null, items: entry, migrated: true };
        }
        if (entry && Array.isArray(entry.items)) {
            return {
                title: entry.title || getConversationTitle(convId),
                customTitle: entry.customTitle || null,
                items: entry.items,
                migrated: false,
            };
        }
        return { title: getConversationTitle(convId), customTitle: null, items: [], migrated: false };
    };

    /**
     * Load bookmarks for the current conversation from chrome.storage.local.
     * Handles migration from old array format to new { title, items } format.
     * @returns {Promise<Map<string, object>>}
     */
    const loadBookmarks = async () => {
        if (!isContextValid()) return currentBookmarks;
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const allBookmarks = result[STORAGE_KEY] || {};

            // Migrate if needed
            const entry = allBookmarks[currentConversationId];
            const { title, customTitle, items, migrated } = migrateEntry(currentConversationId, entry);
            currentBookmarks = new Map(items.map((b) => [b.id, b]));

            if (migrated) {
                allBookmarks[currentConversationId] = { title, customTitle, items };
                await chrome.storage.local.set({ [STORAGE_KEY]: allBookmarks });
            }
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Load error:', err);
            currentBookmarks = new Map();
        }
        return currentBookmarks;
    };

    /**
     * Save current conversation's bookmarks to chrome.storage.local.
     * Uses new { title, items } format.
     */
    const saveBookmarks = async () => {
        if (!isContextValid()) return;
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const allBookmarks = result[STORAGE_KEY] || {};
            const existing = allBookmarks[currentConversationId];
            allBookmarks[currentConversationId] = {
                title: existing?.title || getConversationTitle(currentConversationId),
                customTitle: existing?.customTitle || null,
                items: Array.from(currentBookmarks.values()),
            };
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
            customTitle: null,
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

    /**
     * Rename a bookmark (set customTitle).
     * @param {string} id
     * @param {string} newTitle - Empty string clears customTitle
     */
    const renameBookmark = async (id, newTitle) => {
        const bookmark = currentBookmarks.get(id);
        if (!bookmark) return;
        bookmark.customTitle = newTitle?.trim() || null;
        await saveBookmarks();
    };

    /**
     * Rename a conversation folder (set customTitle on folder object).
     * @param {string} convId - Conversation ID
     * @param {string} newTitle - Empty string clears customTitle
     */
    const renameFolderTitle = async (convId, newTitle) => {
        if (!isContextValid()) return;
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const all = result[STORAGE_KEY] || {};
            const entry = all[convId];
            if (!entry) return;
            entry.customTitle = newTitle?.trim() || null;
            await chrome.storage.local.set({ [STORAGE_KEY]: all });
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Folder rename error:', err);
        }
    };

    /**
     * Load ALL bookmarks across all conversations from storage.
     * Handles migration from old array format.
     * @returns {Promise<object>} - { [convId]: { title, items } }
     */
    const loadAllBookmarks = async () => {
        if (!isContextValid()) return allBookmarksCache;
        try {
            const result = await chrome.storage.local.get(STORAGE_KEY);
            const raw = result[STORAGE_KEY] || {};
            let needsWrite = false;

            for (const convId of Object.keys(raw)) {
                const { title, customTitle, items, migrated } = migrateEntry(convId, raw[convId]);
                raw[convId] = { title, customTitle, items };
                if (migrated) needsWrite = true;
            }

            if (needsWrite) {
                await chrome.storage.local.set({ [STORAGE_KEY]: raw });
            }

            allBookmarksCache = raw;
        } catch (err) {
            console.error('[ChatGPT Bookmarker] Load all error:', err);
            allBookmarksCache = {};
        }
        return allBookmarksCache;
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
     * Render the bookmark list inside the panel with collapsible folder-style grouping.
     * Current conversation expanded by default, others collapsed.
     * @param {string} [filter=''] - Optional search filter
     */
    const renderPanelList = async (filter = '') => {
        const listEl = document.getElementById('cgb-list');
        const countEl = document.getElementById('cgb-count');
        if (!listEl) return;

        if (!filter) {
            const searchEl = document.getElementById('cgb-search');
            filter = searchEl?.value?.trim().toLowerCase() || '';
        }

        await loadAllBookmarks();

        // Count total + build ordered conv list
        let totalCount = 0;
        const convIds = Object.keys(allBookmarksCache);
        for (const convId of convIds) {
            totalCount += (allBookmarksCache[convId]?.items || []).length;
        }
        if (countEl) countEl.textContent = totalCount;

        convIds.sort((a, b) => {
            if (a === currentConversationId) return -1;
            if (b === currentConversationId) return 1;
            return (allBookmarksCache[a]?.title || '').localeCompare(allBookmarksCache[b]?.title || '');
        });

        // Filter + group
        const grouped = {};
        let matchCount = 0;
        for (const convId of convIds) {
            const entry = allBookmarksCache[convId];
            let items = entry?.items || [];
            if (filter) {
                items = items.filter((b) => {
                    const ct = (b.customTitle || '').toLowerCase();
                    const pv = (b.preview || '').toLowerCase();
                    return ct.includes(filter) || pv.includes(filter);
                });
            }
            if (items.length > 0) {
                items.sort((a, b) => b.timestamp - a.timestamp);
                const folderTitle = entry?.title || getConversationTitle(convId);
                const folderCustomTitle = entry?.customTitle || null;
                grouped[convId] = { title: folderTitle, customTitle: folderCustomTitle, items };
                matchCount += items.length;
            }
        }

        if (matchCount === 0) {
            listEl.innerHTML = `
            <div class="cgb-panel-empty">
              <span class="cgb-panel-empty-icon">📑</span>
              <span>${filter ? 'No bookmarks match your search' : 'No bookmarks yet'}</span>
              <span style="font-size: 11px; opacity: 0.7;">Click ☆ on any message to bookmark it</span>
            </div>`;
            return;
        }

        const fragment = document.createDocumentFragment();

        for (const convId of Object.keys(grouped)) {
            const { title, customTitle: folderCustomTitle, items } = grouped[convId];
            const isCurrent = convId === currentConversationId;
            const folderDisplayTitle = folderCustomTitle || title;

            // Non-current convs start collapsed if not yet toggled
            if (!isCurrent && !collapsedConversations.has(convId) && !collapsedConversations._initialized?.has(convId)) {
                collapsedConversations.add(convId);
            }
            const collapsed = collapsedConversations.has(convId);

            const groupEl = document.createElement('div');
            groupEl.className = 'cgb-conv-group';

            // --- Folder header ---
            const headerEl = document.createElement('div');
            headerEl.className = `cgb-conv-header${isCurrent ? ' cgb-conv-current' : ''}`;
            headerEl.setAttribute('role', 'button');
            headerEl.setAttribute('tabindex', '0');
            headerEl.innerHTML = `
              <span class="cgb-conv-header-left">
                <span class="cgb-conv-chevron">${collapsed ? '▸' : '▾'}</span>
                <span class="cgb-conv-folder-icon">📁</span>
                <span class="cgb-conv-header-title">${escapeHtml(folderDisplayTitle)}${isCurrent ? ' <span class="cgb-conv-badge">current</span>' : ''}</span>
              </span>
              <span class="cgb-conv-header-right">
                <button class="cgb-folder-edit-btn" title="Rename folder" aria-label="Rename folder">✏️</button>
                <span class="cgb-conv-header-count">${items.length}</span>
              </span>`;

            // --- Folder rename handler ---
            const folderEditBtn = headerEl.querySelector('.cgb-folder-edit-btn');
            folderEditBtn?.addEventListener('click', (e) => {
                e.stopPropagation();
                const titleEl = headerEl.querySelector('.cgb-conv-header-title');
                if (!titleEl) return;

                const input = document.createElement('input');
                input.type = 'text';
                input.className = 'cgb-folder-rename-input';
                input.value = folderCustomTitle || title;
                input.setAttribute('aria-label', 'Rename folder');

                titleEl.style.display = 'none';
                folderEditBtn.style.display = 'none';
                headerEl.querySelector('.cgb-conv-header-left').appendChild(input);
                input.focus();
                input.select();

                const finishFolderRename = async (save) => {
                    if (save) {
                        const newName = input.value.trim();
                        if (newName && newName !== title) {
                            await renameFolderTitle(convId, newName);
                        } else {
                            await renameFolderTitle(convId, '');
                        }
                    }
                    renderPanelList();
                };

                input.addEventListener('keydown', (ev) => {
                    ev.stopPropagation();
                    if (ev.key === 'Enter') { ev.preventDefault(); finishFolderRename(true); }
                    if (ev.key === 'Escape') { ev.preventDefault(); finishFolderRename(false); }
                });
                input.addEventListener('blur', () => finishFolderRename(true));
                input.addEventListener('click', (ev) => ev.stopPropagation());
            });

            // --- Items container ---
            const itemsContainer = document.createElement('div');
            itemsContainer.className = 'cgb-conv-items';
            if (collapsed) itemsContainer.style.display = 'none';

            // Build items only if expanded (lazy render for perf)
            if (!collapsed) {
                for (const bookmark of items) {
                    itemsContainer.appendChild(createBookmarkItem(bookmark, convId, isCurrent));
                }
            }

            // O(1) toggle — no full re-render
            headerEl.addEventListener('click', () => {
                const isNowCollapsed = collapsedConversations.has(convId);
                if (isNowCollapsed) {
                    collapsedConversations.delete(convId);
                    itemsContainer.style.display = '';
                    headerEl.querySelector('.cgb-conv-chevron').textContent = '▾';
                    if (itemsContainer.children.length === 0) {
                        for (const bookmark of items) {
                            itemsContainer.appendChild(createBookmarkItem(bookmark, convId, isCurrent));
                        }
                    }
                } else {
                    collapsedConversations.add(convId);
                    itemsContainer.style.display = 'none';
                    headerEl.querySelector('.cgb-conv-chevron').textContent = '▸';
                }
            });

            headerEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); headerEl.click(); }
            });

            groupEl.appendChild(headerEl);
            groupEl.appendChild(itemsContainer);
            fragment.appendChild(groupEl);
        }

        listEl.innerHTML = '';
        listEl.appendChild(fragment);
    };

    /**
     * Create a single bookmark item DOM element with rename + delete support.
     * @param {object} bookmark
     * @param {string} convId
     * @param {boolean} isCurrent
     * @returns {HTMLElement}
     */
    const createBookmarkItem = (bookmark, convId, isCurrent) => {
        const displayTitle = bookmark.customTitle || bookmark.preview;

        const item = document.createElement('div');
        item.className = 'cgb-bookmark-item';
        item.setAttribute('role', 'button');
        item.setAttribute('tabindex', '0');
        item.setAttribute('aria-label', `Scroll to: ${displayTitle}`);

        item.innerHTML = `
          <div class="cgb-bookmark-content">
            <div class="cgb-bookmark-title-row">
              <span class="cgb-bookmark-preview">${escapeHtml(displayTitle)}</span>
              ${isCurrent ? '<button class="cgb-bookmark-edit-btn" title="Rename bookmark" aria-label="Rename bookmark">✏️</button>' : ''}
            </div>
            <div class="cgb-bookmark-time">${formatTime(bookmark.timestamp)}</div>
          </div>
          <button class="cgb-bookmark-delete" title="Remove bookmark" aria-label="Remove bookmark">✕</button>`;

        // Click to scroll
        item.addEventListener('click', (e) => {
            if (e.target.closest('.cgb-bookmark-delete') ||
                e.target.closest('.cgb-bookmark-edit-btn') ||
                e.target.closest('.cgb-bookmark-rename-input')) return;
            if (isCurrent) scrollToMessage(bookmark.id);
        });

        item.addEventListener('keydown', (e) => {
            if (e.target.closest('.cgb-bookmark-rename-input')) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (isCurrent) scrollToMessage(bookmark.id);
            }
        });

        // Rename handler
        const editBtn = item.querySelector('.cgb-bookmark-edit-btn');
        editBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            const previewEl = item.querySelector('.cgb-bookmark-preview');
            const titleRow = item.querySelector('.cgb-bookmark-title-row');
            if (!previewEl || !titleRow) return;

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'cgb-bookmark-rename-input';
            input.value = bookmark.customTitle || bookmark.preview;
            input.setAttribute('aria-label', 'Rename bookmark');

            previewEl.style.display = 'none';
            editBtn.style.display = 'none';
            titleRow.insertBefore(input, previewEl);
            input.focus();
            input.select();

            const finishRename = async (save) => {
                if (save) {
                    const newTitle = input.value.trim();
                    if (newTitle && newTitle !== bookmark.preview) {
                        await renameBookmark(bookmark.id, newTitle);
                    } else {
                        await renameBookmark(bookmark.id, '');
                    }
                }
                renderPanelList();
            };

            input.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') { ev.preventDefault(); finishRename(true); }
                if (ev.key === 'Escape') { ev.preventDefault(); finishRename(false); }
            });
            input.addEventListener('blur', () => finishRename(true));
        });

        // Delete handler
        const deleteBtn = item.querySelector('.cgb-bookmark-delete');
        deleteBtn?.addEventListener('click', async (e) => {
            e.stopPropagation();

            if (isCurrent) {
                await removeBookmark(bookmark.id);
                const messageEl = findMessageById(bookmark.id);
                if (messageEl) {
                    const starBtn = messageEl.querySelector('.cgb-bookmark-btn');
                    if (starBtn) {
                        starBtn.textContent = '☆';
                        starBtn.classList.remove('cgb-bookmarked');
                        starBtn.title = 'Bookmark this message';
                    }
                }
            } else {
                // Cross-conversation delete (new schema)
                try {
                    const result = await chrome.storage.local.get(STORAGE_KEY);
                    const all = result[STORAGE_KEY] || {};
                    const entry = all[convId];
                    if (entry?.items) {
                        entry.items = entry.items.filter((b) => b.id !== bookmark.id);
                        if (entry.items.length === 0) delete all[convId];
                        await chrome.storage.local.set({ [STORAGE_KEY]: all });
                    }
                } catch (err) {
                    console.error('[ChatGPT Bookmarker] Cross-conv delete error:', err);
                }
            }
            renderPanelList();
        });

        return item;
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
     * Find the first scrollable ancestor of an element.
     * ChatGPT's scroll container is NOT <main> — it's a nested div with overflow-y.
     * @param {HTMLElement} el
     * @returns {HTMLElement}
     */
    const findScrollParent = (el) => {
        let node = el.parentElement;
        while (node && node !== document.body && node !== document.documentElement) {
            const { overflowY } = getComputedStyle(node);
            if (overflowY === 'auto' || overflowY === 'scroll') {
                // Verify it actually scrolls (has scrollable content)
                if (node.scrollHeight > node.clientHeight) return node;
            }
            node = node.parentElement;
        }
        return document.documentElement;
    };

    /**
     * Scroll to a bookmarked message and briefly highlight it.
     * Uses findScrollParent + getBoundingClientRect for precise top-alignment
     * that accounts for ChatGPT's sticky header.
     * @param {string} id - The message ID
     */
    const scrollToMessage = (id) => {
        const el = findMessageById(id);
        if (!el) {
            console.warn(`[ChatGPT Bookmarker] Message not found: ${id}`);
            return;
        }

        const scrollContainer = findScrollParent(el);
        const isDocScroll = scrollContainer === document.documentElement;

        const rect = el.getBoundingClientRect();
        const currentScroll = isDocScroll ? window.scrollY : scrollContainer.scrollTop;
        const containerRect = isDocScroll ? { top: 0 } : scrollContainer.getBoundingClientRect();
        const targetScroll = currentScroll + (rect.top - containerRect.top) - SCROLL_TOP_OFFSET_PX;

        const scrollTarget = isDocScroll ? window : scrollContainer;
        scrollTarget.scrollTo({ top: Math.max(0, targetScroll), behavior: 'smooth' });

        // Highlight after scroll settles
        setTimeout(() => {
            el.classList.remove('cgb-highlight');
            void el.offsetWidth; // Force reflow to restart animation
            el.classList.add('cgb-highlight');
            el.addEventListener(
                'animationend',
                () => el.classList.remove('cgb-highlight'),
                { once: true }
            );
        }, 400);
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

        // Clear title cache so fresh title is fetched for this conversation
        conversationTitles.delete(currentConversationId);

        // Update folder collapsed state: expand current, collapse others
        collapsedConversations.delete(currentConversationId);
        for (const key of Object.keys(allBookmarksCache)) {
            if (key !== currentConversationId) {
                collapsedConversations.add(key);
            }
        }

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
