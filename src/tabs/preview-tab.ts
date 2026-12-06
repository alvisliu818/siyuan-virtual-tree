// VS Code 式预览页签(open-tab-settings 的 preview tabs 最小版)。
//
// 只接管 Markdown 与代码页签:文件树单击以「预览」打开(标题斜体),再单击
// 另一个文件时复用这个预览页签;双击文件树或与页签交互(点击内容/标题)后
// 转为常驻。图片/音视频/PDF/Office/Notebook 仍按原行为打开,不进预览。
//
// 预览页签在交互前不应有未保存修改;万一是脏的(例如程序化写入),不关闭它,
// 直接转为常驻,避免丢改动。
import {isDirty} from "../editor/model-manager";

const PREVIEW_CLASS = "syfe-tab-preview";

interface PreviewState {
    tab: any;
    head: HTMLElement;
    path: string;
}

let preview: PreviewState | null = null;
// 双击发生在首次 openTab/init 之前时先记下来,预览页签一建好就转常驻。
const pendingPermanent = new Map<string, number>();

function headOf(tab: any): HTMLElement | null {
    try {
        return (tab?.headElement || tab?.parent?.headElement || null) as HTMLElement | null;
    } catch {
        return null;
    }
}

export function isPreviewTab(tab: any): boolean {
    return !!headOf(tab)?.classList?.contains(PREVIEW_CLASS);
}

export function promotePreviewTab(tab: any): void {
    const head = headOf(tab);
    try {
        head?.classList?.remove(PREVIEW_CLASS);
    } catch {
        // 页签已关闭
    }
    if (preview?.tab === tab || (head && preview?.head === head)) preview = null;
}

/** 双击/常驻打开:若同路径已有预览页签立即转常驻;若还在打开中,建好后转常驻 */
export function requestPermanentPreview(path: string): void {
    const timer = pendingPermanent.get(path);
    if (timer) window.clearTimeout(timer);
    pendingPermanent.set(path, window.setTimeout(() => pendingPermanent.delete(path), 3000));
    if (preview?.path === path) {
        promotePreviewTab(preview.tab);
        pendingPermanent.delete(path);
    }
}

/** 新页签初始化/建好后调用:登记为预览页签,并关掉上一个未修改的预览页签 */
export function beginPreviewTab(tab: any, path: string): void {
    const head = headOf(tab);
    if (!head) {
        // init 阶段 parent/headElement 可能还没挂上;最多等 2 秒再放弃
        const attempts = Number(tab?.__syfePreviewWait || 0);
        if (attempts < 40) {
            try {
                tab.__syfePreviewWait = attempts + 1;
                window.setTimeout(() => beginPreviewTab(tab, path), 50);
            } catch {
                // ignore
            }
        }
        return;
    }
    if (pendingPermanent.has(path)) {
        pendingPermanent.delete(path);
        try {
            head.classList.remove(PREVIEW_CLASS);
        } catch {
            // ignore
        }
        return;
    }
    if (preview && preview.head !== head) {
        const old = preview;
        preview = null;
        if (isDirty(old.path)) {
            // 有改动就不能悄悄关;转为常驻,用户自己决定
            promotePreviewTab(old.tab);
        } else {
            try {
                old.tab?.parent?.close?.();
            } catch {
                // 已关闭/正在关闭
            }
        }
    }
    preview = {tab, head, path};
    try {
        head.classList.add(PREVIEW_CLASS);
    } catch {
        return;
    }
    const promote = () => promotePreviewTab(tab);
    try {
        head.addEventListener("pointerdown", promote, {once: true});
        tab?.element?.addEventListener("pointerdown", promote, {capture: true, once: true});
    } catch {
        // 元素未就绪时保持预览状态,下一次打开会替换
    }
}
