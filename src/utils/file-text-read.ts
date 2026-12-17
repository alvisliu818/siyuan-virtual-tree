// 渲染进程侧读取入口：读文件字节后复用纯提取函数（daemon 直接用 extractReadableTextFromBuffer）。
import {readBinaryFile} from "../api/file";
import {extractReadableTextFromBuffer, type ExtractedText} from "./file-text";

/** 读取并提取文件的可读文本;失败返回空文本和 readable=false,不抛异常。 */
export async function extractReadableText(path: string, maxBytes = 0): Promise<ExtractedText> {
    let buf: ArrayBuffer;
    try {
        buf = await readBinaryFile(path);
    } catch {
        return {text: "", readable: false, skipped: "unsupported"};
    }
    return extractReadableTextFromBuffer(path, buf, maxBytes);
}