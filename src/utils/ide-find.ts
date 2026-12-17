// 查找本机已安装的 VS Code / PyCharm 可执行文件。
//
// 桌面端思源渲染进程拿到的 PATH 未必和终端一致(Windows 上尤其常见),所以不能
// 只依赖裸命令名 code / pycharm:先看环境变量覆盖与 PATH,再查注册表 / 常见安装
// 目录 / JetBrains Toolbox。Node 内置模块全部按需读取,移动端不会触碰。
import {getNativeRequire} from "./native-require";

function nodeProcess(): any {
    try {
        return typeof process !== "undefined" ? process : null;
    } catch {
        return null;
    }
}

function parseRegDefaultPath(output: string): string | null {
    for (const line of String(output || "").split(/\r?\n/)) {
        const m = /\bREG_(?:EXPAND_)?SZ\s+(.+)$/.exec(line);
        if (!m) continue;
        const value = m[1].trim().replace(/^"(.*)"$/, "$1").trim();
        if (value) return value;
    }
    return null;
}

function resolveCodeCmd(pathMod: any, fs: any, cmdPath: string): string | null {
    if (/\.exe$/i.test(cmdPath) && fs.existsSync(cmdPath)) return cmdPath;
    if (/\.(cmd|bat)$/i.test(cmdPath)) {
        const binDir = pathMod.dirname(cmdPath);
        const candidates = [
            pathMod.join(binDir, "Code.exe"),
            pathMod.join(pathMod.dirname(binDir), "Code.exe"),
            pathMod.join(pathMod.dirname(binDir), "Code"),
        ];
        for (const c of candidates) if (fs.existsSync(c)) return c;
    }
    return null;
}

let cachedCode: string | null | undefined;

/** 定位 VS Code 可执行文件;找不到返回 null */
export function findVSCodeExecutable(): string | null {
    if (cachedCode !== undefined) return cachedCode;
    const p = nodeProcess();
    const req = getNativeRequire();
    if (!p?.platform || !req) {
        cachedCode = null;
        return null;
    }
    let pathMod: any;
    let fs: any;
    try {
        pathMod = req("path");
        fs = req("fs");
    } catch {
        cachedCode = null;
        return null;
    }
    const env = p.env || {};
    const exists = (x: string) => {
        try { return !!x && fs.existsSync(x); } catch { return false; }
    };

    if (p.platform === "win32") {
        const found: string[] = [];
        const addCmd = (cmd: string | null | undefined) => {
            if (!cmd) return;
            const exe = resolveCodeCmd(pathMod, fs, cmd);
            if (exe) found.push(exe);
        };
        const override = String(env.VSCODE_CMD || "").trim().replace(/^"|"$/g, "");
        if (override) {
            const exe = resolveCodeCmd(pathMod, fs, override) || (exists(override) ? override : null);
            if (exe) {
                cachedCode = exe;
                return exe;
            }
        }
        // 1) 安装器写入的 App Paths 注册表
        try {
            const cp = req("child_process");
            const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
            const regExe = pathMod.join(systemRoot, "System32", "reg.exe");
            const regCmd = exists(regExe) ? regExe : "reg";
            const keys = [
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe",
                "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe",
                "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe",
            ];
            for (const key of keys) {
                try {
                    const out = String(cp.execFileSync(regCmd, ["query", key, "/ve"], {
                        encoding: "utf8", windowsHide: true, timeout: 2500, stdio: ["ignore", "pipe", "ignore"],
                    }));
                    const value = parseRegDefaultPath(out);
                    if (value) addCmd(value);
                } catch {
                    // 注册表项不存在
                }
            }
        } catch {
            // reg.exe 不可用
        }
        // 2) 常见安装位置
        const local = env.LOCALAPPDATA || env.LocalAppData || "";
        const pf = env.ProgramFiles || env.PROGRAMFILES || "";
        const pf86 = env["ProgramFiles(x86)"] || "";
        if (local) {
            addCmd(pathMod.join(local, "Programs", "Microsoft VS Code", "Code.exe"));
            addCmd(pathMod.join(local, "Programs", "Microsoft VS Code", "bin", "code.cmd"));
        }
        if (pf) addCmd(pathMod.join(pf, "Microsoft VS Code", "Code.exe"));
        if (pf86) addCmd(pathMod.join(pf86, "Microsoft VS Code", "Code.exe"));
        // 3) PATH 中的 code.cmd / code.exe
        const pathEnv = env.PATH || env.Path || "";
        for (const dir of String(pathEnv).split(";")) {
            const d = dir.trim().replace(/^"|"$/g, "");
            if (!d) continue;
            addCmd(pathMod.join(d, "code.cmd"));
            addCmd(pathMod.join(d, "code.exe"));
            addCmd(pathMod.join(d, "Code.exe"));
        }
        // 4) 常见盘符下的自定义安装目录
        const drives = new Set<string>();
        if (env.SystemDrive) drives.add(String(env.SystemDrive).replace(/[\\/]+$/, ""));
        for (const d of ["C:", "D:", "E:"]) if (exists(`${d}\\`)) drives.add(d);
        for (const drive of drives) {
            for (const sub of ["", "Program Files", "Program Files (x86)", "Programs", "programs", "Apps", "apps"]) {
                const base = sub ? pathMod.join(`${drive}\\`, sub) : `${drive}\\`;
                for (const folder of ["Microsoft VS Code", "VS Code", "VSCode"]) {
                    addCmd(pathMod.join(base, folder, "Code.exe"));
                    addCmd(pathMod.join(base, folder, "bin", "code.cmd"));
                }
            }
        }
        for (const c of found) if (exists(c)) { cachedCode = c; return c; }
        cachedCode = null;
        return null;
    }

    const candidates: string[] = p.platform === "darwin"
        ? [
            "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
            "/usr/local/bin/code",
            "/opt/homebrew/bin/code",
        ]
        : ["/usr/bin/code", "/usr/local/bin/code", "/snap/bin/code"];
    for (const c of candidates) if (exists(c)) { cachedCode = c; return c; }
    cachedCode = "code";
    return cachedCode;
}

