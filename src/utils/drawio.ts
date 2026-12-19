// Draw.io (diagrams.net) 本地能力：解析 mxfile/mxGraphModel XML、离线 SVG 渲染、
// 交互预览数据与 SVG/PNG 导出。渲染器覆盖常见流程图/架构图图元（矩形、圆角、
// 椭圆、菱形、三角形、泳道、文本、直线/折线/曲线边与箭头），不依赖在线 viewer。
import {readBinaryFile, readTextFile, writeBinaryFile, writeFile} from "../api/file";
import {basename, dirname, joinPath} from "../utils/path";

export interface DrawioPage {
    id: string;
    name: string;
    xml: string;
    width: number;
    height: number;
}

export interface DrawioDiagram {
    pages: DrawioPage[];
    xml: string;
}

export interface DrawioSvgResult {
    svg: string;
    width: number;
    height: number;
    pageName: string;
    pageIndex: number;
    pageCount: number;
}

interface DrawioCell {
    id: string;
    parent: string;
    value: string;
    style: Record<string, string>;
    vertex: boolean;
    edge: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
    points: {x: number; y: number}[];
    sourcePoint?: {x: number; y: number};
    targetPoint?: {x: number; y: number};
    source?: string;
    target?: string;
}

export const EMPTY_DRAWIO_XML = `<mxfile host="siyuan-virtual-tree" modified="${new Date().toISOString()}" agent="siyuan-virtual-tree" version="24.7.17">
  <diagram id="page-1" name="Page-1">
    <mxGraphModel dx="1100" dy="760" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>`;

function parseXmlDoc(xml: string): Document | null {
    try {
        const doc = new DOMParser().parseFromString(xml, "text/xml");
        if (doc.getElementsByTagName("parsererror").length) return null;
        return doc;
    } catch {
        return null;
    }
}

