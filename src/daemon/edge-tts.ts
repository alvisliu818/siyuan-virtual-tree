// Edge 在线 TTS 客户端（daemon 侧）。
//
// 为什么不用 ws 包：项目依赖里没有直接声明 ws，而 Edge 语音只需要一条最简
// RFC6455 文本/二进制连接；这里直接用 node:tls 完成握手和帧解析，零额外依赖。
// 协议参数与音频帧解析参考 Apkcore TTS（0BSD）与 my-obsidian tts-reader 的 edge.ts。
import * as tls from "tls";
import * as crypto from "crypto";

const HOST = "speech.platform.bing.com";
const PORT = 443;
const EDGE_PATH = "/consumer/speech/synthesize/readaloud/edge/v1";
const TRUSTED_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const SEC_MS_GEC_VERSION = "2-143.0.3650.96";
const WINDOWS_EPOCH_OFFSET = 11644473600;
const SEC_MS_GEC_INTERVAL = 300;
const FILE_TIME_TICK_MULTIPLIER = 10_000_000;
const CONNECT_TIMEOUT_MS = 20_000;
const MESSAGE_TIMEOUT_MS = 60_000;
const EDGE_COPYRIGHT = "Copyright (C) Microsoft Corporation. All rights reserved.";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";
const ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold";

export interface EdgeTtsOptions {
    voice?: string;
    /** -50 到 +100，0 为正常语速 */
    rate?: number;
    /** -50 到 +50 Hz */
    pitch?: number;
    signal?: AbortSignal;
}

const SWAP_FIRST_WORD = {swappedWord: 0xef0569fb, swappedSum: 0x76f50f34, swappedProduct: 0xc3efea97};
const SWAP_SECOND_WORD = {swappedWord: 0xc31713db, swappedSum: 0x1881ce3c, swappedProduct: 0x35bd1ec9};
const MIX_FIRST_WORD = [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83];
const MIX_SECOND_WORD = [0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69];

function swapHalves(value: number): number {
    return ((value << 16) | (value >>> 16)) >>> 0;
}

function swapTerm(word: number, key: number, m: {swappedWord: number; swappedSum: number; swappedProduct: number}): number {
    const sum = Math.imul(word, key) + Math.imul(swapHalves(word), m.swappedWord);
    const product = Math.imul(swapHalves(sum), m.swappedSum) >>> 0;
    return (Math.imul(swapHalves(product), m.swappedProduct) + product) >>> 0;
}

function swapAndMultiply(value: number, multipliers: number[]): number {
    let result = value;
    for (const multiplier of multipliers) result = Math.imul(swapHalves(result), multiplier) >>> 0;
    return result;
}

function cs64(message: Buffer, digest: Buffer): Buffer {
    const firstKey = (digest.readUInt32LE(0) | 1) >>> 0;
    const secondKey = (digest.readUInt32LE(4) | 1) >>> 0;
    const paddedLen = Math.ceil(message.length / 8) * 8;
    const padded = Buffer.alloc(paddedLen);
    message.copy(padded);
    let swapSum = 0;
    let lastSwap = 0;
    let mix = 0;
    let mixSum = 0;
    for (let offset = 0; offset < paddedLen; offset += 8) {
        const firstWord = padded.readUInt32LE(offset);
        const secondWord = padded.readUInt32LE(offset + 4);
        const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST_WORD);
        lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND_WORD);
        swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
        mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST_WORD);
        mixSum = (mixSum + mix) >>> 0;
        mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND_WORD);
        mixSum = (mixSum + mix) >>> 0;
    }
    const out = Buffer.alloc(8);
    out.writeUInt32LE((lastSwap ^ mix) >>> 0, 0);
    out.writeUInt32LE((swapSum ^ mixSum) >>> 0, 4);
    return out;
}

