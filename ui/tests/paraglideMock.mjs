import { readFileSync } from "node:fs";

const zhCatalog = JSON.parse(
  readFileSync(new URL("../messages/zh-CN.json", import.meta.url), "utf8"),
);
const enCatalog = JSON.parse(
  readFileSync(new URL("../messages/en.json", import.meta.url), "utf8"),
);

export function createMessagesMock(locale = "zh-CN") {
  const catalog = locale === "en" ? enCatalog : zhCatalog;
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop === "m") return proxy;
        return (params = {}) => {
          const template = catalog[prop] ?? prop;
          return String(template).replace(/\{(\w+)\}/g, (_match, key) =>
            key in params ? String(params[key]) : `{${key}}`,
          );
        };
      },
    },
  );
  return proxy;
}

export const zhMessages = createMessagesMock("zh-CN");
export const enMessages = createMessagesMock("en");
