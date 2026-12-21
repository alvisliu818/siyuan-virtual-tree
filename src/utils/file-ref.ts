// 带位置的文件链接(文件「双链」的位置部分)
//
// 需求:思源正文里点一个链接,就能打开**文件的对应位置** ——
//   - 文本文件 / Markdown:定位到某个标题(#锚点)或某一行(?line=N)
//   - 音视频:跳到某个时间点并播放(?t=12.5)
// 反过来,Tab 里也要能把「当前位置」复制成可直接粘进思源的 Markdown 链接。
//
// 链接形态(全部基于 file:// 原始路径,与 utils/system-path.ts 的约定一致:
// 思源从 v3.1.21 起不支持 percent-编码的 file:// 链接,所以路径段保持原样):
//   file:///E:/notes/foo.md#一级标题
//   file:///E:/notes/foo.md?line=42
//   file:///E:/notes/demo.mp4?t=12.5
// 锚点用标题文本的 slug(见 slugifyHeading),回放时按同一规则反查标题元素;
// 行号与时间用 query 参数,避免和 Markdown 自己的锚点语义打架。

import {basename, isRemotePath, unwrapVirtualFileUrl} from "./path";
import {toPasteableUrl, fileUrlToPath, urlNeedsAngleBracket} from "./system-path";

export type FileRefViewMode = "source" | "preview" | "live";

export interface FileRef {
    /** 文件绝对路径(正斜杠) */
    path: string;
    /** 标题锚点(Markdown 标题 slug) */
    anchor?: string;
    /** 行号(1-based;源码模式/纯文本) */
    line?: number;
    /** 列号(1-based;与 line 配合,缺省第 1 列) */
    column?: number;
    /** 文档字符偏移(0-based;优先级高于 line/column) */
    offset?: number;
    /** 打开时的视图模式(source=源码 / preview=阅读 / live=实时预览) */
    viewmode?: FileRefViewMode;
    /** 音视频时间点(秒) */
    t?: number;
    /** 音视频 A-B 循环终点(秒) */
    end?: number;
    /** 是否直接开启 A-B 循环 */
    loop?: boolean;
    /** 链接显示文字(缺省用文件名) */
    label?: string;
}

// 标题 → 锚点 slug。
// 只做「稳定且可逆到能反查」的归一化:剥掉 markdown 强调符号、链接语法、
// 空白转连字符、去掉 ASCII 标点。保留 CJK(中文标题是主力场景),
// 所以刻意不用 \p{L}(esbuild 在 es6 target 下会拒绝 unicode property escapes)。
export function slugifyHeading(text: string): string {
    const s = String(text || "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")   // 图片
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // 链接 → 文字
        .replace(/[`*_~]/g, "")                  // 强调/代码符号
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "-")
        // 去掉 ASCII 标点与空白类字符(保留字母数字、连字符、下划线、CJK 等)
        .replace(/[\x00-\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\x7f]/g, "");
    return s;
}

/**
 * 在 Markdown 源码里反查标题锚点对应的行号(1-based)。
 * 锚点是 slugifyHeading 生成的 slug,这里按同一规则对每条标题重新计算后比对;
 * 跳过围栏代码块里的伪标题。找不到返回 null。
 */
export function headingLineOfAnchor(text: string, anchor: string): number | null {
    if (!text || !anchor) return null;
    const want = slugifyHeading(anchor);
    const lines = text.split("\n");
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = /^\s{0,3}(```|~~~)/.exec(line);
        if (fm) {
            fence = fence === null ? fm[1] : (fence === fm[1] ? null : fence);
            continue;
        }
        if (fence !== null) continue;
        const m = /^(#{1,6})\s+(.*)$/.exec(line);
        if (!m) continue;
        if (slugifyHeading(m[2]) === want) return i + 1;
    }
    return null;
}

/** 秒 → 链接里的紧凑写法(12.5 → "12.5") */
function fmtTime(sec: number): string {
    const v = Math.max(0, Number(sec) || 0);
    // 整数秒不带小数点,小数保留 1~3 位
    return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(3)));
}

/** "12.5" / "1:02" / "1:02:03" → 秒 */
function parseTime(raw: string): number | undefined {
    const s = String(raw || "").trim();
    if (!s) return undefined;
    if (s.includes(":")) {
        const parts = s.split(":").map(p => Number(p));
        if (parts.some(p => !isFinite(p))) return undefined;
        let sec = 0;
        for (const p of parts) sec = sec * 60 + p;
        return sec;
    }
    const v = Number(s);
    return isFinite(v) ? v : undefined;
}

