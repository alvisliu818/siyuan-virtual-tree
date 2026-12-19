// 文件图标主题加载器
// 解析 VSCode iconTheme JSON,将 SVG 图标应用到文件树和编辑器 Tab
//
// 时机说明:扩展是在 onLayoutReady 里异步加载的,加载完才有图标主题。
// 而页签、新标签页可能早就渲染好了(会话恢复),那时 getExtFileIcon() 恒返回 null,
// 画出来的是思源内置图标 —— 于是出现"要点一下才变成主题图标"。
// 下面这个事件让"图标主题就绪/切换"能被所有已渲染界面听到,各自重绘即可。
export const ICON_THEME_CHANGED_EVENT = "syfe:icon-theme-changed";

function notifyIconThemeChanged(): void {
    try {
        window.dispatchEvent(new CustomEvent(ICON_THEME_CHANGED_EVENT));
    } catch {
        // 非浏览器环境忽略
    }
}
// VSCode iconTheme JSON 结构:
//   {
//     "iconDefinitions": {
//       "folder": { "iconPath": "./icons/folder.svg" },
//       "typescript": { "iconPath": "./icons/file_type_typescript.svg" }
//     },
//     "folder": "folder",
//     "file": "file",
//     "fileExtensions": { "ts": "typescript", "tsx": "typescript" },
//     "fileNames": { "package.json": "npm" },
//     "languageIds": { "typescript": "typescript" }
//   }
import {InstalledExtension} from "./types";
import {
    iconRegistry as materialIconRegistry,
    fileExtensionKeys as materialFileExtensionKeys,
    fileNameKeys as materialFileNameKeys,
    folderNameKeys as materialFolderNameKeys,
    folderNameOpenKeys as materialFolderNameOpenKeys,
    defaultFileIconKey as materialDefaultFileIconKey,
    folderIconKey as materialFolderIconKey,
    folderOpenIconKey as materialFolderOpenIconKey,
} from "./material-icon-data";

// 内置 Material Icon Theme（Obsidian material-icon-theme 按功能合入）
// 数据来自 material-icon-theme 的 1126 个去重 SVG（含明暗两套）。
export const BUILTIN_MATERIAL_ICON_THEME_ID = "builtin:material-icon-theme";
export const MATERIAL_ICON_SETTINGS_KEY = "material-icon-theme.json";

export interface MaterialIconRule {
    extension: string;
    iconKey: string;
}

export interface MaterialIconSettings {
    applyToFiles: boolean;
    applyToFolders: boolean;
    applyToTabs: boolean;
    enableCustomRules: boolean;
    customRules: MaterialIconRule[];
}

export function defaultMaterialIconSettings(): MaterialIconSettings {
    return {
        applyToFiles: true,
        applyToFolders: true,
        applyToTabs: true,
        enableCustomRules: false,
        customRules: [],
    };
}

function normalizeMaterialIconSettings(raw: any): MaterialIconSettings {
    const base = defaultMaterialIconSettings();
    if (!raw || typeof raw !== "object") return base;
    const rules: MaterialIconRule[] = [];
    if (Array.isArray(raw.customRules)) {
        for (const item of raw.customRules) {
            const extension = String(item?.extension ?? "").trim().replace(/^\.+/, "").toLowerCase();
            const iconKey = String(item?.iconKey ?? "").trim();
            if (!extension || !iconKey) continue;
            if (!Object.prototype.hasOwnProperty.call(materialIconRegistry, iconKey)) continue;
            if (rules.some(r => r.extension === extension)) continue;
            rules.push({extension, iconKey});
        }
    }
    return {
        applyToFiles: raw.applyToFiles !== false,
        applyToFolders: raw.applyToFolders !== false,
        applyToTabs: raw.applyToTabs !== false,
        enableCustomRules: raw.enableCustomRules === true,
        customRules: rules,
    };
}

let materialIconSettings: MaterialIconSettings = defaultMaterialIconSettings();

