// 底部状态栏保存状态指示器 + 未保存文件列表弹窗(参考 Obsidian save-control 按功能并入)。
// - 状态栏圆点:已保存绿色 / 有待保存更改蓝色,悬停列出最多 5 个未保存文件名,
//   点击打开「未保存的文件」弹窗;外观(开关/颜色/图标大小)从插件设置读取。
// - 未保存列表弹窗:逐条「立即保存」(优先调用已打开页签的 save,确保实时编辑面
//   先同步到模型;否则直接 saveModel)与「放弃更改」(discardModelChanges 还原到
//   上次落盘内容并刷新页签)。
import {Dialog, showMessage} from "siyuan";
import {TAB_TYPE, MARKDOWN_TAB_TYPE} from "../constants";
import {basename} from "../utils/path";
import {
    discardModelChanges,
    isDirty,
    listDirtyModelPaths,
    onDidChangeDirty,
    saveModel,
} from "../editor/model-manager";
import {mountStatusPopover, type StatusPopoverHandle} from "./status-popover";

const POLL_MS = 500;
const MAX_LISTED = 5;
export const DEFAULT_SAVED_STATUS_COLOR = "#32cd32";
export const DEFAULT_PENDING_STATUS_COLOR = "#00bfff";
export const DEFAULT_STATUS_ICON_SIZE_PX = 16;

let statusItem: HTMLButtonElement | null = null;
let statusDot: HTMLSpanElement | null = null;
let pollTimer: number | null = null;
let offDirtyChange: (() => void) | null = null;
let listDialog: Dialog | null = null;
let pop: StatusPopoverHandle | null = null;
let popSig = "";

interface SaveStatusSettings {
    enabled: boolean;
    savedColor: string;
    pendingColor: string;
    iconSizePx: number;
}

function normalizeColor(raw: unknown, fallback: string): string {
    const value = typeof raw === "string" ? raw.trim() : "";
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)
        ? value
        : fallback;
}

function normalizeIconSize(raw: unknown): number {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_STATUS_ICON_SIZE_PX;
    return Math.max(8, Math.min(48, Math.round(n)));
}

function readSettings(plugin: any): SaveStatusSettings {
    const cfg = plugin?.config || {};
    return {
        enabled: cfg.statusIndicatorEnabled !== false,
        savedColor: normalizeColor(cfg.savedStatusColor, DEFAULT_SAVED_STATUS_COLOR),
        pendingColor: normalizeColor(cfg.pendingStatusColor, DEFAULT_PENDING_STATUS_COLOR),
        iconSizePx: normalizeIconSize(cfg.statusIconSizePx),
    };
}

function findOpenTabSaver(plugin: any, path: string): {
    save: (silent?: boolean, opts?: {autosave?: boolean}) => Promise<void>;
} | null {
    const opened = (plugin?.getOpenedTab?.() ?? {}) as Record<string, any[]>;
    for (const key of [TAB_TYPE, MARKDOWN_TAB_TYPE]) {
        for (const tab of opened[key] || []) {
            if (tab?.data?.path === path && typeof tab.save === "function") return tab;
        }
    }
    return null;
}

/** 保存单个未保存文件:优先走已打开页签的保存入口(同步 live 编辑面),否则直接落盘模型。 */
export async function saveDirtyPath(plugin: any, path: string): Promise<boolean> {
    try {
        const tab = findOpenTabSaver(plugin, path);
        if (tab) await tab.save(true);
        else await saveModel(path);
        refreshSaveStatus(plugin);
        return !isDirty(path);
    } catch (e) {
        showMessage(`保存失败：${(e as Error)?.message || e}`, 5000, "error");
        refreshSaveStatus(plugin);
        return false;
    }
}

/** 放弃单个文件的未保存修改:回滚到会话基线(含自动保存已写盘的内容)并刷新页签。 */
export async function discardDirtyPath(plugin: any, path: string): Promise<boolean> {
    try {
        const ok = await discardModelChanges(path);
        refreshSaveStatus(plugin);
        return ok;
    } catch (e) {
        showMessage(`放弃更改失败：${(e as Error)?.message || e}`, 5000, "error");
        refreshSaveStatus(plugin);
        return false;
    }
}

