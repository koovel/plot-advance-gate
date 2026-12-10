// 推进闸门：AI 回复前，检查最新用户楼层的推进面板。
// 有面板且成功 → 放行；有面板且失败 → 拦截；无面板 → 拦截。
// 拦截后可调用重roll助手（V3.2+，推荐 V3.5）的全流程重roll自动重试，次数按条计数、有上限。
// 支持点击酒馆原生停止按钮时跳过本轮（不弹窗、不重roll、立即解锁界面）。
import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, eventSource, event_types, stopGeneration, isGenerating } from '../../../../script.js';

const SETTINGS_KEY = 'plotAdvanceGate';
const BADGE_SELECTOR = '.dm-status-badge[data-complete]';
const PANEL_ROOT_SELECTOR = '[id="main-app"]';
// 仅用于兼容未提供生命周期回调的旧版重roll助手（V3.2~V3.4）
const LEGACY_RESEND_WINDOW_MS = 180000;
// 重roll助手点发送后，若超过该时长连 GENERATION_STARTED 都没收到，说明发送被互斥锁/校验吞掉
const SEND_START_WATCHDOG_MS = 2500;
// 前端推进面板多次重绘防抖：看到失败徽章后短暂停留复核，避免首次半成品渲染误杀
const FAIL_BADGE_CONFIRM_MS = 200;
// 推进刚收尾瞬间点击原生停止的极短竞态窗口
const NATIVE_STOP_RACE_MS = 2000;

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
    skipOnNativeStop: true,
});

const ACTIVE_CHAIN_PHASES = new Set(['scheduled', 'helper_running', 'sending', 'generating', 'waiting_panel']);

