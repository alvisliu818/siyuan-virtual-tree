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
        if (!isSharedStorageBridgeAvailable()) {
            infoEl.textContent = "当前环境不支持共享文件夹:请使用已包含共享存储读写桥接的思源 Android 客户端。";
            crumbEl.innerHTML = `<span>shared://</span>`;
            listEl.innerHTML = `<div class="syfe-mount__hint">无可用的共享存储桥接</div>`;
            return;
        }
        let access: {granted: boolean; root?: string} = {granted: false};
        try {
            access = await getSharedStorageAccess();
        } catch { /* 读取失败按未授权处理 */ }
        if (!access.granted) {
            infoEl.innerHTML = `尚未授予「所有文件访问权限」,无法读写共享文件夹。
                <button class="b3-button b3-button--small" id="syfe-shared-grant" style="margin-left:8px;">去授权</button>`;
            crumbEl.innerHTML = `<span>shared://</span>`;
            listEl.innerHTML = `<div class="syfe-mount__hint">授权后即可浏览并挂载共享文件夹(如 Download / Documents)</div>`;
            const grantBtn = infoEl.querySelector("#syfe-shared-grant") as HTMLButtonElement | null;
            if (grantBtn) {
                grantBtn.addEventListener("click", () => {
                    grantBtn.disabled = true;
                    void (async () => {
                        try {
                            await requestSharedStorageAccess();
                        } catch (e: any) {
                            showMessage(`${e?.message || e}`, 5000, "error");
                        } finally {
                            grantBtn.disabled = false;
                            void render();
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