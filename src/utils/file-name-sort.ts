// 文件名排序:尽量对齐 Windows 资源管理器(StrCmpLogicalW)的“自然排序”。
//
// 为什么不用 a.name.localeCompare(b.name):
//   1. 默认 locale 不一定按中文拼音,也不保证大小写不敏感;
//   2. 不把连续数字当数值,会出现 file10 排在 file2 前面;
//   3. 资源管理器对数字/标点/字母是分权重比较的,直接按整串比较结果对不上。
//
// 规则(按资源管理器实测归纳):
//   - 文件夹优先(由调用方处理),同一组内按名称;
//   - 连续数字按数值比较;数值相同,位数多的排前面(02 在 2 前、a001 在 a1 前);
//   - 标点 < 数字 < 字母;标点内部不是 ASCII 码序:
//     空格 ! " # $ % & ( ) * , . / : ; ? @ [ \ ] ^ _ ` { | } ~ + < = >;
//   - 连字符 - 和撇号 ' 作为分隔符忽略后比较,完全相同时无分隔符的排前面
//     (report1 在 report-1 前、report10 在 report-10 前);
//   - 字母不区分大小写;中文按拼音;英文/数字排在中文前。
//
// 这是 UI 排序,不参与同步/去重等语义;比较函数不修改原字符串。

const collator = new Intl.Collator("zh-CN", {
    numeric: false,
    sensitivity: "base",
    ignorePunctuation: false,
});

// 资源管理器里 ASCII 标点的相对权重(不含 - 和 ',这两个按分隔符处理)
const PUNCT_ORDER = " !\"#$%&()*,./:;?@[\\]^_`{|}~+<=>";
const PUNCT_RANK: Record<string, number> = {};
for (let i = 0; i < PUNCT_ORDER.length; i++) PUNCT_RANK[PUNCT_ORDER[i]] = i;

function isDigit(ch: string): boolean {
    return ch >= "0" && ch <= "9";
}

function isIgnorable(ch: string): boolean {
    return ch === "-" || ch === "'";
}

function isHan(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff)
        || (code >= 0xf900 && code <= 0xfaff);
}

// 字母(含中文/日文/韩文等非 ASCII 文字),排除常见标点区。
function isLetter(ch: string): boolean {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) return true;
    if (code >= 97 && code <= 122) return true;
    if (code < 0xc0) return false;
    if (code === 0xd7 || code === 0xf7) return false;
    if (code >= 0x2000 && code <= 0x206f) return false; // General Punctuation
    if (code >= 0x3000 && code <= 0x303f) return false; // CJK 标点
    if (code >= 0xfe10 && code <= 0xfe6f) return false; // 竖排/兼容标点
    if (code >= 0xff00 && code <= 0xff65) {
        // 全角字母仍是字母,其余全角标点按标点处理
        return (code >= 0xff21 && code <= 0xff3a) || (code >= 0xff41 && code <= 0xff5a);
    }
    return true;
}

// 0 = 标点,1 = 数字,2 = 字母
function charClass(ch: string): number {
    if (isDigit(ch)) return 1;
    if (isLetter(ch)) return 2;
    return 0;
}

function punctRank(ch: string): number {
    const rank = PUNCT_RANK[ch];
    if (rank !== undefined) return rank;
    // 中文标点等不在表里的符号:排在 ASCII 标点之后、数字之前,同权重再按码点
    return PUNCT_ORDER.length;
}

// 主比较相同后,用被忽略的分隔符决定先后:无分隔符优先,撇号优先于连字符
function compareSeparators(a: string[], b: string[]): number {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
        if (a[i] === b[i]) continue;
        return a[i] === "'" ? -1 : 1;
    }
    return a.length - b.length;
}

/** 按资源管理器规则比较两个文件名(不区分大小写,数字按数值) */
export function compareFileName(a: string, b: string): number {
    const sa = String(a ?? "").normalize("NFC");
    const sb = String(b ?? "").normalize("NFC");
    if (sa === sb) return 0;

    let i = 0;
    let j = 0;
    const sepsA: string[] = [];
    const sepsB: string[] = [];

    while (i < sa.length || j < sb.length) {
        // - 和 ' 不参与主比较,只记录出现顺序
        while (i < sa.length && isIgnorable(sa[i])) sepsA.push(sa[i++]);
        while (j < sb.length && isIgnorable(sb[j])) sepsB.push(sb[j++]);
        if (i >= sa.length || j >= sb.length) break;

        const ca = sa[i];
        const cb = sb[j];

        if (isDigit(ca) && isDigit(cb)) {
            const ai = i;
            const bj = j;
            while (i < sa.length && isDigit(sa[i])) i++;
            while (j < sb.length && isDigit(sb[j])) j++;
            const rawA = sa.slice(ai, i);
            const rawB = sb.slice(bj, j);
            const numA = rawA.replace(/^0+/, "") || "0";
            const numB = rawB.replace(/^0+/, "") || "0";
            if (numA.length !== numB.length) return numA.length - numB.length;
            if (numA !== numB) return numA < numB ? -1 : 1;
            // 数值相同:资源管理器把位数多的排前面(02 在 2 前,a001 在 a1 前)
            if (rawA.length !== rawB.length) return rawB.length - rawA.length;
            continue;
        }

        const classA = charClass(ca);
        const classB = charClass(cb);
        if (classA !== classB) return classA - classB;

        if (classA === 0) {
            const rankA = punctRank(ca);
            const rankB = punctRank(cb);
            if (rankA !== rankB) return rankA - rankB;
            const codeA = ca.charCodeAt(0);
            const codeB = cb.charCodeAt(0);
            if (codeA !== codeB) return codeA - codeB;
        } else {
            // 字母:英文/数字在前,中文在后;同为中文再按拼音
            const hanA = isHan(ca) ? 1 : 0;
            const hanB = isHan(cb) ? 1 : 0;
            if (hanA !== hanB) return hanA - hanB;
            const r = collator.compare(ca, cb);
            if (r !== 0) return r < 0 ? -1 : 1;
        }

        i++;
        j++;
    }

    // 尾部剩余的分隔符也要计入
    while (i < sa.length && isIgnorable(sa[i])) sepsA.push(sa[i++]);
    while (j < sb.length && isIgnorable(sb[j])) sepsB.push(sb[j++]);
    if (i < sa.length) return 1;
    if (j < sb.length) return -1;
    return compareSeparators(sepsA, sepsB);
}

/** 文件夹优先,再按资源管理器名称规则排序(返回新数组,不改入参) */
export function sortFileEntries<T extends {name: string; isDir?: boolean}>(entries: T[]): T[] {
    return entries.slice().sort((a, b) => {
        if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
        return compareFileName(String(a.name), String(b.name));
    });
}