function generateSecMsGec(): string {
    const now = Math.floor(Date.now() / 1000);
    const windowsEpoch = now + WINDOWS_EPOCH_OFFSET;
    const rounded = Math.floor(windowsEpoch / SEC_MS_GEC_INTERVAL) * SEC_MS_GEC_INTERVAL;
    const ticks = rounded * FILE_TIME_TICK_MULTIPLIER;
    const message = Buffer.from(`${EDGE_COPYRIGHT}${ticks}${TRUSTED_TOKEN}`, "utf8");
    const digest = crypto.createHash("sha256").update(message).digest();
    return `${cs64(message, digest).toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
}

function escapeXml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function formatTimestamp(): string {
    return new Date().toUTCString().replace("GMT", "GMT+0000 (Coordinated Universal Time)");
}

function buildSsml(text: string, opts: EdgeTtsOptions): string {
    const voice = opts.voice || "zh-CN-XiaoxiaoNeural";
    const rate = Math.max(-50, Math.min(100, Math.round(opts.rate ?? 0)));
    const pitch = Math.max(-50, Math.min(50, Math.round(opts.pitch ?? 0)));
    const rateText = `${rate >= 0 ? "+" : ""}${rate}%`;
    const pitchText = `${pitch >= 0 ? "+" : ""}${pitch}Hz`;
    return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>
  <voice name='${escapeXml(voice)}'>
    <prosody pitch='${pitchText}' rate='${rateText}' volume='+0%'>${escapeXml(text)}</prosody>
  </voice>
</speak>`;
}

