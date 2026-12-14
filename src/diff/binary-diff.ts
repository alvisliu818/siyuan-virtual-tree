// 二进制文件差异:按字节比较,不把二进制强转成文本。
//
// 输出大小、SHA-256、首个差异偏移、差异字节数和十六进制分块。
// 大文件只扫描前 8MB 的差异块,但 SHA-256 覆盖完整内容,所以能区分
// 「前缀相同、尾部不同」和真正一致。
import {getNativeRequire} from "../utils/native-require";

export interface BinaryDiffRow {
    offset: number;
    left: number[];
    right: number[];
}

export interface BinaryDiffResult {
    sizeLeft: number;
    sizeRight: number;
    /** 实际扫描比较的字节数 */
    scannedBytes: number;
    /** 扫描范围内不同的字节数 */
    diffBytes: number;
    /** 第一个不同字节的偏移;完全一致或仅在尾部长度不同时也给出位置 */
    firstDiff: number;
    identical: boolean;
    truncated: boolean;
    rowsTruncated: boolean;
    hashLeft: string;
    hashRight: string;
    rows: BinaryDiffRow[];
}

const ROW_BYTES = 16;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 4096;

async function sha256(bytes: Uint8Array): Promise<string> {
    try {
        const req = getNativeRequire();
        const nodeCrypto = req ? req("crypto") : null;
        if (nodeCrypto?.createHash) {
            return String(nodeCrypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex"));
        }
    } catch {
        // 移动端/无 Node 时用 WebCrypto
    }
    try {
        const webCrypto = globalThis.crypto;
        if (!webCrypto?.subtle) throw new Error("WebCrypto 不可用");
        const buf = await webCrypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
        return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
    } catch {
        // 极老 WebView 的最后兜底:双 32 位散列
        let h1 = 2166136261;
        let h2 = 5381;
        for (const b of bytes) {
            h1 = Math.imul(h1 ^ b, 16777619);
            h2 = Math.imul(h2, 33) + b;
        }
        return `fallback-${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
    }
}

export async function computeBinaryDiff(
    left: Uint8Array,
    right: Uint8Array,
    opts?: {maxScanBytes?: number; maxRows?: number},
): Promise<BinaryDiffResult> {
    const maxScan = Math.max(1, Math.min(Number(opts?.maxScanBytes) || MAX_SCAN_BYTES, MAX_SCAN_BYTES));
    const maxRows = Math.max(1, Math.min(Number(opts?.maxRows) || MAX_ROWS, MAX_ROWS));
    const common = Math.min(left.length, right.length);
    const scanned = Math.min(common, maxScan);
    let diffBytes = 0;
    let firstDiff = -1;
    const rows: BinaryDiffRow[] = [];
    for (let offset = 0; offset < scanned; offset += ROW_BYTES) {
        const end = Math.min(scanned, offset + ROW_BYTES);
        let rowDiff = false;
        for (let i = offset; i < end; i++) {
            if (left[i] !== right[i]) {
                diffBytes++;
                rowDiff = true;
                if (firstDiff < 0) firstDiff = i;
            }
        }
        if (rowDiff && rows.length < maxRows) {
            rows.push({
                offset,
                left: Array.from(left.slice(offset, end)),
                right: Array.from(right.slice(offset, end)),
            });
        }
    }
    // 前缀一致但长度不同:第一个差异就是短文件的末尾
    if (firstDiff < 0 && left.length !== right.length) firstDiff = common;
    const [hashLeft, hashRight] = await Promise.all([sha256(left), sha256(right)]);
    const identical = left.length === right.length && hashLeft === hashRight;
    return {
        sizeLeft: left.length,
        sizeRight: right.length,
        scannedBytes: scanned,
        diffBytes,
        firstDiff,
        identical,
        truncated: common > scanned,
        rowsTruncated: rows.length >= maxRows && diffBytes > 0,
        hashLeft,
        hashRight,
        rows,
    };
}

function hex2(n: number): string {
    return n.toString(16).padStart(2, "0");
}

function hexCell(bytes: number[], other: number[]): string {
    return bytes.map((b, i) => {
        const diff = i >= other.length || b !== other[i];
        return `<span class="syfe-bindiff__byte${diff ? " syfe-bindiff__byte--diff" : ""}">${hex2(b)}</span>`;
    }).join(" ");
}

export function binaryDiffHTML(result: BinaryDiffResult): string {
    if (result.identical) {
        return `<div class="syfe-bindiff__same">两侧字节完全一致</div>`;
    }
    if (!result.rows.length) {
        const extra = Math.abs(result.sizeLeft - result.sizeRight);
        const tail = extra > 0 ? `前缀 ${result.scannedBytes} 字节一致,但两侧长度相差 ${extra} 字节。` : "";
        const scanNote = result.truncated
            ? `已扫描前 ${(result.scannedBytes / 1024 / 1024).toFixed(1)}MB,未扫描区域仍有差异;SHA-256 不同。`
            : "完整 SHA-256 不同,但扫描范围内没有发现不同字节。";
        return `<div class="syfe-bindiff__empty">${tail}${scanNote}</div>`;
    }
    const body = result.rows.map(row => {
        return `<tr>
            <td class="syfe-bindiff__off">${row.offset.toString(16).padStart(8, "0")}</td>
            <td class="syfe-bindiff__bytes">${hexCell(row.left, row.right)}</td>
            <td class="syfe-bindiff__bytes">${hexCell(row.right, row.left)}</td>
        </tr>`;
    }).join("");
    const more = result.rowsTruncated ? `<div class="syfe-bindiff__empty">仅显示前 ${result.rows.length} 个差异块,其余差异未展开。</div>` : "";
    return `<table class="syfe-bindiff__table">
        <thead><tr><th>偏移</th><th>左侧</th><th>右侧</th></tr></thead>
        <tbody>${body}</tbody>
    </table>${more}`;
}