/** 刷新状态栏指示器(当前未保存文件、颜色、大小与 tooltip)。 */
export function refreshSaveStatus(plugin: any): void {
    if (!statusItem || !statusDot) return;
    const paths = listDirtyModelPaths();
    const settings = readSettings(plugin);
    const pending = paths.length > 0;
    statusItem.hidden = !settings.enabled;
    if (!settings.enabled) pop?.hide();
    statusItem.dataset.tone = pending ? "pending" : "saved";
    statusDot.style.color = pending ? settings.pendingColor : settings.savedColor;
    // 保持原有视觉尺寸：设置项是图标字号，圆点实际直径取其一半（默认 16 -> 8px，与其它状态栏圆点一致）
    const dotPx = Math.max(4, Math.round(settings.iconSizePx / 2));
    statusDot.style.width = `${dotPx}px`;
    statusDot.style.height = `${dotPx}px`;
    statusDot.style.fontSize = `${settings.iconSizePx}px`;
    statusItem.style.color = statusDot.style.color;

    let title = pending ? `${paths.length} 个文件有未保存更改：` : "所有更改已保存";
    if (pending) {
        const names = paths.map(p => basename(p) || p);
        const listed = names.slice(0, MAX_LISTED).map(n => `• ${n}`);
        const hidden = names.length - listed.length;
        if (hidden > 0) listed.push(`…以及另外 ${hidden} 个`);
        title += `\n${listed.join("\n")}`;
    }
    title += "\n点击查看未保存文件列表";
    // 不使用浏览器原生 title（原生提示会自动消失且样式不可控），改用自绘悬浮弹窗。
    statusItem.removeAttribute("title");
    // 保留文本供测试/诊断快照读取，不再触发原生提示。
    statusItem.dataset.tooltip = title;
    statusItem.setAttribute("aria-label", pending
        ? `保存状态：${paths.length} 个文件未保存`
        : "保存状态：所有更改已保存");

    if (pop) {
        const sig = `${pending ? "1" : "0"}|${paths.join("\n")}`;
        if (sig !== popSig) {
            popSig = sig;
            pop.setTone(pending ? "info" : "ok");
            pop.setDetailText(pending ? "查看未保存文件" : "查看详情");
            pop.setDetailVisible(true);
            const body = pop.body;
            body.textContent = "";
            const summary = document.createElement("div");
            summary.className = "syfe-status-pop__summary";
            const main = document.createElement("span");
            main.textContent = pending ? `${paths.length} 个文件有未保存更改` : "所有更改已保存";
            summary.appendChild(main);
            body.appendChild(summary);
            if (pending) {
                const names = paths.map(p => basename(p) || p);
                const list = document.createElement("div");
                list.className = "syfe-status-pop__list";
                for (const nameText of names.slice(0, MAX_LISTED)) {
                    const file = document.createElement("div");
                    file.className = "syfe-status-pop__file";
                    const fdot = document.createElement("span");
                    fdot.className = "syfe-status-pop__filedot";
                    const fname = document.createElement("span");
                    fname.className = "syfe-status-pop__filename";
                    fname.textContent = nameText;
                    file.append(fdot, fname);
                    list.appendChild(file);
                }
                const hidden = names.length - MAX_LISTED;
                if (hidden > 0) {
                    const more = document.createElement("div");
                    more.className = "syfe-status-pop__more";
                    more.textContent = `…以及另外 ${hidden} 个`;
                    list.appendChild(more);
                }
                body.appendChild(list);
            } else {
                const empty = document.createElement("div");
                empty.className = "syfe-status-pop__empty";
                empty.textContent = "当前没有未保存的修改";
                body.appendChild(empty);
            }
            if (pop.isOpen()) pop.reposition();
        }
    }
}

/** 设置变更后立即重读开关/颜色/图标大小并刷新。 */
export function applySaveStatusSettings(plugin: any): void {
    refreshSaveStatus(plugin);
}

/** 测试/诊断快照。 */
export function getSaveStatusSnapshot(plugin: any): {
    enabled: boolean;
    mounted: boolean;
    hidden: boolean;
    tone: "saved" | "pending";
    pendingCount: number;
    pendingPaths: string[];
    savedColor: string;
    pendingColor: string;
    iconSizePx: number;
    title: string;
} {
    const settings = readSettings(plugin);
    const pendingPaths = listDirtyModelPaths();
    return {
        enabled: settings.enabled,
        mounted: !!statusItem,
        hidden: !statusItem || !!statusItem.hidden,
        tone: pendingPaths.length > 0 ? "pending" : "saved",
        pendingCount: pendingPaths.length,
        pendingPaths,
        savedColor: settings.savedColor,
        pendingColor: settings.pendingColor,
        iconSizePx: settings.iconSizePx,
        title: statusItem?.dataset.tooltip || "",
    };
}

