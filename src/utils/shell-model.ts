// Shell 命令的共享数据模型、存储与平台/Shell 解析。
// 设计目标：保留 0.5.x 最小版字段（command/cwd/shell/insertOutput）以兼容旧数据与旧 UI，
// 同时补齐 Obsidian Shell Commands 的命令配置（平台命令、Shell、变量、Prompt、事件、输出通道）。
import type {Plugin} from "siyuan";
import {parseStoredData} from "./stored-data";

export const SHELL_STORAGE_KEY = "shell-commands.json";
export const SHELL_DATA_VERSION = 2;

export type ShellFlavor =
    | "auto" | "powershell" | "pwsh" | "cmd" | "bash" | "sh" | "dash" | "zsh"
    | string; // 自定义 Shell ID（custom:<id>）

export type ShellPlatform = "windows" | "linux" | "darwin";

export type OutputHandlerCode =
    | "ignore" | "notification" | "current-file-caret" | "current-file-top" | "current-file-bottom"
    | "status-bar" | "clipboard" | "modal" | "open-files" | "assign-custom-variables";

export interface ShellOutputHandler {
    handler: OutputHandlerCode;
    convertAnsi: boolean;
}

export interface ShellPromptField {
    id: string;
    type: "single-line-text" | "multi-line-text" | "toggle" | "single-choice" | "password" | "number";
    label: string;
    description: string;
    placeholder: string;
    default_value: string;
    target_variable: string;
    required: boolean;
    choices: string[];
    /** single-choice: 是否允许自定义输入 */
    allow_custom: boolean;
    /** toggle: 勾选/未勾选时写入的值（Obsidian 兼容） */
    on_result: string;
    off_result: string;
}

export interface ShellPrompt {
    id: string;
    title: string;
    description: string;
    executeButtonText: string;
    fields: ShellPromptField[];
}

export interface ShellCommandEvents {
    layoutReady: boolean;
    quit: boolean;
    activeLeafChange: boolean;
    caretMoved: boolean;
    caretMoveMode: "any" | "line" | "column";
    fileModified: boolean;
    fileCreated: boolean;
    fileDeleted: boolean;
    fileMoved: boolean;
    fileRenamed: boolean;
    folderCreated: boolean;
    folderDeleted: boolean;
    folderMoved: boolean;
    folderRenamed: boolean;
    fileMenu: boolean;
    /** 文档右键菜单仅对指定扩展名显示（不含点；空数组/含 * = 全部） */
    fileMenuExtensions: string[];
    folderMenu: boolean;
    editorMenu: boolean;
    intervalSeconds: number;
    debounceMs: number;
}

export interface ShellOutputWrappers {
    stdout: string;
    stderr: string;
}

export interface ShellCommandDef {
    id: string;
    /** 显示名；旧字段，仍作为主名称 */
    name: string;
    /** 旧字段：单条命令。新命令使用 platformCommands.default */
    command: string;
    /** 旧字段：工作目录 */
    cwd: string;
    /** 旧字段：Shell */
    shell: ShellFlavor;
    /** 旧字段：运行后把 stdout 插入当前笔记 */
    insertOutput: boolean;

    // ---- Obsidian 兼容字段 ----
    alias: string;
    icon: string;
    platformCommands: { default: string; windows: string; linux: string; darwin: string };
    /** 各平台使用的 Shell ID；空 = 使用全局默认 */
    shells: { windows: string; linux: string; darwin: string };
    confirmExecution: boolean;
    ignoreErrorCodes: number[];
    stdin: string;
    outputs: { stdout: ShellOutputHandler; stderr: ShellOutputHandler };
    outputWrappers: ShellOutputWrappers;
    outputOrder: "stdout-first" | "stderr-first";
    outputMode: "buffered" | "realtime";
    executionNotification: "disabled" | "always" | "never" | "auto";
    events: ShellCommandEvents;
    palette: "enabled" | "hidden";
    prompts: ShellPrompt[];
    variableDefaults: Record<string, string>;
    timeoutMs: number;
    /** 输出管道分隔符：多个通道输出之间的间隔 */
    outputSeparator: string;
}

