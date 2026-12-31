// 局域网独立共享根管理:把本机目录单独暴露给已配对设备读写,不要求建同步任务。
//
// 任务根仍自动出现在 ping/发现里;这里只管理额外共享根。保存后会立即重挂
// fs.watch 并让 ping/发现动态读到新根,不需要重启局域网服务。
import {Dialog, confirm, showMessage} from "siyuan";
import {
    listLanSharedRoots,
    parseLanSyncTasks,
    refreshLanSyncRootWatchers,
    saveLanSharedRoots,
    type LanSharedRoot,
} from "../api/lan-sync";
import {newLanSharedRootId} from "../utils/lan-shared-roots";
import {deviceLocalRoot} from "../utils/sync-root";
import {readDir} from "../api/file";
import {showOpenDialog} from "../utils/open-dialog";
import {basename} from "../utils/path";
import {attachDialogHost} from "../tabs/dialog-host-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function rowHTML(root: LanSharedRoot): string {
    return `<div class="syfe-lanroots__row" data-root-id="${esc(root.id)}">
        <input class="b3-text-field syfe-lanroots__name" data-root-name value="${esc(root.name)}" placeholder="显示名称" />
        <input class="b3-text-field syfe-lanroots__path" data-root-path value="${esc(root.path)}" placeholder="/data/资料 或 E:\\资料" />
        <button class="b3-button b3-button--outline syfe-lanroots__pick" data-root-pick>选择…</button>
        <code class="syfe-lanroots__id" title="连接时使用的共享根 ID">${esc(root.id)}</code>
        <button class="b3-button b3-button--text syfe-lanroots__copy" data-root-copy title="复制共享根 ID">复制 ID</button>
        <button class="b3-button b3-button--text syfe-lanroots__del" data-root-del title="删除这个共享根">删除</button>
    </div>`;
}

/** 0.6.954：共享根弹窗存活且已挂载时允许异步 UI 写回。 */
export function lanRootsUiApplies(alive: boolean, connected: boolean): boolean {
    return alive === true && connected === true;
}

/** 0.6.954：共享根弹窗复制/校验/保存失败提示仅在存活时弹出。 */
export function lanRootsFeedbackAction(alive: boolean, level: "info" | "error"): {show: boolean} {
    return {show: alive === true && (level === "info" || level === "error")};
}

/** 0.6.954：保存完成仅在弹窗存活时关闭并提示成功；外部已关闭则静默。 */
export function lanRootsSaveSuccessAction(alive: boolean, connected: boolean): {closeAndToast: boolean} {
    return {closeAndToast: alive === true && connected === true};
}