const state = {
    pending: null,
    chatKey: '',
    reroll: null,
    rerollSeq: 0,
    rerollBusy: false,
    waitCancels: new Set(),
    nativeStop: null,
    selfStopping: false,
    helperClickingSend: false,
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

function isElementVisible(el) {
    if (!el) return false;
    return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
}

function isGeneratingNow() {
    const stopEl = document.getElementById('mes_stop');
    const stopVisible = isElementVisible(stopEl);
    const bodyGenerating = document.body?.dataset?.generating === 'true';
    let hostGenerating = false;
    try {
        hostGenerating = typeof isGenerating === 'function' && isGenerating() === true;
    } catch { /* noop */ }
    return stopVisible || bodyGenerating || hostGenerating;
}

function isPlotChat(chat, messageId) {
    const chatKey = currentChatKey();
    // 已经在当前聊天的重roll链中，必定属于剧情聊天（避免新对话首轮清理 Plot 缓存后漏判）
    if (state.reroll && state.reroll.chatKey === chatKey && !state.reroll.cancelled) {
        return true;
    }
    if (Array.isArray(chat) && chat.slice(-6).some(message => message && (message.qrf_plot || message.qrf_plot_tasks || message.qrf_plot_preset))) {
        return true;
    }
    // 兜底：若当前用户楼层 DOM 已渲染出推进面板根元素或状态徽章，同样视为剧情聊天
    if (messageId !== undefined && messageId !== null) {
        const scanned = scanPanelInMessage(messageId);
        if (scanned.root || scanned.badge) return true;
    }
    return false;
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
// 所以不用轮询，改为楼层 DOM / iframe load / 文档 MutationObserver 事件驱动，定时器只做失败兜底。
// 对 data-complete="1" 立即放行；对 data-complete!="1" 增加短暂稳定复核，防止多次 repaint 闪断误杀。
function waitForPanelBadge(messageId, chatKeyAtStart) {
    const config = settings();
    const panelWaitMs = Math.max(0, Number(config.plotWaitMs) || 0);
    const badgeWaitMs = Math.max(500, Number(config.timeoutMs) || 0);

    return new Promise(resolve => {
        let done = false;
        let stage = 'panel';
        const panelDeadline = Date.now() + panelWaitMs;
        let badgeDeadline = 0;
        let timer = null;
        let timerTargetDeadline = -1;
        let failConfirmTimer = null;
        let lastFailState = null;
        let scanScheduled = false;
        let mesEl = null;
        let mesObserver = null;
        const docObservers = new Map();
        const frameLoadHandlers = new Map();
        const eventHandlers = [];

        const clearFailConfirm = () => {
            if (failConfirmTimer) clearTimeout(failConfirmTimer);
            failConfirmTimer = null;
            lastFailState = null;
        };

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            timer = null;
            clearFailConfirm();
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

        const alive = () => settings().enabled && (!chatKeyAtStart || currentChatKey() === chatKeyAtStart);

        const armTimer = () => {
            const deadline = stage === 'badge' ? badgeDeadline : panelDeadline;
            if (timer && timerTargetDeadline === deadline) return;
            if (timer) clearTimeout(timer);
            timerTargetDeadline = deadline;
            timer = setTimeout(() => {
                timer = null;
                timerTargetDeadline = -1;
                scan();
                if (!done) finish(lastFailState || null);
            }, Math.max(0, deadline - Date.now()));
        };

        const scheduleScan = () => {
            if (done || scanScheduled) return;
            scanScheduled = true;
            Promise.resolve().then(() => {
                scanScheduled = false;
                scan();
            });
        };

        const watchMessage = el => {
            if (mesEl === el) return;
            mesEl = el;
            mesObserver?.disconnect();
            mesObserver = new MutationObserver(scheduleScan);
            mesObserver.observe(el, { childList: true, subtree: true });
        };

        const watchFrames = docs => {
            for (const { frame, doc } of docs) {
                if (!frameLoadHandlers.has(frame)) {
                    const handler = () => scheduleScan();
                    frameLoadHandlers.set(frame, handler);
                    frame.addEventListener('load', handler);
                }
                if (!docObservers.has(doc)) {
                    const observer = new MutationObserver(scheduleScan);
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
            watchFrames(result.docs);

            if (result.badge) {
                const badgeState = readBadgeState(result.badge);
                if (badgeState.complete === '1') {
                    clearFailConfirm();
                    return finish(badgeState);
                }
                // 看到失败徽章：做短暂稳定复核，防止前端多次 repaint 时把半成品误判为失败
                lastFailState = badgeState;
                if (!failConfirmTimer) {
                    const currentDeadline = stage === 'badge' ? badgeDeadline : (Date.now() + badgeWaitMs);
                    const delay = Math.min(FAIL_BADGE_CONFIRM_MS, Math.max(0, currentDeadline - Date.now()));
                    failConfirmTimer = setTimeout(() => {
                        failConfirmTimer = null;
                        if (done) return;
                        if (!alive()) return finish(null);
                        const recheck = scanPanelInMessage(messageId);
                        if (recheck.badge) {
                            return finish(readBadgeState(recheck.badge));
                        }
                        finish(lastFailState || null);
                    }, delay);
                }
            }

            if (result.root && stage === 'panel') {
                stage = 'badge';
                badgeDeadline = Date.now() + badgeWaitMs;
            }
            armTimer();
        }

        for (const event of [event_types.USER_MESSAGE_RENDERED, event_types.MESSAGE_UPDATED]) {
            const handler = id => { if (Number(id) === Number(messageId)) scheduleScan(); };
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

function maxRerolls() {
    return Math.min(5, Math.max(1, Number(settings().maxRerolls) || DEFAULTS.maxRerolls));
}

function clearSendWatchdog(record) {
    if (record?.sendWatchdog) {
        clearTimeout(record.sendWatchdog);
        record.sendWatchdog = null;
    }
}

function clearRerollState({ hideBar = true } = {}) {
    if (state.reroll) {
        clearSendWatchdog(state.reroll);
    }
    state.reroll = null;
    state.rerollBusy = false;
    if (hideBar) hideRerollBar();
}

function rerollRecordFor(messageId) {
    const record = state.reroll;
    if (!record) return null;
    if (record.chatKey !== currentChatKey()) return null;
    if (record.messageId !== Number(messageId)) return null;
    return record;
}

function currentChatReroll() {
    const record = state.reroll;
    if (!record) return null;
    if (record.chatKey !== currentChatKey()) return null;
    return record;
}

function maybeAutoReroll(messageId, reason, chatKeyAtStart) {
    const config = settings();
    if (!config.enabled) return;
    if (!config.autoReroll) return;
    if (reason === 'nopanel' && !config.rerollOnNoPanel) return;
    if (state.rerollBusy) return;
    if (chatKeyAtStart && currentChatKey() !== chatKeyAtStart) return;

    const existing = rerollRecordFor(messageId);
    if (existing?.cancelled) {
        log('reroll cancelled by user');
        refreshRerollUi();
        showRerollBar('info', '已中止自动全流程重roll，AI 已交还给你，请手动处理', 6000);
        return;
    }

    const used = existing?.used || 0;
    const max = maxRerolls();
    if (used >= max) {
        log('reroll exhausted', used, max);
        clearRerollState({ hideBar: false });
        showRerollBar('error', `第 ${Number(messageId)} 层自动全流程重roll次数已用尽（${used}/${max}），已拦截，请手动处理`, 8000);
        return;
    }

    const api = window.RerollHelper;
    if (!api || typeof api.fullReroll !== 'function') {
        log('reroll api missing');
        notifyReroll('未检测到重roll助手接口（需V3.2+，推荐V3.5），仅拦截', 'warning');
        return;
    }

    const chatKey = currentChatKey();
    const chain = existing || {
        id: ++state.rerollSeq,
        chatKey,
        messageId: Number(messageId),
        used: 0,
        reason,
        phase: 'scheduled',
        genStarted: false,
        sendArmedAt: 0,
        sendWatchdog: null,
        cancelled: false,
        cancelledAt: 0,
        hadSentWhenCancelled: false,
        usesHooks: false,
    };
    chain.reason = reason;
    chain.phase = 'scheduled';
    chain.genStarted = false;
    clearSendWatchdog(chain);

    state.reroll = chain;
    state.rerollBusy = true;
    refreshRerollUi();
    setTimeout(() => runAutoReroll(chain, api, max), 300);
}

// 适配数据库关闭伪装等待：精准点击「剧情规划」通知气泡中的「终止」按钮
function clickShujukuPlotAbortButton() {
    try {
        const bubbles = document.querySelectorAll('.acu-notice-bubble');
        for (const bubble of bubbles) {
            const text = bubble.textContent || '';
            if (!text.includes('剧情规划') && !text.includes('读取过往的记忆')) continue;
            const buttons = bubble.querySelectorAll('button.acu-notice-bubble__action.is-danger, button.acu-notice-bubble__action');
            for (const btn of buttons) {
                if (btn.disabled) continue;
                if ((btn.textContent || '').includes('终止')) {
                    btn.click();
                    log('clicked shujuku plot abort button');
                    return true;
                }
            }
        }
    } catch (error) {
        log('click shujuku plot abort failed', error);
    }
    return false;
}

// 统一停止入口：同时兼容数据库“关闭伪装等待”（点通知气泡终止）与“开启伪装等待”（点 #mes_stop 真实 click）以及酒馆原生停止
function stopLiveGenerationAndPlot() {
    let stoppedPlot = false;
    let stoppedHost = false;
    state.selfStopping = true;
    try {
        stoppedPlot = clickShujukuPlotAbortButton();

        const stopEl = document.getElementById('mes_stop');
        if (isElementVisible(stopEl)) {
            stopEl.click();
            stoppedHost = true;
        } else if (isGeneratingNow()) {
            stoppedHost = stopGeneration() === true;
        }
    } catch (error) {
        log('stop generation failed', error);
    } finally {
        setTimeout(() => { state.selfStopping = false; }, 0);
    }
    return { stoppedPlot, stoppedHost };
}

function armSendWatchdog(chain, max) {
    clearSendWatchdog(chain);
    chain.sendWatchdog = setTimeout(() => {
        chain.sendWatchdog = null;
        if (state.reroll !== chain || chain.cancelled) return;
        if (chain.phase !== 'sending' || chain.genStarted) return;
        // 超过 2.5s 连 GENERATION_STARTED 都没收到，说明发送被互斥锁或空框拦住了，退回本次计数并清理残留
        chain.used = Math.max(0, chain.used - 1);
        log('send watchdog triggered: generation never started, reverting count', chain.used, max);
        clearRerollState({ hideBar: false });
        showRerollBar('error', '自动重roll触发发送未响应，已取消剩余自动重roll，请手动发送', 7000);
    }, SEND_START_WATCHDOG_MS);
}

async function runAutoReroll(chain, api, max) {
    try {
        const start = Date.now();
        // 同时等待酒馆退出生成状态 & 重roll助手退出短暂解锁忙态（避免 1 秒锁/快失败断链）
        while (isGeneratingNow() || (typeof api.isBusy === 'function' && api.isBusy())) {
            if (!settings().enabled || !settings().autoReroll) {
                if (state.reroll === chain) clearRerollState();
                return;
            }
            if (state.reroll !== chain || chain.cancelled) return;
            if (currentChatKey() !== chain.chatKey) {
                if (state.reroll === chain) clearRerollState();
                return;
            }
            if (Date.now() - start > 5000) {
                const reason = isGeneratingNow() ? '生成状态未结束，取消自动重roll' : '重roll助手正忙，取消自动重roll';
                notifyReroll(reason, 'warning');
                if (state.reroll === chain) clearRerollState();
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        if (!settings().enabled || !settings().autoReroll || currentChatKey() !== chain.chatKey) {
            if (state.reroll === chain) clearRerollState();
            return;
        }
        if (state.reroll !== chain || chain.cancelled) {
            log('reroll aborted before start');
            return;
        }

        chain.phase = 'helper_running';
        const supportsHooks = api.supportsHooks === true;
        chain.usesHooks = supportsHooks;
        refreshRerollUi();

        const hooks = supportsHooks ? {
            onBeforeSend: () => {
                state.helperClickingSend = true;
                if (state.reroll !== chain || chain.cancelled) return;
                chain.used += 1;
                chain.phase = 'sending';
                chain.genStarted = false;
                chain.sendArmedAt = Date.now();
                log('reroll sending (hooks)', chain.used, max);
                refreshRerollUi();
            },
            onSent: () => {
                setTimeout(() => { state.helperClickingSend = false; }, 0);
                if (state.reroll !== chain || chain.cancelled) return;
                armSendWatchdog(chain, max);
                refreshRerollUi();
            },
            onFailed: reason => {
                state.helperClickingSend = false;
                if (state.reroll !== chain || chain.cancelled) return;
                log('reroll helper failed asynchronously', reason);
                clearRerollState({ hideBar: false });
                const msg = reason === 'safety_check_rejected'
                    ? '自动重roll被助手安全校验拒绝，请手动处理'
                    : '自动重roll中途失败，未扣除剩余次数，请手动处理';
                showRerollBar('error', msg, 7000);
            },
            onAborted: reason => {
                state.helperClickingSend = false;
                log('reroll helper aborted', reason);
                if (reason === 'chat_changed' && state.reroll === chain) {
                    clearRerollState();
                }
            },
        } : null;

        const started = supportsHooks ? api.fullReroll(hooks) : api.fullReroll();
        if (!started || state.reroll !== chain || chain.cancelled) {
            if (!started && state.reroll === chain && !chain.cancelled) {
                log('reroll rejected by helper');
                clearRerollState({ hideBar: false });
                notifyReroll('自动重roll被助手安全校验拒绝，请手动处理', 'warning');
                hideRerollBar();
            }
            return;
        }

        if (!supportsHooks) {
            // 兼容旧版助手（V3.2~V3.4）
            chain.used += 1;
            chain.phase = 'sending';
            chain.genStarted = false;
            chain.sendArmedAt = Date.now();
            log('reroll started (legacy helper)', chain.used, max);
            refreshRerollUi();
        }
    } catch (error) {
        log('reroll error', error);
        if (state.reroll === chain && !chain.cancelled) {
            clearRerollState();
        }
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
    // 只要链仍在执行中（包括最后一次如 1/1、2/2），状态条与中止按钮均保持可见
    return ACTIVE_CHAIN_PHASES.has(record.phase);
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
    abortBtn.title = '立即停止当前推进/生成和剩余重roll，把 AI 交还给你';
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
    const nextNum = Math.min(record.used + 1, max);
    let phaseText = `准备第 ${nextNum}/${max} 次`;
    if (record.phase === 'helper_running') {
        phaseText = `第 ${nextNum}/${max} 次准备重发中`;
    } else if (record.phase === 'sending' || record.phase === 'generating') {
        phaseText = `第 ${Math.max(1, record.used)}/${max} 次已发起，等待推进`;
    } else if (record.phase === 'waiting_panel') {
        phaseText = `第 ${Math.max(1, record.used)}/${max} 次检查推进面板中`;
    }
    showRerollBar('busy', `第 ${record.messageId} 层${rerollReasonText(record.reason)}，自动全流程重roll中（${phaseText}）`, 0);
}

function abortRerollChain({ alreadyStopped = false, silentBar = false, customBarText = '' } = {}) {
    const record = state.reroll;
    if (!record || record.chatKey !== currentChatKey() || record.cancelled) return;
    const prevPhase = record.phase;
    clearSendWatchdog(record);
    record.cancelled = true;
    record.cancelledAt = Date.now();
    record.phase = 'cancelled';
    state.rerollBusy = false;

    let helperResult = null;
    try {
        const api = window.RerollHelper;
        if (api && typeof api.abort === 'function') {
            helperResult = api.abort(silentBar ? 'silent' : 'abort');
        }
    } catch (error) {
        log('helper abort error', error);
    }

    const wasSent = ['sending', 'generating', 'waiting_panel'].includes(prevPhase) || helperResult === 'sent';
    record.hadSentWhenCancelled = wasSent && helperResult !== 'cancelled' && helperResult !== 'cancelling';

    for (const cancel of [...state.waitCancels]) {
        try { cancel(); } catch { /* noop */ }
    }
    state.waitCancels.clear();

    const stopResult = alreadyStopped ? { stoppedPlot: false, stoppedHost: true } : stopLiveGenerationAndPlot();
    log('reroll aborted', record.used, { prevPhase, helperResult, stopResult, hadSentWhenCancelled: record.hadSentWhenCancelled });

    if (silentBar) {
        hideRerollBar();
    } else {
        showRerollBar(
            'info',
            customBarText || '已中止自动全流程重roll：剩余次数作废，AI 已交还给你，请手动处理',
            5000,
        );
    }
}

function isSuppressedByNativeStop(chatKeyAtStart, pending) {
    if (!settings().skipOnNativeStop) return false;
    const stop = state.nativeStop;
    if (!stop) return false;
    if (stop.chatKey !== chatKeyAtStart) return false;
    if (pending && stop.at >= pending.at) return true;
    if (pending && pending.at - stop.at <= NATIVE_STOP_RACE_MS) return true;
    return false;
}

function handleNativeStop(source) {
    if (!settings().enabled) return;
    const chatKey = currentChatKey();
    const hasActiveChain = rerollChainActive();
    const hasLiveWork = !!(state.pending || state.waitCancels.size > 0 || hasActiveChain || isGeneratingNow());
    if (!hasLiveWork) return;

    log('native stop detected', { source, hasActiveChain, waiting: state.waitCancels.size });

    if (settings().skipOnNativeStop) {
        state.nativeStop = {
            chatKey,
            at: Date.now(),
            source,
            messageId: state.pending?.messageId ?? state.reroll?.messageId ?? null,
        };

        for (const cancel of [...state.waitCancels]) {
            try { cancel(); } catch { /* noop */ }
        }
        state.waitCancels.clear();

        if (hasActiveChain) {
            abortRerollChain({
                alreadyStopped: true,
                customBarText: '检测到手动停止，已跳过本轮并中止剩余自动重roll',
            });
        }
        return;
    }

    // 即使关闭了“点原生停止跳过本轮”，处于自动重roll链中时仍应安全中止剩余次数
    if (hasActiveChain) {
        abortRerollChain({ alreadyStopped: true });
    }
}

function isPendingFor(messageId) {
    const pending = state.pending;
    if (!pending) return false;
    if (pending.messageId !== Number(messageId)) return false;
    if (pending.chatKey !== currentChatKey()) return false;
    return true;
}

// 捕获用户真实的手动发送动作（isTrusted === true）：
// 1. 解除上一轮“原生停止”跳过标记，使本轮恢复正常检查；
// 2. 清理上一轮被数据库拦停或已中止的残留重roll链，绝不吞掉用户新一次手动发送的次数。
function onUserManualSendIntent(source) {
    if (!settings().enabled) return;
    if (state.helperClickingSend) return;
    const ta = document.getElementById('send_textarea');
    const hasInput = !!String(ta?.value || '').trim();
    const record = currentChatReroll();

    if (state.nativeStop) {
        log('clearing native stop suppression on manual send', source);
        state.nativeStop = null;
    }
    if (!record) return;

    // 已中止的墓碑，或上一次自动重roll发出后被数据库拦停回退到输入框、用户现在手动点发：立刻重置为全新一轮
    if (record.cancelled || (hasInput && ['sending', 'generating', 'waiting_panel'].includes(record.phase))) {
        log('resetting previous reroll chain on user manual send', { source, prevPhase: record.phase, cancelled: record.cancelled });
        clearRerollState();
    }
}

function onDocumentClickCapture(event) {
    if (!settings().enabled) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    // 1. 监听用户点击酒馆原生停止按钮（含按 Esc 触发的 #mes_stop click）
    if (target.closest('#mes_stop, .mes_stop')) {
        if (!state.selfStopping) {
            handleNativeStop('mes_stop_click');
        }
        return;
    }

    // 2. 监听用户点击数据库「剧情规划」通知气泡上的「终止」按钮
    const acuDangerBtn = target.closest('.acu-notice-bubble .acu-notice-bubble__action.is-danger, .acu-notice-bubble .acu-notice-bubble__action');
    if (acuDangerBtn && !state.selfStopping) {
        const bubble = acuDangerBtn.closest('.acu-notice-bubble');
        const bubbleText = bubble?.textContent || '';
        if ((bubbleText.includes('剧情规划') || bubbleText.includes('读取过往的记忆')) && (acuDangerBtn.textContent || '').includes('终止')) {
            handleNativeStop('acu_plot_stop');
            return;
        }
    }

    // 3. 监听用户真实手动点击发送按钮
    if (event.isTrusted && target.closest('#send_but')) {
        onUserManualSendIntent('send_but_click');
    }
}

function onDocumentKeydownCapture(event) {
    if (!settings().enabled) return;
    if (!event.isTrusted) return;
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    const target = event.target;
    if (!target || target.id !== 'send_textarea') return;
    onUserManualSendIntent('textarea_enter');
}

function onGenerationStarted(type, params, dryRun) {
    if (dryRun) return;
    if (type === 'quiet' || (params && typeof params.quiet_prompt === 'string' && params.quiet_prompt.trim())) return;

    const record = currentChatReroll();
    if (record && !record.cancelled && record.phase === 'sending') {
        clearSendWatchdog(record);
        record.genStarted = true;
        record.phase = 'generating';
        log('reroll generation started', { id: record.id, used: record.used });
        refreshRerollUi();
    }
}

function onGenerationEnded() {
    const record = currentChatReroll();
    if (!record || record.cancelled) return;
    // 开启伪装等待时，若数据库在 MESSAGE_SENT 之前就因推进失败拦停了发送，会在这里收到 GENERATION_ENDED
    if (record.phase === 'generating' && !state.pending) {
        log('generation ended before MESSAGE_SENT (plot likely blocked by upstream), clearing reroll chain');
        clearRerollState({ hideBar: false });
        showRerollBar('info', '推进未发出（可能已被数据库中止或失败），自动重roll已结束', 5000);
    }
}

function onMessageSent(messageId) {
    const context = getCtx();
    const message = context?.chat?.[messageId];
    if (!message || !message.is_user) return;

    const chatKey = currentChatKey();
    const record = currentChatReroll();
    let matchedChainId = 0;

    if (record) {
        const legacyExpired = !record.usesHooks && record.sendArmedAt > 0 && (Date.now() - record.sendArmedAt > LEGACY_RESEND_WINDOW_MS);
        if (record.cancelled) {
            if (record.hadSentWhenCancelled) {
                // 已中止链的迟到发送（无论耗时多久，只要中间没发生新的手动发送都精准吞掉）
                record.messageId = Number(messageId);
                record.hadSentWhenCancelled = false;
                matchedChainId = record.id;
            } else {
                clearRerollState();
            }
        } else if ((record.phase === 'sending' || record.phase === 'generating') && !legacyExpired) {
            // 本次自动重roll正式落地：不再受 180 秒窗口限制，且同步更新楼层号防偏移重置
            clearSendWatchdog(record);
            record.messageId = Number(messageId);
            record.phase = 'waiting_panel';
            matchedChainId = record.id;
            refreshRerollUi();
        } else {
            clearRerollState();
        }
    } else if (state.reroll) {
        clearRerollState();
    }

    // 非自动重roll的新发送，且不在原生停止的毫秒级竞态窗内：自动清除旧原生停止标记
    if (!matchedChainId && state.nativeStop) {
        const elapsed = Date.now() - state.nativeStop.at;
        if (state.nativeStop.chatKey !== chatKey || elapsed > NATIVE_STOP_RACE_MS) {
            state.nativeStop = null;
        }
    }

    state.pending = {
        messageId: Number(messageId),
        chatKey,
        at: Date.now(),
        chainId: matchedChainId,
    };
    log('pending user send', state.pending);
}

function onChatChanged() {
    state.pending = null;
    state.nativeStop = null;
    const prevChain = state.reroll;
    clearRerollState();
    if (prevChain && !prevChain.cancelled) {
        try {
            window.RerollHelper?.abort?.('chat_changed');
        } catch { /* noop */ }
    }
    state.chatKey = currentChatKey();
    log('chat changed', state.chatKey);
}

function onGenerationStopped() {
    if (state.selfStopping) return;
    handleNativeStop('generation_stopped');
}

async function interceptGeneration(coreChat, contextSize, abort, type) {
    const config = settings();
    if (!config.enabled) return;
    if (type !== 'normal') return;

    const context = getCtx();
    if (!context || !Array.isArray(context.chat) || context.chat.length === 0) return;
    if (config.skipGroups && context.groupId) return;

    const messageId = context.chat.length - 1;
    const message = context.chat[messageId] || coreChat?.[coreChat.length - 1];
    if (!message || !message.is_user || message.is_system) return;
    if (!isPendingFor(messageId)) return;

    const currentPending = state.pending;
    const chatKeyAtStart = currentChatKey();

    try {
        // 1. 用户已点击原生停止按钮：本轮插件静默不生效，同时配合原生停止立刻结束本次生成、恢复发送按钮
        if (isSuppressedByNativeStop(chatKeyAtStart, currentPending)) {
            log('suppressed by native stop before wait', messageId);
            abort(true);
            return;
        }

        // 2. 已中止链的迟到生成：静默拦下，绝不再开新链
        const cancelledRecord = rerollRecordFor(messageId);
        if (cancelledRecord?.cancelled) {
            log('cancelled chain generation blocked', messageId);
            cancelledRecord.hadSentWhenCancelled = false;
            abort(true);
            return;
        }

        if (!isPlotChat(context.chat, messageId)) {
            return;
        }

        const result = await waitForPanelBadge(messageId, chatKeyAtStart);

        // 等待期间切换了聊天：静默退出，绝不误弹“推进失败”
        if (currentChatKey() !== chatKeyAtStart) {
            log('chat changed during wait, ignoring verdict', messageId);
            return;
        }

        // 等待期间用户点击了酒馆原生停止按钮：本轮插件完全不生效（不弹窗、不重roll），立即解锁界面
        if (isSuppressedByNativeStop(chatKeyAtStart, currentPending)) {
            log('suppressed by native stop during wait', messageId);
            abort(true);
            return;
        }

        // 等待期间用户点了闸门「中止」：中止结论优先于面板判定与总开关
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
            maybeAutoReroll(messageId, 'nopanel', chatKeyAtStart);
            return;
        }

        if (result.complete === '1') {
            log('allowed', messageId);
            const record = rerollRecordFor(messageId);
            if (record) {
                const used = record.used;
                clearRerollState({ hideBar: false });
                if (used > 0) {
                    showRerollBar('ok', `第 ${Number(messageId)} 层重roll后推进成功，已放行（用了 ${used} 次）`, 6000);
                } else {
                    hideRerollBar();
                }
            }
            return;
        }

        log('blocked', messageId, result.complete, result.failed);
        showBlockedToast();
        abort(true);
        maybeAutoReroll(messageId, 'failed', chatKeyAtStart);
    } catch (error) {
        log('gate error, fail-open', error);
    } finally {
        if (state.pending === currentPending) {
            state.pending = null;
        }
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
                    <label class="checkbox_label" for="pag-skip-native-stop">
                        <input id="pag-skip-native-stop" type="checkbox">
                        <span>点酒馆原生停止按钮时本轮不生效</span>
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
                        <span>拦截后自动全流程重roll（推荐重roll助手V3.5）</span>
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
                    <small id="pag-help" class="pag-help">剧情聊天中，AI 回复前检查最新用户楼层的推进面板：无面板或推进失败则拦截，推进成功则放行。开启自动重roll后，拦截会调用重roll助手的全流程重roll自动重试，次数用尽后停留拦截。重roll期间可点状态条上的「中止」：立即停止当前推进/生成、作废剩余次数并把 AI 交还给你。开启“点酒馆原生停止按钮时本轮不生效”后，点击酒馆停止按钮（或按 Esc）会立刻跳过本轮等待、不弹窗、不自动重roll；下一次手动发送自动恢复。关闭“启用推进闸门”后扩展完全不介入。</small>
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
    $('#pag-skip-native-stop').prop('checked', !!config.skipOnNativeStop).on('change', function () {
        config.skipOnNativeStop = this.checked;
        if (!this.checked) state.nativeStop = null;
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
            try { window.RerollHelper?.abort?.('silent'); } catch { /* noop */ }
            clearRerollState();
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
    [event_types.GENERATION_STARTED, onGenerationStarted],
    [event_types.GENERATION_ENDED, onGenerationEnded],
    [event_types.GENERATION_STOPPED, onGenerationStopped],
];

function attachGateListeners() {
    for (const [event, handler] of gateListeners) {
        if (!event) continue;
        eventSource.removeListener(event, handler);
        eventSource.on(event, handler);
    }
    document.removeEventListener('click', onDocumentClickCapture, true);
    document.addEventListener('click', onDocumentClickCapture, true);
    document.removeEventListener('keydown', onDocumentKeydownCapture, true);
    document.addEventListener('keydown', onDocumentKeydownCapture, true);
}

function detachGateListeners() {
    for (const [event, handler] of gateListeners) {
        if (!event) continue;
        eventSource.removeListener(event, handler);
    }
    document.removeEventListener('click', onDocumentClickCapture, true);
    document.removeEventListener('keydown', onDocumentKeydownCapture, true);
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
    state.nativeStop = null;
    try {
        window.RerollHelper?.abort?.('silent');
    } catch { /* noop */ }
    clearRerollState({ hideBar: false });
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
