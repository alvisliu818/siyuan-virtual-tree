// Canvas AI 场景工具（editing-toolbar Canvas AI 按功能并入纯函数层）。
//
// 覆盖参考模块里目标画布页签原先缺少的三类能力：
//  - 引用笔记（[[笔记]]）生成知识地图蓝图并排版落盘；
//  - 画布全局指令的 layoutNodes / replaceExistingEdges 应用模型；
//  - 「整理画布」关键词的确定性树形重排计划（AI 失败时的兜底）。

export interface CanvasAiNodeLike {
    id: string;
    type: string;
    x: number;
    y: number;
    width: number;
    height: number;
    text?: string;
    color?: string;
    label?: string;
    [key: string]: any;
}

export interface CanvasAiEdgeLike {
    id?: string;
    fromNode: string;
    toNode: string;
    label?: string;
    [key: string]: any;
}

export interface CanvasAiDraft {
    text: string;
    relation: string;
    color: string;
    rawId: string;
    connectTo: string;
}

export interface CanvasAiInstructionPlan {
    addNodes: CanvasAiDraft[];
    addEdges: {fromNode: string; toNode: string; label: string}[];
    layoutNodes: {nodeId: string; column: number; row: number}[];
    replaceExistingEdges: boolean;
}

export interface CanvasKnowledgeMapNodeDraft {
    id: string;
    type: "concept" | "detail";
    title: string;
    content: string;
    level: number;
    group?: string;
}

export interface CanvasKnowledgeMapEdgeDraft {
    from: string;
    to: string;
    relation?: string;
}

export interface CanvasKnowledgeMapBoardConnectionDraft {
    nodeId: string;
    existingNodeId: string;
    relation?: string;
}

export interface CanvasKnowledgeMapBlueprint {
    nodes: CanvasKnowledgeMapNodeDraft[];
    edges: CanvasKnowledgeMapEdgeDraft[];
    boardConnections: CanvasKnowledgeMapBoardConnectionDraft[];
}

export interface CanvasLayoutDraft {
    nodeId: string;
    column: number;
    row: number;
}

export interface CanvasAiPosition {
    x: number;
    y: number;
}

const COLOR_ALIASES: Record<string, string> = {
    red: "1", orange: "2", yellow: "3", green: "4", cyan: "5", blue: "5", purple: "6", pink: "1",
};

export function canvasAiString(raw: unknown): string {
    return typeof raw === "string" ? raw.trim() : (typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "");
}

export function normalizeCanvasAiColor(raw: unknown): string {
    const value = canvasAiString(raw).toLowerCase();
    if (["1", "2", "3", "4", "5", "6"].includes(value)) return value;
    return COLOR_ALIASES[value] || "";
}

export function extractCanvasAiJson(raw: string): any {
    let out = String(raw || "").trim();
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(out);
    if (fence) out = fence[1]!.trim();
    const objStart = out.indexOf("{");
    const arrStart = out.indexOf("[");
    let start = objStart;
    if (start < 0 || (arrStart >= 0 && arrStart < start)) start = arrStart;
    if (start >= 0) {
        const open = out[start];
        const end = out.lastIndexOf(open === "{" ? "}" : "]");
        if (end > start) out = out.slice(start, end + 1);
    }
    try {
        return JSON.parse(out);
    } catch (e: any) {
        throw new Error(`AI 返回的画布 JSON 无法解析：${e?.message || e}`);
    }
}