export function getMaterialIconSettings(): MaterialIconSettings {
    return {
        ...materialIconSettings,
        customRules: materialIconSettings.customRules.map(r => ({...r})),
    };
}

export function getMaterialIconKeys(): string[] {
    return Object.keys(materialIconRegistry).sort();
}

function isDarkUi(): boolean {
    try {
        if (typeof document === "undefined") return false;
        const html = document.documentElement;
        const body = document.body;
        return Boolean(
            body?.classList.contains("theme-dark")
            || body?.getAttribute("data-theme-mode") === "dark"
            || html?.classList.contains("theme-dark")
            || html?.getAttribute("data-theme-mode") === "dark",
        );
    } catch {
        return false;
    }
}

function materialDataUri(key: string, dark?: boolean): string | null {
    if (!Object.prototype.hasOwnProperty.call(materialIconRegistry, key)) return null;
    const set = materialIconRegistry[key];
    if (!set) return null;
    const useDark = dark === undefined ? isDarkUi() : dark;
    return svgToDataUri(useDark ? set.dark : set.light);
}

export function getMaterialIconPreview(key: string, dark?: boolean): string | null {
    return materialDataUri(key, dark);
}

export async function loadMaterialIconSettings(plugin: any): Promise<MaterialIconSettings> {
    try {
        const raw = await plugin?.loadData?.(MATERIAL_ICON_SETTINGS_KEY);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        materialIconSettings = normalizeMaterialIconSettings(parsed);
    } catch {
        materialIconSettings = defaultMaterialIconSettings();
    }
    notifyIconThemeChanged();
    return getMaterialIconSettings();
}

export async function saveMaterialIconSettings(plugin: any, next: MaterialIconSettings): Promise<void> {
    materialIconSettings = normalizeMaterialIconSettings(next);
    try {
        await plugin?.saveData?.(MATERIAL_ICON_SETTINGS_KEY, JSON.stringify(materialIconSettings));
    } catch (e) {
        console.error("[siyuan-file-editor] 保存 Material 文件图标设置失败:", e);
    }
    notifyIconThemeChanged();
}

// 图标解析结果:返回 data URI 或 null(回退到默认图标)
export interface IconInfo {
    dataUri: string; // SVG 的 data URI
    width?: number;
    height?: number;
}

// 已加载的图标主题
interface LoadedIconTheme {
    extensionId: string;
    label: string;
    // iconDefinition name → SVG data URI
    icons: Map<string, string>;
    // 默认文件夹图标(折叠状态)
    folderIcon?: string;
    // 默认文件夹图标(展开状态)
    folderExpandedIcon?: string;
    // 默认文件图标
    fileIcon?: string;
    // 扩展名 → iconDefinition name
    fileExtensions: Map<string, string>;
    // 文件名 → iconDefinition name
    fileNames: Map<string, string>;
    // languageId → iconDefinition name
    languageIds: Map<string, string>;
    // 文件夹名 → iconDefinition name(折叠状态)
    folderNames: Map<string, string>;
    // 文件夹名 → iconDefinition name(展开状态)
    folderNamesExpanded: Map<string, string>;
    // 内置主题的浅色模式图标表（扩展主题只有一套颜色，可为空）
    iconsLight?: Map<string, string>;
    // 是否为内置 Material Icon Theme
    builtin?: boolean;
    // 主题声明了图标定义但一个都没解析出来(安装数据缺 SVG)
    iconsMissing?: boolean;
}

// 当前激活的图标主题
let activeIconTheme: LoadedIconTheme | null = null;
// 所有已加载的图标主题(供 UI 选择)
const loadedIconThemes: LoadedIconTheme[] = [];

