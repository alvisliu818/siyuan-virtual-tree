// 局域网同步·版本通知通道(WebSocket)。
//
// 只负责“对端共享根 revision 变了”的推送，真正的文件读写仍走现有 HTTP 引擎。
// 独立于移动端 agent 隧道：/api/lan-sync/ws 给同步客户端订阅 revision，
// /api/lan-sync/agent 给移动端注册共享根，两条 upgrade 路由分开发。
//
// 鉴权：WebSocket 浏览器 API 不能带自定义头，沿用 agent 的 query token 方式。
// 消息：
//   server → client  {type:"hello", serverId, rootId, revision, updatedAt}
//                    {type:"revision", serverId, rootId, revision, updatedAt}
// 心跳：30s WebSocket ping，90s 没收到 pong 就断开；客户端由浏览器自动回 pong。
import {getNativeRequire} from "../utils/native-require";
import {recordLanSyncEvent} from "./lan-sync-events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export interface LanRevisionNotice {
    serverId: string;
    rootId: string;
    revision: number;
    updatedAt: number;
    /** 触发本次版本变化的本插件实例标识（自己写入的版本回显用于客户端忽略） */
    origin?: string;
}

interface RevisionSubscription {
    rootId: string;
    clientId?: string;
    conn: WsConn;
}

const subscriptions = new Set<RevisionSubscription>();
let heartbeatTimer: any = null;

function encodeFrame(opcode: number, payload: Buffer): Buffer {
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
        header = Buffer.alloc(2);
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode; // FIN=1
    return Buffer.concat([header, payload]);
}

class WsConn {
    private socket: any;
    private buffer: Buffer = Buffer.alloc(0);
    private fragments: Buffer[] = [];
    lastPongTs = Date.now();
    alive = true;
    onClose: (() => void) | null = null;

    constructor(socket: any) {
        this.socket = socket;
        socket.on("data", (chunk: Buffer) => {
            this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
            this.drain();
        });
        socket.on("close", () => this.destroy());
        socket.on("error", () => this.destroy());
        socket.on("end", () => this.destroy());
    }

    private destroy(): void {
        if (!this.alive) return;
        this.alive = false;
        try {
            this.socket.destroy();
        } catch { /* 忽略 */ }
        this.onClose?.();
    }

    private drain(): void {
        const buf = this.buffer;
        if (buf.length < 2) return;
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
        } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
            const mask = buf.subarray(offset, offset + 4);
            const un = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i++) un[i] = payload[i] ^ mask[i % 4];
            payload = un;
        }
        this.buffer = buf.subarray(offset + maskLen + len);

        if (opcode === OP_PING) {
            this.sendRaw(encodeFrame(OP_PONG, payload));
        } else if (opcode === OP_PONG) {
            this.lastPongTs = Date.now();
        } else if (opcode === OP_CLOSE) {
            this.sendRaw(encodeFrame(OP_CLOSE, Buffer.alloc(0)));
            this.destroy();
            return;
        } else if (opcode === OP_TEXT || opcode === 0) {
            this.fragments.push(payload);
            if (fin) {
                // 客户端当前只回 pong，不需要业务消息；保留解析，方便以后扩展订阅指令。
                this.fragments = [];
            }
        }
        if (this.buffer.length >= 2 && this.alive) this.drain();
    }

    private sendRaw(frame: Buffer): void {
        if (!this.alive) return;
        try {
            this.socket.write(frame);
        } catch {
            this.destroy();
        }
    }

    sendText(text: string): void {
        this.sendRaw(encodeFrame(OP_TEXT, Buffer.from(text, "utf8")));
    }

    sendPing(): void {
        this.sendRaw(encodeFrame(OP_PING, Buffer.alloc(0)));
    }

    close(): void {
        try {
            this.sendRaw(encodeFrame(OP_CLOSE, Buffer.alloc(0)));
        } finally {
            this.destroy();
        }
    }
}

