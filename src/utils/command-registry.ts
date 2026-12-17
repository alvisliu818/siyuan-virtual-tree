// 插件命令注册表(Commander 核心子集的底座)。
//
// 思源的 Plugin.addCommand 会把命令塞进 this.commands,命令的显示名由插件 i18n 里的
// langKey 翻译决定。这里只做两件事:
//  1) 把 plugin.commands 整理成「可展示、可执行」的清单(命令面板、右键菜单选命令都用它);
//  2) 按 langKey 执行命令,并保证异常不外溢(菜单点一下不该把界面点崩)。
//
// 不缓存:命令是插件启动时一次性注册完的,直读 plugin.commands 最省心,也不会拿旧数据。
export interface PluginCommandInfo {
    langKey: string;
    name: string;
    hotkey: string;
    callback?: (...args: any[]) => any;
}

// 深层模块(文件树菜单等)拿不到 plugin 实例,这里留一个显式注入点。
// 只由 index.ts 的 onload 设一次,不做其他用途。
let commandHost: any = null;

export function setCommandHost(plugin: any): void {
    commandHost = plugin;
}

export function getCommandHost(): any {
    return commandHost;
}

function labelOf(plugin: any, command: any): string {
    const key = String(command?.langKey || "");
    const dict = plugin?.i18n;
    const translated = key && dict ? dict[key] : "";
    // 动态命令（如 Shell 命令）没有写进 i18n，只能靠 addCommand 时带的 langText 显示。
    return String(translated || command?.langText || command?.name || key || "未命名命令");
}

function hotkeyOf(command: any): string {
    // customHotkey 是用户改过的,优先;defaultHotkey 是插件自带的
    return String(command?.customHotkey || command?.hotkey || command?.defaultHotkey || "");
}

/** 列出插件命令(顺序即注册顺序)。 */
export function listPluginCommands(plugin: any): PluginCommandInfo[] {
    const raw = Array.isArray(plugin?.commands) ? plugin.commands : [];
    const seen = new Set<string>();
    const out: PluginCommandInfo[] = [];
    for (const command of raw) {
        const langKey = String(command?.langKey || "");
        if (!langKey || seen.has(langKey)) continue;
        seen.add(langKey);
        out.push({
            langKey,
            name: labelOf(plugin, command),
            hotkey: hotkeyOf(command),
            callback: typeof command?.callback === "function" ? command.callback : undefined,
        });
    }
    return out;
}

/** 按 langKey 执行命令;返回是否真的执行了(命令不存在或没有 callback 时为 false)。 */
export async function runPluginCommand(plugin: any, langKey: string): Promise<boolean> {
    const info = listPluginCommands(plugin).find(item => item.langKey === langKey);
    if (!info?.callback) return false;
    try {
        await info.callback();
        return true;
    } catch (e) {
        console.warn(`[siyuan-virtual-tree] 执行命令失败(${langKey}):`, e);
        return false;
    }
}

/**
 * 模糊匹配:query 的字符按顺序出现在 text 里即算命中。
 * 返回得分(越小越靠前):连续命中权重高,词首命中额外加分;不命中返回 -1。
 */
export function fuzzyScore(text: string, query: string): number {
    const hay = text.toLowerCase();
    const needle = query.toLowerCase().trim();
    if (!needle) return 0;
    let score = 0;
    let pos = 0;
    let lastHit = -2;
    for (const ch of needle) {
        const hit = hay.indexOf(ch, pos);
        if (hit < 0) return -1;
        // 相邻字符连成一段最像用户想的那个词
        score += hit === lastHit + 1 ? 0 : 12;
        // 词首(开头 / 空格 / 斜杠 / 横线之后)命中更值钱
        score += hit === 0 || /[\s\/·\-_（(]/.test(hay[hit - 1] || "") ? 0 : 6;
        lastHit = hit;
        pos = hit + 1;
    }
    // 命中位置越靠前越好,总长度越短越好
    return score + pos / Math.max(1, hay.length) * 4;
}

/** 按模糊得分排序并过滤(命令面板用)。 */
export function rankCommands(commands: PluginCommandInfo[], query: string, aliases?: Record<string, string>): PluginCommandInfo[] {
    const q = query.trim();
    if (!q) return commands.slice();
    const scored: {cmd: PluginCommandInfo; score: number}[] = [];
    for (const cmd of commands) {
        const byName = fuzzyScore(cmd.name, q);
        const byKey = fuzzyScore(cmd.langKey, q);
        const alias = aliases?.[cmd.langKey] || "";
        const byAlias = alias ? fuzzyScore(alias, q) : -1;
        // 名称、langKey 或自定义别名任一命中即可,取得分更好的那个(越小越靠前)
        const score = Math.min(
            byName < 0 ? 999 : byName,
            byKey < 0 ? 999 : byKey + 2,
            byAlias < 0 ? 999 : byAlias + 1,
        );
        if (score >= 999) continue;
        scored.push({cmd, score});
    }
    scored.sort((a, b) => a.score - b.score);
    return scored.map(item => item.cmd);
}
