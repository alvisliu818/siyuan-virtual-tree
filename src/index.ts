import {Dialog, Menu, Plugin, confirm, fetchSyncPost, showMessage} from "siyuan";
import BrowserFeaturePlugin from "./browser-suite";
import {DOCK_BOOKMARKS, DOCK_DOWNLOADS, DOCK_HISTORY} from "./browser-suite/constants";
import {SettingsDialog as BrowserSettingsDialog} from "./browser-suite/settings/SettingsDialog";
import {
    WORKSPACE_ROOT,
    DEFAULT_TERMINAL_SERVER_URL,
    TAB_TYPE,
    DOCK_TYPE,
    MARKDOWN_TAB_TYPE,
    RECENT_DOCK_TYPE,
    TAG_DOCK_TYPE,
    MOUNT_TREE_DOCK_TYPE,
    TERMINAL_DOCK_TYPE,
    BACKLINK_DOCK_TYPE,
    DOC_PROPERTIES_DOCK_TYPE,
    OD_SYNC_DOCK_TYPE,
    LAN_SYNC_DOCK_TYPE,
    LAN_TRANSFER_DOCK_TYPE,
    LAN_DEVICES_DOCK_TYPE,
    JOURNALS_DOCK_TYPE,
    SHARE_INBOX_DOCK_TYPE,
    DASH_CARD_DOCK_TYPE,
} from "./constants";
import {EditorConfig, DEFAULT_CONFIG} from "./types";
import {parseVideoEmbedLine, rewriteVideoEmbedWidth, videoEmbedMarkdown} from "./utils/media-video-embed";
import {mystRawFileTargets, resolveMystRawFile} from "./editor/myst";
import {chineseWordAtWithOptions, configureChineseWordSegmentation, parseChineseDictWords} from "./editor/cm6-chinese-word";
import {buildConflictMergeModel, conflictMergeStats, defaultConflictMergeChoices, isConflictMergeTextPath, mergeConflictModel, parseConflictCopyEntry} from "./utils/sync-conflict-merge";
import {openSyncConflictMergeDialog} from "./components/sync-conflict-merge-dialog";
import {SYNC_SCOPE_ITEMS, type SyncContentProfile, type SyncScope} from "./utils/sync-scope";
import {parseConflictBlocks, resolveBlockText, resolveConflictsInText, resolveConflictBlocksByChoices, conflictChoiceLabel, countConflicts, applyGitConflictStyle, GIT_CONFLICT_DEFAULT_COLORS} from "./utils/git-conflict";
import {
    applyCanvasLayoutDrafts,
    buildDeterministicCanvasReorganizationPlan,
    defaultCanvasDocumentName,
    detectCanvasDocumentMode,
    extractCanvasWikiRefs,
    isCanvasKnowledgeMapInstruction,
    isCanvasReorganizeInstruction,
    layoutCanvasKnowledgeMap,
    mergeCanvasReorganizationPlans,
    normalizeCanvasDocumentMarkdown,
    parseCanvasInstructionResponse,
    parseCanvasKnowledgeMapResponse,
} from "./utils/canvas-ai";
import {openAiAgentSkillsDialog} from "./components/ai-agent-skills-dialog";
import {aiSelectItems} from "./components/ai-ui";
import {
    EXTERNAL_SKILL_HOST_PLUGIN_ID,
    EXTERNAL_SKILL_HOST_VERSION,
    compareSkillVersions,
    currentAgentSkillsVersion,
    fetchExternalSkillCatalog,
    getSafeSkillTargetPath,
    importExternalSkills,
    installExternalSkillFiles,
    listAgentSkills,
    listInstalledExternalSkills,
    readAgentSkillFile,
} from "./utils/ai-agent-skills";
import {
    createSyncProfile,
    fillSyncProfileSelect,
    loadSyncProfiles,
    persistSyncProfiles,
    promptSyncProfileName,
    syncProfileSummary,
} from "./components/sync-scope-profile";
import {setupMonaco, applyTheme, getCurrentMode, disposeMonaco} from "./editor/monaco";
import {disposeAllGlobal, onDispose} from "./utils/disposal";
import {disposeAll, discardModelChanges, getOriginalEolForTest, getSessionBaselineForTest} from "./editor/model-manager";
import {
    configurePendingSaveQueue,
    disposePendingSaveQueue,
    flushAllPendingSaves,
    getPendingSaveQueueSnapshot,
    resetPendingSaveQueueForTest,
} from "./editor/pending-save-queue";
import {notifyCm6RenderConfigChanged} from "./editor/cm6-render";
import {createEditorTabConfig, openFileTab} from "./tabs/editor-tab";
import {createImageTabConfig, openImageTab, getActiveImagePath} from "./tabs/image-tab";
import {createOfficeTabConfig, openOfficeTab} from "./tabs/office-tab";
import {createDocxPreviewTabConfig, openDocxPreviewTab} from "./tabs/docx-preview-tab";
import {
    createMarkdownTabConfig,
    openMarkdownTab,
    insertMarkdownIntoVisibleTab,
    insertMarkdownIntoLastActiveOrVisibleTab,
    replaceRecordingPlaceholdersInMarkdown,
    focusLastActiveMarkdownTab,
    saveMarkdownTabInstance,
    getVisibleMarkdownContent,
    getVisibleMarkdownSelection,
    MarkdownMode,
    MarkdownTabInstance,
} from "./tabs/markdown-tab";
import {
    runHoverEditorCommand,
    normalizeHoverEditorSettings,
    readHoverEditorSettings,
    resolveHoverCssDimension,
    DEFAULT_HOVER_EDITOR_SETTINGS,
} from "./editor/cm6-hover-editor";
import {
    buildSyncEmbedSnippet,
    requestSyncEmbedsRefresh,
    findSectionHeadingViolation,
    toggleHeadingLines,
    toggleMarkdownWrap,
    insertWikilinkAtSelection,
    parseLazyLoadThreshold,
} from "./editor/cm6-sync-embeds";
import {applyScrollingPreferences} from "./utils/scrolling-prefs";
import {scrollActiveViewTo} from "./editor/cm6-scrolling";
import {syncCm6StyleVars, getActiveCm6View} from "./editor/cm6-markdown";
import {
    foldAnywhereAllMarkerRegions,
    foldAnywhereLineRegions,
    foldAnywhereAtCursor,
    unfoldAnywhereAtCursor,
    foldAnywhereSelection,
    insertFoldAnywhereMarker,
    removeFoldAnywhereMarkers,
    getMarkerRanges,
    normalizeFoldEntries,
    type FoldStateEntry,
} from "./editor/cm6-fold";
import {isTextToolDialog, openTextToolDialog, runTextToolOnView, type EditorTextToolId} from "./editor/cm6-text-tools";
import {runEditingToolbarAction, runEditingToolbarAiAction, setEditingToolbarPosition, toggleEditingToolbarVisibility, triggerAiCompletion, type EditorToolbarActionId} from "./editor/cm6-format-toolbar";
import {setGitLineAuthoringEnabled, toggleGitLineAuthoring} from "./editor/cm6-git-blame";
import {
    setGitSignsEnabled,
    toggleGitSigns,
    gitSignsNextHunk,
    gitSignsPrevHunk,
    gitSignsStageAtCursor,
    gitSignsResetAtCursor,
    gitSignsPreviewAtCursor,
} from "./editor/cm6-git-signs";
import {
    startGitAutoSync,
    stopGitAutoSync,
    runGitAutoBackup,
    toggleGitAutoPaused,
} from "./api/git-auto";
import {
    openGitCommitMessageDialog,
    gitActionOpenPanel,
    gitActionOpenHistory,
    gitActionOpenDiff,
    gitActionOpenGithub,
    gitActionPull,
    gitActionFetch,
    gitActionPush,
    gitActionStageCurrentFile,
    gitActionUnstageCurrentFile,
    gitActionSetUpstream,
    gitActionCommitAll,
    gitActionCommitStaged,
    gitActionBackupAndClose,
    gitActionListChangedFiles,
} from "./api/git-actions";
import {
    gitLocalCheckout,
    gitLocalCommitAll,
    gitLocalGithubFileUrl,
    gitLocalPushSubmodules,
    gitLocalStatus,
    gitLocalSubmodules,
    gitLocalUpdateSubmodules,
    gitLocalVaultPathspec,
    setGitExecutableOverride,
} from "./api/git-local";
import {openGitPanel} from "./utils/git-panel";
import {createMediaTabConfig, getActiveMediaPath, openMediaTab, runActiveMediaAction, getActiveMediaState} from "./tabs/media-tab";
import {createPdfTabConfig, openPdfTab, getActivePdfTab, pdfPageLinkMarkdown} from "./tabs/pdf-tab";
import {createNotebookTabConfig} from "./tabs/notebook-tab";
import {createExcalidrawTabConfig, createNewExcalidraw} from "./tabs/excalidraw-tab";
import {createCanvasTabConfig, createNewCanvas, runActiveCanvasCommand} from "./tabs/canvas-tab";
import {createDiffTabConfig} from "./tabs/diff-tab";
import {createMessagesTabConfig, openMessagesTab} from "./tabs/messages-tab";
import {createLanDetailLogTabConfig, openLanDetailLogTab, repairOrphanLanLogTabs} from "./tabs/lan-detail-log-tab";
import {cleanupSystemShareStaging} from "./utils/system-share";
import {createStartTabConfig, openStartTab, installNewTabHijack, updateStartTabTitles} from "./tabs/start-tab";
import {openDashboardCardQuickDialog, openDashboardCardFloating, listDashboardCardDefs, switchDashboardIndex, switchDashboardRelative} from "./tabs/start-dashboard";
import {createJournalsTabConfig, openJournals, repairOrphanJournalsTabs} from "./tabs/journals-tab";
import {JOURNALS_CONFIG_CHANGED_EVENT} from "./journals/view";
import {
    createTerminalTabConfig,
    openTerminalTab,
    applyTerminalStatusBarVisibility,
    applyTerminalAppearance,
    applyTerminalTitleSettings,
    openTerminalFindInActive,
    openTerminalRenameInActive,
    clearActiveTerminal,
    restartActiveTerminal,
    closeActiveTerminal,
    openSaveActiveTerminalHistoryDialog,
    openSaveActiveTerminalHtmlDialog,
    getTerminalTestState,
    openFindInActiveTerminalForTest,
    stepFindInActiveTerminalForTest,
    closeFindInActiveTerminalForTest,
    saveActiveTerminalHistoryForTest,
    saveActiveTerminalHtmlForTest,
    buildActiveTerminalHtmlForTest,
    selectActiveTerminalFromPluginForTest,
    renameActiveTerminalForTest,
    terminalMarkdownLinksForTest,
    inspectActiveTerminalLinksForTest,
    activateActiveTerminalLinkForTest,
    writeActiveTerminalOutputForTest,
    scrollActiveTerminalForTest,
} from "./tabs/terminal-tab";
import {
    initTerminalProfiles,
    listTerminalProfiles,
    saveTerminalProfiles,
    loadTerminalHistoryDocument,
    flushTerminalHistoryWrites,
    resetTerminalHistoryCacheForTest,
    resetTerminalProfilesCacheForTest,
} from "./utils/terminal-profiles";
import {
    applyTerminalKeymap,
    decodeTerminalKeymapHex,
    decodeTerminalKeymapText,
    DEFAULT_TERMINAL_KEYMAPS,
    findTerminalKeymap,
    formatTerminalKeymapShortcut,
    getEffectiveTerminalKeymaps,
    sanitizeTerminalKeymaps,
    terminalKeymapMatches,
} from "./utils/terminal-keymaps";
import {openTerminalProfileDialog, openTerminalProfilePicker} from "./components/terminal-profile-dialog";
import {openTerminalKeymapDialog} from "./components/terminal-keymap-dialog";
import {createMountTreeTabConfig, openMountTreeTab} from "./tabs/mount-tree-tab";
import {initDocProperties, destroyDocProperties, notifyDocPropertiesConfigChanged, createDocPropertiesDockConfig, getCurrentDocId} from "./doc-properties";
import {registerBlockPlanner, destroyBlockPlanner} from "./block-planner";
import {createRecentDockConfig} from "./dock/recent-dock";
import {createTagDockConfig} from "./dock/tag-dock";
import {createSearchTabConfig, openSearchTab} from "./components/search-panel";
import {
    loadConfig,
    saveConfig,
    getIndexFilterText,
    isRenameDeletePathIgnored,
    getRenameDeleteScopeFilter,
    buildDrawioEmbedUrl,
    getDrawioEditButtonAction,
    getDrawioPreviewAlignment,
    getDrawioPreviewClickAction,
    getDrawioReadonlyFileView,
    shouldDrawioShowLibraries,
    shouldDrawioUseDarkTheme,
    getTimeMachineGitPath,
    getIgnoredConflicts,
    addIgnoredConflict,
    removeIgnoredConflict,
} from "./utils/config";
import {conflictInfo, scanConflicts} from "./utils/conflicts";
import {rewriteLinksInContent, collectLinkRewritesBatch} from "./utils/link-rewrite";
import {isCleanupAttachmentPath, planDeleteCleanup, planAttachmentTravel, applyAttachmentTravelMoves, cleanupEmptyFoldersForSeeds, applyDeleteCleanup} from "./utils/delete-cleanup";
import {DEFAULT_SYNC_IGNORE_PATH} from "./utils/sync-defaults";
import {showOpenDialog} from "./utils/open-dialog";
import {DEFAULT_EXTERNAL_STORAGE_ROOT} from "./utils/external-storage";
import {
    applyEditorOptions,
    applyUserSettingsToConfig,
    flushUserSettings,
    getResolved,
    getNumberSetting,
    initUserSettings,
    registerSettingsChangedHandler,
    registerSettingsJsonSchema,
    syncUserSettingsFromConfig,
} from "./settings/user-settings";
import {buildEditorAllPanel, buildEditorGroupPanel, getEditorSubgroups} from "./settings/editor-settings-ui";
import {createSettingsPanel, settingsRow, SettingsPanel} from "./settings/plugin-settings-dialog";
import {createSettingsTabConfig, openSettingsTab, openSettingsWindow} from "./settings/settings-tab";
import {
    createDialogHostTabConfig,
    installDialogHostDecorator,
    promoteTopDialogToTab,
    promoteTopDialogToWindow,
    registerDialogFactory,
} from "./tabs/dialog-host-tab";
// 自定义快捷键:录入(hotkeyFromEvent)+ 规范化/显示
import {normalizeHotkeyText, formatHotkey, hotkeyFromEvent} from "./utils/hotkey";
import {querySQL, lsNotebooks, readBinaryFile, uploadAsset, readDir, readTextFile, writeFile, writeBinaryFile, createDocWithMd, mkdir} from "./api/file";
import {basename, normalizePath, isSyFilePath} from "./utils/path";
import {isMobileFrontend} from "./utils/platform";
import {disposeScreenAwake, getScreenAwakeMode, initScreenAwake, setManualScreenAwake} from "./utils/screen-awake";
import {isDetachedSiYuanWindow} from "./utils/window-role";
import {openCreateSiyuanDocDialog, fileBaseName} from "./components/siyuan-new-doc";
import {loadAllExtensions} from "./extensions/extension-manager";
import {loadBuiltinGrammars} from "./extensions/grammar-loader";
import {loadTagData} from "./tags/tag-store";
import {openTagManagerDialog} from "./tags/tag-ui";
import {loadOpenWithData} from "./open-with/open-with-store";
import {openOpenWithManagerDialog} from "./open-with/open-with-ui";
import {registerDocOpenTakeover} from "./open-takeover/doc-open-takeover";
import {
    initFileVersions,
    setVersionKeepCount,
    setVersionAllowedExtensions,
    setVersionSnapshotOnClose,
    setVersionAutoSaveMinutes,
    setVersionMaxAutoVersions,
    setVersionOnWriteEnabled,
    setVersionMaxOnWriteVersions,
    getVersions as getFileVersionList,
    getEffectiveVersionSettings,
    getVersionPerFileSettings,
    setVersionPerFileSettings,
    clearVersionPerFileSettings,
    getAllVersionPerFileSettings,
    getVersionedPaths,
    recordVersion,
    renameVersionTracking,
    deleteVersionTracking,
    type FileVersionPerFileSettings,
} from "./version-control/file-versions";
import {configureVersionAutoSave, stopVersionAutoSave, runVersionAutoSaveTick} from "./version-control/version-autosave";
import {flushVersionOnWriteQueue, resetVersionOnWriteStateForTest} from "./version-control/version-on-write";
import {saveActiveVersionNow, saveActiveVersionWithLabel, restoreLastPreRestoreVersion, findActiveEditorPath} from "./version-control/version-actions";
import {openLocalVersionHistoryPanel} from "./version-control/version-ui";
import {
    cloudProviderOf,
    openCloudHistoryDialog,
    openOneDriveHistoryBrowser,
    type CloudHistoryDeps,
} from "./components/od-version-dialog";
import {normalizeBaiduRevisions} from "./api/baidu-pan";
import {setTrashMode, configureTrashStorage, deleteToTrash} from "./utils/trash";
import {configureLocalStateStorage} from "./utils/local-state";
import {openTrashDialog} from "./components/trash-dialog";
import {openDockOrganizerDialog} from "./components/dock-organizer-dialog";
import {disposeDockOrganizer, initDockOrganizer, isDockBarVisible, setDockBarVisible, toggleDockBarVisible} from "./utils/dock-organizer";
import {openTopbarOrganizerDialog} from "./components/topbar-organizer-dialog";
import {openQuickSwitcherDialog} from "./components/quick-switcher-dialog";
import {disposeTopbarOrganizer, initTopbarOrganizer} from "./utils/topbar-organizer";
import {openStatusOrganizerDialog} from "./components/status-organizer-dialog";
import {disposeStatusOrganizer, initStatusOrganizer, listStatusItems, getStatusBarLayout, setStatusBarLayout} from "./utils/status-organizer";
import {buildRibbonDiagnostics, copyRibbonDiagnostics} from "./utils/ribbon-diagnostics";
import {
    clearMessages as clearMessageCenter,
    disposeMessageCenter,
    getMessageSettings,
    getMessages as getMessageCenterEntries,
    initMessageCenter,
    setMessageDefaultRead,
    setMessageMaxEntries,
    setMessageRecord,
    subscribeMessageCenter,
    unreadMessageCount,
} from "./utils/message-center";
import {loadRecents, addRecent, addRecentDoc, flushRecents, reloadRecentsIfChanged} from "./recent-files";
import {loadStartPage, itemFromPath, itemFromDoc, toggleInGroup, START_PAGE_CHANGED_EVENT} from "./start-page";
import {isVirtualPath, virtualId, initMountStore, getMountList, dropSyDocMounts} from "./utils/virtual-tree";
import {initBaiduPanStore} from "./api/baidu-pan";
import {openBaiduPanDialog} from "./components/baidu-pan-dialog";
import {startLanSyncServer, stopLanSyncServer, isLanSyncServerRunning, executeAgentOp, agentOwnRoots, parseLanSyncTasks, saveLanSyncTasks, formatLanSyncReport, loadLanHeldDeletions, relPathAllowed, lanUpdatePluginFromPeer, fetchLanPluginPackage, installLanPluginPackage, getLanSyncConcurrencyDebug, resetAllLanSyncBaselines, clearAllLanSyncVersions, resolveLanSyncRateLimit, resolveLanScanProgressIntervalMs, shouldLimitLanSyncPeer, getLanIncomingRequestBudgetDebug, resetLanIncomingRequestBudgetDebug, resolveLanSyncMaxConcurrentIncomingMb, normalizeLanSyncListenHost, normalizeLanMinHomeDiskFree, getLanMinHomeDiskFreeStatus, lanSyncServerListenHost, checkLanHomeDiskFree, assertLanRemoteAllowed, normalizeLanVersionEnv, parseLanVersionEnv, normalizeLanCopyRangeMethod, copyLanNativeFile, runExternalLanVersionCommand, lanSyncFoldPath, isLanSyncInternalRel, findLanCaseConflicts, normalizeLanPullMaxPendingKiB, normalizeLanMaxConcurrentWrites, createLanPullPendingBudget, pruneVersionList, lanSyncReferenceEnhancements0504ForTest, lanSyncReferenceEnhancements0505ForTest, lanSyncReferenceEnhancements0507ForTest, lanSyncReferenceEnhancements0508ForTest, emptyLanSyncReport, recordLanSyncFailedItems, listLanFailedItems, clearLanFailedItems, clearAllLanFailedItems, getLanFailedItemsFromReport, classifyLanSyncFailureReason, setAllLanSyncTasksPaused, type SyncPlanChoice} from "./api/lan-sync";
import {getActiveLanCollabStatuses, flushLanCollabClientState, stopAllLanCollabSessions, syncLanCollabNow} from "./api/lan-sync-collab";
import {startLanDiscovery, stopLanDiscovery, restartLanDiscovery, buildLanConnectionString, lanLocalIPv4, getLanDiscoveryDebug, normalizeLanDiscoveryPort, normalizeLanDiscoveryIntervalSec, normalizeLanDiscoveryMulticastAddr, resolveLanDiscoverySettings, resolveLanDiscoveryPeerAddress, formatLanHostForUrl, listLanPeers, normalizeLanAlwaysLocalNets, normalizeLanAllowedRemoteNets, isLanIpInNets, isLanOrLocalHost} from "./api/lan-sync-discovery";
import {startLanSyncAutoSync, stopLanSyncAutoSync, startLanSyncLiveSync, runLanSync, previewLanSync, getLanSyncLiveStatus, getLanSyncAutoDebug, refreshLanSyncTaskAddresses, applyLanDaemonLowPriority, evaluateLanRunConditions, normalizeLanGlobalRunConditions, evaluateLanGlobalRunConditions, parseLanKnownWifiSsids, mergeLanKnownWifiSsids, serializeLanKnownWifiSsids, probeLanWifiSsid, setLanWifiSsidRecorder, isLanWifiWhitelistEnabled, parseLanWifiWhitelist, formatLanGlobalRunConditions} from "./api/lan-sync-runtime";
import {getLanSyncAutoConnectDebug, isLanSyncAutoConnectEnabled, setLanSyncAutoConnectNetworkForTest, startLanSyncAutoConnect, stopLanSyncAutoConnect, triggerLanSyncAutoConnectNow} from "./api/lan-sync-autoconnect";
import {
    buildSubnetProbeAddresses,
    createNativeHttpGet,
    discoverNativeLocalSubnets,
    nativeScanLanSyncServer,
    parseNativeErrorSource,
    scanLanSyncServer,
    scanNativeSubnetForServers,
    subnetOf,
    type NativeHttpGet,
} from "./utils/lan-auto-switch";
import {configureLanSyncAudit, listLanSyncEvents, configureLanSyncVerboseLog, resetLanSyncVerboseLog, recordLanVerbose, listLanVerboseLogs, formatLanVerboseLogs, isLanSyncVerboseLogEnabled, normalizeLanDebugFacilitiesText} from "./api/lan-sync-events";
import {getNativeRequire} from "./utils/native-require";
import {buildLanSyncDiagnosticsReport, buildLanSyncSupportBundle, serializeLanSyncConfigBackup, applyLanSyncConfigBackup, encryptLanSyncConfigBackup, decryptLanSyncConfigBackup, isLanSyncEncryptedBackup, normalizeLanSyncBackupDirInput, resolveLanSyncBackupDir, writeLanSyncBackupFileToDir, readLatestLanSyncBackupFromDir} from "./api/lan-sync-diagnostics";
import {downloadLanSyncConfigBackup, downloadLanSyncConfigBackupWithPassword, downloadLanSyncSupportBundle, openLanSyncDialog, openLanSyncImportDialog} from "./components/lan-sync-dialog";
import {openLanSyncRootsDialog} from "./components/lan-sync-roots-dialog";
import {openLanSyncHistoryDialog} from "./components/lan-sync-history-dialog";
import {openLanUnsyncedDialog} from "./components/lan-sync-unsynced-dialog";
import {openLanIgnoredDeletesDialog} from "./components/lan-sync-ignored-deletes-dialog";
import {openLanLinksDialog} from "./components/lan-links-dialog";
import {
    activeLink,
    addLink,
    applyLinksToConfig,
    applyRemoteDeviceNameToLinks,
    autoLinkName,
    effectiveAgentConfig,
    localAgentLink,
    matchingLanLinksForTask,
    migrateLanLinks,
    minLanRateLimit,
    parseLanLinks,
    resolveLanLinkRateLimitForTask,
    saveLanLinks,
    serializeLanLinks,
} from "./utils/lan-links";
import {openLanSyncEventsDialog} from "./components/lan-sync-events-dialog";
import {openLanSyncDiagnosticsDialog} from "./components/lan-sync-diagnostics-dialog";
import {createLanSyncDockConfig} from "./dock/lan-sync-dock";
import {createLanTransferDockConfig, LAN_TRANSFER_ICON_SVG} from "./dock/lan-transfer-dock";
import {createLanDevicesDockConfig, LAN_DEVICES_ICON_SVG, lanDevicesSnapshot} from "./dock/lan-devices-dock";
import {openLanSendDialog} from "./components/lan-sync-send-dialog";
import {openLanTempDialog} from "./components/lan-sync-temp-dialog";
import {
    acceptLanTempTransfer,
    addLanTempFavorite,
    cancelLanTempTransfer,
    clearFinishedLanTempTransfers,
    clearLanTempFavorites,
    clearLanTempHistory,
    defaultLanTempReceiveDir,
    isLanTempFavorite,
    lanTempAutoAcceptMode,
    lanTempAutoFinishEnabled,
    lanTempConnectionString,
    lanTempCreateChecksumsEnabled,
    lanTempLocalSendCompatEnabled,
    lanTempPinRequired,
    lanTempReceivePin,
    lanTempReceiveSupported,
    lanTempSaveHistoryEnabled,
    lanTempSendPaths,
    lanTempSha256HexForTest,
    lanTempPing,
    lanTempShouldAutoAccept,
    lanTempVerifyChecksumsEnabled,
    listLanTempFavorites,
    listLanTempHistory,
    listLanTempTransfers,
    normalizeLanTempPin,
    normalizeLanTempSha256,
    parseLanTempConnectionString,
    rejectLanTempTransfer,
    removeLanTempFavorite,
    removeLanTempHistoryEntry,
    resetLanTempPinFailures,
    updateLanTempPendingSelection,
    resolveLanTempReceiveDir,
    verifyLanTempPin,
} from "./api/lan-sync-temp";
import {importDocLinkPlacements, startDocLinkPlacementWatcher} from "./api/doc-link-placements";
import {markDaemonUiCommandsLayoutReady, startDaemonUiCommandWatcher} from "./utils/daemon-ui-commands";
import {checkAllDocLinkFiles, installDocLinkAttrHint} from "./components/doc-link-attr-hint";
import {openDocLinkPanel} from "./components/doc-link-panel";
import {initLanSyncAgentRuntime, startLanSyncAgent, stopLanSyncAgent, lanSyncAgentStatus, parseAgentConfig, serializeAgentConfig, refreshLanSyncAgentRegistration, normalizeLanSyncReconnectIntervalSec} from "./api/lan-sync-agent";
import {runOdSyncTask, parseOdSyncTasks, saveOdSyncTasks, startOdAutoSync, stopOdAutoSync, getOdSyncState} from "./api/onedrive-sync";
import {flushOdVersions, listOdVersions, removeOdVersion} from "./api/od-versions";
import {clearLanTombstones, listLanTombstones} from "./api/lan-sync-tombstones";
import {lanEncryptionSupported} from "./api/lan-sync-crypto";
import {openOdSyncDialog} from "./components/od-sync-dialog";
import {openOdRecoveryDialog} from "./components/od-recovery-dialog";
import {openLanPairingDialog} from "./components/lan-sync-pairing-dialog";
import {initOdMobileStatus, disposeOdMobileStatus} from "./components/od-mobile-status";
import {initLanSyncStatus, disposeLanSyncStatus} from "./components/lan-sync-status";
import {
    initSaveStatus,
    disposeSaveStatus,
    applySaveStatusSettings,
    getSaveStatusSnapshot,
    openUnsavedListDialog,
    saveDirtyPath,
    discardDirtyPath,
} from "./components/save-status";
import {openWebdavSyncDialog} from "./components/webdav-sync-dialog";
import {startWebdavAutoSync, stopWebdavAutoSync} from "./api/webdav-sync";
import {openS3SyncDialog} from "./components/s3-sync-dialog";
import {startS3AutoSync, stopS3AutoSync} from "./api/s3-sync";
import {openDropboxSyncDialog} from "./components/dropbox-sync-dialog";
import {startDropboxAutoSync, stopDropboxAutoSync} from "./api/dropbox-sync";
import {openGdriveSyncDialog} from "./components/gdrive-sync-dialog";
import {startGdriveAutoSync, stopGdriveAutoSync} from "./api/gdrive-sync";
import {openLivesyncDialog} from "./components/livesync-dialog";
import {
    buildLivesyncChangesFeedPath,
    buildLivesyncSetupUri,
    clearLivesyncState,
    disposeLivesyncRuntime,
    getLivesyncDiagnostics,
    getLivesyncRuntimeStatus,
    importLivesyncSetupUri,
    initLivesyncRuntime,
    listLivesyncConflicts,
    listLivesyncHistory,
    loadLivesyncConfig,
    maskLivesyncSettings,
    normalizeLivesyncChangesFeedMode,
    normalizeLivesyncCustomHeaders,
    parseLivesyncChangesFeed,
    parseLivesyncCustomHeaders,
    resolveLivesyncConflict,
    restartLivesyncRuntime,
    restoreLivesyncHistory,
    runLivesyncSync,
    saveLivesyncConfig,
    setLivesyncSuspended,
    testLivesyncConnection,
} from "./api/livesync";
import {openRawMarkdownWindow, listRawMarkdownWindows, closeRawMarkdownWindows} from "./utils/raw-markdown-window";
import {openOneDriveDialog} from "./components/onedrive-dialog";
import {initOneDriveStore, isOneDriveConfigured, odAuthNeedsReauth} from "./api/onedrive";
import {initOutlookMailStore} from "./api/outlook-mail";
import {initImapMailStore} from "./api/imap-mail";
import {openImapMailDialog} from "./components/imap-mail-dialog";
import {openOutlookMailDialog} from "./components/outlook-mail-dialog";
import {initGitRepoStore} from "./api/git-repo";
import {initLibraryStore} from "./api/library";
import {openGitRepoDialog} from "./components/git-repo-dialog";
import {createOnlyOfficeSettingsForm, openOnlyOfficeSettingsDialog} from "./components/onlyoffice-dialog";
import {initOnlyOfficeSettings} from "./office/onlyoffice/settings";
import {createOfficeDocument, listOfficeFilesForDebug, openCreateOfficeDocumentDialog, runOnlyOfficeListOfficeFilesDebug} from "./office/onlyoffice/create-document";
import {initCssSnippets, openCssSnippetsDialog, openCssSnippetSwitcher, createCssSnippet, deleteActiveCssSnippet, toggleActiveCssSnippet, getActiveCssSnippet} from "./extensions/css-snippets";
import {getLastCssEditorApi} from "./utils/css-editor";
import {initTemplates, openTemplatesDialog, renderTemplateForQuickAdd, replaceTemplatesInActiveFile, jumpToNextCursorLocation, createNoteFromTemplateInteractive, applyTemplateToActiveFileInteractive, applyTemplateToActiveFile} from "./extensions/templates";
import {initSpacedRepetition, openNextNoteReview, openSpacedRepetitionDialog} from "./extensions/spaced-repetition";
import {initScrollPositions, disposeScrollPositions} from "./extensions/scroll-positions";
import {
    initStyleSettings,
    getCssStyleSettingSections,
    getCssStyleSettingMeta,
    getCssStyleSettingValue,
    setCssStyleSettingValue,
    resetCssStyleSettingValue,
    resetCssStyleSettingSection,
    refreshCssStyleSettings,
    exportCssStyleSettings,
    importCssStyleSettings,
} from "./utils/style-settings";
import {buildStyleSettingCss, generateColorVariables, parseStyleColor} from "./utils/style-settings-scan";
import {initShellCommands, disposeShellCommands, getLastShellCommandId, getShellCommand, runShellCommandInteractive} from "./utils/shell-commands";
import {openShellCommandsDialog} from "./components/shell-commands-dialog";
import {openFileDiffDialog} from "./diff/diff-dialog";
import {openFileCompareDialog, openDuplicateFilesDialog, readFileCompareWindowOptions} from "./components/file-compare-dialog";
import {registerScriptMenu} from "./utils/script-menu";
import {
    openAdvancedUriDialog,
    installAdvancedUriLinkHandler,
    runAdvancedUri,
    awaitSiyuanSyncCompletionForTest,
    autoConfirmDialogForTest,
    runAdvancedUriCopyCommand,
    copyAdvancedUriForFile,
    loadAdvancedUriSettings,
    saveAdvancedUriSettings,
    generateAdvancedUri,
    expandAdvancedUriLinkFormat,
    getCanvasUriContext,
    advancedUriSettingsToText,
    parseAdvancedUriLinkFormatsText,
    readAdvancedFileMeta,
    DEFAULT_ADVANCED_URI_SETTINGS,
    type AdvancedUriSettings,
    type AdvancedUriParams,
    type CopyAdvancedUriOptions,
} from "./utils/advanced-uri";
import {openObsidianCommunityDialog} from "./components/obsidian-community-dialog";
import {openPluginManagerDialog, togglePluginManagerShowDescriptions} from "./components/plugin-manager-dialog";
import {openReferenceResourcesDialog} from "./components/reference-resources-dialog";
import {
    createAttachmentSidecar,
    initAttachmentSidecar,
    getAttachmentSidecarSettings as getAttachmentSidecarSettingsData,
    saveAttachmentSidecarSettings as saveAttachmentSidecarSettingsData,
    getAttachmentSidecarPath as getAttachmentSidecarPathData,
    listAttachmentPaths,
    backfillAttachmentSidecars as backfillAttachmentSidecarsData,
    createSidecarForActiveAttachment,
    createSidecarsForUnlinkedAttachments,
    rebuildAttachmentIndex as rebuildAttachmentIndexData,
    ensureAttachmentBaseFile as ensureAttachmentBaseFileData,
    scanAttachmentSidecarChangesNow,
    getAttachmentSidecarSyncStatus,
    suppressAttachmentSidecarAuto,
    stopAttachmentSidecarAutoSync,
} from "./extensions/attachment-sidecar";
import {findEmptyDirs} from "./utils/maintenance";
import {
    initDiagnostics,
    openDiagnosticsDialog,
    copyRuntimeSummary,
    initRuntimeStatus,
    disposeRuntimeStatus,
    exportAllModuleData as exportAllPluginModuleData,
    generateModuleHealthReport as generatePluginHealthReport,
    importPluginDataBackup as importPluginBackup,
    exportPluginDataFile as exportOneDataFile,
    importPluginDataFile as importOneDataFile,
    resetPluginDataFile as resetOneDataFile,
} from "./extensions/diagnostics";
import {readPluginDataInventory} from "./utils/data-governance";
import {indexCurrentEditorFile} from "./utils/index-manager";
import {openVaultSnapshotDialog} from "./components/vault-snapshot-dialog";
import {createSnapshotIfChanged, listSnapshots, planAutoSnapshot} from "./utils/vault-snapshot";
import {openCommandPalette} from "./components/command-palette";
import {openCustomMenuEditor} from "./components/custom-menu-dialog";
import {openMacroManagerDialog} from "./components/macro-manager-dialog";
import {openDailyLogDialog} from "./components/daily-log-dialog";
import {listPluginCommands, runPluginCommand, setCommandHost} from "./utils/command-registry";
import {installCommandHotkeys, sanitizeMacroSteps, uninstallCommandHotkeys} from "./utils/command-hotkeys";
import {runStartupMacros, syncMacroCommands} from "./utils/commander-macros";
import {openSqlConsoleDialog} from "./components/sql-console-dialog";
import {
    buildSqlAiInstructionBlock,
    loadSqlConsoleConfig,
    loadSqlDictionaryFile,
    runExternalSqlOnConfig,
    runKernelSql,
    validateReadOnlySql,
    writeSqlAiInstructions as writeSqlAiInstructionsFile,
    type SqlResultSet,
} from "./utils/sql-console";
import {openDevicePushDialog} from "./components/device-push-dialog";
import {openUnlinkedFilesDialog} from "./components/unlinked-files-dialog";
import {openMdHeadingCrumbSettingsDialog, getMdHeadingCrumbSettings, saveMdHeadingCrumbSettings} from "./components/md-heading-crumbs";
import {scanOrphanFiles, type OrphanSettings} from "./utils/unlinked-files";
import {parseStyleSettingsCss} from "./utils/style-settings-scan";
import {openUnusedAttachmentsDialog} from "./components/unused-attachments-dialog";
import {openSafeRenameDialog} from "./components/safe-rename-dialog";
import {openEmptyDirsDialog} from "./components/empty-dirs-dialog";
import {openVaultLintDialog} from "./components/vault-lint-dialog";
import {openTriageDialog} from "./components/triage-dialog";
import {openLinkConvertDialog, openLinksBulkHistoryDialog, undoLastLinkBulkOperation} from "./components/link-convert-dialog";
import {findLegacyDrawioSvgFiles, migrateLegacyDrawioSvgFile, openDrawioDialog, openDrawioFilePreview, openLegacyDrawioMigrationDialog, applyDrawioPreviewAlignment} from "./components/drawio-dialog";
import {EMPTY_DRAWIO_XML, buildDrawioSvgFile, buildDrawioPngFile, exportDrawioPng, exportDrawioSvg} from "./utils/drawio";
import {convertDrawioEmbedToCodeBlock, createAndInsertDrawioDiagram, editDrawioInCurrentImage, extractDrawioBlockToFile} from "./utils/drawio-actions";
import {drawioExtensionForFormat, ensureDrawioFileName, resolveNewDrawioFolder} from "./utils/drawio-convert";
import {
    configureAttachmentOriginalNameStore,
    lookupOriginalAttachmentName,
    recordAttachmentOriginalName,
    rememberAttachmentOriginalName,
    forgetAttachmentOriginalName,
    getAttachmentOriginalNameRecords,
    pruneAttachmentOriginalNames,
    clearAttachmentOriginalNames,
    flushAttachmentOriginalNames,
    reloadAttachmentOriginalNamesForTest,
    waitAttachmentOriginalNamesLoaded,
} from "./utils/attachment-original-names";
import {openWebBrowserDialog} from "./components/web-browser-dialog";
import {openMediaRecorderDialog, openQuickNoteDialog} from "./components/media-recorder-dialog";
import {openAudioTranscribeDialog} from "./components/audio-transcribe-dialog";
import {openLiveTranscribeDialog} from "./components/live-transcribe-dialog";
import {
    buildLocalWhisperArgs,
    DEFAULT_LOCAL_WHISPER_TIMEOUT_MINUTES,
    LOCAL_WHISPER_MAX_BUFFER_BYTES,
    mapWhisperCppJson,
    normalizeLocalWhisperTimeoutMinutes,
    parseLocalWhisperExtraArgs,
} from "./utils/audio-local-whisper";
import {
    buildLiveMultipartBody,
    formatLiveLine,
    formatMarkerTag,
    isLikelyHallucination,
    LiveTranscribeController,
    longestCommonPrefix,
    PauseSegmenter,
    resolveWhisperServerPath,
} from "./utils/audio-live-transcribe";
import {openAudioTranscribeQueueDialog} from "./components/audio-transcribe-queue-dialog";
import {
    audioCliBool,
    audioCliHelp,
    audioCliNumber,
    formatAudioCliInfo,
    parseAudioCliArgs,
    parseSpeakerMapSpec,
    type AudioCliResult,
} from "./utils/audio-cli";
import {
    buildPcmWavBlob,
    normalizePcmCaptureMeta,
    normalizeRecorderWavFormat,
    PCM_WORKLET_BUFFER_FRAMES,
    PCM_WORKLET_PROCESSOR_NAME,
    PcmCaptureRecorder,
    pcmWavHeaderFor,
    type PcmWavMeta,
} from "./utils/audio-pcm-capture";
import {
    captureWindowByName,
    LIVE_SCREENSHOT_HEIGHT,
    LIVE_SCREENSHOT_WIDTH,
    liveScreenshotFileName,
    normalizeCapturableWindows,
} from "./utils/live-window-capture";
import {
    appendRecoveryChunk,
    createRecoverySession,
    deleteRecoverySession,
    findLatestRecoverableSession,
} from "./utils/media-recording-recovery";
import {
    downsamplePeaks,
    extractWaveformPeaks,
    WaveformPeakCache,
    WAVEFORM_BUCKETS,
    WAVEFORM_DECODE_SAMPLE_RATE,
    waveformContentKey,
} from "./utils/audio-waveform";
import {
    AUDIO_TRANSCRIBE_QUEUE_KEY,
    AUDIO_TRANSCRIBE_QUEUE_VERSION,
    AudioTranscriptionQueue,
    AudioTranscriptionQueueRunner,
    collectAudioFilePaths,
} from "./utils/audio-transcribe-queue";
import {
    formatRetryFailedPartsMessage,
    partitionFailedParts,
    retryFailedAudioParts as runRetryFailedAudioParts,
    spliceTranscriptSegments,
} from "./utils/audio-retry-failed-parts";
import {openAudioToolsDialog} from "./components/audio-tools-dialog";
import {openAudioFileInfoDialog, openAudioDiagnosticsDialog} from "./components/audio-info-dialogs";
import {openReleaseNotesDialog} from "./components/release-notes-dialog";
import {
    collectAllReleaseNotes,
    collectReleaseNotesSince,
    compareReleaseNoteVersions,
    currentPluginVersion,
    formatReleaseNotesPlainText,
    renderReleaseNotesHtml,
    shouldAnnounceReleaseNotes,
    sortReleaseNotes,
    RELEASE_NOTES,
    type ReleaseNote,
} from "./utils/release-notes";
import {
    buildQuickNoteRewriteInstruction,
    DEFAULT_QUICKNOTE_CONFIG,
    deleteQuickNoteProfile as deleteQuickNoteProfileImpl,
    loadQuickNoteConfig as loadQuickNoteConfigImpl,
    migrateLegacyQuickNoteRewrite as migrateLegacyQuickNoteRewriteImpl,
    normalizeQuickNoteConfig,
    resolveQuickNoteProfile as resolveQuickNoteProfileImpl,
    resolveQuickNoteProfileForRun as resolveQuickNoteProfileForRunImpl,
    saveQuickNoteConfig as saveQuickNoteConfigImpl,
    selectQuickNoteProfile as selectQuickNoteProfileImpl,
    setQuickNoteProfileSource as setQuickNoteProfileSourceImpl,
    syncQuickNoteProfileNotes as syncQuickNoteProfileNotesImpl,
    upsertQuickNoteProfile as upsertQuickNoteProfileImpl,
    type QuickNoteConfig,
} from "./utils/audio-quicknote";
import {normalizeProfileSourcePath, profileNoteBody} from "./utils/audio-profile-notes";
import {openTranscriptNoteSplitDialog, openTranscriptNoteMergeDialog} from "./components/audio-transcript-note-dialog";
import {
    applyNoteTranscriptMerge as applyNoteTranscriptMergeImpl,
    applyNoteTranscriptSplit as applyNoteTranscriptSplitImpl,
    describeNoteTranscriptEditOutcome as describeNoteTranscriptEditOutcomeImpl,
    estimateNoteSplitTimes as estimateNoteSplitTimesImpl,
    locateNoteLineSegments as locateNoteLineSegmentsImpl,
    mergeSelectionLineIndexes as mergeSelectionLineIndexesImpl,
    noteSplitTimesProblem as noteSplitTimesProblemImpl,
    parseNoteTimecode as parseNoteTimecodeImpl,
    parseNoteTranscriptLine as parseNoteTranscriptLineImpl,
    parseNoteTranscriptLines as parseNoteTranscriptLinesImpl,
    prepareNoteTranscriptMerge as prepareNoteTranscriptMergeImpl,
    prepareNoteTranscriptSplit as prepareNoteTranscriptSplitImpl,
    renderNoteTranscriptLine as renderNoteTranscriptLineImpl,
    replaceNoteLineRange as replaceNoteLineRangeImpl,
    resolveNoteAudioLinkTarget as resolveNoteAudioLinkTargetImpl,
    splitTextsAtSelection as splitTextsAtSelectionImpl,
} from "./utils/audio-transcript-note-edit";
import {
    formatAudioFileInfo as formatAudioFileInfoImpl,
    inferContainerAndCodec as inferAudioContainerAndCodecImpl,
    inspectAudioFile as inspectAudioFileImpl,
    parseWavHeaderInfo as parseWavHeaderInfoImpl,
} from "./utils/audio-file-info";
import {
    collectAudioDiagnostics as collectAudioDiagnosticsImpl,
    formatAudioDiagnostics as formatAudioDiagnosticsImpl,
    looksLikeSystemAudioLabel as looksLikeSystemAudioLabelImpl,
} from "./utils/audio-diagnostics";
import {
    openAudioRecordingPanelDialog,
    resetAudioRecordingPanelInfoCacheForTest,
} from "./components/audio-recording-panel-dialog";
import {
    audioLinkTargetsInText as recordingPanelAudioTargetsForTest,
    formatPanelDate as formatRecordingPanelDateForTest,
    recordingsInNote as recordingPanelRecordingsInNoteForTest,
    resolveAudioLinksFromText as resolveRecordingPanelAudioLinksForTest,
    summarizeRecordingPanel as summarizeRecordingPanelForTest,
} from "./utils/audio-recording-panel";
import {openMarkerSearchDialog} from "./components/marker-search-dialog";
import {openMediaShortcutDialog} from "./components/media-shortcut-dialog";
import {openMediaSwitcherDialog} from "./components/media-switcher-dialog";
import {buildPlaylistM3U8, parseMediaPlaylistBlock} from "./utils/media-playlist";
import {findMathDelimiters, convertForObsidianRender} from "./utils/latex-delimiters";
import {parseMediaSwitcherInput as parseMediaSwitcherInputForTest} from "./utils/media-switcher";
import {loadMediaPrefs, normalizeMediaPrefs, saveMediaPrefs, MEDIA_SHORTCUT_DEFS} from "./utils/media-prefs";
import {loadMarks as loadMediaMarks, updateMarks as updateMediaMarks} from "./utils/media-marks";
import {MERGED_PLUGIN_IDS, isMergedPlugin, mergedPluginIds} from "./utils/obsidian-merged-plugins";
import {
    applyTimestampOffset as applyMediaTimestampOffset,
    buildMediaTimestampLink,
    formatMediaClock,
    normalizeMediaTemplate,
    normalizeTimestampOffset,
    recordingPlaceholder,
    renderScreenshotEmbedTemplate,
    renderScreenshotTemplate,
    renderTimestampTemplate,
    replaceRecordingPlaceholders,
    resolveRecordingPlaceholderLink,
} from "./utils/media-note-templates";
import {buildScreenshotName, normalizeScreenshotFolderPath} from "./utils/media-screenshot";
import {
    loadPlaybackPosition,
    parseSidecarMarkers,
    playbackPositionToRemember,
    readSidecarMarkers,
    readSidecarPlayback,
    readSidecarRaw,
    readSidecarTranscriptSection,
    recordSidecarSpeakers,
    rememberPlaybackPosition,
    resetPlaybackMemoryForTest,
    serializeSidecarMarkers,
} from "./utils/media-sidecar";
import {parseKeyframes} from "./utils/media-keyframes";
import {insertTimestampIntoMediaQueue, extractTimestampQueue, planMediaQueueInsertion} from "./utils/media-timestamp-queue";
import {computeMediaStepTarget, cycleMediaStepMode, mediaStepLabel} from "./utils/media-player-step";
import {
    AUDIO_TRANSCRIBE_ENGINE_DEFAULTS,
    VOXTRAL_DIRECT_EXTENSIONS,
    describeQuickNoteTranscriptionSettings,
    loadAudioTranscribeSettings,
    normalizeAudioTranscribeSettings,
    prepareVoxtralUpload,
    quickNoteTranscribeSettings,
    resolveTranscriptionDictionary,
    saveAudioTranscribeSettings,
    transcribeAudioBlob,
    transcribeAudioFile as runAudioTranscribeFile,
    type AudioTranscribeSettings,
    type TranscribeFileResult,
} from "./utils/audio-transcribe";
import {
    defaultPostProcessPrompt as defaultPostProcessPromptImpl,
    deletePostProcessProfile as deletePostProcessProfileImpl,
    loadPostProcessProfileConfig as loadPostProcessProfileConfigImpl,
    normalizePostProcessProfileConfig,
    resolvePostProcessPromptForTask as resolvePostProcessPromptForTaskImpl,
    resolveSelectedPostProcessProfile as resolveSelectedPostProcessProfileImpl,
    savePostProcessProfileConfig as savePostProcessProfileConfigImpl,
    selectPostProcessProfile as selectPostProcessProfileImpl,
    setPostProcessProfileSource as setPostProcessProfileSourceImpl,
    upsertPostProcessProfile as upsertPostProcessProfileImpl,
    type AudioPostProcessProfileConfig,
} from "./utils/audio-postprocess-profiles";
import {
    advancedTwoPassWillRun,
    buildContextFromExtractionReply,
    describeDictionaryOmission,
    finalizeContextSentence,
    keepsDetectedLanguage,
    meetsLengthSafeguard,
    normalizeAdvancedMinRatio,
    parseDictionary,
    planAdvancedBias,
    planDictionaryBias,
    type GeneratedContext,
    type TranscribeEngineId,
} from "./utils/audio-transcribe-advanced";
import {
    buildCostEstimate,
    costFromTranscriptResults,
    formatCostEstimate,
    formatSessionCostSummary,
    formatUsd,
    llmCostFromTokens,
    resetSharedTranscriptionCostTracker,
    sharedTranscriptionCostTracker,
    usageFromTranscriptResult,
    type CostEstimateOptions,
    type TranscribeUsage,
} from "./utils/audio-transcribe-costs";
import {
    applyTranslationToSegments,
    buildPostProcessPrompt,
    effectivePostProcessTask,
    normalizeLlmMaxTokens,
    normalizeTranslateTargetLanguage,
    parseTranslationReply,
    planTranslationChunks,
    type PostProcessPromptOptions,
    type PostProcessSegment,
} from "./utils/audio-transcribe-postprocess";
import {
    normalizeTranscribeChunkMb,
    planTranscriptionChunks,
    secondsWithinChunkBytes,
} from "./utils/audio-transcribe-parts";
import {
    buildTranscriptNoteBlock,
    effectiveTranscriptDestination,
    formatTranscriptMarkdown,
    normalizeTranscriptDestination,
    normalizeTranscriptMarkdownOptions,
} from "./utils/audio-transcribe-note";
import {
    applyStoredSpeakerNamesToTranscript,
    audioTimecodeLineIndices,
    noteShowsAnySpeaker,
    planSpeakerRename,
    planStoredSpeakerApply,
    renameAudioTranscriptSpeakers,
    renameSpeakersInMarkdown,
    renameSpeakersInNoteLines,
    renameSpeakersInPlainText,
    renameSpeakersInSubtitles,
    renameSpeakersInTranscriptJson,
    renameSpeakersInTranscriptMarkdown,
    speakerLabelCollisions,
    speakerMerges,
    undoLastSpeakerRename,
} from "./utils/audio-speaker-rename";
import {
    addParticipantsToProfile,
    appendParticipantsToNoteContent,
    createParticipantProfile,
    loadAudioParticipantSettings,
    mergeParticipantNames,
    moveParticipantProfile,
    normalizeAudioParticipantSettings,
    normalizeParticipantNames,
    normalizeParticipantSourcePath,
    participantListEntries,
    participantNoteBody,
    participantsOfProfile,
    rememberParticipantsInProfile,
    removeAndReselectParticipantProfile,
    renameParticipantProfile,
    resolveRunParticipants,
    saveAudioParticipantSettings,
    setParticipantProfileSource,
    syncParticipantProfileNotes,
    updateParticipantProfileBody,
} from "./utils/audio-participants";
import {
    parseTranscriptDocument as parseTranscriptDocumentImpl,
    validateTranscriptSegments as validateTranscriptSegmentsImpl,
    parseEditableTime as parseTranscriptEditableTimeImpl,
    formatEditableTime as formatTranscriptEditableTimeImpl,
    cutTranscriptText as cutTranscriptTextImpl,
    estimateSegmentSplitTimes as estimateSegmentSplitTimesImpl,
    splitSegmentProblem as splitSegmentProblemImpl,
    buildSegmentSplitPieces as buildSegmentSplitPiecesImpl,
    mergeTranscriptSegments as mergeTranscriptSegmentsImpl,
    collectSpeakerSummaries as collectSpeakerSummariesImpl,
    speakerPreviewRange as speakerPreviewRangeImpl,
    validateSpeakerRename as validateSpeakerRenameImpl,
    renameSpeakersInSegments as renameSpeakersInSegmentsImpl,
    serializeTranscriptDocument as serializeTranscriptDocumentImpl,
    loadTranscriptDocument as loadTranscriptDocumentImpl,
    saveTranscriptDocument as saveTranscriptDocumentImpl,
    transcriptDocumentFromResult as transcriptDocumentFromResultImpl,
    listTranscriptCandidates as listTranscriptCandidatesImpl,
    type AudioTranscriptDocument,
    type TranscriptEditSegment,
    type TranscriptSplitTexts,
    type TranscriptSplitTimes,
    type SpeakerNameEntry,
    type TranscriptSaveOptions,
} from "./utils/audio-transcript-edit";
import {
    enqueueAutoChapterGeneration,
    generateChaptersForMedia,
    getAutoChapterQueueStatus,
    loadAudioChapterSettings,
    removeChapterProfile,
    resolveChapterGuidanceForRun,
    saveAudioChapterSettings,
    setChapterProfileSource,
    syncChapterProfileNotes,
    upsertChapterProfile,
    waitForAutoChapterQueueIdle,
    type AudioChapterSettings,
    type MediaChapterJob,
    type MediaChapterOutcome,
} from "./utils/audio-chapters";
import {
    AUDIO_ENCODE_BITRATES_KBPS,
    WAV_SAMPLE_FORMATS,
    WavSampleFormat,
    cleanupAudioFile as runAudioCleanupFile,
    convertAudioFileToFormat as runAudioConvertFormat,
    convertAudioFileToWav as runAudioConvertWav,
    createWavHeader as runCreateWavHeader,
    encodeWav as runEncodeWav,
    getAudioEncodeBitrateFloorKbps as runAudioBitrateFloor,
    getWavSampleFormatDescriptor,
    listAudioEncodingFormats as runAudioEncodeFormats,
    listWavSampleFormats,
    normalizeAudioEncodeBitrate as runAudioEncodeBitrate,
    normalizeWavSampleFormat,
    probeAudioEncodingSupport as runAudioEncodeProbe,
    takesAudioEncodeBitrate as runAudioTakesBitrate,
    mergeAudioFiles as runAudioMergeFiles,
    splitAudioFile as runAudioSplitFile,
    chapterCutsFromMarks,
    computeAudioCutRanges,
    splitAudioChannelsByCuts,
    splitAudioFileByCuts as runAudioSplitFileByCuts,
    toAudioFileNameSegment,
    clampTrackGainDb,
    trackGainFactor,
    clampTrackPan,
    panGains,
    analyzeChannelBalance,
    trackProcessingConstraints,
    type AudioCleanupOptions,
    type AudioProcessingConstraints,
    type ChannelMode,
} from "./utils/audio-tools";
import {
    applyNoiseGateToChannel as runAudioCleanupGateSamples,
    CLEANUP_SEGMENT_SECONDS,
    CLEANUP_WARMUP_SECONDS,
    cleanupAudioBufferDsp as runAudioCleanupBufferDsp,
    describeAudioCleanupResult,
    findAudioEmbeds as findAudioEmbedsInNote,
    gateShouldOpen as audioCleanupGateShouldOpen,
    hasActiveChange as audioCleanupHasActiveChange,
    MAX_AUDIO_CLEANUP_BYTES,
    MAX_AUDIO_CLEANUP_DECODED_SAMPLES,
    MAX_AUDIO_CLEANUP_SECONDS,
    MOBILE_MAX_AUDIO_CLEANUP_BYTES,
    MOBILE_MAX_AUDIO_CLEANUP_SECONDS,
    MOBILE_MAX_CLEANUP_DECODED_SAMPLES,
    normalizeAudioDspConfig as normalizeAudioCleanupConfig,
    planProcessedAudioNoteEdit,
    probeCleanupAudioMetadata,
    processAudioCleanupFile as runAudioCleanupProcessedFile,
    resolveAudioDspConfig as resolveAudioCleanupConfig,
    resolveCleanupCapabilities,
    resolveVoiceBoostStages,
    runAudioCleanupFlow as runAudioCleanupFlowTask,
    validateCleanupMetadata,
    validateCleanupSourceBytes,
    validateDecodedCleanupAudio,
    type AudioCleanupConfigInput,
    type AudioCleanupFlowOptions,
    type CleanupSegmentOptions,
    type ProcessedAudioNoteEditOptions,
} from "./utils/audio-cleanup";
import {
    findAudioReferences,
    planAudioLinkRewrite,
    updateAudioLinksInVault as updateAudioLinksInVaultTask,
    finalizeAudioOutputLinks as finalizeAudioOutputLinksTask,
    normalizeAudioLinkAction,
    AUDIO_LINK_ACTION,
} from "./utils/audio-vault-links";
import {
    remapAudioTrackingPath,
    mergeAudioMarkLists,
    remapAudioMarksStore,
    remapMusicPlayerState,
    remapTranscribeQueueState,
    migrateAudioMediaPaths,
} from "./utils/audio-media-rename";
import {
    refreshAudioProfileCachesForNote,
    refreshAllAudioProfileCaches,
    migrateAudioProfileSourcePaths,
    remapProfileSourcePath,
    sameProfileNotePath,
} from "./utils/audio-profile-sync";
import {
    clampSplitMinutes,
    sanitizeSplitPartSuffix,
    resolveAutoSplitConfig,
    buildPartFileName,
    formatInputLevelDb,
    inputLevelPercent,
    formatRecordedBytes,
    locateMarkerInParts,
    planRecordedAudioAutoSplit,
} from "./utils/audio-recording-extras";
import {createStyleSettingsPanel, openStyleSettingsDialog} from "./components/style-settings-dialog";
import {openAiChatDialog} from "./components/ai-chat-dialog";
import {openAiRagSearchDialog} from "./components/ai-rag-search-dialog";
import {openAiWebSearchDialog} from "./components/ai-web-search-dialog";
import {
    buildAnthropicPayload,
    buildOpenAiResponsesPayload,
    chatCompletionStreamDetailed,
    formatWebSearchCitations,
    resolveNativeWebSearchProvider,
    setNativeWebSearchProviderOverrideForTest as setNativeWebSearchOverrideForTest,
} from "./api/ai";
import {
    findMediaTimeLinks,
    mediaEmbeddingForPath,
    mediaEmbeddingGroupKey,
    mediaTimeLinkActiveIndexes,
    resolveActiveMediaGroup,
    resolveMediaLinkGroupKey,
} from "./utils/media-timestamp";
import {
    compileSyncPathPatterns,
    isSyncFolderKeptByWhitelist,
    isSyncPathExcludedByPatterns,
    isSyncPathIncludedByWhitelist,
    matchesSyncPathPattern,
    normalizeSyncPathPatterns,
    parseSyncPathPattern,
    validateSyncPathPatterns,
    validateSyncRuleText,
} from "./utils/sync-path-filter";
import {httpRequest, httpStreamRequest} from "./api/http";
import {catalogModels, loadModelHub} from "./api/model-hub";
import {
    calculateCost,
    formatAiUsageLabel,
    getKnownModels,
    makeAiUsage,
    mergeAiUsage,
    sanitizeAiUsage,
} from "./utils/model-pricing";
import {openAiWorkflowDialog} from "./components/ai-workflow-dialog";
import {createModelManagerTabConfig, openModelManagerDialog} from "./components/model-manager-dialog";
import {openMcpServersDialog} from "./components/mcp-servers-dialog";
import {openVaultLogDialog} from "./components/vault-log-dialog";
import {openMaintenanceCenterDialog} from "./components/maintenance-center-dialog";
import {openMaintenanceOpsDialog, type MaintenanceOpsTab} from "./components/maintenance-ops-dialog";
import {
    createMaintenanceSnapshot,
    formatBytes,
    listMaintenanceSnapshots,
    rollbackLatestMaintenanceSnapshot,
    runMaintenancePlan,
    startMaintenanceOpsScheduler,
    stopMaintenanceOpsScheduler,
    verifyMaintenanceSnapshot,
} from "./utils/maintenance-ops";
import {
    cleanupScannedSyncConflicts,
    cleanupSyncConflictTargets,
    defaultSyncConflictTargets,
    scanSyncConflictTargets,
} from "./utils/sync-conflicts";
import {
    getRuntimeWatchdogSnapshot,
    setRuntimeWatchdogBootMs,
    startRuntimeWatchdog,
    stopRuntimeWatchdog,
} from "./utils/runtime-watchdog";
import {openVoiceDialog} from "./components/voice-dialog";
import {
    DEFAULT_VOICE_SETTINGS as DEFAULT_TTS_VOICE_SETTINGS,
    normalizeVoiceSettings as normalizeTtsVoiceSettings,
    resolveVoiceSummaryApiConfig,
} from "./voice/tts-engine";
import {
    speakCurrentNote as voiceSpeakCurrentNote,
    speakCurrentNoteFromCursor as voiceSpeakFromCursor,
    speakSelection as voiceSpeakSelection,
    speakCurrentNoteSummarized as voiceSpeakCurrentNoteSummarized,
    enqueueCurrentNote as voiceEnqueueCurrentNote,
    togglePauseVoice as voiceTogglePause,
    stopVoice as voiceStop,
} from "./voice/tts-actions";
import {openCodeProjectImportDialog, openCodeSymbolSearchDialog, sanitizeCodeImportFolder} from "./components/code-symbol-search-dialog";
import {setPendingRef} from "./utils/file-ref";
import {
    clearAiRagIndex,
    createAiRagProfile,
    createRagSearchRunner,
    deleteAiRagProfile,
    embedRagQuery,
    embedRagTexts,
    getActiveAiRagProfile,
    getAiRagStatus,
    getRagChunkContext,
    isGeminiMultimodalEmbeddingModel,
    listAiRagProfiles,
    loadAiRagConfig,
    normalizeAiRagConfig,
    normalizeAiRagProfileName,
    renameAiRagProfile,
    resolveRagEmbeddingModel,
    retrieveRelevantNotes,
    saveAiRagConfig,
    searchLocalRag,
    searchLocalRagKeyword,
    setActiveAiRagProfile,
    syncAiRagIndex,
    useRagMultimodalIndex,
} from "./utils/ai-rag";
import {
    configureWebSearchProxyResolver,
    loadAiWebSearchConfig,
    normalizeAiWebSearchConfig,
    parseBraveResponse,
    parseTavilyResponse,
    requestTextSmart,
    resolveAiWebSearchExternalProvider,
    resolveAiWebSearchMode,
    resolveWebSearchProxy,
    saveAiWebSearchConfig,
    searchWebConfigured,
    setWebSearchProxyOverrideForTest,
} from "./planner/web-search";
import {
    executeVaultTool,
    findVaultTextContexts,
    isAllowedVaultFolder,
    isAllowedVaultPath,
    vaultToolDefinitions,
} from "./utils/ai-vault-tools";
import {limitConversationHistory} from "./utils/ai-chat-history";
import {
    buildReadAloudSystemPrompt,
    effectiveVoiceSubmitPhrase,
    insertDictationAtCaret,
    resolveConversationPaste,
    resolveVoiceSubmitPaste,
    resolveVoiceSubmitText,
} from "./utils/ai-voice-chat";
import {initVaultLog, quitVaultLog, stopVaultLogTimer, recordVaultLog} from "./utils/vault-log";
import {initOpenTabSettings, disposeOpenTabLayout, isAlwaysNewTab, setAlwaysNewTab, isPreviewTabs, setPreviewTabs as savePreviewTabs, isPreventDuplicateTabs, setPreventDuplicateTabs as savePreventDuplicateTabs, isDeduplicateAcrossTabGroups, setDeduplicateAcrossTabGroups as saveDeduplicateAcrossTabGroups, isReuseUnmodifiedTab, setReuseUnmodifiedTab as saveReuseUnmodifiedTab, isTabWheelScroll, setTabWheelScroll as saveTabWheelScroll, getNewTabPlacement, setNewTabPlacement as saveNewTabPlacement, getNewTabTabGroupPlacement, setNewTabTabGroupPlacement as saveNewTabTabGroupPlacement, getModClickBehavior, setModClickBehavior as saveModClickBehavior, isModClickBackground, setModClickBackground as saveModClickBackground, isFocusNewTabs, setFocusNewTabs as saveFocusNewTabs, getTabMaxWidth, setTabMaxWidth as saveTabMaxWidth, getOpenTabStoredState, isOpenTabDisabledOnDevice as readOpenTabDisabledOnDevice, setOpenTabDisabledOnDevice as saveOpenTabDisabledOnDevice, type NewTabPlacement, type NewTabTabGroupPlacement, type ModClickBehavior} from "./utils/open-tab-settings";
import {initCurrentViewRules} from "./utils/current-view";
import {
    addCurrentViewLock as addCurrentViewLockData,
    clearCurrentViewLocks as clearCurrentViewLocksData,
    getCurrentViewLocks as getCurrentViewLocksData,
    getCurrentViewRules as getCurrentViewRulesData,
    getCurrentViewSettings as getCurrentViewSettingsData,
    removeCurrentViewLock as removeCurrentViewLockData,
    resolveCurrentViewMode as resolveCurrentViewModeData,
    saveCurrentViewRules as saveCurrentViewRulesData,
    saveCurrentViewSettings as saveCurrentViewSettingsData,
    type CurrentViewMode,
    type CurrentViewSettings,
    type ViewRule,
} from "./utils/current-view";
import {openCurrentViewDialog} from "./components/current-view-dialog";
import {
    initAttachmentLocation,
    getAttachmentAssetsDirPath,
    setAttachmentDir,
    getAttachmentLocationSettings,
    saveAttachmentLocationSettings,
    resolveAttachmentFolder,
    renderAttachmentTemplate,
} from "./utils/attachment-location";
import {organizeMarkdownAttachments} from "./utils/attachment-organize";
import {
    collectAttachmentsInActiveFile,
    collectAttachmentsInCurrentFolder,
    collectAttachmentsInVault,
    convertActiveLinksToRelative,
    deleteUnusedAttachmentsInFile,
    deleteUnusedAttachmentsInVault,
    goToAttachmentFolder,
    goToOwningNote,
    moveAttachmentToProperFolder,
    notifyCommandResult,
    pruneOriginalAttachmentNames,
    rememberCurrentNameAsOriginal,
    showOriginalAttachmentNames,
} from "./utils/attachment-commands";
import {organizeActiveMarkdown} from "./utils/attachment-organize-runner";
import {initTracetime, stopTracetime, flushTracetime as flushTracetimeData, getTracetimeStats as readTracetimeStats, clearTracetime as clearTracetimeData} from "./utils/tracetime";
import {initTracetimeBlocks, flushTracetimeBlocks as flushTracetimeBlockData, onTracetimeFileOperation, retainTracetimeOpenFiles, getTracetimeBlocks as readTracetimeBlocks, getTracetimeBlockStoreInfo as readTracetimeBlockStoreInfo} from "./utils/tracetime-blocks";
import {openTracetimeDialog} from "./components/tracetime-dialog";
import {scanDuplicateAttachments as scanDuplicateAttachmentsData} from "./utils/attachment-duplicates";
import {openDuplicateAttachmentsDialog} from "./components/duplicate-attachments-dialog";
import {openDocHighlightsDialog} from "./components/doc-highlights-dialog";
import {openDocCleanDialog} from "./components/doc-clean-dialog";
import {openDocAssistActionsDialog, runDocAssistAction, runDocAssistCleanOp, runDocAssistKeyInfo} from "./components/doc-assist-actions";
import type {KeyInfoType} from "./utils/doc-highlights";
import {openLinterDialog} from "./components/linter-dialog";
import {LINTER_RULES, applyPasteRules, defaultLinterConfig, lintMarkdown, loadExtraMisspellings, normalizeLinterConfig, updateYamlTimestampsForSavedText, yamlTimestampAutoUpdateDelayMs, type LinterConfig, type LinterPasteContext, type LinterRuleDef} from "./utils/linter";
import {openImageInfoDialog} from "./components/image-info-dialog";
import {openImageKeywordSearchDialog} from "./components/image-search-dialog";
import {
    analyzeImageToClipboard as aiAnalyzeImageToClipboard,
    clearImageAiCache as aiClearImageAiCache,
    clearAllImageAiCache,
    reanalyzeImageAiIndex as aiReanalyzeImageAiIndex,
} from "./utils/ai-image-actions";
import {
    clearAllImageAiIndexes,
    clearImageIndexManifestCache,
    imageIndexPromptSignature,
    listAllImageAiIndexes,
    searchImageAiIndexes,
} from "./api/image-index";
import {openAttachmentImportDialog} from "./components/attachment-import-dialog";
import {openShareInboxDialog} from "./components/share-inbox-dialog";
import {openAttachmentManagerDialog} from "./components/attachment-manager-dialog";
import {openPdfInfoDialog} from "./components/pdf-info-dialog";
import {formatRelativeTime as formatPBRTime, getPropertyBrowserPrefs, normalizePropertyBrowserPrefs, openPropertyBrowserDialog, resetPropertyBrowserPrefs, savePropertyBrowserPrefs} from "./components/property-browser-dialog";
import {commitLinkBulkChanges} from "./utils/links-bulk-ops";
import {openPropertyQueryDialog} from "./components/property-query-dialog";
import {scanPropertyNotesCached, daemonScanRoots} from "./utils/property-browser";
import {runPropertyQuery as runPropertyQueryData} from "./utils/property-query";
import {buildVirtualFolderDiagnostics, readVirtualFolderSettings, resetVirtualFolderSettings} from "./utils/abstract-folder";
import {openMusicPlayer as openMusicPlayerDialog, disposeMusicPlayer} from "./components/music-player";
import {disposeMusicCard} from "./utils/music-card";
import {openDictDialog} from "./components/dict-dialog";
import {openWordbookDialog} from "./components/wordbook-dialog";
import {openEudicSyncDialog} from "./components/eudic-sync-dialog";
import {openOcrDialog, openTextExtractorSettingsDialog} from "./components/ocr-dialog";
import {openDaemonDialog} from "./components/daemon-dialog";
import {startImageAutoIndexer, stopImageAutoIndexer, getImageAutoIndexStatus} from "./api/image-auto-index";
import {ensureDaemon, loadDaemonPrefs, readDaemonInfo, daemonStatus, saveDaemonPrefs, daemonRpc} from "./utils/daemon-client";
import {runOcr as runOcrFile} from "./utils/ocr";
import {
    extractTextToClipboard,
    extractTextToNewNote,
    initTextExtractorSettings,
    isTextExtractable,
} from "./utils/text-extractor";
import {initWordbook, disposeWordbook, flushWordbook, addWordbookEntry, findWordbookEntry, getWordbookEntries, updateWordbookEntry, removeWordbookEntry, reviewWordbookEntry, wordbookCategories, wordbookReviewQueue, wordbookPosTags, exportWordbookMarkdown, type WordbookReviewMode} from "./utils/wordbook";
import {openLocalDictionaryManager as openLocalDictionaryManagerDialog} from "./components/local-dict-manager-dialog";
import {
    initLocalDictionary,
    disposeLocalDictionary,
    flushLocalDictionary,
    reloadLocalDictionary,
    getDictionarySettings,
    updateDictionarySettings,
    listLocalDictionaries,
    importLocalDictionaryFromText,
    removeLocalDictionary,
    clearLocalDictionaries,
    clearDictionaryLookupCounts,
    resetDictionaryStoreForTest,
    parseLocalDictionaryText,
    lookupLocalDictionary,
    getDictionaryLookupCount,
    type DictionarySettings,
    type LocalDictionaryFormat,
} from "./utils/local-dictionary";
import {registerFleurdictReading} from "./utils/fleurdict-reading";
import {
    lookupDictionary as lookupDictionaryData,
    clearDictionaryCache,
    mergeDictionaryResults,
    parseFreeDictionaryPayload,
    parseYoudaoPayload,
} from "./utils/dictionary";
import {scanAudioTracks as scanAudioTracksData} from "./utils/audio-library";
import {readImageMetadata as readImageMetadataData} from "./utils/image-metadata";
import {readPdfMetadata as readPdfMetadataData} from "./utils/pdf-metadata";
import {cleanMarkdown as cleanMarkdownTextData, type DocCleanOp} from "./utils/doc-clean";
import {openLinkFromEditor, findLinkInLine} from "./utils/wikilink";
import {openBrokenLinksDialog} from "./components/broken-links-dialog";
import {applyBrokenLinkRepair, scanBrokenLinkRepairs, type BrokenLinkRepair} from "./utils/broken-link-repair";
import {openFilePropsDialog, openCustomFilePropsEditor, openFilePropsBrowserDialog, openCustomFileTagsEditor} from "./components/file-props-dialog";
import {deleteFileProp, listFileProps, queryFilePropsFromStore, setFileProp} from "./utils/file-props-store";
import {openEditingToolbarConfigDialog} from "./components/editing-toolbar-dialog";
import {
    applyToolbarCommandToText,
    clearInlineFormatting,
    cloneEditingToolbarConfig,
    exportEditingToolbarConfig,
    getEditingToolbarConfig,
    importEditingToolbarConfig,
    loadEditingToolbarConfig,
    normalizeToolbarCommand,
    saveEditingToolbarConfig,
} from "./utils/editing-toolbar-config";
import {openHeadingToolsDialog, mergeActiveFolderQuick, expandActiveHeadingLinksQuick} from "./components/heading-tools-dialog";
import {openTableExportDialog} from "./components/table-export-dialog";
import {openNoteInsightsDialog, refreshOpenNoteInsights} from "./components/note-insights-dialog";
import {openMaterialIconDialog} from "./components/material-icon-dialog";
import {openRelatedNotesDialog, openRandomRelatedNote} from "./components/related-notes-dialog";
import {buildSmartConnectionsCodeblock} from "./editor/cm6-smart-connections";
import {
    tableAlignColumnCommand,
    tableDeleteColumn,
    tableDeleteRow,
    tableEscapeCommand,
    tableEvaluateFormulas,
    tableFormatAllCommand,
    tableFormatCommand,
    tableInsertColumnLeft,
    tableInsertColumnRight,
    tableInsertRowAbove,
    tableInsertRowBelow,
    tableMoveColumnLeft,
    tableMoveColumnRight,
    tableMoveRowDown,
    tableMoveRowUp,
    tableNextCellCommand,
    tableNextRowCommand,
    tablePreviousCellCommand,
    tableSortCommand,
    tableToCSV,
    tableRowsAt,
    tableTransposeCommand,
    toggleTableControls,
    isTableFormatPadEnabled,
    setTableFormatPadEnabled,
} from "./editor/cm6-table";
import {tableRowsToDelimited} from "./utils/table-export";
import {
    openNativeTagCenterDialog,
    openTagPageDialog,
    openTagRenameDialog,
    openTagQuickDialog,
    openTagCreateNoteDialog,
} from "./components/native-tag-center-dialog";
import {openQuickAddDialog, runQuickAddSavedChoice, runQuickAddFromTemplateFolder, loadQuickAddPrefs, expandQuickAddVarsAsync, parseQuickAddDefaultDate, exportQuickAddPackageToFile, mergeQuickAddPackage, runQuickAddStep, collectQuickAddOnePageFields} from "./components/quickadd-dialog";
import {parseYamlSubset, stringifyYamlSubset} from "./utils/nested-yaml";
import {formatPdfOutlineMarkdown, type PdfOutlineCopyMode} from "./utils/pdf-outline";
import {openConfigProfilesDialog, saveCurrentConfigAsNewProfile} from "./components/config-profiles-dialog";
import {openExternalRenameDialog} from "./components/external-rename-dialog";
import {initExternalRenameHandler} from "./utils/external-rename";
import {openNestedPropertiesDialog} from "./components/nested-properties-dialog";
import {openPdfAnnotationDialog, refreshOpenPdfAnnotationDialogs, generatePdfAnnotationReport} from "./components/pdf-annotation-center-dialog";
import {openPdfExtractDialog} from "./components/pdf-extract-dialog";
import {openFilePicker} from "./components/file-picker";
import {extractPdfNativeAnnotations, renderPdfNativeAnnotationBlock} from "./utils/pdf-extract";
import {normalizePdfCitationFormat} from "./utils/pdf-studio";
import {
    PDF_AUTO_FOCUS_KEY,
    PDF_AUTO_PASTE_KEY,
    PDF_DISPLAY_TEXT_FORMATS,
    buildPdfSelectionCitation,
    loadPdfBoolPref,
    loadPdfDisplayTextFormat,
    normalizePdfDisplayTextFormat,
    savePdfDisplayTextFormat,
} from "./utils/pdf-plus-extras";
import {openMetaBindDialog} from "./components/meta-bind-dialog";
import {openTasksCreateEditDialog, openTasksQuickSearchDialog, addTasksQueryFileDefaultsToActive, filterMdTasksForQuickSearch} from "./components/tasks-actions-dialog";
import {openLmathSettingsDialog} from "./components/lmath-settings-dialog";
import {openDataviewSettingsDialog} from "./components/dataview-settings-dialog";
import {
    evaluateMetaBindMath,
    extractMetaBindTemplateKeys,
    formatMetaBindDisplay,
    getMetaBindMemorySnapshot,
    getMetaBindTargetValue,
    interpolateMetaBindTemplate,
    isMetaBindExcludedPath,
    normalizeMetaBindExcludedFolders,
    parseMetaBindDisplays,
    parseMetaBindJsView,
    parseMetaBindTarget,
    readMetaBindFrontmatter,
    resetMetaBindMemoryStore,
    resolveMetaBindRuntimeSettings,
    setMetaBindMemoryTarget,
    setMetaBindValueInText,
} from "./utils/meta-bind";
import {openKanbanBoardDialog, createKanbanBoardDialog, convertActiveNoteToKanban, archiveActiveKanban} from "./components/kanban-board-dialog";
import {openUnifiedSearchDialog} from "./components/unified-search-dialog";
import {registerSlashCommands, emitBacklinkRefresh} from "./protyle/slash-commands";
import {emitBacklinkRefreshAll} from "./utils/backlink-events";
import {registerDocWikilinkHint} from "./protyle/doc-wikilink-hint";
import {onDidSaveModel, isDirty} from "./editor/model-manager";
import {clearBacklinkCache, invalidateBacklinkSource} from "./utils/backlink";
import {registerLinkReveal} from "./protyle/link-reveal";
import {registerDocExternalFilesMenu} from "./protyle/doc-external-files";
import {registerMountMenu} from "./protyle/mount-menu";
import {registerCodeBlockRun, disposeCodeBlockRun} from "./protyle/code-block-run";
import {loadCodeBlockRunData, flushCodeBlockRunData} from "./protyle/code-block-run-store";
import {initMountTree, reloadMountTreeIfChanged, migrateSyDocMounts, SYFE_RELATION_TREE_CHANGED_EVENT, getRoots, ensureLibraryMount, ensureUsageDocsMount, addMergeMount, removeMountItem} from "./mount-tree";
import {createMountTreeDockConfig} from "./dock/mount-tree-dock";
import {createJournalsDockConfig} from "./dock/journals-dock";
import {createBacklinkDockConfig} from "./dock/backlink-dock";
import {createTerminalDockConfig} from "./dock/terminal-dock";
import {createGitDockConfig} from "./dock/git-dock";
import {createOdSyncDockConfig} from "./dock/od-sync-dock";
import {createShareInboxDockConfig} from "./dock/share-inbox-dock";
import {createDashCardDockConfig, installDashCardDockBridge} from "./dock/dash-card-dock";
import {openExtensionMarket} from "./extensions/market-ui";
import {clearAllGrammars} from "./extensions/grammar-loader";
import {clearAllThemes, applyThemeByPreference, getLoadedThemes} from "./extensions/theme-loader";
import {clearAllSnippets} from "./extensions/snippet-loader";
import {clearAllLsp} from "./extensions/lsp-loader";
import {clearAllIconThemes, getIconThemesWithMissingIcons, getLoadedIconThemes, activateIconThemeByPreference, loadMaterialIconSettings, ICON_THEME_CHANGED_EVENT} from "./extensions/icon-theme-loader";
import {setCloseUnsavedAction} from "./utils/close-guard";
import {registerPythonLsp, disposePythonLsp, setupBlockSemanticBridge} from "./utils/python-lsp-bridge";
import {disposePythonKernel} from "./utils/python-kernel";
import {disposeAllKernels, disposeAllKernelsSync, getGlobalDefaultChoice, getKernelChoice, loadKernelChoices, registerKernelChoicePersistence, setKernelChoice, DEFAULT_KERNEL_ID} from "./utils/kernel/registry";
import {configureBuiltinPython, discoverPythonEnvs, getActiveEnv as getActiveBuiltinPythonEnv, getPythonInterpreterOverride, loadBuiltinPythonPrefs, resetBuiltinPythonForTest, spawnEnvFor as buildBuiltinPythonSpawnEnv} from "./utils/kernel/python-envs";
import {resolvePythonInterpreter as resolveBuiltinPythonInterpreter} from "./utils/kernel/legacy-python";
import {listKernelSpecs} from "./utils/kernel/interpreter";
import {stopPythonLanguageServer, maybeRestartForInterpreterChange} from "./utils/python-lsp";
// vditor 会用自己的 lute 覆写 window.Lute,使思源之后新建的文档编辑器全部失效。
// 必须在任何 vditor 实例被创建之前装好守卫 —— 所以放在顶层 import 里(模块求值顺序)。
import {installLuteGuard} from "./utils/lute-guard";
import {refreshAllExpanded, promptDialog} from "./components/file-tree";
import {refreshAllTabIcons} from "./utils/tab-icon";
import {destroyCodeRender, initCodeRender, buildCodeRenderSettingPages} from "./code-render";
import {applyFakeDocBreadcrumb, destroyFakeDocBreadcrumb, getFakeDocBreadcrumbDefaultSettings, getFakeDocBreadcrumbSettings, saveFakeDocBreadcrumbSettings} from "./fake-doc-breadcrumb";
import {applyDocHierarchyNav, destroyDocHierarchyNav, navigateDocHierarchy, refreshDocHierarchyNav, HN_DEFAULT_SECTIONS, HN_SECTION_OPTIONS, parseHierarchyNavSections, type HnSectionKey} from "./doc-hierarchy-nav";
import {initLanguage as initFdbLanguage, language as fdbLang} from "./fake-doc-breadcrumb/i18n";
// 习惯与目标(并入自 siyuan-planner):打卡/目标/任务/番茄计时/倒数日
import {applyPlannerEnabled, destroyPlanner, isPlannerActive} from "./planner";
import {createPlannerDockConfig} from "./planner/dock";
import {createPlannerContextDockConfig} from "./planner/context-dock";
import {createPlannerTabConfig, openPlannerTab} from "./planner/tab";
import {openPlannerSettingsDialog} from "./planner/dialogs";
import {openNewMdTaskDialog, refreshMdTasksNow, runMdTaskLineCommand, startMdTaskReminders, stopMdTaskReminders} from "./planner/views/md-tasks";
import {DEFAULT_MD_TASK_SETTINGS, parseMdTaskLine, type MdTask, type MdTaskSettings} from "./planner/md-tasks";
import {runTasksQueryOnTasks, editMdTaskTitle, postponeMdTaskLine} from "./utils/tasks-query";
import {applyTasksQueryFileDefaults, buildTasksQueryFileDefaults, ensureAllTasksQueryFileDefaultProperties, parseTasksQueryFileDefaultProperties, tasksQueryFileDefaultsFromText} from "./utils/tasks-query-defaults";
import {applyMdTaskEdit, buildMdTaskLine, setMdTaskDateField, toggleMdTaskDoneFromLine, type MdTaskEditFields} from "./utils/tasks-actions";
import {getSettings as getPlannerSettings, updatePlannerSettings, PLANNER_CHANGED_EVENT} from "./planner/store";
import {normalizeTodaySectionOrder} from "./planner/today-sections";
import {PLANNER_DOCK_TYPE} from "./planner/constants";
import {PLANNER_CONTEXT_DOCK_TYPE} from "./planner/context-dock";
import "./index.scss";

// 守卫必须在插件加载的第一时间生效 —— 早于任何 vditor 实例被创建。
// 放在这里(模块求值期)而不是 onload 里:onload 之后页签才可能已经被打开。
installLuteGuard();

// addTab/addDock 的回调 this 在 siyuan 类型里钉死为 Custom(element: Element),
// 而各 Tab/Dock 的实例接口把 element 收窄成 HTMLElement、再挂一堆自有可选字段
// —— Custom 结构上赋不到它们那边(element 的型变方向相反),但运行时
// openTab/addDock 挂载的正是同一个实例对象,纯类型层冲突。
// 全部 13 个注册点统一走这里收口,as 只出现在这一处。
function asSiyuanCustom<C extends object>(cfg: C): any {
    return cfg;
}

type DeferredTabGroup = "early" | "late";
interface DeferredTabGate {
    ready: boolean;
    waiters: Set<() => void>;
}

// 页签工厂必须在 onload 的任何 await 之前注册：思源启动恢复上次布局时是同步查找
// 页签模型工厂的，注册晚了活动页签就会显示「此页签的插件暂不可用」。
// 但多数页签的 init 依赖 onload 后面的初始化（配置/编辑器/缓存等），所以注册时
// 套一层闸门：真正 init 延后到对应阶段 releaseDeferredTabs 后再执行，时序不变。
function deferredTabConfig(plugin: any, group: DeferredTabGroup, cfg: any): any {
    const gate = (): DeferredTabGate => plugin?._tabGates?.[group] || {ready: true, waiters: new Set()};
    const wrapped: any = {
        ...cfg,
        init(this: any) {
            const inst = this;
            const run = () => {
                if (inst.__syfeDeferredDead || inst.__syfeDeferredRan) return;
                inst.__syfeDeferredRan = true;
                try {
                    cfg.init?.call(inst);
                } catch (e) {
                    console.warn(`[siyuan-virtual-tree] 页签 ${cfg.type} 初始化失败:`, e);
                }
            };
            inst.__syfeDeferredRun = run;
            const g = gate();
            if (g.ready) run();
            else g.waiters.add(run);
        },
        destroy(this: any) {
            this.__syfeDeferredDead = true;
            const g = gate();
            if (this.__syfeDeferredRun) g.waiters.delete(this.__syfeDeferredRun);
            if (this.__syfeDeferredRan) {
                try {
                    cfg.destroy?.call(this);
                } catch (e) {
                    console.warn(`[siyuan-virtual-tree] 页签 ${cfg.type} 销毁失败:`, e);
                }
            }
        },
    };
    for (const hook of ["beforeDestroy", "resize", "update"]) {
        if (typeof cfg[hook] === "function") {
            wrapped[hook] = function (this: any, ...args: any[]) {
                if (!this?.__syfeDeferredRan) return;
                return cfg[hook].apply(this, args);
            };
        }
    }
    return wrapped;
}

function runTableCommand(run: (view: any) => boolean): void {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    if (!run(view)) showMessage("当前光标不在 Markdown 表格内", 2800, "info");
}

function runEditorTextToolCommand(tool: EditorTextToolId): void {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    if (isTextToolDialog(tool)) {
        void openTextToolDialog(view, tool);
        return;
    }
    runTextToolOnView(view, tool);
}

function runEditorToolbarActionCommand(action: EditorToolbarActionId, plugin?: any): void {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    if (!runEditingToolbarAction(view, action, plugin)) {
        showMessage("当前选区不支持该编辑动作", 2600, "info");
    }
}

function runEditorAiRewriteCommand(plugin: any, kind: "polish" | "concise" | "expand" | "custom"): void {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    runEditingToolbarAiAction(view, plugin, kind);
}

async function runEditorAiCompletionCommand(plugin: any): Promise<void> {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    await triggerAiCompletion(view, plugin);
}

function activeExtractablePath(plugin: any): string | null {
    const pdf = getActivePdfTab(plugin);
    if (pdf?.path && isTextExtractable(pdf.path)) return pdf.path;
    const p = findActiveEditorPath(plugin);
    if (p && isTextExtractable(p)) return p;
    return null;
}

function runTableFormulaCommand(): void {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    const res = tableEvaluateFormulas(view);
    showMessage(res.message, res.ok ? 2400 : 4800, res.ok ? "info" : "error");
}

async function cleanupSyncConflictsFromCommand(pluginName?: string): Promise<void> {
    try {
        const targets = await defaultSyncConflictTargets(pluginName);
        const scan = await scanSyncConflictTargets(targets);
        if (!scan.totalConflicts) {
            showMessage("未发现 Syncthing 同步冲突副本（.sync-conflict-*）", 3500, "info");
            return;
        }
        const preview = scan.groups.slice(0, 5).map(g => `${g.canonicalPath}（${g.removable.length} 个副本）`).join("；");
        const ok = window.confirm(`发现 ${scan.totalConflicts} 个同步冲突副本，涉及 ${scan.groups.length} 组：\n${preview}${scan.groups.length > 5 ? "\n…" : ""}\n\n确定按修改时间保留最新版本并清理其余冲突副本？`);
        if (!ok) return;
        const {result} = await cleanupScannedSyncConflicts(scan);
        showMessage(
            `已清理 ${result.removed} 个冲突副本，写回 ${result.restored} 个规范文件${result.skipped ? `，跳过 ${result.skipped} 组` : ""}${result.failed ? `，失败 ${result.failed} 项` : ""}`,
            result.failed ? 6500 : 4800,
            result.failed ? "error" : "info",
        );
    } catch (err) {
        showMessage(`清理同步冲突副本失败：${err instanceof Error ? err.message : String(err)}`, 5500, "error");
    }
}

function copyTableCsvCommand(): void {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    const csv = tableToCSV(view);
    if (!csv) {
        showMessage("当前光标不在 Markdown 表格内", 2800, "info");
        return;
    }
    void navigator.clipboard.writeText(csv)
        .then(() => showMessage("已复制当前表格为 CSV", 2200, "info"))
        .catch((e) => showMessage(`复制失败：${(e as Error)?.message || e}`, 3200, "error"));
}

function exportTableCsvCommand(): void {
    const view = getActiveCm6View();
    if (!view) {
        showMessage("请先在 Markdown 编辑器中打开一篇笔记", 3000, "info");
        return;
    }
    const rows = tableRowsAt(view);
    if (!rows) {
        showMessage("当前光标不在 Markdown 表格内", 2800, "info");
        return;
    }
    openTableExportDialog({rows});
}

function activePdfTabOrToast(plugin: any): ReturnType<typeof getActivePdfTab> {
    const info = getActivePdfTab(plugin);
    if (!info) showMessage("请先打开一个 PDF 页签", 3000, "info");
    return info;
}

function currentPdfCitationFormat(): ReturnType<typeof normalizePdfCitationFormat> {
    try {
        return normalizePdfCitationFormat(localStorage.getItem("syfe-pdf-cite-format"));
    } catch {
        return "link";
    }
}

async function copyActivePdfSelectionCitation(plugin: any): Promise<void> {
    const info = activePdfTabOrToast(plugin);
    if (!info) return;
    if (!info.selection) {
        showMessage("请先在 PDF 中选中要引用的文字", 3000, "info");
        return;
    }
    const viewer = (info.tab as any)?._viewer;
    const pageLabel = viewer?.getState?.()?.pageLabel || String(info.page);
    const autoFocus = typeof viewer?.getAutoModes === "function"
        ? !!viewer.getAutoModes()?.autoFocus
        : loadPdfBoolPref(PDF_AUTO_FOCUS_KEY, false);
    const autoPaste = typeof viewer?.getAutoModes === "function"
        ? !!viewer.getAutoModes()?.autoPaste
        : loadPdfBoolPref(PDF_AUTO_PASTE_KEY, false);
    const displayFormat = typeof viewer?.getCitationPrefs === "function"
        ? viewer.getCitationPrefs()?.displayFormat
        : loadPdfDisplayTextFormat();
    const text = buildPdfSelectionCitation(info.path, {
        page: info.page,
        selection: info.selection,
        pageLabel,
        format: currentPdfCitationFormat(),
        displayFormat,
    });
    try {
        await navigator.clipboard.writeText(text);
        if (autoPaste) {
            const target = insertMarkdownIntoLastActiveOrVisibleTab(plugin, text);
            if (target) {
                await saveMarkdownTabInstance(target.tab);
                showMessage(`已复制并自动粘贴 PDF 引用到 ${target.path || "Markdown 笔记"}`, 2600, "info");
                return;
            }
        } else if (autoFocus) {
            if (focusLastActiveMarkdownTab()) {
                showMessage(`已复制第 ${info.page} 页选区引用并聚焦笔记`, 2600, "info");
                return;
            }
        }
        showMessage(`已复制第 ${info.page} 页选区引用`, 2500, "info");
    } catch (e) {
        showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
    }
}

async function copyActivePdfPageLink(plugin: any): Promise<void> {
    const info = activePdfTabOrToast(plugin);
    if (!info) return;
    try {
        await navigator.clipboard.writeText(pdfPageLinkMarkdown(info.path, info.page));
        showMessage(`已复制第 ${info.page} 页链接`, 2500, "info");
    } catch (e) {
        showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
    }
}

function activePdfViewer(plugin: any): any | null {
    const info = getActivePdfTab(plugin);
    if (!info) {
        showMessage("请先打开一个 PDF 页签", 3000, "info");
        return null;
    }
    const viewer = (info.tab as any)?._viewer;
    if (!viewer) {
        showMessage("当前 PDF 页签尚未就绪", 2800, "info");
        return null;
    }
    return viewer;
}

async function copyActivePdfViewLink(plugin: any): Promise<void> {
    const viewer = activePdfViewer(plugin);
    if (!viewer) return;
    if (typeof viewer.copyViewLink === "function") {
        await viewer.copyViewLink();
    } else {
        showMessage("当前 PDF 页签不支持复制视图链接", 2800, "info");
    }
}

async function copyActivePdfAnnotationsLinks(plugin: any): Promise<void> {
    const viewer = activePdfViewer(plugin);
    if (!viewer) return;
    if (typeof viewer.copyAnnotationsMarkdown === "function") {
        await viewer.copyAnnotationsMarkdown();
    } else {
        showMessage("当前 PDF 页签不支持提取标注链接", 2800, "info");
    }
}

function toggleActivePdfAutoCopy(plugin: any): void {
    const viewer = activePdfViewer(plugin);
    if (!viewer) return;
    if (typeof viewer.toggleAutoCopy === "function") viewer.toggleAutoCopy();
    else showMessage("当前 PDF 页签不支持选择即复制", 2800, "info");
}

function toggleActivePdfRectSelection(plugin: any): void {
    const viewer = activePdfViewer(plugin);
    if (!viewer) return;
    if (typeof viewer.toggleRectSelection === "function") {
        const on = !!viewer.toggleRectSelection();
        if (on) showMessage("矩形选区已开启：在 PDF 页面上拖拽框选区域即可复制嵌入链接", 3200, "info");
    } else {
        showMessage("当前 PDF 页签不支持矩形选区", 2800, "info");
    }
}

function openActivePdfAddOutline(plugin: any): void {
    const viewer = activePdfViewer(plugin);
    if (!viewer) return;
    if (typeof viewer.openAddOutlineDialog === "function") viewer.openAddOutlineDialog();
    else showMessage("当前 PDF 页签不支持添加书签", 2800, "info");
}

function openActivePdfPageLabels(plugin: any): void {
    const viewer = activePdfViewer(plugin);
    if (!viewer) return;
    if (typeof viewer.openPageLabelsDialog === "function") viewer.openPageLabelsDialog();
    else showMessage("当前 PDF 页签不支持编辑页码标签", 2800, "info");
}

function callActivePdfViewer(plugin: any, label: string, action: (viewer: any) => void): void {
    const viewer = activePdfViewer(plugin);
    if (!viewer) return;
    try {
        action(viewer);
    } catch (e) {
        showMessage(`${label}失败：${(e as Error)?.message || e}`, 3000, "error");
    }
}

function focusActivePdfPageInput(plugin: any): void {
    const info = activePdfTabOrToast(plugin);
    if (!info) return;
    const input = (info.tab as any)?.element?.querySelector?.("[data-pdf-input='page']") as HTMLInputElement | null;
    if (!input) {
        showMessage("当前 PDF 页签没有页码输入框", 2600, "info");
        return;
    }
    input.focus();
    input.select();
}

async function insertPdfNativeAnnotationsIntoNote(plugin: any): Promise<void> {
    const info = activePdfTabOrToast(plugin);
    if (!info) return;
    try {
        showMessage("正在读取 PDF 原生批注…", 2000, "info");
        const result = await extractPdfNativeAnnotations(info.path);
        const block = renderPdfNativeAnnotationBlock(info.path, result);
        if (!block) {
            showMessage("当前 PDF 没有可写入的原生批注", 3000, "info");
            return;
        }
        if (insertMarkdownIntoVisibleTab(plugin, `\n\n${block}`)) {
            showMessage(`已把 ${result.annotations.length} 条原生批注插入当前笔记`, 3000, "info");
            return;
        }
        const notebooks = (await lsNotebooks()) || [];
        const notebook = notebooks.find((n: any) => !n.closed) || notebooks[0];
        if (!notebook?.id) throw new Error("没有可用笔记本，无法创建批注笔记");
        const title = `PDF 批注 · ${basename(info.path).replace(/\.[^.]+$/, "")}`;
        const docId = await createDocWithMd(notebook.id, `/${title}-${Date.now().toString(36)}`, block);
        plugin?.refreshFileTrees?.();
        showMessage(`已创建批注笔记（文档 ID：${docId}）`, 3500, "info");
    } catch (e) {
        showMessage(`插入原生批注失败：${(e as Error)?.message || e}`, 5000, "error");
    }
}

async function runPdfAnnotationReport(plugin: any, currentOnly = false): Promise<void> {
    let pdfPath: string | undefined;
    if (currentOnly) {
        const info = activePdfTabOrToast(plugin);
        if (!info) return;
        pdfPath = info.path;
    }
    try {
        showMessage("正在生成 PDF 标注报告…", 2000, "info");
        const result = await generatePdfAnnotationReport(plugin, pdfPath);
        showMessage(`PDF 标注报告已生成：${result.path}（${result.groups} 个 PDF / ${result.links} 条引用）`, 4500, "info");
    } catch (e) {
        showMessage(`生成 PDF 报告失败：${(e as Error)?.message || e}`, 5000, "error");
    }
}

export default class FileEditorPlugin extends BrowserFeaturePlugin {
    public config: EditorConfig = DEFAULT_CONFIG;
    private audioTranscriptionQueue?: AudioTranscriptionQueue;
    private audioTranscriptionQueueRunner?: AudioTranscriptionQueueRunner;
    private themeObserver?: MutationObserver;
    // 「关闭未保存标签页时的行为」下拉
    private closeUnsavedSelect?: HTMLSelectElement;
    private markdownAutoSaveSelect?: HTMLSelectElement;
    private statusIndicatorEnabledInput?: HTMLInputElement;
    private savedStatusColorInput?: HTMLInputElement;
    private pendingStatusColorInput?: HTMLInputElement;
    private statusIconSizeInput?: HTMLInputElement;
    // 音频清理默认设置控件（参考 audio-recorder settings/sections/audioCleanupSection）
    private cleanupHighPassEnabledInput?: HTMLInputElement;
    private cleanupHighPassHzInput?: HTMLInputElement;
    private cleanupNoiseGateEnabledInput?: HTMLInputElement;
    private cleanupNoiseGateThresholdDbInput?: HTMLInputElement;
    private cleanupLevelingEnabledInput?: HTMLInputElement;
    private cleanupLevelingMakeupDbInput?: HTMLInputElement;
    private releaseNotesUpdateInput?: HTMLInputElement;
    private rememberScrollPositionInput?: HTMLInputElement;
    // 「接管打开用分栏」开关
    private takeoverSplitOpenInput?: HTMLInputElement;
    private treeBacklinkIconInput?: HTMLInputElement;
    // VS Code 式设置面板(左分类树 + 右内容);onload 装配,openSetting 打开
    private settingsPanel?: SettingsPanel;
    // 网页浏览器(并入自 siyuan-plugin-browser)总开关控件
    private browserEnabledInput?: HTMLInputElement;
    /**
     * 浏览器运行时是否装配。默认关(设置 → 浏览器 → 启用网页浏览器),
     * 只有桌面端且开关打开时才走 super.onload()/onLayoutReady()/onunload() 那一整套
     * 页签、Dock、扩展宿主与全局链接拦截;关着时插件的编辑器/文件树能力不受影响。
     */
    private browserRuntimeActive = false;
    /** 页签工厂已注册但 init 尚未放行的闸门（见 deferredTabConfig）。 */
    private _tabGates: Record<DeferredTabGroup, DeferredTabGate> = {
        early: {ready: false, waiters: new Set()},
        late: {ready: false, waiters: new Set()},
    };

    /** 在任何 await 之前注册全部页签工厂，避免启动恢复布局时提示「插件暂不可用」。 */
    private registerDeferredTabs(): void {
        const early = [
            createSettingsTabConfig(),
            createModelManagerTabConfig(),
            createDialogHostTabConfig(),
        ];
        for (const cfg of early) this.addTab(asSiyuanCustom(deferredTabConfig(this, "early", cfg)));
        const late = [
            createMountTreeTabConfig(this as any),
            createJournalsTabConfig(this as any),
            createEditorTabConfig(this as any),
            createImageTabConfig(this as any),
            createOfficeTabConfig(this as any),
            createDocxPreviewTabConfig(this as any),
            createMarkdownTabConfig(this as any),
            createMediaTabConfig(this as any),
            createPdfTabConfig(this as any),
            createNotebookTabConfig(this as any),
            createExcalidrawTabConfig(this as any),
            createCanvasTabConfig(this as any),
            createStartTabConfig(this as any),
            createSearchTabConfig(this as any),
            createDiffTabConfig(this as any),
            createMessagesTabConfig(this as any),
            createLanDetailLogTabConfig(this as any),
            createTerminalTabConfig(this as any),
            createPlannerTabConfig(this as any),
        ];
        for (const cfg of late) this.addTab(asSiyuanCustom(deferredTabConfig(this, "late", cfg)));
    }

    /** 放行对应阶段延迟的页签 init（幂等）。 */
    private releaseDeferredTabs(group: DeferredTabGroup): void {
        const gate = this._tabGates?.[group];
        if (!gate || gate.ready) return;
        gate.ready = true;
        const waiters = Array.from(gate.waiters);
        gate.waiters.clear();
        for (const run of waiters) {
            try {
                run();
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 延迟初始化页签失败:", e);
            }
        }
    }

    /**
     * 登记可在分离窗口重建的浮层工厂。
     * 必须在 onload 最开头（任何 await 之前）执行：分离窗口恢复 dialogHost 页签时会
     * 同步调用工厂，晚了只会显示「新窗口里没有登记这个浮层的重建函数」。
     */
    private registerDialogFactories(): void {
        registerDialogFactory("attachmentManager", (p: any) => openAttachmentManagerDialog(p));
        registerDialogFactory("shellCommands", (p: any) => openShellCommandsDialog(p));
        registerDialogFactory("fileCompare", (p: any) => openFileCompareDialog(p, readFileCompareWindowOptions()));
        registerDialogFactory("editingToolbarConfig", (p: any) => openEditingToolbarConfigDialog(p));
        registerDialogFactory("daemonPanel", () => openDaemonDialog());
        registerDialogFactory("lanTemp", (p: any) => openLanTempDialog(p));
        registerDialogFactory("diagnostics", (p: any) => openDiagnosticsDialog(p));
        registerDialogFactory("lanSync", (p: any) => openLanSyncDialog(p));
        registerDialogFactory("lanIgnoredDeletes", (p: any) => openLanIgnoredDeletesDialog(p));
        registerDialogFactory("lanSend", (p: any) => openLanSendDialog(p));
        registerDialogFactory("lanRoots", (p: any) => openLanSyncRootsDialog(p));
        registerDialogFactory("lanHistory", (p: any) => {
            let taskId = "";
            try {
                taskId = localStorage.getItem("syfe-lan-history-task") || "";
            } catch {
                // 忽略存储异常，退回第一个任务
            }
            const tasks = parseLanSyncTasks(p?.config?.lanSyncTasks);
            const task = tasks.find((t: any) => String(t.id) === taskId) || tasks[0];
            return task ? openLanSyncHistoryDialog(p, task) : null;
        });
        registerDialogFactory("lanEvents", (p: any) => openLanSyncEventsDialog(p));
        registerDialogFactory("lanDiagnostics", (p: any) => openLanSyncDiagnosticsDialog(p));
        registerDialogFactory("lanUnsynced", (p: any) => openLanUnsyncedDialog(p));
        registerDialogFactory("lanLinks", (p: any) => openLanLinksDialog(p));
        registerDialogFactory("lanPairing", (p: any) => {
            try {
                const raw = localStorage.getItem("syfe-lan-pairing-last");
                if (raw) {
                    const saved = JSON.parse(raw);
                    if (saved?.conn) {
                        return openLanPairingDialog(String(saved.conn), String(saved.title || "局域网同步配对"), p);
                    }
                }
            } catch {
                // 忽略存储或解析异常
            }
            return null;
        });
        registerDialogFactory("odRecovery", (p: any) => openOdRecoveryDialog(p));
    }

    /** 原生 require / 工作区路径就绪后再挂命令信箱，避免冷启动早期静默失效。 */
    private attachDaemonUiCommands(attempt = 0): void {
        // 分离窗口也加载插件，但托盘命令只让主窗口消费一次，避免共享游标竞争。
        if (isMobileFrontend() || isDetachedSiYuanWindow()) return;
        let dispose: (() => void) | null = null;
        try {
            dispose = startDaemonUiCommandWatcher(this);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 启动后台服务命令监听失败:", e);
        }
        if (dispose) {
            onDispose(dispose);
            return;
        }
        if (attempt < 120) {
            window.setTimeout(() => this.attachDaemonUiCommands(attempt + 1), 1000);
        }
    }

    /** 内核设置菜单点击时打开自绘设置面板(覆盖 Plugin.openSetting 默认实现) */
    public openSetting(): void {
        this.settingsPanel?.open();
    }

    /** 供模块入口复用主设置弹窗：打开并切到指定页，不再叠第二个设置框 */
    public openSettingsPage(id: string): void {
        if (!this.settingsPanel) return;
        this.settingsPanel.openPage(id);
    }

    /** 供设置页签宿主（含分离窗口）取当前窗口的 SettingsPanel */
    public getSettingsPanel(): SettingsPanel | undefined {
        return this.settingsPanel;
    }

    /** 代码块渲染设置(外观/规则/数据源三块)装配为单个设置页 */
    private addCodeRenderSettingsPage(): void {
        if (!this.settingsPanel) return;
        const blocks = buildCodeRenderSettingPages(this);
        const host = document.createElement("div");
        host.className = "syfe-set__page";
        for (const b of blocks) {
            const wrap = document.createElement("div");
            wrap.className = "syfe-set__block";
            wrap.dataset.tags = `${b.label} ${b.desc}`.toLowerCase();
            const head = document.createElement("div");
            head.className = "syfe-set__blocktitle";
            head.textContent = b.label;
            wrap.appendChild(head);
            if (b.desc) {
                const desc = document.createElement("div");
                desc.className = "syfe-set__blockdesc";
                desc.textContent = b.desc;
                wrap.appendChild(desc);
            }
            wrap.appendChild(b.buildEl());
            host.appendChild(wrap);
        }
        this.settingsPanel.addPage({id: "codeRender", label: "代码块渲染", build: () => host});
    }
    private searchMaxSizeInput?: HTMLInputElement;
    private searchWeightRulesInput?: HTMLTextAreaElement;
    private fileTreeRootInput?: HTMLInputElement;
    // 库外存储根目录（留空 = E:/HOME/Runtime/SiYuan；<根>/<工作空间名>/<功能文件夹>）
    private externalStorageRootInput?: HTMLInputElement;
    // 全局搜索服务地址(Everything 文件名 / AnyTXT 全文)
    private searchEverythingUrlInput?: HTMLInputElement;
    private searchAnytxtUrlInput?: HTMLInputElement;
    // 统一搜索行为（对齐 Omnisearch）
    private searchDownrankFoldersInput?: HTMLInputElement;
    private searchRecencyBoostSelect?: HTMLSelectElement;
    private searchFuzzinessSelect?: HTMLSelectElement;
    private searchIgnoreDiacriticsInput?: HTMLInputElement;
    private searchShowPreviousResultsInput?: HTMLInputElement;
    private searchVimNavigationInput?: HTMLInputElement;
    private searchHighlightMatchesInput?: HTMLInputElement;
    private searchShowExcerptInput?: HTMLInputElement;
    private terminalBackendSelect?: HTMLSelectElement;
    private terminalServerUrlInput?: HTMLInputElement;
    private siyuanWorkspacePathInput?: HTMLInputElement;
    private terminalShellSelect?: HTMLSelectElement;
    private terminalShowStatusBarInput?: HTMLInputElement;
    private terminalFontSizeInput?: HTMLInputElement;
    private terminalFontFamilyInput?: HTMLInputElement;
    private terminalCursorStyleSelect?: HTMLSelectElement;
    private terminalCursorBlinkInput?: HTMLInputElement;
    private terminalScrollbackInput?: HTMLInputElement;
    private terminalThemeSelect?: HTMLSelectElement;
    private drawioPreviewClickSelect?: HTMLSelectElement;
    private drawioEditorSourceSelect?: HTMLSelectElement;
    private drawioCustomUrlInput?: HTMLInputElement;
    private drawioReadonlyViewInput?: HTMLInputElement;
    private drawioPreviewAlignSelect?: HTMLSelectElement;
    private drawioFollowThemeInput?: HTMLInputElement;
    private drawioShowLibrariesInput?: HTMLInputElement;
    private drawioEditButtonSelect?: HTMLSelectElement;
    private drawioNewLocationSelect?: HTMLSelectElement;
    private drawioNewFormatSelect?: HTMLSelectElement;
    private drawioFixedFolderInput?: HTMLInputElement;
    private drawioPngScaleSelect?: HTMLSelectElement;
    private terminalRestoreHistoryInput?: HTMLInputElement;
    private terminalShowTitlePrefixInput?: HTMLInputElement;
    private terminalRightClickSelect?: HTMLSelectElement;
    private colorThemeSelect?: HTMLSelectElement;
    private iconThemeSelect?: HTMLSelectElement;
    // 顶栏「扩展市场」图标:元素引用(显隐控制)+ 设置面板开关
    private marketTopBarIconEl?: HTMLElement;
    private marketTopBarIconInput?: HTMLInputElement;
    // 顶栏「消息中心」图标 + 未读数角标
    private messageTopBarIconEl?: HTMLElement;
    private messageBadgeUnsubscribe?: () => void;
    // 顶栏「习惯与目标」图标(显隐跟随 plannerEnabled)
    private plannerTopBarIconEl?: HTMLElement;
    // 顶栏滚动快捷按钮（回到顶部 / 跳到底部；显隐跟随 scrollingRibbonButtons）
    private scrollTopTopBarIconEl?: HTMLElement;
    private scrollBottomTopBarIconEl?: HTMLElement;
    // 顶栏「OneDrive 同步」图标:点击弹出同步任务快捷菜单
    private odTopBarIconEl?: HTMLElement;
    private odSyncOnStartupInput?: HTMLInputElement;
    private odMobileStatusInput?: HTMLInputElement;
    private syncHistoryKeepDaysInput?: HTMLInputElement;
    private syncHistoryMaxMBInput?: HTMLInputElement;
    private syncHistoryMaxEntryMBInput?: HTMLInputElement;
    private syncScopeInputs: Partial<Record<keyof SyncScope, HTMLInputElement>> = {};
    private syncProfiles: SyncContentProfile[] = [];
    private syncProfileId = "";
    private syncProfileSelect?: HTMLSelectElement;
    private syncProfileSummaryEl?: HTMLElement;
    private mobileKeepScreenAwakeInput?: HTMLInputElement;
    // 习惯与目标(并入自 siyuan-planner)总开关
    private plannerEnabledInput?: HTMLInputElement;
    // planner 细分设置控件(键见 buildSettingItems 的 plannerSpec;变更即时写 planner.json)
    private plannerControls: Record<string, HTMLInputElement | HTMLSelectElement> = {};
    private markdownModeSelect?: HTMLSelectElement;
    // Markdown 编辑器引擎下拉(vditor 所见即所得 / cm6 源码编辑)
    private markdownEditorSelect?: HTMLSelectElement;
    private markdownReadingEngineSelect?: HTMLSelectElement;
    private cm6FoldAnywhereInput?: HTMLInputElement;
    private cm6FoldStartMarkerInput?: HTMLInputElement;
    private cm6FoldEndMarkerInput?: HTMLInputElement;
    private cm6FoldLineStartMarkerInput?: HTMLInputElement;
    private cm6FoldLineEndMarkerInput?: HTMLInputElement;
    private cm6FoldAutoFoldInput?: HTMLInputElement;
    private cm6FoldRememberStateInput?: HTMLInputElement;
    private gitLineAuthoringInput?: HTMLInputElement;
    private gitEditorSignsInput?: HTMLInputElement;
    private gitAutoBackupMinutesInput?: HTMLInputElement;
    private gitAutoBackupRootInput?: HTMLInputElement;
    private gitAutoBackupMessageInput?: HTMLInputElement;
    private gitAutoPullStartupInput?: HTMLInputElement;
    private gitUpdateSubmodulesInput?: HTMLInputElement;
    private gitSubmoduleRecurseCheckoutInput?: HTMLInputElement;
    private gitLimitToVaultInput?: HTMLInputElement;
    private hoverEditorInput?: HTMLInputElement;
    private hoverEditorTriggerDelayInput?: HTMLInputElement;
    private hoverEditorCloseDelayInput?: HTMLInputElement;
    private hoverEditorAutoPinInput?: HTMLSelectElement;
    private hoverEditorInitialWidthInput?: HTMLInputElement;
    private hoverEditorInitialHeightInput?: HTMLInputElement;
    private hoverEditorAutoFocusInput?: HTMLInputElement;
    private hoverEditorRollDownInput?: HTMLInputElement;
    private hoverEditorTriggerEmbedsInput?: HTMLInputElement;
    private hoverEditorTriggerHeadingsInput?: HTMLInputElement;
    private hoverEditorTriggerBlocksInput?: HTMLInputElement;
    private hoverEditorTriggerFootnotesInput?: HTMLInputElement;
    private hoverEditorImageZoomInput?: HTMLInputElement;
    private cm6ChineseWordSelectInput?: HTMLInputElement;
    private cm6ChineseWordMoveInput?: HTMLInputElement;
    private cm6ChineseWordDictInput?: HTMLInputElement;
    private codeEmbedsInput?: HTMLInputElement;
    private codeTagSearchInput?: HTMLInputElement;
    private codeHoverPreviewInput?: HTMLInputElement;
    private codeShowPathInEmbedInput?: HTMLInputElement;
    private codeImportFolderInput?: HTMLInputElement;
    private codeImportRespectGitignoreInput?: HTMLInputElement;
    private tracetimeBlocksInput?: HTMLInputElement;
    private cm6CenteredCursorInput?: HTMLInputElement;
    private cm6CenteredCursorRadiusInput?: HTMLInputElement;
    private cm6CenteredCursorSmoothnessInput?: HTMLInputElement;
    private cm6CenteredCursorInstantEditInput?: HTMLInputElement;
    private cm6CenteredCursorMouseInput?: HTMLInputElement;
    private cm6CenteredCursorSelectionInput?: HTMLInputElement;
    private syncEmbedsEditableInput?: HTMLInputElement;
    private syncEmbedsShowTitleInput?: HTMLInputElement;
    private syncEmbedsCalloutInput?: HTMLInputElement;
    private syncEmbedsCollapsePropsInput?: HTMLInputElement;
    private syncEmbedsHeightInput?: HTMLInputElement;
    private syncEmbedsMaxHeightInput?: HTMLInputElement;
    private syncEmbedsGapInput?: HTMLInputElement;
    private syncEmbedsAutoRefreshInput?: HTMLInputElement;
    private syncEmbedsShowFocusHighlightInput?: HTMLInputElement;
    private syncEmbedsShowHeaderHintsInput?: HTMLInputElement;
    private syncEmbedsLazyLoadThresholdSelect?: HTMLSelectElement;
    private syncEmbedsCommandInterceptionInput?: HTMLInputElement;
    private syncEmbedsHideLinkedMentionsInput?: HTMLInputElement;
    private syncEmbedsDebugModeInput?: HTMLInputElement;
    private syncEmbedsResetBtn?: HTMLButtonElement;
    private scrollingButtonsSelect?: HTMLSelectElement;
    private scrollingReadingKeysInput?: HTMLInputElement;
    private scrollingLineLengthEnabledInput?: HTMLInputElement;
    private scrollingLineLengthInput?: HTMLInputElement;
    private scrollingScrollbarModeSelect?: HTMLSelectElement;
    private scrollingFileTreeHorizontalInput?: HTMLInputElement;
    private scrollingCodeBlockScrollInput?: HTMLInputElement;
    private scrollingMathJaxScrollInput?: HTMLInputElement;
    private scrollingRibbonButtonsInput?: HTMLInputElement;
    private scrollingRestoreModeSelect?: HTMLSelectElement;
    private scrollingRestoreDelayInput?: HTMLInputElement;
    private scrollingRestoreInitialOnlyInput?: HTMLInputElement;
    private scrollingRememberSaveOnExitInput?: HTMLInputElement;
    private scrollingRememberLimitInput?: HTMLInputElement;
    private scrollingRememberKeepOldestInput?: HTMLInputElement;
    private scrollingRestorePdfInput?: HTMLInputElement;
    private gitConflictOursColorInput?: HTMLInputElement;
    private gitConflictBaseColorInput?: HTMLInputElement;
    private gitConflictTheirsColorInput?: HTMLInputElement;
    private cm6FormatToolbarInput?: HTMLInputElement;
    private cm6GutterOpacityInput?: HTMLInputElement;
    private cm6HighlightActiveLineInput?: HTMLInputElement;
    private newTabReplacePlusInput?: HTMLInputElement;
    private openHomeOnStartupInput?: HTMLInputElement;
    private startTabTitleInput?: HTMLInputElement;
    private scriptMenuFolderInput?: HTMLInputElement;
    private startSearchBlocksInput?: HTMLInputElement;
    private startSearchWebUrlInput?: HTMLInputElement;
    private lanSyncEnabledInput?: HTMLInputElement;
    private lanLinksInfoEl?: HTMLElement;
    private daemonAutoStartInput?: HTMLInputElement;
    private daemonShowTrayHotkeysInput?: HTMLInputElement;
    private lanSyncPortInput?: HTMLInputElement;
    private lanSyncListenHostInput?: HTMLInputElement;
    private lanSyncDeviceNameInput?: HTMLInputElement;
    private lanSyncInfoEl?: HTMLElement;
    private lanSyncTokenInput?: HTMLInputElement;
    private lanTempReceiveDirInput?: HTMLInputElement;
    private lanTempOverwriteInput?: HTMLInputElement;
    private lanTempAutoAcceptFavoritesOnlyInput?: HTMLInputElement;
    private lanTempReceivePinInput?: HTMLInputElement;
    private lanTempCreateChecksumsInput?: HTMLInputElement;
    private lanTempVerifyChecksumsInput?: HTMLInputElement;
    private lanTempSaveHistoryInput?: HTMLInputElement;
    private lanTempLocalSendCompatInput?: HTMLInputElement;
    private lanTempAutoFinishInput?: HTMLInputElement;
    private lanSyncOnStartupInput?: HTMLInputElement;
    private lanSyncAutoMinutesInput?: HTMLInputElement;
    private lanSyncAutoSwitchInput?: HTMLInputElement;
    private lanSyncAutoConnectInput?: HTMLInputElement;
    private lanSyncForceModeInput?: HTMLSelectElement;
    private lanSyncMaxFolderConcurrencyInput?: HTMLInputElement;
    private lanSyncProgressIntervalSecInput?: HTMLInputElement;
    private lanSyncMaxSendKbpsInput?: HTMLInputElement;
    private lanSyncMaxRecvKbpsInput?: HTMLInputElement;
    private lanSyncLimitBandwidthInLanInput?: HTMLInputElement;
    private lanSyncReconnectIntervalSecInput?: HTMLInputElement;
    private lanSyncMaxConcurrentIncomingMbInput?: HTMLInputElement;
    private lanSyncAlwaysLocalNetsInput?: HTMLInputElement;
    private lanSyncMinHomeDiskFreeInput?: HTMLInputElement;
    private lanSyncOverwriteRemoteDevNamesInput?: HTMLInputElement;
    private lanSyncBackupPasswordInput?: HTMLInputElement;
    private lanSyncBackupDirInput?: HTMLInputElement;
    private lanSyncAuditEnabledInput?: HTMLInputElement;
    private lanSyncAuditFileInput?: HTMLInputElement;
    private lanSyncVerboseLogInput?: HTMLInputElement;
    private lanSyncDebugFacilitiesInput?: HTMLInputElement;
    private lanSyncLowPriorityInput?: HTMLInputElement;
    private lanSyncShowExactTimesInput?: HTMLInputElement;
    private lanSyncRunConditionsEnabledInput?: HTMLInputElement;
    private lanSyncRunWifiOnlyInput?: HTMLInputElement;
    private lanSyncRunAllowMobileDataInput?: HTMLInputElement;
    private lanSyncRunAllowMeteredWifiInput?: HTMLInputElement;
    private lanSyncRunAllowRoamingInput?: HTMLInputElement;
    private lanSyncRunUseWifiWhitelistInput?: HTMLInputElement;
    private lanSyncRunWifiWhitelistInput?: HTMLInputElement;
    private lanSyncKnownWifiListEl?: HTMLElement;
    private lanSyncKnownWifiStatusEl?: HTMLElement;
    private lanSyncKnownWifiRefreshBtn?: HTMLButtonElement;
    private lanSyncRunPowerSourceInput?: HTMLSelectElement;
    private lanSyncRunMinBatteryPctInput?: HTMLInputElement;
    private lanSyncRunRespectBatterySavingInput?: HTMLInputElement;
    private lanSyncRunRespectMasterSyncInput?: HTMLInputElement;
    private lanSyncRunAllowFlightModeInput?: HTMLInputElement;
    private lanSyncRunTimeScheduleInput?: HTMLInputElement;
    private lanSyncRunSyncDurationMinInput?: HTMLInputElement;
    private lanSyncRunSleepIntervalMinInput?: HTMLInputElement;
    private lanDiscoveryEnabledInput?: HTMLInputElement;
    private lanDiscoveryPortInput?: HTMLInputElement;
    private lanDiscoveryIntervalSecInput?: HTMLInputElement;
    private lanDiscoveryMulticastInput?: HTMLInputElement;
    private lanDiscoveryMulticastAddrInput?: HTMLInputElement;
    private lanSyncMobileMaxInput?: HTMLSelectElement;
    private syncIgnorePathInput?: HTMLInputElement;
    private lanSyncAgentEnabledInput?: HTMLInputElement;
    private lanSyncAgentUrlInput?: HTMLInputElement;
    private lanSyncAgentTokenInput?: HTMLInputElement;
    private lanSyncAgentDeviceInput?: HTMLInputElement;
    private newTabShowPinnedInput?: HTMLInputElement;
    private newTabShowRecentInput?: HTMLInputElement;
    private newTabShowFavoritesInput?: HTMLInputElement;
    private newTabShowPlannerInput?: HTMLInputElement;
    private newTabShowDashboardInput?: HTMLInputElement;
    private deleteCleanupInput?: HTMLInputElement;
    private emptyFolderBehaviorSelect?: HTMLSelectElement;
    private deleteEmptyNoteFoldersInput?: HTMLInputElement;
    private shouldRenameAttachmentFolderInput?: HTMLInputElement;
    private shouldRenameAttachmentFilesInput?: HTMLInputElement;
    private shouldUpdateFileNameAliasesInput?: HTMLInputElement;
    private shouldDeleteConflictingAttachmentsInput?: HTMLInputElement;
    private shouldRescueSharedAttachmentsInput?: HTMLInputElement;
    private rescueSharedAttachmentModeSelect?: HTMLSelectElement;
    private notePrioritiesInput?: HTMLTextAreaElement;
    private renameDeleteScopeIncludeInput?: HTMLInputElement;
    private renameDeleteScopeExcludeInput?: HTMLInputElement;
    private deleteCleanupAttachmentEndingsInput?: HTMLInputElement;
    private deleteCleanupAttachmentPropertiesInput?: HTMLInputElement;
    // 自动快照:开关 + 间隔小时
    private snapshotAutoInput?: HTMLInputElement;
    private snapshotAutoHoursInput?: HTMLInputElement;
    private timeMachineGitPathInput?: HTMLInputElement;
    private timeMachineIgnoredConflictsInfo?: HTMLElement;
    private snapshotTimer?: number;
    private newTabSectionOrderInput?: HTMLInputElement;
    private newTabItemSortSelect?: HTMLSelectElement;
    private newTabPlannerOrderInput?: HTMLInputElement;
    private docPropertiesShowInDocInput?: HTMLInputElement;
    private docPropertiesHiddenInPageInput?: HTMLInputElement;
    private docPropertiesSchemaInput?: HTMLTextAreaElement;
    // 导入 md 到思源时,是否在文档顶部插入源文件资源引述块
    private importMdSourceAssetInput?: HTMLInputElement;
    // 双链扫描:所有文本文件作为链接源(关=仅 Markdown)
    private backlinkScanAllTextInput?: HTMLInputElement;
    // 思源文档 [[: 双链补全(关=只有思源原生 [[ 文档/块引用)
    private docWikilinkHintInput?: HTMLInputElement;
    // 思源块只读预览([[ 混合候选 + siyuan://blocks 链接卡片)
    private siyuanBlockPreviewInput?: HTMLInputElement;
    // 思源块预览卡片最大高度(0 = 不限制)
    private siyuanBlockPreviewMaxHeightInput?: HTMLInputElement;
    // 思源块引用插入格式(markdown 链接 / 双链)
    private siyuanBlockRefFormatSelect?: HTMLSelectElement;
    // 双链文件名索引的白/黑名单(多行规则文本,支持正则)
    private indexWhitelistInput?: HTMLTextAreaElement;
    private indexBlacklistInput?: HTMLTextAreaElement;
    // 双链:隐藏编辑区面板开关 + 扫描独立白/黑名单
    private backlinkPanelHiddenInput?: HTMLInputElement;
    private backlinkScanWhitelistInput?: HTMLTextAreaElement;
    private backlinkScanBlacklistInput?: HTMLTextAreaElement;
    // AI 图片索引:后台自动识图开关 + 只识别新图 + 白/黑名单
    private imageAutoIndexInput?: HTMLInputElement;
    private imageAutoIndexOnlyNewInput?: HTMLInputElement;
    private imageAutoIndexWhitelistInput?: HTMLTextAreaElement;
    private imageAutoIndexBlacklistInput?: HTMLTextAreaElement;
    private imageAiPromptInput?: HTMLTextAreaElement;
    private imageAiAutoClearCacheInput?: HTMLInputElement;
    // 接管思源文档内文件打开:模式下拉 + 扩展名白名单
    private docOpenTakeoverSelect?: HTMLSelectElement;
    private docOpenTakeoverExtsInput?: HTMLInputElement;
    // 表格格式化是否填充列宽（Advanced Tables「Pad cell width using spaces」）
    private tableFormatPadCellsInput?: HTMLInputElement;
    // 右键「新建思源文档」:目标笔记本下拉 + 子路径 + 父文档 + 文件同名开关
    private newDocNotebookSelect?: HTMLSelectElement;
    private newDocSubPathInput?: HTMLInputElement;
    private newDocParentInput?: HTMLInputElement;
    private docLinkSameNameSelect?: HTMLSelectElement;
    private newDocSameNameInput?: HTMLInputElement;
    // 日志流(Journals):目标笔记本 + 目录 + 日期格式
    private journalNotebookSelect?: HTMLSelectElement;
    private journalSubPathInput?: HTMLInputElement;
    private journalDateFormatSelect?: HTMLSelectElement;
    // 文件右键挂载思源文档的落点(文件下 / 所在文件夹下)
    private fileMountTargetSelect?: HTMLSelectElement;
    // 插件库「取消同步」时对已绑定 Git 远端的处理方式
    private libraryUnlinkModeSelect?: HTMLSelectElement;
    private _unregisterDocOpenTakeover?: () => void;
    // 文档右键「引用的外部文件」的 window 监听注销(正文入口走 eventBus 无需处理)
    private _unregisterDocExternalFiles?: () => void;
    // 顶部「+」劫持的 document 监听注销(不摘的话禁用插件后「+」仍被旧监听接管)
    private _unregisterNewTabHijack?: () => void;
    // 文档内 obsidian://advanced-uri 链接捕获注销
    private _unregisterAdvancedUri?: () => void;
    // 切换思源文档后刷新文件树的防抖 timer(见 switch-protyle 监听)
    private _docSwitchRefreshTimer?: number;
    // 全局阅读模式:Markdown 默认只读打开
    private globalReadingModeInput?: HTMLInputElement;
    // 移动端默认禁用编辑(仅移动端全屏编辑器生效)
    private mobileDefaultReadOnlyInput?: HTMLInputElement;
    // 版本控制:每文件保留的历史版本条数
    private versionKeepCountInput?: HTMLInputElement;
    private versionAutoSaveMinutesInput?: HTMLInputElement;
    private versionMaxAutoVersionsInput?: HTMLInputElement;
    private versionAllowedExtensionsInput?: HTMLInputElement;
    private versionSnapshotOnCloseInput?: HTMLInputElement;
    private versionOnWriteEnabledInput?: HTMLInputElement;
    private versionMaxOnWriteVersionsInput?: HTMLInputElement;
    // 删除方式:插件回收站 / 系统回收站(没有"直接删除"选项)
    private deleteModeSelect?: HTMLSelectElement;
    // 音视频播放器自定义快捷键(点击输入框后按键录入)
    private mediaHotkeyMarkInput?: HTMLInputElement;
    private mediaHotkeyInsertInput?: HTMLInputElement;
    // 默认运行内核(代码块/代码文件/ipynb 共用的全局兜底)
    private kernelDefaultSelect?: HTMLSelectElement;
    // 内置 Python 内核解释器环境(conda/venv/系统)与 Notebook 换行
    private builtinPythonEnvSelect?: HTMLSelectElement;
    private builtinPythonPathInput?: HTMLInputElement;
    private builtinPythonRescanBtn?: HTMLButtonElement;
    private notebookWrapInput?: HTMLInputElement;
    // 引用关系树(移植自 siyuan-virtual-tree)
    private mountTreeRelationEnabledInput?: HTMLInputElement;
    private mountTreeRelationSortSelect?: HTMLSelectElement;
    private mountTreeRelationWeightInput?: HTMLInputElement;
    private mountTreeRelationPhysicalInput?: HTMLInputElement;
    private mountTreeRelationCaseInput?: HTMLInputElement;
    private mountTreeRelationDepthInput?: HTMLInputElement;
    private mountTreeRelationNodesInput?: HTMLInputElement;
    private mountTreeRelationExpandInput?: HTMLInputElement;
    // 属性挂载(文档属性 parent/children 关系直接挂进虚拟文档树)
    private mountTreePropertyMountInput?: HTMLInputElement;
    private mountTreePropertyParentPropsInput?: HTMLInputElement;
    private mountTreePropertyChildPropsInput?: HTMLInputElement;
    private mountTreePropertyKeyPropsInput?: HTMLInputElement;
    private mountTreeCustomPopupInput?: HTMLInputElement;
    private mountTreeHoverPreviewInput?: HTMLInputElement;
    private mountTreeHoverPreviewContentInput?: HTMLInputElement;
    private mountTreePlaceholderInput?: HTMLInputElement;
    private mountTreeClickBehaviorSelect?: HTMLSelectElement;
    // 文档面包屑(并入自 fake-doc-breadcrumb)总开关
    private fakeDocBreadcrumbEnabledInput?: HTMLInputElement;
    // 文档面包屑细分设置控件(键 = 模块设置键,见 buildSettingItems 的 fdbSpec)
    private fdbControls: Record<string, HTMLInputElement | HTMLSelectElement> = {};
    // 文档层级导航
    private docHierarchyNavEnabledInput?: HTMLInputElement;
    private docHierarchyNavSectionInputs: Array<{key: HnSectionKey; input: HTMLInputElement}> = [];
    private docHierarchyNavMaxCountInput?: HTMLInputElement;
    private docHierarchyNavNameLengthInput?: HTMLInputElement;
    private docHierarchyNavHideEmptyInput?: HTMLInputElement;
    private docHierarchyNavShowIconsInput?: HTMLInputElement;
    private docHierarchyNavMaxHeightInput?: HTMLInputElement;

    /**
     * 清掉失效的 dock 状态记录。
     *
     * 思源把插件 dock 的显隐/位置/顺序存在 `window.siyuan.storage["local-plugin-docks"]`
     * (落盘 `data/storage/local.json`),键形如 `<插件名><dockType>`。
     * **插件改名或卸载后,旧条目不会自动清理** —— 它们会和新条目占同一个 index/position 槽位,
     * dock 栏重建时两套交替生效,表现为侧栏图标来回跳(2026-10-13 实测)。
     * 更隐蔽的是:插件改名后,旧条目的 `<插件名><type>` 键会**漂移到新插件名下**
     * (旧 `siyuan-virtual-tree` 的 `virtual-tree-dock` 就是这么变成我们的僵尸条目的),
     * 所以不能只按"旧插件名"找,必须按**当前代码还注不注册这个 type** 来判定。
     *
     * 只改内存里的 storage,不落盘 —— 下次启动照样再清一遍,天然自愈,也不会触发写盘同步。
     * 必须在 addDock **之前**调用。
     */
    private pruneStalePluginDocks(): void {
        // 当前代码会注册的 dock type;文件 dock 即使默认不注册也保留(设置里可开)
        const registered = [
            DOCK_TYPE, RECENT_DOCK_TYPE, TAG_DOCK_TYPE, MOUNT_TREE_DOCK_TYPE, TERMINAL_DOCK_TYPE, PLANNER_DOCK_TYPE, PLANNER_CONTEXT_DOCK_TYPE, BACKLINK_DOCK_TYPE, DOC_PROPERTIES_DOCK_TYPE,
            OD_SYNC_DOCK_TYPE, LAN_SYNC_DOCK_TYPE, JOURNALS_DOCK_TYPE, SHARE_INBOX_DOCK_TYPE, DASH_CARD_DOCK_TYPE,
        ];
        // OneDrive 同步面板移动端也注册(移动端同样能跑自动/手动同步)
        // 浏览器面板只在总开关打开时才注册:关着却保留 docking 记录,重启后思源
        // 会反复尝试恢复三个不存在的 Dock;开启时则必须保留,否则书签/历史/下载
        // 三个面板会被当成“失效 dock”从布局里清掉。
        if (this.browserRuntimeActive) {
            registered.push(DOCK_BOOKMARKS, DOCK_HISTORY, DOCK_DOWNLOADS);
        }
        // 本插件用过的旧名字(改名前的命名空间,整个都该清);
        // siyuan-planner = 已并入的习惯与目标模块的独立插件期命名空间,它的 dock 记录一并清掉
        const legacyNames = ["siyuan-file-editor", "siyuan-planner", "siyuan-plugin-browser"];
        try {
            const storage = (window as any).siyuan?.storage?.["local-plugin-docks"];
            if (!storage || typeof storage !== "object") return;
            const valid = new Set(registered.map((t) => this.name + t));
            for (const ns of [this.name, ...legacyNames]) {
                const group = storage[ns];
                if (!group || typeof group !== "object") continue;
                let removed = 0;
                for (const key of Object.keys(group)) {
                    // 旧命名空间里的全部作废;当前命名空间里只保留还注册的 type
                    if (ns === this.name && valid.has(key)) continue;
                    delete group[key];
                    removed++;
                }
                if (ns !== this.name && Object.keys(group).length === 0) delete storage[ns];
                if (removed > 0) {
                    console.info(`[siyuan-virtual-tree] 清理 ${removed} 条失效 dock 记录(${ns})`);
                }
            }
        } catch {
            // storage 结构异常不影响插件加载
        }
    }

    /**
     * 一次性把「日志流」Dock 的默认状态改为收起。
     *
     * 0.5.63 之前 pruneStalePluginDocks 漏了 JOURNALS_DOCK_TYPE，插件每次启动
     * 都会把这条 dock 记录当僵尸删掉再以 show:true 重建，所以用户每次开思源
     * 右侧日志侧栏都会被强制拉开。修复后先保留记录，再把历史遗留的 show:true
     * 归零一次；之后用户手动开/关都会由思源自己持久化。
     */
    private async migrateJournalDockDefaultClosed(): Promise<void> {
        try {
            const marker = await this.loadData("journal-dock-default-closed") as {done?: boolean} | null;
            if (marker?.done) return;
            const storage = (window as any).siyuan?.storage?.["local-plugin-docks"];
            const entry = storage?.[this.name]?.[this.name + JOURNALS_DOCK_TYPE];
            if (entry && entry.show === true) {
                entry.show = false;
                await fetchSyncPost("/api/storage/setLocalStorageVal", {
                    key: "local-plugin-docks",
                    val: storage,
                    app: "",
                });
            }
            await this.saveData("journal-dock-default-closed", {done: true, at: Date.now()});
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 修正日志侧栏默认展开状态失败:", e);
        }
    }

    /**
     * 注册 Dock,但**只注册一次**。
     *
     * 多窗口(文档在新窗口打开)时插件会被反复加载,每次 onload 都走一遍 addDock ——
     * 而卸载时思源并不会把上一轮的 dock 项从侧栏摘掉,于是侧栏里会短暂出现两套图标,
     * dock 栏重建的瞬间图标集合在两个状态之间来回切,表现为「虚拟文档树图标跳动」。
     * 注册前先查 DOM:dock 项已经在栏上就跳过,保证图标集合恒定。
     */
    private addDockOnce(cfg: any): void {
        const type = String(cfg?.type || "");
        if (type) {
            // 记录原始 Dock 配置，供首页「插件视图」卡片把该侧栏视图重新挂载成一个内嵌实例。
            try {
                const registry = ((this as any).__syfeDockConfigs ||= {}) as Record<string, any>;
                registry[type] = cfg;
            } catch { /* ignore */ }
        }
        if (type) {
            // 思源的 dock 项 data-type 有两种形态:裸 type 与 <插件名><type>,都查一遍
            const sel = `.dock__item[data-type="${type}"], .dock__item[data-type="${this.name}${type}"]`;
            try {
                if (document.querySelector(sel)) return;
            } catch {
                // 选择器异常不影响注册
            }
        }
        this.addDock(asSiyuanCustom(cfg));
    }

    /**
     * 移动端注册链。
     *
     * 只注册移动端真正可用的东西:dock 是官方支持的插件载体(思源 plugin/index.ts
     * 的 MOBILE 分支会走 MobileCustom),Dialog 可全屏,Command 无门禁。
     * 页签系统(addTab/openTab)、Monaco、终端、Python LSP、Protyle 正文注入
     * 全部跳过 —— 它们在移动端要么空实现要么没有 Node。
     * 文件打开改走 tabs/mobile-open.ts 的全屏 Dialog。
     */
    private onloadMobile(): void {
        this.pruneStalePluginDocks();
        // 保存快照与删除方式:移动端编辑同样要落历史版本、同样受删除方式约束
        void initFileVersions(this).then(() => configureVersionAutoSave(this as any));
        this.applyVersionControlSettings();
        setTrashMode(this.config.deleteMode || "plugin");
        syncCm6StyleVars(this.config);
        applyScrollingPreferences(this.config);

        this.addDockOnce(createRecentDockConfig(this as any));
        this.addDockOnce(createTagDockConfig(this as any));
        // 侧边栏「分享收件箱」:其他 App 分享进思源的附件集中查看/导入
        this.addDockOnce(createShareInboxDockConfig(this as any));
        // 侧边栏「卡片」面板：可切换任意看板卡片
        this.addDockOnce(createDashCardDockConfig(this as any));
        onDispose(installDashCardDockBridge(this));
        this.addDockOnce(createMountTreeDockConfig(this as any));
        // 侧边栏「日志流」面板(思源原生文档按日期组成的连续日志流)
        this.addDockOnce(createJournalsDockConfig(this as any));
        this.addDockOnce(createBacklinkDockConfig(this as any));
        this.addDockOnce(createDocPropertiesDockConfig(this as any));
        // 属性挂载图标已并入虚拟文档树，不再注册独立视图图标
        // OneDrive 同步面板:移动端同样注册，自动/手动同步与桌面共用同一套引擎
        try {
            this.addDockOnce(createOdSyncDockConfig(this as any));
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 移动端注册 OneDrive 同步面板失败:", e);
        }
        try {
            this.addDockOnce(createLanSyncDockConfig(this as any));
            try { this.addIcons(LAN_TRANSFER_ICON_SVG); } catch { /* 忽略 */ }
            this.addDockOnce(createLanTransferDockConfig(this as any));
            try { this.addIcons(LAN_DEVICES_ICON_SVG); } catch { /* 忽略 */ }
            this.addDockOnce(createLanDevicesDockConfig(this as any));
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 移动端注册局域网同步/收发面板失败:", e);
        }
        // 移动端没有状态栏:浮标默认关闭,设置 → OneDrive →「移动端同步状态浮标」开启后才创建
        try {
            if (this.config.odMobileStatusEnabled === true) {
                initOdMobileStatus(this);
            } else {
                disposeOdMobileStatus();
            }
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 移动端 OneDrive 状态浮标初始化失败:", e);
        }
        try {
            initScreenAwake(this.config.mobileKeepScreenAwake === true);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 移动端屏幕常亮初始化失败:", e);
        }
        initDocProperties(this as any);

        onDidSaveModel((path) => {
            invalidateBacklinkSource(path);
            emitBacklinkRefresh(path, {kind: "save"});
        });
        // 新建/删除/改名/移动/同步落盘后,双链索引与短链文件名索引一起失效,
        // 所有打开的双链面板(包括其他窗口)自动重扫
        const onBacklinkFilesChanged = () => {
            clearBacklinkCache(true);
            emitBacklinkRefreshAll();
        };
        window.addEventListener("syfe:files-changed", onBacklinkFilesChanged);
        onDispose(() => window.removeEventListener("syfe:files-changed", onBacklinkFilesChanged));

        // 图标主题切换后重绘文件树;页签头图标在移动端不存在,不刷
        const onIconThemeChanged = () => this.refreshFileTrees();
        window.addEventListener(ICON_THEME_CHANGED_EVENT, onIconThemeChanged);
        onDispose(() => window.removeEventListener(ICON_THEME_CHANGED_EVENT, onIconThemeChanged));

        this.addCommand({
            langKey: "globalSearch",
            hotkey: "",
            callback: () => this.openSearch(WORKSPACE_ROOT),
        });
        // 移动端也要能从命令面板直接打开 OneDrive 同步面板
        this.addCommand({
            langKey: "oneDriveSyncPanel",
            hotkey: "",
            callback: () => this.openOdSyncPanel(),
        });
        // 命令:打开 OneDrive 总历史(按修改时间列文件,点开查看单文件 Graph 版本)
        this.addCommand({
            langKey: "openOneDriveHistory",
            hotkey: "",
            callback: () => openOneDriveHistoryBrowser(this, "onedrive:///", true),
        });
        this.addCommand({
            langKey: "shareInbox",
            hotkey: "",
            callback: () => openShareInboxDialog(this),
        });
        // 屏幕常亮是移动端独立开关,放进命令面板方便随时切换,不必每次进设置
        this.addCommand({
            langKey: "toggleMobileScreenAwake",
            hotkey: "",
            callback: () => this.toggleMobileScreenAwake(),
        });

        this.settingsPanel = createSettingsPanel({
            title: "虚拟文档树 设置",
            onOpen: () => this.syncSettingUI(),
            onSave: () => this.saveSettings(),
            onOpenTab: () => {
                this.settingsPanel?.close();
                void openSettingsTab(this);
            },
            onOpenWindow: () => {
                this.settingsPanel?.close();
                void openSettingsWindow(this);
            },
        });
        this.buildSettingItems();
        // 移动端也要接管文档内链接:否则从行号复制的 gitee://...?line=N
        // 会被思源当外部协议丢给系统,插件编辑器收不到、点不开文件。
        this._unregisterDocOpenTakeover = registerDocOpenTakeover(this as any, () => ({
            mode: this.config.docOpenTakeover || "off",
            exts: this.config.docOpenTakeoverExts || "",
            takeoverSplitOpen: this.config.takeoverSplitOpen === true,
        }));
        // startThemeSync 驱动的是 Monaco 主题,移动端没有 Monaco 编辑器,不启动
    }

    async onload(): Promise<void> {
        try {
            (this as any).__syfeBootStartedAt = performance.now();
        } catch { /* ignore */ }
        try {
            startRuntimeWatchdog(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 启动运行看门狗失败:", e);
        }
        try {
            (window as any).__syfeTranscriptNoteMenu = {
                split: (range?: {from?: number; to?: number}) => this.openTranscriptLineSplit(range),
                merge: (range?: {from?: number; to?: number}) => this.openTranscriptMergeLines(range),
            };
        } catch {
            // 非浏览器宿主忽略
        }
        // 对齐参考模块的公开 API：app["latex-delimiter-renderer"].convertForObsidianRender
        try {
            const latexApi = {convertForObsidianRender, findMathDelimiters};
            (window as any).__syfeLatexDelimiterRenderer = latexApi;
            if (this.app) (this.app as any)["latex-delimiter-renderer"] = latexApi;
        } catch {
            // 非浏览器宿主忽略
        }
        // 页签工厂必须在任何 await 之前注册：思源恢复上次布局时会同步查找活动页签
        // 的模型工厂，注册晚了启动就会显示「此页签的插件暂不可用…」（原先是放到
        // 邮箱/网盘等初始化之后才 addTab）。真正的 init 由 deferredTabConfig 的闸门
        // 延后到下面各阶段完成后再执行，初始化时序不变。
        if (!isMobileFrontend()) {
            this.registerDeferredTabs();
            this.registerDialogFactories();
        }
        // 配置必须在 onload 早期就绪:浏览器总开关决定是否装配整份浏览器运行时
        // (页签/webview/Dock/扩展宿主/全局链接拦截),而 onLayoutReady 晚于布局
        // 恢复的页签初始化,那时才知道开关就来不及了。
        try {
            this.config = await loadConfig(this);
            configureLanSyncAudit({
                enabled: this.config?.lanSyncAuditEnabled === true,
                file: this.config?.lanSyncAuditFile,
                workspaceDir: String((window as any).siyuan?.config?.system?.workspaceDir || ""),
            });
            configureLanSyncVerboseLog(this.config?.lanSyncVerboseLog === true, this.config?.lanSyncDebugFacilities);
            setGitExecutableOverride(getTimeMachineGitPath());
            setTableFormatPadEnabled(this.config?.tableFormatPadCells !== false);
            configureChineseWordSegmentation({moveEnabled: this.config?.cm6ChineseWordMove !== false, customDict: String(this.config?.cm6ChineseWordDict || "")});
        } catch {
            this.config = {...DEFAULT_CONFIG};
            setTableFormatPadEnabled(true);
        }
        // 参考 Syncthing Android PREF_KNOWN_WIFI_SSIDS：运行时探测到 SSID 就累加到已知 Wi‑Fi 缓存
        setLanWifiSsidRecorder((ssid) => this.recordKnownLanWifiSsid(ssid));
        applyDrawioPreviewAlignment();
        // 内置 Python 内核环境偏好：选中的 conda/venv/自定义解释器需在任何内核启动前就绪
        try {
            configureBuiltinPython(loadBuiltinPythonPrefs());
        } catch {
            // 首次运行或环境异常时回到自动探测
        }
        // editing-toolbar 扩展配置提前载入缓存，工具条与配置浮层共享同一份内存态
        try {
            await loadEditingToolbarConfig(this as any);
        } catch { /* 首次运行无配置 */ }
        // Material 文件图标配置提前载入，首屏文件树/页签图标即按用户规则渲染
        try {
            await loadMaterialIconSettings(this as any);
        } catch { /* 首次运行无配置 */ }
        // 全局库外存储根目录接入运行态数据、版本历史、滚动位置与插件回收站
        configureLocalStateStorage(this);
        configureTrashStorage(this);
        // 联网搜索/外部文本请求复用模型管理中的显式 HTTP(S) 代理与排除列表（每次请求现读最新配置）
        configureWebSearchProxyResolver(async () => {
            const state = await loadModelHub(this as any);
            return {
                proxyUrl: state.proxyUrl,
                proxyBypass: state.proxyBypass,
                proxyCaPath: state.proxyCaPath,
                proxyClientCertPath: state.proxyClientCertPath,
                proxyClientKeyPath: state.proxyClientKeyPath,
            };
        });
        setGitLineAuthoringEnabled(this.config.gitLineAuthoring === true);
        setGitSignsEnabled(this.config.gitEditorSigns === true);
        applyGitConflictStyle(this.config);
        // 托盘命令信箱尽早挂上：冷启动期间点击托盘写入的命令会留在持久化队列里，
        // 等 onLayoutReady 后按游标只消费一次；若原生 require / 工作区尚未就绪，
        // attachDaemonUiCommands 会每秒重试，直到信箱真正挂上。
        try {
            this.attachDaemonUiCommands();
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 启动后台服务命令监听失败:", e);
        }
        // 换届自愈(与入口 banner 双保险):摘掉上一轮 bundle 残留的全局资源。
        disposeAllGlobal();
        // 连接方式:老配置(单套端口/令牌/隧道)在这里实例化成第一条链路,
        // 之后端口/令牌都从「当前激活的链路」读,换热点/换网段只需切换条目。
        try {
            const links = migrateLanLinks(this.config);
            if (links.links.length && !parseLanLinks(this.config?.lanLinks).links.length) {
                await saveLanLinks(this, links);
            } else if (links.links.length) {
                this.config = {...this.config, lanLinks: serializeLanLinks(links)};
            }
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 初始化连接方式失败:", e);
        }
        // 全局插件引用:局域网同步的服务端共享根/客户端令牌兜底都从这里读
        (window as any).syfePlugin = this;
        // Meta Bind 按钮动作宿主桥：打开笔记、执行插件命令、渲染模板统一走插件真实入口
        const onMetaBindHost = async (ev: Event) => {
            const detail = (ev as CustomEvent)?.detail;
            if (!detail?.id) return;
            const reply = (result: any) => window.dispatchEvent(new CustomEvent("syfe-metabind-host-reply", {detail: {id: detail.id, result}}));
            try {
                if (detail.action === "open") {
                    const path = normalizePath(String(detail.path || "").trim());
                    if (!path) throw new Error("打开路径不能为空");
                    openMarkdownTab(this as any, path);
                    reply({ok: true, path});
                    return;
                }
                if (detail.action === "runCommand") {
                    const query = String(detail.command || "").trim();
                    if (!query) throw new Error("命令 ID 不能为空");
                    const commands = listPluginCommands(this);
                    const lower = query.toLowerCase();
                    const found = commands.find(c => c.langKey === query)
                        || commands.find(c => c.langKey.toLowerCase() === lower)
                        || commands.find(c => c.name === query)
                        || commands.find(c => c.name.toLowerCase() === lower);
                    if (!found) throw new Error(`未找到命令：${query}`);
                    const ok = await runPluginCommand(this, found.langKey);
                    if (!ok) throw new Error(`命令执行失败：${query}`);
                    reply({ok: true});
                    return;
                }
                if (detail.action === "renderTemplate") {
                    const templatePath = normalizePath(String(detail.templatePath || "").trim());
                    const targetPath = normalizePath(String(detail.targetPath || "").trim());
                    if (!templatePath) throw new Error("模板路径不能为空");
                    if (!targetPath) throw new Error("目标笔记路径不能为空");
                    const text = await renderTemplateForQuickAdd(templatePath, this, targetPath);
                    reply({ok: true, text});
                    return;
                }
                throw new Error(`未知按钮宿主操作：${detail.action}`);
            } catch (e) {
                reply({ok: false, error: (e as Error)?.message || String(e)});
            }
        };
        window.addEventListener("syfe-metabind-host", onMetaBindHost as EventListener);
        onDispose(() => window.removeEventListener("syfe-metabind-host", onMetaBindHost as EventListener));
        // OneDrive 凭据/任务配置在移动端同样要读:移动端的 onloadMobile 分支
        // 不会走下面的桌面初始化;错过这一步，移动端会一直显示“未授权”。
        try {
            await initOneDriveStore(this);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 初始化 OneDrive 配置失败:", e);
        }
        // 设备隧道 agent 运行时:移动端作为"服务端角色"接入对端 server 的执行器装配
        // (隧道请求落本机内核 API;本机任务经 agent 注册为共享根)
        initLanSyncAgentRuntime({
            execOp: executeAgentOp,
            getRoots: () => agentOwnRoots(this.agentConfigNow().deviceId),
            onRemoteSynced: (rootId: string, ts: number) => {
                // 对端发起并完成同步后回传时间:更新本机共享任务的「上次同步」,
                // 否则移动端侧栏会一直显示「尚未同步」。
                const taskId = String(rootId).replace(/^agent:[^:]*:/, "");
                const tasks = parseLanSyncTasks(this.config?.lanSyncTasks);
                const hit = tasks.find(t => t.id === taskId);
                if (!hit || (Number(hit.lastSyncTs) || 0) >= ts) return;
                hit.lastSyncTs = ts;
                void saveLanSyncTasks(this, tasks).catch(e => {
                    console.warn("[siyuan-virtual-tree] 回写对端同步时间失败:", e);
                });
            },
        });
        // 移动端走独立的注册链:桌面 onload 里的 addTab / Monaco / 终端 / Python LSP
        // 在移动端要么空实现要么没有 Node,中途抛错会让思源跳过 kernelInit 与
        // onLayoutReady,连移动端官方支持的 dock 都注册不上(见 utils/platform.ts)。
        if (isMobileFrontend()) {
            // 移动端也要先把 OnlyOffice / 外观变量配置读进缓存：设置面板在
            // onloadMobile 里立即装配，不能再用默认值渲染或覆盖配置文件。
            try {
                await initOnlyOfficeSettings(this);
                await initStyleSettings(this);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 移动端初始化设置缓存失败:", e);
            }
            this.onloadMobile();
            // 设备隧道 agent:移动端重启后要能自己重连。之前只在桌面分支启动,
            // 手机上「作为设备接入」点开一次才连上,App 一重启隧道就断,桌面端
            // 再拉取只会看到「设备未连接」。
            try {
                if (this.agentConfigNow().enabled) startLanSyncAgent(this);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 移动端设备隧道启动失败:", e);
            }
            return;
        }
        // 浏览器能力（webview 多页签、扩展宿主、书签/历史/下载 Dock、网页摘录）
        // 原本是独立的 siyuan-plugin-browser；合并后仍由同一个插件实例装配。
        // **默认关**：只有设置里打开「启用网页浏览器」才会接管 window.open /
        // 外部链接、注册浏览器页签与三个 Dock；关着时这些一概不注册。
        this.browserRuntimeActive = this.config.browserEnabled === true;
        if (this.browserRuntimeActive) {
            try {
                await super.onload();
            } catch (e) {
                // 浏览器装配失败不能拖垮编辑器主体：降级为关闭并继续
                this.browserRuntimeActive = false;
                console.warn("[siyuan-virtual-tree] 浏览器运行时装配失败，已降级关闭:", e);
            }
        }
        // 设置/模型管理/浮层页签：工厂已在 onload 最开头注册，这里放行它们的 init
        // （分离窗口仍是最早可用的一批，晚于浏览器运行时装配）。
        this.releaseDeferredTabs("early");
        // 预热 Linter 配置缓存：Markdown 编辑器粘贴事件需要同步读取粘贴清理规则开关。
        void this.loadLinterConfig();
        // 预热每文件折叠状态缓存：Markdown CM6 编辑页签打开时需要恢复上次折叠区间
        void this.ensureFoldStateLoaded();
        // 可在分离窗口重建的浮层工厂已提前到 onload 开头注册（registerDialogFactories）。
        // 本插件浮层统一带 syfe- 类名；自动识别后补「页签」入口（原生浮层不碰）
        installDialogHostDecorator(this);
        // openWindow 会重建主窗口布局，源页签会先被恢复；等插件实例就绪后统一收掉。
        // 放在这里而不是页签 init 里，避免 this.data / window.syfePlugin 的时序竞争。
        if (!isDetachedSiYuanWindow()) {
            let dropTries = 0;
            const dropDetachedTabs = () => {
                const opened = (this.getOpenedTab?.() || {}) as Record<string, any[]>;
                for (const type of ["settingsPanel", "modelManager", "dialogHost"]) {
                    for (const item of opened[type] || []) {
                        if (!item?.data?.detached) continue;
                        const model = item.tab || item;
                        try {
                            model?.parent?.removeTab?.(model.id);
                        } catch {
                            // 下一轮再试
                        }
                    }
                }
                if (dropTries++ < 120) window.setTimeout(dropDetachedTabs, 500);
            };
            window.setTimeout(dropDetachedTabs, 800);
        }
        // 内置 TextMate 语法(python/js/ts 等官方语法接管着色,不依赖扩展)。
        // 放 onload 最前:布局恢复建模型之前就开始取语法,注册完成后对既有
        // 模型强制重分词(见 loadBuiltinGrammars)。内置先注册、扩展后注册 ——
        // 扩展自带同语言语法时自然覆盖内置
        void loadBuiltinGrammars();
        // 必须在注册 dock 之前:先把改名/卸载留下的僵尸 dock 记录摘掉,
        // 否则它们会和现役 dock 抢同一批 index/position 槽位(见方法注释)
        this.pruneStalePluginDocks();
        // 日志流侧栏曾因 dock 记录被误删而以 show:true 反复重建；启动时只归零一次，
        // 之后尊重用户手动开/关留下的持久化状态。
        await this.migrateJournalDockDefaultClosed();
        // 内核选择的持久化走插件存储(workspace 级),onload 注册
        registerKernelChoicePersistence({
            load: async () => {
                try {
                    return (await this.loadData("kernel-choices")) as Record<string, import("./utils/kernel/registry").KernelChoice> | null;
                } catch {
                    return null;
                }
            },
            save: async (data) => {
                try {
                    await this.saveData("kernel-choices", data);
                } catch {                    // ignore
                }
            },
        });
        // 渲染进程退出(关窗口/刷新)时同步清理内核:L杀进程 + 关 zmq 套接字。
        // 不做的话原生句柄随渲染进程异常卸载,实测触发 0xC0000409 崩溃,
        // 思源下次启动会弹安全模式确认框(20:44 / 21:46 两次崩溃均此模式)。
        const onBeforeUnload = () => {
            try { disposeAllKernelsSync(); } catch { /* ignore */ }
            try { stopPythonLanguageServer(); } catch { /* ignore */ }
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        onDispose(() => window.removeEventListener("beforeunload", onBeforeUnload));
        // 启动即加载持久化的内核选择。之前只有笔记本 Tab 会调 loadKernelChoices,
        // 代码块路径直接 getKernel(docKey) → choices 还是空的 → 永远拿到内置内核,
        // 用户选的 conda/Jupyter 环境对代码块完全无效(实测复现过)。
        void loadKernelChoices();
        setupMonaco(this.name);

        // 尽早注入插件磁盘目录,供终端的 node-pty 运行时定位预构建二进制
        // (目录 = 工作空间/data/plugins/<插件名>;PTY 检测依赖它,必须先于任何终端调用)
        try {
            const ws = (window as any).siyuan?.config?.system?.workspaceDir;
            if (ws) {
                (window as any).__SIYUAN_FILE_EDITOR_DIR__ = `${ws.replace(/[\\/]+$/, "")}/data/plugins/${this.name}`;
            }
        } catch {
            // ignore
        }

        // Python 语言服务(pyright)。
        // 必须放在 __SIYUAN_FILE_EDITOR_DIR__ 注入之后 —— pyright 入口是靠这个
        // 目录在<插件目录>/pyright/ 下定位的,拿不到就只会静默退回内核静态补全。
        // start() 内部是异步且有超时的,不会拖慢插件加载。
        try {
            registerPythonLsp();
            // CM6 代码块语义接线(编辑态虚拟文档 + 阅读态 colorize 语义覆盖)
            setupBlockSemanticBridge();
        } catch (e) {
            console.warn("[siyuan-file-editor] Python LSP 注册失败:", e);
        }

        // 邮箱/网盘配置:必须在 onload 内 await 完成 —— 布局恢复的页签早于 onLayoutReady,
        // 恢复页签的首次读取(如 IMAP 邮件)依赖这些配置(实测时序)
        try {
            await initOutlookMailStore(this);
            await initImapMailStore(this);
            await initOnlyOfficeSettings(this);
            await initCssSnippets(this);
            await initTerminalProfiles();
            await initTemplates(this);
            await initSpacedRepetition(this);
            await initShellCommands(this);
            registerScriptMenu(this);
            await initScrollPositions(this);
            await initStyleSettings(this);
            await initOpenTabSettings(this);
            await initCurrentViewRules(this);
            await initAttachmentLocation(this);
            await configureAttachmentOriginalNameStore(this);
            await initAttachmentSidecar(this);
            await initTracetime(this);
        await initTracetimeBlocks(this);
            await initMessageCenter(this);
            // 外部重命名处理：后台启动扫描/监听，不阻塞布局
            void initExternalRenameHandler(this).then(ctrl => {
                (this as any).externalRename = ctrl;
            }).catch(e => console.warn("[siyuan-file-editor] 外部重命名监听初始化失败:", e));
            // 音频档案来源笔记事件同步：笔记保存刷新缓存，笔记重命名/移动迁移 sourcePath
            try {
                const onAudioProfileNoteSaved = (ev: Event) => {
                    const path = String((ev as CustomEvent)?.detail?.path || "").trim();
                    if (!path) return;
                    void refreshAudioProfileCachesForNote(this as any, path).then(result => {
                        if (result.unread.length) {
                            console.warn("[audio-profile-sync] 来源笔记读取失败，已沿用缓存:", result.unread);
                        }
                    }).catch(e => console.warn("[audio-profile-sync] 刷新来源笔记缓存失败:", e));
                };
                const onAudioProfilePathsMoved = (ev: Event) => {
                    const detail = (ev as CustomEvent)?.detail || {};
                    const oldPath = String(detail.oldPath || "").trim();
                    const newPath = String(detail.newPath || "").trim();
                    if (!oldPath || !newPath || oldPath === newPath) return;
                    void migrateAudioProfileSourcePaths(this as any, oldPath, newPath).then(result => {
                        if (result.unread.length) {
                            console.warn("[audio-profile-sync] 来源笔记迁移后读取失败，已沿用缓存:", result.unread);
                        }
                    }).catch(e => console.warn("[audio-profile-sync] 迁移来源笔记路径失败:", e));
                };
                window.addEventListener("syfe:note-saved", onAudioProfileNoteSaved);
                window.addEventListener("syfe:audio-profile-paths-moved", onAudioProfilePathsMoved);
                (this as any).__audioProfileSyncListeners = {onAudioProfileNoteSaved, onAudioProfilePathsMoved};
            } catch { /* ignore */ }
            // Linter：笔记保存后按 yamlTimestampUpdateOnFileContentUpdated 延迟自动更新 YAML 时间戳
            try {
                const onLinterNoteSaved = (ev: Event) => {
                    const path = String((ev as CustomEvent)?.detail?.path || "").trim();
                    if (!path) return;
                    void this.handleLinterNoteSaved(path).catch(e => console.warn("[linter-auto-timestamp] 处理笔记保存失败:", e));
                };
                window.addEventListener("syfe:note-saved", onLinterNoteSaved);
                (this as any).__linterNoteSaveListener = onLinterNoteSaved;
            } catch { /* ignore */ }
            await initWordbook(this);
            await initLocalDictionary(this);
            try {
                (this as any).__fleurReadingDispose = registerFleurdictReading(this as any);
            } catch (e) {
                console.warn("[syfe-fleurdict] register reading/pdf handlers failed", e);
            }
        void initTextExtractorSettings(this);
            initDiagnostics();
            // 库变更日志:启动后按需自动打点(距上次超过 20 小时),再挂每小时检查
            void initVaultLog(this).catch(e => console.warn("[siyuan-file-editor] 库变更日志初始化失败:", e));
        } catch (e) {
            console.error("[siyuan-file-editor] 加载邮箱/网盘/OnlyOffice/CSS/模板/复习配置失败:", e);
        }
        // 放行业务页签的 init（工厂已在 onload 最开头注册；挂载树/日志流/编辑器/
        // 图片/Office/Markdown/媒体/PDF/Notebook/Excalidraw/新标签/搜索/版本比较/
        // 消息中心/局域网日志/终端/习惯与目标，全部共用这一闸门）。
        this.releaseDeferredTabs("late");
        // 版本控制:接入独立存储(file-versions.json)并应用保留条数。
        // 必须在任何保存动作发生前完成(保存快照走 saveModel → recordVersion)
        void initFileVersions(this).then(() => configureVersionAutoSave(this as any));
        this.applyVersionControlSettings();
        // 删除方式:onload 里是 DEFAULT_CONFIG 的默认值,onLayoutReady 会按磁盘配置补一次
        setTrashMode(this.config.deleteMode || "plugin");
        syncCm6StyleVars(this.config);
        applyScrollingPreferences(this.config);
        // 接管思源文档内打开文件(open-asset/open-link 事件,配置热读,卸载时注销)
        this._unregisterDocOpenTakeover = registerDocOpenTakeover(this as any, () => ({
            mode: this.config.docOpenTakeover || "off",
            exts: this.config.docOpenTakeoverExts || "",
            // 「接管打开用分栏」必须透传:漏了它 handler 里恒为 undefined,
            // position 传不出去,设置项在链接点击路径完全失效(实测踩过)
            takeoverSplitOpen: this.config.takeoverSplitOpen === true,
        }));

        // 注册 Dock
        // 注:「文件」面板默认**不注册**(能力已由「虚拟文档树」面板承接);
        // 若用户在设置里打开 showFileTreeDock,会在 onLayoutReady 补注册(见下)。
        // 侧边栏「最近使用」面板(展示最近打开的文件,点击打开/右键复制链接)
        this.addDockOnce(createRecentDockConfig(this as any));
        // 侧边栏「标签」面板(按标签聚合文件/文件夹,文件夹可就地逐级展开)
        this.addDockOnce(createTagDockConfig(this as any));
        // 侧边栏「分享收件箱」面板(其他 App 分享进思源的附件,导入后可打开/再次分享)
        this.addDockOnce(createShareInboxDockConfig(this as any));
        // 侧边栏「卡片」面板：可切换任意看板卡片
        this.addDockOnce(createDashCardDockConfig(this as any));
        onDispose(installDashCardDockBridge(this));
        // 侧边栏「虚拟文档树」面板(初始为空,挂载文件/文件夹/思源文档/思源块,支持嵌套)
        this.addDockOnce(createMountTreeDockConfig(this as any));
        // 侧边栏「日志流」面板(思源原生文档按日期组成的连续日志流)
        this.addDockOnce(createJournalsDockConfig(this as any));
        // 侧边栏「终端」面板(复用终端 Tab 的 xterm 实现,常驻底部,与终端 Tab 互相独立)
        this.addDockOnce(createTerminalDockConfig(this as any));
        // 侧边栏「Git」面板(本地仓库操作,依赖 git CLI,移动端不注册)
        this.addDockOnce(createGitDockConfig(this as any));
        // 侧边栏「OneDrive 同步」面板(任务状态/进度、立即同步、预览差异)
        this.addDockOnce(createOdSyncDockConfig(this as any));
        // 侧边栏「局域网同步」面板(任务状态/进度、暂停取消、计划同步)
        this.addDockOnce(createLanSyncDockConfig(this as any));
        // 侧边栏「局域网收发」面板(添加文件/文件夹、感知修改、记录每个文件的发送状态)
        try { this.addIcons(LAN_TRANSFER_ICON_SVG); } catch { /* 忽略 */ }
        this.addDockOnce(createLanTransferDockConfig(this as any));
        // 侧边栏「局域网设备」发现面板(本机/在线设备、立即扫描、发送与连接码)
        try { this.addIcons(LAN_DEVICES_ICON_SVG); } catch { /* 忽略 */ }
        this.addDockOnce(createLanDevicesDockConfig(this as any));
        // 侧边栏「双链」面板(入链/出链,跟随当前活动的文件页签)
        this.addDockOnce(createBacklinkDockConfig(this as any));
        // 侧边栏「文档属性」面板(思源文档块属性,跟随当前活动文档)
        this.addDockOnce(createDocPropertiesDockConfig(this as any));
        // 属性挂载图标已并入虚拟文档树，不再注册独立视图图标
        initDocProperties(this as any);

        // 注册思源编辑器斜杆命令(输入 /file 或 /文件 插入文件链接)
        registerSlashCommands(this, () => this.getFileTreeRoot());

        // 思源文档双链补全:[[ 留给思源原生引用,[[: 弹插件的任意文件补全
        // (落地 [名称](file:///...),支持 :行号 / #标题 与思源块);
        // 浮层上 Esc 可让行给原生 [[。设置里可关,关掉则完全只有原生 [[
        registerDocWikilinkHint(
            () => this.config.docWikilinkHint !== false,
            () => this.config.searchWeightRules || "",
        );

        // 双链:文件保存后失效反链/出链缓存,并让目标文件已打开的双链面板立即重扫
        // (onDidSaveModel 是统一保存出口:Ctrl+S / 关闭确认 / 命令面板都走这里)
        onDidSaveModel((path) => {
            invalidateBacklinkSource(path);
            emitBacklinkRefresh(path, {kind: "save"});
        });
        // 新建/删除/改名/移动/同步落盘后,双链索引与短链文件名索引一起失效,
        // 所有打开的双链面板(包括其他窗口)自动重扫
        const onBacklinkFilesChanged = () => {
            clearBacklinkCache(true);
            emitBacklinkRefreshAll();
        };
        window.addEventListener("syfe:files-changed", onBacklinkFilesChanged);
        onDispose(() => window.removeEventListener("syfe:files-changed", onBacklinkFilesChanged));

        // tracetime 块级时间：文件重命名/移动/删除后迁移或清理对应索引（对照上游 vault.on rename/delete）
        const onTracetimeFileOp = (ev: Event) => {
            const detail = (ev as CustomEvent)?.detail || {};
            try {
                onTracetimeFileOperation(String(detail.kind || ""), String(detail.path || ""), String(detail.oldPath || ""));
            } catch {
                // 生命周期迁移失败不影响文件操作本身
            }
        };
        window.addEventListener("syfe:file-operation", onTracetimeFileOp as EventListener);
        onDispose(() => window.removeEventListener("syfe:file-operation", onTracetimeFileOp as EventListener));

        // 思源正文 file:// 链接右键菜单:追加「在文件夹树中定位」等
        registerLinkReveal(this);

        // 思源文档正文右键:列出文档引用的外部文件(排除图片);
        // 返回注销函数(页签头监听挂 window,卸载时必须摘除)
        this._unregisterDocExternalFiles = registerDocExternalFilesMenu(this);

        // 思源文档树 / 正文块右键菜单:追加「挂载到虚拟文档树」
        registerMountMenu(this);

        // 正文内 Python 代码块:注入运行按钮 + 代码块下方的输出面板
        registerCodeBlockRun(this);

        // 思源块通过 custom-planner 属性绑定习惯与目标项目(块菜单 + 块旁徽标 + 状态同步)
        registerBlockPlanner(this as any);

        // 接管思源顶部「+」:点击改为打开新标签页(设置里可关闭,恢复原生新建文档);
        // 返回注销函数(onunload 摘除,防止思源重载插件后旧监听残留、点一次开两个标签页)
        this._unregisterNewTabHijack = installNewTabHijack(this as any, () => this.config.newTabReplacePlus !== false);
        // 文档内高级 URI 链接:只捕获 obsidian://advanced-uri / adv-uri
        this._unregisterAdvancedUri = installAdvancedUriLinkHandler(this as any);
        // 图标主题就绪/切换:文件树、页签头、新标签页都要按新的主题重画。
        // 扩展是异步加载的,它们首屏渲染时常还没有主题(画出来是思源内置图标),
        // 这里补画一次即可保证「一开始就显示虚拟文档树同款图标」。
        const onIconThemeChanged = () => {
            // 文件树 / 虚拟文档树
            this.refreshFileTrees();
            // 已经打开的插件页签:重刷页签头图标
            refreshAllTabIcons();
        };
        window.addEventListener(ICON_THEME_CHANGED_EVENT, onIconThemeChanged);
        onDispose(() => window.removeEventListener(ICON_THEME_CHANGED_EVENT, onIconThemeChanged));

        // 命令:全局搜索
        this.addCommand({
            langKey: "globalSearch",
            hotkey: "⇧⌘F",
            callback: () => this.openSearch(WORKSPACE_ROOT),
        });
        // 命令:链接格式转换（better-markdown-links 的当前文件/当前文件夹/全库命令 + 批量操作撤销）
        this.addCommand({
            langKey: "linksConvertCurrent",
            hotkey: "",
            callback: () => {
                const visible = getVisibleMarkdownContent(this as any);
                if (!visible?.path || !/\.md$/i.test(visible.path)) {
                    showMessage("请先打开一个 Markdown（.md）文件，再执行链接格式转换", 3000, "info");
                    return;
                }
                openLinkConvertDialog(visible.path, "file");
            },
        });
        this.addCommand({
            langKey: "linksConvertFolder",
            hotkey: "",
            callback: () => {
                const visible = getVisibleMarkdownContent(this as any);
                if (!visible?.path || !/\.md$/i.test(visible.path)) {
                    showMessage("请先打开一个 Markdown（.md）文件，再转换其所在文件夹", 3000, "info");
                    return;
                }
                openLinkConvertDialog(visible.path, "folder");
            },
        });
        this.addCommand({
            langKey: "linksConvertVault",
            hotkey: "",
            callback: () => {
                const visible = getVisibleMarkdownContent(this as any);
                openLinkConvertDialog(visible?.path || "/data", "vault");
            },
        });
        this.addCommand({
            langKey: "linksUndoLastBulk",
            hotkey: "",
            callback: () => { void undoLastLinkBulkOperation(); },
        });
        this.addCommand({
            langKey: "linksBulkHistory",
            hotkey: "",
            callback: () => openLinksBulkHistoryDialog(),
        });
        // Git 行作者信息(obsidian-git Line Authoring):命令面板随时开关，即时刷新已打开编辑器
        this.addCommand({
            langKey: "gitBlameLineAuthoringToggle",
            hotkey: "",
            callback: () => {
                const next = toggleGitLineAuthoring();
                this.config.gitLineAuthoring = next;
                if (this.gitLineAuthoringInput) this.gitLineAuthoringInput.checked = next;
                showMessage(next ? "已开启 Git 行作者信息" : "已关闭 Git 行作者信息", 2500, "info");
                void saveConfig(this, this.config).catch((e) => {
                    console.warn("[siyuan-virtual-tree] 保存 Git 行作者信息设置失败:", e);
                });
            },
        });
        // Git 编辑区变更标记 + Hunk 操作（obsidian-git Signs in the Editor）
        this.addCommand({
            langKey: "gitEditorSignsToggle",
            hotkey: "",
            callback: () => {
                const next = toggleGitSigns();
                this.config.gitEditorSigns = next;
                if (this.gitEditorSignsInput) this.gitEditorSignsInput.checked = next;
                showMessage(next ? "已开启 Git 编辑区变更标记" : "已关闭 Git 编辑区变更标记", 2500, "info");
                void saveConfig(this, this.config).catch((e) => {
                    console.warn("[siyuan-virtual-tree] 保存 Git 变更标记设置失败:", e);
                });
            },
        });
        this.addCommand({
            langKey: "gitSignsNextHunk",
            hotkey: "",
            callback: () => { gitSignsNextHunk(); },
        });
        this.addCommand({
            langKey: "gitSignsPrevHunk",
            hotkey: "",
            callback: () => { gitSignsPrevHunk(); },
        });
        this.addCommand({
            langKey: "gitSignsStageHunk",
            hotkey: "",
            callback: () => { void gitSignsStageAtCursor(); },
        });
        this.addCommand({
            langKey: "gitSignsResetHunk",
            hotkey: "",
            callback: () => { void gitSignsResetAtCursor(); },
        });
        this.addCommand({
            langKey: "gitSignsPreviewHunk",
            hotkey: "",
            callback: () => { gitSignsPreviewAtCursor(); },
        });
        // Git 自动备份 / 启动拉取 / 指定消息提交并同步 / 暂停例程
        this.addCommand({
            langKey: "gitAutoBackupNow",
            hotkey: "",
            callback: () => { void runGitAutoBackup(this as any, {respectPause: false}); },
        });
        this.addCommand({
            langKey: "gitAutoRoutinesToggle",
            hotkey: "",
            callback: () => {
                const paused = toggleGitAutoPaused();
                showMessage(paused ? "已暂停 Git 自动备份与启动拉取" : "已恢复 Git 自动备份与启动拉取", 2500, "info");
            },
        });
        this.addCommand({
            langKey: "gitCommitAndSyncMessage",
            hotkey: "",
            callback: () => {
                openGitCommitMessageDialog({
                    title: "Git: 提交并同步（指定消息）",
                    confirmLabel: "提交并同步",
                    onConfirm: (msg) => runGitAutoBackup(this as any, {message: msg, respectPause: false}),
                });
            },
        });
        // Git 命令面板补齐（obsidian-git 常用命令）
        this.addCommand({
            langKey: "gitOpenPanel",
            hotkey: "",
            callback: () => { void gitActionOpenPanel(this as any); },
        });
        this.addCommand({
            langKey: "gitOpenHistory",
            hotkey: "",
            callback: () => { void gitActionOpenHistory(this as any); },
        });
        this.addCommand({
            langKey: "gitOpenDiff",
            hotkey: "",
            callback: () => { void gitActionOpenDiff(this as any); },
        });
        this.addCommand({
            langKey: "gitListChangedFiles",
            hotkey: "",
            callback: () => { void gitActionListChangedFiles(this as any); },
        });
        this.addCommand({
            langKey: "gitPull",
            hotkey: "",
            callback: () => { void gitActionPull(this as any); },
        });
        this.addCommand({
            langKey: "gitFetch",
            hotkey: "",
            callback: () => { void gitActionFetch(this as any); },
        });
        this.addCommand({
            langKey: "gitPush",
            hotkey: "",
            callback: () => { void gitActionPush(this as any); },
        });
        this.addCommand({
            langKey: "gitStageCurrentFile",
            hotkey: "",
            callback: () => { void gitActionStageCurrentFile(); },
        });
        this.addCommand({
            langKey: "gitUnstageCurrentFile",
            hotkey: "",
            callback: () => { void gitActionUnstageCurrentFile(); },
        });
        this.addCommand({
            langKey: "gitSetUpstream",
            hotkey: "",
            callback: () => { void gitActionSetUpstream(this as any); },
        });
        this.addCommand({
            langKey: "gitOpenGithubFile",
            hotkey: "",
            callback: () => { void gitActionOpenGithub("file"); },
        });
        this.addCommand({
            langKey: "gitOpenGithubHistory",
            hotkey: "",
            callback: () => { void gitActionOpenGithub("history"); },
        });
        this.addCommand({
            langKey: "gitCommitAll",
            hotkey: "",
            callback: () => { void gitActionCommitAll(this as any); },
        });
        this.addCommand({
            langKey: "gitCommitAllMessage",
            hotkey: "",
            callback: () => {
                openGitCommitMessageDialog({
                    title: "Git: 提交全部改动（指定消息）",
                    confirmLabel: "提交全部",
                    onConfirm: (msg) => gitActionCommitAll(this as any, msg),
                });
            },
        });
        this.addCommand({
            langKey: "gitCommitStaged",
            hotkey: "",
            callback: () => { void gitActionCommitStaged(this as any); },
        });
        this.addCommand({
            langKey: "gitCommitStagedMessage",
            hotkey: "",
            callback: () => {
                openGitCommitMessageDialog({
                    title: "Git: 提交已暂存改动（指定消息）",
                    confirmLabel: "提交已暂存",
                    onConfirm: (msg) => gitActionCommitStaged(this as any, msg),
                });
            },
        });
        this.addCommand({
            langKey: "gitBackupAndClose",
            hotkey: "",
            callback: () => { void gitActionBackupAndClose(this as any); },
        });

        // 命令:文档层级导航(快捷键同 hierarchyNavigate:Ctrl+Alt+方向键)
        this.addCommand({
            langKey: "docHierarchyNavParent",
            hotkey: "⌥⌘←",
            callback: () => { void navigateDocHierarchy(this, "parent"); },
        });
        this.addCommand({
            langKey: "docHierarchyNavFirstChild",
            hotkey: "⌥⌘→",
            callback: () => { void navigateDocHierarchy(this, "firstChild"); },
        });
        this.addCommand({
            langKey: "docHierarchyNavPrevSibling",
            hotkey: "⌥⌘↑",
            callback: () => { void navigateDocHierarchy(this, "prevSibling"); },
        });
        this.addCommand({
            langKey: "docHierarchyNavNextSibling",
            hotkey: "⌥⌘↓",
            callback: () => { void navigateDocHierarchy(this, "nextSibling"); },
        });

        // 命令:通用差异比较(选两个文件;文件树右键也可直接进)
        this.addCommand({
            langKey: "compareFiles",
            hotkey: "",
            callback: () => openFileCompareDialog(this, {initialTab: "compare"}),
        });
        // 命令:虚拟文档树重复文件查重与引用追踪
        this.addCommand({
            langKey: "findDuplicateFiles",
            hotkey: "",
            callback: () => openDuplicateFilesDialog(this),
        });

        // 命令:日志流(Journals)
        this.addCommand({
            langKey: "openJournals",
            hotkey: "",
            callback: () => openJournals(this as any),
        });

        // 命令:扩展市场
        this.addCommand({
            langKey: "extensionMarket",
            hotkey: "⇧⌘E",
            callback: () => openExtensionMarket(this),
        });

        // Commander:把迁移进来的工具注册到思源命令面板,避免只能从设置页找
        this.addCommand({
            langKey: "openUnlinkedFiles",
            hotkey: "",
            callback: () => openUnlinkedFilesDialog(this as any),
        });
        this.addCommand({
            langKey: "openUnlinkedFilesBroken",
            hotkey: "",
            callback: () => openUnlinkedFilesDialog(this as any, {initialTab: "broken"}),
        });
        this.addCommand({
            langKey: "openUnlinkedFilesEmpty",
            hotkey: "",
            callback: () => openUnlinkedFilesDialog(this as any, {initialTab: "emptyFiles"}),
        });
        this.addCommand({
            langKey: "openUnlinkedFilesEmptyDirs",
            hotkey: "",
            callback: () => openUnlinkedFilesDialog(this as any, {initialTab: "emptyFolders"}),
        });
        this.addCommand({
            langKey: "openUnlinkedFilesWithoutTags",
            hotkey: "",
            callback: () => openUnlinkedFilesDialog(this as any, {initialTab: "withoutTags"}),
        });
        this.addCommand({
            langKey: "mdHeadingCrumbsSettings",
            hotkey: "",
            callback: () => openMdHeadingCrumbSettingsDialog(),
        });
        this.addCommand({
            langKey: "mdHeadingCrumbsToggle",
            hotkey: "",
            callback: () => {
                const current = getMdHeadingCrumbSettings();
                saveMdHeadingCrumbSettings({...current, enabled: !current.enabled});
                showMessage(!current.enabled ? "已开启标题面包屑" : "已关闭标题面包屑", 2200, "info");
            },
        });
        this.addCommand({
            langKey: "mdHeadingCrumbsRefresh",
            hotkey: "",
            callback: () => {
                window.dispatchEvent(new CustomEvent("syfe-md-crumbs-settings"));
                showMessage("已刷新标题／代码面包屑", 2200, "info");
            },
        });
        this.addCommand({
            langKey: "createDrawioDiagram",
            hotkey: "",
            callback: () => void this.createDrawioDiagram(),
        });
        this.addCommand({
            langKey: "createAndInsertDrawioDiagram",
            hotkey: "",
            callback: () => void this.drawioCreateAndInsert(),
        });
        this.addCommand({
            langKey: "drawioExtractCodeBlock",
            hotkey: "",
            callback: () => void this.drawioExtractCodeBlock(),
        });
        this.addCommand({
            langKey: "drawioEmbedToCodeBlock",
            hotkey: "",
            callback: () => void this.drawioConvertEmbedToCodeBlock(),
        });
        this.addCommand({
            langKey: "drawioEditCurrentImage",
            hotkey: "",
            callback: () => void this.drawioEditCurrentImage(),
        });
        this.addCommand({
            langKey: "migrateDrawioSvg",
            hotkey: "",
            callback: () => void openLegacyDrawioMigrationDialog(),
        });
        this.addCommand({
            langKey: "openUnusedAttachments",
            hotkey: "",
            callback: () => openUnusedAttachmentsDialog(this as any),
        });
        this.addCommand({
            langKey: "collectAttachmentsCurrentNote",
            hotkey: "",
            callback: () => void collectAttachmentsInActiveFile(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "collectAttachmentsCurrentFolder",
            hotkey: "",
            callback: () => void collectAttachmentsInCurrentFolder(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "collectAttachmentsEntireVault",
            hotkey: "",
            callback: () => void collectAttachmentsInVault(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "deleteUnusedAttachmentsCurrentNote",
            hotkey: "",
            callback: () => void deleteUnusedAttachmentsInFile(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "deleteUnusedAttachmentsEntireVault",
            hotkey: "",
            callback: () => void deleteUnusedAttachmentsInVault(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "convertLinksToRelative",
            hotkey: "",
            callback: () => void convertActiveLinksToRelative(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "goToAttachmentFolder",
            hotkey: "",
            callback: () => void goToAttachmentFolder(this as any).then(r => notifyCommandResult(r, r.ok ? "" : undefined)),
        });
        this.addCommand({
            langKey: "goToOwningNote",
            hotkey: "",
            callback: () => void goToOwningNote(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "moveAttachmentToProperFolder",
            hotkey: "",
            callback: () => void moveAttachmentToProperFolder(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "rememberCurrentNameAsOriginal",
            hotkey: "",
            callback: () => void rememberCurrentNameAsOriginal(this as any).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "pruneOriginalAttachmentNames",
            hotkey: "",
            callback: () => void pruneOriginalAttachmentNames({mode: "prune", ask: true}).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "forgetOriginalAttachmentNames",
            hotkey: "",
            callback: () => void pruneOriginalAttachmentNames({mode: "forget", ask: true}).then(r => notifyCommandResult(r)),
        });
        this.addCommand({
            langKey: "showOriginalAttachmentNames",
            hotkey: "",
            callback: () => showOriginalAttachmentNames(this as any),
        });
        this.addCommand({
            langKey: "openBrokenLinks",
            hotkey: "",
            callback: () => openBrokenLinksDialog(this as any),
        });
        this.addCommand({
            langKey: "openFileProps",
            hotkey: "",
            callback: () => openFilePropsDialog(this as any),
        });
        this.addCommand({
            langKey: "openFilePropsBrowser",
            hotkey: "",
            callback: () => openFilePropsBrowserDialog(this as any),
        });
        this.addCommand({
            langKey: "createNewOfficeDocument",
            hotkey: "",
            callback: () => openCreateOfficeDocumentDialog(this as any),
        });
        this.addCommand({
            langKey: "onlyOfficeListOfficeFilesDebug",
            hotkey: "",
            callback: () => void runOnlyOfficeListOfficeFilesDebug(),
        });
        this.addCommand({
            langKey: "editingToolbarConfig",
            hotkey: "",
            callback: () => openEditingToolbarConfigDialog(this as any),
        });
        const textToolCommands: Array<[string, EditorTextToolId]> = [
            ["textToolPlainText", "plainText"],
            ["textToolInsertBlankLines", "insertBlankLines"],
            ["textToolRemoveBlankLines", "removeBlankLines"],
            ["textToolSplitLines", "splitLines"],
            ["textToolSmartSymbols", "smartSymbols"],
            ["textToolDedupeLines", "dedupeLines"],
            ["textToolTrimLineEnds", "trimLineEnds"],
            ["textToolCompressSpaces", "compressSpaces"],
            ["textToolRemoveWhitespace", "removeAllWhitespace"],
            ["textToolRenumberList", "renumberList"],
            ["textToolNumberLines", "numberLines"],
            ["textToolExtractBetween", "extractBetween"],
            ["textToolMergeLines", "mergeLines"],
            ["textToolListToTable", "listToTable"],
            ["textToolTableToList", "tableToList"],
            ["textToolToggleInlineMath", "toggleInlineMath"],
            ["textToolCycleList", "cycleList"],
            ["textToolClearFormat", "clearFormat"],
        ];
        for (const [langKey, tool] of textToolCommands) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => runEditorTextToolCommand(tool),
            });
        }
        this.addCommand({
            langKey: "textToolToggleVisibility",
            hotkey: "",
            callback: () => toggleEditingToolbarVisibility(this as any),
        });
        const editingToolbarCommands: Array<[string, EditorToolbarActionId]> = [
            ["toolbarToggleBold", "bold"],
            ["toolbarToggleItalic", "italic"],
            ["toolbarToggleStrikethrough", "strikethrough"],
            ["toolbarToggleHighlight", "highlight"],
            ["toolbarToggleInlineCode", "inlineCode"],
            ["toolbarToggleInlineMath", "inlineMath"],
            ["toolbarToggleBulletList", "bulletList"],
            ["toolbarToggleNumberedList", "numberedList"],
            ["toolbarToggleTaskList", "taskList"],
            ["toolbarCycleList", "cycleList"],
            ["toolbarToggleChecklistStatus", "toggleChecklistStatus"],
            ["toolbarToggleQuote", "quote"],
            ["toolbarToggleComments", "comments"],
            ["toolbarInsertCallout", "callout"],
            ["toolbarSuperscript", "superscript"],
            ["toolbarSubscript", "subscript"],
            ["toolbarAttachFile", "attachFile"],
            ["toolbarInsertCodeBlock", "codeBlock"],
            ["toolbarInsertMathBlock", "mathBlock"],
            ["toolbarInsertTable", "table"],
            ["toolbarInsertImage", "image"],
            ["toolbarInsertWikilink", "wikilink"],
            ["toolbarInsertEmbed", "embed"],
            ["toolbarInsertTag", "tag"],
            ["toolbarInsertLink", "link"],
            ["toolbarInsertDivider", "divider"],
            ["toolbarAlignLeft", "alignLeft"],
            ["toolbarAlignCenter", "alignCenter"],
            ["toolbarAlignRight", "alignRight"],
            ["toolbarAlignJustify", "alignJustify"],
            ["toolbarIndent", "indent"],
            ["toolbarUndent", "undent"],
            ["toolbarUndo", "undo"],
            ["toolbarRedo", "redo"],
            ["toolbarCopy", "copy"],
            ["toolbarCut", "cut"],
            ["toolbarPaste", "paste"],
            ["toolbarSwapLineUp", "swapLineUp"],
            ["toolbarSwapLineDown", "swapLineDown"],
            ["toolbarFormatBrush", "formatBrush"],
            ["toolbarClearFormat", "clearFormat"],
            ["toolbarOutline", "outline"],
            ["toolbarFocusMode", "focus"],
            ["toolbarWorkplaceFocus", "workplaceFocus"],
            ["toolbarHeading1", "heading1"],
            ["toolbarHeading2", "heading2"],
            ["toolbarHeading3", "heading3"],
            ["toolbarHeading4", "heading4"],
            ["toolbarHeading5", "heading5"],
            ["toolbarHeading6", "heading6"],
        ];
        for (const [langKey, action] of editingToolbarCommands) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => runEditorToolbarActionCommand(action, this as any),
            });
        }
        const toolbarPositionCommands: Array<[string, "top" | "fixed" | "following"]> = [
            ["toolbarPositionTop", "top"],
            ["toolbarPositionFixed", "fixed"],
            ["toolbarPositionFollowing", "following"],
        ];
        for (const [langKey, position] of toolbarPositionCommands) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => void setEditingToolbarPosition(this as any, position),
            });
        }
        this.addCommand({
            langKey: "toolbarAiInlineCompletion",
            hotkey: "",
            callback: () => void runEditorAiCompletionCommand(this as any),
        });
        const toolbarAiCommands: Array<[string, "polish" | "concise" | "expand" | "custom"]> = [
            ["toolbarAiPolish", "polish"],
            ["toolbarAiConcise", "concise"],
            ["toolbarAiExpand", "expand"],
            ["toolbarAiCustom", "custom"],
        ];
        for (const [langKey, kind] of toolbarAiCommands) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => runEditorAiRewriteCommand(this as any, kind),
            });
        }
        this.addCommand({
            langKey: "openTemplates",
            hotkey: "",
            callback: () => void openTemplatesDialog(this as any),
        });
        this.addCommand({
            langKey: "templaterReplaceInFile",
            hotkey: "",
            callback: () => void replaceTemplatesInActiveFile(this as any),
        });
        this.addCommand({
            langKey: "templaterJumpCursor",
            hotkey: "",
            callback: () => void jumpToNextCursorLocation(this as any),
        });
        this.addCommand({
            langKey: "templaterCreateFromTemplate",
            hotkey: "",
            callback: () => void createNoteFromTemplateInteractive(this as any),
        });
        this.addCommand({
            langKey: "openSpacedRepetition",
            hotkey: "",
            callback: () => openSpacedRepetitionDialog(this as any),
        });
        this.addCommand({
            langKey: "srsCramAll",
            hotkey: "",
            callback: () => openSpacedRepetitionDialog(this as any, {cram: true}),
        });
        this.addCommand({
            langKey: "srsReviewNotes",
            hotkey: "",
            callback: () => openSpacedRepetitionDialog(this as any, {notesOnly: true}),
        });
        this.addCommand({
            langKey: "srsNextNote",
            hotkey: "",
            callback: () => void openNextNoteReview(this as any),
        });
        this.addCommand({
            langKey: "srsStats",
            hotkey: "",
            callback: () => openSpacedRepetitionDialog(this as any, {showStats: true}),
        });
        this.addCommand({
            langKey: "srsSettings",
            hotkey: "",
            callback: () => openSpacedRepetitionDialog(this as any, {showSettings: true}),
        });
        this.addCommand({
            langKey: "openSqlConsole",
            hotkey: "",
            callback: () => openSqlConsoleDialog(this as any),
        });
        this.addCommand({
            langKey: "runSqlFromSelection",
            hotkey: "",
            callback: () => void this.runSqlFromSelection(),
        });
        this.addCommand({
            langKey: "sqlCopyAiInstructions",
            hotkey: "",
            callback: () => void this.copySqlAiInstructions(),
        });
        this.addCommand({
            langKey: "sqlWriteAiInstructions",
            hotkey: "",
            callback: () => void this.writeSqlAiInstructions(),
        });
        this.addCommand({
            langKey: "sqlClearHistory",
            hotkey: "",
            callback: () => void this.clearSqlConsoleHistory(),
        });
        this.addCommand({
            langKey: "openDiagnostics",
            hotkey: "",
            callback: () => openDiagnosticsDialog(this as any),
        });
        this.addCommand({
            langKey: "openIndexManager",
            hotkey: "",
            callback: () => openDiagnosticsDialog(this as any),
        });
        this.addCommand({
            langKey: "saveVersionNow",
            hotkey: "",
            callback: () => {
                void saveActiveVersionNow(this as any);
            },
        });
        this.addCommand({
            langKey: "saveVersionWithLabel",
            hotkey: "",
            callback: () => {
                void saveActiveVersionWithLabel(this as any);
            },
        });
        this.addCommand({
            langKey: "openCurrentFileVersionHistory",
            hotkey: "",
            callback: () => {
                const p = findActiveEditorPath(this as any);
                if (!p) {
                    showMessage("当前没有打开的文本文件", 2500, "info");
                    return;
                }
                if (isVirtualPath(p)) {
                    showMessage("虚拟文档暂无本地历史版本，请先转换为本地文件", 3000, "info");
                    return;
                }
                openLocalVersionHistoryPanel(this as any, p, false);
            },
        });
        this.addCommand({
            langKey: "restoreLastPreRestoreVersion",
            hotkey: "",
            callback: () => {
                void restoreLastPreRestoreVersion(this as any);
            },
        });
        this.addCommand({
            langKey: "indexCurrentFile",
            hotkey: "",
            callback: () => {
                void (async () => {
                    try {
                        const res = await indexCurrentEditorFile(this as any);
                        if (!res?.ok) throw new Error(res?.error || "后台服务不支持 SQLite 索引");
                        const n = Number(res.filesIndexed ?? res.indexed ?? 0) || 0;
                        showMessage(n > 0 ? `已加入搜索索引：${n} 个文件` : "当前文件索引已是最新", 2500, "info");
                    } catch (e) {
                        showMessage(`补索引失败：${(e as Error)?.message || e}`, 3500, "error");
                    }
                })();
            },
        });
        this.addCommand({
            langKey: "copyRuntimeSummary",
            hotkey: "",
            callback: () => void copyRuntimeSummary(this as any),
        });
        this.addCommand({
            langKey: "exportAllModuleData",
            hotkey: "",
            callback: () => {
                try {
                    const res = exportAllPluginModuleData(this as any);
                    showMessage(`已导出 ${res.included} 个数据文件（跳过 ${res.skipped} 个）：${res.path}`, 4000, "info");
                } catch (e) {
                    showMessage(`导出全部模块数据失败：${(e as Error)?.message || e}`, 4500, "error");
                }
            },
        });
        this.addCommand({
            langKey: "generateModuleHealthReport",
            hotkey: "",
            callback: () => {
                void generatePluginHealthReport(this as any).then(p => {
                    showMessage(`插件体检报告已生成：${p}`, 4000, "info");
                }).catch(e => {
                    showMessage(`生成插件体检报告失败：${(e as Error)?.message || e}`, 4500, "error");
                });
            },
        });
        // 命令:向局域网内另一台思源推送一条消息(snackbar)
        this.addCommand({
            langKey: "devicePush",
            hotkey: "",
            callback: () => openDevicePushDialog(this as any),
        });
        this.addCommand({
            langKey: "openVaultSnapshot",
            hotkey: "",
            callback: () => openVaultSnapshotDialog(this),
        });
        // 命令面板与自定义命令菜单(Commander 核心子集):注册完毕后才有命令清单,
        // 所以命令宿主在这里注入;清单是打开对话框时现查的,后注册的命令也不会漏
        setCommandHost(this);
        this.addCommand({
            langKey: "openCommandPalette",
            hotkey: "",
            callback: () => openCommandPalette(this),
        });
        this.addCommand({
            langKey: "openCustomMenu",
            hotkey: "",
            callback: () => openCustomMenuEditor(this),
        });
        this.addCommand({
            langKey: "openMacroManager",
            hotkey: "",
            callback: () => void openMacroManagerDialog(this),
        });
        this.addCommand({
            langKey: "openDailyLog",
            hotkey: "",
            callback: () => openDailyLogDialog(this),
        });
        this.addCommand({
            langKey: "openCssSnippets",
            hotkey: "",
            callback: () => openCssSnippetsDialog(this as any),
        });
        this.addCommand({
            langKey: "cssSnippetSwitcher",
            hotkey: "",
            callback: () => openCssSnippetSwitcher(this as any),
        });
        this.addCommand({
            langKey: "newCssSnippet",
            hotkey: "",
            callback: () => {
                void createCssSnippet(this as any)
                    .then(item => openCssSnippetsDialog(this as any, item.id))
                    .catch((e: any) => showMessage(`新建 CSS 片段失败：${e?.message || e}`, 4000, "error"));
            },
        });
        this.addCommand({
            langKey: "deleteCssSnippet",
            hotkey: "",
            callback: () => {
                const active = getActiveCssSnippet();
                if (!active) {
                    showMessage("没有可删除的 CSS 片段：请先打开 CSS 片段面板或快速切换器选择一个片段", 3000, "info");
                    return;
                }
                if (!window.confirm(`删除 CSS 片段「${active.name}」？`)) return;
                void deleteActiveCssSnippet(this as any)
                    .then(item => {
                        if (item) showMessage(`已删除 CSS 片段「${item.name}」`, 2200, "info");
                    })
                    .catch((e: any) => showMessage(`删除 CSS 片段失败：${e?.message || e}`, 4000, "error"));
            },
        });
        this.addCommand({
            langKey: "toggleCssSnippetEnabled",
            hotkey: "",
            callback: () => {
                if (!getActiveCssSnippet()) {
                    showMessage("没有活动 CSS 片段：请先打开 CSS 片段面板或快速切换器选择一个片段", 3000, "info");
                    return;
                }
                void toggleActiveCssSnippet(this as any)
                    .then(res => {
                        if (res) showMessage(`「${res.item.name}」已${res.enabled ? "启用" : "停用"}`, 2200, "info");
                    })
                    .catch((e: any) => showMessage(`切换 CSS 片段状态失败：${e?.message || e}`, 4000, "error"));
            },
        });
        this.addCommand({
            langKey: "openEmptyDirs",
            hotkey: "",
            callback: () => openEmptyDirsDialog(this as any),
        });
        this.addCommand({
            langKey: "deleteEmptyFolders",
            hotkey: "",
            callback: () => void this.deleteEmptyFoldersNow(),
        });
        this.addCommand({
            langKey: "openVaultLint",
            hotkey: "",
            callback: () => openVaultLintDialog(this as any),
        });
        this.addCommand({
            langKey: "vaultLintReportNow",
            hotkey: "",
            callback: () => openVaultLintDialog(this as any, {autoReport: true}),
        });
        this.addCommand({
            langKey: "openTriage",
            hotkey: "",
            callback: () => openTriageDialog(this as any),
        });
        this.addCommand({
            langKey: "scanConflictCopies",
            hotkey: "",
            callback: () => openTriageDialog(this as any),
        });
        this.addCommand({
            langKey: "triageScanLint",
            hotkey: "",
            callback: () => openTriageDialog(this as any, {autoScanLint: true}),
        });
        this.addCommand({
            langKey: "openBrowser",
            hotkey: "",
            callback: () => openWebBrowserDialog(this as any),
        });
        this.addCommand({
            langKey: "openRecorder",
            hotkey: "",
            callback: () => openMediaRecorderDialog(this),
        });
        this.addCommand({
            langKey: "openQuickNote",
            hotkey: "",
            callback: () => openQuickNoteDialog(this),
        });
        this.addCommand({
            langKey: "transcribeActiveAudio",
            hotkey: "",
            callback: () => this.openAudioTranscribe(),
        });
        this.addCommand({
            langKey: "editActiveAudioTranscript",
            hotkey: "",
            callback: () => this.openAudioTranscriptEditor(),
        });
        this.addCommand({
            langKey: "openAudioTools",
            hotkey: "",
            callback: () => this.openAudioTools(),
        });
        this.addCommand({
            langKey: "openAudioFileInfo",
            hotkey: "",
            callback: () => this.openAudioFileInfo(),
        });
        this.addCommand({
            langKey: "openAudioDiagnostics",
            hotkey: "",
            callback: () => this.openAudioDiagnostics(),
        });
        this.addCommand({
            langKey: "showReleaseNotes",
            hotkey: "",
            callback: () => {
                this.openReleaseNotes("all");
            },
        });
        this.addCommand({
            langKey: "splitTranscriptLineSelection",
            hotkey: "",
            callback: () => {
                void this.openTranscriptLineSplit();
            },
        });
        this.addCommand({
            langKey: "mergeTranscriptLines",
            hotkey: "",
            callback: () => {
                void this.openTranscriptMergeLines();
            },
        });
        this.addCommand({
            langKey: "openAudioRecordingPanel",
            hotkey: "",
            callback: () => this.openAudioRecordingPanel(),
        });
        this.addCommand({
            langKey: "retryFailedAudioParts",
            hotkey: "",
            callback: () => {
                void this.retryFailedAudioParts();
            },
        });
        this.addCommand({
            langKey: "openAudioTranscribeQueue",
            hotkey: "",
            callback: () => this.openAudioTranscribeQueue(),
        });
        this.addCommand({
            langKey: "openLiveTranscribe",
            hotkey: "",
            callback: () => this.openLiveTranscribe(),
        });
        this.addCommand({
            langKey: "openMediaShortcuts",
            hotkey: "",
            callback: () => openMediaShortcutDialog(),
        });
        this.addCommand({
            langKey: "openMediaSwitcher",
            hotkey: "",
            callback: () => this.openMediaSwitcher(),
        });
        this.addCommand({
            langKey: "searchMediaMarkers",
            hotkey: "",
            callback: () => this.openMediaMarkerSearch(),
        });
        this.addCommand({
            langKey: "generateMediaChapters",
            hotkey: "",
            callback: () => this.openMediaChapterGeneration(),
        });
        this.addCommand({
            langKey: "analyzeImageToClipboard",
            hotkey: "",
            callback: () => void this.aiImageAnalyzeToClipboard(),
        });
        this.addCommand({
            langKey: "aiReanalyzeActiveImage",
            hotkey: "",
            callback: () => void this.aiImageReanalyze(),
        });
        this.addCommand({
            langKey: "clearActiveImageAiCache",
            hotkey: "",
            callback: () => void this.aiImageClearCache(),
        });
        this.addCommand({
            langKey: "searchImagesByKeywords",
            hotkey: "",
            callback: () => this.openImageKeywordSearch(),
        });
        this.addCommand({
            langKey: "clearAllImageAiCache",
            hotkey: "",
            callback: () => void this.clearAllImageAiCache(),
        });
        this.addCommand({
            langKey: "copyRibbonDiagnostics",
            hotkey: "",
            callback: () => void copyRibbonDiagnostics(this as any),
        });
        this.addCommand({
            langKey: "openDockOrganizer",
            hotkey: "",
            callback: () => this.openDockOrganizer(),
        });
        this.addCommand({
            langKey: "openStatusOrganizer",
            hotkey: "",
            callback: () => this.openStatusOrganizer(),
        });
        this.addCommand({
            langKey: "toggleDockBars",
            hotkey: "",
            callback: () => {
                void toggleDockBarVisible(this as any).then(visible => {
                    showMessage(visible ? "已显示停靠栏竖条" : "已隐藏停靠栏竖条", 2000, "info");
                });
            },
        });
        this.addCommand({
            langKey: "statusBarMax",
            hotkey: "",
            callback: () => {
                void setStatusBarLayout(this as any, "max").then(() => showMessage("状态栏已切换为最大显示", 2000, "info"));
            },
        });
        this.addCommand({
            langKey: "statusBarDefault",
            hotkey: "",
            callback: () => {
                void setStatusBarLayout(this as any, "default").then(() => showMessage("状态栏已恢复默认显示", 2000, "info"));
            },
        });
        this.addCommand({
            langKey: "mediaPlayPause",
            hotkey: "",
            callback: () => this.runMediaAction("togglePlay"),
        });
        this.addCommand({
            langKey: "mediaToggleMute",
            hotkey: "",
            callback: () => this.runMediaAction("toggleMute"),
        });
        this.addCommand({
            langKey: "mediaToggleFullscreen",
            hotkey: "",
            callback: () => this.runMediaAction("toggleFullscreen"),
        });
        this.addCommand({
            langKey: "mediaStepBackward",
            hotkey: "",
            callback: () => this.runMediaAction("stepBackward"),
        });
        this.addCommand({
            langKey: "mediaStepForward",
            hotkey: "",
            callback: () => this.runMediaAction("stepForward"),
        });
        this.addCommand({
            langKey: "mediaCycleStepForward",
            hotkey: "",
            callback: () => this.runMediaAction("cycleStepForward"),
        });
        this.addCommand({
            langKey: "mediaToggleSubtitle",
            hotkey: "",
            callback: () => this.runMediaAction("toggleSubtitle"),
        });
        this.addCommand({
            langKey: "mediaCopyFrame",
            hotkey: "",
            callback: () => this.runMediaAction("copyFrame"),
        });
        this.addCommand({
            langKey: "mediaSaveFrame",
            hotkey: "",
            callback: () => this.runMediaAction("screenshot"),
        });
        this.addCommand({
            langKey: "mediaQueueTimestamp",
            hotkey: "",
            callback: () => this.runMediaAction("queueTimestamp"),
        });
        this.addCommand({
            langKey: "mediaResetSpeed",
            hotkey: "",
            callback: () => this.runMediaAction("resetRate"),
        });
        this.addCommand({
            langKey: "mediaIncreaseSpeed",
            hotkey: "",
            callback: () => this.runMediaAction("increaseRate"),
        });
        this.addCommand({
            langKey: "mediaDecreaseSpeed",
            hotkey: "",
            callback: () => this.runMediaAction("decreaseRate"),
        });
        this.addCommand({
            langKey: "mediaIncreaseSpeedFine",
            hotkey: "",
            callback: () => this.runMediaAction("increaseRateFine"),
        });
        this.addCommand({
            langKey: "mediaDecreaseSpeedFine",
            hotkey: "",
            callback: () => this.runMediaAction("decreaseRateFine"),
        });
        this.addCommand({
            langKey: "mediaSetSpeed",
            hotkey: "",
            callback: () => {
                const state = getActiveMediaState(this as any);
                if (!state) return;
                const raw = window.prompt("设置播放倍速（0.05 – 16，例如 1.25）", String(state.rate ?? 1));
                if (raw === null) return;
                const rate = Number(raw);
                if (!isFinite(rate) || rate <= 0) {
                    showMessage("请输入大于 0 的倍速数值", 2500, "error");
                    return;
                }
                if (!this.runMediaAction("setRate", rate)) showMessage("当前没有可调节的媒体或倍速无效", 2500, "error");
            },
        });
        this.addCommand({
            langKey: "openStyleSettings",
            hotkey: "",
            callback: () => this.openStyleSettings(),
        });
        this.addCommand({
            langKey: "runShellCommand",
            hotkey: "",
            callback: () => openShellCommandsDialog(this as any),
        });
        this.addCommand({
            langKey: "runLastShellCommand",
            hotkey: "",
            callback: () => {
                const id = getLastShellCommandId();
                if (!id) {
                    showMessage("还没有运行过 Shell 命令", 3000, "info");
                    return;
                }
                const def = getShellCommand(id);
                if (!def) return;
                void runShellCommandInteractive(this as any, def).catch((e: any) => {
                    showMessage(`执行失败：${e?.message || e}`, 5000, "error");
                });
            },
        });
        // 命令:高级 URI(替代 Obsidian advanced-uri 的本地协议入口)
        this.addCommand({
            langKey: "advancedUri",
            hotkey: "",
            callback: () => openAdvancedUriDialog(this as any),
        });
        this.addCommand({
            langKey: "advancedUriCopyFileWithOptions",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-current-file").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyFile",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-current-file-simple").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyFileFormattedWithOptions",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-current-file-with-format").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyFileFormatted",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-current-file-simple-with-format").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyDaily",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-daily").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopySearchReplace",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-search-and-replace").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyCommand",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-command").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyBlock",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-block").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyBlockFormatted",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-block-with-format").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyWorkspace",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-workspace").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyCanvasNode",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-canvas-node").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "advancedUriCopyCanvasViewport",
            hotkey: "",
            callback: () => {
                void runAdvancedUriCopyCommand(this as any, "copy-uri-canvas-viewport").catch((e: any) => {
                    showMessage(`复制高级 URI 失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        // 命令:社区插件市场(Obsidian 社区 / 思源集市目录 + 克隆源码)
        this.addCommand({
            langKey: "obsidianCommunity",
            hotkey: "",
            callback: () => openObsidianCommunityDialog(this as any, "obsidian"),
        });
        this.addCommand({
            langKey: "siyuanBazaar",
            hotkey: "",
            callback: () => openObsidianCommunityDialog(this as any, "siyuan"),
        });
        // 命令:插件管理器(better-manager 按功能并入:分组/标签/备注/显示名/搜索/批量启停)
        this.addCommand({
            langKey: "pluginManager",
            hotkey: "",
            callback: () => openPluginManagerDialog(this as any),
        });
        this.addCommand({
            langKey: "pluginManagerToggleDescriptions",
            hotkey: "",
            callback: () => { void togglePluginManagerShowDescriptions(this as any); },
        });
        // 命令:参考资源管理(Obsidian/思源参考插件与资料目录、状态/标签/备注/收藏、本地扫描与 JSON 导入导出)
        this.addCommand({
            langKey: "referenceResources",
            hotkey: "",
            callback: () => openReferenceResourcesDialog(this as any),
        });
                // 命令:新建 Excalidraw 绘图（落到文件树根目录）
        this.addCommand({
            langKey: "newExcalidraw",
            hotkey: "",
            callback: () => void createNewExcalidraw(this as any),
        });
        // 命令:新建 JSON Canvas 画布（.canvas）
        this.addCommand({
            langKey: "newCanvas",
            hotkey: "",
            callback: () => void createNewCanvas(this as any),
        });
        // 命令:起始页 / 今日概览与仪表盘切换（可在思源设置里自定义快捷键）
        this.addCommand({
            langKey: "startHome",
            hotkey: "",
            callback: () => this.openStart(),
        });
        this.addCommand({
            langKey: "focusBoardSearch",
            hotkey: "",
            callback: () => {
                this.openStart();
                window.setTimeout(() => {
                    const input = document.querySelector("[data-extra-field='search']") as HTMLInputElement | null;
                    if (!input) {
                        showMessage("搜索卡片已隐藏，请先在看板布局中显示它", 2600, "info");
                        return;
                    }
                    input.scrollIntoView({block: "center", behavior: "smooth"});
                    input.focus();
                    input.select();
                }, 260);
            },
        });
        this.addCommand({
            langKey: "openCard",
            hotkey: "",
            callback: () => {
                this.openStart();
                window.setTimeout(() => openDashboardCardQuickDialog(this), 260);
            },
        });
        // 任意卡片作为命令：每张看板卡片注册一条「打开卡片：xxx」，可直接搜索并浮窗运行
        for (const card of listDashboardCardDefs()) {
            this.addCommand({
                langKey: `dashCard:${card.key}`,
                langText: `打开卡片：${card.title}`,
                hotkey: "",
                callback: () => {
                    openDashboardCardFloating(this, card.key);
                },
            });
        }
        const openDashboardAt = (index: number) => {
            this.openStart();
            window.setTimeout(() => {
                if (!switchDashboardIndex(index)) showMessage(`第 ${index + 1} 个仪表盘不存在`, 2200, "info");
            }, 80);
        };
        const switchDashboardAt = (index: number) => {
            if (!switchDashboardIndex(index)) {
                if (index === 0) openDashboardAt(0);
                else showMessage(`第 ${index + 1} 个仪表盘不存在`, 2200, "info");
            }
        };
        for (let i = 0; i < 9; i++) {
            this.addCommand({
                langKey: `dashboardOpen${i + 1}`,
                langText: `打开仪表盘 ${i + 1}`,
                hotkey: "",
                callback: () => openDashboardAt(i),
            });
            this.addCommand({
                langKey: `dashboardSwitch${i + 1}`,
                langText: `切换到仪表盘 ${i + 1}`,
                hotkey: "",
                callback: () => switchDashboardAt(i),
            });
        }
        this.addCommand({
            langKey: "dashboardNext",
            hotkey: "",
            callback: () => {
                if (!switchDashboardRelative(1)) showMessage("没有可切换的仪表盘", 2200, "info");
            },
        });
        this.addCommand({
            langKey: "dashboardPrev",
            hotkey: "",
            callback: () => {
                if (!switchDashboardRelative(-1)) showMessage("没有可切换的仪表盘", 2200, "info");
            },
        });
        const runCanvasPaletteCommand = (action: string) => {
            const result = runActiveCanvasCommand(action);
            if (result === "no-canvas") showMessage("请先打开 Canvas 画布页签", 2200, "info");
            else if (result === "disabled") showMessage("画布命令已在画布设置中关闭", 2200, "info");
        };
        const canvasPaletteCommands: Array<[string, string]> = [
            ["canvasAddText", "add-text"],
            ["canvasAddFile", "add-file"],
            ["canvasAddLink", "add-link"],
            ["canvasAddGroup", "add-group"],
            ["canvasToggleReadonly", "toggle-readonly"],
            ["canvasToggleFocus", "toggle-focus"],
            ["canvasFitView", "fit-view"],
            ["canvasSwapNodes", "swap-nodes"],
            ["canvasZoomSelection", "zoom-to-selection"],
            ["canvasPullOutgoing", "pull-outgoing-links"],
            ["canvasPullBacklinks", "pull-backlinks"],
            ["canvasPresent", "present"],
            ["canvasExportSvg", "export-svg"],
            ["canvasExportPng", "export-png"],
            ["canvasSettings", "open-settings"],
            ["canvasGroupSelection", "group-selection"],
            ["canvasUngroupSelection", "ungroup-selection"],
            ["canvasWrapSlide", "wrap-slide"],
            ["canvasNewSlide", "create-new-slide"],
            ["canvasEncapsulate", "encapsulate-selection"],
            ["canvasNodeTemplates", "node-templates"],
            ["canvasSaveNodeTemplate", "save-node-template"],
            ["canvasSetStartNode", "set-start-node"],
            ["canvasStartPresentation", "start-presentation"],
            ["canvasContinuePresentation", "continue-presentation"],
            ["canvasEndPresentation", "end-presentation"],
            ["canvasPresentPrev", "present-previous"],
            ["canvasPresentNext", "present-next"],
            ["canvasToggleCollapseGroup", "toggle-collapse-group"],
            ["canvasFlipHorizontal", "flip-horizontal"],
            ["canvasFlipVertical", "flip-vertical"],
            ["canvasCopyWikilink", "copy-wikilink-to-node"],
            ["canvasExportSelectionImage", "export-selected-image"],
            ["canvasCloneNodeUp", "clone-node-up"],
            ["canvasCloneNodeDown", "clone-node-down"],
            ["canvasCloneNodeLeft", "clone-node-left"],
            ["canvasCloneNodeRight", "clone-node-right"],
            ["canvasExpandNodeUp", "expand-node-up"],
            ["canvasExpandNodeDown", "expand-node-down"],
            ["canvasExpandNodeLeft", "expand-node-left"],
            ["canvasExpandNodeRight", "expand-node-right"],
            ["canvasNavigateUp", "navigate-up"],
            ["canvasNavigateDown", "navigate-down"],
            ["canvasNavigateLeft", "navigate-left"],
            ["canvasNavigateRight", "navigate-right"],
            ["canvasSelectAllEdges", "select-all-edges"],
            ["canvasSelectConnectedEdges", "select-connected-edges"],
            ["canvasSelectIncomingEdges", "select-incoming-edges"],
            ["canvasSelectOutgoingEdges", "select-outgoing-edges"],
            ["canvasPinPdfPage", "pin-pdf-page"],
            ["canvasAnnotatePdf", "annotate-pdf"],
            ["canvasAiExpandNode", "ai-expand-node"],
            ["canvasAiGlobalPrompt", "ai-global-prompt"],
            ["canvasAiArticle", "ai-article"],
            ["canvasAiSlides", "ai-slides"],
        ];
        for (const [langKey, action] of canvasPaletteCommands) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => runCanvasPaletteCommand(action),
            });
        }
        this.addCommand({
            langKey: "openAiChat",
            hotkey: "",
            callback: () => openAiChatDialog(this as any),
        });
        this.addCommand({
            langKey: "openAiRagSearch",
            hotkey: "",
            callback: () => void openAiRagSearchDialog(this as any),
        });
        this.addCommand({
            langKey: "openAiWebSearchSettings",
            hotkey: "",
            callback: () => void openAiWebSearchDialog(),
        });
        this.addCommand({
            langKey: "openModelManager",
            hotkey: "",
            callback: () => void openModelManagerDialog(this as any),
        });
        this.addCommand({
            langKey: "openWorkflowManager",
            hotkey: "",
            callback: () => openAiWorkflowDialog(this as any),
        });
        this.addCommand({
            langKey: "openMcpServers",
            hotkey: "",
            callback: () => openMcpServersDialog(this as any),
        });
        this.addCommand({
            langKey: "openVaultLog",
            hotkey: "",
            callback: () => void openVaultLogDialog(this as any),
        });
        this.addCommand({
            langKey: "vaultLogRecordNow",
            hotkey: "",
            callback: () => {
                void recordVaultLog(this as any, "manual", {force: true}).then(res => {
                    showMessage(res.record ? "已记录当前库快照" : "当前库无变化，未新增记录", 2500, "info");
                }).catch((e: any) => {
                    showMessage(`记录失败：${e?.message || e}`, 4000, "error");
                });
            },
        });
        this.addCommand({
            langKey: "openMaintenanceCenter",
            hotkey: "",
            callback: () => openMaintenanceCenterDialog(this as any),
        });
        this.addCommand({
            langKey: "cleanupSyncConflicts",
            hotkey: "",
            callback: () => void cleanupSyncConflictsFromCommand((this as any).name),
        });
        this.addCommand({
            langKey: "maintenanceBackupNow",
            hotkey: "",
            callback: () => void this.maintenanceBackupNow(),
        });
        this.addCommand({
            langKey: "maintenanceVerifyLatest",
            hotkey: "",
            callback: () => void this.maintenanceVerifyLatest(),
        });
        this.addCommand({
            langKey: "maintenanceRunPlan",
            hotkey: "",
            callback: () => void this.maintenanceRunPlanNow(),
        });
        this.addCommand({
            langKey: "maintenanceFindDuplicates",
            hotkey: "",
            callback: () => this.openMaintenanceOps("dedupe"),
        });
        this.addCommand({
            langKey: "maintenanceRollbackLatest",
            hotkey: "",
            callback: () => void this.maintenanceRollbackLatest(true),
        });
        this.addCommand({
            langKey: "openVoicePanel",
            hotkey: "",
            callback: () => this.openVoicePanel(),
        });
        this.addCommand({
            langKey: "speakCurrentNote",
            hotkey: "",
            callback: () => void voiceSpeakCurrentNote(this as any),
        });
        this.addCommand({
            langKey: "speakFromCursor",
            hotkey: "",
            callback: () => void voiceSpeakFromCursor(this as any),
        });
        this.addCommand({
            langKey: "enqueueCurrentNote",
            hotkey: "",
            callback: () => void voiceEnqueueCurrentNote(this as any),
        });
        this.addCommand({
            langKey: "togglePauseSpeaking",
            hotkey: "",
            callback: () => voiceTogglePause(),
        });
        this.addCommand({
            langKey: "speakSelectedText",
            hotkey: "",
            callback: () => void voiceSpeakSelection(this as any),
        });
        this.addCommand({
            langKey: "speakCurrentSummary",
            hotkey: "",
            callback: () => void voiceSpeakCurrentNoteSummarized(this as any),
        });
        this.addCommand({
            langKey: "stopSpeaking",
            hotkey: "",
            callback: () => voiceStop(),
        });
        this.addCommand({
            langKey: "openCodeSymbols",
            hotkey: "",
            callback: () => void openCodeSymbolSearchDialog(this as any),
        });
        this.addCommand({
            langKey: "importCodeProject",
            hotkey: "",
            callback: () => void openCodeProjectImportDialog(this as any),
        });
        this.addCommand({
            langKey: "saveAllOpenFiles",
            hotkey: "",
            callback: () => void this.saveAllOpenFiles(),
        });
        this.addCommand({
            langKey: "openTracetime",
            hotkey: "",
            callback: () => openTracetimeDialog(this),
        });
        this.addCommand({
            langKey: "openDuplicateAttachments",
            hotkey: "",
            callback: () => openDuplicateAttachmentsDialog(this),
        });
        this.addCommand({
            langKey: "openAttachmentManager",
            hotkey: "",
            callback: () => openAttachmentManagerDialog(this),
        });
        this.addCommand({
            langKey: "organizeMarkdownAttachments",
            hotkey: "",
            callback: () => void this.runOrganizeActiveMarkdown(),
        });
        this.addCommand({
            langKey: "toggleAlwaysNewTab",
            hotkey: "",
            callback: () => void setAlwaysNewTab(this, !isAlwaysNewTab()).then(() => showMessage(isAlwaysNewTab() ? "已开启总是新开页签" : "已关闭总是新开页签", 2000, "info")),
        });
        this.addCommand({
            langKey: "togglePreventDuplicateTabs",
            hotkey: "",
            callback: () => void savePreventDuplicateTabs(this, !isPreventDuplicateTabs()).then(() => showMessage(isPreventDuplicateTabs() ? "已开启避免重复页签" : "已关闭避免重复页签（允许重复打开）", 2000, "info")),
        });
        this.addCommand({
            langKey: "togglePreviewTabs",
            hotkey: "",
            callback: () => void savePreviewTabs(this, !isPreviewTabs()).then(() => showMessage(isPreviewTabs() ? "已开启预览页签" : "已关闭预览页签", 2000, "info")),
        });
        this.addCommand({
            langKey: "toggleDeduplicateAcrossTabGroups",
            hotkey: "",
            callback: () => void saveDeduplicateAcrossTabGroups(this, !isDeduplicateAcrossTabGroups()).then(() => showMessage(isDeduplicateAcrossTabGroups() ? "已开启跨分屏去重" : "已关闭跨分屏去重（只复用当前分屏页签）", 2000, "info")),
        });
        this.addCommand({
            langKey: "toggleReuseUnmodifiedTab",
            hotkey: "",
            callback: () => void saveReuseUnmodifiedTab(this, !isReuseUnmodifiedTab()).then(() => showMessage(isReuseUnmodifiedTab() ? "已开启未修改才复用页签（有未保存修改时自动新开）" : "已关闭未修改才复用页签", 2500, "info")),
        });
        this.addCommand({
            langKey: "toggleTabWheelScroll",
            hotkey: "",
            callback: () => void saveTabWheelScroll(this, !isTabWheelScroll()).then(() => showMessage(isTabWheelScroll() ? "已开启标签栏滚轮横向滚动" : "已关闭标签栏滚轮横向滚动", 2200, "info")),
        });
        this.addCommand({
            langKey: "backfillAttachmentSidecars",
            hotkey: "",
            callback: () => void (async () => {
                showMessage("开始回填附件元数据笔记…", 2500, "info");
                const r = await backfillAttachmentSidecarsData(this as any);
                showMessage(`附件回填完成：新建 ${r.created}，跳过 ${r.skipped}，共 ${r.total} 个附件`, 5000, "info");
            })(),
        });
        this.addCommand({
            langKey: "createSidecarForActive",
            hotkey: "",
            callback: () => void createSidecarForActiveAttachment(this as any),
        });
        this.addCommand({
            langKey: "createSidecarsForUnlinked",
            hotkey: "",
            callback: () => void (async () => {
                const r = await createSidecarsForUnlinkedAttachments(this as any);
                showMessage(r.total ? `已为 ${r.total} 个未链接附件处理元数据笔记：新建 ${r.created}，跳过 ${r.skipped}` : "没有发现未链接的附件文件", 5000, "info");
            })(),
        });
        this.addCommand({
            langKey: "rebuildAttachmentIndex",
            hotkey: "",
            callback: () => void (async () => {
                const r = await rebuildAttachmentIndexData(this as any);
                showMessage(`附件索引已重建：${r.count} 条 → ${r.notePath}${r.basePath ? `；Base：${r.basePath}` : ""}`, 5000, "info");
            })(),
        });
        this.addCommand({
            langKey: "ensureAttachmentBaseFile",
            hotkey: "",
            callback: () => void (async () => {
                const basePath = await ensureAttachmentBaseFileData(this as any);
                showMessage(basePath
                    ? `附件索引 Base 文件已就绪：${basePath}`
                    : "未生成 Base：需要专门文件夹模式并开启「生成附件索引 Base 文件」", 5000, basePath ? "info" : "error");
            })(),
        });
        // 任意浮层 → 页签 / 分离窗口
        this.addCommand({
            langKey: "dialogToTab",
            hotkey: "",
            callback: () => {
                void promoteTopDialogToTab(this).then((ok) => {
                    if (!ok) showMessage("当前没有可转换的浮层", 3000, "info");
                });
            },
        });
        this.addCommand({
            langKey: "dialogToWindow",
            hotkey: "",
            callback: () => {
                if (!promoteTopDialogToWindow(this)) {
                    showMessage("当前浮层不支持在新窗口打开（只有登记过重建函数的浮层可以）", 5000, "info");
                }
            },
        });
        this.addCommand({
            langKey: "openAttachmentImport",
            hotkey: "",
            callback: () => openAttachmentImportDialog(this),
        });
        this.addCommand({
            langKey: "shareInbox",
            hotkey: "",
            callback: () => openShareInboxDialog(this),
        });
        this.addCommand({
            langKey: "openDocHighlights",
            hotkey: "",
            callback: () => openDocHighlightsDialog(this),
        });
        this.addCommand({
            langKey: "openDocClean",
            hotkey: "",
            callback: () => openDocCleanDialog(this),
        });
        this.addCommand({
            langKey: "docAssistActions",
            hotkey: "",
            callback: () => openDocAssistActionsDialog(this),
        });
        this.addCommand({
            langKey: "docMergeSelectionList",
            hotkey: "",
            callback: () => { void runDocAssistAction(this, "mergeList"); },
        });
        this.addCommand({
            langKey: "docBreaksToParagraphs",
            hotkey: "",
            callback: () => { void runDocAssistAction(this, "breaksToParagraphs"); },
        });
        this.addCommand({
            langKey: "docParagraphsToBreaks",
            hotkey: "",
            callback: () => { void runDocAssistAction(this, "paragraphsToBreaks"); },
        });
        this.addCommand({
            langKey: "docBilingualSplit",
            hotkey: "",
            callback: () => { void runDocAssistAction(this, "bilingualSplit"); },
        });
        this.addCommand({
            langKey: "docDeleteTail",
            hotkey: "",
            callback: () => { void runDocAssistAction(this, "deleteTail"); },
        });
        this.addCommand({
            langKey: "docDeleteHead",
            hotkey: "",
            callback: () => { void runDocAssistAction(this, "deleteHead"); },
        });
        this.addCommand({
            langKey: "docCleanBlankLines",
            hotkey: "",
            callback: () => { void runDocAssistCleanOp(this, "blankLines"); },
        });
        this.addCommand({
            langKey: "docCleanTrailingSpace",
            hotkey: "",
            callback: () => { void runDocAssistCleanOp(this, "trailingSpace"); },
        });
        this.addCommand({
            langKey: "docCleanClipListPrefix",
            hotkey: "",
            callback: () => { void runDocAssistCleanOp(this, "clipListPrefix"); },
        });
        this.addCommand({
            langKey: "docCleanAiResidue",
            hotkey: "",
            callback: () => { void runDocAssistCleanOp(this, "aiResidue"); },
        });
        this.addCommand({
            langKey: "docCleanCjkSpace",
            hotkey: "",
            callback: () => { void runDocAssistCleanOp(this, "cjkSpace"); },
        });
        this.addCommand({
            langKey: "docCleanPunctuationToggle",
            hotkey: "",
            callback: () => { void runDocAssistCleanOp(this, "punctuationToggle"); },
        });
        const keyInfoCommands: Array<{langKey: string; label: string; types?: KeyInfoType[]}> = [
            {langKey: "docKeyInfoSummary", label: "全要素摘要"},
            {langKey: "docKeyInfoOutline", label: "标题大纲", types: ["heading"]},
            {langKey: "docKeyInfoEmphasis", label: "重点句", types: ["bold", "highlight", "italic"]},
            {langKey: "docKeyInfoKeypoints", label: "核心要点", types: ["bold", "highlight", "codeBlock", "blockquote"]},
            {langKey: "docKeyInfoCode", label: "代码块清单", types: ["codeBlock", "inlineCode"]},
            {langKey: "docKeyInfoLinks", label: "标签与双链", types: ["tag", "link"]},
            {langKey: "docKeyInfoQuote", label: "引述块", types: ["blockquote"]},
        ];
        for (const command of keyInfoCommands) {
            this.addCommand({
                langKey: command.langKey,
                hotkey: "",
                callback: () => { void runDocAssistKeyInfo(this, command.label, command.types); },
            });
        }
        this.addCommand({
            langKey: "openLinter",
            hotkey: "",
            callback: () => openLinterDialog(this as any),
        });
        const insertSyncBlock = (kind: "single" | "multi" | "date") => {
            const selection = getVisibleMarkdownSelection(this as any);
            const snippet = "\n\n" + buildSyncEmbedSnippet(kind, selection) + "\n\n";
            if (!insertMarkdownIntoVisibleTab(this as any, snippet)) {
                showMessage("请先打开可编辑的 Markdown 页签", 3000, "info");
            }
        };
        this.addCommand({
            langKey: "insertSyncEmbed",
            hotkey: "",
            callback: () => insertSyncBlock("single"),
        });
        this.addCommand({
            langKey: "insertMultiSyncEmbed",
            hotkey: "",
            callback: () => insertSyncBlock("multi"),
        });
        this.addCommand({
            langKey: "insertSyncEmbedDate",
            hotkey: "",
            callback: () => insertSyncBlock("date"),
        });
        this.addCommand({
            langKey: "insertTasksQueryBlock",
            hotkey: "",
            callback: () => {
                const snippet = "\n\n```tasks\nnot done\nsort by due\ngroup by path\nlimit 20\n```\n\n";
                if (!insertMarkdownIntoVisibleTab(this as any, snippet)) {
                    showMessage("请先打开可编辑的 Markdown 页签", 3000, "info");
                }
            },
        });
        this.addCommand({
            langKey: "refreshSyncEmbeds",
            hotkey: "",
            callback: () => {
                const count = requestSyncEmbedsRefresh();
                showMessage(count ? `已刷新 ${count} 个同步嵌入` : "当前没有同步嵌入卡片", 2500, "info");
            },
        });
        this.addCommand({
            langKey: "openPropertyBrowser",
            hotkey: "",
            callback: () => openPropertyBrowserDialog(this),
        });
        this.addCommand({
            langKey: "openPropertyQuery",
            hotkey: "",
            callback: () => openPropertyQueryDialog(this),
        });
        this.addCommand({
            langKey: "openLmathSettings",
            hotkey: "",
            callback: () => openLmathSettingsDialog(this),
        });
        this.addCommand({
            langKey: "openDataviewSettings",
            hotkey: "",
            callback: () => openDataviewSettingsDialog(this),
        });
        this.addCommand({
            langKey: "openMusicPlayer",
            hotkey: "",
            callback: () => openMusicPlayerDialog(this),
        });
        this.addCommand({
            langKey: "openMessageCenter",
            hotkey: "",
            callback: () => openMessagesTab(this as any),
        });
        this.addCommand({
            langKey: "scrollViewTop",
            hotkey: "",
            callback: () => {
                if (!scrollActiveViewTo("top")) showMessage("当前页签没有可滚动的区域", 2000, "info");
            },
        });
        const runFoldAnywhere = (action: (view: NonNullable<ReturnType<typeof getActiveCm6View>>) => boolean | number, emptyHint: string) => {
            const view = getActiveCm6View();
            if (!view) {
                showMessage("当前没有可编辑的 Markdown 页签", 2200, "info");
                return;
            }
            const result = action(view);
            if (result === false || result === 0) showMessage(emptyHint, 2400, "info");
        };
        this.addCommand({
            langKey: "foldAnywhereSelection",
            hotkey: "",
            callback: () => runFoldAnywhere(view => foldAnywhereSelection(view), "请先选择要折叠的文本"),
        });
        this.addCommand({
            langKey: "foldAnywhereAtCursor",
            hotkey: "",
            callback: () => runFoldAnywhere(view => foldAnywhereAtCursor(view), "当前光标不在成对折叠标记区间内"),
        });
        this.addCommand({
            langKey: "unfoldAnywhereAtCursor",
            hotkey: "",
            callback: () => runFoldAnywhere(view => unfoldAnywhereAtCursor(view), "当前光标不在成对折叠标记区间内"),
        });
        this.addCommand({
            langKey: "foldAnywhereAllRegions",
            hotkey: "",
            callback: () => runFoldAnywhere(view => foldAnywhereAllMarkerRegions(view), "当前文档没有成对折叠标记"),
        });
        this.addCommand({
            langKey: "foldAnywhereLineRegions",
            hotkey: "",
            callback: () => runFoldAnywhere(view => foldAnywhereLineRegions(view), "当前文档没有按行折叠标记"),
        });
        this.addCommand({
            langKey: "foldAnywhereInsertStart",
            hotkey: "",
            callback: () => runFoldAnywhere(view => insertFoldAnywhereMarker(view, this.config.cm6FoldStartMarker || DEFAULT_CONFIG.cm6FoldStartMarker), "请将光标放在空选区位置"),
        });
        this.addCommand({
            langKey: "foldAnywhereInsertEnd",
            hotkey: "",
            callback: () => runFoldAnywhere(view => insertFoldAnywhereMarker(view, this.config.cm6FoldEndMarker || DEFAULT_CONFIG.cm6FoldEndMarker), "请将光标放在空选区位置"),
        });
        this.addCommand({
            langKey: "foldAnywhereInsertLineStart",
            hotkey: "",
            callback: () => runFoldAnywhere(view => insertFoldAnywhereMarker(view, this.config.cm6FoldLineStartMarker || DEFAULT_CONFIG.cm6FoldLineStartMarker), "请将光标放在空选区位置"),
        });
        this.addCommand({
            langKey: "foldAnywhereInsertLineEnd",
            hotkey: "",
            callback: () => runFoldAnywhere(view => insertFoldAnywhereMarker(view, this.config.cm6FoldLineEndMarker || DEFAULT_CONFIG.cm6FoldLineEndMarker), "请将光标放在空选区位置"),
        });
        this.addCommand({
            langKey: "foldAnywhereRemoveMarkers",
            hotkey: "",
            callback: () => runFoldAnywhere(view => removeFoldAnywhereMarkers(view), "当前文档没有折叠标记"),
        });
        this.addCommand({
            langKey: "scrollViewBottom",
            hotkey: "",
            callback: () => {
                if (!scrollActiveViewTo("bottom")) showMessage("当前页签没有可滚动的区域", 2000, "info");
            },
        });
        this.addCommand({
            langKey: "openDictionary",
            hotkey: "",
            callback: () => openDictDialog("", "", this as any),
        });
        this.addCommand({
            langKey: "openWordbook",
            hotkey: "",
            callback: () => openWordbookDialog(this),
        });
        this.addCommand({
            langKey: "openEudicSync",
            hotkey: "",
            callback: () => void openEudicSyncDialog(this),
        });
        this.addCommand({
            langKey: "openHeadingTools",
            hotkey: "",
            callback: () => openHeadingToolsDialog(this as any),
        });
        this.addCommand({
            langKey: "openHeadingToolsSplit",
            hotkey: "",
            callback: () => openHeadingToolsDialog(this as any, "split"),
        });
        this.addCommand({
            langKey: "openHeadingToolsMerge",
            hotkey: "",
            callback: () => openHeadingToolsDialog(this as any, "merge"),
        });
        this.addCommand({
            langKey: "headingMergeFolder",
            hotkey: "",
            callback: () => void mergeActiveFolderQuick(this as any),
        });
        this.addCommand({
            langKey: "headingExpandLinks",
            hotkey: "",
            callback: () => void expandActiveHeadingLinksQuick(this as any),
        });
        this.addCommand({
            langKey: "openNoteInsights",
            hotkey: "",
            callback: () => openNoteInsightsDialog(this as any),
        });
        this.addCommand({
            langKey: "openNoteInsightsCurrent",
            hotkey: "",
            callback: () => openNoteInsightsDialog(this as any, "current"),
        });
        this.addCommand({
            langKey: "noteInsightsRefresh",
            hotkey: "",
            callback: () => {
                const count = refreshOpenNoteInsights();
                if (!count) showMessage("没有打开的笔记速览窗口", 2600, "info");
            },
        });
        this.addCommand({
            langKey: "openRelatedNotes",
            hotkey: "",
            callback: () => openRelatedNotesDialog(this as any),
        });
        this.addCommand({
            langKey: "openMaterialIconSettings",
            hotkey: "",
            callback: () => openMaterialIconDialog(this as any),
        });
        this.addCommand({
            langKey: "openRandomRelatedNote",
            hotkey: "",
            callback: () => void openRandomRelatedNote(this as any),
        });
        this.addCommand({
            langKey: "insertSmartConnectionsBlock",
            hotkey: "",
            callback: () => {
                const snippet = buildSmartConnectionsCodeblock({limit: 5, show_score: true, show_snippet: true});
                if (!insertMarkdownIntoVisibleTab(this as any, `\n${snippet}`)) {
                    showMessage("请先打开可编辑的 Markdown 页签", 2600, "info");
                    return;
                }
                showMessage("已插入 smart-connections 代码块", 2200, "info");
            },
        });
        this.addCommand({
            langKey: "tableFormat",
            hotkey: "",
            callback: () => runTableCommand(view => tableFormatCommand(view)),
        });
        this.addCommand({
            langKey: "tableFormatAll",
            hotkey: "",
            callback: () => runTableCommand(view => tableFormatAllCommand(view)),
        });
        this.addCommand({
            langKey: "tableSortAsc",
            hotkey: "",
            callback: () => runTableCommand(view => tableSortCommand(view, 1)),
        });
        this.addCommand({
            langKey: "tableSortDesc",
            hotkey: "",
            callback: () => runTableCommand(view => tableSortCommand(view, -1)),
        });
        this.addCommand({
            langKey: "tableTranspose",
            hotkey: "",
            callback: () => runTableCommand(view => tableTransposeCommand(view)),
        });
        this.addCommand({
            langKey: "tableEvaluateFormulas",
            hotkey: "",
            callback: () => runTableFormulaCommand(),
        });
        this.addCommand({
            langKey: "tableEscape",
            hotkey: "",
            callback: () => runTableCommand(view => tableEscapeCommand(view)),
        });
        this.addCommand({
            langKey: "tableNextCell",
            hotkey: "",
            callback: () => runTableCommand(view => tableNextCellCommand(view)),
        });
        this.addCommand({
            langKey: "tablePreviousCell",
            hotkey: "",
            callback: () => runTableCommand(view => tablePreviousCellCommand(view)),
        });
        this.addCommand({
            langKey: "tableNextRow",
            hotkey: "",
            callback: () => runTableCommand(view => tableNextRowCommand(view)),
        });
        this.addCommand({
            langKey: "tableInsertColLeft",
            hotkey: "",
            callback: () => runTableCommand(view => tableInsertColumnLeft(view)),
        });
        this.addCommand({
            langKey: "tableInsertColRight",
            hotkey: "",
            callback: () => runTableCommand(view => tableInsertColumnRight(view)),
        });
        this.addCommand({
            langKey: "tableDeleteCol",
            hotkey: "",
            callback: () => runTableCommand(view => tableDeleteColumn(view)),
        });
        this.addCommand({
            langKey: "tableMoveColLeft",
            hotkey: "",
            callback: () => runTableCommand(view => tableMoveColumnLeft(view)),
        });
        this.addCommand({
            langKey: "tableMoveColRight",
            hotkey: "",
            callback: () => runTableCommand(view => tableMoveColumnRight(view)),
        });
        this.addCommand({
            langKey: "tableInsertRowAbove",
            hotkey: "",
            callback: () => runTableCommand(view => tableInsertRowAbove(view)),
        });
        this.addCommand({
            langKey: "tableInsertRowBelow",
            hotkey: "",
            callback: () => runTableCommand(view => tableInsertRowBelow(view)),
        });
        this.addCommand({
            langKey: "tableDeleteRow",
            hotkey: "",
            callback: () => runTableCommand(view => tableDeleteRow(view)),
        });
        this.addCommand({
            langKey: "tableMoveRowUp",
            hotkey: "",
            callback: () => runTableCommand(view => tableMoveRowUp(view)),
        });
        this.addCommand({
            langKey: "tableMoveRowDown",
            hotkey: "",
            callback: () => runTableCommand(view => tableMoveRowDown(view)),
        });
        this.addCommand({
            langKey: "tableAlignLeft",
            hotkey: "",
            callback: () => runTableCommand(view => tableAlignColumnCommand(view, "left")),
        });
        this.addCommand({
            langKey: "tableAlignCenter",
            hotkey: "",
            callback: () => runTableCommand(view => tableAlignColumnCommand(view, "center")),
        });
        this.addCommand({
            langKey: "tableAlignRight",
            hotkey: "",
            callback: () => runTableCommand(view => tableAlignColumnCommand(view, "right")),
        });
        this.addCommand({
            langKey: "tableAlignClear",
            hotkey: "",
            callback: () => runTableCommand(view => tableAlignColumnCommand(view, null)),
        });
        this.addCommand({
            langKey: "tableCopyCsv",
            hotkey: "",
            callback: () => copyTableCsvCommand(),
        });
        this.addCommand({
            langKey: "tableExportCsv",
            hotkey: "",
            callback: () => exportTableCsvCommand(),
        });
        this.addCommand({
            langKey: "tableControlBar",
            hotkey: "",
            callback: () => {
                const enabled = toggleTableControls();
                showMessage(enabled ? "已开启表格控制工具条：光标进入表格时显示" : "已关闭表格控制工具条", 2200, "info");
            },
        });
        this.addCommand({
            langKey: "openNativeTagCenter",
            hotkey: "",
            callback: () => openNativeTagCenterDialog(this, () => this.refreshFileTrees()),
        });
        this.addCommand({
            langKey: "tagPagesOpenPage",
            hotkey: "",
            callback: () => openTagPageDialog(this, () => this.refreshFileTrees()),
        });
        this.addCommand({
            langKey: "tagPagesRename",
            hotkey: "",
            callback: () => openTagRenameDialog(this, () => this.refreshFileTrees()),
        });
        this.addCommand({
            langKey: "tagPagesQuickTag",
            hotkey: "",
            callback: () => openTagQuickDialog(this, () => this.refreshFileTrees()),
        });
        this.addCommand({
            langKey: "tagPagesCreatePage",
            hotkey: "",
            callback: () => openTagCreateNoteDialog(this, () => this.refreshFileTrees()),
        });
        this.addCommand({
            langKey: "openQuickAdd",
            hotkey: "",
            callback: () => void openQuickAddDialog(this),
        });
        this.addCommand({
            langKey: "quickAddRunSaved",
            hotkey: "",
            callback: () => void runQuickAddSavedChoice(this),
        });
        this.addCommand({
            langKey: "quickAddTemplateFolder",
            hotkey: "",
            callback: () => void runQuickAddFromTemplateFolder(this),
        });
        this.addCommand({
            langKey: "quickAddApplyTemplate",
            hotkey: "",
            callback: () => void applyTemplateToActiveFileInteractive(this),
        });
        this.addCommand({
            langKey: "openConfigProfiles",
            hotkey: "",
            callback: () => void openConfigProfilesDialog(this),
        });
        this.addCommand({
            langKey: "saveConfigProfileCurrent",
            hotkey: "",
            callback: () => void saveCurrentConfigAsNewProfile(this),
        });
        this.addCommand({
            langKey: "openExternalRenameSettings",
            hotkey: "",
            callback: () => openExternalRenameDialog(this as any),
        });
        this.addCommand({
            langKey: "openNestedProperties",
            hotkey: "",
            callback: () => void openNestedPropertiesDialog(this),
        });
        this.addCommand({
            langKey: "openPdfCenter",
            hotkey: "",
            callback: () => openPdfAnnotationDialog(this),
        });
        this.addCommand({
            langKey: "pdfOpenCurrentAnnotations",
            hotkey: "",
            callback: () => {
                const info = activePdfTabOrToast(this);
                if (info) openPdfAnnotationDialog(this, {pdfPath: info.path});
            },
        });
        this.addCommand({
            langKey: "pdfRefreshCenter",
            hotkey: "",
            callback: () => {
                const count = refreshOpenPdfAnnotationDialogs();
                if (!count) showMessage("没有打开的 PDF 标注中心", 2600, "info");
            },
        });
        this.addCommand({
            langKey: "pdfExtractPick",
            hotkey: "",
            callback: () => {
                openFilePicker({
                    rootPath: this.getFileTreeRoot(),
                    title: "选择 PDF 并提取文本",
                    filter: (path) => /\.pdf$/i.test(path),
                    onPick: (path) => openPdfExtractDialog(this as any, path, "text", 1),
                });
            },
        });
        this.addCommand({
            langKey: "pdfCopySelectionRef",
            hotkey: "",
            callback: () => void copyActivePdfSelectionCitation(this),
        });
        this.addCommand({
            langKey: "pdfCopyPageLink",
            hotkey: "",
            callback: () => void copyActivePdfPageLink(this),
        });
        this.addCommand({
            langKey: "pdfCopyViewLink",
            hotkey: "",
            callback: () => void copyActivePdfViewLink(this),
        });
        this.addCommand({
            langKey: "pdfCopyAnnotationsLinks",
            hotkey: "",
            callback: () => void copyActivePdfAnnotationsLinks(this),
        });
        this.addCommand({
            langKey: "pdfToggleAutoCopy",
            hotkey: "",
            callback: () => toggleActivePdfAutoCopy(this),
        });
        this.addCommand({
            langKey: "pdfRectSelection",
            hotkey: "",
            callback: () => toggleActivePdfRectSelection(this),
        });
        this.addCommand({
            langKey: "pdfAddOutlineBookmark",
            hotkey: "",
            callback: () => openActivePdfAddOutline(this),
        });
        this.addCommand({
            langKey: "pdfEditPageLabels",
            hotkey: "",
            callback: () => openActivePdfPageLabels(this),
        });
        this.addCommand({
            langKey: "pdfZoomIn",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "放大 PDF", viewer => viewer.zoomIn?.()),
        });
        this.addCommand({
            langKey: "pdfZoomOut",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "缩小 PDF", viewer => viewer.zoomOut?.()),
        });
        this.addCommand({
            langKey: "pdfFitHeight",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "适配 PDF 页面高度", viewer => viewer.fitHeight?.()),
        });
        this.addCommand({
            langKey: "pdfGoToPage",
            hotkey: "",
            callback: () => focusActivePdfPageInput(this),
        });
        this.addCommand({
            langKey: "pdfFind",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "打开 PDF 查找", viewer => {
                if (typeof viewer.openFind === "function") viewer.openFind();
                else showMessage("当前 PDF 页签不支持全文查找", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfFindNext",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "查找下一个匹配", viewer => viewer.findNext?.()),
        });
        this.addCommand({
            langKey: "pdfFindPrev",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "查找上一个匹配", viewer => viewer.findPrev?.()),
        });
        this.addCommand({
            langKey: "pdfThumbnailSidebar",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "打开 PDF 缩略图侧栏", viewer => {
                if (typeof viewer.toggleSidebar === "function") viewer.toggleSidebar("thumbnails");
                else showMessage("当前 PDF 页签不支持缩略图侧栏", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfOutlineSidebar",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "打开 PDF 大纲侧栏", viewer => {
                if (typeof viewer.toggleSidebar === "function") viewer.toggleSidebar("outline");
                else showMessage("当前 PDF 页签不支持大纲侧栏", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfCloseSidebar",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "关闭 PDF 侧栏", viewer => viewer.closeSidebar?.()),
        });
        this.addCommand({
            langKey: "pdfCopyOutlineList",
            hotkey: "",
            callback: () => void callActivePdfViewer(this, "复制 PDF 大纲为列表", viewer => {
                if (typeof viewer.copyOutlineAs === "function") void viewer.copyOutlineAs("list");
                else showMessage("当前 PDF 页签不支持复制大纲", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfCopyOutlineHeadings",
            hotkey: "",
            callback: () => void callActivePdfViewer(this, "复制 PDF 大纲为标题", viewer => {
                if (typeof viewer.copyOutlineAs === "function") void viewer.copyOutlineAs("heading");
                else showMessage("当前 PDF 页签不支持复制大纲", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfToggleAutoFocus",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "切换 PDF 自动聚焦", viewer => {
                if (typeof viewer.toggleAutoFocus === "function") viewer.toggleAutoFocus();
                else showMessage("当前 PDF 页签不支持自动聚焦", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfToggleAutoPaste",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "切换 PDF 自动粘贴", viewer => {
                if (typeof viewer.toggleAutoPaste === "function") viewer.toggleAutoPaste();
                else showMessage("当前 PDF 页签不支持自动粘贴", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfCopyFormatMenu",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "打开 PDF 复制格式菜单", viewer => {
                if (typeof viewer.openCopyFormatMenu === "function") viewer.openCopyFormatMenu();
                else showMessage("当前 PDF 页签不支持复制格式菜单", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfDisplayTextFormatMenu",
            hotkey: "",
            callback: () => callActivePdfViewer(this, "打开 PDF 显示文本格式菜单", viewer => {
                if (typeof viewer.openDisplayTextFormatMenu === "function") viewer.openDisplayTextFormatMenu();
                else showMessage("当前 PDF 页签不支持显示文本格式菜单", 2600, "info");
            }),
        });
        this.addCommand({
            langKey: "pdfExtractActive",
            hotkey: "",
            callback: () => {
                const info = activePdfTabOrToast(this);
                if (info) openPdfExtractDialog(this as any, info.path, "text", info.page);
            },
        });
        this.addCommand({
            langKey: "pdfNativeAnnotations",
            hotkey: "",
            callback: () => {
                const info = activePdfTabOrToast(this);
                if (info) openPdfExtractDialog(this as any, info.path, "native-annotations", info.page);
            },
        });
        this.addCommand({
            langKey: "pdfInsertNativeAnnotations",
            hotkey: "",
            callback: () => void insertPdfNativeAnnotationsIntoNote(this),
        });
        this.addCommand({
            langKey: "pdfReport",
            hotkey: "",
            callback: () => void runPdfAnnotationReport(this, false),
        });
        this.addCommand({
            langKey: "pdfReportActive",
            hotkey: "",
            callback: () => void runPdfAnnotationReport(this, true),
        });
        this.addCommand({
            langKey: "openMetaBind",
            hotkey: "",
            callback: () => void openMetaBindDialog(this),
        });
        this.addCommand({
            langKey: "openKanbanBoard",
            hotkey: "",
            callback: () => void openKanbanBoardDialog(this),
        });
        this.addCommand({
            langKey: "kanbanNewBoard",
            hotkey: "",
            callback: () => createKanbanBoardDialog(this),
        });
        this.addCommand({
            langKey: "kanbanConvertEmpty",
            hotkey: "",
            callback: () => void convertActiveNoteToKanban(this),
        });
        this.addCommand({
            langKey: "kanbanArchiveDone",
            hotkey: "",
            callback: () => void archiveActiveKanban(this),
        });
        this.addCommand({
            langKey: "kanbanAddLane",
            hotkey: "",
            callback: () => void openKanbanBoardDialog(this, undefined, {action: "add-lane"}),
        });
        this.addCommand({
            langKey: "kanbanViewBoard",
            hotkey: "",
            callback: () => void openKanbanBoardDialog(this, undefined, {action: "view-board"}),
        });
        this.addCommand({
            langKey: "kanbanViewTable",
            hotkey: "",
            callback: () => void openKanbanBoardDialog(this, undefined, {action: "view-table"}),
        });
        this.addCommand({
            langKey: "kanbanViewList",
            hotkey: "",
            callback: () => void openKanbanBoardDialog(this, undefined, {action: "view-list"}),
        });
        this.addCommand({
            langKey: "kanbanSettings",
            hotkey: "",
            callback: () => void openKanbanBoardDialog(this, undefined, {action: "settings"}),
        });
        const runHoverAction = (action: string) => {
            const visible = action === "open-current" || action === "open-current-file-in-new-popover" || action === "convert-active-pane-to-popover" || action === "open-new-popover" || action === "open-link-in-new-popover"
                ? getVisibleMarkdownContent(this as any)
                : null;
            const path = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
            if ((action === "open-current" || action === "open-current-file-in-new-popover") && !path) {
                showMessage("请先打开一篇 Markdown 笔记", 2600, "info");
                return;
            }
            if (action === "open-new-popover" || action === "open-link-in-new-popover") {
                if (!path) {
                    showMessage("请先打开一篇 Markdown 笔记以挂载悬浮窗宿主", 2800, "info");
                    return;
                }
            }
            if (action === "open-link-in-new-popover") {
                const view = getActiveCm6View();
                if (!view) {
                    showMessage("请先在 Markdown 编辑器中放置光标", 2800, "info");
                    return;
                }
                const pos = view.state.selection.main.head;
                const line = view.state.doc.lineAt(pos);
                const hit = findLinkInLine(line.text, pos - line.from);
                if (!hit) {
                    showMessage("光标不在链接（[[双链]] 或 Markdown 链接）上", 2800, "info");
                    return;
                }
                void runHoverEditorCommand("open-link-in-new-popover", path, {rawUrl: hit.raw, fromPath: path}).then(ok => {
                    if (!ok) showMessage("当前页签未挂载悬停编辑器", 2600, "info");
                });
                return;
            }
            if (action === "convert-active-pane-to-popover" && !path) {
                showMessage("请先打开一篇 Markdown 笔记", 2600, "info");
                return;
            }
            void runHoverEditorCommand(action, path || undefined).then(ok => {
                if (!ok) {
                    const msg = action === "open-current" || action === "open-current-file-in-new-popover" || action === "open-new-popover" || action === "convert-active-pane-to-popover"
                        ? "当前页签未挂载悬停编辑器"
                        : "当前没有打开的悬浮编辑窗";
                    showMessage(msg, 2600, "info");
                    return;
                }
                if (action === "convert-active-pane-to-popover" && visible?.tab) {
                    const parent = (visible.tab as any).parent;
                    if (parent && typeof parent.close === "function") {
                        try { parent.close(); } catch { /* ignore */ }
                    }
                }
            });
        };
        const hoverPaletteCommands: Array<[string, string]> = [
            ["hoverOpenCurrent", "open-current"],
            ["hoverOpenCurrentFileInNewPopover", "open-current-file-in-new-popover"],
            ["hoverOpenNew", "open-new-popover"],
            ["hoverOpenLink", "open-link-in-new-popover"],
            ["hoverConvertActive", "convert-active-pane-to-popover"],
            ["hoverMinimize", "minimize"],
            ["hoverRestore", "restore"],
            ["hoverBounce", "bounce"],
            ["hoverDock", "dock"],
            ["hoverSnapLeft", "snap-left"],
            ["hoverSnapRight", "snap-right"],
            ["hoverSnapTop", "snap-top"],
            ["hoverSnapBottom", "snap-bottom"],
            ["hoverSnapTopLeft", "snap-top-left"],
            ["hoverSnapTopRight", "snap-top-right"],
            ["hoverSnapBottomLeft", "snap-bottom-left"],
            ["hoverSnapBottomRight", "snap-bottom-right"],
        ];
        for (const [langKey, action] of hoverPaletteCommands) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => runHoverAction(action),
            });
        }
        this.addCommand({
            langKey: "openUnifiedSearch",
            hotkey: "",
            callback: () => void openUnifiedSearchDialog(this),
        });
        this.addCommand({
            langKey: "openOcr",
            hotkey: "",
            callback: () => void openOcrDialog(this),
        });
        this.addCommand({
            langKey: "openTextExtractorSettings",
            hotkey: "",
            callback: () => void openTextExtractorSettingsDialog(this),
        });
        this.addCommand({
            langKey: "textExtractorActiveToClipboard",
            hotkey: "",
            callback: () => {
                const p = activeExtractablePath(this);
                if (!p) {
                    showMessage("当前没有可提取文本的 PDF / Office / 图片页签", 3000, "info");
                    return;
                }
                void extractTextToClipboard(this, p).catch(() => {});
            },
        });
        this.addCommand({
            langKey: "textExtractorActiveToNewNote",
            hotkey: "",
            callback: () => {
                const p = activeExtractablePath(this);
                if (!p) {
                    showMessage("当前没有可提取文本的 PDF / Office / 图片页签", 3000, "info");
                    return;
                }
                void extractTextToNewNote(this, p).catch(() => {});
            },
        });
        this.addCommand({
            langKey: "openDaemonPanel",
            hotkey: "",
            callback: () => openDaemonDialog(),
        });
        this.addCommand({
            langKey: "openTopbarOrganizer",
            hotkey: "",
            callback: () => openTopbarOrganizerDialog(this as any),
        });
        this.addCommand({
            langKey: "openQuickSwitcher",
            hotkey: "",
            callback: () => this.openQuickSwitcher(),
        });
        this.addCommand({
            langKey: "openImageSearch",
            hotkey: "",
            callback: () => this.openImageSearch(),
        });

        // 命令:打开终端
        this.addCommand({
            langKey: "openTerminal",
            hotkey: "⌃`",
            callback: () => this.openTerminal(this.getFileTreeRoot()),
        });
        this.addCommand({
            langKey: "openTerminalProfile",
            hotkey: "",
            callback: () => void openTerminalProfilePicker(this as any),
        });
        this.addCommand({
            langKey: "terminalFind",
            hotkey: "",
            callback: () => {
                if (!openTerminalFindInActive(this as any)) showMessage("没有打开的终端", 2200, "info");
            },
        });
        this.addCommand({
            langKey: "terminalSaveHistory",
            hotkey: "",
            callback: () => openSaveActiveTerminalHistoryDialog(this as any),
        });
        this.addCommand({
            langKey: "terminalSaveHtml",
            hotkey: "",
            callback: () => openSaveActiveTerminalHtmlDialog(this as any),
        });
        this.addCommand({
            langKey: "terminalRename",
            hotkey: "",
            callback: () => openTerminalRenameInActive(this as any),
        });
        this.addCommand({
            langKey: "terminalClear",
            hotkey: "",
            callback: () => clearActiveTerminal(this as any),
        });
        this.addCommand({
            langKey: "terminalRestart",
            hotkey: "",
            callback: () => restartActiveTerminal(this as any),
        });
        this.addCommand({
            langKey: "terminalClose",
            hotkey: "",
            callback: () => closeActiveTerminal(this as any),
        });

        // 命令:打开习惯与目标面板(功能开关关闭时提示而不是静默)
        this.addCommand({
            langKey: "openPlanner",
            hotkey: "",
            callback: () => {
                if (!isPlannerActive()) {
                    showMessage("「习惯与目标」已在设置中停用", 3000, "info");
                    return;
                }
                openPlannerTab(this as any);
            },
        });

        // 命令:Markdown 任务当前行操作（task-center 命令面板）
        this.addCommand({
            langKey: "taskNew",
            hotkey: "",
            callback: () => {
                if (!isPlannerActive()) {
                    showMessage("「习惯与目标」已在设置中停用", 3000, "info");
                    return;
                }
                openNewMdTaskDialog(this as any);
            },
        });
        this.addCommand({
            langKey: "taskRefresh",
            hotkey: "",
            callback: () => refreshMdTasksNow(),
        });
        this.addCommand({
            langKey: "taskToggleCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "toggle"),
        });
        this.addCommand({
            langKey: "taskCycleCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "cycle"),
        });
        this.addCommand({
            langKey: "taskDueTodayCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "due-today"),
        });
        this.addCommand({
            langKey: "taskDueTomorrowCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "due-tomorrow"),
        });
        this.addCommand({
            langKey: "tasksCreateEdit",
            hotkey: "",
            callback: () => openTasksCreateEditDialog(this as any),
        });
        this.addCommand({
            langKey: "tasksQuickSearch",
            hotkey: "",
            callback: () => openTasksQuickSearchDialog(this as any),
        });
        this.addCommand({
            langKey: "tasksAddQueryFileDefaults",
            hotkey: "",
            callback: () => void addTasksQueryFileDefaultsToActive(this as any),
        });
        this.addCommand({
            langKey: "tasksPostponeCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "postpone"),
        });
        this.addCommand({
            langKey: "taskDueYesterdayCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "due-yesterday"),
        });
        this.addCommand({
            langKey: "taskDueNextWeekCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "due-next-week"),
        });
        this.addCommand({
            langKey: "taskDueClearCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "due-clear"),
        });
        this.addCommand({
            langKey: "taskScheduledTodayCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "scheduled-today"),
        });
        this.addCommand({
            langKey: "taskScheduledTomorrowCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "scheduled-tomorrow"),
        });
        this.addCommand({
            langKey: "taskStartTodayCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "start-today"),
        });
        this.addCommand({
            langKey: "taskStartTomorrowCurrent",
            hotkey: "",
            callback: () => void runMdTaskLineCommand(this as any, "start-tomorrow"),
        });
        for (const [langKey, op] of [
            ["taskPriorityHighestCurrent", "priority-highest"],
            ["taskPriorityHighCurrent", "priority-high"],
            ["taskPriorityMediumCurrent", "priority-medium"],
            ["taskPriorityLowCurrent", "priority-low"],
            ["taskPriorityLowestCurrent", "priority-lowest"],
            ["taskPriorityNoneCurrent", "priority-none"],
        ] as const) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => void runMdTaskLineCommand(this as any, op),
            });
        }
        for (const [langKey, op] of [
            ["taskStatusTodoCurrent", "status-todo"],
            ["taskStatusDoingCurrent", "status-doing"],
            ["taskStatusDoneCurrent", "status-done"],
            ["taskStatusCancelledCurrent", "status-cancelled"],
        ] as const) {
            this.addCommand({
                langKey,
                hotkey: "",
                callback: () => void runMdTaskLineCommand(this as any, op),
            });
        }

        // 命令:打开 OneDrive 同步快捷入口
        this.addCommand({
            langKey: "oneDriveSync",
            hotkey: "",
            callback: () => this.openOdSyncMenu(),
        });

        // 命令:打开 OneDrive 同步面板(侧边栏状态/进度/手动同步)
        this.addCommand({
            langKey: "oneDriveSyncPanel",
            hotkey: "",
            callback: () => this.openOdSyncPanel(),
        });

        // 命令:打开 OneDrive 总历史(按修改时间列文件,点开查看单文件 Graph 版本)
        this.addCommand({
            langKey: "openOneDriveHistory",
            hotkey: "",
            callback: () => openOneDriveHistoryBrowser(this, "onedrive:///", true),
        });

        // 命令:打开同步回收站(本设备记录的云端删除,按 driveItem id 恢复)
        this.addCommand({
            langKey: "oneDriveRecovery",
            hotkey: "",
            callback: () => openOdRecoveryDialog(this),
        });

        // 命令:打开 WebDAV 同步任务
        this.addCommand({
            langKey: "webdavSync",
            hotkey: "",
            callback: () => openWebdavSyncDialog(this),
        });

        // 命令:打开 S3 同步任务
        this.addCommand({
            langKey: "s3Sync",
            hotkey: "",
            callback: () => openS3SyncDialog(this),
        });

        // 命令:打开 Dropbox 同步任务
        this.addCommand({
            langKey: "dropboxSync",
            hotkey: "",
            callback: () => openDropboxSyncDialog(this),
        });

        // 命令:打开 Google Drive 同步任务
        this.addCommand({
            langKey: "gdriveSync",
            hotkey: "",
            callback: () => openGdriveSyncDialog(this),
        });

        // 命令:打开 Self-hosted LiveSync（CouchDB）设置
        this.addCommand({
            langKey: "livesyncOpen",
            hotkey: "",
            callback: () => void openLivesyncDialog(this),
        });
        // 命令:LiveSync 立即同步
        this.addCommand({
            langKey: "livesyncSyncNow",
            hotkey: "",
            callback: async () => {
                const cfg = await loadLivesyncConfig();
                if (cfg.suspended) {
                    showMessage("LiveSync 已挂起，请先在设置中恢复同步", 3000, "info");
                    return;
                }
                const rep = await runLivesyncSync({settings: cfg, trigger: "manual"});
                showMessage(rep.ok ? `LiveSync 同步完成：推送 ${rep.pushed}，拉取 ${rep.pulled}` : `LiveSync 同步失败：${rep.error || "未知错误"}`, rep.ok ? 2600 : 4200, rep.ok ? "info" : "error");
            },
        });
        // 命令:切换 LiveSync 自动同步开关
        this.addCommand({
            langKey: "livesyncToggle",
            hotkey: "",
            callback: async () => {
                const cfg = await loadLivesyncConfig();
                cfg.enabled = !cfg.enabled;
                cfg.suspended = false;
                const saved = await saveLivesyncConfig(cfg);
                restartLivesyncRuntime(this, saved);
                showMessage(saved.enabled ? "LiveSync 自动同步已启用" : "LiveSync 自动同步已暂停", 2400, "info");
            },
        });
        // 命令:挂起/恢复 LiveSync 所有同步
        this.addCommand({
            langKey: "livesyncSuspend",
            hotkey: "",
            callback: async () => {
                const cfg = await loadLivesyncConfig();
                const saved = await setLivesyncSuspended(!cfg.suspended);
                restartLivesyncRuntime(this, saved);
                showMessage(saved.suspended ? "LiveSync 已挂起" : "LiveSync 已恢复", 2400, "info");
            },
        });

        // 命令:打开 Google Drive 浏览器（习惯与目标 → 文件视图内嵌 Drive 浏览器）
        this.addCommand({
            langKey: "gdriveBrowser",
            hotkey: "",
            callback: () => {
                if (!isPlannerActive()) {
                    showMessage("「习惯与目标」已在设置中停用", 3000, "info");
                    return;
                }
                openPlannerTab(this as any, {view: "files"});
                setTimeout(() => {
                    document.querySelector("#syfe-fm-drive")?.scrollIntoView({block: "start", behavior: "smooth"});
                }, 260);
            },
        });

        // 命令:把当前打开的文本文件上传/更新到 Google Drive（对应 Momentum save active file）
        this.addCommand({
            langKey: "gdriveSaveCurrent",
            hotkey: "",
            callback: () => {
                if (!isPlannerActive()) {
                    showMessage("「习惯与目标」已在设置中停用", 3000, "info");
                    return;
                }
                void import("./planner/views/files").then((m) => m.saveCurrentFileToGdrive(this as any));
            },
        });

        // 命令:立即同步所有 Google Drive 任务（对应 Momentum sync now）
        this.addCommand({
            langKey: "gdriveSyncNow",
            hotkey: "",
            callback: () => {
                if (!isPlannerActive()) {
                    showMessage("「习惯与目标」已在设置中停用", 3000, "info");
                    return;
                }
                void import("./planner/views/files").then((m) => m.syncGoogleDriveNow(this as any));
            },
        });

        // 命令:导出可读笔记与月度 Hub（对应 Momentum migrate notes to readable names）
        this.addCommand({
            langKey: "exportReadableNotes",
            hotkey: "",
            callback: () => {
                if (!isPlannerActive()) {
                    showMessage("「习惯与目标」已在设置中停用", 3000, "info");
                    return;
                }
                void (async () => {
                    try {
                        const m = await import("./planner/readable-notes");
                        const res = await m.exportReadableNotesToSiYuan();
                        showMessage(m.formatReadableNotesSummary(res), 4200, "info");
                        if (res.firstHubId) window.open(`siyuan://blocks/${res.firstHubId}`, "_blank");
                    } catch (e) {
                        showMessage(`导出可读笔记失败：${(e as Error)?.message || e}`, 4500, "error");
                    }
                })();
            },
        });

        // 命令:立即把 .sylink 双击记录的位置写回块属性(平时由定时器自动跑)
        this.addCommand({
            langKey: "importDocLinkPlacements",
            hotkey: "",
            callback: async () => {
                const r = await importDocLinkPlacements();
                const tail = r.errors.length ? `，失败 ${r.errors.length}` : "";
                showMessage(`文档链接位置:写入 ${r.written} 个块，跳过 ${r.skipped}${tail}`,
                    4000, r.errors.length ? "error" : "info");
            },
        });

        // .sylink 双击后启动器只落 jsonl，这里定时合并进块属性（文档=文档属性，块=块属性）
        try {
            onDispose(startDocLinkPlacementWatcher(20000));
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 启动文档链接位置导入失败:", e);
        }

        // 属性面板里的路径胶囊：点击定位到文件，文件不存在时标红
        try {
            onDispose(installDocLinkAttrHint());
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 安装链接路径提示失败:", e);
        }

        // 后台服务命令监听已在 onload 早期启动（见配置加载之后），这里不再重复注册。

        // 命令:全库检查链接文件是否还在
        this.addCommand({
            langKey: "checkDocLinkFiles",
            hotkey: "",
            callback: async () => {
                const r = await checkAllDocLinkFiles();
                if (!r.blocks) {
                    showMessage("没有带链接路径属性的块", 3000, "info");
                    return;
                }
                if (!r.missing.length) {
                    showMessage(`检查 ${r.blocks} 个块、${r.paths} 条路径，文件都在`, 4000, "info");
                    return;
                }
                const head = r.missing.slice(0, 3).join("\n");
                showMessage(`检查 ${r.blocks} 个块、${r.paths} 条路径，${r.missing.length} 个文件不存在:\n${head}`, 8000, "error");
            },
        });

        // 命令:文档链接路径清单（表格 + 按失效状态筛选）
        this.addCommand({
            langKey: "docLinkPanel",
            hotkey: "",
            callback: () => openDocLinkPanel(this as any),
        });

        // 顶栏图标:习惯与目标(勾形)。显隐跟随 plannerEnabled,onLayoutReady/saveSettings 里同步
        this.plannerTopBarIconEl = this.addTopBar({
            icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z"/></svg>`,
            title: "习惯与目标",
            position: "right",
            callback: () => {
                if (!isPlannerActive()) {
                    showMessage("「习惯与目标」已在设置中停用", 3000, "info");
                    return;
                }
                openPlannerTab(this as any);
            },
        });

        // 顶栏图标:扩展市场(自定义拼图 SVG,currentColor 自适应工具栏配色)
        // 显隐跟随 config.marketTopBarIcon(默认显示),onLayoutReady 里按配置收起
        this.marketTopBarIconEl = this.addTopBar({
            icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M20.5 11H19V7c0-1.1-.9-2-2-2h-4V3.5C13 2.67 12.33 2 11.5 2S10 2.67 10 3.5V5H6c-1.1 0-2 .9-2 2v3.8h1.5c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5H4V17c0 1.1.9 2 2 2h3.8v-1.5c0-.83.67-1.5 1.5-1.5s1.5.67 1.5 1.5V19H17c1.1 0 2-.9 2-2v-3.8h1.5c.83 0 1.5-.67 1.5-1.5s-.67-1.5-1.5-1.5z"/></svg>`,
            title: "扩展市场",
            position: "right",
            callback: () => openExtensionMarket(this),
        });

        // 顶栏图标:消息中心(含未读数角标)
        this.messageTopBarIconEl = this.addTopBar({
            icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H6l-3 2 1-5a8 8 0 1 1 17-5Z"/><path d="M8 11h8M8 14h5"/></svg>`,
            title: "消息中心",
            position: "right",
            callback: () => openMessagesTab(this as any),
        });
        this.messageTopBarIconEl.classList.add("syfe-message-topbar");
        this.applyMessageBadge();
        this.messageBadgeUnsubscribe = subscribeMessageCenter(() => this.applyMessageBadge());

        // 顶栏滚动快捷按钮（scrolling quick commands）：回到顶部 / 跳到底部
        this.scrollTopTopBarIconEl = this.addTopBar({
            icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>`,
            title: "回到顶部",
            position: "right",
            callback: () => {
                if (!scrollActiveViewTo("top")) showMessage("当前页签没有可滚动的区域", 2000, "info");
            },
        });
        this.scrollBottomTopBarIconEl = this.addTopBar({
            icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>`,
            title: "跳到底部",
            position: "right",
            callback: () => {
                if (!scrollActiveViewTo("bottom")) showMessage("当前页签没有可滚动的区域", 2000, "info");
            },
        });
        this.scrollTopTopBarIconEl.classList.add("syfe-scroll-topbar");
        this.scrollBottomTopBarIconEl.classList.add("syfe-scroll-topbar");
        this.applyScrollTopBarIcons();

        // 顶栏图标:OneDrive 云同步。点击弹出任务快捷菜单(立即同步/预览/管理/账号)
        this.odTopBarIconEl = this.addTopBar({
            icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18h10a4 4 0 0 0 .7-7.94A6 6 0 0 0 6.2 9.2 4.4 4.4 0 0 0 7 18Z"/><path d="M9.5 14.2 12 11.7l2.5 2.5"/><path d="M12 11.7V17"/></svg>`,
            title: "OneDrive 同步",
            position: "right",
            callback: (event: MouseEvent) => {
                // 防止同一次点击继续冒泡到 document,把刚打开的菜单又关掉
                event.stopPropagation();
                this.openOdSyncMenu(event);
            },
        });

        // 设置面板(VS Code 式:左分类树 + 右内容,自绘 Dialog)
        this.settingsPanel = createSettingsPanel({
            title: "虚拟文档树 设置",
            onOpen: () => this.syncSettingUI(),
            onSave: () => this.saveSettings(),
            onOpenTab: () => {
                this.settingsPanel?.close();
                void openSettingsTab(this);
            },
            onOpenWindow: () => {
                this.settingsPanel?.close();
                void openSettingsWindow(this);
            },
        });
        this.buildSettingItems();
        // 代码块渲染(并入自 siyuan-plugin-code-render):设置页 + 引擎初始化
        this.addCodeRenderSettingsPage();
        initCodeRender(this);

        // 主题同步
        this.startThemeSync();
        // 移动端:局域网任务按 autoMinutes 轮询(实时监听自动跳过),与桌面共用同一套运行层
        try {
            startLanSyncAutoSync(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 移动端局域网自动同步启动失败:", e);
        }
    }

    // 注册「文件」侧边栏面板。
    // 该面板默认不注册(见 onload);用户在设置里打开时调用本方法即时生效。
    // 也可以由 openFileTab 在打开文件夹时按需触发(钩子挂在 onload)。
    // 注:思源插件**没有 removeDock**,所以关闭开关后需要重启思源才真正隐藏。
    // 习惯与目标 Dock 同理:启用时补注册,关闭后图标留到下次重启。
    private ensurePlannerDock(): void {
        if (this.config.plannerEnabled === false) return;
        this.addDockOnce(createPlannerDockConfig(this as any) as any);
        this.addDockOnce(createPlannerContextDockConfig(this as any) as any);
    }

    // 顶栏「习惯与目标」图标显隐跟随配置(立即生效)
    private applyPlannerTopBarIcon(): void {
        if (!this.plannerTopBarIconEl) return;
        this.plannerTopBarIconEl.style.display = this.config.plannerEnabled === false ? "none" : "";
    }

    // 顶栏滚动快捷按钮显隐跟随配置(立即生效)
    private applyScrollTopBarIcons(): void {
        const show = this.config.scrollingRibbonButtons === true;
        if (this.scrollTopTopBarIconEl) this.scrollTopTopBarIconEl.style.display = show ? "" : "none";
        if (this.scrollBottomTopBarIconEl) this.scrollBottomTopBarIconEl.style.display = show ? "" : "none";
    }

    // 顶栏消息中心角标:按未读数同步;0 时移除角标。
    private applyMessageBadge(): void {
        if (!this.messageTopBarIconEl) return;
        const unread = unreadMessageCount();
        let badge = this.messageTopBarIconEl.querySelector<HTMLElement>(".syfe-message-badge");
        if (!unread) {
            badge?.remove();
            this.messageTopBarIconEl.setAttribute("aria-label", "消息中心");
            return;
        }
        if (!badge) {
            badge = document.createElement("span");
            badge.className = "syfe-message-badge";
            this.messageTopBarIconEl.appendChild(badge);
        }
        badge.textContent = unread > 99 ? "99+" : String(unread);
        this.messageTopBarIconEl.setAttribute("aria-label", `消息中心(${unread} 条未读)`);
    }

    // OneDrive 同步快捷入口:顶栏图标/命令面板共用。
    // 有任务时列出「立即同步」,无任务或未授权时给配置入口 —— 不让用户再去设置页里翻。
    private openOdSyncMenu(event?: MouseEvent): void {
        const menu = new Menu();
        const tasks = parseOdSyncTasks(this.config?.odSyncTasks);
        // 授权失效:先给一条最显眼的重新授权入口,下面的任务入口照旧保留
        if (isOneDriveConfigured() && odAuthNeedsReauth()) {
            menu.addItem({
                icon: "iconInfo",
                label: "OneDrive 授权已失效 · 重新授权…",
                click: () => openOneDriveDialog(),
            });
            menu.addSeparator();
        }
        if (!isOneDriveConfigured()) {
            menu.addItem({
                icon: "iconCloud",
                label: "配置 OneDrive 账号…",
                click: () => openOneDriveDialog(),
            });
            menu.addItem({
                icon: "iconDock",
                label: "同步面板…",
                click: () => this.openOdSyncPanel(),
            });
        } else if (tasks.length === 0) {
            menu.addItem({
                icon: "iconCloud",
                label: "新建 OneDrive 同步任务…",
                click: () => openOdSyncDialog(this),
            });
            menu.addItem({
                icon: "iconSettings",
                label: "OneDrive 账号…",
                click: () => openOneDriveDialog(),
            });
            menu.addItem({
                icon: "iconDock",
                label: "同步面板…",
                click: () => this.openOdSyncPanel(),
            });
        } else {
            for (const task of tasks) {
                const paused = getOdSyncState(task.id)?.phase === "paused";
                menu.addItem({
                    icon: "iconRefresh",
                    label: `${paused ? "继续同步" : "开始同步"} · ${task.name || task.id}`,
                    click: () => void this.runOdSyncFromEntry(task.id),
                });
            }
            menu.addSeparator();
            menu.addItem({
                icon: "iconSettings",
                label: "管理同步任务…",
                click: () => openOdSyncDialog(this),
            });
            menu.addItem({
                icon: "iconDock",
                label: "同步面板…",
                click: () => this.openOdSyncPanel(),
            });
            menu.addItem({
                icon: "iconCloud",
                label: "OneDrive 账号…",
                click: () => openOneDriveDialog(),
            });
        }
        menu.addSeparator();
        menu.addItem({
            icon: "iconTrashcan",
            label: "同步回收站…",
            click: () => {
                openOdRecoveryDialog(this);
            },
        });
        const rect = this.odTopBarIconEl?.getBoundingClientRect();
        const x = event?.clientX ?? rect?.left ?? 80;
        const y = event?.clientY ?? (rect ? rect.bottom + 4 : 80);
        const show = () => menu.open({x, y});
        // 顶栏点击回调里同步 open 会被同一次点击的 document 监听器立刻关掉;
        // 等当前事件循环结束再弹,命令面板/程序化调用则直接打开。
        if (event) setTimeout(show, 0);
        else show();
    }

    // 打开侧边栏「OneDrive 同步」面板:优先走思源内部 dock 实例的 toggleModel,
    // 找不到再退回模拟点击 dock 图标(合成 click 在部分版本无效,仅兜底)。
    private openOdSyncPanel(): void {
        const type = OD_SYNC_DOCK_TYPE;
        try {
            // 移动端插件 Dock 不在 .dock__item 里，而是「更多」菜单下的
            // [data-plugin-dock-key="plugin:<插件名>:<type>"] 项；点它才会把
            // 面板推进全屏抽屉。桌面端没有这个节点，继续走下面的 dock 逻辑。
            const mobileKey = `plugin:${this.name}:${type}`;
            const mobileItem = document.querySelector(`[data-plugin-dock-key="${mobileKey}"]`) as HTMLElement | null;
            if (mobileItem) {
                mobileItem.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
                return;
            }
            const item = document.querySelector(`.dock__item[data-type="${type}"], .dock__item[data-type="${this.name}${type}"]`) as HTMLElement | null;
            if (!item) {
                showMessage("同步面板尚未注册,请重载插件后再试", 4000, "error");
                return;
            }
            const layout = (window as any).siyuan?.layout;
            const docks = [layout?.leftDock, layout?.rightDock, layout?.topDock, layout?.bottomDock];
            for (const dock of docks) {
                if (!dock || typeof dock.toggleModel !== "function") continue;
                const key = Object.keys(dock.data || {}).find(k => k === type || k === this.name + type);
                if (key) {
                    dock.toggleModel(key, true, false, false, false, false);
                    return;
                }
            }
            item.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
        } catch (e) {
            showMessage(`打开同步面板失败:${(e as Error)?.message || e}`, 5000, "error");
        }
    }

    // 打开侧边栏「局域网同步」面板:逻辑同 OneDrive 同步面板。
    openLanSyncPanel(): void {
        const type = LAN_SYNC_DOCK_TYPE;
        try {
            const mobileKey = `plugin:${this.name}:${type}`;
            const mobileItem = document.querySelector(`[data-plugin-dock-key="${mobileKey}"]`) as HTMLElement | null;
            if (mobileItem) {
                mobileItem.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
                return;
            }
            const item = document.querySelector(`.dock__item[data-type="${type}"], .dock__item[data-type="${this.name}${type}"]`) as HTMLElement | null;
            if (!item) {
                showMessage("局域网同步面板尚未注册,请重载插件后再试", 4000, "error");
                return;
            }
            const layout = (window as any).siyuan?.layout;
            const docks = [layout?.leftDock, layout?.rightDock, layout?.topDock, layout?.bottomDock];
            for (const dock of docks) {
                if (!dock || typeof dock.toggleModel !== "function") continue;
                const key = Object.keys(dock.data || {}).find(k => k === type || k === this.name + type);
                if (key) {
                    dock.toggleModel(key, true, false, false, false, false);
                    return;
                }
            }
            item.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
        } catch (e) {
            showMessage(`打开局域网同步面板失败:${(e as Error)?.message || e}`, 5000, "error");
        }
    }

    // 打开侧边栏「局域网收发」面板(添加文件/文件夹、监控修改、记录发送状态)。
    openLanTransferPanel(): void {
        const type = LAN_TRANSFER_DOCK_TYPE;
        try {
            const mobileKey = `plugin:${this.name}:${type}`;
            const mobileItem = document.querySelector(`[data-plugin-dock-key="${mobileKey}"]`) as HTMLElement | null;
            if (mobileItem) {
                mobileItem.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
                return;
            }
            const item = document.querySelector(`.dock__item[data-type="${type}"], .dock__item[data-type="${this.name}${type}"]`) as HTMLElement | null;
            const layout = (window as any).siyuan?.layout;
            const docks = [layout?.leftDock, layout?.rightDock, layout?.topDock, layout?.bottomDock];
            for (const dock of docks) {
                if (!dock || typeof dock.toggleModel !== "function") continue;
                const key = Object.keys(dock.data || {}).find(k => k === type || k === this.name + type);
                if (key) {
                    dock.toggleModel(key, true, false, false, false, false);
                    return;
                }
            }
            if (!item) {
                showMessage("局域网收发面板尚未注册,请重载插件后再试", 4000, "error");
                return;
            }
            item.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
        } catch (e) {
            showMessage(`打开局域网收发面板失败:${(e as Error)?.message || e}`, 5000, "error");
        }
    }

    // 打开侧边栏「局域网设备」发现面板(本机信息、在线设备、立即扫描)。
    openLanDevicesPanel(): void {
        const type = LAN_DEVICES_DOCK_TYPE;
        try {
            const mobileKey = `plugin:${this.name}:${type}`;
            const mobileItem = document.querySelector(`[data-plugin-dock-key="${mobileKey}"]`) as HTMLElement | null;
            if (mobileItem) {
                mobileItem.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
                return;
            }
            const item = document.querySelector(`.dock__item[data-type="${type}"], .dock__item[data-type="${this.name}${type}"]`) as HTMLElement | null;
            const layout = (window as any).siyuan?.layout;
            const docks = [layout?.leftDock, layout?.rightDock, layout?.topDock, layout?.bottomDock];
            for (const dock of docks) {
                if (!dock || typeof dock.toggleModel !== "function") continue;
                const key = Object.keys(dock.data || {}).find(k => k === type || k === this.name + type);
                if (key) {
                    dock.toggleModel(key, true, false, false, false, false);
                    return;
                }
            }
            if (!item) {
                showMessage("局域网设备面板尚未注册,请重载插件后再试", 4000, "error");
                return;
            }
            item.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
        } catch (e) {
            showMessage(`打开局域网设备面板失败:${(e as Error)?.message || e}`, 5000, "error");
        }
    }

    /** 局域网设备发现面板快照（调试/自动化验证用） */
    lanDevicesSnapshot(): ReturnType<typeof lanDevicesSnapshot> {
        return lanDevicesSnapshot(this as any);
    }

    // 切换移动端屏幕常亮:立即生效并写入配置,重启后由 initScreenAwake 恢复。
    private toggleMobileScreenAwake(): void {
        const next = !(this.config.mobileKeepScreenAwake === true);
        this.config.mobileKeepScreenAwake = next;
        setManualScreenAwake(next);
        void saveConfig(this, this.config).catch(e => {
            console.warn("[siyuan-virtual-tree] 保存屏幕常亮设置失败:", e);
        });
        if (!next) {
            showMessage("屏幕常亮已关闭；同步进行中仍会临时保持", 2500, "info");
            return;
        }
        // 申请 Wake Lock 是异步的,稍后再判断是否真的被 WebView 支持
        setTimeout(() => {
            if (getScreenAwakeMode() === "unsupported") {
                showMessage("当前 WebView 不支持屏幕常亮，系统息屏仍会生效", 4500, "error");
            } else {
                showMessage("屏幕常亮已开启", 2000, "info");
            }
        }, 700);
    }

    // 顶栏「立即同步」:直接跑指定任务,完成后把 lastSyncTs 落盘并提示摘要。
    // 详细差异仍可在「管理同步任务…」里预览/查看。
    private async runOdSyncFromEntry(id: string): Promise<void> {
        const tasks = parseOdSyncTasks(this.config?.odSyncTasks);
        const task = tasks.find(t => t.id === id);
        if (!task) {
            showMessage(`没有 OneDrive 同步任务「${id}」`, 4000, "error");
            return;
        }
        showMessage(`OneDrive 同步开始:${task.name || task.id}`, 3000, "info");
        try {
            const report = await runOdSyncTask(this as any, task, false);
            if (report.cancelled) {
                showMessage(
                    `OneDrive 同步已${getOdSyncState(task.id)?.phase === "paused" ? "暂停" : "取消"}:推送 ${report.pushed.length} · 拉取 ${report.pulled.length}`,
                    5000,
                    "info",
                );
                return;
            }
            task.lastSyncTs = Date.now();
            await saveOdSyncTasks(this as any, tasks);
            const summary = `推送 ${report.pushed.length} · 拉取 ${report.pulled.length} · 删除远端 ${report.deletedRemote.length} · 跳过 ${report.skipped.length}`;
            const conflict = report.conflicts.length + report.conflictCopies.length;
            showMessage(
                `OneDrive 同步完成:${summary}${conflict ? ` · 冲突 ${conflict}` : ""}`,
                8000,
                "info",
            );
        } catch (e) {
            showMessage(`OneDrive 同步失败:${(e as Error)?.message || e}`, 8000, "error");
        }
    }

    // 读取 planner 设置控件值:开关=布尔,数字=夹紧到 [min,max],下拉=字符串
    private readPlannerControl(ctl: HTMLInputElement | HTMLSelectElement, spec: {kind: "switch" | "number" | "select"}): string | number | boolean {
        if (spec.kind === "switch") {
            return (ctl as HTMLInputElement).checked;
        }
        if (spec.kind === "number") {
            const el = ctl as HTMLInputElement;
            const min = el.min === "" ? -Infinity : parseFloat(el.min);
            const max = el.max === "" ? Infinity : parseFloat(el.max);
            const n = parseFloat(el.value);
            if (isNaN(n)) return 0;
            return Math.min(max, Math.max(min, n));
        }
        return (ctl as HTMLSelectElement).value;
    }

    async onLayoutReady(): Promise<void> {
        try {
            const started = Number((this as any).__syfeBootStartedAt);
            if (Number.isFinite(started) && started > 0) {
                setRuntimeWatchdogBootMs(Math.max(0, performance.now() - started));
            }
        } catch { /* ignore */ }
        try {
            // 先注册持久化的宏命令，快捷键监听与启动宏都能看到最新命令清单。
            // 内核刚重启/启动高峰时保存的本地状态读取可能迟迟不返回，不能让它卡住整个
            // onLayoutReady（否则后面的自动同步定时器、配置加载等全都不会启动）。
            const syncMacros = syncMacroCommands(this).catch((e) => {
                console.warn("[siyuan-virtual-tree] 初始化宏命令失败:", e);
            });
            await Promise.race([
                syncMacros,
                new Promise<void>((resolve) => window.setTimeout(resolve, 3000)),
            ]);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 初始化宏命令失败:", e);
        }
        try {
            installCommandHotkeys(this);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 初始化命令面板快捷键失败:", e);
        }
        // 标记了「启动时自动运行」的宏在布局就绪后异步执行，不阻塞启动
        void runStartupMacros(this);
        // 布局恢复出来的「同步详细日志」页签可能在插件模型注册前就被初始化,
        // 会停在「此页签的插件暂不可用」。等模型都注册完再自动重建一次。
        window.setTimeout(() => repairOrphanLanLogTabs(this as any), 800);
        // 「日志流」页签同理：冷启动/分离窗口恢复布局早于 addTab 时，
        // 思源会留下带 data-initdata 的错误页签，切走再切回来自动重建。
        const repairJournalTabs = () => repairOrphanJournalsTabs(this as any);
        window.setTimeout(repairJournalTabs, 500);
        window.setTimeout(repairJournalTabs, 1500);
        window.setTimeout(repairJournalTabs, 4000);
        // 命令信箱要等布局就绪后再消费，避免启动布局期把弹窗清掉；
        // 先标记就绪触发已挂监听刷新积压队列，再补挂一次应对早期初始化失败。
        markDaemonUiCommandsLayoutReady();
        this.attachDaemonUiCommands();
        // 移动端:清掉上次「分享到其他应用」落在 assets 里的中转副本
        void cleanupSystemShareStaging();
        // 后台服务：重活（属性索引 / OCR / 长任务）放在独立进程。桌面端且用户没关
        // 自动启动时，延迟几秒拉起，避免和思源的启动高峰抢 IO。
        if (!isMobileFrontend()) {
            window.setTimeout(() => {
                const prefs = loadDaemonPrefs();
                if (!prefs.autoStart) return;
                void ensureDaemon(prefs).catch((e) => {
                    console.warn("[siyuan-virtual-tree] 后台服务启动失败:", e);
                });
            }, 3000);
        }
        // 合并后的浏览器运行时只在总开关打开时装配过 onload；布局就绪后再加载
        // 书签/历史/下载/标注/扩展存储，挂全局链接拦截，并检查与独立浏览器插件的冲突。
        if (this.browserRuntimeActive) {
            try {
                await super.onLayoutReady();
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 浏览器运行时布局装配失败:", e);
            }
            window.setTimeout(() => this.promptBrowserConflict(), 4000);
        }
        this.config = await loadConfig(this);
        configureLanSyncAudit({
            enabled: this.config?.lanSyncAuditEnabled === true,
            file: this.config?.lanSyncAuditFile,
            workspaceDir: String((window as any).siyuan?.config?.system?.workspaceDir || ""),
        });
        configureLanSyncVerboseLog(this.config?.lanSyncVerboseLog === true, this.config?.lanSyncDebugFacilities);
        setGitExecutableOverride(getTimeMachineGitPath());
        configureLocalStateStorage(this);
        configureTrashStorage(this);
        configureChineseWordSegmentation({moveEnabled: this.config?.cm6ChineseWordMove !== false, customDict: String(this.config?.cm6ChineseWordDict || "")});
        void this.maybeShowReleaseNotesOnUpdate();
        setGitLineAuthoringEnabled(this.config.gitLineAuthoring === true);
        setGitSignsEnabled(this.config.gitEditorSigns === true);
        applyGitConflictStyle(this.config);
        setTableFormatPadEnabled(this.config.tableFormatPadCells !== false);
        applyDrawioPreviewAlignment();
        // Git 自动备份(定时 commit-and-sync)与启动自动拉取(配置就位后再起表)
        startGitAutoSync(this as any);
        // OneDrive 自动同步:按任务的 autoMinutes 轮询(启动 20s 后首查;配置就位后再起表)
        startOdAutoSync(this as any);
        startLanSyncAutoSync(this as any);
        startWebdavAutoSync(this as any);
        startS3AutoSync(this as any);
        startDropboxAutoSync(this as any);
        startGdriveAutoSync(this as any);
        // Self-hosted LiveSync：按 CouchDB 配置启动自动轮询与可选的实时监听
        void initLivesyncRuntime(this as any);
        // 自动快照(桌面端 + 开关打开时才有定时器;启动 45s 后首查)
        this.startSnapshotScheduler();
        // 维护中心运维调度:自动基线快照 + 定期保养计划(桌面端)
        try {
            startMaintenanceOpsScheduler(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 启动维护中心运维调度失败:", e);
        }
        const mobile = isMobileFrontend();
        // settings.json(VS Code 风格用户设置):优先级高于 config.json。
        // 读完后把值回写进 config,这样所有读 plugin.config 的既有代码都自动拿到最终值,
        // 不需要在各处再加一层"先查 settings.json"的判断。
        try {
            await initUserSettings(this);
            applyUserSettingsToConfig(this.config);
            if (!mobile) {
                // 布局恢复的编辑器可能创建于 settings.json 读取完成之前(读到空值时
                // buildEditorOptions 出的是空选项)→ 这里统一刷一遍已存在的编辑器
                applyEditorOptions();
                // Python 解释器同理:pyright 若在 settings.json 读到之前就启动了,
                // 拿到的是空配置;与 server 已应用值不同则在这里补一次重启
                void maybeRestartForInterpreterChange();
                registerSettingsJsonSchema();
            }
        } catch (e) {
            console.error("[siyuan-file-editor] 加载 settings.json 失败:", e);
        }
        // 布局恢复的 Markdown 页签创建于上面的 loadConfig 之前:挂引擎时读到的还是
        // DEFAULT_CONFIG(vditor),设置 cm6 的用户恢复出来的 live/reading 页签会挂错
        // 引擎(实测:重启后 live 页签全变 vditor)。现在配置与 settings.json 都已就位,
        // 统一重进一遍 —— 引擎挂对的页签是 no-op。
        const mdTabs = ((this.getOpenedTab?.() ?? {})[MARKDOWN_TAB_TYPE] || []) as unknown as MarkdownTabInstance[];
        for (const mdInst of mdTabs) {
            try {
                mdInst._resyncEngineForConfig?.();
                mdInst._resyncBacklinkPanel?.();
            } catch {
                // 单页签重进失败不影响其余页签
            }
        }
        // 顶栏「扩展市场」图标显隐跟随配置(默认显示,配置为 false 时在此收起)
        this.applyMarketTopBarIcon();
        // settings.json 在编辑器里保存后图标显隐跟着变(上面 applyUserSettingsToConfig 已先同步 config)
        registerSettingsChangedHandler(() => this.applyMarketTopBarIcon());
        registerSettingsChangedHandler(() => this.applyScrollTopBarIcons());
        this.applyScrollTopBarIcons();
        // 版本控制保留条数以**磁盘配置**为准 —— onload 里那次跑在 loadConfig 之前,
        // 拿到的是 DEFAULT_CONFIG 的值,改设置后不重启也不会生效,必须在这里补一次
        this.applyVersionControlSettings();
        // 删除方式同理:以磁盘配置为准
        setTrashMode(this.config.deleteMode || "plugin");
        syncCm6StyleVars(this.config);
        applyScrollingPreferences(this.config);
        // 关闭未保存行为跟随磁盘配置生效
        setCloseUnsavedAction(this.config.closeUnsavedAction);
        // 自动保存队列跟随磁盘配置(覆盖 Markdown 源码/实时预览与代码文本页签)
        try {
            configurePendingSaveQueue(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 自动保存队列初始化失败:", e);
        }
        // 文档面包屑与习惯目标都依赖桌面页签/Protyle 注入,移动端跳过
        if (!mobile) {
            // 文档面包屑(并入自 fake-doc-breadcrumb):按总开关启用;启用时会自动给已打开文档补插面包屑
            applyFakeDocBreadcrumb(this as any, this.config.fakeDocBreadcrumbEnabled !== false);
            // 文档层级导航:按总开关启用,挂在文档标题下方
            try {
                applyDocHierarchyNav(this as any, this.config.docHierarchyNavEnabled !== false);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 文档层级导航初始化失败:", e);
            }
            // 习惯与目标(并入自 siyuan-planner):按总开关启用(读档 + 计时引擎 + 首次迁移),并补注册 Dock
            void applyPlannerEnabled(this as any, this.config.plannerEnabled !== false).then(() => {
                this.ensurePlannerDock();
                this.applyPlannerTopBarIcon();
                // 布局恢复的新标签页早于模块激活,且设置里切换总开关后也要同步:
                // 数据/启用状态就绪后通知新标签页重绘「习惯与目标」速览区
                window.dispatchEvent(new CustomEvent(PLANNER_CHANGED_EVENT));
            });
        }
        // Markdown 任务每日提醒（task-center reminders）：每分钟检查一次，每天提醒一次
        try {
            startMdTaskReminders(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 启动任务提醒失败:", e);
        }
        // 设置面板控件同步当前值
        this.syncSettingUI();
        // 后台自动识图:开关默认关;开启后监听 assets + 轮询兜底，只把新图片/未索引图片排队识别
        this.applyImageAutoIndexer();
        // 停靠栏整理:读隐藏列表并观察后加载的插件图标(卸载时恢复,不永久改界面)
        void initDockOrganizer(this);
        // 状态栏整理:同一套思路,按 data-statusbar-entry 隐藏/恢复
        void initStatusOrganizer(this);
        // 底部状态栏:局域网同步状态(同步中/已同步/失败/暂停/待同步,点击打开面板)
        try {
            initLanSyncStatus(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 局域网同步状态栏初始化失败:", e);
        }
        // 底部状态栏:保存状态圆点(点击打开未保存文件列表)
        try {
            initSaveStatus(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 保存状态栏初始化失败:", e);
        }
        // 底部状态栏:运行情况(内存占用/错误计数,点击打开诊断面板)
        try {
            initRuntimeStatus(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 运行状态栏初始化失败:", e);
        }
        // 顶栏插件图标整理:只处理 plugin_ 开头的插件按钮
        void initTopbarOrganizer(this);
        // 配置就位后按真实设置重扫文档内属性面板(onload 时 config 还是 DEFAULT_CONFIG)
        notifyDocPropertiesConfigChanged(this as any);
// 加载标签数据(预设标签库 + 文件/文件夹打标记录)
  try {
   await loadTagData(this);
    } catch (e) {
            console.error("[siyuan-file-editor] 加载标签失败:", e);
        }
        // 加载自定义「打开方式」配置。
   // 必须在标签之后、且早于任何一次菜单构建:菜单里的「打开方式」是**同步**
        // 读内存缓存的(getOpenWithItems),没先 load 的话第一次右键看到的是空列表。
        try {
    await loadOpenWithData(this);
        } catch (e) {
     console.error("[siyuan-file-editor] 加载打开方式失败:", e);
        }
        // 加载正文代码块的运行输出存档(代码块面板是同步读内存缓存的,
        // 必须在 registerCodeBlockRun 之前完成 —— 注册时会立刻给已打开的文档补面板)
        try {
            await loadCodeBlockRunData(this);
        } catch (e) {
            console.error("[siyuan-file-editor] 加载代码块输出失败:", e);
        }
        // 加载最近使用列表(文件 + 思源文档,供侧边栏面板与斜杆命令选择器使用)
        try {
            await loadRecents(this);
        } catch (e) {
            console.error("[siyuan-file-editor] 加载最近使用失败:", e);
        }
        // 加载新标签页的固定/收藏数据(文件树右键与新标签页都依赖,失败不影响其他功能)
        try {
            await loadStartPage(this);
        } catch (e) {
            console.error("[siyuan-file-editor] 加载新标签页数据失败:", e);
        }
        // 加载思源文档挂载记录(挂到真实目录下的虚拟条目;Dock 初始化早于此刻,加载后刷新文件树)
        try {
            await initMountStore(this as any);
            this.refreshFileTrees();
        } catch (e) {
            console.error("[siyuan-file-editor] 加载思源文档挂载记录失败:", e);
        }
        // 加载虚拟文档树的挂载节点(初始为空树;面板已注册,加载后自动重绘)
        try {
            await initMountTree(this);
            // wikilink 索引读挂载根的 window 注册桥:webpack 分块可能把 mount-tree
            // 模块求值两份,副本的 getRoots() 恒空(loaded=false),补全/索引会拿到
            // 空根 —— 这里把「已加载那份」的读取函数挂到 window 上兜底
            // (project_memory「webpack 分块双实例」同款修法,参 __syfeMonacoBlock)
            (window as any).__syfeMountTreeGetRoots = getRoots;
            // 插件库根常驻在虚拟文档树里(库内条目 = 指向外部路径的链接)
            await ensureLibraryMount(this);
            // 默认挂载插件内置的使用说明文件夹(docs/usage,首次自动挂载,取消后不再补回)
            await ensureUsageDocsMount(this);
        } catch (e) {
            console.error("[siyuan-file-editor] 加载虚拟文档树失败:", e);
        }
        // 一次性迁移:文件树里的思源文档树挂载(sy-mounts.json 的 sydoc:// 条目)→ 虚拟文档树,
        // 迁移后清掉旧记录(百度网盘 bdpan:// 条目保留,仍在文件树里)
        try {
            const legacy = getMountList();
            if (legacy.some(m => m.vPath.startsWith("sydoc://"))) {
                const moved = await migrateSyDocMounts(this, legacy);
                await dropSyDocMounts();
                this.refreshFileTrees();
                if (moved > 0) showMessage(`已把 ${moved} 个思源文档挂载迁移到虚拟文档树`, 4000, "info");
            }
        } catch (e) {
            console.error("[siyuan-file-editor] 迁移思源文档挂载失败:", e);
        }
        // 加载百度网盘配置(Cookie 与同步空间目录;失败不影响其他功能)
        try {
            await initBaiduPanStore(this as any);
        } catch (e) {
            console.error("[siyuan-file-editor] 加载百度网盘配置失败:", e);
        }
        // 加载 Git 仓库配置(GitHub / Gitee 访问令牌;失败不影响其他功能)
        try {
            await initGitRepoStore(this as any);
        } catch (e) {
            console.error("[siyuan-file-editor] 加载 Git 仓库配置失败:", e);
        }
        // 加载插件库注册表(库内链接条目 → 外部路径 + Git 绑定;移动端靠它访问库内容)
        try {
            await initLibraryStore(this as any);
        } catch (e) {
            console.error("[siyuan-file-editor] 加载插件库失败:", e);
        }
        // HOME 页:按配置在启动时自动打开(桌面端,仅主窗口 —— 分离窗口/新窗口的
        // onLayoutReady 也会执行,那里再开一份会重复)
        if (!isMobileFrontend() && !isDetachedSiYuanWindow() && this.config.openHomeOnStartup === true) {
            // 布局恢复是异步的:稍等一拍,已有起始页会被聚焦而不是再开一个
            window.setTimeout(() => {
                try {
                    openStartTab(this as any);
                } catch (e) {
                    console.error("[siyuan-virtual-tree] 启动打开 HOME 页失败:", e);
                }
            }, 300);
        }
        // 局域网同步发现:桌面端常驻 UDP 监听,服务端开启时广播本机端口/共享根,
        // 对端对话框可一键填入地址(令牌仍走设置页连接串,不参与广播)
        if (!mobile && !isDetachedSiYuanWindow()) startLanDiscovery(this);
        // 局域网同步服务端:按配置启动(仅桌面端 —— 服务端需要 Node http;
        // 移动端作为客户端,不需要本地服务)。端口占用等失败只记日志
        if (!mobile && (this.config.lanSyncEnabled === true || this.config.lanTempReceiveEnabled === true)) {
            void startLanSyncServer(this).catch(e => {
                console.error("[siyuan-file-editor] 局域网同步/临时接收服务端启动失败:", e);
            });
        }
        // 设备隧道 agent:移动端/桌面端都可跑(主动连到对端 server,让本机任务
        // 成为被同步的共享根 —— 手机改动由此能被桌面端拉取)。断线自动重连
        if (this.agentConfigNow().enabled) {
            startLanSyncAgent(this);
        }
        // 自动连接局域网同步:启动/换网/回到前台时自动保持服务端、隧道与地址连接
        if (!isDetachedSiYuanWindow()) {
            try {
                startLanSyncAutoConnect(this as any);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 启动局域网自动连接失败:", e);
            }
        }
        // 记录最近使用的思源文档(必须在 loadRecents 之后注册,否则会被加载结果覆盖)
        this.eventBus.on("switch-protyle", (e: any) => {
            const protyle = e?.detail?.protyle;
            const rootID = protyle?.block?.rootID;
            if (!rootID) return;
            void this.recordRecentDoc(rootID, protyle?.path);
            // 思源文档结构变化(新建文档/新建子文档/重命名/移动)没有独立的
            // docs-changed 事件,但发生后必然会打开目标文档 —— switch-protyle
            // 就是可靠的刷新信号。防抖避免连续切文档时反复重绘;
            // 不刷的后果:虚拟文档树里新建的文档不出现,要手动刷新才看得到(实测)
            if (this._docSwitchRefreshTimer) window.clearTimeout(this._docSwitchRefreshTimer);
            this._docSwitchRefreshTimer = window.setTimeout(() => {
                this._docSwitchRefreshTimer = undefined;
                this.refreshFileTrees();
            }, 800);
        });
        // 加载已安装的 VSCode 扩展(语法/主题/代码片段都服务于 Monaco,移动端用不到)
        if (mobile) return;
        try {
            const results = await loadAllExtensions(this);
            const loaded = results.filter(r => r.status === "loaded");
            if (loaded.length > 0) {
                const total = loaded.reduce((acc, r) => acc + r.loadedGrammars + r.loadedThemes + r.loadedSnippets + r.loadedIconThemes, 0);
                // 只写控制台不弹提示:启动和移到新窗口时 onLayoutReady 都会执行,弹窗很吵
                console.info(`[siyuan-file-editor] 已加载 ${loaded.length} 个扩展(${total} 项贡献)`);
            }
            // 按用户偏好应用代码主题与图标主题(无偏好时自动)
            this.applyConfiguredThemes();
            // 设置面板主题下拉选项同步(扩展加载完成后才有数据)
            this.refreshThemeSettingUI();
            // 扩展加载完成后,刷新已打开的文件树以更新图标
            this.refreshFileTrees();
            // 图标主题声明了图标却没解析出 SVG(历史安装数据不完整),提示重装
            const brokenIcons = getIconThemesWithMissingIcons();
            if (brokenIcons.length > 0) {
                showMessage(
                    `图标主题「${brokenIcons[0].label}」缺少图标文件,请在扩展市场重装该扩展`,
                    8000,
                    "info",
                );
            }
        } catch (e) {
            console.error("[siyuan-file-editor] 加载扩展失败:", e);
        }
    }

    // 刷新所有已打开的文件树 Dock,更新文件/文件夹图标
    private refreshFileTrees(): void {
        // 通知其它面板(虚拟文档树):文件系统已变动,需清缓存并重绘
        try {
            window.dispatchEvent(new CustomEvent("syfe:files-changed"));
        } catch {
            // 非浏览器环境忽略
        }
        const rootEls = document.querySelectorAll<HTMLElement>(".syfe-tree__root");
        if (rootEls.length === 0) {
            // 文件树可能还没渲染,延迟重试
            setTimeout(() => {
                document.querySelectorAll<HTMLElement>(".syfe-tree__root").forEach(el => refreshAllExpanded(el));
            }, 1000);
            return;
        }
        rootEls.forEach(el => refreshAllExpanded(el));
    }

    // 记录最近使用的思源文档:查 blocks 表取 hpath(末段即文档标题),content 作为兜底
    private async recordRecentDoc(rootID: string, path?: string): Promise<void> {
        let title = "";
        let hpath = "";
        try {
            const id = String(rootID).replace(/'/g, "''");
            const rows = await querySQL(`SELECT content, hpath FROM blocks WHERE id = '${id}' LIMIT 1`);
            const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
            if (row) {
                hpath = String(row.hpath || "");
                const segs = hpath.split("/").filter(Boolean);
                title = segs.length > 0 ? segs[segs.length - 1] : String(row.content || "");
            }
        } catch {
            // 查询失败则用路径兜底
        }
        if (!title && path) title = basename(path).replace(/\.sy$/i, "");
        await addRecentDoc(this as any, rootID, title || rootID, hpath || undefined);
    }

    // 存储数据被其他前端实例写入(内核对写入者以外的窗口广播 dataChangePlugins)。
    // **必须覆写**:未覆写时思源 lifecycle 会把数据变更升级为整个插件重载
    // (重新执行插件脚本 + onload + onLayoutReady),新窗口与主窗口互相触发,
    // 形成无限乒乓 —— 实测右键"在新窗口打开"文档后 19 秒内完整重载 19 次,
    // 表现为插件面板反复加载、编辑器 tab 被重建到空白。
    // 这里只做定向同步:重读跨窗口最常写的挂载树与最近使用,内容有变化才刷新对应面板。
    async onDataChanged(_reason?: "sync" | "overwrite"): Promise<void> {
        // 浏览器运行态（书签/历史/下载/标注/扩展）也走定向刷新，不触发整插件重载。
        if (this.browserRuntimeActive) {
            try {
                await super.onDataChanged();
            } catch {
                // 单个存储刷新失败不影响文件编辑器侧的数据同步
            }
        }
        try {
            await reloadMountTreeIfChanged(this as any);
        } catch {
            // ignore
        }
        try {
            await reloadRecentsIfChanged(this as any);
        } catch {
            // ignore
        }
    }

    onunload(): void {
        try { setLanWifiSsidRecorder(null); } catch { /* ignore */ }
        try {
            if ((window as any).__syfeTranscriptNoteMenu) (window as any).__syfeTranscriptNoteMenu = null;
        } catch { /* ignore */ }
        try {
            if ((window as any).__syfeLatexDelimiterRenderer) (window as any).__syfeLatexDelimiterRenderer = null;
            if (this.app) delete (this.app as any)["latex-delimiter-renderer"];
        } catch { /* ignore */ }
        try {
            this.audioTranscriptionQueueRunner?.stop();
            if (this.audioTranscriptionQueue) void this.audioTranscriptionQueue.flush();
        } catch { /* ignore */ }
        try { void flushAttachmentOriginalNames(); } catch { /* ignore */ }
        try { stopAttachmentSidecarAutoSync(); } catch { /* ignore */ }
        try { void this.flushFoldState(); } catch { /* ignore */ }
        try {
            uninstallCommandHotkeys();
        } catch {
            // ignore
        }
        // Shell 命令事件/URI 监听与定时器需要显式释放，避免插件重载后重复触发
        try {
            disposeShellCommands();
        } catch {
            // ignore
        }
        // 外部重命名监听：关闭 fs.watch / 轮询并落盘 inode 快照
        try {
            (this as any).externalRename?.dispose?.();
            (this as any).externalRename = null;
        } catch {
            // ignore
        }
        // 音频档案来源笔记事件监听清理
        try {
            const listeners = (this as any).__audioProfileSyncListeners;
            if (listeners?.onAudioProfileNoteSaved) {
                window.removeEventListener("syfe:note-saved", listeners.onAudioProfileNoteSaved);
            }
            if (listeners?.onAudioProfilePathsMoved) {
                window.removeEventListener("syfe:audio-profile-paths-moved", listeners.onAudioProfilePathsMoved);
            }
            (this as any).__audioProfileSyncListeners = null;
        } catch {
            // ignore
        }
        // Linter 保存后自动更新时间戳：监听与延迟定时器清理
        try {
            const onLinterNoteSaved = (this as any).__linterNoteSaveListener;
            if (onLinterNoteSaved) window.removeEventListener("syfe:note-saved", onLinterNoteSaved);
            (this as any).__linterNoteSaveListener = null;
            this.clearLinterTimestampTimers();
        } catch {
            // ignore
        }
        // 屏幕常亮是页面级资源，插件卸载时必须释放
        try {
            disposeScreenAwake();
        } catch {
            // ignore
        }
        // 自动快照的定时器由插件自己持有,停用时必须显式清掉
        this.stopSnapshotScheduler();
        try {
            (this as any).__fleurReadingDispose?.();
            (this as any).__fleurReadingDispose = null;
        } catch { /* ignore */ }
        try { stopMaintenanceOpsScheduler(); } catch { /* ignore */ }
        try { stopRuntimeWatchdog(); } catch { /* ignore */ }
        try { stopVersionAutoSave(); } catch { /* ignore */ }
        // 后台自动识图:停轮询，避免插件重载后旧队列继续请求接口
        try {
            stopImageAutoIndexer();
        } catch {
            // ignore
        }
        // 先卸浏览器运行时：恢复 window.open / shell.openExternal，摘 webRequest、
        // 销毁 webview 页签与 Dock 实例，再走文件编辑器自己的清理链。
        if (this.browserRuntimeActive) {
            try {
                super.onunload();
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 浏览器运行时卸载失败:", e);
            }
            this.browserRuntimeActive = false;
        }
        // 摘掉本轮登记的全局监听器/observer(入口 banner 会在下一轮再兜一次)
        disposeAllGlobal();
        // 停靠栏整理:移除隐藏类,避免插件停用后图标仍然消失
        try {
            disposeDockOrganizer();
        } catch {
            // ignore
        }
        try {
            disposeStatusOrganizer();
        } catch {
            // ignore
        }
        // 消息中心:断开 snackbar 观察器并落盘
        try {
            this.messageBadgeUnsubscribe?.();
            this.messageBadgeUnsubscribe = undefined;
            disposeMessageCenter();
            disposeWordbook();
            disposeLocalDictionary();
            disposeTopbarOrganizer();
        } catch {
            // ignore
        }
        // 库变更日志:退出自动打点并停止 30 秒调度
        try {
            stopVaultLogTimer();
            void quitVaultLog(this).catch(() => {});
        } catch {
            // ignore
        }
        // 文件用时统计:先把未落盘的秒数写回,再停轮询/监听
        try {
            void flushTracetimeData();
            void flushTracetimeBlockData();
            stopTracetime();
        } catch {
            // ignore
        }
        // Git 自动备份/启动拉取:停表
        try {
            stopGitAutoSync();
        } catch {
            // ignore
        }
        // OneDrive 自动同步:停轮询
        try {
            stopOdAutoSync();
        } catch {
            // ignore
        }
        // 局域网自动同步/实时监听:停表
        try {
            stopLanSyncAutoSync();
        } catch {
            // ignore
        }
        try {
            stopLanSyncAutoConnect();
        } catch {
            // ignore
        }
        // Self-hosted LiveSync：停轮询与实时监听
        try {
            disposeLivesyncRuntime();
        } catch {
            // ignore
        }
        // 局域网实时协作:关闭所有会话并落盘待发队列
        try {
            void stopAllLanCollabSessions().then(() => flushLanCollabClientState(this as any)).catch(() => undefined);
        } catch {
            // ignore
        }
        // 本机同步版本库:把防抖窗口里的内容强制落盘
        try {
            void flushOdVersions();
        } catch {
            // ignore
        }
        // 移动端 OneDrive 状态浮标
        try {
            disposeOdMobileStatus();
        } catch {
            // ignore
        }
        // 底部状态栏:局域网同步状态
        try {
            disposeLanSyncStatus();
        } catch {
            // ignore
        }
        // 保存状态栏
        try {
            disposeSaveStatus();
        } catch {
            // ignore
        }
        // 自动保存队列计时器与订阅
        try {
            disposePendingSaveQueue();
        } catch {
            // ignore
        }
        try {
            disposeRuntimeStatus();
        } catch {
            // ignore
        }
        try {
            disposeOpenTabLayout();
        } catch {
            // ignore
        }
        try {
            disposeScrollPositions();
        } catch {
            // ignore
        }
        // WebDAV 自动同步:停轮询
        try {
            stopWebdavAutoSync();
        } catch {
            // ignore
        }
        // S3 自动同步:停轮询
        try {
            stopS3AutoSync();
        } catch {
            // ignore
        }
        // Dropbox 自动同步:停轮询
        try {
            stopDropboxAutoSync();
        } catch {
            // ignore
        }
        // Google Drive 自动同步:停轮询
        try {
            stopGdriveAutoSync();
        } catch {
            // ignore
        }
        // 局域网同步服务端:停监听(重载/卸载后端口才能被新一轮占用)
        try {
            stopLanSyncServer();
        } catch {
            // ignore
        }
        // 设备隧道 agent:重载/卸载必须断开旧 WebSocket,否则旧插件实例仍占着服务端注册,
        // 临时传送/同步请求会落到旧 bundle 的模块状态里(offer/status 分裂 404)。
        try {
            stopLanSyncAgent();
        } catch {
            // ignore
        }
        try {
            stopLanDiscovery();
        } catch {
            // ignore
        }
        // 习惯与目标:停计时引擎、强制落盘(planner.json 数据保留)
        try {
            destroyPlanner();
        } catch {
            // ignore
        }
        try {
            stopMdTaskReminders();
        } catch {
            // ignore
        }
        // 块绑定:摘事件、移除所有块旁徽标与选择器
        try {
            destroyBlockPlanner();
        } catch {
            // ignore
        }
        // 文档属性:摘事件、移除所有文档内插入的面板
        try {
            destroyDocProperties();
        } catch {
            // ignore
        }
        // 文档面包屑:摘事件、去样式、移除已插入的面包屑
        try {
            destroyFakeDocBreadcrumb();
        } catch {
            // ignore
        }
        // 文档层级导航:摘监听、移除已插入的导航块
        try {
            destroyDocHierarchyNav();
        } catch {
            // ignore
        }
        // 代码块渲染:还原被接管的代码块为思源原生高亮
        try {
            destroyCodeRender();
        } catch {
            // ignore
        }
        // 注销文档内文件打开接管的事件监听
        try {
            this._unregisterDocOpenTakeover?.();
            this._unregisterDocExternalFiles?.();
            this._unregisterNewTabHijack?.();
            this._unregisterAdvancedUri?.();
            if (this._docSwitchRefreshTimer) {
                window.clearTimeout(this._docSwitchRefreshTimer);
                this._docSwitchRefreshTimer = undefined;
            }
        } catch {
            // ignore
        }
        // 音乐库:停播放并移除浮动条
        try {
            disposeMusicPlayer();
        disposeMusicCard();
        } catch {
            // ignore
        }
        // 停掉 Python 语言服务与持久内核:两者都是常驻子进程,
        // 不显式关的话思源禁用插件后它们会一直挂在后台吃内存
        try {
            disposePythonLsp();
        } catch {
            // ignore
        }
        void disposePythonKernel();
        // 注册表里的内核(Jupyter/Legacy,按文档)统一收尾
        void disposeAllKernels();
        void stopPythonLanguageServer();
        disposeAll();
        // 正文代码块运行:中断所有还在跑的进程、摘掉注入的面板与按钮,
        // 并把防抖窗口内的输出强制落盘
        disposeCodeBlockRun();
        void flushCodeBlockRunData();
        // 清理扩展系统
        clearAllGrammars();
        clearAllThemes();
        clearAllSnippets();
        clearAllLsp();
        clearAllIconThemes();
        disposeMonaco();
        this.themeObserver?.disconnect();
        // 最近使用防抖落盘:卸载前强制写入,避免丢失防抖窗口内的记录
        void flushRecents();

        // 热重载内存泄漏兜底:与 webpack.config.js 的入口 banner 配套。
        // banner 管「新 bundle 被 window.eval 求值之前」,这里管「旧实例卸载时」,
        // 两处都是幂等的软重置(清空数组 + 把 push 恢复成原生方法),目的都是让
        // 上一份 webpack runtime 的 jsonp 回调闭包失去全局引用、可被 GC。
        // 注意**不能 delete 这个全局数组**:飞行中的异步 chunk 脚本形如
        // `(self.webpackChunkXXX = self.webpackChunkXXX || []).push(...)`,删掉后
        // 它会新建一个不受新 runtime 劫持的数组,该 chunk 将永远不被 resolve。
        // 部署旧产物时 banner 不存在,此处是可选调用,静默跳过即可。
        try {
            (self as any).__syfeResetJsonp?.();
        } catch {
            // ignore
        }
    }

    /**
     * 独立「思源浏览器」插件是否仍处于启用状态。
     *
     * 判断依据是工作空间里的插件清单(data/storage/petal/petals.json):它是内核
     * 启用/停用插件时写的持久状态。目录存在但清单读不出来时按「启用」处理 ——
     * 宁可多提示一次，也不要让两套浏览器同时接管链接。全程只读，不调用内核 API，
     * 避免在 onLayoutReady 阶段触发插件列表重载。
     */
    private isStandaloneBrowserPluginEnabled(): boolean {
        try {
            const ws = String((window as any).siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
            if (!ws) return false;
            const req = (window as any).require;
            if (typeof req !== "function") return false;
            const fs = req("fs");
            const path = req("path");
            if (!fs.existsSync(path.join(ws, "data", "plugins", "siyuan-plugin-browser"))) return false;
            const listFile = path.join(ws, "data", "storage", "petal", "petals.json");
            if (!fs.existsSync(listFile)) return true;
            const list = JSON.parse(fs.readFileSync(listFile, "utf8"));
            const item = Array.isArray(list) ? list.find((x: any) => x?.name === "siyuan-plugin-browser") : null;
            return item ? item.enabled === true : true;
        } catch {
            return false;
        }
    }

    /** 关闭本轮已装配的浏览器运行时（立即生效，不必等重启）。 */
    private disableBrowserRuntimeNow(): void {
        if (!this.browserRuntimeActive) return;
        try {
            super.onunload();
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 关闭浏览器运行时失败:", e);
        }
        this.browserRuntimeActive = false;
    }

    /**
     * 浏览器功能冲突提示：虚拟文档树内置浏览器与独立「思源浏览器」插件同时启用。
     *
     * 为什么会冲突：两者争用同一个 webview 分区 persist:siyuan-browser；都接管
     * window.open / shell.openExternal 与文档内 http 链接；各自注册一套浏览器页签
     * 和书签/历史/下载面板；扩展宿主也会各装一遍。结果是同一个链接被打开两次、
     * 面板重复、扩展上下文互相踩。这里让用户当场二选一，而不是静默重复运行。
     */
    private promptBrowserConflict(): void {
        if (!this.browserRuntimeActive) return;
        if (!this.isStandaloneBrowserPluginEnabled()) return;

        const dialog = new Dialog({
            title: "浏览器功能冲突",
            content: `<div class="b3-dialog__content" style="line-height:1.75;font-size:13px;max-width:580px">
<p>虚拟文档树内置的网页浏览器与独立插件「思源浏览器」<b>同时启用</b>，两者只能保留一个。</p>
<p>它们争用同一个 webview 分区（<code>persist:siyuan-browser</code>），都会接管
<code>window.open</code> 与文档内 http 链接，并各自注册一套浏览器页签和书签 / 历史 / 下载面板，
扩展宿主也会重复加载 —— 表现为链接被打开两次、面板重复、扩展互相干扰。</p>
<p>请选择要关闭的一个：</p>
<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
    <button class="b3-button b3-button--cancel" id="syvt-bc-later">稍后处理</button>
    <button class="b3-button b3-button--outline" id="syvt-bc-own">关闭虚拟文档树浏览器</button>
    <button class="b3-button" id="syvt-bc-other">停用思源浏览器插件</button>
</div>
</div>`,
            width: "620px",
        });

        dialog.element.querySelector("#syvt-bc-later")?.addEventListener("click", () => dialog.destroy());

        dialog.element.querySelector("#syvt-bc-own")?.addEventListener("click", async () => {
            try {
                this.config = {...this.config, browserEnabled: false};
                await saveConfig(this, this.config);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 保存浏览器开关失败:", e);
            }
            this.disableBrowserRuntimeNow();
            dialog.destroy();
            showMessage("已关闭虚拟文档树的网页浏览器（书签/历史/下载面板下次启动不再出现）", 5000, "info");
        });

        dialog.element.querySelector("#syvt-bc-other")?.addEventListener("click", async () => {
            try {
                const r = await fetchSyncPost("/api/petal/setPetalEnabled", {
                    packageName: "siyuan-plugin-browser",
                    enabled: false,
                });
                if (r?.code !== 0) throw new Error(r?.msg || "setPetalEnabled failed");
                dialog.destroy();
                showMessage("已停用「思源浏览器」插件，仅保留虚拟文档树内置浏览器", 5000, "info");
            } catch (e: any) {
                showMessage("停用失败: " + (e?.message || e), 5000, "error");
            }
        });
    }

    // 打开文件编辑 Tab(可选预览)
    openFile(path: string, preview = false): void {
        openFileTab(this as any, path, {preview});
    }

    // 强制在新标签页打开文件（属性画廊右键菜单用，忽略同路径去重）
    openFileNewTab(path: string): void {
        openFileTab(this as any, path, {forceNewTab: true});
    }

    // 打开代码文件并定位到行(符号搜索/大纲跳转用)
    openFileAtLine(path: string, line: number): void {
        const targetLine = Math.max(1, Number(line) || 1);
        const opened = (this.getOpenedTab?.() ?? {}) as Record<string, any[]>;
        for (const tab of opened[TAB_TYPE] || []) {
            if (tab?.data?.path === path && tab._editor) {
                tab._editor.revealLineInCenter(targetLine);
                tab._editor.setPosition({lineNumber: targetLine, column: 1});
                tab._editor.focus();
                return;
            }
        }
        setPendingRef(path, {path, line: targetLine});
        openFileTab(this as any, path);
    }

    // 脚本/测试用:按 Markdown 链接语义打开链接(支持 file://、双链目标、#Symbol/#L42 与媒体 #audio-time/#video-time)
    openLinkAt(rawUrl: string, fromPath = ""): Promise<void> {
        return openLinkFromEditor(this as any, fromPath, rawUrl);
    }

    // 脚本/测试用:当前视图规则与匹配结果
    getCurrentViewRules(): ViewRule[] {
        return getCurrentViewRulesData();
    }

    resolveCurrentViewMode(path: string, text = ""): string | undefined {
        return resolveCurrentViewModeData(path, text);
    }

    async setCurrentViewRules(rules: ViewRule[]): Promise<void> {
        await saveCurrentViewRulesData(this, rules);
    }

    // current-view 完整能力:锁定 / 设置(脚本与测试可用)
    getCurrentViewSettings(): CurrentViewSettings {
        return getCurrentViewSettingsData();
    }

    async setCurrentViewSettings(patch: Partial<CurrentViewSettings>): Promise<CurrentViewSettings> {
        return saveCurrentViewSettingsData(this, patch);
    }

    getCurrentViewLocks(): Array<{path: string; mode: CurrentViewMode; folder: boolean}> {
        return getCurrentViewLocksData();
    }

    async addCurrentViewLock(path: string, mode: CurrentViewMode, folder = false): Promise<Array<{path: string; mode: CurrentViewMode; folder: boolean}>> {
        return addCurrentViewLockData(this, path, mode, folder);
    }

    async removeCurrentViewLock(index: number): Promise<Array<{path: string; mode: CurrentViewMode; folder: boolean}>> {
        return removeCurrentViewLockData(this, index);
    }

    async clearCurrentViewLocks(): Promise<void> {
        await clearCurrentViewLocksData(this);
    }

    // 保存所有打开的插件 Markdown/代码页签(跳过未修改的)
    async saveAllOpenFiles(): Promise<number> {
        const opened = (this.getOpenedTab?.() ?? {}) as Record<string, any[]>;
        const byPath = new Map<string, any>();
        for (const key of [TAB_TYPE, MARKDOWN_TAB_TYPE]) {
            for (const tab of opened[key] || []) {
                const path = tab?.data?.path;
                if (typeof path === "string" && path && typeof tab.save === "function") byPath.set(path, tab);
            }
        }
        let saved = 0;
        for (const [path, tab] of byPath) {
            if (!isDirty(path)) continue;
            try {
                await tab.save(true);
                saved++;
            } catch {
                // 单个页签保存失败不阻断其他页签
            }
        }
        showMessage(saved ? `已保存 ${saved} 个页签` : "没有未保存的页签", 2500, "info");
        return saved;
    }

    // 保存状态栏与未保存列表(参考 Obsidian save-control)测试/脚本接口
    getSaveStatusForTest(): ReturnType<typeof getSaveStatusSnapshot> {
        return getSaveStatusSnapshot(this);
    }

    refreshSaveStatusForTest(): void {
        applySaveStatusSettings(this);
    }

    openUnsavedListForTest(): void {
        openUnsavedListDialog(this);
    }

    saveDirtyPathForTest(path: string): Promise<boolean> {
        return saveDirtyPath(this, path);
    }

    discardDirtyPathForTest(path: string): Promise<boolean> {
        return discardDirtyPath(this, path);
    }

    // 自动保存队列 / 会话基线(参考 Obsidian save-control PendingSaveQueue)测试接口
    getPendingSaveQueueForTest(): ReturnType<typeof getPendingSaveQueueSnapshot> {
        return getPendingSaveQueueSnapshot(this);
    }

    flushPendingSavesForTest(): Promise<number> {
        return flushAllPendingSaves();
    }

    resetPendingSaveQueueForTest(): void {
        resetPendingSaveQueueForTest();
        configurePendingSaveQueue(this);
    }

    getSessionBaselineForTest(path: string): string | null {
        return getSessionBaselineForTest(path);
    }

    getOriginalEolForTest(path: string): string | null {
        return getOriginalEolForTest(path);
    }

    async revertModelToBaselineForTest(path: string): Promise<boolean> {
        return discardModelChanges(path);
    }

    // 脚本/测试用:读取当前统计、强制落盘、清空(供设置面板/脚本调用)
    getTracetimeStats(): ReturnType<typeof readTracetimeStats> {
        return readTracetimeStats();
    }

    // 版本历史脚本/测试接口
    getFileVersions(path: string): ReturnType<typeof getFileVersionList> {
        return getFileVersionList(path);
    }

    saveCurrentFileVersion(label = "手动保存"): Promise<boolean> {
        return saveActiveVersionNow(this as any, label);
    }

    restoreLastPreRestore(): Promise<boolean> {
        return restoreLastPreRestoreVersion(this as any);
    }

    snapshotDirtyEditorsNow(now?: number): number {
        return runVersionAutoSaveTick(now);
    }

    // 逐文件版本设置/重命名迁移/删除清理(测试与脚本接口)
    getEffectiveVersionSettingsForTest(path: string): ReturnType<typeof getEffectiveVersionSettings> {
        return getEffectiveVersionSettings(path);
    }

    getVersionPerFileSettingsForTest(path?: string): any {
        return path ? getVersionPerFileSettings(path) : getAllVersionPerFileSettings();
    }

    setVersionPerFileSettingsForTest(path: string, patch: Partial<FileVersionPerFileSettings> | null): FileVersionPerFileSettings {
        const result = setVersionPerFileSettings(path, patch);
        this.applyVersionControlSettings();
        return result;
    }

    clearVersionPerFileSettingsForTest(path: string): boolean {
        const ok = clearVersionPerFileSettings(path);
        this.applyVersionControlSettings();
        return ok;
    }

    recordVersionForTest(path: string, content: string, opts?: {kind?: any; label?: string; favorite?: boolean; force?: boolean; ignoreFilter?: boolean}): boolean {
        return recordVersion(path, content, opts || {});
    }

    listVersionTrackingPathsForTest(prefix?: string, isDir = false): string[] {
        return getVersionedPaths(prefix, isDir);
    }

    renameVersionTrackingForTest(oldPath: string, newPath: string, isDir = false): number {
        return renameVersionTracking(oldPath, newPath, isDir);
    }

    deleteVersionTrackingForTest(path: string, isDir = false): number {
        return deleteVersionTracking(path, isDir);
    }

    flushVersionWriteQueueForTest(): Promise<void> {
        return flushVersionOnWriteQueue();
    }

    resetVersionWriteStateForTest(): void {
        resetVersionOnWriteStateForTest();
    }

    writeFileForTest(path: string, content: string): Promise<void> {
        return writeFile(path, content);
    }

    videoEmbedParseForTest(raw: string): any {
        return parseVideoEmbedLine(raw);
    }

    videoEmbedRewriteForTest(raw: string, width: unknown): string {
        return rewriteVideoEmbedWidth(raw, width);
    }

    videoEmbedMarkdownForTest(path: string, alt: string, width?: unknown): string {
        return videoEmbedMarkdown(path, alt, width);
    }

    mystRawResolveForTest(currentPath: string, file: string): string | null {
        return resolveMystRawFile(currentPath, file);
    }

    mystRawTargetsForTest(source: string, currentPath: string): string[] {
        return mystRawFileTargets(source, currentPath);
    }

    chineseWordAtForTest(text: string, offset: number, customDict = ""): {from: number; to: number} | null {
        return chineseWordAtWithOptions(text, offset, {dictWords: parseChineseDictWords(customDict)});
    }

    chineseWordConfigureForTest(moveEnabled: boolean, customDict = ""): {moveEnabled: boolean; customDict: string; dictWords: string[]} {
        return configureChineseWordSegmentation({moveEnabled, customDict});
    }

    syncConflictParseForTest(entry: string): any {
        return parseConflictCopyEntry(entry);
    }

    syncConflictTextForTest(path: string): boolean {
        return isConflictMergeTextPath(path);
    }

    syncConflictModelForTest(localText: string, remoteText: string): any {
        const model = buildConflictMergeModel(localText, remoteText);
        return {
            model,
            stats: conflictMergeStats(model),
            defaultChoices: defaultConflictMergeChoices(model),
            mergedLocal: mergeConflictModel(model, model.hunks.map(() => "local")),
        };
    }

    syncConflictMergedForTest(localText: string, remoteText: string, choices: Array<"local" | "remote">): string {
        return mergeConflictModel(buildConflictMergeModel(localText, remoteText), choices);
    }

    openSyncConflictMergeForTest(localRoot: string, entries: string[]): boolean {
        return openSyncConflictMergeDialog({localRoot, entries}) !== null;
    }

    runAdvancedUriForTest(raw: string): Promise<{action: string; message: string; path?: string}> {
        return runAdvancedUri(this as any, raw);
    }

    getAdvancedUriSettings(): Promise<AdvancedUriSettings> {
        return loadAdvancedUriSettings(this as any);
    }

    setAdvancedUriSettings(patch: Partial<AdvancedUriSettings>): Promise<AdvancedUriSettings> {
        return saveAdvancedUriSettings(this as any, patch);
    }

    generateAdvancedUriForTest(params: Record<string, string | undefined>, settingsPatch?: Partial<AdvancedUriSettings>): Promise<string> {
        return (async () => {
            let settings: AdvancedUriSettings | undefined;
            if (settingsPatch) {
                const current = await loadAdvancedUriSettings(this as any);
                settings = {...current, ...settingsPatch};
            }
            return generateAdvancedUri(this as any, params, {settings});
        })();
    }

    expandAdvancedUriFormatForTest(format: string, uri: string, filePath: string, params: Record<string, string | undefined> = {}, settingsPatch?: Partial<AdvancedUriSettings>): Promise<string> {
        return (async () => {
            const current = await loadAdvancedUriSettings(this as any);
            const settings = settingsPatch ? {...current, ...settingsPatch} : current;
            let meta: {root: Record<string, unknown>} | null = null;
            if (filePath && /\.md$/i.test(filePath)) {
                try {
                    const loaded = await readAdvancedFileMeta(this as any, filePath);
                    meta = loaded ? {root: loaded.root} : null;
                } catch { meta = null; }
            }
            return expandAdvancedUriLinkFormat(format, uri, filePath, meta, params, settings);
        })();
    }

    copyAdvancedUriForFile(path: string, formatted = false, extra: Record<string, string | undefined> = {}, opts: CopyAdvancedUriOptions = {}): Promise<string | null> {
        return copyAdvancedUriForFile(this as any, path, formatted, extra, opts);
    }

    runAdvancedUriCopyCommandForTest(commandId: string): Promise<string | null> {
        return runAdvancedUriCopyCommand(this as any, commandId);
    }

    getCanvasUriContextForTest(): Promise<{path: string; selectedNodes: string[]; viewport?: {x: string; y: string; zoom: string}} | null> {
        return getCanvasUriContext(this as any);
    }

    advancedUriSettingsToTextForTest(settings: AdvancedUriSettings = DEFAULT_ADVANCED_URI_SETTINGS): string {
        return advancedUriSettingsToText(settings);
    }

    parseAdvancedUriLinkFormatsTextForTest(text: string): ReturnType<typeof parseAdvancedUriLinkFormatsText> {
        return parseAdvancedUriLinkFormatsText(text);
    }

    awaitAdvancedUriSyncForTest(scenario: {enabled?: boolean; states?: Array<{stat?: string; pending?: boolean}>; timeoutMs?: number; intervalMs?: number}): Promise<{waited: boolean; reason: string; polls: number}> {
        return awaitSiyuanSyncCompletionForTest(scenario);
    }

    autoConfirmDialogForTest(delayMs?: number): Promise<boolean> {
        return autoConfirmDialogForTest(delayMs);
    }

    isObsidianMergedPluginForTest(id: string): boolean {
        return isMergedPlugin(id);
    }

    mergedPluginStatsForTest(): {count: number; sample: string[]} {
        return {count: MERGED_PLUGIN_IDS.size, sample: mergedPluginIds().slice(0, 8)};
    }

    mediaNoteTemplatesForTest(input: any = {}): any {
        const offset = normalizeTimestampOffset(input.offset);
        const prefs = normalizeMediaPrefs(input.prefsRaw ?? {});
        const path = String(input.path || "/data/assets/demo.mp3");
        const seconds = Number(input.seconds ?? 12.5);
        const duration = Number.isFinite(Number(input.duration)) ? Number(input.duration) : undefined;
        const t = applyMediaTimestampOffset(seconds, offset, duration);
        const clock = formatMediaClock(t, input.showHours === true);
        const link = buildMediaTimestampLink(path, t, input.label || clock);
        const template = input.template === undefined
            ? prefs.timestampTemplate
            : normalizeMediaTemplate(input.template, prefs.timestampTemplate);
        const embedTemplate = input.embedTemplate === undefined
            ? prefs.screenshotEmbedTemplate
            : normalizeMediaTemplate(input.embedTemplate, prefs.screenshotEmbedTemplate);
        const screenshotTemplate = input.screenshotTemplate === undefined
            ? prefs.screenshotTemplate
            : normalizeMediaTemplate(input.screenshotTemplate, prefs.screenshotTemplate);
        const screenshot = `[${renderScreenshotEmbedTemplate(embedTemplate, String(input.title || "demo"), input.durationLabel || "")}](${String(input.imageUrl || "assets/demo-1.png")})`;
        const start = Number(input.startMarker ?? 1700000000000);
        const offsetMs = Number(input.offsetMs ?? 12500);
        const placeholder = recordingPlaceholder(start, offsetMs);
        const resolved = replaceRecordingPlaceholders(input.text ?? `A\n- ${placeholder} `, start, ms => resolveRecordingPlaceholderLink(ms, {
            path,
            timestampOffset: offset,
            duration,
            partStartSeconds: Number(input.partStartSeconds || 0),
        })).text;
        return {
            offset,
            prefs,
            t,
            clock,
            link,
            timestampText: renderTimestampTemplate(template, link),
            screenshotText: renderScreenshotTemplate(screenshotTemplate, screenshot, link),
            placeholder,
            resolved,
            screenshotName: buildScreenshotName(path, seconds, input.format || prefs.screenshotFormat),
            folder: normalizeScreenshotFolderPath(input.folderPath),
        };
    }

    replaceRecordingPlaceholdersInMarkdownForTest(
        startMarker: number,
        notePaths: string[],
        media: {path: string; timestampOffset?: number; duration?: number; partStartSeconds?: number},
    ): Promise<{notes: number; placeholders: number}> {
        return replaceRecordingPlaceholdersInMarkdown(
            this as any,
            startMarker,
            offsetMs => resolveRecordingPlaceholderLink(offsetMs, media),
            notePaths,
        );
    }

    insertMarkdownIntoVisibleTabForTest(md: string, before = false): boolean {
        return insertMarkdownIntoVisibleTab(this as any, md, {before});
    }

    runTasksQueryLinesForTest(source: string, rawTasks: string[], settingsPatch: Partial<MdTaskSettings> = {}, today = "2026-12-21", path = "/data/tasks-344.md"): any {
        const settings: MdTaskSettings = {...DEFAULT_MD_TASK_SETTINGS, ...settingsPatch};
        const tasks = rawTasks
            .map((raw, i) => parseMdTaskLine(raw, path, i + 1, "", settings.customStatuses || []))
            .filter(Boolean) as MdTask[];
        const res = runTasksQueryOnTasks(source, tasks, settings, {today, scanned: tasks.length});
        return {
            ok: res.ok,
            errors: res.errors,
            tasks: res.tasks.map(t => t.title),
            total: res.total,
            layout: res.layout,
            groupBy: res.groupBy,
            groupByExpr: res.groupByExpr,
            groupReverse: res.groupReverse,
            groups: res.groups ? res.groups.map(g => ({label: g.label, count: g.tasks.length})) : null,
            sorts: res.sorts,
            hideGroupCount: res.hideGroupCount,
            hideTags: res.hideTags,
            hideId: res.hideId,
            hideDependsOn: res.hideDependsOn,
            hidePriority: res.hidePriority,
            hideRecurrence: res.hideRecurrence,
            hideToolbar: res.hideToolbar,
            hideEditButton: res.hideEditButton,
            hidePostponeButton: res.hidePostponeButton,
            hideNestedBacklinks: res.hideNestedBacklinks,
            hiddenDates: res.hiddenDates,
            instructions: res.instructions,
        };
    }

    editMdTaskTitleForTest(raw: string, title: string): string {
        return editMdTaskTitle(raw, title);
    }

    postponeMdTaskLineForTest(raw: string, today = "2026-12-22"): string {
        return postponeMdTaskLine(raw, today);
    }

    tasksQueryFileDefaultsForTest(text: string, source = ""): any {
        const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
        const raw = fm ? fm[1] : "";
        const props = parseTasksQueryFileDefaultProperties(raw);
        const split = tasksQueryFileDefaultsFromText(text);
        return {
            instructions: buildTasksQueryFileDefaults(raw),
            fromText: split,
            effectiveSource: applyTasksQueryFileDefaults(source, text),
            properties: Array.from(props.keys()),
        };
    }

    ensureTasksQueryFileDefaultPropertiesForTest(text: string): {text: string; added: string[]} {
        return ensureAllTasksQueryFileDefaultProperties(text);
    }

    runTasksQueryLinesWithDefaultsForTest(
        source: string,
        rawTasks: string[],
        currentText: string,
        settingsPatch: Partial<MdTaskSettings> = {},
        today = "2026-12-22",
        path = "/data/tasks-query-defaults.md",
    ): any {
        const settings: MdTaskSettings = {...DEFAULT_MD_TASK_SETTINGS, ...settingsPatch};
        const tasks = rawTasks
            .map((raw, i) => parseMdTaskLine(raw, path, i + 1, "", settings.customStatuses || []))
            .filter(Boolean) as MdTask[];
        const res = runTasksQueryOnTasks(applyTasksQueryFileDefaults(source, currentText), tasks, settings, {today, scanned: tasks.length});
        return {
            ok: res.ok,
            errors: res.errors,
            tasks: res.tasks.map(t => t.title),
            hideToolbar: res.hideToolbar,
            hideTags: res.hideTags,
            hideId: res.hideId,
            hidePriority: res.hidePriority,
            hideEditButton: res.hideEditButton,
            hidePostponeButton: res.hidePostponeButton,
            hideTaskCount: res.hideTaskCount,
            hideBacklinks: res.hideBacklinks,
            hideRecurrence: res.hideRecurrence,
            hiddenDates: res.hiddenDates,
            shortMode: res.shortMode,
            explain: res.explain,
            instructions: res.instructions,
        };
    }

    editMdTaskFieldsForTest(raw: string, fields: MdTaskEditFields, customStatuses: any[] = [], today = "2026-12-22"): string {
        return applyMdTaskEdit(raw, fields, customStatuses, today);
    }

    buildMdTaskLineForTest(fields: MdTaskEditFields, customStatuses: any[] = []): string {
        return buildMdTaskLine(fields, customStatuses);
    }

    setMdTaskDateFieldForTest(raw: string, field: any, date: string): string {
        return setMdTaskDateField(raw, field, date);
    }

    toggleMdTaskDoneForTest(raw: string, today = "2026-12-22", includeDoneDate = true, customStatuses: any[] = []): any {
        return toggleMdTaskDoneFromLine(raw, today, includeDoneDate, customStatuses);
    }

    filterMdTasksForQuickSearchForTest(rawTasks: string[], query: string, today = "2026-12-22", path = "/data/tasks-search.md"): any[] {
        const settings = DEFAULT_MD_TASK_SETTINGS;
        const tasks = rawTasks
            .map((raw, i) => parseMdTaskLine(raw, path, i + 1, "", settings.customStatuses || []))
            .filter(Boolean) as MdTask[];
        return filterMdTasksForQuickSearch(tasks, query, today).map(t => ({title: t.title, line: t.line, path: t.path}));
    }

    openTasksCreateEditDialogForTest(): void {
        openTasksCreateEditDialog(this as any);
    }

    openTasksQuickSearchDialogForTest(): void {
        openTasksQuickSearchDialog(this as any);
    }

    addTasksQueryFileDefaultsToActiveForTest(): Promise<any> {
        return addTasksQueryFileDefaultsToActive(this as any);
    }

    sanitizeMacroStepsForTest(raw: unknown): any {
        return sanitizeMacroSteps(raw);
    }

    syncEmbedToggleFormattingForTest(value: string, start: number, end: number, marker: string): any {
        return toggleMarkdownWrap(value, start, end, marker);
    }

    syncEmbedInsertWikilinkForTest(value: string, start: number, end: number): any {
        return insertWikilinkAtSelection(value, start, end);
    }

    syncEmbedToggleHeadingForTest(value: string, start: number, end: number, level: number, rootLevel: number | null): any {
        return toggleHeadingLines(value, start, end, level, rootLevel);
    }

    syncEmbedHeadingViolationForTest(value: string, rootLevel: number): number | null {
        return findSectionHeadingViolation(value, rootLevel);
    }

    syncEmbedLazyThresholdForTest(raw: string): number {
        return parseLazyLoadThreshold(raw);
    }

    flushTracetime(): Promise<void> {
        return flushTracetimeData();
    }

    clearTracetime(): Promise<void> {
        return clearTracetimeData();
    }

    // 块级时间：落盘、重命名/删除后生命周期检查与关闭页签释放内存态
    flushTracetimeBlocks(): Promise<void> {
        return flushTracetimeBlockData();
    }

    getTracetimeBlocksForTest(path: string): Array<{from: number; to: number; t: number; c: number; hash: string}> {
        return readTracetimeBlocks(path).map(b => ({from: b.from, to: b.to, t: b.t, c: b.c, hash: b.hash}));
    }

    getTracetimeLifecycleForTest(): {runtime: string[]; pending: string[]; files: string[]; backups: string[]} {
        return readTracetimeBlockStoreInfo();
    }

    retainTracetimeOpenTabs(): void {
        try {
            const opened = (this.getOpenedTab?.() ?? {}) as Record<string, any[]>;
            const open = new Set<string>();
            for (const arr of Object.values(opened)) {
                for (const tab of (arr || [])) {
                    const p = tab?.data?.path || tab?._path || tab?.path;
                    if (typeof p === "string" && p) open.add(p.replace(/\\/g, "/"));
                }
            }
            void retainTracetimeOpenFiles(open);
        } catch {
            // 页签状态不可用时保守跳过一次清理
        }
    }

    // 在指定方向以分栏方式打开文件(支持同时查看多个文件)
    openFileSplit(path: string, position: "right" | "bottom"): void {
        openFileTab(this as any, path, {position});
    }

    // 打开图片查看 Tab("打开方式"用)
    openImage(path: string): void {
        void addRecent(this as any, path);
        openImageTab(this as any, path);
    }

    // 脚本/文件树用:打开图片信息(尺寸/EXIF)
    openImageInfo(path: string): void {
        openImageInfoDialog(this, path);
    }

    // 文件树右键/命令用:AI 识图并复制关键词到剪贴板
    aiImageAnalyzeToClipboard(path?: string): Promise<string> {
        const target = path || getActiveImagePath(this as any);
        if (!target) {
            showMessage("请先打开或选中一张图片", 2800, "info");
            return Promise.resolve("");
        }
        return aiAnalyzeImageToClipboard(this, target).catch((e) => {
            showMessage(`分析失败：${(e as Error)?.message || e}`, 4000, "error");
            return "";
        });
    }

    // 文件树右键/命令用:清除旧缓存后重新分析当前图片
    aiImageReanalyze(path?: string): Promise<any> {
        const target = path || getActiveImagePath(this as any);
        if (!target) {
            showMessage("请先打开或选中一张图片", 2800, "info");
            return Promise.resolve(null);
        }
        return aiReanalyzeImageAiIndex(this, target);
    }

    // 文件树右键/命令用:清除当前图片的 AI 索引缓存
    aiImageClearCache(path?: string): Promise<boolean> {
        const target = path || getActiveImagePath(this as any);
        if (!target) {
            showMessage("请先打开或选中一张图片", 2800, "info");
            return Promise.resolve(false);
        }
        return aiClearImageAiCache(this, target).catch((e) => {
            showMessage(`清除缓存失败：${(e as Error)?.message || e}`, 3500, "error");
            return false;
        });
    }

    // 命令用:按关键词搜索已索引图片
    openImageKeywordSearch(): void {
        openImageKeywordSearchDialog(this);
    }

    // 命令/搜索弹窗用:清空全部图片 AI 索引缓存
    async clearAllImageAiCache(): Promise<number> {
        const all = await listAllImageAiIndexes(this as any).catch(() => []);
        if (!all.length) {
            showMessage("当前没有已索引的图片", 2400, "info");
            return 0;
        }
        if (!window.confirm(`确定清空全部 ${all.length} 张图片的 AI 索引缓存吗？`)) return 0;
        // 复用弹窗同款清空逻辑
        const count = await clearAllImageAiIndexes(this as any);
        clearImageIndexManifestCache();
        showMessage(`已清空 ${count} 张图片的 AI 索引缓存`, 2600, "info");
        return count;
    }

    // 命令/脚本用:打开停靠栏整理（隐藏/分组/快速菜单）
    openDockOrganizer(): void {
        openDockOrganizerDialog(this as any);
    }

    timeMachineConflictInfoForTest(path: string): any {
        return conflictInfo(path);
    }

    async scanConflictCopiesForTest(ignored?: string[]): Promise<any> {
        return scanConflicts(20000, ignored || getIgnoredConflicts());
    }

    timeMachineIgnoredConflictsForTest(): string[] {
        return getIgnoredConflicts();
    }

    async addIgnoredConflictForTest(path: string): Promise<string[]> {
        return addIgnoredConflict(this as any, path);
    }

    async removeIgnoredConflictForTest(path: string): Promise<string[]> {
        return removeIgnoredConflict(this as any, path);
    }

    /** time-machine：管理已忽略的冲突副本（逐条恢复或全部恢复） */
    async openIgnoredConflictsManager(): Promise<void> {
        const dialog = new Dialog({
            title: "已忽略的冲突副本",
            width: "620px",
            content: `<div class="b3-dialog__content">
                <div class="syfe-cfgprof__hint">这些冲突副本不会出现在版本历史的冲突列表和待处理中心里。移出忽略列表后会重新显示；不会改动任何文件。</div>
                <div class="fn__flex fn__flex-center fn__gap4" style="margin:8px 0;">
                    <span id="syfe-ignored-count" class="fn__flex-1"></span>
                    <button type="button" class="b3-button b3-button--outline" id="syfe-ignored-clear">全部恢复</button>
                </div>
                <div id="syfe-ignored-list" style="max-height:360px;overflow:auto;"></div>
            </div>
            <div class="b3-dialog__action">
                <button type="button" class="b3-button b3-button--cancel" id="syfe-ignored-close">关闭</button>
            </div>`,
        });
        const listEl = dialog.element.querySelector("#syfe-ignored-list") as HTMLElement;
        const countEl = dialog.element.querySelector("#syfe-ignored-count") as HTMLElement;
        const syncInfo = () => {
            const n = getIgnoredConflicts().length;
            if (countEl) countEl.textContent = `共忽略 ${n} 个冲突副本`;
            if (this.timeMachineIgnoredConflictsInfo) this.timeMachineIgnoredConflictsInfo.textContent = `已忽略 ${n} 个`;
        };
        const render = () => {
            const list = getIgnoredConflicts();
            syncInfo();
            listEl.innerHTML = "";
            if (!list.length) {
                const empty = document.createElement("div");
                empty.className = "syfe-orphan__empty";
                empty.textContent = "目前没有已忽略的冲突副本。";
                listEl.appendChild(empty);
                return;
            }
            for (const path of list) {
                const row = document.createElement("div");
                row.className = "fn__flex fn__flex-center fn__gap4";
                row.style.cssText = "padding:6px 0;border-bottom:1px solid var(--b3-border-color);";
                const txt = document.createElement("span");
                txt.className = "fn__flex-1";
                txt.textContent = path;
                txt.title = path;
                txt.style.cssText = "word-break:break-all;";
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "b3-button b3-button--text";
                btn.textContent = "恢复显示";
                btn.addEventListener("click", async () => {
                    btn.disabled = true;
                    await removeIgnoredConflict(this as any, path);
                    render();
                });
                row.append(txt, btn);
                listEl.appendChild(row);
            }
        };
        dialog.element.querySelector("#syfe-ignored-clear")?.addEventListener("click", async () => {
            for (const path of getIgnoredConflicts()) {
                await removeIgnoredConflict(this as any, path);
            }
            render();
        });
        dialog.element.querySelector("#syfe-ignored-close")?.addEventListener("click", () => dialog.destroy());
        render();
    }

    // 命令/脚本用:打开状态栏整理（隐藏/排序/模式/改写规则/布局）
    openStatusOrganizer(): void {
        openStatusOrganizerDialog(this as any);
    }

    // 命令/脚本用:复制停靠栏 / 状态栏诊断 JSON
    copyRibbonDiagnostics(): Promise<boolean> {
        return copyRibbonDiagnostics(this as any);
    }

    // 测试/诊断用:读取停靠栏 / 状态栏整理快照
    getRibbonDiagnosticsForTest(): ReturnType<typeof buildRibbonDiagnostics> {
        return buildRibbonDiagnostics(this as any);
    }

    // 测试/诊断用:读取当前状态栏整理快照（含模式与规则）
    getStatusOrganizerItemsForTest(): any[] {
        return listStatusItems().map(item => ({...item}));
    }

    // 测试/诊断用:今日页区块顺序（参考 life homeSections.homeSectionOrder）
    getPlannerTodaySectionOrderForTest(): string[] {
        return normalizeTodaySectionOrder(getPlannerSettings().todaySectionOrder).slice();
    }

    setPlannerTodaySectionOrderForTest(raw: unknown): string[] {
        const order = normalizeTodaySectionOrder(raw);
        updatePlannerSettings(this as any, {todaySectionOrder: order});
        return order.slice();
    }

    openPlannerForTest(view: "today" | "calendar" | "tasks" | "habits" = "today"): void {
        openPlannerTab(this as any, {view});
    }

    openPlannerTodaySettingsForTest(): void {
        openPlannerSettingsDialog(this as any);
    }

    // 测试/诊断用:云端历史版本统一入口(OneDrive / 百度同步空间)
    openCloudHistoryForTest(path: string, deps: CloudHistoryDeps = {}): void {
        openCloudHistoryDialog(this, path, deps);
    }

    openOneDriveHistoryBrowserForTest(rootPath = "onedrive:///", total = true, deps: CloudHistoryDeps = {}): void {
        openOneDriveHistoryBrowser(this, rootPath, total, deps);
    }

    normalizeBaiduRevisionsForTest(json: any): ReturnType<typeof normalizeBaiduRevisions> {
        return normalizeBaiduRevisions(json);
    }

    cloudProviderOfForTest(path: string): ReturnType<typeof cloudProviderOf> {
        return cloudProviderOf(path);
    }

    // 测试/诊断用：直接操作当前 CM6 视图的 fold-anywhere 标记折叠
    runFoldAnywhereTest(action: string, opts: {from?: number; to?: number; pos?: number} = {}): any {
        const view = getActiveCm6View();
        if (!view) return {ok: false, reason: "no active cm6 view"};
        if (action === "setSelection") {
            const from = Math.max(0, Math.min(view.state.doc.length, Number(opts.from) || 0));
            const to = Math.max(from, Math.min(view.state.doc.length, Number(opts.to ?? opts.from) || from));
            view.focus();
            view.dispatch({selection: {anchor: from, head: to}});
            return {ok: true, from, to};
        }
        if (action === "ranges") {
            return {ok: true, ranges: getMarkerRanges(view.state).map(r => ({...r}))};
        }
        if (action === "text") return {ok: true, text: view.state.doc.toString()};
        if (action === "foldSelection") return {ok: foldAnywhereSelection(view)};
        if (action === "foldAtCursor") return {ok: foldAnywhereAtCursor(view)};
        if (action === "unfoldAtCursor") return {ok: unfoldAnywhereAtCursor(view)};
        if (action === "foldAll") return {ok: true, count: foldAnywhereAllMarkerRegions(view)};
        if (action === "foldLines") return {ok: true, count: foldAnywhereLineRegions(view)};
        if (action === "removeAll") return {ok: true, count: removeFoldAnywhereMarkers(view)};
        return {ok: false, reason: "unknown action"};
    }
    async searchIndexedImagesForTest(query: string): Promise<Array<{path: string; title: string; score: number; matched: string[]}>> {
        const all = await listAllImageAiIndexes(this as any);
        return searchImageAiIndexes(all, query).map(r => ({path: r.index.path, title: r.index.title, score: r.score, matched: r.matched}));
    }

    clearImageIndexManifestCacheForTest(): void {
        clearImageIndexManifestCache();
    }

    imageIndexPromptSignatureForTest(prompt: string): string {
        return imageIndexPromptSignature(prompt);
    }

    // 脚本/测试用:读取图片尺寸与 EXIF
    readImageMetadata(path: string): ReturnType<typeof readImageMetadataData> {
        return readImageMetadataData(path);
    }

    // 文件树/PDF 页签用:打开 PDF 页数与 Info 字典信息
    openPdfInfo(path: string): void {
        openPdfInfoDialog(this, path);
    }

    // 脚本/测试用:读取 PDF 页数与 Info 字典
    readPdfMetadata(path: string): ReturnType<typeof readPdfMetadataData> {
        return readPdfMetadataData(path);
    }

    // 打开 Office 查看 Tab("打开方式"用)
    openOffice(path: string): void {
        void addRecent(this as any, path);
        openOfficeTab(this as any, path);
    }

    // 用 docx-preview 只读打开 Word,保留 Word 保存的分页/页眉页脚
    openDocxPreview(path: string): void {
        void addRecent(this as any, path);
        openDocxPreviewTab(this as any, path);
    }

    // 设置入口(命令面板/脚本可直接调用)
    openOnlyOfficeSettings(): void {
        if (this.settingsPanel) {
            this.settingsPanel.openPage("officeSettings");
            return;
        }
        openOnlyOfficeSettingsDialog(this as any);
    }

    /** 新建 Office 文档（对齐参考 create-new-onlyoffice-document）：按设置询问或直接创建默认 DOCX。 */
    openNewOfficeDocument(): void {
        openCreateOfficeDocumentDialog(this as any);
    }

    /** 脚本/测试入口：直接创建 Office 文档并返回实际路径。 */
    createNewOfficeDocument(opts?: {name?: string; type?: string; dir?: string}) {
        return createOfficeDocument(this as any, opts || {});
    }

    /** 调试入口：列出 /data 下 docx/xlsx/pptx/pdf（对齐参考 onlyoffice-list-office-files）。 */
    listOnlyOfficeFilesForDebug(root?: string, maxEntries?: number) {
        return listOfficeFilesForDebug(root, maxEntries);
    }

    openCssSnippetsSettings(): void {
        openCssSnippetsDialog(this as any);
    }

    openUnlinkedFiles(opts?: {initialTab?: "orphan" | "broken" | "emptyFiles" | "emptyFolders" | "settings"; roots?: string[]}): void {
        openUnlinkedFilesDialog(this as any, opts);
    }

    scanUnlinkedFiles(opts?: {roots?: string[]; maxFiles?: number; maxDirs?: number; settings?: OrphanSettings; scope?: {mode?: "all" | "folder" | "parent" | "grandparent"; folder?: string}}) {
        return scanOrphanFiles(opts);
    }

    async linksBulkRevertHelpersForTest() {
        const mod = await import("./utils/links-bulk-ops");
        const git = await import("./api/git-local");
        return {
            getRevertibleLinkBulkOperations: mod.getRevertibleLinkBulkOperations,
            revertLinkBulkOperationCommit: mod.revertLinkBulkOperationCommit,
            abortLinkBulkRevert: mod.abortLinkBulkRevert,
            loadLinkBulkOperations: mod.loadLinkBulkOperations,
            gitLocalRevertCommit: git.gitLocalRevertCommit,
            gitLocalRevertAbort: git.gitLocalRevertAbort,
            gitLocalIsReverting: git.gitLocalIsReverting,
        };
    }

    async orphanScopeHelpersForTest() {
        const mod = await import("./utils/unlinked-files");
        return {
            isOrphanPathInside: mod.isOrphanPathInside,
            resolveOrphanScopeRoot: mod.resolveOrphanScopeRoot,
            orphanScopeLabel: mod.orphanScopeLabel,
            normalizeOrphanSettings: mod.normalizeOrphanSettings,
            clearOrphanExtractCache: mod.clearOrphanExtractCache,
        };
    }

    parseCssStyleSettings(css: string, sourceName = "测试片段") {
        return parseStyleSettingsCss(css, sourceName);
    }

    styleSettingsSectionsForTest() {
        return getCssStyleSettingSections();
    }

    styleSettingsMetaForTest() {
        return getCssStyleSettingMeta();
    }

    refreshStyleSettingsForTest() {
        return refreshCssStyleSettings();
    }

    styleSettingValueForTest(sectionId: string, settingId: string, modifier?: "light" | "dark") {
        const def = getCssStyleSettingSections().flatMap(s => s.settings)
            .find(d => d.sectionId === sectionId && d.id === settingId);
        return def ? getCssStyleSettingValue(def, modifier) : undefined;
    }

    setStyleSettingValueForTest(sectionId: string, settingId: string, value: string | boolean, modifier?: "light" | "dark") {
        const def = getCssStyleSettingSections().flatMap(s => s.settings)
            .find(d => d.sectionId === sectionId && d.id === settingId);
        if (!def) return false;
        setCssStyleSettingValue(def, value, modifier);
        return true;
    }

    resetStyleSettingValueForTest(sectionId: string, settingId: string, modifier?: "light" | "dark") {
        const def = getCssStyleSettingSections().flatMap(s => s.settings)
            .find(d => d.sectionId === sectionId && d.id === settingId);
        if (!def) return false;
        resetCssStyleSettingValue(def, modifier);
        return true;
    }

    resetStyleSettingSectionForTest(sectionId: string) {
        resetCssStyleSettingSection(sectionId);
    }

    exportStyleSettingsForTest() {
        return exportCssStyleSettings();
    }

    importStyleSettingsForTest(config: unknown) {
        return importCssStyleSettings(config);
    }

    buildStyleSettingCssForTest(sectionId?: string) {
        const sections = getCssStyleSettingSections();
        return buildStyleSettingCss(sectionId ? sections.filter(s => s.id === sectionId) : sections, exportCssStyleSettings());
    }

    styleColorForTest(key: string, format: any, color: string, opacity = false, altFormats: any[] = []) {
        return generateColorVariables(key, format, color, opacity, altFormats);
    }

    parseStyleColorForTest(color: string) {
        return parseStyleColor(color);
    }

    openBrokenLinks(): void {
        openBrokenLinksDialog(this as any);
    }

    scanBrokenLinkRepairs() {
        return scanBrokenLinkRepairs();
    }

    repairBrokenLink(item: BrokenLinkRepair): Promise<boolean> {
        return applyBrokenLinkRepair(item);
    }

    openFileProps(): void {
        openFilePropsDialog(this as any);
    }

    openTemplatesSettings(): void {
        void openTemplatesDialog(this as any);
    }

    openSpacedRepetition(): void {
        openSpacedRepetitionDialog(this as any);
    }

    openNextNoteReview(): void {
        void openNextNoteReview(this as any);
    }

    openSqlConsole(): void {
        openSqlConsoleDialog(this as any);
    }

    async runSqlFromSelection(): Promise<void> {
        const selected = getVisibleMarkdownSelection(this as any).trim();
        const text = selected || (getVisibleMarkdownContent(this as any)?.text || "").trim();
        if (!text) {
            showMessage("请先打开 Markdown 文档或选中 SQL", 3000, "error");
            return;
        }
        openSqlConsoleDialog(this as any, {sql: text, autoRun: true});
    }

    private async rememberSqlConsoleHistory(
        config: Awaited<ReturnType<typeof loadSqlConsoleConfig>>,
        mode: "kernel" | "sqlite",
        sql: string,
        res: SqlResultSet,
        db?: string,
    ): Promise<void> {
        if (config.historyLimit <= 0) {
            config.history = [];
            return;
        }
        config.history = [{
            mode,
            sql,
            ts: Date.now(),
            ...(db ? {db} : {}),
            ...(res.error ? {error: true} : {ms: res.ms, rows: res.rows.length}),
        }, ...config.history.filter(h => !(h.mode === mode && h.sql === sql))].slice(0, config.historyLimit);
        try {
            await (this as any).saveData("sql-console.json", config);
        } catch {
            // 历史保存失败不影响查询结果
        }
    }

    /** 供 AI 助手/脚本调用的只读 SQL 入口：默认查询外部 SQLite，传 {mode:"kernel"} 查询思源内核。 */
    async sqlQuery(sql: string, opts?: {mode?: "kernel" | "sqlite"; db?: string}): Promise<SqlResultSet> {
        const config = await loadSqlConsoleConfig(this as any);
        const mode = opts?.mode || "sqlite";
        const text = String(sql || "").trim();
        let res: SqlResultSet;
        if (mode === "kernel") {
            try {
                const checked = validateReadOnlySql(text);
                if ("error" in checked) {
                    res = {columns: [], rows: [], ms: 0, truncated: false, warnings: [], error: checked.error};
                } else {
                    res = await runKernelSql(checked.sql, config.maxRows);
                }
            } catch (e) {
                res = {columns: [], rows: [], ms: 0, truncated: false, warnings: [], error: String((e as Error)?.message || e)};
            }
        } else {
            res = await runExternalSqlOnConfig(config, text, {db: opts?.db});
        }
        if (!res.error) {
            const dbAlias = mode === "sqlite" ? (opts?.db || config.databases[0]?.alias) : undefined;
            await this.rememberSqlConsoleHistory(config, mode, text, res, dbAlias);
        }
        return res;
    }

    async listSqlConsoleDatabases(): Promise<Array<{alias: string; path: string; engine: string}>> {
        const config = await loadSqlConsoleConfig(this as any);
        return config.databases.map(d => ({alias: d.alias, path: d.path, engine: d.engine || "sqlite"}));
    }

    async getSqlConsoleDictionary(): Promise<Awaited<ReturnType<typeof loadSqlDictionaryFile>>["entries"]> {
        const config = await loadSqlConsoleConfig(this as any);
        return (await loadSqlDictionaryFile(config)).entries;
    }

    async getSqlConsoleAiInstructions(): Promise<string> {
        const config = await loadSqlConsoleConfig(this as any);
        return buildSqlAiInstructionBlock(config);
    }

    async copySqlAiInstructions(): Promise<void> {
        const text = await this.getSqlConsoleAiInstructions();
        try {
            await navigator.clipboard.writeText(text);
            showMessage("已复制 AI 使用说明", 2000);
        } catch (e) {
            showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    }

    async writeSqlAiInstructions(): Promise<void> {
        const config = await loadSqlConsoleConfig(this as any);
        try {
            const path = await writeSqlAiInstructionsFile(config);
            showMessage(`已写入 AI 使用说明：${path}`, 3000);
        } catch (e) {
            showMessage(`写入 AI 使用说明失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    }

    async clearSqlConsoleHistory(): Promise<void> {
        const config = await loadSqlConsoleConfig(this as any);
        config.history = [];
        try {
            await (this as any).saveData("sql-console.json", config);
            showMessage("已清空 SQL 查询历史", 2000);
        } catch (e) {
            showMessage(`清空历史失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    }

    // 版本控制配置统一生效入口:保留条数、自动记录扩展名、关闭页签快照与定时自动快照
    private applyVersionControlSettings(): void {
        setVersionKeepCount(this.config.versionKeepCount ?? 10);
        setVersionAllowedExtensions(this.config.versionAllowedExtensions || "");
        setVersionSnapshotOnClose(this.config.versionSnapshotOnClose === true);
        setVersionAutoSaveMinutes(this.config.versionAutoSaveMinutes ?? 0);
        setVersionMaxAutoVersions(this.config.versionMaxAutoVersions ?? 0);
        setVersionOnWriteEnabled(this.config.versionOnWriteEnabled !== false);
        setVersionMaxOnWriteVersions(this.config.versionMaxOnWriteVersions ?? 10);
        configureVersionAutoSave(this as any);
    }

    openDiagnostics(): void {
        openDiagnosticsDialog(this as any);
    }

    pluginDataInventory() {
        return readPluginDataInventory(this as any);
    }

    exportAllModuleData() {
        return exportAllPluginModuleData(this as any);
    }

    generateModuleHealthReport() {
        return generatePluginHealthReport(this as any);
    }

    importPluginDataBackup(text: string) {
        return importPluginBackup(this as any, text);
    }

    exportPluginDataFile(name: string) {
        return exportOneDataFile(this as any, name);
    }

    importPluginDataFile(name: string, text: string) {
        return importOneDataFile(this as any, name, text);
    }

    resetPluginDataFile(name: string) {
        return resetOneDataFile(this as any, name);
    }

    /** 任意文件/文件夹的自定义属性编辑（对齐 Obsidian file-props）。 */
    openFilePropsFor(path: string, isDir = false): void {
        openCustomFilePropsEditor(this as any, path, isDir);
    }

    openFilePropsBrowser(initial?: any): void {
        openFilePropsBrowserDialog(this as any, initial);
    }

    openFileTagsFor(path: string, isDir = false): void {
        openCustomFileTagsEditor(this as any, path, isDir);
    }

    filePropsList(path: string) {
        return listFileProps(this as any, path);
    }

    filePropsSet(path: string, key: string, value: string, isDir = false) {
        return setFileProp(this as any, path, key, value, isDir);
    }

    filePropsDelete(path: string, key: string) {
        return deleteFileProp(this as any, path, key);
    }

    filePropsQuery(filter: any) {
        return queryFilePropsFromStore(this as any, filter || {});
    }

    /** editing-toolbar 配置与命令执行入口（命令面板、托盘与测试探针共用）。 */
    openEditingToolbarConfig(): any {
        return openEditingToolbarConfigDialog(this as any);
    }

    getToolbarConfig(): any {
        return cloneEditingToolbarConfig(getEditingToolbarConfig(this as any));
    }

    saveToolbarConfig(next: any): Promise<any> {
        return saveEditingToolbarConfig(this as any, next);
    }

    exportToolbarConfigJson(): string {
        return exportEditingToolbarConfig(getEditingToolbarConfig(this as any));
    }

    importToolbarConfigJson(json: string, mode: "update" | "overwrite" = "update"): any {
        return importEditingToolbarConfig(getEditingToolbarConfig(this as any), json, mode);
    }

    applyToolbarCommand(command: any, text: string, from = 0, to = from, options: any = {}): any {
        const normalized = normalizeToolbarCommand(command);
        if (!normalized) return {changed: false, text, selectionStart: from, selectionEnd: to, notice: "无效命令"};
        return applyToolbarCommandToText(text, from, to, normalized, options);
    }

    clearInlineFormat(text: string, from = 0, to = from): any {
        return clearInlineFormatting(text, from, to);
    }

    // 打开 Markdown 编辑 Tab(双模式:所见即所得/源码)
    openMarkdown(path: string, mode?: MarkdownMode): void {
        // .sy 是思源原生文档，不能由本插件 Markdown 编辑器编辑：走统一的原生编辑器路由
        if (isSyFilePath(path)) {
            openFileTab(this as any, path);
            return;
        }
        void addRecent(this as any, path);
        openMarkdownTab(this as any, path, mode);
    }

    // 脚本/测试用:开关文件树预览页签
    async setPreviewTabsEnabled(enabled: boolean): Promise<void> {
        await savePreviewTabs(this as any, enabled);
    }

    isPreviewTabsEnabled(): boolean {
        return isPreviewTabs();
    }

    // 脚本/测试用:新页签位置 end / start / afterCurrent
    async setNewTabPlacement(value: NewTabPlacement): Promise<void> {
        await saveNewTabPlacement(this as any, value);
    }

    getNewTabPlacement(): NewTabPlacement {
        return getNewTabPlacement();
    }

    // 脚本/测试用:新页签所属标签组 same / opposite / first / last
    async setNewTabTabGroupPlacement(value: NewTabTabGroupPlacement): Promise<void> {
        await saveNewTabTabGroupPlacement(this as any, value);
    }

    getNewTabTabGroupPlacement(): NewTabTabGroupPlacement {
        return getNewTabTabGroupPlacement();
    }

    // 脚本/测试用:Mod 点击行为 default / newTab / splitRight
    async setModClickBehavior(value: ModClickBehavior): Promise<void> {
        await saveModClickBehavior(this as any, value);
    }

    getModClickBehavior(): ModClickBehavior {
        return getModClickBehavior();
    }

    // 脚本/测试用:Mod 点击新开页签后是否保持当前页签焦点
    async setModClickBackground(value: boolean): Promise<void> {
        await saveModClickBackground(this as any, value);
    }

    isModClickBackground(): boolean {
        return isModClickBackground();
    }

    // 脚本/测试用:focusNewTabs（与 modClickBackground 互为反向）
    async setFocusNewTabs(value: boolean): Promise<void> {
        await saveFocusNewTabs(this as any, value);
    }

    isFocusNewTabs(): boolean {
        return isFocusNewTabs();
    }

    // 脚本/测试用:总是新开页签 / 避免重复页签 / 跨分屏去重
    async setAlwaysNewTabEnabled(enabled: boolean): Promise<void> {
        await setAlwaysNewTab(this as any, enabled);
    }

    isAlwaysNewTabEnabled(): boolean {
        return isAlwaysNewTab();
    }

    async setPreventDuplicateTabsEnabled(enabled: boolean): Promise<void> {
        await savePreventDuplicateTabs(this as any, enabled);
    }

    isPreventDuplicateTabsEnabled(): boolean {
        return isPreventDuplicateTabs();
    }

    async setDeduplicateAcrossTabGroupsEnabled(enabled: boolean): Promise<void> {
        await saveDeduplicateAcrossTabGroups(this as any, enabled);
    }

    isDeduplicateAcrossTabGroupsEnabled(): boolean {
        return isDeduplicateAcrossTabGroups();
    }

    async setReuseUnmodifiedTabEnabled(enabled: boolean): Promise<void> {
        await saveReuseUnmodifiedTab(this as any, enabled);
    }

    isReuseUnmodifiedTabEnabled(): boolean {
        return isReuseUnmodifiedTab();
    }

    async setTabWheelScrollEnabled(enabled: boolean): Promise<void> {
        await saveTabWheelScroll(this as any, enabled);
    }

    isTabWheelScrollEnabled(): boolean {
        return isTabWheelScroll();
    }

    // 脚本/测试用:本机停用页签打开增强(配置保留，行为退回默认)
    setOpenTabDisabledOnDevice(value: boolean): void {
        saveOpenTabDisabledOnDevice(value);
    }

    isOpenTabDisabledOnDevice(): boolean {
        return readOpenTabDisabledOnDevice();
    }

    getOpenTabStoredStateForTest(): Record<string, any> {
        return getOpenTabStoredState();
    }

    // 设置/命令用:打开「未引用附件」扫描面板
    openUnusedAttachments(): void {
        openUnusedAttachmentsDialog(this as any);
    }

    // 设置/命令用:打开重复附件扫描面板
    openDuplicateAttachments(): void {
        openDuplicateAttachmentsDialog(this);
    }

    // 设置/命令用:提取当前可见 Markdown 的文档要点
    openDocHighlights(): void {
        openDocHighlightsDialog(this);
    }

    // 设置/命令用:清洗当前可见 Markdown(写入型,先预览)
    openDocClean(): void {
        openDocCleanDialog(this);
    }

    // 设置/命令用：规则化笔记格式化（Linter）
    private _linterCfgCache: LinterConfig | null = null;
    private _linterSaveTimers = new Map<string, number>();
    private _linterTimestampWriting = new Set<string>();

    getLinterConfigSync(): LinterConfig {
        return this._linterCfgCache ?? normalizeLinterConfig(null);
    }

    async loadLinterConfig(): Promise<LinterConfig> {
        try {
            this._linterCfgCache = normalizeLinterConfig(await this.loadData("linter.json"));
        } catch {
            this._linterCfgCache = normalizeLinterConfig(null);
        }
        return this._linterCfgCache;
    }

    async saveLinterConfig(cfg: Partial<LinterConfig> | null | undefined): Promise<void> {
        this._linterCfgCache = normalizeLinterConfig(cfg);
        await this.saveData("linter.json", this._linterCfgCache);
    }

    /** 笔记保存后：若 yaml-timestamp 自动更新开启，按档位防抖安排一次仅更新时间戳的写回。 */
    async handleLinterNoteSaved(path: string): Promise<boolean> {
        const target = String(path || "").trim();
        if (!target || !/\.md$/i.test(target)) return false;
        if (this._linterTimestampWriting.has(target)) return false;
        const cfg = this._linterCfgCache ?? await this.loadLinterConfig();
        if (!cfg.yamlTimestamps) return false;
        const delayMs = yamlTimestampAutoUpdateDelayMs(cfg.options?.yamlTimestampUpdateOnFileContentUpdated);
        if (delayMs <= 0) return false;
        const prev = this._linterSaveTimers.get(target);
        if (prev) window.clearTimeout(prev);
        const timer = window.setTimeout(() => {
            this._linterSaveTimers.delete(target);
            void this.applyScheduledYamlTimestampUpdate(target, {now: new Date()})
                .catch(e => console.warn("[linter-auto-timestamp] 自动更新时间戳失败:", e));
        }, delayMs);
        this._linterSaveTimers.set(target, timer);
        return true;
    }

    /** 仅按 yamlTimestamps 规则更新文件并写回；返回是否写回成功。 */
    async applyScheduledYamlTimestampUpdate(path: string, opts?: {now?: Date}): Promise<boolean> {
        const target = String(path || "").trim();
        if (!target || !/\.md$/i.test(target)) return false;
        if (this._linterTimestampWriting.has(target)) return false;
        const cfg = this._linterCfgCache ?? await this.loadLinterConfig();
        if (!cfg.yamlTimestamps) return false;
        this._linterTimestampWriting.add(target);
        try {
            const text = await readTextFile(target);
            const now = opts?.now instanceof Date && !Number.isNaN(opts.now.getTime()) ? opts.now : new Date();
            const result = updateYamlTimestampsForSavedText(text, cfg, {now});
            if (!result.changed || result.text === text) return false;
            await writeFile(target, result.text);
            return true;
        } finally {
            this._linterTimestampWriting.delete(target);
        }
    }

    getLinterTimestampSaveTimerCount(): number {
        return this._linterSaveTimers.size;
    }

    clearLinterTimestampTimers(path?: string): void {
        if (path) {
            const timer = this._linterSaveTimers.get(path);
            if (timer) window.clearTimeout(timer);
            this._linterSaveTimers.delete(path);
            return;
        }
        for (const timer of this._linterSaveTimers.values()) window.clearTimeout(timer);
        this._linterSaveTimers.clear();
    }

    /** 读取额外拼写纠错词表文件（对话框与测试共用）。 */
    async loadLinterExtraMisspellings(paths: string[]) {
        return loadExtraMisspellings(paths, readTextFile);
    }

    // ==== 每文件折叠状态（fold-anywhere 持久化）====
    private _foldStateCache: Record<string, FoldStateEntry[]> = {};
    private _foldStateLoaded = false;
    private _foldStateLoading: Promise<void> | null = null;
    private _foldStateSaveTimer?: number;

    async ensureFoldStateLoaded(): Promise<void> {
        if (this._foldStateLoaded) return;
        if (!this._foldStateLoading) {
            this._foldStateLoading = (async () => {
                try {
                    const raw = await this.loadData("fold-anywhere.json");
                    const files = raw && typeof raw === "object" && (raw as any).files && typeof (raw as any).files === "object"
                        ? (raw as any).files as Record<string, unknown>
                        : {};
                    const next: Record<string, FoldStateEntry[]> = {};
                    for (const [p, entries] of Object.entries(files)) {
                        if (!Array.isArray(entries)) continue;
                        next[p] = normalizeFoldEntries(entries) || [];
                    }
                    this._foldStateCache = next;
                } catch {
                    this._foldStateCache = {};
                } finally {
                    this._foldStateLoaded = true;
                    this._foldStateLoading = null;
                }
            })();
        }
        return this._foldStateLoading;
    }

    /** 读取某文件保存的折叠状态；返回 null 表示尚无记录（由编辑器走自动折叠）。 */
    async getFoldStateForPath(path: string): Promise<FoldStateEntry[] | null> {
        await this.ensureFoldStateLoaded();
        const entries = this._foldStateCache[path];
        return entries ? entries.map(x => ({...x})) : null;
    }

    getFoldStateSync(path: string): FoldStateEntry[] | null {
        if (!this._foldStateLoaded) return null;
        const entries = this._foldStateCache[path];
        return entries ? entries.map(x => ({...x})) : null;
    }

    /** 更新某文件折叠状态并防抖落盘；空数组表示已明确展开全部折叠（同时不再自动折叠标记）。 */
    setFoldStateForPath(path: string, entries: FoldStateEntry[] | null | undefined): void {
        if (!path) return;
        const normalized = normalizeFoldEntries(entries) || [];
        const prev = this._foldStateCache[path] || [];
        if (JSON.stringify(prev) === JSON.stringify(normalized)) return;
        this._foldStateCache[path] = normalized;
        this.scheduleFoldStateSave();
    }

    private scheduleFoldStateSave(): void {
        if (this._foldStateSaveTimer) window.clearTimeout(this._foldStateSaveTimer);
        this._foldStateSaveTimer = window.setTimeout(() => {
            this._foldStateSaveTimer = undefined;
            void this.flushFoldState();
        }, 250);
    }

    async flushFoldState(): Promise<void> {
        if (this._foldStateSaveTimer) {
            window.clearTimeout(this._foldStateSaveTimer);
            this._foldStateSaveTimer = undefined;
        }
        if (!this._foldStateLoaded) return; // 尚未读出旧数据前不覆盖磁盘
        try {
            await this.saveData("fold-anywhere.json", {version: 1, files: this._foldStateCache});
        } catch { /* 忽略磁盘写入失败，不影响编辑 */ }
    }

    openLinter(): void {
        openLinterDialog(this as any);
    }

    // 脚本/测试用：直接调用粘贴清理规则（编辑器粘贴事件使用同一入口）
    applyLinterPasteRules(text: string, cfg?: Partial<LinterConfig> | null, context?: LinterPasteContext): string {
        return applyPasteRules(text, cfg ?? this.getLinterConfigSync(), context);
    }

    // 脚本/测试用:直接调用规则化格式化与规则清单
    lintMarkdownText(text: string, cfg?: Partial<LinterConfig> | null, fileName?: string, opts?: {now?: Date | string | number; fileCreatedTime?: Date | string | number; fileModifiedTime?: Date | string | number}) {
        const toDate = (v: any): Date | undefined => {
            if (v instanceof Date) return v;
            if (typeof v === "string" || typeof v === "number") {
                const d = new Date(v);
                if (!Number.isNaN(d.getTime())) return d;
            }
            return undefined;
        };
        return lintMarkdown(text, cfg ?? defaultLinterConfig(), {
            fileName,
            now: toDate(opts?.now),
            fileCreatedTime: toDate(opts?.fileCreatedTime),
            fileModifiedTime: toDate(opts?.fileModifiedTime),
        });
    }

    getLinterRules(): LinterRuleDef[] {
        return LINTER_RULES.map(rule => ({...rule}));
    }

    // 脚本/测试用:直接调用清洗管道
    cleanMarkdownText(text: string, ops: DocCleanOp[]): string {
        return cleanMarkdownTextData(text, new Set(ops));
    }

    // 设置/命令用:导入附件并生成元数据笔记
    openAttachmentImport(): void {
        openAttachmentImportDialog(this);
    }

    // 设置/命令用:附件管理统一入口(目录/统计/未引用/重复/导入)
    openAttachmentManager(): any {
        return openAttachmentManagerDialog(this);
    }

    // 脚本/测试用:custom-attachment-location 命令套件
    collectAttachmentsInActiveFile(opts?: {dryRun?: boolean}) {
        return collectAttachmentsInActiveFile(this as any, opts);
    }

    collectAttachmentsInCurrentFolder(opts?: {dryRun?: boolean; folder?: string}) {
        return collectAttachmentsInCurrentFolder(this as any, opts);
    }

    collectAttachmentsInVault(opts?: {dryRun?: boolean}) {
        return collectAttachmentsInVault(this as any, opts);
    }

    deleteUnusedAttachmentsInFile(opts?: {ask?: boolean; dryRun?: boolean}) {
        return deleteUnusedAttachmentsInFile(this as any, opts);
    }

    deleteUnusedAttachmentsInVault(opts?: {ask?: boolean; dryRun?: boolean}) {
        return deleteUnusedAttachmentsInVault(this as any, opts);
    }

    convertActiveLinksToRelative() {
        return convertActiveLinksToRelative(this as any);
    }

    goToAttachmentFolder(opts?: {notePath?: string}) {
        return goToAttachmentFolder(this as any, opts);
    }

    goToOwningNote(attachmentPath?: string, opts?: {pick?: number}) {
        return goToOwningNote(this as any, attachmentPath, opts);
    }

    moveAttachmentToProperFolder(attachmentPath?: string, opts?: {ask?: boolean}) {
        return moveAttachmentToProperFolder(this as any, attachmentPath, opts);
    }

    rememberCurrentNameAsOriginal(attachmentPath?: string) {
        return rememberCurrentNameAsOriginal(this as any, attachmentPath);
    }

    pruneOriginalAttachmentNamesCommand(opts?: {mode?: "prune" | "forget"; ask?: boolean}) {
        return pruneOriginalAttachmentNames(opts);
    }

    showOriginalAttachmentNames() {
        showOriginalAttachmentNames(this as any);
    }

    // 脚本/测试用:附件路径模板/文件夹规则配置
    getAttachmentLocationSettings(): ReturnType<typeof getAttachmentLocationSettings> {
        return getAttachmentLocationSettings();
    }

    setAttachmentLocationSettings(patch: Parameters<typeof saveAttachmentLocationSettings>[1]): ReturnType<typeof saveAttachmentLocationSettings> {
        return saveAttachmentLocationSettings(this as any, patch);
    }

    // 脚本/测试用:预览某笔记路径 + 附件名在路径规则下的目标目录
    previewAttachmentLocation(notePath: string, fileName: string, extra: Record<string, any> = {}) {
        const settings = getAttachmentLocationSettings();
        const ctx = {notePath, fileName, ...extra};
        const normal = resolveAttachmentFolder(ctx, {settings, collected: false});
        const collected = resolveAttachmentFolder(ctx, {settings, collected: true});
        const renderedName = settings.collectedNameTemplate ? renderAttachmentTemplate(settings.collectedNameTemplate, ctx) : fileName;
        return {normal, collected, renderedName};
    }

    // 脚本/测试用:按路径规则整理指定 Markdown 文件的附件(dryRun 只预览不落盘)
    organizeMarkdownAttachments(path: string, opts?: {dryRun?: boolean; collected?: boolean}): ReturnType<typeof organizeMarkdownAttachments> {
        return organizeMarkdownAttachments(path, opts);
    }

    // 脚本/测试用:整理当前打开的 Markdown 页签附件
    organizeActiveMarkdownAttachments(opts?: {dryRun?: boolean; collected?: boolean}) {
        return organizeActiveMarkdown(this as any, opts);
    }

    // 命令用:整理当前 Markdown 附件(先预览并确认,再移动文件与重写链接)
    async runOrganizeActiveMarkdown(): Promise<void> {
        const dry = await organizeActiveMarkdown(this as any, {dryRun: true});
        if (!dry.result) {
            showMessage(dry.message, 4000, "info");
            return;
        }
        if (!dry.result.moved && !dry.result.changed) {
            showMessage(dry.message, 3500, "info");
            return;
        }
        const lines = dry.result.items.filter(i => i.from && i.to).slice(0, 8).map(i => `${basename(i.from)} → ${i.to}`);
        if (dry.result.unresolved) lines.push(`另有 ${dry.result.unresolved} 个引用未能解析为本地附件`);
        confirm("整理当前 Markdown 附件", `按当前路径规则：${dry.message}。\n\n${lines.join("\n")}\n\n将移动文件并重写当前文档内的链接，继续？`, async () => {
            const done = await organizeActiveMarkdown(this as any, {dryRun: false});
            showMessage(done.ok ? `已整理当前 Markdown 附件：${done.message}` : `整理未完全成功：${done.message}`, 5000, done.ok ? "info" : "error");
        });
    }

    // 设置/命令用:按 frontmatter 属性浏览 Markdown
    openPropertyBrowser(): void {
        openPropertyBrowserDialog(this);
    }

    propertyBrowserPrefsForTest(): any {
        return getPropertyBrowserPrefs();
    }

    openDashboardCardFloatingForTest(cardKey: string): any {
        return openDashboardCardFloating(this, cardKey);
    }

    /** 测试钩子：验证 Node 传输层显式代理（非流式 + 流式）。 */
    async testHttpProxyForTest(
        url: string,
        opts: {proxyUrl?: string; proxyBypass?: string; proxyCaPath?: string; proxyClientCertPath?: string; proxyClientKeyPath?: string} = {},
    ): Promise<{status: number; text: string; streamStatus: number; streamText: string; streamChunkBytes: number}> {
        const resp = await httpRequest(url, {method: "GET", ...opts});
        let streamChunkBytes = 0;
        const streamResp = await httpStreamRequest(url, {method: "GET", ...opts}, chunk => {
            streamChunkBytes += chunk.length;
        });
        return {
            status: resp.status,
            text: new TextDecoder().decode(resp.bytes),
            streamStatus: streamResp.status,
            streamText: new TextDecoder().decode(streamResp.bytes),
            streamChunkBytes,
        };
    }

    setPropertyBrowserPrefsForTest(patch: any): any {
        return savePropertyBrowserPrefs(patch);
    }

    resetPropertyBrowserPrefsForTest(): void {
        resetPropertyBrowserPrefs();
    }

    normalizePropertyBrowserPrefsForTest(raw: any): any {
        return normalizePropertyBrowserPrefs(raw);
    }

    propertyBrowserRelativeTimeForTest(ms: number, now?: number): string {
        return formatPBRTime(ms, now);
    }

    // 设置/命令用:属性查询(Dataview 简化版)
    openPropertyQuery(): void {
        openPropertyQueryDialog(this);
    }

    openLmathSettings(): void {
        openLmathSettingsDialog(this);
    }

    openDataviewSettings(): void {
        openDataviewSettingsDialog(this);
    }

    // 脚本/测试用:直接运行一行属性查询
    async runPropertyQuery(query: string) {
        return runPropertyQueryData(query, await scanPropertyNotesCached());
    }

    // 测试/诊断用：按当前缓存图生成属性关系树诊断 JSON（匿名化遵循配置）
    getAbstractFolderDiagnosticsForTest(): Record<string, unknown> {
        const graph = (this as any).__syfeAfGraph;
        return buildVirtualFolderDiagnostics(this, graph || null, readVirtualFolderSettings(this));
    }

    // 测试用：恢复属性关系树默认配置
    resetAbstractFolderSettingsForTest(): Promise<any> {
        return resetVirtualFolderSettings(this);
    }

    // 命令/测试用:打开本地音乐库(扫描音频 + 常驻浮动播放器)
    openMusicPlayer(): void {
        openMusicPlayerDialog(this);
    }

    // 命令/测试用:打开查词或生词本
    openDictionary(word?: string): void {
        openDictDialog(word, "", this);
    }

    openWordbook(): void {
        openWordbookDialog(this);
    }

    openLocalDictionaryManager(): void {
        openLocalDictionaryManagerDialog();
    }

    // ===== 词典/生词本脚本与测试接口（0.6.257 本地词典、多源解析、分类闪卡） =====
    getDictionarySettingsForTest() {
        return getDictionarySettings();
    }

    setDictionarySettingsForTest(patch: Partial<DictionarySettings>) {
        return updateDictionarySettings(patch);
    }

    flushLocalDictionaryForTest(): Promise<void> {
        return flushLocalDictionary();
    }

    reloadLocalDictionaryForTest(): Promise<void> {
        return reloadLocalDictionary();
    }

    listLocalDictionariesForTest() {
        return listLocalDictionaries();
    }

    importLocalDictionaryForTest(name: string, text: string, format?: LocalDictionaryFormat) {
        return importLocalDictionaryFromText(name, text, format);
    }

    removeLocalDictionaryForTest(id: string): boolean {
        return removeLocalDictionary(id);
    }

    clearLocalDictionariesForTest(): void {
        clearLocalDictionaries();
    }

    resetDictionaryStoreForTest(): void {
        resetDictionaryStoreForTest();
    }

    clearDictionaryLookupCountsForTest(): void {
        clearDictionaryLookupCounts();
    }

    lookupLocalDictionaryForTest(word: string) {
        return lookupLocalDictionary(word);
    }

    lookupDictionaryForTest(word: string, context?: string) {
        return lookupDictionaryData(word, context);
    }

    parseLocalDictionaryForTest(text: string, format?: LocalDictionaryFormat, name?: string) {
        return parseLocalDictionaryText(text, format, name || "dictionary.txt");
    }

    parseYoudaoDictionaryForTest(raw: any, word = "") {
        return parseYoudaoPayload(word, raw);
    }

    parseFreeDictionaryForTest(raw: any, word = "") {
        return parseFreeDictionaryPayload(word, raw);
    }

    mergeDictionaryResultsForTest(primary: any, extra: any) {
        return mergeDictionaryResults(primary, extra);
    }

    clearDictionaryCacheForTest(): void {
        clearDictionaryCache();
    }

    getDictionaryLookupCountForTest(word: string): number {
        return getDictionaryLookupCount(word);
    }

    getWordbookEntriesForTest() {
        return getWordbookEntries();
    }

    findWordbookEntryForTest(word: string) {
        return findWordbookEntry(word);
    }

    addWordbookEntryForTest(input: any) {
        return addWordbookEntry(input);
    }

    updateWordbookEntryForTest(word: string, patch: any) {
        return updateWordbookEntry(word, patch);
    }

    removeWordbookEntryForTest(word: string): boolean {
        return removeWordbookEntry(word);
    }

    reviewWordbookEntryForTest(word: string, quality: number) {
        return reviewWordbookEntry(word, quality);
    }

    wordbookCategoriesForTest() {
        return wordbookCategories();
    }

    wordbookReviewQueueForTest(mode: WordbookReviewMode, opts: any = {}) {
        return wordbookReviewQueue(mode, opts);
    }

    wordbookPosTagsForTest(definition: string) {
        return wordbookPosTags(definition);
    }

    flushWordbookForTest(): Promise<void> {
        return flushWordbook();
    }

    exportWordbookMarkdownForTest(): string {
        return exportWordbookMarkdown();
    }

    // ===== QuickAdd 命令面板入口与 PDF 大纲格式化脚本/测试接口 =====
    getQuickAddPrefsForTest() {
        return loadQuickAddPrefs(this);
    }

    runQuickAddSavedChoiceForTest(): Promise<void> {
        return runQuickAddSavedChoice(this);
    }

    runQuickAddFromTemplateFolderForTest(): Promise<void> {
        return runQuickAddFromTemplateFolder(this);
    }

    tableRowsToDelimitedForTest(rows: string[][], format: "csv" | "tsv" = "csv", includeHeaders = true): string {
        return tableRowsToDelimited(rows, format, includeHeaders);
    }

    isTableFormatPadEnabledForTest(): boolean {
        return isTableFormatPadEnabled();
    }

    setTableFormatPadEnabledForTest(enabled: boolean): void {
        setTableFormatPadEnabled(enabled === true);
    }

    openTableExportDialogForTest(rows?: string[][]): void {
        openTableExportDialog({
            rows: rows || [["名称", "数量"], ["苹果", "2"], ["带,逗号", "a\"b"]],
        });
    }

    formatActiveTableForTest(): boolean {
        const view = getActiveCm6View();
        return view ? tableFormatCommand(view) : false;
    }

    formatAllTablesForTest(): boolean {
        const view = getActiveCm6View();
        return view ? tableFormatAllCommand(view) : false;
    }

    exportActiveTableCsvForTest(): void {
        exportTableCsvCommand();
    }

    activeDocTextForTest(): string {
        return getActiveCm6View()?.state?.doc?.toString?.() || "";
    }

    openQuickAddDialogForTest(opts?: any): void {
        openQuickAddDialog(this, opts);
    }

    async saveQuickAddPrefsForTest(raw: any) {
        await this.saveData("quickadd.json", JSON.stringify(raw ?? {}));
        return loadQuickAddPrefs(this);
    }

    async quickAddExpandVarsForTest(text: string, overrides: Record<string, any> = {}) {
        const prefs = await loadQuickAddPrefs(this);
        return expandQuickAddVarsAsync(text, {
            plugin: this,
            title: "测试标题",
            globalVariables: prefs.globalVariables,
            dateAliases: prefs.dateAliases,
            templateFolder: prefs.templateFolder,
            macros: prefs.macros,
            ...overrides,
        } as any);
    }

    async quickAddResolveDateForTest(raw: string) {
        const prefs = await loadQuickAddPrefs(this);
        const d = parseQuickAddDefaultDate(raw, new Date(), prefs.dateAliases);
        if (!d) return null;
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }

    async quickAddRunStepForTest(step: any) {
        const prefs = await loadQuickAddPrefs(this);
        return runQuickAddStep(this, step, prefs);
    }

    async quickAddCollectOnePageFieldsForTest(texts: string | string[], overrides: Record<string, any> = {}) {
        const prefs = await loadQuickAddPrefs(this);
        return collectQuickAddOnePageFields(prefs, {
            texts: Array.isArray(texts) ? texts : [texts],
            inheritedEnabled: false,
            title: "测试标题",
            ...overrides,
        });
    }

    nestedYamlParseForTest(raw: string) {
        return parseYamlSubset(raw);
    }

    nestedYamlStringifyForTest(root: Record<string, any>) {
        return stringifyYamlSubset(root);
    }

    async quickAddExportPackageForTest() {
        const prefs = await loadQuickAddPrefs(this);
        const out = await exportQuickAddPackageToFile(prefs, String((this as any).manifest?.version || ""));
        return {path: out.path, pkg: out.pkg, jsonLength: out.json.length};
    }

    async quickAddImportPackageForTest(raw: any) {
        const prefs = await loadQuickAddPrefs(this);
        const merged = mergeQuickAddPackage(prefs, typeof raw === "string" ? raw : JSON.stringify(raw));
        await this.saveData("quickadd.json", JSON.stringify(merged.prefs));
        return {
            macrosAdded: merged.macrosAdded,
            macrosUpdated: merged.macrosUpdated,
            multisAdded: merged.multisAdded,
            multisUpdated: merged.multisUpdated,
            globalVariables: merged.globalVariables,
            dateAliases: merged.dateAliases,
            macrosTotal: (merged.prefs.macros || []).length,
            multisTotal: (merged.prefs.multiChoices || []).length,
        };
    }

    applyTemplateToActiveFileForTest(templatePath: string): Promise<boolean> {
        return applyTemplateToActiveFile(this, templatePath);
    }

    formatPdfOutlineForTest(entries: any[], mode: PdfOutlineCopyMode, pdfPath: string): string {
        return formatPdfOutlineMarkdown(entries, mode, pdfPath);
    }

    buildPdfSelectionCitationForTest(pdfPath: string, opts: any): string {
        return buildPdfSelectionCitation(pdfPath, opts || {});
    }

    getPdfDisplayTextFormatsForTest(): Array<{id: string; label: string; description: string}> {
        return PDF_DISPLAY_TEXT_FORMATS.map(item => ({...item}));
    }

    setPdfDisplayTextFormatForTest(format: string): string {
        return savePdfDisplayTextFormat(normalizePdfDisplayTextFormat(format));
    }

    // 命令/测试用:欧路词典生词本同步
    openEudicSync(): void {
        void openEudicSyncDialog(this);
    }

    // 命令/测试用:图片文字识别(本地 RapidOCR + PP-OCRv6)
    openOcr(): void {
        void openOcrDialog(this);
    }

    // 命令/测试用:文本提取与缓存设置
    openTextExtractorSettings(): void {
        void openTextExtractorSettingsDialog(this as any);
    }

    // 命令/测试用:回收站
    openTrash(): void {
        openTrashDialog(this as any);
    }

    // 脚本/测试用:把指定路径移入插件回收站(与文件树删除共用同一实现)
    movePathToTrash(path: string, isDir = false) {
        return deleteToTrash(path, isDir);
    }

    // 命令/测试用:后台服务面板
    openDaemon(): void {
        openDaemonDialog();
    }

    // 脚本/测试用:后台服务状态(未运行返回 null)
    daemonStatus() {
        return daemonStatus();
    }

    // 脚本/测试用:确保后台服务在跑(不在则拉起)
    ensureDaemon() {
        return ensureDaemon(loadDaemonPrefs());
    }

    // 脚本/测试用:属性索引(优先走后台服务)
    scanProperties() {
        return scanPropertyNotesCached();
    }

    // 脚本/测试用:后台扫描根(不可用时返回 null)
    daemonScanRoots() {
        return daemonScanRoots();
    }

    // 脚本/测试用:新建合并挂载(源为已挂载文件夹路径,至少两个)
    addMergeMount(name: string, sources: string[], parentUid?: string | null) {
        return addMergeMount(this, {name, sources}, parentUid ?? null);
    }

    // 脚本/测试用:读合并挂载目录(验证多源并集)
    mergeReadDir(path: string) {
        return readDir(path);
    }

    // 脚本/测试用:读合并挂载里的文件(验证按源顺序落到真实文件)
    mergeReadText(path: string) {
        return readTextFile(path);
    }

    // 脚本/测试用:写合并挂载里的文件(已有→写回所在源;新文件→第一个源)
    mergeWriteText(path: string, content: string) {
        return writeFile(path, content);
    }

    // 脚本/测试用:取消挂载(清理测试用合并挂载)
    removeMountTest(uid: string) {
        return removeMountItem(this, uid);
    }

    // 脚本/测试用:后台服务发现信息(pid/端口/版本)
    daemonInfo() {
        return readDaemonInfo();
    }

    // 脚本/测试用:直接识别一张图
    runOcr(imagePath: string, model: "small" | "medium" = "small") {
        return runOcrFile(imagePath, {model});
    }

    // 命令/测试用:打开顶栏插件图标整理
    organizeTopbarIcons(): void {
        openTopbarOrganizerDialog(this as any);
    }

    // 脚本/测试用:只扫描音频库,不播放
    scanAudioTracks() {
        return scanAudioTracksData();
    }

    // 脚本/测试用:直接取重复附件扫描结果
    scanDuplicateAttachments(): ReturnType<typeof scanDuplicateAttachmentsData> {
        return scanDuplicateAttachmentsData();
    }

    // 命令/测试用:对指定 Markdown 打开「重命名并更新引用」面板
    openSafeRename(path: string): void {
        openSafeRenameDialog(path);
    }

    // 附件元数据笔记:按侧车设置生成/打开,已存在则直接打开
    createAttachmentNote(path: string): Promise<string | null> {
        return createAttachmentSidecar(this as any, path);
    }

    getAttachmentSidecarSettings(): any {
        return getAttachmentSidecarSettingsData();
    }

    saveAttachmentSidecarSettings(patch: any): Promise<any> {
        return saveAttachmentSidecarSettingsData(this as any, patch);
    }

    getAttachmentSidecarPath(path: string): string {
        return getAttachmentSidecarPathData(path);
    }

    listAttachmentSidecarPaths(): Promise<string[]> {
        return listAttachmentPaths();
    }

    backfillAttachmentNote(): Promise<{created: number; skipped: number; total: number}> {
        return backfillAttachmentSidecarsData(this as any);
    }

    createAttachmentNoteForActive(): Promise<string | null> {
        return createSidecarForActiveAttachment(this as any);
    }

    createAttachmentNotesForUnlinked(): Promise<{created: number; total: number; skipped: number}> {
        return createSidecarsForUnlinkedAttachments(this as any);
    }

    rebuildAttachmentIndexFile(openNote = false): Promise<{notePath: string; jsonPath: string; count: number; basePath?: string | null}> {
        return rebuildAttachmentIndexData(this as any, {openNote});
    }

    ensureAttachmentBaseFile(): Promise<string | null> {
        return ensureAttachmentBaseFileData(this as any);
    }

    syncAttachmentSidecarAutoNowForTest(trigger = "test"): Promise<any> {
        return scanAttachmentSidecarChangesNow({trigger});
    }

    baselineAttachmentSidecarSyncForTest(): Promise<any> {
        return scanAttachmentSidecarChangesNow({baseline: true, trigger: "test"});
    }

    getAttachmentSidecarSyncStatusForTest(): any {
        return getAttachmentSidecarSyncStatus();
    }

    suppressAttachmentSidecarAutoForTest(path: string, ms = 5000): void {
        suppressAttachmentSidecarAuto(path, ms);
    }

    // 供设置测试/脚本用:把一个本地文件上传到当前「附件保存目录」,返回资源路径
    async importFileAsAsset(path: string): Promise<string> {
        const url = await uploadAsset(basename(path), await readBinaryFile(path));
        showMessage(`已上传资源：${url}`, 3500, "info");
        return url;
    }

    // 设置/命令用:打开空文件夹清理面板
    openEmptyDirs(): void {
        openEmptyDirsDialog(this as any);
    }

    // 供脚本/调试直接取扫描结果
    getEmptyDirs(): Promise<{ items: any[]; truncated: boolean }> {
        return findEmptyDirs();
    }

    // 参考 advanced-rename-and-delete-handler 的 delete-empty-folders 命令：直接清扫全库空文件夹（不打开面板，最深层优先语义由 findEmptyDirs 的父级汇总等价实现）；仍走统一回收站，并遵守重命名/删除处理器范围过滤
    async deleteEmptyFoldersNow(): Promise<{deleted: number; failed: number; total: number; truncated: boolean}> {
        const result = await findEmptyDirs();
        const targets = result.items.filter(item => !isRenameDeletePathIgnored(item.path));
        let deleted = 0;
        let failed = 0;
        for (const item of targets) {
            try {
                await deleteToTrash(item.path, true);
                deleted++;
            } catch {
                failed++;
            }
        }
        if (deleted > 0) this.refreshFileTrees();
        const base = targets.length === 0
            ? "没有可清理的空文件夹"
            : failed > 0
                ? `已移除 ${deleted} 个空文件夹，${failed} 个失败`
                : `已移除 ${deleted} 个空文件夹`;
        showMessage(result.truncated ? `${base}（扫描达到上限，结果可能不完整）` : base, 3000, failed > 0 ? "error" : "info");
        return {deleted, failed, total: targets.length, truncated: result.truncated};
    }

    // 设置/命令用:打开库巡检
    openVaultLint(): void {
        openVaultLintDialog(this as any);
    }

    // 设置/命令用:打开待处理中心
    openTriage(): void {
        openTriageDialog(this as any);
    }

    // 文件树/脚本用:打开某个 Markdown 的链接格式转换
    convertMarkdownLinks(path: string): void {
        openLinkConvertDialog(path);
    }

    // 文件树/脚本用:用 Draw.io 打开 .drawio/.dio
    openDrawio(path: string): void {
        openDrawioDialog(path);
    }

    // 文件树/脚本用:离线交互预览 Draw.io（支持 #Page-Name 锚点）
    openDrawioPreview(path: string, pageAnchor?: string): void {
        openDrawioFilePreview(path, pageAnchor);
    }

    // 脚本/命令用:导出 .drawio 为 SVG/PNG，返回生成的文件路径
    exportDrawioSvg(path: string, pageIndex?: number): Promise<string[]> {
        return exportDrawioSvg(path, pageIndex);
    }

    exportDrawioPng(path: string, pageIndex?: number): Promise<string[]> {
        return exportDrawioPng(path, pageIndex);
    }

    // 命令用:新建 Draw.io 图表并打开在线编辑器（未指定名称时按设置的位置/格式创建）
    async createDrawioDiagram(rawName?: string): Promise<string | null> {
        const prompted = rawName === undefined;
        let raw = rawName;
        if (prompted) {
            const formatLabel = this.config?.drawioNewFormat === "svg"
                ? ".drawio.svg"
                : this.config?.drawioNewFormat === "png" ? ".drawio.png" : ".drawio";
            raw = await promptDialog(`新建 Draw.io 图表（文件名，${formatLabel}）`, "diagram") ?? undefined;
        }
        if (raw === undefined || raw === null) return null;
        let name = String(raw || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
        if (!name) name = "diagram";
        const format = prompted ? (this.config?.drawioNewFormat || "drawio") : "drawio";
        const ext = drawioExtensionForFormat(format);
        if (prompted) name = ensureDrawioFileName(name, format);
        else if (!/\.(drawio|dio)$/i.test(name)) name += ext;
        const folder = prompted
            ? resolveNewDrawioFolder(this.config?.drawioNewLocation || "root", this.config?.drawioFixedFolder || "", "", "/data")
            : "/data";
        const path = `${folder.replace(/\/+$/, "")}/${name}`;
        const dir = path.slice(0, path.lastIndexOf("/"));
        if (dir) {
            try {
                await mkdir(dir);
            } catch {
                // 目录已存在
            }
        }
        if (prompted && format === "svg") {
            await writeFile(path, await buildDrawioSvgFile(EMPTY_DRAWIO_XML));
        } else if (prompted && format === "png") {
            await writeBinaryFile(path, await buildDrawioPngFile(EMPTY_DRAWIO_XML));
        } else {
            await writeFile(path, EMPTY_DRAWIO_XML);
        }
        try {
            window.dispatchEvent(new CustomEvent("syfe-files-changed"));
        } catch {
            // ignore
        }
        openDrawioDialog(path);
        return path;
    }

    // 命令/测试用:新建并插入 Draw.io 图表（按设置的目录/格式）
    drawioCreateAndInsert(opts?: {name?: string; notePath?: string; cursorLine?: number; location?: "root" | "current" | "fixed"; format?: "drawio" | "svg" | "png"; fixedFolder?: string; openEditor?: boolean}) {
        return createAndInsertDrawioDiagram(this as any, opts || {});
    }

    // 命令/测试用:提取 ```drawio 代码块为文件并替换为嵌入
    drawioExtractCodeBlock(opts?: {notePath?: string; cursorLine?: number}) {
        return extractDrawioBlockToFile(this as any, opts || {});
    }

    // 命令/测试用:把当前行的 Draw.io 嵌入转成 ```drawio 代码块
    drawioConvertEmbedToCodeBlock(opts?: {notePath?: string; cursorLine?: number}) {
        return convertDrawioEmbedToCodeBlock(this as any, opts || {});
    }

    // 命令用:编辑当前双格式图片里的 Draw.io 图表
    drawioEditCurrentImage(): boolean {
        return editDrawioInCurrentImage(this as any);
    }

    // 测试/诊断用:原始附件名注册表
    getAttachmentOriginalNameForTest(path: string): string {
        return lookupOriginalAttachmentName(path);
    }

    recordAttachmentOriginalNameForTest(path: string, originalFileName: string): void {
        recordAttachmentOriginalName(path, originalFileName);
    }

    rememberAttachmentOriginalNameForTest(path: string, originalFileName: string): void {
        rememberAttachmentOriginalName(path, originalFileName);
    }

    forgetAttachmentOriginalNameForTest(path: string): void {
        forgetAttachmentOriginalName(path);
    }

    getAttachmentOriginalNameRecordsForTest(): {path: string; originalFileName: string}[] {
        return getAttachmentOriginalNameRecords();
    }

    pruneAttachmentOriginalNamesForTest(existingPaths?: string[]): {removed: string[]; remaining: number} {
        return pruneAttachmentOriginalNames(existingPaths);
    }

    flushAttachmentOriginalNamesForTest(): Promise<void> {
        return flushAttachmentOriginalNames();
    }

    reloadAttachmentOriginalNamesForTest(): Promise<void> {
        return waitAttachmentOriginalNamesLoaded().then(() => reloadAttachmentOriginalNamesForTest(this as any));
    }

    clearAttachmentOriginalNamesForTest(): Promise<void> {
        return clearAttachmentOriginalNames();
    }

    // 命令/脚本用:打开内置网页浏览器,可带起始网址
    openWebBrowser(url = ""): void {
        openWebBrowserDialog(this as any, url);
    }

    // 命令/脚本用:打开媒体录制(麦克风/摄像头/屏幕)
    openMediaRecorder(): void {
        openMediaRecorderDialog(this);
    }

    // 命令/脚本用:快速口述到当前笔记(不保存音频)
    openQuickNote(): void {
        openQuickNoteDialog(this);
    }

    // 命令/脚本用:转写当前音频页签(未指定路径时取当前可见音频页签)
    openAudioTranscribe(path?: string): string {
        const target = path || getActiveMediaPath(this as any, true);
        if (!target) {
            showMessage("请先打开一个音频页签，或从媒体页签工具栏点击「转写」", 3200, "info");
            return "";
        }
        openAudioTranscribeDialog(this, target);
        return target;
    }

    // 命令/脚本用:打开当前音频页签的音频工具(转 WAV/切分/清理)
    openAudioTools(path?: string): string {
        const target = path || getActiveMediaPath(this as any, true);
        if (!target) {
            showMessage("请先打开一个音频页签，或从媒体页签工具栏点击「音频工具」", 3200, "info");
            return "";
        }
        openAudioToolsDialog(this, target);
        return target;
    }

    // 命令/脚本用:打开当前音频页签的音频文件信息
    openAudioFileInfo(path?: string): string {
        const target = path || getActiveMediaPath(this as any, true);
        if (!target) {
            showMessage("请先打开一个音频页签，或从文件树选择音频文件", 3000, "info");
            return "";
        }
        openAudioFileInfoDialog(this, target);
        return target;
    }

    // 命令/脚本用:打开音频系统诊断报告
    openAudioDiagnostics() {
        return openAudioDiagnosticsDialog(this);
    }

    // 命令/设置/脚本用:打开更新说明(scope=update 只看上次版本之后的更新)
    openReleaseNotes(scope: "all" | "update" = "all") {
        const current = currentPluginVersion(this);
        const notes: ReleaseNote[] = scope === "update"
            ? collectReleaseNotesSince(this.config?.lastAnnouncedVersion, current, RELEASE_NOTES)
            : collectAllReleaseNotes(RELEASE_NOTES);
        return openReleaseNotesDialog(this, notes, {updateOnly: scope === "update"});
    }

    // 升级后按设置自动弹出更新说明；首次记录当前版本不弹窗，关闭开关时只记录版本
    private async maybeShowReleaseNotesOnUpdate(): Promise<void> {
        try {
            const current = currentPluginVersion(this);
            if (!current) return;
            const previous = String(this.config?.lastAnnouncedVersion || "").trim();
            if (!previous) {
                this.config.lastAnnouncedVersion = current;
                await saveConfig(this, this.config);
                return;
            }
            if (!shouldAnnounceReleaseNotes(previous, current)) return;
            const show = this.config?.showReleaseNotesOnUpdate !== false;
            const notes = show ? collectReleaseNotesSince(previous, current, RELEASE_NOTES) : [];
            this.config.lastAnnouncedVersion = current;
            await saveConfig(this, this.config);
            if (show && notes.length) openReleaseNotesDialog(this, notes, {updateOnly: true});
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 检查更新说明失败:", e);
        }
    }

    // 命令/右键菜单用:把当前笔记选中的文字拆分为另一位说话人
    async openTranscriptLineSplit(selection?: {from?: number; to?: number; start?: number; end?: number}) {
        return openTranscriptNoteSplitDialog(this as any, selection);
    }

    // 命令/右键菜单用:合并当前笔记选中的连续转写行
    async openTranscriptMergeLines(selection?: {from?: number; to?: number; start?: number; end?: number}) {
        return openTranscriptNoteMergeDialog(this as any, selection);
    }

    // 命令/脚本用:打开录音面板（只读展示当前笔记/音频引用录音的侧车摘要与参与者）
    openAudioRecordingPanel(path?: string): string {
        openAudioRecordingPanelDialog(this as any, path);
        return path || "";
    }

    // 命令/脚本用:重试录音 sidecar 记录的失败片段，拼回同名 JSON 转写并更新 sidecar
    async retryFailedAudioParts(path?: string) {
        const target = path || getActiveMediaPath(this as any, true);
        if (!target) {
            showMessage("请先打开一个音频页签，或从录音面板点击「重试失败片段」", 3200, "info");
            return null;
        }
        const outcome = await runRetryFailedAudioParts(this as any, target);
        showMessage(formatRetryFailedPartsMessage(outcome), outcome.blocked ? 4200 : 3200, outcome.blocked ? "error" : "info");
        return outcome;
    }

    getAudioTranscriptionQueue(): AudioTranscriptionQueue {
        if (!this.audioTranscriptionQueue) {
            this.audioTranscriptionQueue = new AudioTranscriptionQueue(this as any);
        }
        return this.audioTranscriptionQueue;
    }

    getAudioTranscriptionQueueRunner(): AudioTranscriptionQueueRunner {
        if (!this.audioTranscriptionQueueRunner) {
            this.audioTranscriptionQueueRunner = new AudioTranscriptionQueueRunner(
                this as any,
                this.getAudioTranscriptionQueue(),
            );
        }
        return this.audioTranscriptionQueueRunner;
    }

    // 命令/脚本用:打开转写队列弹窗
    openAudioTranscribeQueue(): void {
        openAudioTranscribeQueueDialog(this as any);
    }

    // 命令/菜单用:打开实时转写弹窗(本地 whisper.cpp / whisper-server)
    openLiveTranscribe(): Dialog {
        return openLiveTranscribeDialog(this as any);
    }

    // 测试/脚本用:本地 whisper.cpp 引擎与实时转写纯函数测试钩子
    liveTranscribeHelpersForTest() {
        return {
            buildLocalWhisperArgs,
            mapWhisperCppJson,
            normalizeLocalWhisperTimeoutMinutes,
            parseLocalWhisperExtraArgs,
            defaultTimeout: DEFAULT_LOCAL_WHISPER_TIMEOUT_MINUTES,
            maxBufferBytes: LOCAL_WHISPER_MAX_BUFFER_BYTES,
            resolveWhisperServerPath,
            buildLiveMultipartBody,
            isLikelyHallucination,
            formatLiveLine,
            formatMarkerTag,
            longestCommonPrefix,
            createSegmenter: () => new PauseSegmenter(),
        };
    }

    // 命令/脚本用:等价 audio-recorder CLI（info/convert/split/cleanup/transcribe/speakers/help）
    async runAudioCliCommand(input: string | Record<string, unknown>): Promise<AudioCliResult> {
        let parsed: ReturnType<typeof parseAudioCliArgs>;
        try {
            parsed = parseAudioCliArgs(input as any);
        } catch (error: any) {
            return {ok: false, command: "help", output: error?.message || String(error)};
        }
        const command = parsed.command;
        const args = parsed.args;
        if (command === "help" || audioCliBool(args.help, false)) {
            return {ok: true, command: "help", output: audioCliHelp()};
        }
        if (!["info", "convert", "split", "cleanup", "transcribe", "speakers"].includes(command)) {
            return {ok: false, command, output: `未知命令：${command}。支持的音频 CLI 命令：info、convert、split、cleanup、transcribe、speakers、help`};
        }
        const strArg = (key: string): string => {
            const value = args[key];
            return typeof value === "string" ? value.trim() : "";
        };
        const path = strArg("path") || strArg("audioPath") || strArg("file") || parsed.positionals.find(item => !!item && !item.includes("=")) || "";
        if (!path) {
            return {ok: false, command, output: "缺少音频路径：用法见 runAudioCliCommand(\"help\")"};
        }
        const outDir = strArg("outDir") || strArg("outputDir") || strArg("outdir") || undefined;
        const channelMode = strArg("channel") || strArg("channels") || strArg("channelMode") || undefined;
        const wavFormat = strArg("wavFormat") || strArg("wavformat") || undefined;
        try {
            if (command === "info") {
                const info = await inspectAudioFileImpl(this as any, path);
                return {
                    ok: true,
                    command,
                    output: formatAudioFileInfoImpl(info),
                    data: info,
                };
            }
            if (command === "convert") {
                const format = (strArg("format") || strArg("to") || "wav").toLowerCase();
                if (format === "wav") {
                    const res = await runAudioConvertWav(path, outDir, channelMode || "source", wavFormat || "int16");
                    return {
                        ok: true,
                        command,
                        output: `已转换为 WAV：${res.path}（${res.bytes.length} 字节）`,
                        data: {path: res.path, bytes: res.bytes.length, format: "wav", wavFormat: normalizeWavSampleFormat(wavFormat || "int16")},
                    };
                }
                let bitrate: number | undefined;
                const rawBitrate = args.bitrate;
                if (rawBitrate !== undefined && rawBitrate !== true) {
                    const text = String(rawBitrate).trim().toLowerCase();
                    if (text.endsWith("k")) {
                        const k = Number(text.slice(0, -1));
                        if (Number.isFinite(k)) bitrate = Math.round(k * 1000);
                    } else if (text.endsWith("kbps")) {
                        const k = Number(text.slice(0, -4));
                        if (Number.isFinite(k)) bitrate = Math.round(k * 1000);
                    } else {
                        bitrate = audioCliNumber(rawBitrate, 0) || undefined;
                    }
                }
                const res = await runAudioConvertFormat(path, format, outDir, channelMode ? {channelMode, bitrate} : {bitrate});
                return {
                    ok: true,
                    command,
                    output: `已转换为 ${res.format.toUpperCase()}：${res.path}（${res.bytes.length} 字节）`,
                    data: {path: res.path, bytes: res.bytes.length, format: res.format, mime: res.mime, bitrate: res.bitrate},
                };
            }
            if (command === "split") {
                let paths: string[];
                const cutsRaw = strArg("cuts");
                if (cutsRaw) {
                    const cuts = cutsRaw.split(",").map((text, index) => {
                        const seconds = Number(text.trim());
                        return {startSeconds: seconds, title: `章节 ${index + 1}`};
                    }).filter(cut => Number.isFinite(cut.startSeconds) && cut.startSeconds >= 0);
                    if (!cuts.length) return {ok: false, command, output: "--cuts 需为逗号分隔的秒数，例如 --cuts=0,30,60"};
                    paths = await runAudioSplitFileByCuts(path, cuts, outDir, wavFormat || "int16");
                } else {
                    const minutes = args.minutes !== undefined ? audioCliNumber(args.minutes, 0) : 0;
                    const seconds = args.seconds !== undefined || args.partSeconds !== undefined
                        ? audioCliNumber(args.seconds ?? args.partSeconds, 0)
                        : (minutes > 0 ? minutes * 60 : 0);
                    if (!(seconds > 0)) return {ok: false, command, output: "split 需要 --seconds=60 / --minutes=1 或 --cuts=0,30,60"};
                    paths = await runAudioSplitFile(path, seconds, outDir, wavFormat || "int16");
                }
                return {
                    ok: true,
                    command,
                    output: `已切分为 ${paths.length} 个 WAV：\n${paths.join("\n")}`,
                    data: {paths, count: paths.length, wavFormat: normalizeWavSampleFormat(wavFormat || "int16")},
                };
            }
            if (command === "cleanup") {
                const base = normalizeAudioCleanupConfig((this as any).config || {});
                const readStageValue = (key: string, fallbackEnabled: boolean, fallbackValue: number) => {
                    const raw = args[key];
                    if (raw === undefined) return {enabled: fallbackEnabled, value: fallbackValue};
                    if (raw === true) return {enabled: true, value: fallbackValue};
                    const text = String(raw).trim().toLowerCase();
                    if (text === "on" || text === "true") return {enabled: true, value: fallbackValue};
                    if (text === "off" || text === "false") return {enabled: false, value: fallbackValue};
                    const n = Number(text);
                    if (!Number.isFinite(n)) return {enabled: fallbackEnabled, value: fallbackValue};
                    return {enabled: true, value: n};
                };
                const highPass = readStageValue("highpass", base.highPass.enabled, base.highPass.hz);
                const gate = readStageValue("gate", base.gate.enabled, base.gate.thresholdDb);
                const level = readStageValue("level", base.leveling.enabled, base.leveling.makeupDb);
                const configInput = {
                    highPass: {enabled: highPass.enabled, hz: highPass.value},
                    gate: {enabled: gate.enabled, thresholdDb: gate.value},
                    leveling: {enabled: level.enabled, makeupDb: level.value},
                    channelMode: channelMode || "source",
                };
                const normalized = normalizeAudioCleanupConfig(configInput);
                if (!audioCleanupHasActiveChange(normalized)) {
                    return {ok: false, command, output: "所有清理阶段均已关闭：请打开 highpass / gate / level 之一或选择单声道降混"};
                }
                const deleteSource = audioCliBool(args.del, false) || audioCliBool(args.delete, false)
                    || String(args.source ?? "").trim().toLowerCase() === "delete";
                if (deleteSource) {
                    const res = await runAudioCleanupFlowTask(this as any, path, configInput, {
                        outDir,
                        deleteSource: true,
                        linkNote: true,
                        linkAction: "replace",
                        wavFormat: wavFormat || "int16",
                    });
                    return {
                        ok: true,
                        command,
                        output: `已清理：${res.outputPath}；源文件${res.sourceKept ? "保留" : "已删除"}；链接笔记 ${res.linkedNotePaths.length} 篇`,
                        data: {
                            path: res.outputPath,
                            bytes: res.bytes,
                            sourceKept: res.sourceKept,
                            linkedNotePaths: res.linkedNotePaths,
                            config: res.config,
                            duration: res.duration,
                            sampleRate: res.sampleRate,
                            channels: res.channels,
                        },
                    };
                }
                const res = await runAudioCleanupProcessedFile(path, configInput, outDir, {wavFormat: wavFormat || "int16"});
                return {
                    ok: true,
                    command,
                    output: `已清理：${res.path}（${res.bytes.length} 字节）`,
                    data: {path: res.path, bytes: res.bytes.length, config: res.config, duration: res.duration, sampleRate: res.sampleRate, channels: res.channels},
                };
            }
            if (command === "transcribe") {
                const overrides: Record<string, any> = {};
                const engine = strArg("engine").toLowerCase();
                if (["openai", "deepgram", "gemini", "voxtral", "local"].includes(engine)) overrides.engine = engine;
                const model = strArg("model");
                if (model) overrides.model = model;
                const language = strArg("language") || strArg("lang");
                if (language) overrides.language = language;
                const outputFormat = (strArg("outputFormat") || strArg("format")).toLowerCase();
                if (["md", "txt", "srt", "vtt", "json"].includes(outputFormat)) overrides.outputFormat = outputFormat;
                if (outDir) overrides.outputDir = outDir;
                const destination = strArg("destination");
                if (["file", "note", "both", "link"].includes(destination)) overrides.transcriptDestination = destination;
                const dictionary = strArg("dictionary");
                if (dictionary) overrides.dictionary = dictionary;
                const baseUrl = strArg("baseUrl");
                if (baseUrl) overrides.baseUrl = baseUrl;
                const apiKey = strArg("apiKey");
                if (apiKey) overrides.apiKey = apiKey;
                const localBin = strArg("whisperBinary") || strArg("localWhisperBinaryPath");
                if (localBin) overrides.localWhisperBinaryPath = localBin;
                const localModel = strArg("whisperModel") || strArg("localWhisperModelPath");
                if (localModel) overrides.localWhisperModelPath = localModel;
                if (args.chunkMb !== undefined) overrides.chunkMb = audioCliNumber(args.chunkMb, 24);
                if (args.diarize !== undefined) overrides.diarize = audioCliBool(args.diarize, false);
                if (args.advanced !== undefined) overrides.advancedEnabled = audioCliBool(args.advanced, false);
                if (args.summary !== undefined) overrides.llmSummary = audioCliBool(args.summary, false);
                if (args.postProcess !== undefined) overrides.postProcessEnabled = audioCliBool(args.postProcess, false);
                const task = strArg("task").toLowerCase();
                if (["cleanup", "summary", "translate", "custom"].includes(task)) overrides.postProcessTask = task;
                const targetLanguage = strArg("targetLanguage");
                if (targetLanguage) overrides.postProcessTargetLanguage = targetLanguage;
                const res = await runAudioTranscribeFile(this as any, path, overrides as Partial<AudioTranscribeSettings>, () => undefined);
                const lines = [
                    `已转写：${res.outputPath}`,
                    `去向：${res.destination}；格式：${res.settings.outputFormat}；引擎：${res.result.engine || res.settings.engine}；模型：${res.result.model || res.settings.model}；分段：${res.result.segments.length}`,
                ];
                if (res.notePath) lines.push(`笔记：${res.notePath}`);
                if (res.result.text) lines.push(`正文：${res.result.text}`);
                const print = args.print !== undefined ? audioCliBool(args.print, false) : audioCliBool(args.stdout, false);
                if (print && res.content) lines.push(res.content);
                return {
                    ok: true,
                    command,
                    output: lines.join("\n"),
                    data: {
                        outputPath: res.outputPath,
                        destination: res.destination,
                        notePath: res.notePath || "",
                        format: res.settings.outputFormat,
                        engine: res.result.engine,
                        model: res.result.model,
                        language: res.result.language,
                        segments: res.result.segments.length,
                        text: res.result.text,
                        contentLength: res.content.length,
                        savedAsFallback: res.savedAsFallback === true,
                    },
                };
            }
            if (command === "speakers") {
                const allowBroad = audioCliBool(args.broad, false);
                const profileId = strArg("profile") || strArg("profileId");
                if (audioCliBool(args.list, false)) {
                    const read = await readSidecarTranscriptSection(path);
                    if ((read as any)?.corrupt) return {ok: false, command, output: "侧车文件损坏，无法读取说话人"};
                    const section = (read as any)?.section || read;
                    const speakers = Array.isArray(section?.speakers) ? section.speakers : [];
                    const lines = speakers.map((entry: any) => entry?.name ? `${entry.label} → ${entry.name}` : String(entry?.label ?? ""));
                    if (!lines.length) lines.push("（没有说话人记录）");
                    return {
                        ok: true,
                        command,
                        output: lines.join("\n"),
                        data: {speakers, participants: section?.participants || [], history: section?.history?.length || 0},
                    };
                }
                if (audioCliBool(args.undo, false)) {
                    const outcome = await undoLastSpeakerRename(this as any, path, {allowBroad});
                    const ok = outcome.kind === "applied" || outcome.kind === "unchanged";
                    return {ok, command, output: outcome.message, data: outcome};
                }
                const mapRaw = args.map ?? args.names ?? args.speakers;
                if (mapRaw === undefined || mapRaw === true || String(mapRaw).trim() === "") {
                    return {ok: false, command, output: "speakers 需要 --list、--undo 或 --map=\"SPEAKER_00=张三,SPEAKER_01=李四\""};
                }
                const entries = parseSpeakerMapSpec(mapRaw);
                if (!entries.length) return {ok: false, command, output: "说话人映射为空"};
                const outcome = await renameAudioTranscriptSpeakers(this as any, path, entries, {
                    allowMerges: audioCliBool(args.merge, false),
                    allowBroad,
                    ...(profileId ? {profileId} : {}),
                });
                const ok = outcome.kind === "applied" || outcome.kind === "unchanged";
                return {ok, command, output: outcome.message, data: outcome};
            }
            return {ok: false, command, output: `未知命令：${command}。支持的音频 CLI 命令：info、convert、split、cleanup、transcribe、speakers、help`};
        } catch (error: any) {
            return {ok: false, command, output: error?.message || String(error)};
        }
    }

    // 测试/脚本用:打开实时转写弹窗并返回 Dialog 实例
    openLiveTranscribeForTest(): Dialog {
        return openLiveTranscribeDialog(this as any);
    }

    // 测试/脚本用:录音 PCM 直录、WAV 头拼接与实时截屏文件名/窗口归一纯函数
    audioCaptureHelpersForTest() {
        return {
            workletName: PCM_WORKLET_PROCESSOR_NAME,
            workletBufferFrames: PCM_WORKLET_BUFFER_FRAMES,
            liveScreenshotWidth: LIVE_SCREENSHOT_WIDTH,
            liveScreenshotHeight: LIVE_SCREENSHOT_HEIGHT,
            normalizePcmCaptureMeta,
            normalizeRecorderWavFormat,
            pcmWavHeaderFor,
            normalizeCapturableWindows: normalizeCapturableWindows as any,
            liveScreenshotFileName: liveScreenshotFileName as any,
            parseAudioCliArgs: parseAudioCliArgs as any,
            parseSpeakerMapSpec: parseSpeakerMapSpec as any,
            audioCliHelp: audioCliHelp as any,
            createLiveController: (getSettings: () => any) => new LiveTranscribeController(getSettings),
            captureWindowByName: captureWindowByName as any,
        };
    }

    // 测试/脚本用:原始 PCM 分块经 IndexedDB 恢复会话后重组为 WAV 并补头
    async mediaRecoveryRoundTripForTest(meta: Partial<PcmWavMeta> & {format?: string}, pcmChunks: number[][]) {
        const normalized = normalizePcmCaptureMeta(meta);
        const sessionId = `test-recovery-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        const createdAt = Date.now();
        const created = await createRecoverySession({
            id: sessionId,
            createdAt,
            mode: "audio",
            mime: "audio/wav",
            tracks: [{label: "轨1", mime: "audio/wav", wav: normalized}],
        });
        let appended = 0;
        for (let seq = 0; seq < pcmChunks.length; seq++) {
            const bytes = Uint8Array.from(pcmChunks[seq] || []);
            if (await appendRecoveryChunk(sessionId, 0, seq, new Blob([bytes], {type: "application/octet-stream"}))) appended++;
        }
        const session = await findLatestRecoverableSession();
        let result: any = {created, appended, sessionId, found: !!session && session.id === sessionId};
        if (session && session.id === sessionId) {
            const track = session.trackBlobs[0];
            const bytes = new Uint8Array(await track.blob.arrayBuffer());
            result = {
                ...result,
                totalBytes: session.totalBytes,
                trackCount: session.trackBlobs.length,
                blobSize: track.blob.size,
                type: track.blob.type,
                riff: String.fromCharCode(...bytes.slice(0, 4)),
                wave: String.fromCharCode(...bytes.slice(8, 12)),
                formatTag: bytes.length >= 22 ? (bytes[20] | (bytes[21] << 8)) : 0,
                channelsHeader: bytes.length >= 24 ? (bytes[22] | (bytes[23] << 8)) : 0,
                sampleRateHeader: bytes.length >= 28 ? (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16) | (bytes[27] << 24)) >>> 0 : 0,
                dataSize: bytes.length >= 44 ? (bytes[40] | (bytes[41] << 8) | (bytes[42] << 16) | (bytes[43] << 24)) >>> 0 : 0,
                pcmBytes: Array.from(bytes.slice(44, 52)),
            };
        }
        const deleted = await deleteRecoverySession(sessionId);
        return {...result, deleted};
    }

    // 测试/脚本用:波形 1024 桶提取、LRU 缓存与降采样
    async audioWaveformForTest() {
        const frames = 2048;
        const pcm = new Int16Array(frames);
        for (let i = 0; i < frames; i++) pcm[i] = Math.round(Math.sin((i / 8000) * 2 * Math.PI * 440) * 12000);
        const pcmBytes = new Uint8Array(pcm.buffer);
        const blob = buildPcmWavBlob(
            [pcmBytes.buffer.slice(pcmBytes.byteOffset, pcmBytes.byteOffset + pcmBytes.byteLength) as ArrayBuffer],
            normalizePcmCaptureMeta({sampleRate: 8000, channels: 1, format: "int16"}),
            "audio/wav",
        );
        const extracted = await extractWaveformPeaks(await blob.arrayBuffer());
        const cache = new WaveformPeakCache(3);
        for (let i = 0; i < 5; i++) cache.set(`k${i}`, [i]);
        cache.get("k2");
        cache.set("k5", [5]);
        const keyA = waveformContentKey("a.wav", new Uint8Array([1, 2, 3]));
        const keyB = waveformContentKey("a.wav", new Uint8Array([1, 2, 4]));
        return {
            buckets: WAVEFORM_BUCKETS,
            decodeSampleRate: WAVEFORM_DECODE_SAMPLE_RATE,
            peakCount: extracted.peaks.length,
            peakMax: Math.max(...extracted.peaks),
            peakMin: Math.min(...extracted.peaks),
            duration: extracted.duration,
            sampleRate: extracted.sampleRate,
            channels: extracted.channels,
            lruSize: (cache as any).entries.size,
            lruKeys: Array.from((cache as any).entries.keys()),
            lruEvictedK0: cache.get("k0") === undefined,
            lruKeptK2: Array.isArray(cache.get("k2")),
            downsample: downsamplePeaks(extracted.peaks, 64).length,
            keyDiffers: keyA !== keyB,
        };
    }

    // 测试/脚本用:用 WebAudio 振荡器 + MediaStream 实测 PcmCaptureRecorder（AudioWorklet）直录与 WAV 头拼接
    async pcmCaptureRoundTripForTest(format: string = "int16", durationMs: number = 600) {
        const scope = window as any;
        const Ctx = scope.AudioContext || scope.webkitAudioContext;
        if (!Ctx) throw new Error("当前环境不支持 AudioContext");
        const ctx = new Ctx();
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        osc.frequency.value = 440;
        const gain = ctx.createGain();
        gain.gain.value = 0.25;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        const recorder = new PcmCaptureRecorder(dest.stream, {sampleFormat: format, channelMode: "source"});
        const chunks: Blob[] = [];
        let stopEvents = 0;
        let dataEvents = 0;
        recorder.addEventListener("dataavailable", (event: any) => {
            if (event?.data?.size) {
                chunks.push(event.data);
                dataEvents++;
            }
        });
        recorder.addEventListener("stop", () => {
            stopEvents++;
        });
        try {
            await recorder.start(100);
            await new Promise(resolve => window.setTimeout(resolve, Math.max(150, Math.min(3000, Number(durationMs) || 600))));
            const stateBeforeStop = recorder.state;
            await recorder.stop();
            const blob = buildPcmWavBlob(chunks, recorder.wavMeta || {sampleRate: 44100, channels: 1, format: normalizeWavSampleFormat(format)}, "audio/wav");
            const bytes = new Uint8Array(await blob.arrayBuffer());
            return {
                ok: true,
                stateBeforeStop,
                state: recorder.state,
                meta: recorder.wavMeta,
                dataEvents,
                chunkCount: chunks.length,
                stopEvents,
                pcmBytes: chunks.reduce((sum, item) => sum + item.size, 0),
                blobSize: blob.size,
                type: blob.type,
                headerSize: bytes.length >= 10 && String.fromCharCode(...bytes.slice(8, 12)) === "WAVE"
                    ? (normalizeWavSampleFormat(format) === "float32" ? 58 : 44)
                    : 0,
                riff: String.fromCharCode(...bytes.slice(0, 4)),
                wave: String.fromCharCode(...bytes.slice(8, 12)),
                formatTag: bytes.length >= 22 ? (bytes[20] | (bytes[21] << 8)) : 0,
                sampleRateHeader: bytes.length >= 28 ? (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16) | (bytes[27] << 24)) >>> 0 : 0,
                channelsHeader: bytes.length >= 24 ? (bytes[22] | (bytes[23] << 8)) : 0,
            };
        } finally {
            try { osc.stop(); } catch { /* ignore */ }
            try { dest.stream.getTracks().forEach((t: MediaStreamTrack) => t.stop()); } catch { /* ignore */ }
            try { await ctx.close(); } catch { /* ignore */ }
        }
    }

    // 测试/脚本用:按原始 PCM 字节补 WAV 头并返回完整字节与解析头，验证直录/恢复拼接
    async pcmWavBlobForTest(meta: Partial<PcmWavMeta> & {format?: string}, pcmBytes: number[] | Uint8Array = []) {
        const normalized = normalizePcmCaptureMeta({
            sampleRate: meta.sampleRate,
            channels: meta.channels,
            format: meta.format,
        });
        const pcm = pcmBytes instanceof Uint8Array ? pcmBytes : Uint8Array.from(pcmBytes || []);
        const blob = buildPcmWavBlob([pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer], normalized, "audio/wav");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return {
            meta: normalized,
            type: blob.type,
            size: bytes.length,
            bytes: Array.from(bytes),
            riff: String.fromCharCode(...bytes.slice(0, 4)),
            wave: String.fromCharCode(...bytes.slice(8, 12)),
        };
    }

    // 命令/脚本用:把音频文件或文件夹（递归）加入转写队列，返回找到/新增数量
    async enqueueAudioTranscriptions(inputs: string | string[]): Promise<{found: number; added: number}> {
        const list = Array.isArray(inputs) ? inputs : [inputs];
        const paths = await collectAudioFilePaths(list);
        const queue = this.getAudioTranscriptionQueue();
        await queue.load();
        const added = queue.add(paths);
        return {found: paths.length, added};
    }

    // 文件树右键菜单入口:加入队列并打开队列弹窗
    async enqueueAudioTranscriptionsFromMenu(path: string): Promise<void> {
        const res = await this.enqueueAudioTranscriptions(path);
        if (res.added > 0) {
            showMessage(`已加入转写队列 ${res.added} 条录音（共找到 ${res.found} 条）`, 2600, "info");
        } else if (res.found > 0) {
            showMessage("这些录音已在转写队列中，未重复加入", 2600, "info");
        } else {
            showMessage("未找到可转写的音频文件", 2600, "info");
        }
        openAudioTranscribeQueueDialog(this as any);
    }

    // 测试/脚本用:读取转写队列快照
    async audioTranscribeQueueForTest() {
        const queue = this.getAudioTranscriptionQueue();
        await queue.load();
        return {
            entries: queue.entries(),
            paused: queue.isPaused(),
            pending: queue.pendingCount(),
            running: this.getAudioTranscriptionQueueRunner().isRunning(),
        };
    }

    // 测试/脚本用:清空内存与持久化转写队列并停止当前调度
    async resetAudioTranscribeQueueForTest() {
        const runner = this.getAudioTranscriptionQueueRunner();
        runner.stop();
        await runner.waitIdle();
        await this.getAudioTranscriptionQueue().flush();
        this.audioTranscriptionQueue = new AudioTranscriptionQueue(this as any);
        this.audioTranscriptionQueueRunner = new AudioTranscriptionQueueRunner(
            this as any,
            this.audioTranscriptionQueue,
        );
        try {
            await this.saveData(AUDIO_TRANSCRIBE_QUEUE_KEY, {
                version: AUDIO_TRANSCRIBE_QUEUE_VERSION,
                entries: [],
                paused: false,
            });
        } catch {
            // ignore
        }
        return await this.audioTranscribeQueueForTest();
    }

    // 测试/脚本用:重建队列实例，从插件存储重新加载（验证持久化）
    async reloadAudioTranscribeQueueForTest() {
        const oldQueue = this.getAudioTranscriptionQueue();
        const oldRunner = this.getAudioTranscriptionQueueRunner();
        if (oldRunner.isRunning()) {
            oldRunner.stop();
            await oldRunner.waitIdle();
        }
        await oldQueue.flush();
        this.audioTranscriptionQueue = new AudioTranscriptionQueue(this as any);
        this.audioTranscriptionQueueRunner = new AudioTranscriptionQueueRunner(
            this as any,
            this.audioTranscriptionQueue,
        );
        return await this.audioTranscribeQueueForTest();
    }

    // 测试/脚本用:等待当前队列调度完成并返回快照
    async drainAudioTranscriptionQueueForTest() {
        await this.getAudioTranscriptionQueueRunner().drain();
        return await this.audioTranscribeQueueForTest();
    }

    // 测试/脚本用:停止队列调度（当前单条允许完成）并返回快照
    async stopAudioTranscriptionQueueForTest() {
        const runner = this.getAudioTranscriptionQueueRunner();
        runner.stop();
        await runner.waitIdle();
        return await this.audioTranscribeQueueForTest();
    }

    // 测试/脚本用:立即落盘转写队列
    async flushAudioTranscribeQueueForTest(): Promise<void> {
        await this.getAudioTranscriptionQueue().flush();
    }

    // 测试/脚本用:打开转写队列弹窗并返回 Dialog 实例
    openAudioTranscribeQueueForTest() {
        return openAudioTranscribeQueueDialog(this as any);
    }

    // 测试/脚本用:失败片段重试（纯函数切分/拼接 + 实际执行）
    audioRetryFailedPartsPlanForTest(parts: unknown) {
        return partitionFailedParts(parts);
    }

    audioRetryFailedPartsSpliceForTest(existing: any[], recovered: any[], ranges: any[]) {
        return spliceTranscriptSegments(existing, recovered, ranges);
    }

    audioRetryFailedPartsMessageForTest(outcome: any) {
        return formatRetryFailedPartsMessage(outcome);
    }

    async retryFailedAudioPartsForTest(path: string) {
        return runRetryFailedAudioParts(this as any, path);
    }

    // 测试/脚本用:录音面板摘要纯函数（参考 summarizeRecording + 本插件转写文档兼容）
    summarizeAudioRecordingPanelForTest(sources: any) {
        return summarizeRecordingPanelForTest(sources);
    }

    // 测试/脚本用:录音面板日期格式（非法时间原样返回）
    formatAudioRecordingPanelDateForTest(iso: string) {
        return formatRecordingPanelDateForTest(iso);
    }

    // 测试/脚本用:从笔记文本提取音频链接目标
    audioRecordingPanelTargetsForTest(text: string) {
        return recordingPanelAudioTargetsForTest(text);
    }

    // 测试/脚本用:把笔记文本中的音频链接解析为路径
    async resolveAudioRecordingPanelLinksForTest(text: string, notePath = "") {
        return await resolveRecordingPanelAudioLinksForTest(text, notePath);
    }

    // 测试/脚本用:读取笔记文件并返回其中引用的本地录音
    async audioRecordingPanelNoteRecordingsForTest(notePath: string) {
        return await recordingPanelRecordingsInNoteForTest(notePath);
    }

    // 测试/脚本用:清空录音面板文件信息缓存
    resetAudioRecordingPanelCacheForTest() {
        resetAudioRecordingPanelInfoCacheForTest();
    }

    // 测试/脚本用:打开录音面板并可指定轮询间隔
    openAudioRecordingPanelForTest(path?: string, pollMs = 2000) {
        return openAudioRecordingPanelDialog(this as any, path, {pollMs});
    }

    // 命令/脚本用:编辑当前音频页签的已有转写(逐段/拆分合并/说话人/回写)
    openAudioTranscriptEditor(path?: string): string {
        const target = path || getActiveMediaPath(this as any, true);
        if (!target) {
            showMessage("请先打开一个音频页签，或从媒体页签工具栏点击「编辑转写」", 3200, "info");
            return "";
        }
        openAudioTranscribeDialog(this, target, {focusEditor: true});
        return target;
    }

    // 命令/脚本用:打开媒体播放快捷键与切换策略设置
    openMediaShortcuts(): void {
        openMediaShortcutDialog();
    }

    // 命令/脚本用:打开媒体切换器（路径 / URL / 视频 ID / 拖入本地文件）
    openMediaSwitcher(): void {
        openMediaSwitcherDialog(this as any);
    }

    // 命令/脚本用:跨录音搜索全部书签与章节，点击结果跳转到对应时间点
    openMediaMarkerSearch(): void {
        openMarkerSearchDialog(this as any);
    }

    // 命令/脚本用:为当前可见媒体页签打开「AI 生成章节」弹窗（基于同名转写/带时间戳文本）
    openMediaChapterGeneration(): string {
        const target = getActiveMediaPath(this as any);
        if (!target) {
            showMessage("请先打开一个音频/视频页签，再使用 AI 章节生成", 3000, "info");
            return "";
        }
        const res = runActiveMediaAction(this as any, "openAiChapters");
        if (res === false) {
            showMessage("请先打开并聚焦对应媒体页签，再使用 AI 章节生成", 3000, "info");
            return "";
        }
        return target;
    }

    // 测试/诊断用:解析媒体切换器输入与生成播放列表 M3U8（不触发 UI/下载）
    parseMediaSwitcherInputForTest(raw: string): ReturnType<typeof parseMediaSwitcherInputForTest> {
        return parseMediaSwitcherInputForTest(raw);
    }

    buildPlaylistM3U8ForTest(source: string, resolveLocalPath?: (url: string) => string | null | undefined, workspaceDir?: string): string {
        return buildPlaylistM3U8(parseMediaPlaylistBlock(source), resolveLocalPath, workspaceDir);
    }

    // 命令/脚本用:对当前可见媒体页签执行播放动作
    runMediaAction(action: string, arg?: any): any {
        const res = runActiveMediaAction(this as any, action, arg);
        if (res === false) {
            showMessage("请先打开并聚焦一个音视频页签", 2400, "info");
        }
        return res;
    }

    // 当前可见媒体页签的播放状态(时间为裸时间戳高亮/点击暂停用)
    getActiveMediaState(): Record<string, any> | null {
        return getActiveMediaState(this as any);
    }

    // 测试/诊断用:Draw.io 旧 SVG 扫描/迁移与预览点击行为
    listLegacyDrawioSvgFilesForTest(): Promise<string[]> {
        return findLegacyDrawioSvgFiles();
    }

    migrateLegacyDrawioSvgFileForTest(path: string): Promise<string> {
        return migrateLegacyDrawioSvgFile(path);
    }

    openLegacyDrawioMigrationDialogForTest(): void {
        void openLegacyDrawioMigrationDialog();
    }

    getDrawioPreviewClickActionForTest(): string {
        return this.config?.drawioPreviewClickAction || "editor";
    }

    getDrawioSettingsForTest(): Record<string, any> {
        return {
            previewClickAction: getDrawioPreviewClickAction(),
            editorSource: this.config?.drawioEditorSource === "custom" ? "custom" : "online",
            customUrl: this.config?.drawioCustomUrl || "",
            readonlyFileView: getDrawioReadonlyFileView(),
            previewAlignment: getDrawioPreviewAlignment(),
            followTheme: this.config?.drawioFollowTheme !== false,
            showLibraries: shouldDrawioShowLibraries(),
            editButtonAction: getDrawioEditButtonAction(),
            useDarkTheme: shouldDrawioUseDarkTheme(),
            embedUrl: buildDrawioEmbedUrl(),
            bodyAlignLeft: document.body?.classList.contains("syfe-drawio-align-left") === true,
        };
    }

    // 测试/诊断用:CSS 片段编辑器（语法高亮 / 补全 / Vim）
    openCssSnippetsForTest(focusId?: string): void {
        openCssSnippetsDialog(this, focusId);
    }

    getCssEditorStateForTest(): Record<string, any> | null {
        const api = getLastCssEditorApi();
        if (!api) return null;
        const root = document.querySelector(".syfe-cssdlg .cm-editor");
        const tokenSpans = root ? root.querySelectorAll(".cm-line span").length : 0;
        const completionItems = document.querySelectorAll(".cm-tooltip-autocomplete li").length;
        return {
            text: api.getText(),
            vimEnabled: api.isVimEnabled(),
            mode: api.getMode(),
            tokenSpans,
            completionItems,
            completionLabels: api.getCompletionLabels().slice(0, 10),
        };
    }

    setCssEditorVimForTest(enabled: boolean): Record<string, any> | null {
        const api = getLastCssEditorApi();
        if (!api) return null;
        api.setVimEnabled(enabled);
        return this.getCssEditorStateForTest();
    }

    setCssEditorTextForTest(text: string): Record<string, any> | null {
        const api = getLastCssEditorApi();
        if (!api) return null;
        api.setText(text);
        return this.getCssEditorStateForTest();
    }

    pressCssEditorKeyForTest(key: string, opts?: Record<string, boolean>): Record<string, any> | null {
        const api = getLastCssEditorApi();
        if (!api) return null;
        api.pressKey(key, opts || {});
        return this.getCssEditorStateForTest();
    }

    openCssEditorCompletionForTest(): Record<string, any> | null {
        const api = getLastCssEditorApi();
        if (!api) return null;
        api.openCompletion();
        return this.getCssEditorStateForTest();
    }

    // 测试/诊断用:重命名/删除处理器（链接改写、范围过滤、附件分类）
    renameDeleteRewriteForTest(content: string, sourcePath: string, oldPath: string, newPath: string): any {
        const oldStem = String(oldPath || "").replace(/\\/g, "/").split("/").pop()!.replace(/\.(md|markdown)$/i, "");
        const oldBase = String(oldPath || "").replace(/\\/g, "/").split("/").pop()!.toLowerCase();
        const index: any = {
            byName: new Map([[oldBase, [oldPath]]]),
            byStem: new Map([[oldStem.toLowerCase(), [oldPath]]]),
            byNameLower: new Map(),
            builtAt: Date.now(),
            truncated: false,
        };
        return rewriteLinksInContent(content, sourcePath, oldPath, newPath, oldStem, true, index);
    }

    renameDeleteScopeIgnoredForTest(path: string): boolean {
        return isRenameDeletePathIgnored(path);
    }

    deleteCleanupClassifyForTest(path: string): Promise<boolean> {
        return isCleanupAttachmentPath(path);
    }

    deleteCleanupPlanForTest(notePath: string, referenced: string[]): Promise<any> {
        return planDeleteCleanup(notePath, referenced);
    }

    renameDeleteScopeRulesForTest(): any {
        const f = getRenameDeleteScopeFilter();
        return {white: f.white.map(r => r.label), black: f.black.map(r => r.label)};
    }

    async setRenameDeleteConfigForTest(patch: Record<string, any>): Promise<any> {
        this.config = {...this.config, ...(patch || {})};
        await saveConfig(this, this.config);
        const f = getRenameDeleteScopeFilter();
        return {white: f.white.map(r => r.label), black: f.black.map(r => r.label)};
    }

    moveRewritesForTest(mappings: {oldPath: string; newPath: string}[]): Promise<any[]> {
        return collectLinkRewritesBatch(mappings);
    }

    attachmentTravelPlanForTest(mappings: {oldPath: string; newPath: string}[]): Promise<any> {
        return planAttachmentTravel(mappings);
    }

    applyAttachmentTravelMovesForTest(moves: {oldPath: string; newPath: string}[]): Promise<any> {
        return applyAttachmentTravelMoves(moves);
    }

    cleanupEmptyFoldersForSeedsForTest(seeds: string[]): Promise<number> {
        return cleanupEmptyFoldersForSeeds(seeds);
    }

    applyDeleteCleanupForTest(plan: any, picked?: {attachments?: string[]; folders?: string[]; rescue?: Array<[string, string]>}): Promise<any> {
        const p = picked ? {
            attachments: picked.attachments ? new Set(picked.attachments) : undefined,
            folders: picked.folders ? new Set(picked.folders) : undefined,
            rescue: picked.rescue ? new Map(picked.rescue) : undefined,
        } : undefined;
        return applyDeleteCleanup(plan, p);
    }

    // 测试/诊断用:终端配置档案、历史、查找与外观
    getTerminalProfilesForTest(): any[] {
        return listTerminalProfiles();
    }

    saveTerminalProfilesForTest(profiles: any[]): Promise<any[]> {
        return saveTerminalProfiles(profiles as any);
    }

    resetTerminalTestCaches(): void {
        resetTerminalProfilesCacheForTest();
        resetTerminalHistoryCacheForTest();
    }

    openTerminalForTest(profileId?: string, cwd?: string): void {
        openTerminalTab(this as any, cwd, undefined, profileId);
    }

    getTerminalStateForTest(): Record<string, any> | null {
        selectActiveTerminalFromPluginForTest(this as any);
        return getTerminalTestState();
    }

    openFindInActiveTerminalForTest(query: string, caseSensitive = false): any {
        selectActiveTerminalFromPluginForTest(this as any);
        return openFindInActiveTerminalForTest(query, caseSensitive);
    }

    stepFindInActiveTerminalForTest(direction: "next" | "prev"): any {
        return stepFindInActiveTerminalForTest(direction);
    }

    closeFindInActiveTerminalForTest(): any {
        return closeFindInActiveTerminalForTest();
    }

    getTerminalHistoryForTest(): Promise<any> {
        return loadTerminalHistoryDocument();
    }

    flushTerminalHistoryForTest(): Promise<void> {
        return flushTerminalHistoryWrites();
    }

    saveActiveTerminalHistoryForTest(path: string): Promise<string> {
        return saveActiveTerminalHistoryForTest(path);
    }

    getTerminalKeymapsForTest(): any[] {
        return getEffectiveTerminalKeymaps(this.config.terminalKeymaps);
    }

    async saveTerminalKeymapsForTest(list: any[]): Promise<any[]> {
        this.config.terminalKeymaps = sanitizeTerminalKeymaps(list);
        await saveConfig(this as any, this.config);
        return getEffectiveTerminalKeymaps(this.config.terminalKeymaps);
    }

    terminalKeymapHelpersForTest(): any {
        return {
            defaults: DEFAULT_TERMINAL_KEYMAPS,
            sanitizeTerminalKeymaps,
            getEffectiveTerminalKeymaps,
            findTerminalKeymap,
            terminalKeymapMatches,
            formatTerminalKeymapShortcut,
            decodeTerminalKeymapHex,
            decodeTerminalKeymapText,
            applyTerminalKeymap,
        };
    }

    renameActiveTerminalForTest(title: string): boolean {
        selectActiveTerminalFromPluginForTest(this as any);
        return renameActiveTerminalForTest(title);
    }

    terminalMarkdownLinksForTest(line: string, cwd = "/data"): any[] {
        return terminalMarkdownLinksForTest(line, cwd);
    }

    inspectActiveTerminalLinksForTest(lineNumber: number): Promise<any[]> {
        selectActiveTerminalFromPluginForTest(this as any);
        return inspectActiveTerminalLinksForTest(lineNumber);
    }

    activateActiveTerminalLinkForTest(lineNumber: number, index = 0): Promise<boolean> {
        selectActiveTerminalFromPluginForTest(this as any);
        return activateActiveTerminalLinkForTest(lineNumber, index);
    }

    writeActiveTerminalOutputForTest(data: string): boolean {
        selectActiveTerminalFromPluginForTest(this as any);
        return writeActiveTerminalOutputForTest(data);
    }

    scrollActiveTerminalForTest(lines: number): boolean {
        selectActiveTerminalFromPluginForTest(this as any);
        return scrollActiveTerminalForTest(lines);
    }

    buildActiveTerminalHtmlForTest(): string {
        selectActiveTerminalFromPluginForTest(this as any);
        return buildActiveTerminalHtmlForTest();
    }

    saveActiveTerminalHtmlForTest(path: string): Promise<string> {
        selectActiveTerminalFromPluginForTest(this as any);
        return saveActiveTerminalHtmlForTest(path);
    }

    openTerminalRenameDialogForTest(): boolean {
        return openTerminalRenameInActive(this as any);
    }

    clearActiveTerminalForTest(): boolean {
        return clearActiveTerminal(this as any);
    }

    restartActiveTerminalForTest(): boolean {
        return restartActiveTerminal(this as any);
    }

    closeActiveTerminalForTest(): boolean {
        return closeActiveTerminal(this as any);
    }

    // 测试/诊断用:读取当前媒体页签状态、播放偏好与核心工具
    getMediaPlayerStateForTest(): Record<string, any> | null {
        return getActiveMediaState(this as any);
    }

    getMediaPlayerPrefsForTest() {
        return loadMediaPrefs();
    }

    saveMediaPlayerPrefsForTest(patch: any) {
        const saved = saveMediaPrefs(normalizeMediaPrefs({...loadMediaPrefs(), ...patch}));
        try {
            window.dispatchEvent(new CustomEvent("syfe-media-prefs-changed"));
        } catch {
            // 忽略
        }
        return saved;
    }

    parseMediaKeyframesForTest(data: ArrayBuffer | Uint8Array): number[] {
        return parseKeyframes(data);
    }

    insertMediaTimestampQueueForTest(text: string, mediaPath: string, seconds: number) {
        return insertTimestampIntoMediaQueue(text, mediaPath, seconds);
    }

    extractMediaTimestampQueueForTest(text: string, mediaPath: string): number[] {
        return extractTimestampQueue(text, mediaPath);
    }

    getMediaShortcutDefsForTest() {
        return MEDIA_SHORTCUT_DEFS.map(d => ({...d}));
    }

    // 测试/诊断用:同目录 <录音>.markers.json sidecar 与续播记忆
    mediaMarksLoadForTest(path: string) {
        return loadMediaMarks(this as any, path);
    }

    mediaMarksUpdateForTest(path: string, marks: any[]) {
        return updateMediaMarks(this as any, path, () => marks);
    }

    mediaSidecarRawForTest(path: string) {
        return readSidecarRaw(path);
    }

    mediaSidecarMarkersForTest(path: string) {
        return readSidecarMarkers(path);
    }

    mediaSidecarPlaybackForTest(path: string) {
        return readSidecarPlayback(path);
    }

    mediaSidecarParseMarkersForTest(raw: unknown) {
        return parseSidecarMarkers(raw);
    }

    mediaSidecarSerializeMarkersForTest(marks: any[]) {
        return serializeSidecarMarkers(marks);
    }

    mediaPlaybackPolicyForTest(position: number, duration: number | null = null) {
        return playbackPositionToRemember(position, duration);
    }

    mediaPlaybackLoadForTest(path: string) {
        return loadPlaybackPosition(path);
    }

    mediaPlaybackRememberForTest(path: string, position: number, duration: number | null = null) {
        return rememberPlaybackPosition(path, position, duration);
    }

    mediaPlaybackResetForTest() {
        resetPlaybackMemoryForTest();
    }

    // 测试/脚本用:执行音频转写并返回结果摘要
    async transcribeAudioForTest(audioPath: string, overrides: Partial<AudioTranscribeSettings> = {}) {
        const res = await runAudioTranscribeFile(this, audioPath, overrides, () => undefined);
        let autoChapters: MediaChapterOutcome | null = null;
        if (res.settings.autoChapters) {
            const lines = res.result.segments
                .filter(seg => Number.isFinite(Number(seg.start)) && String(seg.text || "").trim())
                .map(seg => ({
                    time: Number(seg.start),
                    text: String(seg.text).trim(),
                    ...(seg.speaker ? {speaker: seg.speaker} : {}),
                }));
            autoChapters = await enqueueAutoChapterGeneration(this, {
                audioPath,
                transcript: {
                    lines,
                    ...(res.result.language ? {language: res.result.language} : {}),
                    ...(res.result.duration !== undefined ? {duration: res.result.duration} : {}),
                },
                duration: res.result.duration ?? null,
            });
        }
        return {
            ok: true,
            outputPath: res.outputPath,
            destination: res.destination,
            notePath: res.notePath || "",
            noteInserted: res.noteInserted === true,
            linkInserted: res.linkInserted === true,
            savedAsFallback: res.savedAsFallback === true,
            text: res.result.text,
            segments: res.result.segments.length,
            speakerLabels: Array.from(new Set(res.result.segments.map(s => s.speaker).filter(Boolean))),
            engine: res.result.engine,
            model: res.result.model,
            language: res.result.language,
            summary: res.summary || "",
            summaryError: res.summaryError || "",
            format: res.settings.outputFormat,
            content: res.content,
            contentLength: res.content.length,
            duration: res.result.duration ?? null,
            missingParts: (res.missingParts || []).map(part => ({...part})),
            speakerNamesApplied: (res.speakerNamesApplied || []).map(item => ({...item})),
            speakerWarnings: [...(res.speakerWarnings || [])],
            splitWarning: res.splitWarning || "",
            chunks: Number(res.result.raw?.multipart) || 1,
            dictionary: res.dictionary ? {
                terms: [...res.dictionary.terms],
                applied: [...res.dictionary.applied],
                omitted: [...res.dictionary.omitted],
                reason: res.dictionary.reason || "",
                warning: res.dictionary.warning || "",
            } : null,
            advanced: res.advanced ? {
                enabled: res.advanced.enabled,
                status: res.advanced.status,
                reason: res.advanced.reason || "",
                detail: res.advanced.detail || "",
                message: res.advanced.message,
                passes: res.advanced.passes,
                passesRun: res.advanced.passesRun,
                context: res.advanced.context ? {
                    topic: res.advanced.context.topic,
                    names: [...res.advanced.context.names],
                    jargon: [...res.advanced.context.jargon],
                    acronyms: [...res.advanced.context.acronyms],
                    keyterms: [...res.advanced.context.keyterms],
                    promptSentence: res.advanced.context.promptSentence,
                } : null,
                bias: res.advanced.bias ? {
                    prompt: res.advanced.bias.prompt || "",
                    keyterms: [...(res.advanced.bias.keyterms || [])],
                } : null,
            } : null,
            cost: res.cost ? {
                engineId: res.cost.engineId,
                usd: res.cost.usd,
                usdText: res.cost.usd === null ? "" : formatUsd(res.cost.usd),
                estimated: res.cost.estimated,
                source: res.cost.source,
                passes: res.cost.passes,
                recorded: res.cost.recorded,
            } : null,
            postProcess: res.postProcess ? {
                task: res.postProcess.task,
                status: res.postProcess.status,
                message: res.postProcess.message,
                detail: res.postProcess.detail || "",
                model: res.postProcess.model || "",
                chunks: res.postProcess.chunks ?? 0,
                totalSegments: res.postProcess.totalSegments ?? 0,
                translatedSegments: res.postProcess.translatedSegments ?? 0,
                missingSegments: res.postProcess.missingSegments ?? 0,
            } : null,
            translation: res.translation ? {
                language: res.translation.language,
                outputPath: res.translation.outputPath,
                content: res.translation.content,
                text: res.translation.text,
                segmentCount: res.translation.segments.length,
                chunks: res.translation.chunks,
                totalSegments: res.translation.totalSegments,
                translatedSegments: res.translation.translatedSegments,
                missingSegments: res.translation.missingSegments,
                model: res.translation.model,
            } : null,
            autoChapters: autoChapters ? {
                ok: autoChapters.ok,
                status: autoChapters.status,
                chapters: autoChapters.chapters.length,
                totalMarks: autoChapters.totalMarks,
                model: autoChapters.model || "",
                error: autoChapters.error || "",
            } : null,
        };
    }

    // 测试/脚本用:验证转写输出去向退化与笔记内 Markdown 模板渲染
    audioTranscriptNoteForTest(input: any = {}) {
        const options = normalizeTranscriptMarkdownOptions(input.options || input.templates || {});
        const destination = normalizeTranscriptDestination(input.destination);
        const effective = effectiveTranscriptDestination(destination, input.hasHostNote !== false);
        const linkBuilder = input.timeLinks === false
            ? undefined
            : (seconds: number, label: string) => `[${label}](audio#t=${seconds})`;
        const translation = input.translation
            ? {language: String(input.translation.language || "English"), segments: input.translation.segments || []}
            : undefined;
        return {
            destination,
            effective,
            markdown: formatTranscriptMarkdown(input.segments || [], options, linkBuilder),
            block: buildTranscriptNoteBlock({
                heading: input.heading === undefined ? "## 转写" : String(input.heading),
                templates: options,
                segments: input.segments || [],
                linkBuilder,
                ...(input.postProcessedText ? {postProcessedText: String(input.postProcessedText)} : {}),
                ...(translation ? {translation} : {}),
                ...(input.linkMarkdown ? {linkMarkdown: String(input.linkMarkdown)} : {}),
            }),
        };
    }

    // 测试/脚本用:验证说话人重命名的纯函数（计划、笔记/字幕/纯文本/JSON 同步改写、时间链接行定位）
    audioSpeakerRenamePureForTest(input: any = {}) {
        const renames = Array.isArray(input.renames) ? input.renames : [];
        const speakerFormat = String(input.speakerFormat || "**{speaker}**");
        const content = String(input.content || "");
        const audioPath = String(input.audioPath || "");
        const lineIndices = audioPath ? Array.from(audioTimecodeLineIndices(content, audioPath)) : [];
        const roster = Array.isArray(input.roster) ? input.roster : [];
        const targets = input.targets && typeof input.targets === "object" ? input.targets : {};
        const plan = roster.length
            ? planSpeakerRename(roster, (label: string) => (Object.prototype.hasOwnProperty.call(targets, label) ? String(targets[label] ?? "") : label))
            : null;
        const entries = Array.isArray(input.entries) ? input.entries : [];
        const scopedLines = new Set<number>(Array.isArray(input.audioLines) ? input.audioLines : lineIndices);
        return {
            lineIndices,
            plan,
            collisions: speakerLabelCollisions(entries),
            merges: speakerMerges(entries),
            noteScoped: renameSpeakersInNoteLines(content, speakerFormat, renames, scopedLines),
            noteBroad: renameSpeakersInMarkdown(content, speakerFormat, renames),
            subtitles: renameSpeakersInSubtitles(content, renames),
            plainText: renameSpeakersInPlainText(content, renames),
            json: renameSpeakersInTranscriptJson(content, renames),
            markdownTranscript: renameSpeakersInTranscriptMarkdown(content, renames),
            showsTarget: input.speakers
                ? noteShowsAnySpeaker(content, speakerFormat, input.speakers, input.audioLines ? new Set<number>(input.audioLines) : null)
                : false,
        };
    }

    audioSpeakerRenameForTest(audioPath: string, entries: any[], options: any = {}) {
        return renameAudioTranscriptSpeakers(this as any, audioPath, entries, options);
    }

    audioSpeakerUndoForTest(audioPath: string, options: any = {}) {
        return undoLastSpeakerRename(this as any, audioPath, options);
    }

    audioSpeakerSidecarForTest(audioPath: string) {
        return readSidecarTranscriptSection(audioPath);
    }

    audioSpeakerRecordRosterForTest(audioPath: string, entries: any[]) {
        return recordSidecarSpeakers(audioPath, entries);
    }

    audioSpeakerStoredPlanForTest(input: any = {}) {
        const section = input.section || {speakers: [], participants: [], noteOutputs: [], fileOutputs: [], history: []};
        return planStoredSpeakerApply(section, Array.isArray(input.segments) ? input.segments : [], Array.isArray(input.participants) ? input.participants : [], String(input.profileId || ""));
    }

    audioSpeakerStoredApplyForTest(audioPath: string, segments: any[], options: any = {}) {
        return applyStoredSpeakerNamesToTranscript(audioPath, segments, options);
    }

    audioParticipantPureForTest(input: any = {}) {
        const entries = participantListEntries(String(input.body || ""));
        const normalized = normalizeParticipantNames(input.values || []);
        const merged = mergeParticipantNames(input.current || [], input.added || []);
        const created = createParticipantProfile(input.profiles || [], String(input.profileName || ""), String(input.body || ""));
        const profilesAfterAdd = created.ok
            ? addParticipantsToProfile(created.profiles, created.profile.id, input.rememberNames || [])
            : {profiles: input.profiles || [], added: []};
        const updated = created.ok && input.newBody !== undefined
            ? updateParticipantProfileBody(profilesAfterAdd.profiles, created.profile.id, String(input.newBody))
            : profilesAfterAdd.profiles;
        const settings = normalizeAudioParticipantSettings({profiles: updated, selectedProfileId: input.selectedProfileId || (created.ok ? created.profile.id : "")});
        const profile = settings.profiles.find(p => p.id === settings.selectedProfileId) || null;
        return {
            entries,
            normalized,
            merged,
            created,
            profilesAfterAdd: profilesAfterAdd.profiles,
            added: profilesAfterAdd.added,
            participants: participantsOfProfile(profile),
            run: resolveRunParticipants(settings),
        };
    }

    audioParticipantSettingsForTest() {
        return loadAudioParticipantSettings(this);
    }

    audioParticipantSaveForTest(settings: any) {
        return saveAudioParticipantSettings(this, normalizeAudioParticipantSettings(settings));
    }

    // 测试/脚本用:参与者名单重命名/删除重选/排序/来源笔记正文与追加（0.6.319）
    audioParticipantManageForTest(input: any = {}) {
        const profiles = Array.isArray(input.profiles) ? input.profiles : [];
        const settings = normalizeAudioParticipantSettings({profiles, selectedProfileId: input.selectedProfileId || ""});
        const id = String(input.id || profiles[0]?.id || "");
        const renamed = renameParticipantProfile(profiles, id, String(input.name || ""));
        const removed = removeAndReselectParticipantProfile(settings, String(input.removeId || id));
        const moved = moveParticipantProfile(profiles, Number(input.from ?? 0), Number(input.to ?? 1));
        const source = setParticipantProfileSource(profiles, id, String(input.sourcePath || ""));
        const append = appendParticipantsToNoteContent(String(input.noteContent || ""), Array.isArray(input.names) ? input.names : []);
        return {
            renamed,
            removed,
            moved,
            source,
            normalizedSource: normalizeParticipantSourcePath(input.sourcePath || ""),
            noteBody: participantNoteBody(String(input.noteContent || "")),
            append,
        };
    }

    audioParticipantSyncForTest(settings: any = {}) {
        return syncParticipantProfileNotes(normalizeAudioParticipantSettings(settings));
    }

    audioParticipantRememberForTest(profiles: any[], profileId: string, names: string[]) {
        return rememberParticipantsInProfile(Array.isArray(profiles) ? profiles : [], String(profileId || ""), Array.isArray(names) ? names : []);
    }

    // 测试/脚本用:切分音频文件为 WAV（支持 16/24/32f 位深）
    async splitAudioFileForTest(audioPath: string, partSeconds: number, outDir?: string, wavFormat: string = "int16") {
        const paths = await runAudioSplitFile(audioPath, partSeconds, outDir, wavFormat);
        return {ok: true, count: paths.length, paths, wavFormat: normalizeWavSampleFormat(wavFormat)};
    }

    // 测试/脚本用:清理音频文件并另存 WAV
    async cleanupAudioFileForTest(audioPath: string, opts: Partial<AudioCleanupOptions> = {}, outDir?: string) {
        const res = await runAudioCleanupFile(audioPath, opts, outDir);
        return {ok: true, path: res.path, bytes: res.bytes.length, options: res.options};
    }

    // 测试/脚本用:参考 audio-recorder 清理链（高通/噪声门/电平 + 声道降混）另存处理后 WAV
    async cleanupAudioProcessedForTest(
        audioPath: string,
        config: AudioCleanupConfigInput = {},
        outDir?: string,
        options: CleanupSegmentOptions = {},
    ) {
        const res = await runAudioCleanupProcessedFile(audioPath, config, outDir, options);
        return {
            ok: true,
            path: res.path,
            bytes: res.bytes.length,
            config: res.config,
            sampleRate: res.sampleRate,
            channels: res.channels,
            duration: res.duration,
        };
    }

    // 测试/脚本用:完整清理流程（写副本 → 替换/插入可见笔记嵌入 → 可选删源）
    async cleanupAudioFlowForTest(
        audioPath: string,
        config: AudioCleanupConfigInput = {},
        options: AudioCleanupFlowOptions = {},
    ) {
        const res = await runAudioCleanupFlowTask(this, audioPath, config, options);
        return {
            ok: true,
            ...res,
            message: describeAudioCleanupResult(res),
        };
    }

    // 测试/脚本用:音频清理纯函数（默认配置、归一化、阶段启用判断、门限决策/采样处理、笔记嵌入计划）
    resolveAudioCleanupConfigForTest(settings: any = {}) {
        return resolveAudioCleanupConfig(settings || {});
    }

    audioCleanupStagesForTest(settings: any = {}) {
        return resolveVoiceBoostStages(settings || {});
    }

    audioCleanupNormalizeForTest(config: AudioCleanupConfigInput = {}) {
        return normalizeAudioCleanupConfig(config || {});
    }

    audioCleanupHasActiveChangeForTest(config: AudioCleanupConfigInput = {}) {
        return audioCleanupHasActiveChange(normalizeAudioCleanupConfig(config || {}));
    }

    audioCleanupGateDecisionForTest(rmsDb: number, thresholdDb: number, hysteresisDb: number, currentlyOpen: boolean) {
        return audioCleanupGateShouldOpen(rmsDb, thresholdDb, hysteresisDb, currentlyOpen);
    }

    audioCleanupGateSamplesForTest(samples: number[], sampleRate: number, thresholdDb: number) {
        return Array.from(runAudioCleanupGateSamples(Float32Array.from(samples.map(Number)), sampleRate, thresholdDb));
    }

    audioCleanupFindEmbedsForTest(content: string, notePath: string, sourcePath: string) {
        return findAudioEmbedsInNote(content, notePath, sourcePath);
    }

    audioCleanupPlanNoteEditForTest(content: string, options: ProcessedAudioNoteEditOptions) {
        return planProcessedAudioNoteEdit(content, options);
    }

    // 测试/脚本用:清理平台上限、WAV 头元数据探测、分段暖机 DSP（0.6.319）
    audioCleanupCapabilitiesForTest(mobile: boolean = false) {
        return {
            capabilities: resolveCleanupCapabilities(!!mobile),
            constants: {
                desktop: {bytes: MAX_AUDIO_CLEANUP_BYTES, seconds: MAX_AUDIO_CLEANUP_SECONDS, samples: MAX_AUDIO_CLEANUP_DECODED_SAMPLES},
                mobile: {bytes: MOBILE_MAX_AUDIO_CLEANUP_BYTES, seconds: MOBILE_MAX_AUDIO_CLEANUP_SECONDS, samples: MOBILE_MAX_CLEANUP_DECODED_SAMPLES},
                segmentSeconds: CLEANUP_SEGMENT_SECONDS,
                warmupSeconds: CLEANUP_WARMUP_SECONDS,
            },
        };
    }

    audioCleanupProbeMetadataForTest(data: ArrayBuffer | Uint8Array | number[]) {
        const input = Array.isArray(data) ? Uint8Array.from(data) : data;
        return probeCleanupAudioMetadata(input);
    }

    audioCleanupValidateForTest(input: any = {}) {
        const caps = resolveCleanupCapabilities(!!input.mobile);
        try {
            if (input.bytes !== undefined) validateCleanupSourceBytes(Number(input.bytes), caps);
            if (input.metadata !== undefined) validateCleanupMetadata(input.metadata, caps);
            if (input.decoded !== undefined) {
                validateDecodedCleanupAudio(Number(input.decoded.duration), Number(input.decoded.frames), Number(input.decoded.channels), caps);
            }
            return {ok: true};
        } catch (e: any) {
            return {ok: false, error: e?.message || String(e)};
        }
    }

    async audioCleanupSegmentedDspForTest(
        sampleRate: number,
        channels: number[][],
        config: AudioCleanupConfigInput = {},
        options: CleanupSegmentOptions = {},
    ) {
        const result = await runAudioCleanupBufferDsp(
            {sampleRate, channels: (channels || []).map(ch => Float32Array.from((ch || []).map(Number)))},
            config,
            options,
        );
        return {
            sampleRate: result.sampleRate,
            channels: result.channels.length,
            frames: result.channels[0]?.length || 0,
            samples: result.channels.map(ch => Array.from(ch)),
        };
    }

    // 测试/脚本用:笔记内转写行拆分/合并纯函数与准备（0.6.320）
    audioNoteTranscriptParseForTest(line: string, notePath?: string) {
        return parseNoteTranscriptLineImpl(line, 0, notePath);
    }

    audioNoteTranscriptParseAllForTest(markdown: string, notePath?: string) {
        return parseNoteTranscriptLinesImpl(markdown, notePath);
    }

    audioNoteTranscriptMatchForTest(line: string, doc: any, notePath?: string) {
        const parsed = parseNoteTranscriptLineImpl(line, 0, notePath);
        if (!parsed) return null;
        return locateNoteLineSegmentsImpl(parsed, doc);
    }

    audioNoteTranscriptSplitTextsForTest(line: string, start: number, end: number, notePath?: string) {
        const parsed = parseNoteTranscriptLineImpl(line, 0, notePath);
        if (!parsed) return null;
        return splitTextsAtSelectionImpl(parsed, start, end);
    }

    audioNoteTranscriptSplitTimesForTest(texts: any, lineStart: number, lineEnd: number) {
        const est = estimateNoteSplitTimesImpl(lineStart, lineEnd, texts);
        return {
            ...est,
            problem: noteSplitTimesProblemImpl(texts, lineStart, lineEnd, est.start, est.end),
            problemInverted: noteSplitTimesProblemImpl(texts, lineStart, lineEnd, est.end, est.start),
        };
    }

    audioNoteTranscriptRenderForTest(line: string, start: number, speaker: string, text: string, notePath?: string) {
        const parsed = parseNoteTranscriptLineImpl(line, 0, notePath);
        if (!parsed) return null;
        return renderNoteTranscriptLineImpl(parsed, start, speaker, text);
    }

    audioNoteTranscriptReplaceForTest(markdown: string, startLine: number, endLine: number, replacement: string[]) {
        return replaceNoteLineRangeImpl(markdown, startLine, endLine, replacement);
    }

    audioNoteTranscriptMergeIndexesForTest(markdown: string, start: number, end: number) {
        return mergeSelectionLineIndexesImpl(markdown, start, end);
    }

    audioNoteTranscriptResolveAudioForTest(target: string, notePath?: string) {
        return resolveNoteAudioLinkTargetImpl(target, notePath);
    }

    audioNoteTranscriptParseTimeForTest(text: string) {
        return parseNoteTimecodeImpl(text);
    }

    async audioNoteTranscriptPrepareSplitForTest(selection?: any) {
        const res = await prepareNoteTranscriptSplitImpl(this, selection);
        if (!res.ok) return res;
        return {
            ok: true,
            plan: {
                notePath: res.plan.notePath,
                line: res.plan.line,
                audioPath: res.plan.audioPath,
                texts: res.plan.texts,
                lineStart: res.plan.lineStart,
                lineEnd: res.plan.lineEnd,
                estimatedStart: res.plan.estimatedStart,
                estimatedEnd: res.plan.estimatedEnd,
                speakers: res.plan.speakers,
                originalSpeaker: res.plan.originalSpeaker,
                docFound: res.plan.docFound,
                span: res.plan.span,
                keptFiles: res.plan.keptFiles,
            },
        };
    }

    async audioNoteTranscriptPrepareMergeForTest(selection?: any) {
        const res = await prepareNoteTranscriptMergeImpl(this, selection);
        if (!res.ok) return res;
        return {
            ok: true,
            plan: {
                notePath: res.plan.notePath,
                rows: res.plan.rows,
                startLine: res.plan.startLine,
                endLine: res.plan.endLine,
                audioPath: res.plan.audioPath,
                mergedText: res.plan.mergedText,
                start: res.plan.start,
                end: res.plan.end,
                speakers: res.plan.speakers,
                docFound: res.plan.docFound,
                span: res.plan.span,
                keptFiles: res.plan.keptFiles,
            },
        };
    }

    audioNoteTranscriptDescribeForTest(kind: "split" | "merge", outcome: any, extra?: any) {
        return describeNoteTranscriptEditOutcomeImpl(kind, outcome, extra);
    }

    // 测试/脚本用:音频文件信息与系统诊断（0.6.320）
    audioFileInfoParseWavForTest(bytes: ArrayBuffer | Uint8Array | number[]) {
        const data = Array.isArray(bytes) ? Uint8Array.from(bytes) : bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        return parseWavHeaderInfoImpl(data);
    }

    inferAudioFileContainerForTest(path: string) {
        return inferAudioContainerAndCodecImpl(path);
    }

    formatAudioFileInfoForTest(info: any) {
        return formatAudioFileInfoImpl(info);
    }

    async inspectAudioFileForTest(path: string) {
        const info = await inspectAudioFileImpl(this, path);
        return {info, markdown: formatAudioFileInfoImpl(info)};
    }

    async collectAudioDiagnosticsForTest() {
        const report = await collectAudioDiagnosticsImpl(this);
        return {report, markdown: formatAudioDiagnosticsImpl(report)};
    }

    audioDiagnosticsSystemAudioLabelForTest(label: string) {
        return looksLikeSystemAudioLabelImpl(label);
    }

    // ===== 更新说明测试/脚本钩子 =====
    releaseNotesForTest() {
        return {
            current: currentPluginVersion(this),
            notes: RELEASE_NOTES.map(note => ({...note})),
            setting: {
                showReleaseNotesOnUpdate: this.config?.showReleaseNotesOnUpdate !== false,
                lastAnnouncedVersion: this.config?.lastAnnouncedVersion || "",
            },
        };
    }

    releaseNotesSinceForTest(previous: string, current: string = currentPluginVersion(this)) {
        return collectReleaseNotesSince(previous, current, RELEASE_NOTES).map(note => note.version);
    }

    releaseNotesAllForTest(maxVersions = 10) {
        return collectAllReleaseNotes(RELEASE_NOTES, maxVersions).map(note => note.version);
    }

    releaseNotesCompareForTest(a: string, b: string) {
        return compareReleaseNoteVersions(a, b);
    }

    shouldAnnounceReleaseNotesForTest(previous: string, current: string) {
        return shouldAnnounceReleaseNotes(previous, current);
    }

    releaseNotesSortForTest(notes: ReleaseNote[]) {
        return sortReleaseNotes(notes || []);
    }

    renderReleaseNotesHtmlForTest(markdown: string) {
        return renderReleaseNotesHtml(markdown);
    }

    formatReleaseNotesTextForTest(notes?: ReleaseNote[]) {
        return formatReleaseNotesPlainText(notes || collectAllReleaseNotes(RELEASE_NOTES));
    }

    openReleaseNotesForTest(scope: "all" | "update" = "all") {
        this.openReleaseNotes(scope);
        return true;
    }

    async setReleaseNotesStateForTest(lastAnnouncedVersion: string, showOnUpdate: boolean = true) {
        this.config.lastAnnouncedVersion = String(lastAnnouncedVersion || "");
        this.config.showReleaseNotesOnUpdate = showOnUpdate !== false;
        await saveConfig(this, this.config);
        if (this.releaseNotesUpdateInput) this.releaseNotesUpdateInput.checked = showOnUpdate !== false;
        return {
            showReleaseNotesOnUpdate: this.config.showReleaseNotesOnUpdate !== false,
            lastAnnouncedVersion: this.config.lastAnnouncedVersion,
        };
    }

    async maybeShowReleaseNotesOnUpdateForTest() {
        await this.maybeShowReleaseNotesOnUpdate();
        return this.config?.lastAnnouncedVersion || "";
    }

    // ===== 快速口述润色档案测试/脚本钩子 =====
    quickNoteDefaultConfigForTest() {
        return {...DEFAULT_QUICKNOTE_CONFIG, profiles: []};
    }

    quickNoteNormalizeConfigForTest(input: any) {
        return normalizeQuickNoteConfig(input);
    }

    quickNoteUpsertProfileForTest(config: QuickNoteConfig, input: {id?: string; name: string; prompt: string}) {
        return upsertQuickNoteProfileImpl(config, input);
    }

    quickNoteDeleteProfileForTest(config: QuickNoteConfig, profileId: string) {
        return deleteQuickNoteProfileImpl(config, profileId);
    }

    quickNoteSelectProfileForTest(config: QuickNoteConfig, profileId: string) {
        return selectQuickNoteProfileImpl(config, profileId);
    }

    quickNoteResolveProfileForTest(config: QuickNoteConfig, profileId?: string) {
        return resolveQuickNoteProfileImpl(config, profileId);
    }

    quickNoteMigrateLegacyForTest(config: QuickNoteConfig, legacyEnabled: boolean) {
        return migrateLegacyQuickNoteRewriteImpl(config, legacyEnabled);
    }

    quickNoteInstructionForTest(profile: any) {
        return buildQuickNoteRewriteInstruction(profile);
    }

    async quickNoteLoadConfigForTest() {
        return await loadQuickNoteConfigImpl(this);
    }

    async quickNoteSaveConfigForTest(config: QuickNoteConfig) {
        await saveQuickNoteConfigImpl(this, config);
        return await loadQuickNoteConfigImpl(this);
    }
    quickNoteSetSourceForTest(config: QuickNoteConfig, profileId: string, sourcePath: string) {
        return setQuickNoteProfileSourceImpl(config, profileId, sourcePath);
    }
    async quickNoteSyncNotesForTest(config: QuickNoteConfig) {
        return await syncQuickNoteProfileNotesImpl(config);
    }
    async quickNoteResolveForRunForTest(profile: any) {
        return await resolveQuickNoteProfileForRunImpl(profile);
    }
    audioQuickNoteSettingsForTest(patch: Partial<AudioTranscribeSettings>) {
        const settings = normalizeAudioTranscribeSettings(patch);
        return {
            effective: quickNoteTranscribeSettings(settings),
            description: describeQuickNoteTranscriptionSettings(settings),
        };
    }
    profileNoteHelpersForTest(raw: string) {
        return {normalized: normalizeProfileSourcePath(raw), body: profileNoteBody(raw)};
    }
    audioVoxtralDefaultsForTest() {
        return {
            engine: AUDIO_TRANSCRIBE_ENGINE_DEFAULTS.voxtral,
            directExtensions: [...VOXTRAL_DIRECT_EXTENSIONS],
        };
    }
    async audioVoxtralUploadForTest(filename: string, bytes: number[]) {
        try {
            const prepared = await prepareVoxtralUpload(filename, new Uint8Array(bytes || []));
            return {
                ok: true,
                filename: prepared.filename,
                type: prepared.type,
                converted: prepared.converted,
                bytesLength: prepared.data.byteLength,
                head: Array.from(prepared.data.slice(0, 4)),
            };
        } catch (e: any) {
            return {ok: false, error: String(e?.message || e)};
        }
    }
    async audioTranscribeBlobForTest(filename: string, bytes: number[], patch: Partial<AudioTranscribeSettings> = {}) {
        const blob = new Blob([new Uint8Array(bytes || [])]);
        const settings = normalizeAudioTranscribeSettings(patch);
        return await transcribeAudioBlob(blob, filename, settings);
    }
    postProcessProfileDefaultConfigForTest() {
        return {version: 1, profiles: [], selected: {}};
    }
    postProcessProfileNormalizeConfigForTest(input: any) {
        return normalizePostProcessProfileConfig(input);
    }
    postProcessProfileUpsertForTest(config: AudioPostProcessProfileConfig, input: any) {
        return upsertPostProcessProfileImpl(config, input);
    }
    postProcessProfileDeleteForTest(config: AudioPostProcessProfileConfig, profileId: string) {
        return deletePostProcessProfileImpl(config, profileId);
    }
    postProcessProfileSelectForTest(config: AudioPostProcessProfileConfig, task: any, profileId: string) {
        return selectPostProcessProfileImpl(config, task, profileId);
    }
    postProcessProfileResolveSelectedForTest(config: AudioPostProcessProfileConfig, task: any) {
        return resolveSelectedPostProcessProfileImpl(config, task);
    }
    postProcessProfileSetSourceForTest(config: AudioPostProcessProfileConfig, profileId: string, sourcePath: string) {
        return setPostProcessProfileSourceImpl(config, profileId, sourcePath);
    }
    postProcessProfileDefaultPromptForTest(task: any) {
        return defaultPostProcessPromptImpl(task);
    }
    async postProcessProfileLoadConfigForTest(): Promise<AudioPostProcessProfileConfig> {
        return await loadPostProcessProfileConfigImpl(this);
    }
    async postProcessProfileSaveConfigForTest(config: AudioPostProcessProfileConfig) {
        return await savePostProcessProfileConfigImpl(this, config);
    }
    async postProcessProfileResolvePromptForTest(task: any, typedFallback = "") {
        return await resolvePostProcessPromptForTaskImpl(this, task, typedFallback);
    }

    // ===== WAV 位深/码率下限测试/脚本钩子 =====
    wavSampleFormatsForTest() {
        return listWavSampleFormats();
    }

    wavHeaderForTest(numChannels: number, sampleRate: number, dataBytes: number, format: string = "int16") {
        const bytes = runCreateWavHeader(numChannels, sampleRate, dataBytes, format);
        return {format: normalizeWavSampleFormat(format), headerSize: bytes.length, bytes: Array.from(bytes)};
    }

    encodeWavForTest(channels: number[][], sampleRate: number, format: string = "int16") {
        const normalized = normalizeWavSampleFormat(format);
        const desc = getWavSampleFormatDescriptor(normalized);
        const arrays = (channels || []).map(ch => Float32Array.from(ch || []));
        const bytes = runEncodeWav(arrays, sampleRate, normalized);
        const frames = arrays[0]?.length || 0;
        return {
            format: normalized,
            desc,
            bytesLength: bytes.length,
            headerSize: bytes.length - frames * Math.max(1, arrays.length) * desc.bytes,
            bytes: Array.from(bytes),
        };
    }

    audioBitrateFloorsForTest() {
        return {
            list: [...AUDIO_ENCODE_BITRATES_KBPS],
            mp3: runAudioBitrateFloor("mp3"),
            aac: runAudioBitrateFloor("aac"),
            m4a: runAudioBitrateFloor("m4a"),
            webm: runAudioBitrateFloor("webm"),
            ogg: runAudioBitrateFloor("ogg"),
            flac: runAudioBitrateFloor("flac"),
            normalized24Mp3: runAudioEncodeBitrate(24000, "mp3"),
            normalized24Aac: runAudioEncodeBitrate(24000, "aac"),
            normalized24Webm: runAudioEncodeBitrate(24000, "webm"),
            normalized8Aac: runAudioEncodeBitrate(8000, "aac"),
            normalized24Flac: runAudioEncodeBitrate(24000, "flac"),
        };
    }

    // 测试/脚本用:转换音频为 WAV(支持声道降混模式与 16/24/32f 位深)
    async convertAudioToWavForTest(audioPath: string, outDir?: string, channelMode: ChannelMode | string = "source", wavFormat: string = "int16") {
        const res = await runAudioConvertWav(audioPath, outDir, channelMode, wavFormat);
        return {ok: true, path: res.path, bytes: res.bytes.length, wavFormat: normalizeWavSampleFormat(wavFormat)};
    }

    // 测试/脚本用:离线转换为 MP3/FLAC/WebM/OGG/M4A/MP4/AAC/WAV(Mediabunny + WebCodecs)
    async convertAudioFormatForTest(
        audioPath: string,
        format: string,
        outDir?: string,
        opts: {channelMode?: ChannelMode | string; bitrate?: number} = {},
    ) {
        const progress: number[] = [];
        const res = await runAudioConvertFormat(audioPath, format, outDir, {
            channelMode: opts.channelMode,
            bitrate: opts.bitrate,
            onProgress: percent => {
                progress.push(percent);
            },
        });
        return {
            ok: true,
            path: res.path,
            bytes: res.bytes.length,
            format: res.format,
            mime: res.mime,
            bitrate: res.bitrate,
            progress,
        };
    }

    // 测试/脚本用:探测离线音频编码能力
    async probeAudioFormatForTest(
        format: string,
        opts: {numberOfChannels?: number; sampleRate?: number; bitrate?: number} = {},
    ) {
        return await runAudioEncodeProbe(format, opts);
    }

    // 测试/脚本用:列出离线音频格式注册表与码率策略
    audioEncodeFormatsForTest() {
        return {
            formats: runAudioEncodeFormats(),
            bitratesKbps: [...AUDIO_ENCODE_BITRATES_KBPS],
            takesBitrate: {
                mp3: runAudioTakesBitrate("mp3"),
                flac: runAudioTakesBitrate("flac"),
                wav: runAudioTakesBitrate("wav"),
                aac: runAudioTakesBitrate("aac"),
            },
            normalizedBitrateMp3: runAudioEncodeBitrate(131400, "mp3"),
            normalizedBitrateFlac: runAudioEncodeBitrate(128000, "flac"),
        };
    }

    // 测试/脚本用:多轨合并音频为 WAV
    async mergeAudioFilesForTest(audioPaths: string[], outDir?: string, opts: {normalize?: boolean; channelMode?: ChannelMode | string; outputName?: string; pans?: number[]; gainsDb?: number[]; stereo?: boolean; wavFormat?: string} = {}) {
        const res = await runAudioMergeFiles(audioPaths, outDir, opts);
        return {ok: true, path: res.path, bytes: res.bytes.length, tracks: res.tracks, sampleRate: res.sampleRate, channels: res.channels};
    }

    // 测试/脚本用:录音增益/声像换算与录制配置读取
    trackGainForTest(db: unknown): {db: number; factor: number} {
        return {db: clampTrackGainDb(db), factor: trackGainFactor(db)};
    }

    trackPanForTest(pan: unknown): {pan: number; left: number; right: number} {
        return {pan: clampTrackPan(pan), ...panGains(pan)};
    }

    trackProcessingForTest(mode: unknown, sessionWide?: Partial<AudioProcessingConstraints>): AudioProcessingConstraints {
        return {...trackProcessingConstraints(mode, {
            noiseSuppression: sessionWide?.noiseSuppression !== false,
            echoCancellation: sessionWide?.echoCancellation !== false,
            autoGainControl: sessionWide?.autoGainControl !== false,
        })};
    }

    analyzeChannelBalanceForTest(left: number[], right: number[], options: any = {}): any {
        return analyzeChannelBalance([Float32Array.from(left), Float32Array.from(right)], options);
    }

    async getMediaJournalConfigForTest(): Promise<any> {
        return await (this as any).loadData("media-journal.json");
    }

    // 测试/脚本用:读取/写入转写设置
    async getAudioTranscribeSettingsForTest(): Promise<AudioTranscribeSettings> {
        return await loadAudioTranscribeSettings(this);
    }

    async saveAudioTranscribeSettingsForTest(settings: Partial<AudioTranscribeSettings>) {
        return await saveAudioTranscribeSettings(this, settings as AudioTranscribeSettings);
    }
    async resolveAudioDictionaryForTest(patch: Partial<AudioTranscribeSettings>) {
        const settings = normalizeAudioTranscribeSettings(patch);
        return await resolveTranscriptionDictionary(this, settings);
    }

    // 测试/脚本用:分片转写规划与 chunkMb 规范化
    audioChunkSecondsForTest(chunkMb: number): number {
        return secondsWithinChunkBytes(chunkMb);
    }

    audioPlanTranscriptionChunksForTest(totalSeconds: number, chunkMb: number) {
        return planTranscriptionChunks(totalSeconds, secondsWithinChunkBytes(chunkMb));
    }

    normalizeAudioChunkMbForTest(raw: unknown): number {
        return normalizeTranscribeChunkMb(raw);
    }

    // 测试/脚本用:自定义词典偏置（解析/按引擎限额规划/提示）
    audioDictionaryBiasForTest(engine: TranscribeEngineId, model: string, rawOrTerms: string | string[]) {
        const terms = Array.isArray(rawOrTerms) ? parseDictionary(rawOrTerms.join("\n")) : parseDictionary(rawOrTerms);
        const plan = planDictionaryBias(engine, model, terms);
        return {
            terms,
            applied: [...plan.applied],
            omitted: [...plan.omitted],
            reason: plan.reason || "",
            mechanism: plan.mechanism || "",
            request: {
                prompt: plan.request.prompt || "",
                keyterms: [...(plan.request.keyterms || [])],
            },
            warning: describeDictionaryOmission(plan) || "",
        };
    }

    // 测试/脚本用:两遍转写上下文解析/偏置规划/长度与语言保护
    audioAdvancedContextForTest(
        extractionReply: string,
        sentenceReply: string,
        draft: string,
        glossary: string[] = [],
    ): GeneratedContext | null {
        const context = buildContextFromExtractionReply(extractionReply, draft, glossary);
        if (!context) return null;
        context.promptSentence = finalizeContextSentence(sentenceReply, context);
        return context;
    }

    audioAdvancedPlanForTest(engine: TranscribeEngineId, context: GeneratedContext) {
        const plan = planAdvancedBias(engine, context);
        return {prompt: plan.prompt || "", keyterms: [...(plan.keyterms || [])]};
    }

    audioAdvancedSafeguardsForTest(baseText: string, secondText: string, minRatio: unknown, baseLang?: string, secondLang?: string) {
        return {
            normalizedMinRatio: normalizeAdvancedMinRatio(minRatio),
            meetsLength: meetsLengthSafeguard(baseText, secondText, Number(minRatio)),
            keepsLanguage: keepsDetectedLanguage(baseLang, secondLang),
            willRunForOpenAi: advancedTwoPassWillRun({advancedEnabled: true, engine: "openai", model: "whisper-1"}),
            willRunForDeepgramWhisper: advancedTwoPassWillRun({advancedEnabled: true, engine: "deepgram", model: "whisper-large"}),
        };
    }

    // 测试/脚本用:费用估算、格式化与会话成本累计
    audioCostEstimateForTest(settingsPatch: Partial<AudioTranscribeSettings>, durationSeconds: number | null, options: CostEstimateOptions = {}) {
        const settings = normalizeAudioTranscribeSettings(settingsPatch);
        const estimate = buildCostEstimate(settings, durationSeconds, options);
        return {estimate, text: formatCostEstimate(estimate)};
    }

    audioCostFromResultsForTest(
        settingsPatch: Partial<AudioTranscribeSettings>,
        results: Array<{engine: "openai" | "deepgram" | "gemini"; model: string; language: string; text: string; segments: any[]; duration?: number; raw?: any}>,
        durationSeconds: number | null,
        attemptedPasses?: number,
    ) {
        const settings = normalizeAudioTranscribeSettings(settingsPatch);
        return costFromTranscriptResults(settings, results as any, durationSeconds, attemptedPasses);
    }

    audioUsageFromResultForTest(result: {engine: "openai" | "deepgram" | "gemini" | "voxtral"; model: string; language: string; text: string; segments: any[]; duration?: number; raw?: any}): TranscribeUsage {
        return usageFromTranscriptResult(result as any);
    }

    audioLlmCostForTest(model: string, inputTokens: number, outputTokens: number): number | null {
        return llmCostFromTokens(model, inputTokens, outputTokens);
    }

    getAudioTranscriptionCostSummaryForTest() {
        const summary = sharedTranscriptionCostTracker.summary();
        return {summary, text: formatSessionCostSummary(summary)};
    }

    resetAudioTranscriptionCostTrackerForTest(): void {
        resetSharedTranscriptionCostTracker();
    }

    // 测试/脚本用:LLM 后处理提示词、翻译分块/解析/映射、设置归一化与输出文件读取
    audioPostProcessPromptForTest(text: string, options: PostProcessPromptOptions) {
        return buildPostProcessPrompt(text, options);
    }

    audioTranslationChunksForTest(segments: PostProcessSegment[], maxTokens: number, indexes?: number[]) {
        return planTranslationChunks(segments, maxTokens, indexes);
    }

    audioParseTranslationForTest(reply: string, expectedIndexes?: number[]) {
        return parseTranslationReply(reply, expectedIndexes);
    }

    audioTranslateSegmentsForTest(segments: PostProcessSegment[], translations: Record<number, string>) {
        return applyTranslationToSegments(segments, translations);
    }

    audioPostProcessSettingsForTest(patch: Partial<AudioTranscribeSettings>) {
        const settings = normalizeAudioTranscribeSettings(patch);
        return {
            postProcessEnabled: settings.postProcessEnabled,
            postProcessTask: settings.postProcessTask,
            llmSummary: settings.llmSummary,
            effectiveTask: effectivePostProcessTask(settings),
            targetLanguage: normalizeTranslateTargetLanguage(settings.postProcessTargetLanguage),
            llmMaxTokens: normalizeLlmMaxTokens(settings.llmMaxTokens),
            defaults: {
                cleanupPrompt: settings.llmCleanupPrompt,
                summaryPrompt: settings.llmSummaryPrompt,
                translatePrompt: settings.llmTranslatePrompt,
                customPrompt: settings.llmCustomPrompt,
            },
            targetLanguageRaw: settings.postProcessTargetLanguage,
        };
    }

    async audioReadOutputForTest(path: string): Promise<string> {
        return readTextFile(path);
    }

    // 测试/脚本用:转写编辑模型（解析/时间码/拆分/合并/说话人/序列化/回写）
    parseTranscriptDocumentForTest(content: string, path: string | null, audioPath: string): AudioTranscriptDocument {
        return parseTranscriptDocumentImpl(content, path, audioPath);
    }

    validateTranscriptSegmentsForTest(segments: TranscriptEditSegment[]): string | null {
        return validateTranscriptSegmentsImpl(segments);
    }

    parseTranscriptEditableTimeForTest(raw: unknown): number | null {
        return parseTranscriptEditableTimeImpl(raw);
    }

    formatTranscriptEditableTimeForTest(seconds: number): string {
        return formatTranscriptEditableTimeImpl(seconds);
    }

    cutTranscriptTextForTest(text: string, start: number, end: number): TranscriptSplitTexts {
        return cutTranscriptTextImpl(text, start, end);
    }

    estimateTranscriptSplitTimesForTest(segment: TranscriptEditSegment, texts: TranscriptSplitTexts): TranscriptSplitTimes {
        return estimateSegmentSplitTimesImpl(segment, texts);
    }

    splitTranscriptProblemForTest(segment: TranscriptEditSegment, texts: TranscriptSplitTexts, times: TranscriptSplitTimes): string | null {
        return splitSegmentProblemImpl(segment, texts, times);
    }

    buildTranscriptSplitPiecesForTest(
        segment: TranscriptEditSegment,
        texts: TranscriptSplitTexts,
        times: TranscriptSplitTimes,
        speakers: {before?: string; selected?: string; after?: string} = {},
    ): TranscriptEditSegment[] {
        return buildSegmentSplitPiecesImpl(segment, texts, times, speakers);
    }

    mergeTranscriptSegmentsForTest(segments: TranscriptEditSegment[], indexes: number[], speakerOverride?: string) {
        return mergeTranscriptSegmentsImpl(segments, indexes, speakerOverride);
    }

    collectSpeakerSummariesForTest(segments: TranscriptEditSegment[]) {
        return collectSpeakerSummariesImpl(segments);
    }

    speakerPreviewRangeForTest(firstStart: number | undefined, firstEnd?: number) {
        return speakerPreviewRangeImpl(firstStart, firstEnd);
    }

    validateSpeakerRenameForTest(entries: SpeakerNameEntry[]) {
        return validateSpeakerRenameImpl(entries);
    }

    renameSpeakersInSegmentsForTest(segments: TranscriptEditSegment[], entries: SpeakerNameEntry[]): TranscriptEditSegment[] {
        return renameSpeakersInSegmentsImpl(segments, entries);
    }

    serializeTranscriptDocumentForTest(doc: AudioTranscriptDocument, format: AudioTranscriptDocument["format"]): string {
        return serializeTranscriptDocumentImpl(doc, format);
    }

    async transcriptDocumentFromResultForTest(audioPath: string, res: TranscribeFileResult): Promise<AudioTranscriptDocument> {
        return transcriptDocumentFromResultImpl(audioPath, res);
    }

    async listTranscriptCandidatesForTest(audioPath: string, settings?: Partial<AudioTranscribeSettings>): Promise<string[]> {
        return await listTranscriptCandidatesImpl(audioPath, settings as any);
    }

    async loadTranscriptDocumentForTest(audioPath: string) {
        const res = await loadTranscriptDocumentImpl(this, audioPath);
        return {found: res.found, document: res.document, candidates: res.candidates};
    }

    async saveTranscriptDocumentForTest(doc: AudioTranscriptDocument, options: TranscriptSaveOptions = {}) {
        return await saveTranscriptDocumentImpl(this, doc, options);
    }

    // 测试/脚本用:读取/写入 AI 章节设置（指引配置、选中项、章节模型）
    async getAudioChapterSettingsForTest(): Promise<AudioChapterSettings> {
        return await loadAudioChapterSettings(this);
    }

    async saveAudioChapterSettingsForTest(settings: AudioChapterSettings): Promise<AudioChapterSettings> {
        return await saveAudioChapterSettings(this, settings);
    }

    async saveChapterProfileForTest(input: {id?: string; name: string; guidance: string; sourcePath?: string}) {
        const current = await loadAudioChapterSettings(this);
        const result = upsertChapterProfile(current, input);
        const selectedProfileId = input.id ? current.selectedProfileId : result.profile.id;
        return await saveAudioChapterSettings(this, {...result.settings, selectedProfileId});
    }

    async deleteChapterProfileForTest(id: string) {
        const current = await loadAudioChapterSettings(this);
        return await saveAudioChapterSettings(this, removeChapterProfile(current, id));
    }

    async setChapterProfileSourceForTest(id: string, sourcePath: string) {
        const current = await loadAudioChapterSettings(this);
        const result = setChapterProfileSource(current, id, sourcePath);
        if (!result.ok) return result;
        return {ok: true, settings: await saveAudioChapterSettings(this, result.settings)};
    }

    async syncChapterProfileNotesForTest() {
        const current = await loadAudioChapterSettings(this);
        const synced = await syncChapterProfileNotes(current);
        if (synced.changed) {
            try {
                synced.settings = await saveAudioChapterSettings(this, synced.settings);
            } catch {
                // 保留内存结果
            }
        }
        return synced;
    }

    async resolveChapterGuidanceForRunForTest() {
        const current = await loadAudioChapterSettings(this);
        return await resolveChapterGuidanceForRun(current);
    }

    // 测试/脚本用:直接执行一次章节生成（带转写则用内存转写，否则读同名转写文件）
    async generateChaptersForMediaForTest(
        audioPath: string,
        options: Partial<Omit<MediaChapterJob, "plugin" | "audioPath">> = {},
    ): Promise<MediaChapterOutcome> {
        return await generateChaptersForMedia(this, {audioPath, ...options});
    }

    // 测试/脚本用:通过自动章节队列执行一次生成并等待结果
    async enqueueAutoChapterGenerationForTest(
        audioPath: string,
        options: Partial<Omit<MediaChapterJob, "plugin" | "audioPath">> = {},
    ): Promise<MediaChapterOutcome> {
        return await enqueueAutoChapterGeneration(this, {audioPath, ...options});
    }

    getAutoChapterQueueStatusForTest() {
        return getAutoChapterQueueStatus();
    }

    async waitForAutoChapterQueueForTest(timeoutMs = 30_000) {
        return await waitForAutoChapterQueueIdle(timeoutMs);
    }

    // 文件树/脚本用:在只读 PDF 页签中打开
    openPdf(path: string): void {
        openPdfTab(this as any, path);
    }

    // 命令/脚本用:打开外观变量编辑器
    openStyleSettings(): void {
        if (this.settingsPanel) {
            this.settingsPanel.openPage("appearanceStyle");
            return;
        }
        openStyleSettingsDialog();
    }

    // 命令/脚本用:打开 AI 对话
    openAiChat(): void {
        openAiChatDialog(this as any);
    }

    // 命令/脚本用:打开 AI 知识库检索页签
    openAiRagSearch(options?: {onInsert?: (text: string) => void; initialQuery?: string}): void {
        openAiRagSearchDialog(this as any, options || {});
    }

    // 命令/脚本用:打开联网搜索设置
    openWebSearchSettings(): void {
        openAiWebSearchDialog();
    }

    // 命令/脚本用:打开 AI 模型管理(Provider 下挂多模型/默认对话与识图)
    openModelManager() {
        return openModelManagerDialog(this as any);
    }

    // 命令/脚本用:打开 AI 工作流管理与运行面板
    openWorkflowManager(): void {
        openAiWorkflowDialog(this as any);
    }

    // 命令/脚本用:打开 MCP 服务器管理面板
    openMcpServers(): void {
        openMcpServersDialog(this as any);
    }

    // 脚本/测试用:AI 对话的本地笔记关键词检索
    retrieveAiContext(query: string): Promise<Array<{path: string; score: number; snippet: string}>> {
        return retrieveRelevantNotes(query);
    }

    // 脚本/测试用:本地 RAG 索引同步/配置/检索/分块上下文
    async syncAiRagIndexForTest(config?: Record<string, any>, profile?: string) {
        const current = await loadAiRagConfig(profile);
        const saved = await saveAiRagConfig(normalizeAiRagConfig({...current, ...(config || {})}), profile);
        return syncAiRagIndex({config: saved, plugin: this as any, profile});
    }

    async clearAiRagIndexForTest(profile?: string): Promise<void> {
        await clearAiRagIndex(profile);
    }

    async getAiRagStatusForTest(profile?: string) {
        return getAiRagStatus(profile);
    }

    async searchAiRagForTest(query: string, options: {limit?: number; scoreThreshold?: number; hybrid?: boolean; keywordFilter?: string; config?: Record<string, any>; decisionConfig?: any; searchUntilFound?: boolean; fetchImpl?: typeof fetch; profile?: string} = {}) {
        const config = options.config ? normalizeAiRagConfig(options.config) : undefined;
        return searchLocalRag(query, {
            config,
            limit: options.limit,
            scoreThreshold: options.scoreThreshold,
            hybrid: options.hybrid,
            keywordFilter: options.keywordFilter,
            decisionConfig: options.decisionConfig,
            searchUntilFound: options.searchUntilFound,
            fetchImpl: options.fetchImpl,
            plugin: this as any,
            profile: options.profile,
        });
    }

    async searchAiRagKeywordForTest(query: string, limit = 10, profile?: string) {
        return searchLocalRagKeyword(query, limit, {profile});
    }

    async getAiRagChunkForTest(path: string, chunkIndex: number, profile?: string) {
        return getRagChunkContext(path, chunkIndex, profile);
    }

    async aiRagProfileHelpersForTest() {
        const aiRagMod = await import("./utils/ai-rag");
        return {
            parseExternalIndexPaths: aiRagMod.parseExternalIndexPaths,
            loadExternalRagPackFromDir: aiRagMod.loadExternalRagPackFromDir,
            exportRagIndexToExternalDir: aiRagMod.exportRagIndexToExternalDir,
            normalizeAiRagProfileName,
            listAiRagProfiles,
            getActiveAiRagProfile,
            createAiRagProfile,
            setActiveAiRagProfile,
            renameAiRagProfile,
            deleteAiRagProfile,
            loadAiRagConfig,
            saveAiRagConfig,
            embedRagTexts,
            embedRagQuery,
            isGeminiMultimodalEmbeddingModel,
            useRagMultimodalIndex,
            resolveRagEmbeddingModel,
            searchLocalRag,
        };
    }

    async runAiRagSearchToolForTest(query: string) {
        const config = await loadAiRagConfig();
        const runner = createRagSearchRunner(
            (q, topK) => searchLocalRag(q, {config, limit: topK, plugin: this as any}),
            undefined,
            config.topK,
            {
                decisionEnabled: config.decisionMode !== "off",
                searchUntilFound: config.searchUntilFound,
            },
        );
        return {systemPrompt: runner.systemPrompt, result: await runner.run({query})};
    }

    async ragDecisionHelpersForTest() {
        const mod = await import("./utils/rag-decision");
        const aiRag = await import("./utils/ai-rag");
        return {
            constants: {
                openRouterUrl: mod.OPENROUTER_DECISIONS_URL,
                typeSafeUrl: mod.TYPESAFE_DECISIONS_URL,
                geminiUrl: mod.GEMINI_DECISIONS_URL,
                jevModel: mod.JEV_MODEL,
                typeSafeModel: mod.TYPESAFE_JEV_MODEL,
                geminiModel: mod.GEMINI_DECISION_MODEL,
                rubricVersion: mod.JEV_RERANK_RUBRIC_VERSION,
                timeoutMs: mod.JEV_RERANK_TIMEOUT_MS,
            },
            resolveRagDecisionConfig: mod.resolveRagDecisionConfig,
            getRagDecisionModels: mod.getRagDecisionModels,
            getJevRagMode: mod.getJevRagMode,
            buildRagDecisionRequest: mod.buildRagDecisionRequest,
            buildGeminiRagDecisionRequest: mod.buildGeminiRagDecisionRequest,
            parseRagDecisionScores: mod.parseRagDecisionScores,
            retryDelayMs: mod.retryDelayMs,
            rerankRagResultsWithDecision: mod.rerankRagResultsWithDecision,
            selectRagResultsUntilFound: mod.selectRagResultsUntilFound,
            clearJevRerankCache: mod.clearJevRerankCache,
            loadAiRagDecisionConfig: aiRag.loadAiRagDecisionConfig,
            normalizeAiRagConfig: aiRag.normalizeAiRagConfig,
            searchLocalRag: aiRag.searchLocalRag,
            listRagSourceFiles: aiRag.listRagSourceFiles,
            resolveRagDecisionImages: aiRag.resolveRagDecisionImages,
        };
    }

    openAiRagSearchForTest(options?: {onInsert?: (text: string) => void; initialQuery?: string}) {
        return openAiRagSearchDialog(this as any, options || {});
    }

    // 脚本/测试用:联网搜索配置、解析与受控搜索
    async loadWebSearchConfigForTest() {
        return loadAiWebSearchConfig();
    }

    async saveWebSearchConfigForTest(config: Record<string, any>) {
        return saveAiWebSearchConfig(normalizeAiWebSearchConfig(config));
    }

    async searchWebConfiguredForTest(query: string, max = 5, config?: Record<string, any>) {
        return searchWebConfigured(query, max, config ? normalizeAiWebSearchConfig(config) : undefined);
    }

    webSearchModeResolveForTest(raw: Record<string, any>) {
        const config = normalizeAiWebSearchConfig(raw || {});
        return {
            config,
            mode: resolveAiWebSearchMode(config),
            externalProvider: resolveAiWebSearchExternalProvider(config),
        };
    }

    // 测试/诊断用:联网搜索显式代理覆盖与受控文本请求（不改变持久化配置）
    setWebSearchProxyForTest(proxyUrl: string, proxyBypass = "", proxyTls: {proxyCaPath?: string; proxyClientCertPath?: string; proxyClientKeyPath?: string} = {}): void {
        setWebSearchProxyOverrideForTest(proxyUrl, proxyBypass, proxyTls);
    }

    resolveWebSearchProxyForTest() {
        return resolveWebSearchProxy();
    }

    requestTextSmartForTest(url: string, opts?: {method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number}) {
        return requestTextSmart(url, opts || {});
    }

    parseTavilyForTest(data: any, max = 5) {
        return parseTavilyResponse(data, max);
    }

    parseBraveForTest(data: any, max = 5) {
        return parseBraveResponse(data, max);
    }

    openWebSearchSettingsForTest() {
        return openAiWebSearchDialog();
    }

    // 命令/脚本用:打开库变更日志
    openVaultLog(): void {
        void openVaultLogDialog(this as any);
    }

    // 命令/脚本用:打开代码符号搜索
    openCodeSymbols(): void {
        void openCodeSymbolSearchDialog(this as any);
    }

    // 命令/脚本用:打开代码项目导入对话框
    importCodeProject(): void {
        void openCodeProjectImportDialog(this as any);
    }

    // 语音功能面板(悬浮播放条/命令/维护中心共用入口)
    openVoicePanel(): void {
        openVoiceDialog(this as any);
    }

    openMetaBindFields(): void {
        void openMetaBindDialog(this as any);
    }

    // 维护运营中心(库记录/快照/巡检/诊断/语音统一入口)
    openMaintenanceCenter(): void {
        openMaintenanceCenterDialog(this as any);
    }

    openMaintenanceOps(tab: MaintenanceOpsTab = "overview"): void {
        openMaintenanceOpsDialog(this as any, tab);
    }

    runtimeWatchdogSnapshot(): any {
        return getRuntimeWatchdogSnapshot(this);
    }

    evaluateTableFormulasInEditor(): any {
        const view = getActiveCm6View();
        if (!view) return {found: false, ok: false, applied: 0, errors: ["未找到 Markdown 编辑器"], message: "未找到 Markdown 编辑器"};
        return tableEvaluateFormulas(view);
    }

    async scanSyncConflictCopies(dirs?: string[]): Promise<any> {
        const targets = dirs && dirs.length
            ? dirs.map(dir => ({dir, recursive: true, maxDepth: 3}))
            : await defaultSyncConflictTargets((this as any).name);
        return scanSyncConflictTargets(targets);
    }

    async cleanupSyncConflictCopies(dirs?: string[]): Promise<any> {
        const targets = dirs && dirs.length
            ? dirs.map(dir => ({dir, recursive: true, maxDepth: 3}))
            : await defaultSyncConflictTargets((this as any).name);
        return cleanupSyncConflictTargets(targets);
    }

    async maintenanceBackupNow(): Promise<any> {
        try {
            const snap = await createMaintenanceSnapshot(this as any, "手动快照");
            showMessage(`配置快照已创建：${snap.name}（${formatBytes(snap.bytes)}，${snap.entries.length} 个文件）`, 4000, "info");
            return snap;
        } catch (e) {
            showMessage(`创建配置快照失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
            return null;
        }
    }

    async maintenanceVerifyLatest(): Promise<any> {
        try {
            const snaps = await listMaintenanceSnapshots(this as any);
            if (!snaps.length) {
                showMessage("还没有可校验的配置快照", 3000, "info");
                return null;
            }
            const res = await verifyMaintenanceSnapshot(snaps[0]);
            const ok = !res.missing && !res.mismatch;
            showMessage(ok
                ? `配置快照校验通过（${res.checked} 个文件）`
                : `配置快照校验失败：缺失 ${res.missing}，哈希不符 ${res.mismatch}`, ok ? 3500 : 5500, ok ? "info" : "error");
            return res;
        } catch (e) {
            showMessage(`校验配置快照失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
            return null;
        }
    }

    async maintenanceRollbackLatest(confirmFirst = true): Promise<any> {
        try {
            const snaps = await listMaintenanceSnapshots(this as any);
            if (!snaps.length) {
                showMessage("还没有可回滚的配置快照", 3000, "info");
                return null;
            }
            if (confirmFirst && typeof window.confirm === "function" && !window.confirm(`确定回滚到配置快照「${snaps[0].name}」？将先自动备份当前配置。`)) {
                return null;
            }
            const snap = await rollbackLatestMaintenanceSnapshot(this as any);
            showMessage(snap ? `已回滚到 ${snap.name}；请重启思源使配置完全生效` : "没有可回滚的配置快照", 4500, "info");
            return snap;
        } catch (e) {
            showMessage(`回滚配置快照失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
            return null;
        }
    }

    async maintenanceRunPlanNow(): Promise<any> {
        try {
            const res = await runMaintenancePlan(this as any, true);
            const failed = res.failures.length > 0;
            showMessage(failed ? `保养完成，${res.failures.length} 项失败：${res.failures.join("；")}` : `保养完成：${res.result}`,
                failed ? 6000 : 4500, failed ? "error" : "info");
            return res;
        } catch (e) {
            showMessage(`执行保养失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
            return null;
        }
    }

    // 命令/脚本用:语音朗读当前笔记/选区/摘要
    speakCurrentNote(): void {
        void voiceSpeakCurrentNote(this as any);
    }

    speakSelection(): void {
        void voiceSpeakSelection(this as any);
    }

    speakFromCursor(): void {
        void voiceSpeakFromCursor(this as any);
    }

    enqueueCurrentNote(): void {
        void voiceEnqueueCurrentNote(this as any);
    }

    togglePauseSpeaking(): void {
        voiceTogglePause();
    }

    speakCurrentSummary(): void {
        void voiceSpeakCurrentNoteSummarized(this as any);
    }

    stopSpeaking(): void {
        voiceStop();
    }

    // 兼容旧入口
    openAudioRecorder(): void {
        openMediaRecorderDialog(this);
    }

    // 打开音视频播放器 Tab("打开方式"用)
    openMedia(path: string): void {
        void addRecent(this as any, path);
        openMediaTab(this as any, path);
    }

    // 右键「新建思源文档」:文件与文件夹都可发起。名字默认值:
    // 文件 + 「与文件同名」开启 → 文件主名(去扩展名);其余留空由用户填。
    // 创建位置(笔记本/子路径)在设置里配置,见 siyuan-new-doc.ts。
    // 创建成功后:①把来源路径(内核路径补全成真实绝对路径)追加为文档别名;
    // ②mountParent 提供时(虚拟文档树右键)按右键行的显示父链自动挂载。
    openNewSiyuanDocDialog(path: string, isDir: boolean, mountParent?: () => Promise<string | null>, onMounted?: (parentUid: string) => void): void {
        const defaultName = !isDir && this.config?.newDocSameName !== false ? fileBaseName(path) : "";
        void openCreateSiyuanDocDialog(this as any, defaultName, path, mountParent, onMounted);
    }

    /** 文件树右键/局域网面板共用:把本地文件或文件夹发送到已配对设备 */
    openLanSendDialog(path?: string, isDir?: boolean): void {
        openLanSendDialog(this as any, {initialPath: path, isDir});
    }

    /** 局域网临时传送：发送/接收文件，无需配对共享根 */
    openLanTempDialog(tab?: "send" | "receive", initialPaths?: string[]): void {
        openLanTempDialog(this as any, {tab, initialPaths});
    }

    lanTempInfo(): Record<string, any> {
        return {
            receiveEnabled: this.config?.lanTempReceiveEnabled === true,
            autoAccept: this.config?.lanTempAutoAccept === true,
            serverRunning: isLanSyncServerRunning(),
            defaultReceiveDir: defaultLanTempReceiveDir(),
            receiveDir: resolveLanTempReceiveDir(this),
            connectionString: lanTempConnectionString(this),
            supported: lanTempReceiveSupported(),
        };
    }

    /** 一键局域网更新插件:从任务对端下载 .syplugin.zip 并交给本机内核覆盖安装 */
    async lanUpdatePluginFromPeer(taskId?: string): Promise<{version: string; previousVersion: string; updated?: boolean}> {
        return await lanUpdatePluginFromPeer(this as any, taskId);
    }

    /** 仅下载对端插件包(调试/验证用) */
    async lanFetchPluginPackage(taskId?: string): Promise<{version: string; size: number; filename: string}> {
        const tasks = parseLanSyncTasks(this.config?.lanSyncTasks);
        const task = (taskId ? tasks.find(t => t.id === taskId) : null) || tasks.find(t => t.remoteUrl && !String(t.remoteRootId || "").startsWith("agent:")) || tasks[0];
        if (!task) throw new Error("没有可用的局域网任务");
        const pkg = await fetchLanPluginPackage(task);
        return {version: pkg.version, size: pkg.size, filename: pkg.filename};
    }

    lanTempListTransfers(): any[] {
        return listLanTempTransfers();
    }

    lanTempAccept(id: string): any {
        return acceptLanTempTransfer(this as any, id);
    }

    lanTempReject(id: string): any {
        return rejectLanTempTransfer(this as any, id);
    }

    lanTempCancel(id: string): any {
        return cancelLanTempTransfer(this as any, id);
    }

    lanTempClearFinished(): void {
        clearFinishedLanTempTransfers();
    }

    async lanTempPing(baseUrl: string, token?: string): Promise<any> {
        const conn = parseLanTempConnectionString(baseUrl, token || "");
        if (!conn) throw new Error("无法识别临时传送地址");
        return await lanTempPing(conn);
    }

    async lanTempSend(baseUrl: string, token: string, paths: string[], message?: string): Promise<any> {
        const conn = parseLanTempConnectionString(baseUrl, token || "");
        if (!conn) throw new Error("无法识别临时传送地址");
        return await lanTempSendPaths(conn, paths, {message});
    }

    /** 通用差异入口:文本/二进制由 diff-dialog 自动分流 */
    openFileDiffDialog(leftPath: string, rightPath: string): void {
        openFileDiffDialog(leftPath, rightPath);
    }

    /** 文件比较与虚拟文档树查重入口（统一对话框，可选页签） */
    openFileCompareDialog(opts?: {initialTab?: "duplicates" | "compare"; leftPath?: string; rightPath?: string; rootPath?: string}): void {
        openFileCompareDialog(this, opts);
    }

    /** 快捷入口：虚拟文档树重复文件与引用分析 */
    findDuplicateFiles(): void {
        openDuplicateFilesDialog(this);
    }

    // 设置面板用:刷新「新建思源文档」目标笔记本下拉的选项与当前值
    refreshNewDocSettingUI(): void {
        const sel = this.newDocNotebookSelect;
        if (!sel) return;
        // 注意不要因 sel.isConnected 早退:设置行所在页未打开时 select 尚未挂到 DOM,
        // 但元素对象持久存在,照常填充,页打开时即是就绪状态
        const cur = this.config?.newDocNotebook || "";
        void (async () => {
            let list: any[] = [];
            try {
                list = (await lsNotebooks()) || [];
            } catch {
                list = [];
            }
            const open = list.filter((n: any) => n && n.id && !n.closed);
            const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
            sel.innerHTML = open.length
                ? open.map((n: any) => `<option value="${esc(n.id)}">${esc(String(n.name || n.id))}</option>`).join("")
                : `<option value="">(没有已打开的笔记本)</option>`;
            // 配置的笔记本不可用(已删/已关)时落在第一项,不残留无效 value
            sel.value = open.some((n: any) => n.id === cur) ? cur : (open[0]?.id || "");
        })();
    }

    // 打开新标签页(接管顶部「+」后的启动台)
    openStart(): void {
        openStartTab(this as any);
    }

    // 打开日志流(工具栏/命令/设置入口共用;桌面开页签,移动端开浮层)
    openJournals(): void {
        openJournals(this as any);
    }

    // 设置面板用:刷新「日志流」目标笔记本下拉(与新建文档共用笔记本列表,但选择独立)
    refreshJournalSettingUI(): void {
        const sel = this.journalNotebookSelect;
        if (!sel) return;
        const cur = String(this.config?.journalNotebook || "");
        void (async () => {
            let list: any[] = [];
            try {
                list = (await lsNotebooks()) || [];
            } catch {
                list = [];
            }
            const open = list.filter((n: any) => n && n.id && !n.closed);
            const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
            sel.innerHTML = `<option value="">跟随「新建思源文档」笔记本（自动）</option>` + open.map((n: any) => `<option value="${esc(n.id)}">${esc(String(n.name || n.id))}</option>`).join("");
            sel.value = open.some((n: any) => n.id === cur) ? cur : "";
        })();
    }

    // 局域网同步服务端:手动启停(设置保存时自动调用;命令/调试探针也可用)
    async startLanSync(): Promise<void> {
        await startLanSyncServer(this);
    }

    stopLanSync(): void {
        stopLanSyncServer();
    }

    // 设备隧道 agent:手动启停与状态(移动端/桌面端都可)
    startLanSyncAgentTunnel(): void {
        startLanSyncAgent(this);
    }

    stopLanSyncAgentTunnel(): void {
        stopLanSyncAgent();
    }

    lanSyncAgentTunnelStatus(): {state: string; error: string} {
        return lanSyncAgentStatus();
    }

    // 同步执行入口(设置保存后命令面板/自动化/调试探针可用):按任务 id 跑一次同步,
    // 返回可读报告。preview=true 只算差异不动文件；receiveOnlyRevert / overrideRemote 对应
    // 仅拉取「还原本地更改」与仅推送「覆盖对端更改」。
    async runLanSyncTaskById(id: string, preview = false, options?: {
        allowBulkDeletes?: boolean;
        receiveOnlyRevert?: boolean;
        overrideRemote?: boolean;
        choices?: Record<string, SyncPlanChoice>;
        conflictStrategy?: "keep-both" | "smart-merge" | "local-wins" | "remote-wins" | "newer-wins" | "skip";
    }): Promise<string> {
        const task = parseLanSyncTasks(this.config.lanSyncTasks).find(t => t.id === id);
        if (!task) throw new Error(`没有局域网同步任务「${id}」`);
        const report = preview
            ? await previewLanSync(this, task)
            : await runLanSync(this, task, false, undefined, {
                allowBulkDeletes: options?.allowBulkDeletes === true,
                receiveOnlyRevert: options?.receiveOnlyRevert === true,
                overrideRemote: options?.overrideRemote === true,
                choices: options?.choices,
                conflictStrategy: options?.conflictStrategy,
            });
        return formatLanSyncReport(report);
    }

    /** 读取某局域网同步任务上一次运行被批量删除保护挂起的删除项(JSON) */
    async lanSyncHeldDeletions(id: string): Promise<string> {
        return JSON.stringify(await loadLanHeldDeletions(this as any, id));
    }

    /** 用户确认批量删除保护：放行挂起删除并重跑一次同步 */
    async confirmLanSyncBulkDeletes(id: string): Promise<string> {
        return this.runLanSyncTaskById(id, false, {allowBulkDeletes: true});
    }

    /** 当前打开的文档上活跃的局域网实时协作会话状态(JSON) */
    lanCollabStatuses(): string {
        return JSON.stringify(getActiveLanCollabStatuses());
    }

    async lanCollabStopAll(): Promise<void> {
        await stopAllLanCollabSessions();
        await flushLanCollabClientState(this as any);
    }

    /** 立即推进所有局域网实时协作会话一轮（推送待发 + 拉取远端） */
    async lanCollabSyncNow(): Promise<number> {
        const n = await syncLanCollabNow();
        await flushLanCollabClientState(this as any);
        return n;
    }

    /** 调试/诊断:局域网自动同步定时器状态 */
    lanSyncAutoDebug(): string {
        return JSON.stringify(getLanSyncAutoDebug());
    }

    /** 调试/诊断:当前局域网实时监听的任务与错误 */
    lanSyncLiveStatus(): string {
        return JSON.stringify(getLanSyncLiveStatus());
    }

    /** 调试/诊断:按当前配置重启局域网实时监听 */
    restartLanSyncLive(): void {
        startLanSyncLiveSync(this as any);
    }

    /** 调试/诊断:最近局域网实时事件(JSON) */
    lanSyncEvents(): string {
        return JSON.stringify(listLanSyncEvents(200));
    }

    /** 调试/诊断:读取 LiveSync 配置（敏感字段已打码） */
    async livesyncGetConfig(): Promise<string> {
        return JSON.stringify(maskLivesyncSettings(await loadLivesyncConfig()));
    }

    /** 保存 LiveSync 配置（测试/外部调用）并重启运行态 */
    async livesyncSaveConfig(patch: any): Promise<string> {
        const cur = await loadLivesyncConfig();
        const saved = await saveLivesyncConfig({...cur, ...(patch || {})});
        restartLivesyncRuntime(this as any, saved);
        return JSON.stringify(maskLivesyncSettings(saved));
    }

    /** 测试 LiveSync CouchDB 连接（可传临时配置补丁） */
    async livesyncTestConnection(patch?: any): Promise<string> {
        const cur = await loadLivesyncConfig();
        const result = await testLivesyncConnection(patch ? {...cur, ...patch} : cur);
        return JSON.stringify(result);
    }

    /** 立即执行一轮 LiveSync 同步 */
    async livesyncRunNow(trigger = "manual"): Promise<string> {
        const cfg = await loadLivesyncConfig();
        const report = await runLivesyncSync({settings: cfg, trigger});
        return JSON.stringify(report);
    }

    /** LiveSync 运行态摘要 */
    livesyncRuntimeStatus(): string {
        return JSON.stringify(getLivesyncRuntimeStatus());
    }

    /** LiveSync 历史版本列表（不含内容） */
    async livesyncHistory(): Promise<string> {
        return JSON.stringify(await listLivesyncHistory());
    }

    /** 恢复一条 LiveSync 历史版本 */
    async livesyncRestoreHistory(entryId: string): Promise<string> {
        return JSON.stringify(await restoreLivesyncHistory(entryId));
    }

    /** LiveSync 待解决冲突列表 */
    async livesyncConflicts(): Promise<string> {
        return JSON.stringify(await listLivesyncConflicts());
    }

    /** 解决一条 LiveSync 冲突：local / remote / both */
    async livesyncResolveConflict(id: string, choice: "local" | "remote" | "both"): Promise<string> {
        return JSON.stringify(await resolveLivesyncConflict(id, choice));
    }

    /** 导出 LiveSync Setup URI（可选一次性口令加密） */
    async livesyncExportSetupUri(setupPassphrase = ""): Promise<string> {
        const cfg = await loadLivesyncConfig();
        return buildLivesyncSetupUri(cfg, setupPassphrase);
    }

    /** 导入 LiveSync Setup URI 并应用 */
    async livesyncImportSetupUri(uri: string, setupPassphrase = ""): Promise<string> {
        const cfg = await importLivesyncSetupUri(uri, setupPassphrase);
        restartLivesyncRuntime(this as any, cfg);
        return JSON.stringify(maskLivesyncSettings(cfg));
    }

    /** 清空 LiveSync 同步状态与待解决冲突 */
    async livesyncClearState(): Promise<void> {
        await clearLivesyncState();
    }

    /** LiveSync 诊断信息 */
    async livesyncDiagnostics(): Promise<string> {
        return JSON.stringify(await getLivesyncDiagnostics());
    }

    /** 打开局域网同步回收站与版本(OneDrive 记录也会一并显示) */
    openLanSyncRecovery(): void {
        openOdRecoveryDialog(this as any);
    }

    /** 调试/诊断:本机同步版本库(OneDrive/局域网共用),不含内容 */
    async lanSyncVersions(): Promise<string> {
        const entries = await listOdVersions(this);
        return JSON.stringify(entries.map(({dataBase64, ...meta}: any) => meta));
    }

    /** 调试/诊断:删除墓碑列表 */
    async lanSyncTombstones(): Promise<string> {
        return JSON.stringify(await listLanTombstones(this));
    }

    /** 调试/诊断:清空删除墓碑 */
    async clearLanSyncTombstones(): Promise<void> {
        await clearLanTombstones(this);
    }

    /** 当前环境是否支持 AES-GCM 链路加密 */
    lanSyncCryptoSupported(): boolean {
        return lanEncryptionSupported();
    }

    /** 调试/诊断:按 id 删除一条同步版本记录 */
    async removeLanSyncVersion(id: string): Promise<void> {
        await removeOdVersion(this, id);
        await flushOdVersions();
    }

    /** 打开局域网实时事件窗口 */
    openLanSyncEvents(): void {
        openLanSyncEventsDialog();
    }

    /** 调试/诊断:生成局域网同步诊断报告 */
    async lanSyncDiagnostics(): Promise<string> {
        return buildLanSyncDiagnosticsReport(this as any);
    }

    /** 调试/诊断:当前进程内局域网同步并发槽位状态（跨任务信号量） */
    lanSyncConcurrencyDebug(): string {
        return JSON.stringify(getLanSyncConcurrencyDebug());
    }

    /** 调试/测试:解析任务限速回退与扫描进度间隔（不依赖实际同步） */
    lanSyncRateLimitsForTest(taskJson?: string): string {
        let task: any = {};
        try { task = taskJson ? JSON.parse(taskJson) : {}; } catch { task = {}; }
        return JSON.stringify({
            send: resolveLanSyncRateLimit(task.maxSendKbps, this.config?.lanSyncMaxSendKbps),
            recv: resolveLanSyncRateLimit(task.maxRecvKbps, this.config?.lanSyncMaxRecvKbps),
            scanIntervalMs: resolveLanScanProgressIntervalMs(task),
        });
    }

    /** 调试/测试:清空全部历史版本并返回统计 */
    async lanSyncClearAllVersionsForTest(): Promise<string> {
        return JSON.stringify(await clearAllLanSyncVersions(this as any));
    }

    /** 调试/测试:重置全部同步基线并返回统计 */
    async lanSyncResetAllBaselinesForTest(): Promise<string> {
        return JSON.stringify(await resetAllLanSyncBaselines(this as any));
    }

    /** 调试/测试:读取设备发现规范配置与当前 UDP 监听运行时 */
    lanSyncDiscoveryConfigForTest(): string {
        return JSON.stringify({
            debug: getLanDiscoveryDebug(),
            settings: this.config ? resolveLanDiscoverySettings(this.config) : null,
            peers: listLanPeers().map(p => ({
                deviceId: p.deviceId,
                name: p.name,
                address: p.address,
                port: p.port,
                tempEnabled: p.tempEnabled === true,
            })),
            configEnabled: this.config?.lanDiscoveryEnabled,
            configPort: this.config?.lanDiscoveryPort,
            configIntervalSec: this.config?.lanDiscoveryIntervalSec,
            configMulticast: this.config?.lanDiscoveryMulticast,
            configMulticastAddr: this.config?.lanDiscoveryMulticastAddr,
            normalizedPorts: ["", "abc", "80", "65536", "41234", "49152", 0].map(v => normalizeLanDiscoveryPort(v)),
            normalizedIntervals: ["", "abc", "0", "301", "7", 1].map(v => normalizeLanDiscoveryIntervalSec(v)),
            normalizedMulticastAddrs: ["", "ff12::8384", "[ff12::8384]", "[ff12::8384]:39098", "224.0.0.167", "[ff12::8384]:99999", "ff12::8384:39098", "not-ip"]
                .map(v => normalizeLanDiscoveryMulticastAddr(v)),
        });
    }

    /** 导出局域网同步配置备份（返回文件名与原始 JSON 文本；UI 直接下载文件） */
    lanSyncExportConfigBackup(): string {
        const {fileName, json} = serializeLanSyncConfigBackup(this as any);
        return JSON.stringify({fileName, json});
    }

    /** 导出局域网同步配置备份；password 非空时用 AES-GCM 加密信封（参考 Syncthing Android PREF_BACKUP_PASSWORD） */
    async lanSyncExportConfigBackupWithPassword(password = ""): Promise<string> {
        const pass = String(password || "");
        if (!pass) return this.lanSyncExportConfigBackup();
        const {fileName, json} = serializeLanSyncConfigBackup(this as any);
        const encrypted = await encryptLanSyncConfigBackup(json, pass);
        return JSON.stringify({fileName, json: encrypted, encrypted: true});
    }

    private lanSyncWorkspaceDir(): string {
        return String((window as any).siyuan?.config?.system?.workspaceDir || (globalThis as any)?.siyuan?.config?.system?.workspaceDir || "");
    }

    /** 解析当前配置的配置备份目录（参考 Syncthing Android PREF_BACKUP_REL_PATH_TO_ZIP）；未配置/非桌面端返回空串 */
    lanSyncBackupDirResolved(): string {
        return resolveLanSyncBackupDir(String(this.config?.lanSyncBackupDir || ""), this.lanSyncWorkspaceDir()) || "";
    }

    /** 把配置备份/支持包写入配置的备份目录（未配置目录返回空串；写入失败抛出可读错误） */
    lanSyncSaveBackupFile(fileName: string, content: string | Uint8Array): string {
        return writeLanSyncBackupFileToDir(String(this.config?.lanSyncBackupDir || ""), this.lanSyncWorkspaceDir(), fileName, content);
    }

    /** 从配置备份目录读取最新一份配置备份：返回 {dir,fileName,raw,size} 的 JSON 字符串 */
    lanSyncReadLatestConfigBackup(): string {
        return JSON.stringify(readLatestLanSyncBackupFromDir(String(this.config?.lanSyncBackupDir || ""), this.lanSyncWorkspaceDir()));
    }

    /** 导入局域网同步配置备份并立即应用（只覆盖局域网同步字段，刷新设置页；加密备份需传 password） */
    async lanSyncImportConfigBackup(raw: string, password = ""): Promise<string> {
        const res = await applyLanSyncConfigBackup(this as any, raw, password);
        await this.applyLanSyncRuntimeSettings();
        try {
            this.syncSettingUI();
        } catch {
            // 设置页未打开时无需回填输入框
        }
        return JSON.stringify(res);
    }

    /** 调试/测试：0.6.499 参考增强项的纯函数与入站预算运行态快照（reset=true 时重置峰值统计） */
    lanSyncReferenceEnhancementsForTest(reset = false): string {
        if (reset) resetLanIncomingRequestBudgetDebug();
        const base = this.config || {};
        const limitPlugin = {config: {...base, lanSyncLimitBandwidthInLan: false}};
        return JSON.stringify({
            reconnectNormalizedSec: [undefined, 0, 1, 5, 20, 3600, 99999, "abc"].map(v => normalizeLanSyncReconnectIntervalSec(v)),
            incomingMbNormalized: [undefined, "", -1, 0, 1, 32, 256, 2000000, "x"].map(v => resolveLanSyncMaxConcurrentIncomingMb(v)),
            lanHosts: [
                "http://192.168.1.20:39099", "http://10.0.0.5:39099", "http://172.16.3.4:39099",
                "http://172.32.3.4:39099", "http://127.0.0.1:39099", "http://[::1]:39099",
                "http://[fe80::1]:39099", "http://[fd12::1]:39099", "http://100.100.1.2:39099",
                "http://192.0.2.1:39099", "https://example.com", "http://my-pc.local:39099", "", "bad",
            ].map(h => [h, isLanOrLocalHost(h)]),
            shouldLimit: [
                {label: "default-lan", plugin: {config: {...base, lanSyncLimitBandwidthInLan: true}}, task: {remoteUrl: "http://192.168.1.20:39099"}},
                {label: "lan-off-lan-peer", plugin: limitPlugin, task: {remoteUrl: "http://192.168.1.20:39099"}},
                {label: "lan-off-wan-peer", plugin: limitPlugin, task: {remoteUrl: "http://192.0.2.1:39099"}},
                {label: "lan-off-agent", plugin: limitPlugin, task: {remoteRootId: "agent:dev:task"}},
            ].map(c => [c.label, shouldLimitLanSyncPeer(c.plugin, c.task)]),
            incomingBudget: getLanIncomingRequestBudgetDebug(),
        });
    }

    /** 调试/测试：0.6.500 参考增强项（AlwaysLocalNets/监听地址/工作空间磁盘余量/远端设备名称覆盖） */
    lanSyncReferenceEnhancements0500ForTest(): string {
        const base = this.config || {};
        const extra = "203.0.113.0/24, 2001:db8::/32";
        const limitPlugin = {config: {...base, lanSyncLimitBandwidthInLan: false, lanSyncAlwaysLocalNets: extra}};
        const linksOrig = base.lanLinks;
        const overwriteOrig = base.lanSyncOverwriteRemoteDevNames;
        let nameResults: any = {};
        try {
            const token = "test-token-0500";
            const now = Date.now();
            const makeStore = () => ({
                activeId: "auto1",
                links: [
                    {id: "auto1", pairId: "p", role: "agent", name: "", autoName: true, url: "http://192.168.1.2:39099", token, deviceName: "", deviceId: "devA", createdAt: now},
                    {id: "auto2", pairId: "p", role: "agent", name: "", autoName: true, url: "http://192.168.1.3:39099", token, deviceName: "旧名", deviceId: "devA", createdAt: now},
                    {id: "manual1", pairId: "p", role: "agent", name: "手动名", autoName: false, url: "http://192.168.1.4:39099", token, deviceName: "旧名", deviceId: "devA", createdAt: now},
                ],
            });
            if (this.config) {
                this.config.lanLinks = JSON.stringify(makeStore());
                this.config.lanSyncOverwriteRemoteDevNames = false;
            }
            const first = applyRemoteDeviceNameToLinks(this as any, {deviceName: "手机A", deviceId: "devA", token});
            const second = applyRemoteDeviceNameToLinks(this as any, {deviceName: "手机A改名", deviceId: "devA", token});
            const afterOff = JSON.parse(String(this.config?.lanLinks || "{}"));
            if (this.config) this.config.lanSyncOverwriteRemoteDevNames = true;
            const third = applyRemoteDeviceNameToLinks(this as any, {deviceName: "手机A最终名", deviceId: "devA", token});
            const afterOn = JSON.parse(String(this.config?.lanLinks || "{}"));
            nameResults = {
                first, second, third,
                offNames: (afterOff.links || []).map((l: any) => [l.id, l.deviceName, l.name]),
                onNames: (afterOn.links || []).map((l: any) => [l.id, l.deviceName, l.name]),
            };
        } catch (e) {
            nameResults = {error: String((e as Error)?.message || e)};
        } finally {
            if (this.config) {
                this.config.lanLinks = linksOrig;
                this.config.lanSyncOverwriteRemoteDevNames = overwriteOrig;
            }
        }
        const ws = String((globalThis as any)?.siyuan?.config?.system?.workspaceDir || "");
        let homeDiskBlockError = "";
        try {
            checkLanHomeDiskFree({config: {lanSyncMinHomeDiskFree: "999999999"}}, "同步测试");
        } catch (e) {
            homeDiskBlockError = String((e as Error)?.message || e);
        }
        return JSON.stringify({
            alwaysLocalNets: normalizeLanAlwaysLocalNets("192.168.1.7/24, 203.0.113.7/24, fd12::5/64, [fe80::1], invalid, 10.0.0.1/33"),
            lanHostsExtra: [
                ["http://203.0.113.9:39099", isLanOrLocalHost("http://203.0.113.9:39099")],
                ["http://203.0.113.9:39099", isLanOrLocalHost("http://203.0.113.9:39099", extra)],
                ["http://[2001:db8::5]:39099", isLanOrLocalHost("http://[2001:db8::5]:39099")],
                ["http://[2001:db8::5]:39099", isLanOrLocalHost("http://[2001:db8::5]:39099", extra)],
                ["http://[::ffff:203.0.113.9]:39099", isLanOrLocalHost("http://[::ffff:203.0.113.9]:39099", extra)],
            ],
            shouldLimitExtra: [
                ["limited-off-no-extra", shouldLimitLanSyncPeer({config: {...base, lanSyncLimitBandwidthInLan: false, lanSyncAlwaysLocalNets: ""}}, {remoteUrl: "http://203.0.113.9:39099"})],
                ["limited-off-extra", shouldLimitLanSyncPeer(limitPlugin, {remoteUrl: "http://203.0.113.9:39099"})],
            ],
            listenHosts: [undefined, "", "default", "localhost", "127.0.0.1", "192.168.1.9", "[::1]", "::", "bad host", "999.1.1.1"].map(v => normalizeLanSyncListenHost(v)),
            minHomeNormalized: ["", "0", "0%", "256", "1%", "150.5", "200%", "abc", "-5"].map(v => normalizeLanMinHomeDiskFree(v)),
            minHomeBytes256: ws ? getLanMinHomeDiskFreeStatus({config: {lanSyncMinHomeDiskFree: "256"}}).marginBytes : null,
            minHomeStatusOff: getLanMinHomeDiskFreeStatus({config: {lanSyncMinHomeDiskFree: ""}}),
            homeDiskBlockError,
            overwriteNames: nameResults,
            runningListenHost: lanSyncServerListenHost(),
        });
    }

    /** 调试/测试：0.6.501 参考增强项（允许远端网段 / external 版本环境变量 / CopyRangeMethod / 详细调试日志） */
    async lanSyncReferenceEnhancements0501ForTest(): Promise<string> {
        const allowedCases: Array<{label: string; task: any; url?: string}> = [
            {label: "ipv4-match", task: {remoteUrl: "http://127.0.0.1:39199", allowedRemoteNets: "127.0.0.0/8"}},
            {label: "ipv4-block", task: {remoteUrl: "http://127.0.0.1:39199", allowedRemoteNets: "10.0.0.0/8"}},
            {label: "localhost-match", task: {remoteUrl: "http://localhost:39199", allowedRemoteNets: "127.0.0.1"}},
            {label: "ipv6-match", task: {remoteUrl: "http://[::1]:39199", allowedRemoteNets: "::1/128"}},
            {label: "empty-unlimited", task: {remoteUrl: "http://127.0.0.1:39199", allowedRemoteNets: ""}},
            {label: "override-block", task: {remoteUrl: "http://127.0.0.1:39199", allowedRemoteNets: "192.168.0.0/16"}, url: "http://127.0.0.1:39199"},
        ];
        const allowedResults: Record<string, string> = {};
        for (const c of allowedCases) {
            try {
                await assertLanRemoteAllowed(c.task, c.url);
                allowedResults[c.label] = "ok";
            } catch (e) {
                allowedResults[c.label] = String((e as Error)?.message || e);
            }
        }
        const prevVerbose = isLanSyncVerboseLogEnabled();
        resetLanSyncVerboseLog(false, "");
        recordLanVerbose("test", "should-drop");
        const droppedCount = listLanVerboseLogs(400).length;
        resetLanSyncVerboseLog(true, "");
        recordLanVerbose("test", "hello token=secret123&x=1", {url: "http://a:1/?token=abc", header: "Authorization: Bearer abcdef"});
        const kept = listLanVerboseLogs(10);
        const enabledAfterOn = isLanSyncVerboseLogEnabled();
        const formattedWhileOn = formatLanVerboseLogs(5);
        resetLanSyncVerboseLog(prevVerbose, this.config?.lanSyncDebugFacilities || "");
        let fsIntegration: any = {};
        try {
            const req = (window as any).require;
            const fsMod = req("fs");
            const pathMod = req("path");
            const ws = String((window as any).siyuan?.config?.system?.workspaceDir || "");
            const root = pathMod.join(ws, "data", ".syfe-0501-probe");
            fsMod.rmSync(root, {recursive: true, force: true});
            fsMod.mkdirSync(root, {recursive: true});
            const copySrc = pathMod.join(root, "src.txt");
            const copyDst = pathMod.join(root, "dst.txt");
            fsMod.writeFileSync(copySrc, "hello-copy-0501");
            await copyLanNativeFile(fsMod, copySrc, copyDst, "all");
            const copyMatch = fsMod.readFileSync(copyDst, "utf8") === "hello-copy-0501";
            const sourceKept = fsMod.existsSync(copySrc);
            const archiveScript = pathMod.join(root, "archive.js");
            fsMod.writeFileSync(archiveScript, 'const fs=require("fs");const path=require("path");const [file,folder,rel]=process.argv.slice(2);fs.mkdirSync(path.join(folder,"archived"),{recursive:true});fs.renameSync(file,path.join(folder,"archived",path.basename(rel)));fs.writeFileSync(path.join(folder,"env.json"),JSON.stringify({FOO:process.env.FOO,BAZ:process.env.BAZ,REL:rel}));');
            const verFile = pathMod.join(root, "ver.txt");
            fsMod.writeFileSync(verFile, "old-version");
            await runExternalLanVersionCommand(`node ${archiveScript} %FILE_PATH% %FOLDER_PATH% %RELATIVE_PATH%`, root, "ver.txt", "FOO=bar\nBAZ=\"hello world\"\nFOO=2");
            const archivedFile = pathMod.join(root, "archived", "ver.txt");
            const envFile = pathMod.join(root, "env.json");
            fsIntegration = {
                copyMatch,
                sourceKept,
                externalSourceMoved: !fsMod.existsSync(verFile),
                archivedMatch: fsMod.existsSync(archivedFile) && fsMod.readFileSync(archivedFile, "utf8") === "old-version",
                env: fsMod.existsSync(envFile) ? JSON.parse(fsMod.readFileSync(envFile, "utf8")) : null,
            };
            fsMod.rmSync(root, {recursive: true, force: true});
        } catch (e) {
            fsIntegration = {...fsIntegration, error: String((e as Error)?.message || e)};
            try {
                const req = (window as any).require;
                const ws = String((window as any).siyuan?.config?.system?.workspaceDir || "");
                req("fs").rmSync(req("path").join(ws, "data", ".syfe-0501-probe"), {recursive: true, force: true});
            } catch { /* 忽略清理失败 */ }
        }
        return JSON.stringify({
            allowedResults,
            allowedNetsNormalized: normalizeLanAllowedRemoteNets("192.168.1.7/24, 10.0.0.5, fd12::5/64, [::1], bad, 10.0.0.1/33"),
            ipInNets: [
                ["127.0.0.1", "127.0.0.0/8", isLanIpInNets("127.0.0.1", "127.0.0.0/8")],
                ["10.1.2.3", "192.168.0.0/16", isLanIpInNets("10.1.2.3", "192.168.0.0/16")],
                ["::1", "::1/128", isLanIpInNets("::1", "::1/128")],
                ["::ffff:10.0.0.9", "10.0.0.0/8", isLanIpInNets("::ffff:10.0.0.9", "10.0.0.0/8")],
            ],
            versionEnvParsed: parseLanVersionEnv("# comment\nFOO=bar\n export BAZ = \"hello world\" \n1BAD=x\nEMPTY=\nCOUNT=42"),
            versionEnvNormalized: normalizeLanVersionEnv("FOO=1\nFOO=2\nbad line\nBAR=x=y\n"),
            versionEnvEmpty: normalizeLanVersionEnv(""),
            copyRangeNormalized: [undefined, "", "standard", "all", "ALL", "bad"].map(v => [v, normalizeLanCopyRangeMethod(v)]),
            verbose: {
                enabledAfterOn,
                droppedCount,
                keptCount: kept.length,
                line: kept[0]?.message || "",
                detail: kept[0]?.detail || "",
                formatted: formattedWhileOn,
                restored: isLanSyncVerboseLogEnabled() === prevVerbose,
            },
            fsIntegration,
        });
    }

    /** 调试/测试：0.6.502 参考增强项（Unicode 路径折叠 / 拉取待写入预算 / 低优先级 / 设备最近在线缓存） */
    async lanSyncReferenceEnhancements0502ForTest(): Promise<string> {
        const foldPairs: Array<[string, string, string]> = [
            ["dotted-capital-I", "İI", "ii"],
            ["dotted-capital-I-decomposed", "I\u0307I", "ii"],
            ["I-dot-kinci", "I\u0307kinci", "ikinci"],
            ["greek-sigma", "Ὀδυσσεύς", "ὀδυσσεύσ"],
            ["eszett-preserved", "Reichwaldstraße", "reichwaldstraße"],
            ["kelvin-sign", "\u212A", "k"],
            ["A-diaeresis", "A\u0308", "ä"],
        ];
        const foldResults: Record<string, any> = {};
        for (const [label, input, expected] of foldPairs) {
            const actual = lanSyncFoldPath(input);
            foldResults[label] = {actual, expected, pass: actual === expected};
        }
        const internalCases: Array<[string, boolean]> = [
            [".stversions/foo", true],
            [".stVERSIons/foo", true],
            [".ſtVERSIonſ/foo", true],
            [".STFOLDER", true],
            [".stignore", true],
            [".STIGNORE", true],
            [".siyuan/temp", true],
            ["sub/.stignore", false],
            ["docs/Readme.md", false],
        ];
        const internalResults: Record<string, boolean> = {};
        for (const [rel, expected] of internalCases) {
            internalResults[rel] = isLanSyncInternalRel(rel) === expected;
        }
        const meta: any = {size: 1, mtime: 1};
        const conflictGroups = findLanCaseConflicts(
            {"A\u0308.md": meta, "İI.md": meta, "Reichwaldstraße.md": meta},
            {"ä.md": meta, "ii.md": meta, "Reichwaldstrasse.md": meta},
            false,
        );
        const budgetResults = [undefined, 0, 100, 16384, 20000, 32768, 1048576, 9999999].map(v => [v, normalizeLanPullMaxPendingKiB(v)]);
        const budget = createLanPullPendingBudget(16384);
        let active = 0;
        let maxActive = 0;
        const chunk = 8 * 1024 * 1024;
        await Promise.all([0, 1, 2, 3].map(() => budget.run(chunk, async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise(resolve => setTimeout(resolve, 25));
            active--;
        })));
        const budgetAfter = budget.snapshot();
        const order: string[] = [];
        await Promise.all([
            budget.run(20 * 1024 * 1024, async () => { order.push("large"); await new Promise(resolve => setTimeout(resolve, 30)); }),
            budget.run(chunk, async () => { order.push("small"); }),
        ]);
        const orderAfter = budget.snapshot();
        const prevRecentRaw = localStorage.getItem("syfe-lan-recent-peers-v1");
        let recentSnapshot: any = null;
        try {
            const now = Date.now();
            localStorage.setItem("syfe-lan-recent-peers-v1", JSON.stringify([
                {deviceId: "peer-valid", name: "手机 A", address: "192.168.1.9", port: 39199, lastSeen: now - 60_000, tempToken: "should-not-leak"},
                {deviceId: "peer-expired", name: "旧设备", address: "192.168.1.10", port: 39199, lastSeen: now - 31 * 24 * 3600 * 1000},
            ]));
            const snap = lanDevicesSnapshot(this as any);
            recentSnapshot = {
                count: snap.recentPeers.length,
                first: snap.recentPeers[0] || null,
                hasTokenField: JSON.stringify(snap.recentPeers).includes("should-not-leak") || JSON.stringify(snap.recentPeers).includes("tempToken"),
            };
        } finally {
            if (prevRecentRaw === null) localStorage.removeItem("syfe-lan-recent-peers-v1");
            else localStorage.setItem("syfe-lan-recent-peers-v1", prevRecentRaw);
        }
        let priority: any = null;
        try {
            const on = await applyLanDaemonLowPriority(this as any, true);
            const off = await applyLanDaemonLowPriority(this as any, false);
            priority = {on, off};
        } catch (e) {
            priority = {error: String((e as Error)?.message || e)};
        }
        return JSON.stringify({
            foldResults,
            internalResults,
            conflictGroups,
            budgetNormalized: budgetResults,
            budgetRun: {maxActive, chunkMiB: 8, maxMiB: 16, after: budgetAfter, order, orderAfter},
            recentSnapshot,
            priority,
        });
    }

    /** 调试/测试：0.6.503 参考增强项（回收站按天清理 / 设备链路级同步条件 / 精确时间设置） */
    async lanSyncReferenceEnhancements0503ForTest(): Promise<string> {
        const now = Date.now();
        const day = 86_400_000;
        const item = (rel: string, ageDays: number, size = 10): any => ({
            rel, name: rel, path: `/versions/${rel}`, archivedAt: now - ageDays * day, size, taskId: "probe",
        });
        const mkRt = (type: string, list: any[], extra: any = {}): any => ({
            cfg: {type, keep: 2, cleanoutDays: 7, maxAgeDays: 365, maxSizeMb: 0, ...extra},
            list, byRel: new Map(), dirty: false, store: {}, taskId: "probe",
        });
        const trashRt = mkRt("trashcan", [item("old.md", 8), item("fresh.md", 3), item("fresh.md", 1)]);
        const trashRemoved = pruneVersionList(trashRt, now);
        const trashKept = trashRt.list.map((e: any) => `${e.rel}@${Math.round((now - (e.archivedAt || 0)) / day)}d`);
        const trashKeepAllRt = mkRt("trashcan", [item("old.md", 8)], {cleanoutDays: 0});
        const trashKeepAllRemoved = pruneVersionList(trashKeepAllRt, now);
        const simpleRt = mkRt("simple", [item("a.md", 10), item("a.md", 2), item("a.md", 1)]);
        const simpleRemoved = pruneVersionList(simpleRt, now);
        const simpleKept = simpleRt.list.map((e: any) => Math.round((now - (e.archivedAt || 0)) / day));

        const rawLinks = JSON.stringify({
            activeId: "a1",
            links: [{
                id: "a1", pairId: "p1", role: "agent", name: "手机A", autoName: false,
                url: "http://192.168.1.20:39199/", token: "probe-token", createdAt: now,
                conditions: {
                    enabled: true, syncWifiOnly: true, syncAllowMeteredWifi: false,
                    powerSource: "charger", minBatteryPct: 150, syncWifiWhitelist: " Home ",
                },
            }],
        });
        const parsed = parseLanLinks(rawLinks);
        const condNorm = parsed.links[0]?.conditions || null;
        const parsedConfig = {lanLinks: JSON.stringify(parsed)};
        const task: any = {
            id: "probe-task", name: "probe", remoteUrl: "http://192.168.1.20:39199",
            remoteRootId: "", remoteToken: "", direction: "both", includeRules: "", excludeRules: "",
        };
        const matched = matchingLanLinksForTask(parsedConfig, task).map(l => l.id);
        const unmatched = matchingLanLinksForTask(parsedConfig, {...task, remoteUrl: "http://192.168.1.21:39199"}).length;
        const win: any = typeof window !== "undefined" ? window : {};
        const prevMock = win.__syfeLanEnvMock;
        let evalResults: any = {};
        try {
            const plugin = {config: parsedConfig} as any;
            win.__syfeLanEnvMock = {online: true, type: "wifi", metered: false, roaming: false, ssid: "Home", charging: true, batteryPct: 80};
            const pass = await evaluateLanRunConditions(task, {plugin});
            const forced = await evaluateLanRunConditions(task, {forceMode: "force-start", plugin});
            win.__syfeLanEnvMock = {online: true, type: "cellular", metered: true, roaming: false, ssid: "Home", charging: false, batteryPct: 30};
            const failByDevice = await evaluateLanRunConditions(task, {plugin});
            const otherPeer = await evaluateLanRunConditions({...task, remoteUrl: "http://192.168.1.21:39199"}, {plugin});
            win.__syfeLanEnvMock = {online: false, type: "none", metered: false, roaming: false, ssid: "", charging: true, batteryPct: 80};
            const powerOnlyLinks = JSON.stringify({
                activeId: "a1",
                links: [{
                    id: "a1", pairId: "p1", role: "agent", name: "手机A", autoName: false,
                    url: "http://192.168.1.20:39199", token: "probe-token", createdAt: now,
                    conditions: {enabled: true, powerSource: "charger"},
                }],
            });
            const powerOnlyTask = {...task, allowFlightMode: true};
            const powerOnlyOfflinePass = await evaluateLanRunConditions(powerOnlyTask, {plugin: {config: {lanLinks: powerOnlyLinks}} as any});
            win.__syfeLanEnvMock = {online: false, type: "none", metered: false, roaming: false, ssid: "", charging: false, batteryPct: 19};
            const powerOnlyOfflineFail = await evaluateLanRunConditions(powerOnlyTask, {plugin: {config: {lanLinks: powerOnlyLinks}} as any});
            evalResults = {pass, forced, failByDevice, otherPeer, powerOnlyOfflinePass, powerOnlyOfflineFail};
        } finally {
            if (prevMock === undefined) delete win.__syfeLanEnvMock;
            else win.__syfeLanEnvMock = prevMock;
        }
        return JSON.stringify({
            trashcan: {removedCount: trashRemoved.length, kept: trashKept, keepAllRemoved: trashKeepAllRemoved.length},
            simple: {removedCount: simpleRemoved.length, keptDays: simpleKept},
            linkConditions: {condNorm, matched, unmatched},
            evalResults,
        });
    }

    /** 调试/测试：0.6.504 路径安全与类型冲突另存、.sync-conflict- 副本识别 */
    async lanSyncReferenceEnhancements0504ForTest(): Promise<string> {
        return lanSyncReferenceEnhancements0504ForTest();
    }

    /** 调试/测试：0.6.505 连接方式暂停/分组与 FolderSummary 摘要统计 */
    async lanSyncReferenceEnhancements0505ForTest(): Promise<string> {
        const data = JSON.parse(await lanSyncReferenceEnhancements0505ForTest());
        const store = parseLanLinks("");
        addLink(store, "server", {url: "http://192.168.1.10:39199", token: "pair-token-0505", paused: true, group: "办公室"});
        addLink(store, "agent", {url: "http://192.168.1.10:39199", token: "pair-token-0505", conditions: {enabled: true, syncWifiOnly: false, powerSource: "any"}});
        const fakeConfig = {lanLinks: serializeLanLinks(store)};
        const task: any = {id: "t-0505", name: "0505", remoteUrl: "http://192.168.1.10:39199", remoteRootId: "root-0505", direction: "both"};
        const pausedEval = await evaluateLanRunConditions(task, {plugin: {config: fakeConfig} as any});
        const forceEval = await evaluateLanRunConditions(task, {forceMode: "force-start", plugin: {config: fakeConfig} as any});
        data.pausedEval = {
            ok: pausedEval.ok,
            hasPausedReason: !pausedEval.ok && /已暂停/.test(String(pausedEval.reason || "")),
            forceStartOk: forceEval.ok,
        };
        return JSON.stringify(data);
    }

    /** 调试/测试：0.6.506 全局运行条件、STTRACE 调试设施筛选、设备级收发限速 */
    async lanSyncReferenceEnhancements0506ForTest(): Promise<string> {
        const g = normalizeLanGlobalRunConditions({
            lanSyncRunConditionsEnabled: true,
            lanSyncRunWifiOnly: true,
            lanSyncRunAllowMobileData: false,
            lanSyncRunAllowMeteredWifi: false,
            lanSyncRunAllowRoaming: false,
            lanSyncRunWifiWhitelist: " Home ",
            lanSyncRunPowerSource: "battery",
            lanSyncRunMinBatteryPct: 150,
            lanSyncRunRespectBatterySaving: true,
            lanSyncRunRespectMasterSync: true,
            lanSyncRunAllowFlightMode: true,
            lanSyncRunTimeSchedule: true,
            lanSyncRunSyncDurationMin: 9999,
            lanSyncRunSleepIntervalMin: 0,
        });
        const linkStore = parseLanLinks(JSON.stringify({
            activeId: "l1",
            links: [
                {
                    id: "l1", pairId: "pair-0506", role: "agent", name: "手机", autoName: false,
                    url: "http://192.168.1.30:39199", token: "tok-0506", createdAt: Date.now(),
                    maxSendKbps: 120, maxRecvKbps: 0,
                },
                {
                    id: "l2", pairId: "pair-0506", role: "server", name: "电脑", autoName: false,
                    url: "http://192.168.1.30:39199", token: "tok-0506", createdAt: Date.now(),
                    maxSendKbps: 80, maxRecvKbps: 300,
                },
            ],
        }));
        const fakeConfig = {lanLinks: serializeLanLinks(linkStore)};
        const task: any = {
            id: "t-0506", name: "0506", remoteUrl: "http://192.168.1.30:39199",
            remoteRootId: "root-0506", direction: "both",
        };
        const linkSend = resolveLanLinkRateLimitForTask(fakeConfig, task, "send");
        const linkRecv = resolveLanLinkRateLimitForTask(fakeConfig, task, "recv");
        const rate = {
            linkSend,
            linkRecv,
            parsedSend: linkStore.links.find(l => l.id === "l1")?.maxSendKbps || 0,
            parsedRecvZero: linkStore.links.find(l => l.id === "l1")?.maxRecvKbps ?? -1,
            minWithTask: minLanRateLimit(200, linkSend),
            taskWins: minLanRateLimit(50, linkSend),
            taskUnlimited: minLanRateLimit(0, linkSend),
            linkZeroKeepsTask: minLanRateLimit(240, 0),
        };

        const win: any = typeof window !== "undefined" ? window : {};
        const prevMock = win.__syfeLanEnvMock;
        let globalEval: any = {};
        try {
            win.__syfeLanEnvMock = {
                online: true, type: "cellular", metered: false, roaming: false,
                ssid: "Cell", charging: false, batteryPct: 50,
            };
            const blocked = await evaluateLanGlobalRunConditions({
                lanSyncRunConditionsEnabled: true, lanSyncRunWifiOnly: true,
                lanSyncRunAllowMobileData: false, lanSyncRunPowerSource: "any",
            });
            win.__syfeLanEnvMock = {
                online: true, type: "wifi", metered: false, roaming: false,
                ssid: "Home", charging: true, batteryPct: 80,
            };
            const passed = await evaluateLanGlobalRunConditions({
                lanSyncRunConditionsEnabled: true, lanSyncRunWifiOnly: true,
                lanSyncRunAllowMobileData: false, lanSyncRunPowerSource: "any",
            });
            const disabled = await evaluateLanGlobalRunConditions({
                lanSyncRunConditionsEnabled: false, lanSyncRunWifiOnly: true,
                lanSyncRunAllowMobileData: false,
            });
            const plugin = {
                config: {
                    lanSyncRunConditionsEnabled: true, lanSyncRunWifiOnly: true,
                    lanSyncRunAllowMobileData: false, lanSyncRunPowerSource: "any",
                    lanLinks: serializeLanLinks(linkStore),
                },
            } as any;
            win.__syfeLanEnvMock = {
                online: true, type: "cellular", metered: false, roaming: false,
                ssid: "Cell", charging: false, batteryPct: 50,
            };
            const runBlocked = await evaluateLanRunConditions(task, {plugin});
            const runForced = await evaluateLanRunConditions(task, {forceMode: "force-start", plugin});
            globalEval = {
                blockedOk: !blocked.ok,
                blockedReason: !blocked.ok && /仅允许 Wi/.test(String(blocked.reason || "")),
                blockedDetail: String(blocked.reason || ""),
                passedOk: passed.ok,
                disabledOk: disabled.ok,
                runBlockedOk: !runBlocked.ok,
                runBlockedGlobalPrefix: !runBlocked.ok && /^全局运行条件：/.test(String(runBlocked.reason || "")),
                runForcedOk: runForced.ok,
            };
        } finally {
            if (prevMock === undefined) delete win.__syfeLanEnvMock;
            else win.__syfeLanEnvMock = prevMock;
        }

        const prevVerbose = isLanSyncVerboseLogEnabled();
        let facilityFilter: any = {};
        try {
            resetLanSyncVerboseLog(true, "http");
            recordLanVerbose("http", "0506 http keep");
            recordLanVerbose("fs", "0506 fs drop");
            recordLanVerbose("server", "0506 server drop");
            const one = listLanVerboseLogs(50).filter(e => /0506/.test(e.message)).map(e => e.tag);
            resetLanSyncVerboseLog(false, "fs, discovery");
            resetLanSyncVerboseLog(true, "fs, discovery");
            recordLanVerbose("http", "0506 http drop2");
            recordLanVerbose("discovery", "0506 discovery keep2");
            recordLanVerbose("server", "0506 server keep2");
            const two = listLanVerboseLogs(50).filter(e => /0506/.test(e.message)).map(e => e.tag);
            resetLanSyncVerboseLog(false, "");
            resetLanSyncVerboseLog(true, "");
            recordLanVerbose("http", "0506 http all");
            const all = listLanVerboseLogs(50).filter(e => /0506/.test(e.message)).length;
            facilityFilter = {
                norm: normalizeLanDebugFacilitiesText(" HTTP, fs; bad,fs "),
                one,
                two,
                all,
            };
        } finally {
            resetLanSyncVerboseLog(prevVerbose, this.config?.lanSyncDebugFacilities || "");
        }

        let backupRoundtrip = false;
        try {
            const src: any = {
                version: "0.6.506",
                config: {
                    lanSyncRunConditionsEnabled: true,
                    lanSyncRunWifiOnly: true,
                    lanSyncRunPowerSource: "charger",
                    lanSyncRunMinBatteryPct: 35,
                    lanSyncRunSyncDurationMin: 15,
                    lanSyncRunSleepIntervalMin: 90,
                    lanSyncDebugFacilities: "http, fs",
                },
            };
            const exported = serializeLanSyncConfigBackup(src);
            const dst: any = {config: {}};
            await applyLanSyncConfigBackup(dst, exported.json);
            backupRoundtrip = dst.config.lanSyncRunConditionsEnabled === true
                && dst.config.lanSyncRunWifiOnly === true
                && dst.config.lanSyncRunPowerSource === "charger"
                && dst.config.lanSyncRunMinBatteryPct === 35
                && dst.config.lanSyncRunSyncDurationMin === 15
                && dst.config.lanSyncRunSleepIntervalMin === 90
                && dst.config.lanSyncDebugFacilities === "http, fs";
        } catch {
            backupRoundtrip = false;
        }

        return JSON.stringify({
            globalNorm: {
                enabled: g.enabled,
                wifiOnly: g.wifiOnly,
                allowMobileData: g.allowMobileData,
                allowMeteredWifi: g.allowMeteredWifi,
                allowRoaming: g.allowRoaming,
                whitelist: g.wifiWhitelist,
                powerSource: g.powerSource,
                minBatteryPct: g.minBatteryPct,
                batterySaving: g.respectBatterySaving,
                masterSync: g.respectMasterSync,
                flightMode: g.allowFlightMode,
                timeSchedule: g.timeSchedule,
                duration: g.syncDurationMin,
                sleep: g.sleepIntervalMin,
            },
            rate,
            globalEval,
            facilityFilter,
            backupRoundtrip,
        });
    }

    /** 调试/测试：0.6.507 设备级入站请求预算（DeviceConfiguration.MaxRequestKiB）与任务级本机监听（FSWatcherEnabled） */
    async lanSyncReferenceEnhancements0507ForTest(): Promise<string> {
        return lanSyncReferenceEnhancements0507ForTest();
    }

    /** 调试/测试：0.6.508 只读文件/目录写入兼容（Syncthing inWritableDir）与配置备份目录（Android PREF_BACKUP_REL_PATH_TO_ZIP） */
    async lanSyncReferenceEnhancements0508ForTest(): Promise<string> {
        const workspaceDir = String((window as any).siyuan?.config?.system?.workspaceDir || "");
        const relDir = "external/siyuan-virtual-tree/test-backup-0508";
        const origDir = this.config?.lanSyncBackupDir;
        let absDir = "";
        try {
            const nreq = getNativeRequire();
            if (!nreq) throw new Error("Node 集成不可用");
            const f = nreq("fs");
            const pathMod = nreq("path");
            absDir = resolveLanSyncBackupDir(relDir, workspaceDir) || "";
            try { f.rmSync(absDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
            const newerName = "siyuan-virtual-tree-lan-sync-backup-20991231-235959.json";
            const olderName = "siyuan-virtual-tree-lan-sync-backup-20200101-000000.json";
            const payloadNewer = JSON.stringify({kind: "siyuan-virtual-tree-lan-sync-backup", schemaVersion: 1, config: {lanSyncPort: 39123}});
            const payloadOlder = JSON.stringify({kind: "siyuan-virtual-tree-lan-sync-backup", schemaVersion: 1, config: {lanSyncPort: 39001}});
            const savedNewer = writeLanSyncBackupFileToDir(relDir, workspaceDir, newerName, payloadNewer);
            writeLanSyncBackupFileToDir(relDir, workspaceDir, olderName, payloadOlder);
            if (this.config) this.config.lanSyncBackupDir = relDir;
            const resolved = this.lanSyncBackupDirResolved();
            const pluginSaved = this.lanSyncSaveBackupFile("siyuan-virtual-tree-lan-sync-backup-20991231-235958.json", JSON.stringify({kind: "siyuan-virtual-tree-lan-sync-backup", schemaVersion: 1, config: {lanSyncPort: 39124}}));
            const latest = JSON.parse(this.lanSyncReadLatestConfigBackup());
            let serialized = "";
            try { serialized = String(JSON.parse(this.lanSyncExportConfigBackup()).json || ""); } catch { serialized = ""; }
            const readonly = JSON.parse(await lanSyncReferenceEnhancements0508ForTest());
            if (this.config) this.config.lanSyncBackupDir = origDir;
            return JSON.stringify({
                workspaceDirAvailable: !!workspaceDir,
                normalized: normalizeLanSyncBackupDirInput("  backups/x  "),
                relativeResolved: absDir === pathMod.resolve(workspaceDir, relDir),
                absoluteResolved: resolveLanSyncBackupDir(absDir, workspaceDir) === pathMod.normalize(absDir),
                emptyResolved: resolveLanSyncBackupDir("", workspaceDir) === null,
                pluginResolvedMatches: resolved === absDir,
                savedConfigBackup: savedNewer === pathMod.join(absDir, newerName) && f.existsSync(savedNewer),
                pluginSavedInDir: pluginSaved === pathMod.join(absDir, "siyuan-virtual-tree-lan-sync-backup-20991231-235958.json") && f.existsSync(pluginSaved),
                latestName: latest.fileName,
                latestMatches: latest.fileName === newerName && latest.raw === payloadNewer && Number(latest.size) === payloadNewer.length,
                excludedFromSerializedBackup: !serialized.includes("lanSyncBackupDir") && !serialized.includes(relDir),
                readonly,
            });
        } catch (e) {
            if (this.config) this.config.lanSyncBackupDir = origDir;
            return JSON.stringify({error: String((e as Error)?.message || e)});
        } finally {
            if (this.config) this.config.lanSyncBackupDir = origDir;
            try {
                const nreq = getNativeRequire();
                const f = nreq?.("fs");
                if (f && absDir) f.rmSync(absDir, {recursive: true, force: true});
            } catch { /* 忽略 */ }
        }
    }

    /** 调试/测试：0.6.509 已知 Wi‑Fi SSID 缓存与白名单开关（Android PREF_KNOWN_WIFI_SSIDS / PREF_USE_WIFI_SSID_WHITELIST）与并发写入上限 256（Syncthing maxConcurrentWritesLimit） */
    async lanSyncReferenceEnhancements0509ForTest(): Promise<string> {
        const origKnown = this.config?.lanSyncKnownWifiSsids;
        const origUse = this.config?.lanSyncRunUseWifiWhitelist;
        const origBackupPassword = this.config?.lanSyncBackupPassword;
        const origPin = this.config?.lanTempReceivePin;
        const origCreateChecksums = this.config?.lanTempCreateChecksums;
        const origSaveHistory = this.config?.lanTempSaveHistory;
        setLanWifiSsidRecorder(null);
        try {
            const parsed = parseLanKnownWifiSsids('"Home"\nHome\n Office \n<unknown ssid>\nCafe, 5G');
            const merged = mergeLanKnownWifiSsids(parsed, "Office", ["New"]);
            const serialized = serializeLanKnownWifiSsids(merged);
            const roundtrip = serializeLanKnownWifiSsids(parseLanKnownWifiSsids(serialized)) === serialized;
            const parseOk = JSON.stringify(parsed) === JSON.stringify(["Home", "Office", "Cafe, 5G"])
                && JSON.stringify(merged) === JSON.stringify(["Home", "Office", "Cafe, 5G", "New"]);
            const flagDefault = isLanWifiWhitelistEnabled(undefined, "Home") === true;
            const flagOff = isLanWifiWhitelistEnabled(false, "Home") === false;
            const flagEmpty = isLanWifiWhitelistEnabled(true, "  ") === false;
            const baseCfg = {...(this.config || {}), lanSyncRunConditionsEnabled: false};
            const gDefault = normalizeLanGlobalRunConditions({...baseCfg, lanSyncRunWifiWhitelist: "Home"});
            const gDisabled = normalizeLanGlobalRunConditions({...baseCfg, lanSyncRunUseWifiWhitelist: false, lanSyncRunWifiWhitelist: "Home"});
            const gEmpty = normalizeLanGlobalRunConditions({...baseCfg, lanSyncRunWifiWhitelist: ""});
            const globalDefaultOk = gDefault.useWifiWhitelist === true
                && gDisabled.useWifiWhitelist === false
                && gEmpty.useWifiWhitelist === true
                && formatLanGlobalRunConditions({...baseCfg, lanSyncRunConditionsEnabled: true, lanSyncRunUseWifiWhitelist: false, lanSyncRunWifiWhitelist: "Home"}).includes("SSID 白名单未启用");
            let taskDisabledOk = false;
            let taskEnabledRejected = false;
            try {
                const offRes = await evaluateLanRunConditions({
                    id: "t0509-off", location: "remote", remoteRootId: "r", remoteDir: "/x", localDir: "/tmp/x", direction: "both",
                    syncWifiOnly: false, syncWifiWhitelist: "__syfe_no_such_ssid_0509__", syncUseWifiWhitelist: false,
                } as any, {plugin: this as any});
                taskDisabledOk = offRes.ok === true;
                const onRes = await evaluateLanRunConditions({
                    id: "t0509-on", location: "remote", remoteRootId: "r", remoteDir: "/x", localDir: "/tmp/x", direction: "both",
                    syncWifiOnly: false, syncWifiWhitelist: "__syfe_no_such_ssid_0509__",
                } as any, {plugin: this as any});
                taskEnabledRejected = onRes.ok === false;
            } catch { /* 环境条件评估异常按失败返回 */ }
            let ssid = "";
            try { ssid = probeLanWifiSsid(true); } catch { /* 忽略 */ }
            const concurrencyOk = normalizeLanMaxConcurrentWrites(300) === 256
                && normalizeLanMaxConcurrentWrites(32) === 32
                && normalizeLanMaxConcurrentWrites(0) === 0
                && normalizeLanMaxConcurrentWrites("abc") === 0;
            // ===== LocalSend 对齐能力（PIN / SHA-256 / 历史 / 收藏设备）=====
            const pinNormalizeOk = normalizeLanTempPin("  aBc  ") === "aBc"
                && normalizeLanTempPin(null) === ""
                && normalizeLanTempPin("x".repeat(40)).length === 32;
            let pinFlowOk = false;
            resetLanTempPinFailures();
            try {
                const pinCfg = {config: {...(this.config || {}), lanTempReceivePin: " 482916 "}};
                const pinNone = verifyLanTempPin(pinCfg, "", "10.0.0.9");
                const pinWrong1 = verifyLanTempPin(pinCfg, "000000", "10.0.0.9");
                const pinWrong2 = verifyLanTempPin(pinCfg, "000000", "10.0.0.9");
                const pinWrong3 = verifyLanTempPin(pinCfg, "000000", "10.0.0.9");
                const pinLocked = verifyLanTempPin(pinCfg, "482916", "10.0.0.9");
                const pinOkOtherIp = verifyLanTempPin(pinCfg, "482916", "10.0.0.10");
                const pinWrong4 = verifyLanTempPin(pinCfg, "000000", "10.0.0.10");
                const pinOkAfter = verifyLanTempPin(pinCfg, "482916", "10.0.0.10");
                pinFlowOk = pinNone?.status === 401 && pinNone.pinRequired === true
                    && pinWrong1?.status === 401 && pinWrong1.error === "接收 PIN 错误"
                    && pinWrong2?.status === 401 && pinWrong3?.status === 401
                    && pinLocked?.status === 429 && pinLocked.pinRequired === true
                    && pinOkOtherIp === null && pinWrong4?.status === 401 && pinOkAfter === null;
            } catch { /* 忽略 */ }
            resetLanTempPinFailures();
            const shaNode = lanTempSha256HexForTest("abc", false);
            const shaPure = lanTempSha256HexForTest("abc", true);
            const shaEmpty = lanTempSha256HexForTest("", true);
            const shaUnicodeNode = lanTempSha256HexForTest("思源局域网同步🔐", false);
            const shaUnicodePure = lanTempSha256HexForTest("思源局域网同步🔐", true);
            const shaOk = shaNode === "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
                && shaPure === shaNode
                && shaEmpty === "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                && shaUnicodePure === shaUnicodeNode;
            const favKey = "syfe.lanTemp.favorites.v1";
            const histKey = "syfe.lanTemp.history.v1";
            const origFavRaw = localStorage.getItem(favKey);
            const origHistRaw = localStorage.getItem(histKey);
            let favOk = false;
            let autoModeOk = false;
            let historyOk = false;
            try {
                clearLanTempFavorites();
                const favList = addLanTempFavorite({deviceId: "dev-a", senderId: "sd-a", name: "手机", address: "192.168.1.5", port: 39099, tempToken: "tk"});
                favOk = favList.length === 1 && isLanTempFavorite("dev-a") && isLanTempFavorite("sd-a") && !isLanTempFavorite("dev-b")
                    && listLanTempFavorites()[0].name === "手机"
                    && removeLanTempFavorite("dev-a").length === 0 && listLanTempFavorites().length === 0;
                addLanTempFavorite({deviceId: "dev-a", senderId: "sd-a", name: "手机"});
                const modeOff = lanTempAutoAcceptMode({config: {lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: false}});
                const modeOn = lanTempAutoAcceptMode({config: {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false}});
                const modeFav = lanTempAutoAcceptMode({config: {lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true}});
                autoModeOk = modeOff === "off" && modeOn === "on" && modeFav === "favorites"
                    && lanTempShouldAutoAccept({config: {lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true}}, "sd-a") === true
                    && lanTempShouldAutoAccept({config: {lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true}}, "dev-other") === false
                    && lanTempShouldAutoAccept({config: {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false}}, "dev-other") === true;
                clearLanTempFavorites();
                localStorage.setItem(histKey, JSON.stringify([
                    {id: "h1", transferId: "t1", fileName: "a.txt", fileSize: 3, senderId: "dev-a", senderName: "手机", message: "hi", path: "/tmp/a.txt", savedDir: "/tmp", timestamp: Date.now(), sha256: shaNode, verified: true},
                    {id: "h2", transferId: "t2", fileName: "b.txt", fileSize: 3, senderId: "dev-b", senderName: "电脑", message: "", path: "/tmp/b.txt", savedDir: "/tmp", timestamp: Date.now(), verified: false},
                ]));
                const histList = listLanTempHistory(10);
                removeLanTempHistoryEntry("h1");
                const histAfterRemove = listLanTempHistory(10);
                clearLanTempHistory();
                historyOk = histList.length === 2 && histList[0].fileName === "a.txt" && histList[0].verified === true
                    && histList[1].fileName === "b.txt" && histAfterRemove.length === 1 && histAfterRemove[0].id === "h2"
                    && listLanTempHistory(10).length === 0;
            } catch { /* 忽略 */ }
            try {
                if (origFavRaw === null) localStorage.removeItem(favKey); else localStorage.setItem(favKey, origFavRaw);
                if (origHistRaw === null) localStorage.removeItem(histKey); else localStorage.setItem(histKey, origHistRaw);
            } catch { /* 忽略 */ }
            if (this.config) {
                this.config.lanSyncKnownWifiSsids = "Home\nOffice";
                this.config.lanSyncRunUseWifiWhitelist = false;
                this.config.lanSyncBackupPassword = "should-not-leak-0509";
                this.config.lanTempReceivePin = "482916";
                this.config.lanTempCreateChecksums = true;
                this.config.lanTempSaveHistory = false;
            }
            let backupOk = false;
            try {
                const cfg = JSON.parse(serializeLanSyncConfigBackup(this as any).json).config;
                backupOk = cfg.lanSyncKnownWifiSsids === "Home\nOffice"
                    && cfg.lanSyncRunUseWifiWhitelist === false
                    && cfg.lanTempCreateChecksums === true
                    && cfg.lanTempSaveHistory === false
                    && cfg.lanTempReceivePin === "482916"
                    && !JSON.stringify(cfg).includes("should-not-leak-0509");
            } catch { /* 忽略 */ }
            return JSON.stringify({
                parseOk, roundtrip, flagDefault, flagOff, flagEmpty, globalDefaultOk,
                taskDisabledOk, taskEnabledRejected, probeSsidIsString: typeof ssid === "string",
                concurrencyOk,
                pinNormalizeOk, pinFlowOk, shaOk, shaNode, shaPure, favOk, autoModeOk, historyOk,
                backupOk,
            });
        } finally {
            if (this.config) {
                this.config.lanSyncKnownWifiSsids = origKnown;
                this.config.lanSyncRunUseWifiWhitelist = origUse;
                this.config.lanSyncBackupPassword = origBackupPassword;
                this.config.lanTempReceivePin = origPin;
                this.config.lanTempCreateChecksums = origCreateChecksums;
                this.config.lanTempSaveHistory = origSaveHistory;
            }
            resetLanTempPinFailures();
            setLanWifiSsidRecorder((ssid) => this.recordKnownLanWifiSsid(ssid));
        }
    }

    /** 调试/测试：0.6.510 LocalSend v2 兼容接收/快捷文本/自动关闭设置与备份字段 */
    async lanSyncReferenceEnhancements0510ForTest(): Promise<string> {
        const origCompat = this.config?.lanTempLocalSendCompat;
        const origAutoFinish = this.config?.lanTempAutoFinish;
        try {
            const compatDefault = lanTempLocalSendCompatEnabled({config: {}}) === true;
            const compatOff = lanTempLocalSendCompatEnabled({config: {lanTempLocalSendCompat: false}}) === false;
            const autoDefault = lanTempAutoFinishEnabled({config: {}}) === false;
            const autoOn = lanTempAutoFinishEnabled({config: {lanTempAutoFinish: true}}) === true;
            const missingSelection = updateLanTempPendingSelection(this as any, "no-such-transfer-0510", 0, {keep: false});
            if (this.config) {
                this.config.lanTempLocalSendCompat = false;
                this.config.lanTempAutoFinish = true;
            }
            const backupCfg = JSON.parse(serializeLanSyncConfigBackup(this as any).json).config;
            const backupOk = backupCfg.lanTempLocalSendCompat === false && backupCfg.lanTempAutoFinish === true;
            return JSON.stringify({compatDefault, compatOff, autoDefault, autoOn, missingSelectionOk: missingSelection.ok === false && !!missingSelection.error, backupOk});
        } finally {
            if (this.config) {
                this.config.lanTempLocalSendCompat = origCompat;
                this.config.lanTempAutoFinish = origAutoFinish;
            }
        }
    }

    /** 调试/测试：0.6.511 失败项跟踪（Syncthing Failed Items / PullErrors / ScanErrors）与重试状态 */
    async lanSyncReferenceEnhancements0511ForTest(): Promise<string> {
        const taskId = "__test0511_failed_items__";
        await clearLanFailedItems(this as any, taskId);
        try {
            const classifyOk = classifyLanSyncFailureReason("推送失败: EACCES: permission denied") === "push"
                && classifyLanSyncFailureReason("拉取失败: timeout") === "pull"
                && classifyLanSyncFailureReason("删除远端失败: 409") === "delete"
                && classifyLanSyncFailureReason("自动合并失败，转人工冲突") === null
                && classifyLanSyncFailureReason("用户跳过") === null
                && classifyLanSyncFailureReason("超过单文件大小上限") === null;
            const report = emptyLanSyncReport();
            report.pushed = ["ok.md"];
            report.skippedDetail = [
                {rel: "docs/a.md", reason: "推送失败: EACCES: permission denied"},
                {rel: "docs/big.bin", reason: "超过单文件大小上限"},
                {rel: "docs/conflict.md", reason: "自动合并失败，转人工冲突"},
            ];
            report.skipped = report.skippedDetail.map(d => `${d.rel}(${d.reason})`);
            report.verify = {checked: 2, failed: ["docs/verify.md"]};
            const extracted = getLanFailedItemsFromReport(report);
            const extractedOk = extracted.length === 2
                && extracted.some(i => i.rel === "docs/a.md" && i.kind === "push")
                && extracted.some(i => i.rel === "docs/verify.md" && i.kind === "verify");
            await recordLanSyncFailedItems(this as any, taskId, report, {
                scanErrors: [{rel: "docs/locked", reason: "读取目录失败: EACCES"}],
                fullSync: true,
            });
            const first = await listLanFailedItems(this as any, taskId);
            const firstOk = first.length === 3
                && first.some(i => i.path === "docs/a.md" && i.kind === "push" && i.attempts === 1 && /EACCES/.test(i.reason))
                && first.some(i => i.path === "docs/verify.md" && i.kind === "verify" && i.attempts === 1)
                && first.some(i => i.path === "docs/locked" && i.kind === "scan" && i.attempts === 1)
                && !first.some(i => /big\.bin|conflict\.md|ok\.md/.test(i.path));
            // 第二轮：a.md 推送成功 → 自动消失；verify 仍失败 → 次数累加；scan 未再出现但非完整同步 → 保留
            const report2 = emptyLanSyncReport();
            report2.pushed = ["docs/a.md"];
            report2.verify = {checked: 1, failed: ["docs/verify.md"]};
            await recordLanSyncFailedItems(this as any, taskId, report2, {fullSync: false});
            const second = await listLanFailedItems(this as any, taskId);
            const secondOk = second.length === 2
                && second.some(i => i.path === "docs/verify.md" && i.attempts === 2 && i.firstAt <= i.lastAt)
                && second.some(i => i.path === "docs/locked" && i.attempts === 1)
                && !second.some(i => i.path === "docs/a.md");
            // 完整同步成功且不再出现旧失败 → 旧失败项自动清除
            const report3 = emptyLanSyncReport();
            await recordLanSyncFailedItems(this as any, taskId, report3, {fullSync: true});
            const third = await listLanFailedItems(this as any, taskId);
            const fullClearOk = third.length === 0;
            // 局部移除与整任务清空
            await recordLanSyncFailedItems(this as any, taskId, report, {fullSync: true});
            const removedOne = await clearLanFailedItems(this as any, taskId, ["docs/verify.md"]);
            const afterRemove = await listLanFailedItems(this as any, taskId);
            const removeOk = removedOne === 1 && afterRemove.length === 1 && afterRemove[0].path === "docs/a.md";
            const removedTask = await clearLanFailedItems(this as any, taskId);
            const clearOk = removedTask === 1 && (await listLanFailedItems(this as any, taskId)).length === 0;
            return JSON.stringify({classifyOk, extractedOk, firstOk, secondOk, fullClearOk, removeOk, clearOk});
        } finally {
            await clearLanFailedItems(this as any, taskId);
        }
    }

    /** 调试/测试：0.6.512 Syncthing LocalAnnMCAddr IPv6 组播设备发现 + setAllFoldersPause 全部暂停/继续 */
    async lanSyncReferenceEnhancements0512ForTest(): Promise<string> {
        const sDefault = resolveLanDiscoverySettings({});
        const defaultOk = sDefault.multicastEnabled === true
            && sDefault.multicastGroup === "ff12::8384"
            && sDefault.multicastPort === 39098
            && sDefault.multicastAddr === "[ff12::8384]:39098";
        const sCustom = resolveLanDiscoverySettings({lanDiscoveryPort: 39123, lanDiscoveryMulticast: false, lanDiscoveryMulticastAddr: "[ff02::1]:40001"});
        const customOk = sCustom.multicastEnabled === false
            && sCustom.multicastGroup === "ff02::1"
            && sCustom.multicastPort === 40001
            && sCustom.multicastAddr === "[ff02::1]:40001";
        const sFollow = resolveLanDiscoverySettings({lanDiscoveryPort: 39124});
        const followOk = sFollow.multicastGroup === "ff12::8384" && sFollow.multicastPort === 39124;
        const normOk = normalizeLanDiscoveryMulticastAddr("ff12::8384") === "[ff12::8384]"
            && normalizeLanDiscoveryMulticastAddr("[ff02::1]:40001") === "[ff02::1]:40001"
            && normalizeLanDiscoveryMulticastAddr("224.0.0.167") === ""
            && normalizeLanDiscoveryMulticastAddr("[ff12::8384]:99999") === ""
            && normalizeLanDiscoveryMulticastAddr("ff12::8384:39098") === "";
        const peerOk = resolveLanDiscoveryPeerAddress("192.168.1.5", []) === "192.168.1.5"
            && resolveLanDiscoveryPeerAddress("fe80::1", ["192.168.1.5"]) === "192.168.1.5"
            && resolveLanDiscoveryPeerAddress("fe80::1%no-such-scope", ["192.168.1.5"]) === "192.168.1.5"
            && resolveLanDiscoveryPeerAddress("fd00::5", ["192.168.1.5"]) === "192.168.1.5"
            && resolveLanDiscoveryPeerAddress("fd00::5", []) === "fd00::5"
            && resolveLanDiscoveryPeerAddress("::ffff:192.168.1.7", []) === "192.168.1.7"
            && resolveLanDiscoveryPeerAddress("fe80::1", []) === "";
        const hostOk = formatLanHostForUrl("192.168.1.5") === "192.168.1.5"
            && formatLanHostForUrl("fd00::5") === "[fd00::5]"
            && formatLanHostForUrl("[fd00::5]") === "[fd00::5]";
        const fakePlugin: any = {
            config: {
                lanSyncTasks: JSON.stringify([
                    {id: "a", name: "A", localRoot: "E:/tmp/a", direction: "both"},
                    {id: "b", name: "B", localRoot: "E:/tmp/b", direction: "both", paused: true},
                ]),
            },
            saveData: async () => undefined,
        };
        const pauseRes = await setAllLanSyncTasksPaused(fakePlugin, true);
        const pausedTasks = parseLanSyncTasks(fakePlugin.config.lanSyncTasks);
        const pauseOk = pauseRes.total === 2 && pauseRes.changed === 1 && pauseRes.pausedCount === 2 && pausedTasks.every(t => t.paused === true);
        const resumeRes = await setAllLanSyncTasksPaused(fakePlugin, false);
        const resumedTasks = parseLanSyncTasks(fakePlugin.config.lanSyncTasks);
        const resumeOk = resumeRes.total === 2 && resumeRes.changed === 2 && resumeRes.pausedCount === 0 && resumedTasks.every(t => t.paused !== true);
        return JSON.stringify({defaultOk, customOk, followOk, normOk, peerOk, hostOk, pauseOk, resumeOk});
    }

    /** 调试/测试：备份密码加密往返、错误密码拒绝、明文密码不写入导出备份 */
    async lanSyncBackupCryptoForTest(password = "test-pass-0499"): Promise<string> {
        const orig = this.config?.lanSyncBackupPassword;
        if (this.config) this.config.lanSyncBackupPassword = "should-not-leak-into-backup";
        let plainJson = "";
        try {
            plainJson = serializeLanSyncConfigBackup(this as any).json;
        } finally {
            if (this.config) this.config.lanSyncBackupPassword = orig;
        }
        const enc = await encryptLanSyncConfigBackup(plainJson, password);
        const plain = await decryptLanSyncConfigBackup(enc, password);
        let wrongError = "";
        try {
            await decryptLanSyncConfigBackup(enc, password + "-wrong");
        } catch (e) {
            wrongError = String((e as Error)?.message || e);
        }
        let emptyError = "";
        try {
            await decryptLanSyncConfigBackup(enc, "");
        } catch (e) {
            emptyError = String((e as Error)?.message || e);
        }
        let env: any = {};
        try { env = JSON.parse(enc); } catch { /* 忽略 */ }
        return JSON.stringify({
            encryptedDetected: isLanSyncEncryptedBackup(enc),
            plainDetected: isLanSyncEncryptedBackup(plainJson),
            passwordExcludedFromBackup: !plainJson.includes("should-not-leak-into-backup") && !plainJson.includes("lanSyncBackupPassword"),
            envelopeKind: env.kind,
            envelopeAlgorithm: `${env.kdf}/${env.cipher}/${env.iterations}`,
            envelopeHasPlainConfig: enc.includes("lanSyncTasks") || enc.includes("lanSyncToken"),
            decryptedMatches: plain === plainJson,
            wrongPasswordError: wrongError,
            emptyPasswordError: emptyError,
        });
    }

    /** 调试/测试:生成诊断支持包并返回条目清单、脱敏配置与运行态摘要（不落盘） */
    async lanSyncSupportBundleForTest(): Promise<string> {
        const bundle = await buildLanSyncSupportBundle(this as any);
        let cfg: any = {};
        let rt: any = {};
        try { cfg = JSON.parse(bundle.files["config.redacted.json"] || "{}"); } catch { /* 忽略 */ }
        try { rt = JSON.parse(bundle.files["runtime.json"] || "{}"); } catch { /* 忽略 */ }
        let zipSize = 0;
        try {
            const bytes = await bundle.zip.generateAsync({type: "uint8array"});
            zipSize = bytes.length || 0;
        } catch { /* 忽略 */ }
        const diagnostics = String(bundle.files["diagnostics.txt"] || "");
        return JSON.stringify({
            fileName: bundle.fileName,
            entries: Object.keys(bundle.files),
            zipSize,
            configRedacted: cfg,
            runtimeSummary: {
                concurrency: rt.concurrency,
                resolvedConcurrencyLimit: rt.resolvedConcurrencyLimit,
                resolvedProgressIntervalMs: rt.resolvedProgressIntervalMs,
                globalRunConditions: rt.globalRunConditions,
                links: rt.links,
                discovery: rt.discovery,
                tasks: rt.tasks,
                liveStatus: rt.liveStatus,
                states: rt.states,
                verboseLog: rt.verboseLog,
                backup: rt.backup,
            },
            diagnosticsChecks: {
                hasPullDelay: diagnostics.includes("对端聚合延迟"),
                hasConcurrency: diagnostics.includes("并发同步上限"),
                hasProgressInterval: diagnostics.includes("进度刷新间隔"),
                hasGlobalRunConditions: diagnostics.includes("全局运行条件"),
                hasDebugFacilities: diagnostics.includes("调试设施"),
                hasRequestLimit: diagnostics.includes("MaxRequestKiB"),
                hasFsWatcher: diagnostics.includes("FSWatcherEnabled"),
                hasBackupDir: diagnostics.includes("配置备份目录"),
                hasWritableDir: diagnostics.includes("inWritableDir"),
            },
        });
    }

    /** 调试/诊断:自动连接局域网同步状态(不含令牌) */
    lanSyncAutoConnectStatus(): string {
        return JSON.stringify(getLanSyncAutoConnectDebug());
    }

    /** 调试/诊断/手动立即触发一次自动连接(reason=network-change 可模拟换网) */
    async lanSyncAutoConnectNow(reason = "manual"): Promise<string> {
        await triggerLanSyncAutoConnectNow(this as any, reason);
        return this.lanSyncAutoConnectStatus();
    }

    /** 测试/诊断:模拟本机网卡 IPv4 列表(空字符串 = 恢复真实网卡),等轮询自动检测变化 */
    lanSyncAutoConnectSetNetworkForTest(ips = ""): string {
        setLanSyncAutoConnectNetworkForTest(ips ? ips.split(",").map(s => s.trim()).filter(Boolean) : null);
        return this.lanSyncAutoConnectStatus();
    }

    /**
     * 测试/诊断:原生 HTTP 桥热点发现(用模拟 CapacitorHttp 结果,不依赖真机)。
     * 覆盖:热点 /24 识别、主机扫描、令牌/共享根校验、错误共享根拒绝、旧地址回退。
     */
    async lanAutoSwitchNativeSimForTest(
        desktopIp = "192.168.165.58",
        sourceIp = "192.168.165.251",
        token = "tok285",
        rootId = "root285",
    ): Promise<string> {
        const timeoutError = (ip: string, source: string): string =>
            `failed to connect to /${ip} (port 39499) from /${source} (port 42388) after 500ms`;
        const parseUrl = (url: string): {host: string; path: string} => {
            const m = /^http:\/\/([^/:]+)(?::\d+)?(\/.*)?$/.exec(url);
            return {host: m?.[1] || "", path: m?.[2] || "/"};
        };
        const hotspotGet: NativeHttpGet = async (url, timeoutMs, headers) => {
            const {host, path} = parseUrl(url);
            if (path === "/api/lan-sync/ping") {
                if (host === desktopIp && headers?.["x-lansync-token"] === token) {
                    return {
                        status: 200,
                        data: {device: "Desktop285", roots: [{id: rootId, name: "桌面285", chunked: true}]},
                        ms: 12,
                    };
                }
                return {status: 0, error: "Failed to connect", ms: timeoutMs};
            }
            if (host === desktopIp) return {status: 426, ms: 20};
            if (subnetOf(host) === subnetOf(sourceIp)) return {error: timeoutError(host, sourceIp), ms: timeoutMs};
            return {error: timeoutError(host, "10.22.10.134"), ms: timeoutMs};
        };
        const simOpts = {
            urls: ["http://192.168.137.1:39499"],
            token,
            expectedRootId: rootId,
            nativeSubnetTimeoutMs: 5,
            nativeHostTimeoutMs: 5,
            nativeVerifyTimeoutMs: 300,
            nativeConcurrency: 64,
        };
        const subnets = await discoverNativeLocalSubnets(hotspotGet, 39499, {timeoutMs: 5, concurrency: 64});
        const alive = await scanNativeSubnetForServers(hotspotGet, subnetOf(desktopIp) || "", 39499, {timeoutMs: 5, concurrency: 64});
        const parsed = parseNativeErrorSource(timeoutError("192.168.165.240", sourceIp));
        const probes = buildSubnetProbeAddresses([0, 165]);
        const found = await nativeScanLanSyncServer(simOpts, hotspotGet);
        const wrongRoot = await nativeScanLanSyncServer({...simOpts, expectedRootId: "missing-root"}, hotspotGet);

        const savedIp = "192.168.137.1";
        const fallbackGet: NativeHttpGet = async (url, timeoutMs, headers) => {
            const {host, path} = parseUrl(url);
            if (path === "/api/lan-sync/ping" && host === savedIp && headers?.["x-lansync-token"] === token) {
                return {
                    status: 200,
                    data: {device: "SavedDesktop285", roots: [{id: rootId, name: "保存地址285"}]},
                    ms: 10,
                };
            }
            return {error: timeoutError(host, "10.22.10.134"), ms: timeoutMs};
        };
        const fallbackSubnets = await discoverNativeLocalSubnets(fallbackGet, 39499, {timeoutMs: 5, concurrency: 64});
        const fallback = await nativeScanLanSyncServer(simOpts, fallbackGet);
        // 走真实 createNativeHttpGet + scanLanSyncServer(nativeGet) 路径,验证 CapacitorHttp 适配层
        const prevCapacitor = (globalThis as any).Capacitor;
        let bridgeScan: any = null;
        try {
            (globalThis as any).Capacitor = {
                Plugins: {
                    CapacitorHttp: {
                        get: async (options: any) => {
                            const {host, path} = parseUrl(String(options?.url || ""));
                            if (path === "/api/lan-sync/ping") {
                                if (host === desktopIp && options?.headers?.["x-lansync-token"] === token) {
                                    return {status: 200, data: {device: "BridgeDesktop285", roots: [{id: rootId}]}};
                                }
                                throw new Error("Failed to connect");
                            }
                            if (host === desktopIp) return {status: 426, data: ""};
                            throw new Error(subnetOf(host) === subnetOf(sourceIp)
                                ? timeoutError(host, sourceIp)
                                : timeoutError(host, "10.22.10.134"));
                        },
                    },
                },
            };
            const bridgeGet = createNativeHttpGet();
            if (bridgeGet) {
                bridgeScan = await scanLanSyncServer({
                    ...simOpts,
                    urls: ["http://192.168.137.1:39499"],
                    nativeGet: bridgeGet,
                });
            }
        } finally {
            if (prevCapacitor === undefined) delete (globalThis as any).Capacitor;
            else (globalThis as any).Capacitor = prevCapacitor;
        }
        // 手机开热点(AP):本机网关 .1 立即拒绝,据此识别 192.168.43.0/24 并找到电脑 192.168.43.57
        const apDesktopIp = "192.168.43.57";
        const apGet: NativeHttpGet = async (url, timeoutMs, headers) => {
            const {host, path} = parseUrl(url);
            if (path === "/api/lan-sync/ping") {
                if (host === apDesktopIp && headers?.["x-lansync-token"] === token) {
                    return {status: 200, data: {device: "PhoneHotspotDesktop", roots: [{id: rootId}]}, ms: 8};
                }
                return {status: 0, error: "timeout", ms: timeoutMs};
            }
            if (host === "192.168.43.1") return {error: "Failed to connect", ms: 2};
            if (host === apDesktopIp) return {status: 426, ms: 12};
            if (subnetOf(host) === "192.168.43") return {error: "timeout", ms: timeoutMs};
            return {error: timeoutError(host, "10.22.10.134"), ms: timeoutMs};
        };
        const apOpts = {
            ...simOpts,
            urls: ["http://192.168.165.58:39499"],
            nativeSubnetTimeoutMs: 200,
            nativeHostTimeoutMs: 50,
            nativeVerifyTimeoutMs: 300,
        };
        const apSubnets = await discoverNativeLocalSubnets(apGet, 39499, {timeoutMs: 200, concurrency: 64});
        const apFound = await nativeScanLanSyncServer(apOpts, apGet);
        // 蜂窝默认网络误命中 10.42.0/24 且热点网关未快速拒绝时,兜底扫描常见热点网段仍能找回电脑
        const fallbackApGet: NativeHttpGet = async (url, timeoutMs, headers) => {
            const {host, path} = parseUrl(url);
            if (path === "/api/lan-sync/ping") {
                if (host === apDesktopIp && headers?.["x-lansync-token"] === token) {
                    return {status: 200, data: {device: "PhoneHotspotFallback", roots: [{id: rootId}]}, ms: 8};
                }
                return {status: 0, error: "timeout", ms: timeoutMs};
            }
            if (host === "192.168.43.1") return {error: "timeout", ms: timeoutMs};
            if (host === apDesktopIp) return {status: 426, ms: 12};
            if (subnetOf(host) === "10.42.0") return {error: timeoutError(host, "10.42.0.134"), ms: timeoutMs};
            if (subnetOf(host) === "192.168.43") return {error: "timeout", ms: timeoutMs};
            return {error: timeoutError(host, "10.42.0.134"), ms: timeoutMs};
        };
        const fallbackApSubnets = await discoverNativeLocalSubnets(fallbackApGet, 39499, {timeoutMs: 200, concurrency: 64});
        const fallbackApFound = await nativeScanLanSyncServer(apOpts, fallbackApGet);
        return JSON.stringify({
            subnets,
            alive: alive.map(item => item.ip),
            parsed,
            probe0: probes[0],
            probe165: probes[1],
            found,
            wrongRoot,
            fallbackSubnets,
            fallback,
            bridgeScan,
            apSubnets,
            apFound,
            fallbackApSubnets,
            fallbackApFound,
        });
    }

    /** 打开局域网同步诊断窗口 */
    openLanSyncDiagnostics(): void {
        openLanSyncDiagnosticsDialog(this as any);
    }

    async runOdSyncById(id: string, preview = false): Promise<string> {
        const task = parseOdSyncTasks(this.config.odSyncTasks).find(t => t.id === id);
        if (!task) throw new Error(`没有 OneDrive 同步任务「${id}」`);
        const report = await runOdSyncTask(this, task, preview);
        return formatLanSyncReport(report);
    }

    // 新标签页:切换固定 / 收藏(供文件树右键菜单调用)
    async togglePin(path: string): Promise<void> {
        // 虚拟文档:条目为思源文档(title 用树节点标签,由调用方刷新)
        const item = isVirtualPath(path)
            ? itemFromDoc(virtualId(path), virtualLabelFromDOM(path) || virtualId(path))
            : itemFromPath(path);
        const nowIn = await toggleInGroup(this as any, "pinned", item);
        showMessage(nowIn ? "已固定到新标签页" : "已取消固定", 2000, "info");
    }

    async toggleFavorite(path: string): Promise<void> {
        const item = isVirtualPath(path)
            ? itemFromDoc(virtualId(path), virtualLabelFromDOM(path) || virtualId(path))
            : itemFromPath(path);
        const nowIn = await toggleInGroup(this as any, "favorites", item);
        showMessage(nowIn ? "已收藏" : "已取消收藏", 2000, "info");
    }
    // 打开搜索面板
    openSearch(rootPath?: string): void {
        openSearchTab(this as any, rootPath || this.config.fileTreeRoot || WORKSPACE_ROOT);
    }

    // 打开快速切换(文件名/路径加权定位,不是全文搜索)
    openQuickSwitcher(initialQuery = ""): void {
        openQuickSwitcherDialog((path) => openFileTab(this as any, path), initialQuery, {}, this as any);
    }

    // 搜索图片:只列图片,同时匹配 AI 索引里的描述/标签/OCR
    openImageSearch(initialQuery = ""): void {
        openQuickSwitcherDialog((path) => openFileTab(this as any, path), initialQuery, {imageOnly: true}, this as any);
    }

    /** 按当前配置启动/停止后台自动识图；设置保存后立即生效。 */
    private applyImageAutoIndexer(options: {resetBaseline?: boolean} = {}): void {
        try {
            startImageAutoIndexer(this as any, {
                enabled: this.config.imageAutoIndex === true,
                onlyNew: this.config.imageAutoIndexOnlyNew !== false,
                whitelist: this.config.imageAutoIndexWhitelist || "",
                blacklist: this.config.imageAutoIndexBlacklist || "",
            }, options);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 启动后台自动识图失败:", e);
        }
    }

    /** 供设置页「查看运行状态」与诊断脚本读取；不持久化。 */
    imageAutoIndexStatus(): ReturnType<typeof getImageAutoIndexStatus> {
        return getImageAutoIndexStatus();
    }

    // 打开终端
    openTerminal(cwd?: string): void {
        openTerminalTab(this as any, cwd);
    }

    // 获取文件树根目录(供 Dock 调用)
    getFileTreeRoot(): string {
        return this.config.fileTreeRoot || WORKSPACE_ROOT;
    }

    // 设置文件树根目录(供 Dock 切换根目录时调用)
    async setFileTreeRoot(path: string): Promise<void> {
        this.config.fileTreeRoot = path;
        await saveConfig(this, this.config);
    }

    // 主题同步:观察 data-theme 属性变化
    // 思源明暗模式切换时,按用户偏好应用主题;无扩展主题时回退到思源配色
    private startThemeSync(): void {
        this.themeObserver = new MutationObserver(() => {
            const isDark = getCurrentMode() === 1;
            if (!applyThemeByPreference(this.config.colorTheme, isDark)) {
                applyTheme(getCurrentMode());
            }
        });
        this.themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["data-theme"],
        });
    }

    // 按用户偏好应用代码主题与图标主题
    public applyConfiguredThemes(): void {
        const isDark = getCurrentMode() === 1;
        if (!applyThemeByPreference(this.config.colorTheme, isDark)) {
            applyTheme(getCurrentMode());
        }
        // 内部会派发 ICON_THEME_CHANGED_EVENT,已在下方 onload 统一监听刷新
        activateIconThemeByPreference(this.config.iconTheme);
    }

    // 重建设置面板中主题下拉的选项(扩展安装/卸载后调用)
    public refreshThemeSettingUI(): void {
        if (this.colorThemeSelect) {
            const themes = getLoadedThemes();
            const cur = this.config.colorTheme;
            this.colorThemeSelect.innerHTML = [
                `<option value="">自动(优先扩展主题)</option>`,
                `<option value="__siyuan__">思源配色(不使用扩展主题)</option>`,
                ...themes.map(t => `<option value="${escapeAttr(t.name)}">${escapeText(t.label)}(${t.base === "vs" ? "亮色" : "暗色"})</option>`),
            ].join("");
            this.colorThemeSelect.value =
                cur === "__siyuan__" || themes.some(t => t.name === cur) ? cur : "";
        }
        if (this.iconThemeSelect) {
            const iconThemes = getLoadedIconThemes();
            const cur = this.config.iconTheme;
            this.iconThemeSelect.innerHTML = [
                `<option value="">自动(优先扩展主题，无则内置 Material)</option>`,
                `<option value="__none__">思源内置图标</option>`,
                ...iconThemes.map(t => `<option value="${escapeAttr(t.extensionId)}">${escapeText(t.label)}</option>`),
            ].join("");
            this.iconThemeSelect.value =
                cur === "__none__" || iconThemes.some(t => t.extensionId === cur) ? cur : "";
        }
    }

    // 顶栏「扩展市场」图标显隐跟随配置;设置面板保存 / settings.json 变更后调用,立即生效
    private applyMarketTopBarIcon(): void {
        if (!this.marketTopBarIconEl) return;
        this.marketTopBarIconEl.style.display = this.config?.marketTopBarIcon === false ? "none" : "";
    }

    // 构建设置面板页(VS Code 式:左分类树 + 右内容,面板框架见 settings/plugin-settings-dialog.ts)。
    // 普通设置行按页聚合,页 DOM 只构建一次;编辑器页由 editor-settings-ui 提供构建器。
    private buildSettingItems(): void {
        const panel = this.settingsPanel!;
        const pageRows = new Map<string, HTMLElement[]>();
        const addRow = (page: string, title: string, description: string, control: HTMLElement): void => {
            let rows = pageRows.get(page);
            if (!rows) {
                rows = [];
                pageRows.set(page, rows);
            }
            rows.push(settingsRow(title, description, control));
        };
        const addRowsPage = (id: string, label: string, parent?: string): void => {
            const rows = pageRows.get(id) || [];
            const host = document.createElement("div");
            host.className = "syfe-set__page";
            rows.forEach(r => host.appendChild(r));
            panel.addPage({id, label, parent, build: () => host});
        };

        // ---------- 代码编辑器(父页 + 子分类二级树节点) ----------
        // 全部编辑器设置项(自动换行、字体、缩进、光标、导航窗格……)。
        // 这些控件改的是 settings.json,与直接编辑该文件完全等价 —— 见 settings/ 目录。
        panel.addPage({id: "editor", label: "代码编辑器", build: () => buildEditorAllPanel()});
        for (const sub of getEditorSubgroups()) {
            panel.addPage({
                id: "editor:" + sub.name,
                label: `${sub.name} (${sub.count})`,
                parent: "editor",
                build: () => buildEditorGroupPanel(sub.name),
            });
        }

        // ---------- 标签 ----------
        const tagManageBtn = document.createElement("button");
        tagManageBtn.className = "b3-button b3-button--outline";
        tagManageBtn.textContent = "管理标签…";
        tagManageBtn.addEventListener("click", () => {
            openTagManagerDialog(this, () => this.refreshFileTrees());
        });
        addRow("tags", "标签", "管理预设标签(支持嵌套、颜色、图标);在文件树右键条目可打标签,工具栏标签按钮可按标签筛选", tagManageBtn);

        // ---------- 文件与打开 ----------
        // 自定义打开方式(预置 VS Code / PyCharm / Cursor / Windsurf / 记事本 / 资源管理器,可增删改)
        const openWithBtn = document.createElement("button");
        openWithBtn.className = "b3-button b3-button--outline";
        openWithBtn.textContent = "管理打开方式…";
        openWithBtn.addEventListener("click", () => {
            openOpenWithManagerDialog(this, () => this.refreshFileTrees());
        });
        addRow("openFiles", "自定义打开方式", "为文件与文件夹配置「用 XX 打开」的入口(预置 VS Code / PyCharm / Cursor / Windsurf / 记事本 / 资源管理器,可自行增删改命令与参数);配置后出现在文件树、虚拟文档树、搜索结果的右键「打开方式」里", openWithBtn);

        // 接管思源文档内打开文件(open-asset/open-link 事件)
        this.docOpenTakeoverSelect = document.createElement("select");
        this.docOpenTakeoverSelect.className = "b3-select";
        this.docOpenTakeoverSelect.innerHTML =
            `<option value="off">不接管</option>` +
            `<option value="exts">指定扩展名</option>` +
            `<option value="all">全部接管</option>`;
        addRow("openFiles", "接管文档内打开文件", "点击文档里的 assets/ 链接、file:// 或本地路径文件时,改用本插件的编辑器打开(按扩展名自动分派 markdown/图片/媒体/office 页签);仅思源文档内的链接生效", this.docOpenTakeoverSelect);
        this.docOpenTakeoverExtsInput = document.createElement("input");
        this.docOpenTakeoverExtsInput.className = "b3-text-field";
        this.docOpenTakeoverExtsInput.placeholder = "md,txt,log";
        addRow("openFiles", "接管扩展名", "「指定扩展名」模式下生效,逗号分隔,如 md,txt,log;留空则不接管任何类型", this.docOpenTakeoverExtsInput);

        // 表格格式化填充列宽（参考 Obsidian Advanced Tables: Pad cell width using spaces）
        this.tableFormatPadCellsInput = document.createElement("input");
        this.tableFormatPadCellsInput.type = "checkbox";
        this.tableFormatPadCellsInput.className = "b3-switch";
        addRow("openFiles", "表格格式化按列宽填充空格", "开启时「格式化表格」用空格把各列补齐到最宽内容，并同步展开分隔行（默认开启）；关闭则用紧凑格式（不补空格、去掉单元格与管道间多余空格），对应 Advanced Tables 的 Pad cell width using spaces 设置", this.tableFormatPadCellsInput);

        // 关闭未保存标签页时的行为
        this.closeUnsavedSelect = document.createElement("select");
        this.closeUnsavedSelect.className = "b3-select";
        this.closeUnsavedSelect.innerHTML =
            `<option value="ask">每次询问(保存 / 放弃)</option>` +
            `<option value="discard">不提示,直接放弃修改</option>` +
            `<option value="save">不提示,直接保存</option>`;
        addRow("openFiles", "关闭未保存标签页时", "关闭有未保存修改的编辑器 / Markdown / 笔记本 / Office 页签时的行为;「直接放弃」丢失的修改无法找回", this.closeUnsavedSelect);

        // 文档内链接接管打开:是否用分栏
        this.takeoverSplitOpenInput = document.createElement("input");
        this.takeoverSplitOpenInput.type = "checkbox";
        this.takeoverSplitOpenInput.className = "b3-switch";
        addRow("openFiles", "接管打开用分栏", "在思源文档里点击链接被本插件接管打开文件时,用右侧分栏打开(文档与文件同屏);关闭则在当前页签区打开", this.takeoverSplitOpenInput);

        // Markdown 默认模式(对齐 Obsidian:实时预览 / 源码 / 阅读)
        this.markdownModeSelect = document.createElement("select");
        this.markdownModeSelect.className = "b3-select";
        this.markdownModeSelect.innerHTML = `
            <option value="live">实时预览</option>
            <option value="source">源码</option>
            <option value="reading">阅读</option>`;
        addRow("openFiles", "Markdown 默认模式", "打开 .md 文件时的默认模式,Tab 顶部可随时切换。实时预览=边写边渲染(光标行显示源码);源码=纯文本;阅读=完整渲染且只读。超过 512KB 的大文件始终以源码模式打开", this.markdownModeSelect);

        // 文本页签自动保存:从 Obsidian save-control 迁移;覆盖 Markdown / 代码文本页签,默认关闭,避免意外写远程/同步目录
        this.markdownAutoSaveSelect = document.createElement("select");
        this.markdownAutoSaveSelect.className = "b3-select";
        this.markdownAutoSaveSelect.innerHTML =
            `<option value="0">关闭(手动保存)</option>` +
            `<option value="10">停顿 10 秒后保存</option>` +
            `<option value="15">停顿 15 秒后保存</option>` +
            `<option value="30">停顿 30 秒后保存</option>` +
            `<option value="60">停顿 60 秒后保存</option>` +
            `<option value="120">停顿 2 分钟后保存</option>`;
        addRow("openFiles", "文本页签自动保存", "编辑停顿达到设定时间后自动保存 Markdown(实时预览/源码)与代码文本页签；自动保存保留会话基线，「放弃更改」会连同已自动保存的磁盘内容一起回滚。默认关闭", this.markdownAutoSaveSelect);

        // 保存状态栏指示器(参考 Obsidian save-control):圆点 + 未保存列表入口
        this.statusIndicatorEnabledInput = document.createElement("input");
        this.statusIndicatorEnabledInput.type = "checkbox";
        this.statusIndicatorEnabledInput.className = "b3-switch";
        addRow("openFiles", "状态栏保存状态", "底部状态栏显示保存状态圆点(绿=已保存 / 蓝=有待保存更改)；悬停列出未保存文件名(最多 5 个)，点击打开未保存文件列表。参考 Obsidian save-control", this.statusIndicatorEnabledInput);

        this.savedStatusColorInput = document.createElement("input");
        this.savedStatusColorInput.type = "color";
        this.savedStatusColorInput.className = "syfe-savecolor";
        addRow("openFiles", "已保存状态颜色", "所有文件均已保存时，状态栏保存圆点的颜色", this.savedStatusColorInput);

        this.pendingStatusColorInput = document.createElement("input");
        this.pendingStatusColorInput.type = "color";
        this.pendingStatusColorInput.className = "syfe-savecolor";
        addRow("openFiles", "待保存状态颜色", "存在未保存文件时，状态栏保存圆点的颜色", this.pendingStatusColorInput);

        this.statusIconSizeInput = document.createElement("input");
        this.statusIconSizeInput.type = "number";
        this.statusIconSizeInput.min = "8";
        this.statusIconSizeInput.max = "48";
        this.statusIconSizeInput.step = "1";
        this.statusIconSizeInput.className = "b3-text-field";
        this.statusIconSizeInput.placeholder = "16";
        addRow("openFiles", "保存状态图标大小 (px)", "状态栏保存圆点字号，范围 8–48 px，默认 16", this.statusIconSizeInput);

        const docPointsBtn = document.createElement("button");
        docPointsBtn.className = "b3-button b3-button--outline";
        docPointsBtn.textContent = "提取文档要点…";
        docPointsBtn.addEventListener("click", () => openDocHighlightsDialog(this));
        addRow("openFiles", "文档要点", "从 Obsidian doc-assist 迁移的只读提取：扫描当前可见 Markdown，按标题/加粗/高亮/斜体/下划线/行内代码/代码块/标签/双链/链接/块引用聚合，点击跳行，也可复制为 Markdown 列表", docPointsBtn);

        const docCleanBtn = document.createElement("button");
        docCleanBtn.className = "b3-button b3-button--outline";
        docCleanBtn.textContent = "文档清洗…";
        docCleanBtn.addEventListener("click", () => openDocCleanDialog(this));
        addRow("openFiles", "文档清洗", "从 Obsidian doc-assist 迁移的写入型清洗：压缩连续空行、去行尾空白、中英文加空格、移除不可见字符、清理 AI 引用标记；先预览，点击应用才写回并保存，只处理当前源码页签", docCleanBtn);

        const docAssistActionsBtn = document.createElement("button");
        docAssistActionsBtn.className = "b3-button b3-button--outline";
        docAssistActionsBtn.textContent = "选区加工…";
        docAssistActionsBtn.addEventListener("click", () => openDocAssistActionsDialog(this));
        addRow("openFiles", "文档选区加工", "继续迁移 Obsidian doc-assist 的选区命令：合并选区为列表、单换行⇋段落、中英双子段落拆分、断尾求真、删前段；断尾/删前段会先确认，全部自动保存", docAssistActionsBtn);

        const linterBtn = document.createElement("button");
        linterBtn.className = "b3-button b3-button--outline";
        linterBtn.textContent = "笔记格式化…";
        linterBtn.addEventListener("click", () => openLinterDialog(this as any));
        addRow("openFiles", "笔记格式化（Linter）", "参考 Obsidian Linter 的规则化格式化：${LINTER_RULES.length} 条规则覆盖 YAML frontmatter 空白/去重/排序/压缩、tags 去 #、数组去重与排序、aliases/tags 字段补齐、标题写入 title/aliases、特殊字符转义、创建/修改时间戳、Dataview 行内字段移入 YAML、标题层级/行首/空行/末尾标点/英文标题式大小写/文件名标题、列表标记/项目符号/编号/空项/连续标记、链接内空格与裸 URL、引用块与引用块留空、脚注格式/排序/移到文末/重新编号/标点后置、强调符号、段落留空与续行、省略号/弯引号规范化、中英文间距、正文标签迁入 YAML、中文标点两侧去空格、连字符断行、连续空格、空代码围栏默认语言、行首空格转 Tab、分隔线留空、代码围栏、换行与空行、移除指定 YAML 键、强制 YAML 值引号、YAML 数组单行/多行写法、常见英文拼写纠错，并支持自定义正则替换规则（按顺序应用、默认跳过代码块）；另有 8 条粘贴清理规则（引用块缩进延续、避免重复待办/列表标记、省略号、合并断行连字符、去首尾空白、去引用残留脚注、压缩连续空行，源码与渲染编辑面粘贴时生效）；支持全选/全不选/恢复默认，先预览再写回当前笔记", linterBtn);

        // 按功能合并进来的 Obsidian 缺失能力：都挂在文档工具里，不再单开模块
        const headingToolsBtn = document.createElement("button");
        headingToolsBtn.className = "b3-button b3-button--outline";
        headingToolsBtn.textContent = "标题拆分 / 合并…";
        headingToolsBtn.addEventListener("click", () => openHeadingToolsDialog(this as any));
        addRow("openFiles", "标题工具", "按 H1~H6 拆分当前笔记（继承 frontmatter、可生成索引）、按文件/同名标题/文件夹合并、展开 [[笔记#标题]] 章节正文", headingToolsBtn);

        const noteInsightsBtn = document.createElement("button");
        noteInsightsBtn.className = "b3-button b3-button--outline";
        noteInsightsBtn.textContent = "笔记速览…";
        noteInsightsBtn.addEventListener("click", () => openNoteInsightsDialog(this as any));
        addRow("openFiles", "笔记速览", "在当前笔记 / 当前文件夹 / 全库中扫描高亮、加粗、代码、引述、标签五类内容；全部类型时按类别分组显示，支持默认范围/默认分类、自动跟随当前笔记、frontmatter 属性标签、子目录递归、代码预览行数与扫描上限设置（note-insights.json）", noteInsightsBtn);

        const relatedNotesBtn = document.createElement("button");
        relatedNotesBtn.className = "b3-button b3-button--outline";
        relatedNotesBtn.textContent = "相关笔记…";
        relatedNotesBtn.addEventListener("click", () => openRelatedNotesDialog(this as any));
        addRow("openFiles", "相关笔记", "用当前笔记或手动关键词，在全库 Markdown 中按本地 TF-IDF 相似度找相关笔记，显示相关度、片段与共同词，并支持命令面板随机打开一条相关笔记；不联网、不建向量库", relatedNotesBtn);

        const quickAddBtn = document.createElement("button");
        quickAddBtn.className = "b3-button b3-button--outline";
        quickAddBtn.textContent = "快速添加…";
        quickAddBtn.addEventListener("click", () => void openQuickAddDialog(this));
        addRow("openFiles", "快速添加", "追加/前置到每日笔记或指定笔记、按标题新建笔记、插入模板、加入 planner 待办收集箱，或捕获当前选区；支持 DATE/VALUE/VDATE/SELECTION/FIELD 等格式变量与宏步骤（等待/执行命令/嵌套宏/选区）", quickAddBtn);

        const nestedPropsBtn = document.createElement("button");
        nestedPropsBtn.className = "b3-button b3-button--outline";
        nestedPropsBtn.textContent = "嵌套属性编辑…";
        nestedPropsBtn.addEventListener("click", () => void openNestedPropertiesDialog(this));
        addRow("openFiles", "嵌套属性编辑", "把 frontmatter 里的对象 / 数组解析成可展开树，就地编辑标量、增删键与数组项、上下移动后写回 frontmatter", nestedPropsBtn);

        const metaBindBtn = document.createElement("button");
        metaBindBtn.className = "b3-button b3-button--outline";
        metaBindBtn.textContent = "元数据绑定…";
        metaBindBtn.addEventListener("click", () => void openMetaBindDialog(this));
        addRow("openFiles", "元数据绑定", "解析笔记里的 INPUT[type:字段名] / VIEW[{字段}][标签] 声明：在编辑器中内联渲染为实时控件并写回 frontmatter，同时提供弹窗表单与字段声明生成器；支持 text/textarea/number/slider/toggle/date/time/datetime/select/multiselect/suggester/list/url/email/password", metaBindBtn);

        const pdfCenterBtn = document.createElement("button");
        pdfCenterBtn.className = "b3-button b3-button--outline";
        pdfCenterBtn.textContent = "PDF 标注与引用…";
        pdfCenterBtn.addEventListener("click", () => openPdfAnnotationDialog(this as any));
        addRow("openFiles", "PDF 标注与引用", "合并 pdf-plus / pdf-studio：解析 Markdown 中的 PDF 页链接与选区引用，按 PDF 聚合、插入引用、导出 Markdown 报告，支持扫描设置（扫描篇数上限、批注条数上限、是否解析嵌入写法、提取文本按页分节、选区高亮开关、报告路径与默认颜色并持久化）；命令面板可直接复制当前选区引用/页链接、提取文本（可选按页分节）、导出或插入原生批注、生成全库或当前 PDF 报告；PDF 页签也可从剪贴板查词", pdfCenterBtn);

        const configProfilesBtn = document.createElement("button");
        configProfilesBtn.className = "b3-button b3-button--outline";
        configProfilesBtn.textContent = "配置方案…";
        configProfilesBtn.addEventListener("click", () => void openConfigProfilesDialog(this));
        addRow("openFiles", "配置方案", "把当前插件配置保存为多套命名快照：方案描述、复制/重命名/删除、覆盖、编辑方案 JSON、应用前差异预览与二次确认、JSON 导入导出；切换前自动备份当前配置", configProfilesBtn);

        const textExtractorBtn = document.createElement("button");
        textExtractorBtn.className = "b3-button b3-button--outline";
        textExtractorBtn.textContent = "文本提取与缓存…";
        textExtractorBtn.addEventListener("click", () => void openTextExtractorSettingsDialog(this));
        addRow("openFiles", "文本提取（Text Extractor）", "从 PDF / Office（docx、xlsx、pptx、epub 等）与图片（本机 OCR）提取纯文本并缓存：文件树右键可复制到剪贴板、创建提取笔记、清除单文件缓存；设置缓存位置（集中式插件数据目录 / 相邻式原文件旁 .text-extractor.json）、右键菜单开关，支持预览提取文本与一键清空缓存，配置保存在 text-extractor.json", textExtractorBtn);

        // 记住阅读/编辑位置:从 Obsidian scrolling 迁移;只存行号,跨字号/窗口宽度仍有效
        this.rememberScrollPositionInput = document.createElement("input");
        this.rememberScrollPositionInput.type = "checkbox";
        this.rememberScrollPositionInput.className = "b3-switch";
        addRow("openFiles", "记住光标/滚动位置", "关闭再打开 Markdown 时按下方「位置恢复方式」回到上次位置（CM6 编辑/阅读态），默认开启", this.rememberScrollPositionInput);

        this.scrollingRestoreModeSelect = document.createElement("select");
        this.scrollingRestoreModeSelect.className = "b3-select";
        this.scrollingRestoreModeSelect.innerHTML = `
            <option value="top">打开时到顶部</option>
            <option value="bottom">打开时到底部</option>
            <option value="cursor">恢复上次光标行</option>
            <option value="scroll">恢复上次滚动位置</option>`;
        addRow("openFiles", "位置恢复方式", "Obsidian scrolling remember file state：重新打开 Markdown 时到顶部 / 到底部 / 回上次光标行 / 回上次像素滚动位置", this.scrollingRestoreModeSelect);

        this.scrollingRememberLimitInput = document.createElement("input");
        this.scrollingRememberLimitInput.type = "number";
        this.scrollingRememberLimitInput.min = "0";
        this.scrollingRememberLimitInput.max = "50000";
        this.scrollingRememberLimitInput.step = "1";
        this.scrollingRememberLimitInput.className = "b3-text-field";
        this.scrollingRememberLimitInput.style.width = "110px";
        this.scrollingRememberLimitInput.placeholder = "2000（0=不限）";
        addRow("openFiles", "记住位置文件上限", "最多记住多少个文件的光标/滚动位置；0 表示不限制（上限 50000）", this.scrollingRememberLimitInput);

        this.scrollingRememberKeepOldestInput = document.createElement("input");
        this.scrollingRememberKeepOldestInput.type = "checkbox";
        this.scrollingRememberKeepOldestInput.className = "b3-switch";
        addRow("openFiles", "超限时保留最旧位置", "开启后超过文件上限时保留最早记录、淘汰最新记录；关闭则保留最近使用的位置", this.scrollingRememberKeepOldestInput);

        this.scrollingRestoreDelayInput = document.createElement("input");
        this.scrollingRestoreDelayInput.type = "number";
        this.scrollingRestoreDelayInput.min = "0";
        this.scrollingRestoreDelayInput.max = "3000";
        this.scrollingRestoreDelayInput.step = "50";
        this.scrollingRestoreDelayInput.className = "b3-text-field";
        this.scrollingRestoreDelayInput.style.width = "110px";
        this.scrollingRestoreDelayInput.placeholder = "300";
        addRow("openFiles", "恢复位置延迟(ms)", "Obsidian scrolling remember file state：重新打开文件后等待多少毫秒再恢复滚动位置（默认 300ms，0–3000）", this.scrollingRestoreDelayInput);

        this.scrollingRestoreInitialOnlyInput = document.createElement("input");
        this.scrollingRestoreInitialOnlyInput.type = "checkbox";
        this.scrollingRestoreInitialOnlyInput.className = "b3-switch";
        addRow("openFiles", "每个文件只恢复一次", "开启后同一次会话中每个文件只在首次打开时恢复位置，之后再次切回不重复跳转", this.scrollingRestoreInitialOnlyInput);

        this.scrollingRememberSaveOnExitInput = document.createElement("input");
        this.scrollingRememberSaveOnExitInput.type = "checkbox";
        this.scrollingRememberSaveOnExitInput.className = "b3-switch";
        addRow("openFiles", "位置只在退出时落盘", "开启后滚动位置只保存在内存，等插件卸载/思源退出时再写入本地文件（减少磁盘写入；异常退出可能丢失）", this.scrollingRememberSaveOnExitInput);

        this.scrollingRestorePdfInput = document.createElement("input");
        this.scrollingRestorePdfInput.type = "checkbox";
        this.scrollingRestorePdfInput.className = "b3-switch";
        addRow("openFiles", "记住 PDF 阅读位置", "Obsidian scrolling restoreScrollPdf 的桌面扩展：开启后重新打开 PDF 页签时恢复上次滚动位置，并沿用上面的恢复方式（回顶/到底/恢复滚动）、延迟与位置落盘策略", this.scrollingRestorePdfInput);

        // 全局阅读模式:Markdown 默认只读打开(优先级高于上面的默认模式)
        this.globalReadingModeInput = document.createElement("input");
        this.globalReadingModeInput.type = "checkbox";
        this.globalReadingModeInput.className = "b3-switch";
        addRow("openFiles", "全局阅读模式", "开启后所有 Markdown 文件默认以「阅读」(只读渲染)方式打开,需要编辑时再用页签顶部的按钮切换;关闭则使用上面的「Markdown 默认模式」", this.globalReadingModeInput);

        // 移动端默认禁用编辑:移动端全屏编辑器/Markdown 打开时先只读,顶部工具条的锁按钮可临时切换
        this.mobileDefaultReadOnlyInput = document.createElement("input");
        this.mobileDefaultReadOnlyInput.type = "checkbox";
        this.mobileDefaultReadOnlyInput.className = "b3-switch";
        addRow("openFiles", "移动端默认禁用编辑", "默认开启;移动端打开文件时先进入只读,需要修改时点顶部「编辑」;文档树工具栏的锁按钮也能快速切换这个默认值。桌面端不受影响", this.mobileDefaultReadOnlyInput);

        // Markdown 编辑器引擎(live 态的编辑面;对新开页签生效)
        this.markdownEditorSelect = document.createElement("select");
        this.markdownEditorSelect.className = "b3-select";
        this.markdownEditorSelect.innerHTML = `
            <option value="cm6">CodeMirror 6(CM6)</option>
            <option value="vditor" disabled>Vditor(所见即所得)（已废弃）</option>
            <option value="structured" disabled>结构化内核(ProseMirror)（已废弃）</option>`;
        addRow("openFiles", "Markdown 编辑器", "Markdown 编辑器现仅保留 CodeMirror 6(cm6)。Vditor 与结构化内核(ProseMirror)编辑器已废弃,旧配置会自动迁移到 cm6;对新开页签生效。阅读模式的渲染引擎由下面的独立设置决定", this.markdownEditorSelect);

        // 阅读模式引擎:现仅保留 CM6 只读富渲染;vditor / structured 标记为已废弃
        this.markdownReadingEngineSelect = document.createElement("select");
        this.markdownReadingEngineSelect.className = "b3-select";
        this.markdownReadingEngineSelect.innerHTML = `
            <option value="cm6">CodeMirror 6(只读富渲染)</option>
            <option value="vditor" disabled>Vditor(静态阅读)（已废弃）</option>
            <option value="structured" disabled>结构化内核(ProseMirror 只读)（已废弃）</option>`;
        addRow("openFiles", "Markdown 阅读模式引擎", "阅读(只读)模式现仅保留 CodeMirror 6(CM6)只读富渲染。Vditor 与结构化内核(ProseMirror)阅读引擎已废弃,旧配置会自动迁移到 cm6;对新开页签或重新点「阅读」按钮生效", this.markdownReadingEngineSelect);

        // 任意位置折叠:标题 / 列表 / 围栏代码 / frontmatter(obsidian fold-anywhere)
        this.cm6FoldAnywhereInput = document.createElement("input");
        this.cm6FoldAnywhereInput.type = "checkbox";
        this.cm6FoldAnywhereInput.className = "b3-switch";
        addRow("openFiles", "CM6 任意位置折叠", "Markdown 编辑器 = cm6 时生效:标题折到下一个同级标题、列表按缩进折子树、围栏代码折到收围栏、frontmatter 折到结尾、成对标记区间折叠;折叠槽可点击,快捷键 Ctrl-Shift-[ / ]  与 foldKeymap 一致", this.cm6FoldAnywhereInput);
        const makeFoldMarkerInput = (value: string, placeholder: string) => {
            const input = document.createElement("input");
            input.type = "text";
            input.className = "b3-text-field";
            input.value = value;
            input.placeholder = placeholder;
            input.style.width = "220px";
            return input;
        };
        this.cm6FoldStartMarkerInput = makeFoldMarkerInput(this.config.cm6FoldStartMarker || DEFAULT_CONFIG.cm6FoldStartMarker, "%% REGION %%");
        addRow("openFiles", "折叠：区域起始标记", "标记区间起点与终点（纯文本匹配）；在编辑器命令面板可用「折叠：包裹选区并折叠」「折叠：插入区域起始标记」等命令", this.cm6FoldStartMarkerInput);
        this.cm6FoldEndMarkerInput = makeFoldMarkerInput(this.config.cm6FoldEndMarker || DEFAULT_CONFIG.cm6FoldEndMarker, "%% ENDREGION %%");
        addRow("openFiles", "折叠：区域结束标记", "与起始标记成对匹配，支持同一行多组与嵌套", this.cm6FoldEndMarkerInput);
        this.cm6FoldLineStartMarkerInput = makeFoldMarkerInput(this.config.cm6FoldLineStartMarker || DEFAULT_CONFIG.cm6FoldLineStartMarker, "%% LINEFOLDSTART %%");
        addRow("openFiles", "折叠：按行起始标记", "必须位于行尾；折叠从该行行尾到下一个含按行结束标记的行行尾", this.cm6FoldLineStartMarkerInput);
        this.cm6FoldLineEndMarkerInput = makeFoldMarkerInput(this.config.cm6FoldLineEndMarker || DEFAULT_CONFIG.cm6FoldLineEndMarker, "%% LINEFOLDEND %%");
        addRow("openFiles", "折叠：按行结束标记", "必须位于行尾，与最近的按行起始标记配对", this.cm6FoldLineEndMarkerInput);
        this.cm6FoldAutoFoldInput = document.createElement("input");
        this.cm6FoldAutoFoldInput.type = "checkbox";
        this.cm6FoldAutoFoldInput.className = "b3-switch";
        addRow("openFiles", "折叠：打开文档时自动折叠标记区间", "打开或切换含成对标记的文档时自动折叠全部区域与按行区间；关闭后仍可手动点击标记芯片或使用命令折叠", this.cm6FoldAutoFoldInput);
        this.cm6FoldRememberStateInput = document.createElement("input");
        this.cm6FoldRememberStateInput.type = "checkbox";
        this.cm6FoldRememberStateInput.className = "b3-switch";
        addRow("openFiles", "折叠：记住每个文件的折叠状态", "重新打开或切回文档时恢复上次折叠的标题/列表/标记区间（按行文本锚点定位，文档增删行后仍能匹配）；若上次已全部展开则不再自动折叠标记", this.cm6FoldRememberStateInput);

        // Git 行作者信息(obsidian-git Line Authoring 等价):行尾显示作者首字母 + 提交日期，点击复制提交 hash
        this.gitLineAuthoringInput = document.createElement("input");
        this.gitLineAuthoringInput.type = "checkbox";
        this.gitLineAuthoringInput.className = "b3-switch";
        addRow("openFiles", "Git 行作者信息", "Markdown 编辑器 = cm6 的实时编辑/源码态生效:仓库内的本地文件每行末尾显示「作者首字母 · 提交日期」，按提交年龄着色，未提交行显示 +++，点击可复制完整提交哈希；也可在命令面板用「Git: 切换行作者信息」随时开关", this.gitLineAuthoringInput);

        // Git 编辑区变更标记(obsidian-git Signs in the Editor 等价)
        this.gitEditorSignsInput = document.createElement("input");
        this.gitEditorSignsInput.type = "checkbox";
        this.gitEditorSignsInput.className = "b3-switch";
        addRow("openFiles", "Git 编辑区变更标记（Hunk）", "Markdown 编辑器 = cm6 的实时编辑/源码态生效:在「工作区 vs 暂存区」有改动的行前显示 +（新增）/ ~（修改）/ −（删除）标记与行底色；点击标记暂存该 Hunk，右键可暂存/还原/预览/复制补丁；命令面板提供上下 Hunk 跳转与暂存/还原/预览光标处 Hunk。也可用「Git: 切换编辑区变更标记」随时开关", this.gitEditorSignsInput);

        this.hoverEditorInput = document.createElement("input");
        this.hoverEditorInput.type = "checkbox";
        this.hoverEditorInput.className = "b3-switch";
        addRow("openFiles", "链接悬停编辑窗（Hover Editor）", "鼠标停在 Markdown 编辑/阅读态的双链或链接上约 0.3 秒，浮出目标笔记悬浮窗，可直接编辑并自动保存；支持预览/编辑切换、固定、打开完整页签；图片链接显示缩略预览", this.hoverEditorInput);

        const mkNumInput = (placeholder: string) => {
            const el = document.createElement("input");
            el.type = "number";
            el.className = "b3-text-field";
            el.style.width = "110px";
            el.placeholder = placeholder;
            return el;
        };
        const mkTextInput = (placeholder: string) => {
            const el = document.createElement("input");
            el.type = "text";
            el.className = "b3-text-field";
            el.style.width = "110px";
            el.placeholder = placeholder;
            return el;
        };
        const mkCheckInput = () => {
            const el = document.createElement("input");
            el.type = "checkbox";
            el.className = "b3-switch";
            return el;
        };
        this.hoverEditorTriggerDelayInput = mkNumInput("300");
        addRow("openFiles", "Hover Editor：悬停触发延迟 (ms)", "鼠标停在链接上多久后显示悬浮窗，0-10000，默认 300", this.hoverEditorTriggerDelayInput);
        this.hoverEditorCloseDelayInput = mkNumInput("600");
        addRow("openFiles", "Hover Editor：关闭延迟 (ms)", "鼠标移出悬浮窗后多久自动关闭，0-10000，默认 600", this.hoverEditorCloseDelayInput);
        this.hoverEditorAutoPinInput = document.createElement("select");
        this.hoverEditorAutoPinInput.className = "b3-select";
        this.hoverEditorAutoPinInput.innerHTML = `<option value="onMove">拖动/缩放后固定</option><option value="always">总是固定</option>`;
        addRow("openFiles", "Hover Editor：自动固定", "拖动或缩放悬浮窗后自动固定（默认），或打开即固定", this.hoverEditorAutoPinInput);
        this.hoverEditorInitialWidthInput = mkTextInput("400px");
        addRow("openFiles", "Hover Editor：初始宽度", "支持 px / vw / vh / % / rem，默认 400px", this.hoverEditorInitialWidthInput);
        this.hoverEditorInitialHeightInput = mkTextInput("340px");
        addRow("openFiles", "Hover Editor：初始高度", "支持 px / vw / vh / % / rem，默认 340px", this.hoverEditorInitialHeightInput);
        this.hoverEditorAutoFocusInput = mkCheckInput();
        addRow("openFiles", "Hover Editor：打开时聚焦", "悬浮窗打开时成为当前活动窗格并接收键盘焦点（默认开启）", this.hoverEditorAutoFocusInput);
        this.hoverEditorRollDownInput = mkCheckInput();
        addRow("openFiles", "Hover Editor：向下收起", "最小化时窗口向下滚动收起而不是向上折叠（默认关闭）", this.hoverEditorRollDownInput);
        this.hoverEditorTriggerEmbedsInput = mkCheckInput();
        addRow("openFiles", "Hover Editor：悬停触发嵌入", "鼠标停在渲染后的图片/嵌入内容上时也弹出悬浮窗（默认关闭）", this.hoverEditorTriggerEmbedsInput);
        this.hoverEditorTriggerHeadingsInput = mkCheckInput();
        addRow("openFiles", "Hover Editor：悬停触发子标题链接", "链接目标包含 #标题 时使用悬浮窗预览/编辑（默认开启）", this.hoverEditorTriggerHeadingsInput);
        this.hoverEditorTriggerBlocksInput = mkCheckInput();
        addRow("openFiles", "Hover Editor：悬停触发块链接", "链接目标包含 ^块 ID 或 siyuan://blocks 时使用悬浮窗（默认开启）", this.hoverEditorTriggerBlocksInput);
        this.hoverEditorTriggerFootnotesInput = mkCheckInput();
        addRow("openFiles", "Hover Editor：悬停触发脚注", "鼠标停在脚注引用上时弹出脚注悬浮窗（默认关闭）", this.hoverEditorTriggerFootnotesInput);
        this.hoverEditorImageZoomInput = mkCheckInput();
        addRow("openFiles", "Hover Editor：点击/按住放大图片", "在悬浮窗内按住图片临时放大，松开还原；图片文件卡片点击放大/还原（默认开启）", this.hoverEditorImageZoomInput);

        this.cm6ChineseWordSelectInput = document.createElement("input");
        this.cm6ChineseWordSelectInput.type = "checkbox";
        this.cm6ChineseWordSelectInput.className = "b3-switch";
        addRow("openFiles", "CM6 双击中文分词选择", "Markdown 编辑器 = cm6 时生效:双击中文按词语选择(Intl.Segmenter),而不是按字/整段;单击、三击、拖拽保持原行为。默认开启", this.cm6ChineseWordSelectInput);

        this.cm6ChineseWordMoveInput = document.createElement("input");
        this.cm6ChineseWordMoveInput.type = "checkbox";
        this.cm6ChineseWordMoveInput.className = "b3-switch";
        addRow("openFiles", "CM6 中文按词移动/删除", "Ctrl/Alt + ←/→ 按中文词移动光标，Ctrl/Alt + Backspace/Delete 删除整个中文词；关闭后交回编辑器默认按字符/英文单词行为。默认开启", this.cm6ChineseWordMoveInput);

        this.cm6ChineseWordDictInput = document.createElement("input");
        this.cm6ChineseWordDictInput.type = "text";
        this.cm6ChineseWordDictInput.className = "b3-text-field";
        this.cm6ChineseWordDictInput.style.width = "300px";
        this.cm6ChineseWordDictInput.placeholder = "如: 思源笔记, 虚拟树, 知识管理";
        addRow("openFiles", "CM6 中文自定义词典", "双击选词与按词移动优先按词典最长匹配（参考 cm-chs-patch 自定义词典）；多个词用逗号、空格或换行分隔，至少 2 个字", this.cm6ChineseWordDictInput);

        this.codeEmbedsInput = document.createElement("input");
        this.codeEmbedsInput.type = "checkbox";
        this.codeEmbedsInput.className = "b3-switch";
        addRow("openFiles", "代码文件嵌入预览", "Markdown 里独占一行的 ![[demo.ts]] 渲染为只读代码卡片；支持 #Symbol 按符号收块、#L12 行窗口与 #L12-L30 行区间，带行号/复制/打开。默认开启", this.codeEmbedsInput);

        this.codeTagSearchInput = document.createElement("input");
        this.codeTagSearchInput.type = "checkbox";
        this.codeTagSearchInput.className = "b3-switch";
        addRow("openFiles", "代码链接符号补全（标签搜索）", "参考 Obsidian code-link：在代码链接后紧接输入（如 [[demo.ts]]foo 或 [x](demo.ts)foo）触发符号搜索，选中后重写为带符号路径的链接（如 [[demo.ts#class A>def foo]]）；支持函数/类/方法层级与模糊排序。默认开启", this.codeTagSearchInput);

        this.codeHoverPreviewInput = document.createElement("input");
        this.codeHoverPreviewInput.type = "checkbox";
        this.codeHoverPreviewInput.className = "b3-switch";
        addRow("openFiles", "代码链接悬停预览", "鼠标停留在 [[demo.ts#Symbol]] / [alias](demo.ts#Symbol) 等普通代码链接上约 0.35 秒，浮出只读代码预览（按符号或行号截取，带行号与打开按钮），不修改源文件。默认开启", this.codeHoverPreviewInput);

        this.codeShowPathInEmbedInput = document.createElement("input");
        this.codeShowPathInEmbedInput.type = "checkbox";
        this.codeShowPathInEmbedInput.className = "b3-switch";
        addRow("openFiles", "代码嵌入显示路径与符号层级", "代码嵌入卡片底部显示文件路径与可点击的符号层级面包屑（如 class A > def foo），点击祖先节点可就地切换预览块；关闭后只保留代码与头部按钮。默认开启", this.codeShowPathInEmbedInput);

        this.codeImportFolderInput = document.createElement("input");
        this.codeImportFolderInput.type = "text";
        this.codeImportFolderInput.className = "b3-text-field";
        this.codeImportFolderInput.placeholder = "projects";
        addRow("openFiles", "代码项目导入目录", "「导入代码项目」在工作区 data 下创建的相对目录（默认 projects）；实际位置为 /data/<该目录>/<项目名>，可被代码嵌入与符号索引直接读取", this.codeImportFolderInput);

        this.codeImportRespectGitignoreInput = document.createElement("input");
        this.codeImportRespectGitignoreInput.type = "checkbox";
        this.codeImportRespectGitignoreInput.className = "b3-switch";
        addRow("openFiles", "代码项目导入遵循 .gitignore", "以「复制」模式导入项目时忽略项目根目录 .gitignore 中列出的文件/目录；始终跳过 .git、node_modules 等大目录。默认开启", this.codeImportRespectGitignoreInput);

        const codeImportBtn = document.createElement("button");
        codeImportBtn.className = "b3-button b3-button--outline";
        codeImportBtn.textContent = "导入代码项目…";
        codeImportBtn.addEventListener("click", () => void openCodeProjectImportDialog(this as any));
        addRow("openFiles", "导入代码项目", "参考 Obsidian code-link：将本机代码项目导入工作区默认目录，支持目录联接/符号链接（不占空间，原目录改动实时可见）或复制（可选遵循 .gitignore），导入后可直接用 [[项目/文件.ts#符号]] 链接与嵌入", codeImportBtn);

        this.tracetimeBlocksInput = document.createElement("input");
        this.tracetimeBlocksInput.type = "checkbox";
        this.tracetimeBlocksInput.className = "b3-switch";
        addRow("openFiles", "块级最后编辑时间", "按块记录最后修改时间并显示在编辑器右侧（tracetime 移植）；格式为「刚刚 → 分钟 → 小时 → 今天/昨天 → 完整日期」阶梯，可在「文件用时统计」对话框里调位置/字号/紧凑与回滚。默认开启", this.tracetimeBlocksInput);

        // 居中光标(打字机模式):光标接近视口上下边缘时滚回中间
        this.cm6CenteredCursorInput = document.createElement("input");
        this.cm6CenteredCursorInput.type = "checkbox";
        this.cm6CenteredCursorInput.className = "b3-switch";
        addRow("openFiles", "CM6 居中光标", "Markdown 编辑器 = cm6 时生效：光标超出视口中间触发区时自动把光标滚回中间（打字机模式）；不再固定 1/4，可用下方触发距离与平滑度细化；默认关闭，避免与手动滚动抢控制", this.cm6CenteredCursorInput);

        this.cm6CenteredCursorRadiusInput = document.createElement("input");
        this.cm6CenteredCursorRadiusInput.type = "number";
        this.cm6CenteredCursorRadiusInput.min = "0";
        this.cm6CenteredCursorRadiusInput.max = "100";
        this.cm6CenteredCursorRadiusInput.step = "1";
        this.cm6CenteredCursorRadiusInput.className = "b3-text-field";
        this.cm6CenteredCursorRadiusInput.style.width = "100px";
        this.cm6CenteredCursorRadiusInput.placeholder = "50";
        addRow("openFiles", "居中光标触发距离(%)", "0–100：光标离视口中心超过 (视口高度/2 × 百分比) 时才滚动；50 = 视口上下 1/4 区域，0 = 始终强制居中（默认 50）", this.cm6CenteredCursorRadiusInput);

        this.cm6CenteredCursorSmoothnessInput = document.createElement("input");
        this.cm6CenteredCursorSmoothnessInput.type = "number";
        this.cm6CenteredCursorSmoothnessInput.min = "0";
        this.cm6CenteredCursorSmoothnessInput.max = "100";
        this.cm6CenteredCursorSmoothnessInput.step = "1";
        this.cm6CenteredCursorSmoothnessInput.className = "b3-text-field";
        this.cm6CenteredCursorSmoothnessInput.style.width = "100px";
        this.cm6CenteredCursorSmoothnessInput.placeholder = "25";
        addRow("openFiles", "居中光标平滑度", "0–100：滚动动画步数（默认 25；0 为立即跳转，越大越平滑）", this.cm6CenteredCursorSmoothnessInput);

        this.cm6CenteredCursorInstantEditInput = document.createElement("input");
        this.cm6CenteredCursorInstantEditInput.type = "checkbox";
        this.cm6CenteredCursorInstantEditInput.className = "b3-switch";
        addRow("openFiles", "输入时立即滚动", "编辑文本（内容变化）时立即跳动，不做平滑滚动动画（默认开启）", this.cm6CenteredCursorInstantEditInput);

        this.cm6CenteredCursorMouseInput = document.createElement("input");
        this.cm6CenteredCursorMouseInput.type = "checkbox";
        this.cm6CenteredCursorMouseInput.className = "b3-switch";
        addRow("openFiles", "鼠标交互触发居中光标", "用鼠标点击/拖动移动光标时也触发居中滚动（默认关闭，避免干扰鼠标浏览）", this.cm6CenteredCursorMouseInput);

        this.cm6CenteredCursorSelectionInput = document.createElement("input");
        this.cm6CenteredCursorSelectionInput.type = "checkbox";
        this.cm6CenteredCursorSelectionInput.className = "b3-switch";
        addRow("openFiles", "鼠标选区触发居中光标", "存在非空选区（如鼠标拖选文本）时也触发居中滚动（需先开启鼠标交互，默认关闭）", this.cm6CenteredCursorSelectionInput);

        // sync-embeds：实时编辑同步与卡片显示设置（对照参考 settings.js / main.js 全量设置）
        this.syncEmbedsEditableInput = document.createElement("input");
        this.syncEmbedsEditableInput.type = "checkbox";
        this.syncEmbedsEditableInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入实时编辑", "Markdown 里的 ```sync 同步嵌入块：卡片内直接编辑目标笔记正文并防抖写回；支持整篇、#标题（含多级 H2#H3）、#^块引用、动态日期路径、属性折叠与冲突保护；阅读态仍只读预览", this.syncEmbedsEditableInput);

        this.syncEmbedsShowTitleInput = document.createElement("input");
        this.syncEmbedsShowTitleInput.type = "checkbox";
        this.syncEmbedsShowTitleInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入显示标题", "每个嵌入卡片顶部显示内联标题（别名 / 文件名 › 标题）；关闭后只留操作按钮", this.syncEmbedsShowTitleInput);

        this.syncEmbedsCalloutInput = document.createElement("input");
        this.syncEmbedsCalloutInput.type = "checkbox";
        this.syncEmbedsCalloutInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入默认 Callout 样式", "嵌入以吸顶标题 + 折叠按钮的 Callout 卡片样式显示；单项可在语法末尾用 {callout:true/false} 覆盖", this.syncEmbedsCalloutInput);

        this.syncEmbedsCollapsePropsInput = document.createElement("input");
        this.syncEmbedsCollapsePropsInput.type = "checkbox";
        this.syncEmbedsCollapsePropsInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入默认折叠属性", "整篇嵌入时把 YAML frontmatter 放进「属性」折叠区，正文仍可直接编辑并写回原文件", this.syncEmbedsCollapsePropsInput);

        this.syncEmbedsHeightInput = document.createElement("input");
        this.syncEmbedsHeightInput.type = "text";
        this.syncEmbedsHeightInput.className = "b3-text-field";
        this.syncEmbedsHeightInput.style.width = "110px";
        this.syncEmbedsHeightInput.placeholder = "auto";
        addRow("openFiles", "同步嵌入默认高度", "对应参考 embedHeight：默认卡片高度（auto / 300px / 500px / 700px 或任意 CSS 长度）；单项可用 {height:...} 覆盖", this.syncEmbedsHeightInput);

        this.syncEmbedsMaxHeightInput = document.createElement("input");
        this.syncEmbedsMaxHeightInput.type = "text";
        this.syncEmbedsMaxHeightInput.className = "b3-text-field";
        this.syncEmbedsMaxHeightInput.style.width = "110px";
        this.syncEmbedsMaxHeightInput.placeholder = "360px";
        addRow("openFiles", "同步嵌入最大高度", "卡片内容最大高度（如 360px / 70vh / none）；单项可用 {maxHeight:...} 覆盖", this.syncEmbedsMaxHeightInput);

        this.syncEmbedsGapInput = document.createElement("input");
        this.syncEmbedsGapInput.type = "text";
        this.syncEmbedsGapInput.className = "b3-text-field";
        this.syncEmbedsGapInput.style.width = "110px";
        this.syncEmbedsGapInput.placeholder = "16px";
        addRow("openFiles", "同步嵌入卡片间距", "同一 sync 块内多个嵌入之间的垂直间距（如 16px）", this.syncEmbedsGapInput);

        this.syncEmbedsAutoRefreshInput = document.createElement("input");
        this.syncEmbedsAutoRefreshInput.type = "checkbox";
        this.syncEmbedsAutoRefreshInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入自动刷新", "每 3 秒检查目标文件是否被外部修改；未处于编辑/未保存状态时自动刷新卡片，编辑中不会覆盖当前输入", this.syncEmbedsAutoRefreshInput);

        this.syncEmbedsShowFocusHighlightInput = document.createElement("input");
        this.syncEmbedsShowFocusHighlightInput.type = "checkbox";
        this.syncEmbedsShowFocusHighlightInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入聚焦描边", "聚焦某个嵌入卡片（点击编辑框、按钮）时给卡片加主题色描边；关闭后不显示", this.syncEmbedsShowFocusHighlightInput);

        this.syncEmbedsShowHeaderHintsInput = document.createElement("input");
        this.syncEmbedsShowHeaderHintsInput.type = "checkbox";
        this.syncEmbedsShowHeaderHintsInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入标题层级提示", "标题段嵌入始终禁止 H≤父标题 的标题（如 H2 段只能出现 H3-H6）；开启后尝试输入或 Alt+2..6 越级时在卡片状态区显示可用层级", this.syncEmbedsShowHeaderHintsInput);

        this.syncEmbedsLazyLoadThresholdSelect = document.createElement("select");
        this.syncEmbedsLazyLoadThresholdSelect.className = "b3-select";
        this.syncEmbedsLazyLoadThresholdSelect.innerHTML = `
            <option value="0px">进入视口（0px）</option>
            <option value="100px">提前 100px</option>
            <option value="200px">提前 200px</option>
            <option value="500px">提前 500px</option>`;
        addRow("openFiles", "同步嵌入懒加载提前量", "对应参考 lazyLoadThreshold：卡片距离视口还有多远时开始读取磁盘并渲染（0px 仅进入视口时加载）", this.syncEmbedsLazyLoadThresholdSelect);

        this.syncEmbedsCommandInterceptionInput = document.createElement("input");
        this.syncEmbedsCommandInterceptionInput.type = "checkbox";
        this.syncEmbedsCommandInterceptionInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入内拦截格式快捷键", "在嵌入编辑框内启用 Ctrl/Cmd+B（加粗）、Ctrl/Cmd+I（斜体）、Ctrl/Cmd+K（双链）、Ctrl/Cmd+`（行内代码）与 Alt+2..6（切换标题层级），不作用到外层文档", this.syncEmbedsCommandInterceptionInput);

        this.syncEmbedsHideLinkedMentionsInput = document.createElement("input");
        this.syncEmbedsHideLinkedMentionsInput.type = "checkbox";
        this.syncEmbedsHideLinkedMentionsInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入隐藏关联提及", "对应参考 hideLinkedMentions：整篇嵌入预览底部不显示引用目标笔记的「关联提及」列表；关闭后列出反向链接来源并可点击打开", this.syncEmbedsHideLinkedMentionsInput);

        this.syncEmbedsDebugModeInput = document.createElement("input");
        this.syncEmbedsDebugModeInput.type = "checkbox";
        this.syncEmbedsDebugModeInput.className = "b3-switch";
        addRow("openFiles", "同步嵌入调试日志", "在开发者工具控制台输出 [Sync Embeds] 挂载/读取/保存日志，便于排查同步嵌入问题", this.syncEmbedsDebugModeInput);

        this.syncEmbedsResetBtn = document.createElement("button");
        this.syncEmbedsResetBtn.type = "button";
        this.syncEmbedsResetBtn.className = "b3-button b3-button--outline";
        this.syncEmbedsResetBtn.textContent = "恢复同步嵌入默认设置";
        this.syncEmbedsResetBtn.addEventListener("click", () => {
            if (this.syncEmbedsEditableInput) this.syncEmbedsEditableInput.checked = true;
            if (this.syncEmbedsShowTitleInput) this.syncEmbedsShowTitleInput.checked = true;
            if (this.syncEmbedsCalloutInput) this.syncEmbedsCalloutInput.checked = false;
            if (this.syncEmbedsCollapsePropsInput) this.syncEmbedsCollapsePropsInput.checked = true;
            if (this.syncEmbedsHeightInput) this.syncEmbedsHeightInput.value = "auto";
            if (this.syncEmbedsMaxHeightInput) this.syncEmbedsMaxHeightInput.value = "360px";
            if (this.syncEmbedsGapInput) this.syncEmbedsGapInput.value = "16px";
            if (this.syncEmbedsAutoRefreshInput) this.syncEmbedsAutoRefreshInput.checked = true;
            if (this.syncEmbedsShowFocusHighlightInput) this.syncEmbedsShowFocusHighlightInput.checked = true;
            if (this.syncEmbedsShowHeaderHintsInput) this.syncEmbedsShowHeaderHintsInput.checked = true;
            if (this.syncEmbedsLazyLoadThresholdSelect) this.syncEmbedsLazyLoadThresholdSelect.value = "100px";
            if (this.syncEmbedsCommandInterceptionInput) this.syncEmbedsCommandInterceptionInput.checked = true;
            if (this.syncEmbedsHideLinkedMentionsInput) this.syncEmbedsHideLinkedMentionsInput.checked = true;
            if (this.syncEmbedsDebugModeInput) this.syncEmbedsDebugModeInput.checked = false;
            void this.saveSettings();
        });
        addRow("openFiles", "重置同步嵌入设置", "把以上同步嵌入全部选项恢复为参考默认值并立即保存（auto / 360px / 16px / 100px / 全开、调试与 Callout 关）", this.syncEmbedsResetBtn);

        // scrolling 剩余辅助能力
        this.scrollingButtonsSelect = document.createElement("select");
        this.scrollingButtonsSelect.className = "b3-select";
        this.scrollingButtonsSelect.innerHTML = `
            <option value="off">关闭</option>
            <option value="top">顶部</option>
            <option value="bottom">底部</option>`;
        addRow("openFiles", "Markdown 滚动按钮", "Obsidian scrolling：在 Markdown 编辑/阅读页内显示「↑ 回顶 / ↓ 到底」浮动按钮，可选贴顶部或贴底部", this.scrollingButtonsSelect);

        this.scrollingReadingKeysInput = document.createElement("input");
        this.scrollingReadingKeysInput.type = "checkbox";
        this.scrollingReadingKeysInput.className = "b3-switch";
        addRow("openFiles", "阅读模式滚动快捷键", "Markdown 阅读态支持 j/k 单行、d/u 半页、g/G 顶/底（Vim 风格；输入框内不触发）", this.scrollingReadingKeysInput);

        this.scrollingLineLengthEnabledInput = document.createElement("input");
        this.scrollingLineLengthEnabledInput.type = "checkbox";
        this.scrollingLineLengthEnabledInput.className = "b3-switch";
        addRow("openFiles", "可读行宽限制", "开启后 Markdown CM6 正文限制最大行宽并居中，减少长行阅读疲劳；关闭恢复通栏", this.scrollingLineLengthEnabledInput);

        this.scrollingLineLengthInput = document.createElement("input");
        this.scrollingLineLengthInput.type = "text";
        this.scrollingLineLengthInput.className = "b3-text-field";
        this.scrollingLineLengthInput.style.width = "110px";
        this.scrollingLineLengthInput.placeholder = "760px";
        addRow("openFiles", "可读行宽数值", "支持 px / ch / % / rem / em / vw，如 760px、50ch、60%；非法值回退 760px", this.scrollingLineLengthInput);

        this.scrollingScrollbarModeSelect = document.createElement("select");
        this.scrollingScrollbarModeSelect.className = "b3-select";
        this.scrollingScrollbarModeSelect.innerHTML = `
            <option value="default">默认</option>
            <option value="auto">悬停显示</option>
            <option value="hidden">总是隐藏</option>`;
        addRow("openFiles", "滚动条外观", "Obsidian scrolling：默认 / 悬停显示（不悬停时滑块透明）/ 总是隐藏（仍可滚动）", this.scrollingScrollbarModeSelect);

        this.scrollingFileTreeHorizontalInput = document.createElement("input");
        this.scrollingFileTreeHorizontalInput.type = "checkbox";
        this.scrollingFileTreeHorizontalInput.className = "b3-switch";
        addRow("openFiles", "文件树横向滚动", "虚拟文档树过长文件名不折行，可横向滚动查看完整路径", this.scrollingFileTreeHorizontalInput);

        this.scrollingCodeBlockScrollInput = document.createElement("input");
        this.scrollingCodeBlockScrollInput.type = "checkbox";
        this.scrollingCodeBlockScrollInput.className = "b3-switch";
        addRow("openFiles", "代码块横向滚动", "Obsidian scrolling：代码块不折行，超长代码在代码块内横向滚动（CM6 编辑/阅读、原生文档与预览代码块），不撑宽整页", this.scrollingCodeBlockScrollInput);

        this.scrollingMathJaxScrollInput = document.createElement("input");
        this.scrollingMathJaxScrollInput.type = "checkbox";
        this.scrollingMathJaxScrollInput.className = "b3-switch";
        addRow("openFiles", "数学公式横向滚动", "Obsidian scrolling：超长行内公式与块级公式在自身容器内横向滚动，不撑宽整页", this.scrollingMathJaxScrollInput);

        this.scrollingRibbonButtonsInput = document.createElement("input");
        this.scrollingRibbonButtonsInput.type = "checkbox";
        this.scrollingRibbonButtonsInput.className = "b3-switch";
        addRow("openFiles", "顶栏滚动按钮", "Obsidian scrolling quick commands：在顶栏显示「回到顶部 / 跳到底部」两个快捷按钮；命令面板中的滚动命令始终可用", this.scrollingRibbonButtonsInput);

        // CM6 顶部格式工具条(editing-toolbar 最小版)
        this.cm6FormatToolbarInput = document.createElement("input");
        this.cm6FormatToolbarInput.type = "checkbox";
        this.cm6FormatToolbarInput.className = "b3-switch";
        addRow("openFiles", "CM6 顶部格式工具条", "Markdown 编辑器 = cm6 时生效:编辑面顶部常驻一行格式按钮(加粗/斜体/删除线/行内码/高亮/链接/标题/列表/引用/表格/分隔线);按钮走 CM6 原生命令,保留选区与撤销栈,不抢编辑器焦点", this.cm6FormatToolbarInput);

        // editing-toolbar 完整扩展：自定义命令 / 正则替换 / AI 更多预设 / 内联补全 / 导入导出
        const editingToolbarConfigBtn = document.createElement("button");
        editingToolbarConfigBtn.className = "b3-button b3-button--outline";
        editingToolbarConfigBtn.textContent = "编辑工具条配置…";
        editingToolbarConfigBtn.addEventListener("click", () => openEditingToolbarConfigDialog(this as any));
        addRow("openFiles", "编辑工具条扩展配置", "对齐 Obsidian editing-toolbar：自定义前缀/后缀命令（行首/光标偏移/撤销包装）、正则替换命令（条件/忽略大小写/全局/多行/当前行或全文）、AI 更多改写预设（语法/简化/语气/多语言翻译/解释/总结）、AI 内联 Ghost 补全（Tab 接受 Esc 取消）、清除内联格式与配置 JSON 导入导出", editingToolbarConfigBtn);

        // CM6 行号不透明度(0-1,越小越浅)
        this.cm6GutterOpacityInput = document.createElement("input");
        this.cm6GutterOpacityInput.type = "number";
        this.cm6GutterOpacityInput.min = "0";
        this.cm6GutterOpacityInput.max = "1";
        this.cm6GutterOpacityInput.step = "0.05";
        this.cm6GutterOpacityInput.className = "b3-text-field";
        this.cm6GutterOpacityInput.style.width = "80px";
        addRow("openFiles", "CM6 行号不透明度", "0-1,越小行号越浅(默认 0.4);行号与正文间距已加大,颜色用次级文本色,避免干扰正文阅读", this.cm6GutterOpacityInput);

        // CM6 当前行/行号高亮(默认关)
        this.cm6HighlightActiveLineInput = document.createElement("input");
        this.cm6HighlightActiveLineInput.type = "checkbox";
        this.cm6HighlightActiveLineInput.className = "b3-switch";
        addRow("openFiles", "CM6 高亮当前行和行号", "开启后当前行带背景色、当前行号用主题色;默认关闭,避免干扰正文阅读(移动端编辑器同一开关)", this.cm6HighlightActiveLineInput);

        // 导入 Markdown 到思源时,是否把源文件作为资源插入文档顶部的引述块
        this.importMdSourceAssetInput = document.createElement("input");
        this.importMdSourceAssetInput.type = "checkbox";
        this.importMdSourceAssetInput.className = "b3-switch";
        addRow("openFiles", "导入 Markdown:插入源文件资源引述块", "导入 .md 到思源后,把源文件上传为资源,并在文档顶部插入一个引述块链接到它(保留出处,便于回溯原文件);仅对单个 Markdown 文件生效,导入文件夹时不处理", this.importMdSourceAssetInput);

        // 双链扫描:链接源范围(所有文本文件 / 仅 Markdown)
        this.backlinkScanAllTextInput = document.createElement("input");
        this.backlinkScanAllTextInput.type = "checkbox";
        this.backlinkScanAllTextInput.className = "b3-switch";
        addRow("openFiles", "双链:扫描所有文本文件", "反向链接扫描把挂载根下所有文本文件(代码/配置等)里的文件路径与 [[链接]] 都算作引用;关闭后仅扫描 Markdown 文件(超大库可关以提升扫描速度)", this.backlinkScanAllTextInput);

        const unlinkedBtn = document.createElement("button");
        unlinkedBtn.className = "b3-button b3-button--outline";
        unlinkedBtn.textContent = "查找未链接文件…";
        unlinkedBtn.addEventListener("click", () => openUnlinkedFilesDialog(this as any));
        addRow("openFiles", "未链接文件", "扫描挂载根下没有被其他 Markdown 用 wikilink/相对链接引用过的文件；结果可直接打开。扫描上限 5000 个文件", unlinkedBtn);

        const unusedAttachBtn = document.createElement("button");
        unusedAttachBtn.className = "b3-button b3-button--outline";
        unusedAttachBtn.textContent = "查找未引用附件…";
        unusedAttachBtn.addEventListener("click", () => openUnusedAttachmentsDialog(this as any));
        addRow("openFiles", "未引用附件", "扫描图片/PDF/Office/音视频等二进制附件，列出没有被任何 Markdown 引用过的文件，按体积排序；只读扫描，不删除。扫描上限 5000 个文件", unusedAttachBtn);

        const importAttachBtn = document.createElement("button");
        importAttachBtn.className = "b3-button b3-button--outline";
        importAttachBtn.textContent = "导入附件…";
        importAttachBtn.addEventListener("click", () => openAttachmentImportDialog(this));
        addRow("openFiles", "导入附件", "从 Obsidian attachment-manager 迁移：选择或拖入一个/多个图片、PDF、Office、音视频等文件，逐个上传到当前附件保存目录并生成同名 .md 元数据笔记；可填标签、来源、描述，图片可写入尺寸与 EXIF，原文件不改动", importAttachBtn);

        const propertyBrowserBtn = document.createElement("button");
        propertyBrowserBtn.className = "b3-button b3-button--outline";
        propertyBrowserBtn.textContent = "打开属性画廊…";
        propertyBrowserBtn.addEventListener("click", () => openPropertyBrowserDialog(this));
        addRow("openFiles", "属性画廊", "从 Obsidian vault-explorer 迁移：扫描 Markdown 的 YAML frontmatter，以卡片/列表/表格/动态视图按属性筛选（可叠加全文搜索与属性值过滤），显示封面、标签、字段和相对更新时间；右键卡片可新标签页/右侧分栏打开、将封面适配写回 Markdown frontmatter（属性名可设置，无 frontmatter 自动创建）或确认后移入回收站删除，设置可控制视图启用与排序、筛选区显示和每分钟时间刷新", propertyBrowserBtn);

        const propertyQueryBtn = document.createElement("button");
        propertyQueryBtn.className = "b3-button b3-button--outline";
        propertyQueryBtn.textContent = "运行属性查询…";
        propertyQueryBtn.addEventListener("click", () => openPropertyQueryDialog(this));
        addRow("openFiles", "属性查询", "从 Obsidian Dataview 迁移的简化版：用一行 TABLE/LIST 查询 frontmatter，支持 FROM 目录或 #标签、WHERE 等值/比较/contains、SORT、LIMIT；只读扫描，结果可复制为 Markdown 表格", propertyQueryBtn);

        const dataviewSettingsBtn = document.createElement("button");
        dataviewSettingsBtn.className = "b3-button b3-button--outline";
        dataviewSettingsBtn.textContent = "Dataview 运行设置…";
        dataviewSettingsBtn.addEventListener("click", () => openDataviewSettingsDialog(this));
        addRow("openFiles", "Dataview 运行设置", "对齐 Obsidian Dataview settings：控制 ```dataviewjs 围栏、内联 = 与 $= 查询执行开关、内联前缀、DataviewJS 关键字、空值显示文本、结果计数脚注与定时自动刷新间隔；保存后立即刷新已打开编辑器", dataviewSettingsBtn);

        const lmathSettingsBtn = document.createElement("button");
        lmathSettingsBtn.className = "b3-button b3-button--outline";
        lmathSettingsBtn.textContent = "LMath 图块设置…";
        lmathSettingsBtn.addEventListener("click", () => openLmathSettingsDialog(this));
        addRow("openFiles", "LMath 图块设置", "对齐 Obsidian LMath ajustes：自动解出隐式方程 y=f(x)、显著点标记（根/极值/截距/交点）、自动取景、单位圆拖动吸附 15°、角度显示单位（° / π 弧度 / grad）与界面语言（中/英/西/葡/德）", lmathSettingsBtn);

        const musicBtn = document.createElement("button");
        musicBtn.className = "b3-button b3-button--outline";
        musicBtn.textContent = "打开音乐库…";
        musicBtn.addEventListener("click", () => openMusicPlayerDialog(this));
        addRow("openFiles", "音乐库", "扫描 /data 与挂载根下的 mp3/wav/ogg/m4a/flac/aac 等音频；解析 ID3/FLAC/MP4 标签（标题/歌手/专辑/流派/年份/音轨）、内嵌歌词（含逐字卡拉OK）与内嵌封面，并优先使用同目录 cover.*、同名图片与同名 .lrc/.srt/.vtt；支持收藏、自定义歌单、按专辑/艺术家分组、搜索、队列弹窗、顺序/列表循环/单曲循环/随机、倍速/音量/键盘快捷键；播放后右下角常驻浮动条可切换歌词与唱片视图，关闭对话框不会停；支持音乐文件夹过滤、打开自动播放、默认播放模式；不联网", musicBtn);

        const dupAttachBtn = document.createElement("button");
        dupAttachBtn.className = "b3-button b3-button--outline";
        dupAttachBtn.textContent = "查找重复附件…";
        dupAttachBtn.addEventListener("click", () => openDuplicateAttachmentsDialog(this));
        addRow("openFiles", "重复附件", "从 Obsidian attachment-manager 迁移：扫描 /data/assets 与当前附件保存目录，按 SHA-256 找出字节完全相同的附件，显示可回收体积；只读扫描，不删除。最多 800 个文件、单文件 15MB、目录深度 2 层", dupAttachBtn);

        const fileCompareBtn = document.createElement("button");
        fileCompareBtn.className = "b3-button b3-button--outline";
        fileCompareBtn.textContent = "打开文件比较与查重…";
        fileCompareBtn.addEventListener("click", () => openDuplicateFilesDialog(this));
        addRow("openFiles", "文件比较与查重", "选择两个文件比较差异（纯文本提供并排/内联差异视图，二进制按字节与 SHA-256 比较）；按内容 SHA-256 找出虚拟文档树中相同的文件，列出引用这些文件的文本文件与思源文档，并生成保留 / 可删除 / 改引后删除的处理方案。只读分析，不自动删除", fileCompareBtn);

        const emptyDirsBtn = document.createElement("button");
        emptyDirsBtn.className = "b3-button b3-button--outline";
        emptyDirsBtn.textContent = "扫描空文件夹…";
        emptyDirsBtn.addEventListener("click", () => openEmptyDirsDialog(this as any));
        addRow("openFiles", "空文件夹", "扫描挂载根下没有任何文件、且子目录也为空的文件夹；父目录为空时只列父目录。删除走统一回收站规则，不会直接永久删除", emptyDirsBtn);

        const extRenameBtn = document.createElement("button");
        extRenameBtn.className = "b3-button b3-button--outline";
        extRenameBtn.textContent = "外部重命名设置…";
        extRenameBtn.addEventListener("click", () => openExternalRenameDialog(this as any));
        addRow("openFiles", "外部重命名处理", "从 Obsidian external-rename-handler 完整迁移：监听思源之外发生的文件改名/移动（文件 inode + 创建时间识别），启动时识别关闭期间的重命名；识别后自动更新双链与 Markdown 链接（可关，改写前保存本地版本），并记录最近事件；可配置轮询间隔与删除/重命名判定延迟，支持立即扫描、重置快照与清空记录", extRenameBtn);

        this.deleteCleanupInput = document.createElement("input");
        this.deleteCleanupInput.type = "checkbox";
        this.deleteCleanupInput.className = "b3-switch";
        addRow("openFiles", "删除后清理", "从 Obsidian advanced-rename-and-delete-handler 迁移：删除一篇 Markdown 笔记后，弹一次确认，把它独占的附件（还有别的笔记在用的绝不删）和因此变空的文件夹一起移入回收站。默认开，每次都要你点确认；关掉后删除不再有额外弹窗", this.deleteCleanupInput);

        this.emptyFolderBehaviorSelect = document.createElement("select");
        this.emptyFolderBehaviorSelect.className = "b3-select";
        for (const [value, label] of [
            ["keep", "保留空文件夹"],
            ["delete", "删除变空的目录"],
            ["delete-with-parents", "删除变空目录及其空父目录（默认）"],
        ] as const) {
            const opt = document.createElement("option");
            opt.value = value;
            opt.textContent = label;
            this.emptyFolderBehaviorSelect.appendChild(opt);
        }
        addRow("openFiles", "空文件夹行为", "从 advanced-rename-and-delete-handler 迁移：删除/移动后留下空目录时的处理。保留 = 什么都不删；删除 = 只删本次变空的附件/笔记目录；删除并递归空父目录 = 继续向上删空父目录（默认，保持本插件原有删除清理行为）。只作用于确认后的清理或移动留下的旧目录，不会扫描或改动其他空目录", this.emptyFolderBehaviorSelect);

        this.deleteEmptyNoteFoldersInput = document.createElement("input");
        this.deleteEmptyNoteFoldersInput.type = "checkbox";
        this.deleteEmptyNoteFoldersInput.className = "b3-switch";
        addRow("openFiles", "同时删除变空的笔记目录", "开启时空文件夹行为也作用于被删/被移走笔记自己所在的文件夹；关闭则只处理附件所在目录，笔记自己的目录保留（默认开，保持原有删除清理行为）", this.deleteEmptyNoteFoldersInput);

        this.shouldRenameAttachmentFolderInput = document.createElement("input");
        this.shouldRenameAttachmentFolderInput.type = "checkbox";
        this.shouldRenameAttachmentFolderInput.className = "b3-switch";
        addRow("openFiles", "重命名/移动时附件随迁", "从 advanced-rename-and-delete-handler 迁移：重命名或移动笔记时，把它独占的附件（仍被别的笔记/思源文档引用的共享附件不搬）一起搬到按当前附件定位模板/文件夹规则算出的新附件目录，并同步更新链接；关闭后附件保持原目录（默认开）", this.shouldRenameAttachmentFolderInput);

        this.shouldRenameAttachmentFilesInput = document.createElement("input");
        this.shouldRenameAttachmentFilesInput.type = "checkbox";
        this.shouldRenameAttachmentFilesInput.className = "b3-switch";
        addRow("openFiles", "附件随笔记改名", "从 advanced-rename-and-delete-handler 迁移：随迁附件文件名同步跟新笔记名——优先用附件管理的「收录命名模板」渲染；未配置时把文件名里的旧笔记名前缀替换成新笔记名（保留扩展名与剩余后缀）；关闭则只搬目录不改文件名。默认关", this.shouldRenameAttachmentFilesInput);

        this.shouldUpdateFileNameAliasesInput = document.createElement("input");
        this.shouldUpdateFileNameAliasesInput.type = "checkbox";
        this.shouldUpdateFileNameAliasesInput.className = "b3-switch";
        addRow("openFiles", "重命名时同步显示文字别名", "从 advanced-rename-and-delete-handler 迁移：重命名笔记时，若双链的 |显示文字 或 Markdown 链接的 [显示文字] 恰好等于旧文件名（含/不含 .md），同步改成新名字；自定义的别名保持不变。关闭后只改链接目标、不动显示文字（默认开）", this.shouldUpdateFileNameAliasesInput);

        this.shouldDeleteConflictingAttachmentsInput = document.createElement("input");
        this.shouldDeleteConflictingAttachmentsInput.type = "checkbox";
        this.shouldDeleteConflictingAttachmentsInput.className = "b3-switch";
        addRow("openFiles", "附件撞名时替换目标", "从 advanced-rename-and-delete-handler 迁移：随迁附件/改名后的附件在目标位置已有同名文件时，开启 = 先把目标旧文件移入回收站再搬入（⚠️ 旧文件被覆盖，可从回收站恢复）；关闭 = 自动给随迁附件加 -1/-2 后缀保留两边。默认关", this.shouldDeleteConflictingAttachmentsInput);

        this.shouldRescueSharedAttachmentsInput = document.createElement("input");
        this.shouldRescueSharedAttachmentsInput.type = "checkbox";
        this.shouldRescueSharedAttachmentsInput.className = "b3-switch";
        addRow("openFiles", "共享附件转交", "从 advanced-rename-and-delete-handler 迁移：删除笔记后，某附件仍被别的笔记引用时绝不删除，并可转交到仍在引用它的笔记的附件目录（按当前附件定位模板计算），同时更新引用它的链接；关闭则保持原位。默认关", this.shouldRescueSharedAttachmentsInput);

        this.notePrioritiesInput = document.createElement("textarea");
        this.notePrioritiesInput.className = "b3-text-field fn__block";
        this.notePrioritiesInput.rows = 3;
        this.notePrioritiesInput.placeholder = "每行一条，越靠前优先级越高；如 notes/、.md、/^journal\\//、property:type=project";
        addRow("openFiles", "共享附件接收笔记优先级", "多个笔记都引用同一共享附件时，按此列表选出唯一接收笔记。每行一条，支持：路径/目录前缀（notes/ 或某篇笔记路径）、.md 结尾、/正则/、property:key 或 property:key=value（匹配 Markdown frontmatter；多条命中时最具体/最长的一条生效，同长按靠前者）。留空或并列时交给下一项设置处理", this.notePrioritiesInput);

        this.rescueSharedAttachmentModeSelect = document.createElement("select");
        this.rescueSharedAttachmentModeSelect.className = "b3-select";
        for (const [value, label] of [
            ["prompt", "在删除清理对话框里选择接收笔记"],
            ["skip", "保持原位，不询问"],
        ] as const) {
            const opt = document.createElement("option");
            opt.value = value;
            opt.textContent = label;
            this.rescueSharedAttachmentModeSelect.appendChild(opt);
        }
        addRow("openFiles", "多个候选笔记无法决定时", "优先级列表为空、没有命中或并列时：prompt 在删除清理对话框里列出仍在引用它的笔记让你选择转交给谁；skip 直接保持原位不打扰", this.rescueSharedAttachmentModeSelect);

        const renameDeleteInput = (placeholder: string): HTMLInputElement => {
            const input = document.createElement("input");
            input.type = "text";
            input.className = "b3-text-field fn__block";
            input.placeholder = placeholder;
            return input;
        };
        this.renameDeleteScopeIncludeInput = renameDeleteInput("留空 = 全部；如 notes, drafts（逗号或换行分隔，支持子串/正则）");
        addRow("openFiles", "重命名/删除处理器包含范围", "只对命中的路径更新引用与删除清理（留空 = 全部路径）；逗号或换行分隔，普通文本按路径子串/目录名匹配，也支持 /正则/flags", this.renameDeleteScopeIncludeInput);
        this.renameDeleteScopeExcludeInput = renameDeleteInput("如 archive, templates（排除优先于包含）");
        addRow("openFiles", "重命名/删除处理器排除范围", "命中这些规则的路径保持原样：安全重命名仍只改名、不改引用，删除后不弹清理确认；逗号或换行分隔，支持子串/正则", this.renameDeleteScopeExcludeInput);
        this.deleteCleanupAttachmentEndingsInput = renameDeleteInput(".excalidraw.md, .canvas.md");
        addRow("openFiles", "按附件处理的 Markdown 结尾", "删除清理/未引用附件扫描时，文件名为这些结尾的 Markdown 也按附件对待（默认 .excalidraw.md，让 Excalidraw 绘图随笔记清理）；逗号或换行分隔，留空 = 不额外识别", this.deleteCleanupAttachmentEndingsInput);
        this.deleteCleanupAttachmentPropertiesInput = renameDeleteInput("excalidraw-plugin, drawing");
        addRow("openFiles", "按附件处理的 frontmatter 属性", "Markdown 的 YAML frontmatter 顶层含这些属性名之一时按附件对待（默认 excalidraw-plugin，即带该属性的 .md 绘图）；逗号或换行分隔，留空 = 关闭属性识别", this.deleteCleanupAttachmentPropertiesInput);

        const vaultLintBtn = document.createElement("button");
        vaultLintBtn.className = "b3-button b3-button--outline";
        vaultLintBtn.textContent = "打开库巡检…";
        vaultLintBtn.addEventListener("click", () => openVaultLintDialog(this as any));
        addRow("openFiles", "库巡检", "扫描断链、重名笔记、空笔记、陈旧笔记、缺字段、标签写法不一致、孤立附件；只读扫描，可导出 Markdown 报告到 /data/Diagnostics", vaultLintBtn);

        const triageBtn = document.createElement("button");
        triageBtn.className = "b3-button b3-button--outline";
        triageBtn.textContent = "打开待处理中心…";
        triageBtn.addEventListener("click", () => openTriageDialog(this as any));
        addRow("openFiles", "待处理中心", "聚合同步冲突副本与库巡检结果，按来源分组展示，可跳转处理或忽略 7/30 天；不自动改动文件", triageBtn);

        const browserBtn = document.createElement("button");
        browserBtn.className = "b3-button b3-button--outline";
        browserBtn.textContent = "打开网页浏览器…";
        browserBtn.addEventListener("click", () => openWebBrowserDialog(this as any));
        addRow("openFiles", "网页浏览器", "在对话框 iframe 里打开 http/https 网页，带地址栏和收藏；部分站点禁止 iframe 嵌入时用「外部打开」", browserBtn);

        const recorderBtn = document.createElement("button");
        recorderBtn.className = "b3-button b3-button--outline";
        recorderBtn.textContent = "打开媒体录制…";
        recorderBtn.addEventListener("click", () => openMediaRecorderDialog(this));
        addRow("openFiles", "媒体录制", "麦克风/摄像头/屏幕三种来源，MediaRecorder 录制后写入思源资源并可复制链接或插入当前笔记；支持质量档位、画中画、保存目录、麦克风回声消除/噪声抑制/自动增益控制、麦克风设备选择、单轨声道处理与保存后静音声道检测（一键转单声道 WAV）；参考 audio-recorder 新增多轨录音（最多 8 路，可合并或每轨单独保存，逐轨声道/处理档位/增益/声像）、系统音频混录（Windows，与麦克风混合）、录制中实时打点（保存时写入媒体标记 media-marks.json）、逐轨/单轨/系统音频独立增益（-24 ~ +24 dB，WebAudio GainNode 应用）、IndexedDB 分块崩溃恢复（未保存关闭下次打开可恢复）与快速口述；音频页签工具栏另提供「转写」（OpenAI 兼容 Whisper/Mistral、Deepgram、Gemini，输出 MD/TXT/SRT/VTT/JSON，可选 AI 摘要）与「音频工具」（转 WAV、按秒切分、高通/噪声门/响度清理）", recorderBtn);

        const quickNoteBtn = document.createElement("button");
        quickNoteBtn.className = "b3-button b3-button--outline";
        quickNoteBtn.textContent = "快速口述到笔记…";
        quickNoteBtn.addEventListener("click", () => openQuickNoteDialog(this));
        addRow("openFiles", "快速口述到笔记", "参考 audio-recorder 的 Quick Notes：打开麦克风口述，结束后用已配置的转写引擎转成文字并插入当前可见 Markdown 页签光标处；可选默认 AI 对话模型润色；音频只在内存中用于转写，不保存到资源", quickNoteBtn);

        const voicePanelBtn = document.createElement("button");
        voicePanelBtn.className = "b3-button b3-button--outline";
        voicePanelBtn.textContent = "打开语音功能…";
        voicePanelBtn.addEventListener("click", () => openVoiceDialog(this as any));
        addRow("openFiles", "语音功能（朗读/听写）", "参考 Obsidian TTS / edge-tts / voice-notes：系统语音朗读当前笔记或选区、按句分段、悬浮播放条、语速/音调/音色/语言、清洗 Markdown、AI 概括后朗读（可选 1%–50% 摘要比例）；语音听写转文字并插入当前笔记；语音笔记录制入口", voicePanelBtn);

        // 外观变量并入「外观」子页；不再另开设置对话框
        const stylePanel = createStyleSettingsPanel();
        stylePanel.classList.add("syfe-set__page");
        panel.addPage({id: "appearanceStyle", label: "外观变量", parent: "appearance", build: () => stylePanel});

        const aiBtn = document.createElement("button");
        aiBtn.className = "b3-button b3-button--outline";
        aiBtn.textContent = "打开 AI 对话…";
        aiBtn.addEventListener("click", () => openAiChatDialog(this as any));
        addRow("openFiles", "AI 对话", "OpenAI 兼容 Chat Completions（OpenAI / Ollama / LM Studio / vLLM），支持多轮对话、顶部切换模型与「引用相关笔记」关键词检索（非向量库）；支持 Agent Skills（/data/ai-skills 的 SKILL.md、references/、scripts/、workflows/，按会话启用或 /技能id 临时调用，并向模型暴露 skill_* 工具）、AI 日志安全（PBKDF2-SHA256 + AES-256-GCM 加密对话历史与工作流执行日志，可分项开关/改密/解锁）与回答朗读（逐条朗读按钮与自动朗读开关）；配置来自「AI 模型管理」，请求走 Node/内核代理避免 CORS", aiBtn);

        const modelBtn = document.createElement("button");
        modelBtn.className = "b3-button b3-button--outline";
        modelBtn.textContent = "打开模型管理…";
        modelBtn.addEventListener("click", () => void openModelManagerDialog(this as any));
        addRow("openFiles", "AI 模型管理", "Provider（API 地址 + Key + 系统提示词）下挂多个模型：拉取模型目录、批量勾选启用、全选/全不选、按模型批量测试；可勾选「支持识图」并分别指定默认对话/识图模型。配置存 ai-models.json，旧的 ai-models v1 与 ai-hub.json 自动迁移", modelBtn);

        const mcpBtn = document.createElement("button");
        mcpBtn.className = "b3-button b3-button--outline";
        mcpBtn.textContent = "打开 MCP 服务器…";
        mcpBtn.addEventListener("click", () => void openMcpServersDialog(this as any));
        addRow("openFiles", "MCP 服务器", "连接外部 MCP 工具服务器（Streamable HTTP / stdio）：管理服务器配置、测试连接、按服务器/工具审批调用、自动批准与始终允许列表；AI 对话按会话勾选工具，工作流支持 mcp 节点与 command 节点 mcpServers；支持 MCP Apps ui:// 交互界面。配置存 mcp-servers.json", mcpBtn);

        const vaultLogBtn = document.createElement("button");
        vaultLogBtn.className = "b3-button b3-button--outline";
        vaultLogBtn.textContent = "打开库变更日志…";
        vaultLogBtn.addEventListener("click", () => void openVaultLogDialog(this as any));
        addRow("openFiles", "库变更日志", "从 Obsidian vault-log 迁移：手动/启动/每日/零点/固定周期/退出自动打点；忽略 Office 锁文件；保存文本基线，支持行级差异对比与一键还原为变更前内容；支持每日提醒、设置面板与 JSON/Markdown 导出", vaultLogBtn);

        const codeSymbolsBtn = document.createElement("button");
        codeSymbolsBtn.className = "b3-button b3-button--outline";
        codeSymbolsBtn.textContent = "搜索代码符号…";
        codeSymbolsBtn.addEventListener("click", () => void openCodeSymbolSearchDialog(this as any));
        addRow("openFiles", "代码符号搜索", "从 Obsidian code-link 迁移：扫描 /data 下的 TS/JS/Python/Go/Rust/Java 等源码，按函数/类/方法名搜索并跳到对应行；复用代码大纲的正则解析，不依赖语言服务", codeSymbolsBtn);

        const openTabLabel = document.createElement("div");
        openTabLabel.className = "syfe-open-tab-setting";
        const openTabStored = getOpenTabStoredState();
        const openTabCheck = document.createElement("input");
        openTabCheck.type = "checkbox";
        openTabCheck.checked = openTabStored.alwaysNewTab;
        openTabCheck.addEventListener("change", () => {
            void setAlwaysNewTab(this, openTabCheck.checked).catch(() => {
                openTabCheck.checked = !openTabCheck.checked;
            });
        });
        const previewCheck = document.createElement("input");
        previewCheck.type = "checkbox";
        previewCheck.checked = openTabStored.previewTabs;
        previewCheck.addEventListener("change", () => {
            void savePreviewTabs(this, previewCheck.checked).catch(() => {
                previewCheck.checked = !previewCheck.checked;
            });
        });
        const dedupeCheck = document.createElement("input");
        dedupeCheck.type = "checkbox";
        dedupeCheck.checked = openTabStored.preventDuplicateTabs;
        dedupeCheck.addEventListener("change", () => {
            void savePreventDuplicateTabs(this, dedupeCheck.checked).catch(() => {
                dedupeCheck.checked = !dedupeCheck.checked;
            });
        });
        const acrossGroupsCheck = document.createElement("input");
        acrossGroupsCheck.type = "checkbox";
        acrossGroupsCheck.checked = openTabStored.deduplicateAcrossTabGroups;
        acrossGroupsCheck.addEventListener("change", () => {
            void saveDeduplicateAcrossTabGroups(this, acrossGroupsCheck.checked).catch(() => {
                acrossGroupsCheck.checked = !acrossGroupsCheck.checked;
            });
        });
        const reuseCheck = document.createElement("input");
        reuseCheck.type = "checkbox";
        reuseCheck.checked = openTabStored.reuseUnmodifiedTab;
        reuseCheck.addEventListener("change", () => {
            void saveReuseUnmodifiedTab(this, reuseCheck.checked).catch(() => {
                reuseCheck.checked = !reuseCheck.checked;
            });
        });
        const tabWheelCheck = document.createElement("input");
        tabWheelCheck.type = "checkbox";
        tabWheelCheck.checked = openTabStored.tabWheelScroll;
        tabWheelCheck.addEventListener("change", () => {
            void saveTabWheelScroll(this, tabWheelCheck.checked).catch(() => {
                tabWheelCheck.checked = !tabWheelCheck.checked;
            });
        });
        const placementSelect = document.createElement("select");
        placementSelect.className = "b3-select fn__size200";
        const placements: Array<[NewTabPlacement, string]> = [
            ["end", "末尾"],
            ["start", "开头"],
            ["afterCurrent", "当前页签之后"],
            ["afterPinned", "固定页签之后"],
        ];
        for (const [value, label] of placements) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            placementSelect.append(option);
        }
        placementSelect.value = openTabStored.newTabPlacement;
        placementSelect.addEventListener("change", () => {
            const value = placementSelect.value as NewTabPlacement;
            void saveNewTabPlacement(this, value).catch(() => {
                placementSelect.value = getOpenTabStoredState().newTabPlacement;
            });
        });
        const tabGroupSelect = document.createElement("select");
        tabGroupSelect.className = "b3-select fn__size200";
        const tabGroupOptions: Array<[NewTabTabGroupPlacement, string]> = [
            ["same", "当前标签组"],
            ["opposite", "另一标签组（已有多个分屏时）"],
            ["first", "第一个标签组"],
            ["last", "最后一个标签组"],
        ];
        for (const [value, label] of tabGroupOptions) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            tabGroupSelect.append(option);
        }
        tabGroupSelect.value = openTabStored.newTabTabGroupPlacement;
        tabGroupSelect.addEventListener("change", () => {
            const value = tabGroupSelect.value as NewTabTabGroupPlacement;
            void saveNewTabTabGroupPlacement(this, value).catch(() => {
                tabGroupSelect.value = getOpenTabStoredState().newTabTabGroupPlacement;
            });
        });
        const modSelect = document.createElement("select");
        modSelect.className = "b3-select fn__size200";
        const modOptions: Array<[ModClickBehavior, string]> = [
            ["default", "默认（Ctrl/Cmd 同单击，中键新页签）"],
            ["newTab", "新页签"],
            ["splitRight", "右侧分栏"],
            ["currentTab", "当前页签（覆盖当前页签）"],
            ["opposite", "另一标签组（相反分屏）"],
            ["allowDuplicate", "允许重复页签"],
            ["noPreview", "普通页签（非预览）"],
            ["placeAfterActive", "新页签放在当前页签之后"],
            ["placeAtEnd", "新页签放在末尾"],
            ["placeAtBeginning", "新页签放在开头"],
        ];
        for (const [value, label] of modOptions) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            modSelect.append(option);
        }
        modSelect.value = openTabStored.modClickBehavior;
        modSelect.addEventListener("change", () => {
            const value = modSelect.value as ModClickBehavior;
            void saveModClickBehavior(this, value).catch(() => {
                modSelect.value = getOpenTabStoredState().modClickBehavior;
            });
        });
        const focusNewTabsCheck = document.createElement("input");
        focusNewTabsCheck.type = "checkbox";
        focusNewTabsCheck.checked = openTabStored.focusNewTabs;
        focusNewTabsCheck.addEventListener("change", () => {
            void saveFocusNewTabs(this, focusNewTabsCheck.checked).catch(() => {
                focusNewTabsCheck.checked = !focusNewTabsCheck.checked;
            });
        });
        const disabledOnDeviceCheck = document.createElement("input");
        disabledOnDeviceCheck.type = "checkbox";
        disabledOnDeviceCheck.checked = readOpenTabDisabledOnDevice();
        disabledOnDeviceCheck.addEventListener("change", () => {
            saveOpenTabDisabledOnDevice(disabledOnDeviceCheck.checked);
        });
        const tabMaxWidthInput = document.createElement("input");
        tabMaxWidthInput.type = "number";
        tabMaxWidthInput.className = "b3-text-field";
        tabMaxWidthInput.style.width = "96px";
        tabMaxWidthInput.min = "0";
        tabMaxWidthInput.max = "2000";
        tabMaxWidthInput.step = "20";
        tabMaxWidthInput.value = String(openTabStored.tabMaxWidth);
        tabMaxWidthInput.addEventListener("change", () => {
            void saveTabMaxWidth(this, Number(tabMaxWidthInput.value)).then(() => {
                tabMaxWidthInput.value = String(getOpenTabStoredState().tabMaxWidth);
            }).catch(() => {
                tabMaxWidthInput.value = String(getOpenTabStoredState().tabMaxWidth);
            });
        });
        const settingLine = (...nodes: Array<Node | string>): HTMLLabelElement => {
            const line = document.createElement("label");
            line.className = "syfe-open-tab__line";
            line.append(...nodes);
            return line;
        };
        openTabLabel.append(
            settingLine(openTabCheck, " 总是新开页签"),
            settingLine(dedupeCheck, " 避免重复页签（已有同路径页签时切过去，而不是再开一个）"),
            settingLine(acrossGroupsCheck, " 跨分屏去重（在其它标签组/分屏里也查找已有页签）"),
            settingLine(reuseCheck, " 未修改才复用当前页签（当前页签有未保存修改时自动新开，避免覆盖）"),
            settingLine(previewCheck, " 文件树单击用预览页签（标题斜体；双击或与页签交互后常驻）"),
            settingLine("新页签位置：", placementSelect),
            settingLine("新页签所在标签组：", tabGroupSelect),
            settingLine("Ctrl/Cmd/中键点击：", modSelect),
            settingLine(focusNewTabsCheck, " Mod 点击打开的新页签立即聚焦（focusNewTabs；取消勾选则后台打开、保持当前页签焦点）"),
            settingLine("标签页最大宽度（px，0=不限）：", tabMaxWidthInput),
            settingLine(tabWheelCheck, " 标签栏溢出时滚轮横向滚动"),
            settingLine(disabledOnDeviceCheck, " 在本机停用页签打开增强（保留配置；本机不再应用以上规则与标签宽度/滚轮样式）"),
        );
        addRow("openFiles", "页签打开方式", "从 Obsidian open-tab-settings 迁移：总是新开页签开启后，打开 Markdown、代码、图片、音视频、PDF、Office、Notebook 文件时默认新建页签；勾选「避免重复页签」后，若已有同路径页签则直接切换过去（关闭则总是新建）。「跨分屏去重」控制去重时是否检查其它分屏/标签组；关闭后只复用当前分屏的页签。「未修改才复用当前页签」在当前页签有未保存修改时强制新开页签，避免切换文件覆盖正在编辑的内容。预览页签开启后，文件树单击先开临时页签，再点另一个文件会复用替换，双击文件或点击页签内容/标题后转为常驻。新页签位置可选末尾、开头、当前页签之后或固定页签之后；新页签所在标签组可选当前标签组、另一标签组（相反分屏，取最后一个非当前组，不存在时回退当前组）、第一个或最后一个标签组（已有多个分屏时生效）。Ctrl/Cmd/中键点击文件树文件可选默认行为、新页签、右侧分栏、当前页签、另一标签组、允许重复页签、普通页签（非预览），或新页签放在当前页签之后/末尾/开头；默认下 Ctrl/Cmd 与单击一致，中键强制新页签。「Mod 点击打开的新页签立即聚焦」对应上游 focusNewTabs：开启时 Mod 点击创建的新页签立即切过去，关闭时在后台打开且不抢走当前页签焦点。标签页宽度按标题内容自适应，仅受此处最大宽度限制（默认 320px，0 不限）；标签栏溢出时可用滚轮横向滚动（可关闭）。勾选「在本机停用」只写本机 localStorage，所有页签打开增强退回宿主默认且撤掉标签宽度样式，已保存配置仍保留", openTabLabel);

        const viewRulesBtn = document.createElement("button");
        viewRulesBtn.className = "b3-button b3-button--outline";
        viewRulesBtn.textContent = "编辑规则…";
        viewRulesBtn.addEventListener("click", () => openCurrentViewDialog(this));
        addRow("openFiles", "打开视图规则", "从 Obsidian current-view 迁移的最小版：按路径子串或正则自动选择 Markdown 视图模式（实时 / 源码 / 阅读）。第一条命中的规则生效；没有命中时继续使用全局阅读模式和 Markdown 默认模式。显式指定模式的打开请求（如搜索跳转）优先于规则", viewRulesBtn);

        const attachDirWrap = document.createElement("div");
        attachDirWrap.className = "syfe-attach-dir";
        const attachDirInput = document.createElement("input");
        attachDirInput.className = "b3-text-field syfe-attach-dir__input";
        attachDirInput.placeholder = "assets";
        attachDirInput.value = getAttachmentAssetsDirPath();
        const attachDirSave = document.createElement("button");
        attachDirSave.className = "b3-button b3-button--outline";
        attachDirSave.textContent = "保存";
        attachDirSave.addEventListener("click", async () => {
            try {
                const saved = await setAttachmentDir(this, attachDirInput.value);
                attachDirInput.value = saved;
                showMessage(saved ? `附件保存目录：${saved}` : "已恢复默认 assets 目录", 3000, "info");
            } catch (e) {
                attachDirInput.value = getAttachmentAssetsDirPath();
                showMessage((e as Error)?.message || "保存失败", 4000, "error");
            }
        });
        attachDirWrap.append(attachDirInput, attachDirSave);
        addRow("openFiles", "附件保存目录", "从 Obsidian custom-attachment-location 迁移：这里设置基础保存目录（data 下相对目录，例如 custom-assets 或 assets/notes；留空使用思源默认 assets/），本插件上传资源时生效。路径模板（{{noteFileName}}、{{date:YYYY-MM}}、{{attachmentFileName}} 等）、按文件夹匹配的规则、收集模板、命名模板与相同内容合并，请到「附件管理 → 路径模板与文件夹规则」配置；并可在那里或命令面板执行「整理当前 Markdown 附件」，按规则移动本地 Markdown 文档附件并重写链接。不会改变思源原生粘贴/拖入的保存位置", attachDirWrap);

        const attachManagerBtn = document.createElement("button");
        attachManagerBtn.className = "b3-button b3-button--outline";
        attachManagerBtn.textContent = "打开附件管理…";
        attachManagerBtn.addEventListener("click", () => openAttachmentManagerDialog(this));
        addRow("openFiles", "附件管理", "统一入口：一处查看当前附件保存目录、附件总数与占用体积、重复组可回收体积，以及最大的 20 个附件（直接查思源 assets 表，秒出）；并把导入附件、未引用扫描、重复扫描、修改目录收在一起。侧车设置支持监控目录与扩展名、自动为运行期新增附件建元数据笔记、原附件改名迁移侧车、删除时把侧车移入插件回收站、修改附件时更新 updated 日期（启动时已有附件不自动回填）。扫描与统计都是只读，不会删除任何文件", attachManagerBtn);

        const tracetimeBtn = document.createElement("button");
        tracetimeBtn.className = "b3-button b3-button--outline";
        tracetimeBtn.textContent = "查看统计…";
        tracetimeBtn.addEventListener("click", () => openTracetimeDialog(this));
        addRow("openFiles", "文件用时统计", "从 Obsidian tracetime 迁移的最小版：记录本插件 Markdown/代码等页签的当前可见用时，每 5 秒累计一次；窗口隐藏或 5 分钟无键鼠活动时暂停。按本地日期保存最近 120 天，可随时清空", tracetimeBtn);

        const brokenBtn = document.createElement("button");
        brokenBtn.className = "b3-button b3-button--outline";
        brokenBtn.textContent = "检查失效双链…";
        brokenBtn.addEventListener("click", () => openBrokenLinksDialog(this as any));
        addRow("openFiles", "失效双链", "检查 Markdown 里的裸名 [[链接]]；对「去掉扩展名/空格/连字符/下划线后唯一匹配」的候选给出修复建议，逐条或批量写回，写回前自动保存版本历史", brokenBtn);

        const propsBtn = document.createElement("button");
        propsBtn.className = "b3-button b3-button--outline";
        propsBtn.textContent = "编辑文件属性…";
        propsBtn.addEventListener("click", () => openFilePropsDialog(this as any));
        addRow("openFiles", "文件属性（YAML）", "从 Obsidian file-props 迁移：默认带出当前可见 Markdown 页签，按 key/value 行编辑顶部 YAML frontmatter；保存时重写 frontmatter 区块，注释和复杂嵌套结构会被简化", propsBtn);

        const propsBrowserBtn = document.createElement("button");
        propsBrowserBtn.className = "b3-button b3-button--outline";
        propsBrowserBtn.textContent = "文件属性浏览器…";
        propsBrowserBtn.addEventListener("click", () => openFilePropsBrowserDialog(this as any));
        addRow("openFiles", "文件属性浏览器（任意文件/文件夹）", "从 Obsidian file-props 迁移：任意文件/文件夹的 key/value 自定义属性（存 file-props.json，不依赖目标文件可写），支持属性名精确/属性值子串/文件夹前缀/扩展名/路径子串 AND 筛选、按路径分组编辑/打开/删除，以及 tags 专用标签编辑与全库标签建议；右键文件/文件夹可直达编辑", propsBrowserBtn);

        const templatesBtn = document.createElement("button");
        templatesBtn.className = "b3-button b3-button--outline";
        templatesBtn.textContent = "模板管理…";
        templatesBtn.addEventListener("click", () => void openTemplatesDialog(this as any));
        addRow("openFiles", "模板（Templater）", "从 Obsidian templater 迁移：模板文件夹里的 .md 可插入当前笔记或按文件夹规则新建，支持单作用域 <%* %> 异步脚本/表达式/注释与空白控制、tp.date/tp.file/tp.system/tp.web/tp.hooks、tp.config、光标标记与选区、include/create_new/rename/move 及 JS 用户脚本", templatesBtn);

        const srsBtn = document.createElement("button");
        srsBtn.className = "b3-button b3-button--outline";
        srsBtn.textContent = "开始复习…";
        srsBtn.addEventListener("click", () => openSpacedRepetitionDialog(this as any));
        addRow("openFiles", "间隔重复", "从 Obsidian spaced-repetition 按功能迁移：支持标签/文件夹牌组、单行双向/多行（含结束标记）/cloze 挖空与自定义分隔符、#review 与子标签笔记牌组；卡片支持编辑覆盖、两步确认删除（内容 hash 墓碑）、今日不再出现式跳过、延后/重置/撤销、批量撤销与卡片信息；笔记复习采用 OSR 链接图谱 PageRank + 闪卡平均掌握度调度，提供笔记队列面板、下一篇笔记命令、openRandomNote/autoNextNote/队列未来天数与本日逻辑日起点；SM-2 与 FSRS 双算法，Cram、按钮文案与卡片尺寸设置、牌组树与成熟度/掌握度/笔记统计、清空全部进度及复习提醒；数据保存在 srs.json", srsBtn);

        const sqlBtn = document.createElement("button");
        sqlBtn.className = "b3-button b3-button--outline";
        sqlBtn.textContent = "打开 SQL 查询…";
        sqlBtn.addEventListener("click", () => openSqlConsoleDialog(this as any));
        addRow("tools", "SQL 查询", "从 Obsidian super-useful-sql 按功能迁移：思源内核模式查询 blocks / refs / attributes / assets / spans；外部 SQLite 只读连接注册库外 .db 文件，支持跨库 JOIN（别名.表名）、查询历史与历史上限、数据字典 Markdown 读取/解析/模板与列头说明、可配置渲染行数与硬行数上限、结果复制 Markdown/CSV/导出 CSV、导出 Markdown 笔记、AI 使用说明复制与幂等写入，以及 sqlQuery/listSqlConsoleDatabases/getSqlConsoleDictionary/getSqlConsoleAiInstructions 插件 API 与选区运行命令；只读，不改任何数据", sqlBtn);

        const maintBtn = document.createElement("button");
        maintBtn.className = "b3-button b3-button--outline";
        maintBtn.textContent = "打开维护运营中心…";
        maintBtn.addEventListener("click", () => openMaintenanceCenterDialog(this as any));
        addRow("tools", "维护运营中心", "统一查看库概况、库记录、库快照、本地版本统计；集中进入库巡检、断链/孤立/未使用/重复附件、空文件夹、文档清洗、诊断、后台服务、SQL、回收站及语音/媒体/AI 管理入口，并可一键记录库变更或新建快照", maintBtn);

        const diagBtn = document.createElement("button");
        diagBtn.className = "b3-button b3-button--outline";
        diagBtn.textContent = "打开运行情况…";
        diagBtn.addEventListener("click", () => openDiagnosticsDialog(this as any));
        addRow("tools", "运行情况 / 插件诊断", "从 Obsidian diagnostics 迁移并补全：汇总运行时长、JS 堆内存、错误/警告、思源版本、插件版本、平台、工作空间、挂载树、双链索引、本地版本与最近使用；管理统一搜索索引与插件数据治理（数据文件清单、导出全部备份、导入恢复、单文件导出/导入/归档重置、生成体检报告到 /data/Diagnostics）；支持复制运行摘要与 Markdown 报告；底部状态栏常驻显示内存占用，点击打开此面板", diagBtn);

        const snapshotBtn = document.createElement("button");
        snapshotBtn.className = "b3-button b3-button--outline";
        snapshotBtn.textContent = "打开库快照…";
        snapshotBtn.addEventListener("click", () => openVaultSnapshotDialog(this));
        addRow("tools", "库快照", "从 Obsidian time-machine 迁移的核心子集：手动给全库拍一份文件清单（路径/大小/修改时间，不复制内容），随时对比「快照 vs 当前」看新增/删除/修改；删除项可从回收站找回，修改项可打开版本历史。最多保留 12 份", snapshotBtn);

        // 自动快照:开关 + 间隔(小时)
        this.snapshotAutoInput = document.createElement("input");
        this.snapshotAutoInput.type = "checkbox";
        this.snapshotAutoInput.className = "b3-switch";
        addRow("tools", "自动快照", "从 Obsidian time-machine 迁移：按间隔自动拍一份快照，库里没有任何变化时直接跳过（文件数/总大小/最大修改时间三者都没动就不拍）；以最近一次快照（手动或自动）为起点计算间隔，最多仍只保留 12 份。默认关——全库扫描有成本，想用再开", this.snapshotAutoInput);

        this.snapshotAutoHoursInput = document.createElement("input");
        this.snapshotAutoHoursInput.type = "number";
        this.snapshotAutoHoursInput.className = "b3-text-field fn__size120";
        this.snapshotAutoHoursInput.min = "1";
        this.snapshotAutoHoursInput.max = "168";
        this.snapshotAutoHoursInput.step = "1";
        addRow("tools", "快照间隔", "自动快照的间隔小时数（1~168，即 1 小时到 1 周），默认 24 小时；改完立即生效，不用重启", this.snapshotAutoHoursInput);

        // time-machine 设置：gitPath（自定义 git 可执行文件）与已忽略冲突副本
        this.timeMachineGitPathInput = document.createElement("input");
        this.timeMachineGitPathInput.type = "text";
        this.timeMachineGitPathInput.className = "b3-text-field fn__flex-1";
        this.timeMachineGitPathInput.placeholder = "留空自动探测；例如 D:\\Programs\\Git\\bin\\git.exe";
        this.timeMachineGitPathInput.value = this.config.timeMachineGitPath || "";
        addRow("tools", "Git 可执行文件", "从 Obsidian time-machine 的 gitPath 设置迁移：版本历史里的 Git 历史默认自动探测 PATH/注册表/常见安装位置；填写后只使用该可执行文件（启动时校验，失败时不会悄悄回退到其它 git）。保存设置后立即生效", this.timeMachineGitPathInput);

        const ignoredWrap = document.createElement("div");
        ignoredWrap.className = "fn__flex fn__flex-center fn__gap4";
        this.timeMachineIgnoredConflictsInfo = document.createElement("span");
        this.timeMachineIgnoredConflictsInfo.textContent = `已忽略 ${getIgnoredConflicts().length} 个`;
        const ignoredBtn = document.createElement("button");
        ignoredBtn.type = "button";
        ignoredBtn.className = "b3-button b3-button--outline";
        ignoredBtn.textContent = "管理已忽略冲突副本…";
        ignoredBtn.addEventListener("click", () => this.openIgnoredConflictsManager());
        ignoredWrap.append(this.timeMachineIgnoredConflictsInfo, ignoredBtn);
        addRow("tools", "已忽略的冲突副本", "从 Obsidian time-machine 的 ignoredConflicts 设置迁移：在版本历史里忽略的冲突副本不再出现在冲突列表/待处理中心，归档进回收站或 _trash/.trash 的副本也自动排除；可随时在这里恢复显示", ignoredWrap);

        const commandPaletteBtn = document.createElement("button");
        commandPaletteBtn.className = "b3-button b3-button--outline";
        commandPaletteBtn.textContent = "打开命令面板…";
        commandPaletteBtn.addEventListener("click", () => openCommandPalette(this));
        addRow("tools", "命令面板", "从 Obsidian commander 迁移的核心子集：把本插件注册的上百条命令收进一个随时可调的列表，输入几个字母或别名按模糊得分排序，↑↓ 选择、回车执行；支持置顶、最近使用、隐藏恢复，以及为插件命令自定义快捷键与搜索别名（保存在本机 command-palette.json）", commandPaletteBtn);

        const customMenuBtn = document.createElement("button");
        customMenuBtn.className = "b3-button b3-button--outline";
        customMenuBtn.textContent = "编辑命令菜单…";
        customMenuBtn.addEventListener("click", () => openCustomMenuEditor(this));
        addRow("openFiles", "自定义命令菜单", "从 Obsidian commander 迁移的常用能力：从本插件命令里挑几条，追加到文件树右键、Markdown 编辑器右键或笔记页签页头，可改名、选位置、换图标与颜色、排序并限定文件/文件夹范围；命令以后被删掉时该项自动隐藏。只动本插件自己的入口，不改思源原生菜单", customMenuBtn);

        const dailyLogBtn = document.createElement("button");
        dailyLogBtn.className = "b3-button b3-button--outline";
        dailyLogBtn.textContent = "打开每日记录…";
        dailyLogBtn.addEventListener("click", () => openDailyLogDialog(this));
        addRow("openFiles", "每日记录", "从 Obsidian momentum 迁移的轻量版：每天一条记录（体重 / 运动分钟 / 学习分钟 / 支出，都可不填），看近 7/14/30 天的平均值、合计与连续记录天数；数据存在插件目录的 daily-log.json", dailyLogBtn);

        const shellCommandsBtn = document.createElement("button");
        shellCommandsBtn.className = "b3-button b3-button--outline";
        shellCommandsBtn.textContent = "管理 Shell 命令…";
        shellCommandsBtn.addEventListener("click", () => openShellCommandsDialog(this as any));
        addRow("tools", "Shell 命令", "完整移植 Obsidian shellcommands 的主要能力：多命令管理、平台专属命令与 Shell、自定义 Shell/PATH、文件/编辑器/日期/环境变量与 {{!变量}} 不转义、Prompt 输入字段（含默认值变量展开）、10 种输出通道与实时输出、启动/退出/切换/光标移动/文件与文件夹新建/修改/删除/移动/重命名/定时事件、事件变量与新建笔记目录变量、文档/文件夹/编辑器右键 Shell 子菜单（文档菜单支持扩展名过滤）、命令面板、URI 与设置 JSON 导入导出；仅桌面端，命令由你自己定义并承担风险", shellCommandsBtn);

        this.scriptMenuFolderInput = document.createElement("input");
        this.scriptMenuFolderInput.type = "text";
        this.scriptMenuFolderInput.className = "b3-text-field fn__flex-1";
        this.scriptMenuFolderInput.placeholder = "scripts/obsidian";
        addRow("tools", "脚本命令目录", "从 Obsidian 版「脚本命令」右键子菜单迁移：文件树/文档标题/编辑器右键会实时扫描该目录下所有文件（含子目录），每个文件就是一条命令；相对思源工作空间根目录，留空 = scripts/obsidian。.js/.mjs/.cjs 在渲染进程执行，.ps1/.py/.bat/.cmd/.sh/.bash/.zsh 走后台子进程，其他文件作为普通页签打开", this.scriptMenuFolderInput);

        const advUriBtn = document.createElement("button");
        advUriBtn.className = "b3-button b3-button--outline";
        advUriBtn.textContent = "执行高级 URI…";
        advUriBtn.addEventListener("click", () => openAdvancedUriDialog(this as any));
        addRow("tools", "高级 URI", "从 Obsidian advanced-uri 迁移的思源等价版：命令面板或本行打开执行框，支持 obsidian://advanced-uri?… 与 adv-uri；可按 filepath/filename 打开，append/prepend/overwrite/new 写入，heading/block/line 定位插入，search/searchregex 替换，exists/reveal，执行插件命令，daily=true 按日记配置定位/创建今日日记，frontmatterkey 读/写 YAML 字段并支持 [key1,key2,0] 嵌套路径；文档内的高级 URI 链接点击也会被插件捕获（写操作/命令先确认）；支持 uid 按 frontmatter 查找/写入、canvasnodes 选中节点并缩放、canvasviewport 设置画布平移/缩放；支持 x-success/x-error 回调，workspace/saveworkspace 保存或切换思源原生命名布局，settingid/settingsection 打开插件设置并定位设置项，updateplugins 检查思源集市插件更新，bookmark 打开书签；支持 enable-plugin/disable-plugin 启停已安装插件、column/offset/viewmode 指定列/字符偏移/打开视图模式、confirm 命令后自动确认对话框、await-sync 等待思源同步空闲；上游已移除的 eval 明确报错", advUriBtn);

        const occBtn = document.createElement("button");
        occBtn.className = "b3-button b3-button--outline";
        occBtn.textContent = "打开社区插件市场…";
        occBtn.addEventListener("click", () => openObsidianCommunityDialog(this as any, "obsidian"));
        addRow("tools", "社区插件市场（Obsidian / 思源集市）", "从 Obsidian plugin-community 迁移并扩展：同一对话框可切换「Obsidian 社区插件 / 思源集市」两个目录源；搜索、按下载量或 Star 数/更新时间/名称排序，详情显示说明、关键词并渲染仓库 README，可加标签/备注并按标签筛选；用本机 git clone --depth 1 克隆源码到指定目录，已克隆显示「✓ 已克隆」，可打开目录、按模板复制路径或 git pull --ff-only 更新；已存在目录不覆盖，只读源码不安装", occBtn);

        const bazaarBtn = document.createElement("button");
        bazaarBtn.className = "b3-button b3-button--outline";
        bazaarBtn.textContent = "打开思源集市…";
        bazaarBtn.addEventListener("click", () => openObsidianCommunityDialog(this as any, "siyuan"));
        addRow("tools", "思源集市", "参考 Obsidian 社区插件市场功能，在插件内直接浏览思源官方集市目录（stage/plugins.json，7 天缓存，断网用旧缓存）：按名称/作者/说明/关键词/仓库搜索，按 Star 数/更新时间/名称排序，详情显示版本、Star、更新时间、安装体积、最低思源版本与关键词并渲染 README；支持标签/备注/筛选与 git clone --depth 1 克隆源码到本机", bazaarBtn);

        const pmBtn = document.createElement("button");
        pmBtn.className = "b3-button b3-button--outline";
        pmBtn.textContent = "打开插件管理器…";
        pmBtn.addEventListener("click", () => openPluginManagerDialog(this as any));
        addRow("tools", "插件管理器（已安装插件）", "从 obsidian-my-obsidian better-manager 按功能并入：读取思源已安装插件列表，支持按全部/已启用/已停用筛选、搜索名称/id/作者/备注，自定义分组与标签（新建/重命名/删除，按分组或标签筛选）、自定义显示名、备注、批量启用/停用（可选批量前确认），列表可切换是否显示插件描述；分组/标签/备注保存在本插件 plugin-manager.json，启停直接调用思源插件入口并由思源持久化，不读写其他插件的数据文件；当前插件自身不可被停用", pmBtn);

        const rrBtn = document.createElement("button");
        rrBtn.className = "b3-button b3-button--outline";
        rrBtn.textContent = "打开参考资源管理…";
        rrBtn.addEventListener("click", () => openReferenceResourcesDialog(this as any));
        addRow("tools", "参考资源管理", "集中管理本插件开发中参考过的 Obsidian 插件、思源插件与其他资料：内置 obsidian-my-obsidian 98 个子功能模块与已参考思源插件目录，支持按全部/收藏/已并入/参考中/待参考/已排除、任务类型、类型（Obsidian 插件/思源插件/其他资料）与标签筛选，按名称/来源 id/任务类型/参考版本与提交/功能/备注搜索；可新建、编辑、删除、收藏、批量改状态/加标签/收藏/删除；参考档案记录任务类型、参考完成时间（设为已并入时自动记录）、已参考功能、未参考功能、参考时上游版本与 Git 提交，并可按参考提交或完成时间读取本地参考目录 Git 历史，自动发现参考之后的新提交、新功能与新版本；支持记录上游基线、单条/全部扫描参考后更新、从 Obsidian 参考库与思源插件目录扫描同步（按来源 id 合并，只补全空字段、更新版本与本地路径，不覆盖参考档案）、恢复内置目录、打开参考链接、打开本地目录、复制路径、JSON 导出下载/复制与按 id 合并导入；数据保存在本插件 reference-resources.json，不读写其他插件数据文件；桌面端可用本地扫描、Git 历史检测与打开目录", rrBtn);

        
        const newDrawingBtn = document.createElement("button");
        newDrawingBtn.className = "b3-button b3-button--outline";
        newDrawingBtn.textContent = "新建 Excalidraw 绘图…";
        newDrawingBtn.addEventListener("click", () => void createNewExcalidraw(this as any));
        addRow("tools", "Excalidraw 绘图", "打开官方 @excalidraw/excalidraw 画布（独立 iframe，保留思源主题与快捷键）。新建默认生成 Obsidian 原生的 .excalidraw.md：支持 compressed-json（LZ-String）解压/压缩，保存时同步更新 Text Elements，可在 Obsidian Excalidraw 插件与思源之间直接互通；也兼容纯 JSON 的 .excalidraw / .excalidraw.json", newDrawingBtn);

        const newCanvasBtn = document.createElement("button");
        newCanvasBtn.className = "b3-button b3-button--outline";
        newCanvasBtn.textContent = "新建 Canvas 画布…";
        newCanvasBtn.addEventListener("click", () => void createNewCanvas(this as any));
        addRow("tools", "JSON Canvas 画布（.canvas）", "打开 Obsidian JSON Canvas 1.0 文件：文本/笔记文件/链接/分组节点拖拽与缩放、双击编辑文本、连接线、多选、颜色、平移缩放与适应窗口，自动保存并保留未知字段（advanced-canvas 按功能实现）", newCanvasBtn);

        // 双链:隐藏编辑区入链/出链面板(隐藏后不扫描)
        this.backlinkPanelHiddenInput = document.createElement("input");
        this.backlinkPanelHiddenInput.type = "checkbox";
        this.backlinkPanelHiddenInput.className = "b3-switch";
        addRow("openFiles", "双链:隐藏编辑区入链/出链面板", "内嵌双链面板与侧边 dock 的入链/出链重合,默认隐藏;隐藏后不做反链扫描,行号槽反链标记同样不扫描。打开本开关可恢复内嵌面板(默认收起、点开才扫描);侧边双链 dock 不受影响", this.backlinkPanelHiddenInput);

        // 思源文档 [[: 双链补全:[[ 仍归思源原生,插件用独立触发符 [[:
        this.docWikilinkHintInput = document.createElement("input");
        this.docWikilinkHintInput.type = "checkbox";
        this.docWikilinkHintInput.className = "b3-switch";
        addRow("openFiles", "双链:思源文档 [[: 补全", "输入 [[ 仍弹思源原生文档/块引用;输入 [[: 后弹本插件补全,可继续输入筛选全部挂载根下的任意文件,选中后落地为 [名称](file:///路径) 的 Markdown 链接(可被反链扫描识别);支持 名:行号 定位到行、名#标题 定位到标题、文字搜索思源块。补全浮层上按 Esc 可让行给思源原生 [[;关闭本开关则完全只有原生 [[", this.docWikilinkHintInput);

        // 思源块只读预览:[[ 混合块检索 + siyuan://blocks 链接卡片
        this.siyuanBlockPreviewInput = document.createElement("input");
        this.siyuanBlockPreviewInput.type = "checkbox";
        this.siyuanBlockPreviewInput.className = "b3-switch";
        addRow("openFiles", "思源块:只读预览卡片", "开启时,文档里的思源块链接下方渲染该块的只读内容卡片(可一键在思源中打开、可单张收起);关闭后只保留链接文本形式、不渲染卡片 —— [[ 块检索与补全始终可用。全程只读,不修改思源文档", this.siyuanBlockPreviewInput);

        // 思源块预览卡片最大高度(0 = 不限制)
        this.siyuanBlockPreviewMaxHeightInput = document.createElement("input");
        this.siyuanBlockPreviewMaxHeightInput.type = "number";
        this.siyuanBlockPreviewMaxHeightInput.min = "0";
        this.siyuanBlockPreviewMaxHeightInput.max = "2000";
        this.siyuanBlockPreviewMaxHeightInput.step = "20";
        this.siyuanBlockPreviewMaxHeightInput.className = "b3-text-field fn__size200";
        addRow("openFiles", "思源块:预览卡片最大高度", "只读块预览卡片内容区的最大高度(像素),超出后卡片内部滚动,避免长块或大表格把编辑器撑开;设为 0 表示不限制,按块内容完整展开", this.siyuanBlockPreviewMaxHeightInput);

        // 思源块引用插入格式(Markdown 链接 / 双链 [[]])
        this.siyuanBlockRefFormatSelect = document.createElement("select");
        this.siyuanBlockRefFormatSelect.className = "b3-select fn__size200";
        this.siyuanBlockRefFormatSelect.innerHTML = `<option value="markdown">Markdown 链接</option><option value="wikilink">双链 [[]]</option>`;
        addRow("openFiles", "思源块:引用插入格式", "[[ 与 (( 补全选中思源块时插入的链接形式;两种都能点击跳转、都能触发预览卡片,已有文档不受影响。关闭预览卡片后依然只显示所选形式的链接文本", this.siyuanBlockRefFormatSelect);

        // 索引白/黑名单:每行一条规则,支持正则;保存后自动失效重建索引
        const makeRuleTextarea = (placeholder: string): HTMLTextAreaElement => {
            const ta = document.createElement("textarea");
            ta.className = "b3-text-field fn__block";
            ta.rows = 5;
            ta.spellcheck = false;
            ta.placeholder = placeholder;
            ta.style.width = "100%";
            ta.style.minHeight = "96px";
            ta.style.fontFamily = "var(--b3-font-family-code, monospace)";
            ta.style.fontSize = "12px";
            ta.style.resize = "vertical";
            return ta;
        };
        this.indexBlacklistInput = makeRuleTextarea("每行一条规则,如 node_modules 或 /\\.tmp$/i");
        addRow("openFiles", "双链:索引黑名单", "每行一条规则,空行与 # 注释忽略;支持 /正则/flags、裸正则、普通子串(不区分大小写)。匹配完整路径 + 每一级目录名 + 文件名,目录命中会跳过整棵子树。默认忽略 node_modules、.git/.svn/.hg、.Trash、$RECYCLE.BIN、System Volume Information,以及思源 data 下的 plugins/widgets/themes/icons/snippets/remnants/history/temp/push/storage/conf;隐藏目录与 .sy 块文件始终跳过。删掉规则即可让它们重新进索引", this.indexBlacklistInput);
        this.indexWhitelistInput = makeRuleTextarea("留空 = 不限制;如 \\.md$ 只索引 Markdown");
        addRow("openFiles", "双链:索引白名单", "每行一条规则(语法同黑名单)。留空不限制;非空时只索引命中的文件,例如 \\.md$ 只索引 Markdown、^E:/notes/ 只索引某目录。白名单不挡目录(否则走不进目标目录),黑名单始终优先", this.indexWhitelistInput);

        // 双链扫描独立白/黑名单(只作用于反链/出链扫描,与文件名索引过滤互不干扰)
        this.backlinkScanBlacklistInput = makeRuleTextarea("每行一条规则,如 node_modules 或 /\\.tmp$/i");
        addRow("openFiles", "双链:扫描黑名单", "每行一条规则,空行与 # 注释忽略;支持 /正则/flags、裸正则、普通子串(不区分大小写)。匹配完整路径 + 每一级目录名 + 文件名,目录命中跳过整棵子树。只作用于反链/出链扫描(不影响 [[ 补全索引);默认与索引黑名单相同,可单独放宽或收紧", this.backlinkScanBlacklistInput);
        this.backlinkScanWhitelistInput = makeRuleTextarea("留空 = 不限制;如 \\.md$ 只扫描 Markdown");
        addRow("openFiles", "双链:扫描白名单", "每行一条规则(语法同黑名单)。留空不限制;非空时只扫描命中的文件。白名单不挡目录,黑名单始终优先。只作用于反链/出链扫描", this.backlinkScanWhitelistInput);

        // ---------- AI 图片索引(后台自动识图) ----------
        this.imageAutoIndexInput = document.createElement("input");
        this.imageAutoIndexInput.type = "checkbox";
        this.imageAutoIndexInput.className = "b3-switch";
        addRow("imageAi", "启用后台自动识图", "新增图片进入思源资源库后,自动调用「AI 模型管理」里的默认识图模型生成搜索索引 JSON,不弹窗、不打开页签;图片会发送到模型接口,可能产生费用。默认关闭", this.imageAutoIndexInput);

        this.imageAutoIndexOnlyNewInput = document.createElement("input");
        this.imageAutoIndexOnlyNewInput.type = "checkbox";
        this.imageAutoIndexOnlyNewInput.className = "b3-switch";
        addRow("imageAi", "只识别新加入的图片", "开启后,首次启用时把当前资源库里的图片全部记为旧图,只识别之后新出现的图片;基线会保存,重启后仍能发现关闭期间新增的图片。关闭后会补齐所有还没有 AI 索引的图片,首次可能批量调用接口。切换本开关会重新取基线", this.imageAutoIndexOnlyNewInput);

        this.imageAutoIndexWhitelistInput = makeRuleTextarea("留空 = 不限制;如 ^/data/assets/screenshots/");
        addRow("imageAi", "自动识图白名单", "每行一条规则,空行与 # 注释忽略;支持 /正则/flags、裸正则、普通子串(不区分大小写)。匹配完整路径 + 每一级目录名 + 文件名。留空不限制;非空时只自动识别命中的图片。只作用于后台自动识图,手动识图不受影响", this.imageAutoIndexWhitelistInput);

        this.imageAutoIndexBlacklistInput = makeRuleTextarea("每行一条规则,如 \\.gif$ 或 ^/data/assets/表情/");
        addRow("imageAi", "自动识图黑名单", "语法同白名单,命中即跳过;黑名单优先于白名单。可用来排除表情包、图标、截图等不需要 AI 索引的图片。只作用于后台自动识图,手动识图不受影响", this.imageAutoIndexBlacklistInput);

        this.imageAiPromptInput = document.createElement("textarea");
        this.imageAiPromptInput.className = "b3-text-field fn__block";
        this.imageAiPromptInput.rows = 3;
        this.imageAiPromptInput.placeholder = "例如：重点关注画面里的菜品名称与菜单价格，用于餐饮素材检索";
        addRow("imageAi", "识图提示词", "追加到内置结构化索引提示词后的补充要求，影响手动识图与后台自动识图;留空回退默认内置提示词，不会改变索引 JSON 字段", this.imageAiPromptInput);

        this.imageAiAutoClearCacheInput = document.createElement("input");
        this.imageAiAutoClearCacheInput.type = "checkbox";
        this.imageAiAutoClearCacheInput.className = "b3-switch";
        this.imageAiAutoClearCacheInput.checked = true;
        addRow("imageAi", "提示词/模型变更自动清缓存", "开启后，修改识图提示词或识图模型会让旧 AI 图片索引失效并在下次分析时重新生成；保存设置时修改识图提示词会立即清空全部旧图片索引。关闭后继续复用旧索引。默认开启", this.imageAiAutoClearCacheInput);

        const imageModelBtn = document.createElement("button");
        imageModelBtn.className = "b3-button b3-button--outline";
        imageModelBtn.textContent = "打开模型管理…";
        imageModelBtn.addEventListener("click", () => void openModelManagerDialog(this as any));
        addRow("imageAi", "识图模型", "后台自动识图使用「AI 模型管理」里指定的默认识图模型;没有可用识图模型时会暂停,不会反复请求失败", imageModelBtn);

        const imageStatusBtn = document.createElement("button");
        imageStatusBtn.className = "b3-button b3-button--outline";
        imageStatusBtn.textContent = "查看运行状态";
        imageStatusBtn.addEventListener("click", () => {
            const status = getImageAutoIndexStatus();
            if (!status.enabled) {
                showMessage("后台自动识图未启用;打开上方开关后生效", 4000, "info");
                return;
            }
            const parts = [
                status.running ? "运行中" : "等待扫描",
                `待处理 ${status.pending} 张`,
                `本次已索引 ${status.indexed} 张`,
            ];
            if (status.active) parts.push(`正在识别 ${basename(status.active)}`);
            if (status.failed) parts.push(`失败 ${status.failed} 张`);
            if (status.lastError) parts.push(`最近错误:${status.lastError}`);
            showMessage(parts.join(" · "), 7000, status.lastError ? "error" : "info");
        });
        addRow("imageAi", "运行状态", "查看当前队列、正在识别的图片、本次成功/失败数量与最近错误;状态只保存在当前会话", imageStatusBtn);

        // 右键「新建思源文档」:目标位置(笔记本 + 子路径)与文件同名默认
        this.newDocNotebookSelect = document.createElement("select");
        this.newDocNotebookSelect.className = "b3-select";
        this.newDocNotebookSelect.innerHTML = `<option value="">(加载中…)</option>`;
        addRow("openFiles", "新建思源文档:目标笔记本", "在文件树/虚拟文档树右键「新建思源文档」时,文档创建到这个笔记本。配置的笔记本被删除或关闭时自动落到第一个可用笔记本", this.newDocNotebookSelect);
        this.newDocSubPathInput = document.createElement("input");
        this.newDocSubPathInput.className = "b3-text-field";
        this.newDocSubPathInput.placeholder = "如 journal 或 book/golang;留空 = 笔记本根";
        addRow("openFiles", "新建思源文档:子路径", "目标笔记本下的子路径(斜杠分隔多级,不存在时由内核自动创建父级);留空则建在笔记本根", this.newDocSubPathInput);
        // 父文档优先于「笔记本 + 子路径」:填了就在这篇文档下建。右侧按钮取编辑器里正打开的文档
        this.newDocParentInput = document.createElement("input");
        this.newDocParentInput.className = "b3-text-field";
        this.newDocParentInput.placeholder = "父文档 ID;留空 = 用上面的笔记本 + 子路径";
        const newDocParentWrap = document.createElement("div");
        newDocParentWrap.style.display = "flex";
        newDocParentWrap.style.gap = "6px";
        newDocParentWrap.style.alignItems = "center";
        const newDocParentPick = document.createElement("button");
        newDocParentPick.className = "b3-button b3-button--outline";
        newDocParentPick.textContent = "取当前文档";
        newDocParentPick.addEventListener("click", () => {
            if (!this.newDocParentInput) return;
            const fromState = String(getCurrentDocId() || "").trim();
            const dom = (document.querySelector(".layout__wnd--active .protyle-title[data-node-id]")
                || document.querySelector(".protyle-title[data-node-id]")) as HTMLElement | null;
            const id = fromState || String(dom?.getAttribute("data-node-id") || "");
            if (!id) {
                showMessage("没找到当前打开的文档", 2500, "info");
                return;
            }
            this.newDocParentInput.value = id;
        });
        newDocParentWrap.append(this.newDocParentInput, newDocParentPick);
        addRow("openFiles", "新建思源文档:父文档", "填父文档 ID 就在这篇文档下创建,优先级高于「目标笔记本 + 子路径」;留空则沿用笔记本模式。右键「新建思源文档链接」也按这个落点建文档", newDocParentWrap);
        // 生成 .sylink 时同名文件怎么处理:直接加序号,或弹窗让用户选覆盖 / 加序号
        this.docLinkSameNameSelect = document.createElement("select");
        this.docLinkSameNameSelect.className = "b3-select";
        this.docLinkSameNameSelect.innerHTML = `
            <option value="auto">自动加序号(文档名 (2).sylink)</option>
            <option value="ask">弹窗选择(覆盖 / 加序号 / 取消)</option>`;
        addRow("openFiles", "新建思源文档链接:同名 .sylink", "右键「新建思源文档链接」生成 .sylink 时,文件夹里已有同名文件:自动加「 (2)」序号,还是弹窗让你选覆盖、加序号或取消(取消时连思源文档也不会创建)", this.docLinkSameNameSelect);
        this.newDocSameNameInput = document.createElement("input");
        this.newDocSameNameInput.type = "checkbox";
        this.newDocSameNameInput.className = "b3-switch";
        addRow("openFiles", "新建思源文档:与文件同名", "右键的是文件时,新文档名默认取文件主名(去扩展名)预填;关闭则默认留空。文件夹右键始终留空", this.newDocSameNameInput);

        // 虚拟文档树文件右键「挂载思源文档」的落点
        this.fileMountTargetSelect = document.createElement("select");
        this.fileMountTargetSelect.className = "b3-select";
        this.fileMountTargetSelect.innerHTML = `
            <option value="file">挂载到文件下(文档成为文件的子行)</option>
            <option value="folder">挂载到所在文件夹下</option>`;
        addRow("openFiles", "挂载思源文档:文件右键落点", "在虚拟文档树里右键文件选「挂载思源文档」时,文档挂到文件下面(文件会建成挂载行,文档为其子行),还是挂到文件所在的文件夹下。文件夹右键始终挂到该文件夹下", this.fileMountTargetSelect);

        // 版本控制:每文件保留多少个修改前版本
        this.versionKeepCountInput = document.createElement("input");
        this.versionKeepCountInput.className = "b3-text-field";
        this.versionKeepCountInput.type = "number";
        this.versionKeepCountInput.min = "0";
        this.versionKeepCountInput.placeholder = "10";
        addRow("openFiles", "版本控制:保留版本数", "每次保存时自动把修改前的内容存为历史版本(文本文件通用,含代码文件),页签顶部「历史版本」可查看与恢复;0 = 关闭版本控制", this.versionKeepCountInput);

        // 版本控制:定时自动快照(分钟)
        this.versionAutoSaveMinutesInput = document.createElement("input");
        this.versionAutoSaveMinutesInput.className = "b3-text-field";
        this.versionAutoSaveMinutesInput.type = "number";
        this.versionAutoSaveMinutesInput.min = "0";
        this.versionAutoSaveMinutesInput.max = "1440";
        this.versionAutoSaveMinutesInput.placeholder = "0（关闭）";
        addRow("openFiles", "版本控制:定时自动快照(分钟)", "每隔 N 分钟把仍处于未保存状态的编辑器内容存为一条「自动快照」版本；0 = 关闭。与历史版本数配合使用；可在历史版本弹窗「此文件设置…」逐文件覆盖", this.versionAutoSaveMinutesInput);

        // 版本控制:定时自动快照单独保留条数
        this.versionMaxAutoVersionsInput = document.createElement("input");
        this.versionMaxAutoVersionsInput.className = "b3-text-field";
        this.versionMaxAutoVersionsInput.type = "number";
        this.versionMaxAutoVersionsInput.min = "0";
        this.versionMaxAutoVersionsInput.placeholder = "0（不限）";
        addRow("openFiles", "版本控制:自动快照保留数", "只限制「定时自动快照」最多保留 N 条；0 = 不限（仍受总保留版本数约束）。手动版本、收藏与恢复前备份不受影响；可在历史版本弹窗「此文件设置…」逐文件覆盖", this.versionMaxAutoVersionsInput);

        // 版本控制:自动记录版本的文件类型
        this.versionAllowedExtensionsInput = document.createElement("input");
        this.versionAllowedExtensionsInput.className = "b3-text-field";
        this.versionAllowedExtensionsInput.placeholder = "留空=全部（如 md,txt,js）";
        addRow("openFiles", "版本控制:自动记录的文件类型", "逗号分隔扩展名（如 md,txt,js）；留空 = 所有文本文件；.md 始终自动记录。手动保存与恢复前备份不受此限制", this.versionAllowedExtensionsInput);

        // 版本控制:关闭页签时快照
        this.versionSnapshotOnCloseInput = document.createElement("input");
        this.versionSnapshotOnCloseInput.type = "checkbox";
        this.versionSnapshotOnCloseInput.className = "b3-switch";
        addRow("openFiles", "版本控制:关闭页签时快照", "关闭文本页签时把当前内容自动存为一条历史版本，避免关掉页签后丢失未落盘改动（与上一条相同会跳过）", this.versionSnapshotOnCloseInput);

        // 版本控制:写盘自动版本(参考 save-control autoVersion)
        this.versionOnWriteEnabledInput = document.createElement("input");
        this.versionOnWriteEnabledInput.type = "checkbox";
        this.versionOnWriteEnabledInput.className = "b3-switch";
        addRow("openFiles", "版本控制:写盘自动版本", "打开后每次文本文件成功落盘(含 Ctrl+S、自动保存与插件写回)都记一条「写盘」版本；文件尚无历史时首次写盘前补记「写盘前」基线。写盘失败或超过 2MB 不记；关闭后回退为保存前记录修改前内容", this.versionOnWriteEnabledInput);

        this.versionMaxOnWriteVersionsInput = document.createElement("input");
        this.versionMaxOnWriteVersionsInput.className = "b3-text-field";
        this.versionMaxOnWriteVersionsInput.type = "number";
        this.versionMaxOnWriteVersionsInput.min = "1";
        this.versionMaxOnWriteVersionsInput.max = "50";
        this.versionMaxOnWriteVersionsInput.placeholder = "10";
        addRow("openFiles", "版本控制:写盘版本保留数", "「写盘」与「写盘前」各自最多保留 N 条（1-50，默认 10）；仍受总保留版本数约束，手动版本/收藏/恢复前备份不受影响", this.versionMaxOnWriteVersionsInput);

        // ---------- 虚拟文档树 ----------
        // 后台服务（虚拟文档树“内核”）是否随思源启动：与「后台服务」面板共用 daemon-prefs.json
        this.daemonAutoStartInput = document.createElement("input");
        this.daemonAutoStartInput.type = "checkbox";
        this.daemonAutoStartInput.className = "b3-switch";
        addRow("virtualTree", "内核:随思源启动", "打开思源后自动拉起虚拟文档树的后台服务进程（属性索引、OCR、长任务都在里面跑），不需要每次手动点启动；关闭后仍可从命令面板或「后台服务」页手动启动。与「后台服务」面板里的同名开关是同一个设置，改一边另一边同步", this.daemonAutoStartInput);

        this.daemonShowTrayHotkeysInput = document.createElement("input");
        this.daemonShowTrayHotkeysInput.type = "checkbox";
        this.daemonShowTrayHotkeysInput.className = "b3-switch";
        addRow("virtualTree", "托盘:显示快捷键标注", "控制后台服务托盘右键菜单项是否显示快捷键标注（默认开启；关闭只隐藏标注，不影响快捷键本身）。与「后台服务」面板里的同名开关共用 daemon-prefs.json，保存后约 5 秒内生效", this.daemonShowTrayHotkeysInput);

        const daemonPanelBtn = document.createElement("button");
        daemonPanelBtn.className = "b3-button b3-button--outline";
        daemonPanelBtn.textContent = "后台服务面板…";
        daemonPanelBtn.addEventListener("click", () => openDaemonDialog());
        addRow("virtualTree", "内核:状态与设置", "查看后台服务是否在运行、预热 OCR、托盘常驻、跟随内核退出、空闲退出与文档链接/日志流/停止后台服务快捷键", daemonPanelBtn);

        // 日志流(Journals):用思源原生文档按日期承载每日日志。
        // 默认沿用「新建思源文档」的笔记本；目录固定默认 journals，避免把整个笔记本都当日志。
        this.journalNotebookSelect = document.createElement("select");
        this.journalNotebookSelect.className = "b3-select";
        this.journalNotebookSelect.innerHTML = `<option value="">(加载中…)</option>`;
        addRow("virtualTree", "日志流:目标笔记本", "日志流里的每日日志会创建到这个笔记本。留空或配置的笔记本被关闭/删除时，自动沿用「新建思源文档」的笔记本，再退到第一个未关闭笔记本", this.journalNotebookSelect);
        this.journalSubPathInput = document.createElement("input");
        this.journalSubPathInput.className = "b3-text-field";
        this.journalSubPathInput.placeholder = "journals 或 /日记/{{now | date \"2006/01\"}}/{{now | date \"2006-01-02\"}}";
        addRow("virtualTree", "日志流:存放路径", "支持日期模板变量，例如 /日记/{{now | date \"2006/01\"}}/{{now | date \"2006-01-02\"}}。模板按“当天”替换，每天一个文档；路径末段不是日期时会按下面的日期格式补文件名", this.journalSubPathInput);
        this.journalDateFormatSelect = document.createElement("select");
        this.journalDateFormatSelect.className = "b3-select";
        this.journalDateFormatSelect.innerHTML = `
            <option value="yyyy-MM-dd">2026-12-09</option>
            <option value="yyyy_MM_dd">2026_12_09</option>
            <option value="yyyyMMdd">20261209</option>
            <option value="yyyy年MM月dd日">2026年12月09日</option>`;
        addRow("virtualTree", "日志流:日期格式", "新建日志文档时使用的文件名格式；浏览时也能识别常见的 - _ . 和中文日期写法，方便导入历史日志", this.journalDateFormatSelect);
        const openJournalsBtn = document.createElement("button");
        openJournalsBtn.className = "b3-button b3-button--outline";
        openJournalsBtn.textContent = "打开日志流…";
        openJournalsBtn.addEventListener("click", () => openJournals(this as any));
        addRow("virtualTree", "日志流:打开", "打开全宽日志流页签；侧边栏也有「日志流」面板，移动端会以浮层打开", openJournalsBtn);
        this.refreshJournalSettingUI();

        // 行末「查看引用」链接图标开关
        this.treeBacklinkIconInput = document.createElement("input");
        this.treeBacklinkIconInput.type = "checkbox";
        this.treeBacklinkIconInput.className = "b3-switch";
        addRow("virtualTree", "显示引用图标", "在「虚拟文档树」行末显示「查看引用」链接图标(鼠标悬停显示),点击可查看引用当前文件/文件夹/文档的反链", this.treeBacklinkIconInput);

        // 引用关系树(移植自 siyuan-virtual-tree)
        this.mountTreeRelationEnabledInput = document.createElement("input");
        this.mountTreeRelationEnabledInput.type = "checkbox";
        this.mountTreeRelationEnabledInput.className = "b3-switch";
        addRow("virtualTree", "引用关系树", "在「虚拟文档树」面板顶部额外显示一棵按文档首块引用关系自动构建的树(被引用方为父,发起引用方为子,自动挑出没有上级的文档作为根)。它是只读的派生视图,不改动你手动挂载的内容", this.mountTreeRelationEnabledInput);

        this.mountTreeRelationSortSelect = document.createElement("select");
        this.mountTreeRelationSortSelect.className = "b3-select";
        this.mountTreeRelationSortSelect.innerHTML = `
            <option value="name">按名称排序</option>
            <option value="weight">按权重排序</option>`;
        addRow("virtualTree", "引用子层级:排序方式", "自动挂载行(引用子层级)的回退排序;在虚拟文档树开拖拽模式拖动后的顺序存在挂载配置里,优先生效", this.mountTreeRelationSortSelect);

        this.mountTreeRelationWeightInput = document.createElement("input");
        this.mountTreeRelationWeightInput.className = "b3-text-field";
        this.mountTreeRelationWeightInput.type = "text";
        this.mountTreeRelationWeightInput.placeholder = "weight";
        addRow("virtualTree", "关系树:权重属性名", "文档自定义属性中用于排序的权重字段名,缺失则权重为 0(仅「按权重排序」时生效)", this.mountTreeRelationWeightInput);

        this.mountTreeRelationPhysicalInput = document.createElement("input");
        this.mountTreeRelationPhysicalInput.type = "checkbox";
        this.mountTreeRelationPhysicalInput.className = "b3-switch";
        addRow("virtualTree", "关系树:包含物理子树", "开启后,文档在思源原生层级的物理子文档也会作为关系树的子节点显示", this.mountTreeRelationPhysicalInput);

        this.mountTreeRelationCaseInput = document.createElement("input");
        this.mountTreeRelationCaseInput.type = "checkbox";
        this.mountTreeRelationCaseInput.className = "b3-switch";
        addRow("virtualTree", "关系树:排序区分大小写", "按名称排序时是否区分大小写", this.mountTreeRelationCaseInput);

        this.mountTreeRelationDepthInput = document.createElement("input");
        this.mountTreeRelationDepthInput.className = "b3-text-field";
        this.mountTreeRelationDepthInput.type = "number";
        this.mountTreeRelationDepthInput.min = "1";
        this.mountTreeRelationDepthInput.placeholder = "8";
        addRow("virtualTree", "关系树:最大递归深度", "构建子树时的最大层数,防止深层引用造成卡顿", this.mountTreeRelationDepthInput);

        this.mountTreeRelationNodesInput = document.createElement("input");
        this.mountTreeRelationNodesInput.className = "b3-text-field";
        this.mountTreeRelationNodesInput.type = "number";
        this.mountTreeRelationNodesInput.placeholder = "500";
        addRow("virtualTree", "关系树:最大节点数", "关系树最多显示多少个文档,超出则停止构建", this.mountTreeRelationNodesInput);

        this.mountTreeRelationExpandInput = document.createElement("input");
        this.mountTreeRelationExpandInput.className = "b3-text-field";
        this.mountTreeRelationExpandInput.type = "number";
        this.mountTreeRelationExpandInput.placeholder = "1";
        addRow("virtualTree", "关系树:默认展开层级", "0 = 全部折叠,-1 = 全部展开,N = 展开前 N 层(修改后点「刷新」生效)", this.mountTreeRelationExpandInput);

        // 属性挂载：把文档属性(parent/children 等)指向的文档直接挂到虚拟文档树对应文档下（不单独拆视图）
        this.mountTreePropertyMountInput = document.createElement("input");
        this.mountTreePropertyMountInput.type = "checkbox";
        this.mountTreePropertyMountInput.className = "b3-switch";
        addRow("virtualTree", "属性挂载", "文档自定义属性(如 parent)指向父文档，或用父文档的 tags 等属性值匹配时，在「虚拟文档树」里把那篇文档额外挂到父文档名下作为子行显示；文档真实位置不动、原位置仍保留；可逐级嵌套，成环的文档保持原位。", this.mountTreePropertyMountInput);

        this.mountTreePropertyParentPropsInput = document.createElement("input");
        this.mountTreePropertyParentPropsInput.className = "b3-text-field";
        this.mountTreePropertyParentPropsInput.type = "text";
        this.mountTreePropertyParentPropsInput.placeholder = "parent,parents,up,父级";
        addRow("virtualTree", "属性挂载:父级属性名", "逗号分隔的属性名列表；文档这些属性指向父文档(支持块 ID、siyuan:// 链接、文档标题/路径，或匹配父文档的父级标识属性值)", this.mountTreePropertyParentPropsInput);

        this.mountTreePropertyChildPropsInput = document.createElement("input");
        this.mountTreePropertyChildPropsInput.className = "b3-text-field";
        this.mountTreePropertyChildPropsInput.type = "text";
        this.mountTreePropertyChildPropsInput.placeholder = "children,child,子级";
        addRow("virtualTree", "属性挂载:子级属性名", "逗号分隔的属性名列表；文档这些属性指向子文档(反向建立属性挂载关系)", this.mountTreePropertyChildPropsInput);

        this.mountTreePropertyKeyPropsInput = document.createElement("input");
        this.mountTreePropertyKeyPropsInput.className = "b3-text-field";
        this.mountTreePropertyKeyPropsInput.type = "text";
        this.mountTreePropertyKeyPropsInput.placeholder = "tags";
        addRow("virtualTree", "属性挂载:父级标识属性名", "逗号分隔的父文档属性名列表(默认 tags)；子文档父级属性值匹配父文档这些属性的值时挂到该父文档下(如父文档 tags 为 项目A、子文档 parent 为 项目A)；支持 tags/title/alias/name 或自定义属性名；留空则只按块 ID、链接、标题、路径挂载", this.mountTreePropertyKeyPropsInput);

        this.mountTreeCustomPopupInput = document.createElement("input");
        this.mountTreeCustomPopupInput.type = "checkbox";
        this.mountTreeCustomPopupInput.className = "b3-switch";
        addRow("virtualTree", "自绘弹窗", "虚拟文档树悬停提示与悬停预览使用插件自绘弹窗（预览卡片与行内控件气泡）；默认关闭，关闭时保留原生 title 提示", this.mountTreeCustomPopupInput);

        this.mountTreeHoverPreviewInput = document.createElement("input");
        this.mountTreeHoverPreviewInput.type = "checkbox";
        this.mountTreeHoverPreviewInput.className = "b3-switch";
        addRow("virtualTree", "悬停预览", "开启「自绘弹窗」后生效：鼠标悬停在虚拟文档树的文件/文档/文件夹行上约半秒，浮出自绘预览卡片，显示标题与路径/ID；关闭后仅显示路径/说明气泡", this.mountTreeHoverPreviewInput);

        this.mountTreeHoverPreviewContentInput = document.createElement("input");
        this.mountTreeHoverPreviewContentInput.type = "checkbox";
        this.mountTreeHoverPreviewContentInput.className = "b3-switch";
        addRow("virtualTree", "弹窗预览内容", "悬停预览卡片中加载并显示文件/文档的正文或内容摘要；默认关闭，关闭时仅显示标题与路径/ID，不读取文件内容", this.mountTreeHoverPreviewContentInput);

        this.mountTreeClickBehaviorSelect = document.createElement("select");
        this.mountTreeClickBehaviorSelect.className = "b3-select";
        this.mountTreeClickBehaviorSelect.innerHTML = `
            <option value="open">直接打开文档/文件</option>
            <option value="toggle">单击折叠/展开（双击打开）</option>`;
        addRow("virtualTree", "单击行为", "引用关系树与文档行：① 直接打开 ② 单击折叠/展开、双击打开（对齐 Obsidian virtual-tree）", this.mountTreeClickBehaviorSelect);

        this.mountTreePlaceholderInput = document.createElement("input");
        this.mountTreePlaceholderInput.className = "b3-text-field";
        this.mountTreePlaceholderInput.type = "text";
        this.mountTreePlaceholderInput.placeholder = "留空使用默认引导文字";
        addRow("virtualTree", "空树占位文字", "虚拟文档树没有任何挂载内容时显示的文字；留空使用内置引导文案（对齐 Obsidian virtual-tree 的 placeholder 设置）", this.mountTreePlaceholderInput);

        // ---------- 文档面包屑 ----------
        // 总开关:并入自 fake-doc-breadcrumb 模块;关闭后立即摘除已插入的面包屑并停止监听
        this.fakeDocBreadcrumbEnabledInput = document.createElement("input");
        this.fakeDocBreadcrumbEnabledInput.type = "checkbox";
        this.fakeDocBreadcrumbEnabledInput.className = "b3-switch";
        addRow("docBreadcrumb", "启用文档面包屑", "在思源文档顶部插入一行「文档面包屑」:显示笔记本与文档路径层级,点击层级打开文档,点「>」展开同层子文档菜单,右侧可显示上一篇/下一篇;并附带「新开页签不恢复聚焦」「块面包屑仅显示标题」「点击路径滚动定位」等增强。关闭后立即移除已插入的面包屑并停止监听", this.fakeDocBreadcrumbEnabledInput);

        // 细分设置:原独立对话框的 23 项直接铺进本页;文案复用模块 i18n(标题/描述/下拉选项)
        // 设置存模块自己的 fake-doc-breadcrumb-settings.json,保存走 saveFakeDocBreadcrumbSettings(立即生效)
        initFdbLanguage();
        const fdbStrip = (s: unknown) => String(s ?? "").replace(/<[^>]*>/g, "");
        const fdbSpec: Array<{key: string; kind: "switch" | "number" | "select"; min?: number; max?: number; options?: string[]}> = [
            {key: "docMaxNum", kind: "number", min: 0, max: 1024},
            {key: "nameMaxLength", kind: "number", min: 0, max: 1024},
            {key: "showNotebook", kind: "switch"},
            {key: "showRoot", kind: "switch"},
            {key: "typeHide", kind: "switch"},
            // oneLineBreadcrumb(与块面包屑同行)不暴露:上游已标记废弃,保持默认关闭的休眠状态
            {key: "foldedFrontShow", kind: "number", min: 0, max: 8},
            {key: "foldedEndShow", kind: "number", min: 0, max: 8},
            {key: "allowFloatWindow", kind: "switch"},
            {key: "usePluginArrow", kind: "switch"},
            {key: "notOnlyOpenDocs", kind: "switch"},
            {key: "preferOpenInCurrentSplit", kind: "switch"},
            {key: "icon", kind: "select", options: ["0", "1", "2"]},
            {key: "immediatelyUpdate", kind: "switch"},
            {key: "menuExtendSubDocDepth", kind: "number", min: 1, max: 7},
            {key: "swapClickFunction", kind: "switch"},
            {key: "showAdjacentDocButton", kind: "select", options: ["0", "1", "2"]},
            {key: "createDocBtnInMenu", kind: "switch"},
            {key: "noFocusRestore", kind: "switch"},
            {key: "headingOnlyBreadcrumb", kind: "switch"},
            {key: "bdClickScroll", kind: "switch"},
            {key: "docIconScrollTop", kind: "switch"},
            {key: "showCurrentDocName", kind: "switch"},
        ];
        for (const spec of fdbSpec) {
            const title = fdbStrip(fdbLang[`setting_${spec.key}_name`]) || spec.key;
            const desc = fdbStrip(fdbLang[`setting_${spec.key}_desp`]);
            let ctl: HTMLInputElement | HTMLSelectElement;
            if (spec.kind === "switch") {
                const input = document.createElement("input");
                input.type = "checkbox";
                input.className = "b3-switch";
                ctl = input;
            } else if (spec.kind === "number") {
                const input = document.createElement("input");
                input.type = "number";
                input.className = "b3-text-field";
                if (spec.min != null) input.min = String(spec.min);
                if (spec.max != null) input.max = String(spec.max);
                ctl = input;
            } else {
                const select = document.createElement("select");
                select.className = "b3-select";
                for (const v of spec.options ?? []) {
                    const opt = document.createElement("option");
                    opt.value = v;
                    opt.textContent = fdbStrip(fdbLang[`setting_${spec.key}_option_${v}`]) || v;
                    select.appendChild(opt);
                }
                ctl = select;
            }
            this.fdbControls[spec.key] = ctl;
            addRow("docBreadcrumb", title, desc, ctl);
        }

        // ---------- 文档层级导航(并入自 hierarchyNavigate 核心能力) ----------
        this.docHierarchyNavEnabledInput = document.createElement("input");
        this.docHierarchyNavEnabledInput.type = "checkbox";
        this.docHierarchyNavEnabledInput.className = "b3-switch";
        addRow("docHierarchyNav", "启用文档层级导航", "在文档标题下方显示层级导航:面包屑、父文档、同级文档、上一篇/下一篇、子文档、反向链接/正向链接、文档信息等,点击即可跳转;支持 Ctrl 后台新标签 / Shift 底部拆分 / Alt 右侧拆分。文档属性 custom-og-hn-ignore 可单篇忽略,custom-og-hn-content 可单篇覆盖分区", this.docHierarchyNavEnabledInput);

        const hnSectionsWrap = document.createElement("div");
        hnSectionsWrap.className = "syfe-hn-settings";
        this.docHierarchyNavSectionInputs = [];
        for (const opt of HN_SECTION_OPTIONS) {
            const item = document.createElement("label");
            item.className = "syfe-hn-settings__item";
            item.title = opt.desc;
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.value = opt.key;
            checkbox.dataset.hnSection = opt.key;
            const text = document.createElement("span");
            text.textContent = opt.label;
            item.appendChild(checkbox);
            item.appendChild(text);
            hnSectionsWrap.appendChild(item);
            this.docHierarchyNavSectionInputs.push({key: opt.key, input: checkbox});
        }
        addRow("docHierarchyNav", "要显示的文档", `勾选要在文档标题下方显示的分区,默认只显示父文档和子文档;已启用文档面包屑时自动不重复显示面包屑。文档属性 custom-og-hn-ignore 可单篇忽略,custom-og-hn-content 可单篇覆盖分区`, hnSectionsWrap);

        this.docHierarchyNavMaxCountInput = document.createElement("input");
        this.docHierarchyNavMaxCountInput.type = "number";
        this.docHierarchyNavMaxCountInput.min = "0";
        this.docHierarchyNavMaxCountInput.max = "2000";
        this.docHierarchyNavMaxCountInput.step = "1";
        this.docHierarchyNavMaxCountInput.className = "b3-text-field";
        this.docHierarchyNavMaxCountInput.style.width = "90px";
        addRow("docHierarchyNav", "每区最多显示条数", "同级、子文档、反链、正链等列表每个分区最多显示多少条,超出部分在分区内滚动;0 = 不限制。默认 128", this.docHierarchyNavMaxCountInput);

        this.docHierarchyNavNameLengthInput = document.createElement("input");
        this.docHierarchyNavNameLengthInput.type = "number";
        this.docHierarchyNavNameLengthInput.min = "0";
        this.docHierarchyNavNameLengthInput.max = "200";
        this.docHierarchyNavNameLengthInput.step = "1";
        this.docHierarchyNavNameLengthInput.className = "b3-text-field";
        this.docHierarchyNavNameLengthInput.style.width = "90px";
        addRow("docHierarchyNav", "名称最长字符数", "过长文档标题截断显示并保留悬浮完整标题;0 = 不限制。默认 20", this.docHierarchyNavNameLengthInput);

        this.docHierarchyNavMaxHeightInput = document.createElement("input");
        this.docHierarchyNavMaxHeightInput.type = "number";
        this.docHierarchyNavMaxHeightInput.min = "0";
        this.docHierarchyNavMaxHeightInput.max = "100";
        this.docHierarchyNavMaxHeightInput.step = "1";
        this.docHierarchyNavMaxHeightInput.className = "b3-text-field";
        this.docHierarchyNavMaxHeightInput.style.width = "90px";
        addRow("docHierarchyNav", "分区最大高度(行)", "分区内容超过该高度时在行内滚动,避免子文档很多时把正文顶下去;0 = 不限制。默认 10;右键任意分区可临时展开/收起", this.docHierarchyNavMaxHeightInput);

        this.docHierarchyNavHideEmptyInput = document.createElement("input");
        this.docHierarchyNavHideEmptyInput.type = "checkbox";
        this.docHierarchyNavHideEmptyInput.className = "b3-switch";
        addRow("docHierarchyNav", "隐藏空分区", "开启后没有内容的分区(例如没有子文档、没有反链)不显示;关闭则显示「无」", this.docHierarchyNavHideEmptyInput);

        this.docHierarchyNavShowIconsInput = document.createElement("input");
        this.docHierarchyNavShowIconsInput.type = "checkbox";
        this.docHierarchyNavShowIconsInput.className = "b3-switch";
        addRow("docHierarchyNav", "显示文档图标", "在文档名前显示文档自定义图标/Emoji,没有图标时显示默认文档图标", this.docHierarchyNavShowIconsInput);

        // ---------- 习惯与目标 ----------
        // 总开关:并入自 siyuan-planner 模块;关闭后停计时引擎并落盘,Dock 图标需重启思源才消失
        this.plannerEnabledInput = document.createElement("input");
        this.plannerEnabledInput.type = "checkbox";
        this.plannerEnabledInput.className = "b3-switch";
        addRow("planner", "启用习惯与目标", "习惯打卡、目标进度、任务与待办、番茄/正计时/倒计时、倒数日。数据存插件的 planner.json;关闭后停用计时引擎并停止记录,数据保留,侧边栏 Dock 图标需重启思源才消失", this.plannerEnabledInput);

        // 细分设置:与独立版设置对话框同一存储(planner.json 的 settings 段),改动即时生效
        const plStrip = (s: unknown) => String(s ?? "");
        const plannerSpec: Array<{key: string; label: keyof typeof PLANNER_LABELS; kind: "switch" | "number" | "select"; min?: number; max?: number; options?: Array<[string, string]>}> = [
            {key: "pomodoro.focus", label: "plFocus", kind: "number", min: 1, max: 120},
            {key: "pomodoro.short", label: "plShort", kind: "number", min: 1, max: 60},
            {key: "pomodoro.long", label: "plLong", kind: "number", min: 1, max: 60},
            {key: "pomodoro.longEvery", label: "plLongEvery", kind: "number", min: 2, max: 8},
            {key: "pomodoro.autoStartBreak", label: "plAutoBreak", kind: "switch"},
            {key: "pomodoro.autoStartNext", label: "plAutoNext", kind: "switch"},
            {key: "defaultCountdownMin", label: "plCountdownMin", kind: "number", min: 1, max: 180},
            {key: "notify", label: "plNotify", kind: "switch"},
            {key: "remindersEnabled", label: "plReminders", kind: "switch"},
            {key: "sound", label: "plSound", kind: "switch"},
            {key: "weekStart", label: "plWeekStart", kind: "select", options: [["1", "周一"], ["0", "周日"]]},
            {key: "heatmapWeeks", label: "plHeatmapWeeks", kind: "number", min: 4, max: 52},
        ];
        const PLANNER_LABELS: Record<string, [string, string]> = {
            plFocus: ["番茄专注时长(分钟)", "一个专注番茄的分钟数;完成一个番茄记一次专注统计"],
            plShort: ["短休时长(分钟)", "两个番茄之间的短休息"],
            plLong: ["长休时长(分钟)", "每完成一组番茄后的长休息"],
            plLongEvery: ["长休间隔(番茄数)", "每完成多少个番茄进入一次长休息"],
            plAutoBreak: ["自动开始休息", "番茄结束后自动进入休息倒计时"],
            plAutoNext: ["自动开始下一个番茄", "休息结束后自动开始下一个专注"],
            plCountdownMin: ["倒计时默认分钟", "计时页倒计时模式的默认时长"],
            plNotify: ["结束时系统通知", "番茄/倒计时结束弹系统通知(不只是应用内提示)"],
            plReminders: ["任务/习惯提醒", "任务的提醒时间、习惯的每日提醒到点时发系统通知(每个实体每天一次);在任务/习惯编辑表单里设置提醒时间"],
            plSound: ["结束提示音", "计时结束时播放提示音(WebAudio 合成,无资源文件)"],
            plWeekStart: ["一周起始日", "统计与日历的周起始日"],
            plHeatmapWeeks: ["热力图周数", "习惯统计热力图显示的周数"],
        };
        for (const spec of plannerSpec) {
            const [title, desc] = PLANNER_LABELS[spec.label];
            let ctl: HTMLInputElement | HTMLSelectElement;
            if (spec.kind === "switch") {
                const input = document.createElement("input");
                input.type = "checkbox";
                input.className = "b3-switch";
                ctl = input;
            } else if (spec.kind === "number") {
                const input = document.createElement("input");
                input.type = "number";
                input.className = "b3-text-field";
                if (spec.min != null) input.min = String(spec.min);
                if (spec.max != null) input.max = String(spec.max);
                ctl = input;
            } else {
                const select = document.createElement("select");
                select.className = "b3-select";
                for (const [v, label] of spec.options ?? []) {
                    const opt = document.createElement("option");
                    opt.value = v;
                    opt.textContent = label;
                    select.appendChild(opt);
                }
                ctl = select;
            }
            // 即时保存:planner 设置与宿主 config 无关,变更直接写 planner.json 并广播刷新
            ctl.addEventListener("change", () => {
                const patch: Record<string, unknown> = {};
                const topKey = spec.key.split(".")[0];
                if (spec.key.startsWith("pomodoro.")) {
                    const sub = spec.key.split(".")[1];
                    const cur = getPlannerSettings().pomodoro as unknown as Record<string, unknown>;
                    patch.pomodoro = {...cur};
                    (patch.pomodoro as Record<string, unknown>)[sub] = this.readPlannerControl(ctl, spec);
                } else {
                    patch[topKey] = this.readPlannerControl(ctl, spec);
                }
                updatePlannerSettings(this as any, patch as any);
            });
            this.plannerControls[spec.key] = ctl;
            addRow("planner", title, desc, ctl);
        }

        // 数据管理:导入/导出/示例数据/清空(沿用独立版设置对话框的数据区)
        const plannerDataBtn = document.createElement("button");
        plannerDataBtn.className = "b3-button b3-button--outline";
        plannerDataBtn.textContent = "数据管理…";
        plannerDataBtn.addEventListener("click", () => openPlannerSettingsDialog(this as any));
        addRow("planner", "数据管理", "导出/导入 planner.json、一键生成示例数据、清空全部数据;设置项的完整对话框也可在此打开", plannerDataBtn);

        // ---------- 百度网盘 ----------
        const bdPanBtn = document.createElement("button");
        bdPanBtn.className = "b3-button b3-button--outline";
        bdPanBtn.textContent = "百度网盘账号…";
        bdPanBtn.addEventListener("click", () => openBaiduPanDialog());
        addRow("baiduPan", "百度网盘", "接入方式:官方 API(推荐,开放平台 AppKey/SecretKey + 设备码授权,未过审仅能访问 /apps/应用名/ 目录)或网页 Cookie(全盘 + 同步空间,非官方)。配置后点击文件树工具栏云图标挂载网盘目录,支持浏览、编辑并保存回网盘", bdPanBtn);

        // ---------- OneDrive ----------
        const odBtn = document.createElement("button");
        odBtn.className = "b3-button b3-button--text";
        odBtn.textContent = "OneDrive 账号…";
        odBtn.addEventListener("click", () => openOneDriveDialog());
        addRow("onedrive", "OneDrive", "微软 OneDrive 接入:在 Azure 门户注册一个应用(个人类型,公共客户端流开启,权限 Files.ReadWrite.All + User.Read + offline_access;若只同步应用目录则用 Files.ReadWrite.AppFolder)拿 Client ID,设备码授权后即可在虚拟文档树挂载 OneDrive 目录,支持浏览、编辑并保存回网盘。Graph API 允许 CORS,移动端可用", odBtn);

        // OneDrive 云同步(参考 EasySync 模式:云中转,桌面/移动端同一套三方引擎)
        const odSyncBtns = document.createElement("div");
        odSyncBtns.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;";
        const odPanelBtn = document.createElement("button");
        odPanelBtn.className = "b3-button b3-button--text";
        odPanelBtn.textContent = "同步面板…";
        odPanelBtn.addEventListener("click", () => this.openOdSyncPanel());
        odSyncBtns.appendChild(odPanelBtn);
        const odRecoveryBtn = document.createElement("button");
        odRecoveryBtn.className = "b3-button b3-button--text";
        odRecoveryBtn.textContent = "同步回收站…";
        odRecoveryBtn.addEventListener("click", () => openOdRecoveryDialog(this));
        odSyncBtns.appendChild(odRecoveryBtn);
        const odSyncBtn = document.createElement("button");
        odSyncBtn.className = "b3-button b3-button--text";
        odSyncBtn.textContent = "云同步任务…";
        odSyncBtn.addEventListener("click", () => openOdSyncDialog(this));
        odSyncBtns.appendChild(odSyncBtn);
        addRow("onedrive", "云同步任务", "把选定目录与 OneDrive 远端目录按「拉取推送」方式同步:先拉取远端新增/远端修改,再推送本端新增/本端修改(基线三方比对,冲突自动留副本,绝不自动删本地;也支持仅推送/仅拉取;支持按分钟自动同步与桌面端实时监听;实时同步只负责本机改动,远端改动仍靠轮询)。与局域网同步共用同一引擎;移动端本端目录须为 /data/... 内核路径,可点「选择…」直接从笔记本目录中挑选。侧边栏「同步面板」可看每个任务的实时进度/上次结果,并直接同步或预览", odSyncBtns);

        // 同步内容：可保存多份命名配置，OneDrive / 局域网任务各自选择引用
        const initialProfiles = loadSyncProfiles(this);
        this.syncProfiles = initialProfiles.profiles;
        this.syncProfileId = initialProfiles.defaultId;
        const scopeBox = document.createElement("div");
        scopeBox.style.cssText = "display:flex;flex-direction:column;gap:8px;align-items:flex-end;max-width:620px;";

        const profileBar = document.createElement("div");
        profileBar.style.cssText = "display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;width:100%;";
        const profileSelect = document.createElement("select");
        profileSelect.className = "b3-select";
        profileSelect.style.cssText = "flex:1;min-width:180px;";
        this.syncProfileSelect = profileSelect;
        const newProfileBtn = document.createElement("button");
        newProfileBtn.className = "b3-button b3-button--outline";
        newProfileBtn.textContent = "新建";
        newProfileBtn.addEventListener("click", () => void this.addSyncProfileFromSettings());
        const renameProfileBtn = document.createElement("button");
        renameProfileBtn.className = "b3-button b3-button--text";
        renameProfileBtn.textContent = "改名";
        renameProfileBtn.addEventListener("click", () => void this.renameSyncProfileFromSettings());
        const deleteProfileBtn = document.createElement("button");
        deleteProfileBtn.className = "b3-button b3-button--text";
        deleteProfileBtn.textContent = "删除";
        deleteProfileBtn.addEventListener("click", () => void this.deleteSyncProfileFromSettings());
        profileBar.append(profileSelect, newProfileBtn, renameProfileBtn, deleteProfileBtn);
        scopeBox.appendChild(profileBar);

        const scopeChecks = document.createElement("div");
        scopeChecks.style.cssText = "display:flex;flex-wrap:wrap;gap:6px 16px;justify-content:flex-end;";
        for (const item of SYNC_SCOPE_ITEMS) {
            const label = document.createElement("label");
            label.style.cssText = "display:inline-flex;align-items:center;gap:4px;white-space:nowrap;";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.dataset.scopeKey = item.key;
            this.syncScopeInputs[item.key] = cb;
            label.appendChild(cb);
            label.appendChild(document.createTextNode(item.label));
            scopeChecks.appendChild(label);
        }
        scopeBox.appendChild(scopeChecks);

        const summaryEl = document.createElement("div");
        summaryEl.style.cssText = "font-size:12px;opacity:.6;text-align:right;";
        this.syncProfileSummaryEl = summaryEl;
        scopeBox.appendChild(summaryEl);

        profileSelect.addEventListener("change", () => {
            this.commitSyncProfileScope();
            this.syncProfileId = profileSelect.value;
            this.renderSyncProfileControls();
        });
        for (const item of SYNC_SCOPE_ITEMS) {
            this.syncScopeInputs[item.key]?.addEventListener("change", () => {
                this.commitSyncProfileScope();
                this.renderSyncProfileSummary();
            });
        }
        this.renderSyncProfileControls();

        addRow("onedrive", "同步内容（多份配置）", "可保存多份命名配置（如「完整同步」「仅笔记」「插件配置」），OneDrive 与局域网任务各自在下拉框里选择引用，互不影响；下拉中选中的一份同时作为未指定任务时的默认配置。选中某份配置后，下面的勾选项就是它的内容；只对本端目录覆盖整个工作空间或 data 根的任务生效:笔记、附件与 data 下的笔记本目录始终同步，思源配置/外观/书签/插件文件/插件数据默认不同步、勾选后才同步。本端目录已经是 data/plugins、data/storage 等子目录时不再二次过滤。", scopeBox);


        this.odSyncOnStartupInput = document.createElement("input");
        this.odSyncOnStartupInput.type = "checkbox";
        this.odSyncOnStartupInput.className = "b3-switch";
        addRow("onedrive", "启动后自动同步", "关闭时不在思源启动后 20 秒检查一轮,首次自动同步等到任务自己的间隔(如 30 分钟)之后;手动同步和实时同步不受影响。对应 EasySync 的 auto-sync-on-startup。", this.odSyncOnStartupInput);

        this.odMobileStatusInput = document.createElement("input");
        this.odMobileStatusInput.type = "checkbox";
        this.odMobileStatusInput.className = "b3-switch";
        addRow("onedrive", "移动端同步状态浮标", "默认关闭。开启后移动端右下角显示 OneDrive 同步中的小胶囊(同步中/待处理/首轮待计划/已授权状态),点击可打开同步面板;关闭后不创建浮标,不占用屏幕。仅移动端生效。", this.odMobileStatusInput);

        this.mobileKeepScreenAwakeInput = document.createElement("input");
        this.mobileKeepScreenAwakeInput.type = "checkbox";
        this.mobileKeepScreenAwakeInput.className = "b3-switch";
        addRow("onedrive", "移动端屏幕常亮", "独立开关。开启后移动端不区分是否在同步都保持屏幕常亮，绕过系统的自动息屏；同步任务运行期间插件也会自动临时常亮，结束后释放。优先走 Screen Wake Lock，WebView 不支持时用隐藏视频兜底；切到后台或手动锁屏无法保持。仅移动端生效。", this.mobileKeepScreenAwakeInput);

        this.syncHistoryKeepDaysInput = document.createElement("input");
        this.syncHistoryKeepDaysInput.type = "number";
        this.syncHistoryKeepDaysInput.min = "0";
        this.syncHistoryKeepDaysInput.step = "1";
        this.syncHistoryKeepDaysInput.className = "b3-text-field";
        this.syncHistoryKeepDaysInput.style.width = "96px";
        this.syncHistoryKeepDaysInput.placeholder = "30";
        addRow("onedrive", "同步历史保留天数", "OneDrive 与局域网共用的本机版本库（冲突副本、last-synced base、恢复版本）保留天数。默认 30 天；0 = 不按时间清理，只受下面的容量上限约束。修改后下一次写入即按新规则裁剪。", this.syncHistoryKeepDaysInput);

        this.syncHistoryMaxMBInput = document.createElement("input");
        this.syncHistoryMaxMBInput.type = "number";
        this.syncHistoryMaxMBInput.min = "1";
        this.syncHistoryMaxMBInput.step = "1";
        this.syncHistoryMaxMBInput.className = "b3-text-field";
        this.syncHistoryMaxMBInput.style.width = "96px";
        this.syncHistoryMaxMBInput.placeholder = "64";
        addRow("onedrive", "同步历史总容量上限（MB）", "本机版本库所有记录相加的容量上限，默认 64MB。超出后从最旧记录开始丢弃；磁盘紧张可调小，需要更长的恢复窗口可调大。", this.syncHistoryMaxMBInput);

        this.syncHistoryMaxEntryMBInput = document.createElement("input");
        this.syncHistoryMaxEntryMBInput.type = "number";
        this.syncHistoryMaxEntryMBInput.min = "1";
        this.syncHistoryMaxEntryMBInput.step = "1";
        this.syncHistoryMaxEntryMBInput.className = "b3-text-field";
        this.syncHistoryMaxEntryMBInput.style.width = "96px";
        this.syncHistoryMaxEntryMBInput.placeholder = "8";
        addRow("onedrive", "单条历史内容上限（MB）", "单个文件版本最多存多大内容，默认 8MB。超过该值的文件不进入版本库（仍可正常同步，只是无法从本机历史恢复）。", this.syncHistoryMaxEntryMBInput);

        this.syncIgnorePathInput = document.createElement("input");
        this.syncIgnorePathInput.className = "b3-text-field";
        this.syncIgnorePathInput.type = "text";
        this.syncIgnorePathInput.placeholder = "data/external(留空 = 关闭)";
        addRow("onedrive", "桌面端同步忽略路径", "所有桌面端同步任务(OneDrive/局域网/WebDAV/S3/Dropbox/Google Drive)默认跳过此路径,不需要再写任务黑名单。填工作空间相对路径,默认 data/external;也可填 /data/... 内核路径或系统绝对路径;留空关闭。移动端任务不受影响,以 /data/external 为本端根仍可正常拉取。", this.syncIgnorePathInput);

        // WebDAV 同步(sync-engine 的 WebDAV 后端)
        const wdSyncBtn = document.createElement("button");
        wdSyncBtn.className = "b3-button b3-button--text";
        wdSyncBtn.textContent = "WebDAV 同步任务…";
        wdSyncBtn.addEventListener("click", () => openWebdavSyncDialog(this));
        addRow("onedrive", "WebDAV 同步", "把本端目录与任意标准 WebDAV 根目录双向/仅推送/仅拉取同步(Nextcloud、ownCloud、坚果云、群晖等);使用 Basic 认证与 PROPFIND/GET/PUT/MKCOL/DELETE,支持白/黑名单正则、按分钟自动同步,复用同一套三方基线与冲突副本策略;桌面端可用,密码明文存插件配置,建议使用应用专用密码", wdSyncBtn);

        // S3 同步(sync-engine 的 S3 后端)
        const s3SyncBtn = document.createElement("button");
        s3SyncBtn.className = "b3-button b3-button--text";
        s3SyncBtn.textContent = "S3 同步任务…";
        s3SyncBtn.addEventListener("click", () => openS3SyncDialog(this));
        addRow("onedrive", "S3 同步", "把本端目录与 S3 / S3 兼容对象存储双向/仅推送/仅拉取同步(AWS S3、MinIO、R2、OSS/COS 的 S3 兼容端点);AWS Signature V4 + Access Key/Secret,支持 Path-style、前缀、白/黑名单正则与按分钟自动同步,复用同一套三方基线与冲突副本策略;对象存储无目录,空目录不同步;桌面端可用", s3SyncBtn);

        // Dropbox 同步(sync-engine 的 Dropbox 后端)
        const dbSyncBtn = document.createElement("button");
        dbSyncBtn.className = "b3-button b3-button--text";
        dbSyncBtn.textContent = "Dropbox 同步任务…";
        dbSyncBtn.addEventListener("click", () => openDropboxSyncDialog(this));
        addRow("onedrive", "Dropbox 同步", "把本端目录与 Dropbox 内指定目录双向/仅推送/仅拉取同步;支持直接粘贴 Access Token,或 Refresh Token + App Key/Secret 自动续期;使用 list_folder/download/upload/delete_v2,支持白/黑名单正则与按分钟自动同步,复用同一套三方基线与冲突副本策略;对象路径不区分大小写,空目录不同步;桌面端可用", dbSyncBtn);

        // Google Drive 同步(sync-engine 的 Google Drive 后端)
        const gdSyncBtn = document.createElement("button");
        gdSyncBtn.className = "b3-button b3-button--text";
        gdSyncBtn.textContent = "Google Drive 同步任务…";
        gdSyncBtn.addEventListener("click", () => openGdriveSyncDialog(this));
        addRow("onedrive", "Google Drive 同步", "把本端目录与 Google Drive 指定文件夹双向/仅推送/仅拉取同步;支持 Access Token,或 Refresh Token + Client ID/Secret 自动续期;使用 Drive v3 files.list/get/create/update/delete,文件夹按需创建,Google 原生文档不同步;支持白/黑名单正则与按分钟自动同步,复用同一套三方基线与冲突副本策略;内置文件夹选择器（浏览/新建子文件夹）、429/5xx 重试、appProperties 稳定路径、Changes 游标与远端锁;「文件」视图内嵌 Google Drive 浏览器可对比状态/下载导出/上传/立即同步;桌面端可用", gdSyncBtn);

        // Self-hosted LiveSync(CouchDB 远程同步，参考 my obsidian livesync 模块)
        const lsSyncBtn = document.createElement("button");
        lsSyncBtn.className = "b3-button b3-button--text";
        lsSyncBtn.textContent = "LiveSync 设置…";
        lsSyncBtn.addEventListener("click", () => void openLivesyncDialog(this));
        addRow("onedrive", "Self-hosted LiveSync（CouchDB）", "直接连接自建 CouchDB 兼容服务做多设备远程同步：自动建库、Basic/Bearer 认证、双向/仅推送/仅拉取、路径/正则过滤与单文件上限（始终排除 .sy）、可选 AES-256-GCM 端到端加密、keep-both/prefer-local/prefer-remote/manual 冲突处理与冲突副本、覆盖/删除前自动保存历史版本并可恢复、Setup URI 导入导出、自动轮询与实时文件监听、同步报告/日志与诊断；状态和历史保存在库外存储目录 livesync 下", lsSyncBtn);

        // ---------- Outlook 邮箱 ----------
        const omBtn = document.createElement("button");
        omBtn.className = "b3-button b3-button--text";
        omBtn.textContent = "Outlook 邮箱…";
        omBtn.addEventListener("click", () => openOutlookMailDialog());
        addRow("outlookMail", "Outlook 邮箱", "微软 Outlook/Office 邮箱挂载:与 OneDrive 共用同一个 Azure 应用(需额外添加 Mail.ReadWrite 委托权限),设备码授权后挂载到虚拟文档树。只读:邮件以 .md 呈现(附件在 .files/),不支持在插件里改邮件。QQ/网易/Gmail 走 IMAP/OAuth 体系暂未接入", omBtn);

        // ---------- IMAP 邮箱(QQ/网易)----------
        const imBtn = document.createElement("button");
        imBtn.className = "b3-button b3-button--text";
        imBtn.textContent = "IMAP 邮箱(QQ/网易)…";
        imBtn.addEventListener("click", () => openImapMailDialog());
        addRow("imapMail", "IMAP 邮箱(QQ/网易)", "QQ 邮箱/网易 163/126 的 IMAP 挂载(桌面端专用):开启服务的 IMAP/SMTP 后拿授权码登录,只读浏览邮件(邮件为 .md,附件在 .files/)。移动端 webview 无 TCP 能力不支持", imBtn);

        // ---------- Git 仓库 ----------
        const gitRepoBtn = document.createElement("button");
        gitRepoBtn.className = "b3-button b3-button--outline";
        gitRepoBtn.textContent = "Git 仓库令牌…";
        gitRepoBtn.addEventListener("click", () => openGitRepoDialog({title: "Git 仓库(GitHub / Gitee)"}));
        addRow("gitRepo", "Git 仓库", "把 GitHub / Gitee 仓库的某个分支挂进虚拟文档树:可浏览、编辑,保存即提交回该分支(新建/删除/改名同样提交)。公开仓库不填令牌也能浏览(匿名 60 次/小时),私有仓库与写回提交需要令牌。在文件树空白处右键 →「挂载 GitHub 仓库 / 挂载 Gitee 仓库」", gitRepoBtn);

        // Git 自动备份 / 启动拉取(obsidian-git automatic routines 等价)
        this.gitAutoBackupMinutesInput = document.createElement("input");
        this.gitAutoBackupMinutesInput.type = "number";
        this.gitAutoBackupMinutesInput.min = "0";
        this.gitAutoBackupMinutesInput.step = "1";
        this.gitAutoBackupMinutesInput.className = "b3-text-field";
        this.gitAutoBackupMinutesInput.style.width = "120px";
        this.gitAutoBackupMinutesInput.placeholder = "0 = 关闭";
        addRow("gitRepo", "Git 自动备份间隔（分钟）", "定时执行 commit-and-sync:暂存全部改动 → 有改动才提交 → 有远端则 pull --rebase 后 push；填 0 关闭。多窗口通过租约互斥，同一时刻只有一个窗口执行；可在命令面板用「Git: 暂停/恢复自动例程」临时暂停", this.gitAutoBackupMinutesInput);

        this.gitAutoBackupRootInput = document.createElement("input");
        this.gitAutoBackupRootInput.type = "text";
        this.gitAutoBackupRootInput.className = "b3-text-field";
        this.gitAutoBackupRootInput.style.width = "360px";
        this.gitAutoBackupRootInput.placeholder = "留空 = 当前思源工作空间";
        addRow("gitRepo", "Git 自动备份仓库路径", "要自动提交的本地 Git 仓库路径（留空则使用当前思源工作空间根目录；支持 /data/... 内核路径）。仓库没配置远端时只做本地提交；配置了远端会执行 pull --rebase + push", this.gitAutoBackupRootInput);

        this.gitAutoBackupMessageInput = document.createElement("input");
        this.gitAutoBackupMessageInput.type = "text";
        this.gitAutoBackupMessageInput.className = "b3-text-field";
        this.gitAutoBackupMessageInput.style.width = "360px";
        this.gitAutoBackupMessageInput.placeholder = "vault backup: {{date}} {{time}}";
        addRow("gitRepo", "自动备份提交信息", "提交信息模板，支持 {{date}}（YYYY-MM-DD）、{{time}}（HH:mm:ss）、{{datetime}}、{{hostname}}（本机主机名）、{{numFiles}}（变更文件数）、{{files}}（变更文件路径列表）；留空使用默认模板", this.gitAutoBackupMessageInput);

        this.gitAutoPullStartupInput = document.createElement("input");
        this.gitAutoPullStartupInput.type = "checkbox";
        this.gitAutoPullStartupInput.className = "b3-switch";
        addRow("gitRepo", "启动时自动拉取", "插件启动约 12 秒后对上述仓库执行 git pull --rebase；没有远端/跟踪分支时静默跳过，失败会在右上角提示", this.gitAutoPullStartupInput);

        this.gitUpdateSubmodulesInput = document.createElement("input");
        this.gitUpdateSubmodulesInput.type = "checkbox";
        this.gitUpdateSubmodulesInput.className = "b3-switch";
        addRow("gitRepo", "提交并同步 / 拉取时更新子模块", "桌面端 opt-in：commit-and-sync 与拉取会先执行 git submodule update --remote --merge --recursive 更新子模块；推送时会先推送本地领先且有跟踪分支的子模块，再推送主仓库；子模块未配置跟踪分支时不会推送。Git 面板也会显示子模块列表与更新按钮", this.gitUpdateSubmodulesInput);

        this.gitSubmoduleRecurseCheckoutInput = document.createElement("input");
        this.gitSubmoduleRecurseCheckoutInput.type = "checkbox";
        this.gitSubmoduleRecurseCheckoutInput.className = "b3-switch";
        addRow("gitRepo", "切换分支时递归切换子模块", "开启「提交并同步 / 拉取时更新子模块」后生效：在主仓库切换已有分支时，若子模块本地也存在同名分支则一并切换；子模块没有同名分支时保持当前检出", this.gitSubmoduleRecurseCheckoutInput);

        this.gitLimitToVaultInput = document.createElement("input");
        this.gitLimitToVaultInput.type = "checkbox";
        this.gitLimitToVaultInput.className = "b3-switch";
        addRow("gitRepo", "文件操作限制在当前库（工作空间）", "当工作空间只是 Git 仓库的子目录时，状态、暂存/取消暂存、丢弃、提交全部与子模块更新只作用于当前库范围内；仓库历史与远端操作仍针对整个仓库。工作空间等于仓库根或不在仓库内时自动按整仓库处理", this.gitLimitToVaultInput);

        const makeGitConflictColorInput = (value: string, placeholder: string): HTMLInputElement => {
            const input = document.createElement("input");
            input.type = "text";
            input.className = "b3-text-field";
            input.style.width = "120px";
            input.placeholder = placeholder;
            input.value = value;
            return input;
        };
        this.gitConflictOursColorInput = makeGitConflictColorInput(
            this.config?.gitConflictOursColor || GIT_CONFLICT_DEFAULT_COLORS.ours,
            GIT_CONFLICT_DEFAULT_COLORS.ours,
        );
        addRow("gitRepo", "冲突标记颜色：本地（ours）", "obsidian-git 合并冲突配色：本地/保留侧标记与行背景色，写入 CSS 变量 --git-conflict-ours（行背景 --git-conflict-ours-bg）；支持 #hex / rgb() / hsl() / CSS 颜色名，外部主题可覆盖同名变量", this.gitConflictOursColorInput);
        this.gitConflictBaseColorInput = makeGitConflictColorInput(
            this.config?.gitConflictBaseColor || GIT_CONFLICT_DEFAULT_COLORS.base,
            GIT_CONFLICT_DEFAULT_COLORS.base,
        );
        addRow("gitRepo", "冲突标记颜色：共同祖先（base）", "obsidian-git 三窗格/冲突块共同祖先配色，写入 CSS 变量 --git-conflict-base 与 --git-conflict-base-bg；留空或非法值回退默认 #6d4c41", this.gitConflictBaseColorInput);
        this.gitConflictTheirsColorInput = makeGitConflictColorInput(
            this.config?.gitConflictTheirsColor || GIT_CONFLICT_DEFAULT_COLORS.theirs,
            GIT_CONFLICT_DEFAULT_COLORS.theirs,
        );
        addRow("gitRepo", "冲突标记颜色：传入（theirs）", "obsidian-git 合并冲突传入/对方侧配色，写入 CSS 变量 --git-conflict-theirs 与 --git-conflict-theirs-bg；留空或非法值回退默认 #1565c0", this.gitConflictTheirsColorInput);

        const gitAutoNowBtn = document.createElement("button");
        gitAutoNowBtn.className = "b3-button b3-button--outline";
        gitAutoNowBtn.textContent = "立即备份并同步";
        gitAutoNowBtn.addEventListener("click", () => {
            void runGitAutoBackup(this as any, {respectPause: false});
        });
        addRow("gitRepo", "立即执行一次备份", "手动执行一次 commit-and-sync（与自动备份同一套逻辑，忽略暂停状态与间隔）", gitAutoNowBtn);

        // ---------- 插件库 ----------
        // 库内条目是指向外部真实路径的正向链接,库内与外部是同一份数据:
        // 取消同步永远只摘链接,这里选的是「顺带怎么处理已绑定的 Git 远端」。
        this.libraryUnlinkModeSelect = document.createElement("select");
        this.libraryUnlinkModeSelect.className = "b3-select";
        this.libraryUnlinkModeSelect.innerHTML = `
            <option value="push">先推送本地改动到远端,再解绑(推荐)</option>
            <option value="keep">直接解绑,远端保持原样</option>
            <option value="deleteRemote">解绑并在远端删除该条目(外部文件仍保留)</option>`;
        addRow("library", "取消同步:远端处理方式", "在插件库里右键条目选「取消同步」时,只移除库内链接,外部文件与文件夹一个字节都不动。这里决定已绑定的 Git 远端仓库怎么处理:先推送(不丢改动)、原样保留,或在远端提交一次删除(仍可从 Git 历史恢复)。未绑定远端的条目不受此设置影响", this.libraryUnlinkModeSelect);

        // ---------- 文件树 ----------
        // 搜索最大文件大小
        this.searchMaxSizeInput = document.createElement("input");
        this.searchMaxSizeInput.className = "b3-text-field";
        this.searchMaxSizeInput.type = "number";
        this.searchMaxSizeInput.min = "100";
        this.searchMaxSizeInput.max = "10240";
        addRow("fileTree", "搜索最大文件大小(KB)", "超过此大小的文件不参与搜索", this.searchMaxSizeInput);

        // 路径权重规则：快速切换 + [[: 双链补全共用，逐行 `权重:正则`
        this.searchWeightRulesInput = document.createElement("textarea");
        this.searchWeightRulesInput.className = "b3-text-field fn__block";
        this.searchWeightRulesInput.rows = 3;
        this.searchWeightRulesInput.placeholder = "10:^Important/\n5:^Journal/";
        this.searchWeightRulesInput.style.minWidth = "280px";
        this.searchWeightRulesInput.style.fontFamily = "var(--b3-font-family-code)";
        this.searchWeightRulesInput.style.resize = "vertical";
        addRow("fileTree", "搜索路径权重", "逐行一条 `权重:正则`，例如 `10:^Important/`；路径命中第一条规则生效，权重越大越靠前。作用于快速切换结果和思源文档里的 [[: 双链补全；留空关闭", this.searchWeightRulesInput);

        // 本地搜索服务地址:全局搜索面板的「Everything」「AnyTXT」两个范围用
        this.searchEverythingUrlInput = document.createElement("input");
        this.searchEverythingUrlInput.className = "b3-text-field";
        this.searchEverythingUrlInput.type = "text";
        this.searchEverythingUrlInput.placeholder = "http://127.0.0.1:80";
        addRow("fileTree", "Everything 服务地址", "全局搜索范围「Everything」连接的 voidtools Everything HTTP 服务,全盘秒搜文件名。需在 Everything「工具→选项→HTTP 服务器」中启用(默认关闭,端口默认 80)", this.searchEverythingUrlInput);

        this.searchAnytxtUrlInput = document.createElement("input");
        this.searchAnytxtUrlInput.className = "b3-text-field";
        this.searchAnytxtUrlInput.type = "text";
        this.searchAnytxtUrlInput.placeholder = "http://127.0.0.1:9920";
        addRow("fileTree", "AnyTXT 服务地址", "全局搜索范围「AnyTXT」连接的 AnyTXT Searcher 内建 SDK 服务(JSON-RPC),全盘全文搜索。桌面端保持 AnyTXT 运行即可;刚启动还在建索引时可能搜不到东西", this.searchAnytxtUrlInput);

        // 统一搜索行为（对齐 Obsidian Omnisearch 的行为/索引/权重设置）
        this.searchDownrankFoldersInput = document.createElement("input");
        this.searchDownrankFoldersInput.className = "b3-text-field";
        this.searchDownrankFoldersInput.type = "text";
        this.searchDownrankFoldersInput.placeholder = "archive,templates/drafts";
        addRow("fileTree", "降权目录", "逗号分隔的目录名或路径段(如 archive,templates/drafts)。命中的统一搜索结果仍会返回只是排序靠后;留空关闭", this.searchDownrankFoldersInput);

        this.searchRecencyBoostSelect = document.createElement("select");
        this.searchRecencyBoostSelect.className = "b3-select";
        this.searchRecencyBoostSelect.innerHTML = `<option value="off">关闭</option><option value="day">24 小时内</option><option value="week">7 天内</option><option value="month">30 天内</option>`;
        addRow("fileTree", "最近修改加权", "在选定时间窗内修改过的文件在统一搜索中加分(对齐 Omnisearch 的 Recency boost);off 关闭", this.searchRecencyBoostSelect);

        this.searchFuzzinessSelect = document.createElement("select");
        this.searchFuzzinessSelect.className = "b3-select";
        this.searchFuzzinessSelect.innerHTML = `<option value="0">精确</option><option value="1">轻度(1 个编辑距离)</option><option value="2">宽松(最多 2 个)</option>`;
        addRow("fileTree", "文件名模糊程度", "统一搜索中文件名/标题匹配允许的拼写误差;0 等价于精确子串,数值越大召回越多但噪音也更多", this.searchFuzzinessSelect);

        const makeSearchCheck = (id: string): HTMLInputElement => {
            const chk = document.createElement("input");
            chk.type = "checkbox";
            chk.className = "b3-switch fn__flex-center";
            chk.id = id;
            return chk;
        };
        this.searchIgnoreDiacriticsInput = makeSearchCheck("syfe-set-search-diacritics");
        addRow("fileTree", "忽略变音符号", "搜索时把 café 与 cafe、naïve 与 naive 视为等价", this.searchIgnoreDiacriticsInput);

        this.searchShowPreviousResultsInput = makeSearchCheck("syfe-set-search-prev");
        addRow("fileTree", "打开时回填上次查询", "打开统一搜索面板且没有初始关键词时,自动填入最近一次查询并执行(对齐 Omnisearch 的 Show previous query results)", this.searchShowPreviousResultsInput);

        this.searchVimNavigationInput = makeSearchCheck("syfe-set-search-vim");
        addRow("fileTree", "Vim 风格结果导航", "统一搜索与快速切换中除方向键外,可用 Ctrl+J/N 移到下一条、Ctrl+K/P 移到上一条;Enter 打开当前高亮结果", this.searchVimNavigationInput);

        this.searchHighlightMatchesInput = makeSearchCheck("syfe-set-search-hl");
        addRow("fileTree", "高亮匹配词", "在统一搜索结果的标题、路径与摘要中用高亮标出查询词", this.searchHighlightMatchesInput);

        this.searchShowExcerptInput = makeSearchCheck("syfe-set-search-excerpt");
        addRow("fileTree", "显示内容摘要", "在统一搜索结果中显示命中位置的正文摘要;关闭后只显示标题与路径", this.searchShowExcerptInput);

        const unifiedSearchBtn = document.createElement("button");
        unifiedSearchBtn.className = "b3-button b3-button--outline";
        unifiedSearchBtn.textContent = "打开统一搜索…";
        unifiedSearchBtn.addEventListener("click", () => void openUnifiedSearchDialog(this));
        addRow("fileTree", "统一搜索", "同一个输入框并行查本地文件（全部类型）、Everything 文件名、AnyTXT 全文，结果按统一权重融合并带来源标记；支持 file:/title:/path:/ext:/tag:/content:/backlink: 语法、-排除项、\"精确短语\"、.ext 简写、搜索历史与固定查询，单源失败不影响其他来源", unifiedSearchBtn);

        // 外部存储根目录（参考 my obsidian 的「库外存储根目录」）：统一搜索索引等库外数据落在这里
        {
            const wrap = document.createElement("div");
            wrap.style.display = "flex";
            wrap.style.alignItems = "center";
            wrap.style.gap = "6px";
            this.externalStorageRootInput = document.createElement("input");
            this.externalStorageRootInput.className = "b3-text-field";
            this.externalStorageRootInput.type = "text";
            this.externalStorageRootInput.style.width = "240px";
            this.externalStorageRootInput.placeholder = `${DEFAULT_EXTERNAL_STORAGE_ROOT}（留空默认）`;
            const pickBtn = document.createElement("button");
            pickBtn.type = "button";
            pickBtn.className = "b3-button b3-button--outline";
            pickBtn.textContent = "选择…";
            pickBtn.addEventListener("click", async () => {
                const picked = await showOpenDialog({
                    properties: ["openDirectory"],
                    title: "选择外部存储根目录",
                    defaultPath: this.externalStorageRootInput?.value.trim() || DEFAULT_EXTERNAL_STORAGE_ROOT,
                });
                if (picked && this.externalStorageRootInput) {
                    this.externalStorageRootInput.value = picked.replace(/\\/g, "/");
                }
            });
            const rebuildIndexBtn = document.createElement("button");
            rebuildIndexBtn.type = "button";
            rebuildIndexBtn.className = "b3-button b3-button--outline";
            rebuildIndexBtn.textContent = "重建索引";
            rebuildIndexBtn.title = "清空 SQLite FTS5 索引后由后台服务重新扫描并提取正文（在后台进行，不阻塞界面）";
            rebuildIndexBtn.addEventListener("click", async () => {
                rebuildIndexBtn.disabled = true;
                try {
                    const roots = daemonScanRoots();
                    if (!roots?.length) throw new Error("拿不到可扫描的本地根目录");
                    const res = await daemonRpc<any>("/unified-index/rebuild", {
                        storageRoot: (this.externalStorageRootInput?.value || "").trim(),
                        roots,
                        filter: getIndexFilterText(),
                        maxBytes: Math.max(1024, Number(this.config?.searchMaxFileSize) || 1024 * 1024),
                        maxFiles: 12000,
                    }, {timeoutMs: 120000});
                    if (!res?.ok) throw new Error(res?.error || "后台服务不支持 SQLite 索引");
                    showMessage("已开始后台重建统一搜索索引（SQLite FTS5）", 3000, "info");
                } catch (e) {
                    showMessage(`重建索引失败：${(e as Error)?.message || e}`, 3500, "error");
                } finally {
                    rebuildIndexBtn.disabled = false;
                }
            });
            wrap.appendChild(this.externalStorageRootInput);
            wrap.appendChild(pickBtn);
            wrap.appendChild(rebuildIndexBtn);
            addRow(
                "fileTree",
                "外部存储根目录",
                `所有库外运行态数据与缓存统一存放在 <此目录>/<工作空间名>/<功能文件夹>,不同工作空间隔离:unified-index(统一搜索 SQLite FTS5 索引)、save-control-versions(本地版本历史)、scrolling(阅读位置)、extensions(浏览器扩展)、lan-vault-sync / onedrive-sync(同步运行态与历史快照)、command-palette、runtime-state、.vt(插件回收站);桌面端自动把旧位置数据迁移过来。留空 = ${DEFAULT_EXTERNAL_STORAGE_ROOT};删除 unified-index 或点「重建索引」即可重建`,
                wrap,
            );
        }

        // 文件树根目录
        this.fileTreeRootInput = document.createElement("input");
        this.fileTreeRootInput.className = "b3-text-field";
        this.fileTreeRootInput.type = "text";
        this.fileTreeRootInput.placeholder = "/data 或 E:\\HOME\\BaiduSyncdisk";
        addRow("fileTree", "文件树根目录", "文件管理器 Dock 默认打开的目录路径。思源工作空间内填 /data 或 /data/public;工作空间外填系统绝对路径(如 E:\\HOME\\BaiduSyncdisk,仅桌面端支持)", this.fileTreeRootInput);

        // 删除方式:回收站二选一(没有"直接删除";环境不支持时删除会中止并提示)
        this.deleteModeSelect = document.createElement("select");
        this.deleteModeSelect.className = "b3-select";
        this.deleteModeSelect.innerHTML = `
            <option value="plugin">插件回收站(推荐,可一键恢复)</option>
            <option value="system">系统回收站</option>`;
        addRow("fileTree", "删除方式", "文件/文件夹删除时移入对应回收站:插件回收站按原路径镜像存放(桌面端默认 <外部存储根目录>/<工作空间名>/.vt,旧版 .siyuan/virtual-tree-trash 自动迁移;移动端仍在工作空间内),可随时恢复;系统回收站由操作系统管理。百度网盘文件始终走网盘删除(由网盘回收站兜底)", this.deleteModeSelect);

        // 回收站管理入口:查看/恢复/彻底删除/清空
        const trashManageBtn = document.createElement("button");
        trashManageBtn.className = "b3-button b3-button--outline";
        trashManageBtn.textContent = "打开回收站…";
        trashManageBtn.addEventListener("click", () => {
            openTrashDialog(this as any);
        });
        addRow("fileTree", "回收站", "查看插件回收站内容,可恢复到原位置、彻底删除或清空;删除方式为「系统回收站」时请到系统回收站里恢复", trashManageBtn);

        // ---------- 终端 ----------
        this.terminalBackendSelect = document.createElement("select");
        this.terminalBackendSelect.className = "b3-select";
        this.terminalBackendSelect.innerHTML = `
            <option value="auto">自动(推荐)</option>
            <option value="builtin">内置(开箱即用)</option>
            <option value="server">外部服务(完整 PTY)</option>`;
        addRow("terminal", "终端后端", "内置:直接在思源中启动 shell,无需额外服务(不支持 vim/htop 等全屏交互程序)。外部服务:需启动 scripts/start-terminal.bat,支持完整 PTY 交互。自动:桌面端优先内置", this.terminalBackendSelect);

        this.terminalServerUrlInput = document.createElement("input");
        this.terminalServerUrlInput.className = "b3-text-field";
        this.terminalServerUrlInput.type = "text";
        this.terminalServerUrlInput.placeholder = "ws://127.0.0.1:9800";
        addRow("terminal", "终端服务地址", "仅「外部服务」模式需要。需先启动服务:双击 scripts/start-terminal.bat 或运行 node scripts/terminal-server.js", this.terminalServerUrlInput);

        this.siyuanWorkspacePathInput = document.createElement("input");
        this.siyuanWorkspacePathInput.className = "b3-text-field";
        this.siyuanWorkspacePathInput.type = "text";
        this.siyuanWorkspacePathInput.placeholder = "留空则自动检测";
        addRow("terminal", "思源工作空间路径", "思源工作空间在文件系统中的绝对路径,用于将终端工作目录从 /data/... 转换为系统路径。留空则自动从思源配置获取", this.siyuanWorkspacePathInput);

        this.terminalShellSelect = document.createElement("select");
        this.terminalShellSelect.className = "b3-select";
        this.terminalShellSelect.innerHTML = `
            <option value="auto">自动检测</option>
            <option value="pwsh">PowerShell 7</option>
            <option value="powershell">Windows PowerShell</option>
            <option value="cmd">命令提示符 (cmd)</option>
            <option value="bash">Git Bash</option>`;
        addRow("terminal", "终端 Shell", "集成终端使用的 shell 程序,需重启终端 Tab 后生效", this.terminalShellSelect);

        this.terminalShowStatusBarInput = document.createElement("input");
        this.terminalShowStatusBarInput.type = "checkbox";
        this.terminalShowStatusBarInput.className = "b3-switch";
        addRow("terminal", "显示终端状态栏", "终端顶部的「目录 / 已连接 / PTY / 重启按钮」一行,默认隐藏以腾出终端空间;改动立即对已打开的终端生效。隐藏后重启按钮也不可用,关闭页签重开即可重启", this.terminalShowStatusBarInput);

        const terminalProfilesBtn = document.createElement("button");
        terminalProfilesBtn.className = "b3-button b3-button--outline";
        terminalProfilesBtn.textContent = "管理终端配置…";
        terminalProfilesBtn.addEventListener("click", () => {
            void openTerminalProfileDialog(this as any, () => applyTerminalAppearance(this as any));
        });
        addRow("terminal", "终端配置档案", "为不同项目保存多套 shell、工作目录、启动参数、环境变量、字体与配色配置；可在命令面板「按配置打开终端」或底部终端「+」菜单中直接选用", terminalProfilesBtn);

        const terminalPickerBtn = document.createElement("button");
        terminalPickerBtn.className = "b3-button b3-button--outline";
        terminalPickerBtn.textContent = "按配置打开终端…";
        terminalPickerBtn.addEventListener("click", () => {
            void openTerminalProfilePicker(this as any);
        });
        addRow("terminal", "打开配置终端", "选择一份终端配置档案立即打开终端页签并应用其外观", terminalPickerBtn);

        this.terminalFontSizeInput = document.createElement("input");
        this.terminalFontSizeInput.className = "b3-text-field";
        this.terminalFontSizeInput.type = "number";
        this.terminalFontSizeInput.min = "8";
        this.terminalFontSizeInput.max = "48";
        addRow("terminal", "终端字号", "终端字体大小，默认 14；在配置档案中单独设置时可覆盖", this.terminalFontSizeInput);

        this.terminalFontFamilyInput = document.createElement("input");
        this.terminalFontFamilyInput.className = "b3-text-field";
        this.terminalFontFamilyInput.type = "text";
        this.terminalFontFamilyInput.placeholder = "Menlo, Consolas, 'Courier New', monospace";
        addRow("terminal", "终端字体", "CSS font-family 值，改动立即对已打开终端生效", this.terminalFontFamilyInput);

        this.terminalCursorStyleSelect = document.createElement("select");
        this.terminalCursorStyleSelect.className = "b3-select";
        this.terminalCursorStyleSelect.innerHTML = `
            <option value="block">方块</option>
            <option value="underline">下划线</option>
            <option value="bar">竖线</option>`;
        addRow("terminal", "终端光标样式", "终端光标形状", this.terminalCursorStyleSelect);

        this.terminalCursorBlinkInput = document.createElement("input");
        this.terminalCursorBlinkInput.type = "checkbox";
        this.terminalCursorBlinkInput.className = "b3-switch";
        addRow("terminal", "终端光标闪烁", "是否让终端光标闪烁", this.terminalCursorBlinkInput);

        this.terminalScrollbackInput = document.createElement("input");
        this.terminalScrollbackInput.className = "b3-text-field";
        this.terminalScrollbackInput.type = "number";
        this.terminalScrollbackInput.min = "100";
        this.terminalScrollbackInput.max = "100000";
        addRow("terminal", "终端回滚行数", "终端保留的历史滚动缓冲区行数，默认 5000", this.terminalScrollbackInput);

        this.terminalThemeSelect = document.createElement("select");
        this.terminalThemeSelect.className = "b3-select";
        this.terminalThemeSelect.innerHTML = `
            <option value="dark">深色（默认）</option>
            <option value="light">浅色</option>
            <option value="solarized">Solarized Dark</option>
            <option value="contrast">高对比度</option>`;
        addRow("terminal", "终端配色", "终端 ANSI 配色主题，改动立即对已打开终端生效", this.terminalThemeSelect);

        this.terminalRestoreHistoryInput = document.createElement("input");
        this.terminalRestoreHistoryInput.type = "checkbox";
        this.terminalRestoreHistoryInput.className = "b3-switch";
        addRow("terminal", "保存并恢复终端历史", "关闭或重开同一配置/目录的终端时自动恢复上次回滚缓冲区文本；可在终端内右键保存历史为文件", this.terminalRestoreHistoryInput);

        this.terminalShowTitlePrefixInput = document.createElement("input");
        this.terminalShowTitlePrefixInput.type = "checkbox";
        this.terminalShowTitlePrefixInput.className = "b3-switch";
        addRow("terminal", "页签标题加「终端: 」前缀", "对齐参考 terminal 的 showTerminalTabPrefix：终端页签标题显示为「终端: 名称」而非仅名称；保存后立即对所有已打开终端生效", this.terminalShowTitlePrefixInput);

        this.terminalRightClickSelect = document.createElement("select");
        this.terminalRightClickSelect.className = "b3-select";
        this.terminalRightClickSelect.innerHTML = `
            <option value="default">显示上下文菜单（默认）</option>
            <option value="copyPaste">有选中则复制，否则粘贴</option>
            <option value="paste">仅粘贴</option>
            <option value="nothing">不响应右键</option>`;
        addRow("terminal", "终端右键行为", "对齐参考 terminal 的 rightClickAction；默认保留插件的终端右键菜单（查找/复制/粘贴/重命名/清空/重启/保存历史）", this.terminalRightClickSelect);

        const terminalKeymapsBtn = document.createElement("button");
        terminalKeymapsBtn.className = "b3-button b3-button--outline";
        terminalKeymapsBtn.textContent = "管理终端按键映射…";
        terminalKeymapsBtn.addEventListener("click", () => {
            void openTerminalKeymapDialog(
                () => getEffectiveTerminalKeymaps(this.config.terminalKeymaps),
                async (list) => {
                    this.config.terminalKeymaps = sanitizeTerminalKeymaps(list);
                    await saveConfig(this as any, this.config);
                },
            );
        });
        addRow("terminal", "终端按键映射", "对齐参考 terminal 的 keymappings：按平台配置按键组合→忽略/交给终端/滚动/发送 ESC 序列/十六进制字节/文本；内置 Shift+Enter→ESC CR 与 macOS Natural Text Editing 默认映射；可在终端中按 Ctrl+Shift+K 清空", terminalKeymapsBtn);

        // ---------- 外观 ----------
        this.colorThemeSelect = document.createElement("select");
        this.colorThemeSelect.className = "b3-select";
        this.colorThemeSelect.innerHTML = `<option value="">自动(优先扩展主题)</option>`;
        addRow("appearance", "代码主题", "Monaco 编辑器配色主题。安装主题类扩展(如 One Light)后可在此选择,保存后立即生效", this.colorThemeSelect);

        this.iconThemeSelect = document.createElement("select");
        this.iconThemeSelect.className = "b3-select";
        this.iconThemeSelect.innerHTML = `<option value="">自动(优先扩展主题，无则内置 Material)</option>`;
        addRow("appearance", "图标主题", "文件树与 Tab 的文件/文件夹图标。安装图标类扩展后可在此选择，也可使用内置 Material Icon Theme；保存后立即生效", this.iconThemeSelect);

        const materialIconBtn = document.createElement("button");
        materialIconBtn.className = "b3-button b3-button--outline";
        materialIconBtn.textContent = "Material 文件图标…";
        materialIconBtn.addEventListener("click", () => openMaterialIconDialog(this as any));
        addRow("appearance", "Material 文件图标", "Obsidian material-icon-theme 按功能合入：内置 1126 个 Material 图标并跟随明暗配色；可分别控制文件/文件夹/标签页图标，自定义扩展名规则与图标选择器，设置保存在 material-icon-theme.json", materialIconBtn);

        // 顶栏「扩展市场」图标显隐
        this.marketTopBarIconInput = document.createElement("input");
        this.marketTopBarIconInput.type = "checkbox";
        this.marketTopBarIconInput.className = "b3-switch";
        addRow("appearance", "顶栏「扩展市场」图标", "顶栏右侧的拼图图标,点击打开扩展市场;隐藏后仍可用命令面板或快捷键 ⇧⌘E 打开,保存后立即生效", this.marketTopBarIconInput);

        const dockOrganizerBtn = document.createElement("button");
        dockOrganizerBtn.className = "b3-button b3-button--outline";
        dockOrganizerBtn.textContent = "管理停靠栏图标…";
        dockOrganizerBtn.addEventListener("click", () => openDockOrganizerDialog(this as any));
        addRow("appearance", "停靠栏整理", "从 Obsidian ribbon-organizer 按功能并入：勾选隐藏左侧/右侧停靠栏图标，按 data-type 持久化；用 ↑ / ↓ 调整顺序、给相邻图标填分组名显示分隔线；可创建「快速菜单」——在停靠栏显示自定义按钮，点击弹出本插件命令列表（可编辑名称/emoji 图标/命令显示名、插入分隔线、调整顺序、删除）；支持复制诊断 JSON。插件停用时自动恢复隐藏与顺序，不移动图标", dockOrganizerBtn);

        const statusOrganizerBtn = document.createElement("button");
        statusOrganizerBtn.className = "b3-button b3-button--outline";
        statusOrganizerBtn.textContent = "管理状态栏图标…";
        statusOrganizerBtn.addEventListener("click", () => openStatusOrganizerDialog(this as any));
        addRow("appearance", "状态栏整理", "从 Obsidian ribbon-organizer 按功能并入：勾选隐藏状态栏条目，并用 ↑ / ↓ 在左侧或右侧内调整顺序；每个条目可设置显示模式（完整 / 紧凑 12em 省略并悬停看原文 / 仅图标）与文本改写规则（find 模板支持 {占位符} 捕获，replace 回填捕获内容，可加 emoji/思源图标与图标色/文字色，首条匹配生效；支持从当前文本/已采集样本自动生成模板）；支持状态栏「宽屏」布局与复制诊断 JSON。按 data-statusbar-entry 持久化；插件停用时自动恢复隐藏项、原始文本、图标、标题、颜色与顺序", statusOrganizerBtn);

        const topbarOrganizerBtn = document.createElement("button");
        topbarOrganizerBtn.className = "b3-button b3-button--outline";
        topbarOrganizerBtn.textContent = "管理顶栏插件图标…";
        topbarOrganizerBtn.addEventListener("click", () => openTopbarOrganizerDialog(this as any));
        addRow("appearance", "顶栏插件图标", "从 Obsidian Commander 的 UI 整理能力迁移的最小版：只识别 id 为 plugin_ 开头的顶栏插件按钮，勾选隐藏、可一键恢复，不碰思源内置按钮；按 plugin id 持久化，插件停用时自动恢复", topbarOrganizerBtn);

        // ---------- 消息中心 ----------
        const msgOpenBtn = document.createElement("button");
        msgOpenBtn.className = "b3-button b3-button--outline";
        msgOpenBtn.textContent = "打开消息中心…";
        msgOpenBtn.addEventListener("click", () => openMessagesTab(this as any));
        addRow("messages", "打开消息中心", "从 Obsidian obsidian-messages 迁移：监听思源右下角 snackbar 提示，按日期归档，支持未读标记、全部已读、单条删除与清空", msgOpenBtn);

        const msgRecordInput = document.createElement("input");
        msgRecordInput.type = "checkbox";
        msgRecordInput.className = "b3-switch";
        msgRecordInput.checked = getMessageSettings().record;
        msgRecordInput.addEventListener("change", () => setMessageRecord(msgRecordInput.checked));
        addRow("messages", "记录 snackbar 提示", "自动记录所有插件通过 showMessage 弹出的提示（含错误、同步状态与任务提醒）；关闭后不再新增记录，已有记录仍可查看", msgRecordInput);

        const msgDefaultReadInput = document.createElement("input");
        msgDefaultReadInput.type = "checkbox";
        msgDefaultReadInput.className = "b3-switch";
        msgDefaultReadInput.checked = getMessageSettings().defaultRead;
        msgDefaultReadInput.addEventListener("change", () => setMessageDefaultRead(msgDefaultReadInput.checked));
        addRow("messages", "默认已读", "开启后新记录的消息直接标记为已读，不显示未读角标与未读状态；关闭后新消息保持未读。开启时会一并把现有未读消息标记为已读（默认开启）", msgDefaultReadInput);

        const msgMaxSelect = document.createElement("select");
        msgMaxSelect.className = "b3-select";
        msgMaxSelect.innerHTML = `
            <option value="200">200 条</option>
            <option value="500">500 条</option>
            <option value="1000">1000 条</option>
            <option value="2000">2000 条</option>`;
        msgMaxSelect.value = String(getMessageSettings().maxEntries);
        msgMaxSelect.addEventListener("change", () => setMessageMaxEntries(Number(msgMaxSelect.value)));
        addRow("messages", "最多保留", "超过上限时自动删除最旧的消息（硬上限 5000 条）", msgMaxSelect);

        const msgClearBtn = document.createElement("button");
        msgClearBtn.className = "b3-button b3-button--outline";
        msgClearBtn.textContent = "清空消息记录…";
        msgClearBtn.addEventListener("click", () => {
            const count = getMessageCenterEntries().length;
            if (!count) {
                showMessage("没有可清空的消息记录", 2000, "info");
                return;
            }
            confirm("清空消息记录", `清空 ${count} 条消息记录？此操作不可恢复。`, () => {
                clearMessageCenter();
                showMessage(`已清空 ${count} 条消息记录`, 2000, "info");
            }, () => {});
        });
        addRow("messages", "清空消息记录", "删除当前保存的全部消息，不影响思源 snackbar 本身，也不影响其它插件的消息", msgClearBtn);

        // ---------- 词典与生词本 ----------
        const dictOpenBtn = document.createElement("button");
        dictOpenBtn.className = "b3-button b3-button--outline";
        dictOpenBtn.textContent = "查词…";
        dictOpenBtn.addEventListener("click", () => openDictDialog());
        addRow("dictionary", "查词", "从 Obsidian FleurDict 迁移：本地词典离线优先（可导入 JSON / CSV / TSV / TXT 多本词典并聚合释义，支持短语），未命中时按设置依次查询有道 / Free Dictionary（可回退）；在线结果可按天数持久化缓存，查词累计次数达阈值可自动收录生词本；「AI 详解」只在点击时把词、词典释义与当前语境交给已配置的对话模型", dictOpenBtn);

        const dictManageBtn = document.createElement("button");
        dictManageBtn.className = "b3-button b3-button--outline";
        dictManageBtn.textContent = "本地词典与在线源…";
        dictManageBtn.addEventListener("click", () => openLocalDictionaryManagerDialog());
        addRow("dictionary", "本地词典与在线源", "导入/移除本地词典（JSON 对象或数组、CSV/TSV 表头 word/definition/phonetic/pos/example、TXT word<Tab>释义 或 word=释义；MDX 暂不支持），设置本地优先、在线源、缓存天数与自动收录阈值/默认分类，数据保存在 local-dictionary.json", dictManageBtn);

        const wordbookOpenBtn = document.createElement("button");
        wordbookOpenBtn.className = "b3-button b3-button--outline";
        wordbookOpenBtn.textContent = "打开生词本…";
        wordbookOpenBtn.addEventListener("click", () => openWordbookDialog());
        addRow("dictionary", "生词本", "收录查过的单词或短语，也可手动添加；支持分类、词性标签、编辑释义/语境、搜索、导出 Markdown；闪卡复习支持到期复习、全部闪卡、随机闪卡与按分类筛选，按 SM-2 简化算法更新进度，忘记的词 10 分钟后再次出现，数据保存在 wordbook.json", wordbookOpenBtn);

        const cssSnippetsBtn = document.createElement("button");
        cssSnippetsBtn.className = "b3-button b3-button--outline";
        cssSnippetsBtn.textContent = "管理 CSS 片段…";
        cssSnippetsBtn.addEventListener("click", () => openCssSnippetsDialog(this as any));
        addRow("appearance", "CSS 片段", "从 Obsidian css-editor 迁移的外观能力：新建/编辑/启用 CSS 片段，立即注入思源界面；只影响外观，不改文档内容", cssSnippetsBtn);

        const drawioClickSelect = document.createElement("select");
        drawioClickSelect.className = "b3-select fn__size200";
        for (const [value, label] of [["editor", "打开 Draw.io 编辑器"], ["defaultApp", "用系统默认应用打开"], ["viewer", "打开只读预览器"], ["none", "不响应点击"]] as const) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            drawioClickSelect.appendChild(option);
        }
        drawioClickSelect.value = this.config?.drawioPreviewClickAction || "editor";
        this.drawioPreviewClickSelect = drawioClickSelect;
        addRow("appearance", "Draw.io 预览点击", "点击内嵌 Draw.io 预览图时的行为（.drawio / .dio / .drawio.svg / .drawio.png 均适用）", drawioClickSelect);
        const drawioEditorSourceSelect = document.createElement("select");
        drawioEditorSourceSelect.className = "b3-select fn__size200";
        for (const [value, label] of [["online", "在线 embed.diagrams.net"], ["custom", "自定义 Draw.io 嵌入地址"]] as const) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            drawioEditorSourceSelect.appendChild(option);
        }
        drawioEditorSourceSelect.value = this.config?.drawioEditorSource === "custom" ? "custom" : "online";
        this.drawioEditorSourceSelect = drawioEditorSourceSelect;
        addRow("appearance", "Draw.io 编辑器来源", "在线使用 embed.diagrams.net；自定义可指向自建 draw.io 嵌入页（上游离线内置 webapp 安装器未随插件分发，故提供在线/自定义两档）", drawioEditorSourceSelect);
        const drawioCustomUrlInput = document.createElement("input");
        drawioCustomUrlInput.className = "b3-text-field fn__size200";
        drawioCustomUrlInput.placeholder = "https://embed.diagrams.net/";
        drawioCustomUrlInput.value = this.config?.drawioCustomUrl || "";
        this.drawioCustomUrlInput = drawioCustomUrlInput;
        addRow("appearance", "Draw.io 自定义地址", "编辑器来源选「自定义」时使用；仅接受 http/https 地址，留空或非法时回退在线 embed.diagrams.net", drawioCustomUrlInput);
        const drawioReadonlyViewInput = document.createElement("input");
        drawioReadonlyViewInput.type = "checkbox";
        drawioReadonlyViewInput.className = "b3-switch";
        drawioReadonlyViewInput.checked = this.config?.drawioReadonlyFileView === true;
        this.drawioReadonlyViewInput = drawioReadonlyViewInput;
        addRow("appearance", "Draw.io 文件只读预览", "开启后从文件树打开 .drawio / .dio / .drawio.svg / .drawio.png 默认进入离线交互预览（只读），不再直接落入代码编辑器或图片页签；仍可通过「用 Draw.io 编辑」进入编辑器", drawioReadonlyViewInput);
        const drawioPreviewAlignSelect = document.createElement("select");
        drawioPreviewAlignSelect.className = "b3-select fn__size200";
        for (const [value, label] of [["center", "居中"], ["left", "左对齐"]] as const) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            drawioPreviewAlignSelect.appendChild(option);
        }
        drawioPreviewAlignSelect.value = this.config?.drawioPreviewAlignment === "left" ? "left" : "center";
        this.drawioPreviewAlignSelect = drawioPreviewAlignSelect;
        addRow("appearance", "Draw.io 预览对齐", "内嵌预览与离线预览器初始画面的对齐方式（左对齐时预览器从左侧开始），保存后立即生效", drawioPreviewAlignSelect);
        const drawioFollowThemeInput = document.createElement("input");
        drawioFollowThemeInput.type = "checkbox";
        drawioFollowThemeInput.className = "b3-switch";
        drawioFollowThemeInput.checked = this.config?.drawioFollowTheme !== false;
        this.drawioFollowThemeInput = drawioFollowThemeInput;
        addRow("appearance", "Draw.io 跟随主题", "开启后深色主题下加载 Draw.io 时附带 dark=1 并发送 dark 加载消息；关闭则始终使用浅色编辑器", drawioFollowThemeInput);
        const drawioShowLibrariesInput = document.createElement("input");
        drawioShowLibrariesInput.type = "checkbox";
        drawioShowLibrariesInput.className = "b3-switch";
        drawioShowLibrariesInput.checked = this.config?.drawioShowLibraries !== false;
        this.drawioShowLibrariesInput = drawioShowLibrariesInput;
        addRow("appearance", "Draw.io 形状库", "开启后编辑器显示 Draw.io 左侧形状库（embed URL libraries=1）", drawioShowLibrariesInput);
        const drawioEditButtonSelect = document.createElement("select");
        drawioEditButtonSelect.className = "b3-select fn__size200";
        for (const [value, label] of [["editor", "用内置 Draw.io 编辑器"], ["defaultApp", "用系统默认应用打开"]] as const) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            drawioEditButtonSelect.appendChild(option);
        }
        drawioEditButtonSelect.value = this.config?.drawioEditButtonAction === "defaultApp" ? "defaultApp" : "editor";
        this.drawioEditButtonSelect = drawioEditButtonSelect;
        addRow("appearance", "Draw.io 编辑按钮动作", "内嵌预览「编辑」按钮与只读文件预览器「编辑」按钮的动作：进入内置编辑器，或交给系统默认应用打开", drawioEditButtonSelect);
        const drawioLocationSelect = document.createElement("select");
        drawioLocationSelect.className = "b3-select fn__size200";
        for (const [value, label] of [["root", "data 根目录"], ["current", "当前笔记所在目录"], ["fixed", "固定目录"]] as const) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            drawioLocationSelect.appendChild(option);
        }
        drawioLocationSelect.value = this.config?.drawioNewLocation || "root";
        this.drawioNewLocationSelect = drawioLocationSelect;
        addRow("appearance", "Draw.io 新建位置", "「新建图表」与「新建并插入图表」保存到哪个目录；固定目录相对 data 根目录，不存在会自动创建", drawioLocationSelect);
        const drawioFixedFolderInput = document.createElement("input");
        drawioFixedFolderInput.className = "b3-text-field fn__size200";
        drawioFixedFolderInput.placeholder = "data 下相对路径，如 diagrams";
        drawioFixedFolderInput.value = this.config?.drawioFixedFolder || "";
        this.drawioFixedFolderInput = drawioFixedFolderInput;
        addRow("appearance", "Draw.io 固定目录", "新建位置选择「固定目录」时使用；相对 data 根目录，不存在会自动创建", drawioFixedFolderInput);
        const drawioFormatSelect = document.createElement("select");
        drawioFormatSelect.className = "b3-select fn__size200";
        for (const [value, label] of [["drawio", ".drawio（纯 XML，默认）"], ["svg", ".drawio.svg（可编辑 SVG 图片）"], ["png", ".drawio.png（可编辑 PNG 图片）"]] as const) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            drawioFormatSelect.appendChild(option);
        }
        drawioFormatSelect.value = this.config?.drawioNewFormat || "drawio";
        this.drawioNewFormatSelect = drawioFormatSelect;
        addRow("appearance", "Draw.io 新建格式", "新建图表的存储格式；双格式文件本身是普通 SVG/PNG，同时内嵌可再编辑的图 XML，可随时用「编辑当前双格式图片里的图表」修改", drawioFormatSelect);
        const drawioPngScaleSelect = document.createElement("select");
        drawioPngScaleSelect.className = "b3-select fn__size200";
        for (const n of [1, 2, 3, 4]) {
            const option = document.createElement("option");
            option.value = String(n);
            option.textContent = `${n}×`;
            drawioPngScaleSelect.appendChild(option);
        }
        drawioPngScaleSelect.value = String(this.config?.drawioPngExportScale || 2);
        this.drawioPngScaleSelect = drawioPngScaleSelect;
        addRow("appearance", "Draw.io PNG 导出倍率", "预览器与文件树右键「导出为 PNG」的分辨率倍率（1×–4×，默认 2×）；倍率越高越清晰、体积越大", drawioPngScaleSelect);
        const drawioMigrateBtn = document.createElement("button");
        drawioMigrateBtn.className = "b3-button b3-button--outline";
        drawioMigrateBtn.textContent = "迁移旧版 Draw.io SVG…";
        drawioMigrateBtn.addEventListener("click", () => void openLegacyDrawioMigrationDialog());
        addRow("appearance", "Draw.io SVG 迁移", "扫描内嵌 Draw.io 数据的旧式 .svg 文件，改名为 .drawio.svg（普通图片查看不变，仍可在 Draw.io 中编辑）", drawioMigrateBtn);

        // ---------- Office / OnlyOffice ----------
        // 旧版这里是「OnlyOffice 设置…」按钮，会再弹一个 Dialog；现在表单直接
        // 嵌到 Office 子页，底部主「保存」会先落盘 onlyoffice.json 再保存主配置。
        const officeForm = createOnlyOfficeSettingsForm(this as any);
        const officeHost = document.createElement("div");
        officeHost.className = "syfe-set__page syfe-set__formpage";
        officeHost.appendChild(officeForm.el);
        panel.addPage({
            id: "officeSettings",
            label: "OnlyOffice 设置",
            parent: "office",
            build: () => officeHost,
            // 笔记本可能在思源里被重命名/新建/关闭，页面每次显示都重新拉取列表
            onShow: () => officeForm.refreshNotebooks(),
            save: () => officeForm.save(true),
        });
        const officeHint = document.createElement("span");
        officeHint.className = "syfe-set__rowmuted";
        officeHint.textContent = "在左侧「OnlyOffice 设置」子页中配置";
        addRow("office", "OnlyOffice 编辑器", "接入独立运行的 OnlyOffice Document Server，用完整编辑器打开 docx/xlsx/pptx/pdf；不启用时仍走插件自带的 Office 预览/标注引擎。Word 可在下方设置中选择默认用 OnlyOffice 或 docx-preview 排版预览。配置独立保存在 onlyoffice.json", officeHint);

        // ---------- 音视频播放器 ----------
        // 快捷键录入控件:点击输入框后直接按组合键(纯修饰键等待,Esc 取消);× 清空 = 禁用
        const makeHotkeyInput = (): {wrap: HTMLElement; input: HTMLInputElement} => {
            const input = document.createElement("input");
            input.className = "b3-text-field";
            input.type = "text";
            input.style.width = "140px";
            input.placeholder = "点击后按键录入";
            input.addEventListener("keydown", (e: KeyboardEvent) => {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === "Escape") {
                    input.blur();
                    return;
                }
                const combo = hotkeyFromEvent(e);
                if (!combo) return; // 纯修饰键:等待主键
                input.value = combo;
                input.blur();
            });
            const clearBtn = document.createElement("button");
            clearBtn.className = "b3-button b3-button--text";
            clearBtn.textContent = "×";
            clearBtn.title = "清空(禁用该快捷键)";
            clearBtn.addEventListener("click", () => {
                input.value = "";
                input.focus();
            });
            const wrap = document.createElement("span");
            wrap.style.display = "inline-flex";
            wrap.style.alignItems = "center";
            wrap.style.gap = "4px";
            wrap.appendChild(input);
            wrap.appendChild(clearBtn);
            return {wrap, input};
        };
        const markHotkey = makeHotkeyInput();
        this.mediaHotkeyMarkInput = markHotkey.input;
        addRow("media", "时间戳打点快捷键", "音视频播放器页签可见时按此键在当前时间打点。点击输入框后直接按组合键录入(Esc 取消,× 清空 = 禁用);播放器工具栏按钮提示会同步显示", markHotkey.wrap);
        const insertHotkey = makeHotkeyInput();
        this.mediaHotkeyInsertInput = insertHotkey.input;
        addRow("media", "时间戳插入笔记快捷键", "按此键把当前时间戳的 Markdown 链接插入旁边可见笔记页签的光标处(分屏记笔记),没有可编辑笔记页签时复制到剪贴板。带修饰键的组合在笔记里打字时也可用;纯字母键在编辑器里让位给打字", insertHotkey.wrap);
        const mediaShortcutBtn = document.createElement("button");
        mediaShortcutBtn.className = "b3-button b3-button--outline";
        mediaShortcutBtn.textContent = "播放快捷键与切换策略…";
        mediaShortcutBtn.addEventListener("click", () => openMediaShortcutDialog());
        addRow("media", "播放器快捷键与切换策略", "配置播放/暂停、步进、音量、字幕、全屏、静音、画中画、悬浮、同目录切换等快捷键，以及切换/关闭页签时音频/视频是继续悬浮播放、暂停还是停止并归零；支持冲突检测与一键恢复默认。打点/插入笔记快捷键仍在下方单独设置", mediaShortcutBtn);
        const mediaFloatInfo = document.createElement("span");
        mediaFloatInfo.style.opacity = ".7";
        mediaFloatInfo.textContent = "默认启用";
        addRow("media", "悬浮播放 / 歌词字幕 / 画面偏好", "媒体页签工具栏「悬浮」可把正在播放的音频/视频放入右上角可拖动、视频可拖动右下角缩放的悬浮窗（悬浮视频尺寸会记忆，可回到播放器）；音频支持同名 .lrc/.srt/.vtt/.ass 与内嵌歌词滚动高亮面板，视频支持同名字幕原生字幕轨；视频步进支持逐帧 / 关键帧（MP4/WebM 容器索引）/ 5 秒三档，步长按钮与 Shift+←/→ 切换；支持当前视频帧复制到剪贴板或保存为资源并插入笔记；「+ 队列」把当前时间按升序插入笔记里媒体嵌入行下方的时间戳队列；画面比例（自动/4:3/16:9）、横竖屏方向、循环模式与画面偏好会持久化，Alt+←/→ 粗调 30 秒。```media 与 ```playlist 块自动为本地音视频加载同名歌词/字幕条，```media 支持 loop: true 区间循环；本地音频另支持工具栏「波形」开关（分块异步生成 512 桶峰值波形画布，点击/拖动/键盘定位、进度高亮、A-B 循环底色与书签/章节标记叠加，缓存内容键 LRU）与「语音增强」实时 WebAudio 链（高通 + 动态压缩 + 补偿增益，偏好持久化）", mediaFloatInfo);

        // 音频清理默认设置（参考 audioCleanupSection：三阶段开关 + 数值，数值在阶段关闭时禁用）
        const makeCleanupCheckbox = (title: string, description: string, checked: boolean): HTMLInputElement => {
            const input = document.createElement("input");
            input.type = "checkbox";
            input.className = "b3-switch";
            input.checked = checked;
            addRow("media", title, description, input);
            return input;
        };
        const makeCleanupNumber = (title: string, description: string, value: number, min: number, max: number, step: number): HTMLInputElement => {
            const input = document.createElement("input");
            input.type = "number";
            input.className = "b3-text-field";
            input.style.width = "96px";
            input.min = String(min);
            input.max = String(max);
            input.step = String(step);
            input.value = String(value);
            addRow("media", title, description, input);
            return input;
        };
        const cleanupHpEnabled = makeCleanupCheckbox(
            "清理默认：高通滤波",
            "音频清理默认启用高通，去除低频轰鸣；范围 20–300 Hz，步进 5 Hz（默认 80 Hz）",
            this.config.cleanupHighPassEnabled !== false,
        );
        const cleanupHpHz = makeCleanupNumber(
            "清理默认：高通截止频率 (Hz)",
            "高通截止频率，20–300 Hz，步进 5 Hz；高通关闭时本项不生效",
            Number.isFinite(Number(this.config.cleanupHighPassHz)) ? Number(this.config.cleanupHighPassHz) : DEFAULT_CONFIG.cleanupHighPassHz,
            20, 300, 5,
        );
        const cleanupGateEnabled = makeCleanupCheckbox(
            "清理默认：噪声门",
            "音频清理默认启用噪声门（默认关闭），按阈值压制环境底噪；阈值 -80 ~ -20 dBFS，滞回 6 dB",
            this.config.cleanupNoiseGateEnabled === true,
        );
        const cleanupGateDb = makeCleanupNumber(
            "清理默认：噪声门阈值 (dBFS)",
            "噪声门阈值，-80 ~ -20 dBFS，步进 1；噪声门关闭时本项不生效",
            Number.isFinite(Number(this.config.cleanupNoiseGateThresholdDb)) ? Number(this.config.cleanupNoiseGateThresholdDb) : DEFAULT_CONFIG.cleanupNoiseGateThresholdDb,
            -80, -20, 1,
        );
        const cleanupLevelEnabled = makeCleanupCheckbox(
            "清理默认：响度电平",
            "音频清理默认启用响度电平（默认关闭）：固定压缩曲线 + 可调补偿增益",
            this.config.cleanupLevelingEnabled === true,
        );
        const cleanupLevelDb = makeCleanupNumber(
            "清理默认：补偿增益 (dB)",
            "响度电平补偿增益，0–24 dB，步进 1；响度电平关闭时本项不生效",
            Number.isFinite(Number(this.config.cleanupLevelingMakeupDb)) ? Number(this.config.cleanupLevelingMakeupDb) : DEFAULT_CONFIG.cleanupLevelingMakeupDb,
            0, 24, 1,
        );
        const syncCleanupDisabled = () => {
            cleanupHpHz.disabled = !cleanupHpEnabled.checked;
            cleanupGateDb.disabled = !cleanupGateEnabled.checked;
            cleanupLevelDb.disabled = !cleanupLevelEnabled.checked;
        };
        cleanupHpEnabled.addEventListener("change", syncCleanupDisabled);
        cleanupGateEnabled.addEventListener("change", syncCleanupDisabled);
        cleanupLevelEnabled.addEventListener("change", syncCleanupDisabled);
        syncCleanupDisabled();
        this.cleanupHighPassEnabledInput = cleanupHpEnabled;
        this.cleanupHighPassHzInput = cleanupHpHz;
        this.cleanupNoiseGateEnabledInput = cleanupGateEnabled;
        this.cleanupNoiseGateThresholdDbInput = cleanupGateDb;
        this.cleanupLevelingEnabledInput = cleanupLevelEnabled;
        this.cleanupLevelingMakeupDbInput = cleanupLevelDb;
        const audioDiagnosticsBtn = document.createElement("button");
        audioDiagnosticsBtn.className = "b3-button b3-button--outline";
        audioDiagnosticsBtn.textContent = "打开音频系统诊断…";
        audioDiagnosticsBtn.addEventListener("click", () => openAudioDiagnosticsDialog(this));
        addRow(
            "media",
            "音频系统诊断",
            "汇总当前环境的 AudioContext / OfflineAudioContext 支持、AudioContext 采样率、MediaRecorder MIME 支持、可用音频输入/输出设备（标记系统声音）、WAV 16/24/32f 输出能力与音频清理桌面/移动上限；报告可一键复制用于排查问题。",
            audioDiagnosticsBtn,
        );
        const releaseNotesUpdateInput = document.createElement("input");
        releaseNotesUpdateInput.type = "checkbox";
        releaseNotesUpdateInput.className = "b3-switch";
        releaseNotesUpdateInput.checked = this.config.showReleaseNotesOnUpdate !== false;
        addRow(
            "media",
            "更新后显示更新说明",
            "升级到新版本后自动弹出本次更新内容（最多展示最近 10 个版本）；关闭后仅记录当前版本，仍可从下方按钮或命令面板查看更新说明。",
            releaseNotesUpdateInput,
        );
        this.releaseNotesUpdateInput = releaseNotesUpdateInput;
        const releaseNotesBtn = document.createElement("button");
        releaseNotesBtn.className = "b3-button b3-button--outline";
        releaseNotesBtn.textContent = "查看更新说明…";
        releaseNotesBtn.addEventListener("click", () => this.openReleaseNotes("all"));
        addRow(
            "media",
            "更新说明",
            "查看插件最近 10 个版本的更新说明，支持一键复制；包含按功能迁移的新能力与重要修复。",
            releaseNotesBtn,
        );

        // ---------- 新标签页 ----------
        this.newTabReplacePlusInput = document.createElement("input");
        this.newTabReplacePlusInput.type = "checkbox";
        this.newTabReplacePlusInput.className = "b3-switch";
        addRow("newTab", "接管顶部「+」", "开启后,点击思源顶部的「+」不再新建文档,而是打开插件「新标签页」(搜索文件 + 固定 + 最近打开 + 收藏)。页内「新建思源文档」按钮保留原生新建能力", this.newTabReplacePlusInput);

        this.openHomeOnStartupInput = document.createElement("input");
        this.openHomeOnStartupInput.type = "checkbox";
        this.openHomeOnStartupInput.className = "b3-switch";
        addRow("newTab", "启动时自动打开 HOME 页", "默认开：思源启动完成（布局就绪）后自动打开或聚焦插件的「新标签页」（HOME 页）；只作用于主窗口，把页签分离到新窗口时不会在每个窗口都开一份", this.openHomeOnStartupInput);

        this.startTabTitleInput = document.createElement("input");
        this.startTabTitleInput.className = "b3-text-field";
        this.startTabTitleInput.type = "text";
        this.startTabTitleInput.placeholder = "新标签页";
        addRow("newTab", "新标签页页签标题", "显示在页签头上的标题；留空用默认「新标签页」。修改并保存后即时更新已打开的起始页页签", this.startTabTitleInput);

        this.startSearchBlocksInput = document.createElement("input");
        this.startSearchBlocksInput.type = "checkbox";
        this.startSearchBlocksInput.className = "b3-switch";
        addRow("newTab", "搜索框搜思源块", "开启后,HOME 页搜索框除了文件名还会查思源块内容(结果点击落到所在文档)", this.startSearchBlocksInput);

        this.startSearchWebUrlInput = document.createElement("input");
        this.startSearchWebUrlInput.className = "b3-text-field";
        this.startSearchWebUrlInput.type = "text";
        this.startSearchWebUrlInput.placeholder = "https://www.bing.com/search?q={q}";
        addRow("newTab", "网页搜索 URL", "HOME 页搜索框建议列表末尾的「网页搜索」入口使用的 URL 模板,{q} 为关键词。经思源浏览器插件打开(未安装时用系统浏览器)", this.startSearchWebUrlInput);

        // ---------- 局域网同步 ----------
        // 连接方式放在最前:换热点/换网段时先切这里,端口与令牌都跟着链路走
        const lanLinksWrap = document.createElement("div");
        lanLinksWrap.style.display = "flex";
        lanLinksWrap.style.alignItems = "center";
        lanLinksWrap.style.gap = "8px";
        this.lanLinksInfoEl = document.createElement("span");
        this.lanLinksInfoEl.style.color = "var(--b3-theme-on-surface-light)";
        this.lanLinksInfoEl.style.fontSize = "12px";
        const lanLinksBtn = document.createElement("button");
        lanLinksBtn.className = "b3-button b3-button--outline";
        lanLinksBtn.textContent = "连接方式…";
        lanLinksBtn.addEventListener("click", () => openLanLinksDialog(this as any));
        lanLinksWrap.appendChild(lanLinksBtn);
        lanLinksWrap.appendChild(this.lanLinksInfoEl);
        addRow("lanSync", "连接方式", "一对设备可以存多条链路(热点/Wi-Fi/USB/办公室),点一下即切换并记住;两端靠「配对码」成组,名字默认自动生成,双击可改名", lanLinksWrap);
        this.renderLanLinksInfo();

        this.lanSyncEnabledInput = document.createElement("input");
        this.lanSyncEnabledInput.type = "checkbox";
        this.lanSyncEnabledInput.className = "b3-switch";
        addRow("lanSync", "启用同步服务端", "开启后本机监听同步端口,对端设备通过「http://本机IP:端口」连接并同步(仅桌面端;保存设置后立即生效)", this.lanSyncEnabledInput);

        this.lanSyncPortInput = document.createElement("input");
        this.lanSyncPortInput.className = "b3-text-field";
        this.lanSyncPortInput.type = "number";
        this.lanSyncPortInput.placeholder = "39099";
        addRow("lanSync", "监听端口", "同步服务端的 TCP 端口(默认 39099);两端防火墙需放行", this.lanSyncPortInput);
        this.lanSyncPortInput.addEventListener("input", () => this.renderLanSyncInfo());

        this.lanSyncListenHostInput = document.createElement("input");
        this.lanSyncListenHostInput.id = "syfe-ls-settings-listen-host";
        this.lanSyncListenHostInput.className = "b3-text-field";
        this.lanSyncListenHostInput.type = "text";
        this.lanSyncListenHostInput.style.width = "150px";
        this.lanSyncListenHostInput.placeholder = "0.0.0.0（全部网卡）";
        addRow("lanSync", "监听地址", "参考 Syncthing ListenAddresses：同步服务端绑定的网卡地址（默认 0.0.0.0 全部网卡）；可填 127.0.0.1 仅本机访问，或指定某块网卡 IP。绑定 127.0.0.1 时不对外广播设备发现；修改后保存设置即重启服务端", this.lanSyncListenHostInput);
        this.lanSyncListenHostInput.addEventListener("input", () => this.renderLanSyncInfo());

        this.lanSyncDeviceNameInput = document.createElement("input");
        this.lanSyncDeviceNameInput.className = "b3-text-field";
        this.lanSyncDeviceNameInput.type = "text";
        this.lanSyncDeviceNameInput.placeholder = "(空 = 用主机名)";
        addRow("lanSync", "设备名称", "局域网「扫描设备」列表里显示的本机名称;同网段另一台设备按这个名称选中你", this.lanSyncDeviceNameInput);

        this.lanSyncOverwriteRemoteDevNamesInput = document.createElement("input");
        this.lanSyncOverwriteRemoteDevNamesInput.id = "syfe-ls-settings-overwrite-remote-names";
        this.lanSyncOverwriteRemoteDevNamesInput.type = "checkbox";
        this.lanSyncOverwriteRemoteDevNamesInput.className = "b3-switch";
        addRow("lanSync", "覆盖远端设备名称", "参考 Syncthing OverwriteRemoteDeviceNamesOnConnect：默认关闭（仅当连接方式里远端设备名为空时补全）；开启后设备隧道连接时用对端上报的设备名称覆盖已保存的名称，手动命名的链接显示名不变", this.lanSyncOverwriteRemoteDevNamesInput);

        this.lanTempReceiveDirInput = document.createElement("input");
        this.lanTempReceiveDirInput.id = "lanTempReceiveDirInput";
        this.lanTempReceiveDirInput.className = "b3-text-field";
        this.lanTempReceiveDirInput.type = "text";
        this.lanTempReceiveDirInput.placeholder = "(留空 = 电脑端系统下载目录 / 移动端 shared://Download)";
        addRow("lanSync", "临时接收目录", "局域网临时传送收到文件的保存文件夹;留空使用默认目录:电脑端为系统下载目录(Downloads),移动端为共享目录的下载目录(shared://Download);也可填 /data/...、系统绝对路径或 shared://…", this.lanTempReceiveDirInput);

        this.lanTempOverwriteInput = document.createElement("input");
        this.lanTempOverwriteInput.type = "checkbox";
        this.lanTempOverwriteInput.className = "b3-switch";
        addRow("lanSync", "临时接收同名覆盖", "参考 Syncthing Android「允许覆盖已有文件」：开启后收到与接收目录已存在的同名文件时直接覆盖原文件；关闭（默认）时自动改名为「文件名 (1)」等副本。目标同名的是文件夹时始终自动改名，不覆盖文件夹", this.lanTempOverwriteInput);

        this.lanTempAutoAcceptFavoritesOnlyInput = document.createElement("input");
        this.lanTempAutoAcceptFavoritesOnlyInput.id = "syfe-ls-settings-temp-fav-autoreceive";
        this.lanTempAutoAcceptFavoritesOnlyInput.type = "checkbox";
        this.lanTempAutoAcceptFavoritesOnlyInput.className = "b3-switch";
        addRow("lanSync", "仅自动接收收藏设备", "对齐局域网互传自动接收模式：开启后只有收藏设备发来的临时文件会自动接收，其他设备仍需手动确认；收藏与取消收藏在侧栏「局域网设备」面板操作，离线收藏设备也可在临时传送里直达发送", this.lanTempAutoAcceptFavoritesOnlyInput);

        this.lanTempReceivePinInput = document.createElement("input");
        this.lanTempReceivePinInput.id = "syfe-ls-settings-temp-pin";
        this.lanTempReceivePinInput.type = "text";
        this.lanTempReceivePinInput.maxLength = 32;
        this.lanTempReceivePinInput.autocomplete = "off";
        this.lanTempReceivePinInput.className = "b3-text-field";
        this.lanTempReceivePinInput.placeholder = "(留空 = 不需要 PIN)";
        addRow("lanSync", "临时接收 PIN", "设置后附近设备向本机发送临时文件时必须填写该 PIN（允许特殊字符，最长 32 个字符）；同一 IP 连续 3 次错误后暂时拒绝（429），5 分钟后自动解锁；随设备发现广播“需要 PIN”标记，不广播 PIN 本身", this.lanTempReceivePinInput);

        this.lanTempVerifyChecksumsInput = document.createElement("input");
        this.lanTempVerifyChecksumsInput.id = "syfe-ls-settings-temp-verify-checksums";
        this.lanTempVerifyChecksumsInput.type = "checkbox";
        this.lanTempVerifyChecksumsInput.className = "b3-switch";
        addRow("lanSync", "临时接收校验 SHA-256", "默认开启：发送端随文件清单提供 SHA-256 时，接收端边收边累计校验和，完成后比对；不一致则判定失败、删除暂存文件并清理未完成目录，不落盘损坏文件", this.lanTempVerifyChecksumsInput);

        this.lanTempCreateChecksumsInput = document.createElement("input");
        this.lanTempCreateChecksumsInput.id = "syfe-ls-settings-temp-create-checksums";
        this.lanTempCreateChecksumsInput.type = "checkbox";
        this.lanTempCreateChecksumsInput.className = "b3-switch";
        addRow("lanSync", "临时发送生成 SHA-256", "默认关闭：发送前按 4MB 分片读取本地文件计算 SHA-256 并随清单发送；接收端开启校验时会逐文件验证，大文件会稍增加发送前准备时间", this.lanTempCreateChecksumsInput);

        this.lanTempSaveHistoryInput = document.createElement("input");
        this.lanTempSaveHistoryInput.id = "syfe-ls-settings-temp-save-history";
        this.lanTempSaveHistoryInput.type = "checkbox";
        this.lanTempSaveHistoryInput.className = "b3-switch";
        addRow("lanSync", "保存临时接收历史", "默认开启：在本机记录已接收文件的文件名、大小、发送方、留言、时间与保存路径（最多 500 条，不保存文件内容），可在「局域网临时传送 → 接收文件」里查看、打开位置、复制路径或清空", this.lanTempSaveHistoryInput);

        this.lanTempLocalSendCompatInput = document.createElement("input");
        this.lanTempLocalSendCompatInput.id = "syfe-ls-settings-temp-localsend-compat";
        this.lanTempLocalSendCompatInput.type = "checkbox";
        this.lanTempLocalSendCompatInput.className = "b3-switch";
        if (!isMobileFrontend()) {
            // v2 兼容接收需要电脑端插件内置 HTTP 服务监听端口；手机端没有 Node 监听，由电脑端经设备隧道转发临时传送，故只在电脑端显示该开关
            addRow("lanSync", "兼容第三方局域网互传客户端（v2 协议接收）", "默认开启：开启后本机在临时接收开启时向 224.0.0.167:53317 发送组播发现公告，并在局域网服务端提供 /api/localsend/v1|v2/info、/v2/register、/v2/prepare-upload、/v2/upload、/v2/cancel，支持该协议的第三方客户端可直接发送文件到本机（复用接收 PIN、自动接收、收藏设备、SHA-256 校验、逐文件跳过/重命名与接收历史）", this.lanTempLocalSendCompatInput);
        }

        this.lanTempAutoFinishInput = document.createElement("input");
        this.lanTempAutoFinishInput.id = "syfe-ls-settings-temp-auto-finish";
        this.lanTempAutoFinishInput.type = "checkbox";
        this.lanTempAutoFinishInput.className = "b3-switch";
        addRow("lanSync", "临时发送完成后自动关闭窗口", "默认关闭：开启后使用「局域网临时传送」发送文件或快速文本消息成功时，自动关闭临时传送窗口；取消、失败或手动关闭不会触发", this.lanTempAutoFinishInput);

        this.lanSyncTokenInput = document.createElement("input");
        this.lanSyncTokenInput.className = "b3-text-field";
        this.lanSyncTokenInput.type = "text";
        this.lanSyncTokenInput.placeholder = "(留空 = 首次启用时自动生成)";
        addRow("lanSync", "同步令牌", "对端连接本机时必须携带的令牌(请求头 x-lansync-token);把它填到对端任务的「对端令牌」里", this.lanSyncTokenInput);
        this.lanSyncTokenInput.addEventListener("input", () => this.renderLanSyncInfo());

        this.lanSyncInfoEl = document.createElement("div");
        addRow("lanSync", "连接信息", "对端在「同步任务」对话框点「扫描设备」会自动填入地址与共享根;把下面的连接串复制到对端,可连同令牌一起填好,不用手抄 IP/令牌", this.lanSyncInfoEl);

        this.lanSyncOnStartupInput = document.createElement("input");
        this.lanSyncOnStartupInput.type = "checkbox";
        this.lanSyncOnStartupInput.className = "b3-switch";
        addRow("lanSync", "启动后自动同步", "开启后思源启动 20 秒检查一轮自动同步任务;关闭时首次自动同步等到有效自动间隔之后。手动同步和实时同步不受影响", this.lanSyncOnStartupInput);

        this.lanSyncAutoMinutesInput = document.createElement("input");
        this.lanSyncAutoMinutesInput.type = "number";
        this.lanSyncAutoMinutesInput.min = "0";
        this.lanSyncAutoMinutesInput.step = "1";
        this.lanSyncAutoMinutesInput.className = "b3-text-field";
        this.lanSyncAutoMinutesInput.style.width = "90px";
        addRow("lanSync", "自动同步间隔(分钟)", "默认每 1 分钟自动运行未暂停的局域网同步任务;0 = 关闭自动同步。任务里单独填了自动同步分钟数的优先用任务设置", this.lanSyncAutoMinutesInput);

        this.lanSyncAutoSwitchInput = document.createElement("input");
        this.lanSyncAutoSwitchInput.type = "checkbox";
        this.lanSyncAutoSwitchInput.className = "b3-switch";
        addRow("lanSync", "换网自动切换地址", "换热点/换 Wi-Fi 或电脑 IP 变化后，旧地址连不上时按当前网段探测同一令牌的同步服务并自动更新任务地址与接入地址（只在连接失败时触发，约 3~6 秒；任务对话框里也可手动「自动搜索地址」）", this.lanSyncAutoSwitchInput);

        this.lanSyncAutoConnectInput = document.createElement("input");
        this.lanSyncAutoConnectInput.type = "checkbox";
        this.lanSyncAutoConnectInput.className = "b3-switch";
        addRow("lanSync", "自动连接局域网同步", "默认开。思源启动、切换 Wi-Fi/热点（本机 IP 变化）或页面回到前台时自动保持局域网同步连接：按现有配置启动同步服务端、立即重连已配对设备并并行搜索同令牌对端切换地址，换网后立刻尝试一轮同步（仍尊重暂停与 0=关闭自动同步）；关闭后只在手动操作或原有定时器到点时连接", this.lanSyncAutoConnectInput);

        this.lanSyncForceModeInput = document.createElement("select");
        this.lanSyncForceModeInput.className = "b3-select";
        for (const [val, label] of [["", "自动同步：按任务条件"], ["force-start", "强制启动（忽略运行条件）"], ["force-stop", "强制停止自动同步"]]) {
            const opt = document.createElement("option");
            opt.value = val;
            opt.textContent = label;
            this.lanSyncForceModeInput.appendChild(opt);
        }
        addRow("lanSync", "强制启动/停止", "全局强制开关（对应 Syncthing Android 强制启动/停止）：强制启动忽略任务运行条件立即触发一轮自动/实时同步；强制停止跳过所有自动/实时同步。手动「立即同步」始终不受影响", this.lanSyncForceModeInput);

        this.lanSyncMaxFolderConcurrencyInput = document.createElement("input");
        this.lanSyncMaxFolderConcurrencyInput.id = "syfe-ls-settings-concurrency";
        this.lanSyncMaxFolderConcurrencyInput.type = "number";
        this.lanSyncMaxFolderConcurrencyInput.min = "-1";
        this.lanSyncMaxFolderConcurrencyInput.step = "1";
        this.lanSyncMaxFolderConcurrencyInput.className = "b3-text-field";
        this.lanSyncMaxFolderConcurrencyInput.style.width = "120px";
        this.lanSyncMaxFolderConcurrencyInput.placeholder = "空/0 = CPU 核心数";
        addRow("lanSync", "并发同步上限", "参考 Syncthing MaxFolderConcurrency：同一时间最多并行运行多少个局域网同步任务/扫描（跨自动、实时与手动任务）；空或 0 = 按 CPU 核心数，-1 = 不限，正数 = 上限（1~64）。超出的任务显示「等待并发同步槽位」，上一轮完成后自动接续", this.lanSyncMaxFolderConcurrencyInput);

        this.lanSyncProgressIntervalSecInput = document.createElement("input");
        this.lanSyncProgressIntervalSecInput.id = "syfe-ls-settings-progress-interval";
        this.lanSyncProgressIntervalSecInput.type = "number";
        this.lanSyncProgressIntervalSecInput.min = "0";
        this.lanSyncProgressIntervalSecInput.max = "3600";
        this.lanSyncProgressIntervalSecInput.step = "0.5";
        this.lanSyncProgressIntervalSecInput.className = "b3-text-field";
        this.lanSyncProgressIntervalSecInput.style.width = "120px";
        this.lanSyncProgressIntervalSecInput.placeholder = "默认 1 秒";
        addRow("lanSync", "进度刷新间隔", "参考 Syncthing ProgressUpdateIntervalS：同步进度状态写入与广播的最小间隔秒数（默认 1 秒）；大文件/大量小文件时可减少界面刷新频率，0 = 不节流（每个进度都刷新），开始/完成/错误状态始终立即显示", this.lanSyncProgressIntervalSecInput);

        this.lanDiscoveryEnabledInput = document.createElement("input");
        this.lanDiscoveryEnabledInput.id = "syfe-ls-settings-discovery-enabled";
        this.lanDiscoveryEnabledInput.type = "checkbox";
        this.lanDiscoveryEnabledInput.className = "b3-switch";
        addRow("lanSync", "启用局域网设备发现", "参考 Syncthing 本地发现开关（LocalAnnEnabled / Android 本地发现）：默认开启，通过 UDP 广播本机同步服务并监听同网段设备，供「扫描设备」「局域网设备」面板与自动连接使用；关闭后不监听也不广播，仍可在任务里手动填写地址/连接串同步", this.lanDiscoveryEnabledInput);

        this.lanDiscoveryPortInput = document.createElement("input");
        this.lanDiscoveryPortInput.id = "syfe-ls-settings-discovery-port";
        this.lanDiscoveryPortInput.type = "number";
        this.lanDiscoveryPortInput.min = "1024";
        this.lanDiscoveryPortInput.max = "65535";
        this.lanDiscoveryPortInput.step = "1";
        this.lanDiscoveryPortInput.className = "b3-text-field";
        this.lanDiscoveryPortInput.style.width = "120px";
        this.lanDiscoveryPortInput.placeholder = "默认 39098";
        addRow("lanSync", "设备发现 UDP 端口", "参考 Syncthing LocalAnnPort：局域网设备发现使用的 UDP 广播/监听端口（默认 39098，范围 1024~65535）。同一网段互相发现的设备需使用相同端口；修改后立即重新绑定并广播，无需重启思源", this.lanDiscoveryPortInput);

        this.lanDiscoveryIntervalSecInput = document.createElement("input");
        this.lanDiscoveryIntervalSecInput.id = "syfe-ls-settings-discovery-interval";
        this.lanDiscoveryIntervalSecInput.type = "number";
        this.lanDiscoveryIntervalSecInput.min = "1";
        this.lanDiscoveryIntervalSecInput.max = "300";
        this.lanDiscoveryIntervalSecInput.step = "1";
        this.lanDiscoveryIntervalSecInput.className = "b3-text-field";
        this.lanDiscoveryIntervalSecInput.style.width = "120px";
        this.lanDiscoveryIntervalSecInput.placeholder = "默认 5 秒";
        addRow("lanSync", "设备发现广播间隔", "参考 Syncthing 本地发现广播间隔：每隔多少秒广播一次本机同步服务信息（默认 5 秒，范围 1~300 秒）；间隔越短发现越快，网络开销略增", this.lanDiscoveryIntervalSecInput);

        this.lanDiscoveryMulticastInput = document.createElement("input");
        this.lanDiscoveryMulticastInput.id = "syfe-ls-settings-discovery-multicast";
        this.lanDiscoveryMulticastInput.type = "checkbox";
        this.lanDiscoveryMulticastInput.className = "b3-switch";
        addRow("lanSync", "启用 IPv6 组播设备发现", "参考 Syncthing LocalAnnMCAddr / lib/beacon/multicast.go：默认开启，在支持 IPv6 的网卡上发送 TTL=1 的 IPv6 组播公告并加入组播组，与 IPv4 UDP 广播同时工作；广播被网络屏蔽或跨网段时仍能发现同链路设备；关闭后仅保留 IPv4 广播", this.lanDiscoveryMulticastInput);

        this.lanDiscoveryMulticastAddrInput = document.createElement("input");
        this.lanDiscoveryMulticastAddrInput.id = "syfe-ls-settings-discovery-multicast-addr";
        this.lanDiscoveryMulticastAddrInput.type = "text";
        this.lanDiscoveryMulticastAddrInput.className = "b3-text-field";
        this.lanDiscoveryMulticastAddrInput.style.width = "200px";
        this.lanDiscoveryMulticastAddrInput.placeholder = "默认 [ff12::8384]:发现端口";
        addRow("lanSync", "IPv6 组播地址", "参考 Syncthing LocalAnnMCAddr：格式为 IPv6 组播组或 [组播组]:端口，例如 ff12::8384 或 [ff12::8384]:39098；留空跟随设备发现 UDP 端口，组播组必须在 ff00::/8 范围内，自定义端口范围 1024~65535", this.lanDiscoveryMulticastAddrInput);

        this.lanSyncMaxSendKbpsInput = document.createElement("input");
        this.lanSyncMaxSendKbpsInput.id = "syfe-ls-settings-max-send";
        this.lanSyncMaxSendKbpsInput.type = "number";
        this.lanSyncMaxSendKbpsInput.min = "0";
        this.lanSyncMaxSendKbpsInput.max = "1000000";
        this.lanSyncMaxSendKbpsInput.step = "1";
        this.lanSyncMaxSendKbpsInput.className = "b3-text-field";
        this.lanSyncMaxSendKbpsInput.style.width = "120px";
        this.lanSyncMaxSendKbpsInput.placeholder = "0 = 不限";
        addRow("lanSync", "全局发送限速", "参考 Syncthing Android 全局 outgoingRateLimit / Syncthing MaxSendKbps：单位 KB/s（默认 0 = 不限）。任务里「发送限速」留空时跟随这里；任务填 0 表示该任务不限速，填正数则覆盖全局", this.lanSyncMaxSendKbpsInput);

        this.lanSyncMaxRecvKbpsInput = document.createElement("input");
        this.lanSyncMaxRecvKbpsInput.id = "syfe-ls-settings-max-recv";
        this.lanSyncMaxRecvKbpsInput.type = "number";
        this.lanSyncMaxRecvKbpsInput.min = "0";
        this.lanSyncMaxRecvKbpsInput.max = "1000000";
        this.lanSyncMaxRecvKbpsInput.step = "1";
        this.lanSyncMaxRecvKbpsInput.className = "b3-text-field";
        this.lanSyncMaxRecvKbpsInput.style.width = "120px";
        this.lanSyncMaxRecvKbpsInput.placeholder = "0 = 不限";
        addRow("lanSync", "全局接收限速", "参考 Syncthing Android 全局 incomingRateLimit / Syncthing MaxRecvKbps：单位 KB/s（默认 0 = 不限）。任务里「接收限速」留空时跟随这里；任务填 0 表示该任务不限速，填正数则覆盖全局", this.lanSyncMaxRecvKbpsInput);

        this.lanSyncLimitBandwidthInLanInput = document.createElement("input");
        this.lanSyncLimitBandwidthInLanInput.id = "syfe-ls-settings-limit-in-lan";
        this.lanSyncLimitBandwidthInLanInput.type = "checkbox";
        this.lanSyncLimitBandwidthInLanInput.className = "b3-switch";
        addRow("lanSync", "局域网内同样限速", "参考 Syncthing LimitBandwidthInLan：默认开启，保持现有行为（局域网连接也应用发送/接收限速与临时传送限速）；关闭后对端为本机/私有网段/链路本地地址、本机网卡同网段地址、下方额外网段（含局域网设备隧道）时跳过限速，其他地址仍受限速约束", this.lanSyncLimitBandwidthInLanInput);

        this.lanSyncAlwaysLocalNetsInput = document.createElement("input");
        this.lanSyncAlwaysLocalNetsInput.id = "syfe-ls-settings-always-local-nets";
        this.lanSyncAlwaysLocalNetsInput.type = "text";
        this.lanSyncAlwaysLocalNetsInput.className = "b3-text-field";
        this.lanSyncAlwaysLocalNetsInput.style.width = "360px";
        this.lanSyncAlwaysLocalNetsInput.placeholder = "可选：IP 或 CIDR，逗号分隔，如 203.0.113.0/24, 10.20.0.0/16";
        addRow("lanSync", "始终视为局域网的网段", "参考 Syncthing AlwaysLocalNets：额外把指定 IP/CIDR（支持 IPv4、IPv6，逗号或换行分隔）视为局域网地址；关闭「局域网内同样限速」时这些地址也跳过限速；本机各网卡所在同网段地址已自动识别，无需重复填写", this.lanSyncAlwaysLocalNetsInput);

        this.lanSyncReconnectIntervalSecInput = document.createElement("input");
        this.lanSyncReconnectIntervalSecInput.id = "syfe-ls-settings-reconnect-interval";
        this.lanSyncReconnectIntervalSecInput.type = "number";
        this.lanSyncReconnectIntervalSecInput.min = "5";
        this.lanSyncReconnectIntervalSecInput.max = "3600";
        this.lanSyncReconnectIntervalSecInput.step = "1";
        this.lanSyncReconnectIntervalSecInput.className = "b3-text-field";
        this.lanSyncReconnectIntervalSecInput.style.width = "120px";
        this.lanSyncReconnectIntervalSecInput.placeholder = "默认 5 秒";
        addRow("lanSync", "断线重连间隔", "参考 Syncthing ReconnectIntervalS：设备隧道/连接断开后等待多少秒再尝试重连（范围 5~3600 秒，默认保留现有 5 秒）。网络不稳定时可调大减少频繁重连", this.lanSyncReconnectIntervalSecInput);

        this.lanSyncMaxConcurrentIncomingMbInput = document.createElement("input");
        this.lanSyncMaxConcurrentIncomingMbInput.id = "syfe-ls-settings-max-ci-request";
        this.lanSyncMaxConcurrentIncomingMbInput.type = "number";
        this.lanSyncMaxConcurrentIncomingMbInput.min = "-1";
        this.lanSyncMaxConcurrentIncomingMbInput.max = "1048576";
        this.lanSyncMaxConcurrentIncomingMbInput.step = "1";
        this.lanSyncMaxConcurrentIncomingMbInput.className = "b3-text-field";
        this.lanSyncMaxConcurrentIncomingMbInput.style.width = "120px";
        this.lanSyncMaxConcurrentIncomingMbInput.placeholder = "0 = 默认 256MB";
        addRow("lanSync", "最大并发入站请求", "参考 Syncthing MaxConcurrentIncomingRequestKiB：限制服务端同时处理的入站读写请求数据总量（单位 MB；0/留空 = 默认 256MB，-1 = 不限；正数最低按 32MB 生效）。超过上限的请求会排队等待，避免多端并发大文件占满内存", this.lanSyncMaxConcurrentIncomingMbInput);

        this.lanSyncMinHomeDiskFreeInput = document.createElement("input");
        this.lanSyncMinHomeDiskFreeInput.id = "syfe-ls-settings-min-home-disk";
        this.lanSyncMinHomeDiskFreeInput.type = "text";
        this.lanSyncMinHomeDiskFreeInput.className = "b3-text-field";
        this.lanSyncMinHomeDiskFreeInput.style.width = "160px";
        this.lanSyncMinHomeDiskFreeInput.placeholder = "MB 或 %，留空关闭";
        addRow("lanSync", "工作空间最小磁盘余量", "参考 Syncthing MinHomeDiskFree：同步启动前及服务端接收对端写入前校验工作空间所在磁盘剩余空间，低于该值则拒绝执行并报错（支持 MB 或百分比，如 256 或 1%；留空/0 = 关闭，默认关闭）。与任务级「最小磁盘余量」相互独立", this.lanSyncMinHomeDiskFreeInput);

        this.lanSyncAuditEnabledInput = document.createElement("input");
        this.lanSyncAuditEnabledInput.id = "syfe-ls-settings-audit-enabled";
        this.lanSyncAuditEnabledInput.type = "checkbox";
        this.lanSyncAuditEnabledInput.className = "b3-switch";
        addRow("lanSync", "同步事件审计日志", "参考 Syncthing Options.AuditEnabled：默认关闭。开启后把局域网同步事件流（连接/断开、同步触发、失败、定时重扫、清理等）逐行追加为 JSONL；超过 16MB 自动轮转为 .1 备份；仅桌面端可写文件，浏览器/移动端自动忽略。审计写入失败不会影响同步", this.lanSyncAuditEnabledInput);

        this.lanSyncAuditFileInput = document.createElement("input");
        this.lanSyncAuditFileInput.id = "syfe-ls-settings-audit-file";
        this.lanSyncAuditFileInput.type = "text";
        this.lanSyncAuditFileInput.className = "b3-text-field";
        this.lanSyncAuditFileInput.style.width = "360px";
        this.lanSyncAuditFileInput.placeholder = "留空 = 工作空间/external/siyuan-virtual-tree/lan-sync-audit.jsonl";
        addRow("lanSync", "事件审计日志文件", "参考 Syncthing Options.AuditFile：留空使用工作空间 external/siyuan-virtual-tree/lan-sync-audit.jsonl；相对路径基于工作空间解析，也可填绝对路径；修改后保存设置生效", this.lanSyncAuditFileInput);

        this.lanSyncVerboseLogInput = document.createElement("input");
        this.lanSyncVerboseLogInput.id = "syfe-ls-settings-verbose-log";
        this.lanSyncVerboseLogInput.type = "checkbox";
        this.lanSyncVerboseLogInput.className = "b3-switch";
        addRow("lanSync", "详细调试日志", "参考 Syncthing Android PREF_VERBOSE_LOG：默认关闭。开启后在内存环形缓冲记录设备发现广播/收包、HTTP 请求状态、写时复制回退、远端网段校验、外部版本命令等底层细节（不写令牌），随诊断报告与支持包输出，便于排查同步失败；关闭即清空缓冲，不落盘", this.lanSyncVerboseLogInput);

        this.lanSyncDebugFacilitiesInput = document.createElement("input");
        this.lanSyncDebugFacilitiesInput.id = "syfe-ls-settings-debug-facilities";
        this.lanSyncDebugFacilitiesInput.type = "text";
        this.lanSyncDebugFacilitiesInput.className = "b3-text-field";
        this.lanSyncDebugFacilitiesInput.style.width = "360px";
        this.lanSyncDebugFacilitiesInput.placeholder = "留空 = 全部；可选 http, connections, discovery, fs, versioner, dialer, copy";
        addRow("lanSync", "调试设施筛选", "参考 Syncthing Android PREF_DEBUG_FACILITIES_ENABLED / STTRACE：详细调试日志开启后，只记录这里列出的设施类别（逗号或空格分隔）；可选 http（HTTP 请求）、connections（服务端入站）、discovery（设备发现）、fs（文件系统）、versioner（版本归档）、dialer（远端网段校验）、copy（写时复制）；留空 = 全部记录", this.lanSyncDebugFacilitiesInput);

        this.lanSyncLowPriorityInput = document.createElement("input");
        this.lanSyncLowPriorityInput.id = "syfe-ls-settings-low-priority";
        this.lanSyncLowPriorityInput.type = "checkbox";
        this.lanSyncLowPriorityInput.className = "b3-switch";
        addRow("lanSync", "后台同步低优先级", "参考 Syncthing SetLowPriority：默认关闭。开启后后台同步服务进程降为最低进程优先级，同步大目录时把 CPU 让给编辑器，界面更流畅；保存设置立即生效，同步请求也会携带该设置", this.lanSyncLowPriorityInput);

        this.lanSyncShowExactTimesInput = document.createElement("input");
        this.lanSyncShowExactTimesInput.id = "syfe-ls-settings-exact-times";
        this.lanSyncShowExactTimesInput.type = "checkbox";
        this.lanSyncShowExactTimesInput.className = "b3-switch";
        addRow("lanSync", "同步时间显示精确时间", "参考 Syncthing Android PREF_SHOW_EXACT_TIMES：默认关闭。开启后侧栏「局域网同步」的最近同步、最近通知、最近触发等时间显示为完整日期时间（YYYY-MM-DD HH:mm:ss），关闭时显示「几分钟前」这类相对时间", this.lanSyncShowExactTimesInput);

        const makeRunCheck = (input: HTMLInputElement, text: string): HTMLLabelElement => {
            const label = document.createElement("label");
            label.style.cssText = "display:inline-flex;align-items:center;gap:4px;white-space:nowrap;font-size:12px;";
            input.type = "checkbox";
            label.appendChild(input);
            label.appendChild(document.createTextNode(text));
            return label;
        };
        const runWrapStyle = "display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;max-width:580px;";

        this.lanSyncRunConditionsEnabledInput = document.createElement("input");
        this.lanSyncRunConditionsEnabledInput.id = "syfe-ls-settings-run-enabled";
        this.lanSyncRunConditionsEnabledInput.type = "checkbox";
        this.lanSyncRunConditionsEnabledInput.className = "b3-switch";
        addRow("lanSync", "全局运行条件", "参考 Syncthing Android SettingsRunConditionsScreen：默认关闭。开启后先于任务自身条件对全部任务的自动/实时同步生效（跳过原因带「全局运行条件：」前缀）；手动「立即同步」和全局强制启动/停止不受限制。下方网络、电源与定时窗口条件仅在开启后生效", this.lanSyncRunConditionsEnabledInput);

        const runNetWrap = document.createElement("div");
        runNetWrap.style.cssText = runWrapStyle;
        this.lanSyncRunWifiOnlyInput = document.createElement("input");
        this.lanSyncRunWifiOnlyInput.id = "syfe-ls-settings-run-wifi-only";
        runNetWrap.appendChild(makeRunCheck(this.lanSyncRunWifiOnlyInput, "仅 Wi‑Fi/有线"));
        this.lanSyncRunAllowMobileDataInput = document.createElement("input");
        this.lanSyncRunAllowMobileDataInput.id = "syfe-ls-settings-run-allow-mobile";
        runNetWrap.appendChild(makeRunCheck(this.lanSyncRunAllowMobileDataInput, "允许移动数据"));
        this.lanSyncRunAllowMeteredWifiInput = document.createElement("input");
        this.lanSyncRunAllowMeteredWifiInput.id = "syfe-ls-settings-run-allow-metered";
        runNetWrap.appendChild(makeRunCheck(this.lanSyncRunAllowMeteredWifiInput, "允许计费 Wi‑Fi"));
        this.lanSyncRunAllowRoamingInput = document.createElement("input");
        this.lanSyncRunAllowRoamingInput.id = "syfe-ls-settings-run-allow-roaming";
        runNetWrap.appendChild(makeRunCheck(this.lanSyncRunAllowRoamingInput, "允许漫游"));
        this.lanSyncRunUseWifiWhitelistInput = document.createElement("input");
        this.lanSyncRunUseWifiWhitelistInput.id = "syfe-ls-settings-run-use-whitelist";
        runNetWrap.appendChild(makeRunCheck(this.lanSyncRunUseWifiWhitelistInput, "启用 SSID 白名单"));
        this.lanSyncRunWifiWhitelistInput = document.createElement("input");
        this.lanSyncRunWifiWhitelistInput.id = "syfe-ls-settings-run-whitelist";
        this.lanSyncRunWifiWhitelistInput.type = "text";
        this.lanSyncRunWifiWhitelistInput.className = "b3-text-field";
        this.lanSyncRunWifiWhitelistInput.style.width = "200px";
        this.lanSyncRunWifiWhitelistInput.placeholder = "Wi‑Fi SSID 白名单（逗号分隔，空=不限）";
        this.lanSyncRunWifiWhitelistInput.addEventListener("input", () => this.syncLanKnownWifiChecks());
        runNetWrap.appendChild(this.lanSyncRunWifiWhitelistInput);
        addRow("lanSync", "全局网络条件", "参考 Syncthing Android PREF_RUN_ON_WIFI / RUN_ON_METERED_WIFI / USE_WIFI_SSID_WHITELIST / RUN_ON_MOBILE_DATA / RUN_ON_ROAMING：对全部任务自动/实时同步统一生效的网络限制；默认不限制，按需勾选。「启用 SSID 白名单」关闭后即使白名单有内容也不校验", runNetWrap);

        const knownWifiWrap = document.createElement("div");
        knownWifiWrap.style.cssText = "display:flex;flex-direction:column;gap:6px;max-width:580px;";
        const knownWifiHead = document.createElement("div");
        knownWifiHead.style.cssText = "display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;";
        this.lanSyncKnownWifiListEl = document.createElement("div");
        this.lanSyncKnownWifiListEl.id = "syfe-ls-known-wifi";
        this.lanSyncKnownWifiListEl.style.cssText = "display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;font-size:12px;";
        this.lanSyncKnownWifiRefreshBtn = document.createElement("button");
        this.lanSyncKnownWifiRefreshBtn.id = "syfe-ls-known-wifi-refresh";
        this.lanSyncKnownWifiRefreshBtn.type = "button";
        this.lanSyncKnownWifiRefreshBtn.className = "b3-button b3-button--outline";
        this.lanSyncKnownWifiRefreshBtn.textContent = "记录当前 Wi‑Fi";
        this.lanSyncKnownWifiRefreshBtn.style.cssText = "padding:2px 8px;font-size:12px;flex:none;";
        this.lanSyncKnownWifiRefreshBtn.addEventListener("click", () => this.refreshLanKnownWifiList(true));
        this.lanSyncKnownWifiStatusEl = document.createElement("span");
        this.lanSyncKnownWifiStatusEl.id = "syfe-ls-known-wifi-status";
        this.lanSyncKnownWifiStatusEl.style.cssText = "color:var(--b3-theme-on-surface-light);font-size:12px;";
        knownWifiHead.appendChild(this.lanSyncKnownWifiRefreshBtn);
        knownWifiHead.appendChild(this.lanSyncKnownWifiStatusEl);
        knownWifiWrap.appendChild(this.lanSyncKnownWifiListEl);
        knownWifiWrap.appendChild(knownWifiHead);
        this.lanSyncKnownWifiListEl.addEventListener("change", (ev) => {
            const target = ev.target as HTMLInputElement | null;
            const ssid = target?.getAttribute?.("data-ssid") || "";
            if (!target || target.type !== "checkbox" || !ssid) return;
            const current = parseLanWifiWhitelist(this.lanSyncRunWifiWhitelistInput?.value || "");
            const next = target.checked
                ? Array.from(new Set([...current, ssid]))
                : current.filter(item => item !== ssid);
            if (this.lanSyncRunWifiWhitelistInput) this.lanSyncRunWifiWhitelistInput.value = next.join(", ");
        });
        addRow("lanSync", "已知 Wi‑Fi 白名单", "参考 Syncthing Android PREF_KNOWN_WIFI_SSIDS / WifiSsidPreference：自动记录本机读到过的 Wi‑Fi SSID，勾选即加入上方白名单；当前连接的 Wi‑Fi 会自动记录并标注「当前」，「记录当前 Wi‑Fi」可立即重新探测一次", knownWifiWrap);

        const runPowerWrap = document.createElement("div");
        runPowerWrap.style.cssText = runWrapStyle;
        this.lanSyncRunPowerSourceInput = document.createElement("select");
        this.lanSyncRunPowerSourceInput.id = "syfe-ls-settings-run-power";
        this.lanSyncRunPowerSourceInput.className = "b3-select";
        for (const [value, label] of [["any", "电源条件：不限"], ["charger", "仅充电时自动同步"], ["battery", "仅电池供电时自动同步"]]) {
            const opt = document.createElement("option");
            opt.value = value;
            opt.textContent = label;
            this.lanSyncRunPowerSourceInput.appendChild(opt);
        }
        runPowerWrap.appendChild(this.lanSyncRunPowerSourceInput);
        this.lanSyncRunMinBatteryPctInput = document.createElement("input");
        this.lanSyncRunMinBatteryPctInput.id = "syfe-ls-settings-run-min-battery";
        this.lanSyncRunMinBatteryPctInput.type = "number";
        this.lanSyncRunMinBatteryPctInput.min = "0";
        this.lanSyncRunMinBatteryPctInput.max = "100";
        this.lanSyncRunMinBatteryPctInput.step = "1";
        this.lanSyncRunMinBatteryPctInput.className = "b3-text-field";
        this.lanSyncRunMinBatteryPctInput.style.width = "120px";
        this.lanSyncRunMinBatteryPctInput.placeholder = "最低电量 %（0=不限）";
        runPowerWrap.appendChild(this.lanSyncRunMinBatteryPctInput);
        this.lanSyncRunRespectBatterySavingInput = document.createElement("input");
        this.lanSyncRunRespectBatterySavingInput.id = "syfe-ls-settings-run-battery-saving";
        runPowerWrap.appendChild(makeRunCheck(this.lanSyncRunRespectBatterySavingInput, "省电模式跳过"));
        this.lanSyncRunRespectMasterSyncInput = document.createElement("input");
        this.lanSyncRunRespectMasterSyncInput.id = "syfe-ls-settings-run-master-sync";
        runPowerWrap.appendChild(makeRunCheck(this.lanSyncRunRespectMasterSyncInput, "总同步关闭跳过"));
        this.lanSyncRunAllowFlightModeInput = document.createElement("input");
        this.lanSyncRunAllowFlightModeInput.id = "syfe-ls-settings-run-flight";
        runPowerWrap.appendChild(makeRunCheck(this.lanSyncRunAllowFlightModeInput, "飞行模式仍尝试"));
        addRow("lanSync", "全局电源条件", "参考 Syncthing Android PREF_POWER_SOURCE / MINIMUM_BATTERY_LEVEL / RESPECT_BATTERY_SAVING / RESPECT_MASTER_SYNC / RUN_IN_FLIGHT_MODE：对全部任务自动/实时同步统一生效的电源与系统限制；最低电量仅在非充电时生效", runPowerWrap);

        const runScheduleWrap = document.createElement("div");
        runScheduleWrap.style.cssText = runWrapStyle;
        this.lanSyncRunTimeScheduleInput = document.createElement("input");
        this.lanSyncRunTimeScheduleInput.id = "syfe-ls-settings-run-schedule";
        runScheduleWrap.appendChild(makeRunCheck(this.lanSyncRunTimeScheduleInput, "启用定时运行窗口"));
        this.lanSyncRunSyncDurationMinInput = document.createElement("input");
        this.lanSyncRunSyncDurationMinInput.id = "syfe-ls-settings-run-duration";
        this.lanSyncRunSyncDurationMinInput.type = "number";
        this.lanSyncRunSyncDurationMinInput.min = "1";
        this.lanSyncRunSyncDurationMinInput.max = "1440";
        this.lanSyncRunSyncDurationMinInput.step = "1";
        this.lanSyncRunSyncDurationMinInput.className = "b3-text-field";
        this.lanSyncRunSyncDurationMinInput.style.width = "96px";
        this.lanSyncRunSyncDurationMinInput.placeholder = "运行 5 分钟";
        runScheduleWrap.appendChild(document.createTextNode("运行"));
        runScheduleWrap.appendChild(this.lanSyncRunSyncDurationMinInput);
        this.lanSyncRunSleepIntervalMinInput = document.createElement("input");
        this.lanSyncRunSleepIntervalMinInput.id = "syfe-ls-settings-run-sleep";
        this.lanSyncRunSleepIntervalMinInput.type = "number";
        this.lanSyncRunSleepIntervalMinInput.min = "1";
        this.lanSyncRunSleepIntervalMinInput.max = "1440";
        this.lanSyncRunSleepIntervalMinInput.step = "1";
        this.lanSyncRunSleepIntervalMinInput.className = "b3-text-field";
        this.lanSyncRunSleepIntervalMinInput.style.width = "96px";
        this.lanSyncRunSleepIntervalMinInput.placeholder = "休眠 60 分钟";
        runScheduleWrap.appendChild(document.createTextNode("分钟，休眠"));
        runScheduleWrap.appendChild(this.lanSyncRunSleepIntervalMinInput);
        runScheduleWrap.appendChild(document.createTextNode("分钟"));
        addRow("lanSync", "全局定时运行窗口", "参考 Syncthing Android PREF_RUN_ON_TIME_SCHEDULE / SYNC_DURATION_MINUTES / SLEEP_INTERVAL_MINUTES：开启后全部任务的自动/实时同步只在运行窗口内触发；每轮开放指定运行分钟数，然后休眠指定分钟数再进入下一轮（两值范围 1~1440，默认 5 / 60 分钟）", runScheduleWrap);

        this.lanSyncMobileMaxInput = document.createElement("select");
        this.lanSyncMobileMaxInput.className = "b3-select";
        for (const mb of [20, 50, 100]) {
            const opt = document.createElement("option");
            opt.value = String(mb);
            opt.textContent = `${mb} MB`;
            this.lanSyncMobileMaxInput.appendChild(opt);
        }
        addRow("lanSync", "移动端单文件上限", "移动端没有 Node fs,只能整文件 base64 读写,内存峰值约为文件大小的 3 倍;20MB 最稳,50/100MB 仅建议高配机。桌面端已不限制单文件大小(受磁盘空间与文件系统约束)", this.lanSyncMobileMaxInput);

        const lanSyncTaskBtn = document.createElement("button");
        lanSyncTaskBtn.className = "b3-button b3-button--outline";
        lanSyncTaskBtn.textContent = "同步任务管理…";
        lanSyncTaskBtn.addEventListener("click", () => {
            openLanSyncDialog(this);
        });
        addRow("lanSync", "同步任务", "配置要同步的目录(支持 /data/... 内核路径或系统绝对路径)、对端地址、方向与白/黑名单正则;支持按分钟自动同步、桌面端实时双向触发、暂停/取消/继续;侧边栏「局域网同步」可查看进度并执行计划", lanSyncTaskBtn);

        this.lanSyncBackupDirInput = document.createElement("input");
        this.lanSyncBackupDirInput.id = "syfe-ls-settings-backup-dir";
        this.lanSyncBackupDirInput.type = "text";
        this.lanSyncBackupDirInput.className = "b3-text-field";
        this.lanSyncBackupDirInput.style.width = "360px";
        this.lanSyncBackupDirInput.placeholder = "留空 = 浏览器下载；如 backups/lan-sync 或绝对路径";
        this.lanSyncBackupDirInput.title = "参考 Syncthing Android PREF_BACKUP_REL_PATH_TO_ZIP：设置后「导出配置」「导出诊断支持包」直接保存到该目录（自动创建），导入弹窗可一键读取该目录最新配置备份；相对路径基于工作空间解析，也可填绝对路径；不写入导出备份";
        addRow("lanSync", "配置备份目录", "参考 Syncthing Android PREF_BACKUP_REL_PATH_TO_ZIP：留空保持浏览器下载；填写后导出配置与诊断支持包直接保存到该目录（不存在自动创建），导入配置弹窗可一键读取该目录最新一份配置备份；相对路径基于工作空间解析，也可填绝对路径；仅桌面端可写文件，保存设置生效", this.lanSyncBackupDirInput);

        const lanBackupWrap = document.createElement("div");
        lanBackupWrap.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;align-items:center";
        this.lanSyncBackupPasswordInput = document.createElement("input");
        this.lanSyncBackupPasswordInput.id = "syfe-ls-settings-backup-password";
        this.lanSyncBackupPasswordInput.type = "password";
        this.lanSyncBackupPasswordInput.autocomplete = "off";
        this.lanSyncBackupPasswordInput.className = "b3-text-field";
        this.lanSyncBackupPasswordInput.style.width = "160px";
        this.lanSyncBackupPasswordInput.placeholder = "备份密码（可选）";
        this.lanSyncBackupPasswordInput.title = "参考 Syncthing Android PREF_BACKUP_PASSWORD：非空时导出 AES-GCM 加密备份，导入加密备份需输入相同密码；密码只保存在本机插件配置，不会写入导出的备份文件";
        const lanExportBtn = document.createElement("button");
        lanExportBtn.id = "syfe-ls-settings-export";
        lanExportBtn.type = "button";
        lanExportBtn.className = "b3-button b3-button--outline";
        lanExportBtn.textContent = "导出配置";
        lanExportBtn.title = "导出局域网同步任务、共享根、令牌、连接方式与全局开关为 JSON 备份（参考 Syncthing Android 配置备份）；填写右侧备份密码时自动用 AES-GCM 加密";
        lanExportBtn.addEventListener("click", () => {
            const pass = this.lanSyncBackupPasswordInput?.value || "";
            try {
                if (!pass) {
                    const name = downloadLanSyncConfigBackup(this as any);
                    showMessage(`局域网同步配置已导出：${name}`, 4000, "info");
                    return;
                }
                lanExportBtn.disabled = true;
                void downloadLanSyncConfigBackupWithPassword(this as any, pass).then(name => {
                    showMessage(`局域网同步配置已加密导出：${name}`, 4000, "info");
                }).catch(e => {
                    showMessage(`导出配置失败：${(e as Error)?.message || e}`, 4000, "error");
                }).finally(() => {
                    lanExportBtn.disabled = false;
                });
            } catch (e) {
                showMessage(`导出配置失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        });
        const lanImportBtn = document.createElement("button");
        lanImportBtn.id = "syfe-ls-settings-import";
        lanImportBtn.type = "button";
        lanImportBtn.className = "b3-button b3-button--outline";
        lanImportBtn.textContent = "导入配置…";
        lanImportBtn.title = "从 JSON 备份恢复局域网同步配置（支持明文或密码加密备份；只覆盖局域网同步字段，校验后应用）";
        lanImportBtn.addEventListener("click", () => {
            openLanSyncImportDialog(this as any);
        });
        const lanBundleBtn = document.createElement("button");
        lanBundleBtn.id = "syfe-ls-settings-bundle";
        lanBundleBtn.type = "button";
        lanBundleBtn.className = "b3-button b3-button--text";
        lanBundleBtn.textContent = "导出诊断支持包";
        lanBundleBtn.title = "打包脱敏配置、诊断报告与运行态 zip（不含令牌明文；参考 Syncthing Android Support Bundle）";
        lanBundleBtn.addEventListener("click", () => {
            const btn = lanBundleBtn;
            btn.disabled = true;
            void downloadLanSyncSupportBundle(this as any).then(name => {
                showMessage(`诊断支持包已导出：${name}`, 4000, "info");
            }).catch(e => {
                showMessage(`导出诊断支持包失败：${(e as Error)?.message || e}`, 4000, "error");
            }).finally(() => {
                btn.disabled = false;
            });
        });
        lanBackupWrap.append(this.lanSyncBackupPasswordInput, lanExportBtn, lanImportBtn, lanBundleBtn);
        addRow("lanSync", "配置备份与诊断", "导出/导入局域网同步配置（任务、共享根、令牌、连接方式与全局开关，导入时校验 schema 并只覆盖局域网字段）；可将备份密码填在「备份密码」输入框后用 AES-GCM 加密导出（参考 Syncthing Android PREF_BACKUP_PASSWORD），导入加密备份时在弹窗中输入同一密码；导出诊断支持包 zip（README + 诊断报告 + 脱敏配置 + 机器可读运行态，用于迁移或反馈排障）", lanBackupWrap);

        const lanMaintenanceWrap = document.createElement("div");
        lanMaintenanceWrap.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;align-items:center";
        const lanClearVersionsBtn = document.createElement("button");
        lanClearVersionsBtn.id = "syfe-ls-settings-clear-versions";
        lanClearVersionsBtn.type = "button";
        lanClearVersionsBtn.className = "b3-button b3-button--outline";
        lanClearVersionsBtn.textContent = "清空全部历史版本";
        lanClearVersionsBtn.title = "删除所有局域网同步任务保留的历史版本文件（参考 Syncthing Android ClearStVersionPreference）；不会影响当前同步文件";
        lanClearVersionsBtn.addEventListener("click", () => {
            confirm("清空全部历史版本", "删除所有局域网同步任务保留的历史版本？此操作不可恢复，但不会影响当前同步文件。", () => {
                const btn = lanClearVersionsBtn;
                btn.disabled = true;
                void clearAllLanSyncVersions(this as any).then(res => {
                    const msg = `已清空 ${res.versions} 个历史版本（涉及 ${res.tasks} 个任务）${res.failed ? `，${res.failed} 个任务清理失败` : ""}`;
                    showMessage(msg, 4000, res.failed ? "error" : "info");
                }).catch(e => {
                    showMessage(`清空历史版本失败：${(e as Error)?.message || e}`, 4000, "error");
                }).finally(() => {
                    btn.disabled = false;
                });
            });
        });
        const lanResetBaselinesBtn = document.createElement("button");
        lanResetBaselinesBtn.id = "syfe-ls-settings-reset-baselines";
        lanResetBaselinesBtn.type = "button";
        lanResetBaselinesBtn.className = "b3-button b3-button--outline";
        lanResetBaselinesBtn.textContent = "重置全部同步基线";
        lanResetBaselinesBtn.title = "清空全部局域网同步任务的同步基线与范围记录（参考 Syncthing Android 重置数据库）；不会删除任何文件，下次同步重新比对并建立新基线";
        lanResetBaselinesBtn.addEventListener("click", () => {
            confirm("重置全部同步基线", "清空所有局域网同步任务的基线？不会删除任何文件，下次同步会重新比对并建立新基线。", () => {
                const btn = lanResetBaselinesBtn;
                btn.disabled = true;
                void resetAllLanSyncBaselines(this as any).then(res => {
                    showMessage(`已重置 ${res.tasks} 个任务的同步基线（共 ${res.entries} 条基线记录）；下次同步将重新比对`, 4000, "info");
                }).catch(e => {
                    showMessage(`重置同步基线失败：${(e as Error)?.message || e}`, 4000, "error");
                }).finally(() => {
                    btn.disabled = false;
                });
            });
        });
        lanMaintenanceWrap.append(lanClearVersionsBtn, lanResetBaselinesBtn);
        addRow("lanSync", "维护操作", "清空全部历史版本（参考 Syncthing Android ClearStVersionPreference）；重置全部同步基线（参考 Syncthing Android 重置数据库，不删除任何文件，仅下次同步重新比对建立基线）", lanMaintenanceWrap);

        // 设备隧道 agent:本机(移动端也可)主动连到对端 server,本机任务成为被同步的共享根
        this.lanSyncAgentEnabledInput = document.createElement("input");
        this.lanSyncAgentEnabledInput.type = "checkbox";
        this.lanSyncAgentEnabledInput.className = "b3-switch";
        addRow("lanSync", "作为设备接入(隧道)", "开启后本机主动连到对端服务端,把本机同步任务注册为对端的共享根 —— 对端就能把本机的改动拉过去/把它的改动推过来(移动端跑不了服务端,靠这条隧道充当服务端角色;断线自动重连)", this.lanSyncAgentEnabledInput);

        this.lanSyncAgentUrlInput = document.createElement("input");
        this.lanSyncAgentUrlInput.className = "b3-text-field";
        this.lanSyncAgentUrlInput.type = "text";
        this.lanSyncAgentUrlInput.placeholder = "http://192.168.1.10:39099";
        addRow("lanSync", "隧道服务端地址", "要接入的服务端(桌面端)地址,即它的「http://IP:监听端口」", this.lanSyncAgentUrlInput);

        this.lanSyncAgentTokenInput = document.createElement("input");
        this.lanSyncAgentTokenInput.className = "b3-text-field";
        this.lanSyncAgentTokenInput.type = "text";
        this.lanSyncAgentTokenInput.placeholder = "(对端设置页的同步令牌)";
        addRow("lanSync", "隧道令牌", "对端服务端的同步令牌(与「同步令牌」同一值)", this.lanSyncAgentTokenInput);

        this.lanSyncAgentDeviceInput = document.createElement("input");
        this.lanSyncAgentDeviceInput.className = "b3-text-field";
        this.lanSyncAgentDeviceInput.type = "text";
        this.lanSyncAgentDeviceInput.placeholder = "我的手机";
        addRow("lanSync", "设备名", "对端共享根列表里显示的名字,便于区分多台设备", this.lanSyncAgentDeviceInput);

        const lanSyncAgentStatusBtn = document.createElement("button");
        lanSyncAgentStatusBtn.className = "b3-button b3-button--text";
        lanSyncAgentStatusBtn.textContent = "隧道状态";
        lanSyncAgentStatusBtn.addEventListener("click", () => {
            const st = lanSyncAgentStatus();
            const text = {connected: "已连接", connecting: "连接中", error: "连接失败", off: "未启用"}[st.state] || st.state;
            showMessage(`设备隧道: ${text}${st.error ? "(" + st.error + ")" : ""}`, 3000, st.state === "connected" ? "info" : "error");
        });
        addRow("lanSync", "隧道连接状态", "查看设备隧道当前是否已连上服务端", lanSyncAgentStatusBtn);

        // 设备消息推送:向同一局域网内另一台思源发一条 snackbar(独立于同步任务)
        const devicePushBtn = document.createElement("button");
        devicePushBtn.className = "b3-button b3-button--outline";
        devicePushBtn.textContent = "发送消息…";
        devicePushBtn.addEventListener("click", () => openDevicePushDialog(this as any));
        addRow("lanSync", "设备消息推送", "向同一局域网内的另一台思源(手机/另一台电脑)弹一条提示:填对方「IP:6806」和它的 API token(设置 → 关于)。设备列表保存在插件数据 push-devices.json;桌面端与移动端都可用", devicePushBtn);

        this.newTabShowPinnedInput = document.createElement("input");
        this.newTabShowPinnedInput.type = "checkbox";
        this.newTabShowPinnedInput.className = "b3-switch";
        addRow("newTab", "显示「固定」", "固定区钉在页顶,可在文件树右键「固定到新标签页」添加", this.newTabShowPinnedInput);

        this.newTabShowRecentInput = document.createElement("input");
        this.newTabShowRecentInput.type = "checkbox";
        this.newTabShowRecentInput.className = "b3-switch";
        addRow("newTab", "显示「最近打开」", "最近打开的文件与思源文档(来自「最近使用」列表)", this.newTabShowRecentInput);

        this.newTabShowFavoritesInput = document.createElement("input");
        this.newTabShowFavoritesInput.type = "checkbox";
        this.newTabShowFavoritesInput.className = "b3-switch";
        addRow("newTab", "显示「收藏」", "收藏区,可在文件树右键「收藏」添加", this.newTabShowFavoritesInput);

        this.newTabShowPlannerInput = document.createElement("input");
        this.newTabShowPlannerInput.type = "checkbox";
        this.newTabShowPlannerInput.className = "b3-switch";
        addRow("newTab", "显示「习惯与目标」", "目标进度、今日习惯(可点打卡)、倒数日、当月日历的速览卡片;需先启用「习惯与目标」模块", this.newTabShowPlannerInput);

        this.newTabShowDashboardInput = document.createElement("input");
        this.newTabShowDashboardInput.type = "checkbox";
        this.newTabShowDashboardInput.className = "b3-switch";
        addRow("newTab", "显示「今日概览」", "从 Obsidian Hearth 迁移的仪表盘核心子集:文档总数、今日新建、今日更新与最近修改的 6 篇文档(点一行直接打开)。数据来自内核 SQL,不读文件、不建索引;Hearth 的 40+ 卡片与自由布局不迁", this.newTabShowDashboardInput);

        this.newTabSectionOrderInput = document.createElement("input");
        this.newTabSectionOrderInput.className = "b3-text-field";
        this.newTabSectionOrderInput.type = "text";
        this.newTabSectionOrderInput.placeholder = "pinned,recent,favorites,planner";
        addRow("newTab", "分区顺序", "逗号分隔调整各分区先后顺序:pinned(固定) / recent(最近打开) / favorites(收藏) / planner(习惯与目标)。未写出的分区补在末尾,隐藏的自动跳过", this.newTabSectionOrderInput);

        this.newTabItemSortSelect = document.createElement("select");
        this.newTabItemSortSelect.className = "b3-select";
        this.newTabItemSortSelect.innerHTML = `
            <option value="time">时间倒序</option>
            <option value="name">按名称</option>
            <option value="type">按类型(扩展名)</option>`;
        addRow("newTab", "条目排序", "固定 / 最近打开 / 收藏区内条目的排序方式;时间倒序为旧行为", this.newTabItemSortSelect);

        this.newTabPlannerOrderInput = document.createElement("input");
        this.newTabPlannerOrderInput.className = "b3-text-field";
        this.newTabPlannerOrderInput.type = "text";
        this.newTabPlannerOrderInput.placeholder = "goals,habits,countdowns,calendar";
        addRow("newTab", "习惯与目标卡片顺序", "逗号分隔:goals(目标) / habits(习惯) / countdowns(倒数日) / calendar(日历);未写出的卡片补在末尾", this.newTabPlannerOrderInput);

        // ---------- 文档属性 ----------
        this.docPropertiesShowInDocInput = document.createElement("input");
        this.docPropertiesShowInDocInput.type = "checkbox";
        this.docPropertiesShowInDocInput.className = "b3-switch";
        addRow("docProperties", "页面属性显示在页面名下方", "开启后在文档标题下方显示「页面属性」紧凑面板,与文档层级导航(父/子文档)同款样式:可直接编辑属性值、列表多值芯片、输入 [[ 筛选双链选择;位于标题区、正文之外,不会污染文档内容。关闭后仍可用侧边功能栏的「文档属性」面板。默认关闭", this.docPropertiesShowInDocInput);

        this.docPropertiesHiddenInPageInput = document.createElement("input");
        this.docPropertiesHiddenInPageInput.className = "b3-text-field";
        this.docPropertiesHiddenInPageInput.type = "text";
        this.docPropertiesHiddenInPageInput.placeholder = "例如 tags,due,notes (逗号分隔)";
        addRow("docProperties", "不显示在页面名下方的属性", "逗号或换行分隔属性名(可写 custom- 前缀或去掉前缀,不区分大小写);只影响页面名下方的紧凑面板,侧边「文档属性」面板仍显示全部。内核只读属性(id/title/type/updated 等)不会显示在页面名下方;默认隐藏思源的 sy-tag-created 内部属性,清空则不额外隐藏可编辑属性", this.docPropertiesHiddenInPageInput);

        this.docPropertiesSchemaInput = document.createElement("textarea");
        this.docPropertiesSchemaInput.className = "b3-text-field";
        this.docPropertiesSchemaInput.rows = 6;
        this.docPropertiesSchemaInput.placeholder = "status=select:未开始,进行中,完成\ndue=date\npriority=number\ntags=list";
        addRow("docProperties", "属性类型配置", "每行一条:属性名=类型:选项(多个选项用逗号分隔),例「status=select:未开始,进行中,完成」。⚠ 属性名只能用小写英文字母/数字/连字符且以字母开头(思源内核限制),存为 custom-<属性名>。类型:text 文本 / number 数字 / checkbox 复选框 / date 日期 / datetime 日期时间 / tags 标签(多值) / list 列表(多值) / select 下拉 / link 链接。text/link 输入 [[ 提示思源文档、(( 提示思源块;tags/list 为多值芯片,输入框回车添加,输入 [[ 可按关键字筛选文档并直接加入一个双链值;选中后保存为思源链接格式,面板只显示名称,右键链接可打开/编辑/复制/移除。未配置的属性按文本处理;属性名与属性值都有自动补全", this.docPropertiesSchemaInput);

        // ---------- 运行内核 ----------
        // 默认运行内核:代码块(内核模式)/py 文件 ▶ 运行/ipynb 共用的全局兜底环境。
        // 选项含内置内核 + 本机全部 Jupyter kernelspec + conda 环境自动扫描结果
        this.kernelDefaultSelect = document.createElement("select");
        this.kernelDefaultSelect.className = "b3-select";
        this.kernelDefaultSelect.innerHTML = `<option value="syfe">内置 Python 内核</option>`;
        addRow("jupyter", "默认运行内核", "代码块(内核模式)、py 文件的 ▶ 运行、ipynb 在没有单独选过内核时,都用这个环境。conda 环境无需注册 kernelspec(自动扫描,环境需装有 ipykernel);单个文档/笔记本仍可在内核菜单里另行选择,会覆盖此默认", this.kernelDefaultSelect);
        void (async () => {
            // 异步填充动态选项并回显当前全局默认
            try {
                await loadKernelChoices();
                const specs = await listKernelSpecs();
                for (const spec of specs) {
                    const choice = {kind: "jupyter" as const, specName: spec.name, specResourceDir: spec.resourceDir};
                    const opt = document.createElement("option");
                    opt.value = JSON.stringify(choice);
                    const display = spec.displayName || spec.name;
                    opt.textContent = display.startsWith("conda:") ? display : `Jupyter · ${display}`;
                    this.kernelDefaultSelect!.appendChild(opt);
                }
            } catch {
                // 列不出来就只有内置内核一项
            }
            const cur = getKernelChoice(DEFAULT_KERNEL_ID);
            if (cur && cur.kind === "jupyter") {
                for (const opt of Array.from(this.kernelDefaultSelect!.options)) {
                    try {
                        const v = JSON.parse(opt.value);
                        if (v.specName === cur.specName) { this.kernelDefaultSelect!.value = opt.value; break; }
                    } catch {
                        // 忽略非法值
                    }
                }
            }
        })();

        // ---------- 内置 Python 环境 / Notebook 换行(对齐参考 jupyter 设置页) ----------
        this.builtinPythonEnvSelect = document.createElement("select");
        this.builtinPythonEnvSelect.className = "b3-select";
        const fillBuiltinPythonEnvOptions = (selectedId: string): number => {
            const sel = this.builtinPythonEnvSelect!;
            sel.innerHTML = `<option value="">自动探测（PATH → py.exe → Program Files）</option>`;
            let envs: Array<{id: string; name: string; cmd: string; args: string[]}> = [];
            try {
                envs = discoverPythonEnvs();
            } catch {
                envs = [];
            }
            for (const env of envs) {
                const opt = document.createElement("option");
                opt.value = env.id;
                opt.textContent = env.name;
                opt.title = `${env.cmd}${env.args?.length ? " " + env.args.join(" ") : ""}`;
                sel.appendChild(opt);
            }
            sel.value = selectedId;
            if (sel.value !== selectedId) sel.value = "";
            return envs.length;
        };
        const initialBuiltinPythonPrefs = loadBuiltinPythonPrefs();
        fillBuiltinPythonEnvOptions(initialBuiltinPythonPrefs.envId);
        addRow("jupyter", "内置 Python 环境", "内置 Python 内核（代码块内核模式、py 文件 ▶ 运行、ipynb 默认环境）使用的解释器：自动发现 conda / venv / 系统 Python。选中环境优先于自定义解释器路径；切换环境会自动重启正在运行的内置内核，避免旧解释器里的变量状态被悄悄沿用", this.builtinPythonEnvSelect);

        this.builtinPythonPathInput = document.createElement("input");
        this.builtinPythonPathInput.type = "text";
        this.builtinPythonPathInput.className = "b3-text-field";
        this.builtinPythonPathInput.placeholder = "例如 C:\\Python312\\python.exe";
        this.builtinPythonPathInput.value = initialBuiltinPythonPrefs.interpreterPath;
        this.builtinPythonPathInput.title = "留空 = 自动探测；若上方选中了环境，以选中的环境为准";
        addRow("jupyter", "自定义 Python 解释器路径", "留空自动探测（PATH → py.exe → Program Files）。未在上方选择环境时生效；修改后自动重启已运行的内置内核，下次启动即使用新解释器", this.builtinPythonPathInput);

        this.builtinPythonRescanBtn = document.createElement("button");
        this.builtinPythonRescanBtn.className = "b3-button b3-button--outline";
        this.builtinPythonRescanBtn.textContent = "重新扫描 Python 环境";
        addRow("jupyter", "重新扫描环境", "重新读取 conda 注册表、常见 conda 根目录、当前激活虚拟环境与 ~/.virtualenvs、~/.venvs，刷新上方环境下拉选项", this.builtinPythonRescanBtn);

        this.notebookWrapInput = document.createElement("input");
        this.notebookWrapInput.type = "checkbox";
        this.notebookWrapInput.className = "b3-switch";
        this.notebookWrapInput.checked = this.config.notebookWrap !== false;
        addRow("jupyter", "Notebook 代码自动换行", "控制 Jupyter Notebook 代码单元格与原始 JSON 编辑器的自动换行（默认开，对齐参考 jupyter 设置）；关闭后超宽代码横向滚动，对之后创建或重新打开的单元格生效", this.notebookWrapInput);

        const applyBuiltinPythonFromSettings = () => {
            const before = JSON.stringify(loadBuiltinPythonPrefs());
            const next = configureBuiltinPython({
                envId: this.builtinPythonEnvSelect?.value || "",
                interpreterPath: this.builtinPythonPathInput?.value || "",
            });
            const changed = before !== JSON.stringify(next.prefs);
            if (!changed) return next;
            void disposeAllKernels();
            if (next.activeEnv) {
                showMessage(`已切换内置 Python 环境：${next.activeEnv.name}，正在重启内核`, 3200, "info");
            } else if (next.interpreterOverride) {
                showMessage(`已使用自定义 Python 解释器：${next.interpreterOverride}`, 3200, "info");
            } else {
                showMessage(next.resolved ? "内置 Python 内核已恢复自动探测" : "所选 Python 环境当前不存在，已恢复自动探测", 3200, "info");
            }
            return next;
        };
        this.builtinPythonEnvSelect.addEventListener("change", applyBuiltinPythonFromSettings);
        this.builtinPythonPathInput.addEventListener("change", applyBuiltinPythonFromSettings);
        this.builtinPythonRescanBtn.addEventListener("click", () => {
            const prefs = loadBuiltinPythonPrefs();
            const count = fillBuiltinPythonEnvOptions(prefs.envId);
            const effectiveId = this.builtinPythonEnvSelect?.value || "";
            if (effectiveId !== prefs.envId) {
                configureBuiltinPython({envId: effectiveId, interpreterPath: this.builtinPythonPathInput?.value || prefs.interpreterPath});
                void disposeAllKernels();
            }
            showMessage(count > 0 ? `已扫描到 ${count} 个 Python 环境` : "未发现额外的 Python 环境，将使用自动探测", 3200, "info");
        });

        // ---------- 页面注册(树顺序) ----------
        addRowsPage("appearance", "外观");
        addRowsPage("messages", "消息中心");
        addRowsPage("dictionary", "词典与生词本");
        addRowsPage("openFiles", "文件与打开");
        addRowsPage("imageAi", "AI 图片索引");
        addRowsPage("office", "Office");
        addRowsPage("media", "音视频播放器");
        addRowsPage("virtualTree", "虚拟文档树");
        addRowsPage("docBreadcrumb", "文档面包屑");
        addRowsPage("docHierarchyNav", "文档层级导航");
        addRowsPage("planner", "习惯与目标");
        addRowsPage("tags", "标签");
        addRowsPage("fileTree", "文件树");
        addRowsPage("baiduPan", "百度网盘");
        addRowsPage("onedrive", "OneDrive");
        addRowsPage("outlookMail", "Outlook 邮箱");
        addRowsPage("imapMail", "IMAP 邮箱(QQ/网易)");
        addRowsPage("gitRepo", "Git 仓库");
        addRowsPage("library", "插件库");
        addRowsPage("terminal", "终端");
        addRowsPage("newTab", "新标签页");
        addRowsPage("lanSync", "局域网同步");
        addRowsPage("docProperties", "文档属性");
        addRowsPage("jupyter", "运行内核");
        addRowsPage("tools", "工具与诊断");

        // ---------- 浏览器（并入自 siyuan-plugin-browser） ----------
        // 总开关默认关：浏览器会接管网内链接、注册浏览器页签与三个 Dock、加载
        // Chrome 扩展，对只用编辑器/文件树的用户是纯额外开销。
        if (!isMobileFrontend()) {
            this.browserEnabledInput = document.createElement("input");
            this.browserEnabledInput.type = "checkbox";
            this.browserEnabledInput.className = "b3-switch";
            addRow(
                "browser",
                "启用网页浏览器",
                "多页签 webview 浏览器、书签/历史/下载面板、网页摘录与标注、Chrome 扩展、广告过滤；开启后思源里点击的 http(s) 链接也可改由插件打开。默认关闭，开启或关闭都需要重启思源才完全生效",
                this.browserEnabledInput,
            );

            // 浏览器细分设置并入同一个设置弹窗；不再切到思源原生插件设置页。
            // 浏览器运行时关闭时 settingsStore 还没初始化，先给入口提示，启用重启后自动出现。
            const browserStore = (this as any).settingsStore as any;
            const browserHost = document.createElement("div");
            browserHost.className = "syfe-set__page syfe-set__formpage";
            if (browserStore) {
                const browserForm = new BrowserSettingsDialog(browserStore, this.i18n);
                browserForm.extensionOpener = () => (this as any).extensionHost?.openManager(this.i18n);
                browserForm.extensionsDirMigrator = async (target: string) => {
                    const host = (this as any).extensionHost;
                    if (!host?.migrateExtensionsDir) return {ok: false, error: "extension host unavailable"};
                    return await host.migrateExtensionsDir(target);
                };
                // mount 是异步的；保存按钮可能在表单尚未挂完时点击，先等它完成，
                // 否则第一次保存会被静默跳过。
                const browserFormReady = browserForm.mount(browserHost).catch((e) => {
                    console.error("[siyuan-virtual-tree] 构建浏览器设置页失败:", e);
                });
                panel.addPage({
                    id: "browserSettings",
                    label: "浏览器设置",
                    parent: "browser",
                    build: () => browserHost,
                    save: async () => {
                        await browserFormReady;
                        return browserForm.save(true);
                    },
                });
            } else {
                browserHost.innerHTML = `<div class="syfe-set__empty">浏览器细分设置需要先启用网页浏览器并重启思源；启用后本页会自动出现。</div>`;
                panel.addPage({
                    id: "browserSettings",
                    label: "浏览器设置",
                    parent: "browser",
                    build: () => browserHost,
                });
            }

            addRowsPage("browser", "浏览器");
        }
    }

    // 同步设置面板控件值为当前配置
    /** 局域网同步配置(服务端/实时监听/设备隧道/自动连接)跟随配置即时生效；设置保存与配置备份导入共用。 */
    private async applyLanSyncRuntimeSettings(): Promise<void> {
        resetLanSyncVerboseLog(this.config?.lanSyncVerboseLog === true, this.config?.lanSyncDebugFacilities);
        // 局域网同步服务端跟随设置即时生效(仅桌面端;启用/停用/端口/令牌变更都重启)
        if (!isMobileFrontend()) {
            try {
                if (this.config.lanSyncEnabled === true || this.config.lanTempReceiveEnabled === true) {
                    stopLanSyncServer();
                    await startLanSyncServer(this);
                } else if (isLanSyncServerRunning()) {
                    stopLanSyncServer();
                }
            } catch (e) {
                showMessage(`局域网同步服务端启动失败: ${(e as Error)?.message || e}`, 4000, "error");
            }
            // 首次启用时服务端会自动生成令牌:回填到输入框,连接串才能复制完整
            if (this.lanSyncTokenInput && this.config.lanSyncToken) {
                this.lanSyncTokenInput.value = this.config.lanSyncToken;
            }
            this.renderLanSyncInfo();
        }
        // 局域网任务变更后重启桌面端实时监听(自动定时器每轮直接读最新任务)
        try {
            startLanSyncLiveSync(this as any);
        } catch (e) {
            console.warn("[siyuan-file-editor] 局域网实时同步监听重启失败:", e);
        }
        // 设备发现开关/UDP 端口/广播间隔跟随设置即时生效（关闭时停止监听与广播）
        try {
            if (isDetachedSiYuanWindow()) stopLanDiscovery();
            else restartLanDiscovery(this);
        } catch (e) {
            console.warn("[siyuan-file-editor] 局域网设备发现配置应用失败:", e);
        }
        // 设备隧道 agent 跟随设置即时生效(移动端/桌面端都可)
        try {
            stopLanSyncAgent();
            if (this.agentConfigNow().enabled) {
                startLanSyncAgent(this);
            }
        } catch (e) {
            console.error("[siyuan-file-editor] 局域网同步 agent 启动失败:", e);
        }
        // 自动连接局域网同步开关跟随设置即时生效
        try {
            if (isLanSyncAutoConnectEnabled(this.config)) {
                startLanSyncAutoConnect(this as any);
                void triggerLanSyncAutoConnectNow(this as any, "settings");
            } else {
                stopLanSyncAutoConnect();
            }
        } catch (e) {
            console.warn("[siyuan-file-editor] 局域网自动连接开关应用失败:", e);
        }
    }

    private syncSettingUI(): void {
        if (this.daemonAutoStartInput) {
            try {
                const prefs = loadDaemonPrefs();
                this.daemonAutoStartInput.checked = prefs.autoStart;
                if (this.daemonShowTrayHotkeysInput) this.daemonShowTrayHotkeysInput.checked = prefs.showTrayHotkeys;
            } catch {
                this.daemonAutoStartInput.checked = true;
                if (this.daemonShowTrayHotkeysInput) this.daemonShowTrayHotkeysInput.checked = true;
            }
        }
        if (this.closeUnsavedSelect) this.closeUnsavedSelect.value = this.config.closeUnsavedAction || "ask";
        if (this.takeoverSplitOpenInput) this.takeoverSplitOpenInput.checked = this.config.takeoverSplitOpen === true;
        if (this.treeBacklinkIconInput) this.treeBacklinkIconInput.checked = this.config.treeBacklinkIcon !== false;
        if (this.backlinkScanAllTextInput) this.backlinkScanAllTextInput.checked = this.config.filesBacklinkScanAllText !== false;
        if (this.docWikilinkHintInput) this.docWikilinkHintInput.checked = this.config.docWikilinkHint !== false;
        if (this.siyuanBlockPreviewInput) this.siyuanBlockPreviewInput.checked = this.config.siyuanBlockPreview !== false;
        if (this.siyuanBlockPreviewMaxHeightInput) this.siyuanBlockPreviewMaxHeightInput.value = String(this.config.siyuanBlockPreviewMaxHeight ?? 320);
        if (this.siyuanBlockRefFormatSelect) this.siyuanBlockRefFormatSelect.value = this.config.siyuanBlockRefFormat === "wikilink" ? "wikilink" : "markdown";
        if (this.indexBlacklistInput) this.indexBlacklistInput.value = this.config.indexBlacklist ?? "";
        if (this.indexWhitelistInput) this.indexWhitelistInput.value = this.config.indexWhitelist ?? "";
        if (this.imageAutoIndexInput) this.imageAutoIndexInput.checked = this.config.imageAutoIndex === true;
        if (this.imageAutoIndexOnlyNewInput) this.imageAutoIndexOnlyNewInput.checked = this.config.imageAutoIndexOnlyNew !== false;
        if (this.imageAutoIndexWhitelistInput) this.imageAutoIndexWhitelistInput.value = this.config.imageAutoIndexWhitelist ?? "";
        if (this.imageAutoIndexBlacklistInput) this.imageAutoIndexBlacklistInput.value = this.config.imageAutoIndexBlacklist ?? "";
        if (this.imageAiPromptInput) this.imageAiPromptInput.value = this.config.imageAiPrompt ?? "";
        if (this.imageAiAutoClearCacheInput) this.imageAiAutoClearCacheInput.checked = this.config.imageAiAutoClearCache !== false;
        if (this.backlinkPanelHiddenInput) this.backlinkPanelHiddenInput.checked = this.config.backlinkPanelHidden === true;
        if (this.backlinkScanBlacklistInput) this.backlinkScanBlacklistInput.value = this.config.backlinkScanBlacklist ?? "";
        if (this.backlinkScanWhitelistInput) this.backlinkScanWhitelistInput.value = this.config.backlinkScanWhitelist ?? "";
        if (this.searchMaxSizeInput) {
            this.searchMaxSizeInput.value = String(Math.round(this.config.searchMaxFileSize / 1024));
        }
        if (this.searchWeightRulesInput) this.searchWeightRulesInput.value = this.config.searchWeightRules || "";
        if (this.fileTreeRootInput) this.fileTreeRootInput.value = this.config.fileTreeRoot;
        if (this.searchEverythingUrlInput) this.searchEverythingUrlInput.value = this.config.searchEverythingUrl || DEFAULT_CONFIG.searchEverythingUrl;
        if (this.searchAnytxtUrlInput) this.searchAnytxtUrlInput.value = this.config.searchAnytxtUrl || DEFAULT_CONFIG.searchAnytxtUrl;
        if (this.searchDownrankFoldersInput) this.searchDownrankFoldersInput.value = this.config.searchDownrankFolders || "";
        if (this.searchRecencyBoostSelect) this.searchRecencyBoostSelect.value = this.config.searchRecencyBoost || "off";
        if (this.searchFuzzinessSelect) this.searchFuzzinessSelect.value = this.config.searchFuzziness || "1";
        if (this.searchIgnoreDiacriticsInput) this.searchIgnoreDiacriticsInput.checked = this.config.searchIgnoreDiacritics !== false;
        if (this.searchShowPreviousResultsInput) this.searchShowPreviousResultsInput.checked = this.config.searchShowPreviousResults !== false;
        if (this.searchVimNavigationInput) this.searchVimNavigationInput.checked = this.config.searchVimNavigation === true;
        if (this.searchHighlightMatchesInput) this.searchHighlightMatchesInput.checked = this.config.searchHighlightMatches !== false;
        if (this.searchShowExcerptInput) this.searchShowExcerptInput.checked = this.config.searchShowExcerpt !== false;
        if (this.externalStorageRootInput) this.externalStorageRootInput.value = this.config.externalStorageRoot || "";
        if (this.terminalBackendSelect) this.terminalBackendSelect.value = this.config.terminalBackend || "auto";
        if (this.terminalServerUrlInput) this.terminalServerUrlInput.value = this.config.terminalServerUrl;
        if (this.siyuanWorkspacePathInput) this.siyuanWorkspacePathInput.value = this.config.siyuanWorkspacePath;
        if (this.terminalShellSelect) this.terminalShellSelect.value = this.config.terminalShell || "auto";
        if (this.terminalShowStatusBarInput) this.terminalShowStatusBarInput.checked = this.config.terminalShowStatusBar === true;
        if (this.terminalFontSizeInput) this.terminalFontSizeInput.value = String(this.config.terminalFontSize ?? 14);
        if (this.terminalFontFamilyInput) this.terminalFontFamilyInput.value = this.config.terminalFontFamily || "Menlo, Consolas, 'Courier New', monospace";
        if (this.terminalCursorStyleSelect) this.terminalCursorStyleSelect.value = this.config.terminalCursorStyle || "block";
        if (this.terminalCursorBlinkInput) this.terminalCursorBlinkInput.checked = this.config.terminalCursorBlink !== false;
        if (this.terminalScrollbackInput) this.terminalScrollbackInput.value = String(this.config.terminalScrollback ?? 5000);
        if (this.terminalThemeSelect) this.terminalThemeSelect.value = this.config.terminalTheme || "dark";
        if (this.terminalRestoreHistoryInput) this.terminalRestoreHistoryInput.checked = this.config.terminalRestoreHistory !== false;
        if (this.terminalShowTitlePrefixInput) this.terminalShowTitlePrefixInput.checked = this.config.terminalShowTitlePrefix === true;
        if (this.terminalRightClickSelect) this.terminalRightClickSelect.value = this.config.terminalRightClickAction || "default";
        if (this.markdownModeSelect) this.markdownModeSelect.value = this.config.markdownDefaultMode || "live";
        if (this.markdownAutoSaveSelect) this.markdownAutoSaveSelect.value = String(this.config.markdownAutoSaveSeconds || 0);
        if (this.statusIndicatorEnabledInput) this.statusIndicatorEnabledInput.checked = this.config.statusIndicatorEnabled !== false;
        if (this.savedStatusColorInput) this.savedStatusColorInput.value = /^#[0-9a-f]{6}$/i.test(this.config.savedStatusColor || "")
            ? this.config.savedStatusColor
            : DEFAULT_CONFIG.savedStatusColor;
        if (this.pendingStatusColorInput) this.pendingStatusColorInput.value = /^#[0-9a-f]{6}$/i.test(this.config.pendingStatusColor || "")
            ? this.config.pendingStatusColor
            : DEFAULT_CONFIG.pendingStatusColor;
        if (this.statusIconSizeInput) this.statusIconSizeInput.value = String(this.config.statusIconSizePx ?? DEFAULT_CONFIG.statusIconSizePx);
        if (this.cleanupHighPassEnabledInput) this.cleanupHighPassEnabledInput.checked = this.config.cleanupHighPassEnabled !== false;
        if (this.cleanupHighPassHzInput) this.cleanupHighPassHzInput.value = String(this.config.cleanupHighPassHz ?? DEFAULT_CONFIG.cleanupHighPassHz);
        if (this.cleanupNoiseGateEnabledInput) this.cleanupNoiseGateEnabledInput.checked = this.config.cleanupNoiseGateEnabled === true;
        if (this.cleanupNoiseGateThresholdDbInput) this.cleanupNoiseGateThresholdDbInput.value = String(this.config.cleanupNoiseGateThresholdDb ?? DEFAULT_CONFIG.cleanupNoiseGateThresholdDb);
        if (this.cleanupLevelingEnabledInput) this.cleanupLevelingEnabledInput.checked = this.config.cleanupLevelingEnabled === true;
        if (this.cleanupLevelingMakeupDbInput) this.cleanupLevelingMakeupDbInput.value = String(this.config.cleanupLevelingMakeupDb ?? DEFAULT_CONFIG.cleanupLevelingMakeupDb);
        if (this.releaseNotesUpdateInput) this.releaseNotesUpdateInput.checked = this.config.showReleaseNotesOnUpdate !== false;
        if (this.cleanupHighPassHzInput) this.cleanupHighPassHzInput.disabled = !(this.cleanupHighPassEnabledInput?.checked ?? true);
        if (this.cleanupNoiseGateThresholdDbInput) this.cleanupNoiseGateThresholdDbInput.disabled = !(this.cleanupNoiseGateEnabledInput?.checked ?? false);
        if (this.cleanupLevelingMakeupDbInput) this.cleanupLevelingMakeupDbInput.disabled = !(this.cleanupLevelingEnabledInput?.checked ?? false);
        if (this.rememberScrollPositionInput) this.rememberScrollPositionInput.checked = this.config.rememberScrollPosition !== false;
        if (this.scrollingRestoreModeSelect) this.scrollingRestoreModeSelect.value = this.config.scrollingRestoreMode || "cursor";
        if (this.scrollingRestoreDelayInput) this.scrollingRestoreDelayInput.value = String(this.config.scrollingRestoreDelay ?? 300);
        if (this.scrollingRestoreInitialOnlyInput) this.scrollingRestoreInitialOnlyInput.checked = this.config.scrollingRestoreInitialOnly === true;
        if (this.scrollingRememberSaveOnExitInput) this.scrollingRememberSaveOnExitInput.checked = this.config.scrollingRememberSaveOnExitOnly === true;
        if (this.scrollingRememberLimitInput) this.scrollingRememberLimitInput.value = String(this.config.scrollingRememberLimit ?? 2000);
        if (this.scrollingRememberKeepOldestInput) this.scrollingRememberKeepOldestInput.checked = this.config.scrollingRememberKeepOldest === true;
        if (this.scrollingRestorePdfInput) this.scrollingRestorePdfInput.checked = this.config.scrollingRestorePdf === true;
        if (this.markdownEditorSelect) this.markdownEditorSelect.value = "cm6";
        if (this.markdownReadingEngineSelect) this.markdownReadingEngineSelect.value = "cm6";
                if (this.cm6FoldAnywhereInput) this.cm6FoldAnywhereInput.checked = this.config.cm6FoldAnywhere !== false;
                if (this.cm6FoldStartMarkerInput) this.cm6FoldStartMarkerInput.value = this.config.cm6FoldStartMarker || DEFAULT_CONFIG.cm6FoldStartMarker;
                if (this.cm6FoldEndMarkerInput) this.cm6FoldEndMarkerInput.value = this.config.cm6FoldEndMarker || DEFAULT_CONFIG.cm6FoldEndMarker;
                if (this.cm6FoldLineStartMarkerInput) this.cm6FoldLineStartMarkerInput.value = this.config.cm6FoldLineStartMarker || DEFAULT_CONFIG.cm6FoldLineStartMarker;
                if (this.cm6FoldLineEndMarkerInput) this.cm6FoldLineEndMarkerInput.value = this.config.cm6FoldLineEndMarker || DEFAULT_CONFIG.cm6FoldLineEndMarker;
                if (this.cm6FoldAutoFoldInput) this.cm6FoldAutoFoldInput.checked = this.config.cm6FoldAutoFold !== false;
        if (this.cm6FoldRememberStateInput) this.cm6FoldRememberStateInput.checked = this.config.cm6FoldRememberState !== false;
                if (this.gitLineAuthoringInput) this.gitLineAuthoringInput.checked = this.config.gitLineAuthoring === true;
        if (this.gitEditorSignsInput) this.gitEditorSignsInput.checked = this.config.gitEditorSigns === true;
        if (this.gitConflictOursColorInput) this.gitConflictOursColorInput.value = this.config.gitConflictOursColor || GIT_CONFLICT_DEFAULT_COLORS.ours;
        if (this.gitConflictBaseColorInput) this.gitConflictBaseColorInput.value = this.config.gitConflictBaseColor || GIT_CONFLICT_DEFAULT_COLORS.base;
        if (this.gitConflictTheirsColorInput) this.gitConflictTheirsColorInput.value = this.config.gitConflictTheirsColor || GIT_CONFLICT_DEFAULT_COLORS.theirs;
        if (this.gitAutoBackupMinutesInput) this.gitAutoBackupMinutesInput.value = String(Math.max(0, Number(this.config.gitAutoBackupMinutes) || 0));
        if (this.gitAutoBackupRootInput) this.gitAutoBackupRootInput.value = this.config.gitAutoBackupRoot || "";
        if (this.gitAutoBackupMessageInput) this.gitAutoBackupMessageInput.value = this.config.gitAutoBackupMessage || "";
        if (this.gitAutoPullStartupInput) this.gitAutoPullStartupInput.checked = this.config.gitAutoPullStartup === true;
        if (this.gitUpdateSubmodulesInput) this.gitUpdateSubmodulesInput.checked = this.config.gitUpdateSubmodules === true;
        if (this.gitSubmoduleRecurseCheckoutInput) this.gitSubmoduleRecurseCheckoutInput.checked = this.config.gitSubmoduleRecurseCheckout === true;
        if (this.gitLimitToVaultInput) this.gitLimitToVaultInput.checked = this.config.gitLimitToVault === true;
        if (this.hoverEditorInput) this.hoverEditorInput.checked = this.config.hoverEditor !== false;
        if (this.hoverEditorTriggerDelayInput) this.hoverEditorTriggerDelayInput.value = String(this.config.hoverEditorTriggerDelay ?? 300);
        if (this.hoverEditorCloseDelayInput) this.hoverEditorCloseDelayInput.value = String(this.config.hoverEditorCloseDelay ?? 600);
        if (this.hoverEditorAutoPinInput) this.hoverEditorAutoPinInput.value = this.config.hoverEditorAutoPin === "always" ? "always" : "onMove";
        if (this.hoverEditorInitialWidthInput) this.hoverEditorInitialWidthInput.value = this.config.hoverEditorInitialWidth || "400px";
        if (this.hoverEditorInitialHeightInput) this.hoverEditorInitialHeightInput.value = this.config.hoverEditorInitialHeight || "340px";
        if (this.hoverEditorAutoFocusInput) this.hoverEditorAutoFocusInput.checked = this.config.hoverEditorAutoFocus !== false;
        if (this.hoverEditorRollDownInput) this.hoverEditorRollDownInput.checked = this.config.hoverEditorRollDown === true;
        if (this.hoverEditorTriggerEmbedsInput) this.hoverEditorTriggerEmbedsInput.checked = this.config.hoverEditorTriggerEmbeds === true;
        if (this.hoverEditorTriggerHeadingsInput) this.hoverEditorTriggerHeadingsInput.checked = this.config.hoverEditorTriggerHeadings !== false;
        if (this.hoverEditorTriggerBlocksInput) this.hoverEditorTriggerBlocksInput.checked = this.config.hoverEditorTriggerBlocks !== false;
        if (this.hoverEditorTriggerFootnotesInput) this.hoverEditorTriggerFootnotesInput.checked = this.config.hoverEditorTriggerFootnotes === true;
        if (this.hoverEditorImageZoomInput) this.hoverEditorImageZoomInput.checked = this.config.hoverEditorImageZoom !== false;
        if (this.cm6ChineseWordSelectInput) this.cm6ChineseWordSelectInput.checked = this.config.cm6ChineseWordSelect !== false;
        if (this.cm6ChineseWordMoveInput) this.cm6ChineseWordMoveInput.checked = this.config.cm6ChineseWordMove !== false;
        if (this.cm6ChineseWordDictInput) this.cm6ChineseWordDictInput.value = String(this.config.cm6ChineseWordDict || "");
        if (this.codeEmbedsInput) this.codeEmbedsInput.checked = this.config.codeEmbeds !== false;
        if (this.codeTagSearchInput) this.codeTagSearchInput.checked = this.config.codeTagSearch !== false;
        if (this.codeHoverPreviewInput) this.codeHoverPreviewInput.checked = this.config.codeHoverPreview !== false;
        if (this.codeShowPathInEmbedInput) this.codeShowPathInEmbedInput.checked = this.config.codeShowPathInEmbed !== false;
        if (this.codeImportFolderInput) this.codeImportFolderInput.value = this.config.codeImportFolder || "projects";
        if (this.codeImportRespectGitignoreInput) this.codeImportRespectGitignoreInput.checked = this.config.codeImportRespectGitignore !== false;
        if (this.tracetimeBlocksInput) this.tracetimeBlocksInput.checked = this.config.tracetimeBlocks !== false;
        if (this.cm6CenteredCursorInput) this.cm6CenteredCursorInput.checked = this.config.cm6CenteredCursor === true;
        if (this.cm6CenteredCursorRadiusInput) this.cm6CenteredCursorRadiusInput.value = String(this.config.cm6CenteredCursorRadius ?? 50);
        if (this.cm6CenteredCursorSmoothnessInput) this.cm6CenteredCursorSmoothnessInput.value = String(this.config.cm6CenteredCursorSmoothness ?? 25);
        if (this.cm6CenteredCursorInstantEditInput) this.cm6CenteredCursorInstantEditInput.checked = this.config.cm6CenteredCursorInstantEdit !== false;
        if (this.cm6CenteredCursorMouseInput) this.cm6CenteredCursorMouseInput.checked = this.config.cm6CenteredCursorMouse === true;
        if (this.cm6CenteredCursorSelectionInput) this.cm6CenteredCursorSelectionInput.checked = this.config.cm6CenteredCursorSelection === true;
        if (this.syncEmbedsEditableInput) this.syncEmbedsEditableInput.checked = this.config.syncEmbedsEditable !== false;
        if (this.syncEmbedsShowTitleInput) this.syncEmbedsShowTitleInput.checked = this.config.syncEmbedsShowTitle !== false;
        if (this.syncEmbedsCalloutInput) this.syncEmbedsCalloutInput.checked = this.config.syncEmbedsCallout === true;
        if (this.syncEmbedsCollapsePropsInput) this.syncEmbedsCollapsePropsInput.checked = this.config.syncEmbedsCollapseProps !== false;
        if (this.syncEmbedsHeightInput) this.syncEmbedsHeightInput.value = this.config.syncEmbedsHeight || "auto";
        if (this.syncEmbedsMaxHeightInput) this.syncEmbedsMaxHeightInput.value = this.config.syncEmbedsMaxHeight || "360px";
        if (this.syncEmbedsGapInput) this.syncEmbedsGapInput.value = this.config.syncEmbedsGap || "16px";
        if (this.syncEmbedsAutoRefreshInput) this.syncEmbedsAutoRefreshInput.checked = this.config.syncEmbedsAutoRefresh !== false;
        if (this.syncEmbedsShowFocusHighlightInput) this.syncEmbedsShowFocusHighlightInput.checked = this.config.syncEmbedsShowFocusHighlight !== false;
        if (this.syncEmbedsShowHeaderHintsInput) this.syncEmbedsShowHeaderHintsInput.checked = this.config.syncEmbedsShowHeaderHints !== false;
        if (this.syncEmbedsLazyLoadThresholdSelect) {
            const lazy = this.config.syncEmbedsLazyLoadThreshold || "100px";
            this.syncEmbedsLazyLoadThresholdSelect.value = ["0px", "100px", "200px", "500px"].includes(lazy) ? lazy : "100px";
        }
        if (this.syncEmbedsCommandInterceptionInput) this.syncEmbedsCommandInterceptionInput.checked = this.config.syncEmbedsCommandInterception !== false;
        if (this.syncEmbedsHideLinkedMentionsInput) this.syncEmbedsHideLinkedMentionsInput.checked = this.config.syncEmbedsHideLinkedMentions !== false;
        if (this.syncEmbedsDebugModeInput) this.syncEmbedsDebugModeInput.checked = this.config.syncEmbedsDebugMode === true;
        if (this.scrollingButtonsSelect) this.scrollingButtonsSelect.value = this.config.scrollingButtonsPosition || "off";
        if (this.scrollingReadingKeysInput) this.scrollingReadingKeysInput.checked = this.config.scrollingReadingKeys === true;
        if (this.scrollingLineLengthEnabledInput) this.scrollingLineLengthEnabledInput.checked = this.config.scrollingLineLengthEnabled === true;
        if (this.scrollingLineLengthInput) this.scrollingLineLengthInput.value = this.config.scrollingLineLength || "760px";
        if (this.scrollingScrollbarModeSelect) this.scrollingScrollbarModeSelect.value = this.config.scrollingScrollbarMode || "default";
        if (this.scrollingFileTreeHorizontalInput) this.scrollingFileTreeHorizontalInput.checked = this.config.scrollingFileTreeHorizontal === true;
        if (this.scrollingCodeBlockScrollInput) this.scrollingCodeBlockScrollInput.checked = this.config.scrollingCodeBlockScroll === true;
        if (this.scrollingMathJaxScrollInput) this.scrollingMathJaxScrollInput.checked = this.config.scrollingMathJaxScroll === true;
        if (this.scrollingRibbonButtonsInput) this.scrollingRibbonButtonsInput.checked = this.config.scrollingRibbonButtons === true;
        if (this.cm6FormatToolbarInput) this.cm6FormatToolbarInput.checked = this.config.cm6FormatToolbar === true;
        if (this.cm6GutterOpacityInput) this.cm6GutterOpacityInput.value = String(this.config.cm6GutterOpacity ?? 0.4);
        if (this.cm6HighlightActiveLineInput) this.cm6HighlightActiveLineInput.checked = this.config.cm6HighlightActiveLine === true;
        if (this.globalReadingModeInput) this.globalReadingModeInput.checked = this.config.globalReadingMode !== false;
        if (this.mobileDefaultReadOnlyInput) this.mobileDefaultReadOnlyInput.checked = this.config.mobileDefaultReadOnly === true;
        if (this.versionKeepCountInput) this.versionKeepCountInput.value = String(this.config.versionKeepCount ?? 10);
        if (this.versionAutoSaveMinutesInput) this.versionAutoSaveMinutesInput.value = String(this.config.versionAutoSaveMinutes ?? 0);
        if (this.versionMaxAutoVersionsInput) this.versionMaxAutoVersionsInput.value = String(this.config.versionMaxAutoVersions ?? 0);
        if (this.versionAllowedExtensionsInput) this.versionAllowedExtensionsInput.value = this.config.versionAllowedExtensions || "";
        if (this.versionSnapshotOnCloseInput) this.versionSnapshotOnCloseInput.checked = this.config.versionSnapshotOnClose === true;
        if (this.versionOnWriteEnabledInput) this.versionOnWriteEnabledInput.checked = this.config.versionOnWriteEnabled !== false;
        if (this.versionMaxOnWriteVersionsInput) this.versionMaxOnWriteVersionsInput.value = String(this.config.versionMaxOnWriteVersions ?? 10);
        if (this.deleteModeSelect) this.deleteModeSelect.value = this.config.deleteMode || "plugin";
        // 音视频快捷键:显示规范化串(空 = 禁用)
        if (this.mediaHotkeyMarkInput) this.mediaHotkeyMarkInput.value = formatHotkey(this.config.mediaHotkeyMark);
        if (this.mediaHotkeyInsertInput) this.mediaHotkeyInsertInput.value = formatHotkey(this.config.mediaHotkeyInsert);
        if (this.newTabReplacePlusInput) this.newTabReplacePlusInput.checked = this.config.newTabReplacePlus !== false;
        if (this.openHomeOnStartupInput) this.openHomeOnStartupInput.checked = this.config.openHomeOnStartup === true;
        if (this.startTabTitleInput) this.startTabTitleInput.value = this.config.startTabTitle || "";
        if (this.scriptMenuFolderInput) this.scriptMenuFolderInput.value = this.config.scriptMenuFolder || "scripts/obsidian";
        if (this.deleteCleanupInput) this.deleteCleanupInput.checked = this.config.deleteCleanup !== false;
        if (this.emptyFolderBehaviorSelect) this.emptyFolderBehaviorSelect.value = this.config.emptyFolderBehavior || DEFAULT_CONFIG.emptyFolderBehavior || "delete-with-parents";
        if (this.deleteEmptyNoteFoldersInput) this.deleteEmptyNoteFoldersInput.checked = this.config.deleteEmptyNoteFolders !== false;
        if (this.shouldRenameAttachmentFolderInput) this.shouldRenameAttachmentFolderInput.checked = this.config.shouldRenameAttachmentFolder !== false;
        if (this.shouldRenameAttachmentFilesInput) this.shouldRenameAttachmentFilesInput.checked = this.config.shouldRenameAttachmentFiles === true;
        if (this.shouldUpdateFileNameAliasesInput) this.shouldUpdateFileNameAliasesInput.checked = this.config.shouldUpdateFileNameAliases !== false;
        if (this.shouldDeleteConflictingAttachmentsInput) this.shouldDeleteConflictingAttachmentsInput.checked = this.config.shouldDeleteConflictingAttachments === true;
        if (this.shouldRescueSharedAttachmentsInput) this.shouldRescueSharedAttachmentsInput.checked = this.config.shouldRescueSharedAttachments === true;
        if (this.rescueSharedAttachmentModeSelect) this.rescueSharedAttachmentModeSelect.value = this.config.rescueSharedAttachmentMode === "skip" ? "skip" : "prompt";
        if (this.notePrioritiesInput) this.notePrioritiesInput.value = this.config.notePriorities ?? "";
        if (this.renameDeleteScopeIncludeInput) this.renameDeleteScopeIncludeInput.value = this.config.renameDeleteScopeInclude ?? DEFAULT_CONFIG.renameDeleteScopeInclude ?? "";
        if (this.renameDeleteScopeExcludeInput) this.renameDeleteScopeExcludeInput.value = this.config.renameDeleteScopeExclude ?? DEFAULT_CONFIG.renameDeleteScopeExclude ?? "";
        if (this.deleteCleanupAttachmentEndingsInput) this.deleteCleanupAttachmentEndingsInput.value = this.config.deleteCleanupAttachmentEndings ?? DEFAULT_CONFIG.deleteCleanupAttachmentEndings ?? "";
        if (this.deleteCleanupAttachmentPropertiesInput) this.deleteCleanupAttachmentPropertiesInput.value = this.config.deleteCleanupAttachmentProperties ?? DEFAULT_CONFIG.deleteCleanupAttachmentProperties ?? "";
        if (this.startSearchBlocksInput) this.startSearchBlocksInput.checked = this.config.startSearchBlocks !== false;
        if (this.startSearchWebUrlInput) this.startSearchWebUrlInput.value = this.config.startSearchWebUrl || DEFAULT_CONFIG.startSearchWebUrl;
        if (this.lanSyncEnabledInput) this.lanSyncEnabledInput.checked = this.config.lanSyncEnabled === true;
        if (this.lanSyncPortInput) this.lanSyncPortInput.value = String(this.config.lanSyncPort || 39099);
        if (this.lanSyncListenHostInput) this.lanSyncListenHostInput.value = normalizeLanSyncListenHost(this.config.lanSyncListenHost);
        if (this.lanSyncDeviceNameInput) this.lanSyncDeviceNameInput.value = this.config.lanSyncDeviceName || "";
        if (this.lanSyncOverwriteRemoteDevNamesInput) this.lanSyncOverwriteRemoteDevNamesInput.checked = this.config.lanSyncOverwriteRemoteDevNames === true;
        if (this.lanSyncTokenInput) this.lanSyncTokenInput.value = this.config.lanSyncToken || "";
        if (this.lanTempReceiveDirInput) this.lanTempReceiveDirInput.value = this.config.lanTempReceiveDir || "";
        if (this.lanTempOverwriteInput) this.lanTempOverwriteInput.checked = this.config.lanTempOverwrite === true;
        if (this.lanTempAutoAcceptFavoritesOnlyInput) this.lanTempAutoAcceptFavoritesOnlyInput.checked = this.config.lanTempAutoAcceptFavoritesOnly === true;
        if (this.lanTempReceivePinInput) this.lanTempReceivePinInput.value = String(this.config.lanTempReceivePin || "");
        if (this.lanTempCreateChecksumsInput) this.lanTempCreateChecksumsInput.checked = this.config.lanTempCreateChecksums === true;
        if (this.lanTempVerifyChecksumsInput) this.lanTempVerifyChecksumsInput.checked = this.config.lanTempVerifyChecksums !== false;
        if (this.lanTempSaveHistoryInput) this.lanTempSaveHistoryInput.checked = this.config.lanTempSaveHistory !== false;
        if (this.lanTempLocalSendCompatInput) this.lanTempLocalSendCompatInput.checked = this.config.lanTempLocalSendCompat !== false;
        if (this.lanTempAutoFinishInput) this.lanTempAutoFinishInput.checked = this.config.lanTempAutoFinish === true;
        this.renderLanSyncInfo();
        if (this.lanSyncOnStartupInput) this.lanSyncOnStartupInput.checked = this.config.lanSyncOnStartup === true;
        if (this.lanSyncAutoMinutesInput) this.lanSyncAutoMinutesInput.value = String(this.config.lanSyncAutoMinutes ?? 1);
        if (this.lanSyncAutoSwitchInput) this.lanSyncAutoSwitchInput.checked = this.config.lanSyncAutoSwitch !== false;
        if (this.lanSyncAutoConnectInput) this.lanSyncAutoConnectInput.checked = this.config.lanSyncAutoConnect !== false;
        if (this.lanSyncForceModeInput) this.lanSyncForceModeInput.value = this.config.lanSyncForceMode === "force-start" || this.config.lanSyncForceMode === "force-stop" ? this.config.lanSyncForceMode : "";
        if (this.lanSyncMaxFolderConcurrencyInput) {
            const rawMax = this.config.lanSyncMaxFolderConcurrency;
            this.lanSyncMaxFolderConcurrencyInput.value = rawMax === undefined || rawMax === null ? "" : String(rawMax);
        }
        if (this.lanSyncProgressIntervalSecInput) {
            const rawInterval = this.config.lanSyncProgressIntervalSec;
            this.lanSyncProgressIntervalSecInput.value = rawInterval === undefined || rawInterval === null ? "" : String(rawInterval);
        }
        if (this.lanSyncMaxSendKbpsInput) {
            const rawSend = this.config.lanSyncMaxSendKbps;
            this.lanSyncMaxSendKbpsInput.value = rawSend === undefined || rawSend === null ? "0" : String(rawSend);
        }
        if (this.lanSyncMaxRecvKbpsInput) {
            const rawRecv = this.config.lanSyncMaxRecvKbps;
            this.lanSyncMaxRecvKbpsInput.value = rawRecv === undefined || rawRecv === null ? "0" : String(rawRecv);
        }
        if (this.lanSyncLimitBandwidthInLanInput) this.lanSyncLimitBandwidthInLanInput.checked = this.config.lanSyncLimitBandwidthInLan !== false;
        if (this.lanSyncAlwaysLocalNetsInput) this.lanSyncAlwaysLocalNetsInput.value = normalizeLanAlwaysLocalNets(this.config.lanSyncAlwaysLocalNets).join(", ");
        if (this.lanSyncReconnectIntervalSecInput) {
            const rawReconnect = this.config.lanSyncReconnectIntervalSec;
            this.lanSyncReconnectIntervalSecInput.value = rawReconnect === undefined || rawReconnect === null ? "5" : String(normalizeLanSyncReconnectIntervalSec(rawReconnect));
        }
        if (this.lanSyncMaxConcurrentIncomingMbInput) {
            const rawIncoming = this.config.lanSyncMaxConcurrentIncomingMb;
            this.lanSyncMaxConcurrentIncomingMbInput.value = rawIncoming === undefined || rawIncoming === null ? "0" : String(rawIncoming);
        }
        if (this.lanSyncMinHomeDiskFreeInput) this.lanSyncMinHomeDiskFreeInput.value = normalizeLanMinHomeDiskFree(this.config.lanSyncMinHomeDiskFree);
        if (this.lanSyncBackupPasswordInput) this.lanSyncBackupPasswordInput.value = String(this.config.lanSyncBackupPassword || "");
        if (this.lanSyncBackupDirInput) this.lanSyncBackupDirInput.value = String(this.config.lanSyncBackupDir || "");
        if (this.lanSyncAuditEnabledInput) this.lanSyncAuditEnabledInput.checked = this.config.lanSyncAuditEnabled === true;
        if (this.lanSyncAuditFileInput) this.lanSyncAuditFileInput.value = String(this.config.lanSyncAuditFile || "");
        if (this.lanSyncVerboseLogInput) this.lanSyncVerboseLogInput.checked = this.config.lanSyncVerboseLog === true;
        if (this.lanSyncDebugFacilitiesInput) this.lanSyncDebugFacilitiesInput.value = normalizeLanDebugFacilitiesText(this.config.lanSyncDebugFacilities);
        if (this.lanSyncLowPriorityInput) this.lanSyncLowPriorityInput.checked = this.config.lanSyncLowPriority === true;
        if (this.lanSyncShowExactTimesInput) this.lanSyncShowExactTimesInput.checked = this.config.lanSyncShowExactTimes === true;
        {
            const g = normalizeLanGlobalRunConditions(this.config);
            if (this.lanSyncRunConditionsEnabledInput) this.lanSyncRunConditionsEnabledInput.checked = g.enabled;
            if (this.lanSyncRunWifiOnlyInput) this.lanSyncRunWifiOnlyInput.checked = g.wifiOnly;
            if (this.lanSyncRunAllowMobileDataInput) this.lanSyncRunAllowMobileDataInput.checked = g.allowMobileData;
            if (this.lanSyncRunAllowMeteredWifiInput) this.lanSyncRunAllowMeteredWifiInput.checked = g.allowMeteredWifi;
            if (this.lanSyncRunAllowRoamingInput) this.lanSyncRunAllowRoamingInput.checked = g.allowRoaming;
            if (this.lanSyncRunUseWifiWhitelistInput) this.lanSyncRunUseWifiWhitelistInput.checked = g.useWifiWhitelist;
            if (this.lanSyncRunWifiWhitelistInput) this.lanSyncRunWifiWhitelistInput.value = g.wifiWhitelist;
            if (this.lanSyncRunPowerSourceInput) this.lanSyncRunPowerSourceInput.value = g.powerSource;
            if (this.lanSyncRunMinBatteryPctInput) this.lanSyncRunMinBatteryPctInput.value = String(g.minBatteryPct);
            if (this.lanSyncRunRespectBatterySavingInput) this.lanSyncRunRespectBatterySavingInput.checked = g.respectBatterySaving;
            if (this.lanSyncRunRespectMasterSyncInput) this.lanSyncRunRespectMasterSyncInput.checked = g.respectMasterSync;
            if (this.lanSyncRunAllowFlightModeInput) this.lanSyncRunAllowFlightModeInput.checked = g.allowFlightMode;
            if (this.lanSyncRunTimeScheduleInput) this.lanSyncRunTimeScheduleInput.checked = g.timeSchedule;
            if (this.lanSyncRunSyncDurationMinInput) this.lanSyncRunSyncDurationMinInput.value = String(g.syncDurationMin);
            if (this.lanSyncRunSleepIntervalMinInput) this.lanSyncRunSleepIntervalMinInput.value = String(g.sleepIntervalMin);
        }
        this.renderLanKnownWifiList("");
        setTimeout(() => {
            if (this.lanSyncKnownWifiListEl?.isConnected) this.refreshLanKnownWifiList(true);
        }, 30);
        if (this.lanDiscoveryEnabledInput) this.lanDiscoveryEnabledInput.checked = this.config.lanDiscoveryEnabled !== false;
        if (this.lanDiscoveryPortInput) this.lanDiscoveryPortInput.value = String(this.config.lanDiscoveryPort ?? 39098);
        if (this.lanDiscoveryIntervalSecInput) this.lanDiscoveryIntervalSecInput.value = String(this.config.lanDiscoveryIntervalSec ?? 5);
        if (this.lanDiscoveryMulticastInput) this.lanDiscoveryMulticastInput.checked = this.config.lanDiscoveryMulticast !== false;
        if (this.lanDiscoveryMulticastAddrInput) this.lanDiscoveryMulticastAddrInput.value = String(this.config.lanDiscoveryMulticastAddr || "");
        if (this.lanSyncMobileMaxInput) this.lanSyncMobileMaxInput.value = String(this.config.lanSyncMobileMaxMb || 20);
        if (this.syncIgnorePathInput) this.syncIgnorePathInput.value = this.config.syncIgnorePath ?? DEFAULT_SYNC_IGNORE_PATH;
        if (this.odSyncOnStartupInput) this.odSyncOnStartupInput.checked = this.config.odSyncOnStartup === true;
        if (this.odMobileStatusInput) this.odMobileStatusInput.checked = this.config.odMobileStatusEnabled === true;
        if (this.syncHistoryKeepDaysInput) this.syncHistoryKeepDaysInput.value = String(this.config.syncHistoryKeepDays ?? 30);
        if (this.syncHistoryMaxMBInput) this.syncHistoryMaxMBInput.value = String(this.config.syncHistoryMaxMB ?? 64);
        if (this.syncHistoryMaxEntryMBInput) this.syncHistoryMaxEntryMBInput.value = String(this.config.syncHistoryMaxEntryMB ?? 8);
        {
            const loaded = loadSyncProfiles(this);
            this.syncProfiles = loaded.profiles;
            this.syncProfileId = loaded.defaultId;
            this.renderSyncProfileControls();
        }
        if (this.mobileKeepScreenAwakeInput) this.mobileKeepScreenAwakeInput.checked = this.config.mobileKeepScreenAwake === true;
        {
            const agent = this.agentConfigNow();
            if (this.lanSyncAgentEnabledInput) this.lanSyncAgentEnabledInput.checked = agent.enabled;
            if (this.lanSyncAgentUrlInput) this.lanSyncAgentUrlInput.value = agent.serverUrl;
            if (this.lanSyncAgentTokenInput) this.lanSyncAgentTokenInput.value = agent.token;
            if (this.lanSyncAgentDeviceInput) this.lanSyncAgentDeviceInput.value = agent.device;
        }
        this.renderLanLinksInfo();
        if (this.marketTopBarIconInput) this.marketTopBarIconInput.checked = this.config.marketTopBarIcon !== false;
        if (this.newTabShowPinnedInput) this.newTabShowPinnedInput.checked = this.config.newTabShowPinned !== false;
        if (this.newTabShowRecentInput) this.newTabShowRecentInput.checked = this.config.newTabShowRecent !== false;
        if (this.newTabShowFavoritesInput) this.newTabShowFavoritesInput.checked = this.config.newTabShowFavorites !== false;
        if (this.newTabShowPlannerInput) this.newTabShowPlannerInput.checked = this.config.newTabShowPlanner !== false;
        if (this.newTabShowDashboardInput) this.newTabShowDashboardInput.checked = this.config.newTabShowDashboard !== false;
        if (this.newTabSectionOrderInput) this.newTabSectionOrderInput.value = this.config.newTabSectionOrder || "pinned,recent,favorites,planner";
        if (this.newTabItemSortSelect) this.newTabItemSortSelect.value = this.config.newTabItemSort || "time";
        if (this.newTabPlannerOrderInput) this.newTabPlannerOrderInput.value = this.config.newTabPlannerOrder || "goals,habits,countdowns,calendar";
        if (this.docPropertiesShowInDocInput) this.docPropertiesShowInDocInput.checked = this.config.docPropertiesShowInDoc === true;
        if (this.docPropertiesHiddenInPageInput) this.docPropertiesHiddenInPageInput.value = this.config.docPropertiesHiddenInPage ?? DEFAULT_CONFIG.docPropertiesHiddenInPage;
        if (this.docPropertiesSchemaInput) this.docPropertiesSchemaInput.value = this.config.docPropertiesSchema || "";
        if (this.importMdSourceAssetInput) this.importMdSourceAssetInput.checked = this.config.importMdSourceAsset === true;
        if (this.snapshotAutoInput) this.snapshotAutoInput.checked = this.config.snapshotAuto === true;
        if (this.snapshotAutoHoursInput) this.snapshotAutoHoursInput.value = String(this.config.snapshotAutoHours || 24);
        if (this.timeMachineGitPathInput) this.timeMachineGitPathInput.value = this.config.timeMachineGitPath || "";
        if (this.timeMachineIgnoredConflictsInfo) this.timeMachineIgnoredConflictsInfo.textContent = `已忽略 ${getIgnoredConflicts().length} 个`;
        if (this.docOpenTakeoverSelect) this.docOpenTakeoverSelect.value = this.config.docOpenTakeover || "off";
        if (this.docOpenTakeoverExtsInput) this.docOpenTakeoverExtsInput.value = this.config.docOpenTakeoverExts || "";
        if (this.tableFormatPadCellsInput) this.tableFormatPadCellsInput.checked = this.config.tableFormatPadCells !== false;
        // 「新建思源文档」回填:笔记本下拉选项异步刷新,子路径/同名开关同步
        this.refreshNewDocSettingUI();
        if (this.newDocSubPathInput) this.newDocSubPathInput.value = this.config.newDocSubPath || "";
        if (this.newDocParentInput) this.newDocParentInput.value = this.config.newDocParentId || "";
        if (this.docLinkSameNameSelect) this.docLinkSameNameSelect.value = this.config.docLinkSameName === "ask" ? "ask" : "auto";
        if (this.newDocSameNameInput) this.newDocSameNameInput.checked = this.config.newDocSameName !== false;
        // 日志流回填:笔记本选项异步刷新;目录/日期格式同步
        this.refreshJournalSettingUI();
        if (this.journalSubPathInput) this.journalSubPathInput.value = this.config.journalSubPath || "journals";
        if (this.journalDateFormatSelect) this.journalDateFormatSelect.value = this.config.journalDateFormat || "yyyy-MM-dd";
        if (this.fileMountTargetSelect) this.fileMountTargetSelect.value = this.config.fileMountTarget === "folder" ? "folder" : "file";
        if (this.browserEnabledInput) this.browserEnabledInput.checked = this.config.browserEnabled === true;
        if (this.libraryUnlinkModeSelect) this.libraryUnlinkModeSelect.value = this.config.libraryUnlinkMode || "push";
        // 引用关系设置回填(只回填设置项;collapsed 由面板维护,拖拽顺序在挂载配置里)
        const rel = this.config.mountTreeRelation || DEFAULT_CONFIG.mountTreeRelation;
        if (this.mountTreeRelationEnabledInput) this.mountTreeRelationEnabledInput.checked = rel.enabled === true;
        if (this.mountTreeRelationSortSelect) this.mountTreeRelationSortSelect.value = rel.sortMethod || "name";
        if (this.mountTreeRelationWeightInput) this.mountTreeRelationWeightInput.value = rel.weightAttrName || "weight";
        if (this.mountTreeRelationPhysicalInput) this.mountTreeRelationPhysicalInput.checked = rel.includePhysicalSubtree === true;
        if (this.mountTreeRelationCaseInput) this.mountTreeRelationCaseInput.checked = rel.caseSensitive === true;
        if (this.mountTreeRelationDepthInput) this.mountTreeRelationDepthInput.value = String(rel.maxDepth ?? 8);
        if (this.mountTreeRelationNodesInput) this.mountTreeRelationNodesInput.value = String(rel.maxNodes ?? 500);
        if (this.mountTreeRelationExpandInput) this.mountTreeRelationExpandInput.value = String(rel.defaultExpandLevel ?? 1);
        if (this.mountTreePropertyMountInput) this.mountTreePropertyMountInput.checked = this.config.mountTreePropertyMount !== false;
        if (this.mountTreePropertyParentPropsInput) this.mountTreePropertyParentPropsInput.value = this.config.abstractFolderParentProps ?? DEFAULT_CONFIG.abstractFolderParentProps;
        if (this.mountTreePropertyChildPropsInput) this.mountTreePropertyChildPropsInput.value = this.config.abstractFolderChildProps ?? DEFAULT_CONFIG.abstractFolderChildProps;
        if (this.mountTreePropertyKeyPropsInput) this.mountTreePropertyKeyPropsInput.value = this.config.abstractFolderParentKeyProps ?? DEFAULT_CONFIG.abstractFolderParentKeyProps;
        if (this.mountTreeCustomPopupInput) this.mountTreeCustomPopupInput.checked = this.config.mountTreeCustomPopup === true;
        if (this.mountTreeHoverPreviewInput) this.mountTreeHoverPreviewInput.checked = this.config.mountTreeHoverPreview !== false;
        if (this.mountTreeHoverPreviewContentInput) this.mountTreeHoverPreviewContentInput.checked = this.config.mountTreeHoverPreviewContent === true;
        if (this.mountTreeClickBehaviorSelect) this.mountTreeClickBehaviorSelect.value = this.config.mountTreeClickBehavior === "toggle" ? "toggle" : "open";
        if (this.mountTreePlaceholderInput) this.mountTreePlaceholderInput.value = String(this.config.mountTreePlaceholder || "");
        // 文档面包屑总开关回填
        if (this.fakeDocBreadcrumbEnabledInput) this.fakeDocBreadcrumbEnabledInput.checked = this.config.fakeDocBreadcrumbEnabled !== false;
        // 文档层级导航设置回填
        if (this.docHierarchyNavEnabledInput) this.docHierarchyNavEnabledInput.checked = this.config.docHierarchyNavEnabled !== false;
        {
            const activeSections = new Set(parseHierarchyNavSections(this.config.docHierarchyNavSections ?? HN_DEFAULT_SECTIONS));
            for (const {key, input} of this.docHierarchyNavSectionInputs) {
                input.checked = activeSections.has(key);
            }
        }
        if (this.docHierarchyNavMaxCountInput) this.docHierarchyNavMaxCountInput.value = String(this.config.docHierarchyNavMaxCount ?? 128);
        if (this.docHierarchyNavNameLengthInput) this.docHierarchyNavNameLengthInput.value = String(this.config.docHierarchyNavNameLength ?? 20);
        if (this.docHierarchyNavMaxHeightInput) this.docHierarchyNavMaxHeightInput.value = String(this.config.docHierarchyNavMaxHeight ?? 10);
        if (this.docHierarchyNavHideEmptyInput) this.docHierarchyNavHideEmptyInput.checked = this.config.docHierarchyNavHideEmpty !== false;
        if (this.docHierarchyNavShowIconsInput) this.docHierarchyNavShowIconsInput.checked = this.config.docHierarchyNavShowIcons !== false;
        // 习惯与目标总开关回填
        if (this.plannerEnabledInput) this.plannerEnabledInput.checked = this.config.plannerEnabled !== false;
        // planner 细分设置回填(模块未加载时 getSettings 也有默认值兜底)
        try {
            const ps = getPlannerSettings() as unknown as Record<string, any>;
            for (const [key, ctl] of Object.entries(this.plannerControls)) {
                const v = key.includes(".") ? key.split(".").reduce<any>((o, k) => (o ? o[k] : undefined), ps) : ps[key];
                if (v === undefined || v === null) continue;
                if (ctl instanceof HTMLInputElement && ctl.type === "checkbox") {
                    ctl.checked = v === true;
                } else {
                    ctl.value = String(v);
                }
            }
        } catch {
            // 模块未就绪时跳过,打开面板时会再同步
        }
        // 文档面包屑细分设置回填(模块未初始化时各键为 null,用默认值兜底)
        const fdbCur = getFakeDocBreadcrumbSettings();
        const fdbDef = getFakeDocBreadcrumbDefaultSettings();
        for (const key of Object.keys(this.fdbControls)) {
            const ctl = this.fdbControls[key];
            const v = fdbCur[key] != null ? fdbCur[key] : fdbDef[key];
            if (ctl instanceof HTMLInputElement && ctl.type === "checkbox") {
                ctl.checked = v === true;
            } else {
                ctl.value = v == null ? "" : String(v);
            }
        }
        // 主题下拉的选项依赖扩展数据,此处仅同步值;选项在 onLayoutReady 后填充
        this.refreshThemeSettingUI();
    }

    // ==== 自动快照(定时) ====
    //
    // 只在桌面端跑:移动端没有可靠的常驻定时器,全库扫描也更耗电。
    // 每 5 分钟问一次「到点了吗」;真正拍快照前还会再判一次「库有没有变」,
    // 所以定时器空转的成本只有一次内存里的时间比较。
    private startSnapshotScheduler(): void {
        this.stopSnapshotScheduler();
        if (isMobileFrontend() || !this.config?.snapshotAuto) return;
        const tick = () => {
            void this.runAutoSnapshot().catch((e) => {
                console.warn("[siyuan-virtual-tree] 自动快照失败:", e);
            });
        };
        // 启动后 45 秒试一次(避开启动高峰),之后每 5 分钟一次
        window.setTimeout(tick, 45_000);
        this.snapshotTimer = window.setInterval(tick, 5 * 60_000);
    }

    private stopSnapshotScheduler(): void {
        if (this.snapshotTimer !== undefined) {
            window.clearInterval(this.snapshotTimer);
            this.snapshotTimer = undefined;
        }
    }

    private async runAutoSnapshot(): Promise<void> {
        if (!this.config?.snapshotAuto) return;
        const snapshots = await listSnapshots(this);
        const plan = planAutoSnapshot({
            enabled: true,
            hours: this.config.snapshotAutoHours || 24,
            lastTs: snapshots.length ? snapshots[0].ts : null,
            now: Date.now(),
            // 兜底:上次快照 10 分钟内不再拍,避免保存设置时刚好到点连拍两次
            minGapMinutes: 10,
        });
        if (!plan.due) return;
        const snapshot = await createSnapshotIfChanged(this);
        // 库没变化时静默跳过 —— 快照列表里出现一串一模一样的记录比没有更糟
        if (snapshot) {
            showMessage(`已自动创建库快照（${snapshot.fileCount} 个文件）`, 3000, "info");
        }
    }

    // ===== 同步内容多份配置 =====
    private currentSyncProfile(): SyncContentProfile | undefined {
        return this.syncProfiles.find(profile => profile.id === this.syncProfileId) || this.syncProfiles[0];
    }

    private readSyncScopeFromCheckboxes(): SyncScope {
        const scope: SyncScope = {};
        for (const item of SYNC_SCOPE_ITEMS) {
            scope[item.key] = this.syncScopeInputs[item.key]?.checked === true;
        }
        return scope;
    }

    /** 把当前勾选写回选中的配置（切换配置/保存设置前调用） */
    private commitSyncProfileScope(): void {
        const index = this.syncProfiles.findIndex(profile => profile.id === this.syncProfileId);
        if (index < 0) return;
        this.syncProfiles[index] = {...this.syncProfiles[index], scope: this.readSyncScopeFromCheckboxes()};
    }

    private renderSyncProfileSummary(): void {
        if (!this.syncProfileSummaryEl) return;
        const profile = this.currentSyncProfile();
        this.syncProfileSummaryEl.textContent = profile
            ? `当前：${profile.name} · ${syncProfileSummary(profile)}`
            : "当前：仅笔记与附件";
    }

    private renderSyncProfileControls(): void {
        if (!this.syncProfiles.some(profile => profile.id === this.syncProfileId)) {
            this.syncProfileId = this.syncProfiles[0]?.id || "";
        }
        if (this.syncProfileSelect) {
            fillSyncProfileSelect(this.syncProfileSelect, this.syncProfiles, this.syncProfileId, false);
            this.syncProfileSelect.value = this.syncProfileId;
        }
        const profile = this.currentSyncProfile();
        for (const item of SYNC_SCOPE_ITEMS) {
            const input = this.syncScopeInputs[item.key];
            if (input) input.checked = profile?.scope?.[item.key] === true;
        }
        this.renderSyncProfileSummary();
    }

    private async persistSyncProfilesFromSettings(defaultId = this.syncProfileId): Promise<void> {
        const saved = await persistSyncProfiles(this, this.syncProfiles, defaultId);
        this.syncProfiles = saved.profiles;
        this.syncProfileId = saved.defaultId;
        this.renderSyncProfileControls();
    }

    private async addSyncProfileFromSettings(): Promise<void> {
        this.commitSyncProfileScope();
        const name = await promptSyncProfileName("新建同步内容配置");
        if (name === null) return;
        const created = createSyncProfile(this.syncProfiles, name);
        this.syncProfiles = [...this.syncProfiles, created];
        this.syncProfileId = created.id;
        await this.persistSyncProfilesFromSettings(created.id);
    }

    private async renameSyncProfileFromSettings(): Promise<void> {
        const profile = this.currentSyncProfile();
        if (!profile) return;
        const name = await promptSyncProfileName("重命名同步内容配置", profile.name);
        if (name === null || name === profile.name) return;
        this.commitSyncProfileScope();
        this.syncProfiles = this.syncProfiles.map(item => item.id === profile.id ? {...item, name} : item);
        await this.persistSyncProfilesFromSettings(profile.id);
    }

    private async deleteSyncProfileFromSettings(): Promise<void> {
        const profile = this.currentSyncProfile();
        if (!profile) return;
        if (this.syncProfiles.length <= 1) {
            showMessage("至少保留一份同步内容配置", 3000, "error");
            return;
        }
        confirm("删除同步内容配置", `删除「${profile.name}」后，引用它的任务会回退到默认配置；本机与云端文件不会被删除。`, () => {
            void (async () => {
                this.syncProfiles = this.syncProfiles.filter(item => item.id !== profile.id);
                const nextId = this.syncProfiles[0].id;
                this.syncProfileId = nextId;
                await this.persistSyncProfilesFromSettings(nextId);
            })();
        });
    }

    /** 运行时探测到 Wi‑Fi SSID 后写入已知列表（参考 Syncthing Android PREF_KNOWN_WIFI_SSIDS）。 */
    private recordKnownLanWifiSsid(ssid: string): void {
        if (!this.config) return;
        const current = parseLanKnownWifiSsids(this.config.lanSyncKnownWifiSsids);
        const next = mergeLanKnownWifiSsids(current, [ssid]);
        if (next.length === current.length) return;
        this.config.lanSyncKnownWifiSsids = serializeLanKnownWifiSsids(next);
        void saveConfig(this, this.config).catch(() => {});
    }

    private syncLanKnownWifiChecks(): void {
        const whitelist = parseLanWifiWhitelist(this.lanSyncRunWifiWhitelistInput?.value || "");
        this.lanSyncKnownWifiListEl?.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-ssid]').forEach((cb) => {
            cb.checked = whitelist.includes(cb.dataset.ssid || "");
        });
    }

    private renderLanKnownWifiList(currentSsid = ""): void {
        const el = this.lanSyncKnownWifiListEl;
        if (!el) return;
        const whitelist = parseLanWifiWhitelist(this.lanSyncRunWifiWhitelistInput?.value || "");
        const known = mergeLanKnownWifiSsids(this.config?.lanSyncKnownWifiSsids, whitelist, currentSsid ? [currentSsid] : []);
        el.innerHTML = "";
        if (!known.length) {
            const empty = document.createElement("span");
            empty.style.color = "var(--b3-theme-on-surface-light)";
            empty.textContent = "尚未记录到 Wi‑Fi，可点右侧「记录当前 Wi‑Fi」";
            el.appendChild(empty);
        } else {
            known.forEach((ssid, index) => {
                const label = document.createElement("label");
                label.style.cssText = "display:inline-flex;align-items:center;gap:4px;white-space:nowrap;";
                const cb = document.createElement("input");
                cb.type = "checkbox";
                cb.id = `syfe-ls-known-wifi-${index}`;
                cb.dataset.ssid = ssid;
                cb.checked = whitelist.includes(ssid);
                label.appendChild(cb);
                label.appendChild(document.createTextNode(ssid));
                if (ssid === currentSsid) {
                    const badge = document.createElement("span");
                    badge.textContent = "（当前）";
                    badge.style.color = "var(--b3-theme-primary)";
                    label.appendChild(badge);
                }
                el.appendChild(label);
            });
        }
        if (this.lanSyncKnownWifiStatusEl) {
            this.lanSyncKnownWifiStatusEl.textContent = currentSsid
                ? `当前 Wi‑Fi：${currentSsid}`
                : "当前未检测到 Wi‑Fi（或系统不允许读取 SSID）";
        }
    }

    private refreshLanKnownWifiList(fresh = false): void {
        let current = "";
        try { current = probeLanWifiSsid(fresh); } catch { /* 读取失败按未检测到处理 */ }
        const whitelist = parseLanWifiWhitelist(this.lanSyncRunWifiWhitelistInput?.value || "");
        const before = String(this.config?.lanSyncKnownWifiSsids || "");
        const merged = serializeLanKnownWifiSsids(mergeLanKnownWifiSsids(before, whitelist, current ? [current] : []));
        if (this.config && merged !== before) {
            this.config.lanSyncKnownWifiSsids = merged;
            void saveConfig(this, this.config).catch(() => {});
        }
        this.renderLanKnownWifiList(current);
    }

    // 设置页「连接信息」:列出本机局域网地址与连接串,并允许直接生成新令牌。
    private renderLanSyncInfo(): void {
        const el = this.lanSyncInfoEl;
        if (!el) return;
        if (isMobileFrontend()) {
            el.textContent = "移动端不提供同步服务端;请在桌面端的「连接信息」里复制连接串,再粘到上方任务表单";
            el.style.color = "var(--b3-theme-on-surface-light)";
            el.style.fontSize = "12px";
            return;
        }
        const port = Math.max(1, parseInt(this.lanSyncPortInput?.value || "39099", 10) || 39099);
        const token = (this.lanSyncTokenInput?.value || "").trim();
        const listenHost = normalizeLanSyncListenHost(this.lanSyncListenHostInput?.value ?? this.config.lanSyncListenHost);
        const ips = listenHost !== "0.0.0.0" && listenHost !== "::" ? [listenHost] : lanLocalIPv4();
        el.innerHTML = "";
        el.style.display = "flex";
        el.style.flexDirection = "column";
        el.style.gap = "6px";
        if (!ips.length) {
            const empty = document.createElement("div");
            empty.textContent = "未检测到局域网 IPv4 地址(请确认已连接 Wi-Fi/热点/网线)";
            empty.style.color = "var(--b3-theme-on-surface-light)";
            el.appendChild(empty);
        }
        for (const ip of ips) {
            const row = document.createElement("div");
            row.style.display = "flex";
            row.style.alignItems = "center";
            row.style.gap = "8px";
            const code = document.createElement("code");
            const displayHost = ip.includes(":") ? `[${ip}]` : ip;
            code.textContent = `http://${displayHost}:${port}`;
            code.style.flex = "1";
            code.style.userSelect = "all";
            const copy = document.createElement("button");
            copy.className = "b3-button b3-button--text";
            copy.textContent = "复制连接串";
            copy.addEventListener("click", () => {
                const text = buildLanConnectionString(port, token, ip);
                if (!text) {
                    showMessage("连接串生成失败:缺少地址或端口", 3000, "error");
                    return;
                }
                if (!token) {
                    showMessage("当前还没有令牌:请先保存设置(启用服务端时会自动生成)或点「生成新令牌」", 3500, "error");
                    return;
                }
                void navigator.clipboard.writeText(text)
                    .then(() => showMessage(`已复制连接串(含令牌),长度 ${text.length}`, 2500, "info"))
                    .catch(e => showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, "error"));
            });
            row.appendChild(code);
            row.appendChild(copy);
            const qr = document.createElement("button");
            qr.className = "b3-button b3-button--text";
            qr.textContent = "二维码";
            qr.addEventListener("click", () => {
                const text = buildLanConnectionString(port, token, ip);
                if (!text || !token) {
                    showMessage("二维码需要完整连接串:请先保存设置或点「生成新令牌」", 3500, "error");
                    return;
                }
                openLanPairingDialog(text, `局域网配对 · ${ip}`);
            });
            row.appendChild(qr);
            el.appendChild(row);
        }
        const bottom = document.createElement("div");
        bottom.style.display = "flex";
        bottom.style.gap = "8px";
        bottom.style.alignItems = "center";
        const status = document.createElement("span");
        status.style.color = "var(--b3-theme-on-surface-light)";
        status.textContent = token ? "令牌已设置" : "令牌为空:保存设置后首次启用会自动生成";
        const regen = document.createElement("button");
        regen.className = "b3-button b3-button--text";
        regen.textContent = "生成新令牌";
        regen.addEventListener("click", () => {
            if (this.lanSyncTokenInput) {
                this.lanSyncTokenInput.value = "lst" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
            }
            this.renderLanSyncInfo();
            showMessage("新令牌已填入,点「保存」后对端需要用新连接串重连", 3500, "info");
        });
        bottom.appendChild(status);
        bottom.appendChild(regen);
        el.appendChild(bottom);
    }

    // ===== 连接方式 =====

    /** 当前生效的 agent 配置:优先取激活的接入链路,没有链路时退回旧字段 */
    private agentConfigNow(): {enabled: boolean; serverUrl: string; token: string; device: string; deviceId: string} {
        return effectiveAgentConfig(this.config, parseLanLinks(this.config?.lanLinks));
    }

    /** 设置页顶部的一行摘要:当前用哪条链路 */
    private renderLanLinksInfo(): void {
        const el = this.lanLinksInfoEl;
        if (!el) return;
        const store = parseLanLinks(this.config?.lanLinks);
        if (!store.links.length) {
            el.textContent = "还没有连接方式(保存设置后会按当前端口/令牌自动生成一条)";
            return;
        }
        const current = store.links.find(l => l.id === store.activeId) || store.links[0];
        const groupCount = new Set(store.links.map(l => l.pairId || l.id)).size;
        const samePair = store.links.filter(l => (l.pairId || l.id) === (current?.pairId || current?.id));
        el.textContent = `当前:${current.name}${samePair.length > 1 ? " · 两端已同组" : ""} · 共 ${store.links.length} 条/${groupCount} 组`;
    }

    /** 设置页的端口/令牌/隧道地址回写到激活链路(改了值等于改这条链路) */
    private syncLanLinksFromSettings(): void {
        const store = parseLanLinks(this.config?.lanLinks);
        if (!store.links.length) return;
        const server = activeLink(store, "server");
        if (server && !isMobileFrontend()) {
            if (Number(this.config.lanSyncPort) > 0) server.port = Number(this.config.lanSyncPort);
            server.token = String(this.config.lanSyncToken || "");
            if (server.autoName) server.name = autoLinkName(server);
        }
        const agentLink = localAgentLink(store);
        const uiAgent = parseAgentConfig(this.config.lanSyncAgent);
        if (agentLink) {
            agentLink.url = uiAgent.serverUrl;
            agentLink.token = uiAgent.token;
            if (uiAgent.device) agentLink.deviceName = uiAgent.device;
            if (uiAgent.deviceId) agentLink.deviceId = uiAgent.deviceId;
            if (agentLink.autoName) agentLink.name = autoLinkName(agentLink);
        }
        applyLinksToConfig(this.config, store);
    }

    /** 切换链路后立即生效:任务地址跟随新链路,服务端按新端口重启,隧道按新地址重连 */
    async applyLanLinkChange(): Promise<void> {
        this.renderLanLinksInfo();
        // 自动/实时同步都从任务里取对端地址:先把任务地址切到当前激活链路,
        // 否则切换连接方式后自动同步仍会请求旧地址。
        try {
            await refreshLanSyncTaskAddresses(this as any, true);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 切换连接方式后更新任务地址失败:", e);
        }
        if (!isMobileFrontend()) {
            try {
                stopLanSyncServer();
            } catch {
                // 原本就没跑
            }
            if (this.config.lanSyncEnabled === true || this.config.lanTempReceiveEnabled === true) {
                try {
                    await startLanSyncServer(this);
                } catch (e) {
                    console.error("[siyuan-virtual-tree] 切换连接方式后重启服务失败:", e);
                    showMessage(`服务端未能按新连接方式启动:${(e as Error)?.message || e}`, 5000, "error");
                }
            }
        }
        try {
            stopLanSyncAgent();
        } catch {
            // 原本就没跑
        }
        if (this.agentConfigNow().enabled) startLanSyncAgent(this);
        try {
            // 实时监听在启动时缓存了任务地址/WebSocket 地址,切换链路后必须重建
            startLanSyncLiveSync(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 切换连接方式后重启实时同步失败:", e);
        }
    }

    // 保存设置
    private async saveSettings(): Promise<void> {
        const prevDaemonAutoStart = (() => {
            try {
                return loadDaemonPrefs().autoStart;
            } catch {
                return true;
            }
        })();
        const prevBrowserEnabled = this.config.browserEnabled === true;        // 挂载关系配置:customOrder 字段已废弃(自动挂载层顺序在挂载配置),剔除旧值避免误导
        const prevRelation = {...(this.config.mountTreeRelation || {})};
        const prevImageAutoIndex = this.config.imageAutoIndex === true;
        const prevImageOnlyNew = this.config.imageAutoIndexOnlyNew !== false;
        const prevImageAiPrompt = String(this.config.imageAiPrompt || "");
        delete (prevRelation as Record<string, unknown>).customOrder;
        const mobileMaxMb = parseInt(this.lanSyncMobileMaxInput?.value || "20", 10);
        if (this.syncProfiles.length === 0) {
            const loaded = loadSyncProfiles(this);
            this.syncProfiles = loaded.profiles;
            this.syncProfileId = loaded.defaultId;
        }
        this.commitSyncProfileScope();
        const syncContentProfiles = this.syncProfiles.map(profile => ({
            ...profile,
            scope: {...profile.scope},
        }));
        const syncContentDefaultId = syncContentProfiles.some(profile => profile.id === this.syncProfileId)
            ? this.syncProfileId
            : syncContentProfiles[0].id;
        const syncContentScope = syncContentProfiles.find(profile => profile.id === syncContentDefaultId)?.scope
            || {...DEFAULT_CONFIG.syncContentScope};
        const globalRunSaved = normalizeLanGlobalRunConditions({
            lanSyncRunConditionsEnabled: this.lanSyncRunConditionsEnabledInput?.checked ?? this.config.lanSyncRunConditionsEnabled === true,
            lanSyncRunWifiOnly: this.lanSyncRunWifiOnlyInput?.checked ?? this.config.lanSyncRunWifiOnly === true,
            lanSyncRunAllowMobileData: this.lanSyncRunAllowMobileDataInput?.checked ?? this.config.lanSyncRunAllowMobileData !== false,
            lanSyncRunAllowMeteredWifi: this.lanSyncRunAllowMeteredWifiInput?.checked ?? this.config.lanSyncRunAllowMeteredWifi !== false,
            lanSyncRunAllowRoaming: this.lanSyncRunAllowRoamingInput?.checked ?? this.config.lanSyncRunAllowRoaming !== false,
            lanSyncRunUseWifiWhitelist: this.lanSyncRunUseWifiWhitelistInput?.checked ?? this.config.lanSyncRunUseWifiWhitelist !== false,
            lanSyncRunWifiWhitelist: this.lanSyncRunWifiWhitelistInput?.value ?? this.config.lanSyncRunWifiWhitelist ?? "",
            lanSyncRunPowerSource: this.lanSyncRunPowerSourceInput?.value ?? this.config.lanSyncRunPowerSource,
            lanSyncRunMinBatteryPct: this.lanSyncRunMinBatteryPctInput?.value ?? this.config.lanSyncRunMinBatteryPct,
            lanSyncRunRespectBatterySaving: this.lanSyncRunRespectBatterySavingInput?.checked ?? this.config.lanSyncRunRespectBatterySaving === true,
            lanSyncRunRespectMasterSync: this.lanSyncRunRespectMasterSyncInput?.checked ?? this.config.lanSyncRunRespectMasterSync === true,
            lanSyncRunAllowFlightMode: this.lanSyncRunAllowFlightModeInput?.checked ?? this.config.lanSyncRunAllowFlightMode === true,
            lanSyncRunTimeSchedule: this.lanSyncRunTimeScheduleInput?.checked ?? this.config.lanSyncRunTimeSchedule === true,
            lanSyncRunSyncDurationMin: this.lanSyncRunSyncDurationMinInput?.value ?? this.config.lanSyncRunSyncDurationMin,
            lanSyncRunSleepIntervalMin: this.lanSyncRunSleepIntervalMinInput?.value ?? this.config.lanSyncRunSleepIntervalMin,
        });
        const knownWifiSaved = serializeLanKnownWifiSsids(mergeLanKnownWifiSsids(
            this.config?.lanSyncKnownWifiSsids,
            parseLanWifiWhitelist(globalRunSaved.wifiWhitelist),
        ));
        this.config = {
            // 编辑器相关的字段不再由本面板直接编辑(已并入「代码编辑器」分组),
            // 这里从 settings.json 的生效值回写,保证读 plugin.config 的老代码一致
            fontSize: getNumberSetting("editor.fontSize", 14),
            tabSize: getNumberSetting("editor.tabSize", 4),
            wordWrap: (getResolved("editor.wordWrap") === "off" ? "off" : "on") as "on" | "off",
            notebookWrap: this.notebookWrapInput ? this.notebookWrapInput.checked : this.config.notebookWrap !== false,
            formatOnSave: getResolved("editor.formatOnSave") === true,
            showMinimap: getResolved("editor.minimap.enabled") !== false,
            searchMaxFileSize: (parseInt(this.searchMaxSizeInput?.value || "1024", 10)) * 1024,
            searchWeightRules: this.searchWeightRulesInput?.value || "",
            fileTreeRoot: (this.fileTreeRootInput?.value || "").trim() || "/data",
            searchEverythingUrl: (this.searchEverythingUrlInput?.value || "").trim() || DEFAULT_CONFIG.searchEverythingUrl,
            searchAnytxtUrl: (this.searchAnytxtUrlInput?.value || "").trim() || DEFAULT_CONFIG.searchAnytxtUrl,
            searchDownrankFolders: (this.searchDownrankFoldersInput?.value || "").trim(),
            searchRecencyBoost: (this.searchRecencyBoostSelect?.value as EditorConfig["searchRecencyBoost"]) || "off",
            searchFuzziness: (this.searchFuzzinessSelect?.value as EditorConfig["searchFuzziness"]) || "1",
            searchIgnoreDiacritics: this.searchIgnoreDiacriticsInput?.checked ?? true,
            searchShowPreviousResults: this.searchShowPreviousResultsInput?.checked ?? true,
            searchVimNavigation: this.searchVimNavigationInput?.checked ?? false,
            searchHighlightMatches: this.searchHighlightMatchesInput?.checked ?? true,
            searchShowExcerpt: this.searchShowExcerptInput?.checked ?? true,
            externalStorageRoot: (this.externalStorageRootInput?.value || "").trim(),
            terminalBackend: (this.terminalBackendSelect?.value as "auto" | "builtin" | "server") || "auto",
            terminalShell: (this.terminalShellSelect?.value as string) || "auto",
            terminalServerUrl: (this.terminalServerUrlInput?.value || "").trim() || DEFAULT_TERMINAL_SERVER_URL,
            terminalShowStatusBar: this.terminalShowStatusBarInput?.checked ?? false,
            terminalFontSize: Math.max(8, Math.min(48, parseInt(this.terminalFontSizeInput?.value || "14", 10) || 14)),
            terminalFontFamily: (this.terminalFontFamilyInput?.value || "").trim() || "Menlo, Consolas, 'Courier New', monospace",
            terminalCursorStyle: (this.terminalCursorStyleSelect?.value as "block" | "underline" | "bar") || "block",
            terminalCursorBlink: this.terminalCursorBlinkInput?.checked ?? true,
            terminalScrollback: Math.max(100, Math.min(100000, parseInt(this.terminalScrollbackInput?.value || "5000", 10) || 5000)),
            terminalTheme: (this.terminalThemeSelect?.value as "dark" | "light" | "solarized" | "contrast") || "dark",
            terminalRestoreHistory: this.terminalRestoreHistoryInput?.checked ?? true,
            terminalShowTitlePrefix: this.terminalShowTitlePrefixInput?.checked ?? false,
            terminalRightClickAction: (this.terminalRightClickSelect?.value as EditorConfig["terminalRightClickAction"]) || "default",
            terminalKeymaps: sanitizeTerminalKeymaps(this.config.terminalKeymaps),
            siyuanWorkspacePath: (this.siyuanWorkspacePathInput?.value || "").trim(),
            colorTheme: this.colorThemeSelect?.value || "",
            iconTheme: this.iconThemeSelect?.value || "",
            marketTopBarIcon: this.marketTopBarIconInput?.checked ?? true,
            markdownDefaultMode: (this.markdownModeSelect?.value as "live" | "source" | "reading") || "live",
            markdownEditor: "cm6",
            markdownReadingEngine: "cm6",
            excalidrawEmbeds: this.config?.excalidrawEmbeds !== false,
            excalidrawAutoExport: this.config?.excalidrawAutoExport || "none",
            drawioPreviewClickAction: (() => {
                const v = this.drawioPreviewClickSelect?.value ?? this.config?.drawioPreviewClickAction ?? "editor";
                return v === "defaultApp" || v === "viewer" || v === "none" ? v : "editor";
            })(),
            drawioEditorSource: (this.drawioEditorSourceSelect?.value ?? this.config?.drawioEditorSource) === "custom" ? "custom" : "online",
            drawioCustomUrl: (this.drawioCustomUrlInput?.value ?? this.config?.drawioCustomUrl ?? "").trim(),
            drawioReadonlyFileView: this.drawioReadonlyViewInput?.checked ?? this.config?.drawioReadonlyFileView === true,
            drawioPreviewAlignment: (this.drawioPreviewAlignSelect?.value ?? this.config?.drawioPreviewAlignment) === "left" ? "left" : "center",
            drawioFollowTheme: this.drawioFollowThemeInput?.checked ?? this.config?.drawioFollowTheme !== false,
            drawioShowLibraries: this.drawioShowLibrariesInput?.checked ?? this.config?.drawioShowLibraries !== false,
            drawioEditButtonAction: (this.drawioEditButtonSelect?.value ?? this.config?.drawioEditButtonAction) === "defaultApp" ? "defaultApp" : "editor",
            drawioNewLocation: (() => {
                const v = this.drawioNewLocationSelect?.value ?? this.config?.drawioNewLocation ?? "root";
                return v === "current" || v === "fixed" ? v : "root";
            })(),
            drawioNewFormat: (() => {
                const v = this.drawioNewFormatSelect?.value ?? this.config?.drawioNewFormat ?? "drawio";
                return v === "svg" || v === "png" ? v : "drawio";
            })(),
            drawioFixedFolder: (this.drawioFixedFolderInput?.value ?? this.config?.drawioFixedFolder ?? "").trim(),
            drawioPngExportScale: Math.max(1, Math.min(4, Math.round(Number(this.drawioPngScaleSelect?.value ?? this.config?.drawioPngExportScale ?? 2) || 2))),
            excalidrawNewFolder: this.config?.excalidrawNewFolder || "",
            cm6FoldAnywhere: this.cm6FoldAnywhereInput?.checked ?? true,
            cm6FoldStartMarker: (this.cm6FoldStartMarkerInput?.value ?? this.config?.cm6FoldStartMarker ?? DEFAULT_CONFIG.cm6FoldStartMarker).trim() || DEFAULT_CONFIG.cm6FoldStartMarker,
            cm6FoldEndMarker: (this.cm6FoldEndMarkerInput?.value ?? this.config?.cm6FoldEndMarker ?? DEFAULT_CONFIG.cm6FoldEndMarker).trim() || DEFAULT_CONFIG.cm6FoldEndMarker,
            cm6FoldLineStartMarker: (this.cm6FoldLineStartMarkerInput?.value ?? this.config?.cm6FoldLineStartMarker ?? DEFAULT_CONFIG.cm6FoldLineStartMarker).trim() || DEFAULT_CONFIG.cm6FoldLineStartMarker,
            cm6FoldLineEndMarker: (this.cm6FoldLineEndMarkerInput?.value ?? this.config?.cm6FoldLineEndMarker ?? DEFAULT_CONFIG.cm6FoldLineEndMarker).trim() || DEFAULT_CONFIG.cm6FoldLineEndMarker,
            cm6FoldAutoFold: this.cm6FoldAutoFoldInput?.checked ?? this.config?.cm6FoldAutoFold !== false,
            cm6FoldRememberState: this.cm6FoldRememberStateInput?.checked ?? this.config?.cm6FoldRememberState !== false,
            gitLineAuthoring: this.gitLineAuthoringInput?.checked ?? this.config?.gitLineAuthoring ?? false,
            gitEditorSigns: this.gitEditorSignsInput?.checked ?? this.config?.gitEditorSigns ?? false,
            gitAutoBackupMinutes: Math.max(0, Math.floor(parseInt(this.gitAutoBackupMinutesInput?.value ?? String(this.config?.gitAutoBackupMinutes ?? 0), 10) || 0)),
            gitAutoBackupRoot: (this.gitAutoBackupRootInput?.value ?? this.config?.gitAutoBackupRoot ?? "").trim(),
            gitAutoBackupMessage: (this.gitAutoBackupMessageInput?.value ?? this.config?.gitAutoBackupMessage ?? "").trim() || DEFAULT_CONFIG.gitAutoBackupMessage,
            gitAutoPullStartup: this.gitAutoPullStartupInput?.checked ?? this.config?.gitAutoPullStartup ?? false,
            gitUpdateSubmodules: this.gitUpdateSubmodulesInput?.checked ?? this.config?.gitUpdateSubmodules ?? false,
            gitSubmoduleRecurseCheckout: this.gitSubmoduleRecurseCheckoutInput?.checked ?? this.config?.gitSubmoduleRecurseCheckout ?? false,
            gitLimitToVault: this.gitLimitToVaultInput?.checked ?? this.config?.gitLimitToVault ?? false,
            gitConflictOursColor: (this.gitConflictOursColorInput?.value ?? this.config?.gitConflictOursColor ?? GIT_CONFLICT_DEFAULT_COLORS.ours).trim() || GIT_CONFLICT_DEFAULT_COLORS.ours,
            gitConflictBaseColor: (this.gitConflictBaseColorInput?.value ?? this.config?.gitConflictBaseColor ?? GIT_CONFLICT_DEFAULT_COLORS.base).trim() || GIT_CONFLICT_DEFAULT_COLORS.base,
            gitConflictTheirsColor: (this.gitConflictTheirsColorInput?.value ?? this.config?.gitConflictTheirsColor ?? GIT_CONFLICT_DEFAULT_COLORS.theirs).trim() || GIT_CONFLICT_DEFAULT_COLORS.theirs,
            hoverEditor: this.hoverEditorInput?.checked ?? true,
            hoverEditorTriggerDelay: String(this.hoverEditorTriggerDelayInput?.value || "").trim() !== ""
                ? Math.max(0, Math.min(10000, Math.round(Number(this.hoverEditorTriggerDelayInput?.value) || 0)))
                : Number(this.config?.hoverEditorTriggerDelay ?? 300),
            hoverEditorCloseDelay: String(this.hoverEditorCloseDelayInput?.value || "").trim() !== ""
                ? Math.max(0, Math.min(10000, Math.round(Number(this.hoverEditorCloseDelayInput?.value) || 0)))
                : Number(this.config?.hoverEditorCloseDelay ?? 600),
            hoverEditorAutoPin: this.hoverEditorAutoPinInput?.value === "always" ? "always" : "onMove",
            hoverEditorInitialWidth: String(this.hoverEditorInitialWidthInput?.value || this.config?.hoverEditorInitialWidth || "400px").trim() || "400px",
            hoverEditorInitialHeight: String(this.hoverEditorInitialHeightInput?.value || this.config?.hoverEditorInitialHeight || "340px").trim() || "340px",
            hoverEditorAutoFocus: this.hoverEditorAutoFocusInput?.checked ?? this.config?.hoverEditorAutoFocus ?? true,
            hoverEditorRollDown: this.hoverEditorRollDownInput?.checked ?? this.config?.hoverEditorRollDown ?? false,
            hoverEditorTriggerEmbeds: this.hoverEditorTriggerEmbedsInput?.checked ?? this.config?.hoverEditorTriggerEmbeds ?? false,
            hoverEditorTriggerHeadings: this.hoverEditorTriggerHeadingsInput?.checked ?? this.config?.hoverEditorTriggerHeadings ?? true,
            hoverEditorTriggerBlocks: this.hoverEditorTriggerBlocksInput?.checked ?? this.config?.hoverEditorTriggerBlocks ?? true,
            hoverEditorTriggerFootnotes: this.hoverEditorTriggerFootnotesInput?.checked ?? this.config?.hoverEditorTriggerFootnotes ?? false,
            hoverEditorImageZoom: this.hoverEditorImageZoomInput?.checked ?? this.config?.hoverEditorImageZoom ?? true,
            cm6ChineseWordSelect: this.cm6ChineseWordSelectInput?.checked ?? true,
            cm6ChineseWordMove: this.cm6ChineseWordMoveInput?.checked ?? true,
            cm6ChineseWordDict: this.cm6ChineseWordDictInput?.value ?? this.config?.cm6ChineseWordDict ?? "",
            codeEmbeds: this.codeEmbedsInput?.checked ?? true,
            codeTagSearch: this.codeTagSearchInput?.checked ?? true,
            codeHoverPreview: this.codeHoverPreviewInput?.checked ?? true,
            codeShowPathInEmbed: this.codeShowPathInEmbedInput?.checked ?? true,
            codeImportFolder: sanitizeCodeImportFolder(this.codeImportFolderInput?.value || this.config?.codeImportFolder) || "projects",
            codeImportRespectGitignore: this.codeImportRespectGitignoreInput?.checked ?? this.config?.codeImportRespectGitignore ?? true,
            runOutputHeightMode: getResolved("codeBlockRun.outputHeightMode") === "auto" ? "auto" : "max",
            runOutputMaxHeight: Math.min(4000, Math.max(80, Math.round(Number(getResolved("codeBlockRun.outputMaxHeight")) || 320))),
            tracetimeBlocks: this.tracetimeBlocksInput?.checked ?? true,
            cm6CenteredCursor: this.cm6CenteredCursorInput?.checked ?? false,
            cm6CenteredCursorRadius: Math.max(0, Math.min(100, Number(this.cm6CenteredCursorRadiusInput?.value ?? this.config?.cm6CenteredCursorRadius ?? 50) || 0)),
            cm6CenteredCursorSmoothness: Math.max(0, Math.min(100, Number(this.cm6CenteredCursorSmoothnessInput?.value ?? this.config?.cm6CenteredCursorSmoothness ?? 25) || 0)),
            cm6CenteredCursorInstantEdit: this.cm6CenteredCursorInstantEditInput?.checked ?? this.config?.cm6CenteredCursorInstantEdit ?? true,
            cm6CenteredCursorMouse: this.cm6CenteredCursorMouseInput?.checked ?? this.config?.cm6CenteredCursorMouse ?? false,
            cm6CenteredCursorSelection: this.cm6CenteredCursorSelectionInput?.checked ?? this.config?.cm6CenteredCursorSelection ?? false,
            syncEmbedsEditable: this.syncEmbedsEditableInput?.checked ?? this.config?.syncEmbedsEditable ?? true,
            syncEmbedsShowTitle: this.syncEmbedsShowTitleInput?.checked ?? this.config?.syncEmbedsShowTitle ?? true,
            syncEmbedsCallout: this.syncEmbedsCalloutInput?.checked ?? this.config?.syncEmbedsCallout ?? false,
            syncEmbedsCollapseProps: this.syncEmbedsCollapsePropsInput?.checked ?? this.config?.syncEmbedsCollapseProps ?? true,
            syncEmbedsHeight: (this.syncEmbedsHeightInput?.value ?? this.config?.syncEmbedsHeight ?? "auto").trim() || "auto",
            syncEmbedsMaxHeight: (this.syncEmbedsMaxHeightInput?.value ?? this.config?.syncEmbedsMaxHeight ?? "360px").trim() || "360px",
            syncEmbedsGap: (this.syncEmbedsGapInput?.value ?? this.config?.syncEmbedsGap ?? "16px").trim() || "16px",
            syncEmbedsAutoRefresh: this.syncEmbedsAutoRefreshInput?.checked ?? this.config?.syncEmbedsAutoRefresh ?? true,
            syncEmbedsShowFocusHighlight: this.syncEmbedsShowFocusHighlightInput?.checked ?? this.config?.syncEmbedsShowFocusHighlight ?? true,
            syncEmbedsShowHeaderHints: this.syncEmbedsShowHeaderHintsInput?.checked ?? this.config?.syncEmbedsShowHeaderHints ?? true,
            syncEmbedsLazyLoadThreshold: (() => {
                const v = this.syncEmbedsLazyLoadThresholdSelect?.value ?? this.config?.syncEmbedsLazyLoadThreshold ?? "100px";
                return ["0px", "100px", "200px", "500px"].includes(v) ? v : "100px";
            })(),
            syncEmbedsCommandInterception: this.syncEmbedsCommandInterceptionInput?.checked ?? this.config?.syncEmbedsCommandInterception ?? true,
            syncEmbedsHideLinkedMentions: this.syncEmbedsHideLinkedMentionsInput?.checked ?? this.config?.syncEmbedsHideLinkedMentions ?? true,
            syncEmbedsDebugMode: this.syncEmbedsDebugModeInput?.checked ?? this.config?.syncEmbedsDebugMode ?? false,
            scrollingButtonsPosition: (() => {
                const v = this.scrollingButtonsSelect?.value ?? this.config?.scrollingButtonsPosition ?? "off";
                return v === "top" || v === "bottom" ? v : "off";
            })(),
            scrollingReadingKeys: this.scrollingReadingKeysInput?.checked ?? this.config?.scrollingReadingKeys ?? false,
            scrollingLineLengthEnabled: this.scrollingLineLengthEnabledInput?.checked ?? this.config?.scrollingLineLengthEnabled ?? false,
            scrollingLineLength: (this.scrollingLineLengthInput?.value ?? this.config?.scrollingLineLength ?? "760px").trim() || "760px",
            scrollingScrollbarMode: (() => {
                const v = this.scrollingScrollbarModeSelect?.value ?? this.config?.scrollingScrollbarMode ?? "default";
                return v === "auto" || v === "hidden" ? v : "default";
            })(),
            scrollingFileTreeHorizontal: this.scrollingFileTreeHorizontalInput?.checked ?? this.config?.scrollingFileTreeHorizontal ?? false,
            scrollingCodeBlockScroll: this.scrollingCodeBlockScrollInput?.checked ?? this.config?.scrollingCodeBlockScroll ?? false,
            scrollingMathJaxScroll: this.scrollingMathJaxScrollInput?.checked ?? this.config?.scrollingMathJaxScroll ?? false,
            scrollingRibbonButtons: this.scrollingRibbonButtonsInput?.checked ?? this.config?.scrollingRibbonButtons ?? false,
            cm6FormatToolbar: this.cm6FormatToolbarInput?.checked ?? false,
            // 这两项只在「代码编辑器 / settings.json」里配置,旧版面板无控件;
            // 保存时从生效值回写,避免整份 config 重建把它们抹回默认值
            cm6AutoCloseFence: getResolved("markdown.cm6AutoCloseFence") !== false,
            cm6CodeBlockExtraOptions: String(getResolved("markdown.cm6CodeBlockExtraOptions") ?? ""),
            cm6GutterOpacity: Math.min(1, Math.max(0, parseFloat(this.cm6GutterOpacityInput?.value || "0.4") || 0.4)),
            cm6HighlightActiveLine: this.cm6HighlightActiveLineInput?.checked ?? false,
            globalReadingMode: this.globalReadingModeInput?.checked ?? true,
            mobileDefaultReadOnly: this.mobileDefaultReadOnlyInput?.checked ?? true,
            versionKeepCount: Math.max(0, parseInt(this.versionKeepCountInput?.value || "10", 10) || 0),
            versionAutoSaveMinutes: Math.max(0, Math.min(1440, parseInt(this.versionAutoSaveMinutesInput?.value || "0", 10) || 0)),
            versionMaxAutoVersions: Math.max(0, Math.min(9999, parseInt(this.versionMaxAutoVersionsInput?.value || "0", 10) || 0)),
            versionAllowedExtensions: (this.versionAllowedExtensionsInput?.value || "").trim(),
            versionSnapshotOnClose: this.versionSnapshotOnCloseInput?.checked === true,
            versionOnWriteEnabled: this.versionOnWriteEnabledInput?.checked !== false,
            versionMaxOnWriteVersions: Math.min(50, Math.max(1, parseInt(this.versionMaxOnWriteVersionsInput?.value || "10", 10) || 10)),
            deleteMode: ((this.deleteModeSelect?.value || "plugin") as "plugin" | "system"),
            filesBacklinkScanAllText: this.backlinkScanAllTextInput?.checked ?? true,
            docWikilinkHint: this.docWikilinkHintInput?.checked ?? true,
            siyuanBlockPreview: this.siyuanBlockPreviewInput?.checked ?? true,
            siyuanBlockPreviewMaxHeight: Math.max(0, Math.min(2000,
                parseInt(this.siyuanBlockPreviewMaxHeightInput?.value || "320", 10) || 0)),
            siyuanBlockRefFormat: this.siyuanBlockRefFormatSelect?.value === "wikilink" ? "wikilink" : "markdown",
            indexBlacklist: this.indexBlacklistInput?.value ?? "",
            indexWhitelist: this.indexWhitelistInput?.value ?? "",
            imageAutoIndex: this.imageAutoIndexInput?.checked ?? false,
            imageAutoIndexOnlyNew: this.imageAutoIndexOnlyNewInput?.checked ?? true,
            imageAutoIndexWhitelist: this.imageAutoIndexWhitelistInput?.value ?? "",
            imageAutoIndexBlacklist: this.imageAutoIndexBlacklistInput?.value ?? "",
            imageAiPrompt: this.imageAiPromptInput?.value ?? "",
            imageAiAutoClearCache: this.imageAiAutoClearCacheInput?.checked ?? true,
            backlinkPanelHidden: this.backlinkPanelHiddenInput?.checked ?? false,
            backlinkPanelHiddenMigrated: true,
            backlinkScanBlacklist: this.backlinkScanBlacklistInput?.value ?? "",
            backlinkScanWhitelist: this.backlinkScanWhitelistInput?.value ?? "",
            mediaHotkeyMark: normalizeHotkeyText(this.mediaHotkeyMarkInput?.value ?? ""),
            mediaHotkeyInsert: normalizeHotkeyText(this.mediaHotkeyInsertInput?.value ?? ""),
            cleanupHighPassEnabled: this.cleanupHighPassEnabledInput?.checked ?? (this.config?.cleanupHighPassEnabled !== false),
            cleanupHighPassHz: (() => {
                const n = Number(this.cleanupHighPassHzInput?.value ?? this.config?.cleanupHighPassHz ?? DEFAULT_CONFIG.cleanupHighPassHz);
                return Number.isFinite(n) ? Math.max(20, Math.min(300, Math.round(n))) : DEFAULT_CONFIG.cleanupHighPassHz;
            })(),
            cleanupNoiseGateEnabled: this.cleanupNoiseGateEnabledInput?.checked ?? (this.config?.cleanupNoiseGateEnabled === true),
            cleanupNoiseGateThresholdDb: (() => {
                const n = Number(this.cleanupNoiseGateThresholdDbInput?.value ?? this.config?.cleanupNoiseGateThresholdDb ?? DEFAULT_CONFIG.cleanupNoiseGateThresholdDb);
                return Number.isFinite(n) ? Math.max(-80, Math.min(-20, Math.round(n))) : DEFAULT_CONFIG.cleanupNoiseGateThresholdDb;
            })(),
            cleanupLevelingEnabled: this.cleanupLevelingEnabledInput?.checked ?? (this.config?.cleanupLevelingEnabled === true),
            cleanupLevelingMakeupDb: (() => {
                const n = Number(this.cleanupLevelingMakeupDbInput?.value ?? this.config?.cleanupLevelingMakeupDb ?? DEFAULT_CONFIG.cleanupLevelingMakeupDb);
                return Number.isFinite(n) ? Math.max(0, Math.min(24, Math.round(n))) : DEFAULT_CONFIG.cleanupLevelingMakeupDb;
            })(),
            showReleaseNotesOnUpdate: this.releaseNotesUpdateInput?.checked ?? (this.config?.showReleaseNotesOnUpdate !== false),
            lastAnnouncedVersion: String(this.config?.lastAnnouncedVersion || ""),
            newTabReplacePlus: this.newTabReplacePlusInput?.checked ?? true,
            openHomeOnStartup: this.openHomeOnStartupInput?.checked ?? false,
            startTabTitle: (this.startTabTitleInput?.value || "").trim(),
            deleteCleanup: this.deleteCleanupInput?.checked ?? true,
            emptyFolderBehavior: (this.emptyFolderBehaviorSelect?.value === "keep" || this.emptyFolderBehaviorSelect?.value === "delete" || this.emptyFolderBehaviorSelect?.value === "delete-with-parents") ? this.emptyFolderBehaviorSelect.value : "delete-with-parents",
            deleteEmptyNoteFolders: this.deleteEmptyNoteFoldersInput?.checked ?? true,
            shouldRenameAttachmentFolder: this.shouldRenameAttachmentFolderInput?.checked ?? true,
            shouldRenameAttachmentFiles: this.shouldRenameAttachmentFilesInput?.checked ?? false,
            shouldUpdateFileNameAliases: this.shouldUpdateFileNameAliasesInput?.checked ?? true,
            shouldDeleteConflictingAttachments: this.shouldDeleteConflictingAttachmentsInput?.checked ?? false,
            shouldRescueSharedAttachments: this.shouldRescueSharedAttachmentsInput?.checked ?? false,
            rescueSharedAttachmentMode: this.rescueSharedAttachmentModeSelect?.value === "skip" ? "skip" : "prompt",
            notePriorities: this.notePrioritiesInput?.value ?? "",
            renameDeleteScopeInclude: (this.renameDeleteScopeIncludeInput?.value || "").trim(),
            renameDeleteScopeExclude: (this.renameDeleteScopeExcludeInput?.value || "").trim(),
            deleteCleanupAttachmentEndings: (this.deleteCleanupAttachmentEndingsInput?.value || "").trim(),
            deleteCleanupAttachmentProperties: (this.deleteCleanupAttachmentPropertiesInput?.value || "").trim(),
            // 自定义命令菜单由「编辑命令菜单」对话框维护,设置保存时原样保留
            customMenuItems: this.config.customMenuItems || [],
            scriptMenuFolder: (this.scriptMenuFolderInput?.value || "").trim() || "scripts/obsidian",
            snapshotAuto: this.snapshotAutoInput?.checked ?? false,
            snapshotAutoHours: Math.max(1, Math.min(168,
                parseInt(this.snapshotAutoHoursInput?.value || "24", 10) || 24)),
            timeMachineGitPath: (this.timeMachineGitPathInput?.value || "").trim(),
            timeMachineIgnoredConflicts: Array.isArray(this.config?.timeMachineIgnoredConflicts)
                ? this.config.timeMachineIgnoredConflicts.filter(Boolean) : [],
            startSearchBlocks: this.startSearchBlocksInput?.checked ?? true,
            startSearchWebUrl: (this.startSearchWebUrlInput?.value || "").trim() || DEFAULT_CONFIG.startSearchWebUrl,
            lanSyncEnabled: this.lanSyncEnabledInput?.checked ?? false,
            lanSyncPort: Math.max(1, parseInt(this.lanSyncPortInput?.value || "39099", 10) || 39099),
            lanSyncListenHost: normalizeLanSyncListenHost(this.lanSyncListenHostInput?.value ?? this.config.lanSyncListenHost),
            lanSyncDeviceName: (this.lanSyncDeviceNameInput?.value || "").trim(),
            lanSyncOverwriteRemoteDevNames: this.lanSyncOverwriteRemoteDevNamesInput?.checked ?? this.config.lanSyncOverwriteRemoteDevNames === true,
            lanSyncToken: (this.lanSyncTokenInput?.value || "").trim(),
            lanTempReceiveDir: this.lanTempReceiveDirInput ? (this.lanTempReceiveDirInput.value || "").trim() : String(this.config.lanTempReceiveDir || ""),
            lanTempReceiveEnabled: this.config.lanTempReceiveEnabled === true,
            lanTempAutoAccept: this.config.lanTempAutoAccept === true,
            lanTempOverwrite: this.lanTempOverwriteInput ? this.lanTempOverwriteInput.checked : this.config.lanTempOverwrite === true,
            lanTempAutoAcceptFavoritesOnly: this.lanTempAutoAcceptFavoritesOnlyInput ? this.lanTempAutoAcceptFavoritesOnlyInput.checked : this.config.lanTempAutoAcceptFavoritesOnly === true,
            lanTempReceivePin: this.lanTempReceivePinInput ? normalizeLanTempPin(this.lanTempReceivePinInput.value) : normalizeLanTempPin(this.config.lanTempReceivePin),
            lanTempCreateChecksums: this.lanTempCreateChecksumsInput ? this.lanTempCreateChecksumsInput.checked : this.config.lanTempCreateChecksums === true,
            lanTempVerifyChecksums: this.lanTempVerifyChecksumsInput ? this.lanTempVerifyChecksumsInput.checked : this.config.lanTempVerifyChecksums !== false,
            lanTempSaveHistory: this.lanTempSaveHistoryInput ? this.lanTempSaveHistoryInput.checked : this.config.lanTempSaveHistory !== false,
            lanTempLocalSendCompat: this.lanTempLocalSendCompatInput ? this.lanTempLocalSendCompatInput.checked : this.config.lanTempLocalSendCompat !== false,
            lanTempAutoFinish: this.lanTempAutoFinishInput ? this.lanTempAutoFinishInput.checked : this.config.lanTempAutoFinish === true,
            lanTempToken: String(this.config.lanTempToken || ""),
            lanSyncOnStartup: this.lanSyncOnStartupInput?.checked ?? false,
            lanSyncAutoMinutes: (this.lanSyncAutoMinutesInput && this.lanSyncAutoMinutesInput.value.trim() !== "")
                ? Math.max(0, Math.floor(Number(this.lanSyncAutoMinutesInput.value) || 0)) : 1,
            lanSyncAutoSwitch: this.lanSyncAutoSwitchInput?.checked ?? true,
            lanSyncAutoConnect: this.lanSyncAutoConnectInput?.checked ?? true,
            lanSyncForceMode: this.lanSyncForceModeInput
                ? (this.lanSyncForceModeInput.value === "force-start" || this.lanSyncForceModeInput.value === "force-stop" ? this.lanSyncForceModeInput.value : "")
                : (this.config.lanSyncForceMode === "force-start" || this.config.lanSyncForceMode === "force-stop" ? this.config.lanSyncForceMode : ""),
            lanSyncMaxFolderConcurrency: (() => {
                const raw = (this.lanSyncMaxFolderConcurrencyInput?.value ?? "").trim();
                if (raw === "") return Number(this.config.lanSyncMaxFolderConcurrency) || 0;
                const n = Math.trunc(Number(raw));
                return Number.isFinite(n) ? Math.min(64, Math.max(-1, n)) : 0;
            })(),
            lanSyncProgressIntervalSec: (() => {
                const raw = (this.lanSyncProgressIntervalSecInput?.value ?? "").trim();
                if (raw === "") return this.config.lanSyncProgressIntervalSec === undefined ? 1 : Number(this.config.lanSyncProgressIntervalSec) || 0;
                const n = Number(raw);
                return Number.isFinite(n) ? Math.min(3600, Math.max(0, n)) : 1;
            })(),
            lanSyncMaxSendKbps: (() => {
                const raw = (this.lanSyncMaxSendKbpsInput?.value ?? "").trim();
                if (raw === "") return Math.max(0, Math.floor(Number(this.config.lanSyncMaxSendKbps) || 0));
                const n = Number(raw);
                return Number.isFinite(n) ? Math.min(1000000, Math.max(0, Math.floor(n))) : 0;
            })(),
            lanSyncMaxRecvKbps: (() => {
                const raw = (this.lanSyncMaxRecvKbpsInput?.value ?? "").trim();
                if (raw === "") return Math.max(0, Math.floor(Number(this.config.lanSyncMaxRecvKbps) || 0));
                const n = Number(raw);
                return Number.isFinite(n) ? Math.min(1000000, Math.max(0, Math.floor(n))) : 0;
            })(),
            lanSyncLimitBandwidthInLan: this.lanSyncLimitBandwidthInLanInput?.checked ?? this.config.lanSyncLimitBandwidthInLan !== false,
            lanSyncAlwaysLocalNets: normalizeLanAlwaysLocalNets(this.lanSyncAlwaysLocalNetsInput?.value ?? this.config.lanSyncAlwaysLocalNets).join(", "),
            lanSyncReconnectIntervalSec: this.lanSyncReconnectIntervalSecInput
                ? normalizeLanSyncReconnectIntervalSec(this.lanSyncReconnectIntervalSecInput.value)
                : normalizeLanSyncReconnectIntervalSec(this.config.lanSyncReconnectIntervalSec),
            lanSyncMaxConcurrentIncomingMb: (() => {
                const raw = (this.lanSyncMaxConcurrentIncomingMbInput?.value ?? "").trim();
                const base = raw === "" ? Number(this.config.lanSyncMaxConcurrentIncomingMb) : Number(raw);
                if (!Number.isFinite(base)) return 0;
                if (base < 0) return -1;
                if (base === 0) return 0;
                return Math.min(1048576, Math.max(32, Math.floor(base)));
            })(),
            lanSyncMinHomeDiskFree: normalizeLanMinHomeDiskFree(this.lanSyncMinHomeDiskFreeInput?.value ?? this.config.lanSyncMinHomeDiskFree),
            lanSyncBackupPassword: String(this.lanSyncBackupPasswordInput?.value ?? this.config.lanSyncBackupPassword ?? ""),
            lanSyncBackupDir: normalizeLanSyncBackupDirInput(this.lanSyncBackupDirInput?.value ?? this.config.lanSyncBackupDir ?? ""),
            lanSyncAuditEnabled: this.lanSyncAuditEnabledInput?.checked ?? this.config.lanSyncAuditEnabled === true,
            lanSyncAuditFile: String(this.lanSyncAuditFileInput?.value ?? this.config.lanSyncAuditFile ?? "").trim(),
            lanSyncVerboseLog: this.lanSyncVerboseLogInput?.checked ?? this.config.lanSyncVerboseLog === true,
            lanSyncDebugFacilities: normalizeLanDebugFacilitiesText(this.lanSyncDebugFacilitiesInput?.value ?? this.config.lanSyncDebugFacilities),
            lanSyncLowPriority: this.lanSyncLowPriorityInput?.checked ?? this.config.lanSyncLowPriority === true,
            lanSyncShowExactTimes: this.lanSyncShowExactTimesInput?.checked ?? this.config.lanSyncShowExactTimes === true,
            lanSyncRunConditionsEnabled: globalRunSaved.enabled,
            lanSyncRunWifiOnly: globalRunSaved.wifiOnly,
            lanSyncRunAllowMobileData: globalRunSaved.allowMobileData,
            lanSyncRunAllowMeteredWifi: globalRunSaved.allowMeteredWifi,
            lanSyncRunAllowRoaming: globalRunSaved.allowRoaming,
            lanSyncRunUseWifiWhitelist: globalRunSaved.useWifiWhitelist,
            lanSyncRunWifiWhitelist: globalRunSaved.wifiWhitelist,
            lanSyncKnownWifiSsids: knownWifiSaved,
            lanSyncRunPowerSource: globalRunSaved.powerSource,
            lanSyncRunMinBatteryPct: globalRunSaved.minBatteryPct,
            lanSyncRunRespectBatterySaving: globalRunSaved.respectBatterySaving,
            lanSyncRunRespectMasterSync: globalRunSaved.respectMasterSync,
            lanSyncRunAllowFlightMode: globalRunSaved.allowFlightMode,
            lanSyncRunTimeSchedule: globalRunSaved.timeSchedule,
            lanSyncRunSyncDurationMin: globalRunSaved.syncDurationMin,
            lanSyncRunSleepIntervalMin: globalRunSaved.sleepIntervalMin,
            lanDiscoveryEnabled: this.lanDiscoveryEnabledInput?.checked ?? this.config.lanDiscoveryEnabled !== false,
            lanDiscoveryPort: normalizeLanDiscoveryPort(this.lanDiscoveryPortInput?.value ?? this.config.lanDiscoveryPort),
            lanDiscoveryIntervalSec: normalizeLanDiscoveryIntervalSec(this.lanDiscoveryIntervalSecInput?.value ?? this.config.lanDiscoveryIntervalSec),
            lanDiscoveryMulticast: this.lanDiscoveryMulticastInput?.checked ?? this.config.lanDiscoveryMulticast !== false,
            lanDiscoveryMulticastAddr: normalizeLanDiscoveryMulticastAddr(this.lanDiscoveryMulticastAddrInput?.value ?? this.config.lanDiscoveryMulticastAddr),
            // 任务列表由「同步任务管理」对话框维护,设置保存时原样保留
            lanSyncTasks: this.config.lanSyncTasks || "",
            // 独立共享根由「共享根管理」对话框维护
            lanSyncSharedRoots: this.config.lanSyncSharedRoots || "",
            lanSyncMobileMaxMb: [20, 50, 100].includes(mobileMaxMb) ? mobileMaxMb : 20,
            // OneDrive 云同步任务同理由「云同步任务」对话框维护
            odSyncTasks: this.config.odSyncTasks || "",
            odSyncOnStartup: this.odSyncOnStartupInput?.checked ?? false,
            odMobileStatusEnabled: this.odMobileStatusInput?.checked ?? false,
            syncHistoryKeepDays: Math.max(0, Math.min(3650, parseInt(this.syncHistoryKeepDaysInput?.value || "30", 10) || 0)),
            syncHistoryMaxMB: Math.max(1, Math.min(10240, parseInt(this.syncHistoryMaxMBInput?.value || "64", 10) || 64)),
            syncHistoryMaxEntryMB: Math.max(1, Math.min(1024, parseInt(this.syncHistoryMaxEntryMBInput?.value || "8", 10) || 8)),
            syncContentScope,
            syncContentProfiles,
            syncContentDefaultId,
            mobileKeepScreenAwake: this.mobileKeepScreenAwakeInput?.checked ?? false,
            // WebDAV 同步任务由「WebDAV 同步任务」对话框维护
            webdavSyncTasks: this.config.webdavSyncTasks || "",
            // S3 同步任务由「S3 同步任务」对话框维护
            s3SyncTasks: this.config.s3SyncTasks || "",
            // Dropbox 同步任务由「Dropbox 同步任务」对话框维护
            dropboxSyncTasks: this.config.dropboxSyncTasks || "",
            // Google Drive 同步任务由「Google Drive 同步任务」对话框维护
            gdriveSyncTasks: this.config.gdriveSyncTasks || "",
            // 桌面端所有同步任务的默认忽略路径(工作空间相对;空 = 关闭)
            syncIgnorePath: (this.syncIgnorePathInput?.value ?? this.config.syncIgnorePath ?? DEFAULT_SYNC_IGNORE_PATH).trim(),
            lanSyncAgent: serializeAgentConfig({
                enabled: this.lanSyncAgentEnabledInput?.checked ?? false,
                serverUrl: (this.lanSyncAgentUrlInput?.value || "").trim(),
                token: (this.lanSyncAgentTokenInput?.value || "").trim(),
                device: (this.lanSyncAgentDeviceInput?.value || "").trim() || "设备",
                deviceId: this.agentConfigNow().deviceId,
            }),
            // 连接方式列表由「连接方式」对话框维护,这里原样带回
            lanLinks: this.config.lanLinks || "",
            newTabShowPinned: this.newTabShowPinnedInput?.checked ?? true,
            newTabShowRecent: this.newTabShowRecentInput?.checked ?? true,
            newTabShowFavorites: this.newTabShowFavoritesInput?.checked ?? true,
            newTabShowPlanner: this.newTabShowPlannerInput?.checked ?? true,
            newTabShowDashboard: this.newTabShowDashboardInput?.checked ?? true,
            newTabSectionOrder: (this.newTabSectionOrderInput?.value || "").trim() || DEFAULT_CONFIG.newTabSectionOrder,
            newTabItemSort: (this.newTabItemSortSelect?.value as "time" | "name" | "type") || "time",
            newTabPlannerOrder: (this.newTabPlannerOrderInput?.value || "").trim() || DEFAULT_CONFIG.newTabPlannerOrder,
            docPropertiesShowInDoc: this.docPropertiesShowInDocInput?.checked ?? false,
            docPropertiesHiddenInPage: (this.docPropertiesHiddenInPageInput?.value ?? this.config.docPropertiesHiddenInPage ?? DEFAULT_CONFIG.docPropertiesHiddenInPage).trim(),
            docPropertiesSchema: this.docPropertiesSchemaInput?.value ?? "",
            // 属性挂载设置由虚拟文档树设置维护；设置页保存时原样保留
            abstractFolderParentProps: this.mountTreePropertyParentPropsInput
                ? ((this.mountTreePropertyParentPropsInput.value || "").trim() || DEFAULT_CONFIG.abstractFolderParentProps)
                : (this.config.abstractFolderParentProps ?? DEFAULT_CONFIG.abstractFolderParentProps),
            abstractFolderChildProps: this.mountTreePropertyChildPropsInput
                ? ((this.mountTreePropertyChildPropsInput.value || "").trim() || DEFAULT_CONFIG.abstractFolderChildProps)
                : (this.config.abstractFolderChildProps ?? DEFAULT_CONFIG.abstractFolderChildProps),
            abstractFolderParentKeyProps: this.mountTreePropertyKeyPropsInput
                ? (this.mountTreePropertyKeyPropsInput.value || "").trim()
                : (this.config.abstractFolderParentKeyProps ?? DEFAULT_CONFIG.abstractFolderParentKeyProps),
            mountTreePropertyMount: this.mountTreePropertyMountInput
                ? this.mountTreePropertyMountInput.checked
                : (this.config.mountTreePropertyMount !== false),
            abstractFolderShowAliases: this.config.abstractFolderShowAliases ?? DEFAULT_CONFIG.abstractFolderShowAliases,
            abstractFolderRelatedOnly: this.config.abstractFolderRelatedOnly ?? DEFAULT_CONFIG.abstractFolderRelatedOnly,
            abstractFolderViewStyle: this.config.abstractFolderViewStyle ?? DEFAULT_CONFIG.abstractFolderViewStyle,
            abstractFolderSortKey: this.config.abstractFolderSortKey ?? DEFAULT_CONFIG.abstractFolderSortKey,
            abstractFolderSortOrder: this.config.abstractFolderSortOrder ?? DEFAULT_CONFIG.abstractFolderSortOrder,
            abstractFolderFoldersFirst: this.config.abstractFolderFoldersFirst ?? DEFAULT_CONFIG.abstractFolderFoldersFirst,
            abstractFolderRainbowIndents: this.config.abstractFolderRainbowIndents ?? DEFAULT_CONFIG.abstractFolderRainbowIndents,
            abstractFolderShowIcons: this.config.abstractFolderShowIcons ?? DEFAULT_CONFIG.abstractFolderShowIcons,
            abstractFolderShowHidden: this.config.abstractFolderShowHidden ?? DEFAULT_CONFIG.abstractFolderShowHidden,
            abstractFolderConflictStyle: this.config.abstractFolderConflictStyle ?? DEFAULT_CONFIG.abstractFolderConflictStyle,
            abstractFolderExcludedPaths: this.config.abstractFolderExcludedPaths ?? DEFAULT_CONFIG.abstractFolderExcludedPaths,
            abstractFolderMaxDocs: this.config.abstractFolderMaxDocs ?? DEFAULT_CONFIG.abstractFolderMaxDocs,
            abstractFolderGroups: this.config.abstractFolderGroups ?? DEFAULT_CONFIG.abstractFolderGroups,
            abstractFolderBarHoverDelayMs: this.config.abstractFolderBarHoverDelayMs ?? DEFAULT_CONFIG.abstractFolderBarHoverDelayMs,
            abstractFolderBarAutoHide: this.config.abstractFolderBarAutoHide ?? DEFAULT_CONFIG.abstractFolderBarAutoHide,
            abstractFolderAutoReveal: this.config.abstractFolderAutoReveal ?? DEFAULT_CONFIG.abstractFolderAutoReveal,
            abstractFolderRememberExpanded: this.config.abstractFolderRememberExpanded ?? DEFAULT_CONFIG.abstractFolderRememberExpanded,
            abstractFolderRainbowPalette: this.config.abstractFolderRainbowPalette ?? DEFAULT_CONFIG.abstractFolderRainbowPalette,
            abstractFolderPerItemColors: this.config.abstractFolderPerItemColors ?? DEFAULT_CONFIG.abstractFolderPerItemColors,
            abstractFolderStartupOpen: this.config.abstractFolderStartupOpen ?? DEFAULT_CONFIG.abstractFolderStartupOpen,
            abstractFolderOpenSide: this.config.abstractFolderOpenSide ?? DEFAULT_CONFIG.abstractFolderOpenSide,
            abstractFolderAnonymizeDebugExport: this.config.abstractFolderAnonymizeDebugExport ?? DEFAULT_CONFIG.abstractFolderAnonymizeDebugExport,
            importMdSourceAsset: this.importMdSourceAssetInput?.checked ?? false,
            docOpenTakeover: ((this.docOpenTakeoverSelect?.value || "off") as "off" | "exts" | "all"),
            docOpenTakeoverExts: (this.docOpenTakeoverExtsInput?.value || "").trim() || "md,txt",
            tableFormatPadCells: this.tableFormatPadCellsInput?.checked ?? (this.config.tableFormatPadCells !== false),
            newDocNotebook: (this.newDocNotebookSelect?.value || "").trim(),
            newDocSubPath: (this.newDocSubPathInput?.value || "").trim().replace(/^[\\/]+/, "").replace(/[\\/]+$/, ""),
            newDocParentId: (this.newDocParentInput?.value || "").trim(),
            docLinkSameName: (this.docLinkSameNameSelect?.value === "ask" ? "ask" : "auto"),
            newDocSameName: this.newDocSameNameInput?.checked ?? true,
            journalNotebook: (this.journalNotebookSelect?.value || "").trim(),
            journalSubPath: (this.journalSubPathInput?.value || "").trim().replace(/^[\\/]+/, "").replace(/[\\/]+$/, "") || "journals",
            journalDateFormat: this.journalDateFormatSelect?.value || "yyyy-MM-dd",
            fileMountTarget: ((this.fileMountTargetSelect?.value || "file") as "file" | "folder"),
            libraryUnlinkMode: ((this.libraryUnlinkModeSelect?.value || "push") as "push" | "keep" | "deleteRemote"),
            closeUnsavedAction: ((this.closeUnsavedSelect?.value || "ask") as "ask" | "discard" | "save"),
            markdownAutoSaveSeconds: Number(this.markdownAutoSaveSelect?.value || 0) || 0,
            statusIndicatorEnabled: this.statusIndicatorEnabledInput?.checked ?? (this.config.statusIndicatorEnabled !== false),
            savedStatusColor: /^#[0-9a-f]{6}$/i.test(this.savedStatusColorInput?.value || "")
                ? this.savedStatusColorInput!.value
                : (this.config.savedStatusColor || DEFAULT_CONFIG.savedStatusColor),
            pendingStatusColor: /^#[0-9a-f]{6}$/i.test(this.pendingStatusColorInput?.value || "")
                ? this.pendingStatusColorInput!.value
                : (this.config.pendingStatusColor || DEFAULT_CONFIG.pendingStatusColor),
            statusIconSizePx: Math.max(8, Math.min(48, parseInt(this.statusIconSizeInput?.value || String(DEFAULT_CONFIG.statusIconSizePx), 10) || DEFAULT_CONFIG.statusIconSizePx)),
            rememberScrollPosition: this.rememberScrollPositionInput?.checked ?? true,
            scrollingRestoreMode: (() => {
                const v = this.scrollingRestoreModeSelect?.value ?? this.config?.scrollingRestoreMode ?? "cursor";
                return v === "top" || v === "bottom" || v === "scroll" || v === "cursor" ? v : "cursor";
            })(),
            scrollingRestoreDelay: Math.max(0, Math.min(3000, Math.round(Number(this.scrollingRestoreDelayInput?.value ?? this.config?.scrollingRestoreDelay ?? 300) || 0))),
            scrollingRestoreInitialOnly: this.scrollingRestoreInitialOnlyInput?.checked ?? this.config?.scrollingRestoreInitialOnly ?? false,
            scrollingRememberSaveOnExitOnly: this.scrollingRememberSaveOnExitInput?.checked ?? this.config?.scrollingRememberSaveOnExitOnly ?? false,
            scrollingRememberLimit: Math.max(0, Math.min(50000, parseInt(this.scrollingRememberLimitInput?.value ?? String(this.config?.scrollingRememberLimit ?? 2000), 10) || 0)),
            scrollingRememberKeepOldest: this.scrollingRememberKeepOldestInput?.checked ?? this.config?.scrollingRememberKeepOldest ?? false,
            scrollingRestorePdf: this.scrollingRestorePdfInput?.checked ?? this.config?.scrollingRestorePdf ?? false,
            takeoverSplitOpen: this.takeoverSplitOpenInput?.checked ?? false,
            treeBacklinkIcon: this.treeBacklinkIconInput?.checked ?? true,
            fakeDocBreadcrumbEnabled: this.fakeDocBreadcrumbEnabledInput?.checked ?? true,
            docHierarchyNavEnabled: this.docHierarchyNavEnabledInput?.checked ?? true,
            docHierarchyNavSections: this.docHierarchyNavSectionInputs.length
                ? this.docHierarchyNavSectionInputs.filter(x => x.input.checked).map(x => x.key).join(",")
                : (this.config.docHierarchyNavSections ?? HN_DEFAULT_SECTIONS),
            docHierarchyNavMaxCount: this.docHierarchyNavMaxCountInput
                ? Math.max(0, Math.min(2000, Math.round(Number(this.docHierarchyNavMaxCountInput.value) || 0)))
                : (this.config.docHierarchyNavMaxCount ?? 128),
            docHierarchyNavNameLength: this.docHierarchyNavNameLengthInput
                ? Math.max(0, Math.min(200, Math.round(Number(this.docHierarchyNavNameLengthInput.value) || 0)))
                : (this.config.docHierarchyNavNameLength ?? 20),
            docHierarchyNavHideEmpty: this.docHierarchyNavHideEmptyInput?.checked ?? true,
            docHierarchyNavShowIcons: this.docHierarchyNavShowIconsInput?.checked ?? true,
            docHierarchyNavMaxHeight: this.docHierarchyNavMaxHeightInput
                ? Math.max(0, Math.min(100, Math.round(Number(this.docHierarchyNavMaxHeightInput.value) || 0)))
                : (this.config.docHierarchyNavMaxHeight ?? 10),
            plannerEnabled: this.plannerEnabledInput?.checked ?? true,
            // 浏览器总开关:控件不存在(移动端/未建页)时保持原值,不能被重置为 false
            browserEnabled: this.browserEnabledInput
                ? this.browserEnabledInput.checked
                : this.config.browserEnabled === true,
            // 「文件」面板功能已移除(虚拟文档树全面承接);保留配置键兼容旧存储
            showFileTreeDock: false,
            mountTreeRelation: {
                // 保留既有的 collapsed(面板运行时维护,不在这里覆盖)
                ...prevRelation,
                enabled: this.mountTreeRelationEnabledInput?.checked ?? false,
                sortMethod: (this.mountTreeRelationSortSelect?.value as "name" | "weight") || "name",
                weightAttrName: (this.mountTreeRelationWeightInput?.value || "").trim() || "weight",
                includePhysicalSubtree: this.mountTreeRelationPhysicalInput?.checked ?? false,
                caseSensitive: this.mountTreeRelationCaseInput?.checked ?? false,
                maxDepth: Math.max(1, parseInt(this.mountTreeRelationDepthInput?.value || "8", 10) || 8),
                maxNodes: Math.max(10, parseInt(this.mountTreeRelationNodesInput?.value || "500", 10) || 500),
                defaultExpandLevel: parseInt(this.mountTreeRelationExpandInput?.value || "1", 10) || 0,
            },
            mountTreeCustomPopup: this.mountTreeCustomPopupInput ? this.mountTreeCustomPopupInput.checked : (this.config.mountTreeCustomPopup === true),
            mountTreeHoverPreview: this.mountTreeHoverPreviewInput ? this.mountTreeHoverPreviewInput.checked : (this.config.mountTreeHoverPreview !== false),
            mountTreeHoverPreviewContent: this.mountTreeHoverPreviewContentInput ? this.mountTreeHoverPreviewContentInput.checked : (this.config.mountTreeHoverPreviewContent === true),
            mountTreeClickBehavior: this.mountTreeClickBehaviorSelect?.value === "toggle" ? "toggle" : "open",
            mountTreePlaceholder: (this.mountTreePlaceholderInput?.value || "").trim(),
        };
        // 连接方式:设置页上的端口/令牌/隧道地址回写到「当前激活的链路」,
        // 这样改端口或令牌等于改这条链路本身,切换回来还是同一套值。
        this.syncLanLinksFromSettings();
        // 默认运行内核:写注册表全局默认并持久化;变了就废弃现有内核实例,
        // 让下一次运行直接用新环境(旧实例留着会在旧环境里继续跑,违背"默认"预期)
        try {
            const raw = this.kernelDefaultSelect?.value || "syfe";
            const prev = getGlobalDefaultChoice();
            const choice = raw === "syfe"
                ? ({kind: "syfe"} as import("./utils/kernel/registry").KernelChoice)
                : (JSON.parse(raw) as import("./utils/kernel/registry").KernelChoice);
            const changed = JSON.stringify(prev) !== JSON.stringify(choice);
            setKernelChoice(DEFAULT_KERNEL_ID, choice);
            if (changed && prev) await disposeAllKernels();
        } catch {
            // 解析失败保留原默认
        }
        // 内置 Python 环境偏好:设置页可能直接改下拉/输入框后点保存，再兜底同步一次
        try {
            const prevPrefs = JSON.stringify(loadBuiltinPythonPrefs());
            const savedPython = configureBuiltinPython({
                envId: this.builtinPythonEnvSelect ? this.builtinPythonEnvSelect.value : loadBuiltinPythonPrefs().envId,
                interpreterPath: this.builtinPythonPathInput ? this.builtinPythonPathInput.value : loadBuiltinPythonPrefs().interpreterPath,
            });
            if (prevPrefs !== JSON.stringify(savedPython.prefs)) await disposeAllKernels();
        } catch {
            // 环境扫描失败不影响其他设置保存
        }
        await saveConfig(this, this.config);
        configureLanSyncAudit({
            enabled: this.config.lanSyncAuditEnabled === true,
            file: this.config.lanSyncAuditFile,
            workspaceDir: String((window as any).siyuan?.config?.system?.workspaceDir || ""),
        });
        resetLanSyncVerboseLog(this.config.lanSyncVerboseLog === true, this.config.lanSyncDebugFacilities);
        void applyLanDaemonLowPriority(this as any, this.config.lanSyncLowPriority === true);
        setGitExecutableOverride(getTimeMachineGitPath());
        if (prevImageAiPrompt.trim() !== String(this.config.imageAiPrompt || "").trim() && this.config.imageAiAutoClearCache !== false) {
            const cleared = await clearAllImageAiCache(this);
            if (cleared > 0) showMessage(`识图提示词已变更，已清除 ${cleared} 张图片的旧 AI 索引`, 4000, "info");
        }
        configureChineseWordSegmentation({moveEnabled: this.config?.cm6ChineseWordMove !== false, customDict: String(this.config?.cm6ChineseWordDict || "")});
        configureLocalStateStorage(this as any);
        configureTrashStorage(this as any);
        setGitLineAuthoringEnabled(this.config.gitLineAuthoring === true);
        setGitSignsEnabled(this.config.gitEditorSigns === true);
        applyGitConflictStyle(this.config);
        setTableFormatPadEnabled(this.config.tableFormatPadCells !== false);
        applyDrawioPreviewAlignment();
        startGitAutoSync(this as any);
        try {
            updateStartTabTitles(this as any);
        } catch {
            // 改标题失败不影响其他设置保存
        }
        // 设置里改了端口/令牌/接入地址时,把局域网任务地址同步到新的当前链路
        try {
            await refreshLanSyncTaskAddresses(this as any, true);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 保存设置后更新局域网任务地址失败:", e);
        }
        // 内核（后台服务）随思源启动：写 daemon-prefs.json；从关切到开时顺手拉起来，
        // 不必等下次启动（从开切到关只改设置，不强行停掉正在跑的服务）。
        if (this.daemonAutoStartInput || this.daemonShowTrayHotkeysInput) {
            try {
                const prev = loadDaemonPrefs();
                const prefs = {
                    ...prev,
                    ...(this.daemonAutoStartInput ? {autoStart: this.daemonAutoStartInput.checked} : {}),
                    ...(this.daemonShowTrayHotkeysInput ? {showTrayHotkeys: this.daemonShowTrayHotkeysInput.checked} : {}),
                };
                saveDaemonPrefs(prefs);
                if (this.daemonAutoStartInput && prefs.autoStart && !prevDaemonAutoStart) {
                    void ensureDaemon(prefs).catch((e) => {
                        console.warn("[siyuan-virtual-tree] 后台服务启动失败:", e);
                    });
                }
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 保存后台服务设置失败:", e);
            }
        }
        // 日志流目标/目录/日期格式可能改了：通知已打开的页签与 Dock 重新解析目标
        window.dispatchEvent(new CustomEvent(JOURNALS_CONFIG_CHANGED_EVENT));
        // 移动端 OneDrive 浮标跟随设置即时创建/移除
        if (isMobileFrontend()) {
            try {
                setManualScreenAwake(this.config.mobileKeepScreenAwake === true);
            } catch {
                // ignore
            }
            try {
                if (this.config.odMobileStatusEnabled === true) {
                    initOdMobileStatus(this);
                } else {
                    disposeOdMobileStatus();
                }
            } catch (e) {
                console.warn("[siyuan-file-editor] 移动端 OneDrive 状态浮标应用失败:", e);
            }
        }
        // 后台自动识图:开关/过滤/只识别新图改完立即生效；刚开启或从「补齐全部」
        // 切回「只识别新图」时重新取当前资源库作为基线，不追溯旧图。
        this.applyImageAutoIndexer({
            resetBaseline: this.config.imageAutoIndex === true
                && (!prevImageAutoIndex || (this.config.imageAutoIndexOnlyNew === true && !prevImageOnlyNew)),
        });
        // 自动快照:开关或间隔改了立刻按新配置重排定时器,不必重启
        this.startSnapshotScheduler();
        // 浏览器总开关是装配级别的开关(页签/Dock/全局链接拦截都在 onload 决定),
        // 这里只能提示重启,不做半途装配/拆卸。
        if (prevBrowserEnabled !== (this.config.browserEnabled === true)) {
            showMessage(
                this.config.browserEnabled
                    ? "已启用网页浏览器,重启思源后生效"
                    : "已关闭网页浏览器,重启思源后完全生效",
                5000,
                "info",
            );
        }
        // 局域网同步配置(服务端/实时监听/设备隧道/自动连接)跟随设置即时生效
        await this.applyLanSyncRuntimeSettings();
        // 面板值即用户值:回写 settings.json(只写与默认不同的项,与 VS Code 一致)
        syncUserSettingsFromConfig(this.config);
        await flushUserSettings();
        // CM6 代码块渲染开关跟随生效(关时退出编辑态 + 全部活跃视图重建)
        notifyCm6RenderConfigChanged();
        // 版本控制保留条数跟随设置生效(0=关闭并清空历史)
        this.applyVersionControlSettings();
        // 删除方式跟随设置生效
        setTrashMode(this.config.deleteMode || "plugin");
        syncCm6StyleVars(this.config);
        applyScrollingPreferences(this.config);
        // 双链:设置保存后全量失效反链/出链缓存(含文件名索引,扫描范围可能已变)
        clearBacklinkCache(true);
        // Markdown 引擎设置改完立即对已打开的页签生效(实时预览 / 阅读态各自
        // 按当前配置判断,挂对引擎的页签是 no-op)
        const mdTabs = ((this.getOpenedTab?.() ?? {})[MARKDOWN_TAB_TYPE] || []) as unknown as MarkdownTabInstance[];
        for (const mdInst of mdTabs) {
            try {
                mdInst._resyncEngineForConfig?.();
                mdInst._resyncBacklinkPanel?.();
            } catch {
                // 单页签重进失败不影响其余页签
            }
        }
        // 关闭未保存行为跟随设置生效
        setCloseUnsavedAction(this.config.closeUnsavedAction);
        // 自动保存队列按新配置重排计时(从关闭切到开启会立即接管当前脏页签)
        try {
            configurePendingSaveQueue(this as any);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 自动保存队列配置失败:", e);
        }
        // 保存状态栏指示器外观/开关立即生效
        try {
            applySaveStatusSettings(this as any);
        } catch {
            // ignore
        }
        // 文档面包屑细分设置:收集控件值(开关=布尔,数字=夹紧范围,下拉=字符串)写模块设置文件
        // 必须先于总开关 apply:总开关打开时的初始化会从磁盘读刚写入的值
        const fdbPatch: Record<string, string | number | boolean> = {};
        for (const [key, ctl] of Object.entries(this.fdbControls)) {
            if (ctl instanceof HTMLInputElement && ctl.type === "checkbox") {
                fdbPatch[key] = ctl.checked;
            } else if (ctl instanceof HTMLInputElement && ctl.type === "number") {
                const min = ctl.min === "" ? -Infinity : parseFloat(ctl.min);
                const max = ctl.max === "" ? Infinity : parseFloat(ctl.max);
                let n = parseFloat(ctl.value);
                if (isNaN(n)) n = Number(getFakeDocBreadcrumbDefaultSettings()[key] ?? 0) || 0;
                fdbPatch[key] = Math.min(max, Math.max(min, n));
            } else {
                fdbPatch[key] = (ctl as HTMLSelectElement).value;
            }
        }
        saveFakeDocBreadcrumbSettings(fdbPatch);
        // 文档面包屑总开关:关闭立即摘除已插入的面包屑,开启立即注入
        applyFakeDocBreadcrumb(this as any, this.config.fakeDocBreadcrumbEnabled !== false);
        // 文档层级导航:开关立即生效,细分设置变化强制重绘已打开文档
        applyDocHierarchyNav(this as any, this.config.docHierarchyNavEnabled !== false);
        refreshDocHierarchyNav(this as any);
        // 习惯与目标总开关:关闭停引擎落盘,开启读档+启动引擎并补注册 Dock
        void applyPlannerEnabled(this as any, this.config.plannerEnabled !== false).then(() => {
            this.ensurePlannerDock();
            this.applyPlannerTopBarIcon();
            // 布局恢复的新标签页早于模块激活,且设置里切换总开关后也要同步:
            // 数据/启用状态就绪后通知新标签页重绘「习惯与目标」速览区
            window.dispatchEvent(new CustomEvent(PLANNER_CHANGED_EVENT));
        });
        // 主题设置立即生效
        this.applyConfiguredThemes();
        // 顶栏「扩展市场」图标显隐立即生效
        this.applyMarketTopBarIcon();
        // 顶栏滚动快捷按钮显隐立即生效
        this.applyScrollTopBarIcons();
        // 编辑器设置(字体/换行/导航窗格……)对已打开的编辑器立即生效
        applyEditorOptions();
        // 终端状态栏显隐与外观立即对所有已打开的终端生效
        applyTerminalStatusBarVisibility(this as any);
        applyTerminalAppearance(this as any);
        applyTerminalTitleSettings(this as any);
        // 新标签页分区顺序 / 条目排序 / 速览卡片顺序:已打开的起始页立即重绘
        window.dispatchEvent(new CustomEvent(START_PAGE_CHANGED_EVENT));
        // 文档属性:文档内显隐重扫 + 所有面板按新 schema 重绘
        notifyDocPropertiesConfigChanged(this as any);
        this.refreshFileTrees();
        // 引用关系树开关影响「虚拟文档树」面板内容,通知面板重建(立即生效,无需重启)
        window.dispatchEvent(new CustomEvent(SYFE_RELATION_TREE_CHANGED_EVENT));
        showMessage("设置已保存,主题立即生效;终端设置需重开终端 Tab", 3000, "info");
    }

    // 脚本/测试用:打开 Git 面板并定位到指定仓库路径
    openGitPanelAt(path: string): void {
        openGitPanel(path);
    }

    // 脚本/测试用:Git 子模块与 limitToVault 能力（obsidian-git 对齐）
    async gitSubmodulesForTest(root: string, opts?: {scope?: string; withStatus?: boolean}) {
        return gitLocalSubmodules(root, opts);
    }

    async gitUpdateSubmodulesForTest(root: string, opts?: {init?: boolean; recursive?: boolean; remote?: boolean; merge?: boolean; rebase?: boolean; pathspec?: string}) {
        return gitLocalUpdateSubmodules(root, opts);
    }

    async gitPushSubmodulesForTest(root: string, pathspec = "") {
        return gitLocalPushSubmodules(root, pathspec);
    }

    async gitCheckoutForTest(root: string, branch: string, create = false, opts?: {recurseSubmodules?: boolean}) {
        await gitLocalCheckout(root, branch, create, opts);
        return true;
    }

    async gitStatusForTest(root: string, opts?: {pathspec?: string}) {
        return gitLocalStatus(root, opts);
    }

    async gitCommitAllForTest(root: string, message: string, opts?: {pathspec?: string}) {
        return gitLocalCommitAll(root, message, opts);
    }

    async gitGithubFileUrlForTest(filePath: string, mode: "file" | "history" = "file") {
        return gitLocalGithubFileUrl(filePath, mode);
    }

    gitVaultPathspecForTest(root: string, limitToVault: boolean, vaultPath?: string) {
        return gitLocalVaultPathspec(root, limitToVault, vaultPath);
    }

    async runGitAutoBackupForTest(opts?: {silent?: boolean; message?: string; respectPause?: boolean}) {
        return runGitAutoBackup(this as any, opts);
    }

    // 脚本/测试用:官方外部技能仓库目录、导入/更新与路径校验
    async fetchExternalSkillCatalogForTest(options?: any) {
        return fetchExternalSkillCatalog(EXTERNAL_SKILL_HOST_PLUGIN_ID, EXTERNAL_SKILL_HOST_VERSION, options || {});
    }

    async importExternalSkillsForTest(skillIds: string[], options?: any) {
        return importExternalSkills(skillIds, EXTERNAL_SKILL_HOST_PLUGIN_ID, EXTERNAL_SKILL_HOST_VERSION, options || {});
    }

    async installExternalSkillFilesForTest(files: any[], skillIds: string[] = [], pluginVersion = EXTERNAL_SKILL_HOST_VERSION, skillsFolder = "/data/ai-skills") {
        return installExternalSkillFiles(files, skillIds, EXTERNAL_SKILL_HOST_PLUGIN_ID, pluginVersion, skillsFolder);
    }

    async listInstalledExternalSkillsForTest() {
        return listInstalledExternalSkills();
    }

    compareSkillVersionsForTest(a: string, b: string) {
        return compareSkillVersions(a, b);
    }

    getSafeSkillTargetPathForTest(skillId: string, relativePath: string, skillsFolder?: string) {
        return getSafeSkillTargetPath(skillId, relativePath, skillsFolder);
    }

    async listAgentSkillsForTest() {
        return listAgentSkills();
    }

    async readAgentSkillFileForTest(skillId: string, filePath: string) {
        return readAgentSkillFile(skillId, filePath);
    }

    openAiAgentSkillsDialogForTest() {
        openAiAgentSkillsDialog();
    }

    // 语音对话 / 语音口令（llm-hub voiceChat / speechPopup 按功能并入）
    openAiChatDialogForTest() {
        openAiChatDialog(this as any);
    }

    resolveVoiceSubmitTextForTest(value: string, customPhrase = "") {
        return resolveVoiceSubmitText(value, customPhrase);
    }

    resolveVoiceSubmitPasteForTest(value: string, pastedText: string, selectionStart: number, selectionEnd: number, customPhrase = "") {
        return resolveVoiceSubmitPaste(value, pastedText, selectionStart, selectionEnd, customPhrase);
    }

    resolveConversationPasteForTest(value: string, pastedText: string, selectionStart: number, selectionEnd: number) {
        return resolveConversationPaste(value, pastedText, selectionStart, selectionEnd);
    }

    insertDictationAtCaretForTest(value: string, inserted: string, selectionStart: number, selectionEnd: number) {
        return insertDictationAtCaret(value, inserted, selectionStart, selectionEnd);
    }

    buildReadAloudSystemPromptForTest() {
        return buildReadAloudSystemPrompt();
    }

    effectiveVoiceSubmitPhraseForTest(customPhrase = "") {
        return effectiveVoiceSubmitPhrase(customPhrase);
    }

    // 模型定价与 Token 用量（llm-hub modelPricing 按功能并入）
    async chatCompletionStreamDetailedForTest(cfg: any, messages: any[], options: any = {}) {
        return chatCompletionStreamDetailed(cfg, messages, options);
    }

    nativeWebSearchProviderForTest(cfg: any) {
        return resolveNativeWebSearchProvider(cfg);
    }

    setNativeWebSearchOverrideForTest(kind: any) {
        setNativeWebSearchOverrideForTest(kind);
    }

    buildOpenAiResponsesPayloadForTest(cfg: any, messages: any[], options: any = {}) {
        return buildOpenAiResponsesPayload(cfg, messages, options);
    }

    buildAnthropicPayloadForTest(cfg: any, messages: any[], options: any = {}) {
        return buildAnthropicPayload(cfg, messages, options);
    }

    formatWebSearchCitationsForTest(content: string, citations: any[]) {
        return formatWebSearchCitations(content, citations);
    }

    calculateCostForTest(model: string, inputTokens: number, outputTokens: number, webSearchRequests = 0) {
        return calculateCost(model, inputTokens, outputTokens, webSearchRequests);
    }

    getKnownModelsForTest(providerType: string) {
        return getKnownModels(providerType);
    }

    makeAiUsageForTest(model: string, inputTokens: number, outputTokens: number, options: any = {}) {
        return makeAiUsage(model, inputTokens, outputTokens, options);
    }

    mergeAiUsageForTest(base: any, next: any) {
        return mergeAiUsage(base, next);
    }

    formatAiUsageLabelForTest(usage: any) {
        return formatAiUsageLabel(usage);
    }

    sanitizeAiUsageForTest(raw: any) {
        return sanitizeAiUsage(raw);
    }

    catalogModelsForTest(provider: any) {
        return catalogModels(provider);
    }

    // Vault 工具集 / 历史上下文限制（llm-hub vaultTools 按功能并入）
    vaultToolDefinitionsForTest(mode: any) {
        return vaultToolDefinitions(mode).map(t => t.function.name);
    }

    async executeVaultToolForTest(name: string, rawArgs: any, ctx: any) {
        return executeVaultTool(name, rawArgs, ctx);
    }

    findVaultTextContextsForTest(text: string, searchTerm: string, linesBefore = 2, linesAfter = 2) {
        return findVaultTextContexts(text, searchTerm, linesBefore, linesAfter);
    }

    isAllowedVaultPathForTest(raw: string, mode: any = "read") {
        return isAllowedVaultPath(raw, mode);
    }

    isAllowedVaultFolderForTest(raw: string) {
        return isAllowedVaultFolder(raw);
    }

    limitConversationHistoryForTest(entries: any[], maxPreviousMessages: number) {
        return limitConversationHistory(entries, maxPreviousMessages);
    }

    aiSelectItemsForTest(options: any) {
        return aiSelectItems(options);
    }

    // audio-recorder 0.6.324：全库 .md 音频链接动作、按章节切分与媒体路径重命名迁移
    findAudioReferencesForTest(text: string, notePath: string, sourcePath: string) {
        return findAudioReferences(text, notePath, sourcePath);
    }

    planAudioLinkRewriteForTest(content: string, options: any) {
        return planAudioLinkRewrite(content, options);
    }

    normalizeAudioLinkActionForTest(value: unknown) {
        return normalizeAudioLinkAction(value);
    }

    audioLinkActionsForTest() {
        return AUDIO_LINK_ACTION;
    }

    async updateAudioLinksInVaultForTest(sourcePath: string, newPaths: string[], action: any, options: any = {}) {
        return updateAudioLinksInVaultTask(this as any, sourcePath, newPaths, action, options);
    }

    async finalizeAudioOutputLinksForTest(sourcePath: string, newPaths: string[], options: any = {}) {
        return finalizeAudioOutputLinksTask(this as any, sourcePath, newPaths, options);
    }

    async runAudioCleanupFlowForTest(audioPath: string, config: any, options: any = {}) {
        return runAudioCleanupFlowTask(this as any, audioPath, config, options);
    }

    chapterCutsFromMarksForTest(marks: any[]) {
        return chapterCutsFromMarks(marks);
    }

    computeAudioCutRangesForTest(cuts: any[], sampleRate: number, totalFrames: number) {
        return computeAudioCutRanges(cuts, sampleRate, totalFrames);
    }

    splitAudioChannelsByCutsForTest(buffer: AudioBuffer, cuts: any[], wavFormat: any = "int16") {
        return splitAudioChannelsByCuts(buffer, cuts, wavFormat);
    }

    toAudioFileNameSegmentForTest(text: string, fallback = "part") {
        return toAudioFileNameSegment(text, fallback);
    }

    async splitAudioFileByCutsForTest(audioPath: string, cuts: any[], outDir: string, wavFormat: any = "int16") {
        return runAudioSplitFileByCuts(audioPath, cuts, outDir, wavFormat);
    }

    remapAudioTrackingPathForTest(path: string, oldPath: string, newPath: string) {
        return remapAudioTrackingPath(path, oldPath, newPath);
    }

    mergeAudioMarkListsForTest(primary: any[], incoming: any[]) {
        return mergeAudioMarkLists(primary, incoming);
    }

    remapAudioMarksStoreForTest(raw: any, oldPath: string, newPath: string) {
        return remapAudioMarksStore(raw, oldPath, newPath);
    }

    remapMusicPlayerStateForTest(raw: any, oldPath: string, newPath: string) {
        return remapMusicPlayerState(raw, oldPath, newPath);
    }

    remapTranscribeQueueStateForTest(raw: any, oldPath: string, newPath: string) {
        return remapTranscribeQueueState(raw, oldPath, newPath);
    }

    async migrateAudioMediaPathsForTest(oldPath: string, newPath: string, options: any = {}) {
        return migrateAudioMediaPaths(oldPath, newPath, options);
    }

    audioRecordingExtrasForTest() {
        return {
            clampSplitMinutes,
            sanitizeSplitPartSuffix,
            resolveAutoSplitConfig,
            buildPartFileName,
            formatInputLevelDb,
            inputLevelPercent,
            formatRecordedBytes,
            locateMarkerInParts,
            planRecordedAudioAutoSplit,
        };
    }

    remapProfileSourcePathForTest(sourcePath: string, oldPath: string, newPath: string) {
        return remapProfileSourcePath(sourcePath, oldPath, newPath);
    }

    sameProfileNotePathForTest(a: string, b: string) {
        return sameProfileNotePath(a, b);
    }

    async refreshAudioProfileCachesForTest(notePath: string) {
        return refreshAudioProfileCachesForNote(this as any, notePath);
    }

    async refreshAllAudioProfileCachesForTest() {
        return refreshAllAudioProfileCaches(this as any);
    }

    async migrateAudioProfileSourcePathsForTest(oldPath: string, newPath: string) {
        return migrateAudioProfileSourcePaths(this as any, oldPath, newPath);
    }

    async openRawMarkdownWindowForTest(path: string, title = "") {
        return openRawMarkdownWindow(path, title);
    }

    listRawMarkdownWindowsForTest(): string[] {
        return listRawMarkdownWindows();
    }

    closeRawMarkdownWindowsForTest(): void {
        closeRawMarkdownWindows();
    }

    async commitLinkBulkChangesForTest(paths: string[], message: string) {
        return commitLinkBulkChanges(paths, message);
    }

    livesyncChangesFeedHelpersForTest() {
        return {
            normalizeMode: normalizeLivesyncChangesFeedMode,
            buildPath: buildLivesyncChangesFeedPath,
            parseResponse: parseLivesyncChangesFeed,
        };
    }

    livesyncCustomHeadersHelpersForTest() {
        return {
            parse: parseLivesyncCustomHeaders,
            normalize: normalizeLivesyncCustomHeaders,
            mask: (settings: any) => maskLivesyncSettings(settings),
        };
    }

    builtinPythonEnvHelpersForTest() {
        return {
            discoverPythonEnvs,
            configureBuiltinPython,
            loadBuiltinPythonPrefs,
            getActiveEnv: () => getActiveBuiltinPythonEnv(),
            getInterpreterOverride: () => getPythonInterpreterOverride(),
            spawnEnvFor: buildBuiltinPythonSpawnEnv,
            resolvePythonInterpreter: resolveBuiltinPythonInterpreter,
            reset: (clearPrefs = false) => resetBuiltinPythonForTest(clearPrefs),
        };
    }

    mediaStepHelpersForTest(input: any) {
        const mode = input?.mode === "frame" || input?.mode === "keyframe" || input?.mode === "5s" ? input.mode : "5s";
        return {
            target: computeMediaStepTarget({...input, mode}),
            label: mediaStepLabel(mode),
            next: cycleMediaStepMode(mode, 1),
            prev: cycleMediaStepMode(mode, -1),
        };
    }

    mediaTimeLinksForTest(text: string) {
        return findMediaTimeLinks(text).map(l => ({label: l.label, href: l.href, kind: l.kind, seconds: l.seconds, alias: l.alias || "", startIndex: l.startIndex, endIndex: l.endIndex}));
    }

    mediaEmbeddingForPathForTest(embeddings: any[], path: string) {
        return mediaEmbeddingForPath(embeddings, path);
    }

    mediaEmbeddingGroupKeyForTest(binding: any) {
        return mediaEmbeddingGroupKey(binding);
    }

    mediaLinkGroupKeyForTest(link: any, embeddings: any[]) {
        return resolveMediaLinkGroupKey(link, embeddings);
    }

    resolveActiveMediaGroupForTest(embeddings: any[], ctx: any) {
        return resolveActiveMediaGroup(embeddings, ctx);
    }

    mediaLinkActiveIndexesForTest(links: any[], embeddings: any[], ctx: any) {
        return mediaTimeLinkActiveIndexes(links, embeddings, ctx);
    }

    syncParsePathPatternForTest(raw: string) {
        const parsed = parseSyncPathPattern(raw);
        if (!parsed.ok) return {ok: false, reason: parsed.reason};
        if (parsed.pattern.kind === "plain") {
            return {ok: true, kind: "plain", normalized: parsed.pattern.normalized};
        }
        return {ok: true, kind: "regex", source: parsed.pattern.source, flags: parsed.pattern.flags};
    }

    syncCompilePatternsForTest(text: string) {
        return compileSyncPathPatterns(text).length;
    }

    syncMatchPatternForTest(raw: string, rel: string) {
        const parsed = parseSyncPathPattern(raw);
        return parsed.ok ? matchesSyncPathPattern(parsed.pattern, rel) : false;
    }

    syncValidateRuleTextForTest(text: string) {
        return validateSyncRuleText(text);
    }

    syncValidatePatternsForTest(list: string[]) {
        return validateSyncPathPatterns(list);
    }

    syncNormalizePatternsForTest(list: string[]) {
        return normalizeSyncPathPatterns(list);
    }

    syncExcludedForTest(rel: string, text: string) {
        return isSyncPathExcludedByPatterns(rel, compileSyncPathPatterns(text));
    }

    syncIncludedForTest(rel: string, text: string) {
        return isSyncPathIncludedByWhitelist(rel, compileSyncPathPatterns(text));
    }

    syncFolderKeptForTest(folder: string, text: string) {
        return isSyncFolderKeptByWhitelist(folder, compileSyncPathPatterns(text));
    }

    syncRelPathAllowedForTest(task: any, rel: string) {
        return relPathAllowed(task, rel);
    }

    planMediaQueueInsertionForTest(text: string, mediaLine: number, seconds: number) {
        return planMediaQueueInsertion(text, mediaLine, seconds);
    }

    gitConflictHelpersForTest() {
        return {
            parseConflictBlocks,
            resolveBlockText,
            resolveConflictsInText,
            resolveConflictBlocksByChoices,
            conflictChoiceLabel,
            countConflicts,
            openGitConflictDialog: async (opts: any) => {
                const mod = await import("./components/git-conflict-dialog");
                return mod.openGitConflictDialog(this as any, opts);
            },
        };
    }

    canvasAiHelpersForTest() {
        return {
            extractCanvasWikiRefs,
            isCanvasKnowledgeMapInstruction,
            isCanvasReorganizeInstruction,
            parseCanvasInstructionResponse,
            parseCanvasKnowledgeMapResponse,
            buildDeterministicCanvasReorganizationPlan,
            mergeCanvasReorganizationPlans,
            applyCanvasLayoutDrafts,
            layoutCanvasKnowledgeMap,
            detectCanvasDocumentMode,
            normalizeCanvasDocumentMarkdown,
            defaultCanvasDocumentName,
        };
    }

    metaBindViewHelpersForTest() {
        return {
            parseMetaBindDisplays,
            extractMetaBindTemplateKeys,
            interpolateMetaBindTemplate,
            evaluateMetaBindMath,
            formatMetaBindDisplay,
            parseMetaBindJsView,
            resolveMetaBindRuntimeSettings,
            normalizeMetaBindExcludedFolders,
            isMetaBindExcludedPath,
        };
    }

    metaBindStorageHelpersForTest() {
        return {
            parseMetaBindTarget,
            getMetaBindTargetValue,
            setMetaBindMemoryTarget,
            getMetaBindMemorySnapshot,
            resetMetaBindMemoryStore,
            readMetaBindFrontmatter,
            setMetaBindValueInText,
        };
    }

    voiceSummaryApiHelpersForTest() {
        return {
            defaults: DEFAULT_TTS_VOICE_SETTINGS,
            normalize: normalizeTtsVoiceSettings,
            resolve: resolveVoiceSummaryApiConfig,
        };
    }

    hoverEditorHelpersForTest() {
        return {
            normalizeHoverEditorSettings,
            resolveHoverCssDimension,
            readHoverEditorSettings: () => readHoverEditorSettings(this as any),
            defaults: DEFAULT_HOVER_EDITOR_SETTINGS,
        };
    }
}

// HTML 属性/文本转义(主题名与 label 来自扩展包,不可信)
function escapeAttr(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function escapeText(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

// 虚拟文档树节点的显示名:优先从可见树节点取标签文本(同步),
// 树不可见(如新标签页固定区右键)时回退缓存,再回退空
const docLabelCache = new Map<string, string>();
function virtualLabelFromDOM(vPath: string): string {
    const sel = `.syfe-tree__item[data-path="${vPath.replace(/["\\]/g, "\\$&")}"] .syfe-tree__label`;
    const el = document.querySelector(sel) as HTMLElement | null;
    const text = el?.textContent?.trim();
    if (text) {
        docLabelCache.set(vPath, text);
        return text;
    }
    return docLabelCache.get(vPath) || "";
}
