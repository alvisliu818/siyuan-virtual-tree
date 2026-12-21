// 「习惯 · 目标 · 打卡 · 计时 · 任务 · 待办 · 倒数日」统一数据模型。
//
// 设计取舍(2026-10-19):
// - 全部存在插件自有的一份 planner.json(data/storage/petal/<插件名>/),不走思源文档。
//   理由:打卡/计时是高频写入,落到文档会带来块 ID 维护、同步冲突、手改文档等一大堆问题,
//   而这些数据本质是"面板私有的运行时数据",不是笔记内容。
// - 任务/待办**共用同一实体** Task:待办只是"清单(Inbox)+ 快速勾选"这个视图。
//   两条 entity 各自演化会导致两边永远同步不全(曾经的项目里踩过同类坑)。
// - 目标是任务的**聚合视角**:source=manual/tasks/habits 决定进度怎么算,
//   任务与习惯反向持有 goalId,两边改动任意一侧进度自动跟着变。

import {DEFAULT_TODAY_SECTION_ORDER, type TodaySectionId} from "./today-sections";

/** 本地日期键 YYYY-MM-DD(一律按本地时区,不用 toISOString —— 那会落到 UTC 上错位一天) */
export type DateKey = string;

/** 习惯重复频率 */
export type HabitFreq = "daily" | "weekly" | "perweek" | "monthly";

export interface Habit {
    id: string;
    name: string;
    /** 习惯类型：do=养成(打卡完成) / quit=戒除(记录破戒，连续无破戒天数) */
    kind?: "do" | "quit";
    /** emoji 或单字,不用 SVG(侧栏小空间里 emoji 渲染成本最低) */
    icon: string;
    /** 主题十六进制色,用于进度环与热力图 */
    color: string;
    freq: HabitFreq;
    /**
     * 生效的日子,freq 决定其含义:
     *  - daily  :忽略(每天都生效)
     *  - weekly :0=周日 … 6=周六
     *  - perweek:忽略(任意一天都可打卡,按每周 N 次计目标与连续)
     *  - monthly:1…31(遇到当月不足 31 天时按最后一天)
     */
    days: number[];
    /** freq=perweek 时的每周目标次数（1…7，默认 3） */
    perWeek?: number;
    /** 每日目标次数(喝水 8 杯 = 8),>=1 */
    target: number;
    /** 单位:次/杯/页/分钟 */
    unit: string;
    startDate: DateKey;
    /** 可选:挑战型习惯的结束日,过期后自动归档展示 */
    endDate?: DateKey;
    archived: boolean;
    note: string;
    /** 跳过日（休假/生病）：不算断签，也不进完成率分母；键为本地日期 YYYY-MM-DD */
    skips?: Record<DateKey, boolean>;
    /** 关联目标(打卡会推进该目标的 habits 型进度) */
    goalId?: string;
    /** 每日提醒时间 HH:MM(留空不提醒;到点未完成当天目标时发系统通知) */
    remindAt?: string;
    order: number;
    createdAt: number;
}

/** 某习惯在某一天的打卡聚合(count 支持一天内多次累加) */
export interface Checkin {
    count: number;
    note?: string;
    /** 最后一次更新时间戳 */
    at: number;
}

export type GoalSource = "manual" | "tasks" | "habits" | "checkins";

export type GoalStatus = "active" | "done" | "archived";

export interface Goal {
    id: string;
    title: string;
    desc: string;
    color: string;
    icon: string;
    /** 量化目标值(source=manual 时的分母) */
    targetValue: number;
    unit: string;
    /** source=manual 时手动推进的当前值 */
    manualValue: number;
    /** 进度来源 */
    source: GoalSource;
    /** 目标日(仅用于展示倒数,不参与进度计算) */
    due?: DateKey;
    status: GoalStatus;
    order: number;
    createdAt: number;
}

export type TaskStatus = "todo" | "doing" | "done";

/** 0=无 1=低 2=中 3=高 */
export type Priority = 0 | 1 | 2 | 3;

export interface Subtask {
    id: string;
    title: string;
    done: boolean;
}

/** 重复规则:完成任务后生成下一次 */
export interface RecurRule {
    every: number;
    unit: "day" | "week" | "month" | "year";
    /** 仅 unit=week：生效的星期（0=周日…6=周六）；留空=每 every 周同一星期几 */
    weekdays?: number[];
    /** 重复截止日期 YYYY-MM-DD：下一次日期晚于该日时不再生成（对应 Momentum 循环 until） */
    until?: DateKey;
    /** done = 完成后按完成日顺延;due = 按原定截止日顺延(避免逾期任务越滚越后) */
    from: "done" | "due";
}

/** 任务关联的邮件（只存摘要信息，不复制邮件正文） */
export interface TaskMailLink {
    id: string;
    /** 邮件主题/显示名 */
    subject: string;
    /** 发件人（可含显示名与地址，如 张三 <a@b.com>） */
    from?: string;
    /** 邮件位置/链接：imap://、outlook://、mailto:、本地 .eml/.md、siyuan:// 或网页邮箱链接；仅填发件人邮箱时点击会打开写信 */
    location?: string;
    /** 邮件日期 YYYY-MM-DD */
    date?: string;
    /** 摘要/备注 */
    note?: string;
    addedAt: number;
}

