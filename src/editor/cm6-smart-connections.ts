// CM6 smart-connections 围栏块（smart-connections 剩余缺口：
// ```smart-connections 代码块按配置实时渲染相关笔记列表，并可点击打开目标笔记）。
//
// 数据与排序复用本地 TF-IDF 相关笔记扫描；只读渲染，不改源文件。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {findRelatedNotes, type RelatedNoteHit} from "../utils/related-notes";

const OPEN_FENCE = /^\s*(`{3,}|~{3,})\s*(smart-connections)\s*$/i;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;

export interface SmartConnectionsBlockConfig {
    limit: number;
    minScore: number;
    showScore: boolean;
    showSnippet: boolean;
    folder?: string;
    excludePaths: string[];
    title?: string;
}

interface SmartConnectionsBlock {
    from: number;
    to: number;
    source: string;
}

function scanSmartConnectionsBlocks(state: EditorState): SmartConnectionsBlock[] {
    const out: SmartConnectionsBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const open = OPEN_FENCE.exec(doc.line(n).text);
        if (!open) continue;
        const marker = open[1][0];
        const start = n;
        let end = 0;
        const lines: string[] = [];
        for (let m = n + 1; m <= doc.lines; m++) {
            const text = doc.line(m).text;
            const close = CLOSE_FENCE.exec(text);
            if (close && close[1][0] === marker) {
                end = m;
                break;
            }
            lines.push(text);
        }
        if (!end) continue;
        out.push({
            from: doc.line(start).from,
            to: doc.line(end).to,
            source: lines.join("\n"),
        });
        n = end;
    }
    return out;
}

function toInt(value: unknown, fallback: number, min: number, max: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function toStringArray(value: unknown): string[] {
    if (Array.isArray(value)) return value.map(v => String(v ?? "").trim()).filter(Boolean);
    if (typeof value === "string") return value.split(/[,，\n]/).map(v => v.trim()).filter(Boolean);
    return [];
}

/** 解析 ```smart-connections 块内的 JSON 配置；空块或省略字段使用稳妥默认值。 */
export function parseSmartConnectionsBlockConfig(source: string): SmartConnectionsBlockConfig {
    const raw = String(source ?? "").trim();
    let parsed: any = {};
    if (raw) {
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            throw new Error(`配置 JSON 解析失败：${(e as Error)?.message || String(e)}`);
        }
    }
    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    const filter = obj.filter && typeof obj.filter === "object" && !Array.isArray(obj.filter) ? obj.filter : {};
    const rawLimit = obj.limit ?? obj.results_limit ?? obj.resultsLimit ?? filter.limit ?? filter.results_limit;
    const rawMin = obj.min_score ?? obj.minScore ?? filter.min_score ?? filter.minScore;
    const folder = obj.folder ?? obj.folder_filter ?? filter.folder ?? filter.folders;
    const exclude = [
        ...toStringArray(obj.exclude_paths ?? obj.excludePaths ?? obj.exclude ?? filter.exclude_paths ?? filter.excludePaths ?? filter.exclude),
    ];
    return {
        limit: toInt(rawLimit, 5, 1, 20),
        minScore: Math.max(0, Number.isFinite(Number(rawMin)) ? Number(rawMin) : 0),
        showScore: obj.show_score !== false && obj.showScore !== false && filter.show_score !== false && filter.showScore !== false,
        showSnippet: (obj.show_snippet ?? obj.showSnippet ?? filter.show_snippet ?? filter.showSnippet) !== false,
        folder: Array.isArray(folder) ? String(folder[0] || "").trim() || undefined : (folder ? String(folder).trim() : undefined),
        excludePaths: exclude,
        title: obj.title ? String(obj.title).trim() : undefined,
    };
}

