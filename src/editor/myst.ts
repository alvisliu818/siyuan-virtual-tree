// MyST 指令的只读 HTML 渲染器（Obsidian myst-reader 的有界子集）
//
// 解析 ```{note} / :::{math} 这类围栏指令，把 admonition、math、code、
// figure/image、list-table、rubric、epigraph/pull-quote 转成 HTML。
// 不执行 notebook、不解析 Sphinx 域、不做跨文档编号；未知指令保留源码。
import Vditor from "vditor";
import {VDITOR_CDN} from "../utils/vditor-assets";
import {readTextFile} from "../api/file";
import {convertForObsidianRender} from "../utils/latex-delimiters";

export interface MystDirective {
    kind: "directive";
    name: string;
    argument: string;
    options: Record<string, string>;
    body: string;
    raw: string;
}

export interface MystText {
    kind: "text";
    raw: string;
}

export type MystBlock = MystDirective | MystText;

export interface MystRenderOptions {
    currentPath?: string;
    resolveImageSrc?: (src: string) => Promise<string | null>;
}

const ADMONITIONS: Record<string, string> = {
    admonition: "note", note: "note", tip: "tip", hint: "tip", important: "important",
    warning: "warning", caution: "warning", attention: "warning", danger: "danger",
    error: "failure", seealso: "info", todo: "todo", topic: "info", sidebar: "info",
};

const OPENING = /^ {0,3}(`{3,}|:{3,})\{([a-zA-Z][\w-]*)\}(?:[ \t]+(.*))?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const has = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function isClose(line: string, marker: string): boolean {
    const match = /^ {0,3}(`{3,}|:{3,}|~{3,})[ \t]*$/.exec(line);
    return !!match && match[1]![0] === marker[0] && match[1]!.length >= marker.length;
}

function fenceEnd(lines: string[], start: number, marker: string): number {
    for (let i = start + 1; i < lines.length; i++) {
        if (isClose(lines[i]!, marker)) return i;
    }
    return lines.length - 1;
}

function directiveEnd(lines: string[], start: number, marker: string, depth: number): number {
    if (depth > 32) return -1;
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i]!;
        if (isClose(line, marker)) return i;
        const child = OPENING.exec(line);
        if (child) {
            const end = directiveEnd(lines, i, child[1]!, depth + 1);
            if (end < 0) return -1;
            i = end;
        } else {
            const fence = FENCE.exec(line);
            if (fence) i = fenceEnd(lines, i, fence[1]!);
        }
    }
    return -1;
}

export function parseContent(source: string): Pick<MystDirective, "options" | "body"> {
    const lines = source.replace(/\r\n?/g, "\n").split("\n");
    const options: Record<string, string> = Object.create(null) as Record<string, string>;
    let index = 0;
    while (index < lines.length) {
        const option = /^\s*:([\w-]+):(?:[ \t]*(.*))?$/.exec(lines[index]!);
        if (!option) break;
        options[option[1]!] = option[2] ?? "";
        index++;
    }
    if (lines[index]?.trim() === "") index++;
    return {options, body: lines.slice(index).join("\n")};
}

export function parseMyst(source: string): MystBlock[] {
    const lines = source.replace(/\r\n?/g, "\n").split("\n");
    const blocks: MystBlock[] = [];
    let text: string[] = [];
    const flush = () => {
        if (text.length) blocks.push({kind: "text", raw: text.join("\n")});
        text = [];
    };
    let start = 0;
    if (lines[0] === "---") {
        const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)$/.test(line));
        if (end >= 0) {
            text.push(...lines.slice(0, end + 1));
            start = end + 1;
        }
    }
    for (let i = start; i < lines.length; i++) {
        const line = lines[i]!;
        const match = OPENING.exec(line);
        if (match) {
            const end = directiveEnd(lines, i, match[1]!, 0);
            if (end < 0) {
                text.push(...lines.slice(i));
                break;
            }
            flush();
            blocks.push({
                kind: "directive",
                name: match[2]!.toLowerCase(),
                argument: match[3]?.trim() ?? "",
                ...parseContent(lines.slice(i + 1, end).join("\n")),
                raw: lines.slice(i, end + 1).join("\n"),
            });
            i = end;
        } else {
            const code = FENCE.exec(line);
            if (code) {
                const end = fenceEnd(lines, i, code[1]!);
                text.push(...lines.slice(i, end + 1));
                i = end;
            } else text.push(line);
        }
    }
    flush();
    return blocks;
}

