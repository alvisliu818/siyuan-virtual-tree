// Git 三窗格冲突合并对话框（obsidian-git 冲突侧栏 / 三窗格合并视图按功能并入）。
// 左侧显示冲突文件与当前文件的逐块导航；主区域显示本地/共同祖先/传入三窗格，
// 支持逐块选择、全部采用某侧、手动编辑解决后的完整文本，并保存后直接暂存。
import {Dialog, showMessage} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {gitLocalStage} from "../api/git-local";
import {
    conflictChoiceLabel,
    parseConflictBlocks,
    resolveConflictBlocksByChoices,
    type ConflictBlock,
    type ConflictChoice,
} from "../utils/git-conflict";

function esc(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export interface GitConflictDialogOptions {
    /** Git 仓库根目录（真实磁盘路径）。 */
    root: string;
    /** 冲突文件相对仓库根的路径列表。 */
    paths: string[];
    initialPath?: string;
    onDone?(): void;
}

function joinRepoPath(root: string, rel: string): string {
    const base = String(root || "").replace(/[\\/]+$/, "");
    return `${base.replace(/\\/g, "/")}/${String(rel || "").replace(/^\/+/, "")}`;
}

export function openGitConflictDialog(plugin: any, opts: GitConflictDialogOptions): Dialog {
    const root = String(opts.root || "");
    const paths = (opts.paths || []).map(p => String(p || "").replace(/^\/+/, "")).filter(Boolean);
    let currentPath = opts.initialPath && paths.includes(opts.initialPath.replace(/^\/+/, ""))
        ? opts.initialPath.replace(/^\/+/, "")
        : (paths[0] || "");

    let fileText = "";
    let loadError = "";
    let blocks: ConflictBlock[] = [];
    let choices: ConflictChoice[] = [];
    let activeBlock = 0;
    let manualEdited = false;
    let manualValue = "";
    let saving = false;

    const dialog = new Dialog({
        title: "三窗格合并冲突",
        width: "1120px",
        content: `<div class="syfe-gitconf">
            <aside class="syfe-gitconf__side">
                <div class="syfe-gitconf__side-title" data-role="file-count"></div>
                <div class="syfe-gitconf__files" data-role="files"></div>
                <div class="syfe-gitconf__side-title syfe-gitconf__side-title--blocks">当前文件冲突块</div>
                <div class="syfe-gitconf__blocks" data-role="blocks"></div>
            </aside>
            <section class="syfe-gitconf__main">
                <div class="syfe-gitconf__head">
                    <div class="syfe-gitconf__title" data-role="title"></div>
                    <div class="syfe-gitconf__nav">
                        <button type="button" class="syfe-gitconf__btn" data-act="prev">上一处</button>
                        <span class="syfe-gitconf__pos" data-role="pos"></span>
                        <button type="button" class="syfe-gitconf__btn" data-act="next">下一处</button>
                        <span class="syfe-gitconf__spacer"></span>
                        <button type="button" class="syfe-gitconf__btn" data-global-choice="ours">全部采用本地</button>
                        <button type="button" class="syfe-gitconf__btn" data-global-choice="theirs">全部采用传入</button>
                    </div>
                </div>
                <div class="syfe-gitconf__panes" data-role="panes"></div>
                <div class="syfe-gitconf__choices" data-role="choices"></div>
                <div class="syfe-gitconf__result-head">
                    <span class="syfe-gitconf__result-title">解决后的完整文本</span>
                    <span class="syfe-gitconf__result-state" data-role="result-state"></span>
                    <button type="button" class="syfe-gitconf__btn" data-act="reset-result">重置为逐块结果</button>
                </div>
                <textarea class="syfe-gitconf__result" data-role="result" spellcheck="false"></textarea>
                <div class="syfe-gitconf__foot">
                    <span class="syfe-gitconf__hint">保存后会写入工作区文件并自动执行 git add（标记为已解决）。</span>
                    <span class="syfe-gitconf__spacer"></span>
                    <button type="button" class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                    <button type="button" class="b3-button b3-button--text" data-act="save">保存并暂存</button>
                </div>
            </section>
        </div>`,
    });

    const $ = <T extends HTMLElement = HTMLElement>(sel: string): T | null => dialog.element.querySelector(sel) as T | null;
    const filesEl = $("[data-role=files]")!;
    const fileCountEl = $("[data-role=file-count]")!;
    const blocksEl = $("[data-role=blocks]")!;
    const titleEl = $("[data-role=title]")!;
    const posEl = $("[data-role=pos]")!;
    const panesEl = $("[data-role=panes]")!;
    const choicesEl = $("[data-role=choices]")!;
    const resultArea = $<HTMLTextAreaElement>("[data-role=result]")!;
    const resultStateEl = $("[data-role=result-state]")!;
    const prevBtn = $<HTMLButtonElement>("[data-act=prev]")!;
    const nextBtn = $<HTMLButtonElement>("[data-act=next]")!;
    const saveBtn = $<HTMLButtonElement>("[data-act=save]")!;

    const computedResult = (): string => {
        if (manualEdited) return manualValue;
        if (!blocks.length) return fileText;
        return resolveConflictBlocksByChoices(fileText, blocks, choices);
    };

    const renderResult = () => {
        resultArea.value = computedResult();
        resultArea.disabled = !!loadError;
        resultArea.placeholder = loadError ? "文件无法读取，不能在此合并" : "合并后的完整文本";
        resultStateEl.textContent = loadError
            ? "读取失败"
            : manualEdited ? "已手动编辑（重新选择方案会覆盖手动修改）" : `按逐块方案生成 · 剩余冲突标记 ${blocks.filter((_, i) => !choices[i]).length}`;
    };

    const renderFiles = () => {
        fileCountEl.textContent = `冲突文件（${paths.length}）`;
        filesEl.innerHTML = paths.map(p =>
            `<button type="button" class="syfe-gitconf__file${p === currentPath ? " is-active" : ""}" data-file="${esc(p)}" title="${esc(p)}">${esc(p)}</button>`
        ).join("") || `<div class="syfe-gitconf__empty">没有冲突文件</div>`;
        blocksEl.innerHTML = blocks.length
            ? blocks.map((_, i) => {
                const choice = choices[i];
                return `<button type="button" class="syfe-gitconf__block${i === activeBlock ? " is-active" : ""}" data-block="${i}">
                    <span>冲突块 ${i + 1}</span>
                    <span class="syfe-gitconf__block-choice">${choice ? esc(conflictChoiceLabel(choice).split("（")[0]) : "未解决"}</span>
                </button>`;
            }).join("")
            : `<div class="syfe-gitconf__empty">${loadError ? "无法读取文件" : "没有可解析的冲突块"}</div>`;
    };

    const renderHead = () => {
        titleEl.textContent = currentPath || "（未选择文件）";
        titleEl.title = currentPath;
        const hasBlocks = blocks.length > 0;
        posEl.textContent = hasBlocks ? `冲突 ${activeBlock + 1} / ${blocks.length}` : (loadError ? "读取失败" : "无冲突标记");
        prevBtn.disabled = !hasBlocks;
        nextBtn.disabled = !hasBlocks;
        saveBtn.disabled = saving || !!loadError || !currentPath;
        saveBtn.textContent = saving ? "保存中…" : "保存并暂存";
    };

    const renderPanes = () => {
        if (loadError) {
            panesEl.innerHTML = `<div class="syfe-gitconf__notice syfe-gitconf__notice--error">${esc(loadError)}</div>`;
            return;
        }
        if (!blocks.length) {
            panesEl.innerHTML = `<div class="syfe-gitconf__notice">此文件没有 <<<<<<< / ======= / >>>>>>> 冲突标记，可直接在下方编辑完整文本后保存暂存。</div>`;
            return;
        }
        const block = blocks[activeBlock] || blocks[0];
        const hasBase = block.base !== undefined;
        panesEl.innerHTML = `
            <div class="syfe-gitconf__pane syfe-gitconf__pane--ours">
                <div class="syfe-gitconf__pane-title">本地（ours）</div>
                <pre>${esc(block.ours)}</pre>
            </div>
            <div class="syfe-gitconf__pane syfe-gitconf__pane--base">
                <div class="syfe-gitconf__pane-title">共同祖先（base）</div>
                <pre>${hasBase ? esc(block.base) : `<span class="syfe-gitconf__missing">（双向冲突无共同祖先）</span>`}</pre>
            </div>
            <div class="syfe-gitconf__pane syfe-gitconf__pane--theirs">
                <div class="syfe-gitconf__pane-title">传入（theirs）</div>
                <pre>${esc(block.theirs)}</pre>
            </div>`;
    };

    const renderChoices = () => {
        if (!blocks.length) {
            choicesEl.innerHTML = "";
            return;
        }
        const block = blocks[activeBlock] || blocks[0];
        const hasBase = block.base !== undefined;
        const current = choices[activeBlock] || "ours";
        const btn = (choice: ConflictChoice, label: string, disabled = false, reason = "") =>
            `<button type="button" class="syfe-gitconf__choice${current === choice ? " is-active" : ""}" data-choice="${choice}"${disabled ? " disabled" : ""} title="${esc(reason || label)}">${esc(label)}</button>`;
        choicesEl.innerHTML = `
            <span class="syfe-gitconf__choices-label">冲突块 ${activeBlock + 1}：</span>
            ${btn("ours", "保留本地")}
            ${btn("theirs", "保留传入")}
            ${btn("both", "两者都保留")}
            ${btn("base", "保留共同祖先", !hasBase, hasBase ? "保留共同祖先内容" : "双向冲突不包含共同祖先，无法保留 base")}`;
    };

    const renderAll = () => {
        renderFiles();
        renderHead();
        renderPanes();
        renderChoices();
        renderResult();
    };

    const loadFile = async (relPath: string) => {
        currentPath = relPath;
        fileText = "";
        loadError = "";
        blocks = [];
        choices = [];
        activeBlock = 0;
        manualEdited = false;
        manualValue = "";
        try {
            fileText = String(await readTextFile(joinRepoPath(root, relPath)) || "");
        } catch (e: any) {
            loadError = `无法读取 ${relPath}：${e?.message || e}（文件可能已删除或为二进制）`;
        }
        blocks = parseConflictBlocks(fileText);
        choices = blocks.map(() => "ours" as ConflictChoice);
        renderAll();
    };

    // 事件委托：文件/冲突块切换、逐块与全部方案、手动编辑、保存。
    dialog.element.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement;
        const fileBtn = target.closest("[data-file]") as HTMLElement | null;
        if (fileBtn && !saving) {
            const rel = fileBtn.dataset.file || "";
            if (rel && rel !== currentPath) void loadFile(rel);
            return;
        }
        const blockBtn = target.closest("[data-block]") as HTMLElement | null;
        if (blockBtn) {
            activeBlock = Math.max(0, Math.min(blocks.length - 1, Number(blockBtn.dataset.block) || 0));
            renderAll();
            return;
        }
        const choiceBtn = target.closest("[data-choice]") as HTMLButtonElement | null;
        if (choiceBtn && !choiceBtn.disabled && blocks.length) {
            const choice = choiceBtn.dataset.choice as ConflictChoice;
            if (choice === "base" && (blocks[activeBlock]?.base === undefined)) return;
            choices[activeBlock] = choice;
            manualEdited = false;
            manualValue = "";
            renderFiles();
            renderChoices();
            renderResult();
            return;
        }
        const globalBtn = target.closest("[data-global-choice]") as HTMLElement | null;
        if (globalBtn && blocks.length) {
            const choice = globalBtn.dataset.globalChoice === "theirs" ? "theirs" : "ours";
            choices = blocks.map(() => choice as ConflictChoice);
            manualEdited = false;
            manualValue = "";
            renderFiles();
            renderChoices();
            renderResult();
            return;
        }
        const actBtn = target.closest("[data-act]") as HTMLElement | null;
        if (!actBtn) return;
        const act = actBtn.dataset.act;
        if (act === "cancel") {
            dialog.destroy();
            return;
        }
        if (act === "prev" || act === "next") {
            if (!blocks.length) return;
            const delta = act === "next" ? 1 : -1;
            activeBlock = (activeBlock + delta + blocks.length) % blocks.length;
            renderAll();
            return;
        }
        if (act === "reset-result") {
            manualEdited = false;
            manualValue = "";
            renderResult();
            return;
        }
        if (act === "save") {
            if (saving || loadError || !currentPath) return;
            void (async () => {
                saving = true;
                renderHead();
                const content = resultArea.value;
                try {
                    await writeFile(joinRepoPath(root, currentPath), content);
                    await gitLocalStage(root, [currentPath]);
                    saving = false;
                    renderHead();
                    showMessage(`已保存合并结果并暂存：${currentPath}`, 2800, "info");
                    dialog.destroy();
                    opts.onDone?.();
                } catch (e: any) {
                    saving = false;
                    renderHead();
                    showMessage(`保存/暂存失败：${e?.message || e}`, 4200, "error");
                }
            })();
        }
    });

    dialog.element.addEventListener("input", (ev) => {
        const target = ev.target as HTMLElement;
        if (target !== resultArea) return;
        manualEdited = true;
        manualValue = resultArea.value;
        resultStateEl.textContent = "已手动编辑（重新选择方案会覆盖手动修改）";
    });

    if (currentPath) void loadFile(currentPath);
    else renderAll();
    return dialog;
}