/** 生成插入到笔记里的 smart-connections 围栏块文本。 */
export function buildSmartConnectionsCodeblock(settings: Record<string, unknown> = {limit: 5, show_score: true, show_snippet: true}): string {
    return "```smart-connections\n" + JSON.stringify(settings, null, 2) + "\n```\n";
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

function normalizePathKey(p: string): string {
    return String(p || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
}

function renderHits(hits: RelatedNoteHit[], cfg: SmartConnectionsBlockConfig): string {
    const maxScore = Math.max(1, ...hits.map(h => h.score));
    const rows = hits.map(hit => `<button type="button" class="syfe-sc-row" data-sc-open="${escAttr(hit.path)}" title="${escAttr(hit.path)}">
        <span class="syfe-sc-row__head">
            <span class="syfe-sc-row__title">${esc(hit.title)}</span>
            ${cfg.showScore ? `<span class="syfe-sc-row__score">${hit.score.toFixed(2)}</span>` : ""}
        </span>
        <span class="syfe-sc-row__bar"><span class="syfe-sc-row__barfill" style="width:${Math.max(4, Math.round((hit.score / maxScore) * 100))}%"></span></span>
        ${cfg.showSnippet && hit.snippet ? `<span class="syfe-sc-row__snippet">${esc(hit.snippet)}</span>` : ""}
        ${hit.sharedTerms.length ? `<span class="syfe-sc-row__meta">共同词：${esc(hit.sharedTerms.join("、"))}</span>` : ""}
    </button>`).join("");
    return `<div class="syfe-sc-list">${rows}</div>`;
}

class SmartConnectionsBlockWidget extends WidgetType {
    constructor(
        readonly source: string,
        readonly currentPath: string,
        readonly onOpen?: (path: string, line?: number) => void,
    ) {
        super();
    }

    eq(other: SmartConnectionsBlockWidget): boolean {
        return other.source === this.source && other.currentPath === this.currentPath;
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-sc-block";
        wrap.contentEditable = "false";
        wrap.setAttribute("aria-label", "Smart Connections");

        const head = document.createElement("div");
        head.className = "syfe-sc-block__head";
        const badge = document.createElement("span");
        badge.className = "syfe-sc-block__badge";
        badge.textContent = "Smart Connections";
        const src = document.createElement("span");
        src.className = "syfe-sc-block__src";
        src.textContent = this.source.replace(/\s+/g, " ").trim().slice(0, 120) || "默认设置";
        src.title = this.source.slice(0, 500);
        head.appendChild(badge);
        head.appendChild(src);
        wrap.appendChild(head);

        const body = document.createElement("div");
        body.className = "syfe-sc-block__body";
        body.textContent = "正在查找相关笔记…";
        wrap.appendChild(body);

        wrap.addEventListener("mousedown", e => {
            if (!(e.target as HTMLElement).closest("[data-sc-open],a,button")) e.preventDefault();
            e.stopPropagation();
        });
        body.addEventListener("click", e => {
            const target = (e.target as HTMLElement).closest("[data-sc-open]") as HTMLElement | null;
            if (!target || !this.onOpen) return;
            e.preventDefault();
            e.stopPropagation();
            const p = target.dataset.scOpen || "";
            if (p) this.onOpen(p);
        });

        void this.render(body, view).finally(() => {
            if (wrap.isConnected) view.requestMeasure();
        });
        return wrap;
    }

    private async render(body: HTMLElement, view: EditorView): Promise<void> {
        let cfg: SmartConnectionsBlockConfig;
        try {
            cfg = parseSmartConnectionsBlockConfig(this.source);
        } catch (e) {
            body.innerHTML = `<div class="syfe-sc-error">${esc((e as Error)?.message || e)}</div>`;
            return;
        }
        try {
            const currentText = view.state.doc.toString();
            const result = await findRelatedNotes(this.currentPath, currentText, {
                limit: Math.min(60, cfg.limit + 12),
                excludePaths: cfg.excludePaths,
            });
            const folderKey = cfg.folder ? normalizePathKey(cfg.folder) : "";
            const hits = result.hits.filter(hit => {
                if (hit.score < cfg.minScore) return false;
                if (!folderKey) return true;
                const hp = normalizePathKey(hit.path);
                return hp.includes(folderKey) || hp.startsWith(folderKey.replace(/^\/+/, ""));
            }).slice(0, cfg.limit);
            const title = cfg.title ? `<div class="syfe-sc-title">${esc(cfg.title)}</div>` : "";
            if (!hits.length) {
                body.innerHTML = `${title}<div class="syfe-sc-empty">没有找到相关笔记</div>
                    <div class="syfe-sc-foot">扫描 ${result.scanned} 篇${result.truncated ? "（达到上限）" : ""}</div>`;
                return;
            }
            body.innerHTML = `${title}${renderHits(hits, cfg)}
                <div class="syfe-sc-foot">显示 ${hits.length} 篇 · 扫描 ${result.scanned} 篇 · 本地关键词相似度</div>`;
        } catch (e) {
            body.innerHTML = `<div class="syfe-sc-error">相关笔记查找失败：${esc((e as Error)?.message || e)}</div>`;
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

export interface Cm6SmartConnectionsOptions {
    currentPath: string;
    onOpen?: (path: string, line?: number) => void;
}

function buildDecorations(state: EditorState, opts: Cm6SmartConnectionsOptions): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanSmartConnectionsBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new SmartConnectionsBlockWidget(block.source, opts.currentPath, opts.onOpen),
            block: true,
        }).range(block.from, block.to));
    }
    return Decoration.set(ranges, true);
}

/** 在 CM6 编辑/阅读态接管 ```smart-connections 围栏块。 */
export function cm6SmartConnectionsBlocks(opts: Cm6SmartConnectionsOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: state => buildDecorations(state, opts),
        update(value, tr) {
            if (tr.docChanged) return buildDecorations(tr.state, opts);
            return value.map(tr.changes);
        },
        provide: f => EditorView.decorations.from(f),
    });
    return [field];
}