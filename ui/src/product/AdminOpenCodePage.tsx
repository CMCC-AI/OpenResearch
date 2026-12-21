import { AdminQuotaModels, type QuotaModels } from "./AdminQuotaModels";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  getDiscoverLlmSettings,
  saveDiscoverLlmSettings,
  testDiscoverLlmSettings,
  type DiscoverLlmSettings,
  type DiscoverLlmTestResult,
} from "../api";
import { Button, Input } from "../components/ui";
import { useAuthSession } from "./AuthSession";
import { useCasesBase } from "./FeaturedCases";
import { caseRequest, caseWrite } from "./featuredCasesApi";
import { WebPortalNotice } from "./WebPortalNotice";

interface Provider {
  id: string;
  name: string;
  npm: string;
  baseUrl: string;
  hasApiKey: boolean;
  connected: boolean;
  models: string[];
}
interface Settings {
  enabled: boolean;
  backend?: string;
  providerId?: string;
  npm?: string;
  baseUrl?: string;
  modelId?: string;
  hasApiKey?: boolean;
  providers?: Provider[];
}
interface Verification {
  ok: boolean;
  providerId: string;
  modelId: string;
  checkedAt: string;
  durationMs: number;
  message: string;
}
interface Draft {
  providerId: string;
  npm: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
}

const interfaces = [
  ["@ai-sdk/openai-compatible", "OpenAI 兼容接口"],
  ["@ai-sdk/openai", "OpenAI"],
  ["@ai-sdk/anthropic", "Anthropic"],
  ["@ai-sdk/google", "Google Gemini"],
];

