// 新标签页搜索匹配引擎：index = 名称/路径索引 + 思源块正文；switcher = Hearth Quick switcher 搜索栏引擎。
export type StartSearchEngine = "index" | "switcher";

const LS_KEY = "syfe-start-search-engine-v1";

export function loadStartSearchEngine(): StartSearchEngine {
    try {
        return localStorage.getItem(LS_KEY) === "switcher" ? "switcher" : "index";
    } catch {
        return "index";
    }
}

export function saveStartSearchEngine(value: StartSearchEngine): void {
    try {
        if (value === "switcher") localStorage.setItem(LS_KEY, "switcher");
        else localStorage.removeItem(LS_KEY);
    } catch {
        /* ignore */
    }
}