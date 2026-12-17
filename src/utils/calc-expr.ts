// 计算器表达式求值(桌面卡片用):递归下降解析,不使用 eval / Function。
// 支持 + - * / ^、括号、后缀百分比、常用函数与常量。
export type CalcDecimalSeparator = "." | ",";

export interface CalcResult {
    ok: boolean;
    value?: number;
    error?: string;
}

/** 读取全局数字格式设置（默认点号 1,234.5；逗号时为 1 234,5）。 */
export function calcDecimalSeparator(): CalcDecimalSeparator {
    try {
        return localStorage.getItem("syfe-calc-numfmt-v1") === "comma" ? "," : ".";
    } catch {
        return ".";
    }
}

/** 把逗号小数点转成句点；函数参数列表里的逗号仍作参数分隔符。 */
function decimalCommasToPoints(input: string): string {
    let out = "";
    const calls: boolean[] = [];
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === "(") {
            calls.push(/[a-z][a-z0-9_]*$/i.test(out));
        } else if (ch === ")") {
            calls.pop();
        } else if (
            ch === "," &&
            !calls[calls.length - 1] &&
            /\d/.test(out.slice(-1)) &&
            /\d/.test(input[i + 1] ?? "")
        ) {
            out += ".";
            continue;
        }
        out += ch;
    }
    return out;
}

type Token =
    | {type: "num"; value: number}
    | {type: "id"; value: string}
    | {type: "op"; value: string}
    | {type: "lparen" | "rparen" | "comma"};

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
    sqrt: (x) => Math.sqrt(x),
    abs: (x) => Math.abs(x),
    sin: (x) => Math.sin(x),
    cos: (x) => Math.cos(x),
    tan: (x) => Math.tan(x),
    log: (x) => Math.log10(x),
    ln: (x) => Math.log(x),
    log2: (x) => Math.log2(x),
    floor: (x) => Math.floor(x),
    ceil: (x) => Math.ceil(x),
    round: (x) => Math.round(x),
    min: (...args) => Math.min(...args),
    max: (...args) => Math.max(...args),
};

const CONSTANTS: Record<string, number> = {
    pi: Math.PI,
    e: Math.E,
};

function tokenize(raw: string): Token[] | string {
    const s = raw.replace(/[，]/g, ",").replace(/[（]/g, "(").replace(/[）]/g, ")").replace(/[×]/g, "*").replace(/[÷]/g, "/")
        .replace(/[＋]/g, "+").replace(/[－]/g, "-").replace(/[−]/g, "-").replace(/\s+/g, "");
    const tokens: Token[] = [];
    let i = 0;
    while (i < s.length) {
        const ch = s[i];
        if ((ch >= "0" && ch <= "9") || ch === ".") {
            let j = i;
            let dots = 0;
            while (j < s.length && ((s[j] >= "0" && s[j] <= "9") || s[j] === ".")) {
                if (s[j] === ".") dots++;
                j++;
            }
            if (dots > 1) return "数字格式不正确";
            const text = s.slice(i, j);
            const value = Number(text);
            if (!Number.isFinite(value)) return "数字格式不正确";
            tokens.push({type: "num", value});
            i = j;
            continue;
        }
        if (/[a-zA-Z]/.test(ch)) {
            let j = i;
            while (j < s.length && /[a-zA-Z0-9_]/.test(s[j])) j++;
            tokens.push({type: "id", value: s.slice(i, j).toLowerCase()});
            i = j;
            continue;
        }
        if ("+-*/^%".includes(ch)) {
            tokens.push({type: "op", value: ch});
            i++;
            continue;
        }
        if (ch === "(") {
            tokens.push({type: "lparen"});
            i++;
            continue;
        }
        if (ch === ")") {
            tokens.push({type: "rparen"});
            i++;
            continue;
        }
        if (ch === ",") {
            tokens.push({type: "comma"});
            i++;
            continue;
        }
        return `无法识别的字符：${ch}`;
    }
    return tokens;
}

class Parser {
    private pos = 0;

    constructor(private readonly tokens: Token[]) {}

    private peek(): Token | undefined {
        return this.tokens[this.pos];
    }

    private eat(): Token | undefined {
        return this.tokens[this.pos++];
    }

    private expect(type: "lparen" | "rparen"): boolean {
        const t = this.peek();
        if (t && t.type === type) {
            this.pos++;
            return true;
        }
        return false;
    }

