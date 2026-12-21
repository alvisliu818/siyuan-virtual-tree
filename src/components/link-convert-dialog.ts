// 链接格式转换面板(better-markdown-links 的文件/文件夹/全库入口)
// 先预览再写回;写回前把原文件备份到 /data/trash/links-convert/<时间>。
import {Dialog, showMessage} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {basename, dirname} from "../utils/path";
import {clearWikilinkIndex, collectScanRoots, normPath, walkFiles} from "../utils/wikilink";
import {buildRefIndex, convertLinks, parseExcludeTargets, populateAliasIndex, type LinkConvertMode} from "../utils/links-convert";
import {clearAutoLinkIndexCache, loadAutoLinkConfig, rememberLinkIndex, saveAutoLinkConfig, type AutoLinkTrigger} from "../utils/links-auto";
import {
    abortLinkBulkRevert,
    commitLinkBulkChanges,
    contentHash,
    flatBackupName,
    getLastUndoableLinkBulkOperation,
    loadLinkBulkOperations,
    markLinkBulkOperationUndoCommit,
    recordLinkBulkOperation,
    revertLinkBulkOperationCommit,
    undoLinkBulkOperation,
    type LinkBulkOperation,
} from "../utils/links-bulk-ops";

function stamp(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
}

async function ensureDir(dir: string): Promise<void> {
    const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
        cur = cur ? `${cur}/${part}` : `/${part}`;
        try {
            await mkdir(cur);
        } catch {
            // 已存在
        }
    }
}

type ConvertScope = "file" | "folder" | "vault";

interface ConvertEntry {
    path: string;
    original: string;
    converted: string;
    changes: number;
}

const MODES: Array<{value: LinkConvertMode; label: string; hint: string}> = [
    {value: "toMarkdown", label: "Wikilink → Markdown", hint: "[[note|别名]] 转成 [别名](相对路径.md)"},
    {value: "toMarkdownGithub", label: "Markdown（GitHub 标题锚点）", hint: "链接转成 Markdown，并把 #标题 改成 GitHub 风格锚点（如 #my-heading）"},
    {value: "toWiki", label: "Markdown → Wikilink", hint: "[文字](note.md) 转成 [[note|文字]]"},
    {value: "toRelative", label: "改相对路径（Markdown 与 Wikilink）", hint: "把链接目标改写成相对当前文件的路径，不改变链接写法"},
    {value: "toAbsolute", label: "改绝对路径（Markdown 与 Wikilink）", hint: "链接目标改写成内核根路径 /data/…，不受当前文件位置影响"},
    {value: "toShortest", label: "改最短路径（Markdown 与 Wikilink）", hint: "同名文件全库唯一时只写文件名；否则退回相对路径"},
    {value: "toAngleBrackets", label: "Markdown 加尖括号", hint: "把目标含空格或 %20 的链接改写为 [文字](<路径 含空格.md>)"},
    {value: "demoteEmbeds", label: "嵌入 → 普通链接", hint: "![[note]] → [[note]]，![alt](url) → [alt](url)"},
];

async function collectScopeFiles(scope: ConvertScope, currentPath: string): Promise<string[]> {
    if (scope === "file") return [currentPath];
    const roots = scope === "folder" ? [dirname(currentPath)] : ["/data", ...collectScanRoots()];
    const seenRoots = new Set<string>();
    const seen = new Set<string>();
    const out: string[] = [];
    const maxFiles = 20000;
    for (const root of roots) {
        const key = normPath(root).replace(/\/+$/, "");
        if (!key || seenRoots.has(key)) continue;
        seenRoots.add(key);
        const files: {path: string; name: string; size: number; updated: string}[] = [];
        await walkFiles(root, files, {maxFiles, maxDirs: 12000});
        for (const f of files) {
            if (!/\.md$/i.test(f.path)) continue;
            const p = normPath(f.path);
            if (seen.has(p)) continue;
            seen.add(p);
            out.push(p);
            if (out.length >= maxFiles) break;
        }
        if (out.length >= maxFiles) break;
    }
    return out;
}