function ModelForm({ settings, base }: { settings: Settings; base: string }) {
  const [saved, setSaved] = useState(settings);
  const [draft, setDraft] = useState<Draft>({
    providerId: settings.providerId || "openresearch",
    npm: settings.npm || "@ai-sdk/openai-compatible",
    baseUrl: settings.baseUrl || "",
    modelId: settings.modelId || "",
    apiKey: "",
  });
  const [verification, setVerification] = useState<Verification | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const providers = saved.providers || [];
  const selected = providers.find((provider) => provider.id === draft.providerId);
  const hasApiKey = selected?.hasApiKey || (draft.providerId === saved.providerId && saved.hasApiKey);

  useEffect(() => {
    setVerification(null);
  }, [draft.providerId, draft.modelId, draft.npm, draft.baseUrl, draft.apiKey]);

  const savedSelection =
    !!selected &&
    selected.npm === draft.npm &&
    selected.baseUrl === draft.baseUrl &&
    !draft.apiKey &&
    selected.models.includes(draft.modelId);

  function chooseProvider(id: string) {
    const provider = providers.find((item) => item.id === id);
    setDraft({
      providerId: id || "openresearch",
      npm: provider?.npm || "@ai-sdk/openai-compatible",
      baseUrl: provider?.baseUrl || "",
      modelId: id === saved.providerId ? saved.modelId || "" : "",
      apiKey: "",
    });
    setError("");
    setMessage("");
    setVerification(null);
  }

  async function save() {
    setBusy(true);
    setError("");
    setMessage("");
    setVerification(null);
    try {
      const result = await caseWrite<Settings>(base, "admin/opencode", draft);
      setSaved(result);
      setDraft((value) => ({ ...value, apiKey: "" }));
      setMessage("模型配置已统一保存，所有科研空间自动生效。正在运行的对话保留当前配置；回到工作台重新检测以刷新模型列表。保存不代表模型调用已验证成功。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    setError("");
    setMessage("");
    setVerification(null);
    try {
      setVerification(
        await caseWrite<Verification>(base, "admin/opencode", {
          action: "verify",
          providerId: draft.providerId,
          modelId: draft.modelId,
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "验证失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setError("");
    setMessage("");
    setVerification(null);
    try {
      const result = await caseWrite<Settings>(base, "admin/opencode", {
        action: "disconnect",
        providerId: draft.providerId,
      });
      setSaved(result);
      setDraft((value) => ({
        ...value,
        apiKey: "",
        ...(draft.providerId === saved.providerId ? { modelId: "" } : {}),
      }));
      setMessage("供应商已断开，已清除共享密钥并禁用该供应商。新的对话自动生效；正在运行的对话仍保留原配置。重新填写密钥并保存可恢复连接。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "断开失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="flex max-w-3xl flex-col gap-5 rounded-xl border border-border bg-background p-6 shadow-xs"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset disabled={busy} className="flex flex-col gap-4 border-0 p-0">
        {providers.length > 0 && (
          <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
            选择供应商
            <select
              className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-text"
              value={selected ? selected.id : ""}
              onChange={(event) => chooseProvider(event.target.value)}
            >
              <option value="">自定义模型服务</option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                  {provider.connected ? "（已配置）" : ""}
                </option>
              ))}
            </select>
            <span className="text-xs font-normal text-subtext">
              供应商与模型目录由平台统一管理，已有配置无需重复输入密钥；已配置不代表调用已验证。
            </span>
          </label>
        )}

        <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
          <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
            接口类型
            <select
              className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-text"
              value={draft.npm}
              onChange={(event) => setDraft({ ...draft, npm: event.target.value })}
            >
              {interfaces.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
              {!interfaces.some(([id]) => id === draft.npm) && (
                <option value={draft.npm} disabled>
                  当前类型不支持网页编辑，请选择接口类型
                </option>
              )}
            </select>
          </label>

          <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
            供应商 ID
            <Input
              required
              maxLength={100}
              pattern="[a-zA-Z0-9_-]+"
              value={draft.providerId}
              onChange={(event) => setDraft({ ...draft, providerId: event.target.value, apiKey: "" })}
            />
            <span className="text-xs font-normal text-subtext">用于标识模型供应商，例如 openresearch。</span>
          </label>
        </div>

        <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
          服务地址（Base URL）
          <Input
            type="url"
            required={draft.npm === "@ai-sdk/openai-compatible"}
            maxLength={2048}
            placeholder={draft.npm === "@ai-sdk/openai-compatible" ? "https://api.example.com/v1" : "留空使用供应商默认地址"}
            value={draft.baseUrl}
            onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
          API Key
          <Input
            type="password"
            autoComplete="new-password"
            maxLength={8192}
            placeholder={hasApiKey || selected?.connected ? "已配置，留空保留原凭据" : "填写 API Key，无需认证的服务可留空"}
            value={draft.apiKey}
            onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
          />
          <span className="text-xs font-normal text-subtext">保存后不显示原始密钥，所有私人空间自动使用管理员配置。</span>
        </label>

        <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
          默认模型
          <Input
            required
            list="opencode-provider-models"
            maxLength={256}
            placeholder="选择或输入供应商提供的模型 ID"
            value={draft.modelId}
            onChange={(event) => setDraft({ ...draft, modelId: event.target.value })}
          />
          <datalist id="opencode-provider-models">
            {selected?.models.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
          <span className="text-xs font-normal text-subtext">用户可在工作台选择其他可用模型，无需各自配置密钥。</span>
        </label>
      </fieldset>

      {error && (
        <p role="alert" className="m-0 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-sm text-accent-red">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="m-0 rounded-lg border border-accent-green/40 bg-accent-green-subtle/60 px-3 py-2 text-sm text-text">
          {message}
        </p>
      )}
      {verification && (
        <p
          role={verification.ok ? "status" : "alert"}
          className={`m-0 rounded-lg border px-3 py-2 text-sm ${
            verification.ok
              ? "border-accent-green/40 bg-accent-green-subtle/60 text-text"
              : "border-danger-notice-border bg-accent-red-subtle text-accent-red"
          }`}
        >
          {verification.message} · {verification.providerId}/{verification.modelId} ·{" "}
          {new Date(verification.checkedAt).toLocaleString()} · {(verification.durationMs / 1000).toFixed(1)} 秒
        </p>
      )}

      <p className="m-0 text-xs text-subtext">
        保存后再验证。验证通过服务器实际凭据发起最小请求，可能产生少量费用；结果仅代表该模型在验证时可用，最长等待 60 秒。
      </p>

      <div className="flex flex-wrap gap-2.5 border-t border-border-variant pt-4">
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? "正在处理…" : "保存模型接入"}
        </Button>
        {saved.backend === "opencode" && (
          <Button type="button" disabled={busy || !selected?.connected || !savedSelection} onClick={() => void verify()}>
            验证已保存模型
          </Button>
        )}
        {(selected?.connected || hasApiKey) && (
          <Button type="button" variant="danger" disabled={busy} onClick={() => void disconnect()}>
            断开此供应商
          </Button>
        )}
      </div>
    </form>
  );
}

const ORIGIN_LABELS: Record<string, string> = {
  dedicated: "专用配置",
  opencode: "自动复用平台模型 (OpenCode)",
  "local-models": "自动复用本地推理模型",
  env: "环境变量回退",
};

function DiscoverLlmCard() {
  const settingsQuery = useQuery({
    queryKey: ["discover-llm-settings"],
    queryFn: ({ signal }) => getDiscoverLlmSettings(signal),
    retry: false,
  });

  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [initialized, setInitialized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [testResult, setTestResult] = useState<DiscoverLlmTestResult | null>(null);
  const [overrideData, setOverrideData] = useState<DiscoverLlmSettings | null>(null);

  const data = overrideData ?? settingsQuery.data;

  useEffect(() => {
    if (data && !initialized) {
      setBaseUrl(data.dedicated.baseUrl || "");
      setModel(data.dedicated.model || "");
      setInitialized(true);
    }
  }, [data, initialized]);

  async function save(clearAll = false) {
    setBusy(true);
    setError("");
    setMessage("");
    setTestResult(null);
    try {
      const next = await saveDiscoverLlmSettings(
        clearAll
          ? { baseUrl: "", model: "", clearAll: true }
          : { baseUrl, model, apiKey: apiKey.trim() || undefined },
      );
      setOverrideData(next);
      setApiKey("");
      if (clearAll) {
        setBaseUrl("");
        setModel("");
        setMessage("已清除论文发现专用模型配置，将自动尝试复用平台已接入的模型。");
      } else {
        setMessage("论文发现专用模型已保存并立即生效，可用于研究简报、单篇中文速读与图谱语义增强。");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  async function testConnection() {
    setBusy(true);
    setError("");
    setMessage("");
    setTestResult(null);
    try {
      const res = await testDiscoverLlmSettings({
        baseUrl: baseUrl.trim() || undefined,
        model: model.trim() || undefined,
        apiKey: apiKey.trim() || undefined,
      });
      setTestResult(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "连通性测试失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="论文发现专用模型配置"
      className="flex max-w-3xl flex-col gap-4 rounded-xl border border-border bg-background p-6 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="m-0 text-lg font-semibold text-text">论文发现专用大模型</h2>
          <p className="mt-1 mb-0 text-xs text-subtext">
            为「论文发现」的研究简报、单篇中文速读与知识图谱语义关系抽取配置独立的 OpenAI 兼容模型（推荐速度快、成本低的模型）；留空时将自动复用平台已配置模型。
          </p>
        </div>
        {data && (
          <span
            className={`inline-flex shrink-0 items-center rounded-full border px-2.5 py-1 text-xs font-medium ${
              data.effective.configured
                ? "border-accent-green/40 bg-accent-green-subtle/60 text-text"
                : "border-border-variant bg-surface text-subtext"
            }`}
          >
            {data.effective.configured
              ? `当前生效：${ORIGIN_LABELS[data.effective.origin || ""] || data.effective.origin} · ${data.effective.model}`
              : "当前未检测到可用模型"}
          </span>
        )}
      </div>

      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save(false);
        }}
      >
        <fieldset disabled={busy} className="flex flex-col gap-4 border-0 p-0">
          <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
            <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
              接口地址（Base URL）
              <Input
                type="url"
                required
                maxLength={2048}
                placeholder="https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
              />
            </label>

            <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
              模型 ID（Model）
              <Input
                required
                maxLength={256}
                placeholder="例如 deepseek-chat / qwen-plus / gpt-4o-mini"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
            </label>
          </div>

          <label className="flex flex-col gap-1.5 text-sm font-medium text-text">
            API Key
            <Input
              type="password"
              autoComplete="new-password"
              maxLength={8192}
              placeholder={
                data?.dedicated.hasApiKey
                  ? `已配置（${data.dedicated.maskedApiKey}），留空保留原密钥`
                  : "填写 OpenAI 兼容 API Key；内网免密网关可留空"
              }
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </label>
        </fieldset>

        {error && (
          <p role="alert" className="m-0 rounded-lg border border-danger-notice-border bg-accent-red-subtle px-3 py-2 text-sm text-accent-red">
            {error}
          </p>
        )}
        {message && (
          <p role="status" className="m-0 rounded-lg border border-accent-green/40 bg-accent-green-subtle/60 px-3 py-2 text-sm text-text">
            {message}
          </p>
        )}
        {testResult && (
          <p
            role={testResult.ok ? "status" : "alert"}
            className={`m-0 rounded-lg border px-3 py-2 text-sm ${
              testResult.ok
                ? "border-accent-green/40 bg-accent-green-subtle/60 text-text"
                : "border-danger-notice-border bg-accent-red-subtle text-accent-red"
            }`}
          >
            {testResult.message} · {testResult.model} · {(testResult.durationMs / 1000).toFixed(1)} 秒
          </p>
        )}

        <div className="flex flex-wrap gap-2.5 border-t border-border-variant pt-4">
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "正在处理…" : "保存论文发现模型"}
          </Button>
          <Button type="button" disabled={busy} onClick={() => void testConnection()}>
            测试连通性
          </Button>
          {data?.dedicated.configured && (
            <Button type="button" variant="danger" disabled={busy} onClick={() => void save(true)}>
              清除专用配置
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}

export function AdminOpenCodePage() {
  const { accountUrl, sessionSource } = useAuthSession();
  const base = useCasesBase();
  const webAdminOnly = sessionSource === "gateway";
  const query = useQuery({
    queryKey: ["admin-opencode", base],
    queryFn: () => caseRequest<Settings | QuotaModels>(base, "admin/opencode"),
    enabled: !webAdminOnly && Boolean(base),
    retry: false,
  });

  return (
    <main className="min-h-0 flex-1 overflow-y-auto px-6 py-7 max-md:px-4">
      <div className="mx-auto flex max-w-290 flex-col gap-6">
        <header className="flex flex-col gap-1">
          <h1 className="m-0 text-2xl font-semibold tracking-tight text-text">大模型接入</h1>
          <p className="m-0 text-sm text-subtext">
            管理员统一配置平台网关模型与免费模型，所有私人科研空间自动同步；文件、对话与运行环境保持独立。
          </p>
        </header>

        {webAdminOnly ? (
          <WebPortalNotice
            accountUrl={accountUrl || base}
            targetPath="/admin/opencode"
            headingId="web-opencode-admin-title"
            description="当前桌面客户端通过本机令牌登录，出于安全边界暂不直接调用平台模型配置接口（该接口仅允许网页端同源会话访问）。请使用系统浏览器打开平台网页管理后台配置网关模型；下方的本机论文发现模型设置仍可直接使用。"
            openLabel="在浏览器中打开大模型接入"
          />
        ) : query.isPending ? (
          <p role="status" className="text-sm text-subtext">
            正在读取配置…
          </p>
        ) : query.isError ? (
          <p role="alert" className="m-0 rounded-xl border border-danger-notice-border bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
            {query.error.message}
          </p>
        ) : !query.data.enabled ? (
          <p role="alert" className="m-0 rounded-xl border border-danger-notice-border bg-accent-red-subtle px-4 py-3 text-sm text-accent-red">
            服务器尚未启用模型配置服务，请联系部署管理员。
          </p>
        ) : query.data.backend === "quota" ? (
          <AdminQuotaModels settings={query.data as QuotaModels} base={base} />
        ) : (
          <ModelForm settings={query.data as Settings} base={base} />
        )}

        <DiscoverLlmCard />
      </div>
    </main>
  );
}
