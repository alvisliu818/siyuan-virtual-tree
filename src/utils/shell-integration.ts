// Shell 命令与思源宿主的集成：命令面板、事件、Obsidian URI、设置导入/导出。
import type {Plugin} from "siyuan";
import {Dialog, showMessage} from "siyuan";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {activeNativeFilePath, warmActiveNativeDocPath} from "./active-doc";
import {
    currentPlatform,
    defaultCommand,
    ensureShellData,
    getCustomShells,
    getCustomVariables,
    getShellCommand,
    getShellCommands,
    getShellSettings,
    loadShellData,
    newId,
    normalizeCommand,
    normalizePrompt,
    normalizeShellData,
    saveCustomShells,
    saveCustomVariables,
    saveShellData,
    saveShellSettings,
    type CustomShellDef,
    type CustomVariableDef,
    type ShellCommandDef,
    type ShellGlobalSettings,
} from "./shell-model";
import {runShellCommandInteractive, isShellOutputApplying, escapeHtml} from "./shell-exec";

let eventPlugin: Plugin | null = null;
let eventTimers: number[] = [];
let eventOffs: Array<() => void> = [];
let uriOff: (() => void) | null = null;
let paletteIds = new Set<string>();
let refreshing = false;
let startupScheduled = false;

// ===== 命令面板 =====

export function refreshShellCommandPalette(plugin: Plugin): void {
    const p: any = plugin;
    if (!Array.isArray(p.commands) || typeof p.addCommand !== "function") return;
    // 移除上一轮动态命令，保留插件自己的静态命令
    p.commands = p.commands.filter((cmd: any) => !String(cmd?.langKey || "").startsWith("shellcmd-"));
    paletteIds.clear();
    const settings = getShellSettings();
    for (const def of getShellCommands()) {
        if (def.palette === "hidden") continue;
        const langKey = `shellcmd-${def.id}`;
        const label = `${settings.commandPalettePrefix || ""}${def.alias || def.name || def.command.split(/\r?\n/)[0] || "Shell 命令"}`;
        try {
            p.addCommand({
                langKey,
                langText: label,
                hotkey: "",
                callback: () => {
                    void runShellCommandInteractive(plugin, def.id).catch(e => {
                        showMessage(`Shell 执行失败：${(e as Error)?.message || e}`, 5000, "error");
                    });
                },
            });
            paletteIds.add(langKey);
        } catch {
            // 单条命令注册失败不影响其它命令
        }
    }
}

// ===== 事件 =====

function scheduleDebounced(key: string, delay: number, fn: () => void): void {
    const map = (scheduleDebounced as any)._map as Map<string, number> || new Map<string, number>();
    (scheduleDebounced as any)._map = map;
    const old = map.get(key);
    if (old) window.clearTimeout(old);
    const timer = window.setTimeout(() => {
        map.delete(key);
        fn();
    }, Math.max(0, delay || 0));
    map.set(key, timer);
}

async function runEventCommands(plugin: Plugin, kind: keyof ShellCommandDef["events"], eventType: string, eventData: Record<string, any> = {}): Promise<void> {
    if (!getShellSettings().eventsEnabled) return;
    const commands = getShellCommands().filter(c => c.events?.[kind]);
    for (const def of commands) {
        const debounce = def.events?.debounceMs ?? 500;
        const key = `${def.id}:${eventType}`;
        scheduleDebounced(key, debounce, () => {
            void runShellCommandInteractive(plugin, def, {
                silent: true,
                eventType,
                eventData,
                file: eventData.file,
            }).catch(e => {
                if (getShellSettings().debug) console.warn("[syfe-shellcmd] event failed:", e);
            });
        });
    }
}

function visibleFilePath(plugin: Plugin): string {
    return getVisibleMarkdownContent(plugin as any)?.path || activeNativeFilePath() || "";
}

export function disposeShellCommandEvents(): void {
    for (const t of eventTimers) window.clearInterval(t);
    eventTimers = [];
    const debounceMap = (scheduleDebounced as any)._map as Map<string, number> | undefined;
    if (debounceMap) {
        for (const t of debounceMap.values()) window.clearTimeout(t);
        debounceMap.clear();
    }
    for (const off of eventOffs) {
        try { off(); } catch { /* ignore */ }
    }
    eventOffs = [];
    eventPlugin = null;
}

