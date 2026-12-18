// Vault Pet 成长系统（参考 obsidian-vault-pet 的 growth / gamify / achievements / shop）。
// 经验公式：字数 ÷ 10 + 完成任务 × 5 + 专注分钟 × 1 + 每日目标 / 连续签到 / 任务 / 成就 / 商店喂食奖励。
// 全部为纯函数：输入旧状态 + 今日快照，输出新状态，方便宿主（hearth-extra-cards）持久化到 localStorage。

export const PET_MAX_LEVEL = 80;
/** 达到 Lv.80 所需经验：25 * (80 - 1)^2 = 156025 */
export const PET_XP_AT_MAX = 25 * (PET_MAX_LEVEL - 1) ** 2;
export const PET_STAR_XP = 2000;
export const PET_STAR_COINS = 500;

export const PET_DAILY_GOALS: Array<{chars: number; label: string}> = [
    {chars: 300, label: "300 字"},
    {chars: 500, label: "500 字"},
    {chars: 1000, label: "1000 字"},
    {chars: 1667, label: "1667 字"},
    {chars: 3000, label: "3000 字"},
];

export const PET_STREAK_GIFTS: Record<number, number> = {30: 500, 50: 800, 100: 1500, 200: 2500, 365: 5000};

export interface PetDayRecord {
    chars: number;
    tasks: number;
    focus: number;
    docs: number;
}

export interface PetGrowthState {
    xp: number;
    coins: number;
    startedAt: number;
    /** 累计字符合计（用于按 10 字 = 1 XP 换算，避免重复计） */
    charsTotal: number;
    charsDay: string;
    charsToday: number;
    tasksTotal: number;
    tasksDay: string;
    tasksToday: number;
    focusTotal: number;
    focusDay: string;
    focusToday: number;
    docsDay: string;
    docsToday: number;
    sessionsTotal: number;
    pettedTotal: number;
    dailyGoal: number;
    goalAwardDay: string;
    lastGoalDay: string;
    goalStreak: number;
    goalBestStreak: number;
    goalDays: number;
    streak: number;
    lastActiveDay: string;
    signDays: number;
    questDay: string;
    questClaimed: string[];
    questEverMarked: number;
    questsDone: number;
    allClearDay: string;
    allClearDays: number;
    achievements: string[];
    owned: Record<string, number>;
    fur: string;
    toyDay: string;
    toyPlays: number;
    history: Record<string, PetDayRecord>;
    welcomeAt: number;
}

export interface PetPulseSnapshot {
    day: string;
    charsToday: number;
    tasksDoneToday: number;
    focusMinToday: number;
    activeDocs: number;
    now?: number;
}

function dayNum(day: string): number {
    return Math.floor(new Date(`${day}T00:00:00`).getTime() / 86400000);
}

function prevDay(day: string): string {
    const d = new Date(`${day}T00:00:00`);
    d.setDate(d.getDate() - 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function defaultPetGrowth(now: number = Date.now()): PetGrowthState {
    return {
        xp: 0, coins: 0, startedAt: now,
        charsTotal: 0, charsDay: "", charsToday: 0,
        tasksTotal: 0, tasksDay: "", tasksToday: 0,
        focusTotal: 0, focusDay: "", focusToday: 0,
        docsDay: "", docsToday: 0,
        sessionsTotal: 0, pettedTotal: 0,
        dailyGoal: 1000, goalAwardDay: "", lastGoalDay: "", goalStreak: 0, goalBestStreak: 0, goalDays: 0,
        streak: 0, lastActiveDay: "", signDays: 0,
        questDay: "", questClaimed: [], questEverMarked: 0, questsDone: 0, allClearDay: "", allClearDays: 0,
        achievements: [], owned: {}, fur: "", toyDay: "", toyPlays: 0,
        history: {}, welcomeAt: 0,
    };
}

function num(v: unknown, min = 0, max = 1e12): number {
    const n = Number(v);
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, Math.round(n)));
}