/** 任务关联的网页 */
export interface TaskWebLink {
    id: string;
    /** 网页标题 */
    title: string;
    /** 规范化后的 http/https URL */
    url: string;
    /** 备注/摘要 */
    note?: string;
    addedAt: number;
}

export interface Task {
    id: string;
    title: string;
    note: string;
    status: TaskStatus;
    doneAt?: number;
    /** 截止日 YYYY-MM-DD */
    due?: DateKey;
    /** 截止时间 HH:MM(可选,搭配 due) */
    dueTime?: string;
    priority: Priority;
    /** 所属清单(Inbox 清单即"待办") */
    listId: string;
    goalId?: string;
    habitId?: string;
    tags: string[];
    subtasks: Subtask[];
    /** 关联邮件：任务上下文中的邮件主题/发件人/邮件位置（imap://、outlook://、mailto:、本地文件或网页邮箱链接） */
    mailLinks?: TaskMailLink[];
    /** 关联网页：网页标题/URL/备注 */
    webLinks?: TaskWebLink[];
    /** 预估番茄数(番茄钟用) */
    estimatePomodoros?: number;
    /** 已完成番茄数 */
    donePomodoros?: number;
    /** 计时累计秒(由计时器回填) */
    spentSec: number;
    /** 所属项目(项目可选,用于分组统计与日程着色) */
    projectId?: string;
    /** 计划开始时间 HH:MM(日程/时间块用) */
    scheduledTime?: string;
    /** 计划结束时间 HH:MM(留空按预计时长或 60 分钟计算) */
    endTime?: string;
    /** 最晚截止日 DDL（Momentum TaskModal deadline：与计划日 due 独立，用于硬性截止提醒） */
    deadline?: DateKey;
    /** 最晚截止时刻 HH:MM（Momentum deadlineTime，缺省 09:00） */
    deadlineTime?: string;
    /** 预计时长(分钟) */
    estimatedMinutes?: number;
    recur?: RecurRule;
    /** 依赖的任务 id 列表（未全部完成时视为阻塞，对应 Operon 的依赖关系） */
    dependsOn?: string[];
    /** 提醒时间 HH:MM:设了 due 则在截止当天到点提醒,否则每天到点提醒(直到完成/删除) */
    remindAt?: string;
    /** 提前提醒分钟数：相对 due(+dueTime，缺省 09:00) 提前 N 分钟再提醒一次（Operon 提醒偏移） */
    remindBefore?: number;
    /** 工作计费任务（完成后按计费方式计入工作收入，对应 Momentum worklife task-tracker） */
    isWorkTask?: boolean;
    /** 计费方式：hour=按小时，day=按天 */
    paymentType?: "hour" | "day";
    /** 单价（元/小时 或 元/天） */
    rate?: number;
    /** 加班起算小时数（超过部分适用 overtimeMultiplier，仅按小时计费） */
    overtimeStart?: number;
    /** 加班倍率（如 1.5） */
    overtimeMultiplier?: number;
    /** 停放在无状态自由看板列中的列 id（Momentum worklife 自定义看板） */
    kanbanColumnId?: string;
    /** 逾期自动/手动顺延前的原截止日（Momentum carryOverOverdue 的 carriedOverFrom） */
    carriedOverFrom?: DateKey;
    /** Google Tasks 稳定同步键（Momentum googletasks / gtSync：google_id） */
    googleId?: string;
    /** 该任务所属的 Google Tasks 清单 id（google_list） */
    googleList?: string;
    /** 远端任务被删除后归档标记：不再参与同步，也不会被重新推回 Google */
    googleOrphaned?: boolean;
    order: number;
    createdAt: number;
    updatedAt: number;
}

export interface TaskList {
    id: string;
    name: string;
    color: string;
    icon: string;
    /** 内置 Inbox 清单不可删除 */
    builtin?: boolean;
    order: number;
}

/** 任务项目（Momentum worklife Task Tracker 按功能并入） */
export interface Project {
    id: string;
    name: string;
    color: string;
    icon: string;
    archived: boolean;
    order: number;
    createdAt: number;
}

/** 看板列定义（Momentum worklife 自定义看板）：statuses 为空即自由列，靠 Task.kanbanColumnId 停放 */
export interface KanbanColumnDef {
    id: string;
    title: string;
    icon: string;
    color: string;
    statuses: TaskStatus[];
    /** 列包含 doing 时，拖入是否自动开始任务计时（缺省 true） */
    autoStartTimer?: boolean;
}

/** 自定义看板各自记住的任务筛选快照 */
export interface KanbanBoardFilters {
    listId?: string;
    projectId?: string;
    status?: "open" | "all" | "done";
    priority?: number;
    goalId?: string;
}

export interface KanbanBoard {
    id: string;
    name: string;
    icon: string;
    columns: KanbanColumnDef[];
    filters?: KanbanBoardFilters;
    order: number;
    createdAt: number;
}

