const path = require("path");
const fs = require("fs");
const webpack = require("webpack");
const {EsbuildPlugin} = require("esbuild-loader");
const MiniCssExtractPlugin = require("mini-css-extract-plugin");
const CopyPlugin = require("copy-webpack-plugin");
const MonacoWebpackPlugin = require("monaco-editor-webpack-plugin");

// Monaco 按需加载的语言与特性,控制打包体积
// 注册进 monaco 的语言列表。**必须与 src/editor/monaco.ts 的 LANG_MAP 对齐** ——
// LANG_MAP 里写了但这里没注册的语言,monaco 找不到语言包会静默按 plaintext 处理
// (表现就是 .cs/.php/.rb 全是纯黑白文本,连注释颜色都没有,且没有任何报错)。
// 两个列表都缺的才是真·不支持(会走 LANG_MAP 的默认值 plaintext)。
const monacoLanguages = [
    "typescript", "javascript", "json", "css", "scss", "less", "html", "markdown",
    "xml", "python", "go", "rust", "sql", "yaml", "shell", "java", "c", "cpp",
    "csharp", "php", "ruby",
];
const monacoFeatures = [
    "coreCommands", "find", "format", "hover", "multiCursor", "suggest",
    "bracketMatching", "comment", "clipboard", "codeAction", "folding",
    "codelens", "colorPicker", "documentSymbols", "quickCommand",
];

// 插件身份从 plugin.json 读,不要在各处硬编码。
// 改名(如 siyuan-file-editor → siyuan-virtual-tree)时如果漏改这里,
// 后果是 Monaco 的语言 chunk 请求打到旧名字的目录上 → 404 →
// 语言 Monarch 注册不上 → 所有代码一个颜色(mtk1),且不报错,极难排查。
const PLUGIN_NAME = JSON.parse(fs.readFileSync(path.resolve(__dirname, "plugin.json"), "utf8")).name;
const PLUGIN_VERSION = JSON.parse(fs.readFileSync(path.resolve(__dirname, "plugin.json"), "utf8")).version;

/**
 * 热重载内存泄漏根治:webpack 的 jsonp 异步分块全局数组。
 *
 * 思源用 `window.eval` 加载插件(app/src/plugin/loader.ts 的 runCode),每次
 * 「禁用/启用」或 setPetalEnabled 热重载都会**重新求值整份 index.js**。webpack
 * 的 jsonp runtime 开头是这样的:
 *
 *   e = self.webpackChunkXXX = self.webpackChunkXXX || [];
 *   e.forEach(webpackJsonpCallback.bind(null, 0));   // 重放历史 chunk
 *   e.push = webpackJsonpCallback.bind(null, e.push.bind(e));  // 包一层拦截
 *
 * 由于全局数组跨 eval 存活,第 N 次重载就会留下 N 层 push 拦截链:旧 runtime 的
 * 闭包(含整份模块表)被全局数组永久引用无法 GC,且一次 chunk push 会被所有历史
 * runtime 依次处理、历史 chunk 被反复重放,副作用按 N 倍放大。实测第 2 次热重载
 * 即可让渲染进程涨到 4.8GB 并卡死事件循环(2026-10-31 那次 14.4GB V8 OOM 同源)。
 *
 * 对策:在入口 chunk 的**最前面**(webpack runtime 之前)注入一段幂等重置代码 ——
 * 清空数组内容、把 push 恢复成原生 Array.prototype.push。这样:
 *   - 新 runtime 的 forEach 无历史可重放;
 *   - 它的 parentChunkLoadingFunction 是原生 push,而不是上一份 runtime 的回调,
 *     拦截链深度恒为 1;
 *   - 旧 runtime 的闭包失去全局引用,卸载后可被 GC。
 *
 * 只清空 + 恢复 push,**不能 delete 全局数组**:飞行中的异步 chunk 脚本形如
 * `(self.webpackChunkXXX = self.webpackChunkXXX || []).push(...)`,删掉后它会新建
 * 一个不受新 runtime 劫持的数组,导致该 chunk 永远不被 resolve。
 *
 * 该 banner 必须 `entryOnly: true`,否则异步 chunk 每次加载都会重置数组。
 */
