// Markdown 表格公式（Obsidian advanced-tables 公式能力的按功能实现）。
//
// 单元格以 "=" 开头即视为公式，只在渲染时求值，不改写源文件：
//   =SUM(ABOVE) / =AVERAGE(LEFT) / =MIN(ABOVE) / =MAX(LEFT) / =COUNT(LEFT)
//   =SUM(A1:A3) / =AVG(B1,B2) / =A1+B2*2 / =ROUND(A1/B1,2)
// 支持 SUM/AVG/AVERAGE/COUNT/MIN/MAX/ROUND，中文别名 求和/平均/计数/最小/最大。
// ABOVE/LEFT 只累加紧邻的连续数字单元格，遇到空/文字/表头即停止。

const FUNC_ALIASES: Record<string, string> = {
    SUM: "SUM", 求和: "SUM",
    AVG: "AVG", AVERAGE: "AVG", 平均: "AVG",
    COUNT: "COUNT", 计数: "COUNT",
    MIN: "MIN", 最小: "MIN",
    MAX: "MAX", 最大: "MAX",
    MEDIAN: "MEDIAN", 中位数: "MEDIAN",
    PRODUCT: "PRODUCT", 乘积: "PRODUCT",
    STDEV: "STDEV", STDDEV: "STDEV", 标准差: "STDEV",
    VAR: "VAR", VARIANCE: "VAR", 方差: "VAR",
    ROUND: "ROUND", 四舍五入: "ROUND",
};

export interface TableFormulaResult {
    rows: string[][];
    /** "r,c" 集合（0 基 body 行/列），用于渲染时给公式单元格加样式 */
    formulaCells: Set<string>;
}

