// 文档清洗(doc-assist 写入型清洗)。
// 所有操作都在本地完成,不依赖外部服务;默认只处理代码围栏外的正文。
import {
    cleanupAiOutputArtifacts,
    removeClippedListPrefixes,
    splitBilingualParagraphsInText,
    togglePunctuationOutsideFences,
} from "./doc-assist-ops";

export type DocCleanOp = "blankLines" | "trailingSpace" | "cjkSpace" | "invisible" | "aiCitations" | "headingSpace" | "headingBlank" | "listMarker" | "blockquoteSpace" | "inlineSpaces" | "emptyListItems" | "finalNewline" | "orderedList" | "headingPunctuation" | "ellipsis" | "tabsToSpaces" | "linkSpaces" | "clipListPrefix" | "aiResidue" | "punctuationToggle" | "bilingualSplit";

export const DOC_CLEAN_LABELS: Record<DocCleanOp, string> = {
    blankLines: "压缩连续空行",
    trailingSpace: "清理行尾空白",
    cjkSpace: "中英文之间加空格",
    invisible: "移除不可见字符",
    aiCitations: "移除 AI 引用标记",
    headingSpace: "标题 # 后补空格",
    headingBlank: "标题前后留空行",
    listMarker: "统一无序列表符号",
    blockquoteSpace: "引用 > 后补空格",
    inlineSpaces: "压缩连续空格",
    emptyListItems: "删除空列表项",
    finalNewline: "文件末尾单个换行",
    orderedList: "有序列表重新编号",
    headingPunctuation: "去掉标题末尾标点",
    ellipsis: "三个点改省略号",
    tabsToSpaces: "Tab 缩进转 4 空格",
    linkSpaces: "清理链接内多余空格",
    clipListPrefix: "清理剪藏列表多余前缀",
    aiResidue: "清理 AI 报告残留",
    punctuationToggle: "中英文标点自动互转",
    bilingualSplit: "中英混排段落拆成两段",
};

export const DOC_CLEAN_DESCRIPTIONS: Record<DocCleanOp, string> = {
    blankLines: "把 3 行及以上连续空行压成 1 个空行，去掉文首/文末空行；代码块内部不动",
    trailingSpace: "删除行尾空格/Tab；保留恰好两个空格（Markdown 硬换行），代码块内部不动",
    cjkSpace: "在中文与英文/数字之间补一个空格；跳过行内代码与代码块",
    invisible: "删除零宽空格、零宽连接符、BOM 等不可见字符",
    aiCitations: "删除【…†…】、[citation:…] 等 AI 报告引用残留",
    headingSpace: "把 `##标题` 规范成 `## 标题`；跳过代码块",
    headingBlank: "确保标题行前、后各有一个空行（文首/代码块边界除外）",
    listMarker: "把无序列表开头的 `*` / `+` 统一成 `-`；保留嵌套缩进",
    blockquoteSpace: "把 `>引用` 规范成 `> 引用`；跳过代码块",
    inlineSpaces: "把正文中连续两个及以上空格压缩成一个；保留行首缩进、行尾硬换行与行内代码",
    emptyListItems: "删除只有列表符号、没有内容的空列表项；跳过代码块",
    finalNewline: "确保非空文件末尾恰好有一个换行；去掉多余空行",
    orderedList: "每个有序列表按缩进层级从 1 开始连续编号；跳过代码块",
    headingPunctuation: "删除标题末尾的句号、逗号、分号、冒号、感叹号、问号等标点；跳过代码块",
    ellipsis: "把正文中的三个连续点 `...` 替换成中文省略号 `…`；跳过行内代码与代码块",
    tabsToSpaces: "把行首的 Tab 缩进转换为 4 个空格；跳过代码块",
    linkSpaces: "把 `[文字](链接)` 中文字与链接首尾多余的空格去掉，保留标题写法；跳过行内代码",
    clipListPrefix: "清理剪藏器塞进列表项的冗余符号：`- • 文本` → `- 文本`，`1. 1. 文本` → `1. 文本`；跳过代码围栏与 frontmatter",
    aiResidue: "清理 Deep Research 类 AI 报告残留：隐藏 span、`<sup>` 脚注、`^^`、行尾来源链接、`[^1]` / `[1_2]` 引用标记、独立分隔线；表格行保护尾部 `|`，跳过 frontmatter 与代码块",
    punctuationToggle: "按正文内容自动判向转换中英文标点（如 `,`→`，` 或 `，`→`,`）；保护 3.14 / 1,000 等数字内标点，跳过行内代码、代码块与 frontmatter",
    bilingualSplit: "识别一段中英混排且恰好一次语言切换的段落，在切换处拆成两段；跳过标题/列表/引用/表格等结构行、代码围栏与 frontmatter",
};

