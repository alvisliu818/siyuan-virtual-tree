// Git 合并冲突标记解析与解决（Obsidian Git merge conflicts 按功能并入）。
//
// 支持标准 two-way（<<<<<<< / ======= / >>>>>>>）与 diff3 three-way
// （<<<<<<< / ||||||| base / ======= / >>>>>>>）冲突块。纯函数、偏移量精确，
// 供 CM6 内联操作和批量解决共用。

export type ConflictChoice = "ours" | "theirs" | "base" | "both";

export interface ConflictMarker {
    from: number;
    to: number;
}

export interface ConflictBlock {
    from: number;
    to: number;
    ours: string;
    theirs: string;
    base?: string;
    markers: ConflictMarker[];
    oursRange: {from: number; to: number};
    baseRange?: {from: number; to: number};
    theirsRange: {from: number; to: number};
}

interface Line {
    from: number;
    /** 不含行尾 \r/\n 的结束偏移，用于标记匹配 */
    to: number;
    /** 下一行起始偏移（跨过实际换行符） */
    next: number;
    text: string;
}

const START_MARKER = /^<{7}(?:[ \t].*)?$/;
const BASE_MARKER = /^\|{7}(?:[ \t].*)?$/;
const SEPARATOR = /^={7}(?:[ \t].*)?$/;
const END_MARKER = /^>{7}(?:[ \t].*)?$/;

function getLines(text: string): Line[] {
    const lines: Line[] = [];
    let from = 0;
    while (from <= text.length) {
        const newline = text.indexOf("\n", from);
        const to = newline === -1 ? text.length : newline;
        let end = to;
        // CRLF：标记判断忽略行尾 \r，但区间仍保留原始偏移
        if (end > from && text.charCodeAt(end - 1) === 13) end -= 1;
        lines.push({from, to: end, next: newline === -1 ? to : newline + 1, text: text.slice(from, end)});
        if (newline === -1) break;
        from = newline + 1;
    }
    return lines;
}

function nextLineOffset(line: Line): number {
    // 冲突块下一段正文应从 marker 行换行符之后开始
    return line.next;
}

export function parseConflictBlocks(text: string): ConflictBlock[] {
    const source = String(text ?? "");
    if (!source.includes("<<<<<<<")) return [];
    const lines = getLines(source);
    const blocks: ConflictBlock[] = [];

    for (let i = 0; i < lines.length; i++) {
        const start = lines[i]!;
        if (!START_MARKER.test(start.text)) continue;

        let baseIndex = -1;
        let separatorIndex = -1;
        for (let j = i + 1; j < lines.length; j++) {
            const line = lines[j]!;
            if (SEPARATOR.test(line.text)) {
                separatorIndex = j;
                break;
            }
            if (baseIndex === -1 && BASE_MARKER.test(line.text)) {
                baseIndex = j;
            }
            // 中途又出现开始标记：规范冲突块里不可能，视作不完整块
            if (START_MARKER.test(line.text)) break;
        }
        if (separatorIndex === -1) continue;

        let endIndex = -1;
        for (let k = separatorIndex + 1; k < lines.length; k++) {
            const line = lines[k]!;
            if (END_MARKER.test(line.text)) {
                endIndex = k;
                break;
            }
            if (START_MARKER.test(line.text)) break;
        }
        if (endIndex === -1) continue;

        const separator = lines[separatorIndex]!;
        const end = lines[endIndex]!;
        const base = baseIndex !== -1 ? lines[baseIndex]! : undefined;
        const oursFrom = nextLineOffset(start);
        const oursTo = base ? base.from : separator.from;
        const baseFrom = base ? nextLineOffset(base) : -1;
        const theirsFrom = nextLineOffset(separator);
        const markers: ConflictMarker[] = [{from: start.from, to: start.to}];
        if (base) markers.push({from: base.from, to: base.to});
        markers.push({from: separator.from, to: separator.to}, {from: end.from, to: end.to});

        blocks.push({
            from: start.from,
            to: nextLineOffset(end),
            ours: source.slice(oursFrom, oursTo),
            theirs: source.slice(theirsFrom, end.from),
            base: base ? source.slice(baseFrom, separator.from) : undefined,
            markers,
            oursRange: {from: oursFrom, to: oursTo},
            baseRange: base ? {from: baseFrom, to: separator.from} : undefined,
            theirsRange: {from: theirsFrom, to: end.from},
        });

        i = endIndex;
    }

    return blocks;
}