/** 任务时间日志：一次计时开始→结束的投入记录 */
export interface TimeLog {
    id: string;
    taskId: string;
    taskTitle: string;
    projectId?: string;
    startTime: number;
    endTime: number;
    /** 秒 */
    duration: number;
    date: DateKey;
}

/** 正在进行的任务计时（持久化，重启后可恢复） */
export interface ActiveTaskTimer {
    taskId: string;
    startedAt: number;
}

/** 体重管理（Momentum worklife Weight Tracker 按功能并入） */
export interface WeightEntry {
    id: string;
    date: DateKey;
    /** kg */
    weight: number;
    note?: string;
    updatedAt: number;
}

export interface WeightGoal {
    startWeight: number | null;
    targetWeight: number | null;
}

export interface WeightData {
    version: 1;
    entries: WeightEntry[];
    goal: WeightGoal;
}

export function createDefaultWeightData(): WeightData {
    return {version: 1, entries: [], goal: {startWeight: null, targetWeight: null}};
}

/** until = 距离还有 X 天(倒数);since = 已经过去 X 天(纪念日) */
export type CountdownKind = "until" | "since";

export interface Countdown {
    id: string;
    title: string;
    date: DateKey;
    time?: string;
    kind: CountdownKind;
    /** 每年重复(生日/周年):把年份换成最近一次 */
    repeatYearly: boolean;
    color: string;
    icon: string;
    note: string;
    pinned: boolean;
    order: number;
}

export type TimerMode = "pomodoro" | "stopwatch" | "countdown";
export type PomodoroPhase = "focus" | "short" | "long";

/** 一次完成的专注记录 */
export interface FocusSession {
    id: string;
    mode: TimerMode;
    phase?: PomodoroPhase;
    /** 实际时长(秒) */
    seconds: number;
    taskId?: string;
    habitId?: string;
    startedAt: number;
    endedAt: number;
    dateKey: DateKey;
}

/**
 * 计时器的持久化形态。
 * 关键:**不存 elapsedSec 绝对值而存 runningSince 时间戳** —— 页面刷新/重启后
 * 用它和 now 相减还原已过时长,否则面板一关计时就归零。
 */
export interface PersistedTimer {
    running: boolean;
    mode: TimerMode;
    phase: PomodoroPhase;
    /** 目标秒数(stopwatch 模式下无意义) */
    targetSec: number;
    /** 暂停时已累积的秒数 */
    elapsedSec: number;
    /** 运行中则为启动时刻的时间戳(ms),暂停时为 0 */
    runningSince: number;
    taskId?: string;
    habitId?: string;
    /** 倒计时标签（预设分钟或自定义时长文案） */
    countdownLabel?: string;
    /** 本次专注已经过的番茄数(用于决定何时进长休) */
    round: number;
}

/** 世界时钟城市（IANA 时区）；顺序即展示顺序 */
export interface ClockCity {
    id: string;
    name: string;
    tz: string;
}

export interface PomodoroConfig {
    focus: number;
    short: number;
    long: number;
    /** 每 N 个番茄后进长休 */
    longEvery: number;
    autoStartBreak: boolean;
    autoStartNext: boolean;
}