const CHUNK_LOADING_GLOBAL = "webpackChunk" + PLUGIN_NAME.replace(/[^a-zA-Z0-9_$]/g, "_");
const JSONP_RESET_BANNER = `(function(){
var k=${JSON.stringify(CHUNK_LOADING_GLOBAL)},g=typeof self!=="undefined"?self:globalThis;
// 换届自愈:上一轮 bundle 挂在 window/document 上的全局监听器与 observer 不会随
// 旧模块作用域消失,先跑上一轮登记的 disposer(见 src/utils/disposal.ts)。
try{if(g.__syfeDisposeAllGlobal)g.__syfeDisposeAllGlobal();}catch(e){}
var reset=function(){var a=g[k];if(Array.isArray(a)){a.length=0;a.push=Array.prototype.push;}else if(a!==undefined){try{delete g[k];}catch(e){g[k]=undefined;}}};
g.__syfeResetJsonp=reset;reset();})();`;

// 思源插件目录(开发模式直接输出到此目录,避免手动复制 chunk 文件)
// 可通过环境变量 SYFI_PLUGIN_DIR 覆盖;默认路径也跟着 PLUGIN_NAME 走
const SIYUAN_PLUGIN_DIR = process.env.SYFI_PLUGIN_DIR
    || `E:\\HOME\\SiYuan\\data\\plugins\\${PLUGIN_NAME}`;

// node-pty 依赖目录。node-pty 是原生模块(内含平台相关的 .node/.dll),
// 无法被 webpack 打包,只能原样复制到插件目录,由运行时 require 加载。
// pnpm 下根依赖的 node-pty 是 node_modules/ 里的物理软链(含全套 prebuilds),
// 直接作为复制源;scripts/node_modules 保留为早年 npm 子项目的兜底
// (terminal-server 外部服务模式仍用它,缺依赖时它自己会提示安装)。
const NODE_PTY_SRC = resolvePkgDir("node-pty")
    || path.resolve(__dirname, "scripts", "node_modules", "node-pty");
const NODE_PTY_DEST = "node_modules/node-pty";

/**
 * 定位一个依赖包在磁盘上的目录(整目录复制用)。
 *
 * 下面这些包(basedpyright/vditor/vscode-oniguruma/cmake-ts/zeromq/node-pty)的内容要
 * **原样复制**进产物,webpack 无法把它们打进 bundle。2026-11 包管理器从 Yarn PnP 迁到
 * pnpm 后依赖都是物理目录:根 node_modules/<pkg> 是指向 .pnpm/<pkg>@<ver>/node_modules/<pkg>
 * 的软链,直接可读;要复制的包全是本仓直接依赖,根软链一定存在。
 * 找不到返回 null,由调用方降级(告警跳过)或报错。
 */
function resolvePkgDir(name) {
    const direct = path.resolve(__dirname, "node_modules", name);
    return fs.existsSync(direct) ? direct : null;
}

// basedpyright(pyright 的开源 fork,MIT)语言服务器依赖目录。它是**运行时**用
// ELECTRON_RUN_AS_NODE 拉起的独立 Node 进程,不能被 webpack 打包(webpack 会把
// 它的 require 图当浏览器代码处理,连 fs 都用不了),必须原样复制。
// 选用 basedpyright 而非原版 pyright:原版没有 semanticTokensProvider 能力
// (VS Code 的语义高亮在闭源的 Pylance 里),basedpyright 在 initialize 结果里
// 静态声明该能力,是语义着色(参数名/函数调用等)的数据源。
// 注意:运行时入口路径仍是 <插件目录>/pyright/langserver.index.js —— 目标目录名
// 保持 "pyright" 不变,python-lsp.ts 的定位逻辑与已部署的目录结构都不用动。
// PnP:必须 `yarn unplug basedpyright`(整包 ~35M,zip 里拷不了,见 resolvePkgDir)。
const PYRIGHT_DEST = "pyright";

