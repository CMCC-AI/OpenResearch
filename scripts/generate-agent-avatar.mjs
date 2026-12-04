// 注册一张自定义专家头像到前端头像池。
//
// 自定义头像与内置专家同为 3D 卡通人物风格，由图像生成工具产出，无法用脚本复现画风。
// 本脚本只负责把生成好的 PNG 校验规格、分配编号、复制到位并注册进 agentAvatar.ts，
// 避免"图放好了但忘了改池子"这类遗漏。
//
// 设计约定：
//   - 96×96 PNG，圆形彩底、四角纯白，与内置 as-*.png 规格一致；
//   - 文件名 custom-NN.png，与内置 as-* 前缀不同，结构上不会撞脸；
//   - 人物造型和背景色由生成阶段决定，避开内置 20 张用过的配色；
//   - 按 id 哈希稳定分配，同一个专家每次看到的都是同一张。
//
// 用法：
//   node scripts/generate-agent-avatar.mjs <source.png> [--name custom-NN] [--force]
//   node scripts/generate-agent-avatar.mjs --list
//
// 示例：
//   node scripts/generate-agent-avatar.mjs ~/Downloads/new-expert.png
//   node scripts/generate-agent-avatar.mjs ./violet.png --name custom-07
//
// 隔离参数（供自测使用，默认指向仓库真实位置）：
//   --dir <path>    头像输出目录
//   --pool <path>   agentAvatar.ts 路径（写入 customAvatarPool）
//
// Requires Node >= 18 (ESM).

import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIR = join(ROOT, 'ui/public/research-experts');
const DEFAULT_POOL = join(ROOT, 'ui/src/workflow/agentAvatar.ts');

function usage() {
  console.log(`用法: node scripts/generate-agent-avatar.mjs <source.png> [--name custom-NN] [--force]
      node scripts/generate-agent-avatar.mjs --list

把一张生成好的 96×96 圆形卡通头像注册为自定义专家头像：
  --name   指定文件名（默认取 custom- 后第一个空位，如 custom-07）
  --force  覆盖已存在的头像文件
  --dir    头像输出目录（自测用）
  --pool   agentAvatar.ts 路径（自测用）`);
}

function parseArgs(argv) {
  const opts = { force: false, dir: DEFAULT_DIR, pool: DEFAULT_POOL, list: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') opts.force = true;
    else if (arg === '--list') opts.list = true;
    else if (arg === '--name') opts.name = argv[++i];
    else if (arg === '--dir') opts.dir = argv[++i];
    else if (arg === '--pool') opts.pool = argv[++i];
    else if (arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    else positional.push(arg);
  }
  opts.source = positional[0];
  return opts;
}

/** 读取头像池里的名字（custom-NN），用于判断占用与注册。 */
function poolNames(poolPath) {
  const source = readFileSync(poolPath, 'utf8');
  const match = /const customAvatarPool = \[([\s\S]*?)\];/.exec(source);
  if (!match) throw new Error(`头像池结构异常，未找到 customAvatarPool: ${poolPath}`);
  const names = [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]);
  return { source, match, names };
}

function register(source, match, name) {
  const indent = /\n(\s*)"/.exec(match[1])?.[1] ?? '  ';
  const body = match[1].replace(/\s*$/, '');
  const next = `const customAvatarPool = [${body}\n${indent}"${name}",\n];`;
  return source.replace(match[0], next);
}

/** 只认 96×96 PNG，避免把任意图片注册进去导致页面头像变形。 */
function validatePng(path) {
  const buf = readFileSync(path);
  const isPng = buf.length > 24 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!isPng) throw new Error(`源文件不是 PNG: ${path}`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width !== 96 || height !== 96) throw new Error(`头像必须是 96×96，实际 ${width}×${height}`);
}

/** 取 custom- 后第一个没被占用的两位编号。 */
function nextName(names) {
  for (let n = 1; n < 100; n += 1) {
    const candidate = `custom-${String(n).padStart(2, '0')}`;
    if (!names.includes(candidate)) return candidate;
  }
  throw new Error('编号已用尽（custom-01 ~ custom-99）');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.list) {
    const { names } = poolNames(opts.pool);
    console.log(`当前自定义头像池（${names.length} 张）: ${names.join(', ')}`);
    return;
  }
  if (!opts.source) throw new Error('缺少源 PNG 路径');
  if (!existsSync(opts.source)) throw new Error(`源文件不存在: ${opts.source}`);
  if (opts.name && !/^custom-\d{2}$/.test(opts.name)) {
    throw new Error('--name 必须是 custom-NN 格式（两位数字），例如 custom-07');
  }

  validatePng(opts.source);
  const { source, match, names } = poolNames(opts.pool);
  const name = opts.name ?? nextName(names);
  const target = join(opts.dir, `${name}.png`);
  if (existsSync(target) && !opts.force) throw new Error(`${target} 已存在；如需覆盖请加 --force`);
  if (names.includes(name) && !opts.force) throw new Error(`${name} 已在头像池中；如需重新注册请加 --force`);

  copyFileSync(opts.source, target);
  if (!names.includes(name)) writeFileSync(opts.pool, register(source, match, name), 'utf8');

  console.log(`已注册 ${target}`);
  console.log(names.includes(name) ? '头像池无需改动（已注册）。' : `已注册到头像池: ${opts.pool}`);
  console.log('下一步：node --test tests/agentDisplay.test.mjs && pnpm build');
}

try {
  main();
} catch (error) {
  console.error(`注册失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