export function sanitizePetGrowth(raw: any): PetGrowthState {
    const d = defaultPetGrowth();
    if (!raw || typeof raw !== "object") return d;
    const out: PetGrowthState = {
        ...d,
        xp: num(raw.xp),
        coins: num(raw.coins),
        startedAt: num(raw.startedAt) || d.startedAt,
        charsTotal: num(raw.charsTotal), charsDay: String(raw.charsDay || ""), charsToday: num(raw.charsToday),
        tasksTotal: num(raw.tasksTotal), tasksDay: String(raw.tasksDay || ""), tasksToday: num(raw.tasksToday),
        focusTotal: num(raw.focusTotal), focusDay: String(raw.focusDay || ""), focusToday: num(raw.focusToday),
        docsDay: String(raw.docsDay || ""), docsToday: num(raw.docsToday),
        sessionsTotal: num(raw.sessionsTotal), pettedTotal: num(raw.pettedTotal),
        dailyGoal: [300, 500, 1000, 1667, 3000].includes(Number(raw.dailyGoal)) ? Number(raw.dailyGoal) : 1000,
        goalAwardDay: String(raw.goalAwardDay || ""), lastGoalDay: String(raw.lastGoalDay || ""),
        goalStreak: num(raw.goalStreak), goalBestStreak: num(raw.goalBestStreak), goalDays: num(raw.goalDays),
        streak: num(raw.streak), lastActiveDay: String(raw.lastActiveDay || ""), signDays: num(raw.signDays),
        questDay: String(raw.questDay || ""),
        questClaimed: Array.isArray(raw.questClaimed) ? raw.questClaimed.filter((x: any) => typeof x === "string") : [],
        questEverMarked: num(raw.questEverMarked), questsDone: num(raw.questsDone),
        allClearDay: String(raw.allClearDay || ""), allClearDays: num(raw.allClearDays),
        achievements: Array.isArray(raw.achievements) ? Array.from(new Set(raw.achievements.filter((x: any) => typeof x === "string"))) as string[] : [],
        owned: {},
        fur: typeof raw.fur === "string" ? raw.fur : "",
        toyDay: String(raw.toyDay || ""), toyPlays: num(raw.toyPlays),
        history: {},
        welcomeAt: num(raw.welcomeAt),
    };
    if (raw.owned && typeof raw.owned === "object") {
        for (const [k, v] of Object.entries(raw.owned)) {
            const n = num(v);
            if (n > 0) out.owned[k] = n;
        }
    }
    if (raw.history && typeof raw.history === "object") {
        const keys = Object.keys(raw.history).sort().slice(-60);
        for (const k of keys) {
            const h = raw.history[k] || {};
            out.history[k] = {chars: num(h.chars), tasks: num(h.tasks), focus: num(h.focus), docs: num(h.docs)};
        }
    }
    return out;
}

export function petLevelFromXp(xp: number): number {
    return Math.min(PET_MAX_LEVEL, Math.floor(Math.sqrt(Math.max(0, xp) / 25)) + 1);
}

export function petStarsFromXp(xp: number): {stars: number; starProgress: number; starNext: number} {
    const over = Math.max(0, xp - PET_XP_AT_MAX);
    const stars = xp >= PET_XP_AT_MAX ? Math.floor(over / PET_STAR_XP) : 0;
    const into = xp >= PET_XP_AT_MAX ? over - stars * PET_STAR_XP : 0;
    return {
        stars,
        starProgress: into / PET_STAR_XP,
        starNext: xp >= PET_XP_AT_MAX ? PET_STAR_XP - into : PET_XP_AT_MAX - xp + PET_STAR_XP,
    };
}

export interface PetXpProgress {
    level: number;
    xp: number;
    into: number;
    need: number;
    pct: number;
    maxed: boolean;
    stars: number;
    starProgress: number;
    starNext: number;
}

export function petXpProgress(xp: number): PetXpProgress {
    const x = Math.max(0, Number(xp) || 0);
    const level = petLevelFromXp(x);
    const starInfo = petStarsFromXp(x);
    if (level >= PET_MAX_LEVEL) {
        return {
            level, xp: x, into: Math.round(starInfo.starProgress * PET_STAR_XP), need: PET_STAR_XP, pct: Math.round(starInfo.starProgress * 100),
            maxed: true, stars: starInfo.stars, starProgress: starInfo.starProgress, starNext: starInfo.starNext,
        };
    }
    const low = 25 * (level - 1) ** 2;
    const high = 25 * level ** 2;
    const into = x - low;
    const need = high - low;
    return {
        level, xp: x, into, need, pct: Math.max(0, Math.min(100, Math.round(into / need * 100))),
        maxed: false, stars: 0, starProgress: 0, starNext: high - x,
    };
}

/** 每日字数换金币：前 5000 字每 5 字 1 币，之后每 25 字 1 币。 */
export function petCoinsForChars(chars: number): number {
    const c = Math.max(0, Math.floor(chars));
    const first = Math.min(5000, c);
    const rest = Math.max(0, c - 5000);
    return Math.floor(first / 5) + Math.floor(rest / 25);
}

export interface PetFurDef {
    key: string;
    name: string;
    level?: number;
    stars?: number;
    body: string;
    accent: string;
}

