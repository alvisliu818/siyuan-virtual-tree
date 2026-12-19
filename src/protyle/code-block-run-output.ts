// 代码块运行输出的富文本解析(ANSI 彩色 / matplotlib 图片哨兵)与图片预览。
//
// Python 侧 matplotlib 钩子把 figure 以 `<<<LGP_IMAGE:data:image/png;base64,...>>>`
// 写进 stdout(见 code-block-run-exec.ts 的 PLOT_HOOK_PY),这里负责:
//   - 把哨兵替换为 <img>,保留前后文本,复制输出时剥掉哨兵;
//   - ANSI SGR 颜色转 HTML(Protyle 与 CM6 两个运行面板共用);
//   - 点击图片打开缩放浮层(滚轮缩放 / 拖拽平移 / 1:1 还原 / Esc 关闭);
//   - 按设置(codeBlockRun.outputHeightMode / outputMaxHeight)控制面板限高或自适应。
import {getResolved} from "../settings/user-settings";

export type RunOutputPart =
    | {kind: "text"; text: string}
    | {kind: "image"; src: string};

// base64 只有 A-Za-z0-9+/=，data URI 不会含 '>'，哨兵可以安全闭合。
const IMAGE_MARKER_RE = /<<<LGP_IMAGE:(data:image\/[A-Za-z0-9+;/,=.-]+)>>>/g;
const HAS_IMAGE_MARKER = /<<<LGP_IMAGE:data:image\//;

export function parseRunOutput(raw: string): RunOutputPart[] {
    const parts: RunOutputPart[] = [];
    const text = String(raw || "");
    let last = 0;
    IMAGE_MARKER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMAGE_MARKER_RE.exec(text)) !== null) {
        if (match.index > last) parts.push({kind: "text", text: text.slice(last, match.index)});
        parts.push({kind: "image", src: match[1]});
        last = match.index + match[0].length;
    }
    if (last < text.length) parts.push({kind: "text", text: text.slice(last)});
    return parts;
}

/** 复制输出时使用的纯文本视图：丢掉图片哨兵、保留前后换行，再去掉 ANSI 颜色码 */
export function stripRunImages(raw: string): string {
    return parseRunOutput(raw)
        .filter((part): part is Extract<RunOutputPart, {kind: "text"}> => part.kind === "text")
        .map(part => part.text)
        .join("");
}

