// CM6 编辑器「库变更日志」差异行标记（vault-log 的编辑器装点）。
//
// 当前编辑内容 vs 库记录基线（默认上次打点内容，可在设置切到 Git HEAD）：
//   + 新增行 / ~ 修改行 / − 删除位置：行背景 + 左侧色条 + 行首可点击标记。
// 点击标记打开「当前编辑对比」弹窗；记录/清空/设置变更会通过 VAULT_LOG_EVENT 即时刷新。
import {Extension, StateEffect} from "@codemirror/state";
import {Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType} from "@codemirror/view";
import {
    diffLines,
    getVaultLogBaseline,
    loadVaultLog,
    readVaultLogText,
    VAULT_LOG_EVENT,
    type LineDiff,
    type VaultLogBaseline,
    type VaultLogHost,
} from "../utils/vault-log";

type ChangeKind = "add" | "mod" | "del";

const vaultLogDiffRender = StateEffect.define<null>();

function clampLine(total: number, line: number): number {
    return Math.max(1, Math.min(Math.max(1, total), line || 1));
}

class VaultLogSignWidget extends WidgetType {
    constructor(
        private readonly kind: ChangeKind,
        private readonly label: string,
        private readonly titleText: string,
        private readonly onOpen: () => void,
    ) {
        super();
    }

