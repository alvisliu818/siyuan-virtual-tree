// 通用差异对比:任何模块都能用同一套对话框比较两段文本/两个文件。
//
// 用法:
//   openTextDiffDialog({title, left: {label, load}, right: {label, load}})
//   openFileDiffDialog("/data/a.md", "/data/b.md")
//   openFileDiffPicker({leftPath})   // 文件树右键/命令面板:选另一个文件
//
// 版本历史与 OneDrive 冲突仍然走自己的业务对话框,但差异算法/渲染都来自
// ../diff/text-diff 与 ./diff-view,不再各写一套。

import {Dialog, showMessage} from "siyuan";
import {readTextFile, readBinaryFile} from "../api/file";
import {BINARY_EXTENSIONS, WORKSPACE_ROOT, isMediaFile, isOfficeFile} from "../constants";
import {basename, dirname, extname} from "../utils/path";
import {openFilePicker} from "../components/file-picker";
import {computeBinaryDiff, binaryDiffHTML, type BinaryDiffResult} from "./binary-diff";
import {
    computeTextDiff,
    diffMessageHTML,
    diffStatsText,
    renderDiffView,
    type DiffMode,
    type DiffResult,
} from "./diff-view";
import {formatDiffText, type DiffOp} from "./text-diff";

const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_BINARY_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 6000;

export interface DiffSource {
    /** 顶部显示的名称(通常是文件路径或版本标签) */
    label: string;
    /** 名称下面的补充说明,如「磁盘当前内容」「历史版本」 */
    detail?: string;
    /** 惰性取内容:每次重新比较/交换时调用,短文本可直接返回字符串 */
    load: () => Promise<string> | string;
}

export interface TextDiffDialogOptions {
    title: string;
    left: DiffSource;
    right: DiffSource;
    mode?: DiffMode;
    onlyChanges?: boolean;
    subtitle?: string;
    maxRows?: number;
}

