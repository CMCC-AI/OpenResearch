import type { DiscoverSessionSnapshot } from "./discoverHistoryStore";

export const discoverySource = "openalex";

// 旧的混合检索和自动补入共引论文的图谱需要按当前检索口径重新生成。
export function canReuseDiscovery(
  snapshot: DiscoverSessionSnapshot | null | undefined,
): boolean {
  return snapshot?.source === discoverySource
    && snapshot.papers.every((paper) => paper.source === discoverySource)
    && !snapshot.graphData?.graph.nodes.some((node) => node.kind === "anchor");
}