export const PET_FURS: PetFurDef[] = [
    {key: "cheese", name: "奶酪", level: 1, body: "#F2C14E", accent: "#FFF3D6"},
    {key: "cream", name: "奶油", level: 4, body: "#F5E6C8", accent: "#FFFFFF"},
    {key: "gray", name: "灰蓝", level: 8, body: "#9AA0A6", accent: "#E8EAED"},
    {key: "white", name: "雪白", level: 12, body: "#F7F7F5", accent: "#D9D9D9"},
    {key: "black", name: "墨黑", level: 16, body: "#3A3A3C", accent: "#8E8E93"},
    {key: "ginger", name: "橘猫", level: 20, body: "#E08A3C", accent: "#FFE0B2"},
    {key: "socks", name: "白袜", level: 24, body: "#EDE3D2", accent: "#C9A27E"},
    {key: "silver", name: "银渐层", level: 29, body: "#C0C6CC", accent: "#FFFFFF"},
    {key: "choco", name: "巧克力", level: 34, body: "#7B4B2A", accent: "#D9B38C"},
    {key: "blue", name: "蓝猫", level: 39, body: "#6C8EBF", accent: "#DCE9F7"},
    {key: "calico", name: "三花", level: 44, body: "#F5E9D7", accent: "#C9773B"},
    {key: "lilac", name: "丁香紫", level: 50, body: "#C8A2C8", accent: "#F3E5F5"},
    {key: "peach", name: "蜜桃", level: 55, body: "#FFB5A7", accent: "#FFE5D9"},
    {key: "mint", name: "薄荷", level: 61, body: "#98D8C8", accent: "#E0F7F1"},
    {key: "gold", name: "鎏金", level: 67, body: "#D4AF37", accent: "#FFF4C2"},
    {key: "galaxy", name: "星河", level: 74, body: "#3B2F63", accent: "#B39DDB"},
    {key: "rainbow", name: "彩虹", level: 80, body: "#FF9AA2", accent: "#B5EAD7"},
    {key: "aurora", name: "极光", stars: 3, body: "#7CF5C4", accent: "#4DD0E1"},
    {key: "neon", name: "霓虹", stars: 5, body: "#39FF14", accent: "#FF10F0"},
    {key: "holo", name: "全息", stars: 8, body: "#C0C0C0", accent: "#FFD700"},
];

export function petFurByKey(key: string): PetFurDef | undefined {
    return PET_FURS.find(f => f.key === key);
}

export function petFurUnlocked(st: Pick<PetGrowthState, "xp" | "achievements" | "owned">, fur: PetFurDef): boolean {
    const level = petLevelFromXp(st.xp);
    if (fur.level && level >= fur.level) return true;
    if (fur.stars) {
        if (petStarsFromXp(st.xp).stars >= fur.stars) return true;
        return (st.owned[`fur_${fur.key}`] || 0) > 0;
    }
    return false;
}

// —— 每日任务 ——

export type PetQuestMetric = "chars" | "focus" | "tasks" | "docs" | "pet";
export interface PetQuestDef {
    id: PetQuestMetric;
    metric: PetQuestMetric;
    title: (target: number) => string;
    tiers: Record<"easy" | "normal" | "hard", [target: number, xp: number]>;
}

export const PET_QUEST_POOL: PetQuestDef[] = [
    {id: "chars", metric: "chars", title: n => `今日书写 ${n} 字`, tiers: {easy: [300, 30], normal: [1000, 60], hard: [3000, 120]}},
    {id: "focus", metric: "focus", title: n => `今日专注 ${n} 分钟`, tiers: {easy: [25, 35], normal: [50, 70], hard: [120, 120]}},
    {id: "tasks", metric: "tasks", title: n => `完成 ${n} 个任务`, tiers: {easy: [1, 25], normal: [3, 55], hard: [6, 100]}},
    {id: "docs", metric: "docs", title: n => `活跃 ${n} 篇文档`, tiers: {easy: [1, 20], normal: [3, 40], hard: [5, 70]}},
    {id: "pet", metric: "pet", title: n => `摸摸宠物 ${n} 次`, tiers: {easy: [1, 10], normal: [3, 20], hard: [5, 30]}},
];

export interface PetDailyQuest {
    id: string;
    title: string;
    metric: PetQuestMetric;
    tier: "easy" | "normal" | "hard";
    cur: number;
    target: number;
    xp: number;
    coins: number;
    claimed: boolean;
    done: boolean;
}