export function openLinkConvertDialog(path: string, initialScope: ConvertScope = "file"): void {
    let scope: ConvertScope = initialScope === "folder" || initialScope === "vault" ? initialScope : "file";
    const dialogTitle = scope === "vault" ? "转换链接：整个库" : scope === "folder" ? `转换链接：${basename(dirname(path)) || dirname(path)} 文件夹` : `转换链接：${basename(path)}`;
    const dialog = new Dialog({
        title: dialogTitle,
        content: `<div class="b3-dialog__content syfe-links">
            <div class="syfe-orphan__hint">只转换链接目标/写法；围栏代码、行内代码保持原样。先在下方预览，确认后写回；批量转换会先逐个备份原文件，可在「批量转换历史」里撤销。</div>
            <div class="syfe-links__scope">
                <span class="syfe-orphan__status">范围</span>
                <select class="b3-select" id="syfe-links-scope">
                    <option value="file">当前文件</option>
                    <option value="folder">当前文件夹（含子目录 .md）</option>
                    <option value="vault">整个库（全部 .md）</option>
                </select>
                <span class="syfe-orphan__status" id="syfe-links-scopeinfo"></span>
            </div>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-fm" /> 同时转换 frontmatter（YAML 属性）里的全部链接</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-fm-wiki" /> frontmatter 中仅把 Wikilink 转成 Markdown（未勾选上一项时生效）</label>
            <label class="syfe-links__fm">自动转换时机
                <select class="b3-select" id="syfe-links-trigger">
                    <option value="off">关闭（仅显式命令）</option>
                    <option value="save">手动保存时（Ctrl/Cmd+S）</option>
                    <option value="autosave">手动保存与自动保存时</option>
                </select>
            </label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-dot" /> 相对路径前加 ./（如 [x](./a.md)）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-angle" /> 含空格的 Markdown 目标用尖括号（[x](&lt;路径 含空格.md&gt;)）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-normalize-file" /> 规范化 file:// 链接（反斜杠转 /、补齐 file:///）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-github" /> 所有 Markdown 标题锚点改写为 GitHub 风格 slug</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-alias" /> 未解析 Wikilink 按笔记 aliases 做唯一别名解析（显式转换）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-create-missing" /> 仍未解析的 Wikilink 在源目录创建缺失笔记（显式转换）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-strict" /> 严格解析（仅源目录相对路径 / 库根精确路径，不全局同名兜底）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-leading-slash" /> 绝对路径保留前导 /（关闭则输出 data/…）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-commit" /> 批量转换/撤销后自动在当前 Git 仓库提交改动（只提交本次涉及文件，不动其他已暂存改动）</label>
            <div class="syfe-links__excl">
                <span class="syfe-orphan__status">排除链接目标</span>
                <textarea class="b3-text-field" id="syfe-links-exclude" rows="2" placeholder="每行一条：路径片段、glob 或 /正则/（如 attachments/、*.pdf 或 /\\.excalidraw\\.md$/），命中目标保持原样"></textarea>
            </div>
            <div class="syfe-links__excl">
                <span class="syfe-orphan__status">仅处理源路径</span>
                <textarea class="b3-text-field" id="syfe-links-include-path" rows="2" placeholder="留空 = 全部笔记；每行一条路径片段、glob 或 /正则/（如 Notes/、Notes/**/*.md、*.md）"></textarea>
            </div>
            <div class="syfe-links__excl">
                <span class="syfe-orphan__status">跳过源路径</span>
                <textarea class="b3-text-field" id="syfe-links-exclude-path" rows="2" placeholder="每行一条路径片段、glob 或 /正则/（如 templates/、Archive/**、/\\.excalidraw\\.md$/），这些笔记不转换"></textarea>
            </div>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-embed-ext" /> 嵌入转 Markdown 时保留附件扩展名（如 ![a.png](…)）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-empty-alias" /> 保留嵌入的显式空别名（![[note|]] → ![](…)）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-append-name" /> 嵌入降级为普通链接时在下方追加文件名</label>
            <div class="syfe-links__modes"></div>
            <div class="syfe-orphan__status" id="syfe-links-status">正在建立文件索引…</div>
            <pre class="syfe-links__preview" id="syfe-links-preview"></pre>
            <div class="syfe-links__actions">
                <button class="b3-button b3-button--text" id="syfe-links-history">批量转换历史</button>
                <button class="b3-button b3-button--text" id="syfe-links-cancel">取消</button>
                <button class="b3-button b3-button--outline" id="syfe-links-save" disabled>转换并保存</button>
            </div>
        </div>`,
        width: "900px",
        height: "780px",
    });

    const modesEl = dialog.element.querySelector(".syfe-links__modes") as HTMLElement;
    const scopeEl = dialog.element.querySelector("#syfe-links-scope") as HTMLSelectElement;
    const fmEl = dialog.element.querySelector("#syfe-links-fm") as HTMLInputElement;
    const fmWikiEl = dialog.element.querySelector("#syfe-links-fm-wiki") as HTMLInputElement;
    const triggerEl = dialog.element.querySelector("#syfe-links-trigger") as HTMLSelectElement;
    const dotEl = dialog.element.querySelector("#syfe-links-dot") as HTMLInputElement;
    const angleEl = dialog.element.querySelector("#syfe-links-angle") as HTMLInputElement;
    const normalizeFileEl = dialog.element.querySelector("#syfe-links-normalize-file") as HTMLInputElement;
    const githubEl = dialog.element.querySelector("#syfe-links-github") as HTMLInputElement;
    const aliasEl = dialog.element.querySelector("#syfe-links-alias") as HTMLInputElement;
    const createMissingEl = dialog.element.querySelector("#syfe-links-create-missing") as HTMLInputElement;
    const strictEl = dialog.element.querySelector("#syfe-links-strict") as HTMLInputElement;
    const leadingSlashEl = dialog.element.querySelector("#syfe-links-leading-slash") as HTMLInputElement;
    const commitEl = dialog.element.querySelector("#syfe-links-commit") as HTMLInputElement;
    const excludeEl = dialog.element.querySelector("#syfe-links-exclude") as HTMLTextAreaElement;
    const includePathEl = dialog.element.querySelector("#syfe-links-include-path") as HTMLTextAreaElement;
    const excludePathEl = dialog.element.querySelector("#syfe-links-exclude-path") as HTMLTextAreaElement;
    const embedExtEl = dialog.element.querySelector("#syfe-links-embed-ext") as HTMLInputElement;
    const emptyAliasEl = dialog.element.querySelector("#syfe-links-empty-alias") as HTMLInputElement;
    const appendNameEl = dialog.element.querySelector("#syfe-links-append-name") as HTMLInputElement;
    const scopeInfoEl = dialog.element.querySelector("#syfe-links-scopeinfo") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-links-status") as HTMLElement;
    const previewEl = dialog.element.querySelector("#syfe-links-preview") as HTMLElement;
    const saveBtn = dialog.element.querySelector("#syfe-links-save") as HTMLButtonElement;

    let original = "";
    const autoCfg = loadAutoLinkConfig();
    let mode: LinkConvertMode = autoCfg.mode;
    let includeFrontmatter = autoCfg.includeFrontmatter;
    let trigger: AutoLinkTrigger = autoCfg.trigger || (autoCfg.enabled ? "save" : "off");
    let excludeText = autoCfg.excludeTargets || "";
    let leadingDot = autoCfg.leadingDot === true;
    let includePaths = autoCfg.includePaths || "";
    let excludePaths = autoCfg.excludePaths || "";
    let embedAliasWithExtension = autoCfg.embedAliasWithExtension === true;
    let allowEmptyEmbedAlias = autoCfg.allowEmptyEmbedAlias !== false;
    let appendFileNameWhenDemotingEmbeds = autoCfg.appendFileNameWhenDemotingEmbeds === true;
    let useAngleBrackets = autoCfg.useAngleBrackets === true;
    let normalizeFileLinks = autoCfg.normalizeFileLinks === true;
    let useGitHubHeadingAnchors = autoCfg.useGitHubHeadingAnchors === true;
    let frontmatterWikilinkToMarkdown = autoCfg.frontmatterWikilinkToMarkdown === true;
    let resolveViaAliases = autoCfg.resolveViaAliases === true;
    let createMissingNotes = autoCfg.createMissingNotes === true;
    let strictResolution = autoCfg.strictResolution === true;
    let leadingSlashAbsolute = autoCfg.leadingSlashAbsolute !== false;
    let shouldCommitBulkOperations = autoCfg.shouldCommitBulkOperations === true;
    const persistOptions = (): void => {
        saveAutoLinkConfig({
            enabled: trigger !== "off",
            trigger,
            mode,
            includeFrontmatter,
            excludeTargets: excludeText,
            leadingDot,
            includePaths,
            excludePaths,
            embedAliasWithExtension,
            allowEmptyEmbedAlias,
            appendFileNameWhenDemotingEmbeds,
            useAngleBrackets,
            normalizeFileLinks,
            useGitHubHeadingAnchors,
            frontmatterWikilinkToMarkdown,
            resolveViaAliases,
            createMissingNotes,
            strictResolution,
            leadingSlashAbsolute,
            shouldCommitBulkOperations,
        });
    };
    const convertOptions = () => ({
        excludeTargets: parseExcludeTargets(excludeText),
        leadingDot,
        includePaths: parseExcludeTargets(includePaths),
        excludePaths: parseExcludeTargets(excludePaths),
        embedAliasWithExtension,
        allowEmptyEmbedAlias,
        appendFileNameWhenDemotingEmbeds,
        useAngleBrackets,
        normalizeFileLinks,
        useGitHubHeadingAnchors,
        frontmatterWikilinkToMarkdown,
        resolveViaAliases,
        createMissingNotes,
        strictResolution,
        leadingSlashAbsolute,
    });
    let targets: string[] = [path];
    let entries: ConvertEntry[] = [];
    let plannedNotes: string[] = [];
    let changes = 0;
    let ready = false;
    let loadSeq = 0;
    let refreshSeq = 0;
    let index: Awaited<ReturnType<typeof buildRefIndex>> | null = null;
    const textCache = new Map<string, string>();

    const missingSummary = (): string => {
        if (!plannedNotes.length) return "";
        const names = plannedNotes.slice(0, 3).map(p => basename(p)).join("、");
        const more = plannedNotes.length > 3 ? "…" : "";
        return `，并新建 ${plannedNotes.length} 篇缺失笔记（${names}${more}）`;
    };

    const renderPreview = () => {
        if (!entries.length) {
            previewEl.textContent = scope === "file" ? (textCache.get(path) || "") : "";
            saveBtn.disabled = true;
            statusEl.textContent = ready ? "没有找到可转换的链接" : "正在建立文件索引…";
            return;
        }
        if (scope === "file") {
            previewEl.textContent = entries[0].converted;
        } else {
            const list = entries.slice(0, 300).map(e => `${e.path}  ·  ${e.changes} 处`).join("\n");
            const more = entries.length > 300 ? `\n…还有 ${entries.length - 300} 个文件未列出` : "";
            const missingBlock = plannedNotes.length
                ? `\n\n将新建缺失笔记：\n${plannedNotes.slice(0, 100).map(p => `  ${p}`).join("\n")}${plannedNotes.length > 100 ? "\n  …" : ""}`
                : "";
            previewEl.textContent = `${list}${more}${missingBlock}\n\n—— 首个文件预览：${entries[0].path} ——\n${entries[0].converted.slice(0, 4000)}`;
        }
        saveBtn.disabled = !ready;
        statusEl.textContent = scope === "file"
            ? `预览：将修改 ${changes} 处链接${missingSummary()}`
            : `预览：将修改 ${entries.length} 个文件，共 ${changes} 处链接${missingSummary()}`;
    };

    const convertLoaded = () => {
        if (!ready || !index) return;
        const found: ConvertEntry[] = [];
        const missing = new Set<string>();
        let total = 0;
        for (const p of targets) {
            const orig = textCache.get(p);
            if (orig === undefined) continue;
            // 不含任何链接语法的文件直接跳过，批量时省一次正则扫描
            if (!orig.includes("[[") && !orig.includes("](")) continue;
            const r = convertLinks(orig, p, mode, index, includeFrontmatter, convertOptions());
            r.missingNotes?.forEach(n => missing.add(n));
            if (r.changes > 0 && r.content !== orig) {
                found.push({path: p, original: orig, converted: r.content, changes: r.changes});
                total += r.changes;
            }
        }
        entries = found;
        plannedNotes = [...missing].sort();
        changes = total;
        renderPreview();
    };

    const refresh = async () => {
        if (!ready || !index) return;
        const seq = ++refreshSeq;
        if (resolveViaAliases && !index.aliases) {
            statusEl.textContent = "正在读取 frontmatter aliases…";
            try {
                await populateAliasIndex(index);
            } catch {
                // 读取失败时继续按普通解析
            }
            if (seq !== refreshSeq) return;
        }
        convertLoaded();
    };

    const loadScope = async () => {
        if (!ready) return;
        const seq = ++loadSeq;
        scopeInfoEl.textContent = scope === "file" ? "" : "正在扫描 Markdown 文件…";
        statusEl.textContent = scope === "file" ? "正在预览…" : "正在扫描 Markdown 文件…";
        try {
            const list = await collectScopeFiles(scope, path);
            if (seq !== loadSeq) return;
            targets = list;
            if (scope === "file") {
                if (!textCache.has(path)) textCache.set(path, await readTextFile(path));
                if (seq !== loadSeq) return;
                original = textCache.get(path) || "";
                scopeInfoEl.textContent = "";
                await refresh();
                return;
            }
            let done = 0;
            for (const p of targets) {
                if (seq !== loadSeq) return;
                if (!textCache.has(p)) {
                    try {
                        textCache.set(p, await readTextFile(p));
                    } catch {
                        textCache.set(p, "");
                    }
                }
                done++;
                if (done % 25 === 0) {
                    scopeInfoEl.textContent = `已读取 ${done}/${targets.length}`;
                    statusEl.textContent = `读取文件中 ${done}/${targets.length}…`;
                }
            }
            if (seq !== loadSeq) return;
            scopeInfoEl.textContent = `共 ${targets.length} 篇 .md`;
            await refresh();
        } catch (e) {
            if (seq !== loadSeq) return;
            scopeInfoEl.textContent = "";
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
        }
    };

    for (const m of MODES) {
        const label = document.createElement("label");
        label.className = "syfe-links__mode";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "syfe-links-mode";
        radio.value = m.value;
        radio.checked = m.value === mode;
        radio.addEventListener("change", () => {
            mode = m.value;
            persistOptions();
            void refresh();
        });
        const text = document.createElement("span");
        text.innerHTML = `<b>${m.label}</b><br><span class="syfe-orphan__status">${m.hint}</span>`;
        label.append(radio, text);
        modesEl.appendChild(label);
    }

    scopeEl.value = scope;
    scopeEl.addEventListener("change", () => {
        scope = scopeEl.value === "folder" ? "folder" : scopeEl.value === "vault" ? "vault" : "file";
        void loadScope();
    });
    fmEl.checked = includeFrontmatter;
    fmWikiEl.checked = frontmatterWikilinkToMarkdown;
    triggerEl.value = trigger;
    dotEl.checked = leadingDot;
    angleEl.checked = useAngleBrackets;
    normalizeFileEl.checked = normalizeFileLinks;
    githubEl.checked = useGitHubHeadingAnchors;
    aliasEl.checked = resolveViaAliases;
    createMissingEl.checked = createMissingNotes;
    strictEl.checked = strictResolution;
    leadingSlashEl.checked = leadingSlashAbsolute;
    commitEl.checked = shouldCommitBulkOperations;
    excludeEl.value = excludeText;
    includePathEl.value = includePaths;
    excludePathEl.value = excludePaths;
    embedExtEl.checked = embedAliasWithExtension;
    emptyAliasEl.checked = allowEmptyEmbedAlias;
    appendNameEl.checked = appendFileNameWhenDemotingEmbeds;
    fmEl.addEventListener("change", () => {
        includeFrontmatter = fmEl.checked;
        persistOptions();
        void refresh();
    });
    fmWikiEl.addEventListener("change", () => {
        frontmatterWikilinkToMarkdown = fmWikiEl.checked;
        persistOptions();
        void refresh();
    });
    dotEl.addEventListener("change", () => {
        leadingDot = dotEl.checked;
        persistOptions();
        void refresh();
    });
    angleEl.addEventListener("change", () => {
        useAngleBrackets = angleEl.checked;
        persistOptions();
        void refresh();
    });
    normalizeFileEl.addEventListener("change", () => {
        normalizeFileLinks = normalizeFileEl.checked;
        persistOptions();
        void refresh();
    });
    githubEl.addEventListener("change", () => {
        useGitHubHeadingAnchors = githubEl.checked;
        persistOptions();
        void refresh();
    });
    aliasEl.addEventListener("change", () => {
        resolveViaAliases = aliasEl.checked;
        persistOptions();
        void refresh();
    });
    createMissingEl.addEventListener("change", () => {
        createMissingNotes = createMissingEl.checked;
        persistOptions();
        void refresh();
    });
    strictEl.addEventListener("change", () => {
        strictResolution = strictEl.checked;
        persistOptions();
        void refresh();
    });
    leadingSlashEl.addEventListener("change", () => {
        leadingSlashAbsolute = leadingSlashEl.checked;
        persistOptions();
        void refresh();
    });
    commitEl.addEventListener("change", () => {
        shouldCommitBulkOperations = commitEl.checked;
        persistOptions();
    });
    excludeEl.addEventListener("change", () => {
        excludeText = excludeEl.value;
        persistOptions();
        void refresh();
    });
    includePathEl.addEventListener("change", () => {
        includePaths = includePathEl.value;
        persistOptions();
        void refresh();
    });
    excludePathEl.addEventListener("change", () => {
        excludePaths = excludePathEl.value;
        persistOptions();
        void refresh();
    });
    embedExtEl.addEventListener("change", () => {
        embedAliasWithExtension = embedExtEl.checked;
        persistOptions();
        void refresh();
    });
    emptyAliasEl.addEventListener("change", () => {
        allowEmptyEmbedAlias = emptyAliasEl.checked;
        persistOptions();
        void refresh();
    });
    appendNameEl.addEventListener("change", () => {
        appendFileNameWhenDemotingEmbeds = appendNameEl.checked;
        persistOptions();
        void refresh();
    });
    triggerEl.addEventListener("change", () => {
        trigger = triggerEl.value === "autosave" ? "autosave" : triggerEl.value === "save" ? "save" : "off";
        persistOptions();
        const m = MODES.find(x => x.value === mode);
        showMessage(
            trigger === "off"
                ? "已关闭自动转换（仅显式命令）"
                : trigger === "autosave"
                    ? `已开启：手动保存与自动保存时按「${m?.label || mode}」转换（首次会建立文件索引）`
                    : `已开启：手动保存时按「${m?.label || mode}」转换（首次会建立文件索引）`,
            3000,
            "info",
        );
    });

    dialog.element.querySelector("#syfe-links-cancel")?.addEventListener("click", () => dialog.destroy());
    saveBtn.addEventListener("click", async () => {
        if (!entries.length) return;
        saveBtn.disabled = true;
        try {
            const opId = stamp();
            const backupDir = `/data/trash/links-convert/${opId}`;
            await ensureDir(backupDir);
            for (const entry of entries) {
                await writeFile(`${backupDir}/${flatBackupName(entry.path)}`, entry.original);
            }
            const createdNotes: string[] = [];
            for (const notePath of plannedNotes) {
                let exists = false;
                try {
                    await readTextFile(notePath);
                    exists = true;
                } catch {
                    exists = false;
                }
                if (!exists) {
                    await ensureDir(dirname(notePath));
                    await writeFile(notePath, "");
                    createdNotes.push(notePath);
                }
            }
            const fileRecords: Array<{path: string; backupFile: string; changes: number; resultHash: string}> = [];
            for (const entry of entries) {
                await writeFile(entry.path, entry.converted);
                textCache.set(entry.path, entry.converted);
                fileRecords.push({
                    path: entry.path,
                    backupFile: flatBackupName(entry.path),
                    changes: entry.changes,
                    resultHash: contentHash(entry.converted),
                });
            }
            let commitSha: string | undefined;
            let commitNote = "";
            if (shouldCommitBulkOperations) {
                const commitPaths = Array.from(new Set([...entries.map(e => e.path), ...createdNotes]));
                const commitMessage = `Bulk link conversion (${entries.length} files, ${changes} links) [${opId}]`;
                const commitRes = await commitLinkBulkChanges(commitPaths, commitMessage);
                if (commitRes.committed && commitRes.commitSha) {
                    commitSha = commitRes.commitSha;
                    commitNote = `，已 Git 提交 ${commitSha}`;
                } else if (commitRes.reason === "error") {
                    commitNote = `，Git 提交失败：${commitRes.error || "未知错误"}`;
                } else if (commitRes.reason === "not-git") {
                    commitNote = "，未检测到 Git 仓库（未提交）";
                } else if (commitRes.reason === "no-changes") {
                    commitNote = "，没有可提交的 Git 变更";
                }
            }
            try {
                recordLinkBulkOperation({
                    id: opId,
                    mode,
                    scope,
                    backupDir,
                    files: fileRecords,
                    createdNotes,
                    ...(commitSha ? {commitSha} : {}),
                });
            } catch {
                // 历史记录失败不影响已完成写回
            }
            clearWikilinkIndex();
            clearAutoLinkIndexCache();
            try {
                window.dispatchEvent(new CustomEvent("syfe:files-changed"));
            } catch {
                // ignore
            }
            const createdCount = createdNotes.length;
            const summary = entries.length === 1
                ? `已转换 ${changes} 处链接：${entries[0].path}${createdCount ? `，新建 ${createdCount} 篇笔记` : ""}`
                : `已转换 ${entries.length} 个文件，共 ${changes} 处链接${createdCount ? `，新建 ${createdCount} 篇笔记` : ""}`;
            showMessage(`${summary}${commitNote}（可在「批量转换历史」中撤销）`, 4000, "info");
            dialog.destroy();
        } catch (e) {
            saveBtn.disabled = false;
            showMessage(`保存失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });

    dialog.element.querySelector("#syfe-links-history")?.addEventListener("click", () => {
        dialog.destroy();
        openLinksBulkHistoryDialog();
    });

    void (async () => {
        try {
            if (scope === "file") {
                original = await readTextFile(path);
                textCache.set(path, original);
            }
            index = await buildRefIndex();
            rememberLinkIndex(index);
            ready = true;
            if (scope === "file") await refresh();
            else await loadScope();
        } catch (e) {
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
    })();
}

// 历史记录里的中文标签
const SCOPE_LABELS: Record<string, string> = {
    file: "当前文件",
    folder: "当前文件夹",
    vault: "整个库",
};
const MODE_LABELS: Record<string, string> = Object.fromEntries(MODES.map(m => [m.value, m.label]));

function escapeHistoryHTML(value: string): string {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatOpTime(ts: number): string {
    if (!ts) return "—";
    try {
        return new Date(ts).toLocaleString("zh-CN", {hour12: false});
    } catch {
        return "—";
    }
}

function refreshAfterBulkUndo(): void {
    clearWikilinkIndex();
    clearAutoLinkIndexCache();
    try {
        window.dispatchEvent(new CustomEvent("syfe:files-changed"));
    } catch {
        // ignore
    }
}

/** 执行撤销并显示结果摘要；返回是否真正恢复了文件/删除了新建笔记。 */
export async function undoLinkBulkOperationWithNotice(op: LinkBulkOperation | null): Promise<boolean> {
    if (!op) {
        showMessage("没有可撤销的批量链接转换操作", 3000, "info");
        return false;
    }
    try {
        const res = await undoLinkBulkOperation(op);
        const changed = res.restored > 0 || res.removedNotes > 0;
        if (!changed) {
            const detail = res.skippedPaths.slice(0, 3).join("；");
            showMessage(`无法撤销：${res.skipped} 个文件在转换后已被修改或备份缺失${detail ? `（${detail}${res.skippedPaths.length > 3 ? "…" : ""}）` : ""}`, 5000, "error");
            return false;
        }
        refreshAfterBulkUndo();
        const parts = [`已恢复 ${res.restored} 个文件`];
        if (res.removedNotes) parts.push(`移除 ${res.removedNotes} 篇新建笔记`);
        if (res.keptNotes) parts.push(`${res.keptNotes} 篇新建笔记已有内容，已保留`);
        if (res.skipped) parts.push(`跳过 ${res.skipped} 个已修改/缺失文件`);
        if (loadAutoLinkConfig().shouldCommitBulkOperations) {
            const commitPaths = Array.from(new Set([...res.op.files.map(f => f.path), ...res.op.createdNotes]));
            const commitRes = await commitLinkBulkChanges(commitPaths, `Undo bulk link conversion [${res.op.id}]`);
            if (commitRes.committed && commitRes.commitSha) {
                markLinkBulkOperationUndoCommit(res.op.id, commitRes.commitSha);
                parts.push(`已 Git 提交撤销 ${commitRes.commitSha}`);
            } else if (commitRes.reason === "error") {
                parts.push(`Git 提交撤销失败：${commitRes.error || "未知错误"}`);
            } else if (commitRes.reason === "not-git") {
                parts.push("未检测到 Git 仓库（未提交）");
            }
        }
        showMessage(parts.join("；"), 4500, "info");
        return true;
    } catch (e) {
        showMessage(`撤销失败：${(e as Error)?.message || e}`, 5000, "error");
        return false;
    }
}

/** 命令面板入口：撤销最近一次尚未撤销的批量转换。 */
export async function undoLastLinkBulkOperation(): Promise<void> {
    await undoLinkBulkOperationWithNotice(getLastUndoableLinkBulkOperation());
}

/** Git 回退一次批量操作的自动提交（git revert --no-edit；冲突保留 mid-revert）。 */
export async function revertLinkBulkOperationWithNotice(op: LinkBulkOperation | null): Promise<boolean> {
    if (!op) {
        showMessage("没有可回退的批量操作提交", 3000, "info");
        return false;
    }
    if (!op.commitSha) {
        showMessage("该操作没有自动生成的 Git 提交，请使用「撤销此操作」", 3200, "info");
        return false;
    }
    const res = await revertLinkBulkOperationCommit(op);
    if (res.ok) {
        refreshAfterBulkUndo();
        showMessage(`已用 git revert 回退提交 ${op.commitSha}（${op.id}）`, 5000, "info");
        return true;
    }
    if (res.reason === "conflict") {
        refreshAfterBulkUndo();
        showMessage(`回退 ${op.commitSha} 产生冲突，仓库已保留 mid-revert 状态；请在 Git 面板解决冲突，或点击「中止回退」恢复。`, 8000, "error");
        return false;
    }
    if (res.reason === "not-git") {
        showMessage("未检测到 Git 仓库，无法回退提交", 4000, "info");
        return false;
    }
    showMessage(`回退失败：${res.error || res.reason}`, 6000, "error");
    return false;
}

/** 中止因回退冲突停留在 mid-revert 的状态。 */
export async function abortLinkBulkRevertWithNotice(op: LinkBulkOperation): Promise<void> {
    const res = await abortLinkBulkRevert(op);
    if (res.ok) {
        refreshAfterBulkUndo();
        showMessage(`已中止 ${op.id} 的回退，仓库恢复到回退前状态`, 4000, "info");
    } else {
        showMessage(`中止回退失败：${res.error || "未知错误"}`, 5000, "error");
    }
}

/** 批量转换历史对话框：查看每次操作的文件/链接数，并可逐条撤销。 */
export function openLinksBulkHistoryDialog(): void {
    const dialog = new Dialog({
        title: "批量转换历史",
        content: `<div class="b3-dialog__content syfe-links-history">
            <div class="syfe-links-history__settings">
                <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-history-commit-setting" /> 批量操作自动 Git 提交（shouldCommitBulkOperations）</label>
                <div class="syfe-orphan__hint">开启后，转换/撤销会自动提交本次改动；历史里可用「Git 回退提交」执行 <code>git revert --no-edit &lt;sha&gt;</code>。回退不自动中止冲突：仓库停留在 mid-revert 状态，需在 Git 面板解决或点「中止回退」。</div>
            </div>
            <div class="syfe-orphan__hint">每次「转换并保存」都会记录文件清单并备份原文件到 /data/trash/links-convert/。撤销仅恢复转换后未被再次修改的文件，不会覆盖之后的新编辑。</div>
            <div id="syfe-links-history-list"></div>
            <div class="syfe-links__actions">
                <button class="b3-button b3-button--text" id="syfe-links-history-close">关闭</button>
            </div>
        </div>`,
        width: "760px",
        height: "620px",
    });
    const listEl = dialog.element.querySelector("#syfe-links-history-list") as HTMLElement;
    dialog.element.querySelector("#syfe-links-history-close")?.addEventListener("click", () => dialog.destroy());
    const commitSettingEl = dialog.element.querySelector("#syfe-links-history-commit-setting") as HTMLInputElement | null;
    if (commitSettingEl) {
        commitSettingEl.checked = loadAutoLinkConfig().shouldCommitBulkOperations === true;
        commitSettingEl.addEventListener("change", () => {
            saveAutoLinkConfig({...loadAutoLinkConfig(), shouldCommitBulkOperations: commitSettingEl.checked});
            render();
        });
    }

    const render = (): void => {
        const ops = loadLinkBulkOperations();
        if (!ops.length) {
            listEl.innerHTML = `<div class="syfe-links-history__empty">还没有批量转换记录。在链接格式转换面板里点「转换并保存」后会出现在这里。</div>`;
            return;
        }
        listEl.innerHTML = "";
        for (const op of ops) {
            const row = document.createElement("div");
            row.className = `syfe-links-history__row${op.undone ? " is-undone" : ""}`;
            const linkCount = op.files.reduce((sum, f) => sum + (f.changes || 0), 0);
            const metaParts = [
                SCOPE_LABELS[op.scope] || op.scope || "—",
                MODE_LABELS[op.mode] || op.mode || "—",
                `${op.files.length} 个文件 / ${linkCount} 处链接`,
            ];
            if (op.createdNotes.length) metaParts.push(`新建 ${op.createdNotes.length} 篇笔记`);
            if (op.commitSha) metaParts.push(`Git 提交 ${op.commitSha}`);
            if (op.undoCommitSha) metaParts.push(`撤销提交 ${op.undoCommitSha}`);
            if (op.reverted) metaParts.push(`Git 回退 ${formatOpTime(op.revertedAt || 0)}`);
            if (op.revertConflict) metaParts.push("回退冲突（mid-revert）");
            const status = op.reverted
                ? `已于 ${formatOpTime(op.revertedAt || 0)} 用 git revert 回退提交`
                : op.revertConflict
                    ? `Git 回退停在冲突中${op.revertError ? `：${op.revertError.slice(0, 120)}` : ""}`
                    : op.undone
                        ? `已于 ${formatOpTime(op.undoneAt || 0)} 撤销（恢复 ${op.restoredCount ?? 0} 个文件${op.skippedCount ? `，跳过 ${op.skippedCount} 个` : ""}）`
                        : "可撤销";
            const filePreview = op.files.slice(0, 4).map(f => f.path).join("、") + (op.files.length > 4 ? ` 等 ${op.files.length} 个文件` : "");
            row.innerHTML = `<div class="syfe-links-history__head">
                    <span class="syfe-links-history__time">${escapeHistoryHTML(formatOpTime(op.createdAt))}</span>
                    <span class="syfe-links-history__status">${escapeHistoryHTML(status)}</span>
                </div>
                <div class="syfe-links-history__meta">${escapeHistoryHTML(metaParts.join(" · "))}</div>
                <div class="syfe-links-history__files" title="${escapeHistoryHTML(filePreview)}">${escapeHistoryHTML(filePreview)}</div>`;
            const head = row.querySelector(".syfe-links-history__head");
            if (op.revertConflict) {
                const abortBtn = document.createElement("button");
                abortBtn.type = "button";
                abortBtn.className = "b3-button b3-button--outline syfe-links-history__abort-revert";
                abortBtn.textContent = "中止回退";
                abortBtn.addEventListener("click", async () => {
                    abortBtn.disabled = true;
                    await abortLinkBulkRevertWithNotice(op);
                    render();
                });
                head?.appendChild(abortBtn);
            } else if (!op.undone) {
                if (op.commitSha && !op.reverted && loadAutoLinkConfig().shouldCommitBulkOperations) {
                    const revertBtn = document.createElement("button");
                    revertBtn.type = "button";
                    revertBtn.className = "b3-button b3-button--outline syfe-links-history__revert";
                    revertBtn.textContent = "Git 回退提交";
                    revertBtn.title = `执行 git revert --no-edit ${op.commitSha}`;
                    revertBtn.addEventListener("click", async () => {
                        revertBtn.disabled = true;
                        await revertLinkBulkOperationWithNotice(op);
                        render();
                    });
                    head?.appendChild(revertBtn);
                }
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "b3-button b3-button--outline syfe-links-history__undo";
                btn.textContent = "撤销此操作";
                btn.addEventListener("click", async () => {
                    btn.disabled = true;
                    await undoLinkBulkOperationWithNotice(op);
                    render();
                });
                head?.appendChild(btn);
            }
            listEl.appendChild(row);
        }
    };
    render();
}