// 内核插件入口（合并自 siyuan-plugin-browser 的 kernel.ts）。
//
// 产出 kernel.js 放在插件根目录，与前端 index.js 一起构成同一个思源插件。
// 思源内核用 ESM 加载 kernel.js，因此保持 outputModule + module siyuan 外部化。
const path = require("path");
const fs = require("fs");

const PLUGIN_NAME = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "plugin.json"), "utf8")
).name;

const SIYUAN_PLUGIN_DIR = process.env.SYFI_PLUGIN_DIR
    || `E:\\HOME\\SiYuan\\data\\plugins\\${PLUGIN_NAME}`;

module.exports = (env, argv) => {
    const production = argv.mode === "production";
    return {
        mode: argv.mode || "development",
        devtool: production ? false : "source-map",
        entry: "./src/browser-suite/kernel.ts",
        output: {
            path: production ? path.resolve(__dirname, "dist") : path.resolve(SIYUAN_PLUGIN_DIR),
            filename: "kernel.js",
            library: {
                type: "module",
            },
            // 前端 webpack 已用 clean 清空 dist；这里绝不能清，否则会把 index.js 删掉。
            clean: false,
        },
        experiments: {
            outputModule: true,
        },
        resolve: {
            extensions: [".ts", ".js", ".json"],
        },
        externals: {
            siyuan: "module siyuan",
        },
        module: {
            rules: [
                {
                    test: /\.ts$/,
                    include: [path.resolve(__dirname, "src")],
                    use: {
                        loader: "esbuild-loader",
                        options: {
                            loader: "ts",
                            target: "es2020",
                        },
                    },
                },
            ],
        },
        performance: {
            hints: false,
        },
    };
};
