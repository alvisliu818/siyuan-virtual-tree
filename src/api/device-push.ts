// 设备消息推送:向同一局域网里的另一台思源(手机/另一台电脑)发一条 snackbar 提示。
// 走思源的 /api/notification/pushMsg,鉴权头 Authorization: Token <对方 API token>。
// 请求统一用 localHttp:桌面端走 Node 直连(不受 CORS 限制),移动端走内核代理。
import {localHttp, normalizeServiceUrl} from "./search-service";

export interface PushDevice {
    id: string;
    name: string;
    /** 对方地址:192.168.168.14、192.168.168.14:6806 或 http://... */
    addr: string;
    /** 对方 API token:思源 设置 → 关于 → API token */
    token: string;
}

export interface DeviceProbe {
    version: string;
    base: string;
}

const DEVICE_FILE = "push-devices.json";

function decode(bytes: ArrayBuffer): string {
    return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

function parseBody(bytes: ArrayBuffer): any {
    try {
        return JSON.parse(decode(bytes));
    } catch {
        return null;
    }
}

// 地址规整:补协议、去尾斜杠;没写端口补思源的默认 6806
export function normalizeDeviceBase(addr: string): string {
    const raw = normalizeServiceUrl(addr);
    if (!raw) return "";
    try {
        const u = new URL(raw);
        if (!u.port) u.port = "6806";
        return u.origin;
    } catch {
        return raw;
    }
}

export function newPushDeviceId(): string {
    return "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function authHeaders(token: string): Record<string, string> {
    return token ? {Authorization: `Token ${token}`} : {};
}

/** 探测对方思源是否可达与版本;token 不对会明确报 401 */
export async function probeDevice(device: PushDevice): Promise<DeviceProbe> {
    const base = normalizeDeviceBase(device.addr);
    if (!base) throw new Error("设备地址为空");
    const resp = await localHttp(
        `${base}/api/system/version`,
        "GET",
        {...authHeaders(device.token)},
        null,
        8000,
    );
    if (resp.status === 401) throw new Error("401:token 不对,或对方没开局域网访问");
    if (resp.status !== 200) throw new Error(`探测失败:HTTP ${resp.status}`);
    const data = parseBody(resp.bytes);
    if (data?.code !== 0) throw new Error(`探测失败:${data?.msg || "返回异常"}`);
    return {version: String(data.data || ""), base};
}

/** 发一条 snackbar 消息;timeoutMs 是对方界面上显示多久 */
export async function sendDeviceMessage(
    device: PushDevice,
    msg: string,
    timeoutMs = 8000,
): Promise<{id: string; version: string}> {
    const text = String(msg || "").trim();
    if (!text) throw new Error("消息内容为空");
    const probe = await probeDevice(device);
    const body = JSON.stringify({msg: text, timeout: Math.max(1000, Math.min(60000, timeoutMs))});
    const resp = await localHttp(
        `${probe.base}/api/notification/pushMsg`,
        "POST",
        {
            "Content-Type": "application/json; charset=utf-8",
            ...authHeaders(device.token),
        },
        body,
        10000,
    );
    if (resp.status === 401) throw new Error("401:对方拒绝了请求(token 不对,或未允许局域网访问)");
    const data = parseBody(resp.bytes);
    if (resp.status !== 200 || data?.code !== 0) {
        throw new Error(`发送失败:${data?.msg || `HTTP ${resp.status}`}`);
    }
    return {id: String(data?.data?.id || ""), version: probe.version};
}

interface DeviceFile {
    devices: PushDevice[];
    lastId?: string;
}

function toDeviceFile(raw: any): DeviceFile {
    const obj = typeof raw === "string" ? (() => {
        try {
            return JSON.parse(raw);
        } catch {
            return null;
        }
    })() : raw;
    const arr = Array.isArray(obj) ? obj : obj?.devices;
    const devices: PushDevice[] = [];
    if (Array.isArray(arr)) {
        arr.forEach((x: any) => {
            if (!x) return;
            const addr = String(x.addr || "").trim();
            if (!addr) return;
            devices.push({
                id: String(x.id || newPushDeviceId()),
                name: String(x.name || addr),
                addr,
                token: String(x.token || ""),
            });
        });
    }
    return {devices, lastId: typeof obj?.lastId === "string" ? obj.lastId : undefined};
}

export async function loadPushDevices(plugin: any): Promise<DeviceFile> {
    try {
        return toDeviceFile(await plugin.loadData(DEVICE_FILE));
    } catch {
        return {devices: []};
    }
}

export async function savePushDevices(plugin: any, file: DeviceFile): Promise<void> {
    await plugin.saveData(DEVICE_FILE, {
        devices: file.devices,
        lastId: file.lastId || "",
    });
}
