// 推进闸门：AI 回复前，检查最新用户楼层的推进面板。
// 有面板且成功 → 放行；有面板且失败 → 拦截；无面板 → 拦截。
import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types } from '../../../../script.js';

const SETTINGS_KEY = 'plotAdvanceGate';
const BADGE_SELECTOR = '.dm-status-badge[data-complete]';
const PANEL_ROOT_SELECTOR = '[id="main-app"]';
const MESSAGE_FRESH_MS = 15000;

const DEFAULTS = Object.freeze({
    enabled: true,
    timeoutMs: 2500,
    plotWaitMs: 1000,
    notify: true,
    debug: false,
    skipGroups: true,
});

const state = {
    pending: null,
    chatKey: '',
    chatKeyAtStart: '',
};

function settings() {
    if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== 'object') {
        extension_settings[SETTINGS_KEY] = { ...DEFAULTS };
    }
    const value = extension_settings[SETTINGS_KEY];
    for (const [key, fallback] of Object.entries(DEFAULTS)) {
        if (value[key] === undefined) value[key] = fallback;
    }
    return value;
}

function log(...args) {
    if (settings().debug) console.debug('[PlotGate]', ...args);
}

function getCtx() {
    try {
        return getContext();
    } catch {
        return null;
    }
}

function currentChatKey() {
    const context = getCtx();
    if (!context) return '';
    return [context.chatId || '', context.characterId || '', context.groupId || ''].join('::');
}

function getMessageElement(messageId) {
    return document.querySelector(`#chat .mes[mesid="${Number(messageId)}"]`);
}

function isPlotChat(chat) {
    if (!Array.isArray(chat)) return false;
    return chat.slice(-6).some(message => message && (message.qrf_plot || message.qrf_plot_tasks || message.qrf_plot_preset));
}

function remaining(deadline) {
    return Math.max(0, deadline - Date.now());
}

