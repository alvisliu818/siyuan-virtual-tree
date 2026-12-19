import "x-data-spreadsheet/dist/xspreadsheet.css";
import {readBinaryFile, readTextFile, writeBinaryFile, writeFile} from "../api/file";
import {getExt} from "../constants";
import {OfficeEngine} from "./types";
import {showMessage} from "siyuan";

// 表格引擎:内嵌 x-data-spreadsheet 做单元格级编辑,
// 用 SheetJS 做 .xlsx / .csv / .tsv 的双向转换。
// 0.6.205 增强：公式缓存值求值、合并单元格/列宽/行高往返、编辑栏、选区统计栏。

// x-spreadsheet 的 sheet 数据是稀疏表(带 len 字段),用 any 承载
type SheetData = any;

// Excel 工作表名限制:≤31 字符,且不能含 \ / ? * [ ] :
function safeSheetName(raw: string, index: number, used: string[]): string {
    let n = (raw || `Sheet${index + 1}`).replace(/[\\/?*[\]:]/g, "_").slice(0, 31);
    if (!n) n = `Sheet${index + 1}`;
    let candidate = n;
    let k = 2;
    while (used.indexOf(candidate) >= 0) {
        candidate = `${n.slice(0, 28)}_${k++}`;
    }
    used.push(candidate);
    return candidate;
}

