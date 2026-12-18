// Excalidraw 画布脚本运行时：兼容上游 ExcalidrawAutomate 工作台语义与早期的直接改画布脚本。
//
// 两套语义共存：
// - 旧脚本：addRect(x,y,w,h,{...}) 立即提交到画布；getElements() 读场景；clear() 清空画布。
// - 上游脚本：reset() 后进入工作台模式；add* 写入缓冲区；copyViewElementsToEAforEditing 把场景元素
//   拷进工作台；addElementsToView() 把工作台合并回场景。脚本结束若忘记 addElementsToView 会自动提交。
import {exportToBlob, exportToSvg} from "@excalidraw/excalidraw";

export interface ScriptRuntimeArgs {
    api: any;
    latestRef: {current: any};
    scriptText: string;
}

export interface ScriptRuntimeResult {
    logs: string[];
    result: string;
    changed: boolean;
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

export async function runExcalidrawScript(args: ScriptRuntimeArgs): Promise<ScriptRuntimeResult> {
    const {api, latestRef, scriptText} = args;
    const logs: string[] = [];
    let changed = false;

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
            logs.push("[info] addLaTex：当前环境未加载 MathJax，已按公式文本插入");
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
    };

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
        if (previousWindowEa === undefined) delete win.ea; else win.ea = previousWindowEa;
        if (previousWindowNotice === undefined) delete win.Notice; else win.Notice = previousWindowNotice;
    }
    return {
        logs,
        result: fmt(result === undefined ? "" : result),
        changed,
    };
}