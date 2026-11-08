// 推进闸门：在生成前等待 dm-regex 面板的 7 项徽章；失败 abort，成功放行。
// 面板契约：面板可能在同源 iframe 内；读取其 document 里的 #main-app/.dm-status-badge，
// 向该 document 的 #main-app 派发 force-render，来源层读该 iframe window 的 lastFetchedIdx。
// 面板缺失/超时默认 fail-open，不影响普通聊天。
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
    failOpen: true,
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

function findBestPanelContext(messageId) {
    const currentMessage = getMessageElement(messageId);
    const currentFrames = currentMessage ? [...currentMessage.querySelectorAll('iframe')] : [];
    const frames = currentFrames.length ? currentFrames : [...document.querySelectorAll('#chat iframe')];
    let best = null;

    for (const frame of frames) {
        let doc;
        try {
            doc = frame.contentDocument;
        } catch {
            continue;
        }
        if (!doc) continue;

        const root = doc.querySelector(PANEL_ROOT_SELECTOR);
        const badge = doc.querySelector(BADGE_SELECTOR);
        if (!root && !badge) continue;

        const frameMesId = frame.closest('.mes')?.getAttribute('mesid') || null;
        const score = (frameMesId === String(messageId) ? 100 : 0) + (badge ? 20 : 0) + (root ? 10 : 0);
        if (!best || score > best.score) {
            best = { doc, win: frame.contentWindow, root, badge, frame, mesId: frameMesId, kind: 'iframe', score };
        }
    }

    if (!best) {
        const root = document.querySelector(PANEL_ROOT_SELECTOR);
        const badge = document.querySelector(BADGE_SELECTOR);
        if (root || badge) {
            best = { doc: document, win: window, root, badge, frame: null, mesId: null, kind: 'top', score: 0 };
        }
    }

    return best;
}

function hasPlotData(message) {
    if (!message) return false;
    if (typeof message.qrf_plot === 'string' && message.qrf_plot.trim()) return true;
    const tasks = message.qrf_plot_tasks;
    if (typeof tasks === 'string') return tasks.trim().length > 0;
    return !!tasks && typeof tasks === 'object' && Object.keys(tasks).length > 0;
}

function looksLikePlotTurn(message) {
    const text = typeof message?.mes === 'string' ? message.mes : '';
    return /<recall\b|<dm_plan\b|<dm_set\b|以下是用户的本轮输入|以上是用户的本轮输入|用户本轮输入|剧情任务/.test(text);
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

function findPreviousUserIndex(chat, currentId) {
    for (let i = currentId - 1; i >= 0; i--) {
        const message = chat[i];
        if (message?.is_user && !message.is_system) return i;
    }
    return -1;
}

function readPanelSource(context) {
    try {
        const value = context?.win?.lastFetchedIdx ?? window.lastFetchedIdx ?? window.top?.lastFetchedIdx;
        const source = Number(value);
        return Number.isFinite(source) ? source : -1;
    } catch {
        return -1;
    }
}

function forcePanelRender(context) {
    const panelRoot = context?.root || context?.doc?.querySelector(PANEL_ROOT_SELECTOR);
    if (!panelRoot) return false;
    try {
        panelRoot.dispatchEvent(new CustomEvent('force-render'));
        return true;
    } catch {
        return false;
    }
}

async function waitForBadge(messageId, deadline) {
    const rootContext = await waitFor(
        () => {
            const context = findBestPanelContext(messageId);
            return context?.root ? context : null;
        },
        Math.min(settings().plotWaitMs, remaining(deadline)),
    );
    if (!rootContext) {
        log('panel root unavailable', messageId);
        return null;
    }
    log('panel context', rootContext.kind, rootContext.mesId, 'source', readPanelSource(rootContext));

    forcePanelRender(rootContext);
    await new Promise(resolve => setTimeout(resolve, 150));

    let last = null;
    const timeout = Math.min(settings().timeoutMs, remaining(deadline));
    const start = Date.now();
    while (Date.now() - start <= timeout) {
        if (state.chatKeyAtStart && currentChatKey() !== state.chatKeyAtStart) return null;
        const context = findBestPanelContext(messageId) || rootContext;
        const badge = context.doc.querySelector(BADGE_SELECTOR);
        if (badge) {
            const current = {
                complete: badge.getAttribute('data-complete') || '',
                failed: badge.getAttribute('data-failed') || '',
            };
            if (last && last.complete === current.complete && last.failed === current.failed) {
                return { ...current, source: readPanelSource(context) };
            }
            last = current;
        }
        await new Promise(resolve => setTimeout(resolve, 60));
    }
    return last ? { ...last, source: readPanelSource(findBestPanelContext(messageId) || rootContext) } : null;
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

        state.chatKeyAtStart = currentChatKey();
        const deadline = Date.now() + Math.max(500, Number(config.timeoutMs) || DEFAULTS.timeoutMs);
        const plotExpected = hasPlotData(message) || looksLikePlotTurn(message) || isPlotChat(context.chat);

        if (!plotExpected) {
            state.pending = null;
            return;
        }

        const result = await waitForBadge(messageId, deadline);
        state.pending = null;

        if (!result) {
            log('panel badge unavailable, fail-open', messageId);
            if (!config.failOpen) abort(true);
            return;
        }

        const mode = localStorage.getItem('st_scenario_fetch_mode_v1') || 'basic';
        const previousUserId = findPreviousUserIndex(context.chat, messageId);
        const sourceUsable =
            result.source >= 0 &&
            (result.source === messageId || result.source === previousUserId) &&
            !(mode === 'precise' && result.source !== messageId);

        if (!sourceUsable) {
            log('panel source not usable, fail-open', {
                messageId,
                source: result.source,
                previousUserId,
                mode,
            });
            if (!config.failOpen) abort(true);
            return;
        }

        if (result.complete === '0') {
            log('blocked', messageId, result.failed, result.source);
            showBlockedToast();
            abort(true);
            return;
        }

        if (result.complete === '1') {
            log('allowed', messageId, result.source);
            return;
        }

        log('unknown badge state, fail-open', messageId, result.complete, result.source);
        if (!config.failOpen) abort(true);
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
                    <label class="checkbox_label" for="pag-fail-open">
                        <input id="pag-fail-open" type="checkbox">
                        <span>面板未就绪时放行（推荐）</span>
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
                        <span>等待上限</span>
                        <input id="pag-timeout" type="number" min="500" max="10000" step="100">
                        <span>ms</span>
                    </div>
                    <div class="pag-row">
                        <span>等面板出现</span>
                        <input id="pag-plot-wait" type="number" min="0" max="5000" step="100">
                        <span>ms</span>
                    </div>
                    <small>只在普通发送、当前楼层是剧情回合（当前或上一层有 qrf_plot，或带剧情输入特征）时生效；读取 dm-regex 面板的 7 项徽章和来源层（lastFetchedIdx），失败则跳过本次主 AI 请求。</small>
                </div>
            </div>
        </div>`;
    $(container).append(html);

    $('#pag-enabled').prop('checked', !!config.enabled).on('change', function () {
        config.enabled = this.checked;
        saveSettingsDebounced();
    });
    $('#pag-fail-open').prop('checked', !!config.failOpen).on('change', function () {
        config.failOpen = this.checked;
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
