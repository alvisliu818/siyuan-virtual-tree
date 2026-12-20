// OneDrive 云端历史版本:列出某个 driveItem 的保留版本,预览文本,并以
// 「恢复为副本」的方式写回同目录 —— 不覆盖当前文件,避免误操作。
// 版本由 OneDrive 服务端保留(通常约 30 天,取决于账号/租户策略)。
import {Dialog, showMessage} from "siyuan";
import {
    odDownloadVersionContent,
    odItemId,
    odListHistoryFiles,
    odListVersions,
    odRestoreVersion,
    odUploadFileMeta,
    OdDriveVersion,
    OneDriveHistoryFile,
} from "../api/onedrive";
import {bdListRevisions, bdRestoreRevision} from "../api/baidu-pan";
import {basename, dirname, extname, joinPath} from "../utils/path";
import {isBaiduPath} from "../utils/baidu-path";
import {isOneDrivePath} from "../utils/onedrive-path";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTime(iso: string): string {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? new Date(t).toLocaleString() : (iso || "未知时间");
}

function fmtSize(n?: number): string {
    if (!n || n < 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function copyStamp(iso: string): string {
    const t = Date.parse(iso);
    const d = new Date(Number.isFinite(t) ? t : Date.now());
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`;
}

function statusOf(e: any): number {
    return Number(e?.status) || 0;
}

function copyPathFor(path: string, iso: string, index: number): string {
    const name = basename(path);
    const ext = extname(name);
    const stem = ext ? name.slice(0, name.length - ext.length) : name;
    const suffix = index > 0 ? ` (${index + 1})` : "";
    return joinPath(dirname(path), `${stem}（历史版本 ${copyStamp(iso)}）${suffix}${ext}`);
}

async function uniqueCopyPath(path: string, iso: string): Promise<string> {
    for (let i = 0; i < 30; i++) {
        const candidate = copyPathFor(path, iso, i);
        try {
            await odItemId(candidate);
        } catch (e) {
            if (statusOf(e) === 404) return candidate;
            throw e;
        }
    }
    throw new Error("同名历史版本副本过多,请先清理后再试");
}

export function openOdVersionDialog(plugin: any, path: string): void {
    let itemId = "";
    let versions: OdDriveVersion[] = [];
    let selected = "";
    let content: Uint8Array | null = null;
    let loading = false;

    const dialog = new Dialog({
        title: `云端历史版本 · ${basename(path)}`,
        width: "880px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-odver">
            <div class="syfe-odver__path" title="${esc(path)}">${esc(path)}</div>
            <div class="syfe-odver__body">
                <div class="syfe-odver__side">
                    <div class="syfe-odver__side-title">OneDrive 保留版本</div>
                    <div class="syfe-odver__list" id="syfe-odver-list"></div>
                </div>
                <div class="syfe-odver__main">
                    <div class="syfe-odver__head">
                        <b id="syfe-odver-title">选择左侧版本查看内容</b>
                        <span id="syfe-odver-meta"></span>
                    </div>
                    <pre class="syfe-odver__preview" id="syfe-odver-preview"></pre>
                </div>
            </div>
            <div class="syfe-odver__footer">
                <span class="syfe-odver__hint">恢复会写入同目录的新副本,不覆盖当前文件;版本由 OneDrive 服务端保留。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--cancel" id="syfe-odver-close">关闭</button>
                <button class="b3-button b3-button--outline" id="syfe-odver-restore" disabled>恢复为副本</button>
            </div>
            <div class="syfe-odver__status" id="syfe-odver-status"></div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const listEl = q("#syfe-odver-list");
    const titleEl = q("#syfe-odver-title");
    const metaEl = q("#syfe-odver-meta");
    const previewEl = q("#syfe-odver-preview");
    const statusEl = q("#syfe-odver-status");
    const restoreBtn = q("#syfe-odver-restore") as HTMLButtonElement;

    const status = (text: string, error = false): void => {
        statusEl.textContent = text;
        statusEl.classList.toggle("syfe-odver__status--error", error);
    };

    const renderList = (): void => {
        if (!versions.length) {
            listEl.innerHTML = `<div class="syfe-odver__empty">云端没有保留的版本</div>`;
            return;
        }
        listEl.innerHTML = versions.map(v => `<button class="syfe-odver__item${v.id === selected ? " syfe-odver__item--on" : ""}" data-version="${esc(v.id)}">
            <span class="syfe-odver__item-time">${esc(fmtTime(v.lastModifiedDateTime))}</span>
            <span class="syfe-odver__item-size">${esc(fmtSize(v.size))}</span>
        </button>`).join("");
    };

    const showContent = (): void => {
        const v = versions.find(it => it.id === selected);
        if (!v || !content) {
            titleEl.textContent = "选择左侧版本查看内容";
            metaEl.textContent = "";
            previewEl.textContent = "";
            restoreBtn.disabled = true;
            return;
        }
        titleEl.textContent = fmtTime(v.lastModifiedDateTime);
        metaEl.textContent = fmtSize(v.size) || `${content.length} B`;
        restoreBtn.disabled = false;
        let binary = false;
        for (let i = 0; i < Math.min(content.length, 8192); i++) {
            if (content[i] === 0) {
                binary = true;
                break;
            }
        }
        if (binary) {
            previewEl.textContent = "二进制内容，无法预览。仍可恢复为副本。";
            return;
        }
        let text = "";
        try {
            text = new TextDecoder("utf-8", {fatal: false}).decode(content);
        } catch {
            text = "内容读取失败";
        }
        const limit = 30000;
        previewEl.textContent = text.length > limit
            ? text.slice(0, limit) + `\n\n… 内容过长,仅显示前 ${limit} 个字符`
            : text;
    };

    const selectVersion = async (id: string): Promise<void> => {
        if (loading || !id) return;
        selected = id;
        content = null;
        restoreBtn.disabled = true;
        renderList();
        const v = versions.find(it => it.id === id);
        if (!v) return;
        loading = true;
        status("正在下载历史版本…");
        try {
            content = new Uint8Array(await odDownloadVersionContent(itemId, v.id, v.downloadUrl));
            status(`版本内容 ${fmtSize(content.length) || content.length + " B"}`);
            showContent();
        } catch (e) {
            status(`下载失败:${(e as Error)?.message || e}`, true);
            previewEl.textContent = "";
            titleEl.textContent = "下载失败";
        } finally {
            loading = false;
        }
    };

    const load = async (): Promise<void> => {
        status("正在读取云端版本…");
        try {
            itemId = await odItemId(path);
            versions = await odListVersions(itemId);
            renderList();
            if (!versions.length) {
                status("云端没有保留的版本");
                return;
            }
            status(`共 ${versions.length} 个版本`);
            await selectVersion(versions[0].id);
        } catch (e) {
            status(`读取失败:${(e as Error)?.message || e}`, true);
            listEl.innerHTML = `<div class="syfe-odver__empty">读取失败</div>`;
        }
    };

    listEl.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-version]") as HTMLElement | null;
        if (!btn) return;
        void selectVersion(String(btn.dataset.version || ""));
    });

    restoreBtn.addEventListener("click", () => {
        const v = versions.find(it => it.id === selected);
        if (!v || !content || loading) return;
        restoreBtn.disabled = true;
        status("正在写入历史版本副本…");
        void (async () => {
            try {
                const copyPath = await uniqueCopyPath(path, v.lastModifiedDateTime);
                await odUploadFileMeta(copyPath, content!);
                status(`已恢复为副本:${copyPath}`);
                showMessage(`已恢复为副本:${copyPath}`, 7000, "info");
            } catch (e) {
                status(`恢复失败:${(e as Error)?.message || e}`, true);
                showMessage(`恢复失败:${(e as Error)?.message || e}`, 7000, "error");
            } finally {
                restoreBtn.disabled = false;
            }
        })();
    });

    q("#syfe-odver-close").addEventListener("click", () => dialog.destroy());
    void load();
}

// ===== 云端历史版本统一入口(OneDrive / 百度同步空间) =====
// 两家差异:
//  - OneDrive:Graph 正式版本接口(列版本 + 下载版本内容 + 下载后覆盖上传恢复);
//  - 百度同步空间:客户端同款网页内部接口(需 cookie 模式),只列版本、
//    恢复语义为「另存为新文件」,不提供历史版本内容下载(不能预览)。
export type CloudProvider = "onedrive" | "bdpan";

export interface CloudVersion {
    id: string;
    /** ISO 时间("" = 未知) */
    modified: string;
    size: number;
    /** 百度历史列表里的当前版本(不可恢复) */
    current?: boolean;
}

export interface CloudHistoryDeps {
    listVersions?: (vPath: string) => Promise<CloudVersion[]>;
    readVersionText?: (vPath: string, versionId: string) => Promise<string>;
    restoreVersion?: (vPath: string, versionId: string) => Promise<string>;
    listOneDriveHistoryFiles?: (rootPath: string, options: {maxFiles?: number; maxDepth?: number}) => Promise<{
        files: OneDriveHistoryFile[];
        truncated: boolean;
    }>;
    confirm?: (message: string) => boolean;
}

export function cloudProviderOf(vPath: string): CloudProvider | null {
    if (isOneDrivePath(vPath)) return "onedrive";
    if (isBaiduPath(vPath)) return "bdpan";
    return null;
}

export function cloudProviderLabel(p: CloudProvider): string {
    return p === "onedrive" ? "OneDrive" : "百度同步空间";
}

export async function listCloudVersions(vPath: string): Promise<CloudVersion[]> {
    const provider = cloudProviderOf(vPath);
    if (provider === "onedrive") {
        const itemId = await odItemId(vPath);
        const versions = await odListVersions(itemId);
        return versions.map(v => ({
            id: v.id,
            modified: v.lastModifiedDateTime,
            size: v.size || 0,
        }));
    }
    if (provider === "bdpan") return await bdListRevisions(vPath);
    throw new Error("该路径不在 OneDrive / 百度网盘挂载内");
}

export async function readCloudVersionText(vPath: string, versionId: string): Promise<string> {
    const provider = cloudProviderOf(vPath);
    if (provider !== "onedrive") {
        throw new Error("百度网盘不提供历史版本内容下载,无法预览;可在百度网盘客户端/网页版查看");
    }
    const itemId = await odItemId(vPath);
    const bytes = new Uint8Array(await odDownloadVersionContent(itemId, versionId));
    const limit = 2 * 1024 * 1024;
    if (bytes.length > limit) {
        throw new Error(`版本内容过大(${(bytes.length / 1024 / 1024).toFixed(1)} MB),暂不支持预览`);
    }
    return new TextDecoder("utf-8").decode(bytes);
}

export async function restoreCloudVersion(vPath: string, versionId: string): Promise<string> {
    const provider = cloudProviderOf(vPath);
    if (provider === "onedrive") {
        await odRestoreVersion(vPath, versionId);
        return "已恢复所选版本(覆盖当前文件,并生成一个新版本)。";
    }
    if (provider === "bdpan") {
        const newPath = await bdRestoreRevision(vPath, versionId);
        return newPath
            ? `已按百度「另存为」恢复为新文件:${newPath}`
            : "已按百度「另存为」方式恢复为新文件(与源文件同目录)。";
    }
    throw new Error("该路径不在 OneDrive / 百度网盘挂载内");
}

function fmtCloudTime(iso: string, withSeconds = true): string {
    if (!iso) return "时间未知";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = (n: number): string => String(n).padStart(2, "0");
    const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    return withSeconds ? `${base}:${p(d.getSeconds())}` : base;
}

export function openCloudHistoryDialog(_plugin: any, filePath: string, deps: CloudHistoryDeps = {}): void {
    const provider = cloudProviderOf(filePath);
    const name = filePath.split("/").pop() || filePath;
    const dialog = new Dialog({
        title: `云端历史版本 · ${name}`,
        width: "760px",
        height: "580px",
        content: `<div class="b3-dialog__content syfe-cloudhist">
            <div class="syfe-cloudhist__path" title="${esc(filePath)}">${esc(filePath)}</div>
            <div class="syfe-cloudhist__muted" id="syfe-cloudhist-desc"></div>
            <div class="syfe-cloudhist__list" id="syfe-cloudhist-list"></div>
            <div class="syfe-cloudhist__previews" id="syfe-cloudhist-previews"></div>
        </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const descEl = q("#syfe-cloudhist-desc");
    const listEl = q("#syfe-cloudhist-list");
    const previewHost = q("#syfe-cloudhist-previews");
    let busy = false;

    if (!provider) {
        descEl.textContent = "该路径不在 OneDrive / 百度网盘挂载内。";
        return;
    }
    descEl.textContent = provider === "onedrive"
        ? "来自 Microsoft Graph 的云端版本列表;恢复会用所选版本覆盖当前文件。"
        : "来自百度网盘同步空间的云端版本列表;百度不支持版本内容下载,恢复会把该版本另存为新文件(不覆盖当前文件)。";

    const doList = deps.listVersions || listCloudVersions;
    const doRead = deps.readVersionText || readCloudVersionText;
    const doRestore = deps.restoreVersion || restoreCloudVersion;
    const doConfirm = deps.confirm || ((message: string) => window.confirm(message));

    const previewVersion = async (v: CloudVersion): Promise<void> => {
        if (busy) return;
        busy = true;
        try {
            const text = await doRead(filePath, v.id);
            const box = document.createElement("div");
            box.className = "syfe-cloudhist__preview";
            const head = document.createElement("div");
            head.className = "syfe-cloudhist__preview-head";
            const title = document.createElement("span");
            title.textContent = `${fmtCloudTime(v.modified)} · ${fmtSize(v.size) || "大小未知"}`;
            const close = document.createElement("button");
            close.className = "b3-button b3-button--text syfe-cloudhist__preview-close";
            close.textContent = "关闭预览";
            close.addEventListener("click", () => box.remove());
            head.append(title, close);
            const pre = document.createElement("pre");
            pre.textContent = text.length ? text : "(空文件)";
            box.append(head, pre);
            previewHost.appendChild(box);
            box.scrollIntoView({block: "nearest"});
        } catch (e) {
            showMessage(String(e).slice(0, 200), 6000, "error");
        } finally {
            busy = false;
        }
    };

    const restoreVersion = async (v: CloudVersion, label: string): Promise<void> => {
        if (busy) return;
        const ok = doConfirm(provider === "onedrive"
            ? `恢复 ${fmtCloudTime(v.modified)} 的版本?\n\n当前文件内容会被覆盖(云端会保留一个新版本)。`
            : `把 ${fmtCloudTime(v.modified)} 的版本另存为新文件?\n\n百度历史版本恢复不会覆盖当前文件。`);
        if (!ok) return;
        busy = true;
        try {
            const msg = await doRestore(filePath, v.id);
            showMessage(`${label}成功:${msg}`, 6000, "info");
            await load();
        } catch (e) {
            showMessage(`${label}失败:${String(e).slice(0, 200)}`, 8000, "error");
        } finally {
            busy = false;
        }
    };

    const renderRow = (host: HTMLElement, v: CloudVersion): void => {
        const row = document.createElement("div");
        row.className = "syfe-cloudhist__row" + (v.current ? " is-current" : "");
        const time = document.createElement("span");
        time.className = "syfe-cloudhist__time";
        time.textContent = fmtCloudTime(v.modified);
        const size = document.createElement("span");
        size.className = "syfe-cloudhist__size";
        size.textContent = fmtSize(v.size);
        row.append(time, size);
        if (v.current) {
            const badge = document.createElement("span");
            badge.className = "syfe-cloudhist__badge";
            badge.textContent = "当前";
            row.appendChild(badge);
            host.appendChild(row);
            return;
        }
        const btns = document.createElement("div");
        btns.className = "syfe-cloudhist__btns";
        if (provider === "onedrive") {
            const preview = document.createElement("button");
            preview.className = "b3-button b3-button--outline syfe-cloudhist__btn";
            preview.textContent = "预览";
            preview.addEventListener("click", () => void previewVersion(v));
            const restore = document.createElement("button");
            restore.className = "b3-button b3-button--outline syfe-cloudhist__btn";
            restore.textContent = "恢复";
            restore.addEventListener("click", () => void restoreVersion(v, "恢复"));
            btns.append(preview, restore);
        } else {
            const save = document.createElement("button");
            save.className = "b3-button b3-button--outline syfe-cloudhist__btn";
            save.textContent = "另存为";
            save.addEventListener("click", () => void restoreVersion(v, "另存为"));
            btns.appendChild(save);
        }
        row.appendChild(btns);
        host.appendChild(row);
    };

    const load = async (): Promise<void> => {
        listEl.innerHTML = "";
        previewHost.innerHTML = "";
        const host = document.createElement("div");
        host.className = "syfe-cloudhist__list-inner";
        const loading = document.createElement("div");
        loading.className = "syfe-cloudhist__muted";
        loading.textContent = "加载中…";
        host.appendChild(loading);
        listEl.appendChild(host);
        try {
            const versions = await doList(filePath);
            host.innerHTML = "";
            if (!versions.length) {
                const empty = document.createElement("div");
                empty.className = "syfe-cloudhist__muted";
                empty.textContent = provider === "bdpan"
                    ? "没有历史版本。百度只对同步空间内、已开启历史版本的文件保留版本(免费用户保留前 3 个,SVIP 保留更多)。"
                    : "没有历史版本(云端只保留当前版本,或版本保留期已过)。";
                host.appendChild(empty);
                return;
            }
            for (const v of versions) renderRow(host, v);
        } catch (e) {
            host.innerHTML = "";
            const error = document.createElement("div");
            error.className = "syfe-cloudhist__error";
            error.textContent = String(e).slice(0, 300);
            const retry = document.createElement("button");
            retry.className = "b3-button b3-button--outline syfe-cloudhist__btn";
            retry.textContent = "重试";
            retry.addEventListener("click", () => void load());
            host.append(error, retry);
        }
    };

    void load();
}

// OneDrive 文件夹/总历史浏览面板:
// Graph 没有文件夹级/驱动器级版本接口,先递归列文件(只取元数据),
// 点某文件「版本历史」再进入单文件云端历史弹窗。
export function openOneDriveHistoryBrowser(
    plugin: any,
    rootPath: string,
    total: boolean,
    deps: CloudHistoryDeps = {},
): void {
    const name = rootPath.replace(/\/+$/, "").split("/").pop() || "/";
    const heading = total ? "OneDrive 总历史" : `OneDrive 文件夹历史 · ${name}`;
    const dialog = new Dialog({
        title: total ? "OneDrive 总历史" : "OneDrive 文件夹历史",
        width: "900px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-cloudbrowse">
            <h3 class="syfe-cloudbrowse__heading">${esc(heading)}</h3>
            <div class="syfe-cloudhist__path" title="${esc(rootPath)}">${esc(rootPath)}</div>
            <div class="syfe-cloudhist__muted">${total
                ? "OneDrive 没有驱动器级版本列表；这里按修改时间列出文件，点「版本历史」查看该文件的 Graph 版本。"
                : "OneDrive 没有文件夹级版本接口；这里列出文件夹内文件，点「版本历史」查看单个文件的版本。"}</div>
            <div class="syfe-cloudbrowse__toolbar">
                <input type="text" class="b3-text-field syfe-cloudbrowse__search" id="syfe-cloudbrowse-search" placeholder="筛选文件路径…" />
                <button class="b3-button b3-button--outline syfe-cloudbrowse__refresh" id="syfe-cloudbrowse-refresh">刷新</button>
            </div>
            <div class="syfe-cloudbrowse__status" id="syfe-cloudbrowse-status"></div>
            <div class="syfe-cloudbrowse__list" id="syfe-cloudbrowse-list"></div>
        </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const searchEl = q("#syfe-cloudbrowse-search") as HTMLInputElement;
    const statusEl = q("#syfe-cloudbrowse-status");
    const listEl = q("#syfe-cloudbrowse-list");
    let files: OneDriveHistoryFile[] = [];
    let truncated = false;
    let keyword = "";
    let loading = false;

    const doList = deps.listOneDriveHistoryFiles || odListHistoryFiles;

    const renderList = (): void => {
        const visible = keyword
            ? files.filter(file => file.path.toLowerCase().includes(keyword) || file.name.toLowerCase().includes(keyword))
            : files;
        statusEl.innerHTML = "";
        statusEl.textContent =
            `共 ${visible.length} 个文件`
            + (visible.length !== files.length ? `（已筛选，总 ${files.length}）` : "")
            + (truncated ? "；列表已触顶，仅显示前 1200 个文件" : "");
        listEl.innerHTML = "";
        if (!visible.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-cloudhist__muted";
            empty.textContent = files.length === 0 ? "没有找到文件。" : "没有匹配的文件。";
            listEl.appendChild(empty);
            return;
        }
        for (const file of visible) {
            const row = document.createElement("div");
            row.className = "syfe-cloudbrowse__row";
            const main = document.createElement("div");
            main.className = "syfe-cloudbrowse__main";
            const nameEl = document.createElement("div");
            nameEl.className = "syfe-cloudbrowse__name";
            nameEl.textContent = file.name;
            const pathEl = document.createElement("div");
            pathEl.className = "syfe-cloudbrowse__path";
            pathEl.textContent = file.path;
            pathEl.title = file.path;
            main.append(nameEl, pathEl);
            const meta = document.createElement("div");
            meta.className = "syfe-cloudbrowse__meta";
            const time = document.createElement("span");
            time.textContent = fmtCloudTime(file.modified, false);
            meta.appendChild(time);
            if (file.size > 0) {
                const size = document.createElement("span");
                size.textContent = fmtSize(file.size);
                meta.appendChild(size);
            }
            const btn = document.createElement("button");
            btn.className = "b3-button b3-button--outline syfe-cloudbrowse__btn";
            btn.textContent = "版本历史";
            btn.addEventListener("click", () => openCloudHistoryDialog(plugin, file.path, deps));
            row.append(main, meta, btn);
            listEl.appendChild(row);
        }
    };

    const load = async (): Promise<void> => {
        if (loading) return;
        loading = true;
        files = [];
        truncated = false;
        listEl.innerHTML = "";
        statusEl.textContent = "正在读取 OneDrive 文件列表…";
        try {
            const result = await doList(rootPath, {maxFiles: 1200, maxDepth: 12});
            files = result.files;
            truncated = result.truncated;
            renderList();
        } catch (e) {
            statusEl.innerHTML = "";
            const error = document.createElement("div");
            error.className = "syfe-cloudhist__error";
            error.textContent = String(e).slice(0, 300);
            const retry = document.createElement("button");
            retry.className = "b3-button b3-button--outline syfe-cloudhist__btn";
            retry.textContent = "重试";
            retry.addEventListener("click", () => void load());
            statusEl.append(error, retry);
        } finally {
            loading = false;
        }
    };

    searchEl.addEventListener("input", () => {
        keyword = searchEl.value.trim().toLowerCase();
        renderList();
    });
    q("#syfe-cloudbrowse-refresh").addEventListener("click", () => void load());
    void load();
}
