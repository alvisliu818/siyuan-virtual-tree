// 消息中心(obsidian-messages 的思源版)。
//
// 通过 MutationObserver 监听思源全局 #message 下的 .b3-snackbar,把插件提示、
// 错误、同步状态等消息落到独立存储,并在「消息中心」页签里按日期查看。
//
// 为什么监听 DOM 而不是包装 showMessage:各模块在 import 时已经拿到 siyuan 的
// showMessage 引用,后改全局无法拦截;监听 DOM 对内置与第三方插件都有效。
import type {Plugin} from "siyuan";

const STORAGE_KEY = "message-center.json";
const DEFAULT_MAX_ENTRIES = 500;
const MAX_ENTRIES_CAP = 5000;

export interface MessageEntry {
    id: string;
    /** 毫秒时间戳 */
    at: number;
    text: string;
    read: boolean;
}

export interface MessageCenterSettings {
    /** 是否记录思源 snackbar 消息 */
    record: boolean;
    /** 新消息是否默认已读（默认开启） */
    defaultRead: boolean;
    /** 最多保留条数 */
    maxEntries: number;
}

interface MessageCenterData {
    entries: MessageEntry[];
    settings: MessageCenterSettings;
}

const DEFAULT_SETTINGS: MessageCenterSettings = {record: true, defaultRead: true, maxEntries: DEFAULT_MAX_ENTRIES};

let plugin: Plugin | null = null;
let data: MessageCenterData = {entries: [], settings: {...DEFAULT_SETTINGS}};
let observer: MutationObserver | null = null;
let saveTimer: number | undefined;
let disposed = true;
let seen = new WeakSet<Element>();
const listeners = new Set<() => void>();

function cleanText(raw: unknown): string {
    if (typeof raw !== "string") return "";
    return raw.replace(/\s+/g, " ").trim().slice(0, 4000);
}

function clampMax(raw: unknown): number {
    const n = typeof raw === "number" ? Math.floor(raw) : NaN;
    if (!Number.isFinite(n) || n < 50) return DEFAULT_MAX_ENTRIES;
    return Math.min(n, MAX_ENTRIES_CAP);
}

function newId(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function sanitize(raw: unknown): MessageCenterData {
    const src = (raw ?? {}) as {entries?: unknown; settings?: {record?: unknown; defaultRead?: unknown; maxEntries?: unknown}};
    const settings: MessageCenterSettings = {
        record: src.settings?.record !== false,
        // 旧数据没有该字段时按默认开启处理。
        defaultRead: src.settings?.defaultRead !== false,
        maxEntries: clampMax(src.settings?.maxEntries),
    };
    const entries: MessageEntry[] = [];
    if (Array.isArray(src.entries)) {
        for (const item of src.entries) {
            if (!item || typeof item !== "object") continue;
            const e = item as Partial<MessageEntry>;
            const text = cleanText(e.text);
            if (!text) continue;
            entries.push({
                id: typeof e.id === "string" && e.id ? e.id : newId(),
                at: typeof e.at === "number" && Number.isFinite(e.at) ? e.at : Date.now(),
                text,
                // 默认已读开启时所有历史/新消息均按已读处理；关闭后保留已记录的未读状态。
                read: settings.defaultRead ? true : e.read === true,
            });
        }
    }
    entries.sort((a, b) => b.at - a.at);
    return {entries: entries.slice(0, settings.maxEntries), settings};
}

function changed(): void {
    scheduleSave();
    for (const listener of Array.from(listeners)) {
        try {
            listener();
        } catch {
            // 单个订阅者失败不影响其它面板
        }
    }
}

function scheduleSave(): void {
    if (!plugin || saveTimer !== undefined) return;
    saveTimer = window.setTimeout(() => {
        saveTimer = undefined;
        if (plugin) void plugin.saveData(STORAGE_KEY, data);
    }, 350);
}

function addMessage(text: string): boolean {
    const clean = cleanText(text);
    if (!clean || !data.settings.record) return false;
    data.entries.unshift({id: newId(), at: Date.now(), text: clean, read: data.settings.defaultRead});
    if (data.entries.length > data.settings.maxEntries) {
        data.entries.length = data.settings.maxEntries;
    }
    changed();
    return true;
}

function captureSnackbar(el: HTMLElement): void {
    if (seen.has(el)) return;
    seen.add(el);
    const read = (retry: boolean) => {
        if (disposed) return;
        const content = el.querySelector<HTMLElement>(".b3-snackbar__content") || el;
        const text = cleanText(content.textContent);
        if (!text || text === "×") {
            if (retry) window.setTimeout(() => read(false), 80);
            return;
        }
        addMessage(text);
    };
    // snackbar 插入时内容可能还没填,延后一拍读取。
    window.setTimeout(() => read(true), 0);
}

function captureNode(node: Node): void {
    if (!(node instanceof HTMLElement)) return;
    if (node.matches(".b3-snackbar")) {
        captureSnackbar(node);
        return;
    }
    for (const el of Array.from(node.querySelectorAll<HTMLElement>(".b3-snackbar"))) {
        captureSnackbar(el);
    }
}

function startObserver(): void {
    if (observer || !document.body) return;
    observer = new MutationObserver(records => {
        for (const record of records) {
            for (const node of Array.from(record.addedNodes)) captureNode(node);
        }
    });
    observer.observe(document.body, {childList: true, subtree: true});
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(".b3-snackbar"))) {
        captureSnackbar(el);
    }
}