function ensureHeartbeat(): void {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
        const now = Date.now();
        for (const sub of Array.from(subscriptions)) {
            if (!sub.conn.alive || now - sub.conn.lastPongTs > 90000) {
                sub.conn.close();
                subscriptions.delete(sub);
                continue;
            }
            sub.conn.sendPing();
        }
        if (subscriptions.size === 0) stopHeartbeat();
    }, 30000);
    if (heartbeatTimer && typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
}

function stopHeartbeat(): void {
    if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
    }
}

function rejectUpgrade(socket: any, status: string, message: string): void {
    try {
        socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        socket.destroy();
    } catch { /* 忽略 */ }
}

/**
 * HTTP server 的 upgrade 事件入口：校验 token/rootId，完成握手后订阅该根。
 * 只推通知；客户端收不到时仍可回退到 /revision 轮询。
 */
export function handleLanRevisionUpgrade(opts: {
    req: any;
    socket: any;
    token: string;
    serverId: string;
    revisionOf: (rootId: string) => {revision: number; updatedAt: number};
}): void {
    const url = String(opts.req?.url || "");
    const query = new URLSearchParams(url.split("?")[1] || "");
    const token = query.get("token") || "";
    const rootId = query.get("rootId") || "";
    if (!opts.token || token !== opts.token) {
        recordLanSyncEvent({source: "server", kind: "error", message: "WebSocket 鉴权失败", detail: rootId || "未提供 rootId"});
        rejectUpgrade(opts.socket, "401", "Unauthorized");
        return;
    }
    if (!rootId) {
        rejectUpgrade(opts.socket, "400", "Bad Request");
        return;
    }
    const key = String(opts.req?.headers["sec-websocket-key"] || "");
    const upgrade = String(opts.req?.headers.upgrade || "").toLowerCase();
    if (!key || upgrade !== "websocket") {
        rejectUpgrade(opts.socket, "400", "Bad Request");
        return;
    }
    const nreq = getNativeRequire();
    if (!nreq) {
        rejectUpgrade(opts.socket, "500", "Internal Server Error");
        return;
    }
    const crypto = nreq("crypto");
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    opts.socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);

    const conn = new WsConn(opts.socket);
    const sub: RevisionSubscription = {rootId, clientId: query.get("clientId") || "", conn};
    subscriptions.add(sub);
    conn.onClose = () => {
        subscriptions.delete(sub);
        if (subscriptions.size === 0) stopHeartbeat();
        recordLanSyncEvent({
            source: "server",
            kind: "ws",
            taskId: rootId,
            message: "客户端订阅断开",
        });
    };
    const rev = opts.revisionOf(rootId);
    const notice: LanRevisionNotice = {
        serverId: opts.serverId,
        rootId,
        revision: Number(rev?.revision) || 0,
        updatedAt: Number(rev?.updatedAt) || 0,
    };
    conn.sendText(JSON.stringify({type: "hello", ...notice}));
    ensureHeartbeat();
    recordLanSyncEvent({
        source: "server",
        kind: "ws",
        taskId: rootId,
        message: "客户端已订阅版本通知",
        detail: `revision ${notice.revision}`,
    });
}

/** 向订阅了同一 rootId 的所有连接推送一个 revision 通知。 */
export function broadcastLanRevision(notice: LanRevisionNotice): void {
    if (!notice.rootId) return;
    const payload = JSON.stringify({type: "revision", ...notice});
    for (const sub of Array.from(subscriptions)) {
        if (sub.rootId !== notice.rootId) continue;
        if (!sub.conn.alive) {
            subscriptions.delete(sub);
            continue;
        }
        sub.conn.sendText(payload);
    }
}

/** 服务端停止时主动断开所有通知连接，避免客户端挂在旧实例上。 */
export function stopLanRevisionSockets(): void {
    for (const sub of Array.from(subscriptions)) {
        sub.conn.close();
    }
    subscriptions.clear();
    stopHeartbeat();
}