function parseNumeric(raw: string): number | null {
    let s = String(raw ?? "").trim();
    if (!s || s.startsWith("=")) return null;
    s = s.replace(/\*\*|__|`/g, "").trim();
    let percent = false;
    if (s.endsWith("%")) { percent = true; s = s.slice(0, -1).trim(); }
    s = s.replace(/[,，\s]/g, "").replace(/^[¥$￥€£]/, "");
    if (!s || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return null;
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    return percent ? n / 100 : n;
}

function formatNumber(n: number): string {
    if (!Number.isFinite(n)) return "#ERR";
    const rounded = Math.round(n * 10000) / 10000;
    if (Object.is(rounded, -0) || rounded === 0) return "0";
    if (Math.abs(rounded) >= 1e15) return rounded.toExponential(4);
    return String(rounded);
}

function colIndexFromLetters(letters: string): number {
    let n = 0;
    for (const ch of letters.toUpperCase()) {
        const code = ch.charCodeAt(0);
        if (code < 65 || code > 90) return -1;
        n = n * 26 + (code - 64);
    }
    return n - 1;
}

function refToCoord(ref: string): {r: number; c: number} | null {
    const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim());
    if (!m) return null;
    const c = colIndexFromLetters(m[1]);
    const r = Number(m[2]) - 1;
    if (c < 0 || r < 0) return null;
    return {r, c};
}

export function evaluateTableFormulas(inputRows: string[][]): TableFormulaResult {
    const rows = inputRows.map(r => r.map(c => String(c ?? "")));
    const memo = new Map<string, number | null>();
    const resolving = new Set<string>();
    const formulaCells = new Set<string>();

    const getCellNumber = (r: number, c: number): number | null => {
        if (r < 0 || c < 0 || r >= rows.length) return null;
        const row = rows[r] || [];
        if (c >= row.length) return null;
        const key = `${r},${c}`;
        if (memo.has(key)) return memo.get(key) ?? null;
        const raw = String(row[c] ?? "").trim();
        if (!raw.startsWith("=")) {
            const n = parseNumeric(raw);
            memo.set(key, n);
            return n;
        }
        if (resolving.has(key)) return null;
        resolving.add(key);
        const val = evalFormula(raw.slice(1), r, c);
        resolving.delete(key);
        memo.set(key, val);
        return val;
    };

    const collectContiguous = (r: number, c: number, dir: "above" | "left"): number[] => {
        const out: number[] = [];
        if (dir === "above") {
            for (let rr = r - 1; rr >= 0; rr--) {
                const raw = String(rows[rr]?.[c] ?? "").trim();
                if (!raw) break;
                const n = getCellNumber(rr, c);
                if (n === null) break;
                out.push(n);
            }
        } else {
            for (let cc = c - 1; cc >= 0; cc--) {
                const raw = String(rows[r]?.[cc] ?? "").trim();
                if (!raw) break;
                const n = getCellNumber(r, cc);
                if (n === null) break;
                out.push(n);
            }
        }
        return out;
    };

    const collectRefs = (argText: string): number[] => {
        const out: number[] = [];
        for (const part of argText.split(/[,，]/).map(s => s.trim()).filter(Boolean)) {
            const range = part.split(/[:：]/).map(s => s.trim());
            if (range.length === 2) {
                const a = refToCoord(range[0]);
                const b = refToCoord(range[1]);
                if (!a || !b) continue;
                const r1 = Math.min(a.r, b.r), r2 = Math.max(a.r, b.r);
                const c1 = Math.min(a.c, b.c), c2 = Math.max(a.c, b.c);
                for (let rr = r1; rr <= r2; rr++) {
                    for (let cc = c1; cc <= c2; cc++) {
                        const n = getCellNumber(rr, cc);
                        if (n !== null) out.push(n);
                    }
                }
            } else {
                const a = refToCoord(part);
                if (!a) continue;
                const n = getCellNumber(a.r, a.c);
                if (n !== null) out.push(n);
            }
        }
        return out;
    };

    const applyFn = (fn: string, nums: number[]): number | null => {
        if (fn === "COUNT") return nums.length;
        if (fn === "ROUND") return nums.length ? nums[0] : null;
        if (!nums.length) return fn === "SUM" ? 0 : null;
        if (fn === "SUM") return nums.reduce((a, b) => a + b, 0);
        if (fn === "AVG") return nums.reduce((a, b) => a + b, 0) / nums.length;
        if (fn === "MIN") return Math.min(...nums);
        if (fn === "MAX") return Math.max(...nums);
        if (fn === "PRODUCT") return nums.reduce((a, b) => a * b, 1);
        if (fn === "VAR" || fn === "STDEV") {
            const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
            const variance = nums.length > 1 ? nums.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (nums.length - 1) : 0;
            return fn === "VAR" ? variance : Math.sqrt(variance);
        }
        if (fn === "MEDIAN") {
            const sorted = [...nums].sort((a, b) => a - b);
            const mid = Math.floor(sorted.length / 2);
            return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
        }
        return null;
    };

    const evalFormula = (exprRaw: string, r: number, c: number): number | null => {
        const expr = exprRaw.trim();
        if (!expr) return null;
        // 函数形式：FUNC(arg)
        const fm = /^([A-Za-z\u4e00-\u9fff]+)\(([\s\S]*)\)$/.exec(expr);
        if (fm) {
            const fn = FUNC_ALIASES[fm[1].toUpperCase()] || FUNC_ALIASES[fm[1]];
            if (!fn) return null;
            const inner = fm[2].trim();
            const upper = inner.toUpperCase();
            if (fn === "ROUND") {
                const parts = inner.split(/[,，]/).map(s => s.trim());
                const baseExpr = parts[0] || "";
                const digits = Math.max(0, Math.min(10, Number(parts[1]) || 0));
                const base = evalFormula(baseExpr, r, c);
                if (base === null) return null;
                const factor = Math.pow(10, digits);
                return Math.round(base * factor) / factor;
            }
            if (upper === "ABOVE") return applyFn(fn, collectContiguous(r, c, "above"));
            if (upper === "LEFT") return applyFn(fn, collectContiguous(r, c, "left"));
            return applyFn(fn, collectRefs(inner));
        }
        // 算术表达式：把单元格引用替换成数字后安全求值
        let replaced = expr.replace(/\$?([A-Za-z]+)\$?(\d+)/g, (_m, letters: string, digits: string) => {
            const coord = refToCoord(letters + digits);
            if (!coord) return "NaN";
            const n = getCellNumber(coord.r, coord.c);
            return n === null ? "0" : `(${n})`;
        });
        replaced = replaced.replace(/[，]/g, ",");
        if (!/^[0-9+\-*/().,\s]+$/.test(replaced)) return null;
        // 去掉逗号后仍保证是纯算术表达式
        const clean = replaced.replace(/,/g, "");
        if (!/^[0-9+\-*/().\s]+$/.test(clean)) return null;
        try {
            // eslint-disable-next-line no-new-func
            const val = Function(`"use strict"; return (${clean});`)();
            return typeof val === "number" && Number.isFinite(val) ? val : null;
        } catch {
            return null;
        }
    };

    const outRows = rows.map((row, r) => row.map((cell, c) => {
        const raw = String(cell ?? "").trim();
        if (!raw.startsWith("=")) return cell;
        const key = `${r},${c}`;
        formulaCells.add(key);
        if (resolving.has(key)) return cell;
        resolving.add(key);
        const val = evalFormula(raw.slice(1), r, c);
        resolving.delete(key);
        memo.set(key, val);
        return val === null ? cell : formatNumber(val);
    }));
    return {rows: outRows, formulaCells};
}