    parse(): number {
        if (!this.tokens.length) throw new Error("请输入算式");
        const value = this.parseExpr();
        if (this.pos < this.tokens.length) throw new Error("存在多余内容");
        if (!Number.isFinite(value)) throw new Error("结果不是有效数字");
        return value;
    }

    private parseExpr(): number {
        let left = this.parseTerm();
        while (true) {
            const t = this.peek();
            if (t?.type === "op" && (t.value === "+" || t.value === "-")) {
                this.eat();
                const right = this.parseTerm();
                left = t.value === "+" ? left + right : left - right;
            } else {
                return left;
            }
        }
    }

    private parseTerm(): number {
        let left = this.parseUnary();
        while (true) {
            const t = this.peek();
            if (t?.type === "op" && (t.value === "*" || t.value === "/")) {
                this.eat();
                const right = this.parseUnary();
                if (t.value === "/" && right === 0) throw new Error("不能除以 0");
                left = t.value === "*" ? left * right : left / right;
            } else {
                return left;
            }
        }
    }

    private parseUnary(): number {
        const t = this.peek();
        if (t?.type === "op" && (t.value === "+" || t.value === "-")) {
            this.eat();
            const v = this.parseUnary();
            return t.value === "-" ? -v : v;
        }
        return this.parsePower();
    }

    private parsePower(): number {
        const base = this.parsePostfix();
        const t = this.peek();
        if (t?.type === "op" && t.value === "^") {
            this.eat();
            const exp = this.parseUnary();
            return Math.pow(base, exp);
        }
        return base;
    }

    private parsePostfix(): number {
        let value = this.parsePrimary();
        while (true) {
            const t = this.peek();
            if (t?.type === "op" && t.value === "%") {
                this.eat();
                value /= 100;
            } else {
                return value;
            }
        }
    }

    private parsePrimary(): number {
        const t = this.eat();
        if (!t) throw new Error("算式不完整");
        if (t.type === "num") return t.value;
        if (t.type === "id") {
            const name = t.value;
            if (name in CONSTANTS) return CONSTANTS[name];
            const fn = FUNCTIONS[name];
            if (!fn) throw new Error(`未知函数或常量：${name}`);
            if (!this.expect("lparen")) throw new Error(`${name} 后需要括号`);
            const args: number[] = [];
            if (this.peek()?.type === "rparen") {
                this.eat();
            } else {
                while (true) {
                    args.push(this.parseExpr());
                    const next = this.peek();
                    if (next?.type === "comma") {
                        this.eat();
                        continue;
                    }
                    if (!this.expect("rparen")) throw new Error("缺少右括号");
                    break;
                }
            }
            if (args.length === 0) throw new Error(`${name} 缺少参数`);
            if (name !== "min" && name !== "max" && args.length !== 1) throw new Error(`${name} 只接受一个参数`);
            return fn(...args);
        }
        if (t.type === "lparen") {
            const value = this.parseExpr();
            if (!this.expect("rparen")) throw new Error("缺少右括号");
            return value;
        }
        throw new Error("表达式有误");
    }
}

export function evaluateExpression(input: string, decimalSeparator: CalcDecimalSeparator = "."): CalcResult {
    const raw = String(input ?? "").replace(/，/g, ",");
    const normalized = decimalSeparator === "," ? decimalCommasToPoints(raw) : raw;
    const tokens = tokenize(normalized);
    if (typeof tokens === "string") return {ok: false, error: tokens};
    try {
        const value = new Parser(tokens).parse();
        return {ok: true, value};
    } catch (e) {
        return {ok: false, error: (e as Error)?.message || String(e)};
    }
}

export function formatCalcValue(value: number, decimalSeparator: CalcDecimalSeparator = "."): string {
    if (!Number.isFinite(value)) return Number.isNaN(value) ? "undefined" : value > 0 ? "∞" : "-∞";
    if (value === 0) return "0";
    const abs = Math.abs(value);
    if (abs >= 1e15 || abs < 1e-6) {
        const exp = value.toExponential(6).replace(/\.?0+e/, "e");
        return decimalSeparator === "," ? exp.replace(".", ",") : exp;
    }
    const rounded = Number(value.toPrecision(12));
    const parts = rounded.toString().split(".");
    const group = decimalSeparator === "," ? "\u00A0" : ",";
    const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, group);
    return parts.length > 1 ? `${intPart}${decimalSeparator}${parts[1]}` : intPart;
}