// 构造内置 Material 图标主题：SVG 在模块加载时就绪，首屏无需等扩展异步加载。
function buildBuiltinMaterialTheme(): LoadedIconTheme {
    const icons = new Map<string, string>();
    const iconsLight = new Map<string, string>();
    for (const [key, set] of Object.entries(materialIconRegistry)) {
        if (!set) continue;
        icons.set(key, svgToDataUri(set.dark));
        iconsLight.set(key, svgToDataUri(set.light));
    }
    return {
        extensionId: BUILTIN_MATERIAL_ICON_THEME_ID,
        label: "Material Icon Theme（内置）",
        builtin: true,
        icons,
        iconsLight,
        fileIcon: materialDefaultFileIconKey,
        folderIcon: materialFolderIconKey,
        folderExpandedIcon: materialFolderOpenIconKey,
        fileExtensions: mapToMap(materialFileExtensionKeys),
        fileNames: mapToMap(materialFileNameKeys),
        languageIds: new Map(),
        folderNames: mapToMap(materialFolderNameKeys),
        folderNamesExpanded: mapToMap(materialFolderNameOpenKeys),
    };
}

const builtinMaterialTheme = buildBuiltinMaterialTheme();
loadedIconThemes.push(builtinMaterialTheme);
activeIconTheme = builtinMaterialTheme;

// 思源切换明暗主题时，内置图标需要换用另一套配色并通知界面重绘。
let lastObservedDarkUi = false;
let materialModeObserverStarted = false;
function watchMaterialThemeMode(): void {
    if (materialModeObserverStarted) return;
    if (typeof window === "undefined" || typeof document === "undefined" || typeof MutationObserver === "undefined" || !document.documentElement) return;
    materialModeObserverStarted = true;
    lastObservedDarkUi = isDarkUi();
    const onChange = () => {
        const dark = isDarkUi();
        if (dark === lastObservedDarkUi) return;
        lastObservedDarkUi = dark;
        if (activeIconTheme?.builtin) notifyIconThemeChanged();
    };
    try {
        const observer = new MutationObserver(onChange);
        observer.observe(document.documentElement, {attributes: true, attributeFilter: ["class", "data-theme-mode"]});
        if (document.body) {
            observer.observe(document.body, {attributes: true, attributeFilter: ["class", "data-theme-mode"]});
        } else {
            document.addEventListener("DOMContentLoaded", () => {
                try {
                    observer.observe(document.body, {attributes: true, attributeFilter: ["class", "data-theme-mode"]});
                } catch {
                    // 忽略
                }
            }, {once: true});
        }
    } catch {
        // 非浏览器环境忽略
    }
}
watchMaterialThemeMode();
function resolveThemeIcon(theme: LoadedIconTheme, key: string | undefined): string | null {
    if (!key) return null;
    if (theme.builtin && theme.iconsLight) {
        const map = isDarkUi() ? theme.icons : theme.iconsLight;
        return map.get(key) || null;
    }
    return theme.icons.get(key) || null;
}

// === 启动期快照(localStorage) ===
// 扩展在 onLayoutReady 里异步加载,而会话恢复的页签在那之前就开始渲染:
// activeIconTheme 还没就绪 → 首屏图标全是内置的,主题加载完才集体换装
// (用户看到的"一开始打开思源,页签图标不是主题图标")。
// 把上次激活的主题快照存进 localStorage(同步读),模块加载时就 seed 回来,
// 首屏直接用主题图标;真主题加载完成后内容一致,重绘是空操作,不会再变。
const ICON_CACHE_KEY = "syfe-icon-theme-cache-v1";

function mapToObj(m: Map<string, string>): Record<string, string> {
    const o: Record<string, string> = {};
    m.forEach((v, k) => { o[k] = v; });
    return o;
}

function objToMap(o: any): Map<string, string> {
    const m = new Map<string, string>();
    if (o) for (const [k, v] of Object.entries(o)) m.set(String(k).toLowerCase(), String(v));
    return m;
}

function serializeTheme(t: LoadedIconTheme): any {
    return {
        extensionId: t.extensionId,
        label: t.label,
        folderIcon: t.folderIcon || "",
        folderExpandedIcon: t.folderExpandedIcon || "",
        fileIcon: t.fileIcon || "",
        icons: mapToObj(t.icons),
        fileExtensions: mapToObj(t.fileExtensions),
        fileNames: mapToObj(t.fileNames),
        languageIds: mapToObj(t.languageIds),
        folderNames: mapToObj(t.folderNames),
        folderNamesExpanded: mapToObj(t.folderNamesExpanded),
    };
}

