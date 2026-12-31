import { scopedGraphNodes } from "../paperListView";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Edge,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import {
  BookOpen,
  BookmarkPlus,
  Calendar,
  Check,
  ChevronDown,
  Code2,
  Cpu,
  Download,
  ExternalLink,
  FlaskConical,
  GitBranch,
  Layers,
  Maximize2,
  Minimize2,
  Network,
  Plus,
  Quote,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { m } from "../paraglide/messages.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  enrichPaperGraph,
  fetchPaperSnowball,
  type DeterministicBrief,
  type DiscoveryScope,
  type GraphEdge,
  type GraphNode,
  type LiteratureHit,
  type PaperGraph,
} from "../api";
import {
  buildGraphMermaid,
  buildGraphSvg,
  buildInteractiveDiscoverHtml,
  buildResearchBundleMarkdown,
  downloadBlobFile,
  downloadTextFile,
  renderSvgToPngBlob,
  resolveExportPalette,
  sanitizeExportFilename,
} from "../product/discoverExport";
import {
  EMPTY_GRAPH_EXTRAS,
  type DiscoverGraphExtrasSnapshot,
} from "../product/discoverHistoryStore";
import { paperSelectionKey } from "../product/discoverWorkflows";
import { LIT_SOURCE_NAME, LitSourceLogo, paperUrl } from "./LitSourceLogo";
import { MathText } from "./MathText";

type EntityKind = GraphNode["kind"];
type GraphLayoutMode = "cluster" | "timeline";

type FlowNodeData = {
  item: GraphNode;
  highlighted: boolean;
  dimmed: boolean;
  expanded: boolean;
  expanding: boolean;
};

type GraphFlowNode = Node<FlowNodeData, EntityKind>;

const CLUSTER_TONES = [
  "border-primary bg-primary-subtle",
  "border-accent-blue bg-accent-blue-subtle",
  "border-accent-green bg-accent-green-subtle",
  "border-accent-amber bg-accent-amber-subtle",
  "border-accent-purple bg-accent-purple-subtle",
] as const;

const LAYER_OPTIONS: { kind: EntityKind; label: string }[] = [
  { kind: "topic", get label() { return m.disc_mermaid_topics(); } },
  { kind: "paper", get label() { return m.disc_node_paper(); } },
  { kind: "anchor", get label() { return m.disc_node_anchor(); } },
  { kind: "artifact", get label() { return m.disc_node_artifact_group(); } },
  { kind: "author", get label() { return m.disc_node_author(); } },
];

function clusterToneClass(
  clusterId: string,
  clusterIds: string[],
  kind: EntityKind,
): string {
  if (kind === "anchor") return "border-dashed border-primary bg-surface";
  if (kind === "artifact") return "border-accent-amber bg-accent-amber-subtle";
  if (kind === "author") return "border-accent-purple bg-accent-purple-subtle";
  if (clusterId === "other") return "border-border-variant bg-surface";
  const idx = clusterIds.indexOf(clusterId);
  if (idx === -1) return "border-primary bg-primary-subtle";
  return CLUSTER_TONES[idx % CLUSTER_TONES.length];
}

function TopicGraphNodeCard({ data, selected }: NodeProps<GraphFlowNode>) {
  const { item, dimmed, highlighted } = data;
  const isRoot = item.key === "query:root";
  return (
    <div
      className={`w-52 rounded-xl border px-3 py-2 shadow-hairline transition-opacity ${
        isRoot
          ? "border-primary bg-primary-subtle text-primary"
          : "border-accent-blue bg-accent-blue-subtle text-text"
      } ${selected || highlighted ? "ring-2 ring-primary" : ""} ${dimmed ? "opacity-40" : "opacity-100"}`}
    >
      <Handle type="target" position={Position.Left} className="opacity-0" />
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="inline-flex items-center gap-1 font-medium text-primary">
          <Layers size={12} />
          {isRoot ? m.disc_node_root() : m.disc_node_topic()}
        </span>
        {item.count !== undefined && (
          <span className="rounded-full bg-background px-1.5 py-0.5 text-xs text-subtext">
            {m.disc_count_papers({ count: item.count ?? 0 })}
          </span>
        )}
      </div>
      <div className="mt-1 line-clamp-2 text-xs font-semibold leading-snug text-text">
        <MathText text={item.title} />
      </div>
      <Handle type="source" position={Position.Right} className="opacity-0" />
    </div>
  );
}

function PaperOrAnchorNodeCard({ data, selected }: NodeProps<GraphFlowNode>) {
  const { item, dimmed, highlighted, expanded, expanding } = data;
  const isAnchor = item.kind === "anchor";
  return (
    <div
      className={`w-60 rounded-xl border px-3 py-2.5 shadow-hairline transition-opacity ${
        isAnchor ? "border-dashed border-primary bg-surface" : "border-border bg-background"
      } ${selected || highlighted ? "ring-2 ring-primary" : ""} ${dimmed ? "opacity-40" : "opacity-100"}`}
      title={m.graph_paper_tip()}
    >
      <Handle type="target" position={Position.Left} className="opacity-0" />
      <div className="mb-1 flex items-center justify-between gap-2 text-xs text-subtext">
        <span className="inline-flex min-w-0 items-center gap-1 truncate">
          {item.paperIndex !== undefined ? (
            <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
              [{item.paperIndex + 1}]
            </span>
          ) : (
            <span className="rounded bg-primary-subtle px-1.5 py-0.5 font-medium text-primary">
              {m.disc_node_anchor()}
            </span>
          )}
          <LitSourceLogo source={item.source} size={12} decorative />
          <span className="truncate">{item.clusterLabel}</span>
        </span>
        {item.year && <span className="shrink-0 text-muted">{item.year}</span>}
      </div>
      <div className="line-clamp-2 text-xs font-medium leading-snug text-text">
        <MathText text={item.title} />
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted">
        {item.citations !== undefined && <span>{m.disc_count_citations({ count: item.citations })}</span>}
        {item.hasCode && <span className="text-primary">{m.disc_has_code()}</span>}
        {item.hasOa && <span className="text-accent-green">OA</span>}
        {expanding && <span className="text-primary">{m.graph_expanding()}</span>}
        {!expanding && expanded && <span className="text-accent-blue">{m.graph_expanded()}</span>}
      </div>
      <Handle type="source" position={Position.Right} className="opacity-0" />
    </div>
  );
}

