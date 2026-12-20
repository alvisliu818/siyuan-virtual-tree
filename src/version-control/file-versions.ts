// 文件版本控制存储
// 持久化:工作空间 /external/siyuan-virtual-tree/file-versions.json(见 utils/local-state.ts)
// 放在 /external:本地可读、不参与官方云同步、写盘不触发插件重载。
//
// 为什么用独立文件而不是塞进 EditorConfig:
//   saveSettings 是整体覆写 this.config(见 index.ts 注释),版本历史这种列表型
//   大体积数据放配置里,一次设置保存就会被冲掉 —— 学 tags/tag-store.ts / open-with-store.ts
//   用独立文件 + 内存缓存。
//
// 快照时机:
//   - model-manager 的 saveModel 在落盘**前**调用 recordVersion,把上次落盘的内容
//     (lastSavedMap,即"修改前的磁盘内容")存为一条历史版本;
//   - 手动「保存当前版本」、恢复前自动备份、定时自动快照、关闭页签时快照都走同一存储。

import type {Plugin} from "siyuan";
import {loadLocalStateJsonMigrated, saveLocalStateJson} from "../utils/local-state";

const STORAGE_KEY = "file-versions.json";
const SETTINGS_KEY = "file-version-settings.json";
const DATA_VERSION = 2;

export type FileVersionKind = "auto" | "manual" | "autosave" | "pre-restore" | "write" | "write-pre";
export type VersionGroupBy = "none" | "day" | "week" | "month" | "year";

// 逐文件版本设置(save-control per-file settings);未设置字段继承全局
export interface FileVersionPerFileSettings {
    keepCount?: number;          // 覆盖全局保留条数;0 = 关闭此文件版本
    autoSaveMinutes?: number;    // 覆盖全局定时快照间隔(分钟);0 = 关闭此文件定时快照
    snapshotOnClose?: boolean;   // 覆盖全局关闭页签快照
    maxAutoVersions?: number;    // 只限制「定时自动快照」条数;0 = 不限
    groupBy?: VersionGroupBy;    // 历史列表默认分组
}

export interface EffectiveVersionSettings {
    keepCount: number;
    autoSaveMinutes: number;
    snapshotOnClose: boolean;
    maxAutoVersions: number;
    groupBy?: VersionGroupBy;
    overridden: boolean;
}

// 单条历史版本
export interface FileVersion {
    time: number;          // 快照时间(ms 时间戳,同文件内唯一)
    size: number;          // 内容长度(字符数,粗略大小)
    content: string;       // 完整内容
    label?: string;        // 自定义标签/名称
    favorite?: boolean;    // 收藏(不受自动版本保留数淘汰)
    kind?: FileVersionKind; // auto=保存前 / manual=手动 / autosave=定时 / pre-restore=恢复前备份
}

export interface FileVersionSaveOptions {
    label?: string;
    favorite?: boolean;
    kind?: FileVersionKind;
    force?: boolean;       // 即使与最新版本内容相同也保存
    ignoreFilter?: boolean; // 跳过敏捷扩展名过滤(手动/恢复备份用)
}

interface FileVersionsData {
    version: number;
    files: Record<string, FileVersion[]>;
}

// 内存缓存(最新在前);未加载完成时为空,recordVersion 照常入缓存,
// 加载完成后下一次快照起正常 —— 插件 onload 极早,实际不会有窗口期问题
let cached: FileVersionsData = {version: DATA_VERSION, files: {}};
let saver: ((data: FileVersionsData) => Promise<void>) | null = null;
// 每文件保留的自动历史条数;0 = 关闭版本控制(设置面板写入)
let keepCount = 10;
// 自动记录版本的文件扩展名白名单;null = 不限制(全部文本文件)
let allowedExts: Set<string> | null = null;
// 关闭页签时是否把未保存内容存成一条快照(设置面板写入)
let snapshotOnClose = false;
// 定时自动快照全局间隔(分钟)与定时快照单独保留条数;0 分别表示关闭/不限
let globalAutoSaveMinutes = 0;
let globalMaxAutoVersions = 0;
// 写盘自动版本(参考 save-control autoVersion):每次落盘成功记一条「写盘」版本,
// 首次写盘前补记磁盘基线「写盘前」。写盘版本各自最多保留 N 条(1-50,默认 10)。
let globalVersionOnWriteEnabled = true;
let globalMaxOnWriteVersions = 10;
// 逐文件设置(path -> settings),持久化到 /external 下独立文件
let perFileSettings: Record<string, FileVersionPerFileSettings> = {};
let settingsSaver: ((data: {version: number; files: Record<string, FileVersionPerFileSettings>}) => Promise<void>) | null = null;
let settingsPersistTimer: number | undefined;
let versionsLoaded = false;
let persistTimer: number | undefined;

