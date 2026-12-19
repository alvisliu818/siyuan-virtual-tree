// Draw.io 剩余上游能力：```drawio 代码块 ↔ .drawio 文件互转、新建位置/格式
// 与双格式（.drawio.svg / .drawio.png）路径约定。全部为纯函数，便于测试。
import {basename, dirname} from "./path";
import {EMPTY_DRAWIO_XML} from "./drawio";

export interface DrawioBlockExtraction {
    /** 0-based 起始（开围栏）行号 */
    startLine: number;
    /** 0-based 结束（闭围栏）行号；未闭合时为文末最后一行 */
    endLine: number;
    body: string;
    fileContent: string;
}

export interface DrawioEmbedConversion {
    /** 0-based 行号 */
    line: number;
    startCh: number;
    endCh: number;
    linkPath: string;
    hasTextBefore: boolean;
    hasTextAfter: boolean;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*(?:drawio|draw\.io)(?:\s+.*)?$/i;
const FENCE_ANY = /^ {0,3}(`{3,}|~{3,})/;
const EMBED_RE = /!\[\[\s*([^\][#|\n]+\.(?:drawio(?:\.(?:svg|png))?|dio))\s*(#[^\]|\n]*)?(\|[^\]\n]*)?\]\]/i;

function closeFenceRegex(marker: string): RegExp {
    const ch = marker[0] === "~" ? "~" : "`";
    return new RegExp(`^ {0,3}${ch}{${marker.length},}\\s*$`);
}

/** 在 Markdown 文本里找包含 cursorLine（0-based）的 ```drawio 围栏块。 */
export function findDrawioBlockExtraction(doc: string, cursorLine: number): DrawioBlockExtraction | null {
    const text = String(doc ?? "").replace(/\r\n?/g, "\n");
    const lines = text.split("\n");
    const cursor = Math.max(0, Math.min(lines.length - 1, Math.floor(Number(cursorLine) || 0)));
    for (let i = 0; i < lines.length; i++) {
        const open = FENCE_OPEN.exec(lines[i]);
        if (open) {
            const closeRe = closeFenceRegex(open[1]);
            let end = lines.length - 1;
            for (let j = i + 1; j < lines.length; j++) {
                if (closeRe.test(lines[j])) {
                    end = j;
                    break;
                }
            }
            if (cursor >= i && cursor <= end) {
                const body = lines.slice(i + 1, end).join("\n");
                return {
                    startLine: i,
                    endLine: end,
                    body,
                    fileContent: body.trim() === "" ? EMPTY_DRAWIO_XML : body,
                };
            }
            i = end;
            continue;
        }
        // 跳过非 drawio 围栏，避免把其中出现的 ```drawio 文本误判为块
        const any = FENCE_ANY.exec(lines[i]);
        if (any) {
            const closeRe = closeFenceRegex(any[1]);
            for (let j = i + 1; j < lines.length; j++) {
                if (closeRe.test(lines[j])) {
                    i = j;
                    break;
                }
            }
        }
    }
    return null;
}

/** 在 Markdown 文本的指定行找第一个 ![[x.drawio(#Page)?(|alias)?]] 嵌入。 */
export function findDrawioEmbedConversion(doc: string, cursorLine: number): DrawioEmbedConversion | null {
    const lines = String(doc ?? "").replace(/\r\n?/g, "\n").split("\n");
    const cursor = Math.max(0, Math.min(lines.length - 1, Math.floor(Number(cursorLine) || 0)));
    const line = lines[cursor];
    if (line === undefined) return null;
    const m = EMBED_RE.exec(line);
    if (!m) return null;
    const startCh = m.index;
    const endCh = startCh + m[0].length;
    return {
        line: cursor,
        startCh,
        endCh,
        linkPath: String(m[1] || "").trim(),
        hasTextBefore: line.slice(0, startCh).trim() !== "",
        hasTextAfter: line.slice(endCh).trim() !== "",
    };
}

/** 把嵌入替换为围栏代码块；若嵌入与其它文字同行则两侧补换行，保证围栏独占一行。 */
export function buildDrawioBlockReplacementText(xml: string, conv: DrawioEmbedConversion): string {
    const body = String(xml ?? "").replace(/\r\n?/g, "\n").trimEnd();
    const block = body.trim() === "" ? "```drawio\n```" : "```drawio\n" + body + "\n```";
    return (conv.hasTextBefore ? "\n" : "") + block + (conv.hasTextAfter ? "\n" : "");
}

/** 把文档中的行区间 [startLine, endLine]（含）替换为 replacementLine，返回新文档。 */
export function replaceDrawioLines(doc: string, startLine: number, endLine: number, replacement: string): string {
    const lines = String(doc ?? "").replace(/\r\n?/g, "\n").split("\n");
    lines.splice(startLine, endLine - startLine + 1, ...replacement.split("\n"));
    return lines.join("\n");
}

/** 用代码块替换某一行内嵌占位（可能同行还有其它文字）。 */
export function replaceDrawioEmbedLine(doc: string, conv: DrawioEmbedConversion, blockText: string): string {
    const lines = String(doc ?? "").replace(/\r\n?/g, "\n").split("\n");
    const line = lines[conv.line] ?? "";
    lines.splice(conv.line, 1, ...(line.slice(0, conv.startCh) + blockText + line.slice(conv.endCh)).split("\n"));
    return lines.join("\n");
}

/** 生成唯一图表路径：<note> diagram.drawio / 2 / 3…；exists 接受完整路径。 */
export function uniqueDrawioDiagramPath(
    folder: string,
    noteBasename: string,
    ext: string,
    exists: (path: string) => boolean,
): string {
    const cleanFolder = String(folder || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const stem = String(noteBasename || "note").replace(/\.(?:md|markdown)$/i, "").replace(/[\\/:*?"<>|]+/g, "_").trim() || "note";
    const suffix = /^\.[A-Za-z0-9.]+$/.test(ext) ? ext : `.${ext || "drawio"}`;
    for (let n = 1; n < 1000; n++) {
        const name = `${stem} diagram${n > 1 ? ` ${n}` : ""}${suffix}`;
        const full = cleanFolder ? `${cleanFolder}/${name}` : name;
        if (!exists(full)) return full;
    }
    return `${cleanFolder ? cleanFolder + "/" : ""}${stem} diagram ${Date.now()}${suffix}`;
}

/** 新建图表的格式后缀。 */
export function drawioExtensionForFormat(format: string): ".drawio" | ".drawio.svg" | ".drawio.png" {
    if (format === "svg") return ".drawio.svg";
    if (format === "png") return ".drawio.png";
    return ".drawio";
}

/** 给用户输入的名称补齐 / 纠正 Draw.io 后缀。 */
export function ensureDrawioFileName(rawName: string, format: string): string {
    let name = String(rawName || "").trim().replace(/\\/g, "/").replace(/^\/+/, "") || "diagram";
    const ext = drawioExtensionForFormat(format);
    if (/\.drawio\.(?:svg|png)$/i.test(name)) {
        return name.replace(/\.drawio\.(?:svg|png)$/i, ext);
    }
    name = name.replace(/\.(?:drawio|dio|svg|png)$/i, "");
    return name + ext;
}

/** 新图表的保存目录（内核路径 /data/...）。 */
export function resolveNewDrawioFolder(
    location: string,
    fixedFolder: string,
    notePath: string,
    fallbackRoot = "/data",
): string {
    if (location === "current" && notePath) {
        return dirname(String(notePath).replace(/\\/g, "/")) || fallbackRoot;
    }
    if (location === "fixed") {
        const clean = String(fixedFolder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (clean) {
            if (/^[A-Za-z]:\//.test(clean)) return clean;
            return `/data/${clean}`;
        }
    }
    return fallbackRoot;
}

/** 计算在笔记中指向图表文件的嵌入目标：同目录用 ./name，其余用绝对路径。 */
export function drawioEmbedTarget(notePath: string, drawioPath: string): string {
    const noteNorm = String(notePath || "").replace(/\\/g, "/");
    const targetNorm = String(drawioPath || "").replace(/\\/g, "/");
    const sameDir = dirname(noteNorm).toLowerCase() === dirname(targetNorm).toLowerCase();
    if (sameDir) return `./${basename(targetNorm)}`;
    return targetNorm.startsWith("/") ? targetNorm : `/${targetNorm}`;
}

/** 给内嵌 Draw.io 的唯一可用路径拼接保留高度注释等前置行。 */
export function drawioEmbedMarkdown(notePath: string, drawioPath: string): string {
    return `![[${drawioEmbedTarget(notePath, drawioPath)}]]`;
}