// 推进闸门：AI 回复前，检查最新用户楼层的推进面板。
// 有面板且成功 → 放行；有面板且失败 → 拦截；无面板 → 拦截。
// 拦截后可调用重roll助手（V3.2+）的全流程重roll自动重试，次数按条计数、有上限。
import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types, stopGeneration } from '../../../../script.js';

const SETTINGS_KEY = 'plotAdvanceGate';
const BADGE_SELECTOR = '.dm-status-badge[data-complete]';
const PANEL_ROOT_SELECTOR = '[id="main-app"]';
// 助手全流程重roll含删楼+清Plot缓存两次整聊保存，大聊天保存慢，窗口需宽裕以防计数被误重置
const REROLL_RESEND_WINDOW_MS = 180000;

const DEFAULTS = Object.freeze({
    enabled: true,
    timeoutMs: 2500,
    plotWaitMs: 1000,
    notify: true,
    debug: false,
    skipGroups: true,
    autoReroll: true,
    rerollOnNoPanel: true,
    maxRerolls: 2,
});

const state = {
    pending: null,
    chatKey: '',
    chatKeyAtStart: '',
    reroll: null,
    rerollBusy: false,
    waitCancels: new Set(),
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

function readBadgeState(badge) {
    return {
        complete: badge.getAttribute('data-complete') || '',
        failed: badge.getAttribute('data-failed') || '',
    };
}

function scanPanelInMessage(messageId) {
    const mesEl = getMessageElement(messageId);
    if (!mesEl) return { mesEl: null, root: false, badge: null, docs: [] };
    let root = false;
    let badge = null;
    const docs = [];
    for (const frame of mesEl.querySelectorAll('iframe')) {
        let doc;
        try { doc = frame.contentDocument; } catch { continue; }
        if (!doc) continue;
        docs.push({ frame, doc });
        if (!badge) {
            const found = doc.querySelector(BADGE_SELECTOR);
            if (found) badge = found;
        }
        if (!root && doc.querySelector(PANEL_ROOT_SELECTOR)) root = true;
    }
    return { mesEl, root, badge, docs };
}

// 判定必须与标签页是否可见无关：后台标签页的 setTimeout 会被限流到秒级，
// 所以不用轮询，改为楼层 DOM / iframe load / 文档 MutationObserver 事件驱动，定时器只做失败兜底
function waitForPanelBadge(messageId) {
    const config = settings();
    const panelWaitMs = Math.max(0, Number(config.plotWaitMs) || 0);
    const badgeWaitMs = Math.max(500, Number(config.timeoutMs) || 0);

    return new Promise(resolve => {
        let done = false;
        let stage = 'panel';
        const panelDeadline = Date.now() + panelWaitMs;
        let badgeDeadline = 0;
        let timer = null;
        let mesEl = null;
        let mesObserver = null;
        const docObservers = new Map();
        const frameLoadHandlers = new Map();
        const eventHandlers = [];

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            timer = null;
            state.waitCancels.delete(cancelWait);
            mesObserver?.disconnect();
            mesObserver = null;
            for (const observer of docObservers.values()) observer.disconnect();
            docObservers.clear();
            for (const [frame, handler] of frameLoadHandlers) frame.removeEventListener('load', handler);
            frameLoadHandlers.clear();
            for (const [event, handler] of eventHandlers) eventSource.removeListener(event, handler);
        };

        const finish = value => {
            if (done) return;
            done = true;
            cleanup();
            resolve(value);
        };

        function cancelWait() {
            finish(null);
        }
        state.waitCancels.add(cancelWait);

        const alive = () => settings().enabled && (!state.chatKeyAtStart || currentChatKey() === state.chatKeyAtStart);

        const armTimer = () => {
            if (timer) clearTimeout(timer);
            const deadline = stage === 'badge' ? badgeDeadline : panelDeadline;
            timer = setTimeout(() => {
                scan();
                if (!done) finish(null);
            }, Math.max(0, deadline - Date.now()));
        };

        const watchMessage = el => {
            if (mesEl === el) return;
            mesEl = el;
            mesObserver?.disconnect();
            mesObserver = new MutationObserver(() => scan());
            mesObserver.observe(el, { childList: true, subtree: true });
        };

        const watchFrames = docs => {
            for (const { frame, doc } of docs) {
                if (!frameLoadHandlers.has(frame)) {
                    const handler = () => scan();
                    frameLoadHandlers.set(frame, handler);
                    frame.addEventListener('load', handler);
                }
                if (!docObservers.has(doc)) {
                    const observer = new MutationObserver(() => scan());
                    observer.observe(doc, {
                        childList: true,
                        subtree: true,
                        attributes: true,
                        attributeFilter: ['data-complete', 'data-failed'],
                    });
                    docObservers.set(doc, observer);
                }
            }
        };

        function scan() {
            if (done) return;
            if (!alive()) return finish(null);
            const result = scanPanelInMessage(messageId);
            if (result.mesEl) watchMessage(result.mesEl);
            if (result.badge) return finish(readBadgeState(result.badge));
            watchFrames(result.docs);
            if (result.root && stage === 'panel') {
                stage = 'badge';
                badgeDeadline = Date.now() + badgeWaitMs;
            }
            armTimer();
        }

        for (const event of [event_types.USER_MESSAGE_RENDERED, event_types.MESSAGE_UPDATED]) {
            const handler = id => { if (Number(id) === Number(messageId)) scan(); };
            eventSource.on(event, handler);
            eventHandlers.push([event, handler]);
        }
        const chatHandler = () => scan();
        eventSource.on(event_types.CHAT_CHANGED, chatHandler);
        eventHandlers.push([event_types.CHAT_CHANGED, chatHandler]);

        scan();
    });
}