function esc(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function lineCount(text: string): number {
    return text.length ? text.split(/\r?\n/).length : 0;
}

function sourceHeadHTML(source: DiffSource, side: "left" | "right"): string {
    return `<div class="syfe-diffdlg__side syfe-diffdlg__side--${side}" title="${esc(source.label)}">
        <b>${esc(source.label)}</b>
        ${source.detail ? `<span>${esc(source.detail)}</span>` : ""}
    </div>`;
}

/**
 * 打开通用文本差异对话框。两侧内容按需加载,支持交换、并排/内联、
 * 只看改动与复制差异,长文本自动截断。
 */
export function openTextDiffDialog(opts: TextDiffDialogOptions): Dialog {
    let left = opts.left;
    let right = opts.right;
    let mode: DiffMode = opts.mode === "inline" ? "inline" : "side";
    let onlyChanges = opts.onlyChanges === true;
    let ops: DiffOp[] = [];
    let result: DiffResult | null = null;
    let leftText = "";
    let rightText = "";
    let token = Symbol();

    const dialog = new Dialog({
        title: opts.title,
        width: "min(1180px, 94vw)",
        height: "82vh",
        content: `<div class="b3-dialog__content syfe-diffdlg">
            ${opts.subtitle ? `<div class="syfe-diffdlg__sub">${esc(opts.subtitle)}</div>` : ""}
            <div class="syfe-diffdlg__head">
                ${sourceHeadHTML(left, "left")}
                <button class="b3-button b3-button--text syfe-diffdlg__swap" id="syfe-diffdlg-swap" title="交换左右两侧">⇄</button>
                ${sourceHeadHTML(right, "right")}
            </div>
            <div class="syfe-diffdlg__bar">
                <button class="b3-button b3-button--text" id="syfe-diffdlg-mode"></button>
                <label class="syfe-diffdlg__chk"><input type="checkbox" id="syfe-diffdlg-only"${onlyChanges ? " checked" : ""} /> 只看改动</label>
                <span class="syfe-diffdlg__stats" id="syfe-diffdlg-stats"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-diffdlg-copy">复制差异</button>
            </div>
            <div class="syfe-diffdlg__body" id="syfe-diffdlg-body"></div>
            <div class="syfe-diffdlg__foot">
                <button class="b3-button b3-button--cancel" id="syfe-diffdlg-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const bodyEl = q("#syfe-diffdlg-body");
    const statsEl = q("#syfe-diffdlg-stats");
    const modeBtn = q("#syfe-diffdlg-mode");
    const onlyChk = q("#syfe-diffdlg-only") as HTMLInputElement;
    const copyBtn = q("#syfe-diffdlg-copy") as HTMLButtonElement;

    const redraw = (): void => {
        modeBtn.textContent = mode === "side" ? "并排视图" : "内联视图";
        if (!result) {
            bodyEl.innerHTML = diffMessageHTML("还没有比较结果");
            statsEl.textContent = "";
            return;
        }
        const r = renderDiffView(bodyEl, result.ops, {
            mode,
            onlyChanges,
            maxRows: opts.maxRows ?? DEFAULT_MAX_ROWS,
        });
        if (!bodyEl.querySelector(".syfe-diff__row")) {
            bodyEl.innerHTML = diffMessageHTML(result.blocks === 0
                ? "两侧内容一致"
                : "没有改动(已隐藏相同行)");
        }
        statsEl.textContent = `${lineCount(leftText)} 行 ↔ ${lineCount(rightText)} 行 · ${diffStatsText(result)}`
            + (r.truncated > 0 ? ` · 已截断 ${r.truncated} 行` : "");
    };

    const load = async (): Promise<void> => {
        const my = Symbol();
        token = my;
        statsEl.textContent = "读取并比较中…";
        bodyEl.innerHTML = diffMessageHTML("读取并比较中…");
        copyBtn.disabled = true;
        try {
            const [a, b] = await Promise.all([left.load(), right.load()]);
            if (token !== my) return;
            leftText = String(a ?? "");
            rightText = String(b ?? "");
            result = computeTextDiff(leftText, rightText);
            ops = result.ops;
            copyBtn.disabled = ops.length === 0;
            redraw();
        } catch (e) {
            if (token !== my) return;
            ops = [];
            result = null;
            bodyEl.innerHTML = diffMessageHTML(`读取失败:${(e as Error)?.message || e}`);
            copyBtn.disabled = true;
        }
    };

    q("#syfe-diffdlg-swap").addEventListener("click", () => swap());

    function swap(): void {
        const t = left;
        left = right;
        right = t;
        const head = dialog.element.querySelector(".syfe-diffdlg__head") as HTMLElement;
        head.innerHTML = `${sourceHeadHTML(left, "left")}
            <button class="b3-button b3-button--text syfe-diffdlg__swap" id="syfe-diffdlg-swap" title="交换左右两侧">⇄</button>
            ${sourceHeadHTML(right, "right")}`;
        head.querySelector("#syfe-diffdlg-swap")?.addEventListener("click", () => swap());
        void load();
    }

    modeBtn.addEventListener("click", () => {
        mode = mode === "side" ? "inline" : "side";
        redraw();
    });
    onlyChk.addEventListener("change", () => {
        onlyChanges = onlyChk.checked;
        redraw();
    });
    copyBtn.addEventListener("click", () => {
        const text = formatDiffText(ops, onlyChanges);
        void navigator.clipboard.writeText(text)
            .then(() => showMessage(`已复制差异文本(${text.length} 字符)`, 2500, "info"))
            .catch(e => showMessage(`复制失败:${(e as Error)?.message || e}`, 3000, "error"));
    });
    q("#syfe-diffdlg-close").addEventListener("click", () => dialog.destroy());

    void load();
    return dialog;
}

/** 按扩展名判断是否走二进制字节比较(Office/媒体/图片都算二进制) */
export function isBinaryDiffPath(path: string): boolean {
    const ext = extname(path).toLowerCase();
    return BINARY_EXTENSIONS.has(ext) || isOfficeFile(path) || isMediaFile(path);
}

function formatBytes(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 二进制/Office/媒体文件比较:显示大小、SHA-256、首个差异偏移和十六进制差异块。
 * 不解析文件格式,也不把图片/文档强行转成文本。
 */
export function openBinaryDiffDialog(leftPath: string, rightPath: string, opts?: {title?: string}): Dialog {
    let result: BinaryDiffResult | null = null;
    let summary = "";
    const dialog = new Dialog({
        title: opts?.title || `二进制比较 · ${basename(leftPath)} ↔ ${basename(rightPath)}`,
        width: "min(1180px, 94vw)",
        height: "82vh",
        content: `<div class="b3-dialog__content syfe-bindiff">
            <div class="syfe-bindiff__sub">${esc(leftPath)} ↔ ${esc(rightPath)}</div>
            <div class="syfe-bindiff__head">
                <div class="syfe-diffdlg__side syfe-diffdlg__side--left" title="${esc(leftPath)}">
                    <b>${esc(leftPath)}</b>
                    <span id="syfe-bindiff-left-info">二进制文件 · 读取中</span>
                </div>
                <div class="syfe-diffdlg__side syfe-diffdlg__side--right" title="${esc(rightPath)}">
                    <b>${esc(rightPath)}</b>
                    <span id="syfe-bindiff-right-info">二进制文件 · 读取中</span>
                </div>
            </div>
            <div class="syfe-bindiff__bar">
                <span class="syfe-bindiff__stats" id="syfe-bindiff-stats">读取并计算 SHA-256…</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-bindiff-copy" disabled>复制摘要</button>
            </div>
            <div class="syfe-bindiff__body" id="syfe-bindiff-body">${diffMessageHTML("读取并比较中…")}</div>
            <div class="syfe-bindiff__foot">
                <button class="b3-button b3-button--cancel" id="syfe-bindiff-close">关闭</button>
            </div>
        </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const bodyEl = q("#syfe-bindiff-body");
    const statsEl = q("#syfe-bindiff-stats");
    const copyBtn = q("#syfe-bindiff-copy") as HTMLButtonElement;

    const load = async (): Promise<void> => {
        bodyEl.innerHTML = diffMessageHTML("读取并比较中…");
        copyBtn.disabled = true;
        try {
            const leftBuf = new Uint8Array(await readBinaryFile(leftPath));
            if (leftBuf.byteLength > MAX_BINARY_BYTES) {
                throw new Error(`左侧文件 ${formatBytes(leftBuf.byteLength)}，超过 ${MAX_BINARY_BYTES / 1024 / 1024}MB 字节比较上限`);
            }
            const rightBuf = new Uint8Array(await readBinaryFile(rightPath));
            if (rightBuf.byteLength > MAX_BINARY_BYTES) {
                throw new Error(`右侧文件 ${formatBytes(rightBuf.byteLength)}，超过 ${MAX_BINARY_BYTES / 1024 / 1024}MB 字节比较上限`);
            }
            result = await computeBinaryDiff(leftBuf, rightBuf);
            const leftHash = result.hashLeft.slice(0, 16);
            const rightHash = result.hashRight.slice(0, 16);
            q("#syfe-bindiff-left-info").textContent = `${formatBytes(result.sizeLeft)} · SHA-256 ${leftHash}…`;
            q("#syfe-bindiff-right-info").textContent = `${formatBytes(result.sizeRight)} · SHA-256 ${rightHash}…`;
            const count = result.diffBytes || 0;
            const first = result.firstDiff >= 0 ? ` · 首个差异 0x${result.firstDiff.toString(16)}` : "";
            const extra = result.sizeLeft !== result.sizeRight
                ? ` · 长度差 ${formatBytes(Math.abs(result.sizeLeft - result.sizeRight))}` : "";
            statsEl.textContent = result.identical
                ? `完全一致 · ${formatBytes(result.sizeLeft)}`
                : `${count} 个差异字节${first}${extra}${result.truncated ? ` · 已扫描 ${formatBytes(result.scannedBytes)}` : ""}`;
            summary = `${basename(leftPath)} ↔ ${basename(rightPath)}
左侧:${formatBytes(result.sizeLeft)} SHA-256 ${result.hashLeft}
右侧:${formatBytes(result.sizeRight)} SHA-256 ${result.hashRight}
${statsEl.textContent}`;
            bodyEl.innerHTML = binaryDiffHTML(result);
            copyBtn.disabled = false;
        } catch (e) {
            result = null;
            statsEl.textContent = "读取失败";
            bodyEl.innerHTML = diffMessageHTML(`读取失败:${(e as Error)?.message || e}`);
            copyBtn.disabled = true;
        }
    };
    copyBtn.addEventListener("click", () => {
        if (!summary) return;
        void navigator.clipboard.writeText(summary)
            .then(() => showMessage("已复制二进制差异摘要", 2500, "info"))
            .catch(e => showMessage(`复制失败:${(e as Error)?.message || e}`, 3000, "error"));
    });
    q("#syfe-bindiff-close").addEventListener("click", () => dialog.destroy());
    void load();
    return dialog;
}

/** 两个文件路径直接比较;文件类型/大小不合适时在对话框里给出原因。 */
export function openFileDiffDialog(leftPath: string, rightPath: string, opts?: {
    title?: string;
    mode?: DiffMode;
    onlyChanges?: boolean;
}): Dialog {
    if (isBinaryDiffPath(leftPath) || isBinaryDiffPath(rightPath)) {
        return openBinaryDiffDialog(leftPath, rightPath, {title: opts?.title});
    }
    const makeSource = (path: string): DiffSource => ({
        label: path,
        detail: "文件内容",
        load: async () => {
            const ext = extname(path).toLowerCase();
            if (BINARY_EXTENSIONS.has(ext) || isOfficeFile(path) || isMediaFile(path)) {
                throw new Error("这是二进制/Office/媒体文件,不支持行级文本比较");
            }
            const text = await readTextFile(path);
            if (text.length > MAX_TEXT_BYTES) {
                throw new Error(`文件超过 ${MAX_TEXT_BYTES / 1024 / 1024}MB,不做行级比较`);
            }
            return text;
        },
    });
    return openTextDiffDialog({
        title: opts?.title || `比较 · ${basename(leftPath)} ↔ ${basename(rightPath)}`,
        left: makeSource(leftPath),
        right: makeSource(rightPath),
        mode: opts?.mode,
        onlyChanges: opts?.onlyChanges,
        subtitle: `${leftPath} ↔ ${rightPath}`,
    });
}

/** 选两个文件再比较:命令面板/文件树右键共用。leftPath 预填时只需再选右侧。 */
export function openFileDiffPicker(opts?: {leftPath?: string; rightPath?: string; rootPath?: string}): void {
    let leftPath = (opts?.leftPath || "").trim();
    let rightPath = (opts?.rightPath || "").trim();
    const rootPath = opts?.rootPath || (leftPath ? dirname(leftPath) : WORKSPACE_ROOT);
    if (leftPath && rightPath) {
        openFileDiffDialog(leftPath, rightPath);
        return;
    }

    const dialog = new Dialog({
        title: "比较两个文件",
        width: "640px",
        content: `<div class="b3-dialog__content syfe-diffpick">
            <div class="syfe-diffpick__hint">选两个文件比较内容。文本文件按行比较；图片、Office、媒体和其他二进制文件按字节比较。支持工作空间内路径、系统绝对路径,以及网盘/Git 等已接入的虚拟路径。</div>
            <div class="syfe-diffpick__row">
                <span class="syfe-diffpick__lb">左侧</span>
                <input class="b3-text-field fn__flex-1" id="syfe-diffpick-left" value="${esc(leftPath)}" placeholder="/data/... 或 E:\\..." />
                <button class="b3-button b3-button--text" id="syfe-diffpick-left-btn">选择…</button>
            </div>
            <div class="syfe-diffpick__row">
                <span class="syfe-diffpick__lb">右侧</span>
                <input class="b3-text-field fn__flex-1" id="syfe-diffpick-right" value="${esc(rightPath)}" placeholder="/data/... 或 E:\\..." />
                <button class="b3-button b3-button--text" id="syfe-diffpick-right-btn">选择…</button>
            </div>
            <div class="syfe-diffpick__status" id="syfe-diffpick-status"></div>
            <div class="syfe-diffpick__actions">
                <button class="b3-button b3-button--cancel" id="syfe-diffpick-cancel">取消</button>
                <button class="b3-button b3-button--outline" id="syfe-diffpick-go" disabled>开始比较</button>
            </div>
        </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const leftInput = q("#syfe-diffpick-left") as HTMLInputElement;
    const rightInput = q("#syfe-diffpick-right") as HTMLInputElement;
    const goBtn = q("#syfe-diffpick-go") as HTMLButtonElement;
    const statusEl = q("#syfe-diffpick-status");

    const refresh = (): void => {
        leftPath = leftInput.value.trim();
        rightPath = rightInput.value.trim();
        goBtn.disabled = !leftPath || !rightPath;
        statusEl.textContent = leftPath && rightPath
            ? "将读取两侧文件内容并生成差异;不会修改任何文件。"
            : "两侧都选好后才能开始比较。";
    };
    leftInput.addEventListener("input", refresh);
    rightInput.addEventListener("input", refresh);
    q("#syfe-diffpick-left-btn").addEventListener("click", () => {
        openFilePicker({
            rootPath,
            title: "选择左侧文件",
            onPick: path => {
                leftInput.value = path;
                refresh();
            },
        });
    });
    q("#syfe-diffpick-right-btn").addEventListener("click", () => {
        openFilePicker({
            rootPath,
            title: "选择右侧文件",
            onPick: path => {
                rightInput.value = path;
                refresh();
            },
        });
    });
    q("#syfe-diffpick-cancel").addEventListener("click", () => dialog.destroy());
    goBtn.addEventListener("click", () => {
        if (!leftPath || !rightPath) return;
        dialog.destroy();
        openFileDiffDialog(leftPath, rightPath);
    });
    refresh();
}
