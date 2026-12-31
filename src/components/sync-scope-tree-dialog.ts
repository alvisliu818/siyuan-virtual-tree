// 同步目录选择器:懒加载任务本端目录,勾选目录后生成白/黑名单正则。
//
// 同步引擎的 includeRules/excludeRules 是「每行一条正则,匹配相对路径」,
// 所以目录选择不需要改任务数据格式,只把勾选项翻译成 `^dir(/|$)`。
// 这样旧任务、旧版本插件、移动端仍然读同一份规则。
import {Dialog, showMessage} from "siyuan";
import {readDir} from "../api/file";
import {joinPath} from "../utils/path";

export type SyncScopeTreeMode = "include" | "exclude";

/** 0.6.1027：同步目录选择弹窗懒加载阶段。 */
export type SyncScopeTreeLoadStage = "start" | "success" | "error";

/** 0.6.1027：同步目录选择弹窗懒加载生命周期门控计划。 */
export interface SyncScopeTreeLoadLifecyclePlan {
    proceed: boolean;
    render: boolean;
    reportError: boolean;
}

/** 0.6.1027：弹窗销毁或脱离文档后，目录读取启动与完成/失败回调不再触碰已销毁容器。 */
export function syncScopeTreeLoadLifecyclePlan(alive: boolean, stage: SyncScopeTreeLoadStage): SyncScopeTreeLoadLifecyclePlan {
    const live = alive === true;
    const empty: SyncScopeTreeLoadLifecyclePlan = {proceed: false, render: false, reportError: false};
    if (!live) return empty;
    switch (stage) {
    case "start":
        return {proceed: true, render: false, reportError: false};
    case "success":
        return {proceed: false, render: true, reportError: false};
    case "error":
        return {proceed: false, render: false, reportError: true};
    default:
        return empty;
    }
}

