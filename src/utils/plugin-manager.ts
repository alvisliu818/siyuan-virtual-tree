// 插件管理器（按功能并入 obsidian-my-obsidian/modules/better-manager）。
// 这一层只做数据清洗、筛选与统计，不触碰 SiYuan / DOM API，方便单测与复用。
// 分组、标签、备注和自定义显示名保存在本插件自己的 plugin-manager.json 中，
// 启用/停用交给思源自身的插件入口，不读写其他插件的数据文件。

export interface PluginManagerRecord {
    /** 插件 id（与 data/plugins/<name> 一致）。 */
    id: string;
    /** 自定义显示名；留空使用插件原名。 */
    alias: string;
    /** 分组 id；空 = 未分组。 */
    group: string;
    /** 标签 id 列表。 */
    tags: string[];
    /** 备注（纯文本）。 */
    note: string;
}

export interface PluginManagerGroup {
    id: string;
    name: string;
    color: string;
}

export interface PluginManagerTag {
    id: string;
    name: string;
    color: string;
}

export interface PluginManagerSettings {
    version: 1;
    records: Record<string, PluginManagerRecord>;
    groups: PluginManagerGroup[];
    tags: PluginManagerTag[];
    /** 批量启停前确认。 */
    confirmBatch: boolean;
    /** 列表里显示插件描述。 */
    showDescriptions: boolean;
}

export interface PluginManagerPluginView {
    id: string;
    name: string;
    alias: string;
    description: string;
    author: string;
    version: string;
    url: string;
    iconURL: string;
    /** 仅桌面端可用（参考 better-manager 的 manifest.isDesktopOnly 详情信息）。 */
    isDesktopOnly: boolean;
    enabled: boolean;
    running: boolean;
    /** 本插件自身：只展示信息，不提供启停，避免把自己关掉。 */
    isSelf: boolean;
    group: string;
    tags: string[];
    note: string;
}

export interface PluginManagerFilter {
    query: string;
    status: "all" | "enabled" | "disabled";
    group: string | null;
    tag: string | null;
}

export const PLUGIN_MANAGER_STORAGE_FILE = "plugin-manager.json";

export const DEFAULT_PLUGIN_MANAGER_SETTINGS: PluginManagerSettings = {
    version: 1,
    records: {},
    groups: [],
    tags: [],
    confirmBatch: true,
    showDescriptions: true,
};

const PALETTE = [
    "#6c8ebf",
    "#82b366",
    "#b85450",
    "#d6b656",
    "#9673a6",
    "#d79b00",
    "#5b8ff9",
    "#5ad8a6",
];

export function colorForPluginManagerIndex(index: number): string {
    return PALETTE[Math.abs(index) % PALETTE.length];
}

function text(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of value) {
        const item = text(raw);
        if (!item || seen.has(item)) continue;
        seen.add(item);
        out.push(item);
    }
    return out;
}

function recordOf(raw: unknown, id: string): PluginManagerRecord {
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    return {
        id,
        alias: text(obj.alias),
        group: text(obj.group),
        tags: stringList(obj.tags),
        note: typeof obj.note === "string" ? obj.note : "",
    };
}

function namedColorOf(raw: unknown, index: number): { id: string; name: string; color: string } | null {
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const id = text(obj.id);
    const name = text(obj.name) || id;
    if (!id) return null;
    return {id, name, color: text(obj.color) || colorForPluginManagerIndex(index)};
}

/** 任意来源（旧数据 / 手改 JSON）→ 合法设置；缺字段补默认值。 */
export function sanitizePluginManagerSettings(raw: unknown): PluginManagerSettings {
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const groups: PluginManagerGroup[] = [];
    const groupIds = new Set<string>();
    for (const [index, item] of (Array.isArray(obj.groups) ? obj.groups : []).entries()) {
        const group = namedColorOf(item, index);
        if (!group || groupIds.has(group.id) || groups.length >= 200) continue;
        groupIds.add(group.id);
        groups.push(group);
    }
    const tags: PluginManagerTag[] = [];
    const tagIds = new Set<string>();
    for (const [index, item] of (Array.isArray(obj.tags) ? obj.tags : []).entries()) {
        const tag = namedColorOf(item, index + 3);
        if (!tag || tagIds.has(tag.id) || tags.length >= 300) continue;
        tagIds.add(tag.id);
        tags.push(tag);
    }
    const records: Record<string, PluginManagerRecord> = {};
    const rawRecords =
        obj.records && typeof obj.records === "object" && !Array.isArray(obj.records)
            ? (obj.records as Record<string, unknown>)
            : {};
    for (const [id, value] of Object.entries(rawRecords)) {
        const key = text(id);
        if (!key || Object.keys(records).length >= 1000) continue;
        const record = recordOf(value, key);
        record.group = groupIds.has(record.group) ? record.group : "";
        record.tags = record.tags.filter((tag) => tagIds.has(tag));
        record.note = record.note.slice(0, 4000);
        if (!record.alias && !record.group && record.tags.length === 0 && !record.note) continue;
        records[key] = record;
    }
    return {
        version: 1,
        records,
        groups,
        tags,
        confirmBatch: obj.confirmBatch !== false,
        showDescriptions: obj.showDescriptions !== false,
    };
}

export function pluginManagerDisplayName(plugin: {alias?: string; name?: string; id?: string}): string {
    return plugin.alias || plugin.name || plugin.id || "未命名插件";
}

export function filterPluginManagerPlugins(
    plugins: PluginManagerPluginView[],
    filter: PluginManagerFilter,
): PluginManagerPluginView[] {
    const query = filter.query.trim().toLowerCase();
    return plugins.filter((plugin) => {
        if (filter.status === "enabled" && !plugin.enabled) return false;
        if (filter.status === "disabled" && plugin.enabled) return false;
        if (filter.group !== null && plugin.group !== filter.group) return false;
        if (filter.tag !== null && !plugin.tags.includes(filter.tag)) return false;
        if (!query) return true;
        const haystack = [
            plugin.id,
            plugin.name,
            plugin.alias,
            plugin.author,
            plugin.description,
            plugin.note,
        ]
            .join("\n")
            .toLowerCase();
        return haystack.includes(query);
    });
}

export function countPluginManagerByGroup(plugins: PluginManagerPluginView[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const plugin of plugins) {
        const key = plugin.group || "";
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
}

export function countPluginManagerByTag(plugins: PluginManagerPluginView[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const plugin of plugins) {
        for (const tag of plugin.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return counts;
}

/** 新建分组/标签时把用户输入变成稳定 id（保留中文，只压掉空白与符号）。 */
export function slugifyPluginManagerName(raw: string): string {
    return raw
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/[^\w\u4e00-\u9fff.-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
}

export function uniquePluginManagerName(base: string, taken: Set<string>): string {
    const name = base || "未命名";
    if (!taken.has(name)) return name;
    let index = 2;
    while (taken.has(`${name} ${index}`)) index++;
    return `${name} ${index}`;
}