export function petDailyQuestIds(day: string): Array<{def: PetQuestDef; tier: "easy" | "normal" | "hard"; target: number; xp: number}> {
    const seed = ((dayNum(day) % PET_QUEST_POOL.length) + PET_QUEST_POOL.length) % PET_QUEST_POOL.length;
    const tiers: Array<"easy" | "normal" | "hard"> = ["easy", "normal", "hard"];
    return tiers.map((tier, i) => {
        const def = PET_QUEST_POOL[(seed + i) % PET_QUEST_POOL.length];
        const [target, xp] = def.tiers[tier];
        return {def, tier, target, xp};
    });
}

function questCur(st: PetGrowthState, metric: PetQuestMetric, ctx: {pettedToday?: number} = {}): number {
    if (metric === "chars") return st.charsToday;
    if (metric === "focus") return st.focusToday;
    if (metric === "tasks") return st.tasksToday;
    if (metric === "docs") return st.docsToday;
    if (metric === "pet") return Math.max(0, Number(ctx.pettedToday) || 0);
    return 0;
}

export function petDailyQuests(st: PetGrowthState, day: string, ctx: {pettedToday?: number} = {}): PetDailyQuest[] {
    const claimed = st.questDay === day ? st.questClaimed : [];
    return petDailyQuestIds(day).map(({def, tier, target, xp}) => {
        const cur = questCur(st, def.metric, ctx);
        return {
            id: `${def.id}:${tier}`,
            title: def.title(target),
            metric: def.metric,
            tier,
            cur: Math.min(cur, target),
            target,
            xp,
            coins: Math.round(xp / 4),
            claimed: claimed.includes(`${def.id}:${tier}`),
            done: cur >= target,
        };
    });
}

/** 领取每日任务奖励；三个任务全清额外 +100 XP。 */
export function claimPetQuest(st: PetGrowthState, questId: string, day: string, ctx: {pettedToday?: number} = {}): {ok: boolean; msg: string; gainedXp: number; gainedCoins: number} {
    if (st.questDay !== day) {
        st.questDay = day;
        st.questClaimed = [];
        st.questEverMarked = 0;
    }
    const q = petDailyQuests(st, day, ctx).find(x => x.id === questId);
    if (!q) return {ok: false, msg: "任务不存在", gainedXp: 0, gainedCoins: 0};
    if (q.claimed) return {ok: false, msg: "今日已领取", gainedXp: 0, gainedCoins: 0};
    if (!q.done) return {ok: false, msg: "任务尚未完成", gainedXp: 0, gainedCoins: 0};
    st.questClaimed.push(questId);
    st.questsDone += 1;
    let gainedXp = q.xp;
    const gainedCoins = q.coins;
    let msg = `领取任务奖励：+${q.xp} XP · +${q.coins} 金币`;
    st.xp += gainedXp;
    st.coins += gainedCoins;
    if (petDailyQuests(st, day, ctx).every(x => x.claimed) && st.allClearDay !== day) {
        st.allClearDay = day;
        st.allClearDays += 1;
        st.xp += 100;
        st.coins += 50;
        gainedXp += 100;
        msg += " · 全部完成 +100 XP +50 金币";
    }
    return {ok: true, msg, gainedXp, gainedCoins};
}

// —— 成就 ——

export interface PetAchievementDef {
    id: string;
    group: "write" | "task" | "focus" | "sign" | "goal" | "pet" | "level" | "star";
    icon: string;
    title: string;
    desc: string;
    target: number;
    cur: (st: PetGrowthState) => number;
    coins: number;
    xp: number;
}

