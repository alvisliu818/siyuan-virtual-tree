// JSON Canvas (.canvas) 编辑器页签（advanced-canvas 的按功能核心实现）。
//
// 读取 Obsidian JSON Canvas 1.0 格式（nodes/edges），在独立页签里提供：
//  - 文本 / 笔记文件 / 外部链接 / 分组四种节点；拖拽移动、右下角缩放；
//  - 文本节点双击就地编辑；文件节点双击打开；链接节点双击在浏览器打开；
//  - 连接模式：依次点击源/目标节点创建贝塞尔连线与箭头；点连线选中后 Delete 删除；
//  - 多选（Shift/Ctrl/Cmd）、整组拖动、删除、颜色选择、缩放/平移/适应窗口；
//  - 自动保存 + Ctrl/Cmd+S 显式保存，保留 JSON 中未知字段。
import {Dialog, Menu, showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {applyFileTabHeadIconWhenReady} from "../utils/tab-icon";
import {CANVAS_TAB_TYPE} from "../constants";
import {basename, dirname, joinPath} from "../utils/path";
import {readDir, readTextFile, writeFile} from "../api/file";
import {chatCompletion} from "../api/ai";
import {chatModel, loadModelHub, toAiConfig} from "../api/model-hub";
import {aiPromptText} from "../components/ai-ui";
import {
    applyCanvasLayoutDrafts,
    buildDeterministicCanvasReorganizationPlan,
    canvasAiString,
    defaultCanvasDocumentName,
    extractCanvasAiJson,
    extractCanvasWikiRefs,
    isCanvasKnowledgeMapInstruction,
    isCanvasReorganizeInstruction,
    layoutCanvasKnowledgeMap,
    mergeCanvasReorganizationPlans,
    normalizeCanvasAiColor,
    normalizeCanvasAiDraft,
    normalizeCanvasDocumentMarkdown,
    parseCanvasInstructionResponse,
    parseCanvasKnowledgeMapResponse,
    type CanvasAiDraft,
    type CanvasAiInstructionPlan,
    type CanvasDocumentMode,
} from "../utils/canvas-ai";
import {openMarkdownTab} from "./markdown-tab";
import {findBacklinksCached} from "../utils/backlink";
import {listMarkdownFiles} from "../utils/markdown-files";
import {collectScanRoots, normPath, resolveWikilink} from "../utils/wikilink";
import {openPdf} from "../utils/pdf-extract";
import {isMobileFrontend} from "../utils/platform";
import {openFileOnMobile} from "./mobile-open";
import {wantsSplitOpen, pickTabOutsideActiveWnd, findReusableTabs, shouldOpenNewTab} from "./split-open";
import {beginPreviewTab, promotePreviewTab} from "./preview-tab";

export interface IPluginForCanvasTab {
    app: any;
    name: string;
    config?: any;
    getOpenedTab(): { [key: string]: any[] };
    openFile?(path: string): void;
}

interface CanvasTabInstance {
    element: HTMLElement;
    data: { path?: string; preview?: boolean; canvasNodeId?: string };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
}

export type CanvasNodeType = "text" | "file" | "link" | "group";
export type CanvasNodeShape = "rectangle" | "round" | "pill" | "ellipse" | "circle" | "diamond" | "parallelogram" | "hexagon" | "predefined-process" | "document" | "database";
export type CanvasArrowStyle = "none" | "arrow" | "triangle" | "triangle-outline" | "thin" | "thin-triangle" | "open" | "halved-triangle" | "circle" | "circle-outline" | "diamond" | "diamond-outline" | "blunt";
const ARROW_STYLE_VALUES: CanvasArrowStyle[] = ["none", "arrow", "triangle", "triangle-outline", "thin", "thin-triangle", "open", "halved-triangle", "circle", "circle-outline", "diamond", "diamond-outline", "blunt"];
type DrawnArrowStyle = Exclude<CanvasArrowStyle, "arrow">;

function normalizeArrowStyle(value: any, fallback: CanvasArrowStyle): CanvasArrowStyle {
    if (value === undefined || value === null || value === "") return fallback;
    if (value === "invisible") return "none";
    return ARROW_STYLE_VALUES.includes(value as CanvasArrowStyle) ? value as CanvasArrowStyle : fallback;
}

/** 统一成实际绘制的箭头样式：arrow 与 triangle 等价，none/invisible 无箭头。 */
function arrowStyleOf(value: any, fallback: "none" | "triangle"): DrawnArrowStyle {
    const style = normalizeArrowStyle(value, fallback);
    if (style === "arrow") return "triangle";
    return style as DrawnArrowStyle;
}

function arrowMarkerId(style: DrawnArrowStyle): string {
    if (style === "none") return "";
    if (style === "triangle") return "syfe-canvas-arrow";
    return `syfe-canvas-arrow-${style}`;
}

export interface CanvasNode {
    id: string;
    type: CanvasNodeType | string;
    shape?: CanvasNodeShape;
    x: number;
    y: number;
    width: number;
    height: number;
    color?: string;
    text?: string;
    file?: string;
    subpath?: string;
    url?: string;
    label?: string;
    [key: string]: any;
}

export interface CanvasEdge {
    id: string;
    fromNode: string;
    fromSide?: "top" | "right" | "bottom" | "left";
    fromEnd?: CanvasArrowStyle;
    toNode: string;
    toSide?: "top" | "right" | "bottom" | "left";
    toEnd?: CanvasArrowStyle;
    color?: string;
    label?: string;
    shape?: "bezier" | "straight" | "step" | "astar";
    lineStyle?: "solid" | "dashed" | "dotted" | "long-dash" | "short-dash" | "invisible";
    floating?: boolean;
    fromFloating?: boolean;
    toFloating?: boolean;
    [key: string]: any;
}

export type CanvasStyleClipboard =
    | {kind: "node"; color?: string; shape?: CanvasNodeShape; styleAttributes?: Record<string, any>}
    | {kind: "edge"; color?: string; lineStyle?: CanvasEdge["lineStyle"]; shape?: CanvasEdge["shape"]; fromEnd?: CanvasArrowStyle; toEnd?: CanvasArrowStyle; floating?: boolean; fromFloating?: boolean; toFloating?: boolean; styleAttributes?: Record<string, any>};

export interface CanvasData {
    nodes: CanvasNode[];
    edges: CanvasEdge[];
}

export interface CanvasNodeTemplate {
    id: string;
    name: string;
    createdAt: number;
    width: number;
    height: number;
    nodes: CanvasNode[];
    edges: CanvasEdge[];
}

/** 跨画布页签共享的节点剪贴板（纯内存，复制/剪切后可在任意 Canvas 页签粘贴）。 */
let canvasNodeClipboard: {nodes: CanvasNode[]; edges: CanvasEdge[]} | null = null;

const CANVAS_TEMPLATES_KEY = "syfe-canvas-templates-v1";

function loadCanvasTemplates(): CanvasNodeTemplate[] {
    try {
        const raw = JSON.parse(localStorage.getItem(CANVAS_TEMPLATES_KEY) || "[]");
        if (!Array.isArray(raw)) return [];
        return raw.filter((t: any) => t && typeof t === "object" && typeof t.name === "string" && Array.isArray(t.nodes))
            .map((t: any) => ({
                id: String(t.id || newId("tpl")),
                name: String(t.name),
                createdAt: Number(t.createdAt) || Date.now(),
                width: Math.max(40, Number(t.width) || 240),
                height: Math.max(40, Number(t.height) || 120),
                nodes: Array.isArray(t.nodes) ? t.nodes : [],
                edges: Array.isArray(t.edges) ? t.edges : [],
            }));
    } catch {
        return [];
    }
}

function persistCanvasTemplates(list: CanvasNodeTemplate[]): void {
    try {
        localStorage.setItem(CANVAS_TEMPLATES_KEY, JSON.stringify(list));
    } catch {
        // localStorage 不可用时模板仅当前会话生效失败也不阻塞画布
    }
}

export interface CanvasUiSettings {
    textWidth: number;
    textHeight: number;
    fileWidth: number;
    fileHeight: number;
    defaultTextColor: string;
    defaultEdgeColor: string;
    inheritEdgeColor: boolean;
    defaultEdgeDirection: "uni" | "bi" | "none";
    cornerRadius: number;
    autoResizeMaxHeight: number;
    autoResizeSnapGrid: boolean;
    defaultEdgeFloating: boolean;
    pathfinderDiagonal: boolean;
    autoResizeByDefault: boolean;
    doubleClickNodeType: "text" | "file";
    slideTransitionMs: number;
    slidePadding: number;
    presentMaxZoom: number;
    minNodeSize: number;
    maxNodeWidth: number;
    disableFontSizeRelativeToZoom: boolean;
    hideGridWhenReadonly: boolean;
    disableZoom: boolean;
    disablePan: boolean;
    defaultTextShape: CanvasNodeShape;
    defaultTextBorder: "solid" | "dashed" | "dotted" | "invisible";
    defaultTextAlign: "left" | "center" | "right";
    defaultEdgeLineStyle: "solid" | "dashed" | "dotted" | "invisible";
    defaultEdgeShape: "auto" | "straight" | "step" | "astar";
    slideTransitionIntensity: number;
    alignNewNodesToGrid: boolean;
    autoFileNodeEdges: boolean;
    autoFileNodeEdgesKey: string;
    presentArrowKeys: boolean;
    presentPgUpPgDown: boolean;
    presentDirectionalNav: boolean;
    presentFullscreenEnabled: boolean;
    useUnclampedZoomWhilePresenting: boolean;
    combineCustomStylesInDropdown: boolean;
    pdfAnnotationFeatureEnabled: boolean;
    pdfPagesGap: number;
    pdfPageSizeFactor: number;
    pdfPageResolution: number;
    cloneNodeMargin: number;
    zoomToClonedNode: boolean;
    expandNodeStepSize: number;
    slideWidth: number;
    slideHeight: number;
    wrapInSlidePadding: number;
    enableSingleNodeLinks: boolean;
    allowFloatingEdgeCreation: boolean;
    newEdgeFromSideFloating: boolean;
    showSetStartNodeInPopup: boolean;
    enableSingleNodePopupReferenceCopy: boolean;
    variableBreakpointFeatureEnabled: boolean;
    edgeStylePathfinderPathRounded: boolean;
    defaultTextNodeStyleAttributes: Record<string, string>;
    defaultEdgeStyleAttributes: Record<string, string>;
    nativeFileSearchEnabled: boolean;
    edgeStyleUpdateWhileDragging: boolean;
    commandsFeatureEnabled: boolean;
    edgeSelectionEnabled: boolean;
    selectEdgeByDirection: boolean;
    zOrderingControlShowOneLayerShiftOptions: boolean;
}

const CANVAS_UI_SETTINGS_KEY = "syfe-canvas-ui-settings-v1";
const DEFAULT_CANVAS_UI_SETTINGS: CanvasUiSettings = {
    textWidth: 220,
    textHeight: 110,
    fileWidth: 260,
    fileHeight: 160,
    defaultTextColor: "",
    defaultEdgeColor: "",
    inheritEdgeColor: false,
    defaultEdgeDirection: "uni",
    cornerRadius: 14,
    autoResizeMaxHeight: -1,
    autoResizeSnapGrid: false,
    defaultEdgeFloating: false,
    pathfinderDiagonal: false,
    autoResizeByDefault: false,
    doubleClickNodeType: "text",
    slideTransitionMs: 360,
    slidePadding: 64,
    presentMaxZoom: 2.5,
    minNodeSize: 60,
    maxNodeWidth: -1,
    disableFontSizeRelativeToZoom: false,
    hideGridWhenReadonly: true,
    disableZoom: false,
    disablePan: false,
    defaultTextShape: "rectangle",
    defaultTextBorder: "solid",
    defaultTextAlign: "left",
    defaultEdgeLineStyle: "solid",
    defaultEdgeShape: "auto",
    slideTransitionIntensity: 1.25,
    alignNewNodesToGrid: true,
    autoFileNodeEdges: false,
    autoFileNodeEdgesKey: "canvas-edges",
    presentArrowKeys: true,
    presentPgUpPgDown: true,
    presentDirectionalNav: true,
    presentFullscreenEnabled: true,
    useUnclampedZoomWhilePresenting: false,
    combineCustomStylesInDropdown: false,
    pdfAnnotationFeatureEnabled: false,
    pdfPagesGap: 60,
    pdfPageSizeFactor: 1.5,
    pdfPageResolution: 1.5,
    cloneNodeMargin: 20,
    zoomToClonedNode: true,
    expandNodeStepSize: 20,
    slideWidth: 1200,
    slideHeight: 675,
    wrapInSlidePadding: 20,
    enableSingleNodeLinks: true,
    allowFloatingEdgeCreation: false,
    newEdgeFromSideFloating: false,
    showSetStartNodeInPopup: true,
    enableSingleNodePopupReferenceCopy: false,
    variableBreakpointFeatureEnabled: false,
    edgeStylePathfinderPathRounded: true,
    defaultTextNodeStyleAttributes: {},
    defaultEdgeStyleAttributes: {},
    nativeFileSearchEnabled: true,
    edgeStyleUpdateWhileDragging: true,
    commandsFeatureEnabled: true,
    edgeSelectionEnabled: true,
    selectEdgeByDirection: true,
    zOrderingControlShowOneLayerShiftOptions: true,
};

function sanitizeCanvasStyleDefaults(value: any): Record<string, string> {
    const out: Record<string, string> = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return out;
    for (const [rawKey, rawVal] of Object.entries(value)) {
        const key = String(rawKey || "").trim();
        if (!key || rawVal === null || rawVal === undefined || rawVal === "") continue;
        out[key] = String(rawVal);
    }
    return out;
}

function loadCanvasUiSettings(): CanvasUiSettings {
    try {
        const raw = JSON.parse(localStorage.getItem(CANVAS_UI_SETTINGS_KEY) || "null");
        if (!raw || typeof raw !== "object") return {...DEFAULT_CANVAS_UI_SETTINGS};
        const clampDim = (v: any, fallback: number) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.max(60, Math.min(2000, Math.round(n))) : fallback;
        };
        const color = (v: any, fallback: string) => COLOR_PRESETS.some((c) => c.id === v) ? String(v) : fallback;
        const dir = raw.defaultEdgeDirection === "bi" || raw.defaultEdgeDirection === "none" || raw.defaultEdgeDirection === "uni" ? raw.defaultEdgeDirection : DEFAULT_CANVAS_UI_SETTINGS.defaultEdgeDirection;
        const maxH = Number(raw.autoResizeMaxHeight);
        const nodeShapes: CanvasNodeShape[] = ["rectangle", "round", "pill", "ellipse", "circle", "diamond", "parallelogram", "hexagon", "predefined-process", "document", "database"];
        const textShape = nodeShapes.includes(raw.defaultTextShape) ? raw.defaultTextShape as CanvasNodeShape : DEFAULT_CANVAS_UI_SETTINGS.defaultTextShape;
        const textBorder = ["solid", "dashed", "dotted", "invisible"].includes(raw.defaultTextBorder) ? raw.defaultTextBorder : DEFAULT_CANVAS_UI_SETTINGS.defaultTextBorder;
        const textAlign = ["left", "center", "right"].includes(raw.defaultTextAlign) ? raw.defaultTextAlign : DEFAULT_CANVAS_UI_SETTINGS.defaultTextAlign;
        const edgeLine = ["solid", "dashed", "dotted", "invisible"].includes(raw.defaultEdgeLineStyle) ? raw.defaultEdgeLineStyle : DEFAULT_CANVAS_UI_SETTINGS.defaultEdgeLineStyle;
        const edgeShape = ["auto", "straight", "step", "astar"].includes(raw.defaultEdgeShape) ? raw.defaultEdgeShape : DEFAULT_CANVAS_UI_SETTINGS.defaultEdgeShape;
        const maxW = Number(raw.maxNodeWidth);
        return {
            textWidth: clampDim(raw.textWidth, DEFAULT_CANVAS_UI_SETTINGS.textWidth),
            textHeight: clampDim(raw.textHeight, DEFAULT_CANVAS_UI_SETTINGS.textHeight),
            fileWidth: clampDim(raw.fileWidth, DEFAULT_CANVAS_UI_SETTINGS.fileWidth),
            fileHeight: clampDim(raw.fileHeight, DEFAULT_CANVAS_UI_SETTINGS.fileHeight),
            defaultTextColor: color(raw.defaultTextColor, ""),
            defaultEdgeColor: color(raw.defaultEdgeColor, ""),
            inheritEdgeColor: !!raw.inheritEdgeColor,
            defaultEdgeDirection: dir,
            cornerRadius: Number.isFinite(Number(raw.cornerRadius)) ? Math.max(0, Math.min(40, Math.round(Number(raw.cornerRadius)))) : DEFAULT_CANVAS_UI_SETTINGS.cornerRadius,
            autoResizeMaxHeight: Number.isFinite(maxH) && maxH > 0 ? Math.max(48, Math.min(2000, Math.round(maxH))) : -1,
            autoResizeSnapGrid: !!raw.autoResizeSnapGrid,
            defaultEdgeFloating: !!raw.defaultEdgeFloating,
            pathfinderDiagonal: !!raw.pathfinderDiagonal,
            autoResizeByDefault: !!raw.autoResizeByDefault,
            doubleClickNodeType: raw.doubleClickNodeType === "file" ? "file" : "text",
            slideTransitionMs: Number.isFinite(Number(raw.slideTransitionMs)) ? Math.max(0, Math.min(2000, Math.round(Number(raw.slideTransitionMs)))) : DEFAULT_CANVAS_UI_SETTINGS.slideTransitionMs,
            slidePadding: Number.isFinite(Number(raw.slidePadding)) ? Math.max(0, Math.min(240, Math.round(Number(raw.slidePadding)))) : DEFAULT_CANVAS_UI_SETTINGS.slidePadding,
            presentMaxZoom: Number.isFinite(Number(raw.presentMaxZoom)) ? Math.max(0.5, Math.min(10, Number(raw.presentMaxZoom))) : DEFAULT_CANVAS_UI_SETTINGS.presentMaxZoom,
            minNodeSize: Number.isFinite(Number(raw.minNodeSize)) ? Math.max(40, Math.min(400, Math.round(Number(raw.minNodeSize)))) : DEFAULT_CANVAS_UI_SETTINGS.minNodeSize,
            maxNodeWidth: Number.isFinite(maxW) && maxW > 0 ? Math.max(60, Math.min(2000, Math.round(maxW))) : -1,
            disableFontSizeRelativeToZoom: !!raw.disableFontSizeRelativeToZoom,
            hideGridWhenReadonly: raw.hideGridWhenReadonly === undefined ? DEFAULT_CANVAS_UI_SETTINGS.hideGridWhenReadonly : !!raw.hideGridWhenReadonly,
            disableZoom: !!raw.disableZoom,
            disablePan: !!raw.disablePan,
            defaultTextShape: textShape,
            defaultTextBorder: textBorder as CanvasUiSettings["defaultTextBorder"],
            defaultTextAlign: textAlign as CanvasUiSettings["defaultTextAlign"],
            defaultEdgeLineStyle: edgeLine as CanvasUiSettings["defaultEdgeLineStyle"],
            defaultEdgeShape: edgeShape as CanvasUiSettings["defaultEdgeShape"],
            slideTransitionIntensity: Number.isFinite(Number(raw.slideTransitionIntensity)) ? Math.max(0.25, Math.min(3, Math.round(Number(raw.slideTransitionIntensity) * 100) / 100)) : DEFAULT_CANVAS_UI_SETTINGS.slideTransitionIntensity,
            alignNewNodesToGrid: raw.alignNewNodesToGrid === undefined ? DEFAULT_CANVAS_UI_SETTINGS.alignNewNodesToGrid : !!raw.alignNewNodesToGrid,
            autoFileNodeEdges: !!raw.autoFileNodeEdges,
            autoFileNodeEdgesKey: typeof raw.autoFileNodeEdgesKey === "string" && raw.autoFileNodeEdgesKey.trim() ? raw.autoFileNodeEdgesKey.trim().slice(0, 64) : DEFAULT_CANVAS_UI_SETTINGS.autoFileNodeEdgesKey,
            presentArrowKeys: raw.presentArrowKeys === undefined ? DEFAULT_CANVAS_UI_SETTINGS.presentArrowKeys : !!raw.presentArrowKeys,
            presentPgUpPgDown: raw.presentPgUpPgDown === undefined ? DEFAULT_CANVAS_UI_SETTINGS.presentPgUpPgDown : !!raw.presentPgUpPgDown,
            presentDirectionalNav: raw.presentDirectionalNav === undefined ? DEFAULT_CANVAS_UI_SETTINGS.presentDirectionalNav : !!raw.presentDirectionalNav,
            presentFullscreenEnabled: raw.presentFullscreenEnabled === undefined ? DEFAULT_CANVAS_UI_SETTINGS.presentFullscreenEnabled : !!raw.presentFullscreenEnabled,
            useUnclampedZoomWhilePresenting: !!raw.useUnclampedZoomWhilePresenting,
            combineCustomStylesInDropdown: !!raw.combineCustomStylesInDropdown,
            pdfAnnotationFeatureEnabled: !!raw.pdfAnnotationFeatureEnabled,
            pdfPagesGap: Number.isFinite(Number(raw.pdfPagesGap)) ? Math.max(0, Math.min(400, Math.round(Number(raw.pdfPagesGap)))) : DEFAULT_CANVAS_UI_SETTINGS.pdfPagesGap,
            pdfPageSizeFactor: Number.isFinite(Number(raw.pdfPageSizeFactor)) ? Math.max(0.25, Math.min(4, Math.round(Number(raw.pdfPageSizeFactor) * 100) / 100)) : DEFAULT_CANVAS_UI_SETTINGS.pdfPageSizeFactor,
            pdfPageResolution: Number.isFinite(Number(raw.pdfPageResolution)) ? Math.max(0.25, Math.min(4, Math.round(Number(raw.pdfPageResolution) * 100) / 100)) : DEFAULT_CANVAS_UI_SETTINGS.pdfPageResolution,
            cloneNodeMargin: Number.isFinite(Number(raw.cloneNodeMargin)) ? Math.max(0, Math.min(400, Math.round(Number(raw.cloneNodeMargin)))) : DEFAULT_CANVAS_UI_SETTINGS.cloneNodeMargin,
            zoomToClonedNode: raw.zoomToClonedNode === undefined ? DEFAULT_CANVAS_UI_SETTINGS.zoomToClonedNode : !!raw.zoomToClonedNode,
            expandNodeStepSize: Number.isFinite(Number(raw.expandNodeStepSize)) ? Math.max(1, Math.min(200, Math.round(Number(raw.expandNodeStepSize)))) : DEFAULT_CANVAS_UI_SETTINGS.expandNodeStepSize,
            slideWidth: Number.isFinite(Number(raw.slideWidth)) ? Math.max(320, Math.min(4000, Math.round(Number(raw.slideWidth)))) : DEFAULT_CANVAS_UI_SETTINGS.slideWidth,
            slideHeight: Number.isFinite(Number(raw.slideHeight)) ? Math.max(180, Math.min(4000, Math.round(Number(raw.slideHeight)))) : DEFAULT_CANVAS_UI_SETTINGS.slideHeight,
            wrapInSlidePadding: Number.isFinite(Number(raw.wrapInSlidePadding)) ? Math.max(0, Math.min(200, Math.round(Number(raw.wrapInSlidePadding)))) : DEFAULT_CANVAS_UI_SETTINGS.wrapInSlidePadding,
            enableSingleNodeLinks: raw.enableSingleNodeLinks === undefined ? DEFAULT_CANVAS_UI_SETTINGS.enableSingleNodeLinks : !!raw.enableSingleNodeLinks,
            allowFloatingEdgeCreation: !!raw.allowFloatingEdgeCreation,
            newEdgeFromSideFloating: !!raw.newEdgeFromSideFloating,
            showSetStartNodeInPopup: raw.showSetStartNodeInPopup === undefined ? DEFAULT_CANVAS_UI_SETTINGS.showSetStartNodeInPopup : !!raw.showSetStartNodeInPopup,
            enableSingleNodePopupReferenceCopy: !!raw.enableSingleNodePopupReferenceCopy,
            variableBreakpointFeatureEnabled: !!raw.variableBreakpointFeatureEnabled,
            edgeStylePathfinderPathRounded: raw.edgeStylePathfinderPathRounded === undefined ? DEFAULT_CANVAS_UI_SETTINGS.edgeStylePathfinderPathRounded : !!raw.edgeStylePathfinderPathRounded,
            defaultTextNodeStyleAttributes: sanitizeCanvasStyleDefaults(raw.defaultTextNodeStyleAttributes),
            defaultEdgeStyleAttributes: sanitizeCanvasStyleDefaults(raw.defaultEdgeStyleAttributes),
            nativeFileSearchEnabled: raw.nativeFileSearchEnabled === undefined ? DEFAULT_CANVAS_UI_SETTINGS.nativeFileSearchEnabled : !!raw.nativeFileSearchEnabled,
            edgeStyleUpdateWhileDragging: raw.edgeStyleUpdateWhileDragging === undefined ? DEFAULT_CANVAS_UI_SETTINGS.edgeStyleUpdateWhileDragging : !!raw.edgeStyleUpdateWhileDragging,
            commandsFeatureEnabled: raw.commandsFeatureEnabled === undefined ? DEFAULT_CANVAS_UI_SETTINGS.commandsFeatureEnabled : !!raw.commandsFeatureEnabled,
            edgeSelectionEnabled: raw.edgeSelectionEnabled === undefined ? DEFAULT_CANVAS_UI_SETTINGS.edgeSelectionEnabled : !!raw.edgeSelectionEnabled,
            selectEdgeByDirection: raw.selectEdgeByDirection === undefined ? DEFAULT_CANVAS_UI_SETTINGS.selectEdgeByDirection : !!raw.selectEdgeByDirection,
            zOrderingControlShowOneLayerShiftOptions: raw.zOrderingControlShowOneLayerShiftOptions === undefined ? DEFAULT_CANVAS_UI_SETTINGS.zOrderingControlShowOneLayerShiftOptions : !!raw.zOrderingControlShowOneLayerShiftOptions,
        };
    } catch {
        return {...DEFAULT_CANVAS_UI_SETTINGS};
    }
}

const CANVAS_UI_BASE_SETTINGS: CanvasUiSettings = {...DEFAULT_CANVAS_UI_SETTINGS};

function persistCanvasUiSettings(next: CanvasUiSettings): void {
    canvasUiSettings = {...next};
    try {
        localStorage.setItem(CANVAS_UI_SETTINGS_KEY, JSON.stringify(canvasUiSettings));
    } catch {
        // 仅当前会话生效
    }
}

const COLOR_PRESETS: {id: string; label: string; color: string}[] = [
    {id: "", label: "默认", color: ""},
    {id: "1", label: "红", color: "#fb464c"},
    {id: "2", label: "橙", color: "#e9973f"},
    {id: "3", label: "黄", color: "#e0ac00"},
    {id: "4", label: "绿", color: "#44cf6e"},
    {id: "5", label: "青", color: "#53dfdd"},
    {id: "6", label: "紫", color: "#a882ff"},
];

let canvasUiSettings: CanvasUiSettings = loadCanvasUiSettings();

export function getCanvasUiSettings(): CanvasUiSettings {
    return {...canvasUiSettings};
}

/** 供命令面板调用：向当前可见的 Canvas 页签派发动作（动作名对应工具栏 data-canvas-act）。 */
export function runActiveCanvasCommand(action: string): "ok" | "no-canvas" | "disabled" {
    if (!canvasUiSettings.commandsFeatureEnabled) return "disabled";
    const roots = Array.from(document.querySelectorAll<HTMLElement>(".syfe-canvas"))
        .filter((el) => el.isConnected && el.getClientRects().length > 0);
    const root = roots[roots.length - 1];
    if (!root) return "no-canvas";
    root.dispatchEvent(new CustomEvent("syfe:canvas-command", {detail: {action}}));
    return "ok";
}

function escapeHtml(value: string): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function nodeColor(color?: string): string {
    if (!color) return "";
    const preset = COLOR_PRESETS.find((c) => c.id === color);
    return preset ? preset.color : /^#|^rgb|^hsl/i.test(color) ? color : "";
}

function newId(prefix: string): string {
    return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function normalizeCanvas(raw: any): {data: CanvasData; root: any} {
    const root = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const nodes: CanvasNode[] = Array.isArray(root.nodes) ? root.nodes.filter((n: any) => n && typeof n === "object" && n.id).map((n: any) => {
        const sa = n.styleAttributes && typeof n.styleAttributes === "object" ? n.styleAttributes : {};
        const node: any = {
            ...n,
            id: String(n.id),
            type: String(n.type || "text"),
            x: Number.isFinite(Number(n.x)) ? Number(n.x) : 0,
            y: Number.isFinite(Number(n.y)) ? Number(n.y) : 0,
            width: Math.max(40, Number.isFinite(Number(n.width)) ? Number(n.width) : 220),
            height: Math.max(40, Number.isFinite(Number(n.height)) ? Number(n.height) : 120),
        };
        if (!node.textAlign && (sa.textAlign === "center" || sa.textAlign === "right")) node.textAlign = sa.textAlign;
        if (!node.shape && ["round", "pill", "ellipse", "circle", "diamond", "parallelogram", "hexagon", "predefined-process", "document", "database"].includes(sa.shape)) node.shape = sa.shape;
        if (!node.border && (sa.border === "dashed" || sa.border === "dotted" || sa.border === "invisible")) node.border = sa.border;
        return node;
    }) : [];
    const ids = new Set(nodes.map((n) => n.id));
    const edges: CanvasEdge[] = Array.isArray(root.edges) ? root.edges.filter((e: any) => e && typeof e === "object" && e.fromNode && e.toNode && ids.has(String(e.fromNode)) && ids.has(String(e.toNode))).map((e: any) => {
        const sa = e.styleAttributes && typeof e.styleAttributes === "object" ? e.styleAttributes : {};
        const edge: any = {
            ...e,
            id: String(e.id || newId("e")),
            fromNode: String(e.fromNode),
            toNode: String(e.toNode),
            toEnd: normalizeArrowStyle(e.toEnd !== undefined ? e.toEnd : sa.arrow, "arrow"),
        };
        if (!edge.lineStyle) {
            if (sa.path === "dotted") edge.lineStyle = "dotted";
            else if (sa.path === "short-dashed") edge.lineStyle = "short-dash";
            else if (sa.path === "long-dashed") edge.lineStyle = "long-dash";
            else if (sa.path === "invisible") edge.lineStyle = "invisible";
        }
        if (!edge.shape) {
            if (sa.pathfindingMethod === "direct") edge.shape = "straight";
            else if (sa.pathfindingMethod === "square") edge.shape = "step";
            else if (sa.pathfindingMethod === "a-star") edge.shape = "astar";
        }
        return edge;
    }) : [];
    return {data: {nodes, edges}, root: {...root, nodes, edges}};
}

/** 从 Markdown YAML frontmatter 中指定键提取 [[双链]] 目标（支持行内数组与多行列表）。 */
function parseFrontmatterLinkTargets(rawText: string, key: string): string[] {
    const text = String(rawText || "").replace(/^\uFEFF/, "");
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!m) return [];
    const lines = m[1].split(/\r?\n/);
    let collecting = false;
    const block: string[] = [];
    for (const line of lines) {
        if (/^\S/.test(line)) {
            if (collecting) break;
            const kv = line.match(/^([^\s:#][^:]*?)\s*:\s*(.*)$/);
            if (kv && kv[1].trim() === key) {
                collecting = true;
                block.push(kv[2] || "");
            }
        } else if (collecting) {
            block.push(line);
        }
    }
    if (!collecting) return [];
    const targets: string[] = [];
    const re = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(block.join("\n")))) {
        const target = match[1].trim();
        if (target) targets.push(target);
    }
    return Array.from(new Set(targets));
}

function canvasLinkTargetMatchesNode(target: string, file: string): boolean {
    const norm = (s: string) => s.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+/g, "/").trim().toLowerCase();
    const stripExt = (s: string) => s.replace(/\.(md|markdown|canvas)$/i, "");
    const t = norm(target);
    const f = norm(file);
    if (!t || !f) return false;
    const tNo = stripExt(t);
    const fNo = stripExt(f);
    if (fNo === tNo || fNo.endsWith("/" + tNo)) return true;
    if (!t.includes("/")) return basename(fNo) === basename(tNo);
    return false;
}

export interface CanvasCustomStyleOption {
    label: string;
    value: string | null;
    icon?: string;
}

export interface CanvasCustomStyleAttribute {
    key: string;
    label: string;
    icon?: string;
    nodeTypes?: string[];
    options: CanvasCustomStyleOption[];
}

function parseCustomStyleYamlScalar(raw: string): any {
    const v = raw.trim();
    if (!v) return "";
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
    if (v === "null" || v === "~") return null;
    if (v === "true") return true;
    if (v === "false") return false;
    if (v.startsWith("[") && v.endsWith("]")) {
        return v.slice(1, -1).split(",").map((s) => String(parseCustomStyleYamlScalar(s))).filter((s) => s !== "");
    }
    return v;
}

/** 解析 CSS 注释中使用的极简 YAML 配置（key/label/nodeTypes/options 列表）。 */
function parseCustomStyleYamlConfig(text: string): any {
    const root: any = {};
    let options: any[] | null = null;
    let currentOption: any = null;
    for (const rawLine of String(text || "").split(/\r?\n/)) {
        const line = rawLine.replace(/\t/g, "  ").replace(/\s+#.*$/, "");
        if (!line.trim() || line.trim().startsWith("#")) continue;
        const indent = (line.match(/^\s*/) || [""])[0].length;
        const content = line.trim();
        if (indent === 0 && !content.startsWith("-")) {
            const m = content.match(/^([^:]+):\s*(.*)$/);
            if (!m) continue;
            const k = m[1].trim();
            const v = m[2].trim();
            if (k === "options") {
                options = [];
                root.options = options;
                currentOption = null;
            } else {
                options = null;
                root[k] = parseCustomStyleYamlScalar(v);
            }
        } else if (options) {
            if (content.startsWith("-")) {
                currentOption = {};
                options.push(currentOption);
                const rest = content.slice(1).trim();
                if (rest) {
                    const m = rest.match(/^([^:]+):\s*(.*)$/);
                    if (m) currentOption[m[1].trim()] = parseCustomStyleYamlScalar(m[2].trim());
                }
            } else if (currentOption) {
                const m = content.match(/^([^:]+):\s*(.*)$/);
                if (m) currentOption[m[1].trim()] = parseCustomStyleYamlScalar(m[2].trim());
            }
        }
    }
    return root;
}

function normalizeCustomStyleAttribute(raw: any): CanvasCustomStyleAttribute | null {
    if (!raw || typeof raw !== "object") return null;
    const rawKey = String(raw.key || "").trim();
    if (!rawKey) return null;
    const key = rawKey.replace(/[-_]+([a-zA-Z0-9])/g, (_m, c) => String(c).toUpperCase()).replace(/[^a-zA-Z0-9]/g, "");
    if (!key) return null;
    const label = String(raw.label || rawKey);
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options: CanvasCustomStyleOption[] = [];
    for (let i = 0; i < rawOptions.length; i++) {
        const o = rawOptions[i];
        if (o && typeof o === "object") {
            const optLabel = String(o.label ?? o.value ?? `选项 ${i + 1}`);
            const value = o.value === undefined || o.value === null || o.value === "" ? null : String(o.value);
            options.push({label: optLabel, value, icon: o.icon ? String(o.icon) : undefined});
        } else if (o !== undefined && o !== null) {
            options.push({label: String(o), value: null});
        }
    }
    if (!options.length) return null;
    if (!options.some((o) => o.value === null)) options.unshift({label: "默认", value: null});
    const nodeTypes = Array.isArray(raw.nodeTypes)
        ? raw.nodeTypes.map((t: any) => String(t).trim()).filter(Boolean)
        : typeof raw.nodeTypes === "string"
            ? raw.nodeTypes.replace(/^\[|\]$/g, "").split(",").map((t: string) => t.trim()).filter(Boolean)
            : undefined;
    return {key, label, icon: raw.icon ? String(raw.icon) : undefined, nodeTypes: nodeTypes && nodeTypes.length ? nodeTypes : undefined, options};
}

/** 读取文档样式表中的高级画布自定义样式属性定义（与 Obsidian CSS 片段注释格式兼容）。 */
function getCustomCanvasStyleAttributes(kind: "node" | "edge"): CanvasCustomStyleAttribute[] {
    const trigger = kind === "node" ? "advanced-canvas-node-style" : "advanced-canvas-edge-style";
    const found = new Map<string, CanvasCustomStyleAttribute>();
    const re = new RegExp(`\\/\\*\\s*@${trigger}\\b([\\s\\S]*?)\\*\\/`, "g");
    try {
        for (let i = 0; i < document.styleSheets.length; i++) {
            const sheet = document.styleSheets[i];
            let text = "";
            try { text = String((sheet.ownerNode as any)?.textContent || ""); } catch { continue; }
            if (!text || !text.includes("@" + trigger)) continue;
            let m: RegExpExecArray | null;
            re.lastIndex = 0;
            while ((m = re.exec(text))) {
                const body = m[1].trim();
                let parsed: any;
                try { parsed = JSON.parse(body); } catch { parsed = parseCustomStyleYamlConfig(body); }
                const list = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" ? [parsed] : []);
                for (const item of list) {
                    const attr = normalizeCustomStyleAttribute(item);
                    if (attr) found.set(attr.key, attr);
                }
            }
        }
    } catch {
        // 无法读取的跨域样式表直接忽略
    }
    return Array.from(found.values());
}

function customStyleDataAttr(key: string): string {
    const kebab = String(key).replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
    return `data-style-${kebab}`;
}

function applyStyleAttributesToElement(el: Element, attrs: any): void {
    if (!attrs || typeof attrs !== "object") return;
    for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === "") continue;
        const attr = customStyleDataAttr(k);
        if (!/^data-style-[a-z0-9-]+$/.test(attr)) continue;
        el.setAttribute(attr, String(v));
    }
}

function openCanvasCustomStyleDialog(title: string, attrs: CanvasCustomStyleAttribute[], current: Record<string, any>): Promise<Record<string, string | null> | null> {
    return new Promise((resolve) => {
        const rows = attrs.map((attr) => {
            const cur = current[attr.key];
            const curVal = cur === undefined || cur === null || cur === "" ? "__default__" : String(cur);
            const options = attr.options.map((o) => {
                const val = o.value === null || o.value === "" ? "__default__" : o.value;
                return `<option value="${escapeHtml(val)}"${val === curVal ? " selected" : ""}>${escapeHtml(o.label)}</option>`;
            }).join("");
            return `<label class="syfe-canvas__export-row"><span>${escapeHtml(attr.label)}</span><select class="b3-select" data-role="custom-style-${escapeHtml(attr.key)}">${options}</select></label>`;
        }).join("");
        const dialog = new Dialog({
            title,
            content: `<div class="b3-dialog__content syfe-canvas__export-form">
                <div class="syfe-canvas__settings-note">自定义样式属性会写入节点/连线的 styleAttributes，并在元素上生成对应的 <code>data-style-*</code> 属性供 CSS 片段命中。</div>
                ${rows}
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="ok">应用</button>
            </div>`,
        });
        let done = false;
        const finish = (value: Record<string, string | null> | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(null));
        dialog.element.querySelector('[data-act="ok"]')?.addEventListener("click", () => {
            const values: Record<string, string | null> = {};
            for (const attr of attrs) {
                const sel = dialog.element.querySelector(`[data-role="custom-style-${attr.key}"]`) as HTMLSelectElement | null;
                const v = sel?.value || "__default__";
                values[attr.key] = v === "__default__" ? null : v;
            }
            finish(values);
        });
    });
}

export interface CanvasSlide {
    title: string;
    nodeIds: string[];
}

const sidePointOf = (n: CanvasNode, side: string) => {
    switch (side) {
        case "top": return {x: n.x + n.width / 2, y: n.y, dx: 0, dy: -1};
        case "bottom": return {x: n.x + n.width / 2, y: n.y + n.height, dx: 0, dy: 1};
        case "left": return {x: n.x, y: n.y + n.height / 2, dx: -1, dy: 0};
        default: return {x: n.x + n.width, y: n.y + n.height / 2, dx: 1, dy: 0};
    }
};

function staticNodeLabel(node: CanvasNode): string {
    if (node.type === "file") return basename(node.file || "文件");
    if (node.type === "link") return node.url || "链接";
    if (node.type === "group") return node.label || "分组";
    return (node.text || "文本").split("\n")[0].slice(0, 24) || "文本";
}

/** 非分组节点中心点是否落在分组矩形内（用于分组拖动、折叠与演示分页）。 */
function canvasNodeInsideGroup(group: CanvasNode, node: CanvasNode): boolean {
    if (group.id === node.id || node.type === "group") return false;
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    return cx >= group.x && cx <= group.x + group.width && cy >= group.y && cy <= group.y + group.height;
}

/** 从 Canvas 文件节点的 subpath（如 #page=2&pinned=true）提取 PDF 页码。 */
function pdfPageNumberFromSubpath(subpath?: string): number | null {
    const m = String(subpath || "").match(/(?:^|[#&?])page=(\d+)/i);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
}

function pdfSubpathPinned(subpath?: string): boolean {
    return /(?:^|[#&?])pinned=true(?:$|[&#])/i.test(String(subpath || ""));
}

function isPdfPagePreviewNode(node: CanvasNode): boolean {
    return node.type === "file" && /\.pdf$/i.test(node.file || "") && !!pdfPageNumberFromSubpath(node.subpath) && pdfSubpathPinned(node.subpath);
}

function pdfSubpathWithPinned(subpath: string | undefined, pinned: boolean): string | undefined {
    const raw = String(subpath || "").trim();
    if (!raw) return subpath;
    const hashIndex = raw.indexOf("#");
    const prefix = hashIndex >= 0 ? raw.slice(0, hashIndex) : "";
    const body = hashIndex >= 0 ? raw.slice(hashIndex + 1) : raw.replace(/^[?&]+/, "");
    const parts = body.split("&").filter(Boolean).filter((p) => !/^pinned=/i.test(p));
    if (pinned) parts.push("pinned=true");
    const joined = parts.join("&");
    if (!joined) return prefix || undefined;
    return hashIndex >= 0 ? `${prefix}#${joined}` : `#${joined}`;
}

const canvasPdfDocCache = new Map<string, Promise<any>>();

function loadCanvasPdfDoc(target: string): Promise<any> {
    let pending = canvasPdfDocCache.get(target);
    if (!pending) {
        pending = openPdf(target).then((r) => r.doc);
        pending.catch(() => {
            if (canvasPdfDocCache.get(target) === pending) canvasPdfDocCache.delete(target);
        });
        canvasPdfDocCache.set(target, pending);
    }
    return pending;
}

/** 折叠分组内部被隐藏的普通节点 id 集合（节点仍保留在 JSON 中，展开即恢复）。 */
export function hiddenCanvasNodeIds(data: CanvasData): Set<string> {
    const hidden = new Set<string>();
    for (const group of data.nodes) {
        if (group.type !== "group" || !group.collapsed) continue;
        if (Array.isArray(group.collapsedChildren)) {
            for (const id of group.collapsedChildren) hidden.add(String(id));
        } else {
            for (const node of data.nodes) {
                if (canvasNodeInsideGroup(group, node)) hidden.add(node.id);
            }
        }
    }
    return hidden;
}

/** 按文本节点宽度估算自动换行后的高度（单位 px，含内边距）。 */
export function estimateCanvasTextHeight(node: CanvasNode): number {
    const width = Math.max(80, Number(node.width) || 220);
    const unitsPerLine = Math.max(4, Math.floor((width - 28) / 7));
    let lines = 0;
    for (const raw of String(node.text || "").split("\n")) {
        let units = 0;
        for (const ch of Array.from(raw)) {
            units += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 2 : 1;
        }
        lines += Math.max(1, Math.ceil(units / unitsPerLine));
    }
    return Math.max(48, Math.min(1200, lines * 21 + 28));
}

function canvasAutoResizeHeight(node: CanvasNode): number {
    let h = estimateCanvasTextHeight(node);
    if (canvasUiSettings.autoResizeSnapGrid) h = Math.ceil(h / 24) * 24;
    const maxH = canvasUiSettings.autoResizeMaxHeight;
    if (maxH > 0) h = Math.min(h, maxH);
    return Math.max(40, h);
}

/** 演示模式分页：有分组时每个分组一页（含中心点在组内的节点），未分组的节点各占一页。 */
export function buildCanvasSlides(data: CanvasData): CanvasSlide[] {
    const hidden = hiddenCanvasNodeIds(data);
    const groups = data.nodes.filter((n) => n.type === "group").sort((a, b) => a.y - b.y || a.x - b.x);
    const regular = data.nodes.filter((n) => n.type !== "group" && !hidden.has(n.id));
    if (!groups.length) {
        return regular.length ? [{title: "画布", nodeIds: regular.map((n) => n.id)}] : [];
    }
    const used = new Set<string>();
    const slides: CanvasSlide[] = groups.map((g) => {
        const inside = regular.filter((n) => {
            const cx = n.x + n.width / 2;
            const cy = n.y + n.height / 2;
            return cx >= g.x && cx <= g.x + g.width && cy >= g.y && cy <= g.y + g.height;
        });
        for (const n of inside) used.add(n.id);
        return {title: g.label || "分组", nodeIds: [g.id, ...inside.map((n) => n.id)]};
    });
    for (const n of regular) {
        if (!used.has(n.id)) slides.push({title: staticNodeLabel(n), nodeIds: [n.id]});
    }
    return slides;
}

function bestFloatingSides(a: CanvasNode, b: CanvasNode): {from: string; to: string} {
    const acx = a.x + a.width / 2;
    const acy = a.y + a.height / 2;
    const bcx = b.x + b.width / 2;
    const bcy = b.y + b.height / 2;
    const dx = bcx - acx;
    const dy = bcy - acy;
    if (Math.abs(dx) >= Math.abs(dy)) {
        return dx >= 0 ? {from: "right", to: "left"} : {from: "left", to: "right"};
    }
    return dy >= 0 ? {from: "bottom", to: "top"} : {from: "top", to: "bottom"};
}

function stepGeometry(p1: {x: number; y: number; dx: number; dy: number}, p2: {x: number; y: number; dx: number; dy: number}): {d: string; mx: number; my: number} {
    if (p1.dx !== 0) {
        const midX = (p1.x + p2.x) / 2;
        return {
            d: `M ${p1.x} ${p1.y} L ${midX} ${p1.y} L ${midX} ${p2.y} L ${p2.x} ${p2.y}`,
            mx: midX,
            my: (p1.y + p2.y) / 2,
        };
    }
    const midY = (p1.y + p2.y) / 2;
    return {
        d: `M ${p1.x} ${p1.y} L ${p1.x} ${midY} L ${p2.x} ${midY} L ${p2.x} ${p2.y}`,
        mx: (p1.x + p2.x) / 2,
        my: midY,
    };
}

function simplifyRoute(points: Array<{x: number; y: number}>): Array<{x: number; y: number}> {
    const dedup: Array<{x: number; y: number}> = [];
    for (const p of points) {
        const prev = dedup[dedup.length - 1];
        if (prev && Math.abs(prev.x - p.x) < 0.5 && Math.abs(prev.y - p.y) < 0.5) continue;
        dedup.push(p);
    }
    const out: Array<{x: number; y: number}> = [];
    for (const p of dedup) {
        while (out.length >= 2) {
            const a = out[out.length - 2];
            const b = out[out.length - 1];
            const colX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - p.x) < 0.5;
            const colY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - p.y) < 0.5;
            if (colX || colY) out.pop();
            else break;
        }
        out.push(p);
    }
    return out;
}

function routeMidpoint(points: Array<{x: number; y: number}>): {x: number; y: number} {
    if (points.length < 2) return points[0] || {x: 0, y: 0};
    let total = 0;
    for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    let remain = total / 2;
    for (let i = 1; i < points.length; i++) {
        const len = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
        if (remain <= len && len > 0) {
            const t = remain / len;
            return {x: points[i - 1].x + (points[i].x - points[i - 1].x) * t, y: points[i - 1].y + (points[i].y - points[i - 1].y) * t};
        }
        remain -= len;
    }
    return points[points.length - 1];
}

/** 避障折线：以 24px 栅格做四方向 A*，绕开画布上其他节点（分组不阻挡），失败时回退普通折线。 */
function routeAStarGeometry(
    a: CanvasNode,
    b: CanvasNode,
    p1: {x: number; y: number; dx: number; dy: number},
    p2: {x: number; y: number; dx: number; dy: number},
    allNodes: CanvasNode[],
): {d: string; mx: number; my: number} | null {
    const GRID = 24;
    const others = allNodes.filter((n) => n.id !== a.id && n.id !== b.id && n.type !== "group");
    if (!others.length) return null;
    const stub = GRID;
    const s = {x: p1.x + p1.dx * stub, y: p1.y + p1.dy * stub};
    const e = {x: p2.x + p2.dx * stub, y: p2.y + p2.dy * stub};
    const baseMinX = Math.min(a.x, b.x, s.x, e.x) - GRID * 6;
    const baseMaxX = Math.max(a.x + a.width, b.x + b.width, s.x, e.x) + GRID * 6;
    const baseMinY = Math.min(a.y, b.y, s.y, e.y) - GRID * 6;
    const baseMaxY = Math.max(a.y + a.height, b.y + b.height, s.y, e.y) + GRID * 6;
    const relevant = others.filter((n) => n.x + n.width >= baseMinX && n.x <= baseMaxX && n.y + n.height >= baseMinY && n.y <= baseMaxY);
    if (!relevant.length) return null;
    let minX = baseMinX;
    let maxX = baseMaxX;
    let minY = baseMinY;
    let maxY = baseMaxY;
    for (const n of relevant) {
        minX = Math.min(minX, n.x - GRID * 2);
        maxX = Math.max(maxX, n.x + n.width + GRID * 2);
        minY = Math.min(minY, n.y - GRID * 2);
        maxY = Math.max(maxY, n.y + n.height + GRID * 2);
    }
    const cols = Math.ceil((maxX - minX) / GRID) + 1;
    const rows = Math.ceil((maxY - minY) / GRID) + 1;
    if (cols < 2 || rows < 2 || cols * rows > 120000) return null;
    const blocked = new Uint8Array(cols * rows);
    const margin = 6;
    for (const n of relevant) {
        const x0 = Math.max(0, Math.floor((n.x - margin - minX) / GRID));
        const x1 = Math.min(cols - 1, Math.ceil((n.x + n.width + margin - minX) / GRID));
        const y0 = Math.max(0, Math.floor((n.y - margin - minY) / GRID));
        const y1 = Math.min(rows - 1, Math.ceil((n.y + n.height + margin - minY) / GRID));
        for (let iy = y0; iy <= y1; iy++) {
            const wy = minY + iy * GRID;
            if (wy <= n.y - margin || wy >= n.y + n.height + margin) continue;
            for (let ix = x0; ix <= x1; ix++) {
                const wx = minX + ix * GRID;
                if (wx <= n.x - margin || wx >= n.x + n.width + margin) continue;
                blocked[iy * cols + ix] = 1;
            }
        }
    }
    const clampX = (v: number) => Math.max(0, Math.min(cols - 1, v));
    const clampY = (v: number) => Math.max(0, Math.min(rows - 1, v));
    const sx = clampX(Math.round((s.x - minX) / GRID));
    const sy = clampY(Math.round((s.y - minY) / GRID));
    const ex = clampX(Math.round((e.x - minX) / GRID));
    const ey = clampY(Math.round((e.y - minY) / GRID));
    const startIdx = sy * cols + sx;
    const endIdx = ey * cols + ex;
    blocked[startIdx] = 0;
    blocked[endIdx] = 0;
    const total = cols * rows;
    const gScore = new Float64Array(total).fill(Infinity);
    const fScore = new Float64Array(total).fill(Infinity);
    const came = new Int32Array(total).fill(-1);
    const closed = new Uint8Array(total);
    gScore[startIdx] = 0;
    fScore[startIdx] = Math.abs(sx - ex) + Math.abs(sy - ey);
    const heapIdx: number[] = [startIdx];
    const heapF: number[] = [fScore[startIdx]];
    const pushHeap = (idx: number, f: number) => {
        heapIdx.push(idx);
        heapF.push(f);
        let i = heapIdx.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (heapF[p] <= heapF[i]) break;
            [heapIdx[p], heapIdx[i]] = [heapIdx[i], heapIdx[p]];
            [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
            i = p;
        }
    };
    const popHeap = (): number => {
        const top = heapIdx[0];
        const lastIdx = heapIdx.pop() as number;
        const lastF = heapF.pop() as number;
        if (heapIdx.length) {
            heapIdx[0] = lastIdx;
            heapF[0] = lastF;
            let i = 0;
            for (;;) {
                const l = i * 2 + 1;
                const r = l + 1;
                let m = i;
                if (l < heapIdx.length && heapF[l] < heapF[m]) m = l;
                if (r < heapIdx.length && heapF[r] < heapF[m]) m = r;
                if (m === i) break;
                [heapIdx[m], heapIdx[i]] = [heapIdx[i], heapIdx[m]];
                [heapF[m], heapF[i]] = [heapF[i], heapF[m]];
                i = m;
            }
        }
        return top;
    };
    const allowDiag = canvasUiSettings.pathfinderDiagonal;
    const dirs = allowDiag
        ? [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
        : [[1, 0], [-1, 0], [0, 1], [0, -1]];
    let found = false;
    while (heapIdx.length) {
        const cur = popHeap();
        if (closed[cur]) continue;
        closed[cur] = 1;
        if (cur === endIdx) {
            found = true;
            break;
        }
        const cx = cur % cols;
        const cy = Math.floor(cur / cols);
        for (const [dx, dy] of dirs) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
            const ni = ny * cols + nx;
            if (closed[ni] || blocked[ni]) continue;
            const diagonal = dx !== 0 && dy !== 0;
            if (diagonal && (blocked[cy * cols + nx] || blocked[ny * cols + cx])) continue;
            const tentative = gScore[cur] + (diagonal ? 1.4142 : 1);
            if (tentative < gScore[ni]) {
                gScore[ni] = tentative;
                came[ni] = cur;
                const adx = Math.abs(nx - ex);
                const ady = Math.abs(ny - ey);
                const heuristic = allowDiag ? Math.max(adx, ady) + 0.4142 * Math.min(adx, ady) : adx + ady;
                const f = tentative + heuristic;
                fScore[ni] = f;
                pushHeap(ni, f);
            }
        }
    }
    if (!found) return null;
    const cells: number[] = [];
    let walk = endIdx;
    let guard = 0;
    while (walk !== -1 && guard++ < total) {
        cells.push(walk);
        if (walk === startIdx) break;
        walk = came[walk];
    }
    cells.reverse();
    const rawPoints: Array<{x: number; y: number}> = [{x: p1.x, y: p1.y}, s];
    for (const idx of cells) {
        rawPoints.push({x: minX + (idx % cols) * GRID, y: minY + Math.floor(idx / cols) * GRID});
    }
    rawPoints.push(e, {x: p2.x, y: p2.y});
    const points = simplifyRoute(rawPoints);
    if (points.length < 2) return null;
    const mid = routeMidpoint(points);
    return {d: `M ${points.map((p) => `${p.x} ${p.y}`).join(" L ")}`, mx: mid.x, my: mid.y};
}

function roundPolylinePath(points: Array<{x: number; y: number}>, radius: number): string {
    if (!points.length) return "";
    if (points.length < 3 || radius <= 0) return `M ${points.map((p) => `${p.x} ${p.y}`).join(" L ")}`;
    const clean: Array<{x: number; y: number}> = [points[0]];
    for (let i = 1; i < points.length; i++) {
        const prev = clean[clean.length - 1];
        if (Math.hypot(points[i].x - prev.x, points[i].y - prev.y) > 0.01) clean.push(points[i]);
    }
    if (clean.length < 3) return `M ${clean.map((p) => `${p.x} ${p.y}`).join(" L ")}`;
    let d = `M ${clean[0].x} ${clean[0].y}`;
    for (let i = 1; i < clean.length - 1; i++) {
        const prev = clean[i - 1];
        const cur = clean[i];
        const next = clean[i + 1];
        const l1 = Math.hypot(prev.x - cur.x, prev.y - cur.y);
        const l2 = Math.hypot(next.x - cur.x, next.y - cur.y);
        const r = Math.min(radius, l1 / 2, l2 / 2);
        const a = {x: cur.x + ((prev.x - cur.x) / l1) * r, y: cur.y + ((prev.y - cur.y) / l1) * r};
        const b = {x: cur.x + ((next.x - cur.x) / l2) * r, y: cur.y + ((next.y - cur.y) / l2) * r};
        d += ` L ${a.x} ${a.y} Q ${cur.x} ${cur.y} ${b.x} ${b.y}`;
    }
    const last = clean[clean.length - 1];
    return `${d} L ${last.x} ${last.y}`;
}

function roundPathD(d: string, radius = 14): string {
    const nums = (d.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    if (nums.length < 6 || nums.length % 2) return d;
    const pts: Array<{x: number; y: number}> = [];
    for (let i = 0; i < nums.length; i += 2) pts.push({x: nums[i], y: nums[i + 1]});
    return roundPolylinePath(pts, radius);
}

function edgeFloatingState(edge: CanvasEdge): {from: boolean; to: boolean} {
    return {from: edge.fromFloating ?? !!edge.floating, to: edge.toFloating ?? !!edge.floating};
}

function setEdgeFloatingState(edge: CanvasEdge, from: boolean, to: boolean): void {
    delete edge.floating;
    delete edge.fromFloating;
    delete edge.toFloating;
    if (from && to) edge.floating = true;
    else if (from) edge.fromFloating = true;
    else if (to) edge.toFloating = true;
}

function edgeGeometry(a: CanvasNode, b: CanvasNode, edge: CanvasEdge, obstacles?: CanvasNode[]): {d: string; mx: number; my: number} {
    const best = bestFloatingSides(a, b);
    const fromFloating = edge.fromFloating ?? !!edge.floating;
    const toFloating = edge.toFloating ?? !!edge.floating;
    const sides = {
        from: fromFloating ? best.from : (edge.fromSide || "right"),
        to: toFloating ? best.to : (edge.toSide || "left"),
    };
    const p1 = sidePointOf(a, sides.from);
    const p2 = sidePointOf(b, sides.to);
    const shape = edge.shape || "bezier";
    if (shape === "straight") {
        return {
            d: `M ${p1.x} ${p1.y} L ${p2.x} ${p2.y}`,
            mx: (p1.x + p2.x) / 2,
            my: (p1.y + p2.y) / 2,
        };
    }
    if (shape === "astar" && obstacles && obstacles.length) {
        const routed = routeAStarGeometry(a, b, p1, p2, obstacles);
        if (routed) return {...routed, d: canvasUiSettings.edgeStylePathfinderPathRounded ? roundPathD(routed.d, canvasUiSettings.cornerRadius) : routed.d};
    }
    if (shape === "step" || shape === "astar") {
        const stepped = stepGeometry(p1, p2);
        return {...stepped, d: roundPathD(stepped.d, canvasUiSettings.cornerRadius)};
    }
    const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const k = Math.max(40, Math.min(180, dist * 0.45));
    const c1x = p1.x + p1.dx * k;
    const c1y = p1.y + p1.dy * k;
    const c2x = p2.x + p2.dx * k;
    const c2y = p2.y + p2.dy * k;
    return {
        d: `M ${p1.x} ${p1.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}`,
        mx: (p1.x + p2.x + c1x + c2x) / 4,
        my: (p1.y + p2.y + c1y + c2y) / 4,
    };
}

function edgePathD(a: CanvasNode, b: CanvasNode, edge: CanvasEdge, obstacles?: CanvasNode[]): string {
    return edgeGeometry(a, b, edge, obstacles).d;
}

function edgeDashArray(edge: CanvasEdge): string {
    switch (edge.lineStyle) {
        case "dashed": return "8 6";
        case "dotted": return "2 6";
        case "long-dash": return "16 8";
        case "short-dash": return "4 4";
        default: return "";
    }
}

function arrowMarkerMarkup(id: string, style: DrawnArrowStyle, color: string): string {
    const colorAttr = xmlEsc(color);
    let shape = "";
    if (style === "triangle") {
        shape = `<path d="M 0 0 L 10 5 L 0 10 z" fill="${colorAttr}"/>`;
    } else if (style === "triangle-outline") {
        shape = `<path d="M 0.5 0.5 L 9.5 5 L 0.5 9.5 z" fill="none" stroke="${colorAttr}" stroke-width="1.5" stroke-linejoin="round"/>`;
    } else if (style === "thin" || style === "thin-triangle") {
        shape = `<path d="M 0 2 L 10 5 L 0 8 z" fill="${colorAttr}"/>`;
    } else if (style === "halved-triangle") {
        shape = `<path d="M 0 0 L 10 5 L 0 5 z" fill="${colorAttr}"/>`;
    } else if (style === "open") {
        shape = `<path d="M 1 1 L 9 5 L 1 9" fill="none" stroke="${colorAttr}" stroke-width="1.6" stroke-linejoin="round"/>`;
    } else if (style === "circle") {
        shape = `<circle cx="5" cy="5" r="3.4" fill="${colorAttr}"/>`;
    } else if (style === "circle-outline") {
        shape = `<circle cx="5" cy="5" r="3" fill="none" stroke="${colorAttr}" stroke-width="1.4"/>`;
    } else if (style === "diamond") {
        shape = `<polygon points="5,0 10,5 5,10 0,5" fill="${colorAttr}"/>`;
    } else if (style === "diamond-outline") {
        shape = `<polygon points="5,0.6 9.4,5 5,9.4 0.6,5" fill="none" stroke="${colorAttr}" stroke-width="1.4"/>`;
    } else if (style === "blunt") {
        shape = `<path d="M 8 1 L 8 9" stroke="${colorAttr}" stroke-width="2" stroke-linecap="square" fill="none"/>`;
    }
    return `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">${shape}</marker>`;
}

function xmlEsc(value: unknown): string {
    return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function wrapSvgTextLines(text: string, width: number, fontSize = 14): string[] {
    const maxUnits = Math.max(4, Math.floor((width - 28) / (fontSize * 0.58)));
    const lines: string[] = [];
    for (const raw of String(text || "").split("\n")) {
        let line = "";
        let units = 0;
        for (const ch of Array.from(raw)) {
            const u = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 2 : 1;
            if (line && units + u > maxUnits) {
                lines.push(line);
                line = "";
                units = 0;
            }
            line += ch;
            units += u;
        }
        lines.push(line);
    }
    return lines.length ? lines : [""];
}

export interface CanvasExportOptions {
    padding?: number;
    transparent?: boolean;
    background?: string;
    watermark?: string;
}

/** 把画布导出为独立 SVG（文本默认使用 foreignObject；rasterSafe 时改用原生 text 以便栅格化 PNG）。 */
export function buildCanvasSVG(data: CanvasData, rasterSafe = false, options: CanvasExportOptions = {}): string {
    const rawPad = Number(options.padding ?? 48);
    const pad = Number.isFinite(rawPad) ? Math.max(0, Math.min(400, rawPad)) : 48;
    const hidden = hiddenCanvasNodeIds(data);
    const visibleNodes = data.nodes.filter((n) => !hidden.has(n.id));
    const watermarkText = String(options.watermark || "").trim();
    if (!visibleNodes.length) {
        return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">${options.transparent ? "" : `<rect width="640" height="360" fill="${xmlEsc(options.background || "#ffffff")}"/>`}<text x="320" y="180" text-anchor="middle" fill="#8a8f98" font-family="sans-serif" font-size="16">空画布</text></svg>`;
    }
    const minX = Math.min(...visibleNodes.map((n) => n.x)) - pad;
    const minY = Math.min(...visibleNodes.map((n) => n.y)) - pad;
    const maxX = Math.max(...visibleNodes.map((n) => n.x + n.width)) + pad;
    const maxY = Math.max(...visibleNodes.map((n) => n.y + n.height)) + pad;
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const idMap = new Map(visibleNodes.map((n) => [n.id, n]));
    const markers: string[] = [];
    const edges: string[] = [];
    let markerSeq = 0;
    for (const edge of data.edges) {
        const a = idMap.get(edge.fromNode);
        const b = idMap.get(edge.toNode);
        if (!a || !b) continue;
        const stroke = nodeColor(edge.color) || "#8a8f98";
        const geom = edgeGeometry(a, b, edge, visibleNodes);
        const invisible = edge.lineStyle === "invisible";
        const dash = invisible ? "" : edgeDashArray(edge);
        let markerAttr = "";
        const startStyle = invisible ? "none" : arrowStyleOf(edge.fromEnd, "none");
        const endStyle = invisible ? "none" : arrowStyleOf(edge.toEnd, "triangle");
        const needStart = startStyle !== "none";
        const needEnd = endStyle !== "none";
        const markerIds = new Map<string, string>();
        const ensureMarker = (style: typeof startStyle) => {
            if (markerIds.has(style)) return markerIds.get(style)!;
            const mid = `syfe-canvas-export-arrow-${markerSeq++}`;
            markers.push(arrowMarkerMarkup(mid, style, stroke));
            markerIds.set(style, mid);
            return mid;
        };
        if (needStart) markerAttr += ` marker-start="url(#${ensureMarker(startStyle)})"`;
        if (needEnd) markerAttr += ` marker-end="url(#${ensureMarker(endStyle)})"`;
        const d = geom.d;
        const dashAttr = dash ? ` stroke-dasharray="${dash}"` : "";
        const opacityAttr = invisible ? ` stroke-opacity="0"` : "";
        edges.push(`<path d="${d}" fill="none" stroke="${xmlEsc(stroke)}" stroke-width="2"${dashAttr}${opacityAttr}${markerAttr}/>`);
        if (edge.label) {
            edges.push(`<text x="${geom.mx}" y="${geom.my - 6}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="${xmlEsc(stroke)}" stroke="#ffffff" stroke-width="3" paint-order="stroke">${xmlEsc(edge.label)}</text>`);
        }
    }
    const ordered = [...visibleNodes].sort((a, b) => (a.type === "group" ? 0 : 1) - (b.type === "group" ? 0 : 1));
    const nodes: string[] = [];
    for (const n of ordered) {
        const color = nodeColor(n.color);
        const border = (n as any).border as string | undefined;
        const borderDash = border === "dashed" ? ' stroke-dasharray="8 5"' : border === "dotted" ? ' stroke-dasharray="2 4"' : "";
        if (n.type === "group") {
            const stroke = color || "#9aa0a6";
            const fill = color || "#9aa0a6";
            const groupStroke = border === "invisible"
                ? ' stroke="none"'
                : ` stroke="${xmlEsc(stroke)}" stroke-width="1.5" stroke-dasharray="${border === "dotted" ? "2 4" : border === "dashed" ? "8 5" : "6 4"}"`;
            nodes.push(`<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="12" fill="${xmlEsc(fill)}" fill-opacity="0.10"${groupStroke}/>`);
            nodes.push(`<text x="${n.x + 14}" y="${n.y + 24}" font-family="sans-serif" font-size="14" font-weight="600" fill="${xmlEsc(stroke)}">${xmlEsc(n.label || "分组")}</text>`);
            continue;
        }
        const stroke = color || "#c9d1d9";
        const strokeAttrs = border === "invisible" ? ' stroke="none"' : ` stroke="${xmlEsc(stroke)}" stroke-width="1.5"${borderDash}`;
        const shape = n.shape || "rectangle";
        const cx = n.x + n.width / 2;
        const cy = n.y + n.height / 2;
        if (shape === "ellipse" || shape === "circle") {
            nodes.push(`<ellipse cx="${cx}" cy="${cy}" rx="${n.width / 2}" ry="${n.height / 2}" fill="#ffffff"${strokeAttrs}/>`);
        } else if (shape === "diamond") {
            nodes.push(`<polygon points="${cx},${n.y} ${n.x + n.width},${cy} ${cx},${n.y + n.height} ${n.x},${cy}" fill="#ffffff"${strokeAttrs}/>`);
        } else if (shape === "parallelogram") {
            const skew = Math.min(28, n.width * 0.14);
            nodes.push(`<polygon points="${n.x + skew},${n.y} ${n.x + n.width},${n.y} ${n.x + n.width - skew},${n.y + n.height} ${n.x},${n.y + n.height}" fill="#ffffff"${strokeAttrs}/>`);
        } else if (shape === "hexagon") {
            const cut = Math.min(30, n.width * 0.14);
            nodes.push(`<polygon points="${n.x + cut},${n.y} ${n.x + n.width - cut},${n.y} ${n.x + n.width},${cy} ${n.x + n.width - cut},${n.y + n.height} ${n.x + cut},${n.y + n.height} ${n.x},${cy}" fill="#ffffff"${strokeAttrs}/>`);
        } else if (shape === "document") {
            const x = n.x, y = n.y, w = n.width, h = n.height;
            nodes.push(`<polygon points="${x},${y} ${x + w},${y} ${x + w},${y + h * 0.86} ${x + w * 0.85},${y + h * 0.96} ${x + w * 0.7},${y + h * 0.86} ${x + w * 0.55},${y + h * 0.96} ${x + w * 0.4},${y + h * 0.86} ${x + w * 0.25},${y + h * 0.96} ${x + w * 0.1},${y + h * 0.86} ${x},${y + h * 0.94}" fill="#ffffff"${strokeAttrs}/>`);
        } else if (shape === "database") {
            const x = n.x, y = n.y, w = n.width, h = n.height, ry = Math.min(16, h * 0.16);
            nodes.push(`<path d="M ${x},${y + ry} A ${w / 2},${ry} 0 0 1 ${x + w},${y + ry} V ${y + h - ry} A ${w / 2},${ry} 0 0 1 ${x},${y + h - ry} Z" fill="#ffffff"${strokeAttrs}/>`);
            nodes.push(`<ellipse cx="${cx}" cy="${y + ry}" rx="${w / 2}" ry="${ry}" fill="none"${strokeAttrs}/>`);
        } else if (shape === "predefined-process") {
            nodes.push(`<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="4" fill="#ffffff"${strokeAttrs}/>`);
            if (border !== "invisible") {
                const lineStroke = xmlEsc(stroke);
                nodes.push(`<line x1="${n.x + 14}" y1="${n.y + 3}" x2="${n.x + 14}" y2="${n.y + n.height - 3}" stroke="${lineStroke}" stroke-width="1.5"/>`);
                nodes.push(`<line x1="${n.x + n.width - 14}" y1="${n.y + 3}" x2="${n.x + n.width - 14}" y2="${n.y + n.height - 3}" stroke="${lineStroke}" stroke-width="1.5"/>`);
            }
        } else {
            const rx = shape === "pill" ? n.height / 2 : shape === "round" ? 24 : 10;
            nodes.push(`<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="${rx}" fill="#ffffff"${strokeAttrs}/>`);
        }
        let body = "";
        if (n.type === "file") {
            body = `<div style="font-weight:600;margin-bottom:6px">${xmlEsc(basename(n.file || "未指定文件"))}</div><div style="font-size:12px;color:#6b7280">${xmlEsc(n.file || "")}</div>`;
        } else if (n.type === "link") {
            body = `<div style="font-weight:600;margin-bottom:6px;word-break:break-all">${xmlEsc(n.url || "链接")}</div><div style="font-size:12px;color:#6b7280">外部链接</div>`;
        } else {
            body = xmlEsc(n.text || "").replace(/\n/g, "<br/>");
        }
        if (rasterSafe) {
            let lines: {text: string; bold?: boolean; small?: boolean}[] = [];
            if (n.type === "file") {
                lines.push({text: basename(n.file || "未指定文件"), bold: true});
                if (n.file) lines.push(...wrapSvgTextLines(n.file, n.width, 12).map((t) => ({text: t, small: true})));
            } else if (n.type === "link") {
                lines.push({text: n.url || "链接", bold: true});
                lines.push({text: "外部链接", small: true});
            } else {
                lines = wrapSvgTextLines(n.text || "", n.width, 14).map((t) => ({text: t}));
            }
            const maxLines = Math.max(1, Math.floor((n.height - 24) / 21));
            const shown = lines.slice(0, maxLines);
            const align = (n as any).textAlign === "center" ? "middle" : (n as any).textAlign === "right" ? "end" : "start";
            const textX = align === "middle" ? n.x + n.width / 2 : align === "end" ? n.x + n.width - 14 : n.x + 14;
            const tspans = shown.map((ln, i) => `<tspan x="${textX}" y="${n.y + 24 + i * 21}" font-size="${ln.small ? 12 : 14}" font-weight="${ln.bold ? 600 : 400}" fill="${ln.small ? "#6b7280" : "#1f2328"}">${xmlEsc(ln.text)}</tspan>`).join("");
            nodes.push(`<text text-anchor="${align}" font-family="sans-serif">${tspans}</text>`);
            continue;
        }
        const alignStyle = (n as any).textAlign === "center" || (n as any).textAlign === "right" ? `text-align:${(n as any).textAlign};` : "";
        nodes.push(`<foreignObject x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}">
            <div xmlns="http://www.w3.org/1999/xhtml" style="box-sizing:border-box;width:100%;height:100%;padding:14px;overflow:hidden;font-family:sans-serif;font-size:14px;line-height:1.5;color:#1f2328;white-space:pre-wrap;word-break:break-word;${alignStyle}">${body}</div>
        </foreignObject>`);
    }
    const backdrop = options.transparent ? "" : `<rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="${xmlEsc(options.background || "#ffffff")}"/>`;
    const watermark = watermarkText
        ? `<text x="${maxX - 12}" y="${maxY - 12}" text-anchor="end" font-family="sans-serif" font-size="14" fill="#8a8f98" fill-opacity="0.7">${xmlEsc(watermarkText)}</text>`
        : "";
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${minX} ${minY} ${width} ${height}">
    <defs>${markers.join("")}</defs>
    ${backdrop}
    <g>${edges.join("")}</g>
    <g>${nodes.join("")}</g>
    ${watermark}
</svg>`;
}

function downloadCanvasText(filename: string, content: string, mime: string): void {
    const blob = new Blob([content], {type: mime});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function pickCanvasFile(baseDir: string): Promise<string | null> {
    return new Promise((resolve) => {
        const dialog = new Dialog({
            title: "添加文件节点",
            content: `<div class="b3-dialog__content">
                <input class="b3-text-field fn__block" data-role="canvas-file-search" placeholder="搜索当前目录及子目录中的文件…" />
                <div class="syfe-canvas__filepick-list" data-role="canvas-file-list"><div class="syfe-canvas__filepick-empty">正在扫描文件…</div></div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
            </div>`,
        });
        const input = dialog.element.querySelector('[data-role="canvas-file-search"]') as HTMLInputElement;
        const listEl = dialog.element.querySelector('[data-role="canvas-file-list"]') as HTMLElement;
        let done = false;
        let files: {name: string; rel: string}[] = [];
        const finish = (value: string | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        const render = () => {
            const query = input.value.trim().toLowerCase();
            const matched = files.filter((f) => !query || f.rel.toLowerCase().includes(query)).slice(0, 200);
            if (!matched.length) {
                listEl.innerHTML = `<div class="syfe-canvas__filepick-empty">${files.length ? "没有匹配的文件" : "当前目录下没有可用文件"}</div>`;
                return;
            }
            listEl.innerHTML = "";
            for (const f of matched) {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "syfe-canvas__filepick-item";
                btn.dataset.file = `./${f.rel}`;
                const dirPart = f.rel.includes("/") ? f.rel.slice(0, f.rel.lastIndexOf("/") + 1) : "";
                btn.innerHTML = `<span class="syfe-canvas__filepick-name">${escapeHtml(f.name)}</span>${dirPart ? `<span class="syfe-canvas__filepick-rel">${escapeHtml(dirPart)}</span>` : ""}`;
                btn.addEventListener("click", () => finish(btn.dataset.file || null));
                listEl.appendChild(btn);
            }
        };
        const scan = async () => {
            const out: {name: string; rel: string}[] = [];
            const walk = async (dirPath: string, relDir: string, depth: number): Promise<void> => {
                if (depth > 5 || out.length >= 800) return;
                let entries: any[] = [];
                try { entries = await readDir(dirPath); } catch { return; }
                entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
                for (const entry of entries) {
                    if (out.length >= 800) break;
                    const name = String(entry.name || "");
                    if (!name || name.startsWith(".")) continue;
                    const rel = relDir ? `${relDir}/${name}` : name;
                    if (entry.isDir) {
                        await walk(joinPath(dirPath, name), rel, depth + 1);
                    } else {
                        out.push({name, rel});
                    }
                }
            };
            await walk(baseDir, "", 0);
            files = out;
            render();
        };
        input.addEventListener("input", render);
        input.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") { ev.preventDefault(); finish(null); }
            else if (ev.key === "Enter") {
                ev.preventDefault();
                const first = listEl.querySelector(".syfe-canvas__filepick-item") as HTMLElement | null;
                if (first) finish(first.dataset.file || null);
            }
        });
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(null));
        window.setTimeout(() => { input.focus(); void scan(); }, 0);
    });
}

async function exportSvgAsPng(svgText: string, filename: string, scale = 2): Promise<void> {
    const svgBlob = new Blob([svgText], {type: "image/svg+xml;charset=utf-8"});
    const url = URL.createObjectURL(svgBlob);
    let img: HTMLImageElement;
    try {
        img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => reject(new Error("无法渲染 SVG 图像"));
            image.src = url;
        });
    } finally {
        URL.revokeObjectURL(url);
    }
    const width = Math.max(1, Math.round(img.naturalWidth || img.width || 800));
    const height = Math.max(1, Math.round(img.naturalHeight || img.height || 600));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布");
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG 编码失败")), "image/png");
    });
    const pngUrl = URL.createObjectURL(pngBlob);
    const a = document.createElement("a");
    a.href = pngUrl;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(pngUrl), 5000);
}

export function resolveCanvasFilePath(canvasPath: string, file: string): string {
    const raw = String(file || "").trim();
    if (!raw) return "";
    let target = raw;
    if (!/^[A-Za-z]:[\\/]/.test(raw) && !raw.startsWith("/")) {
        target = joinPath(dirname(canvasPath), raw);
    }
    return target.replace(/\\/g, "/").replace(/\/\.\//g, "/").replace(/\/+/g, "/");
}

const canvasPortalCache = new Map<string, {at: number; data: CanvasData | null}>();

export function invalidateCanvasPortalCache(target?: string): void {
    if (target) canvasPortalCache.delete(resolveCanvasFilePath("", target));
    else canvasPortalCache.clear();
}

async function loadCanvasPortalData(target: string): Promise<CanvasData | null> {
    const cached = canvasPortalCache.get(target);
    if (cached && Date.now() - cached.at < 4000) return cached.data;
    let data: CanvasData | null = null;
    try {
        const raw = await readTextFile(target);
        if (!/^\s*\{\s*"code"\s*:\s*404/.test(raw)) {
            const parsed = JSON.parse(raw);
            data = normalizeCanvas(parsed).data;
        }
    } catch {
        data = null;
    }
    canvasPortalCache.set(target, {at: Date.now(), data});
    return data;
}

export interface CanvasExportConfig {
    format: "png" | "svg";
    scale: number;
    padding: number;
    transparent: boolean;
    watermark: string;
}

function openCanvasSettingsDialog(current: CanvasUiSettings): Promise<CanvasUiSettings | null> {
    return new Promise((resolve) => {
        const colorOptions = (selected: string) => COLOR_PRESETS.map((c) => `<option value="${c.id}"${c.id === selected ? " selected" : ""}>${escapeHtml(c.label)}${c.color ? `（${c.color}）` : ""}</option>`).join("");
        const defaultStyleRows = (() => {
            const rows: string[] = [];
            const addRows = (kind: "node" | "edge", defaults: Record<string, string>) => {
                for (const attr of getCustomCanvasStyleAttributes(kind)) {
                    const cur = String(defaults?.[attr.key] ?? "");
                    const options = attr.options.map((o) => `<option value="${escapeHtml(o.value ?? "")}"${cur === (o.value ?? "") ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("");
                    rows.push(`<label class="syfe-canvas__export-row"><span>${kind === "node" ? "新文本默认样式" : "新连线默认样式"} · ${escapeHtml(attr.label)}</span><select class="b3-select" data-role="canvas-set-default-${kind}-style" data-style-key="${escapeHtml(attr.key)}">${options}</select></label>`);
                }
            };
            addRows("node", current.defaultTextNodeStyleAttributes || {});
            addRows("edge", current.defaultEdgeStyleAttributes || {});
            return rows.join("");
        })();
        const dialog = new Dialog({
            title: "画布设置",
            content: `<div class="b3-dialog__content syfe-canvas__export-form syfe-canvas__settings-form">
                <div class="syfe-canvas__settings-grid">
                    <label class="syfe-canvas__export-row"><span>文本节点宽度（px）</span><input class="b3-text-field" type="number" min="60" max="2000" step="10" value="${current.textWidth}" data-role="canvas-set-text-w" /></label>
                    <label class="syfe-canvas__export-row"><span>文本节点高度（px）</span><input class="b3-text-field" type="number" min="40" max="2000" step="10" value="${current.textHeight}" data-role="canvas-set-text-h" /></label>
                    <label class="syfe-canvas__export-row"><span>文件节点宽度（px）</span><input class="b3-text-field" type="number" min="60" max="2000" step="10" value="${current.fileWidth}" data-role="canvas-set-file-w" /></label>
                    <label class="syfe-canvas__export-row"><span>文件节点高度（px）</span><input class="b3-text-field" type="number" min="40" max="2000" step="10" value="${current.fileHeight}" data-role="canvas-set-file-h" /></label>
                    <label class="syfe-canvas__export-row"><span>新建文本节点默认颜色</span><select class="b3-select" data-role="canvas-set-text-color">${colorOptions(current.defaultTextColor)}</select></label>
                    <label class="syfe-canvas__export-row"><span>新建连线默认颜色</span><select class="b3-select" data-role="canvas-set-edge-color">${colorOptions(current.defaultEdgeColor)}</select></label>
                    <label class="syfe-canvas__export-row"><span>新建连线方向</span>
                        <select class="b3-select" data-role="canvas-set-edge-dir">
                            <option value="uni"${current.defaultEdgeDirection === "uni" ? " selected" : ""}>单向（终点箭头）</option>
                            <option value="bi"${current.defaultEdgeDirection === "bi" ? " selected" : ""}>双向箭头</option>
                            <option value="none"${current.defaultEdgeDirection === "none" ? " selected" : ""}>无箭头</option>
                        </select>
                    </label>
                    <label class="syfe-canvas__export-row"><span>折线圆角半径（px，0 为直角）</span><input class="b3-text-field" type="number" min="0" max="40" step="1" value="${current.cornerRadius}" data-role="canvas-set-radius" /></label>
                    <label class="syfe-canvas__export-row"><span>文本自动适应最大高度（-1 不限）</span><input class="b3-text-field" type="number" min="-1" max="2000" step="10" value="${current.autoResizeMaxHeight}" data-role="canvas-set-max-h" /></label>
                    <label class="syfe-canvas__export-row"><span>双击空白新建节点类型</span>
                        <select class="b3-select" data-role="canvas-set-dbl-type">
                            <option value="text"${current.doubleClickNodeType === "text" ? " selected" : ""}>文本节点</option>
                            <option value="file"${current.doubleClickNodeType === "file" ? " selected" : ""}>文件节点（打开文件选择器）</option>
                        </select>
                    </label>
                    <label class="syfe-canvas__export-row"><span>演示翻页过渡时长（ms，0 关闭）</span><input class="b3-text-field" type="number" min="0" max="2000" step="40" value="${current.slideTransitionMs}" data-role="canvas-set-slide-ms" /></label>
                    <label class="syfe-canvas__export-row"><span>演示每页留白（px）</span><input class="b3-text-field" type="number" min="0" max="240" step="8" value="${current.slidePadding}" data-role="canvas-set-slide-pad" /></label>
                    <label class="syfe-canvas__export-row"><span>演示最大缩放倍率（0.5–10）</span><input class="b3-text-field" type="number" min="0.5" max="10" step="0.1" value="${current.presentMaxZoom}" data-role="canvas-set-present-zoom" /></label>
                    <label class="syfe-canvas__export-row"><span>演示翻页过渡强度（0.25–3）</span><input class="b3-text-field" type="number" min="0.25" max="3" step="0.05" value="${current.slideTransitionIntensity}" data-role="canvas-set-slide-intensity" /></label>
                    <label class="syfe-canvas__export-row"><span>最小节点尺寸（px，40–400）</span><input class="b3-text-field" type="number" min="40" max="400" step="2" value="${current.minNodeSize}" data-role="canvas-set-min-size" /></label>
                    <label class="syfe-canvas__export-row"><span>最大节点宽度（px，-1 不限）</span><input class="b3-text-field" type="number" min="-1" max="2000" step="10" value="${current.maxNodeWidth}" data-role="canvas-set-max-w" /></label>
                    <label class="syfe-canvas__export-row"><span>文件节点自动连线 frontmatter 键名</span><input class="b3-text-field" type="text" maxlength="64" value="${escapeHtml(current.autoFileNodeEdgesKey)}" data-role="canvas-set-auto-key" /></label>
                    <label class="syfe-canvas__export-row"><span>新建文本节点默认形状</span>
                        <select class="b3-select" data-role="canvas-set-text-shape">
                            <option value="rectangle"${current.defaultTextShape === "rectangle" ? " selected" : ""}>圆角矩形</option>
                            <option value="round"${current.defaultTextShape === "round" ? " selected" : ""}>大圆角</option>
                            <option value="pill"${current.defaultTextShape === "pill" ? " selected" : ""}>胶囊</option>
                            <option value="ellipse"${current.defaultTextShape === "ellipse" ? " selected" : ""}>椭圆</option>
                            <option value="circle"${current.defaultTextShape === "circle" ? " selected" : ""}>圆形</option>
                            <option value="diamond"${current.defaultTextShape === "diamond" ? " selected" : ""}>菱形</option>
                            <option value="parallelogram"${current.defaultTextShape === "parallelogram" ? " selected" : ""}>平行四边形</option>
                            <option value="hexagon"${current.defaultTextShape === "hexagon" ? " selected" : ""}>六边形</option>
                            <option value="predefined-process"${current.defaultTextShape === "predefined-process" ? " selected" : ""}>预定义流程</option>
                            <option value="document"${current.defaultTextShape === "document" ? " selected" : ""}>文档</option>
                            <option value="database"${current.defaultTextShape === "database" ? " selected" : ""}>数据库</option>
                        </select>
                    </label>
                    <label class="syfe-canvas__export-row"><span>新建文本节点默认边框</span>
                        <select class="b3-select" data-role="canvas-set-text-border">
                            <option value="solid"${current.defaultTextBorder === "solid" ? " selected" : ""}>实线</option>
                            <option value="dashed"${current.defaultTextBorder === "dashed" ? " selected" : ""}>虚线</option>
                            <option value="dotted"${current.defaultTextBorder === "dotted" ? " selected" : ""}>点线</option>
                            <option value="invisible"${current.defaultTextBorder === "invisible" ? " selected" : ""}>隐藏</option>
                        </select>
                    </label>
                    <label class="syfe-canvas__export-row"><span>新建文本节点默认对齐</span>
                        <select class="b3-select" data-role="canvas-set-text-align">
                            <option value="left"${current.defaultTextAlign === "left" ? " selected" : ""}>左对齐</option>
                            <option value="center"${current.defaultTextAlign === "center" ? " selected" : ""}>居中</option>
                            <option value="right"${current.defaultTextAlign === "right" ? " selected" : ""}>右对齐</option>
                        </select>
                    </label>
                    <label class="syfe-canvas__export-row"><span>新建连线默认线型</span>
                        <select class="b3-select" data-role="canvas-set-edge-line">
                            <option value="solid"${current.defaultEdgeLineStyle === "solid" ? " selected" : ""}>实线</option>
                            <option value="dashed"${current.defaultEdgeLineStyle === "dashed" ? " selected" : ""}>虚线</option>
                            <option value="dotted"${current.defaultEdgeLineStyle === "dotted" ? " selected" : ""}>点线</option>
                            <option value="invisible"${current.defaultEdgeLineStyle === "invisible" ? " selected" : ""}>隐藏</option>
                        </select>
                    </label>
                    <label class="syfe-canvas__export-row"><span>新建连线默认路径</span>
                        <select class="b3-select" data-role="canvas-set-edge-shape">
                            <option value="auto"${current.defaultEdgeShape === "auto" ? " selected" : ""}>自动（贝塞尔 / 智能）</option>
                            <option value="straight"${current.defaultEdgeShape === "straight" ? " selected" : ""}>直线</option>
                            <option value="step"${current.defaultEdgeShape === "step" ? " selected" : ""}>阶梯折线</option>
                            <option value="astar"${current.defaultEdgeShape === "astar" ? " selected" : ""}>A* 避障折线</option>
                        </select>
                    </label>
                    <label class="syfe-canvas__export-row"><span>PDF 整份页面节点间距 (px)</span>
                        <input class="b3-text-field" type="number" min="0" max="400" step="1" data-role="canvas-set-pdf-gap" value="${current.pdfPagesGap}" />
                    </label>
                    <label class="syfe-canvas__export-row"><span>PDF 页面节点显示倍率</span>
                        <input class="b3-text-field" type="number" min="0.25" max="4" step="0.05" data-role="canvas-set-pdf-size" value="${current.pdfPageSizeFactor}" />
                    </label>
                    <label class="syfe-canvas__export-row"><span>PDF 页面预览渲染倍率</span>
                        <input class="b3-text-field" type="number" min="0.25" max="4" step="0.05" data-role="canvas-set-pdf-res" value="${current.pdfPageResolution}" />
                    </label>
                    ${defaultStyleRows}
                    <label class="syfe-canvas__export-row"><span>克隆节点间距 (px)</span>
                        <input class="b3-text-field" type="number" min="0" max="400" step="1" data-role="canvas-set-clone-margin" value="${current.cloneNodeMargin}" />
                    </label>
                    <label class="syfe-canvas__export-row"><span>扩展 / 收窄节点步长 (px)</span>
                        <input class="b3-text-field" type="number" min="1" max="200" step="1" data-role="canvas-set-expand-step" value="${current.expandNodeStepSize}" />
                    </label>
                    <label class="syfe-canvas__export-row"><span>默认幻灯片宽度 (px)</span>
                        <input class="b3-text-field" type="number" min="320" max="4000" step="1" data-role="canvas-set-slide-w" value="${current.slideWidth}" />
                    </label>
                    <label class="syfe-canvas__export-row"><span>默认幻灯片高度 (px)</span>
                        <input class="b3-text-field" type="number" min="180" max="4000" step="1" data-role="canvas-set-slide-h" value="${current.slideHeight}" />
                    </label>
                    <label class="syfe-canvas__export-row"><span>封装幻灯片留白 (px)</span>
                        <input class="b3-text-field" type="number" min="0" max="200" step="1" data-role="canvas-set-slide-pad-wrap" value="${current.wrapInSlidePadding}" />
                    </label>
                </div>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-inherit"${current.inheritEdgeColor ? " checked" : ""} /><span>新连线继承起点节点颜色（优先于默认连线颜色）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-snap"${current.autoResizeSnapGrid ? " checked" : ""} /><span>自动适应文本高度时吸附 24px 网格</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-float"${current.defaultEdgeFloating ? " checked" : ""} /><span>新连线使用自动连接侧（浮动连线，拖动节点时自动选边）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-diag"${current.pathfinderDiagonal ? " checked" : ""} /><span>A* 避障折线允许对角线穿行（不跨越障碍拐角）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-autodef"${current.autoResizeByDefault ? " checked" : ""} /><span>新建文本节点默认开启自动适应高度</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-fixed-font"${current.disableFontSizeRelativeToZoom ? " checked" : ""} /><span>缩放时固定节点字号（文字不随画布缩放变大变小，始终保持屏幕字号）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-hide-grid"${current.hideGridWhenReadonly ? " checked" : ""} /><span>只读模式下隐藏背景网格</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-disable-zoom"${current.disableZoom ? " checked" : ""} /><span>默认锁定缩放（工具栏「锁缩放」可切换并持久化）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-disable-pan"${current.disablePan ? " checked" : ""} /><span>默认锁定平移（工具栏「锁平移」可切换并持久化）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-align-new"${current.alignNewNodesToGrid ? " checked" : ""} /><span>新建节点位置自动对齐 24px 网格（拖动吸附关闭时也生效）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-auto-edges"${current.autoFileNodeEdges ? " checked" : ""} /><span>打开画布时根据文件节点 frontmatter 自动建立文件节点连线</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-pres-arrows"${current.presentArrowKeys ? " checked" : ""} /><span>演示支持方向键翻页</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-pres-pg"${current.presentPgUpPgDown ? " checked" : ""} /><span>演示支持 PageUp / PageDown 翻页</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-pres-dir"${current.presentDirectionalNav ? " checked" : ""} /><span>演示方向键按空间方向跳转最近一页（关闭则按顺序上一页/下一页）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-pres-fs"${current.presentFullscreenEnabled ? " checked" : ""} /><span>演示允许切换全屏（F 键与全屏按钮）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-pres-unclamped"${current.useUnclampedZoomWhilePresenting ? " checked" : ""} /><span>演示时不受最大缩放倍率限制（忽略上方演示最大缩放倍率）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-combine-styles"${current.combineCustomStylesInDropdown ? " checked" : ""} /><span>自定义样式合并为单一入口（关闭时右键菜单按属性逐项循环切换）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-pdf-enable"${current.pdfAnnotationFeatureEnabled ? " checked" : ""} /><span>启用 PDF 页面固定与整份 PDF 页面导入画布（PDF 文件节点右键菜单）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-zoom-clone"${current.zoomToClonedNode ? " checked" : ""} /><span>克隆节点后自动居中定位到新节点</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-single-link"${current.enableSingleNodeLinks ? " checked" : ""} /><span>启用单节点深链（复制节点双链并用 [[画布#节点ID]] 定位节点）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-edge-from-floating"${current.newEdgeFromSideFloating ? " checked" : ""} /><span>新建连线起点自动选择连接侧（连接模式创建时起点浮动）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-edge-to-floating"${current.allowFloatingEdgeCreation ? " checked" : ""} /><span>新建连线终点自动选择连接侧（连接模式点击目标时终点浮动）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-show-start-node"${current.showSetStartNodeInPopup ? " checked" : ""} /><span>节点右键菜单显示「设为演示起始页」</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-copy-embed-ref"${current.enableSingleNodePopupReferenceCopy ? " checked" : ""} /><span>节点右键菜单显示「复制节点嵌入引用」（![[画布#节点ID]]）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-var-breakpoint"${current.variableBreakpointFeatureEnabled ? " checked" : ""} /><span>启用 CSS 变量缩放断点（节点设置 --variable-breakpoint 后低于该缩放隐藏内容）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-path-rounded"${current.edgeStylePathfinderPathRounded ? " checked" : ""} /><span>A* 避障折线路径使用圆角</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-native-search"${current.nativeFileSearchEnabled ? " checked" : ""} /><span>点击「+ 文件」使用内置文件搜索对话框（关闭后手动输入路径）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-edge-live"${current.edgeStyleUpdateWhileDragging ? " checked" : ""} /><span>拖动节点 / 缩放调整时实时重算连线路径</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-edge-select"${current.edgeSelectionEnabled ? " checked" : ""} /><span>允许点击选中连线（关闭后只能通过节点右键选择连线）</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-edge-direction"${current.selectEdgeByDirection ? " checked" : ""} /><span>节点右键按入边 / 出边方向选择连线</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-zorder-shift"${current.zOrderingControlShowOneLayerShiftOptions ? " checked" : ""} /><span>叠放菜单显示「上移一层 / 下移一层」选项</span></label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="canvas-set-commands"${current.commandsFeatureEnabled ? " checked" : ""} /><span>在命令面板显示画布操作命令（新建节点 / 只读 / 演示 / 导出等）</span></label>
                <div class="syfe-canvas__settings-note">PDF 文件节点带有 <code>#page=N&pinned=true</code> 子路径时，会在画布节点内渲染该页 PDF 预览；右键 PDF 文件节点可一键导入整份 PDF 的每一页为可批注页面节点（按上方向距与倍率竖向排列）。</div>
                <div class="syfe-canvas__settings-note">自定义节点/连线样式属性通过 CSS 片段注释定义：<code>/* @advanced-canvas-node-style ... */</code> 或 <code>/* @advanced-canvas-edge-style ... */</code>（支持 YAML 或 JSON 配置，选项值会写入 styleAttributes 并映射为 data-style-* 属性）。</div>
                <div class="syfe-canvas__settings-note">设置保存在本机。新建默认样式与尺寸限制仅影响之后创建/调整的节点与连线；固定字号、只读隐藏网格与演示参数立即生效。</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="ok">保存</button>
            </div>`,
        });
        let done = false;
        const finish = (value: CanvasUiSettings | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        const q = (role: string) => dialog.element.querySelector(`[data-role="${role}"]`) as HTMLInputElement | HTMLSelectElement | null;
        const num = (role: string, fallback: number, min: number, max: number) => {
            const n = Number(q(role)?.value);
            return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
        };
        const numFloat = (role: string, fallback: number, min: number, max: number) => {
            const n = Number(q(role)?.value);
            return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n * 100) / 100)) : fallback;
        };
        const collectDefaultStyles = (role: string): Record<string, string> => {
            const out: Record<string, string> = {};
            dialog.element.querySelectorAll(`select[data-role="${role}"]`).forEach((el) => {
                const key = String(el.getAttribute("data-style-key") || "").trim();
                const val = (el as HTMLSelectElement).value;
                if (key && val) out[key] = val;
            });
            return out;
        };
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(null));
        dialog.element.querySelector('[data-act="ok"]')?.addEventListener("click", () => {
            const maxH = num("canvas-set-max-h", current.autoResizeMaxHeight, -1, 2000);
            const next: CanvasUiSettings = {
                textWidth: num("canvas-set-text-w", current.textWidth, 60, 2000),
                textHeight: Math.max(40, num("canvas-set-text-h", current.textHeight, 40, 2000)),
                fileWidth: num("canvas-set-file-w", current.fileWidth, 60, 2000),
                fileHeight: Math.max(40, num("canvas-set-file-h", current.fileHeight, 40, 2000)),
                defaultTextColor: (q("canvas-set-text-color")?.value || "") as string,
                defaultEdgeColor: (q("canvas-set-edge-color")?.value || "") as string,
                inheritEdgeColor: !!(q("canvas-set-inherit") as HTMLInputElement | null)?.checked,
                defaultEdgeDirection: ((q("canvas-set-edge-dir")?.value as CanvasUiSettings["defaultEdgeDirection"]) || "uni"),
                cornerRadius: num("canvas-set-radius", current.cornerRadius, 0, 40),
                autoResizeMaxHeight: maxH > 0 ? Math.max(48, maxH) : -1,
                autoResizeSnapGrid: !!(q("canvas-set-snap") as HTMLInputElement | null)?.checked,
                defaultEdgeFloating: !!(q("canvas-set-float") as HTMLInputElement | null)?.checked,
                pathfinderDiagonal: !!(q("canvas-set-diag") as HTMLInputElement | null)?.checked,
                autoResizeByDefault: !!(q("canvas-set-autodef") as HTMLInputElement | null)?.checked,
                doubleClickNodeType: q("canvas-set-dbl-type")?.value === "file" ? "file" : "text",
                slideTransitionMs: num("canvas-set-slide-ms", current.slideTransitionMs, 0, 2000),
                slidePadding: num("canvas-set-slide-pad", current.slidePadding, 0, 240),
                presentMaxZoom: (() => {
                    const n = Number(q("canvas-set-present-zoom")?.value);
                    return Number.isFinite(n) ? Math.max(0.5, Math.min(10, Math.round(n * 10) / 10)) : current.presentMaxZoom;
                })(),
                minNodeSize: num("canvas-set-min-size", current.minNodeSize, 40, 400),
                maxNodeWidth: (() => {
                    const n = Number(q("canvas-set-max-w")?.value);
                    return Number.isFinite(n) && n > 0 ? Math.max(60, Math.min(2000, Math.round(n))) : -1;
                })(),
                disableFontSizeRelativeToZoom: !!(q("canvas-set-fixed-font") as HTMLInputElement | null)?.checked,
                hideGridWhenReadonly: !!(q("canvas-set-hide-grid") as HTMLInputElement | null)?.checked,
                disableZoom: !!(q("canvas-set-disable-zoom") as HTMLInputElement | null)?.checked,
                disablePan: !!(q("canvas-set-disable-pan") as HTMLInputElement | null)?.checked,
                defaultTextShape: (q("canvas-set-text-shape")?.value || "rectangle") as CanvasNodeShape,
                defaultTextBorder: (q("canvas-set-text-border")?.value || "solid") as CanvasUiSettings["defaultTextBorder"],
                defaultTextAlign: (q("canvas-set-text-align")?.value || "left") as CanvasUiSettings["defaultTextAlign"],
                defaultEdgeLineStyle: (q("canvas-set-edge-line")?.value || "solid") as CanvasUiSettings["defaultEdgeLineStyle"],
                defaultEdgeShape: (q("canvas-set-edge-shape")?.value || "auto") as CanvasUiSettings["defaultEdgeShape"],
                slideTransitionIntensity: (() => {
                    const n = Number(q("canvas-set-slide-intensity")?.value);
                    return Number.isFinite(n) ? Math.max(0.25, Math.min(3, Math.round(n * 100) / 100)) : current.slideTransitionIntensity;
                })(),
                alignNewNodesToGrid: !!(q("canvas-set-align-new") as HTMLInputElement | null)?.checked,
                autoFileNodeEdges: !!(q("canvas-set-auto-edges") as HTMLInputElement | null)?.checked,
                autoFileNodeEdgesKey: String(q("canvas-set-auto-key")?.value || "canvas-edges").trim().slice(0, 64) || "canvas-edges",
                presentArrowKeys: !!(q("canvas-set-pres-arrows") as HTMLInputElement | null)?.checked,
                presentPgUpPgDown: !!(q("canvas-set-pres-pg") as HTMLInputElement | null)?.checked,
                presentDirectionalNav: !!(q("canvas-set-pres-dir") as HTMLInputElement | null)?.checked,
                presentFullscreenEnabled: !!(q("canvas-set-pres-fs") as HTMLInputElement | null)?.checked,
                useUnclampedZoomWhilePresenting: !!(q("canvas-set-pres-unclamped") as HTMLInputElement | null)?.checked,
                combineCustomStylesInDropdown: !!(q("canvas-set-combine-styles") as HTMLInputElement | null)?.checked,
                pdfAnnotationFeatureEnabled: !!(q("canvas-set-pdf-enable") as HTMLInputElement | null)?.checked,
                pdfPagesGap: num("canvas-set-pdf-gap", current.pdfPagesGap, 0, 400),
                pdfPageSizeFactor: numFloat("canvas-set-pdf-size", current.pdfPageSizeFactor, 0.25, 4),
                pdfPageResolution: numFloat("canvas-set-pdf-res", current.pdfPageResolution, 0.25, 4),
                cloneNodeMargin: num("canvas-set-clone-margin", current.cloneNodeMargin, 0, 400),
                zoomToClonedNode: !!(q("canvas-set-zoom-clone") as HTMLInputElement | null)?.checked,
                expandNodeStepSize: num("canvas-set-expand-step", current.expandNodeStepSize, 1, 200),
                slideWidth: num("canvas-set-slide-w", current.slideWidth, 320, 4000),
                slideHeight: num("canvas-set-slide-h", current.slideHeight, 180, 4000),
                wrapInSlidePadding: num("canvas-set-slide-pad-wrap", current.wrapInSlidePadding, 0, 200),
                enableSingleNodeLinks: !!(q("canvas-set-single-link") as HTMLInputElement | null)?.checked,
                newEdgeFromSideFloating: !!(q("canvas-set-edge-from-floating") as HTMLInputElement | null)?.checked,
                allowFloatingEdgeCreation: !!(q("canvas-set-edge-to-floating") as HTMLInputElement | null)?.checked,
                showSetStartNodeInPopup: !!(q("canvas-set-show-start-node") as HTMLInputElement | null)?.checked,
                enableSingleNodePopupReferenceCopy: !!(q("canvas-set-copy-embed-ref") as HTMLInputElement | null)?.checked,
                variableBreakpointFeatureEnabled: !!(q("canvas-set-var-breakpoint") as HTMLInputElement | null)?.checked,
                edgeStylePathfinderPathRounded: !!(q("canvas-set-path-rounded") as HTMLInputElement | null)?.checked,
                defaultTextNodeStyleAttributes: collectDefaultStyles("canvas-set-default-node-style"),
                defaultEdgeStyleAttributes: collectDefaultStyles("canvas-set-default-edge-style"),
                nativeFileSearchEnabled: !!(q("canvas-set-native-search") as HTMLInputElement | null)?.checked,
                edgeStyleUpdateWhileDragging: !!(q("canvas-set-edge-live") as HTMLInputElement | null)?.checked,
                commandsFeatureEnabled: !!(q("canvas-set-commands") as HTMLInputElement | null)?.checked,
                edgeSelectionEnabled: !!(q("canvas-set-edge-select") as HTMLInputElement | null)?.checked,
                selectEdgeByDirection: !!(q("canvas-set-edge-direction") as HTMLInputElement | null)?.checked,
                zOrderingControlShowOneLayerShiftOptions: !!(q("canvas-set-zorder-shift") as HTMLInputElement | null)?.checked,
            };
            finish(next);
        });
    });
}

function openCanvasExportDialog(): Promise<CanvasExportConfig | null> {
    return new Promise((resolve) => {
        const dialog = new Dialog({
            title: "导出画布",
            content: `<div class="b3-dialog__content syfe-canvas__export-form">
                <label class="syfe-canvas__export-row"><span>导出格式</span>
                    <select class="b3-select" data-role="export-format">
                        <option value="png">PNG 图片</option>
                        <option value="svg">SVG 矢量图</option>
                    </select>
                </label>
                <label class="syfe-canvas__export-row"><span>PNG 倍率</span>
                    <select class="b3-select" data-role="export-scale">
                        <option value="1">1x 标准</option>
                        <option value="2" selected>2x 清晰</option>
                        <option value="3">3x 超清</option>
                        <option value="4">4x 印刷</option>
                    </select>
                </label>
                <label class="syfe-canvas__export-row"><span>画布留白（px）</span>
                    <input class="b3-text-field" type="number" min="0" max="400" step="8" value="48" data-role="export-padding" />
                </label>
                <label class="syfe-canvas__export-check"><input type="checkbox" data-role="export-transparent" /><span>透明背景（PNG/SVG 均可）</span></label>
                <label class="syfe-canvas__export-row"><span>水印文字</span>
                    <input class="b3-text-field" type="text" placeholder="可选，显示在右下角" data-role="export-watermark" />
                </label>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="ok">导出</button>
            </div>`,
        });
        let done = false;
        const finish = (value: CanvasExportConfig | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        const okBtn = dialog.element.querySelector('[data-act="ok"]') as HTMLButtonElement | null;
        okBtn?.addEventListener("click", () => {
            const format = (dialog.element.querySelector('[data-role="export-format"]') as HTMLSelectElement).value === "svg" ? "svg" : "png";
            const scale = Math.max(1, Math.min(4, Number((dialog.element.querySelector('[data-role="export-scale"]') as HTMLSelectElement).value) || 2));
            const padding = Math.max(0, Math.min(400, Number((dialog.element.querySelector('[data-role="export-padding"]') as HTMLInputElement).value) || 48));
            const transparent = (dialog.element.querySelector('[data-role="export-transparent"]') as HTMLInputElement).checked;
            const watermark = (dialog.element.querySelector('[data-role="export-watermark"]') as HTMLInputElement).value.trim();
            finish({format, scale, padding, transparent, watermark});
        });
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(null));
    });
}

function promptCanvasInput(title: string, placeholder: string, initial = ""): Promise<string | null> {
    return new Promise((resolve) => {
        const dialog = new Dialog({
            title,
            content: `<div class="b3-dialog__content">
                <input class="b3-text-field fn__block" data-role="canvas-prompt" value="${escapeHtml(initial)}" placeholder="${escapeHtml(placeholder)}" />
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="ok">确定</button>
            </div>`,
        });
        const input = dialog.element.querySelector('[data-role="canvas-prompt"]') as HTMLInputElement;
        let done = false;
        const finish = (value: string | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        dialog.element.querySelector('[data-act="ok"]')?.addEventListener("click", () => finish(input.value.trim() || null));
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(null));
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); finish(input.value.trim() || null); }
            else if (e.key === "Escape") { e.preventDefault(); finish(null); }
        });
        window.setTimeout(() => { input.focus(); input.select(); }, 0);
    });
}

/** 新建 .canvas 文件并打开；dir 缺省为文件树根目录。 */
export async function createNewCanvas(plugin: IPluginForCanvasTab, dir?: string): Promise<void> {
    const root = String((plugin as any).getFileTreeRoot?.() || plugin.config?.fileTreeRoot || "").trim();
    if (!root) {
        showMessage("请先在插件设置里配置文件树根目录，再新建 Canvas", 5000, "error");
        return;
    }
    const targetDir = (dir || root).replace(/\\/g, "/");
    const typed = await promptCanvasInput(`新建 Canvas 画布${dir ? `（${basename(targetDir)}）` : ""}`, "看板.canvas", "新画布.canvas");
    if (!typed) return;
    const name = /\.canvas$/i.test(typed) ? typed : `${typed}.canvas`;
    let fullPath = joinPath(targetDir, name);
    for (let i = 2; i < 100; i++) {
        try {
            await readTextFile(fullPath);
            const stem = name.replace(/\.canvas$/i, "");
            fullPath = joinPath(targetDir, `${stem}-${i}.canvas`);
        } catch {
            break;
        }
    }
    try {
        await writeFile(fullPath, JSON.stringify({nodes: [], edges: []}, null, 2));
        try {
            window.dispatchEvent(new CustomEvent("syfe:files-changed"));
        } catch { /* ignore */ }
        openCanvasTab(plugin, fullPath, {forceNewTab: true});
        showMessage("已创建 Canvas 画布", 1800, "info");
    } catch (e) {
        showMessage(`创建失败: ${(e as Error)?.message || e}`, 5000, "error");
    }
}

export function openCanvasTab(plugin: IPluginForCanvasTab, path: string, opts?: { position?: "right" | "bottom"; preview?: boolean; forceNewTab?: boolean; forceSameTab?: boolean; canvasNodeId?: string }): void {
    if (isMobileFrontend()) {
        openFileOnMobile(plugin, path, false);
        return;
    }
    const opened = plugin.getOpenedTab()[CANVAS_TAB_TYPE] || [];
    const matches = findReusableTabs(opened, path, opts);
    if (matches.length) {
        const elsewhere = wantsSplitOpen(opts) ? pickTabOutsideActiveWnd(matches) : null;
        if (!wantsSplitOpen(opts) || elsewhere) {
            const tab = ((elsewhere || matches[0]) as any).parent;
            if (tab?.headElement) (tab.headElement as HTMLElement).click();
            if (!opts?.preview) promotePreviewTab(tab);
            if (opts?.canvasNodeId) {
                window.dispatchEvent(new CustomEvent("syfe:canvas-focus-node", {detail: {path, nodeId: opts.canvasNodeId}}));
            }
            return;
        }
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + CANVAS_TAB_TYPE,
            icon: "iconFile",
            title: basename(path),
            data: {path, preview: opts?.preview === true, canvasNodeId: opts?.canvasNodeId},
        },
        position: opts?.position,
        openNewTab: shouldOpenNewTab(plugin, opts),
    } as any);
}

export function createCanvasTabConfig(plugin: IPluginForCanvasTab) {
    return {
        type: CANVAS_TAB_TYPE,
        init(this: CanvasTabInstance) {
            const path = this.data?.path;
            let pendingFocusNodeId = String(this.data?.canvasNodeId || "");
            if (!path) {
                this.element.innerHTML = `<div class="syfe-empty">未指定 Canvas 路径</div>`;
                return;
            }
            this.element.classList.add("syfe-canvas-tab");
            this.element.dataset.syfePath = path;
            if (this.data?.preview) beginPreviewTab(this, path);
            applyFileTabHeadIconWhenReady(this, path, "iconFile");

            this.element.innerHTML = `<div class="syfe-canvas">
    <div class="syfe-canvas__bar">
        <span class="syfe-canvas__name" title="${escapeHtml(path)}">${escapeHtml(basename(path))}</span>
        <span class="syfe-canvas__sep"></span>
        <button class="b3-button b3-button--text" data-canvas-act="add-text" title="新建文本节点">+ 文本</button>
        <button class="b3-button b3-button--text" data-canvas-act="add-file" title="新建笔记文件节点">+ 文件</button>
        <button class="b3-button b3-button--text" data-canvas-act="add-link" title="新建链接节点">+ 链接</button>
        <button class="b3-button b3-button--text" data-canvas-act="add-group" title="新建分组（有选中节点时包围它们）">+ 分组</button>
        <button class="b3-button b3-button--text" data-canvas-act="connect" title="连接模式：依次点击源节点和目标节点">连接</button>
        <button class="b3-button b3-button--text" data-canvas-act="delete" title="删除选中节点或连线（Delete）">删除</button>
        <button class="b3-button b3-button--text" data-canvas-act="duplicate" title="复制选中节点及它们之间的连线（Ctrl+D）">复制节点</button>
        <button class="b3-button b3-button--text" data-canvas-act="templates" title="插入已保存的节点模板，或把选中节点保存为模板">模板</button>
        <button class="b3-button b3-button--text" data-canvas-act="snap" title="拖动 / 新建 / 缩放时吸附 24px 网格">吸附网格</button>
        <button class="b3-button b3-button--text" data-canvas-act="focus" title="聚焦：只显示选中节点及其直接相连的节点（Esc 退出）">聚焦</button>
        <button class="b3-button b3-button--text" data-canvas-act="sync-file-edges" title="读取文件节点 Markdown frontmatter 的 canvas-edges 双链，自动生成/更新关系连线">同步文件边</button>
        <button class="b3-button b3-button--text" data-canvas-act="lock-zoom" title="锁定缩放：滚轮与缩放按钮暂时不改变缩放比例">锁缩放</button>
        <button class="b3-button b3-button--text" data-canvas-act="lock-pan" title="锁定平移：拖动画布空白处不移动视图">锁平移</button>
        <button class="b3-button b3-button--text" data-canvas-act="readonly" title="只读模式：仅允许选择、平移缩放、演示与导出，禁止编辑画布内容">只读</button>
        <span class="syfe-canvas__sep"></span>
        <select class="b3-select syfe-canvas__color" data-canvas-act="color" title="给选中节点/连线上色">
            ${COLOR_PRESETS.map((c) => `<option value="${c.id}">${c.label}</option>`).join("")}
        </select>
        <select class="b3-select syfe-canvas__shape" data-canvas-act="edge-shape" title="选中连线的路径样式（双击连线可编辑标签）" disabled>
            <option value="bezier">曲线</option>
            <option value="straight">直线</option>
            <option value="step">折线</option>
            <option value="astar">避障折线</option>
        </select>
        <select class="b3-select syfe-canvas__shape" data-canvas-act="edge-line" title="选中连线的线型" disabled>
            <option value="solid">实线</option>
            <option value="dashed">虚线</option>
            <option value="dotted">点线</option>
            <option value="long-dash">长虚线</option>
            <option value="short-dash">短虚线</option>
            <option value="invisible">隐藏线</option>
        </select>
        <select class="b3-select syfe-canvas__shape" data-canvas-act="edge-start-arrow" title="选中连线的起点箭头样式" disabled>
            <option value="none">起点：无</option>
            <option value="triangle">起点：三角形</option>
            <option value="triangle-outline">起点：空心三角</option>
            <option value="thin">起点：细三角</option>
            <option value="thin-triangle">起点：细三角（细线）</option>
            <option value="halved-triangle">起点：半三角</option>
            <option value="open">起点：开口箭头</option>
            <option value="circle">起点：圆点</option>
            <option value="circle-outline">起点：空心圆</option>
            <option value="diamond">起点：菱形</option>
            <option value="diamond-outline">起点：空心菱形</option>
            <option value="blunt">起点：平头</option>
        </select>
        <select class="b3-select syfe-canvas__shape" data-canvas-act="edge-end-arrow" title="选中连线的终点箭头样式" disabled>
            <option value="none">终点：无</option>
            <option value="triangle">终点：三角形</option>
            <option value="triangle-outline">终点：空心三角</option>
            <option value="thin">终点：细三角</option>
            <option value="thin-triangle">终点：细三角（细线）</option>
            <option value="halved-triangle">终点：半三角</option>
            <option value="open">终点：开口箭头</option>
            <option value="circle">终点：圆点</option>
            <option value="circle-outline">终点：空心圆</option>
            <option value="diamond">终点：菱形</option>
            <option value="diamond-outline">终点：空心菱形</option>
            <option value="blunt">终点：平头</option>
        </select>
        <button class="b3-button b3-button--text" data-canvas-act="edge-flip" title="反转选中连线的方向（起止节点、连接侧与箭头互换）" disabled>反转方向</button>
        <button class="b3-button b3-button--text" data-canvas-act="edge-floating" title="浮动连线：按节点相对位置自动选择最合适的起止连接侧" disabled>自动连接侧</button>
        <select class="b3-select syfe-canvas__shape" data-canvas-act="edge-highlight" title="选中节点时高亮相连连线的方向范围（仅影响显示）">
            <option value="all">高亮：全部相连</option>
            <option value="incoming">高亮：仅入边</option>
            <option value="outgoing">高亮：仅出边</option>
            <option value="none">高亮：关闭</option>
        </select>
        <select class="b3-select syfe-canvas__nodeshape" data-canvas-act="node-shape" title="选中节点的形状" disabled>
            <option value="rectangle">矩形</option>
            <option value="round">圆角</option>
            <option value="pill">胶囊</option>
            <option value="ellipse">椭圆</option>
            <option value="circle">圆形</option>
            <option value="diamond">菱形</option>
            <option value="parallelogram">平行四边形</option>
            <option value="hexagon">六边形</option>
            <option value="predefined-process">预定义流程</option>
            <option value="document">文档</option>
            <option value="database">数据库</option>
        </select>
        <button class="b3-button b3-button--text" data-canvas-act="zoom-out" title="缩小">−</button>
        <button class="b3-button b3-button--text" data-canvas-act="zoom-in" title="放大">+</button>
        <button class="b3-button b3-button--text" data-canvas-act="fit" title="缩放并居中显示全部节点">适应窗口</button>
        <button class="b3-button b3-button--text" data-canvas-act="present" title="演示模式：有分组按分组分页，否则逐节点分页（方向键翻页，Esc 退出）">演示</button>
        <button class="b3-button b3-button--text" data-canvas-act="export-svg" title="导出当前画布为独立 SVG 文件">导出 SVG</button>
        <button class="b3-button b3-button--text" data-canvas-act="export-png" title="导出当前画布为 2 倍清晰度 PNG 图片">导出 PNG</button>
        <button class="b3-button b3-button--text" data-canvas-act="export-options" title="打开导出设置：格式、倍率、留白、透明背景与水印">导出…</button>
        <button class="b3-button b3-button--text" data-canvas-act="copy-style" title="复制选中节点或连线的样式" disabled>复制样式</button>
        <button class="b3-button b3-button--text" data-canvas-act="paste-style" title="把复制的样式粘贴到当前选中节点或连线" disabled>粘贴样式</button>
        <button class="b3-button b3-button--text" data-canvas-act="canvas-settings" title="画布设置：新建节点/连线默认样式、折线圆角、文本自动适应">设置</button>
        <button class="b3-button b3-button--text" data-canvas-act="save" title="保存 (Ctrl+S)">保存</button>
        <span class="syfe-canvas__dirty" data-canvas-dirty></span>
        <span class="syfe-canvas__badge">Canvas</span>
    </div>
    <div class="syfe-canvas__stage" tabindex="0">
        <div class="syfe-canvas__world">
            <svg class="syfe-canvas__edges" aria-hidden="true">
                <defs>
                    <marker id="syfe-canvas-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke"></path>
                    </marker>
                    <marker id="syfe-canvas-arrow-thin" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0 2 L 10 5 L 0 8 z" fill="context-stroke"></path>
                    </marker>
                    <marker id="syfe-canvas-arrow-triangle-outline" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0.5 0.5 L 9.5 5 L 0.5 9.5 z" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linejoin="round"></path>
                    </marker>
                    <marker id="syfe-canvas-arrow-thin-triangle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0 2 L 10 5 L 0 8 z" fill="context-stroke"></path>
                    </marker>
                    <marker id="syfe-canvas-arrow-halved-triangle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0 0 L 10 5 L 0 5 z" fill="context-stroke"></path>
                    </marker>
                    <marker id="syfe-canvas-arrow-open" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 1 1 L 9 5 L 1 9" fill="none" stroke="context-stroke" stroke-width="1.6" stroke-linejoin="round"></path>
                    </marker>
                    <marker id="syfe-canvas-arrow-circle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <circle cx="5" cy="5" r="3.4" fill="context-stroke"></circle>
                    </marker>
                    <marker id="syfe-canvas-arrow-circle-outline" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <circle cx="5" cy="5" r="3" fill="none" stroke="context-stroke" stroke-width="1.4"></circle>
                    </marker>
                    <marker id="syfe-canvas-arrow-diamond" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <polygon points="5,0 10,5 5,10 0,5" fill="context-stroke"></polygon>
                    </marker>
                    <marker id="syfe-canvas-arrow-diamond-outline" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <polygon points="5,0.6 9.4,5 5,9.4 0.6,5" fill="none" stroke="context-stroke" stroke-width="1.4"></polygon>
                    </marker>
                    <marker id="syfe-canvas-arrow-blunt" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 8 1 L 8 9" stroke="context-stroke" stroke-width="2" stroke-linecap="square" fill="none"></path>
                    </marker>
                </defs>
                <g data-role="edge-layer"></g>
            </svg>
            <div class="syfe-canvas__nodes" data-role="node-layer"></div>
        </div>
        <div class="syfe-canvas__hint" data-role="hint">滚轮缩放 · 拖空白平移 · 双击文本编辑 · Shift 多选</div>
        <div class="syfe-canvas__error" data-role="error" hidden></div>
    </div>
</div>`;

            const stage = this.element.querySelector(".syfe-canvas__stage") as HTMLElement;
            const world = this.element.querySelector(".syfe-canvas__world") as HTMLElement;
            const nodeLayer = this.element.querySelector('[data-role="node-layer"]') as HTMLElement;
            const edgeLayer = this.element.querySelector('[data-role="edge-layer"]') as SVGGElement;
            const dirtyEl = this.element.querySelector("[data-canvas-dirty]") as HTMLElement;
            const hintEl = this.element.querySelector('[data-role="hint"]') as HTMLElement;
            const errorEl = this.element.querySelector('[data-role="error"]') as HTMLElement;
            const connectBtn = this.element.querySelector('[data-canvas-act="connect"]') as HTMLButtonElement;
            const colorSel = this.element.querySelector('[data-canvas-act="color"]') as HTMLSelectElement;
            const shapeSel = this.element.querySelector('[data-canvas-act="edge-shape"]') as HTMLSelectElement;
            const edgeLineSel = this.element.querySelector('[data-canvas-act="edge-line"]') as HTMLSelectElement;
            const startArrowSel = this.element.querySelector('[data-canvas-act="edge-start-arrow"]') as HTMLSelectElement;
            const endArrowSel = this.element.querySelector('[data-canvas-act="edge-end-arrow"]') as HTMLSelectElement;
            const edgeFlipBtn = this.element.querySelector('[data-canvas-act="edge-flip"]') as HTMLButtonElement;
            const edgeFloatingBtn = this.element.querySelector('[data-canvas-act="edge-floating"]') as HTMLButtonElement;
            const edgeHighlightSel = this.element.querySelector('[data-canvas-act="edge-highlight"]') as HTMLSelectElement | null;
            const nodeShapeSel = this.element.querySelector('[data-canvas-act="node-shape"]') as HTMLSelectElement;
            const snapBtn = this.element.querySelector('[data-canvas-act="snap"]') as HTMLButtonElement;
            const focusBtn = this.element.querySelector('[data-canvas-act="focus"]') as HTMLButtonElement;
            const readonlyBtn = this.element.querySelector('[data-canvas-act="readonly"]') as HTMLButtonElement;
            const canvasRoot = this.element.querySelector(".syfe-canvas") as HTMLElement | null;
            const lockZoomBtn = this.element.querySelector('[data-canvas-act="lock-zoom"]') as HTMLButtonElement;
            const lockPanBtn = this.element.querySelector('[data-canvas-act="lock-pan"]') as HTMLButtonElement;
            const copyStyleBtn = this.element.querySelector('[data-canvas-act="copy-style"]') as HTMLButtonElement;
            const pasteStyleBtn = this.element.querySelector('[data-canvas-act="paste-style"]') as HTMLButtonElement;

            let parsed = normalizeCanvas({});
            let data: CanvasData = parsed.data;
            let rootObj: any = parsed.root;
            let zoom = 1;
            let panX = 0;
            let panY = 0;
            let selected = new Set<string>();
            let selectedEdge: string | null = null;
            let selectedEdgeGroup: string[] = [];
            /** 当前实际处于选中状态的连线 id 集合（支持 select all/connected/incoming/outgoing 多选）。 */
            const activeSelectedEdgeIds = (): Set<string> => {
                if (selected.size || !selectedEdge) return new Set<string>();
                if (selectedEdgeGroup.length > 1 && selectedEdgeGroup.includes(selectedEdge)) return new Set(selectedEdgeGroup);
                return new Set([selectedEdge]);
            };
            const isEdgeSelected = (id: string): boolean => activeSelectedEdgeIds().has(id);
            let connectMode = false;
            let connectFrom: string | null = null;
            let dirty = false;
            let focusMode = false;
            let styleClipboard: CanvasStyleClipboard | null = null;
            let lockZoom = canvasUiSettings.disableZoom;
            let lockPan = canvasUiSettings.disablePan;
            let readOnly = false;
            let edgeHighlightMode: "all" | "incoming" | "outgoing" | "none" = "all";
            let syncNodeBreakpoints: () => void = () => undefined;
            let gridSnap = (() => {
                try { return localStorage.getItem("syfe-canvas-snap-v1") === "1"; } catch { return false; }
            })();
            const GRID = 24;
            const snapVal = (value: number) => gridSnap ? Math.round(value / GRID) * GRID : Math.round(value);
            const syncSnapBtn = () => {
                if (!snapBtn) return;
                snapBtn.classList.toggle("is-active", gridSnap);
                snapBtn.title = gridSnap ? "已开启 24px 网格吸附（点击关闭）" : "拖动 / 新建 / 缩放时吸附 24px 网格";
            };
            syncSnapBtn();
            let saveTimer: number | undefined;
            let disposed = false;
            const nodeEls = new Map<string, HTMLElement>();
            let editingId: string | null = null;
            let presentCleanup: (() => void) | null = null;

            const applyTransform = () => {
                world.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
                world.style.setProperty("--canvas-zoom", String(zoom));
                world.style.setProperty("--syfe-canvas-font-scale", canvasUiSettings.disableFontSizeRelativeToZoom ? String(1 / zoom) : "1");
                syncNodeBreakpoints();
            };

            const setDirty = (value: boolean, text?: string) => {
                dirty = value;
                dirtyEl.textContent = text ?? (value ? "未保存" : "");
                dirtyEl.classList.toggle("is-error", text === "保存失败");
                if (this.parent?.updateTitle) this.parent.updateTitle(`${basename(path)}${value ? " ●" : ""}`);
            };

            const saveNow = async (explicit = false): Promise<void> => {
                if (saveTimer) { window.clearTimeout(saveTimer); saveTimer = undefined; }
                const out = JSON.stringify({...rootObj, nodes: data.nodes, edges: data.edges}, null, 2);
                try {
                    await writeFile(path, out);
                    invalidateCanvasPortalCache(resolveCanvasFilePath("", path));
                    if (!disposed || explicit) setDirty(false, explicit ? "" : undefined);
                    if (explicit) showMessage("Canvas 已保存", 1200, "info");
                } catch (e) {
                    setDirty(true, "保存失败");
                    if (explicit) showMessage(`保存失败: ${(e as Error)?.message || e}`, 5000, "error");
                }
            };

            const markDirty = () => {
                setDirty(true);
                try { promotePreviewTab(this); } catch { /* ignore */ }
                if (saveTimer) window.clearTimeout(saveTimer);
                saveTimer = window.setTimeout(() => { saveTimer = undefined; if (dirty && !disposed) void saveNow(false); }, 700);
            };

            const screenToWorld = (clientX: number, clientY: number) => {
                const rect = stage.getBoundingClientRect();
                return {
                    x: (clientX - rect.left - panX) / zoom,
                    y: (clientY - rect.top - panY) / zoom,
                    rect,
                };
            };

            const centerWorld = (w = 240, h = 120) => {
                const rect = stage.getBoundingClientRect();
                return {
                    x: (rect.width / 2 - panX) / zoom - w / 2,
                    y: (rect.height / 2 - panY) / zoom - h / 2,
                };
            };

            const nodeById = (id: string) => data.nodes.find((n) => n.id === id);
            const hiddenIdsNow = () => {
                const hidden = hiddenCanvasNodeIds(data);
                if (focusMode && selected.size) {
                    const visible = new Set(selected);
                    for (const edge of data.edges) {
                        if (selected.has(edge.fromNode)) visible.add(edge.toNode);
                        if (selected.has(edge.toNode)) visible.add(edge.fromNode);
                    }
                    for (const group of data.nodes) {
                        if (group.type !== "group") continue;
                        if (selected.has(group.id)) {
                            for (const n of data.nodes) {
                                if (n.id !== group.id && canvasNodeInsideGroup(group, n)) visible.add(n.id);
                            }
                        } else {
                            for (const id of Array.from(visible)) {
                                const n = data.nodes.find((x) => x.id === id);
                                if (n && n.type !== "group" && canvasNodeInsideGroup(group, n)) visible.add(group.id);
                            }
                        }
                    }
                    for (const n of data.nodes) if (!visible.has(n.id)) hidden.add(n.id);
                }
                return hidden;
            };

            const sidePoint = (n: CanvasNode, side: string) => {
                switch (side) {
                    case "top": return {x: n.x + n.width / 2, y: n.y, dx: 0, dy: -1};
                    case "bottom": return {x: n.x + n.width / 2, y: n.y + n.height, dx: 0, dy: 1};
                    case "left": return {x: n.x, y: n.y + n.height / 2, dx: -1, dy: 0};
                    default: return {x: n.x + n.width, y: n.y + n.height / 2, dx: 1, dy: 0};
                }
            };

            const svgEl = (tag: string, attrs: Record<string, string> = {}) => {
                const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
                for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
                return el;
            };

            const renderEdges = () => {
                edgeLayer.innerHTML = "";
                const hidden = hiddenIdsNow();
                for (const edge of data.edges) {
                    const a = nodeById(edge.fromNode);
                    const b = nodeById(edge.toNode);
                    if (!a || !b || hidden.has(a.id) || hidden.has(b.id)) continue;
                    const geom = edgeGeometry(a, b, edge, data.nodes);
                    const d = geom.d;
                    const color = nodeColor(edge.color) || "var(--b3-border-color, #9aa0a6)";
                    const incoming = selected.has(edge.toNode);
                    const outgoing = selected.has(edge.fromNode);
                    const related = edgeHighlightMode === "all" ? (incoming || outgoing)
                        : edgeHighlightMode === "incoming" ? incoming
                        : edgeHighlightMode === "outgoing" ? outgoing
                        : false;
                    const g = svgEl("g", {class: `syfe-canvas__edge${isEdgeSelected(edge.id) ? " is-selected" : ""}${related ? " is-related" : ""}${incoming ? " is-incoming" : ""}${outgoing ? " is-outgoing" : ""}`, "data-edge-id": edge.id});
                    applyStyleAttributesToElement(g, edge.styleAttributes);
                    const hit = svgEl("path", {d, class: "syfe-canvas__edge-hit"});
                    const fromStyle = arrowStyleOf(edge.fromEnd, "none");
                    const toStyle = arrowStyleOf(edge.toEnd, "triangle");
                    const visible = svgEl("path", {
                        d,
                        class: "syfe-canvas__edge-path",
                        stroke: color,
                        "marker-start": fromStyle === "none" ? "" : `url(#${arrowMarkerId(fromStyle)})`,
                        "marker-end": toStyle === "none" ? "" : `url(#${arrowMarkerId(toStyle)})`,
                    });
                    const dash = edgeDashArray(edge);
                    if (dash) visible.setAttribute("stroke-dasharray", dash);
                    if (edge.lineStyle === "invisible") {
                        visible.setAttribute("stroke-opacity", "0");
                        visible.setAttribute("marker-start", "");
                        visible.setAttribute("marker-end", "");
                    }
                    hit.addEventListener("mousedown", (ev) => {
                        ev.stopPropagation();
                        if (connectMode || !canvasUiSettings.edgeSelectionEnabled) return;
                        selectedEdge = edge.id;
                        selectedEdgeGroup = [edge.id];
                        selected.clear();
                        renderAll();
                    });
                    hit.addEventListener("dblclick", (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (connectMode || readOnly) return;
                        void promptCanvasInput("编辑连线标签", "输入连线标签，留空则删除", edge.label || "").then((v) => {
                            if (v === null) return;
                            const val = v.trim();
                            if (val) edge.label = val;
                            else delete edge.label;
                            markDirty();
                            renderAll();
                        });
                    });
                    hit.addEventListener("contextmenu", (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (connectMode || !canvasUiSettings.edgeSelectionEnabled) return;
                        selectedEdge = edge.id;
                        selectedEdgeGroup = [edge.id];
                        selected.clear();
                        renderAll();
                        if (readOnly) return;
                        const menu = new Menu("syfe-canvas-edge-menu");
                        menu.addItem({
                            icon: "iconEdit",
                            id: "edge-label",
                            label: "编辑连线标签…",
                            click: () => void promptCanvasInput("编辑连线标签", "输入连线标签，留空则删除", edge.label || "").then((v) => {
                                if (v === null) return;
                                const val = v.trim();
                                if (val) edge.label = val;
                                else delete edge.label;
                                markDirty();
                                renderAll();
                            }),
                        });
                        const edgeFloating = edgeFloatingState(edge);
                        menu.addItem({
                            icon: "iconMove",
                            id: "edge-from-floating", label: "起点自动选择连接侧", checked: edgeFloating.from,
                            click: () => {
                                const cur = edgeFloatingState(edge);
                                setEdgeFloatingState(edge, !cur.from, cur.to);
                                markDirty();
                                renderAll();
                            },
                        });
                        menu.addItem({
                            icon: "iconMove",
                            id: "edge-to-floating", label: "终点自动选择连接侧", checked: edgeFloating.to,
                            click: () => {
                                const cur = edgeFloatingState(edge);
                                setEdgeFloatingState(edge, cur.from, !cur.to);
                                markDirty();
                                renderAll();
                            },
                        });
                        addCustomStyleMenuItems(menu, "edge", [edge]);
                        menu.open({x: ev.clientX, y: ev.clientY});
                    });
                    g.appendChild(hit);
                    g.appendChild(visible);
                    if (edge.label) {
                        const mx = geom.mx;
                        const my = geom.my;
                        const text = svgEl("text", {x: String(mx), y: String(my - 6), class: "syfe-canvas__edge-label", "text-anchor": "middle"});
                        text.textContent = edge.label;
                        g.appendChild(text);
                    }
                    edgeLayer.appendChild(g);
                }
                const curEdge = selectedEdge ? data.edges.find(e => e.id === selectedEdge) : null;
                if (shapeSel) {
                    shapeSel.disabled = !curEdge;
                    shapeSel.value = curEdge?.shape || "bezier";
                }
                if (edgeLineSel) {
                    edgeLineSel.disabled = !curEdge;
                    edgeLineSel.value = curEdge?.lineStyle || "solid";
                }
                if (startArrowSel) {
                    startArrowSel.disabled = !curEdge;
                    startArrowSel.value = curEdge ? arrowStyleOf(curEdge.fromEnd, "none") : "none";
                }
                if (endArrowSel) {
                    endArrowSel.disabled = !curEdge;
                    endArrowSel.value = curEdge ? arrowStyleOf(curEdge.toEnd, "triangle") : "triangle";
                }
                if (edgeFlipBtn) edgeFlipBtn.disabled = !curEdge;
                if (edgeFloatingBtn) {
                    edgeFloatingBtn.disabled = !curEdge;
                    const curEdgeFloating = curEdge ? edgeFloatingState(curEdge) : null;
            edgeFloatingBtn.classList.toggle("is-active", !!(curEdgeFloating && curEdgeFloating.from && curEdgeFloating.to));
                }
            };

            const renderNodeBody = (node: CanvasNode): string => {
                if (node.type === "group") {
                    const count = node.collapsed && Array.isArray(node.collapsedChildren)
                        ? node.collapsedChildren.length
                        : data.nodes.filter((n) => n.type !== "group" && canvasNodeInsideGroup(node, n)).length;
                    return `<div class="syfe-canvas__group-label"><button class="syfe-canvas__collapse" data-collapse-group="${escapeHtml(node.id)}" title="${node.collapsed ? "展开分组" : "折叠分组"}">${node.collapsed ? "▸" : "▾"}</button><span class="syfe-canvas__group-title">${escapeHtml(node.label || "分组")}</span>${node.collapsed ? `<span class="syfe-canvas__group-count">${count} 项</span>` : ""}</div>`;
                }
                if (node.type === "file") {
                    if (isPdfPagePreviewNode(node)) {
                        const pageNum = pdfPageNumberFromSubpath(node.subpath)!;
                        return `<div class="syfe-canvas__pdf-page" data-pdf-page="${pageNum}"><div class="syfe-canvas__pdf-page-loading">正在渲染 PDF 第 ${pageNum} 页…</div></div>`;
                    }
                    const isCanvasFile = /\.canvas$/i.test(node.file || "");
                    const portal = isCanvasFile && node.portal !== false;
                    return `<div class="syfe-canvas__node-title">${escapeHtml(basename(node.file || "未指定文件"))}${portal ? `<span class="syfe-canvas__portal-badge">门户</span>` : ""}</div>
                        <div class="syfe-canvas__node-meta">${escapeHtml(node.file || "")}</div>
                        ${portal ? `<div class="syfe-canvas__portal" data-portal-file="${escapeHtml(node.file || "")}"><div class="syfe-canvas__portal-loading">正在加载画布预览…</div></div>` : ""}`;
                }
                if (node.type === "link") {
                    return `<div class="syfe-canvas__node-title">${escapeHtml(node.url || "链接")}</div>
                        <div class="syfe-canvas__node-meta">双击打开链接</div>`;
                }
                if (node.pdfAnnotation && typeof node.pdfAnnotation === "object") {
                    const ann = node.pdfAnnotation;
                    return `<div class="syfe-canvas__pdf-ann">
                        <div class="syfe-canvas__pdf-ann-head"><span class="syfe-canvas__pdf-badge">PDF · 第 ${escapeHtml(String(ann.page ?? 1))} 页</span><span class="syfe-canvas__node-meta">${escapeHtml(basename(String(ann.file || "")))}</span></div>
                        <div class="syfe-canvas__text">${escapeHtml(node.text || "").replace(/\n/g, "<br>")}</div>
                    </div>`;
                }
                return `<div class="syfe-canvas__text">${escapeHtml(node.text || "").replace(/\n/g, "<br>") || '<span class="syfe-canvas__placeholder">双击编辑文本</span>'}</div>`;
            };

            const startEditText = (node: CanvasNode, nodeEl: HTMLElement) => {
                editingId = node.id;
                nodeEl.classList.add("is-editing");
                const body = nodeEl.querySelector(".syfe-canvas__node-body") as HTMLElement;
                body.innerHTML = `<textarea class="syfe-canvas__editor" spellcheck="false"></textarea>`;
                const ta = body.querySelector("textarea") as HTMLTextAreaElement;
                ta.value = node.text || "";
                ta.focus();
                ta.select();
                const commit = () => {
                    if (editingId !== node.id) return;
                    node.text = ta.value;
                    if (node.autoResize) node.height = canvasAutoResizeHeight(node);
                    editingId = null;
                    nodeEl.classList.remove("is-editing");
                    markDirty();
                    renderAll();
                };
                ta.addEventListener("input", () => { node.text = ta.value; markDirty(); });
                ta.addEventListener("blur", commit);
                ta.addEventListener("keydown", (ev) => {
                    ev.stopPropagation();
                    if (ev.key === "Escape") { ev.preventDefault(); ta.blur(); }
                });
                ta.addEventListener("mousedown", (ev) => ev.stopPropagation());
                ta.addEventListener("dblclick", (ev) => ev.stopPropagation());
            };

            const selectNode = (id: string, additive: boolean) => {
                selectedEdge = null;
                if (additive) {
                    if (selected.has(id)) selected.delete(id);
                    else selected.add(id);
                } else if (!selected.has(id)) {
                    selected = new Set([id]);
                }
                renderAll();
            };

            const beginDrag = (ev: MouseEvent, node: CanvasNode, nodeEl: HTMLElement) => {
                if (ev.button !== 0 || editingId === node.id) return;
                ev.stopPropagation();
                try { stage.focus({preventScroll: true}); } catch { /* ignore */ }
                if (connectMode) {
                    if (!connectFrom) {
                        connectFrom = node.id;
                        selected = new Set([node.id]);
                        selectedEdge = null;
                        hintEl.textContent = `连接模式：已选择源节点「${canvasNodeLabel(node)}」，点击目标节点`;
                        renderAll();
                    } else if (connectFrom !== node.id) {
                        const from = connectFrom;
                        const dir = canvasUiSettings.defaultEdgeDirection;
                        const newEdge: CanvasEdge = {
                            id: newId("e"),
                            fromNode: from,
                            fromSide: "right",
                            toNode: node.id,
                            toSide: "left",
                            fromEnd: dir === "bi" ? "arrow" : "none",
                            toEnd: dir === "none" ? "none" : "arrow",
                        };
                        if (canvasUiSettings.defaultEdgeFloating) {
                            newEdge.floating = true;
                        } else {
                            if (canvasUiSettings.newEdgeFromSideFloating) newEdge.fromFloating = true;
                            if (canvasUiSettings.allowFloatingEdgeCreation) newEdge.toFloating = true;
                        }
                        if (canvasUiSettings.defaultEdgeLineStyle !== "solid") newEdge.lineStyle = canvasUiSettings.defaultEdgeLineStyle;
                        if (canvasUiSettings.defaultEdgeShape !== "auto") newEdge.shape = canvasUiSettings.defaultEdgeShape;
                        const edgeStyleDefaults = canvasUiSettings.defaultEdgeStyleAttributes || {};
                        if (Object.keys(edgeStyleDefaults).length) newEdge.styleAttributes = {...edgeStyleDefaults};
                        const inherited = canvasUiSettings.inheritEdgeColor ? (nodeById(from)?.color || node.color || "") : "";
                        const edgeColor = inherited || canvasUiSettings.defaultEdgeColor;
                        if (edgeColor) newEdge.color = edgeColor;
                        data.edges.push(newEdge);
                        connectFrom = null;
                        connectMode = false;
                        connectBtn.classList.remove("is-active");
                        hintEl.textContent = "已创建连接 · 滚轮缩放 · 拖空白平移 · 双击文本编辑";
                        markDirty();
                        renderAll();
                    }
                    return;
                }
                const additive = ev.shiftKey || ev.ctrlKey || ev.metaKey;
                if (additive) {
                    if (selected.has(node.id)) selected.delete(node.id);
                    else selected.add(node.id);
                    selectedEdge = null;
                    renderAll();
                } else if (!selected.has(node.id)) {
                    selected = new Set([node.id]);
                    selectedEdge = null;
                    renderAll();
                }
                if (readOnly) return;
                // 拖动分组时连带拖动中心点落在分组内的节点（即使分组已折叠也一起移动，保持相对位置）
                const dragIds = new Set(selected);
                for (const id of selected) {
                    const n = nodeById(id);
                    if (n?.type === "group") {
                        if (n.collapsed && Array.isArray(n.collapsedChildren)) {
                            for (const cid of n.collapsedChildren) dragIds.add(String(cid));
                        }
                        for (const other of data.nodes) {
                            if (other.id === n.id || other.type === "group") continue;
                            if (canvasNodeInsideGroup(n, other)) dragIds.add(other.id);
                        }
                    }
                }
                const start = {x: ev.clientX, y: ev.clientY};
                const origin = new Map<string, {x: number; y: number}>();
                for (const id of dragIds) {
                    const n = nodeById(id);
                    if (n) origin.set(id, {x: n.x, y: n.y});
                }
                let moved = false;
                const onMove = (e: PointerEvent) => {
                    const dx = (e.clientX - start.x) / zoom;
                    const dy = (e.clientY - start.y) / zoom;
                    if (!moved && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 2) return;
                    moved = true;
                    for (const [id, p] of origin) {
                        const n = nodeById(id);
                        if (!n) continue;
                        const nx = snapVal(p.x + dx);
                        const ny = snapVal(p.y + dy);
                        n.x = nx;
                        n.y = ny;
                        const el = nodeEls.get(id);
                        if (el) { el.style.left = `${n.x}px`; el.style.top = `${n.y}px`; }
                    }
                    if (canvasUiSettings.edgeStyleUpdateWhileDragging) renderEdges();
                    const stageRect = stage.getBoundingClientRect();
                    const wx = (e.clientX - stageRect.left - panX) / zoom;
                    const wy = (e.clientY - stageRect.top - panY) / zoom;
                    let previewGroupId = "";
                    for (const g of data.nodes) {
                        if (g.type !== "group" || !g.collapsed || origin.has(g.id)) continue;
                        if (wx >= g.x && wx <= g.x + g.width && wy >= g.y && wy <= g.y + g.height) {
                            previewGroupId = g.id;
                            break;
                        }
                    }
                    nodeEls.forEach((el, id) => el.classList.toggle("is-drag-preview", id === previewGroupId));
                };
                const onUp = () => {
                    window.removeEventListener("pointermove", onMove);
                    window.removeEventListener("pointerup", onUp);
                    nodeEls.forEach((el) => el.classList.remove("is-drag-preview"));
                    if (moved) { markDirty(); renderAll(); }
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
            };

            const beginResize = (ev: PointerEvent, node: CanvasNode, nodeEl: HTMLElement) => {
                if (readOnly) return;
                ev.stopPropagation();
                ev.preventDefault();
                const start = {x: ev.clientX, y: ev.clientY, w: node.width, h: node.height};
                const minSize = Math.max(40, Math.max(48, canvasUiSettings.minNodeSize));
                const maxW = canvasUiSettings.maxNodeWidth;
                const onMove = (e: PointerEvent) => {
                    let width = Math.max(minSize, snapVal(start.w + (e.clientX - start.x) / zoom));
                    if (maxW > 0) width = Math.min(maxW, width);
                    const height = Math.max(minSize, snapVal(start.h + (e.clientY - start.y) / zoom));
                    node.width = width;
                    node.height = height;
                    nodeEl.style.width = `${node.width}px`;
                    nodeEl.style.height = `${node.height}px`;
                    if (canvasUiSettings.edgeStyleUpdateWhileDragging) renderEdges();
                };
                const onUp = () => {
                    window.removeEventListener("pointermove", onMove);
                    window.removeEventListener("pointerup", onUp);
                    if (node.type === "text" && node.autoResize) node.height = canvasAutoResizeHeight(node);
                    markDirty();
                    renderAll();
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
            };

            const canvasNodeLabel = (node: CanvasNode): string => {
                if (node.type === "file") return basename(node.file || "文件");
                if (node.type === "link") return node.url || "链接";
                if (node.type === "group") return node.label || "分组";
                return (node.text || "文本").split("\n")[0].slice(0, 24);
            };

            const hydratePortalPreview = async (node: CanvasNode, container: HTMLElement) => {
                if (!node.file) return;
                const target = resolveCanvasFilePath(path, node.file);
                const targetData = await loadCanvasPortalData(target);
                if (!container.isConnected) return;
                if (!targetData || !targetData.nodes.length) {
                    container.innerHTML = `<div class="syfe-canvas__portal-empty">无法加载画布预览</div>`;
                    return;
                }
                container.innerHTML = buildCanvasSVG(targetData, false, {padding: 12});
            };

            const hydratePdfPagePreview = async (node: CanvasNode, container: HTMLElement) => {
                if (!node.file) return;
                const target = resolveCanvasFilePath(path, node.file);
                const pageNum = pdfPageNumberFromSubpath(node.subpath);
                if (!target || !pageNum) return;
                try {
                    const doc = await loadCanvasPdfDoc(target);
                    if (!container.isConnected) return;
                    if (pageNum > Math.max(1, Number(doc?.numPages) || 1)) throw new Error("页码超出范围");
                    const page = await doc.getPage(pageNum);
                    const resolution = Math.max(0.25, Math.min(4, canvasUiSettings.pdfPageResolution));
                    const viewport = page.getViewport({scale: resolution});
                    const canvasEl = document.createElement("canvas");
                    canvasEl.width = Math.max(1, Math.ceil(viewport.width));
                    canvasEl.height = Math.max(1, Math.ceil(viewport.height));
                    const ctx = canvasEl.getContext("2d");
                    if (!ctx) throw new Error("无法创建画布上下文");
                    await page.render({canvasContext: ctx, viewport}).promise;
                    if (!container.isConnected) return;
                    container.innerHTML = "";
                    container.appendChild(canvasEl);
                } catch (e) {
                    if (container.isConnected) {
                        container.innerHTML = `<div class="syfe-canvas__pdf-page-error">PDF 第 ${pageNum} 页预览失败${e instanceof Error && e.message ? `：${escapeHtml(e.message)}` : ""}</div>`;
                    }
                }
            };

            const insertPdfPagesForFile = async (file: string) => {
                if (readOnly || !/\.pdf$/i.test(file)) return;
                const target = resolveCanvasFilePath(path, file);
                if (!target) return;
                showMessage("正在解析 PDF 页面…", 1600, "info");
                try {
                    const doc = await loadCanvasPdfDoc(target);
                    if (disposed) return;
                    const total = Math.max(0, Number(doc?.numPages) || 0);
                    if (!total) {
                        showMessage("PDF 没有可导入的页面", 2400, "error");
                        return;
                    }
                    const cfg = canvasUiSettings;
                    const gap = Math.max(0, Math.round(cfg.pdfPagesGap));
                    const factor = Math.max(0.25, Math.min(4, cfg.pdfPageSizeFactor));
                    const dims: {w: number; h: number}[] = [];
                    for (let i = 1; i <= total; i++) {
                        const page = await doc.getPage(i);
                        if (disposed) return;
                        const base = page.getViewport({scale: 1});
                        let w = Math.max(60, Math.round(base.width * factor));
                        let h = Math.max(40, Math.round(base.height * factor));
                        if (cfg.maxNodeWidth > 0 && w > cfg.maxNodeWidth) {
                            const ratio = cfg.maxNodeWidth / w;
                            w = cfg.maxNodeWidth;
                            h = Math.max(40, Math.round(h * ratio));
                        }
                        dims.push({w, h});
                    }
                    const center = centerWorld(0, 0);
                    const totalH = dims.reduce((sum, d) => sum + d.h, 0) + gap * Math.max(0, dims.length - 1);
                    let y = center.y - totalH / 2;
                    const pageNodes: CanvasNode[] = dims.map((d, i) => {
                        const node: CanvasNode = {
                            id: newId("n"),
                            type: "file",
                            x: Math.round(center.x - d.w / 2),
                            y: Math.round(y),
                            width: d.w,
                            height: d.h,
                            file: file,
                            subpath: `#page=${i + 1}&pinned=true`,
                        };
                        y += d.h + gap;
                        return node;
                    });
                    data.nodes.unshift(...pageNodes);
                    selected = new Set(pageNodes.map((n) => n.id));
                    selectedEdge = null;
                    markDirty();
                    renderAll();
                    showMessage(`已将 ${pageNodes.length} 页 PDF 导入画布`, 2400, "info");
                } catch (e) {
                    showMessage(`导入 PDF 页面失败：${(e as Error)?.message || e}`, 4200, "error");
                }
            };

            const insertPdfPagesAsNodes = async (source: CanvasNode) => {
                if (readOnly || !/\.pdf$/i.test(source.file || "")) return;
                await insertPdfPagesForFile(source.file || "");
            };

            const renderNodes = () => {
                nodeLayer.innerHTML = "";
                nodeEls.clear();
                const hidden = hiddenIdsNow();
                // 分组永远垫在普通节点下面；同类型按 data.nodes 顺序叠放（右键可上移/下移/置顶/置底）
                const ordered = [...data.nodes]
                    .filter((n) => !hidden.has(n.id))
                    .sort((a, b) => (a.type === "group" ? 0 : 1) - (b.type === "group" ? 0 : 1));
                for (const node of ordered) {
                    const el = document.createElement("div");
                    el.className = `syfe-canvas__node syfe-canvas__node--${node.type}${isPdfPagePreviewNode(node) ? " syfe-canvas__node--pdfpage" : ""}${selected.has(node.id) ? " is-selected" : ""}${connectFrom === node.id ? " is-connect-from" : ""}${node.type === "group" && node.collapsed ? " is-collapsed" : ""}`;
                    el.dataset.nodeId = node.id;
                    applyStyleAttributesToElement(el, node.styleAttributes);
                    if (node.type !== "group") el.dataset.shape = node.shape || "rectangle";
                    el.dataset.border = node.border || "solid";
                    if (node.textAlign === "center" || node.textAlign === "right") el.style.textAlign = node.textAlign;
                    el.style.left = `${node.x}px`;
                    el.style.top = `${node.y}px`;
                    el.style.width = `${node.width}px`;
                    el.style.height = `${node.height}px`;
                    const color = nodeColor(node.color);
                    if (color) el.style.setProperty("--node-color", color);
                    el.innerHTML = `<div class="syfe-canvas__node-body">${renderNodeBody(node)}</div>
                        ${node.type === "group" ? "" : `<div class="syfe-canvas__resize" title="拖动缩放"></div>`}`;
                    el.addEventListener("mousedown", (ev) => beginDrag(ev, node, el));
                    el.addEventListener("contextmenu", (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (readOnly) return;
                        if (!selected.has(node.id)) {
                            selected = new Set([node.id]);
                            selectedEdge = null;
                            renderAll();
                        }
                        const menu = new Menu("syfe-canvas-node-menu");
                        menu.addItem({icon: "iconCopy", id: "duplicate", label: "复制节点", click: () => duplicateSelection()});
                        menu.addItem({icon: "iconCopy", id: "copy-nodes", label: "复制选中（Ctrl/Cmd+C）", click: () => copySelectionToClipboard()});
                        menu.addItem({icon: "iconCut", id: "cut-nodes", label: "剪切选中（Ctrl/Cmd+X）", click: () => cutSelection()});
                        if (canvasNodeClipboard?.nodes.length) {
                            menu.addItem({icon: "iconPaste", id: "paste-nodes", label: "粘贴节点（Ctrl/Cmd+V）", click: () => pasteFromClipboard()});
                        }
                        menu.addSeparator();
                        menu.addItem({icon: "iconSparkles", id: "ai-expand-node", label: "AI 扩展当前节点…", click: () => void openCanvasAiExpand()});
                        menu.addItem({icon: "iconSparkles", id: "ai-global-prompt", label: "AI 画布全局指令…", click: () => void openCanvasAiGlobalPrompt()});
                        menu.addItem({icon: "iconSparkles", id: "ai-knowledge-map", label: "AI 知识地图（[[笔记]] 转画布）…", click: () => void openCanvasAiGlobalPrompt({knowledgeMap: true})});
                        menu.addItem({icon: "iconSparkles", id: "ai-reorganize", label: "AI 整理画布布局（可回退）", click: () => void openCanvasAiGlobalPrompt({reorganize: true})});
                        menu.addItem({icon: "iconSparkles", id: "ai-article", label: "AI 生成文章（画布 → Markdown 笔记）…", click: () => void openCanvasAiDocument("article")});
                        menu.addItem({icon: "iconSparkles", id: "ai-slides", label: "AI 生成幻灯片（画布 → Markdown 笔记）…", click: () => void openCanvasAiDocument("slides")});
                        menu.addSeparator();
                        menu.addItem({icon: "iconSelect", id: "select-connected", label: "选中相连节点", click: () => expandSelection("all")});
                        menu.addItem({icon: "iconUp", id: "select-upstream", label: "选中上游（连入）节点", click: () => expandSelection("incoming")});
                        menu.addItem({icon: "iconDown", id: "select-downstream", label: "选中下游（连出）节点", click: () => expandSelection("outgoing")});
                        if (canvasUiSettings.edgeSelectionEnabled) {
                            const allConnectedEdges = data.edges.filter((e) => e.fromNode === node.id || e.toNode === node.id);
                            if (allConnectedEdges.length) {
                                const describeEdge = (e: CanvasEdge) => {
                                    const isOut = e.fromNode === node.id;
                                    const otherId = isOut ? e.toNode : e.fromNode;
                                    const other = nodeById(otherId);
                                    const otherLabel = other ? canvasNodeLabel(other) : otherId;
                                    return `${isOut ? "→" : "←"} ${otherLabel}${e.label ? ` · ${e.label}` : ""}`.replace(/\s+/g, " ").trim().slice(0, 64);
                                };
                                const edgeSubmenu = (edges: CanvasEdge[]) => edges.map((e) => ({
                                    icon: "iconLine",
                                    id: `select-edge-item-${e.id}`,
                                    label: describeEdge(e),
                                    click: () => {
                                        selected.clear();
                                        selectedEdge = e.id;
                                        renderAll();
                                    },
                                }));
                                const outgoingEdges = allConnectedEdges.filter((e) => e.fromNode === node.id);
                                const incomingEdges = allConnectedEdges.filter((e) => e.toNode === node.id);
                                menu.addItem({
                                    icon: "iconLine",
                                    id: "select-edges-connected",
                                    label: `选择相连连线（${allConnectedEdges.length}）`,
                                    type: "submenu",
                                    submenu: edgeSubmenu(allConnectedEdges),
                                });
                                if (canvasUiSettings.selectEdgeByDirection) {
                                    if (outgoingEdges.length) {
                                        menu.addItem({icon: "iconRight", id: "select-edges-outgoing", label: `选择出边（${outgoingEdges.length}）`, type: "submenu", submenu: edgeSubmenu(outgoingEdges)});
                                    }
                                    if (incomingEdges.length) {
                                        menu.addItem({icon: "iconLeft", id: "select-edges-incoming", label: `选择入边（${incomingEdges.length}）`, type: "submenu", submenu: edgeSubmenu(incomingEdges)});
                                    }
                                }
                            }
                        }
                        menu.addItem({icon: "iconCopy", id: "copy-node-style", label: "复制节点样式", click: () => copyStyleFromSelection()});
                        if (styleClipboard?.kind === "node") {
                            menu.addItem({icon: "iconPaste", id: "paste-node-style", label: "粘贴节点样式", click: () => pasteStyleToSelection()});
                        }
                        addCustomStyleMenuItems(menu, "node", Array.from(selected).map((id) => nodeById(id)).filter(Boolean));
                        menu.addItem({icon: "iconDownload", id: "export-selection-svg", label: "导出选中为 SVG", click: () => void exportSelectionImage("svg")});
                        menu.addItem({icon: "iconDownload", id: "export-selection-png", label: "导出选中为 PNG", click: () => void exportSelectionImage("png")});
                        menu.addItem({icon: "iconLayoutGrid", id: "encapsulate", label: "封装为子画布…", click: () => void encapsulateSelection()});
                        if (data.nodes.some((n) => selected.has(n.id) && n.type !== "group")) {
                            menu.addItem({icon: "iconGallery", id: "wrap-slide", label: "封装为幻灯片分组", click: () => addSlideGroup(true)});
                        }
                        if (canvasUiSettings.enableSingleNodeLinks) {
                            menu.addItem({icon: "iconRef", id: "copy-wikilink", label: "复制节点双链", click: () => void copyNodeWikilink(node)});
                        }
                        if (canvasUiSettings.enableSingleNodePopupReferenceCopy) {
                            menu.addItem({icon: "iconInclude", id: "copy-embed-ref", label: "复制节点嵌入引用", click: () => void copyNodeEmbedReference(node)});
                        }
                        menu.addItem({icon: "iconSave", id: "save-template", label: "保存为节点模板…", click: () => void saveSelectionAsTemplate()});
                        if (canvasUiSettings.showSetStartNodeInPopup) {
                            menu.addItem({icon: "iconPlay", id: "start-slide", label: rootObj.startSlideNodeId === node.id ? "取消演示起始页" : "设为演示起始页", click: () => toggleStartSlide(node)});
                        }
                        if (node.type === "file" && /\.canvas$/i.test(node.file || "")) {
                            menu.addItem({icon: "iconOpenWindow", id: "portal-toggle", label: node.portal === false ? "开启门户预览" : "关闭门户预览", click: () => {
                                node.portal = node.portal === false ? true : false;
                                markDirty();
                                renderAll();
                            }});
                        }
                        if (node.type === "file" && canvasUiSettings.autoFileNodeEdges) {
                            menu.addItem({icon: "iconRefresh", id: "sync-file-edges", label: "同步文件节点自动连线（frontmatter）", click: () => void syncAutoFileNodeEdges(true)});
                        }
                        if (node.type === "file" && /\.pdf$/i.test(node.file || "")) {
                            menu.addItem({icon: "iconEdit", id: "pdf-annotate", label: "添加 PDF 批注卡…", click: () => void (async () => {
                                const pageInput = await promptCanvasInput("PDF 批注页码", "输入 PDF 页码（从 1 开始）", "1");
                                if (pageInput === null) return;
                                const page = Math.max(1, Math.floor(Number(pageInput) || 1));
                                const note = await promptCanvasInput("PDF 批注内容", `第 ${page} 页的摘录或批注`, "");
                                if (note === null) return;
                                const created = addNode("text", {
                                    text: note.trim() || `第 ${page} 页批注`,
                                    width: 260,
                                    height: 120,
                                    pdfAnnotation: {file: node.file, page},
                                });
                                showMessage(`已添加 PDF 批注卡：${basename(node.file || "PDF")} 第 ${created.pdfAnnotation.page} 页`, 1800, "info");
                            })()});
                            if (canvasUiSettings.pdfAnnotationFeatureEnabled) {
                                const pageNum = pdfPageNumberFromSubpath(node.subpath);
                                if (pageNum) {
                                    const pinned = pdfSubpathPinned(node.subpath);
                                    menu.addItem({icon: "iconPin", id: "pdf-pin-page", label: pinned ? `取消固定 PDF 第 ${pageNum} 页预览` : `固定 PDF 第 ${pageNum} 页为页面预览`, click: () => {
                                        node.subpath = pdfSubpathWithPinned(node.subpath, !pinned);
                                        markDirty();
                                        renderAll();
                                    }});
                                }
                                menu.addItem({icon: "iconUploadAssets", id: "pdf-import-pages", label: "将整份 PDF 页面导入画布", click: () => void insertPdfPagesAsNodes(node)});
                            }
                        }
                        if (node.pdfAnnotation) {
                            menu.addItem({icon: "iconEdit", id: "pdf-edit", label: "编辑 PDF 批注内容…", click: () => void (async () => {
                                const next = await promptCanvasInput("编辑 PDF 批注内容", "批注内容", node.text || "");
                                if (next === null) return;
                                node.text = next.trim();
                                markDirty();
                                renderAll();
                            })()});
                        }
                        if (node.type === "group") {
                            menu.addItem({icon: "iconFoldUnFold", id: "collapse", label: node.collapsed ? "展开分组" : "折叠分组", click: () => toggleGroupCollapsed(node.id)});
                        }
                        if (selected.size === 1) {
                            if (node.type !== "group") {
                                menu.addItem({
                                    icon: "iconCopy",
                                    id: "clone-node", label: "克隆节点", type: "submenu",
                                    submenu: [
                                        {icon: "iconRight", id: "clone-right", label: "向右克隆", click: () => cloneNodeDirection(node, "right")},
                                        {icon: "iconLeft", id: "clone-left", label: "向左克隆", click: () => cloneNodeDirection(node, "left")},
                                        {icon: "iconDown", id: "clone-down", label: "向下克隆", click: () => cloneNodeDirection(node, "down")},
                                        {icon: "iconUp", id: "clone-up", label: "向上克隆", click: () => cloneNodeDirection(node, "up")},
                                    ],
                                });
                                menu.addItem({
                                    icon: "iconScale",
                                    id: "resize-node", label: "扩展 / 收窄节点", type: "submenu",
                                    submenu: [
                                        {icon: "iconRight", id: "resize-right", label: `向右扩展 (+${canvasUiSettings.expandNodeStepSize}px)`, click: () => resizeNodeByDirection(node, "right")},
                                        {icon: "iconLeft", id: "resize-left", label: `向左收窄 (-${canvasUiSettings.expandNodeStepSize}px)`, click: () => resizeNodeByDirection(node, "left")},
                                        {icon: "iconDown", id: "resize-down", label: `向下扩展 (+${canvasUiSettings.expandNodeStepSize}px)`, click: () => resizeNodeByDirection(node, "down")},
                                        {icon: "iconUp", id: "resize-up", label: `向上收窄 (-${canvasUiSettings.expandNodeStepSize}px)`, click: () => resizeNodeByDirection(node, "up")},
                                    ],
                                });
                            }
                            if (node.type === "text") {
                                menu.addItem({icon: "iconHeight", id: "auto-height", label: node.autoResize ? "关闭文本自动适应" : "自动适应文本高度", click: () => toggleAutoHeight(node.id)});
                            }
                            menu.addItem({icon: "iconScale", id: "aspect", label: "设置宽高比…", click: () => void promptAspectRatio(node.id)});
                            if (node.type === "text") {
                                menu.addItem({icon: "iconAlignLeft", id: "text-align-left", label: "文本对齐：左对齐", click: () => { delete node.textAlign; markDirty(); renderAll(); }});
                                menu.addItem({icon: "iconAlignCenter", id: "text-align-center", label: "文本对齐：居中", click: () => { node.textAlign = "center"; markDirty(); renderAll(); }});
                                menu.addItem({icon: "iconAlignRight", id: "text-align-right", label: "文本对齐：右对齐", click: () => { node.textAlign = "right"; markDirty(); renderAll(); }});
                            }
                            menu.addItem({icon: "iconLine", id: "border-solid", label: "边框：实线", click: () => { delete node.border; markDirty(); renderAll(); }});
                            menu.addItem({icon: "iconLine", id: "border-dashed", label: "边框：虚线", click: () => { node.border = "dashed"; markDirty(); renderAll(); }});
                            menu.addItem({icon: "iconLine", id: "border-dotted", label: "边框：点线", click: () => { node.border = "dotted"; markDirty(); renderAll(); }});
                            menu.addItem({icon: "iconEyeoff", id: "border-invisible", label: "边框：隐藏", click: () => { node.border = "invisible"; markDirty(); renderAll(); }});
                            menu.addItem({icon: "iconScale", id: "breakpoint", label: node.breakpoint ? "修改缩放断点…" : "设置缩放断点…", click: () => void (async () => {
                                const input = await promptCanvasInput("设置缩放断点", "缩放低于此值时隐藏节点内容（如 0.6），留空取消断点", node.breakpoint ? String(node.breakpoint) : "");
                                if (input === null) return;
                                const trimmed = input.trim();
                                if (!trimmed) {
                                    delete node.breakpoint;
                                } else {
                                    const value = Number(trimmed);
                                    if (!Number.isFinite(value) || value <= 0 || value > 4) {
                                        showMessage("缩放断点需为 0–4 之间的数字，例如 0.6", 2400, "error");
                                        return;
                                    }
                                    node.breakpoint = value;
                                }
                                markDirty();
                                renderAll();
                            })()});
                        }
                        if (selected.size > 1) {
                            menu.addItem({icon: "iconMove", id: "flip-h", label: "水平翻转选区", click: () => flipSelection("h")});
                            menu.addItem({icon: "iconMove", id: "flip-v", label: "垂直翻转选区", click: () => flipSelection("v")});
                            menu.addItem({icon: "iconAlignLeft", id: "align-left", label: "对齐：左边缘", click: () => alignSelection("left")});
                            menu.addItem({icon: "iconAlignCenter", id: "align-hcenter", label: "对齐：水平居中", click: () => alignSelection("hcenter")});
                            menu.addItem({icon: "iconAlignRight", id: "align-right", label: "对齐：右边缘", click: () => alignSelection("right")});
                            menu.addItem({icon: "iconAlignTop", id: "align-top", label: "对齐：顶边", click: () => alignSelection("top")});
                            menu.addItem({icon: "iconAlignMiddle", id: "align-vcenter", label: "对齐：垂直居中", click: () => alignSelection("vcenter")});
                            menu.addItem({icon: "iconAlignBottom", id: "align-bottom", label: "对齐：底边", click: () => alignSelection("bottom")});
                            if (selectionRootNodes().length >= 3) {
                                menu.addItem({icon: "iconSpreadEven", id: "dist-h", label: "等距分布：水平", click: () => distributeSelection("h")});
                                menu.addItem({icon: "iconSpreadOdd", id: "dist-v", label: "等距分布：垂直", click: () => distributeSelection("v")});
                            }
                        }
                        if (selectionRootNodes().some((n) => n.type !== "group")) {
                            menu.addItem({icon: "iconGroups", id: "group-selection", label: "编组选中节点（Ctrl/Cmd+G）", click: () => groupSelection()});
                        }
                        if (selected.has(node.id) && node.type === "group") {
                            menu.addItem({icon: "iconGroups", id: "ungroup-selection", label: "取消编组（Ctrl/Cmd+Shift+G）", click: () => ungroupSelection()});
                        }
                        if (canvasUiSettings.zOrderingControlShowOneLayerShiftOptions) {
                            menu.addItem({icon: "iconUp", id: "front", label: "上移一层", click: () => reorderSelection("forward")});
                            menu.addItem({icon: "iconDown", id: "back", label: "下移一层", click: () => reorderSelection("backward")});
                        }
                        menu.addItem({icon: "iconMax", id: "top", label: "置顶", click: () => reorderSelection("top")});
                        menu.addItem({icon: "iconMin", id: "bottom", label: "置底", click: () => reorderSelection("bottom")});
                        menu.open({x: ev.clientX, y: ev.clientY});
                    });
                    el.addEventListener("dblclick", (ev) => {
                        ev.stopPropagation();
                        if (readOnly && (node.type === "text" || node.type === "group")) return;
                        if (node.type === "text" && node.pdfAnnotation) {
                            if (node.pdfAnnotation.file) openCanvasFile(plugin, path, node.pdfAnnotation.file);
                            return;
                        }
                        if (node.type === "text") {
                            startEditText(node, el);
                        } else if (node.type === "file" && node.file) {
                            openCanvasFile(plugin, path, node.file);
                        } else if (node.type === "link" && node.url) {
                            window.open(node.url, "_blank", "noopener,noreferrer");
                        } else if (node.type === "group") {
                            void promptCanvasInput("编辑分组标签", "分组名称", node.label || "").then((v) => {
                                if (v === null) return;
                                node.label = v;
                                markDirty();
                                renderAll();
                            });
                        }
                    });
                    const collapseBtn = el.querySelector(".syfe-canvas__collapse") as HTMLElement | null;
                    if (collapseBtn) {
                        collapseBtn.addEventListener("mousedown", (ev) => ev.stopPropagation());
                        collapseBtn.addEventListener("pointerdown", (ev) => ev.stopPropagation());
                        collapseBtn.addEventListener("click", (ev) => {
                            ev.stopPropagation();
                            ev.preventDefault();
                            if (readOnly) return;
                            toggleGroupCollapsed(node.id);
                        });
                    }
                    const resize = el.querySelector(".syfe-canvas__resize") as HTMLElement | null;
                    if (resize) resize.addEventListener("pointerdown", (ev) => beginResize(ev, node, el));
                    nodeLayer.appendChild(el);
                    nodeEls.set(node.id, el);
                    const portalEl = el.querySelector(".syfe-canvas__portal") as HTMLElement | null;
                    if (portalEl) void hydratePortalPreview(node, portalEl);
                    const pdfPageEl = el.querySelector(".syfe-canvas__pdf-page") as HTMLElement | null;
                    if (pdfPageEl) void hydratePdfPagePreview(node, pdfPageEl);
                }
            };

            syncNodeBreakpoints = () => {
                nodeEls.forEach((el, id) => {
                    const n = nodeById(id);
                    let bp = Number(n?.breakpoint);
                    if ((!Number.isFinite(bp) || bp <= 0) && canvasUiSettings.variableBreakpointFeatureEnabled) {
                        const rawBp = window.getComputedStyle(el).getPropertyValue("--variable-breakpoint").trim();
                        const parsed = parseFloat(rawBp);
                        if (Number.isFinite(parsed) && parsed > 0) bp = parsed;
                    }
                    el.classList.toggle("is-below-breakpoint", Number.isFinite(bp) && bp > 0 && zoom < bp);
                });
            };

            const renderAll = () => {
                renderNodes();
                renderEdges();
                const single = selected.size === 1 ? nodeById(Array.from(selected)[0]) : null;
                const edge = selectedEdge ? data.edges.find((e) => e.id === selectedEdge) : null;
                const currentColor = single ? (single.color || "") : (edge?.color || "");
                colorSel.value = COLOR_PRESETS.some((c) => c.id === currentColor) ? currentColor : "";
                connectBtn.classList.toggle("is-active", connectMode);
                if (focusBtn) {
                    focusBtn.classList.toggle("is-active", focusMode);
                    focusBtn.textContent = focusMode ? "退出聚焦" : "聚焦";
                    focusBtn.title = focusMode ? "当前处于聚焦模式：只显示选中节点及其直接连线节点（Esc 或点击退出）" : "聚焦：只显示选中节点及其直接相连的节点（Esc 退出）";
                }
                if (lockZoomBtn) {
                    lockZoomBtn.classList.toggle("is-active", lockZoom);
                    lockZoomBtn.textContent = lockZoom ? "已锁缩放" : "锁缩放";
                }
                if (lockPanBtn) {
                    lockPanBtn.classList.toggle("is-active", lockPan);
                    lockPanBtn.textContent = lockPan ? "已锁平移" : "锁平移";
                }
                if (readonlyBtn) {
                    readonlyBtn.classList.toggle("is-active", readOnly);
                    readonlyBtn.textContent = readOnly ? "退出只读" : "只读";
                }
                canvasRoot?.classList.toggle("is-readonly", readOnly);
                canvasRoot?.classList.toggle("is-hide-grid", readOnly && canvasUiSettings.hideGridWhenReadonly);
                if (copyStyleBtn) copyStyleBtn.disabled = !selected.size && !selectedEdge;
                if (pasteStyleBtn) {
                    pasteStyleBtn.disabled = !styleClipboard || (styleClipboard.kind === "node" ? !selected.size : !selectedEdge);
                    pasteStyleBtn.title = styleClipboard
                        ? (styleClipboard.kind === "node" ? "把已复制的节点样式（颜色/形状）粘贴到选中节点" : "把已复制的连线样式粘贴到选中连线")
                        : "先复制一个节点或连线的样式";
                }
                if (nodeShapeSel) {
                    nodeShapeSel.disabled = !single || single.type === "group";
                    nodeShapeSel.value = single && single.shape ? single.shape : "rectangle";
                }
                if (edgeHighlightSel) edgeHighlightSel.value = edgeHighlightMode;
                syncNodeBreakpoints();
            };

            // ===== 工具栏动作 =====
            const addNode = (type: CanvasNodeType, patch: Partial<CanvasNode> = {}) => {
                const cfg = canvasUiSettings;
                let w = patch.width ?? (type === "group" ? 420 : type === "file" ? cfg.fileWidth : type === "text" ? cfg.textWidth : 220);
                if ((type === "text" || type === "file") && cfg.maxNodeWidth > 0) w = Math.min(w, cfg.maxNodeWidth);
                const h = patch.height ?? (type === "group" ? 280 : type === "file" ? cfg.fileHeight : type === "text" ? cfg.textHeight : 110);
                const pos = selected.size
                    ? (() => {
                        const ns = Array.from(selected).map(nodeById).filter(Boolean) as CanvasNode[];
                        const maxX = Math.max(...ns.map((n) => n.x + n.width));
                        const minY = Math.min(...ns.map((n) => n.y));
                        return {x: maxX + 40, y: minY};
                    })()
                    : centerWorld(w, h);
                const alignPos = (v: number) => cfg.alignNewNodesToGrid ? Math.round(v / GRID) * GRID : Math.round(v);
                const node: CanvasNode = {id: newId("n"), type, x: alignPos(pos.x), y: alignPos(pos.y), width: w, height: h, ...patch};
                if (type === "text" && node.color === undefined && cfg.defaultTextColor) node.color = cfg.defaultTextColor;
                if (type === "text") {
                    if (node.shape === undefined && cfg.defaultTextShape !== "rectangle") node.shape = cfg.defaultTextShape;
                    if (node.border === undefined && cfg.defaultTextBorder !== "solid") node.border = cfg.defaultTextBorder;
                    if (node.textAlign === undefined && cfg.defaultTextAlign !== "left") node.textAlign = cfg.defaultTextAlign;
                    const styleDefaults = cfg.defaultTextNodeStyleAttributes || {};
                    if (Object.keys(styleDefaults).length) {
                        node.styleAttributes = {...styleDefaults, ...(node.styleAttributes && typeof node.styleAttributes === "object" ? node.styleAttributes : {})};
                    }
                }
                if (type === "text" && cfg.autoResizeByDefault && !node.autoResize) {
                    node.autoResize = true;
                    node.height = canvasAutoResizeHeight(node);
                }
                data.nodes.push(node);
                selected = new Set([node.id]);
                selectedEdge = null;
                markDirty();
                renderAll();
                return node;
            };

            /** 读取文件节点 frontmatter 中配置的双链目标，为画布中已存在的文件节点补充连线。 */
            const syncAutoFileNodeEdges = async (announce = false): Promise<number> => {
                if (readOnly) return 0;
                const key = canvasUiSettings.autoFileNodeEdgesKey || "canvas-edges";
                const fileNodes = data.nodes.filter((n) => n.type === "file" && n.file);
                if (fileNodes.length < 2) return 0;
                const targetsByNode = new Map<string, string[]>();
                await Promise.all(fileNodes.map(async (n) => {
                    const targetPath = resolveCanvasFilePath(path, n.file || "");
                    try {
                        const text = await readTextFile(targetPath);
                        targetsByNode.set(n.id, parseFrontmatterLinkTargets(text, key));
                    } catch {
                        targetsByNode.set(n.id, []);
                    }
                }));
                if (disposed) return 0;
                let added = 0;
                const alreadyConnected = (a: string, b: string) => data.edges.some((e) => (e.fromNode === a && e.toNode === b) || (e.fromNode === b && e.toNode === a));
                for (const src of fileNodes) {
                    const targets = targetsByNode.get(src.id) || [];
                    for (const target of targets) {
                        for (const dst of fileNodes) {
                            if (dst.id === src.id || !canvasLinkTargetMatchesNode(target, dst.file || "")) continue;
                            if (alreadyConnected(src.id, dst.id)) continue;
                            const dir = canvasUiSettings.defaultEdgeDirection;
                            const edge: CanvasEdge = {
                                id: newId("e"),
                                fromNode: src.id,
                                fromSide: "right",
                                toNode: dst.id,
                                toSide: "left",
                                fromEnd: dir === "bi" ? "arrow" : "none",
                                toEnd: dir === "none" ? "none" : "arrow",
                            };
                            if (canvasUiSettings.defaultEdgeFloating) edge.floating = true;
                            if (canvasUiSettings.defaultEdgeLineStyle !== "solid") edge.lineStyle = canvasUiSettings.defaultEdgeLineStyle;
                            if (canvasUiSettings.defaultEdgeShape !== "auto") edge.shape = canvasUiSettings.defaultEdgeShape;
                            if (canvasUiSettings.defaultEdgeColor) edge.color = canvasUiSettings.defaultEdgeColor;
                            data.edges.push(edge);
                            added++;
                        }
                    }
                }
                if (added) {
                    markDirty();
                    renderAll();
                    if (announce) showMessage(`已根据 frontmatter 自动补充 ${added} 条文件节点连线`, 2400, "info");
                } else if (announce) {
                    showMessage("文件节点自动连线：没有需要补充的连线", 1800, "info");
                }
                return added;
            };

            const applyCustomStyleUpdates = (kind: "node" | "edge", attrs: CanvasCustomStyleAttribute[], values: Record<string, string | null>) => {
                if (readOnly) return;
                const nodes = kind === "node" ? (Array.from(selected).map((id) => nodeById(id)).filter(Boolean) as CanvasNode[]) : [];
                const edges = kind === "edge" ? (() => {
                    const ids = activeSelectedEdgeIds();
                    return ids.size ? data.edges.filter((e) => ids.has(e.id)) : [];
                })() : [];
                const targets: any[] = [...nodes, ...edges];
                let changed = false;
                for (const attr of attrs) {
                    const val = values[attr.key];
                    for (const target of targets) {
                        if (kind === "node" && attr.nodeTypes && !attr.nodeTypes.includes(target.type)) continue;
                        const sa = target.styleAttributes && typeof target.styleAttributes === "object" ? {...target.styleAttributes} : {};
                        if (val === null || val === undefined || val === "") delete sa[attr.key];
                        else sa[attr.key] = val;
                        if (Object.keys(sa).length) target.styleAttributes = sa;
                        else delete target.styleAttributes;
                        changed = true;
                    }
                }
                if (changed) {
                    markDirty();
                    renderAll();
                }
            };

            const addCustomStyleMenuItems = (menu: Menu, kind: "node" | "edge", targets: any[]) => {
                const attrs = getCustomCanvasStyleAttributes(kind);
                if (!attrs.length) return;
                const nodeTypes = new Set(targets.filter((t) => t && t.type).map((t) => t.type));
                const available = attrs.filter((attr) => kind === "edge" || !attr.nodeTypes || attr.nodeTypes.some((t) => nodeTypes.has(t)));
                if (!available.length) return;
                if (canvasUiSettings.combineCustomStylesInDropdown) {
                    menu.addItem({
                        icon: "iconSettings",
                        id: "custom-styles-dialog",
                        label: "自定义样式…",
                        click: () => void (async () => {
                            const first = targets[0] as any;
                            const current = first?.styleAttributes && typeof first.styleAttributes === "object" ? first.styleAttributes : {};
                            const values = await openCanvasCustomStyleDialog(kind === "node" ? "节点自定义样式" : "连线自定义样式", available, current);
                            if (!values) return;
                            applyCustomStyleUpdates(kind, available, values);
                        })(),
                    });
                    return;
                }
                for (const attr of available) {
                    const firstVal = targets.map((t) => t?.styleAttributes?.[attr.key]).find((v) => v !== undefined);
                    const currentOpt = attr.options.find((o) => (firstVal === undefined || firstVal === null || firstVal === "" ? o.value === null : o.value === String(firstVal)))
                        || attr.options.find((o) => o.value === null)
                        || attr.options[0];
                    menu.addItem({
                        icon: "iconTheme",
                        id: `custom-style-${attr.key}`,
                        label: `样式 · ${attr.label}：${currentOpt.label}`,
                        click: () => {
                            const idx = attr.options.findIndex((o) => o === currentOpt);
                            const next = attr.options[(idx + 1) % attr.options.length];
                            const vals: Record<string, string | null> = {};
                            vals[attr.key] = next.value;
                            applyCustomStyleUpdates(kind, [attr], vals);
                        },
                    });
                }
            };

            const deleteSelection = () => {
                if (readOnly) return;
                const edgeIds = activeSelectedEdgeIds();
                if (edgeIds.size) {
                    data.edges = data.edges.filter((e) => !edgeIds.has(e.id));
                    selectedEdge = null;
                    selectedEdgeGroup = [];
                    markDirty();
                    renderAll();
                    return;
                }
                if (!selected.size) return;
                const ids = new Set(selected);
                data.nodes = data.nodes.filter((n) => !ids.has(n.id));
                data.edges = data.edges.filter((e) => !ids.has(e.fromNode) && !ids.has(e.toNode));
                selected = new Set();
                markDirty();
                renderAll();
            };

            /** 复制选中节点（选中分组时连同组内节点一起复制）并克隆两端都在选区内的连线，偏移 32px。 */
            const duplicateSelection = () => {
                if (!selected.size) return;
                const sourceIds = new Set<string>();
                for (const id of selected) {
                    const n = nodeById(id);
                    if (!n) continue;
                    sourceIds.add(id);
                    if (n.type === "group") {
                        if (n.collapsed && Array.isArray(n.collapsedChildren)) {
                            for (const cid of n.collapsedChildren) sourceIds.add(String(cid));
                        } else {
                            for (const other of data.nodes) {
                                if (other.type !== "group" && canvasNodeInsideGroup(n, other)) sourceIds.add(other.id);
                            }
                        }
                    }
                }
                const idMap = new Map<string, string>();
                const clones: CanvasNode[] = [];
                const offset = 32;
                for (const id of sourceIds) {
                    const n = nodeById(id);
                    if (!n) continue;
                    const cloneId = newId("n");
                    idMap.set(id, cloneId);
                    clones.push({...n, id: cloneId, x: Math.round(n.x + offset), y: Math.round(n.y + offset)});
                }
                if (!clones.length) return;
                for (const clone of clones) {
                    if (clone.type === "group" && clone.collapsed && Array.isArray(clone.collapsedChildren)) {
                        clone.collapsedChildren = clone.collapsedChildren.map((id: any) => idMap.get(String(id)) || String(id));
                    }
                }
                data.nodes.push(...clones);
                for (const edge of [...data.edges]) {
                    const from = idMap.get(edge.fromNode);
                    const to = idMap.get(edge.toNode);
                    if (from && to) {
                        data.edges.push({...edge, id: newId("e"), fromNode: from, toNode: to});
                    }
                }
                selected = new Set(clones.map((n) => n.id));
                selectedEdge = null;
                markDirty();
                renderAll();
            };

            /** 选中节点 + 选中分组内的子节点 id 集合（复制/剪切复用）。 */
            const collectSelectedIds = (): Set<string> => {
                const ids = new Set<string>();
                for (const id of selected) {
                    const n = nodeById(id);
                    if (!n) continue;
                    ids.add(id);
                    if (n.type === "group") {
                        if (n.collapsed && Array.isArray(n.collapsedChildren)) {
                            for (const cid of n.collapsedChildren) ids.add(String(cid));
                        } else {
                            for (const other of data.nodes) {
                                if (other.type !== "group" && canvasNodeInsideGroup(n, other)) ids.add(other.id);
                            }
                        }
                    }
                }
                return ids;
            };

            const copySelectionToClipboard = (silent = false): boolean => {
                if (!selected.size) return false;
                const ids = collectSelectedIds();
                const nodes = data.nodes.filter((n) => ids.has(n.id));
                if (!nodes.length) return false;
                const edges = data.edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode));
                canvasNodeClipboard = JSON.parse(JSON.stringify({nodes, edges})) as {nodes: CanvasNode[]; edges: CanvasEdge[]};
                if (!silent) showMessage(`已复制 ${nodes.length} 个节点（Ctrl/Cmd+V 粘贴）`, 1600, "info");
                return true;
            };

            const cutSelection = () => {
                if (readOnly) return;
                if (!copySelectionToClipboard(true)) return;
                const count = collectSelectedIds().size;
                deleteSelection();
                showMessage(`已剪切 ${count} 个节点（Ctrl/Cmd+V 粘贴）`, 1600, "info");
            };

            const pasteFromClipboard = () => {
                if (readOnly || !canvasNodeClipboard?.nodes.length) return;
                const clip = JSON.parse(JSON.stringify(canvasNodeClipboard)) as {nodes: CanvasNode[]; edges: CanvasEdge[]};
                const offset = 32;
                const idMap = new Map<string, string>();
                const clones: CanvasNode[] = [];
                for (const n of clip.nodes) {
                    const cloneId = newId("n");
                    idMap.set(String(n.id), cloneId);
                    clones.push({...n, id: cloneId, x: Math.round(Number(n.x) + offset), y: Math.round(Number(n.y) + offset)});
                }
                if (!clones.length) return;
                for (const clone of clones) {
                    if (clone.type === "group" && clone.collapsed && Array.isArray(clone.collapsedChildren)) {
                        clone.collapsedChildren = clone.collapsedChildren.map((id: any) => idMap.get(String(id)) || String(id));
                    }
                }
                data.nodes.push(...clones);
                for (const edge of clip.edges) {
                    const from = idMap.get(edge.fromNode);
                    const to = idMap.get(edge.toNode);
                    if (from && to) data.edges.push({...edge, id: newId("e"), fromNode: from, toNode: to});
                }
                // 连续粘贴时每次再偏移 32px，避免完全重叠
                for (const n of canvasNodeClipboard.nodes) {
                    n.x = Math.round(Number(n.x) + offset);
                    n.y = Math.round(Number(n.y) + offset);
                }
                selected = new Set(clones.map((n) => n.id));
                selectedEdge = null;
                markDirty();
                renderAll();
                showMessage(`已粘贴 ${clones.length} 个节点`, 1400, "info");
            };

            /** 选区里的顶层节点：选中分组内的子节点不单独参与对齐/分布，避免二次移动。 */
            const selectionRootNodes = (): CanvasNode[] => {
                const picked = data.nodes.filter((n) => selected.has(n.id));
                const groups = picked.filter((n) => n.type === "group");
                return picked.filter((n) => {
                    if (n.type === "group") return true;
                    return !groups.some((g) => {
                        if (g.collapsed && Array.isArray(g.collapsedChildren) && g.collapsedChildren.map(String).includes(n.id)) return true;
                        return canvasNodeInsideGroup(g, n);
                    });
                });
            };

            const moveNodeWithChildren = (n: CanvasNode, dx: number, dy: number) => {
                if (!dx && !dy) return;
                n.x = Math.round(n.x + dx);
                n.y = Math.round(n.y + dy);
                if (n.type !== "group") return;
                const childIds = new Set<string>();
                if (n.collapsed && Array.isArray(n.collapsedChildren)) {
                    for (const cid of n.collapsedChildren) childIds.add(String(cid));
                } else {
                    for (const other of data.nodes) {
                        if (other.type !== "group" && canvasNodeInsideGroup(n, other)) childIds.add(other.id);
                    }
                }
                for (const cid of childIds) {
                    const c = nodeById(cid);
                    if (c && c.id !== n.id) {
                        c.x = Math.round(c.x + dx);
                        c.y = Math.round(c.y + dy);
                    }
                }
            };

            const alignSelection = (mode: "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom") => {
                const roots = selectionRootNodes();
                if (roots.length < 2) {
                    showMessage("先选中至少两个节点再对齐", 1500, "info");
                    return;
                }
                const minX = Math.min(...roots.map((n) => n.x));
                const maxX = Math.max(...roots.map((n) => n.x + n.width));
                const minY = Math.min(...roots.map((n) => n.y));
                const maxY = Math.max(...roots.map((n) => n.y + n.height));
                for (const n of roots) {
                    let dx = 0;
                    let dy = 0;
                    if (mode === "left") dx = minX - n.x;
                    else if (mode === "hcenter") dx = (minX + maxX) / 2 - (n.x + n.width / 2);
                    else if (mode === "right") dx = maxX - (n.x + n.width);
                    else if (mode === "top") dy = minY - n.y;
                    else if (mode === "vcenter") dy = (minY + maxY) / 2 - (n.y + n.height / 2);
                    else dy = maxY - (n.y + n.height);
                    moveNodeWithChildren(n, dx, dy);
                }
                markDirty();
                renderAll();
            };

            const distributeSelection = (axis: "h" | "v") => {
                const roots = selectionRootNodes();
                if (roots.length < 3) {
                    showMessage("先选中至少三个节点再等距分布", 1500, "info");
                    return;
                }
                const sorted = [...roots].sort((a, b) => axis === "h" ? a.x - b.x : a.y - b.y);
                if (axis === "h") {
                    const totalSize = sorted.reduce((s, n) => s + n.width, 0);
                    const first = sorted[0];
                    const last = sorted[sorted.length - 1];
                    const span = (last.x + last.width) - first.x;
                    const gap = (span - totalSize) / (sorted.length - 1);
                    let cursor = first.x + first.width + gap;
                    for (let i = 1; i < sorted.length - 1; i++) {
                        const n = sorted[i];
                        const dx = Math.round(cursor) - n.x;
                        moveNodeWithChildren(n, dx, 0);
                        cursor += n.width + gap;
                    }
                } else {
                    const totalSize = sorted.reduce((s, n) => s + n.height, 0);
                    const first = sorted[0];
                    const last = sorted[sorted.length - 1];
                    const span = (last.y + last.height) - first.y;
                    const gap = (span - totalSize) / (sorted.length - 1);
                    let cursor = first.y + first.height + gap;
                    for (let i = 1; i < sorted.length - 1; i++) {
                        const n = sorted[i];
                        const dy = Math.round(cursor) - n.y;
                        moveNodeWithChildren(n, 0, dy);
                        cursor += n.height + gap;
                    }
                }
                markDirty();
                renderAll();
            };

            const cloneNodeDirection = (node: CanvasNode, direction: "left" | "right" | "up" | "down") => {
                if (readOnly || node.type === "group") return;
                const margin = Math.max(0, Math.round(canvasUiSettings.cloneNodeMargin));
                const dx = direction === "left" ? -(node.width + margin) : direction === "right" ? node.width + margin : 0;
                const dy = direction === "up" ? -(node.height + margin) : direction === "down" ? node.height + margin : 0;
                const clone: CanvasNode = JSON.parse(JSON.stringify(node));
                clone.id = newId("n");
                clone.x = Math.round(node.x + dx);
                clone.y = Math.round(node.y + dy);
                delete clone.collapsedChildren;
                data.nodes.push(clone);
                selected = new Set([clone.id]);
                selectedEdge = null;
                markDirty();
                if (canvasUiSettings.zoomToClonedNode) focusNodeById(clone.id);
                else renderAll();
                showMessage(`已向${direction === "left" ? "左" : direction === "right" ? "右" : direction === "up" ? "上" : "下"}克隆节点`, 1400, "info");
            };

            const resizeNodeByDirection = (node: CanvasNode, direction: "left" | "right" | "up" | "down") => {
                if (readOnly) return;
                const step = Math.max(1, Math.min(200, Math.round(canvasUiSettings.expandNodeStepSize)));
                const minSize = Math.max(40, Math.round(canvasUiSettings.minNodeSize));
                if (direction === "right") node.width = Math.min(4000, Math.round(node.width + step));
                else if (direction === "left") node.width = Math.max(minSize, Math.round(node.width - step));
                else if (direction === "down") node.height = Math.min(4000, Math.round(node.height + step));
                else node.height = Math.max(minSize, Math.round(node.height - step));
                markDirty();
                renderAll();
                showMessage(direction === "right" ? `节点宽度 +${step}px` : direction === "left" ? `节点宽度 -${step}px` : direction === "down" ? `节点高度 +${step}px` : `节点高度 -${step}px`, 1200, "info");
            };

            /** 按方向导航到最近的节点（参考 advanced-canvas navigate）：优先与当前节点在垂直方向有重叠的候选。 */
            const navigateNodeDirection = (direction: "left" | "right" | "up" | "down") => {
                if (!selected.size) {
                    showMessage("请先选中一个节点后再按方向导航", 1600, "info");
                    return;
                }
                const current = nodeById(Array.from(selected)[0]);
                if (!current) return;
                const hidden = hiddenCanvasNodeIds(data);
                const candidates = data.nodes.filter((n) => n.id !== current.id && n.type !== "group" && !hidden.has(n.id));
                if (!candidates.length) {
                    showMessage("没有可导航的节点", 1400, "info");
                    return;
                }
                const overlap = (a1: number, a2: number, b1: number, b2: number) => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
                let best: CanvasNode | null = null;
                let bestScore = Infinity;
                for (const cand of candidates) {
                    let primary = 0;
                    let cross = 0;
                    let overlapSize = 0;
                    if (direction === "right") {
                        primary = cand.x - (current.x + current.width);
                        overlapSize = overlap(current.y, current.y + current.height, cand.y, cand.y + cand.height);
                        cross = Math.abs((cand.y + cand.height / 2) - (current.y + current.height / 2));
                    } else if (direction === "left") {
                        primary = current.x - (cand.x + cand.width);
                        overlapSize = overlap(current.y, current.y + current.height, cand.y, cand.y + cand.height);
                        cross = Math.abs((cand.y + cand.height / 2) - (current.y + current.height / 2));
                    } else if (direction === "down") {
                        primary = cand.y - (current.y + current.height);
                        overlapSize = overlap(current.x, current.x + current.width, cand.x, cand.x + cand.width);
                        cross = Math.abs((cand.x + cand.width / 2) - (current.x + current.width / 2));
                    } else {
                        primary = current.y - (cand.y + cand.height);
                        overlapSize = overlap(current.x, current.x + current.width, cand.x, cand.x + cand.width);
                        cross = Math.abs((cand.x + cand.width / 2) - (current.x + current.width / 2));
                    }
                    if (primary < -1) continue;
                    const score = Math.max(0, primary) + cross * 0.6 + (overlapSize > 0 ? 0 : 2000);
                    if (score < bestScore) {
                        bestScore = score;
                        best = cand;
                    }
                }
                if (!best) {
                    showMessage(`该方向没有可导航的节点`, 1400, "info");
                    return;
                }
                selected = new Set([best.id]);
                selectedEdge = null;
                focusNodeById(best.id);
                showMessage(`已导航到节点：${staticNodeLabel(best)}`, 1300, "info");
            };

            const addSlideGroup = (wrapSelected: boolean) => {
                if (readOnly) return;
                const cfg = canvasUiSettings;
                const defaultW = Math.max(320, Math.min(4000, Math.round(cfg.slideWidth)));
                const defaultH = Math.max(180, Math.min(4000, Math.round(cfg.slideHeight)));
                const aspect = defaultW / defaultH;
                const picked = wrapSelected ? data.nodes.filter((n) => selected.has(n.id) && n.type !== "group") : [];
                let x = 0, y = 0, w = defaultW, h = defaultH;
                if (picked.length) {
                    const pad = Math.max(0, Math.min(200, Math.round(cfg.wrapInSlidePadding)));
                    const minX = Math.min(...picked.map((n) => n.x)) - pad;
                    const minY = Math.min(...picked.map((n) => n.y)) - pad;
                    const maxX = Math.max(...picked.map((n) => n.x + n.width)) + pad;
                    const maxY = Math.max(...picked.map((n) => n.y + n.height)) + pad;
                    const bw = Math.max(40, maxX - minX);
                    const bh = Math.max(40, maxY - minY);
                    if (bw / bh > aspect) {
                        w = Math.round(bw);
                        h = Math.round(bw / aspect);
                    } else {
                        h = Math.round(bh);
                        w = Math.round(bh * aspect);
                    }
                    const cx = (minX + maxX) / 2;
                    const cy = (minY + maxY) / 2;
                    x = Math.round(cx - w / 2);
                    y = Math.round(cy - h / 2);
                } else {
                    const pos = centerWorld(w, h);
                    x = Math.round(pos.x);
                    y = Math.round(pos.y);
                }
                const isFirst = !rootObj.startSlideNodeId || !nodeById(String(rootObj.startSlideNodeId));
                const group: CanvasNode = {
                    id: newId("n"),
                    type: "group",
                    x,
                    y,
                    width: w,
                    height: h,
                    label: isFirst ? "幻灯片 · 起始页" : "幻灯片",
                };
                if (isFirst) rootObj.startSlideNodeId = group.id;
                data.nodes.unshift(group);
                selected = new Set([group.id]);
                selectedEdge = null;
                markDirty();
                renderAll();
                showMessage(picked.length ? `已封装为幻灯片分组（${picked.length} 个节点）` : `已新建幻灯片分组（${w}×${h}）`, 1800, "info");
            };

            const groupSelection = () => {
                if (readOnly) return;
                const nodes = data.nodes.filter((n) => selected.has(n.id) && n.type !== "group");
                if (!nodes.length) {
                    showMessage("先选中至少一个非分组节点再编组（Ctrl/Cmd+G）", 1600, "info");
                    return;
                }
                const pad = 40;
                const minX = Math.min(...nodes.map((n) => n.x));
                const minY = Math.min(...nodes.map((n) => n.y));
                const maxX = Math.max(...nodes.map((n) => n.x + n.width));
                const maxY = Math.max(...nodes.map((n) => n.y + n.height));
                const group: CanvasNode = {
                    id: newId("n"),
                    type: "group",
                    x: snapVal(minX - pad),
                    y: snapVal(minY - pad),
                    width: Math.max(120, Math.round(maxX - minX + pad * 2)),
                    height: Math.max(80, Math.round(maxY - minY + pad * 2)),
                    label: "分组",
                };
                data.nodes.unshift(group);
                selected = new Set([group.id]);
                selectedEdge = null;
                markDirty();
                renderAll();
                showMessage(`已将 ${nodes.length} 个节点编组`, 1400, "info");
            };

            const ungroupSelection = () => {
                if (readOnly) return;
                const groups = data.nodes.filter((n) => selected.has(n.id) && n.type === "group");
                if (!groups.length) {
                    showMessage("先选中一个分组再取消编组（Ctrl/Cmd+Shift+G）", 1600, "info");
                    return;
                }
                const groupIds = new Set(groups.map((g) => g.id));
                const childIds = new Set<string>();
                for (const g of groups) {
                    if (g.collapsed && Array.isArray(g.collapsedChildren)) {
                        for (const cid of g.collapsedChildren) childIds.add(String(cid));
                    } else {
                        for (const other of data.nodes) {
                            if (other.type !== "group" && canvasNodeInsideGroup(g, other)) childIds.add(other.id);
                        }
                    }
                }
                data.nodes = data.nodes.filter((n) => !groupIds.has(n.id));
                selected = childIds;
                selectedEdge = null;
                markDirty();
                renderAll();
                showMessage(`已取消 ${groups.length} 个分组`, 1400, "info");
            };

            const expandSelection = (mode: "all" | "incoming" | "outgoing") => {
                if (!selected.size) return;
                const result = new Set(selected);
                let changed = true;
                while (changed) {
                    changed = false;
                    for (const edge of data.edges) {
                        if (mode !== "incoming" && result.has(edge.fromNode) && !result.has(edge.toNode)) {
                            result.add(edge.toNode);
                            changed = true;
                        }
                        if (mode !== "outgoing" && result.has(edge.toNode) && !result.has(edge.fromNode)) {
                            result.add(edge.fromNode);
                            changed = true;
                        }
                    }
                }
                selected = result;
                selectedEdge = null;
                renderAll();
            };

            const copyStyleFromSelection = () => {
                if (selectedEdge) {
                    const edge = data.edges.find((e) => e.id === selectedEdge);
                    if (!edge) return;
                    const edgeStyleAttrs = edge.styleAttributes && typeof edge.styleAttributes === "object" ? {...edge.styleAttributes} : undefined;
                    styleClipboard = {kind: "edge", color: edge.color, lineStyle: edge.lineStyle, shape: edge.shape, fromEnd: edge.fromEnd, toEnd: edge.toEnd, floating: edge.floating, fromFloating: edge.fromFloating, toFloating: edge.toFloating, styleAttributes: edgeStyleAttrs};
                    showMessage("已复制连线样式", 1400, "info");
                    renderAll();
                    return;
                }
                const firstId = Array.from(selected)[0];
                const node = firstId ? nodeById(firstId) : null;
                if (!node) return;
                const nodeStyleAttrs = node.type === "group" ? undefined : (node.styleAttributes && typeof node.styleAttributes === "object" ? {...node.styleAttributes} : undefined);
                styleClipboard = {kind: "node", color: node.color, shape: node.type === "group" ? undefined : node.shape, styleAttributes: nodeStyleAttrs};
                showMessage("已复制节点样式（颜色/形状/自定义样式）", 1400, "info");
                renderAll();
            };
            const pasteStyleToSelection = () => {
                if (!styleClipboard) return;
                if (styleClipboard.kind === "node") {
                    const clip = styleClipboard;
                    let applied = 0;
                    for (const id of selected) {
                        const node = nodeById(id);
                        if (!node) continue;
                        if (clip.color) node.color = clip.color;
                        else delete node.color;
                        if (node.type !== "group") {
                            if (clip.shape) node.shape = clip.shape;
                            else delete node.shape;
                        }
                        if (clip.styleAttributes) node.styleAttributes = {...clip.styleAttributes};
                        else delete node.styleAttributes;
                        applied++;
                    }
                    if (!applied) return;
                    markDirty();
                    renderAll();
                    showMessage(`已粘贴节点样式到 ${applied} 个节点`, 1400, "info");
                    return;
                }
                const edge = selectedEdge ? data.edges.find((e) => e.id === selectedEdge) : null;
                if (!edge) return;
                const clip = styleClipboard;
                if (clip.color) edge.color = clip.color;
                else delete edge.color;
                if (clip.lineStyle) edge.lineStyle = clip.lineStyle;
                else delete edge.lineStyle;
                if (clip.shape) edge.shape = clip.shape;
                else delete edge.shape;
                if (clip.fromEnd) edge.fromEnd = clip.fromEnd;
                else delete edge.fromEnd;
                if (clip.toEnd) edge.toEnd = clip.toEnd;
                else delete edge.toEnd;
                if (clip.floating) edge.floating = true;
                else delete edge.floating;
                if (clip.fromFloating) edge.fromFloating = true;
                else delete edge.fromFloating;
                if (clip.toFloating) edge.toFloating = true;
                else delete edge.toFloating;
                if (clip.styleAttributes) edge.styleAttributes = {...clip.styleAttributes};
                else delete edge.styleAttributes;
                markDirty();
                renderAll();
                showMessage("已粘贴连线样式", 1400, "info");
            };

            const exportSelectionImage = async (format: "svg" | "png") => {
                if (!selected.size) {
                    showMessage("先选中至少一个节点再导出", 1600, "info");
                    return;
                }
                const ids = new Set<string>(selected);
                for (const id of Array.from(selected)) {
                    const n = nodeById(id);
                    if (n?.type !== "group") continue;
                    for (const other of data.nodes) {
                        if (other.id !== id && canvasNodeInsideGroup(n, other)) ids.add(other.id);
                    }
                }
                const nodes = data.nodes.filter((n) => ids.has(n.id));
                const nodeSet = new Set(nodes.map((n) => n.id));
                const edges = data.edges.filter((e) => nodeSet.has(e.fromNode) && nodeSet.has(e.toNode));
                const stem = basename(path).replace(/\.canvas$/i, "") || "canvas";
                try {
                    if (format === "svg") {
                        downloadCanvasText(`${stem}-selection.svg`, buildCanvasSVG({nodes, edges}), "image/svg+xml;charset=utf-8");
                        showMessage("已导出选中节点为 SVG", 1800, "info");
                    } else {
                        await exportSvgAsPng(buildCanvasSVG({nodes, edges}, true), `${stem}-selection.png`, 2);
                        showMessage("已导出选中节点为 PNG（2x）", 1800, "info");
                    }
                } catch (err) {
                    showMessage(`导出选中节点失败: ${(err as Error)?.message || err}`, 5000, "error");
                }
            };

            const encapsulateSelection = async () => {
                if (!selected.size) {
                    showMessage("先选中要封装的节点", 1600, "info");
                    return;
                }
                const ids = new Set<string>(selected);
                for (const id of Array.from(selected)) {
                    const n = nodeById(id);
                    if (n?.type !== "group") continue;
                    for (const other of data.nodes) {
                        if (other.id !== id && canvasNodeInsideGroup(n, other)) ids.add(other.id);
                    }
                }
                const rawName = await promptCanvasInput("封装为子画布", "子画布文件名（无需 .canvas）", "子画布");
                if (rawName === null) return;
                const clean = rawName.trim().replace(/\.canvas$/i, "").replace(/[\\/:*?"<>|]/g, "-").trim();
                if (!clean) {
                    showMessage("文件名不能为空", 1800, "info");
                    return;
                }
                const fileName = `${clean}.canvas`;
                const targetPath = joinPath(dirname(path), fileName);
                let targetExists = false;
                try {
                    const probe = await readTextFile(targetPath);
                    targetExists = !/^\s*\{\s*"code"\s*:\s*404/.test(probe);
                } catch { /* 文件不存在，可创建 */ }
                if (targetExists) {
                    showMessage(`已存在同名文件：${fileName}`, 2600, "error");
                    return;
                }
                const nodes = data.nodes.filter((n) => ids.has(n.id));
                if (!nodes.length) return;
                const nodeSet = new Set(nodes.map((n) => n.id));
                const edges = data.edges.filter((e) => nodeSet.has(e.fromNode) && nodeSet.has(e.toNode));
                const minX = Math.min(...nodes.map((n) => n.x));
                const minY = Math.min(...nodes.map((n) => n.y));
                const maxX = Math.max(...nodes.map((n) => n.x + n.width));
                const maxY = Math.max(...nodes.map((n) => n.y + n.height));
                const localNodes = nodes.map((n) => ({...n, x: Math.round(n.x - minX), y: Math.round(n.y - minY)}));
                try {
                    await writeFile(targetPath, JSON.stringify({nodes: localNodes, edges}, null, 2));
                } catch (err) {
                    showMessage(`创建子画布失败: ${(err as Error)?.message || err}`, 5000, "error");
                    return;
                }
                const fileNode: CanvasNode = {
                    id: newId("n"),
                    type: "file",
                    file: `./${fileName}`,
                    x: Math.round(minX),
                    y: Math.round(minY),
                    width: Math.max(220, Math.min(360, Math.round(maxX - minX))),
                    height: Math.max(140, Math.min(260, Math.round(maxY - minY))),
                };
                data.nodes = data.nodes.filter((n) => !ids.has(n.id));
                data.nodes.push(fileNode);
                data.edges = data.edges.filter((e) => !ids.has(e.fromNode) && !ids.has(e.toNode));
                selected = new Set([fileNode.id]);
                selectedEdge = null;
                markDirty();
                renderAll();
                showMessage(`已封装为子画布 ${fileName}，双击文件节点可打开`, 2600, "info");
            };

            const parseCanvasEdgeLinks = (text: string): string[] => {
                const fmMatch = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
                if (!fmMatch) return [];
                const lines = fmMatch[1].split(/\r?\n/);
                const collected: string[] = [];
                let collecting = false;
                for (const line of lines) {
                    if (/^[^\s#][^:]*:/.test(line)) {
                        if (collecting) break;
                        if (/^canvas-edges\s*:/.test(line)) {
                            collecting = true;
                            collected.push(line.slice(line.indexOf(":") + 1));
                        }
                    } else if (collecting) {
                        collected.push(line);
                    }
                }
                const segment = collected.join("\n");
                const links: string[] = [];
                const re = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g;
                let m: RegExpExecArray | null;
                while ((m = re.exec(segment))) {
                    const target = m[1].trim();
                    if (target) links.push(target);
                }
                return links;
            };
            const syncAutoFileEdges = async () => {
                const normalizeTarget = (value: string) => String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\.md$/i, "").replace(/^\/+/, "").toLowerCase();
                const resolveNodeFilePath = (file?: string) => {
                    const raw = String(file || "").trim();
                    if (!raw) return "";
                    if (!/^[A-Za-z]:[\\/]/.test(raw) && !raw.startsWith("/")) return joinPath(dirname(path), raw);
                    return raw;
                };
                const fileNodes = data.nodes
                    .filter((n) => n.type === "file" && n.file)
                    .map((n) => ({node: n, fsPath: resolveNodeFilePath(n.file), key: normalizeTarget(n.file || "")}));
                const desired = new Map<string, CanvasEdge>();
                for (const item of fileNodes) {
                    if (!item.fsPath) continue;
                    let text = "";
                    try {
                        const raw = await readTextFile(item.fsPath);
                        if (/^\s*\{\s*"code"\s*:\s*404/.test(raw)) continue;
                        text = raw;
                    } catch {
                        continue;
                    }
                    const links = parseCanvasEdgeLinks(text);
                    for (const link of links) {
                        const targetKey = normalizeTarget(link);
                        if (!targetKey) continue;
                        for (const other of fileNodes) {
                            if (other.node.id === item.node.id) continue;
                            const hit = other.key === targetKey || other.key.endsWith(`/${targetKey}`) || targetKey.endsWith(`/${other.key}`);
                            if (!hit) continue;
                            const id = `auto-${item.node.id}-${other.node.id}`;
                            if (!desired.has(id)) {
                                desired.set(id, {id, fromNode: item.node.id, toNode: other.node.id, floating: true});
                            }
                        }
                    }
                }
                const keep = data.edges.filter((e) => !String(e.id).startsWith("auto-") || desired.has(e.id));
                const keepIds = new Set(keep.map((e) => e.id));
                let added = 0;
                for (const [id, edge] of desired) {
                    if (keepIds.has(id)) continue;
                    keep.push({...edge});
                    added++;
                }
                const removed = data.edges.filter((e) => String(e.id).startsWith("auto-") && !desired.has(e.id)).length;
                if (!added && !removed) {
                    showMessage(`文件关系边已是最新（${desired.size} 条自动边）`, 1800, "info");
                    return;
                }
                data.edges = keep;
                markDirty();
                renderAll();
                showMessage(`已同步文件关系边：新增 ${added} 条，移除 ${removed} 条`, 2200, "info");
            };

            const collectSelectedSourceIds = (): Set<string> => {
                const ids = new Set<string>();
                for (const id of selected) {
                    const n = nodeById(id);
                    if (!n) continue;
                    ids.add(id);
                    if (n.type === "group") {
                        if (n.collapsed && Array.isArray(n.collapsedChildren)) {
                            for (const cid of n.collapsedChildren) ids.add(String(cid));
                        } else {
                            for (const other of data.nodes) {
                                if (other.type !== "group" && canvasNodeInsideGroup(n, other)) ids.add(other.id);
                            }
                        }
                    }
                }
                return ids;
            };

            const saveSelectionAsTemplate = async () => {
                if (!selected.size) {
                    showMessage("请先选中要保存为模板的节点", 1800, "info");
                    return;
                }
                const templates = loadCanvasTemplates();
                const sourceIds = collectSelectedSourceIds();
                const picked = data.nodes.filter((n) => sourceIds.has(n.id));
                if (!picked.length) return;
                const minX = Math.min(...picked.map((n) => n.x));
                const minY = Math.min(...picked.map((n) => n.y));
                const maxX = Math.max(...picked.map((n) => n.x + n.width));
                const maxY = Math.max(...picked.map((n) => n.y + n.height));
                const name = await promptCanvasInput("保存为节点模板", "模板名称", `模板 ${templates.length + 1}`);
                if (name === null) return;
                const finalName = name.trim() || `模板 ${templates.length + 1}`;
                const tplNodes: CanvasNode[] = picked.map((n) => {
                    const copy: CanvasNode = JSON.parse(JSON.stringify(n));
                    copy.x = Math.round(n.x - minX);
                    copy.y = Math.round(n.y - minY);
                    return copy;
                });
                const tplEdges: CanvasEdge[] = data.edges
                    .filter((e) => sourceIds.has(e.fromNode) && sourceIds.has(e.toNode))
                    .map((e) => JSON.parse(JSON.stringify(e)));
                const tpl: CanvasNodeTemplate = {
                    id: newId("tpl"),
                    name: finalName,
                    createdAt: Date.now(),
                    width: Math.max(40, Math.round(maxX - minX)),
                    height: Math.max(40, Math.round(maxY - minY)),
                    nodes: tplNodes,
                    edges: tplEdges,
                };
                templates.push(tpl);
                persistCanvasTemplates(templates);
                showMessage(`已保存模板「${finalName}」`, 1800, "info");
            };

            const insertCanvasTemplate = (tpl: CanvasNodeTemplate): void => {
                if (!tpl.nodes.length) return;
                const pos = centerWorld(tpl.width, tpl.height);
                const baseX = snapVal(pos.x);
                const baseY = snapVal(pos.y);
                const idMap = new Map<string, string>();
                const clones: CanvasNode[] = [];
                for (const n of tpl.nodes) {
                    const copy: CanvasNode = JSON.parse(JSON.stringify(n));
                    const oldId = String(n.id);
                    const cloneId = newId("n");
                    idMap.set(oldId, cloneId);
                    copy.id = cloneId;
                    copy.x = Math.round(baseX + (Number(n.x) || 0));
                    copy.y = Math.round(baseY + (Number(n.y) || 0));
                    clones.push(copy);
                }
                for (const clone of clones) {
                    if (clone.type === "group" && clone.collapsed && Array.isArray(clone.collapsedChildren)) {
                        clone.collapsedChildren = clone.collapsedChildren.map((id: any) => idMap.get(String(id)) || String(id));
                    }
                }
                data.nodes.push(...clones);
                for (const edge of tpl.edges) {
                    const from = idMap.get(String(edge.fromNode));
                    const to = idMap.get(String(edge.toNode));
                    if (!from || !to) continue;
                    const copy: CanvasEdge = JSON.parse(JSON.stringify(edge));
                    copy.id = newId("e");
                    copy.fromNode = from;
                    copy.toNode = to;
                    data.edges.push(copy);
                }
                selected = new Set(clones.map((n) => n.id));
                selectedEdge = null;
                markDirty();
                renderAll();
                showMessage(`已插入模板「${tpl.name}」`, 1500, "info");
            };

            const openCanvasTemplatesMenu = () => {
                const templates = loadCanvasTemplates();
                const menu = new Menu("syfe-canvas-templates-menu");
                for (const tpl of templates) {
                    menu.addItem({
                        icon: "iconGallery",
                        id: `tpl-${tpl.id}`,
                        label: `插入模板：${tpl.name}`,
                        click: () => insertCanvasTemplate(tpl),
                    });
                }
                if (templates.length) menu.addSeparator();
                menu.addItem({
                    icon: "iconSave",
                    id: "tpl-save",
                    label: "保存当前选中为模板…",
                    click: () => void saveSelectionAsTemplate(),
                });
                if (templates.length) {
                    menu.addItem({
                        icon: "iconTrashcan",
                        id: "tpl-delete",
                        label: "删除模板…",
                        click: () => {
                            void promptCanvasInput("删除节点模板", `输入要删除的模板名称（${templates.map((t) => t.name).join(" / ")}）`, "").then((name) => {
                                if (name === null) return;
                                const key = name.trim();
                                if (!key) return;
                                const next = templates.filter((t) => t.name !== key);
                                if (next.length === templates.length) {
                                    showMessage("没有找到同名模板", 1800, "info");
                                    return;
                                }
                                persistCanvasTemplates(next);
                                showMessage(`已删除模板「${key}」`, 1600, "info");
                            });
                        },
                    });
                }
                const btn = this.element.querySelector('[data-canvas-act="templates"]') as HTMLElement | null;
                const rect = btn?.getBoundingClientRect();
                menu.open(rect ? {x: Math.round(rect.left), y: Math.round(rect.bottom + 4)} : {x: 80, y: 80});
            };

            const copyTextWithFallback = async (text: string): Promise<boolean> => {
                try {
                    await navigator.clipboard.writeText(text);
                    return true;
                } catch {
                    const ta = document.createElement("textarea");
                    ta.value = text;
                    ta.style.position = "fixed";
                    ta.style.opacity = "0";
                    document.body.appendChild(ta);
                    ta.select();
                    let ok = false;
                    try { ok = document.execCommand("copy"); } catch { /* ignore */ }
                    ta.remove();
                    return ok;
                }
            };

            const copyNodeWikilink = async (node: CanvasNode) => {
                const rel = String(path).replace(/^\/data\//, "");
                const typeName = String(node.type || "text").charAt(0).toUpperCase() + String(node.type || "text").slice(1);
                const wikilink = `[[${rel}#${node.id}|${basename(path)} (${typeName} node)]]`;
                const ok = await copyTextWithFallback(wikilink);
                showMessage(ok ? "已复制节点双链" : "复制失败：请检查剪贴板权限", 1600, ok ? "info" : "error");
            };

            const copyNodeEmbedReference = async (node: CanvasNode) => {
                const rel = String(path).replace(/^\/data\//, "");
                const embed = `![[${rel}#${node.id}]]`;
                const ok = await copyTextWithFallback(embed);
                showMessage(ok ? "已复制节点嵌入引用" : "复制失败：请检查剪贴板权限", 1600, ok ? "info" : "error");
            };

            const toggleStartSlide = (node: CanvasNode) => {
                if (rootObj.startSlideNodeId === node.id) {
                    delete rootObj.startSlideNodeId;
                    showMessage("已取消演示起始页", 1500, "info");
                } else {
                    rootObj.startSlideNodeId = node.id;
                    showMessage("已设为演示起始页", 1500, "info");
                }
                markDirty();
            };

            /** 调整选中节点叠放顺序：forward/backward 一层，top/bottom 置顶/置底。 */
            const reorderSelection = (kind: "forward" | "backward" | "top" | "bottom") => {
                if (!selected.size) return;
                const ids = new Set(selected);
                if (kind === "top" || kind === "bottom") {
                    const picked = data.nodes.filter((n) => ids.has(n.id));
                    const rest = data.nodes.filter((n) => !ids.has(n.id));
                    data.nodes = kind === "top" ? [...rest, ...picked] : [...picked, ...rest];
                } else if (kind === "forward") {
                    for (let i = data.nodes.length - 2; i >= 0; i--) {
                        if (ids.has(data.nodes[i].id) && !ids.has(data.nodes[i + 1].id)) {
                            const tmp = data.nodes[i];
                            data.nodes[i] = data.nodes[i + 1];
                            data.nodes[i + 1] = tmp;
                        }
                    }
                } else {
                    for (let i = 1; i < data.nodes.length; i++) {
                        if (ids.has(data.nodes[i].id) && !ids.has(data.nodes[i - 1].id)) {
                            const tmp = data.nodes[i];
                            data.nodes[i] = data.nodes[i - 1];
                            data.nodes[i - 1] = tmp;
                        }
                    }
                }
                markDirty();
                renderAll();
            };

            const toggleGroupCollapsed = (id: string) => {
                const group = nodeById(id);
                if (!group || group.type !== "group") return;
                if (group.collapsed) {
                    delete group.collapsed;
                    if (Number.isFinite(Number(group.expandedHeight))) group.height = Number(group.expandedHeight);
                    delete group.expandedHeight;
                    delete group.collapsedChildren;
                } else {
                    const children = data.nodes
                        .filter((n) => n.type !== "group" && canvasNodeInsideGroup(group, n))
                        .map((n) => n.id);
                    group.expandedHeight = group.height;
                    group.collapsedChildren = children;
                    group.height = Math.min(group.height, 42);
                    group.collapsed = true;
                }
                selected = new Set([id]);
                selectedEdge = null;
                markDirty();
                renderAll();
            };

            const toggleAutoHeight = (id: string) => {
                const node = nodeById(id);
                if (!node || node.type !== "text") return;
                if (node.autoResize) {
                    delete node.autoResize;
                } else {
                    node.autoResize = true;
                    node.height = canvasAutoResizeHeight(node);
                }
                markDirty();
                renderAll();
            };

            const promptAspectRatio = async (id: string) => {
                const node = nodeById(id);
                if (!node) return;
                const value = await promptCanvasInput("设置宽高比", "输入 宽:高，例如 16:9、4:3 或 1:1", `${Math.round(node.width)}:${Math.round(node.height)}`);
                if (value === null) return;
                const m = /^\s*(\d+(?:\.\d+)?)\s*[:：xX/]\s*(\d+(?:\.\d+)?)\s*$/.exec(value);
                if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0) {
                    showMessage("宽高比格式应为 16:9", 2200, "error");
                    return;
                }
                if (node.type === "text" && node.autoResize) delete node.autoResize;
                node.height = Math.max(40, Math.min(4000, Math.round(node.width * Number(m[2]) / Number(m[1]))));
                markDirty();
                renderAll();
            };

            /** 以选中节点（含选中分组内的节点）的整体包围盒做水平/垂直镜像翻转。 */
            const flipSelection = (axis: "h" | "v") => {
                const ids = new Set(selected);
                for (const id of selected) {
                    const n = nodeById(id);
                    if (n?.type !== "group") continue;
                    if (n.collapsed && Array.isArray(n.collapsedChildren)) {
                        for (const cid of n.collapsedChildren) ids.add(String(cid));
                    } else {
                        for (const other of data.nodes) {
                            if (other.type !== "group" && canvasNodeInsideGroup(n, other)) ids.add(other.id);
                        }
                    }
                }
                const nodes = data.nodes.filter((n) => ids.has(n.id));
                if (nodes.length < 2) return;
                if (axis === "h") {
                    const minX = Math.min(...nodes.map((n) => n.x));
                    const maxX = Math.max(...nodes.map((n) => n.x + n.width));
                    const sum = minX + maxX;
                    for (const n of nodes) n.x = Math.round(sum - (n.x + n.width));
                } else {
                    const minY = Math.min(...nodes.map((n) => n.y));
                    const maxY = Math.max(...nodes.map((n) => n.y + n.height));
                    const sum = minY + maxY;
                    for (const n of nodes) n.y = Math.round(sum - (n.y + n.height));
                }
                markDirty();
                renderAll();
            };

            const zoomAt = (factor: number, cx?: number, cy?: number) => {
                if (lockZoom) return;
                const rect = stage.getBoundingClientRect();
                const px = cx ?? rect.width / 2;
                const py = cy ?? rect.height / 2;
                const next = Math.max(0.2, Math.min(3, zoom * factor));
                const ratio = next / zoom;
                panX = px - (px - panX) * ratio;
                panY = py - (py - panY) * ratio;
                zoom = next;
                applyTransform();
            };

            const fitView = () => {
                const hidden = hiddenIdsNow();
                const visible = data.nodes.filter((n) => !hidden.has(n.id));
                const nodes = visible.filter((n) => n.type !== "group");
                const list = nodes.length ? nodes : visible;
                if (!list.length) { zoom = 1; panX = 0; panY = 0; applyTransform(); return; }
                const minX = Math.min(...list.map((n) => n.x));
                const minY = Math.min(...list.map((n) => n.y));
                const maxX = Math.max(...list.map((n) => n.x + n.width));
                const maxY = Math.max(...list.map((n) => n.y + n.height));
                const rect = stage.getBoundingClientRect();
                const pad = 60;
                const z = Math.max(0.2, Math.min(1.6, Math.min((rect.width - pad * 2) / Math.max(1, maxX - minX), (rect.height - pad * 2) / Math.max(1, maxY - minY))));
                zoom = z;
                panX = (rect.width - (maxX - minX) * z) / 2 - minX * z;
                panY = (rect.height - (maxY - minY) * z) / 2 - minY * z;
                applyTransform();
            };

            const openCanvasFile = (pl: IPluginForCanvasTab, canvasPath: string, file: string) => {
                const target = resolveCanvasFilePath(canvasPath, file);
                if (!target) return;
                pl.openFile?.(target);
            };

            // ===== 演示模式 =====
            const openPresentation = (prefer: "default" | "start" | "selection" = "default") => {
                const slides = buildCanvasSlides(data);
                if (!slides.length) {
                    showMessage("画布为空，无法演示", 2200, "info");
                    return;
                }
                presentCleanup?.();
                const overlay = document.createElement("div");
                overlay.className = "syfe-canvas__present";
                overlay.innerHTML = `<div class="syfe-canvas__present-bar">
                    <span class="syfe-canvas__present-title" data-present-title></span>
                    <span class="syfe-canvas__present-spacer"></span>
                    <button class="b3-button b3-button--text" data-present-nav="prev" title="上一页（←）">‹ 上一页</button>
                    <span class="syfe-canvas__present-counter" data-present-counter></span>
                    <button class="b3-button b3-button--text" data-present-nav="next" title="下一页（→ / 空格）">下一页 ›</button>
                    ${canvasUiSettings.presentFullscreenEnabled ? `<button class="b3-button b3-button--text" data-present-nav="fullscreen" title="切换全屏（F）">全屏</button>` : ""}
                    <button class="b3-button b3-button--text" data-present-nav="exit" title="退出演示（Esc）">退出</button>
                </div>
                <div class="syfe-canvas__present-viewport"></div>`;
                overlay.style.setProperty("--syfe-slide-duration", `${canvasUiSettings.slideTransitionMs}ms`);
                overlay.style.setProperty("--syfe-slide-intensity", String(canvasUiSettings.slideTransitionIntensity));
                document.body.appendChild(overlay);
                const titleEl = overlay.querySelector("[data-present-title]") as HTMLElement;
                const counterEl = overlay.querySelector("[data-present-counter]") as HTMLElement;
                const viewport = overlay.querySelector(".syfe-canvas__present-viewport") as HTMLElement;
                const fsBtn = overlay.querySelector('[data-present-nav="fullscreen"]') as HTMLElement | null;
                const startNodeId = typeof rootObj.startSlideNodeId === "string" && rootObj.startSlideNodeId ? rootObj.startSlideNodeId : "";
                const selectedNodeId = selected.size ? Array.from(selected)[0] : "";
                const preferredNode = prefer === "start"
                    ? startNodeId
                    : prefer === "selection"
                        ? (selectedNodeId || startNodeId)
                        : (startNodeId || selectedNodeId);
                let index = 0;
                if (preferredNode) {
                    const found = slides.findIndex((s) => s.nodeIds.includes(preferredNode));
                    if (found >= 0) index = found;
                }

                let lastSlideIndex = -1;
                const renderSlide = () => {
                    const slide = slides[index];
                    const animateSlide = lastSlideIndex !== index;
                    lastSlideIndex = index;
                    const ids = new Set(slide.nodeIds);
                    const list = slide.nodeIds.map(nodeById).filter(Boolean) as CanvasNode[];
                    titleEl.textContent = `演示 · ${slide.title}`;
                    counterEl.textContent = `${index + 1} / ${slides.length}`;
                    if (!list.length) {
                        viewport.innerHTML = `<div class="syfe-canvas__present-empty">这一页没有节点</div>`;
                        return;
                    }
                    const minX = Math.min(...list.map((n) => n.x));
                    const minY = Math.min(...list.map((n) => n.y));
                    const maxX = Math.max(...list.map((n) => n.x + n.width));
                    const maxY = Math.max(...list.map((n) => n.y + n.height));
                    const world = document.createElement("div");
                    world.className = "syfe-canvas__present-world";
                    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                    svg.setAttribute("class", "syfe-canvas__present-edges");
                    const defs = svgEl("defs");
                    let seq = 0;
                    for (const edge of data.edges) {
                        if (!ids.has(edge.fromNode) || !ids.has(edge.toNode)) continue;
                        const a = nodeById(edge.fromNode);
                        const b = nodeById(edge.toNode);
                        if (!a || !b) continue;
                        const stroke = nodeColor(edge.color) || "#8a8f98";
                        const invisible = edge.lineStyle === "invisible";
                        const dash = invisible ? "" : edgeDashArray(edge);
                        let markerAttr = "";
                        let markerStartAttr = "";
                        if (!invisible) {
                            const addMarker = (style: ReturnType<typeof arrowStyleOf>) => {
                                if (style === "none") return "";
                                const mid = `syfe-pres-arrow-${index}-${seq++}`;
                                const marker = svgEl("marker", {id: mid, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse"});
                                if (style === "triangle") {
                                    marker.appendChild(svgEl("path", {d: "M 0 0 L 10 5 L 0 10 z", fill: stroke}));
                                } else if (style === "thin") {
                                    marker.appendChild(svgEl("path", {d: "M 0 2 L 10 5 L 0 8 z", fill: stroke}));
                                } else if (style === "open") {
                                    marker.appendChild(svgEl("path", {d: "M 1 1 L 9 5 L 1 9", fill: "none", stroke, "stroke-width": "1.6", "stroke-linejoin": "round"}));
                                } else if (style === "circle") {
                                    marker.appendChild(svgEl("circle", {cx: "5", cy: "5", r: "3.4", fill: stroke}));
                                } else if (style === "circle-outline") {
                                    marker.appendChild(svgEl("circle", {cx: "5", cy: "5", r: "3", fill: "none", stroke, "stroke-width": "1.4"}));
                                } else if (style === "diamond") {
                                    marker.appendChild(svgEl("polygon", {points: "5,0 10,5 5,10 0,5", fill: stroke}));
                                } else if (style === "diamond-outline") {
                                    marker.appendChild(svgEl("polygon", {points: "5,0.6 9.4,5 5,9.4 0.6,5", fill: "none", stroke, "stroke-width": "1.4"}));
                                } else if (style === "blunt") {
                                    marker.appendChild(svgEl("path", {d: "M 8 1 L 8 9", stroke, "stroke-width": "2", "stroke-linecap": "square", fill: "none"}));
                                }
                                defs.appendChild(marker);
                                return `url(#${mid})`;
                            };
                            markerStartAttr = addMarker(arrowStyleOf(edge.fromEnd, "none"));
                            markerAttr = addMarker(arrowStyleOf(edge.toEnd, "triangle"));
                        }
                        const pathAttrs: Record<string, string> = {
                            d: edgePathD(a, b, edge, data.nodes),
                            fill: "none",
                            stroke,
                            "stroke-width": "2",
                        };
                        if (dash) pathAttrs["stroke-dasharray"] = dash;
                        if (invisible) pathAttrs["stroke-opacity"] = "0";
                        const path = svgEl("path", pathAttrs);
                        if (markerStartAttr) path.setAttribute("marker-start", markerStartAttr);
                        if (markerAttr) path.setAttribute("marker-end", markerAttr);
                        svg.appendChild(path);
                    }
                    svg.appendChild(defs);
                    world.appendChild(svg);
                    const ordered = [...list].sort((a, b) => (a.type === "group" ? 0 : 1) - (b.type === "group" ? 0 : 1));
                    for (const node of ordered) {
                        const el = document.createElement("div");
                        el.className = `syfe-canvas__node syfe-canvas__node--${node.type}${isPdfPagePreviewNode(node) ? " syfe-canvas__node--pdfpage" : ""}`;
                        applyStyleAttributesToElement(el, node.styleAttributes);
                        el.style.left = `${node.x}px`;
                        el.style.top = `${node.y}px`;
                        el.style.width = `${node.width}px`;
                        el.style.height = `${node.height}px`;
                        const color = nodeColor(node.color);
                        if (color) el.style.setProperty("--node-color", color);
                        if (node.type !== "group") el.dataset.shape = node.shape || "rectangle";
                        el.dataset.border = node.border || "solid";
                        if (node.textAlign === "center" || node.textAlign === "right") el.style.textAlign = node.textAlign;
                        el.dataset.nodeId = node.id;
                        el.innerHTML = `<div class="syfe-canvas__node-body">${renderNodeBody(node)}</div>`;
                        world.appendChild(el);
                    }
                    viewport.innerHTML = "";
                    viewport.appendChild(world);
                    world.querySelectorAll(".syfe-canvas__pdf-page").forEach((host) => {
                        const id = host.closest(".syfe-canvas__node")?.getAttribute("data-node-id");
                        const n = id ? nodeById(id) : null;
                        if (n) void hydratePdfPagePreview(n, host as HTMLElement);
                    });
                    if (animateSlide) world.classList.add("is-slide-enter");
                    const rect = viewport.getBoundingClientRect();
                    const bw = Math.max(1, maxX - minX);
                    const bh = Math.max(1, maxY - minY);
                    const slidePad = Math.max(0, canvasUiSettings.slidePadding);
                    const presentMaxZoom = canvasUiSettings.useUnclampedZoomWhilePresenting ? 10 : canvasUiSettings.presentMaxZoom;
                    const z = Math.max(0.1, Math.min(presentMaxZoom, Math.min((rect.width - slidePad * 2) / bw, (rect.height - slidePad * 2) / bh)));
                    const tx = (rect.width - bw * z) / 2 - minX * z;
                    const ty = (rect.height - bh * z) / 2 - minY * z;
                    world.style.transform = `translate(${tx}px, ${ty}px) scale(${z})`;
                };

                const go = (delta: number) => {
                    index = (index + delta + slides.length) % slides.length;
                    renderSlide();
                };
                const slideCenter = (slide: {nodeIds: string[]}): {x: number; y: number} | null => {
                    const list = slide.nodeIds.map(nodeById).filter(Boolean) as CanvasNode[];
                    if (!list.length) return null;
                    const minX = Math.min(...list.map((n) => n.x));
                    const minY = Math.min(...list.map((n) => n.y));
                    const maxX = Math.max(...list.map((n) => n.x + n.width));
                    const maxY = Math.max(...list.map((n) => n.y + n.height));
                    return {x: (minX + maxX) / 2, y: (minY + maxY) / 2};
                };
                const goDirection = (dir: "left" | "right" | "up" | "down") => {
                    const cur = slideCenter(slides[index]);
                    if (!cur || slides.length < 2) {
                        if (dir === "left" || dir === "up") go(-1);
                        else go(1);
                        return;
                    }
                    let best = -1;
                    let bestScore = Infinity;
                    slides.forEach((s, i) => {
                        if (i === index) return;
                        const c = slideCenter(s);
                        if (!c) return;
                        const dx = c.x - cur.x;
                        const dy = c.y - cur.y;
                        let primary = 0;
                        let perp = 0;
                        if (dir === "right") {
                            if (dx <= 8) return;
                            primary = dx;
                            perp = Math.abs(dy);
                        } else if (dir === "left") {
                            if (dx >= -8) return;
                            primary = -dx;
                            perp = Math.abs(dy);
                        } else if (dir === "down") {
                            if (dy <= 8) return;
                            primary = dy;
                            perp = Math.abs(dx);
                        } else {
                            if (dy >= -8) return;
                            primary = -dy;
                            perp = Math.abs(dx);
                        }
                        const score = primary + perp * 1.75;
                        if (score < bestScore) {
                            bestScore = score;
                            best = i;
                        }
                    });
                    if (best >= 0) {
                        index = best;
                        renderSlide();
                    } else if (dir === "left") go(-1);
                    else if (dir === "right") go(1);
                };
                const syncFsButton = () => {
                    if (fsBtn) fsBtn.textContent = document.fullscreenElement === overlay ? "退出全屏" : "全屏";
                };
                const toggleFullscreen = () => {
                    try {
                        if (document.fullscreenElement === overlay) {
                            const p = document.exitFullscreen?.();
                            if (p && typeof p.catch === "function") p.catch(() => {});
                        } else {
                            const p = overlay.requestFullscreen?.();
                            if (p && typeof p.catch === "function") p.catch(() => {});
                        }
                    } catch { /* ignore */ }
                };
                const close = () => {
                    document.removeEventListener("keydown", onPresentKey, true);
                    window.removeEventListener("resize", onResize);
                    document.removeEventListener("fullscreenchange", syncFsButton);
                    if (document.fullscreenElement === overlay) {
                        try {
                            const p = document.exitFullscreen?.();
                            if (p && typeof p.catch === "function") p.catch(() => {});
                        } catch { /* ignore */ }
                    }
                    overlay.remove();
                    if (presentCleanup === close) presentCleanup = null;
                };
                const onResize = () => renderSlide();
                const onPresentKey = (ev: KeyboardEvent) => {
                    if (ev.key === "ArrowRight" || ev.key === "ArrowLeft" || ev.key === "ArrowUp" || ev.key === "ArrowDown") {
                        if (!canvasUiSettings.presentArrowKeys) return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (canvasUiSettings.presentDirectionalNav) {
                            goDirection(ev.key === "ArrowRight" ? "right" : ev.key === "ArrowLeft" ? "left" : ev.key === "ArrowUp" ? "up" : "down");
                        } else {
                            go(ev.key === "ArrowRight" || ev.key === "ArrowDown" ? 1 : -1);
                        }
                    } else if (ev.key === "PageDown" || ev.key === " ") {
                        if (ev.key === "PageDown" && !canvasUiSettings.presentPgUpPgDown) return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        go(1);
                    } else if (ev.key === "PageUp") {
                        if (!canvasUiSettings.presentPgUpPgDown) return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        go(-1);
                    } else if (ev.key === "f" || ev.key === "F") {
                        if (!canvasUiSettings.presentFullscreenEnabled) return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        toggleFullscreen();
                    } else if (ev.key === "Escape") {
                        ev.preventDefault();
                        ev.stopPropagation();
                        close();
                    }
                };
                overlay.addEventListener("click", (ev) => {
                    const btn = (ev.target as HTMLElement).closest("[data-present-nav]") as HTMLElement | null;
                    if (!btn) return;
                    ev.stopPropagation();
                    if (btn.dataset.presentNav === "exit") close();
                    else if (btn.dataset.presentNav === "prev") go(-1);
                    else if (btn.dataset.presentNav === "fullscreen") toggleFullscreen();
                    else go(1);
                });
                document.addEventListener("keydown", onPresentKey, true);
                document.addEventListener("fullscreenchange", syncFsButton);
                window.addEventListener("resize", onResize);
                presentCleanup = close;
                syncFsButton();
                renderSlide();
            };

            // ===== 顶部按钮 =====
            const READONLY_ALLOWED_ACTS = new Set(["readonly", "fit", "focus", "lock-pan", "lock-zoom", "present", "export-png", "export-svg", "export-options", "canvas-settings", "save", "zoom-in", "zoom-out"]);
            const bindAct = (name: string, fn: () => void | Promise<void>) => {
                this.element.querySelector(`[data-canvas-act="${name}"]`)?.addEventListener("click", (e) => {
                    e.stopPropagation();
                    try { promotePreviewTab(this); } catch { /* ignore */ }
                    if (readOnly && !READONLY_ALLOWED_ACTS.has(name)) {
                        showMessage("只读模式：退出只读后才能编辑画布", 1600, "info");
                        return;
                    }
                    void fn();
                });
            };
            bindAct("readonly", () => {
                readOnly = !readOnly;
                if (readOnly) {
                    connectMode = false;
                    connectFrom = null;
                    selectedEdge = null;
                    hintEl.textContent = "只读模式：可选择、平移缩放、演示与导出，编辑已禁用";
                } else {
                    hintEl.textContent = "已退出只读模式";
                }
                renderAll();
                showMessage(readOnly ? "已进入只读模式" : "已退出只读模式", 1600, "info");
            });
            bindAct("add-text", () => {
                const n = addNode("text", {text: "新文本"});
                const el = nodeEls.get(n.id);
                if (el) startEditText(n, el);
            });
            bindAct("add-file", async () => {
                let file = "";
                if (canvasUiSettings.nativeFileSearchEnabled) {
                    file = (await pickCanvasFile(dirname(path))) || "";
                } else {
                    const input = await promptCanvasInput("添加文件节点", "输入文件路径（相对当前画布目录）", "");
                    file = String(input || "").trim();
                }
                if (!file) return;
                addNode("file", {file});
            });
            bindAct("add-link", async () => {
                const url = await promptCanvasInput("添加链接节点", "https://example.com", "");
                if (!url) return;
                addNode("link", {url: /^[a-z]+:\/\//i.test(url) ? url : `https://${url}`, width: 260, height: 120});
            });
            bindAct("add-group", () => {
                const ns = Array.from(selected).map(nodeById).filter(Boolean) as CanvasNode[];
                if (ns.length) {
                    const minX = Math.min(...ns.map((n) => n.x));
                    const minY = Math.min(...ns.map((n) => n.y));
                    const maxX = Math.max(...ns.map((n) => n.x + n.width));
                    const maxY = Math.max(...ns.map((n) => n.y + n.height));
                    const pad = 36;
                    const g = addNode("group", {x: minX - pad, y: minY - pad - 18, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 + 18, label: "分组"});
                    // 生成的分组不抢走节点选中态
                    selected = new Set(ns.map((n) => n.id));
                    markDirty();
                    renderAll();
                    void promptCanvasInput("分组标签", "分组名称", g.label || "").then((v) => {
                        if (v === null) return;
                        g.label = v;
                        markDirty();
                        renderAll();
                    });
                    return;
                }
                addNode("group", {label: "分组"});
            });
            bindAct("connect", () => {
                connectMode = !connectMode;
                connectFrom = null;
                hintEl.textContent = connectMode ? "连接模式：点击源节点，再点击目标节点" : "滚轮缩放 · 拖空白平移 · 双击文本编辑 · Shift 多选";
                renderAll();
            });
            bindAct("delete", () => deleteSelection());
            bindAct("duplicate", () => duplicateSelection());
            bindAct("templates", () => openCanvasTemplatesMenu());
            bindAct("snap", () => {
                gridSnap = !gridSnap;
                try { localStorage.setItem("syfe-canvas-snap-v1", gridSnap ? "1" : "0"); } catch { /* ignore */ }
                syncSnapBtn();
                showMessage(gridSnap ? "已开启 24px 网格吸附" : "已关闭网格吸附", 1200, "info");
            });
            bindAct("focus", () => {
                if (!focusMode && !selected.size) {
                    showMessage("先选中至少一个节点再开启聚焦", 1600, "info");
                    return;
                }
                focusMode = !focusMode;
                renderAll();
                showMessage(focusMode ? "聚焦模式：只显示选中节点及其直接相连节点" : "已退出聚焦模式", 1600, "info");
            });
            bindAct("sync-file-edges", () => void syncAutoFileEdges());
            bindAct("lock-zoom", () => {
                lockZoom = !lockZoom;
                persistCanvasUiSettings({...canvasUiSettings, disableZoom: lockZoom});
                renderAll();
                showMessage(lockZoom ? "已锁定缩放：滚轮与缩放按钮暂不生效" : "已解锁缩放", 1600, "info");
            });
            bindAct("lock-pan", () => {
                lockPan = !lockPan;
                persistCanvasUiSettings({...canvasUiSettings, disablePan: lockPan});
                renderAll();
                showMessage(lockPan ? "已锁定平移：拖动画布空白处不移动视图" : "已解锁平移", 1600, "info");
            });
            bindAct("zoom-in", () => zoomAt(1.2));
            bindAct("zoom-out", () => zoomAt(1 / 1.2));
            bindAct("fit", () => fitView());
            bindAct("present", () => openPresentation());
            bindAct("export-svg", () => {
                const stem = basename(path).replace(/\.canvas$/i, "") || "canvas";
                downloadCanvasText(`${stem}.svg`, buildCanvasSVG(data), "image/svg+xml;charset=utf-8");
                showMessage("已导出 SVG", 1800, "info");
            });
            bindAct("export-png", async () => {
                const stem = basename(path).replace(/\.canvas$/i, "") || "canvas";
                try {
                    await exportSvgAsPng(buildCanvasSVG(data, true), `${stem}.png`, 2);
                    showMessage("已导出 PNG（2x 清晰度）", 1800, "info");
                } catch (err) {
                    showMessage(`PNG 导出失败: ${(err as Error)?.message || err}`, 5000, "error");
                }
            });
            bindAct("export-options", async () => {
                const cfg = await openCanvasExportDialog();
                if (!cfg) return;
                const stem = basename(path).replace(/\.canvas$/i, "") || "canvas";
                const options: CanvasExportOptions = {padding: cfg.padding, transparent: cfg.transparent, watermark: cfg.watermark};
                if (cfg.format === "svg") {
                    downloadCanvasText(`${stem}.svg`, buildCanvasSVG(data, false, options), "image/svg+xml;charset=utf-8");
                    showMessage("已导出 SVG", 1800, "info");
                    return;
                }
                try {
                    await exportSvgAsPng(buildCanvasSVG(data, true, options), `${stem}.png`, cfg.scale);
                    showMessage(`已导出 PNG（${cfg.scale}x${cfg.transparent ? "，透明背景" : ""}${cfg.watermark ? "，带水印" : ""}）`, 2200, "info");
                } catch (err) {
                    showMessage(`PNG 导出失败: ${(err as Error)?.message || err}`, 5000, "error");
                }
            });
            bindAct("copy-style", () => copyStyleFromSelection());
            bindAct("paste-style", () => pasteStyleToSelection());
            bindAct("canvas-settings", async () => {
        const next = await openCanvasSettingsDialog(canvasUiSettings);
        if (!next) return;
        lockZoom = next.disableZoom;
        lockPan = next.disablePan;
        persistCanvasUiSettings(next);
        applyTransform();
        renderAll();
        showMessage("画布设置已保存", 1800, "info");
    });
    bindAct("save", () => void saveNow(true));

            /** 交换选中的两个节点的位置与大小（advanced-canvas swap-nodes）。 */
            const swapSelectedNodes = () => {
                if (readOnly) {
                    showMessage("只读模式：退出只读后才能交换节点", 1800, "info");
                    return;
                }
                if (selected.size !== 2) {
                    showMessage("交换节点需要恰好选中两个节点", 2000, "info");
                    return;
                }
                const nodes = Array.from(selected).map(nodeById).filter(Boolean) as CanvasNode[];
                if (nodes.length !== 2) return;
                const [a, b] = nodes;
                const box = {x: b.x, y: b.y, width: b.width, height: b.height};
                b.x = a.x;
                b.y = a.y;
                b.width = a.width;
                b.height = a.height;
                a.x = box.x;
                a.y = box.y;
                a.width = box.width;
                a.height = box.height;
                markDirty();
                renderAll();
                showMessage("已交换两个节点的位置与大小", 1800, "info");
            };

            /** 缩放到当前选区；选中连线时按两端节点范围缩放。 */
            const zoomToSelection = () => {
                let list = selectionRootNodes();
                if (!list.length && selectedEdge) {
                    const edge = data.edges.find((e) => e.id === selectedEdge);
                    list = edge ? [edge.fromNode, edge.toNode].map(nodeById).filter(Boolean) as CanvasNode[] : [];
                }
                if (!list.length) list = Array.from(selected).map(nodeById).filter(Boolean) as CanvasNode[];
                if (!list.length) {
                    showMessage("请先选中节点或连线", 1800, "info");
                    return;
                }
                const minX = Math.min(...list.map((n) => n.x));
                const minY = Math.min(...list.map((n) => n.y));
                const maxX = Math.max(...list.map((n) => n.x + n.width));
                const maxY = Math.max(...list.map((n) => n.y + n.height));
                const rect = stage.getBoundingClientRect();
                const viewW = rect.width || 1000;
                const viewH = rect.height || 700;
                const pad = 60;
                const z = Math.max(0.2, Math.min(3, Math.min(
                    (viewW - pad * 2) / Math.max(1, maxX - minX),
                    (viewH - pad * 2) / Math.max(1, maxY - minY),
                )));
                zoom = z;
                panX = (viewW - (maxX - minX) * z) / 2 - minX * z;
                panY = (viewH - (maxY - minY) * z) / 2 - minY * z;
                applyTransform();
            };

            const canvasFileExists = async (target: string): Promise<boolean> => {
                try {
                    const entries = await readDir(dirname(target));
                    if (!Array.isArray(entries)) return false;
                    const name = basename(target);
                    return entries.some((e: any) => !e.isDir && String(e.name || "") === name);
                } catch {
                    return false;
                }
            };

            const canvasRelativeRef = (target: string): string => {
                const dir = dirname(path).replace(/\\/g, "/").replace(/\/+$/, "");
                const normalized = target.replace(/\\/g, "/");
                const prefix = dir ? `${dir.toLowerCase()}/` : "";
                if (dir && normalized.toLowerCase().startsWith(prefix)) return `./${normalized.slice(dir.length + 1)}`;
                return normalized;
            };

            /** 把导入的文件路径排到现有节点右侧（6 行一列），避免全部叠在画布中心。 */
            const createPulledFileNodes = (targets: string[]): number => {
                if (!targets.length) return 0;
                const cfg = canvasUiSettings;
                const width = cfg.maxNodeWidth > 0 ? Math.min(cfg.fileWidth, cfg.maxNodeWidth) : cfg.fileWidth;
                const height = cfg.fileHeight;
                const gap = 40;
                const visible = data.nodes.filter((n) => n.type !== "group");
                let startX = 0;
                let startY = 0;
                if (visible.length) {
                    startX = Math.max(...visible.map((n) => n.x + n.width)) + 80;
                    startY = Math.min(...visible.map((n) => n.y));
                } else {
                    const center = centerWorld(width, height);
                    startX = center.x;
                    startY = center.y;
                }
                const created: CanvasNode[] = [];
                targets.forEach((target, idx) => {
                    const col = Math.floor(idx / 6);
                    const row = idx % 6;
                    const x = Math.round(startX + col * (width + gap));
                    const y = Math.round(startY + row * (height + gap));
                    const node: CanvasNode = {
                        id: newId("n"),
                        type: "file",
                        x,
                        y,
                        width,
                        height,
                        file: canvasRelativeRef(target),
                    };
                    data.nodes.push(node);
                    created.push(node);
                });
                selected = new Set(created.map((n) => n.id));
                selectedEdge = null;
                markDirty();
                renderAll();
                return created.length;
            };

            const extractCanvasRawLinks = (text: string): string[] => {
                const out: string[] = [];
                const source = String(text || "");
                const wikilinkRe = /!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
                let match: RegExpExecArray | null;
                while ((match = wikilinkRe.exec(source))) {
                    const raw = String(match[1] || "").trim();
                    if (raw) out.push(raw);
                }
                const mdLinkRe = /!?\[[^\]]*\]\(\s*(?:<([^()<>\n]*)>|([^()<>\s]+))(?:\s+"[^"]*")?\s*\)/g;
                while ((match = mdLinkRe.exec(source))) {
                    const raw = String(match[1] || match[2] || "").trim();
                    if (!raw || /^(https?:|mailto:|tel:|data:|siyuan:|#)/i.test(raw)) continue;
                    out.push(raw.replace(/[?#].*$/, ""));
                }
                return out;
            };

            /** 出链解析：优先按当前文件同目录解析（裸名补 .md），再回退到全局 wikilink 索引。 */
            const resolvePulledLink = async (raw: string, baseDir: string): Promise<string> => {
                let clean = String(raw || "").trim();
                if (!clean || /^(https?:|mailto:|tel:|data:|siyuan:|javascript:|blob:)/i.test(clean)) return "";
                try { clean = decodeURIComponent(clean); } catch { /* keep raw */ }
                clean = clean.replace(/[?#].*$/, "").replace(/\s*=\d+x\d+$/, "");
                if (!clean) return "";
                if (/^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith("/")) {
                    const abs = clean.replace(/\\/g, "/");
                    if (await canvasFileExists(abs)) return abs;
                } else {
                    const rel = clean.replace(/\\/g, "/").replace(/^\.\//, "");
                    const candidates = [joinPath(baseDir, rel)];
                    if (!/\.[a-z0-9]{1,12}$/i.test(rel)) candidates.push(joinPath(baseDir, `${rel}.md`));
                    for (const candidate of candidates) {
                        if (await canvasFileExists(candidate)) return candidate.replace(/\\/g, "/");
                    }
                }
                try {
                    const resolved = await resolveWikilink(clean, baseDir);
                    const target = resolved?.path ? resolved.path.replace(/\\/g, "/") : "";
                    if (target && await canvasFileExists(target)) return target;
                } catch { /* ignore */ }
                return "";
            };

            /** 把选中文件节点（或全部节点/文本节点）的出链文件拉进画布。 */
            const pullOutgoingLinksToCanvas = async () => {
                if (readOnly) {
                    showMessage("只读模式：退出只读后才能导入出链", 1800, "info");
                    return;
                }
                const selectedNodes = Array.from(selected).map(nodeById).filter(Boolean) as CanvasNode[];
                const sources = selectedNodes.length ? selectedNodes : data.nodes;
                const refs: Array<{raw: string; baseDir: string}> = [];
                for (const node of sources) {
                    if (node.type === "file" && node.file) {
                        const target = resolveCanvasFilePath(path, node.file);
                        if (!/\.md$/i.test(target)) continue;
                        try {
                            const text = await readTextFile(target);
                            if (/^\s*\{\s*"code"\s*:\s*404/.test(text)) continue;
                            for (const raw of extractCanvasRawLinks(text)) refs.push({raw, baseDir: dirname(target)});
                        } catch { /* 读不到文件就跳过 */ }
                    } else if (node.type === "text" && node.text) {
                        for (const raw of extractCanvasRawLinks(node.text)) refs.push({raw, baseDir: dirname(path)});
                    }
                }
                const existing = new Set<string>();
                if (path) existing.add(normPath(path));
                for (const node of data.nodes) {
                    if (node.type === "file" && node.file) {
                        const abs = resolveCanvasFilePath(path, node.file);
                        if (abs) existing.add(normPath(abs));
                    }
                }
                const targets: string[] = [];
                const seen = new Set<string>();
                for (const ref of refs) {
                    const target = await resolvePulledLink(ref.raw, ref.baseDir);
                    if (!target) continue;
                    const key = normPath(target);
                    if (seen.has(key) || existing.has(key)) continue;
                    seen.add(key);
                    targets.push(target);
                }
                const added = createPulledFileNodes(targets);
                if (!added) {
                    showMessage("出链导入：没有发现新的可导入文件", 2000, "info");
                } else {
                    showMessage(`已从出链导入 ${added} 个文件节点`, 2400, "info");
                }
            };

            /** 把指向选中文件节点（或画布本身）的反链文件拉进画布。 */
            const pullBacklinksToCanvas = async () => {
                if (readOnly) {
                    showMessage("只读模式：退出只读后才能导入反链", 1800, "info");
                    return;
                }
                const selectedNodes = Array.from(selected).map(nodeById).filter(Boolean) as CanvasNode[];
                const targetPaths: string[] = [];
                if (selectedNodes.length) {
                    for (const node of selectedNodes) {
                        if (node.type !== "file" || !node.file) continue;
                        const target = resolveCanvasFilePath(path, node.file);
                        if (target) targetPaths.push(target);
                    }
                } else if (path) {
                    targetPaths.push(path);
                }
                const existing = new Set<string>();
                if (path) existing.add(normPath(path));
                for (const node of data.nodes) {
                    if (node.type === "file" && node.file) {
                        const abs = resolveCanvasFilePath(path, node.file);
                        if (abs) existing.add(normPath(abs));
                    }
                }
                const targets: string[] = [];
                const seen = new Set<string>();
                const rawRefMatchesTarget = (raw: string, sourcePath: string, targetPath: string): boolean => {
                    let clean = String(raw || "").trim();
                    if (!clean || /^(https?:|mailto:|tel:|data:|siyuan:|javascript:|blob:|#)/i.test(clean)) return false;
                    try { clean = decodeURIComponent(clean); } catch { /* keep */ }
                    clean = clean.replace(/[?#].*$/, "").replace(/\s*=\d+x\d+$/, "");
                    if (!clean) return false;
                    const targetNorm = normPath(targetPath);
                    const targetBase = basename(targetPath).toLowerCase();
                    const targetStem = targetBase.replace(/\.[a-z0-9]+$/i, "");
                    if (/^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith("/")) {
                        return normPath(clean.replace(/\\/g, "/")) === targetNorm;
                    }
                    const rel = clean.replace(/\\/g, "/").replace(/^\.\//, "");
                    const resolved = normPath(joinPath(dirname(sourcePath), rel)).replace(/\/\.\//g, "/");
                    if (resolved === targetNorm) return true;
                    if (!/\.[a-z0-9]{1,12}$/i.test(rel) && normPath(`${joinPath(dirname(sourcePath), rel)}.md`) === targetNorm) return true;
                    const lower = rel.toLowerCase();
                    if (lower === targetBase || lower.endsWith(`/${targetBase}`)) return true;
                    return targetBase.endsWith(".md") && (lower === targetStem || lower.endsWith(`/${targetStem}`));
                };
                const scanCandidates = async (candidates: string[]): Promise<boolean> => {
                    const concurrency = 8;
                    for (let i = 0; i < candidates.length; i += concurrency) {
                        const chunk = candidates.slice(i, i + concurrency);
                        const matchedChunk = await Promise.all(chunk.map(async (candidate) => {
                            const key = normPath(candidate);
                            if (seen.has(key) || existing.has(key)) return "";
                            let text = "";
                            try {
                                text = await readTextFile(candidate);
                            } catch {
                                return "";
                            }
                            if (!text) return "";
                            const refs = extractCanvasRawLinks(text);
                            if (!refs.length) return "";
                            return targetPaths.some(tp => refs.some(raw => rawRefMatchesTarget(raw, candidate, tp))) ? candidate : "";
                        }));
                        for (const hit of matchedChunk) {
                            if (!hit) continue;
                            const key = normPath(hit);
                            if (seen.has(key) || existing.has(key)) continue;
                            seen.add(key);
                            targets.push(hit.replace(/\\/g, "/"));
                        }
                        if (targets.length) return true;
                    }
                    return false;
                };

                // 1) 先扫目标同目录的兄弟 Markdown：最常见且几乎零成本，不必等待全库/挂载扫描。
                if (targetPaths.length) {
                    const siblingSet = new Set<string>();
                    for (const tp of targetPaths) {
                        try {
                            const dir = dirname(tp);
                            const entries = await readDir(dir);
                            for (const entry of entries) {
                                if (entry.isDir || !/\.md$/i.test(entry.name || "")) continue;
                                siblingSet.add(joinPath(dir, entry.name));
                            }
                        } catch { /* 目录读取失败则走全量扫描 */ }
                    }
                    await scanCandidates(Array.from(siblingSet));
                }

                // 2) 有挂载根时复用反链索引（设软超时：超大挂载/外部盘根不能把命令卡死）。
                if (!targets.length && targetPaths.length) {
                    let hasRoots = false;
                    try { hasRoots = collectScanRoots().length > 0; } catch { /* ignore */ }
                    if (hasRoots) {
                        const withTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> => new Promise((resolve) => {
                            let settled = false;
                            const timer = window.setTimeout(() => {
                                if (settled) return;
                                settled = true;
                                resolve(fallback);
                            }, ms);
                            p.then((v) => {
                                if (settled) return;
                                settled = true;
                                window.clearTimeout(timer);
                                resolve(v);
                            }, () => {
                                if (settled) return;
                                settled = true;
                                window.clearTimeout(timer);
                                resolve(fallback);
                            });
                        });
                        for (const targetPath of targetPaths) {
                            try {
                                const items = await withTimeout(findBacklinksCached(targetPath), 4000, null as any);
                                if (!Array.isArray(items)) continue;
                                for (const item of items) {
                                    if (item.kind !== "md-file" || !item.sourcePath) continue;
                                    const src = item.sourcePath.replace(/\\/g, "/");
                                    const key = normPath(src);
                                    if (seen.has(key) || existing.has(key)) continue;
                                    if (!await canvasFileExists(src)) continue;
                                    seen.add(key);
                                    targets.push(src);
                                }
                            } catch { /* 反链扫描失败时跳过该目标 */ }
                        }
                    }
                }

                // 3) 兜底扫描：全库扫描只枚举 Markdown，避免 assets 等大目录占满上限；
                // 范围尽量收敛到 /data 与目标所在的挂载根，而不是无差别扫所有外部大目录。
                if (!targets.length && targetPaths.length) {
                    try {
                        const rootsSet = new Set<string>(["/data"]);
                        const normTargets = targetPaths.map(tp => normPath(tp));
                        try {
                            for (const r of collectScanRoots()) {
                                const nr = normPath(r);
                                if (!nr || nr === "/data" || nr.startsWith("/data/")) continue;
                                if (normTargets.some(tp => tp === nr || tp.startsWith(nr + "/"))) rootsSet.add(r);
                            }
                        } catch { /* ignore */ }
                        const listed = await listMarkdownFiles({maxFiles: 2000, roots: Array.from(rootsSet)});
                        await scanCandidates(listed.map(f => f.path));
                    } catch { /* 兜底扫描失败不影响已找到的反链 */ }
                }
                const added = createPulledFileNodes(targets);
                if (!added) {
                    showMessage("反链导入：没有发现新的反链文件", 2000, "info");
                } else {
                    showMessage(`已从反链导入 ${added} 个文件节点`, 2400, "info");
                }
            };

            let pullCommandBusy = false;
            const singleSelectedNode = (): CanvasNode | null => {
                if (selected.size !== 1) return null;
                return nodeById(Array.from(selected)[0]) || null;
            };
            const requireSingleSelectedNode = (message: string): CanvasNode | null => {
                const node = singleSelectedNode();
                if (!node) {
                    showMessage(message, 1600, "info");
                    return null;
                }
                return node;
            };
            const clickPresentationControl = (nav: "prev" | "next" | "exit"): boolean => {
                const btn = document.querySelector(`.syfe-canvas__present [data-present-nav="${nav}"]`) as HTMLElement | null;
                if (!btn) return false;
                btn.click();
                return true;
            };
            const selectEdgesByMode = (mode: "all" | "connected" | "incoming" | "outgoing") => {
                let list: CanvasEdge[] = [];
                if (mode === "all") {
                    list = data.edges.slice();
                } else {
                    if (!selected.size) {
                        showMessage("请先选中至少一个节点", 1600, "info");
                        return;
                    }
                    const nodeIds = collectSelectedSourceIds();
                    list = data.edges.filter((e) => {
                        if (mode === "incoming") return nodeIds.has(e.toNode);
                        if (mode === "outgoing") return nodeIds.has(e.fromNode);
                        return nodeIds.has(e.fromNode) || nodeIds.has(e.toNode);
                    });
                }
                if (!list.length) {
                    showMessage("没有符合条件的连线", 1500, "info");
                    return;
                }
                const ids = list.map((e) => e.id).filter(Boolean);
                if (!ids.length) {
                    showMessage("没有符合条件的连线", 1500, "info");
                    return;
                }
                selected = new Set();
                selectedEdgeGroup = ids;
                selectedEdge = ids[0];
                renderAll();
                showMessage(`已选中 ${ids.length} 条连线（Delete 可批量删除）`, 1800, "info");
            };
            // ===== Canvas AI：扩展当前节点 / 画布全局指令 / 知识地图 / 确定性整理（按功能并入现有画布页签） =====
            const canvasNodeAiText = async (node: CanvasNode): Promise<string> => {
                if (node.type === "text") return String(node.text || "").trim();
                if (node.type === "link") return String(node.url || node.text || "").trim();
                if (node.type === "file" && node.file) {
                    const target = resolveCanvasFilePath(path, node.file);
                    if (/\.(md|markdown|txt|canvas|json)$/i.test(target)) {
                        try { return String(await readTextFile(target)).slice(0, 6000); } catch { /* 读取失败时回退为文件路径 */ }
                    }
                    return node.file;
                }
                if (node.type === "group") return String(node.label || "").trim();
                return "";
            };
            const buildCanvasAiContext = async (maxNodes = 32, maxChars = 220): Promise<{nodes: string; edges: string}> => {
                const lines: string[] = [];
                for (const n of data.nodes.slice(0, maxNodes)) {
                    const content = (await canvasNodeAiText(n)).replace(/\r/g, "").replace(/\s+/g, " ").trim().slice(0, maxChars);
                    lines.push(`- id=${n.id} | type=${n.type} | label=${canvasNodeLabel(n)}${content ? ` | content=${content}` : ""}`);
                }
                const edgeLines = data.edges.slice(0, 100).map(e => {
                    const from = nodeById(e.fromNode);
                    const to = nodeById(e.toNode);
                    return `- ${from ? canvasNodeLabel(from) : e.fromNode}(${e.fromNode}) -> ${to ? canvasNodeLabel(to) : e.toNode}(${e.toNode})${e.label ? ` [${e.label}]` : ""}`;
                });
                return {nodes: lines.join("\n") || "（无）", edges: edgeLines.join("\n") || "（无）"};
            };
            const callCanvasAiText = async (system: string, user: string): Promise<string> => {
                const state = await loadModelHub(plugin as any);
                const model = chatModel(state);
                if (!model) throw new Error("未配置可用的对话模型，请先在模型管理中配置");
                const raw = await chatCompletion(toAiConfig(model), [
                    {role: "system", content: system},
                    {role: "user", content: user},
                ], {temperature: 0.4});
                return String(raw || "").trim();
            };
            const callCanvasAi = async (system: string, user: string): Promise<any> => {
                const state = await loadModelHub(plugin as any);
                const model = chatModel(state);
                if (!model) throw new Error("未配置可用的对话模型，请先在模型管理中配置");
                const raw = await chatCompletion(toAiConfig(model), [
                    {role: "system", content: system},
                    {role: "user", content: user},
                ], {temperature: 0.3});
                return extractCanvasAiJson(raw);
            };
            const canvasAiNodeSize = (text: string): {width: number; height: number} => {
                const width = Math.max(240, Math.min(360, Math.round(Number(canvasUiSettings.textWidth) || 260)));
                const height = Math.max(96, Math.min(420, Math.ceil(estimateCanvasTextHeight({id: "", type: "text", x: 0, y: 0, width, height: 0, text} as CanvasNode))));
                return {width, height};
            };
            const selectionBoundingAnchor = (): CanvasNode | null => {
                const nodes = Array.from(selected).map(nodeById).filter((n): n is CanvasNode => !!n && n.type !== "group");
                if (!nodes.length) return null;
                const minX = Math.min(...nodes.map(n => n.x));
                const minY = Math.min(...nodes.map(n => n.y));
                const maxX = Math.max(...nodes.map(n => n.x + n.width));
                const maxY = Math.max(...nodes.map(n => n.y + n.height));
                return {id: "__selection__", type: "group", x: minX, y: minY, width: maxX - minX, height: maxY - minY};
            };
            const placeCanvasAiNodes = (anchor: CanvasNode | null, drafts: CanvasAiDraft[]): CanvasNode[] => {
                if (!drafts.length) return [];
                const gapX = 72;
                const gapY = 26;
                const sizes = drafts.map(d => canvasAiNodeSize(d.text));
                const maxW = Math.max(...sizes.map(s => s.width));
                const totalH = sizes.reduce((sum, s) => sum + s.height, 0) + gapY * (drafts.length - 1);
                let x = 0;
                let y = 0;
                if (anchor) {
                    x = anchor.x + anchor.width + gapX;
                    y = Math.round(anchor.y + (anchor.height - totalH) / 2);
                } else if (data.nodes.length) {
                    x = Math.max(...data.nodes.map(n => n.x + n.width)) + gapX;
                    y = Math.min(...data.nodes.map(n => n.y));
                }
                const overlaps = (px: number, py: number) => data.nodes.some(n =>
                    px < n.x + n.width + 24 && px + maxW + 24 > n.x && py < n.y + n.height + 20 && py + totalH + 20 > n.y
                );
                for (let attempt = 0; attempt < 40 && overlaps(x, y); attempt++) {
                    const blockers = data.nodes.filter(n =>
                        x < n.x + n.width + 24 && x + maxW + 24 > n.x && y < n.y + n.height + 20 && y + totalH + 20 > n.y
                    );
                    if (!blockers.length) break;
                    x = Math.max(...blockers.map(n => n.x + n.width + gapX));
                }
                const placed: CanvasNode[] = [];
                let cy = y;
                drafts.forEach((draft, index) => {
                    const size = sizes[index];
                    const node: CanvasNode = {
                        id: newId("n"),
                        type: "text",
                        x: Math.round(x + (maxW - size.width) / 2),
                        y: Math.round(cy),
                        width: size.width,
                        height: size.height,
                        text: draft.text,
                    };
                    if (draft.color) node.color = draft.color;
                    placed.push(node);
                    cy += size.height + gapY;
                });
                return placed;
            };
            const canvasAiEdge = (fromNode: string, toNode: string, label = ""): CanvasEdge => {
                const edge: CanvasEdge = {
                    id: newId("e"),
                    fromNode,
                    fromSide: "right",
                    toNode,
                    toSide: "left",
                    fromEnd: "none",
                    toEnd: "arrow",
                };
                if (label.trim()) edge.label = label.trim().slice(0, 80);
                if (canvasUiSettings.defaultEdgeColor) edge.color = canvasUiSettings.defaultEdgeColor;
                return edge;
            };
            const resolveCanvasAiNodeRef = (ref: string, fallbackIds: string[], rawIdMap?: Map<string, string>): string | null => {
                const value = ref.trim();
                if (!value) return null;
                if (/^(anchor|current|selected|selection|focus|main)$/i.test(value)) return fallbackIds[0] || null;
                if (rawIdMap?.has(value)) return rawIdMap.get(value) || null;
                if (nodeById(value)) return value;
                const wanted = value.toLowerCase();
                const hit = data.nodes.find(n =>
                    canvasNodeLabel(n).toLowerCase() === wanted
                    || String(n.text || "").trim().toLowerCase().startsWith(wanted)
                    || (!!n.file && basename(n.file).toLowerCase() === wanted)
                );
                return hit?.id || null;
            };
            const canvasAiBoardAnchor = (): CanvasNode | null => {
                const nodes = data.nodes.filter(n => n.type !== "group");
                if (!nodes.length) return null;
                const minX = Math.min(...nodes.map(n => n.x));
                const minY = Math.min(...nodes.map(n => n.y));
                const maxX = Math.max(...nodes.map(n => n.x + n.width));
                const maxY = Math.max(...nodes.map(n => n.y + n.height));
                return {id: "__board__", type: "group", x: minX, y: minY, width: maxX - minX, height: maxY - minY};
            };
            const selectedCanvasNoteRefs = (): string[] => {
                const out: string[] = [];
                for (const id of selected) {
                    const node = nodeById(id);
                    if (!node || node.type !== "file" || !node.file) continue;
                    if (!/\.(md|markdown)$/i.test(node.file)) continue;
                    const name = basename(node.file.replace(/\\/g, "/")).replace(/\.(md|markdown)$/i, "").trim();
                    if (name && !out.includes(name)) out.push(name);
                }
                return out;
            };
            const applyCanvasLayoutPlan = (plan: CanvasAiInstructionPlan): number => {
                const layoutDrafts = plan.layoutNodes || [];
                if (!layoutDrafts.length) return 0;
                const ids = new Set(layoutDrafts.map(item => item.nodeId));
                const scopeNodes = data.nodes.filter(n => ids.has(n.id));
                if (!scopeNodes.length) return 0;
                const originX = Math.min(...scopeNodes.map(n => n.x));
                const originY = Math.min(...scopeNodes.map(n => n.y));
                const positions = applyCanvasLayoutDrafts(data.nodes as any, layoutDrafts, {originX, originY});
                let moved = 0;
                positions.forEach((pos, id) => {
                    const node = nodeById(id);
                    if (!node) return;
                    if (node.x !== pos.x || node.y !== pos.y) {
                        node.x = pos.x;
                        node.y = pos.y;
                        moved++;
                    }
                });
                return moved;
            };
            const openCanvasAiExpand = async (): Promise<void> => {
                if (readOnly) {
                    showMessage("只读模式下不能使用 AI 修改画布", 1800, "info");
                    return;
                }
                const anchor = requireSingleSelectedNode("请先选中一个节点，再让 AI 扩展");
                if (!anchor) return;
                if (anchor.type === "group") {
                    showMessage("请先选中一个非分组节点", 1800, "info");
                    return;
                }
                const anchorText = await canvasNodeAiText(anchor);
                if (!anchorText.trim()) {
                    showMessage("当前节点没有可供 AI 扩展的内容", 2000, "info");
                    return;
                }
                const input = await aiPromptText({
                    title: "AI 扩展当前节点",
                    message: `基于选中节点「${canvasNodeLabel(anchor)}」生成 2–5 个相邻节点，并自动连线。`,
                    placeholder: "例如：拆成下一步行动、风险、依赖",
                    suggestions: ["拆成下一步行动", "补充风险与依赖", "给出具体示例", "按主题分支展开"],
                });
                if (input === null) return;
                const instruction = input.trim() || "把当前节点扩展为最有用的相邻节点。";
                showMessage("AI 正在扩展当前节点…", 1800, "info");
                try {
                    const context = await buildCanvasAiContext(32, 220);
                    const system = [
                        "你是 Obsidian / 思源 JSON Canvas 画布助手。只输出一个 JSON 对象，不要解释，不要输出 Markdown 代码围栏。",
                        "任务：把当前焦点节点扩展为同一画布上有用的相邻文本节点。",
                        "输出 schema：",
                        '{"nodes":[{"title":"简短标题","body":"简短正文","relation":"可选连线标签","color":"可选颜色 1-6"}]}',
                        "规则：",
                        "- 优先遵循用户指令；避免重复附近已有观点。",
                        "- 通常返回 2 到 5 个具体节点，除非指令明确需要更少。",
                        "- title 简短易扫读；body 简洁，使用要点或短段落。",
                        "- 不要输出 id、x、y、width、height、edges 或额外说明。",
                    ].join("\n");
                    const user = [
                        "画布现有节点（id / 类型 / 标签 / 摘要）：",
                        context.nodes,
                        "",
                        "画布现有连线：",
                        context.edges,
                        "",
                        `当前选中节点（id=${anchor.id}）：`,
                        anchorText.slice(0, 6000),
                        "",
                        "用户指令：",
                        instruction,
                    ].join("\n");
                    const parsed = await callCanvasAi(system, user);
                    const rawList = Array.isArray(parsed)
                        ? parsed
                        : (Array.isArray(parsed?.nodes) ? parsed.nodes : (Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.children) ? parsed.children : [])));
                    const drafts = rawList
                        .map((item: any) => normalizeCanvasAiDraft(item))
                        .filter((item: CanvasAiDraft | null): item is CanvasAiDraft => !!item)
                        .slice(0, 6);
                    if (!drafts.length) throw new Error("AI 没有返回可用的节点");
                    const placed = placeCanvasAiNodes(anchor, drafts);
                    placed.forEach((node, index) => {
                        data.nodes.push(node);
                        data.edges.push(canvasAiEdge(anchor.id, node.id, drafts[index].relation));
                    });
                    selected = new Set(placed.map(n => n.id));
                    selectedEdge = null;
                    markDirty();
                    renderAll();
                    await saveNow(false);
                    showMessage(`AI 已扩展并添加 ${placed.length} 个节点`, 2800, "info");
                } catch (e: any) {
                    showMessage(`AI 扩展失败：${e?.message || e}`, 4200, "error");
                }
            };
            const openCanvasAiGlobalPrompt = async (modeOpts?: {knowledgeMap?: boolean; reorganize?: boolean}): Promise<void> => {
                if (readOnly) {
                    showMessage("只读模式下不能使用 AI 修改画布", 1800, "info");
                    return;
                }
                const selectedIds = Array.from(selected).filter(id => !!nodeById(id));
                const noteRefs = selectedCanvasNoteRefs();
                const modeTitle = modeOpts?.knowledgeMap ? "AI 知识地图" : modeOpts?.reorganize ? "AI 整理画布布局" : "AI 画布全局指令";
                const modeMessage = modeOpts?.knowledgeMap
                    ? "读取指令中 [[笔记]] 或选中笔记文件节点的内容，生成概念/细节分层并自动连线的知识地图。"
                    : modeOpts?.reorganize
                        ? "按连线关系把选中节点（未选中则整张画布）确定性分层重排；AI 可补充连线，规划失败时自动回退本地布局。"
                        : (selectedIds.length ? `将基于选中的 ${selectedIds.length} 个节点与整个画布执行指令。` : "将基于整个画布执行指令。");
                const modePlaceholder = modeOpts?.knowledgeMap
                    ? "例如：把 [[项目概览]] 整理为知识地图"
                    : modeOpts?.reorganize
                        ? "例如：整理画布结构、按主题重排节点"
                        : "例如：整理画布结构、补充缺失分支、连接相关节点、生成下一步行动";
                const modeDefault = modeOpts?.knowledgeMap
                    ? (noteRefs.length ? `把 ${noteRefs.map(r => `[[${r}]]`).join(" ")} 整理为知识地图` : "把 [[笔记名]] 整理为知识地图")
                    : modeOpts?.reorganize ? "整理画布结构" : "";
                const modeSuggestions = modeOpts?.knowledgeMap
                    ? ["整理为知识地图", "换成思维导图结构", "提炼概念与细节层级"]
                    : modeOpts?.reorganize
                        ? ["整理画布结构", "按主题重排节点", "按依赖关系分层布局"]
                        : ["整理画布结构", "补充缺失分支", "连接相关节点", "生成下一步行动", "找出风险与依赖"];
                const input = await aiPromptText({
                    title: modeTitle,
                    message: modeMessage,
                    placeholder: modePlaceholder,
                    defaultValue: modeDefault,
                    suggestions: modeSuggestions,
                });
                if (input === null) return;
                const instruction = input.trim();
                if (!instruction) {
                    showMessage("请输入要执行的画布指令", 1800, "info");
                    return;
                }
                showMessage(modeOpts?.knowledgeMap ? "AI 正在整理知识地图…" : modeOpts?.reorganize ? "正在整理画布布局…" : "AI 正在处理画布指令…", 1800, "info");
                try {
                    const wantsKnowledgeMap = !!modeOpts?.knowledgeMap || isCanvasKnowledgeMapInstruction(instruction);
                    const wikiRefs = extractCanvasWikiRefs(instruction);
                    const refs = wikiRefs.length ? wikiRefs : (wantsKnowledgeMap ? noteRefs : []);
                    if (wantsKnowledgeMap && refs.length) {
                        const notes: {ref: string; path: string; content: string}[] = [];
                        for (const ref of refs.slice(0, 6)) {
                            try {
                                const resolved = await resolveWikilink(ref, dirname(path));
                                const resolvedPath = resolved?.path ? String(resolved.path).replace(/\\/g, "/") : "";
                                if (!resolvedPath) continue;
                                const content = String(await readTextFile(resolvedPath) || "").trim();
                                if (content) notes.push({ref, path: resolvedPath, content: content.slice(0, 12000)});
                            } catch { /* 单篇读取失败不阻塞其余引用 */ }
                        }
                        if (!notes.length) throw new Error("未找到指令中 [[...]] 引用的笔记，请检查笔记名或选中画布中的笔记文件节点");
                        const boardContext = await buildCanvasAiContext(24, 140);
                        const system = [
                            "你是 Obsidian / 思源 JSON Canvas 知识地图助手。只输出一个 JSON 对象，不要解释，不要输出 Markdown 代码围栏。",
                            "任务：把引用的笔记内容整理成结构化知识地图（概念→细节分层），并尽量连接到画布已有节点。",
                            "输出 schema：",
                            '{"nodes":[{"id":"k1","type":"concept|detail","title":"简短标题","content":"要点/说明","level":1,"group":"可选分组"}],"edges":[{"from":"k1","to":"k2","relation":"可选关系标签"}],"boardConnections":[{"nodeId":"k1","existingNodeId":"画布已有节点 id","relation":"可选关系标签"}]}',
                            "规则：",
                            "- 通常 4 到 12 个节点；concept 为一级主题（level 1），detail 为支撑细节（level 2+）。",
                            "- 每个节点必须给出唯一 id；edges 只能引用这些 id，且不要自环。",
                            "- 只有确实相关时才用 boardConnections 把新节点连到画布已有节点（existingNodeId 必须来自画布上下文）。",
                            "- 标题简洁，正文用短要点；不要输出坐标、尺寸或额外说明。",
                        ].join("\n");
                        const user = [
                            "画布已有节点（id / 类型 / 标签 / 摘要）：",
                            boardContext.nodes,
                            "",
                            "引用笔记内容：",
                            notes.map(item => `### [[${item.ref}]]\n${item.content}`).join("\n\n").slice(0, 26000),
                            "",
                            selectedIds.length ? `当前选中节点 id：${selectedIds.join(", ")}` : "当前没有选中节点。",
                            "",
                            "用户指令：",
                            instruction,
                        ].join("\n");
                        const blueprint = parseCanvasKnowledgeMapResponse(await callCanvasAi(system, user), {
                            existingNodeIds: data.nodes.filter(n => n.type !== "group").map(n => n.id),
                        });
                        const anchor = selectionBoundingAnchor() || canvasAiBoardAnchor();
                        const layout = layoutCanvasKnowledgeMap(blueprint, {
                            measure: (text: string) => canvasAiNodeSize(text),
                            makeId: () => newId("n"),
                            existingNodeIds: new Set(data.nodes.map(n => n.id)),
                            anchor,
                        });
                        if (!layout.nodes.length) throw new Error("知识地图没有可添加的节点");
                        const addedIds: string[] = [];
                        layout.nodes.forEach(node => {
                            const item: CanvasNode = {
                                id: node.id,
                                type: "text",
                                x: node.x,
                                y: node.y,
                                width: node.width,
                                height: node.height,
                                text: node.text || "",
                            };
                            data.nodes.push(item);
                            addedIds.push(item.id);
                        });
                        let addedEdges = 0;
                        layout.edges.forEach(edge => {
                            const duplicate = data.edges.some(e => e.fromNode === edge.fromNode && e.toNode === edge.toNode && (e.label || "") === edge.label);
                            if (duplicate) return;
                            data.edges.push(canvasAiEdge(edge.fromNode, edge.toNode, edge.label));
                            addedEdges++;
                        });
                        selected = new Set(addedIds);
                        selectedEdge = null;
                        markDirty();
                        renderAll();
                        await saveNow(false);
                        showMessage(`AI 已生成知识地图：新增 ${addedIds.length} 个节点、${addedEdges} 条连线`, 3200, "info");
                        return;
                    }
                    if (modeOpts?.reorganize || isCanvasReorganizeInstruction(instruction)) {
                        const fallbackPlan = buildDeterministicCanvasReorganizationPlan(data.nodes as any, data.edges as any, {
                            selectedIds,
                            instruction,
                        });
                        if (!fallbackPlan.layoutNodes.length) throw new Error("当前画布没有可整理的节点");
                        let plan = fallbackPlan;
                        try {
                            const context = await buildCanvasAiContext(40, 180);
                            const system = [
                                "你是 Obsidian / 思源 JSON Canvas 画布整理助手。只输出一个 JSON 对象，不要解释，不要输出 Markdown 代码围栏。",
                                "任务：为画布节点规划清晰的分层布局（column 从左到右，row 从上到下），可补充/重建有意义的连线。",
                                "输出 schema：",
                                '{"addNodes":[],"addEdges":[{"fromNode":"已有节点 id","toNode":"已有节点 id","label":"可选"}],"layoutNodes":[{"nodeId":"已有节点 id","column":0,"row":0}],"replaceExistingEdges":false}',
                                "规则：",
                                "- nodeId / fromNode / toNode 必须使用画布上下文中的精确 id。",
                                "- column、row 为从 0 开始的整数；同一列节点按 row 从上到下排列，避免重叠与少交叉。",
                                "- 不要新增节点（addNodes 保持空数组）；不需要连线时 addEdges 为空数组。",
                                "- 优先保持原有连接语义与分组关系，只调整布局和必要连线。",
                            ].join("\n");
                            const user = [
                                "画布节点（id / 类型 / 尺寸 / 标签 / 摘要）：",
                                data.nodes.filter(n => n.type !== "group").slice(0, 80).map(n => `- ${n.id} | ${n.type} | ${Math.round(n.width)}x${Math.round(n.height)} | ${canvasNodeLabel(n)}`).join("\n") || "（无）",
                                "",
                                "画布现有连线：",
                                context.edges,
                                "",
                                selectedIds.length ? `本次整理范围（选中节点）：${selectedIds.join(", ")}` : "本次整理范围：整张画布",
                                "",
                                "用户指令：",
                                instruction,
                            ].join("\n");
                            const reviewed = parseCanvasInstructionResponse(await callCanvasAi(system, user));
                            plan = mergeCanvasReorganizationPlans(reviewed, fallbackPlan);
                        } catch (e) {
                            console.warn("[Canvas AI] 整理规划不可用，使用确定性布局回退:", e);
                        }
                        const scopeIds = selectedIds.length ? selectedIds : data.nodes.filter(n => n.type !== "group").map(n => n.id);
                        if (plan.replaceExistingEdges && scopeIds.length > 1) {
                            const scopeSet = new Set(scopeIds);
                            data.edges = data.edges.filter(edge => !(scopeSet.has(edge.fromNode) && scopeSet.has(edge.toNode)));
                        }
                        const moved = applyCanvasLayoutPlan(plan);
                        let addedEdges = 0;
                        for (const rawEdge of plan.addEdges || []) {
                            const from = resolveCanvasAiNodeRef(rawEdge.fromNode, selectedIds);
                            const to = resolveCanvasAiNodeRef(rawEdge.toNode, selectedIds);
                            if (!from || !to || from === to) continue;
                            const duplicate = data.edges.some(e => e.fromNode === from && e.toNode === to && (e.label || "") === rawEdge.label);
                            if (duplicate) continue;
                            data.edges.push(canvasAiEdge(from, to, rawEdge.label));
                            addedEdges++;
                        }
                        markDirty();
                        renderAll();
                        await saveNow(false);
                        showMessage(`AI 已整理画布：移动 ${moved} 个节点、调整 ${addedEdges} 条连线`, 3200, "info");
                        return;
                    }
                    const context = await buildCanvasAiContext(40, 240);
                    const system = [
                        "你是 Obsidian / 思源 JSON Canvas 画布助手。只输出一个 JSON 对象，不要解释，不要输出 Markdown 代码围栏。",
                        "你可以新增文本节点，也可以用连线连接画布上已有节点。",
                        "输出 schema：",
                        '{"addNodes":[{"id":"n_1","title":"简短标题","body":"简短正文","connectTo":"已有节点 id 或 anchor；留空表示自由放置","relation":"可选连线标签","color":"可选颜色 1-6"}],"addEdges":[{"fromNode":"已有节点 id / anchor / 新节点 id(如 n_1)","toNode":"...","label":"可选标签"}]}',
                        "规则：",
                        "- 引用已有节点时必须使用画布上下文中给出的精确 id；可用 anchor/current 指代选中焦点节点。",
                        "- 没有选中节点时不要使用 anchor/current 占位符。",
                        "- 新节点可提供临时 id（如 n_1）供 addEdges 引用，但不要输出 x、y、width、height。",
                        "- 不需要新增节点时返回空 addNodes 数组；不需要新增连线时返回空 addEdges 数组。",
                        "- 保持简洁、高价值，新增节点通常 1 到 6 个。",
                    ].join("\n");
                    const user = [
                        "画布现有节点（id / 类型 / 标签 / 摘要）：",
                        context.nodes,
                        "",
                        "画布现有连线：",
                        context.edges,
                        "",
                        selectedIds.length ? `当前选中节点 id：${selectedIds.join(", ")}` : "当前没有选中节点。",
                        "",
                        "用户指令：",
                        instruction,
                    ].join("\n");
                    const parsed = await callCanvasAi(system, user);
                    let rawNodes: any[] = [];
                    let rawEdges: any[] = [];
                    let rawLayouts: any[] = [];
                    if (Array.isArray(parsed)) {
                        rawNodes = parsed.filter(item => !(item && typeof item === "object" && ("fromNode" in item || "from" in item) && ("toNode" in item || "to" in item)));
                        rawEdges = parsed.filter(item => item && typeof item === "object" && ("fromNode" in item || "from" in item) && ("toNode" in item || "to" in item));
                    } else if (parsed && typeof parsed === "object") {
                        rawNodes = Array.isArray(parsed.addNodes) ? parsed.addNodes : (Array.isArray(parsed.nodes) ? parsed.nodes : (Array.isArray(parsed.items) ? parsed.items : []));
                        rawEdges = Array.isArray(parsed.addEdges) ? parsed.addEdges : (Array.isArray(parsed.edges) ? parsed.edges : []);
                        rawLayouts = Array.isArray(parsed.layoutNodes) ? parsed.layoutNodes : [];
                    }
                    const drafts = rawNodes
                        .map(item => normalizeCanvasAiDraft(item))
                        .filter((item: CanvasAiDraft | null): item is CanvasAiDraft => !!item)
                        .slice(0, 10);
                    if (!drafts.length && !rawEdges.length && !rawLayouts.length) throw new Error("AI 没有返回可应用的节点或连线");
                    const rawIdMap = new Map<string, string>();
                    const grouped = new Map<string, CanvasAiDraft[]>();
                    for (const draft of drafts) {
                        const targetId = draft.connectTo ? resolveCanvasAiNodeRef(draft.connectTo, selectedIds) : null;
                        const key = targetId || "__floating__";
                        const group = grouped.get(key) || [];
                        group.push(draft);
                        grouped.set(key, group);
                    }
                    const addedNodeIds: string[] = [];
                    let addedEdges = 0;
                    grouped.forEach((group, key) => {
                        const targetNode = key !== "__floating__" ? nodeById(key) || null : null;
                        const anchor = targetNode || selectionBoundingAnchor();
                        const placed = placeCanvasAiNodes(anchor, group);
                        placed.forEach((node, index) => {
                            const draft = group[index];
                            data.nodes.push(node);
                            addedNodeIds.push(node.id);
                            if (draft.rawId && !rawIdMap.has(draft.rawId)) rawIdMap.set(draft.rawId, node.id);
                            if (targetNode) {
                                const duplicate = data.edges.some(e => e.fromNode === targetNode.id && e.toNode === node.id && (e.label || "") === draft.relation);
                                if (!duplicate) {
                                    data.edges.push(canvasAiEdge(targetNode.id, node.id, draft.relation));
                                    addedEdges++;
                                }
                            }
                        });
                    });
                    for (const rawEdge of rawEdges) {
                        if (!rawEdge || typeof rawEdge !== "object") continue;
                        const fromRef = canvasAiString(rawEdge.fromNode ?? rawEdge.from ?? rawEdge.source);
                        const toRef = canvasAiString(rawEdge.toNode ?? rawEdge.to ?? rawEdge.target);
                        const from = resolveCanvasAiNodeRef(fromRef, selectedIds, rawIdMap);
                        const to = resolveCanvasAiNodeRef(toRef, selectedIds, rawIdMap);
                        if (!from || !to || from === to) continue;
                        const label = canvasAiString(rawEdge.label ?? rawEdge.relation).slice(0, 80);
                        if (data.edges.some(e => e.fromNode === from && e.toNode === to && (e.label || "") === label)) continue;
                        data.edges.push(canvasAiEdge(from, to, label));
                        addedEdges++;
                    }
                    let movedNodes = 0;
                    if (rawLayouts.length) {
                        try {
                            const plan = parseCanvasInstructionResponse(JSON.stringify({layoutNodes: rawLayouts}));
                            movedNodes = applyCanvasLayoutPlan(plan);
                        } catch { /* 忽略不可用的布局项 */ }
                    }
                    if (!addedNodeIds.length && addedEdges === 0 && !movedNodes) throw new Error("AI 返回的节点或连线无法应用到当前画布");
                    if (addedNodeIds.length) {
                        selected = new Set(addedNodeIds);
                        selectedEdge = null;
                    }
                    markDirty();
                    renderAll();
                    await saveNow(false);
                    showMessage(`AI 已应用画布指令：新增 ${addedNodeIds.length} 个节点、${addedEdges} 条连线${movedNodes ? `、移动 ${movedNodes} 个节点` : ""}`, 3200, "info");
                } catch (e: any) {
                    showMessage(`AI 画布指令失败：${e?.message || e}`, 4200, "error");
                }
            };
            const openCanvasAiDocument = async (mode: CanvasDocumentMode): Promise<void> => {
                const label = mode === "slides" ? "幻灯片" : "文章";
                const defaultInstruction = mode === "slides"
                    ? "根据当前画布生成一份结构清晰的幻灯片，每页有明确标题与要点"
                    : "根据当前画布生成一篇结构清晰、连贯完整的文章";
                const input = await aiPromptText({
                    title: `AI 生成${label}（画布 → Markdown 笔记）`,
                    message: "读取当前画布节点内容与连线关系，整理为可继续编辑的 Markdown 笔记；不会修改当前画布。",
                    placeholder: mode === "slides" ? "例如：按主题分为 6 页，每页 3–5 个要点" : "例如：面向新读者，保留节点间的因果与层级关系",
                    defaultValue: defaultInstruction,
                    suggestions: mode === "slides"
                        ? ["按主题整理为 5–8 页幻灯片", "每页标题加 3–5 个要点", "加入开场与总结页"]
                        : ["整理为完整长文并保留节点关系", "写成面向新读者的入门文章", "突出结论与行动建议"],
                });
                if (input === null) return;
                const instruction = input.trim() || defaultInstruction;
                const defaultName = defaultCanvasDocumentName(path, mode);
                const targetInput = await promptCanvasInput(`保存${label}笔记`, "相对当前画布目录的文件名，或以 / 开头的库内路径", defaultName);
                if (!targetInput) return;
                let targetPath = targetInput.replace(/\\/g, "/").trim();
                if (!/\.(md|markdown)$/i.test(targetPath)) targetPath += ".md";
                if (!targetPath.startsWith("/")) targetPath = joinPath(dirname(path), targetPath);
                showMessage(`AI 正在生成${label}…`, 1800, "info");
                try {
                    const context = await buildCanvasAiContext(80, 600);
                    const system = mode === "slides"
                        ? [
                            "你是专业的内容策划与演示文稿作者。根据 JSON Canvas 画布内容生成 Markdown 幻灯片。",
                            "只输出 Markdown 正文，不要代码围栏，不要解释。",
                            "格式规则：",
                            "- 每页之间用单独一行 --- 分隔；",
                            "- 每页以二级标题（## 页面标题）开头，下面用 3–6 条简洁要点（- 开头）或短段落；",
                            "- 第一页为封面/主题概览，最后一页为总结或下一步行动；",
                            "- 保留画布节点之间的逻辑关系（因果、层级、依赖、对比），不要编造画布外的无关内容。",
                            "- 默认 5–10 页，除非用户指令另有要求。",
                        ].join("\n")
                        : [
                            "你是专业的作家与编辑。根据 JSON Canvas 画布内容生成一篇完整的 Markdown 文章。",
                            "只输出 Markdown 正文，不要代码围栏，不要解释。",
                            "格式规则：",
                            "- 以一级标题（# 文章标题）开头，使用清晰的二级/三级标题组织章节；",
                            "- 保留画布节点之间的逻辑关系（因果、层级、依赖、对比），把零散节点连接成连贯叙述；",
                            "- 可适当补充过渡与背景，但不要编造与画布矛盾的事实；",
                            "- 结尾给出结论或行动建议。",
                        ].join("\n");
                    const user = [
                        "画布节点（id / 类型 / 标签 / 内容摘要）：",
                        context.nodes,
                        "",
                        "画布连线（A -> B [关系]）：",
                        context.edges,
                        "",
                        "用户指令：",
                        instruction,
                    ].join("\n");
                    const raw = await callCanvasAiText(system, user);
                    const title = basename(targetPath).replace(/\.(md|markdown)$/i, "");
                    const markdown = normalizeCanvasDocumentMarkdown(raw, mode, {title});
                    await writeFile(targetPath, markdown);
                    showMessage(`已生成${label}笔记：${basename(targetPath)}`, 2800, "info");
                    if (isMobileFrontend()) openFileOnMobile(plugin, targetPath);
                    else openMarkdownTab(plugin as any, targetPath);
                } catch (e: any) {
                    showMessage(`AI 生成${label}失败：${e?.message || e}`, 4200, "error");
                }
            };
            const DIRECT_CANVAS_COMMANDS: Record<string, () => void | Promise<void>> = {
                "ai-expand-node": openCanvasAiExpand,
                "ai-global-prompt": openCanvasAiGlobalPrompt,
                "ai-knowledge-map": () => openCanvasAiGlobalPrompt({knowledgeMap: true}),
                "ai-reorganize": () => openCanvasAiGlobalPrompt({reorganize: true}),
                "ai-article": () => openCanvasAiDocument("article"),
                "ai-slides": () => openCanvasAiDocument("slides"),
                "swap-nodes": swapSelectedNodes,
                "zoom-to-selection": zoomToSelection,
                "select-all-edges": () => selectEdgesByMode("all"),
                "select-connected-edges": () => selectEdgesByMode("connected"),
                "select-incoming-edges": () => selectEdgesByMode("incoming"),
                "select-outgoing-edges": () => selectEdgesByMode("outgoing"),
                "zoom-to-fit": fitView,
                "group-selection": groupSelection,
                "ungroup-selection": ungroupSelection,
                "wrap-slide": () => addSlideGroup(true),
                "create-new-slide": () => addSlideGroup(false),
                "encapsulate-selection": () => { void encapsulateSelection(); },
                "node-templates": openCanvasTemplatesMenu,
                "save-node-template": () => { void saveSelectionAsTemplate(); },
                "set-start-node": () => {
                    const node = requireSingleSelectedNode("请先选中一个节点，再设为演示起始页");
                    if (node) toggleStartSlide(node);
                },
                "start-presentation": () => openPresentation("start"),
                "continue-presentation": () => openPresentation("selection"),
                "end-presentation": () => {
                    if (!clickPresentationControl("exit")) showMessage("当前未在演示模式", 1500, "info");
                },
                "present-previous": () => {
                    if (!clickPresentationControl("prev")) showMessage("当前未在演示模式", 1500, "info");
                },
                "present-next": () => {
                    if (!clickPresentationControl("next")) showMessage("当前未在演示模式", 1500, "info");
                },
                "toggle-collapse-group": () => {
                    if (selected.size !== 1) {
                        showMessage("请先选中一个分组节点", 1600, "info");
                        return;
                    }
                    const node = nodeById(Array.from(selected)[0]);
                    if (!node || node.type !== "group") {
                        showMessage("请先选中一个分组节点", 1600, "info");
                        return;
                    }
                    toggleGroupCollapsed(node.id);
                },
                "flip-horizontal": () => flipSelection("h"),
                "flip-vertical": () => flipSelection("v"),
                "copy-wikilink-to-node": () => {
                    const node = requireSingleSelectedNode("请先选中一个节点后再复制双链");
                    if (node) void copyNodeWikilink(node);
                },
                "export-selected-image": () => { void exportSelectionImage("png"); },
                "clone-node-up": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") cloneNodeDirection(node, "up"); },
                "clone-node-down": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") cloneNodeDirection(node, "down"); },
                "clone-node-left": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") cloneNodeDirection(node, "left"); },
                "clone-node-right": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") cloneNodeDirection(node, "right"); },
                "expand-node-up": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") resizeNodeByDirection(node, "up"); },
                "expand-node-down": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") resizeNodeByDirection(node, "down"); },
                "expand-node-left": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") resizeNodeByDirection(node, "left"); },
                "expand-node-right": () => { const node = requireSingleSelectedNode("请先选中一个非分组节点"); if (node && node.type !== "group") resizeNodeByDirection(node, "right"); },
                "navigate-up": () => navigateNodeDirection("up"),
                "navigate-down": () => navigateNodeDirection("down"),
                "navigate-left": () => navigateNodeDirection("left"),
                "navigate-right": () => navigateNodeDirection("right"),
                "pull-outgoing-links": () => {
                    if (pullCommandBusy) {
                        showMessage("正在导入出链，请稍候…", 1600, "info");
                        return;
                    }
                    pullCommandBusy = true;
                    void pullOutgoingLinksToCanvas().finally(() => { pullCommandBusy = false; });
                },
                "pull-backlinks": () => {
                    if (pullCommandBusy) {
                        showMessage("正在导入，请稍候…", 1600, "info");
                        return;
                    }
                    pullCommandBusy = true;
                    void pullBacklinksToCanvas().finally(() => { pullCommandBusy = false; });
                },
                "pin-pdf-page": () => {
                    const node = requireSingleSelectedNode("请先选中一个 PDF 页面节点");
                    if (!node) return;
                    if (node.type !== "file" || !/\.pdf$/i.test(node.file || "")) {
                        showMessage("请先选中一个 PDF 文件节点", 2200, "info");
                        return;
                    }
                    const pageNum = pdfPageNumberFromSubpath(node.subpath);
                    if (!pageNum) {
                        showMessage("该 PDF 节点没有页码（#page=N），无法固定", 2600, "info");
                        return;
                    }
                    if (pdfSubpathPinned(node.subpath)) {
                        showMessage(`第 ${pageNum} 页已经固定`, 2000, "info");
                        return;
                    }
                    node.subpath = pdfSubpathWithPinned(node.subpath, true);
                    markDirty();
                    renderAll();
                    showMessage(`已固定 PDF 第 ${pageNum} 页`, 2000, "info");
                },
                "annotate-pdf": () => {
                    if (readOnly) {
                        showMessage("只读模式下不能向画布导入 PDF 批注页面", 2400, "info");
                        return;
                    }
                    void (async () => {
                        const picked = await pickCanvasFile(dirname(path));
                        if (!picked) return;
                        const resolved = resolveCanvasFilePath(path, picked);
                        if (!resolved || !/\.pdf$/i.test(resolved)) {
                            showMessage("请选择 PDF 文件", 2200, "info");
                            return;
                        }
                        await insertPdfPagesForFile(picked);
                    })();
                },
            };

            const CANVAS_COMMAND_ACTIONS: Record<string, string> = {
                "add-text": "add-text",
                "add-file": "add-file",
                "add-link": "add-link",
                "add-group": "add-group",
                "toggle-readonly": "readonly",
                "toggle-focus": "focus",
                "toggle-connect": "connect",
                "duplicate-node": "duplicate",
                "fit-view": "fit",
                "zoom-in": "zoom-in",
                "zoom-out": "zoom-out",
                "present": "present",
                "export-svg": "export-svg",
                "export-png": "export-png",
                "open-settings": "canvas-settings",
            };
            const commandRoot = canvasRoot || this.element;
            const onCanvasCommandEvent = (ev: Event) => {
                if (!canvasUiSettings.commandsFeatureEnabled) return;
                const action = String((ev as CustomEvent)?.detail?.action || "");
                if (!action) return;
                const direct = DIRECT_CANVAS_COMMANDS[action];
                if (direct) {
                    try { promotePreviewTab(this); } catch { /* ignore */ }
                    void direct();
                    return;
                }
                const act = CANVAS_COMMAND_ACTIONS[action] || action;
                const btn = this.element.querySelector(`[data-canvas-act="${act}"]`) as HTMLElement | null;
                if (btn) btn.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
            };
            commandRoot.addEventListener("syfe:canvas-command", onCanvasCommandEvent);
            edgeHighlightSel?.addEventListener("change", () => {
                const val = edgeHighlightSel.value;
                edgeHighlightMode = val === "incoming" || val === "outgoing" || val === "none" ? val : "all";
                renderAll();
            });
            shapeSel?.addEventListener("change", () => {
                if (readOnly) { renderAll(); return; }
                if (!selectedEdge) return;
                const edge = data.edges.find((e) => e.id === selectedEdge);
                if (!edge) return;
                const val = shapeSel.value;
                if (val === "straight" || val === "step" || val === "astar") edge.shape = val;
                else delete edge.shape;
                markDirty();
                renderAll();
            });
            edgeLineSel?.addEventListener("change", () => {
                if (readOnly) { renderAll(); return; }
                if (!selectedEdge) return;
                const edge = data.edges.find((e) => e.id === selectedEdge);
                if (!edge) return;
                const val = edgeLineSel.value;
                if (val === "solid") delete edge.lineStyle;
                else edge.lineStyle = val as CanvasEdge["lineStyle"];
                markDirty();
                renderAll();
            });
            startArrowSel?.addEventListener("change", () => {
                if (readOnly) { renderAll(); return; }
                if (!selectedEdge) return;
                const edge = data.edges.find((en) => en.id === selectedEdge);
                if (!edge) return;
                const val = startArrowSel.value;
                if (val === "none" || val === "triangle") delete edge.fromEnd;
                else edge.fromEnd = normalizeArrowStyle(val, "none");
                markDirty();
                renderAll();
            });
            endArrowSel?.addEventListener("change", () => {
                if (readOnly) { renderAll(); return; }
                if (!selectedEdge) return;
                const edge = data.edges.find((en) => en.id === selectedEdge);
                if (!edge) return;
                const val = endArrowSel.value;
                if (val === "triangle") delete edge.toEnd;
                else edge.toEnd = normalizeArrowStyle(val, "triangle");
                markDirty();
                renderAll();
            });
            bindAct("edge-flip", () => {
                if (!selectedEdge) return;
                const edge = data.edges.find((en) => en.id === selectedEdge);
                if (!edge) return;
                const oldFromNode = edge.fromNode;
                const oldToNode = edge.toNode;
                const oldFromSide = edge.fromSide;
                const oldToSide = edge.toSide;
                edge.fromNode = oldToNode;
                edge.toNode = oldFromNode;
                edge.fromSide = oldToSide || "left";
                edge.toSide = oldFromSide || "right";
                // 箭头位置（fromEnd/toEnd）保持不变：单箭头仍指向新的终点，双向箭头仍两端都有
                markDirty();
                renderAll();
            });
            bindAct("edge-floating", () => {
                if (!selectedEdge) return;
                const edge = data.edges.find((en) => en.id === selectedEdge);
                if (!edge) return;
                const state = edgeFloatingState(edge);
                const fullyFloating = state.from && state.to;
                setEdgeFloatingState(edge, !fullyFloating, !fullyFloating);
                markDirty();
                renderAll();
                showMessage(fullyFloating ? "已关闭自动连接侧" : "已开启自动连接侧", 1500, "info");
            });
            nodeShapeSel?.addEventListener("change", (e) => {
                e.stopPropagation();
                if (readOnly) { renderAll(); return; }
                if (selected.size !== 1) return;
                const node = nodeById(Array.from(selected)[0]);
                if (!node || node.type === "group") return;
                const val = nodeShapeSel.value;
                if (val === "round" || val === "pill" || val === "ellipse" || val === "circle" || val === "diamond" || val === "parallelogram" || val === "hexagon" || val === "predefined-process" || val === "document" || val === "database") node.shape = val;
                else delete node.shape;
                markDirty();
                renderAll();
            });
            colorSel.addEventListener("change", () => {
                if (readOnly) { renderAll(); return; }
                const color = colorSel.value;
                if (selectedEdge) {
                    const edge = data.edges.find((e) => e.id === selectedEdge);
                    if (edge) { if (color) edge.color = color; else delete edge.color; markDirty(); renderAll(); }
                    return;
                }
                let changed = false;
                for (const id of selected) {
                    const n = nodeById(id);
                    if (!n) continue;
                    if (color) n.color = color; else delete n.color;
                    changed = true;
                }
                if (changed) { markDirty(); renderAll(); }
            });

            // ===== 画布交互：平移 / 缩放 / 键盘 =====
            stage.addEventListener("mousedown", (ev) => {
                if (ev.button !== 0) return;
                const target = ev.target as HTMLElement;
                if (target.closest(".syfe-canvas__node") || target.closest(".syfe-canvas__edge")) return;
                try { stage.focus({preventScroll: true}); } catch { /* ignore */ }
                if (editingId) {
                    const el = nodeEls.get(editingId);
                    const ta = el?.querySelector("textarea") as HTMLTextAreaElement | null;
                    ta?.blur();
                }
                if (connectMode) { connectFrom = null; renderAll(); return; }
                if (selected.size || selectedEdge) {
                    selected = new Set();
                    selectedEdge = null;
                    renderAll();
                }
                const start = {x: ev.clientX, y: ev.clientY, panX, panY};
                let moved = false;
                const onMove = (e: PointerEvent) => {
                    if (!moved && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 2) return;
                    moved = true;
                    if (lockPan) return;
                    stage.classList.add("is-panning");
                    panX = start.panX + (e.clientX - start.x);
                    panY = start.panY + (e.clientY - start.y);
                    applyTransform();
                };
                const onUp = () => {
                    stage.classList.remove("is-panning");
                    window.removeEventListener("pointermove", onMove);
                    window.removeEventListener("pointerup", onUp);
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
            });

            stage.addEventListener("contextmenu", (ev) => {
                const target = ev.target as HTMLElement;
                if (target.closest(".syfe-canvas__node") || target.closest(".syfe-canvas__edge")) return;
                ev.preventDefault();
                if (readOnly) return;
                const menu = new Menu("syfe-canvas-stage-menu");
                menu.addItem({icon: "iconSparkles", id: "stage-ai-global-prompt", label: "AI 画布全局指令…", click: () => void openCanvasAiGlobalPrompt()});
                menu.addItem({icon: "iconSparkles", id: "stage-ai-knowledge-map", label: "AI 知识地图（[[笔记]] 转画布）…", click: () => void openCanvasAiGlobalPrompt({knowledgeMap: true})});
                menu.addItem({icon: "iconSparkles", id: "stage-ai-reorganize", label: "AI 整理画布布局（可回退）", click: () => void openCanvasAiGlobalPrompt({reorganize: true})});
                menu.addItem({icon: "iconSparkles", id: "stage-ai-article", label: "AI 生成文章（画布 → Markdown 笔记）…", click: () => void openCanvasAiDocument("article")});
                menu.addItem({icon: "iconSparkles", id: "stage-ai-slides", label: "AI 生成幻灯片（画布 → Markdown 笔记）…", click: () => void openCanvasAiDocument("slides")});
                menu.addSeparator();
                menu.addItem({
                    icon: "iconGallery",
                    id: "stage-new-slide",
                    label: `新建幻灯片分组（${canvasUiSettings.slideWidth}×${canvasUiSettings.slideHeight}）`,
                    click: () => addSlideGroup(false),
                });
                menu.addItem({icon: "iconFullscreen", id: "stage-fit", label: "适应窗口", click: () => fitView()});
                menu.open({x: ev.clientX, y: ev.clientY});
            });

            stage.addEventListener("dblclick", (ev) => {
                if (readOnly || connectMode) return;
                const target = ev.target as HTMLElement;
                if (target.closest(".syfe-canvas__node") || target.closest(".syfe-canvas__edge")) return;
                const rect = stage.getBoundingClientRect();
                const worldX = (ev.clientX - rect.left - panX) / zoom;
                const worldY = (ev.clientY - rect.top - panY) / zoom;
                if (ev.altKey || canvasUiSettings.doubleClickNodeType === "file") {
                    void pickCanvasFile(dirname(path)).then((file) => {
                        if (!file) return;
                        const fw = canvasUiSettings.fileWidth;
                        const fh = canvasUiSettings.fileHeight;
                        addNode("file", {
                            file,
                            x: snapVal(worldX - fw / 2),
                            y: snapVal(worldY - fh / 2),
                            width: fw,
                            height: fh,
                        });
                    });
                    return;
                }
                const width = canvasUiSettings.textWidth;
                const height = canvasUiSettings.textHeight;
                const node = addNode("text", {
                    x: snapVal(worldX - width / 2),
                    y: snapVal(worldY - height / 2),
                    width,
                    height,
                    text: "",
                });
                const el = nodeEls.get(node.id);
                if (el) startEditText(node, el);
            });

            stage.addEventListener("wheel", (ev) => {
                ev.preventDefault();
                const rect = stage.getBoundingClientRect();
                zoomAt(ev.deltaY < 0 ? 1.1 : 1 / 1.1, ev.clientX - rect.left, ev.clientY - rect.top);
            }, {passive: false});

            const focusNodeById = (id: string) => {
                const node = nodeById(id);
                if (!node) {
                    showMessage(`未找到链接的节点：${id}`, 2200, "info");
                    return;
                }
                const rect = stage.getBoundingClientRect();
                const viewW = rect.width || 900;
                const viewH = rect.height || 600;
                zoom = Math.max(0.4, Math.min(1.6, Math.min((viewW - 120) / Math.max(80, node.width), (viewH - 120) / Math.max(80, node.height))));
                panX = (viewW - node.width * zoom) / 2 - node.x * zoom;
                panY = (viewH - node.height * zoom) / 2 - node.y * zoom;
                selected = new Set([node.id]);
                selectedEdge = null;
                applyTransform();
                renderAll();
                const el = nodeEls.get(node.id);
                if (el) {
                    el.classList.add("is-focus-target");
                    window.setTimeout(() => el.classList.remove("is-focus-target"), 1500);
                }
                hintEl.textContent = `已定位到节点：${staticNodeLabel(node)}`;
            };
            const onFocusNodeEvent = (ev: Event) => {
                if (!canvasUiSettings.enableSingleNodeLinks) return;
                const detail = (ev as CustomEvent).detail;
                if (!detail || detail.path !== path || !detail.nodeId) return;
                focusNodeById(String(detail.nodeId));
            };
            window.addEventListener("syfe:canvas-focus-node", onFocusNodeEvent);
    /** 外部模块（如 QuickAdd Canvas 捕获）已写回磁盘时，同步当前内存节点并重绘，避免后续保存覆盖外部修改。 */
    const onCanvasExternalMutate = (ev: Event) => {
        const detail = (ev as CustomEvent).detail;
        if (!detail || detail.path !== path) return;
        const node = detail.nodeId ? data.nodes.find(n => n.id === String(detail.nodeId)) : null;
        if (!node) return;
        if (typeof detail.text === "string") node.text = detail.text;
        else if (typeof detail.mutate === "function") detail.mutate(data, node);
        if (saveTimer) { window.clearTimeout(saveTimer); saveTimer = undefined; }
        setDirty(false, "");
        renderAll();
        invalidateCanvasPortalCache(resolveCanvasFilePath("", path));
    };
    window.addEventListener("syfe:canvas-external-mutate", onCanvasExternalMutate);

            /** advanced-uri 的 canvasviewport 数字解析：- 不改，--N/++N 相对当前值调整。 */
            const resolveCanvasViewportValue = (raw: unknown, current: number): number | null => {
                const s = String(raw ?? "").trim();
                if (!s || s === "-") return null;
                if (s.startsWith("--") || s.startsWith("++")) {
                    const delta = Number(s.slice(1));
                    return Number.isFinite(delta) ? current + delta : null;
                }
                const n = Number(s);
                return Number.isFinite(n) ? n : null;
            };
            const onCanvasUriEvent = (ev: Event) => {
                const detail = (ev as CustomEvent).detail;
                if (!detail || detail.path !== path) return;
                if (Array.isArray(detail.selectNodes)) {
                    const valid = detail.selectNodes.map((id: any) => String(id)).filter((id: string) => !!nodeById(id));
                    if (valid.length) {
                        selected = new Set(valid);
                        selectedEdge = null;
                        renderAll();
                        zoomToSelection();
                    }
                }
                if (detail.viewport && typeof detail.viewport === "object") {
                    const nx = resolveCanvasViewportValue(detail.viewport.x, panX);
                    if (nx !== null) panX = nx;
                    const ny = resolveCanvasViewportValue(detail.viewport.y, panY);
                    if (ny !== null) panY = ny;
                    const nz = resolveCanvasViewportValue(detail.viewport.zoom, zoom);
                    if (nz !== null) zoom = Math.max(0.2, Math.min(3, nz));
                    applyTransform();
                }
            };
            window.addEventListener("syfe:canvas-uri", onCanvasUriEvent);
            const onCanvasUriContextEvent = (ev: Event) => {
                const detail = (ev as CustomEvent).detail;
                if (!detail || detail.path !== path) return;
                detail.ready = true;
                detail.selectedNodes = Array.from(selected).filter(id => !!nodeById(id));
                detail.viewport = {x: String(Math.round(panX)), y: String(Math.round(panY)), zoom: zoom.toFixed(3)};
            };
            window.addEventListener("syfe:canvas-uri-context", onCanvasUriContextEvent);

            const onKeyDown = (ev: KeyboardEvent) => {
                if (presentCleanup) return;
                if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    void saveNow(true);
                    return;
                }
                const tag = (ev.target as HTMLElement)?.tagName;
                if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
                if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "d") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    if (readOnly) return;
                    duplicateSelection();
                    return;
                }
                if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
                    const key = ev.key.toLowerCase();
                    if (key === "c") {
                        if (selected.size) { ev.preventDefault(); ev.stopPropagation(); copySelectionToClipboard(); }
                        return;
                    }
                    if (key === "x") {
                        if (selected.size) { ev.preventDefault(); ev.stopPropagation(); cutSelection(); }
                        return;
                    }
                    if (key === "v") {
                        if (canvasNodeClipboard?.nodes.length) { ev.preventDefault(); ev.stopPropagation(); pasteFromClipboard(); }
                        return;
                    }
                    if (key === "g") {
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (ev.shiftKey) ungroupSelection();
                        else groupSelection();
                        return;
                    }
                }
                if (ev.key.startsWith("Arrow") && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
                    const roots = selectionRootNodes();
                    if (!readOnly && roots.length) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        const step = ev.shiftKey ? 10 : 1;
                        const dx = ev.key === "ArrowLeft" ? -step : ev.key === "ArrowRight" ? step : 0;
                        const dy = ev.key === "ArrowUp" ? -step : ev.key === "ArrowDown" ? step : 0;
                        if (dx || dy) {
                            for (const n of roots) moveNodeWithChildren(n, dx, dy);
                            markDirty();
                            renderAll();
                        }
                        return;
                    }
                }
                if (ev.key === "Delete" || ev.key === "Backspace") {
                    if (selected.size || selectedEdge) {
                        ev.preventDefault();
                        deleteSelection();
                    }
                } else if (ev.key === "Escape") {
                    if (connectMode) { connectMode = false; connectFrom = null; hintEl.textContent = "滚轮缩放 · 拖空白平移 · 双击文本编辑 · Shift 多选"; }
                    if (focusMode) focusMode = false;
                    selected = new Set();
                    selectedEdge = null;
                    renderAll();
                }
            };
            this.element.addEventListener("keydown", onKeyDown, true);

            const onBeforeUnload = () => {
                if (dirty) void writeFile(path, JSON.stringify({...rootObj, nodes: data.nodes, edges: data.edges}, null, 2)).catch(() => undefined);
            };
            window.addEventListener("beforeunload", onBeforeUnload);

            // ===== 加载文件 =====
            void (async () => {
                try {
                    const text = await readTextFile(path);
                    let obj: any = {};
                    if (text.trim()) {
                        try { obj = JSON.parse(text); } catch { throw new Error("不是合法的 JSON Canvas 文件"); }
                    }
                    parsed = normalizeCanvas(obj);
                    data = parsed.data;
                    rootObj = parsed.root;
                    applyTransform();
                    renderAll();
                    if (canvasUiSettings.autoFileNodeEdges) {
                        void syncAutoFileNodeEdges(true).catch(() => undefined);
                    }
                    if (data.nodes.length) fitView();
                    if (pendingFocusNodeId && canvasUiSettings.enableSingleNodeLinks) {
                        const targetId = pendingFocusNodeId;
                        pendingFocusNodeId = "";
                        focusNodeById(targetId);
                    }
                    setDirty(false, "");
                } catch (e) {
                    errorEl.hidden = false;
                    errorEl.textContent = `加载失败: ${(e as Error)?.message || e}`;
                }
            })();

            (this as any)._syfeCanvasCleanup = () => {
                disposed = true;
                presentCleanup?.();
                this.element.removeEventListener("keydown", onKeyDown, true);
                commandRoot.removeEventListener("syfe:canvas-command", onCanvasCommandEvent);
                window.removeEventListener("syfe:canvas-focus-node", onFocusNodeEvent);
                window.removeEventListener("syfe:canvas-external-mutate", onCanvasExternalMutate);
                window.removeEventListener("syfe:canvas-uri", onCanvasUriEvent);
                window.removeEventListener("syfe:canvas-uri-context", onCanvasUriContextEvent);
                window.removeEventListener("beforeunload", onBeforeUnload);
                if (saveTimer) window.clearTimeout(saveTimer);
                if (dirty) {
                    void writeFile(path, JSON.stringify({...rootObj, nodes: data.nodes, edges: data.edges}, null, 2)).catch(() => undefined);
                }
            };
        },
        destroy(this: CanvasTabInstance) {
            (this as any)._syfeCanvasCleanup?.();
        },
    };
}