// CM6 Git 行作者信息(obsidian-git Line Authoring 等价能力)
//
// 在实时编辑/源码态每行末尾显示：作者首字母 · 提交日期(YYYY-MM-DD)，
// 按提交年龄着色；未提交行显示 +++；点击可复制完整提交 hash。
// 数据来自本地 git blame --line-porcelain，仅对仓库内的本地文件生效。
// 运行时可开关：设置页、命令面板、以及 refreshGitLineAuthoringViews() 即时刷新已打开的编辑器。

import {Extension, StateEffect} from "@codemirror/state";
import {Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType} from "@codemirror/view";
import {showMessage} from "siyuan";
import {gitLocalBlame, GitBlameLine} from "../api/git-local";

const gitLineAuthoringRefresh = StateEffect.define<null>();
const gitLineAuthoringRender = StateEffect.define<null>();
const activeViews = new Set<EditorView>();
let enabled = false;

/** 由插件启动/设置保存时同步当前开关状态；会即时刷新所有已打开编辑器 */
export function setGitLineAuthoringEnabled(value: boolean): void {
    const next = value === true;
    if (enabled === next) return;
    enabled = next;
    refreshGitLineAuthoringViews();
}

export function isGitLineAuthoringEnabled(): boolean {
    return enabled;
}

/** 切换开关，返回切换后的状态（调用方负责保存配置） */
export function toggleGitLineAuthoring(): boolean {
    enabled = !enabled;
    refreshGitLineAuthoringViews();
    return enabled;
}

export function refreshGitLineAuthoringViews(): void {
    for (const view of [...activeViews]) {
        try {
            view.dispatch({effects: gitLineAuthoringRefresh.of(null)});
        } catch { /* 视图已销毁 */ }
    }
}

function copyText(text: string): void {
    try {
        if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
        } else {
            fallbackCopy(text);
        }
    } catch {
        fallbackCopy(text);
    }
}

function fallbackCopy(text: string): void {
    try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
    } catch { /* ignore */ }
}

function ageBucket(timestamp: number): number {
    if (!timestamp) return 3;
    const days = (Date.now() - timestamp) / 86400000;
    if (days < 30) return 0;
    if (days < 180) return 1;
    if (days < 365) return 2;
    return 3;
}

class GitBlameWidget extends WidgetType {
    constructor(private readonly row: GitBlameLine) {
        super();
    }

    eq(other: GitBlameWidget): boolean {
        return other.row.line === this.row.line
            && other.row.sha === this.row.sha
            && other.row.author === this.row.author
            && other.row.date === this.row.date;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-git-blame";
        span.dataset.line = String(this.row.line);
        span.contentEditable = "false";
        if (!this.row.sha) {
            span.classList.add("syfe-git-blame--uncommitted");
            span.textContent = "+++";
            span.title = "未提交的改动";
            return span;
        }
        const author = (this.row.author || "?").trim();
        const initial = author ? Array.from(author)[0].toUpperCase() : "?";
        span.classList.add(`syfe-git-blame--age-${ageBucket(this.row.timestamp)}`);
        span.dataset.sha = this.row.sha;
        span.textContent = `${initial} · ${this.row.date || "未知日期"}`;
        span.title = `${author} · ${this.row.date || "未知日期"} · ${this.row.shortSha}\n点击复制完整提交哈希`;
        span.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
        });
        span.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            copyText(this.row.sha);
            showMessage(`已复制提交 ${this.row.shortSha}`);
        });
        return span;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function buildDecorations(view: EditorView, rows: GitBlameLine[]): DecorationSet {
    const widgets: {from: number; deco: Decoration}[] = [];
    const maxLine = view.state.doc.lines;
    for (const row of rows) {
        if (!row || row.line < 1 || row.line > maxLine) continue;
        const line = view.state.doc.line(row.line);
        widgets.push({
            from: line.to,
            deco: Decoration.widget({widget: new GitBlameWidget(row), side: 1}),
        });
    }
    widgets.sort((a, b) => a.from - b.from);
    return Decoration.set(widgets.map(w => w.deco.range(w.from)), true);
}

/**
 * 创建行作者信息扩展。filePath 为本地系统绝对路径（非仓库路径时自动不显示）。
 */
export function cm6GitLineAuthoring(filePath: string): Extension {
    return ViewPlugin.fromClass(class {
        decorations: DecorationSet = Decoration.none;
        private timer: number | null = null;
        private lastDoc = "";
        private loadSeq = 0;

        constructor(private readonly view: EditorView) {
            activeViews.add(view);
            this.schedule(view, true);
        }

        update(u: ViewUpdate): void {
            if (u.docChanged) {
                // 文本变了：旧行号/旧作者立刻撤掉，防抖后重新 blame
                if (this.decorations.size) this.decorations = Decoration.none;
                this.schedule(u.view, true);
                return;
            }
            const forced = u.transactions.some(tr => tr.effects.some(e => e.is(gitLineAuthoringRefresh)));
            if (forced) {
                if (!enabled) {
                    this.loadSeq++;
                    this.lastDoc = "";
                    if (this.decorations.size) this.decorations = Decoration.none;
                } else {
                    this.schedule(u.view, true);
                }
            }
        }

        destroy(): void {
            activeViews.delete(this.view);
            if (this.timer !== null) window.clearTimeout(this.timer);
        }

        private schedule(view: EditorView, reset = false): void {
            if (reset) this.lastDoc = "";
            if (this.timer !== null) window.clearTimeout(this.timer);
            this.timer = window.setTimeout(() => {
                this.timer = null;
                void this.refresh(view);
            }, 260);
        }

        private async refresh(view: EditorView): Promise<void> {
            if (!enabled || !filePath || view.state.readOnly) {
                if (this.decorations.size) this.decorations = Decoration.none;
                return;
            }
            const doc = view.state.doc.toString();
            if (doc === this.lastDoc && this.decorations.size) return;
            if (doc.length > 2000000) return; // 超大文件不做逐行 blame
            const seq = ++this.loadSeq;
            const rows = await gitLocalBlame(filePath);
            if (seq !== this.loadSeq || !enabled) return;
            if (view.state.doc.toString() !== doc) {
                this.lastDoc = "";
                this.schedule(view, true);
                return;
            }
            this.lastDoc = doc;
            this.decorations = rows && rows.length ? buildDecorations(view, rows) : Decoration.none;
            try {
                // 异步拿到 blame 后必须触发一次视图更新，ViewPlugin 的 decorations facet 才会重新读取本实例的 decorations
                view.dispatch({effects: gitLineAuthoringRender.of(null)});
            } catch { /* 视图已销毁 */ }
        }
    }, {
        decorations: (v) => v.decorations,
    });
}