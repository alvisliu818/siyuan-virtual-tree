// 共享文件夹目录选择对话框(Android):浏览共享存储(如下载目录 /storage/emulated/0)下的文件夹,
// 选中后回调 onPicked(vPath, label),vPath 为 shared:// 虚拟路径,可直接挂载到虚拟文档树。
import {Dialog, showMessage} from "siyuan";
import {
    getSharedStorageAccess,
    isSharedStorageBridgeAvailable,
    requestSharedStorageAccess,
    sharedListDir,
} from "../api/shared-storage";
import {
    SHARED_STORAGE_PREFIX,
    normalizeSharedStorageVPath,
    sharedStorageLabel,
    sharedStorageParent,
    sharedStorageRelPath,
} from "../utils/shared-storage-path";
import {basename} from "../utils/path";

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface SharedStorageDialogOptions {
    title?: string;
    /** 初始浏览路径,默认共享存储根 shared:// */
    startPath?: string;
    onPicked?: (vPath: string, label: string) => void;
}

/** 0.6.1030：共享存储目录选择弹窗异步阶段。 */
export type SharedStorageDialogStage = "render-start" | "render-access" | "render-list" | "grant-start" | "grant-error" | "grant-finally";

/** 0.6.1030：共享存储目录选择弹窗异步渲染与授权请求生命周期门控计划。 */
export interface SharedStorageDialogLifecyclePlan {
    proceed: boolean;
    applyUi: boolean;
    bindGrant: boolean;
    resetButton: boolean;
    toast: boolean;
    rerender: boolean;
}

/** 0.6.1030：渲染阶段同时校验弹窗存活与渲染序号，授权阶段仅校验弹窗存活；弹窗销毁后不写界面、不提示、不恢复按钮。 */
export function sharedStorageDialogLifecyclePlan(alive: boolean, current: boolean, stage: SharedStorageDialogStage): SharedStorageDialogLifecyclePlan {
    const live = alive === true;
    const fresh = live && current === true;
    const empty: SharedStorageDialogLifecyclePlan = {proceed: false, applyUi: false, bindGrant: false, resetButton: false, toast: false, rerender: false};
    if (stage === "grant-start") {
        return live ? {proceed: true, applyUi: true, bindGrant: false, resetButton: false, toast: false, rerender: false} : empty;
    }
    if (stage === "grant-error") {
        return live ? {proceed: false, applyUi: false, bindGrant: false, resetButton: false, toast: true, rerender: false} : empty;
    }
    if (stage === "grant-finally") {
        return live ? {proceed: false, applyUi: false, bindGrant: false, resetButton: true, toast: false, rerender: true} : empty;
    }
    if (!fresh) return empty;
    switch (stage) {
    case "render-start":
        return {proceed: true, applyUi: false, bindGrant: false, resetButton: false, toast: false, rerender: false};
    case "render-access":
        return {proceed: true, applyUi: true, bindGrant: true, resetButton: false, toast: false, rerender: false};
    case "render-list":
        return {proceed: true, applyUi: true, bindGrant: false, resetButton: false, toast: false, rerender: false};
    default:
        return empty;
    }
}

