import http from "node:http";
import { t } from "./i18n.mjs";
import { pathToFileURL } from "node:url";
import { createPool, transaction } from "./db.mjs";
import { hash, token, id } from "./security.mjs";
import { scheduleRuntimes } from "./runtime-pool.mjs";

// This process alone owns access to Docker. No user-defined images or paths.
export function dockerRequestOptions(
  method,
  path,
  payload,
  binary = false,
  env = process.env,
) {
  const headers = payload
    ? {
        "content-type": binary ? "application/x-tar" : "application/json",
        "content-length": payload.length,
      }
    : {};
  const rawHost = env.DOCKER_HOST?.trim();
  if (rawHost) {
    const normalized = rawHost.startsWith("tcp://")
      ? `http://${rawHost.slice(6)}`
      : rawHost;
    const url = new URL(normalized);
    if (
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      !url.hostname
    ) {
      throw new Error(`Invalid DOCKER_HOST: ${rawHost}`);
    }
    return {
      hostname: url.hostname,
      port: Number(url.port || 2375),
      path: `/v1.41${path}`,
      method,
      headers,
    };
  }
  return {
    socketPath: env.DOCKER_SOCKET || "/var/run/docker.sock",
    path: `/v1.41${path}`,
    method,
    headers,
  };
}

export function docker(method, path, body, binary = false) {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined
        ? undefined
        : binary
          ? body
          : Buffer.from(JSON.stringify(body));
    let options;
    try {
      options = dockerRequestOptions(method, path, payload, binary);
    } catch (error) {
      reject(error);
      return;
    }
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        if (res.statusCode >= 400) {
          const error = Object.assign(
            new Error(`Docker ${method} ${res.statusCode}`),
            { status: res.statusCode },
          );
          reject(error);
          return;
        }
        try {
          resolve(text ? JSON.parse(text) : null);
        } catch {
          reject(new Error("Invalid Docker response"));
        }
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error("Docker timeout")));
    req.on("error", reject);
    req.end(payload);
  });
}

// Install a credential with the executor UID and private permissions; never put it in Env.
export function credentialArchive(secret) {
  const header = Buffer.alloc(512);
  header.write(".platform-token");
  const octal = (value, offset, length) =>
    header.write(
      value.toString(8).padStart(length - 1, "0") + "\0",
      offset,
      length,
    );
  octal(0o600, 100, 8);
  octal(1000, 108, 8);
  octal(1000, 116, 8);
  octal(secret.length + 1, 124, 12);
  octal(0, 136, 12);
  header.fill(32, 148, 156);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  octal(
    header.reduce((a, b) => a + b, 0),
    148,
    8,
  );
  const content = Buffer.alloc(512);
  content.write(secret + "\n");
  return Buffer.concat([header, content, Buffer.alloc(1024)]);
}

// Byte counts, matching Docker's Memory and MemorySwap (RAM + swap) fields.
export function runtimeResources(workspace, env) {
  if (workspace === env.MANAGED_LEGACY_WORKSPACE)
    return { Memory: 128 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024 };
  const memory = Number(env.MANAGED_EXECUTOR_MEMORY || 1024 * 1024 * 1024);
  const swap = Number(env.MANAGED_EXECUTOR_MEMORY_SWAP || memory * 2);
  if (!Number.isSafeInteger(memory) || memory < 128 * 1024 * 1024)
    throw new Error("MANAGED_EXECUTOR_MEMORY must be at least 134217728 bytes");
  if (!Number.isSafeInteger(swap) || swap < memory)
    throw new Error(
      "MANAGED_EXECUTOR_MEMORY_SWAP must be at least the memory limit",
    );
  return { Memory: memory, MemorySwap: swap };
}

const PASSTHROUGH_LITERATURE_ENV_KEYS = [
  "SEMANTIC_SCHOLAR_API_KEY",
  "CORE_API_KEY",
  "OPENALEX_API_KEY",
  "OPENALEX_MAILTO",
  "HUGGINGFACE_API_URL",
  "HF_TOKEN",
];

const PASSTHROUGH_AI4NET_ENV_KEYS = ["AI4NET_SIM_URL", "AI4NET_SIM_TOKEN"];

const SYNCED_RUNTIME_ENV_KEYS = [
  ...PASSTHROUGH_LITERATURE_ENV_KEYS,
  ...PASSTHROUGH_AI4NET_ENV_KEYS,
  "ORX_DEEP_LITERATURE_URL",
  "ORX_DEEP_LITERATURE_WEB_URL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
];

