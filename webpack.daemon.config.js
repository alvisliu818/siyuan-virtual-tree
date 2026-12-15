// 后台守护进程入口：产出 daemon.js。
//
// 与 kernel.js 的区别：kernel.js 跑在思源内核的 goja 里（无 Node），daemon.js 是
// 真正的 Node 进程 —— 由前端用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 拉起，
// 所以这里 target: node，Node 内置模块全部外部化，不能被 webpack 打包。
const path = require("path");
const fs = require("fs");
const webpack = require("webpack");

const PLUGIN_NAME = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "plugin.json"), "utf8")
).name;
const VERSION = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "plugin.json"), "utf8")
).version;

const SIYUAN_PLUGIN_DIR = process.env.SYFI_PLUGIN_DIR
    || `E:\\HOME\\SiYuan\\data\\plugins\\${PLUGIN_NAME}`;

module.exports = (env, argv) => {
    const production = argv.mode === "production";
    return {
        mode: argv.mode || "development",
        devtool: production ? false : "source-map",
        target: "node",
        entry: "./src/daemon/main.ts",
        output: {
            path: production ? path.resolve(__dirname, "dist") : path.resolve(SIYUAN_PLUGIN_DIR),
            filename: "daemon.js",
            library: {type: "commonjs2"},
            // 前端 webpack 已用 clean 清空 dist；这里绝不能清。
            clean: false,
        },
        externalsPresets: {node: true},
        resolve: {
            extensions: [".ts", ".js", ".json"],
            // `siyuan` 只对浏览器条件导出,pure Node 里解析不了;同步引擎顺带 import
            // 到的工具模块会用它的 UI 入口,这里统一换成空转替身。
            alias: {
                siyuan$: path.resolve(__dirname, "src/daemon/siyuan-stub.ts"),
            },
        },
        module: {
            rules: [
                {
                    test: /\.ts$/,
                    include: [path.resolve(__dirname, "src")],
                    use: {
                        loader: "esbuild-loader",
                        options: {loader: "ts", target: "node18"},
                    },
                },
            ],
        },
        plugins: [
            new webpack.DefinePlugin({
                __SYFE_VERSION__: JSON.stringify(VERSION),
            }),
        ],
        performance: {hints: false},
        optimization: {
            minimize: production,
            minimizer: [new (require("esbuild-loader").EsbuildPlugin)({target: "node18"})],
        },
    };
};
