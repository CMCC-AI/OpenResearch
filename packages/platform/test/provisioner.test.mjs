import test from "node:test";
import assert from "node:assert/strict";
import {
  containerNeedsRecreation,
  credentialArchive,
  dockerRequestOptions,
  reconcile,
  runtimeConfig,
  runtimeResources,
} from "../src/provisioner.mjs";

const workspace = "11111111-1111-4111-8111-111111111111";
const env = {
  MANAGED_EXECUTOR_IMAGE: "executor:test",
  PLATFORM_ORIGIN: "http://localhost:5300",
};
test("executor quotas validate RAM and total swap and preserve legacy limits", () => {
  const configured = {
    ...env,
    MANAGED_EXECUTOR_MEMORY: "2684354560",
    MANAGED_EXECUTOR_MEMORY_SWAP: "4831838208",
  };
  assert.deepEqual(runtimeResources(workspace, configured), {
    Memory: 2684354560,
    MemorySwap: 4831838208,
  });
  assert.deepEqual(
    runtimeResources(workspace, {
      ...configured,
      MANAGED_LEGACY_WORKSPACE: workspace,
    }),
    { Memory: 134217728, MemorySwap: 268435456 },
  );
  for (const value of ["0", "-1", "garbage", "1.5", "Infinity"])
    assert.throws(() =>
      runtimeResources(workspace, { ...env, MANAGED_EXECUTOR_MEMORY: value }),
    );
  assert.throws(() =>
    runtimeResources(workspace, {
      ...configured,
      MANAGED_EXECUTOR_MEMORY_SWAP: "100",
    }),
  );
});

test("configured quotas update existing executors without stopping live research", async () => {
  const calls = [];
  const call = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET")
      return {
        Config: {
          Labels: {
            "openresearch.managed": "true",
            "openresearch.workspace": workspace,
          },
        },
        State: { Running: true, Health: { Status: "healthy" } },
        HostConfig: { Memory: 1073741824, MemorySwap: 2147483648 },
      };
  };
  await reconcile(
    { query: async () => {} },
    { workspace_id: workspace, desired: "running", status: "ready" },
    {
      ...env,
      MANAGED_EXECUTOR_MEMORY: "2684354560",
      MANAGED_EXECUTOR_MEMORY_SWAP: "4831838208",
    },
    call,
  );
  assert.deepEqual(
    calls.filter((c) => c.method !== "GET"),
    [
      {
        method: "POST",
        path: `/containers/orx-managed-${workspace}/update`,
        body: { Memory: 2684354560, MemorySwap: 4831838208 },
      },
    ],
  );
});
test("managed configuration isolates storage, limits resources and keeps credentials out of environment", () => {
  const first = runtimeConfig(workspace, env);
  const second = runtimeConfig("22222222-2222-4222-8222-222222222222", env);
  assert.notDeepEqual(first.HostConfig.Binds, second.HostConfig.Binds);
  assert.equal(first.HostConfig.Memory, 1073741824);
  assert.equal(first.HostConfig.PortBindings, undefined);
  assert.equal(first.User, "1000:1000");
  const configured = runtimeConfig(workspace, {
    ...env,
    MANAGED_OPENCODE_CONFIG_FILE: "/srv/config/opencode.json",
  });
  assert(
    configured.HostConfig.Binds.includes(
      "/srv/config/opencode.json:/home/node/.config/opencode/opencode.json:ro",
    ),
  );
  assert.throws(
    () =>
      runtimeConfig(workspace, {
        ...env,
        MANAGED_OPENCODE_CONFIG_FILE: "/srv/config:rw",
      }),
    /absolute host path/,
  );
  const archive = credentialArchive("x".repeat(43));
  assert.equal(parseInt(archive.toString("ascii", 100, 107), 8), 0o600);
  assert.equal(parseInt(archive.toString("ascii", 108, 115), 8), 1000);
  assert.equal(archive.toString("ascii", 512, 556), "x".repeat(43) + "\n");
  assert(!first.Env.some((e) => e.startsWith("SEMANTIC_SCHOLAR_API_KEY=")));
  const withS2 = runtimeConfig(workspace, {
    ...env,
    SEMANTIC_SCHOLAR_API_KEY: "s2k-test-key",
    CORE_API_KEY: "core-test-key",
    OPENALEX_API_KEY: "oa-test-key",
    OPENALEX_MAILTO: "lit@example.org",
    HUGGINGFACE_API_URL: "https://hf-mirror.com",
    HF_TOKEN: "hf-test-token",
  });
  assert(withS2.Env.includes("SEMANTIC_SCHOLAR_API_KEY=s2k-test-key"));
  assert(withS2.Env.includes("CORE_API_KEY=core-test-key"));
  assert(withS2.Env.includes("OPENALEX_API_KEY=oa-test-key"));
  assert(withS2.Env.includes("OPENALEX_MAILTO=lit@example.org"));
  assert(withS2.Env.includes("HUGGINGFACE_API_URL=https://hf-mirror.com"));
  assert(withS2.Env.includes("HF_TOKEN=hf-test-token"));

  const withBlanks = runtimeConfig(workspace, {
    ...env,
    SEMANTIC_SCHOLAR_API_KEY: "   ",
    CORE_API_KEY: "",
    HUGGINGFACE_API_URL: "",
  });
  assert(
    !withBlanks.Env.some((e) => e.startsWith("SEMANTIC_SCHOLAR_API_KEY=")),
  );
  assert(!withBlanks.Env.some((e) => e.startsWith("CORE_API_KEY=")));
  assert(!withBlanks.Env.some((e) => e.startsWith("HUGGINGFACE_API_URL=")));
});
test("recovery of queued running container stops it before rotating credential", async () => {
  const calls = [];
  const db = { query: async (sql, args) => calls.push([sql, args]) };
  const call = async (method, path) => {
    calls.push([method, path]);
    if (method === "GET")
      return {
        Config: {
          Labels: {
            "openresearch.managed": "true",
            "openresearch.workspace": workspace,
          },
        },
        State: { Running: true },
      };
  };
  await reconcile(
    db,
    { workspace_id: workspace, desired: "running", status: "queued" },
    env,
    call,
  );
  assert(
    calls.findIndex((c) => c[1]?.endsWith?.("/stop?t=5")) <
      calls.findIndex((c) => c[0] === "PUT"),
  );
  assert(calls.some((c) => c[1]?.endsWith?.("/start")));
  assert(!calls.some((c) => c[1]?.includes?.("/containers/create")));
});
test("deletion removes only owned container and retains data volume", async () => {
  const calls = [];
  const call = async (method, path) => {
    calls.push([method, path]);
    if (method === "GET")
      return {
        Config: {
          Labels: {
            "openresearch.managed": "true",
            "openresearch.workspace": workspace,
          },
        },
        State: { Running: true },
      };
  };
  await reconcile(
    { query: async () => {} },
    { workspace_id: workspace, desired: "deleted" },
    env,
    call,
  );
  assert(calls.some((c) => c[0] === "DELETE" && c[1].includes("force=true")));
  assert(!calls.some((c) => c[1].includes("/volumes/")));
  await assert.rejects(
    reconcile(
      { query: async () => {} },
      { workspace_id: workspace, desired: "deleted" },
      env,
      async () => ({ Config: { Labels: {} } }),
    ),
    /ownership/,
  );
});