export function normalizeCanvasAiDraft(raw: any): CanvasAiDraft | null {
    if (typeof raw === "string") {
        const text = raw.trim();
        return text ? {text: text.slice(0, 4000), relation: "", color: "", rawId: "", connectTo: ""} : null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const title = canvasAiString(raw.title ?? raw.name ?? raw.heading);
    const body = canvasAiString(raw.body ?? raw.content ?? raw.text ?? raw.markdown);
    const text = (title && body ? `${title}\n\n${body}` : (title || body)).trim();
    if (!text) return null;
    return {
        text: text.slice(0, 4000),
        relation: canvasAiString(raw.relation ?? raw.label ?? raw.edgeLabel).slice(0, 80),
        color: normalizeCanvasAiColor(raw.color),
        rawId: canvasAiString(raw.id ?? raw.key ?? raw.ref).slice(0, 64),
        connectTo: canvasAiString(raw.connectTo ?? raw.connect ?? raw.parent ?? raw.after).slice(0, 120),
    };
}

export function parseCanvasExpansionResponse(content: string): CanvasAiDraft[] {
    const parsed = extractCanvasAiJson(content);
    const rawNodes: unknown[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.nodes)
            ? parsed.nodes
            : Array.isArray(parsed?.items)
                ? parsed.items
                : Array.isArray(parsed?.children)
                    ? parsed.children
                    : [];
    const nodes = rawNodes.map(item => normalizeCanvasAiDraft(item)).filter((item): item is CanvasAiDraft => !!item).slice(0, 6);
    if (!nodes.length) throw new Error("Canvas AI 没有返回可用的节点");
    return nodes;
}

function normalizeInstructionEdge(raw: any): {fromNode: string; toNode: string; label: string} | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const fromNode = canvasAiString(raw.fromNode ?? raw.from ?? raw.source).slice(0, 120);
    const toNode = canvasAiString(raw.toNode ?? raw.to ?? raw.target).slice(0, 120);
    if (!fromNode || !toNode || fromNode === toNode) return null;
    return {fromNode, toNode, label: canvasAiString(raw.label ?? raw.relation).slice(0, 80)};
}

function normalizeInstructionLayout(raw: any): CanvasLayoutDraft | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const nodeId = canvasAiString(raw.nodeId ?? raw.id ?? raw.node ?? raw.ref).slice(0, 120);
    if (!nodeId) return null;
    const column = Math.max(0, Math.min(100, Math.round(Number(raw.column ?? raw.col ?? 0)) || 0));
    const row = Math.max(0, Math.min(500, Math.round(Number(raw.row ?? 0)) || 0));
    return {nodeId, column, row};
}

export function parseCanvasInstructionResponse(content: string): CanvasAiInstructionPlan {
    const parsed = extractCanvasAiJson(content);
    const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    const listOf = (...keys: string[]): unknown[] => {
        if (!record) return [];
        for (const key of keys) if (Array.isArray(record[key])) return record[key] as unknown[];
        return [];
    };
    const directItems: unknown[] = Array.isArray(parsed) ? parsed : [];
    const rawNodes = directItems.length
        ? directItems.filter(item => item && typeof item === "object" && !("nodeId" in item) && !("column" in item)
            && !(("fromNode" in item || "from" in item) && ("toNode" in item || "to" in item)))
        : listOf("addNodes", "nodes", "items");
    const addNodes = rawNodes.map(item => normalizeCanvasAiDraft(item))
        .filter((item): item is CanvasAiDraft => !!item).slice(0, 10);
    const rawEdges = directItems.length && !addNodes.length ? directItems : listOf("addEdges", "edges");
    const addEdges = rawEdges.map(item => normalizeInstructionEdge(item))
        .filter((item): item is {fromNode: string; toNode: string; label: string} => !!item).slice(0, 16);
    const rawLayout = directItems.length && !addNodes.length ? directItems : listOf("layoutNodes", "layout", "moves");
    const layoutNodes = rawLayout.map(item => normalizeInstructionLayout(item))
        .filter((item): item is CanvasLayoutDraft => !!item).slice(0, 80);
    const replaceRaw = record?.replaceExistingEdges;
    const replaceExistingEdges = replaceRaw === true || /^(true|1|yes)$/i.test(canvasAiString(replaceRaw));
    if (!addNodes.length && !addEdges.length && !layoutNodes.length) {
        throw new Error("Canvas AI 没有返回可应用的画布操作");
    }
    return {addNodes, addEdges, layoutNodes, replaceExistingEdges};
}