function ArtifactGraphNodeCard({ data, selected }: NodeProps<GraphFlowNode>) {
  const { item, dimmed, highlighted } = data;
  const typeLabel =
    item.artifactType === "benchmark"
      ? m.disc_node_benchmark()
      : item.artifactType === "method"
        ? m.disc_node_method()
        : m.disc_node_repo();
  const Icon =
    item.artifactType === "benchmark"
      ? FlaskConical
      : item.artifactType === "method"
        ? Cpu
        : Code2;
  return (
    <div
      className={`w-48 rounded-xl border border-accent-amber bg-accent-amber-subtle px-3 py-2 shadow-hairline transition-opacity ${
        selected || highlighted ? "ring-2 ring-primary" : ""
      } ${dimmed ? "opacity-40" : "opacity-100"}`}
    >
      <Handle type="target" position={Position.Left} className="opacity-0" />
      <div className="flex items-center justify-between gap-1.5 text-xs text-accent-amber">
        <span className="inline-flex items-center gap-1 font-medium">
          <Icon size={12} />
          {typeLabel}
        </span>
        {item.count !== undefined && item.count > 0 && (
          <span className="rounded bg-background px-1.5 py-0.5 text-xs text-subtext">
            {m.disc_count_papers({ count: item.count ?? 0 })}
          </span>
        )}
      </div>
      <div className="mt-1 truncate text-xs font-semibold text-text">{item.title}</div>
      <Handle type="source" position={Position.Right} className="opacity-0" />
    </div>
  );
}

function AuthorGraphNodeCard({ data, selected }: NodeProps<GraphFlowNode>) {
  const { item, dimmed, highlighted } = data;
  return (
    <div
      className={`w-44 rounded-full border border-accent-purple bg-accent-purple-subtle px-3 py-2 shadow-hairline transition-opacity ${
        selected || highlighted ? "ring-2 ring-primary" : ""
      } ${dimmed ? "opacity-40" : "opacity-100"}`}
    >
      <Handle type="target" position={Position.Left} className="opacity-0" />
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-text">
          <Users size={12} className="shrink-0 text-accent-purple" />
          <span className="truncate">{item.title}</span>
        </span>
        {item.count !== undefined && (
          <span className="shrink-0 rounded-full bg-background px-1.5 py-0.5 text-xs text-subtext">
            {m.disc_count_papers({ count: item.count ?? 0 })}
          </span>
        )}
      </div>
      <Handle type="source" position={Position.Right} className="opacity-0" />
    </div>
  );
}

const nodeTypes = {
  topic: TopicGraphNodeCard,
  paper: PaperOrAnchorNodeCard,
  anchor: PaperOrAnchorNodeCard,
  artifact: ArtifactGraphNodeCard,
  author: AuthorGraphNodeCard,
};

function nodeDimensions(kind: EntityKind): { width: number; height: number } {
  switch (kind) {
    case "topic":
      return { width: 212, height: 68 };
    case "artifact":
      return { width: 196, height: 62 };
    case "author":
      return { width: 180, height: 42 };
    default:
      return { width: 244, height: 96 };
  }
}

async function computePositions(
  nodes: GraphNode[],
  edges: GraphEdge[],
  mode: GraphLayoutMode,
): Promise<Record<string, { x: number; y: number }>> {
  const positions: Record<string, { x: number; y: number }> = {};
  if (nodes.length === 0) return positions;

  if (mode === "timeline") {
    const byColumn = new Map<string, GraphNode[]>();
    for (const n of nodes) {
      const colKey =
        n.kind === "topic"
          ? "__topics__"
          : n.kind === "artifact" || n.kind === "author"
            ? "__entities__"
            : n.year ?? m.disc_wf_unknown_year();
      const list = byColumn.get(colKey) ?? [];
      list.push(n);
      byColumn.set(colKey, list);
    }
    const columns = [...byColumn.keys()].sort((a, b) => {
      if (a === "__topics__") return -1;
      if (b === "__topics__") return 1;
      if (a === "__entities__") return 1;
      if (b === "__entities__") return -1;
      if (a === m.disc_wf_unknown_year()) return 1;
      if (b === m.disc_wf_unknown_year()) return -1;
      return a.localeCompare(b);
    });
    columns.forEach((colKey, colIdx) => {
      const col = (byColumn.get(colKey) ?? []).sort(
        (a, b) => (b.citations ?? 0) - (a.citations ?? 0) || (b.count ?? 0) - (a.count ?? 0),
      );
      col.forEach((node, rowIdx) => {
        positions[node.key] = { x: colIdx * 285, y: rowIdx * 124 };
      });
    });
    return positions;
  }

  try {
    const { default: ELK } = await import("elkjs/lib/elk.bundled.js");
    const elk = new ELK();
    const visibleKeys = new Set(nodes.map((n) => n.key));
    const elkGraph = {
      id: "paper-kg",
      layoutOptions: {
        "org.eclipse.elk.algorithm": "org.eclipse.elk.layered",
        "org.eclipse.elk.direction": "RIGHT",
        "org.eclipse.elk.spacing.nodeNode": "28",
        "org.eclipse.elk.layered.spacing.nodeNodeBetweenLayers": "76",
      },
      children: nodes.map((n) => ({ id: n.key, ...nodeDimensions(n.kind) })),
      edges: edges
        .filter((e) => e.source !== e.target && visibleKeys.has(e.source) && visibleKeys.has(e.target))
        .map((e) => ({ id: e.id, sources: [e.source], targets: [e.target] })),
    };
    const laidOut = await elk.layout(elkGraph);
    for (const child of laidOut.children ?? []) {
      positions[child.id] = { x: child.x ?? 0, y: child.y ?? 0 };
    }
    return positions;
  } catch {
    nodes.forEach((n, idx) => {
      positions[n.key] = { x: (idx % 4) * 270, y: Math.floor(idx / 4) * 120 };
    });
    return positions;
  }
}

