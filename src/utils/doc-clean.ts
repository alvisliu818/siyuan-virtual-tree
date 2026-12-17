// 文档清洗(doc-assist 写入型清洗的最小版)。
// 所有操作都在本地完成,不依赖外部服务;默认只处理代码围栏外的正文。
export type DocCleanOp = "blankLines" | "trailingSpace" | "cjkSpace" | "invisible" | "aiCitations" | "headingSpace" | "headingBlank" | "listMarker" | "blockquoteSpace" | "inlineSpaces" | "emptyListItems" | "finalNewline";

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
    if (ops.has("headingSpace")) {
        out = mapOutsideFences(out, line => line.replace(/^(\s{0,3}#{1,6})(?=[^#\s])/, "$1 "));
    }
    if (ops.has("listMarker")) {
        out = mapOutsideFences(out, line => line.replace(/^(\s*)[*+](\s+)/, "$1-$2"));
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
    return out;
}
