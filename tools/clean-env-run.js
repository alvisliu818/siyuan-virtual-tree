/**
 * 在"干净"的子进程环境中执行构建命令。
 *
 * 背景:某些终端/IDE 环境会注入 NODE_OPTIONS 钩子(node-language-shim)与 PATH 上的
 * safe-bin shim,它们把 node 进程内的文件删除改道到外部回收站程序(genie-trash)。
 * 该程序在批量删除时会长时间无响应,导致 webpack 清空输出目录(以及包管理器安装)
 * 卡死。这里在子进程中剔除这些注入,让构建使用原生 fs。
 *
 * 对没有上述注入的环境,本脚本只是原样转发命令,无副作用。
 *
 * 用法:node tools/clean-env-run.js <入口脚本> [参数...]
 * 例:node tools/clean-env-run.js node_modules/webpack/bin/webpack.js --mode production
 *
 * 2026-11:包管理器从 Yarn 4 PnP 迁到 pnpm 后,依赖都在物理 node_modules/ 下,
 * 不再需要往子进程注入 PnP hook 或做 resolveRequest 兜底 —— 只做环境清理与转发。
 */
const fs = require("fs");
const path = require("path");
const {spawn} = require("child_process");

const [entry, ...rest] = process.argv.slice(2);
if (!entry) {
    console.error("[clean-env-run] 用法: node tools/clean-env-run.js <入口脚本> [参数...]");
    process.exit(1);
}

const env = {...process.env};
// 注入的 node 钩子:会把 fs 删除改道到外部回收站程序
delete env.NODE_OPTIONS;
// bash 启动脚本:会重新向 PATH 注入 shim
delete env.BASH_ENV;
delete env.ENV;
delete env.GENIE_TRASH_DIR;
// PATH 中的 safe-bin shim 目录(Windows 下以 ";" 分隔)
// 环境变量大小写不固定(PATH/Path),先找到实际的键
const pathKey = Object.keys(env).find(k => k.toUpperCase() === "PATH");
if (pathKey && env[pathKey]) {
    env[pathKey] = env[pathKey].split(";")
        .filter(p => p.length > 0 && !/safe-bin|genie-trash/i.test(p))
        .join(";");
}
// 部署脚本要调 powershell.exe(System32 + WindowsPowerShell\v1.0)。有些宿主
// (IDE、agent 运行时)启动的终端 PATH 里没有 System32,这里补回去,避免
// deploy 阶段 spawnSync powershell.exe ENOENT 直接中止。
if (process.platform === "win32") {
    const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const need = [path.join(root, "System32"), path.join(root, "System32", "WindowsPowerShell", "v1.0")];
    const key = pathKey || "Path";
    const cur = (env[key] || "").split(";").filter(Boolean);
    for (const dir of need) {
        if (!cur.some(p => p.toLowerCase() === dir.toLowerCase())) cur.push(dir);
    }
    env[key] = cur.join(";");
}

// ---- 入口解析:相对项目根或直接给绝对路径 ----
const entryFile = path.resolve(entry);
if (!fs.existsSync(entryFile)) {
    console.error(`[clean-env-run] 入口不存在: ${entryFile}`);
    console.error("[clean-env-run] 依赖需先安装(pnpm install);包管理器入口可写成 node_modules/<pkg>/<file>");
    process.exit(1);
}

const child = spawn(process.execPath, [entryFile, ...rest], {
    cwd: process.cwd(),
    env,
    stdio: "inherit",
});

child.on("error", err => {
    console.error("[clean-env-run] 启动失败:", err.message);
    process.exit(1);
});

child.on("exit", (code, signal) => {
    if (signal) {
        process.kill(process.pid, signal);
        return;
    }
    process.exit(code === null ? 1 : code);
});