export function extractCanvasWikiRefs(text: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const source = String(text || "");
    for (const match of source.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
        const raw = match[1] || "";
        const target = raw.split("|")[0]!.split("#")[0]!.trim();
        if (!target || /^(?:https?:|mailto:|data:|siyuan:)/i.test(target)) continue;
        const key = target.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(target);
    }
    return out;
}

export function isCanvasKnowledgeMapInstruction(text: string): boolean {
    const value = String(text || "");
    return /知识地图|知识图谱|思维导图|结构图|转[为成]画布|整理成画布|生成画布|knowledge\s*map|mind\s*map|(?:convert|turn|into).*canvas/i.test(value);
}

export function isCanvasReorganizeInstruction(text: string): boolean {
    const value = String(text || "");
    if (isCanvasKnowledgeMapInstruction(value)) return false;
    return /整理.*(?:画布|布局|结构|节点|版面)|重排|重新布局|自动布局|整理布局|对齐.*节点|减少.*交叉|reorganize|re-?layout|tidy|clean.*layout|organize.*(?:board|canvas|nodes)/i.test(value);
}

function normalizeKnowledgeMapNode(raw: any, index: number, usedIds: Set<string>): CanvasKnowledgeMapNodeDraft | null {
    if (typeof raw === "string") {
        const title = raw.trim();
        if (!title) return null;
        raw = {title};
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const title = canvasAiString(raw.title ?? raw.name ?? raw.heading ?? raw.label);
    const content = canvasAiString(raw.content ?? raw.body ?? raw.detail ?? raw.markdown ?? raw.text);
    const label = (title || content).trim();
    if (!label) return null;
    const type: "concept" | "detail" = raw.type === "detail" ? "detail" : "concept";
    const levelRaw = Number(raw.level);
    const level = Number.isFinite(levelRaw) && levelRaw > 0
        ? Math.max(1, Math.min(6, Math.round(levelRaw)))
        : (type === "detail" ? 2 : 1);
    let id = canvasAiString(raw.id ?? raw.key ?? raw.ref).slice(0, 64);
    if (!id) id = `k_${index + 1}`;
    const base = id;
    let n = 2;
    while (usedIds.has(id)) id = `${base}_${n++}`;
    usedIds.add(id);
    const group = canvasAiString(raw.group ?? raw.section).slice(0, 80) || undefined;
    return {
        id,
        type,
        title: (title || label.split(/\r?\n/)[0] || label).slice(0, 160),
        content: (content || (title ? "" : label)).slice(0, 4000),
        level,
        ...(group ? {group} : {}),
    };
}

function normalizeKnowledgeMapEdge(raw: any, nodeIds: Set<string>): CanvasKnowledgeMapEdgeDraft | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const from = canvasAiString(raw.from ?? raw.fromNode ?? raw.source ?? raw.parent).slice(0, 64);
    const to = canvasAiString(raw.to ?? raw.toNode ?? raw.target ?? raw.child).slice(0, 64);
    if (!from || !to || from === to || !nodeIds.has(from) || !nodeIds.has(to)) return null;
    const relation = canvasAiString(raw.relation ?? raw.label ?? raw.type).slice(0, 60) || undefined;
    return {from, to, ...(relation ? {relation} : {})};
}

function normalizeKnowledgeMapBoardConnection(raw: any, nodeIds: Set<string>, existingIds: Set<string>): CanvasKnowledgeMapBoardConnectionDraft | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const nodeId = canvasAiString(raw.nodeId ?? raw.node ?? raw.fromNode ?? raw.from ?? raw.target).slice(0, 64);
    const existingNodeId = canvasAiString(raw.existingNodeId ?? raw.existingNode ?? raw.boardNodeId ?? raw.toNode ?? raw.to).slice(0, 120);
    if (!nodeId || !existingNodeId || !nodeIds.has(nodeId) || !existingIds.has(existingNodeId)) return null;
    const relation = canvasAiString(raw.relation ?? raw.label).slice(0, 60) || undefined;
    return {nodeId, existingNodeId, ...(relation ? {relation} : {})};
}