function deserializeTheme(o: any): LoadedIconTheme | null {
    try {
        if (!o || typeof o !== "object" || !o.icons) return null;
        return {
            extensionId: String(o.extensionId || ""),
            label: String(o.label || ""),
            icons: objToMap(o.icons),
            folderIcon: o.folderIcon || undefined,
            folderExpandedIcon: o.folderExpandedIcon || undefined,
            fileIcon: o.fileIcon || undefined,
            fileExtensions: objToMap(o.fileExtensions),
            fileNames: objToMap(o.fileNames),
            languageIds: objToMap(o.languageIds),
            folderNames: objToMap(o.folderNames),
            folderNamesExpanded: objToMap(o.folderNamesExpanded),
        };
    } catch {
        return null;
    }
}

function persistIconThemeSnapshot(): void {
    try {
        // 内置主题随模块同步就绪，无需也不该把上千个 data URI 塞进 localStorage。
        if (!activeIconTheme || activeIconTheme.builtin) {
            window.localStorage.removeItem(ICON_CACHE_KEY);
            return;
        }
        window.localStorage.setItem(ICON_CACHE_KEY, JSON.stringify(serializeTheme(activeIconTheme)));
    } catch {
        // 配额超限等:忽略,下次启动退化为首屏内置图标
    }
}

// 模块加载即同步 seed(早于任何界面渲染)
(function seedIconThemeFromCache(): void {
    try {
        const raw = window.localStorage.getItem(ICON_CACHE_KEY);
        if (!raw) return;
        const t = deserializeTheme(JSON.parse(raw));
        if (t && t.icons.size > 0) activeIconTheme = t;
    } catch {
        // 快照损坏则忽略,等真主题加载
    }
})();

// 加载扩展的图标主题贡献
export function loadIconThemes(extension: InstalledExtension): number {
    const contributes = extension.contributes;
    if (!contributes?.iconThemes || contributes.iconThemes.length === 0) return 0;

    let count = 0;
    for (const iconThemeContribution of contributes.iconThemes) {
        try {
            const themePath = normalizePath(iconThemeContribution.path);
            const content = extension.files[themePath];
            if (!content) {
                console.warn(`[siyuan-file-editor] 图标主题文件未找到: ${iconThemeContribution.path}`);
                continue;
            }
            const themeData = JSON.parse(content);
            const theme = parseIconTheme(themeData, extension, themePath);
            theme.extensionId = extension.id;
            theme.label = iconThemeContribution.label;
            // 主题声明了图标定义,却一个都没解析出来 —— 说明安装数据里缺 SVG
            // (常见于旧版本安装,或解包时 SVG 提取失败),此时需提示用户重装扩展
            theme.iconsMissing =
                Object.keys(themeData.iconDefinitions || {}).length > 0 && theme.icons.size === 0;
            loadedIconThemes.push(theme);
            count++;

            if (theme.iconsMissing) {
                console.warn(
                    `[siyuan-file-editor] 图标主题「${theme.label}」的 SVG 图标缺失,` +
                    `扩展 ${extension.id} 可能是在旧版本中安装的,请在扩展市场重新安装该扩展`,
                );
            }

            // 第一个加载的图标主题自动激活
            if (!activeIconTheme) {
                activeIconTheme = theme;
                console.log(`[siyuan-file-editor] 图标主题已激活: ${theme.label} (图标数: ${theme.icons.size})`);
            }
        } catch (e) {
            console.error(`[siyuan-file-editor] 加载图标主题失败 ${iconThemeContribution.path}:`, e);
        }
    }
    return count;
}