/** 测试用：0.6.954 共享根弹窗生命周期与异步 UI 门控（8 项）。 */
export function lanRootsDialogLifecycle0954ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks = [
        {name: "共享根弹窗存活且挂载时允许异步 UI 写回", pass: lanRootsUiApplies(true, true) === true},
        {name: "共享根弹窗关闭或脱离文档后异步 UI 写回跳过", pass: lanRootsUiApplies(false, true) === false && lanRootsUiApplies(true, false) === false && lanRootsUiApplies(false, false) === false},
        {name: "复制共享根 ID 存活成功提示 info", pass: lanRootsFeedbackAction(true, "info").show === true},
        {name: "复制共享根 ID 关闭后成功提示静默", pass: lanRootsFeedbackAction(false, "info").show === false},
        {name: "复制共享根 ID 存活失败提示 error", pass: lanRootsFeedbackAction(true, "error").show === true},
        {name: "复制共享根 ID 关闭后失败提示静默", pass: lanRootsFeedbackAction(false, "error").show === false},
        {name: "保存校验失败与保存失败仅存活时提示", pass: lanRootsFeedbackAction(true, "error").show === true && lanRootsFeedbackAction(false, "error").show === false},
        {name: "保存完成仅存活时关闭并提示成功", pass: lanRootsSaveSuccessAction(true, true).closeAndToast === true && lanRootsSaveSuccessAction(false, true).closeAndToast === false && lanRootsSaveSuccessAction(true, false).closeAndToast === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanRootsSaveStage = "after-read" | "validated" | "saved" | "failed";

/** 0.6.1012：共享根保存生命周期计划。逐个读取目录后若弹窗已关闭立即停止校验；校验完成且存活才持久化；保存成功后始终刷新监听，仅存活关闭并提示；失败仅存活恢复按钮并提示。 */
export function lanRootsSaveLifecyclePlan(alive: boolean, stage: LanRootsSaveStage): {proceed: boolean; persistRoots: boolean; disableButton: boolean; refreshWatchers: boolean; closeAndToast: boolean; restoreButton: boolean; showError: boolean} {
    const live = alive === true;
    const base = {proceed: false, persistRoots: false, disableButton: false, refreshWatchers: false, closeAndToast: false, restoreButton: false, showError: false};
    if (stage === "after-read") return {...base, proceed: live};
    if (stage === "validated") return {...base, proceed: live, persistRoots: live, disableButton: live};
    if (stage === "saved") return {...base, refreshWatchers: true, closeAndToast: live};
    if (stage === "failed") return {...base, restoreButton: live, showError: live};
    return base;
}

/** 测试用：0.6.1012 共享根弹窗保存读取后停止、落盘与监听刷新及界面门控（8 项）。 */
export function lanRootsSaveLifecycle1012ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const readAlive = lanRootsSaveLifecyclePlan(true, "after-read");
    const readClosed = lanRootsSaveLifecyclePlan(false, "after-read");
    const validAlive = lanRootsSaveLifecyclePlan(true, "validated");
    const validClosed = lanRootsSaveLifecyclePlan(false, "validated");
    const savedAlive = lanRootsSaveLifecyclePlan(true, "saved");
    const savedClosed = lanRootsSaveLifecyclePlan(false, "saved");
    const failedAlive = lanRootsSaveLifecyclePlan(true, "failed");
    const failedClosed = lanRootsSaveLifecyclePlan(false, "failed");
    const unknown = lanRootsSaveLifecyclePlan(true, "unknown" as LanRootsSaveStage);
    const checks = [
        {name: "读取目录完成后弹窗存活允许继续校验", pass: readAlive.proceed === true && readAlive.persistRoots === false && readAlive.disableButton === false && readAlive.refreshWatchers === false && readAlive.closeAndToast === false},
        {name: "读取目录完成后弹窗关闭立即停止校验", pass: readClosed.proceed === false && readClosed.persistRoots === false && readClosed.disableButton === false && readClosed.refreshWatchers === false && readClosed.closeAndToast === false},
        {name: "校验完成且存活才持久化并禁用保存按钮", pass: validAlive.proceed === true && validAlive.persistRoots === true && validAlive.disableButton === true && validAlive.refreshWatchers === false && validAlive.closeAndToast === false},
        {name: "校验完成但弹窗关闭不保存共享根", pass: validClosed.proceed === false && validClosed.persistRoots === false && validClosed.disableButton === false && validClosed.refreshWatchers === false && validClosed.closeAndToast === false},
        {name: "保存成功后始终刷新共享根监听", pass: savedAlive.refreshWatchers === true && savedClosed.refreshWatchers === true && savedAlive.persistRoots === false && savedClosed.persistRoots === false},
        {name: "保存成功后仅弹窗存活关闭并提示成功", pass: savedAlive.closeAndToast === true && savedClosed.closeAndToast === false},
        {name: "保存失败仅弹窗存活恢复按钮并提示错误", pass: failedAlive.restoreButton === true && failedAlive.showError === true && failedClosed.restoreButton === false && failedClosed.showError === false && failedAlive.refreshWatchers === false && failedClosed.refreshWatchers === false},
        {name: "共享根保存未知阶段一律拒绝", pass: Object.values(unknown).every(v => v === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanSyncRootsDialog(plugin: any): Dialog {
    let roots: LanSharedRoot[] = listLanSharedRoots(plugin);
    const tasks = parseLanSyncTasks(plugin?.config?.lanSyncTasks);
    const taskRoots = tasks
        .filter(t => t.id && deviceLocalRoot(t))
        .map(t => `${t.name || t.id} (${t.id})`);

    const dialog = new Dialog({
        title: "局域网共享根",
        width: "820px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-lanroots">
            <div class="syfe-lanroots__hint">
                独立共享根不会创建同步任务,只是把目录暴露给已配对设备,供发送/读取文件。
                任务根仍会自动共享,无需在这里重复添加。
                ${taskRoots.length ? `<br /><b>自动共享的任务根:</b>${esc(taskRoots.join(" · "))}` : ""}
            </div>
            <div class="syfe-lanroots__bar">
                <button class="b3-button b3-button--outline" id="syfe-lanroots-add">添加目录…</button>
                <span class="fn__flex-1"></span>
                <span class="syfe-lanroots__count" id="syfe-lanroots-count"></span>
            </div>
            <div class="syfe-lanroots__body" id="syfe-lanroots-list"></div>
            <div class="syfe-lanroots__foot">
                <button class="b3-button b3-button--cancel" id="syfe-lanroots-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-lanroots-save">保存共享根</button>
            </div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const listEl = q("#syfe-lanroots-list");
    const countEl = q("#syfe-lanroots-count");
    const saveBtn = q("#syfe-lanroots-save") as HTMLButtonElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        originalDestroy();
    };

    const render = (): void => {
        if (!lanRootsUiApplies(alive(), !!dialog.element?.isConnected)) return;
        listEl.innerHTML = roots.length ? roots.map(rowHTML).join("") : `<div class="syfe-lanroots__empty">还没有独立共享根。任务根不受影响。</div>`;
        countEl.textContent = `${roots.length} 个独立共享根`;
        saveBtn.disabled = false;
    };

    const rowOf = (target: HTMLElement): HTMLElement | null => target.closest(".syfe-lanroots__row") as HTMLElement | null;
    const syncFromInputs = (): void => {
        listEl.querySelectorAll<HTMLElement>(".syfe-lanroots__row").forEach(row => {
            const id = row.dataset.rootId || "";
            const root = roots.find(r => r.id === id);
            if (!root) return;
            root.name = (row.querySelector("[data-root-name]") as HTMLInputElement)?.value.trim() || root.name;
            root.path = (row.querySelector("[data-root-path]") as HTMLInputElement)?.value.trim() || "";
        });
    };

    listEl.addEventListener("click", async (e: MouseEvent) => {
        const target = e.target as HTMLElement;
        const row = rowOf(target);
        if (!row) return;
        const id = row.dataset.rootId || "";
        if (target.closest("[data-root-pick]")) {
            const p = await showOpenDialog({properties: ["openDirectory"], title: "选择要共享的目录"});
            if (!p || !lanRootsUiApplies(alive(), !!dialog.element?.isConnected)) return;
            syncFromInputs();
            const root = roots.find(r => r.id === id);
            if (root) root.path = p;
            render();
            return;
        }
        if (target.closest("[data-root-copy]")) {
            void navigator.clipboard.writeText(id)
                .then(() => {
                    if (lanRootsFeedbackAction(alive(), "info").show) showMessage(`已复制共享根 ID：${id}`, 2500, "info");
                })
                .catch(err => {
                    if (lanRootsFeedbackAction(alive(), "error").show) showMessage(`复制失败：${(err as Error)?.message || err}`, 3000, "error");
                });
            return;
        }
        if (target.closest("[data-root-del]")) {
            syncFromInputs();
            const root = roots.find(r => r.id === id);
            if (!root) return;
            const ok = await new Promise<boolean>(resolve => {
                confirm("删除共享根", `确定删除「${root.name}」？已连接的对端将无法再访问这个目录。`, () => resolve(true), () => resolve(false));
            });
            if (!ok || !lanRootsUiApplies(alive(), !!dialog.element?.isConnected)) return;
            roots = roots.filter(r => r.id !== id);
            render();
        }
    });

    q("#syfe-lanroots-add").addEventListener("click", async () => {
        syncFromInputs();
        const path = await showOpenDialog({properties: ["openDirectory"], title: "选择要共享的目录"});
        if (!path || !lanRootsUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const taskIds = new Set(tasks.map(t => t.id));
        let id = newLanSharedRootId();
        while (taskIds.has(id)) id = newLanSharedRootId();
        roots.push({id, name: basename(path) || "共享目录", path});
        render();
    });

    q("#syfe-lanroots-cancel").addEventListener("click", () => dialog.destroy());
    saveBtn.addEventListener("click", () => {
        void (async () => {
            syncFromInputs();
            const valid: LanSharedRoot[] = [];
            for (const root of roots) {
                const path = String(root.path || "").trim();
                if (!path) {
                    if (lanRootsFeedbackAction(alive(), "error").show) showMessage(`共享根「${root.name}」还没有填写目录`, 3500, "error");
                    return;
                }
                try {
                    await readDir(path);
                } catch (e) {
                    if (lanRootsFeedbackAction(alive(), "error").show) showMessage(`目录不可读：${path}（${(e as Error)?.message || e}）`, 4500, "error");
                    return;
                }
                const afterRead = lanRootsSaveLifecyclePlan(alive(), "after-read");
                if (!afterRead.proceed) return;
                valid.push({
                    id: root.id || newLanSharedRootId(),
                    name: String(root.name || "").trim() || basename(path) || root.id,
                    path,
                });
            }
            const ready = lanRootsSaveLifecyclePlan(alive(), "validated");
            if (!ready.persistRoots) return;
            if (ready.disableButton) saveBtn.disabled = true;
            try {
                await saveLanSharedRoots(plugin, valid);
                const saved = lanRootsSaveLifecyclePlan(alive(), "saved");
                if (saved.refreshWatchers) refreshLanSyncRootWatchers(plugin);
                if (saved.closeAndToast) {
                    dialog.destroy();
                    showMessage(`已保存 ${valid.length} 个独立共享根`, 2500, "info");
                }
            } catch (e) {
                const failed = lanRootsSaveLifecyclePlan(alive(), "failed");
                if (failed.restoreButton) saveBtn.disabled = false;
                if (failed.showError) showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        })();
    });
    listEl.addEventListener("input", syncFromInputs);

    render();
    return attachDialogHost(plugin, dialog, "lanRoots", "局域网独立共享根");
}
