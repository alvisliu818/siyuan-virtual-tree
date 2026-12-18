// 版本比较的视图层:取两侧内容 → 算差异 → 渲染(并排/内联)
//
// 比较的两侧都用 SideId 表示:
//   "current" = 编辑器里/磁盘上的当前内容(动态,每次比较重新取)
//   number    = 某条历史版本的时间戳(版本列表里 time 唯一,比下标稳:
//               新快照 unshift 进列表也不会让页签里选中的版本错位)
//
// 差异算法/渲染本身在 src/diff/ 下,与通用比较、OneDrive 冲突、冲突合并
// 共用同一套结果;这里只保留「版本来源」的解析。

import {readTextFile} from "../api/file";
import {peekModel} from "../editor/model-manager";
import {getVersions} from "./file-versions";
import {computeTextDiff, diffStatsText, renderDiffView, type DiffMode, type DiffResult} from "../diff/diff-view";

export type SideId = number | "current";
export type {DiffMode, DiffResult};

export function fmtTime(t: number): string {
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtSize(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

// 下拉选项:当前内容 + 全部历史版本(最新在前)
export interface VersionOption {
    id: SideId;
    label: string;
}

const VERSION_KIND_LABEL: Record<string, string> = {
    auto: "保存前",
    manual: "手动",
    autosave: "自动快照",
    "pre-restore": "恢复前备份",
};

function versionShortLabel(v: {time: number; label?: string; kind?: string}): string {
    const kind = v.kind && VERSION_KIND_LABEL[v.kind] ? VERSION_KIND_LABEL[v.kind] : "保存前";
    return `${fmtTime(v.time)}${v.label ? ` · ${v.label}` : ` · ${kind}`}`;
}

export function versionOptions(path: string): VersionOption[] {
    const opts: VersionOption[] = [{id: "current", label: "当前内容"}];
    for (const v of getVersions(path)) {
        opts.push({id: v.time, label: `${versionShortLabel(v)} · ${fmtSize(v.size)}`});
    }
    return opts;
}

// 取一侧内容。"current" 优先取编辑器里的模型(含未保存修改),文件没打开才读盘
export async function loadSide(path: string, id: SideId): Promise<string> {
    if (id === "current") {
        const model = peekModel(path);
        if (model) return model.getValue();
        try {
            return await readTextFile(path);
        } catch {
            return "";
        }
    }
    const v = getVersions(path).find(x => x.time === id);
    return v ? v.content : "";
}

// 单侧内容的标题(下拉里已选中项的短标签,给页签标题/提示用)
export function sideLabel(path: string, id: SideId): string {
    if (id === "current") return "当前内容";
    const v = getVersions(path).find(x => x.time === id);
    return v ? versionShortLabel(v) : "已删除的版本";
}

// 算差异(两侧内容都在这里取,调用方不需要关心来源)
export async function computeDiff(path: string, left: SideId, right: SideId): Promise<DiffResult> {
    const [a, b] = await Promise.all([loadSide(path, left), loadSide(path, right)]);
    return computeTextDiff(a, b);
}

// 把差异渲染进容器;返回被截断的行数(0 = 完整渲染)
export function renderDiff(
    container: HTMLElement,
    res: DiffResult,
    mode: DiffMode,
    onlyChanges: boolean,
): number {
    return renderDiffView(container, res.ops, {mode, onlyChanges, maxRows: 4000}).truncated;
}

// 统计文案:"共 3 处改动(+5 -2)"
export function statsText(res: DiffResult): string {
    return diffStatsText(res);
}