export function parseCanvasKnowledgeMapResponse(
    content: string,
    options: {existingNodeIds?: string[]} = {},
): CanvasKnowledgeMapBlueprint {
    const parsed = extractCanvasAiJson(content);
    const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    const rawNodes: any[] = record && Array.isArray(record.nodes) ? record.nodes : (Array.isArray(parsed) ? parsed : []);
    const usedIds = new Set<string>();
    const nodes = rawNodes.map((item: any, index: number) => normalizeKnowledgeMapNode(item, index, usedIds))
        .filter((item: any): item is CanvasKnowledgeMapNodeDraft => !!item).slice(0, 24);
    if (!nodes.length) throw new Error("Canvas AI 没有返回可用的知识地图节点");
    const nodeIds = new Set<string>(nodes.map((node: CanvasKnowledgeMapNodeDraft) => node.id));
    const existingIds = new Set<string>(options.existingNodeIds || []);
    const edgeSeen = new Set<string>();
    const edges: CanvasKnowledgeMapEdgeDraft[] = [];
    const rawEdges: any[] = record && Array.isArray(record.edges) ? record.edges : [];
    for (const raw of rawEdges) {
        const edge = normalizeKnowledgeMapEdge(raw, nodeIds);
        if (!edge) continue;
        const key = `${edge.from}->${edge.to}|${edge.relation || ""}`;
        if (edgeSeen.has(key)) continue;
        edgeSeen.add(key);
        edges.push(edge);
        if (edges.length >= 48) break;
    }
    const rawConnections: any[] = record && Array.isArray(record.boardConnections) ? record.boardConnections : [];
    const boardConnections = rawConnections
        .map((raw: any) => normalizeKnowledgeMapBoardConnection(raw, nodeIds, existingIds))
        .filter((item: any): item is CanvasKnowledgeMapBoardConnectionDraft => !!item)
        .slice(0, 12);
    return {nodes, edges, boardConnections};
}

function compareNodes(a: CanvasAiNodeLike | undefined, b: CanvasAiNodeLike | undefined): number {
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    return (a.y - b.y) || (a.x - b.x) || a.id.localeCompare(b.id);
}

function sortLayoutNodes(nodes: CanvasLayoutDraft[]): CanvasLayoutDraft[] {
    return [...nodes].sort((a, b) => (a.column - b.column) || (a.row - b.row) || a.nodeId.localeCompare(b.nodeId));
}

