// 附件管理统一入口（Obsidian attachment-manager 的聚合视图）。
//
// 之前附件能力分散在设置页与文件树右键：保存目录、未引用扫描、重复扫描、导入、
// 元数据侧车、图片/PDF 信息。这里给一个「看得到总量、找得到入口」的单一面板：
// 顶部显示当前附件目录与资产库统计，下面把各个已有能力做成按钮，避免再复制一遍扫描逻辑。
//
// 统计来源：附件数量 / 重复组数量查思源 assets 表（一次聚合 SQL，秒回）；
// 体积与「最大附件」需要文件大小，而当前版本的 assets 表没有 size 列，所以走本机
// 文件系统 stat（桌面端，含内存缓存）。移动端或无 Node 时只显示数量。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {querySQL} from "../api/file";
import {openFileTab} from "../tabs/editor-tab";
import {getAttachmentAssetsDirPath, setAttachmentDir} from "../utils/attachment-location";
import {getNativeRequire} from "../utils/native-require";
import {getWorkspacePath} from "../utils/system-path";
import {openUnusedAttachmentsDialog} from "./unused-attachments-dialog";
import {openDuplicateAttachmentsDialog} from "./duplicate-attachments-dialog";
import {openAttachmentImportDialog} from "./attachment-import-dialog";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";

const MAX_WALK_FILES = 20000;
const WALK_DEPTH = 4;
const SIZE_CACHE_MS = 5 * 60_000;

interface SizeStat {
    total: number;
    files: number;
    top: {path: string; size: number}[];
}

let sizeCache: {at: number; data: SizeStat} | null = null;