export const PET_ACHIEVEMENTS: PetAchievementDef[] = [
    {id: "write_1", group: "write", icon: "✍️", title: "初笔", desc: "累计书写 100 字", target: 100, cur: s => s.charsTotal, coins: 30, xp: 0},
    {id: "write_1k", group: "write", icon: "📝", title: "千字", desc: "累计书写 1,000 字", target: 1000, cur: s => s.charsTotal, coins: 60, xp: 0},
    {id: "write_10k", group: "write", icon: "📖", title: "万字", desc: "累计书写 10,000 字", target: 10000, cur: s => s.charsTotal, coins: 150, xp: 30},
    {id: "write_50k", group: "write", icon: "📚", title: "五万字", desc: "累计书写 50,000 字", target: 50000, cur: s => s.charsTotal, coins: 300, xp: 0},
    {id: "write_100k", group: "write", icon: "🏆", title: "十万字", desc: "累计书写 100,000 字", target: 100000, cur: s => s.charsTotal, coins: 600, xp: 100},
    {id: "task_1", group: "task", icon: "✅", title: "第一件事", desc: "完成 1 个任务", target: 1, cur: s => s.tasksTotal, coins: 30, xp: 0},
    {id: "task_10", group: "task", icon: "🗂️", title: "效率新手上路", desc: "完成 10 个任务", target: 10, cur: s => s.tasksTotal, coins: 80, xp: 0},
    {id: "task_50", group: "task", icon: "🗃️", title: "执行者", desc: "完成 50 个任务", target: 50, cur: s => s.tasksTotal, coins: 200, xp: 0},
    {id: "task_200", group: "task", icon: "🎯", title: "收官达人", desc: "完成 200 个任务", target: 200, cur: s => s.tasksTotal, coins: 500, xp: 50},
    {id: "task_1000", group: "task", icon: "🏅", title: "千锤百炼", desc: "完成 1000 个任务", target: 1000, cur: s => s.tasksTotal, coins: 1200, xp: 0},
    {id: "focus_1", group: "focus", icon: "⏳", title: "起身专注", desc: "累计专注 25 分钟", target: 25, cur: s => s.focusTotal, coins: 30, xp: 0},
    {id: "focus_300", group: "focus", icon: "⌛", title: "五小时", desc: "累计专注 300 分钟", target: 300, cur: s => s.focusTotal, coins: 100, xp: 0},
    {id: "focus_1000", group: "focus", icon: "🕰️", title: "心流千分", desc: "累计专注 1,000 分钟", target: 1000, cur: s => s.focusTotal, coins: 250, xp: 0},
    {id: "focus_5000", group: "focus", icon: "🧘", title: "深度工作", desc: "累计专注 5,000 分钟", target: 5000, cur: s => s.focusTotal, coins: 600, xp: 100},
    {id: "sign_1", group: "sign", icon: "🌱", title: "第一天", desc: "累计活跃 1 天", target: 1, cur: s => s.signDays, coins: 20, xp: 0},
    {id: "streak_3", group: "sign", icon: "🔥", title: "坚持三天", desc: "连续活跃 3 天", target: 3, cur: s => s.streak, coins: 60, xp: 0},
    {id: "streak_7", group: "sign", icon: "🔥", title: "坚持一周", desc: "连续活跃 7 天", target: 7, cur: s => s.streak, coins: 150, xp: 0},
    {id: "streak_30", group: "sign", icon: "🌋", title: "月度不辍", desc: "连续活跃 30 天", target: 30, cur: s => s.streak, coins: 500, xp: 0},
    {id: "sign_100", group: "sign", icon: "📅", title: "百日同行", desc: "累计活跃 100 天", target: 100, cur: s => s.signDays, coins: 600, xp: 0},
    {id: "goal_1", group: "goal", icon: "🎯", title: "达标", desc: "达成每日书写目标 1 次", target: 1, cur: s => s.goalDays, coins: 30, xp: 0},
    {id: "goal_7", group: "goal", icon: "🎯", title: "目标常客", desc: "达成每日书写目标 7 次", target: 7, cur: s => s.goalDays, coins: 120, xp: 0},
    {id: "goal_30", group: "goal", icon: "🎯", title: "目标大师", desc: "达成每日书写目标 30 次", target: 30, cur: s => s.goalDays, coins: 400, xp: 0},
    {id: "goalrun_7", group: "goal", icon: "🌟", title: "连续达标一周", desc: "连续达成每日目标 7 天", target: 7, cur: s => s.goalBestStreak, coins: 250, xp: 50},
    {id: "pet_1", group: "pet", icon: "🐾", title: "初次见面", desc: "与宠物互动 1 次", target: 1, cur: s => s.pettedTotal, coins: 20, xp: 0},
    {id: "pet_50", group: "pet", icon: "💛", title: "五十次陪伴", desc: "与宠物互动 50 次", target: 50, cur: s => s.pettedTotal, coins: 80, xp: 0},
    {id: "pet_200", group: "pet", icon: "💞", title: "形影不离", desc: "与宠物互动 200 次", target: 200, cur: s => s.pettedTotal, coins: 250, xp: 0},
    {id: "level_5", group: "level", icon: "⭐", title: "Lv.5", desc: "成长到 Lv.5", target: 5, cur: s => petLevelFromXp(s.xp), coins: 80, xp: 0},
    {id: "level_20", group: "level", icon: "🌟", title: "Lv.20", desc: "成长到 Lv.20", target: 20, cur: s => petLevelFromXp(s.xp), coins: 300, xp: 0},
    {id: "level_50", group: "level", icon: "💫", title: "Lv.50", desc: "成长到 Lv.50", target: 50, cur: s => petLevelFromXp(s.xp), coins: 800, xp: 0},
    {id: "level_80", group: "level", icon: "👑", title: "满级", desc: "成长到 Lv.80", target: 80, cur: s => petLevelFromXp(s.xp), coins: 1500, xp: 100},
    {id: "star_1", group: "star", icon: "✨", title: "第一颗星", desc: "满级后累积 1 颗星", target: 1, cur: s => petStarsFromXp(s.xp).stars, coins: 200, xp: 0},
];