/** 测试用：0.6.1030 共享存储目录选择弹窗异步渲染/授权后的销毁门控（8 项）。 */
export function sharedStorageDialogLifecycle1030ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const startAlive = sharedStorageDialogLifecyclePlan(true, true, "render-start");
    const startStale = sharedStorageDialogLifecyclePlan(true, false, "render-start");
    const startClosed = sharedStorageDialogLifecyclePlan(false, true, "render-start");
    const accessAlive = sharedStorageDialogLifecyclePlan(true, true, "render-access");
    const accessStale = sharedStorageDialogLifecyclePlan(true, false, "render-access");
    const accessClosed = sharedStorageDialogLifecyclePlan(false, true, "render-access");
    const listAlive = sharedStorageDialogLifecyclePlan(true, true, "render-list");
    const listStale = sharedStorageDialogLifecyclePlan(true, false, "render-list");
    const grantStartAlive = sharedStorageDialogLifecyclePlan(true, true, "grant-start");
    const grantStartClosed = sharedStorageDialogLifecyclePlan(false, true, "grant-start");
    const grantErrAlive = sharedStorageDialogLifecyclePlan(true, true, "grant-error");
    const grantErrClosed = sharedStorageDialogLifecyclePlan(false, true, "grant-error");
    const grantFinAlive = sharedStorageDialogLifecyclePlan(true, true, "grant-finally");
    const grantFinClosed = sharedStorageDialogLifecyclePlan(false, true, "grant-finally");
    const unknown = sharedStorageDialogLifecyclePlan(true, true, "unknown" as any);
    const checks = [
        {name: "渲染启动仅弹窗存活且请求最新时允许", pass: startAlive.proceed === true && startAlive.applyUi === false && startStale.proceed === false && startClosed.proceed === false},
        {name: "读取授权后仅存活且最新时写回界面并绑定授权按钮", pass: accessAlive.proceed === true && accessAlive.applyUi === true && accessAlive.bindGrant === true && accessStale.applyUi === false && accessStale.bindGrant === false},
        {name: "读取授权完成时弹窗已销毁不写界面不绑定按钮", pass: accessClosed.applyUi === false && accessClosed.bindGrant === false && accessClosed.proceed === false},
        {name: "读取目录结果仅存活且最新时写回，过期或销毁不写", pass: listAlive.applyUi === true && listStale.applyUi === false && sharedStorageDialogLifecyclePlan(false, true, "render-list").applyUi === false},
        {name: "授权按钮点击仅弹窗存活时禁用按钮并请求权限", pass: grantStartAlive.proceed === true && grantStartAlive.applyUi === true && grantStartClosed.proceed === false && grantStartClosed.applyUi === false},
        {name: "授权请求失败仅弹窗存活时提示", pass: grantErrAlive.toast === true && grantErrAlive.applyUi === false && grantErrClosed.toast === false},
        {name: "授权请求收尾仅弹窗存活时恢复按钮并重新渲染", pass: grantFinAlive.resetButton === true && grantFinAlive.rerender === true && grantFinClosed.resetButton === false && grantFinClosed.rerender === false},
        {name: "未知阶段一律拒绝且不写界面不提示不恢复按钮", pass: unknown.proceed === false && unknown.applyUi === false && unknown.bindGrant === false && unknown.resetButton === false && unknown.toast === false && unknown.rerender === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openSharedStorageDialog(opts: SharedStorageDialogOptions = {}): void {
    const dialog = new Dialog({
        title: opts.title || "选择共享文件夹",
        width: "560px",
        content: `
            <div class="b3-dialog__content syfe-bdpan">
                <div class="syfe-bdpan__sec">
                    <div class="syfe-bdpan__title">共享文件夹(Android 共享存储)</div>
                    <div class="syfe-bdpan__hint" id="syfe-shared-info">正在读取共享存储状态…</div>
                    <div class="syfe-mount__crumb" id="syfe-shared-crumb"></div>
                    <div class="syfe-mount__list" id="syfe-shared-list"><div class="syfe-mount__hint">加载中…</div></div>
                </div>
            </div>`,
    });
    let closed = false;
    let renderSeq = 0;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const lifecycle = (stage: SharedStorageDialogStage, current = true): SharedStorageDialogLifecyclePlan => sharedStorageDialogLifecyclePlan(alive(), current, stage);
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        renderSeq++;
        originalDestroy();
    };
    const infoEl = dialog.element.querySelector("#syfe-shared-info") as HTMLElement;
    const crumbEl = dialog.element.querySelector("#syfe-shared-crumb") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-shared-list") as HTMLElement;
    let curVPath = normalizeSharedStorageVPath(opts.startPath || SHARED_STORAGE_PREFIX);

    const pick = (vPath: string) => {
        const rel = sharedStorageRelPath(vPath);
        const label = rel ? basename(rel) : "共享文件夹";
        dialog.destroy();
        opts.onPicked?.(vPath, label);
    };

    const render = async () => {
        if (!lifecycle("render-start").proceed) return;
        const seq = ++renderSeq;
        const current = (): boolean => seq === renderSeq;
        if (!lifecycle("render-access", current()).proceed) return;
        if (!isSharedStorageBridgeAvailable()) {
            if (!lifecycle("render-access", current()).applyUi) return;
            infoEl.textContent = "当前环境不支持共享文件夹:请使用已包含共享存储读写桥接的思源 Android 客户端。";
            crumbEl.innerHTML = `<span>shared://</span>`;
            listEl.innerHTML = `<div class="syfe-mount__hint">无可用的共享存储桥接</div>`;
            return;
        }
        let access: {granted: boolean; root?: string} = {granted: false};
        try {
            access = await getSharedStorageAccess();
        } catch { /* 读取失败按未授权处理 */ }
        const accessPlan = lifecycle("render-access", current());
        if (!accessPlan.applyUi) return;
        if (!access.granted) {
            infoEl.innerHTML = `尚未授予「所有文件访问权限」,无法读写共享文件夹。
                <button class="b3-button b3-button--small" id="syfe-shared-grant" style="margin-left:8px;">去授权</button>`;
            crumbEl.innerHTML = `<span>shared://</span>`;
            listEl.innerHTML = `<div class="syfe-mount__hint">授权后即可浏览并挂载共享文件夹(如 Download / Documents)</div>`;
            const grantBtn = infoEl.querySelector("#syfe-shared-grant") as HTMLButtonElement | null;
            if (grantBtn && accessPlan.bindGrant) {
                grantBtn.addEventListener("click", () => {
                    const startPlan = lifecycle("grant-start");
                    if (!startPlan.proceed) return;
                    if (startPlan.applyUi) grantBtn.disabled = true;
                    void (async () => {
                        try {
                            await requestSharedStorageAccess();
                        } catch (e: any) {
                            const errPlan = lifecycle("grant-error");
                            if (errPlan.toast) showMessage(`${e?.message || e}`, 5000, "error");
                        } finally {
                            const finallyPlan = lifecycle("grant-finally");
                            if (finallyPlan.resetButton) grantBtn.disabled = false;
                            if (finallyPlan.rerender) void render();
                        }
                    })();
                });
            }
            return;
        }
        const rootPath = access.root || "";
        infoEl.innerHTML = `共享存储根: ${escapeHTML(rootPath || "(系统共享存储)")} · 当前路径 <code>${escapeHTML(curVPath)}</code>`
            + `<br />挂载或同步到此处的文件会写入公共目录,其它 App 与电脑(模拟器共享文件夹)可直接访问。`;
        const atRoot = sharedStorageRelPath(curVPath) === "";
        crumbEl.innerHTML = `
            <span class="syfe-mount__mountcur" title="${escapeHTML(sharedStorageLabel(curVPath))}">${escapeHTML(sharedStorageLabel(curVPath))}</span>
            <span class="fn__flex-1"></span>
            ${atRoot ? "" : `<button class="b3-button b3-button--small b3-button--outline" data-act="up">返回上一级</button>`}
            <button class="b3-button b3-button--small b3-button--outline" data-act="refresh">刷新</button>
            <button class="b3-button b3-button--small" data-act="pick-cur">挂载当前文件夹</button>`;
        listEl.innerHTML = `<div class="syfe-mount__hint">加载中…</div>`;
        try {
            const entries = await sharedListDir(curVPath);
            const listPlan = lifecycle("render-list", current());
            if (!listPlan.applyUi) return;
            const dirs = entries.filter(e => e.isDir);
            if (dirs.length === 0) {
                listEl.innerHTML = `<div class="syfe-mount__hint">没有子文件夹(可挂载当前文件夹)</div>`;
                return;
            }
            listEl.innerHTML = dirs.map(e => {
                const child = curVPath.endsWith("/") ? curVPath + e.name : curVPath + "/" + e.name;
                return `
                <div class="syfe-mount__row" data-vpath="${escapeHTML(child)}" data-name="${escapeHTML(e.name)}">
                    <svg class="syfe-mount__icon"><use xlink:href="#iconFolder"></use></svg>
                    <span class="syfe-mount__name" title="${escapeHTML(e.name)}">${escapeHTML(e.name)}</span>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--small b3-button--outline" data-act="enter">进入</button>
                    <button class="b3-button b3-button--small" data-act="pick">选择</button>
                </div>`;
            }).join("");
        } catch (e: any) {
            const listPlan = lifecycle("render-list", current());
            if (!listPlan.applyUi) return;
            listEl.innerHTML = `<div class="syfe-mount__hint">加载失败: ${escapeHTML(String(e?.message || e))}</div>`;
        }
    };

    dialog.element.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const actEl = target.closest("[data-act]") as HTMLElement | null;
        if (!actEl) return;
        const act = actEl.dataset.act;
        if (act === "up") {
            curVPath = sharedStorageParent(curVPath);
            void render();
            return;
        }
        if (act === "refresh") {
            void render();
            return;
        }
        if (act === "pick-cur") {
            pick(curVPath);
            return;
        }
        const row = actEl.closest(".syfe-mount__row") as HTMLElement | null;
        const vpath = row?.dataset.vpath || "";
        if (!vpath) return;
        if (act === "enter") {
            curVPath = vpath;
            void render();
            return;
        }
        if (act === "pick") {
            pick(vpath);
        }
    });

    void render();
}