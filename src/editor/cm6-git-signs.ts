// CM6 Git 编辑区变更标记（obsidian-git Signs in the Editor 等价能力）
//
// 在实时编辑/源码态标记「工作区 vs 暂存区」的未暂存变更：
//   + 新增行 / ~ 修改行 / − 删除行（hunk 行首/行尾小标记 + 行背景/左侧色条）
// 点击行首标记直接暂存该 Hunk；右键菜单可暂存 / 还原 / 预览 / 复制补丁。
// 命令面板支持：下一个/上一个 Hunk、暂存/还原/预览光标处 Hunk。
// 需要显式开启（默认关闭），通过 setGitSignsEnabled 即时刷新已打开编辑器。

import {Extension, StateEffect} from "@codemirror/state";
import {Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType} from "@codemirror/view";
import {Menu, showMessage} from "siyuan";
import {gitLocalFileDiff, gitLocalResetHunk, gitLocalStageHunk, GitDiffHunk} from "../api/git-local";
import {openGitDiffDialog} from "../components/git-diff-dialog";
import {getNativeRequire} from "../utils/native-require";
import {basename} from "../utils/path";
import {markDirty, reloadModel} from "./model-manager";

const gitSignsRefresh = StateEffect.define<null>();
const gitSignsRender = StateEffect.define<null>();

type SignKind = "added" | "modified" | "deleted";

interface HunkRange {
    start: number; // 1-based inclusive
    end: number;   // 1-based inclusive
    kind: SignKind;
}

interface GitSignsController {
    readonly view: EditorView;
    readonly filePath: string;
    readonly hunks: GitDiffHunk[];
    readonly ranges: HunkRange[];
    refreshNow(): Promise<void>;
    stageHunk(index: number): Promise<boolean>;
    resetHunk(index: number): Promise<boolean>;
    previewHunk(index: number): boolean;
    goNextHunk(): boolean;
    goPrevHunk(): boolean;
    hunkAtCursor(): number;
}

const activeViews = new Set<EditorView>();
const controllers = new WeakMap<EditorView, GitSignsController>();
let lastFocusedView: EditorView | null = null;
let enabled = false;

function refreshViews(): void {
    for (const view of [...activeViews]) {
        try {
            view.dispatch({effects: gitSignsRefresh.of(null)});
        } catch { /* 视图已销毁 */ }
    }
}

export function setGitSignsEnabled(value: boolean): void {
    const next = value === true;
    if (enabled === next) return;
    enabled = next;
    refreshViews();
}

export function isGitSignsEnabled(): boolean {
    return enabled;
}

export function toggleGitSigns(): boolean {
    enabled = !enabled;
    refreshViews();
    return enabled;
}

export function refreshGitSignsViews(): void {
    refreshViews();
}

/** 当前聚焦/最近聚焦的 CM6 编辑区对应的本地文件绝对路径；没有打开编辑器时返回 null */
export function getActiveGitFilePath(): string | null {
    const controller = getActiveController();
    return controller?.filePath || null;
}

function getActiveController(): GitSignsController | null {
    if (lastFocusedView && activeViews.has(lastFocusedView)) {
        const c = controllers.get(lastFocusedView);
        if (c) return c;
    }
    const views = [...activeViews].reverse();
    for (const v of views) {
        if (v.hasFocus) {
            const c = controllers.get(v);
            if (c) return c;
        }
    }
    const last = views[0];
    return last ? controllers.get(last) || null : null;
}

function clampLine(docLines: number, n: number): number {
    return Math.max(1, Math.min(docLines, n || 1));
}

function hunkRange(hunk: GitDiffHunk, docLines: number): HunkRange {
    if (hunk.newLines <= 0) {
        // 纯删除：标在 newStart 行尾（文件头删除时 newStart=0，落在第 1 行）
        const line = clampLine(docLines, hunk.newStart || 1);
        return {start: line, end: line, kind: "deleted"};
    }
    const start = clampLine(docLines, hunk.newStart || 1);
    const end = clampLine(docLines, Math.max(start, (hunk.newStart || 1) + hunk.newLines - 1));
    return {start, end, kind: hunk.oldLines === 0 ? "added" : "modified"};
}

class GitSignWidget extends WidgetType {
    constructor(
        private readonly kind: SignKind,
        private readonly index: number,
        private readonly label: string,
        private readonly titleText: string,
        private readonly controller: GitSignsController,
        private readonly side: "start" | "end",
    ) {
        super();
    }