test("preserved original research uses a connector while new accounts get disjoint private volumes", () => {
  const legacy = runtimeConfig(workspace, {
    ...env,
    MANAGED_LEGACY_WORKSPACE: workspace,
    MANAGED_CONNECTOR_IMAGE: "platform:test",
    MANAGED_OPENCODE_CONFIG_DIR: "/srv/config",
    MANAGED_OPENCODE_AUTH_FILE: "/srv/auth.json",
  });
  assert.equal(legacy.Image, "platform:test");
  assert.equal(legacy.HostConfig.NetworkMode, "host");
  assert.deepEqual(legacy.Cmd, ["node", "src/connector-entry.mjs"]);
  assert.equal(legacy.HostConfig.Binds.length, 1);
  assert(!legacy.HostConfig.Binds.some((p) => p.includes("research")));
  const ordinary = runtimeConfig(workspace, env);
  assert.notEqual(ordinary.HostConfig.NetworkMode, "host");
  assert(ordinary.Env.includes("RUNNER_ISOLATION_ACK=dedicated-workspace"));
});

test("web-managed OpenCode mounts a read-only directory for atomic updates", () => {
  const configured = runtimeConfig(workspace, {
    ...env,
    MANAGED_OPENCODE_LIVE_CONFIG_DIR: "/srv/config",
    MANAGED_OPENCODE_CONFIG_DIR: "/srv/old-seed",
    MANAGED_OPENCODE_CONFIG_FILE: "/srv/config/opencode.json",
  });
  assert(
    configured.HostConfig.Binds.includes(
      "/srv/config:/home/node/.config/opencode:ro",
    ),
  );
  assert(
    !configured.HostConfig.Binds.some((bind) =>
      bind.startsWith("/srv/config/opencode.json:"),
    ),
  );
  assert(!configured.Env.some((value) => value.startsWith("OPENCODE_CONFIG=")));
  assert(
    !configured.Env.some((value) =>
      value.startsWith("MANAGED_CONFIG_SEED_DIR="),
    ),
  );
  assert(
    !configured.HostConfig.Binds.some((bind) =>
      bind.includes("/run/orx-seed/opencode"),
    ),
  );
  assert.throws(() =>
    runtimeConfig(workspace, {
      ...env,
      MANAGED_OPENCODE_LIVE_CONFIG_DIR: "/srv/config:rw",
    }),
  );
});

