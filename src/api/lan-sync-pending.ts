// 局域网同步「待确认访问」：记录未配对设备的访问申请与对端请求的未知共享目录，
// 参考 Syncthing /rest/cluster/pending/devices 与 /rest/cluster/pending/folders。
//
// 本插件没有 Syncthing 的设备证书握手，配对凭据是双方共享的局域网同步令牌：
//  - 待确认设备：收到带设备身份头（x-lansync-device-id / x-lansync-device-name）但令牌不匹配的请求；
//  - 待确认共享目录：已认证对端请求了本机不存在的 rootId。
// 记录保存在 localStorage（多窗口可读，最多 50 条、7 天过期），支持忽略/取消忽略；
// 已忽略的设备/目录不再生成待确认记录。窗口通过事件与 storage 事件实时刷新。

import {recordLanSystemLog} from "./lan-sync-events";

export const LAN_PENDING_ACCESS_KEY = "syfe-lan-sync-pending-access";
export const LAN_PENDING_ACCESS_EVENT = "syfe-lan-sync-pending-access";
export const LAN_PENDING_MAX = 50;
export const LAN_PENDING_IGNORED_MAX = 200;
export const LAN_PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface LanPendingDevice {
    key: string;
    deviceId: string;
    deviceName: string;
    address: string;
    samplePath: string;
    firstSeen: number;
    lastSeen: number;
    attempts: number;
}

export interface LanIgnoredDevice {
    key: string;
    deviceId: string;
    deviceName: string;
    address: string;
    ignoredAt: number;
    lastAttemptAt: number;
    attempts: number;
}

export interface LanPendingFolder {
    key: string;
    deviceKey: string;
    deviceId: string;
    deviceName: string;
    rootId: string;
    address: string;
    samplePath: string;
    firstSeen: number;
    lastSeen: number;
    attempts: number;
}

export interface LanIgnoredFolder {
    key: string;
    deviceKey: string;
    deviceId: string;
    deviceName: string;
    rootId: string;
    address: string;
    ignoredAt: number;
    lastAttemptAt: number;
    attempts: number;
}

export interface LanPendingAccessStore {
    devices: LanPendingDevice[];
    ignoredDevices: LanIgnoredDevice[];
    folders: LanPendingFolder[];
    ignoredFolders: LanIgnoredFolder[];
}

export interface LanPendingAccessSummary {
    pendingDevices: number;
    pendingFolders: number;
    ignoredDevices: number;
    ignoredFolders: number;
    totalPending: number;
    devices: LanPendingDevice[];
    ignoredDeviceList: LanIgnoredDevice[];
    folders: LanPendingFolder[];
    ignoredFolderList: LanIgnoredFolder[];
}

export interface LanPendingDeviceInput {
    deviceId?: unknown;
    deviceName?: unknown;
    address?: unknown;
    path?: unknown;
}

export interface LanPendingFolderInput extends LanPendingDeviceInput {
    rootId?: unknown;
}

interface StoreLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

const memoryFallback: {store: LanPendingAccessStore} = {
    store: {devices: [], ignoredDevices: [], folders: [], ignoredFolders: []},
};

