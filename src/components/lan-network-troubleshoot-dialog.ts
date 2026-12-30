// 本机网络接口与连接排障对话框：
// - 网络接口：参考 LocalSend NetworkInterfacesPage，展示网卡/地址/忽略原因，支持白名单/黑名单规则编辑与保存。
// - 连接排障：参考 LocalSend TroubleshootPage，检查服务/发现/网卡状态，提供 Windows 防火墙命令复制与管理员放行。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    announceLanDiscoveryNow,
    applyCustomLocalSendIdentity,
    buildLanDiscoveryCacheSnapshot,
    buildLanNetworkInterfacePreview,
    clearLanDiscoveryDebugLogs,
    formatLanDiscoveryDebugLogLine,
    formatLanDiscoveryDebugLogTime,
    formatLanDiscoveryDebugLogsForCopy,
    getLocalSendIdentityDetails,
    getLocalSendIdentityDetailsAsync,
    isValidLanInterfaceFilterRule,
    LAN_DISCOVERY_DEBUG_LOG_MAX,
    lanLocalIPv4,
    listLanDiscoveryDebugLogs,
    listLanNetworkInterfaces,
    normalizeLanDiscoveryInterfaceList,
    resetLocalSendIdentity,
    resolveLanDiscoverySettings,
    validateCustomLocalSendIdentity,
    type LanNetworkInterfacePreview,
    type LocalSendCustomIdentityValidation,
} from "../api/lan-sync-discovery";
import {isLanSyncServerRunning, lanSyncServerPort, restartLocalSendHttpsServer} from "../api/lan-sync";
import {normalizeLocalSendHttpsPort} from "../api/lan-sync-discovery";
import {
    clearLanHttpLogs,
    formatLanHttpLogLine,
    formatLanHttpLogsForCopy,
    getLanHttpLogCount,
    LAN_HTTP_LOG_MAX,
    listLanHttpLogs,
    type LanHttpLogDirection,
    type LanHttpLogEntry,
} from "../api/lan-sync-events";
import {getNativeRequire} from "../utils/native-require";
import {isMobileFrontend} from "../utils/platform";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"}[c] || c));
}

function readFileBytes(file: File): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        try {
            const reader = new FileReader();
            reader.onload = () => {
                const buf = reader.result;
                if (buf instanceof ArrayBuffer) resolve(new Uint8Array(buf));
                else reject(new Error("读取文件失败"));
            };
            reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
            reader.readAsArrayBuffer(file);
        } catch (e) {
            reject(e);
        }
    });
}

let activeNicDialog: Dialog | null = null;
let activeTroubleshootDialog: Dialog | null = null;

/** 0.6.939：连接排障异步报告仅在请求仍为最新且弹窗仍存活时写回，避免旧结果覆盖新结果。 */
export function lanTroubleshootReportApplies(seq: number, latestSeq: number, alive: boolean): boolean {
    return Number.isInteger(seq) && Number.isInteger(latestSeq) && seq === latestSeq && alive === true;
}

/** 0.6.939：连接排障弹窗销毁时作废在途刷新并释放活动弹窗引用。 */
export function lanTroubleshootDestroyPlan(activeDialog: unknown, modal: unknown): {invalidateAsync: boolean; clearActive: boolean} {
    return {
        invalidateAsync: true,
        clearActive: !!modal && activeDialog === modal,
    };
}

