export function isMermaidLanguage(className?: string): boolean {
  if (!className) return false;
  return /(?:^|\s)language-mermaid(?:\s|$)/i.test(className);
}

export function resolveMermaidTheme(isDark: boolean): "dark" | "default" {
  return isDark ? "dark" : "default";
}

export function buildMermaidInitConfig(isDark: boolean) {
  return {
    startOnLoad: false,
    securityLevel: "strict" as const,
    theme: resolveMermaidTheme(isDark),
    suppressErrorRendering: true,
  };
}