// 总体积兜底:所有历史内容加起来超过这个值就丢最老的,
// 防止大文件高频编辑把版本文件撑到几百 MB 拖垮思源同步
const MAX_TOTAL_CHARS = 32 * 1024 * 1024;

function normalizeKind(raw: unknown): FileVersionKind {
    if (raw === "manual" || raw === "autosave" || raw === "pre-restore" || raw === "write" || raw === "write-pre") return raw;
    return "auto";
}

function normalizeVersion(raw: any): FileVersion | null {
    if (!raw || typeof raw !== "object") return null;
    const content = typeof raw.content === "string" ? raw.content : "";
    let time = Number(raw.time);
    if (!Number.isFinite(time) || time <= 0) time = Date.now();
    const v: FileVersion = {
        time,
        size: content.length,
        content,
        kind: normalizeKind(raw.kind),
    };
    const label = typeof raw.label === "string" ? raw.label.replace(/[\r\n]+/g, " ").trim().slice(0, 120) : "";
    if (label) v.label = label;
    if (raw.favorite === true) v.favorite = true;
    return v;
}

function normalizeFiles(raw: any): Record<string, FileVersion[]> {
    const files: Record<string, FileVersion[]> = {};
    if (!raw || typeof raw !== "object") return files;
    for (const [path, list] of Object.entries<any>(raw)) {
        if (!path || !Array.isArray(list)) continue;
        const seen = new Set<number>();
        const out: FileVersion[] = [];
        for (const item of list) {
            const v = normalizeVersion(item);
            if (!v) continue;
            // 同文件 time 保证唯一(旧数据/导入数据可能撞车)
            while (seen.has(v.time)) v.time += 1;
            seen.add(v.time);
            out.push(v);
        }
        out.sort((a, b) => b.time - a.time);
        if (out.length) files[path] = out;
    }
    return files;
}

function persist(): void {
    if (!saver) return;
    if (persistTimer !== undefined) window.clearTimeout(persistTimer);
    persistTimer = window.setTimeout(() => {
        persistTimer = undefined;
        saver!(cached).catch(() => {
            // 保存失败时仍保留内存数据,避免本次会话丢失;不打断用户
        });
    }, 800);
}

function isProtectedVersion(v: FileVersion): boolean {
    return v.favorite === true || v.kind === "manual" || v.kind === "pre-restore";
}

const GROUP_BY_VALUES: VersionGroupBy[] = ["none", "day", "week", "month", "year"];

function normalizeGroupBy(raw: unknown): VersionGroupBy | undefined {
    return GROUP_BY_VALUES.includes(raw as VersionGroupBy) ? raw as VersionGroupBy : undefined;
}

function normalizePerFileRule(raw: any): FileVersionPerFileSettings {
    const out: FileVersionPerFileSettings = {};
    if (!raw || typeof raw !== "object") return out;
    if (raw.keepCount !== undefined && raw.keepCount !== null && raw.keepCount !== "") {
        const n = Number(raw.keepCount);
        if (Number.isFinite(n)) out.keepCount = Math.max(0, Math.min(9999, Math.floor(n)));
    }
    if (raw.autoSaveMinutes !== undefined && raw.autoSaveMinutes !== null && raw.autoSaveMinutes !== "") {
        const n = Number(raw.autoSaveMinutes);
        if (Number.isFinite(n)) out.autoSaveMinutes = Math.max(0, Math.min(1440, Math.floor(n)));
    }
    if (typeof raw.snapshotOnClose === "boolean") out.snapshotOnClose = raw.snapshotOnClose;
    if (raw.maxAutoVersions !== undefined && raw.maxAutoVersions !== null && raw.maxAutoVersions !== "") {
        const n = Number(raw.maxAutoVersions);
        if (Number.isFinite(n)) out.maxAutoVersions = Math.max(0, Math.min(9999, Math.floor(n)));
    }
    const g = normalizeGroupBy(raw.groupBy);
    if (g) out.groupBy = g;
    return out;
}

