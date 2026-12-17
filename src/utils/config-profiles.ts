// 配置方案（Obsidian config-profiles 的思源移植）。
// 一套方案 = 当前插件主配置(STORAGE_CONFIG)的完整快照；存插件数据 `config-profiles.json`。
// 只保存本插件配置，不碰思源全局设置与其他插件数据。
import type {Plugin} from "siyuan";
import {parseStoredData} from "./stored-data";

export const CONFIG_PROFILES_STORAGE = "config-profiles.json";

export interface ConfigProfile {
    id: string;
    name: string;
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

export function addProfile(store: ConfigProfilesStore, name: string, config: Record<string, any>): ConfigProfile {
    const now = Date.now();
    const profile: ConfigProfile = {
        id: newId(),
        name: String(name || "").trim().slice(0, 80) || "未命名方案",
        createdAt: now,
        updatedAt: now,
        config: JSON.parse(JSON.stringify(config || {})),
    };
    store.profiles.push(profile);
    return profile;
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

export function parseImportedProfile(raw: string): {name: string; config: Record<string, any>} | null {
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        if (parsed.config && typeof parsed.config === "object" && !Array.isArray(parsed.config)) {
            return {name: String(parsed.name || "导入方案").trim().slice(0, 80) || "导入方案", config: parsed.config};
        }
        // 也接受直接粘贴整份配置对象
        return {name: String(parsed.name || "导入方案").trim().slice(0, 80) || "导入方案", config: parsed};
    } catch {
        return null;
    }
}

export function exportProfileJson(name: string, config: Record<string, any>): string {
    return JSON.stringify({name, config}, null, 2);
}