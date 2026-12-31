import test from "node:test";
import assert from "node:assert/strict";
import {
  localize,
  normalizeLocale,
  parseAcceptLanguage,
  parseLocaleTag,
  requestLocale,
} from "../src/i18n.mjs";

test("parseLocaleTag normalizes Chinese and English variants", () => {
  assert.equal(parseLocaleTag("en"), "en");
  assert.equal(parseLocaleTag("en-US"), "en");
  assert.equal(parseLocaleTag("en_GB.UTF-8"), "en");
  assert.equal(parseLocaleTag("zh"), "zh-CN");
  assert.equal(parseLocaleTag("zh-CN"), "zh-CN");
  assert.equal(parseLocaleTag("zh-Hans"), "zh-CN");
  assert.equal(parseLocaleTag("zh-SG"), "zh-CN");
  assert.equal(parseLocaleTag("zh-TW"), "zh-CN");
  assert.equal(parseLocaleTag("fr-FR"), null);
  assert.equal(parseLocaleTag(""), null);
  assert.equal(parseLocaleTag(null), null);
});

test("normalizeLocale falls back to English for non-Chinese tags", () => {
  assert.equal(normalizeLocale(undefined), "en");
  assert.equal(normalizeLocale("ja-JP"), "en");
  assert.equal(normalizeLocale("fr-FR"), "en");
  assert.equal(normalizeLocale("zh-Hans"), "zh-CN");
});

test("parseAcceptLanguage respects quality weights", () => {
  assert.equal(parseAcceptLanguage("fr-FR,zh-CN;q=0.8,en;q=0.5"), "zh-CN");
  assert.equal(parseAcceptLanguage("zh-CN;q=0.4,en-US;q=0.9"), "en");
  assert.equal(parseAcceptLanguage("zh-CN;q=0,en;q=0.2"), "en");
  assert.equal(parseAcceptLanguage("de-DE,fr-FR;q=0.8"), null);
});

test("requestLocale applies header, accept-language, user, default priority", () => {
  assert.equal(
    requestLocale(
      {
        headers: {
          "x-orx-locale": "zh-CN",
          "accept-language": "en-US",
        },
      },
      { locale: "en" },
    ),
    "zh-CN",
  );
  assert.equal(
    requestLocale(
      { headers: { "accept-language": "zh-Hans,en;q=0.5" } },
      { locale: "en" },
    ),
    "zh-CN",
  );
  assert.equal(requestLocale({ headers: {} }, { locale: "zh-CN" }), "zh-CN");
  assert.equal(requestLocale({ headers: {} }, null), "en");
});

test("localize picks matching copy", () => {
  assert.equal(localize("en", "Hello", "你好"), "Hello");
  assert.equal(localize("zh-CN", "Hello", "你好"), "你好");
});