// zeromq(Task D / Jupyter 后端)。同为原生模块(.node 二进制 + 平台相关 build 目录),
// 无法被 webpack 打包。它的 JS 层(lib/)只做相对引用,原生层在 build/<plat>/<arch>/<abi>,
// 所以复制 lib + package.json + 整个 build 即可(排除各自的调试符号)。
// PnP:带构建脚本,install 时自动 unplug 到磁盘,resolvePkgDir 直接可定位。
const ZEROMQ_DEST = "node_modules/zeromq";

/** 严格版:复制源缺失时直接抛错(vditor/oniguruma 是硬运行时依赖,缺了必须构建失败) */
function requirePkgDir(name) {
    const dir = resolvePkgDir(name);
    if (!dir) {
        throw new Error(`依赖 ${name} 未定位到磁盘目录 —— 确认已安装,且 PnP 下已 \`yarn unplug ${name}\``);
    }
    return dir;
}
// vditor 的 dist 与 oniguruma 的 wasm 在生产/开发两个分支都要复制,启动时定位一次
const VDITOR_DIST = path.join(requirePkgDir("vditor"), "dist");
const ONIG_WASM = path.join(requirePkgDir("vscode-oniguruma"), "release", "onig.wasm");
// PDF.js 自建阅读器：worker 脚本与 CMap / 标准字体资源由运行时按 URL 加载，整目录复制到产物。
const PDFJS_DIST = requirePkgDir("pdfjs-dist");

/**
 * 生成 pyright 的复制规则。
 *
 * 整包原样复制(约 35M),不做任何排除 —— 用户明确要求「不需要管体积, 能用都用上」。
 * 保留全部内容的理由(每项都会实际影响功能):
 *   dist/typeshed-fallback/stdlib  ~5M   Python 标准库存根,缺了满屏红波浪线
 *   dist/typeshed-fallback/stubs   ~20M  第三方库存根,缺了 import 全部报
 *                                        "Import could not be resolved"
 *   dist/*.map                     ~8M   调试符号,排查 basedpyright 自身崩溃时有用
 * 相比这些,体积不构成取舍理由。
 *
 * 唯一例外是**点开头的条目**:Yarn 在解包目录里留了 `.ready` 状态标记(空文件),
 * 它只是「构建脚本已执行」的本地标记,运行时毫无作用。思源的数据同步会忽略点
 * 开头的文件/目录,这类残留进了 package.zip 会让集市索引检查直接判失败
 * (bazaar#2604: pyright/.ready),所以这里统一过滤掉所有点开头条目。
 */
function pyrightPatterns() {
    const src = resolvePkgDir("basedpyright");
    if (!src) {
        console.warn("[webpack] 找不到 basedpyright(npm node_modules 或 yarn unplug 均未命中),跳过 pyright 复制 —— Python LSP 将不可用");
        return [];
    }
    // 按顶层条目逐个复制(而不是整目录 from)才能可靠跳过点开头条目:
    // copy-webpack-plugin 的 globOptions.ignore 在 Windows 绝对路径下匹配不到
    // 根级点文件(实测 .ready 仍被复制),逐条目过滤没有这个问题。
    return fs.readdirSync(src, {withFileTypes: true})
        .filter(entry => !entry.name.startsWith("."))
        .map(entry => ({from: path.join(src, entry.name), to: `${PYRIGHT_DEST}/${entry.name}`}));
}

/**
 * 生成 node-pty 的复制规则。
 * node-pty 加载原生模块时按序找 build/Release → build/Debug → prebuilds/<platform>-<arch>,
 * 且是**运行时**按 process.platform/process.arch 解析,
 * 因此这里只需打包构建机当前平台的那一份,避免把 win32/darwin 全带(全量 64M)。
 * 排除 *.pdb(调试符号,占 17M)和测试文件、.map。
 */