function maskFrame(opcode: number, payload: Buffer): Buffer {
    const len = payload.length;
    let head: Buffer;
    if (len < 126) {
        head = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
        head = Buffer.alloc(4);
        head[0] = 0x80 | opcode;
        head[1] = 0x80 | 126;
        head.writeUInt16BE(len, 2);
    } else {
        head = Buffer.alloc(10);
        head[0] = 0x80 | opcode;
        head[1] = 0x80 | 127;
        head.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.randomBytes(4);
    const out = Buffer.alloc(head.length + 4 + len);
    head.copy(out, 0);
    mask.copy(out, head.length);
    for (let i = 0; i < len; i++) out[head.length + 4 + i] = payload[i] ^ mask[i & 3];
    return out;
}

function parseAudioFrame(payload: Buffer): Buffer | null {
    if (payload.length < 2) return null;
    const headerLen = payload.readUInt16BE(0);
    if (headerLen <= 0 || headerLen + 2 > payload.length) return null;
    const header = payload.subarray(2, 2 + headerLen).toString("utf8");
    if (!header.includes("Path:audio") || !header.includes("Content-Type:audio/mpeg")) return null;
    return payload.subarray(2 + headerLen);
}

/** 合成一段文本为 MP3 Buffer。 */
export function synthesizeEdge(text: string, opts: EdgeTtsOptions = {}): Promise<Buffer> {
    const content = String(text || "").trim();
    if (!content) return Promise.resolve(Buffer.alloc(0));

    return new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        let sock: tls.TLSSocket | null = null;
        let connectTimer: ReturnType<typeof setTimeout> | null = null;
        let messageTimer: ReturnType<typeof setTimeout> | null = null;
        let handshakeBuf: Buffer = Buffer.alloc(0) as unknown as Buffer;
        let frameBuf: Buffer = Buffer.alloc(0) as unknown as Buffer;
        let upgraded = false;
        const chunks: Buffer[] = [];

        const cleanup = (): void => {
            if (connectTimer) clearTimeout(connectTimer);
            if (messageTimer) clearTimeout(messageTimer);
            connectTimer = null;
            messageTimer = null;
            opts.signal?.removeEventListener("abort", onAbort);
        };
        const finish = (error?: Error): void => {
            if (settled) return;
            settled = true;
            cleanup();
            try { sock?.destroy(); } catch { /* ignore */ }
            sock = null;
            if (error) reject(error);
            else resolve(Buffer.concat(chunks));
        };
        const onAbort = (): void => {
            const err = new Error("Edge 朗读已取消");
            (err as any).name = "AbortError";
            finish(err);
        };
        if (opts.signal?.aborted) { onAbort(); return; }
        opts.signal?.addEventListener("abort", onAbort);

        const sendText = (textPayload: string): void => {
            if (!sock) return;
            sock.write(maskFrame(0x1, Buffer.from(textPayload, "utf8")));
        };
        const onFrame = (opcode: number, payload: Buffer): void => {
            if (opcode === 0x9) {
                sock?.write(maskFrame(0xA, payload));
                return;
            }
            if (opcode === 0x8) {
                finish(new Error("Edge 语音连接被服务端关闭"));
                return;
            }
            if (opcode === 0x1) {
                const msg = payload.toString("utf8");
                if (msg.includes("Path:turn.end")) {
                    if (chunks.length === 0) finish(new Error("Edge 没有返回音频数据"));
                    else finish();
                }
            } else if (opcode === 0x2) {
                const audio = parseAudioFrame(payload);
                if (audio && audio.length) chunks.push(Buffer.from(audio));
            }
        };

        const query = new URLSearchParams({
            TrustedClientToken: TRUSTED_TOKEN,
            ConnectionId: crypto.randomUUID().replace(/-/g, ""),
            "Sec-MS-GEC": generateSecMsGec(),
            "Sec-MS-GEC-Version": SEC_MS_GEC_VERSION,
        });

        connectTimer = setTimeout(() => finish(new Error("连接 Edge 语音服务超时")), CONNECT_TIMEOUT_MS);
        sock = tls.connect({host: HOST, port: PORT, servername: HOST}, () => {
            if (settled) return;
            const key = crypto.randomBytes(16).toString("base64");
            sock!.write(
                `GET ${EDGE_PATH}?${query} HTTP/1.1\r\n` +
                `Host: ${HOST}\r\n` +
                `Upgrade: websocket\r\n` +
                `Connection: Upgrade\r\n` +
                `Sec-WebSocket-Key: ${key}\r\n` +
                `Sec-WebSocket-Version: 13\r\n` +
                `Origin: ${ORIGIN}\r\n` +
                `User-Agent: ${USER_AGENT}\r\n` +
                `\r\n`,
            );
        });
        sock.on("data", (chunk: Buffer) => {
            if (settled) return;
            let buf: Buffer = handshakeBuf.length ? Buffer.concat([handshakeBuf, chunk]) : chunk as unknown as Buffer;
            if (!upgraded) {
                const end = buf.indexOf("\r\n\r\n");
                if (end < 0) { handshakeBuf = buf; return; }
                const head = buf.subarray(0, end).toString("utf8");
                if (!/^HTTP\/1\.1 101/i.test(head)) {
                    finish(new Error(`Edge 语音握手失败：${head.split("\r\n")[0] || "未知状态"}`));
                    return;
                }
                upgraded = true;
                handshakeBuf = Buffer.alloc(0);
                buf = buf.subarray(end + 4);
                if (connectTimer) clearTimeout(connectTimer);
                connectTimer = null;
                const config = JSON.stringify({
                    context: {
                        synthesis: {
                            audio: {
                                metadataoptions: {sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false"},
                                outputFormat: "audio-24khz-48kbitrate-mono-mp3",
                            },
                        },
                    },
                });
                sendText(`X-Timestamp:${formatTimestamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${config}`);
                const ssml = buildSsml(content, opts);
                sendText(`X-RequestId:${query.get("ConnectionId")}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${formatTimestamp()}Z\r\nPath:ssml\r\n\r\n${ssml}`);
                messageTimer = setTimeout(() => finish(new Error("等待 Edge 语音数据超时")), MESSAGE_TIMEOUT_MS);
            }
            buf = frameBuf.length ? Buffer.concat([frameBuf, buf]) : buf;
            frameBuf = Buffer.alloc(0);
            while (buf.length >= 2) {
                const opcode = buf[0] & 0x0f;
                const masked = !!(buf[1] & 0x80);
                let len = buf[1] & 0x7f;
                let off = 2;
                if (len === 126) {
                    if (buf.length < off + 2) { frameBuf = buf; return; }
                    len = buf.readUInt16BE(off);
                    off += 2;
                } else if (len === 127) {
                    if (buf.length < off + 8) { frameBuf = buf; return; }
                    len = Number(buf.readBigUInt64BE(off));
                    off += 8;
                }
                let mask: Buffer | null = null;
                if (masked) {
                    if (buf.length < off + 4) { frameBuf = buf; return; }
                    mask = buf.subarray(off, off + 4);
                    off += 4;
                }
                if (buf.length < off + len) { frameBuf = buf; return; }
                let payload = buf.subarray(off, off + len);
                if (masked && mask) {
                    const unmasked = Buffer.alloc(len);
                    for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
                    payload = unmasked;
                }
                buf = buf.subarray(off + len);
                onFrame(opcode, payload);
                if (settled) return;
            }
        });
        sock.on("error", (err: Error) => finish(err instanceof Error ? err : new Error(String(err))));
        sock.on("close", () => {
            if (!settled) finish(new Error("Edge 语音连接提前关闭"));
        });
    });
}