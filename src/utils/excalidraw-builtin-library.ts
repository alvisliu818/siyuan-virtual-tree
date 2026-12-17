// Excalidraw 内置素材库目录：流程图 / 基础形状 / 标注 / 模板布局。
// 元素结构按 Excalidraw v2 场景 JSON 生成，可通过现有 import-library 通道合并进素材库。

export interface BuiltinLibraryItem {
    id: string;
    status: "published";
    created: number;
    name: string;
    category: string;
    elements: any[];
    files: Record<string, never>;
}

const CREATED = 1794000000000;
let seq = 1;

function nextSeed(): number {
    seq += 1;
    return 100000 + seq * 7919;
}

function elementBase(type: string, x: number, y: number, w: number, h: number, extra: Record<string, any> = {}): any {
    return {
        id: `bi-${type}-${seq++}`,
        type,
        x,
        y,
        width: w,
        height: h,
        angle: 0,
        strokeColor: "#1e1e1e",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 2,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: nextSeed(),
        version: 1,
        versionNonce: nextSeed(),
        isDeleted: false,
        boundElements: null,
        updated: CREATED,
        link: null,
        locked: false,
        ...extra,
    };
}

function rect(x: number, y: number, w: number, h: number, extra: Record<string, any> = {}): any {
    return elementBase("rectangle", x, y, w, h, extra);
}

function ellipse(x: number, y: number, w: number, h: number, extra: Record<string, any> = {}): any {
    return elementBase("ellipse", x, y, w, h, extra);
}

function diamond(x: number, y: number, w: number, h: number, extra: Record<string, any> = {}): any {
    return elementBase("diamond", x, y, w, h, {roundness: {type: 2}, ...extra});
}

function text(x: number, y: number, content: string, extra: Record<string, any> = {}): any {
    const fontSize = Number(extra.fontSize) || 20;
    return elementBase("text", x, y, Math.max(40, content.length * fontSize * 0.68), fontSize * 1.25, {
        text: content,
        originalText: content,
        fontSize,
        fontFamily: 1,
        textAlign: "center",
        verticalAlign: "middle",
        containerId: null,
        lineHeight: 1.25,
        autoResize: true,
        ...extra,
    });
}

function arrow(x1: number, y1: number, x2: number, y2: number, extra: Record<string, any> = {}): any {
    const dx = x2 - x1;
    const dy = y2 - y1;
    return elementBase("arrow", x1, y1, dx, dy, {
        points: [[0, 0], [dx, dy]],
        lastCommittedPoint: null,
        startBinding: null,
        endBinding: null,
        startArrowhead: null,
        endArrowhead: "arrow",
        elbowed: false,
        ...extra,
    });
}

function line(x1: number, y1: number, x2: number, y2: number, extra: Record<string, any> = {}): any {
    const dx = x2 - x1;
    const dy = y2 - y1;
    return elementBase("line", x1, y1, dx, dy, {
        points: [[0, 0], [dx, dy]],
        lastCommittedPoint: null,
        startBinding: null,
        endBinding: null,
        startArrowhead: null,
        endArrowhead: null,
        ...extra,
    });
}

function item(id: string, category: string, name: string, elements: any[]): BuiltinLibraryItem {
    return {
        id: `builtin-${id}`,
        status: "published",
        created: CREATED,
        name,
        category,
        elements,
        files: {},
    };
}

let cached: BuiltinLibraryItem[] | null = null;