async function waitFor(check, timeoutMs, intervalMs = 50) {
    const start = Date.now();
    while (Date.now() - start <= timeoutMs) {
        if (state.chatKeyAtStart && currentChatKey() !== state.chatKeyAtStart) return null;
        const value = check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return null;
}

function findPanelInMessage(messageId) {
    const mesEl = getMessageElement(messageId);
    if (!mesEl) return null;
    for (const frame of mesEl.querySelectorAll('iframe')) {
        let doc;
        try { doc = frame.contentDocument; } catch { continue; }
        if (!doc) continue;
        const root = doc.querySelector(PANEL_ROOT_SELECTOR);
        const badge = doc.querySelector(BADGE_SELECTOR);
        if (root || badge) return { doc, root, badge };
    }
    return null;
}

async function waitForPanelBadge(messageId, deadline) {
    const context = await waitFor(
        () => {
            const ctx = findPanelInMessage(messageId);
            return ctx?.root ? ctx : null;
        },
        Math.min(settings().plotWaitMs, remaining(deadline)),
    );
    if (!context) {
        log('no panel on latest user floor', messageId);
        return null;
    }

    await new Promise(resolve => setTimeout(resolve, 150));

    let last = null;
    const timeout = Math.min(settings().timeoutMs, remaining(deadline));
    const start = Date.now();
    while (Date.now() - start <= timeout) {
        if (state.chatKeyAtStart && currentChatKey() !== state.chatKeyAtStart) return null;
        const ctx = findPanelInMessage(messageId) || context;
        const badge = ctx.doc.querySelector(BADGE_SELECTOR);
        if (badge) {
            const current = {
                complete: badge.getAttribute('data-complete') || '',
                failed: badge.getAttribute('data-failed') || '',
            };
            if (last && last.complete === current.complete && last.failed === current.failed) {
                return current;
            }
            last = current;
        }
        await new Promise(resolve => setTimeout(resolve, 60));
    }
    return last;
}

function showBlockedToast() {
    if (!settings().notify) return;
    window.toastr?.warning?.('推进失败，已跳过 AI 回复', '推进闸门', {
        timeOut: 5000,
        preventDuplicates: true,
    });
}

function isPendingFor(messageId) {
    const pending = state.pending;
    if (!pending) return false;
    if (pending.messageId !== Number(messageId)) return false;
    if (pending.chatKey !== currentChatKey()) return false;
    return Date.now() - pending.at <= MESSAGE_FRESH_MS;
}

function onMessageSent(messageId) {
    const context = getCtx();
    const message = context?.chat?.[messageId];
    if (!message || !message.is_user) return;
    state.pending = {
        messageId: Number(messageId),
        chatKey: currentChatKey(),
        at: Date.now(),
    };
    log('pending user send', state.pending);
}

function onChatChanged() {
    state.pending = null;
    state.chatKey = currentChatKey();
    log('chat changed', state.chatKey);
}

async function interceptGeneration(coreChat, contextSize, abort, type) {
    const config = settings();
    if (!config.enabled) return;
    if (type !== 'normal') return;

    try {
        const context = getCtx();
        if (!context || !Array.isArray(context.chat) || context.chat.length === 0) return;
        if (config.skipGroups && context.groupId) return;

        const messageId = context.chat.length - 1;
        const message = context.chat[messageId] || coreChat?.[coreChat.length - 1];
        if (!message || !message.is_user || message.is_system) return;
        if (!isPendingFor(messageId)) return;

        if (!isPlotChat(context.chat)) {
            state.pending = null;
            return;
        }

        state.chatKeyAtStart = currentChatKey();
        const deadline = Date.now() + (Number(config.plotWaitMs) || DEFAULTS.plotWaitMs) + Math.max(500, Number(config.timeoutMs) || DEFAULTS.timeoutMs);

        const result = await waitForPanelBadge(messageId, deadline);
        state.pending = null;

        if (!result) {
            log('no panel/badge, blocked', messageId);
            showBlockedToast();
            abort(true);
            return;
        }

        if (result.complete === '1') {
            log('allowed', messageId);
            return;
        }

        log('blocked', messageId, result.complete, result.failed);
        showBlockedToast();
        abort(true);
    } catch (error) {
        log('gate error, fail-open', error);
    }
}

globalThis.PlotAdvanceGate_interceptGeneration = interceptGeneration;

eventSource.on(event_types.MESSAGE_SENT, onMessageSent);
eventSource.on(event_types.CHAT_CHANGED, onChatChanged);

function initSettingsUI() {
    const $ = window.jQuery;
    if (!$ || document.getElementById('pag-settings')) return;
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) return;

    const config = settings();
    const html = `
        <div id="pag-settings" class="plot-advance-gate-settings">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>推进闸门</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="checkbox_label" for="pag-enabled">
                        <input id="pag-enabled" type="checkbox">
                        <span>推进失败时不请求 AI</span>
                    </label>
                    <label class="checkbox_label" for="pag-notify">
                        <input id="pag-notify" type="checkbox">
                        <span>拦截时提示</span>
                    </label>
                    <label class="checkbox_label" for="pag-debug">
                        <input id="pag-debug" type="checkbox">
                        <span>调试日志</span>
                    </label>
                    <div class="pag-row">
                        <span>等面板出现</span>
                        <input id="pag-plot-wait" type="number" min="0" max="5000" step="100">
                        <span>ms</span>
                    </div>
                    <div class="pag-row">
                        <span>等徽章稳定</span>
                        <input id="pag-timeout" type="number" min="500" max="10000" step="100">
                        <span>ms</span>
                    </div>
                    <small>剧情聊天中，AI 回复前检查最新用户楼层的推进面板：无面板或推进失败则拦截，推进成功则放行。</small>
                </div>
            </div>
        </div>`;
    $(container).append(html);

    $('#pag-enabled').prop('checked', !!config.enabled).on('change', function () {
        config.enabled = this.checked;
        saveSettingsDebounced();
    });
    $('#pag-notify').prop('checked', !!config.notify).on('change', function () {
        config.notify = this.checked;
        saveSettingsDebounced();
    });
    $('#pag-debug').prop('checked', !!config.debug).on('change', function () {
        config.debug = this.checked;
        saveSettingsDebounced();
    });
    $('#pag-timeout').val(Number(config.timeoutMs) || DEFAULTS.timeoutMs).on('change', function () {
        config.timeoutMs = Math.min(10000, Math.max(500, Number(this.value) || DEFAULTS.timeoutMs));
        this.value = config.timeoutMs;
        saveSettingsDebounced();
    });
    $('#pag-plot-wait').val(Number(config.plotWaitMs) || DEFAULTS.plotWaitMs).on('change', function () {
        config.plotWaitMs = Math.min(5000, Math.max(0, Number(this.value) || 0));
        this.value = config.plotWaitMs;
        saveSettingsDebounced();
    });
}

if (window.jQuery) {
    window.jQuery(() => {
        initSettingsUI();
        window.setTimeout(initSettingsUI, 1000);
    });
}
eventSource.on(event_types.APP_READY, () => initSettingsUI());