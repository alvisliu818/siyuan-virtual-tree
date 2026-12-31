// 同步冲突合并对话框（参考 easy-sync conflict-merge-modal 按功能并入）。
// 读取冲突报告中的「原路径 → 冲突副本」，逐块选择本地/副本内容，写回原文件并清理已处理的副本。
import {Dialog, showMessage, confirm} from "siyuan";
import {readBinaryFile, readTextFile, removeFile, writeBinaryFile, writeFile} from "../api/file";
import type {LanSyncConflictMergeIo} from "../api/lan-sync";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {isKernelPath, joinPath, sepFor} from "../utils/path";
import {
    buildConflictMergeModel,
    conflictListMatchesFilter,
    conflictMergeListCounts,
    defaultConflictMergeChoices,
    findConflictNeighborIndex,
    formatConflictListCounts,
    formatConflictMergeChoiceStats,
    isConflictMergeBinaryContent,
    isConflictMergeTextPath,
    isConflictMergeUtf8Compatible,
    classifyConflictPairReadFailure,
    mergeConflictModel,
    withConflictUtf8Bom,
    parseConflictCopyEntry,
    type ConflictCopyPair,
    type ConflictListFilter,
    type ConflictListItemKind,
    type ConflictMergeChoice,
    type ConflictMergeModel,
    type ConflictResolutionAction,
} from "../utils/sync-conflict-merge";

export interface SyncConflictMergeDialogOptions {
    localRoot: string;
    entries: string[];
    /** 可选：由同步引擎按相对路径提供读写/删除（局域网同步在移动端内核/共享目录也可用） */
    io?: LanSyncConflictMergeIo;
    /** 可选：标记为目录副本的冲突条目（格式同 entries，目录副本不提供逐块/二进制覆盖，仅提示手动处理） */
    directoryEntries?: string[];
    onResolved?: (entry: string, originalPath: string, copyPath: string, action?: ConflictResolutionAction) => void;
    onAllResolved?: () => void;
}

/** 0.6.1029：同步冲突合并弹窗异步阶段。 */
export type SyncConflictMergeLifecycleStage = "select-start" | "select-apply" | "binary-start" | "binary-finish" | "binary-error" | "merge-start" | "merge-finish" | "merge-error" | "merge-remove-error";

/** 0.6.1029：同步冲突合并弹窗读取、覆盖/恢复、合并保存的生命周期门控计划。 */
export interface SyncConflictMergeLifecyclePlan {
    proceed: boolean;
    commit: boolean;
    updateUi: boolean;
    notify: boolean;
    advance: boolean;
}

/** 0.6.1029：弹窗销毁后仅保留已完成落盘的数据回调，不再读取、操作已销毁界面、提示或推进下一个冲突。 */
export function syncConflictMergeLifecyclePlan(alive: boolean, stage: SyncConflictMergeLifecycleStage): SyncConflictMergeLifecyclePlan {
    const live = alive === true;
    const empty: SyncConflictMergeLifecyclePlan = {proceed: false, commit: false, updateUi: false, notify: false, advance: false};
    if (!live) {
        if (stage === "binary-finish" || stage === "merge-finish") {
            return {proceed: false, commit: true, updateUi: false, notify: false, advance: false};
        }
        return empty;
    }
    switch (stage) {
    case "select-start":
    case "binary-start":
    case "merge-start":
        return {proceed: true, commit: false, updateUi: false, notify: false, advance: false};
    case "select-apply":
        return {proceed: false, commit: true, updateUi: true, notify: false, advance: false};
    case "binary-finish":
    case "merge-finish":
        return {proceed: false, commit: true, updateUi: true, notify: true, advance: true};
    case "binary-error":
    case "merge-error":
    case "merge-remove-error":
        return {proceed: false, commit: false, updateUi: true, notify: true, advance: false};
    default:
        return empty;
    }
}