function parseEnvMap(envList) {
  const map = new Map();
  for (const entry of envList || []) {
    if (typeof entry !== "string") continue;
    const idx = entry.indexOf("=");
    if (idx > 0) map.set(entry.slice(0, idx), entry.slice(idx + 1));
  }
  return map;
}

export function containerNeedsRecreation(container, desired) {
  if (!container?.Config) return false;
  const hasImage = typeof container.Config.Image === "string";
  const hasEnv = Array.isArray(container.Config.Env);
  if (!hasImage && !hasEnv) return false;
  if (hasImage && container.Config.Image !== desired.Image) return true;
  if (hasEnv) {
    const actualEnv = parseEnvMap(container.Config.Env);
    const desiredEnv = parseEnvMap(desired.Env);
    for (const key of SYNCED_RUNTIME_ENV_KEYS) {
      if ((actualEnv.get(key) ?? "") !== (desiredEnv.get(key) ?? "")) {
        return true;
      }
    }
  }
  return false;
}

export function runtimeConfig(workspace, env) {
  if (!/^[0-9a-f-]{36}$/.test(workspace)) throw new Error("Invalid workspace");
  if (!env.MANAGED_EXECUTOR_IMAGE)
    throw new Error("MANAGED_EXECUTOR_IMAGE is required");
  const quotaMode = env.TOKEN_QUOTAS_ENABLED === "true";
  if (
    quotaMode &&
    env.MANAGED_NETWORK &&
    (env.MANAGED_NETWORK === "host" ||
      env.MANAGED_NETWORK.startsWith("container:") ||
      /(?:^|_)quota-model-admin$/.test(env.MANAGED_NETWORK))
  )
    throw new Error(
      "Quota executors must not share host or model-admin networks",
    );

  const liveConfigDirectory =
    !quotaMode && env.MANAGED_OPENCODE_LIVE_CONFIG_DIR;
  const configFile = !quotaMode && env.MANAGED_OPENCODE_CONFIG_FILE;
  if (configFile && (!configFile.startsWith("/") || /[:\n\r]/.test(configFile)))
    throw new Error(
      "MANAGED_OPENCODE_CONFIG_FILE must be an absolute host path",
    );
  const legacy = workspace === env.MANAGED_LEGACY_WORKSPACE;
  if (quotaMode && legacy)
    throw new Error(
      "Token quota mode does not support legacy connectors; migrate credentials and data first",
    );
  const sharedDirectory = !quotaMode && env.MANAGED_OPENCODE_CONFIG_DIR;
  const authFile = !quotaMode && env.MANAGED_OPENCODE_AUTH_FILE;
  for (const path of [sharedDirectory, authFile, liveConfigDirectory])
    if (path && (!path.startsWith("/") || /[:\n\r]/.test(path)))
      throw Error("Managed configuration must be an absolute host path");
  return {
    Image: legacy ? env.MANAGED_CONNECTOR_IMAGE : env.MANAGED_EXECUTOR_IMAGE,
    WorkingDir: "/app/platform",
    Cmd: [
      "node",
      legacy ? "src/connector-entry.mjs" : "src/executor-entry.mjs",
    ],
    User: "1000:1000",
    Labels: {
      "openresearch.managed": "true",
      "openresearch.workspace": workspace,
    },
    Env: [
      `PLATFORM_ORIGIN=${env.PLATFORM_ORIGIN}`,
      `PLATFORM_CONNECT_URL=${legacy ? env.MANAGED_LEGACY_CONNECT_URL || env.MANAGED_CONNECT_URL || env.PLATFORM_ORIGIN : env.MANAGED_CONNECT_URL || env.PLATFORM_ORIGIN}`,
      "HOME=/home/node",
      "XDG_CONFIG_HOME=/home/node/.config",
      "XDG_DATA_HOME=/home/node/.local/share",
      "XDG_STATE_HOME=/home/node/.local/state",
      "XDG_CACHE_HOME=/home/node/.cache",
      "ORX_DATA_DIR=/home/node/research/state",
      "ORX_UPSTREAM=http://127.0.0.1:4791",
      "RUNNER_STATE_DIR=/home/node/.runner-state",
      "RUNNER_ISOLATION_ACK=dedicated-workspace",
      "OPENCODE_DISABLE_AUTOUPDATE=1",
      ...(quotaMode
        ? ["TOKEN_QUOTAS_ENABLED=true", "OPENCODE_CONFIG_PROJECT_DISABLE=1"]
        : []),
      `ORX_ACCOUNT_URL=${env.PLATFORM_ORIGIN}`,
      "RUNNER_TOKEN_FILE=/home/node/.platform-token",
      ...(!legacy && sharedDirectory && !liveConfigDirectory
        ? ["MANAGED_CONFIG_SEED_DIR=/run/orx-seed/opencode"]
        : []),
      ...(!legacy && authFile
        ? ["MANAGED_AUTH_SEED_FILE=/run/orx-seed/auth.json"]
        : []),
      `ORX_DEEP_LITERATURE_URL=${env.ORX_DEEP_LITERATURE_URL || "http://host.docker.internal:3000"}`,
      `ORX_DEEP_LITERATURE_WEB_URL=${env.ORX_DEEP_LITERATURE_WEB_URL || "http://localhost:3000"}`,
      ...(env.MANAGED_HTTP_PROXY
        ? [
            `HTTP_PROXY=${env.MANAGED_HTTP_PROXY}`,
            `http_proxy=${env.MANAGED_HTTP_PROXY}`,
          ]
        : []),
      ...(env.MANAGED_HTTPS_PROXY
        ? [
            `HTTPS_PROXY=${env.MANAGED_HTTPS_PROXY}`,
            `https_proxy=${env.MANAGED_HTTPS_PROXY}`,
          ]
        : []),
      ...(env.MANAGED_NO_PROXY
        ? [
            `NO_PROXY=${env.MANAGED_NO_PROXY}`,
            `no_proxy=${env.MANAGED_NO_PROXY}`,
          ]
        : []),
      ...(env.MANAGED_HTTP_PROXY || env.MANAGED_HTTPS_PROXY
        ? ["NODE_USE_ENV_PROXY=1"]
        : []),
      ...PASSTHROUGH_LITERATURE_ENV_KEYS.flatMap((key) => {
        const value = typeof env[key] === "string" ? env[key].trim() : "";
        return value ? [`${key}=${value}`] : [];
      }),
      ...PASSTHROUGH_AI4NET_ENV_KEYS.flatMap((key) => {
        const value = typeof env[key] === "string" ? env[key].trim() : "";
        return value ? [`${key}=${value}`] : [];
      }),
    ],
    HostConfig: {
      Binds: [
        `orx-managed-${workspace}:/home/node`,
        ...(!legacy && sharedDirectory && !liveConfigDirectory
          ? [`${sharedDirectory}:/run/orx-seed/opencode:ro`]
          : []),
        ...(!legacy && authFile
          ? [`${authFile}:/run/orx-seed/auth.json:ro`]
          : []),
        ...(!legacy && liveConfigDirectory
          ? [`${liveConfigDirectory}:/home/node/.config/opencode:ro`]
          : []),
        ...(!legacy && configFile && !liveConfigDirectory
          ? [`${configFile}:/home/node/.config/opencode/opencode.json:ro`]
          : []),
      ],
      ...(legacy
        ? { NetworkMode: "host" }
        : env.MANAGED_NETWORK
          ? { NetworkMode: env.MANAGED_NETWORK }
          : {}),
      ExtraHosts: ["host.docker.internal:host-gateway"],
      RestartPolicy: { Name: "unless-stopped" },
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ...runtimeResources(workspace, env),
      NanoCpus: 1000000000,
      PidsLimit: 256,
      Init: true,
      LogConfig: {
        Type: "json-file",
        Config: { "max-size": "10m", "max-file": "3" },
      },
    },
    Healthcheck: {
      Test: [
        "CMD",
        "node",
        "-e",
        'fetch("http://127.0.0.1:4791/api/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))',
      ],
      Interval: 1500000000,
      Timeout: 3000000000,
      Retries: 20,
      StartPeriod: 30000000000,
    },
  };
}

