// LMath 运行设置（从参考 modules/lmath host-obsidian/ajustes.ts 按功能并入）。
// 偏好用于已挂载图块：语言、角度单位、显著点标记、自动取景、自动解出 y=f(x) 与单位圆吸附。
export type LmathAngleUnit = "degrees" | "radians" | "gradians";
export type LmathLanguage = "zh" | "en" | "es" | "pt" | "de";

export interface LmathRuntimeSettings {
    autoSolve: boolean;
    showNotablePoints: boolean;
    autoFrame: boolean;
    angleUnit: LmathAngleUnit;
    snapAngles: boolean;
    language: LmathLanguage;
}

/** 目标默认值：保留思源版既有显示（中文、角度、显著点），其余与参考默认一致。 */
export const DEFAULT_LMATH_RUNTIME_SETTINGS: LmathRuntimeSettings = {
    autoSolve: false,
    showNotablePoints: true,
    autoFrame: true,
    angleUnit: "degrees",
    snapAngles: true,
    language: "zh",
};

export const LMATH_ANGLE_UNITS: LmathAngleUnit[] = ["degrees", "radians", "gradians"];
export const LMATH_LANGUAGES: LmathLanguage[] = ["zh", "en", "es", "pt", "de"];

function asBool(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

export function normalizeLmathAngleUnit(value: unknown): LmathAngleUnit {
    const v = String(value ?? "").toLowerCase();
    return (LMATH_ANGLE_UNITS as string[]).includes(v) ? v as LmathAngleUnit : DEFAULT_LMATH_RUNTIME_SETTINGS.angleUnit;
}

export function normalizeLmathLanguage(value: unknown): LmathLanguage {
    const v = String(value ?? "").toLowerCase();
    return (LMATH_LANGUAGES as string[]).includes(v) ? v as LmathLanguage : DEFAULT_LMATH_RUNTIME_SETTINGS.language;
}

export function normalizeLmathRuntimeSettings(config: Record<string, any> | null | undefined): LmathRuntimeSettings {
    const cfg = config || {};
    return {
        autoSolve: asBool(cfg.lmathAutoSolve, DEFAULT_LMATH_RUNTIME_SETTINGS.autoSolve),
        showNotablePoints: asBool(cfg.lmathShowNotablePoints, DEFAULT_LMATH_RUNTIME_SETTINGS.showNotablePoints),
        autoFrame: asBool(cfg.lmathAutoFrame, DEFAULT_LMATH_RUNTIME_SETTINGS.autoFrame),
        angleUnit: normalizeLmathAngleUnit(cfg.lmathAngleUnit),
        snapAngles: asBool(cfg.lmathSnapAngles, DEFAULT_LMATH_RUNTIME_SETTINGS.snapAngles),
        language: normalizeLmathLanguage(cfg.lmathLanguage),
    };
}

export const resolveLmathRuntimeSettings = normalizeLmathRuntimeSettings;

export function lmathSettingsSignature(settings: LmathRuntimeSettings): string {
    return [
        settings.autoSolve ? 1 : 0,
        settings.showNotablePoints ? 1 : 0,
        settings.autoFrame ? 1 : 0,
        settings.angleUnit,
        settings.snapAngles ? 1 : 0,
        settings.language,
    ].join("|");
}

function compactNumber(value: number): string {
    const abs = Math.abs(value);
    if ((abs >= 1e5 || (abs > 0 && abs < 1e-3))) return value.toExponential(2);
    const rounded = Math.round(value * 1000) / 1000;
    return String(Object.is(rounded, -0) ? 0 : rounded);
}

function formatPiRadians(radians: number): string {
    if (!Number.isFinite(radians)) return "—";
    if (Math.abs(radians) < 1e-10) return "0";
    const ratio = radians / Math.PI;
    for (const denom of [1, 2, 3, 4, 6, 12]) {
        const num = ratio * denom;
        if (Math.abs(num - Math.round(num)) < 1e-7) {
            const n = Math.round(num);
            const sign = n < 0 ? "−" : "";
            const absN = Math.abs(n);
            const numerator = absN === 1 ? "π" : `${absN}π`;
            return denom === 1 ? `${sign}${numerator}` : `${sign}${numerator}/${denom}`;
        }
    }
    return `${compactNumber(radians)} rad`;
}

/** 角度输入始终按弧度保存；此函数只负责按设置单位显示。 */
export function formatLmathAngle(radians: number, unit: LmathAngleUnit): string {
    if (!Number.isFinite(radians)) return "—";
    if (unit === "radians") return formatPiRadians(radians);
    if (unit === "gradians") {
        const g = radians * 200 / Math.PI;
        return `${compactNumber(g)} grad`;
    }
    const deg = radians * 180 / Math.PI;
    return `${compactNumber(deg)}°`;
}

/** 单位圆拖动：靠近 15° 的整数倍时吸附（参考 imanTrig）。 */
export function snapLmathAngle(radians: number, snap: boolean, toleranceDegrees = 6): number {
    if (!snap || !Number.isFinite(radians)) return radians;
    const step = Math.PI / 12;
    const snapped = Math.round(radians / step) * step;
    const tolerance = Math.max(0, toleranceDegrees) * Math.PI / 180;
    return Math.abs(radians - snapped) <= tolerance ? snapped : radians;
}

export interface LmathText {
    titleGraph: string;
    titleSystem: string;
    titleDerivate: string;
    titleIntegral: string;
    titleTrig: string;
    titleVector: string;
    titleImplicit: string;
    titlePolar: string;
    titleParam: string;
    hintPlot: string;
    reset: string;
    errorPrefix: string;
    implicitLabel: (line: string) => string;
    paramLabel: (xExpr: string, yExpr: string, domain?: string) => string;
    polarLabel: (expr: string, domain?: string) => string;
    derivativeLabel: (expr: string, symbolic: string | null) => string;
    integralLabel: (prefix: string, a: string, b: string, expr: string, variable: string, shown: string) => string;
    autoSolvedLabel: (branch: string, raw: string) => string;
    solutionsTitle: (n: number) => string;
    solutionsEmptyImplicit: string;
    solutionsEmptyExplicit: string;
    paramUpdateFailed: string;
    vectorHint: string;
    vectorKindVector: string;
    vectorKindPoint: string;
    vectorKindField: string;
    vectorKindExpr: string;
    vectorEmptyField: string;
    vectorEmptyNumeric: string;
    vectorDot: string;
    vectorNorm: string;
    vectorAngle: string;
    trigHint: string;
    trigDragHint: string;
    trigError: (label: string, error: string) => string;
    trigValue: (label: string, angle: string, point: string) => string;
}

const ZH: LmathText = {
    titleGraph: "函数图",
    titleSystem: "方程组",
    titleDerivate: "导数图",
    titleIntegral: "定积分",
    titleTrig: "单位圆",
    titleVector: "向量",
    titleImplicit: "隐式曲线",
    titlePolar: "极坐标",
    titleParam: "参数曲线",
    hintPlot: "拖动平移 · 滚轮缩放",
    reset: "重置",
    errorPrefix: "无法绘制：",
    implicitLabel: (line) => `隐式曲线 ${line}`,
    paramLabel: (x, y, domain) => `参数曲线 x(t)=${x}, y(t)=${y}${domain ? `（${domain}）` : ""}`,
    polarLabel: (expr, domain) => `r(θ) = ${expr}${domain ? `（${domain}）` : ""}`,
    derivativeLabel: (expr, symbolic) => symbolic ? `f(x) = ${expr} · f'(x) = ${symbolic}` : `f(x) = ${expr} · f'(x)（数值）`,
    integralLabel: (prefix, a, b, expr, variable, shown) => `${prefix}∫_[${a}, ${b}] ${expr} d${variable} = ${shown}`,
    autoSolvedLabel: (branch, raw) => `自动解出 y${branch} = … · ${raw}`,
    solutionsTitle: (n) => `方程组解（${n}）`,
    solutionsEmptyImplicit: "含隐式方程，交点请结合图像观察",
    solutionsEmptyExplicit: "未找到显式曲线交点",
    paramUpdateFailed: "参数更新失败：",
    vectorHint: "小写为向量 · 大写为点 · 数值自动绘制",
    vectorKindVector: "向量",
    vectorKindPoint: "点",
    vectorKindField: "向量场",
    vectorKindExpr: "表达式",
    vectorEmptyField: "向量场不绘制单支箭头",
    vectorEmptyNumeric: "没有可绘制的向量或点",
    vectorDot: "点积",
    vectorNorm: "模",
    vectorAngle: "夹角",
    trigHint: "在圆上拖动点位 · 角度来自块内容",
    trigDragHint: "拖动圆上点位调整预览，不改写笔记",
    trigError: (label, error) => `${label}：${error}`,
    trigValue: (label, angle, point) => `${label} = ${angle} · ${point}`,
};

const EN: LmathText = {
    titleGraph: "Graph",
    titleSystem: "System",
    titleDerivate: "Derivative",
    titleIntegral: "Definite integral",
    titleTrig: "Unit circle",
    titleVector: "Vector",
    titleImplicit: "Implicit curve",
    titlePolar: "Polar curve",
    titleParam: "Parametric curve",
    hintPlot: "Drag to pan · wheel to zoom",
    reset: "Reset",
    errorPrefix: "Cannot draw: ",
    implicitLabel: (line) => `Implicit curve ${line}`,
    paramLabel: (x, y, domain) => `Parametric x(t)=${x}, y(t)=${y}${domain ? ` (${domain})` : ""}`,
    polarLabel: (expr, domain) => `r(θ) = ${expr}${domain ? ` (${domain})` : ""}`,
    derivativeLabel: (expr, symbolic) => symbolic ? `f(x) = ${expr} · f'(x) = ${symbolic}` : `f(x) = ${expr} · f'(x) (numeric)`,
    integralLabel: (prefix, a, b, expr, variable, shown) => `${prefix}∫_[${a}, ${b}] ${expr} d${variable} = ${shown}`,
    autoSolvedLabel: (branch, raw) => `Solved y${branch} = … · ${raw}`,
    solutionsTitle: (n) => `System solutions (${n})`,
    solutionsEmptyImplicit: "Contains an implicit equation; inspect intersections visually",
    solutionsEmptyExplicit: "No intersections found between explicit curves",
    paramUpdateFailed: "Parameter update failed: ",
    vectorHint: "lowercase = vector · uppercase = point · numeric values drawn",
    vectorKindVector: "Vector",
    vectorKindPoint: "Point",
    vectorKindField: "Vector field",
    vectorKindExpr: "Expression",
    vectorEmptyField: "Vector fields do not draw a single arrow",
    vectorEmptyNumeric: "No vector or point to draw",
    vectorDot: "Dot",
    vectorNorm: "Norm",
    vectorAngle: "Angle",
    trigHint: "Drag a point on the circle · angles come from the block",
    trigDragHint: "Drag a point on the circle to preview; the note is not modified",
    trigError: (label, error) => `${label}: ${error}`,
    trigValue: (label, angle, point) => `${label} = ${angle} · ${point}`,
};

const ES: LmathText = {
    ...EN,
    titleGraph: "Gráfica",
    titleSystem: "Sistema",
    titleDerivate: "Derivada",
    titleIntegral: "Integral definida",
    titleTrig: "Círculo unidad",
    titleVector: "Vector",
    titleImplicit: "Curva implícita",
    titlePolar: "Curva polar",
    titleParam: "Curva paramétrica",
    hintPlot: "Arrastra para mover · rueda para zoom",
    reset: "Restablecer",
    errorPrefix: "No se puede dibujar: ",
    solutionsTitle: (n) => `Soluciones del sistema (${n})`,
    solutionsEmptyImplicit: "Contiene una ecuación implícita; observa las intersecciones",
    solutionsEmptyExplicit: "No se encontraron intersecciones",
    vectorEmptyNumeric: "No hay vectores ni puntos para dibujar",
    trigHint: "Arrastra un punto del círculo · ángulos del bloque",
    trigDragHint: "Arrastra un punto para previsualizar sin modificar la nota",
};

const PT: LmathText = {
    ...EN,
    titleGraph: "Gráfico",
    titleSystem: "Sistema",
    titleDerivate: "Derivada",
    titleIntegral: "Integral definida",
    titleTrig: "Círculo unitário",
    titleVector: "Vetor",
    titleImplicit: "Curva implícita",
    titlePolar: "Curva polar",
    titleParam: "Curva paramétrica",
    hintPlot: "Arraste para mover · roda para zoom",
    reset: "Redefinir",
    errorPrefix: "Não é possível desenhar: ",
    solutionsTitle: (n) => `Soluções do sistema (${n})`,
    solutionsEmptyImplicit: "Contém uma equação implícita; observe as interseções",
    solutionsEmptyExplicit: "Nenhuma interseção encontrada",
    vectorEmptyNumeric: "Nenhum vetor ou ponto para desenhar",
    trigHint: "Arraste um ponto no círculo · ângulos vêm do bloco",
    trigDragHint: "Arraste um ponto para pré-visualizar sem alterar a nota",
};

const DE: LmathText = {
    ...EN,
    titleGraph: "Graph",
    titleSystem: "Gleichungssystem",
    titleDerivate: "Ableitung",
    titleIntegral: "Bestimmtes Integral",
    titleTrig: "Einheitskreis",
    titleVector: "Vektor",
    titleImplicit: "Implizite Kurve",
    titlePolar: "Polarkurve",
    titleParam: "Parametrische Kurve",
    hintPlot: "Ziehen zum Verschieben · Rad zum Zoomen",
    reset: "Zurücksetzen",
    errorPrefix: "Kann nicht gezeichnet werden: ",
    solutionsTitle: (n) => `Systemlösungen (${n})`,
    solutionsEmptyImplicit: "Enthält eine implizite Gleichung; Schnittpunkte visuell prüfen",
    solutionsEmptyExplicit: "Keine Schnittpunkte gefunden",
    vectorEmptyNumeric: "Kein Vektor oder Punkt zum Zeichnen",
    trigHint: "Punkt auf dem Kreis ziehen · Winkel aus dem Block",
    trigDragHint: "Punkt ziehen zur Vorschau; die Notiz bleibt unverändert",
};

export function lmathText(language: LmathLanguage): LmathText {
    switch (normalizeLmathLanguage(language)) {
        case "en": return EN;
        case "es": return ES;
        case "pt": return PT;
        case "de": return DE;
        default: return ZH;
    }
}