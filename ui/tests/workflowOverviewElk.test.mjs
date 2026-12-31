import assert from "node:assert/strict";
import test from "node:test";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import { layoutOverviewElk } from "../src/workflow/overviewElk.ts";

function samples(path) {
  const tokens = path.match(/[MLQC]|-?\d+(?:\.\d+)?/g) ?? [];
  const points = [];
  let command, index = 0, current = null;
  const number = () => Number(tokens[index++]);
  const line = (to) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - current.x, to.y - current.y) * 2));
    for (let step = 1; step <= steps; step++) points.push({ x: current.x + (to.x - current.x) * step / steps, y: current.y + (to.y - current.y) * step / steps });
    current = to;
  };
  while (index < tokens.length) {
    if (/[MLQC]/.test(tokens[index])) command = tokens[index++];
    if (command === "M") { current = { x: number(), y: number() }; points.push(current); command = "L"; }
    else if (command === "L") line({ x: number(), y: number() });
    else if (command === "Q") {
      const control = { x: number(), y: number() }, end = { x: number(), y: number() }, start = current;
      for (let step = 1; step <= 12; step++) {
        const t = step / 12;
        points.push({ x: (1 - t) ** 2 * start.x + 2 * (1 - t) * t * control.x + t ** 2 * end.x, y: (1 - t) ** 2 * start.y + 2 * (1 - t) * t * control.y + t ** 2 * end.y });
      }
      current = end;
    } else {
      const c1 = { x: number(), y: number() }, c2 = { x: number(), y: number() }, end = { x: number(), y: number() }, start = current;
      for (let step = 1; step <= 16; step++) {
        const t = step / 16;
        points.push({
          x: (1 - t) ** 3 * start.x + 3 * (1 - t) ** 2 * t * c1.x + 3 * (1 - t) * t ** 2 * c2.x + t ** 3 * end.x,
          y: (1 - t) ** 3 * start.y + 3 * (1 - t) ** 2 * t * c1.y + 3 * (1 - t) * t ** 2 * c2.y + t ** 3 * end.y,
        });
      }
      current = end;
    }
  }
  return points;
}

const inside = (point, box) => point.x > box.x + 0.5 && point.x < box.x + box.width - 0.5 && point.y > box.y + 0.5 && point.y < box.y + box.height - 0.5;
const endpoint = (path) => {
  const values = path.match(/-?\d+(?:\.\d+)?/g).map(Number);
  return { x: values.at(-2), y: values.at(-1) };
};

const branchFixture = () => ({
  items: ["s", "a", "b", "c", "t"].map((id) => ({ id })),
  links: [
    { source: "s", target: "a", label: "甲" }, { source: "s", target: "b", label: "乙" }, { source: "s", target: "c", label: "丙" },
    { source: "a", target: "t" }, { source: "b", target: "t" }, { source: "c", target: "t" },
    { source: "s", target: "t" },
  ],
});

test("ELK routes forks and joins as independent splines with laid-out labels", async () => {
  const { items, links } = branchFixture();
  const { layout, routes } = await layoutOverviewElk(items, links, { width: 500, height: 500 });
  assert.equal(layout.boxes.length, 5);
  assert.equal(routes.edges.length, 6, "重复直达依赖仍在展示前省略");
  assert.ok(routes.edges.some((edge) => /[CQ]/.test(edge.path)), "实际使用 ELK 曲线");
  const merge = ["a->t", "b->t", "c->t"].map((id) => routes.edges.find((edge) => edge.id === id));
  assert.equal(new Set(merge.map((edge) => endpoint(edge.path).x)).size, 3, "三个汇合端点互不重合");
  for (const id of ["s->a", "s->b", "s->c"]) {
    const label = routes.edges.find((edge) => edge.id === id).label;
    assert.ok(Number.isFinite(label.x) && Number.isFinite(label.y) && label.x > 0 && label.y > 0);
  }
});

test("ELK wires avoid cards across compact sizes, including long dependencies and cycles", async () => {
  const fixtures = [branchFixture(), {
    items: ["a", "x", "b", "d"].map((id) => ({ id })),
    links: [{ source: "x", target: "b" }, { source: "b", target: "d" }, { source: "a", target: "d" }],
  }, {
    items: ["a", "b", "c"].map((id) => ({ id })),
    links: [{ source: "a", target: "b" }, { source: "b", target: "c" }, { source: "c", target: "a" }],
  }];
  for (const { items, links } of fixtures) {
    for (const [width, height] of [[500, 500], [300, 300], [650, 900]]) {
      const { layout, routes } = await layoutOverviewElk(items, links, { width, height });
      for (const [index, a] of layout.boxes.entries()) {
        for (const b of layout.boxes.slice(index + 1)) {
          assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, `${a.id} 与 ${b.id} 重叠`);
        }
      }
      for (const edge of routes.edges) {
        for (const point of samples(edge.path)) {
          for (const box of layout.boxes) assert.ok(!inside(point, box), `${edge.id} 穿过 ${box.id}（${width}×${height}）`);
        }
      }
    }
  }
  const cycle = await layoutOverviewElk(fixtures[2].items, fixtures[2].links, { width: 400, height: 500 });
  const back = cycle.routes.edges.find((edge) => edge.backward);
  assert.ok(back);
  assert.equal(back.label.text, "循环返回");
});

test("ELK handles empty graphs and ignores links to unknown nodes", async () => {
  const empty = await layoutOverviewElk([], [], { width: 360, height: 600 });
  assert.deepEqual(empty.layout.boxes, []);
  assert.deepEqual(empty.routes.edges, []);
  assert.deepEqual(empty.layout.columns, { left: 0, right: 0 });
  const partial = await layoutOverviewElk([{ id: "a" }], [{ source: "a", target: "missing" }], { width: 360, height: 600 });
  assert.equal(partial.layout.boxes.length, 1);
  assert.equal(partial.routes.edges.length, 0);
});
