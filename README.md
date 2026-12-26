# 虚拟文档树 / Virtual Document Tree

> 类 Obsidian 虚拟文档树 + 类 VSCode 文件编辑器套件，为思源笔记打造。

把思源文档/笔记本、本地文件夹、云盘等挂载到同一棵树里，用 Markdown / 代码 / Notebook / 图片 / 音视频 / PDF / Office / 画布等页签直接打开与编辑，并提供搜索、终端、局域网同步、Git、AI、规划器等完整配套。支持桌面端与移动端。

## 主要功能 / Features

### 虚拟文档树

- 将思源笔记本与文档、本地文件/文件夹、GitHub/Gitee、WebDAV、S3、Dropbox、Google Drive、OneDrive、百度网盘等挂载到同一棵树；支持合并挂载、属性挂载（在设置中开关并配置属性名，支持 `parent` 引用文档或用父文档 `tags` 等属性值匹配挂载）、引用关系、标签筛选、拖拽排序与自定义工具栏。
- 挂载按路径识别文件，不移动、不复制原文件；自动感知文件新增、修改、删除并刷新大小、时间等元信息。
- 首次启用自动挂载「插件库」与「插件使用说明」，离线可直接在侧栏阅读内置使用手册。
- 虚拟文档树的「自绘弹窗」默认关闭（保留原生 title 提示）；开启后可选择悬停预览卡片（标题 + 路径/ID，顶部强调线、指向箭头、柔和阴影，自动避让视口边缘）与行内控件气泡；「弹窗预览内容」默认关闭，开启后才加载正文/内容摘要。

### 文件与编辑器

- 多页签、分屏与分离窗口；支持 Markdown（CM6 / Vditor / 结构化）、代码（Monaco）、Notebook、纯文本、终端、Excalidraw、Draw.io、Canvas。
- 图片、音视频、PDF、Office 预览与标注；可选接入 OnlyOffice Document Server 完整编辑；支持附件元数据笔记、批量导入附件、代码块运行、代码符号导航与链接、HTML/Markdown 导出；HTML 文件右键「用浏览器打开」可选择本机 Edge / Firefox / Chrome 或插件内浏览器打开。内置浏览器页签会随侧栏收起/展开与窗口变化自动同步页面视口，不留空白；合并升级后若旧扩展目录失效，会自动沿用旧浏览器插件设置修复扩展路径与图标，恢复扩展弹窗。
- 文件比较与查重：任意两个文件对比内容，纯文本文件提供并排/内联差异视图（仅看改动、复制差异、行号/改动统计），图片/Office/媒体等二进制按字节与 SHA-256 比较；公共差异视图同时用于版本历史、库变更日志与 AI 编辑历史。虚拟文档树内可按内容 SHA-256 快速找出重复文件，批量分析引用它们的文本文件与思源文档（含块正文和属性），给出「保留 / 可删除 / 改引后删除」处理方案并支持复制导出、逐条定位引用和组内副本一键比较；比较与查重对话框标题栏支持「页签 / 窗口」一键停靠页签或分离窗口打开。

### 搜索与导航

- 全局搜索与统一搜索（本地文件 + SQLite FTS5 索引 + Everything/AnyTXT 并行融合）、快速切换、双链与反链、标签中心、最近使用、大纲、面包屑、日志流与代码符号搜索。

### 文档工具与自动化

- 文档属性、清洗/Linter、链接格式转换、模板与 Templater、QuickAdd、Meta Bind 表单、属性画廊、属性查询 / Dataview 查询与围栏渲染、任务查询、间隔重复、词典、标题拆并与合并、笔记速览、相关笔记。
- 页面属性面板：设置 → 文档属性 开启「页面属性显示在页面名下方」后，在页面名下方以与文档正文同宽的面板直接编辑属性；鼠标悬浮到最后一个属性行下方显示 `+` 添加属性，属性名右键可删除属性；支持配置不显示在该面板的属性名、`tags` / `list` 多值标签（悬浮属性行显示 `+` 添加值）、属性值 `[[` 双链筛选。文档层级导航与页面属性面板共用公共文档内面板样式，分区标题在上方、点击标题可折叠/展开，面板内容靠左对齐。

### 规划器与生活管理

- 规划器与今日概览、任务、习惯与目标、番茄钟、倒数日、日历与 ICS 日程、财务与银行卡、健身与营养、每日记录与快速打卡、看板、时钟/宠物/网页等仪表盘卡片（宠物卡片默认隐藏，可在面板布局中手动显示）。

### 局域网同步与文件收发