    eq(other: VaultLogSignWidget): boolean {
        return other.kind === this.kind && other.label === this.label && other.titleText === this.titleText;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = `syfe-vlog-sign syfe-vlog-sign--${this.kind}`;
        span.dataset.vlogKind = this.kind;
        span.contentEditable = "false";
        span.textContent = this.label;
        span.title = this.titleText;
        span.addEventListener("mousedown", e => {
            e.preventDefault();
            e.stopPropagation();
        });
        span.addEventListener("click", e => {
            e.preventDefault();
            e.stopPropagation();
            this.onOpen();
        });
        return span;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function groupConsecutive(lines: number[]): Array<{start: number; end: number}> {
    const sorted = [...new Set(lines.filter(n => Number.isFinite(n)))].sort((a, b) => a - b);
    const out: Array<{start: number; end: number}> = [];
    for (const n of sorted) {
        const last = out[out.length - 1];
        if (last && n <= last.end + 1) {
            last.end = Math.max(last.end, n);
        } else {
            out.push({start: n, end: n});
        }
    }
    return out;
}

function buildDecorations(view: EditorView, diff: LineDiff, onOpen: () => void): DecorationSet {
    const doc = view.state.doc;
    const total = doc.lines;
    if (total <= 0) return Decoration.none;
    const items: Array<{from: number; deco: Decoration}> = [];
    const lineKinds = new Map<number, Set<ChangeKind>>();
    const signs: Array<{line: number; kind: ChangeKind; count: number}> = [];
    const addLineKind = (line: number, kind: ChangeKind): void => {
        const n = clampLine(total, line);
        let set = lineKinds.get(n);
        if (!set) {
            set = new Set();
            lineKinds.set(n, set);
        }
        set.add(kind);
    };
    const addedLines = diff.added.slice(0, 5000);
    const modifiedLines = diff.modified.slice(0, 5000);
    const deletedLines = diff.deleted.slice(0, 5000);

    for (const run of groupConsecutive(addedLines)) {
        for (let line = run.start; line <= run.end; line++) addLineKind(line, "add");
        signs.push({line: clampLine(total, run.start), kind: "add", count: run.end - run.start + 1});
    }
    for (const run of groupConsecutive(modifiedLines)) {
        for (let line = run.start; line <= run.end; line++) addLineKind(line, "mod");
        signs.push({line: clampLine(total, run.start), kind: "mod", count: run.end - run.start + 1});
    }
    const deletedByLine = new Map<number, number>();
    for (const d of deletedLines) {
        const line = clampLine(total, d.line);
        deletedByLine.set(line, (deletedByLine.get(line) || 0) + 1);
    }
    for (const [line, count] of deletedByLine) {
        addLineKind(line, "del");
        signs.push({line, kind: "del", count});
    }

    for (const [lineNo, kinds] of lineKinds) {
        if (lineNo < 1 || lineNo > total) continue;
        const cls = ["syfe-vlog-line"];
        if (kinds.has("add")) cls.push("syfe-vlog-line--add");
        if (kinds.has("mod")) cls.push("syfe-vlog-line--mod");
        if (kinds.has("del")) cls.push("syfe-vlog-line--del");
        items.push({
            from: doc.line(lineNo).from,
            deco: Decoration.line({class: cls.join(" ")}),
        });
    }

    const signAt = new Map<number, {kind: ChangeKind; count: number}>();
    for (const s of signs) {
        if (!signAt.has(s.line)) signAt.set(s.line, s);
        else if (s.kind === "add") signAt.set(s.line, s);
    }
    for (const [lineNo, s] of signAt) {
        const line = doc.line(clampLine(total, lineNo));
        const label = s.kind === "add" ? "+" : s.kind === "mod" ? "~" : "−";
        const title = `库记录变更：${s.kind === "add" ? "新增" : s.kind === "mod" ? "修改" : "删除"} ${s.count} 行\n点击查看与基线的对比`;
        items.push({
            from: line.from,
            deco: Decoration.widget({
                widget: new VaultLogSignWidget(s.kind, label, title, onOpen),
                side: -1,
            }),
        });
    }
    items.sort((a, b) => a.from - b.from);
    return Decoration.set(items.map(it => it.deco.range(it.from)), true);
}

export interface Cm6VaultLogDiffOptions {
    /** 当前笔记内核路径（如 /data/note.md） */
    path: string;
    /** 插件实例（读取 vault-log.json / vault-log-content.json） */
    plugin: VaultLogHost;
    /** 点击行首标记时打开当前对比弹窗 */
    onOpenDiff?: (path: string) => void;
}

export function cm6VaultLogDiff(opts: Cm6VaultLogDiffOptions): Extension {
    const path = opts.path;
    const plugin = opts.plugin;
    const onOpen = (): void => {
        opts.onOpenDiff?.(path);
    };
    return ViewPlugin.fromClass(class VaultLogDiffViewPlugin {
        decorations: DecorationSet = Decoration.none;
        private timer: number | null = null;
        private lastDoc = "";
        private loadSeq = 0;
        private readonly onLogChanged = (): void => {
            this.lastDoc = "";
            this.schedule(this.view, 140);
        };

        constructor(readonly view: EditorView) {
            window.addEventListener(VAULT_LOG_EVENT, this.onLogChanged);
            this.schedule(view, 420);
        }

        update(u: ViewUpdate): void {
            if (u.docChanged) {
                // 文本变了：旧标记立刻撤掉，防抖后再和基线比对
                this.lastDoc = "";
                if (this.decorations.size) this.decorations = Decoration.none;
                this.schedule(u.view, 520);
                return;
            }
        }

        destroy(): void {
            window.removeEventListener(VAULT_LOG_EVENT, this.onLogChanged);
            if (this.timer !== null) {
                window.clearTimeout(this.timer);
                this.timer = null;
            }
        }

        private schedule(view: EditorView, delay = 300): void {
            if (this.timer !== null) window.clearTimeout(this.timer);
            this.timer = window.setTimeout(() => {
                this.timer = null;
                void this.syncDiff(view);
            }, delay);
        }

        private resetDecorations(view: EditorView): void {
            if (!this.decorations.size) return;
            this.decorations = Decoration.none;
            try {
                view.dispatch({effects: vaultLogDiffRender.of(null)});
            } catch {
                // 视图已销毁
            }
        }

        private clear(): void {
            this.lastDoc = "";
            this.loadSeq++;
            this.resetDecorations(this.view);
        }

        private async syncDiff(view: EditorView): Promise<void> {
            if (!path || view.state.readOnly) {
                this.clear();
                return;
            }
            const doc = view.state.doc.toString();
            if (doc.length > 900000) {
                this.clear();
                return;
            }
            if (doc === this.lastDoc && this.decorations.size) return;
            const seq = ++this.loadSeq;
            let baseline: VaultLogBaseline | null = null;
            try {
                const data = await loadVaultLog(plugin);
                baseline = await getVaultLogBaseline(plugin, path, {data});
            } catch {
                baseline = null;
            }
            if (seq !== this.loadSeq) return;
            if (!baseline || baseline.content === doc) {
                this.lastDoc = doc;
                this.resetDecorations(view);
                return;
            }
            if (view.state.doc.toString() !== doc) {
                this.schedule(view, 200);
                return;
            }
            const diff = diffLines(baseline.content, doc);
            if (!diff.added.length && !diff.modified.length && !diff.deleted.length) {
                this.lastDoc = doc;
                this.resetDecorations(view);
                return;
            }
            this.lastDoc = doc;
            this.decorations = buildDecorations(view, diff, onOpen);
            try {
                view.dispatch({effects: vaultLogDiffRender.of(null)});
            } catch {
                // 视图已销毁
            }
        }
    }, {
        decorations: v => v.decorations,
    });
}

/** 当前编辑器是否已有库记录差异标记（调试/测试用）。 */
export function hasVaultLogDiffMarks(view: EditorView): boolean {
    return !!view.dom.querySelector(".syfe-vlog-sign");
}

/** 读取当前文件内容（测试/外部调用辅助，保持与对比逻辑同源）。 */
export async function readCurrentForVaultLogDiff(path: string): Promise<string> {
    return await readVaultLogText(path);
}