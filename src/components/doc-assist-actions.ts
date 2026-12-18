// 文档选区加工（doc-assist 场景二剩余命令）：
// 合并选区为列表、单换行⇋段落、中英双语拆分、断尾求真、删前段。
// 统一作用于当前可见 Markdown 源码页签；区间删除前弹确认。
import {Dialog, showMessage} from "siyuan";
import {ensureVisibleMarkdownSource, getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {
    buildDeleteFromCurrentToEnd,
    buildDeleteFromStartToCurrent,
    mergeSelectionIntoList,
    paragraphBreaksToLines,
    singleLineBreaksToParagraphs,
    splitBilingualParagraphsInText,
} from "../utils/doc-assist-ops";
import {cleanMarkdown, DOC_CLEAN_LABELS, type DocCleanOp} from "../utils/doc-clean";
import {
    countKeyInfoByType,
    formatKeyInfo,
    scanKeyInfo,
    SUMMARY_CALLOUT_PREFIX,
    type KeyInfoType,
} from "../utils/doc-highlights";

export type DocAssistActionId =
    | "mergeList"
    | "breaksToParagraphs"
    | "paragraphsToBreaks"
    | "bilingualSplit"
    | "deleteTail"
    | "deleteHead";

type SourceContext = {
    tab: any;
    editor: any;
    model: any;
    full: string;
    start: number;
    end: number;
    cursorLine: number;
};

export type DocAssistActionOutcome = {
    ok: boolean;
    changed: boolean;
    message: string;
};

async function resolveSourceContext(plugin: any): Promise<SourceContext | null> {
    let info = ensureVisibleMarkdownSource(plugin);
    if (!info) return null;
    let tab = info.tab;
    for (let i = 0; i < 12 && (tab?._mode !== "source" || !tab?._editor); i++) {
        await new Promise(resolve => setTimeout(resolve, 40));
        const cur = getVisibleMarkdownContent(plugin);
        if (cur?.tab) tab = cur.tab;
    }
    const editor = tab?._editor;
    const model = editor?.getModel?.();
    if (!editor || !model || tab?._mode !== "source") return null;
    const full = String(model.getValue() ?? "");
    const sel = editor.getSelection?.();
    let start = 0;
    let end = 0;
    let cursorLine = 0;
    if (sel) {
        start = model.getOffsetAt(sel.getStartPosition());
        end = model.getOffsetAt(sel.getEndPosition());
        cursorLine = Math.max(0, (sel.getPosition?.()?.lineNumber ?? 1) - 1);
    }
    return {tab, editor, model, full, start, end, cursorLine};
}

function confirmDelete(title: string, message: string, okLabel: string): Promise<boolean> {
    return new Promise(resolve => {
        let done = false;
        const dialog = new Dialog({
            title,
            width: "520px",
            content: `<div class="b3-dialog__content syfe-docassist__confirm">
                <div class="syfe-docassist__confirm-text">${message}</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="ok">${okLabel}</button>
            </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(false);
            },
        });
        const finish = (value: boolean) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(false));
        dialog.element.querySelector('[data-act="ok"]')?.addEventListener("click", () => finish(true));
    });
}

async function applyText(ctx: SourceContext, newText: string, cursorOffset?: number): Promise<boolean> {
    const applier = ctx.tab._applyDocumentText;
    if (typeof applier !== "function") return false;
    const ok = await applier.call(ctx.tab, newText);
    if (ok && cursorOffset !== undefined) {
        try {
            const len = Math.max(0, Math.min(cursorOffset, newText.length));
            const pos = ctx.model.getPositionAt(len);
            ctx.editor.setPosition?.(pos);
            ctx.editor.focus?.();
        } catch {
            // 光标恢复失败不影响已写回的正文
        }
    }
    return ok;
}

export async function runDocAssistAction(plugin: any, action: DocAssistActionId): Promise<DocAssistActionOutcome> {
    const ctx = await resolveSourceContext(plugin);
    if (!ctx) {
        return {ok: false, changed: false, message: "请先打开一个 Markdown 源码页签"};
    }
    try {
        if (action === "deleteTail" || action === "deleteHead") {
            const isTail = action === "deleteTail";
            const result = isTail
                ? buildDeleteFromCurrentToEnd(ctx.full, ctx.cursorLine)
                : buildDeleteFromStartToCurrent(ctx.full, ctx.cursorLine);
            if (result.deletedLineCount <= 0) {
                return {ok: false, changed: false, message: isTail ? "当前位置没有可删除的正文（frontmatter 受保护）" : "当前位置没有可删除的前段（frontmatter 受保护）"};
            }
            const ok = await confirmDelete(
                isTail ? "断尾求真" : "删前段",
                isTail
                    ? `将从第 ${result.deletedFromLine + 1} 行删除到文档末尾（共 ${result.deletedLineCount} 行），是否继续？`
                    : `将删除正文开头到第 ${result.deletedToLine + 1} 行（共 ${result.deletedLineCount} 行），frontmatter 与文首分隔线受保护，是否继续？`,
                isTail ? "删除尾部" : "删除前段",
            );
            if (!ok) return {ok: false, changed: false, message: "已取消"};
            const applied = await applyText(ctx, result.text, 0);
            if (!applied) return {ok: false, changed: false, message: "写回失败：请确认页签仍处于源码模式"};
            return {ok: true, changed: true, message: `已删除 ${result.deletedLineCount} 行并保存`};
        }

        if (ctx.end <= ctx.start) {
            return {ok: false, changed: false, message: "请先在源码模式中选中要处理的文本"};
        }
        const selected = ctx.full.slice(ctx.start, ctx.end);
        let next = selected;
        let doneMessage = "已应用并保存";
        if (action === "mergeList") {
            next = mergeSelectionIntoList(selected);
            doneMessage = "已把选区合并为规范列表并保存";
        } else if (action === "breaksToParagraphs") {
            next = singleLineBreaksToParagraphs(selected);
            doneMessage = "已把选区单换行转为段落并保存";
        } else if (action === "paragraphsToBreaks") {
            next = paragraphBreaksToLines(selected);
            doneMessage = "已把选区空行段落合并为单换行并保存";
        } else if (action === "bilingualSplit") {
            const res = splitBilingualParagraphsInText(selected);
            next = res.text;
            if (res.splitCount > 0) doneMessage = `已拆分 ${res.splitCount} 段中英混排并保存`;
        }
        if (next === selected) {
            return {ok: false, changed: false, message: "选区没有可转换的内容"};
        }
        const newFull = ctx.full.slice(0, ctx.start) + next + ctx.full.slice(ctx.end);
        const applied = await applyText(ctx, newFull, ctx.start + next.length);
        if (!applied) return {ok: false, changed: false, message: "写回失败：请确认页签仍处于源码模式"};
        return {ok: true, changed: true, message: doneMessage};
    } catch (e) {
        return {ok: false, changed: false, message: `处理失败：${(e as Error)?.message || e}`};
    }
}

function insertCalloutText(full: string, label: string, body: string): string {
    const lines = String(full || "").replace(/\r\n?/g, "\n").split("\n");
    let insertAt = 0;
    if (lines[0]?.trim() === "---") {
        for (let i = 1; i < lines.length; i++) {
            if (lines[i]?.trim() === "---") {
                insertAt = i + 1;
                break;
            }
        }
    }
    const quoted = body.split("\n").map(line => `> ${line}`).join("\n");
    const callout = `${SUMMARY_CALLOUT_PREFIX}：${label}\n${quoted}\n\n`;
    const out = lines.slice();
    out.splice(insertAt, 0, ...callout.split("\n"));
    return out.join("\n");
}

/** 在文档顶部（frontmatter 之后）插入摘要 callout，走源码页签写回并保存。 */
export async function runDocAssistInsertCallout(plugin: any, label: string, body: string): Promise<DocAssistActionOutcome> {
    if (!body.trim()) return {ok: false, changed: false, message: "没有可插入的关键内容"};
    const ctx = await resolveSourceContext(plugin);
    if (!ctx) return {ok: false, changed: false, message: "请先打开一个 Markdown 源码页签"};
    try {
        const newFull = insertCalloutText(ctx.full, label, body);
        const applied = await applyText(ctx, newFull, 0);
        if (!applied) return {ok: false, changed: false, message: "写回失败：请确认页签仍处于源码模式"};
        return {ok: true, changed: true, message: `已把「${label}」摘要插入文档顶部并保存`};
    } catch (e) {
        return {ok: false, changed: false, message: `插入摘要失败：${(e as Error)?.message || e}`};
    }
}

/** doc-assist 清洗命令：对当前源码页签执行单个清洗动作并保存。 */
export async function runDocAssistCleanOp(plugin: any, op: DocCleanOp): Promise<DocAssistActionOutcome> {
    const ctx = await resolveSourceContext(plugin);
    if (!ctx) return {ok: false, changed: false, message: "请先打开一个 Markdown 源码页签"};
    try {
        const next = cleanMarkdown(ctx.full, new Set([op]));
        if (next === ctx.full) return {ok: false, changed: false, message: `没有需要处理的内容（${DOC_CLEAN_LABELS[op]}）`};
        const applied = await applyText(ctx, next, 0);
        if (!applied) return {ok: false, changed: false, message: "写回失败：请确认页签仍处于源码模式"};
        return {ok: true, changed: true, message: `已执行「${DOC_CLEAN_LABELS[op]}」并保存`};
    } catch (e) {
        return {ok: false, changed: false, message: `清洗失败：${(e as Error)?.message || e}`};
    }
}

/** 关键内容提炼命令：扫描当前源码页签，按类型筛选后在文档顶部插入摘要 callout。 */
export async function runDocAssistKeyInfo(plugin: any, label: string, types?: KeyInfoType[]): Promise<DocAssistActionOutcome> {
    const ctx = await resolveSourceContext(plugin);
    if (!ctx) return {ok: false, changed: false, message: "请先打开一个 Markdown 源码页签"};
    try {
        const items = scanKeyInfo(ctx.full);
        const filtered = types?.length
            ? items.filter(item => item.types.some(type => types.includes(type)))
            : items;
        if (!filtered.length) return {ok: false, changed: false, message: `没有找到${label}的关键内容`};
        const body = formatKeyInfo(filtered);
        if (!body) return {ok: false, changed: false, message: `没有找到${label}的关键内容`};
        const newFull = insertCalloutText(ctx.full, label, body);
        const applied = await applyText(ctx, newFull, 0);
        if (!applied) return {ok: false, changed: false, message: "写回失败：请确认页签仍处于源码模式"};
        return {
            ok: true,
            changed: true,
            message: `已插入 ${filtered.length} 条${label}（${countKeyInfoByType(filtered)}）并保存`,
        };
    } catch (e) {
        return {ok: false, changed: false, message: `提炼失败：${(e as Error)?.message || e}`};
    }
}

export function openDocAssistActionsDialog(plugin: any): void {
    const dialog = new Dialog({
        title: "文档选区加工",
        width: "640px",
        content: `<div class="b3-dialog__content syfe-docassist">
            <div class="syfe-docassist__hint">操作对象是当前可见的 Markdown 源码页签：选区变换需先选中文本；断尾求真 / 删前段按光标所在段落定位，删除前会再确认。全部操作在本地完成并自动保存。</div>
            <div class="syfe-docassist__group">
                <div class="syfe-docassist__group-title">选区变换</div>
                <div class="syfe-docassist__grid">
                    <button class="b3-button b3-button--outline" data-doc-action="mergeList">合并选区为列表</button>
                    <button class="b3-button b3-button--outline" data-doc-action="breaksToParagraphs">单换行转段落</button>
                    <button class="b3-button b3-button--outline" data-doc-action="paragraphsToBreaks">段落转单换行</button>
                    <button class="b3-button b3-button--outline" data-doc-action="bilingualSplit">中英双语段落拆分</button>
                </div>
            </div>
            <div class="syfe-docassist__group">
                <div class="syfe-docassist__group-title">区间清理（按光标所在段落）</div>
                <div class="syfe-docassist__grid">
                    <button class="b3-button b3-button--outline" data-doc-action="deleteTail">断尾求真（删到文末）</button>
                    <button class="b3-button b3-button--outline" data-doc-action="deleteHead">删前段（删到当前段）</button>
                </div>
            </div>
            <div class="syfe-docassist__status" data-role="doc-assist-status"></div>
        </div>`,
    });
    const statusEl = dialog.element.querySelector('[data-role="doc-assist-status"]') as HTMLElement;
    dialog.element.querySelectorAll<HTMLButtonElement>("[data-doc-action]").forEach(btn => {
        btn.addEventListener("click", async () => {
            const action = btn.dataset.docAction as DocAssistActionId;
            statusEl.textContent = "处理中…";
            btn.disabled = true;
            try {
                const res = await runDocAssistAction(plugin, action);
                statusEl.textContent = res.message;
                if (res.ok) showMessage(res.message, 2200, "info");
                else if (res.message && res.message !== "已取消") showMessage(res.message, 3000, "info");
            } finally {
                btn.disabled = false;
            }
        });
    });
}