function xmlSerialize(el: Element): string {
    return new XMLSerializer().serializeToString(el);
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
    const ds = new DecompressionStream("deflate-raw" as any);
    const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function decodeCompressedPage(text: string): Promise<string> {
    const clean = text.replace(/\s+/g, "");
    if (!clean) return "";
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    try {
        const inflated = await inflateRaw(bytes);
        return new TextDecoder().decode(inflated);
    } catch {
        // macOS Chrome 早期版本或非 raw deflate；尝试 zlib 包装
        try {
            const ds = new DecompressionStream("deflate" as any);
            const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(ds);
            return new TextDecoder().decode(await new Response(stream).arrayBuffer());
        } catch {
            // 最后尝试 UTF-8 原文（未压缩 base64 编码的 XML）
            try {
                const decoded = decodeURIComponent(binary);
                if (decoded.includes("<")) return decoded;
            } catch {
                // ignore
            }
            throw new Error("Draw.io 压缩页解码失败");
        }
    }
}

function makeDefaultModelXml(): string {
    return `<mxGraphModel dx="1100" dy="760" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="850" pageHeight="1100" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>`;
}

async function pageFromDiagramElement(diagram: Element): Promise<DrawioPage> {
    const name = diagram.getAttribute("name") || "Page-1";
    const id = diagram.getAttribute("id") || name;
    let xml = "";
    const modelChild = Array.from(diagram.children).find(el => el.tagName === "mxGraphModel");
    if (modelChild) {
        xml = xmlSerialize(modelChild);
    } else {
        const text = (diagram.textContent || "").trim();
        if (text.startsWith("<")) {
            xml = text;
        } else if (text) {
            try {
                const decoded = (await decodeCompressedPage(text)).trim();
                xml = decoded.startsWith("<") ? decoded : makeDefaultModelXml();
            } catch {
                xml = makeDefaultModelXml();
            }
        } else {
            xml = makeDefaultModelXml();
        }
    }
    let width = 850;
    let height = 1100;
    const doc = parseXmlDoc(xml);
    const model = doc?.documentElement?.tagName === "mxGraphModel"
        ? doc.documentElement
        : doc?.getElementsByTagName("mxGraphModel")[0];
    if (model) {
        const pw = Number(model.getAttribute("pageWidth"));
        const ph = Number(model.getAttribute("pageHeight"));
        if (Number.isFinite(pw) && pw > 0) width = pw;
        if (Number.isFinite(ph) && ph > 0) height = ph;
    }
    return {id, name, xml, width, height};
}

/** 解析 .drawio / mxfile XML（支持未压缩明文与 base64+raw deflate 压缩页）。 */
export async function parseDrawioXml(xml: string): Promise<DrawioDiagram> {
    const text = String(xml || "").trim();
    if (!text) {
        return {
            pages: [{id: "page-1", name: "Page-1", xml: makeDefaultModelXml(), width: 850, height: 1100}],
            xml: EMPTY_DRAWIO_XML,
        };
    }
    const doc = parseXmlDoc(text);
    if (!doc) throw new Error("无法解析 Draw.io XML");
    const root = doc.documentElement;
    const pages: DrawioPage[] = [];
    if (root.tagName === "mxfile") {
        const diagrams = Array.from(root.getElementsByTagName("diagram"));
        for (const diagram of diagrams) pages.push(await pageFromDiagramElement(diagram));
    } else if (root.tagName === "diagram") {
        pages.push(await pageFromDiagramElement(root));
    } else if (root.tagName === "mxGraphModel" || root.tagName === "root") {
        const modelXml = root.tagName === "root"
            ? `<mxGraphModel>${xmlSerialize(root)}</mxGraphModel>`
            : xmlSerialize(root);
        pages.push({id: "page-1", name: "Page-1", xml: modelXml, width: 850, height: 1100});
    } else if (root.tagName === "mxCell") {
        pages.push({
            id: "page-1",
            name: "Page-1",
            xml: `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${xmlSerialize(root)}</root></mxGraphModel>`,
            width: 850,
            height: 1100,
        });
    }
    if (!pages.length) throw new Error("未找到 Draw.io 页面");
    return {pages, xml: text};
}

function escapeXml(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function parseStyle(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of String(raw || "").split(";")) {
        const piece = part.trim();
        if (!piece) continue;
        const eq = piece.indexOf("=");
        if (eq < 0) out[piece] = "1";
        else out[piece.slice(0, eq).trim()] = piece.slice(eq + 1).trim();
    }
    return out;
}

function safeColor(raw: string | undefined, fallback: string): string {
    const value = String(raw || "").trim();
    if (!value) return fallback;
    if (value.toLowerCase() === "none") return "none";
    if (/^#[0-9a-f]{3,8}$/i.test(value)) return value;
    if (/^(?:rgb|rgba|hsl|hsla)\([\d\s.,%deg+-]+\)$/i.test(value)) return value;
    if (/^[a-z]{3,20}$/i.test(value)) return value;
    return fallback;
}

function decodeLabel(value: string): string {
    const raw = String(value ?? "");
    if (!raw) return "";
    if (!/[<&]/.test(raw)) return raw;
    try {
        const doc = new DOMParser().parseFromString(raw.replace(/<br\s*\/?>/gi, "\n"), "text/html");
        return (doc.body?.textContent || "").replace(/\u00a0/g, " ");
    } catch {
        return raw.replace(/<[^>]+>/g, "");
    }
}

function wrapLabel(text: string, maxChars: number): string[] {
    const out: string[] = [];
    for (const paragraph of String(text || "").split(/\r?\n/)) {
        if (paragraph.length <= maxChars) {
            out.push(paragraph);
            continue;
        }
        let rest = paragraph;
        while (rest.length > maxChars) {
            let cut = maxChars;
            const space = rest.lastIndexOf(" ", maxChars);
            if (space > maxChars * 0.5) cut = space;
            out.push(rest.slice(0, cut));
            rest = rest.slice(cut).replace(/^\s+/, "");
        }
        if (rest) out.push(rest);
    }
    return out;
}

function readCells(modelXml: string): DrawioCell[] {
    const doc = parseXmlDoc(modelXml);
    if (!doc) return [];
    const root = doc.documentElement;
    const model = root.tagName === "mxGraphModel" ? root : doc.getElementsByTagName("mxGraphModel")[0];
    const rootCell = model?.getElementsByTagName("root")[0] || doc.getElementsByTagName("root")[0];
    if (!rootCell) return [];
    const cells: DrawioCell[] = [];
    const children = Array.from(rootCell.children);
    const pushCell = (cellEl: Element, wrapper?: Element) => {
        const id = cellEl.getAttribute("id") || "";
        if (!id || id === "0" || id === "1") return;
        const style = parseStyle(cellEl.getAttribute("style") || "");
        const geo = Array.from(cellEl.children).find(el => el.tagName === "mxGeometry");
        const cell: DrawioCell = {
            id,
            parent: cellEl.getAttribute("parent") || "",
            value: wrapper ? (wrapper.getAttribute("label") || "") : (cellEl.getAttribute("value") || ""),
            style,
            vertex: cellEl.getAttribute("vertex") === "1",
            edge: cellEl.getAttribute("edge") === "1",
            x: Number(geo?.getAttribute("x") || 0),
            y: Number(geo?.getAttribute("y") || 0),
            width: Number(geo?.getAttribute("width") || 0),
            height: Number(geo?.getAttribute("height") || 0),
            points: [],
            source: cellEl.getAttribute("source") || undefined,
            target: cellEl.getAttribute("target") || undefined,
        };
        if (wrapper) {
            for (const attr of Array.from(wrapper.attributes)) {
                if (attr.name.startsWith("data-")) cell.style[attr.name.slice(5)] = attr.value;
                else if (!["label", "id"].includes(attr.name)) cell.style[attr.name] = attr.value;
            }
        }
        if (geo) {
            const pointsArray = Array.from(geo.children).find(el => el.tagName === "Array" && el.getAttribute("as") === "points");
            if (pointsArray) {
                for (const pt of Array.from(pointsArray.children)) {
                    if (pt.tagName !== "mxPoint") continue;
                    cell.points.push({x: Number(pt.getAttribute("x") || 0), y: Number(pt.getAttribute("y") || 0)});
                }
            }
            const src = Array.from(geo.children).find(el => el.tagName === "mxPoint" && el.getAttribute("as") === "sourcePoint");
            const dst = Array.from(geo.children).find(el => el.tagName === "mxPoint" && el.getAttribute("as") === "targetPoint");
            if (src) cell.sourcePoint = {x: Number(src.getAttribute("x") || 0), y: Number(src.getAttribute("y") || 0)};
            if (dst) cell.targetPoint = {x: Number(dst.getAttribute("x") || 0), y: Number(dst.getAttribute("y") || 0)};
        }
        cells.push(cell);
    };
    for (const el of children) {
        if (el.tagName === "mxCell") pushCell(el);
        else if (el.tagName === "object" || el.tagName === "UserObject") {
            const inner = Array.from(el.children).find(c => c.tagName === "mxCell");
            if (inner) pushCell(inner, el);
        }
    }
    return cells;
}

function computeAbsoluteBoxes(cells: DrawioCell[]): Map<string, {x: number; y: number; width: number; height: number}> {
    const map = new Map(cells.map(c => [c.id, c]));
    const cache = new Map<string, {x: number; y: number; width: number; height: number}>();
    const resolve = (cell: DrawioCell, depth = 0): {x: number; y: number; width: number; height: number} => {
        if (cache.has(cell.id)) return cache.get(cell.id)!;
        let x = cell.x;
        let y = cell.y;
        const parent = cell.parent ? map.get(cell.parent) : undefined;
        if (parent && parent.vertex && depth < 12) {
            const p = resolve(parent, depth + 1);
            x += p.x;
            y += p.y;
        }
        const box = {x, y, width: cell.width, height: cell.height};
        cache.set(cell.id, box);
        return box;
    };
    for (const cell of cells) if (cell.vertex) resolve(cell);
    return cache;
}

function anchorPoint(
    box: {x: number; y: number; width: number; height: number},
    style: Record<string, string>,
    prefix: "exit" | "entry",
): {x: number; y: number} {
    const fx = Number(style[`${prefix}X`]);
    const fy = Number(style[`${prefix}Y`]);
    if (Number.isFinite(fx) && Number.isFinite(fy)) {
        return {x: box.x + box.width * fx, y: box.y + box.height * fy};
    }
    return {x: box.x + box.width / 2, y: box.y + box.height / 2};
}

function boxPerimeterPoint(box: {x: number; y: number; width: number; height: number}, toward: {x: number; y: number}): {x: number; y: number} {
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const dx = toward.x - cx;
    const dy = toward.y - cy;
    if (!dx && !dy) return {x: cx, y: cy};
    const hw = box.width / 2;
    const hh = box.height / 2;
    const scale = Math.min(
        dx === 0 ? Number.POSITIVE_INFINITY : hw / Math.abs(dx),
        dy === 0 ? Number.POSITIVE_INFINITY : hh / Math.abs(dy),
    );
    if (!Number.isFinite(scale)) return {x: cx, y: cy};
    return {x: cx + dx * scale, y: cy + dy * scale};
}

function orthogonalPath(points: {x: number; y: number}[], style: Record<string, string>): string {
    if (points.length < 2) return "";
    const edgeStyle = style.edgeStyle || "";
    const curved = style.curved === "1";
    if (curved) {
        const path = [`M ${points[0].x} ${points[0].y}`];
        for (let i = 1; i < points.length - 1; i++) {
            const p = points[i];
            const next = points[i + 1];
            const mx = (p.x + next.x) / 2;
            const my = (p.y + next.y) / 2;
            path.push(`Q ${p.x} ${p.y} ${mx} ${my}`);
        }
        const last = points[points.length - 1];
        path.push(`T ${last.x} ${last.y}`);
        return path.join(" ");
    }
    const orth = /orthogonal|elbow|entityRelation/i.test(edgeStyle) || style.rounded === "1";
    if (!orth || points.length !== 2) {
        const d = [`M ${points[0].x} ${points[0].y}`];
        for (let i = 1; i < points.length; i++) d.push(`L ${points[i].x} ${points[i].y}`);
        return d.join(" ");
    }
    const [a, b] = points;
    const dx = Math.abs(b.x - a.x);
    const dy = Math.abs(b.y - a.y);
    if (dx >= dy) {
        const mx = (a.x + b.x) / 2;
        return `M ${a.x} ${a.y} L ${mx} ${a.y} L ${mx} ${b.y} L ${b.x} ${b.y}`;
    }
    const my = (a.y + b.y) / 2;
    return `M ${a.x} ${a.y} L ${a.x} ${my} L ${b.x} ${my} L ${b.x} ${b.y}`;
}

function arrowHead(
    tip: {x: number; y: number},
    from: {x: number; y: number},
    size: number,
): string {
    const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
    const a1 = angle + Math.PI * 0.82;
    const a2 = angle - Math.PI * 0.82;
    const p1 = {x: tip.x + Math.cos(a1) * size, y: tip.y + Math.sin(a1) * size};
    const p2 = {x: tip.x + Math.cos(a2) * size, y: tip.y + Math.sin(a2) * size};
    return `M ${tip.x} ${tip.y} L ${p1.x} ${p1.y} L ${p2.x} ${p2.y} Z`;
}

/** 将单页 mxGraphModel XML 离线渲染成 SVG 字符串。 */
export function renderDrawioPageSVG(pageXml: string, pageName = "Page-1", pageIndex = 0, pageCount = 1): DrawioSvgResult {
    const cells = readCells(pageXml);
    const boxes = computeAbsoluteBoxes(cells);
    const boxList: {x: number; y: number; width: number; height: number}[] = [];
    const body: string[] = [];

    for (const cell of cells) {
        if (!cell.vertex) continue;
        const box = boxes.get(cell.id);
        if (!box) continue;
        const w = box.width > 0 ? box.width : 0;
        const h = box.height > 0 ? box.height : 0;
        if (w <= 0 && h <= 0) continue;
        boxList.push(box);
        const st = cell.style;
        const shapeRaw = (st.shape || "").toLowerCase();
        const isText = shapeRaw === "text" || (shapeRaw === "" && st.strokeColor === "none" && st.fillColor === "none");
        const fill = safeColor(st.fillColor, shapeRaw === "text" ? "none" : "#ffffff");
        const stroke = safeColor(st.strokeColor, isText ? "none" : "#333333");
        const fontColor = safeColor(st.fontColor, "#111111");
        const strokeWidth = Math.max(0, Number(st.strokeWidth || 1)) || 1;
        const fontSize = Math.max(6, Number(st.fontSize || 12)) || 12;
        const dashed = st.dashed === "1";
        const opacity = st.opacity !== undefined ? Math.min(1, Math.max(0, Number(st.opacity))) : 1;
        const rotation = Number(st.rotation || 0) || 0;
        const rounded = st.rounded === "1";
        const dashAttr = dashed ? ` stroke-dasharray="${strokeWidth * 4} ${strokeWidth * 2}"` : "";
        const opacityAttr = opacity < 1 ? ` opacity="${opacity}"` : "";
        const fillAttr = fill === "none" ? `fill="none"` : `fill="${fill}"`;
        const strokeAttr = stroke === "none" ? `stroke="none"` : `stroke="${stroke}" stroke-width="${strokeWidth}"`;
        const rotateAttr = rotation ? ` transform="rotate(${rotation} ${box.x + w / 2} ${box.y + h / 2})"` : "";

        let shapeSvg = "";
        if (shapeRaw === "ellipse" || shapeRaw === "doubleEllipse") {
            shapeSvg = `<ellipse cx="${box.x + w / 2}" cy="${box.y + h / 2}" rx="${w / 2}" ry="${h / 2}" ${fillAttr} ${strokeAttr}${dashAttr}${opacityAttr}/>`;
        } else if (shapeRaw === "rhombus" || shapeRaw === "diamond") {
            const cx = box.x + w / 2;
            const cy = box.y + h / 2;
            shapeSvg = `<polygon points="${cx},${box.y} ${box.x + w},${cy} ${cx},${box.y + h} ${box.x},${cy}" ${fillAttr} ${strokeAttr}${dashAttr}${opacityAttr}/>`;
        } else if (shapeRaw === "triangle") {
            shapeSvg = `<polygon points="${box.x + w / 2},${box.y} ${box.x + w},${box.y + h} ${box.x},${box.y + h}" ${fillAttr} ${strokeAttr}${dashAttr}${opacityAttr}/>`;
        } else if (shapeRaw === "line" || shapeRaw === "horizontalLine" || shapeRaw === "verticalLine") {
            shapeSvg = `<line x1="${box.x}" y1="${box.y + h / 2}" x2="${box.x + w}" y2="${box.y + h / 2}" ${strokeAttr}${dashAttr}${opacityAttr}/>`;
        } else if (shapeRaw === "text" || (fill === "none" && stroke === "none")) {
            shapeSvg = "";
        } else if (rounded) {
            const radius = Math.min(w, h, Math.max(2, Number(st.arcSize || 15) / 100 * Math.min(w, h) * 2));
            shapeSvg = `<rect x="${box.x}" y="${box.y}" width="${w}" height="${h}" rx="${radius}" ry="${radius}" ${fillAttr} ${strokeAttr}${dashAttr}${opacityAttr}/>`;
        } else {
            shapeSvg = `<rect x="${box.x}" y="${box.y}" width="${w}" height="${h}" ${fillAttr} ${strokeAttr}${dashAttr}${opacityAttr}/>`;
        }

        const label = decodeLabel(cell.value);
        let labelSvg = "";
        if (label) {
            const bold = (Number(st.fontStyle || 0) & 1) !== 0;
            const italic = (Number(st.fontStyle || 0) & 2) !== 0;
            const align = st.align || "center";
            const valign = st.verticalAlign || "middle";
            const maxChars = Math.max(4, Math.floor((w - 8) / (fontSize * 0.58)));
            const lines = wrapLabel(label, maxChars).slice(0, 24);
            const lineHeight = fontSize * 1.25;
            const textHeight = lines.length * lineHeight;
            let startY = box.y + 4 + fontSize;
            if (valign === "middle") startY = box.y + (h - textHeight) / 2 + fontSize * 0.92;
            else if (valign === "bottom") startY = box.y + h - textHeight + fontSize * 0.92;
            const anchor = align === "left" ? "start" : align === "right" ? "end" : "middle";
            const x = align === "left" ? box.x + 4 : align === "right" ? box.x + w - 4 : box.x + w / 2;
            const tspans = lines.map((line, idx) =>
                `<tspan x="${x}" y="${startY + idx * lineHeight}">${escapeXml(line)}</tspan>`).join("");
            labelSvg = `<text font-family="system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif" font-size="${fontSize}" fill="${fontColor}" text-anchor="${anchor}"${bold ? ` font-weight="700"` : ""}${italic ? ` font-style="italic"` : ""}>${tspans}</text>`;
        }
        body.push(`<g${rotateAttr}>${shapeSvg}${labelSvg}</g>`);
    }

    for (const cell of cells) {
        if (!cell.edge) continue;
        const st = cell.style;
        const srcCell = cell.source ? cells.find(c => c.id === cell.source) : undefined;
        const dstCell = cell.target ? cells.find(c => c.id === cell.target) : undefined;
        const srcBox = srcCell ? boxes.get(srcCell.id) : undefined;
        const dstBox = dstCell ? boxes.get(dstCell.id) : undefined;
        let start = cell.sourcePoint ? {...cell.sourcePoint} : {x: 0, y: 0};
        let end = cell.targetPoint ? {...cell.targetPoint} : {x: 0, y: 0};
        if (srcBox) start = anchorPoint(srcBox, st, "exit");
        if (dstBox) end = anchorPoint(dstBox, st, "entry");
        const waypoints = cell.points.map(p => ({...p}));
        // 无显式锚点时让连线从节点边缘出发/结束
        if (srcBox && st.exitX === undefined) {
            const toward = waypoints[0] || end;
            start = boxPerimeterPoint(srcBox, toward);
        }
        if (dstBox && st.entryX === undefined) {
            const from = waypoints.length ? waypoints[waypoints.length - 1] : start;
            end = boxPerimeterPoint(dstBox, from);
        }
        const pts = [start, ...waypoints, end];
        for (const p of pts) boxList.push({x: p.x, y: p.y, width: 0, height: 0});
        const d = orthogonalPath(pts, st);
        if (!d) continue;
        const stroke = safeColor(st.strokeColor, "#333333");
        const strokeWidth = Math.max(0.5, Number(st.strokeWidth || 1)) || 1;
        const dashed = st.dashed === "1";
        const dashAttr = dashed ? ` stroke-dasharray="${strokeWidth * 4} ${strokeWidth * 2}"` : "";
        const arrowSize = Math.max(5, strokeWidth * 5);
        const endArrow = (st.endArrow || "classic").toLowerCase();
        const startArrow = (st.startArrow || "none").toLowerCase();
        let edgeSvg = `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round" stroke-linecap="round"${dashAttr}/>`;
        if (endArrow !== "none" && pts.length >= 2) {
            const tip = end;
            const from = pts[pts.length - 2];
            edgeSvg += `<path d="${arrowHead(tip, from, arrowSize)}" fill="${stroke}" stroke="none"/>`;
        }
        if (startArrow !== "none" && pts.length >= 2) {
            const tip = start;
            const from = pts[1];
            edgeSvg += `<path d="${arrowHead(tip, from, arrowSize)}" fill="${stroke}" stroke="none"/>`;
        }
        const label = decodeLabel(cell.value);
        if (label) {
            const mid = pts[Math.floor(pts.length / 2) - 0];
            const midPoint = pts.length === 2
                ? {x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2}
                : {x: (mid.x + pts[Math.max(0, pts.length / 2 - 1)].x) / 2, y: (mid.y + pts[Math.max(0, pts.length / 2 - 1)].y) / 2};
            const fontSize = Math.max(8, Number(st.fontSize || 11)) || 11;
            const fontColor = safeColor(st.fontColor, "#333333");
            edgeSvg += `<text x="${midPoint.x}" y="${midPoint.y - 4}" font-family="system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif" font-size="${fontSize}" fill="${fontColor}" text-anchor="middle">${escapeXml(label)}</text>`;
        }
        body.push(edgeSvg);
    }

    if (!boxList.length) boxList.push({x: 0, y: 0, width: 400, height: 300});
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const b of boxList) {
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.width);
        maxY = Math.max(maxY, b.y + b.height);
    }
    const padding = 24;
    minX -= padding;
    minY -= padding;
    maxX += padding;
    maxY += padding;
    const width = Math.max(1, Math.ceil(maxX - minX));
    const height = Math.max(1, Math.ceil(maxY - minY));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${minX} ${minY} ${width} ${height}" role="img" aria-label="${escapeXml(pageName)}"><title>${escapeXml(pageName)}</title>${body.join("")}</svg>`;
    return {svg, width, height, pageName, pageIndex, pageCount};
}