export function resolveBlockText(
    block: Pick<ConflictBlock, "ours" | "theirs" | "base">,
    choice: ConflictChoice,
): string {
    switch (choice) {
        case "ours":
            return block.ours;
        case "theirs":
            return block.theirs;
        case "base":
            if (block.base === undefined) {
                throw new Error("双向冲突不包含共同祖先，无法保留 base");
            }
            return block.base;
        case "both":
            return block.ours + block.theirs;
    }
}

/** 文本级解决：传入指定块或 undefined（全部块），返回解决后的完整文本。 */
export function resolveConflictsInText(
    text: string,
    choice: ConflictChoice,
    block?: ConflictBlock,
): string {
    const blocks = block ? [block] : parseConflictBlocks(text);
    if (!blocks.length) return text;
    // 从后往前替换，保证前面块的偏移量不被破坏
    const ordered = [...blocks].sort((a, b) => b.from - a.from);
    let out = text;
    for (const item of ordered) {
        out = out.slice(0, item.from) + resolveBlockText(item, choice) + out.slice(item.to);
    }
    return out;
}

export function countConflicts(text: string): number {
    return parseConflictBlocks(text).length;
}

/** 逐块选择解决方式（choices 与 blocks 顺序一致；缺省或 null 的块保持原样）。 */
export function resolveConflictBlocksByChoices(
    text: string,
    blocks: ConflictBlock[],
    choices: Array<ConflictChoice | null | undefined>,
): string {
    if (!blocks.length) return text;
    const ordered = blocks
        .map((block, index) => ({block, choice: choices[index]}))
        .filter((item): item is {block: ConflictBlock; choice: ConflictChoice} => !!item.choice)
        .sort((a, b) => b.block.from - a.block.from);
    let out = text;
    for (const item of ordered) {
        out = out.slice(0, item.block.from) + resolveBlockText(item.block, item.choice) + out.slice(item.block.to);
    }
    return out;
}

export function conflictChoiceLabel(choice: ConflictChoice): string {
    switch (choice) {
        case "ours": return "保留本地（ours）";
        case "theirs": return "保留传入（theirs）";
        case "base": return "保留共同祖先（base）";
        case "both": return "两者都保留";
    }
}

export const GIT_CONFLICT_DEFAULT_COLORS = {
    ours: "#2e7d32",
    base: "#6d4c41",
    theirs: "#1565c0",
} as const;

function normalizeConflictColor(value: unknown, fallback: string): string {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw || raw.length > 80) return fallback;
    if (/[;{}<>]/.test(raw)) return fallback;
    if (/^#[0-9a-f]{3,8}$/i.test(raw)) return raw;
    if (/^(?:rgb|rgba|hsl|hsla|oklch|color-mix)\([0-9a-zA-Z.%,\s/+-]+\)$/i.test(raw)) return raw;
    if (/^var\(--[a-z0-9-]+\)$/i.test(raw)) return raw;
    if (/^[a-z]{3,20}$/i.test(raw)) return raw;
    return fallback;
}

/** obsidian-git 冲突标记配色：以 CSS 变量暴露，并支持外部主题用同名变量覆盖。 */
export function applyGitConflictStyle(config?: Partial<{gitConflictOursColor: string; gitConflictBaseColor: string; gitConflictTheirsColor: string}> | null): void {
    const root = document.documentElement;
    if (!root) return;
    const ours = normalizeConflictColor(config?.gitConflictOursColor, GIT_CONFLICT_DEFAULT_COLORS.ours);
    const base = normalizeConflictColor(config?.gitConflictBaseColor, GIT_CONFLICT_DEFAULT_COLORS.base);
    const theirs = normalizeConflictColor(config?.gitConflictTheirsColor, GIT_CONFLICT_DEFAULT_COLORS.theirs);
    const vars: Record<string, string> = {
        "--git-conflict-ours": ours,
        "--git-conflict-base": base,
        "--git-conflict-theirs": theirs,
        "--git-conflict-ours-bg": `color-mix(in srgb, ${ours} 9%, transparent)`,
        "--git-conflict-base-bg": `color-mix(in srgb, ${base} 8%, transparent)`,
        "--git-conflict-theirs-bg": `color-mix(in srgb, ${theirs} 9%, transparent)`,
        "--git-conflict-ours-header-bg": `color-mix(in srgb, ${ours} 16%, transparent)`,
        "--git-conflict-base-header-bg": `color-mix(in srgb, ${base} 15%, transparent)`,
        "--git-conflict-theirs-header-bg": `color-mix(in srgb, ${theirs} 16%, transparent)`,
        "--git-conflict-ours-button-bg": `color-mix(in srgb, ${ours} 12%, transparent)`,
        "--git-conflict-theirs-button-bg": `color-mix(in srgb, ${theirs} 12%, transparent)`,
    };
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
}