/** 测试用：0.6.939 连接排障弹窗异步刷新竞态与销毁清理（8 项）。 */
export function lanTroubleshootLifecycle0939ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const pActive = lanTroubleshootDestroyPlan(modal, modal);
    const pOther = lanTroubleshootDestroyPlan(other, modal);
    const pNullDialog = lanTroubleshootDestroyPlan(null, modal);
    const pNullModal = lanTroubleshootDestroyPlan(modal, null);
    const checks = [
        {name: "当前请求且弹窗存活应写回", pass: lanTroubleshootReportApplies(3, 3, true)},
        {name: "过期请求不得写回", pass: !lanTroubleshootReportApplies(2, 3, true)},
        {name: "弹窗销毁后不得写回", pass: !lanTroubleshootReportApplies(3, 3, false)},
        {name: "非法序号不得写回", pass: !lanTroubleshootReportApplies(NaN, NaN, true) && !lanTroubleshootReportApplies(1.5, 1.5, true)},
        {name: "销毁计划释放当前活动引用并作废异步", pass: pActive.invalidateAsync === true && pActive.clearActive === true},
        {name: "新弹窗已接管时不清活动引用但仍作废异步", pass: pOther.invalidateAsync === true && pOther.clearActive === false},
        {name: "无活动引用时不清理", pass: pNullDialog.invalidateAsync === true && pNullDialog.clearActive === false},
        {name: "缺失弹窗对象时不清理且连续刷新仅最新写回", pass: pNullModal.invalidateAsync === true && pNullModal.clearActive === false && !lanTroubleshootReportApplies(1, 2, true) && lanTroubleshootReportApplies(2, 2, true)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.940：本机网络接口弹窗销毁时作废异步保存写回并释放活动弹窗引用。 */
export function lanNicDialogDestroyPlan(activeDialog: unknown, modal: unknown): {invalidateAsync: boolean; clearActive: boolean} {
    return {
        invalidateAsync: true,
        clearActive: !!modal && activeDialog === modal,
    };
}

/** 0.6.940：网络接口保存入口防重入，仅空闲且弹窗存活时允许发起保存。 */
export function lanNicSaveAllowsStart(saving: boolean, alive: boolean): boolean {
    return saving === false && alive === true;
}

/** 0.6.940：按保存结果与弹窗存活状态决定关闭弹窗、通知父面板、提示成功或展示错误。 */
export function lanNicSaveResultAction(alive: boolean, ok: boolean): {close: boolean; notifySaved: boolean; showSuccess: boolean; showErr: boolean} {
    const succeeded = ok === true;
    const live = alive === true;
    return {
        close: live && succeeded,
        notifySaved: succeeded,
        showSuccess: live && succeeded,
        showErr: live && !succeeded,
    };
}

/** 测试用：0.6.940 本机网络接口弹窗销毁清理、保存防重入与关闭后异步结果处理（8 项）。 */
export function lanNicDialogLifecycle0940ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const pActive = lanNicDialogDestroyPlan(modal, modal);
    const pOther = lanNicDialogDestroyPlan(other, modal);
    const pNull = lanNicDialogDestroyPlan(null, modal);
    const okAlive = lanNicSaveResultAction(true, true);
    const okClosed = lanNicSaveResultAction(false, true);
    const failAlive = lanNicSaveResultAction(true, false);
    const failClosed = lanNicSaveResultAction(false, false);
    const checks = [
        {name: "当前弹窗销毁计划清理活动引用并作废异步", pass: pActive.invalidateAsync === true && pActive.clearActive === true},
        {name: "新弹窗已接管时不清活动引用但仍作废异步", pass: pOther.invalidateAsync === true && pOther.clearActive === false},
        {name: "无活动引用时不清理", pass: pNull.invalidateAsync === true && pNull.clearActive === false},
        {name: "空闲且存活允许开始保存", pass: lanNicSaveAllowsStart(false, true) === true && lanNicSaveAllowsStart(true, true) === false},
        {name: "保存中或弹窗已销毁拒绝重复保存", pass: lanNicSaveAllowsStart(true, true) === false && lanNicSaveAllowsStart(false, false) === false},
        {name: "存活时保存成功关闭弹窗并通知提示", pass: okAlive.close && okAlive.notifySaved && okAlive.showSuccess && !okAlive.showErr},
        {name: "关闭后保存成功仍通知父面板但不关窗不提示", pass: !okClosed.close && okClosed.notifySaved && !okClosed.showSuccess && !okClosed.showErr},
        {name: "存活失败展示错误且关闭后失败不写界面", pass: failAlive.showErr && !failAlive.close && !failAlive.notifySaved && !failClosed.showErr && !failClosed.close && !failClosed.notifySaved},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.941：传输调试弹窗异步渲染结果仅在令牌最新且弹窗存活时写回。 */
export function lanDebugAsyncApplies(token: number, latestToken: number, alive: boolean): boolean {
    return Number.isInteger(token) && Number.isInteger(latestToken) && token === latestToken && alive === true;
}

/** 0.6.941：传输调试弹窗销毁时作废安全页异步渲染并释放活动弹窗引用。 */
export function lanDebugDialogDestroyPlan(activeDialog: unknown, modal: unknown): {invalidateAsync: boolean; clearActive: boolean} {
    return {
        invalidateAsync: true,
        clearActive: !!modal && activeDialog === modal,
    };
}

/** 0.6.941：复制结果仅在弹窗存活时提示成功或错误，关闭后静默忽略。 */
export function lanDebugCopyResultAction(alive: boolean, ok: boolean): {showSuccess: boolean; showErr: boolean} {
    const live = alive === true;
    return {showSuccess: live && ok === true, showErr: live && ok !== true};
}

/** 测试用：0.6.941 传输调试弹窗销毁清理、异步令牌与复制结果门控（8 项）。 */
export function lanDebugDialogLifecycle0941ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const pActive = lanDebugDialogDestroyPlan(modal, modal);
    const pOther = lanDebugDialogDestroyPlan(other, modal);
    const pNull = lanDebugDialogDestroyPlan(null, modal);
    const okAlive = lanDebugCopyResultAction(true, true);
    const okClosed = lanDebugCopyResultAction(false, true);
    const failAlive = lanDebugCopyResultAction(true, false);
    const failClosed = lanDebugCopyResultAction(false, false);
    const checks = [
        {name: "当前令牌且弹窗存活应写回", pass: lanDebugAsyncApplies(4, 4, true) === true},
        {name: "过期令牌不得写回", pass: lanDebugAsyncApplies(3, 4, true) === false},
        {name: "弹窗销毁后不得写回", pass: lanDebugAsyncApplies(4, 4, false) === false},
        {name: "非法令牌不得写回", pass: lanDebugAsyncApplies(NaN, NaN, true) === false && lanDebugAsyncApplies(1.5, 1.5, true) === false},
        {name: "当前弹窗销毁计划释放活动引用并作废异步", pass: pActive.invalidateAsync === true && pActive.clearActive === true},
        {name: "新弹窗已接管时不清活动引用但仍作废异步", pass: pOther.invalidateAsync === true && pOther.clearActive === false},
        {name: "无活动引用时不清理", pass: pNull.invalidateAsync === true && pNull.clearActive === false},
        {name: "复制结果存活时提示成功或错误且关闭后静默", pass: okAlive.showSuccess && !okAlive.showErr && okClosed.showSuccess === false && okClosed.showErr === false && failAlive.showErr && !failAlive.showSuccess && failClosed.showSuccess === false && failClosed.showErr === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.967：网络排障类弹窗（网络接口/连接排障/收发调试）销毁动作仅首次执行清理与底层销毁。 */
export function lanNetModalDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.967 网络排障类三个弹窗连续销毁需保持清理与底层销毁仅执行一次（8 项）。 */
export function lanNetworkModalsLifecycle0967ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const first = lanNetModalDestroyAction(false);
    const again = lanNetModalDestroyAction(true);
    const simulate = () => {
        let closed = false;
        let clean = 0;
        let orig = 0;
        const destroy = (): void => {
            const action = lanNetModalDestroyAction(closed);
            if (!action.cleanup) return;
            closed = true;
            if (action.cleanup) clean += 1;
            if (action.destroy) { orig += 1; }
        };
        destroy();
        destroy();
        return {closed, clean, orig};
    };
    const nic = simulate();
    const troubleshoot = simulate();
    const debug = simulate();
    const checks = [
        {name: "未关闭弹窗首次销毁允许清理与底层销毁", pass: first.cleanup === true && first.destroy === true},
        {name: "已关闭弹窗重复销毁拒绝清理与底层销毁", pass: again.cleanup === false && again.destroy === false},
        {name: "网络接口弹窗连续销毁清理仅一次", pass: nic.clean === 1},
        {name: "网络接口弹窗连续销毁底层仅一次", pass: nic.orig === 1 && nic.closed === true},
        {name: "连接排障弹窗连续销毁清理仅一次", pass: troubleshoot.clean === 1},
        {name: "连接排障弹窗连续销毁底层仅一次", pass: troubleshoot.orig === 1 && troubleshoot.closed === true},
        {name: "传输调试弹窗连续销毁清理仅一次", pass: debug.clean === 1},
        {name: "传输调试弹窗连续销毁底层仅一次", pass: debug.orig === 1 && debug.closed === true},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/* ===================== 本机网络接口（LocalSend NetworkInterfacesPage） ===================== */

function nicFilterModeOf(whitelist: string[], blacklist: string[]): "none" | "whitelist" | "blacklist" {
    if (whitelist.length) return "whitelist";
    if (blacklist.length) return "blacklist";
    return "none";
}

function nicInterfaceCardsHtml(list: LanNetworkInterfacePreview[]): string {
    if (!list.length) {
        return `<div class="syfe-lannic__empty" data-lannic-empty="1">当前环境无法读取本机网络接口（移动端请在电脑端设置网卡过滤规则）。</div>`;
    }
    return list.map(item => `
        <div class="syfe-lannic__card${item.ignored ? " is-ignored" : ""}" data-lannic-iface="${esc(item.name)}" data-lannic-ignored="${item.ignored ? "1" : "0"}" data-lannic-reason="${esc(item.reason)}">
            <div class="syfe-lannic__ifacehead">
                <span class="syfe-lannic__ifacename">[${item.index}] ${esc(item.name)}</span>
                <span class="syfe-lannic__badge${item.ignored ? " is-ignored" : " is-active"}">${item.ignored ? "已忽略" : "使用中"}</span>
            </div>
            <div class="syfe-lannic__addrs">${item.addresses.length ? item.addresses.map(a => `<code>${esc(a)}</code>`).join(" ") : "<span class=\"syfe-lannic__muted\">无地址</span>"}</div>
            <div class="syfe-lannic__reason">${esc(item.reason)}${item.virtual && item.reason !== "虚拟网卡" ? " · 虚拟网卡" : ""}${item.internal && item.reason !== "回环/内部接口" ? " · 内部接口" : ""}${!item.filterAllowed && item.reason === "命中黑名单" && (item.virtual || item.internal) ? " · 已忽略" : ""}</div>
        </div>`).join("");
}

/**
 * 打开本机网络接口对话框：实时展示每个接口的地址与被忽略原因，
 * 支持切换不使用过滤 / 仅白名单 / 排除黑名单并编辑规则；保存后写入配置并重启发现服务。
 */
export function openLanNetworkInterfacesDialog(
    plugin: Plugin & {config: any},
    opts?: {onSaved?: (res: {whitelist: string; blacklist: string}) => void},
): Dialog | null {
    if (activeNicDialog) {
        try { activeNicDialog.destroy(); } catch { /* 忽略 */ }
        activeNicDialog = null;
    }
    const initialWhitelist = normalizeLanDiscoveryInterfaceList(plugin?.config?.lanDiscoveryInterfaceWhitelist);
    const initialBlacklist = normalizeLanDiscoveryInterfaceList(plugin?.config?.lanDiscoveryInterfaceBlacklist);
    let mode: "none" | "whitelist" | "blacklist" = nicFilterModeOf(initialWhitelist, initialBlacklist);
    let rules: string[] = mode === "whitelist" ? [...initialWhitelist] : mode === "blacklist" ? [...initialBlacklist] : [];
    let error = "";

    const configWithDraft = (): Record<string, unknown> => ({
        lanDiscoveryInterfaceWhitelist: mode === "whitelist" ? rules.join(", ") : "",
        lanDiscoveryInterfaceBlacklist: mode === "blacklist" ? rules.join(", ") : "",
    });

    const modal = new Dialog({
        title: "本机网络接口",
        width: "600px",
        height: "640px",
        content: `<div class="syfe-lannic" data-lan-nic-dialog="1">
            <div class="syfe-lannic__hint">参考局域网互传客户端的网络接口设置：按整张网卡的全部地址匹配，支持 <code>*</code> 通配一个地址段（如 192.168.1.*）。被忽略的网卡不参与设备发现、地址公告与组播；保存后立即重启发现服务。</div>
            <div class="syfe-lannic__modes">
                <label class="syfe-lannic__mode"><input type="checkbox" id="syfe-lannic-use-whitelist" data-lannic-mode="whitelist" /> 仅使用匹配网卡的地址（白名单）</label>
                <label class="syfe-lannic__mode"><input type="checkbox" id="syfe-lannic-use-blacklist" data-lannic-mode="blacklist" /> 排除匹配网卡（黑名单）</label>
            </div>
            <div class="syfe-lannic__rules" data-lannic-rules="1"></div>
            <div class="syfe-lannic__listhead">
                <span>本机网络接口 <span class="syfe-lannic__count" data-lannic-count="1"></span></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-lannic__btn" id="syfe-lannic-refresh" title="重新读取系统网络接口">刷新</button>
            </div>
            <div class="syfe-lannic__scroll">
                <div class="syfe-lannic__list" data-lannic-list="1"></div>
                <div class="syfe-lannic__err" data-lannic-err="1" hidden></div>
            </div>
            <div class="syfe-lannic__actions">
                <span class="syfe-lannic__muted">留空规则等同于未过滤；保存后同步到设置页</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lannic-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-lannic-save">保存</button>
            </div>
        </div>`,
    });
    activeNicDialog = modal;
    modal.element.classList.add("syfe-lannic-dialog");
    let mountAlive = true;
    const isAlive = (): boolean => mountAlive && modal.element.isConnected;
    const q = <T extends HTMLElement = HTMLElement>(sel: string): T => modal.element.querySelector(sel) as T;
    const root = q<HTMLElement>("[data-lan-nic-dialog]");
    const rulesEl = q<HTMLElement>("[data-lannic-rules]");
    const listEl = q<HTMLElement>("[data-lannic-list]");
    const countEl = q<HTMLElement>("[data-lannic-count]");
    const errEl = q<HTMLElement>("[data-lannic-err]");
    const whitelistChk = q<HTMLInputElement>("#syfe-lannic-use-whitelist");
    const blacklistChk = q<HTMLInputElement>("#syfe-lannic-use-blacklist");
    const saveBtn = q<HTMLButtonElement>("#syfe-lannic-save");
    let saving = false;

    const close = (): void => {
        if (activeNicDialog === modal) activeNicDialog = null;
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    const showErr = (msg: string): void => {
        error = msg;
        if (!isAlive()) return;
        errEl.textContent = msg;
        errEl.hidden = !msg;
    };

    const renderPreview = (): void => {
        const list = listLanNetworkInterfaces(configWithDraft());
        const used = list.filter(item => !item.ignored).length;
        countEl.textContent = list.length ? `（共 ${list.length} 个，使用中 ${used} 个）` : "";
        listEl.innerHTML = nicInterfaceCardsHtml(list);
    };

    const updateModeUi = (): void => {
        whitelistChk.checked = mode === "whitelist";
        blacklistChk.checked = mode === "blacklist";
        root.dataset.lanNicMode = mode;
        if (mode === "none") {
            rulesEl.innerHTML = `<div class="syfe-lannic__noRule" data-lannic-norule="1">未启用网卡过滤：所有非虚拟、非回环接口都参与发现与收发。</div>`;
        } else {
            rulesEl.innerHTML = rules.map((rule, i) => `
                <div class="syfe-lannic__rule" data-lannic-rule-row="${i}">
                    <input class="b3-text-field fn__flex-1" data-lannic-rule-input="${i}" value="${esc(rule)}" placeholder="${mode === "whitelist" ? "如 192.168.1.* 或 10.0.*.*" : "如 169.254.*.* 或 172.17.*.*"}" spellcheck="false" autocomplete="off" />
                    <button class="b3-button b3-button--text syfe-lannic__del" data-lannic-rule-del="${i}" title="删除这条规则">删除</button>
                </div>`).join("") + `<button class="b3-button b3-button--text syfe-lannic__add" data-lannic-add="1" title="添加一条网卡过滤规则">+ 添加规则</button>`;
        }
        renderPreview();
    };

    const syncMode = (next: "none" | "whitelist" | "blacklist"): void => {
        mode = next;
        showErr("");
        updateModeUi();
    };

    whitelistChk.addEventListener("change", () => {
        if (whitelistChk.checked) {
            if (mode !== "whitelist") {
                if (!rules.length) rules = [""];
                mode = "whitelist";
            } else {
                mode = "none";
            }
        } else if (mode === "whitelist") {
            mode = "none";
        }
        showErr("");
        updateModeUi();
    });
    blacklistChk.addEventListener("change", () => {
        if (blacklistChk.checked) {
            if (mode !== "blacklist") {
                if (!rules.length) rules = [""];
                mode = "blacklist";
            } else {
                mode = "none";
            }
        } else if (mode === "blacklist") {
            mode = "none";
        }
        showErr("");
        updateModeUi();
    });

    rulesEl.addEventListener("input", (e) => {
        const input = (e.target as HTMLElement)?.closest?.("[data-lannic-rule-input]") as HTMLInputElement | null;
        if (!input) return;
        const idx = Number(input.dataset.lannicRuleInput);
        if (!Number.isInteger(idx) || idx < 0 || idx >= rules.length) return;
        rules[idx] = input.value;
        showErr("");
        renderPreview();
    });
    rulesEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement | null;
        const addEl = target?.closest?.("[data-lannic-add]") as HTMLElement | null;
        if (addEl) {
            if (rules.length >= 64) {
                showErr("最多配置 64 条网卡过滤规则");
                return;
            }
            rules.push("");
            updateModeUi();
            const inputs = rulesEl.querySelectorAll<HTMLInputElement>("[data-lannic-rule-input]");
            try { inputs[inputs.length - 1]?.focus(); } catch { /* 忽略 */ }
            return;
        }
        const delEl = target?.closest?.("[data-lannic-rule-del]") as HTMLElement | null;
        if (delEl) {
            const idx = Number(delEl.dataset.lannicRuleDel);
            if (Number.isInteger(idx) && idx >= 0 && idx < rules.length) {
                rules.splice(idx, 1);
                if (!rules.length) rules = [""];
                showErr("");
                updateModeUi();
            }
        }
    });

    q("#syfe-lannic-refresh").addEventListener("click", () => {
        showErr("");
        renderPreview();
    });
    q("#syfe-lannic-cancel").addEventListener("click", close);
    q("#syfe-lannic-save").addEventListener("click", async () => {
        if (!lanNicSaveAllowsStart(saving, isAlive())) return;
        showErr("");
        if (mode !== "none") {
            const cleaned: string[] = [];
            for (const raw of rules) {
                const text = String(raw ?? "").trim();
                if (!text) continue;
                const normalized = normalizeLanDiscoveryInterfaceList(text);
                if (normalized.length !== 1 || !isValidLanInterfaceFilterRule(normalized[0])) {
                    showErr(`规则格式无效：「${text}」；每条规则需为 IP 或带 * 通配的网段（如 192.168.1.*）`);
                    return;
                }
                cleaned.push(normalized[0]);
            }
            if (cleaned.length > 64) {
                showErr("最多配置 64 条网卡过滤规则");
                return;
            }
            if (!cleaned.length) {
                showErr(mode === "whitelist" ? "白名单为空：请填写至少一条规则或取消勾选白名单" : "黑名单为空：请填写至少一条规则或取消勾选黑名单");
                return;
            }
            rules = cleaned;
        }
        const whitelistOut = mode === "whitelist" ? rules.join(", ") : "";
        const blacklistOut = mode === "blacklist" ? rules.join(", ") : "";
        const save = (plugin as any)?.saveLanDiscoveryInterfaceRules;
        if (typeof save !== "function") {
            showErr("当前插件版本不支持保存网卡规则");
            return;
        }
        saving = true;
        saveBtn.disabled = true;
        try {
            const res = await save.call(plugin, whitelistOut, blacklistOut);
            const action = lanNicSaveResultAction(isAlive(), !!res?.ok);
            if (!action.notifySaved) {
                if (action.showErr) showErr(res?.error || "保存失败");
                return;
            }
            if (action.close) close();
            opts?.onSaved?.({whitelist: res.whitelist || "", blacklist: res.blacklist || ""});
            if (action.showSuccess) {
                const modeText = res.whitelist ? "白名单" : res.blacklist ? "黑名单" : "未过滤";
                showMessage(`网络接口规则已保存（${modeText}）`, 2800, "info");
            }
        } catch (e) {
            const action = lanNicSaveResultAction(isAlive(), false);
            if (action.showErr) showErr(`保存失败：${(e as Error)?.message || e}`);
        } finally {
            saving = false;
            if (isAlive()) saveBtn.disabled = false;
        }
    });
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanNicDialogDestroyPlan(activeNicDialog, modal);
        mountAlive = false;
        if (plan.clearActive) activeNicDialog = null;
    };
    let modalClosed = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanNetModalDestroyAction(modalClosed);
        if (!action.cleanup) return;
        modalClosed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };

    updateModeUi();
    return modal;
}

export function readLanNetworkInterfacesDialogSnapshot(): {
    open: boolean;
    mode?: string;
    rules?: string[];
    error?: string;
    interfaces?: Array<{name: string; addresses: string; ignored: boolean; reason: string}>;
} {
    const root = document.querySelector(".syfe-lannic[data-lan-nic-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    const rules = Array.from(root.querySelectorAll<HTMLInputElement>("[data-lannic-rule-input]")).map(el => String(el.value || ""));
    const errEl = root.querySelector<HTMLElement>("[data-lannic-err]");
    const interfaces = Array.from(root.querySelectorAll<HTMLElement>("[data-lannic-iface]")).map(el => ({
        name: String(el.dataset.lannicIface || ""),
        addresses: String(el.querySelector(".syfe-lannic__addrs")?.textContent || "").trim(),
        ignored: el.dataset.lannicIgnored === "1",
        reason: String(el.dataset.lannicReason || ""),
    }));
    return {
        open: true,
        mode: String(root.dataset.lanNicMode || "none"),
        rules,
        error: errEl && !errEl.hidden ? String(errEl.textContent || "") : "",
        interfaces,
    };
}

/* ===================== 连接排障（LocalSend TroubleshootPage） ===================== */

export interface LanTroubleshootCheck {
    id: string;
    label: string;
    ok: boolean;
    detail: string;
}

export interface LanTroubleshootReport {
    platform: string;
    checks: LanTroubleshootCheck[];
    commands: string[];
    tips: Array<{title: string; detail: string}>;
    syncPort: number;
    discoveryPort: number;
    localSendPort: number;
}

function nativePlatform(): string {
    try {
        const req = getNativeRequire();
        if (req) {
            const p = req("process");
            if (p?.platform) return String(p.platform);
        }
    } catch { /* 忽略 */ }
    try {
        const ua = String(globalThis.navigator?.userAgent || "");
        if (/android/i.test(ua)) return "android";
        if (/windows/i.test(ua)) return "win32";
        if (/mac/i.test(ua)) return "darwin";
        if (/linux/i.test(ua)) return "linux";
    } catch { /* 忽略 */ }
    return "unknown";
}

/** 生成当前局域网同步/临时接收的连接排障报告（服务状态、发现/网卡状态、防火墙命令与常见问题）。 */
export function buildLanTroubleshootReport(plugin: any, infoOverride?: Record<string, any>): LanTroubleshootReport {
    const cfg = plugin?.config || {};
    const configuredSyncPort = Number(cfg.lanSyncPort) || 39099;
    const actualPort = lanSyncServerPort();
    const running = isLanSyncServerRunning();
    const syncPort = running && actualPort > 0 ? actualPort : configuredSyncPort;
    const discovery = resolveLanDiscoverySettings(cfg);
    const localSendPort = normalizeLocalSendHttpsPort(cfg.lanTempLocalSendHttpsPort);
    let info: Record<string, any> = {};
    if (infoOverride && typeof infoOverride === "object") {
        info = infoOverride;
    } else {
        try {
            if (typeof plugin?.lanTempInfo === "function") info = plugin.lanTempInfo() || {};
        } catch { /* 忽略 */ }
    }
    const interfaces = listLanNetworkInterfaces(cfg);
    const localAddresses = lanLocalIPv4(plugin || cfg);
    const usedIfaces = interfaces.filter(item => !item.ignored);
    const platform = nativePlatform();
    const mobile = isMobileFrontend();
    let networkDetail = "";
    if (!interfaces.length) {
        networkDetail = mobile ? "移动端无法读取网卡列表，请在电脑端查看" : "未读取到系统网络接口";
    } else if (!usedIfaces.length) {
        networkDetail = `0/${interfaces.length} 个网卡使用中（请检查网卡白名单/黑名单）`;
    } else {
        const addrs = Array.from(new Set([...localAddresses, ...usedIfaces.flatMap(item => item.addresses)])).slice(0, 6);
        networkDetail = `${usedIfaces.length}/${interfaces.length} 个网卡使用中${addrs.length ? ` · ${addrs.join(", ")}` : ""}`;
    }
    const checks: LanTroubleshootCheck[] = [
        {
            id: "server",
            label: "局域网同步/临时接收服务",
            ok: running,
            detail: running ? `运行中 · TCP ${actualPort}` : `未运行（配置端口 ${configuredSyncPort}）`,
        },
        {
            id: "temp-receive",
            label: "临时接收",
            ok: info.receiveEnabled === true && running,
            detail: info.receiveEnabled === true
                ? (running ? `已开启 · 接收目录 ${info.receiveDir || ""}` : `已开启，但服务端未运行${info.receiveDir ? ` · 接收目录 ${info.receiveDir}` : ""}`)
                : "未开启（如需接收文件请开启「允许临时接收」）",
        },
        {
            id: "discovery",
            label: "设备发现",
            ok: discovery.enabled,
            detail: discovery.enabled
                ? `已启用 · UDP ${discovery.port} · ${discovery.multicastEnabled ? `IPv6 组播 ${discovery.multicastAddr}` : "IPv6 组播关闭"}`
                : "已关闭（无法自动发现附近设备）",
        },
        {
            id: "network",
            label: "本机网络接口",
            ok: interfaces.length === 0 || usedIfaces.length > 0,
            detail: networkDetail,
        },
    ];
    const commands: string[] = [];
    const pushCmd = (protocol: "TCP" | "UDP", port: number, label: string): void => {
        const ruleName = `SiYuan Virtual Tree ${label} ${protocol} ${port}`;
        const cmd = `netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow protocol=${protocol} localport=${port}`;
        if (!commands.includes(cmd)) commands.push(cmd);
    };
    pushCmd("TCP", syncPort, "LAN Sync");
    pushCmd("UDP", discovery.port, "Discovery");
    pushCmd("TCP", localSendPort, "LAN Transfer");
    pushCmd("UDP", localSendPort, "LAN Transfer");
    const tips = [
        {
            title: "无法发现附近的设备",
            detail: `确认两端连接同一 Wi-Fi/热点，且设置中已开启设备发现（UDP ${discovery.port}）；防火墙需放行 UDP ${discovery.port}。若路由器屏蔽组播/广播，请在局域网设备面板点击「扫描互传设备」按 /24 子网探测，或检查本机网络接口是否被白名单/黑名单忽略。`,
        },
        {
            title: "发现设备但无法连接或收发失败",
            detail: `确认对端已运行服务端（TCP ${syncPort}）并开启临时接收或允许共享；防火墙需放行 TCP ${syncPort}；与第三方局域网互传客户端互通还需放行 TCP/UDP ${localSendPort}。核对连接码令牌、接收 PIN、同网段地址；HTTPS 对端需先确认证书指纹。`,
        },
        {
            title: "浏览器网页互传打不开",
            detail: `确认设置中已开启「网页互传」且服务端正在运行；使用面板显示的地址（HTTPS 地址需信任/继续访问自签证书）；手机关闭流量或切换同一 Wi-Fi 后重试。`,
        },
    ];
    return {platform, checks, commands, tips, syncPort, discoveryPort: discovery.port, localSendPort};
}

/** 0.6.708：异步构建排障报告，优先使用插件的 lanTempInfoAsync 异步解析接收目录，避免打开/刷新排障弹窗时同步 realpath 卡界面。 */
export async function buildLanTroubleshootReportAsync(plugin: any): Promise<LanTroubleshootReport> {
    if (typeof plugin?.lanTempInfoAsync === "function") {
        let info: Record<string, any> | null = null;
        try {
            info = await plugin.lanTempInfoAsync();
        } catch { /* 回退同步构建 */ }
        if (info && typeof info === "object") return buildLanTroubleshootReport(plugin, info);
    }
    return buildLanTroubleshootReport(plugin);
}

function runWindowsFirewallCommands(commands: string[]): Promise<void> {
    const req = getNativeRequire();
    if (!req) return Promise.reject(new Error("当前环境不支持执行系统命令"));
    const cp = req("child_process");
    const script = commands.join("\r\n");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const outer = `Start-Process -FilePath powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'`;
    return new Promise((resolve, reject) => {
        try {
            cp.execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", outer], {windowsHide: true}, (err: any) => {
                if (err) reject(err);
                else resolve();
            });
        } catch (e) {
            reject(e);
        }
    });
}

function openWindowsFirewallSettings(): Promise<void> {
    const req = getNativeRequire();
    if (!req) return Promise.reject(new Error("当前环境不支持打开防火墙设置"));
    const cp = req("child_process");
    return new Promise((resolve, reject) => {
        try {
            cp.execFile("cmd.exe", ["/c", "start", "", "wf.msc"], {windowsHide: true}, (err: any) => {
                if (err) reject(err);
                else resolve();
            });
        } catch (e) {
            reject(e);
        }
    });
}

function troubleshootChecksHtml(report: LanTroubleshootReport): string {
    return report.checks.map(check => `
        <div class="syfe-lantrouble__check${check.ok ? " is-ok" : " is-warn"}" data-lan-ts-check="${esc(check.id)}" data-lan-ts-ok="${check.ok ? "1" : "0"}">
            <span class="syfe-lantrouble__dot" aria-hidden="true"></span>
            <div class="syfe-lantrouble__checkbody">
                <div class="syfe-lantrouble__checklabel">${esc(check.label)} <span class="syfe-lantrouble__state">${check.ok ? "正常" : "需检查"}</span></div>
                <div class="syfe-lantrouble__checkdetail" data-lan-ts-detail>${esc(check.detail)}</div>
            </div>
        </div>`).join("");
}

/**
 * 打开连接排障对话框：展示当前服务/发现/网卡状态与常见问题，
 * Windows 桌面端提供防火墙放行命令复制、以管理员身份放行端口、打开防火墙设置。
 */
export function openLanTroubleshootDialog(plugin: Plugin & {config: any}): Dialog | null {
    if (activeTroubleshootDialog) {
        try { activeTroubleshootDialog.destroy(); } catch { /* 忽略 */ }
        activeTroubleshootDialog = null;
    }
    const mobile = isMobileFrontend();
    const hasAsyncInfo = typeof (plugin as any)?.lanTempInfoAsync === "function";
    // 0.6.708：有 lanTempInfoAsync 时先用轻量占位报告打开弹窗，异步解析接收目录后再刷新检查项
    let report = buildLanTroubleshootReport(
        plugin,
        hasAsyncInfo
            ? {
                receiveEnabled: plugin.config?.lanTempReceiveEnabled === true,
                receiveDir: "正在解析…",
            }
            : undefined,
    );
    const showFirewall = !mobile && report.platform === "win32";
    const modal = new Dialog({
        title: "连接排障",
        width: "620px",
        height: "640px",
        content: `<div class="syfe-lantrouble" data-lan-ts-dialog="1" data-lan-ts-platform="${esc(report.platform)}">
            <div class="syfe-lantrouble__hint">参考局域网互传客户端的排障页：先确认服务、发现与网卡状态，再按症状逐项排查。</div>
            <div class="syfe-lantrouble__scroll">
                <div class="syfe-lantrouble__checks" data-lan-ts-checks="1">${troubleshootChecksHtml(report)}</div>
                ${showFirewall ? `<div class="syfe-lantrouble__section" data-lan-ts-firewall="1">
                    <div class="syfe-lantrouble__sectitle">Windows 防火墙</div>
                    <div class="syfe-lantrouble__sectip">若设备无法发现或连接，请以管理员身份放行以下端口；也可复制命令后在管理员 PowerShell 中执行。</div>
                    <pre class="syfe-lantrouble__cmds" data-lan-ts-commands="1">${esc(report.commands.join("\n"))}</pre>
                    <div class="syfe-lantrouble__btns">
                        <button class="b3-button b3-button--outline syfe-lantrouble__btn" data-lan-ts-copy="1" title="复制全部防火墙命令">复制命令</button>
                        <button class="b3-button b3-button--outline syfe-lantrouble__btn" data-lan-ts-fix="1" title="弹出管理员授权并执行端口放行命令">以管理员身份放行端口</button>
                        <button class="b3-button b3-button--text syfe-lantrouble__btn" data-lan-ts-open-fw="1" title="打开 Windows 防火墙设置">打开防火墙设置</button>
                    </div>
                </div>` : ""}
                <div class="syfe-lantrouble__section">
                    <div class="syfe-lantrouble__sectitle">常见问题</div>
                    <div class="syfe-lantrouble__tips">${report.tips.map(tip => `<div class="syfe-lantrouble__tip"><div class="syfe-lantrouble__tiptitle">${esc(tip.title)}</div><div class="syfe-lantrouble__tipdetail">${esc(tip.detail)}</div></div>`).join("")}</div>
                </div>
                <div class="syfe-lantrouble__err" data-lan-ts-err="1" hidden></div>
            </div>
            <div class="syfe-lantrouble__actions">
                <button class="b3-button b3-button--text syfe-lantrouble__btn" data-lan-ts-refresh="1" title="重新检查服务、发现与网卡状态">重新检查</button>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline syfe-lantrouble__btn" data-lan-ts-nic="1" title="查看本机网络接口并编辑过滤规则">网络接口…</button>
                <button class="b3-button b3-button--outline syfe-lantrouble__btn" data-lan-ts-close="1">关闭</button>
            </div>
        </div>`,
    });
    activeTroubleshootDialog = modal;
    modal.element.classList.add("syfe-lantrouble-dialog");
    let mountAlive = true;
    let refreshSeq = 0;
    const isAlive = (): boolean => mountAlive && modal.element.isConnected;
    const q = <T extends HTMLElement = HTMLElement>(sel: string): T => modal.element.querySelector(sel) as T;
    const root = q<HTMLElement>("[data-lan-ts-dialog]");
    const checksEl = q<HTMLElement>("[data-lan-ts-checks]");
    const errEl = q<HTMLElement>("[data-lan-ts-err]");
    const cmdEl = modal.element.querySelector<HTMLElement>("[data-lan-ts-commands]");

    const close = (): void => {
        if (activeTroubleshootDialog === modal) activeTroubleshootDialog = null;
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    const showErr = (msg: string): void => {
        if (!isAlive()) return;
        errEl.textContent = msg;
        errEl.hidden = !msg;
    };
    const applyReport = (next: LanTroubleshootReport, seq: number): void => {
        if (!lanTroubleshootReportApplies(seq, refreshSeq, isAlive())) return;
        report = next;
        root.dataset.lanTsPlatform = report.platform;
        checksEl.innerHTML = troubleshootChecksHtml(report);
        if (cmdEl) cmdEl.textContent = report.commands.join("\n");
    };
    const refresh = (): void => {
        if (!isAlive()) return;
        const seq = ++refreshSeq;
        if (hasAsyncInfo) {
            void buildLanTroubleshootReportAsync(plugin).then(next => applyReport(next, seq)).catch(() => { /* 保留旧报告 */ });
            return;
        }
        applyReport(buildLanTroubleshootReport(plugin), seq);
    };
    if (hasAsyncInfo) refresh();

    q("[data-lan-ts-refresh]").addEventListener("click", () => {
        showErr("");
        refresh();
        showMessage("已重新检查连接状态", 2000, "info");
    });
    q("[data-lan-ts-close]").addEventListener("click", close);
    q("[data-lan-ts-nic]").addEventListener("click", () => {
        openLanNetworkInterfacesDialog(plugin, {onSaved: () => refresh()});
    });
    const copyBtn = modal.element.querySelector<HTMLButtonElement>("[data-lan-ts-copy]");
    if (copyBtn) {
        copyBtn.addEventListener("click", async () => {
            showErr("");
            const text = report.commands.join("\n");
            try {
                await navigator.clipboard.writeText(text);
                if (isAlive()) showMessage("防火墙命令已复制", 2400, "info");
            } catch {
                showErr(`复制失败，请手动选择命令；首条：${report.commands[0] || ""}`);
            }
        });
    }
    const fixBtn = modal.element.querySelector<HTMLButtonElement>("[data-lan-ts-fix]");
    if (fixBtn) {
        fixBtn.addEventListener("click", async () => {
            showErr("");
            try {
                await runWindowsFirewallCommands(report.commands);
                if (isAlive()) showMessage("防火墙放行命令已执行（如已授权）", 3200, "info");
            } catch (e) {
                showErr(`执行防火墙命令失败：${(e as Error)?.message || e}`);
            }
        });
    }
    const openFwBtn = modal.element.querySelector<HTMLButtonElement>("[data-lan-ts-open-fw]");
    if (openFwBtn) {
        openFwBtn.addEventListener("click", async () => {
            showErr("");
            try {
                await openWindowsFirewallSettings();
            } catch (e) {
                showErr(`打开防火墙设置失败：${(e as Error)?.message || e}`);
            }
        });
    }
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanTroubleshootDestroyPlan(activeTroubleshootDialog, modal);
        mountAlive = false;
        if (plan.invalidateAsync) refreshSeq += 1;
        if (plan.clearActive) activeTroubleshootDialog = null;
    };
    let modalClosed = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanNetModalDestroyAction(modalClosed);
        if (!action.cleanup) return;
        modalClosed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    return modal;
}

export function readLanTroubleshootDialogSnapshot(): {
    open: boolean;
    platform?: string;
    checks?: Array<{id: string; ok: boolean; detail: string}>;
    commands?: string[];
    hasFirewall?: boolean;
    tips?: number;
    error?: string;
} {
    const root = document.querySelector(".syfe-lantrouble[data-lan-ts-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    const checks = Array.from(root.querySelectorAll<HTMLElement>("[data-lan-ts-check]")).map(el => ({
        id: String(el.dataset.lanTsCheck || ""),
        ok: el.dataset.lanTsOk === "1",
        detail: String(el.querySelector("[data-lan-ts-detail]")?.textContent || ""),
    }));
    const cmdEl = root.querySelector<HTMLElement>("[data-lan-ts-commands]");
    const errEl = root.querySelector<HTMLElement>("[data-lan-ts-err]");
    return {
        open: true,
        platform: String(root.dataset.lanTsPlatform || ""),
        checks,
        commands: cmdEl ? String(cmdEl.textContent || "").split("\n").filter(Boolean) : [],
        hasFirewall: !!root.querySelector("[data-lan-ts-firewall]"),
        tips: root.querySelectorAll(".syfe-lantrouble__tip").length,
        error: errEl && !errEl.hidden ? String(errEl.textContent || "") : "",
    };
}

