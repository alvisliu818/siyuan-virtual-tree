import "quill/dist/quill.snow.css";
import JSZip from "jszip";
import {Dialog, showMessage} from "siyuan";
import {readBinaryFile, writeBinaryFile} from "../api/file";
import {OfficeEngine} from "./types";
import {OfficeAnnotations} from "./annotations";

// mammoth 默认只转换正文,会丢弃「页面页眉/页脚」里的内容。很多文档的标题/抬头就放在页眉里,
// 导致「标题内容没有显示 / 内容显示不完整」。这里额外从 docx 包里抽取页眉页脚文本,
// 以只读面板的形式展示在编辑器上下方(不进入 Quill 模型,保存时不会写回正文)。
// 标题样式映射:英文 + 中文(中文 Word 默认样式名为「标题 1」..「标题 6」)。
// 不映射时 mammoth 会把它们当成普通段落,标题既不变大也不作为标题呈现。
const HEADING_STYLE_MAP: string[] = [
    "p[style-name='Heading 1'] => h1:fresh",
    "p[style-name='Heading 2'] => h2:fresh",
    "p[style-name='Heading 3'] => h3:fresh",
    "p[style-name='Heading 4'] => h4:fresh",
    "p[style-name='Heading 5'] => h5:fresh",
    "p[style-name='Heading 6'] => h6:fresh",
    "p[style-name='标题 1'] => h1:fresh",
    "p[style-name='标题 2'] => h2:fresh",
    "p[style-name='标题 3'] => h3:fresh",
    "p[style-name='标题 4'] => h4:fresh",
    "p[style-name='标题 5'] => h5:fresh",
    "p[style-name='标题 6'] => h6:fresh",
];

function decodeXmlEntities(s: string): string {
    return s
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&amp;/g, "&");
}

// 从 docx(zip)里抽取所有页眉 / 页脚的文本段落(仅展示用)
async function extractHeaderFooterText(buf: ArrayBuffer): Promise<{header: string[]; footer: string[]}> {
    try {
        const zip = await JSZip.loadAsync(buf);
        const names = Object.keys(zip.files);
        const headerFiles = names.filter((n) => /^word\/header\d*\.xml$/i.test(n));
        const footerFiles = names.filter((n) => /^word\/footer\d*\.xml$/i.test(n));

        const collect = async (files: string[]): Promise<string[]> => {
            const paras: string[] = [];
            for (const f of files) {
                const xml = await zip.files[f].async("string");
                let doc: Document;
                try {
                    doc = new DOMParser().parseFromString(xml, "application/xml");
                } catch {
                    continue;
                }
                const pNodes = Array.from(doc.getElementsByTagName("w:p"));
                for (const p of pNodes) {
                    const tNodes = Array.from(p.getElementsByTagName("w:t"));
                    const text = tNodes
                        .map((t) => decodeXmlEntities(t.textContent || ""))
                        .join("")
                        .trim();
                    if (text) paras.push(text);
                }
            }
            return paras;
        };

        return {header: await collect(headerFiles), footer: await collect(footerFiles)};
    } catch {
        return {header: [], footer: []};
    }
}

// 中文数字 → 级别
const ZH_NUM_LEVEL: Record<string, number> = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6};

// 从 styles.xml 动态生成标题样式映射。很多中文文档(尤其 WPS / 教程模板)的标题样式
// 不叫「Heading N」,而是「一级标题」「二级标题」等自定义名,mammoth 默认映射不上,
// 导致标题被当普通段落渲染(「标题内容没有显示」)。识别两类信号:
// 1) 样式带 w:outlineLvl(大纲级别,语义上就是标题)→ 映射为对应级别的 h1-h6;
// 2) 样式名匹配「N级标题」/「标题 N」/「Heading N」→ 映射为 hN。
async function buildHeadingStyleMap(buf: ArrayBuffer): Promise<string[]> {
    const map: string[] = [];
    try {
        const zip = await JSZip.loadAsync(buf);
        const stylesFile = zip.file("word/styles.xml");
        if (!stylesFile) return map;
        const xml = await stylesFile.async("string");
        const blocks = xml.split(/<w:style[\s>]/).slice(1);
        for (const raw of blocks) {
            const block = "<w:style " + raw.split("</w:style>")[0];
            const nameMatch = block.match(/<w:name w:val="([^"]+)"/);
            if (!nameMatch) continue;
            const name = nameMatch[1];
            if (name.includes("'")) continue; // 名字含引号无法安全写入 styleMap,跳过
            let level = 0;
            const outline = block.match(/<w:outlineLvl w:val="(\d+)"/);
            if (outline) {
                level = Number(outline[1]) + 1;
            } else {
                const m1 = name.match(/^(?:heading|标题)\s*([1-6])$/i);
                const m2 = name.match(/^([一二三四五六])级标题$/);
                if (m1) level = Number(m1[1]);
                else if (m2) level = ZH_NUM_LEVEL[m2[1]] || 0;
            }
            if (level >= 1 && level <= 6) {
                map.push(`p[style-name='${name}'] => h${level}:fresh`);
            }
        }
    } catch {
        // 解析失败不影响主流程
    }
    return map;
}