// 解析图标主题 JSON
function parseIconTheme(
    themeData: any,
    extension: InstalledExtension,
    themePath: string,
): LoadedIconTheme {
    const icons = new Map<string, string>();
    const iconDefs = themeData.iconDefinitions || {};
    const themeDir = getBasePath(themePath); // 主题文件所在目录(相对于 extension 根)

    for (const [name, def] of Object.entries(iconDefs) as [string, any][]) {
        if (def.iconPath) {
            // 解析 iconPath 相对于主题文件目录,得到相对于 extension 根的路径
            // 必须与 vsix-loader.ts 中的存储逻辑保持一致
            const iconRelPath = resolveRelativePath(themeDir, def.iconPath);
            const svgContent = extension.files[iconRelPath];
            if (svgContent) {
                icons.set(name, svgToDataUri(svgContent));
            }
        }
    }

    return {
        extensionId: "",
        label: "",
        icons,
        folderIcon: themeData.folder,
        folderExpandedIcon: themeData.folderExpanded,
        fileIcon: themeData.file,
        fileExtensions: mapToMap(themeData.fileExtensions),
        fileNames: mapToMap(themeData.fileNames),
        languageIds: mapToMap(themeData.languageIds),
        folderNames: mapToMap(themeData.folderNames),
        folderNamesExpanded: mapToMap(themeData.folderNamesExpanded),
    };
}

// 将 Record<string,string> 转为 Map<string,string>
function mapToMap(obj: Record<string, string> | undefined): Map<string, string> {
    const m = new Map<string, string>();
    if (obj) {
        for (const [k, v] of Object.entries(obj)) {
            m.set(k.toLowerCase(), v);
        }
    }
    return m;
}

// SVG 内容转 data URI
function svgToDataUri(svg: string): string {
    // 直接使用 encodeURIComponent 编码 SVG,比 base64 更小
    // 移除 XML 声明和注释以减小体积
    const cleaned = svg.replace(/<\?xml[^>]*\?>/, "").replace(/<!--[\s\S]*?-->/g, "").trim();
    return `data:image/svg+xml,${encodeURIComponent(cleaned)}`;
}

// 内置 Material 主题的文件图标解析（与参考 material-icon-theme 规则一致）：
// 自定义规则 → 目录限定文件名 → 精确文件名 → 最长扩展名后缀 → 默认文件图标
function resolveBuiltinMaterialFileIcon(theme: LoadedIconTheme, name: string): string | null {
    const lowerPath = String(name || "").toLowerCase().replace(/\\/g, "/");
    const segments = lowerPath.split("/").filter(Boolean);
    const lowerName = segments[segments.length - 1] || "";

    // 0. 自定义扩展名规则优先级最高
    if (materialIconSettings.enableCustomRules && materialIconSettings.customRules.length > 0) {
        const parts = lowerName.split(".");
        for (let i = 1; i < parts.length; i++) {
            const ext = parts.slice(i).join(".");
            const rule = materialIconSettings.customRules.find(r => r.extension === ext);
            if (rule) {
                const uri = resolveThemeIcon(theme, rule.iconKey)
                    || resolveThemeIcon(theme, theme.fileIcon || materialDefaultFileIconKey);
                if (uri) return uri;
            }
        }
    }

    // 1. 目录限定的文件名，如 .github/funding.yml
    if (segments.length >= 2) {
        const scopedKey = theme.fileNames.get(segments.slice(-2).join("/"));
        if (scopedKey) {
            const uri = resolveThemeIcon(theme, scopedKey);
            if (uri) return uri;
        }
    }

    // 2. 精确文件名
    const nameKey = theme.fileNames.get(lowerName);
    if (nameKey) {
        const uri = resolveThemeIcon(theme, nameKey);
        if (uri) return uri;
    }

    // 3. 扩展名匹配，最长后缀优先（如 d.ts 先于 ts）
    const parts = lowerName.split(".");
    for (let i = 1; i < parts.length; i++) {
        const ext = parts.slice(i).join(".");
        const extKey = theme.fileExtensions.get(ext);
        if (extKey) {
            const uri = resolveThemeIcon(theme, extKey);
            if (uri) return uri;
        }
    }

    // 4. 默认文件图标
    return resolveThemeIcon(theme, theme.fileIcon || materialDefaultFileIconKey);
}