export interface PlannerSettings {
    pomodoro: PomodoroConfig;
    /** 倒计时模式的默认分钟数 */
    defaultCountdownMin: number;
    /** 倒计时快捷预设（分钟，展示为按钮并可直接起跑） */
    timerCountdownPresets: number[];
    /** 世界时钟城市列表（时钟标签展示 + 持久化） */
    clockCities: ClockCity[];
    /** 结束是否提示(应用内消息 + 系统通知) */
    notify: boolean;
    /** 任务到期 / 习惯打卡提醒(系统通知);总开关,关掉后 remindAt 一律不发 */
    remindersEnabled: boolean;
    /** Momentum notifyReminders：是否发任务到点 / 计划开始前 / 习惯每日提醒（关闭后仍保留超时、预计、倒数日通知） */
    notifyReminders: boolean;
    /** 提醒轮询间隔（毫秒，Momentum checkIntervalMs；默认 60000，限制 5000–600000） */
    reminderCheckIntervalMs: number;
    /** Momentum 通知服务：计划时段超时未完成时提醒 */
    notifyOverdue: boolean;
    /** Momentum 通知服务：任务累计计时超过预计时长时提醒 */
    notifyEstimateExceeded: boolean;
    /** Momentum 通知服务：倒数日 / 截止日当天、提前一天与过期提醒 */
    notifyDeadlines: boolean;
    /** 计划开始前提前多少分钟提醒（0 = 到点提醒，配合 due + scheduledTime 使用） */
    reminderLeadMinutes: number;
    /** Momentum carryOverOverdue：每天自动把逾期未完成的 todo 任务截止日顺延到今天（默认开启） */
    carryOverOverdue: boolean;
    /** 结束是否响铃(WebAudio 合成音,不带资源文件) */
    sound: boolean;
    /** 一周的第一天:0=周日 1=周一 */
    weekStart: 0 | 1;
    /** 习惯热力图的周数 */
    heatmapWeeks: number;
    /** 日历：显示 ISO 周号 */
    calShowWeekNumbers: boolean;
    /** 日历：隐藏周六周日 */
    calHideWeekends: boolean;
    /** 日历当日明细：是否显示当天新增的文件（参考 life homeCalendarShowAdded） */
    homeCalendarShowAdded: boolean;
    /** 日历当日明细：是否显示当天修改的文件（参考 life homeCalendarShowModified） */
    homeCalendarShowModified: boolean;
    /** 日历时间网格起始小时（0–23） */
    calStartHour: number;
    /** 日历时间网格结束小时（1–24） */
    calEndHour: number;
    /** 日历时间块每小时像素高度（28–120） */
    calHourHeight: number;
    /** 今日页区块展示顺序（参考 life homeSections.homeSectionOrder，id 见 today-sections.ts） */
    todaySectionOrder: TodaySectionId[];
    /** Momentum ntfy.sh 推送通知（手机/其它设备即使思源关闭也能收到延时推送与每日摘要） */
    ntfyEnabled: boolean;
    /** ntfy 主题（相当于频道名；留空时开启开关自动生成） */
    ntfyTopic: string;
    /** ntfy 服务地址（默认 https://ntfy.sh，可换自建/代理地址） */
    ntfyServer: string;
    /** 计划任务前推送：按任务计划时间提前 reminderLeadMinutes 分钟投递延时推送 */
    ntfyScheduledEnabled: boolean;
    /** 每日摘要推送 */
    ntfyDailyDigestEnabled: boolean;
    /** 每日摘要发送时间 HH:MM */
    ntfyDigestTime: string;
    /** true=用 ntfy X-Delay 预排（关闭思源也能收到）；false=仅思源开着时本地定时发送 */
    ntfyDigestDelayed: boolean;
    /** Momentum financeCurrency：货币符号覆盖（留空 = ¥） */
    financeCurrency: string;
    /** Momentum financeExportFolder：财务月报笔记目录相对 /data 的路径（留空 = 财务月报） */
    financeExportFolder: string;
    /** Momentum financeExcelExportFolder：Excel 直接保存目录（留空回退 financeExportFolder；两者都空=浏览器下载） */
    financeExcelExportFolder: string;
    /** 默认打开的任务看板 id（"default" 为内置看板） */
    defaultKanbanBoardId: string;
    /** Momentum Google Tasks 双向同步：总开关（默认关闭） */
    googleTasksEnabled: boolean;
    /** 启动后自动同步一次（参考 Momentum googleTasksSyncOnStartup） */
    googleTasksSyncOnStartup: boolean;
    /** Google OAuth Access Token（可直接粘贴，或由 Refresh Token 自动续期） */
    googleTasksAccessToken: string;
    googleTasksRefreshToken: string;
    googleTasksClientId: string;
    googleTasksClientSecret: string;
    /** Access Token 过期时间戳（毫秒）；0 表示未知 */
    googleTasksTokenExpiresAt: number;
    /** Tasks API 基地址（高级/测试用，默认官方 tasks/v1） */
    googleTasksApiBase: string;
    /** OAuth Token 端点（高级/测试用，默认 oauth2.googleapis.com/token） */
    googleTasksTokenUrl: string;
}

/** Google Tasks 上一次同步基线（三项核心字段；用于三方合并） */
export interface GoogleTasksBaseline {
    title: string;
    status: "needsAction" | "completed";
    due: string;
    notes?: string;
}

/** 本地删除但远端尚未删除的 Google 任务墓碑 */
export interface GoogleTasksPendingDelete {
    id: string;
    list: string;
}

/** Google Tasks 同步状态（随 planner.json 持久化） */
export interface GoogleTasksSyncState {
    /** Google task id -> 上次同步基线 */
    baselines: Record<string, GoogleTasksBaseline>;
    pendingDeletes: GoogleTasksPendingDelete[];
    /** 本地清单 id -> Google Tasks 清单 id */
    listMap: Record<string, string>;
    /** 本地已删除清单名墓碑：远端残留同名清单不再重新发现为本地清单 */
    ignoredLists: string[];
    lastSyncAt?: number;
    lastSummary?: string;
}

export function createDefaultGoogleTasksSyncState(): GoogleTasksSyncState {
    return {baselines: {}, pendingDeletes: [], listMap: {}, ignoredLists: []};
}

export type FinanceKind = "income" | "expense";
export type FinanceIncomeMode = "plan" | "fact" | "manual";

/** 工作收入分析的默认收入分类（用户可在分析面板里增删） */
export const DEFAULT_INCOME_CATEGORIES = ["工资", "奖金", "兼职", "理财", "红包", "其他"];

/** 用户自定义支出分类（Momentum FinanceTracker ExpenseCategories 按功能并入） */
export interface FinanceExpenseCategory {
    id: string;
    name: string;
    icon: string;
    keywords: string[];
    createdAt: number;
}

/** 一笔收支记录（Momentum Finances 按功能并入规划器） */
export interface FinanceEntry {
    id: string;
    kind: FinanceKind;
    amount: number;
    category: string;
    note: string;
    date: DateKey;
    createdAt: number;
}

export const EMERGENCY_FUND_ID = "emergency-fund";

/** 储蓄桶（应急基金固定存在；自定义桶可增删改） */
export interface SavingsBucket {
    id: string;
    name: string;
    kind: "reserve" | "custom";
    goal?: number;
    /** date -> 当日带符号的存入/取出净值 */
    log: Record<DateKey, number>;
}

