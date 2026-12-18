// Excalidraw 画布脚本运行时：兼容上游 ExcalidrawAutomate 工作台语义与早期的直接改画布脚本。
//
// 两套语义共存：
// - 旧脚本：addRect(x,y,w,h,{...}) 立即提交到画布；getElements() 读场景；clear() 清空画布。
// - 上游脚本：reset() 后进入工作台模式；add* 写入缓冲区；copyViewElementsToEAforEditing 把场景元素
//   拷进工作台；addElementsToView() 把工作台合并回场景。脚本结束若忘记 addElementsToView 会自动提交。
import {exportToBlob, exportToSvg} from "@excalidraw/excalidraw";
import LZString from "lz-string";
import {base64ToBytes, buildPdfFromJpegPages, getPagePDFDimensions} from "./pdf-export";

export interface ScriptRuntimeArgs {
    api: any;
    latestRef: {current: any};
    scriptText: string;
    aiSettings?: any;
}

export interface ScriptRuntimeResult {
    logs: string[];
    result: string;
    changed: boolean;
}

// Excalidraw 脚本会话级 AI 用量（仅在当前 iframe 会话内累计，不持久化）。
const exAiTextUsage: Record<string, {inputTokens: number; outputTokens: number}> = {};
const exAiImageUsage: Record<string, {generations: number}> = {};

function exCloneUsageEntry(entry: any): any {
    return entry && typeof entry === "object" ? {...entry} : entry;
}

function exAiUsageSnapshot(): any {
    const textModels: Record<string, {inputTokens: number; outputTokens: number}> = {};
    const imageModels: Record<string, {generations: number}> = {};
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalImageGenerations = 0;
    for (const [model, entry] of Object.entries(exAiTextUsage)) {
        textModels[model] = exCloneUsageEntry(entry);
        totalInputTokens += entry.inputTokens || 0;
        totalOutputTokens += entry.outputTokens || 0;
    }
    for (const [model, entry] of Object.entries(exAiImageUsage)) {
        imageModels[model] = exCloneUsageEntry(entry);
        totalImageGenerations += entry.generations || 0;
    }
    return {textModels, imageModels, totalInputTokens, totalOutputTokens, totalImageGenerations};
}

function exRecordAiTextUsage(model: string, inputTokens: number, outputTokens: number): void {
    const id = String(model || "").trim();
    const input = Number(inputTokens) || 0;
    const output = Number(outputTokens) || 0;
    if (!id || (!input && !output)) return;
    const existing = exAiTextUsage[id];
    if (existing) {
        existing.inputTokens += input;
        existing.outputTokens += output;
    } else {
        exAiTextUsage[id] = {inputTokens: input, outputTokens: output};
    }
}

function exRecordAiImageUsage(model: string, count = 1): void {
    const id = String(model || "").trim();
    const n = Number(count) || 0;
    if (!id || n <= 0) return;
    const existing = exAiImageUsage[id];
    if (existing) existing.generations += n;
    else exAiImageUsage[id] = {generations: n};
}

function exResetAiUsage(): void {
    for (const key of Object.keys(exAiTextUsage)) delete exAiTextUsage[key];
    for (const key of Object.keys(exAiImageUsage)) delete exAiImageUsage[key];
}

function exFormatAiUsageLabel(usage?: any): string {
    const data = usage || exAiUsageSnapshot();
    const fmt = (n: number): string => {
        if (!n) return "0";
        if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
        if (n >= 1_000) return `${Math.round(n / 1000)}k`;
        return String(n);
    };
    const tokenPart = `${fmt(data.totalInputTokens || 0)}/${fmt(data.totalOutputTokens || 0)}`;
    const imgPart = data.totalImageGenerations > 0
        ? ` + ${data.totalImageGenerations} img${data.totalImageGenerations !== 1 ? "s" : ""}`
        : "";
    return `AI Usage: ${tokenPart}${imgPart}`;
}

function clone<T>(v: T): T {
    if (v === undefined) return v;
    try {
        return JSON.parse(JSON.stringify(v));
    } catch {
        return v;
    }
}

function fmt(v: any): string {
    if (typeof v === "string") return v;
    if (v === undefined) return "undefined";
    if (v instanceof String) return String(v);
    try {
        return JSON.stringify(v);
    } catch {
        return String(v);
    }
}

function wrapId(id: string): any {
    const obj: any = new String(id);
    obj.id = id;
    obj.toString = () => id;
    obj.valueOf = () => id;
    return obj;
}

function normId(input: any): string | undefined {
    if (input === undefined || input === null) return undefined;
    if (typeof input === "string") return input;
    if (input instanceof String) return (input as any).id || input.toString();
    if (typeof input === "object" && typeof input.id === "string") return input.id;
    return String(input);
}

function genId(prefix = "ea"): string {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function argAsId(arg: any): string | undefined {
    if (arg === undefined || arg === null) return undefined;
    if (typeof arg === "string" || arg instanceof String) return normId(arg);
    if (typeof arg === "object" && typeof arg.id === "string"
        && !("strokeColor" in arg) && !("backgroundColor" in arg) && !("rounded" in arg)
        && !("fontSize" in arg) && !("strokeWidth" in arg)) {
        return arg.id;
    }
    return undefined;
}

function fileToDataURL(blob: Blob): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error || new Error("导出失败"));
        reader.readAsDataURL(blob);
    });
}

function escapeXmlText(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function utf8ToBase64(str: string): string {
    const bytes = new TextEncoder().encode(String(str ?? ""));
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

let mathJaxPromise: Promise<any> | null = null;

/** 加载 MathJax 3 的 tex-svg 组件（用于 ea.tex2dataURL），单次会话只加载一次。 */
function loadMathJax(): Promise<any> {
    const win: any = window as any;
    if (win.MathJax?.tex2svgPromise) return Promise.resolve(win.MathJax);
    if (win.MathJax?.startup?.promise) {
        return win.MathJax.startup.promise.then(() => win.MathJax);
    }
    if (mathJaxPromise) return mathJaxPromise;
    mathJaxPromise = new Promise((resolve, reject) => {
        const prior = win.MathJax;
        win.MathJax = prior && typeof prior === "object" ? prior : {};
        win.MathJax.startup = {
            ...(win.MathJax.startup || {}),
            ready: () => {
                try { win.MathJax.startup.defaultReady?.(); } catch { /* ignore */ }
                resolve(win.MathJax);
            },
        };
        const script = document.createElement("script");
        script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-svg.js";
        script.async = true;
        const timer = window.setTimeout(() => {
            mathJaxPromise = null;
            reject(new Error("MathJax 加载超时"));
        }, 8000);
        script.onload = () => {
            window.clearTimeout(timer);
            if (win.MathJax?.startup?.promise) win.MathJax.startup.promise.then(() => resolve(win.MathJax));
            else if (win.MathJax?.tex2svgPromise) resolve(win.MathJax);
            else reject(new Error("MathJax 加载后不可用"));
        };
        script.onerror = () => {
            window.clearTimeout(timer);
            mathJaxPromise = null;
            reject(new Error("MathJax 加载失败"));
        };
        document.head.appendChild(script);
    });
    mathJaxPromise.catch(() => { mathJaxPromise = null; });
    return mathJaxPromise;
}

function texFallbackSVG(tex: string, fontSize = 24): {svg: string; width: number; height: number} {
    const lines = String(tex ?? "").split(/\r?\n/);
    const widths = lines.map(l => Math.max(1, l.length) * fontSize * 0.62);
    const width = Math.max(fontSize * 2, ...widths);
    const height = Math.max(fontSize * 1.5, lines.length * fontSize * 1.45);
    const tspans = lines.map((l, i) => `<text x="0" y="${fontSize + i * fontSize * 1.35}" font-family="Mulish, Segoe UI, sans-serif" font-size="${fontSize}" fill="#1e1e1e">${escapeXmlText(l)}</text>`).join("");
    return {
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width)}" height="${Math.ceil(height)}" viewBox="0 0 ${Math.ceil(width)} ${Math.ceil(height)}">${tspans}</svg>`,
        width,
        height,
    };
}

/** 元素旋转后的世界坐标多边形顶点；椭圆用 48 边近似，菱形取四边中点。 */
function elementOutlinePoints(el: any, gap = 0): Array<[number, number]> {
    const w = Math.max(0, Number(el?.width) || 0) + gap * 2;
    const h = Math.max(0, Number(el?.height) || 0) + gap * 2;
    const cx = (Number(el?.x) || 0) + (Number(el?.width) || 0) / 2;
    const cy = (Number(el?.y) || 0) + (Number(el?.height) || 0) / 2;
    const angle = Number(el?.angle) || 0;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const local: Array<[number, number]> = [];
    if (el?.type === "ellipse") {
        for (let i = 0; i < 48; i++) {
            const t = (i / 48) * Math.PI * 2;
            local.push([Math.cos(t) * w / 2, Math.sin(t) * h / 2]);
        }
    } else if (el?.type === "diamond") {
        local.push([0, -h / 2], [w / 2, 0], [0, h / 2], [-w / 2, 0]);
    } else {
        local.push([-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]);
    }
    return local.map(([x, y]) => [cx + x * cos - y * sin, cy + x * sin + y * cos]);
}

/** 线段 a-b 与元素轮廓（含 gap 外扩）的交点，按离 a 的距离升序返回。 */
function intersectElementWithLineGeometry(el: any, a: [number, number], b: [number, number], gap = 0): Array<[number, number]> {
    const pts = elementOutlinePoints(el, Math.max(0, Number(gap) || 0));
    if (pts.length < 3) return [];
    const [ax, ay] = [Number(a?.[0]) || 0, Number(a?.[1]) || 0];
    const [bx, by] = [Number(b?.[0]) || 0, Number(b?.[1]) || 0];
    const dx = bx - ax, dy = by - ay;
    const hits: Array<{t: number; p: [number, number]}> = [];
    for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[(i + 1) % pts.length];
        const ex = x2 - x1, ey = y2 - y1;
        const den = dx * ey - dy * ex;
        if (Math.abs(den) < 1e-9) continue;
        const t = ((x1 - ax) * ey - (y1 - ay) * ex) / den;
        const u = ((x1 - ax) * dy - (y1 - ay) * dx) / den;
        if (t < -1e-6 || t > 1 + 1e-6 || u < -1e-6 || u > 1 + 1e-6) continue;
        const p: [number, number] = [ax + dx * t, ay + dy * t];
        if (!hits.some(h => Math.hypot(h.p[0] - p[0], h.p[1] - p[1]) < 1e-4)) hits.push({t, p});
    }
    return hits.sort((m, n) => m.t - n.t).map(h => h.p);
}

