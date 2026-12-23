# 08 云同步与远程挂载

## 远程挂载 vs 云同步

- **远程挂载**：不把文件全部下载到本地，浏览时按需读取目录/文件，编辑后写回远端（百度网盘、OneDrive、GitHub/Gitee 仓库、邮箱等）。适合查阅与 occasional 编辑。
- **云同步**：把一个本地目录与远端目录/云服务做双向或单向同步，维护三方基线与冲突副本。适合多设备持续同步。入口在「设置 → OneDrive / 文件树 / 各同步对话框」及命令面板。

## GitHub / Gitee 仓库挂载

- 在虚拟文档树「挂载 → GitHub 仓库 / Gitee 仓库」，粘贴仓库地址（如 `https://github.com/owner/repo/tree/main/docs`、`owner/repo` 简写）或从「我的仓库」选择。
- 虚拟路径格式：`github://<owner>/<repo>@<ref>[/<仓库内路径>]`（ref 可为分支、tag、commit SHA），例如 `github://alvisliu818/siyuan-virtual-tree@main/docs/usage`。
- 可浏览整棵树（首次递归读取并在内存缓存，减少 API 请求），打开 Markdown/代码/图片等；有 Token 时可保存写回、新建、删除、改名并提交到仓库（GitHub Contents API / Git Data API；Gitee commits 批量接口）。
- 设置 → Git 仓库中填写 GitHub Token（classic `repo` 或细粒度 Contents 读写）或 Gitee 私人令牌；无 Token 时公开仓库只读且受每小时未认证配额限制，建议配置 Token。
- 右键仓库挂载项可「在 GitHub/Gitee 中打开」、复制路径等；支持与本地/网盘文件夹做合并挂载（见文档 02）。

## 百度网盘

### 接入方式

1. 打开设置 → 百度网盘，或虚拟文档树「挂载 → 百度网盘」。
2. **官方 API（推荐）**：到百度网盘开放平台注册应用，填写 AppKey/SecretKey 后点「获取授权」，在百度页面确认（令牌 30 天有效，自动续期）。未过审应用仅能访问「我的应用数据 `/apps/<应用名>/`」，且无同步空间接口。
3. **网页 Cookie**：登录 pan.baidu.com 后复制 Cookies 中的 `BDUSS` 与 `STOKEN`；可访问全盘并支持同步空间（默认 `/apps/sync`，可在设置调整）。非官方接口，避免高频操作触发风控。

### 使用

- 在对话框中一键挂载同步空间，或逐层浏览「全部文件」后挂载任意目录/文件；也可挂到虚拟文档树任意目录下。
- 浏览、打开、编辑并自动上传覆盖原文件（普通账号无云端历史版本，谨慎覆盖）；支持新建、重命名、删除（进网盘回收站）。
- 桌面端直接传输；移动端/浏览器端经思源内核代理（响应上限 32MB，上传需思源 3.8+，分片 ≤4MB，大文件建议桌面端）。

## OneDrive

### 账号与授权

- 设置 → OneDrive 或虚拟文档树「挂载 → OneDrive」/ 顶栏 OneDrive 图标 → 配置账号并授权；支持应用内登录与设备码流程。
- 授权失效时顶栏图标/对话框会提示重新授权。

### 云同步任务

- 新建任务：选择本端目录与 OneDrive 远端目录，模式「双向 / 仅推送 / 仅拉取」，配置白/黑名单正则、按分钟自动同步、实时同步（监听本地目录，改动后约 3.5 秒触发增量）等。
- 默认先拉取远端新增/修改再推送本地；冲突自动留副本、默认不自动删除本地；两侧不同行的文本可自动三方合并后推送（同一行/二进制/超 2MB/无基线仍走人工冲突），报告单列「自动合并」。
- 侧栏「OneDrive 同步」面板显示实时进度、上次结果、下次自动同步时间；可「开始同步 / 暂停 / 取消 / 继续同步 / 计划同步 / 全部同步」。
- 首次同步/无基线时先用「计划同步…」预览差异并确认；未同步中心可按批量策略处理（保留两者 / 本机覆盖对端 / 对端覆盖本机 / 跳过）。
- **同步内容配置**（设置 → OneDrive → 同步内容）：可保存多份命名配置，每份独立勾选工作空间配置、外观主题、书签界面、插件文件、插件数据；任务里可选择已有配置或新建/编辑。
- 历史、回收站、恢复与诊断：顶栏/命令面板提供 OneDrive 历史浏览、云端同步回收站、恢复对话框、诊断报告；版本按 Graph 记录，可在历史中按文件查看版本并恢复。

## WebDAV 同步

- 设置/命令面板打开 WebDAV 同步对话框：填写 WebDAV 根地址、用户名、密码（密码明文保存在插件配置，建议使用应用专用密码）。
- 支持 Nextcloud / ownCloud / 坚果云 / 群晖等标准 WebDAV（PROPFIND/GET/PUT/MKCOL/DELETE）；任务可选双向/仅推送/仅拉取、白/黑名单正则、按分钟自动同步，复用三方基线、冲突副本与未同步中心策略。桌面端可用。

## S3 同步

- 设置/命令面板打开 S3 同步对话框：填写 Endpoint、Region、Bucket、Access Key/Secret、Path-style 开关、前缀等。
- 支持 AWS S3、MinIO、Cloudflare R2、阿里云 OSS/腾讯 COS 的 S3 兼容端点；AWS Signature V4；支持白/黑名单正则与按分钟自动同步；对象存储没有目录，空目录不会同步。桌面端可用。

## Dropbox 同步

- 对话框可填写直接 Access Token，或 Refresh Token + App Key/Secret 自动续期；配置远端目录、模式、白/黑名单与自动同步分钟数。
- 使用 list_folder/download/upload/delete_v2，复用三方基线与冲突副本；对象路径不区分大小写，空目录不会同步。桌面端可用。

## Google Drive 同步

- 对话框支持 Access Token，或 Refresh Token + Client ID/Secret 自动续期；把本端目录与 Drive 指定文件夹做双向/仅推送/仅拉取同步。
- Drive v3 files.list/get/create/update/delete，文件夹按需创建；Google 原生文档（Docs/Sheets/Slides）不同步；支持白/黑名单与按分钟自动同步。
- 同步增强：429/5xx 指数退避（尊重 Retry-After）、401 自动刷新令牌；上传写入 `appProperties.momentumPath/momentumOrigin` 以便改名/移动后仍识别同一文件；支持 Changes API。规划器「文件」视图还提供 Google Drive 浏览器（见文档 06）。

## Self-hosted LiveSync（CouchDB）

- 命令面板「打开 Self-hosted LiveSync 设置」或设置入口：配置 CouchDB 地址、数据库、用户名/密码/同步模式、实时监听/轮询、自定义请求头等。
- 支持手动同步、自动同步开关、挂起/恢复、连接测试、导入/导出 setup URI、冲突列表与解决、同步历史查看与恢复、诊断信息、Changes feed 解析；托管在用户自己的 CouchDB，适合自建同步。

## 通用注意

- 云同步/远端挂载需要稳定网络；首次全量同步或大仓库读取可能较慢，建议先用预览/计划同步确认范围。
- Token、Cookie、密码等敏感凭据保存在本机插件数据中，不要提交到仓库或分享截图；GitHub/Gitee Token 建议最小权限。
- 删除、覆盖类操作请先确认目标模式；本地删除保护与冲突副本是默认安全策略，不要在未理解差异前强制覆盖。