function edgeAppearance(kind: GraphEdge["kind"]) {
  switch (kind) {
    case "cites":
      return { stroke: "var(--primary)", width: 2, arrow: true, dash: undefined };
    case "co_cited":
      return { stroke: "var(--accent-blue)", width: 1.5, arrow: false, dash: undefined };
    case "improves":
    case "extends":
      return { stroke: "var(--accent-green)", width: 2, arrow: true, dash: undefined };
    case "compares":
    case "contrasts":
      return { stroke: "var(--accent-purple)", width: 1.8, arrow: false, dash: "5 4" };
    case "implements":
    case "evaluates_on":
      return { stroke: "var(--accent-amber)", width: 1.5, arrow: true, dash: undefined };
    case "authored":
    case "shared_author":
      return { stroke: "var(--accent-amber)", width: 1.3, arrow: false, dash: "4 4" };
    default:
      return { stroke: "var(--border-strong)", width: 1.2, arrow: false, dash: undefined };
  }
}

function snowballHitToNode(hit: LiteratureHit, fallbackClusterLabel: string): GraphNode {
  const key = hit.openalexId
    ? `oa:${hit.openalexId.split("/").pop() ?? hit.openalexId}`
    : `${hit.source}:${hit.id}`;
  return {
    key,
    source: hit.source,
    id: hit.id,
    title: hit.title,
    year: hit.publicationDate ? hit.publicationDate.slice(0, 4) : undefined,
    citations: hit.citations,
    votes: hit.votes,
    clusterId: "other",
    clusterLabel: fallbackClusterLabel,
    kind: "anchor",
    hasCode: Boolean(hit.githubRepo),
    hasOa: Boolean(hit.oaUrl),
    authors: hit.authors,
    venue: hit.venue,
    oaUrl: hit.oaUrl,
    githubRepo: hit.githubRepo,
    tldr: hit.tldr,
    abstractText: hit.abstract,
  };
}