/** 打开未保存文件列表弹窗;动作后重绘列表并联动状态栏。 */
export function openUnsavedListDialog(plugin: any): void {
    try {
        listDialog?.destroy();
    } catch {
        // 旧弹窗已销毁
    }
    const dialog = new Dialog({
        title: "未保存的文件",
        content: `<div class="b3-dialog__content syfe-savedlg">
            <div class="syfe-savedlg__head" id="syfe-savedlg-head"></div>
            <div class="syfe-savedlg__list" id="syfe-savedlg-list"></div>
        </div>`,
        width: "640px",
        height: "460px",
    });
    listDialog = dialog;
    const headEl = dialog.element.querySelector("#syfe-savedlg-head") as HTMLElement | null;
    const listEl = dialog.element.querySelector("#syfe-savedlg-list") as HTMLElement | null;
    if (!headEl || !listEl) return;

    const render = () => {
        const paths = listDirtyModelPaths();
        headEl.textContent = paths.length
            ? `${paths.length} 个文件有未保存更改`
            : "没有未保存的更改。";
        listEl.innerHTML = "";
        if (!paths.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-savedlg__empty";
            empty.textContent = "所有打开文件的更改都已保存。";
            listEl.appendChild(empty);
            return;
        }
        for (const path of paths) {
            const row = document.createElement("div");
            row.className = "syfe-savedlg__row";
            row.dataset.path = path;

            const info = document.createElement("div");
            info.className = "syfe-savedlg__info";
            const name = document.createElement("div");
            name.className = "syfe-savedlg__name";
            name.textContent = basename(path) || path;
            const full = document.createElement("div");
            full.className = "syfe-savedlg__path";
            full.textContent = path;
            full.title = path;
            info.append(name, full);

            const actions = document.createElement("div");
            actions.className = "syfe-savedlg__actions";
            const saveBtn = document.createElement("button");
            saveBtn.type = "button";
            saveBtn.className = "b3-button b3-button--outline syfe-savedlg__save";
            saveBtn.textContent = "立即保存";
            saveBtn.title = "立即保存并写回磁盘";
            const discardBtn = document.createElement("button");
            discardBtn.type = "button";
            discardBtn.className = "b3-button b3-button--outline syfe-savedlg__discard";
            discardBtn.textContent = "放弃更改";
            discardBtn.title = "放弃未保存修改，还原到上次保存的内容";

            let busy = false;
            saveBtn.addEventListener("click", async () => {
                if (busy) return;
                busy = true;
                saveBtn.disabled = true;
                discardBtn.disabled = true;
                const ok = await saveDirtyPath(plugin, path);
                if (!ok) {
                    busy = false;
                    saveBtn.disabled = false;
                    discardBtn.disabled = false;
                    return;
                }
                render();
            });
            discardBtn.addEventListener("click", async () => {
                if (busy) return;
                busy = true;
                saveBtn.disabled = true;
                discardBtn.disabled = true;
                await discardDirtyPath(plugin, path);
                render();
            });
            actions.append(saveBtn, discardBtn);
            row.append(info, actions);
            listEl.appendChild(row);
        }
    };
    render();
}

/** 在思源底部状态栏创建保存状态条目(布局就绪后调用)。 */
export function initSaveStatus(plugin: any): void {
    disposeSaveStatus();
    const root = document.querySelector("#status") as HTMLElement | null
        || document.querySelector(".status") as HTMLElement | null;
    if (!root) return;

    const item = document.createElement("button");
    item.type = "button";
    item.className = "syfe-savestatus";
    item.dataset.statusbarEntry = "syfeSaveStatus";
    item.setAttribute("data-statusbar-entry", "syfeSaveStatus");
    item.setAttribute("aria-label", "保存状态：所有更改已保存");
    item.removeAttribute("title");

    const dot = document.createElement("span");
    dot.className = "syfe-savestatus__dot syfe-status-dot";
    item.appendChild(dot);

    item.addEventListener("click", () => openUnsavedListDialog(plugin));
    item.addEventListener("mouseenter", () => refreshSaveStatus(plugin));

    const help = root.querySelector<HTMLElement>('[data-statusbar-entry="statusHelp"], #statusHelp');
    if (help) root.insertBefore(item, help);
    else root.appendChild(item);

    statusItem = item;
    statusDot = dot;
    popSig = "";
    pop = mountStatusPopover({
        anchor: item,
        title: "保存状态",
        detailText: "查看未保存文件",
        onDetail: () => openUnsavedListDialog(plugin),
    });
    offDirtyChange = onDidChangeDirty(() => refreshSaveStatus(plugin));
    pollTimer = window.setInterval(() => refreshSaveStatus(plugin), POLL_MS);
    refreshSaveStatus(plugin);
}

export function disposeSaveStatus(): void {
    if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
    }
    if (offDirtyChange) {
        offDirtyChange();
        offDirtyChange = null;
    }
    try {
        listDialog?.destroy();
    } catch {
        // 已销毁
    }
    listDialog = null;
    pop?.destroy();
    pop = null;
    popSig = "";
    statusItem?.remove();
    statusItem = null;
    statusDot = null;
}