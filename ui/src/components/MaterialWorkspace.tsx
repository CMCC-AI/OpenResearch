import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getChatMessagesQuery } from "../queries/chat";
import { sessionMaterialIds } from "../sessionMaterials";
import { MaterialReaderPane } from "./MaterialReader";
import { Button, Spinner } from "./ui";
import { m } from "../paraglide/messages.js";

export default function MaterialWorkspace({ sessionId, requestedId }: { sessionId: string | null; requestedId?: string }) {
  const query = useQuery({ ...getChatMessagesQuery(sessionId ?? ""), enabled: Boolean(sessionId) });
  const [selection, setSelection] = useState<{ requested?: string; id: string } | null>(null);
  const ids = sessionMaterialIds(query.data?.messages ?? [], query.data?.activeLeafId);
  const preferred = selection?.requested === requestedId ? selection?.id : requestedId;
  const id = preferred && ids.includes(preferred) ? preferred : requestedId && ids.includes(requestedId) ? requestedId : ids[0];
  if (!sessionId) return <EmptyMaterials />;
  if (!query.data && query.isPending) return <div role="status" className="flex flex-1 items-center justify-center gap-2 p-4 text-sm text-subtext"><Spinner />{m.mat_ws_loading()}</div>;
  if (query.isError) return <div role="alert" className="p-4 text-sm text-accent-red">{m.mat_ws_error()}<Button onClick={() => void query.refetch()}>{m.app_retry()}</Button></div>;
  if (!id) return <EmptyMaterials />;
  return <div className="flex h-full min-h-0 flex-col">
    {ids.length > 1 && <label className="flex shrink-0 items-center gap-2 border-b border-border p-3 text-sm">{m.mat_ws_batch_label()}<select aria-label={m.mat_ws_batch_aria()} className="min-w-0 flex-1 rounded-md border border-border bg-background p-1.5" value={id} onChange={event => setSelection({ requested: requestedId, id: event.target.value })}>{ids.map((value, index) => <option key={value} value={value}>{m.mat_ws_batch_option({ index: ids.length - index, id: value.slice(0, 8) })}</option>)}</select></label>}
    <div className="min-h-0 flex-1"><MaterialReaderPane key={id} id={id} sessionId={sessionId} /></div>
  </div>;
}

function EmptyMaterials() {
  return <div role="status" className="flex h-full flex-col items-center justify-center p-6 text-center text-sm text-subtext"><p>{m.mat_ws_empty_1()}</p><p>{m.mat_ws_empty_2()}</p></div>;
}