function storage(): StoreLike | null {
    try {
        if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch {
        /* 受限环境访问 localStorage 抛错时退回内存 */
    }
    return null;
}

function cleanText(raw: unknown, max = 160): string {
    return String(raw ?? "")
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
}

function cleanTs(raw: unknown): number {
    const n = Math.floor(Number(raw) || 0);
    return n > 0 ? n : 0;
}

function cleanAttempts(raw: unknown): number {
    return Math.max(1, Math.min(999999, Math.floor(Number(raw) || 1)));
}

function cleanList<T>(raw: unknown): T[] {
    return Array.isArray(raw) ? raw.filter(item => item && typeof item === "object") as T[] : [];
}

export function lanPendingDeviceKey(input: {deviceId?: unknown; deviceName?: unknown; address?: unknown}): string {
    const deviceId = cleanText(input.deviceId, 100);
    if (deviceId) return `dev:${deviceId}`;
    const deviceName = cleanText(input.deviceName, 120);
    if (!deviceName) return "";
    const address = cleanText(input.address, 80);
    return `name:${deviceName}@${address}`;
}

export function lanPendingFolderKey(deviceKey: string, rootId: string): string {
    return deviceKey && rootId ? `${deviceKey}::${rootId}` : "";
}

function sanitizeLanPendingStore(raw: unknown, now = Date.now()): LanPendingAccessStore {
    const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as any : {};
    const out: LanPendingAccessStore = {devices: [], ignoredDevices: [], folders: [], ignoredFolders: []};
    const seenDevices = new Set<string>();
    for (const entry of cleanList<any>(src.devices)) {
        const deviceId = cleanText(entry.deviceId, 100);
        const deviceName = cleanText(entry.deviceName, 120);
        const address = cleanText(entry.address, 80);
        const key = cleanText(entry.key, 200) || lanPendingDeviceKey({deviceId, deviceName, address});
        const firstSeen = cleanTs(entry.firstSeen);
        const lastSeen = cleanTs(entry.lastSeen) || firstSeen;
        if (!key || !firstSeen || !lastSeen || seenDevices.has(key)) continue;
        if (now - lastSeen > LAN_PENDING_TTL_MS) continue;
        seenDevices.add(key);
        out.devices.push({
            key,
            deviceId,
            deviceName,
            address,
            samplePath: cleanText(entry.samplePath, 160),
            firstSeen,
            lastSeen: Math.max(firstSeen, lastSeen),
            attempts: cleanAttempts(entry.attempts),
        });
    }
    out.devices.sort((a, b) => b.lastSeen - a.lastSeen);
    out.devices = out.devices.slice(0, LAN_PENDING_MAX);
    const seenIgnoredDevices = new Set<string>();
    for (const entry of cleanList<any>(src.ignoredDevices)) {
        const deviceId = cleanText(entry.deviceId, 100);
        const deviceName = cleanText(entry.deviceName, 120);
        const address = cleanText(entry.address, 80);
        const key = cleanText(entry.key, 200) || lanPendingDeviceKey({deviceId, deviceName, address});
        if (!key || seenIgnoredDevices.has(key)) continue;
        const ignoredAt = cleanTs(entry.ignoredAt) || now;
        seenIgnoredDevices.add(key);
        out.ignoredDevices.push({
            key,
            deviceId,
            deviceName,
            address,
            ignoredAt,
            lastAttemptAt: cleanTs(entry.lastAttemptAt) || ignoredAt,
            attempts: cleanAttempts(entry.attempts),
        });
    }
    out.ignoredDevices.sort((a, b) => b.ignoredAt - a.ignoredAt);
    out.ignoredDevices = out.ignoredDevices.slice(0, LAN_PENDING_IGNORED_MAX);
    const seenFolders = new Set<string>();
    for (const entry of cleanList<any>(src.folders)) {
        const deviceId = cleanText(entry.deviceId, 100);
        const deviceName = cleanText(entry.deviceName, 120);
        const address = cleanText(entry.address, 80);
        const deviceKey = cleanText(entry.deviceKey, 200) || lanPendingDeviceKey({deviceId, deviceName, address});
        const rootId = cleanText(entry.rootId, 160);
        const key = cleanText(entry.key, 320) || lanPendingFolderKey(deviceKey, rootId);
        const firstSeen = cleanTs(entry.firstSeen);
        const lastSeen = cleanTs(entry.lastSeen) || firstSeen;
        if (!key || !deviceKey || !rootId || !firstSeen || !lastSeen || seenFolders.has(key)) continue;
        if (now - lastSeen > LAN_PENDING_TTL_MS) continue;
        seenFolders.add(key);
        out.folders.push({
            key,
            deviceKey,
            deviceId,
            deviceName,
            rootId,
            address,
            samplePath: cleanText(entry.samplePath, 160),
            firstSeen,
            lastSeen: Math.max(firstSeen, lastSeen),
            attempts: cleanAttempts(entry.attempts),
        });
    }
    out.folders.sort((a, b) => b.lastSeen - a.lastSeen);
    out.folders = out.folders.slice(0, LAN_PENDING_MAX);
    const seenIgnoredFolders = new Set<string>();
    for (const entry of cleanList<any>(src.ignoredFolders)) {
        const deviceId = cleanText(entry.deviceId, 100);
        const deviceName = cleanText(entry.deviceName, 120);
        const address = cleanText(entry.address, 80);
        const deviceKey = cleanText(entry.deviceKey, 200) || lanPendingDeviceKey({deviceId, deviceName, address});
        const rootId = cleanText(entry.rootId, 160);
        const key = cleanText(entry.key, 320) || lanPendingFolderKey(deviceKey, rootId);
        if (!key || !deviceKey || !rootId || seenIgnoredFolders.has(key)) continue;
        const ignoredAt = cleanTs(entry.ignoredAt) || now;
        seenIgnoredFolders.add(key);
        out.ignoredFolders.push({
            key,
            deviceKey,
            deviceId,
            deviceName,
            rootId,
            address,
            ignoredAt,
            lastAttemptAt: cleanTs(entry.lastAttemptAt) || ignoredAt,
            attempts: cleanAttempts(entry.attempts),
        });
    }
    out.ignoredFolders.sort((a, b) => b.ignoredAt - a.ignoredAt);
    out.ignoredFolders = out.ignoredFolders.slice(0, LAN_PENDING_IGNORED_MAX);
    return out;
}

function cloneStore(store: LanPendingAccessStore): LanPendingAccessStore {
    return {
        devices: store.devices.map(item => ({...item})),
        ignoredDevices: store.ignoredDevices.map(item => ({...item})),
        folders: store.folders.map(item => ({...item})),
        ignoredFolders: store.ignoredFolders.map(item => ({...item})),
    };
}

function readStore(now = Date.now()): LanPendingAccessStore {
    const s = storage();
    if (!s) return sanitizeLanPendingStore(memoryFallback.store, now);
    try {
        const raw = s.getItem(LAN_PENDING_ACCESS_KEY);
        if (!raw) return {devices: [], ignoredDevices: [], folders: [], ignoredFolders: []};
        return sanitizeLanPendingStore(JSON.parse(raw), now);
    } catch {
        return sanitizeLanPendingStore(memoryFallback.store, now);
    }
}

function writeStore(store: LanPendingAccessStore): LanPendingAccessStore {
    const next = sanitizeLanPendingStore(store);
    memoryFallback.store = cloneStore(next);
    const s = storage();
    if (s) {
        try {
            s.setItem(LAN_PENDING_ACCESS_KEY, JSON.stringify(next));
        } catch {
            /* 存储配额/隐私模式失败时保留内存副本 */
        }
    }
    try {
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent(LAN_PENDING_ACCESS_EVENT, {
                detail: {
                    pendingDevices: next.devices.length,
                    pendingFolders: next.folders.length,
                    totalPending: next.devices.length + next.folders.length,
                    ignoredDevices: next.ignoredDevices.length,
                    ignoredFolders: next.ignoredFolders.length,
                },
            }));
        }
    } catch {
        /* 事件派发失败不影响记录 */
    }
    return next;
}

