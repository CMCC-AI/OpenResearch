import { lazy, Suspense } from "react";
import { m } from "../paraglide/messages.js";
import { Spinner } from "./ui";
const StructuredPreview = lazy(() => import("./StructuredPreview").catch(() => ({ default: ({ url, name }: { url: string; name: string }) => <div className="p-4 text-sm text-subtext">{m.sp_ui_load_failed_prefix()}<a href={url} download={name} className="text-primary">{m.sp_ui_download_original()}</a>.</div> })));
/** Share one bounded parser and rendering surface between artifacts and file tabs. */
export function StructuredFilePreview({ url, name }: { url: string; name: string }) {
  return <Suspense fallback={<div className="flex items-center gap-2 p-4 text-sm text-subtext"><Spinner />{m.sp_ui_loading()}</div>}><StructuredPreview key={`${url}:${name}`} url={url} name={name} /></Suspense>;
}