export interface ShellGlobalSettings {
    defaultShells: { windows: string; linux: string; darwin: string };
    defaultShell: ShellFlavor;
    pathAdditions: { windows: string; linux: string; darwin: string };
    errorMessageDuration: number;
    notificationMessageDuration: number;
    executionNotificationMode: "disabled" | "always" | "never" | "auto";
    clipboardAlsoNotification: boolean;
    notificationDecoratesOutput: boolean;
    eventsEnabled: boolean;
    debug: boolean;
    maxOutputBytes: number;
    maxVisibleLines: number;
    defaultTimeoutMs: number;
    commandPalettePrefix: string;
    reExecuteLastCommand: boolean;
    approveByEnter: boolean;
    variableDefaults: Record<string, string>;
    outputSeparator: string;
}

export interface CustomVariableDef {
    id: string;
    name: string;
    value: string;
    description: string;
}

export interface CustomShellDef {
    id: string;
    name: string;
    executable: string;
    /** 参数模板，用 {{command}} 表示命令正文；为空时默认 -c "{{command}}" */
    args: string;
    /** 该 Shell 的命令包装器，如 bash -c "{{command}}"；通常由 args 处理 */
    cwdArg?: string;
}

export interface ShellData {
    version: number;
    commands: ShellCommandDef[];
    settings: ShellGlobalSettings;
    customVariables: CustomVariableDef[];
    customShells: CustomShellDef[];
}

let data: ShellData | null = null;
let dataPlugin: Plugin | null = null;

export function currentPlatform(): ShellPlatform {
    const p = (typeof navigator !== "undefined" ? navigator.platform : "") || "";
    const ua = (typeof navigator !== "undefined" ? navigator.userAgent : "") || "";
    if (/win/i.test(p) || /Windows/i.test(ua)) return "windows";
    if (/mac/i.test(p) || /Mac OS/i.test(ua)) return "darwin";
    return "linux";
}

export function platformLabel(p: ShellPlatform): string {
    return p === "windows" ? "Windows" : p === "darwin" ? "macOS" : "Linux";
}