function findIgnoredDevice(store: LanPendingAccessStore, key: string, deviceId: string): LanIgnoredDevice | undefined {
    return store.ignoredDevices.find(item => item.key === key || (!!deviceId && item.deviceId === deviceId));
}

function findIgnoredFolder(store: LanPendingAccessStore, key: string, deviceKey: string, deviceId: string, rootId: string): LanIgnoredFolder | undefined {
    return store.ignoredFolders.find(item =>
        item.key === key
        || (item.rootId === rootId && ((!!deviceId && item.deviceId === deviceId) || item.deviceKey === deviceKey)));
}

/** 记录一次未配对设备访问申请；身份头缺失时不记录，避免把普通端口扫描误当成设备申请。 */
export function recordLanPendingDeviceRequest(input: LanPendingDeviceInput, now = Date.now()): boolean {
    const deviceId = cleanText(input.deviceId, 100);
    const deviceName = cleanText(input.deviceName, 120);
    if (!deviceId && !deviceName) return false;
    const address = cleanText(input.address, 80);
    const samplePath = cleanText(input.path, 160);
    const key = lanPendingDeviceKey({deviceId, deviceName, address});
    if (!key) return false;
    const store = readStore(now);
    const ts = now > 0 ? now : Date.now();
    const ignored = findIgnoredDevice(store, key, deviceId);
    if (ignored) {
        ignored.lastAttemptAt = ts;
        ignored.attempts += 1;
        if (!ignored.address && address) ignored.address = address;
        if (!ignored.deviceName && deviceName) ignored.deviceName = deviceName;
        writeStore(store);
        return false;
    }
    const existing = store.devices.find(item => item.key === key || (!!deviceId && item.deviceId === deviceId));
    if (existing) {
        existing.lastSeen = Math.max(existing.lastSeen, ts);
        existing.attempts += 1;
        if (address) existing.address = address;
        if (deviceName) existing.deviceName = deviceName;
        if (samplePath) existing.samplePath = samplePath;
        writeStore(store);
        return false;
    }
    store.devices.unshift({
        key,
        deviceId,
        deviceName,
        address,
        samplePath,
        firstSeen: ts,
        lastSeen: ts,
        attempts: 1,
    });
    writeStore(store);
    recordLanSystemLog(
        "WARN",
        "服务端",
        `收到未配对设备访问申请：${deviceName || deviceId}（${address || "未知地址"}）`,
        {deviceId, path: samplePath},
        ts,
    );
    return true;
}

