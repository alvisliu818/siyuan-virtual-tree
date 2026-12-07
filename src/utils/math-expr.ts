// 极简数学表达式解析器（LMath 最小图形用）
//
// 支持变量（默认 x；参数方程传 t，极坐标传 theta；隐式方程传 x/y），
// + - * / ^、括号、隐式乘法（2x、2sin(x)）、常量 pi/e/tau，
// 以及常用单参/双参函数。没有 eval / new Function，
// 因此笔记里的表达式不能执行任意 JavaScript。
export type MathFunction = (x: number) => number;
export type MathExpression = (scope: Record<string, number>) => number;

type Node =
    | { k: "num"; v: number }
    | { k: "var"; name: string }
    | { k: "un"; op: "+" | "-"; arg: Node }
    | { k: "bin"; op: "+" | "-" | "*" | "/" | "^"; left: Node; right: Node }
    | { k: "call"; name: string; args: Node[] };

type Token = { t: "num"; v: number } | { t: "id"; v: string } | { t: "op"; v: string };

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
    sin: Math.sin, cos: Math.cos, tan: Math.tan,
    asin: Math.asin, acos: Math.acos, atan: Math.atan,
    sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
    sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp,
    ln: Math.log, log: Math.log10, log10: Math.log10,
    floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign,
    min: Math.min, max: Math.max, pow: Math.pow,
};

const CONSTANTS: Record<string, number> = {
    pi: Math.PI, e: Math.E, tau: Math.PI * 2,
};

export function normalizeMathExpression(source: string): string {
    let s = String(source || "").trim();
    if (!s) return "";
    s = s
        .replace(/\\left|\\right|\\,|\\;|\\!/g, "")
        .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, "(($1)/($2))")
        .replace(/\\sqrt\{([^{}]*)\}/g, "sqrt($1)")
        .replace(/√\s*\(/g, "sqrt(")
        .replace(/√\s*([a-zA-Z0-9.]+)/g, "sqrt($1)")
        .replace(/\|([^|]+)\|/g, "abs($1)")
        .replace(/\\cdot|\\times/g, "*")
        .replace(/\\div/g, "/")
        .replace(/\\pi/g, "pi")
        .replace(/\\theta/g, "theta")
        .replace(/\\(sin|cos|tan|asin|acos|atan|sinh|cosh|tanh|sqrt|abs|exp|ln|log|floor|ceil|round|sign|min|max|pow)\b/g, "$1")
        .replace(/[πΠ]/g, "pi")
        .replace(/θ/g, "theta")
        .replace(/[×·]/g, "*")
        .replace(/÷/g, "/")
        .replace(/[−–]/g, "-")
        .replace(/²/g, "^2")
        .replace(/³/g, "^3")
        .replace(/\s+/g, "");
    return s;
}

function tokenize(source: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    while (i < source.length) {
        const ch = source[i]!;
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (/[0-9.]/.test(ch)) {
            const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i));
            if (!match) throw new Error(`无法识别数字：${source.slice(i)}`);
            tokens.push({t: "num", v: Number(match[0])});
            i += match[0].length;
            continue;
        }
        if (/[a-zA-Z_]/.test(ch)) {
            const match = /^[a-zA-Z_][a-zA-Z_0-9]*/.exec(source.slice(i))!;
            tokens.push({t: "id", v: match[0].toLowerCase()});
            i += match[0].length;
            continue;
        }
        if ("+-*/^(),".includes(ch)) {
            tokens.push({t: "op", v: ch});
            i++;
            continue;
        }
        throw new Error(`不支持的字符：${ch}`);
    }
    return tokens;
}

class Parser {
    private pos = 0;
    private readonly variables: Set<string>;
    constructor(private readonly tokens: Token[], variables: string[] = ["x"]) {
        this.variables = new Set(variables.map((name) => name.toLowerCase()));
    }

    parse(): Node {
        const node = this.parseAdd();
        if (this.pos !== this.tokens.length) {
            throw new Error("表达式末尾有多余内容");
        }
        return node;
    }

    private peek(): Token | undefined {
        return this.tokens[this.pos];
    }

    private eat(value: string): boolean {
        const token = this.peek();
        if (token?.t === "op" && token.v === value) {
            this.pos++;
            return true;
        }
        return false;
    }

    private parseAdd(): Node {
        let left = this.parseTerm();
        for (;;) {
            if (this.eat("+")) left = {k: "bin", op: "+", left, right: this.parseTerm()};
            else if (this.eat("-")) left = {k: "bin", op: "-", left, right: this.parseTerm()};
            else return left;
        }
    }

