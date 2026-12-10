// --- FOLLOW NEW MESSAGES ---
// The site's message list (React Virtuoso, followOutput: 'smooth') stops following a reply once the
// reply grows taller than the window: each smooth scroll is still running when the text grows again,
// so the list no longer counts as "at the bottom" and the end of the message scrolls out of view.
// While the reader is at the bottom, keep the list pinned there as messages grow or arrive.
// Scrolling up (wheel, touch, keys, scrollbar) unpins it; scrolling back to the bottom pins it again.

/** Distance from the bottom, in px, that still counts as reading the latest message. */
const CHAT_FOLLOW_THRESHOLD = 48;

const chatFollow = {
    /** @type {HTMLElement|null} */ scroller: null,
    /** @type {ResizeObserver|null} */ resizeObserver: null,
    /** @type {MutationObserver|null} */ domObserver: null,
    pinned: true,
    lastScrollTop: 0,
    queued: false,
};

/**
 * @param {HTMLElement} scroller
 * @returns {number} px between the visible bottom and the end of the list
 */
function chatFollowGap(scroller) {
    return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
}

function onChatFollowScroll() {
    const scroller = chatFollow.scroller;
    if (!scroller) return;
    const gap = chatFollowGap(scroller);
    if (gap <= CHAT_FOLLOW_THRESHOLD) chatFollow.pinned = true;
    // Only the reader moves the list up: growth leaves scrollTop alone and smooth scrolls go down
    else if (scroller.scrollTop < chatFollow.lastScrollTop - 1) chatFollow.pinned = false;
    chatFollow.lastScrollTop = scroller.scrollTop;
}

/** @param {WheelEvent} e */
function onChatFollowWheel(e) {
    if (e.deltaY < 0) chatFollow.pinned = false;
}

/** @param {KeyboardEvent} e */
function onChatFollowKey(e) {
    if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) chatFollow.pinned = false;
}

function onChatFollowResize() {
    const scroller = chatFollow.scroller;
    if (!scroller || !chatFollow.pinned || !scroller.isConnected) return;
    if (chatFollowGap(scroller) > 1) {
        scroller.scrollTop = scroller.scrollHeight;
        chatFollow.lastScrollTop = scroller.scrollTop;
    }
}

/**
 * Attaches to the message list, or moves to a new one after the site re-renders or switches chats.
 * @returns {void}
 */
function attachChatFollow() {
    chatFollow.queued = false;
    const scroller = /** @type {HTMLElement|null} */ (document.querySelector('[data-virtuoso-scroller]'));
    if (scroller === chatFollow.scroller) return;
    detachChatFollowScroller();
    if (!scroller) return;
    chatFollow.scroller = scroller;
    chatFollow.pinned = chatFollowGap(scroller) <= CHAT_FOLLOW_THRESHOLD || scroller.scrollTop === 0;
    chatFollow.lastScrollTop = scroller.scrollTop;
    scroller.addEventListener('scroll', onChatFollowScroll, { passive: true });
    scroller.addEventListener('wheel', onChatFollowWheel, { passive: true });
    scroller.addEventListener('keydown', onChatFollowKey);
    chatFollow.resizeObserver = new ResizeObserver(onChatFollowResize);
    // The list's own box grows with every streamed line; the scroller box changes with the window
    const list = scroller.querySelector('[data-testid="virtuoso-item-list"]') || scroller.firstElementChild;
    if (list) chatFollow.resizeObserver.observe(list);
    chatFollow.resizeObserver.observe(scroller);
    yccLog.debug('Following new messages');
}

function detachChatFollowScroller() {
    const scroller = chatFollow.scroller;
    if (scroller) {
        scroller.removeEventListener('scroll', onChatFollowScroll);
        scroller.removeEventListener('wheel', onChatFollowWheel);
        scroller.removeEventListener('keydown', onChatFollowKey);
    }
    if (chatFollow.resizeObserver) chatFollow.resizeObserver.disconnect();
    chatFollow.resizeObserver = null;
    chatFollow.scroller = null;
}

/**
 * Starts following new messages on the current chat page. Safe to call more than once.
 * @returns {void}
 */
function startChatFollow() {
    if (!chatFollow.domObserver) {
        chatFollow.domObserver = new MutationObserver(() => {
            if (chatFollow.queued) return;
            if (chatFollow.scroller && chatFollow.scroller.isConnected) return;
            chatFollow.queued = true;
            requestAnimationFrame(attachChatFollow);
        });
        chatFollow.domObserver.observe(document.body, { childList: true, subtree: true });
    }
    attachChatFollow();
}

/**
 * Stops following (when leaving the chat page).
 * @returns {void}
 */
function stopChatFollow() {
    if (chatFollow.domObserver) chatFollow.domObserver.disconnect();
    chatFollow.domObserver = null;
    detachChatFollowScroller();
}
