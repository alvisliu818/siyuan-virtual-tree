// 兼容入口:差异/合并逻辑已统一到 src/diff/text-diff.ts。
//
// 旧调用方(时间机器冲突合并、OneDrive 冲突预览)历史上用的是
// 「same/add/del + oldLine/newLine」这套命名;这里保留适配器,
// 但计算全部走同一个 diffText,避免两套算法给出不同结果。
import {
    buildMergeHunks,
    diffText,
    mergeHunks,
    type ChangeRange,
    type DiffOp as CoreDiffOp,
    type MergeChoice,
    type MergeHunk,
    type ThreeWayMergeResult,
} from "../diff/text-diff";

export type {ChangeRange, MergeChoice, MergeHunk, ThreeWayMergeResult};
export {buildMergeHunks, mergeHunks};
export {mergeTextThreeWay} from "../diff/text-diff";

export interface DiffOp {
    type: "same" | "add" | "del";
    text: string;
    oldLine: number;
    newLine: number;
}

function toLegacy(ops: CoreDiffOp[]): DiffOp[] {
    return ops.map(op => ({
        type: op.type === "equal" ? "same" : op.type,
        text: op.text,
        oldLine: op.aLine,
        newLine: op.bLine,
    }));
}

/** @deprecated 新代码请直接使用 diffText / diffStats。 */
export function diffLines(before: string, after: string): DiffOp[] {
    return toLegacy(diffText(before, after));
}

/** @deprecated 新代码请直接使用 diffStats。 */
export function summarizeDiff(ops: DiffOp[]): {added: number; removed: number; changed: boolean} {
    let added = 0;
    let removed = 0;
    for (const op of ops) {
        if (op.type === "add") added++;
        else if (op.type === "del") removed++;
    }
    return {added, removed, changed: added > 0 || removed > 0};
}