function formatSize(bytes: number): string {
    const n = Number(bytes) || 0;
    if (n <= 0) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function baseName(path: string): string {
    const text = String(path || "").replace(/\\/g, "/");
    return text.slice(text.lastIndexOf("/") + 1) || text;
}

/** 附件目录在 data 下的相对形式（默认 assets）。 */
function assetsDirRelative(): string {
    const custom = getAttachmentAssetsDirPath();
    return custom ? custom.replace(/^\/+|\/+$/g, "") : "assets";
}

function walkSizes(): SizeStat {
    const req = getNativeRequire();
    if (!req) return {total: 0, files: 0, top: []};
    const fs = req("fs");
    const path = req("path");
    const workspace = getWorkspacePath();
    if (!workspace) return {total: 0, files: 0, top: []};
    const dataRoot = path.join(workspace, "data");
    const roots = [path.join(dataRoot, "assets")];
    const custom = assetsDirRelative();
    if (custom !== "assets") roots.push(path.join(dataRoot, ...custom.split("/").filter(Boolean)));

    let total = 0;
    let files = 0;
    const all: {path: string; size: number}[] = [];

    const walk = (dir: string, depth: number): void => {
        if (files >= MAX_WALK_FILES) return;
        let entries: any[] = [];
        try {
            entries = fs.readdirSync(dir, {withFileTypes: true});
        } catch {
            return;
        }
        for (const ent of entries) {
            if (files >= MAX_WALK_FILES) return;
            const abs = path.join(dir, String(ent.name));
            if (ent.isDirectory()) {
                if (depth > 0) walk(abs, depth - 1);
                continue;
            }
            if (!ent.isFile()) continue;
            let size = 0;
            try {
                size = Number(fs.statSync(abs).size) || 0;
            } catch {
                size = 0;
            }
            files++;
            total += size;
            all.push({path: path.relative(dataRoot, abs).replace(/\\/g, "/"), size});
        }
    };
    for (const root of roots) walk(root, WALK_DEPTH);

    all.sort((a, b) => b.size - a.size);
    return {total, files, top: all.slice(0, 20)};
}

async function countAssets(): Promise<number> {
    try {
        const rows = await querySQL("SELECT COUNT(*) AS c FROM assets");
        return Number((rows as any[])?.[0]?.c) || 0;
    } catch {
        return 0;
    }
}

async function countDuplicateGroups(): Promise<number> {
    try {
        const rows = await querySQL(
            "SELECT COUNT(*) AS g FROM (SELECT hash FROM assets WHERE hash <> '' GROUP BY hash HAVING COUNT(*) > 1)",
        );
        return Number((rows as any[])?.[0]?.g) || 0;
    } catch {
        return 0;
    }
}

export function openAttachmentManagerDialog(plugin: Plugin): Dialog {
    const dialog = new Dialog({
        title: "附件管理",
        content: `<div class="b3-dialog__content syfe-attm">
            <div class="syfe-attm__dir">
                <span class="syfe-attm__label">附件保存目录</span>
                <span class="syfe-attm__path" id="syfe-attm-dir">—</span>
                <button class="b3-button b3-button--text" id="syfe-attm-setdir">修改…</button>
            </div>
            <div class="syfe-attm__stats" id="syfe-attm-stats">正在统计…</div>
            <div class="syfe-attm__actions">
                <button class="b3-button b3-button--outline" id="syfe-attm-import">导入附件…</button>
                <button class="b3-button b3-button--outline" id="syfe-attm-unused">扫描未引用附件…</button>
                <button class="b3-button b3-button--outline" id="syfe-attm-duplicate">扫描重复附件…</button>
                <button class="b3-button b3-button--text" id="syfe-attm-refresh">刷新统计</button>
            </div>
            <div class="syfe-attm__hint">
                未引用扫描逐篇 Markdown 检查引用，重复扫描按 SHA-256 比对字节；两者都是只读，不删除文件。
                附件元数据笔记可在文件树右键附件 →「生成附件元数据笔记」。
            </div>
            <div class="syfe-attm__section">最大的 20 个附件</div>
            <div class="syfe-attm__list" id="syfe-attm-list"></div>
        </div>`,
        width: "760px",
        height: "620px",
    });

    const dirEl = dialog.element.querySelector("#syfe-attm-dir") as HTMLElement;
    const statsEl = dialog.element.querySelector("#syfe-attm-stats") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-attm-list") as HTMLElement;
    const refreshBtn = dialog.element.querySelector("#syfe-attm-refresh") as HTMLButtonElement;

    const renderDir = () => {
        dirEl.textContent = "/data/" + assetsDirRelative();
        dirEl.title = "本插件上传资源时使用的目录；思源原生粘贴/拖入仍按思源设置";
    };

    let loading = false;
    const refresh = async () => {
        if (loading) return;
        loading = true;
        refreshBtn.disabled = true;
        statsEl.textContent = "正在统计…";
        try {
            const [count, dupGroups] = await Promise.all([countAssets(), countDuplicateGroups()]);
            const cached = sizeCache && Date.now() - sizeCache.at < SIZE_CACHE_MS;
            const size = cached ? sizeCache!.data : walkSizes();
            if (!cached) sizeCache = {at: Date.now(), data: size};

            statsEl.innerHTML = "";
            const chip = (text: string) => {
                const el = document.createElement("span");
                el.className = "syfe-attm__stat";
                el.textContent = text;
                return el;
            };
            statsEl.append(chip(`附件 ${count} 个`));
            statsEl.append(chip(size.files ? `占用 ${formatSize(size.total)}` : "体积需桌面端统计"));
            statsEl.append(chip(dupGroups ? `重复组 ${dupGroups} 组（体积见重复扫描）` : "未发现重复附件"));

            listEl.innerHTML = "";
            if (!size.top.length) {
                listEl.innerHTML = `<div class="syfe-attm__empty">${count ? "体积统计需要思源桌面端（Node 集成）" : "assets 表里还没有附件"}</div>`;
                return;
            }
            for (const row of size.top) {
                const item = document.createElement("div");
                item.className = "syfe-attm__item";
                item.title = row.path;
                const name = document.createElement("span");
                name.className = "syfe-attm__name";
                name.textContent = baseName(row.path);
                const path = document.createElement("span");
                path.className = "syfe-attm__assetpath";
                path.textContent = row.path;
                const badge = document.createElement("span");
                badge.className = "syfe-attm__badge";
                badge.textContent = formatSize(row.size);
                const open = document.createElement("button");
                open.className = "b3-button b3-button--text";
                open.textContent = "打开";
                open.addEventListener("click", () => {
                    openFileTab(plugin as any, row.path);
                    dialog.destroy();
                });
                item.append(name, path, badge, open);
                listEl.appendChild(item);
            }
        } catch (e) {
            statsEl.textContent = `统计失败：${e instanceof Error ? e.message : String(e)}`;
        } finally {
            refreshBtn.disabled = false;
            loading = false;
        }
    };

    dialog.element.querySelector("#syfe-attm-setdir")?.addEventListener("click", async () => {
        const current = getAttachmentAssetsDirPath();
        const answer = window.prompt(
            "附件保存目录（data 下相对路径，例如 custom-assets 或 assets/notes；留空恢复 assets）",
            current.replace(/^\/+|\/+$/g, ""),
        );
        if (answer === null) return;
        try {
            const saved = await setAttachmentDir(plugin, answer);
            sizeCache = null;
            showMessage(saved ? `附件保存目录：${saved}` : "已恢复默认 assets 目录", 3000, "info");
            renderDir();
            void refresh();
        } catch (e) {
            showMessage(`保存失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
        }
    });
    dialog.element.querySelector("#syfe-attm-import")?.addEventListener("click", () => {
        dialog.destroy();
        openAttachmentImportDialog(plugin as any);
    });
    dialog.element.querySelector("#syfe-attm-unused")?.addEventListener("click", () => {
        dialog.destroy();
        openUnusedAttachmentsDialog(plugin as any);
    });
    dialog.element.querySelector("#syfe-attm-duplicate")?.addEventListener("click", () => {
        dialog.destroy();
        openDuplicateAttachmentsDialog(plugin as any);
    });
    refreshBtn.addEventListener("click", () => {
        sizeCache = null;
        void refresh();
    });

    renderDir();
    void refresh();
    markDialogHost(dialog, "attachmentManager", "附件管理");
    decorateDialogHost(plugin, dialog, {title: "附件管理", factoryId: "attachmentManager"});
    return dialog;
}