export function PaperGraphView({
  graph,
  query = "",
  papers = [],
  focusPaperIndex = null,
  compact = false,
  selectedKeys,
  graphExtras,
  summary = null,
  briefText = "",
  batchTldrMap = {},
  scope = "all",
  selectedModel = null,
  onGraphExtrasChange,
  onSelectPaperIndex,
  onDeepRead,
  onSaveToProject,
  onToggleSelect,
  activeClusterId = null,
  onSelectCluster,
  paperIndices,
}: {
  graph: PaperGraph;
  paperIndices?: ReadonlySet<number>;
  query?: string;
  papers?: LiteratureHit[];
  focusPaperIndex?: number | null;
  compact?: boolean;
  selectedKeys?: Set<string>;
  graphExtras?: DiscoverGraphExtrasSnapshot;
  summary?: DeterministicBrief | null;
  briefText?: string;
  batchTldrMap?: Record<string, string>;
  scope?: DiscoveryScope;
  selectedModel?: string | null;
  onGraphExtrasChange?: (
    updater:
      | DiscoverGraphExtrasSnapshot
      | ((prev: DiscoverGraphExtrasSnapshot) => DiscoverGraphExtrasSnapshot),
  ) => void;
  onSelectPaperIndex?: (index: number) => void;
  onDeepRead?: (paper: LiteratureHit) => void;
  onSaveToProject?: (paper: LiteratureHit) => void;
  onToggleSelect?: (paper: LiteratureHit) => void;
  activeClusterId?: string | null;
  onSelectCluster?: (clusterId: string | null) => void;
}) {
  const [layoutMode, setLayoutMode] = useState<GraphLayoutMode>("cluster");
  const [fullscreen, setFullscreen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const flowInstanceRef = useRef<ReactFlowInstance<GraphFlowNode, Edge> | null>(null);
  const [visibleLayers, setVisibleLayers] = useState<Record<EntityKind, boolean>>({
    topic: true,
    paper: true,
    anchor: true,
    artifact: true,
    author: false,
  });

  const [internalExtras, setInternalExtras] =
    useState<DiscoverGraphExtrasSnapshot>(EMPTY_GRAPH_EXTRAS);
  const effectiveExtras = graphExtras ?? internalExtras;
  const extraNodes = effectiveExtras.extraNodes;
  const extraEdges = effectiveExtras.extraEdges;
  const expandedKeys = effectiveExtras.expandedKeys;
  const [expandingKey, setExpandingKey] = useState<string | null>(null);
  const [enrichLoading, setEnrichLoading] = useState(false);
  const [aiStatus, setAiStatus] = useState<{ text: string; needsSetup?: boolean } | null>(null);
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});

  const updateExtras = useCallback(
    (
      updater:
        | DiscoverGraphExtrasSnapshot
        | ((prev: DiscoverGraphExtrasSnapshot) => DiscoverGraphExtrasSnapshot),
    ) => {
      if (onGraphExtrasChange) {
        onGraphExtrasChange(updater);
      } else {
        setInternalExtras(updater);
      }
    },
    [onGraphExtrasChange],
  );

  useEffect(() => {
    if (!onGraphExtrasChange) {
      setInternalExtras(EMPTY_GRAPH_EXTRAS);
    }
    setExpandingKey(null);
    setAiStatus(null);
    setSelectedKey(null);
  }, [graph, onGraphExtrasChange]);

  useEffect(() => {
    if (focusPaperIndex === null || focusPaperIndex === undefined) return;
    const target = graph.nodes.find((n) => n.paperIndex === focusPaperIndex);
    if (!target) return;
    setSelectedKey(target.key);
    setVisibleLayers((prev) => ({ ...prev, paper: true }));
    if (flowInstanceRef.current && positions[target.key]) {
      const neighborIds = new Set<string>([target.key]);
      for (const e of graph.edges) {
        if (e.source === target.key) neighborIds.add(e.target);
        if (e.target === target.key) neighborIds.add(e.source);
      }
      const focusNodes = [...neighborIds]
        .filter((id) => positions[id])
        .slice(0, 8)
        .map((id) => ({ id }));
      if (focusNodes.length > 0) {
        window.setTimeout(() => {
          void flowInstanceRef.current?.fitView({
            nodes: focusNodes,
            padding: 0.35,
            duration: 280,
          });
        }, 40);
      }
    }
  }, [focusPaperIndex, graph, positions]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [fullscreen]);

  const allNodes = useMemo(() => {
    const map = new Map<string, GraphNode>();
    for (const n of graph.nodes) map.set(n.key, n);
    for (const n of extraNodes) {
      if (!map.has(n.key)) map.set(n.key, n);
    }
    return [...map.values()];
  }, [graph.nodes, extraNodes]);

  const mergedEdges = useMemo(() => {
    const map = new Map<string, GraphEdge>();
    for (const e of graph.edges) map.set(e.id, e);
    for (const e of extraEdges) {
      if (!map.has(e.id)) map.set(e.id, e);
    }
    return [...map.values()];
  }, [graph.edges, extraEdges]);

  const mergedNodes = useMemo(() => scopedGraphNodes(allNodes, mergedEdges, paperIndices), [allNodes, mergedEdges, paperIndices]);

  const kindCounts = useMemo(() => {
    const counts: Record<EntityKind, number> = {
      topic: 0,
      paper: 0,
      anchor: 0,
      artifact: 0,
      author: 0,
    };
    for (const n of mergedNodes) {
      counts[n.kind] += 1;
    }
    return counts;
  }, [mergedNodes]);

  const visibleNodes = useMemo(
    () => mergedNodes.filter((n) => visibleLayers[n.kind]),
    [mergedNodes, visibleLayers],
  );

  const visibleEdges = useMemo(() => {
    const keys = new Set(visibleNodes.map((n) => n.key));
    return mergedEdges.filter((e) => keys.has(e.source) && keys.has(e.target));
  }, [mergedEdges, visibleNodes]);

  useEffect(() => {
    let cancelled = false;
    computePositions(visibleNodes, visibleEdges, layoutMode).then((pos) => {
      if (!cancelled) setPositions(pos);
    });
    return () => {
      cancelled = true;
    };
  }, [visibleNodes, visibleEdges, layoutMode]);

  const neighborKeys = useMemo(() => {
    const set = new Set<string>();
    if (!selectedKey) return set;
    set.add(selectedKey);
    for (const e of visibleEdges) {
      if (e.source === selectedKey) set.add(e.target);
      if (e.target === selectedKey) set.add(e.source);
    }
    return set;
  }, [visibleEdges, selectedKey]);

  const clusterIds = useMemo(
    () => graph.clusters.map((c) => c.id).filter((id) => id !== "other"),
    [graph.clusters],
  );

  const expandedSet = useMemo(() => new Set(expandedKeys), [expandedKeys]);

  const flowNodes: GraphFlowNode[] = useMemo(
    () =>
      visibleNodes.map((item) => ({
        id: item.key,
        type: item.kind,
        position: positions[item.key] ?? { x: 0, y: 0 },
        selected: selectedKey === item.key,
        data: {
          item,
          highlighted: selectedKey !== null && neighborKeys.has(item.key),
          dimmed: selectedKey !== null && !neighborKeys.has(item.key),
          expanded: expandedSet.has(item.key),
          expanding: expandingKey === item.key,
        },
      })),
    [visibleNodes, positions, selectedKey, neighborKeys, expandedSet, expandingKey],
  );

  const flowEdges: Edge[] = useMemo(
    () =>
      visibleEdges.map((e) => {
        const isConnected =
          selectedKey === null || e.source === selectedKey || e.target === selectedKey;
        const style = edgeAppearance(e.kind);
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          label: e.label,
          animated:
            (e.kind === "cites" || e.kind === "improves" || e.kind === "extends") &&
            isConnected &&
            selectedKey !== null,
          markerEnd: style.arrow
            ? { type: MarkerType.ArrowClosed, color: style.stroke }
            : undefined,
          style: {
            stroke: style.stroke,
            strokeWidth: style.width,
            strokeDasharray: style.dash,
            opacity: isConnected ? 0.9 : 0.16,
          },
          labelStyle: { fontSize: 10, fill: "var(--subtext)" },
        };
      }),
    [visibleEdges, selectedKey],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<GraphFlowNode>(flowNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(flowEdges);

  useEffect(() => {
    setNodes(flowNodes);
  }, [flowNodes, setNodes]);

  useEffect(() => {
    setEdges(flowEdges);
  }, [flowEdges, setEdges]);

  const selectedNode = useMemo(
    () => mergedNodes.find((n) => n.key === selectedKey) ?? null,
    [mergedNodes, selectedKey],
  );

  const selectedBackingPaper = useMemo<LiteratureHit | null>(() => {
    if (!selectedNode) return null;
    if (selectedNode.paperIndex !== undefined && papers[selectedNode.paperIndex]) {
      return papers[selectedNode.paperIndex];
    }
    if (selectedNode.kind === "paper" || selectedNode.kind === "anchor") {
      return {
        source: selectedNode.source,
        id: selectedNode.id,
        title: selectedNode.title,
        abstract: selectedNode.abstractText || "",
        publicationDate: selectedNode.year ?? null,
        citations: selectedNode.citations,
        votes: selectedNode.votes,
        authors: selectedNode.authors,
        venue: selectedNode.venue,
        oaUrl: selectedNode.oaUrl,
        githubRepo: selectedNode.githubRepo,
        tldr: selectedNode.tldr,
      };
    }
    return null;
  }, [selectedNode, papers]);

  const relatedPaperNodes = useMemo(() => {
    if (!selectedNode) return [];
    const linkedKeys = new Set<string>();
    for (const e of mergedEdges) {
      if (e.source === selectedNode.key) linkedKeys.add(e.target);
      if (e.target === selectedNode.key) linkedKeys.add(e.source);
    }
    return mergedNodes.filter((n) => linkedKeys.has(n.key) && n.key !== selectedNode.key);
  }, [mergedEdges, mergedNodes, selectedNode]);

  const handleExpandNode = useCallback(
    async (item: GraphNode) => {
      if (item.kind !== "paper" && item.kind !== "anchor") return;
      if (expandingKey === item.key || expandedSet.has(item.key)) return;
      setExpandingKey(item.key);
      try {
        const hit = item.paperIndex !== undefined ? papers[item.paperIndex] : undefined;
        const res = await fetchPaperSnowball({
          id: hit?.openalexId || (item.source === "openalex" ? item.id : undefined),
          doi: hit?.doi,
          arxivId: hit?.arxivId,
          title: item.title,
          limit: 6,
        });

        const newNodes: GraphNode[] = [];
        const newEdges: GraphEdge[] = [];
        const existingTitleMap = new Map(
          mergedNodes.map((n) => [n.title.toLowerCase().trim(), n.key]),
        );

        for (const cit of res.citations.slice(0, 5)) {
          const existingKey = existingTitleMap.get(cit.title.toLowerCase().trim());
          const node = snowballHitToNode(cit, m.graph_citing_cluster());
          const targetKey = existingKey ?? node.key;
          if (!existingKey) newNodes.push(node);
          newEdges.push({
            id: `sb-cit:${targetKey}->${item.key}`,
            source: targetKey,
            target: item.key,
            kind: "cites",
            weight: 1,
            label: m.graph_edge_cites(),
          });
        }
        for (const ref of res.references.slice(0, 5)) {
          const existingKey = existingTitleMap.get(ref.title.toLowerCase().trim());
          const node = snowballHitToNode(ref, m.graph_ref_cluster());
          const targetKey = existingKey ?? node.key;
          if (!existingKey) newNodes.push(node);
          newEdges.push({
            id: `sb-ref:${item.key}->${targetKey}`,
            source: item.key,
            target: targetKey,
            kind: "cites",
            weight: 1,
            label: m.graph_edge_ref(),
          });
        }

        if (newNodes.length > 0 || newEdges.length > 0) {
          updateExtras((prev) => ({
            extraNodes: [...prev.extraNodes, ...newNodes],
            extraEdges: [...prev.extraEdges, ...newEdges],
            expandedKeys: prev.expandedKeys.includes(item.key)
              ? prev.expandedKeys
              : [...prev.expandedKeys, item.key],
          }));
          setVisibleLayers((prev) => ({ ...prev, anchor: true }));
          setAiStatus({
            text: m.graph_expanded_msg({ title: `${item.title.slice(0, 24)}${item.title.length > 24 ? "…" : ""}`, citing: res.citations.length, refs: res.references.length }),
          });
        } else {
          updateExtras((prev) =>
            prev.expandedKeys.includes(item.key)
              ? prev
              : { ...prev, expandedKeys: [...prev.expandedKeys, item.key] },
          );
          setAiStatus({ text: m.graph_no_more_cites() });
        }
      } catch (err: unknown) {
        setAiStatus({
          text: err instanceof Error ? m.graph_expand_failed({ error: err.message }) : m.graph_expand_failed_short(),
        });
      } finally {
        setExpandingKey(null);
      }
    },
    [expandingKey, expandedSet, papers, mergedNodes, updateExtras],
  );

  const handleAiEnrich = useCallback(async () => {
    if (enrichLoading || papers.length === 0) return;
    setEnrichLoading(true);
    setAiStatus(null);
    try {
      const res = await enrichPaperGraph(query, papers, undefined, selectedModel ?? undefined);
      if (!res.configured) {
        setAiStatus({
          text: res.message || m.graph_no_model(),
          needsSetup: true,
        });
        return;
      }
      if (res.nodes.length > 0 || res.edges.length > 0) {
        updateExtras((prev) => ({
          ...prev,
          extraNodes: [...prev.extraNodes, ...res.nodes],
          extraEdges: [...prev.extraEdges, ...res.edges],
        }));
        setVisibleLayers((prev) => ({ ...prev, artifact: true, topic: true }));
      }
      setAiStatus({
        text: m.graph_enriched_msg({ model: res.model || "AI", nodes: res.nodes.length, edges: res.edges.length }),
      });
    } catch (err: unknown) {
      setAiStatus({
        text: err instanceof Error ? err.message : m.graph_enrich_failed(),
      });
    } finally {
      setEnrichLoading(false);
    }
  }, [enrichLoading, papers, query, selectedModel, updateExtras]);

  useEffect(() => {
    if (!exportOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (
        exportMenuRef.current
        && ev.target instanceof globalThis.Node
        && !exportMenuRef.current.contains(ev.target)
      ) {
        setExportOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setExportOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [exportOpen]);

  const toggleLayer = (kind: EntityKind) => {
    setVisibleLayers((prev) => ({ ...prev, [kind]: !prev[kind] }));
  };

  const handleGraphExport = async (
    format: "html" | "svg" | "png" | "mermaid" | "bundle",
  ) => {
    if (exportBusy) return;
    setExportOpen(false);
    const baseName = sanitizeExportFilename(query || "knowledge-graph", "knowledge-graph");
    const palette = resolveExportPalette();
    try {
      setExportBusy(true);
      if (format === "html") {
        const html = buildInteractiveDiscoverHtml({
          query,
          scope,
          papers,
          graph: { ...graph, nodes: mergedNodes, edges: mergedEdges },
          positions,
          summary,
          briefText,
          batchTldrMap,
          palette,
        });
        downloadTextFile(html, `${baseName}-interactive.html`, "text/html;charset=utf-8");
      } else if (format === "svg") {
        const svg = buildGraphSvg({
          nodes: visibleNodes,
          edges: visibleEdges,
          positions,
          query,
          palette,
        });
        downloadTextFile(svg, `${baseName}-graph.svg`, "image/svg+xml;charset=utf-8");
      } else if (format === "png") {
        const svg = buildGraphSvg({
          nodes: visibleNodes,
          edges: visibleEdges,
          positions,
          query,
          palette,
        });
        const blob = await renderSvgToPngBlob(svg, palette.background, 2);
        downloadBlobFile(blob, `${baseName}-graph.png`);
      } else if (format === "mermaid") {
        const mmd = buildGraphMermaid({
          nodes: visibleNodes,
          edges: visibleEdges,
          query,
        });
        downloadTextFile(mmd, `${baseName}-graph.mmd`, "text/plain;charset=utf-8");
      } else {
        const md = buildResearchBundleMarkdown({
          query,
          scope,
          papers,
          graph: { ...graph, nodes: mergedNodes, edges: mergedEdges },
          summary,
          briefText,
          batchTldrMap,
        });
        downloadTextFile(md, `${baseName}-bundle.md`, "text/markdown;charset=utf-8");
      }
    } catch (err: unknown) {
      setAiStatus({
        text: err instanceof Error ? m.graph_export_failed({ error: err.message }) : m.graph_export_failed_short(),
      });
    } finally {
      setExportBusy(false);
    }
  };

  return (
    <div
      className={
        fullscreen
          ? "fixed inset-4 z-50 flex flex-col rounded-2xl border border-border bg-background shadow-panel-max"
          : "rounded-xl border border-border-variant bg-background shadow-hairline"
      }
    >
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border-variant px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 font-medium text-text">
            <Network size={14} className="text-primary" />
            {m.graph_header_stats({ nodes: visibleNodes.length, edges: visibleEdges.length })}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {LAYER_OPTIONS.map(({ kind, label }) => {
              const active = visibleLayers[kind];
              const count = kindCounts[kind];
              return (
                <button
                  key={kind}
                  type="button"
                  onClick={() => toggleLayer(kind)}
                  className={`rounded-full border px-2 py-0.5 text-xs transition-colors ${
                    active
                      ? "border-primary bg-primary-subtle font-medium text-primary"
                      : "border-border-variant bg-surface text-muted"
                  }`}
                >
                  {label} ({count})
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {papers.length > 0 && (
            <button
              type="button"
              disabled={enrichLoading}
              onClick={handleAiEnrich}
              className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary-subtle px-2.5 py-1 font-medium text-primary disabled:opacity-50"
            >
              <Sparkles size={12} />
              {enrichLoading ? m.graph_ai_enriching() : m.graph_ai_enrich()}
            </button>
          )}
          <button
            type="button"
            onClick={() => setLayoutMode("cluster")}
            className={`rounded-md border px-2.5 py-1 ${
              layoutMode === "cluster"
                ? "border-primary bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-surface text-subtext"
            }`}
          >
            {m.graph_view_constellation()}
          </button>
          <button
            type="button"
            onClick={() => setLayoutMode("timeline")}
            className={`rounded-md border px-2.5 py-1 ${
              layoutMode === "timeline"
                ? "border-primary bg-primary-subtle font-medium text-primary"
                : "border-border-variant bg-surface text-subtext"
            }`}
          >
            {m.graph_view_timeline()}
          </button>
          <div ref={exportMenuRef} className="relative inline-flex items-center">
            <button
              type="button"
              disabled={exportBusy || visibleNodes.length === 0}
              aria-expanded={exportOpen}
              onClick={() => setExportOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2.5 py-1 text-subtext hover:border-primary hover:text-primary disabled:opacity-50"
              title={m.graph_export_tip()}
            >
              <Download size={12} />
              <span>{exportBusy ? m.graph_exporting() : m.graph_export_btn()}</span>
              <ChevronDown size={11} className={exportOpen ? "rotate-180" : ""} />
            </button>
            {exportOpen && (
              <div
                role="menu"
                aria-label={m.graph_export_aria()}
                className="absolute top-full right-0 z-30 mt-1.5 flex w-60 flex-col gap-0.5 rounded-xl border border-border bg-background p-1.5 text-xs shadow-elevated"
              >
                <button
                  type="button"
                  onClick={() => void handleGraphExport("html")}
                  className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface"
                >
                  <span className="font-medium text-text">{m.graph_export_html_t()}</span>
                  <span className="text-muted">{m.graph_export_html_d()}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleGraphExport("svg")}
                  className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface"
                >
                  <span className="font-medium text-text">{m.graph_export_svg_t()}</span>
                  <span className="text-muted">{m.graph_export_svg_d()}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleGraphExport("png")}
                  className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface"
                >
                  <span className="font-medium text-text">{m.graph_export_png_t()}</span>
                  <span className="text-muted">{m.graph_export_png_d()}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleGraphExport("mermaid")}
                  className="flex flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-surface"
                >
                  <span className="font-medium text-text">{m.graph_export_mmd_t()}</span>
                  <span className="text-muted">{m.graph_export_mmd_d()}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleGraphExport("bundle")}
                  className="flex flex-col rounded-lg border-t border-border-variant px-2.5 pt-2 pb-1.5 text-left hover:bg-surface"
                >
                  <span className="font-medium text-primary">{m.graph_export_pack_t()}</span>
                  <span className="text-muted">{m.graph_export_pack_d()}</span>
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2 py-1 text-subtext hover:text-text"
            title={fullscreen ? m.graph_fs_exit_tip() : m.graph_fs_enter_tip()}
          >
            {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            <span>{fullscreen ? m.disc_exit_fullscreen() : m.disc_fullscreen()}</span>
          </button>
        </div>
      </div>

      {/* Edge Legend & Status Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-variant bg-surface px-4 py-1.5 text-xs text-subtext">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 rounded-full bg-primary" /> {m.graph_leg_cites()}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 rounded-full bg-accent-blue" /> {m.graph_leg_cocited()}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 rounded-full bg-accent-green" /> {m.graph_leg_improves()}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 rounded-full bg-accent-purple" /> {m.graph_leg_compares()}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-3 rounded-full bg-accent-amber" /> {m.graph_leg_artifacts()}
          </span>
          <span className="text-muted">{m.graph_leg_tip()}</span>
        </div>

        {aiStatus && (
          <div className="flex items-center gap-2 text-xs text-text">
            <span>{aiStatus.text}</span>
            {aiStatus.needsSetup && (
              <Link
                to="/admin/opencode"
                className="font-medium text-primary no-underline hover:underline"
              >
                {m.graph_configure_model()}
              </Link>
            )}
          </div>
        )}
      </div>

      {/* Canvas */}
      <div className={fullscreen ? "relative min-h-0 flex-1 w-full" : compact ? "relative h-112 w-full" : "relative h-140 w-full"}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onInit={(instance) => {
            flowInstanceRef.current = instance;
          }}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          nodeTypes={nodeTypes}
          fitView
          fitViewOptions={{ padding: 0.14, minZoom: 0.2, maxZoom: 1.2 }}
          minZoom={0.2}
          maxZoom={1.6}
          onNodeClick={(_, node) => setSelectedKey(node.id)}
          onNodeDoubleClick={(_, node) => {
            const target = mergedNodes.find((n) => n.key === node.id);
            if (target) void handleExpandNode(target);
          }}
          onPaneClick={() => setSelectedKey(null)}
          proOptions={{ hideAttribution: true }}
        >
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>

        {selectedNode && (
          <aside className="absolute right-3 top-3 z-10 max-h-[calc(100%-1.5rem)] w-80 max-w-full overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-elevated">
            <div className="mb-2 flex items-start justify-between gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs ${clusterToneClass(
                  selectedNode.clusterId,
                  clusterIds,
                  selectedNode.kind,
                )}`}
              >
                {(selectedNode.kind === "paper" || selectedNode.kind === "anchor") && (
                  <LitSourceLogo source={selectedNode.source} size={12} decorative />
                )}
                {selectedNode.kind === "topic"
                  ? selectedNode.key === "query:root"
                    ? m.graph_kind_root_detail()
                    : m.graph_kind_sub_detail()
                  : selectedNode.kind === "anchor"
                    ? m.disc_node_anchor()
                    : selectedNode.kind === "artifact"
                      ? selectedNode.artifactType === "benchmark"
                        ? m.disc_node_benchmark()
                        : selectedNode.artifactType === "method"
                          ? m.disc_node_method()
                          : m.disc_node_repo()
                      : selectedNode.kind === "author"
                        ? m.graph_kind_author_detail()
                        : LIT_SOURCE_NAME[selectedNode.source]}
              </span>
              <button
                type="button"
                aria-label={m.graph_drawer_close_aria()}
                onClick={() => setSelectedKey(null)}
                className="rounded p-0.5 text-muted hover:bg-surface hover:text-text"
              >
                <X size={14} />
              </button>
            </div>

            <h4 className="m-0 text-sm font-semibold leading-snug text-text">
              <MathText text={selectedNode.title} />
            </h4>

            {selectedNode.authors && selectedNode.authors.length > 0 && (
              <p className="mt-1.5 mb-0 text-xs text-subtext">
                {selectedNode.authors.join(", ")}
              </p>
            )}

            {selectedNode.kind === "topic" &&
              selectedNode.key !== "query:root" &&
              selectedNode.clusterId !== "other" &&
              onSelectCluster && (
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border-variant pt-3 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      onSelectCluster(
                        activeClusterId === selectedNode.clusterId ? null : selectedNode.clusterId,
                      )
                    }
                    className="rounded-md border border-primary bg-primary-subtle px-2.5 py-1 font-medium text-primary hover:border-primary"
                  >
                    {activeClusterId === selectedNode.clusterId
                      ? "取消方向筛选"
                      : "只看这个方向"}
                  </button>
                </div>
              )}

            <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted">
              {selectedNode.year && (
                <span className="inline-flex items-center gap-1">
                  <Calendar size={12} />
                  {selectedNode.year}
                </span>
              )}
              {selectedNode.citations !== undefined && (
                <span className="inline-flex items-center gap-1">
                  <Quote size={12} />
                  {m.disc_count_citations({ count: selectedNode.citations })}
                </span>
              )}
              {selectedNode.count !== undefined && (
                <span>{m.graph_drawer_linked_papers({ count: selectedNode.count })}</span>
              )}
              {selectedNode.venue && <span>{selectedNode.venue}</span>}
            </div>

            {(selectedNode.tldr || selectedNode.abstractText) && (
              <p className="mt-2.5 mb-0 line-clamp-5 text-xs leading-relaxed text-subtext">
                <MathText text={selectedNode.tldr || selectedNode.abstractText || ""} />
              </p>
            )}

            {(selectedNode.kind === "paper" || selectedNode.kind === "anchor") && (
              <div className="mt-3 flex flex-col gap-2 border-t border-border-variant pt-2.5 text-xs">
                {selectedBackingPaper && (onDeepRead || onSaveToProject || onToggleSelect) && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onDeepRead && (
                      <button
                        type="button"
                        onClick={() => onDeepRead(selectedBackingPaper)}
                        className="inline-flex items-center gap-1 rounded-md border border-primary bg-primary-subtle px-2 py-1 font-medium text-primary hover:opacity-90"
                      >
                        <BookOpen size={11} />
                        {m.graph_drawer_deep_read()}
                      </button>
                    )}
                    {onSaveToProject && (
                      <button
                        type="button"
                        onClick={() => onSaveToProject(selectedBackingPaper)}
                        className="inline-flex items-center gap-1 rounded-md border border-border-variant bg-surface px-2 py-1 text-text hover:border-primary"
                      >
                        <BookmarkPlus size={11} />
                        {m.graph_drawer_save()}
                      </button>
                    )}
                    {onToggleSelect && (
                      <button
                        type="button"
                        onClick={() => onToggleSelect(selectedBackingPaper)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 ${
                          selectedKeys?.has(paperSelectionKey(selectedBackingPaper))
                            ? "border-primary bg-primary-subtle font-medium text-primary"
                            : "border-border-variant bg-surface text-subtext hover:border-primary"
                        }`}
                      >
                        {selectedKeys?.has(paperSelectionKey(selectedBackingPaper)) ? <Check size={11} /> : <Plus size={11} />}
                        {selectedKeys?.has(paperSelectionKey(selectedBackingPaper)) ? m.graph_drawer_added_compare() : m.graph_drawer_add_compare()}
                      </button>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={paperUrl(selectedNode.source, selectedNode.id)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                  >
                    {m.disc_open_paper()}<ExternalLink size={11} />
                  </a>
                  {selectedNode.oaUrl && (
                    <a
                      href={selectedNode.oaUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                    >
                      <BookOpen size={11} />{m.disc_open_access()}
                    </a>
                  )}
                  {selectedNode.githubRepo && (
                    <a
                      href={selectedNode.githubRepo}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                    >
                      <Code2 size={11} />{m.disc_html_code_short()}
                    </a>
                  )}
                  <button
                    type="button"
                    disabled={
                      expandingKey === selectedNode.key || expandedSet.has(selectedNode.key)
                    }
                    onClick={() => void handleExpandNode(selectedNode)}
                    className="inline-flex items-center gap-1 rounded border border-border-variant bg-surface px-2 py-0.5 text-text disabled:opacity-50"
                  >
                    <GitBranch size={11} />
                    {expandingKey === selectedNode.key
                      ? m.graph_expanding_short()
                      : expandedSet.has(selectedNode.key)
                        ? "{m.graph_expanded()}"
                        : m.graph_expand()}
                  </button>
                  {selectedNode.paperIndex !== undefined && onSelectPaperIndex && (
                    <button
                      type="button"
                      onClick={() => onSelectPaperIndex(selectedNode.paperIndex!)}
                      className="ml-auto rounded bg-primary-subtle px-2 py-0.5 font-medium text-primary"
                    >
                      {m.graph_drawer_locate({ index: selectedNode.paperIndex + 1 })}
                    </button>
                  )}
                </div>
              </div>
            )}

            {selectedNode.url &&
              selectedNode.kind === "artifact" && (
                <div className="mt-3 border-t border-border-variant pt-2.5 text-xs">
                  <a
                    href={selectedNode.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-primary no-underline hover:underline"
                  >
                    {m.graph_drawer_visit_repo()}<ExternalLink size={11} />
                  </a>
                </div>
              )}

            {relatedPaperNodes.length > 0 && (
              <div className="mt-3 border-t border-border-variant pt-2.5">
                <div className="mb-1.5 text-xs font-medium text-muted">
                  {m.graph_drawer_related({ count: relatedPaperNodes.length })}
                </div>
                <div className="flex max-h-36 flex-col gap-1 overflow-y-auto">
                  {relatedPaperNodes.slice(0, 8).map((rel) => (
                    <button
                      key={rel.key}
                      type="button"
                      onClick={() => setSelectedKey(rel.key)}
                      className="rounded border border-border-variant bg-surface px-2 py-1 text-left text-xs text-text hover:border-primary"
                    >
                      <span className="line-clamp-1">
                        {rel.paperIndex !== undefined ? `[${rel.paperIndex + 1}] ` : ""}
                        {rel.title}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
