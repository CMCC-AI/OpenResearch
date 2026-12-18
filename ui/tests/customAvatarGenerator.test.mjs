import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts/generate-agent-avatar.mjs");
const REAL_AVATARS = join(ROOT, "ui/public/research-experts");
const REAL_POOL = join(ROOT, "ui/src/workflow/agentAvatar.ts");

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "avatar-gen-"));
  const avatars = join(dir, "avatars");
  mkdirSync(avatars);
  const pool = join(dir, "agentAvatar.ts");
  writeFileSync(pool, readFileSync(REAL_POOL, "utf8"));
  const src = (name) => join(dir, name);
  const run = (...args) => execFileSync("node", [SCRIPT, ...args, "--dir", avatars, "--pool", pool], { encoding: "utf8" });
  return { dir, avatars, pool, src, run };
}

/** 造一张合法的 96×96 PNG（直接拷仓库里现成的头像）。 */
function validPng(s, name = "source.png") {
  const path = s.src(name);
  copyFileSync(join(REAL_AVATARS, "custom-01.png"), path);
  return path;
}

test("registers a generated PNG with the next free number and clean formatting", () => {
  const s = sandbox();
  try {
    const out = s.run(validPng(s));
    assert.match(out, /custom-07\.png/);
    assert.ok(readFileSync(join(s.avatars, "custom-07.png")).length > 0);
    const pool = readFileSync(s.pool, "utf8");
    assert.match(pool, /const customAvatarPool = \[[\s\S]*?"custom-07",\n\];/);
    assert.ok(!/,\n\n\s*"custom-07"/.test(pool), "不应插入多余空行");
    assert.match(pool, /\n\];/, "右括号不应带缩进");
  } finally { rmSync(s.dir, { recursive: true }); }
});

test("honors an explicit --name custom-NN", () => {
  const s = sandbox();
  try {
    const out = s.run(validPng(s), "--name", "custom-42");
    assert.match(out, /custom-42\.png/);
    assert.ok(readFileSync(join(s.avatars, "custom-42.png")).length > 0);
    assert.match(readFileSync(s.pool, "utf8"), /"custom-42",/);
  } finally { rmSync(s.dir, { recursive: true }); }
});

test("rejects non-PNG and wrong-size images", () => {
  const s = sandbox();
  try {
    const text = s.src("bad.png");
    writeFileSync(text, "not a png");
    assert.throws(() => s.run(text), /不是 PNG/);
    // 截短一张真 PNG 的头，把宽高字段改成 128×128。
    const buf = readFileSync(join(REAL_AVATARS, "custom-01.png"));
    buf.writeUInt32BE(128, 16);
    buf.writeUInt32BE(128, 20);
    const wrong = s.src("wrong.png");
    writeFileSync(wrong, buf);
    assert.throws(() => s.run(wrong), /96×96，实际 128×128/);
  } finally { rmSync(s.dir, { recursive: true }); }
});

test("refuses invalid names and already-registered avatars", () => {
  const s = sandbox();
  try {
    const png = validPng(s);
    assert.throws(() => s.run(png, "--name", "as-auditor"), /custom-NN 格式/);
    assert.throws(() => s.run(png, "--name", "BadName"), /custom-NN 格式/);
    s.run(png, "--name", "custom-07");
    assert.throws(() => s.run(png, "--name", "custom-07"), /已存在|已在头像池中/);
  } finally { rmSync(s.dir, { recursive: true }); }
});

test("--force overwrites an existing avatar without duplicating the pool entry", () => {
  const s = sandbox();
  try {
    const png = validPng(s);
    s.run(png, "--name", "custom-07");
    s.run(png, "--name", "custom-07", "--force");
    const pool = readFileSync(s.pool, "utf8");
    assert.equal((pool.match(/"custom-07"/g) ?? []).length, 1, "池内不应出现重复注册");
  } finally { rmSync(s.dir, { recursive: true }); }
});

test("--list prints the current pool", () => {
  const s = sandbox();
  try {
    const out = s.run("--list");
    assert.match(out, /当前自定义头像池（6 张）/);
    assert.match(out, /custom-01, custom-02, custom-03, custom-04, custom-05, custom-06/);
  } finally { rmSync(s.dir, { recursive: true }); }
});