function compareVersions(a: string, b: string): number {
    const parse = (v: string) => String(v || "").split(".").map(n => Number(n) || 0);
    const va = parse(a);
    const vb = parse(b);
    const len = Math.max(va.length, vb.length);
    for (let i = 0; i < len; i++) {
        const d = (va[i] || 0) - (vb[i] || 0);
        if (d !== 0) return d;
    }
    return 0;
}

function pycharmVersionOfPath(p: string): string {
    const explicit = /PyCharm[\s_-]*(?:Professional[\s_-]*)?(\d{4}(?:\.\d+)*)/i.exec(p)
        || /(?:PyCharm|pycharm)[^\\/]*?(\d{4}(?:\.\d+)*)/i.exec(p);
    if (explicit) return explicit[1];
    const generic = /(\d{4}\.\d+(?:\.\d+){0,2})/.exec(p);
    return generic ? generic[1] : "0";
}

let cachedPyCharm: string | null | undefined;

/** 定位 PyCharm 启动器;多版本并存时取版本号最新的一个 */
export function findPyCharmExecutable(): string | null {
    if (cachedPyCharm !== undefined) return cachedPyCharm;
    const p = nodeProcess();
    const req = getNativeRequire();
    if (!p?.platform || !req) {
        cachedPyCharm = null;
        return null;
    }
    let pathMod: any;
    let fs: any;
    try {
        pathMod = req("path");
        fs = req("fs");
    } catch {
        cachedPyCharm = null;
        return null;
    }
    const env = p.env || {};
    const exists = (x: string) => {
        try { return !!x && fs.existsSync(x); } catch { return false; }
    };
    const envEntries = (): Array<[string, string]> =>
        Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim().length > 0);

    // 1) 显式环境变量覆盖优先
    for (const [key, value] of envEntries()) {
        if (!/^(pycharm_path|pycharm_exe|pycharm_bin)$/i.test(key)) continue;
        const raw = value.trim().replace(/^"|"$/g, "");
        if (/\.exe$/i.test(raw) && exists(raw)) { cachedPyCharm = raw; return raw; }
        for (const dir of [raw, pathMod.join(raw, "bin")]) {
            for (const exe of ["pycharm64.exe", "pycharm.exe"]) {
                const full = pathMod.join(dir, exe);
                if (exists(full)) { cachedPyCharm = full; return full; }
            }
        }
    }

    if (p.platform === "win32") {
        const found: string[] = [];
        const exeNames = ["pycharm64.exe", "pycharm.exe"];
        const pushDir = (dir: string) => {
            if (!dir) return;
            for (const name of exeNames) {
                const full = pathMod.join(dir, name);
                if (exists(full)) found.push(full);
            }
        };
        const scanInstallDir = (dir: string, depth: number): boolean => {
            for (const name of exeNames) {
                const rootExe = pathMod.join(dir, name);
                if (exists(rootExe)) { found.push(rootExe); return true; }
            }
            const binDir = pathMod.join(dir, "bin");
            for (const name of exeNames) {
                const binExe = pathMod.join(binDir, name);
                if (exists(binExe)) { found.push(binExe); return true; }
            }
            if (depth <= 0) return false;
            let entries: Array<{name: string; isDirectory(): boolean}> = [];
            try {
                entries = fs.readdirSync(dir, {withFileTypes: true});
            } catch {
                return false;
            }
            const dirs = entries.filter((e: any) => e && typeof e !== "string" && typeof e.isDirectory === "function" && e.isDirectory());
            if (dirs.length > 80) return false;
            for (const entry of dirs) {
                if (/^(bin|lib|plugins|jbr|jre|resources|node_modules|build|dist)$/i.test(entry.name)) continue;
                if (scanInstallDir(pathMod.join(dir, entry.name), depth - 1)) return true;
            }
            return false;
        };
        const scanRoot = (root: string) => {
            if (!exists(root)) return;
            let entries: Array<{name: string; isDirectory(): boolean}> = [];
            try {
                entries = fs.readdirSync(root, {withFileTypes: true});
            } catch {
                return;
            }
            for (const entry of entries) {
                if (!entry || typeof entry === "string" || typeof entry.isDirectory !== "function" || !entry.isDirectory()) continue;
                if (!/pycharm/i.test(entry.name)) continue;
                scanInstallDir(pathMod.join(root, entry.name), 3);
            }
        };

        // 2) 安装器环境变量
        for (const [key, value] of envEntries()) {
            if (!/^(pycharm|pycharm_home|pycharm_home_path|pycharm_install)$/i.test(key)) continue;
            const raw = value.trim().replace(/^"|"$/g, "");
            if (!raw) continue;
            pushDir(raw);
            pushDir(pathMod.join(raw, "bin"));
            scanRoot(raw);
        }
        // 3) PATH 与 JetBrains / Toolbox 常见根目录
        const pathEnv = env.PATH || env.Path || "";
        const roots: string[] = [];
        for (const dir of String(pathEnv).split(";")) {
            const trimmed = dir.trim().replace(/^"|"$/g, "");
            if (trimmed) pushDir(trimmed);
        }
        const local = env.LOCALAPPDATA || env.LocalAppData || "";
        const pf = env.ProgramFiles || env.PROGRAMFILES || "";
        const pf86 = env["ProgramFiles(x86)"] || "";
        if (local) {
            roots.push(
                pathMod.join(local, "Programs"),
                pathMod.join(local, "JetBrains"),
                pathMod.join(local, "JetBrains", "Toolbox", "apps"),
            );
        }
        if (pf) roots.push(pathMod.join(pf, "JetBrains"));
        if (pf86) roots.push(pathMod.join(pf86, "JetBrains"));
        // 4) 其它盘符上的自定义安装目录
        const drives = new Set<string>();
        if (env.SystemDrive) drives.add(String(env.SystemDrive).replace(/[\\/]+$/, ""));
        for (const dir of String(pathEnv).split(";")) {
            const m = /^([A-Za-z]:)[\\/]/.exec(dir.trim());
            if (m) drives.add(m[1]);
        }
        for (const d of ["C:", "D:", "E:"]) if (exists(`${d}\\`)) drives.add(d);
        for (const drive of drives) {
            roots.push(`${drive}\\`);
            for (const sub of ["programs", "Programs", "JetBrains", "Apps", "apps"]) {
                roots.push(pathMod.join(`${drive}\\`, sub));
            }
        }
        for (const root of roots) scanRoot(root);

        const unique = [...new Set(found.map(x => x.replace(/\//g, "\\")))];
        if (!unique.length) {
            cachedPyCharm = null;
            return null;
        }
        unique.sort((a, b) => {
            const byVersion = compareVersions(pycharmVersionOfPath(b), pycharmVersionOfPath(a));
            if (byVersion !== 0) return byVersion;
            const score = (x: string) => (/pycharm64\.exe$/i.test(x) ? 2 : 1);
            const byExe = score(b) - score(a);
            if (byExe !== 0) return byExe;
            return b.localeCompare(a);
        });
        cachedPyCharm = unique[0];
        return cachedPyCharm;
    }

    // macOS / Linux
    const home = env.HOME || "";
    const candidates = [
        "/Applications/PyCharm.app/Contents/MacOS/pycharm",
        "/Applications/PyCharm Professional.app/Contents/MacOS/pycharm",
        "/Applications/PyCharm Community.app/Contents/MacOS/pycharm",
        "/Applications/PyCharm CE.app/Contents/MacOS/pycharm",
        home ? pathMod.join(home, "Applications", "PyCharm.app", "Contents", "MacOS", "pycharm") : "",
        "/usr/bin/pycharm",
        "/usr/bin/pycharm-professional",
        "/usr/bin/pycharm-community",
        "/snap/bin/pycharm",
        "/snap/bin/pycharm-professional",
        "/snap/bin/pycharm-community",
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (exists(candidate)) {
            cachedPyCharm = candidate;
            return candidate;
        }
    }
    const pathEnv = env.PATH || "";
    for (const dir of String(pathEnv).split(pathMod.delimiter)) {
        if (!dir) continue;
        for (const name of ["pycharm", "pycharm.sh", "charm"]) {
            const full = pathMod.join(dir, name);
            if (exists(full)) {
                cachedPyCharm = full;
                return full;
            }
        }
    }
    cachedPyCharm = null;
    return null;
}