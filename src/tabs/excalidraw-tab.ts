// Excalidraw(.excalidraw)只读预览 Tab。
//
// 迁移自 Obsidian excalidraw 的「看得见」能力:解析 Excalidraw JSON,用 SVG 画矩形/
// 椭圆/菱形/线/箭头/手绘/文本,支持滚轮缩放、拖拽平移、适应窗口。不写回原文件;
// 需要编辑时仍可用其它工具打开 JSON。没有引入任何第三方依赖。
import {openTab} from "siyuan";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {EXCALIDRAW_TAB_TYPE} from "../constants";
import {basename} from "../utils/path";
import {readTextFile} from "../api/file";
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

function renderElement(el: ExcalidrawElement): string {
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
        const line = `<polyline points="${points}" ${attrs} fill="none"${rot}/>`;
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
        return `<g${rot}><rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" fill="var(--b3-theme-surface)" stroke="${esc(el.strokeColor || "#999")}" stroke-dasharray="4 3"/><text x="${cx}" y="${cy}" text-anchor="middle" fill="var(--b3-theme-on-surface-light)" font-size="12">image</text></g>`;
    }
    if (type === "frame" || type === "magicframe") {
        return `<rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" fill="none" stroke="${esc(el.strokeColor || "#999")}" stroke-dasharray="6 4"${rot}/>`;
    }
    const rx = el.roundness ? Math.min(12, w / 4, h / 4) : 0;
    return `<rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}" rx="${rx}" ${attrs}${rot}/>`;
}

export function openExcalidrawTab(plugin: IPluginForExcalidrawTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[EXCALIDRAW_TAB_TYPE] || [];
    const matches = isAlwaysNewTab() ? [] : opened.filter((c: any) => c?.data?.path === path);
    if (matches.length) {
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const tab = ((elsewhere || matches[0]) as any).parent;
            if (tab?.headElement) (tab.headElement as HTMLElement).click();
            if (!opts?.preview) promotePreviewTab(tab);
            return;
        }
    }
    openTab({
        app: plugin.app,
        custom: {
            id: plugin.name + EXCALIDRAW_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {path, preview: opts?.preview === true},
        },
        position: opts?.position,
        openNewTab: isAlwaysNewTab() || wantsSplitOpen(opts) || undefined,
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
        <span class="syfe-excalidraw__badge">只读预览</span>
    </div>
    <div class="syfe-excalidraw__stage" data-excalidraw-stage>
        <svg class="syfe-excalidraw__svg" data-excalidraw-svg xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet"></svg>
        <div class="syfe-excalidraw__overlay" data-excalidraw-overlay></div>
    </div>
</div>`;

            const stage = this.element.querySelector("[data-excalidraw-stage]") as HTMLElement;
            const svg = this.element.querySelector("[data-excalidraw-svg]") as SVGSVGElement;
            const overlay = this.element.querySelector("[data-excalidraw-overlay]") as HTMLElement;
            const zoomLabel = this.element.querySelector("[data-excalidraw-zoom]") as HTMLElement;
            let base: Box = {x: 0, y: 0, width: 800, height: 600};
            let view: Box = {...base};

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

            let panning = false;
            let lastX = 0;
            let lastY = 0;
            stage.addEventListener("pointerdown", (e: PointerEvent) => {
                if (e.button !== 0) return;
                panning = true;
                lastX = e.clientX;
                lastY = e.clientY;
                stage.setPointerCapture?.(e.pointerId);
                stage.style.cursor = "grabbing";
            });
            stage.addEventListener("pointermove", (e: PointerEvent) => {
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
                panning = false;
                stage.style.cursor = "";
            };
            stage.addEventListener("pointerup", endPan);
            stage.addEventListener("pointercancel", endPan);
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
                    const data = JSON.parse(raw);
                    const elements = Array.isArray(data?.elements) ? data.elements as ExcalidrawElement[] : [];
                    if (!elements.length) {
                        overlay.innerHTML = `<div class="syfe-excalidraw__empty">这个 Excalidraw 文件没有可渲染的元素</div>`;
                        fit();
                        return;
                    }
                    base = boundsOf(elements);
                    svg.innerHTML = elements.map(renderElement).join("");
                    fit();
                } catch (e: any) {
                    showError(e?.message || String(e));
                }
            })();
        },
    };
}