/** 在一份 XML 中渲染指定页（默认第 0 页）。 */
export async function renderDrawioXml(xml: string, pageIndex = 0): Promise<DrawioSvgResult[]> {
    const diagram = await parseDrawioXml(xml);
    const idx = Math.min(diagram.pages.length - 1, Math.max(0, pageIndex));
    return Promise.all(diagram.pages.map((page, i) =>
        Promise.resolve(renderDrawioPageSVG(page.xml, page.name, i, diagram.pages.length)))).then(all => {
        if (!all[idx]) throw new Error("Draw.io 页面不存在");
        return all;
    });
}

export async function findDrawioPageIndex(xml: string, pageName: string): Promise<number> {
    const diagram = await parseDrawioXml(xml);
    const target = String(pageName || "").trim().replace(/^#?Page-?/i, "").toLowerCase();
    if (!target) return 0;
    const exact = diagram.pages.findIndex(p => p.name.toLowerCase() === pageName.trim().toLowerCase());
    if (exact >= 0) return exact;
    const loose = diagram.pages.findIndex(p => p.name.toLowerCase() === target || String(diagram.pages.indexOf(p) + 1) === target);
    return loose >= 0 ? loose : 0;
}

export function svgToPngBytes(svg: string, width: number, height: number, scale = 2): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        const svgBlob = new Blob([svg], {type: "image/svg+xml;charset=utf-8"});
        const url = URL.createObjectURL(svgBlob);
        const img = new Image();
        img.onload = () => {
            try {
                const canvas = document.createElement("canvas");
                const ratio = Math.min(3, Math.max(1, scale));
                canvas.width = Math.max(1, Math.round(width * ratio));
                canvas.height = Math.max(1, Math.round(height * ratio));
                const ctx = canvas.getContext("2d");
                if (!ctx) throw new Error("无法创建画布");
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                URL.revokeObjectURL(url);
                canvas.toBlob(async (blob) => {
                    if (!blob) {
                        reject(new Error("PNG 导出失败"));
                        return;
                    }
                    resolve(new Uint8Array(await blob.arrayBuffer()));
                }, "image/png");
            } catch (e) {
                URL.revokeObjectURL(url);
                reject(e);
            }
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error("SVG 转 PNG 失败"));
        };
        img.src = url;
    });
}

