// 行级 diff 与冲突合并(time-machine 的纯逻辑层)
//
// 经典 LCS;超过格数上限退化为按行计数的粗 diff,避免大文件卡死渲染。
// 冲突合并把「当前文件」与「冲突副本」拆成 same/change 块,用户逐块选择。
export interface DiffOp {
    type: "same" | "add" | "del";
    text: string;
    oldLine: number;
    newLine: number;
}

export type MergeChoice = "left" | "right";

export interface MergeHunk {
    type: "same" | "change";
    left: string[];
    right: string[];
}

const MAX_CELLS = 4_000_000;

export function diffLines(before: string, after: string): DiffOp[] {
    const a = before.split(/\r?\n/);
    const b = after.split(/\r?\n/);
    const n = a.length;
    const m = b.length;
    if (n * m > MAX_CELLS) return coarseDiff(a, b);
    const dp: Uint32Array[] = Array.from({length: n + 1}, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const ops: DiffOp[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            ops.push({type: "same", text: a[i], oldLine: i + 1, newLine: j + 1});
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push({type: "del", text: a[i], oldLine: i + 1, newLine: 0});
            i++;
        } else {
            ops.push({type: "add", text: b[j], oldLine: 0, newLine: j + 1});
            j++;
        }
    }
    while (i < n) ops.push({type: "del", text: a[i], oldLine: ++i, newLine: 0});
    while (j < m) ops.push({type: "add", text: b[j], oldLine: 0, newLine: ++j});
    return ops;
}

function coarseDiff(a: string[], b: string[]): DiffOp[] {
    const counts = new Map<string, number>();
    for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
    const ops: DiffOp[] = [];
    const used = new Map<string, number>();
    b.forEach((line, idx) => {
        const left = (counts.get(line) ?? 0) - (used.get(line) ?? 0);
        if (left > 0) {
            used.set(line, (used.get(line) ?? 0) + 1);
            ops.push({type: "same", text: line, oldLine: idx + 1, newLine: idx + 1});
        } else {
            ops.push({type: "add", text: line, oldLine: 0, newLine: idx + 1});
        }
    });
    a.forEach((line, idx) => {
        const left = (counts.get(line) ?? 0) - (used.get(line) ?? 0);
        if (left > 0) {
            used.set(line, (used.get(line) ?? 0) + 1);
            ops.push({type: "del", text: line, oldLine: idx + 1, newLine: 0});
        }
    });
    return ops;
}

export function summarizeDiff(ops: DiffOp[]): {added: number; removed: number; changed: boolean} {
    let added = 0;
    let removed = 0;
    for (const op of ops) {
        if (op.type === "add") added++;
        else if (op.type === "del") removed++;
    }
    return {added, removed, changed: added > 0 || removed > 0};
}

export function buildMergeHunks(current: string, copy: string): MergeHunk[] {
    const ops = diffLines(current, copy);
    const out: MergeHunk[] = [];
    let i = 0;
    while (i < ops.length) {
        if (ops[i].type === "same") {
            const lines: string[] = [];
            while (i < ops.length && ops[i].type === "same") lines.push(ops[i++].text);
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
        while (i < ops.length && ops[i].type !== "same") {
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

export function relativeTime(at: number, now = Date.now()): string {
    if (!at) return "时间未知";
    const delta = now - at;
    if (delta < 0) return "刚刚";
    const min = Math.floor(delta / 60000);
    if (min < 1) return "刚刚";
    if (min < 60) return `${min} 分钟前`;
    const hour = Math.floor(min / 60);
    if (hour < 24) return `${hour} 小时前`;
    const day = Math.floor(hour / 24);
    if (day < 30) return `${day} 天前`;
    const d = new Date(at);
    const pad = (v: number) => String(v).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