    eq(other: GitSignWidget): boolean {
        return other.kind === this.kind
            && other.index === this.index
            && other.label === this.label
            && other.titleText === this.titleText
            && other.side === this.side;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = `syfe-git-sign syfe-git-sign--${this.kind}`;
        span.dataset.hunkIndex = String(this.index);
        span.dataset.kind = this.kind;
        span.contentEditable = "false";
        span.textContent = this.label;
        span.title = this.titleText;
        span.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        span.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            void this.controller.stageHunk(this.index);
        });
        span.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const menu = new Menu();
            menu.addItem({icon: "iconCheck", label: "暂存此 Hunk", click: () => void this.controller.stageHunk(this.index)});
            menu.addItem({icon: "iconUndo", label: "还原此 Hunk", click: () => void this.controller.resetHunk(this.index)});
            menu.addItem({
                icon: "iconEye",
                label: "预览此 Hunk",
                click: () => {
                    this.controller.previewHunk(this.index);
                },
            });
            menu.addSeparator();
            menu.addItem({
                icon: "iconCopy",
                label: "复制补丁",
                click: () => {
                    const hunk = this.controller.hunks[this.index];
                    if (!hunk) return;
                    try {
                        if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(hunk.patch);
                        else {
                            const ta = document.createElement("textarea");
                            ta.value = hunk.patch;
                            ta.style.position = "fixed";
                            ta.style.opacity = "0";
                            document.body.appendChild(ta);
                            ta.select();
                            document.execCommand("copy");
                            ta.remove();
                        }
                        showMessage("已复制 Hunk 补丁");
                    } catch { /* ignore */ }
                },
            });
            menu.open({x: e.clientX, y: e.clientY});
        });
        return span;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(view: EditorView, hunks: GitDiffHunk[], controller: GitSignsController): {
    decorations: DecorationSet;
    ranges: HunkRange[];
} {
    const doc = view.state.doc;
    const items: {from: number; deco: Decoration}[] = [];
    const ranges: HunkRange[] = [];
    for (const hunk of hunks) {
        const range = hunkRange(hunk, doc.lines);
        ranges.push(range);
        const firstLine = doc.line(range.start);
        const lastLine = doc.line(range.end);
        // 行级色条/背景（纯删除标在相邻行上，只加左侧删除标记）
        for (let lineNo = range.start; lineNo <= range.end; lineNo++) {
            const line = doc.line(lineNo);
            items.push({
                from: line.from,
                deco: Decoration.line({class: `syfe-git-line-sign syfe-git-line-sign--${range.kind}`}),
            });
        }
        const label = range.kind === "deleted"
            ? `−${Math.max(1, hunk.oldLines)}`
            : range.kind === "added" ? "+" : "~";
        const titleText = range.kind === "deleted"
            ? `Git 变更：删除 ${hunk.oldLines} 行\n点击暂存此 Hunk，右键更多`
            : `Git 变更：${range.kind === "added" ? "新增" : "修改"} ${range.end - range.start + 1} 行\n点击暂存此 Hunk，右键更多`;
        const widget = new GitSignWidget(range.kind, hunk.index, label, titleText, controller, range.kind === "deleted" ? "end" : "start");
        const pos = range.kind === "deleted" ? lastLine.to : firstLine.from;
        items.push({
            from: pos,
            deco: Decoration.widget({widget, side: range.kind === "deleted" ? 1 : -1}),
        });
    }
    items.sort((a, b) => a.from - b.from);
    return {
        decorations: Decoration.set(items.map(it => it.deco.range(it.from)), true),
        ranges,
    };
}

/**
 * 创建 Git 编辑区变更标记扩展。
 * filePath: 本地系统绝对路径（用于 git diff / git apply）
 * modelPath: 编辑器打开时使用的路径（/data/... 或系统路径），还原 Hunk 后用于重载模型
 */
