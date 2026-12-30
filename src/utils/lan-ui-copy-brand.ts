/**
 * 局域网同步/临时收发界面文案品牌扫描（0.6.849）：
 * 界面文案（含 title / placeholder / aria-label 与提示消息）只使用「安卓端」「互传协议」等通用表述，
 * 不出现第三方同步或互传产品名称；协议端点路径 /api/localsend 与内部字段名不算文案，不误报。
 */
export const LAN_UI_THIRD_PARTY_BRANDS = ["Syncthing", "LocalSend"] as const;

export function scanLanUiCopyForThirdPartyBrands(text: unknown): string[] {
    const s = String(text ?? "");
    if (!s) return [];
    const out: string[] = [];
    for (const brand of LAN_UI_THIRD_PARTY_BRANDS) {
        const re = new RegExp(`(?<![A-Za-z0-9_])${brand}(?![A-Za-z0-9_])`);
        if (re.test(s) && !out.includes(brand)) out.push(brand);
    }
    return out;
}

export function lanUiCopyHasThirdPartyBrands(text: unknown): boolean {
    return scanLanUiCopyForThirdPartyBrands(text).length > 0;
}

export function lanUiCopyBrandGuard0849ForTest(): {ok: boolean; checks: Array<{name: string; ok: boolean}>} {
    const checks: Array<{name: string; ok: boolean}> = [];
    const rec = (name: string, ok: boolean) => checks.push({name, ok: ok === true});

    const mixed = scanLanUiCopyForThirdPartyBrands("参考 Syncthing 与 LocalSend 配置");
    const clean = scanLanUiCopyForThirdPartyBrands("参考安卓端与互传协议配置");
    rec("detects_brand_words", mixed.length === 2 && mixed.includes("Syncthing") && mixed.includes("LocalSend") && clean.length === 0);

    const technical = scanLanUiCopyForThirdPartyBrands("/api/localsend lanTempLocalSendCompat lanTempLocalSendHttpsPort localSendDeclaredLimit");
    rec("ignores_paths_and_embedded_identifiers", technical.length === 0);

    const deduped = scanLanUiCopyForThirdPartyBrands("Syncthing 一处、Syncthing 两处，再提 LocalSend");
    rec("reports_unique_brand_per_copy", deduped.length === 2 && deduped[0] === "Syncthing" && deduped[1] === "LocalSend");

    const samples = [
        "参考 ListenAddresses：同步服务端绑定的网卡地址（默认 0.0.0.0 全部网卡）",
        "参考安卓端 PREF_BACKUP_PASSWORD：非空时导出 AES-GCM 加密备份",
        "参考互传协议 WebShareDownload.pin / setWebPin：网页互传独立 PIN",
        "总体同步进度（参考安卓端 getTotalSyncCompletion）：已同步 80%",
        "设备级自定义同步条件（对应安卓端设备条件）：只约束自动/实时同步",
    ];
    rec("clean_ui_samples_pass", samples.every(s => !lanUiCopyHasThirdPartyBrands(s)));

    return {ok: checks.every(c => c.ok), checks};
}