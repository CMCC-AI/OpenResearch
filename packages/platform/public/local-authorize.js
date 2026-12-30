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
  "Authorize MobileSci Desktop Client",
  "授权 MobileSci 本地客户端",
);
const titleEl = document.querySelector("#authorize-title");
const summary = document.querySelector("#authorize-summary");
const errorBox = document.querySelector("#authorize-error");
const confirmButton = document.querySelector("#authorize-confirm");
const cancelLink = document.querySelector("#authorize-cancel");

if (titleEl)
  titleEl.textContent = t("Connect Local Desktop Client", "连接本地桌面客户端");
if (summary)
  summary.textContent = t(
    "Verifying sign-in status and local callback address…",
    "正在核验登录状态与本机回调地址…",
  );
if (confirmButton)
  confirmButton.textContent = t("Authorize & Connect", "确认授权并连接本机");
if (cancelLink) cancelLink.textContent = t("Cancel", "取消");

const params = new URLSearchParams(location.search);
const queryPayload = {
  redirectUri: params.get("redirect_uri") || "",
  state: params.get("state") || "",
  codeChallenge: params.get("code_challenge") || "",
  codeChallengeMethod: params.get("code_challenge_method") || "",
  deviceName: params.get("device_name") || "MobileSci Desktop",
};

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

async function init() {
  try {
    const res = await fetch(
      `/api/platform/local-client/authorize/context?${params.toString()}`,
      {
        credentials: "include",
        cache: "no-store",
        headers: {
          "X-Orx-Locale": portalLocale,
          "Accept-Language": portalLocale,
        },
      },
    );
    if (res.status === 401) {
      location.replace(
        `/_account/login?continue=${encodeURIComponent(`/api/platform/local-client/authorize?${params.toString()}`)}`,
      );
      return;
    }
    const data = await res.json();
    if (!res.ok) {
      throw new Error(
        data.error || t("Invalid authorization parameters.", "授权参数无效"),
      );
    }
    summary.textContent = t(
      `Authorize the local app (${data.targetOrigin}) to sign in as ${data.email} and use the cloud model gateway, monthly token quota, and literature service. Your local project folders stay safely on your computer.`,
      `您将授权本机应用（${data.targetOrigin}）登录账号 ${data.email}，并使用云端模型网关、Token 月额度与文献服务；本地项目文件夹仍安全保留在您的电脑硬盘。`,
    );
    confirmButton.disabled = false;
  } catch (err) {
    showError(
      err instanceof Error
        ? err.message
        : t("Failed to load authorization details.", "加载授权信息失败"),
    );
  }
}

confirmButton?.addEventListener("click", async () => {
  confirmButton.disabled = true;
  errorBox.hidden = true;
  try {
    const res = await fetch("/api/platform/local-client/authorize", {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "X-Orx-Locale": portalLocale,
        "Accept-Language": portalLocale,
      },
      body: JSON.stringify(queryPayload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || t("Authorization failed.", "授权失败"));
    }
    location.assign(data.redirectUrl);
  } catch (err) {
    confirmButton.disabled = false;
    showError(
      err instanceof Error
        ? err.message
        : t("Authorization failed. Please try again.", "授权失败，请重试"),
    );
  }
});

void init();