function escapeHTML(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeAttr(text: string): string {
    return escapeHTML(text).replace(/'/g, "&#39;");
}

function destination(value: string): string | null {
    const clean = value.trim();
    if (!clean || /[\u0000-\u0020<>"\\]/.test(clean.replace(/ /g, ""))) return null;
    const scheme = /^([a-z][\w+.-]*):/i.exec(clean)?.[1]?.toLowerCase();
    if (scheme && scheme !== "http" && scheme !== "https") return null;
    if (clean.startsWith("//")) return null;
    return encodeURI(clean).replace(/[()]/g, (char) => "%" + char.charCodeAt(0).toString(16));
}

function escapeText(text: string): string {
    return text.replace(/[\\[\]<>]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

export function transformRoles(source: string): string {
    const parts = source.split(/(`+[^`]*`+)/g);
    for (let i = 1; i < parts.length; i += 2) {
        const before = parts[i - 1]!;
        const role = /\{([\w:-]+)\}$/.exec(before);
        const token = /^`([^`\n]+)`$/.exec(parts[i]!);
        if (!role || !token) continue;
        const value = token[1]!;
        let rendered: string | null = null;
        switch (role[1]) {
            case "math": case "m": rendered = `$${value}$`; break;
            case "code": case "file": case "command": case "kbd": case "guilabel":
                rendered = "`" + value + "`"; break;
            case "ref": case "eq": case "numref": case "doc": {
                const explicit = /^(.*?)\s*<([^<>]+)>$/.exec(value);
                const target = explicit?.[2] ?? value;
                const label = explicit?.[1] ?? value;
                const url = destination(role[1] === "doc" ? target : "#" + target);
                if (url) rendered = `[${escapeText(label)}](${url})`;
                break;
            }
        }
        if (rendered !== null) {
            parts[i - 1] = before.slice(0, -role[0].length);
            parts[i] = rendered;
        }
    }
    return parts.join("");
}

function transformText(source: string): string {
    const lines = source.split("\n");
    const out: string[] = [];
    let start = 0;
    if (lines[0] === "---") {
        const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)$/.test(line));
        if (end >= 0) {
            out.push(...lines.slice(0, end + 1));
            start = end + 1;
        }
    }
    for (let i = start; i < lines.length; i++) {
        const line = lines[i]!;
        const code = FENCE.exec(line);
        if (code) {
            const end = fenceEnd(lines, i, code[1]!);
            out.push(...lines.slice(i, end + 1));
            i = end;
        } else if (/^( {4}|\t)/.test(line)) out.push(line);
        else if (/^\([\w:.-]+\)=$/.test(line)) {
            out.push(`<span id="${line.slice(1, -2)}"></span>`);
        } else out.push(transformRoles(line));
    }
    return out.join("\n");
}

async function markdownToHTML(markdown: string): Promise<string> {
    // MyST 正文里的 \(...\) / \[...\] 公式转成 Vditor 能识别的 $ / $$（代码区保持原样）。
    const source = convertForObsidianRender(markdown);
    try {
        return await Vditor.md2html(source, {
            cdn: VDITOR_CDN,
            mode: document.documentElement.classList.contains("theme-dark") ? "dark" : "light",
        });
    } catch {
        return `<pre class="syfe-myst-code">${escapeHTML(source)}</pre>`;
    }
}

function mathHTML(tex: string): string {
    // 交给 Vditor.mathRender：它按标签名判断 displayMode，并复用插件内 KaTeX 资源。
    return `<div class="language-math syfe-myst-math">${escapeHTML(tex)}</div>`;
}

function listTableMarkdown(body: string, headerRows: number): string | null {
    const rows: string[][] = [];
    for (const line of body.split("\n")) {
        const row = /^\s*\*\s+-\s+(.*)$/.exec(line);
        const cell = /^\s+-\s+(.*)$/.exec(line);
        if (row) rows.push([row[1]!]);
        else if (cell && rows.length) rows[rows.length - 1]!.push(cell[1]!);
        else if (line.trim()) return null;
    }
    const width = rows[0]?.length ?? 0;
    if (!width || rows.some((row) => row.length !== width) || headerRows > 1) return null;
    const result = rows.map((row) => "| " + row.map((cell) => transformRoles(cell).replace(/\|/g, "\\|")).join(" | ") + " |");
    const divider = "| " + Array<string>(width).fill("---").join(" | ") + " |";
    if (headerRows === 1) result.splice(1, 0, divider);
    else result.unshift("| " + Array<string>(width).fill(" ").join(" | ") + " |", divider);
    return result.join("\n");
}

function codeBlockHTML(body: string, language = ""): string {
    return `<pre class="syfe-myst-code"><code${language ? ` class="language-${escapeAttr(language)}"` : ""}>${escapeHTML(body)}</code></pre>`;
}

function anchorHTML(options: Record<string, string>): string {
    const label = options.name ?? options.label;
    return label && /^[\w:.-]+$/.test(label) ? `<span class="syfe-myst-anchor" id="${escapeAttr(label)}"></span>` : "";
}

const RAW_FRAME_SCRIPT = `<script>(function(){var last=-1;function send(){try{var b=document.body;if(!b)return;var r=b.getBoundingClientRect?b.getBoundingClientRect().height:0;var h=Math.ceil(Math.max(b.scrollHeight||0,b.offsetHeight||0,r||0));if(h===last)return;last=h;parent.postMessage({type:"syfe-myst-raw-height",height:h},"*");}catch(e){}}window.addEventListener("load",send);window.addEventListener("resize",send);if(window.ResizeObserver&&document.body){try{new ResizeObserver(send).observe(document.body);}catch(e){}}setTimeout(send,50);setTimeout(send,250);setTimeout(send,700);})();</script>`;

export function rawHtmlSrcdoc(html: string): string {
    const source = String(html ?? "");
    const needsMathJax = /\bMathJax\b|\\\(|\\\[|\$\$/.test(source)
        && !/<script[^>]+(?:src=["'][^"']*mathjax|<[^>]*type=["']text\/x-mathjax-config)/i.test(source);
    const mathJax = needsMathJax
        ? `<script>window.MathJax={tex:{inlineMath:[["\\\\(","\\\\)"]],displayMath:[["\\\\[","\\\\]"]]}};</script>`
            + `<script async src="https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-mml-chtml.js"></script>`
        : "";
    const script = `${RAW_FRAME_SCRIPT}`;
    if (/<html[\s>]/i.test(source)) {
        let doc = source;
        if (mathJax) {
            if (/<\/head>/i.test(doc)) doc = doc.replace(/<\/head>/i, `${mathJax}</head>`);
            else doc = mathJax + doc;
        }
        if (/<\/body>/i.test(doc)) return doc.replace(/<\/body>/i, `${script}</body>`);
        return doc + script;
    }
    return `<!doctype html><html><head><meta charset="utf-8">${mathJax}<meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:8px;background:transparent;color:inherit">${source}${script}</body></html>`;
}

export function rawHtmlFrameHTML(srcdoc: string, title = "MyST raw HTML"): string {
    return `<iframe class="syfe-myst-raw-frame" data-syfe-myst-raw="1" sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy" title="${escapeAttr(title)}" style="width:100%;min-height:160px;border:0" srcdoc="${escapeAttr(srcdoc)}"></iframe>`;
}

/** 解析 MyST raw 的 `:file:` 相对 HTML 路径；允许库内 `..`，但不能越出库根、非 html/htm 或绝对路径。 */
export function resolveMystRawFile(currentPath: string, file: string): string | null {
    const raw = String(file || "").trim().replace(/\\/g, "/");
    if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.startsWith("//")) return null;
    if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
    const note = String(currentPath || "").trim().replace(/\\/g, "/");
    let root = "";
    if (note.startsWith("/data/")) {
        root = "/data/";
    } else {
        let ws = "";
        try {
            ws = String((globalThis as any)?.window?.siyuan?.config?.system?.workspaceDir || "")
                .replace(/\\/g, "/")
                .replace(/\/+$/, "");
        } catch { /* 非窗口环境忽略 */ }
        if (ws && note.toLowerCase().startsWith((ws + "/data/").toLowerCase())) {
            root = ws + "/data/";
        } else if (/^[A-Za-z]:\//.test(note)) {
            root = note.slice(0, 3);
        } else if (note.startsWith("/")) {
            root = "/";
        }
    }
    const relativeNote = root ? note.slice(root.length) : note;
    const parts = relativeNote.split("/").slice(0, -1).filter((part) => part && part !== ".");
    for (const part of raw.split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") {
            // 与参考 myst-reader 一致：允许 .. 指向库内其他目录，但不能越出库根。
            if (!parts.length) return null;
            parts.pop();
            continue;
        }
        parts.push(part);
    }
    const resolved = root + parts.join("/");
    if (!resolved || !/\.html?$/i.test(resolved)) return null;
    return resolved;
}

/** 列出 MyST raw 指令引用的库内 HTML 文件（用于文件变更后自动重载）。 */
export function mystRawFileTargets(source: string, currentPath: string): string[] {
    const out = new Set<string>();
    for (const block of parseMyst(source)) {
        if (block.kind !== "directive" || block.name !== "raw") continue;
        const format = block.argument.trim().toLowerCase();
        if (format && format !== "html") continue;
        const file = block.options.file?.trim();
        if (!file) continue;
        const target = resolveMystRawFile(currentPath, file);
        if (target) out.add(target);
    }
    return Array.from(out);
}

async function renderRawDirective(block: MystDirective, opts: MystRenderOptions): Promise<string> {
    const format = block.argument.trim().toLowerCase();
    if (format && format !== "html") return codeBlockHTML(block.raw, "text");
    const file = block.options.file?.trim();
    let source = block.body;
    if (file) {
        if (!opts.currentPath) {
            return `<div class="syfe-myst-raw-error">MyST raw HTML 缺少当前笔记路径，无法读取 ${escapeHTML(file)}</div>`;
        }
        const target = resolveMystRawFile(opts.currentPath, file);
        if (!target) {
            return `<div class="syfe-myst-raw-error">MyST raw HTML 文件路径无效：${escapeHTML(file)}（仅支持库内 .html/.htm 相对路径）</div>`;
        }
        try {
            source = await readTextFile(target);
        } catch {
            return `<div class="syfe-myst-raw-error">找不到 MyST raw HTML 文件：${escapeHTML(file)}</div>`;
        }
        if (!source.trim()) source = `<!doctype html><html><body><p>空 HTML 文件：${escapeHTML(file)}</p></body></html>`;
    }
    if (!source.trim()) return `<div class="syfe-myst-raw-error">MyST raw HTML 指令内容为空</div>`;
    return rawHtmlFrameHTML(rawHtmlSrcdoc(source), file ? `MyST raw: ${file}` : "MyST raw HTML");
}

async function renderDirective(block: MystDirective, opts: MystRenderOptions, depth: number): Promise<string> {
    if (depth > 32) return codeBlockHTML(block.raw, "text");
    const {name, argument, options, body} = block;
    const content = () => renderMyst(body, opts, depth + 1);
    const anchor = anchorHTML(options);

    if (has(ADMONITIONS, name) || name === "dropdown") {
        const classes = (options.class ?? "").split(/\s+/);
        const style = classes.find((value) => has(ADMONITIONS, value));
        const type = style ? ADMONITIONS[style]! : (ADMONITIONS[name] ?? "note");
        const title = argument || (name === "admonition" ? "Note" : name.charAt(0).toUpperCase() + name.slice(1));
        const foldable = name === "dropdown" || classes.includes("dropdown");
        const bodyHTML = await content();
        if (foldable) {
            return `${anchor}<details class="syfe-myst-callout syfe-myst-callout--${type}"${has(options, "open") ? " open" : ""}>`
                + `<summary class="syfe-myst-callout__title">${escapeHTML(title)}</summary>`
                + `<div class="syfe-myst-callout__body">${bodyHTML}</div></details>`;
        }
        return `${anchor}<div class="syfe-myst-callout syfe-myst-callout--${type}">`
            + `<div class="syfe-myst-callout__title">${escapeHTML(title)}</div>`
            + `<div class="syfe-myst-callout__body">${bodyHTML}</div></div>`;
    }
    if (name === "raw") return anchor + await renderRawDirective(block, opts);
    if (name === "math") return anchor + `<div class="syfe-myst-math">${mathHTML(body.trim())}</div>`;
    if (name === "code-block" || name === "code" || name === "code-cell") return codeBlockHTML(body, argument);
    if (name === "figure" || name === "image") {
        const url = destination(argument);
        if (!url) return codeBlockHTML(block.raw, "text");
        const alt = options.alt ?? "";
        const caption = name === "figure" && body.trim() ? `<figcaption>${await content()}</figcaption>` : "";
        return `${anchor}<figure class="syfe-myst-figure"><img src="${escapeAttr(url)}" alt="${escapeAttr(alt)}">${caption}</figure>`;
    }
    if (name === "list-table") {
        const table = listTableMarkdown(body, Number(options["header-rows"] ?? 0));
        if (table) {
            return anchor + (argument ? `<p class="syfe-myst-lead"><strong>${escapeHTML(argument)}</strong></p>` : "")
                + await markdownToHTML(table);
        }
    }
    if (name === "table") {
        return anchor + (argument ? `<p class="syfe-myst-lead"><strong>${escapeHTML(argument)}</strong></p>` : "")
            + await content();
    }
    if (name === "rubric") return `<p class="syfe-myst-rubric">${escapeHTML(argument)}</p>`;
    if (name === "epigraph" || name === "pull-quote") {
        return `<blockquote class="syfe-myst-quote">${await content()}`
            + (options.attribution ? `<footer>— ${escapeHTML(options.attribution)}</footer>` : "") + "</blockquote>";
    }
    return codeBlockHTML(block.raw, "text");
}

export async function renderMyst(source: string, opts: MystRenderOptions = {}, depth = 0): Promise<string> {
    if (depth > 32) return `<pre class="syfe-myst-code">${escapeHTML(source)}</pre>`;
    const blocks = parseMyst(source);
    const out: string[] = [];
    for (const block of blocks) {
        if (block.kind === "directive") out.push(await renderDirective(block, opts, depth));
        else out.push(await markdownToHTML(transformText(block.raw)));
    }
    return out.join("\n");
}

function isSafeMystRawFrame(el: Element): el is HTMLIFrameElement {
    if (el.tagName !== "IFRAME") return false;
    if (el.getAttribute("data-syfe-myst-raw") !== "1") return false;
    return (el.getAttribute("sandbox") || "").trim() === "allow-scripts";
}

/** 去掉脚本/事件属性，避免指令里的 raw HTML 在 CM6 主文档上下文执行。
 *  仅保留插件自己生成的 sandbox="allow-scripts" MyST raw iframe（srcdoc 内脚本与父页面隔离）。 */
export function sanitizeMystHTML(html: string): string {
    const template = document.createElement("template");
    template.innerHTML = html;
    template.content.querySelectorAll("script,iframe,object,embed,link,style,form").forEach((el) => {
        if (isSafeMystRawFrame(el)) return;
        el.remove();
    });
    template.content.querySelectorAll("*").forEach((el) => {
        if (isSafeMystRawFrame(el)) {
            const keep = new Set(["class", "data-syfe-myst-raw", "sandbox", "referrerpolicy", "loading", "title", "style", "srcdoc"]);
            for (const attr of Array.from(el.attributes)) {
                if (!keep.has(attr.name)) el.removeAttribute(attr.name);
            }
            return;
        }
        for (const attr of Array.from(el.attributes)) {
            if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
            if ((attr.name === "href" || attr.name === "src") && /^\s*javascript:/i.test(attr.value)) {
                el.removeAttribute(attr.name);
            }
        }
    });
    return template.innerHTML;
}