function normalizeSettingsMap(raw: any): Record<string, FileVersionPerFileSettings> {
    const out: Record<string, FileVersionPerFileSettings> = {};
    const files = raw && typeof raw === "object" && raw.files && typeof raw.files === "object" ? raw.files : raw;
    if (!files || typeof files !== "object") return out;
    for (const [path, rule] of Object.entries<any>(files)) {
        if (!path) continue;
        const normalized = normalizePerFileRule(rule);
        if (Object.keys(normalized).length) out[path] = normalized;
    }
    return out;
}

function persistSettings(): void {
    if (!settingsSaver) return;
    if (settingsPersistTimer !== undefined) window.clearTimeout(settingsPersistTimer);
    settingsPersistTimer = window.setTimeout(() => {
        settingsPersistTimer = undefined;
        settingsSaver!({version: 1, files: perFileSettings}).catch(() => {
            // 保存失败时保留内存设置
        });
    }, 300);
}

function resolveEffective(path: string): EffectiveVersionSettings {
    const o = perFileSettings[path] || {};
    return {
        keepCount: o.keepCount ?? keepCount,
        autoSaveMinutes: o.autoSaveMinutes ?? globalAutoSaveMinutes,
        snapshotOnClose: o.snapshotOnClose ?? snapshotOnClose,
        maxAutoVersions: o.maxAutoVersions ?? globalMaxAutoVersions,
        groupBy: o.groupBy,
        overridden: Object.keys(o).length > 0,
    };
}

export function getEffectiveVersionSettings(path: string): EffectiveVersionSettings {
    return resolveEffective(path);
}

export function getVersionPerFileSettings(path: string): FileVersionPerFileSettings {
    return {...(perFileSettings[path] || {})};
}

export function getVersionPerFileGroupBy(path: string): VersionGroupBy | undefined {
    return perFileSettings[path]?.groupBy;
}

export function getAllVersionPerFileSettings(): Record<string, FileVersionPerFileSettings> {
    const out: Record<string, FileVersionPerFileSettings> = {};
    for (const [path, rule] of Object.entries(perFileSettings)) out[path] = {...rule};
    return out;
}

// 设置或更新逐文件规则;空字段/null 删除覆盖并回到继承
export function setVersionPerFileSettings(path: string, patch: Partial<FileVersionPerFileSettings> | null): FileVersionPerFileSettings {
    if (!path) return {};
    const prev = perFileSettings[path] || {};
    const merged: any = {...prev};
    for (const key of ["keepCount", "autoSaveMinutes", "snapshotOnClose", "maxAutoVersions", "groupBy"] as const) {
        if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
            const val = (patch as any)[key];
            if (val === null || val === undefined || val === "") delete merged[key];
            else merged[key] = val;
        }
    }
    const normalized = normalizePerFileRule(merged);
    if (Object.keys(normalized).length) perFileSettings[path] = normalized;
    else delete perFileSettings[path];
    if (cached.files[path]) trimFile(path);
    persistSettings();
    return {...(perFileSettings[path] || {})};
}

export function clearVersionPerFileSettings(path: string): boolean {
    if (!path || !perFileSettings[path]) return false;
    delete perFileSettings[path];
    persistSettings();
    return true;
}

export function hasVersionAutoSaveIntervals(): boolean {
    if (globalAutoSaveMinutes > 0) return true;
    return Object.values(perFileSettings).some(rule => (rule.autoSaveMinutes ?? 0) > 0);
}

function totalChars(): number {
    let total = 0;
    for (const list of Object.values(cached.files)) {
        for (const v of list) total += v.content.length;
    }
    return total;
}

function removeVersion(path: string, time: number): boolean {
    const list = cached.files[path];
    if (!list) return false;
    const idx = list.findIndex(v => v.time === time);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (!list.length) delete cached.files[path];
    return true;
}

