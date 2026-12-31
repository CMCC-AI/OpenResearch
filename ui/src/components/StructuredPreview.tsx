import { runtimeFetch } from "../runtimeRequest";
import { useLocale } from "../locale";
import { m } from "../paraglide/messages.js";
import { useEffect, useState } from "react";
import { readPreviewResponse } from "../previewText";
import { parseStructuredFile, STRUCTURED_PREVIEW_LIMIT, type StructuredDocument } from "../structuredPreview";
import { Spinner } from "./ui";
import { DelimitedTablePreview } from "./DelimitedTablePreview";

function columnName(index: number): string {
  let name = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) name = String.fromCharCode(65 + (value - 1) % 26) + name;
  return name;
}

export default function StructuredPreview({ url, name }: { url: string; name: string }) {
  const locale = useLocale();
  const [document, setDocument] = useState<StructuredDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState(0);
  const [page, setPage] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const response = await runtimeFetch(url, { credentials: "include", signal: controller.signal });
      if (!response.ok) throw new Error(m.sp_ui_read_failed({ status: response.status }));
      if (Number(response.headers.get("content-length")) > STRUCTURED_PREVIEW_LIMIT) { await response.body?.cancel(); throw new Error(m.sp_ui_too_large()); }
      const { bytes, truncated } = await readPreviewResponse(response, STRUCTURED_PREVIEW_LIMIT);
      controller.signal.throwIfAborted();
      if (truncated) throw new Error(m.sp_ui_too_large());
      const result = parseStructuredFile(bytes, name);
      controller.signal.throwIfAborted();
      setDocument(result);
    })().catch((cause: unknown) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => controller.abort();
  }, [url, name]);
  if (error) return <div className="p-4 text-sm text-subtext" role="alert">{error} <a href={url} download={name} className="text-primary">{m.sp_ui_download_original()}</a></div>;
  if (!document) return <div className="flex items-center gap-2 p-4 text-sm text-subtext"><Spinner />{m.sp_ui_generating()}</div>;
  const table = document.tables?.[sheet];
  const columns = table ? Math.max(0, ...table.rows.map((row) => row.length)) : 0;
  const delimited = /\.(csv|tsv)$/i.test(name);
  return <div className="flex min-h-0 flex-col gap-4 p-4 text-sm text-text">
    <div className="flex items-start justify-between gap-3"><div className="min-w-0 text-xs text-subtext">{document.notes.map((note) => <p className="m-0 mb-1" key={note}>{note}</p>)}</div><a href={url} download={name} className="shrink-0 text-primary">{m.sp_ui_download_original()}</a></div>
    {document.tables && <>
      <div role="tablist" aria-label={m.sp_ui_sheets_aria()} className="flex flex-wrap gap-1">{document.tables.map((item, index) => <button key={index} type="button" role="tab" aria-selected={sheet === index} onClick={() => { setSheet(index); setPage(0); }} className={`rounded-md border px-3 py-1.5 ${sheet === index ? "border-primary bg-primary-subtle text-primary" : "border-border text-subtext"}`}>{item.name}</button>)}</div>
      {table && !delimited && table.rows.length > 100 && <div className="flex items-center gap-3 text-xs text-subtext"><button type="button" disabled={page === 0} onClick={() => setPage(page - 1)} className="rounded border border-border px-2 py-1 disabled:opacity-45">{m.mat_cov_prev_page()}</button><span>{m.sp_ui_page_info({ page: page + 1, total: Math.ceil(table.rows.length / 100), rows: table.rows.length })}</span><button type="button" disabled={(page + 1) * 100 >= table.rows.length} onClick={() => setPage(page + 1)} className="rounded border border-border px-2 py-1 disabled:opacity-45">{m.mat_cov_next_page()}</button></div>}
      {table && delimited && <DelimitedTablePreview key={`${url}:${name}`} rows={table.rows} />}
      {table && !delimited && <div className="max-h-160 overflow-auto rounded-lg border border-border" role="tabpanel" aria-label={table.name}><table className="w-full border-collapse text-start text-xs"><thead className="sticky top-0 bg-surface"><tr><th className="border-b border-border p-2 text-start">{m.sp_ui_row_header()}</th>{Array.from({ length: columns }, (_, index) => <th key={index} className="min-w-24 border-b border-s border-border p-2 text-start">{columnName(index)}</th>)}</tr></thead><tbody>{table.rows.slice(page * 100, (page + 1) * 100).map((row, index) => <tr key={index}><th className="border-b border-border bg-surface p-2 text-start font-normal text-subtext">{page * 100 + index + 1}</th>{Array.from({ length: columns }, (_, column) => <td key={column} className="max-w-96 whitespace-pre-wrap break-words border-b border-s border-border p-2 align-top">{row[column] ?? ""}</td>)}</tr>)}</tbody></table></div>}
    </>}
    {document.sections?.map((section, index) => <section key={index} className="min-w-0 rounded-lg border border-border p-4"><h3 className="mt-0 mb-3 text-sm font-medium">{section.title}</h3><pre className={`m-0 whitespace-pre-wrap break-words text-sm leading-relaxed ${section.code ? "font-mono" : "font-sans"}`}>{section.text || m.sp_ui_no_text()}</pre></section>)}
    {document.entries && <div className="overflow-auto rounded-lg border border-border"><table className="w-full border-collapse text-start text-sm"><thead className="bg-surface"><tr><th className="p-2 text-start">{m.sp_ui_file_path()}</th><th className="p-2 text-end">{m.sp_ui_orig_size()}</th></tr></thead><tbody>{document.entries.map((entry, index) => <tr key={index}><td className="break-all border-t border-border p-2">{entry.name}{entry.encrypted ? m.sp_ui_encrypted() : ""}</td><td className="whitespace-nowrap border-t border-border p-2 text-end text-subtext">{entry.size.toLocaleString(locale)} B</td></tr>)}</tbody></table></div>}
  </div>;
}
