/**
 * Moescape/Yodayo Chat Customizer Entry Point
 *
 * This script injects custom UI and menu items into the chat pages of Moescape and Yodayo.
 * It observes URL changes and DOM mutations to dynamically add or remove custom elements.
 *
 * @file JS entry point for the Yodayo/Moescape Chat Customizer userscript.
 * @author 
 * @version 1.0.0
 * @license MIT
 */

// YCC Entry Point
(async function () {
    'use strict';

    yccLog.info(`Chat Customizer ${typeof GM_info === 'object' ? GM_info.script?.version : ''} started on ${location.host}`);

    // Our <style> elements. Kept only on tavern chat pages, so other pages look stock.
    const YCC_STYLE_IDS = ['card-flip-styles', 'chat-customizer-dynamic-styles', 'dynamic-styles'];

    // The injected Tailwind v4 moves/scales elements with the standalone `translate`/`scale`/`rotate`
    // properties, while the site's own Tailwind v3 uses `transform`. With both applied, site
    // elements such as toggle switch knobs move twice as far. Tailwind v4 rules live in
    // cascade layers, so this unlayered reset wins and leaves the site's `transform` intact.
    // Caveat: this disables every v4 translate/scale/rotate utility, so such a class in our own
    // HTML (e.g. `-translate-x-1/2` for centring) only works if the site's v3 CSS also has it.
    addScopedStyle(`
        [class*="translate-"], [class*="scale-"], [class*="rotate-"] {
            translate: none;
            scale: none;
            rotate: none;
        }
    `);
    // Character images use the full window height: the site starts the image area below the
    // header (and adds mt-16), which cut the top of tall images off. The negative margin pulls the
    // area's top edge up to the top of the window (see updateCharacterAreaTop).
    addScopedStyle(`
        ${character_image_area} { margin-top: calc(-1 * var(--ycc-image-area-top, 0px)) !important; }
    `);
    // In landscape the page column is centred, so the image area stops short of the window's left
    // edge. Single chats widen it to that edge (the image stays where it was, its box is moved back
    // by the same amount) so a dragged image can reach the left corner. Group chats widen it themselves.
    const singleImageArea = `${character_image_area}:not(:has(> #group-character-images))`;
    addScopedStyle(`
        @media (orientation: landscape) {
            ${singleImageArea} {
                margin-left: calc(-1 * var(--ycc-image-area-left, 0px)) !important;
                width: calc(50% + var(--ycc-image-area-left, 0px)) !important;
            }
            ${singleImageArea} > div {
                left: var(--ycc-image-area-left, 0px) !important;
                width: calc(100% - var(--ycc-image-area-left, 0px)) !important;
            }
        }
    `);
    // The site's unlayered button reset (background transparent) beats Tailwind v4's layered
    // utilities, which left the customizer's blue buttons without a background
    addScopedStyle(`
        #chat-customizer-ui-popup button.bg-blue-400\\/40 { background-color: rgb(96 165 250 / 0.4); }
        #chat-customizer-ui-popup button.bg-blue-400\\/40:hover:not(:disabled) { background-color: rgb(96 165 250 / 0.8); }
    `);
    window.addEventListener('resize', updateCharacterAreaTop);
    let scriptLoaded = false;
    let urlCheckInterval = null;
    // Re-apply the style scope whenever a <style> in <head> is added or rewritten
    // (Tailwind regenerates its sheet as the DOM changes).
    new MutationObserver(mutations => {
        if (mutations.some(m => m.target.nodeName === 'STYLE' || [...m.addedNodes].some(n => n.nodeName === 'STYLE'))) {
            applyStyleScope();
        }
    }).observe(document.head, { childList: true, subtree: true });
    let menuItemsAdded = false;
    let observer = null;
    let loadedChatId = null; // chat whose customizations are currently applied
    let onceSetupDone = false; // Pickr CSS and the keyboard shortcut are added only once
    
    /**
     * Adds a stylesheet that is only active on tavern chat pages.
     * @param {string} css
     * @returns {HTMLStyleElement|undefined}
     */
    function addScopedStyle(css) {
        const style = GM_addStyle(css);
        if (style && style.setAttribute) style.setAttribute('data-ycc', '');
        applyStyleScope();
        return style;
    }

    /**
     * @param {Element} el
     * @returns {boolean} true for stylesheets added by this script (incl. the @require'd Tailwind)
     */
    function isYccStyle(el) {
        return el.hasAttribute('data-ycc') || YCC_STYLE_IDS.includes(el.id) ||
            el.textContent.startsWith('/*! tailwindcss v4');
    }

    /**
     * Turns our stylesheets on for tavern chat pages and off everywhere else.
     * @returns {void}
     */
    function applyStyleScope() {
        const onChat = isTargetUrl();
        document.querySelectorAll('style').forEach(el => {
            if (!isYccStyle(el)) return;
            if (onChat) { if (el.media === 'not all') el.removeAttribute('media'); }
            else if (el.media !== 'not all') el.media = 'not all';
        });
        if (!onChat) {
            // Leaving with Customize Chat open would leave its colour pickers behind, unstyled
            destroyPickrInstances();
            // Leftover "customizations loaded" toasts carry their own <style>
            let note;
            while ((note = document.getElementById('notification'))) {
                (note.parentElement && note.parentElement !== document.body ? note.parentElement : note).remove();
            }
        }
    }

    /**
     * Checks if the current URL matches the target chat page pattern.
     * @returns {boolean} True if on a supported chat page, false otherwise.
     */
    function isTargetUrl() {
        return location.href.startsWith('https://moescape.ai/tavern/chat/') || location.href.startsWith('https://yodayo.com/tavern/chat/');
    }

    /**
     * Hides and removes elements by their DOM IDs.
     * @param {...string} ids - The IDs of elements to hide/remove.
     * @returns {void}
     */
    function hideElementsById(...ids) {
        ids.forEach((id) => {
            const element = document.getElementById(id);
            if (element) {
                element.remove();
            }
        });
    }

    /**
     * Shows elements by their DOM IDs (sets display to 'block').
     * @param {...string} ids - The IDs of elements to show.
     * @returns {void}
     */
    function showElementsById(...ids) {
        ids.forEach((id) => {
            const element = document.getElementById(id);
            if (element) {
                element.style.display = 'block';
            }
        });
    }

    /**
     * Initializes the script, sets up observers and menu items if on a target URL.
     * @returns {void}
     */
    function initializeScript() {
        // Customize Chat belongs to the chat it was opened in: close it when the site moves to
        // another page, or it stays on screen there (unstyled off chat pages)
        if (!isTargetUrl() || getChatIdFromUrl() !== loadedChatId) {
            document.querySelector(`#${chat_customizer_body_id} #close-button`)?.click();
        }
        applyStyleScope();
        if (isTargetUrl()) {
            const chatId = getChatIdFromUrl();
            // Re-run for a different chat too: the site switches chats without a page reload
            if (!scriptLoaded || chatId !== loadedChatId) {
                scriptLoaded = true;
                loadedChatId = chatId;
                CHAT_ID = chatId;
                // Place your script's main logic here
                yccLog.info('Chat opened:', chatId);
                waitForElement(char_id_selector, onLoad);
                startChatFollow();

            }
        } else if (!isTargetUrl() && scriptLoaded) {
            yccLog.info('Left the chat page');
            scriptLoaded = false; // Reset scriptLoaded flag
            loadedChatId = null;
            menuItemsAdded = false; // Reset menu items flag so they are re-added on next chat
            if (observer) { observer.disconnect(); observer = null; }
            stopChatFollow();
            resetGroupChatState();
            hideElementsById(chat_customizer_html_element_id, db_explorer_html_element_id);
        }
    }

    // Variable to keep track of the last URL
    let lastUrl = location.href;
    initializeScript();

    /**
     * Checks for URL changes and re-initializes the script if needed.
     * @returns {void}
     */
    function checkUrlChange() {
        const currentUrl = location.href;
        if (currentUrl !== lastUrl) {
            initializeScript();
            lastUrl = currentUrl;
        }
    }

    // Set up a popstate event listener to handle browser navigation events
    window.addEventListener('popstate', checkUrlChange);

    // Periodically check for URL changes (reduced frequency for better performance)
    urlCheckInterval = setInterval(checkUrlChange, 250); // Changed from 1000ms to 2000ms

    /**
     * Adds custom menu items to the provided menu element.
     * @param {HTMLElement} menu - The menu DOM element to add items to.
     * @returns {void}
     */
    function addCustomizeMenuItems(menu) {
        addMenuItem(menu, chat_customizer_html_element_id, customize_chat_button_html_resource_name)
            .then(chatCustomizeButton => {
                if (chatCustomizeButton) {
                    chatCustomizeButton.addEventListener('click', () =>
                        addCustomizeChatForm(chat_customizer_body_id, chat_customizer_body_resource_name));

                    // Create a new observer
                    let formAdded_observer = new MutationObserver(handleFormAdded);
                    // Start observing the body for changes
                    formAdded_observer.observe(document.body, { childList: true, subtree: true });
                }

                // Chain the next promise
                return addMenuItem(menu, db_explorer_html_element_id, db_connect_button_html_resource_name);
            })
            .then(dbConnectButton => {
                if (dbConnectButton) {
                    dbConnectButton.addEventListener('click', () =>
                        addImageViewer(db_explorer_body_id, image_viewer_popup_resource_name));
                }
            })
            .catch(error => {
                yccLog.error('Error adding menu items:', error);
            });
    }

    /**
     * Callback for when the main chat element is loaded.
     * @param {HTMLElement} element - The chat DOM element.
     * @returns {Promise<void>}
     */
    async function onLoad(element) {
        // The user may have left the chat before its elements appeared
        if (!isTargetUrl() || getChatIdFromUrl() !== loadedChatId) return;
        yccLog.debug('Chat elements loaded');
        // Before anything that waits on storage or the network: a menu opened during that wait,
        // or a failure in it, must not leave the chat without our menu items
        watchChatMenu();

        let CHAR_ID = findCharacterID(element);
        yccLog.info('Character:', CHAR_ID);
        let anchor = document.querySelector(char_id_selector);
        if (!CHAR_ID) CHAR_ID = CHAT_ID;
        const chatId = loadedChatId;
        updateCharacterAreaTop();
        if (await detectGroupChat(chatId)) {
            await loadGroupCustomizedUI();
        } else {
            if (getChatIdFromUrl() !== chatId) return;
            await loadCustomizedUI(CHAR_ID);
            setUpNewChat(CHAR_ID).catch(e => yccLog.error('New chat setup failed:', e));
        }
        showInjectionNotification(notification_resource_name, CHAR_ID);
        if (onceSetupDone) {
            // Pickr CSS and the shortcut are already in place from an earlier chat
        } else {
        onceSetupDone = true;
        let pickr_css = GM_getResourceText('pickr_css');
        addScopedStyle(pickr_css);
        // Add Alt + Shift + / keyboard shortcut to open chat customizer popup
        window.addEventListener('keydown', function(e) {
            if (!isTargetUrl()) return;
            // Fix: use e.code for '/' key and check for focus on input/textarea
            if (e.altKey && e.shiftKey && (e.key === '/' || e.code === 'Slash')) {
                // Prevent default if not in input/textarea
                if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA' || document.activeElement.isContentEditable)) {
                    return;
                }
                addCustomizeChatForm(chat_customizer_body_id, chat_customizer_body_resource_name);
                // Create a new observer
                let formAdded_observer = new MutationObserver(handleFormAdded);
                // Start observing the body for changes
                formAdded_observer.observe(document.body, { childList: true, subtree: true });
            }
        });
        }
        if (menuItemsAdded) {
            showElementsById(chat_customizer_html_element_id, db_explorer_html_element_id);
        }

    }

    /**
     * Adds our menu items to every chat menu the site opens from now on, and to one already open.
     * @returns {void}
     */
    function watchChatMenu() {
        if (menuItemsAdded) return;
        if (observer) observer.disconnect();
        observer = new MutationObserver((mutations) => {
            if (isTargetUrl()) {
                for (const mutation of mutations) {
                    if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
                        mutation.addedNodes.forEach(node => {
                            if (node.id && node.id.startsWith('headlessui-menu-items')) {
                                addCustomizeMenuItems(node);
                                menuItemsAdded = true;

                            }
                        });
                    }
                }
            }
        });
        const config = { childList: true, subtree: true };
        observer.observe(document.body, config);
        const openMenu = document.querySelector('[id^="headlessui-menu-items"]');
        if (openMenu) {
            addCustomizeMenuItems(openMenu);
            menuItemsAdded = true;
        }
    }

    // Clean up event listeners and intervals when the script is unloaded
    window.addEventListener('unload', () => {
        window.removeEventListener('popstate', checkUrlChange);
        clearInterval(urlCheckInterval);
        if (observer) { observer.disconnect(); }
    });

    

})();