test("dockerRequestOptions supports unix socket and DOCKER_HOST proxy while rejecting unsafe URLs", () => {
  const unix = dockerRequestOptions(
    "GET",
    "/containers/json",
    undefined,
    false,
    {},
  );
  assert.equal(unix.socketPath, "/var/run/docker.sock");
  assert.equal(unix.path, "/v1.41/containers/json");

  const httpProxy = dockerRequestOptions(
    "POST",
    "/containers/create",
    Buffer.from("{}"),
    false,
    { DOCKER_HOST: "http://docker-proxy:2375" },
  );
  assert.equal(httpProxy.hostname, "docker-proxy");
  assert.equal(httpProxy.port, 2375);
  assert.equal(httpProxy.socketPath, undefined);
  assert.equal(httpProxy.headers["content-type"], "application/json");

  const tcpProxy = dockerRequestOptions("GET", "/info", undefined, false, {
    DOCKER_HOST: "tcp://127.0.0.1:2375",
  });
  assert.equal(tcpProxy.hostname, "127.0.0.1");
  assert.equal(tcpProxy.port, 2375);

  for (const bad of [
    "https://docker-proxy:2376",
    "http://user:pass@docker-proxy:2375",
    "unix:///var/run/docker.sock",
  ]) {
    assert.throws(() =>
      dockerRequestOptions("GET", "/info", undefined, false, {
        DOCKER_HOST: bad,
      }),
    );
  }
});

test("reconcile recreates stopped containers on image or env drift while retaining volumes", async () => {
  const updatedEnv = {
    ...env,
    MANAGED_EXECUTOR_IMAGE: "executor:new",
    SEMANTIC_SCHOLAR_API_KEY: "s2-new-key",
    HUGGINGFACE_API_URL: "https://hf-mirror.com",
  };
  const desired = runtimeConfig(workspace, updatedEnv);

  // 1. Stopped container with outdated image is deleted (without ?v / volume removal) and recreated.
  const imageCalls = [];
  await reconcile(
    { query: async () => {} },
    { workspace_id: workspace, desired: "running", status: "waiting" },
    updatedEnv,
    async (method, path, body) => {
      imageCalls.push({ method, path, body });
      if (method === "GET") {
        return {
          Config: {
            Image: "executor:old",
            Labels: {
              "openresearch.managed": "true",
              "openresearch.workspace": workspace,
            },
            Env: desired.Env,
          },
          State: { Running: false },
        };
      }
    },
  );
  assert.deepEqual(
    imageCalls.map((c) => [c.method, c.path]),
    [
      ["GET", `/containers/orx-managed-${workspace}/json`],
      ["DELETE", `/containers/orx-managed-${workspace}`],
      ["POST", `/containers/create?name=orx-managed-${workspace}`],
      ["PUT", `/containers/orx-managed-${workspace}/archive?path=/home/node`],
      ["POST", `/containers/orx-managed-${workspace}/start`],
    ],
  );
  assert(!imageCalls.some((c) => c.path.includes("/volumes/")));

  // 2. Stopped container with matching image but missing/changed literature env vars is recreated.
  const envCalls = [];
  await reconcile(
    { query: async () => {} },
    { workspace_id: workspace, desired: "running", status: "waiting" },
    updatedEnv,
    async (method, path, body) => {
      envCalls.push({ method, path, body });
      if (method === "GET") {
        return {
          Config: {
            Image: "executor:new",
            Labels: {
              "openresearch.managed": "true",
              "openresearch.workspace": workspace,
            },
            Env: ["PLATFORM_ORIGIN=http://localhost:5300"],
          },
          State: { Running: false },
        };
      }
    },
  );
  assert(envCalls.some((c) => c.method === "DELETE"));
  assert(envCalls.some((c) => c.path.includes("/containers/create")));

  // 3. Running ready container is never stopped or recreated even if image/env drifted.
  const runningCalls = [];
  await reconcile(
    { query: async () => {} },
    { workspace_id: workspace, desired: "running", status: "ready" },
    updatedEnv,
    async (method, path) => {
      runningCalls.push({ method, path });
      if (method === "GET") {
        return {
          Config: {
            Image: "executor:old",
            Labels: {
              "openresearch.managed": "true",
              "openresearch.workspace": workspace,
            },
            Env: [],
          },
          State: { Running: true, Health: { Status: "healthy" } },
        };
      }
    },
  );
  assert.equal(
    containerNeedsRecreation(
      { Config: { Image: "executor:old", Env: [] } },
      desired,
    ),
    true,
  );
  assert(
    !runningCalls.some(
      (c) =>
        c.method === "DELETE" ||
        c.path.includes("/stop") ||
        c.path.includes("/containers/create"),
    ),
  );
});
