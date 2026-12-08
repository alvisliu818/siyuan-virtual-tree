/**
 * 路径权重规则（从参考仓库 `shared/weightRules` 迁移）。
 *
 * 逐行 `权重:正则`，例如 `10:^Important/`；路径命中第一条规则生效，权重越大越靠前。
 * 两条消费链路共用：快速切换的搜索结果、思源文档里的 `[[:` 双链补全。
 * 纯函数、零依赖，坏正则/空行直接丢弃。
 */
export interface WeightRule {
    regex: RegExp;
    weight: number;
}

export function parseWeightRules(patterns: readonly string[] | undefined): WeightRule[] {
    const rules: WeightRule[] = [];
    for (const raw of patterns ?? []) {
        const match = /^(\d+):(.+)$/.exec(String(raw).trim());
        if (!match) continue;
        try {
            rules.push({regex: new RegExp(match[2], "i"), weight: Number(match[1])});
        } catch {
            // 坏正则丢弃，避免一条规则拖垮整个搜索
        }
    }
    return rules;
}

/** 路径的权重：第一条命中的规则生效，没有命中返回 0。 */
export function weightForPath(path: string, rules: readonly WeightRule[]): number {
    for (const rule of rules) {
        if (rule.regex.test(path)) return rule.weight;
    }
    return 0;
}

/** 稳定权重重排：权重降序，同权重保持原序（搜索相关度/文件顺序不变）。 */
export function rankByWeight<T extends {path: string}>(items: readonly T[], rules: readonly WeightRule[]): T[] {
    if (!rules.length) return [...items];
    return items
        .map((item, index) => ({item, weight: weightForPath(item.path, rules), index}))
        .sort((a, b) => b.weight - a.weight || a.index - b.index)
        .map(entry => entry.item);
}

/** 从设置里的多行文本构造规则；兼容传入数组。 */
export function weightRulesFromSetting(value: string | readonly string[] | undefined): WeightRule[] {
    if (Array.isArray(value)) return parseWeightRules(value);
    return parseWeightRules(String(value || "").split(/\r?\n/));
}