function showBlockedToast() {
    if (!settings().notify) return;
    window.toastr?.warning?.('推进失败，已跳过 AI 回复', '推进闸门', {
        timeOut: 5000,
        preventDuplicates: true,
    });
}

function notifyReroll(text, level = 'info') {
    if (!settings().notify) return;
    window.toastr?.[level]?.(text, '推进闸门', {
        timeOut: 5000,
        preventDuplicates: true,
    });
}

function rerollRecordFor(messageId) {
    const record = state.reroll;
    if (!record) return null;
    if (record.chatKey !== currentChatKey()) return null;
    if (record.messageId !== Number(messageId)) return null;
    return record;
}

function maxRerolls() {
    return Math.min(5, Math.max(1, Number(settings().maxRerolls) || DEFAULTS.maxRerolls));
}

function maybeAutoReroll(messageId, reason) {
    const config = settings();
    if (!config.enabled) return;
    if (!config.autoReroll) return;
    if (reason === 'nopanel' && !config.rerollOnNoPanel) return;
    if (state.rerollBusy) return;
    if (state.chatKeyAtStart && currentChatKey() !== state.chatKeyAtStart) return;

    const existing = rerollRecordFor(messageId);
    if (existing?.cancelled) {
        // 中止是终态：cancelled 记录保留为墓碑，任何迟到事件都不能再开新链
        log('reroll cancelled by user');
        refreshRerollUi();
        showRerollBar('info', '已中止自动全流程重roll，AI 已交还给你，请手动处理', 6000);
        return;
    }
    const used = existing?.used || 0;
    const max = maxRerolls();
    if (used >= max) {
        log('reroll exhausted', used, max);
        refreshRerollUi();
        showRerollBar('error', `第 ${Number(messageId)} 层自动全流程重roll次数已用尽（${used}/${max}），已拦截，请手动处理`, 8000);
        return;
    }

    const api = window.RerollHelper;
    if (!api || typeof api.fullReroll !== 'function') {
        log('reroll api missing');
        notifyReroll('未检测到重roll助手接口（需V3.2+），仅拦截', 'warning');
        return;
    }

    const chatKey = currentChatKey();
    state.reroll = {
        chatKey,
        messageId: Number(messageId),
        used,
        reason,
        awaitResend: false,
        awaitResendAt: 0,
        cancelled: false,
    };
    state.rerollBusy = true;
    refreshRerollUi();
    setTimeout(() => runAutoReroll(api, chatKey, max), 300);
}