/** 周期收支模板（每月/每周），可一键应用到某个月份 */
export interface RecurringItem {
    id: string;
    kind: FinanceKind;
    category: string;
    amount: number;
    note: string;
    freq: "monthly" | "weekly";
    /** 每月几号（1-28） */
    day?: number;
    /** 每周几（0=周日 .. 6=周六） */
    weekday?: number;
}

/** 工作收入分析里的额外收入来源（Momentum FinancialAnalytics 按功能并入）；独立于账本，仅用于收入分析口径 */
export interface FinanceIncomeSource {
    id: string;
    name: string;
    amount: number;
    date: DateKey;
    category: string;
    createdAt: number;
}

/** 月度预算分配计划 —— 支出分类额度 */
export interface BudgetPlanCategory {
    id: string;
    name: string;
    icon: string;
    amount: number;
    order: number;
}

/** 月度预算分配计划 —— 储蓄分配（按结余百分比自动重算） */
export interface BudgetPlanSavings {
    id: string;
    name: string;
    icon: string;
    amount: number;
    /** 占预算结余百分比（0 表示固定金额） */
    percent: number;
    order: number;
}

export interface MonthBudgetPlan {
    /** 计划月收入（仅用于计划分配，不影响账本实际收支） */
    income: number;
    categories: BudgetPlanCategory[];
    savings: BudgetPlanSavings[];
    /** 自由分配规则文本 */
    rules: string[];
    updatedAt: number;
}

export interface FinanceData {
    version: 1;
    entries: FinanceEntry[];
    /** YYYY-MM -> 月预算（0/缺失表示未设置） */
    budgets: Record<string, number>;
    /** 开始记账前的初始余额 */
    startingBalance: number;
    buckets: SavingsBucket[];
    recurring: RecurringItem[];
    /** YYYY-MM -> 收入口径：plan 预计 / fact 实际 / manual 手动（缺省按 manual 处理） */
    incomeModes: Record<string, FinanceIncomeMode>;
    /** YYYY-MM -> manual 口径下的手动月收入覆盖（键不存在则回退账本手动进账） */
    manualIncome: Record<string, number>;
    /** 工作收入分析：手动额外收入来源与收入分类（Momentum FinancialAnalytics） */
    manualIncomeSources: FinanceIncomeSource[];
    incomeCategories: string[];
    /** 用户自定义支出分类（内置支出分类仍在视图内定义） */
    expenseCategories: FinanceExpenseCategory[];
    /** YYYY-MM -> 月度预算分配计划（Momentum FinanceTracker Budget tab） */
    budgetPlans: Record<string, MonthBudgetPlan>;
    /** 银行卡管理：信用卡还款 / 免年费刷卡 / 储蓄卡活跃账户任务（按功能并入财务） */
    bankCards: BankCard[];
    bankSettings: BankCardSettings;
}

export type BankCardKind = "credit" | "debit";
export type BankFeeCycle = "current" | "next";

export interface BankCard {
    id: string;
    kind: BankCardKind;
    /** 发卡行 / 银行名称 */
    bankName: string;
    /** 卡片别名或尾号（只存显示名，不存完整卡号） */
    cardName: string;
    note: string;
    // —— 信用卡 ——
    /** 账单日（每月 1~31，按目标月最后一天钳制） */
    billDay?: number;
    /** 还款日（每月 1~31，按目标月最后一天钳制） */
    repaymentDay?: number;
    /** 还款提前几天提醒（缺省 3 天） */
    repaymentLeadDays?: number;
    /** 最近一次已还款日期 */
    lastRepaymentDate?: DateKey;
    /** 下一次还款到期日（任务完成后顺延，不随后续日期重算覆盖） */
    nextRepaymentDue?: DateKey;
    /** 年费金额（元/年，仅展示） */
    annualFeeAmount?: number;
    /** 年费收取日 MM-DD（每年同月同日循环） */
    annualFeeMonthDay?: string;
    /** 本期年费收取日（下一个年费日，按年滚动） */
    currentCycleDue?: DateKey;
    /** 下一年年费收取日 */
    nextCycleDue?: DateKey;
    /** 本期免年费需刷笔数（0=免年费/不跟踪） */
    currentRequired: number;
    /** 本期已刷笔数 */
    currentDone: number;
    /** 下一年免年费需刷笔数 */
    nextRequired: number;
    /** 下一年已刷笔数 */
    nextDone: number;
    // —— 储蓄卡 ——
    /** 保持活跃周期天数（缺省 90 天） */
    activityIntervalDays?: number;
    /** 上次主动交易日期 */
    lastActiveDate?: DateKey;
    /** 下次活跃任务到期日 */
    nextActiveDue?: DateKey;
    /** 活跃动作说明 */
    activityAction?: string;
    /** 管理费/余额要求备注（仅展示与提示） */
    managementFeeNote?: string;
    // —— 关联的规划器任务 ——
    repaymentTaskId?: string;
    activityTaskId?: string;
    createdAt: number;
    updatedAt: number;
}

