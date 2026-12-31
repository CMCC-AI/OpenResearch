function resolvePortalLocale() {
  let saved = null;
  try {
    saved =
      typeof localStorage !== "undefined"
        ? localStorage.getItem("orx:locale")
        : null;
  } catch {}
  const candidates = saved
    ? [saved]
    : typeof navigator !== "undefined"
      ? navigator.languages || [navigator.language]
      : [];
  for (const tag of candidates) {
    if (!tag) continue;
    const cleaned = String(tag).trim().split(/[.@]/)[0].toLowerCase();
    if (
      cleaned === "zh" ||
      cleaned.startsWith("zh-") ||
      cleaned.startsWith("zh_")
    )
      return "zh-CN";
    if (
      cleaned === "en" ||
      cleaned.startsWith("en-") ||
      cleaned.startsWith("en_")
    )
      return "en";
  }
  return "en";
}

const portalLocale = resolvePortalLocale();
const t = (en, zh) => (portalLocale === "zh-CN" ? zh : en);

document.documentElement.lang = portalLocale;
document.title = t(
  "Entering Workspace · MobileSci",
  "正在进入工作台 · MobileSci",
);
const titleEl = document.querySelector("#enter-title");
const statusEl = document.querySelector("#status");
if (titleEl)
  titleEl.textContent = t(
    "Entering Research Workspace…",
    "正在进入科研工作台…",
  );
if (statusEl)
  statusEl.textContent = t(
    "Establishing a secure workspace session.",
    "正在建立安全的工作空间会话。",
  );

const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket");
history.replaceState(null, "", location.pathname);

if (!ticket) {
  if (statusEl)
    statusEl.textContent = t(
      "Invalid workspace link. Please return to the portal and try again.",
      "工作空间链接无效，请返回平台重新进入。",
    );
} else {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = "/_platform/enter";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "ticket";
  input.value = ticket;
  form.append(input);
  document.body.append(form);
  form.submit();
}