/** 记录一次已认证对端请求本机不存在的共享目录。 */
export function recordLanPendingFolderRequest(input: LanPendingFolderInput, now = Date.now()): boolean {
    const rootId = cleanText(input.rootId, 160);
    const deviceId = cleanText(input.deviceId, 100);
    const deviceName = cleanText(input.deviceName, 120);
    const address = cleanText(input.address, 80);
    if (!rootId) return false;
    const deviceKey = lanPendingDeviceKey({deviceId, deviceName, address});
    if (!deviceKey) return false;
    const samplePath = cleanText(input.path, 160);
    const key = lanPendingFolderKey(deviceKey, rootId);
    if (!key) return false;
    const store = readStore(now);
    const ts = now > 0 ? now : Date.now();
    const ignored = findIgnoredFolder(store, key, deviceKey, deviceId, rootId);
    if (ignored) {
        ignored.lastAttemptAt = ts;
        ignored.attempts += 1;
        if (!ignored.address && address) ignored.address = address;
        if (!ignored.deviceName && deviceName) ignored.deviceName = deviceName;
        writeStore(store);
        return false;
    }
    const existing = store.folders.find(item =>
        item.key === key || (item.rootId === rootId && (item.deviceKey === deviceKey || (!!deviceId && item.deviceId === deviceId))));
    if (existing) {
        existing.lastSeen = Math.max(existing.lastSeen, ts);
        existing.attempts += 1;
        if (address) existing.address = address;
        if (deviceName) existing.deviceName = deviceName;
        if (samplePath) existing.samplePath = samplePath;
        writeStore(store);
        return false;
    }
    store.folders.unshift({
        key,
        deviceKey,
        deviceId,
        deviceName,
        rootId,
        address,
        samplePath,
        firstSeen: ts,
        lastSeen: ts,
        attempts: 1,
    });
    writeStore(store);
    recordLanSystemLog(
        "WARN",
        "服务端",
        `对端申请访问未配置共享目录「${rootId}」：${deviceName || deviceId || "对端"}（${address || "未知地址"}）`,
        {deviceId, rootId, path: samplePath},
        ts,
    );
    return true;
}

export function dismissLanPendingDevice(key: string): boolean {
    const id = cleanText(key, 200);
    if (!id) return false;
    const store = readStore();
    const before = store.devices.length;
    store.devices = store.devices.filter(item => item.key !== id);
    if (store.devices.length === before) return false;
    writeStore(store);
    return true;
}

export function dismissLanPendingFolder(key: string): boolean {
    const id = cleanText(key, 320);
    if (!id) return false;
    const store = readStore();
    const before = store.folders.length;
    store.folders = store.folders.filter(item => item.key !== id);
    if (store.folders.length === before) return false;
    writeStore(store);
    return true;
}

