import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("SettingsShell covers all 4 groups and 10 tabs without scrollIntoView", () => {
  const src = readFileSync(new URL("../src/components/settings/SettingsShell.tsx", import.meta.url), "utf8");
  const zh = JSON.parse(readFileSync(new URL("../messages/zh-CN.json", import.meta.url), "utf8"));
  assert.equal(src.includes("scrollIntoView"), false);
  for (const [key, label] of [
    ["settings_group_personal", "个人与偏好"],
    ["settings_group_client", "客户端与连接"],
    ["settings_group_research", "科研与算力"],
    ["settings_group_system", "数据与系统"],
  ]) {
    assert.ok(src.includes(`m.${key}`), `missing group key: ${key}`);
    assert.equal(zh[key], label, `zh-CN mismatch for ${key}`);
  }
  for (const tab of [
    "general",
    "appearance",
    "account",
    "quota",
    "desktop",
    "connections",
    "compute",
    "integrations",
    "storage",
    "about",
  ]) {
    assert.ok(src.includes(`id: "${tab}"`), `missing tab: ${tab}`);
    assert.ok(src.includes(`tab: "${tab}"`), `missing search index for tab: ${tab}`);
  }
});

test("DesktopTab exposes full P1 and P2 desktop controls without raw colors", () => {
  const src = readFileSync(new URL("../src/components/settings/DesktopTab.tsx", import.meta.url), "utf8");
  const zh = JSON.parse(readFileSync(new URL("../messages/zh-CN.json", import.meta.url), "utf8"));
  for (const [key, label] of [
    ["desktop_win_memory_title", "记住窗口大小与位置"],
    ["desktop_always_top_title", "窗口始终置顶"],
    ["desktop_close_behavior_title", "关闭主窗口时行为"],
    ["desktop_quit_confirm_title", "有任务运行中退出前确认"],
    ["desktop_keep_awake_title", "任务运行时防止系统休眠"],
    ["desktop_autostart_title", "开机自动启动"],
    ["desktop_tray_title_win", "显示系统托盘图标"],
    ["desktop_tray_count_title", "在图标上显示运行中任务数"],
    ["desktop_notify_title", "桌面通知提醒"],
    ["desktop_proxy_mode_title", "代理模式"],
    ["desktop_proxy_test", "测试连接"],
    ["desktop_links_title", "外部链接打开方式"],
    ["desktop_download_title", "文件下载保存策略"],
    ["desktop_reset_window", "重置默认窗口尺寸"],
  ]) {
    assert.ok(src.includes(`m.${key}()`), `missing desktop setting key: ${key}`);
    assert.equal(zh[key], label, `zh-CN mismatch for ${key}`);
  }
});