export function initMessageCenter(p: Plugin): Promise<void> {
    disposed = false;
    plugin = p;
    seen = new WeakSet<Element>();
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    return (async () => {
        try {
            data = sanitize(await p.loadData(STORAGE_KEY));
        } catch {
            data = {entries: [], settings: {...DEFAULT_SETTINGS}};
        }
        if (disposed) return;
        startObserver();
        for (const listener of Array.from(listeners)) {
            try {
                listener();
            } catch {
                // 单个订阅者失败不影响初始化
            }
        }
    })();
}

export function disposeMessageCenter(): void {
    disposed = true;
    if (saveTimer !== undefined) {
        window.clearTimeout(saveTimer);
        saveTimer = undefined;
    }
    observer?.disconnect();
    observer = null;
    if (plugin) void plugin.saveData(STORAGE_KEY, data);
    plugin = null;
    listeners.clear();
}

export function subscribeMessageCenter(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function getMessages(): MessageEntry[] {
    return data.entries.slice();
}

export function getMessageSettings(): MessageCenterSettings {
    return {...data.settings};
}

export function unreadMessageCount(): number {
    return data.entries.reduce((n, e) => n + (e.read ? 0 : 1), 0);
}

export function markMessageRead(id: string): void {
    const entry = data.entries.find(e => e.id === id);
    if (!entry || entry.read) return;
    entry.read = true;
    changed();
}

export function markAllMessagesRead(): void {
    let changedAny = false;
    for (const entry of data.entries) {
        if (!entry.read) {
            entry.read = true;
            changedAny = true;
        }
    }
    if (changedAny) changed();
}

export function removeMessage(id: string): void {
    const index = data.entries.findIndex(e => e.id === id);
    if (index < 0) return;
    data.entries.splice(index, 1);
    changed();
}

export function clearMessages(): void {
    if (!data.entries.length) return;
    data.entries = [];
    changed();
}

export function setMessageRecord(record: boolean): void {
    data.settings.record = record !== false;
    changed();
}

export function setMessageDefaultRead(defaultRead: boolean): void {
    const next = defaultRead !== false;
    let dirty = data.settings.defaultRead !== next;
    data.settings.defaultRead = next;
    if (next) {
        for (const entry of data.entries) {
            if (!entry.read) {
                entry.read = true;
                dirty = true;
            }
        }
    }
    if (dirty) changed();
}

export function setMessageMaxEntries(raw: number): void {
    data.settings.maxEntries = clampMax(raw);
    if (data.entries.length > data.settings.maxEntries) {
        data.entries.length = data.settings.maxEntries;
    }
    changed();
}

/** 按本地日期分组,保持 entries 的倒序;组内也保持倒序。 */
export function groupMessagesByDay(entries: MessageEntry[]): Array<{key: string; entries: MessageEntry[]}> {
    const groups = new Map<string, MessageEntry[]>();
    for (const entry of entries) {
        const d = new Date(entry.at);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        const list = groups.get(key);
        if (list) list.push(entry);
        else groups.set(key, [entry]);
    }
    return Array.from(groups.entries()).map(([key, list]) => ({key, entries: list}));
}