export function refreshShellCommandEvents(plugin: Plugin): void {
    disposeShellCommandEvents();
    eventPlugin = plugin;
    if (!getShellSettings().eventsEnabled) return;

    // 右键菜单：文档/文件夹菜单里挂一个 Shell 命令子菜单。
    const addContextMenu = (event: any, folder: boolean) => {
        const commands = getShellCommands().filter(c => folder ? c.events?.folderMenu : c.events?.fileMenu);
        if (!commands.length) return;
        const menu = event?.detail?.menu || event?.menu;
        if (!menu?.addItem) return;
        try {
            menu.addItem({
                icon: "iconTerminal",
                label: "Shell 命令",
                type: "submenu",
                submenu: commands.map(c => ({
                    label: c.alias || c.name || "Shell 命令",
                    click: () => {
                        void runShellCommandInteractive(plugin, c).catch(e => {
                            showMessage(`Shell 执行失败：${(e as Error)?.message || e}`, 5000, "error");
                        });
                    },
                })),
            });
        } catch (e) {
            if (getShellSettings().debug) console.warn("[syfe-shellcmd] context menu failed:", e);
        }
    };

    // 启动完成：只在插件首次加载时触发；保存/刷新命令不应重复触发。
    if (!startupScheduled) {
        startupScheduled = true;
        const startupTimer = window.setTimeout(() => {
            void runEventCommands(plugin, "layoutReady", "application-started", {file: visibleFilePath(plugin)});
        }, 3000);
        eventTimers.push(startupTimer);
    }

    // 退出前：尽力执行；浏览器卸载不保证等待异步命令
    const onBeforeUnload = () => {
        void runEventCommands(plugin, "quit", "application-quit", {file: visibleFilePath(plugin)});
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    eventOffs.push(() => window.removeEventListener("beforeunload", onBeforeUnload));

    const bus: any = (plugin as any).eventBus;
    if (bus?.on) {
        const onSwitch = () => {
            void (async () => {
                await warmActiveNativeDocPath();
                const file = visibleFilePath(plugin);
                void runEventCommands(plugin, "activeLeafChange", "active-leaf-switched", {file});
            })();
        };
        bus.on("switch-protyle", onSwitch);
        eventOffs.push(() => { try { bus.off?.("switch-protyle", onSwitch); } catch { /* ignore */ } });

        const onDocTreeMenu = (event: any) => {
            const type = String(event?.detail?.type || "");
            addContextMenu(event, type === "notebook" || type === "notebooks");
        };
        bus.on("open-menu-doctree", onDocTreeMenu);
        eventOffs.push(() => { try { bus.off?.("open-menu-doctree", onDocTreeMenu); } catch { /* ignore */ } });

        const onContentMenu = (event: any) => addContextMenu(event, false);
        bus.on("open-menu-content", onContentMenu);
        eventOffs.push(() => { try { bus.off?.("open-menu-content", onContentMenu); } catch { /* ignore */ } });

        const onWs = (event: any) => {
            if (isShellOutputApplying()) return;
            const detail = event?.detail ?? event;
            if (detail?.cmd !== "transactions") return;
            const transactions = Array.isArray(detail.data) ? detail.data : (detail.data ? [detail.data] : []);
            let touched = false;
            let created = false;
            let deleted = false;
            let moved = false;
            let renamed = false;
            const isDocumentData = (op: any) => typeof op?.data === "string" && /data-type="NodeDocument"/.test(op.data);
            for (const tx of transactions) {
                const ops = Array.isArray(tx?.doOperations) ? tx.doOperations : [];
                for (const op of ops) {
                    if (!["update", "insert", "delete", "move"].includes(op?.action)) continue;
                    touched = true;
                    if (op.action === "insert" && isDocumentData(op)) created = true;
                    if (op.action === "delete" && isDocumentData(op)) deleted = true;
                    if (op.action === "move") moved = true;
                    if (op.action === "update" && isDocumentData(op) && /data-title=/.test(String(op.data || ""))) renamed = true;
                }
            }
            if (!touched) return;
            const file = visibleFilePath(plugin);
            if (created) void runEventCommands(plugin, "fileCreated", "file-created", {file});
            if (deleted) void runEventCommands(plugin, "fileDeleted", "file-deleted", {file});
            if (moved) void runEventCommands(plugin, "fileMoved", "file-moved", {file});
            if (renamed) void runEventCommands(plugin, "fileRenamed", "file-renamed", {file});
            void runEventCommands(plugin, "fileModified", "file-content-modified", {file});
        };
        bus.on("ws-main", onWs);
        eventOffs.push(() => { try { bus.off?.("ws-main", onWs); } catch { /* ignore */ } });
    }

    // 每 N 秒
    for (const def of getShellCommands()) {
        const seconds = Number(def.events?.intervalSeconds) || 0;
        if (seconds <= 0) continue;
        const timer = window.setInterval(() => {
            void runShellCommandInteractive(plugin, def, {
                silent: true,
                eventType: "every-n-seconds",
                eventData: {file: visibleFilePath(plugin), seconds},
            }).catch(e => {
                if (getShellSettings().debug) console.warn("[syfe-shellcmd] interval failed:", e);
            });
        }, Math.max(5, seconds) * 1000);
        eventTimers.push(timer);
    }
}

// ===== URI =====

const SHELL_URI_RE = /^(?:obsidian|siyuan):\/\/shell-commands\/?(?:\?|$)/i;

export interface ShellUriResult {
    commandId: string;
    variables: Record<string, string>;
}

export function parseShellCommandUri(raw: string): ShellUriResult | null {
    const text = String(raw || "").trim();
    if (!SHELL_URI_RE.test(text)) return null;
    const q = text.indexOf("?");
    if (q < 0) return null;
    const params = new URLSearchParams(text.slice(q + 1));
    const commandId = params.get("execute") || "";
    if (!commandId) return null;
    const variables: Record<string, string> = {};
    for (const [key, value] of params) {
        if (key === "execute" || key === "vault" || key === "file" || key === "path") continue;
        if (key.startsWith("_")) {
            variables[key.slice(1)] = value;
            variables[key] = value;
        } else {
            variables[key] = value;
        }
    }
    return {commandId, variables};
}

export function buildShellCommandUri(commandId: string, variables: Record<string, string> = {}): string {
    const params = new URLSearchParams();
    params.set("execute", commandId);
    for (const [key, value] of Object.entries(variables)) {
        if (!key) continue;
        params.set(key.startsWith("_") ? key : `_${key}`, value);
    }
    return `siyuan://shell-commands/?${params.toString()}`;
}

export function installShellCommandUriHandler(plugin: Plugin): () => void {
    if (uriOff) return uriOff;
    const onClick = (ev: MouseEvent) => {
        if (ev.defaultPrevented || ev.button !== 0) return;
        const a = (ev.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
        const href = a?.getAttribute("href") || "";
        if (!SHELL_URI_RE.test(href)) return;
        ev.preventDefault();
        ev.stopPropagation();
        const parsed = parseShellCommandUri(href);
        if (!parsed) {
            showMessage("Shell 命令 URI 缺少 execute 参数", 3500, "error");
            return;
        }
        const def = getShellCommand(parsed.commandId);
        if (!def) {
            showMessage(`找不到 Shell 命令：${parsed.commandId}`, 4000, "error");
            return;
        }
        void runShellCommandInteractive(plugin, def, {
            promptValues: parsed.variables,
            forceConfirm: true,
        }).catch(e => showMessage(`Shell URI 执行失败：${(e as Error)?.message || e}`, 5000, "error"));
    };
    document.addEventListener("click", onClick, true);
    uriOff = () => document.removeEventListener("click", onClick, true);
    return uriOff;
}

// ===== 导入/导出 =====

function mapShellId(id: any): string {
    const s = String(id || "").trim().toLowerCase();
    if (!s) return "";
    if (s.startsWith("custom:")) return s;
    if (s.includes("pwsh") || s.includes("powershellcore") || s.includes("powershell7")) return "pwsh";
    if (s.includes("powershell")) return "powershell";
    if (s.includes("cmd")) return "cmd";
    if (s.includes("zsh")) return "zsh";
    if (s.includes("bash")) return "bash";
    if (s === "sh" || s.includes("posix")) return "sh";
    return s;
}

function mapPlatformKey(key: string): "windows" | "linux" | "darwin" | null {
    if (key === "win32" || key === "windows") return "windows";
    if (key === "darwin" || key === "macintosh" || key === "mac" || key === "osx") return "darwin";
    if (key === "linux") return "linux";
    return null;
}

function firstLine(text: string): string {
    return String(text || "").split(/\r?\n/).find(x => x.trim())?.trim().slice(0, 60) || "导入命令";
}

function normalizeHandler(raw: any, fallback: "ignore" | "notification") {
    const parsed = normalizeCommand({output_handlers: {stdout: raw, stderr: raw}}).outputs.stdout;
    return parsed && parsed.handler ? parsed : {handler: fallback, convertAnsi: true};
}

interface ObsidianImport {
    commands: ShellCommandDef[];
    settings: Partial<ShellGlobalSettings>;
    customVariables: CustomVariableDef[];
    customShells: CustomShellDef[];
    promptCount: number;
}

function convertObsidianData(root: any): ObsidianImport {
    const prompts = new Map<string, any>();
    for (const p of Array.isArray(root?.prompts) ? root.prompts : []) {
        if (p?.id) prompts.set(String(p.id), p);
    }
    // Obsidian 的 Prompt 字段用 target_variable_id 指向自定义变量；导入时换成变量名。
    const variableNameById = new Map<string, string>();
    for (const variable of Array.isArray(root?.custom_variables) ? root.custom_variables : []) {
        if (!variable?.id) continue;
        const name = String(variable.name || variable.variable_name || "").replace(/^\{\{|\}\}$/g, "");
        if (name) variableNameById.set(String(variable.id), name);
    }
    const customShellIds = new Set<string>(
        (Array.isArray(root?.custom_shells) ? root.custom_shells : []).map((x: any) => String(x?.id || "")).filter(Boolean),
    );
    const mapShellRef = (id: any): string => {
        const rawId = String(id || "");
        if (!rawId) return "";
        return customShellIds.has(rawId) ? `custom:${rawId}` : mapShellId(rawId);
    };
    const rawCommands: any[] = Array.isArray(root?.shell_commands)
        ? root.shell_commands
        : (root?.shell_commands && typeof root.shell_commands === "object" ? Object.values(root.shell_commands) : []);
    const commands: ShellCommandDef[] = [];
    let promptCount = 0;
    for (const sc of rawCommands) {
        if (!sc || typeof sc !== "object") continue;
        const rawPlatform = sc.platform_specific_commands || {};
        const defaultCommand = String(rawPlatform.default ?? sc.shell_command ?? "");
        const def = normalizeCommand({
            ...sc,
            name: sc.alias || firstLine(defaultCommand),
            command: defaultCommand,
            platform_specific_commands: {
                default: defaultCommand,
                windows: rawPlatform.windows ?? rawPlatform.win32,
                linux: rawPlatform.linux,
                darwin: rawPlatform.darwin ?? rawPlatform.macintosh ?? rawPlatform.mac,
            },
            shells: {
                windows: mapShellRef(sc.shells?.win32 ?? sc.shells?.windows),
                linux: mapShellRef(sc.shells?.linux),
                darwin: mapShellRef(sc.shells?.macintosh ?? sc.shells?.darwin ?? sc.shells?.mac),
            },
            output_handlers: sc.output_handlers,
            output_wrappers: sc.output_wrappers,
            output_channel_order: sc.output_channel_order,
            output_handling_mode: sc.output_handling_mode,
            execution_notification_mode: sc.execution_notification_mode,
            command_palette_availability: sc.command_palette_availability,
            confirm_execution: sc.confirm_execution,
            ignore_error_codes: sc.ignore_error_codes,
            input_contents: sc.input_contents,
            variable_default_values: sc.variable_default_values,
            debounce: sc.debounce,
        });
        def.id = String(sc.id || def.id);
        def.name = String(sc.alias || def.name || firstLine(defaultCommand));
        def.alias = String(sc.alias || "");
        def.icon = String(sc.icon || "");
        def.command = defaultCommand;
        def.platformCommands = {
            default: defaultCommand,
            windows: String(rawPlatform.windows ?? rawPlatform.win32 ?? ""),
            linux: String(rawPlatform.linux ?? ""),
            darwin: String(rawPlatform.darwin ?? rawPlatform.macintosh ?? rawPlatform.mac ?? ""),
        };
        def.outputs = {
            stdout: normalizeHandler(sc.output_handlers?.stdout, "ignore"),
            stderr: normalizeHandler(sc.output_handlers?.stderr, "notification"),
        };
        def.outputWrappers = {
            stdout: String(sc.output_wrappers?.stdout ?? ""),
            stderr: String(sc.output_wrappers?.stderr ?? ""),
        };
        def.ignoreErrorCodes = Array.isArray(sc.ignore_error_codes) ? sc.ignore_error_codes.map(Number).filter(Number.isInteger) : [];
        def.stdin = String(sc.input_contents?.stdin ?? "");
        def.confirmExecution = !!sc.confirm_execution;
        def.palette = sc.command_palette_availability === "hidden" ? "hidden" : "enabled";
        def.confirmExecution = !!sc.confirm_execution;
        def.variableDefaults = {};
        for (const [key, value] of Object.entries(sc.variable_default_values || {})) {
            const v = (value as any)?.default_value ?? value;
            if (v != null) def.variableDefaults[key] = String(v);
        }
        // Prompt：preactions 里引用全局 prompts
        const promptDefs: any[] = [];
        for (const pre of Array.isArray(sc.preactions) ? sc.preactions : []) {
            if (pre?.type !== "prompt" || pre?.enabled === false) continue;
            const prompt = prompts.get(String(pre.prompt_id));
            if (!prompt) continue;
            const converted = normalizePrompt(prompt, variableNameById);
            if (converted) {
                promptDefs.push(converted);
                promptCount += converted.fields?.length || 0;
            }
        }
        def.prompts = promptDefs;
        // 事件
        const ev = sc.events || {};
        def.events = {
            layoutReady: !!ev["application-started"]?.enabled,
            quit: !!ev["application-quit"]?.enabled,
            activeLeafChange: !!ev["active-leaf-switched"]?.enabled,
            fileModified: !!ev["file-content-modified"]?.enabled,
            fileCreated: !!ev["file-created"]?.enabled,
            fileDeleted: !!ev["file-deleted"]?.enabled,
            fileMoved: !!ev["file-moved"]?.enabled,
            fileRenamed: !!ev["file-renamed"]?.enabled,
            fileMenu: !!ev["file-menu-item"]?.enabled,
            folderMenu: !!ev["folder-menu-item"]?.enabled,
            intervalSeconds: Number(ev["every-n-seconds"]?.seconds) || 0,
            debounceMs: Number(sc.debounce?.wait) || 500,
        };
        commands.push(def);
    }

    const settings: Partial<ShellGlobalSettings> = {};
    const defaultShells = root?.default_shells || {};
    settings.defaultShells = {
        windows: mapShellRef(defaultShells.win32) || "powershell",
        linux: mapShellRef(defaultShells.linux) || "bash",
        darwin: mapShellRef(defaultShells.macintosh ?? defaultShells.darwin) || "zsh",
    };
    settings.pathAdditions = {
        windows: String(root?.environment_variable_path_augmentations?.win32 ?? ""),
        linux: String(root?.environment_variable_path_augmentations?.linux ?? ""),
        darwin: String(root?.environment_variable_path_augmentations?.macintosh ?? ""),
    };
    settings.notificationMessageDuration = Number(root?.notification_message_duration) || 10;
    settings.errorMessageDuration = Number(root?.error_message_duration) || 20;
    settings.eventsEnabled = root?.enable_events !== false;
    settings.debug = !!root?.debug;
    settings.commandPalettePrefix = String(root?.obsidian_command_palette_prefix ?? "Shell: ");
    settings.reExecuteLastCommand = root?.command_palette?.re_execute_last_shell_command?.enabled !== false;
    settings.approveByEnter = root?.approve_modals_by_pressing_enter_key !== false;
    settings.clipboardAlsoNotification = root?.output_channel_clipboard_also_outputs_to_notification !== false;
    settings.notificationDecoratesOutput = root?.output_channel_notification_decorates_output !== false;
    settings.variableDefaults = {};
    for (const [key, value] of Object.entries(root?.builtin_variables || {})) {
        const v = (value as any)?.default_value;
        if (v != null) settings.variableDefaults[key] = String(v);
    }

    const customVariables: CustomVariableDef[] = (Array.isArray(root?.custom_variables) ? root.custom_variables : [])
        .filter((x: any) => x && (x.name || x.variable_name))
        .map((x: any) => ({
            id: String(x.id || newId("var")),
            name: String(x.name || x.variable_name).replace(/^\{\{|\}\}$/g, ""),
            value: String(x.value ?? ""),
            description: String(x.description ?? ""),
        }));

    const customShells: CustomShellDef[] = (Array.isArray(root?.custom_shells) ? root.custom_shells : [])
        .filter((x: any) => x && x.name)
        .map((x: any) => ({
            id: String(x.id || newId("shell")),
            name: String(x.name),
            executable: String(x.binary_path || x.executable || ""),
            args: Array.isArray(x.shell_arguments)
                ? x.shell_arguments.join(" ")
                : String(x.shell_arguments || x.arguments || x.args || "-c {{command}}"),
        }));

    return {commands, settings, customVariables, customShells, promptCount};
}

export interface ImportResult {
    commands: number;
    prompts: number;
    variables: number;
    shells: number;
}

export async function importObsidianSettings(plugin: Plugin, rawText: string, mode: "merge" | "replace" = "merge"): Promise<ImportResult> {
    const parsed = JSON.parse(rawText);
    const source = parsed?.settings && parsed?.shell_commands ? parsed.settings : parsed;
    if (!source || typeof source !== "object") throw new Error("不是有效的 Obsidian Shell Commands 设置 JSON");
    const converted = convertObsidianData(source);
    if (!converted.commands.length && !converted.customVariables.length && !converted.customShells.length) {
        throw new Error("JSON 中没有找到 shell_commands / custom_variables / custom_shells");
    }
    const data = await ensureShellData(plugin);
    if (mode === "replace") {
        data.commands = converted.commands;
    } else {
        const existingIds = new Set(data.commands.map(c => c.id));
        for (const c of converted.commands) {
            if (existingIds.has(c.id)) c.id = newId();
            data.commands.push(c);
        }
    }
    // 合并自定义变量（按 name 去重）
    for (const v of converted.customVariables) {
        const old = data.customVariables.find(x => x.name === v.name);
        if (old) old.value = v.value;
        else data.customVariables.push(v);
    }
    for (const s of converted.customShells) {
        const old = data.customShells.find(x => x.name === s.name);
        if (old) Object.assign(old, s);
        else data.customShells.push(s);
    }
    data.settings = {...data.settings, ...converted.settings};
    await saveShellData(plugin);
    refreshShellCommandPalette(plugin);
    refreshShellCommandEvents(plugin);
    return {
        commands: converted.commands.length,
        prompts: converted.promptCount,
        variables: converted.customVariables.length,
        shells: converted.customShells.length,
    };
}

export function exportShellSettings(): string {
    return JSON.stringify({
        version: 2,
        commands: getShellCommands(),
        settings: getShellSettings(),
        customVariables: getCustomVariables(),
        customShells: getCustomShells(),
    }, null, 2);
}

// ===== 生命周期 =====

export async function initShellCommands(plugin: Plugin): Promise<void> {
    await loadShellData(plugin);
    refreshShellCommandPalette(plugin);
    refreshShellCommandEvents(plugin);
    void warmActiveNativeDocPath();
    installShellCommandUriHandler(plugin);
}

export function disposeShellCommands(): void {
    disposeShellCommandEvents();
    startupScheduled = false;
    if (uriOff) {
        try { uriOff(); } catch { /* ignore */ }
        uriOff = null;
    }
    paletteIds.clear();
}

// 供 UI 保存后刷新
export function refreshShellCommands(plugin: Plugin): void {
    if (refreshing) return;
    refreshing = true;
    try {
        refreshShellCommandPalette(plugin);
        refreshShellCommandEvents(plugin);
    } finally {
        refreshing = false;
    }
}
