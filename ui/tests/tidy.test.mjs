import assert from "node:assert/strict";
import test from "node:test";
import { tidyLayoutEdges, tidyLayoutNodes, tidyWorkflowLayout, wrapFrames } from "../src/workflow/tidy.ts";
import { DELIVERY_GATE_ID, SCOPE_GATE_ID, approvalGateId } from "../src/workflow/model.ts";

const task = (id, dependsOn = [], requiresApproval = false) => ({ id, dependsOn, requiresApproval });
const chain = (...ids) => ids.map((id, index) => task(id, index ? [ids[index - 1]] : []));

test("排布连线：任务依赖加检查点，首尾固定环节不交给 ELK", () => {
  const edges = tidyLayoutEdges([task("a"), task("b", ["a"]), task("c", ["a"], true)], [{ source: ":system:G1", target: "a" }]);
  assert.deepEqual(edges.map((edge) => `${edge.source}->${edge.target}`).sort(), ["a->b", "a->c", `c->${approvalGateId("c")}`].sort());
});

test("排布节点：任务与它的检查点", () => {
  const nodes = tidyLayoutNodes([task("a", [], true)]);
  assert.deepEqual(nodes.map((node) => node.id), ["a", approvalGateId("a")]);
});

test("一条链自上而下：同一条竖线上逐层下降", async () => {
  const { positions } = await tidyWorkflowLayout({ tasks: chain("a", "b", "c", "d") });
  const xs = ["a", "b", "c", "d"].map((id) => positions[id].x);
  const ys = ["a", "b", "c", "d"].map((id) => positions[id].y);
  assert.deepEqual(new Set(xs).size, 1);
  assert.ok(ys.every((y, index) => index === 0 || y > ys[index - 1]), `层要逐层往下：${ys}`);
  assert.ok(positions[SCOPE_GATE_ID].y < ys[0]);
  assert.ok(positions[DELIVERY_GATE_ID].y > ys.at(-1));
});

test("分叉再汇合：两个分支同层并排、互不重叠，汇合点在它们下面", async () => {
  const { positions } = await tidyWorkflowLayout({ tasks: [task("a"), task("b", ["a"]), task("c", ["a"]), task("d", ["b", "c"])] });
  assert.equal(positions.b.y, positions.c.y);
  assert.ok(Math.abs(positions.b.x - positions.c.x) >= 256, "同层卡片不能叠在一起");
  assert.ok(positions.d.y > positions.b.y);
  assert.ok(positions.d.x > Math.min(positions.b.x, positions.c.x) && positions.d.x < Math.max(positions.b.x, positions.c.x));
});

test("坐标对齐 20px 点阵，重复整理结果不变", async () => {
  const tasks = [task("a"), task("b", ["a"]), task("c", ["a"]), task("d", ["b", "c"])];
  const first = await tidyWorkflowLayout({ tasks });
  for (const point of Object.values(first.positions)) {
    assert.equal(Math.abs(point.x % 20), 0);
    assert.equal(Math.abs(point.y % 20), 0);
  }
  const second = await tidyWorkflowLayout({ tasks, positions: first.positions });
  assert.deepEqual(second.positions, first.positions);
});

test("叶子任务不会被 G4 推下去：同层的任务保持同一行", async () => {
  const { positions } = await tidyWorkflowLayout({ tasks: [task("a"), task("b", ["a"]), task("c", ["b"]), task("d", ["c"]), task("e", ["a"])] });
  assert.equal(positions.e.y, positions.b.y);
  assert.equal(positions[SCOPE_GATE_ID].y, Math.min(...Object.values(positions).map((point) => point.y)));
});

test("G4 落在整张图下面，居中在叶子任务之间", async () => {
  const { positions } = await tidyWorkflowLayout({ tasks: [task("a"), task("b", ["a"]), task("c", ["a"])] });
  assert.ok(positions[DELIVERY_GATE_ID].y > Math.max(positions.a.y, positions.b.y, positions.c.y));
  assert.ok(positions[DELIVERY_GATE_ID].x > Math.min(positions.b.x, positions.c.x));
  assert.ok(positions[DELIVERY_GATE_ID].x < Math.max(positions.b.x, positions.c.x));
});

test("整理保留整张图原来的左上角", async () => {
  const { positions } = await tidyWorkflowLayout({
    tasks: [task("a"), task("b", ["a"])],
    positions: { a: { x: 640, y: 480 }, b: { x: 640, y: 900 } },
  });
  const xs = [positions.a.x, positions.b.x];
  const ys = [positions.a.y, positions.b.y];
  assert.equal(Math.min(...xs), 640);
  assert.equal(Math.min(...ys), 480);
  // G1 在任务区上方一排，G4 在下方一排，各自居中。
  assert.ok(positions[SCOPE_GATE_ID].y < 480);
  assert.ok(positions[DELIVERY_GATE_ID].y > 480);
});

test("带确认点的链路照常分层：检查点不与自己成环", async () => {
  // 回归：任务→自己检查点的边曾被重定向成检查点指向自己，分层死锁后整图被压平成一行。
  const { positions } = await tidyWorkflowLayout({ tasks: [task("a"), task("b", ["a"], true), task("c", ["b"]), task("d", ["c"])] });
  const gate = approvalGateId("b");
  assert.ok(positions.b.y > positions.a.y);
  assert.ok(positions[gate].y > positions.b.y, "检查点排在它的任务下面");
  assert.ok(positions.c.y > positions[gate].y, "下游排在检查点下面");
  assert.ok(positions.d.y > positions.c.y);
});

test("分组框按框住的节点重新包边，空框原地不动", () => {
  const nodes = [{ id: "a", width: 256, height: 132 }, { id: "b", width: 256, height: 132 }, { id: "c", width: 256, height: 132 }];
  const before = { a: { x: 0, y: 0 }, b: { x: 0, y: 300 }, c: { x: 900, y: 900 } };
  const after = { a: { x: 100, y: 100 }, b: { x: 100, y: 500 }, c: { x: 900, y: 900 } };
  const inside = { id: "s1", title: "阶段 1", x: -20, y: -20, width: 400, height: 600 };
  const empty = { id: "s2", title: "空框", x: 5000, y: 5000, width: 400, height: 300 };
  const frames = wrapFrames([inside, empty], nodes, before, after);
  assert.deepEqual(frames[1], empty);
  assert.equal(frames[0].x, 100 - 24);
  assert.equal(frames[0].y, 100 - 36);
  assert.equal(frames[0].width, 256 + 48);
  assert.equal(frames[0].height, 500 + 132 - 100 + 36 + 24);
});