/** 测试用：0.6.1029 同步冲突合并弹窗读取/覆盖/合并保存销毁后门控（8 项）。 */
export function syncConflictMergeLifecycle1029ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const selectStartAlive = syncConflictMergeLifecyclePlan(true, "select-start");
    const selectStartClosed = syncConflictMergeLifecyclePlan(false, "select-start");
    const selectApplyAlive = syncConflictMergeLifecyclePlan(true, "select-apply");
    const selectApplyClosed = syncConflictMergeLifecyclePlan(false, "select-apply");
    const binaryStartAlive = syncConflictMergeLifecyclePlan(true, "binary-start");
    const binaryStartClosed = syncConflictMergeLifecyclePlan(false, "binary-start");
    const binaryFinishAlive = syncConflictMergeLifecyclePlan(true, "binary-finish");
    const binaryFinishClosed = syncConflictMergeLifecyclePlan(false, "binary-finish");
    const binaryErrorAlive = syncConflictMergeLifecyclePlan(true, "binary-error");
    const binaryErrorClosed = syncConflictMergeLifecyclePlan(false, "binary-error");
    const mergeStartAlive = syncConflictMergeLifecyclePlan(true, "merge-start");
    const mergeStartClosed = syncConflictMergeLifecyclePlan(false, "merge-start");
    const mergeFinishAlive = syncConflictMergeLifecyclePlan(true, "merge-finish");
    const mergeFinishClosed = syncConflictMergeLifecyclePlan(false, "merge-finish");
    const mergeRemoveErrAlive = syncConflictMergeLifecyclePlan(true, "merge-remove-error");
    const mergeRemoveErrClosed = syncConflictMergeLifecyclePlan(false, "merge-remove-error");
    const unknown = syncConflictMergeLifecyclePlan(true, "unknown" as any);
    const checks = [
        {name: "选择读取启动时弹窗存活允许读取，已销毁拒绝", pass: selectStartAlive.proceed === true && selectStartAlive.commit === false && selectStartClosed.proceed === false && selectStartClosed.commit === false},
        {name: "选择读取完成时弹窗存活提交并更新界面，已销毁不提交不更新", pass: selectApplyAlive.commit === true && selectApplyAlive.updateUi === true && selectApplyAlive.notify === false && selectApplyAlive.advance === false && selectApplyClosed.commit === false && selectApplyClosed.updateUi === false},
        {name: "二进制操作启动仅弹窗存活允许执行", pass: binaryStartAlive.proceed === true && binaryStartAlive.commit === false && binaryStartClosed.proceed === false && binaryStartClosed.commit === false},
        {name: "二进制操作完成时弹窗存活提交、更新界面、提示并推进，销毁后仅提交数据", pass: binaryFinishAlive.commit === true && binaryFinishAlive.updateUi === true && binaryFinishAlive.notify === true && binaryFinishAlive.advance === true && binaryFinishClosed.commit === true && binaryFinishClosed.updateUi === false && binaryFinishClosed.notify === false && binaryFinishClosed.advance === false},
        {name: "二进制操作失败仅弹窗存活更新界面并提示", pass: binaryErrorAlive.commit === false && binaryErrorAlive.updateUi === true && binaryErrorAlive.notify === true && binaryErrorAlive.advance === false && binaryErrorClosed.updateUi === false && binaryErrorClosed.notify === false},
        {name: "合并保存启动仅弹窗存活允许写入", pass: mergeStartAlive.proceed === true && mergeStartAlive.commit === false && mergeStartClosed.proceed === false && mergeStartClosed.commit === false},
        {name: "合并保存完成时弹窗存活提交、更新界面、提示并推进，销毁后仅提交数据", pass: mergeFinishAlive.commit === true && mergeFinishAlive.updateUi === true && mergeFinishAlive.notify === true && mergeFinishAlive.advance === true && mergeFinishClosed.commit === true && mergeFinishClosed.updateUi === false && mergeFinishClosed.notify === false && mergeFinishClosed.advance === false},
        {name: "合并保存删除副本失败仅存活恢复按钮并提示，未知阶段一律拒绝", pass: mergeRemoveErrAlive.commit === false && mergeRemoveErrAlive.updateUi === true && mergeRemoveErrAlive.notify === true && mergeRemoveErrClosed.updateUi === false && mergeRemoveErrClosed.notify === false && unknown.proceed === false && unknown.commit === false && unknown.updateUi === false && unknown.notify === false && unknown.advance === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

interface ConflictPairState {
    pair: ConflictCopyPair;
    originalPath: string;
    copyPath: string;
    status: "pending" | "loading" | "ready" | "unsupported" | "error" | "resolved";
    error?: string;
    localText?: string;
    remoteText?: string;
    model?: ConflictMergeModel;
    choices?: ConflictMergeChoice[];
    kind: ConflictListItemKind;
    isDirectory?: boolean;
    binaryBusy?: boolean;
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function isSafeRelative(rel: string): boolean {
    if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.startsWith("\\\\")) return false;
    const parts = rel.replace(/\\/g, "/").split("/");
    return parts.every(p => p !== "..");
}

function resolveRoot(localRoot: string): string {
    const raw = String(localRoot ?? "").trim();
    if (!raw) return "";
    if (isKernelPath(raw)) return toSystemPath(raw, getWorkspacePath());
    return raw;
}

function joinRel(root: string, rel: string): string {
    const sep = sepFor(root);
    return joinPath(root, rel.replace(/\\/g, "/").replace(/\//g, sep));
}

function fileLabel(rel: string): string {
    const clean = rel.replace(/\\/g, "/").replace(/\/+$/, "");
    const idx = clean.lastIndexOf("/");
    return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function openSyncConflictMergeDialog(opts: SyncConflictMergeDialogOptions): Dialog | null {
    const io = opts.io;
    const root = io ? "" : resolveRoot(opts.localRoot);
    if (!io && !root) {
        showMessage("未找到本端同步目录，无法解决冲突", 3500, "error");
        return null;
    }
    const seen = new Set<string>();
    const states: ConflictPairState[] = [];
    for (const entry of opts.entries || []) {
        const pair = parseConflictCopyEntry(entry);
        if (!pair || !isSafeRelative(pair.originalRel) || !isSafeRelative(pair.copyRel)) continue;
        const key = `${pair.originalRel}\u0000${pair.copyRel}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const originalPath = io ? pair.originalRel : joinRel(root, pair.originalRel);
        const copyPath = io ? pair.copyRel : joinRel(root, pair.copyRel);
        const isDirectory = Array.isArray(opts.directoryEntries) && opts.directoryEntries.includes(pair.raw);
        const textCapable = !isDirectory && isConflictMergeTextPath(pair.originalRel) && isConflictMergeTextPath(pair.copyRel);
        states.push({
            pair,
            originalPath,
            copyPath,
            isDirectory,
            kind: isDirectory ? "directory" : textCapable ? "text" : "binary",
            status: textCapable ? "pending" : "unsupported",
        });
    }
    if (states.length === 0) {
        showMessage("没有可处理的冲突副本", 3000, "info");
        return null;
    }

    let selected = states.findIndex(s => s.status !== "resolved");
    let loadingToken = 0;
    let listFilter: ConflictListFilter = "all";
    let listQuery = "";
    const dialog = new Dialog({
        title: "同步冲突合并",
        width: "880px",
        height: "640px",
        content: `
            <div class="b3-dialog__content syfe-cfm">
                <div class="syfe-cfm__side">
                    <div class="syfe-cfm__filters">
                        <select class="b3-select" id="syfe-cfm-filter" title="按类型或处理状态筛选冲突副本">
                            <option value="all">全部</option>
                            <option value="unresolved">待处理</option>
                            <option value="text">可合并文本</option>
                            <option value="binary">非文本</option>
                            <option value="directory">目录副本</option>
                            <option value="resolved">已处理</option>
                        </select>
                        <input class="b3-text-field" id="syfe-cfm-search" type="text" placeholder="搜索文件名或路径…" title="按原文件或冲突副本路径搜索，多个关键词用空格分隔" />
                        <div class="syfe-cfm__counts" id="syfe-cfm-counts"></div>
                    </div>
                    <div class="syfe-cfm__list" id="syfe-cfm-list"></div>
                    <div class="syfe-cfm__hint">逐块选择本地版本或冲突副本内容，保存后写回原文件并删除该冲突副本。</div>
                </div>
                <div class="syfe-cfm__main">
                    <div class="syfe-cfm__head" id="syfe-cfm-head"></div>
                    <div class="syfe-cfm__toolbar">
                        <button class="b3-button b3-button--text" id="syfe-cfm-prev" title="上一个可见冲突副本（Alt+↑）">上一个</button>
                        <button class="b3-button b3-button--text" id="syfe-cfm-next" title="下一个可见冲突副本（Alt+↓）">下一个</button>
                        <button class="b3-button b3-button--text" id="syfe-cfm-all-local">全部选本地</button>
                        <button class="b3-button b3-button--text" id="syfe-cfm-all-remote">全部选副本</button>
                        <span class="syfe-cfm__stats" id="syfe-cfm-stats"></span>
                    </div>
                    <div class="syfe-cfm__hunks" id="syfe-cfm-hunks"></div>
                    <div class="syfe-cfm__preview-wrap">
                        <div class="syfe-cfm__preview-title">合并预览</div>
                        <pre class="syfe-cfm__preview" id="syfe-cfm-preview"></pre>
                    </div>
                </div>
                <div class="syfe-cfm__actions">
                    <button class="b3-button b3-button--text" id="syfe-cfm-cancel">关闭</button>
                    <button class="b3-button b3-button--outline" id="syfe-cfm-save">保存合并结果</button>
                </div>
            </div>`,
    });
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const lifecycle = (stage: SyncConflictMergeLifecycleStage): SyncConflictMergeLifecyclePlan => syncConflictMergeLifecyclePlan(alive(), stage);
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        loadingToken++;
        originalDestroy();
    };
    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const listEl = q("#syfe-cfm-list");
    const headEl = q("#syfe-cfm-head");
    const hunksEl = q("#syfe-cfm-hunks");
    const previewEl = q("#syfe-cfm-preview");
    const statsEl = q("#syfe-cfm-stats");
    const saveBtn = q("#syfe-cfm-save") as HTMLButtonElement;
    const filterEl = q("#syfe-cfm-filter") as HTMLSelectElement;
    const searchEl = q("#syfe-cfm-search") as HTMLInputElement;
    const countsEl = q("#syfe-cfm-counts");
    const prevBtn = q("#syfe-cfm-prev") as HTMLButtonElement;
    const nextBtn = q("#syfe-cfm-next") as HTMLButtonElement;

    const itemMetaOf = (s: ConflictPairState) => ({
        kind: s.kind,
        resolved: s.status === "resolved",
        originalRel: s.pair.originalRel,
        copyRel: s.pair.copyRel,
    });
    const matchesListFilter = (s: ConflictPairState): boolean => conflictListMatchesFilter(itemMetaOf(s), listFilter, listQuery);

    const statusLabel = (s: ConflictPairState): string => {
        switch (s.status) {
            case "pending": return "待处理";
            case "loading": return "读取中…";
            case "ready": return s.model?.truncated ? "文本过大" : `${s.model?.changeCount ?? 0} 处差异`;
            case "unsupported": return s.error === "missing-original" ? "原文件缺失" : s.error === "missing-copy" ? "副本缺失" : s.isDirectory ? "目录副本" : "非文本";
            case "resolved": return "已处理";
            case "error": return "读取失败";
            default: return "";
        }
    };

    const renderList = (): void => {
        const counts = conflictMergeListCounts(states.map(itemMetaOf));
        const optionLabels: Record<string, string> = {
            all: `全部（${counts.all}）`,
            unresolved: `待处理（${counts.unresolved}）`,
            text: `可合并文本（${counts.text}）`,
            binary: `非文本（${counts.binary}）`,
            directory: `目录副本（${counts.directory}）`,
            resolved: `已处理（${counts.resolved}）`,
        };
        Array.from(filterEl.options).forEach(opt => {
            const label = optionLabels[opt.value];
            if (label) opt.textContent = label;
        });
        countsEl.textContent = formatConflictListCounts(counts) + (listFilter !== "all" || listQuery.trim() ? ` · 当前显示 ${states.filter(matchesListFilter).length} 个` : "");
        const visible = states.map((s, i) => ({s, i})).filter(({s}) => matchesListFilter(s));
        prevBtn.disabled = visible.length < 2;
        nextBtn.disabled = visible.length < 2;
        listEl.innerHTML = visible.length
            ? visible.map(({s, i}) => `
            <div class="syfe-cfm__item${i === selected ? " is-active" : ""}${s.status === "resolved" ? " is-done" : ""}" data-idx="${i}">
                <div class="syfe-cfm__item-name">${esc(fileLabel(s.pair.originalRel))}</div>
                <div class="syfe-cfm__item-path">${esc(s.pair.originalRel)}</div>
                <div class="syfe-cfm__item-status">${esc(statusLabel(s))}</div>
            </div>`).join("")
            : `<div class="syfe-cfm__list-empty">${states.some(s => s.status !== "resolved") && (listFilter === "all" || listQuery.trim()) ? "没有匹配当前筛选的冲突副本" : "当前筛选下没有冲突副本"}</div>`;
    };

    const renderEmpty = (text: string): void => {
        headEl.innerHTML = "";
        hunksEl.innerHTML = `<div class="syfe-cfm__empty">${esc(text)}</div>`;
        previewEl.textContent = "";
        statsEl.textContent = "";
        saveBtn.disabled = true;
    };

    const renderUnsupported = (s: ConflictPairState, text: string): void => {
        headEl.innerHTML = `
            <div class="syfe-cfm__title">${esc(s.pair.originalRel)}</div>
            <div class="syfe-cfm__sub">冲突副本：${esc(s.pair.copyRel)}</div>`;
        statsEl.textContent = "";
        previewEl.textContent = "";
        saveBtn.disabled = true;
        if (s.error === "missing-copy") {
            hunksEl.innerHTML = `
                <div class="syfe-cfm__empty">${esc(text)}</div>
                <div class="syfe-cfm__binary-actions" style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:12px">
                    <button class="b3-button b3-button--outline" data-cfm-action="dismiss-missing">标记为已处理</button>
                </div>`;
            return;
        }
        const canBinary = !s.isDirectory && (io ? typeof io.readBytes === "function" && typeof io.writeBytes === "function" : true);
        if (!canBinary) {
            hunksEl.innerHTML = `<div class="syfe-cfm__empty">${esc(text)}</div>`;
            return;
        }
        const busy = s.binaryBusy === true;
        const missingOriginal = s.error === "missing-original";
        hunksEl.innerHTML = `
            <div class="syfe-cfm__empty">${esc(text)}</div>
            <div class="syfe-cfm__binary-actions" style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:12px">
                ${missingOriginal ? `<button class="b3-button b3-button--outline" data-cfm-action="keep-local" disabled title="原文件不存在，保留原文件会丢失唯一的冲突副本，请用副本恢复原文件">保留原文件并删除副本</button>` : `<button class="b3-button b3-button--outline" data-cfm-action="keep-local" ${busy ? "disabled" : ""}>保留原文件并删除副本</button>`}
                <button class="b3-button b3-button--outline" data-cfm-action="take-copy" ${busy ? "disabled" : ""}>${missingOriginal ? "用副本恢复原文件" : "用副本覆盖原文件"}</button>
            </div>`;
    };

    const renderDetail = (): void => {
        const s = states[selected];
        if (!s) {
            const left = states.filter(x => x.status !== "resolved").length;
            renderEmpty(left === 0 ? "全部冲突已处理完成" : "请在左侧选择冲突文件");
            return;
        }
        if (s.status === "pending" || s.status === "loading") {
            renderEmpty("正在读取本地版本与冲突副本…");
            return;
        }
        if (s.status === "unsupported") {
            renderUnsupported(s, s.isDirectory
                ? "该冲突为目录副本，不支持逐块合并或用副本覆盖；请在文件管理器中比对后手动处理副本目录。"
                : s.error === "missing-original"
                    ? "原文件不存在或已被移动/删除，无法逐块合并；可用冲突副本恢复原文件（写回原路径并清理副本）。"
                    : s.error === "missing-copy"
                    ? "冲突副本已不存在（可能已被删除或移动），原文件未改动；无需合并，可标记为已处理或关闭。"
                    : s.error === "binary-content"
                    ? "该冲突文件内容包含二进制数据（NUL 字节），不支持逐块合并；可保留原文件并删除副本，或用副本覆盖原文件。"
                    : s.error === "non-utf8-content"
                        ? "该冲突文件不是 UTF-8 编码（可能为 GBK 等），逐块合并保存会改写文件编码，已停用；可保留原文件并删除副本，或用副本覆盖原文件。"
                        : "该冲突为非文本文件，不支持逐块合并；可保留原文件并删除副本，或用副本覆盖原文件。");
            return;
        }
        if (s.status === "error") {
            renderEmpty(`读取失败：${s.error || "未知错误"}`);
            return;
        }
        if (s.status === "resolved") {
            renderEmpty("该冲突已处理并清理副本。");
            return;
        }
        const model = s.model;
        const choices = s.choices || [];
        if (!model || model.truncated) {
            renderUnsupported(s, "文件行数超过合并上限（4000 行），无法逐块合并；可保留原文件并删除副本，或用副本覆盖原文件。");
            return;
        }
        headEl.innerHTML = `
            <div class="syfe-cfm__title">${esc(s.pair.originalRel)}</div>
            <div class="syfe-cfm__sub">冲突副本：${esc(s.pair.copyRel)}</div>`;
        statsEl.textContent = formatConflictMergeChoiceStats(model, choices);
        saveBtn.disabled = false;

        const parts: string[] = [];
        let changeOrdinal = 0;
        model.hunks.forEach((hunk, idx) => {
            if (hunk.type === "same") {
                const lines = hunk.left;
                const shown = lines.slice(0, 4);
                parts.push(`<div class="syfe-cfm__same">${shown.map(line => `<div class="syfe-cfm__line">${esc(line)}</div>`).join("")}${lines.length > shown.length ? `<div class="syfe-cfm__more">… 省略 ${lines.length - shown.length} 行相同内容</div>` : ""}</div>`);
                return;
            }
            const chosen = choices[idx] === "remote" ? "remote" : "local";
            changeOrdinal++;
            const side = (choice: ConflictMergeChoice, label: string, lines: string[]) => `
                <div class="syfe-cfm__side-pick${chosen === choice ? " is-selected" : ""}" data-hunk="${idx}" data-choice="${choice}" role="button" tabindex="0">
                    <div class="syfe-cfm__pick-label">${label}</div>
                    <div class="syfe-cfm__pick-lines">${(lines.length ? lines : [""]).map(line => `<div class="syfe-cfm__line">${esc(line)}</div>`).join("")}</div>
                </div>`;
            parts.push(`<div class="syfe-cfm__change-head" data-change-ordinal="${changeOrdinal}"><span>第 ${changeOrdinal}/${model.changeCount} 处差异</span><span>当前选择：${chosen === "remote" ? "冲突副本" : "本地版本"}</span></div>`);
            parts.push(`<div class="syfe-cfm__change">${side("local", "本地版本", hunk.left)}${side("remote", "冲突副本", hunk.right)}</div>`);
        });
        hunksEl.innerHTML = parts.join("");
        previewEl.textContent = mergeConflictModel(model, choices);
    };

    const readSideWithBom = async (rel: string, path: string): Promise<{text: string; utf8Compatible: boolean}> => {
        const readText = io ? io.read(rel) : readTextFile(path);
        const readBytes = io
            ? (typeof io.readBytes === "function" ? io.readBytes(rel).catch(() => null) : Promise.resolve(null))
            : readBinaryFile(path).then(buf => new Uint8Array(buf)).catch(() => null);
        const [text, bytes] = await Promise.all([readText, readBytes]);
        return {
            text: withConflictUtf8Bom(bytes, text),
            utf8Compatible: isConflictMergeUtf8Compatible(bytes),
        };
    };

    const select = async (idx: number): Promise<void> => {
        if (!lifecycle("select-start").proceed) return;
        if (idx < 0 || idx >= states.length) return;
        selected = idx;
        renderList();
        const s = states[selected];
        if (s.status === "pending") {
            s.status = "loading";
            renderDetail();
            const token = ++loadingToken;
            try {
                const [localRes, remoteRes] = await Promise.allSettled([
                    readSideWithBom(s.pair.originalRel, s.originalPath),
                    readSideWithBom(s.pair.copyRel, s.copyPath),
                ]);
                const applyPlan = lifecycle("select-apply");
                if (token !== loadingToken || !applyPlan.commit) return;
                const localFailed = localRes.status === "rejected";
                const remoteFailed = remoteRes.status === "rejected";
                const outcome = classifyConflictPairReadFailure(
                    localFailed ? {ok: false, error: (localRes as PromiseRejectedResult).reason} : {ok: true},
                    remoteFailed ? {ok: false, error: (remoteRes as PromiseRejectedResult).reason} : {ok: true},
                );
                if (outcome === "missing-original" || outcome === "missing-copy") {
                    s.kind = "binary";
                    s.status = "unsupported";
                    s.localText = undefined;
                    s.remoteText = undefined;
                    s.model = undefined;
                    s.choices = undefined;
                    s.error = outcome;
                } else if (localFailed || remoteFailed) {
                    throw (localFailed ? (localRes as PromiseRejectedResult).reason : (remoteRes as PromiseRejectedResult).reason);
                } else {
                    const localSide = (localRes as PromiseFulfilledResult<{text: string; utf8Compatible: boolean}>).value;
                    const remoteSide = (remoteRes as PromiseFulfilledResult<{text: string; utf8Compatible: boolean}>).value;
                    const localText = localSide.text;
                    const remoteText = remoteSide.text;
                    if (isConflictMergeBinaryContent(localText) || isConflictMergeBinaryContent(remoteText)) {
                        s.kind = "binary";
                        s.status = "unsupported";
                        s.localText = undefined;
                        s.remoteText = undefined;
                        s.model = undefined;
                        s.choices = undefined;
                        s.error = "binary-content";
                    } else if (!localSide.utf8Compatible || !remoteSide.utf8Compatible) {
                        s.kind = "binary";
                        s.status = "unsupported";
                        s.localText = undefined;
                        s.remoteText = undefined;
                        s.model = undefined;
                        s.choices = undefined;
                        s.error = "non-utf8-content";
                    } else {
                        s.localText = localText;
                        s.remoteText = remoteText;
                        s.model = buildConflictMergeModel(localText, remoteText);
                        s.choices = defaultConflictMergeChoices(s.model);
                        s.status = "ready";
                    }
                }
            } catch (e) {
                const applyPlan = lifecycle("select-apply");
                if (token !== loadingToken || !applyPlan.commit) return;
                s.error = (e as Error)?.message || String(e);
                s.status = "error";
            }
            const applyPlan = lifecycle("select-apply");
            if (applyPlan.updateUi && selected === idx) {
                renderList();
                renderDetail();
            }
            return;
        }
        renderDetail();
    };

    const applyAll = (choice: ConflictMergeChoice): void => {
        const s = states[selected];
        if (!s || s.status !== "ready" || !s.model) return;
        s.choices = s.model.hunks.map(h => h.type === "change" ? choice : "local");
        renderDetail();
    };

    const advanceAfterResolved = (plan: SyncConflictMergeLifecyclePlan): void => {
        if (!plan.commit) return;
        const next = states.findIndex((x, i) => i > selected && x.status !== "resolved" && matchesListFilter(x));
        const fallback = states.findIndex(x => x.status !== "resolved" && matchesListFilter(x));
        let target = next >= 0 ? next : fallback;
        if (target < 0) target = states.findIndex(x => x.status !== "resolved");
        if (plan.updateUi) renderList();
        if (target >= 0) {
            if (plan.advance) void select(target);
        } else {
            if (plan.updateUi) renderDetail();
            opts.onAllResolved?.();
        }
    };

    const runBinaryAction = (s: ConflictPairState, action: "keep-local" | "take-copy"): void => {
        if (!lifecycle("binary-start").proceed) return;
        if (!s || s.isDirectory || s.binaryBusy) return;
        if (s.status === "resolved") return;
        const missingOriginal = s.error === "missing-original";
        if (action === "keep-local" && missingOriginal) return;
        s.binaryBusy = true;
        renderList();
        renderDetail();
        let replaced = false;
        void (async () => {
            try {
                if (action === "take-copy") {
                    if (io?.readBytes && io?.writeBytes) {
                        const bytes = await io.readBytes(s.pair.copyRel);
                        await io.writeBytes(s.pair.originalRel, bytes);
                    } else if (!io) {
                        const data = await readBinaryFile(s.copyPath);
                        await writeBinaryFile(s.originalPath, new Uint8Array(data));
                    } else {
                        throw new Error("当前同步目录后端不支持二进制文件读写");
                    }
                    replaced = true;
                }
                if (io) await io.remove(s.pair.copyRel);
                else await removeFile(s.copyPath);
                s.binaryBusy = false;
                s.status = "resolved";
                const finish = lifecycle("binary-finish");
                const resolutionAction: ConflictResolutionAction = action === "take-copy" && missingOriginal ? "restore-copy" : action;
                if (finish.commit) opts.onResolved?.(s.pair.raw, s.originalPath, s.copyPath, resolutionAction);
                if (finish.notify) {
                    showMessage(action === "take-copy"
                        ? (missingOriginal ? `已用冲突副本恢复原文件并清理副本：${s.pair.originalRel}` : `已用冲突副本覆盖原文件并清理副本：${s.pair.originalRel}`)
                        : `已保留原文件并删除冲突副本：${s.pair.originalRel}`, 3000, "info");
                }
                advanceAfterResolved(finish);
            } catch (e) {
                s.binaryBusy = false;
                const errPlan = lifecycle("binary-error");
                if (errPlan.updateUi) {
                    renderList();
                    renderDetail();
                }
                if (errPlan.notify) {
                    const reason = (e as Error)?.message || String(e);
                    showMessage(replaced
                        ? `原文件已替换，但删除冲突副本失败：${reason}`
                        : action === "keep-local" ? `删除冲突副本失败：${reason}`
                            : missingOriginal ? `用冲突副本恢复原文件失败：${reason}` : `用冲突副本覆盖原文件失败：${reason}`, 5000, "error");
                }
            }
        })();
    };

    const dismissMissingCopy = (s: ConflictPairState): void => {
        if (!lifecycle("binary-start").proceed) return;
        if (!s || s.status === "resolved" || s.error !== "missing-copy") return;
        s.status = "resolved";
        opts.onResolved?.(s.pair.raw, s.originalPath, s.copyPath, "keep-local");
        showMessage(`冲突副本已不存在，已保留原文件并标记为已处理：${s.pair.originalRel}`, 3000, "info");
        const next = states.findIndex((x, i) => i > selected && x.status !== "resolved" && matchesListFilter(x));
        const fallback = states.findIndex(x => x.status !== "resolved" && matchesListFilter(x));
        let target = next >= 0 ? next : fallback;
        if (target < 0) target = states.findIndex(x => x.status !== "resolved");
        renderList();
        if (target >= 0) {
            void select(target);
        } else {
            renderDetail();
            opts.onAllResolved?.();
        }
    };

    const askBinaryAction = (s: ConflictPairState, action: "keep-local" | "take-copy"): void => {
        const missingOriginal = s.error === "missing-original";
        const title = action === "take-copy" ? (missingOriginal ? "用副本恢复原文件" : "用副本覆盖原文件") : "保留原文件并删除副本";
        const message = action === "take-copy"
            ? (missingOriginal
                ? `原文件「${s.pair.originalRel}」不存在或已被移动/删除，将用冲突副本「${s.pair.copyRel}」写回原路径并删除副本，是否继续？`
                : `将用冲突副本「${s.pair.copyRel}」覆盖原文件「${s.pair.originalRel}」，然后删除该副本，是否继续？`)
            : `将保留原文件「${s.pair.originalRel}」并删除冲突副本「${s.pair.copyRel}」，是否继续？`;
        confirm(title, message, () => {
            runBinaryAction(s, action);
        });
    };

    const navigate = (direction: 1 | -1): void => {
        if (states.length < 2) return;
        const metas = states.map(itemMetaOf);
        const target = findConflictNeighborIndex(metas, selected, direction, listFilter, listQuery);
        if (target >= 0 && target !== selected) void select(target);
    };
    prevBtn.addEventListener("click", () => navigate(-1));
    nextBtn.addEventListener("click", () => navigate(1));
    dialog.element.addEventListener("keydown", (e) => {
        if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            navigate(e.key === "ArrowUp" ? -1 : 1);
            return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || "").toLowerCase() === "s") {
            const target = e.target as HTMLElement | null;
            const tag = String(target?.tagName || "").toLowerCase();
            const editing = tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable === true;
            if (editing) return;
            e.preventDefault();
            if (!saveBtn.disabled) saveBtn.click();
        }
    });
    const ensureVisibleSelection = (): void => {
        const cur = states[selected];
        if (cur && matchesListFilter(cur)) return;
        const first = states.findIndex(matchesListFilter);
        if (first >= 0) void select(first);
        else renderDetail();
    };
    filterEl.addEventListener("change", () => {
        listFilter = (String(filterEl.value || "all") as ConflictListFilter);
        renderList();
        ensureVisibleSelection();
    });
    searchEl.addEventListener("input", () => {
        listQuery = String(searchEl.value || "");
        renderList();
        ensureVisibleSelection();
    });
    listEl.addEventListener("click", (e) => {
        const item = (e.target as HTMLElement).closest("[data-idx]") as HTMLElement | null;
        if (!item) return;
        void select(Number(item.dataset.idx));
    });
    hunksEl.addEventListener("click", (e) => {
        const actionEl = (e.target as HTMLElement).closest("[data-cfm-action]") as HTMLElement | null;
        if (actionEl) {
            e.preventDefault();
            const s = states[selected];
            if (!s || s.isDirectory || s.binaryBusy || s.status === "resolved") return;
            const rawAction = actionEl.dataset.cfmAction;
            if (rawAction === "dismiss-missing") {
                if (s.error !== "missing-copy") return;
                confirm("标记为已处理", `冲突副本「${s.pair.copyRel}」已不存在，将保留原文件「${s.pair.originalRel}」并把该条目标记为已处理，是否继续？`, () => {
                    dismissMissingCopy(s);
                });
                return;
            }
            const action = rawAction === "take-copy" ? "take-copy" : "keep-local";
            if (action === "keep-local" && s.error === "missing-original") return;
            askBinaryAction(s, action);
            return;
        }
        const pick = (e.target as HTMLElement).closest("[data-hunk]") as HTMLElement | null;
        if (!pick) return;
        const s = states[selected];
        if (!s || s.status !== "ready" || !s.choices) return;
        const idx = Number(pick.dataset.hunk);
        const choice = pick.dataset.choice === "remote" ? "remote" : "local";
        if (!Number.isFinite(idx) || idx < 0 || idx >= s.choices.length) return;
        s.choices[idx] = choice;
        renderDetail();
    });
    hunksEl.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const pick = (e.target as HTMLElement).closest("[data-hunk]") as HTMLElement | null;
        if (!pick) return;
        e.preventDefault();
        pick.click();
    });
    q("#syfe-cfm-all-local").addEventListener("click", () => applyAll("local"));
    q("#syfe-cfm-all-remote").addEventListener("click", () => applyAll("remote"));
    q("#syfe-cfm-cancel").addEventListener("click", () => dialog.destroy());

    saveBtn.addEventListener("click", () => {
        if (!lifecycle("merge-start").proceed) return;
        const s = states[selected];
        if (!s || s.status !== "ready" || !s.model || !s.choices) return;
        const merged = mergeConflictModel(s.model, s.choices);
        saveBtn.disabled = true;
        void (async () => {
            try {
                if (io) await io.write(s.pair.originalRel, merged);
                else await writeFile(s.originalPath, merged);
                try {
                    if (io) await io.remove(s.pair.copyRel);
                    else await removeFile(s.copyPath);
                } catch (e) {
                    const removePlan = lifecycle("merge-remove-error");
                    if (removePlan.updateUi) saveBtn.disabled = false;
                    if (removePlan.notify) showMessage(`合并结果已写入原文件，但删除冲突副本失败：${(e as Error)?.message || e}`, 5000, "error");
                    return;
                }
                s.status = "resolved";
                const finish = lifecycle("merge-finish");
                if (finish.commit) opts.onResolved?.(s.pair.raw, s.originalPath, s.copyPath, "merged");
                if (finish.notify) showMessage(`已合并：${s.pair.originalRel}`, 3000, "info");
                advanceAfterResolved(finish);
            } catch (e) {
                const errPlan = lifecycle("merge-error");
                if (errPlan.updateUi) saveBtn.disabled = false;
                if (errPlan.notify) showMessage(`保存合并结果失败：${(e as Error)?.message || e}`, 4500, "error");
            }
        })();
    });

    renderList();
    void select(selected >= 0 ? selected : 0);
    return dialog;
}