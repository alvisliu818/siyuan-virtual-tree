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
    arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan,
    csc: (x) => 1 / Math.sin(x), sec: (x) => 1 / Math.cos(x), cot: (x) => 1 / Math.tan(x),
    acsc: (x) => Math.asin(1 / x), asec: (x) => Math.acos(1 / x), acot: (x) => Math.atan(1 / x),
    arccsc: (x) => Math.asin(1 / x), arcsec: (x) => Math.acos(1 / x), arccot: (x) => Math.atan(1 / x),
    sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
    sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp,
    ln: Math.log, log: Math.log10, log10: Math.log10,
    floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign,
    min: Math.min, max: Math.max, pow: Math.pow,
};

const CONSTANTS: Record<string, number> = {
    pi: Math.PI, e: Math.E, tau: Math.PI * 2, infinity: Infinity,
};

function expandLatexBraces(source: string): string {
    let text = source.replace(/\\operatorname\s*\{([A-Za-z]+)\}/g, "$1");
    for (let guard = 0; guard < 16; guard++) {
        const next = text
            .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "(($1)/($2))")
            .replace(/\\sqrt\s*\[([^\]]*)\]\s*\{([^{}]*)\}/g, "($2)^(1/($1))")
            .replace(/\\sqrt\s*\{([^{}]*)\}/g, "sqrt($1)");
        if (next === text) break;
        text = next;
    }
    text = text.replace(/\\(arcsin|arccos|arctan|arccsc|arcsec|arccot)\b/g, "$1");
    text = text.replace(/\\(sin|cos|tan|csc|sec|cot|sinh|cosh|tanh|sqrt|abs|exp|ln|log|floor|ceil|round|sign|min|max|pow)\b/g, "$1");
    // LaTeX 常见无括号写法：\sin x、\cos\theta
    text = text.replace(/(?:\\|^|\b)(sin|cos|tan|csc|sec|cot|sinh|cosh|tanh|ln|log)\s+([a-zA-Z])\b/gi, "$1($2)");
    text = text
        .replace(/\^\s*\{([^{}]*)\}/g, "^($1)")
        .replace(/_\s*\{([^{}]*)\}/g, "_$1")
        .replace(/\{/g, "(")
        .replace(/\}/g, ")");
    return text;
}

