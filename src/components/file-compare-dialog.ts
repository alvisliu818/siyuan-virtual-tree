// 文件比较与虚拟文档树查重对话框。
//
// 「重复文件与引用」页签：调用 utils/file-duplicates（只读）扫描虚拟文档树
// 挂载根，按内容 SHA-256 分组重复文件，并展示每个文件被哪些文件/思源文档
// 引用、可直接复制处理方案；组内任意副本可与保留文件打开公共差异视图。
// 「比较两个文件」页签：选两个文件后交给公共 diff-dialog（文本行级差异 /
// 二进制字节与 SHA-256 比较）。
import {Dialog, showMessage} from "siyuan";
import {openFilePicker} from "./file-picker";
import {openPluginDialog} from "./plugin-dialog";
import {navigateBacklink} from "./backlink-panel";
import {openFileDiffDialog} from "../diff/diff-dialog";
import {
    buildDuplicateGroupPlanMarkdown,
    formatDuplicateFileSize,
    scanDuplicateFilesInTree,
    type DuplicateFileEntry,
    type DuplicateFileScanResult,
} from "../utils/file-duplicates";
import {basename, dirname} from "../utils/path";
import {WORKSPACE_ROOT} from "../constants";

export interface FileCompareDialogOptions {
    initialTab?: "duplicates" | "compare";
    leftPath?: string;
    rightPath?: string;
    rootPath?: string;
}

const FILE_COMPARE_WINDOW_STATE_KEY = "syfe-filecompare-window-state-v1";

function persistFileCompareOptions(opts: FileCompareDialogOptions): void {
    try {
        localStorage.setItem(FILE_COMPARE_WINDOW_STATE_KEY, JSON.stringify({
            initialTab: opts.initialTab === "compare" ? "compare" : "duplicates",
            leftPath: opts.leftPath || "",
            rightPath: opts.rightPath || "",
            rootPath: opts.rootPath || "",
        }));
    } catch {
        // 忽略存储异常，分离窗口重建时使用默认页签
    }
}

/** 读取最近一次文件比较弹窗状态，供分离窗口工厂重建时恢复当前页签与左右路径。 */
export function readFileCompareWindowOptions(): FileCompareDialogOptions | undefined {
    try {
        const raw = localStorage.getItem(FILE_COMPARE_WINDOW_STATE_KEY);
        if (!raw) return undefined;
        const saved = JSON.parse(raw);
        const opts: FileCompareDialogOptions = {};
        if (saved?.initialTab === "compare" || saved?.initialTab === "duplicates") opts.initialTab = saved.initialTab;
        if (typeof saved?.leftPath === "string" && saved.leftPath) opts.leftPath = saved.leftPath;
        if (typeof saved?.rightPath === "string" && saved.rightPath) opts.rightPath = saved.rightPath;
        if (typeof saved?.rootPath === "string" && saved.rootPath) opts.rootPath = saved.rootPath;
        return opts;
    } catch {
        return undefined;
    }
}

function esc(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function planLabel(plan: DuplicateFileEntry["plan"]): string {
    return plan === "keep" ? "保留" : plan === "delete" ? "可删除" : "改引后删除";
}

function copyPlainText(text: string): Promise<void> {
    const fallback = (): Promise<void> => new Promise((resolve, reject) => {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            if (ok) resolve();
            else reject(new Error("浏览器拒绝写入剪贴板"));
        } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
        }
    });
    // 优先异步剪贴板；窗口失焦/权限拒写时退回 execCommand，避免按钮直接报失败
    if (navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text).catch(fallback);
    }
    return fallback();
}

function refLocation(ref: DuplicateFileEntry["refs"][number]): string {
    if (ref.kind === "siyuan-doc") {
        const doc = ref.docPath || ref.title || ref.sourcePath;
        const block = ref.blockId ? ` · 块 ${ref.blockId}` : "";
        return `${doc}${block}`;
    }
    return `${ref.sourcePath}${ref.lineNo ? `:${ref.lineNo}` : ""}`;
}