- 局域网同步服务端/客户端；支持忽略其他端删除操作（对端删除时保留本端文件并记为「该端已删除」，不自动回传，可在管理面板查看标记、移除标记或强制同步过去；对端重新创建后自动清除标记并恢复正常冲突比较）；任务高级设置支持 `.stignore` 风格 glob 与自动读取任务根 `.stignore`（`#include`/`#escape`/`!` 取反、Windows 默认 `|` 转义符、`(?d)` 前缀，合并规则同步下发对端 `/list` 剪枝；根 `.stignore`/`.stversions` 只在本机保留，服务端与手机共享根自身 `.stignore` 同样在 `/list` 生效；实时与共享根监听失败自动指数退避重连）、simple/staggered/trashcan/external 版本归档（external 外部命令失败时跳过并保留原文件）、传输顺序、收发限速、最小磁盘余量、自定义并发写入（`maxConcurrentWrites`）与运行条件；任务级「定时全量重扫间隔」（`rescanIntervalSec`，默认关闭，按 75%~125% 随机抖动，独立于自动/实时开关）、空闲历史版本清理（`versionCleanupIntervalMin` 到点由后台检查清理）与临时接收「同名文件覆盖已有文件」全局开关（默认关，关闭时自动改名副本，目标为文件夹仍自动改名）；临时发送与接收文件（无需配置共享根），接收目录可配置（电脑端默认下载目录、移动端默认共享目录下载目录），支持侧栏收发面板、设备发现、文件修改感知与发送记录、一键局域网更新插件、手机端接收 APK 与连接持久化；大目录清单采用异步遍历并支持按任务规则在服务端剪枝，不阻塞局域网服务响应；移动端遇到内核代理 HTTP 502（或直连/代理超时）时按地址不可达处理并自动扫描切换同网段新地址，预览模式只在内存切换且本轮固定新地址不被旧配置覆盖，错误提示给出明确中文原因；同步面板优先显示较新的本地/预览结果，不回退到更早的失败历史，失败状态不再搭配「两侧已一致」提示；支持同步事件审计日志（可配置 JSONL 文件，超 16MB 轮转 `.1`）、服务端接收对端写入时按所属任务的最小磁盘余量校验、临时接收保留发送端修改时间，以及临时发送/接收同样受全局收发限速约束；支持断线重连间隔、局域网内同样限速开关、最大并发入站请求预算排队与上限保护，以及配置备份密码加密（PBKDF2-SHA256 + AES-GCM，导入时凭密码解密，密码不写入导出备份/诊断）；支持监听地址（`lanSyncListenHost`，默认 `0.0.0.0`，可填 `127.0.0.1` 仅本机访问或指定网卡 IP，绑定回环地址时不对外广播设备发现）、始终视为局域网的网段（`lanSyncAlwaysLocalNets`，额外 IPv4/IPv6 CIDR，本机各网卡同网段自动识别）、工作空间最小磁盘余量（`lanSyncMinHomeDiskFree`，MB 或百分比，同步启动前及服务端接收写入前校验，与任务级最小磁盘余量独立）与连接时覆盖远端设备名称开关（`lanSyncOverwriteRemoteDevNames`，默认关闭，仅补全空名称，开启后用对端上报名称覆盖自动名称、手动命名不变）；任务级允许远端网段（`allowedRemoteNets`，IPv4/IPv6 IP/CIDR 白名单，按对端主机 DNS 多地址校验任一命中即放行，留空或设备隧道不限制，自动换网切换地址后再次校验）、external 版本器附加环境变量（`versionEnv`，每行 `KEY=VALUE`，忽略空行与 `#` 注释）与文件复制方式（`copyRangeMethod`，`standard` 默认 / `all` 写时复制克隆优先、失败自动回退标准复制，用于本机历史版本归档/恢复）；全局「详细调试日志」开关（`lanSyncVerboseLog`，默认关闭，开启后内存环形缓冲 400 条记录设备发现广播/收包、HTTP 请求、网段校验、写时复制回退与外部版本命令细节，自动脱敏令牌/授权文本，随诊断报告与支持包输出，关闭即清空）；路径 Unicode 折叠（内部路径与大小写冲突识别兼容 NFC/NFD、`İ`/`I\u0307` 与大小写/特殊编码变体，ß 不展开）、任务级拉取待写入内存预算（`maxPendingKiB`，默认 32768 KiB、最小 16384 KiB）、全局「后台同步低优先级」开关（`lanSyncLowPriority`，默认关闭，daemon 动态调整/恢复进程优先级）以及侧栏「局域网设备」的最近在线设备离线缓存（保留 30 天、最多 50 台、不保存临时令牌）；回收站版本器按 `versionCleanoutDays` 清理过期最新副本（对齐 Syncthing `trashcan.Clean` 的 `cleanByAgeAndSize`）；连接方式对话框新增 agent 链路「设备级自定义同步条件」（仅 Wi‑Fi/有线、移动数据、计费 Wi‑Fi、漫游、SSID 白名单、仅充电/仅电池、最低电量，仅约束自动/实时同步并可即时保存，参考 Syncthing Android 设备条件）；设置页新增「同步时间显示精确时间」开关（`lanSyncShowExactTimes`，默认关闭，开启后侧栏统一显示 `YYYY-MM-DD HH:mm:ss`）；路径安全与文件/目录类型冲突保护（参考 Syncthing `osutil.TraversesSymlink` / `TestDeleteBehindSymlink` 与 `TestSRConflictReplaceFileByDir`）：同步写入、分片续传/提交、重命名、删除、版本归档/恢复及服务端 `/write`、`/write-bin`、`/delete`、`/rename`、`/collab/push` 均校验任务根内父级路径，经过符号链接或 Windows junction 时拒绝越界访问；目标路径被同名文件或目录占用时先把本地原文件/整个原目录另存为 `（冲突副本 …）` 再写入，避免文件↔目录替换失败和本地数据丢失；冲突副本清理同时识别本插件中文副本名与 Syncthing `.sync-conflict-` 命名并统一受冲突副本上限约束；连接方式支持设备级暂停（参考 Syncthing `DeviceConfiguration.Paused`，同一配对组任意一端暂停后自动/实时同步跳过使用该连接方式的任务，全局强制启动仍可覆盖，手动「立即同步」不受影响）与设备分组标签（`DeviceConfiguration.Group`），同步任务支持任务分组标签（`FolderConfiguration.Group`，任务列表/侧栏详情显示并在诊断中输出），每轮同步报告新增文件夹摘要统计（参考 Syncthing `FolderSummary`：本机/对端/需处理/已同步的文件数与总大小、生效忽略规则条数，随预览/同步报告文本、侧栏任务详情、历史记录、daemon/移动端完成摘要保留）；连接方式支持设备级发送/接收限速（参考 Syncthing `DeviceConfiguration.MaxSendKbps`/`MaxRecvKbps`，新增或编辑连接方式时填写「发送限速 / 接收限速」KB/s，留空/0 不限；同设备配对链路多端限速取最严格者，与任务/全局限速叠加时取更严格者，仍受「局域网内同样限速」开关约束，daemon 透传并在诊断/支持包记录）；设置页「局域网同步」新增「全局运行条件」总开关与全局网络（仅 Wi‑Fi/有线、移动数据、计费 Wi‑Fi、漫游、SSID 白名单）、全局电源（不限/仅充电/仅电池、最低电量、省电模式跳过、总同步关闭跳过、飞行模式仍尝试）、全局定时运行窗口（运行/休眠分钟），开启后先于任务级条件约束全部任务的自动/实时同步，跳过原因带「全局运行条件：」前缀，手动同步与全局强制启动/停止不受限；「调试设施筛选」支持逗号分隔 `http/connections/discovery/fs/versioner/dialer/copy` 按日志类别过滤详细调试日志（留空记录全部）；三项均接入配置备份校验/导入导出、诊断报告、支持包 runtime.json 与 daemon 透传；连接方式支持设备级最大并发入站请求预算（参考 Syncthing `DeviceConfiguration.MaxRequestKiB`，客户端请求携带配对标识，服务端按设备预算与全局并发上限叠加取更严格者并允许其他设备绕过同设备排队，留空/0 默认 32768 KiB、-1 不限、正数自定义，接入连接方式限速表单、诊断报告与支持包）；任务级「监听本机目录变化」开关（参考 `FolderConfiguration.FSWatcherEnabled`，默认开启，关闭后不再挂本机 fs.watch 但保留对端实时通知，本机改动靠自动同步或定时重扫发现）；只读文件/目录写入兼容（参考 Syncthing `model.inWritableDir` 与 Windows `BasicFilesystem.Remove`：同步写盘、分片提交、回收站删除、重命名、服务端 `/write`、`/write-bin`、`/delete`、`/rename`、协作合并落盘与临时接收同名覆盖遇到只读目标时先清只读属性，POSIX 只读父目录临时放宽并在操作结束后恢复原权限）；设置页新增「配置备份目录」（参考 Syncthing Android `PREF_BACKUP_REL_PATH_TO_ZIP`，留空保持浏览器下载，填写后配置备份与诊断支持包直接保存到该目录，导入配置弹窗可一键读取该目录最新一份配置备份，目录设置本身不写入导出备份）。 0.6.509 对齐并发写入上限至 256，新增全局/任务级「使用 SSID 白名单」开关、「缓存当前 SSID」（最多 50 个已知 SSID 供勾选）与全局/任务 SSID 白名单；临时传送参考 LocalSend 1.19.2+67 新增接收 PIN（连续 3 次错误限流 429）、发送/接收 SHA-256 校验和（不一致拒绝落盘并标失败）、持久化接收历史（最多 500 条，可打开位置/复制/移除/清空）、收藏设备与「仅自动接收收藏设备」模式，以及发送端 PIN 输入与校验失败回填。0.6.510 继续对齐 LocalSend 1.19.2+67：电脑端新增 LocalSend v2 兼容接收（组播公告 `224.0.0.167:53317`、`/api/localsend/v1|v2/info`、`/v2/register`、`/v2/prepare-upload`、原始二进制 `/v2/upload`、`/v2/cancel`，复用接收 PIN/自动接收/收藏/SHA-256 校验和/历史），接收确认前支持逐文件跳过与重命名（全部跳过返回 204，发送端同步跳过），发送页支持快速文本消息（生成 `message-日期时间.txt` 走同一链路并自动清理）与「发送完成后自动关闭窗口」开关（默认关）。0.6.511 参考 Syncthing Failed Items：按任务持久化同步失败项（`lan-sync-failed-items.json`，记录推送/拉取/删除/校验/扫描/其它失败的类型、路径、原因、首次/最近时间与次数，每任务上限 5000 条），扫描子目录/文件出错逐项上报、收尾校验失败回退该文件基线并记录校验失败，成功路径/重命名/删除/冲突副本/恢复自动清除记录，全量同步清理未再出现的旧记录；侧栏工具栏与任务行徽标/展开详情新增「失败项」入口与数量角标，失败项管理弹窗支持任务筛选、搜索、刷新、全选、单路径/批量重试与移除，诊断报告与支持包 `runtime.json` 同步输出失败项。0.6.512 参考 Syncthing `LocalAnnMCAddr` / `lib/beacon/multicast.go` 与 Web GUI `setAllFoldersPause` 新增 IPv6 组播设备发现（默认组播组 `ff12::8384`、跟随发现 UDP 端口，支持设置页开关与自定义组播地址 `组播组` / `[组播组]:端口`，UDP6 加入各 IPv6 网卡组播组、TTL=1 逐网卡发送并与 IPv4 广播并行，公告携带可用 IPv4/全局与 ULA IPv6 地址，链路本地来源按接收网卡 IPv4→公告 IPv4→全局/ULA IPv6 解析可用对端地址，IPv6 主机在 URL/连接串自动加方括号）以及侧栏工具栏「全部暂停 / 全部继续」批量操作（批量设置任务 `paused` 并持久化、先暂停运行中任务、刷新实时监听与界面）；设置、备份校验、诊断报告与脱敏支持包 `runtime.json` 同步收录组播配置与状态。0.6.513 参考 Syncthing `FolderConfiguration.CheckPath` / 提交 `9f7b4d410` 新增文件夹健康检查（本端目录不存在、路径不是目录、已登记标记后 `.stfolder` 缺失三类异常，独立于同步运行，25 秒节流刷新并多窗口同步，侧栏显示「文件夹异常」徽标与文件夹错误状态/详情，诊断报告与支持包 `runtime.json` 收录 `folderHealth`）；参考提交 `ed38528d7` 将 Windows 无效文件名数量/大小从需处理与已同步统计中剔除单独展示（摘要统计新增 `invalidFiles`/`invalidBytes`，侧栏同步统计显示「无效文件名 N 个（不计入需处理）」）；参考 Syncthing Android `StatusFragment` 会话传输统计在侧栏摘要/详情、诊断报告与支持包新增本次会话 HTTP 请求/响应累计流量与 2 秒滑动速率（不落盘，服务端回环请求不重复统计）。0.6.514 参考 Syncthing Android `RecentChangesActivity` / `RecentChangesScreen` 新增侧栏「最近变更」对话框：合并记录非预览同步的新增/修改/删除文件（含重命名与冲突副本），显示文件名、`[任务]/父目录` 位置、修改来源（本机/对端设备名）、相对/精确时间（`lanSyncShowExactTimes` 可切换并持久化），支持任务筛选、搜索、刷新、清空、最多保留 100 条与点击非删除项打开本端文件；裁剪被后续删除覆盖的新增/修改项及已删除目录下的子项。参考 Syncthing `FolderCompletion` / Android `LocalCompletion` 在摘要统计新增 `completion` 完成度百分比（0 字节 100%、仅剩待处理项 95%，向下取整），显示在同步报告、侧栏同步统计与诊断摘要；参考 `FolderSummary.WatchError` 在侧栏实时通道/异常徽标与诊断报告展示本机文件监听异常及指数退避重试倒计时。0.6.515 参考 Syncthing `/rest/system/status` 与 Syncthing Android `StatusFragment` 的 `mUptime`/`mRamUsage`/`mAnnounceServer`：侧栏任务详情新增「运行状态」行，展示当前插件会话运行时长、进程内存占用（`process.memoryUsage` 的 RSS/JS 堆优先，Chromium `performance.memory` 回退）与本机发现通道活跃数/总数（IPv4 广播 + IPv6 组播）；诊断报告新增「发现通道」与「运行状态」行并收录于脱敏支持包 `runtime.json`（`runtimeStatus`/`discoveryChannels`）。参考 Syncthing `FolderSummary.ReceiveOnlyChangedFiles/Bytes`（及本机删除计数）在摘要统计新增 `receiveOnlyChangedFiles`/`receiveOnlyChangedBytes`/`receiveOnlyChangedDeletes`，随同步报告、侧栏同步统计、诊断摘要与历史记录保留。0.6.516 参考 Syncthing `/rest/system/status` 与 Syncthing Android `SystemStatus` 的 `connectionServiceStatus`/`lastDialStatus`/`discoveryErrors`：侧栏任务详情新增「服务监听」行（监听地址/端口、已监听时长、最近监听或运行期错误）与「最近连接」行（按目标地址归并的直连/内核代理最近一次连接结果、HTTP 状态与耗时），发现通道状态补充 IPv4/IPv6 错误采集；诊断报告新增「服务监听」「最近连接尝试」「发现错误」行，支持包 `runtime.json` 收录 `connectionServiceStatus`/`lastDialStatus`/`discoveryErrors`。0.6.517 参考 Syncthing `/rest/system/error`、`/rest/system/error/clear` 与支持包 `errors.json` 新增运行期系统错误日志（内存环形缓冲最多 100 条、连续相同来源+消息合并计数、URL/文本令牌与密码参数脱敏，服务监听失败/发现通道错误/同步任务失败自动记录，支持清空）；支持包存在系统错误时附带 `errors.json` 且 `runtime.json` 收录 `systemErrors`，诊断报告新增「系统错误(N)」段与清除按钮，侧栏摘要新增「系统错误 N」角标（悬停显示最近错误、点击打开诊断）；参考 Syncthing Android `RunConditionMonitor.getRunDecisionExplanation` 在侧栏任务详情与诊断报告新增「运行判定」行，输出暂停/全局强制启停/条件跳过/未启用自动与实时/条件允许的正向原因（网络、电量、充电、定时窗口）/跟随运行条件等可读说明。0.6.518 参考 Syncthing `/rest/system/log`、`/rest/system/log.txt`、`/rest/system/paths`、`/rest/system/version` 与 Syncthing Android `LogActivity`：新增会话内系统运行日志（内存环形缓冲最多 1000 条，记录同步事件流、详细调试日志与系统错误，支持 since 时间查询、级别/设施/关键字过滤、log.txt 文本导出，令牌/密码参数自动脱敏）；「局域网实时事件」窗口升级为「实时事件 / 系统日志」双视图，新增级别筛选、复制、导出 log.txt 与清空，诊断对话框新增「查看系统日志」入口；诊断报告新增「系统日志(N)」与「系统路径与版本」章节，支持包新增 `log-inmemory.txt`、`paths.json`、`version-platform.json` 并在 `runtime.json` 收录 `systemPaths`/`versionPlatform`/`systemLogCount`。0.6.519 参考 Syncthing `/rest/cluster/pending/devices` 与 `/rest/cluster/pending/folders`（及 Syncthing Android `PendingDevice`/`PendingFolder`/`IgnoredFolder`/`RemoteIgnoredDevice` 模型）新增「待确认访问」：客户端请求统一携带设备身份头（`x-lansync-device-id`/`x-lansync-device-name`），服务端对携带设备身份但令牌不匹配的请求记录待确认设备、对已认证但对端请求本机不存在的共享根记录待确认共享目录（普通端口扫描不记录），重复访问累加尝试次数、已忽略项只更新尝试次数、7 天自动过期；侧栏「局域网设备」工具栏新增待确认入口与红色数量角标，点击打开「局域网同步 · 待确认访问」对话框，支持待确认设备/共享目录查看、忽略、移除、恢复忽略与清空待确认；诊断报告新增「待确认访问」章节，支持包新增 `pending-access.json` 并在 `runtime.json` 收录 `pendingAccess`。0.6.520 参考 Syncthing `/rest/stats/device`、`/rest/stats/folder` 与 Syncthing Android `RestApi` 的 DeviceStat lastSeen 缓存新增持久化「设备与文件夹统计」（localStorage `syfe-lan-sync-peer-stats`，最多 100 台设备 / 100 个任务）：每设备记录设备 ID/名称/地址/最近访问/会话时长/累计连接与请求次数（60 秒会话间隔合并、跨重启保留），每任务记录最近扫描/同步/最近变更文件与删除标记/成功失败次数/最近错误，随同步预览与报告、服务端鉴权请求、对端读写请求自动更新；侧栏任务详情新增「文件统计」行、局域网设备卡片新增统计信息行并实时刷新，诊断报告新增「设备与文件夹统计」汇总行与章节，支持包新增 `stats.json` 并在 `runtime.json` 收录 `persistentStats`/`stats` 与 README 说明。 0.6.521 参考 Syncthing `/rest/db/completion?device=&folder=` 与 Syncthing Android `RemoteCompletion`/`LocalCompletion`/`RestApi.getTotalSyncCompletion` 新增「对端完成度与总体同步进度」：每轮预览/同步结束按最终计划中对端仍需拉取/删除的路径计算对端完成度、还需文件数与字节数（本机/对端完成度沿用已同步字节 ÷ 需同步总字节口径），按设备/任务持久化到 `localStorage`（最多 200 条）；设备完成度汇总对齐 Android `RemoteCompletion.getTotalDeviceCompletion`（仅统计在线设备、忽略 0% 与 100% 后向下取整平均，还需文件/字节累加未暂停任务），总体进度对齐 `getTotalSyncCompletion`（本机 100% 直接取设备完成度，否则取本机与对端平均，无在线设备不展示）；侧栏「局域网同步」顶部新增总体完成度、任务摘要新增对端完成度与对端还需文件/大小，局域网设备卡片（当前/最近/收藏）新增对端完成度行并实时刷新，同步报告新增对端完成度，诊断报告新增「对端完成度与总体同步进度」章节、支持包新增 `completion.json` 并在 `runtime.json` 收录 `completion`/`completionDevices`/`completionRecords`。 0.6.522 参考 Syncthing `/rest/db/ignores` 与 Syncthing Android `RestApi.getFolderIgnoreList`/`postFolderIgnoreList` 新增「根目录 .stignore 忽略规则编辑器」：侧栏「局域网同步」工具栏与任务展开详情新增「忽略规则…」入口，按任务读取/编辑/保存本端根目录 `.stignore`（保留注释与 `#include`/`#escape` 指令，显示展开后的有效规则与解析错误，仅 glob 忽略语法生效并明确提示其它语法未生效），提供相对路径命中测试（复用任务黑名单 + 展开后的 `.stignore` 同款匹配顺序，指出最后命中的规则或被 `!` 规则取反重新包含），留空保存删除 `.stignore`，保存接入系统日志与任务变更事件；诊断报告新增「忽略规则（.stignore）」章节，支持包新增 `ignores.json` 并在 `runtime.json` 收录 `ignoreSummary`。0.6.523 参考 Syncthing `/rest/db/status` 与 Syncthing Android `FolderStatus` 新增每任务文件夹状态快照：每轮预览/同步结束记录状态（空闲/已暂停/错误）、状态变化时间、本机/对端/全局/已同步/需处理文件数与字节、待删除项、完成度与对端完成度、忽略规则数、无效文件名、仅拉取未回传、失败项及文件夹健康/监听异常（出错且无本轮统计沿用上次扫描统计），侧栏任务展开详情新增「文件夹状态」摘要行与「文件夹状态…」窗口（分卡片展示状态、同步进度、本机、全局与忽略、对端完成度、仅拉取保护、无效文件名、失败与健康、对端清单，支持刷新健康检查），诊断报告新增「文件夹状态（/rest/db/status，N 个任务）」章节，支持包新增 `folder-status.json` 并在 `runtime.json` 收录 `folderStatusSummary`/`folderStatus`；文件级协议不记录目录/符号链接与块级版本序列。0.6.524 参考 Syncthing `/rest/db/need`、`/rest/db/remoteneed`、`/rest/db/localchanged` 与 Web GUI Needed / Out of Sync Items / Local Changed Files 弹窗新增每任务「待处理项 / 对端还需 / 仅拉取本机变更」清单：每轮预览/同步把最终计划中的待处理动作（上传/下载/删除对端/对端已删除/冲突/跳过及大小/原因/选择）、对端仍需拉取或删除的路径（与摘要统计 `remoteNeedFiles` 同源）、仅拉取保护下本机未回传的修改/新增/删除保存到库外 local-state（每任务最新一份，最多 200 个任务、每清单 20000 项；出错且无新计划时沿用上次清单并标记）；侧栏任务详情新增「待处理清单」摘要行与「待处理项…」入口，弹窗支持切换任务、三个分类页签、路径/动作/原因筛选与刷新；诊断报告新增「待处理项与仅拉取清单（/rest/db/need、/rest/db/remoteneed、/rest/db/localchanged，N 个任务）」章节，支持包新增 `need.json` 并在 `runtime.json` 收录 `needSummary`/`needSnapshots`；文件级协议不区分 Syncthing 的 progress/queued/rest 运行队列与块级字段。0.6.525 参考 Syncthing `GET /rest/db/browse` 与 `GET /rest/db/file` 新增「文件索引」浏览与单文件详情：把上次同步基线、最新待处理清单、失败项、历史版本与最近变更汇总为只读索引（不重新扫描磁盘/网络），支持目录逐级浏览、路径筛选、单文件本机实时 stat/基线/待处理/失败项/历史版本/最近变更与复制详情；侧栏任务详情新增「文件索引…」入口，诊断报告新增「文件索引与单文件详情（/rest/db/browse、/rest/db/file，N 个任务）」章节，支持包新增 `file-index.json` 并在 `runtime.json` 收录 `fileIndexSummary`/`fileIndexSnapshots`；文件级协议不记录目录/符号链接、块哈希与版本向量。0.6.526 继续对齐 LocalSend v2 HTTP 协议（参考 `packages/core/src/http/client/v2.rs`、`dto_v2.rs`、`server/v2.rs` 与 `app/lib/provider/network/send_provider.dart`、`server/controller/receive_controller.dart`）：新增作为发送端向官方 LocalSend v2 接收端发送文件/文件夹与文本消息（`GET /api/localsend/v2/info` 探测、`POST /v2/prepare-upload` 携带发送方 info/文件清单/SHA-256/修改时间并支持接收 PIN 401/429、`POST /v2/upload` 原始字节流分块上传并应用全局限速与进度、`POST /v2/cancel`），发送页手动地址支持裸 IP/`ip:port`/`http://host:port` 并默认 53317 端口，附近设备与「局域网设备」面板识别 LocalSend v2 组播公告（`224.0.0.167:53317`，跳过 HTTPS 端点）展示并可直接发起发送；实现双向取消会话通知：本机取消/失败时通知接收端 `/v2/cancel`，接收端取消时按发送方 `info.port` 回调本机 `/v2/cancel` 并在仅发送不接收时同样放行，发送端收到后校验来源并中止上传；0.6.527 继续对齐 LocalSend 1.19.2+67 的 HTTPS/mTLS 实现（参考 `packages/core/src/crypto/cert.rs`、`http/server/mod.rs`、`http/server/common/client_cert_verifier.rs`、`http/client/server_cert_verifier.rs`、`http/client/v2.rs`、`discovery/mod.rs`）：电脑端为第三方局域网互传启动独立 HTTPS 旁路服务（默认端口 53317，可配置，自签 RSA-2048 证书同时作服务端/客户端证书，强制校验客户端证书有效期与自签签名，仅暴露 `/api/localsend/*` 端点），发送端与发现监听支持 HTTPS（校验证书有效期与自签并按组播公告证书指纹固定，校验失败在握手阶段中止）；上线后 v2 组播公告切换为 `protocol=https`、旁路端口与证书指纹，关闭开关/端口冲突/握手失败时自动回退 HTTP 且不影响主局域网服务；临时传送对话框与「局域网设备」面板识别 HTTPS 设备、手动地址支持 `https://`，设置页新增 HTTPS 开关与端口配置。此前版本末尾的「暂不支持 LocalSend HTTPS/TLS 加密端点」限制自 0.6.527 起解除。0.6.528 继续对齐 LocalSend v2.2 Download API 与近期提交（`179ac170`、`d73532df`）：本机临时传送对话框支持把已选文件「开始共享下载」（LocalSend v2 兼容开启且临时接收开启时电脑端可提供方共享，公告与 `/api/localsend/v1|v2/info` 携带 `download=true`），服务端新增 `/api/localsend/v2/prepare-download` 与 `/api/localsend/v2/download`（无共享返回 403、PIN 校验 401/429、同 IP 会话复用与 4 小时/128 个上限、会话绑定客户端 IP、fileId 校验、流式 octet-stream 下载并受全局限速约束、Content-Disposition/Content-Length/no-store）；客户端新增「对方共享下载」面板（查看共享文件、单文件/全部下载到临时接收目录、进度、SHA-256 校验、历史记录、收藏设备或手动地址均可使用并支持 HTTPS 指纹固定）；收藏设备补充协议/TLS/指纹/版本与下载能力字段，发送到收藏设备前校验已保存指纹（HTTPS 按证书指纹固定，HTTP 发送前重查 `/v2/info` 指纹不一致拒绝发送）；LocalSend JSON 请求体限制（register 64KB、prepare-upload 64MB，超限返回 413）；修复局域网同步直连请求 300 秒超时中止时向用户暴露 `signal is aborted without reason` 的问题，改为可读的「请求超时(…秒)：METHOD URL」/「请求被中止：METHOD URL」并保留代理回退判定。0.6.529 参考 LocalSend Web Share（`packages/core/src/http/server/web.rs` 与 `packages/core/assets/web/*`）新增「网页互传（浏览器上传/下载）」：设置页「局域网同步」与临时传送对话框「接收文件」均可开启（默认关闭，配置键 `lanTempWebShareEnabled`），同一局域网设备无需安装客户端即可用浏览器访问 `http://本机IP:服务端口/`（已共享下载时默认下载页，否则上传页；支持 `?mode=upload` / `?mode=download` 强制指定）上传文件或下载共享文件；提供 `/i18n.json` 中文文案与内联 CSS/JS 的上传、下载及 403 页面（无缓存、nosniff、Referrer-Policy 与严格 CSP 安全头，界面文案不出现第三方品牌）；沿用临时接收 PIN、自动接收、校验和、逐文件跳过/重命名与接收历史；开启时 HTTPS 旁路（默认端口 53317）放行无客户端证书的浏览器访问页面与 `/api/localsend/*`（自签证书需浏览器手动信任），关闭时恢复 mTLS 校验；配置备份校验、诊断快照与支持包纳入 `lanTempWebShareEnabled`；独立测试库 CDP 实测 55 项通过。0.6.530 继续参考 LocalSend 1.19.2+67 补齐发现与收发设置：网页互传上传页携带 `X-Syfe-WebShare: upload` 请求头并新增 `lanTempWebShareAutoAccept`（默认关闭，开启且网页互传/PIN 校验通过后自动接收，记录 `autoAcceptedFromWebShare` 与历史来源「自动接收（网页互传）」，不影响普通/收藏自动接收）；新增发现网卡白名单/黑名单 `lanDiscoveryInterfaceWhitelist` / `lanDiscoveryInterfaceBlacklist`（逗号/分号/空白/换行分隔，`*` 通配一个地址段，IPv4/IPv6 按整张网卡地址匹配，过滤地址枚举、广播/组播发送与监听、连接串与网页互传地址，过滤后无可用网卡不回退受限广播或默认组播成员，不改变监听地址与局域网判定/限速）；新增在线设备超时 `lanDiscoveryTimeoutSec`（默认 20 秒，5~300 秒）；新增临时传送设备类型 `lanTempDeviceType`（自动/desktop/mobile/web/headless/server）与设备型号 `lanTempDeviceModel`（默认 SiYuan Desktop/Mobile，截断 80 字符），统一用于组播公告、v2 info 与出站 info；六项配置接入设置页、临时传送对话框、配置备份导入导出校验与诊断报告/支持包，独立测试库 CDP 实测 32 项通过。0.6.531 继续参考 LocalSend 1.19.2+67 完善第三方局域网互传发现与 v2 协议：新增「第三方局域网互传组播地址」`lanTempLocalSendMulticastGroup`（默认 `224.0.0.167`，仅接受 `224.0.0.0~239.255.255.255`，非法/空回退默认，保存后自动重启组播监听与公告）与固定 IPv6 组播组 `ff12::fd3a:e420`（端口 53317），IPv4 逐网卡指定组播接口发送、IPv6 逐网卡加入并发送；启动/刷新发现时按 100/500/2000ms 突发公告 3 次并补充 `announce:true`，诊断报告新增互传 IPv4/IPv6 组播行；v2 接收端补齐单会话槽位（已有 pending/accepted/receiving 会话时 `prepare-upload` 返回 409）、无 sessionId 的 `/v2/cancel` 按来源 IP 取消待确认会话、mTLS 下 `prepare-upload` 校验 `info.fingerprint` 与客户端证书指纹一致（不一致 403，`/v2/register` 仅记录日志不改变响应）、文件名 NFC 规范化、单文件校验失败最多 3 次重试（前两次 422 保留同 token 会话并重置文件状态，第 3 次失败结束会话）；发送端遇到 422 使用同一 token 自动重试最多 3 次；`lanTempLocalSendHttps` / `lanTempLocalSendHttpsPort` / `lanTempLocalSendMulticastGroup` 纳入设置页、配置备份校验与诊断，独立测试库实测组播公告、设置界面、v2 HTTP/mTLS 协议与发送端重试共 37 项通过。0.6.532 继续参考 LocalSend `packages/core/src/discovery/mod.rs`、`dto_v2.rs` 与客户端 `register` 探测流程完善第三方局域网互传发现：手动填写第三方互传地址/收藏设备发送前校验改为发送 `POST /api/localsend/v2/register` 登记并确认对端设备身份（HTTPS 以 mTLS 握手校验后的证书指纹为身份，HTTP 取响应 `fingerprint`，旧端点 404/405/501 自动回退 `GET /v2/info`）；新增「扫描互传设备」分级回退扫描，对本机每个可用 IPv4 网卡所在 `/24` 子网其他主机并发发送 register 探测（默认并发 50、单请求超时 500ms、HTTPS 优先再 HTTP，同一网卡同一时刻只允许一个扫描、跳过本机与虚拟/被过滤网卡），结果按指纹去重合并进「局域网设备」面板与临时传送对话框附近设备列表（`scanLocalSendHosts` / `scanLocalSendSubnets` / `getLanLocalSendScanSnapshot` 可观测）；未新增模块目录或独立插件。0.6.533 继续参考 LocalSend 1.19.2+67 完善共享下载确认与消息内联预览：共享下载请求默认先挂起等待面板确认（`lanTempWebShareDownloadAutoAccept` 默认关闭，开启后 PIN 校验通过即自动建立会话），临时传送对话框新增「共享下载请求」列表支持接受/拒绝，网页下载页显示等待确认/拒绝提示，快照统计待确认与已接受数量；发送端单文本文件 ≤16 KiB 自动附带 `preview` 并把对方 204 视为文本送达，接收端识别 `preview` 文本消息后不落盘、要求人工确认、确认后记入接收历史（文本消息展示与复制文本）并返回 204；主 HTTP 与 HTTPS 旁路统一加入连接限额（总并发 64、单 IP 8，回环仅计总数、IPv4-mapped IPv6 归一，超限断开并在 `lanTempInfo`/诊断暴露统计）；文件名清理补齐 Windows/FAT 保留设备名前缀保护、255 字节 UTF-8 字符边界截断与空名回退 `untitled`；移动端补齐临时发送（`shared://…` 文件/子目录经共享存储桥递归扫描、4MB 分片读取与纯 JS Base64 上传，文本消息以内存虚拟文件发送，发送页隐藏本地选择按钮并提示 `shared://` 路径，新增 `lanTempSendText` 方法）并修复移动端无 `Buffer` 时接收路径清理/消息体积计算崩溃与默认设备名（移动端「SiYuan 移动端」）；同步更新设置页、配置备份白名单、诊断快照、类型检查、四套生产构建与测试。0.6.534 局域网同步任务级「未下载文件」开关（`skipCloudPlaceholders`，默认关闭）：勾选后跳过 Windows 云盘未下载占位文件（百度同步盘、OneDrive 等带 `FILE_ATTRIBUTE_OFFLINE` / `RECALL_ON_OPEN` / `RECALL_ON_DATA_ACCESS` 属性的文件，通过 PowerShell/.NET `GetAttributes` 批量检测，仅读属性不读内容、不触发云盘下载），本端扫描与共享根 `/api/lan-sync/list` 自动过滤占位文件，`/read`、`/read-bin` 与设备隧道读取占位文件返回 `LAN_CLOUD_PLACEHOLDER` 错误，同步引擎不上传、不拉取覆盖并保留原基线，本机下载完成后下一轮自动恢复同步；任务编辑器新增「未下载文件」行与说明、任务列表副标题显示「· 跳过未下载」、诊断报告与支持包任务快照记录开关状态（仅 Windows 桌面端本机目录生效；检测失败 fail-closed 阻止同步）。0.6.535 后台服务四个全局快捷键默认全部关闭（旧版 `daemon-prefs.json` 无迁移标记时也按关闭处理，面板明确勾选启用并保存后才生效）；外部存储默认路径统一为思源工作空间根目录下的 `external/siyuan-virtual-tree`（桌面端与移动端一致，移动端内核路径 `/external/siyuan-virtual-tree/...`），旧默认外部根与旧 `lan-vault-sync`/扁平路径自动迁移；局域网同步运行态、日志与同步历史统一存放到 `<外部存储根>/lan-sync/`（设置页「局域网同步」新增「局域网同步数据目录」`lanSyncDataDir`，默认空 = `lan-sync`，支持相对子路径并禁止绝对路径与 `..`），诊断报告系统路径新增「局域网同步数据目录」，任务默认排除规则新增 `siyuan-virtual-tree/` 避免根目录同步误传插件库外数据。0.6.536 参考 LocalSend `packages/core/src/discovery/store.rs` 与 Web Share 二维码弹窗（`app/lib/pages/web_share_page.dart`、`app/lib/widget/dialogs/qr_dialog.dart`）补齐第三方互传设备发现记录与网页互传入口：新增内存设备发现记录（设备 ID/指纹/别名/协议/确认与 HTTPS 已验证状态/版本/型号/共享下载/首次与最近时间，最多 16 条通道 `protocol://host:port` 记录出站 `untested/reachable/failed`、出站时间与错误、入站时间、最近确认时间，每设备最多 100 条观察日志且 500ms 内同类型同通道日志合并，设备上限 200），来源覆盖 LocalSend 组播公告与 register 确认、syfe UDP 广播、临时请求入站（`/api/lan-sync/temp/ping|offer`、`/api/localsend/v2/register|prepare-upload`，HTTPS 仅在证书指纹校验通过后标记已验证）与出站请求（临时请求携带设备身份头，发送/下载/探测失败与超时记录到已知通道），已验证 HTTPS 设备丢弃未认证 HTTP 通道并忽略未认证 HTTP 观察，最佳通道按 `reachable > untested > failed`、可路由 IPv6/ULA > IPv4/主机名 > 链路本地、最近确认时间倒序选择并用于在线/收藏设备、临时传送与侧栏局域网设备拨号；侧栏「发现的设备」新增「发现记录」及每台摘要「通道 N · 状态 · 日志 N」「通道/日志」入口，弹窗支持单台/全部记录、刷新、清空单台日志（保留通道）与清空全部；诊断报告与支持包 `runtime.json` 新增 `deviceDiscovery`；临时传送对话框网页互传行新增「二维码」按钮，复用配对弹窗二维码组件打开「网页互传二维码」（优先 HTTP 网页地址，可复制地址，二维码仅编码网页地址、不内嵌 PIN 与待确认计数，缓存供分离窗口重建）。0.6.537 参考 LocalSend `device_details_page.dart`、`verify_page.dart`、`util/fingerprint_alphabet.dart` 与 `qr_dialog.dart` 完善设备身份验证与网页互传二维码：设备发现记录弹窗新增每台设备的「收藏设备/取消收藏」（写入临时传送收藏，保留最佳通道协议/端口/HTTPS/指纹/版本/最近在线）、「复制日志」（`[YYYY-MM-DD HH:mm:ss] 事件 详情` 新→旧）与「验证身份」；身份验证页把本机与对端 64 位证书指纹按字典序排序拼接，文本模式展示/复制 128 位联合指纹，图标模式取 SHA-256 前 128 位按与 LocalSend 相同的 260 个 Material 图标字母表转换为 16 个图标按 4 列网格显示（内嵌 Material Icons WOFF2 子集，桌面/移动端一致），两端一致才可信；网页互传二维码在需要 PIN 时把 `?pin=<URL 编码>` 内嵌进二维码（明文网址与复制内容保持不带 PIN，弹窗单独显示密钥行），共享下载进行中实时显示等待本机确认的下载请求数（1 秒轮询，0 条隐藏，参考 QrDialog 警告文案），分离窗口重建保留 PIN 与轮询开关。0.6.538 继续参考 LocalSend 1.19.2+67 完善临时接收与网页互传：待确认接收卡片新增「快捷重命名」（计数器前缀/零填充/按字母排序与随机 UUID，仅改未跳过文件并保留目录与小写扩展名，非法前缀行内报错）与「重置」（恢复原名并重新勾选）；临时传送对话框网页互传区新增「放大显示」，大字号展示网页地址、密钥 PIN 与共享下载待确认请求数（1 秒轮询、支持复制地址），移动端视口自适应。0.6.539 继续参考 LocalSend 1.19.2+67 完善临时传送：侧栏「局域网设备」收藏设备支持手动按地址/连接码探测添加、编辑名称/地址/端口与取消收藏（自定义别名后续自动发现不再覆盖），接收历史条目新增「详情」弹窗（文件名/保存路径/大小/发送者/接收时间/校验状态与 SHA-256）及标题栏「打开接收目录」，共享下载待确认请求将浏览器 User-Agent 解析为可读设备信息（如 Chrome (Windows)、Firefox (Android)）。 0.6.540 继续参考 LocalSend 1.19.2+67 完善临时传送：待确认接收卡片与侧栏传输列表新增「更改目录」，支持仅对本次接收更改保存目录（桌面端支持绝对路径、工作空间相对路径、/data 映射与目录选择器，移动端仅接受 shared:// 共享目录，行内校验、可恢复默认且不改全局设置，接受后按该目录暂存与落盘）；发送/接收 PIN 输入框改为密码框并支持显示/隐藏与发送端行内校验提示，接收 PIN 与设置页支持随机生成 6 位不易混淆 PIN；接收中卡片新增速度、剩余时间、总量百分比、已完成文件数与逐文件已收/百分比/已完成/已跳过状态，已完成卡片显示用时，发送进度显示平均速度与剩余时间。 0.6.541 继续参考 LocalSend 1.19.2+67 完善临时传送与连接排障：待接收文件列表支持逐文件「改名」（已跳过文件禁用）并显示原名/已重命名/已跳过状态，改名弹窗校验非法文件名/路径分隔符/Windows 保留名/长度限制并在行内报错，保存后即时刷新传输卡片；「局域网设备」工具栏与设置页新增「网络接口」和「连接排障」入口，网络接口对话框展示每张网卡地址/使用中/已忽略原因（回环、虚拟网卡、白名单未命中、命中黑名单），支持未过滤/白名单/黑名单规则编辑、格式校验（IPv4/IPv6 或 `*` 通配）与保存后重启发现服务；连接排障生成服务状态、临时接收、设备发现、本机网络接口 4 项检查与常见问题，Windows 桌面端提供 4 条防火墙放行命令复制/管理员执行/打开防火墙设置，移动端自动隐藏防火墙区块。0.6.542 继续参考 LocalSend 1.19.2+67（提交 c9c3e3fc）完善局域网临时收发：文件类型 MIME 映射与官方默认表 1:1 对齐（1001 个扩展名，`.txt → text/plain`、`.md → text/markdown`、`.wav → audio/x-wav` 等，未知扩展名回落 `application/octet-stream`）；文本消息支持复制文本、识别 `http(s)://` 纯链接并一键打开（待确认消息先接受并记入历史，历史详情同步提供入口）；接收历史详情桌面端新增「打开文件」「打开所在文件夹」、移动端显示「查看保存路径」；发送文件清单新增摘要（文件/文件夹/不可用项与文件合计大小）、逐行类型徽标、缺失状态、桌面端「打开」按钮与「清空全部」；自动接收/仅收藏自动接收及关闭 HTTPS 加密后弹出提示弹窗；清空接收历史与取消正在进行的发送新增二次确认弹窗（取消发送可选择继续发送或确认中止并通知对端）。 0.6.543 继续参考 LocalSend 1.19.2+67（提交 c9c3e3fc）与 Syncthing `/metrics` 支持包：临时发送支持把多条文本消息加入发送清单统一编辑/移除/清空，与文件一并发送（纯单文本仍走内联 preview）；手动地址支持末位数字 1~254 快速探测本机 /24 网段候选主机并连接；成功手动连接的第三方互传设备记录为「最近连接」（最多 5 条，不保存临时令牌）支持一键重连与清空；接收页待确认记录支持 Enter 接受 / Escape 拒绝快捷键；新增只读 Prometheus 文本运行指标（服务状态、HTTP 连接、传输累计/速率、运行内存与 uptime、发现通道、任务文件/字节/完成度/扫描同步时间、设备活跃与连接/请求计数），诊断窗口新增「复制运行指标」，诊断支持包新增 `metrics.txt`。 0.6.544 继续参考 LocalSend 1.19.2+67（提交 c9c3e3fc）：设备发现记录新增出站/入站方向可达性汇总（出站任一通道可达即「可达」、否则任一失败为「失败」、其余「未测试」；入站收到过注册即「可达」）与 HTTPS 通道标记，发现记录弹窗展示「→ 出站可达/失败/未测试」「← 入站可达/未收到入站」方向箭头及「HTTPS / HTTPS 已验证」徽标；`/api/localsend/v2/register` 记录入站后仅对「出站未测试且入站可达」的通道后台回拨一次注册探测（in-flight 去重，成功或失败后不再重复，避免双端循环）；临时收发请求错误统一脱敏，剥离 http(s) URL 的用户信息、查询串与片段，并将 `pin=` 参数替换为 `pin=***`（覆盖临时请求、原始请求、上传/下载、注册探测、扫描与发现记录错误）；固定指纹（已选设备/HTTPS）TLS 建连与握手限制为 5 秒，普通 HTTPS 保持 12 秒。0.6.545 继续参考 LocalSend 1.19.2+67（提交 c9c3e3fc）并复核 Syncthing / syncthing-android 本地 HEAD 无新增可迁移能力：匿名 TLS 发送者保护（无客户端证书的 HTTPS 注册/准备上传不采用声明指纹、不登记设备、`senderId` 为空且不命中「仅收藏自动接收」，网页互传自动接收仍可用）；网页互传支持自定义 HTML 模板（局域网同步数据目录 `/web` 下的 `upload.html`、`download.html`、`error-403.html`，单页上限 2 MiB，每次请求热读取，缺失/异常自动回退内嵌页面，临时传送弹窗新增「自定义网页目录」按钮与提示）；prepare-upload 响应途中取消增加 500ms 响应宽限并向对端回发 `/v2/cancel`；旧版超大文本 `preview` 不自动接收、不内联展示，需人工确认后按文件处理；快捷重命名修复隐藏文件前导点与扩展名大小写保留边界。 0.6.546 继续参考 LocalSend 1.19.2+67（提交 c9c3e3fc，含远程未合并 v3 握手分支与 `58e74217`/`fe3bcf04`）、Syncthing / syncthing-android 本地 HEAD：第三方局域网互传新增 `POST /api/localsend/v3/nonce`（严格 base64 解码 16~128 字节随机数、返回 32 字节随机 nonce、按证书身份/来源 IP 保留最多 200 条会话内存 LRU 缓存）与 `POST /api/localsend/v3/register`（返回 alias/version/token=fingerprint/deviceModel/deviceType，仅共享下载激活时附带 `hasWebInterface`），复用 64 KiB JSON 请求体限制与 405/403/404 边界；关闭临时接收（对话框/侧栏开关）立即取消全部 pending/accepted/receiving 活跃会话并向 v2 发送端回发 `/v2/cancel`、删除暂存目录并展示取消原因；启动局域网服务与开启临时接收时自动清理接收目录下超过 24 小时的 `.syfe-temp-*` 暂存目录与 `.syfe-ldl-*.part` 半成品（跳过活跃会话，支持桌面本地目录与手机 `shared://Download`）；加固临时传送文本输入、长消息、文本预览与错误提示的换行、断词和滚动高度，窄屏无横向溢出。 0.6.547 继续参考 LocalSend 1.19.2+67（6520d7fb、fca481e6、9fea48e7 与 HomePage DropTarget）：收藏设备编辑弹窗关闭/销毁后忽略迟到的探测结果，不再回写已关闭界面或误保存收藏；网页互传上传页支持页面任意位置拖入文件/文件夹，document 级 dragenter/dragover/dragleave 深度计数与拖拽高亮，混合拖入自动跳过文件夹并提示，拖入/选择重复文件去重且再次选择同一文件可重复触发，上传中拒绝拖入新文件；临时传送对话框与侧栏「局域网收发」面板支持直接拖入本机文件/文件夹（拖拽遮罩与对话框容器对齐、嵌套深度计数、路径去重、无路径/无效拖入提示，外部销毁对话框时由 MutationObserver 立即清理遮罩）；测试钩子 lanTempDropPathsForTest；全部改动并入现有 src/ 未新增模块目录，独立测试库 CDP 与安卓模拟器实测通过。 0.6.548 继续参考 LocalSend 1.19.2+67（近期调试页与未合并 v3 握手分支）并复核 Syncthing / syncthing-android 本地 HEAD 无新增可迁移增量：新增局域网收发调试中心（侧栏「局域网设备」工具栏与「局域网收发」面板入口），HTTP 日志页提供内存环形缓冲最多 400 条的入站/出站请求记录（方向、方法、脱敏路径与查询参数、状态码、耗时、字节数、对端、TLS 与来源，`pin/token/tempToken/remoteToken/access_token/password/passwd/pwd/secret/key/authorization` 等敏感参数自动脱敏为 `***`），支持方向/仅错误/关键字筛选、刷新、点击行复制、复制全部与清空，界面来源与路径段采用中性中文显示（`第三方互传` / `/api/lan-transfer/`），不出现第三方品牌；证书身份页展示本机 HTTPS 互传证书 SHA-256 指纹、主题、颁发者、有效期、序列号、公钥算法、证书 PEM 与公钥 PEM（不展示私钥），支持复制与二次点击确认重置证书身份（生成 RSA-2048 自签新证书并持久化，重启 HTTPS 互传旁路），移动端缺少桌面加密能力时显示明确提示；第三方互传客户端新增 v3 握手探测（`POST /api/localsend/v3/nonce` 30 字节随机 nonce，校验对端返回 16~128 字节 base64 后 `POST /api/localsend/v3/register` 换取设备身份，v2 register/info 返回 404/405/501 自动回退 v3，/24 扫描同步支持并拒绝无效 nonce）；诊断报告与支持包新增 HTTP 请求日志/证书身份章节、`http-logs.txt`、`localsend-identity.json`（不含私钥）与 `runtime.json` 摘要；测试钩子 `lanHttpLogsForTest`、`recordLanHttpLogForTest`、`localSendIdentityDetailsForTest`、`resetLocalSendIdentityForTest`、`restartLocalSendHttpsForTest`、`lanTempLocalSendV3NonceForTest`、`lanTempLocalSendV3RegisterForTest`、`lanTempLocalSendV3ProbeForTest`、`openLanTransferDebugForTest`、`readLanTransferDebugDialogSnapshotForTest`；全部改动并入现有 `src/` 未新增模块目录，独立测试库 CDP 与安卓模拟器实测通过。 0.6.549 继续参考 LocalSend 1.19.2+67 发现调试页（`discovery_debug_page.dart` / `discovery_logs_provider.dart`）与 Syncthing `/rest/system/discovery`：局域网收发调试窗口新增第三页签「设备发现」——会话内存环形缓冲最多 200 条的发现调试日志（`[HH:mm:ss] 文本`，连续 500ms 相同文本合并并更新时间，记录发现服务/组播监听启停与错误、收到 syfe 设备公告（仅在设备新增或地址/端口/名称变化时）、收到第三方互传组播设备、探测发现第三方设备（不按 5 秒刷新重复）以及 `POST /api/localsend/v2/register` 到达日志），支持立即「主动公告」（桌面端清空公告定时器并重发 IPv4 广播、IPv6 组播与第三方互传组播，移动端/无原生网络环境返回「当前环境不支持主动公告（需要思源桌面端）」并写入跳过日志，未启动服务等失败分支同样提示并记日志）、刷新、点击单行复制、复制全部、清空（无内容时按钮禁用）与元信息统计；发现缓存按设备 ID 汇总当前在线/发现记录（名称、协议、`protocol://host:port` 地址列表与最近发现时间，过滤 `localAgent:` 本机合成接收者、不落盘、不含令牌），展示与复制 JSON 均使用中性协议名 `thirdparty`/`syfe` 与 `thirdparty:` 设备 ID 前缀，界面与支持包不出现第三方品牌；诊断报告「设备发现」新增发现缓存与发现调试日志统计，支持包新增 `discovery-cache.json` / `discovery-logs.txt` 并在 `runtime.json` 收录 `discoveryCache` / `discoveryDebugLogs`；移动端窄屏补充设备发现面板样式并隐藏思源对话框边缘拖拽手柄避免 3px 横向溢出；测试钩子 `lanDiscoveryDebugLogsForTest`、`lanDiscoveryDebugLogCountForTest`、`recordLanDiscoveryDebugLogForTest`、`clearLanDiscoveryDebugLogsForTest`、`resetLanDiscoveryDebugLogsForTest`、`formatLanDiscoveryDebugLogLineForTest`、`formatLanDiscoveryDebugLogTimeForTest`、`formatLanDiscoveryDebugLogsForCopyForTest`、`buildLanDiscoveryCacheSnapshotForTest`、`announceLanDiscoveryNowForTest`；全部改动并入现有 `src/` 未新增模块目录，独立测试库 CDP 实测 43 项与安卓模拟器（`syfe-api37`）实测 26 项全部通过。 0.6.550 完善历史版本与临时发送：历史版本窗口升级为按路径分组的批量恢复（参考 Syncthing Restore Versions），支持不区分大小写文件名筛选、日期预设（今天/昨天/最近 7 天/最近 30 天/本月/上月/自定义）与范围筛选、每个文件单选一个历史版本、批量选择最新/最早/全部不恢复、筛选变化自动剪除不可见选择、确认后按路径逐个恢复并汇总失败清单（全部成功关闭刷新）；临时发送新增发送模式（参考 LocalSend SendMode：`single` 单设备 1:1 前台、`multiple` 多设备 1:n 后台并行，配置项 `lanTempSendMode` 默认 `single`）、后台发送任务管理器（同目标再次发送先取消旧任务、最多 8 个并发与 30 条记录、进度/取消/移除/清空已结束、关闭窗口继续运行）、发送页发送模式下拉/说明弹窗/后台任务列表与「链接分享」共享下载入口，多设备模式下点击在线/最近/收藏设备可直接后台发送，单设备模式保持前台发送并在关闭窗口时取消当前发送；配置备份校验、诊断快照与测试钩子同步接入。 0.6.551 继续参考 Syncthing `DeviceConfiguration.Compression` 与 LocalSend `WebSharePage`：局域网同步新增设备级/连接方式级/任务级传输压缩（`never` 默认关闭 / `metadata` 仅元数据 / `always` 全部数据，旧布尔值 `false→never`、`true→metadata`，任务级显式配置优先于匹配连接方式），应用层用 `CompressionStream`/`DecompressionStream` 对 JSON 请求与响应做 gzip+base64 传输（`x-lansync-gzip` / `x-lansync-accept-gzip` 协商，`metadata` 只压缩清单/状态等元数据而 `always` 连同文件读写数据一起压缩，加密时顺序为加密→gzip→base64；压缩后体积不降或环境不支持自动回退明文，默认关闭保持对旧对端兼容），连接方式对话框、任务高级设置、诊断报告与支持包（`compressionStats` 及连接/任务 `compression`）与测试钩子同步接入；网页互传按本机可用网卡逐 IP 地址列出 HTTP 主地址与 HTTPS 旁路地址（无可用网卡回退 `127.0.0.1`），每个地址独立提供复制、二维码、放大显示，超过一个地址时在列表内按网卡逐一展示，原主地址仍保留在顶部。说明：本压缩为应用层 JSON 传输压缩，不改变文件级同步协议，不含 Syncthing 块级压缩与块哈希。 0.6.552 继续参考 LocalSend 近期提交（`e843158c`、`6d356ed7`、`109cb4f0`）与 Syncthing Android `5c156a91`：更新后 what's new 改为接收页顶部横幅（可点击查看本次更新说明、可关闭当前版本提示），设置页设备名称新增「随机别名」「使用系统名称」按钮（填入后保存设置生效），失败的后台发送任务提供「重试」按钮（沿用原目标与文件/文本清单创建新任务，旧任务不再重复触发），关闭网页互传时仍优先返回自定义 `web/error-403.html` 模板（缺失回退内嵌 403 页），文件夹状态详情/摘要/诊断新增「本机与全局不一致」显式提示（比较本机与全局文件数/字节，目录数不参与，文件夹状态窗口新增本机与全局对比行与 `localDiffersFromGlobal` 快照字段）。 0.6.553 局域网临时传送发送页新增「粘贴剪贴板」（文本优先加入文本清单，否则读取剪贴板图片生成 `clipboard_日期_时间` 附件，支持重名编号、移除/清空、多设备后台发送与失败重试保留附件）；所有 Node 出站 HTTP 请求统一 `SiYuanVirtualTree/<版本>` User-Agent 并显式 `Connection: close`；设置页新增「第三方局域网互传 HTTPS 仅允许 TLS 1.3」开关（默认关闭保持 TLS 1.2 兼容，桌面端/移动端均显示）；网页互传 HTML/JSON 响应新增 `X-Frame-Options: DENY`、`Cross-Origin-Resource-Policy: same-origin`、`Permissions-Policy`，HTML 额外 CSP `frame-ancestors 'none'`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`；移动端设置页按分类深链打开时直接进入内容页；0.6.554：临时接收/发送进行中保持移动端屏幕常亮，并在完成、取消、拒绝、失败、过期或清空后自动释放；取消、关闭或拒绝接收会话时立即中断在途上传并清理临时分片，已取消会话不会被迟到数据落盘或改写为失败；第三方互传 `prepare-upload` 对文件清单、文件 ID/名称长度、控制字符与保留键、类型、大小、协议、端口和下载布尔字段做边界校验（非法返回 400/413），令牌映射避免原型键污染。 0.6.555 继续参考 LocalSend 1.19.2+67 与 Syncthing 既有提交 fd129825b：网页互传上传页新增文件夹递归上传（拖入文件夹递归遍历、新增「选择文件夹」入口、保留并规范化相对路径、分批读取直到空批、空文件夹/无法读取项/截断统计提示、2000 文件上限、重复拖入去重、扫描防重入与异常兜底、以相对路径作为 fileName 并上传真实文件内容），桌面测试库 iframe 与安卓模拟器 Chrome 端到端实测嵌套中文路径按目录落盘；局域网同步 gzip+base64 解压改为流式读取并限制解压后字节数（LAN_MAX_DECOMPRESSED_BYTES 默认 96 MiB，超限立即取消读取并报错，无流式读取能力时回退后校验），新增测试钩子 lanSyncCompressionDecodeBoundForTest / lanSyncCompressionDecodeLimitsForTest；全部改动并入现有 src/，未新增模块目录或独立插件。

