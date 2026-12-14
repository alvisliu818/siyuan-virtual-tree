// 行级文本差异 —— 插件内所有差异功能的唯一核心。
//
// 版本历史、独立比较页签、通用文件比较、OneDrive 冲突预览、冲突合并、
// 局域网三方合并都从这里取结果,避免多处各写一套算法导致同两段文本
// 在不同入口显示成不同差异。
//
// 算法分三层,按输入规模自动选择,目的是**在插件里永远不卡死**:
//   1. 先削掉首尾公共行(最常见的"改了几行"场景直接收敛);
//   2. 剩余规模在阈值内 → LCS 动态规划,结果是最小编辑脚本(最优解);
//   3. 规模超阈值(大文件)→ patience 锚点分治:取"在两侧都唯一出现的行"做锚点,
//      用 LIS 串成公共骨架,再对骨架之间的区间递归。最坏情况退化成整段替换,
//      但不会像全量 DP 那样吃掉几百 MB 内存。
//
// 输出是扁平的 DiffOp 序列(del 块恒在紧随的 add 块之前),渲染层再按
// 「并排 / 内联」两种视图各自组装 —— 见 toSideBySide。

export type DiffType = "equal" | "add" | "del";

export interface DiffOp {
    type: DiffType;
    text: string;
    /** 左侧(旧)行号,1-based;新增行为 0 */
    aLine: number;
    /** 右侧(新)行号,1-based;删除行为 0 */
    bLine: number;
}

// 并排视图的一行:左右两格各自可有可无(缺的一侧用占位空行撑住对齐)
export interface DiffRow {
    left?: {no: number; text: string; type: DiffType};
    right?: {no: number; text: string; type: DiffType};
}

// 内联视图的一行
export interface DiffInlineRow {
    no: number;      // 行号(add 用新行号,del 用旧行号,equal 两者相同)
    text: string;
    type: DiffType;
}

// LCS DP 的规模上限(a 行数 × b 行数):超过就走 patience 分治。
// 100 万格 × 4 字节 = 4MB,回溯也是同量级,实时交互无感。
const LCS_CELL_LIMIT = 1_000_000;
// 递归深度兜底:极端输入(几万行全不同)不至于把调用栈打满
const MAX_RECURSION = 64;

// 统一换行:Windows/Mac 老换行都归一成 \n,避免整文件被判为"全改"
export function splitLines(text: string): string[] {
    return String(text || "").replace(/\r\n?/g, "\n").split("\n");
}

// 对外入口:两个字符串 → 差异序列
export function diffText(a: string, b: string): DiffOp[] {
    return diffLines(splitLines(a), splitLines(b));
}

export function diffLines(aIn: string[], bIn: string[]): DiffOp[] {
    return diffRange(aIn, bIn, 0, aIn.length, 0, bIn.length, 0);
}

// 区间差异:a[aStart, aEnd) vs b[bStart, bEnd)
// 注意:削掉的公共前后缀也是结果的一部分(它们是 equal 行),必须一并输出
function diffRange(
    a: string[], b: string[],
    aStart: number, aEnd: number,
    bStart: number, bEnd: number,
    depth: number,
): DiffOp[] {
    const head: DiffOp[] = [];
    // 削公共前缀
    while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
        head.push({type: "equal", text: a[aStart], aLine: aStart + 1, bLine: bStart + 1});
        aStart++;
        bStart++;
    }
    // 削公共后缀(倒着收集,最后回正)
    const tail: DiffOp[] = [];
    while (aEnd > aStart && bEnd > bStart && a[aEnd - 1] === b[bEnd - 1]) {
        aEnd--;
        bEnd--;
        tail.push({type: "equal", text: a[aEnd], aLine: aEnd + 1, bLine: bEnd + 1});
    }
    tail.reverse();

    const mid = diffMiddle(a, b, aStart, aEnd, bStart, bEnd, depth);
    return head.concat(mid, tail);
}