function buildCompareTabHTML(leftPath: string, rightPath: string): string {
    return `<div class="syfe-filecmp__cmp">
        <div class="syfe-filecmp__hint">选择两个文件比较内容。纯文本文件（Markdown/代码/配置/日志等）打开公共差异视图：并排/内联、只看改动、复制差异；图片、Office、媒体和其他二进制文件按字节与 SHA-256 比较。支持工作空间路径、系统绝对路径以及网盘/Git 等已接入的虚拟路径。</div>
        <div class="syfe-filecmp__cmprow">
            <span class="syfe-filecmp__cmp-label">左侧</span>
            <input class="b3-text-field fn__flex-1" data-role="cmp-left" value="${esc(leftPath)}" placeholder="/data/... 或 E:\\..." />
            <button class="b3-button b3-button--text" data-act="pick-left">选择…</button>
        </div>
        <div class="syfe-filecmp__cmprow">
            <span class="syfe-filecmp__cmp-label">右侧</span>
            <input class="b3-text-field fn__flex-1" data-role="cmp-right" value="${esc(rightPath)}" placeholder="/data/... 或 E:\\..." />
            <button class="b3-button b3-button--text" data-act="pick-right">选择…</button>
        </div>
        <div class="syfe-filecmp__cmpbar">
            <button class="b3-button b3-button--text" data-act="cmp-swap" title="交换左右两侧">⇄ 交换</button>
            <span class="syfe-filecmp__cmpstatus" data-role="cmp-status"></span>
            <span class="fn__flex-1"></span>
            <button class="b3-button b3-button--outline" data-act="cmp-go">开始比较</button>
        </div>
    </div>`;
}