export interface BankCardSettings {
    /** 每天计划刷卡次数（用于拆分多卡免年费总任务） */
    dailySwipeLimit: number;
    /** 总任务预计完成日前几天提醒 */
    reminderLeadDays: number;
    /** 拆分计划起始日（默认今天） */
    planStartDate?: DateKey;
    /** 银行卡任务所在清单 id */
    taskListId?: string;
    /** 多卡免年费总任务 id */
    masterTaskId?: string;
}

export function createDefaultBankCardSettings(): BankCardSettings {
    return {dailySwipeLimit: 6, reminderLeadDays: 2};
}

export function createDefaultSavingsBuckets(): SavingsBucket[] {
    return [{id: EMERGENCY_FUND_ID, name: "应急基金", kind: "reserve", log: {}}];
}

// ==== 健身训练（Momentum Fitness 按功能并入规划器） ====

export type ExerciseKind = "strength" | "cardio";

export interface FitnessSplit {
    id: string;
    name: string;
}

export interface FitnessExercise {
    id: string;
    name: string;
    /** 所属训练日（split id） */
    split: string;
    kind: ExerciseKind;
    /** 力量：组次，如 3x10 */
    sets: string;
    /** 力量：参考重量 kg */
    weight: number;
    /** 有氧：目标距离 km */
    targetDistance?: number;
    /** 有氧：目标时长 分钟 */
    targetDuration?: number;
}

export interface WorkoutExerciseLog {
    exercise: string;
    kind: ExerciseKind;
    weight?: number;
    sets?: string;
    distance?: number;
    duration?: number;
    feel?: string;
}

export interface WorkoutSession {
    id: string;
    date: DateKey;
    split: string;
    /** 本次训练总时长（分钟） */
    duration: number;
    exercises: WorkoutExerciseLog[];
    note: string;
    createdAt: number;
}

export interface ActiveWorkoutTimer {
    split: string;
    /** 开始（或最近一次继续）的时间戳 */
    startedAt: number;
    /** 暂停前累计秒数 */
    accumulatedSec: number;
    paused: boolean;
}

export interface FitnessData {
    version: 1;
    splits: FitnessSplit[];
    exercises: FitnessExercise[];
    workouts: WorkoutSession[];
    activeWorkoutTimer?: ActiveWorkoutTimer | null;
}

// ==== 营养记录（Momentum Nutrition 按功能并入规划器） ====

export interface MealItem {
    name: string;
    /** 份量（g） */
    qty: number;
    /** 该项总热量 kcal */
    cal: number;
    protein?: number;
    carbs?: number;
}

export interface MealPlan {
    id: string;
    name: string;
    emoji: string;
    items: MealItem[];
}

export interface MealLog {
    id: string;
    date: DateKey;
    mealId: string;
    items: MealItem[];
    createdAt: number;
}

export interface NutritionTargets {
    calories: number;
    protein: number;
    carbs: number;
    waterMl: number;
}

export interface NutritionData {
    version: 1;
    /** 固定四餐：早餐 / 午餐 / 晚餐 / 加餐 */
    plans: MealPlan[];
    logs: MealLog[];
    /** YYYY-MM-DD -> 饮水 ml */
    water: Record<string, number>;
    targets: NutritionTargets;
}

export const DEFAULT_FITNESS_SPLITS: FitnessSplit[] = [
    {id: "A", name: "胸 / 肩 / 三头"},
    {id: "B", name: "背 / 二头"},
    {id: "C", name: "腿"},
    {id: "D", name: "核心 / 有氧"},
];

export const DEFAULT_MEAL_PLANS: Array<{id: string; name: string; emoji: string}> = [
    {id: "breakfast", name: "早餐", emoji: "☕"},
    {id: "lunch", name: "午餐", emoji: "🍽️"},
    {id: "dinner", name: "晚餐", emoji: "🌙"},
    {id: "snacks", name: "加餐", emoji: "🍎"},
];

export const DEFAULT_NUTRITION_TARGETS: NutritionTargets = {
    calories: 2000,
    protein: 120,
    carbs: 200,
    waterMl: 2000,
};

export function createDefaultFitnessData(): FitnessData {
    return {
        version: 1,
        splits: DEFAULT_FITNESS_SPLITS.map(s => ({...s})),
        exercises: [],
        workouts: [],
        activeWorkoutTimer: null,
    };
}

export function createDefaultNutritionData(): NutritionData {
    return {
        version: 1,
        plans: DEFAULT_MEAL_PLANS.map(m => ({...m, items: []})),
        logs: [],
        water: {},
        targets: {...DEFAULT_NUTRITION_TARGETS},
    };
}

// ==== 学习看板（Momentum Studies 按功能并入规划器） ====

export interface StudyTopic {
    id: string;
    name: string;
    emoji: string;
}

export interface StudyColumn {
    id: string;
    name: string;
}

export interface StudyCard {
    id: string;
    title: string;
    topic: string;
    subtopic: string;
    status: string;
    url: string;
    date: DateKey;
    modified: number;
    order: number;
}

export interface StudiesData {
    version: 1;
    topics: StudyTopic[];
    columns: StudyColumn[];
    cards: StudyCard[];
}