// EMF/WMF 是 Word 矢量图格式,浏览器不能渲染;mammoth 默认把所有图片 base64 内联,
// 一份带多张 EMF 的文档会让 HTML 膨胀到几十上百 MB,编辑器直接卡死/截断
// (「内容显示不完整」)。这里跳过这两类不可显示的图片,其余图片保持内联。
function makeConvertImage(mammoth: any) {
    try {
        if (!mammoth?.images?.imgElement) return undefined;
        return mammoth.images.imgElement((el: any) => {
            const type = String(el?.contentType || "");
            if (/emf|wmf/i.test(type)) {
                return Promise.resolve({});
            }
            return el.readAsBase64String().then((b64: string) => ({
                src: "data:" + type + ";base64," + b64,
            }));
        });
    } catch {
        return undefined;
    }
}

// 文档引擎:.docx → HTML(mammoth) → Quill 富文本编辑 → HTML → .docx(docx)
// 说明:往返转换会有一定格式损耗(复杂版式、页眉页脚、图片等不保留),正文内容与
// 基础格式(标题/粗斜体/下划线/删除线/列表/链接/表格)可正常往返。

// 行内样式上下文
interface InlineCtx {
    bold?: boolean;
    italics?: boolean;
    underline?: boolean;
    strike?: boolean;
    subScript?: boolean;
    superScript?: boolean;
    color?: string;
    background?: string;
    font?: string;
    size?: number;
}

const EMPTY_INLINE: InlineCtx = {};

function cssTextToMap(style: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of String(style || "").split(";")) {
        const idx = part.indexOf(":");
        if (idx < 0) continue;
        out[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
    }
    return out;
}