export function defaultDocCleanOps(): Set<DocCleanOp> {
    return new Set<DocCleanOp>(["blankLines", "trailingSpace", "invisible"]);
}

function mapOutsideFences(text: string, fn: (line: string) => string | null): string {
    const lines = String(text || "").split(/\r?\n/);
    const out: string[] = [];
    let fence: string | null = null;
    for (const line of lines) {
        const m = /^\s{0,3}(```+|~~~+)(.*)$/.exec(line);
        if (m) {
            if (fence === null) fence = m[1][0];
            else if (fence === m[1][0]) fence = null;
            out.push(line);
            continue;
        }
        if (fence !== null) {
            out.push(line);
            continue;
        }
        const next = fn(line);
        if (next === null) continue;
        out.push(next);
    }
    return out.join("\n");
}

function cjkSpaceLine(line: string): string {
    // 行内代码整体跳过,避免把 `foo中文` 改成 `foo 中文`
    return line.split(/(`[^`]*`)/g).map((part, i) => {
        if (i % 2 === 1) return part;
        return part
            .replace(/([\u3400-\u9fff])([A-Za-z0-9])/g, "$1 $2")
            .replace(/([A-Za-z0-9])([\u3400-\u9fff])/g, "$1 $2");
    }).join("");
}

export function cleanMarkdown(text: string, ops: Set<DocCleanOp>): string {
    let out = String(text ?? "");
    if (ops.has("invisible")) {
        out = out.replace(/[\u200B-\u200D\uFEFF\u2060]/g, "");
    }
    if (ops.has("trailingSpace")) {
        out = mapOutsideFences(out, line => line.replace(/[ \t]+$/, m => (m === "  " ? "  " : "")));
    }
    if (ops.has("blankLines")) {
        const lines = out.split(/\r?\n/);
        const kept: string[] = [];
        let fence: string | null = null;
        let blank = false;
        for (const line of lines) {
            const m = /^\s{0,3}(```+|~~~+)(.*)$/.exec(line);
            if (m) {
                if (fence === null) fence = m[1][0];
                else if (fence === m[1][0]) fence = null;
                kept.push(line);
                blank = false;
                continue;
            }
            if (fence !== null) {
                kept.push(line);
                blank = false;
                continue;
            }
            if (!line.trim()) {
                if (blank) continue;
                blank = true;
                kept.push("");
            } else {
                blank = false;
                kept.push(line);
            }
        }
        out = kept.join("\n");
        out = out.replace(/^\n+/, "").replace(/\n+$/, "");
        if (out) out += "\n";
    }
    if (ops.has("cjkSpace")) {
        out = mapOutsideFences(out, cjkSpaceLine);
    }
    if (ops.has("aiCitations")) {
        out = mapOutsideFences(out, line => {
            const next = line
                .replace(/【[^】\n]{0,200}†[^】\n]{0,200}】/g, "")
                .replace(/\[citation:\s*[^\]\n]{0,200}\]/gi, "")
                .replace(/【citation】/gi, "");
            if (next === line) return line;
            // 整行以引用标记开头时,去掉移除后留下的缩进空格
            return /^\s*(?:【[^】]*†[^】]*】|\[citation:)/i.test(line)
                ? next.replace(/^[ \t]+/, "")
                : next;
        });
    }
    if (ops.has("aiResidue")) {
        out = cleanupAiOutputArtifacts(out).text;
    }
    if (ops.has("headingSpace")) {
        out = mapOutsideFences(out, line => line.replace(/^(\s{0,3}#{1,6})(?=[^#\s])/, "$1 "));
    }
    if (ops.has("listMarker")) {
        out = mapOutsideFences(out, line => line.replace(/^(\s*)[*+](\s+)/, "$1-$2"));
    }
    if (ops.has("clipListPrefix")) {
        out = removeClippedListPrefixes(out);
    }
    if (ops.has("headingBlank")) {
        const lines = out.split(/\r?\n/);
        const withBlank: string[] = [];
        let fence: string | null = null;
        const isHeading = (line: string): boolean => /^\s{0,3}#{1,6}\s+/.test(line);
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const m = /^\s{0,3}(```+|~~~+)(.*)$/.exec(line);
            if (m) {
                if (fence === null) fence = m[1][0];
                else if (fence === m[1][0]) fence = null;
                withBlank.push(line);
                continue;
            }
            if (fence === null && isHeading(line)) {
                if (withBlank.length && withBlank[withBlank.length - 1].trim() !== "") withBlank.push("");
                withBlank.push(line);
                const next = lines[i + 1];
                if (next !== undefined && next.trim() !== "" && !isHeading(next)) withBlank.push("");
                continue;
            }
            withBlank.push(line);
        }
        out = withBlank.join("\n");
    }
    if (ops.has("blockquoteSpace")) {
        out = mapOutsideFences(out, line => line.replace(/^(\s{0,3}>+)(?=\S)/, "$1 "));
    }
    if (ops.has("inlineSpaces")) {
        out = mapOutsideFences(out, line => line.split(/(`[^`]*`)/g).map((part, i) => {
            if (i % 2 === 1) return part;
            const m = /^([ \t]*)([\s\S]*)$/.exec(part);
            if (!m) return part;
            return m[1] + m[2].replace(/(\S)[ \t]{2,}(?=\S)/g, "$1 ");
        }).join(""));
    }
    if (ops.has("emptyListItems")) {
        out = mapOutsideFences(out, line => (/^\s*(?:[-*+]|\d+[.)])\s*$/.test(line) ? null : line));
    }
    if (ops.has("finalNewline")) {
        out = out.replace(/\n+$/, "");
        if (out) out += "\n";
    }
    if (ops.has("orderedList")) {
        const lines = out.split(/\r?\n/);
        const stack: Array<{indent: number; n: number}> = [];
        let fence: string | null = null;
        out = lines.map(line => {
            const fm = /^\s{0,3}(```+|~~~+)(.*)$/.exec(line);
            if (fm) {
                if (fence === null) fence = fm[1][0];
                else if (fence === fm[1][0]) fence = null;
                return line;
            }
            if (fence !== null) return line;
            if (!line.trim()) return line;
            const om = /^([ \t]*)(\d+)([.)])([ \t]+)(.*)$/.exec(line);
            if (!om) {
                // 非列表正文：弹出缩进比它深的计数器；同级普通段落也会打断当前列表
                const indent = (/^([ \t]*)/.exec(line)?.[1] || "").replace(/\t/g, "    ").length;
                while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
                return line;
            }
            const indent = om[1].replace(/\t/g, "    ").length;
            while (stack.length && stack[stack.length - 1].indent > indent) stack.pop();
            let top = stack[stack.length - 1];
            if (!top || top.indent < indent) {
                top = {indent, n: 1};
                stack.push(top);
            } else {
                top.n++;
            }
            return `${om[1]}${top.n}${om[3]}${om[4]}${om[5]}`;
        }).join("\n");
    }
    if (ops.has("headingPunctuation")) {
        out = mapOutsideFences(out, line => {
            const m = /^(\s{0,3}#{1,6}\s+)(.*?)([。，、；：！？.,;:!?]+)(\s*)$/.exec(line);
            if (!m) return line;
            // 全是标点的标题（如 `# ...`）保持不动
            if (!m[2].trim()) return line;
            return `${m[1]}${m[2].replace(/[ \t]+$/, "")}${m[4]}`;
        });
    }
    if (ops.has("ellipsis")) {
        out = mapOutsideFences(out, line => line.split(/(`[^`]*`)/g).map((part, i) => {
            if (i % 2 === 1) return part;
            return part.replace(/\.{3}(?!\.)/g, "…");
        }).join(""));
    }
    if (ops.has("tabsToSpaces")) {
        out = mapOutsideFences(out, line => line.replace(/^[\t ]+/, ws => ws.replace(/\t/g, "    ")));
    }
    if (ops.has("linkSpaces")) {
        out = mapOutsideFences(out, line => line.split(/(`[^`]*`)/g).map((part, i) => {
            if (i % 2 === 1) return part;
            return part.replace(/(!?)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\n]*?))(\s+"[^"]*")?\)/g, (whole, bang, text: string, angle?: string, href?: string, title?: string) => {
                const cleanText = text.trim();
                if (angle !== undefined) {
                    const cleanHref = angle.trim();
                    return `${bang}[${cleanText}](${cleanHref ? `<${cleanHref}>` : ""}${title || ""})`;
                }
                const cleanHref = (href || "").trim();
                return `${bang}[${cleanText}](${cleanHref}${title || ""})`;
            });
        }).join(""));
    }
    if (ops.has("bilingualSplit")) {
        out = splitBilingualParagraphsInText(out).text;
    }
    if (ops.has("punctuationToggle")) {
        out = togglePunctuationOutsideFences(out).text;
    }
    return out;
}