export function builtinExcalidrawLibraryItems(): BuiltinLibraryItem[] {
    if (cached) return cached;
    const items: BuiltinLibraryItem[] = [
        // —— 流程图 ——
        item("flow-start", "流程图", "开始 / 结束（胶囊）", [
            rect(0, 0, 170, 56, {backgroundColor: "#b2f2bb", strokeColor: "#2f9e44", roundness: {type: 3}}),
            text(12, 15, "开始 / 结束", {fontSize: 18}),
        ]),
        item("flow-step", "流程图", "处理步骤", [
            rect(0, 0, 190, 72, {backgroundColor: "#d0ebff", strokeColor: "#1971c2", roundness: {type: 3}}),
            text(12, 24, "处理步骤", {fontSize: 18}),
        ]),
        item("flow-decision", "流程图", "判断条件", [
            diamond(0, 0, 190, 96, {backgroundColor: "#fff3bf", strokeColor: "#f08c00"}),
            text(36, 35, "条件判断？", {fontSize: 17}),
        ]),
        item("flow-db", "流程图", "数据库", [
            ellipse(0, 0, 150, 38, {backgroundColor: "#e5dbff", strokeColor: "#6741d9"}),
            rect(0, 19, 150, 66, {backgroundColor: "#e5dbff", strokeColor: "#6741d9", roundness: null}),
            ellipse(0, 66, 150, 38, {backgroundColor: "#e5dbff", strokeColor: "#6741d9"}),
            text(24, 42, "数据库", {fontSize: 17}),
        ]),
        item("flow-doc", "流程图", "文档", [
            rect(0, 0, 170, 82, {backgroundColor: "#ffec99", strokeColor: "#e67700", roundness: {type: 3}}),
            text(22, 29, "文档", {fontSize: 18}),
        ]),
        item("flow-api", "流程图", "接口 / 服务", [
            rect(0, 0, 190, 64, {backgroundColor: "#c5f6fa", strokeColor: "#0c8599", roundness: {type: 3}}),
            text(18, 19, "接口 / 服务", {fontSize: 18}),
        ]),
        // —— 基础形状 ——
        item("shape-card", "基础形状", "圆角卡片", [
            rect(0, 0, 240, 128, {backgroundColor: "#ffffff", strokeColor: "#868e96", roundness: {type: 3}}),
            text(18, 16, "卡片标题", {fontSize: 20, textAlign: "left"}),
            text(18, 52, "在这里填写内容说明", {fontSize: 14, textAlign: "left", strokeColor: "#495057"}),
        ]),
        item("shape-circle", "基础形状", "圆形", [
            ellipse(0, 0, 110, 110, {backgroundColor: "#ffd8a8", strokeColor: "#e8590c"}),
        ]),
        item("shape-diamond", "基础形状", "菱形", [
            diamond(0, 0, 120, 120, {backgroundColor: "#d3f9d8", strokeColor: "#2f9e44"}),
        ]),
        item("shape-sticky", "基础形状", "便签", [
            rect(0, 0, 170, 150, {backgroundColor: "#fff9db", strokeColor: "#f08c00", roundness: {type: 3}}),
            text(16, 18, "便签内容", {fontSize: 18, textAlign: "left"}),
        ]),
        item("shape-banner", "基础形状", "标题横幅", [
            rect(0, 0, 320, 68, {backgroundColor: "#1e1e1e", strokeColor: "#1e1e1e", roundness: {type: 3}}),
            text(24, 18, "章节标题", {fontSize: 26, strokeColor: "#ffffff"}),
        ]),
        // —— 标注 ——
        item("note-number", "标注", "编号圆点", [
            ellipse(0, 0, 36, 36, {backgroundColor: "#ff8787", strokeColor: "#c92a2a"}),
            text(12, 6, "1", {fontSize: 18, strokeColor: "#ffffff"}),
        ]),
        item("note-label", "标注", "说明标签", [
            rect(0, 0, 140, 34, {backgroundColor: "#e7f5ff", strokeColor: "#1c7ed6", roundness: {type: 3}, strokeWidth: 1}),
            text(12, 7, "说明标签", {fontSize: 14}),
        ]),
        item("note-arrow", "标注", "箭头", [
            arrow(0, 0, 150, 0, {strokeWidth: 2.5}),
        ]),
        item("note-dashed", "标注", "虚线箭头", [
            arrow(0, 0, 150, 0, {strokeStyle: "dashed", strokeColor: "#e03131"}),
        ]),
        item("note-callout", "标注", "重点提示", [
            rect(0, 0, 240, 74, {backgroundColor: "#ffe3e3", strokeColor: "#c92a2a", roundness: {type: 3}}),
            text(16, 16, "⚠ 重点提示", {fontSize: 17, textAlign: "left"}),
        ]),
        // —— 模板布局 ——
        item("layout-kanban", "模板布局", "三栏看板", [
            rect(0, 0, 210, 300, {backgroundColor: "#f8f9fa", strokeColor: "#adb5bd", roundness: {type: 3}}),
            rect(230, 0, 210, 300, {backgroundColor: "#f8f9fa", strokeColor: "#adb5bd", roundness: {type: 3}}),
            rect(460, 0, 210, 300, {backgroundColor: "#f8f9fa", strokeColor: "#adb5bd", roundness: {type: 3}}),
            text(62, 14, "待办", {fontSize: 18}),
            text(292, 14, "进行中", {fontSize: 18}),
            text(522, 14, "已完成", {fontSize: 18}),
            rect(16, 58, 178, 60, {backgroundColor: "#ffffff", strokeColor: "#ced4da", roundness: {type: 3}}),
            rect(246, 58, 178, 60, {backgroundColor: "#d0ebff", strokeColor: "#74c0fc", roundness: {type: 3}}),
            rect(476, 58, 178, 60, {backgroundColor: "#d3f9d8", strokeColor: "#8ce99a", roundness: {type: 3}}),
        ]),
        item("layout-mindmap", "模板布局", "思维导图分支", [
            ellipse(140, 48, 140, 64, {backgroundColor: "#e7f5ff", strokeColor: "#1971c2"}),
            text(170, 67, "中心主题", {fontSize: 18}),
            rect(0, 0, 110, 42, {backgroundColor: "#fff", strokeColor: "#495057", roundness: {type: 3}}),
            text(22, 10, "分支一", {fontSize: 15}),
            rect(310, 0, 110, 42, {backgroundColor: "#fff", strokeColor: "#495057", roundness: {type: 3}}),
            text(332, 10, "分支二", {fontSize: 15}),
            rect(0, 118, 110, 42, {backgroundColor: "#fff", strokeColor: "#495057", roundness: {type: 3}}),
            text(22, 128, "分支三", {fontSize: 15}),
            rect(310, 118, 110, 42, {backgroundColor: "#fff", strokeColor: "#495057", roundness: {type: 3}}),
            text(332, 128, "分支四", {fontSize: 15}),
            arrow(110, 21, 150, 62, {endArrowhead: null, startArrowhead: null}),
            arrow(310, 21, 270, 62, {endArrowhead: null, startArrowhead: null}),
            arrow(110, 139, 150, 98, {endArrowhead: null, startArrowhead: null}),
            arrow(310, 139, 270, 98, {endArrowhead: null, startArrowhead: null}),
        ]),
    ];
    cached = items;
    return items;
}