const summary = document.querySelector("#authorize-summary");
const errorBox = document.querySelector("#authorize-error");
const confirmButton = document.querySelector("#authorize-confirm");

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
      { credentials: "include", cache: "no-store" },
    );
    if (res.status === 401) {
      location.replace(
        `/_account/login?continue=${encodeURIComponent(`/api/platform/local-client/authorize?${params.toString()}`)}`,
      );
      return;
    }
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || "授权参数无效");
    }
    summary.textContent = `您将授权本机应用（${data.targetOrigin}）登录账号 ${data.email}，并使用云端模型网关、Token 月额度与文献服务；本地项目文件夹仍安全保留在您的电脑硬盘。`;
    confirmButton.disabled = false;
  } catch (err) {
    showError(err instanceof Error ? err.message : "加载授权信息失败");
  }
}

confirmButton?.addEventListener("click", async () => {
  confirmButton.disabled = true;
  errorBox.hidden = true;
  try {
    const res = await fetch("/api/platform/local-client/authorize", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(queryPayload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || "授权失败");
    }
    location.assign(data.redirectUrl);
  } catch (err) {
    confirmButton.disabled = false;
    showError(err instanceof Error ? err.message : "授权失败，请重试");
  }
});

void init();
