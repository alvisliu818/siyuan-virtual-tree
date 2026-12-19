// 标题工具对话框（Obsidian heading-tools 的思源移植）。
// 三个页签：拆分当前笔记 / 合并笔记 / 展开标题链接。
import {Dialog, showMessage} from "siyuan";
import {readDir, readTextFile, writeFile, mkdir} from "../api/file";
import {basename, dirname, joinPath, normalizePath} from "../utils/path";
import {showOpenDialog} from "../utils/open-dialog";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {deleteToTrash} from "../utils/trash";
import {
    DEFAULT_MERGE_OPTIONS,
    DEFAULT_SPLIT_OPTIONS,
    buildSplitChildContent,
    buildSplitIndexContent,
    cleanInheritedFrontmatter,
    expandHeadingLinks,
    extractSection,
    mergeFolderTree,
    mergeNotesByFile,
    mergeNotesByHeading,
    sanitizeFilename,
    sourceDisplayName,
    splitFrontmatter,
    splitMarkdownByHeadings,
    type MergeFolderNode,
    type MergeOptions,
    type MergeSource,
    type SplitOptions,
} from "../utils/heading-tools";

type TabKey = "split" | "merge" | "expand";

const HEADING_SETTINGS_KEY = "heading-tools.json";

/** 与 Obsidian heading-tools 设置页对齐的持久化默认值（拆分/合并共 12 项）。 */
export interface HeadingToolsSettings {
    splitLevel: number;
    splitAction: "index" | "keep";
    splitFolder: string;
    splitKeep: boolean;
    splitNormalize: boolean;
    splitInherit: boolean;
    splitPrefix: boolean;
    mergeMode: "files" | "heading" | "folder";
    mergeLevel: number;
    mergeOutputFolder: string;
    mergeTitle: boolean;
    mergeSource: boolean;
    mergeDemote: boolean;
    mergeTrash: boolean;
}

export const DEFAULT_HEADING_SETTINGS: HeadingToolsSettings = {
    splitLevel: 2,
    splitAction: "index",
    splitFolder: "",
    splitKeep: true,
    splitNormalize: true,
    splitInherit: true,
    splitPrefix: true,
    mergeMode: "files",
    mergeLevel: 1,
    mergeOutputFolder: "",
    mergeTitle: true,
    mergeSource: true,
    mergeDemote: true,
    mergeTrash: false,
};

function clampHeadingLevel(v: any, fallback: number): number {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 1 && n <= 6 ? n : fallback;
}

export async function loadHeadingToolsSettings(plugin: any): Promise<HeadingToolsSettings> {
    try {
        const raw = await plugin?.loadData?.(HEADING_SETTINGS_KEY);
        const src = typeof raw === "string" ? (raw.trim() ? JSON.parse(raw) : {}) : (raw || {});
        const d = DEFAULT_HEADING_SETTINGS;
        return {
            splitLevel: clampHeadingLevel(src.splitLevel, d.splitLevel),
            splitAction: src.splitAction === "keep" ? "keep" : "index",
            splitFolder: String(src.splitFolder || "").trim(),
            splitKeep: typeof src.splitKeep === "boolean" ? src.splitKeep : d.splitKeep,
            splitNormalize: typeof src.splitNormalize === "boolean" ? src.splitNormalize : d.splitNormalize,
            splitInherit: typeof src.splitInherit === "boolean" ? src.splitInherit : d.splitInherit,
            splitPrefix: typeof src.splitPrefix === "boolean" ? src.splitPrefix : d.splitPrefix,
            mergeMode: src.mergeMode === "heading" || src.mergeMode === "folder" ? src.mergeMode : "files",
            mergeLevel: clampHeadingLevel(src.mergeLevel, d.mergeLevel),
            mergeOutputFolder: String(src.mergeOutputFolder || "").trim(),
            mergeTitle: typeof src.mergeTitle === "boolean" ? src.mergeTitle : d.mergeTitle,
            mergeSource: typeof src.mergeSource === "boolean" ? src.mergeSource : d.mergeSource,
            mergeDemote: typeof src.mergeDemote === "boolean" ? src.mergeDemote : d.mergeDemote,
            mergeTrash: typeof src.mergeTrash === "boolean" ? src.mergeTrash : d.mergeTrash,
        };
    } catch {
        return {...DEFAULT_HEADING_SETTINGS};
    }
}

async function saveHeadingToolsSettings(plugin: any, settings: HeadingToolsSettings): Promise<void> {
    try {
        await plugin?.saveData?.(HEADING_SETTINGS_KEY, JSON.stringify(settings));
    } catch (e) {
        console.warn("[syfe-heading-tools] 保存设置失败:", e);
    }
}

