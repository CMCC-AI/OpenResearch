import test from "node:test";
import assert from "node:assert/strict";
import {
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
  });
  assert(withS2.Env.includes("SEMANTIC_SCHOLAR_API_KEY=s2k-test-key"));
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