function nodePtyPatterns() {
    if (!fs.existsSync(NODE_PTY_SRC)) return [];
    const plat = `${process.platform}-${process.arch}`;
    const prebuildDir = path.join(NODE_PTY_SRC, "prebuilds", plat);
    const patterns = [
        // JS 层(入口 lib/index.js → lib/utils.js 按上述顺序找 .node)
        {from: path.join(NODE_PTY_SRC, "package.json"), to: `${NODE_PTY_DEST}/`},
        {from: path.join(NODE_PTY_SRC, "lib"), to: `${NODE_PTY_DEST}/lib`, globOptions: {ignore: ["**/*.test.js", "**/*.test.js.map", "**/*.map"]}},
        {from: path.join(NODE_PTY_SRC, "typings"), to: `${NODE_PTY_DEST}/typings`},
    ];
    if (fs.existsSync(prebuildDir)) {
        patterns.push({
            from: prebuildDir,
            to: `${NODE_PTY_DEST}/prebuilds/${plat}`,
            // pdb 是调试符号,运行时不需要
            globOptions: {ignore: ["**/*.pdb"]},
        });
    }
    return patterns;
}

/**
 * 生成 zeromq 的复制规则(Jupyter 后端用)。
 * zeromq.js v6 的 JS 层在 lib/,原生层在 build/<platform>/<arch>/<abi 或 msvc 变体>/addon.node,
 * 运行时由 cmake-ts 的 loader 按「平台+架构+ABI/N-API」探测选择。
 *
 * 只复制**构建机当前平台+架构**那一份(win32 全平台 8M、三平台合计 33M → 单份 3.8M),
 * 与 nodePtyPatterns 的策略一致:addon 是 PE/ELF/Mach-O 原生二进制,跨平台不能通用。
 * 需要通用包时把 ZEROMQ_ALL_PLATFORMS 改成 true。
 *
 * cmake-ts 是 zeromq 的 dependencies(lib/load-addon.js 运行时 require
 * "cmake-ts/build/loader" 定位 .node,缺了整个 zeromq 加载失败 → 所有 Jupyter/conda
 * 内核起不来,实测踩过),必须一起复制。
 */
const ZEROMQ_ALL_PLATFORMS = false;
function zeromqPatterns() {
    const src = resolvePkgDir("zeromq");
    if (!src) return [];
    const cmakeSrc = resolvePkgDir("cmake-ts");
    if (!cmakeSrc) {
        console.warn("[webpack] 找不到 cmake-ts(zeromq 运行时依赖),跳过 zeromq 复制 —— Jupyter 内核将不可用");
        return [];
    }
    const natRoot = path.join(src, "build");
    const patterns = [
        {from: path.join(src, "package.json"), to: `${ZEROMQ_DEST}/`},
        {from: path.join(src, "lib"), to: `${ZEROMQ_DEST}/lib`},
        // loader 的索引:哪怕只带一个平台也要有(它按 os/arch/abi 拼候选路径)
        {from: path.join(natRoot, "manifest.json"), to: `${ZEROMQ_DEST}/build/`},
    ];
    if (ZEROMQ_ALL_PLATFORMS) {
        for (const p of fs.readdirSync(natRoot, {withFileTypes: true})) {
            if (!p.isDirectory()) continue;
            patterns.push({from: path.join(natRoot, p.name), to: `${ZEROMQ_DEST}/build/${p.name}`});
        }
    } else {
        const platDir = path.join(natRoot, process.platform);
        // 构建机平台没有预编译 → 整目录带上,运行时自己判断
        if (!fs.existsSync(platDir)) {
            patterns.push({from: natRoot, to: `${ZEROMQ_DEST}/build`});
        } else if (fs.existsSync(path.join(platDir, process.arch))) {
            patterns.push({
                from: path.join(platDir, process.arch),
                to: `${ZEROMQ_DEST}/build/${process.platform}/${process.arch}`,
            });
        } else {
            patterns.push({from: platDir, to: `${ZEROMQ_DEST}/build/${process.platform}`});
        }
    }
    patterns.push(
        // loader 只依赖 Node 内置模块,复制包本体(package.json + build)即可
        {from: path.join(cmakeSrc, "package.json"), to: "node_modules/cmake-ts/"},
        {from: path.join(cmakeSrc, "build"), to: "node_modules/cmake-ts/build"},
    );
    return patterns;
}