/** 去掉标题行与 HTML 注释后仍有正文，才算有「前言」需要单独成篇（同上游 hasIntroText）。 */
function hasIntroText(intro: string): boolean {
    return intro
        .split(/\r?\n/)
        .filter(line => !/^#{1,6}\s+/.test(line))
        .join("\n")
        .replace(/<!--[\s\S]*?-->/g, "")
        .trim().length > 0;
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function uniqueName(base: string, taken: Set<string>): string {
    let name = `${base}.md`;
    let n = 2;
    while (taken.has(name.toLowerCase())) {
        name = `${base}-${n}.md`;
        n++;
    }
    taken.add(name.toLowerCase());
    return name;
}

async function listDirNames(dir: string): Promise<Set<string>> {
    try {
        const entries = await readDir(dir);
        return new Set(entries.map(e => e.name.toLowerCase()));
    } catch {
        try {
            await mkdir(dir);
        } catch {
            // 已存在或后端不支持时交给 writeFile 报错
        }
        return new Set();
    }
}

async function readSources(paths: string[]): Promise<MergeSource[]> {
    const out: MergeSource[] = [];
    for (const raw of paths) {
        const path = normalizePath(raw.trim());
        if (!path) continue;
        try {
            const content = await readTextFile(path);
            out.push({path, name: sourceDisplayName(path), content});
        } catch (e) {
            throw new Error(`读取 ${raw} 失败：${(e as Error)?.message || e}`);
        }
    }
    return out;
}

async function collectFolderTree(dir: string, depth = 0): Promise<MergeFolderNode> {
    const root = normalizePath(dir);
    const node: MergeFolderNode = {name: basename(root), files: [], children: []};
    if (depth > 8) return node;
    let entries: any[] = [];
    try {
        entries = await readDir(root);
    } catch {
        return node;
    }
    const sorted = entries.slice().sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-CN"));
    for (const entry of sorted) {
        if (!entry?.name || entry.name.startsWith(".")) continue;
        const full = joinPath(root, entry.name);
        if (entry.isDir) {
            node.children.push(await collectFolderTree(full, depth + 1));
        } else if (/\.md$/i.test(entry.name)) {
            try {
                const content = await readTextFile(full);
                node.files.push({name: entry.name.replace(/\.md$/i, ""), content});
            } catch {
                // 单个文件读失败跳过
            }
        }
    }
    return node;
}

export function openHeadingToolsDialog(plugin: any, initialTab: TabKey = "split"): void {
    const visible = getVisibleMarkdownContent(plugin);
    const initialPath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";

    const dialog = new Dialog({
        title: "标题工具（拆分 / 合并 / 展开链接）",
        width: "820px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-headingtools">
            <div class="syfe-headingtools__tabs">
                <button class="b3-button b3-button--outline" data-tab="split">拆分笔记</button>
                <button class="b3-button b3-button--outline" data-tab="merge">合并笔记</button>
                <button class="b3-button b3-button--outline" data-tab="expand">展开标题链接</button>
            </div>

            <div class="syfe-headingtools__panel" data-panel="split">
                <div class="syfe-headingtools__hint">按指定级别的标题把当前笔记拆成多篇子笔记；子标题自动相对上移、可继承 frontmatter，原笔记可改成拆分索引。</div>
                <label class="syfe-headingtools__row"><span>源文件</span>
                    <input class="b3-text-field fn__flex-1" data-role="split-path" value="${esc(initialPath)}" placeholder="Markdown 文件路径" />
                    <button class="b3-button b3-button--outline" data-act="split-pick">选择…</button>
                </label>
                <div class="syfe-headingtools__grid">
                    <label class="syfe-headingtools__field"><span>拆分级别</span><select class="b3-select" data-role="split-level">
                        ${[1,2,3,4,5,6].map(n => `<option value="${n}" ${n === 2 ? "selected" : ""}>H${n}</option>`).join("")}
                    </select></label>
                    <label class="syfe-headingtools__field"><span>原笔记处理</span><select class="b3-select" data-role="split-action">
                        <option value="index">改为拆分索引</option>
                        <option value="keep">保持原样并另存索引</option>
                    </select></label>
                    <label class="syfe-headingtools__field"><span>输出目录（留空 = 源文件所在目录）</span><input class="b3-text-field" data-role="split-folder" placeholder="可选"></label>
                </div>
                <div class="syfe-headingtools__checks">
                    <label><input type="checkbox" data-role="split-keep" checked> 子笔记保留标题行</label>
                    <label><input type="checkbox" data-role="split-normalize" checked> 统一为 H1 并上移子标题</label>
                    <label><input type="checkbox" data-role="split-inherit" checked> 继承 frontmatter</label>
                    <label><input type="checkbox" data-role="split-prefix" checked> 文件名加 01- 序号</label>
                </div>
                <div class="syfe-headingtools__actions">
                    <button class="b3-button" data-act="split-run">开始拆分</button>
                    <span class="syfe-headingtools__status" data-role="split-status"></span>
                </div>
            </div>

            <div class="syfe-headingtools__panel" data-panel="merge" hidden>
                <div class="syfe-headingtools__hint" data-role="merge-hint">把多篇笔记或一个文件夹按文件名合并成一篇，自动生成 merged-from / merged-at 来源信息。</div>
                <div class="syfe-headingtools__grid">
                    <label class="syfe-headingtools__field"><span>合并方式</span><select class="b3-select" data-role="merge-mode">
                        <option value="files">文件列表</option>
                        <option value="heading">按同名标题合并</option>
                        <option value="folder">整个文件夹</option>
                    </select></label>
                    <label class="syfe-headingtools__field"><span>标题级别</span><select class="b3-select" data-role="merge-level">
                        ${[1,2,3,4,5,6].map(n => `<option value="${n}" ${n === 1 ? "selected" : ""}>H${n}</option>`).join("")}
                    </select></label>
                    <label class="syfe-headingtools__field"><span>输出文件</span><input class="b3-text-field" data-role="merge-output" placeholder="合并结果 .md 路径"></label>
                    <label class="syfe-headingtools__field"><span>默认输出目录（留空 = 源文件同目录）</span><input class="b3-text-field" data-role="merge-folder-out" placeholder="可选"></label>
                </div>
                <div data-role="merge-files-wrap">
                    <div class="syfe-headingtools__label">源文件（每行一个路径，按顺序合并）</div>
                    <textarea class="b3-text-field syfe-headingtools__textarea" data-role="merge-files" placeholder="${esc(initialPath || "a.md\nb.md")}"></textarea>
                    <div class="syfe-headingtools__subactions">
                        <button class="b3-button b3-button--outline" data-act="merge-add-current">加入当前笔记</button>
                        <button class="b3-button b3-button--outline" data-act="merge-pick-file">选择文件…</button>
                    </div>
                </div>
                <div data-role="merge-folder-wrap" hidden>
                    <label class="syfe-headingtools__row"><span>文件夹</span>
                        <input class="b3-text-field fn__flex-1" data-role="merge-folder" placeholder="文件夹路径（含子目录）" />
                        <button class="b3-button b3-button--outline" data-act="merge-pick-folder">选择…</button>
                    </label>
                </div>
                <div class="syfe-headingtools__checks">
                    <label><input type="checkbox" data-role="merge-title" checked> 用文件名作标题</label>
                    <label><input type="checkbox" data-role="merge-source" checked> 附来源链接</label>
                    <label><input type="checkbox" data-role="merge-demote" checked> 降级源笔记内标题</label>
                    <label><input type="checkbox" data-role="merge-trash"> 合并后把源文件移入回收站</label>
                </div>
                <div class="syfe-headingtools__actions">
                    <button class="b3-button" data-act="merge-run">开始合并</button>
                    <span class="syfe-headingtools__status" data-role="merge-status"></span>
                </div>
            </div>

            <div class="syfe-headingtools__panel" data-panel="expand" hidden>
                <div class="syfe-headingtools__hint">把独占一行的 <code>[[笔记#标题]]</code> / <code>![[笔记#标题]]</code> 展开成目标章节正文；目标文件按源笔记同目录解析。</div>
                <label class="syfe-headingtools__row"><span>源文件</span>
                    <input class="b3-text-field fn__flex-1" data-role="expand-path" value="${esc(initialPath)}" placeholder="Markdown 文件路径" />
                    <button class="b3-button b3-button--outline" data-act="expand-pick">选择…</button>
                </label>
                <label class="syfe-headingtools__row"><span>输出文件（留空 = 写回源文件）</span>
                    <input class="b3-text-field fn__flex-1" data-role="expand-output" placeholder="可选">
                </label>
                <div class="syfe-headingtools__actions">
                    <button class="b3-button b3-button--outline" data-act="expand-preview">预览</button>
                    <button class="b3-button" data-act="expand-run">展开并保存</button>
                    <span class="syfe-headingtools__status" data-role="expand-status"></span>
                </div>
                <textarea class="b3-text-field syfe-headingtools__textarea syfe-headingtools__preview" data-role="expand-preview" readonly></textarea>
            </div>
        </div>`,
    });

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const tabButtons = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-tab]"));
    const panels = Array.from(root.querySelectorAll<HTMLElement>("[data-panel]"));
    let activeTab: TabKey = "split";
    const setTab = (tab: TabKey) => {
        activeTab = tab;
        tabButtons.forEach(btn => btn.classList.toggle("syfe-headingtools__tab--active", btn.dataset.tab === tab));
        panels.forEach(panel => {
            panel.hidden = panel.dataset.panel !== tab;
        });
    };
    tabButtons.forEach(btn => btn.addEventListener("click", () => setTab(btn.dataset.tab as TabKey)));
    setTab(initialTab);

    // ---------- 拆分 ----------
    const splitPathEl = q<HTMLInputElement>('[data-role="split-path"]');
    const splitFolderEl = q<HTMLInputElement>('[data-role="split-folder"]');
    const splitStatusEl = q<HTMLElement>('[data-role="split-status"]');
    q<HTMLButtonElement>('[data-act="split-pick"]').addEventListener("click", async () => {
        const picked = await showOpenDialog({
            properties: ["openFile"],
            filters: [{name: "Markdown", extensions: ["md", "markdown"]}],
            defaultPath: splitPathEl.value || undefined,
        });
        if (picked) splitPathEl.value = normalizePath(picked);
    });
    q<HTMLButtonElement>('[data-act="split-run"]').addEventListener("click", async () => {
        const sourcePath = normalizePath(splitPathEl.value.trim());
        if (!sourcePath) {
            showMessage("先填写源文件路径", 3000, "info");
            return;
        }
        splitStatusEl.textContent = "读取中…";
        try {
            const text = await readTextFile(sourcePath);
            const level = Number(q<HTMLSelectElement>('[data-role="split-level"]').value) || 2;
            const options: SplitOptions = {
                ...DEFAULT_SPLIT_OPTIONS,
                level,
                keepHeading: q<HTMLInputElement>('[data-role="split-keep"]').checked,
                normalizeHeadingLevel: q<HTMLInputElement>('[data-role="split-normalize"]').checked,
                inheritFrontmatter: q<HTMLInputElement>('[data-role="split-inherit"]').checked,
                prefixWithIndex: q<HTMLInputElement>('[data-role="split-prefix"]').checked,
            };
            const result = splitMarkdownByHeadings(text, level);
            if (!result.sections.length) {
                splitStatusEl.textContent = `没有找到 H${level} 标题`;
                showMessage(`当前笔记没有 H${level} 标题可拆分`, 3500, "info");
                return;
            }
            const outDir = normalizePath(splitFolderEl.value.trim() || dirname(sourcePath));
            const taken = await listDirNames(outDir);
            const sourceName = sourceDisplayName(sourcePath);
            const sourceBase = basename(sourcePath).replace(/\.md$/i, "");
            const sourceFm = splitFrontmatter(text).raw;
            const links: Array<{heading: string; link: string}> = [];
            for (let i = 0; i < result.sections.length; i++) {
                const section = result.sections[i];
                const rawBase = sanitizeFilename(section.heading) || "未命名";
                const base = options.prefixWithIndex ? `${String(i + 1).padStart(2, "0")}-${rawBase}` : rawBase;
                const fileName = uniqueName(base, taken);
                const filePath = joinPath(outDir, fileName);
                const child = buildSplitChildContent(section, {
                    ...options,
                    sourceName,
                    sourceFrontmatter: sourceFm,
                });
                await writeFile(filePath, child);
                links.push({heading: section.heading, link: filePath.replace(/\.md$/i, "")});
            }
            // 第一个目标标题之前若有正文（去掉标题行/注释后仍非空），按上游行为单独生成「前言」笔记并排在索引最前。
            if (result.intro.trim() && hasIntroText(result.intro)) {
                const introBase = `${options.prefixWithIndex ? "00-" : ""}前言`;
                const introPath = joinPath(outDir, uniqueName(introBase, taken));
                const introContent = [
                    options.inheritFrontmatter ? cleanInheritedFrontmatter(sourceFm, sourceName) : "",
                    result.intro.trim(),
                    `> 来源：[[${sourceName}]]`,
                ].filter(Boolean).join("\n\n");
                await writeFile(introPath, `${introContent}\n`);
                links.unshift({heading: "前言", link: introPath.replace(/\.md$/i, "")});
            }
            const action = q<HTMLSelectElement>('[data-role="split-action"]').value;
            const indexContent = buildSplitIndexContent(text, links, sourceName);
            let indexPath = sourcePath;
            if (action === "index") {
                await writeFile(sourcePath, indexContent);
            } else {
                indexPath = joinPath(outDir, uniqueName(`${sourceBase} 索引`, taken));
                await writeFile(indexPath, indexContent);
            }
            plugin.refreshFileTrees?.();
            await saveHeadingToolsSettings(plugin, {
                ...DEFAULT_HEADING_SETTINGS,
                splitLevel: level,
                splitAction: action === "keep" ? "keep" : "index",
                splitFolder: splitFolderEl.value.trim(),
                splitKeep: options.keepHeading,
                splitNormalize: options.normalizeHeadingLevel,
                splitInherit: options.inheritFrontmatter,
                splitPrefix: options.prefixWithIndex,
                mergeMode: mergeModeEl.value as HeadingToolsSettings["mergeMode"],
                mergeLevel: Number(q<HTMLSelectElement>('[data-role="merge-level"]').value) || 1,
                mergeOutputFolder: q<HTMLInputElement>('[data-role="merge-folder-out"]').value.trim(),
                mergeTitle: q<HTMLInputElement>('[data-role="merge-title"]').checked,
                mergeSource: q<HTMLInputElement>('[data-role="merge-source"]').checked,
                mergeDemote: q<HTMLInputElement>('[data-role="merge-demote"]').checked,
                mergeTrash: q<HTMLInputElement>('[data-role="merge-trash"]').checked,
            });
            splitStatusEl.textContent = `已生成 ${links.length} 篇子笔记 → ${outDir}` + (action === "index" ? "，原笔记已改为索引" : `，索引已另存为 ${basename(indexPath)}`);
            showMessage(`拆分完成：生成 ${links.length} 篇子笔记${action === "index" ? "，原笔记已改为索引" : "，已生成独立索引"}`, 4000, "info");
        } catch (e) {
            splitStatusEl.textContent = `拆分失败：${(e as Error)?.message || e}`;
            showMessage(splitStatusEl.textContent, 5000, "error");
        }
    });

    // ---------- 合并 ----------
    const mergeModeEl = q<HTMLSelectElement>('[data-role="merge-mode"]');
    const mergeFilesWrap = q<HTMLElement>('[data-role="merge-files-wrap"]');
    const mergeFolderWrap = q<HTMLElement>('[data-role="merge-folder-wrap"]');
    const mergeFilesEl = q<HTMLTextAreaElement>('[data-role="merge-files"]');
    const mergeFolderEl = q<HTMLInputElement>('[data-role="merge-folder"]');
    const mergeOutputEl = q<HTMLInputElement>('[data-role="merge-output"]');
    const mergeStatusEl = q<HTMLElement>('[data-role="merge-status"]');
    if (initialPath) {
        mergeFilesEl.value = initialPath;
        mergeOutputEl.placeholder = joinPath(dirname(initialPath), `merged-${Date.now().toString(36)}.md`);
    }
    const mergeHintEl = q<HTMLElement>('[data-role="merge-hint"]');
    const refreshMergeMode = () => {
        const isFolder = mergeModeEl.value === "folder";
        mergeFilesWrap.hidden = isFolder;
        mergeFolderWrap.hidden = !isFolder;
        if (mergeHintEl) {
            mergeHintEl.textContent = mergeModeEl.value === "heading"
                ? "把多篇笔记里同名标题下的内容合并到同一个标题下，按来源顺序拼接；前言部分汇总为「前言」。"
                : "把多篇笔记或一个文件夹按文件名合并成一篇，自动生成 merged-from / merged-at 来源信息。";
        }
    };
    mergeModeEl.addEventListener("change", refreshMergeMode);
    refreshMergeMode();
    q<HTMLButtonElement>('[data-act="merge-add-current"]').addEventListener("click", () => {
        const cur = getVisibleMarkdownContent(plugin)?.path;
        if (!cur) {
            showMessage("当前没有可见 Markdown 页签", 3000, "info");
            return;
        }
        const lines = mergeFilesEl.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (!lines.includes(cur)) lines.push(cur);
        mergeFilesEl.value = lines.join("\n");
    });
    q<HTMLButtonElement>('[data-act="merge-pick-file"]').addEventListener("click", async () => {
        const picked = await showOpenDialog({
            properties: ["openFile"],
            filters: [{name: "Markdown", extensions: ["md", "markdown"]}],
            defaultPath: mergeFilesEl.value.split(/\r?\n/)[0]?.trim() || undefined,
        });
        if (!picked) return;
        const lines = mergeFilesEl.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        lines.push(normalizePath(picked));
        mergeFilesEl.value = lines.join("\n");
    });
    q<HTMLButtonElement>('[data-act="merge-pick-folder"]').addEventListener("click", async () => {
        const picked = await showOpenDialog({properties: ["openDirectory"], title: "选择要合并的文件夹"});
        if (picked) mergeFolderEl.value = normalizePath(picked);
    });
    q<HTMLButtonElement>('[data-act="merge-run"]').addEventListener("click", async () => {
        mergeStatusEl.textContent = "合并中…";
        try {
            const options: MergeOptions = {
                ...DEFAULT_MERGE_OPTIONS,
                headingLevel: Number(q<HTMLSelectElement>('[data-role="merge-level"]').value) || 1,
                titleFromFilename: q<HTMLInputElement>('[data-role="merge-title"]').checked,
                addSourceLink: q<HTMLInputElement>('[data-role="merge-source"]').checked,
                demoteSourceHeadings: q<HTMLInputElement>('[data-role="merge-demote"]').checked,
            };
            let content = "";
            let sourcePaths: string[] = [];
            let defaultOut = "";
            const outputFolder = normalizePath(q<HTMLInputElement>('[data-role="merge-folder-out"]').value.trim());
            if (mergeModeEl.value === "folder") {
                const folder = normalizePath(mergeFolderEl.value.trim());
                if (!folder) {
                    showMessage("先填写要合并的文件夹", 3000, "info");
                    return;
                }
                const tree = await collectFolderTree(folder);
                content = mergeFolderTree(tree, options);
                defaultOut = joinPath(outputFolder || dirname(folder), `${basename(folder)}-merged.md`);
            } else {
                const paths = mergeFilesEl.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                if (!paths.length) {
                    showMessage("先添加至少一个源文件", 3000, "info");
                    return;
                }
                const sources = await readSources(paths);
                const mode = mergeModeEl.value;
                // 与上游一致：按同名标题合并固定以 H2 聚合，不使用「标题级别」下拉（它只作用于普通文件合并）。
                content = mode === "heading"
                    ? mergeNotesByHeading(sources, 2, options)
                    : mergeNotesByFile(sources, options);
                sourcePaths = sources.map(s => s.path);
                defaultOut = joinPath(outputFolder || dirname(paths[0]), `${mode === "heading" ? "merged-heading" : "merged"}-${Date.now().toString(36)}.md`);
            }
            const outPath = normalizePath(mergeOutputEl.value.trim() || defaultOut);
            if (!outPath) {
                showMessage("无法确定输出路径，请手动填写", 3000, "error");
                return;
            }
            try { await mkdir(dirname(outPath)); } catch {
                // 目录已存在时忽略
            }
            await writeFile(outPath, content);
            if (q<HTMLInputElement>('[data-role="merge-trash"]').checked && sourcePaths.length) {
                for (const src of sourcePaths) {
                    if (src === outPath) continue;
                    try {
                        await deleteToTrash(src, false);
                    } catch {
                        // 单个源文件移回收站失败不阻断已完成合并
                    }
                }
            }
            await saveHeadingToolsSettings(plugin, {
                splitLevel: Number(q<HTMLSelectElement>('[data-role="split-level"]').value) || 2,
                splitAction: q<HTMLSelectElement>('[data-role="split-action"]').value === "keep" ? "keep" : "index",
                splitFolder: splitFolderEl.value.trim(),
                splitKeep: q<HTMLInputElement>('[data-role="split-keep"]').checked,
                splitNormalize: q<HTMLInputElement>('[data-role="split-normalize"]').checked,
                splitInherit: q<HTMLInputElement>('[data-role="split-inherit"]').checked,
                splitPrefix: q<HTMLInputElement>('[data-role="split-prefix"]').checked,
                mergeMode: mergeModeEl.value as HeadingToolsSettings["mergeMode"],
                mergeLevel: options.headingLevel,
                mergeOutputFolder: q<HTMLInputElement>('[data-role="merge-folder-out"]').value.trim(),
                mergeTitle: options.titleFromFilename,
                mergeSource: options.addSourceLink,
                mergeDemote: options.demoteSourceHeadings,
                mergeTrash: q<HTMLInputElement>('[data-role="merge-trash"]').checked,
            });
            plugin.refreshFileTrees?.();
            mergeStatusEl.textContent = `已合并写入 ${outPath}`;
            showMessage(`合并完成：${outPath}`, 4000, "info");
        } catch (e) {
            mergeStatusEl.textContent = `合并失败：${(e as Error)?.message || e}`;
            showMessage(mergeStatusEl.textContent, 5000, "error");
        }
    });

    // ---------- 展开标题链接 ----------
    const expandPathEl = q<HTMLInputElement>('[data-role="expand-path"]');
    const expandOutputEl = q<HTMLInputElement>('[data-role="expand-output"]');
    const expandPreviewEl = q<HTMLTextAreaElement>('[data-role="expand-preview"]');
    const expandStatusEl = q<HTMLElement>('[data-role="expand-status"]');
    q<HTMLButtonElement>('[data-act="expand-pick"]').addEventListener("click", async () => {
        const picked = await showOpenDialog({
            properties: ["openFile"],
            filters: [{name: "Markdown", extensions: ["md", "markdown"]}],
            defaultPath: expandPathEl.value || undefined,
        });
        if (picked) expandPathEl.value = normalizePath(picked);
    });
    const expandCache = new Map<string, string>();
    const runExpand = async (write: boolean) => {
        const sourcePath = normalizePath(expandPathEl.value.trim());
        if (!sourcePath) {
            showMessage("先填写源文件路径", 3000, "info");
            return;
        }
        expandStatusEl.textContent = "读取中…";
        try {
            const text = await readTextFile(sourcePath);
            const dir = dirname(sourcePath);
            expandCache.clear();
            const fileTokens = Array.from(new Set(
                Array.from(text.matchAll(/\[\[([^\]|#]+)#[^\]|]+\]\]/g)).map(m => m[1].trim()),
            ));
            for (const file of fileTokens) {
                const clean = file.replace(/\\/g, "/").replace(/^\.\//, "");
                const withExt = /\.md$/i.test(clean) ? clean : `${clean}.md`;
                const candidates = clean.startsWith("/")
                    ? [normalizePath(clean)]
                    : [joinPath(dir, withExt), normalizePath(withExt)];
                for (const candidate of candidates) {
                    if (expandCache.has(candidate)) break;
                    try {
                        expandCache.set(candidate, await readTextFile(candidate));
                        break;
                    } catch {
                        // 尝试下一个候选路径
                    }
                }
            }
            const finalResult = expandHeadingLinks(text, (file, heading) => {
                if (!heading) return null;
                const clean = file.replace(/\\/g, "/").replace(/^\.\//, "");
                const withExt = /\.md$/i.test(clean) ? clean : `${clean}.md`;
                const candidates = clean.startsWith("/")
                    ? [normalizePath(clean)]
                    : [joinPath(dir, withExt), normalizePath(withExt)];
                for (const candidate of candidates) {
                    const targetText = expandCache.get(candidate);
                    if (targetText === undefined) continue;
                    const section = extractSection(targetText, heading);
                    if (section) return section;
                }
                return null;
            });
            expandPreviewEl.value = finalResult.content;
            expandStatusEl.textContent = `展开 ${finalResult.expanded} 处` + (finalResult.missing.length ? `，${finalResult.missing.length} 处未找到：${finalResult.missing.slice(0, 3).join("、")}` : "");
            if (write) {
                const outPath = normalizePath(expandOutputEl.value.trim() || sourcePath);
                await writeFile(outPath, finalResult.content);
                plugin.refreshFileTrees?.();
                expandStatusEl.textContent += `，已保存到 ${outPath}`;
                showMessage(`标题链接展开完成：${finalResult.expanded} 处`, 3500, "info");
            }
        } catch (e) {
            expandStatusEl.textContent = `展开失败：${(e as Error)?.message || e}`;
            showMessage(expandStatusEl.textContent, 5000, "error");
        }
    };
    q<HTMLButtonElement>('[data-act="expand-preview"]').addEventListener("click", () => void runExpand(false));
    q<HTMLButtonElement>('[data-act="expand-run"]').addEventListener("click", () => void runExpand(true));
    if (!basename(initialPath)) splitStatusEl.textContent = "先选择或填写要拆分的 Markdown 文件";

    // 回填持久化的设置（同上游 heading-tools 设置页：修改一次后，下次打开和快捷命令都沿用）
    void loadHeadingToolsSettings(plugin).then(saved => {
        q<HTMLSelectElement>('[data-role="split-level"]').value = String(saved.splitLevel);
        q<HTMLSelectElement>('[data-role="split-action"]').value = saved.splitAction;
        splitFolderEl.value = saved.splitFolder;
        q<HTMLInputElement>('[data-role="split-keep"]').checked = saved.splitKeep;
        q<HTMLInputElement>('[data-role="split-normalize"]').checked = saved.splitNormalize;
        q<HTMLInputElement>('[data-role="split-inherit"]').checked = saved.splitInherit;
        q<HTMLInputElement>('[data-role="split-prefix"]').checked = saved.splitPrefix;
        mergeModeEl.value = saved.mergeMode;
        q<HTMLSelectElement>('[data-role="merge-level"]').value = String(saved.mergeLevel);
        q<HTMLInputElement>('[data-role="merge-folder-out"]').value = saved.mergeOutputFolder;
        q<HTMLInputElement>('[data-role="merge-title"]').checked = saved.mergeTitle;
        q<HTMLInputElement>('[data-role="merge-source"]').checked = saved.mergeSource;
        q<HTMLInputElement>('[data-role="merge-demote"]').checked = saved.mergeDemote;
        q<HTMLInputElement>('[data-role="merge-trash"]').checked = saved.mergeTrash;
        refreshMergeMode();
    });
}

// ===== 命令面板快捷动作（对应 heading-tools mergeActiveFolder / expandActiveLinks）=====

export async function mergeActiveFolderQuick(plugin: any): Promise<void> {
    const visible = getVisibleMarkdownContent(plugin);
    const path = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? normalizePath(visible.path) : "";
    if (!path) {
        showMessage("请先打开一篇 Markdown 笔记（合并它所在的文件夹）", 3200, "info");
        return;
    }
    const folder = normalizePath(dirname(path));
    if (!folder || folder === ".") {
        showMessage("无法确定当前笔记所在文件夹", 3000, "error");
        return;
    }
    try {
        const tree = await collectFolderTree(folder);
        if (!tree.files.length && !tree.children.length) {
            showMessage("这个文件夹里没有 Markdown 笔记", 3000, "info");
            return;
        }
        const saved = await loadHeadingToolsSettings(plugin);
        const options: MergeOptions = {
            ...DEFAULT_MERGE_OPTIONS,
            headingLevel: saved.mergeLevel,
            titleFromFilename: saved.mergeTitle,
            addSourceLink: saved.mergeSource,
            demoteSourceHeadings: saved.mergeDemote,
        };
        const content = mergeFolderTree(tree, options);
        const outDir = normalizePath(saved.mergeOutputFolder || dirname(folder)) || "/data";
        try { await mkdir(outDir); } catch {
            // 目录已存在时忽略
        }
        const outPath = joinPath(outDir, `${basename(folder)}-merged-${Date.now().toString(36)}.md`);
        await writeFile(outPath, content);
        plugin.refreshFileTrees?.();
        showMessage(`已把 ${basename(folder)} 合并为 ${outPath}`, 4000, "info");
    } catch (e) {
        showMessage(`合并当前文件夹失败：${(e as Error)?.message || e}`, 5000, "error");
    }
}

export async function expandActiveHeadingLinksQuick(plugin: any): Promise<void> {
    const visible = getVisibleMarkdownContent(plugin);
    const sourcePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? normalizePath(visible.path) : "";
    if (!sourcePath) {
        showMessage("请先打开一篇 Markdown 笔记", 3200, "info");
        return;
    }
    try {
        const text = await readTextFile(sourcePath);
        const dir = dirname(sourcePath);
        const fileTokens = Array.from(new Set(
            Array.from(text.matchAll(/\[\[([^\]|#]+)#[^\]|]+\]\]/g)).map(m => m[1].trim()),
        ));
        const cache = new Map<string, string>();
        const candidatesOf = (file: string): string[] => {
            const clean = file.replace(/\\/g, "/").replace(/^\.\//, "");
            const withExt = /\.md$/i.test(clean) ? clean : `${clean}.md`;
            return clean.startsWith("/")
                ? [normalizePath(clean)]
                : [joinPath(dir, withExt), normalizePath(withExt)];
        };
        for (const file of fileTokens) {
            for (const candidate of candidatesOf(file)) {
                if (cache.has(candidate)) break;
                try {
                    cache.set(candidate, await readTextFile(candidate));
                    break;
                } catch {
                    // 尝试下一个候选路径
                }
            }
        }
        const result = expandHeadingLinks(text, (file, heading) => {
            if (!heading) return null;
            for (const candidate of candidatesOf(file)) {
                const targetText = cache.get(candidate);
                if (targetText === undefined) continue;
                const section = extractSection(targetText, heading);
                if (section) return section;
            }
            return null;
        });
        if (!result.expanded) {
            showMessage(result.missing.length ? `有 ${result.missing.length} 条标题链接无法展开` : "当前笔记里没有可展开的标题链接", 3500, "info");
            return;
        }
        await writeFile(sourcePath, result.content);
        plugin.refreshFileTrees?.();
        showMessage(`已展开 ${result.expanded} 条标题链接${result.missing.length ? `，${result.missing.length} 条保留` : ""}`, 4000, "info");
    } catch (e) {
        showMessage(`展开标题链接失败：${(e as Error)?.message || e}`, 5000, "error");
    }
}