export function cm6GitSigns(opts: {filePath: string; modelPath?: string}): Extension {
    const filePath = opts.filePath;
    const modelPath = opts.modelPath || opts.filePath;
    return ViewPlugin.fromClass(class GitSignsViewPlugin implements GitSignsController {
        decorations: DecorationSet = Decoration.none;
        readonly filePath = filePath;
        hunks: GitDiffHunk[] = [];
        ranges: HunkRange[] = [];
        private timer: number | null = null;
        private lastDoc = "";
        private loadSeq = 0;
        private readonly onFocus = (): void => {
            lastFocusedView = this.view;
        };

        constructor(readonly view: EditorView) {
            activeViews.add(view);
            controllers.set(view, this);
            view.dom.addEventListener("focusin", this.onFocus, true);
            if (view.hasFocus) lastFocusedView = view;
            this.schedule(view, true);
        }

        update(u: ViewUpdate): void {
            if (u.docChanged) {
                // 文本变了：旧行号/旧 Hunk 立刻撤掉，防抖后重新 diff
                this.hunks = [];
                this.ranges = [];
                if (this.decorations.size) this.decorations = Decoration.none;
                this.schedule(u.view, true);
                return;
            }
            const forced = u.transactions.some(tr => tr.effects.some(e => e.is(gitSignsRefresh)));
            if (forced) {
                if (!enabled) {
                    this.loadSeq++;
                    this.lastDoc = "";
                    this.hunks = [];
                    this.ranges = [];
                    if (this.decorations.size) this.decorations = Decoration.none;
                } else {
                    this.schedule(u.view, true);
                }
            }
        }

        destroy(): void {
            activeViews.delete(this.view);
            controllers.delete(this.view);
            this.view.dom.removeEventListener("focusin", this.onFocus, true);
            if (lastFocusedView === this.view) lastFocusedView = null;
            if (this.timer !== null) window.clearTimeout(this.timer);
        }

        private schedule(view: EditorView, reset = false): void {
            if (reset) this.lastDoc = "";
            if (this.timer !== null) window.clearTimeout(this.timer);
            this.timer = window.setTimeout(() => {
                this.timer = null;
                void this.syncDiff(view);
            }, 260);
        }

        async refreshNow(): Promise<void> {
            if (this.timer !== null) {
                window.clearTimeout(this.timer);
                this.timer = null;
            }
            this.lastDoc = "";
            await this.syncDiff(this.view);
        }

        private async syncDiff(view: EditorView): Promise<void> {
            if (!enabled || !filePath || view.state.readOnly) {
                this.hunks = [];
                this.ranges = [];
                if (this.decorations.size) this.decorations = Decoration.none;
                return;
            }
            const doc = view.state.doc.toString();
            if (doc === this.lastDoc && this.decorations.size) return;
            if (doc.length > 2000000) return; // 超大文件不做 diff 标记
            const seq = ++this.loadSeq;
            const diff = await gitLocalFileDiff(filePath);
            if (seq !== this.loadSeq || !enabled) return;
            if (view.state.doc.toString() !== doc) {
                this.lastDoc = "";
                this.schedule(view, true);
                return;
            }
            this.lastDoc = doc;
            this.hunks = diff?.hunks || [];
            if (this.hunks.length) {
                const built = buildDecorations(view, this.hunks, this);
                this.decorations = built.decorations;
                this.ranges = built.ranges;
            } else {
                this.decorations = Decoration.none;
                this.ranges = [];
            }
            try {
                // 异步拿到 diff 后必须触发一次视图更新，ViewPlugin 的 decorations facet 才会重读
                view.dispatch({effects: gitSignsRender.of(null)});
            } catch { /* 视图已销毁 */ }
        }

        hunkAtCursor(): number {
            const line = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
            for (let i = 0; i < this.ranges.length; i++) {
                const r = this.ranges[i];
                if (line >= r.start && line <= r.end) return i;
            }
            return -1;
        }

        async stageHunk(index: number): Promise<boolean> {
            const hunk = this.hunks[index];
            if (!hunk) return false;
            try {
                await gitLocalStageHunk(filePath, hunk.patch);
                showMessage("已暂存 Hunk");
                await this.refreshNow();
                return true;
            } catch (e) {
                showMessage(`暂存 Hunk 失败：${(e as Error)?.message || e}`, 4000, "error");
                return false;
            }
        }

        async resetHunk(index: number): Promise<boolean> {
            const hunk = this.hunks[index];
            if (!hunk) return false;
            try {
                await gitLocalResetHunk(filePath, hunk.patch);
                showMessage("已还原 Hunk");
                let reloaded = false;
                try {
                    reloaded = await reloadModel(modelPath);
                } catch { reloaded = false; }
                if (!reloaded) {
                    // 模型未加载时的兜底：直接读回磁盘内容到 CM6（同时清掉脏标记）
                    try {
                        const req = getNativeRequire();
                        const fs = req?.("fs");
                        if (fs?.readFileSync) {
                            const content = String(fs.readFileSync(filePath, "utf8"));
                            this.view.dispatch({changes: {from: 0, to: this.view.state.doc.length, insert: content}});
                            markDirty(modelPath, false);
                        }
                    } catch { /* ignore */ }
                }
                await this.refreshNow();
                return true;
            } catch (e) {
                showMessage(`还原 Hunk 失败：${(e as Error)?.message || e}`, 4000, "error");
                return false;
            }
        }

        previewHunk(index: number): boolean {
            const hunk = this.hunks[index];
            if (!hunk) return false;
            openGitDiffDialog(`Hunk 预览 · ${basename(filePath)}`, hunk.patch, hunk.header);
            return true;
        }

        private jumpToHunk(index: number): boolean {
            if (index < 0 || index >= this.ranges.length) return false;
            const range = this.ranges[index];
            const line = this.view.state.doc.line(clampLine(this.view.state.doc.lines, range.start));
            this.view.dispatch({
                selection: {anchor: line.from},
                effects: EditorView.scrollIntoView(line.from, {y: "center"}),
            });
            this.view.focus();
            return true;
        }

        goNextHunk(): boolean {
            if (!this.ranges.length) return false;
            const line = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
            const cur = this.hunkAtCursor();
            let target = -1;
            if (cur >= 0) {
                target = cur + 1 < this.ranges.length ? cur + 1 : 0;
            } else {
                target = this.ranges.findIndex(r => r.start > line);
                if (target < 0) target = 0;
            }
            return this.jumpToHunk(target);
        }

        goPrevHunk(): boolean {
            if (!this.ranges.length) return false;
            const line = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
            const cur = this.hunkAtCursor();
            let target = -1;
            if (cur >= 0) {
                target = cur - 1 >= 0 ? cur - 1 : this.ranges.length - 1;
            } else {
                for (let i = this.ranges.length - 1; i >= 0; i--) {
                    if (this.ranges[i].start < line) { target = i; break; }
                }
                if (target < 0) target = this.ranges.length - 1;
            }
            return this.jumpToHunk(target);
        }
    }, {
        decorations: (v) => v.decorations,
    });
}