/**
 * 产物清理:删掉复制进来的调试符号(*.map)与点开头条目。
 *
 * 只作用于生产产物 dist/(整目录由构建独占),不动开发模式写入的插件目录。
 */
class PruneCopiedNoisePlugin {
    apply(compiler) {
        compiler.hooks.afterEmit.tap("PruneCopiedNoise", () => {
            const out = compiler.options.output.path;
            if (!out || !fs.existsSync(out)) return;
            let removed = 0;
            const walk = (dir) => {
                for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                    const full = path.join(dir, entry.name);
                    const underNodeModules = path.relative(out, full).split(path.sep).includes("node_modules");
                    const isDot = entry.name.startsWith(".");
                    // 只清 node_modules 里复制进来的 sourcemap;pyright/dist/*.map 是刻意保留的
                    // (排查 basedpyright 自身崩溃时要用),不能一起删。
                    const isMap = underNodeModules && entry.isFile() && entry.name.endsWith(".map");
                    if (isDot || isMap) {
                        fs.rmSync(full, {recursive: true, force: true});
                        removed++;
                        continue;
                    }
                    if (entry.isDirectory()) walk(full);
                }
            };
            walk(out);
            if (removed > 0) console.log(`[webpack] 产物清理:移除 ${removed} 个调试符号/点开头条目`);
        });
    }
}