/** 确定性画布重排：按连线树/森林 BFS 分层，叶子顺序分配行号，父节点居中于子树。 */
export function buildDeterministicCanvasReorganizationPlan(
    nodes: CanvasAiNodeLike[],
    edges: CanvasAiEdgeLike[],
    options: {selectedIds?: string[]; instruction?: string} = {},
): CanvasAiInstructionPlan {
    const empty: CanvasAiInstructionPlan = {addNodes: [], addEdges: [], layoutNodes: [], replaceExistingEdges: false};
    const regular = (nodes || []).filter(node => node && node.type !== "group");
    const selectedSet = new Set((options.selectedIds || []).filter(id => regular.some(node => node.id === id)));
    const scope = selectedSet.size ? regular.filter(node => selectedSet.has(node.id)) : regular;
    if (!scope.length) return empty;
    const nodeMap = new Map(scope.map(node => [node.id, node]));
    const scopeIds = new Set(nodeMap.keys());
    const outgoing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    for (const id of scopeIds) {
        outgoing.set(id, []);
        incoming.set(id, []);
    }
    for (const edge of edges || []) {
        if (!edge || edge.fromNode === edge.toNode || !scopeIds.has(edge.fromNode) || !scopeIds.has(edge.toNode)) continue;
        const out = outgoing.get(edge.fromNode)!;
        if (!out.includes(edge.toNode)) out.push(edge.toNode);
        const inc = incoming.get(edge.toNode)!;
        if (!inc.includes(edge.fromNode)) inc.push(edge.fromNode);
    }
    outgoing.forEach((targets, id) => targets.sort((a, b) => compareNodes(nodeMap.get(a), nodeMap.get(b))));
    incoming.forEach((sources, id) => sources.sort((a, b) => compareNodes(nodeMap.get(a), nodeMap.get(b))));

    const layoutNodes: CanvasLayoutDraft[] = [];
    let rowOffset = 0;
    const remaining = [...scope].sort((a, b) => compareNodes(a, b));
    const connected = remaining.filter(node => (outgoing.get(node.id)?.length || 0) > 0 || (incoming.get(node.id)?.length || 0) > 0);
    const isolated = remaining.filter(node => (outgoing.get(node.id)?.length || 0) === 0 && (incoming.get(node.id)?.length || 0) === 0);
    const orderedRemaining = [...connected, ...isolated];
    const positioned = new Set<string>();
    const positions = new Map<string, {column: number; row: number}>();

    const placeTree = (rootId: string): {minRow: number; maxRow: number; rows: Map<string, number[]>} => {
        const visited = new Set<string>();
        const rowListByNode = new Map<string, number[]>();
        let nextLeafRow = rowOffset;

        const visit = (id: string, depth: number): number[] => {
            if (visited.has(id)) {
                const old = rowListByNode.get(id);
                if (old && old.length) return old;
                // 跨树重复节点：保留首个位置的引用，避免无限递归
                return [nextLeafRow];
            }
            visited.add(id);
            positioned.add(id);
            const children = outgoing.get(id) || [];
            const childRows: number[] = [];
            for (const child of children) {
                if (!scopeIds.has(child)) continue;
                const rows = visit(child, depth + 1);
                childRows.push(...rows);
            }
            const rows = childRows.length ? childRows : [nextLeafRow++];
            const row = Math.round((Math.min(...rows) + Math.max(...rows)) / 2);
            const existing = positions.get(id);
            if (!existing || depth < existing.column) positions.set(id, {column: depth, row});
            rowListByNode.set(id, rows);
            return rows;
        };
        const rows = visit(rootId, 0);
        const maxRow = Math.max(...rows, nextLeafRow - 1);
        return {minRow: rowOffset, maxRow, rows: rowListByNode};
    };

    for (const node of orderedRemaining) {
        if (positioned.has(node.id)) continue;
        // 优先从未被引用（incoming 空）的节点开始；没有则取当前节点
        const roots = orderedRemaining.filter(candidate => !positioned.has(candidate.id)
            && (incoming.get(candidate.id) || []).every(parent => !scopeIds.has(parent) || positioned.has(parent) || !nodeMap.has(parent)));
        const start = roots.find(r => incoming.get(r.id)!.length === 0) || roots[0] || node;
        const result = placeTree(start.id);
        rowOffset = result.maxRow + 2;
    }

    // 未连边节点也按原顺序排成单独行，避免漏排
    for (const node of orderedRemaining) {
        if (positions.has(node.id)) continue;
        positions.set(node.id, {column: 0, row: rowOffset++});
    }

    for (const node of scope) {
        const pos = positions.get(node.id);
        if (pos) layoutNodes.push({nodeId: node.id, column: pos.column, row: pos.row});
    }
    return {...empty, layoutNodes: sortLayoutNodes(layoutNodes)};
}

