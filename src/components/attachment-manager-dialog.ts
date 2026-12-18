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
import {
    describeAttachmentLocation,
    getAttachmentAssetsDirPath,
    getAttachmentLocationSettings,
    renderAttachmentTemplate,
    resolveAttachmentFolder,
    saveAttachmentLocationSettings,
    setAttachmentDir,
    type AttachmentFolderRule,
} from "../utils/attachment-location";
import {organizeActiveMarkdown} from "../utils/attachment-organize-runner";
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
                <button class="b3-button b3-button--text" id="syfe-attm-setdir">修改基础目录…</button>
            </div>
            <div class="syfe-attm__dir syfe-attm__rulesummary">
                <span class="syfe-attm__label">生效规则</span>
                <span class="syfe-attm__path" id="syfe-attm-rulesum">—</span>
            </div>
            <div class="syfe-attm__stats" id="syfe-attm-stats">正在统计…</div>
            <div class="syfe-attm__actions">
                <button class="b3-button b3-button--outline" id="syfe-attm-import">导入附件…</button>
                <button class="b3-button b3-button--outline" id="syfe-attm-unused">扫描未引用附件…</button>
                <button class="b3-button b3-button--outline" id="syfe-attm-duplicate">扫描重复附件…</button>
                <button class="b3-button b3-button--text" id="syfe-attm-refresh">刷新统计</button>
            </div>
            <div class="syfe-attm__section">路径模板与文件夹规则</div>
            <div class="syfe-attm__rulesbox">
                <label class="syfe-attm__rulefield"><span>全局路径模板</span>
                    <input class="b3-text-field" id="syfe-attm-rules-template" placeholder="留空沿用基础保存目录；例：./assets/{{noteFileName}}/{{date:YYYY-MM}}">
                </label>
                <label class="syfe-attm__rulefield"><span>收集附件模板</span>
                    <input class="b3-text-field" id="syfe-attm-rules-collected" placeholder="留空沿用全局模板；例：./{{noteFileName}}.assets">
                </label>
                <label class="syfe-attm__rulefield"><span>整理时文件命名模板</span>
                    <input class="b3-text-field" id="syfe-attm-rules-name" placeholder="留空保持原名；例：{{attachmentFileName}}-{{date:YYYYMMDD}}{{attachmentFileExtension}}">
                </label>
                <label class="syfe-attm__check"><input type="checkbox" id="syfe-attm-rules-dedup"> 目标已有字节相同的附件时合并（删除重复文件并复用已有附件）</label>
                <div class="syfe-attm__hint">可用变量：{{noteFileName}}、{{noteFolderPath}}、{{noteFolderName}}、{{attachmentFileName}}、{{attachmentFileExtension}}、{{originalAttachmentFileName}}、{{date:YYYY-MM-DD}}、{{time:HH-mm}}、{{sequenceNumber}}、{{random}}、{{uuid}}、{{frontmatter:key}}。模板以 ./ 开头表示相对笔记所在目录，否则相对 data 根。</div>
                <div class="syfe-attm__ruleshead"><span>文件夹规则（按最长前缀匹配，子文件夹生效）</span><button class="b3-button b3-button--text" id="syfe-attm-rule-add">＋ 添加规则</button></div>
                <div class="syfe-attm__ruleslist" id="syfe-attm-rules-list"></div>
                <div class="syfe-attm__preview" id="syfe-attm-rules-preview"></div>
                <div class="syfe-attm__ruleactions">
                    <button class="b3-button b3-button--outline" id="syfe-attm-rules-save">保存路径规则</button>
                    <button class="b3-button b3-button--outline" id="syfe-attm-organize" title="按当前路径规则移动当前打开的本地 Markdown 文档附件并重写链接（不处理思源原生 .sy 文档）">整理当前 Markdown 附件</button>
                </div>
            </div>
            <div class="syfe-attm__hint">
                未引用扫描逐篇 Markdown 检查引用，重复扫描按 SHA-256 比对字节；两者都是只读，不删除文件。
                附件元数据笔记可在文件树右键附件 →「生成附件元数据笔记」。
            </div>
            <div class="syfe-attm__section">最大的 20 个附件</div>
            <div class="syfe-attm__list" id="syfe-attm-list"></div>
        </div>`,
        width: "800px",
        height: "760px",
    });

    const dirEl = dialog.element.querySelector("#syfe-attm-dir") as HTMLElement;
    const rulesumEl = dialog.element.querySelector("#syfe-attm-rulesum") as HTMLElement;
    const statsEl = dialog.element.querySelector("#syfe-attm-stats") as HTMLElement;
    const listEl = dialog.element.querySelector("#syfe-attm-list") as HTMLElement;
    const refreshBtn = dialog.element.querySelector("#syfe-attm-refresh") as HTMLButtonElement;
    const tplInput = dialog.element.querySelector("#syfe-attm-rules-template") as HTMLInputElement;
    const collectedInput = dialog.element.querySelector("#syfe-attm-rules-collected") as HTMLInputElement;
    const nameInput = dialog.element.querySelector("#syfe-attm-rules-name") as HTMLInputElement;
    const dedupInput = dialog.element.querySelector("#syfe-attm-rules-dedup") as HTMLInputElement;
    const rulesListEl = dialog.element.querySelector("#syfe-attm-rules-list") as HTMLElement;
    const previewEl = dialog.element.querySelector("#syfe-attm-rules-preview") as HTMLElement;
    const ruleAddBtn = dialog.element.querySelector("#syfe-attm-rule-add") as HTMLButtonElement;
    const rulesSaveBtn = dialog.element.querySelector("#syfe-attm-rules-save") as HTMLButtonElement;
    const organizeBtn = dialog.element.querySelector("#syfe-attm-organize") as HTMLButtonElement;
    let rulesDirty = false;

    const collectRuleRows = (): AttachmentFolderRule[] => {
        const rows: AttachmentFolderRule[] = [];
        for (const row of Array.from(rulesListEl.querySelectorAll(".syfe-attm__rulerow"))) {
            const folder = row.querySelector(".syfe-attm__rule-folder") as HTMLInputElement | null;
            const tpl = row.querySelector(".syfe-attm__rule-template") as HTMLInputElement | null;
            const folderPath = String(folder?.value || "").trim();
            const template = String(tpl?.value || "").trim();
            if (folderPath || template) rows.push({folderPath, template});
        }
        return rows;
    };

    const updateRulesPreview = () => {
        try {
            const base = getAttachmentLocationSettings();
            const settings = {
                ...base,
                template: tplInput.value.trim(),
                collectedTemplate: collectedInput.value.trim(),
                collectedNameTemplate: nameInput.value.trim(),
                folderRules: collectRuleRows(),
            };
            const ctx = {notePath: "notes/demo.md", fileName: "photo.png", now: Date.now(), sequenceNumber: Math.max(1, base.sequence)};
            const normal = resolveAttachmentFolder(ctx, {settings, collected: false});
            const collected = resolveAttachmentFolder(ctx, {settings, collected: true});
            let text = `示例 notes/demo.md + photo.png → /data/${normal.dataFolder || normal.folder}/photo.png`;
            if (normal.matchedRule) text += `（命中文件夹规则：${normal.matchedRule.folderPath}）`;
            if ((collected.dataFolder || collected.folder) !== (normal.dataFolder || normal.folder)) {
                text += `；收集模式 → /data/${collected.dataFolder || collected.folder}/`;
            }
            if (settings.collectedNameTemplate) {
                const renderedName = renderAttachmentTemplate(settings.collectedNameTemplate, ctx);
                text += `；整理命名 → ${renderedName || "photo.png"}`;
            }
            previewEl.textContent = text;
            rulesumEl.textContent = describeAttachmentLocation() + (rulesDirty ? "（有未保存修改）" : "");
        } catch (e) {
            previewEl.textContent = `预览失败：${e instanceof Error ? e.message : String(e)}`;
        }
    };

    const addRuleRow = (rule: Partial<AttachmentFolderRule> = {}) => {
        const row = document.createElement("div");
        row.className = "syfe-attm__rulerow";
        const folder = document.createElement("input");
        folder.className = "b3-text-field syfe-attm__rule-folder";
        folder.placeholder = "笔记文件夹：notes/projects";
        folder.value = rule.folderPath || "";
        const tpl = document.createElement("input");
        tpl.className = "b3-text-field syfe-attm__rule-template";
        tpl.placeholder = "模板：./assets/{{noteFileName}}";
        tpl.value = rule.template || "./assets/{{noteFileName}}";
        const remove = document.createElement("button");
        remove.className = "b3-button b3-button--text syfe-attm__rule-remove";
        remove.textContent = "删除";
        remove.title = "删除此文件夹规则";
        remove.addEventListener("click", () => {
            row.remove();
            rulesDirty = true;
            updateRulesPreview();
        });
        for (const input of [folder, tpl]) {
            input.addEventListener("input", () => {
                rulesDirty = true;
                updateRulesPreview();
            });
        }
        row.append(folder, tpl, remove);
        rulesListEl.appendChild(row);
    };

    const loadRulesUi = (s = getAttachmentLocationSettings()) => {
        tplInput.value = s.template;
        collectedInput.value = s.collectedTemplate;
        nameInput.value = s.collectedNameTemplate;
        dedupInput.checked = !!s.deduplicateIdentical;
        rulesListEl.innerHTML = "";
        for (const rule of s.folderRules) addRuleRow(rule);
        rulesDirty = false;
        updateRulesPreview();
    };

    const renderDir = () => {
        dirEl.textContent = "/data/" + assetsDirRelative();
        dirEl.title = "基础保存目录；配置了路径模板/文件夹规则后，上传与整理按规则解析";
        rulesumEl.textContent = describeAttachmentLocation() + (rulesDirty ? "（有未保存修改）" : "");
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

    for (const input of [tplInput, collectedInput, nameInput, dedupInput]) {
        input.addEventListener("input", () => {
            rulesDirty = true;
            updateRulesPreview();
        });
        input.addEventListener("change", () => {
            rulesDirty = true;
            updateRulesPreview();
        });
    }
    ruleAddBtn.addEventListener("click", () => {
        addRuleRow();
        rulesDirty = true;
        updateRulesPreview();
    });
    rulesSaveBtn.addEventListener("click", async () => {
        const rows = collectRuleRows();
        const incomplete = rows.find(r => !r.folderPath || !r.template);
        if (incomplete) {
            showMessage("文件夹规则的「文件夹」与「模板」都不能为空", 4000, "error");
            return;
        }
        rulesSaveBtn.disabled = true;
        try {
            const saved = await saveAttachmentLocationSettings(plugin, {
                template: tplInput.value.trim(),
                collectedTemplate: collectedInput.value.trim(),
                collectedNameTemplate: nameInput.value.trim(),
                deduplicateIdentical: dedupInput.checked,
                folderRules: rows,
            });
            loadRulesUi(saved);
            renderDir();
            showMessage(saved.template || saved.folderRules.length ? `已保存附件路径规则：${describeAttachmentLocation()}` : "已保存附件路径规则（当前使用基础保存目录）", 3500, "info");
        } catch (e) {
            showMessage(`保存路径规则失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
        } finally {
            rulesSaveBtn.disabled = false;
        }
    });
    organizeBtn.addEventListener("click", async () => {
        const dry = await organizeActiveMarkdown(plugin, {dryRun: true});
        if (!dry.result) {
            showMessage(dry.message, 4000, "info");
            return;
        }
        if (!dry.result.moved && !dry.result.changed && !dry.result.skipped && !dry.result.unresolved) {
            showMessage(dry.message, 3500, "info");
            return;
        }
        const lines = dry.result.items
            .filter(i => i.from && i.to)
            .slice(0, 8)
            .map(i => `${baseName(i.from)} → ${i.to}`);
        if (dry.result.unresolved) lines.push(`另有 ${dry.result.unresolved} 个引用未能解析为本地附件`);
        if (!dry.result.moved && !dry.result.changed) {
            showMessage(dry.message, 3500, "info");
            return;
        }
        if (!window.confirm(`按当前路径规则整理当前 Markdown 文档附件：\n${dry.message}\n\n${lines.join("\n")}\n\n将移动文件并重写当前文档内的链接，继续？`)) return;
        organizeBtn.disabled = true;
        try {
            const done = await organizeActiveMarkdown(plugin, {dryRun: false});
            showMessage(done.ok ? `已整理当前 Markdown 附件：${done.message}` : `整理未完全成功：${done.message}`, 5000, done.ok ? "info" : "error");
            sizeCache = null;
            renderDir();
            void refresh();
        } catch (e) {
            showMessage(`整理失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
        } finally {
            organizeBtn.disabled = false;
        }
    });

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
            showMessage(saved ? `附件基础保存目录：${saved}` : "已恢复默认 assets 基础目录", 3000, "info");
            loadRulesUi();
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

    loadRulesUi();
    renderDir();
    void refresh();
    markDialogHost(dialog, "attachmentManager", "附件管理");
    decorateDialogHost(plugin, dialog, {title: "附件管理", factoryId: "attachmentManager"});
    return dialog;
}
