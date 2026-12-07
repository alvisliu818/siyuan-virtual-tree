// Excalidraw(.excalidraw)预览与基础编辑 Tab。
//
// 迁移自 Obsidian excalidraw 的「看得见」能力:解析 Excalidraw JSON,用 SVG 画矩形/
// 椭圆/菱形/线/箭头/手绘/文本,支持滚轮缩放、拖拽平移、适应窗口。编辑态可选中/
// 拖拽元素、添加矩形/椭圆/箭头、删除并写回原 JSON;没有引入任何第三方依赖。
import {showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {EXCALIDRAW_TAB_TYPE} from "../constants";
import {basename} from "../utils/path";
import {readTextFile, writeFile, writeBinaryFile} from "../api/file";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {wantsSplitOpen, pickTabOutsideActiveWnd} from "./split-open";
import {isAlwaysNewTab} from "../utils/open-tab-settings";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";

export interface IPluginForExcalidrawTab {
    app: any;
    name: string;
    getOpenedTab(): { [key: string]: any[] };
}

interface ExcalidrawTabInstance {
    element: HTMLElement;
    data: { path?: string; preview?: boolean };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
}

interface ExcalidrawElement {
    id?: string;
    type?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    angle?: number;
    strokeColor?: string;
    backgroundColor?: string;
    fillStyle?: string;
    strokeWidth?: number;
    opacity?: number;
    points?: number[][];
    text?: string;
    fontSize?: number;
    fontFamily?: number;
    roundness?: {type?: number} | null;
    fileId?: string;
    groupIds?: string[];
    isDeleted?: boolean;
}

interface Box {
    x: number;
    y: number;
    width: number;
    height: number;
}

function n(v: any): number {
    const x = Number(v);
    return Number.isFinite(x) ? x : 0;
}

function colorValue(raw: any, fallback: string): string {
    const value = String(raw || "");
    return /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

function esc(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function pointOf(p: any): [number, number] {
    if (Array.isArray(p)) return [n(p[0]), n(p[1])];
    return [n(p?.x), n(p?.y)];
}

function textSize(el: ExcalidrawElement): {w: number; h: number} {
    const text = String(el.text || "");
    const fs = Math.max(1, n(el.fontSize) || 20);
    const lines = text.split(/\r?\n/);
    const w = n(el.width) || Math.max(fs, ...lines.map(line => line.length * fs * 0.58));
    const h = n(el.height) || Math.max(fs, lines.length * fs * 1.25);
    return {w, h};
}

function elementBox(el: ExcalidrawElement): Box | null {
    if (!el || el.isDeleted) return null;
    const type = el.type || "";
    if (type === "line" || type === "arrow" || type === "freedraw" || type === "draw") {
        const pts = Array.isArray(el.points) ? el.points.map(pointOf) : [];
        if (!pts.length) return null;
        const xs = pts.map(p => p[0]);
        const ys = pts.map(p => p[1]);
        return {
            x: n(el.x) + Math.min(...xs),
            y: n(el.y) + Math.min(...ys),
            width: Math.max(1, Math.max(...xs) - Math.min(...xs)),
            height: Math.max(1, Math.max(...ys) - Math.min(...ys)),
        };
    }
    if (type === "text") {
        const {w, h} = textSize(el);
        return {x: n(el.x), y: n(el.y), width: Math.max(1, w), height: Math.max(1, h)};
    }
    const w = Math.abs(n(el.width));
    const h = Math.abs(n(el.height));
    if (!w && !h) return null;
    return {x: n(el.x), y: n(el.y), width: Math.max(1, w), height: Math.max(1, h)};
}

function boundsOf(elements: ExcalidrawElement[]): Box {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const el of elements) {
        const box = elementBox(el);
        if (!box) continue;
        minX = Math.min(minX, box.x);
        minY = Math.min(minY, box.y);
        maxX = Math.max(maxX, box.x + box.width);
        maxY = Math.max(maxY, box.y + box.height);
    }
    if (!Number.isFinite(minX)) return {x: 0, y: 0, width: 800, height: 600};
    return {
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
    };
}

function fontFamilyOf(el: ExcalidrawElement): string {
    const f = n(el.fontFamily);
    if (f === 2) return "Helvetica, Arial, sans-serif";
    if (f === 3) return "Cascadia Code, Consolas, monospace";
    return "Virgil, Segoe Print, Comic Sans MS, cursive";
}

function commonAttrs(el: ExcalidrawElement, fill: string | null, fillOpacity: number): string {
    const stroke = el.strokeColor || "#1e1e1e";
    const sw = Math.max(0.5, n(el.strokeWidth) || 1);
    const opacity = Math.max(0, Math.min(100, n(el.opacity) || 100)) / 100;
    const fillAttr = fill && fill !== "transparent" ? fill : "none";
    return `stroke="${esc(stroke)}" stroke-width="${sw}" fill="${esc(fillAttr)}" fill-opacity="${fillOpacity}" opacity="${opacity}" stroke-linecap="round" stroke-linejoin="round"`;
}

function arrowHead(x1: number, y1: number, x2: number, y2: number, color: string, width: number): string {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const size = Math.max(7, width * 3.5);
    const a = angle + Math.PI * 0.82;
    const b = angle - Math.PI * 0.82;
    const p1 = `${x2 + Math.cos(a) * size},${y2 + Math.sin(a) * size}`;
    const p2 = `${x2 + Math.cos(b) * size},${y2 + Math.sin(b) * size}`;
    return `<polyline points="${p1} ${x2},${y2} ${p2}" fill="none" stroke="${esc(color)}" stroke-width="${Math.max(1, width)}" stroke-linecap="round"/>`;
}

function renderElement(el: ExcalidrawElement, files?: Record<string, any>): string {
    if (!el || el.isDeleted) return "";
    const type = el.type || "";
    const x = n(el.x), y = n(el.y);
    const w = Math.abs(n(el.width)), h = Math.abs(n(el.height));
    const angle = n(el.angle);
    const fill = el.backgroundColor && el.backgroundColor !== "transparent" ? el.backgroundColor : "none";
    const fillOpacity = el.fillStyle === "solid" ? 0.85 : 0.22;
    const attrs = commonAttrs(el, fill, fillOpacity);
    const cx = x + w / 2, cy = y + h / 2;
    const rot = angle ? ` transform="rotate(${angle * 180 / Math.PI} ${cx} ${cy})"` : "";

    if (type === "line" || type === "arrow" || type === "freedraw" || type === "draw") {
        const pts = (Array.isArray(el.points) ? el.points : []).map(pointOf);
        if (!pts.length) return "";
        const points = pts.map(p => `${x + p[0]},${y + p[1]}`).join(" ");
        const line = `<polyline points="${points}" ${attrs}${rot}/>`;
        if (type === "arrow" && pts.length >= 2) {
            const a = pts[pts.length - 2];
            const b = pts[pts.length - 1];
            return line + arrowHead(x + a[0], y + a[1], x + b[0], y + b[1], el.strokeColor || "#1e1e1e", n(el.strokeWidth) || 1);
        }
        return line;
    }

    if (type === "text") {
        const fs = Math.max(1, n(el.fontSize) || 20);
        const lines = String(el.text || "").split(/\r?\n/);
        const fillColor = el.strokeColor || "#1e1e1e";
        const opacity = Math.max(0, Math.min(100, n(el.opacity) || 100)) / 100;
        const tspans = lines.map((line, i) =>
            `<tspan x="${x}" dy="${i === 0 ? 0 : fs * 1.25}">${esc(line) || " "}</tspan>`,
        ).join("");
        return `<text x="${x}" y="${y + fs}" fill="${esc(fillColor)}" opacity="${opacity}" font-family="${esc(fontFamilyOf(el))}" font-size="${fs}" xml:space="preserve"${rot}>${tspans}</text>`;
    }

    if (type === "ellipse") {
        return `<ellipse cx="${cx}" cy="${cy}" rx="${Math.max(0.5, w / 2)}" ry="${Math.max(0.5, h / 2)}" ${attrs}${rot}/>`;
    }
    if (type === "diamond") {
        const points = `${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}`;
        return `<polygon points="${points}" ${attrs}${rot}/>`;
    }
    if (type === "image") {
        const file = el.fileId && files ? files[el.fileId] : null;
        const href = file && typeof file.dataURL === "string" ? file.dataURL : "";
        if (href) {
            return `<image x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" href="${esc(href)}" preserveAspectRatio="none"${rot}/>`;
        }
        return `<g${rot}><rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" fill="var(--b3-theme-surface)" stroke="${esc(el.strokeColor || "#999")}" stroke-dasharray="4 3"/><text x="${cx}" y="${cy}" text-anchor="middle" fill="var(--b3-theme-on-surface-light)" font-size="12">image</text></g>`;
    }
    if (type === "frame" || type === "magicframe") {
        return `<rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" fill="none" stroke="${esc(el.strokeColor || "#999")}" stroke-dasharray="6 4"${rot}/>`;
    }
    const rx = el.roundness ? Math.min(12, w / 4, h / 4) : 0;
    return `<rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" rx="${rx}" ${attrs}${rot}/>`;
}

function renderHandles(el: ExcalidrawElement): string {
    if (el.type !== "line" && el.type !== "arrow") return "";
    const points = Array.isArray(el.points) ? el.points.map(pointOf) : [];
    if (!points.length) return "";
    const indexes = points.length <= 10 ? points.map((_, index) => index) : [0, points.length - 1];
    const x = n(el.x), y = n(el.y);
    return indexes.map(index => {
        const point = points[index];
        return `<circle class="syfe-excalidraw__handle" data-excalidraw-handle="${index}" cx="${x + point[0]}" cy="${y + point[1]}" r="5"/>`;
    }).join("");
}

function renderResizeHandles(el: ExcalidrawElement): string {
    if (["text", "line", "arrow", "freedraw", "draw"].includes(String(el.type || ""))) return "";
    const x = n(el.x), y = n(el.y), w = Math.abs(n(el.width)), h = Math.abs(n(el.height));
    const points: Array<[string, number, number]> = [
        ["nw", x, y],
        ["ne", x + w, y],
        ["sw", x, y + h],
        ["se", x + w, y + h],
    ];
    return points.map(([name, cx, cy]) =>
        `<rect class="syfe-excalidraw__resize" data-excalidraw-resize="${name}" x="${cx - 4}" y="${cy - 4}" width="8" height="8" rx="1.5"/>`,
    ).join("");
}

function renderRotateHandle(el: ExcalidrawElement): string {
    if (["line", "arrow", "freedraw", "draw"].includes(String(el.type || ""))) return "";
    const x = n(el.x), y = n(el.y), w = Math.abs(n(el.width));
    const cx = x + w / 2;
    const hatch = y - 22;
    return `<line class="syfe-excalidraw__rotate-line" x1="${cx}" y1="${y - 4}" x2="${cx}" y2="${hatch + 6}"/>`
        + `<circle class="syfe-excalidraw__rotate" data-excalidraw-rotate="1" cx="${cx}" cy="${hatch}" r="5"/>`;
}

function renderSvg(elements: ExcalidrawElement[], selectedIds: string[] = [], files?: Record<string, any>, primaryId = ""): string {
    const selectedSet = new Set(selectedIds);
    return elements.map((el, index) => {
        const inner = renderElement(el, files);
        if (!inner) return "";
        const id = String(el.id || `el-${index}`);
        const isSelected = selectedSet.has(id);
        const selected = isSelected ? " syfe-excalidraw__el--selected" : "";
        // 多选时只给主选元素画手柄，避免一张图铺满缩放/旋转控件。
        const handles = isSelected && id === primaryId
            ? renderHandles(el) + renderResizeHandles(el) + renderRotateHandle(el)
            : "";
        return `<g class="syfe-excalidraw__el${selected}" data-excalidraw-id="${esc(id)}">${inner}${handles}</g>`;
    }).join("");
}

export function openExcalidrawTab(plugin: IPluginForExcalidrawTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[EXCALIDRAW_TAB_TYPE] || [];
    const matches = (isAlwaysNewTab() || opts?.forceNewTab) ? [] : opened.filter((c: any) => c?.data?.path === path);
    if (matches.length) {
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const tab = ((elsewhere || matches[0]) as any).parent;
            if (tab?.headElement) (tab.headElement as HTMLElement).click();
            if (!opts?.preview) promotePreviewTab(tab);
            return;
        }
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + EXCALIDRAW_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {path, preview: opts?.preview === true},
        },
        position: opts?.position,
        openNewTab: opts?.forceNewTab || isAlwaysNewTab() || wantsSplitOpen(opts) || undefined,
    } as any);
}