export function mergeCanvasReorganizationPlans(
    reviewedPlan: CanvasAiInstructionPlan,
    fallbackPlan: CanvasAiInstructionPlan,
): CanvasAiInstructionPlan {
    const byId = new Map<string, CanvasLayoutDraft>();
    for (const item of fallbackPlan.layoutNodes || []) byId.set(item.nodeId, item);
    for (const item of reviewedPlan.layoutNodes || []) byId.set(item.nodeId, item);
    return {
        addNodes: [],
        addEdges: reviewedPlan.addEdges || [],
        layoutNodes: sortLayoutNodes([...byId.values()]),
        replaceExistingEdges: (reviewedPlan.addEdges?.length || 0) > 0 && reviewedPlan.replaceExistingEdges,
    };
}

/** 将 column/row 草案换算成不重叠的像素坐标（保留每列最大宽、每行最大高）。 */
export function applyCanvasLayoutDrafts(
    nodes: CanvasAiNodeLike[],
    layoutNodes: CanvasLayoutDraft[],
    options: {originX?: number; originY?: number; columnGap?: number; rowGap?: number} = {},
): Map<string, CanvasAiPosition> {
    const nodeMap = new Map(nodes.map(node => [node.id, node]));
    const drafts = layoutNodes.filter(item => nodeMap.has(item.nodeId));
    const result = new Map<string, CanvasAiPosition>();
    if (!drafts.length) return result;
    const colGap = options.columnGap ?? 96;
    const rowGap = options.rowGap ?? 48;
    const columns = [...new Set(drafts.map(item => item.column))].sort((a, b) => a - b);
    const rows = [...new Set(drafts.map(item => item.row))].sort((a, b) => a - b);
    const colWidth = new Map<number, number>();
    const rowHeight = new Map<number, number>();
    for (const item of drafts) {
        const node = nodeMap.get(item.nodeId)!;
        colWidth.set(item.column, Math.max(colWidth.get(item.column) || 0, Number(node.width) || 260));
        rowHeight.set(item.row, Math.max(rowHeight.get(item.row) || 0, Number(node.height) || 96));
    }
    const originX = options.originX ?? 0;
    const originY = options.originY ?? 0;
    const xByCol = new Map<number, number>();
    let cursorX = originX;
    for (const col of columns) {
        xByCol.set(col, cursorX);
        cursorX += (colWidth.get(col) || 260) + colGap;
    }
    const yByRow = new Map<number, number>();
    let cursorY = originY;
    for (const row of rows) {
        yByRow.set(row, cursorY);
        cursorY += (rowHeight.get(row) || 96) + rowGap;
    }
    for (const item of drafts) {
        const node = nodeMap.get(item.nodeId)!;
        const colX = xByCol.get(item.column) ?? originX;
        const rowY = yByRow.get(item.row) ?? originY;
        const width = Number(node.width) || 260;
        const height = Number(node.height) || 96;
        const colW = colWidth.get(item.column) || width;
        const rowH = rowHeight.get(item.row) || height;
        result.set(item.nodeId, {
            x: Math.round(colX + (colW - width) / 2),
            y: Math.round(rowY + (rowH - height) / 2),
        });
    }
    return result;
}

export interface CanvasKnowledgeMapLayoutOptions {
    measure: (text: string) => {width: number; height: number};
    makeId: () => string;
    existingNodeIds?: Set<string>;
    anchor?: {x: number; y: number; width: number; height: number} | null;
    columnGap?: number;
    rowGap?: number;
}

export interface CanvasKnowledgeMapLayoutResult {
    nodes: CanvasAiNodeLike[];
    edges: {fromNode: string; toNode: string; label: string}[];
}