function isGeneratingNow() {
    const stop = document.getElementById('mes_stop');
    const stopVisible = !!stop && (stop.offsetWidth > 0 || stop.offsetHeight > 0 || stop.getClientRects().length > 0);
    const sendHidden = window.jQuery ? window.jQuery('#send_but').is(':hidden') : false;
    return stopVisible || sendHidden;
}

// 与酒馆原生停止按钮同一入口（script.js 的 stopGeneration）
function stopLiveGeneration() {
    if (!isGeneratingNow()) return false;
    try {
        return stopGeneration() === true;
    } catch (error) {
        log('stop generation failed', error);
        return false;
    }
}

async function runAutoReroll(api, chatKey, max) {
    try {
        const start = Date.now();
        while (isGeneratingNow()) {
            if (!settings().enabled || !settings().autoReroll) return;
            if (state.reroll?.cancelled) return;
            if (currentChatKey() !== chatKey) return;
            if (Date.now() - start > 5000) {
                notifyReroll('生成状态未结束，取消自动重roll', 'warning');
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!settings().enabled || !settings().autoReroll || currentChatKey() !== chatKey) return;
        if (state.reroll?.cancelled) {
            log('reroll aborted before start');
            return;
        }
        if (typeof api.isBusy === 'function' && api.isBusy()) {
            notifyReroll('重roll助手正忙，取消自动重roll', 'warning');
            return;
        }

        const started = api.fullReroll();
        const record = state.reroll;
        if (!started || !record || record.chatKey !== chatKey) {
            log('reroll rejected by helper');
            notifyReroll('自动重roll被助手安全校验拒绝，请手动处理', 'warning');
            return;
        }
        record.used += 1;
        record.awaitResend = true;
        record.awaitResendAt = Date.now();
        log('reroll started', record.used, max);
        refreshRerollUi();
    } catch (error) {
        log('reroll error', error);
        notifyReroll('自动重roll执行出错，请手动处理', 'error');
    } finally {
        state.rerollBusy = false;
        refreshRerollUi();
    }
}

const REROLL_BAR_ID = 'pag-reroll-bar';
let rerollBarTimer = null;
let rerollBarResizeBound = false;

function rerollReasonText(reason) {
    return reason === 'nopanel' ? '未检测到推进面板' : '推进失败';
}

function rerollChainActive() {
    const record = state.reroll;
    if (!record) return false;
    if (!settings().enabled) return false;
    if (record.chatKey !== currentChatKey()) return false;
    if (record.cancelled) return false;
    return record.used < maxRerolls();
}

function ensureRerollBar() {
    let bar = document.getElementById(REROLL_BAR_ID);
    if (bar) return bar;
    if (!document.body) return null;
    bar = document.createElement('div');
    bar.id = REROLL_BAR_ID;
    bar.className = 'pag-reroll-bar';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    bar.setAttribute('data-tone', 'busy');
    const dot = document.createElement('span');
    dot.className = 'pag-reroll-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'pag-reroll-text';
    const abortBtn = document.createElement('button');
    abortBtn.setAttribute('type', 'button');
    abortBtn.className = 'pag-reroll-abort';
    abortBtn.textContent = '中止';
    abortBtn.title = '立即停止当前生成和剩余重roll，把 AI 交还给你';
    abortBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        abortRerollChain();
    });
    bar.appendChild(dot);
    bar.appendChild(text);
    bar.appendChild(abortBtn);
    document.body.appendChild(bar);
    if (!rerollBarResizeBound) {
        window.addEventListener('resize', positionRerollBar);
        rerollBarResizeBound = true;
    }
    return bar;
}