// 已削掉公共前后缀后的"纯差异中段"
function diffMiddle(
    a: string[], b: string[],
    aStart: number, aEnd: number,
    bStart: number, bEnd: number,
    depth: number,
): DiffOp[] {
    const out: DiffOp[] = [];
    if (aStart === aEnd && bStart === bEnd) return out;
    if (aStart === aEnd) {
        for (let j = bStart; j < bEnd; j++) out.push({type: "add", text: b[j], aLine: 0, bLine: j + 1});
        return out;
    }
    if (bStart === bEnd) {
        for (let i = aStart; i < aEnd; i++) out.push({type: "del", text: a[i], aLine: i + 1, bLine: 0});
        return out;
    }

    const n = aEnd - aStart;
    const m = bEnd - bStart;

    if (n * m <= LCS_CELL_LIMIT) {
        return lcsRange(a, b, aStart, aEnd, bStart, bEnd);
    }
    if (depth >= MAX_RECURSION) {
        // 兜底:整段视为替换(先全删后全加)
        for (let i = aStart; i < aEnd; i++) out.push({type: "del", text: a[i], aLine: i + 1, bLine: 0});
        for (let j = bStart; j < bEnd; j++) out.push({type: "add", text: b[j], aLine: 0, bLine: j + 1});
        return out;
    }
    return patienceRange(a, b, aStart, aEnd, bStart, bEnd, depth);
}

// LCS 动态规划(区间内)
function lcsRange(
    a: string[], b: string[],
    aStart: number, aEnd: number,
    bStart: number, bEnd: number,
): DiffOp[] {
    const n = aEnd - aStart;
    const m = bEnd - bStart;
    const w = m + 1;
    const dp = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
        const ai = a[aStart + i];
        for (let j = m - 1; j >= 0; j--) {
            dp[i * w + j] = ai === b[bStart + j]
                ? dp[(i + 1) * w + j + 1] + 1
                : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
        }
    }
    const out: DiffOp[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[aStart + i] === b[bStart + j]) {
            // 公共行之前可能还压着 del/add,先按 del 优先吐出
            out.push({type: "equal", text: a[aStart + i], aLine: aStart + i + 1, bLine: bStart + j + 1});
            i++;
            j++;
        } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
            out.push({type: "del", text: a[aStart + i], aLine: aStart + i + 1, bLine: 0});
            i++;
        } else {
            out.push({type: "add", text: b[bStart + j], aLine: 0, bLine: bStart + j + 1});
            j++;
        }
    }
    while (i < n) {
        out.push({type: "del", text: a[aStart + i], aLine: aStart + i + 1, bLine: 0});
        i++;
    }
    while (j < m) {
        out.push({type: "add", text: b[bStart + j], aLine: 0, bLine: bStart + j + 1});
        j++;
    }
    // del 优先的双 while 可能产出 "add 后紧跟 del" 的相邻块,
    // 并排配对要求 del 块在前,这里做一次局部规整(只交换相邻的异类块)
    return normalizeOrder(out);
}

// 把相邻出现的 [add..., del...] 规整成 [del..., add...](渲染配对依赖这个顺序)
function normalizeOrder(ops: DiffOp[]): DiffOp[] {
    const out: DiffOp[] = [];
    let i = 0;
    while (i < ops.length) {
        if (ops[i].type !== "add") {
            out.push(ops[i]);
            i++;
            continue;
        }
        let j = i;
        while (j < ops.length && ops[j].type === "add") j++;
        let k = j;
        while (k < ops.length && ops[k].type === "del") k++;
        if (k === j) {
            // 后面不是 del,原样输出
            for (let t = i; t < j; t++) out.push(ops[t]);
        } else {
            for (let t = j; t < k; t++) out.push(ops[t]);   // del 先
            for (let t = i; t < j; t++) out.push(ops[t]);   // add 后
        }
        i = k > j ? k : j;
    }
    return out;
}

// patience 锚点分治(大文件)
function patienceRange(
    a: string[], b: string[],
    aStart: number, aEnd: number,
    bStart: number, bEnd: number,
    depth: number,
): DiffOp[] {
    // b 区间内出现次数为 1 的行 → 行号
    const countB = new Map<string, number>();
    for (let j = bStart; j < bEnd; j++) {
        countB.set(b[j], (countB.get(b[j]) || 0) + 1);
    }
    const uniqB = new Map<string, number>();
    for (let j = bStart; j < bEnd; j++) {
        if (countB.get(b[j]) === 1) uniqB.set(b[j], j);
    }
    // a 区间内命中"唯一行"的行 → 候选锚点(值 = 对应 b 下标)
    const seq: number[] = [];
    const ais: number[] = [];
    for (let i = aStart; i < aEnd; i++) {
        const j = uniqB.get(a[i]);
        if (j !== undefined) {
            seq.push(j);
            ais.push(i);
        }
    }
    if (seq.length === 0) {
        const out: DiffOp[] = [];
        for (let i = aStart; i < aEnd; i++) out.push({type: "del", text: a[i], aLine: i + 1, bLine: 0});
        for (let j = bStart; j < bEnd; j++) out.push({type: "add", text: b[j], aLine: 0, bLine: j + 1});
        return out;
    }
    // LIS(严格递增):锚点骨架
    const lisIdx = longestIncreasingSubsequence(seq);
    const out: DiffOp[] = [];
    let pa = aStart;
    let pb = bStart;
    for (const k of lisIdx) {
        const ai = ais[k];
        const bj = seq[k];
        out.push(...diffRange(a, b, pa, ai, pb, bj, depth + 1));
        out.push({type: "equal", text: a[ai], aLine: ai + 1, bLine: bj + 1});
        pa = ai + 1;
        pb = bj + 1;
    }
    out.push(...diffRange(a, b, pa, aEnd, pb, bEnd, depth + 1));
    return out;
}