### 云同步与远程挂载

- OneDrive、百度网盘、GitHub/Gitee、WebDAV、S3、Dropbox、Google Drive、LiveSync 等双向同步与远程挂载，支持白黑名单、定时同步、冲突副本与同步基线。

### Git 与版本恢复

- Git 仓库面板、提交与冲突合并、文件历史版本、插件回收站与系统回收站、库变更日志、库快照对比、待处理中心、库巡检、外部重命名自动更新链接。

### AI 与媒体高级功能

- AI 模型管理（多 Provider/模型）、AI 对话、RAG 检索、图片识图/OCR 与后台自动索引、语音朗读/听写/转写、AI 工作流、MCP、AI 技能、AI 摘要与翻译。

### 外观与界面

- 代码主题与图标主题、CSS 片段、外观变量与 Style Settings、停靠栏/状态栏/顶栏整理、新标签页/启动台、消息中心、浮层停靠与移动端适配。

### 工具、诊断与维护

- SQL 查询与数据字典、运行诊断、Shell 命令与事件触发、插件管理与社区市场、高级 URI、维护中心/备份/看门狗、后台服务托盘（状态与文档链接失效提示；思源文档链接、新建思源文档、打开日志流、停止后台服务四个全局快捷键默认全部关闭，可在后台服务面板分别配置并勾选启用，关闭后托盘不再显示对应快捷键标注；设置中提供「托盘:显示快捷键标注」开关，可一键隐藏/显示全部托盘快捷键标注且不影响快捷键功能）、参考资源管理（支持同步方向标注：单向参考 / 双向同步，双向条目可记录差异、相关提交与未同步状态，仅标注不自动回写对端）、浏览器套件、网页标注（文字摘录/高亮/框选及页面相对位置标记，支持圆点/形状/Emoji、颜色、名称显示开关、批注、标签与大小调整，位置标注右键可拖动调整并自动保存）、音乐库、分享收件箱。

