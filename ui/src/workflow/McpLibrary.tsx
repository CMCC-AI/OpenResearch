import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { m } from "../paraglide/messages.js";
import {
  deleteMcpServer,
  importMcpConfig,
  listMcpServers,
  testMcpServer,
  updateMcpServer,
} from "../api";
import { queryClient, workspaceKey } from "../queries/client";
import { Badge, Button, showAlert } from "../components/ui";
import { CapabilityTile } from "./CapabilityTile";
import type { McpServer } from "./model";

export function McpLibrary() {
  const serversQuery = useQuery({
    queryKey: workspaceKey("mcpServers"),
    queryFn: ({ signal }) => listMcpServers(signal),
  });
  const servers = serversQuery.data ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = servers.find((server) => server.id === selectedId) ?? null;
  const [pasteText, setPasteText] = useState("");
  const [importing, setImporting] = useState(false);
  const [pasteResult, setPasteResult] = useState<string | null>(null);

  async function importPaste() {
    setImporting(true);
    setPasteResult(null);
    try {
      const result = await importMcpConfig(pasteText);
      setPasteText("");
      void queryClient.invalidateQueries({ queryKey: workspaceKey("mcpServers") });
      const parts = [];
      if (result.created) parts.push(m.wf_mcp_added_count({ count: result.created }));
      if (result.updated) parts.push(m.wf_mcp_updated_count({ count: result.updated }));
      setPasteResult(m.wf_mcp_saved({
        parts: parts.join(", ") || m.wf_mcp_no_change(),
        names: result.names.join(", "),
        errors: result.errors.length ? m.wf_mcp_errors_suffix({ errors: result.errors.join("; ") }) : "",
      }));
    } catch (error) {
      setPasteResult(null);
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setImporting(false);
    }
  }

  async function toggle(server: McpServer) {
    try {
      await updateMcpServer(server.id, {
        name: server.name,
        transport: server.transport,
        command: server.command,
        args: server.args,
        env: server.env,
        url: server.url,
        headers: server.headers,
        description: server.description,
        enabled: !server.enabled,
      });
      void queryClient.invalidateQueries({ queryKey: workspaceKey("mcpServers") });
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    }
  }

  async function remove(server: McpServer) {
    if (!window.confirm(m.wf_mcp_confirm_delete({ name: server.name }))) return;
    try {
      await deleteMcpServer(server.id);
      setSelectedId(null);
      void queryClient.invalidateQueries({ queryKey: workspaceKey("mcpServers") });
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    }
  }

  async function test(server: McpServer) {
    const result = await testMcpServer({
      name: server.name,
      transport: server.transport,
      command: server.command,
      args: server.args,
      env: server.env,
      url: server.url,
      headers: server.headers,
      description: server.description,
      enabled: server.enabled,
    }).catch((error) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    showAlert(
      result.ok
        ? m.wf_mcp_test_ok({ name: server.name, tools: result.tools?.length ? m.wf_mcp_test_tools({ tools: result.tools.join(", ") }) : "" })
        : m.wf_mcp_test_fail({ name: server.name, error: result.error ?? "" }),
      result.ok ? "success" : "error",
    );
  }

  return <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[280px_minmax(0,1fr)]">
    <aside className="min-h-0 overflow-y-auto border-b border-border p-3 lg:border-b-0 lg:border-e">
      <Button className="mb-3 w-full" variant="primary" onClick={() => setSelectedId(null)}><Plus size={15} />{m.wf_mcp_add_btn()}</Button>
      {servers.length === 0 && <p className="m-0 text-xs leading-relaxed text-subtext">{m.wf_mcp_empty()}</p>}
      <div className="flex flex-col gap-1" aria-label={m.wf_mcp_list_aria()}>
        {servers.map((server) => <button key={server.id} type="button" aria-pressed={selectedId === server.id} onClick={() => setSelectedId(server.id)} className={`flex min-w-0 items-center gap-2 rounded-md border px-2.5 py-2 text-start ${selectedId === server.id ? "border-primary bg-surface" : "border-transparent hover:bg-surface"}`}>
          <CapabilityTile kind="mcp" name={server.name} hint={server.transport} />
          <span className="min-w-0 flex-1"><strong className="block truncate text-sm font-normal text-text">{server.name}</strong><span className="block truncate text-xs text-subtext">{server.transport === "stdio" ? server.command : server.url}</span></span>
          {server.enabled ? <Badge size="small">{m.wf_mcp_enabled()}</Badge> : <span className="text-xs text-subtext">{m.wf_mcp_disabled()}</span>}
        </button>)}
      </div>
    </aside>
    <section className="min-h-0 overflow-y-auto p-5" aria-label={m.wf_mcp_cfg_aria()}>
      {selected ? <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <div><h2 className="m-0 text-lg font-normal">{selected.name}</h2><p className="mb-0 mt-1 text-sm text-subtext">{selected.description || m.wf_ab_no_skill_desc()}</p></div>
        <section className="flex flex-col gap-1.5 text-sm" aria-label={m.wf_mcp_sec_cfg_aria()}>
          <h3 className="m-0 text-sm font-normal">{m.wf_mcp_sec_cfg_title()}</h3>
          <ul className="m-0 flex list-disc flex-col gap-1 ps-8 leading-relaxed text-text">
            <li>{m.wf_mcp_type_label()}{selected.transport === "stdio" ? m.wf_mcp_type_stdio() : m.wf_mcp_type_http()}</li>
            {selected.transport === "stdio"
              ? <li className="break-all">{m.wf_mcp_cmd_label()}<code className="font-mono text-xs">{[selected.command, ...selected.args].join(" ")}</code></li>
              : <li className="break-all">{m.wf_mcp_url_label()}<code className="font-mono text-xs">{selected.url}</code></li>}
            {selected.transport === "stdio" && Object.keys(selected.env).length > 0 && <li>{m.wf_mcp_env_label({ keys: Object.keys(selected.env).join(", ") })}</li>}
            {selected.transport === "http" && Object.keys(selected.headers).length > 0 && <li>{m.wf_mcp_headers_label({ keys: Object.keys(selected.headers).join(", ") })}</li>}
            <li className="text-subtext">{m.wf_mcp_note_override()}</li>
          </ul>
        </section>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selected.enabled} onChange={() => void toggle(selected)} />{m.wf_mcp_enabled()}</label>
          <Button disabled={!selected.enabled} onClick={() => void test(selected)}>{m.wf_mcp_test_btn()}</Button>
          <Button variant="danger" onClick={() => void remove(selected)}><Trash2 size={14} />{m.wf_mcp_delete_btn()}</Button>
        </div>
      </div> : <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <div><h2 className="m-0 text-lg font-normal">{m.wf_mcp_add_title()}</h2><p className="mb-0 mt-1 text-sm text-subtext">{m.wf_mcp_add_desc()}</p></div>
        <textarea className="min-h-48 w-full resize-y rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-text outline-none focus:border-text" value={pasteText} placeholder={'{"mcpServers": {"filesystem": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]}}}'} onChange={(event) => setPasteText(event.target.value)} />
        {pasteResult && <p role="status" className="m-0 text-sm leading-relaxed text-text">{pasteResult}</p>}
        <div className="flex items-center gap-2">
          <Button variant="primary" disabled={importing || !pasteText.trim()} onClick={() => void importPaste()}>{m.wf_mcp_import_btn()}</Button>
          <span className="text-xs text-subtext">{m.wf_mcp_format_hint()}</span>
        </div>
      </div>}
    </section>
  </div>;
}