/** 将知识地图蓝图排版成可直接加入 JSON Canvas 的文本节点与连线。 */
export function layoutCanvasKnowledgeMap(
    blueprint: CanvasKnowledgeMapBlueprint,
    options: CanvasKnowledgeMapLayoutOptions,
): CanvasKnowledgeMapLayoutResult {
    const existing = options.existingNodeIds || new Set<string>();
    const idMap = new Map<string, string>();
    const used = new Set(existing);
    const makeUniqueId = (): string => {
        for (let i = 0; i < 20; i++) {
            const id = options.makeId();
            if (id && !used.has(id)) {
                used.add(id);
                return id;
            }
        }
        return `n_${Date.now().toString(36)}_${used.size}`;
    };

    const drafts = blueprint.nodes.map(node => {
        const text = (node.content && node.title && !node.content.startsWith(node.title)
            ? `${node.title}\n\n${node.content}`
            : (node.title || node.content || "")).trim();
        const size = options.measure(text);
        return {
            draft: node,
            id: makeUniqueId(),
            text: text.slice(0, 4000),
            width: Math.max(180, Math.round(size.width || 260)),
            height: Math.max(72, Math.round(size.height || 96)),
            column: Math.max(0, Math.min(10, (node.level || (node.type === "detail" ? 2 : 1)) - 1)),
        };
    });
    drafts.forEach(item => idMap.set(item.draft.id, item.id));
    if (!drafts.length) return {nodes: [], edges: []};

    const columns = [...new Set(drafts.map(item => item.column))].sort((a, b) => a - b);
    const colWidth = new Map<number, number>();
    for (const item of drafts) colWidth.set(item.column, Math.max(colWidth.get(item.column) || 0, item.width));
    const gapX = options.columnGap ?? 96;
    const gapY = options.rowGap ?? 42;
    let startX = 0;
    let startY = 0;
    if (options.anchor) {
        startX = options.anchor.x + options.anchor.width + gapX;
        startY = options.anchor.y;
    }
    const xByCol = new Map<number, number>();
    let cursorX = startX;
    for (const col of columns) {
        xByCol.set(col, cursorX);
        cursorX += (colWidth.get(col) || 260) + gapX;
    }
    const nodes: CanvasAiNodeLike[] = [];
    // 按 (column, 层级) 排序后在各列内从上到下放置，列内步进该节点高度 + 间距。
    const sorted = [...drafts].sort((a, b) => (a.column - b.column) || a.draft.level - b.draft.level);
    const rowCursor = new Map<number, number>();
    for (const col of columns) rowCursor.set(col, startY);
    for (const item of sorted) {
        const colX = xByCol.get(item.column) ?? startX;
        const colW = colWidth.get(item.column) || item.width;
        const y = rowCursor.get(item.column) ?? startY;
        nodes.push({
            id: item.id,
            type: "text",
            x: Math.round(colX + (colW - item.width) / 2),
            y: Math.round(y),
            width: item.width,
            height: item.height,
            text: item.text,
        });
        rowCursor.set(item.column, y + item.height + gapY);
    }

    const edges: {fromNode: string; toNode: string; label: string}[] = [];
    const edgeSeen = new Set<string>();
    const pushEdge = (fromNode: string, toNode: string, label = "") => {
        if (!fromNode || !toNode || fromNode === toNode) return;
        const key = `${fromNode}->${toNode}|${label}`;
        if (edgeSeen.has(key)) return;
        edgeSeen.add(key);
        edges.push({fromNode, toNode, label: label.slice(0, 80)});
    };
    for (const edge of blueprint.edges || []) {
        pushEdge(idMap.get(edge.from) || "", idMap.get(edge.to) || "", edge.relation || "");
    }
    for (const connection of blueprint.boardConnections || []) {
        const newNodeId = idMap.get(connection.nodeId);
        if (newNodeId) pushEdge(connection.existingNodeId, newNodeId, connection.relation || "延伸");
    }
    return {nodes, edges};
}

// ===== Canvas AI article / slides 派生 Markdown（editing-toolbar Canvas AI 按功能并入） =====

export type CanvasDocumentMode = "article" | "slides";

