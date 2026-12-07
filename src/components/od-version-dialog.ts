// OneDrive 云端历史版本:列出某个 driveItem 的保留版本,预览文本,并以
// 「恢复为副本」的方式写回同目录 —— 不覆盖当前文件,避免误操作。
// 版本由 OneDrive 服务端保留(通常约 30 天,取决于账号/租户策略)。
import {Dialog, showMessage} from "siyuan";
import {
    odDownloadVersionContent,
    odItemId,
    odListVersions,
    odUploadFileMeta,
    OdDriveVersion,
} from "../api/onedrive";
import {basename, dirname, extname, joinPath} from "../utils/path";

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
