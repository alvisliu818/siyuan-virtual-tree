// 表格导出文本生成（参考 Obsidian Advanced Tables 的 Export table to CSV 弹窗）。
// 从表格矩阵生成 CSV / TSV 文本：可选是否包含表头，字段按 RFC 4180 规则转义。
export type TableExportFormat = "csv" | "tsv";

export interface TableExportOptions {
    format?: TableExportFormat;
    includeHeaders?: boolean;
}

export function tableExportDelimiter(format: TableExportFormat): string {
    return format === "tsv" ? "\t" : ",";
}

export function tableExportExtension(format: TableExportFormat): string {
    return format === "tsv" ? "tsv" : "csv";
}

export function tableExportMime(format: TableExportFormat): string {
    return format === "tsv" ? "text/tab-separated-values;charset=utf-8" : "text/csv;charset=utf-8";
}

export function tableRowsToDelimited(
    rows: string[][],
    format: TableExportFormat = "csv",
    includeHeaders = true,
): string {
    const delimiter = tableExportDelimiter(format);
    const source = includeHeaders ? rows : rows.slice(1);
    const escapeCell = (raw: string): string => {
        const s = String(raw ?? "").trim();
        if (!s) return "";
        return s.includes(delimiter) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return source.map((row) => row.map(escapeCell).join(delimiter)).join("\r\n");
}