export const DEFAULT_STUDY_COLUMNS: StudyColumn[] = [
    {id: "backlog", name: "📌 BACKLOG"},
    {id: "in-progress", name: "🔄 IN PROGRESS"},
    {id: "done", name: "✅ DONE"},
];

export function createDefaultStudiesData(): StudiesData {
    return {
        version: 1,
        topics: [],
        columns: DEFAULT_STUDY_COLUMNS.map(c => ({...c})),
        cards: [],
    };
}

// ==== 时间管理（时间线 / 日计划 / 周计划 / 周期计划 / 流转流动，参考「时间日志」行为链按功能并入） ====

export type TimeBlockStatus = "pending" | "doing" | "done" | "skipped";
export type TimeBlockOrigin = "manual" | "week" | "cycle";

/** 某一天时间线上的一个时间段：每个时间做什么 */
export interface TimeBlock {
    id: string;
    title: string;
    note: string;
    color: string;
    /** 开始时间 HH:MM */
    start: string;
    /** 结束时间 HH:MM；小于等于开始时间时表示跨到次日（如 23:00–01:00） */
    end: string;
    /** 关联任务（可选） */
    taskId?: string;
    /** 行为链：本段完成后自动流转到下一个待开始时间段 */
    flowNext: boolean;
    origin: TimeBlockOrigin;
    /** 模板来源 id（周计划/周期计划条目 id），用于重复套用时去重 */
    originId?: string;
    status: TimeBlockStatus;
    startedAt?: number;
    completedAt?: number;
}

export interface TimeDayPlan {
    date: DateKey;
    blocks: TimeBlock[];
    note?: string;
    updatedAt: number;
}

/** 周计划模板：定义一周里每个星期几做什么（weekdays: 0=周日 … 6=周六） */
export interface TimeWeekBlock {
    id: string;
    weekdays: number[];
    title: string;
    note: string;
    color: string;
    start: string;
    end: string;
    taskId?: string;
    flowNext: boolean;
}

/** 周期计划模板：定义一定周期内第几天、什么时间做什么 */
export interface TimeCycleBlock {
    id: string;
    /** 周期内第几天（1..periodDays） */
    dayIndex: number;
    title: string;
    note: string;
    color: string;
    start: string;
    end: string;
    taskId?: string;
    flowNext: boolean;
}

export interface TimeCyclePlan {
    id: string;
    name: string;
    icon: string;
    color: string;
    /** 周期长度（天），例如 7 / 30 / 90 */
    periodDays: number;
    /** 周期起始锚点：从这一天起每 periodDays 天一轮 */
    startDate: DateKey;
    blocks: TimeCycleBlock[];
    note: string;
    archived: boolean;
    order: number;
    createdAt: number;
}

/** 正在进行的流转（持久化，重启后仍可恢复已过时长） */
export interface TimeFlowState {
    date: DateKey;
    blockId: string;
    startedAt: number;
    /** 是否由上一段完成自动流转而来 */
    auto?: boolean;
}

export type TimeFlowResult = "done" | "skipped" | "stopped";

/** 实际流动记录：一段时间的真实开始/结束，用于复盘与统计 */
export interface TimeFlowLog {
    id: string;
    date: DateKey;
    blockId?: string;
    title: string;
    color: string;
    startedAt: number;
    endedAt: number;
    plannedSec: number;
    durationSec: number;
    result: TimeFlowResult;
    auto?: boolean;
}

export interface TimeManagementData {
    version: 1;
    /** YYYY-MM-DD -> 当天时间线（只存已展开或有手动安排的日期） */
    dayPlans: Record<DateKey, TimeDayPlan>;
    /** 周计划模板（按星期几重复） */
    weekBlocks: TimeWeekBlock[];
    /** 周期计划（自定义周期长度 + 起始日） */
    cycles: TimeCyclePlan[];
    flow: TimeFlowState | null;
    flowLogs: TimeFlowLog[];
    /** 自动流转：完成一段后自动开始下一待开始段 */
    autoFlow: boolean;
}

export function createDefaultTimeManagementData(): TimeManagementData {
    return {
        version: 1,
        dayPlans: {},
        weekBlocks: [],
        cycles: [],
        flow: null,
        flowLogs: [],
        autoFlow: true,
    };
}

export interface NotificationLogEntry {
    id: string;
    /** 触发时间戳(ms) */
    at: number;
    title: string;
    body: string;
    ok: boolean;
    /** 来源:提醒 / 番茄钟 / 计时结束 / 测试 */
    source: string;
    /** 失败原因或权限状态 */
    detail?: string;
}

