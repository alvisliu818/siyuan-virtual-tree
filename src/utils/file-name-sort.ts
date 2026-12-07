// 文件名排序:尽量对齐 Windows 资源管理器(StrCmpLogicalW)的“自然排序”。
//
// 为什么不用 a.name.localeCompare(b.name):
//   1. 默认 locale 不一定按中文拼音,也不保证大小写不敏感;
//   2. 不把连续数字当数值,会出现 file10 排在 file2 前面;
//   3. 资源管理器对“数字/空格/其它字符”是分段比较的,直接按整串比较结果对不上。
//
// 规则(按资源管理器实际表现归纳):
//   - 文件夹优先(由调用方处理),同一组内按名称;
//   - 连续数字按数值比较;数值相同,位数多的排前面(02 在 2 前、a001 在 a1 前);
//   - 非数字逐字符比较,数字和标点/空格按字符本身比较(所以 .git、file 2 这类
//     排在 file10 前,而不是一律“数字优先”);
//   - 字母不区分大小写;中文按拼音;英文/数字排在中文前;
//   - 完全相同(仅大小写不同)时保持输入顺序(Array.sort 在 ES2019+ 稳定)。
//
// 这是 UI 排序,不参与同步/去重等语义;比较函数不修改原字符串。

const collator = new Intl.Collator("zh-CN", {
    numeric: false,
    sensitivity: "base",
    ignorePunctuation: false,
});

function isDigit(ch: string): boolean {
    return ch >= "0" && ch <= "9";
}

function isHan(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff)
        || (code >= 0xf900 && code <= 0xfaff);
}

// 字母(含中文/日文/韩文等非 ASCII 文字)。标点、空格、数字走字符码比较,
// 这样资源管理器里 "."、" " 在数字前的行为能对上。
function isLetter(ch: string): boolean {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) return true;
    if (code >= 97 && code <= 122) return true;
    if (code < 0xc0) return false;
    // Latin-1 的 × / ÷ 是符号,不是字母
    if (code === 0xd7 || code === 0xf7) return false;
    return true;
}

function compareTextChar(a: string, b: string): number {
    const la = isLetter(a);
    const lb = isLetter(b);
    if (la && lb) {
        // 资源管理器:英文/数字在前,中文在后;同为中文再按拼音
        const ra = isHan(a) ? 1 : 0;
        const rb = isHan(b) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        return collator.compare(a, b);
    }
    const ca = a.toLocaleLowerCase("zh-CN").charCodeAt(0);
    const cb = b.toLocaleLowerCase("zh-CN").charCodeAt(0);
    return ca - cb;
}

/** 按资源管理器规则比较两个文件名(不区分大小写,数字按数值) */
export function compareFileName(a: string, b: string): number {
    const sa = String(a ?? "").normalize("NFC");
    const sb = String(b ?? "").normalize("NFC");
    if (sa === sb) return 0;

    let i = 0;
    let j = 0;
    while (i < sa.length && j < sb.length) {
        if (isDigit(sa[i]) && isDigit(sb[j])) {
            let ai = i;
            let bj = j;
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

        const r = compareTextChar(sa[i], sb[j]);
        if (r !== 0) return r < 0 ? -1 : 1;
        i++;
        j++;
    }

    // 前缀短的排前面
    return (sa.length - i) - (sb.length - j);
}

/** 文件夹优先,再按资源管理器名称规则排序(返回新数组,不改入参) */
export function sortFileEntries<T extends {name: string; isDir?: boolean}>(entries: T[]): T[] {
    return entries.slice().sort((a, b) => {
        if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
        return compareFileName(String(a.name), String(b.name));
    });
}