function positionRerollBar() {
    const bar = document.getElementById(REROLL_BAR_ID);
    if (!bar) return;
    let bottom = 84;
    try {
        const send = document.getElementById('send_form');
        const sendHeight = send?.getBoundingClientRect?.().height || 70;
        bottom = Math.round(sendHeight + 14);
        // 红戳的自动重roll状态条占同一区域，检测到它时把本状态条叠在其上方，避免冲突
        const redstamp = document.getElementById('redstamp-status');
        if (redstamp && redstamp.style.display !== 'none') {
            bottom += Math.round(redstamp.getBoundingClientRect?.().height || 36) + 8;
        }
    } catch { /* noop */ }
    bar.style.bottom = `${bottom}px`;
}

function showRerollBar(tone, text, autoHideMs = 0) {
    const bar = ensureRerollBar();
    if (!bar) return;
    if (rerollBarTimer) clearTimeout(rerollBarTimer);
    rerollBarTimer = null;
    bar.setAttribute('data-tone', tone);
    const textEl = bar.querySelector('.pag-reroll-text');
    if (textEl) textEl.textContent = text;
    const abortBtn = bar.querySelector('.pag-reroll-abort');
    if (abortBtn) abortBtn.style.display = tone === 'busy' ? '' : 'none';
    positionRerollBar();
    bar.style.display = 'flex';
    if (autoHideMs > 0) {
        rerollBarTimer = setTimeout(() => {
            rerollBarTimer = null;
            hideRerollBar();
        }, autoHideMs);
    }
}

function hideRerollBar() {
    if (rerollBarTimer) clearTimeout(rerollBarTimer);
    rerollBarTimer = null;
    const bar = document.getElementById(REROLL_BAR_ID);
    if (bar) bar.style.display = 'none';
}

function removeRerollBar() {
    hideRerollBar();
    const bar = document.getElementById(REROLL_BAR_ID);
    if (bar) bar.remove();
    if (rerollBarResizeBound) {
        window.removeEventListener('resize', positionRerollBar);
        rerollBarResizeBound = false;
    }
}

function refreshRerollUi() {
    const record = state.reroll;
    if (!rerollChainActive() || !record) {
        // 不打断终态提示（已中止/已放行/次数用尽）的自动隐藏计时
        if (!rerollBarTimer) hideRerollBar();
        return;
    }
    const max = maxRerolls();
    const phase = record.used > 0
        ? `第 ${record.used}/${max} 次已发起`
        : `准备第 ${Math.min(record.used + 1, max)}/${max} 次`;
    showRerollBar('busy', `第 ${record.messageId} 层${rerollReasonText(record.reason)}，自动全流程重roll中（${phase}）`, 0);
}

function abortRerollChain({ alreadyStopped = false } = {}) {
    const record = state.reroll;
    if (!record || record.chatKey !== currentChatKey() || record.cancelled) return;
    record.cancelled = true;

    // 助手 V3.4+：取消待发送定时器并停在发送前；旧版只能由拦截器吞掉迟到的自动发送
    let helperAborted = false;
    let helperResult = null;
    try {
        const api = window.RerollHelper;
        if (api && typeof api.abort === 'function') {
            helperResult = api.abort();
            helperAborted = helperResult !== false;
            // 'sent'：自动发送已点出、MESSAGE_SENT 可能还在存档后路上，保留重发标记，
            // 让拦截器把这次迟到生成当作本链收尾吞掉，绝不再触发重roll
            if (helperAborted && helperResult !== 'sent') record.awaitResend = false;
        }
    } catch (error) {
        log('helper abort error', error);
    }

    for (const cancel of [...state.waitCancels]) {
        try { cancel(); } catch { /* noop */ }
    }
    state.waitCancels.clear();

    const stopped = alreadyStopped ? true : stopLiveGeneration();
    log('reroll aborted by user', record.used, { helperResult, stopped });
    refreshRerollUi();
    showRerollBar(
        'info',
        '已中止自动全流程重roll：剩余次数作废，AI 已交还给你，请手动处理',
        6000,
    );
}

function isPendingFor(messageId) {
    const pending = state.pending;
    if (!pending) return false;
    if (pending.messageId !== Number(messageId)) return false;
    if (pending.chatKey !== currentChatKey()) return false;
    // 不按经过时间失效：数据库子AI/后台定时器限流会让“发送→拦截”耗时不可控，
    // 但拦截与本条用户消息处于同一次生成流程，pending 由拦截消费、换聊/新发送重置
    return true;
}