module.exports = (env, argv) => {
    const production = argv.mode === "production";
    // 生产模式输出到 dist/ 子目录(完整插件目录)
    // 开发模式输出到思源插件目录(直接生效,避免手动复制大量 chunk 文件)
    const outputPath = production ? path.resolve(__dirname, "dist") : path.resolve(SIYUAN_PLUGIN_DIR);

    const plugins = [
        // 热重载根治:入口 chunk 最前面重置 jsonp 全局数组(见文件头注释)。
        // raw + entryOnly 缺一不可:raw 保证是可执行代码而非注释,entryOnly 保证
        // 异步分块不会被注入(否则每加载一个 chunk 都会清空数组、拆掉拦截)。
        new webpack.BannerPlugin({
            banner: JSONP_RESET_BANNER,
            raw: true,
            entryOnly: true,
            // 只注入 JS：MiniCssExtract 的 index.css 也是 entry chunk 产物，
            // 把 JS banner 混进 CSS 会让内核整段丢弃样式（浏览器面板会塌成 0 高）。
            test: /\.js$/,
        }),
        new MiniCssExtractPlugin({
            filename: "index.css",
        }),
        // 把插件名注入前端代码。凡是"资源路径里有插件名"的地方(如 vditor 的
        // 静态资源目录)都必须用它派生,不能写死 —— 写死后插件一改名就 404,
        // 而且这类失败通常是静默的(资源加载不到,功能半残但不报错)。
        new webpack.DefinePlugin({
            __SYFE_PLUGIN_NAME__: JSON.stringify(PLUGIN_NAME),
            __SYFE_VERSION__: JSON.stringify(PLUGIN_VERSION),
        }),
        new MonacoWebpackPlugin({
            languages: monacoLanguages,
            features: monacoFeatures,
        }),
    ];

    if (production) {
        // 生产模式:复制插件清单、图标、文档、i18n 到 dist/
        plugins.push(
            new webpack.BannerPlugin({
                banner: () => {
                    return fs.readFileSync("LICENSE").toString();
                },
            }),
        );
        plugins.push(
            new CopyPlugin({
                patterns: [
                    {from: "preview.png", to: "./", noErrorOnMissing: true},
                    {from: "icon.png", to: "./"},
                    {from: "README*.md", to: "./"},
                    // 插件内置使用说明(虚拟文档树默认挂载 /data/plugins/<name>/docs/usage)
                    {from: "docs/usage/", to: "./docs/usage/"},
                    {from: "plugin.json", to: "./"},
                    {from: "src/i18n/", to: "./i18n/"},
                    // 浏览器 webview preload 与标注弹窗静态页：必须位于插件根目录，
                    // preload 路径由 browser-suite 按 data/plugins/<插件名>/preload.js 拼出。
                    {from: "src/browser-suite/preload.js", to: "./preload.js"},
                    {from: "src/browser-suite/assets/annotation-popup.html", to: "./annotation-popup.html"},
                    // Vditor(Markdown 所见即所得)的静态资源:运行时按 cdn 路径懒加载
                    {from: VDITOR_DIST, to: "./vditor/dist"},
                    // pty-helper:真 PTY 的承载进程(ELECTRON_RUN_AS_NODE 拉起,内部用 node-pty)
                    {from: "tools/pty-helper.js", to: "./pty-helper.js"},
                    // daemon:独立后台进程(重活宿主)的托盘脚本
                    {from: "src/daemon/tray.ps1", to: "./tray.ps1"},
                    {from: "src/daemon/tray-doc-link.ps1", to: "./tray-doc-link.ps1"},
                    // .sylink 文件类型图标(编译进资源管理器启动器)
                    {from: "src/daemon/syfe-link.ico", to: "./syfe-link.ico"},
                    // syfe-kernel:Python 内核本体(由 pty-helper 以 raw 子进程拉起)
                    {from: "tools/syfe-kernel.py", to: "./syfe-kernel.py"},
                    // jupyter-launch:Windows 中断用启动器(Jupyter 后端)
                    {from: "tools/jupyter-launch.py", to: "./jupyter-launch.py", noErrorOnMissing: true},
                    // node-pty:终端真 PTY 的原生模块(按当前平台复制)
                    ...nodePtyPatterns(),
                    // zeromq:Jupyter 后端的 zmq 通道(按当前平台复制)
                    ...zeromqPatterns(),
                    // pyright:Python 语言服务器(运行时独立进程,需整包复制)
                    ...pyrightPatterns(),
                    // 内置 TextMate 语法(python/js/ts 等官方语法,入库 src/grammars/)
                    // + oniguruma WASM:运行时 fetch /plugins/<name>/grammars/ 加载,
                    // 着色不依赖 CDN(离线可用、加载确定性)
                    {from: "src/grammars/", to: "./grammars/"},
                    {from: ONIG_WASM, to: "./grammars/onig.wasm"},
                    // PDF.js worker + CMap + 标准字体（PDF 页签自建阅读器用）
                    {from: path.join(PDFJS_DIST, "build", "pdf.worker.min.js"), to: "./pdfjs/pdf.worker.min.js"},
                    {from: path.join(PDFJS_DIST, "cmaps"), to: "./pdfjs/cmaps"},
                    {from: path.join(PDFJS_DIST, "standard_fonts"), to: "./pdfjs/standard_fonts"},
                ],
            }),
        );
        // 复制类依赖带进来的调试符号/本地标记在产物里没有价值,统一清掉:
        //   - node_modules 下的 *.map(zeromq/lib、cmake-ts/build 合计约 3.7M)
        //   - 点开头条目(Yarn/pnpm 解包标记等;思源同步不传输,集市索引会判 fail,见 bazaar#2604)
        // copy-webpack-plugin v14 的 globOptions.ignore 在 Windows 绝对路径上匹配不到
        // 根级点文件与 .map(实测都无效),所以在这里按真实文件系统兜底。
        plugins.push(new PruneCopiedNoisePlugin());
    } else {
        // 开发模式:复制 i18n、plugin.json、icon.png 到思源插件目录
        plugins.push(
            new CopyPlugin({
                patterns: [
                    {from: "src/i18n/", to: "./i18n/"},
                    {from: "plugin.json", to: "./"},
                    // 插件内置使用说明(开发模式直接部署到插件目录时同样带上)
                    {from: "docs/usage/", to: "./docs/usage/"},
                    {from: "src/browser-suite/preload.js", to: "./preload.js"},
                    {from: "src/browser-suite/assets/annotation-popup.html", to: "./annotation-popup.html"},
                    {from: "icon.png", to: "./", noErrorOnMissing: true},
                    {from: VDITOR_DIST, to: "./vditor/dist"},
                    // pty-helper:真 PTY 的承载进程
                    {from: "tools/pty-helper.js", to: "./pty-helper.js"},
                    // daemon:独立后台进程(重活宿主)的托盘脚本
                    {from: "src/daemon/tray.ps1", to: "./tray.ps1"},
                    {from: "src/daemon/tray-doc-link.ps1", to: "./tray-doc-link.ps1"},
                    // .sylink 文件类型图标(编译进资源管理器启动器)
                    {from: "src/daemon/syfe-link.ico", to: "./syfe-link.ico"},
                    // syfe-kernel:Python 内核本体
                    {from: "tools/syfe-kernel.py", to: "./syfe-kernel.py"},
                    // jupyter-launch:Windows 中断用启动器(Jupyter 后端)
                    {from: "tools/jupyter-launch.py", to: "./jupyter-launch.py", noErrorOnMissing: true},
                    // node-pty:终端真 PTY 的原生模块(按当前平台复制)
                    ...nodePtyPatterns(),
                    // zeromq:Jupyter 后端的 zmq 通道(按当前平台复制)
                    ...zeromqPatterns(),
                    // pyright:Python 语言服务器(运行时独立进程,需整包复制)
                    ...pyrightPatterns(),
                    // 内置 TextMate 语法 + oniguruma WASM(同生产模式)
                    {from: "src/grammars/", to: "./grammars/"},
                    {from: ONIG_WASM, to: "./grammars/onig.wasm"},
                    // PDF.js worker + CMap + 标准字体（PDF 页签自建阅读器用）
                    {from: path.join(PDFJS_DIST, "build", "pdf.worker.min.js"), to: "./pdfjs/pdf.worker.min.js"},
                    {from: path.join(PDFJS_DIST, "cmaps"), to: "./pdfjs/cmaps"},
                    {from: path.join(PDFJS_DIST, "standard_fonts"), to: "./pdfjs/standard_fonts"},
                ],
            }),
        );
    }

    return {
        mode: argv.mode || "development",
        watch: !production,
        devtool: production ? false : "eval-source-map",
        // 持久化缓存:模块图与转换结果序列化到 .webpack-cache/(PnP 迁移后项目里
        // 不应再出现 node_modules —— 缓存目录从默认的 node_modules/.cache 挪出,
        // 否则每次构建都会把 node_modules 目录建回来),二次构建跳过全部模块
        // 重建/转换(实测 17s → 4s 级)。缓存键含配置与依赖清单(见
        // buildDependencies),改配置/装依赖自动失效,不会用旧缓存打出过期产物。
        cache: {
            type: "filesystem",
            cacheDirectory: path.resolve(__dirname, ".webpack-cache"),
            buildDependencies: {
                config: [__filename, path.resolve(__dirname, "package.json")],
            },
        },
        output: {
            filename: "index.js",
            // 异步 chunk(Monaco 语言/worker 分包)带内容哈希:内核对插件资源不发
            // Cache-Control,浏览器按 Last-Modified 做启发式缓存;chunk 文件名若固定,
            // 重建后同名旧缓存的 chunk 会与新 index.js 混搭,Monarch 注册不上且不报错
            // (表现:"代码渲染没了/折叠图标不对")。哈希文件名让每次构建都是全新 URL,
            // 从根上避免陈旧缓存;改名/重部署场景同理受益。
            chunkFilename: production ? "[id].[contenthash].index.js" : "[id].index.js",
            path: outputPath,
            // 显式固定 jsonp 全局名,与 JSONP_RESET_BANNER 里的 key 严格同源,
            // 避免 webpack 版本升级改变 uniqueName → 标识符规则后两边失配。
            chunkLoadingGlobal: CHUNK_LOADING_GLOBAL,
            // 生产模式:构建前清空 dist/,确保其中只有本次打包产物
            // (zip 等二次产物不输出到此目录,由 scripts/zip-dist.js 输出到 build/)
            clean: production,
            libraryTarget: "commonjs2",
            library: {
                type: "commonjs2",
            },
            // Monaco 的 worker 与语言 chunk 都按 publicPath 懒加载,必须指向插件资源目录。
            // 用 PLUGIN_NAME 拼而不是写死:写死的话插件一改名,这些 chunk 就全部 404,
            // 表现为"代码打开是纯黑白的,没有任何报错"(Monarch 注册不上,全落 mtk1)。
            publicPath: `/plugins/${PLUGIN_NAME}/`,
        },
        // Node 内置模块 → 运行时 require(Electron 渲染进程 nodeIntegration 下可用):
        // imapflow 等 IMAP 依赖引用 node:net/tls/zlib 等,必须外部化才能打包
        externals: [
            ({request}, callback) => {
                // adm-zip（浏览器扩展安装）依赖这些 Node 内置模块。思源把插件代码
                // 包在自带的 require 映射里 eval，`commonjs fs` 生成的是加载器 require，
                // 不是 Electron 的 require；这里按参考浏览器插件的做法直接走
                // window.require（渲染进程 nodeIntegration）。
                if (/^(fs|path|os|zlib|crypto)(\/|\\|$)/.test(request)) {
                    return callback(null, `var window.require(${JSON.stringify(request)})`);
                }
                if (/^node:/i.test(request) || /^(assert|buffer|child_process|cluster|constants|crypto|dgram|dns|events|fs|http|https|inspector|module|net|os|path|process|punycode|querystring|readline|repl|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)((\/|\\).*)?$/.test(request)) {
                    return callback(null, "commonjs " + request);
                }
                callback();
            },
            {
                siyuan: "siyuan",
            },
        ],
        entry: {
            index: "./src/index.ts",
        },
        // 关闭体积性能提示。webpack 的默认阈值(244 KiB)假设的是"浏览器网络下载、
        // 缓存敏感"的 Web 场景;本插件是思源桌面端本地 require 加载,无网络传输,
        // 警告列出的"大文件"(Monaco worker、vditor 静态资源、4.7MB 入口)都是
        // 桌面插件的正常产物。按建议拆 runtime/initial vendor chunk 会引入固定名
        // 文件,与下方"chunkFilename 带 contenthash 防陈旧缓存"的设计相冲突
        // (思源内核不发 Cache-Control,靠 Last-Modified 启发式缓存,见 output 注释)。
        performance: {
            hints: false,
        },
        optimization: {
            minimize: production,
            minimizer: [
                // exclude:跳过 CopyPlugin 复制的 vditor 静态资源
                // (mathjax mathmaps 的 .js 实为 JSON 内容,esbuild 解析会报语法错误)
                new EsbuildPlugin({
                    exclude: /vditor\//,
                }),
            ],
        },
        resolve: {
            extensions: [".ts", ".tsx", ".scss", ".js", ".json"],
        },
        module: {
            rules: [
                {
                    test: /\.ts(x?)$/,
                    include: [path.resolve(__dirname, "src")],
                    use: [
                        {
                            loader: "esbuild-loader",
                            options: {
                                target: "es6",
                            },
                        },
                    ],
                },
                {
                    test: /\.scss$/,
                    include: [path.resolve(__dirname, "src")],
                    use: [
                        MiniCssExtractPlugin.loader,
                        {
                            loader: "css-loader",
                        },
                        {
                            loader: "sass-loader",
                        },
                    ],
                },
                {
                    // 浏览器摘录/标注脚本以原始字符串内嵌，运行时 executeJavaScript 注入 webview
                    test: /browser-suite[\\/]assets[\\/](Readability|clipScript|annotationScript)\.js$/,
                    type: "asset/source",
                },
                {
                    // 内置广告隐藏规则（adblock 语法文本）
                    test: /browser-suite[\\/]assets[\\/]adblock-rules\.txt$/,
                    type: "asset/source",
                },
                {
                    // OnlyOffice 右侧标注栏插件：整份 HTML/CSS/JS 以字符串内嵌，
                    // 由本地 OnlyOfficeLocalServer 的 /oo-plugin/* 路由原样托管。
                    test: /office[\\/]onlyoffice[\\/]annotation-plugin[\\/].+\.(js|html|css|txt|svg)$/,
                    type: "asset/source",
                },
                {
                    // Monaco 的 css 由 css-loader 处理
                    test: /\.css$/,
                    use: [MiniCssExtractPlugin.loader, "css-loader"],
                },
            ],
        },
        plugins,
    };
};