function normalizeCssColor(raw: string): string {
    const s = String(raw || "").trim().toLowerCase();
    if (!s) return "";
    if (/^#[0-9a-f]{3}$/.test(s)) return "#" + s.slice(1).split("").map(c => c + c).join("");
    if (/^#[0-9a-f]{6}$/.test(s)) return s;
    const rgb = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(s);
    if (rgb) return "#" + [rgb[1], rgb[2], rgb[3]].map(n => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0")).join("");
    const named: Record<string, string> = {black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00", gray: "#808080", grey: "#808080"};
    return named[s] || "";
}

function cssFontSizeToHalfPoints(raw: string): number | undefined {
    const m = /^([\d.]+)\s*(pt|px)?$/i.exec(String(raw || "").trim());
    if (!m) return undefined;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    const pt = (m[2] || "px").toLowerCase() === "pt" ? n : n * 0.75;
    return Math.max(2, Math.min(400, Math.round(pt * 2)));
}

function decodeDataUrlImage(src: string): {data: Uint8Array; type: string} | null {
    const m = /^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(src || "").trim());
    if (!m) return null;
    try {
        const bin = atob(m[2].replace(/\s+/g, ""));
        const data = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
        const ext = m[1].toLowerCase();
        const type = ext === "jpg" ? "jpeg" : ext === "svg+xml" ? "svg" : ext;
        if (type === "svg") return null;
        return {data, type};
    } catch {
        return null;
    }
}

function makeRunOpts(ctx: InlineCtx, D: any): Record<string, any> {
    const opts: Record<string, any> = {
        bold: ctx.bold || undefined,
        italics: ctx.italics || undefined,
        underline: ctx.underline ? {} : undefined,
        strike: ctx.strike || undefined,
        superScript: ctx.superScript || undefined,
        subScript: ctx.subScript || undefined,
        color: ctx.color ? ctx.color.replace(/^#/, "") : undefined,
        font: ctx.font || undefined,
        size: ctx.size || undefined,
    };
    if (ctx.background) {
        try {
            opts.shading = {type: D.ShadingType.CLEAR, fill: ctx.background.replace(/^#/, ""), color: "auto"};
        } catch {
            opts.shading = {fill: ctx.background.replace(/^#/, "")};
        }
    }
    return opts;
}

// 行内节点 → TextRun/ImageRun 数组
function inlineRuns(nodes: ChildNode[], D: any, ctx: InlineCtx): any[] {
    const runs: any[] = [];
    for (const node of nodes) {
        if (node.nodeType === Node.TEXT_NODE) {
            const text = node.textContent || "";
            if (!text) continue;
            runs.push(new D.TextRun({text, ...makeRunOpts(ctx, D)}));
            continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const el = node as HTMLElement;
        const tag = el.tagName.toLowerCase();

        if (tag === "br") {
            runs.push(new D.TextRun({break: 1}));
            continue;
        }
        if (tag === "img") {
            const img = decodeDataUrlImage(el.getAttribute("src") || "");
            if (img) {
                const widthAttr = Number(el.getAttribute("width")) || Number((/width\s*:\s*([\d.]+)px/i.exec(el.getAttribute("style") || "") || [])[1]) || 420;
                const heightAttr = Number(el.getAttribute("height")) || Number((/height\s*:\s*([\d.]+)px/i.exec(el.getAttribute("style") || "") || [])[1]) || Math.round(widthAttr * 0.65);
                const scale = widthAttr > 620 ? 620 / widthAttr : 1;
                try {
                    runs.push(new D.ImageRun({
                        data: img.data,
                        type: img.type,
                        transformation: {width: Math.round(widthAttr * scale), height: Math.round(heightAttr * scale)},
                    }));
                } catch {
                    // 忽略无法写入的图片
                }
            }
            continue;
        }
        if (tag === "a") {
            const href = el.getAttribute("href") || "";
            const inner = inlineRuns(Array.from(el.childNodes), D, ctx);
            const children = inner.length ? inner : [new D.TextRun({text: el.textContent || "", ...makeRunOpts(ctx, D)})];
            if (/^(https?:|mailto:|ftp:)/i.test(href)) {
                runs.push(new D.ExternalHyperlink({link: href, children}));
            } else {
                runs.push(...children);
            }
            continue;
        }

        const next: InlineCtx = {...ctx};
        if (tag === "b" || tag === "strong") next.bold = true;
        else if (tag === "i" || tag === "em") next.italics = true;
        else if (tag === "u" || tag === "ins") next.underline = true;
        else if (tag === "s" || tag === "del" || tag === "strike") next.strike = true;
        else if (tag === "sup") next.superScript = true;
        else if (tag === "sub") next.subScript = true;
        else if (tag === "mark") next.background = "#ffff00";
        else if (tag === "font") {
            const c = normalizeCssColor(el.getAttribute("color") || "");
            if (c) next.color = c;
            if (el.getAttribute("face")) next.font = el.getAttribute("face") || undefined;
        }
        const styleMap = cssTextToMap(el.getAttribute("style") || "");
        if (styleMap["font-weight"] && /(bold|[6-9]00)/i.test(styleMap["font-weight"])) next.bold = true;
        if (styleMap["font-style"] === "italic") next.italics = true;
        if (/underline/.test(styleMap["text-decoration"] || "")) next.underline = true;
        if (/line-through/.test(styleMap["text-decoration"] || "")) next.strike = true;
        const color = normalizeCssColor(styleMap["color"] || "");
        if (color) next.color = color;
        const bg = normalizeCssColor(styleMap["background-color"] || styleMap["background"] || "");
        if (bg) next.background = bg;
        if (styleMap["font-family"]) next.font = styleMap["font-family"].replace(/["']/g, "").split(",")[0].trim();
        const size = cssFontSizeToHalfPoints(styleMap["font-size"] || "");
        if (size) next.size = size;
        if (/super/.test(styleMap["vertical-align"] || "")) next.superScript = true;
        if (/sub/.test(styleMap["vertical-align"] || "")) next.subScript = true;
        // Quill 的 class 风格
        const cls = el.className || "";
        const qf = /ql-font-([a-z0-9-]+)/.exec(cls)?.[1];
        if (qf && cls.includes("ql-font-")) next.font = el.classList.contains("ql-font-serif") ? "Times New Roman" : el.classList.contains("ql-font-monospace") ? "Courier New" : undefined;
        const qs = /ql-size-([a-z0-9]+)/.exec(cls)?.[1];
        if (qs) {
            const px: Record<string, number> = {small: 10, large: 18, huge: 28};
            const hp = px[qs] ? Math.round(px[qs] * 1.5) : cssFontSizeToHalfPoints(qs);
            if (hp) next.size = hp;
        }
        runs.push(...inlineRuns(Array.from(el.childNodes), D, next));
    }
    return runs;
}

function paragraphFormatOpts(el: HTMLElement, D: any): Record<string, any> {
    const opts: Record<string, any> = {};
    const sm = cssTextToMap(el.getAttribute("style") || "");
    const cls = el.className || "";
    const alignRaw = sm["text-align"] || (cls.match(/ql-align-(center|right|justify)/)?.[1] || "");
    const alignMap: Record<string, any> = {
        left: D.AlignmentType.LEFT, center: D.AlignmentType.CENTER, right: D.AlignmentType.RIGHT,
        justify: D.AlignmentType.JUSTIFIED, start: D.AlignmentType.START, end: D.AlignmentType.END,
    };
    if (alignRaw && alignMap[alignRaw]) opts.alignment = alignMap[alignRaw];
    const lh = sm["line-height"];
    if (lh) {
        const n = Number(lh);
        if (Number.isFinite(n) && n > 0) opts.spacing = {...(opts.spacing || {}), line: Math.round(n * 240)};
    }
    const ml = parseFloat(sm["margin-left"] || sm["padding-left"] || "");
    if (Number.isFinite(ml) && ml > 0) opts.indent = {...(opts.indent || {}), left: Math.round(ml * 15)};
    const ti = parseFloat(sm["text-indent"] || "");
    if (Number.isFinite(ti) && ti > 0) opts.indent = {...(opts.indent || {}), firstLine: Math.round(ti * 15)};
    if (el.classList.contains("ql-indent-1")) opts.indent = {...(opts.indent || {}), left: 720};
    else if (el.classList.contains("ql-indent-2")) opts.indent = {...(opts.indent || {}), left: 1440};
    else if (el.classList.contains("ql-indent-3")) opts.indent = {...(opts.indent || {}), left: 2160};
    return opts;
}

function tableToDocx(el: HTMLElement, D: any): any[] {
    const rows = Array.from((el as HTMLTableElement).rows || []);
    if (!rows.length) return [];
    const tableRows = rows.map(tr => {
        const cells = Array.from(tr.children).filter(c => {
            const t = c.tagName.toLowerCase();
            return t === "td" || t === "th";
        });
        return new D.TableRow({
            children: cells.map(cell => {
                const c = cell as HTMLElement;
                const kids = blockChildren(Array.from(c.childNodes), D, 0);
                const tcOpts: Record<string, any> = {
                    children: kids.length ? kids : [new D.Paragraph({children: [new D.TextRun({text: ""})]})],
                };
                const sm = cssTextToMap(c.getAttribute("style") || "");
                const bg = normalizeCssColor(c.getAttribute("bgcolor") || sm["background-color"] || sm["background"] || "");
                if (bg) {
                    try { tcOpts.shading = {type: D.ShadingType.CLEAR, fill: bg.replace(/^#/, ""), color: "auto"}; }
                    catch { tcOpts.shading = {fill: bg.replace(/^#/, "")}; }
                }
                const colspan = Number(c.getAttribute("colspan")) || 0;
                const rowspan = Number(c.getAttribute("rowspan")) || 0;
                if (colspan > 1) tcOpts.columnSpan = Math.min(50, colspan);
                if (rowspan > 1) tcOpts.rowSpan = Math.min(50, rowspan);
                if (c.tagName.toLowerCase() === "th") tcOpts.verticalAlign = D.VerticalAlign.CENTER;
                return new D.TableCell(tcOpts);
            }),
        });
    });
    return [new D.Table({rows: tableRows, width: {size: 100, type: D.WidthType.PERCENTAGE}})];
}

// 块级节点 → Paragraph / Table 数组
function blockChildren(nodes: ChildNode[], D: any, listLevel: number): any[] {
    const out: any[] = [];
    for (const node of nodes) {
        if (node.nodeType === Node.TEXT_NODE) {
            const t = (node.textContent || "").trim();
            if (t) out.push(new D.Paragraph({children: [new D.TextRun({text: t})]}));
            continue;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const el = node as HTMLElement;
        const tag = el.tagName.toLowerCase();

        if (/^h[1-6]$/.test(tag)) {
            const level = Number(tag.slice(1));
            const heading = D.HeadingLevel[`HEADING_${level}`];
            const runs = inlineRuns(Array.from(el.childNodes), D, EMPTY_INLINE);
            out.push(new D.Paragraph({
                heading,
                ...paragraphFormatOpts(el, D),
                children: runs.length ? runs : [new D.TextRun({text: ""})],
            }));
            continue;
        }
        if (el.classList.contains("syfe-doc-table-embed")) {
            const encoded = el.getAttribute("data-html") || "";
            let tableHtml = "";
            try { tableHtml = decodeURIComponent(encoded); } catch { tableHtml = encoded; }
            if (tableHtml) {
                const wrap = document.createElement("div");
                wrap.innerHTML = tableHtml;
                const tableEl = wrap.querySelector("table");
                if (tableEl) out.push(...tableToDocx(tableEl as HTMLElement, D));
            }
            continue;
        }
        if (el.classList.contains("syfe-doc-pagebreak")) {
            out.push(new D.Paragraph({children: [new D.PageBreak()]}));
            continue;
        }
        if (tag === "hr") {
            out.push(new D.Paragraph({
                border: {bottom: {color: "999999", space: 1, style: D.BorderStyle.SINGLE, size: 6}},
                children: [new D.TextRun({text: ""})],
            }));
            continue;
        }
        if (tag === "img") {
            const runs = inlineRuns([el], D, EMPTY_INLINE);
            out.push(new D.Paragraph({children: runs.length ? runs : [new D.TextRun({text: ""})]}));
            continue;
        }
        if (tag === "p" || tag === "blockquote" || tag === "pre" || tag === "address" || tag === "div" || tag === "section") {
            const hasBlockChild = Array.from(el.children).some(c => {
                const t = c.tagName.toLowerCase();
                return /^h[1-6]$/.test(t) || ["p", "div", "section", "ul", "ol", "table", "blockquote", "pre", "hr"].includes(t) || c.classList.contains("syfe-doc-table-embed");
            });
            if (hasBlockChild) {
                out.push(...blockChildren(Array.from(el.childNodes), D, listLevel));
                continue;
            }
            const runs = inlineRuns(Array.from(el.childNodes), D, EMPTY_INLINE);
            out.push(new D.Paragraph({
                ...paragraphFormatOpts(el, D),
                children: runs.length ? runs : [new D.TextRun({text: ""})],
            }));
            continue;
        }
        if (tag === "ul" || tag === "ol") {
            const items = Array.from(el.children).filter(c => c.tagName.toLowerCase() === "li");
            for (const li of items) {
                const runs = inlineRuns(Array.from(li.childNodes), D, EMPTY_INLINE);
                const opts: any = {
                    ...paragraphFormatOpts(li as HTMLElement, D),
                    children: runs.length ? runs : [new D.TextRun({text: ""})],
                };
                if (tag === "ul") {
                    opts.bullet = {level: listLevel};
                } else {
                    opts.numbering = {reference: "syfe-ordered-list", level: listLevel};
                }
                out.push(new D.Paragraph(opts));
                // 嵌套列表
                const nested = Array.from(li.children).filter(c => {
                    const t = c.tagName.toLowerCase();
                    return t === "ul" || t === "ol";
                });
                if (nested.length) out.push(...blockChildren(nested, D, listLevel + 1));
            }
            continue;
        }
        if (tag === "table") {
            const rows = Array.from((el as HTMLTableElement).rows || []);
            if (rows.length) out.push(...tableToDocx(el, D));
            continue;
        }
        if (tag === "br") {
            out.push(new D.Paragraph({children: [new D.TextRun({text: ""})]}));
            continue;
        }
        if (tag === "script" || tag === "style") continue;
        // 其他容器:递归展开
        out.push(...blockChildren(Array.from(el.childNodes), D, listLevel));
    }
    return out;
}

// HTML 字符串 → docx 的 Document
function htmlToDocxDocument(html: string, D: any, meta?: {header?: string[]; footer?: string[]; page?: any}): any {
    const container = document.createElement("div");
    container.innerHTML = html || "";
    let children = blockChildren(Array.from(container.childNodes), D, 0);
    if (!children.length) {
        children = [new D.Paragraph({children: [new D.TextRun({text: ""})]})];
    }
    const section: Record<string, any> = {children};
    const mkHF = (K: any, paras: string[]) => paras.length ? new K({
        children: paras.map(t => new D.Paragraph({children: [new D.TextRun({text: t})]})),
    }) : null;
    const header = meta?.header?.length ? mkHF(D.Header, meta.header) : null;
    const footer = meta?.footer?.length ? mkHF(D.Footer, meta.footer) : null;
    if (header) section.headers = {default: header};
    if (footer) section.footers = {default: footer};
    if (meta?.page) section.properties = {page: meta.page};
    return new D.Document({
        // 有序列表需要预定义编号配置
        numbering: {
            config: [
                {
                    reference: "syfe-ordered-list",
                    levels: [0, 1, 2, 3, 4].map(level => ({
                        level,
                        format: D.LevelFormat.DECIMAL,
                        text: "%" + (level + 1) + ".",
                        alignment: D.AlignmentType.START,
                    })),
                },
            ],
        },
        sections: [section],
    });
}

async function extractPageSetup(buf: ArrayBuffer): Promise<any | undefined> {
    try {
        const zip = await JSZip.loadAsync(buf);
        const f = zip.file("word/document.xml");
        if (!f) return undefined;
        const xml = await f.async("string");
        const pgSz = /<w:pgSz[^>]*w:w="(\d+)"[^>]*w:h="(\d+)"/.exec(xml);
        const pgMar = /<w:pgMar[^>]*w:top="(-?\d+)"[^>]*w:right="(-?\d+)"[^>]*w:bottom="(-?\d+)"[^>]*w:left="(-?\d+)"/.exec(xml);
        const out: any = {};
        if (pgSz) {
            const width = Number(pgSz[1]);
            const height = Number(pgSz[2]);
            if (width > 0 && height > 0) out.size = {width, height, orientation: width > height ? "landscape" : "portrait"};
        }
        if (pgMar) {
            out.margin = {top: Number(pgMar[1]), right: Number(pgMar[2]), bottom: Number(pgMar[3]), left: Number(pgMar[4])};
        }
        return Object.keys(out).length ? out : undefined;
    } catch {
        return undefined;
    }
}

export async function createDocumentEngine(
    path: string,
    onDirtyChange: (dirty: boolean) => void,
): Promise<OfficeEngine> {
    const buf = await readBinaryFile(path);

    // 抽取页眉/页脚文本(只读展示并写回新 docx 的页眉页脚)
    const hf = await extractHeaderFooterText(buf);
    const pageSetup = await extractPageSetup(buf);

    // 动态识别文档自定义标题样式(如「一级标题」),避免标题被渲染成普通段落
    const dynamicStyleMap = await buildHeadingStyleMap(buf);

    // mammoth:docx → HTML(正文)
    // 注意:convertToHtml 的签名是 (input, options),styleMap/convertImage 必须放在第二个
    // 参数里,混进第一个参数会被静默忽略
    const mammothMod: any = await import("mammoth/mammoth.browser.js");
    const mammoth = mammothMod.default || mammothMod;
    const convertImage = makeConvertImage(mammoth);
    const converted = await mammoth.convertToHtml(
        {arrayBuffer: buf},
        {
            styleMap: [...HEADING_STYLE_MAP, ...dynamicStyleMap],
            includeDefaultStyleMap: true,
            ...(convertImage ? {convertImage} : {}),
        },
    );
    const initialHTML: string = converted?.value || "";

    // Quill:富文本编辑
    const quillMod: any = await import("quill");
    const Quill = quillMod.default || quillMod;
    const Parchment = Quill.import("parchment");
    const BlockEmbed = Quill.import("blots/block/embed");
    if (Parchment?.StyleAttributor) {
        try {
            const LineHeight = new Parchment.StyleAttributor("lineheight", "line-height", {scope: Parchment.Scope.BLOCK});
            Quill.register(LineHeight, true);
        } catch { /* 已注册 */ }
    }
    class SyfePageBreakBlot extends BlockEmbed {
        static blotName = "syfe-pagebreak";
        static tagName = "DIV";
        static className = "syfe-doc-pagebreak";
    }
    class SyfeHrBlot extends BlockEmbed {
        static blotName = "syfe-hr";
        static tagName = "HR";
    }
    class SyfeTableBlot extends BlockEmbed {
        static blotName = "syfe-table";
        static tagName = "DIV";
        static className = "syfe-doc-table-embed";
        static create(value: any): any {
            const node = super.create(value) as HTMLElement;
            let html = typeof value === "string" ? value : String(value?.html || "");
            node.setAttribute("data-html", encodeURIComponent(html));
            node.innerHTML = `<div class="syfe-doc-table-embed__wrap"><table>${html}</table></div>`;
            return node;
        }
        static value(node: HTMLElement): string {
            try { return decodeURIComponent(node.getAttribute("data-html") || ""); } catch { return node.getAttribute("data-html") || ""; }
        }
    }
    Quill.register(SyfePageBreakBlot, true);
    Quill.register(SyfeHrBlot, true);
    Quill.register(SyfeTableBlot, true);

    const openTableDialog = (existingHtml: string | null, onApply: (html: string) => void) => {
        const tmp = document.createElement("div");
        if (existingHtml) tmp.innerHTML = existingHtml;
        const existingTable = tmp.querySelector("table");
        const rows0 = existingTable?.rows.length || 3;
        const cols0 = existingTable?.rows[0]?.children.length || 3;
        const dlg = new Dialog({
            title: "编辑表格",
            width: "620px",
            height: "auto",
            content: `<div class="syfe-doc-table-dialog">
                <div class="syfe-extra-inline" style="margin-bottom:8px;gap:8px;align-items:center">
                    <label>行 <input class="b3-text-field" id="syfe-doctbl-rows" type="number" min="1" max="30" value="${rows0}" style="width:64px"></label>
                    <label>列 <input class="b3-text-field" id="syfe-doctbl-cols" type="number" min="1" max="12" value="${cols0}" style="width:64px"></label>
                    <button type="button" class="b3-button b3-button--outline" id="syfe-doctbl-rebuild">重建网格</button>
                </div>
                <div id="syfe-doctbl-grid" class="syfe-doc-table-dialog__grid" contenteditable="true"></div>
                <div class="syfe-extra-inline" style="margin-top:10px;justify-content:flex-end;gap:8px">
                    <button type="button" class="b3-button b3-button--text" id="syfe-doctbl-cancel">取消</button>
                    <button type="button" class="b3-button b3-button--outline" id="syfe-doctbl-ok">应用表格</button>
                </div>
            </div>`,
        });
        const grid = dlg.element.querySelector("#syfe-doctbl-grid") as HTMLElement;
        const buildGrid = (r: number, c: number, keep = false) => {
            const oldCells: string[][] = [];
            if (keep && grid.querySelector("table")) {
                Array.from(grid.querySelectorAll("tr")).forEach(tr => oldCells.push(Array.from(tr.children).map(td => (td as HTMLElement).innerText.replace(/\n/g, "<br>"))));
            }
            let html = `<table border="1" cellpadding="4" style="border-collapse:collapse;width:100%">`;
            for (let i = 0; i < r; i++) {
                html += "<tr>";
                for (let j = 0; j < c; j++) html += `<td contenteditable="true" style="min-width:60px;padding:4px">${oldCells[i]?.[j] || ""}</td>`;
                html += "</tr>";
            }
            html += "</table>";
            grid.innerHTML = html;
        };
        if (existingTable) grid.innerHTML = existingTable.outerHTML;
        else buildGrid(rows0, cols0);
        dlg.element.querySelector("#syfe-doctbl-rebuild")?.addEventListener("click", () => {
            const r = Math.max(1, Math.min(30, Number((dlg.element.querySelector("#syfe-doctbl-rows") as HTMLInputElement).value) || 3));
            const c = Math.max(1, Math.min(12, Number((dlg.element.querySelector("#syfe-doctbl-cols") as HTMLInputElement).value) || 3));
            buildGrid(r, c, true);
        });
        dlg.element.querySelector("#syfe-doctbl-cancel")?.addEventListener("click", () => dlg.destroy());
        dlg.element.querySelector("#syfe-doctbl-ok")?.addEventListener("click", () => {
            const table = grid.querySelector("table");
            if (!table) { dlg.destroy(); return; }
            onApply(table.outerHTML);
            dlg.destroy();
        });
    };

    const root = document.createElement("div");
    root.className = "syfe-office syfe-office--doc";
    // 正文编辑区 + 右侧标注栏的横向布局;页眉/页脚仍横跨整个 root
    const main = document.createElement("div");
    main.className = "syfe-office__main";
    const editorEl = document.createElement("div");
    editorEl.className = "syfe-office__doc-editor";
    main.appendChild(editorEl);
    root.appendChild(main);

    const FONT_WHITELIST = ["", "宋体", "微软雅黑", "黑体", "楷体", "Arial", "Times New Roman", "Courier New"];
    const SIZE_WHITELIST = ["", "10px", "12px", "14px", "16px", "18px", "20px", "24px", "28px", "32px", "48px"];
    const quill = new Quill(editorEl, {
        theme: "snow",
        placeholder: "开始编辑文档…",
        formats: ["header", "bold", "italic", "underline", "strike", "color", "background", "font", "size", "script", "align", "indent", "list", "blockquote", "code-block", "link", "lineheight", "image", "syfe-table", "syfe-pagebreak", "syfe-hr"],
        modules: {
            toolbar: {
                container: [
                    [{header: [1, 2, 3, 4, 5, 6, false]}],
                    [{font: FONT_WHITELIST}, {size: SIZE_WHITELIST}],
                    ["bold", "italic", "underline", "strike", {script: "sub"}, {script: "super"}],
                    [{color: []}, {background: []}],
                    [{align: []}, {indent: "-1"}, {indent: "+1"}],
                    [{list: "ordered"}, {list: "bullet"}],
                    ["link", "blockquote", "code-block"],
                    ["image", "table", "pagebreak", "hr"],
                    ["clean"],
                ],
                handlers: {
                    table: () => {
                        const range = quill.getSelection(true);
                        const idx = range ? range.index : Math.max(0, quill.getLength() - 1);
                        openTableDialog(null, html => {
                            quill.insertEmbed(idx, "syfe-table", html, "user");
                            quill.setSelection(idx + 1, 0, "silent");
                        });
                    },
                    pagebreak: () => {
                        const range = quill.getSelection(true);
                        quill.insertEmbed(range ? range.index : Math.max(0, quill.getLength() - 1), "syfe-pagebreak", "", "user");
                        quill.setSelection((range ? range.index : quill.getLength()) + 1, 0, "silent");
                    },
                    hr: () => {
                        const range = quill.getSelection(true);
                        quill.insertEmbed(range ? range.index : Math.max(0, quill.getLength() - 1), "syfe-hr", "", "user");
                        quill.setSelection((range ? range.index : quill.getLength()) + 1, 0, "silent");
                    },
                },
            },
        },
    });

    // 自定义格式条：任意 HEX 文字色/背景色与行距（Quill 内置调色板有限）
    const fmtBar = document.createElement("div");
    fmtBar.className = "syfe-doc-fmtbar";
    fmtBar.innerHTML = `<label>文字色 <input type="color" data-docfmt="color" value="#222222"></label>
        <label>背景色 <input type="color" data-docfmt="background" value="#fff3a8"></label>
        <label>行距 <select class="b3-select" data-docfmt="lineheight"><option value="">默认</option><option value="1">1.0</option><option value="1.15">1.15</option><option value="1.5">1.5</option><option value="2">2.0</option></select></label>
        <button type="button" class="b3-button b3-button--text" data-docfmt="clearBg">清除背景</button>`;
    fmtBar.addEventListener("input", (ev) => {
        const target = ev.target as HTMLInputElement | HTMLSelectElement;
        const kind = (target as HTMLElement).dataset.docfmt || "";
        if (kind === "color") quill.format("color", target.value, "user");
        else if (kind === "background") quill.format("background", target.value, "user");
        else if (kind === "lineheight" && target.value) quill.format("lineheight", target.value, "user");
    });
    fmtBar.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-docfmt='clearBg']");
        if (btn) quill.format("background", false, "user");
    });
    const qlEditor = editorEl.querySelector(".ql-editor");
    if (qlEditor) editorEl.insertBefore(fmtBar, qlEditor);
    else editorEl.appendChild(fmtBar);

    // 点击表格嵌入块重新编辑
    quill.root.addEventListener("click", (ev: MouseEvent) => {
        const embed = (ev.target as HTMLElement)?.closest?.(".syfe-doc-table-embed") as HTMLElement | null;
        if (!embed) return;
        const blot: any = quill.scroll?.descendants?.((b: any) => b?.dom === embed)?.[0];
        if (!blot) return;
        const idx = quill.getIndex(blot);
        const oldHtml = SyfeTableBlot.value(embed);
        openTableDialog(oldHtml, html => {
            quill.deleteText(idx, 1, "user");
            quill.insertEmbed(idx, "syfe-table", html, "user");
        });
    });

    let dirty = false;
    let loading = true;
    if (initialHTML) {
        try {
            quill.clipboard.dangerouslyPasteHTML(0, initialHTML);
        } catch {
            quill.root.innerHTML = initialHTML;
        }
    }

    // 页眉/页脚:只读面板,放在工具栏下方与编辑区下方(不进入 Quill 模型)
    const buildPanel = (paras: string[], cls: string, label: string): HTMLElement | null => {
        if (!paras.length) return null;
        const panel = document.createElement("div");
        panel.className = cls;
        panel.setAttribute("data-label", label);
        panel.innerHTML = paras.map((t) => `<p>${t}</p>`).join("");
        return panel;
    };
    const headerPanel = buildPanel(hf.header, "syfe-docx-header-panel", "页眉");
    const footerPanel = buildPanel(hf.footer, "syfe-docx-footer-panel", "页脚");
    if (headerPanel) root.insertBefore(headerPanel, main);
    if (footerPanel) root.appendChild(footerPanel);

    // 标注层:正文用 quill.root 定位文字,高亮画在 editorEl 上(层级高于 ql-editor)。
    // 不往 Quill 模型里塞节点,保存 docx 时不会被当成正文。
    // ql-editor 自己滚动,scroll 事件会触发重算,所以这里只做 viewport 坐标换算。
    const annotations = new OfficeAnnotations({
        path,
        host: main,
        targets: [
            {
                key: "word",
                label: "正文",
                root: quill.root as HTMLElement,
                overlay: editorEl,
                toOverlayRect: (r) => {
                    const host = editorEl.getBoundingClientRect();
                    return {
                        x: r.left - host.left + editorEl.scrollLeft,
                        y: r.top - host.top + editorEl.scrollTop,
                        w: r.width,
                        h: r.height,
                    };
                },
            },
        ],
    });
    await annotations.load();
    quill.on("text-change", () => annotations.refresh());

    const onChange = () => {
        if (loading) return;
        if (!dirty) {
            dirty = true;
            onDirtyChange(true);
        }
    };
    quill.on("text-change", onChange);
    loading = false;

    return {
        root,
        editable: true,
        isDirty: () => dirty,
        onDirtyChange: () => {},
        toolbarActions: [annotations.getToolbarAction()],
        async save() {
            const html: string =
                typeof quill.getSemanticHTML === "function" ? quill.getSemanticHTML() : quill.root.innerHTML;
            const D: any = await import("docx");
            const doc = htmlToDocxDocument(html, D, {header: hf.header, footer: hf.footer, page: pageSetup});
            const out = (await D.Packer.toArrayBuffer(doc)) as ArrayBuffer;
            await writeBinaryFile(path, out);
            dirty = false;
            onDirtyChange(false);
        },
        resize() {
            // 引擎创建时 root 还没挂到 document,Range.getClientRects 是 0;
            // office-tab 挂载后会在 rAF 里调用 resize,此时再画一次高亮。
            annotations.refresh();
        },
        dispose() {
            try {
                quill.off("text-change", onChange);
            } catch {
                // 忽略
            }
            annotations.dispose();
            root.innerHTML = "";
        },
    };
}