export function stripOutputForCopy(raw: string): string {
    return stripRunImages(String(raw || "")).replace(/\x1b\[[0-9;]*m/g, "");
}

// ===== ANSI 转义 → 彩色 HTML =====
// 颜色用 xterm 标准盘,亮度取中间值以兼顾明暗两套主题。
const ANSI_FG: Record<number, string> = {
    30: "#6e6e6e", 31: "#e35c5c", 32: "#4bbf7b", 33: "#d6b34a",
    34: "#5c9ce3", 35: "#c07ec0", 36: "#4fb8c9", 37: "#c8c8c8",
    90: "#8a8a8a", 91: "#ef8080", 92: "#72d98c", 93: "#e8cf6e",
    94: "#7ba6ef", 95: "#cf92cf", 96: "#6cc9d8", 97: "#ececec",
};
const ANSI_BG: Record<number, string> = {
    40: "#3a3a3a", 41: "#7a3b3b", 42: "#3b6e4b", 43: "#6e6134",
    44: "#3b557a", 45: "#653b65", 46: "#33707a", 47: "#6e6e6e",
    100: "#4a4a4a", 101: "#8f4a4a", 102: "#4a8f5a", 103: "#8f7d42",
    104: "#4a658f", 105: "#7f4a7f", 106: "#42858f", 107: "#9a9a9a",
};

function escHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function ansiToHtml(text: string): string {
    // 先整体 HTML 转义再按 SGR 分段上色(转义不会动 \x1b,顺序安全)
    const parts = escHTML(text).split(/(\x1b\[[0-9;]*m)/);
    let fg = "";
    let bg = "";
    let bold = false;
    const open: string[] = [];
    const out: string[] = [];
    const spanStyle = () => {
        const st: string[] = [];
        if (fg) st.push(`color:${fg}`);
        if (bg) st.push(`background:${bg}`);
        if (bold) st.push("font-weight:600");
        return st.length ? ` style="${st.join(";")}"` : "";
    };
    for (const part of parts) {
        const m = part.match(/^\x1b\[([0-9;]*)m$/);
        if (m) {
            const codes = (m[1] || "0").split(";").map(n => parseInt(n || "0", 10));
            for (const code of codes) {
                if (code === 0) { fg = ""; bg = ""; bold = false; }
                else if (code === 1) bold = true;
                else if (code === 22) bold = false;
                else if (code === 39) fg = "";
                else if (code === 49) bg = "";
                else if (ANSI_FG[code]) fg = ANSI_FG[code];
                else if (ANSI_BG[code]) bg = ANSI_BG[code];
            }
            while (open.length) out.push("</span>");
            const st = spanStyle();
            if (st) { out.push(`<span${st}>`); open.push("1"); }
            continue;
        }
        if (part) {
            const st = spanStyle();
            if (st) { out.push(`<span${st}>${part}</span>`); }
            else out.push(part);
        }
    }
    while (open.length) out.push("</span>");
    return out.join("");
}

// ===== 输出面板高度设置 =====

export interface RunOutputDisplaySettings {
    mode: "auto" | "max";
    maxHeight: number;
}

export function getRunOutputDisplaySettings(): RunOutputDisplaySettings {
    let mode: "auto" | "max" = "max";
    let maxHeight = 320;
    try {
        if (getResolved("codeBlockRun.outputHeightMode") === "auto") mode = "auto";
        const n = Number(getResolved("codeBlockRun.outputMaxHeight"));
        if (Number.isFinite(n)) maxHeight = Math.min(4000, Math.max(80, Math.round(n)));
    } catch {
        // 设置系统尚未初始化时走默认值
    }
    return {mode, maxHeight};
}

export function applyRunOutputStyle(el: HTMLElement): void {
    const s = getRunOutputDisplaySettings();
    if (s.mode === "auto") {
        el.style.maxHeight = "none";
        el.style.overflow = "visible";
    } else {
        el.style.maxHeight = `${s.maxHeight}px`;
        el.style.overflow = "auto";
    }
}

/** 设置改动后即时刷新所有已打开的输出面板(Protyle 与 CM6 两侧共用 .syfe-cb-run__body) */
export function refreshRunOutputStyles(): void {
    document.querySelectorAll<HTMLElement>(".syfe-cb-run__body").forEach(el => applyRunOutputStyle(el));
}

// ===== 图片放大浮层 =====

function openRunOutputLightbox(src: string): void {
    document.querySelector(".syfe-cb-run__lightbox")?.remove();
    const overlay = document.createElement("div");
    overlay.className = "syfe-cb-run__lightbox";

    const bar = document.createElement("div");
    bar.className = "syfe-cb-run__lightbox-bar";
    const label = document.createElement("span");
    label.className = "syfe-cb-run__lightbox-zoom";
    const mkBtn = (text: string, title: string, fn: () => void): HTMLElement => {
        const b = document.createElement("span");
        b.className = "syfe-cb-run__lightbox-btn";
        b.textContent = text;
        b.title = title;
        b.addEventListener("click", ev => {
            ev.stopPropagation();
            fn();
        });
        return b;
    };
    const stage = document.createElement("div");
    stage.className = "syfe-cb-run__lightbox-stage";
    const img = document.createElement("img");
    img.src = src;
    img.alt = "代码输出图像（放大）";
    stage.appendChild(img);

    let scale = 1;
    let tx = 0;
    let ty = 0;
    const apply = (): void => {
        img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
        label.textContent = `${Math.round(scale * 100)}%`;
    };
    const zoom = (factor: number): void => {
        scale = Math.min(8, Math.max(0.1, scale * factor));
        apply();
    };
    bar.appendChild(mkBtn("−", "缩小", () => zoom(1 / 1.2)));
    bar.appendChild(label);
    bar.appendChild(mkBtn("+", "放大", () => zoom(1.2)));
    bar.appendChild(mkBtn("1:1", "还原", () => { scale = 1; tx = 0; ty = 0; apply(); }));
    bar.appendChild(mkBtn("✕", "关闭", () => overlay.remove()));
    overlay.appendChild(bar);
    overlay.appendChild(stage);
    apply();

    img.addEventListener("wheel", ev => {
        ev.preventDefault();
        zoom(ev.deltaY < 0 ? 1.12 : 1 / 1.12);
    }, {passive: false});

    let drag: {x: number; y: number; tx: number; ty: number} | null = null;
    stage.addEventListener("mousedown", ev => {
        if (ev.button !== 0) return;
        drag = {x: ev.clientX, y: ev.clientY, tx, ty};
        ev.preventDefault();
    });
    const onMove = (ev: MouseEvent): void => {
        if (!drag) return;
        tx = drag.tx + ev.clientX - drag.x;
        ty = drag.ty + ev.clientY - drag.y;
        apply();
    };
    const onUp = (): void => { drag = null; };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    overlay.addEventListener("click", ev => {
        if (ev.target === overlay || ev.target === stage) overlay.remove();
    });

    const onKey = (ev: KeyboardEvent): void => {
        if (ev.key !== "Escape") return;
        ev.preventDefault();
        overlay.remove();
    };
    document.addEventListener("keydown", onKey, true);
    const cleanup = (): void => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        document.removeEventListener("keydown", onKey, true);
    };
    // overlay.remove() 后由 MutationObserver 兜底摘监听
    const observer = new MutationObserver(() => {
        if (!overlay.isConnected) {
            cleanup();
            observer.disconnect();
        }
    });
    observer.observe(document.body, {childList: true});
    document.body.appendChild(overlay);
}

// ===== 渲染输出到面板 =====

export interface RenderRunOutputOptions {
    /** 是否把 ANSI SGR 转成彩色 HTML(两侧面板都开) */
    ansi?: boolean;
    /** 没有任何文本/图片时的占位文本 */
    emptyText?: string;
}

/** 把原始输出渲染进 el：无图片时走 textContent/ANSI(保性能与选择),有图片才重建子树挂 <img> */
export function renderRunOutput(el: HTMLElement, raw: string, opts?: RenderRunOutputOptions): void {
    applyRunOutputStyle(el);
    const text = String(raw || "");
    const emptyText = opts?.emptyText || "";
    if (!HAS_IMAGE_MARKER.test(text)) {
        el.classList.remove("syfe-cb-run__body--rich");
        if (opts?.ansi !== false && /\x1b\[/.test(text) && text.length <= 400000) {
            el.innerHTML = ansiToHtml(text);
        } else {
            el.textContent = text || emptyText;
        }
        return;
    }
    el.textContent = "";
    el.classList.add("syfe-cb-run__body--rich");
    let hasContent = false;
    for (const part of parseRunOutput(text)) {
        if (part.kind === "text") {
            if (!part.text) continue;
            if (opts?.ansi !== false && /\x1b\[/.test(part.text) && part.text.length <= 400000) {
                const span = document.createElement("span");
                span.innerHTML = ansiToHtml(part.text);
                el.appendChild(span);
            } else {
                el.appendChild(document.createTextNode(part.text));
            }
            hasContent = true;
            continue;
        }
        const img = document.createElement("img");
        img.className = "syfe-cb-run__img";
        img.src = part.src;
        img.alt = "代码输出图像（点击放大）";
        img.title = "点击放大 / 滚轮缩放";
        img.addEventListener("click", ev => {
            ev.preventDefault();
            ev.stopPropagation();
            openRunOutputLightbox(part.src);
        });
        el.appendChild(img);
        hasContent = true;
    }
    if (!hasContent && emptyText) el.textContent = emptyText;
}

/** djb2 + 长度；跨会话稳定,用于判断代码块内容是否改过、旧输出是否失效 */
export function textFingerprint(text: string): string {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + "-" + text.length.toString(36);
}