function enforceTotalLimit(): void {
    let total = totalChars();
    if (total <= MAX_TOTAL_CHARS) return;
    const entries: Array<{path: string; v: FileVersion}> = [];
    for (const [path, list] of Object.entries(cached.files)) {
        for (const v of list) entries.push({path, v});
    }
    entries.sort((a, b) => a.v.time - b.v.time);
    // 先丢最老的普通自动版本,再丢手动/备份/收藏,避免收藏项先被挤掉
    for (const e of entries) {
        if (total <= MAX_TOTAL_CHARS) break;
        if (isProtectedVersion(e.v)) continue;
        if (removeVersion(e.path, e.v.time)) total -= e.v.content.length;
    }
    for (const e of entries) {
        if (total <= MAX_TOTAL_CHARS) break;
        if (removeVersion(e.path, e.v.time)) total -= e.v.content.length;
    }
}

function trimFile(path: string): void {
    const list = cached.files[path];
    if (!list || !list.length) return;
    list.sort((a, b) => b.time - a.time);
    const eff = resolveEffective(path);
    if (eff.keepCount <= 0) {
        delete cached.files[path];
        return;
    }
    // 先按逐文件/全局 maxAutoVersions 单独限制「定时快照」，再限制「写盘/写盘前」各自条数，最后按总保留数限制所有非保护版本
    let filtered = list;
    if (eff.maxAutoVersions > 0) {
        let autoSnapCount = 0;
        filtered = filtered.filter(v => {
            if (v.kind !== "autosave" || isProtectedVersion(v)) return true;
            autoSnapCount++;
            return autoSnapCount <= eff.maxAutoVersions;
        });
    }
    let writeCount = 0;
    let writePreCount = 0;
    const onWriteLimit = clampVersionMaxOnWriteVersions(globalMaxOnWriteVersions);
    filtered = filtered.filter(v => {
        if (v.kind === "write") {
            writeCount++;
            return writeCount <= onWriteLimit;
        }
        if (v.kind === "write-pre") {
            writePreCount++;
            return writePreCount <= onWriteLimit;
        }
        return true;
    });
    let autoCount = 0;
    const kept: FileVersion[] = [];
    for (const v of filtered) {
        if (isProtectedVersion(v)) {
            kept.push(v);
            continue;
        }
        if (autoCount < eff.keepCount) {
            autoCount++;
            kept.push(v);
        }
    }
    if (kept.length) cached.files[path] = kept;
    else delete cached.files[path];
}

function nextTimeFor(path: string): number {
    const list = cached.files[path] || [];
    let max = 0;
    for (const v of list) if (v.time > max) max = v.time;
    return Math.max(Date.now(), max + 1);
}

