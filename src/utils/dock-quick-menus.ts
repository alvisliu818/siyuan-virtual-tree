// 停靠栏快速菜单数据模型（ribbon-organizer Quick menus 按功能并入）
// 每个菜单在停靠栏渲染成一个按钮，点击弹出由插件命令与分隔线组成的自定义列表。

export interface DockQuickCommand {
    kind?: "command";
    command: string;
    label: string;
    icon: string;
}

export interface DockQuickSeparator {
    kind: "separator";
}

export type DockQuickEntry = DockQuickCommand | DockQuickSeparator;

export interface DockQuickMenu {
    id: string;
    name: string;
    icon: string;
    entries: DockQuickEntry[];
}

export function isQuickSeparator(entry: DockQuickEntry): entry is DockQuickSeparator {
    return (entry as DockQuickSeparator).kind === "separator";
}

export function uniqueQuickMenuName(base: string, taken: string[]): string {
    const set = new Set(taken);
    let name = base || "快捷菜单";
    for (let n = 2; set.has(name); n++) name = `${base} ${n}`;
    return name;
}

function normalizeEntries(raw: unknown): DockQuickEntry[] {
    if (!Array.isArray(raw)) return [];
    const out: DockQuickEntry[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object") continue;
        const obj = entry as Record<string, unknown>;
        if (obj.kind === "separator") {
            out.push({kind: "separator"});
            continue;
        }
        if (typeof obj.command !== "string" || !obj.command.trim()) continue;
        out.push({
            kind: "command",
            command: obj.command.trim(),
            label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 80) : obj.command.trim(),
            icon: typeof obj.icon === "string" ? obj.icon.slice(0, 24) : "",
        });
    }
    return out;
}

/** 规整持久化数据：丢弃非法菜单/条目，补 id，重名自动加序号。 */
export function normalizeQuickMenus(raw: unknown): DockQuickMenu[] {
    if (!Array.isArray(raw)) return [];
    const out: DockQuickMenu[] = [];
    const taken: string[] = [];
    const ids = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const m = item as Record<string, unknown>;
        if (typeof m.name !== "string" || !m.name.trim()) continue;
        const name = uniqueQuickMenuName(m.name.trim().slice(0, 32), taken);
        taken.push(name);
        let id = typeof m.id === "string" && m.id.trim() ? m.id.trim() : "";
        if (!id || ids.has(id)) id = `qm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        ids.add(id);
        out.push({
            id,
            name,
            icon: typeof m.icon === "string" && m.icon.trim() ? m.icon.trim().slice(0, 24) : "⚡",
            entries: normalizeEntries(m.entries),
        });
    }
    return out;
}

/** 去掉相邻重复分隔线，以及开头/结尾分隔线；没有命令时列表为空。 */
export function normalizeQuickMenuEntries(entries: DockQuickEntry[]): DockQuickEntry[] {
    const out: DockQuickEntry[] = [];
    for (const entry of entries) {
        if (isQuickSeparator(entry)) {
            const last = out[out.length - 1];
            if (!last || isQuickSeparator(last)) continue;
        }
        out.push(entry);
    }
    while (out.length && isQuickSeparator(out[out.length - 1])) out.pop();
    return out.some(e => !isQuickSeparator(e)) ? out : [];
}

export function cloneQuickMenus(menus: DockQuickMenu[]): DockQuickMenu[] {
    return menus.map(m => ({
        ...m,
        entries: m.entries.map(e => isQuickSeparator(e) ? {kind: "separator"} : {...e}),
    }));
}