export function createExcalidrawTabConfig(_plugin: IPluginForExcalidrawTab) {
    return {
        type: EXCALIDRAW_TAB_TYPE,
        init(this: ExcalidrawTabInstance) {
            const path = this.data?.path;
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定 Excalidraw 路径</div>`;
                return;
            }
            this.element.classList.add("syfe-excalidraw-tab");
            this.element.dataset.syfePath = path;
            if (this.data?.preview) beginPreviewTab(this, path);
            applyFileTabHeadIconWhenReady(this, path, "iconFile");

            this.element.innerHTML = `<div class="syfe-excalidraw">
    <div class="syfe-excalidraw__bar">
        <button class="b3-button b3-button--text" data-excalidraw-action="zoom-out" title="缩小">−</button>
        <span class="syfe-excalidraw__zoom" data-excalidraw-zoom>100%</span>
        <button class="b3-button b3-button--text" data-excalidraw-action="zoom-in" title="放大">+</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="fit" title="适应窗口">适应</button>
        <span class="syfe-excalidraw__sep"></span>
        <button class="b3-button b3-button--text" data-excalidraw-action="edit" title="进入编辑模式">编辑</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="add-rect" title="添加矩形">矩形</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="add-ellipse" title="添加椭圆">椭圆</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="add-arrow" title="添加箭头">箭头</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="add-text" title="添加文本">文本</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="delete" title="删除选中元素">删除</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="duplicate" title="复制选中元素 (Ctrl+D)">复制</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="group" title="组合选中元素 (Ctrl+G)">组合</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="ungroup" title="取消组合 (Ctrl+Shift+G)">取消组合</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="save" title="保存到 .excalidraw">保存</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="export-svg" title="导出同名 SVG">导出</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="export-png" title="导出同名 PNG">PNG</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="undo" title="撤销 (Ctrl+Z)">撤销</button>
        <button class="b3-button b3-button--text" data-excalidraw-action="redo" title="重做 (Ctrl+Shift+Z)">重做</button>
        <span class="syfe-excalidraw__dirty" data-excalidraw-dirty></span>
        <span class="syfe-excalidraw__badge">Excalidraw</span>
    </div>
    <div class="syfe-excalidraw__stage" data-excalidraw-stage tabindex="0">
        <svg class="syfe-excalidraw__svg" data-excalidraw-svg xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet"></svg>
        <div class="syfe-excalidraw__inspector" data-excalidraw-inspector hidden>
            <label>描边<input type="color" data-excalidraw-stroke></label>
            <label>填充<input type="color" data-excalidraw-fill></label>
            <label>线宽<select data-excalidraw-stroke-width><option value="1">1</option><option value="2">2</option><option value="4">4</option><option value="6">6</option></select></label>
            <label>对齐<select data-excalidraw-align title="选中 2 个以上元素后可用">
                <option value="">对齐…</option>
                <option value="left">左对齐</option>
                <option value="hcenter">水平居中</option>
                <option value="right">右对齐</option>
                <option value="top">顶对齐</option>
                <option value="vcenter">垂直居中</option>
                <option value="bottom">底对齐</option>
                <option value="hdistribute">水平分布</option>
                <option value="vdistribute">垂直分布</option>
            </select></label>
        </div>
        <div class="syfe-excalidraw__overlay" data-excalidraw-overlay></div>
    </div>
</div>`;

            const stage = this.element.querySelector("[data-excalidraw-stage]") as HTMLElement;
            const svg = this.element.querySelector("[data-excalidraw-svg]") as SVGSVGElement;
            const overlay = this.element.querySelector("[data-excalidraw-overlay]") as HTMLElement;
            const zoomLabel = this.element.querySelector("[data-excalidraw-zoom]") as HTMLElement;
            const dirtyLabel = this.element.querySelector("[data-excalidraw-dirty]") as HTMLElement;
            const editBtn = this.element.querySelector('[data-excalidraw-action="edit"]') as HTMLButtonElement;
            const undoBtn = this.element.querySelector('[data-excalidraw-action="undo"]') as HTMLButtonElement;
            const redoBtn = this.element.querySelector('[data-excalidraw-action="redo"]') as HTMLButtonElement;
            const inspector = this.element.querySelector("[data-excalidraw-inspector]") as HTMLElement;
            const strokeInput = this.element.querySelector("[data-excalidraw-stroke]") as HTMLInputElement;
            const fillInput = this.element.querySelector("[data-excalidraw-fill]") as HTMLInputElement;
            const strokeWidthSelect = this.element.querySelector("[data-excalidraw-stroke-width]") as HTMLSelectElement;
            const alignSelect = this.element.querySelector("[data-excalidraw-align]") as HTMLSelectElement;
            alignSelect.disabled = true;
            let base: Box = {x: 0, y: 0, width: 800, height: 600};
            let view: Box = {...base};
            let doc: any = null;
            let elements: ExcalidrawElement[] = [];
            let selectedId = "";
            let selectedIds = new Set<string>();
            let editing = false;
            let dirty = false;
            let dragId = "";
            let dragStartPositions = new Map<string, {x: number; y: number}>();
            let dragHandleIndex = -1;
            let resizeHandle = "";
            let rotating = false;
            let rotateStartPointer = 0;
            let rotateStartAngle = 0;
            let resizeStartViewX = 0;
            let resizeStartViewY = 0;
            let resizeStartX = 0;
            let resizeStartY = 0;
            let resizeStartW = 0;
            let resizeStartH = 0;
            let dragMoved = false;
            let dragBefore = "";
            let dragStartClientX = 0;
            let dragStartClientY = 0;
            let dragStartX = 0;
            let dragStartY = 0;
            let undoStack: string[] = [];
            let redoStack: string[] = [];

            const markDirty = (): void => {
                dirty = true;
                dirtyLabel.textContent = "未保存";
            };
            const syncInspector = (): void => {
                const selected = elements.find(el => String(el.id || "") === selectedId);
                inspector.hidden = !editing || !selected;
                if (!selected) return;
                strokeInput.value = colorValue(selected.strokeColor, "#1e1e1e");
                fillInput.value = colorValue(selected.backgroundColor, "#a5d8ff");
                fillInput.disabled = ["text", "line", "arrow", "freedraw", "draw"].includes(String(selected.type || ""));
                const width = n(selected.strokeWidth) || 2;
                strokeWidthSelect.value = String([1, 2, 4, 6].includes(width) ? width : 2);
                alignSelect.disabled = selectedIds.size < 2;
                alignSelect.value = "";
            };
            const renderAll = (): void => {
                svg.innerHTML = renderSvg(elements, Array.from(selectedIds), doc?.files, selectedId);
                syncInspector();
            };
            const selectElement = (id: string, _group: Element, additive = false): void => {
                if (additive) {
                    if (selectedIds.has(id)) {
                        selectedIds.delete(id);
                        if (selectedId === id) selectedId = Array.from(selectedIds).pop() || "";
                    } else {
                        selectedIds.add(id);
                        selectedId = id;
                    }
                } else {
                    selectedIds = new Set([id]);
                    selectedId = id;
                }
                renderAll();
            };
            const clearSelection = (): void => {
                selectedId = "";
                selectedIds = new Set();
                renderAll();
            };
            const groupMembers = (id: string): string[] => {
                const el = elements.find(item => String(item.id || "") === id);
                const groups = new Set((el?.groupIds || []).map(String));
                if (!groups.size) return [id];
                return elements
                    .filter(item => (item.groupIds || []).some(g => groups.has(String(g))))
                    .map(item => String(item.id || ""))
                    .filter(Boolean);
            };
            const selectElements = (ids: string[], additive = false): void => {
                if (!ids.length) return;
                if (additive) {
                    const allSelected = ids.every(id => selectedIds.has(id));
                    for (const id of ids) {
                        if (allSelected) selectedIds.delete(id);
                        else selectedIds.add(id);
                    }
                    if (!selectedIds.size) selectedId = "";
                    else if (!selectedIds.has(selectedId)) selectedId = Array.from(selectedIds).pop() || "";
                } else {
                    selectedIds = new Set(ids);
                    selectedId = ids[0];
                }
                renderAll();
            };
            const groupSelected = (): void => {
                if (selectedIds.size < 2) {
                    showMessage("请先选中至少两个元素", 1800, "info");
                    return;
                }
                const before = snapshot();
                const groupId = `syfe-group-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
                for (const el of elements) {
                    if (!selectedIds.has(String(el.id || ""))) continue;
                    el.groupIds = Array.from(new Set([...(el.groupIds || []).map(String), groupId]));
                }
                markDirty();
                renderAll();
                pushUndo(before);
                showMessage(`已组合 ${selectedIds.size} 个元素`, 1500, "info");
            };
            const ungroupSelected = (): void => {
                if (!selectedIds.size) return;
                const before = snapshot();
                let changed = false;
                for (const el of elements) {
                    if (!selectedIds.has(String(el.id || ""))) continue;
                    if ((el.groupIds || []).length) {
                        el.groupIds = [];
                        changed = true;
                    }
                }
                if (!changed) {
                    showMessage("选中的元素不在组合里", 1800, "info");
                    return;
                }
                markDirty();
                renderAll();
                pushUndo(before);
                showMessage("已取消组合", 1500, "info");
            };
            const duplicateSelected = (): void => {
                if (!selectedIds.size) {
                    showMessage("请先选中元素", 1800, "info");
                    return;
                }
                const before = snapshot();
                const groupMap = new Map<string, string>();
                const stamp = Date.now().toString(36);
                const clones: ExcalidrawElement[] = [];
                for (const el of elements) {
                    if (!selectedIds.has(String(el.id || ""))) continue;
                    const clone: ExcalidrawElement = JSON.parse(JSON.stringify(el));
                    clone.id = `syfe-el-${stamp}-${clones.length}-${Math.random().toString(36).slice(2, 6)}`;
                    clone.x = n(el.x) + 12;
                    clone.y = n(el.y) + 12;
                    if (clone.groupIds?.length) {
                        clone.groupIds = clone.groupIds.map(group => {
                            const key = String(group);
                            if (!groupMap.has(key)) {
                                groupMap.set(key, `syfe-group-${stamp}-${groupMap.size}-${Math.random().toString(36).slice(2, 6)}`);
                            }
                            return groupMap.get(key) || key;
                        });
                    }
                    clones.push(clone);
                }
                elements.push(...clones);
                selectedIds = new Set(clones.map(item => String(item.id || "")));
                selectedId = String(clones[clones.length - 1]?.id || "");
                markDirty();
                renderAll();
                pushUndo(before);
                showMessage(`已复制 ${clones.length} 个元素`, 1500, "info");
            };
            const setEditing = (value: boolean): void => {
                editing = value;
                stage.classList.toggle("syfe-excalidraw--editing", value);
                editBtn.textContent = value ? "完成" : "编辑";
                if (!value) {
                    selectedId = "";
                    selectedIds = new Set();
                    renderAll();
                }
            };
            const snapshot = (): string => JSON.stringify(elements);
            const updateHistoryButtons = (): void => {
                undoBtn.disabled = undoStack.length === 0;
                redoBtn.disabled = redoStack.length === 0;
            };
            const pushUndo = (before: string): void => {
                undoStack.push(before);
                if (undoStack.length > 50) undoStack.shift();
                redoStack = [];
                updateHistoryButtons();
            };
            const restore = (raw: string): void => {
                try {
                    const next = JSON.parse(raw);
                    if (Array.isArray(next)) elements = next as ExcalidrawElement[];
                } catch {
                    return;
                }
                selectedId = "";
                selectedIds = new Set();
                markDirty();
                renderAll();
                updateHistoryButtons();
            };
            const undo = (): void => {
                const before = undoStack.pop();
                if (before === undefined) return;
                redoStack.push(snapshot());
                restore(before);
            };
            const redo = (): void => {
                const next = redoStack.pop();
                if (next === undefined) return;
                undoStack.push(snapshot());
                restore(next);
            };

            const setView = (box: Box): void => {
                view = box;
                svg.setAttribute("viewBox", `${box.x} ${box.y} ${box.width} ${box.height}`);
                const pct = base.width / Math.max(1, box.width) * 100;
                zoomLabel.textContent = `${Math.round(pct)}%`;
            };
            const fit = (): void => {
                const pad = Math.max(30, Math.max(base.width, base.height) * 0.06);
                setView({x: base.x - pad, y: base.y - pad, width: base.width + pad * 2, height: base.height + pad * 2});
            };
            const zoomBy = (factor: number): void => {
                const w = Math.max(base.width / 20, Math.min(base.width * 20, view.width * factor));
                const h = w * (view.height / Math.max(1, view.width));
                const cx = view.x + view.width / 2;
                const cy = view.y + view.height / 2;
                setView({x: cx - w / 2, y: cy - h / 2, width: w, height: h});
            };

            this.element.querySelector('[data-excalidraw-action="zoom-in"]')?.addEventListener("click", () => zoomBy(0.82));
            this.element.querySelector('[data-excalidraw-action="zoom-out"]')?.addEventListener("click", () => zoomBy(1.22));
            this.element.querySelector('[data-excalidraw-action="fit"]')?.addEventListener("click", fit);

            const addElement = (type: string): void => {
                if (!doc) {
                    showMessage("文件还在读取中", 1800, "info");
                    return;
                }
                const before = snapshot();
                const w = type === "arrow" ? 160 : type === "text" ? 80 : 180;
                const h = type === "arrow" ? 1 : type === "text" ? 26 : 100;
                const cx = view.x + view.width / 2;
                const cy = view.y + view.height / 2;
                const id = `syfe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
                const el: ExcalidrawElement = {
                    id,
                    type,
                    x: cx - w / 2,
                    y: cy - h / 2,
                    width: w,
                    height: h,
                    angle: 0,
                    strokeColor: "#1e1e1e",
                    backgroundColor: type === "arrow" || type === "text" ? "transparent" : "#a5d8ff",
                    fillStyle: "solid",
                    strokeWidth: 2,
                    opacity: 100,
                };
                if (type === "arrow") el.points = [[0, 0], [w, 0]];
                if (type === "text") {
                    el.text = "文本";
                    el.fontSize = 20;
                }
                elements.push(el);
                selectedId = id;
                selectedIds = new Set([id]);
                setEditing(true);
                markDirty();
                renderAll();
                pushUndo(before);
            };

            const deleteSelected = (): void => {
                if (!selectedIds.size) return;
                const before = snapshot();
                elements = elements.filter(el => !selectedIds.has(String(el.id || "")));
                selectedId = "";
                selectedIds = new Set();
                markDirty();
                renderAll();
                pushUndo(before);
            };

            const beginTextEdit = (el: ExcalidrawElement, group: Element): void => {
                const stageRect = stage.getBoundingClientRect();
                const rect = group.getBoundingClientRect();
                const wrap = document.createElement("div");
                wrap.className = "syfe-excalidraw__text-editor";
                wrap.style.left = `${Math.max(0, rect.left - stageRect.left)}px`;
                wrap.style.top = `${Math.max(0, rect.top - stageRect.top)}px`;
                wrap.style.width = `${Math.max(180, rect.width + 32)}px`;
                const ta = document.createElement("textarea");
                ta.className = "syfe-excalidraw__text-input";
                ta.value = String(el.text || "");
                ta.style.fontSize = `${Math.max(1, n(el.fontSize) || 20)}px`;
                wrap.appendChild(ta);
                stage.appendChild(wrap);
                wrap.addEventListener("pointerdown", (e: PointerEvent) => e.stopPropagation());
                let done = false;
                const close = (commit: boolean): void => {
                    if (done) return;
                    done = true;
                    const value = ta.value;
                    wrap.remove();
                    stage.focus({preventScroll: true});
                    if (!commit || value === String(el.text || "")) return;
                    const before = snapshot();
                    el.text = value;
                    markDirty();
                    renderAll();
                    pushUndo(before);
                };
                ta.addEventListener("keydown", (e: KeyboardEvent) => {
                    if (e.key === "Escape") {
                        e.preventDefault();
                        close(false);
                        return;
                    }
                    if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        close(true);
                    }
                });
                ta.addEventListener("blur", () => close(true));
                ta.focus();
                ta.select();
            };

            const save = async (): Promise<void> => {
                if (!doc) return;
                if (!dirty) {
                    showMessage("没有需要保存的修改", 1500, "info");
                    return;
                }
                doc.elements = elements;
                try {
                    await writeFile(path, JSON.stringify(doc, null, 2));
                    dirty = false;
                    dirtyLabel.textContent = "已保存";
                    showMessage("已保存 Excalidraw", 1500, "info");
                } catch (e: any) {
                    showMessage(`保存失败:${e?.message || e}`, 4000, "error");
                }
            };

            const buildSvg = (box: Box, scale = 1): string => {
                const body = renderSvg(elements, [], doc?.files)
                    .replace(/var\(--b3-theme-surface\)/g, "#ffffff")
                    .replace(/var\(--b3-theme-background\)/g, "#ffffff")
                    .replace(/var\(--b3-theme-on-surface-light\)/g, "#888888")
                    .replace(/var\(--b3-theme-primary\)/g, "#3b82f6");
                return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.x} ${box.y} ${box.width} ${box.height}" width="${box.width * scale}" height="${box.height * scale}">${body}</svg>`;
            };

            const exportSvg = async (): Promise<void> => {
                if (!doc) {
                    showMessage("文件还在读取中", 1800, "info");
                    return;
                }
                const box = elements.length ? boundsOf(elements) : base;
                const outPath = path.replace(/\.excalidraw$/i, "") + ".svg";
                try {
                    await writeFile(outPath, buildSvg(box));
                    showMessage(`已导出 ${basename(outPath)}`, 1800, "info");
                } catch (e: any) {
                    showMessage(`导出失败:${e?.message || e}`, 4000, "error");
                }
            };

            const exportPng = async (): Promise<void> => {
                if (!doc) {
                    showMessage("文件还在读取中", 1800, "info");
                    return;
                }
                const box = elements.length ? boundsOf(elements) : base;
                const maxSide = Math.max(1, box.width, box.height);
                const scale = Math.min(2, 4096 / maxSide);
                const width = Math.max(1, Math.round(box.width * scale));
                const height = Math.max(1, Math.round(box.height * scale));
                const svg = buildSvg(box, scale);
                const url = URL.createObjectURL(new Blob([svg], {type: "image/svg+xml;charset=utf-8"}));
                try {
                    const img = new Image();
                    await new Promise<void>((resolve, reject) => {
                        img.onload = () => resolve();
                        img.onerror = () => reject(new Error("SVG 转图片失败"));
                        img.src = url;
                    });
                    const canvas = document.createElement("canvas");
                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext("2d");
                    if (!ctx) throw new Error("无法创建画布");
                    ctx.fillStyle = "#ffffff";
                    ctx.fillRect(0, 0, width, height);
                    ctx.drawImage(img, 0, 0, width, height);
                    const blob = await new Promise<Blob>((resolve, reject) => {
                        canvas.toBlob(value => value ? resolve(value) : reject(new Error("PNG 编码失败")), "image/png");
                    });
                    const outPath = path.replace(/\.excalidraw$/i, "") + ".png";
                    await writeBinaryFile(outPath, new Uint8Array(await blob.arrayBuffer()));
                    showMessage(`已导出 ${basename(outPath)}`, 1800, "info");
                } catch (e: any) {
                    showMessage(`导出 PNG 失败:${e?.message || e}`, 4000, "error");
                } finally {
                    URL.revokeObjectURL(url);
                }
            };

            editBtn.addEventListener("click", () => setEditing(!editing));
            this.element.querySelector('[data-excalidraw-action="add-rect"]')?.addEventListener("click", () => addElement("rectangle"));
            this.element.querySelector('[data-excalidraw-action="add-ellipse"]')?.addEventListener("click", () => addElement("ellipse"));
            this.element.querySelector('[data-excalidraw-action="add-arrow"]')?.addEventListener("click", () => addElement("arrow"));
            this.element.querySelector('[data-excalidraw-action="add-text"]')?.addEventListener("click", () => addElement("text"));
            this.element.querySelector('[data-excalidraw-action="delete"]')?.addEventListener("click", deleteSelected);
            this.element.querySelector('[data-excalidraw-action="duplicate"]')?.addEventListener("click", duplicateSelected);
            this.element.querySelector('[data-excalidraw-action="group"]')?.addEventListener("click", groupSelected);
            this.element.querySelector('[data-excalidraw-action="ungroup"]')?.addEventListener("click", ungroupSelected);
            this.element.querySelector('[data-excalidraw-action="save"]')?.addEventListener("click", () => void save());
            this.element.querySelector('[data-excalidraw-action="export-svg"]')?.addEventListener("click", () => void exportSvg());
            this.element.querySelector('[data-excalidraw-action="export-png"]')?.addEventListener("click", () => void exportPng());
            undoBtn.addEventListener("click", undo);
            redoBtn.addEventListener("click", redo);
            inspector.addEventListener("pointerdown", (e: PointerEvent) => e.stopPropagation());
            const applyToSelected = (apply: (el: ExcalidrawElement) => void): void => {
                if (!selectedIds.size) return;
                const before = snapshot();
                for (const el of elements) {
                    if (selectedIds.has(String(el.id || ""))) apply(el);
                }
                markDirty();
                renderAll();
                pushUndo(before);
            };
            const alignSelected = (mode: string): void => {
                const ids = Array.from(selectedIds);
                if (ids.length < 2) {
                    showMessage("至少选中 2 个元素才能对齐", 1800, "info");
                    return;
                }
                const items = elements
                    .filter(el => selectedIds.has(String(el.id || "")))
                    .map(el => ({el, box: elementBox(el)}))
                    .filter((item): item is {el: ExcalidrawElement; box: Box} => !!item.box);
                if (items.length < 2) {
                    showMessage("选中元素缺少可计算的边界", 1800, "info");
                    return;
                }
                if ((mode === "hdistribute" || mode === "vdistribute") && items.length < 3) {
                    showMessage("分布需要至少 3 个元素", 1800, "info");
                    return;
                }
                const total = boundsOf(items.map(item => item.el));
                const before = snapshot();
                if (mode === "left" || mode === "hcenter" || mode === "right") {
                    for (const {el, box} of items) {
                        if (mode === "left") el.x = total.x;
                        else if (mode === "right") el.x = total.x + total.width - box.width;
                        else el.x = total.x + (total.width - box.width) / 2;
                    }
                } else if (mode === "top" || mode === "vcenter" || mode === "bottom") {
                    for (const {el, box} of items) {
                        if (mode === "top") el.y = total.y;
                        else if (mode === "bottom") el.y = total.y + total.height - box.height;
                        else el.y = total.y + (total.height - box.height) / 2;
                    }
                } else if (mode === "hdistribute") {
                    const sorted = items.slice().sort((a, b) => a.box.x - b.box.x);
                    const used = sorted.reduce((sum, item) => sum + item.box.width, 0);
                    const gap = (total.width - used) / (sorted.length - 1);
                    let cursor = total.x;
                    for (const {el, box} of sorted) {
                        el.x = cursor;
                        cursor += box.width + gap;
                    }
                } else if (mode === "vdistribute") {
                    const sorted = items.slice().sort((a, b) => a.box.y - b.box.y);
                    const used = sorted.reduce((sum, item) => sum + item.box.height, 0);
                    const gap = (total.height - used) / (sorted.length - 1);
                    let cursor = total.y;
                    for (const {el, box} of sorted) {
                        el.y = cursor;
                        cursor += box.height + gap;
                    }
                } else {
                    return;
                }
                markDirty();
                renderAll();
                pushUndo(before);
            };
            strokeInput.addEventListener("change", () => applyToSelected(el => {
                el.strokeColor = strokeInput.value;
            }));
            fillInput.addEventListener("change", () => applyToSelected(el => {
                el.backgroundColor = fillInput.value;
                el.fillStyle = "solid";
            }));
            strokeWidthSelect.addEventListener("change", () => applyToSelected(el => {
                el.strokeWidth = Number(strokeWidthSelect.value) || 1;
            }));
            alignSelect.addEventListener("change", () => {
                const mode = alignSelect.value;
                alignSelect.value = "";
                alignSelected(mode);
            });
            updateHistoryButtons();

            let panning = false;
            let lastX = 0;
            let lastY = 0;
            const capturePointer = (pointerId: number): void => {
                try {
                    stage.setPointerCapture?.(pointerId);
                } catch {
                    // 合成事件/浏览器不支持时忽略
                }
            };
            stage.addEventListener("pointerdown", (e: PointerEvent) => {
                if (e.button !== 0) return;
                stage.focus({preventScroll: true});
                const rotateTarget = (e.target as Element)?.closest?.("[data-excalidraw-rotate]") as Element | null;
                if (editing && rotateTarget) {
                    const group = rotateTarget.closest("[data-excalidraw-id]") as Element | null;
                    const id = group?.getAttribute("data-excalidraw-id") || "";
                    const el = elements.find(item => String(item.id || "") === id);
                    const rect = stage.getBoundingClientRect();
                    if (group && el && rect.width && rect.height) {
                        const cx = n(el.x) + Math.abs(n(el.width)) / 2;
                        const cy = n(el.y) + Math.abs(n(el.height)) / 2;
                        const centerX = rect.left + (cx - view.x) * rect.width / view.width;
                        const centerY = rect.top + (cy - view.y) * rect.height / view.height;
                        selectElement(id, group);
                        dragId = id;
                        dragHandleIndex = -1;
                        resizeHandle = "";
                        rotating = true;
                        dragMoved = false;
                        dragBefore = snapshot();
                        rotateStartPointer = Math.atan2(e.clientY - centerY, e.clientX - centerX);
                        rotateStartAngle = n(el.angle);
                        capturePointer(e.pointerId);
                        stage.style.cursor = "grabbing";
                        return;
                    }
                }
                const resizeTarget = (e.target as Element)?.closest?.("[data-excalidraw-resize]") as Element | null;
                if (editing && resizeTarget) {
                    const group = resizeTarget.closest("[data-excalidraw-id]") as Element | null;
                    const id = group?.getAttribute("data-excalidraw-id") || "";
                    const el = elements.find(item => String(item.id || "") === id);
                    const rect = stage.getBoundingClientRect();
                    const name = resizeTarget.getAttribute("data-excalidraw-resize") || "";
                    if (group && el && name && rect.width && rect.height) {
                        selectElement(id, group);
                        dragId = id;
                        dragHandleIndex = -1;
                        resizeHandle = name;
                        rotating = false;
                        dragMoved = false;
                        dragBefore = snapshot();
                        resizeStartX = n(el.x);
                        resizeStartY = n(el.y);
                        resizeStartW = Math.abs(n(el.width));
                        resizeStartH = Math.abs(n(el.height));
                        resizeStartViewX = view.x + (e.clientX - rect.left) * view.width / rect.width;
                        resizeStartViewY = view.y + (e.clientY - rect.top) * view.height / rect.height;
                        capturePointer(e.pointerId);
                        stage.style.cursor = "nwse-resize";
                        return;
                    }
                }
                const handle = (e.target as Element)?.closest?.("[data-excalidraw-handle]") as Element | null;
                if (editing && handle) {
                    const group = handle.closest("[data-excalidraw-id]") as Element | null;
                    const id = group?.getAttribute("data-excalidraw-id") || "";
                    const el = elements.find(item => String(item.id || "") === id);
                    const index = Number(handle.getAttribute("data-excalidraw-handle"));
                    if (group && el && Number.isInteger(index)) {
                        selectElement(id, group);
                        dragId = id;
                        dragHandleIndex = index;
                        resizeHandle = "";
                        rotating = false;
                        dragMoved = false;
                        dragBefore = snapshot();
                        capturePointer(e.pointerId);
                        stage.style.cursor = "crosshair";
                        return;
                    }
                }
                const target = (e.target as Element)?.closest?.("[data-excalidraw-id]") as Element | null;
                if (editing && target) {
                    const id = target.getAttribute("data-excalidraw-id") || "";
                    const el = elements.find(item => String(item.id || "") === id);
                    if (el) {
                        const additive = e.shiftKey || e.metaKey || e.ctrlKey;
                        const ids = groupMembers(id);
                        const wasSelected = selectedIds.has(id);
                        if (additive) {
                            selectElements(ids, true);
                        } else if (!wasSelected) {
                            selectElements(ids);
                        } else {
                            // 已有多选时点其中一项，保留其他选中项，只把主手柄移过去。
                            selectedId = id;
                            renderAll();
                        }
                        if (!selectedIds.has(id)) {
                            stage.style.cursor = "";
                            return;
                        }
                        dragId = id;
                        dragHandleIndex = -1;
                        resizeHandle = "";
                        rotating = false;
                        dragMoved = false;
                        dragBefore = snapshot();
                        dragStartClientX = e.clientX;
                        dragStartClientY = e.clientY;
                        dragStartX = n(el.x);
                        dragStartY = n(el.y);
                        dragStartPositions = new Map(
                            elements
                                .filter(item => selectedIds.has(String(item.id || "")))
                                .map(item => [String(item.id || ""), {x: n(item.x), y: n(item.y)}]),
                        );
                        capturePointer(e.pointerId);
                        stage.style.cursor = "move";
                        return;
                    }
                }
                if (editing && selectedIds.size) {
                    clearSelection();
                }
                panning = true;
                lastX = e.clientX;
                lastY = e.clientY;
                capturePointer(e.pointerId);
                stage.style.cursor = "grabbing";
            });
            stage.addEventListener("pointermove", (e: PointerEvent) => {
                if (dragId && rotating) {
                    const el = elements.find(item => String(item.id || "") === dragId);
                    const rect = stage.getBoundingClientRect();
                    if (!el || !rect.width || !rect.height) return;
                    const cx = n(el.x) + Math.abs(n(el.width)) / 2;
                    const cy = n(el.y) + Math.abs(n(el.height)) / 2;
                    const centerX = rect.left + (cx - view.x) * rect.width / view.width;
                    const centerY = rect.top + (cy - view.y) * rect.height / view.height;
                    const pointer = Math.atan2(e.clientY - centerY, e.clientX - centerX);
                    el.angle = rotateStartAngle + (pointer - rotateStartPointer);
                    dragMoved = true;
                    markDirty();
                    renderAll();
                    return;
                }
                if (dragId && resizeHandle) {
                    const el = elements.find(item => String(item.id || "") === dragId);
                    const rect = stage.getBoundingClientRect();
                    if (!el || !rect.width || !rect.height) return;
                    const vx = view.x + (e.clientX - rect.left) * view.width / rect.width;
                    const vy = view.y + (e.clientY - rect.top) * view.height / rect.height;
                    const dx = vx - resizeStartViewX;
                    const dy = vy - resizeStartViewY;
                    let x = resizeStartX, y = resizeStartY;
                    let w = resizeStartW, h = resizeStartH;
                    if (resizeHandle.includes("w")) {
                        x = resizeStartX + dx;
                        w = resizeStartW - dx;
                    }
                    if (resizeHandle.includes("e")) w = resizeStartW + dx;
                    if (resizeHandle.includes("n")) {
                        y = resizeStartY + dy;
                        h = resizeStartH - dy;
                    }
                    if (resizeHandle.includes("s")) h = resizeStartH + dy;
                    if (w < 8) {
                        if (resizeHandle.includes("w")) x = resizeStartX + resizeStartW - 8;
                        w = 8;
                    }
                    if (h < 8) {
                        if (resizeHandle.includes("n")) y = resizeStartY + resizeStartH - 8;
                        h = 8;
                    }
                    el.x = x;
                    el.y = y;
                    el.width = w;
                    el.height = h;
                    dragMoved = true;
                    markDirty();
                    renderAll();
                    return;
                }
                if (dragId && dragHandleIndex >= 0) {
                    const el = elements.find(item => String(item.id || "") === dragId);
                    const rect = stage.getBoundingClientRect();
                    if (!el || !rect.width || !rect.height) return;
                    const points = Array.isArray(el.points) ? el.points : [];
                    const point = points[dragHandleIndex];
                    if (!point) return;
                    point[0] = view.x + (e.clientX - rect.left) * view.width / rect.width - n(el.x);
                    point[1] = view.y + (e.clientY - rect.top) * view.height / rect.height - n(el.y);
                    dragMoved = true;
                    markDirty();
                    renderAll();
                    return;
                }
                if (dragId) {
                    const primary = elements.find(item => String(item.id || "") === dragId);
                    const rect = stage.getBoundingClientRect();
                    if (!primary || !rect.width || !rect.height) return;
                    dragMoved = true;
                    const dx = (e.clientX - dragStartClientX) * view.width / rect.width;
                    const dy = (e.clientY - dragStartClientY) * view.height / rect.height;
                    const positions = dragStartPositions.size
                        ? dragStartPositions
                        : new Map([[dragId, {x: dragStartX, y: dragStartY}]]);
                    for (const [id, start] of positions) {
                        const targetEl = elements.find(item => String(item.id || "") === id);
                        if (!targetEl) continue;
                        targetEl.x = start.x + dx;
                        targetEl.y = start.y + dy;
                    }
                    markDirty();
                    renderAll();
                    return;
                }
                if (!panning) return;
                const rect = stage.getBoundingClientRect();
                if (!rect.width || !rect.height) return;
                const dx = (e.clientX - lastX) * view.width / rect.width;
                const dy = (e.clientY - lastY) * view.height / rect.height;
                lastX = e.clientX;
                lastY = e.clientY;
                setView({...view, x: view.x - dx, y: view.y - dy});
            });
            const endPan = (): void => {
                if (dragId && dragMoved) pushUndo(dragBefore);
                dragId = "";
                dragHandleIndex = -1;
                resizeHandle = "";
                rotating = false;
                dragMoved = false;
                dragBefore = "";
                dragStartPositions = new Map();
                panning = false;
                stage.style.cursor = "";
            };
            stage.addEventListener("pointerup", endPan);
            stage.addEventListener("pointercancel", endPan);

            stage.addEventListener("dblclick", (e: MouseEvent) => {
                if (!editing) return;
                const target = (e.target as Element)?.closest?.("[data-excalidraw-id]") as Element | null;
                const id = target?.getAttribute("data-excalidraw-id") || "";
                const el = elements.find(item => String(item.id || "") === id);
                if (!el || el.type !== "text" || !target) return;
                beginTextEdit(el, target);
            });

            stage.addEventListener("keydown", (e: KeyboardEvent) => {
                const target = e.target as HTMLElement | null;
                if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    void save();
                    return;
                }
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
                    e.preventDefault();
                    if (e.shiftKey) redo();
                    else undo();
                    return;
                }
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
                    e.preventDefault();
                    redo();
                    return;
                }
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
                    e.preventDefault();
                    if (editing) duplicateSelected();
                    return;
                }
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
                    e.preventDefault();
                    if (e.shiftKey) ungroupSelected();
                    else groupSelected();
                    return;
                }
                if (e.key === "Escape") {
                    e.preventDefault();
                    setEditing(false);
                    return;
                }
                if (editing && selectedIds.size && (e.key === "Delete" || e.key === "Backspace")) {
                    e.preventDefault();
                    deleteSelected();
                }
            });
            stage.addEventListener("wheel", (e: WheelEvent) => {
                e.preventDefault();
                const rect = stage.getBoundingClientRect();
                if (!rect.width || !rect.height) return;
                const factor = e.deltaY > 0 ? 1.12 : 0.89;
                const w = Math.max(base.width / 20, Math.min(base.width * 20, view.width * factor));
                const h = w * (view.height / Math.max(1, view.width));
                const px = (e.clientX - rect.left) / rect.width;
                const py = (e.clientY - rect.top) / rect.height;
                setView({
                    x: view.x + px * (view.width - w),
                    y: view.y + py * (view.height - h),
                    width: w,
                    height: h,
                });
            }, {passive: false});

            const showError = (message: string): void => {
                overlay.innerHTML = `<div class="syfe-excalidraw__error"><b>无法预览 Excalidraw</b><pre>${esc(message)}</pre></div>`;
            };

            void (async () => {
                try {
                    const raw = await readTextFile(path);
                    if (raw.length > 20 * 1024 * 1024) {
                        showError("文件超过 20 MB，已停止解析");
                        return;
                    }
                    const parsed = JSON.parse(raw);
                    doc = parsed && typeof parsed === "object" ? parsed : {type: "excalidraw", version: 2, elements: []};
                    elements = Array.isArray(doc.elements) ? doc.elements as ExcalidrawElement[] : [];
                    dirty = false;
                    dirtyLabel.textContent = "";
                    undoStack = [];
                    redoStack = [];
                    updateHistoryButtons();
                    if (!elements.length) {
                        overlay.innerHTML = `<div class="syfe-excalidraw__empty">这个 Excalidraw 文件没有可渲染的元素，点「矩形」开始画</div>`;
                        fit();
                        return;
                    }
                    base = boundsOf(elements);
                    renderAll();
                    fit();
                } catch (e: any) {
                    showError(e?.message || String(e));
                }
            })();
        },
    };
}