function extOf(path: string): string {
    const name = String(path || "").replace(/\\/g, "/").split("/").pop() || "";
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function isAllowedForAuto(path: string): boolean {
    if (!allowedExts) return true;
    const ext = extOf(path);
    if (ext === "md" || ext === "markdown") return true;
    return allowedExts.has(ext);
}

function addVersion(path: string, content: string, opts: FileVersionSaveOptions = {}): FileVersion | null {
    if (!path || resolveEffective(path).keepCount <= 0) return null;
    const text = String(content ?? "");
    const list = cached.files[path] || [];
    const label = String(opts.label ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    if (!opts.force && list.length > 0 && list[0].content === text) return null;
    const v: FileVersion = {
        time: nextTimeFor(path),
        size: text.length,
        content: text,
        kind: opts.kind || "auto",
    };
    if (label) v.label = label;
    if (opts.favorite === true) v.favorite = true;
    list.unshift(v);
    cached.files[path] = list;
    trimFile(path);
    enforceTotalLimit();
    persist();
    return cached.files[path]?.find(x => x.time === v.time) || v;
}

// 插件 onload 时调用:接入持久化并加载历史数据
export async function initFileVersions(
    plugin: {loadData(key: string): Promise<any>; saveData(key: string, data: any): Promise<void>},
): Promise<void> {
    // 版本历史属于本机数据(体积大、且没必要跨设备同步),写到工作空间 /external 下
    saver = (data) => saveLocalStateJson(STORAGE_KEY, data);
    settingsSaver = (data) => saveLocalStateJson(SETTINGS_KEY, data);
    try {
        const raw = await loadLocalStateJsonMigrated(plugin, STORAGE_KEY);
        // 坑:文件从未保存过时 loadData 返回空串而不是 null,必须安全解析
        if (raw && typeof raw === "object" && raw.files && typeof raw.files === "object") {
            cached = {version: DATA_VERSION, files: normalizeFiles(raw.files)};
        } else {
            cached = {version: DATA_VERSION, files: {}};
        }
    } catch {
        // 首次使用/数据损坏:从空数据开始
        cached = {version: DATA_VERSION, files: {}};
    }
    try {
        const rawSettings = await loadLocalStateJsonMigrated(plugin, SETTINGS_KEY);
        perFileSettings = normalizeSettingsMap(rawSettings);
    } catch {
        perFileSettings = {};
    }
    versionsLoaded = true;
    for (const path of Object.keys(cached.files)) trimFile(path);
}

// 设置每文件保留的历史条数(0=关闭并清空已有历史);设置面板保存时调用
export function setVersionKeepCount(n: number): void {
    keepCount = Math.max(0, Math.floor(Number(n)) || 0);
    if (!versionsLoaded) return; // 未加载完时由 initFileVersions 在读取逐文件规则后统一裁剪
    for (const path of Object.keys(cached.files)) trimFile(path);
}

// 设置自动记录版本的文件扩展名白名单:逗号/分号/空白分隔;留空 = 全部文本文件
export function setVersionAllowedExtensions(raw: string | null | undefined): void {
    const parts = String(raw ?? "")
        .split(/[,，;；\s]+/)
        .map(s => s.trim().replace(/^\.+/, "").toLowerCase())
        .filter(Boolean);
    allowedExts = parts.length ? new Set(parts) : null;
}

// 关闭页签时是否把未保存内容存为版本快照(全局)
export function setVersionSnapshotOnClose(value: boolean): void {
    snapshotOnClose = value === true;
}

export function setVersionAutoSaveMinutes(minutes: number): void {
    globalAutoSaveMinutes = Math.max(0, Math.min(1440, Math.floor(Number(minutes)) || 0));
}

export function setVersionMaxAutoVersions(n: number): void {
    globalMaxAutoVersions = Math.max(0, Math.min(9999, Math.floor(Number(n)) || 0));
    for (const path of Object.keys(cached.files)) trimFile(path);
}

export function clampVersionMaxOnWriteVersions(n: number): number {
    if (!Number.isFinite(n)) return 10;
    return Math.min(50, Math.max(1, Math.trunc(n)));
}

// 写盘自动版本开关(参考 save-control versionOnWriteEnabled);关闭后回退旧的「保存前」记录逻辑
export function setVersionOnWriteEnabled(value: boolean): void {
    globalVersionOnWriteEnabled = value === true;
}

export function isVersionOnWriteEnabled(): boolean {
    return globalVersionOnWriteEnabled;
}

// 「写盘」「写盘前」各自最多保留 N 条(1-50,默认 10)
export function setVersionMaxOnWriteVersions(n: number): void {
    globalMaxOnWriteVersions = clampVersionMaxOnWriteVersions(Number(n));
    for (const path of Object.keys(cached.files)) trimFile(path);
}

export function isVersionPathAllowed(path: string): boolean {
    return isAllowedForAuto(path);
}

export function hasAnyVersions(path: string): boolean {
    return (cached.files[path]?.length || 0) > 0;
}

export function isVersionSnapshotOnClose(path?: string): boolean {
    if (path) return resolveEffective(path).snapshotOnClose;
    return snapshotOnClose;
}

// 逐文件判断是否在关闭页签时留快照
export function shouldSnapshotOnClose(path: string): boolean {
    return resolveEffective(path).snapshotOnClose;
}

// 记录"修改前"的版本。oldContent = 本次保存前磁盘上的内容。
// 与上一条相同(连续重复保存,内容没变)不记录;生效保留数为 0 时忽略。
export function recordVersion(path: string, oldContent: string, opts: FileVersionSaveOptions = {}): boolean {
    if (!path || resolveEffective(path).keepCount <= 0) return false;
    if (!opts.ignoreFilter && !opts.force && !isAllowedForAuto(path)) return false;
    return addVersion(path, oldContent, opts) !== null;
}

// 手动保存当前内容为一条命名版本(不受自动保留数淘汰,但仍受总体积兜底)
export function saveVersionNow(path: string, content: string, label = "手动保存"): FileVersion | null {
    if (!path || resolveEffective(path).keepCount <= 0) return null;
    return addVersion(path, content, {kind: "manual", label: label || "手动保存", force: true, ignoreFilter: true});
}

// 重命名某条版本的标签(留空 = 清除标签)
export function updateVersionLabel(path: string, time: number, label: string): boolean {
    const list = cached.files[path];
    const v = list?.find(x => x.time === time);
    if (!v) return false;
    const clean = String(label ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    if (clean) v.label = clean;
    else delete v.label;
    persist();
    return true;
}

// 切换收藏;收藏项不会按自动版本保留数淘汰
export function toggleVersionFavorite(path: string, time: number): boolean | null {
    const v = cached.files[path]?.find(x => x.time === time);
    if (!v) return null;
    v.favorite = !v.favorite;
    if (!v.favorite) delete v.favorite;
    persist();
    return v.favorite === true;
}

// 某文件的历史版本(最新在前);返回副本,调用方改不动缓存
export function getVersions(path: string): FileVersion[] {
    return (cached.files[path] || []).map(v => ({...v}));
}

function normVersionPath(p: string): string {
    return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// 有本地历史版本的文件路径;isDir=true 时按目录前缀筛选,按最新版本时间倒序
export function getVersionedPaths(prefix?: string, isDir = false): string[] {
    const root = prefix ? normVersionPath(prefix) : "";
    const paths = Object.keys(cached.files).filter(p => {
        const list = cached.files[p];
        if (!list || list.length === 0) return false;
        if (!root) return true;
        const key = normVersionPath(p);
        return isDir ? key === root || key.startsWith(root + "/") : key === root;
    });
    return paths.sort((a, b) => (cached.files[b][0]?.time || 0) - (cached.files[a][0]?.time || 0));
}

// 库记录/维护运营中心用:本地版本文件数、总版本数、最近版本时间
export function getVersionStats(): {files: number; versions: number; latestAt: number} {
    let files = 0;
    let versions = 0;
    let latestAt = 0;
    for (const list of Object.values(cached.files)) {
        if (!Array.isArray(list) || list.length === 0) continue;
        files++;
        versions += list.length;
        if (list[0]?.time && list[0].time > latestAt) latestAt = list[0].time;
    }
    return {files, versions, latestAt};
}

// 统计某目录下有历史版本的文件数(供文件夹历史入口提示)
export function countVersionedFilesUnder(dir: string): number {
    return getVersionedPaths(dir, true).length;
}

// 清空某文件的全部历史
export function clearVersions(path: string): void {
    if (cached.files[path]) {
        delete cached.files[path];
        persist();
    }
}

// 删除某文件历史里指定时间戳的版本，返回删除条数
export function deleteVersions(path: string, times: number[]): number {
    const list = cached.files[path];
    if (!list || list.length === 0) return 0;
    const selected = new Set(times.map(Number));
    const kept = list.filter(v => !selected.has(v.time));
    const removed = list.length - kept.length;
    if (removed <= 0) return 0;
    if (kept.length > 0) cached.files[path] = kept;
    else delete cached.files[path];
    persist();
    return removed;
}

// 导出当前文件全部历史(可直接下载为 JSON)
export function exportVersions(path: string): {
    format: string;
    version: number;
    path: string;
    exportedAt: string;
    versions: FileVersion[];
} {
    return {
        format: "siyuan-virtual-tree-file-versions",
        version: 1,
        path,
        exportedAt: new Date().toISOString(),
        versions: getVersions(path),
    };
}

// 导入版本 JSON(支持 {versions:[...]} 或直接数组);合并去重后按时间倒序保存
export function importVersions(
    path: string,
    raw: string | object | any[],
): {imported: number; skipped: number} {
    let data: any = raw;
    if (typeof raw === "string") {
        try {
            data = JSON.parse(raw);
        } catch {
            return {imported: 0, skipped: 0};
        }
    }
    const list: any[] = Array.isArray(data) ? data : (Array.isArray(data?.versions) ? data.versions : []);
    if (!path || !list.length) return {imported: 0, skipped: 0};
    const current = cached.files[path] || [];
    const usedTimes = new Set(current.map(v => v.time));
    const existingKeys = new Set(current.map(v => `${v.time}\u0000${v.content}`));
    let maxTime = 0;
    for (const v of current) if (v.time > maxTime) maxTime = v.time;
    let imported = 0;
    let skipped = 0;
    for (const item of list) {
        const v = normalizeVersion(item);
        if (!v) {
            skipped++;
            continue;
        }
        // 导入条目默认按手动版本保留,避免被自动保留数立即淘汰
        if (!item || typeof item !== "object" || item.kind == null) v.kind = "manual";
        const key = `${v.time}\u0000${v.content}`;
        if (existingKeys.has(key)) {
            skipped++;
            continue;
        }
        if (usedTimes.has(v.time)) {
            v.time = Math.max(Date.now(), maxTime + 1);
        }
        usedTimes.add(v.time);
        if (v.time > maxTime) maxTime = v.time;
        current.push(v);
        existingKeys.add(key);
        imported++;
    }
    if (imported > 0) {
        current.sort((a, b) => b.time - a.time);
        cached.files[path] = current;
        trimFile(path);
        enforceTotalLimit();
        persist();
    }
    return {imported, skipped};
}

function mergeVersionLists(target: FileVersion[], incoming: FileVersion[]): FileVersion[] {
    const out = target.map(v => ({...v}));
    const keys = new Set(out.map(v => `${v.time}\u0000${v.content}`));
    let maxTime = out.reduce((m, v) => Math.max(m, v.time), 0);
    for (const v of incoming) {
        const copy = {...v};
        if (keys.has(`${copy.time}\u0000${copy.content}`)) continue;
        if (out.some(x => x.time === copy.time)) copy.time = Math.max(Date.now(), maxTime + 1);
        if (copy.time > maxTime) maxTime = copy.time;
        out.push(copy);
        keys.add(`${copy.time}\u0000${copy.content}`);
    }
    out.sort((a, b) => b.time - a.time);
    return out;
}

// 文件/文件夹重命名或移动后，把历史版本与逐文件设置迁到新路径（目录按前缀递归）
export function renameVersionTracking(oldPath: string, newPath: string, isDir = false): number {
    const from = String(oldPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const to = String(newPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!from || !to || from === to) return 0;
    const fromKey = from.toLowerCase();
    let moved = 0;
    // 先迁移逐文件设置
    for (const key of Object.keys(perFileSettings)) {
        const norm = normVersionPath(key);
        const isMatch = isDir ? norm === fromKey || norm.startsWith(fromKey + "/") : norm === fromKey;
        if (!isMatch) continue;
        const suffix = norm.slice(fromKey.length).replace(/^\//, "");
        const newKey = suffix ? `${to}/${suffix}` : to;
        if (newKey !== key) {
            perFileSettings[newKey] = {...(perFileSettings[newKey] || {}), ...perFileSettings[key]};
            delete perFileSettings[key];
            persistSettings();
        }
    }
    // 再迁移历史版本
    for (const key of Object.keys(cached.files)) {
        const norm = normVersionPath(key);
        const isMatch = isDir ? norm === fromKey || norm.startsWith(fromKey + "/") : norm === fromKey;
        if (!isMatch) continue;
        const suffix = norm.slice(fromKey.length).replace(/^\//, "");
        const newKey = suffix ? `${to}/${suffix}` : to;
        const list = cached.files[key];
        if (newKey === key) {
            delete cached.files[key];
            cached.files[newKey] = list;
        } else {
            cached.files[newKey] = mergeVersionLists(cached.files[newKey] || [], list || []);
            delete cached.files[key];
        }
        trimFile(newKey);
        moved += list?.length || 0;
    }
    if (moved > 0) persist();
    return moved;
}

// 文件/文件夹删除后清理其历史版本与逐文件设置；返回清理的版本条数
export function deleteVersionTracking(path: string, isDir = false): number {
    const target = normVersionPath(path);
    if (!target) return 0;
    let removed = 0;
    for (const key of Object.keys(cached.files)) {
        const norm = normVersionPath(key);
        const isMatch = isDir ? norm === target || norm.startsWith(target + "/") : norm === target;
        if (!isMatch) continue;
        removed += cached.files[key]?.length || 0;
        delete cached.files[key];
    }
    let settingsChanged = false;
    for (const key of Object.keys(perFileSettings)) {
        const norm = normVersionPath(key);
        const isMatch = isDir ? norm === target || norm.startsWith(target + "/") : norm === target;
        if (!isMatch) continue;
        delete perFileSettings[key];
        settingsChanged = true;
    }
    if (removed > 0) persist();
    if (settingsChanged) persistSettings();
    return removed;
}

// 供类型检查:与 Plugin 的 loadData/saveData 兼容
export type FileVersionsPlugin = Pick<Plugin, "loadData" | "saveData">;