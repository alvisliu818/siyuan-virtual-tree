// 「整理当前 Markdown 附件」入口:定位当前可见的本地 Markdown 页签并执行整理。
import {findActiveEditorPath} from "../version-control/version-actions";
import {reloadModel} from "../editor/model-manager";
import {organizeMarkdownAttachments, summarizeOrganizeResult, type OrganizeMarkdownResult} from "./attachment-organize";

export async function organizeActiveMarkdown(
    plugin: any,
    opts: {dryRun?: boolean; collected?: boolean} = {},
): Promise<{ok: boolean; notePath: string; message: string; result?: OrganizeMarkdownResult}> {
    const active = findActiveEditorPath(plugin);
    if (!active) {
        return {ok: false, notePath: "", message: "当前没有打开的 Markdown 文档（思源原生 .sy 文档不在此功能处理范围内）"};
    }
    if (!/\.(?:md|markdown)$/i.test(active)) {
        return {ok: false, notePath: active, message: "当前页签不是 Markdown 文档，无法整理附件"};
    }
    const result = organizeMarkdownAttachments(active, opts);
    if (!result.ok && !result.moved && !result.skipped && result.error) {
        return {ok: false, notePath: result.notePath || active, message: result.error, result};
    }
    if (!opts.dryRun && result.changed) {
        try {
            await reloadModel(active);
        } catch {
            // 页签未打开/非 Monaco 模型时文件已写盘,忽略重载失败
        }
    }
    return {
        ok: result.ok,
        notePath: result.notePath || active,
        message: summarizeOrganizeResult(result),
        result,
    };
}