export async function runExcalidrawScript(args: ScriptRuntimeArgs): Promise<ScriptRuntimeResult> {
    const {api, latestRef, scriptText} = args;
    const logs: string[] = [];
    let changed = false;
    let lastPointerPos = {x: 0, y: 0};
    const cleanups: Array<() => void> = [];
    let cleanupAutostart: (() => void) | null = null;
    const hostAiSettings = args.aiSettings ?? null;
    const hostPending = new Map<string, {resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>}>();
    let hostRequestSeq = 0;
    const onHostAiResponse = (event: MessageEvent) => {
        if (window.parent !== window && event.source !== window.parent) return;
        const msg = event.data;
        if (!msg || typeof msg !== "object" || msg.type !== "ai-response") return;
        const item = hostPending.get(String(msg.requestId || ""));
        if (!item) return;
        hostPending.delete(String(msg.requestId || ""));
        clearTimeout(item.timer);
        if (msg.ok === false) item.reject(new Error(String(msg.error || "AI 请求失败")));
        else item.resolve(msg.result);
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("message", onHostAiResponse);
    }
    const askHostAi = (action: string, request: any): Promise<any> => new Promise((resolve, reject) => {
        if (typeof window === "undefined" || !window.parent || window.parent === window) {
            reject(new Error("Excalidraw AI 桥接不可用：当前脚本不在画布 iframe 内运行"));
            return;
        }
        const requestId = `exai-${Date.now().toString(36)}-${++hostRequestSeq}`;
        const timer = setTimeout(() => {
            hostPending.delete(requestId);
            reject(new Error(`Excalidraw AI 请求超时：${action}`));
        }, 170000);
        hostPending.set(requestId, {resolve, reject, timer});
        try {
            window.parent.postMessage({type: "ai-request", requestId, action, request: request || {}}, "*");
        } catch (e) {
            hostPending.delete(requestId);
            clearTimeout(timer);
            reject(new Error(String((e as Error)?.message || e)));
        }
    });
    const recordExAiText = (result: any): any => {
        try {
            const model = String(result?.json?.model || result?.response?.model || "");
            const usage = result?.json?.usage || {};
            const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
            const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
            exRecordAiTextUsage(model, input, output);
        } catch { /* ignore */ }
        return result;
    };
    const recordExAiImage = (result: any, request: any): any => {
        try {
            const count = Array.isArray(result?.images) ? result.images.length : 0;
            const model = String(result?.json?.model || request?.imageModelId || request?.model || "image");
            exRecordAiImageUsage(model, count);
        } catch { /* ignore */ }
        return result;
    };

    const sceneElements = (): any[] => api.getSceneElements?.() ?? latestRef.current?.elements ?? [];
    const getAppState = (): any => api.getAppState?.() ?? latestRef.current?.appState ?? {};

    const commitScene = (elements: any[]) => {
        const next = clone(elements) || [];
        api.updateScene?.({elements: next});
        latestRef.current = {...(latestRef.current || {}), elements: next};
        changed = true;
    };

    const defaultStyle = () => ({
        strokeColor: "#000000",
        backgroundColor: "transparent",
        angle: 0,
        fillStyle: "hachure",
        strokeWidth: 1,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        fontFamily: 1,
        fontSize: 20,
        textAlign: "left",
        verticalAlign: "top",
        startArrowHead: null as string | null,
        endArrowHead: "arrow" as string | null,
        roundness: null as any,
    });
    let style: any = defaultStyle();
    let workbenchMode = false;
    const workbench = new Map<string, any>();
    let lastCommittedSnapshot = "";
    const workbenchSnapshot = (): string => {
        try { return JSON.stringify(Array.from(workbench.values())); } catch { return String(workbench.size); }
    };
    let filesDict: Record<string, any> = {};

    const measureTextSize = (text: string, fontSize = style.fontSize || 20): {width: number; height: number} => {
        const lines = String(text ?? "").split(/\r?\n/);
        const maxLen = Math.max(1, ...lines.map(l => l.length));
        return {
            width: Math.max(10, maxLen * fontSize * 0.62),
            height: Math.max(fontSize * 1.25, lines.length * fontSize * 1.25),
        };
    };

    const normalize = (raw: any): any => {
        const type = String(raw?.type || "rectangle");
        const x = Number(raw?.x) || 0;
        const y = Number(raw?.y) || 0;
        const textVal = String(raw?.text ?? "");
        const fontSize = Number(raw?.fontSize) || 20;
        const measured = type === "text" ? measureTextSize(textVal || " ", fontSize) : {width: 120, height: 60};
        const width = raw?.width !== undefined ? Number(raw.width) || 0 : measured.width;
        const height = raw?.height !== undefined ? Number(raw.height) || 0 : measured.height;
        const seed = Math.floor(Math.random() * 1_000_000_000);
        const base: any = {
            ...(raw || {}),
            id: raw?.id || genId("script"),
            type,
            x, y, width, height,
            angle: Number(raw?.angle) || 0,
            strokeColor: raw?.strokeColor || "#1e1e1e",
            backgroundColor: raw?.backgroundColor || "transparent",
            fillStyle: raw?.fillStyle || "solid",
            strokeWidth: Number(raw?.strokeWidth) || 1,
            strokeStyle: raw?.strokeStyle || "solid",
            roughness: raw?.roughness !== undefined ? raw.roughness : 1,
            opacity: raw?.opacity !== undefined ? raw.opacity : 100,
            groupIds: Array.isArray(raw?.groupIds) ? raw.groupIds : [],
            frameId: raw?.frameId ?? null,
            roundness: raw?.roundness ?? (raw?.rounded ? {type: 3} : null),
            seed,
            version: Number(raw?.version) || 1,
            versionNonce: Math.floor(Math.random() * 1_000_000_000),
            isDeleted: false,
            boundElements: raw?.boundElements ?? null,
            updated: Date.now(),
            link: raw?.link ?? null,
            locked: raw?.locked === true,
        };
        delete base.rounded;
        if (type === "text") {
            const lineHeight = Number(raw?.lineHeight) || 1.25;
            delete base.points;
            return {
                ...base,
                text: textVal,
                rawText: textVal,
                originalText: raw?.originalText ?? textVal,
                fontSize,
                fontFamily: Number(raw?.fontFamily) || 1,
                textAlign: raw?.textAlign || "left",
                verticalAlign: raw?.verticalAlign || "top",
                containerId: raw?.containerId ?? null,
                lineHeight,
                autoResize: raw?.autoResize !== false,
                width: Math.max(10, width),
                height: Math.max(fontSize * lineHeight, height),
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
        if (type === "freedraw") {
            return {
                ...base,
                points: Array.isArray(raw?.points) ? raw.points : [[0, 0], [width, height]],
                pressures: Array.isArray(raw?.pressures) ? raw.pressures : [],
                simulatePressure: raw?.simulatePressure !== false,
                lastCommittedPoint: null,
            };
        }
        if (type === "frame") {
            return {...base, name: raw?.name ? String(raw.name) : null};
        }
        if (type === "image") {
            return {...base, fileId: raw?.fileId ?? null, status: "saved", scale: Array.isArray(raw?.scale) ? raw.scale : [1, 1]};
        }
        if (type === "embeddable") {
            return {...base, link: raw?.link ?? ""};
        }
        return base;
    };

    const register = (el: any): any => {
        if (workbenchMode) {
            workbench.set(el.id, el);
            return wrapId(el.id);
        }
        const list = clone(sceneElements()) || [];
        const idx = list.findIndex((e: any) => e.id === el.id);
        if (idx >= 0) list[idx] = el; else list.push(el);
        commitScene(list);
        return wrapId(el.id);
    };

    const getElements = (): any[] => workbenchMode
        ? Array.from(workbench.values())
        : (clone(sceneElements()) || []);

    const findEl = (id: any): any => {
        const key = normId(id);
        if (!key) return null;
        if (workbenchMode && workbench.has(key)) return workbench.get(key);
        return (clone(sceneElements()) || []).find((e: any) => e.id === key) || null;
    };

    const mutateEl = (id: any, fn: (el: any) => void): any => {
        const key = normId(id);
        if (!key) return null;
        if (workbenchMode && workbench.has(key)) {
            const el = workbench.get(key);
            fn(el);
            return el;
        }
        const list = clone(sceneElements()) || [];
        const el = list.find((e: any) => e.id === key);
        if (!el) return null;
        fn(el);
        el.version = (Number(el.version) || 1) + 1;
        el.versionNonce = Math.floor(Math.random() * 1_000_000_000);
        el.updated = Date.now();
        commitScene(list);
        return el;
    };

    const bumpEl = (el: any) => {
        el.version = (Number(el.version) || 1) + 1;
        el.versionNonce = Math.floor(Math.random() * 1_000_000_000);
        el.updated = Date.now();
    };

    const operateList = (ids: any, fn: (arr: any[]) => void): number => {
        const set = ids === undefined ? null : new Set((Array.isArray(ids) ? ids : [ids]).map(normId).filter(Boolean));
        if (workbenchMode) {
            const arr = Array.from(workbench.values()).filter((el: any) => !set || set.has(el.id));
            fn(arr);
            return arr.length;
        }
        const list = clone(sceneElements()) || [];
        const arr = list.filter((el: any) => !set || set.has(el.id));
        fn(arr);
        if (arr.length) commitScene(list);
        return arr.length;
    };

    const styleFor = (extra: any = {}) => ({
        strokeColor: extra.strokeColor ?? style.strokeColor,
        backgroundColor: extra.backgroundColor ?? style.backgroundColor,
        fillStyle: extra.fillStyle ?? style.fillStyle,
        strokeWidth: extra.strokeWidth ?? style.strokeWidth,
        strokeStyle: extra.strokeStyle ?? style.strokeStyle,
        roughness: extra.roughness ?? style.roughness,
        opacity: extra.opacity ?? style.opacity,
        angle: extra.angle ?? style.angle ?? 0,
        roundness: extra.roundness ?? style.roundness ?? null,
    });

    const addBox = (type: string, topX: number, topY: number, width: number, height: number, arg?: any): any => {
        let explicitId: string | undefined;
        let extra: any = {};
        if (typeof arg === "string" || arg instanceof String) {
            explicitId = normId(arg);
        } else if (arg && typeof arg === "object") {
            extra = {...arg};
            if (typeof arg.id === "string") explicitId = arg.id;
        }
        const el = normalize({
            ...styleFor(extra),
            ...extra,
            type,
            id: explicitId || genId("script"),
            x: Number(topX) || 0,
            y: Number(topY) || 0,
            width: Number(width) || 0,
            height: Number(height) || 0,
            groupIds: extra.groupIds || [],
        });
        return register(el);
    };

    const addTextInternal = (a: any, b: any, c: any, d?: any, e?: any): any => {
        let topX: number, topY: number, text: string, formatting: any = {}, explicitId: string | undefined;
        if (typeof a === "number") {
            // 上游签名：addText(x, y, text, formatting?, id?)
            topX = Number(a) || 0;
            topY = Number(b) || 0;
            text = String(c ?? "");
            if (typeof d === "string" || d instanceof String) {
                explicitId = normId(d);
                formatting = {};
            } else {
                formatting = {...(d || {})};
                explicitId = normId(e) || normId(formatting.id);
            }
        } else {
            // 旧自定义签名：addText(content, x, y, opts?)
            text = String(a ?? "");
            topX = Number(b) || 0;
            topY = Number(c) || 0;
            formatting = {...(d || {})};
            explicitId = normId(formatting.id);
        }
        const fontSize = Number(formatting.fontSize) || Number(style.fontSize) || 20;
        const fontFamily = Number(formatting.fontFamily) || Number(style.fontFamily) || 1;
        const autoResize = formatting.autoResize ?? true;
        let content = text;
        if (formatting.wrapAt && autoResize) {
            const limit = Math.max(1, Number(formatting.wrapAt) || 40);
            content = text.split(/\r?\n/).map(line => {
                let out = "";
                for (let i = 0; i < line.length; i += limit) {
                    out += (out ? "\n" : "") + line.slice(i, i + limit);
                }
                return out;
            }).join("\n");
        }
        const measured = measureTextSize(content, fontSize);
        const width = formatting.width !== undefined ? Number(formatting.width) || measured.width : measured.width;
        const height = formatting.height !== undefined ? Number(formatting.height) || measured.height : measured.height;
        const boxKind = formatting.box;
        let boxId: string | undefined;
        let tx = topX;
        let ty = topY;
        let textAlign = formatting.textAlign || style.textAlign || "left";
        let verticalAlign = formatting.textVerticalAlign || formatting.verticalAlign || style.verticalAlign || "top";
        if (boxKind) {
            const padding = formatting.boxPadding !== undefined ? Number(formatting.boxPadding) || 0 : 30;
            const boxStroke = formatting.boxStrokeColor ?? style.strokeColor;
            const boxOpts: any = {...styleFor({strokeColor: boxStroke}), strokeColor: boxStroke};
            if (boxKind === "ellipse") boxId = normId(addBox("ellipse", topX - padding, topY - padding, width + 2 * padding, height + 2 * padding, boxOpts));
            else if (boxKind === "diamond") boxId = normId(addBox("diamond", topX - padding, topY - padding, width + 2 * padding, height + 2 * padding, boxOpts));
            else if (boxKind === "blob") boxId = normId(addBox("ellipse", topX - padding, topY - padding, width + 2 * padding, height + 2 * padding, boxOpts));
            else boxId = normId(addBox("rectangle", topX - padding, topY - padding, width + 2 * padding, height + 2 * padding, boxOpts));
            tx = topX + (boxKind === "blob" ? 0 : (width + 2 * padding - width) / 2);
            ty = topY;
            if (!formatting.textAlign) textAlign = "center";
            if (!formatting.textVerticalAlign && !formatting.verticalAlign) verticalAlign = "middle";
        }
        const textEl = normalize({
            ...styleFor(formatting),
            ...formatting,
            type: "text",
            id: explicitId || genId("script"),
            x: tx,
            y: ty,
            width,
            height,
            text: content,
            rawText: content,
            originalText: text,
            fontSize,
            fontFamily,
            textAlign,
            verticalAlign,
            containerId: boxId && boxKind !== "blob" ? boxId : null,
            lineHeight: 1.25,
            autoResize: formatting.box ? true : autoResize,
            groupIds: formatting.groupIds || [],
        });
        if (boxId && boxKind !== "blob") {
            textEl.containerId = boxId;
        }
        const id = normId(register(textEl)) || textEl.id;
        if (boxId && boxKind !== "blob") {
            mutateEl(boxId, box => {
                box.boundElements = [...(Array.isArray(box.boundElements) ? box.boundElements : []), {type: "text", id}];
            });
        }
        if (boxId && boxKind === "blob") {
            const gid = genId("group");
            mutateEl(boxId, el => { el.groupIds = [...(el.groupIds || []), gid]; });
            mutateEl(id, el => { el.groupIds = [...(el.groupIds || []), gid]; });
        }
        return wrapId(id);
    };

    const addLinear = (type: "line" | "arrow", a: any, b?: any, c?: any, d?: any, e?: any): any => {
        let points: Array<[number, number]> = [];
        let formatting: any = {};
        let explicitId: string | undefined;
        let legacy = false;
        if (Array.isArray(a)) {
            // 上游签名：addLine(points, id?) / addArrow(points, formatting?, id?)
            points = a.map((p: any) => [Number(p?.[0]) || 0, Number(p?.[1]) || 0]);
            if (typeof b === "string" || b instanceof String) {
                explicitId = normId(b);
            } else if (typeof b === "object" && b && typeof b.id === "string" && type === "line" && !("startArrowHead" in b) && !("endArrowHead" in b) && !("elbowed" in b) && !("strokeColor" in b)) {
                explicitId = b.id;
            } else {
                formatting = {...(b || {})};
                explicitId = normId(c) || normId(formatting.id);
            }
        } else {
            // 旧签名：addLine(x1,y1,x2,y2,opts?) / addArrow(x1,y1,x2,y2,opts?)
            legacy = true;
            const x1 = Number(a) || 0;
            const y1 = Number(b) || 0;
            const x2 = Number(c) || 0;
            const y2 = Number(d) || 0;
            formatting = {...(e || {})};
            explicitId = normId(formatting.id);
            points = [[x1, y1], [x2, y2]];
        }
        if (!points.length) points = [[0, 0], [1, 1]];
        let minX = Math.min(...points.map(p => p[0]));
        let minY = Math.min(...points.map(p => p[1]));
        let maxX = Math.max(...points.map(p => p[0]));
        let maxY = Math.max(...points.map(p => p[1]));
        if (legacy) {
            minX = points[0][0];
            minY = points[0][1];
            points = points.map(p => [p[0] - minX, p[1] - minY]);
            maxX = Math.max(...points.map(p => p[0]));
            maxY = Math.max(...points.map(p => p[1]));
        } else {
            points = points.map(p => [p[0] - minX, p[1] - minY]);
        }
        const width = Math.abs(maxX - minX);
        const height = Math.abs(maxY - minY);
        const id = explicitId || genId("script");
        const startObjectId = normId(formatting.startObjectId);
        const endObjectId = normId(formatting.endObjectId);
        const startBinding = startObjectId ? {
            elementId: startObjectId,
            mode: formatting.startBindMode === "inside" ? "inside" : "orbit",
            fixedPoint: formatting.startFixedPoint ?? null,
        } : null;
        const endBinding = endObjectId ? {
            elementId: endObjectId,
            mode: formatting.endBindMode === "inside" ? "inside" : "orbit",
            fixedPoint: formatting.endFixedPoint ?? null,
        } : null;
        const startArrowhead = formatting.startArrowHead !== undefined ? formatting.startArrowHead
            : (type === "arrow" ? (style.startArrowHead ?? null) : null);
        const endArrowhead = formatting.endArrowHead !== undefined ? formatting.endArrowHead
            : (type === "arrow" ? (style.endArrowHead ?? "arrow") : null);
        const el = normalize({
            ...styleFor(formatting),
            ...formatting,
            type,
            id,
            x: minX,
            y: minY,
            width,
            height,
            points,
            startBinding,
            endBinding,
            startArrowhead,
            endArrowhead,
            elbowed: formatting.elbowed === true,
            groupIds: formatting.groupIds || [],
        });
        const registered = normId(register(el)) || id;
        const bindTarget = (targetId: string | undefined) => {
            if (!targetId) return;
            mutateEl(targetId, target => {
                const bound = Array.isArray(target.boundElements) ? [...target.boundElements] : [];
                if (!bound.some((b: any) => b?.id === id && b?.type === "arrow")) bound.push({type: "arrow", id});
                target.boundElements = bound;
            });
        };
        bindTarget(startObjectId);
        bindTarget(endObjectId);
        return wrapId(registered);
    };

    const findArrowForLabel = (lineId: any): any => findEl(lineId);

    const addLabelToLine = (lineId: any, label: string): any => {
        const line = findEl(lineId);
        if (!line || (line.type !== "arrow" && line.type !== "line")) return undefined;
        const pts: Array<[number, number]> = Array.isArray(line.points) ? line.points : [];
        if (pts.length < 2) return undefined;
        let p0 = pts[0], p1 = pts[pts.length - 1];
        if (pts.length > 2) {
            const midIndex = Math.floor(pts.length / 2);
            p0 = pts[Math.max(0, midIndex - 1)];
            p1 = pts[midIndex];
        }
        let angle = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
        if (angle < 0) {
            if (angle < -Math.PI / 2) angle += Math.PI;
        } else if (angle > Math.PI / 2) {
            angle -= Math.PI;
        }
        const midX = line.x + (p0[0] + p1[0]) / 2;
        const midY = line.y + (p0[1] + p1[1]) / 2;
        const size = measureTextSize(label, style.fontSize || 20);
        return addTextInternal(midX - size.width / 2, midY - size.height * 0.65, label, {angle, fontSize: style.fontSize || 20, textAlign: "center"});
    };

    const getSidePoints = (side: string, el: any, padding = 10): [number, number] => {
        switch (side) {
            case "bottom":
                return [el.x + el.width / 2, el.y + el.height + padding];
            case "left":
                return [el.x - padding, el.y + el.height / 2];
            case "right":
                return [el.x + el.width + padding, el.y + el.height / 2];
            case "top":
            default:
                return [el.x + el.width / 2, el.y - padding];
        }
    };

    const edgePoint = (el: any, tx: number, ty: number, padding = 10): [number, number] => {
        const cx = el.x + el.width / 2;
        const cy = el.y + el.height / 2;
        const dx = tx - cx;
        const dy = ty - cy;
        if (!dx && !dy) return [cx, cy];
        const halfW = el.width / 2 + padding;
        const halfH = el.height / 2 + padding;
        const scaleX = dx !== 0 ? Math.abs(halfW / dx) : Infinity;
        const scaleY = dy !== 0 ? Math.abs(halfH / dy) : Infinity;
        const t = Math.min(scaleX, scaleY);
        return [cx + dx * t, cy + dy * t];
    };

    const connectionSide = (connection: any): string | null => {
        if (!connection) return null;
        if (typeof connection === "string") return connection;
        if (typeof connection === "object") return connection.side || connection.point || connection.direction || null;
        return null;
    };

    const connectObjects = (objectA: any, connectionA: any, objectB: any, connectionB: any, formatting: any = {}): any => {
        const aId = normId(objectA);
        const bId = normId(objectB);
        const elA = findEl(aId);
        const elB = findEl(bId);
        if (!elA || !elB) return undefined;
        if (["line", "arrow", "freedraw"].includes(elA.type) || ["line", "arrow", "freedraw"].includes(elB.type)) return undefined;
        const padding = formatting.padding !== undefined ? Number(formatting.padding) || 0 : 10;
        const numberOfPoints = Number(formatting.numberOfPoints) || 0;
        const sideA = connectionSide(connectionA);
        const sideB = connectionSide(connectionB);
        const aCenter: [number, number] = [elA.x + elA.width / 2, elA.y + elA.height / 2];
        const bCenter: [number, number] = [elB.x + elB.width / 2, elB.y + elB.height / 2];
        const a: [number, number] = sideA ? getSidePoints(sideA, elA, padding) : edgePoint(elA, bCenter[0], bCenter[1], padding);
        const b: [number, number] = sideB ? getSidePoints(sideB, elB, padding) : edgePoint(elB, aCenter[0], aCenter[1], padding);
        const segments = numberOfPoints + 1;
        const points: Array<[number, number]> = [];
        for (let i = 0; i <= segments; i++) {
            const t = segments === 0 ? 0 : i / segments;
            points.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
        return addLinear("arrow", points, {
            startObjectId: aId,
            endObjectId: bId,
            startArrowHead: formatting.startArrowHead,
            endArrowHead: formatting.endArrowHead,
        }, undefined, undefined);
    };

    const addBlob = (topX: number, topY: number, width: number, height: number, id?: any): any => {
        return addBox("ellipse", topX, topY, width, height, id);
    };

    const wrapText = (text: string, lineLen: number): string => {
        const limit = Math.max(1, Number(lineLen) || 40);
        return String(text ?? "").split(/\r?\n/).map(line => {
            const parts: string[] = [];
            for (let i = 0; i < line.length; i += limit) parts.push(line.slice(i, i + limit));
            return parts.join("\n");
        }).join("\n");
    };

    const refreshTextElementSize = (id?: any): number => {
        const list = id !== undefined ? [findEl(id)].filter(Boolean) : getElements().filter((e: any) => e.type === "text");
        let count = 0;
        for (const el of list) {
            if (!el || el.type !== "text") continue;
            const size = measureTextSize(el.text || "", Number(el.fontSize) || 20);
            if (!el.textAlign || el.textAlign === "center") el.x = el.x;
            el.width = size.width;
            el.height = size.height;
            count++;
        }
        return count;
    };

    const exportElements = (): any[] => {
        const wb = Array.from(workbench.values()).filter((e: any) => !e.isDeleted);
        if (workbenchMode && wb.length) return clone(wb) || [];
        return clone(sceneElements()) || [];
    };

    const exportWithSettings = async (opts: any = {}) => {
        const elements = exportElements();
        const appState = {...getAppState(), ...(opts.appState || {})};
        const files = {...(api.getFiles?.() || latestRef.current?.files || {}), ...filesDict};
        return {elements, appState, files};
    };

    const svgFromElements = async (opts: any = {}): Promise<SVGSVGElement> => {
        const ex = await exportWithSettings(opts);
        const svg = await exportToSvg({
            elements: ex.elements,
            appState: ex.appState,
            files: ex.files,
            exportPadding: opts.padding !== undefined ? Number(opts.padding) : 16,
            exportWithDarkMode: opts.theme === "dark",
        });
        return svg as unknown as SVGSVGElement;
    };

    const pngBlobFromElements = async (opts: any = {}): Promise<Blob> => {
        const ex = await exportWithSettings(opts);
        return await exportToBlob({
            elements: ex.elements,
            appState: ex.appState,
            files: ex.files,
            mimeType: "image/png",
            exportPadding: opts.padding !== undefined ? Number(opts.padding) : 16,
            quality: Number.isFinite(Number(opts.quality)) ? Number(opts.quality) : 1,
            exportWithDarkMode: opts.theme === "dark",
        });
    };

    const cloneWithFreshIds = (elements: any[]): any[] => {
        const idMap = new Map<string, string>();
        for (const el of elements) idMap.set(el.id, genId("script"));
        const groupMap = new Map<string, string>();
        return elements.map((el: any) => {
            const copy = clone(el);
            copy.id = idMap.get(el.id) || genId("script");
            if (Array.isArray(copy.groupIds)) {
                copy.groupIds = copy.groupIds.map((gid: string) => {
                    if (!groupMap.has(gid)) groupMap.set(gid, genId("group"));
                    return groupMap.get(gid);
                });
            }
            if (copy.containerId && idMap.has(copy.containerId)) copy.containerId = idMap.get(copy.containerId);
            if (Array.isArray(copy.boundElements)) {
                copy.boundElements = copy.boundElements.map((b: any) => ({...b, id: idMap.get(b.id) || b.id}));
            }
            if (copy.startBinding?.elementId && idMap.has(copy.startBinding.elementId)) copy.startBinding = {...copy.startBinding, elementId: idMap.get(copy.startBinding.elementId)};
            if (copy.endBinding?.elementId && idMap.has(copy.endBinding.elementId)) copy.endBinding = {...copy.endBinding, elementId: idMap.get(copy.endBinding.elementId)};
            copy.version = 1;
            copy.versionNonce = Math.floor(Math.random() * 1_000_000_000);
            copy.updated = Date.now();
            return copy;
        });
    };

    const parseSvgImport = (svgString: string): any[] => {
        const doc = new DOMParser().parseFromString(svgString, "image/svg+xml");
        const root = doc.documentElement;
        if (!root || root.tagName.toLowerCase() !== "svg") throw new Error("不是有效的 SVG");
        const out: any[] = [];
        const vb = (root.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
        const baseX = vb.length === 4 && Number.isFinite(vb[0]) ? vb[0] : 0;
        const baseY = vb.length === 4 && Number.isFinite(vb[1]) ? vb[1] : 0;
        const readNum = (name: string, fallback = 0) => {
            const val = parseFloat(root.getAttribute(name) || "");
            return Number.isFinite(val) ? val : fallback;
        };
        const walk = (node: Element) => {
            for (const child of Array.from(node.children)) {
                const tag = child.tagName.toLowerCase();
                const get = (n: string, d = 0) => {
                    const v = parseFloat(child.getAttribute(n) || "");
                    return Number.isFinite(v) ? v : d;
                };
                const stroke = child.getAttribute("stroke") || child.getAttribute("fill") || style.strokeColor;
                const fill = child.getAttribute("fill") || "transparent";
                if (tag === "rect") {
                    out.push(normalize({type: "rectangle", x: get("x") - baseX, y: get("y") - baseY, width: get("width"), height: get("height"), strokeColor: stroke, backgroundColor: fill}));
                } else if (tag === "circle") {
                    const r = get("r");
                    out.push(normalize({type: "ellipse", x: get("cx") - r - baseX, y: get("cy") - r - baseY, width: r * 2, height: r * 2, strokeColor: stroke, backgroundColor: fill}));
                } else if (tag === "ellipse") {
                    const rx = get("rx"), ry = get("ry");
                    out.push(normalize({type: "ellipse", x: get("cx") - rx - baseX, y: get("cy") - ry - baseY, width: rx * 2, height: ry * 2, strokeColor: stroke, backgroundColor: fill}));
                } else if (tag === "line") {
                    const x1 = get("x1") - baseX, y1 = get("y1") - baseY, x2 = get("x2") - baseX, y2 = get("y2") - baseY;
                    out.push(normalize({type: "line", x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1), points: [[x1 - Math.min(x1, x2), y1 - Math.min(y1, y2)], [x2 - Math.min(x1, x2), y2 - Math.min(y1, y2)]], strokeColor: stroke}));
                } else if (tag === "text") {
                    const content = child.textContent || "";
                    const fontSize = parseFloat(child.getAttribute("font-size") || "") || 20;
                    out.push(normalize({type: "text", x: get("x") - baseX, y: get("y") - baseY, text: content, fontSize, strokeColor: stroke}));
                } else if (tag === "g" || tag === "svg") {
                    walk(child);
                }
            }
        };
        walk(root);
        return out;
    };

    const parseMermaidDiagram = (diagram: string): any[] => {
        const lines = String(diagram || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        let direction = "TD";
        const nodeLabels = new Map<string, string>();
        const nodeOrder: string[] = [];
        const edges: Array<{from: string; to: string; dashed: boolean; arrow: boolean}> = [];
        const nodeRe = /^([A-Za-z0-9_\u4e00-\u9fa5]+)\s*(?:\["?([^"\]]*)"?\]|\(\(?([^)]*)\)\)?|\{([^}]*)\})?\s*$/;
        const registerNode = (token: string) => {
            const cleaned = token.replace(/^\|[^|]*\|\s*/, "").trim();
            const m = nodeRe.exec(cleaned);
            if (!m) return null;
            const id = m[1];
            const label = (m[2] ?? m[3] ?? m[4] ?? id).trim() || id;
            if (!nodeLabels.has(id)) { nodeOrder.push(id); nodeLabels.set(id, label); }
            return id;
        };
        for (const rawLine of lines) {
            const line = rawLine.replace(/;+$/, "").trim();
            if (/^(graph|flowchart)\b/i.test(line)) {
                const m = /\b(TD|TB|LR|RL|BT)\b/i.exec(line);
                if (m) direction = m[1].toUpperCase();
                continue;
            }
            if (/^(subgraph|end|classDef|class|style|click|linkStyle)\b/i.test(line)) continue;
            if (line.startsWith("%%")) continue;
            if (/[-=.]{2,}.+[-=.]{2,}|[-=.]{2,}/.test(line)) {
                const parts = line.split(/\s*(-->|---|==>|-\.->|-\.-|--[^-]*-->)\s*/).filter(p => p !== "");
                let last: string | null = null;
                for (let i = 0; i < parts.length; i++) {
                    const part = parts[i];
                    if (/^(-->|---|==>|-\.->|-\.-|--[^-]*-->)$/.test(part)) continue;
                    const id = registerNode(part);
                    if (!id) { last = null; continue; }
                    if (last) {
                        const op = parts[i - 1] || "-->";
                        edges.push({from: last, to: id, dashed: op.includes("."), arrow: !op.startsWith("---")});
                    }
                    last = id;
                }
            } else {
                registerNode(line);
            }
        }
        if (!nodeOrder.length) return [];
        const rank = new Map<string, number>();
        for (const id of nodeOrder) rank.set(id, 0);
        for (let pass = 0; pass < nodeOrder.length; pass++) {
            let changedRank = false;
            for (const e of edges) {
                const next = (rank.get(e.from) || 0) + 1;
                if (next > (rank.get(e.to) || 0)) { rank.set(e.to, next); changedRank = true; }
            }
            if (!changedRank) break;
        }
        const rowsByRank = new Map<number, number>();
        const pos = new Map<string, {x: number; y: number}>();
        const nodeW = 140, nodeH = 50;
        for (const id of nodeOrder) {
            const r = rank.get(id) || 0;
            const row = rowsByRank.get(r) || 0;
            rowsByRank.set(r, row + 1);
            const x = direction === "LR" ? r * 220 : row * 200;
            const y = direction === "LR" ? row * 100 : r * 110;
            pos.set(id, {x, y});
        }
        const shapeIds = new Map<string, string>();
        const outIds: string[] = [];
        for (const id of nodeOrder) {
            const p = pos.get(id)!;
            const label = nodeLabels.get(id) || id;
            const rect = normId(addBox("rectangle", p.x, p.y, nodeW, nodeH, {backgroundColor: "#e7f5ff", strokeColor: "#1971c2", roundness: {type: 3}})) || genId("node");
            const text = normId(addTextInternal(p.x + 10, p.y + nodeH / 2 - 12, label, {width: nodeW - 20, textAlign: "center", fontSize: 15, containerId: rect})) || genId("node-text");
            mutateEl(rect, el => {
                el.boundElements = [{type: "text", id: text}];
            });
            shapeIds.set(id, rect);
            outIds.push(rect, text);
        }
        for (const e of edges) {
            const a = findEl(shapeIds.get(e.from));
            const b = findEl(shapeIds.get(e.to));
            if (!a || !b) continue;
            const fromCenter: [number, number] = [a.x + a.width / 2, a.y + a.height / 2];
            const toCenter: [number, number] = [b.x + b.width / 2, b.y + b.height / 2];
            const p1 = edgePoint(a, toCenter[0], toCenter[1], 4);
            const p2 = edgePoint(b, fromCenter[0], fromCenter[1], 4);
            const arrowId = normId(addLinear("arrow", [p1, p2], {
                startObjectId: shapeIds.get(e.from),
                endObjectId: shapeIds.get(e.to),
                startArrowHead: null,
                endArrowHead: e.arrow ? "arrow" : null,
                strokeStyle: e.dashed ? "dashed" : "solid",
                strokeColor: "#495057",
            }, undefined, undefined)) || genId("edge");
            outIds.push(arrowId);
        }
        return outIds;
    };

    const ea: any = {
        style,
        canvas: {theme: "light", viewBackgroundColor: "#ffffff", gridSize: 20},
        colorPalette: {},
        sidepanelTab: null,
        elementsDict: workbench,
        get elementsDictRef() { return workbench; },
        getStyle: () => ({...style}),
        setStyle: (patch: any) => Object.assign(style, patch || {}),
        setFillStyle: (val: number) => {
            const value = val === 0 ? "hachure" : val === 1 ? "cross-hatch" : "solid";
            style.fillStyle = value;
            return value;
        },
        setStrokeStyle: (val: number) => {
            const value = val === 0 ? "solid" : val === 1 ? "dashed" : "dotted";
            style.strokeStyle = value;
            return value;
        },
        setStrokeSharpness: (val: number) => {
            if (val === 0) { style.roundness = {type: 2}; return "round"; }
            style.roundness = null;
            return "sharp";
        },
        setFontFamily: (val: number) => {
            style.fontFamily = val;
            return val === 2 ? "Virgil" : val === 3 ? "Cascadia" : "Helvetica";
        },
        setTheme: (val: number) => {
            ea.canvas.theme = val === 0 ? "light" : "dark";
            return ea.canvas.theme;
        },
        getElements,
        getSceneElements: getElements,
        getViewElements: () => clone(sceneElements()) || [],
        getElement: (id: any) => {
            const key = normId(id);
            if (!key) return undefined;
            if (workbenchMode && workbench.has(key)) return workbench.get(key);
            return (clone(sceneElements()) || []).find((e: any) => e.id === key);
        },
        getSelectedElements: () => {
            const selected = getAppState()?.selectedElementIds || {};
            return (clone(sceneElements()) || []).filter((el: any) => selected[el.id]);
        },
        getViewSelectedElements: () => {
            const selected = getAppState()?.selectedElementIds || {};
            return (clone(sceneElements()) || []).filter((el: any) => selected[el.id]);
        },
        getViewSelectedElement: () => ea.getViewSelectedElements()[0] || null,
        getSelectedElement: () => ea.getSelectedElements()[0] || null,
        getElementsByType: (type: string) => getElements().filter((el: any) => el.type === type),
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
        getAISettings: () => (hostAiSettings ? clone(hostAiSettings) : null),
        postAI: async (request: any) => await askHostAi("postAI", request || {}),
        postOpenAI: async (request: any) => await askHostAi("postOpenAI", request || {}),
        generateAIText: async (request: any) => recordExAiText(await askHostAi("generateAIText", request || {})),
        analyzeAIImage: async (request: any) => recordExAiText(await askHostAi("analyzeAIImage", request || {})),
        generateAIImage: async (request: any) => recordExAiImage(await askHostAi("generateAIImage", request || {}), request),
        transformAIImage: async (request: any) => recordExAiImage(await askHostAi("transformAIImage", request || {}), request),
        maskEditAIImage: async (request: any) => recordExAiImage(await askHostAi("maskEditAIImage", request || {}), request),
        createAIChatSession: (initialRequest: any = {}) => {
            const messages: any[] = [];
            return {
                getMessages: () => messages.map(clone),
                reset: () => {
                    messages.length = 0;
                },
                send: async (message: any, requestOverrides: any = {}) => {
                    const nextMessage = typeof message === "string"
                        ? {role: "user", content: message}
                        : Array.isArray(message)
                            ? {role: "user", content: message}
                            : (message || {role: "user", content: ""});
                    messages.push(clone(nextMessage));
                    const result = await ea.generateAIText({
                        ...(initialRequest || {}),
                        ...(requestOverrides || {}),
                        messages: messages.map(clone),
                    });
                    if (typeof result?.content === "string" && result.content.trim()) {
                        messages.push({role: "assistant", content: result.content});
                    }
                    return result;
                },
            };
        },
        getAIUsage: () => exAiUsageSnapshot(),
        resetAIUsage: () => exResetAiUsage(),
        showAIUsageModal: () => {
            try {
                if (typeof window !== "undefined" && window.parent && window.parent !== window) {
                    window.parent.postMessage({type: "ai-usage-modal", usage: exAiUsageSnapshot()}, "*");
                }
            } catch { /* ignore */ }
        },
        formatAIUsageLabel: (usage?: any) => exFormatAiUsageLabel(usage),
        getScriptSettings: () => {
            try { return JSON.parse(localStorage.getItem("syfe-ex-script-settings-v1") || "{}"); } catch { return {}; }
        },
        setScriptSettings: (settings: any) => {
            try { localStorage.setItem("syfe-ex-script-settings-v1", JSON.stringify(settings || {})); } catch { /* ignore */ }
        },
        getElementById: (id: any) => ea.getElement(id) || null,
        getAppState: () => clone(getAppState()) || {},
        setAppState: (patch: any) => {
            const appState = {...(getAppState() || {}), ...(patch || {})};
            api.updateScene?.({appState});
            return appState;
        },
        getFiles: () => ({...clone(api.getFiles?.() ?? latestRef.current?.files ?? {}), ...clone(filesDict)}),
        setElements: (elements: any[]) => {
            const list = (Array.isArray(elements) ? elements : []).map((el: any) => normalize(el));
            if (workbenchMode) {
                workbench.clear();
                for (const el of list) workbench.set(el.id, el);
            } else {
                commitScene(list);
            }
            return list.map((el: any) => el.id);
        },
        clear: () => {
            if (workbenchMode) {
                workbench.clear();
                lastCommittedSnapshot = "";
                filesDict = {};
                return;
            }
            workbench.clear();
            lastCommittedSnapshot = "";
            commitScene([]);
        },
        reset: () => {
            workbenchMode = true;
            workbench.clear();
            lastCommittedSnapshot = "";
            filesDict = {};
            style = defaultStyle();
            ea.style = style;
            ea.sidepanelTab = null;
            return true;
        },
        addElements: (input: any) => {
            const rawList = Array.isArray(input) ? input : [input];
            const ids: string[] = [];
            for (const raw of rawList) {
                if (!raw) continue;
                const el = normalize(raw);
                register(el);
                ids.push(el.id);
            }
            return ids;
        },
        addText: addTextInternal,
        addRect: (topX: number, topY: number, width: number, height: number, arg?: any) => addBox("rectangle", topX, topY, width, height, arg),
        addEllipse: (topX: number, topY: number, width: number, height: number, arg?: any) => addBox("ellipse", topX, topY, width, height, arg),
        addDiamond: (topX: number, topY: number, width: number, height: number, arg?: any) => addBox("diamond", topX, topY, width, height, arg),
        addBlob: (topX: number, topY: number, width: number, height: number, id?: any) => addBlob(topX, topY, width, height, id),
        addBlurStroke: (topX: number, topY: number, width: number, height: number, id?: any) => addBox("ellipse", topX, topY, width, height, {id: normId(id), backgroundColor: "transparent", strokeStyle: "dotted"}),
        addLine: (a: any, b?: any, c?: any, d?: any, e?: any) => addLinear("line", a, b, c, d, e),
        addArrow: (a: any, b?: any, c?: any, d?: any, e?: any) => addLinear("arrow", a, b, c, d, e),
        addFrame: (x: number, y: number, w: number, h: number, name = "Frame", arg?: any) => addBox("frame", x, y, w, h, {name: String(name), ...(arg && typeof arg === "object" ? arg : {})}),
        addStickyNote: (topX: number, topY: number, text: string, formatting: any = {}, id?: any) => {
            const width = Number(formatting?.width) || 240;
            const height = Number(formatting?.height) || 160;
            const noteId = normId(id) || normId(formatting?.id) || genId("sticky");
            const box = addBox("rectangle", topX, topY, width, height, {
                id: noteId,
                backgroundColor: "#ffec99",
                strokeColor: "#f08c00",
                roundness: {type: 3},
            });
            const fontSize = Number(formatting?.fontSize) || 16;
            addTextInternal(topX + 14, topY + 14, String(text ?? ""), {
                width: width - 28,
                height: height - 28,
                fontSize,
                textAlign: formatting?.textAlign || "left",
                textVerticalAlign: formatting?.textVerticalAlign || "top",
                pageId: undefined,
                containerId: normId(box),
            });
            return box;
        },
        addIFrame: (topX: number, topY: number, width: number, height: number, url?: string, _file?: any, _html?: string) => {
            return addBox("embeddable", topX, topY, width, height, {link: url || ""});
        },
        addEmbeddable: (topX: number, topY: number, width: number, height: number, url?: string) => {
            return addBox("embeddable", topX, topY, width, height, {link: typeof url === "string" ? url : ""});
        },
        addImage: async (topXOrOpts: any, topY: number, image: any, scale = true) => {
            let x = typeof topXOrOpts === "number" ? topXOrOpts : Number(topXOrOpts?.x) || 0;
            let y = typeof topXOrOpts === "number" ? Number(topY) || 0 : Number(topXOrOpts?.y) || 0;
            const source = typeof image === "string" ? image : "";
            if (!source) {
                logs.push("[warn] addImage: 当前只能读取 data URL 或 HTTP 图片地址");
                return undefined;
            }
            try {
                let dataURL = source;
                if (!source.startsWith("data:")) {
                    const res = await fetch(source);
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    dataURL = await fileToDataURL(await res.blob());
                }
                const img = await new Promise<HTMLImageElement>((resolve, reject) => {
                    const im = new Image();
                    im.onload = () => resolve(im);
                    im.onerror = () => reject(new Error("图片加载失败"));
                    im.src = dataURL;
                });
                const fileId = genId("img");
                const mime = /^data:([^;,]+)/.exec(dataURL)?.[1] || "image/png";
                filesDict[fileId] = {id: fileId, mimeType: mime, dataURL, created: Date.now()};
                try {
                    const binary = atob(dataURL.split(",")[1] || "");
                    const bytes = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                    await api.addFiles?.([{
                        id: fileId,
                        mimeType: mime,
                        dataURL,
                        created: Date.now(),
                        lastRetrieved: Date.now(),
                        version: 1,
                    }]);
                    void bytes;
                } catch { /* ignore: filesDict 仍会随场景保存 */ }
                let w = img.naturalWidth || 200;
                let h = img.naturalHeight || 200;
                if (scale) {
                    const maxSide = 400;
                    const factor = Math.min(1, maxSide / Math.max(w, h));
                    w *= factor; h *= factor;
                }
                return addBox("image", x, y, w, h, {fileId, scale: [1, 1], status: "saved"});
            } catch (e) {
                logs.push(`[warn] addImage 失败：${String((e as Error)?.message || e)}`);
                return undefined;
            }
        },
        addLaTex: async (topX: number, topY: number, tex: string, scaleX = 1, scaleY = 1) => {
            try {
                const rendered = await ea.tex2dataURL(String(tex ?? ""), 4);
                if (rendered && rendered.dataURL) {
                    const fileId = rendered.fileId || genId("tex");
                    filesDict[fileId] = {id: fileId, mimeType: rendered.mimeType || "image/svg+xml", dataURL: rendered.dataURL, created: rendered.created || Date.now()};
                    try {
                        await api.addFiles?.([{id: fileId, mimeType: rendered.mimeType || "image/svg+xml", dataURL: rendered.dataURL, created: rendered.created || Date.now(), lastRetrieved: Date.now(), version: 1}]);
                    } catch { /* filesDict 仍随场景保存 */ }
                    const w = Math.max(8, (rendered.size?.width || 120) * (Number(scaleX) || 1));
                    const h = Math.max(8, (rendered.size?.height || 40) * (Number(scaleY) || 1));
                    return addBox("image", topX, topY, w, h, {fileId, scale: [1, 1], status: "saved"});
                }
            } catch { /* 回退文本 */ }
            logs.push("[warn] addLaTex：公式渲染失败，已按公式文本插入");
            return addTextInternal(topX, topY, `$$${tex}$$`, {fontSize: 20 * (Number(scaleX) || 1)});
        },
        addMermaid: async (diagram: string, groupElements = true) => {
            const ids = parseMermaidDiagram(diagram);
            if (!ids.length) {
                logs.push("[warn] addMermaid: 未解析到流程图节点，已按文本插入");
                return normId(addTextInternal(0, 0, String(diagram || ""), {fontSize: 14}));
            }
            if (!groupElements) return ids[0];
            const gid = ea.addToGroup(ids);
            void gid;
            return ids;
        },
        addLucideIcon: (options: any) => {
            const icon = String(options?.icon || "icon").replace(/^lucide-/, "");
            const size = Number(options?.size) || 96;
            const x = Number(options?.x) || 0;
            const y = Number(options?.y) || 0;
            const groupId = genId("group");
            logs.push(`[warn] addLucideIcon：离线环境无 Obsidian Lucide 图标库，已生成占位图标（${icon}）`);
            const shape = addBox("ellipse", x, y, size, size, {
                strokeColor: options?.strokeColor || style.strokeColor,
                roughness: options?.roughness ?? style.roughness,
                opacity: options?.opacity ?? style.opacity,
            });
            const shapeId = normId(shape);
            const label = addTextInternal(x + size * 0.2, y + size * 0.36, icon.slice(0, 2), {fontSize: size * 0.25, textAlign: "center"});
            const labelId = normId(label);
            const iconGroup = genId("group");
            mutateEl(shapeId, el => { el.groupIds = [...(el.groupIds || []), iconGroup]; });
            mutateEl(labelId, el => { el.groupIds = [...(el.groupIds || []), iconGroup]; });
            return {
                icon: `lucide-${icon}`,
                groupId: iconGroup,
                elementIds: [shapeId, labelId],
                warnings: ["placeholder"],
                viewport: {x, y, width: size, height: size},
            };
        },
        addToGroup: (objectIds: any[]) => {
            const gid = genId("group");
            for (const raw of objectIds || []) {
                mutateEl(raw, el => {
                    el.groupIds = [...(Array.isArray(el.groupIds) ? el.groupIds : []), gid];
                });
            }
            return gid;
        },
        addElementsToFrame: (frameId: any, elementIDs: any[]) => {
            const key = normId(frameId);
            if (!key) return;
            for (const raw of elementIDs || []) {
                mutateEl(raw, el => { el.frameId = key; });
            }
        },
        getElementsInFrame: (frameElement: any, elements: any[] = getElements(), shouldIncludeFrame = false) => {
            if (!frameElement || frameElement.type !== "frame") return [];
            return (elements || []).filter((el: any) => el.frameId === frameElement.id || (shouldIncludeFrame && el.id === frameElement.id));
        },
        getBoundingBox: (elements: any[] = []) => {
            const list = (elements && elements.length ? elements : getElements()).filter(Boolean);
            if (!list.length) return {topX: 0, topY: 0, width: 0, height: 0};
            const minX = Math.min(...list.map((e: any) => Number(e.x) || 0));
            const minY = Math.min(...list.map((e: any) => Number(e.y) || 0));
            const maxX = Math.max(...list.map((e: any) => (Number(e.x) || 0) + (Number(e.width) || 0)));
            const maxY = Math.max(...list.map((e: any) => (Number(e.y) || 0) + (Number(e.height) || 0)));
            return {topX: minX, topY: minY, width: maxX - minX, height: maxY - minY};
        },
        getLargestElement: (elements: any[]) => {
            if (!elements || !elements.length) return null;
            return elements.reduce((largest: any, el: any) => {
                const area = (Number(el?.width) || 0) * (Number(el?.height) || 0);
                const best = (Number(largest?.width) || 0) * (Number(largest?.height) || 0);
                return area > best ? el : largest;
            }, elements[0]);
        },
        getCommonGroupForElements: (elements: any[]) => {
            if (!elements || !elements.length) return null;
            const common = elements.map((el: any) => Array.isArray(el?.groupIds) ? el.groupIds : [])
                .reduce((prev: string[], cur: string[]) => prev.filter((v: string) => cur.includes(v)));
            return common.length ? common[0] : null;
        },
        generateElementId: () => genId("el"),
        cloneElement: (element: any) => {
            const copy = clone(element);
            copy.id = genId("el");
            copy.version = 1;
            copy.versionNonce = Math.floor(Math.random() * 1_000_000_000);
            copy.updated = Date.now();
            return copy;
        },
        cloneElements: (elementsOrClipboard: any) => {
            let source: any = elementsOrClipboard;
            if (typeof source === "string") {
                try {
                    const parsed = JSON.parse(source);
                    source = Array.isArray(parsed) ? parsed : parsed?.elements || [];
                } catch {
                    source = [];
                }
            }
            if (!Array.isArray(source)) return [];
            return cloneWithFreshIds(source);
        },
        copyViewElementsToEAforEditing: (elements: any[], copyImages = false) => {
            workbenchMode = true;
            for (const el of elements || []) {
                if (!el) continue;
                const copy = clone(el);
                workbench.set(copy.id || genId("el"), copy);
            }
            if (copyImages) {
                const sceneFiles = api.getFiles?.() || latestRef.current?.files || {};
                filesDict = {...filesDict, ...clone(sceneFiles)};
            }
        },
        addElementsToView: async (repositionToCursor = false, _save = true, newElementsOnTop = false, _shouldRestoreElements = false) => {
            const pending = Array.from(workbench.values()).filter((e: any) => !e.isDeleted);
            if (!pending.length) return false;
            if (repositionToCursor) {
                const bb = ea.getBoundingBox(pending);
                const appState = getAppState();
                const zoom = appState?.zoom?.value || appState?.zoom || 1;
                const width = appState?.width || window.innerWidth || 1000;
                const height = appState?.height || window.innerHeight || 700;
                const scrollX = appState?.scrollX || 0;
                const scrollY = appState?.scrollY || 0;
                const centerX = width / 2 / zoom - scrollX;
                const centerY = height / 2 / zoom - scrollY;
                const dx = centerX - (bb.topX + bb.width / 2);
                const dy = centerY - (bb.topY + bb.height / 2);
                for (const el of pending) {
                    el.x = (Number(el.x) || 0) + dx;
                    el.y = (Number(el.y) || 0) + dy;
                }
            }
            const next = clone(sceneElements()) || [];
            for (const el of pending) {
                const copy = clone(el);
                const idx = next.findIndex((e: any) => e.id === copy.id);
                if (idx >= 0) next[idx] = copy;
                else if (newElementsOnTop) next.push(copy);
                else next.push(copy);
            }
            commitScene(next);
            // 上游 EA 的 getElements() 读取的是工作台(elementsDict)，commit 后不会自动清空；
            // 保留工作台内容以兼容“提交后再读/改元素再提交”的脚本，脚本结束时用快照判断是否有未提交修改。
            lastCommittedSnapshot = workbenchSnapshot();
            return true;
        },
        connectObjects,
        connectObjectWithViewSelectedElement: (objectA: any, connectionA: any, connectionB: any, formatting: any = {}) => {
            const selected = ea.getViewSelectedElement();
            if (!selected) return undefined;
            return connectObjects(objectA, connectionA, selected.id, connectionB, formatting);
        },
        addLabelToLine,
        duplicateElements: (ids?: string | string[], dx = 20, dy = 20) => {
            const all = getElements();
            const list = ids === undefined
                ? all
                : all.filter((el: any) => {
                    const set = new Set((Array.isArray(ids) ? ids : [ids]).map(normId));
                    return set.has(el.id);
                });
            const copies = list.map((el: any) => ({
                ...clone(el),
                id: genId("script"),
                x: (Number(el.x) || 0) + (Number(dx) || 0),
                y: (Number(el.y) || 0) + (Number(dy) || 0),
                version: 1,
                versionNonce: Math.floor(Math.random() * 1_000_000_000),
                updated: Date.now(),
            }));
            for (const copy of copies) register(copy);
            return copies.map((el: any) => el.id);
        },
        moveElements: (ids: any, dx: number, dy: number) => {
            return operateList(ids, arr => {
                for (const el of arr) {
                    el.x = (Number(el.x) || 0) + (Number(dx) || 0);
                    el.y = (Number(el.y) || 0) + (Number(dy) || 0);
                    bumpEl(el);
                }
            });
        },
        moveElementsTo: (ids: any, x: number, y: number) => {
            return operateList(ids, arr => {
                for (const el of arr) {
                    el.x = Number(x) || 0;
                    el.y = Number(y) || 0;
                    bumpEl(el);
                }
            });
        },
        updateElement: (id: any, patch: any) => {
            return mutateEl(id, el => {
                Object.assign(el, patch || {});
                bumpEl(el);
            });
        },
        updateElements: (target: any, patch?: any) => {
            if (Array.isArray(target) && patch === undefined) {
                // 兼容上游风格：直接传入修改后的元素数组覆盖缓冲区/场景
                const list = target.map((el: any) => normalize(el));
                if (workbenchMode) {
                    for (const el of list) workbench.set(el.id, el);
                } else {
                    commitScene(list);
                }
                return list.length;
            }
            return operateList(target, arr => {
                for (const el of arr) {
                    if (typeof target === "function" && !target(el)) continue;
                    Object.assign(el, typeof patch === "function" ? patch(el) : (patch || {}));
                    bumpEl(el);
                }
            });
        },
        deleteElements: (ids: any) => {
            const set = new Set((Array.isArray(ids) ? ids : [ids]).map(normId));
            if (workbenchMode) {
                let count = 0;
                for (const id of set) if (workbench.delete(id!)) count++;
                return count;
            }
            const list = (clone(sceneElements()) || []).filter((el: any) => !set.has(el.id));
            commitScene(list);
            return set.size;
        },
        deleteSelected: () => {
            const ids = ea.getSelectedElements().map((el: any) => el.id);
            if (!ids.length) return 0;
            return ea.deleteElements(ids);
        },
        select: (ids: any) => {
            const arr = (Array.isArray(ids) ? ids : [ids]).map(normId).filter(Boolean);
            const selectedElementIds: Record<string, boolean> = {};
            for (const id of arr) selectedElementIds[id!] = true;
            const appState = {...(getAppState() || {}), selectedElementIds};
            api.updateScene?.({appState});
            return arr.length;
        },
        selectAll: () => ea.select(getElements().map((el: any) => el.id)),
        selectElementsInView: (elements: any[]) => {
            if (!elements || !elements.length) return;
            const ids = elements.map((el: any) => typeof el === "string" ? el : el?.id).filter(Boolean);
            ea.select(ids);
        },
        clearSelection: () => {
            const appState = {...(getAppState() || {}), selectedElementIds: {}};
            api.updateScene?.({appState});
            return 0;
        },
        groupElements: (ids: any) => {
            const gid = genId("group");
            const count = operateList(ids, arr => {
                for (const el of arr) {
                    el.groupIds = [...(Array.isArray(el.groupIds) ? el.groupIds : []), gid];
                    bumpEl(el);
                }
            });
            return count ? gid : "";
        },
        ungroupElements: (ids?: any) => {
            const target = ids === undefined ? ea.getSelectedElements().map((el: any) => el.id) : ids;
            return operateList(target, arr => {
                for (const el of arr) {
                    if (Array.isArray(el.groupIds) && el.groupIds.length) {
                        el.groupIds = el.groupIds.slice(0, -1);
                        bumpEl(el);
                    }
                }
            });
        },
        alignElements: (ids: any, mode = "left") => {
            return operateList(ids, arr => {
                if (!arr.length) return;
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
                    bumpEl(el);
                }
            });
        },
        distributeElements: (ids: any, axis = "horizontal") => {
            return operateList(ids, arr => {
                if (arr.length < 3) return;
                if (axis === "vertical") {
                    arr.sort((a: any, b: any) => (Number(a.y) || 0) - (Number(b.y) || 0));
                    const start = Number(arr[0].y) || 0;
                    const end = (Number(arr[arr.length - 1].y) || 0) + (Number(arr[arr.length - 1].height) || 0);
                    const total = arr.reduce((s: number, el: any) => s + (Number(el.height) || 0), 0);
                    const gap = (end - start - total) / (arr.length - 1);
                    let cursor = start;
                    for (const el of arr) { el.y = cursor; cursor += (Number(el.height) || 0) + gap; bumpEl(el); }
                } else {
                    arr.sort((a: any, b: any) => (Number(a.x) || 0) - (Number(b.x) || 0));
                    const start = Number(arr[0].x) || 0;
                    const end = (Number(arr[arr.length - 1].x) || 0) + (Number(arr[arr.length - 1].width) || 0);
                    const total = arr.reduce((s: number, el: any) => s + (Number(el.width) || 0), 0);
                    const gap = (end - start - total) / (arr.length - 1);
                    let cursor = start;
                    for (const el of arr) { el.x = cursor; cursor += (Number(el.width) || 0) + gap; bumpEl(el); }
                }
            });
        },
        deleteViewElements: (elements: any[]) => {
            const set = new Set((elements || []).map((el: any) => typeof el === "string" ? el : el?.id).filter(Boolean));
            if (!set.size) return false;
            const list = (clone(sceneElements()) || []).filter((el: any) => !set.has(el.id));
            commitScene(list);
            return true;
        },
        moveViewElementToZIndex: (elementId: any, newZIndex: number) => {
            const key = normId(elementId);
            const list = clone(sceneElements()) || [];
            const idx = list.findIndex((el: any) => el.id === key);
            if (idx < 0) return;
            const [el] = list.splice(idx, 1);
            const target = Math.max(0, Math.min(list.length, Math.floor(Number(newZIndex) || 0)));
            list.splice(target, 0, el);
            commitScene(list);
        },
        viewUpdateScene: (scene: any = {}, _restore = false) => {
            const patch: any = {};
            if (scene.elements) {
                const list = scene.elements.map((el: any) => normalize(el));
                if (workbenchMode) {
                    workbench.clear();
                    for (const el of list) workbench.set(el.id, el);
                } else {
                    patch.elements = list;
                    latestRef.current = {...(latestRef.current || {}), elements: list};
                    changed = true;
                }
            }
            if (scene.appState) patch.appState = {...(getAppState() || {}), ...scene.appState};
            if (scene.files) {
                filesDict = {...filesDict, ...clone(scene.files)};
                patch.files = {...(api.getFiles?.() || latestRef.current?.files || {}), ...filesDict};
            }
            if (Object.keys(patch).length) api.updateScene?.(patch);
        },
        viewZoomToFit: () => {
            try { api.scrollToContent?.(api.getSceneElements?.() || [], {fitToContent: true}); } catch { /* ignore */ }
        },
        viewZoomToElements: (selectElements: boolean, elements: any[], margin = 0.05) => {
            const list = (elements || []).length ? elements : (clone(sceneElements()) || []);
            try { api.scrollToContent?.(list, {fitToContent: true}); } catch { /* ignore */ }
            if (selectElements) {
                const index = (clone(sceneElements()) || []).map((el: any) => el.id);
                const ids = list.map((el: any) => el.id).filter((id: string) => index.includes(id));
                if (ids.length) ea.select(ids);
            }
        },
        viewToggleFullScreen: (forceViewMode = false) => {
            if (forceViewMode) {
                const appState = getAppState() || {};
                api.updateScene?.({appState: {...appState, viewModeEnabled: !appState.viewModeEnabled}});
                return;
            }
            try {
                if (document.fullscreenElement) void document.exitFullscreen?.();
                else void document.documentElement.requestFullscreen?.();
            } catch { /* ignore */ }
        },
        setViewModeEnabled: (enabled: boolean) => {
            api.updateScene?.({appState: {...(getAppState() || {}), viewModeEnabled: !!enabled}});
        },
        scrollToFit: () => ea.viewZoomToFit(),
        zoomToFit: () => ea.viewZoomToFit(),
        getExportSettings: (withBackground: boolean, withTheme: boolean, isMask = false) => ({withBackground, withTheme, isMask}),
        createSVG: async (templatePath?: any, embedFont?: any, exportSettings?: any, loader?: any, theme?: any, padding?: any) => {
            return await svgFromElements({theme, padding, exportSettings});
        },
        createViewSVG: async (options: any = {}) => {
            return await svgFromElements({theme: options.theme || ea.canvas.theme, padding: options.padding});
        },
        createPNG: async (templatePath?: any, scale = 1, exportSettings?: any, loader?: any, theme?: any, padding?: any) => {
            return await pngBlobFromElements({theme, padding, quality: Number(scale) || 1});
        },
        createViewPNG: async (options: any = {}) => {
            return await pngBlobFromElements({theme: options.theme || ea.canvas.theme, padding: options.padding, quality: Number(options.scale) || 1});
        },
        createPNGBase64: async (templatePath?: any, scale = 1, exportSettings?: any, loader?: any, theme?: any, padding?: any) => {
            const blob = await pngBlobFromElements({theme, padding, quality: Number(scale) || 1});
            return await fileToDataURL(blob);
        },
        exportSVG: async () => {
            const svg = await svgFromElements({});
            return new XMLSerializer().serializeToString(svg);
        },
        exportPNG: async (opts: any = {}) => {
            const blob = await pngBlobFromElements({padding: opts.padding, quality: opts.quality});
            return await fileToDataURL(blob);
        },
        importSVG: (svgString: string) => {
            try {
                const elements = parseSvgImport(svgString);
                if (!elements.length) {
                    logs.push("[warn] importSVG: 未发现可转换的简单图形（支持 rect/circle/ellipse/line/text）");
                    return false;
                }
                workbenchMode = true;
                for (const el of elements) workbench.set(el.id, el);
                return true;
            } catch (e) {
                logs.push(`[warn] importSVG 失败：${String((e as Error)?.message || e)}`);
                return false;
            }
        },
        measureText: (text: string) => measureTextSize(text, Number(style.fontSize) || 20),
        wrapText,
        refreshTextElementSize,
        toClipboard: async () => {
            const payload = JSON.stringify({type: "excalidraw/clipboard", elements: getElements(), files: filesDict});
            try {
                await navigator.clipboard.writeText(payload);
                return true;
            } catch {
                logs.push("[warn] toClipboard: 剪贴板不可用");
                return false;
            }
        },
        getSceneFromFile: async () => {
            logs.push("[warn] getSceneFromFile: 脚本运行在画布 iframe 内，无法直接访问本地库文件");
            return null;
        },
        isExcalidrawView: (view: any) => !!view,
        clearCanvasSelection: () => ea.clearSelection(),

        // ===== 0.6.174：补齐上游 ExcalidrawAutomate 其余公共 API（脚本生态） =====
        getAPI: (_view?: any) => ea,
        getViewCenterPosition: () => {
            const st = getAppState() || {};
            const zoom = Number(st.zoom?.value) || 1;
            return {x: -(Number(st.scrollX) || 0) + (Number(st.width) || 0) / 2 / zoom, y: -(Number(st.scrollY) || 0) + (Number(st.height) || 0) / 2 / zoom};
        },
        getViewLastPointerPosition: () => clone(lastPointerPos),
        getViewColorPalette: () => (ea.colorPalette || {}),
        getBoundTextElement: (element: any) => {
            const id = normId(element?.id ?? element);
            if (!id) return null;
            const pool = [...getElements(), ...(clone(sceneElements()) || [])];
            return pool.find((el: any) => el?.type === "text" && String(el.containerId || "") === id) || null;
        },
        getElementsInTheSameGroupWithElement: (element: any, elements?: any[], includeFrameElements = false) => {
            const target = element && typeof element === "object" ? element : ea.getElement(element);
            const gids = new Set<string>(Array.isArray(target?.groupIds) ? target.groupIds : []);
            const list = Array.isArray(elements) ? elements : getElements();
            if (!gids.size) return [];
            return list.filter((el: any) => {
                if (!includeFrameElements && el?.type === "frame") return false;
                return (Array.isArray(el?.groupIds) ? el.groupIds : []).some((g: string) => gids.has(g));
            });
        },
        getElementsInArea: (area: any, options: any = {}) => {
            const margin = Number(options?.margin) || 0;
            const ax = Number(area?.x) || 0, ay = Number(area?.y) || 0;
            const aw = Number(area?.width) || 0, ah = Number(area?.height) || 0;
            return (clone(sceneElements()) || []).filter((el: any) => {
                const x = Number(el.x) || 0, y = Number(el.y) || 0, w = Number(el.width) || 0, h = Number(el.height) || 0;
                return x + w >= ax - margin && x <= ax + aw + margin && y + h >= ay - margin && y <= ay + ah + margin;
            });
        },
        getElementsIntersectionArea: (elementsA: any[], elementsB?: any[]) => {
            const listA = Array.isArray(elementsA) ? elementsA : [];
            const listB = Array.isArray(elementsB) ? elementsB : (clone(sceneElements()) || []);
            const rect = (el: any) => {
                const x = Number(el?.x) || 0, y = Number(el?.y) || 0;
                return {x1: x, y1: y, x2: x + (Number(el?.width) || 0), y2: y + (Number(el?.height) || 0)};
            };
            const out: any[] = [];
            for (const a of listA) {
                const ra = rect(a);
                for (const b of listB) {
                    if (a === b || (a?.id && a.id === b?.id)) continue;
                    const rb = rect(b);
                    if (ra.x1 <= rb.x2 && ra.x2 >= rb.x1 && ra.y1 <= rb.y2 && ra.y2 >= rb.y1) {
                        if (!out.includes(b)) out.push(b);
                    }
                }
            }
            return out;
        },
        getOriginalImageSize: async (source: any) => {
            const src = typeof source === "string" ? source : String(source?.dataURL || source?.url || "");
            if (!src) return {width: 0, height: 0};
            return await new Promise<{width: number; height: number}>((resolve) => {
                const im = new Image();
                im.onload = () => resolve({width: im.naturalWidth || 0, height: im.naturalHeight || 0});
                im.onerror = () => resolve({width: 0, height: 0});
                im.src = src;
            });
        },
        convertStringToDataURL: (str: string, mime = "text/plain") => `data:${mime};charset=utf-8,${encodeURIComponent(String(str ?? ""))}`,
        addAppendUpdateCustomData: (element: any, customData: any) => {
            const id = normId(element?.id ?? element);
            const list = getElements();
            const target = list.find((el: any) => el.id === id) || (clone(sceneElements()) || []).find((el: any) => el.id === id);
            if (!target) return null;
            if (!id) return null;
            target.customData = {...(target.customData || {}), ...(customData || {})};
            if (workbenchMode && workbench.has(id)) workbench.set(id, target);
            else {
                const scene = clone(sceneElements()) || [];
                const idx = scene.findIndex((el: any) => el.id === id);
                if (idx >= 0) { scene[idx] = target; commitScene(scene); }
            }
            return target;
        },
        parseText: async (text: string) => {
            let s = String(text ?? "");
            s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/\[\[([^\]]+)\]\]/g, "$1");
            s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "$1").replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
            s = s.replace(/[*_`~]+/g, "").replace(/^#+\s*/gm, "").replace(/^\s*[-*+]\s+/gm, "");
            return s.trim();
        },
        setView: (scene: any = {}, restore = false) => ea.viewUpdateScene(scene, restore),
        toggleViewMode: async () => {
            const st = getAppState() || {};
            api.updateScene?.({appState: {...st, viewModeEnabled: !st.viewModeEnabled}});
            return null;
        },
        clearViewDirty: () => ({clearDirty: () => undefined}),
        registerThisAsViewEA: () => true,
        deregisterThisAsViewEA: () => true,
        registerViewLinkClickHook: (_hook: any) => () => undefined,
        registerCleanup: (cleanup: () => void) => {
            if (typeof cleanup !== "function") return () => undefined;
            cleanups.push(cleanup);
            return () => {
                const idx = cleanups.indexOf(cleanup);
                if (idx >= 0) cleanups.splice(idx, 1);
            };
        },
        registerAutostart: async (message?: string) => {
            try {
                const list = JSON.parse(localStorage.getItem("syfe-ex-autostart-requests-v1") || "[]");
                if (!list.some((x: any) => x && x.message === (message || ""))) {
                    list.push({message: message || "", at: Date.now()});
                    localStorage.setItem("syfe-ex-autostart-requests-v1", JSON.stringify(list.slice(-50)));
                }
            } catch { /* ignore */ }
            logs.push(`[autostart] 脚本请求自动运行${message ? `：${message}` : ""}（可在脚本控制台把保存的脚本设为「打开绘图时自动运行」）`);
            return "pending" as const;
        },
        registerElementActionProvider: (getActions: any) => {
            if (typeof getActions !== "function") return null;
            const win: any = window as any;
            const list: any[] = Array.isArray(win.__syfeExElementActions) ? win.__syfeExElementActions : [];
            const entry = {getActions};
            list.push(entry);
            win.__syfeExElementActions = list;
            logs.push("[info] registerElementActionProvider：已登记元素操作（当前画布右键菜单尚未挂接，将在后续版本生效）");
            return () => {
                const idx = list.indexOf(entry);
                if (idx >= 0) list.splice(idx, 1);
            };
        },
        setScriptSettingValue: (key: string, value: any) => {
            const settings = ea.getScriptSettings();
            settings[key] = value;
            ea.setScriptSettings(settings);
        },
        getScriptSettingValue: (key: string, defaultValue: any) => {
            const settings = ea.getScriptSettings();
            return settings && key in settings ? settings[key] : defaultValue;
        },
        saveScriptSettings: async () => true,
        getListOfTemplateFiles: () => null,
        getDrawingFilePath: (filename: string, foldername = "") => {
            const fn = String(filename || "").trim();
            if (!fn || /[\\/]/.test(fn)) throw new Error("Drawing filename must be a non-empty filename stem");
            const ext = /\.(excalidraw\.md|excalidraw)$/i.test(fn) ? "" : ".excalidraw.md";
            const cleanFolder = String(foldername || "").replace(/^\/+|\/+$/g, "");
            return `data/${cleanFolder ? `${cleanFolder}/` : ""}${fn}${ext}`;
        },
        getNewUniqueFilepath: (filename: string, folderpath = "") => {
            const cleanFolder = String(folderpath || "").replace(/^\/+|\/+$/g, "");
            return `data/${cleanFolder ? `${cleanFolder}/` : ""}${String(filename || "未命名")}`;
        },
        checkAndCreateFolder: async (folderpath: string) => {
            // 画布 iframe 无文件系统权限：仅返回规范化后的相对目录，供脚本继续拼接路径。
            return {path: String(folderpath || "").replace(/^\/+|\/+$/g, "")};
        },
        getAttachmentFilepath: async (filename: string) => `data/assets/${String(filename || "attachment")}`,
        getEmbeddedImagesFiletree: () => [],
        getEmbeddedFilesLoader: () => ({files: {}, images: {}}),
        getViewFileForImageElement: () => null,
        getPathForImageFileId: () => null,
        getColorMapForImageElement: () => ({}),
        getSVGColorInfoForImgElement: () => new Map(),
        getColosFromExcalidrawFile: () => null,
        resetImageAspectRatio: async () => false,
        getElementsInTheSameGroup: (element: any, elements?: any[]) => ea.getElementsInTheSameGroupWithElement(element, elements),
        isExcalidrawFile: (file: any) => /\.excalidraw(\.md|\.json)?$/i.test(String(typeof file === "string" ? file : file?.path || file?.name || "")),
        isExcalidrawMaskFile: (file: any) => /\.mask$/i.test(String(typeof file === "string" ? file : file?.path || file?.name || "")),
        getElementsInTheSameGroupWithElementId: (id: string) => ea.getElementsInTheSameGroupWithElement(id),
        getLeaf: () => null,
        getSidepanelLeaf: () => null,
        toggleSidepanelView: () => undefined,
        persistSidepanelTab: () => null,
        skipSidepanelScriptRestore: () => false,
        openFileInNewOrAdjacentLeaf: async () => null,
        newFilePrompt: async () => null,
        createSidepanelTab: () => null,
        checkForActiveSidepanelTabForScript: () => null,
        addBackOfTheCardNoteToView: (_card?: any, _note?: string) => null,
        getActiveEmbeddableViewOrEditor: () => null,
        attachInlineLinkSuggester: () => () => undefined,
        showColorPicker: async () => null,
        executeCLI: async () => ({ok: false, error: "当前环境不支持 Excalidraw CLI"}),
        getMathEditorExtensions: () => [],
        getPolyBool: () => null,
        getCM6: () => null,
        printStartupBreakdown: () => logs.push("[info] printStartupBreakdown：当前为脚本控制台单次运行环境"),
        printURLsInCodebase: () => logs.push("[info] printURLsInCodebase：当前为思源助手内嵌 Excalidraw 环境"),
        getReleaseNotes: () => ({}),
        help: (target?: any) => {
            if (target) return {name: typeof target === "function" ? (target.name || "anonymous") : String(target)};
            return "ExcalidrawAutomate 帮助：访问 https://zsviczian.github.io/obsidian-excalidraw-plugin/ 查看完整文档";
        },
        destroy: () => {
            while (cleanups.length) {
                const fn = cleanups.pop();
                try { fn?.(); } catch { /* ignore */ }
            }
            return undefined;
        },
        splitFolderAndFilename: (filepath: string) => {
            const p = String(filepath || "").replace(/\\/g, "/");
            const idx = p.lastIndexOf("/");
            const filename = idx >= 0 ? p.slice(idx + 1) : p;
            const folder = idx >= 0 ? p.slice(0, idx) : "";
            const dot = filename.lastIndexOf(".");
            return {folder, filename, basename: dot > 0 ? filename.slice(0, dot) : filename, extension: dot > 0 ? filename.slice(dot + 1) : ""};
        },
        templateFilePath: (path: string) => String(path || ""),
        extractCodeBlocks: (markdown: string) => {
            const out: Array<{lang: string; code: string}> = [];
            const re = /```([^\s`]*)[ \t]*\r?\n([\s\S]*?)```/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(String(markdown || "")))) out.push({lang: m[1] || "", code: m[2] || ""});
            return out;
        },
        compressToBase64: (str: string) => LZString.compressToBase64(String(str ?? "")),
        decompressFromBase64: (data: string) => LZString.decompressFromBase64(String(data ?? "").replace(/[\r\n]/g, "")) || "",
        hexStringToRgb: (color: string) => {
            const raw = String(color || "").trim().replace(/^#/, "");
            const hex = raw.length === 3 ? raw.split("").map(c => c + c).join("") : raw;
            const m = /^([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
            return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [0, 0, 0];
        },
        rgbToHexString: (color: number[]) => "#" + [0, 1, 2].map(i => Math.max(0, Math.min(255, Math.round(Number(color?.[i]) || 0))).toString(16).padStart(2, "0")).join(""),
        colorNameToHex: (color: string) => {
            const raw = String(color || "").trim();
            if (!raw || raw.startsWith("#") || /^(rgb|hsl)a?\(/i.test(raw) || raw.includes("(")) return raw;
            try {
                const ctx = document.createElement("canvas").getContext("2d");
                if (ctx) {
                    ctx.fillStyle = "#000000";
                    ctx.fillStyle = raw;
                    const v = String(ctx.fillStyle || "");
                    if (/^#[0-9a-f]{6}$/i.test(v)) return v;
                }
            } catch { /* ignore */ }
            return raw.toLowerCase();
        },
        hslToRgb: (color: number[]) => {
            const h = (((Number(color?.[0]) || 0) % 360) + 360) % 360 / 360;
            const s = Math.max(0, Math.min(100, Number(color?.[1]) || 0)) / 100;
            const l = Math.max(0, Math.min(100, Number(color?.[2]) || 0)) / 100;
            if (s === 0) { const v = Math.round(l * 255); return [v, v, v]; }
            const hue2rgb = (p: number, q: number, t: number) => {
                let tt = t;
                if (tt < 0) tt += 1;
                if (tt > 1) tt -= 1;
                if (tt < 1 / 6) return p + (q - p) * 6 * tt;
                if (tt < 1 / 2) return q;
                if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
                return p;
            };
            const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
            const p = 2 * l - q;
            return [Math.round(hue2rgb(p, q, h + 1 / 3) * 255), Math.round(hue2rgb(p, q, h) * 255), Math.round(hue2rgb(p, q, h - 1 / 3) * 255)];
        },
        rgbToHsl: (color: number[]) => {
            const r = Math.max(0, Math.min(255, Number(color?.[0]) || 0)) / 255;
            const g = Math.max(0, Math.min(255, Number(color?.[1]) || 0)) / 255;
            const b = Math.max(0, Math.min(255, Number(color?.[2]) || 0)) / 255;
            const max = Math.max(r, g, b), min = Math.min(r, g, b);
            const l = (max + min) / 2;
            let h = 0, s = 0;
            if (max !== min) {
                const d = max - min;
                s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
                if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
                else if (max === g) h = (b - r) / d + 2;
                else h = (r - g) / d + 4;
                h *= 60;
            }
            return [Math.round(h), Math.round(s * 100), Math.round(l * 100)];
        },
        getColorsFromSVGString: (svgString: string) => {
            const map = new Map<string, {mappedTo: string; fill: boolean; stroke: boolean}>();
            if (!svgString) return map;
            try {
                const doc = new DOMParser().parseFromString(svgString, "image/svg+xml");
                doc.querySelectorAll("*").forEach(el => {
                    const fill = el.getAttribute("fill");
                    const stroke = el.getAttribute("stroke");
                    for (const [c, isFill] of [[fill, true], [stroke, false]] as Array<[string | null, boolean]>) {
                        if (!c || c === "none" || c === "transparent" || c.startsWith("url(")) continue;
                        const key = ea.colorNameToHex(c);
                        const prev = map.get(key) || {mappedTo: key, fill: false, stroke: false};
                        if (isFill) prev.fill = true; else prev.stroke = true;
                        map.set(key, prev);
                    }
                });
            } catch { /* ignore */ }
            return map;
        },
        getCM: (input: any) => {
            const parseAlpha = (s: string) => {
                const m = /rgba?\([^)]*?,\s*([\d.]+)\s*\)/i.exec(s) || /hsla?\([^)]*?,\s*([\d.]+)\s*\)/i.exec(s);
                return m ? Number(m[1]) : 1;
            };
            let r = 0, g = 0, b = 0, a = 1;
            if (typeof input === "string") {
                const raw = ea.colorNameToHex(input);
                if (raw.startsWith("#")) {
                    const hex = raw.slice(1);
                    [r, g, b] = ea.hexStringToRgb("#" + hex.slice(0, 6));
                    if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16) / 255;
                } else if (/^rgba?\(/i.test(raw)) {
                    const nums = raw.replace(/rgba?\(|\)/g, "").split(",").map((v: string) => parseFloat(v));
                    [r, g, b] = [nums[0] || 0, nums[1] || 0, nums[2] || 0];
                    a = nums.length > 3 ? nums[3] : 1;
                } else if (/^hsla?\(/i.test(raw)) {
                    const nums = raw.replace(/hsla?\(|\)/g, "").split(",").map((v: string) => parseFloat(v));
                    [r, g, b] = ea.hslToRgb([nums[0] || 0, nums[1] || 0, nums[2] || 0]);
                    a = nums.length > 3 ? nums[3] : 1;
                }
            } else if (Array.isArray(input)) {
                if (input.length === 3 || input.length === 4) {
                    if (String(input[0]).includes("%") || Number(input[1]) > 1 && Number(input[2]) > 1 && !input.every((v: any) => v <= 255)) {
                        [r, g, b] = ea.hslToRgb([Number(input[0]) || 0, parseFloat(String(input[1])) || 0, parseFloat(String(input[2])) || 0]);
                    } else {
                        [r, g, b] = [Number(input[0]) || 0, Number(input[1]) || 0, Number(input[2]) || 0];
                    }
                    a = input.length === 4 ? Number(input[3]) : 1;
                }
            } else if (input && typeof input === "object") {
                if ("r" in input || "g" in input || "b" in input) { r = Number(input.r) || 0; g = Number(input.g) || 0; b = Number(input.b) || 0; a = input.a == null ? 1 : Number(input.a); }
                else if ("h" in input || "s" in input || "l" in input) { [r, g, b] = ea.hslToRgb([Number(input.h) || 0, Number(input.s) || 0, Number(input.l) || 0]); a = input.a == null ? 1 : Number(input.a); }
            }
            const clamp = (v: number, lo = 0, hi = 255) => Math.max(lo, Math.min(hi, v));
            const cm: any = {
                get r() { return Math.round(clamp(r)); },
                get g() { return Math.round(clamp(g)); },
                get b() { return Math.round(clamp(b)); },
                get red() { return Math.round(clamp(r)); },
                get green() { return Math.round(clamp(g)); },
                get blue() { return Math.round(clamp(b)); },
                get opacity() { return Math.max(0, Math.min(1, a)); },
                get hue() { return ea.rgbToHsl([r, g, b])[0]; },
                get saturation() { return ea.rgbToHsl([r, g, b])[1]; },
                get lightness() { return ea.rgbToHsl([r, g, b])[2]; },
                get rgb() { return [Math.round(clamp(r)), Math.round(clamp(g)), Math.round(clamp(b))]; },
                get rgba() { return [...cm.rgb, Math.max(0, Math.min(1, a))]; },
                get hsl() { return ea.rgbToHsl([r, g, b]); },
                get hex() { return ea.rgbToHexString([r, g, b]); },
                stringHEX: (opts: any = {}) => {
                    const base = ea.rgbToHexString([r, g, b]);
                    if (opts?.alpha && a < 1) return base + Math.round(Math.max(0, Math.min(1, a)) * 255).toString(16).padStart(2, "0");
                    return base;
                },
                formatHex: () => ea.rgbToHexString([r, g, b]),
                stringRGB: () => `rgb(${Math.round(clamp(r))}, ${Math.round(clamp(g))}, ${Math.round(clamp(b))})`,
                stringRGBA: () => `rgba(${Math.round(clamp(r))}, ${Math.round(clamp(g))}, ${Math.round(clamp(b))}, ${Math.max(0, Math.min(1, a))})`,
                stringHSL: () => { const [h, s, l] = ea.rgbToHsl([r, g, b]); return `hsl(${h}, ${s}%, ${l}%)`; },
                alpha(v?: number) { if (v === undefined) return Math.max(0, Math.min(1, a)); a = Number(v); return cm; },
                fade(p: number) { a = Math.max(0, Math.min(1, a * (1 - Number(p)))); return cm; },
                lighten(p: number) { const [h, s, l] = ea.rgbToHsl([r, g, b]); [r, g, b] = ea.hslToRgb([h, s, Math.min(100, l + Number(p))]); return cm; },
                darken(p: number) { const [h, s, l] = ea.rgbToHsl([r, g, b]); [r, g, b] = ea.hslToRgb([h, s, Math.max(0, l - Number(p))]); return cm; },
                saturate(p: number) { const [h, s, l] = ea.rgbToHsl([r, g, b]); [r, g, b] = ea.hslToRgb([h, Math.min(100, s + Number(p)), l]); return cm; },
                desaturate(p: number) { const [h, s, l] = ea.rgbToHsl([r, g, b]); [r, g, b] = ea.hslToRgb([h, Math.max(0, s - Number(p)), l]); return cm; },
                rotate(deg: number) { const [h, s, l] = ea.rgbToHsl([r, g, b]); [r, g, b] = ea.hslToRgb([(h + Number(deg)) % 360, s, l]); return cm; },
                invert() { [r, g, b] = [255 - r, 255 - g, 255 - b]; return cm; },
                mix(other: any, weight = 0.5) {
                    const o = ea.getCM(other);
                    const w = Math.max(0, Math.min(1, Number(weight)));
                    [r, g, b] = [r * (1 - w) + o.r * w, g * (1 - w) + o.g * w, b * (1 - w) + o.b * w];
                    return cm;
                },
            };
            return cm;
        },
        getPagePDFDimensions: (pageSize: string, orientation: "portrait" | "landscape" = "portrait") => getPagePDFDimensions(pageSize || "A4", orientation),
        createPDF: async (opts: any = {}) => {
            const scaleOpts = opts.scale || {};
            const pageProps = opts.pageProps || undefined;
            const zoom = Math.max(0.25, Math.min(4, Number(scaleOpts.zoom) || 1));
            const rasterize = async (svgInput: any): Promise<{jpeg: Uint8Array; width: number; height: number}> => {
                let svgText = "";
                let wAttr = 0, hAttr = 0;
                if (typeof svgInput === "string") {
                    svgText = svgInput;
                    const mw = /width="([\d.]+)/i.exec(svgText), mh = /height="([\d.]+)/i.exec(svgText);
                    wAttr = mw ? Number(mw[1]) : 0;
                    hAttr = mh ? Number(mh[1]) : 0;
                } else if (svgInput && typeof svgInput === "object") {
                    svgText = new XMLSerializer().serializeToString(svgInput);
                    wAttr = parseFloat(svgInput.getAttribute?.("width") || "") || svgInput.viewBox?.baseVal?.width || 0;
                    hAttr = parseFloat(svgInput.getAttribute?.("height") || "") || svgInput.viewBox?.baseVal?.height || 0;
                }
                if (!svgText) throw new Error("createPDF: 无效的 SVG 元素");
                if (!wAttr || !hAttr) {
                    const vb = /viewBox="([\d.\s-]+)"/i.exec(svgText);
                    if (vb) {
                        const parts = vb[1].trim().split(/\s+/).map(Number);
                        wAttr = wAttr || parts[2] || 800;
                        hAttr = hAttr || parts[3] || 600;
                    }
                }
                const width = Math.max(1, Math.round((wAttr || 800) * zoom));
                const height = Math.max(1, Math.round((hAttr || 600) * zoom));
                const blob = new Blob([svgText], {type: "image/svg+xml;charset=utf-8"});
                const url = URL.createObjectURL(blob);
                try {
                    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
                        const im = new Image();
                        im.onload = () => resolve(im);
                        im.onerror = () => reject(new Error("createPDF: SVG 光栅化失败"));
                        im.src = url;
                    });
                    const canvas = document.createElement("canvas");
                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext("2d");
                    if (!ctx) throw new Error("createPDF: 画布不可用");
                    ctx.fillStyle = String(pageProps?.backgroundColor || "#ffffff");
                    ctx.fillRect(0, 0, width, height);
                    ctx.drawImage(img, 0, 0, width, height);
                    return {jpeg: base64ToBytes(canvas.toDataURL("image/jpeg", 0.92)), width, height};
                } finally {
                    URL.revokeObjectURL(url);
                }
            };
            let pages: Array<{jpeg: Uint8Array; width: number; height: number}> = [];
            const svgList = Array.isArray(opts.SVG) ? opts.SVG : opts.SVG ? [opts.SVG] : [];
            if (svgList.length) {
                for (const svg of svgList) pages.push(await rasterize(svg));
            } else {
                const blob = await pngBlobFromElements(opts);
                const bmp: any = await createImageBitmap(blob);
                const canvas = document.createElement("canvas");
                canvas.width = bmp.width;
                canvas.height = bmp.height;
                const ctx = canvas.getContext("2d");
                if (!ctx) throw new Error("createPDF: 画布不可用");
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, bmp.width, bmp.height);
                ctx.drawImage(bmp, 0, 0);
                bmp.close?.();
                pages = [{jpeg: base64ToBytes(canvas.toDataURL("image/jpeg", 0.92)), width: canvas.width, height: canvas.height}];
            }
            const props = pageProps && pageProps.dimensions
                ? pageProps
                : {
                    ...(pageProps || {}),
                    dimensions: getPagePDFDimensions("A4", pages[0].width >= pages[0].height ? "landscape" : "portrait"),
                };
            const pdf = buildPdfFromJpegPages(pages, {pageProps: props});
            const filename = String(opts.filename || "drawing.pdf").toLowerCase().endsWith(".pdf")
                ? String(opts.filename || "drawing.pdf")
                : `${String(opts.filename || "drawing")}.pdf`;
            try {
                const url = URL.createObjectURL(new Blob([pdf as any], {type: "application/pdf"}));
                const a = document.createElement("a");
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                a.remove();
                window.setTimeout(() => URL.revokeObjectURL(url), 5000);
            } catch { /* 无下载权限时仍返回 PDF 字节 */ }
            logs.push(`[info] createPDF：已生成 ${pages.length} 页 PDF（${filename}，${pdf.length} 字节）`);
            return pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength);
        },
        intersectElementWithLine: (element: any, a: [number, number], b: [number, number], gap = 0) =>
            intersectElementWithLineGeometry(element, a, b, gap) as Array<[number, number]>,
        tex2dataURL: async (tex: string, scale = 4) => {
            const source = String(tex ?? "");
            let svg = "";
            let width = 0, height = 0;
            try {
                const mj = await loadMathJax();
                const node = await mj.tex2svgPromise(source, {display: true});
                const svgEl = node?.querySelector?.("svg") || node;
                svg = new XMLSerializer().serializeToString(svgEl);
                const vb = /viewBox="([\d.\s-]+)"/i.exec(svg);
                const parts = vb ? vb[1].trim().split(/\s+/).map(Number) : [];
                const toPx = (raw: string | null | undefined, fallback: number): number => {
                    const m = /^\s*([\d.]+)\s*(ex|em|pt|px)?/i.exec(String(raw || ""));
                    const v = m ? Number(m[1]) : 0;
                    if (!v) return fallback;
                    const unit = (m?.[2] || "px").toLowerCase();
                    const factor = unit === "ex" ? 8 : unit === "em" ? 16 : unit === "pt" ? 4 / 3 : 1;
                    return v * factor;
                };
                const vbW = parts[2] ? parts[2] * 0.016 : 0;
                const vbH = parts[3] ? parts[3] * 0.016 : 0;
                const rawW = toPx(svgEl?.getAttribute?.("width"), vbW || 20);
                const rawH = toPx(svgEl?.getAttribute?.("height"), vbH || 20);
                const k = Math.max(0.25, Math.min(8, Number(scale) || 4)) / 2;
                width = Math.max(1, Math.round(rawW * k));
                height = Math.max(1, Math.round(rawH * k));
                svg = svg.replace(/\swidth="[^"]*"/, ` width="${width}"`).replace(/\sheight="[^"]*"/, ` height="${height}"`);
            } catch {
                const fb = texFallbackSVG(source);
                svg = fb.svg;
                width = fb.width;
                height = fb.height;
            }
            const dataURL = `data:image/svg+xml;base64,${utf8ToBase64(svg)}`;
            return {
                mimeType: "image/svg+xml",
                fileId: genId("tex"),
                dataURL,
                created: Date.now(),
                size: {width, height},
            };
        },
        updateViewSVGImageColorMap: async (elements: any, colors: any) => {
            const elementArray = Array.isArray(elements) ? elements : elements ? [elements] : [];
            const colorArray = Array.isArray(colors) ? colors : colors ? [colors] : [];
            if (!elementArray.length || colorArray.length !== elementArray.length) {
                logs.push("[warn] updateViewSVGImageColorMap：elements 与 colors 数组长度必须一致");
                return;
            }
            const normalizeMap = (input: any): Record<string, string> => {
                const out: Record<string, string> = {};
                if (!input) return out;
                if (input instanceof Map) {
                    input.forEach((v: any, k: any) => {
                        const to = typeof v === "string" ? v : (v?.mappedTo ?? v?.mapped_to ?? v?.mapped ?? "");
                        if (k && to) out[String(k)] = String(to);
                    });
                } else if (typeof input === "object") {
                    for (const [k, v] of Object.entries(input)) {
                        const to = typeof v === "string" ? v : (v as any)?.mappedTo;
                        if (k && to) out[String(k)] = String(to);
                    }
                }
                return out;
            };
            const decodeSvg = (url: string): string | null => {
                const m = /^data:([^;,]+)?((?:;[^,]*)*),([\s\S]*)$/.exec(String(url || ""));
                if (!m) return null;
                if (/;base64/i.test(m[2] || "")) {
                    try { return new TextDecoder().decode(base64ToBytes(m[3] || "")); } catch { return null; }
                }
                try { return decodeURIComponent(m[3] || ""); } catch { return m[3] || ""; }
            };
            const files = {...(api.getFiles?.() || latestRef.current?.files || {}), ...filesDict};
            let updated = 0;
            for (let i = 0; i < elementArray.length; i++) {
                const el = elementArray[i];
                if (!el || el.type !== "image" || !el.fileId) continue;
                const existing = files[el.fileId];
                const svgText = existing ? decodeSvg(existing.dataURL || "") : null;
                if (!existing || !svgText) continue;
                const map = normalizeMap(colorArray[i]);
                let nextSvg = svgText;
                for (const [from, to] of Object.entries(map)) {
                    if (!from || !to || from.toLowerCase() === to.toLowerCase()) continue;
                    if ((from === "fill" && to === "black") || (from === "stroke" && to === "none")) continue;
                    const re = new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
                    nextSvg = nextSvg.replace(re, to);
                }
                const dataURL = `data:image/svg+xml;base64,${utf8ToBase64(nextSvg)}`;
                const nextFile = {...existing, dataURL, mimeType: "image/svg+xml", colorMap: map};
                filesDict[el.fileId] = nextFile;
                try { api.addFiles?.([nextFile]); } catch { /* ignore */ }
                updated++;
            }
            if (updated) {
                latestRef.current = {...(latestRef.current || {}), files: {...(latestRef.current?.files || {}), ...filesDict}};
                changed = true;
                logs.push(`[info] updateViewSVGImageColorMap：已更新 ${updated} 个 SVG 图片元素配色`);
            } else {
                logs.push("[warn] updateViewSVGImageColorMap：未找到可更新的 SVG 图片元素");
            }
            return undefined;
        },
        convertLineToFreedraw: (id: string, options: any = {}) => {
            const key = normId(id);
            if (!key) return {success: false, id: ""};
            const el = key ? (workbench.get(key) || (clone(sceneElements()) || []).find((e: any) => e.id === key)) : null;
            if (!el || !Array.isArray(el.points) || el.type === "freedraw") return {success: false, id: key || ""};
            const next = {...el, type: "freedraw", pressures: el.points.map(() => 0.5), simulatePressure: options?.simulatePressure !== false};
            if (workbench.has(key)) workbench.set(key, next); else { const sc = clone(sceneElements()) || []; const i = sc.findIndex((e: any) => e.id === key); if (i >= 0) { sc[i] = next; commitScene(sc); } }
            return {success: true, id: key, element: next};
        },
        convertFreedrawToLine: (id: string, options: any = {}) => {
            const key = normId(id);
            if (!key) return {success: false, id: ""};
            const el = key ? (workbench.get(key) || (clone(sceneElements()) || []).find((e: any) => e.id === key)) : null;
            if (!el || el.type !== "freedraw") return {success: false, id: key || ""};
            const next = {...el, type: "line", pressures: undefined, simulatePressure: undefined, strokeWidth: Number(options?.strokeWidth) || el.strokeWidth || 1};
            if (workbench.has(key)) workbench.set(key, next); else { const sc = clone(sceneElements()) || []; const i = sc.findIndex((e: any) => e.id === key); if (i >= 0) { sc[i] = next; commitScene(sc); } }
            return {success: true, id: key, element: next};
        },
        concatenateLines: (ids: string[], options: any = {}) => {
            const keys = (Array.isArray(ids) ? ids : [ids]).map((v: any) => normId(v)).filter(Boolean) as string[];
            const pool = [...workbench.values(), ...(clone(sceneElements()) || [])];
            const els = keys.map(k => pool.find((e: any) => e.id === k)).filter((e: any) => e && Array.isArray(e.points) && e.points.length);
            if (els.length < 2) return {success: false, ids: keys};
            let points: any[] = [];
            for (const el of els) {
                const local = el.points.map((p: any) => [Number(el.x) + Number(p[0]), Number(el.y) + Number(p[1])]);
                points = points.concat(points.length ? local.slice(1) : local);
            }
            const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
            const x = Math.min(...xs), y = Math.min(...ys), w = Math.max(...xs) - x, h = Math.max(...ys) - y;
            const base = {...els[0], x, y, width: Math.max(w, 1), height: Math.max(h, 1), points: points.map(p => [p[0] - x, p[1] - y])};
            for (const k of keys) workbench.delete(k);
            workbench.set(base.id, base);
            workbenchMode = true;
            return {success: true, id: base.id, ids: [base.id]};
        },
    };

    // 最近指针位置（场景坐标），供 getViewLastPointerPosition 使用；只注册一次。
    const winAny: any = window as any;
    if (!winAny.__syfeExPointerBound) {
        winAny.__syfeExPointerBound = true;
        try {
            window.addEventListener("pointermove", (ev: PointerEvent) => {
                const st = (api.getAppState?.() || latestRef.current?.appState || {});
                const zoom = Number(st.zoom?.value) || 1;
                lastPointerPos = {x: (Number(ev.clientX) || 0) / zoom - (Number(st.scrollX) || 0), y: (Number(ev.clientY) || 0) / zoom - (Number(st.scrollY) || 0)};
            }, true);
        } catch { /* ignore */ }
    }

    const consoleProxy = {
        log: (...items: any[]) => logs.push(items.map(fmt).join(" ")),
        info: (...items: any[]) => logs.push(items.map(fmt).join(" ")),
        warn: (...items: any[]) => logs.push(`[warn] ${items.map(fmt).join(" ")}`),
        error: (...items: any[]) => logs.push(`[error] ${items.map(fmt).join(" ")}`),
        debug: (...items: any[]) => logs.push(items.map(fmt).join(" ")),
    };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    class NoticeShim {
        constructor(message: any) { logs.push(`[Notice] ${fmt(message)}`); }
    }
    const appShim = {
        vault: {
            getFiles: () => [],
            getMarkdownFiles: () => [],
            read: async () => { throw new Error("当前运行在思源 Excalidraw 画布脚本环境，无法直接读取 Obsidian 库文件"); },
            create: async () => { throw new Error("当前运行在思源 Excalidraw 画布脚本环境，无法写入 Obsidian 库文件"); },
        },
        workspace: {
            getActiveViewOfType: () => null,
            getLeaf: () => null,
        },
    };
    const win: any = window as any;
    const previousWindowEa = win.ea;
    const previousWindowNotice = win.Notice;
    win.ea = ea;
    win.Notice = NoticeShim;
    let result: any;
    try {
        const fn = new AsyncFunction("ea", "console", "Notice", "app", scriptText);
        result = await fn(ea, consoleProxy, NoticeShim, appShim);
        // 上游脚本常见：写完工作台忘记调用 addElementsToView，结束自动提交避免“无效果”。
        if (workbenchMode && workbench.size > 0 && workbenchSnapshot() !== lastCommittedSnapshot) {
            await ea.addElementsToView(false, true, false);
        }
    } finally {
        if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("message", onHostAiResponse);
        }
        for (const [id, item] of Array.from(hostPending.entries())) {
            hostPending.delete(id);
            clearTimeout(item.timer);
        }
        if (previousWindowEa === undefined) delete win.ea; else win.ea = previousWindowEa;
        if (previousWindowNotice === undefined) delete win.Notice; else win.Notice = previousWindowNotice;
        // 运行脚本通过 ea.registerCleanup 登记的清理函数（单次运行环境在结束时释放）。
        while (cleanups.length) {
            const fn = cleanups.pop();
            try { fn?.(); } catch { /* ignore cleanup errors */ }
        }
    }
    return {
        logs,
        result: fmt(result === undefined ? "" : result),
        changed,
    };
}