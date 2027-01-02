// 局域网同步·设备隧道(agent):让跑不了 HTTP 服务端的一端(移动端没有 Node、
// 浏览器环境不能监听 TCP,思源 Android 内核也只听 127.0.0.1:6806)也能当**服务端角色**。
//
// 原理:agent 主动 WebSocket 连到对端 server(能连出,不需要被连),
// 注册自己要共享的任务根(rootId = "agent:<deviceId>:<taskId>");
// server 把对端客户端的 list/read/write/delete 请求经隧道转发给 agent,
// agent 用思源内核 API(readDir/getFile/putFile/removeFile)执行后回传。
// 对客户端完全透明 —— ping 的 roots 聚合了 agent 根,客户端任务选中即可同步,
// 双向/push/pull 全部成立(手机改动可被桌面拉取,桌面改动可推到手机)。
//
// 协议(JSON 文本帧):
//   agent → server  首帧 {type:"register", device, roots:[{id,name}]}
//   server → agent  {type:"req", reqId, op:"list"|"read"|"write"|"delete", rootId, rel?, dataBase64?, mtimeMs?}
//   agent → server  {type:"res", reqId, ok, files?|data?|...|error?}
// 心跳:server 30s 发 ping 帧(浏览器 WebSocket 自动回 pong),90s 无响应断开。
import {getNativeRequire} from "../utils/native-require";
import {applyLanLinkAddressToTasks, effectiveAgentConfig, localAgentLink, parseLanLinks, serializeLanLinks} from "../utils/lan-links";
import {autoSwitchLanSyncAgent} from "../utils/lan-auto-switch";
import {recordLanSyncEvent} from "./lan-sync-events";
import type {Plugin} from "siyuan";
import type {LanSyncSummaryStats} from "./lan-sync";

// Plugin 泛型上没有 config 字段(插件实例才有),统一收窄
type PluginWithConfig = Plugin & {config: any};

// ===== agent 配置(存配置里的 lanSyncAgent JSON 串) =====

export interface LanSyncAgentConfig {
    enabled: boolean;
    serverUrl: string;   // 对端 server,http://IP:port(自动转 ws://)
    token: string;       // 对端 server 的同步令牌
    device: string;      // 设备名(默认 "移动端"/"Device")
    deviceId: string;    // 本机稳定 id(自动生成)
}

export function parseAgentConfig(raw: string | undefined): LanSyncAgentConfig {
    const fallback: LanSyncAgentConfig = {enabled: false, serverUrl: "", token: "", device: "", deviceId: ""};
    if (!raw) return fallback;
    try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== "object") return fallback;
        return {
            enabled: data.enabled === true,
            serverUrl: String(data.serverUrl || ""),
            token: String(data.token || ""),
            device: String(data.device || ""),
            deviceId: String(data.deviceId || ""),
        };
    } catch {
        return fallback;
    }
}

export function serializeAgentConfig(c: LanSyncAgentConfig): string {
    return JSON.stringify(c);
}

// ===== server 侧:手写 RFC6455 WebSocket(node socket) =====
// 不引第三方包:思源桌面没有可靠的 ws 模块来源,native require 不可依赖。

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

// 参考 Syncthing 7eee65afc（对协议入站消息做合理边界校验）与 LocalSend 请求体限额：
// WebSocket 单帧与分片重组后的消息都必须有硬上限，遇到畸形/超大长度在分配负载前直接以 1009 关闭。
export const LAN_WS_MAX_INBOUND_FRAME_BYTES = 64 * 1024 * 1024;
export const LAN_WS_MAX_INBOUND_MESSAGE_BYTES = 64 * 1024 * 1024;
const LAN_WS_OP_CONT = 0x0;
const LAN_WS_OP_BINARY = 0x2;

export interface LanSyncWsFrameHeader {
    fin: boolean;
    opcode: number;
    masked: boolean;
    payloadLen: number;
    maskOffset: number;
    payloadOffset: number;
}

export type LanSyncWsHeaderResult =
    | {ok: true; header: LanSyncWsFrameHeader}
    | {ok: false; needMore: true}
    | {ok: false; needMore?: false; closeCode: number; error: string};

/** 解析并校验 RFC6455 帧头；长度超限/保留位/非法控制帧在等待负载前就返回关闭码。 */
export function decodeLanSyncWsHeader(buf: Uint8Array, maxFrameBytes: number): LanSyncWsHeaderResult {
    if (!buf || buf.length < 2) return {ok: false, needMore: true};
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
        if (buf.length < 4) return {ok: false, needMore: true};
        len = ((buf[2] << 8) | buf[3]) >>> 0;
        offset = 4;
    } else if (len === 127) {
        if (buf.length < 10) return {ok: false, needMore: true};
        const hi = (((buf[2] << 24) | (buf[3] << 16) | (buf[4] << 8) | buf[5]) >>> 0);
        const lo = (((buf[6] << 24) | (buf[7] << 16) | (buf[8] << 8) | buf[9]) >>> 0);
        // 最高 32 位超过 21 bit 即大于 Number.MAX_SAFE_INTEGER(2^53-1)，无需转成不安全的 Number。
        if (hi > 0x1fffff) {
            return {ok: false, closeCode: 1009, error: "WebSocket 帧长度超出安全上限"};
        }
        len = hi * 0x100000000 + lo;
        offset = 10;
    }
    if (rsv !== 0) return {ok: false, closeCode: 1002, error: "WebSocket 帧保留位非法"};
    if (opcode !== LAN_WS_OP_CONT && opcode !== OP_TEXT && opcode !== LAN_WS_OP_BINARY
        && opcode !== OP_CLOSE && opcode !== OP_PING && opcode !== OP_PONG) {
        return {ok: false, closeCode: 1002, error: "WebSocket 操作码非法"};
    }
    if (opcode >= 0x8 && (!fin || len > 125)) {
        return {ok: false, closeCode: 1002, error: "WebSocket 控制帧格式非法"};
    }
    const limit = Number.isFinite(maxFrameBytes) && maxFrameBytes > 0 ? Math.floor(maxFrameBytes) : 0;
    if (len > limit) {
        const desc = limit >= 1024 * 1024 ? `${Math.floor(limit / 1024 / 1024)} MiB` : `${limit} B`;
        return {ok: false, closeCode: 1009, error: `WebSocket 帧过大（上限 ${desc}）`};
    }
    const maskLen = masked ? 4 : 0;
    if (buf.length < offset + maskLen) return {ok: false, needMore: true};
    return {
        ok: true,
        header: {
            fin,
            opcode,
            masked,
            payloadLen: len,
            maskOffset: offset,
            payloadOffset: offset + maskLen,
        },
    };
}

function wsClosePayload(code: number, reason: string): Buffer {
    const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 120);
    const out = Buffer.alloc(2 + reasonBuf.length);
    out.writeUInt16BE(code, 0);
    reasonBuf.copy(out, 2);
    return out;
}