/**
 * 归一化 URI/链接里的 viewmode。Obsidian advanced-uri 的 preview 对应阅读态，
 * source 对应源码态，live 对应实时预览态；兼容 reading/read 等写法。
 */
export function normalizeFileRefViewMode(raw: unknown): FileRefViewMode | undefined {
    const s = String(raw ?? "").trim().toLowerCase();
    if (s === "source") return "source";
    if (s === "preview" || s === "reading" || s === "read") return "preview";
    if (s === "live") return "live";
    return undefined;
}

/**
 * 把 line/column/offset 解析成 1-based 行列位置。
 * offset 是整篇文档的 0-based 字符偏移（对应 Obsidian editor.offsetToPos），优先于 line/column；
 * line/column 越界时按文档实际行数与行宽收敛。
 */
export function resolveFileRefPosition(
    text: string,
    ref: Pick<FileRef, "line" | "column" | "offset">,
): {line: number; column: number} | null {
    const raw = String(text ?? "");
    const offsetNum = ref.offset !== undefined ? Number(ref.offset) : NaN;
    if (isFinite(offsetNum)) {
        const off = Math.max(0, Math.min(Math.floor(offsetNum), raw.length));
        const before = raw.slice(0, off);
        const seg = before.split("\n");
        return {line: seg.length, column: (seg[seg.length - 1] || "").length + 1};
    }
    const lineNum = ref.line !== undefined ? Number(ref.line) : NaN;
    const colNum = ref.column !== undefined ? Number(ref.column) : NaN;
    const hasLine = isFinite(lineNum) && lineNum > 0;
    const hasCol = isFinite(colNum) && colNum > 0;
    if (!hasLine && !hasCol) return null;
    const lines = raw.split(/\r?\n/);
    const line = hasLine ? Math.max(1, Math.min(Math.floor(lineNum), lines.length)) : 1;
    const lineText = lines[line - 1] || "";
    const column = hasCol ? Math.max(1, Math.min(Math.floor(colNum), lineText.length + 1)) : 1;
    return {line, column};
}

/**
 * 生成带位置的 file:// 链接。
 * 拿不到工作空间(思源虚拟路径无法还原)时退化为裸路径,至少保证片段可用。
 */
export function buildFileRefUrl(ref: FileRef): string {
    // 虚拟路径(gitee:// / github:// / bdpan:// ...)必须原样使用:再包一层 file://
    // 会得到 file:///gitee://... 的坏链接,思源按本地文件打开必失败(移动端早已修过,
    // 桌面端此处补齐)。本地文件才转 file://。
    const base = toPasteableUrl(ref.path) || ref.path;
    if (!base) return "";
    const q: string[] = [];
    if (ref.line && ref.line > 0) q.push("line=" + ref.line);
    if (ref.offset !== undefined && isFinite(ref.offset) && ref.offset >= 0) q.push("offset=" + Math.floor(ref.offset));
    else if (ref.column && isFinite(ref.column) && ref.column > 0) q.push("column=" + Math.floor(ref.column));
    if (ref.viewmode) q.push("viewmode=" + ref.viewmode);
    if (ref.t !== undefined && isFinite(ref.t)) q.push("t=" + fmtTime(ref.t));
    if (ref.end !== undefined && isFinite(ref.end) && ref.end > (ref.t || 0)) q.push("end=" + fmtTime(ref.end));
    if (ref.loop && ref.end !== undefined && ref.end > (ref.t || 0)) q.push("loop=1");
    let url = base;
    if (q.length > 0) url += (url.indexOf("?") >= 0 ? "&" : "?") + q.join("&");
    if (ref.anchor) url += "#" + ref.anchor;
    return url;
}

/** 生成 [label](url) 形式的 Markdown 链接(含空格/括号的 url 自动用 <...> 包裹) */
export function buildFileRefMd(ref: FileRef): string {
    const url = buildFileRefUrl(ref);
    if (!url) return "";
    const label = (ref.label || basename(ref.path) || ref.path).replace(/[[\]\\]/g, "\\$1");
    // 虚拟路径统一用 <...> 包裹:分支名/仓库路径可能含空格、括号等会截断 (...) 的字符,
    // 且与移动端复制行链接的产物保持一致
    const wrap = isRemotePath(ref.path) || urlNeedsAngleBracket(url);
    return wrap ? `[${label}](<${url}>)` : `[${label}](${url})`;
}