## 使用说明 / Usage

完整功能使用手册位于 [docs/usage/使用说明.md](docs/usage/使用说明.md)，共 13 篇，覆盖虚拟文档树、文件与编辑器、搜索导航、文档工具、规划器与生活管理、局域网同步与收发、云同步与远程挂载、Git 与版本恢复、外观界面、AI 与媒体、工具诊断维护、快捷键与设置索引。

插件发布包内置 `docs/usage/` 目录，安装后虚拟文档树默认挂载为顶层的「插件使用说明」，离线也能逐篇浏览：

| 文档 | 内容 |
| --- | --- |
| [01 快速开始](docs/usage/01-快速开始.md) | 安装启用、界面布局、设置、新标签页、移动端、消息中心 |
| [02 虚拟文档树](docs/usage/02-虚拟文档树.md) | 默认挂载、挂载来源、合并挂载、属性挂载、属性/引用关系树、标签筛选、工具栏 |
| [03 文件与编辑器](docs/usage/03-文件与编辑器.md) | 文件树、Markdown、代码、Notebook、媒体、PDF、Office、画布、终端 |
| [04 搜索与导航](docs/usage/04-搜索与导航.md) | 全局/统一搜索、快速切换、双链、标签、最近使用、大纲、日志流 |
| [05 文档工具与自动化](docs/usage/05-文档工具与自动化.md) | 文档属性、清洗、链接转换、Linter、模板、QuickAdd、Meta Bind、任务查询、间隔重复、词典 |
| [06 规划器与生活](docs/usage/06-规划器与生活.md) | 任务、习惯、目标、日历、财务、健身营养、每日记录、看板 |
| [07 局域网同步与收发](docs/usage/07-局域网同步与收发.md) | 同步服务端/客户端、临时传送、侧栏收发面板、设备发现、一键更新插件 |
| [08 云同步与远程挂载](docs/usage/08-云同步与远程挂载.md) | 网盘、GitHub/Gitee、WebDAV、S3、Dropbox、Google Drive、LiveSync |
| [09 Git 与版本恢复](docs/usage/09-Git与版本恢复.md) | Git 面板、文件历史版本、回收站、库变更日志、快照、待处理中心、巡检 |
| [10 外观与界面](docs/usage/10-外观与界面.md) | 主题图标、CSS 片段、停靠栏/状态栏/顶栏整理、新标签页、消息中心、浮层 |
| [11 AI 与媒体高级功能](docs/usage/11-AI与媒体高级功能.md) | 模型管理、AI 对话、RAG、识图/OCR、语音朗读/转写、工作流、MCP、技能 |
| [12 工具、诊断与维护](docs/usage/12-工具诊断与维护.md) | SQL、运行诊断、Shell 命令、插件管理、高级 URI、维护中心、浏览器、音乐库、分享收件箱 |
| [13 快捷键与设置索引](docs/usage/13-快捷键与设置索引.md) | 快捷键速查、设置分类索引、数据文件位置、常见问题排查 |

