// Tab / Dock 各视图共享的上下文。
// 只塞两样东西:插件(落盘用)与目标容器。其余状态一律从 store 现读 —— 不在这里复制数据快照,
// 免得视图之间出现"这边改了那边没改"的陈旧状态。
import {IPlannerPlugin} from "./store";

export interface ViewCtx {
    plugin: IPlannerPlugin;
    container: HTMLElement;
}

/** 「今日 / 驾驶舱 / 习惯 / 目标 / 任务 / 待办 / 计时 / 倒数日 / 日历 / 时间管理 / 统计 / 文件 / 财务 / 健身 / 营养 / 学习」十六个分区 */
export type ViewId = "today" | "cockpit" | "habits" | "goals" | "tasks" | "todo" | "timer" | "countdowns" | "calendar" | "timeline" | "stats" | "files" | "finance" | "fitness" | "nutrition" | "studies";

export interface ViewDef {
    id: ViewId;
    label: string;
    icon: string;
}