// 获取文件夹图标
// name: 文件夹名(用于按名称匹配,如 src → folder-src 图标)
// expanded: 是否展开状态(展开状态使用不同的图标)
export function getFolderIcon(name?: string, expanded?: boolean): string | null {
    if (!activeIconTheme) return null;

    if (activeIconTheme.builtin) {
        if (!materialIconSettings.applyToFolders) return null;
        if (name) {
            const lowerName = String(name).toLowerCase();
            const folderNameMap = expanded
                ? activeIconTheme.folderNamesExpanded
                : activeIconTheme.folderNames;
            const nameIcon = folderNameMap.get(lowerName);
            if (nameIcon) {
                const icon = resolveThemeIcon(activeIconTheme, nameIcon);
                if (icon) return icon;
            }
        }
        const defaultIconKey = expanded
            ? activeIconTheme.folderExpandedIcon
            : activeIconTheme.folderIcon;
        const defaultIcon = resolveThemeIcon(activeIconTheme, defaultIconKey);
        if (defaultIcon) return defaultIcon;
        if (expanded) {
            return resolveThemeIcon(activeIconTheme, activeIconTheme.folderIcon);
        }
        return null;
    }

    // 1. 优先按文件夹名匹配
    if (name) {
        const lowerName = name.toLowerCase();
        const folderNameMap = expanded
            ? activeIconTheme.folderNamesExpanded
            : activeIconTheme.folderNames;
        const nameIcon = folderNameMap.get(lowerName);
        if (nameIcon) {
            const icon = activeIconTheme.icons.get(nameIcon);
            if (icon) return icon;
        }
    }

    // 2. 回退到默认文件夹图标
    const defaultIconKey = expanded
        ? activeIconTheme.folderExpandedIcon
        : activeIconTheme.folderIcon;
    if (defaultIconKey) {
        const icon = activeIconTheme.icons.get(defaultIconKey);
        if (icon) return icon;
    }

    // 3. 如果展开状态图标不存在,回退到折叠状态图标
    if (expanded && activeIconTheme.folderIcon) {
        const icon = activeIconTheme.icons.get(activeIconTheme.folderIcon);
        if (icon) return icon;
    }

    return null;
}

// 根据文件名获取文件图标
// context: "tab" 用于页签头（受 Material 主题的「应用到标签页」开关控制）
export function getFileIconFor(name: string, context: "default" | "tab" = "default"): string | null {
    if (!activeIconTheme) return null;

    if (activeIconTheme.builtin) {
        if (context === "tab" ? !materialIconSettings.applyToTabs : !materialIconSettings.applyToFiles) {
            return null;
        }
        return resolveBuiltinMaterialFileIcon(activeIconTheme, name);
    }

    const lowerName = name.toLowerCase();

    // 1. 优先精确匹配文件名
    const fileNameIcon = activeIconTheme.fileNames.get(lowerName);
    if (fileNameIcon) {
        const icon = activeIconTheme.icons.get(fileNameIcon);
        if (icon) return icon;
    }

    // 2. 扩展名匹配
    const dotIdx = name.lastIndexOf(".");
    if (dotIdx > 0) {
        const ext = name.slice(dotIdx + 1).toLowerCase();
        const extIcon = activeIconTheme.fileExtensions.get(ext);
        if (extIcon) {
            const icon = activeIconTheme.icons.get(extIcon);
            if (icon) return icon;
        }
    }

    // 3. 回退到默认文件图标
    if (activeIconTheme.fileIcon) {
        const icon = activeIconTheme.icons.get(activeIconTheme.fileIcon);
        if (icon) return icon;
    }

    return null;
}

// 是否有图标主题已激活
export function hasActiveIconTheme(): boolean {
    return activeIconTheme !== null;
}

// 获取所有已加载的图标主题
export function getLoadedIconThemes(): {extensionId: string; label: string}[] {
    return loadedIconThemes.map(t => ({extensionId: t.extensionId, label: t.label}));
}