export function openFileCompareDialog(plugin: any, opts?: FileCompareDialogOptions): Dialog {
    let currentTab: "duplicates" | "compare" = opts?.initialTab === "compare" ? "compare" : "duplicates";
    const initialLeft = opts?.leftPath || "";
    const initialRight = opts?.rightPath || "";
    let filterText = "";
    let result: DuplicateFileScanResult | null = null;
    let scanning = false;
    let scannedOnce = false;
    let scanToken = 0;
    persistFileCompareOptions({
        initialTab: currentTab,
        leftPath: initialLeft,
        rightPath: initialRight,
        rootPath: opts?.rootPath,
    });

    const dialog = openPluginDialog(plugin, {
        title: "文件比较与查重",
        className: "syfe-filecmp",
        factoryId: "fileCompare",
        width: "min(1120px, 96vw)",
        height: "86vh",
        content: `<div class="syfe-filecmp__tabs">
                <button class="syfe-filecmp__tab${currentTab === "duplicates" ? " is-active" : ""}" data-tab="duplicates">重复文件与引用</button>
                <button class="syfe-filecmp__tab${currentTab === "compare" ? " is-active" : ""}" data-tab="compare">比较两个文件</button>
            </div>
            <div class="syfe-filecmp__pane" data-pane="duplicates"${currentTab === "duplicates" ? "" : " hidden"}>
                <div class="syfe-filedup__hint">扫描虚拟文档树挂载的本地文件/文件夹（含合并挂载的各个源），按文件内容（SHA-256）完全一致分组；逐个列出引用这些文件的文本文件与思源文档，并给出保留 / 可删除 / 改引后删除的处理方案。只读分析，不会自动删除任何文件。</div>
                <div class="syfe-filedup__bar">
                    <button class="b3-button b3-button--outline" data-act="rescan">重新扫描</button>
                    <button class="b3-button b3-button--outline" data-act="copy-plan" disabled>复制处理方案</button>
                    <input class="b3-text-field fn__flex-1" data-role="filter" placeholder="按文件名、路径或引用来源筛选…" />
                </div>
                <div class="syfe-filedup__stats" data-role="stats">准备扫描…</div>
                <div class="syfe-filedup__list" data-role="list"><div class="syfe-filedup__empty">正在等待扫描…</div></div>
            </div>
            <div class="syfe-filecmp__pane" data-pane="compare"${currentTab === "compare" ? "" : " hidden"}>
                ${buildCompareTabHTML(initialLeft, initialRight)}
            </div>`,
        onMount: (dialog) => {
    const root = dialog.element;
    const q = <T extends HTMLElement = HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const statsEl = q(".syfe-filedup__stats");
    const listEl = q(".syfe-filedup__list");
    const filterEl = q<HTMLInputElement>('[data-role="filter"]');
    const rescanBtn = q<HTMLButtonElement>('[data-act="rescan"]');
    const copyPlanBtn = q<HTMLButtonElement>('[data-act="copy-plan"]');
    const paneDup = q('[data-pane="duplicates"]');
    const paneCmp = q('[data-pane="compare"]');
    const leftInput = q<HTMLInputElement>('[data-role="cmp-left"]');
    const rightInput = q<HTMLInputElement>('[data-role="cmp-right"]');
    const cmpStatus = q('[data-role="cmp-status"]');
    const cmpGoBtn = q<HTMLButtonElement>('[data-act="cmp-go"]');

    const refreshCompare = (): void => {
        const left = leftInput.value.trim();
        const right = rightInput.value.trim();
        cmpGoBtn.disabled = !left || !right;
        cmpStatus.textContent = left && right
            ? "将读取两侧内容并生成差异；不会修改任何文件。"
            : "两侧都填好或选好后才能开始比较。";
    };
    const syncWindowState = (): void => {
        persistFileCompareOptions({
            initialTab: currentTab,
            leftPath: leftInput.value,
            rightPath: rightInput.value,
            rootPath: opts?.rootPath,
        });
    };
    const pickRoot = (): string => {
        const left = leftInput.value.trim();
        if (left && !/^[a-z][a-z0-9+.-]*:\/\//i.test(left)) {
            const dir = dirname(left);
            if (dir) return dir;
        }
        if (left && /^[a-z][a-z0-9+.-]*:\/\//i.test(left)) {
            // 虚拟路径（bdpan:// / github:// 等）交给文件选择器自行定位
            return opts?.rootPath || WORKSPACE_ROOT;
        }
        return opts?.rootPath || WORKSPACE_ROOT;
    };

    const renderDuplicates = (): void => {
        if (!result) {
            statsEl.textContent = scanning ? "正在扫描…" : "尚未扫描";
            listEl.innerHTML = `<div class="syfe-filedup__empty">${scanning ? "正在收集虚拟文档树里的文件并比对内容…" : "点击「重新扫描」开始查重。"}</div>`;
            copyPlanBtn.disabled = true;
            return;
        }
        const notes: string[] = [];
        if (result.truncated) notes.push(`文件数达到上限 ${result.scanned}`);
        if (result.truncatedHashed) notes.push(`候选较多，已优先比对较大的 ${result.hashedCount} 个文件`);
        if (result.truncatedGroups) notes.push(`仅列出前 ${result.groups.length}/${result.totalGroups} 组`);
        if (result.skippedLarge) notes.push(`${result.skippedLarge} 个超大文件已跳过`);
        if (result.skippedEmpty) notes.push(`${result.skippedEmpty} 个空文件已跳过`);
        const kw = filterText.trim().toLowerCase();
        const matchRef = (ref: DuplicateFileEntry["refs"][number]): boolean => {
            if (!kw) return true;
            return [ref.title, ref.sourcePath, ref.docPath, ref.snippet, ref.blockId]
                .some(v => String(v || "").toLowerCase().includes(kw));
        };
        const matchGroup = (group: DuplicateFileScanResult["groups"][number]): boolean => {
            if (!kw) return true;
            return group.files.some(f =>
                f.path.toLowerCase().includes(kw)
                || f.path.toLowerCase().split(/[\\/]/).pop()?.includes(kw)
                || f.reason.toLowerCase().includes(kw)
                || f.refs.some(matchRef));
        };
        const shown = result.groups.map((g, gi) => ({g, gi})).filter(({g}) => matchGroup(g));
        statsEl.textContent = `扫描 ${result.scanned} 个文件，发现 ${result.totalGroups} 组内容完全相同（${result.totalDuplicateFiles} 份）`
            + (result.reclaimableBytes > 0 ? ` · 最多可释放 ${formatDuplicateFileSize(result.reclaimableBytes)}` : "")
            + (kw ? ` · 筛选匹配 ${shown.length}/${result.groups.length} 组` : "")
            + (notes.length ? ` · 注意：${notes.join("；")}` : "");
        copyPlanBtn.disabled = !result.planMarkdown;
        if (!result.groups.length) {
            listEl.innerHTML = `<div class="syfe-filedup__empty">${result.scanned ? "没有发现内容完全相同的文件。" : "当前虚拟文档树没有可扫描的本地挂载根，请先在虚拟文档树挂载文件或文件夹。"}</div>`;
            return;
        }
        if (!shown.length) {
            listEl.innerHTML = `<div class="syfe-filedup__empty">没有匹配筛选条件的重复文件组。</div>`;
            return;
        }
        listEl.innerHTML = shown.map(({g, gi}) => {
            const name = basename(g.keepPath) || "未命名文件";
            const filesHTML = g.files.map((file, fi) => {
                const refsHTML = file.refs.length === 0
                    ? `<div class="syfe-filedup__norefs">没有找到引用这个文件的文本文件或思源文档。</div>`
                    : `<details class="syfe-filedup__refs"${file.plan === "repoint" ? " open" : ""}>
                        <summary>被 ${file.refs.length} 处引用（${file.refSourceCount} 个来源）<span class="syfe-filedup__refhint">点击引用可定位</span></summary>
                        <div class="syfe-filedup__reflist">
                            ${file.refs.slice(0, 60).map((ref, ri) => `
                                <button class="syfe-filedup__ref" data-act="goto-ref" data-gi="${gi}" data-fi="${fi}" data-ri="${ri}" title="${esc(refLocation(ref))}">
                                    <span class="syfe-filedup__refkind syfe-filedup__refkind--${ref.kind === "siyuan-doc" ? "doc" : "file"}">${ref.kind === "siyuan-doc" ? "思源文档" : "文件"}</span>
                                    <span class="syfe-filedup__reftitle">${esc(ref.title || ref.sourcePath || "未命名来源")}</span>
                                    <span class="syfe-filedup__refloc">${esc(refLocation(ref))}</span>
                                    ${ref.snippet ? `<span class="syfe-filedup__refsnippet">${esc(ref.snippet)}</span>` : ""}
                                </button>`).join("")}
                            ${file.refs.length > 60 ? `<div class="syfe-filedup__refmore">…另有 ${file.refs.length - 60} 处引用未展示，可复制处理方案查看摘要或到引用面板查看全部。</div>` : ""}
                        </div>
                    </details>`;
                return `<div class="syfe-filedup__file syfe-filedup__file--${file.plan}">
                    <div class="syfe-filedup__fmain">
                        <span class="syfe-filedup__plan syfe-filedup__plan--${file.plan}">${planLabel(file.plan)}</span>
                        <div class="syfe-filedup__fpathbox">
                            <div class="syfe-filedup__fpath" title="${esc(file.path)}">${esc(file.path)}</div>
                            <div class="syfe-filedup__fmeta">${esc(file.reason)}${file.updated ? ` · 修改时间 ${esc(file.updated)}` : ""}</div>
                        </div>
                        <div class="syfe-filedup__factions">
                            <button class="b3-button b3-button--text" data-act="compare-file" data-gi="${gi}" data-file="${esc(file.path)}" title="${file.plan === "keep" ? "与组内其它副本比较差异" : "与保留文件比较差异"}">比较</button>
                            <button class="b3-button b3-button--text" data-act="open-file" data-file="${esc(file.path)}" title="打开文件">打开</button>
                        </div>
                    </div>
                    ${refsHTML}
                </div>`;
            }).join("");
            return `<div class="syfe-filedup__group">
                <div class="syfe-filedup__ghead">
                    <div class="syfe-filedup__gtitle" title="${esc(name)}">
                        <span class="syfe-filedup__gname">${esc(name)}</span>
                        <span class="syfe-filedup__gbadge">${g.files.length} 份 · 每份 ${formatDuplicateFileSize(g.size)} · 最多可省 ${formatDuplicateFileSize(g.reclaimableBytes)}</span>
                    </div>
                    <button class="b3-button b3-button--text" data-act="copy-group" data-gi="${gi}">复制本组方案</button>
                </div>
                <div class="syfe-filedup__gplan">${esc(g.summary)}</div>
                <div class="syfe-filedup__files">${filesHTML}</div>
            </div>`;
        }).join("");
    };

    const runScan = async (): Promise<void> => {
        if (scanning) return;
        const token = ++scanToken;
        scanning = true;
        rescanBtn.disabled = true;
        copyPlanBtn.disabled = true;
        statsEl.textContent = "正在收集虚拟文档树挂载根…";
        listEl.innerHTML = `<div class="syfe-filedup__empty">正在扫描虚拟文档树并比对文件内容（只读）…</div>`;
        try {
            const res = await scanDuplicateFilesInTree({
                onProgress: (p) => {
                    if (token !== scanToken) return;
                    statsEl.textContent = p.message;
                },
            });
            if (token !== scanToken) return;
            result = res;
            scannedOnce = true;
            renderDuplicates();
        } catch (e) {
            if (token !== scanToken) return;
            statsEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            listEl.innerHTML = `<div class="syfe-filedup__empty">扫描失败：${esc((e as Error)?.message || String(e))}</div>`;
            showMessage(`重复文件扫描失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            if (token === scanToken) {
                scanning = false;
                rescanBtn.disabled = false;
                copyPlanBtn.disabled = !result?.planMarkdown;
            }
        }
    };

    rescanBtn.addEventListener("click", () => void runScan());
    copyPlanBtn.addEventListener("click", () => {
        if (!result?.planMarkdown) return;
        void copyPlainText(result.planMarkdown)
            .then(() => showMessage("已复制重复文件处理方案", 2500, "info"))
            .catch(e => showMessage(`复制失败：${(e as Error)?.message || e}`, 3500, "error"));
    });
    filterEl.addEventListener("input", () => {
        filterText = filterEl.value;
        renderDuplicates();
    });

    listEl.addEventListener("click", (ev) => {
        const target = (ev.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        if (!target || !listEl.contains(target) || !result) return;
        const act = target.dataset.act || "";
        const gi = Number(target.dataset.gi);
        const group = Number.isInteger(gi) ? result.groups[gi] : null;
        if (act === "copy-group" && group) {
            const text = buildDuplicateGroupPlanMarkdown(group, gi + 1);
            void copyPlainText(text)
                .then(() => showMessage("已复制本组处理方案", 2500, "info"))
                .catch(e => showMessage(`复制失败：${(e as Error)?.message || e}`, 3500, "error"));
        } else if (act === "compare-file" && group) {
            const path = target.dataset.file || "";
            if (!path) return;
            if (path === group.keepPath) {
                const other = group.files.find(f => f.path !== group.keepPath);
                if (other) openFileDiffDialog(group.keepPath, other.path);
            } else {
                openFileDiffDialog(group.keepPath, path);
            }
        } else if (act === "open-file") {
            const path = target.dataset.file || "";
            if (!path) return;
            Promise.resolve(plugin?.openFile?.(path)).catch((e: any) => {
                showMessage(`打开失败：${e?.message || e}`, 4000, "error");
            });
        } else if (act === "goto-ref" && group) {
            const fi = Number(target.dataset.fi);
            const ri = Number(target.dataset.ri);
            const file = group.files[fi];
            const ref = file?.refs[ri];
            if (!ref) return;
            try {
                navigateBacklink(plugin as any, ref);
            } catch (e) {
                showMessage(`定位引用失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        }
    });

    root.querySelectorAll<HTMLElement>("[data-tab]").forEach(tab => {
        tab.addEventListener("click", () => {
            const next = tab.dataset.tab === "compare" ? "compare" : "duplicates";
            currentTab = next;
            syncWindowState();
            root.querySelectorAll<HTMLElement>("[data-tab]").forEach(t => t.classList.toggle("is-active", t === tab));
            paneDup.hidden = next !== "duplicates";
            paneCmp.hidden = next !== "compare";
            if (next === "duplicates" && !scannedOnce && !scanning) void runScan();
            if (next === "compare") {
                if (leftInput.value.trim() && !rightInput.value.trim()) rightInput.focus();
                else leftInput.focus();
            }
        });
    });

    const bindPick = (btn: HTMLElement, input: HTMLInputElement, title: string): void => {
        btn.addEventListener("click", () => {
            openFilePicker({
                rootPath: pickRoot(),
                title,
                onPick: (path) => {
                    input.value = path;
                    refreshCompare();
                    syncWindowState();
                },
            });
        });
    };
    const pickLeftBtn = root.querySelector<HTMLElement>('[data-act="pick-left"]');
    const pickRightBtn = root.querySelector<HTMLElement>('[data-act="pick-right"]');
    if (pickLeftBtn) bindPick(pickLeftBtn, leftInput, "选择左侧文件");
    if (pickRightBtn) bindPick(pickRightBtn, rightInput, "选择右侧文件");
    leftInput.addEventListener("input", () => {
        refreshCompare();
        syncWindowState();
    });
    rightInput.addEventListener("input", () => {
        refreshCompare();
        syncWindowState();
    });
    root.querySelector('[data-act="cmp-swap"]')?.addEventListener("click", () => {
        const t = leftInput.value;
        leftInput.value = rightInput.value;
        rightInput.value = t;
        refreshCompare();
        syncWindowState();
    });
    cmpGoBtn.addEventListener("click", () => {
        const left = leftInput.value.trim();
        const right = rightInput.value.trim();
        if (!left || !right) return;
        dialog.destroy();
        openFileDiffDialog(left, right);
    });

    refreshCompare();
    syncWindowState();
    if (currentTab === "duplicates") void runScan();
    else if (initialLeft && !initialRight) setTimeout(() => rightInput.focus(), 0);
        },
    });
    return dialog;
}

/** 快捷入口：直接打开「重复文件与引用」页签 */
export function openDuplicateFilesDialog(plugin: any): Dialog {
    return openFileCompareDialog(plugin, {initialTab: "duplicates"});
}