/** 忽略待确认设备（移入已忽略列表，后续同设备请求不再产生待确认记录）。 */
export function ignoreLanPendingDevice(key: string, now = Date.now()): boolean {
    const id = cleanText(key, 200);
    if (!id) return false;
    const store = readStore(now);
    const item = store.devices.find(entry => entry.key === id);
    if (!item) return false;
    store.devices = store.devices.filter(entry => entry.key !== id);
    const existing = findIgnoredDevice(store, item.key, item.deviceId);
    const ts = now > 0 ? now : Date.now();
    if (existing) {
        existing.ignoredAt = ts;
        existing.lastAttemptAt = Math.max(existing.lastAttemptAt, item.lastSeen);
        existing.attempts = Math.max(existing.attempts, item.attempts);
    } else {
        store.ignoredDevices.unshift({
            key: item.key,
            deviceId: item.deviceId,
            deviceName: item.deviceName,
            address: item.address,
            ignoredAt: ts,
            lastAttemptAt: item.lastSeen,
            attempts: item.attempts,
        });
    }
    writeStore(store);
    return true;
}

export function restoreLanIgnoredDevice(key: string): boolean {
    const id = cleanText(key, 200);
    if (!id) return false;
    const store = readStore();
    const before = store.ignoredDevices.length;
    store.ignoredDevices = store.ignoredDevices.filter(item => item.key !== id);
    if (store.ignoredDevices.length === before) return false;
    writeStore(store);
    return true;
}

export function ignoreLanPendingFolder(key: string, now = Date.now()): boolean {
    const id = cleanText(key, 320);
    if (!id) return false;
    const store = readStore(now);
    const item = store.folders.find(entry => entry.key === id);
    if (!item) return false;
    store.folders = store.folders.filter(entry => entry.key !== id);
    const existing = findIgnoredFolder(store, item.key, item.deviceKey, item.deviceId, item.rootId);
    const ts = now > 0 ? now : Date.now();
    if (existing) {
        existing.ignoredAt = ts;
        existing.lastAttemptAt = Math.max(existing.lastAttemptAt, item.lastSeen);
        existing.attempts = Math.max(existing.attempts, item.attempts);
    } else {
        store.ignoredFolders.unshift({
            key: item.key,
            deviceKey: item.deviceKey,
            deviceId: item.deviceId,
            deviceName: item.deviceName,
            rootId: item.rootId,
            address: item.address,
            ignoredAt: ts,
            lastAttemptAt: item.lastSeen,
            attempts: item.attempts,
        });
    }
    writeStore(store);
    return true;
}

export function restoreLanIgnoredFolder(key: string): boolean {
    const id = cleanText(key, 320);
    if (!id) return false;
    const store = readStore();
    const before = store.ignoredFolders.length;
    store.ignoredFolders = store.ignoredFolders.filter(item => item.key !== id);
    if (store.ignoredFolders.length === before) return false;
    writeStore(store);
    return true;
}

/** 全部取消忽略（参考 Syncthing Android「Undo ignoring devices and folders」）：清空已忽略设备与共享目录，后续请求重新进入待确认。 */
export function restoreAllLanIgnoredPending(): {devices: number; folders: number} {
    const store = readStore();
    const devices = store.ignoredDevices.length;
    const folders = store.ignoredFolders.length;
    if (!devices && !folders) return {devices: 0, folders: 0};
    store.ignoredDevices = [];
    store.ignoredFolders = [];
    writeStore(store);
    return {devices, folders};
}

export function clearLanPendingRequests(): {devices: number; folders: number} {
    const store = readStore();
    const devices = store.devices.length;
    const folders = store.folders.length;
    if (!devices && !folders) return {devices: 0, folders: 0};
    store.devices = [];
    store.folders = [];
    writeStore(store);
    return {devices, folders};
}

export function getLanPendingAccessStore(): LanPendingAccessStore {
    return cloneStore(readStore());
}