function onMessageSent(messageId) {
    const context = getCtx();
    const message = context?.chat?.[messageId];
    if (!message || !message.is_user) return;
    // 助手删楼重发后楼层索引不变；仅期望窗口内的自动重发保留计数，其余发送视为新尝试
    // 不比对 mes 文本：数据库插件会在发送后向 mes 追加 <act> 等内容，重发前后文本必然不同
    const record = rerollRecordFor(messageId);
    if (state.reroll) {
        if (record && record.awaitResend && Date.now() - record.awaitResendAt <= REROLL_RESEND_WINDOW_MS) {
            record.awaitResend = false;
            refreshRerollUi();
        } else {
            state.reroll = null;
            hideRerollBar();
        }
    }
    state.pending = {
        messageId: Number(messageId),
        chatKey: currentChatKey(),
        at: Date.now(),
    };
    log('pending user send', state.pending);
}

function onChatChanged() {
    state.pending = null;
    state.reroll = null;
    state.chatKey = currentChatKey();
    hideRerollBar();
    log('chat changed', state.chatKey);
}

function onGenerationStopped() {
    const record = state.reroll;
    if (!record || record.cancelled) return;
    if (record.chatKey !== currentChatKey()) return;
    // 只处理重roll已发出后的真实生成；助手发送前的内部流程没有生成，避免被其他扩展的 stop 误伤
    if (record.awaitResend || record.used <= 0) return;
    log('generation stopped by user, abort reroll chain');
    abortRerollChain({ alreadyStopped: true });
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

        // 已中止链的迟到生成（旧版助手的自动重发、发送在途竞态）：静默拦下，绝不再开新链
        const cancelledRecord = rerollRecordFor(messageId);
        if (cancelledRecord?.cancelled) {
            log('cancelled chain generation blocked', messageId);
            // 这次迟到生成已被消费：下一次发送按全新尝试处理，墓碑保留到那次发送再清除
            cancelledRecord.awaitResend = false;
            state.pending = null;
            abort(true);
            return;
        }

        if (!isPlotChat(context.chat)) {
            state.pending = null;
            return;
        }

        state.chatKeyAtStart = currentChatKey();
        const result = await waitForPanelBadge(messageId);
        state.pending = null;

        // 等待期间用户点了中止：中止结论优先于面板判定与总开关
        if (rerollRecordFor(messageId)?.cancelled) {
            log('abort won over gate verdict', messageId);
            abort(true);
            return;
        }
        if (!settings().enabled) return;

        if (!result) {
            log('no panel/badge, blocked', messageId);
            showBlockedToast();
            abort(true);
            maybeAutoReroll(messageId, 'nopanel');
            return;
        }

        if (result.complete === '1') {
            log('allowed', messageId);
            const record = rerollRecordFor(messageId);
            if (record) {
                const used = record.used;
                state.reroll = null;
                refreshRerollUi();
                if (used > 0) {
                    showRerollBar('ok', `第 ${Number(messageId)} 层重roll后推进成功，已放行（用了 ${used} 次）`, 6000);
                }
            }
            return;
        }

        log('blocked', messageId, result.complete, result.failed);
        showBlockedToast();
        abort(true);
        maybeAutoReroll(messageId, 'failed');
    } catch (error) {
        log('gate error, fail-open', error);
    }
}