/** 测试/调试：用合成网卡数据验证网络接口预览（不依赖当前系统网卡）。 */
export function buildLanNetworkInterfacesPreviewForTest(
    nets: Record<string, any[]>,
    whitelist?: string,
    blacklist?: string,
): LanNetworkInterfacePreview[] {
    return buildLanNetworkInterfacePreview(nets || {}, whitelist || "", blacklist || "");
}
/* ===================== 局域网收发调试中心（参考 LocalSend HTTP Logs / Security Debugging） ===================== */

let activeTransferDebugDialog: Dialog | null = null;

function lanDebugStatusClass(entry: LanHttpLogEntry): string {
    if (entry.aborted) return "is-warn";
    if (!entry.status || entry.status >= 400) return "is-error";
    return "is-ok";
}

function lanDebugSourceLabel(source: string): string {
    const s = String(source || "").trim().toLowerCase();
    if (s === "localsend") return "第三方互传";
    if (s === "temp") return "临时收发";
    if (s === "web-share") return "网页互传";
    return String(source || "局域网");
}

function lanDebugNeutralizeText(text: string): string {
    return String(text || "")
        .replace(/\/api\/localsend\//gi, "/api/lan-transfer/")
        .replace(/localsend/gi, "局域网互传");
}

function lanDebugHttpRowHtml(entry: LanHttpLogEntry): string {
    const dirLabel = entry.direction === "out" ? "出站" : "入站";
    const statusText = entry.aborted
        ? (entry.status ? `${entry.status} 中止` : "中止")
        : String(entry.status || "—");
    return `<div class="syfe-lanhttp__row ${lanDebugStatusClass(entry)}" data-lanhttp-row="1" data-lanhttp-row-id="${esc(entry.id)}" data-lanhttp-direction="${esc(entry.direction)}" data-lanhttp-status="${esc(String(entry.status || 0))}" title="点击复制该条日志">
        <span class="syfe-lanhttp__time">[${esc(new Date(entry.ts).toLocaleTimeString("zh-CN", {hour12: false}))}]</span>
        <span class="syfe-lanhttp__dir syfe-lanhttp__dir--${esc(entry.direction)}">${dirLabel}</span>
        <span class="syfe-lanhttp__main">
            <span class="syfe-lanhttp__method">${esc(entry.method)}</span>
            <span class="syfe-lanhttp__path">${esc(lanDebugNeutralizeText(entry.path))}</span>
            <span class="syfe-lanhttp__meta">
                <span class="syfe-lanhttp__status">${esc(statusText)}</span>
                <span>${esc(String(entry.ms))} ms</span>
                <span>${esc(String(entry.bytes))} B</span>
                ${entry.tls ? `<span class="syfe-lanhttp__tag">TLS</span>` : ""}
                <span class="syfe-lanhttp__source">${esc(lanDebugSourceLabel(entry.source))}</span>
                ${entry.peer ? `<span class="syfe-lanhttp__peer">${esc(entry.peer)}</span>` : ""}
            </span>
        </span>
    </div>`;
}

function lanDebugSecurityStatusText(details: NonNullable<ReturnType<typeof getLocalSendIdentityDetails>>): string {
    if (!details.httpsEnabled) return "HTTPS 互传旁路已关闭（当前使用 HTTP 兼容模式）";
    if (details.httpsPort > 0) {
        const cfg = details.configuredPort && details.configuredPort !== details.httpsPort ? `（配置端口 ${details.configuredPort}）` : "";
        return `HTTPS 互传旁路运行中 · 端口 ${details.httpsPort}${cfg}`;
    }
    if (details.httpsError) return `HTTPS 互传旁路未启动：${details.httpsError}`;
    return "HTTPS 互传旁路未运行（主局域网服务未启动时将在下次启动生效）";
}

function lanDebugCustomValidationHtml(validation?: LocalSendCustomIdentityValidation | null): string {
    if (!validation || !validation.checks?.length) return "";
    const warns = validation.checks.filter(c => c.status === "warn").length;
    const badgeText = validation.ok ? (warns ? "通过 · 有提示" : "校验通过") : "校验未通过";
    const badgeKind = validation.ok ? (warns ? "warn" : "pass") : "fail";
    const summary = validation.ok
        ? (warns ? `导入前校验通过，但有 ${warns} 项提示` : "导入前校验通过，可应用自定义证书")
        : `导入前校验未通过：${validation.error || "请检查证书与私钥"}`;
    const rows = validation.checks.map(c => `<div class="syfe-lansec__check syfe-lansec__check--${c.status}" data-lansec-check="${esc(c.id)}" data-lansec-check-status="${c.status}">
        <span class="syfe-lansec__check-dot"></span>
        <span class="syfe-lansec__check-label">${esc(c.label)}</span>
        <span class="syfe-lansec__check-msg">${esc(c.message)}</span>
    </div>`).join("");
    return `<div class="syfe-lansec__checks${validation.ok ? "" : " is-fail"}" data-lansec-validation="1" data-lansec-validation-ok="${validation.ok ? "1" : "0"}">
        <div class="syfe-lansec__checkhead">
            <span class="syfe-lansec__badge" data-lansec-validation-badge="${badgeKind}">${badgeText}</span>
            <span class="syfe-lansec__hint" data-lansec-validation-summary="1">${esc(summary)}</span>
        </div>
        ${rows}
    </div>`;
}

function lanDebugSecurityBodyHtml(
    plugin: any,
    armed: boolean,
    pending: {certName?: string; keyName?: string; applying?: boolean; validation?: LocalSendCustomIdentityValidation | null} | undefined,
    details: ReturnType<typeof getLocalSendIdentityDetails>,
): string {
    if (!details) {
        return `<div class="syfe-lansec__empty" data-lansec-empty="1">当前环境无法读取或生成本机第三方互传 HTTPS 证书身份（需要桌面端或移动端内置加密支持）。</div>`;
    }
    const running = details.httpsEnabled && details.httpsPort > 0;
    const statusClass = !details.httpsEnabled ? "is-off" : running ? "is-ok" : "is-warn";
    const metaRows = [
        ["证书来源", details.custom ? "自定义证书" : "自动生成（RSA-2048）"],
        ["证书主题", details.subject || "—"],
        ["颁发者", details.issuer || "—"],
        ["有效期", details.validFrom && details.validTo ? `${details.validFrom} ~ ${details.validTo}` : "—"],
        ["序列号", details.serialNumber || "—"],
        ["公钥算法", details.publicKeyType ? details.publicKeyType.toUpperCase() : "RSA-2048"],
        ["配置端口", String(details.configuredPort)],
    ].map(([k, v]) => `<div class="syfe-lansec__meta-row"><span class="syfe-lansec__meta-key">${esc(k)}</span><span class="syfe-lansec__meta-val">${esc(v)}</span></div>`).join("");
    const canApplyCustom = !!(pending?.certName && pending?.keyName) && !pending?.applying && (!pending?.validation || pending.validation.ok);
    const customCard = `<div class="syfe-lansec__card" data-lansec-custom="1">
            <div class="syfe-lansec__cardhead">
                <span class="syfe-lansec__cardtitle">自定义 HTTPS 证书</span>
                <span class="fn__flex-1"></span>
                <span class="syfe-lansec__badge" data-lansec-source="${details.custom ? "custom" : "generated"}">${details.custom ? "当前：自定义证书" : "当前：自动生成"}</span>
            </div>
            <div class="syfe-lansec__hint">导入 PEM 或 DER 格式的自签 X.509 证书与匹配的未加密 PEM 私钥（参考文件同步客户端自定义 HTTPS 证书能力）；单个文件上限 64 KB，应用后立即重启 HTTPS 互传旁路并核验实际生效指纹，若未生效则自动恢复原证书；证书公钥仅支持 RSA 与 EC P-256/P-384，Ed25519、Ed448、EC P-521 等 Android 客户端无法连接的类型会在导入前校验中拒绝；指纹变化需对端重新确认身份。</div>
            ${details.customError ? `<div class="syfe-lansec__hint syfe-lansec__warn" data-lansec-customerr="1">已配置的自定义证书不可用：${esc(details.customError)}，当前已回退为自动生成证书。</div>` : ""}
            <div class="syfe-lansec__customrow">
                <button class="b3-button b3-button--outline syfe-lansec__btn" data-lansec-pick="cert" title="选择自定义 HTTPS 证书文件（PEM/DER，上限 64 KB）">选择证书文件…</button>
                <span class="syfe-lansec__filename" data-lansec-file="cert" title="${esc(pending?.certName || "")}">${esc(pending?.certName || "未选择")}</span>
                <input type="file" accept=".pem,.crt,.cer,.der,application/x-x509-ca-cert" data-lansec-input="cert" hidden />
            </div>
            <div class="syfe-lansec__customrow">
                <button class="b3-button b3-button--outline syfe-lansec__btn" data-lansec-pick="key" title="选择与证书匹配的未加密私钥文件（PEM，上限 64 KB）">选择私钥文件…</button>
                <span class="syfe-lansec__filename" data-lansec-file="key" title="${esc(pending?.keyName || "")}">${esc(pending?.keyName || "未选择")}</span>
                <input type="file" accept=".pem,.key,application/x-pem-file" data-lansec-input="key" hidden />
            </div>
            ${lanDebugCustomValidationHtml(pending?.validation)}
            <div class="syfe-lansec__customactions">
                <button class="b3-button b3-button--outline syfe-lansec__btn" data-lansec-custom-apply="1" title="校验并应用自定义证书，重启 HTTPS 互传旁路"${canApplyCustom ? "" : " disabled"}>${pending?.applying ? "应用中…" : "应用自定义证书"}</button>
                <span class="syfe-lansec__hint" data-lansec-custom-hint="1">${details.custom ? "当前正在使用自定义证书；点击下方「重置证书身份」可清除自定义证书并恢复自动生成。" : "未应用自定义证书时使用自动生成的 RSA-2048 证书。"}</span>
            </div>
        </div>`;
    return `<div class="syfe-lansec__status ${statusClass}" data-lansec-status="${esc(lanDebugSecurityStatusText(details))}">
            <span class="syfe-lansec__dot"></span>${esc(lanDebugSecurityStatusText(details))}
        </div>
        <div class="syfe-lansec__card">
            <div class="syfe-lansec__cardhead">
                <span class="syfe-lansec__cardtitle">本机证书指纹（SHA-256）</span>
                <button class="b3-button b3-button--text syfe-lansec__btn" data-lansec-copy="fp" title="复制本机证书指纹">复制指纹</button>
            </div>
            <code class="syfe-lansec__fp" data-lansec-fp="${esc(details.fingerprint)}">${esc(details.fingerprint)}</code>
            <div class="syfe-lansec__hint">与对端核对指纹或通过设备「通道/日志」里的联合指纹验证身份；HTTPS 模式使用本证书同时作为服务端与客户端证书。</div>
        </div>
        ${customCard}
        <div class="syfe-lansec__card">
            <div class="syfe-lansec__cardhead">
                <span class="syfe-lansec__cardtitle">证书信息</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-lansec__btn" data-lansec-copy="cert" title="复制证书 PEM">复制证书</button>
                <button class="b3-button b3-button--text syfe-lansec__btn" data-lansec-copy="pubkey" title="复制公钥 PEM">复制公钥</button>
            </div>
            <div class="syfe-lansec__meta">${metaRows}</div>
            <label class="syfe-lansec__label">证书 PEM（X.509 自签）</label>
            <textarea class="b3-text-field syfe-lansec__pem" data-lansec-cert="1" readonly wrap="soft" spellcheck="false" rows="6">${esc(details.certPem)}</textarea>
            <label class="syfe-lansec__label">公钥 PEM（SPKI）</label>
            <textarea class="b3-text-field syfe-lansec__pem syfe-lansec__pem--short" data-lansec-pubkey="1" readonly wrap="soft" spellcheck="false" rows="4">${esc(details.publicKeyPem || "（当前环境无法导出公钥）")}</textarea>
            <div class="syfe-lansec__hint">私钥仅保存在本机配置中，不在调试窗口显示或复制；证书指纹变化后，已固定旧指纹的设备需要重新确认身份。</div>
        </div>
        <div class="syfe-lansec__card syfe-lansec__danger">
            <div class="syfe-lansec__cardhead">
                <span class="syfe-lansec__cardtitle">${details.custom ? "清除自定义证书并重置" : "重置证书身份"}</span>
                <button class="b3-button ${armed ? "b3-button--cancel" : "b3-button--outline"} syfe-lansec__btn${armed ? " is-armed" : ""}" data-lansec-reset="1" title="清除自定义证书，重新生成 RSA-2048 自签证书并重启 HTTPS 互传旁路">${armed ? "再次点击确认重置" : (details.custom ? "恢复自动生成" : "重置证书身份")}</button>
            </div>
            <div class="syfe-lansec__hint">${armed ? "再次点击将清除自定义证书并生成新证书，同时重启 HTTPS 互传旁路，当前连接的第三方互传会话会断开，且本机证书指纹会变化。" : "参考局域网互传客户端的安全调试能力：生成新的 RSA-2048 自签证书并覆盖本机 HTTPS 身份；重置后旧指纹不再有效，已配置的自定义证书也会被清除。"}</div>
        </div>`;
}

function lanDebugDiscoveryTimeText(ts: number): string {
    const d = new Date(Number(ts) || 0);
    if (!Number.isFinite(d.getTime()) || d.getTime() <= 0) return "—";
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 打开局域网收发调试对话框：
 * - HTTP 日志（参考 LocalSend HTTP Logs）：查看入站/出站请求、筛选、复制、清空；
 * - 证书身份（参考 LocalSend Security Debugging）：查看证书指纹/证书/公钥，重置证书身份并重启 HTTPS 旁路；
 * - 设备发现（参考 LocalSend DiscoveryDebugPage 与 Syncthing /rest/system/discovery）：发现调试日志（最多 200 条），
 *   支持立即主动公告、复制日志/单行/清空；发现缓存按设备 ID 汇总当前发现的协议地址与最近发现时间。
 */
export function openLanTransferDebugDialog(plugin: Plugin & {config: any}, initialTab: "http" | "security" | "discovery" = "http"): Dialog | null {
    if (activeTransferDebugDialog) {
        try { activeTransferDebugDialog.destroy(); } catch { /* 忽略 */ }
        activeTransferDebugDialog = null;
    }
    let activeTab: "http" | "security" | "discovery" = initialTab === "security" ? "security" : initialTab === "discovery" ? "discovery" : "http";
    let resetArmed = false;
    let pendingCustomCert: {name: string; bytes: Uint8Array} | null = null;
    let pendingCustomKey: {name: string; bytes: Uint8Array} | null = null;
    let applyingCustomCert = false;
    let currentRows: LanHttpLogEntry[] = [];
    const modal = new Dialog({
        title: "局域网收发调试",
        width: "720px",
        height: "720px",
        content: `<div class="syfe-landebug" data-lan-debug-dialog="1" data-lan-debug-tab="${activeTab}">
            <div class="syfe-landebug__hint">参考局域网互传与文件同步客户端的调试能力：HTTP 日志仅保存在内存环形缓冲（最多 ${LAN_HTTP_LOG_MAX} 条），令牌/PIN 等敏感参数自动脱敏；证书身份展示本机 HTTPS 互传证书，不展示私钥；设备发现展示发现缓存与最多 ${LAN_DISCOVERY_DEBUG_LOG_MAX} 条发现日志，可立即主动公告、复制或清空。</div>
            <div class="syfe-landebug__tabs" role="tablist">
                <button class="syfe-landebug__tab${activeTab === "http" ? " is-active" : ""}" data-debug-tab="http" role="tab" title="查看局域网收发 HTTP 请求日志">HTTP 日志 <span class="syfe-landebug__badge" data-lanhttp-total="1">${getLanHttpLogCount()}</span></button>
                <button class="syfe-landebug__tab${activeTab === "security" ? " is-active" : ""}" data-debug-tab="security" role="tab" title="查看本机 HTTPS 证书身份并重置证书">证书身份</button>
                <button class="syfe-landebug__tab${activeTab === "discovery" ? " is-active" : ""}" data-debug-tab="discovery" role="tab" title="查看设备发现缓存与发现日志，并立即主动公告">设备发现 <span class="syfe-landebug__badge" data-landbg-total="1">${listLanDiscoveryDebugLogs().length}</span></button>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-landebug__btn" data-lan-debug-close="1" title="关闭调试窗口">关闭</button>
            </div>
            <div class="syfe-landebug__panel" data-lan-debug-panel="http" ${activeTab === "http" ? "" : "hidden"}>
                <div class="syfe-landebug__filters">
                    <select class="b3-select syfe-landebug__select" data-lanhttp-filter="direction" title="按入站/出站筛选">
                        <option value="all">全部方向</option>
                        <option value="in">仅入站</option>
                        <option value="out">仅出站</option>
                    </select>
                    <input class="b3-text-field syfe-landebug__input" data-lanhttp-filter="keyword" placeholder="筛选路径/状态/IP" autocomplete="off" />
                    <label class="syfe-landebug__check"><input type="checkbox" data-lanhttp-filter="errors" /> 仅错误/中止</label>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--text syfe-landebug__btn" data-lanhttp-refresh="1" title="重新读取 HTTP 日志">刷新</button>
                    <button class="b3-button b3-button--text syfe-landebug__btn" data-lanhttp-copy="1" title="复制当前筛选的全部 HTTP 日志">复制全部</button>
                    <button class="b3-button b3-button--text syfe-landebug__btn" data-lanhttp-clear="1" title="清空内存中的 HTTP 日志">清空</button>
                </div>
                <div class="syfe-landebug__summary" data-lanhttp-count="1"></div>
                <div class="syfe-lanhttp__list" data-lanhttp-list="1"></div>
            </div>
            <div class="syfe-landebug__panel" data-lan-debug-panel="security" ${activeTab === "security" ? "" : "hidden"}>
                <div class="syfe-lansec" data-lansec-body="1"></div>
            </div>
            <div class="syfe-landebug__panel" data-lan-debug-panel="discovery" ${activeTab === "discovery" ? "" : "hidden"}>
                <div class="syfe-landbg" data-landbg-body="1">
                    <div class="syfe-landbg__toolbar">
                        <span class="syfe-landbg__count" data-landbg-count="1"></span>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text syfe-landebug__btn" data-landbg-refresh="1" title="重新读取发现缓存与发现日志">刷新</button>
                        <button class="b3-button b3-button--text syfe-landebug__btn" data-landbg-announce="1" title="立即发送一次 IPv4 广播、IPv6 组播与第三方互传公告">主动公告</button>
                        <button class="b3-button b3-button--text syfe-landebug__btn" data-landbg-copy="1" title="复制全部发现日志（新 → 旧）">复制日志</button>
                        <button class="b3-button b3-button--text syfe-landebug__btn" data-landbg-clear="1" title="清空内存中的发现日志">清空</button>
                    </div>
                    <div class="syfe-landbg__sectionhead">
                        <span class="syfe-landbg__title">发现日志</span>
                        <span class="syfe-landbg__muted" data-landbg-logsmeta="1"></span>
                    </div>
                    <div class="syfe-landbg__logs" data-landbg-logs="1"></div>
                    <div class="syfe-landbg__sectionhead">
                        <span class="syfe-landbg__title">发现缓存</span>
                        <span class="syfe-landbg__muted" data-landbg-cachemeta="1"></span>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text syfe-landebug__btn" data-landbg-copy-cache="1" title="复制发现缓存 JSON">复制缓存</button>
                    </div>
                    <div class="syfe-landbg__cache" data-landbg-cache="1"></div>
                </div>
            </div>
            <div class="syfe-landebug__err" data-lan-debug-err="1" hidden></div>
        </div>`,
    });
    activeTransferDebugDialog = modal;
    modal.element.classList.add("syfe-landebug-dialog");
    let mountAlive = true;
    let securityRenderToken = 0;
    const isAlive = (): boolean => mountAlive && modal.element.isConnected;
    const q = <T extends HTMLElement = HTMLElement>(sel: string): T => modal.element.querySelector(sel) as T;
    const root = q<HTMLElement>("[data-lan-debug-dialog]");
    const httpPanel = q<HTMLElement>('[data-lan-debug-panel="http"]');
    const securityPanel = q<HTMLElement>('[data-lan-debug-panel="security"]');
    const discoveryPanel = q<HTMLElement>('[data-lan-debug-panel="discovery"]');
    const listEl = q<HTMLElement>("[data-lanhttp-list]");
    const countEl = q<HTMLElement>("[data-lanhttp-count]");
    const totalEl = q<HTMLElement>("[data-lanhttp-total]");
    const errEl = q<HTMLElement>("[data-lan-debug-err]");
    const dirEl = q<HTMLSelectElement>('[data-lanhttp-filter="direction"]');
    const keywordEl = q<HTMLInputElement>('[data-lanhttp-filter="keyword"]');
    const errorsEl = q<HTMLInputElement>('[data-lanhttp-filter="errors"]');
    const copyBtn = q<HTMLButtonElement>("[data-lanhttp-copy]");
    const clearBtn = q<HTMLButtonElement>("[data-lanhttp-clear]");
    const secBody = q<HTMLElement>("[data-lansec-body]");
    const dbgCountEl = q<HTMLElement>("[data-landbg-count]");
    const dbgTotalEl = q<HTMLElement>("[data-landbg-total]");
    const dbgLogsEl = q<HTMLElement>("[data-landbg-logs]");
    const dbgLogsMetaEl = q<HTMLElement>("[data-landbg-logsmeta]");
    const dbgCacheEl = q<HTMLElement>("[data-landbg-cache]");
    const dbgCacheMetaEl = q<HTMLElement>("[data-landbg-cachemeta]");
    const dbgCopyBtn = q<HTMLButtonElement>("[data-landbg-copy]");
    const dbgClearBtn = q<HTMLButtonElement>("[data-landbg-clear]");
    const dbgCopyCacheBtn = q<HTMLButtonElement>("[data-landbg-copy-cache]");
    const showErr = (msg: string): void => {
        if (!isAlive()) return;
        errEl.textContent = msg;
        errEl.hidden = !msg;
    };

    const copyText = async (text: string, okMsg: string): Promise<void> => {
        showErr("");
        try {
            await navigator.clipboard.writeText(text);
            const action = lanDebugCopyResultAction(isAlive(), true);
            if (action.showSuccess) showMessage(okMsg, 2000, "info");
        } catch (e) {
            const action = lanDebugCopyResultAction(isAlive(), false);
            if (action.showErr) showErr(`复制失败：${(e as Error)?.message || e}`);
        }
    };

    const renderHttp = (): void => {
        const total = getLanHttpLogCount();
        const direction = dirEl.value === "in" || dirEl.value === "out" ? dirEl.value as LanHttpLogDirection : "all";
        const keyword = keywordEl.value || "";
        currentRows = listLanHttpLogs({direction, onlyErrors: errorsEl.checked, keyword});
        totalEl.textContent = String(total);
        countEl.textContent = currentRows.length === total
            ? `共 ${total} 条 HTTP 日志`
            : `筛选结果 ${currentRows.length} 条 / 共 ${total} 条`;
        copyBtn.disabled = currentRows.length === 0;
        clearBtn.disabled = total === 0;
        listEl.innerHTML = currentRows.length
            ? currentRows.map(lanDebugHttpRowHtml).join("")
            : `<div class="syfe-lanhttp__empty" data-lanhttp-empty="1">${total === 0 ? "暂无 HTTP 请求日志。触发一次局域网收发、互传探测或网页互传请求后会显示在这里。" : "没有符合当前筛选条件的 HTTP 日志。"}</div>`;
    };

    let lastSecurityDetails: ReturnType<typeof getLocalSendIdentityDetails> = null;
    const renderSecurity = async (): Promise<void> => {
        if (!isAlive()) return;
        const token = ++securityRenderToken;
        const pendingValidation = pendingCustomCert && pendingCustomKey
            ? validateCustomLocalSendIdentity(pendingCustomCert.bytes, pendingCustomKey.bytes)
            : null;
        const details = await getLocalSendIdentityDetailsAsync(plugin);
        if (!lanDebugAsyncApplies(token, securityRenderToken, isAlive())) return;
        lastSecurityDetails = details;
        secBody.innerHTML = lanDebugSecurityBodyHtml(plugin, resetArmed, {
            certName: pendingCustomCert?.name || "",
            keyName: pendingCustomKey?.name || "",
            applying: applyingCustomCert,
            validation: pendingValidation,
        }, details);
        secBody.querySelectorAll<HTMLButtonElement>("[data-lansec-copy]").forEach(btn => {
            btn.addEventListener("click", () => {
                const d = lastSecurityDetails;
                if (!d) { showErr("当前环境无法读取本机证书身份"); return; }
                const what = btn.dataset.lansecCopy || "";
                if (what === "fp") void copyText(d.fingerprint, "已复制本机证书指纹");
                else if (what === "cert") void copyText(d.certPem, "已复制证书 PEM");
                else if (what === "pubkey") {
                    if (!d.publicKeyPem) { showErr("当前环境无法导出公钥"); return; }
                    void copyText(d.publicKeyPem, "已复制公钥 PEM");
                }
            });
        });
        secBody.querySelectorAll<HTMLButtonElement>("[data-lansec-pick]").forEach(btn => {
            btn.addEventListener("click", () => {
                const kind = btn.dataset.lansecPick === "key" ? "key" : "cert";
                const input = secBody.querySelector<HTMLInputElement>(`[data-lansec-input="${kind}"]`);
                try { input?.click(); } catch { /* 某些环境不支持文件选择，可通过拖入或外部导入 */ }
            });
        });
        secBody.querySelectorAll<HTMLInputElement>("[data-lansec-input]").forEach(input => {
            input.addEventListener("change", () => {
                const kind = input.dataset.lansecInput === "key" ? "key" : "cert";
                const file = input.files && input.files[0];
                if (!file) return;
                showErr("");
                void readFileBytes(file).then(bytes => {
                    if (!isAlive()) return;
                    if (kind === "key") pendingCustomKey = {name: file.name || "私钥", bytes};
                    else pendingCustomCert = {name: file.name || "证书", bytes};
                    void renderSecurity();
                }).catch((e: any) => {
                    showErr(`读取${kind === "key" ? "私钥" : "证书"}文件失败：${String(e?.message || e)}`);
                });
            });
        });
        const applyCustomBtn = secBody.querySelector<HTMLButtonElement>("[data-lansec-custom-apply]");
        if (applyCustomBtn) {
            applyCustomBtn.addEventListener("click", async () => {
                if (applyingCustomCert || !pendingCustomCert || !pendingCustomKey) return;
                showErr("");
                applyingCustomCert = true;
                void renderSecurity();
                const res = await applyCustomLocalSendIdentity(plugin, pendingCustomCert.bytes, pendingCustomKey.bytes);
                if (!res.ok) {
                    applyingCustomCert = false;
                    if (!isAlive()) return;
                    void renderSecurity();
                    showErr(`应用自定义证书失败：${res.error || "未知错误"}`);
                    showMessage("应用自定义证书失败", 3200, "error");
                    return;
                }
                const side = await restartLocalSendHttpsServer(plugin as any, res.fingerprint ? {expectedFingerprint: res.fingerprint} : undefined);
                applyingCustomCert = false;
                if (side.rolledBack) {
                    // 新证书未被实际生效（加载失败/服务端回退/旁路启动失败），已恢复上一份证书身份；保留已选文件便于重新尝试。
                    if (!isAlive()) return;
                    void renderSecurity();
                    showErr(side.error || "自定义证书未能生效，已恢复原证书身份");
                    showMessage("自定义证书未生效，已恢复原证书身份", 3800, "error");
                    return;
                }
                pendingCustomCert = null;
                pendingCustomKey = null;
                if (!isAlive()) return;
                void renderSecurity();
                if (side.error) {
                    showErr(`自定义证书已应用，但 HTTPS 旁路重启失败：${side.error}`);
                    showMessage("自定义证书已应用，但 HTTPS 旁路重启失败", 3600, "error");
                } else if (side.port > 0) {
                    showMessage("自定义证书已应用，HTTPS 互传旁路已重启", 3200, "info");
                } else {
                    showMessage("自定义证书已应用（局域网服务未启动，下次启动生效）", 3200, "info");
                }
            });
        }
        const resetBtn = secBody.querySelector<HTMLButtonElement>("[data-lansec-reset]");
        if (resetBtn) {
            resetBtn.addEventListener("click", async () => {
                showErr("");
                if (!resetArmed) {
                    resetArmed = true;
                    void renderSecurity();
                    return;
                }
                resetArmed = false;
                pendingCustomCert = null;
                pendingCustomKey = null;
                applyingCustomCert = false;
                resetBtn.disabled = true;
                const res = await resetLocalSendIdentity(plugin);
                if (!res.ok) {
                    if (!isAlive()) return;
                    void renderSecurity();
                    showErr(`重置证书身份失败：${res.error || "未知错误"}`);
                    showMessage("重置证书身份失败", 3200, "error");
                    return;
                }
                const side = await restartLocalSendHttpsServer(plugin as any);
                if (!isAlive()) return;
                void renderSecurity();
                if (side.error) {
                    showErr(`证书身份已重置，但 HTTPS 旁路重启失败：${side.error}`);
                    showMessage("证书身份已重置，但 HTTPS 旁路重启失败", 3600, "error");
                } else if (side.port > 0) {
                    showMessage("证书身份已重置，HTTPS 互传旁路已重启", 3200, "info");
                } else {
                    showMessage("证书身份已重置（局域网服务未启动，下次启动生效）", 3200, "info");
                }
            });
        }
    };

    const renderDiscovery = (): void => {
        const rawLogs = listLanDiscoveryDebugLogs();
        const logs = [...rawLogs].reverse();
        const cache = buildLanDiscoveryCacheSnapshot();
        const addressCount = cache.reduce((n, entry) => n + entry.addresses.length, 0);
        dbgTotalEl.textContent = String(rawLogs.length);
        dbgCountEl.textContent = `共 ${rawLogs.length} 条发现日志 · 最多保留 ${LAN_DISCOVERY_DEBUG_LOG_MAX} 条`;
        dbgLogsMetaEl.textContent = logs.length ? "新 → 旧 · 点击单行可复制" : "";
        dbgCopyBtn.disabled = logs.length === 0;
        dbgClearBtn.disabled = rawLogs.length === 0;
        dbgLogsEl.innerHTML = logs.length
            ? logs.map((entry, idx) => `<div class="syfe-landbg__log" data-landbg-log-idx="${idx}" title="点击复制这条发现日志"><span class="syfe-landbg__log-time">[${esc(formatLanDiscoveryDebugLogTime(entry.timestamp))}]</span><span class="syfe-landbg__log-text">${esc(entry.text)}</span></div>`).join("")
            : `<div class="syfe-landbg__empty" data-landbg-logs-empty="1">暂无发现日志。启动设备发现、收到设备公告或收到 /register 请求后会显示在这里。</div>`;
        dbgCacheMetaEl.textContent = cache.length ? `${cache.length} 台设备 · ${addressCount} 个地址` : "";
        dbgCopyCacheBtn.disabled = cache.length === 0;
        dbgCacheEl.innerHTML = cache.length
            ? cache.map(entry => `<div class="syfe-landbg__cache-row" data-landbg-cache-row="${esc(entry.deviceId)}">
                <div class="syfe-landbg__cache-head">
                    <span class="syfe-landbg__cache-name">${esc(entry.name || "未知设备")}</span>
                    <span class="syfe-landbg__tag">${entry.protocol === "thirdparty" ? "第三方互传" : "局域网同步"}</span>
                    <span class="syfe-landbg__cache-seen">最近发现 ${esc(lanDebugDiscoveryTimeText(entry.lastSeen))}</span>
                </div>
                <code class="syfe-landbg__cache-id">${esc(entry.deviceId)}</code>
                <div class="syfe-landbg__cache-addrs">${entry.addresses.length ? entry.addresses.map(addr => `<code>${esc(addr)}</code>`).join(" ") : `<span class="syfe-landbg__muted">（无地址）</span>`}</div>
            </div>`).join("")
            : `<div class="syfe-landbg__empty" data-landbg-cache-empty="1">暂无发现缓存。收到设备公告或完成探测后，会按设备 ID 汇总最近发现的地址。</div>`;
    };

    const setTab = (tab: "http" | "security" | "discovery"): void => {
        activeTab = tab;
        resetArmed = false;
        root.dataset.lanDebugTab = tab;
        modal.element.querySelectorAll<HTMLElement>("[data-debug-tab]").forEach(el => {
            el.classList.toggle("is-active", el.dataset.debugTab === tab);
        });
        httpPanel.hidden = tab !== "http";
        securityPanel.hidden = tab !== "security";
        discoveryPanel.hidden = tab !== "discovery";
        if (tab === "http") renderHttp();
        else if (tab === "security") void renderSecurity();
        else renderDiscovery();
    };

    modal.element.querySelectorAll<HTMLElement>("[data-debug-tab]").forEach(el => {
        el.addEventListener("click", () => {
            const tab = el.dataset.debugTab;
            setTab(tab === "security" ? "security" : tab === "discovery" ? "discovery" : "http");
        });
    });
    q("[data-landbg-refresh]").addEventListener("click", () => {
        showErr("");
        renderDiscovery();
    });
    q("[data-landbg-announce]").addEventListener("click", () => {
        showErr("");
        const res = announceLanDiscoveryNow();
        renderDiscovery();
        if (!res.ok) {
            showErr(res.message);
            showMessage(res.message, 3200, "error");
        } else {
            showMessage(res.message, 2400, "info");
        }
    });
    dbgCopyBtn.addEventListener("click", () => {
        const logs = [...listLanDiscoveryDebugLogs()].reverse();
        if (!logs.length) {
            showMessage("暂无发现日志可复制", 2000, "info");
            return;
        }
        void copyText(lanDebugNeutralizeText(formatLanDiscoveryDebugLogsForCopy(logs)), `已复制 ${logs.length} 条发现日志`);
    });
    dbgClearBtn.addEventListener("click", () => {
        showErr("");
        const n = clearLanDiscoveryDebugLogs();
        renderDiscovery();
        showMessage(n > 0 ? `已清空 ${n} 条发现日志` : "发现日志已是空的", 1800, "info");
    });
    dbgCopyCacheBtn.addEventListener("click", () => {
        const entries = buildLanDiscoveryCacheSnapshot();
        if (!entries.length) {
            showMessage("暂无发现缓存可复制", 2000, "info");
            return;
        }
        void copyText(JSON.stringify({generatedAt: new Date().toISOString(), count: entries.length, entries}, null, 2), `已复制 ${entries.length} 台设备的发现缓存`);
    });
    dbgLogsEl.addEventListener("click", (e) => {
        const row = (e.target as HTMLElement | null)?.closest?.("[data-landbg-log-idx]") as HTMLElement | null;
        if (!row) return;
        const idx = Number(row.dataset.landbgLogIdx);
        const logs = [...listLanDiscoveryDebugLogs()].reverse();
        const entry = logs[idx];
        if (!entry) return;
        void copyText(lanDebugNeutralizeText(formatLanDiscoveryDebugLogLine(entry)), "已复制该条发现日志");
    });
    dirEl.addEventListener("change", renderHttp);
    errorsEl.addEventListener("change", renderHttp);
    keywordEl.addEventListener("input", renderHttp);
    q("[data-lanhttp-refresh]").addEventListener("click", () => { showErr(""); renderHttp(); });
    copyBtn.addEventListener("click", () => {
        const direction = dirEl.value === "in" || dirEl.value === "out" ? dirEl.value as LanHttpLogDirection : "all";
        const logs = listLanHttpLogs({direction, onlyErrors: errorsEl.checked, keyword: keywordEl.value || ""});
        if (!logs.length) return;
        void copyText(lanDebugNeutralizeText(formatLanHttpLogsForCopy(logs)), `已复制 ${logs.length} 条 HTTP 日志`);
    });
    clearBtn.addEventListener("click", () => {
        showErr("");
        const n = clearLanHttpLogs();
        renderHttp();
        showMessage(n > 0 ? `已清空 ${n} 条 HTTP 日志` : "HTTP 日志已是空的", 1800, "info");
    });
    listEl.addEventListener("click", (e) => {
        const row = (e.target as HTMLElement | null)?.closest?.("[data-lanhttp-row-id]") as HTMLElement | null;
        if (!row) return;
        const entry = currentRows.find(item => item.id === row.dataset.lanhttpRowId);
        if (!entry) return;
        void copyText(lanDebugNeutralizeText(formatLanHttpLogLine(entry)), "已复制该条 HTTP 日志");
    });
    q("[data-lan-debug-close]").addEventListener("click", () => {
        if (activeTransferDebugDialog === modal) activeTransferDebugDialog = null;
        try { modal.destroy(); } catch { /* 忽略 */ }
    });
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanDebugDialogDestroyPlan(activeTransferDebugDialog, modal);
        mountAlive = false;
        if (plan.invalidateAsync) securityRenderToken += 1;
        if (plan.clearActive) activeTransferDebugDialog = null;
    };
    let modalClosed = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanNetModalDestroyAction(modalClosed);
        if (!action.cleanup) return;
        modalClosed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    if (activeTab === "security") void renderSecurity();
    else if (activeTab === "discovery") renderDiscovery();
    else renderHttp();
    return modal;
}

export function readLanTransferDebugDialogSnapshot(): {
    open: boolean;
    tab?: string;
    http?: {
        count: number;
        loaded: number;
        empty: boolean;
        rows: Array<{id: string; direction: string; method: string; path: string; status: number; text: string}>;
    };
    security?: {
        present: boolean;
        fingerprint: string;
        certLength: number;
        publicKeyLength: number;
        status: string;
        armed: boolean;
        empty: boolean;
    };
    discovery?: {
        count: number;
        loaded: number;
        empty: boolean;
        logs: Array<{time: string; text: string; line: string}>;
        cacheLoaded: number;
        cacheEmpty: boolean;
        cache: Array<{deviceId: string; name: string; protocol: string; addresses: string[]; text: string}>;
        countText: string;
        cacheMetaText: string;
    };
    error?: string;
} {
    const root = document.querySelector(".syfe-landebug[data-lan-debug-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    const errorEl = root.querySelector<HTMLElement>("[data-lan-debug-err]");
    const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-lanhttp-row-id]")).map(row => ({
        id: String(row.dataset.lanhttpRowId || ""),
        direction: String(row.dataset.lanhttpDirection || ""),
        method: String(row.querySelector(".syfe-lanhttp__method")?.textContent || ""),
        path: String(row.querySelector(".syfe-lanhttp__path")?.textContent || ""),
        status: Number(row.dataset.lanhttpStatus || 0),
        text: String(row.textContent || "").replace(/\s+/g, " ").trim(),
    }));
    const fpEl = root.querySelector<HTMLElement>("[data-lansec-fp]");
    const certEl = root.querySelector<HTMLTextAreaElement>("[data-lansec-cert]");
    const pubEl = root.querySelector<HTMLTextAreaElement>("[data-lansec-pubkey]");
    const statusEl = root.querySelector<HTMLElement>("[data-lansec-status]");
    const resetBtn = root.querySelector<HTMLElement>("[data-lansec-reset]");
    const dbgLogs = Array.from(root.querySelectorAll<HTMLElement>("[data-landbg-log-idx]")).map(row => {
        const time = String(row.querySelector(".syfe-landbg__log-time")?.textContent || "");
        const text = String(row.querySelector(".syfe-landbg__log-text")?.textContent || "");
        return {time, text, line: `${time} ${text}`.trim()};
    });
    const dbgCache = Array.from(root.querySelectorAll<HTMLElement>("[data-landbg-cache-row]")).map(row => ({
        deviceId: String(row.dataset.landbgCacheRow || ""),
        name: String(row.querySelector(".syfe-landbg__cache-name")?.textContent || ""),
        protocol: String(row.querySelector(".syfe-landbg__tag")?.textContent || ""),
        addresses: Array.from(row.querySelectorAll<HTMLElement>(".syfe-landbg__cache-addrs code")).map(code => String(code.textContent || "")),
        text: String(row.textContent || "").replace(/\s+/g, " ").trim(),
    }));
    return {
        open: true,
        tab: String(root.dataset.lanDebugTab || ""),
        http: {
            count: Number(root.querySelector<HTMLElement>("[data-lanhttp-total]")?.textContent || 0),
            loaded: rows.length,
            empty: !!root.querySelector("[data-lanhttp-empty]"),
            rows,
        },
        security: {
            present: !!fpEl || !!root.querySelector("[data-lansec-empty]"),
            fingerprint: String(fpEl?.dataset.lansecFp || fpEl?.textContent || ""),
            certLength: String(certEl?.value || "").length,
            publicKeyLength: String(pubEl?.value || "").length,
            status: String(statusEl?.dataset.lansecStatus || statusEl?.textContent || ""),
            armed: resetBtn?.classList.contains("is-armed") === true || /确认重置/.test(String(resetBtn?.textContent || "")),
            empty: !!root.querySelector("[data-lansec-empty]"),
        },
        discovery: {
            count: Number(root.querySelector<HTMLElement>("[data-landbg-total]")?.textContent || 0),
            loaded: dbgLogs.length,
            empty: !!root.querySelector("[data-landbg-logs-empty]"),
            logs: dbgLogs,
            cacheLoaded: dbgCache.length,
            cacheEmpty: !!root.querySelector("[data-landbg-cache-empty]"),
            cache: dbgCache,
            countText: String(root.querySelector<HTMLElement>("[data-landbg-count]")?.textContent || ""),
            cacheMetaText: String(root.querySelector<HTMLElement>("[data-landbg-cachemeta]")?.textContent || ""),
        },
        error: errorEl && !errorEl.hidden ? String(errorEl.textContent || "") : "",
    };
}