export async function reconcile(db, job, env = process.env, call = docker) {
  const workspace = job.workspace_id;
  const name = `orx-managed-${workspace}`;
  let container;
  try {
    container = await call("GET", `/containers/${name}/json`);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (
    container &&
    (container.Config.Labels?.["openresearch.workspace"] !== workspace ||
      container.Config.Labels?.["openresearch.managed"] !== "true")
  )
    throw new Error("Container ownership mismatch");
  if (job.desired === "deleted") {
    if (container) await call("DELETE", `/containers/${name}?force=true`);
    await db.query(
      "UPDATE workspace_runtimes SET status='deleted',error=NULL,checked_at=now() WHERE workspace_id=$1",
      [workspace],
    );
    return;
  }
  if (
    container &&
    env.TOKEN_QUOTAS_ENABLED === "true" &&
    (!container.Config.Env?.includes("TOKEN_QUOTAS_ENABLED=true") ||
      container.Mounts?.some((m) =>
        /opencode|orx-seed/.test(m.Destination || ""),
      ))
  )
    throw new Error(
      "Existing executor must be migrated to quota mode before reuse; no running work was stopped",
    );
  if (!container) {
    await call(
      "POST",
      `/containers/create?name=${name}`,
      runtimeConfig(workspace, env),
    );
    container = { State: { Running: false } };
  }
  // Apply explicitly configured quotas to existing containers without restarting
  // research. Do not reset an operator's emergency quota when env is absent.
  if (env.MANAGED_EXECUTOR_MEMORY || env.MANAGED_EXECUTOR_MEMORY_SWAP) {
    const resources = runtimeResources(workspace, env);
    if (
      Object.entries(resources).some(
        ([key, value]) => container.HostConfig?.[key] !== value,
      )
    )
      await call("POST", `/containers/${name}/update`, resources);
  }
  if (container.State.Running && job.status === "queued") {
    await call("POST", `/containers/${name}/stop?t=5`);
    container.State.Running = false;
  }
  if (container && !container.State.Running) {
    const desired = runtimeConfig(workspace, env);
    if (containerNeedsRecreation(container, desired)) {
      await call("DELETE", `/containers/${name}`);
      await call("POST", `/containers/create?name=${name}`, desired);
      container = { State: { Running: false } };
    }
  }
  if (!container.State.Running) {
    const secret = token();
    await call(
      "PUT",
      `/containers/${name}/archive?path=/home/node`,
      credentialArchive(secret),
      true,
    );
    await db.query(
      "INSERT INTO runners(id,workspace_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '90 days') ON CONFLICT(workspace_id) DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at,last_seen=NULL",
      [id(), workspace, hash(secret)],
    );
    await call("POST", `/containers/${name}/start`);
    container.State.Health = undefined;
  }
  const health = container.State.Health?.Status;
  const state =
    health === "healthy"
      ? "ready"
      : health === "unhealthy"
        ? "failed"
        : "starting";
  await db.query(
    "UPDATE workspace_runtimes SET status=$2,error=$3,checked_at=now() WHERE workspace_id=$1",
    [
      workspace,
      state,
      health === "unhealthy"
        ? t(
            "Research environment health check failed. Retry or contact an administrator.",
            "研究环境健康检查失败，请重试或联系管理员",
          )
        : null,
    ],
  );
}

async function main() {
  const pool = createPool(process.env.DATABASE_URL);
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      stopping = true;
    });
  while (!stopping) {
    let workspace;
    let fastPoll = false;
    try {
      await transaction(pool, async (db) => {
        await scheduleRuntimes(db, process.env, docker);
        const { rows } = await db.query(
          `SELECT * FROM workspace_runtimes
           WHERE ((desired='deleted' AND status<>'deleted')
                  OR status IN ('queued','starting')
                  OR (status='ready' AND (checked_at IS NULL OR checked_at<now()-interval '10 seconds')))
           ORDER BY CASE WHEN desired='deleted' OR status IN ('queued','starting') THEN 0 ELSE 1 END,
                    checked_at NULLS FIRST
           LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        if (!rows.length) return;
        workspace = rows[0].workspace_id;
        fastPoll =
          rows[0].desired === "deleted" ||
          rows[0].status === "queued" ||
          rows[0].status === "starting";
        await reconcile(db, rows[0]);
      });
    } catch (error) {
      console.error("Managed executor operation failed", error.message);
      if (workspace)
        await pool
          .query(
            "UPDATE workspace_runtimes SET status='failed',error=$2,checked_at=now() WHERE workspace_id=$1",
            [
              workspace,
              t(
                "Environment preparation failed. Retry; administrators can inspect the provisioner logs.",
                "环境准备失败，请重试；管理员可检查供给服务日志",
              ),
            ],
          )
          .catch(() => {});
    }
    await new Promise((resolve) => setTimeout(resolve, fastPoll ? 400 : 1500));
  }
  await pool.end();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    process.exitCode = 1;
  });
