// Commander 宏：把多个插件命令与延时串成一条可直接执行的序列。
// 宏保存在 command-palette.json 的 macros 字段里；保存后自动注册为插件命令，
// 因此也能像普通命令一样在命令面板搜索、置顶、隐藏、绑定快捷键/别名。
import {showMessage} from "siyuan";
import {listPluginCommands, runPluginCommand} from "./command-registry";
import {
    MACRO_COMMAND_PREFIX,
    loadPalettePrefs,
    reloadCommandHotkeys,
    sanitizeMacros,
    savePalettePrefs,
    type MacroDef,
} from "./command-hotkeys";

const MAX_MACRO_DEPTH = 3;

export interface MacroRunResult {
    ok: boolean;
    error?: string;
    missing?: string[];
}

export function newMacroId(): string {
    return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function macroCommandKey(id: string): string {
    return `${MACRO_COMMAND_PREFIX}${id}`;
}

export function isMacroCommandKey(langKey: string): boolean {
    return String(langKey || "").startsWith(MACRO_COMMAND_PREFIX);
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => window.setTimeout(resolve, Math.max(0, ms)));
}

export async function loadMacros(): Promise<MacroDef[]> {
    const prefs = await loadPalettePrefs();
    return prefs.macros;
}

/** 保存宏列表并同步动态命令 + 快捷键监听。 */
export async function saveMacros(plugin: any, macros: MacroDef[]): Promise<MacroDef[]> {
    const prefs = await loadPalettePrefs();
    prefs.macros = sanitizeMacros(macros);
    await savePalettePrefs(prefs);
    await syncMacroCommands(plugin);
    try {
        await reloadCommandHotkeys(plugin);
    } catch {
        // 快捷键刷新失败不影响宏保存
    }
    return prefs.macros;
}

/**
 * 把当前宏列表同步到 plugin.commands：
 * - 已有同 langKey 的命令原地更新（改名不会丢自定义快捷键/置顶/别名）；
 * - 已删除宏的命令从 plugin.commands 移除；
 * - 新宏通过 plugin.addCommand 注册，显示名用 langText（无需写进 i18n）。
 */
export async function syncMacroCommands(plugin: any): Promise<MacroDef[]> {
    const macros = await loadMacros();
    const commands: any[] = Array.isArray(plugin?.commands) ? plugin.commands : [];
    const byKey = new Map<string, any>();
    for (const cmd of commands) {
        const key = String(cmd?.langKey || "");
        if (isMacroCommandKey(key)) byKey.set(key, cmd);
    }
    const keep = new Set(macros.map(m => macroCommandKey(m.id)));
    for (let i = commands.length - 1; i >= 0; i--) {
        const key = String(commands[i]?.langKey || "");
        if (isMacroCommandKey(key) && !keep.has(key)) commands.splice(i, 1);
    }
    for (const macro of macros) {
        const key = macroCommandKey(macro.id);
        const callback = () => {
            void executeMacroById(plugin, macro.id).then(result => {
                if (!result.ok) {
                    const reason = result.error || (result.missing?.length ? `找不到命令：${result.missing.join("、")}` : "执行失败");
                    showMessage(`宏「${macro.name}」${reason}`, 3500, "error");
                }
            });
        };
        const existing = byKey.get(key) || commands.find(cmd => String(cmd?.langKey || "") === key);
        if (existing) {
            existing.langText = macro.name;
            existing.callback = callback;
            continue;
        }
        if (typeof plugin?.addCommand === "function") {
            plugin.addCommand({
                langKey: key,
                langText: macro.name,
                hotkey: "",
                callback,
            });
        }
    }
    return macros;
}

/**
 * 执行一个宏；延时用 setTimeout 串行等待。
 * 支持宏中引用另一个宏（最多 3 层），并阻止直接/间接自引用。
 */
export async function executeMacroById(
    plugin: any,
    id: string,
    depth = 0,
    stack: Set<string> = new Set(),
): Promise<MacroRunResult> {
    if (depth > MAX_MACRO_DEPTH) return {ok: false, error: "宏嵌套层数过深，已停止"};
    if (stack.has(id)) return {ok: false, error: "存在循环引用，已停止"};
    const macros = await loadMacros();
    const macro = macros.find(m => m.id === id);
    if (!macro) return {ok: false, error: "宏不存在或已被删除"};
    stack.add(id);
    const missing: string[] = [];
    try {
        for (const step of macro.steps) {
            if (step.type === "delay") {
                await sleep(step.ms);
                continue;
            }
            if (step.type === "loop") {
                const times = Math.max(1, Math.min(100, Math.round(step.times || 1)));
                for (let i = 0; i < times; i++) {
                    if (isMacroCommandKey(step.langKey)) {
                        const childId = step.langKey.slice(MACRO_COMMAND_PREFIX.length);
                        const child = await executeMacroById(plugin, childId, depth + 1, stack);
                        if (!child.ok && child.error) { missing.push(child.error); break; }
                        if (child.missing?.length) { missing.push(...child.missing); break; }
                        continue;
                    }
                    const ok = await runPluginCommand(plugin, step.langKey);
                    if (!ok) {
                        const command = listPluginCommands(plugin).find(cmd => cmd.langKey === step.langKey);
                        missing.push(command?.name || step.langKey);
                        break;
                    }
                }
                continue;
            }
            if (isMacroCommandKey(step.langKey)) {
                const childId = step.langKey.slice(MACRO_COMMAND_PREFIX.length);
                const child = await executeMacroById(plugin, childId, depth + 1, stack);
                if (!child.ok && child.error) missing.push(child.error);
                else if (child.missing?.length) missing.push(...child.missing);
                continue;
            }
            const ok = await runPluginCommand(plugin, step.langKey);
            if (!ok) {
                const command = listPluginCommands(plugin).find(cmd => cmd.langKey === step.langKey);
                missing.push(command?.name || step.langKey);
            }
        }
    } finally {
        stack.delete(id);
    }
    return missing.length ? {ok: false, missing} : {ok: true};
}

/** 启动时运行标记了 startup 的宏；不阻塞启动流程。 */
export async function runStartupMacros(plugin: any): Promise<void> {
    let macros: MacroDef[] = [];
    try {
        macros = await loadMacros();
    } catch {
        return;
    }
    for (const macro of macros) {
        if (!macro.startup) continue;
        void executeMacroById(plugin, macro.id).catch(e => {
            console.warn(`[siyuan-virtual-tree] 启动宏「${macro.name}」执行失败:`, e);
        });
    }
}