export interface PetAchievementView extends PetAchievementDef {
    curValue: number;
    done: boolean;
    claimed: boolean;
    pct: number;
}

export function petAchievementsView(st: PetGrowthState): PetAchievementView[] {
    return PET_ACHIEVEMENTS.map(a => {
        const curValue = a.cur(st);
        return {
            ...a,
            curValue: Math.min(Math.max(0, curValue), a.target),
            done: curValue >= a.target,
            claimed: st.achievements.includes(a.id),
            pct: Math.max(0, Math.min(100, Math.round(curValue / a.target * 100))),
        };
    });
}

/** 解锁已达成但尚未记录的成就，并把奖励（金币 / XP）计入状态。 */
export function unlockPetAchievements(st: PetGrowthState): string[] {
    const unlocked: string[] = [];
    for (const a of PET_ACHIEVEMENTS) {
        if (st.achievements.includes(a.id)) continue;
        if (a.cur(st) >= a.target) {
            st.achievements.push(a.id);
            st.coins += a.coins;
            st.xp += a.xp;
            unlocked.push(a.id);
        }
    }
    return unlocked;
}

// —— 商店 ——

export interface PetShopItem {
    id: string;
    name: string;
    icon: string;
    price: number;
    kind: "food" | "toy" | "fur";
    desc: string;
    fur?: string;
    xp?: number;
    stars?: number;
}

export const PET_SHOP_ITEMS: PetShopItem[] = [
    {id: "food_fish", name: "小鱼干", icon: "🐟", price: 6, kind: "food", desc: "喂食 +15 XP", xp: 15},
    {id: "food_milk", name: "牛奶", icon: "🥛", price: 8, kind: "food", desc: "喂食 +20 XP", xp: 20},
    {id: "food_churu", name: "猫条", icon: "🍡", price: 10, kind: "food", desc: "喂食 +25 XP", xp: 25},
    {id: "food_can", name: "罐头", icon: "🥫", price: 12, kind: "food", desc: "喂食 +30 XP", xp: 30},
    {id: "food_cake", name: "小蛋糕", icon: "🍰", price: 30, kind: "food", desc: "喂食 +70 XP", xp: 70},
    {id: "toy_yarn", name: "毛线球", icon: "🧶", price: 15, kind: "toy", desc: "逗它玩：每日前 5 次每次 +2 XP"},
    {id: "toy_wand", name: "逗猫棒", icon: "🪄", price: 25, kind: "toy", desc: "逗它玩：每日前 5 次每次 +2 XP"},
    {id: "toy_box", name: "纸箱", icon: "📦", price: 40, kind: "toy", desc: "逗它玩：每日前 5 次每次 +2 XP"},
    {id: "fur_aurora", name: "极光毛", icon: "🌈", price: 1500, kind: "fur", desc: "Lv.80 后 3 星毛色，可购买", fur: "aurora", stars: 3},
    {id: "fur_neon", name: "霓虹毛", icon: "🌃", price: 2500, kind: "fur", desc: "Lv.80 后 5 星毛色，可购买", fur: "neon", stars: 5},
    {id: "fur_holo", name: "全息毛", icon: "💠", price: 4000, kind: "fur", desc: "Lv.80 后 8 星毛色，可购买", fur: "holo", stars: 8},
];

export function petShopItemById(id: string): PetShopItem | undefined {
    return PET_SHOP_ITEMS.find(i => i.id === id);
}

export function buyPetShopItem(st: PetGrowthState, itemId: string): {ok: boolean; msg: string} {
    const item = petShopItemById(itemId);
    if (!item) return {ok: false, msg: "商品不存在"};
    if (st.coins < item.price) return {ok: false, msg: `金币不足：需要 ${item.price}，当前 ${st.coins}`};
    if (item.kind === "fur") {
        const fur = petFurByKey(item.fur || "");
        if (fur && petFurUnlocked(st, fur) && !(st.owned[item.id] > 0) && petStarsFromXp(st.xp).stars >= (item.stars || 0)) {
            return {ok: false, msg: "已达到对应星级，无需购买"};
        }
        if (st.owned[item.id] > 0) return {ok: false, msg: "已拥有该毛色"};
        st.coins -= item.price;
        st.owned[item.id] = 1;
        return {ok: true, msg: `购买成功：${item.name}（在衣橱中更换）`};
    }
    st.coins -= item.price;
    st.owned[item.id] = (st.owned[item.id] || 0) + 1;
    return {ok: true, msg: `购买成功：${item.name}`};
}