globalThis.PlotAdvanceGate_interceptGeneration = interceptGeneration;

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
                        <span>启用推进闸门</span>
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
                        <span>等徽章出现</span>
                        <input id="pag-timeout" type="number" min="500" max="10000" step="100">
                        <span>ms</span>
                    </div>
                    <label class="checkbox_label" for="pag-auto-reroll">
                        <input id="pag-auto-reroll" type="checkbox">
                        <span>拦截后自动全流程重roll（需重roll助手V3.2+）</span>
                    </label>
                    <label class="checkbox_label" for="pag-reroll-no-panel">
                        <input id="pag-reroll-no-panel" type="checkbox">
                        <span>无面板时也自动重roll</span>
                    </label>
                    <div class="pag-row">
                        <span>重roll次数上限</span>
                        <input id="pag-max-rerolls" type="number" min="1" max="5" step="1">
                        <span>次</span>
                        <button type="button" id="pag-help-toggle" class="pag-help-toggle" title="显示说明">!</button>
                    </div>
                    <small id="pag-help" class="pag-help">剧情聊天中，AI 回复前检查最新用户楼层的推进面板：无面板或推进失败则拦截，推进成功则放行。开启自动重roll后，拦截会调用重roll助手的全流程重roll自动重试，次数用尽后停留拦截。重roll期间可点状态条上的「中止」：立即停止当前生成、作废剩余次数并把 AI 交还给你；中止后下一次手动发送仍按本规则检查面板。关闭“启用推进闸门”后扩展完全不介入。</small>
                </div>
            </div>
        </div>`;
    $(container).append(html);

    $('#pag-enabled').prop('checked', !!config.enabled).on('change', function () {
        config.enabled = this.checked;
        if (config.enabled) startupGate(); else shutdownGate();
        updateSettingsAvailability();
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
    $('#pag-auto-reroll').prop('checked', !!config.autoReroll).on('change', function () {
        config.autoReroll = this.checked;
        if (!this.checked) {
            state.reroll = null;
            refreshRerollUi();
        }
        saveSettingsDebounced();
    });
    $('#pag-reroll-no-panel').prop('checked', !!config.rerollOnNoPanel).on('change', function () {
        config.rerollOnNoPanel = this.checked;
        saveSettingsDebounced();
    });
    $('#pag-max-rerolls').val(Number(config.maxRerolls) || DEFAULTS.maxRerolls).on('change', function () {
        config.maxRerolls = Math.min(5, Math.max(1, Number(this.value) || DEFAULTS.maxRerolls));
        this.value = config.maxRerolls;
        refreshRerollUi();
        saveSettingsDebounced();
    });
    $('#pag-help-toggle').on('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        $('#pag-help').toggleClass('pag-help-show');
        $(this).toggleClass('pag-help-open').attr('title', $('#pag-help').hasClass('pag-help-show') ? '隐藏说明' : '显示说明');
    });
    updateSettingsAvailability();
}

function updateSettingsAvailability() {
    const $ = window.jQuery;
    if (!$ || !$('#pag-settings').length) return;
    const enabled = !!settings().enabled;
    $('#pag-settings input, #pag-settings button').not('#pag-enabled, #pag-help-toggle').prop('disabled', !enabled);
    $('#pag-settings').toggleClass('pag-off', !enabled);
    if (enabled) {
        refreshRerollUi();
    } else {
        hideRerollBar();
    }
}

const gateListeners = [
    [event_types.MESSAGE_SENT, onMessageSent],
    [event_types.CHAT_CHANGED, onChatChanged],
    [event_types.GENERATION_STOPPED, onGenerationStopped],
];

function attachGateListeners() {
    for (const [event, handler] of gateListeners) {
        eventSource.removeListener(event, handler);
        eventSource.on(event, handler);
    }
}

function detachGateListeners() {
    for (const [event, handler] of gateListeners) {
        eventSource.removeListener(event, handler);
    }
}

function startupGate() {
    attachGateListeners();
    state.chatKey = currentChatKey();
    refreshRerollUi();
    log('gate enabled');
}

function shutdownGate() {
    detachGateListeners();
    state.pending = null;
    state.chatKeyAtStart = '';
    state.reroll = null;
    for (const cancel of [...state.waitCancels]) {
        try { cancel(); } catch { /* noop */ }
    }
    state.waitCancels.clear();
    removeRerollBar();
    log('gate disabled, runtime torn down');
}

if (settings().enabled) {
    attachGateListeners();
}

if (window.jQuery) {
    window.jQuery(() => {
        initSettingsUI();
        window.setTimeout(initSettingsUI, 1000);
    });
}
eventSource.on(event_types.APP_READY, () => initSettingsUI());