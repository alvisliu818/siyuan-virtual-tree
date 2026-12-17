// 链接格式转换面板(better-markdown-links 的文件/文件夹/全库入口)
// 先预览再写回;写回前把原文件备份到 /data/trash/links-convert/<时间>。
import {Dialog, showMessage} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {basename, dirname} from "../utils/path";
import {clearWikilinkIndex, collectScanRoots, normPath, walkFiles} from "../utils/wikilink";
import {buildRefIndex, convertLinks, parseExcludeTargets, type LinkConvertMode} from "../utils/links-convert";
import {clearAutoLinkIndexCache, loadAutoLinkConfig, rememberLinkIndex, saveAutoLinkConfig} from "../utils/links-auto";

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
    {value: "toRelative", label: "Markdown 改相对路径", hint: "只把链接目标改写成相对当前文件的路径，写法不变"},
    {value: "toAbsolute", label: "Markdown 改绝对路径", hint: "链接目标改写成内核根路径 /data/…，不受当前文件位置影响"},
    {value: "toShortest", label: "Markdown 改最短路径", hint: "同名文件全库唯一时只写文件名；否则退回相对路径"},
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

export function openLinkConvertDialog(path: string): void {
    const dialog = new Dialog({
        title: `转换链接：${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-links">
            <div class="syfe-orphan__hint">只转换正文中的链接；frontmatter、围栏代码、行内代码保持原样。先在下方预览，确认后写回；批量转换会先逐个备份原文件。</div>
            <div class="syfe-links__scope">
                <span class="syfe-orphan__status">范围</span>
                <select class="b3-select" id="syfe-links-scope">
                    <option value="file">当前文件</option>
                    <option value="folder">当前文件夹（含子目录 .md）</option>
                    <option value="vault">整个库（全部 .md）</option>
                </select>
                <span class="syfe-orphan__status" id="syfe-links-scopeinfo"></span>
            </div>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-fm" /> 同时转换 frontmatter（YAML 属性）里的链接</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-auto" /> 保存 Markdown 时自动按所选模式转换（Ctrl/Cmd+S，默认关闭）</label>
            <label class="syfe-links__fm"><input type="checkbox" id="syfe-links-dot" /> 相对路径前加 ./（如 [x](./a.md)）</label>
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
                <button class="b3-button b3-button--text" id="syfe-links-cancel">取消</button>
                <button class="b3-button b3-button--outline" id="syfe-links-save" disabled>转换并保存</button>
            </div>
        </div>`,
        width: "900px",
        height: "760px",
    });

    const modesEl = dialog.element.querySelector(".syfe-links__modes") as HTMLElement;
    const scopeEl = dialog.element.querySelector("#syfe-links-scope") as HTMLSelectElement;
    const fmEl = dialog.element.querySelector("#syfe-links-fm") as HTMLInputElement;
    const autoEl = dialog.element.querySelector("#syfe-links-auto") as HTMLInputElement;
    const dotEl = dialog.element.querySelector("#syfe-links-dot") as HTMLInputElement;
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
    let autoEnabled = autoCfg.enabled;
    let excludeText = autoCfg.excludeTargets || "";
    let leadingDot = autoCfg.leadingDot === true;
    let includePaths = autoCfg.includePaths || "";
    let excludePaths = autoCfg.excludePaths || "";
    let embedAliasWithExtension = autoCfg.embedAliasWithExtension === true;
    let allowEmptyEmbedAlias = autoCfg.allowEmptyEmbedAlias !== false;
    let appendFileNameWhenDemotingEmbeds = autoCfg.appendFileNameWhenDemotingEmbeds === true;
    const persistOptions = (): void => {
        saveAutoLinkConfig({
            enabled: autoEnabled,
            mode,
            includeFrontmatter,
            excludeTargets: excludeText,
            leadingDot,
            includePaths,
            excludePaths,
            embedAliasWithExtension,
            allowEmptyEmbedAlias,
            appendFileNameWhenDemotingEmbeds,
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
    });
    let scope: ConvertScope = "file";
    let targets: string[] = [path];
    let entries: ConvertEntry[] = [];
    let changes = 0;
    let ready = false;
    let loadSeq = 0;
    let index: Awaited<ReturnType<typeof buildRefIndex>> | null = null;
    const textCache = new Map<string, string>();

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
            previewEl.textContent = `${list}${more}\n\n—— 首个文件预览：${entries[0].path} ——\n${entries[0].converted.slice(0, 4000)}`;
        }
        saveBtn.disabled = !ready;
        statusEl.textContent = scope === "file"
            ? `预览：将修改 ${changes} 处链接`
            : `预览：将修改 ${entries.length} 个文件，共 ${changes} 处链接`;
    };

    const convertLoaded = () => {
        if (!ready || !index) return;
        const found: ConvertEntry[] = [];
        let total = 0;
        for (const p of targets) {
            const orig = textCache.get(p);
            if (orig === undefined) continue;
            // 不含任何链接语法的文件直接跳过，批量时省一次正则扫描
            if (!orig.includes("[[") && !orig.includes("](")) continue;
            const r = convertLinks(orig, p, mode, index, includeFrontmatter, convertOptions());
            if (r.changes > 0 && r.content !== orig) {
                found.push({path: p, original: orig, converted: r.content, changes: r.changes});
                total += r.changes;
            }
        }
        entries = found;
        changes = total;
        renderPreview();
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
                convertLoaded();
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
            convertLoaded();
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
            convertLoaded();
        });
        const text = document.createElement("span");
        text.innerHTML = `<b>${m.label}</b><br><span class="syfe-orphan__status">${m.hint}</span>`;
        label.append(radio, text);
        modesEl.appendChild(label);
    }

    scopeEl.addEventListener("change", () => {
        scope = scopeEl.value === "folder" ? "folder" : scopeEl.value === "vault" ? "vault" : "file";
        void loadScope();
    });
    fmEl.checked = includeFrontmatter;
    autoEl.checked = autoEnabled;
    dotEl.checked = leadingDot;
    excludeEl.value = excludeText;
    includePathEl.value = includePaths;
    excludePathEl.value = excludePaths;
    embedExtEl.checked = embedAliasWithExtension;
    emptyAliasEl.checked = allowEmptyEmbedAlias;
    appendNameEl.checked = appendFileNameWhenDemotingEmbeds;
    fmEl.addEventListener("change", () => {
        includeFrontmatter = fmEl.checked;
        persistOptions();
        convertLoaded();
    });
    dotEl.addEventListener("change", () => {
        leadingDot = dotEl.checked;
        persistOptions();
        convertLoaded();
    });
    excludeEl.addEventListener("change", () => {
        excludeText = excludeEl.value;
        persistOptions();
        convertLoaded();
    });
    includePathEl.addEventListener("change", () => {
        includePaths = includePathEl.value;
        persistOptions();
        convertLoaded();
    });
    excludePathEl.addEventListener("change", () => {
        excludePaths = excludePathEl.value;
        persistOptions();
        convertLoaded();
    });
    embedExtEl.addEventListener("change", () => {
        embedAliasWithExtension = embedExtEl.checked;
        persistOptions();
        convertLoaded();
    });
    emptyAliasEl.addEventListener("change", () => {
        allowEmptyEmbedAlias = emptyAliasEl.checked;
        persistOptions();
        convertLoaded();
    });
    appendNameEl.addEventListener("change", () => {
        appendFileNameWhenDemotingEmbeds = appendNameEl.checked;
        persistOptions();
        convertLoaded();
    });
    autoEl.addEventListener("change", () => {
        autoEnabled = autoEl.checked;
        persistOptions();
        const m = MODES.find(x => x.value === mode);
        showMessage(
            autoEnabled
                ? `已开启：保存 Markdown 时自动按「${m?.label || mode}」转换（首次会建立文件索引）`
                : "已关闭保存 Markdown 时自动转换",
            3000,
            "info",
        );
    });

    dialog.element.querySelector("#syfe-links-cancel")?.addEventListener("click", () => dialog.destroy());
    saveBtn.addEventListener("click", async () => {
        if (!entries.length) return;
        saveBtn.disabled = true;
        try {
            const backupDir = `/data/trash/links-convert/${stamp()}`;
            await ensureDir(backupDir);
            for (const entry of entries) {
                const flat = entry.path.replace(/^\/+/, "").replace(/[:\\/*?"<>|]/g, "_");
                await writeFile(`${backupDir}/${flat}`, entry.original);
            }
            for (const entry of entries) {
                await writeFile(entry.path, entry.converted);
                textCache.set(entry.path, entry.converted);
            }
            clearWikilinkIndex();
            clearAutoLinkIndexCache();
            try {
                window.dispatchEvent(new CustomEvent("syfe:files-changed"));
            } catch {
                // ignore
            }
            const summary = entries.length === 1
                ? `已转换 ${changes} 处链接：${entries[0].path}`
                : `已转换 ${entries.length} 个文件，共 ${changes} 处链接`;
            showMessage(summary, 3500, "info");
            dialog.destroy();
        } catch (e) {
            saveBtn.disabled = false;
            showMessage(`保存失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });

    void (async () => {
        try {
            original = await readTextFile(path);
            textCache.set(path, original);
            index = await buildRefIndex();
            rememberLinkIndex(index);
            ready = true;
            convertLoaded();
        } catch (e) {
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
    })();
}