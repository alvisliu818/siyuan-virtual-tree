// 同步冲突副本的行级合并模型（参考 easy-sync conflict-merge-model 按功能并入）。
// 输入「本端版本」与「冲突副本」文本，输出可逐块选择的中文合并块；
// 保存动作由同步冲突合并对话框负责，模型本身不写盘。
import {diffLines} from "../diff/text-diff";

export type ConflictMergeChoice = "local" | "remote";

export interface ConflictMergeHunk {
    type: "same" | "change";
    left: string[];
    right: string[];
}

export interface ConflictMergeModel {
    hunks: ConflictMergeHunk[];
    truncated: boolean;
    changeCount: number;
    localTotalLines: number;
    remoteTotalLines: number;
}

export interface ConflictCopyPair {
    originalRel: string;
    copyRel: string;
    raw: string;
}

const MERGE_TEXT_EXT_RE = /\.(md|markdown|txt|json|jsonc|json5|csv|tsv|yaml|yml|xml|html|htm|css|scss|less|js|mjs|cjs|jsx|ts|tsx|py|java|go|rs|c|h|cpp|hpp|cs|sh|bat|ps1|sql|toml|ini|conf|log)$/i;

function normalizeText(text: string): string {
    return String(text ?? "").replace(/\r\n?/g, "\n");
}

/** 冲突报告里的一条记录通常是 `原路径 → 冲突副本路径`（兼容 `->`）。 */
export function parseConflictCopyEntry(entry: string): ConflictCopyPair | null {
    const raw = String(entry ?? "").trim();
    if (!raw) return null;
    const m = /^(.*?)\s*(?:→|->)\s*(.+)$/.exec(raw);
    if (!m) return null;
    const originalRel = m[1].trim().replace(/^["'`]|["'`]$/g, "").replace(/\\/g, "/");
    const copyRel = m[2].trim().replace(/^["'`]|["'`]$/g, "").replace(/\\/g, "/");
    if (!originalRel || !copyRel) return null;
    return {originalRel, copyRel, raw};
}

/** 只对文本文件提供逐块合并；二进制冲突保留原文件，由用户手动处理。 */
export function isConflictMergeTextPath(path: string): boolean {
    const clean = String(path ?? "").split(/[?#]/)[0];
    return MERGE_TEXT_EXT_RE.test(clean);
}

/** 把两段文本拆成「相同上下文 / 可选择的变更块」；行数超过上限时保守返回 truncated。 */
export function buildConflictMergeModel(
    localText: string,
    remoteText: string,
    maxTotalLines = 4000,
): ConflictMergeModel {
    const local = normalizeText(localText);
    const remote = normalizeText(remoteText);
    const localLines = local.split("\n");
    const remoteLines = remote.split("\n");
    if (localLines.length + remoteLines.length > maxTotalLines) {
        return {
            hunks: [],
            truncated: true,
            changeCount: 0,
            localTotalLines: localLines.length,
            remoteTotalLines: remoteLines.length,
        };
    }
    const ops = diffLines(localLines, remoteLines);
    const hunks: ConflictMergeHunk[] = [];
    let left: string[] = [];
    let right: string[] = [];
    const flushChange = (): void => {
        if (left.length === 0 && right.length === 0) return;
        hunks.push({type: "change", left, right});
        left = [];
        right = [];
    };
    for (const op of ops) {
        if (op.type === "equal") {
            flushChange();
            const last = hunks[hunks.length - 1];
            if (last?.type === "same") {
                last.left.push(op.text);
                last.right.push(op.text);
            } else {
                hunks.push({type: "same", left: [op.text], right: [op.text]});
            }
        } else if (op.type === "del") {
            left.push(op.text);
        } else {
            right.push(op.text);
        }
    }
    flushChange();
    let changeCount = 0;
    for (const hunk of hunks) {
        if (hunk.type === "change") changeCount++;
    }
    return {
        hunks,
        truncated: false,
        changeCount,
        localTotalLines: localLines.length,
        remoteTotalLines: remoteLines.length,
    };
}

/** 默认每块选本地版本，与对话框初始状态一致；缺失选择按本地处理。 */
export function defaultConflictMergeChoices(model: ConflictMergeModel): ConflictMergeChoice[] {
    return model.hunks.map(hunk => hunk.type === "change" ? "local" : "local");
}

/** 按每块选择拼出最终文本；same 块始终保留双方共享行。 */
export function mergeConflictModel(
    model: ConflictMergeModel,
    choices: readonly ConflictMergeChoice[],
): string {
    const out: string[] = [];
    for (let i = 0; i < model.hunks.length; i++) {
        const hunk = model.hunks[i];
        if (hunk.type === "same" || choices[i] !== "remote") {
            out.push(...hunk.left);
        } else {
            out.push(...hunk.right);
        }
    }
    return out.join("\n");
}

/** 预览/测试用的合并摘要。 */
export function conflictMergeStats(model: ConflictMergeModel): {changes: number; localOnly: number; remoteOnly: number} {
    let localOnly = 0;
    let remoteOnly = 0;
    for (const hunk of model.hunks) {
        if (hunk.type !== "change") continue;
        const left = hunk.left.join("\n");
        const right = hunk.right.join("\n");
        if (left && !right) localOnly++;
        else if (right && !left) remoteOnly++;
    }
    return {changes: model.changeCount, localOnly, remoteOnly};
}