/**
 * 解析链接里蕴含的位置。
 * 接受 file:// 链接、带 query/hash 的裸路径,也接受纯路径(此时只有 path)。
 * URL 里的锚点可能是别的工具写的原文(非 slug),这里原样返回交给调用方匹配。
 */
export function parseFileRef(raw: string): FileRef | null {
    // 兼容旧版生成的 file:///gitee://... 坏链接:先还原成真正的虚拟路径
    const s = unwrapVirtualFileUrl(String(raw || "").trim());
    if (!s) return null;
    let anchor = "";
    let query = "";
    let core = s;

    const hi = core.indexOf("#");
    if (hi >= 0) {
        anchor = core.slice(hi + 1);
        core = core.slice(0, hi);
    }
    const qi = core.indexOf("?");
    if (qi >= 0) {
        query = core.slice(qi + 1);
        core = core.slice(0, qi);
    }
    const path = (fileUrlToPath(core) || core).replace(/\\/g, "/");
    if (!path) return null;

    const ref: FileRef = {path};
    if (anchor) {
        // 锚点可能是 percent-编码(别的工具生成),尝试解码一次
        let a = anchor;
        if (/%[0-9a-fA-F]{2}/.test(a)) {
            try { a = decodeURIComponent(a); } catch { /* 保持原样 */ }
        }
        ref.anchor = a;
    }
    if (query) {
        const params = new URLSearchParams(query);
        const line = Number(params.get("line"));
        if (isFinite(line) && line > 0) ref.line = Math.floor(line);
        const column = Number(params.get("column"));
        if (isFinite(column) && column > 0) ref.column = Math.floor(column);
        const offsetRaw = params.get("offset");
        if (offsetRaw !== null && offsetRaw !== "") {
            const offset = Number(offsetRaw);
            if (isFinite(offset) && offset >= 0) ref.offset = Math.floor(offset);
        }
        const viewmode = normalizeFileRefViewMode(params.get("viewmode") || "");
        if (viewmode) ref.viewmode = viewmode;
        const t = parseTime(params.get("t") || "");
        if (t !== undefined) ref.t = t;
        const end = parseTime(params.get("end") || "");
        if (end !== undefined && end > (ref.t ?? 0)) {
            ref.end = end;
            ref.loop = params.get("loop") === "1";
        }
        // 兼容 #t=12.5 这种常见的媒体时间锚点写法
        const anchorT = /^(?:t=)?([\d.:]+)$/.exec(anchor || "");
        if (t === undefined && anchorT) {
            const av = parseTime(anchorT[1]);
            if (av !== undefined) ref.t = av;
        }
    }
    return (ref.anchor || ref.line || ref.column || ref.offset !== undefined || ref.viewmode || ref.t !== undefined) ? ref : null;
}

/** 剥掉位置片段,只留文件路径(给 openFileTab 用) */
export function stripFileRef(raw: string): string {
    const s = unwrapVirtualFileUrl(String(raw || "").trim());
    const cut = s.search(/[?#]/);
    const core = cut >= 0 ? s.slice(0, cut) : s;
    return (fileUrlToPath(core) || core).replace(/\\/g, "/");
}

// ===== 待消费的位置(打开文件时一次性生效)=====
// 只有位置信息才进队列:路径本身由页签 data 携带,不必重复。
const pending = new Map<string, FileRef>();

function keyOf(path: string): string {
    return String(path || "").replace(/\\/g, "/");
}

/** 登记待生效的位置(下一次打开/复用该文件的页签时消费) */
export function setPendingRef(path: string, ref: FileRef): void {
    const k = keyOf(path);
    if (!k) return;
    pending.set(k, {...ref, path: k});
}

/** 只看不删:打开入口要先判断是复用页签还是新建页签 */
export function peekPendingRef(path: string): FileRef | null {
    return pending.get(keyOf(path)) || null;
}

/** 取出并删除 */
export function consumePendingRef(path: string): FileRef | null {
    const k = keyOf(path);
    const ref = pending.get(k);
    if (ref) pending.delete(k);
    return ref || null;
}