// 最长严格递增子序列(返回原数组下标)
function longestIncreasingSubsequence(values: number[]): number[] {
    const n = values.length;
    // tails[k] = 长度为 k+1 的递增子序列的**最小末尾值**所在下标
    const tails: number[] = [];
    const prev: number[] = new Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
        let lo = 0;
        let hi = tails.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (values[tails[mid]] < values[i]) lo = mid + 1;
            else hi = mid - 1;
        }
        if (lo > 0) prev[i] = tails[lo - 1];
        if (lo < tails.length) tails[lo] = i;
        else tails.push(i);
    }
    const out: number[] = [];
    let k = tails.length > 0 ? tails[tails.length - 1] : -1;
    while (k >= 0) {
        out.push(k);
        k = prev[k];
    }
    return out.reverse();
}

// 差异序列 → 并排行对:把相邻的 del 块与 add 块配成对,左右各占一格
export function toSideBySide(ops: DiffOp[]): DiffRow[] {
    const rows: DiffRow[] = [];
    let i = 0;
    while (i < ops.length) {
        const op = ops[i];
        if (op.type === "equal") {
            rows.push({
                left: {no: op.aLine, text: op.text, type: "equal"},
                right: {no: op.bLine, text: op.text, type: "equal"},
            });
            i++;
            continue;
        }
        // 收集一段非 equal 块
        const dels: DiffOp[] = [];
        const adds: DiffOp[] = [];
        let j = i;
        while (j < ops.length && ops[j].type === "del") dels.push(ops[j++]);
        while (j < ops.length && ops[j].type === "add") adds.push(ops[j++]);
        // patience/LCS 都可能产出 add 块后紧跟 del 块(下一个改动区),
        // 这种情况下当前块只有 add
        if (dels.length === 0 && adds.length === 0) {
            // 理论不可达(非 equal 必属两者之一);防死循环
            i = j + 1;
            continue;
        }
        const len = Math.max(dels.length, adds.length);
        for (let k = 0; k < len; k++) {
            const d = dels[k];
            const ad = adds[k];
            rows.push({
                ...(d ? {left: {no: d.aLine, text: d.text, type: "del"}} : {}),
                ...(ad ? {right: {no: ad.bLine, text: ad.text, type: "add"}} : {}),
            });
        }
        i = j;
    }
    return rows;
}

// 差异序列 → 内联行
export function toInline(ops: DiffOp[]): DiffInlineRow[] {
    return ops.map(op => ({
        no: op.type === "del" ? op.aLine : op.bLine,
        text: op.text,
        type: op.type,
    }));
}

// 统计:新增行数 / 删除行数 / 变更块数(给 UI 显示"共 N 处改动")
export function diffStats(ops: DiffOp[]): {added: number; removed: number; blocks: number} {
    let added = 0;
    let removed = 0;
    let blocks = 0;
    let inBlock = false;
    for (const op of ops) {
        if (op.type === "equal") {
            inBlock = false;
            continue;
        }
        if (op.type === "add") added++;
        else removed++;
        if (!inBlock) {
            blocks++;
            inBlock = true;
        }
    }
    return {added, removed, blocks};
}

// ===== 冲突合并(逐块选择保留哪一侧) =====

export type MergeChoice = "left" | "right";

export interface MergeHunk {
    type: "same" | "change";
    left: string[];
    right: string[];
}

/**
 * 把两段文本拆成「相同块 / 差异块」。diff 核心保证 del 在 add 前,
 * 所以一个差异块里 left = 删除行、right = 新增行。
 */
