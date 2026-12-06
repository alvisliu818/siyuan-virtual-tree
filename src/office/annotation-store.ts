import {readTextFile, removeFile, writeBinaryFile} from "../api/file";

// Office 标注(Word / PPT)的旁车存储。
//
// 为什么不写进 docx/pptx:
// - Word 引擎是 mammoth → HTML → docx 的有损往返,没有原始 OOXML 锚点,
//   往原文件里塞 comments.xml 会在下一次保存时被 docx 库重建覆盖;
// - PPT 引擎只回写 slide XML,不维护 comments 部件。
// 因此标注独立保存在同目录的 `<文件名>.annotations.json`,由插件读写;
// 旁车会跟随 OneDrive/本地目录一起同步,不依赖思源数据库。

export type AnnColor = "yellow" | "green" | "blue" | "pink" | "purple";

export interface OfficeAnnotation {
    id: string;
    /** 锚点目标: word = 正文; s<slide>:t<shape> = 某页某文本框; s<slide>:slide = 整页 */
    target: string;
    kind: "text" | "slide";
    quote: string;
    prefix: string;
    suffix: string;
    /** 选区在目标文本中的起始偏移,作为 quote 找不到时的兜底 */
    start?: number;
    note: string;
    color: AnnColor;
    createdAt: number;
    updatedAt: number;
    /** 目标不存在时仍能在侧栏显示的人类可读位置 */
    label?: string;
}

interface AnnotationFile {
    version: 1;
    updatedAt: number;
    annotations: OfficeAnnotation[];
}

export function annotationSidecarPath(path: string): string {
    return `${path}.annotations.json`;
}

export function newAnnotationId(): string {
    return `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function asColor(v: unknown): AnnColor {
    const c = String(v || "");
    return c === "green" || c === "blue" || c === "pink" || c === "purple" ? c : "yellow";
}

function normalizeAnnotation(raw: any): OfficeAnnotation | null {
    if (!raw || typeof raw !== "object") return null;
    const quote = String(raw.quote || "");
    const target = String(raw.target || "");
    if (!target || (!quote && raw.kind !== "slide")) return null;
    const now = Date.now();
    return {
        id: String(raw.id || newAnnotationId()),
        target,
        kind: raw.kind === "slide" ? "slide" : "text",
        quote,
        prefix: String(raw.prefix || ""),
        suffix: String(raw.suffix || ""),
        start: Number.isFinite(Number(raw.start)) ? Number(raw.start) : undefined,
        note: String(raw.note || ""),
        color: asColor(raw.color),
        createdAt: Number(raw.createdAt) || now,
        updatedAt: Number(raw.updatedAt) || now,
        label: raw.label ? String(raw.label) : undefined,
    };
}

export async function loadOfficeAnnotations(path: string): Promise<OfficeAnnotation[]> {
    try {
        const text = await readTextFile(annotationSidecarPath(path));
        if (!text || !text.trim()) return [];
        const parsed = JSON.parse(text) as Partial<AnnotationFile>;
        const list = Array.isArray(parsed?.annotations) ? parsed.annotations : [];
        return list.map(normalizeAnnotation).filter((a): a is OfficeAnnotation => !!a);
    } catch {
        // 旁车不存在 / JSON 损坏 / 远端暂不可读:都按无标注处理,不阻塞文档打开
        return [];
    }
}

export async function saveOfficeAnnotations(path: string, annotations: OfficeAnnotation[]): Promise<void> {
    const sidecar = annotationSidecarPath(path);
    // 删到一条不剩时直接移除旁车,不留空文件参与同步
    if (!annotations.length) {
        try {
            await removeFile(sidecar);
        } catch {
            // 旁车本来就不存在
        }
        return;
    }
    const payload: AnnotationFile = {
        version: 1,
        updatedAt: Date.now(),
        annotations,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    await writeBinaryFile(sidecar, bytes);
}
