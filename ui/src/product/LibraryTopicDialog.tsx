import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { get, post } from "../api/client";
import { Button } from "../components/ui";

export interface LibraryTopic {
  id: string;
  name: string;
  itemIds: string[];
}

export function loadTopics(signal?: AbortSignal) {
  return get<{ topics: LibraryTopic[] }>("/api/paper-library/topics", signal, true)
    .then(result => result.topics);
}

export function editTopic(input: { topicId?: string; name?: string; itemIds: string[]; remove?: boolean }) {
  return post<{ topicId: string; changed: string[] }>("/api/paper-library/topics", input, false, true);
}

export function LibraryTopicDialog({ owner, count, allowAll, createOnly, onClose, onSave }: {
  owner: string;
  count: number;
  allowAll?: boolean;
  createOnly?: boolean;
  onClose: () => void;
  onSave: (topicId: string, label: string, report: (text: string) => void) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const topics = useQuery({
    queryKey: ["library-topics", owner],
    queryFn: ({ signal }) => loadTopics(signal),
    enabled: !createOnly,
    staleTime: 0,
    retry: false,
  });
  const [target, setTarget] = useState(createOnly ? "new" : "");
  const [name, setName] = useState("");
  const [created, setCreated] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const selected = topics.data?.find(topic => topic.id === target);
  const valid = target === "new" ? Boolean(name.trim()) : Boolean(selected || (allowAll && !target));
  const save = async () => {
    if (busy || !valid) return;
    setBusy(true);
    setError("");
    try {
      let id = target;
      if (target === "new") {
        id = created || (await editTopic({ name: name.trim(), itemIds: [] })).topicId;
        setCreated(id);
      }
      await onSave(id, target === "new" ? name.trim() : selected?.name ?? "全部资料", setProgress);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setProgress("");
    }
  };
  return (
    <dialog ref={ref} aria-label="选择资料库专题" onCancel={event => {
      event.preventDefault();
      if (!busy) onClose();
    }} className="m-auto w-full max-w-sm rounded-2xl border border-border bg-background p-5 text-text shadow-elevated backdrop:bg-black/30">
      <form className="flex flex-col gap-4" onSubmit={event => { event.preventDefault(); void save(); }}>
        <h2 className="m-0 text-base font-semibold">{createOnly ? "新建专题" : `将 ${count} 篇论文加入${allowAll ? "资料库" : "专题"}`}</h2>
        {!createOnly && <select aria-label="目标专题" value={target} disabled={busy || !!created}
          onChange={event => { setTarget(event.target.value); setError(""); }}
          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
          <option value="" disabled={!allowAll}>{allowAll ? "全部资料（暂不分类）" : "选择专题"}</option>
          <option value="new">＋ 新建专题</option>
          {topics.data?.map(t => <option key={t.id} value={t.id}>{t.name}（{t.itemIds.length} 篇）</option>)}
        </select>}
        {target === "new" && <input aria-label="专题名称" placeholder="输入专题名称" maxLength={80}
          value={name} disabled={busy || !!created} onChange={e => setName(e.target.value)}
          className="rounded-lg border border-border bg-background px-3 py-2 text-sm" />}
        {allowAll && <p className="m-0 text-xs text-subtext">保存书目与可用摘要，已收藏的论文可加入多个专题。</p>}
        {topics.isError && !createOnly && <button type="button" onClick={() => void topics.refetch()} className="text-xs text-primary">专题加载失败，点击重试</button>}
        {progress && <span role="status" className="text-xs text-subtext">{progress}</span>}
        {error && <span role="alert" className="text-sm text-accent-red">{error}</span>}
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy || !valid} variant="primary">{busy ? "保存中…" : error ? "重试" : createOnly ? "创建" : "加入"}</Button>
        </div>
      </form>
    </dialog>
  );
}