/** 喂食（消耗 food）或逗玩（toy 可重复，每日前 5 次 +2 XP）。 */
export function usePetShopItem(st: PetGrowthState, itemId: string, day: string): {ok: boolean; msg: string; gainedXp: number} {
    const item = petShopItemById(itemId);
    if (!item) return {ok: false, msg: "商品不存在", gainedXp: 0};
    if (item.kind === "food") {
        if ((st.owned[itemId] || 0) <= 0) return {ok: false, msg: "还没有这个食物，先去商店买一个", gainedXp: 0};
        st.owned[itemId] -= 1;
        if (st.owned[itemId] <= 0) delete st.owned[itemId];
        const xp = item.xp || 0;
        st.xp += xp;
        st.pettedTotal += 1;
        return {ok: true, msg: `${item.name} 吃得很开心：+${xp} XP`, gainedXp: xp};
    }
    if (item.kind === "toy") {
        if ((st.owned[itemId] || 0) <= 0) return {ok: false, msg: "还没有这个玩具", gainedXp: 0};
        if (st.toyDay !== day) { st.toyDay = day; st.toyPlays = 0; st.pettedTotal += 1; }
        if (st.toyPlays >= 5) return {ok: true, msg: "今天已经玩够 5 次啦，明天再来", gainedXp: 0};
        st.toyPlays += 1;
        st.xp += 2;
        st.coins += 1;
        return {ok: true, msg: `玩得很开心：+2 XP · +1 金币（今日第 ${st.toyPlays}/5 次）`, gainedXp: 2};
    }
    return {ok: false, msg: "毛色请到衣橱里更换", gainedXp: 0};
}

export function setPetFur(st: PetGrowthState, furKey: string): {ok: boolean; msg: string} {
    const fur = petFurByKey(furKey);
    if (!fur) return {ok: false, msg: "未知毛色"};
    if (!petFurUnlocked(st, fur)) return {ok: false, msg: `尚未解锁：${fur.level ? `Lv.${fur.level} 解锁` : `${fur.stars} 星解锁`}`};
    st.fur = fur.key;
    return {ok: true, msg: `已更换毛色：${fur.name}`};
}

// —— 同步 ——

export interface PetGrowthSyncResult {
    state: PetGrowthState;
    changed: boolean;
    gainedXp: number;
    gainedCoins: number;
    levelUp: boolean;
    fromLevel: number;
    toLevel: number;
    newAchievements: string[];
    goalJustMet: boolean;
    streakMilestone: number;
}

/**
 * 把今日快照同步进成长状态：
 * - 字数每 10 字 +1 XP，前 5000 字每 5 字 +1 金币，之后每 25 字 +1 金币
 * - 完成任务每个 +5 XP +5 金币
 * - 专注每分钟 +1 XP +2 金币
 * - 首次同步赠送欢迎礼 1000 金币
 * - 当天书写首次达到每日目标：+100 金币 +50 XP，计入连续达标
 * - 每天有活跃（字数/任务/专注/文档）即签到，连续签到里程碑发金币（30/50/100/200/365 天）
 */