/** 测试用：0.6.1027 同步目录选择弹窗异步加载销毁后门控（8 项）。 */
export function syncScopeTreeLoadLifecycle1027ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const startAlive = syncScopeTreeLoadLifecyclePlan(true, "start");
    const startClosed = syncScopeTreeLoadLifecyclePlan(false, "start");
    const okAlive = syncScopeTreeLoadLifecyclePlan(true, "success");
    const okClosed = syncScopeTreeLoadLifecyclePlan(false, "success");
    const errAlive = syncScopeTreeLoadLifecyclePlan(true, "error");
    const errClosed = syncScopeTreeLoadLifecyclePlan(false, "error");
    const unknownClosed = syncScopeTreeLoadLifecyclePlan(false, "unknown" as any);
    const unknownAlive = syncScopeTreeLoadLifecyclePlan(true, "unknown" as any);
    const checks = [
        {name: "目录读取启动时弹窗存活允许请求且不提前渲染或报错", pass: startAlive.proceed === true && startAlive.render === false && startAlive.reportError === false},
        {name: "目录读取启动时弹窗已销毁拒绝请求且不渲染不报错", pass: startClosed.proceed === false && startClosed.render === false && startClosed.reportError === false},
        {name: "目录读取成功时弹窗存活允许渲染子目录且不报错", pass: okAlive.proceed === false && okAlive.render === true && okAlive.reportError === false},
        {name: "目录读取成功时弹窗已销毁拒绝渲染且不报错", pass: okClosed.proceed === false && okClosed.render === false && okClosed.reportError === false},
        {name: "目录读取失败时弹窗存活允许写回失败提示且不渲染子目录", pass: errAlive.proceed === false && errAlive.render === false && errAlive.reportError === true},
        {name: "目录读取失败时弹窗已销毁拒绝失败提示且不渲染子目录", pass: errClosed.proceed === false && errClosed.render === false && errClosed.reportError === false},
        {name: "未知阶段无论存活或已销毁一律拒绝", pass: unknownAlive.proceed === false && unknownAlive.render === false && unknownAlive.reportError === false && unknownClosed.proceed === false && unknownClosed.render === false && unknownClosed.reportError === false},
        {name: "读取成功与失败收尾动作互斥且仅对应存活回调生效", pass: okAlive.render !== okAlive.reportError && errAlive.render !== errAlive.reportError && okClosed.render === false && errClosed.reportError === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export interface SyncScopeTreeOptions {
    /** 任务本端根目录(kernel /data/... 或系统绝对路径) */
    root: string;
    /** include = 只同步选中目录;exclude = 排除选中目录 */
    mode?: SyncScopeTreeMode;
    /** 当前白/黑名单原文,用于「追加」去重 */
    existingRules?: string;
    /** 应用后回调;rules 是完整的新规则文本,不会修改其他字段 */
    onApply: (rules: string, mode: SyncScopeTreeMode) => void;
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeRegex(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ruleForDir(rel: string): string {
    return `^${escapeRegex(rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))}(/|$)`;
}

function existingLines(text: string): string[] {
    return String(text || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

/**
 * 打开目录树。根目录不存在/为空时只提示,不创建空对话框。
 * 只读取目录,不写任何文件;应用时把生成的规则交给调用方。
 */
export function openSyncScopeTreeDialog(opts: SyncScopeTreeOptions): Dialog | null {
    const root = String(opts.root || "").trim();
    const mode: SyncScopeTreeMode = opts.mode === "exclude" ? "exclude" : "include";
    if (!root) {
        showMessage("先填写任务的本端目录,再选择同步范围", 3000, "error");
        return null;
    }

    const selected = new Set<string>();
    let includeRootFiles = false;
    const loaded = new Set<string>();

    const dialog = new Dialog({
        title: mode === "include" ? "选择要同步的目录" : "选择要排除的目录",
        width: "680px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-scopetree">
            <div class="syfe-scopetree__root" title="${esc(root)}">
                <span class="syfe-scopetree__rootlb">本端根目录</span>
                <b>${esc(root)}</b>
            </div>
            <div class="syfe-scopetree__bar">
                <span class="syfe-scopetree__hint">${mode === "include" ? "只同步勾选目录及其子目录;未勾选的不参与同步。" : "勾选目录后,该目录及其子目录全部排除。"}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-scopetree-clear">清空</button>
                <button class="b3-button b3-button--text" id="syfe-scopetree-collapse">收起全部</button>
            </div>
            <div class="syfe-scopetree__body" id="syfe-scopetree-body">
                ${mode === "include" ? `<label class="syfe-scopetree__rootfiles">
                    <input type="checkbox" id="syfe-scopetree-rootfiles" />
                    <span>根目录下的文件(不包含子目录)</span>
                </label>` : ""}
                <div class="syfe-scopetree__tree" id="syfe-scopetree-tree"></div>
            </div>
            <div class="syfe-scopetree__preview">
                <div class="syfe-scopetree__previewhead">
                    <span>将写入${mode === "include" ? "白" : "黑"}名单</span>
                    <span id="syfe-scopetree-count"></span>
                </div>
                <pre id="syfe-scopetree-rules"></pre>
            </div>
            <label class="syfe-scopetree__replace">
                <input type="checkbox" id="syfe-scopetree-replace" />
                <span>替换现有${mode === "include" ? "白" : "黑"}名单(默认追加,不覆盖手写规则)</span>
            </label>
            <div class="syfe-scopetree__foot">
                <button class="b3-button b3-button--cancel" id="syfe-scopetree-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-scopetree-apply">应用</button>
            </div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const treeEl = q("#syfe-scopetree-tree");
    const previewEl = q("#syfe-scopetree-rules") as HTMLElement;
    const countEl = q("#syfe-scopetree-count");
    const applyBtn = q("#syfe-scopetree-apply") as HTMLButtonElement;
    const rootFiles = dialog.element.querySelector("#syfe-scopetree-rootfiles") as HTMLInputElement | null;
    const replaceChk = q("#syfe-scopetree-replace") as HTMLInputElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        originalDestroy();
    };

    const effectiveDirs = (): string[] => {
        const all = [...selected].sort((a, b) => a.localeCompare(b));
        return all.filter(rel => !all.some(parent => parent !== rel && rel.startsWith(parent + "/")));
    };

    const generatedRules = (): string[] => {
        const lines = effectiveDirs().map(ruleForDir);
        if (mode === "include" && includeRootFiles) lines.unshift("^[^/]+$");
        return dedupe(lines);
    };
    const finalRules = (): string[] => {
        const generated = generatedRules();
        return replaceChk.checked ? generated : dedupe([...existingLines(opts.existingRules || ""), ...generated]);
    };

    const refreshPreview = (): void => {
        const dirs = effectiveDirs();
        const generated = generatedRules();
        previewEl.textContent = finalRules().join("\n") || "(尚未选择目录)";
        countEl.textContent = `${dirs.length} 个目录${mode === "include" && includeRootFiles ? " · 根目录文件" : ""}`;
        applyBtn.disabled = generated.length === 0;
    };

    const renderChildren = (container: HTMLElement, parentRel: string): void => {
        if (!syncScopeTreeLoadLifecyclePlan(alive(), "start").proceed) return;
        if (loaded.has(parentRel)) return;
        loaded.add(parentRel);
        container.innerHTML = `<div class="syfe-scopetree__loading">读取中…</div>`;
        const parentPath = parentRel ? joinPath(root, parentRel) : root;
        void readDir(parentPath).then(entries => {
            if (!syncScopeTreeLoadLifecyclePlan(alive(), "success").render) return;
            const dirs = entries
                .filter(e => e.isDir && e.name && !e.name.startsWith(".lansync-part-"))
                .sort((a, b) => a.name.localeCompare(b.name, "zh"));
            container.innerHTML = "";
            if (!dirs.length) {
                container.innerHTML = `<div class="syfe-scopetree__empty">没有子目录</div>`;
                return;
            }
            for (const entry of dirs) {
                const rel = parentRel ? `${parentRel}/${entry.name}` : entry.name;
                const row = document.createElement("div");
                row.className = "syfe-scopetree__dir";
                row.dataset.rel = rel;
                row.innerHTML = `<button class="syfe-scopetree__toggle" data-tree-toggle="${esc(rel)}" title="展开/收起">▸</button>
                    <input type="checkbox" data-tree-check="${esc(rel)}" />
                    <span class="syfe-scopetree__name" title="${esc(rel)}">${esc(entry.name)}</span>`;
                container.appendChild(row);
                const children = document.createElement("div");
                children.className = "syfe-scopetree__children";
                children.dataset.parent = rel;
                container.appendChild(children);
            }
        }).catch(e => {
            if (!syncScopeTreeLoadLifecyclePlan(alive(), "error").reportError) return;
            container.innerHTML = `<div class="syfe-scopetree__empty">读取失败: ${esc((e as Error)?.message || String(e))}</div>`;
        });
    };

    treeEl.addEventListener("click", (e: MouseEvent) => {
        const toggle = (e.target as HTMLElement).closest("[data-tree-toggle]") as HTMLElement | null;
        if (!toggle) return;
        const rel = toggle.dataset.treeToggle || "";
        const row = toggle.closest(".syfe-scopetree__dir") as HTMLElement | null;
        const children = row?.nextElementSibling as HTMLElement | null;
        if (!children) return;
        const open = children.dataset.open === "1";
        if (open) {
            children.dataset.open = "0";
            children.style.display = "none";
            toggle.textContent = "▸";
            return;
        }
        children.dataset.open = "1";
        children.style.display = "";
        toggle.textContent = "▾";
        renderChildren(children, rel);
    });

    treeEl.addEventListener("change", (e: Event) => {
        const chk = e.target as HTMLInputElement;
        if (!chk.matches("[data-tree-check]")) return;
        const rel = chk.dataset.treeCheck || "";
        if (chk.checked) selected.add(rel); else selected.delete(rel);
        const row = chk.closest(".syfe-scopetree__dir") as HTMLElement | null;
        row?.classList.toggle("syfe-scopetree__dir--on", chk.checked);
        refreshPreview();
    });

    rootFiles?.addEventListener("change", () => {
        includeRootFiles = rootFiles.checked;
        refreshPreview();
    });
    replaceChk.addEventListener("change", refreshPreview);
    q("#syfe-scopetree-clear").addEventListener("click", () => {
        selected.clear();
        treeEl.querySelectorAll<HTMLInputElement>("[data-tree-check]").forEach(chk => {
            chk.checked = false;
            chk.closest(".syfe-scopetree__dir")?.classList.remove("syfe-scopetree__dir--on");
        });
        refreshPreview();
    });
    q("#syfe-scopetree-collapse").addEventListener("click", () => {
        treeEl.querySelectorAll<HTMLElement>(".syfe-scopetree__children").forEach(el => {
            el.dataset.open = "0";
            el.style.display = "none";
        });
        treeEl.querySelectorAll<HTMLElement>("[data-tree-toggle]").forEach(el => {
            el.textContent = "▸";
        });
    });
    q("#syfe-scopetree-cancel").addEventListener("click", () => dialog.destroy());
    applyBtn.addEventListener("click", () => {
        if (applyBtn.disabled) return;
        const rules = finalRules();
        if (!rules.length) {
            showMessage("还没有选择任何目录", 2500, "error");
            return;
        }
        opts.onApply(rules.join("\n"), mode);
        dialog.destroy();
    });

    // 根目录懒加载:先画第一层,子目录点开才读取。
    renderChildren(treeEl, "");
    refreshPreview();
    return dialog;
}

function dedupe(lines: string[]): string[] {
    const out: string[] = [];
    for (const line of lines) {
        const t = line.trim();
        if (t && !out.includes(t)) out.push(t);
    }
    return out;
}