export function summarizeLanPendingAccess(now = Date.now()): LanPendingAccessSummary {
    const store = readStore(now);
    return {
        pendingDevices: store.devices.length,
        pendingFolders: store.folders.length,
        ignoredDevices: store.ignoredDevices.length,
        ignoredFolders: store.ignoredFolders.length,
        totalPending: store.devices.length + store.folders.length,
        devices: store.devices,
        ignoredDeviceList: store.ignoredDevices,
        folders: store.folders,
        ignoredFolderList: store.ignoredFolders,
    };
}

export function resetLanPendingAccessForTest(now = Date.now()): void {
    writeStore({devices: [], ignoredDevices: [], folders: [], ignoredFolders: []});
    void now;
}

export function restoreLanPendingAccessForTest(store: LanPendingAccessStore | null | undefined): void {
    writeStore(sanitizeLanPendingStore(store));
}

export function formatLanPendingAccessTime(ts: number): string {
    return ts > 0 ? new Date(ts).toLocaleString() : "—";
}

export function formatLanPendingDeviceLine(device: LanPendingDevice | LanIgnoredDevice, withAttempts = true): string {
    const name = device.deviceName || device.deviceId || "未知设备";
    const id = device.deviceId ? ` [${device.deviceId}]` : "";
    const addr = device.address ? ` @ ${device.address}` : "";
    const attempts = withAttempts ? ` · ${device.attempts} 次` : "";
    return `${name}${id}${addr}${attempts}`;
}

export function formatLanPendingFolderLine(folder: LanPendingFolder | LanIgnoredFolder, withAttempts = true): string {
    const who = folder.deviceName || folder.deviceId || "对端";
    const addr = folder.address ? ` @ ${folder.address}` : "";
    const attempts = withAttempts ? ` · ${folder.attempts} 次` : "";
    return `${folder.rootId} ← ${who}${addr}${attempts}`;
}

export function formatLanPendingAccessDetail(summary: LanPendingAccessSummary | LanPendingAccessStore, expanded = false): string {
    const s = "totalPending" in (summary as any)
        ? summary as LanPendingAccessSummary
        : (() => {
            const store = sanitizeLanPendingStore(summary);
            return {
                pendingDevices: store.devices.length,
                pendingFolders: store.folders.length,
                ignoredDevices: store.ignoredDevices.length,
                ignoredFolders: store.ignoredFolders.length,
                totalPending: store.devices.length + store.folders.length,
                devices: store.devices,
                ignoredDeviceList: store.ignoredDevices,
                folders: store.folders,
                ignoredFolderList: store.ignoredFolders,
            } as LanPendingAccessSummary;
        })();
    const head = `待确认设备 ${s.pendingDevices} 台（已忽略 ${s.ignoredDevices} 台） · 待确认共享目录 ${s.pendingFolders} 个（已忽略 ${s.ignoredFolders} 个）`;
    if (!expanded) return head;
    const lines = [head];
    for (const device of s.devices) {
        lines.push(`  - 设备：${formatLanPendingDeviceLine(device)} · 首次 ${formatLanPendingAccessTime(device.firstSeen)} · 最近 ${formatLanPendingAccessTime(device.lastSeen)}${device.samplePath ? ` · 请求 ${device.samplePath}` : ""}`);
    }
    for (const folder of s.folders) {
        lines.push(`  - 共享目录：${formatLanPendingFolderLine(folder)} · 首次 ${formatLanPendingAccessTime(folder.firstSeen)} · 最近 ${formatLanPendingAccessTime(folder.lastSeen)}${folder.samplePath ? ` · 请求 ${folder.samplePath}` : ""}`);
    }
    for (const device of s.ignoredDeviceList) {
        lines.push(`  - 已忽略设备：${formatLanPendingDeviceLine(device)} · 忽略于 ${formatLanPendingAccessTime(device.ignoredAt)}`);
    }
    for (const folder of s.ignoredFolderList) {
        lines.push(`  - 已忽略共享目录：${formatLanPendingFolderLine(folder)} · 忽略于 ${formatLanPendingAccessTime(folder.ignoredAt)}`);
    }
    return lines.join("\n");
}