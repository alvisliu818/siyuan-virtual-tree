// 纯 JS Base64 解码(不依赖 atob / Buffer)。
//
// 为什么不用 atob:Electron 渲染进程对 10MB+ 的 base64 字符串调用 atob 会直接把
// 整个渲染进程带走(260817 全量同步实测可稳定复现),Buffer 在某些运行时又拿不到。
// 这里用查表法逐字符解码,10MB 级别约几十毫秒,内存可控。
const REV = (() => {
    const table = new Uint8Array(256);
    for (let i = 0; i < 256; i++) table[i] = 255;
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
    return table;
})();

export function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
    const len = b64.length;
    if (!len) return new Uint8Array(0);
    let pad = 0;
    if (b64.charCodeAt(len - 1) === 61) pad++;
    if (len > 1 && b64.charCodeAt(len - 2) === 61) pad++;
    const out = new Uint8Array(((len >> 2) * 3) - pad);
    let p = 0;
    let acc = 0;
    let bits = 0;
    for (let i = 0; i < len; i++) {
        const v = REV[b64.charCodeAt(i)];
        if (v === 255) continue; // '=' 或空白/换行
        acc = (acc << 6) | v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[p++] = (acc >> bits) & 0xff;
        }
    }
    return p === out.length ? out : out.subarray(0, p);
}