export function buildMergeHunks(current: string, copy: string): MergeHunk[] {
    const ops = diffText(current, copy);
    const out: MergeHunk[] = [];
    let i = 0;
    while (i < ops.length) {
        if (ops[i].type === "equal") {
            const lines: string[] = [];
            while (i < ops.length && ops[i].type === "equal") lines.push(ops[i++].text);
            const last = out[out.length - 1];
            if (last && last.type === "same") {
                last.left.push(...lines);
                last.right.push(...lines);
            } else {
                out.push({type: "same", left: lines, right: [...lines]});
            }
            continue;
        }
        const left: string[] = [];
        const right: string[] = [];
        while (i < ops.length && ops[i].type !== "equal") {
            const op = ops[i++];
            if (op.type === "del") left.push(op.text);
            else right.push(op.text);
        }
        out.push({type: "change", left, right});
    }
    return out;
}

export function mergeHunks(hunks: MergeHunk[], choices: MergeChoice[]): string {
    const lines: string[] = [];
    hunks.forEach((h, idx) => {
        const pick = h.type === "same" ? "left" : (choices[idx] ?? "left");
        lines.push(...(pick === "right" ? h.right : h.left));
    });
    return lines.join("\n");
}

// ===== 三方逐行自动合并(基线/本机/云端) =====
//
// 只合并不重叠的改动:基线 → 本机、基线 → 云端各算一组行区间,
// 任一区间与另一侧重叠就放弃,交给人工冲突流程。行级合并不处理
// 同一行内的字符级改动,这是有意为之:宁可保守失败,也不猜内容。
export interface ChangeRange {
    start: number;   // 基线行号(0 基),含
    end: number;     // 基线行号(0 基),不含;start === end 表示插入
    lines: string[]; // 替换/插入的行
}

export interface ThreeWayMergeResult {
    ok: boolean;
    text?: string;
    reason?: string;
}

function lineChanges(base: string[], other: string[]): ChangeRange[] {
    const ops = diffText(base.join("\n"), other.join("\n"));
    const ranges: ChangeRange[] = [];
    let basePos = 0;
    let group: ChangeRange | null = null;
    const flush = (): void => {
        if (group) ranges.push(group);
        group = null;
    };
    for (const op of ops) {
        if (op.type === "equal") {
            flush();
            basePos++;
            continue;
        }
        if (!group) group = {start: basePos, end: basePos, lines: []};
        if (op.type === "del") {
            group.end = Math.max(group.end, basePos + 1);
            basePos++;
        } else {
            group.lines.push(op.text);
        }
    }
    flush();
    return ranges;
}

function rangesOverlap(a: ChangeRange, b: ChangeRange): boolean {
    if (a.start === a.end && b.start === b.end) return a.start === b.start;
    if (a.start === a.end) return b.start < a.start && a.start < b.end;
    if (b.start === b.end) return a.start < b.start && b.start < a.end;
    return a.start < b.end && b.start < a.end;
}

/** 三方合并;不能无损合并时返回 ok=false,由调用方走人工冲突副本流程。 */
export function mergeTextThreeWay(base: string, local: string, remote: string): ThreeWayMergeResult {
    if (local === remote) return {ok: true, text: local};
    if (local === base) return {ok: true, text: remote};
    if (remote === base) return {ok: true, text: local};
    const eol = base.includes("\r\n") ? "\r\n" : "\n";
    const baseLines = base.split(/\r?\n/);
    const localLines = local.split(/\r?\n/);
    const remoteLines = remote.split(/\r?\n/);
    const left = lineChanges(baseLines, localLines);
    const right = lineChanges(baseLines, remoteLines);
    for (const a of left) {
        for (const b of right) {
            if (rangesOverlap(a, b)) return {ok: false, reason: "两侧改到了同一段行"};
        }
    }
    const all = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end);
    const out: string[] = [];
    let cursor = 0;
    for (const range of all) {
        if (range.start < cursor) return {ok: false, reason: "改动区间重叠"};
        out.push(...baseLines.slice(cursor, range.start), ...range.lines);
        cursor = range.end;
    }
    out.push(...baseLines.slice(cursor));
    return {ok: true, text: out.join(eol)};
}

// ===== 兼容/展示辅助 =====

/** 只要增删数量、不关心块数的旧调用方用这个。 */
export function summarizeDiff(ops: DiffOp[]): {added: number; removed: number; changed: boolean} {
    const st = diffStats(ops);
    return {added: st.added, removed: st.removed, changed: st.added > 0 || st.removed > 0};
}

/** 纯文本差异(复制/粘贴/日志用):- 删除,+ 新增,空格相同行。 */
export function formatDiffText(ops: DiffOp[], onlyChanges = false): string {
    const lines: string[] = [];
    for (const op of ops) {
        if (onlyChanges && op.type === "equal") continue;
        const sign = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
        lines.push(`${sign}${op.text}`);
    }
    return lines.join("\n");
}
