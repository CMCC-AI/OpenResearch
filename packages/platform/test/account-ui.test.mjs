import { webcrypto } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
const source = (
  await readFile(new URL("../public/platform.js", import.meta.url), "utf8")
).split("(resetToken ? Promise.resolve(recovery(")[0];
function browser(routes = {}) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        innerHTML: "",
        textContent: "",
        disabled: false,
        children: [],
        showModal() {},
        append(child) {
          this.children.push(child);
        },
        removeAttribute() {},
        classList: { add() {}, remove() {} },
        querySelector: () => node("submit"),
        setAttribute(name, value) {
          this[name] = value;
        },
      });
    return nodes.get(id);
  };
  const events = {},
    redirects = [],
    calls = [];
  const context = vm.createContext({
    URL,
    URLSearchParams,
    crypto: { getRandomValues: (bytes) => webcrypto.getRandomValues(bytes) },
    AbortSignal,
    setTimeout,
    clearTimeout,
    FormData: class {
      constructor(form) {
        return Object.entries(form.fields);
      }
    },
    window: { addEventListener() {} },
    document: {
      querySelector: node,
      getElementById: node,
      body: { classList: { add() {}, remove() {} } },
      addEventListener: (name, fn) => {
        events[name] = fn;
      },
    },
    history: { replaceState() {} },
    location: {
      hash: "",
      search: "",
      pathname: "/",
      replace: (url) => redirects.push(url),
      assign: (url) => redirects.push(url),
    },
    fetch: async (path, options) => {
      calls.push(path);
      const value = routes[path] || {};
      return {
        ok: true,
        status: 200,
        json: async () =>
          typeof value === "function" ? value(options) : value,
      };
    },
  });
  vm.runInContext(
    source +
      "\nglobalThis.ui = { authentication, recovery, load, passwordField, boot };",
    context,
  );
  return { context, ui: context.ui, node, events, redirects, calls };
}
test("registration enters the app directly even when literature is configured", async () => {
  const b = browser({
    "/api/platform/me": {
      name: "Researcher",
      email: "test@test.invalid",
      isAdmin: false,
    },
    "/api/platform/capabilities": {
      privateSpaces: false,
      deepLiteratureUrl: "http://unavailable.test",
      openResearchAppUrl: "http://localhost:4791/projects",
    },
  });
  b.ui.authentication("register");
  const form = b.node("#auth-form");
  form.fields = {
    name: "Researcher",
    email: "test@test.invalid",
    password: "test password fixture",
  };
  await form.onsubmit({ preventDefault() {}, currentTarget: form });
  assert.deepEqual(b.redirects, ["http://localhost:4791/projects"]);
  assert.ok(b.calls.includes("/api/platform/register"));
  assert.equal(b.node("submit").disabled, false);
});
test("password visibility toggles locally without changing or submitting the password", () => {
  const b = browser();
  const input = b.node("password-password");
  input.type = "password";
  input.value = "test-only fixture";
  const button = b.node("toggle");
  button.dataset = { passwordToggle: "password-password" };
  const event = { target: { closest: () => button } };
  b.events.click(event);
  assert.equal(input.type, "text");
  assert.equal(input.value, "test-only fixture");
  assert.equal(button["aria-pressed"], "true");
  b.events.click(event);
  assert.equal(input.type, "password");
  assert.equal(button["aria-pressed"], "false");
  assert.deepEqual(b.calls, []);
});
test("administrator lands on home by default and user management only with ?admin=1", async () => {
  const b = browser({
    "/api/platform/me": {
      name: "Admin",
      email: "admin@test.invalid",
      isAdmin: true,
    },
    "/api/platform/capabilities": {
      openResearchAppUrl: "http://localhost:4791/mobilesci/projects",
    },
  });
  await b.ui.load();
  assert.deepEqual(b.redirects, ["http://localhost:4791/mobilesci/projects"]);
  const explicitAdmin = browser({
    "/api/platform/me": {
      name: "Admin",
      email: "admin@test.invalid",
      isAdmin: true,
    },
    "/api/platform/capabilities": {
      openResearchAppUrl: "http://localhost:4791/mobilesci/projects",
    },
  });
  explicitAdmin.context.location.search = "?admin=1";
  await explicitAdmin.ui.load();
  assert.deepEqual(explicitAdmin.redirects, [
    "http://localhost:4791/mobilesci/admin/users",
  ]);
  assert.ok(
    !explicitAdmin.calls.some((path) =>
      path.startsWith("/api/platform/admin/users"),
    ),
  );
  const ordinary = browser({
    "/api/platform/me": { name: "Reader", isAdmin: false },
    "/api/platform/capabilities": {
      openResearchAppUrl: "http://localhost:4791/projects",
    },
  });
  ordinary.context.location.search = "?admin=1";
  await ordinary.ui.load();
  assert.match(
    ordinary.node("#app").innerHTML,
    /only available to system administrators/,
  );
  assert.deepEqual(ordinary.redirects, []);
});