export function normalizeMathExpression(source: string): string {
    let s = String(source || "").trim();
    if (!s) return "";
    s = s
        .replace(/\\left|\\right|\\,|\\;|\\!/g, "")
        .replace(/⌊([^⌋]+)⌋/g, "floor($1)")
        .replace(/⌈([^⌉]+)⌉/g, "ceil($1)");
    s = expandLatexBraces(s);
    s = s
        .replace(/√\s*\(/g, "sqrt(")
        .replace(/√\s*([a-zA-Z0-9.]+)/g, "sqrt($1)")
        .replace(/\|([^|]+)\|/g, "abs($1)")
        .replace(/\\cdot|\\times/g, "*")
        .replace(/\\div/g, "/")
        .replace(/\\pi/g, "pi")
        .replace(/\\theta/g, "theta")
        .replace(/\\infty/g, "infinity")
        .replace(/[πΠ]/g, "pi")
        .replace(/θ/g, "theta")
        .replace(/[×·]/g, "*")
        .replace(/÷/g, "/")
        .replace(/[−–]/g, "-")
        .replace(/²/g, "^2")
        .replace(/³/g, "^3")
        .replace(/\*\*/g, "^")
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

// ===== 符号运算（LMath 的导数/积分解析展示） =====

const numNode = (v: number): Node => ({k: "num", v});
const varNode = (name: string): Node => ({k: "var", name});
const unNode = (op: "+" | "-", arg: Node): Node => ({k: "un", op, arg});
const binNode = (op: "+" | "-" | "*" | "/" | "^", left: Node, right: Node): Node => ({k: "bin", op, left, right});
const callNode = (name: string, args: Node[]): Node => ({k: "call", name, args});

function isNumNode(n: Node): n is {k: "num"; v: number} {
    return n.k === "num";
}

function hasVariable(node: Node, variable: string): boolean {
    switch (node.k) {
        case "num": return false;
        case "var": return node.name === variable;
        case "un": return hasVariable(node.arg, variable);
        case "bin": return hasVariable(node.left, variable) || hasVariable(node.right, variable);
        case "call": return node.args.some(arg => hasVariable(arg, variable));
    }
}

function formatSymbolicNumber(v: number): string {
    if (!Number.isFinite(v)) return Number.isNaN(v) ? "NaN" : (v > 0 ? "∞" : "−∞");
    if (Math.abs(v) < 1e-12) return "0";
    if (Number.isInteger(v)) return String(v);
    const abs = Math.abs(v);
    if (abs >= 1e7 || abs < 1e-5) {
        return v.toExponential(4).replace(/\.?0+e/, "e").replace("e+", "e");
    }
    return String(Math.round(v * 1e6) / 1e6);
}

function simplifyMathNode(node: Node): Node {
    switch (node.k) {
        case "num":
        case "var":
            return node;
        case "un": {
            const arg = simplifyMathNode(node.arg);
            if (arg.k === "num") return numNode(node.op === "-" ? -arg.v : arg.v);
            if (node.op === "+") return arg;
            if (arg.k === "un" && arg.op === "-") return arg.arg;
            return unNode(node.op, arg);
        }
        case "call":
            return callNode(node.name, node.args.map(simplifyMathNode));
        case "bin": {
            let left = simplifyMathNode(node.left);
            let right = simplifyMathNode(node.right);
            if (left.k === "num" && right.k === "num") {
                const a = left.v;
                const b = right.v;
                switch (node.op) {
                    case "+": return numNode(a + b);
                    case "-": return numNode(a - b);
                    case "*": return numNode(a * b);
                    case "/": return numNode(a / b);
                    case "^": return numNode(Math.pow(a, b));
                }
            }
            if (node.op === "+") {
                if (left.k === "num" && left.v === 0) return right;
                if (right.k === "num" && right.v === 0) return left;
                if (right.k === "un" && right.op === "-") return simplifyMathNode(binNode("-", left, right.arg));
            }
            if (node.op === "-") {
                if (right.k === "num" && right.v === 0) return left;
                if (left.k === "num" && left.v === 0) return simplifyMathNode(unNode("-", right));
                if (right.k === "un" && right.op === "-") return simplifyMathNode(binNode("+", left, right.arg));
            }
            if (node.op === "*") {
                if ((left.k === "num" && left.v === 0) || (right.k === "num" && right.v === 0)) return numNode(0);
                if (left.k === "num" && left.v === 1) return right;
                if (right.k === "num" && right.v === 1) return left;
                // 合并嵌套的数值系数：2*(3*x) → 6*x
                const factors: Node[] = [];
                const collect = (n: Node) => {
                    if (n.k === "bin" && n.op === "*") {
                        collect(n.left);
                        collect(n.right);
                    } else {
                        factors.push(n);
                    }
                };
                collect(binNode("*", left, right));
                let coeff = 1;
                const rest: Node[] = [];
                for (const factor of factors) {
                    if (factor.k === "num") coeff *= factor.v;
                    else rest.push(factor);
                }
                if (coeff === 0) return numNode(0);
                if (coeff !== 1) rest.unshift(numNode(coeff));
                if (!rest.length) return numNode(coeff);
                let out = rest[0]!;
                for (let i = 1; i < rest.length; i++) out = binNode("*", out, rest[i]!);
                return out;
            }
            if (node.op === "/") {
                if (left.k === "num" && left.v === 0) return numNode(0);
                if (right.k === "num" && right.v === 1) return left;
                if (right.k === "num" && right.v === -1) return simplifyMathNode(unNode("-", left));
            }
            if (node.op === "^") {
                if (right.k === "num" && right.v === 0) return numNode(1);
                if (right.k === "num" && right.v === 1) return left;
                if (left.k === "num" && left.v === 1) return numNode(1);
            }
            return binNode(node.op, left, right);
        }
    }
}

function formatMathNode(node: Node, parentPrec = 0, isRight = false): string {
    switch (node.k) {
        case "num":
            return formatSymbolicNumber(node.v);
        case "var":
            return node.name;
        case "un": {
            const inner = formatMathNode(node.arg, 4);
            const text = `${node.op === "-" ? "-" : ""}${inner}`;
            return parentPrec > 3 ? `(${text})` : text;
        }
        case "call":
            return `${node.name}(${node.args.map(arg => formatMathNode(arg, 0)).join(", ")})`;
        case "bin": {
            const prec = node.op === "+" || node.op === "-" ? 1 : node.op === "*" || node.op === "/" ? 2 : 3;
            const left = formatMathNode(node.left, prec, false);
            const right = formatMathNode(node.right, prec, true);
            const text = node.op === "*" ? `${left}*${right}` : node.op === "^" ? `${left}^${right}` : `${left} ${node.op === "+" ? "+" : node.op === "-" ? "-" : "/"} ${right}`;
            const needParen = prec < parentPrec || (prec === parentPrec && isRight && (node.op === "-" || node.op === "/" || node.op === "^"));
            return needParen ? `(${text})` : text;
        }
    }
}

function parseSymbolic(source: string, variable: string): Node | null {
    try {
        const normalized = normalizeMathExpression(source);
        if (!normalized) return null;
        const name = variable.toLowerCase();
        return simplifyMathNode(new Parser(tokenize(normalized), [name]).parse());
    } catch {
        return null;
    }
}

function differentiateNode(node: Node, variable: string): Node | null {
    switch (node.k) {
        case "num": return numNode(0);
        case "var": return numNode(node.name === variable ? 1 : 0);
        case "un": {
            const inner = differentiateNode(node.arg, variable);
            return inner ? simplifyMathNode(unNode(node.op, inner)) : null;
        }
        case "bin": {
            const dl = differentiateNode(node.left, variable);
            const dr = differentiateNode(node.right, variable);
            if (!dl || !dr) return null;
            if (node.op === "+") return simplifyMathNode(binNode("+", dl, dr));
            if (node.op === "-") return simplifyMathNode(binNode("-", dl, dr));
            if (node.op === "*") {
                return simplifyMathNode(binNode("+", binNode("*", dl, node.right), binNode("*", node.left, dr)));
            }
            if (node.op === "/") {
                return simplifyMathNode(binNode("/", binNode("-", binNode("*", dl, node.right), binNode("*", node.left, dr)), binNode("^", node.right, numNode(2))));
            }
            // d(u^v)
            const hasV = hasVariable(node.right, variable);
            const hasU = hasVariable(node.left, variable);
            if (!hasV) return simplifyMathNode(binNode("*", binNode("*", node.right, binNode("^", node.left, binNode("-", node.right, numNode(1)))), dl));
            if (!hasU) return simplifyMathNode(binNode("*", binNode("*", binNode("^", node.left, node.right), callNode("ln", [node.left])), dr));
            const term1 = binNode("*", dr, callNode("ln", [node.left]));
            const term2 = binNode("/", binNode("*", node.right, dl), node.left);
            return simplifyMathNode(binNode("*", binNode("^", node.left, node.right), binNode("+", term1, term2)));
        }
        case "call": {
            if (!node.args.length) return null;
            const u = node.args[0]!;
            const du = differentiateNode(u, variable);
            if (!du) return null;
            const chain = (outer: Node): Node => simplifyMathNode(binNode("*", outer, du));
            switch (node.name) {
                case "sin": return chain(callNode("cos", [u]));
                case "cos": return chain(unNode("-", callNode("sin", [u])));
                case "tan": return chain(binNode("/", numNode(1), binNode("^", callNode("cos", [u]), numNode(2))));
                case "csc": return chain(unNode("-", binNode("/", callNode("cos", [u]), binNode("^", callNode("sin", [u]), numNode(2)))));
                case "sec": return chain(binNode("/", callNode("sin", [u]), binNode("^", callNode("cos", [u]), numNode(2))));
                case "cot": return chain(unNode("-", binNode("/", numNode(1), binNode("^", callNode("sin", [u]), numNode(2)))));
                case "asin":
                case "arcsin": return chain(binNode("/", numNode(1), callNode("sqrt", [binNode("-", numNode(1), binNode("^", u, numNode(2)))])));
                case "acos":
                case "arccos": return chain(unNode("-", binNode("/", numNode(1), callNode("sqrt", [binNode("-", numNode(1), binNode("^", u, numNode(2)))]))));
                case "atan":
                case "arctan": return chain(binNode("/", numNode(1), binNode("+", numNode(1), binNode("^", u, numNode(2)))));
                case "sinh": return chain(callNode("cosh", [u]));
                case "cosh": return chain(callNode("sinh", [u]));
                case "tanh": return chain(binNode("/", numNode(1), binNode("^", callNode("cosh", [u]), numNode(2))));
                case "exp": return chain(callNode("exp", [u]));
                case "ln": return chain(binNode("/", numNode(1), u));
                case "log":
                case "log10": return chain(binNode("/", numNode(1), binNode("*", u, numNode(Math.LN10))));
                case "sqrt": return chain(binNode("/", numNode(1), binNode("*", numNode(2), callNode("sqrt", [u]))));
                case "abs": return chain(callNode("sign", [u]));
                default: return null;
            }
        }
    }
}

/** 符号求导并返回简化后的表达式文本；无法符号化时返回 null（调用方可退回数值导数）。 */
export function differentiateMathExpression(source: string, variable = "x"): string | null {
    const ast = parseSymbolic(source, variable);
    if (!ast) return null;
    const result = differentiateNode(ast, variable);
    if (!result) return null;
    return formatMathNode(simplifyMathNode(result));
}

function integrateNode(node: Node, variable: string, depth = 0): Node | null {
    if (depth > 24) return null;
    const x = varNode(variable);
    if (!hasVariable(node, variable)) return binNode("*", node, x);
    if (node.k === "var") return binNode("/", binNode("^", x, numNode(2)), numNode(2));
    if (node.k === "un") {
        const inner = integrateNode(node.arg, variable, depth + 1);
        return inner ? unNode(node.op, inner) : null;
    }
    if (node.k === "bin") {
        if (node.op === "+" || node.op === "-") {
            const l = integrateNode(node.left, variable, depth + 1);
            const r = integrateNode(node.right, variable, depth + 1);
            if (!l || !r) return null;
            return binNode(node.op, l, r);
        }
        if (node.op === "*") {
            if (!hasVariable(node.left, variable)) {
                const r = integrateNode(node.right, variable, depth + 1);
                return r ? binNode("*", node.left, r) : null;
            }
            if (!hasVariable(node.right, variable)) {
                const l = integrateNode(node.left, variable, depth + 1);
                return l ? binNode("*", l, node.right) : null;
            }
            return null;
        }
        if (node.op === "/") {
            if (!hasVariable(node.right, variable)) {
                const l = integrateNode(node.left, variable, depth + 1);
                return l ? binNode("/", l, node.right) : null;
            }
            if (node.right.k === "var" && node.right.name === variable) {
                if (!hasVariable(node.left, variable)) {
                    return binNode("*", node.left, callNode("ln", [callNode("abs", [x])]));
                }
                return null;
            }
            return null;
        }
        if (node.op === "^") {
            if (!hasVariable(node.left, variable)) {
                if (node.right.k === "var" && node.right.name === variable) {
                    return binNode("/", binNode("^", node.left, x), callNode("ln", [node.left]));
                }
                return null;
            }
            if (node.left.k === "var" && node.left.name === variable && node.right.k === "num") {
                const n = node.right.v;
                if (Math.abs(n + 1) < 1e-12) return callNode("ln", [callNode("abs", [x])]);
                return binNode("/", binNode("^", x, numNode(n + 1)), numNode(n + 1));
            }
            return null;
        }
    }
    if (node.k === "call" && node.args.length === 1) {
        const u = node.args[0]!;
        const du = differentiateNode(u, variable);
        const simpDu = du ? simplifyMathNode(du) : null;
        const linear = simpDu && isNumNode(simpDu) && Math.abs(simpDu.v) > 1e-12 ? simpDu.v : null;
        if (linear !== null) {
            switch (node.name) {
                case "sin": return binNode("/", unNode("-", callNode("cos", [u])), numNode(linear));
                case "cos": return binNode("/", callNode("sin", [u]), numNode(linear));
                case "exp": return binNode("/", callNode("exp", [u]), numNode(linear));
                case "sinh": return binNode("/", callNode("cosh", [u]), numNode(linear));
                case "cosh": return binNode("/", callNode("sinh", [u]), numNode(linear));
                case "tan": return binNode("/", unNode("-", callNode("ln", [callNode("abs", [callNode("cos", [u])])])), numNode(linear));
                case "ln": return binNode("/", binNode("-", binNode("*", u, callNode("ln", [u])), u), numNode(linear));
                case "sqrt": return binNode("/", binNode("*", numNode(2 / 3), binNode("^", u, numNode(1.5))), numNode(linear));
                default: break;
            }
        }
        if (u.k === "var" && u.name === variable) {
            if (node.name === "ln") return binNode("-", binNode("*", x, callNode("ln", [x])), x);
            if (node.name === "sqrt") return binNode("*", numNode(2 / 3), binNode("^", x, numNode(1.5)));
        }
    }
    return null;
}

/** 符号不定积分（常见多项式/三角/指数/对数形式），失败返回 null。 */
export function integrateMathExpression(source: string, variable = "x"): string | null {
    const ast = parseSymbolic(source, variable);
    if (!ast) return null;
    const result = integrateNode(ast, variable);
    if (!result) return null;
    return formatMathNode(simplifyMathNode(result));
}