// 获取"声明了图标定义但 SVG 全部缺失"的主题(安装数据不完整,需重装扩展)
export function getIconThemesWithMissingIcons(): {extensionId: string; label: string}[] {
    return loadedIconThemes
        .filter(t => t.iconsMissing)
        .map(t => ({extensionId: t.extensionId, label: t.label}));
}

// 激活指定图标主题
export function activateIconTheme(extensionId: string): boolean {
    const theme = loadedIconThemes.find(t => t.extensionId === extensionId);
    if (theme) {
        activeIconTheme = theme;
        return true;
    }
    return false;
}

function pickAutoIconTheme(): LoadedIconTheme | null {
    // 自动模式优先使用已安装扩展提供的图标主题；没有扩展主题时回退内置 Material。
    return loadedIconThemes.find(t => !t.builtin)
        || loadedIconThemes.find(t => t.builtin)
        || null;
}

// 按用户偏好激活图标主题
// pref: "" = 自动(优先扩展主题,其次内置 Material);"__none__" = 不使用图标主题;其他 = 主题 id
// 返回是否激活了图标主题(调用方据此决定是否刷新文件树)
export function activateIconThemeByPreference(pref: string): boolean {
    if (pref === "__none__") {
        activeIconTheme = null;
        persistIconThemeSnapshot();
        notifyIconThemeChanged();
        return false;
    }
    if (pref) {
        if (activateIconTheme(pref)) {
            persistIconThemeSnapshot();
            notifyIconThemeChanged();
            return true;
        }
        // 指定的主题已不存在(扩展被卸载)→ 回退自动
    }
    activeIconTheme = pickAutoIconTheme();
    persistIconThemeSnapshot();
    notifyIconThemeChanged();
    return activeIconTheme !== null;
}

// 当前激活的图标主题 id(无则 null)
export function getActiveIconThemeId(): string | null {
    return activeIconTheme ? activeIconTheme.extensionId : null;
}

// 移除扩展的图标主题
export function removeExtensionIconThemes(extensionId: string): void {
    if (extensionId === BUILTIN_MATERIAL_ICON_THEME_ID) return;
    const idx = loadedIconThemes.findIndex(t => t.extensionId === extensionId);
    if (idx >= 0) {
        // 如果移除的是当前激活的主题,回退到自动选择（优先其它扩展,其次内置）
        if (activeIconTheme?.extensionId === extensionId) {
            activeIconTheme = null;
            loadedIconThemes.splice(idx, 1);
            activeIconTheme = pickAutoIconTheme();
        } else {
            loadedIconThemes.splice(idx, 1);
        }
        persistIconThemeSnapshot();
        notifyIconThemeChanged();
    }
}

// 清理所有扩展图标主题（保留内置 Material 主题）
export function clearAllIconThemes(): void {
    const builtin = loadedIconThemes.find(t => t.builtin) || builtinMaterialTheme;
    loadedIconThemes.length = 0;
    loadedIconThemes.push(builtin);
    activeIconTheme = builtin;
    persistIconThemeSnapshot();
}

function normalizePath(p: string): string {
    return p.replace(/^\.\//, "").replace(/^\//, "");
}

function getBasePath(path: string): string {
    const parts = path.split("/");
    parts.pop();
    return parts.join("/");
}

// 解析相对路径,处理 . 和 ..
// baseDir: 基准目录(相对于 extension 根)
// relPath: 相对于 baseDir 的路径(可能包含 ./ ../)
// 返回: 相对于 extension 根的规范化路径
function resolveRelativePath(baseDir: string, relPath: string): string {
    const normalized = normalizePath(relPath);
    const parts = normalized.split("/");
    const result = baseDir ? baseDir.split("/").filter(Boolean) : [];
    for (const part of parts) {
        if (part === "..") {
            result.pop();
        } else if (part !== ".") {
            result.push(part);
        }
    }
    return result.join("/");
}
