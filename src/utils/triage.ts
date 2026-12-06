// 待处理中心的纯逻辑:忽略期过滤 + 按来源分组。
// 与 UI 解耦,后续可复用到侧边 dock。
export type TriageKind = "module" | "slow" | "conflict" | "lint" | "maintenance";

export interface TriageItem {
    key: string;
    kind: TriageKind;
    title: string;
    detail: string;
    module: string;
    path?: string;
}

export interface IgnoreMap {
    [key: string]: number;
}

export const TRIAGE_KIND_LABELS: Record<TriageKind, string> = {
    module: "启动失败",
    slow: "加载慢",
    conflict: "同步冲突",
    lint: "库问题",
    maintenance: "维护项",
};

export const TRIAGE_KIND_ORDER: TriageKind[] = ["module", "slow", "conflict", "lint", "maintenance"];

export function pruneIgnored(ignored: IgnoreMap, now = Date.now()): IgnoreMap {
    const out: IgnoreMap = {};
    for (const [key, until] of Object.entries(ignored)) {
        if (typeof until === "number" && until > now) out[key] = until;
    }
    return out;
}

export function activeItems(items: TriageItem[], ignored: IgnoreMap, now = Date.now()): TriageItem[] {
    const alive = pruneIgnored(ignored, now);
    return items
        .filter(i => !(alive[i.key] > now))
        .sort((a, b) => TRIAGE_KIND_ORDER.indexOf(a.kind) - TRIAGE_KIND_ORDER.indexOf(b.kind));
}

export function groupByKind(items: TriageItem[]): Array<{kind: TriageKind; items: TriageItem[]}> {
    return TRIAGE_KIND_ORDER
        .map(kind => ({kind, items: items.filter(i => i.kind === kind)}))
        .filter(g => g.items.length > 0);
}