export interface PlannerData {
    version: number;
    habits: Habit[];
    /** habitId -> dateKey -> Checkin */
    checkins: Record<string, Record<string, Checkin>>;
    goals: Goal[];
    tasks: Task[];
    lists: TaskList[];
    projects: Project[];
    kanbanBoards: KanbanBoard[];
    timeLogs: TimeLog[];
    activeTaskTimer: ActiveTaskTimer | null;
    weight: WeightData;
    countdowns: Countdown[];
    sessions: FocusSession[];
    finance: FinanceData;
    fitness: FitnessData;
    nutrition: NutritionData;
    studies: StudiesData;
    /** 时间管理：时间线 / 日计划 / 周计划 / 周期计划 / 流转流动 */
    timeManagement: TimeManagementData;
    timer: PersistedTimer;
    settings: PlannerSettings;
    /** 已发过的提醒:remindKey -> 触发日 YYYY-MM-DD(去重 + 重启后不重发) */
    notified: Record<string, string>;
    /** 最近系统通知记录(最多 100 条)，用于设置页诊断 */
    notificationHistory: NotificationLogEntry[];
    /** Google Tasks 同步状态与基线 */
    googleTasksSync: GoogleTasksSyncState;
}

export const PLANNER_VERSION = 1;

export const DEFAULT_POMODORO: PomodoroConfig = {
    focus: 25,
    short: 5,
    long: 15,
    longEvery: 4,
    autoStartBreak: true,
    autoStartNext: false,
};

export const DEFAULT_SETTINGS: PlannerSettings = {
    pomodoro: {...DEFAULT_POMODORO},
    defaultCountdownMin: 25,
    timerCountdownPresets: [5, 10, 25, 45, 60],
    clockCities: [],
    notify: true,
    remindersEnabled: true,
    notifyReminders: true,
    reminderCheckIntervalMs: 60000,
    notifyOverdue: true,
    notifyEstimateExceeded: true,
    notifyDeadlines: true,
    reminderLeadMinutes: 0,
    carryOverOverdue: true,
    sound: true,
    weekStart: 1,
    heatmapWeeks: 15,
    calShowWeekNumbers: true,
    calHideWeekends: false,
    homeCalendarShowAdded: true,
    homeCalendarShowModified: true,
    calStartHour: 8,
    calEndHour: 22,
    calHourHeight: 46,
    todaySectionOrder: DEFAULT_TODAY_SECTION_ORDER.slice(),
    ntfyEnabled: false,
    ntfyTopic: "",
    ntfyServer: "https://ntfy.sh",
    ntfyScheduledEnabled: false,
    ntfyDailyDigestEnabled: false,
    ntfyDigestTime: "06:00",
    ntfyDigestDelayed: true,
    financeCurrency: "",
    financeExportFolder: "",
    financeExcelExportFolder: "",
    defaultKanbanBoardId: "default",
    googleTasksEnabled: false,
    googleTasksSyncOnStartup: false,
    googleTasksAccessToken: "",
    googleTasksRefreshToken: "",
    googleTasksClientId: "",
    googleTasksClientSecret: "",
    googleTasksTokenExpiresAt: 0,
    googleTasksApiBase: "https://tasks.googleapis.com/tasks/v1",
    googleTasksTokenUrl: "https://oauth2.googleapis.com/token",
};

/** 内置 Inbox 清单 = 界面上的「待办」 */
export const INBOX_LIST_ID = "inbox";

export function createDefaultData(): PlannerData {
    return {
        version: PLANNER_VERSION,
        habits: [],
        checkins: {},
        goals: [],
        tasks: [],
        lists: [{id: INBOX_LIST_ID, name: "待办", color: "#4c8bff", icon: "📥", builtin: true, order: 0}],
        projects: [],
        kanbanBoards: [],
        timeLogs: [],
        activeTaskTimer: null,
        weight: createDefaultWeightData(),
        countdowns: [],
        sessions: [],
        finance: {
            version: 1, entries: [], budgets: {}, startingBalance: 0,
            buckets: createDefaultSavingsBuckets(), recurring: [], incomeModes: {}, manualIncome: {},
            manualIncomeSources: [], incomeCategories: DEFAULT_INCOME_CATEGORIES.slice(), expenseCategories: [], budgetPlans: {},
            bankCards: [], bankSettings: createDefaultBankCardSettings(),
        },
        fitness: createDefaultFitnessData(),
        nutrition: createDefaultNutritionData(),
        studies: createDefaultStudiesData(),
        timeManagement: createDefaultTimeManagementData(),
        notified: {},
        notificationHistory: [],
        googleTasksSync: createDefaultGoogleTasksSyncState(),
        timer: {
            running: false,
            mode: "pomodoro",
            phase: "focus",
            targetSec: DEFAULT_POMODORO.focus * 60,
            elapsedSec: 0,
            runningSince: 0,
            round: 0,
        },
        settings: {
            ...DEFAULT_SETTINGS,
            pomodoro: {...DEFAULT_POMODORO},
            timerCountdownPresets: [...DEFAULT_SETTINGS.timerCountdownPresets],
            clockCities: [],
        },
    };
}

// 习惯预设色板(侧栏空间小,统一偏中饱和,暗/亮主题都不会糊)
export const HABIT_COLORS = [
    "#e0574a", "#e8853c", "#d9a027", "#5aa84f", "#2fa89b",
    "#3d8fd1", "#4c6fdc", "#8257c9", "#c2569b", "#8a7c6b",
];

export const GOAL_COLORS = [
    "#e0574a", "#dd7a2f", "#c99a1f", "#57a34c", "#2ba597",
    "#3f8ed0", "#4b6fd6", "#7f56c6", "#bd5498", "#7d7360",
];

export function newId(prefix: string): string {
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}