## ⚠️ 谨慎使用

本插件直接读写磁盘上的真实文件，日常重度使用前请先了解这些行为：

- **删除统一走回收站（没有直接删除）**：「插件回收站」按原路径镜像存放在工作空间 `.siyuan/virtual-tree-trash/`，设置 → 回收站里可一键恢复到原位；「系统回收站」到系统里恢复。回收站内「彻底删除/清空」才不可恢复；百度网盘文件走网盘删除（由网盘回收站兜底）。
- **保存即覆盖，网盘尤甚**：所有保存都直接覆盖磁盘/云端原文件。编辑百度网盘文件后保存会**覆盖云端原文件**，普通账户没有历史版本可回滚，不确定就先下载一份副本。
- **历史版本不是备份**：每文件默认只保留最近 10 条（设置里可调，0 = 关闭），历史总占用超限还会自动丢弃最老的——它只用于抵御手滑误改，不能替代备份/同步。
- **终端、代码块运行与「打开方式」会在系统上执行真实程序**：内置终端跑 shell、正文 Python 代码块真实执行、自定义「打开方式」拉起外部应用——只运行/打开你看得懂的内容。
- **接管打开会改变思源默认行为**：文档内 `assets/`、`file://` 链接改用本插件页签打开（设置里可关），行为异常时可先关掉接管排查。
- 建议先把工作空间接入**思源同步/快照**，或把 `data/` 纳入 git，再开始重度使用。