function safeFileStem(name: string): string {
    return String(name || "diagram").replace(/[\\/:*?"<>|]+/g, "_").trim() || "diagram";
}

/** 判断是否为 Draw.io 文件路径（含 .drawio.svg / .drawio.png 双格式）。 */
export function isDrawioFilePath(path: string): boolean {
    return /\.(drawio|dio|drawio\.svg|drawio\.png)$/i.test(String(path || "").trim());
}

/** 是否为图片双格式（.drawio.svg / .drawio.png）。 */
export function isDualFormatDrawioPath(path: string): boolean {
    return /\.drawio\.(svg|png)$/i.test(String(path || "").trim());
}

function decodeHtmlEntities(text: string): string {
    return String(text || "")
        .replace(/&quot;/g, "\"")
        .replace(/&apos;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&amp;/g, "&");
}

function encodeHtmlAttr(text: string): string {
    return String(text || "")
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/** 从旧式 draw.io SVG（content="&lt;mxfile…&gt;"）里提取内嵌图 XML。 */
export function extractDrawioXmlFromSvg(svgText: string): string | null {
    const text = String(svgText || "");
    if (!/<svg[\s>]/i.test(text)) return null;
    const openTagMatch = /<svg\b[^>]*>/i.exec(text);
    if (!openTagMatch) return null;
    const openTag = openTagMatch[0];
    const attrs = [
        /\scontent\s*=\s*"([\s\S]*?)"/i,
        /\scontent\s*=\s*'([\s\S]*?)'/i,
        /\sdata-content\s*=\s*"([\s\S]*?)"/i,
        /\sdata-content\s*=\s*'([\s\S]*?)'/i,
    ];
    for (const re of attrs) {
        const m = re.exec(openTag);
        if (!m) continue;
        let xml = decodeHtmlEntities(m[1]).trim();
        if (!xml) continue;
        if (xml.includes("<mxfile")) return xml;
        if (xml.includes("<mxGraphModel")) {
            return `<mxfile host="siyuan-virtual-tree" agent="siyuan-virtual-tree"><diagram id="page-1" name="Page-1">${xml}</diagram></mxfile>`;
        }
    }
    return null;
}

/** 从任意文件文本中读取 Draw.io XML（纯 XML 或 .drawio.svg 内嵌数据）。 */
export function readDrawioXmlFromText(text: string): string {
    const raw = String(text || "").trim();
    if (!raw) return EMPTY_DRAWIO_XML;
    if (/^<svg[\s>]/i.test(raw) || /<svg\b/i.test(raw)) {
        const extracted = extractDrawioXmlFromSvg(raw);
        if (extracted) return extracted;
    }
    return raw;
}

/** 生成 .drawio.svg：主体是普通 SVG 图片，content 属性保留可再编辑的图 XML。 */
export async function buildDrawioSvgFile(xml: string): Promise<string> {
    const diagram = await parseDrawioXml(xml);
    const page = diagram.pages[0];
    const rendered = renderDrawioPageSVG(page.xml, page.name, 0, diagram.pages.length);
    const openTagEnd = rendered.svg.indexOf(">");
    if (openTagEnd < 0) return rendered.svg;
    const contentAttr = ` content="${encodeHtmlAttr(xml)}"`;
    return `${rendered.svg.slice(0, openTagEnd)}${contentAttr}${rendered.svg.slice(openTagEnd)}`;
}

// ---------------------------------------------------------------------------
// 双格式 PNG（.drawio.png）：标准 PNG 图片 + tEXt 块（keyword=mxfile，URI 编码 XML）
// 与 drawio 本体 / VS Code drawio 扩展的 xmlpng 格式互通。
// ---------------------------------------------------------------------------
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_TEXT_KEYWORD = "mxfile";
// 1×1 透明 PNG（不含文本块），新建 .drawio.png 时作为占位图，首次编辑器保存后替换为真实导出图。
const EMPTY_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function base64ToBytes(base64: string): Uint8Array {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function latin1Encode(text: string): Uint8Array {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
}

function latin1Decode(bytes: Uint8Array, start: number, end: number): string {
    let s = "";
    for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
    return s;
}

function pngCrc32(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        crc ^= bytes[i];
        for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function isPngBytes(u8: Uint8Array): boolean {
    if (u8.length < PNG_SIGNATURE.length + 12) return false;
    for (let i = 0; i < PNG_SIGNATURE.length; i++) {
        if (u8[i] !== PNG_SIGNATURE[i]) return false;
    }
    return true;
}

function readU32(u8: Uint8Array, off: number): number {
    return ((u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3]) >>> 0;
}

function writeU32(u8: Uint8Array, off: number, value: number): void {
    u8[off] = (value >>> 24) & 0xff;
    u8[off + 1] = (value >>> 16) & 0xff;
    u8[off + 2] = (value >>> 8) & 0xff;
    u8[off + 3] = value & 0xff;
}

function makePngMxfileChunk(xml: string): Uint8Array {
    const value = encodeURIComponent(String(xml ?? ""));
    const keyword = latin1Encode(PNG_TEXT_KEYWORD);
    const valueBytes = latin1Encode(value);
    const dataLen = keyword.length + 1 + valueBytes.length;
    const chunk = new Uint8Array(12 + dataLen);
    writeU32(chunk, 0, dataLen);
    for (let i = 0; i < 4; i++) chunk[4 + i] = "tEXt".charCodeAt(i);
    chunk.set(keyword, 8);
    chunk[8 + keyword.length] = 0;
    chunk.set(valueBytes, 8 + keyword.length + 1);
    writeU32(chunk, 8 + dataLen, pngCrc32(chunk.subarray(4, 8 + dataLen)));
    return chunk;
}

/** 从 .drawio.png 二进制里提取内嵌的 mxfile XML。 */
export function extractDrawioXmlFromPng(data: ArrayBuffer | Uint8Array): string | null {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!isPngBytes(u8)) return null;
    let off = PNG_SIGNATURE.length;
    while (off + 12 <= u8.length) {
        const len = readU32(u8, off);
        const type = latin1Decode(u8, off + 4, off + 8);
        const dataStart = off + 8;
        const dataEnd = dataStart + len;
        if (dataEnd + 4 > u8.length) break;
        if (type === "tEXt") {
            let nul = -1;
            for (let i = dataStart; i < dataEnd; i++) {
                if (u8[i] === 0) { nul = i; break; }
            }
            if (nul > dataStart && latin1Decode(u8, dataStart, nul) === PNG_TEXT_KEYWORD) {
                const raw = latin1Decode(u8, nul + 1, dataEnd);
                try {
                    return decodeURIComponent(raw);
                } catch {
                    return raw;
                }
            }
        }
        off = dataEnd + 4;
    }
    return null;
}

/** 用一张 1×1 透明 PNG 承载 Diagram XML，生成可识别的初始 .drawio.png。 */
export function buildInitialDrawioPng(xml: string): Uint8Array {
    const base = base64ToBytes(EMPTY_PNG_BASE64);
    const chunk = makePngMxfileChunk(xml);
    const iendStart = base.length - 12;
    const out = new Uint8Array(base.length + chunk.length);
    out.set(base.subarray(0, iendStart), 0);
    out.set(chunk, iendStart);
    out.set(base.subarray(iendStart), iendStart + chunk.length);
    return out;
}

/** 替换已有 PNG 中的 mxfile XML（去掉旧块后在 IEND 前写入新块）。 */
export function replaceDrawioXmlInPng(data: ArrayBuffer | Uint8Array, xml: string): Uint8Array | null {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!isPngBytes(u8)) return null;
    const kept: Array<{start: number; end: number; type: string}> = [];
    let off = PNG_SIGNATURE.length;
    while (off + 12 <= u8.length) {
        const len = readU32(u8, off);
        const type = latin1Decode(u8, off + 4, off + 8);
        const end = off + 12 + len;
        if (end > u8.length) return null;
        const isOldMxfile = type === "tEXt"
            && latin1Decode(u8, off + 8, off + 8 + PNG_TEXT_KEYWORD.length + 1) === PNG_TEXT_KEYWORD + "\0";
        if (!isOldMxfile) kept.push({start: off, end, type});
        off = end;
    }
    const iend = kept.find(k => k.type === "IEND");
    const chunk = makePngMxfileChunk(xml);
    let keptLen = 0;
    for (const k of kept) {
        if (k === iend) continue;
        keptLen += k.end - k.start;
    }
    const out = new Uint8Array(PNG_SIGNATURE.length + keptLen + chunk.length + (iend ? 12 : 0));
    let cursor = 0;
    for (let i = 0; i < PNG_SIGNATURE.length; i++) out[cursor++] = PNG_SIGNATURE[i];
    for (const k of kept) {
        if (k === iend) continue;
        out.set(u8.subarray(k.start, k.end), cursor);
        cursor += k.end - k.start;
    }
    out.set(chunk, cursor);
    cursor += chunk.length;
    if (iend) {
        out.set(u8.subarray(iend.start, iend.end), cursor);
    }
    return out;
}

/** 生成 .drawio.png：离线渲染第一页为 PNG，并把图 XML 写入 tEXt(mxfile) 块。 */
export async function buildDrawioPngFile(xml: string): Promise<Uint8Array> {
    try {
        const diagram = await parseDrawioXml(xml);
        const page = diagram.pages[0];
        const rendered = renderDrawioPageSVG(page.xml, page.name, 0, diagram.pages.length);
        const pixels = await svgToPngBytes(rendered.svg, rendered.width, rendered.height, 2);
        return replaceDrawioXmlInPng(pixels, xml) || buildInitialDrawioPng(xml);
    } catch {
        return buildInitialDrawioPng(xml);
    }
}

/** 读取任意 Draw.io 路径（纯 XML / .drawio.svg / .drawio.png）里的图 XML。 */
export async function readDrawioXmlFromPath(path: string): Promise<string> {
    if (/\.drawio\.png$/i.test(path)) {
        const raw = await readBinaryFile(path);
        return extractDrawioXmlFromPng(raw)?.trim() || EMPTY_DRAWIO_XML;
    }
    return readDrawioXmlFromText(await readTextFile(path));
}

/** 写回任意 Draw.io 路径：.drawio.svg 重建带 content 的 SVG；.drawio.png 替换内嵌块。 */
export async function writeDrawioXmlToPath(path: string, xml: string): Promise<void> {
    if (/\.drawio\.svg$/i.test(path)) {
        await writeFile(path, await buildDrawioSvgFile(xml));
        return;
    }
    if (/\.drawio\.png$/i.test(path)) {
        // 重新渲染像素并内嵌最新 XML，保证图片预览与图数据同步
        await writeBinaryFile(path, await buildDrawioPngFile(xml));
        return;
    }
    await writeFile(path, xml);
}

/** Draw.io 预览高度注释（紧邻代码块/嵌入原文的上一行）。 */
export function parseDrawioViewerHeightComment(line: string): number | null {
    const m = /^<!--\s*drawio-viewer:\s*height=(\d+)\s*-->$/i.exec(String(line || "").trim());
    if (!m) return null;
    const n = parseInt(m[1], 10);
    if (!Number.isFinite(n)) return null;
    return Math.max(120, Math.min(1200, n));
}

export function makeDrawioViewerHeightComment(height: number): string {
    const n = Math.max(120, Math.min(1200, Math.round(Number(height) || 280)));
    return `<!-- drawio-viewer: height=${n} -->`;
}

export async function exportDrawioSvg(path: string, pageIndex?: number): Promise<string[]> {
    const xml = await readDrawioXmlFromPath(path);
    const diagram = await parseDrawioXml(xml);
    const dir = dirname(path);
    const stem = safeFileStem(basename(path).replace(/(?:\.drawio)?\.(?:drawio|dio|svg|png)$/i, ""));
    const targets: string[] = [];
    const pages = typeof pageIndex === "number"
        ? [diagram.pages[Math.min(diagram.pages.length - 1, Math.max(0, pageIndex))]]
        : diagram.pages;
    for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        const index = typeof pageIndex === "number" ? pageIndex : i;
        const rendered = renderDrawioPageSVG(page.xml, page.name, index, diagram.pages.length);
        const suffix = diagram.pages.length > 1 ? `-${safeFileStem(page.name)}` : "";
        const dest = joinPath(dir, `${stem}${suffix}.svg`);
        await writeFile(dest, rendered.svg);
        targets.push(dest);
    }
    return targets;
}

export async function exportDrawioPng(path: string, pageIndex?: number, scale = 2): Promise<string[]> {
    const xml = await readDrawioXmlFromPath(path);
    const diagram = await parseDrawioXml(xml);
    const dir = dirname(path);
    const stem = safeFileStem(basename(path).replace(/(?:\.drawio)?\.(?:drawio|dio|svg|png)$/i, ""));
    const exportScale = Math.max(1, Math.min(4, Math.round(Number(scale) || 2)));
    const targets: string[] = [];
    const pages = typeof pageIndex === "number"
        ? [diagram.pages[Math.min(diagram.pages.length - 1, Math.max(0, pageIndex))]]
        : diagram.pages;
    for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        const index = typeof pageIndex === "number" ? pageIndex : i;
        const rendered = renderDrawioPageSVG(page.xml, page.name, index, diagram.pages.length);
        const bytes = await svgToPngBytes(rendered.svg, rendered.width, rendered.height, exportScale);
        const suffix = diagram.pages.length > 1 ? `-${safeFileStem(page.name)}` : "";
        const dest = joinPath(dir, `${stem}${suffix}.png`);
        await writeBinaryFile(dest, bytes);
        targets.push(dest);
    }
    return targets;
}