export function syncPetGrowth(raw: any, snap: PetPulseSnapshot): PetGrowthSyncResult {
    const now = snap.now ?? Date.now();
    const st = sanitizePetGrowth(raw);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(snap.day) ? snap.day : new Date(now).toISOString().slice(0, 10);
    const beforeXp = st.xp;
    const beforeCoins = st.coins;
    const fromLevel = petLevelFromXp(st.xp);
    let changed = false;
    let gainedXp = 0;
    let gainedCoins = 0;
    let goalJustMet = false;
    let streakMilestone = 0;

    if (!st.welcomeAt) {
        st.welcomeAt = now;
        st.startedAt = st.startedAt || now;
        st.coins += 1000;
        gainedCoins += 1000;
        changed = true;
    }

    // 每日计数归零
    if (st.charsDay !== day) { st.charsDay = day; st.charsToday = 0; changed = true; }
    if (st.tasksDay !== day) { st.tasksDay = day; st.tasksToday = 0; changed = true; }
    if (st.focusDay !== day) { st.focusDay = day; st.focusToday = 0; changed = true; }
    if (st.docsDay !== day) { st.docsDay = day; st.docsToday = 0; changed = true; }
    if (st.questDay !== day) { st.questDay = day; st.questClaimed = []; st.questEverMarked = 0; changed = true; }

    // 字数
    const charsNow = Math.max(0, Math.round(Number(snap.charsToday) || 0));
    if (charsNow > st.charsToday) {
        const delta = charsNow - st.charsToday;
        const oldTotal = st.charsTotal;
        st.charsTotal += delta;
        st.charsToday = charsNow;
        const xpDelta = Math.floor(st.charsTotal / 10) - Math.floor(oldTotal / 10);
        const coinDelta = petCoinsForChars(charsNow) - petCoinsForChars(charsNow - delta);
        st.xp += xpDelta;
        st.coins += coinDelta;
        gainedXp += xpDelta;
        gainedCoins += coinDelta;
        changed = true;
    } else if (charsNow < st.charsToday) {
        // 数据源波动（例如索引尚未更新）不回收，保持单调
    }

    // 任务
    const tasksNow = Math.max(0, Math.round(Number(snap.tasksDoneToday) || 0));
    if (tasksNow > st.tasksToday) {
        const delta = tasksNow - st.tasksToday;
        st.tasksToday = tasksNow;
        st.tasksTotal += delta;
        st.xp += delta * 5;
        st.coins += delta * 5;
        gainedXp += delta * 5;
        gainedCoins += delta * 5;
        changed = true;
    }

    // 专注（分钟）
    const focusNow = Math.max(0, Math.round(Number(snap.focusMinToday) || 0));
    if (focusNow > st.focusToday) {
        const delta = focusNow - st.focusToday;
        st.focusToday = focusNow;
        st.focusTotal += delta;
        st.xp += delta;
        st.coins += delta * 2;
        gainedXp += delta;
        gainedCoins += delta * 2;
        changed = true;
    }

    // 今日活跃文档
    const docsNow = Math.max(0, Math.round(Number(snap.activeDocs) || 0));
    if (docsNow > st.docsToday) {
        st.docsToday = docsNow;
        changed = true;
    }

    // 每日目标
    if (st.charsToday >= st.dailyGoal && st.goalAwardDay !== day) {
        st.goalAwardDay = day;
        st.goalDays += 1;
        st.lastGoalDay === prevDay(day) ? (st.goalStreak += 1) : (st.goalStreak = 1);
        st.goalBestStreak = Math.max(st.goalBestStreak, st.goalStreak);
        st.lastGoalDay = day;
        st.xp += 50;
        st.coins += 100;
        gainedXp += 50;
        gainedCoins += 100;
        goalJustMet = true;
        changed = true;
    }

    // 连续活跃 / 签到
    const hasActivity = charsNow > 0 || tasksNow > 0 || focusNow > 0 || docsNow > 0;
    if (hasActivity && st.lastActiveDay !== day) {
        st.streak = st.lastActiveDay === prevDay(day) ? st.streak + 1 : 1;
        st.lastActiveDay = day;
        st.signDays += 1;
        const gift = PET_STREAK_GIFTS[st.streak] || 0;
        if (gift > 0) {
            st.coins += gift;
            gainedCoins += gift;
            streakMilestone = st.streak;
        }
        changed = true;
    }

    // 历史（近 60 天）
    const hist = st.history[day] || {chars: 0, tasks: 0, focus: 0, docs: 0};
    if (hist.chars !== st.charsToday || hist.tasks !== st.tasksToday || hist.focus !== st.focusToday || hist.docs !== st.docsToday) {
        st.history[day] = {chars: st.charsToday, tasks: st.tasksToday, focus: st.focusToday, docs: st.docsToday};
        const keys = Object.keys(st.history).sort();
        if (keys.length > 60) for (const k of keys.slice(0, keys.length - 60)) delete st.history[k];
        changed = true;
    }

    // 成就解锁（会追加金币 / XP）
    const newAchievements = unlockPetAchievements(st);
    if (newAchievements.length) {
        changed = true;
        gainedXp = st.xp - beforeXp;
        gainedCoins = st.coins - beforeCoins;
    }

    const toLevel = petLevelFromXp(st.xp);
    return {
        state: st,
        changed: changed || st.xp !== beforeXp || st.coins !== beforeCoins,
        gainedXp: Math.max(0, st.xp - beforeXp),
        gainedCoins: Math.max(0, st.coins - beforeCoins),
        levelUp: toLevel > fromLevel,
        fromLevel,
        toLevel,
        newAchievements,
        goalJustMet,
        streakMilestone,
    };
}

export function addPetPetted(raw: any, count = 1): PetGrowthState {
    const st = sanitizePetGrowth(raw);
    st.pettedTotal += Math.max(1, Math.round(count));
    unlockPetAchievements(st);
    return st;
}

export function petGrowthTotalXpFromStats(st: PetGrowthState): number {
    return st.xp;
}