### 百度网盘挂载

1. 文件树工具栏点击「云」图标（或设置 → 百度网盘 → 百度网盘账号…），选择接入方式：
   - **官方 API（推荐）**：到 [百度网盘开放平台](https://pan.baidu.com/union/doc) 注册开发者并创建应用，把 AppKey/SecretKey 填入插件后点「获取授权」，在百度页面输入验证码确认即可（令牌 30 天有效，自动续期）。注意：未过审应用仅能访问网盘「我的应用数据 `/apps/<应用名>/`」目录，且官方 API 无同步空间接口。
   - **网页 Cookie**：登录 pan.baidu.com 后 F12 → 应用 → Cookies 复制 `BDUSS` 与 `STOKEN`。全盘可访问，支持同步空间（默认对应云端 `/apps/sync`，可在设置中调整），但属非官方接口，请勿高频操作以免触发风控。
2. 在弹出的对话框中选择挂载目标：一键挂载「同步空间」（Cookie 模式），或逐层浏览「全部文件」后挂载任意文件夹；也可把网盘目录挂载到虚拟文档树的任意真实目录下（与本地文件并存）。
3. 挂载后即可浏览网盘目录、打开文件（Markdown/文本/图片/音视频/Office），编辑保存自动上传回网盘（覆盖原文件）；支持新建、重命名、删除。

说明：桌面端上传/下载无代理限制；移动端/浏览器端经内核代理传输（响应上限 32MB；上传需思源 3.8+ 内核，分片 ≤4MB，大文件建议桌面端）。

### OnlyOffice（可选）

插件内置的 Office 引擎只做预览与标注；需要完整编辑 docx/xlsx/pptx/pdf 时，可接入独立运行的 OnlyOffice Document Server：

1. 用 Docker 启动 Document Server（默认 8080 端口，JWT 密钥自行替换）：
   ```powershell
   docker run -i -t -d -p 8080:80 --restart=always `
     -e JWT_ENABLED=true -e JWT_SECRET=你的密钥 `
     onlyoffice/documentserver
   ```
2. 思源 → 设置 → **Office** → OnlyOffice 设置，填写：
   - Document Server 地址：`http://127.0.0.1:8080`
   - JWT 密钥：与容器 `JWT_SECRET` 一致
   - 回调主机：Docker Desktop 用 `host.docker.internal`；Linux 用宿主机局域网 IP
3. 启用后重新打开 Office 文件即可。文件保存由 Document Server 回调到插件的临时本地 HTTP 服务，再写回原路径（百度网盘/OneDrive 挂载同样支持）。
4. 只读规则：目录（每行一个）、正则白名单（命中只读）、正则黑名单（命中可编辑，优先级最高）。JWT 密钥必须与容器 `JWT_SECRET` 一致；只有容器用 `JWT_ENABLED=false` 启动时才留空，否则会提示“文档安全令牌的格式不正确”。
5. 界面选项：**拼写检查默认关闭**，避免中文文档出现满屏红色波浪线；**批注/标注默认开启**，可在编辑器内添加、查看和回复批注（只读文件仅可查看）。两项都可在 OnlyOffice 设置里单独切换，重开 Office 页签生效。

> OnlyOffice 需要桌面端 Node 环境；移动端自动回退到内置预览引擎。

## 快捷键 / Shortcuts

| 快捷键 | 功能 |
|--------|------|
| `Ctrl/Cmd + S` | 保存当前文件 |
| `Ctrl/Cmd + Shift + F` | 全局搜索 |
| `F2` | 重命名（文件树中） |

图片查看 Tab 内的快捷键：

| 快捷键 | 功能 |
|--------|------|
| `+` / `-` | 放大 / 缩小（以指针为中心） |
| `0` | 恢复 100% |
| `/` | 适应窗口 |
| `R` | 旋转 90° |
| `←` / `→` | 上一张 / 下一张（同目录） |

鼠标：滚轮缩放，双击在「100% ↔ 适应窗口」间切换，按住左键拖拽平移。

## 安装 / Install

1. 下载发布包（`.syplugin.zip` 或 `build/package.zip`）
2. 思源 → 设置 → 集市 → 下载 → 从本地安装，选择发布包或解压后的目录
3. 启用插件

## 开发 / Development

```bash
pnpm install
pnpm dev   # 监听构建，输出到思源插件目录（直接生效）
```

在思源中通过「本地插件」加载本项目目录即可调试。

```bash
pnpm build      # 生产构建，输出到 dist/（构建前自动清空，只含插件打包文件）
pnpm zip        # 将 dist/ 打包为 build/package.zip
pnpm package    # 构建 + 打包（一条命令）
```

## 说明 / Notes

- 支持桌面端与移动端；内置终端、OnlyOffice 等桌面专属能力在移动端自动降级或不可用
- 本地文件浏览范围默认限定在工作空间 `data/` 目录，其他位置通过「挂载文件夹」加入
- 思源文档/笔记本的挂载是元数据，不移动、不复制文件；编辑挂载的思源文档会写回思源
- 图片（png/jpg/gif/webp/svg/avif 等）以图片查看 Tab 打开，其余二进制文件不在编辑器中打开
- 同一文件在多 Tab 间共享同一编辑模型
- 图标主题为可选扩展，未安装时使用思源内置图标；安装后文件树、页签、新标签页图标保持一致

## 许可证 / License

本项目基于 **AGPL-3.0-only** 许可证发布（2026-11-14 起，原 MIT；因引入 AGPL 许可的参考实现而变更）。使用/修改/分发需遵循 AGPL-3.0 条款，完整文本见仓库根目录 `LICENSE`。

### AGPL 义务说明

- 本项目包含参考 **Logseq**（AGPL-3.0）与 **SilverBullet**（AGPL-3.0）源码后重写的**行为级**实现；派生文件在文件头标注来源与许可，评估结论与移植清单见 `docs/logseq-editor-port.md`。
- 若你修改本插件并对外分发（包括打包成插件市场中的发布物），须继续以 **AGPL-3.0-only** 授权，并提供该修改版的**完整对应源码**（含构建脚本与依赖说明），同时保留版权声明、注明修改。
- 依据 AGPL-3.0 **第 13 节**：若把修改版部署为网络服务供用户远程交互，同样须向这些用户提供该修改版完整源码的获取途径；仅内部自用不触发该义务。
- 本项目不提供双重授权或商业例外许可；第三方素材/依赖各自的许可证见其原始仓库。