export function newId(prefix = "sc"): string {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function defaultOutputs(): { stdout: ShellOutputHandler; stderr: ShellOutputHandler } {
    return {
        stdout: {handler: "ignore", convertAnsi: true},
        stderr: {handler: "notification", convertAnsi: true},
    };
}

export function defaultSettings(): ShellGlobalSettings {
    return {
        defaultShells: {windows: "powershell", linux: "bash", darwin: "zsh"},
        defaultShell: "auto",
        pathAdditions: {windows: "", linux: "", darwin: ""},
        errorMessageDuration: 20,
        notificationMessageDuration: 10,
        executionNotificationMode: "auto",
        clipboardAlsoNotification: true,
        notificationDecoratesOutput: true,
        eventsEnabled: true,
        debug: false,
        maxOutputBytes: 1024 * 1024,
        maxVisibleLines: 12,
        defaultTimeoutMs: 120000,
        commandPalettePrefix: "Shell: ",
        reExecuteLastCommand: true,
        approveByEnter: true,
        variableDefaults: {},
        outputSeparator: "\n",
    };
}

export function defaultEvents(): ShellCommandEvents {
    return {
        layoutReady: false,
        quit: false,
        activeLeafChange: false,
        caretMoved: false,
        caretMoveMode: "any",
        fileModified: false,
        fileCreated: false,
        fileDeleted: false,
        fileMoved: false,
        fileRenamed: false,
        folderCreated: false,
        folderDeleted: false,
        folderMoved: false,
        folderRenamed: false,
        fileMenu: false,
        fileMenuExtensions: [],
        folderMenu: false,
        editorMenu: false,
        intervalSeconds: 0,
        debounceMs: 500,
    };
}

export function defaultCommand(): ShellCommandDef {
    return {
        id: newId(),
        name: "",
        command: "",
        cwd: "",
        shell: "auto",
        insertOutput: false,
        alias: "",
        icon: "",
        platformCommands: {default: "", windows: "", linux: "", darwin: ""},
        shells: {windows: "", linux: "", darwin: ""},
        confirmExecution: false,
        ignoreErrorCodes: [],
        stdin: "",
        outputs: defaultOutputs(),
        outputWrappers: {stdout: "", stderr: ""},
        outputOrder: "stdout-first",
        outputMode: "buffered",
        executionNotification: "disabled",
        events: defaultEvents(),
        palette: "enabled",
        prompts: [],
        variableDefaults: {},
        timeoutMs: 0,
        outputSeparator: "\n",
    };
}

function asString(value: any, fallback = ""): string {
    return typeof value === "string" ? value : value == null ? fallback : String(value);
}

function asBool(value: any, fallback = false): boolean {
    return typeof value === "boolean" ? value : fallback;
}

function asNumber(value: any, fallback = 0): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function normalizeHandler(value: any, fallback: OutputHandlerCode): ShellOutputHandler {
    if (typeof value === "string") {
        const ok = OUTPUT_HANDLER_CODES.includes(value as OutputHandlerCode);
        return {handler: ok ? value as OutputHandlerCode : fallback, convertAnsi: true};
    }
    if (value && typeof value === "object") {
        const code = asString(value.handler, fallback) as OutputHandlerCode;
        return {
            handler: OUTPUT_HANDLER_CODES.includes(code) ? code : fallback,
            convertAnsi: asBool(value.convertAnsi ?? value.convert_ansi_code, true),
        };
    }
    return {handler: fallback, convertAnsi: true};
}

export const OUTPUT_HANDLER_CODES: OutputHandlerCode[] = [
    "ignore", "notification", "current-file-caret", "current-file-top", "current-file-bottom",
    "status-bar", "clipboard", "modal", "open-files", "assign-custom-variables",
];

export const OUTPUT_HANDLER_LABELS: Record<OutputHandlerCode, string> = {
    "ignore": "忽略",
    "notification": "通知",
    "current-file-caret": "当前笔记：光标处",
    "current-file-top": "当前笔记：顶部",
    "current-file-bottom": "当前笔记：底部",
    "status-bar": "状态栏",
    "clipboard": "剪贴板",
    "modal": "弹窗",
    "open-files": "打开输出中的文件",
    "assign-custom-variables": "写入自定义变量",
};

function normalizePromptField(raw: any, variableNames?: Map<string, string>): ShellPromptField {
    const type = asString(raw?.type, "single-line-text");
    const allowed = ["single-line-text", "multi-line-text", "toggle", "single-choice", "password", "number"];
    const choices = Array.isArray(raw?.choices)
        ? raw.choices.map((x: any) => {
            // Obsidian 的选项可以是 [value, label]；本插件用 "value|label" 保存。
            if (Array.isArray(x)) return `${asString(x[0])}|${asString(x[1] ?? x[0])}`;
            if (x && typeof x === "object") return `${asString(x.value)}|${asString(x.label ?? x.value)}`;
            return asString(x);
        })
        : [];
    return {
        id: asString(raw?.id, newId("field")),
        type: allowed.includes(type) ? type as ShellPromptField["type"] : "single-line-text",
        label: asString(raw?.label ?? raw?.name),
        description: asString(raw?.description),
        placeholder: asString(raw?.placeholder),
        default_value: asString(raw?.default_value ?? raw?.defaultValue),
        target_variable: variableNames?.get(asString(raw?.target_variable_id))
            || asString(raw?.target_variable ?? raw?.targetVariable ?? raw?.target_variable_id ?? raw?.variable_name),
        required: asBool(raw?.required, false),
        choices,
        allow_custom: asBool(raw?.allow_custom, false),
        on_result: asString(raw?.on_result ?? raw?.onResult, "true"),
        off_result: asString(raw?.off_result ?? raw?.offResult, "false"),
    };
}

/** single-choice 选项的 value/label 拆分；兼容旧数据没有 "|" 的情况。 */
export function choiceParts(choice: string): {value: string; label: string} {
    const raw = String(choice ?? "");
    const index = raw.indexOf("|");
    if (index < 0) return {value: raw, label: raw};
    return {value: raw.slice(0, index), label: raw.slice(index + 1) || raw.slice(0, index)};
}

export function normalizePrompt(raw: any, variableNames?: Map<string, string>): ShellPrompt {
    return {
        id: asString(raw?.id, newId("prompt")),
        title: asString(raw?.title ?? raw?.name, "输入"),
        description: asString(raw?.description),
        executeButtonText: asString(raw?.execute_button_text ?? raw?.executeButtonText, "执行"),
        fields: Array.isArray(raw?.fields) ? raw.fields.map((field: any) => normalizePromptField(field, variableNames)) : [],
    };
}

function normalizeCaretMoveMode(value: any): "any" | "line" | "column" {
    const mode = asString(value, "any").trim().toLowerCase();
    return mode === "line" || mode === "column" ? mode : "any";
}

function normalizeExtensionList(value: any): string[] {
    const list = Array.isArray(value)
        ? value
        : String(value ?? "").split(/[,;\s]+/);
    return Array.from(new Set(
        list.map((x: any) => asString(x).trim().replace(/^\.+/, "").toLowerCase()).filter(Boolean),
    ));
}

export function parseFileMenuExtensions(value: any): string[] {
    return normalizeExtensionList(value);
}

export function normalizeCommand(raw: any): ShellCommandDef {
    const base = defaultCommand();
    if (!raw || typeof raw !== "object") return base;
    const platform = raw.platform_specific_commands || raw.platformCommands || {};
    const shells = raw.shells || {};
    const handlers = raw.output_handlers || raw.outputs || {};
    const wrappers = raw.output_wrappers || raw.outputWrappers || {};
    const events = raw.events || {};
    const oldInsert = asBool(raw.insertOutput ?? raw.insert_output, false);
    const oldCommand = asString(raw.command ?? raw.shell_command ?? platform.default);
    const def: ShellCommandDef = {
        ...base,
        id: asString(raw.id, base.id),
        name: asString(raw.name ?? raw.alias, oldCommand.split(/\r?\n/)[0]?.slice(0, 40) || "未命名命令"),
        command: oldCommand,
        cwd: asString(raw.cwd, ""),
        shell: asString(raw.shell, "auto") as ShellFlavor,
        insertOutput: oldInsert,
        alias: asString(raw.alias, ""),
        icon: asString(raw.icon, ""),
        platformCommands: {
            default: asString(platform.default, oldCommand),
            windows: asString(platform.windows ?? platform.win32, ""),
            linux: asString(platform.linux, ""),
            darwin: asString(platform.darwin ?? platform.macintosh ?? platform.mac, ""),
        },
        shells: {
            windows: asString(shells.windows ?? shells.win32, ""),
            linux: asString(shells.linux, ""),
            darwin: asString(shells.darwin ?? shells.macintosh ?? shells.mac, ""),
        },
        confirmExecution: asBool(raw.confirm_execution ?? raw.confirmExecution, false),
        ignoreErrorCodes: Array.isArray(raw.ignore_error_codes ?? raw.ignoreErrorCodes)
            ? (raw.ignore_error_codes ?? raw.ignoreErrorCodes).map((x: any) => asNumber(x, 0)).filter((x: number) => Number.isInteger(x))
            : [],
        stdin: asString(raw.input_contents?.stdin ?? raw.stdin, ""),
        outputs: {
            stdout: normalizeHandler(handlers.stdout, oldInsert ? "current-file-caret" : "ignore"),
            stderr: normalizeHandler(handlers.stderr, "notification"),
        },
        outputWrappers: {
            stdout: asString(wrappers.stdout, ""),
            stderr: asString(wrappers.stderr, ""),
        },
        outputOrder: (raw.output_channel_order ?? raw.outputOrder) === "stderr-first" ? "stderr-first" : "stdout-first",
        outputMode: (raw.output_handling_mode ?? raw.outputMode) === "realtime" ? "realtime" : "buffered",
        executionNotification: ["always", "never", "auto"].includes(asString(raw.execution_notification_mode ?? raw.executionNotification))
            ? asString(raw.execution_notification_mode ?? raw.executionNotification) as ShellCommandDef["executionNotification"]
            : "disabled",
        events: {
            layoutReady: asBool(events.layoutReady ?? events.layout_ready ?? events.onLayoutReady ?? events["application-started"]?.enabled, false),
            quit: asBool(events.quit ?? events.onQuit ?? events["application-quit"]?.enabled, false),
            activeLeafChange: asBool(events.activeLeafChange ?? events.active_leaf_change ?? events.onActiveLeafChange ?? events["active-leaf-switched"]?.enabled, false),
            caretMoved: asBool(events.caretMoved ?? events.caret_moved ?? events["caret-moved"]?.enabled, false),
            caretMoveMode: normalizeCaretMoveMode(events.caretMoveMode ?? events["caret-moved"]?.lineOrColumn ?? events.caret_move_mode),
            fileModified: asBool(events.fileModified ?? events.file_modified ?? events.onFileModified ?? events["file-content-modified"]?.enabled, false),
            fileCreated: asBool(events.fileCreated ?? events.file_created ?? events["file-created"]?.enabled, false),
            fileDeleted: asBool(events.fileDeleted ?? events.file_deleted ?? events["file-deleted"]?.enabled, false),
            fileMoved: asBool(events.fileMoved ?? events.file_moved ?? events["file-moved"]?.enabled, false),
            fileRenamed: asBool(events.fileRenamed ?? events.file_renamed ?? events["file-renamed"]?.enabled, false),
            folderCreated: asBool(events.folderCreated ?? events.folder_created ?? events["folder-created"]?.enabled, false),
            folderDeleted: asBool(events.folderDeleted ?? events.folder_deleted ?? events["folder-deleted"]?.enabled, false),
            folderMoved: asBool(events.folderMoved ?? events.folder_moved ?? events["folder-moved"]?.enabled, false),
            folderRenamed: asBool(events.folderRenamed ?? events.folder_renamed ?? events["folder-renamed"]?.enabled, false),
            fileMenu: asBool(events.fileMenu ?? events.file_menu ?? events["file-menu-item"]?.enabled, false),
            fileMenuExtensions: normalizeExtensionList(events.fileMenuExtensions ?? events.file_menu_extensions ?? events["file-menu-item"]?.extensions),
            folderMenu: asBool(events.folderMenu ?? events.folder_menu ?? events["folder-menu-item"]?.enabled, false),
            editorMenu: asBool(events.editorMenu ?? events.editor_menu ?? events["editor-menu"]?.enabled ?? events["editor-menu-item"]?.enabled, false),
            intervalSeconds: Math.max(0, asNumber(events.intervalSeconds ?? events.interval_seconds ?? events["every-n-seconds"]?.seconds, 0)),
            debounceMs: Math.max(0, asNumber(raw.debounce?.wait ?? raw.debounceMs ?? events.debounceMs, 500)),
        },
        palette: (raw.command_palette_availability ?? raw.palette) === "hidden" ? "hidden" : "enabled",
        prompts: Array.isArray(raw.prompts) ? raw.prompts.map((p: any) => normalizePrompt(p)) : [],
        variableDefaults: raw.variable_default_values && typeof raw.variable_default_values === "object"
            ? Object.fromEntries(Object.entries(raw.variable_default_values).map(([k, v]: [string, any]) => [k, asString(v?.default_value ?? v, "")]))
            : (raw.variableDefaults && typeof raw.variableDefaults === "object" ? {...raw.variableDefaults} : {}),
        timeoutMs: Math.max(0, asNumber(raw.timeoutMs ?? raw.timeout_ms, 0)),
        outputSeparator: asString(raw.outputSeparator ?? raw.output_separator, "\n"),
    };
    // 旧版只有 command；同步到平台默认，避免编辑平台命令时看不到。
    if (!def.platformCommands.default) def.platformCommands.default = def.command;
    if (!def.command) def.command = def.platformCommands.default;
    return def;
}

function normalizeCustomVariable(raw: any): CustomVariableDef {
    return {
        id: asString(raw?.id, newId("var")),
        name: asString(raw?.name ?? raw?.variable_name).replace(/^\{\{|\}\}$/g, ""),
        value: asString(raw?.value ?? raw?.default_value),
        description: asString(raw?.description),
    };
}

function normalizeCustomShell(raw: any): CustomShellDef {
    return {
        id: asString(raw?.id, newId("shell")),
        name: asString(raw?.name, "自定义 Shell"),
        executable: asString(raw?.executable ?? raw?.binary_path ?? raw?.binaryPath),
        args: asString(
            Array.isArray(raw?.shell_arguments) ? raw.shell_arguments.join(" ") : (raw?.args ?? raw?.arguments ?? raw?.shell_arguments ?? raw?.shell_command_wrapper),
            "-c {{command}}",
        ),
        cwdArg: asString(raw?.cwdArg ?? raw?.cwd_arg),
    };
}

export function normalizeShellData(raw: any): ShellData {
    const defaults = defaultSettings();
    const source = raw && typeof raw === "object" ? raw : {};
    const settingsRaw = source.settings && typeof source.settings === "object" ? source.settings : {};
    const settings: ShellGlobalSettings = {
        ...defaults,
        defaultShells: {
            windows: asString(settingsRaw.defaultShells?.windows ?? settingsRaw.default_shells?.win32 ?? settingsRaw.default_shells?.windows, defaults.defaultShells.windows),
            linux: asString(settingsRaw.defaultShells?.linux ?? settingsRaw.default_shells?.linux, defaults.defaultShells.linux),
            darwin: asString(settingsRaw.defaultShells?.darwin ?? settingsRaw.default_shells?.macintosh ?? settingsRaw.default_shells?.darwin, defaults.defaultShells.darwin),
        },
        defaultShell: asString(settingsRaw.defaultShell, defaults.defaultShell) as ShellFlavor,
        pathAdditions: {
            windows: asString(settingsRaw.pathAdditions?.windows ?? settingsRaw.environment_variable_path_augmentations?.win32, ""),
            linux: asString(settingsRaw.pathAdditions?.linux ?? settingsRaw.environment_variable_path_augmentations?.linux, ""),
            darwin: asString(settingsRaw.pathAdditions?.darwin ?? settingsRaw.environment_variable_path_augmentations?.macintosh, ""),
        },
        errorMessageDuration: asNumber(settingsRaw.errorMessageDuration ?? settingsRaw.error_message_duration, defaults.errorMessageDuration),
        notificationMessageDuration: asNumber(settingsRaw.notificationMessageDuration ?? settingsRaw.notification_message_duration, defaults.notificationMessageDuration),
        executionNotificationMode: ["always", "never", "auto"].includes(asString(settingsRaw.executionNotificationMode ?? settingsRaw.execution_notification_mode))
            ? asString(settingsRaw.executionNotificationMode ?? settingsRaw.execution_notification_mode) as ShellGlobalSettings["executionNotificationMode"]
            : defaults.executionNotificationMode,
        clipboardAlsoNotification: asBool(settingsRaw.clipboardAlsoNotification ?? settingsRaw.output_channel_clipboard_also_outputs_to_notification, defaults.clipboardAlsoNotification),
        notificationDecoratesOutput: asBool(settingsRaw.notificationDecoratesOutput ?? settingsRaw.output_channel_notification_decorates_output, defaults.notificationDecoratesOutput),
        eventsEnabled: asBool(settingsRaw.eventsEnabled ?? settingsRaw.enable_events, defaults.eventsEnabled),
        debug: asBool(settingsRaw.debug, false),
        maxOutputBytes: Math.max(4096, asNumber(settingsRaw.maxOutputBytes, defaults.maxOutputBytes)),
        maxVisibleLines: Math.max(3, asNumber(settingsRaw.maxVisibleLines ?? settingsRaw.max_visible_lines_in_shell_command_fields, defaults.maxVisibleLines)),
        defaultTimeoutMs: Math.max(1000, asNumber(settingsRaw.defaultTimeoutMs, defaults.defaultTimeoutMs)),
        commandPalettePrefix: asString(settingsRaw.commandPalettePrefix ?? settingsRaw.obsidian_command_palette_prefix, defaults.commandPalettePrefix),
        reExecuteLastCommand: asBool(settingsRaw.reExecuteLastCommand ?? settingsRaw.command_palette?.re_execute_last_shell_command?.enabled, defaults.reExecuteLastCommand),
        approveByEnter: asBool(settingsRaw.approveByEnter ?? settingsRaw.approve_modals_by_pressing_enter_key, defaults.approveByEnter),
        variableDefaults: settingsRaw.variableDefaults && typeof settingsRaw.variableDefaults === "object" ? {...settingsRaw.variableDefaults} : {},
        outputSeparator: asString(settingsRaw.outputSeparator, defaults.outputSeparator),
    };

    let commandsRaw: any[] = [];
    if (Array.isArray(source.commands)) commandsRaw = source.commands;
    else if (source.shell_commands && Array.isArray(source.shell_commands)) commandsRaw = source.shell_commands; // Obsidian data.json
    else if (source.shell_commands && typeof source.shell_commands === "object") commandsRaw = Object.values(source.shell_commands);
    else if (source.commands && typeof source.commands === "object") commandsRaw = Object.values(source.commands);

    const commands: ShellCommandDef[] = [];
    for (const rawCommand of commandsRaw) {
        if (!rawCommand || typeof rawCommand !== "object") continue;
        try {
            commands.push(normalizeCommand(rawCommand));
        } catch (error) {
            // 单条命令损坏不应让整个 Shell 命令库无法加载。
            console.warn("[syfe-shellcmd] 跳过无法解析的命令:", error);
        }
    }
    const seen = new Set<string>();
    for (const c of commands) {
        while (seen.has(c.id)) c.id = newId();
        seen.add(c.id);
    }

    return {
        version: asNumber(source.version, SHELL_DATA_VERSION),
        commands,
        settings,
        customVariables: Array.isArray(source.customVariables)
            ? source.customVariables.map(normalizeCustomVariable)
            : (Array.isArray(source.custom_variables) ? source.custom_variables.map(normalizeCustomVariable) : []),
        customShells: Array.isArray(source.customShells)
            ? source.customShells.map(normalizeCustomShell)
            : (Array.isArray(source.custom_shells) ? source.custom_shells.map(normalizeCustomShell) : []),
    };
}

export async function loadShellData(plugin: Plugin): Promise<ShellData> {
    if (data && dataPlugin === plugin) return data;
    dataPlugin = plugin;
    const raw = parseStoredData(await plugin.loadData(SHELL_STORAGE_KEY));
    data = normalizeShellData(raw);
    return data;
}

export async function ensureShellData(plugin: Plugin): Promise<ShellData> {
    return loadShellData(plugin);
}

export async function saveShellData(plugin: Plugin): Promise<void> {
    if (!data) return;
    await plugin.saveData(SHELL_STORAGE_KEY, data);
}

export function getShellCommands(): ShellCommandDef[] {
    return data?.commands || [];
}

export function getShellCommand(id: string): ShellCommandDef | undefined {
    return getShellCommands().find(c => c.id === id);
}

export async function saveShellCommands(plugin: Plugin, commands: ShellCommandDef[]): Promise<void> {
    const d = await ensureShellData(plugin);
    d.commands = commands.map(normalizeCommand);
    await saveShellData(plugin);
}

export function createShellCommand(name = "新命令", command = ""): ShellCommandDef {
    const def = defaultCommand();
    def.name = name;
    def.command = command;
    def.platformCommands.default = command;
    return def;
}

export async function deleteShellCommand(plugin: Plugin, id: string): Promise<boolean> {
    const d = await ensureShellData(plugin);
    const idx = d.commands.findIndex(c => c.id === id);
    if (idx < 0) return false;
    d.commands.splice(idx, 1);
    await saveShellData(plugin);
    return true;
}

export function getShellSettings(): ShellGlobalSettings {
    return data?.settings || defaultSettings();
}

export async function saveShellSettings(plugin: Plugin, settings: ShellGlobalSettings): Promise<void> {
    const d = await ensureShellData(plugin);
    d.settings = {...d.settings, ...settings};
    await saveShellData(plugin);
}

export function getCustomVariables(): CustomVariableDef[] {
    return data?.customVariables || [];
}

export async function saveCustomVariables(plugin: Plugin, vars: CustomVariableDef[]): Promise<void> {
    const d = await ensureShellData(plugin);
    d.customVariables = vars.map(normalizeCustomVariable);
    await saveShellData(plugin);
}

export function getCustomShells(): CustomShellDef[] {
    return data?.customShells || [];
}

export async function saveCustomShells(plugin: Plugin, shells: CustomShellDef[]): Promise<void> {
    const d = await ensureShellData(plugin);
    d.customShells = shells.map(normalizeCustomShell);
    await saveShellData(plugin);
}

export function resolveCustomShell(id: string): CustomShellDef | undefined {
    return getCustomShells().find(s => s.id === id || `custom:${s.id}` === id);
}

/** 当前平台应使用的命令正文：平台专属命令优先，否则 default。 */
export function resolvePlatformCommand(def: ShellCommandDef, platform = currentPlatform()): string {
    const platformCmd = def.platformCommands?.[platform];
    return (platformCmd && platformCmd.trim()) ? platformCmd : (def.platformCommands?.default || def.command || "");
}

/** 当前平台应使用的 Shell ID；命令级优先，其次全局平台默认，最后 auto。 */
export function resolveShellId(def: ShellCommandDef, settings = getShellSettings(), platform = currentPlatform()): ShellFlavor {
    const perCommand = def.shells?.[platform];
    if (perCommand && perCommand.trim()) return perCommand.trim();
    if (def.shell && def.shell !== "auto") return def.shell;
    const perPlatform = settings.defaultShells?.[platform];
    if (perPlatform && perPlatform.trim()) return perPlatform.trim();
    if (settings.defaultShell && settings.defaultShell !== "auto") return settings.defaultShell;
    return platform === "windows" ? "powershell" : (platform === "darwin" ? "zsh" : "bash");
}

export function shellDisplayName(id: ShellFlavor): string {
    const builtins: Record<string, string> = {
        auto: "自动",
        powershell: "Windows PowerShell",
        pwsh: "PowerShell 7",
        cmd: "cmd.exe",
        bash: "bash",
        sh: "sh",
        dash: "dash",
        zsh: "zsh",
    };
    if (builtins[id]) return builtins[id];
    const custom = resolveCustomShell(id);
    return custom ? `${custom.name}（自定义）` : id;
}

/** 解析参数模板，支持单/双引号包裹的空格。 */
export function splitArgs(template: string): string[] {
    const out: string[] = [];
    let cur = "";
    let quote = "";
    for (let i = 0; i < template.length; i++) {
        const ch = template[i];
        if (quote) {
            if (ch === quote && template[i - 1] !== "\\") quote = "";
            else cur += ch;
        } else if (ch === "'" || ch === '"') {
            quote = ch;
        } else if (/\s/.test(ch)) {
            if (cur) { out.push(cur); cur = ""; }
        } else {
            cur += ch;
        }
    }
    if (cur) out.push(cur);
    return out;
}

export interface ShellInvocation {
    file: string;
    args: string[];
    shellId: ShellFlavor;
    displayName: string;
    /** 用于 UI 展示的完整命令 */
    displayCommand: string;
    /** 子进程 stdout/stderr 编码；cmd 默认使用系统 OEM 代码页（中文 Windows 为 GBK） */
    outputEncoding?: "utf8" | "utf16le" | "gbk";
}

export function buildShellInvocation(def: ShellCommandDef, commandText: string, platform = currentPlatform(), settings = getShellSettings()): ShellInvocation {
    const shellId = resolveShellId(def, settings, platform);
    const displayCommand = commandText;
    if (shellId.startsWith("custom:")) {
        const custom = resolveCustomShell(shellId);
        if (!custom?.executable) throw new Error(`自定义 Shell 未配置可执行文件：${shellId}`);
        const template = custom.args || "-c {{command}}";
        const parts = splitArgs(template).map(part => part.replace(/\{\{!?(?:command|shell_command_content)\}\}/g, commandText));
        if (!/\{\{!?(?:command|shell_command_content)\}\}/.test(template)) parts.push(commandText);
        return {file: custom.executable, args: parts, shellId, displayName: custom.name, displayCommand};
    }
    if (shellId === "cmd") {
        // cmd 内建命令按控制台代码页输出，中文 Windows 下通常是 GBK；执行层按 GBK 解码。
        return {file: "cmd.exe", args: ["/d", "/s", "/c", commandText], shellId, displayName: "cmd.exe", displayCommand, outputEncoding: "gbk"};
    }
    if (shellId === "powershell") {
        // Windows PowerShell 5 的输出编码跟控制台代码页走，隐藏窗口时通常是 GBK。
        const wrapped = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${commandText}`;
        return {file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", wrapped], shellId, displayName: "Windows PowerShell", displayCommand};
    }
    if (shellId === "pwsh") {
        const wrapped = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${commandText}`;
        return {file: "pwsh", args: ["-NoProfile", "-NonInteractive", "-Command", wrapped], shellId, displayName: "PowerShell 7", displayCommand};
    }
    if (shellId === "sh") {
        return {file: "sh", args: ["-c", commandText], shellId, displayName: "sh", displayCommand};
    }
    if (shellId === "dash") {
        return {file: "dash", args: ["-c", commandText], shellId, displayName: "dash", displayCommand};
    }
    if (shellId === "zsh") {
        return {file: "zsh", args: ["-c", commandText], shellId, displayName: "zsh", displayCommand};
    }
    // auto / bash
    return {file: "bash", args: ["-c", commandText], shellId: shellId === "auto" ? "bash" : shellId, displayName: shellId === "auto" ? "bash" : shellId, displayCommand};
}
