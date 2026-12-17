// 关系图谱卡片：用思源 refs 表构建文档引用关系 SVG，点击节点打开文档。
// 对应 Hearth 3.11 Graph 卡片（原生实现，不依赖 Graph 第三方插件）。
import {querySQL} from "../api/file";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const LS_GRAPH_LIMIT = "syfe-graph-card-limit-v1";

function readLimit(): number {
    try {
        const n = Math.round(Number(localStorage.getItem(LS_GRAPH_LIMIT) || "18"));
        return Number.isFinite(n) ? Math.max(5, Math.min(40, n)) : 18;
    } catch {
        return 18;
    }
}

export function graphCardHTML(): string {
    return `<div class="syfe-extra-graph">
        <div class="syfe-extra-inline syfe-extra-graph__cfg">
            <label class="syfe-extra-slide-interval">节点数 <input type="number" class="b3-text-field" min="5" max="40" data-extra-field="graphLimit" value="${readLimit()}"></label>
            <button type="button" class="b3-button b3-button--text syfe-pl__minibtn" data-extra-action="graph-refresh">刷新</button>
        </div>
        <div id="syfe-extra-graph" class="syfe-extra-graph__canvas"><div class="syfe-start__dash-empty">构建图谱中…</div></div>
    </div>`;
}

/** 构建关系图谱 HTML；供 Graph 卡片与 Leaf 视图卡的「关系图谱」视图模板共用。 */
export async function buildGraphHTML(): Promise<string> {
    try {
        const edgesRaw = await querySQL(
            "SELECT root_id AS src, def_block_root_id AS dst, COUNT(*) AS weight FROM refs WHERE root_id != def_block_root_id GROUP BY root_id, def_block_root_id ORDER BY weight DESC LIMIT 400",
        );
        const edges: Array<{src: string; dst: string; weight: number}> = [];
        for (const r of edgesRaw || []) {
            const src = String(r?.src || "");
            const dst = String(r?.dst || "");
            if (!src || !dst || src === dst) continue;
            edges.push({src, dst, weight: Math.max(1, Number(r?.weight) || 1)});
        }
        if (!edges.length) {
            return `<div class="syfe-start__dash-empty">还没有文档引用关系；在笔记里用 (( 引用其他文档后会自动出现在这里</div>`;
        }
        const degree = new Map<string, number>();
        for (const e of edges) {
            degree.set(e.src, (degree.get(e.src) || 0) + e.weight);
            degree.set(e.dst, (degree.get(e.dst) || 0) + e.weight);
        }
        const limit = readLimit();
        const topIds = Array.from(degree.entries())
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, limit)
            .map(([id]) => id);
        const allowed = new Set(topIds);
        const visibleEdges = edges.filter(e => allowed.has(e.src) && allowed.has(e.dst)).slice(0, 90);
        const idsSql = topIds.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
        const rows = await querySQL(`SELECT id, content, hpath FROM blocks WHERE type = 'd' AND id IN (${idsSql}) LIMIT ${limit}`);
        const docs = new Map<string, {title: string; hpath: string}>();
        for (const r of rows || []) {
            const id = String(r?.id || "");
            if (!id) continue;
            docs.set(id, {
                title: String(r?.content || "未命名").replace(/\s+/g, " ").trim() || "未命名",
                hpath: String(r?.hpath || ""),
            });
        }
        const nodes = topIds.filter(id => docs.has(id));
        if (!nodes.length) {
            return `<div class="syfe-start__dash-empty">没有找到可显示的文档节点</div>`;
        }
        // 径向布局：连接最多的文档居中，其余均匀分布在外圈
        const cx = 300;
        const cy = 172;
        const radius = 122;
        const pos = new Map<string, {x: number; y: number}>();
        const center = nodes[0];
        pos.set(center, {x: cx, y: cy});
        const outer = nodes.slice(1);
        outer.forEach((id, i) => {
            const angle = -Math.PI / 2 + (i / Math.max(1, outer.length)) * Math.PI * 2;
            pos.set(id, {
                x: Math.round(cx + Math.cos(angle) * radius),
                y: Math.round(cy + Math.sin(angle) * radius),
            });
        });
        const lineHTML = visibleEdges.map(e => {
            const a = pos.get(e.src);
            const b = pos.get(e.dst);
            if (!a || !b) return "";
            const op = Math.min(0.75, 0.25 + e.weight * 0.08);
            return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="currentColor" stroke-opacity="${op.toFixed(2)}" stroke-width="${Math.min(4, 1 + e.weight * 0.4).toFixed(1)}"></line>`;
        }).join("");
        const nodeHTML = nodes.map(id => {
            const p = pos.get(id)!;
            const d = docs.get(id)!;
            const deg = degree.get(id) || 1;
            const r = Math.min(26, 14 + Math.sqrt(deg) * 1.8);
            const label = d.title.length > 7 ? `${d.title.slice(0, 6)}…` : d.title;
            return `<g class="syfe-graph-node${id === center ? " is-center" : ""}" data-extra-action="graph-open" data-doc-id="${esc(id)}" role="button" tabindex="0">
                <title>${esc(d.title)}${d.hpath ? ` · ${esc(d.hpath)}` : ""}</title>
                <circle cx="${p.x}" cy="${p.y}" r="${r.toFixed(1)}"></circle>
                <text x="${p.x}" y="${p.y + r + 12}" text-anchor="middle">${esc(label)}</text>
            </g>`;
        }).join("");
        return `<svg class="syfe-graph-svg" viewBox="0 0 600 340" role="img" aria-label="文档关系图谱">
            <g class="syfe-graph-edges">${lineHTML}</g>
            <g class="syfe-graph-nodes">${nodeHTML}</g>
        </svg><div class="syfe-start__dash-time syfe-graph-summary">${nodes.length} 篇文档 · ${visibleEdges.length} 条引用 · 点击节点打开</div>`;
    } catch (e) {
        return `<div class="syfe-start__dash-empty">图谱构建失败：${esc((e as Error)?.message || e)}</div>`;
    }
}

export async function loadGraphCard(): Promise<void> {
    // 同一张图谱卡可能同时存在于主看板 / 浮窗 / 右侧栏，渲染所有副本
    const hosts = Array.from(document.querySelectorAll<HTMLElement>('[id="syfe-extra-graph"]'));
    if (!hosts.length) return;
    const html = await buildGraphHTML();
    hosts.forEach(h => { if (h.isConnected) h.innerHTML = html; });
}