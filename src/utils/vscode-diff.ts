// 在 VS Code 中并排比较两份内容 / 两个文件(桌面端)。
//
// 把版本历史或 Git 提交前后的全文写入系统临时目录,再以 `--diff` 启动 VS Code;
// 临时文件保留供 VS Code 持续读取,超过 7 天的旧目录顺手清理。移动端没有 Node,
// 调用方需先用 canOpenExternalDiff() 判断或捕获提示。
import {getNativeRequire} from "./native-require";
import {findVSCodeExecutable} from "./ide-find";

/** 当前环境能否启动桌面外部应用 */
export function canOpenExternalDiff(): boolean {
    try {
        return !!getNativeRequire() && typeof process !== "undefined" && !!process.platform;
    } catch {
        return false;
    }
}

function safeSegment(name: string, fallback: string): string {
    const cleaned = String(name ?? "")
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
        .replace(/\s+/g, " ")
        .replace(/[. ]+$/, "")
        .trim()
        .slice(0, 80);
    return cleaned || fallback;
}

function safeFileName(name: string): string {
    const base = String(name ?? "").split(/[\\/]/).pop() || "";
    const cleaned = safeSegment(base, "");
    return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "file.txt";
}

function spawnDetached(req: (m: string) => any, exe: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        try {
            const cp = req("child_process");
            const isBatch = /\.(cmd|bat)$/i.test(exe);
            const opts = {detached: true, stdio: "ignore", windowsHide: true};
            const commandLine = `"${exe}" ${args.map(a => `"${String(a).replace(/"/g, '""')}"`).join(" ")}`;
            const child = isBatch
                ? cp.spawn(commandLine, [], {...opts, shell: true})
                : cp.spawn(exe, args, opts);
            let settled = false;
            child.once("error", (err: any) => {
                if (settled) return;
                settled = true;
                reject(new Error(`无法启动 VS Code（${exe}）：${err?.message || err}`));
            });
            child.once("spawn", () => {
                if (settled) return;
                settled = true;
                try { child.unref(); } catch { /* ignore */ }
                resolve();
            });
        } catch (e: any) {
            reject(new Error(`无法启动 VS Code：${e?.message || e}`));
        }
    });
}

/** 用 VS Code 打开两个已存在文件的并排差异 */
export async function openVSCodeDiff(leftPath: string, rightPath: string): Promise<void> {
    if (!canOpenExternalDiff()) {
        throw new Error("当前环境不支持调用 VS Code（仅桌面端可用）。");
    }
    const req = getNativeRequire()!;
    const exe = findVSCodeExecutable();
    if (!exe) throw new Error("未找到 VS Code，请确认已安装 Visual Studio Code。");
    await spawnDetached(req, exe, ["--reuse-window", "--diff", leftPath, rightPath]);
}

/**
 * 把两段文本写入临时文件,在 VS Code 中打开并排差异。
 * 目录名带版本标签,VS Code 标签页标题里能直接看出左右分别是哪一版。
 */
export async function openContentDiffInVSCode(opts: {
    fileName: string;
    leftContent: string;
    rightContent: string;
    leftLabel?: string;
    rightLabel?: string;
}): Promise<void> {
    if (!canOpenExternalDiff()) {
        throw new Error("当前环境不支持调用 VS Code（仅桌面端可用）。");
    }
    const req = getNativeRequire()!;
    const fs = req("fs") as typeof import("fs");
    const path = req("path") as typeof import("path");
    const os = req("os") as typeof import("os");

    const root = path.join(os.tmpdir(), "siyuan-virtual-tree-vscode-diff");
    // 清理一周前的临时对比目录,失败不影响本次打开
    try {
        if (fs.existsSync(root)) {
            const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
            for (const entry of fs.readdirSync(root)) {
                const full = path.join(root, entry);
                try {
                    if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, {recursive: true, force: true});
                } catch {
                    // 文件可能被 VS Code 占用或已删除
                }
            }
        }
    } catch {
        // 清理是最佳努力
    }

    const leaf = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const leftDir = path.join(root, leaf, safeSegment(opts.leftLabel || "old", "old"));
    const rightDir = path.join(root, leaf, safeSegment(opts.rightLabel || "new", "new"));
    const fileName = safeFileName(opts.fileName);
    const leftPath = path.join(leftDir, fileName);
    const rightPath = path.join(rightDir, fileName);
    fs.mkdirSync(leftDir, {recursive: true});
    fs.mkdirSync(rightDir, {recursive: true});
    fs.writeFileSync(leftPath, opts.leftContent ?? "", "utf8");
    fs.writeFileSync(rightPath, opts.rightContent ?? "", "utf8");
    await openVSCodeDiff(leftPath, rightPath);
}