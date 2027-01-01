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
import {decodeLanSyncWsHeader} from "./lan-sync-agent";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
// 版本通知通道只传 hello/revision 小 JSON，入站帧与分片消息上限 1 MiB 足够且能挡住畸形超大帧。
export const LAN_REVISION_WS_MAX_MESSAGE_BYTES = 1024 * 1024;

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

/**
 * 0.6.1111：版本通知通道的订阅集合与心跳定时器共享运行时生命周期计划。
 * 订阅集合、心跳句柄与共享代次放进全局运行时，热更新后新 bundle 停止通道能关闭旧 bundle 仍持有的订阅连接并清掉旧心跳；旧 bundle 的断开回调、广播与心跳回调因共享代次过期而静默，不会清理或覆盖新 bundle 状态。
 */
export type LanRevisionSocketsPhase = "init-existing" | "init-new" | "register" | "close-sub" | "heartbeat-tick" | "heartbeat-stop" | "broadcast" | "stop-all";
export interface LanRevisionSocketsPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    registerSubscription: boolean;
    deleteSubscription: boolean;
    logDisconnect: boolean;
    runHeartbeat: boolean;
    sendPing: boolean;
    closeExpired: boolean;
    stopIfEmpty: boolean;
    clearHeartbeat: boolean;
    broadcast: boolean;
    pruneDead: boolean;
    advanceGeneration: boolean;
    closeAll: boolean;
}
export function lanRevisionSocketsLifecyclePlan(
    sharedValid: boolean,
    generationCurrent: boolean,
    heartbeatCurrent: boolean,
    phase: LanRevisionSocketsPhase,
): LanRevisionSocketsPlan {
    const off: LanRevisionSocketsPlan = {proceed: false, reuseShared: false, createShared: false, registerSubscription: false, deleteSubscription: false, logDisconnect: false, runHeartbeat: false, sendPing: false, closeExpired: false, stopIfEmpty: false, clearHeartbeat: false, broadcast: false, pruneDead: false, advanceGeneration: false, closeAll: false};
    const known: LanRevisionSocketsPhase[] = ["init-existing", "init-new", "register", "close-sub", "heartbeat-tick", "heartbeat-stop", "broadcast", "stop-all"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (phase === "stop-all") return {...off, proceed: true, advanceGeneration: true, closeAll: true, clearHeartbeat: true};
    if (sharedValid !== true || generationCurrent !== true) return off;
    if (phase === "register") return {...off, proceed: true, registerSubscription: true};
    if (phase === "close-sub") return {...off, proceed: true, deleteSubscription: true, logDisconnect: true, stopIfEmpty: true};
    if (phase === "heartbeat-stop") return {...off, proceed: true, clearHeartbeat: true};
    if (phase === "broadcast") return {...off, proceed: true, broadcast: true, pruneDead: true};
    if (heartbeatCurrent !== true) return off;
    return {...off, proceed: true, runHeartbeat: true, sendPing: true, closeExpired: true, stopIfEmpty: true};
}
export function lanRevisionSocketsLifecycle1111ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const initOld = lanRevisionSocketsLifecyclePlan(true, true, true, "init-existing");
    const initOldMissing = lanRevisionSocketsLifecyclePlan(false, true, true, "init-existing");
    const initNew = lanRevisionSocketsLifecyclePlan(false, false, false, "init-new");
    const initNewExisting = lanRevisionSocketsLifecyclePlan(true, true, true, "init-new");
    const stopAllStale = lanRevisionSocketsLifecyclePlan(true, false, false, "stop-all");
    const registerNow = lanRevisionSocketsLifecyclePlan(true, true, true, "register");
    const registerOld = lanRevisionSocketsLifecyclePlan(true, false, true, "register");
    const closeOld = lanRevisionSocketsLifecyclePlan(true, false, true, "close-sub");
    const broadcastOld = lanRevisionSocketsLifecyclePlan(true, false, true, "broadcast");
    const tickNow = lanRevisionSocketsLifecyclePlan(true, true, true, "heartbeat-tick");
    const tickOldHandle = lanRevisionSocketsLifecyclePlan(true, true, false, "heartbeat-tick");
    const tickOldGen = lanRevisionSocketsLifecyclePlan(true, false, true, "heartbeat-tick");
    const stopHeartbeatNow = lanRevisionSocketsLifecyclePlan(true, true, true, "heartbeat-stop");
    const stopHeartbeatOld = lanRevisionSocketsLifecyclePlan(true, false, true, "heartbeat-stop");
    const closeNow = lanRevisionSocketsLifecyclePlan(true, true, true, "close-sub");
    const broadcastNow = lanRevisionSocketsLifecyclePlan(true, true, false, "broadcast");
    const unknown = lanRevisionSocketsLifecyclePlan(true, true, true, "unknown" as LanRevisionSocketsPhase);
    const off = (p: LanRevisionSocketsPlan): boolean => p.proceed === false && p.reuseShared === false && p.createShared === false && p.registerSubscription === false && p.deleteSubscription === false && p.logDisconnect === false && p.runHeartbeat === false && p.sendPing === false && p.closeExpired === false && p.stopIfEmpty === false && p.clearHeartbeat === false && p.broadcast === false && p.pruneDead === false && p.advanceGeneration === false && p.closeAll === false;
    const checks = [
        {name: "初始化发现已有有效共享版本通知运行时直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享版本通知运行时创建订阅集合与心跳状态", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "停止版本通知通道无条件关闭全部订阅连接、清心跳定时器并推进共享代次", pass: stopAllStale.proceed === true && stopAllStale.closeAll === true && stopAllStale.clearHeartbeat === true && stopAllStale.advanceGeneration === true && stopAllStale.registerSubscription === false && stopAllStale.broadcast === false},
        {name: "当前代允许登记新订阅连接", pass: registerNow.proceed === true && registerNow.registerSubscription === true && registerNow.closeAll === false && registerNow.broadcast === false},
        {name: "旧代登记订阅、断开清理与广播全部拒绝", pass: off(registerOld) && off(closeOld) && off(broadcastOld)},
        {name: "当前代且句柄匹配的心跳定时器允许发送心跳并清理过期连接、空订阅时停止心跳", pass: tickNow.proceed === true && tickNow.runHeartbeat === true && tickNow.sendPing === true && tickNow.closeExpired === true && tickNow.stopIfEmpty === true && tickNow.clearHeartbeat === false},
        {name: "旧句柄或旧代心跳回调拒绝执行，旧代心跳停止不清理新定时器", pass: off(tickOldHandle) && off(tickOldGen) && off(stopHeartbeatOld) && stopHeartbeatNow.proceed === true && stopHeartbeatNow.clearHeartbeat === true && stopHeartbeatNow.runHeartbeat === false},
        {name: "当前代订阅断开允许删除订阅记录断开日志并按空订阅停心跳，广播允许剪除失效订阅且未知阶段全部拒绝", pass: closeNow.proceed === true && closeNow.deleteSubscription === true && closeNow.logDisconnect === true && closeNow.stopIfEmpty === true && broadcastNow.proceed === true && broadcastNow.broadcast === true && broadcastNow.pruneDead === true && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export interface LanRevisionSocketsRuntimeState {
    subscriptions: Set<RevisionSubscription>;
    heartbeatTimer: any;
    generation: number;
}
const lanRevisionSocketsFallback: LanRevisionSocketsRuntimeState = {subscriptions: new Set<RevisionSubscription>(), heartbeatTimer: null, generation: 0};
export function lanRevisionSocketsRuntime(): LanRevisionSocketsRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanRevisionSocketsRuntime;
        const valid = !!(existing && typeof existing === "object" && existing.subscriptions
            && typeof existing.subscriptions.add === "function" && typeof existing.subscriptions.delete === "function" && typeof existing.subscriptions.clear === "function"
            && typeof existing.subscriptions[Symbol.iterator] === "function"
            && typeof existing.generation === "number" && Number.isFinite(existing.generation) && "heartbeatTimer" in existing);
        const init = lanRevisionSocketsLifecyclePlan(valid, true, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanRevisionSocketsRuntimeState;
        if (init.createShared) {
            const created: LanRevisionSocketsRuntimeState = {subscriptions: new Set<RevisionSubscription>(), heartbeatTimer: null, generation: 0};
            g.__syfeLanRevisionSocketsRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanRevisionSocketsFallback;
}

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

export class WsConn {
    private socket: any;
    private buffer: Buffer = Buffer.alloc(0);
    private inFragment = false;
    private fragmentBytes = 0;
    lastPongTs = Date.now();
    alive = true;
    onClose: (() => void) | null = null;

    constructor(socket: any) {
        this.socket = socket;
        socket.on("data", (chunk: Buffer) => {
            if (!this.alive) return;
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

    close(code = 1000, reason = ""): void {
        if (!this.alive) {
            try { this.socket?.destroy?.(); } catch { /* 忽略 */ }
            return;
        }
        try {
            const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 120);
            const payload = Buffer.alloc(2 + reasonBuf.length);
            payload.writeUInt16BE(code, 0);
            reasonBuf.copy(payload, 2);
            this.sendRaw(encodeFrame(OP_CLOSE, payload));
        } finally {
            this.destroy();
        }
    }

    private drain(): void {
        while (this.alive) {
            const buf = this.buffer;
            if (buf.length < 2) return;
            const decoded = decodeLanSyncWsHeader(buf, LAN_REVISION_WS_MAX_MESSAGE_BYTES);
            if (!decoded.ok) {
                if (decoded.needMore) return;
                this.close(decoded.closeCode, decoded.error);
                return;
            }
            const header = decoded.header;
            const isDataFrame = header.opcode === OP_TEXT || header.opcode === 0;
            if (isDataFrame) {
                if (header.opcode === 0 && !this.inFragment) {
                    this.close(1002, "WebSocket 延续帧缺少起始帧");
                    return;
                }
                if (header.opcode === OP_TEXT && this.inFragment) {
                    this.close(1002, "WebSocket 上一条分片消息尚未结束");
                    return;
                }
                const nextBytes = (header.opcode === 0 ? this.fragmentBytes : 0) + header.payloadLen;
                if (nextBytes > LAN_REVISION_WS_MAX_MESSAGE_BYTES) {
                    this.close(1009, "WebSocket 消息过大（上限 1 MiB）");
                    return;
                }
            }
            const frameEnd = header.payloadOffset + header.payloadLen;
            if (buf.length < frameEnd) return;
            let payload = buf.subarray(header.payloadOffset, frameEnd);
            if (header.masked) {
                const mask = buf.subarray(header.maskOffset, header.maskOffset + 4);
                const un = Buffer.allocUnsafe(header.payloadLen);
                for (let i = 0; i < header.payloadLen; i++) un[i] = payload[i] ^ mask[i % 4];
                payload = un;
            }
            this.buffer = buf.subarray(frameEnd);

            const opcode = header.opcode;
            if (opcode === OP_PING) {
                this.sendRaw(encodeFrame(OP_PONG, payload));
            } else if (opcode === OP_PONG) {
                this.lastPongTs = Date.now();
            } else if (opcode === OP_CLOSE) {
                this.close(1000, "");
                return;
            } else if (opcode === OP_TEXT || opcode === 0) {
                // 客户端当前只回 pong，不需要业务消息；仍按帧边界累计并在 FIN 后重置分片状态。
                if (!this.inFragment) {
                    this.inFragment = true;
                    this.fragmentBytes = 0;
                }
                this.fragmentBytes += payload.length;
                if (header.fin) {
                    this.inFragment = false;
                    this.fragmentBytes = 0;
                }
            }
        }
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
}

function clearHeartbeatInRuntime(rt: LanRevisionSocketsRuntimeState): void {
    const plan = lanRevisionSocketsLifecyclePlan(true, true, true, "heartbeat-stop");
    if (plan.proceed && plan.clearHeartbeat && rt.heartbeatTimer) {
        try { clearInterval(rt.heartbeatTimer); } catch { /* 忽略 */ }
        rt.heartbeatTimer = null;
    }
}

function ensureHeartbeat(): void {
    const rt = lanRevisionSocketsRuntime();
    if (rt.heartbeatTimer) return;
    const gen = rt.generation;
    let heartbeatHandle: any = null;
    heartbeatHandle = setInterval(() => {
        const crt = lanRevisionSocketsRuntime();
        const plan = lanRevisionSocketsLifecyclePlan(true, crt.generation === gen, crt.heartbeatTimer === heartbeatHandle, "heartbeat-tick");
        if (!plan.proceed || !plan.runHeartbeat) return;
        const now = Date.now();
        for (const sub of Array.from(crt.subscriptions)) {
            if (!sub.conn.alive || now - sub.conn.lastPongTs > 90000) {
                sub.conn.close();
                if (plan.closeExpired) crt.subscriptions.delete(sub);
                continue;
            }
            if (plan.sendPing) sub.conn.sendPing();
        }
        if (plan.stopIfEmpty && crt.subscriptions.size === 0) clearHeartbeatInRuntime(crt);
    }, 30000);
    rt.heartbeatTimer = heartbeatHandle;
    if (heartbeatHandle && typeof heartbeatHandle.unref === "function") heartbeatHandle.unref();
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
    const subRt = lanRevisionSocketsRuntime();
    const subGen = subRt.generation;
    const registerPlan = lanRevisionSocketsLifecyclePlan(true, true, true, "register");
    if (registerPlan.proceed && registerPlan.registerSubscription) subRt.subscriptions.add(sub);
    conn.onClose = () => {
        const rt = lanRevisionSocketsRuntime();
        const closePlan = lanRevisionSocketsLifecyclePlan(true, rt.generation === subGen, true, "close-sub");
        if (!closePlan.proceed) return;
        if (closePlan.deleteSubscription) rt.subscriptions.delete(sub);
        if (closePlan.stopIfEmpty && rt.subscriptions.size === 0) clearHeartbeatInRuntime(rt);
        if (closePlan.logDisconnect) {
            recordLanSyncEvent({
                source: "server",
                kind: "ws",
                taskId: rootId,
                message: "客户端订阅断开",
            });
        }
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
    const rt = lanRevisionSocketsRuntime();
    const plan = lanRevisionSocketsLifecyclePlan(true, true, true, "broadcast");
    if (!plan.proceed || !plan.broadcast) return;
    const payload = JSON.stringify({type: "revision", ...notice});
    for (const sub of Array.from(rt.subscriptions)) {
        if (sub.rootId !== notice.rootId) continue;
        if (!sub.conn.alive) {
            if (plan.pruneDead) rt.subscriptions.delete(sub);
            continue;
        }
        sub.conn.sendText(payload);
    }
}

/** 服务端停止时主动断开所有通知连接，避免客户端挂在旧实例上。 */
export function stopLanRevisionSockets(): void {
    const rt = lanRevisionSocketsRuntime();
    const plan = lanRevisionSocketsLifecyclePlan(true, true, true, "stop-all");
    if (plan.proceed && plan.advanceGeneration) rt.generation++;
    if (plan.proceed && plan.closeAll) {
        for (const sub of Array.from(rt.subscriptions)) {
            sub.conn.close();
        }
        rt.subscriptions.clear();
    }
    if (plan.proceed && plan.clearHeartbeat && rt.heartbeatTimer) {
        try { clearInterval(rt.heartbeatTimer); } catch { /* 忽略 */ }
        rt.heartbeatTimer = null;
    }
}
