// 独立 iframe 内的 Excalidraw 编辑器。
//
// 为什么放在 iframe：Excalidraw 的 CSS 是全局的（.excalidraw / :root 变量），
// 直接塞进思源页面会污染原有 UI；iframe 里还自带一份 React，避免和宿主
// 的 DOM/事件/样式互相影响。文件读写全部通过 postMessage 交给父页签。
import * as React from "react";
import {createRoot} from "react-dom/client";
import LZString from "lz-string";
import {
    Excalidraw,
    exportToBlob,
    exportToSvg,
    restore,
    restoreLibraryItems,
    serializeAsJSON,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import "./app.css";

type Theme = "light" | "dark";

const EXCALIDRAW_MD_HEADER = `---
excalidraw-plugin: parsed
tags: [excalidraw]
---
==⚠  Switch to EXCALIDRAW VIEW in the MORE OPTIONS menu of this document. ⚠== You can decompress Drawing data with the command palette: 'Decompress current Excalidraw file'. For more info check in plugin settings under 'Saving'


# Excalidraw Data
`;

function post(message: any): void {
    try {
        window.parent.postMessage(message, "*");
    } catch {
        // iframe 已被移除
    }
}

function isMarkdownDrawing(path: string): boolean {
    return /\.excalidraw\.md$/i.test(path);
}

function extractFence(content: string, lang: string): string | null {
    const match = new RegExp("```" + lang + "\\s*\\r?\\n([\\s\\S]*?)```", "i").exec(content);
    return match ? match[1].trim() : null;
}

/** 把 .excalidraw / .excalidraw.md 的内容还原成 Excalidraw 场景 JSON 字符串。 */
function extractSceneJson(content: string, path: string): string | null {
    if (!content || !content.trim()) return null;
    // Obsidian 的 .excalidraw.md 默认把场景放在 ## Drawing 下的 compressed-json
    // 里；只在 Drawing 段内找，避免误取正文里的示例 json 代码块。
    const drawingSection = isMarkdownDrawing(path)
        ? /^##[ \t]+Drawing[ \t]*$/m.exec(content)
        : null;
    const search = drawingSection ? content.slice(drawingSection.index) : content;
    const compressed = extractFence(search, "compressed-json");
    if (compressed) {
        const plain = LZString.decompressFromBase64(compressed.replace(/[\r\n]/g, ""));
        if (!plain) throw new Error("compressed-json 解压失败，文件可能不是 LZ-String 压缩格式");
        return plain;
    }
    const jsonFence = extractFence(search, "json");
    if (jsonFence) return jsonFence;
    if (content.trim().startsWith("{")) return content.trim();
    if (isMarkdownDrawing(path)) throw new Error("没有找到 ## Drawing 下的 compressed-json / json 数据块");
    return null;
}

function parseScene(content: string, path: string): any {
    const raw = extractSceneJson(content, path);
    if (!raw) return null;
    if (!raw.trim().startsWith("{")) throw new Error("Drawing 数据块不是有效的 Excalidraw JSON");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") throw new Error("Excalidraw 文件内容为空");
    const restored = restore(data, null, null);
    return {
        elements: restored.elements,
        appState: restored.appState,
        files: restored.files,
        scrollToContent: false,
    };
}

function serializeScene(api: any, latest: any, path: string, markdownSource: string): string {
    const elements = api?.getSceneElements?.() ?? latest?.elements ?? [];
    const appState = api?.getAppState?.() ?? latest?.appState ?? {};
    const files = api?.getFiles?.() ?? latest?.files ?? {};
    const json = serializeAsJSON(elements, appState, files, "local");
    if (!isMarkdownDrawing(path)) return json;
    return buildMarkdown(markdownSource, json, elements);
}

function textElementsBlock(elements: any[]): string {
    return elements
        .filter((element: any) => element?.type === "text" && typeof element.text === "string" && element.text.trim())
        .map((element: any) => `${element.text.replace(/\r?\n/g, " ")} ^${element.id}`)
        .join("\n\n");
}

function replaceTextElements(markdown: string, elements: any[]): string {
    const body = textElementsBlock(elements);
    const section = /^##[ \t]+Text Elements[ \t]*$/m.exec(markdown);
    if (!section) {
        // 没有该节时，插到 ## Drawing 之前（没有 Drawing 就追加到末尾），
        // 保持 Obsidian 的「文本元素可被块引用」能力。
        const insert = `\n\n## Text Elements\n\n${body}\n`;
        const drawing = /^##[ \t]+Drawing[ \t]*$/m.exec(markdown);
        if (drawing) return markdown.slice(0, drawing.index) + insert + "\n" + markdown.slice(drawing.index);
        return markdown.replace(/\s*$/, "") + insert;
    }
    const start = section.index + section[0].length;
    const next = /^##[ \t]+/m.exec(markdown.slice(start));
    const end = next ? start + next.index : markdown.length;
    const before = markdown.slice(0, start);
    const after = markdown.slice(end);
    // Obsidian 在 Text Elements 和 Drawing 之间用 %% 把绘图数据包成注释；
    // 替换文本索引时必须把这个标记保留下来，否则 Markdown 会少一个 %%。
    const markers = markdown.slice(start, end).split(/\r?\n/)
        .map((line: string) => line.trim())
        .filter((line: string) => line === "%%")
        .join("\n");
    const nextBody = [body, markers].filter(Boolean).join("\n\n");
    return `${before}\n\n${nextBody}\n\n${after.replace(/^\s*/, "")}`;
}

function replaceDrawingBlock(markdown: string, fence: string): string {
    const drawing = /^##[ \t]+Drawing[ \t]*$/m.exec(markdown);
    if (!drawing) {
        return `${markdown.replace(/\s*$/, "")}\n\n## Drawing\n\n${fence}\n`;
    }
    const afterHeading = drawing.index + drawing[0].length;
    const tail = markdown.slice(afterHeading);
    const fenceMatch = /```(?:compressed-json|json)\s*\r?\n[\s\S]*?```/i.exec(tail);
    if (fenceMatch) {
        const before = markdown.slice(0, afterHeading) + tail.slice(0, fenceMatch.index);
        const after = tail.slice(fenceMatch.index + fenceMatch[0].length);
        return `${before}${fence}${after}`;
    }
    return `${markdown.slice(0, afterHeading)}\n\n${fence}\n`;
}

/** 把纯场景 JSON 写回 Obsidian .excalidraw.md，保留 frontmatter、说明和 %% 包裹。 */
function buildMarkdown(source: string, sceneJson: string, elements: any[]): string {
    let markdown = source && source.trim()
        ? source
        : `${EXCALIDRAW_MD_HEADER}\n## Text Elements\n\n## Drawing\n\n`;
    markdown = replaceTextElements(markdown, elements);
    const compressed = LZString.compressToBase64(sceneJson);
    return replaceDrawingBlock(markdown, `\`\`\`compressed-json\n${compressed}\n\`\`\``);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

/**
 * 只负责把 Excalidraw 场景导出成 SVG 的隐藏渲染页（?render=1）。
 *
 * 为什么不复用编辑器 iframe：编辑器只接受一次 initialData，切换文件要么重建
 * iframe（每个嵌入都加载 20MB 资源），要么改 React state；这里直接调用官方
 * exportToSvg，不挂 Excalidraw UI，一个隐藏 iframe 就能连续渲染整篇笔记里的
 * 所有嵌入。
 */
function installRenderBridge(): void {
    let queue: Promise<void> = Promise.resolve();
    const handle = (msg: any): void => {
        if (!msg || msg.type !== "preview-render") return;
        const requestId = String(msg.requestId || "");
        const task = async () => {
            try {
                const path = String(msg.path || "");
                const parsed = parseScene(String(msg.content || ""), path);
                if (!parsed) throw new Error("没有可渲染的 Excalidraw 场景");
                if (!parsed.elements?.length) {
                    post({
                        type: "preview-data",
                        requestId,
                        format: "svg",
                        data: "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"320\" height=\"160\"></svg>",
                    });
                    return;
                }
                await document.fonts?.ready;
                const appState = {
                    ...parsed.appState,
                    exportBackground: true,
                    viewBackgroundColor: parsed.appState?.viewBackgroundColor || "#ffffff",
                };
                const svg = await exportToSvg({
                    elements: parsed.elements || [],
                    appState,
                    files: parsed.files || {},
                    exportPadding: 16,
                    exportWithDarkMode: msg.theme === "dark",
                });
                post({
                    type: "preview-data",
                    requestId,
                    format: "svg",
                    data: new XMLSerializer().serializeToString(svg),
                });
            } catch (e) {
                post({type: "preview-error", requestId, message: String((e as Error)?.message || e)});
            }
        };
        queue = queue.then(task, task);
    };
    window.addEventListener("message", (event: MessageEvent) => {
        // 与编辑器页保持同一套来源校验：只接受父窗口消息
        if (window.parent !== window && event.source !== window.parent) return;
        handle(event.data);
    });
    post({type: "render-ready"});
}

const App: React.FC = () => {
    const [scene, setScene] = React.useState<any>(undefined);
    const [theme, setTheme] = React.useState<Theme>("light");
    const [langCode, setLangCode] = React.useState("zh-CN");
    const [viewMode, setViewMode] = React.useState(false);
    const apiRef = React.useRef<any>(null);
    const latestRef = React.useRef<any>(null);
    const readyRef = React.useRef(false);
    /** 载入时的程序化滚动/居中会触发 onChange，用它避免把文件误标成已修改 */
    const suppressChangeRef = React.useRef(false);
    const changeTimer = React.useRef<number | undefined>(undefined);
    const pathRef = React.useRef("");
    const markdownRef = React.useRef("");
    const initialLibraryRef = React.useRef<any[]>([]);
    const [error, setError] = React.useState("");

    React.useEffect(() => {
        const onMessage = (event: MessageEvent) => {
            if (window.parent !== window && event.source !== window.parent) return;
            const msg = event.data;
            if (!msg || typeof msg !== "object") return;
            if (msg.type === "load") {
                pathRef.current = String(msg.path || "");
                markdownRef.current = isMarkdownDrawing(pathRef.current) ? String(msg.content || "") : "";
                try {
                    const parsed = parseScene(String(msg.content || ""), pathRef.current) || {elements: [], appState: {}, files: {}};
                    // 素材库由插件数据持久化，跨文件共享；兼容 v1/v2 两种 LibraryItems 结构。
                    // 注意 Excalidraw 组件不会自动消费 initialData.libraryItems，必须在拿到 API 后调 updateLibrary。
                    initialLibraryRef.current = [];
                    if (Array.isArray(msg.libraryItems) && msg.libraryItems.length) {
                        try {
                            const libraryItems = restoreLibraryItems(msg.libraryItems, "unpublished");
                            if (libraryItems.length) initialLibraryRef.current = libraryItems;
                        } catch {
                            // 素材库数据损坏时照常打开画布
                        }
                    }
                    setScene(parsed);
                    setTheme(msg.theme === "dark" ? "dark" : "light");
                    setLangCode(String(msg.langCode || "zh-CN"));
                    setViewMode(msg.viewMode === true);
                    setError("");
                } catch (e) {
                    setScene({elements: [], appState: {}, files: {}});
                    setError(String((e as Error)?.message || e));
                }
                return;
            }
            if (msg.type === "theme") {
                setTheme(msg.theme === "dark" ? "dark" : "light");
                return;
            }
            if (msg.type === "set-view-mode") {
                setViewMode(msg.value === true);
                return;
            }
            if (msg.type === "toggle-library") {
                try {
                    const api = apiRef.current;
                    const opened = api?.toggleSidebar?.({name: "default", tab: "library"});
                    // toggleSidebar 名称/参数异常时兜底强开一次
                    if (opened === false) api?.toggleSidebar?.({name: "default", tab: "library", force: true});
                } catch {
                    // 旧版本 Excalidraw 不支持命令式切换侧栏时忽略
                }
                return;
            }
            if (msg.type === "import-library") {
                const requestId = msg.requestId;
                try {
                    const raw = Array.isArray(msg.items) ? msg.items : [];
                    const libraryItems = restoreLibraryItems(raw, "unpublished");
                    if (!libraryItems.length) throw new Error("素材库里没有有效条目");
                    const api = apiRef.current;
                    if (!api?.updateLibrary) throw new Error("当前 Excalidraw 版本不支持更新素材库");
                    void Promise.resolve(api.updateLibrary({
                        libraryItems,
                        merge: true,
                        defaultStatus: "unpublished",
                    })).then(() => {
                        post({type: "library-imported", requestId, count: libraryItems.length});
                    }).catch((e: any) => {
                        post({type: "library-imported-error", requestId, message: String(e?.message || e)});
                    });
                } catch (e) {
                    post({type: "library-imported-error", requestId, message: String((e as Error)?.message || e)});
                }
                return;
            }
            if (msg.type === "run-script") {
                const requestId = msg.requestId;
                const scriptText = String(msg.script || "");
                void (async () => {
                    try {
                        const api = apiRef.current;
                        if (!api) throw new Error("Excalidraw 还没有加载完成");
                        const logs: string[] = [];
                        let changed = false;
                        const clone = (v: any): any => {
                            if (v === undefined) return undefined;
                            try {
                                return JSON.parse(JSON.stringify(v));
                            } catch {
                                return v;
                            }
                        };
                        const fmt = (v: any): string => {
                            if (typeof v === "string") return v;
                            if (v === undefined) return "undefined";
                            try {
                                return JSON.stringify(v);
                            } catch {
                                return String(v);
                            }
                        };
                        const getElements = (): any[] => clone(api.getSceneElements?.() ?? latestRef.current?.elements ?? []) || [];
                        const normalize = (raw: any): any => {
                            const type = String(raw?.type || "rectangle");
                            const x = Number(raw?.x) || 0;
                            const y = Number(raw?.y) || 0;
                            const width = Number(raw?.width) || (type === "text" ? 140 : 120);
                            const height = Number(raw?.height) || (type === "text" ? 28 : 60);
                            const textVal = String(raw?.text ?? "");
                            const seed = Math.floor(Math.random() * 1e9);
                            const base: any = {
                                id: raw?.id || `script-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                                type,
                                x, y, width, height,
                                angle: Number(raw?.angle) || 0,
                                strokeColor: raw?.strokeColor || "#1e1e1e",
                                backgroundColor: raw?.backgroundColor || "transparent",
                                fillStyle: raw?.fillStyle || "solid",
                                strokeWidth: Number(raw?.strokeWidth) || 2,
                                strokeStyle: raw?.strokeStyle || "solid",
                                roughness: raw?.roughness !== undefined ? raw.roughness : 1,
                                opacity: raw?.opacity !== undefined ? raw.opacity : 100,
                                groupIds: Array.isArray(raw?.groupIds) ? raw.groupIds : [],
                                frameId: raw?.frameId ?? null,
                                roundness: raw?.roundness ?? (type === "rectangle" && raw?.rounded ? {type: 3} : null),
                                seed,
                                version: Number(raw?.version) || 1,
                                versionNonce: Math.floor(Math.random() * 1e9),
                                isDeleted: false,
                                boundElements: null,
                                updated: Date.now(),
                                link: raw?.link ?? null,
                                locked: raw?.locked === true,
                            };
                            if (type === "text") {
                                return {
                                    ...base,
                                    text: textVal,
                                    originalText: textVal,
                                    fontSize: Number(raw?.fontSize) || 20,
                                    fontFamily: Number(raw?.fontFamily) || 1,
                                    textAlign: raw?.textAlign || "left",
                                    verticalAlign: raw?.verticalAlign || "top",
                                    containerId: raw?.containerId ?? null,
                                    lineHeight: Number(raw?.lineHeight) || 1.25,
                                    autoResize: true,
                                };
                            }
                            if (type === "line" || type === "arrow") {
                                const points = Array.isArray(raw?.points) && raw.points.length >= 2
                                    ? raw.points.map((p: any) => [Number(p?.[0]) || 0, Number(p?.[1]) || 0])
                                    : [[0, 0], [width, height]];
                                return {
                                    ...base,
                                    points,
                                    lastCommittedPoint: null,
                                    startBinding: raw?.startBinding ?? null,
                                    endBinding: raw?.endBinding ?? null,
                                    startArrowhead: raw?.startArrowhead ?? null,
                                    endArrowhead: raw?.endArrowhead ?? (type === "arrow" ? "arrow" : null),
                                    elbowed: raw?.elbowed === true,
                                };
                            }
                            return {...base, ...(raw || {})};
                        };
                        const commit = (elements: any[]) => {
                            const next = clone(elements) || [];
                            api.updateScene?.({elements: next});
                            latestRef.current = {...(latestRef.current || {}), elements: next};
                            changed = true;
                        };
                        const addElements = (input: any) => {
                            const list = (Array.isArray(input) ? input : [input]).filter(Boolean).map(normalize);
                            if (!list.length) return [];
                            commit([...getElements(), ...list]);
                            return list.map((el: any) => el.id);
                        };
                        const addText = (content: any, x: number, y: number, opts: any = {}) => {
                            const str = String(content ?? "");
                            const fontSize = Number(opts.fontSize) || 20;
                            return addElements([{
                                type: "text",
                                x: Number(x) || 0,
                                y: Number(y) || 0,
                                width: Math.max(40, str.length * fontSize * 0.68),
                                height: fontSize * 1.25,
                                text: str,
                                fontSize,
                                ...opts,
                            }])[0];
                        };
                        const ea: any = {
                            getElements,
                            getSceneElements: getElements,
                            getViewElements: getElements,
                            getSelectedElements: () => {
                                const selected = api.getAppState?.()?.selectedElementIds || {};
                                return getElements().filter((el: any) => selected[el.id]);
                            },
                            getViewSelectedElements: () => ea.getSelectedElements(),
                            getMaximumGroups: (input?: any[]) => {
                                const list = Array.isArray(input) ? input : ea.getSelectedElements();
                                const map = new Map<string, any[]>();
                                for (const el of list) {
                                    const gids = Array.isArray(el.groupIds) ? el.groupIds : [];
                                    const key = gids.length ? String(gids[gids.length - 1]) : `__single_${el.id}`;
                                    const arr = map.get(key) || [];
                                    arr.push(el);
                                    map.set(key, arr);
                                }
                                return Array.from(map.values());
                            },
                            getExcalidrawAPI: () => api,
                            verifyMinimumPluginVersion: () => true,
                            getScriptSettings: () => {
                                try { return JSON.parse(localStorage.getItem("syfe-ex-script-settings-v1") || "{}"); } catch { return {}; }
                            },
                            setScriptSettings: (settings: any) => {
                                try { localStorage.setItem("syfe-ex-script-settings-v1", JSON.stringify(settings || {})); } catch { /* ignore */ }
                            },
                            getElementById: (id: string) => getElements().find((el: any) => el.id === id) || null,
                            getElementsByType: (type: string) => getElements().filter((el: any) => el.type === type),
                            getAppState: () => api.getAppState?.() || latestRef.current?.appState || {},
                            setAppState: (patch: any) => {
                                const appState = {...(api.getAppState?.() || {}), ...(patch || {})};
                                api.updateScene?.({appState});
                                return appState;
                            },
                            getFiles: () => clone(api.getFiles?.() ?? latestRef.current?.files ?? {}) || {},
                            setElements: (elements: any[]) => commit(Array.isArray(elements) ? elements : []),
                            clear: () => commit([]),
                            addElements,
                            addText,
                            addRect: (x: number, y: number, w: number, h: number, opts: any = {}) => addElements([{type: "rectangle", x, y, width: w, height: h, ...opts}])[0],
                            addEllipse: (x: number, y: number, w: number, h: number, opts: any = {}) => addElements([{type: "ellipse", x, y, width: w, height: h, ...opts}])[0],
                            addDiamond: (x: number, y: number, w: number, h: number, opts: any = {}) => addElements([{type: "diamond", x, y, width: w, height: h, roundness: {type: 2}, ...opts}])[0],
                            addArrow: (x1: number, y1: number, x2: number, y2: number, opts: any = {}) => addElements([{
                                type: "arrow",
                                x: x1, y: y1,
                                width: Math.abs(x2 - x1), height: Math.abs(y2 - y1),
                                points: [[0, 0], [x2 - x1, y2 - y1]],
                                ...opts,
                            }])[0],
                            addLine: (x1: number, y1: number, x2: number, y2: number, opts: any = {}) => addElements([{
                                type: "line",
                                x: x1, y: y1,
                                width: Math.abs(x2 - x1), height: Math.abs(y2 - y1),
                                points: [[0, 0], [x2 - x1, y2 - y1]],
                                ...opts,
                            }])[0],
                            addFrame: (x: number, y: number, w: number, h: number, name = "Frame", opts: any = {}) => addElements([{
                                type: "frame", x, y, width: w, height: h, name: String(name), ...opts,
                            }])[0],
                            duplicateElements: (ids?: string | string[], dx = 20, dy = 20) => {
                                const all = getElements();
                                const list = ids === undefined
                                    ? all
                                    : all.filter((el: any) => (Array.isArray(ids) ? ids.includes(el.id) : el.id === ids));
                                const copies = list.map((el: any) => ({
                                    ...clone(el),
                                    id: `script-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
                                    x: (Number(el.x) || 0) + Number(dx || 0),
                                    y: (Number(el.y) || 0) + Number(dy || 0),
                                    version: 1,
                                    versionNonce: Math.floor(Math.random() * 1e9),
                                    updated: Date.now(),
                                }));
                                if (copies.length) commit([...all, ...copies]);
                                return copies.map((el: any) => el.id);
                            },
                            moveElements: (ids: string | string[], dx: number, dy: number) => {
                                const list = getElements();
                                const set = new Set(Array.isArray(ids) ? ids : [ids]);
                                let n = 0;
                                for (const el of list) {
                                    if (!set.has(el.id)) continue;
                                    el.x = (Number(el.x) || 0) + (Number(dx) || 0);
                                    el.y = (Number(el.y) || 0) + (Number(dy) || 0);
                                    el.version = (Number(el.version) || 1) + 1;
                                    n++;
                                }
                                if (n) commit(list);
                                return n;
                            },
                            moveElementsTo: (ids: string | string[], x: number, y: number) => {
                                const list = getElements();
                                const set = new Set(Array.isArray(ids) ? ids : [ids]);
                                let n = 0;
                                for (const el of list) {
                                    if (!set.has(el.id)) continue;
                                    el.x = Number(x) || 0;
                                    el.y = Number(y) || 0;
                                    el.version = (Number(el.version) || 1) + 1;
                                    n++;
                                }
                                if (n) commit(list);
                                return n;
                            },
                            updateElement: (id: string, patch: any) => {
                                const list = getElements();
                                const el = list.find((x: any) => x.id === id);
                                if (!el) throw new Error(`找不到元素：${id}`);
                                Object.assign(el, patch || {}, {version: (Number(el.version) || 1) + 1, versionNonce: Math.floor(Math.random() * 1e9), updated: Date.now()});
                                commit(list);
                                return el;
                            },
                            updateElements: (target: string | string[] | ((el: any) => boolean), patch: any) => {
                                const list = getElements();
                                const match = typeof target === "function"
                                    ? target
                                    : (el: any) => (Array.isArray(target) ? target.includes(el.id) : el.id === target);
                                let count = 0;
                                for (const el of list) {
                                    if (!match(el)) continue;
                                    Object.assign(el, typeof patch === "function" ? patch(el) : (patch || {}), {version: (Number(el.version) || 1) + 1, versionNonce: Math.floor(Math.random() * 1e9), updated: Date.now()});
                                    count++;
                                }
                                if (count) commit(list);
                                return count;
                            },
                            deleteElements: (ids: string | string[]) => {
                                const set = new Set(Array.isArray(ids) ? ids : [ids]);
                                const list = getElements().filter((el: any) => !set.has(el.id));
                                commit(list);
                                return set.size;
                            },
                            deleteSelected: () => {
                                const ids = ea.getSelectedElements().map((el: any) => el.id);
                                if (!ids.length) return 0;
                                return ea.deleteElements(ids);
                            },
                            select: (ids: string | string[]) => {
                                const arr = Array.isArray(ids) ? ids : [ids];
                                const selectedElementIds: Record<string, boolean> = {};
                                for (const id of arr) selectedElementIds[id] = true;
                                const appState = {...(api.getAppState?.() || {}), selectedElementIds};
                                api.updateScene?.({appState});
                                return arr.length;
                            },
                            selectAll: () => ea.select(getElements().map((el: any) => el.id)),
                            clearSelection: () => {
                                const appState = {...(api.getAppState?.() || {}), selectedElementIds: {}};
                                api.updateScene?.({appState});
                                return 0;
                            },
                            groupElements: (ids: string | string[]) => {
                                const list = getElements();
                                const set = new Set(Array.isArray(ids) ? ids : [ids]);
                                const gid = `script-group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                                let n = 0;
                                for (const el of list) {
                                    if (!set.has(el.id)) continue;
                                    el.groupIds = [...(Array.isArray(el.groupIds) ? el.groupIds : []), gid];
                                    el.version = (Number(el.version) || 1) + 1;
                                    n++;
                                }
                                if (n) commit(list);
                                return n ? gid : "";
                            },
                            ungroupElements: (ids?: string | string[]) => {
                                const list = getElements();
                                const set = ids === undefined
                                    ? new Set(ea.getSelectedElements().map((el: any) => el.id))
                                    : new Set(Array.isArray(ids) ? ids : [ids]);
                                let n = 0;
                                for (const el of list) {
                                    if (!set.has(el.id)) continue;
                                    if (Array.isArray(el.groupIds) && el.groupIds.length) {
                                        el.groupIds = el.groupIds.slice(0, -1);
                                        el.version = (Number(el.version) || 1) + 1;
                                        n++;
                                    }
                                }
                                if (n) commit(list);
                                return n;
                            },
                            alignElements: (ids: string | string[], mode = "left") => {
                                const list = getElements();
                                const set = new Set(Array.isArray(ids) ? ids : [ids]);
                                const arr = list.filter((el: any) => set.has(el.id));
                                if (!arr.length) return 0;
                                const left = Math.min(...arr.map((el: any) => Number(el.x) || 0));
                                const top = Math.min(...arr.map((el: any) => Number(el.y) || 0));
                                const right = Math.max(...arr.map((el: any) => (Number(el.x) || 0) + (Number(el.width) || 0)));
                                const bottom = Math.max(...arr.map((el: any) => (Number(el.y) || 0) + (Number(el.height) || 0)));
                                const cx = (left + right) / 2;
                                const cy = (top + bottom) / 2;
                                for (const el of arr) {
                                    const w = Number(el.width) || 0;
                                    const h = Number(el.height) || 0;
                                    if (mode === "left") el.x = left;
                                    else if (mode === "right") el.x = right - w;
                                    else if (mode === "center" || mode === "middle" || mode === "hcenter") el.x = cx - w / 2;
                                    else if (mode === "top") el.y = top;
                                    else if (mode === "bottom") el.y = bottom - h;
                                    else if (mode === "vcenter") el.y = cy - h / 2;
                                    el.version = (Number(el.version) || 1) + 1;
                                }
                                commit(list);
                                return arr.length;
                            },
                            distributeElements: (ids: string | string[], axis = "horizontal") => {
                                const list = getElements();
                                const set = new Set(Array.isArray(ids) ? ids : [ids]);
                                const arr = list.filter((el: any) => set.has(el.id));
                                if (arr.length < 3) return 0;
                                if (axis === "vertical") {
                                    arr.sort((a: any, b: any) => (Number(a.y) || 0) - (Number(b.y) || 0));
                                    const start = Number(arr[0].y) || 0;
                                    const end = (Number(arr[arr.length - 1].y) || 0) + (Number(arr[arr.length - 1].height) || 0);
                                    const total = arr.reduce((s: number, el: any) => s + (Number(el.height) || 0), 0);
                                    const gap = (end - start - total) / (arr.length - 1);
                                    let cursor = start;
                                    for (const el of arr) {
                                        el.y = cursor;
                                        cursor += (Number(el.height) || 0) + gap;
                                        el.version = (Number(el.version) || 1) + 1;
                                    }
                                } else {
                                    arr.sort((a: any, b: any) => (Number(a.x) || 0) - (Number(b.x) || 0));
                                    const start = Number(arr[0].x) || 0;
                                    const end = (Number(arr[arr.length - 1].x) || 0) + (Number(arr[arr.length - 1].width) || 0);
                                    const total = arr.reduce((s: number, el: any) => s + (Number(el.width) || 0), 0);
                                    const gap = (end - start - total) / (arr.length - 1);
                                    let cursor = start;
                                    for (const el of arr) {
                                        el.x = cursor;
                                        cursor += (Number(el.width) || 0) + gap;
                                        el.version = (Number(el.version) || 1) + 1;
                                    }
                                }
                                commit(list);
                                return arr.length;
                            },
                            scrollToFit: () => {
                                try {
                                    api.scrollToContent?.(api.getSceneElements?.() || [], {fitToContent: true});
                                } catch {
                                    // ignore
                                }
                            },
                            zoomToFit: () => ea.scrollToFit(),
                            getSelectedElement: () => ea.getSelectedElements()[0] || null,
                            duplicateSelected: () => ea.duplicateElements(ea.getSelectedElements().map((el: any) => el.id)),
                            exportSVG: async () => {
                                const svg = await exportToSvg({
                                    elements: api.getSceneElements?.() || [],
                                    appState: api.getAppState?.() || {},
                                    files: api.getFiles?.() || {},
                                    exportPadding: 16,
                                });
                                return new XMLSerializer().serializeToString(svg);
                            },
                            exportPNG: async (opts: any = {}) => {
                                const blob = await exportToBlob({
                                    elements: api.getSceneElements?.() || [],
                                    appState: api.getAppState?.() || {},
                                    files: api.getFiles?.() || {},
                                    mimeType: "image/png",
                                    exportPadding: Number.isFinite(Number(opts.padding)) ? Number(opts.padding) : 16,
                                    quality: Number.isFinite(Number(opts.quality)) ? Number(opts.quality) : 1,
                                });
                                return await new Promise<string>((resolve, reject) => {
                                    const reader = new FileReader();
                                    reader.onload = () => resolve(String(reader.result || ""));
                                    reader.onerror = () => reject(reader.error || new Error("PNG 导出失败"));
                                    reader.readAsDataURL(blob);
                                });
                            },
                        };
                        const consoleProxy = {
                            log: (...args: any[]) => logs.push(args.map(fmt).join(" ")),
                            info: (...args: any[]) => logs.push(args.map(fmt).join(" ")),
                            warn: (...args: any[]) => logs.push(`[warn] ${args.map(fmt).join(" ")}`),
                            error: (...args: any[]) => logs.push(`[error] ${args.map(fmt).join(" ")}`),
                        };
                        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
                        class NoticeShim {
                            constructor(message: any) { logs.push(`[Notice] ${fmt(message)}`); }
                        }
                        const fn = new AsyncFunction("ea", "console", "Notice", scriptText);
                        const result = await fn(ea, consoleProxy, NoticeShim);
                        if (changed) {
                            try {
                                const elements = api.getSceneElements?.() || latestRef.current?.elements || [];
                                const appState = api.getAppState?.() || latestRef.current?.appState || {};
                                const files = api.getFiles?.() || latestRef.current?.files || {};
                                post({type: "change", content: serializeScene(api, {elements, appState, files}, pathRef.current, markdownRef.current)});
                            } catch {
                                // onChange 可能已经发出 change，这里只兜底
                            }
                        }
                        post({type: "script-result", requestId, logs, result: fmt(result === undefined ? "" : result), changed});
                    } catch (e) {
                        post({type: "script-error", requestId, message: String((e as Error)?.message || e)});
                    }
                })();
                return;
            }
            if (msg.type === "save-request") {
                try {
                    post({type: "scene", requestId: msg.requestId, content: serializeScene(apiRef.current, latestRef.current, pathRef.current, markdownRef.current)});
                } catch (e) {
                    post({type: "error", message: `保存失败：${String((e as Error)?.message || e)}`});
                }
                return;
            }
            if (msg.type === "export-request") {
                const requestId = msg.requestId;
                const format = msg.format === "svg" ? "svg" : "png";
                void (async () => {
                    try {
                        const elements = apiRef.current?.getSceneElements?.() ?? latestRef.current?.elements ?? [];
                        const appState = apiRef.current?.getAppState?.() ?? latestRef.current?.appState ?? {};
                        const files = apiRef.current?.getFiles?.() ?? latestRef.current?.files ?? {};
                        if (format === "svg") {
                            const svg = await exportToSvg({
                                elements,
                                appState,
                                files,
                                exportPadding: 16,
                                exportWithDarkMode: theme === "dark",
                            });
                            const text = new XMLSerializer().serializeToString(svg);
                            post({type: "export-data", requestId, format: "svg", data: text});
                        } else {
                            const blob = await exportToBlob({
                                elements,
                                appState,
                                files,
                                mimeType: "image/png",
                                exportPadding: 16,
                                exportWithDarkMode: theme === "dark",
                                exportBackground: true,
                                exportScale: 2,
                            });
                            const buffer = await blob.arrayBuffer();
                            post({
                                type: "export-data",
                                requestId,
                                format: "png",
                                data: arrayBufferToBase64(buffer),
                                mimeType: "image/png",
                            });
                        }
                    } catch (e) {
                        post({type: "export-error", requestId, message: String((e as Error)?.message || e)});
                    }
                })();
            }
        };
        window.addEventListener("message", onMessage);
        if (window.parent !== window) post({type: "init"});
        else setScene({elements: [], appState: {}, files: {}});
        return () => window.removeEventListener("message", onMessage);
    }, []);

    React.useEffect(() => {
        if (scene === undefined) return;
        document.documentElement.dataset.theme = theme;
        document.body.classList.toggle("excalidraw-app--dark", theme === "dark");
    }, [scene, theme]);

    React.useEffect(() => {
        return () => {
            if (changeTimer.current) window.clearTimeout(changeTimer.current);
        };
    }, []);

    const sendChange = React.useCallback((elements: any, appState: any, files: any) => {
        latestRef.current = {elements, appState, files};
        if (!readyRef.current) return;
        if (changeTimer.current) window.clearTimeout(changeTimer.current);
        changeTimer.current = window.setTimeout(() => {
            try {
                post({type: "change", content: serializeScene(apiRef.current, {elements, appState, files}, pathRef.current, markdownRef.current)});
            } catch (e) {
                post({type: "error", message: `序列化失败：${String((e as Error)?.message || e)}`});
            }
        }, 450);
    }, []);

    if (scene === undefined) {
        return (
            <div className="excalidraw-app-loading">
                <span className="excalidraw-app-loading__dot"/>
                <span>正在加载 Excalidraw…</span>
            </div>
        );
    }

    if (error && (!scene.elements || !scene.elements.length)) {
        return (
            <div className="excalidraw-app-error">
                <b>无法打开这个 Excalidraw 文件</b>
                {error}
            </div>
        );
    }

    return (
        <Excalidraw
            initialData={scene}
            theme={theme}
            langCode={langCode as any}
            viewModeEnabled={viewMode}
            autoFocus={true}
            handleKeyboardGlobally={false}
            excalidrawAPI={(api: any) => {
                apiRef.current = api;
                if (!readyRef.current) {
                    readyRef.current = true;
                    // 文件里没存视口(scrollX/scrollY/zoom)时，Excalidraw 会落在原点；
                    // 元素画在远离原点的地方就会像“空白画布”，这里直接把内容居中并适配缩放。
                    try {
                        const st: any = scene?.appState || {};
                        const hasViewport = Number.isFinite(st.scrollX) && Number.isFinite(st.scrollY) && Number.isFinite(st.zoom);
                        if (!hasViewport && scene?.elements?.length) {
                            // 程序化居中不是用户编辑，别把文件标记成「未保存」
                            suppressChangeRef.current = true;
                            window.setTimeout(() => {
                                try {
                                    api.scrollToContent(scene.elements, {fitToContent: true, animate: false});
                                } catch {
                                    // 老版本 API 不支持参数时忽略
                                }
                                window.setTimeout(() => {
                                    suppressChangeRef.current = false;
                                }, 400);
                            }, 0);
                        }
                    } catch {
                        // ignore
                    }
                    // 等一帧，确保 initialData 已经进入 Excalidraw 的 store
                    window.setTimeout(() => {
                        const seedLibrary = initialLibraryRef.current;
                        initialLibraryRef.current = [];
                        if (seedLibrary.length) {
                            try {
                                void Promise.resolve(api.updateLibrary?.({
                                    libraryItems: seedLibrary,
                                    merge: true,
                                    defaultStatus: "unpublished",
                                })).catch(() => undefined);
                            } catch {
                                // 旧版 API 不支持 updateLibrary 时忽略
                            }
                        }
                        post({type: "ready"});
                    }, 120);
                }
            }}
            onChange={(elements: any, appState: any, files: any) => {
                if (suppressChangeRef.current) {
                    latestRef.current = {elements, appState, files};
                    return;
                }
                if (!readyRef.current) {
                    latestRef.current = {elements, appState, files};
                    return;
                }
                sendChange(elements, appState, files);
            }}
            onLibraryChange={(items: any) => {
                post({type: "library-change", items});
            }}
            onLinkOpen={(element: any, event: any) => {
                const link = element?.link;
                if (!link) return;
                event?.preventDefault?.();
                event?.detail?.nativeEvent?.preventDefault?.();
                post({type: "open-link", link: String(link)});
            }}
        />
    );
};

const rootEl = document.getElementById("root");
const renderOnly = new URLSearchParams(window.location.search).get("render") === "1";
if (renderOnly) {
    installRenderBridge();
} else if (rootEl) {
    createRoot(rootEl).render(<App/>);
}