test("legacy account URLs redirect into workspace settings for ordinary and admin users", async () => {
  for (const prefix of ["", "/mobilesci"])
    for (const isAdmin of [false, true]) {
      const b = browser({
        "/api/platform/me": { name: "Researcher", isAdmin },
        "/api/platform/capabilities": {
          openResearchAppUrl: `http://localhost:4791${prefix}/projects?old=1#section`,
        },
      });
      b.context.location.search = "?account=1";
      await b.ui.load();
      assert.deepEqual(b.redirects, [
        `http://localhost:4791${prefix}/settings/account`,
      ]);
      assert.equal(b.node("#account").innerHTML, "");
      assert.equal(
        b.calls.filter((path) => path.includes("token-quota")).length,
        0,
      );
    }
});

test("shared-origin workspace login pre-wakes personal space before redirecting", async () => {
  const b = browser({
    "/api/platform/me": { name: "Researcher", isAdmin: false },
    "/api/platform/capabilities": {
      privateSpaces: true,
      sharedOriginSpaces: true,
      openResearchAppUrl: "http://localhost:4791/projects",
    },
  });
  await b.ui.load();
  assert.ok(b.calls.includes("/api/platform/personal-space"));
  assert.deepEqual(b.redirects, ["http://localhost:4791/projects"]);
});

test("login and registration render autofill attributes and interactive science scene", () => {
  const b = browser();
  b.ui.authentication("login");
  const loginHtml = b.node("#app").innerHTML;
  assert.match(loginHtml, /autocomplete="username"/);
  assert.match(loginHtml, /spellcheck="false"/);
  assert.match(loginHtml, /autocomplete="current-password"/);
  assert.match(loginHtml, /id="auth-scene"/);
  assert.match(loginHtml, /data-piece="flask"/);
  assert.match(loginHtml, /Every discovery begins with a question/);

  b.ui.authentication("register");
  const registerHtml = b.node("#app").innerHTML;
  assert.match(registerHtml, /autocomplete="name"/);
  assert.match(registerHtml, /autocomplete="new-password"/);
});

test("explicit /_account/login renders login UI immediately before /me completes", async () => {
  let releaseMe;
  const pendingMe = new Promise((resolve) => {
    releaseMe = resolve;
  });
  const b = browser({
    "/api/platform/me": async () => {
      await pendingMe;
      return {};
    },
  });
  b.context.location.pathname = "/_account/login";
  const pending = b.ui.boot();
  assert.match(b.node("#app").innerHTML, /Welcome to MobileSci/);
  assert.match(b.node("#app").innerHTML, /id="auth-scene"/);
  assert.ok(b.calls.includes("/api/platform/me"));
  releaseMe();
  await pending.catch(() => {});
});

test("portal honors saved zh-CN locale preference and defaults to English", () => {
  const en = browser();
  en.ui.authentication("login");
  assert.match(en.node("#app").innerHTML, /Welcome to MobileSci/);
  assert.match(en.node("#app").innerHTML, /Sign In/);

  const zhContext = vm.createContext({
    URL,
    URLSearchParams,
    crypto: { getRandomValues: (bytes) => webcrypto.getRandomValues(bytes) },
    AbortSignal,
    setTimeout,
    clearTimeout,
    localStorage: {
      getItem: (key) => (key === "orx:locale" ? "zh-CN" : null),
      setItem() {},
    },
    navigator: { languages: ["en-US"], language: "en-US" },
    FormData: class {},
    window: { addEventListener() {} },
    document: {
      documentElement: { lang: "en" },
      title: "",
      querySelector: (id) => {
        if (!zhNodes.has(id))
          zhNodes.set(id, {
            innerHTML: "",
            textContent: "",
            setAttribute() {},
            removeAttribute() {},
            classList: { add() {}, remove() {} },
            querySelector: () => ({}),
          });
        return zhNodes.get(id);
      },
      getElementById: (id) => {
        if (!zhNodes.has(id))
          zhNodes.set(id, {
            innerHTML: "",
            textContent: "",
            setAttribute() {},
            removeAttribute() {},
            classList: { add() {}, remove() {} },
            querySelector: () => ({}),
          });
        return zhNodes.get(id);
      },
      body: { classList: { add() {}, remove() {} } },
      addEventListener() {},
    },
    history: { replaceState() {} },
    location: {
      hash: "",
      search: "",
      pathname: "/",
      replace() {},
      assign() {},
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  const zhNodes = new Map();
  vm.runInContext(source + "\nglobalThis.ui = { authentication };", zhContext);
  zhContext.ui.authentication("login");
  assert.match(zhNodes.get("#app").innerHTML, /欢迎使用 MobileSci/);
  assert.match(zhNodes.get("#app").innerHTML, /每一次探索都从一个问题开始/);
});