function requireController(): GitSignsController | null {
    const controller = getActiveController();
    if (!controller) {
        showMessage("请先聚焦一个仓库内的 Markdown 编辑区");
        return null;
    }
    return controller;
}

export function gitSignsNextHunk(): boolean {
    if (!enabled) {
        showMessage("请先在设置中开启「Git 编辑区变更标记」");
        return false;
    }
    const c = requireController();
    if (!c) return false;
    if (!c.goNextHunk()) {
        showMessage("当前文件没有 Git 变更 Hunk");
        return false;
    }
    return true;
}

export function gitSignsPrevHunk(): boolean {
    if (!enabled) {
        showMessage("请先在设置中开启「Git 编辑区变更标记」");
        return false;
    }
    const c = requireController();
    if (!c) return false;
    if (!c.goPrevHunk()) {
        showMessage("当前文件没有 Git 变更 Hunk");
        return false;
    }
    return true;
}

export async function gitSignsStageAtCursor(): Promise<boolean> {
    if (!enabled) {
        showMessage("请先在设置中开启「Git 编辑区变更标记」");
        return false;
    }
    const c = requireController();
    if (!c) return false;
    const idx = c.hunkAtCursor();
    if (idx < 0) {
        showMessage("当前行不在 Git 变更 Hunk 内");
        return false;
    }
    return await c.stageHunk(idx);
}

export async function gitSignsResetAtCursor(): Promise<boolean> {
    if (!enabled) {
        showMessage("请先在设置中开启「Git 编辑区变更标记」");
        return false;
    }
    const c = requireController();
    if (!c) return false;
    const idx = c.hunkAtCursor();
    if (idx < 0) {
        showMessage("当前行不在 Git 变更 Hunk 内");
        return false;
    }
    return await c.resetHunk(idx);
}

export function gitSignsPreviewAtCursor(): boolean {
    if (!enabled) {
        showMessage("请先在设置中开启「Git 编辑区变更标记」");
        return false;
    }
    const c = requireController();
    if (!c) return false;
    const idx = c.hunkAtCursor();
    if (idx < 0) {
        showMessage("当前行不在 Git 变更 Hunk 内");
        return false;
    }
    return c.previewHunk(idx);
}