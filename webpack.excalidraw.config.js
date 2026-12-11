// Excalidraw 独立 iframe 应用构建。
//
// 与主插件分开打包的原因：
//  - Excalidraw 自带全局 CSS / React / 大量字体，放主 bundle 会污染思源 UI；
//  - iframe 可以独立加载/销毁，切换页签不拖慢主界面；
//  - 资源按目录原样部署，字体/语言包走 EXCALIDRAW_ASSET_PATH。
const path = require("path");
const fs = require("fs");
const webpack = require("webpack");
const CopyPlugin = require("copy-webpack-plugin");
const MiniCssExtractPlugin = require("mini-css-extract-plugin");

const EXCALIDRAW_DIST = path.resolve(
    __dirname,
    "node_modules/@excalidraw/excalidraw/dist/prod",
);

function resolvePnpmDep(name) {
    const store = path.resolve(__dirname, "node_modules/.pnpm");
    const prefix = name.replace("/", "+") + "@";
    const dirs = fs.readdirSync(store).filter((entry) => entry.startsWith(prefix)).sort();
    const dir = dirs.find((entry) => entry.startsWith(prefix + "4.6.4")) || dirs[0];
    if (!dir) throw new Error(`找不到依赖 ${name} 的 pnpm 目录`);
    return path.join(store, dir, "node_modules", name);
}

const ROUGH_DIR = resolvePnpmDep("roughjs");

module.exports = (env, argv) => {
    const production = argv.mode === "production";
    return {
        mode: argv.mode || "development",
        devtool: production ? false : "eval-source-map",
        entry: "./src/excalidraw-app/index.tsx",
        output: {
            path: path.resolve(__dirname, "dist/excalidraw"),
            filename: "index.js",
            chunkFilename: production ? "[id].[contenthash].js" : "[id].js",
            publicPath: "auto",
            clean: true,
        },
        resolve: {
            extensions: [".tsx", ".ts", ".js", ".css"],
            alias: {
                // Excalidraw 的生产 ESM 仍按 `roughjs/bin/rough` 这种无扩展名路径
                // 引用 roughjs；webpack 在 fullySpecified 规则下不会自动补 .js。
                "roughjs/bin/rough": path.join(ROUGH_DIR, "bin/rough.js"),
                "roughjs/bin/generator": path.join(ROUGH_DIR, "bin/generator.js"),
                "roughjs/bin/math": path.join(ROUGH_DIR, "bin/math.js"),
            },
        },
        module: {
            rules: [
                {
                    test: /\.tsx?$/,
                    include: [path.resolve(__dirname, "src/excalidraw-app")],
                    use: [
                        {
                            loader: "esbuild-loader",
                            options: {
                                target: "es2020",
                                jsx: "automatic",
                            },
                        },
                    ],
                },
                {
                    test: /\.css$/,
                    use: [
                        MiniCssExtractPlugin.loader,
                        {
                            // 字体 URL 保持 ./fonts/...，由 CopyPlugin 原样复制，
                            // 避免 css-loader 把 12MB 字体再哈希一份。
                            loader: "css-loader",
                            options: {url: false},
                        },
                    ],
                },
            ],
        },
        plugins: [
            new webpack.DefinePlugin({
                "process.env.NODE_ENV": JSON.stringify(production ? "production" : "development"),
            }),
            new MiniCssExtractPlugin({filename: "index.css"}),
            new CopyPlugin({
                patterns: [
                    {from: path.join(EXCALIDRAW_DIST, "fonts"), to: "fonts"},
                    {from: path.join(EXCALIDRAW_DIST, "locales"), to: "locales"},
                    {from: path.join(EXCALIDRAW_DIST, "data"), to: "data", noErrorOnMissing: true},
                    {from: path.resolve(__dirname, "src/excalidraw-app/index.html"), to: "index.html"},
                ],
            }),
        ],
        performance: {hints: false},
        optimization: {
            minimize: production,
        },
    };
};
