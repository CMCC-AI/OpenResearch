import { lazy, Suspense, useState, useSyncExternalStore, useContext } from "react";
import { MaterialNavigationContext, MaterialScopeContext } from "../materialNavigation";
import { FolderOpen } from "lucide-react";
import { getWorkspaceGeneration, subscribeWorkspace } from "../queries/client";
import { m } from "../paraglide/messages.js";

const MaterialReader = lazy(() => import("./MaterialReader"));

export function MaterialChip({ id }: { id: string }) {
  const openMaterials = useContext(MaterialNavigationContext);
  const materialScope = useContext(MaterialScopeContext);
  const scope = useSyncExternalStore(subscribeWorkspace, getWorkspaceGeneration);
  const [open, setOpen] = useState<number | null>(null);
  // 计划登记后材料范围冻结：后上传的包不在清单里，专家读不到。当场说清楚，避免用户以为已经生效。
  const outOfScope = materialScope?.registeredIds !== undefined && !materialScope.registeredIds.includes(id);
  return <div className="mt-2 max-w-full text-sm">
    <button type="button" className="flex max-w-full items-center gap-2 rounded-md border border-border px-3 py-2 text-primary hover:bg-surface" aria-haspopup={openMaterials ? undefined : "dialog"} onClick={() => openMaterials ? openMaterials(id) : setOpen(scope)}><FolderOpen size={16} className="shrink-0" />{m.mat_chip_browse()}</button>
    {outOfScope && <p className="m-0 mt-1 text-xs text-accent-amber">{m.mat_chip_out_of_scope()}</p>}
    {open === scope && <Suspense fallback={<span role="status" className="ml-2 text-subtext">{m.app_loading_materials()}</span>}>
      <MaterialReader key={`${scope}:${id}`} id={id} onClose={() => setOpen(null)} />
    </Suspense>}
  </div>;
}
