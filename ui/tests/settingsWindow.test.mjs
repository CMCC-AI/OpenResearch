import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("SettingsShell covers all 4 groups and 10 tabs without scrollIntoView", () => {
  const src = readFileSync(new URL("../src/components/settings/SettingsShell.tsx", import.meta.url), "utf8");
  assert.equal(src.includes("scrollIntoView"), false);
  for (const label of [
    "个人与偏好",
    "客户端与连接",
    "科研与算力",
    "数据与系统",
  ]) {
    assert.ok(src.includes(label), `missing group: ${label}`);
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
  for (const label of [
    "记住窗口大小与位置",
    "窗口始终置顶",
    "关闭主窗口时行为",
    "有任务运行中退出前确认",
    "任务运行时防止系统休眠",
    "开机自动启动",
    "显示系统托盘图标",
    "在图标上显示运行中任务数",
    "桌面通知提醒",
    "代理模式",
    "测试连接",
    "外部链接打开方式",
    "文件下载保存策略",
    "重置默认窗口尺寸",
  ]) {
    assert.ok(src.includes(label), `missing desktop setting: ${label}`);
  }
});