    private parseTerm(): Node {
        let left = this.parseUnary();
        for (;;) {
            if (this.eat("*")) {
                left = {k: "bin", op: "*", left, right: this.parseUnary()};
            } else if (this.eat("/")) {
                left = {k: "bin", op: "/", left, right: this.parseUnary()};
            } else if (this.startsPrimary(this.peek())) {
                // 隐式乘法：2x、2(x+1)、x(x+1)
                left = {k: "bin", op: "*", left, right: this.parseUnary()};
            } else {
                return left;
            }
        }
    }

    private parseUnary(): Node {
        if (this.eat("+")) return this.parseUnary();
        if (this.eat("-")) return {k: "un", op: "-", arg: this.parseUnary()};
        return this.parsePower();
    }

    private parsePower(): Node {
        const left = this.parsePrimary();
        if (this.eat("^")) {
            return {k: "bin", op: "^", left, right: this.parseUnary()};
        }
        return left;
    }

    private startsPrimary(token: Token | undefined): boolean {
        return !!token && (token.t === "num" || token.t === "id" || (token.t === "op" && token.v === "("));
    }

    private parsePrimary(): Node {
        const token = this.peek();
        if (!token) throw new Error("表达式不完整");
        if (token.t === "num") {
            this.pos++;
            return {k: "num", v: token.v};
        }
        if (token.t === "id") {
            this.pos++;
            if (this.variables.has(token.v)) return {k: "var", name: token.v};
            if (Object.prototype.hasOwnProperty.call(CONSTANTS, token.v)) {
                return {k: "num", v: CONSTANTS[token.v]!};
            }
            if (!Object.prototype.hasOwnProperty.call(FUNCTIONS, token.v)) {
                throw new Error(`不支持的标识符：${token.v}`);
            }
            if (!this.eat("(")) throw new Error(`函数 ${token.v} 需要括号`);
            const args: Node[] = [];
            if (!this.eat(")")) {
                for (;;) {
                    args.push(this.parseAdd());
                    if (this.eat(")")) break;
                    if (!this.eat(",")) throw new Error(`函数 ${token.v} 的参数需要逗号分隔`);
                }
            }
            return {k: "call", name: token.v, args};
        }
        if (token.t === "op" && token.v === "(") {
            this.pos++;
            const node = this.parseAdd();
            if (!this.eat(")")) throw new Error("缺少右括号");
            return node;
        }
        throw new Error(`无法解析：${token.v}`);
    }
}

function evaluate(node: Node, scope: Record<string, number>): number {
    switch (node.k) {
        case "num": return node.v;
        case "var": return scope[node.name] ?? NaN;
        case "un": return node.op === "-" ? -evaluate(node.arg, scope) : evaluate(node.arg, scope);
        case "bin": {
            const a = evaluate(node.left, scope);
            const b = evaluate(node.right, scope);
            switch (node.op) {
                case "+": return a + b;
                case "-": return a - b;
                case "*": return a * b;
                case "/": return a / b;
                case "^": return Math.pow(a, b);
            }
        }
        // fall through
        case "call": {
            const fn = FUNCTIONS[node.name];
            if (!fn) throw new Error(`不支持函数：${node.name}`);
            return fn(...node.args.map((arg) => evaluate(arg, scope)));
        }
    }
}

export function compileMathExpression(source: string, variable = "x"): MathFunction {
    const normalized = normalizeMathExpression(source);
    if (!normalized) throw new Error("表达式为空");
    const name = variable.toLowerCase();
    const ast = new Parser(tokenize(normalized), [name]).parse();
    const scope: Record<string, number> = {[name]: 0};
    return (x: number) => {
        scope[name] = x;
        try {
            return evaluate(ast, scope);
        } catch {
            return NaN;
        }
    };
}

/** 多变量表达式，用于隐式方程 f(x,y)=0。 */
export function compileMathExpression2(source: string, variables: string[]): MathExpression {
    const normalized = normalizeMathExpression(source);
    if (!normalized) throw new Error("表达式为空");
    const names = variables.map((name) => name.toLowerCase());
    const ast = new Parser(tokenize(normalized), names).parse();
    return (scope: Record<string, number>) => {
        try {
            return evaluate(ast, scope);
        } catch {
            return NaN;
        }
    };
}

/** 数值导数，用于 _derivate 块。 */
export function derivativeOf(fn: MathFunction): MathFunction {
    return (x: number) => {
        const h = 1e-5 * Math.max(1, Math.abs(x));
        return (fn(x + h) - fn(x - h)) / (2 * h);
    };
}
