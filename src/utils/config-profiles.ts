// 配置方案（Obsidian config-profiles 的思源移植）。
// 一套方案 = 当前插件主配置(STORAGE_CONFIG)的完整快照；存插件数据 `config-profiles.json`。
// 只保存本插件配置，不碰思源全局设置与其他插件数据。
import type {Plugin} from "siyuan";
import {parseStoredData} from "./stored-data";

export const CONFIG_PROFILES_STORAGE = "config-profiles.json";

export interface ConfigProfile {
    id: string;
    name: string;
    description: string;
    createdAt: number;
    updatedAt: number;
    config: Record<string, any>;
}

export interface ConfigProfilesStore {
    version: 1;
    activeId: string;
    profiles: ConfigProfile[];
}

function newId(): string {
    return `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function emptyStore(): ConfigProfilesStore {
    return {version: 1, activeId: "", profiles: []};
}

export function sanitizeStore(raw: any): ConfigProfilesStore {
    if (!raw || typeof raw !== "object") return emptyStore();
    const list = Array.isArray(raw.profiles) ? raw.profiles : [];
    const profiles: ConfigProfile[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const config = item.config && typeof item.config === "object" && !Array.isArray(item.config)
            ? JSON.parse(JSON.stringify(item.config))
            : {};
        const name = String(item.name || "").trim().slice(0, 80) || "未命名方案";
        let id = String(item.id || "").trim() || newId();
        if (seen.has(id)) id = newId();
        seen.add(id);
        profiles.push({
            id,
            name,
            description: String(item.description || "").trim().slice(0, 240),
            createdAt: Number(item.createdAt) || Date.now(),
            updatedAt: Number(item.updatedAt) || Date.now(),
            config,
        });
    }
    return {
        version: 1,
        activeId: typeof raw.activeId === "string" && seen.has(raw.activeId) ? raw.activeId : "",
        profiles,
    };
}

export async function loadConfigProfiles(plugin: Plugin | any): Promise<ConfigProfilesStore> {
    try {
        const raw = await plugin.loadData(CONFIG_PROFILES_STORAGE);
        return sanitizeStore(parseStoredData(raw));
    } catch {
        return emptyStore();
    }
}

export async function saveConfigProfiles(plugin: Plugin | any, store: ConfigProfilesStore): Promise<void> {
    await plugin.saveData(CONFIG_PROFILES_STORAGE, JSON.stringify(store));
}

export function snapshotConfig(plugin: Plugin | any): Record<string, any> {
    const config = plugin?.config;
    if (!config || typeof config !== "object") return {};
    try {
        return JSON.parse(JSON.stringify(config));
    } catch {
        return {...config};
    }
}

export function addProfile(store: ConfigProfilesStore, name: string, config: Record<string, any>, description = ""): ConfigProfile {
    const now = Date.now();
    const profile: ConfigProfile = {
        id: newId(),
        name: String(name || "").trim().slice(0, 80) || "未命名方案",
        description: String(description || "").trim().slice(0, 240),
        createdAt: now,
        updatedAt: now,
        config: JSON.parse(JSON.stringify(config || {})),
    };
    store.profiles.push(profile);
    return profile;
}

export function updateProfileDescription(store: ConfigProfilesStore, id: string, description: string): boolean {
    const profile = store.profiles.find(p => p.id === id);
    if (!profile) return false;
    profile.description = String(description || "").trim().slice(0, 240);
    profile.updatedAt = Date.now();
    return true;
}

/** 复制一个方案（名称加「副本」后缀）；新方案不自动成为当前方案。 */
export function duplicateProfile(store: ConfigProfilesStore, id: string): ConfigProfile | null {
    const source = store.profiles.find(p => p.id === id);
    if (!source) return null;
    let name = `${source.name} 副本`.slice(0, 80);
    let n = 2;
    while (store.profiles.some(p => p.name === name)) {
        const suffix = ` 副本 ${n++}`;
        name = `${source.name.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`;
    }
    const copy = addProfile(store, name, source.config, source.description);
    copy.createdAt = Date.now();
    return copy;
}

export function updateProfileConfig(store: ConfigProfilesStore, id: string, config: Record<string, any>): ConfigProfile | null {
    const profile = store.profiles.find(p => p.id === id);
    if (!profile) return null;
    profile.config = JSON.parse(JSON.stringify(config || {}));
    profile.updatedAt = Date.now();
    return profile;
}

export function renameProfile(store: ConfigProfilesStore, id: string, name: string): boolean {
    const profile = store.profiles.find(p => p.id === id);
    const clean = String(name || "").trim().slice(0, 80);
    if (!profile || !clean) return false;
    profile.name = clean;
    profile.updatedAt = Date.now();
    return true;
}

export function removeProfile(store: ConfigProfilesStore, id: string): boolean {
    const before = store.profiles.length;
    store.profiles = store.profiles.filter(p => p.id !== id);
    if (store.activeId === id) store.activeId = "";
    return store.profiles.length !== before;
}

export function parseImportedProfile(raw: string): {name: string; description?: string; config: Record<string, any>} | null {
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        if (parsed.config && typeof parsed.config === "object" && !Array.isArray(parsed.config)) {
            return {
                name: String(parsed.name || "导入方案").trim().slice(0, 80) || "导入方案",
                description: String(parsed.description || "").trim().slice(0, 240),
                config: parsed.config,
            };
        }
        // 也接受直接粘贴整份配置对象
        return {
            name: String(parsed.name || "导入方案").trim().slice(0, 80) || "导入方案",
            description: String(parsed.description || "").trim().slice(0, 240),
            config: parsed,
        };
    } catch {
        return null;
    }
}

export function exportProfileJson(name: string, config: Record<string, any>): string {
    return JSON.stringify({name, config}, null, 2);
}

export function exportProfileFullJson(profile: Pick<ConfigProfile, "name" | "description" | "config">): string {
    const out: Record<string, any> = {name: profile.name, config: profile.config};
    if (profile.description) out.description = profile.description;
    return JSON.stringify(out, null, 2);
}

/** 校验并解析「编辑方案 JSON」文本；必须是配置对象（不能是数组/标量）。 */
export function parseProfileConfigJson(raw: string): Record<string, any> | null {
    try {
        const parsed = JSON.parse(String(raw || "").trim());
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        return parsed;
    } catch {
        return null;
    }
}

export interface ConfigDiffEntry {
    path: string;
    kind: "added" | "removed" | "changed";
    before: string;
    after: string;
}

function isPlainObject(value: any): value is Record<string, any> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function shortValue(value: any): string {
    let text: string;
    if (value === undefined) text = "（无）";
    else {
        try {
            text = JSON.stringify(value);
        } catch {
            text = String(value);
        }
    }
    return text.length > 90 ? `${text.slice(0, 87)}…` : text;
}

function flattenConfig(value: Record<string, any>, prefix: string, out: Map<string, any>): void {
    const keys = Object.keys(value).sort((a, b) => a.localeCompare(b));
    for (const key of keys) {
        const path = prefix ? `${prefix}.${key}` : key;
        const item = value[key];
        if (isPlainObject(item)) flattenConfig(item, path, out);
        else out.set(path, item);
    }
}

/** 比较两份配置，返回变化的叶子键路径（用于应用前确认/差异预览）。 */
export function diffConfigs(current: Record<string, any>, target: Record<string, any>, limit = 40): {entries: ConfigDiffEntry[]; total: number} {
    const a = new Map<string, any>();
    const b = new Map<string, any>();
    flattenConfig(isPlainObject(current) ? current : {}, "", a);
    flattenConfig(isPlainObject(target) ? target : {}, "", b);
    const keys = Array.from(new Set([...a.keys(), ...b.keys()])).sort((x, y) => x.localeCompare(y));
    const all: ConfigDiffEntry[] = [];
    for (const key of keys) {
        const hasA = a.has(key);
        const hasB = b.has(key);
        const va = a.get(key);
        const vb = b.get(key);
        if (hasA && !hasB) all.push({path: key, kind: "removed", before: shortValue(va), after: "（无）"});
        else if (!hasA && hasB) all.push({path: key, kind: "added", before: "（无）", after: shortValue(vb)});
        else if (JSON.stringify(va) !== JSON.stringify(vb)) all.push({path: key, kind: "changed", before: shortValue(va), after: shortValue(vb)});
    }
    return {entries: all.slice(0, Math.max(1, limit)), total: all.length};
}