function colName(index: number): string {
    let n = index + 1;
    let out = "";
    while (n > 0) {
        const rem = (n - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        n = Math.floor((n - 1) / 26);
    }
    return out;
}

function colNumber(name: string): number {
    let n = 0;
    for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

function parseA1(ref: string): {r: number; c: number} | null {
    const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(String(ref || "").trim());
    if (!m) return null;
    return {r: Math.max(0, Number(m[2]) - 1), c: colNumber(m[1])};
}

function rangeAddresses(a: string, b: string): Array<{r: number; c: number}> {
    const p1 = parseA1(a);
    const p2 = parseA1(b);
    if (!p1 || !p2) return [];
    const r1 = Math.min(p1.r, p2.r), r2 = Math.max(p1.r, p2.r);
    const c1 = Math.min(p1.c, p2.c), c2 = Math.max(p1.c, p2.c);
    const out: Array<{r: number; c: number}> = [];
    if ((r2 - r1 + 1) * (c2 - c1 + 1) > 50000) return [];
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) out.push({r, c});
    return out;
}

function workbookToSheetData(XLSX: any, wb: any): SheetData[] {
    const names: string[] = wb.SheetNames || [];
    const sheets: SheetData[] = [];
    for (const name of names) {
        const ws = wb.Sheets[name];
        if (!ws) continue;
        const rows: any = {len: 200};
        const cols: any = {len: 26};
        const merges: string[] = [];
        let maxRow = 0;
        let maxCol = 0;

        // 逐格读取，保留公式文本和格式化显示值
        const ref = ws["!ref"];
        if (ref) {
            try {
                const range = XLSX.utils.decode_range(ref);
                maxRow = Math.max(maxRow, range.e.r);
                maxCol = Math.max(maxCol, range.e.c);
                for (let r = range.s.r; r <= range.e.r; r++) {
                    let rowObj: any = null;
                    for (let c = range.s.c; c <= range.e.c; c++) {
                        const addr = XLSX.utils.encode_cell({r, c});
                        const cell = ws[addr];
                        if (!cell) continue;
                        let text = "";
                        if (cell.f) text = `=${cell.f}`;
                        else if (cell.w !== undefined) text = String(cell.w);
                        else if (cell.v !== undefined) text = String(cell.v);
                        else if (cell.t === "b") text = cell.v ? "TRUE" : "FALSE";
                        if (text === "") continue;
                        if (!rowObj) rowObj = {cells: {}};
                        rowObj.cells[c] = {text};
                    }
                    if (rowObj) rows[r] = rowObj;
                }
            } catch {
                // 非法 ref 时退回 aoa 读取
            }
        }
        const mergeList = Array.isArray(ws["!merges"]) ? ws["!merges"] : [];
        for (const m of mergeList) {
            try {
                const s = XLSX.utils.encode_cell(m.s);
                const e = XLSX.utils.encode_cell(m.e);
                merges.push(`${s}:${e}`);
                maxRow = Math.max(maxRow, m.e.r);
                maxCol = Math.max(maxCol, m.e.c);
            } catch { /* 忽略 */ }
        }
        const xCols = Array.isArray(ws["!cols"]) ? ws["!cols"] : [];
        xCols.forEach((c: any, i: number) => {
            if (!c) return;
            const width = Number(c.wpx || (c.wch ? c.wch * 7 + 5 : 0));
            if (width > 0) cols[i] = {width: Math.max(40, Math.min(600, Math.round(width)))};
        });
        const xRows = Array.isArray(ws["!rows"]) ? ws["!rows"] : [];
        xRows.forEach((r: any, i: number) => {
            if (!r) return;
            const height = Number(r.hpx || (r.hpt ? r.hpt * 1.333 : 0));
            if (height > 0) {
                rows[i] = {...(rows[i] || {}), height: Math.max(16, Math.min(400, Math.round(height)))};
            }
        });
        rows.len = Math.max(rows.len || 0, maxRow + 50, 200);
        cols.len = Math.max(cols.len || 0, maxCol + 10, 26);
        sheets.push({name, rows, cols, merges, styles: []});
    }
    if (sheets.length === 0) {
        sheets.push({name: "Sheet1", rows: {len: 200}, cols: {len: 26}, merges: [], styles: []});
    }
    return sheets;
}

// —— 轻量公式求值：为保存 xlsx 提供缓存值；复杂公式由 Excel 打开时重算 ——
function coerceNum(v: any): number {
    if (typeof v === "number") return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (v === null || v === undefined || v === "") return 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
}

function makeFormulaEvaluator(getText: (r: number, c: number) => string): (formula: string) => any {
    const cache = new Map<string, any>();
    const visiting = new Set<string>();

    const valueOfCell = (r: number, c: number): any => {
        const key = `${r},${c}`;
        if (cache.has(key)) return cache.get(key);
        if (visiting.has(key)) return 0;
        visiting.add(key);
        const raw = String(getText(r, c) ?? "").trim();
        let val: any = raw;
        if (raw.startsWith("=")) {
            try { val = evaluate(raw.slice(1)); } catch { val = 0; }
        } else if (raw !== "" && Number.isFinite(Number(raw))) {
            val = Number(raw);
        }
        visiting.delete(key);
        cache.set(key, val);
        return val;
    };

    const flatten = (args: any[]): any[] => {
        const out: any[] = [];
        for (const a of args) {
            if (Array.isArray(a)) out.push(...a);
            else out.push(a);
        }
        return out;
    };
    const nums = (args: any[]): number[] => flatten(args).map(coerceNum).filter(n => Number.isFinite(n));

    const callFn = (name: string, args: any[]): any => {
        const fn = name.toUpperCase();
        switch (fn) {
            case "SUM": return nums(args).reduce((a, b) => a + b, 0);
            case "AVERAGE": case "AVG": {
                const l = nums(args);
                return l.length ? l.reduce((a, b) => a + b, 0) / l.length : 0;
            }
            case "COUNT": return nums(args).length;
            case "COUNTA": return flatten(args).filter(v => v !== "" && v !== null && v !== undefined).length;
            case "MAX": { const l = nums(args); return l.length ? Math.max(...l) : 0; }
            case "MIN": { const l = nums(args); return l.length ? Math.min(...l) : 0; }
            case "PRODUCT": return nums(args).reduce((a, b) => a * b, 1);
            case "ABS": return Math.abs(coerceNum(args[0]));
            case "SQRT": return Math.sqrt(coerceNum(args[0]));
            case "POWER": return Math.pow(coerceNum(args[0]), coerceNum(args[1]));
            case "MOD": return coerceNum(args[0]) % coerceNum(args[1]);
            case "INT": return Math.floor(coerceNum(args[0]));
            case "ROUND": {
                const digits = Math.max(0, Math.min(10, Number(coerceNum(args[1])) || 0));
                const p = Math.pow(10, digits);
                return Math.round(coerceNum(args[0]) * p) / p;
            }
            case "IF": return coerceNum(args[0]) !== 0 ? args[1] : args[2];
            case "AND": return flatten(args).every(v => coerceNum(v) !== 0);
            case "OR": return flatten(args).some(v => coerceNum(v) !== 0);
            case "NOT": return coerceNum(args[0]) === 0;
            case "CONCAT": case "CONCATENATE": return flatten(args).map(v => v == null ? "" : String(v)).join("");
            case "LEN": return String(args[0] ?? "").length;
            case "UPPER": return String(args[0] ?? "").toUpperCase();
            case "LOWER": return String(args[0] ?? "").toLowerCase();
            case "TRIM": return String(args[0] ?? "").trim();
            case "PI": return Math.PI;
            default: throw new Error(`unsupported ${name}`);
        }
    };

    const tokenize = (src: string): string[] => {
        const tokens: string[] = [];
        let i = 0;
        while (i < src.length) {
            const ch = src[i];
            if (/\s/.test(ch)) { i++; continue; }
            if (ch === "\"") {
                let j = i + 1, s = "";
                while (j < src.length) {
                    if (src[j] === "\"" && src[j + 1] === "\"") { s += "\""; j += 2; continue; }
                    if (src[j] === "\"") break;
                    s += src[j++];
                }
                tokens.push(`"${s}"`);
                i = j + 1;
                continue;
            }
            if (/[0-9.]/.test(ch)) {
                let j = i;
                while (j < src.length && /[0-9.]/.test(src[j])) j++;
                tokens.push(src.slice(i, j));
                i = j;
                continue;
            }
            if (/[A-Za-z_$]/.test(ch)) {
                let j = i;
                while (j < src.length && /[A-Za-z0-9_$.]/.test(src[j])) j++;
                tokens.push(src.slice(i, j).toUpperCase());
                i = j;
                continue;
            }
            const two = src.slice(i, i + 2);
            if (["<=", ">=", "<>", "==", "!="].includes(two)) { tokens.push(two); i += 2; continue; }
            tokens.push(ch);
            i++;
        }
        return tokens;
    };

    const evaluate = (formula: string): any => {
        const tokens = tokenize(formula);
        let pos = 0;
        const peek = () => tokens[pos];
        const next = () => tokens[pos++];
        const prim = (): any => {
            const t = next();
            if (t === undefined) throw new Error("unexpected end");
            if (t === "(") { const v = compare(); if (next() !== ")") throw new Error(")"); return v; }
            if (t === "-") return -coerceNum(unary());
            if (t === "+") return coerceNum(unary());
            if (t.startsWith("\"")) return t.slice(1, -1);
            if (t === "TRUE") return true;
            if (t === "FALSE") return false;
            if (/^[0-9.]+$/.test(t)) return Number(t);
            if (/^[A-Z_][A-Z0-9_.]*$/.test(t)) {
                if (pos < tokens.length && tokens[pos] === "(") {
                    pos++;
                    const args: any[] = [];
                    if (peek() !== ")") {
                        while (true) {
                            args.push(compare());
                            if (peek() === ",") { pos++; continue; }
                            break;
                        }
                    }
                    if (next() !== ")") throw new Error(")");
                    return callFn(t, args);
                }
                const p1 = parseA1(t);
                if (p1) {
                    if (peek() === ":") {
                        pos++;
                        const p2 = parseA1(next());
                        if (!p2) throw new Error("bad range");
                        return rangeAddresses(t, `${colName(p2.c)}${p2.r + 1}`).map(a => valueOfCell(a.r, a.c));
                    }
                    return valueOfCell(p1.r, p1.c);
                }
                throw new Error("unknown token");
            }
            throw new Error(`unexpected ${t}`);
        };
        const unary = (): any => prim();
        const power = (): any => {
            let v = unary();
            if (peek() === "^") { pos++; v = Math.pow(coerceNum(v), coerceNum(power())); }
            return v;
        };
        const mul = (): any => {
            let v = power();
            while (peek() === "*" || peek() === "/") {
                const op = next();
                const r = power();
                v = op === "*" ? coerceNum(v) * coerceNum(r) : coerceNum(v) / coerceNum(r);
            }
            return v;
        };
        const add = (): any => {
            let v = mul();
            while (peek() === "+" || peek() === "-") {
                const op = next();
                const r = mul();
                v = op === "+" ? coerceNum(v) + coerceNum(r) : coerceNum(v) - coerceNum(r);
            }
            return v;
        };
        const concat = (): any => {
            let v = add();
            while (peek() === "&") {
                pos++;
                v = `${v ?? ""}${add() ?? ""}`;
            }
            return v;
        };
        const compare = (): any => {
            let v = concat();
            const op = peek();
            if (op && ["=", "==", "<>", "!=", ">", "<", ">=", "<="].includes(op)) {
                pos++;
                const r = concat();
                const na = coerceNum(v), nb = coerceNum(r);
                const bothNum = Number.isFinite(na) && Number.isFinite(nb);
                const a = bothNum ? na : String(v ?? "").toLowerCase();
                const b = bothNum ? nb : String(r ?? "").toLowerCase();
                switch (op) {
                    case "=": case "==": return a === b;
                    case "<>": case "!=": return a !== b;
                    case ">": return a > b;
                    case "<": return a < b;
                    case ">=": return a >= b;
                    case "<=": return a <= b;
                }
            }
            return v;
        };
        const result = compare();
        if (pos < tokens.length) throw new Error("trailing tokens");
        return result;
    };

    return (formula: string) => {
        cache.clear();
        visiting.clear();
        try {
            const v = evaluate(formula);
            return v;
        } catch {
            return null;
        }
    };
}

// x-spreadsheet 的 sheets 数组 → SheetJS workbook
function sheetDataToWorkbook(XLSX: any, sheets: SheetData[]): any {
    const wb = XLSX.utils.book_new();
    const used: string[] = [];
    const list = sheets && sheets.length ? sheets : [{name: "Sheet1", rows: {len: 1}, cols: {len: 1}, merges: [], styles: []}];
    list.forEach((sh, i) => {
        const rows = sh.rows || {};
        const ws: any = {};
        const rowKeys = Object.keys(rows)
            .filter(k => k !== "len")
            .map(Number)
            .filter(n => Number.isFinite(n))
            .sort((a, b) => a - b);
        let maxRow = 0;
        let maxCol = 0;
        let anyCell = false;

        const getText = (r: number, c: number): string => {
            const cell = rows[r]?.cells?.[c];
            return cell && cell.text !== undefined && cell.text !== null ? String(cell.text) : "";
        };
        const evalFormula = makeFormulaEvaluator(getText);

        for (const r of rowKeys) {
            const cells = rows[r]?.cells || {};
            for (const cKey of Object.keys(cells)) {
                const c = Number(cKey);
                const cell = cells[cKey];
                if (!cell) continue;
                const text = cell.text === undefined || cell.text === null ? "" : String(cell.text);
                if (text === "") continue;
                anyCell = true;
                maxRow = Math.max(maxRow, r);
                maxCol = Math.max(maxCol, c);
                const addr = XLSX.utils.encode_cell({r, c});
                if (text.startsWith("=")) {
                    const formula = text.slice(1);
                    const v = evalFormula(formula);
                    ws[addr] = {t: typeof v === "number" ? "n" : "s", f: formula, v: v === null || v === undefined ? 0 : v};
                    if (v !== null && v !== undefined) ws[addr].w = String(v);
                } else if (text !== "" && Number.isFinite(Number(text)) && !/^0\d/.test(text)) {
                    ws[addr] = {t: "n", v: Number(text), w: text};
                } else {
                    ws[addr] = {t: "s", v: text};
                }
            }
        }
        if (anyCell) {
            ws["!ref"] = XLSX.utils.encode_range({s: {r: 0, c: 0}, e: {r: maxRow, c: maxCol}});
        } else {
            ws["!ref"] = "A1";
            ws.A1 = {t: "s", v: ""};
        }
        const merges: any[] = [];
        for (const m of (Array.isArray(sh.merges) ? sh.merges : [])) {
            try {
                const [a, b] = String(m).split(":");
                const p1 = parseA1(a), p2 = parseA1(b || a);
                if (p1 && p2) merges.push({s: p1, e: p2});
            } catch { /* 忽略 */ }
        }
        if (merges.length) ws["!merges"] = merges;
        const cols: any[] = [];
        for (const key of Object.keys(sh.cols || {})) {
            if (key === "len") continue;
            const col = sh.cols[key];
            if (col && Number(col.width)) cols[Number(key)] = {wpx: Number(col.width)};
        }
        if (cols.length) ws["!cols"] = cols;
        const xRows: any[] = [];
        for (const key of Object.keys(rows)) {
            if (key === "len") continue;
            const r = rows[key];
            if (r && Number(r.height)) xRows[Number(key)] = {hpx: Number(r.height)};
        }
        if (xRows.length) ws["!rows"] = xRows;
        XLSX.utils.book_append_sheet(wb, ws, safeSheetName(sh.name, i, used));
    });
    try {
        wb.Workbook = {CalcPr: {fullCalcOnLoad: true}};
    } catch { /* 非关键 */ }
    return wb;
}

// 选区统计：数字求和 / 平均 / 计数（跳过公式错误单元格）
function selectionStats(sheet: any, sheetIndex: number, sri: number, sci: number, eri: number, eci: number): {sum: number; avg: number; count: number; cellCount: number} {
    let sum = 0, count = 0, cellCount = 0;
    const r1 = Math.min(sri, eri), r2 = Math.max(sri, eri);
    const c1 = Math.min(sci, eci), c2 = Math.max(sci, eci);
    const cap = Math.min((r2 - r1 + 1) * (c2 - c1 + 1), 10000);
    let scanned = 0;
    for (let r = r1; r <= r2 && scanned < cap; r++) {
        for (let c = c1; c <= c2 && scanned < cap; c++, scanned++) {
            const cell = sheet.cell(r, c, sheetIndex);
            const txt = cell && cell.text !== undefined && cell.text !== null ? String(cell.text).trim() : "";
            if (!txt) continue;
            cellCount++;
            if (txt.startsWith("=")) continue;
            const n = Number(txt.replace(/[$,%]/g, ""));
            if (!Number.isFinite(n)) continue;
            if (txt.endsWith("%")) {
                sum += n / 100;
            } else {
                sum += n;
            }
            count++;
        }
    }
    return {sum, avg: count ? sum / count : 0, count, cellCount};
}

export async function createSpreadsheetEngine(
    path: string,
    onDirtyChange: (dirty: boolean) => void,
): Promise<OfficeEngine> {
    const ext = getExt(path);
    const isCsv = ext === ".csv" || ext === ".tsv";

    const XLSX = await import("xlsx");

    // 读取并解析为 workbook
    let wb: any;
    if (isCsv) {
        const text = await readTextFile(path);
        wb = XLSX.read(text, {type: "string", FS: ext === ".tsv" ? "\t" : ","});
    } else {
        const buf = await readBinaryFile(path);
        wb = XLSX.read(new Uint8Array(buf), {type: "array", cellStyles: true, cellDates: false});
    }
    const sheets = workbookToSheetData(XLSX, wb);

    // 加载表格组件:该 bundle 无 UMD 导出,执行后把构造函数挂到 window.x_spreadsheet
    await import("x-data-spreadsheet/dist/xspreadsheet.js");
    const SpreadsheetCtor: any = (window as any).x_spreadsheet;
    if (typeof SpreadsheetCtor !== "function") {
        throw new Error("表格组件加载失败(window.x_spreadsheet 未定义)");
    }

    const root = document.createElement("div");
    root.className = "syfe-office syfe-office--sheet";
    // 公式栏（名称框 + fx 输入框）
    const fxBar = document.createElement("div");
    fxBar.className = "syfe-sheet-fxbar";
    fxBar.innerHTML = `<span class="syfe-sheet-fxbar__addr" id="syfe-sheet-addr">A1</span>
        <span class="syfe-sheet-fxbar__fx">fx</span>
        <input class="b3-text-field syfe-sheet-fxbar__input" id="syfe-sheet-fx" placeholder="输入值或公式，如 =SUM(A1:A10)，回车确认" autocomplete="off">`;
    root.appendChild(fxBar);
    const mount = document.createElement("div");
    mount.className = "syfe-office__sheet-mount";
    root.appendChild(mount);
    const statusBar = document.createElement("div");
    statusBar.className = "syfe-sheet-status";
    statusBar.innerHTML = `<span data-sheet-status="range">A1</span><span data-sheet-status="stats"></span><span data-sheet-status="hint">x-spreadsheet · 公式 =SUM(...)、合并、冻结、样式、撤销重做；保存写回 .xlsx</span>`;
    root.appendChild(statusBar);

    const sheet = new SpreadsheetCtor(mount, {
        mode: "edit",
        showToolbar: true,
        showBottomBar: true,
        showContextMenu: true,
        view: {
            height: () => Math.max(120, mount.clientHeight),
            width: () => Math.max(200, mount.clientWidth),
        },
        row: {len: 200, height: 25},
        col: {len: 26, width: 110, indexWidth: 60, minWidth: 60},
    });

    let dirty = false;
    let loading = true;
    let activeSheet = 0;
    let activeCell = {r: 0, c: 0};
    const addrEl = fxBar.querySelector("#syfe-sheet-addr") as HTMLElement;
    const fxInput = fxBar.querySelector("#syfe-sheet-fx") as HTMLInputElement;
    const rangeEl = statusBar.querySelector("[data-sheet-status='range']") as HTMLElement;
    const statsEl = statusBar.querySelector("[data-sheet-status='stats']") as HTMLElement;

    const sheetDataNow = (): SheetData[] => {
        try { return (sheet.getData() as SheetData[]) || sheets; } catch { return sheets; }
    };
    const cellRawText = (r: number, c: number): string => {
        const data = sheetDataNow();
        const cell = data[activeSheet]?.rows?.[r]?.cells?.[c];
        return cell && cell.text !== undefined && cell.text !== null ? String(cell.text) : "";
    };
    const syncFxBar = (r: number, c: number, sri = r, sci = c, eri = r, eci = c) => {
        activeCell = {r, c};
        const ref = `${colName(c)}${r + 1}`;
        const rangeRef = (sri === eri && sci === eci) ? ref : `${colName(sci)}${sri + 1}:${colName(eci)}${eri + 1}`;
        addrEl.textContent = rangeRef;
        if (document.activeElement !== fxInput) fxInput.value = cellRawText(r, c);
        rangeEl.textContent = rangeRef;
        const st = selectionStats(sheet, activeSheet, sri, sci, eri, eci);
        const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/\.?0+$/, "");
        statsEl.textContent = st.count ? `求和 ${fmt(st.sum)} · 平均 ${fmt(st.avg)} · 数值 ${st.count} / 非空 ${st.cellCount}` : (st.cellCount ? `非空 ${st.cellCount}` : "");
    };

    sheet.loadData(sheets);
    sheet.change(() => {
        if (loading) return;
        if (!dirty) {
            dirty = true;
            onDirtyChange(true);
        }
    });
    try {
        sheet.on("cell-selected", (cell: any, r: number, c: number) => {
            syncFxBar(r, c);
        });
        sheet.on("cells-selected", (_cell: any, p: any) => {
            if (!p) return;
            activeSheet = Number(p.sheetIndex ?? p.si ?? activeSheet) || activeSheet;
            syncFxBar(Number(p.sri) || 0, Number(p.sci) || 0, Number(p.sri) || 0, Number(p.sci) || 0, Number(p.eri) || 0, Number(p.eci) || 0);
        });
        sheet.on("cell-edited", (_text: string, r: number, c: number) => {
            if (r === activeCell.r && c === activeCell.c) fxInput.value = cellRawText(r, c);
        });
    } catch { /* 事件 API 兼容 */ }

    fxInput.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter") return;
        ev.preventDefault();
        const text = fxInput.value;
        try {
            // cellText 支持公式与普通文本；更新后触发重绘
            (sheet as any).cellText?.(activeCell.r, activeCell.c, text, activeSheet);
            (sheet as any).reRender?.();
            if (!loading && !dirty) {
                dirty = true;
                onDirtyChange(true);
            }
            showMessage(`已更新 ${colName(activeCell.c)}${activeCell.r + 1}`, 1200, "info");
        } catch (e) {
            showMessage(`写入单元格失败：${(e as Error)?.message || e}`, 2400, "error");
        }
    });
    loading = false;
    try { syncFxBar(0, 0); } catch { /* 忽略 */ }

    return {
        root,
        editable: true,
        isDirty: () => dirty,
        onDirtyChange: () => {},
        async save() {
            const data = sheetDataNow();
            const outWb = sheetDataToWorkbook(XLSX, data);
            if (isCsv) {
                const text = XLSX.write(outWb, {
                    bookType: "csv",
                    type: "string",
                    FS: ext === ".tsv" ? "\t" : ",",
                } as any);
                await writeFile(path, text);
            } else {
                const out = XLSX.write(outWb, {
                    bookType: ext === ".xlsm" ? "xlsm" : "xlsx",
                    type: "array",
                }) as ArrayBuffer;
                await writeBinaryFile(path, out);
            }
            dirty = false;
            onDirtyChange(false);
        },
        resize() {
            try {
                sheet.reRender();
            } catch {
                // 忽略渲染失败
            }
        },
        dispose() {
            mount.innerHTML = "";
            root.innerHTML = "";
        },
        toolbarActions: [
            {
                label: "公式说明",
                onClick: () => showMessage("支持 =SUM/AVERAGE/COUNT/MAX/MIN/ROUND/IF/CONCAT 等公式与单元格引用；保存为 .xlsx 时写入公式和缓存值，CSV 写出计算结果。", 4200, "info"),
            },
        ],
    };
}