/** 从指令识别「生成文章 / 生成幻灯片」意图。 */
export function detectCanvasDocumentMode(instruction: string): CanvasDocumentMode | null {
    const value = String(instruction || "");
    if (/幻灯片|ppt|slides?|演示文稿|演示|deck|讲义/i.test(value)) return "slides";
    if (/文章|长文|文稿|博客|总结成文|写成文|article|blog\s*post|essay/i.test(value)) return "article";
    return null;
}

/** 画布 AI 返回内容的 JSON（可选 slides/article 结构）或 Markdown 规范化。 */
export function normalizeCanvasDocumentMarkdown(
    raw: string,
    mode: CanvasDocumentMode,
    opts: {title?: string} = {},
): string {
    let text = String(raw || "").replace(/\r\n?/g, "\n").trim();
    if (!text) throw new Error("AI 没有返回可用的 Markdown 内容");
    const fence = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
    if (fence) text = fence[1]!.trim();
    if (!text) throw new Error("AI 没有返回可用的 Markdown 内容");

    const title = String(opts.title || "").trim();
    const fromJson = (() => {
        if (!/^[\[{]/.test(text)) return null;
        try {
            return JSON.parse(text);
        } catch {
            return null;
        }
    })();
    if (fromJson) {
        if (mode === "slides") {
            const list: any[] = Array.isArray(fromJson)
                ? fromJson
                : (Array.isArray(fromJson.slides) ? fromJson.slides : (Array.isArray(fromJson.items) ? fromJson.items : []));
            if (list.length) {
                const slides = list.map((item, i) => {
                    if (typeof item === "string") return item.trim();
                    if (!item || typeof item !== "object") return "";
                    const heading = canvasAiString(item.title ?? item.heading ?? item.name);
                    const body = canvasAiString(item.content ?? item.body ?? item.markdown ?? item.text);
                    const notes = canvasAiString(item.notes ?? item.speakerNotes);
                    return [
                        heading ? `## ${heading}` : (i === 0 && title ? `## ${title}` : ""),
                        body,
                        notes ? `<!-- 演讲者备注：${notes.replace(/-->/g, "—>")} -->` : "",
                    ].filter(Boolean).join("\n\n");
                }).filter(Boolean);
                if (slides.length) text = slides.join("\n\n---\n\n");
            }
        } else if (!Array.isArray(fromJson) && typeof fromJson === "object") {
            const heading = canvasAiString(fromJson.title ?? fromJson.heading);
            const body = canvasAiString(fromJson.markdown ?? fromJson.article ?? fromJson.content ?? fromJson.body ?? fromJson.text);
            if (body) text = `${heading ? `# ${heading}\n\n` : ""}${body}`.trim();
        }
    }

    if (mode === "article") {
        text = text.replace(/\n{3,}/g, "\n\n").trim();
        if (!/^\s*#\s+/.test(text)) {
            const heading = title || "未命名文章";
            text = `# ${heading}\n\n${text}`;
        }
        return text;
    }

    // slides：统一用 --- 分隔；若模型用多个 ## 标题分页，则补分隔线。
    let slides = text.split(/\n\s*-{3,}\s*\n/).map(s => s.trim()).filter(Boolean);
    if (slides.length === 1) {
        const headingParts = text.split(/\n(?=##\s+)/).map(s => s.trim()).filter(Boolean);
        if (headingParts.length > 1) slides = headingParts;
    }
    if (!slides.length) {
        slides = [`## ${title || "未命名幻灯片"}\n\n${text.trim()}`];
    }
    return slides.join("\n\n---\n\n");
}

/** 默认输出 Markdown 文件名（与画布同目录）。 */
export function defaultCanvasDocumentName(canvasPath: string, mode: CanvasDocumentMode): string {
    const clean = String(canvasPath || "").replace(/\\/g, "/").split("/").pop() || "canvas";
    const stem = clean.replace(/\.canvas$/i, "").trim() || "canvas";
    return `${stem}-${mode === "slides" ? "幻灯片" : "文章"}.md`;
}