// server → client 出站帧不加密掩码;支持 16/64-bit 扩展长度(大文件 base64 单帧可达数十 MB)
function wsEncodeFrame(opcode: number, payload: Buffer): Buffer {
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

type WsMessageHandler = (data: string) => void;

/** 0.6.1099：设备隧道连接终止/关闭通知的单次生命周期计划。存活连接首次 terminate、协议 close、心跳或套接字 close/error/end 只标记断开、销毁套接字并通知 onClose 一次；已断开连接重复触发一律无操作，避免转发超时后遗留注册表条目与挂起请求。 */
export type LanAgentConnCloseTrigger = "timeout-reset" | "protocol-close" | "socket-close" | "socket-error" | "socket-end";
export interface LanAgentConnClosePlan {
    proceed: boolean;
    markDead: boolean;
    destroySocket: boolean;
    notifyClose: boolean;
}
export function lanAgentConnCloseLifecyclePlan(alive: boolean, trigger: LanAgentConnCloseTrigger): LanAgentConnClosePlan {
    const off: LanAgentConnClosePlan = {proceed: false, markDead: false, destroySocket: false, notifyClose: false};
    const known: LanAgentConnCloseTrigger[] = ["timeout-reset", "protocol-close", "socket-close", "socket-error", "socket-end"];
    if (!known.includes(trigger)) return off;
    if (alive !== true) return off;
    return {proceed: true, markDead: true, destroySocket: true, notifyClose: true};
}

/** 测试用：0.6.1099 设备隧道连接终止与关闭通知单次门控（8 项）。 */
export function lanAgentConnCloseLifecycle1099ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const timeoutLive = lanAgentConnCloseLifecyclePlan(true, "timeout-reset");
    const sockCloseLive = lanAgentConnCloseLifecyclePlan(true, "socket-close");
    const sockErrorLive = lanAgentConnCloseLifecyclePlan(true, "socket-error");
    const sockEndLive = lanAgentConnCloseLifecyclePlan(true, "socket-end");
    const protocolLive = lanAgentConnCloseLifecyclePlan(true, "protocol-close");
    const timeoutDead = lanAgentConnCloseLifecyclePlan(false, "timeout-reset");
    const sockDead = lanAgentConnCloseLifecyclePlan(false, "socket-close");
    const unknown = lanAgentConnCloseLifecyclePlan(true, "unknown" as LanAgentConnCloseTrigger);
    const active = (p: LanAgentConnClosePlan): boolean => p.proceed === true && p.markDead === true && p.destroySocket === true && p.notifyClose === true;
    const off = (p: LanAgentConnClosePlan): boolean => p.proceed === false && p.markDead === false && p.destroySocket === false && p.notifyClose === false;
    const makeSock = () => {
        let destroyed = 0;
        const handlers: Record<string, Array<() => void>> = {};
        return {
            on(ev: string, fn: () => void): void { (handlers[ev] ||= []).push(fn); },
            destroy(): void { destroyed++; },
            emit(ev: string): void { for (const fn of handlers[ev] || []) fn(); },
            countDestroyed(): number { return destroyed; },
        };
    };
    let terminateOk = false, repeatOk = false, eventsOk = false;
    try {
        const s1 = makeSock();
        const c1 = new WsServerConn(s1 as any);
        let closes1 = 0;
        c1.onClose = () => { closes1++; };
        c1.terminate();
        terminateOk = c1.alive === false && s1.countDestroyed() === 1 && closes1 === 1;
        c1.terminate();
        s1.emit("close");
        s1.emit("error");
        s1.emit("end");
        repeatOk = s1.countDestroyed() === 1 && closes1 === 1;
        const s2 = makeSock();
        const c2 = new WsServerConn(s2 as any);
        let closes2 = 0;
        c2.onClose = () => { closes2++; };
        s2.emit("close");
        s2.emit("error");
        const s3 = makeSock();
        const c3 = new WsServerConn(s3 as any);
        let closes3 = 0;
        c3.onClose = () => { closes3++; };
        s3.emit("error");
        s3.emit("end");
        const s4 = makeSock();
        const c4 = new WsServerConn(s4 as any);
        let closes4 = 0;
        c4.onClose = () => { closes4++; };
        s4.emit("end");
        s4.emit("close");
        eventsOk = c2.alive === false && closes2 === 1 && s2.countDestroyed() === 1
            && c3.alive === false && closes3 === 1 && s3.countDestroyed() === 1
            && c4.alive === false && closes4 === 1 && s4.countDestroyed() === 1;
    } catch { /* 测试环境缺少必要能力时保持 false */ }
    const checks = [
        {name: "隧道连接超时终止计划对存活连接标记断开销毁套接字并通知关闭一次", pass: active(timeoutLive)},
        {name: "隧道连接套接字关闭错误与结束事件对存活连接按计划执行清理", pass: active(sockCloseLive) && active(sockErrorLive) && active(sockEndLive)},
        {name: "隧道连接协议或心跳关闭计划对存活连接同样标记断开并通知关闭", pass: active(protocolLive)},
        {name: "隧道连接已断开后重复终止或事件触发一律不再执行清理", pass: off(timeoutDead) && off(sockDead)},
        {name: "隧道连接关闭计划未知触发来源一律拒绝", pass: off(unknown)},
        {name: "实际隧道连接终止对存活假套接字同步销毁一次并通知关闭一次", pass: terminateOk},
        {name: "实际隧道连接重复终止或后续套接字关闭不重复销毁不重复通知", pass: repeatOk},
        {name: "实际隧道连接套接字关闭错误与结束事件各自只触发一次关闭清理", pass: eventsOk},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export class WsServerConn {
    private socket: any;
    private buffer: Buffer = (typeof Buffer !== "undefined" ? Buffer.alloc(0) : new Uint8Array(0)) as any;
    private fragments: Buffer[] = [];   // 分片拼接(opcode 1 起,0 续,FIN 收口)
    private inFragment = false;
    private fragmentBytes = 0;
    private maxFrameBytes: number;
    private maxMessageBytes: number;
    onMessage: WsMessageHandler | null = null;
    onClose: (() => void) | null = null;
    lastPongTs = Date.now();
    alive = true;

    constructor(socket: any, limits?: {maxFrameBytes?: number; maxMessageBytes?: number}) {
        this.socket = socket;
        const frameLimit = Number(limits?.maxFrameBytes);
        const messageLimit = Number(limits?.maxMessageBytes);
        this.maxFrameBytes = Number.isFinite(frameLimit) && frameLimit > 0
            ? Math.floor(frameLimit)
            : LAN_WS_MAX_INBOUND_FRAME_BYTES;
        this.maxMessageBytes = Number.isFinite(messageLimit) && messageLimit > 0
            ? Math.floor(messageLimit)
            : LAN_WS_MAX_INBOUND_MESSAGE_BYTES;
        socket.on("data", (chunk: Buffer) => {
            if (!this.alive) return;
            this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
            this.drain();
        });
        socket.on("close", () => this.destroy("socket-close"));
        socket.on("error", () => this.destroy("socket-error"));
        socket.on("end", () => this.destroy("socket-end"));
    }

    private destroy(trigger: LanAgentConnCloseTrigger = "socket-close"): void {
        const plan = lanAgentConnCloseLifecyclePlan(this.alive, trigger);
        if (!plan.proceed) return;
        if (plan.markDead) this.alive = false;
        if (plan.destroySocket) {
            try {
                this.socket.destroy();
            } catch { /* 忽略 */ }
        }
        if (plan.notifyClose) this.onClose?.();
    }

    /** 不经发送队列直接终止连接（转发超时释放拥塞队列）：同步标记断开、销毁套接字并触发一次 onClose 回收注册表与挂起请求。 */
    terminate(): void {
        this.destroy("timeout-reset");
    }

    /** 发送关闭帧并销毁连接；心跳超时/协议错误/被新连接替换都走这里，确保 onClose 只触发一次并清理注册表。 */
    close(code = 1000, reason = ""): void {
        if (!this.alive) {
            try { this.socket?.destroy?.(); } catch { /* 忽略 */ }
            return;
        }
        try {
            this.sendRaw(wsEncodeFrame(OP_CLOSE, wsClosePayload(code, reason)));
        } finally {
            this.destroy("protocol-close");
        }
    }

    // 逐帧解析:while 循环消化缓冲区内所有完整帧，每帧先校验边界再等待负载
    private drain(): void {
        while (this.alive) {
            const buf = this.buffer;
            if (buf.length < 2) return;
            const decoded = decodeLanSyncWsHeader(buf, this.maxFrameBytes);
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
                if (nextBytes > this.maxMessageBytes) {
                    const desc = this.maxMessageBytes >= 1024 * 1024
                        ? `${Math.floor(this.maxMessageBytes / 1024 / 1024)} MiB`
                        : `${this.maxMessageBytes} B`;
                    this.close(1009, `WebSocket 消息过大（上限 ${desc}）`);
                    return;
                }
            }
            const frameEnd = header.payloadOffset + header.payloadLen;
            if (buf.length < frameEnd) return; // 帧未收齐,等下一块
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
                this.sendRaw(wsEncodeFrame(OP_PONG, payload));
            } else if (opcode === OP_PONG) {
                this.lastPongTs = Date.now();
            } else if (opcode === OP_CLOSE) {
                this.close(1000, "");
                return;
            } else if (opcode === OP_TEXT || opcode === 0) {
                // 文本帧/延续帧:分片拼接,FIN 收口才交给 onMessage
                if (!this.inFragment) {
                    this.inFragment = true;
                    this.fragmentBytes = 0;
                    this.fragments = [];
                }
                this.fragmentBytes += payload.length;
                this.fragments.push(payload);
                if (header.fin) {
                    const whole = Buffer.concat(this.fragments).toString("utf8");
                    this.fragments = [];
                    this.inFragment = false;
                    this.fragmentBytes = 0;
                    try {
                        this.onMessage?.(whole);
                    } catch (e) {
                        console.error("[syfe-lan-agent] 处理 agent 消息失败:", e);
                    }
                }
            }
            // binary 等已知但未使用的操作码忽略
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
        this.sendRaw(wsEncodeFrame(OP_TEXT, Buffer.from(text, "utf8")));
    }

    sendPing(): void {
        this.sendRaw(wsEncodeFrame(OP_PING, Buffer.alloc(0)));
    }
}

// ===== agent 注册表(server 侧) =====

export interface AgentEntry {
    device: string;
    deviceId?: string;
    conn: WsServerConn;
    roots: Array<{id: string; name: string}>;
    /** agent 声明的隧道能力(如 readRange: 支持按偏移分片拉取大文件) */
    caps?: string[];
    /** 对端连进来时的源地址(手机在局域网里的 IP),用来在面板上显示「对端地址」 */
    ip?: string;
    /** 移动端临时接收登记:开启时由服务端按临时令牌把 /temp/* 转发给该 agent */
    temp?: {enabled: boolean; token: string; name: string; pinRequired?: boolean; senderId?: string};
}

/**
 * 0.6.1145：代理服务端注册表、心跳定时器与转发等待表共享运行时生命周期计划。
 * 代理连接注册表、全局连接编号、心跳定时器句柄/归属/代次、转发请求编号与等待表提升到全局运行时；
 * 热更新后新旧 bundle 共用同一份代理连接注册表、同一心跳定时器与同一转发等待表，新连接登记使用全局递增编号并写入共享注册表；
 * 心跳定时器空闲时布置、已有定时器不重复布置，仅当前归属且句柄未替换的心跳触发扫描共享注册表并发送心跳，旧心跳触发忽略；
 * 仅当前归属停止才清理共享心跳定时器，旧归属停止不影响新心跳；转发请求使用全局递增编号并登记共享等待表，响应按共享等待表结算并清理；
 * 未知阶段与无效共享一律拒绝。
 */
export type LanAgentServerSharedPhase = "init-existing" | "init-new" | "register" | "heartbeat-arm" | "heartbeat-tick-current" | "heartbeat-tick-stale" | "heartbeat-stop-current" | "heartbeat-stop-stale" | "forward-begin" | "forward-settle-current" | "forward-settle-stale";
export interface LanAgentServerSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    allocateAgentId: boolean;
    registerAgent: boolean;
    armTimer: boolean;
    runTick: boolean;
    clearTimer: boolean;
    allocateReqId: boolean;
    trackForward: boolean;
    settleForward: boolean;
    clearPending: boolean;
    ignore: boolean;
}
export function lanAgentServerSharedLifecyclePlan(sharedValid: boolean, slotValid: boolean, phase: LanAgentServerSharedPhase): LanAgentServerSharedPlan {
    const off: LanAgentServerSharedPlan = {proceed: false, reuseShared: false, createShared: false, allocateAgentId: false, registerAgent: false, armTimer: false, runTick: false, clearTimer: false, allocateReqId: false, trackForward: false, settleForward: false, clearPending: false, ignore: false};
    const known: LanAgentServerSharedPhase[] = ["init-existing", "init-new", "register", "heartbeat-arm", "heartbeat-tick-current", "heartbeat-tick-stale", "heartbeat-stop-current", "heartbeat-stop-stale", "forward-begin", "forward-settle-current", "forward-settle-stale"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "register") return {...off, proceed: true, allocateAgentId: true, registerAgent: true};
    if (phase === "heartbeat-arm") return slotValid === false ? {...off, proceed: true, armTimer: true} : off;
    if (phase === "heartbeat-tick-current") return slotValid === true ? {...off, proceed: true, runTick: true} : off;
    if (phase === "heartbeat-tick-stale") return {...off, ignore: true};
    if (phase === "heartbeat-stop-current") return {...off, proceed: true, clearTimer: true};
    if (phase === "heartbeat-stop-stale") return {...off, ignore: true};
    if (phase === "forward-begin") return {...off, proceed: true, allocateReqId: true, trackForward: true};
    if (phase === "forward-settle-current") return {...off, proceed: true, settleForward: true, clearPending: true};
    return {...off, ignore: true};
}
export function lanAgentServerSharedLifecycle1145ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanAgentServerSharedLifecyclePlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, false, "init-new");
    const register = p(true, false, "register");
    const arm = p(true, false, "heartbeat-arm");
    const armBusy = p(true, true, "heartbeat-arm");
    const tickCurrent = p(true, true, "heartbeat-tick-current");
    const tickEmpty = p(true, false, "heartbeat-tick-current");
    const tickStale = p(true, false, "heartbeat-tick-stale");
    const stopCurrent = p(true, true, "heartbeat-stop-current");
    const stopStale = p(true, false, "heartbeat-stop-stale");
    const forwardBegin = p(true, false, "forward-begin");
    const settleCurrent = p(true, true, "forward-settle-current");
    const settleStale = p(true, false, "forward-settle-stale");
    const unknown = p(true, true, "unknown" as LanAgentServerSharedPhase);
    const off = (x: LanAgentServerSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.allocateAgentId === false && x.registerAgent === false && x.armTimer === false && x.runTick === false && x.clearTimer === false && x.allocateReqId === false && x.trackForward === false && x.settleForward === false && x.clearPending === false && x.ignore === false;
    const ignored = (x: LanAgentServerSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.allocateAgentId === false && x.registerAgent === false && x.armTimer === false && x.runTick === false && x.clearTimer === false && x.allocateReqId === false && x.trackForward === false && x.settleForward === false && x.clearPending === false && x.ignore === true;
    const checks = [
        {name: "初始化发现已有有效共享代理服务端运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享代理服务端运行时创建注册表与心跳转发状态槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "登记代理连接分配全局递增连接编号并写入共享注册表", pass: register.proceed === true && register.allocateAgentId === true && register.registerAgent === true && register.armTimer === false && register.allocateReqId === false},
        {name: "心跳定时器空闲时布置且已有定时器时不重复布置", pass: arm.proceed === true && arm.armTimer === true && arm.runTick === false && off(armBusy)},
        {name: "当前归属心跳触发扫描共享代理注册表并发送心跳", pass: tickCurrent.proceed === true && tickCurrent.runTick === true && tickCurrent.armTimer === false && tickCurrent.clearTimer === false && off(tickEmpty)},
        {name: "已被替换或已停止的旧心跳触发忽略", pass: ignored(tickStale)},
        {name: "当前归属停止清空共享心跳而旧归属停止忽略", pass: stopCurrent.proceed === true && stopCurrent.clearTimer === true && stopCurrent.runTick === false && ignored(stopStale)},
        {name: "转发请求分配全局递增请求编号并登记共享等待表，当前响应结算并清理而旧响应忽略，未知阶段与无效共享拒绝全部动作", pass: forwardBegin.proceed === true && forwardBegin.allocateReqId === true && forwardBegin.trackForward === true && forwardBegin.settleForward === false && settleCurrent.proceed === true && settleCurrent.settleForward === true && settleCurrent.clearPending === true && ignored(settleStale) && off(unknown) && off(p(false, false, "register")) && off(p(false, false, "heartbeat-arm")) && off(p(false, true, "heartbeat-tick-current")) && off(p(false, false, "forward-begin"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanAgentServerSharedRuntimeState {
    agentsMap: Map<number, AgentEntry>;
    agentSeqNum: number;
    heartbeatHandle: any;
    heartbeatOwner: object | null;
    heartbeatEpoch: number;
    forwardSeqNum: number;
    pendingFwdMap: Map<number, {resolve: (v: any) => void; reject: (e: Error) => void; timer: any; agent: AgentEntry}>;
}
const agentServerSharedFallback: LanAgentServerSharedRuntimeState = {
    agentsMap: new Map(), agentSeqNum: 0, heartbeatHandle: null, heartbeatOwner: null, heartbeatEpoch: 0, forwardSeqNum: 0, pendingFwdMap: new Map(),
};
export function sharedAgentServerRuntime(): LanAgentServerSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanAgentServerSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "agentsMap" in existing && "agentSeqNum" in existing && "heartbeatHandle" in existing && "heartbeatOwner" in existing && "heartbeatEpoch" in existing && "forwardSeqNum" in existing && "pendingFwdMap" in existing);
        const init = lanAgentServerSharedLifecyclePlan(valid, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanAgentServerSharedRuntimeState;
        if (init.createShared) {
            const created: LanAgentServerSharedRuntimeState = {
                agentsMap: new Map(), agentSeqNum: 0, heartbeatHandle: null, heartbeatOwner: null, heartbeatEpoch: 0, forwardSeqNum: 0, pendingFwdMap: new Map(),
            };
            g.__syfeLanAgentServerSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return agentServerSharedFallback;
}
const agentServerHeartbeatOwnerToken = {};
const agentServerShared = sharedAgentServerRuntime();

/** 已登记临时接收的 agent 列表(供局域网发现包下发给发送端,让手机出现在附近设备里)。 */
export function agentTempReceivers(): Array<{deviceId: string; name: string; tempToken: string; ip: string; pinRequired: boolean; senderId: string}> {
    const out: Array<{deviceId: string; name: string; tempToken: string; ip: string; pinRequired: boolean; senderId: string}> = [];
    for (const a of agentServerShared.agentsMap.values()) {
        if (!a.conn.alive || !a.temp?.enabled || !a.temp.token) continue;
        out.push({
            deviceId: a.deviceId || a.device,
            name: a.temp.name || a.device,
            tempToken: a.temp.token,
            ip: a.ip || "",
            pinRequired: a.temp.pinRequired === true,
            senderId: String(a.temp.senderId || ""),
        });
    }
    return out;
}

/** 按临时令牌找到对应 agent(服务端 /temp/* 入口用它识别「发给手机的请求」)。 */
export function findAgentByTempToken(token: string): AgentEntry | null {
    const t = String(token || "");
    if (!t) return null;
    const list = Array.from(agentServerShared.agentsMap.values());
    for (let i = list.length - 1; i >= 0; i--) {
        const a = list[i];
        if (a.conn.alive && a.temp?.enabled && a.temp.token === t) return a;
    }
    return null;
}

export interface AgentRoot {
    id: string;
    name: string;
    /** 对端(手机/平板)在局域网里的 IP */
    ip?: string;
    device?: string;
    /** 该 agent 是否支持分片拉取(旧版手机未声明时为 false,不能误走分片) */
    chunked?: boolean;
    /** 该 agent 是否支持重命名捷径(旧版未声明时为 false,回退删旧+重传) */
    rename?: boolean;
    /** 该 agent 的落盘环境是否为 Windows(用于非法文件名防护) */
    windows?: boolean;
}

// 所有 agent 上报的共享根(ping 时与 server 本地根聚合)
export function agentRootsAll(): AgentRoot[] {
    // 同一设备重连时旧连接可能尚未触发 onClose,按 rootId 去重且以最新连接为准
    const byId = new Map<string, AgentRoot>();
    for (const a of agentServerShared.agentsMap.values()) {
        if (!a.conn.alive) continue;
        const chunked = Array.isArray(a.caps) && a.caps.includes("readRange");
        const rename = Array.isArray(a.caps) && a.caps.includes("rename");
        const windows = Array.isArray(a.caps) && a.caps.includes("windows");
        for (const r of a.roots) byId.set(r.id, {...r, ip: a.ip, device: a.device, chunked, rename, windows});
    }
    return Array.from(byId.values());
}

export function findAgentForRoot(rootId: string): AgentEntry | null {
    // 倒序遍历:优先命中最新注册的连接,避免把请求转发到重连前的僵尸连接
    const list = Array.from(agentServerShared.agentsMap.values());
    for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i].conn.alive) continue;
        if (list[i].roots.some(r => r.id === rootId)) return list[i];
    }
    return null;
}

// 对端(发起同步的一侧)完成一次成功后,通知共享根所属的 agent,
// 让它的本机任务也记下 lastSyncTs,避免移动端一直显示「尚未同步」。
export function notifyAgentSynced(rootId: string, ts: number): void {
    const agent = findAgentForRoot(rootId);
    if (!agent) return;
    try {
        agent.conn.sendText(JSON.stringify({type: "synced", rootId, ts}));
    } catch {
        // 通知失败不影响同步结果
    }
}

// 转发请求到 agent(240s 超时;移动端扫描大目录要走内核 API,60s 常常不够;
// reqId 单调递增,resp 按 reqId 配对)

export function forwardToAgent(agent: AgentEntry, payload: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
        if (!agent.conn.alive) {
            reject(new Error(`agent「${agent.device}」已断开`));
            return;
        }
        // 转发请求到 agent:list 给 15 分钟(移动端扫大目录/共享存储很慢),write/read 90 秒
        // (手机内核偶发卡住时快速失败、按文件跳过,而不是整轮卡 4 分钟),
        // delete 等其余操作 60 秒。
        const opName = String((payload as any)?.op || "");
        const timeoutMs = opName === "list"
            ? 900000
            : opName === "write" || opName === "read"
                ? 90000
                : opName === "readRange"
                    ? 300000
                    : opName === "tempUpload"
                        ? 180000
                        : 60000;
        const begin = lanAgentServerSharedLifecyclePlan(true, false, "forward-begin");
        if (!begin.proceed || !begin.allocateReqId || !begin.trackForward) {
            reject(new Error("代理服务端共享运行时不可用"));
            return;
        }
        const reqId = ++agentServerShared.forwardSeqNum;
        const timer = setTimeout(() => {
            agentServerShared.pendingFwdMap.delete(reqId);
            // 关键:超时的请求体还挂在 socket 发送队列里,只标记跳过不会释放内存。
            // 手机端内核一旦变慢,废弃的大帧会越堆越多(实测渲染进程 619MB → 1053MB 后被杀),
            // 所以这里直接终止整条连接并同步通知 onClose,让队列随 socket 释放、注册表条目与其余挂起请求立即回收;
            // 手机端 5 秒后会自动重连并重新注册共享根,下一轮继续。
            try {
                agent.conn.terminate();
            } catch { /* 忽略 */ }
            reject(new Error(`agent「${agent.device}」响应超时(已重置连接)`));
        }, timeoutMs);
        agentServerShared.pendingFwdMap.set(reqId, {resolve, reject, timer, agent});
        try {
            agent.conn.sendText(JSON.stringify({type: "req", reqId, ...payload}));
        } catch (e) {
            clearTimeout(timer);
            agentServerShared.pendingFwdMap.delete(reqId);
            reject(e instanceof Error ? e : new Error(String(e)));
        }
    });
}

// 等 socket 发送队列降到水位以下(块传输的背压)。
// Syncthing 用 pullerMaxPendingKiB 限制待发数据;这里用 socket.writableLength 近似,
// 超时也放行,避免对端彻底不动时把整轮同步卡死。
export async function waitAgentWritable(agent: AgentEntry, limitBytes: number, timeoutMs: number): Promise<void> {
    const sock: any = (agent.conn as any).socket;
    if (!sock || typeof sock.writableLength !== "number") return;
    const deadline = Date.now() + timeoutMs;
    while (agent.conn.alive && sock.writableLength > limitBytes && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
    }
}

function handleAgentMessage(entry: AgentEntry, conn: WsServerConn, text: string, onProgressQuery?: (remoteRootId: string) => Promise<Record<string, any> | null>, onAgentRegister?: (rootIds: string[]) => void, onAgentIdentity?: (info: {deviceName: string; deviceId: string}) => void): void {
    let msg: any;
    try {
        msg = JSON.parse(text);
    } catch {
        return;
    }
    if (msg.type === "register") {
        entry.device = String(msg.device || "agent");
        entry.deviceId = String(msg.deviceId || "");
        entry.caps = Array.isArray(msg.caps) ? msg.caps.map((c: any) => String(c)) : [];
        entry.roots = Array.isArray(msg.roots)
            ? msg.roots.filter((r: any) => r && typeof r.id === "string").map((r: any) => ({id: String(r.id), name: String(r.name || r.id)}))
            : [];
        const tempRaw = msg.temp && typeof msg.temp === "object" ? msg.temp : null;
        entry.temp = tempRaw
            ? {
                enabled: tempRaw.enabled === true,
                token: String(tempRaw.token || ""),
                name: String(tempRaw.name || entry.device || "设备"),
                pinRequired: tempRaw.pinRequired === true,
                senderId: String(tempRaw.senderId || ""),
            }
            : undefined;
        if (onAgentIdentity) {
            try { onAgentIdentity({deviceName: entry.device, deviceId: entry.deviceId}); } catch { /* 忽略 */ }
        }
        // 同一共享根/同一设备/同一临时令牌只保留最新连接:清理重连或插件热更新残留的旧连接,
        // 避免 ping 重复、临时传送 offer/status 落到旧 bundle 实例的模块状态里。
        const rootIds = new Set(entry.roots.map(r => r.id));
        for (const [id, a] of Array.from(agentServerShared.agentsMap.entries())) {
            if (a === entry) continue;
            const sameRoot = a.roots.some(r => rootIds.has(r.id));
            const sameDevice = !!entry.deviceId && a.deviceId === entry.deviceId;
            const sameTemp = !!(entry.temp?.enabled && entry.temp.token) && !!a.temp?.enabled && a.temp.token === entry.temp.token;
            if (!sameRoot && !sameDevice && !sameTemp) continue;
            agentServerShared.agentsMap.delete(id);
            try {
                a.conn.close(1001, "连接被新会话替换");
            } catch {
                try { (a.conn as any).socket?.destroy?.(); } catch { /* 忽略 */ }
            }
        }
        // 设备接入/重连完成后通知服务端刷新其共享根版本,让等待中的客户端触发一轮同步
        if (onAgentRegister && entry.roots.length) {
            try { onAgentRegister(entry.roots.map(r => r.id)); } catch { /* 忽略 */ }
        }
        return;
    }
    if (msg.type === "res" && typeof msg.reqId === "number") {
        const p = agentServerShared.pendingFwdMap.get(msg.reqId);
        const settle = lanAgentServerSharedLifecyclePlan(true, !!p, p ? "forward-settle-current" : "forward-settle-stale");
        if (!settle.proceed || !settle.settleForward || !p) return;
        if (settle.clearPending) agentServerShared.pendingFwdMap.delete(msg.reqId);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else {
            const err: any = new Error(String(msg.error || "agent 执行失败"));
            if (typeof msg.status === "number") err.status = msg.status;
            if (typeof msg.code === "string" && msg.code) err.code = msg.code;
            p.reject(err);
        }
        return;
    }
    // 移动端主动拉取对端同步进度:桌面窗口最小化/后台时渲染进程定时器会被节流,
    // 由手机端按需发起查询(WS 消息不受后台定时器节流影响)才能持续拿到「同步中 x/y」。
    if (msg.type === "progressQuery" && typeof msg.rootId === "string" && onProgressQuery) {
        const localRootId = String(msg.rootId || "");
        if (!localRootId) return;
        // 移动端 agentOwnRoots() 上报的 rootId 已带 agent:<deviceId>: 前缀;旧版则只报本机任务 id。
        const remoteRootId = localRootId.startsWith("agent:")
            ? localRootId
            : (entry.deviceId ? `agent:${entry.deviceId}:${localRootId}` : localRootId);
        void onProgressQuery(remoteRootId).then((snap) => {
            if (!snap || !conn.alive) return;
            try {
                // final 也要把 result(完成摘要)整包带给手机,否则手机只能清活跃态并掉回旧的本地预览结果。
                conn.sendText(JSON.stringify({type: "progress", rootId: remoteRootId, ...snap}));
            } catch { /* 查询响应失败不影响同步 */ }
        }).catch(() => { /* 忽略单次查询失败 */ });
    }
}

// HTTP server 的 upgrade 事件入口:校验令牌(query token,浏览器 WebSocket 不能带自定义头)→ 完成握手
export function handleAgentUpgrade(req: any, socket: any, serverToken: string, onProgressQuery?: (remoteRootId: string) => Promise<Record<string, any> | null>, onAgentRegister?: (rootIds: string[]) => void, onAgentIdentity?: (info: {deviceName: string; deviceId: string}) => void): void {
    const url = String(req.url || "");
    const query = new URLSearchParams(url.split("?")[1] || "");
    const token = query.get("token") || "";
    if (!serverToken || token !== serverToken) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
    }
    const key = String(req.headers["sec-websocket-key"] || "");
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    if (!key || upgrade !== "websocket") {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
    }
    const nreq = getNativeRequire();
    if (!nreq) {
        socket.write("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
    }
    const crypto = nreq("crypto");
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = new WsServerConn(socket);
    const rawIp = String(socket.remoteAddress || "").replace(/^::ffff:/, "");
    const entry: AgentEntry = {device: "agent", conn, roots: [], ip: rawIp || undefined};
    const registerPlan = lanAgentServerSharedLifecyclePlan(true, false, "register");
    if (!registerPlan.proceed || !registerPlan.allocateAgentId || !registerPlan.registerAgent) {
        try { socket.destroy?.(); } catch { /* 忽略 */ }
        return;
    }
    const id = ++agentServerShared.agentSeqNum;
    conn.onMessage = (text) => handleAgentMessage(entry, conn, text, onProgressQuery, onAgentRegister, onAgentIdentity);
    conn.onClose = () => {
        agentServerShared.agentsMap.delete(id);
        // 连接已断开时立即失败挂在这条 agent 上的转发请求，不再让调用方干等 60s~15min 超时
        for (const [reqId, p] of Array.from(agentServerShared.pendingFwdMap.entries())) {
            if (p.agent !== entry) continue;
            clearTimeout(p.timer);
            agentServerShared.pendingFwdMap.delete(reqId);
            try {
                p.reject(new Error(`agent「${entry.device}」已断开`));
            } catch { /* 忽略 */ }
        }
        if (agentServerShared.agentsMap.size === 0) stopAgentHeartbeat();
    };
    agentServerShared.agentsMap.set(id, entry);
    startAgentHeartbeat();
}

function startAgentHeartbeat(): void {
    const rt = sharedAgentServerRuntime();
    const arm = lanAgentServerSharedLifecyclePlan(true, !!rt.heartbeatHandle, "heartbeat-arm");
    if (!arm.proceed || !arm.armTimer) return;
    const ownerToken = agentServerHeartbeatOwnerToken;
    rt.heartbeatOwner = ownerToken;
    const heartbeatEpoch = ++rt.heartbeatEpoch;
    let timer: any;
    timer = setInterval(() => {
        const live = rt.heartbeatHandle === timer && rt.heartbeatOwner === ownerToken && rt.heartbeatEpoch === heartbeatEpoch;
        const tick = lanAgentServerSharedLifecyclePlan(true, live, live ? "heartbeat-tick-current" : "heartbeat-tick-stale");
        if (!tick.proceed || !tick.runTick) return;
        const now = Date.now();
        for (const [id, a] of Array.from(rt.agentsMap.entries())) {
            if (!a.conn.alive || now - a.conn.lastPongTs > 90000) {
                // 先移出注册表再关闭：close() 会发送关闭帧并触发 onClose 拒绝该连接的挂起请求，
                // 即使连接此前已标记为断开也能确保僵尸条目不会永久留在共享代理注册表中。
                rt.agentsMap.delete(id);
                a.conn.close(1001, "心跳超时");
                continue;
            }
            a.conn.sendPing();
        }
        if (rt.agentsMap.size === 0) stopAgentHeartbeat();
    }, 30000);
    rt.heartbeatHandle = timer;
    // 不占用事件循环(node http server 已持有引用)
    if (timer && typeof timer.unref === "function") timer.unref();
}

function stopAgentHeartbeat(): void {
    const rt = sharedAgentServerRuntime();
    const ownerCurrent = rt.heartbeatOwner === agentServerHeartbeatOwnerToken;
    const plan = lanAgentServerSharedLifecyclePlan(true, ownerCurrent, ownerCurrent ? "heartbeat-stop-current" : "heartbeat-stop-stale");
    if (!plan.proceed) return;
    if (plan.clearTimer && rt.heartbeatHandle) {
        clearInterval(rt.heartbeatHandle);
        rt.heartbeatHandle = null;
    }
    rt.heartbeatEpoch++;
    if (rt.heartbeatOwner === agentServerHeartbeatOwnerToken) rt.heartbeatOwner = null;
}

// ===== agent 客户端(浏览器/移动端通用:原生 WebSocket + 内核 API) =====
// 执行器由外部注入(index.ts 用 lan-sync.ts 导出的本地执行器装配),
// 本模块不 import lan-sync,避免模块循环。

let runtime: {
    execOp: (op: string, rootId: string, args: any) => Promise<any>;
    getRoots: () => AgentRoot[];
    onRemoteSynced?: (rootId: string, ts: number) => void | Promise<void>;
} | null = null;

export function initLanSyncAgentRuntime(r: {execOp: (op: string, rootId: string, args: any) => Promise<any>; getRoots: () => AgentRoot[]; onRemoteSynced?: (rootId: string, ts: number) => void | Promise<void>}): void {
    // 插件重载/一键局域网更新会重新求值 bundle:先断掉上一份 bundle 可能遗留的连接,
    // 避免新旧两条 agent WebSocket 同时注册,请求落到旧实例的模块状态里。
    try { stopLanSyncAgent(); } catch { /* 忽略 */ }
    runtime = r;
}

// 连接句柄挂 window 共享:即使旧 bundle 没有及时 onunload,新实例也能关掉旧 socket/重连定时器/进度查询定时器。
interface SharedAgentConn {
    ws: WebSocket | null;
    reconnectTimer: any;
    connectTimer: any;
    gen: number;
    progressTimer: any;
    progressOwner: object | null;
    progressEpoch: number;
}

/**
 * 0.6.1106：隧道客户端进度查询定时器共享生命周期计划。定时器与归属令牌、代次挂在共享连接上，
 * 热更新后新 bundle 可停止旧 bundle 遗留的周期查询；启动时空闲才按 2 秒创建并立即查询一次，已有定时器不重复启动；
 * 每次触发须仍是当前定时器、当前连接令牌与当前代次才允许查询，旧回调直接忽略；
 * 连接清理仅当前令牌可清定时器并递增代次，已被新连接替换的旧连接清理直接忽略；停止隧道取消共享定时器并递增代次。
 */
export type LanAgentProgressQueryPhase = "init-existing" | "init-new" | "start-idle" | "start-busy" | "tick-current" | "tick-stale" | "cleanup-current" | "cleanup-stale" | "stop";
export interface LanAgentProgressQueryPlan {
    reuseShared: boolean;
    createShared: boolean;
    armTimer: boolean;
    bumpEpoch: boolean;
    requestNow: boolean;
    runTick: boolean;
    clearTimer: boolean;
    ignore: boolean;
}
export function lanAgentProgressQueryLifecyclePlan(phase: LanAgentProgressQueryPhase): LanAgentProgressQueryPlan {
    const off: LanAgentProgressQueryPlan = {reuseShared: false, createShared: false, armTimer: false, bumpEpoch: false, requestNow: false, runTick: false, clearTimer: false, ignore: false};
    if (phase === "init-existing") return {...off, reuseShared: true};
    if (phase === "init-new") return {...off, createShared: true};
    if (phase === "start-idle") return {...off, armTimer: true, bumpEpoch: true, requestNow: true};
    if (phase === "start-busy") return {...off, ignore: true};
    if (phase === "tick-current") return {...off, runTick: true, requestNow: true};
    if (phase === "tick-stale") return {...off, ignore: true};
    if (phase === "cleanup-current") return {...off, clearTimer: true, bumpEpoch: true};
    if (phase === "cleanup-stale") return {...off, ignore: true};
    if (phase === "stop") return {...off, clearTimer: true, bumpEpoch: true};
    return {...off, ignore: true};
}

/** 测试用：0.6.1106 隧道客户端进度查询定时器共享运行时与旧连接清理归属门控（8 项）。 */
export function lanAgentProgressQueryLifecycle1106ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanAgentProgressQueryLifecyclePlan;
    const ie = p("init-existing");
    const inw = p("init-new");
    const si = p("start-idle");
    const sb = p("start-busy");
    const tc = p("tick-current");
    const ts = p("tick-stale");
    const cc = p("cleanup-current");
    const cs = p("cleanup-stale");
    const st = p("stop");
    const unk = p("unknown" as LanAgentProgressQueryPhase);
    const off = (x: LanAgentProgressQueryPlan): boolean => !x.reuseShared && !x.createShared && !x.armTimer && !x.bumpEpoch && !x.requestNow && !x.runTick && !x.clearTimer && !x.ignore;
    const checks = [
        {name: "初始化发现已有有效共享隧道连接状态直接复用其进度定时器与代次", pass: ie.reuseShared === true && ie.createShared === false && off({...ie, reuseShared: false})},
        {name: "初始化无有效共享连接状态时创建带进度定时器字段的新共享状态", pass: inw.createShared === true && inw.reuseShared === false && off({...inw, createShared: false})},
        {name: "连接打开且无进度定时器时递增代次、立即查询一次并按 2 秒启动定时器", pass: si.armTimer === true && si.bumpEpoch === true && si.requestNow === true && si.ignore === false && off({...si, armTimer: false, bumpEpoch: false, requestNow: false})},
        {name: "已有共享进度定时器时重复启动直接忽略，不重建定时器也不重复立即查询", pass: sb.ignore === true && sb.armTimer === false && sb.bumpEpoch === false && sb.requestNow === false && off({...sb, ignore: false})},
        {name: "定时器触发仍属于当前定时器、当前连接令牌与当前代次时才允许查询进度", pass: tc.runTick === true && tc.requestNow === true && tc.ignore === false && off({...tc, runTick: false, requestNow: false})},
        {name: "已清理、被替换或代次过期的旧定时器回调直接忽略，不触发查询", pass: ts.ignore === true && ts.runTick === false && ts.requestNow === false && off({...ts, ignore: false})},
        {name: "当前连接清理取消共享进度定时器并递增代次，使在途旧回调失效", pass: cc.clearTimer === true && cc.bumpEpoch === true && cc.ignore === false && off({...cc, clearTimer: false, bumpEpoch: false})},
        {name: "已被新连接替换的旧连接清理直接忽略，停止隧道取消定时器并递增代次，未知阶段全部拒绝", pass: cs.ignore === true && cs.clearTimer === false && cs.bumpEpoch === false && st.clearTimer === true && st.bumpEpoch === true && st.ignore === false && off(unk) === false && unk.ignore === true && !unk.reuseShared && !unk.createShared && !unk.armTimer && !unk.bumpEpoch && !unk.requestNow && !unk.runTick && !unk.clearTimer},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

const sharedAgentConnFallback: SharedAgentConn = {ws: null, reconnectTimer: null, connectTimer: null, gen: 0, progressTimer: null, progressOwner: null, progressEpoch: 0};
function sharedAgentConn(): SharedAgentConn {
    try {
        const w = window as any;
        const existing = w.__syfeLanAgentConn;
        const valid = !!(existing && typeof existing === "object");
        const init = lanAgentProgressQueryLifecyclePlan(valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) {
            if (!("progressTimer" in existing)) existing.progressTimer = null;
            if (!("progressOwner" in existing)) existing.progressOwner = null;
            if (!Number.isFinite(Number(existing.progressEpoch))) existing.progressEpoch = 0;
            return existing as SharedAgentConn;
        }
        if (init.createShared) {
            w.__syfeLanAgentConn = {ws: null, reconnectTimer: null, connectTimer: null, gen: 0, progressTimer: null, progressOwner: null, progressEpoch: 0};
            return w.__syfeLanAgentConn as SharedAgentConn;
        }
    } catch { /* 忽略 */ }
    return sharedAgentConnFallback;
}

function stopAgentProgressQuery(ownerToken?: object): void {
    const C = sharedAgentConn();
    if (ownerToken) {
        const cleanupPlan = lanAgentProgressQueryLifecyclePlan(C.progressOwner === ownerToken ? "cleanup-current" : "cleanup-stale");
        if (cleanupPlan.ignore) return;
        if (cleanupPlan.clearTimer && C.progressTimer) {
            clearInterval(C.progressTimer);
            C.progressTimer = null;
            C.progressOwner = null;
        }
        if (cleanupPlan.bumpEpoch) C.progressEpoch++;
        return;
    }
    const stopPlan = lanAgentProgressQueryLifecyclePlan("stop");
    if (stopPlan.clearTimer && C.progressTimer) {
        clearInterval(C.progressTimer);
        C.progressTimer = null;
        C.progressOwner = null;
    }
    if (stopPlan.bumpEpoch) C.progressEpoch++;
}

function startAgentProgressQuery(ownerToken: object): void {
    const C = sharedAgentConn();
    const startPlan = lanAgentProgressQueryLifecyclePlan(C.progressTimer ? "start-busy" : "start-idle");
    if (startPlan.ignore) return;
    if (startPlan.bumpEpoch) C.progressEpoch++;
    if (startPlan.requestNow) requestLanSyncAgentProgressRefresh();
    if (!startPlan.armTimer) return;
    const epoch = C.progressEpoch;
    const timer = setInterval(() => {
        const current = C.progressTimer === timer && C.progressOwner === ownerToken && C.progressEpoch === epoch;
        const tickPlan = lanAgentProgressQueryLifecyclePlan(current ? "tick-current" : "tick-stale");
        if (tickPlan.ignore) return;
        if (tickPlan.runTick && tickPlan.requestNow) requestLanSyncAgentProgressRefresh();
    }, 2000);
    C.progressTimer = timer;
    C.progressOwner = ownerToken;
}

/**
 * 0.6.1158：设备隧道客户端套接字与重连定时器句柄共享生命周期计划。
 * 移除 bundle 私有套接字/重连定时器镜像，统一读写共享连接 __syfeLanAgentConn 的 ws 与 reconnectTimer；
 * 仅当前连接代次允许登记新 WebSocket，仅匹配当前句柄允许清理或被新连接替换的旧清理忽略；
 * 无共享重连定时器时才布置新定时器，已有定时器不重复布置；当前定时器触发或自动切网清理才取消并清空，旧定时器清理忽略；
 * 停止隧道统一清空共享 WebSocket 与重连定时器；未知阶段与无效共享一律拒绝。
 */
export type LanAgentConnHandleSharedPhase = "ws-assign" | "ws-clear-current" | "ws-clear-stale" | "reconnect-arm" | "reconnect-busy" | "reconnect-clear-current" | "reconnect-clear-stale" | "stop";
export interface LanAgentConnHandleSharedPlan {
    proceed: boolean;
    assignWs: boolean;
    clearWs: boolean;
    armReconnect: boolean;
    clearReconnect: boolean;
    ignore: boolean;
}
export function lanAgentConnHandleSharedPlan(sharedValid: boolean, phase: LanAgentConnHandleSharedPhase): LanAgentConnHandleSharedPlan {
    const off: LanAgentConnHandleSharedPlan = {proceed: false, assignWs: false, clearWs: false, armReconnect: false, clearReconnect: false, ignore: false};
    const known: LanAgentConnHandleSharedPhase[] = ["ws-assign", "ws-clear-current", "ws-clear-stale", "reconnect-arm", "reconnect-busy", "reconnect-clear-current", "reconnect-clear-stale", "stop"];
    if (!known.includes(phase) || sharedValid !== true) return off;
    if (phase === "ws-assign") return {...off, proceed: true, assignWs: true};
    if (phase === "ws-clear-current") return {...off, proceed: true, clearWs: true};
    if (phase === "ws-clear-stale") return {...off, ignore: true};
    if (phase === "reconnect-arm") return {...off, proceed: true, armReconnect: true};
    if (phase === "reconnect-busy") return {...off, ignore: true};
    if (phase === "reconnect-clear-current") return {...off, proceed: true, clearReconnect: true};
    if (phase === "reconnect-clear-stale") return {...off, ignore: true};
    if (phase === "stop") return {...off, proceed: true, clearWs: true, clearReconnect: true};
    return off;
}
export function lanAgentConnHandleShared1158ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanAgentConnHandleSharedPlan;
    const wsAssign = p(true, "ws-assign");
    const wsClear = p(true, "ws-clear-current");
    const wsStale = p(true, "ws-clear-stale");
    const arm = p(true, "reconnect-arm");
    const busy = p(true, "reconnect-busy");
    const recClear = p(true, "reconnect-clear-current");
    const recStale = p(true, "reconnect-clear-stale");
    const stop = p(true, "stop");
    const unknown = p(true, "unknown" as LanAgentConnHandleSharedPhase);
    const off = (x: LanAgentConnHandleSharedPlan): boolean => x.proceed === false && x.assignWs === false && x.clearWs === false && x.armReconnect === false && x.clearReconnect === false && x.ignore === false;
    const ignored = (x: LanAgentConnHandleSharedPlan): boolean => x.proceed === false && x.assignWs === false && x.clearWs === false && x.armReconnect === false && x.clearReconnect === false && x.ignore === true;
    const checks = [
        {name: "设备隧道客户端共享 WebSocket 有效时允许登记当前连接句柄，无效共享拒绝登记", pass: wsAssign.proceed === true && wsAssign.assignWs === true && wsAssign.clearWs === false && off(p(false, "ws-assign"))},
        {name: "当前设备隧道共享 WebSocket 清理允许清空句柄，无效共享拒绝清理", pass: wsClear.proceed === true && wsClear.clearWs === true && wsClear.assignWs === false && off(p(false, "ws-clear-current"))},
        {name: "已被新连接替换的旧设备隧道 WebSocket 清理直接忽略，不影响新句柄", pass: ignored(wsStale) && wsStale.clearWs === false},
        {name: "无共享重连定时器时允许布置新定时器，已有在途重连定时器时重复布置直接忽略", pass: arm.proceed === true && arm.armReconnect === true && arm.clearReconnect === false && ignored(busy)},
        {name: "当前共享重连定时器触发或自动切网清理允许清空句柄，无效共享拒绝清理", pass: recClear.proceed === true && recClear.clearReconnect === true && recClear.armReconnect === false && off(p(false, "reconnect-clear-current"))},
        {name: "已被替换或已清理的旧重连定时器清理直接忽略，不误清空新定时器", pass: ignored(recStale) && recStale.clearReconnect === false},
        {name: "停止隧道同时清空共享 WebSocket 与重连定时器句柄", pass: stop.proceed === true && stop.clearWs === true && stop.clearReconnect === true && stop.assignWs === false && stop.armReconnect === false},
        {name: "未知句柄共享阶段全部拒绝且无效共享下的登记、清理、布置与停止均不放行", pass: off(unknown) && off(p(false, "ws-clear-current")) && off(p(false, "reconnect-arm")) && off(p(false, "reconnect-clear-stale")) && off(p(false, "stop")) && off(p(false, "reconnect-busy"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
/**
 * 0.6.1152：设备隧道客户端状态与自动切网共享运行时计划。插件热更新/一键局域网更新后复用旧 bundle 的隧道状态、
 * 最后错误、候选地址列表与索引/尝试次数、自动切网忙碌标志、切网代次与中止控制器；共享切网忙碌时新任务跳过不重复扫描；
 * 无切网任务时登记共享忙碌标志、递增共享代次并记录中止控制器，当前切网收尾才清理共享标志与控制器，旧任务收尾不清理新任务；
 * 停止隧道递增共享代次、重置共享忙碌标志与状态并中止共享切网控制器，使旧异步扫描结果失效。
 */
export type LanAgentClientSharedPhase = "init-existing" | "init-new" | "autoswitch-busy" | "autoswitch-begin" | "autoswitch-finally-current" | "autoswitch-finally-stale" | "stop";
export interface LanAgentClientSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    incrementEpoch: boolean;
    setBusy: boolean;
    clearBusy: boolean;
    setAbort: boolean;
    clearAbort: boolean;
    resetState: boolean;
    skip: boolean;
    ignore: boolean;
}
export function lanAgentClientSharedPlan(sharedValid: boolean, slotValid: boolean, phase: LanAgentClientSharedPhase): LanAgentClientSharedPlan {
    const off: LanAgentClientSharedPlan = {proceed: false, reuseShared: false, createShared: false, incrementEpoch: false, setBusy: false, clearBusy: false, setAbort: false, clearAbort: false, resetState: false, skip: false, ignore: false};
    const known: LanAgentClientSharedPhase[] = ["init-existing", "init-new", "autoswitch-busy", "autoswitch-begin", "autoswitch-finally-current", "autoswitch-finally-stale", "stop"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "stop") return {...off, proceed: true, incrementEpoch: true, clearBusy: true, clearAbort: true, resetState: true};
    if (phase === "autoswitch-busy") return slotValid === true ? {...off, proceed: true, skip: true} : off;
    if (phase === "autoswitch-begin") return slotValid === false ? {...off, proceed: true, incrementEpoch: true, setBusy: true, setAbort: true} : off;
    if (phase === "autoswitch-finally-current") return slotValid === true ? {...off, proceed: true, clearBusy: true, clearAbort: true} : off;
    return slotValid === false ? {...off, ignore: true} : off;
}
export function lanAgentClientShared1152ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanAgentClientSharedPlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, false, "init-new");
    const busy = p(true, true, "autoswitch-busy");
    const busyFree = p(true, false, "autoswitch-busy");
    const begin = p(true, false, "autoswitch-begin");
    const beginBusy = p(true, true, "autoswitch-begin");
    const finCurrent = p(true, true, "autoswitch-finally-current");
    const finStale = p(true, false, "autoswitch-finally-stale");
    const finStaleBusy = p(true, true, "autoswitch-finally-stale");
    const stop = p(true, true, "stop");
    const invalidStop = p(false, false, "stop");
    const invalidBegin = p(false, false, "autoswitch-begin");
    const unknown = p(true, true, "unknown" as LanAgentClientSharedPhase);
    const off = (x: LanAgentClientSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.incrementEpoch === false && x.setBusy === false && x.clearBusy === false && x.setAbort === false && x.clearAbort === false && x.resetState === false && x.skip === false && x.ignore === false;
    const checks = [
        {name: "初始化发现已有有效共享设备隧道客户端运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享设备隧道客户端运行时创建连接状态、候选地址、切网代次与中止控制器槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "共享自动切网忙碌时新切网任务跳过不重复扫描", pass: busy.proceed === true && busy.skip === true && busy.incrementEpoch === false && busy.setBusy === false && off(busyFree)},
        {name: "共享无切网任务时登记切网忙碌标志、递增共享切网代次并记录中止控制器", pass: begin.proceed === true && begin.incrementEpoch === true && begin.setBusy === true && begin.setAbort === true && begin.skip === false && off(beginBusy)},
        {name: "当前切网任务收尾仅归属匹配时清理共享忙碌标志与中止控制器，旧任务收尾不清理新任务", pass: finCurrent.proceed === true && finCurrent.clearBusy === true && finCurrent.clearAbort === true && finStale.ignore === true && finStale.clearBusy === false && finStale.clearAbort === false && off(finStaleBusy)},
        {name: "停止隧道递增共享切网代次、重置共享忙碌标志并中止共享切网控制器，旧异步结果失效", pass: stop.proceed === true && stop.incrementEpoch === true && stop.clearBusy === true && stop.clearAbort === true && stop.skip === false && stop.ignore === false},
        {name: "共享隧道状态、错误、候选地址列表与当前索引在热更新后延续且可被新 bundle 重置", pass: stop.resetState === true && stop.clearAbort === true && stop.clearBusy === true && finStale.ignore === true && begin.setBusy === true},
        {name: "未知客户端共享阶段与无效共享拒绝全部动作", pass: off(unknown) && off(invalidStop) && off(invalidBegin) && off(p(false, false, "autoswitch-busy")) && off(p(false, true, "autoswitch-finally-current")) && off(p(false, false, "autoswitch-finally-stale"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanAgentClientSharedRuntimeState {
    agentState: "off" | "connecting" | "connected" | "error";
    agentLastError: string;
    agentCandidates: string[];
    agentCandidateIdx: number;
    agentAttempted: number;
    agentAutoSwitchBusy: boolean;
    agentAutoSwitchEpoch: number;
    agentAutoSwitchAbort: AbortController | null;
}
const agentClientSharedFallback: LanAgentClientSharedRuntimeState = {
    agentState: "off", agentLastError: "", agentCandidates: [], agentCandidateIdx: 0, agentAttempted: 0, agentAutoSwitchBusy: false, agentAutoSwitchEpoch: 0, agentAutoSwitchAbort: null,
};
export function sharedLanAgentClientRuntime(): LanAgentClientSharedRuntimeState {
    try {
        const w = window as any;
        const existing = w.__syfeLanAgentClientSharedRuntime;
        const valid = !!(existing && typeof existing === "object"
            && typeof existing.agentState === "string" && typeof existing.agentLastError === "string" && Array.isArray(existing.agentCandidates)
            && typeof existing.agentCandidateIdx === "number" && typeof existing.agentAttempted === "number"
            && typeof existing.agentAutoSwitchBusy === "boolean" && typeof existing.agentAutoSwitchEpoch === "number" && "agentAutoSwitchAbort" in existing);
        const init = lanAgentClientSharedPlan(valid, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanAgentClientSharedRuntimeState;
        if (init.createShared) {
            const created: LanAgentClientSharedRuntimeState = {agentState: "off", agentLastError: "", agentCandidates: [], agentCandidateIdx: 0, agentAttempted: 0, agentAutoSwitchBusy: false, agentAutoSwitchEpoch: 0, agentAutoSwitchAbort: null};
            w.__syfeLanAgentClientSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return agentClientSharedFallback;
}
const agentClientShared = sharedLanAgentClientRuntime();
// 0.6.1066：当前设备隧道归属插件；异步动态导入配置模块并落盘期间，停止/重启/插件重载后旧落盘任务必须作废。
let agentOwnerPlugin: PluginWithConfig | null = null;

/**
 * 0.6.1066：设备隧道配置异步落盘生命周期计划。
 * 生成 deviceId 与记住可用服务端地址都会动态 import 配置模块后异步保存；导入或保存 await 返回后必须确认
 * 插件仍为当前 agent 归属且共享连接代次未变，停止/重启/重载后跳过落盘与错误日志，避免旧插件配置覆盖新实例。
 */
export type LanAgentConfigSavePhase = "schedule-device" | "schedule-remember" | "before-save" | "save-error" | "stop";
export interface LanAgentConfigSavePlan {
    proceed: boolean;
    save: boolean;
    logError: boolean;
    invalidate: boolean;
    clearOwner: boolean;
}
export function lanAgentConfigSavePlan(alive: boolean, phase: LanAgentConfigSavePhase): LanAgentConfigSavePlan {
    const off: LanAgentConfigSavePlan = {proceed: false, save: false, logError: false, invalidate: false, clearOwner: false};
    if (phase === "stop") return {proceed: true, save: false, logError: false, invalidate: true, clearOwner: true};
    if (phase === "schedule-device" || phase === "schedule-remember" || phase === "before-save") {
        return alive ? {proceed: true, save: true, logError: false, invalidate: false, clearOwner: false} : off;
    }
    if (phase === "save-error") {
        return alive ? {proceed: true, save: false, logError: true, invalidate: false, clearOwner: false} : off;
    }
    return off;
}
export function lanAgentConfigSaveLifecycle1066ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const devAlive = lanAgentConfigSavePlan(true, "schedule-device");
    const devDead = lanAgentConfigSavePlan(false, "schedule-device");
    const remAlive = lanAgentConfigSavePlan(true, "schedule-remember");
    const remDead = lanAgentConfigSavePlan(false, "schedule-remember");
    const beforeAlive = lanAgentConfigSavePlan(true, "before-save");
    const beforeDead = lanAgentConfigSavePlan(false, "before-save");
    const errAlive = lanAgentConfigSavePlan(true, "save-error");
    const errDead = lanAgentConfigSavePlan(false, "save-error");
    const stop = lanAgentConfigSavePlan(false, "stop");
    const unknown = lanAgentConfigSavePlan(true, "unknown" as LanAgentConfigSavePhase);
    const checks = [
        {name: "生成设备标识后当前归属插件与连接代次存活允许调度异步落盘", pass: devAlive.proceed === true && devAlive.save === true && devAlive.logError === false && devAlive.invalidate === false && devAlive.clearOwner === false},
        {name: "生成设备标识前已停止或重启则旧任务不调度落盘", pass: devDead.proceed === false && devDead.save === false && devDead.logError === false && devDead.invalidate === false},
        {name: "记住可用地址后当前归属与连接代次存活允许调度落盘", pass: remAlive.proceed === true && remAlive.save === true && remAlive.logError === false},
        {name: "记住地址前已停止或重启则旧任务不调度落盘", pass: remDead.proceed === false && remDead.save === false && remDead.logError === false && remDead.clearOwner === false},
        {name: "动态导入返回执行保存前存活继续落盘，旧任务跳过保存", pass: beforeAlive.proceed === true && beforeAlive.save === true && beforeAlive.logError === false && beforeDead.proceed === false && beforeDead.save === false && beforeDead.logError === false},
        {name: "保存失败仅当前归属与连接代次存活记录错误日志，旧任务静默", pass: errAlive.proceed === true && errAlive.logError === true && errAlive.save === false && errDead.proceed === false && errDead.logError === false && errDead.save === false && errDead.clearOwner === false},
        {name: "停止设备隧道递增连接代次并清空归属插件，不触发保存或错误日志", pass: stop.proceed === true && stop.invalidate === true && stop.clearOwner === true && stop.save === false && stop.logError === false},
        {name: "未知阶段全部拒绝且不调度保存、不记错误、不作废代次或归属", pass: unknown.proceed === false && unknown.save === false && unknown.logError === false && unknown.invalidate === false && unknown.clearOwner === false}
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

// ===== 入站同步活跃态(仅内存) =====
// 移动端作为 agent 共享根时,文件由对端 server 经隧道直接写入,不跑本地同步任务,
// 因此本地任务运行态/预览结果不会变化;这里记录入站写/删操作,让侧栏能显示「同步中」。
export interface LanAgentIncomingActivity {
    taskId: string;
    startedAt: number;
    updatedAt: number;
    rel: string;
    files: number;
    /** 对端同步引擎报告的原始进度文本(如「同步中 123/456：路径」「拉取 路径 76%」); */
    progress?: string;
    /** 对端同步引擎报告的总条目数与当前处理到第几条(1-based);旧版对端不传时缺省 */
    current?: number;
    total?: number;
}

export interface LanAgentRemoteFinal {
    taskId: string;
    /** 对端同步任务完成时间 */
    at: number;
    phase: "done" | "error" | "cancelled";
    error?: string;
    preview?: boolean;
    summary?: {
        pushed?: number;
        pulled?: number;
        deletedRemote?: number;
        deletedLocal?: number;
        ignoredRemoteDeletes?: number;
        conflicts?: number;
        conflictCopies?: number;
        skipped?: number;
        verifyFailed?: number;
        failedItems?: number;
        incomplete?: boolean;
        partial?: boolean;
        /** 文件夹摘要统计（参考 Syncthing FolderSummary；旧版对端可能不传） */
        stats?: LanSyncSummaryStats;
    };
}

const AGENT_INCOMING_IDLE_MS = 120_000;
/**
 * 0.6.1153：设备隧道入站同步活跃态与对端完成态共享运行时计划。插件热更新/一键局域网更新后复用旧 bundle 的
 * 入站活跃表、对端完成表与连接归属令牌；新连接须先登记共享归属，只有当前归属连接清理才清空入站活跃表并递增代次、
 * 释放归属，旧连接延迟清理直接忽略，避免旧连接收尾清掉新 bundle 正在显示的同步中状态；入站操作/进度/完成只写共享表，
 * 完成态写入共享表与本地存储，命中相同完成摘要不重复持久化与通知，过期读取/剪枝只删除过期活跃项。
 */
export type LanAgentIncomingSharedPhase =
    | "init-existing" | "init-new"
    | "activity-start" | "activity-touch" | "activity-finish-start" | "activity-finish-touch"
    | "progress-start" | "progress-touch"
    | "clear-root-hit" | "clear-root-miss"
    | "clear-all-current" | "clear-all-stale"
    | "owner-claim" | "owner-release-current" | "owner-release-stale"
    | "final-new" | "final-duplicate"
    | "get-fresh" | "get-stale" | "get-missing"
    | "prune-stale" | "prune-fresh";
export interface LanAgentIncomingSharedPlan {
    reuseShared: boolean;
    createShared: boolean;
    writeEntry: boolean;
    clearEntries: boolean;
    deleteEntry: boolean;
    notify: boolean;
    incrementFiles: boolean;
    persistFinal: boolean;
    setOwner: boolean;
    clearOwner: boolean;
    bumpEpoch: boolean;
    returnEntry: boolean;
    ignore: boolean;
}
export function lanAgentIncomingSharedPlan(sharedValid: boolean, phase: LanAgentIncomingSharedPhase): LanAgentIncomingSharedPlan {
    const off: LanAgentIncomingSharedPlan = {reuseShared: false, createShared: false, writeEntry: false, clearEntries: false, deleteEntry: false, notify: false, incrementFiles: false, persistFinal: false, setOwner: false, clearOwner: false, bumpEpoch: false, returnEntry: false, ignore: false};
    if (phase === "init-existing") return sharedValid ? {...off, reuseShared: true} : {...off, ignore: true};
    if (phase === "init-new") return !sharedValid ? {...off, createShared: true} : {...off, ignore: true};
    if (!sharedValid) return {...off, ignore: true};
    switch (phase) {
        case "activity-start":
        case "progress-start":
            return {...off, writeEntry: true, notify: true};
        case "activity-touch":
        case "progress-touch":
            return {...off, writeEntry: true};
        case "activity-finish-start":
            return {...off, writeEntry: true, incrementFiles: true, notify: true};
        case "activity-finish-touch":
            return {...off, writeEntry: true, incrementFiles: true};
        case "clear-root-hit":
            return {...off, deleteEntry: true, notify: true};
        case "clear-root-miss":
        case "clear-all-stale":
        case "owner-release-stale":
        case "final-duplicate":
        case "get-missing":
        case "prune-fresh":
            return {...off, ignore: true};
        case "clear-all-current":
            return {...off, clearEntries: true, clearOwner: true, bumpEpoch: true, notify: true};
        case "owner-claim":
            return {...off, setOwner: true};
        case "owner-release-current":
            return {...off, clearOwner: true, bumpEpoch: true};
        case "final-new":
            return {...off, persistFinal: true};
        case "get-fresh":
            return {...off, returnEntry: true};
        case "get-stale":
            return {...off, deleteEntry: true, ignore: true};
        case "prune-stale":
            return {...off, deleteEntry: true};
        default:
            return {...off, ignore: true};
    }
}

/** 测试用：0.6.1153 入站同步活跃态与对端完成态共享运行时及连接归属清理门控（8 项）。 */
export function lanAgentIncomingShared1153ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanAgentIncomingSharedPlan;
    const off = (x: LanAgentIncomingSharedPlan): boolean => x.reuseShared === false && x.createShared === false && x.writeEntry === false && x.clearEntries === false && x.deleteEntry === false && x.notify === false && x.incrementFiles === false && x.persistFinal === false && x.setOwner === false && x.clearOwner === false && x.bumpEpoch === false && x.returnEntry === false;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const aStart = p(true, "activity-start");
    const aTouch = p(true, "activity-touch");
    const aFinishStart = p(true, "activity-finish-start");
    const aFinishTouch = p(true, "activity-finish-touch");
    const pStart = p(true, "progress-start");
    const pTouch = p(true, "progress-touch");
    const cRootHit = p(true, "clear-root-hit");
    const cRootMiss = p(true, "clear-root-miss");
    const cAllCur = p(true, "clear-all-current");
    const cAllStale = p(true, "clear-all-stale");
    const ownerClaim = p(true, "owner-claim");
    const ownerRelCur = p(true, "owner-release-current");
    const ownerRelStale = p(true, "owner-release-stale");
    const finalNew = p(true, "final-new");
    const finalDup = p(true, "final-duplicate");
    const getFresh = p(true, "get-fresh");
    const getStale = p(true, "get-stale");
    const getMissing = p(true, "get-missing");
    const pruneStale = p(true, "prune-stale");
    const pruneFresh = p(true, "prune-fresh");
    const unknown = p(true, "unknown" as LanAgentIncomingSharedPhase);
    const invalid = p(false, "activity-start");
    const checks = [
        {name: "初始化发现已有有效入站活跃/完成态共享运行时直接复用，缺失共享时拒绝复用；无有效共享时创建新表，已有共享拒绝重复创建", pass: initOld.reuseShared === true && initOld.createShared === false && initOldMissing.ignore === true && off(initOldMissing) && initNew.createShared === true && initNew.reuseShared === false && initNewExisting.ignore === true && off(initNewExisting)},
        {name: "入站操作首次开始写入共享活跃表并通知界面，后续操作仅更新共享表不重复通知；无效共享全部拒绝", pass: aStart.writeEntry === true && aStart.notify === true && aTouch.writeEntry === true && aTouch.notify === false && aStart.incrementFiles === false && invalid.ignore === true && off(invalid)},
        {name: "入站文件类操作成功完成时写入共享表并递增文件数，首次完成同时通知界面且后续仅更新文件数不重复通知", pass: aFinishStart.writeEntry === true && aFinishStart.incrementFiles === true && aFinishStart.notify === true && aFinishTouch.writeEntry === true && aFinishTouch.incrementFiles === true && aFinishTouch.notify === false},
        {name: "入站同步进度首次到达写入共享活跃表并通知界面，后续进度仅更新进度字段不重复通知", pass: pStart.writeEntry === true && pStart.notify === true && pStart.incrementFiles === false && pTouch.writeEntry === true && pTouch.notify === false && off({...pTouch, writeEntry: false})},
        {name: "按任务清理入站活跃态命中共享表项才删除并通知界面，未命中直接忽略", pass: cRootHit.deleteEntry === true && cRootHit.notify === true && cRootHit.clearEntries === false && cRootMiss.ignore === true && off(cRootMiss)},
        {name: "当前连接归属清理清空共享入站活跃表、释放归属、递增共享活跃代次并通知界面，旧连接清理直接忽略不清理新连接状态", pass: cAllCur.clearEntries === true && cAllCur.clearOwner === true && cAllCur.bumpEpoch === true && cAllCur.notify === true && cAllCur.deleteEntry === false && cAllStale.ignore === true && off(cAllStale)},
        {name: "新连接登记共享归属令牌，仅当前归属释放时清除归属并递增共享活跃代次，旧连接释放或无效共享直接忽略", pass: ownerClaim.setOwner === true && ownerClaim.clearOwner === false && ownerRelCur.clearOwner === true && ownerRelCur.bumpEpoch === true && ownerRelCur.clearEntries === false && ownerRelStale.ignore === true && off(ownerRelStale) && p(false, "owner-release-current").ignore === true},
        {name: "对端完成摘要首次写入共享完成表并持久化，相同摘要直接忽略；读取有效项返回、过期项删除并忽略、缺失项忽略，过期剪枝只删除过期项", pass: finalNew.persistFinal === true && finalDup.ignore === true && off(finalDup) && getFresh.returnEntry === true && getStale.deleteEntry === true && getStale.returnEntry === false && getStale.ignore === true && getMissing.ignore === true && pruneStale.deleteEntry === true && pruneFresh.ignore === true && unknown.ignore === true && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

export interface LanAgentIncomingSharedRuntimeState {
    incoming: Map<string, LanAgentIncomingActivity>;
    remoteFinal: Map<string, LanAgentRemoteFinal>;
    activityEpoch: number;
    activityOwner: object | null;
}
const agentIncomingSharedFallback: LanAgentIncomingSharedRuntimeState = {
    incoming: new Map(), remoteFinal: new Map(), activityEpoch: 0, activityOwner: null,
};
export function sharedLanAgentIncomingRuntime(): LanAgentIncomingSharedRuntimeState {
    try {
        const w = window as any;
        const existing = w.__syfeLanAgentIncomingSharedRuntime;
        const valid = !!(existing && typeof existing === "object"
            && existing.incoming instanceof Map && existing.remoteFinal instanceof Map
            && typeof existing.activityEpoch === "number" && "activityOwner" in existing);
        const init = lanAgentIncomingSharedPlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanAgentIncomingSharedRuntimeState;
        if (init.createShared) {
            const created: LanAgentIncomingSharedRuntimeState = {incoming: new Map(), remoteFinal: new Map(), activityEpoch: 0, activityOwner: null};
            w.__syfeLanAgentIncomingSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return agentIncomingSharedFallback;
}
const agentIncomingShared = sharedLanAgentIncomingRuntime();

/** 对端(桌面端)最近一次同步的完成态;用于同步结束后显示「同步完成·推送/拉取…」而不是旧的预览结果。 */
export function getLanAgentRemoteFinal(taskId: string): LanAgentRemoteFinal | undefined {
    const id = String(taskId || "");
    if (!id) return undefined;
    const cached = agentIncomingShared.remoteFinal.get(id);
    if (cached) {
        const freshPlan = lanAgentIncomingSharedPlan(true, "get-fresh");
        return freshPlan.returnEntry ? cached : undefined;
    }
    // 手机应用重启后内存 Map 会清空:从 localStorage 兜底恢复最近一次对端完成摘要,
    // 但调用方仍会用本地预览时间做新旧比较,不会盖掉用户之后自己新跑的预览。
    try {
        const raw = localStorage.getItem(`syfe-lan-agent-final:${id}`);
        if (!raw) {
            const missPlan = lanAgentIncomingSharedPlan(true, "get-missing");
            if (missPlan.ignore) return undefined;
            return undefined;
        }
        const parsed = JSON.parse(raw) as LanAgentRemoteFinal;
        if (!parsed || !Number(parsed.at)) return undefined;
        agentIncomingShared.remoteFinal.set(id, parsed);
        return parsed;
    } catch {
        return undefined;
    }
}

function noteAgentRemoteFinal(rootId: string, msg: any): void {
    const taskId = agentTaskIdFromRoot(rootId);
    const result = msg?.result;
    if (!taskId || !result || typeof result !== "object") return;
    const phase: LanAgentRemoteFinal["phase"] = result.phase === "error"
        ? "error"
        : result.phase === "cancelled"
            ? "cancelled"
            : "done";
    const next: LanAgentRemoteFinal = {
        taskId,
        at: Number(result.finishedAt) || Date.now(),
        phase,
        error: String(result.error || ""),
        preview: result.preview === true,
        summary: result.summary && typeof result.summary === "object" ? result.summary : undefined,
    };
    const prev = agentIncomingShared.remoteFinal.get(taskId);
    const duplicate = !!(prev && prev.at === next.at && prev.phase === next.phase && prev.error === next.error
        && prev.preview === next.preview
        && JSON.stringify(prev.summary || {}) === JSON.stringify(next.summary || {}));
    const finalPlan = lanAgentIncomingSharedPlan(true, duplicate ? "final-duplicate" : "final-new");
    if (finalPlan.ignore || !finalPlan.persistFinal) return;
    agentIncomingShared.remoteFinal.set(taskId, next);
    try { localStorage.setItem(`syfe-lan-agent-final:${taskId}`, JSON.stringify(next)); } catch { /* 忽略 */ }
    notifyLanSyncUiState();
}

function notifyLanSyncUiState(): void {
    try {
        if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
            window.dispatchEvent(new CustomEvent("syfe-lan-sync-state"));
        }
    } catch { /* 忽略 */ }
}

function agentTaskIdFromRoot(rootId: string): string {
    return String(rootId || "").replace(/^agent:[^:]*:/, "");
}

function pruneAgentIncomingActivity(now: number): void {
    for (const [id, a] of agentIncomingShared.incoming) {
        const prunePlan = lanAgentIncomingSharedPlan(true, now - a.updatedAt > AGENT_INCOMING_IDLE_MS ? "prune-stale" : "prune-fresh");
        if (prunePlan.deleteEntry) agentIncomingShared.incoming.delete(id);
    }
}

function noteAgentIncomingOp(op: string, rootId: string, args: any, done: boolean, ok: boolean): void {
    if (op !== "write" && op !== "writeBegin" && op !== "writeBlock" && op !== "writeFinish" && op !== "delete" && op !== "rename") return;
    const taskId = agentTaskIdFromRoot(rootId);
    if (!taskId) return;
    const now = Date.now();
    pruneAgentIncomingActivity(now);
    const prev = agentIncomingShared.incoming.get(taskId);
    const active = prev && now - prev.updatedAt <= AGENT_INCOMING_IDLE_MS ? prev : undefined;
    const next: LanAgentIncomingActivity = active
        ? {...active, updatedAt: now}
        : {taskId, startedAt: now, updatedAt: now, rel: "", files: 0};
    const rel = String(args?.rel || args?.to || "");
    if (rel) next.rel = rel;
    const countable = done && ok && (op === "write" || op === "writeFinish" || op === "delete" || op === "rename");
    const opPhase: LanAgentIncomingSharedPhase = !active
        ? (countable ? "activity-finish-start" : "activity-start")
        : (countable ? "activity-finish-touch" : "activity-touch");
    const opPlan = lanAgentIncomingSharedPlan(true, opPhase);
    if (!opPlan.writeEntry) return;
    if (opPlan.incrementFiles) next.files = (active?.files || 0) + 1;
    agentIncomingShared.incoming.set(taskId, next);
    if (opPlan.notify) notifyLanSyncUiState();
}

/** 读取指定任务当前的入站同步活跃态;超过空闲窗口自动视为结束。 */
export function getLanAgentIncomingActivity(taskId: string, now = Date.now()): LanAgentIncomingActivity | undefined {
    const key = String(taskId || "");
    const a = agentIncomingShared.incoming.get(key);
    if (!a) return undefined;
    const getPlan = lanAgentIncomingSharedPlan(true, now - a.updatedAt > AGENT_INCOMING_IDLE_MS ? "get-stale" : "get-fresh");
    if (getPlan.deleteEntry) agentIncomingShared.incoming.delete(key);
    return getPlan.returnEntry ? a : undefined;
}

function clearAgentIncomingActivityForRoot(rootId: string): void {
    const taskId = agentTaskIdFromRoot(rootId);
    if (!taskId) return;
    const has = agentIncomingShared.incoming.has(taskId);
    const rootPlan = lanAgentIncomingSharedPlan(true, has ? "clear-root-hit" : "clear-root-miss");
    if (!rootPlan.deleteEntry) return;
    agentIncomingShared.incoming.delete(taskId);
    if (rootPlan.notify) notifyLanSyncUiState();
}

function noteAgentIncomingProgress(rootId: string, msg: any): void {
    const taskId = agentTaskIdFromRoot(rootId);
    const progressText = String(msg?.progress || "").trim();
    const total = Math.max(0, Math.floor(Number(msg?.total) || 0));
    const current = Math.max(0, Math.floor(Number(msg?.current) || 0));
    if (!taskId || (!progressText && (total <= 0 || current <= 0))) return;
    const now = Date.now();
    pruneAgentIncomingActivity(now);
    const prev = agentIncomingShared.incoming.get(taskId);
    const active = prev && now - prev.updatedAt <= AGENT_INCOMING_IDLE_MS ? prev : undefined;
    const next: LanAgentIncomingActivity = active
        ? {...active, updatedAt: now}
        : {taskId, startedAt: now, updatedAt: now, rel: "", files: 0};
    if (progressText) next.progress = progressText;
    if (total > 0 && current > 0) {
        next.current = Math.min(current, total);
        next.total = total;
        const rel = String(msg?.rel || "");
        if (rel) next.rel = rel;
    }
    const progressPlan = lanAgentIncomingSharedPlan(true, active ? "progress-touch" : "progress-start");
    if (!progressPlan.writeEntry) return;
    agentIncomingShared.incoming.set(taskId, next);
    if (progressPlan.notify) notifyLanSyncUiState();
}

function clearAgentIncomingActivity(ownerToken: object): void {
    const current = agentIncomingShared.activityOwner === ownerToken;
    const clearPlan = lanAgentIncomingSharedPlan(true, current ? "clear-all-current" : "clear-all-stale");
    if (clearPlan.ignore || !clearPlan.clearEntries) return;
    const hadEntries = agentIncomingShared.incoming.size > 0;
    agentIncomingShared.incoming.clear();
    if (clearPlan.clearOwner) agentIncomingShared.activityOwner = null;
    if (clearPlan.bumpEpoch) agentIncomingShared.activityEpoch++;
    if (hadEntries && clearPlan.notify) notifyLanSyncUiState();
}

/** server → agent:把同步引擎的「x/y」进度经隧道推给共享根所在设备。 */
export function sendAgentProgress(rootId: string, p: {current?: number; total?: number; rel?: string; progress?: string; final?: boolean; result?: any}): void {
    const agent = findAgentForRoot(rootId);
    if (!agent || !agent.conn.alive) return;
    try {
        agent.conn.sendText(JSON.stringify({type: "progress", rootId, ...p}));
    } catch {
        // 进度推送失败不影响同步本身
    }
}

/** 0.6.1045：代理自动切换扫描的代际/取消生命周期计划。开始与扫描返回需连接代次、自动切换代次均匹配且未取消才继续；收尾仅当前代释放忙碌标记，旧代收尾不干扰新代扫描。 */
export type LanAgentAutoSwitchPhase = "start" | "after-scan" | "error" | "finally";
export interface LanAgentAutoSwitchPlan {
    proceed: boolean;
    applyResult: boolean;
    resetBusy: boolean;
}
export function lanAgentAutoSwitchLifecyclePlan(currentGen: boolean, currentEpoch: boolean, aborted: boolean, phase: LanAgentAutoSwitchPhase): LanAgentAutoSwitchPlan {
    const off: LanAgentAutoSwitchPlan = {proceed: false, applyResult: false, resetBusy: false};
    const known: LanAgentAutoSwitchPhase[] = ["start", "after-scan", "error", "finally"];
    if (!known.includes(phase)) return off;
    const live = currentGen === true && currentEpoch === true && aborted !== true;
    if (phase === "finally") return {proceed: true, applyResult: false, resetBusy: live};
    if (!live) return off;
    if (phase === "after-scan") return {proceed: true, applyResult: true, resetBusy: false};
    return {proceed: true, applyResult: false, resetBusy: false};
}

/** 测试用：0.6.1045 代理自动切换扫描在停止/重启/取消后的代际门控与收尾（8 项）。 */
export function lanAgentAutoSwitchLifecycle1045ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanAgentAutoSwitchLifecyclePlan(true, true, false, "start");
    const startOldGen = lanAgentAutoSwitchLifecyclePlan(false, true, false, "start");
    const startOldEpoch = lanAgentAutoSwitchLifecyclePlan(true, false, false, "start");
    const afterLive = lanAgentAutoSwitchLifecyclePlan(true, true, false, "after-scan");
    const afterOldGen = lanAgentAutoSwitchLifecyclePlan(false, true, false, "after-scan");
    const afterOldEpoch = lanAgentAutoSwitchLifecyclePlan(true, false, false, "after-scan");
    const afterAborted = lanAgentAutoSwitchLifecyclePlan(true, true, true, "after-scan");
    const errOld = lanAgentAutoSwitchLifecyclePlan(false, true, false, "error");
    const errLive = lanAgentAutoSwitchLifecyclePlan(true, true, false, "error");
    const finLive = lanAgentAutoSwitchLifecyclePlan(true, true, false, "finally");
    const finOldGen = lanAgentAutoSwitchLifecyclePlan(false, true, false, "finally");
    const finOldEpoch = lanAgentAutoSwitchLifecyclePlan(true, false, false, "finally");
    const finAborted = lanAgentAutoSwitchLifecyclePlan(true, true, true, "finally");
    const unknownLive = lanAgentAutoSwitchLifecyclePlan(true, true, false, "unknown" as LanAgentAutoSwitchPhase);
    const off = (p: LanAgentAutoSwitchPlan): boolean => p.proceed === false && p.applyResult === false && p.resetBusy === false;
    const checks = [
        {name: "代理自动切换当前代未取消时允许开始扫描", pass: startLive.proceed === true && startLive.applyResult === false && startLive.resetBusy === false},
        {name: "代理自动切换停止或重启后旧代次不允许开始扫描", pass: off(startOldGen) && off(startOldEpoch)},
        {name: "代理自动切换旧代扫描返回不应用地址不触发重连", pass: off(afterOldGen) && off(afterOldEpoch)},
        {name: "代理自动切换新代扫描返回允许应用地址并触发重连", pass: afterLive.proceed === true && afterLive.applyResult === true && afterLive.resetBusy === false},
        {name: "代理自动切换扫描已取消返回不应用结果", pass: off(afterAborted)},
        {name: "代理自动切换错误阶段旧代不继续处理当前代仅结束处理", pass: off(errOld) && errLive.proceed === true && errLive.applyResult === false && errLive.resetBusy === false},
        {name: "代理自动切换收尾仅当前代释放忙碌标记旧代不干扰新代扫描", pass: finLive.resetBusy === true && finLive.proceed === true && finOldGen.resetBusy === false && finOldEpoch.resetBusy === false && finAborted.resetBusy === false},
        {name: "代理自动切换未知阶段一律拒绝且当前代收尾正常释放", pass: off(unknownLive) && finLive.applyResult === false && finLive.resetBusy === true},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1048：代理收到服务端请求后的异步回复生命周期计划。请求执行期间若连接已停止/重启/重连或套接字关闭，完成或失败返回后不再写本机活动状态、也不向旧套接字发送响应。 */
export type LanAgentRequestReplyPhase = "start" | "response-ok" | "response-error";
export interface LanAgentRequestReplyPlan {
    proceed: boolean;
    finalizeActivity: boolean;
    send: boolean;
}
export function lanAgentRequestReplyLifecyclePlan(currentGen: boolean, sameSocket: boolean, open: boolean, phase: LanAgentRequestReplyPhase): LanAgentRequestReplyPlan {
    const off: LanAgentRequestReplyPlan = {proceed: false, finalizeActivity: false, send: false};
    const known: LanAgentRequestReplyPhase[] = ["start", "response-ok", "response-error"];
    if (!known.includes(phase)) return off;
    const live = currentGen === true && sameSocket === true && open === true;
    if (!live) return off;
    if (phase === "start") return {proceed: true, finalizeActivity: false, send: false};
    return {proceed: true, finalizeActivity: true, send: true};
}

/** 测试用：0.6.1048 代理请求异步回复在停止/重启/重连后的代际与套接字门控（8 项）。 */
export function lanAgentRequestReplyLifecycle1048ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanAgentRequestReplyLifecyclePlan(true, true, true, "start");
    const okLive = lanAgentRequestReplyLifecyclePlan(true, true, true, "response-ok");
    const errLive = lanAgentRequestReplyLifecyclePlan(true, true, true, "response-error");
    const okOldGen = lanAgentRequestReplyLifecyclePlan(false, true, true, "response-ok");
    const okOtherSocket = lanAgentRequestReplyLifecyclePlan(true, false, true, "response-ok");
    const okClosed = lanAgentRequestReplyLifecyclePlan(true, true, false, "response-ok");
    const errOldGen = lanAgentRequestReplyLifecyclePlan(false, true, true, "response-error");
    const errOtherSocket = lanAgentRequestReplyLifecyclePlan(true, false, true, "response-error");
    const errClosed = lanAgentRequestReplyLifecyclePlan(true, true, false, "response-error");
    const startOldGen = lanAgentRequestReplyLifecyclePlan(false, true, true, "start");
    const startOtherSocket = lanAgentRequestReplyLifecyclePlan(true, false, true, "start");
    const startClosed = lanAgentRequestReplyLifecyclePlan(true, true, false, "start");
    const unknownLive = lanAgentRequestReplyLifecyclePlan(true, true, true, "unknown" as LanAgentRequestReplyPhase);
    const off = (p: LanAgentRequestReplyPlan): boolean => p.proceed === false && p.finalizeActivity === false && p.send === false;
    const checks = [
        {name: "代理请求执行前当前连接与套接字均有效时允许开始", pass: startLive.proceed === true && startLive.finalizeActivity === false && startLive.send === false},
        {name: "代理请求成功返回且连接未变时允许完成活动状态并发送响应", pass: okLive.proceed === true && okLive.finalizeActivity === true && okLive.send === true},
        {name: "代理请求失败返回且连接未变时允许记录失败活动状态并发送错误响应", pass: errLive.proceed === true && errLive.finalizeActivity === true && errLive.send === true},
        {name: "代理停止重启或旧代次请求返回后不写活动状态不发送响应", pass: off(okOldGen) && off(errOldGen) && off(startOldGen)},
        {name: "同一代次重连换新套接字后旧套接字请求返回不写活动状态不发送响应", pass: off(okOtherSocket) && off(errOtherSocket) && off(startOtherSocket)},
        {name: "套接字已关闭时请求成功或失败返回均不写活动状态不发送响应", pass: off(okClosed) && off(errClosed) && off(startClosed)},
        {name: "代理请求开始阶段连接变化时拒绝继续执行且在途结果一律静默", pass: off(startOldGen) && off(startOtherSocket) && off(startClosed) && off(okOldGen) && off(okClosed)},
        {name: "代理请求回复未知阶段一律拒绝且不因存活条件通过而放行", pass: off(unknownLive)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

// 候选地址全部失败后,在后台按当前网段扫同一令牌的服务端;切网/DHCP 换 IP 时能自己找回来。
function tryAgentAutoSwitch(plugin: PluginWithConfig, cfg: LanSyncAgentConfig): void {
    if (!cfg.token || agentClientShared.agentCandidates.length === 0) return;
    if (lanAgentClientSharedPlan(true, agentClientShared.agentAutoSwitchBusy, "autoswitch-busy").skip) return;
    const C = sharedAgentConn();
    const gen = C.gen;
    const ctrl = new AbortController();
    const beginPlan = lanAgentClientSharedPlan(true, false, "autoswitch-begin");
    if (!beginPlan.proceed || !beginPlan.setBusy) return;
    if (beginPlan.incrementEpoch) agentClientShared.agentAutoSwitchEpoch++;
    if (beginPlan.setBusy) agentClientShared.agentAutoSwitchBusy = true;
    if (beginPlan.setAbort) agentClientShared.agentAutoSwitchAbort = ctrl;
    const epoch = agentClientShared.agentAutoSwitchEpoch;
    const currentPlan = (phase: LanAgentAutoSwitchPhase): LanAgentAutoSwitchPlan =>
        lanAgentAutoSwitchLifecyclePlan(C.gen === gen, agentClientShared.agentAutoSwitchEpoch === epoch, ctrl.signal.aborted, phase);
    if (!currentPlan("start").proceed) {
        const startFailPlan = lanAgentClientSharedPlan(true, agentClientShared.agentAutoSwitchAbort === ctrl, "autoswitch-finally-current");
        if (startFailPlan.proceed && startFailPlan.clearBusy) agentClientShared.agentAutoSwitchBusy = false;
        if (startFailPlan.proceed && startFailPlan.clearAbort && agentClientShared.agentAutoSwitchAbort === ctrl) agentClientShared.agentAutoSwitchAbort = null;
        return;
    }
    const urls = agentClientShared.agentCandidates.slice();
    void autoSwitchLanSyncAgent(plugin, urls, cfg.token, ctrl.signal).then((res) => {
        const plan = currentPlan("after-scan");
        if (!plan.proceed || !plan.applyResult) return;
        if (!res) return;
        if (!agentConfigNow(plugin).enabled) return;
        // 扫描期间可能已经连上或已被用户停用
        if (agentClientShared.agentState === "connected" || agentClientShared.agentState === "off") return;
        const old = agentClientShared.agentCandidates[agentClientShared.agentCandidateIdx] || agentClientShared.agentCandidates[0] || "";
        rememberAgentAddress(plugin, res.url);
        const clearReconnectPlan = lanAgentConnHandleSharedPlan(true, C.reconnectTimer ? "reconnect-clear-current" : "reconnect-clear-stale");
        if (clearReconnectPlan.proceed && clearReconnectPlan.clearReconnect && C.reconnectTimer) {
            clearTimeout(C.reconnectTimer);
            C.reconnectTimer = null;
        }
        recordLanSyncEvent({
            source: "agent",
            kind: "ws",
            message: `旧地址不可达，已自动切换到 ${res.ip}:${res.port} 并重连`,
            detail: {旧地址: old, 新地址: res.url, 服务端: res.device},
        });
        agentConnect(plugin, true);
    }).catch(() => {
        // 自动切网失败不打断原有重连节奏；仅当前代进入错误收尾，不应用地址
        currentPlan("error");
    }).finally(() => {
        const fin = currentPlan("finally");
        const ownedAfter = agentClientShared.agentAutoSwitchAbort === ctrl;
        const finShared = lanAgentClientSharedPlan(true, ownedAfter, ownedAfter ? "autoswitch-finally-current" : "autoswitch-finally-stale");
        if (fin.resetBusy && finShared.proceed && finShared.clearBusy) {
            agentClientShared.agentAutoSwitchBusy = false;
            if (finShared.clearAbort && agentClientShared.agentAutoSwitchAbort === ctrl) agentClientShared.agentAutoSwitchAbort = null;
        }
    });
}

export function lanSyncAgentStatus(): {state: string; error: string} {
    return {state: agentClientShared.agentState, error: agentClientShared.agentLastError};
}

/** 自动连接:当前未连上时立刻在后台搜索同令牌服务端,不等本轮重连失败。 */
export function kickLanSyncAgentAutoSwitch(plugin: PluginWithConfig): void {
    const cfg = agentConfigNow(plugin);
    if (!cfg.enabled || agentClientShared.agentState === "connected") return;
    if (agentClientShared.agentCandidates.length === 0) agentClientShared.agentCandidates = agentCandidateUrls(plugin);
    if (agentClientShared.agentCandidates.length === 0) return;
    tryAgentAutoSwitch(plugin, cfg);
}

/** 立即主动查询一次对端同步进度/完成态(供连接建立、手机面板定时刷新时调用)。
 *  不依赖手机端 setInterval 是否在后台被节流:只要面板在渲染就顺带刷新一次。 */
export function requestLanSyncAgentProgressRefresh(): void {
    if (agentClientShared.agentState !== "connected" || !runtime) return;
    const sock = sharedAgentConn().ws;
    if (!sock || sock.readyState !== 1) return;
    for (const r of runtime.getRoots()) {
        try { sock.send(JSON.stringify({type: "progressQuery", rootId: r.id})); } catch { /* 忽略 */ }
    }
}

function agentServerWsUrl(serverUrl: string): string {
    const base = (serverUrl || "").trim().replace(/\/+$/, "");
    if (!base) return "";
    const ws = /^https:\/\//i.test(base) ? "wss://" + base.slice(8) : "ws://" + base.replace(/^http:\/\//i, "");
    return ws + "/api/lan-sync/agent";
}

function agentConfigNow(plugin: PluginWithConfig): LanSyncAgentConfig {
    return effectiveAgentConfig(plugin.config, parseLanLinks(plugin.config?.lanLinks));
}

function normalizeBaseUrl(url: string): string {
    return String(url || "").trim().replace(/\/+$/, "");
}

/**
 * 接入地址候选:当前接入链路 → 同配对/同令牌的对端 server 链路 → 旧配置地址。
 * 移动端与桌面端经云同步共用配置时,桌面端会把 server 链路刷新成最新局域网 IP;
 * 手机端存的旧地址(例如上次热点/USB 的地址或端口)连不上时自动切到下一条候选。
 */
function agentCandidateUrls(plugin: PluginWithConfig): string[] {
    const cfg = agentConfigNow(plugin);
    const store = parseLanLinks(plugin.config?.lanLinks);
    const active = localAgentLink(store);
    const out: string[] = [];
    const add = (raw: any): void => {
        const v = normalizeBaseUrl(String(raw || ""));
        if (v && !out.includes(v)) out.push(v);
    };
    add(active?.url);
    const token = String(active?.token || cfg.token || "");
    const pairId = String(active?.pairId || "");
    for (const l of store.links) {
        if (l.role !== "server" || !l.url) continue;
        const sameGroup = (!!pairId && l.pairId === pairId) || (!!token && l.token === token);
        if (sameGroup) add(l.url);
    }
    add(cfg.serverUrl);
    // 旧字段 lanSyncAgent 里可能保留了最近一次连通的地址(例如手机刚换热点、链路表还没同步过来),
    // 令牌一致时也作为候选,避免明明能连上却只试旧链路地址再慢慢扫网段。
    const legacy = parseAgentConfig(plugin.config?.lanSyncAgent);
    if (legacy.serverUrl && (!legacy.token || legacy.token === cfg.token || legacy.token === token)) {
        add(legacy.serverUrl);
    }
    return out;
}

function persistAgentConfigAsync(plugin: PluginWithConfig, gen: number, phase: "schedule-device" | "schedule-remember"): void {
    const current = (): boolean => agentOwnerPlugin === plugin && sharedAgentConn().gen === gen;
    const schedulePlan = lanAgentConfigSavePlan(current(), phase);
    if (!schedulePlan.proceed || !schedulePlan.save) return;
    const logSaveError = (e: unknown): void => {
        if (!lanAgentConfigSavePlan(current(), "save-error").logError) return;
        console.warn("[siyuan-virtual-tree] 局域网设备隧道配置保存失败:", String((e as Error)?.message || e).slice(0, 200));
    };
    void import("../utils/config").then(async ({saveConfig}) => {
        if (!lanAgentConfigSavePlan(current(), "before-save").save) return;
        try {
            await saveConfig(plugin, plugin.config);
        } catch (e) {
            logSaveError(e);
        }
    }).catch(logSaveError);
}

/** 自动切到可用地址后记住它,后续重连和局域网任务都直接使用该地址 */
function rememberAgentAddress(plugin: PluginWithConfig, usedUrl: string): void {
    try {
        const normalized = normalizeBaseUrl(usedUrl);
        if (!normalized) return;
        let changed = false;
        const store = parseLanLinks(plugin.config?.lanLinks);
        const active = localAgentLink(store);
        if (active) {
            const now = Date.now();
            const prevOk = Number(active.lastOkAt) || 0;
            if (normalizeBaseUrl(active.url) !== normalized) {
                active.url = normalized;
                active.lastOkAt = now;
                plugin.config.lanLinks = serializeLanLinks(store);
                changed = true;
            } else if (!prevOk || now - prevOk > 60_000) {
                // 同一地址长期有效时也要刷新最近连通时间,接入端才不会被旧的 server 链路地址覆盖
                active.lastOkAt = now;
                plugin.config.lanLinks = serializeLanLinks(store);
                changed = true;
            }
        }
        const legacy = parseAgentConfig(plugin.config?.lanSyncAgent);
        if (normalizeBaseUrl(legacy.serverUrl) !== normalized) {
            plugin.config.lanSyncAgent = serializeAgentConfig({
                ...legacy,
                enabled: legacy.enabled === true || !!active,
                serverUrl: normalized,
                token: legacy.token || active?.token || "",
                device: legacy.device || active?.deviceName || "",
                deviceId: legacy.deviceId || active?.deviceId || "",
            });
            changed = true;
        }
        // 地址切换/云同步覆盖后都同步回写局域网任务,避免任务仍保存 127.0.0.1/旧热点 IP
        try {
            const rawTasks = plugin.config?.lanSyncTasks;
            const parsedTasks = typeof rawTasks === "string" ? JSON.parse(rawTasks || "[]") : rawTasks;
            if (Array.isArray(parsedTasks) && parsedTasks.length
                && applyLanLinkAddressToTasks(plugin.config, parsedTasks, false)) {
                plugin.config.lanSyncTasks = JSON.stringify(parsedTasks);
                changed = true;
            }
        } catch { /* 任务地址回写失败不影响当前连接 */ }
        if (changed) {
            persistAgentConfigAsync(plugin, sharedAgentConn().gen, "schedule-remember");
        }
    } catch {
        // 记住地址失败不影响当前连接
    }
}

function agentConnect(plugin: PluginWithConfig, freshCycle = false): void {
    const C = sharedAgentConn();
    const gen = C.gen;
    const cfg = agentConfigNow(plugin);
    if (!runtime) {
        agentClientShared.agentState = "error";
        agentClientShared.agentLastError = "agent 运行时未初始化";
        return;
    }
    if (freshCycle || agentClientShared.agentCandidates.length === 0) {
        agentClientShared.agentCandidates = agentCandidateUrls(plugin);
        agentClientShared.agentCandidateIdx = 0;
        agentClientShared.agentAttempted = 0;
    }
    if (agentClientShared.agentCandidates.length === 0) {
        agentClientShared.agentState = "error";
        agentClientShared.agentLastError = "未配置服务端地址";
        return;
    }
    if (agentClientShared.agentAttempted >= agentClientShared.agentCandidates.length) {
        agentClientShared.agentState = "error";
        agentClientShared.agentLastError = agentClientShared.agentLastError || "连接失败(检查服务端地址/令牌/防火墙)";
        scheduleReconnect(plugin);
        return;
    }
    if (agentClientShared.agentCandidateIdx >= agentClientShared.agentCandidates.length) agentClientShared.agentCandidateIdx = 0;
    const candidate = agentClientShared.agentCandidates[agentClientShared.agentCandidateIdx];
    const url = agentServerWsUrl(candidate);
    if (!url) {
        agentClientShared.agentCandidateIdx = (agentClientShared.agentCandidateIdx + 1) % agentClientShared.agentCandidates.length;
        agentClientShared.agentAttempted++;
        agentConnect(plugin);
        return;
    }
    agentClientShared.agentAttempted++;
    agentClientShared.agentState = "connecting";
    let ws: WebSocket | null = null;
    let opened = false;
    let failedBeforeOpen = false;
    let connectTimer: any = null;
    const progressToken = {};
    const ownerClaimPlan = lanAgentIncomingSharedPlan(true, "owner-claim");
    if (ownerClaimPlan.setOwner) agentIncomingShared.activityOwner = progressToken;
    const cleanup = (closeSocket: boolean): void => {
        clearAgentIncomingActivity(progressToken);
        stopAgentProgressQuery(progressToken);
        if (C.connectTimer === connectTimer) {
            if (connectTimer) clearTimeout(connectTimer);
            connectTimer = null;
            C.connectTimer = null;
        } else if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = null;
        }
        const wsClearPlan = lanAgentConnHandleSharedPlan(true, C.ws === ws ? "ws-clear-current" : "ws-clear-stale");
        if (wsClearPlan.proceed && wsClearPlan.clearWs) C.ws = null;
        if (ws) {
            const sock = ws;
            ws = null;
            try {
                sock.onopen = null;
                sock.onmessage = null;
                sock.onclose = null;
                sock.onerror = null;
                if (closeSocket) sock.close();
            } catch { /* 忽略 */ }
        }
    };
    const failAndAdvance = (message: string): void => {
        if (failedBeforeOpen || opened) return;
        if (C.gen !== gen) return;
        failedBeforeOpen = true;
        cleanup(true);
        agentClientShared.agentLastError = message;
        agentClientShared.agentCandidateIdx = (agentClientShared.agentCandidateIdx + 1) % agentClientShared.agentCandidates.length;
        if (agentClientShared.agentAttempted < agentClientShared.agentCandidates.length) {
            // 当前地址不可达:立刻尝试下一条候选,不等 5 秒重连间隔
            agentConnect(plugin);
        } else {
            agentClientShared.agentState = "error";
            agentClientShared.agentLastError = message || "连接失败(检查服务端地址/令牌/防火墙)";
            tryAgentAutoSwitch(plugin, cfg);
            scheduleReconnect(plugin);
        }
    };
    try {
        const sock = new WebSocket(url + `?token=${encodeURIComponent(cfg.token)}`);
        ws = sock;
        const wsAssignPlan = lanAgentConnHandleSharedPlan(true, "ws-assign");
        if (wsAssignPlan.proceed && wsAssignPlan.assignWs) C.ws = sock;
        connectTimer = setTimeout(() => {
            failAndAdvance(`连接 ${candidate} 超时,切换地址重试`);
        }, 3500);
        C.connectTimer = connectTimer;
        sock.onopen = () => {
            if (failedBeforeOpen) return;
            if (C.gen !== gen) {
                try { sock.close(); } catch { /* 忽略 */ }
                return;
            }
            opened = true;
            if (C.connectTimer === connectTimer) C.connectTimer = null;
            if (connectTimer) {
                clearTimeout(connectTimer);
                connectTimer = null;
            }
            agentClientShared.agentState = "connected";
            agentClientShared.agentLastError = "";
            rememberAgentAddress(plugin, candidate);
            // 注册:本机全部任务作为共享根,rootId 带 agent: 前缀保证全局唯一
            sock.send(JSON.stringify(buildAgentRegister(plugin)));
            startAgentProgressQuery(progressToken);
        };
        sock.onmessage = (ev) => {
            if (C.gen !== gen) return;
            let msg: any;
            try {
                msg = JSON.parse(String(ev.data));
            } catch {
                return;
            }
            if (msg.type === "synced" && runtime) {
                void runtime.onRemoteSynced?.(String(msg.rootId || ""), Number(msg.ts) || Date.now());
                return;
            }
            if (msg.type === "progress") {
                const rootId = String(msg.rootId || "");
                if (msg.final === true) {
                    clearAgentIncomingActivityForRoot(rootId);
                    noteAgentRemoteFinal(rootId, msg);
                } else noteAgentIncomingProgress(rootId, msg);
                return;
            }
            if (msg.type !== "req" || !runtime) return;
            const reqId = msg.reqId;
            const op = String(msg.op || "");
            const rootId = String(msg.rootId || "");
            void (async () => {
                const replyPlan = (phase: LanAgentRequestReplyPhase): LanAgentRequestReplyPlan =>
                    lanAgentRequestReplyLifecyclePlan(C.gen === gen, C.ws === sock, sock.readyState === 1, phase);
                if (!replyPlan("start").proceed) return;
                noteAgentIncomingOp(op, rootId, msg, false, false);
                try {
                    const result = await runtime!.execOp(op, rootId, msg);
                    const done = replyPlan("response-ok");
                    if (!done.proceed) return;
                    if (done.finalizeActivity) noteAgentIncomingOp(op, rootId, msg, true, true);
                    if (done.send) {
                        try { sock.send(JSON.stringify({type: "res", reqId, ok: true, result})); } catch { /* 连接已关闭，静默丢弃 */ }
                    }
                } catch (e) {
                    const failed = replyPlan("response-error");
                    if (!failed.proceed) return;
                    if (failed.finalizeActivity) noteAgentIncomingOp(op, rootId, msg, true, false);
                    const err: any = e;
                    const fail: any = {type: "res", reqId, ok: false, error: String(err?.message || e)};
                    if (typeof err?.status === "number") fail.status = err.status;
                    if (typeof err?.code === "string" && err.code) fail.code = err.code;
                    if (failed.send) {
                        try { sock.send(JSON.stringify(fail)); } catch { /* 连接已关闭，静默丢弃 */ }
                    }
                }
            })();
        };
        sock.onclose = () => {
            if (C.gen !== gen) return;
            if (failedBeforeOpen) return;
            if (!opened) {
                failAndAdvance(`连接 ${candidate} 失败,切换地址重试`);
                return;
            }
            cleanup(false);
            scheduleReconnect(plugin);
        };
        sock.onerror = () => {
            if (C.gen !== gen) return;
            if (failedBeforeOpen) return;
            if (!opened) {
                failAndAdvance(`连接 ${candidate} 失败(检查服务端地址/令牌/防火墙)`);
                return;
            }
            agentClientShared.agentState = "error";
            agentClientShared.agentLastError = "连接失败(检查服务端地址/令牌/防火墙)";
        };
    } catch (e) {
        if (C.gen !== gen) return;
        const msg = String((e as Error)?.message || e);
        cleanup(true);
        agentClientShared.agentLastError = msg;
        agentClientShared.agentCandidateIdx = (agentClientShared.agentCandidateIdx + 1) % agentClientShared.agentCandidates.length;
        if (agentClientShared.agentAttempted < agentClientShared.agentCandidates.length) agentConnect(plugin);
        else {
            agentClientShared.agentState = "error";
            tryAgentAutoSwitch(plugin, cfg);
            scheduleReconnect(plugin);
        }
    }
}

// 与发现模块共用的本机临时 senderId（用于收藏设备自动接收匹配）。
function agentTempSenderId(): string {
    try {
        let id = localStorage.getItem("syfe-lan-device-id") || "";
        if (!id) {
            id = "dev" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            localStorage.setItem("syfe-lan-device-id", id);
        }
        return id;
    } catch {
        return "dev" + Math.random().toString(36).slice(2, 10);
    }
}

// 组装注册消息:本机任务共享根 + 临时接收能力(移动端通过服务端转发接收)。
function buildAgentRegister(plugin: PluginWithConfig): Record<string, unknown> {
    const cfg = agentConfigNow(plugin);
    const roots = (runtime?.getRoots() || []).map(r => ({
        id: r.id,
        name: (cfg.device || "设备") + " · " + r.name,
    }));
    const tempEnabled = plugin.config?.lanTempReceiveEnabled === true;
    const tempToken = String(plugin.config?.lanTempToken || "").trim();
    const tempPinRequired = !!(String(plugin.config?.lanTempReceivePin || "").trim());
    const isWindows = String((globalThis as any).process?.platform || "") === "win32";
    return {
        type: "register",
        device: cfg.device || "设备",
        deviceId: cfg.deviceId || "",
        caps: ["readRange", "rename", "blocks", ...(isWindows ? ["windows"] : [])],
        roots,
        temp: {
            enabled: tempEnabled && !!tempToken,
            token: tempEnabled ? tempToken : "",
            name: cfg.device || "设备",
            pinRequired: tempPinRequired,
            senderId: agentTempSenderId(),
        },
    };
}

/** 临时接收开关/令牌变化后,在已连接的隧道上即时重发注册,无需等重连。 */
export function refreshLanSyncAgentRegistration(plugin: PluginWithConfig): void {
    const C = sharedAgentConn();
    const sock = C.ws;
    if (!sock || sock.readyState !== 1) return;
    try {
        sock.send(JSON.stringify(buildAgentRegister(plugin)));
    } catch { /* 忽略,重连时会重新注册 */ }
}

/** 规范化隧道断线重连间隔秒（参考 Syncthing ReconnectIntervalS：最小 5 秒、最大 3600 秒；默认保留现有 5 秒）。 */
export function normalizeLanSyncReconnectIntervalSec(raw: unknown): number {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 5;
    return Math.min(3600, Math.max(5, Math.floor(n)));
}

export function resolveLanSyncReconnectIntervalMs(plugin: {config?: any} | null | undefined): number {
    return normalizeLanSyncReconnectIntervalSec(plugin?.config?.lanSyncReconnectIntervalSec) * 1000;
}

function scheduleReconnect(plugin: PluginWithConfig): void {
    const C = sharedAgentConn();
    const armPlan = lanAgentConnHandleSharedPlan(true, C.reconnectTimer ? "reconnect-busy" : "reconnect-arm");
    if (!armPlan.proceed || !armPlan.armReconnect) return;
    if (agentClientShared.agentState === "connected") agentClientShared.agentState = "connecting";
    const gen = C.gen;
    const timer = setTimeout(() => {
        const clearPlan = lanAgentConnHandleSharedPlan(true, C.reconnectTimer === timer ? "reconnect-clear-current" : "reconnect-clear-stale");
        if (!clearPlan.proceed || !clearPlan.clearReconnect) return;
        C.reconnectTimer = null;
        if (C.gen !== gen) return;
        const cfg = agentConfigNow(plugin);
        if (cfg.enabled) agentConnect(plugin, true);
    }, resolveLanSyncReconnectIntervalMs(plugin));
    C.reconnectTimer = timer;
}

// 启动 agent(幂等:已连接先断再连)
export function startLanSyncAgent(plugin: PluginWithConfig): void {
    stopLanSyncAgent();
    const cfg = agentConfigNow(plugin);
    if (!cfg.enabled) return;
    agentOwnerPlugin = plugin;
    const gen = sharedAgentConn().gen;
    if (!cfg.deviceId) {
        cfg.deviceId = "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        plugin.config.lanSyncAgent = serializeAgentConfig(cfg);
        persistAgentConfigAsync(plugin, gen, "schedule-device");
    }
    agentConnect(plugin, true);
}

export function stopLanSyncAgent(): void {
    const C = sharedAgentConn();
    const stopPlan = lanAgentConfigSavePlan(false, "stop");
    const clientStopPlan = lanAgentClientSharedPlan(true, false, "stop");
    if (stopPlan.invalidate) C.gen++;
    if (stopPlan.clearOwner) agentOwnerPlugin = null;
    if (clientStopPlan.proceed && clientStopPlan.incrementEpoch) agentClientShared.agentAutoSwitchEpoch++;
    const autoSwitchAbort = clientStopPlan.proceed && clientStopPlan.clearAbort ? agentClientShared.agentAutoSwitchAbort : null;
    if (clientStopPlan.proceed && clientStopPlan.clearAbort) agentClientShared.agentAutoSwitchAbort = null;
    if (autoSwitchAbort) {
        try { autoSwitchAbort.abort(); } catch { /* 忽略 */ }
    }
    if (clientStopPlan.proceed && clientStopPlan.clearBusy) agentClientShared.agentAutoSwitchBusy = false;
    if (agentIncomingShared.activityOwner) {
        const releasePlan = lanAgentIncomingSharedPlan(true, "owner-release-current");
        if (releasePlan.clearOwner) agentIncomingShared.activityOwner = null;
        if (releasePlan.bumpEpoch) agentIncomingShared.activityEpoch++;
    }
    const handleStopPlan = lanAgentConnHandleSharedPlan(true, "stop");
    if (handleStopPlan.proceed && handleStopPlan.clearReconnect && C.reconnectTimer) {
        clearTimeout(C.reconnectTimer);
        C.reconnectTimer = null;
    }
    stopAgentProgressQuery();
    if (C.connectTimer) {
        clearTimeout(C.connectTimer);
        C.connectTimer = null;
    }
    if (handleStopPlan.proceed && handleStopPlan.clearWs) {
        const sharedWs = C.ws;
        C.ws = null;
        if (sharedWs) {
            try {
                sharedWs.onopen = null;
                sharedWs.onmessage = null;
                sharedWs.onclose = null;
                sharedWs.onerror = null;
                sharedWs.close();
            } catch { /* 忽略 */ }
        }
    }
    if (clientStopPlan.proceed && clientStopPlan.resetState) {
        agentClientShared.agentCandidates = [];
        agentClientShared.agentCandidateIdx = 0;
        agentClientShared.agentAttempted = 0;
        agentClientShared.agentState = "off";
        agentClientShared.agentLastError = "";
    }
}
