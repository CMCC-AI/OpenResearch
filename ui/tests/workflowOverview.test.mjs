import assert from "node:assert/strict";
import test from "node:test";
import { layoutOverview, overviewLabelWidth, overviewMetrics, overviewRanks, routeOverview } from "../src/workflow/overview.ts";

// 一份带确认点、分流和跨行依赖的样本：覆盖真实草稿里出现过的几种连线形态。
function fixture() {
  const items = [
    { id: "scope" },
    { id: "a" }, { id: "a-check", pill: true },
    { id: "b" }, { id: "c" },
    { id: "route" },
    { id: "left" }, { id: "right" },
    { id: "join" },
    { id: "tail" },
    { id: "delivery" }, { id: "output" },
  ];
  const links = [
    { source: "scope", target: "a" },
    { source: "a", target: "a-check" },
    { source: "a-check", target: "b" }, { source: "a-check", target: "c" },
    { source: "b", target: "route" }, { source: "c", target: "route" },
    { source: "route", target: "left", label: "成立" }, { source: "route", target: "right", label: "不成立" },
    { source: "left", target: "join" }, { source: "right", target: "join" },
    { source: "b", target: "join" },
    { source: "join", target: "tail" }, { source: "c", target: "tail" },
    { source: "tail", target: "delivery" }, { source: "left", target: "delivery" }, { source: "right", target: "delivery" },
    { source: "delivery", target: "output" },
  ];
  return { items, links };
}

const chain = (count) => ({
  items: Array.from({ length: count }, (_, index) => ({ id: `n${index}` })),
  links: Array.from({ length: count - 1 }, (_, index) => ({ source: `n${index}`, target: `n${index + 1}` })),
});

// 把 "M x,y L x,y Q cx,cy x,y" 展开成密集采样点，用来检查连线有没有压到节点上。
function samples(path) {
  const tokens = path.match(/[MLQ]|-?\d+(?:\.\d+)?/g);
  const points = [];
  let command, index = 0, current = null;
  const number = () => Number(tokens[index++]);
  const push = (point) => points.push(point);
  const line = (to) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - current.x, to.y - current.y) * 2));
    for (let step = 1; step <= steps; step++) push({ x: current.x + ((to.x - current.x) * step) / steps, y: current.y + ((to.y - current.y) * step) / steps });
    current = to;
  };
  while (index < tokens.length) {
    if (/[MLQ]/.test(tokens[index])) command = tokens[index++];
    if (command === "M") { current = { x: number(), y: number() }; push(current); command = "L"; }
    else if (command === "L") line({ x: number(), y: number() });
    else {
      const control = { x: number(), y: number() }, end = { x: number(), y: number() }, start = current;
      for (let step = 1; step <= 8; step++) {
        const t = step / 8;
        push({ x: (1 - t) ** 2 * start.x + 2 * (1 - t) * t * control.x + t * t * end.x, y: (1 - t) ** 2 * start.y + 2 * (1 - t) * t * control.y + t * t * end.y });
      }
      current = end;
    }
  }
  return points;
}

const inside = (point, box) => point.x > box.x + 0.5 && point.x < box.x + box.width - 0.5 && point.y > box.y + 0.5 && point.y < box.y + box.height - 0.5;

test("rows follow the longest path, checkpoints take their own row, and item order fixes the order inside a row", () => {
  const { items, links } = fixture();
  const ranks = overviewRanks(items, links);
  assert.equal(ranks.get("scope"), 0);
  assert.equal(ranks.get("a-check"), 2);
  assert.equal(ranks.get("join"), 6);
  assert.equal(ranks.get("output"), 9);
  const { boxes } = layoutOverview(items, links, { width: 360, height: 600 });
  const row = (id) => boxes.find((box) => box.id === id);
  assert.deepEqual(boxes.filter((box) => box.row === 3).map((box) => box.id), ["b", "c"]);
  assert.ok(row("b").x < row("c").x, "同一层按传入顺序从左到右");
  assert.equal(row("a-check").height, overviewMetrics.pill.height);
  assert.equal(row("a-check").pill, true);
  // 循环等不到上游的节点落回第 0 行，不让界面卡死；指向未知节点的连线被忽略。
  const cyclic = overviewRanks([{ id: "x" }, { id: "y" }, { id: "z" }], [{ source: "x", target: "y" }, { source: "y", target: "x" }, { source: "z", target: "missing" }, { source: "missing", target: "x" }]);
  assert.deepEqual([...cyclic.values()], [0, 0, 0]);
});

test("line length shrinks with the available height down to a floor, then the whole picture scales down and finally scrolls", () => {
  const { items, links } = chain(12);
  const m = overviewMetrics;
  const roomy = layoutOverview(items, links, { width: 360, height: 1400 });
  assert.equal(roomy.gap, m.gap.max, "空间充裕时行距不超过上限");
  assert.equal(roomy.scale, 1);
  const mid = layoutOverview(items, links, { width: 360, height: 800 });
  assert.ok(mid.gap < m.gap.max && mid.gap > m.gap.min, "行距随可用高度收短");
  assert.ok(Math.abs(mid.height * mid.scale - 800) < 0.51, "收短行距后正好装满高度");
  // 12 张卡片加留白共 504px，11 段连线各压到下限 12px：636px 是不缩小就能装下的最小高度。
  const tight = layoutOverview(items, links, { width: 360, height: 636 });
  assert.equal(tight.gap, m.gap.min, "行距最短压到下限");
  assert.equal(tight.scale, 1);
  const smaller = layoutOverview(items, links, { width: 360, height: 600 });
  assert.ok(smaller.scale > m.minScale && smaller.scale < 1, "行距到底后改为整体缩小");
  assert.equal(smaller.gap, m.gap.min);
  assert.ok(Math.abs(smaller.height * smaller.scale - 600) < 0.51);
  // 636px 压到下限缩放后是 540px：再矮就不会继续缩小。
  const floor = layoutOverview(items, links, { width: 360, height: 520 });
  assert.equal(floor.scale, m.minScale, "缩放不低于下限，节点保持可读");
  assert.ok(floor.height * floor.scale > 520, "到了下限还放不下就交给滚动");
  const overflow = layoutOverview(items, links, { width: 360, height: 200 });
  assert.equal(overflow.offsetY, 0);
});

test("content is centred when it fits and pinned to the top-left edge when it does not", () => {
  const { items, links } = chain(3);
  const layout = layoutOverview(items, links, { width: 360, height: 600 });
  assert.ok(Math.abs(layout.offsetX - (360 - layout.width * layout.scale) / 2) < 0.01);
  assert.ok(Math.abs(layout.offsetY - (600 - layout.height * layout.scale) / 2) < 0.01);
  const narrow = layoutOverview(items, links, { width: 40, height: 40 });
  assert.equal(narrow.offsetX, 0);
  assert.equal(narrow.offsetY, 0);
});

test("cards grow with the pane up to a maximum, rows with fewer nodes use the full row width, and narrow panes keep a floor", () => {
  const { items, links } = fixture();
  const card = (layout, id) => layout.boxes.find((box) => box.id === id).width;
  const roomy = layoutOverview(items, links, { width: 900, height: 600 });
  assert.equal(card(roomy, "scope"), overviewMetrics.card.maxWidth, "单节点的行最宽");
  assert.equal(card(roomy, "left"), overviewMetrics.card.maxWidth);
  const medium = layoutOverview(items, links, { width: 420, height: 600 });
  assert.ok(card(medium, "left") < card(medium, "join"), "并排两个节点的行比单节点的行窄一些");
  assert.equal(card(medium, "left"), card(medium, "right"), "同一行的卡片一样宽");
  const narrow = layoutOverview(items, links, { width: 360, height: 600 });
  assert.ok(card(narrow, "left") >= overviewMetrics.card.minWidth);
  assert.ok(card(narrow, "left") < card(medium, "left"), "窄栏里卡片随之收窄");
  assert.ok(narrow.width * narrow.scale <= 360.01, "最宽一行在缩放下限以内放得下");
  assert.ok(narrow.scale >= overviewMetrics.minScale);
  // 一行排到五个节点时已经窄于下限：不再挤，横向交给滚动。
  const five = [...items, ...["f1", "f2", "f3"].map((id) => ({ id }))];
  const wideRow = layoutOverview(five, [...links, ...["f1", "f2", "f3"].map((id) => ({ source: "scope", target: id }))], { width: 360, height: 600 });
  assert.equal(card(wideRow, "a"), overviewMetrics.card.minWidth);
  assert.ok(wideRow.width * wideRow.scale > 360);
  assert.equal(wideRow.offsetX, 0);
});

test("boxes never overlap and stay inside the content bounds at every size", () => {
  for (const [width, height] of [[360, 560], [480, 620], [1100, 620], [180, 180]]) {
    const layout = layoutOverview(fixture().items, fixture().links, { width, height });
    for (const [index, a] of layout.boxes.entries()) {
      assert.ok(a.x >= overviewMetrics.pad - 0.01 && a.x + a.width <= layout.width - overviewMetrics.pad + 0.01);
      assert.ok(a.y >= overviewMetrics.pad - 0.01 && a.y + a.height <= layout.height - overviewMetrics.pad + 0.01);
      for (const b of layout.boxes.slice(index + 1)) {
        const apart = a.x + a.width <= b.x + 0.01 || b.x + b.width <= a.x + 0.01 || a.y + a.height <= b.y + 0.01 || b.y + b.height <= a.y + 0.01;
        assert.ok(apart, `${a.id} 与 ${b.id} 重叠（${width}×${height}）`);
      }
    }
  }
});

test("adjacent rows connect straight through the gap; links that skip rows run along side lanes instead of over nodes", () => {
  const { items, links } = fixture();
  const layout = layoutOverview(items, links, { width: 360, height: 620 });
  const { trunks, edges } = routeOverview(layout, links);
  const box = (id) => layout.boxes.find((entry) => entry.id === id);
  const laneOf = (source) => layout.lanes.find((lane) => lane.source === source);
  const columnsLeft = Math.min(...layout.boxes.map((entry) => entry.x));
  const columnsRight = Math.max(...layout.boxes.map((entry) => entry.x + entry.width));
  assert.deepEqual([...new Set(layout.lanes.map((lane) => lane.source))].sort(), ["b", "c", "left", "right"], "只有跨行的依赖占用边道");
  assert.ok(laneOf("b").x < columnsLeft && laneOf("left").x < columnsLeft, "偏左的上游从左侧绕");
  assert.ok(laneOf("c").x > columnsRight && laneOf("right").x > columnsRight, "偏右的上游从右侧绕");
  // b → join 与 left → delivery 占用的行数区间有交集，同一侧不能叠在一条线上。
  assert.equal(Math.abs(laneOf("b").x - laneOf("left").x), overviewMetrics.lane.pitch);
  assert.equal(trunks.length, 4, "同一个上游的多条跨行依赖共用一条边道竖线");
  // 上游同时有跨行依赖时，它连到紧邻下一行的依赖照常直连，不被一起带走绕边道。
  const direct = samples(edges.find((edge) => edge.id === "left->join").path)[0];
  const left = box("left");
  assert.ok(Math.abs(direct.x - (left.x + left.width / 2)) < 0.3 && Math.abs(direct.y - (left.y + left.height)) < 0.3, "left → join 仍从 left 底部直接出发");
  assert.equal(trunks.find((trunk) => trunk.source === "left").path.match(/Q/g).length, 2, "边道只拐两个弯");
  // 边道从上游底部出发，竖线落在列外侧，一直通到最深的那个目标上方。
  const run = samples(trunks.find((trunk) => trunk.source === "left").path);
  const source = box("left");
  assert.ok(Math.abs(run[0].x - (source.x + source.width / 2)) < 0.3 && Math.abs(run[0].y - (source.y + source.height)) < 0.3);
  const vertical = run.filter((point) => Math.abs(point.x - laneOf("left").x) < 0.01).map((point) => point.y);
  assert.ok(Math.min(...vertical) > source.y + source.height && Math.abs(Math.max(...vertical) - layout.channels[8]) < 0.3);
  // 每条连线的终点落在目标顶边中点。
  for (const edge of edges) {
    const target = box(edge.target);
    const end = samples(edge.path).at(-1);
    assert.ok(Math.abs(end.x - (target.x + target.width / 2)) < 0.3 && Math.abs(end.y - target.y) < 0.3, `${edge.id} 的箭头没有落在目标顶部`);
  }
});

test("no wire crosses a node, whatever the pane size", () => {
  for (const [width, height] of [[360, 560], [480, 620], [1100, 620], [180, 180]]) {
    const { items, links } = fixture();
    const layout = layoutOverview(items, links, { width, height });
    const { trunks, edges } = routeOverview(layout, links);
    for (const path of [...trunks, ...edges]) {
      for (const point of samples(path.path)) {
        for (const box of layout.boxes) assert.ok(!inside(point, box), `${path.source} 的连线压到了 ${box} 上（${width}×${height}）`);
      }
    }
  }
});

test("branch labels sit beside the drop into the target, or on a long horizontal run", () => {
  const { items, links } = fixture();
  const layout = layoutOverview(items, links, { width: 1100, height: 700 });
  const { edges } = routeOverview(layout, links);
  const label = (id) => edges.find((edge) => edge.id === id).label;
  assert.equal(label("route->left").text, "成立");
  assert.equal(label("route->right").text, "不成立");
  const target = layout.boxes.find((box) => box.id === "left");
  const straight = layoutOverview(chain(2).items, [{ source: "n0", target: "n1", label: "成立" }], { width: 360, height: 400 });
  const [edge] = routeOverview(straight, [{ source: "n0", target: "n1", label: "成立" }]).edges;
  assert.equal(edge.label.anchor, "start", "竖直连线上的文字贴在线的右侧");
  assert.ok(Math.abs(edge.label.y - (straight.rows[0].y + straight.rows[0].height + straight.gap / 2)) < 0.01, "文字落在两行之间的通道里");
  assert.equal(routeOverview(layout, links).edges.find((edge) => edge.id === "scope->a").label, undefined, "没有分支名就不出文字");
  assert.ok(overviewLabelWidth("成立成立") > overviewLabelWidth("ml"), "全角字符按一个字宽估算");
});

test("channels that carry branch names keep room for the text even when everything else is compressed", () => {
  const { items, links } = fixture();
  const squeezed = layoutOverview(items, links, { width: 360, height: 300 });
  // 下一行顶部到这一行底部的距离，就是这一段连线的长度。
  const below = (layout, row) => layout.rows[row + 1].y - (layout.rows[row].y + layout.rows[row].height);
  // route 在第 4 行，它连出的两条分支带着分支名。
  assert.equal(squeezed.gap, overviewMetrics.gap.min);
  assert.ok(below(squeezed, 4) >= 20 - 0.01, "带分支名的通道保底留出文字高度");
  assert.ok(below(squeezed, 3) < below(squeezed, 4), "没有文字的通道照常压到下限");
  assert.ok(Math.abs(below(squeezed, 3) - overviewMetrics.gap.min) < 0.01);
  // 这份样本压到下限再缩到 0.85 是 448px，行距涨到上限是 849px：两者之间都应该正好装满。
  for (const height of [470, 640, 800]) {
    const fit = layoutOverview(items, links, { width: 360, height });
    assert.ok(Math.abs(fit.height * fit.scale - height) < 0.51, `通道保底不影响正好装满（${height}）`);
  }
});

test("lanes balance across both sides and never stack overlapping runs on one line", () => {
  // 同一行的四个上游各自跨过中间几行，占用的行数区间彼此重叠。
  const items = ["s", "a", "b", "c", "d", "m1", "t1", "t2", "t3", "t4"].map((id) => ({ id }));
  const links = [
    { source: "s", target: "a" }, { source: "s", target: "b" }, { source: "s", target: "c" }, { source: "s", target: "d" }, { source: "s", target: "m1" },
    { source: "m1", target: "t1" }, { source: "t1", target: "t2" }, { source: "t2", target: "t3" }, { source: "t3", target: "t4" },
    { source: "a", target: "t1" }, { source: "a", target: "t3" },
    { source: "b", target: "t2" },
    { source: "c", target: "t3" }, { source: "c", target: "t4" },
    { source: "d", target: "t4" },
  ];
  const layout = layoutOverview(items, links, { width: 700, height: 600 });
  const lanes = new Map(layout.lanes.map((lane) => [lane.source, lane.x]));
  const centre = (id) => { const box = layout.boxes.find((entry) => entry.id === id); return box.x + box.width / 2; };
  const side = (source) => (lanes.get(source) < centre("s") ? "left" : "right");
  assert.deepEqual(["a", "b", "c", "d"].map(side), ["left", "left", "right", "right"], "上游偏向哪一侧就从那一侧绕");
  assert.equal(new Set(lanes.values()).size, 4, "区间重叠的边道各自占一条线");
  assert.ok(lanes.get("b") < lanes.get("a") && lanes.get("c") > lanes.get("b") && lanes.get("d") > lanes.get("c"), "同侧后一条排在外面");
  // 边道占的宽度计入内容宽度：最宽一行仍要在缩放下限以内放得下。
  assert.ok(layout.width * layout.scale <= 700.01);
});

test("a lane is reused once the rows it served have been released", () => {
  const ids = ["s", "x", "m", "y", "n", "p", "q"];
  const items = ids.map((id) => ({ id }));
  const links = ids.slice(1).map((id, index) => ({ source: ids[index], target: id }));
  links.push({ source: "x", target: "n" }, { source: "n", target: "q" });
  const layout = layoutOverview(items, links, { width: 360, height: 600 });
  assert.equal(layout.lanes.length, 2);
  assert.equal(layout.lanes[0].x, layout.lanes[1].x, "前后衔接的两段共用同一条边道");
  // 分不出偏向时用占用少的一侧；两边一样空时固定走左侧，不让同一条线的位置来回跳。
  const centre = layout.boxes.find((box) => box.id === "s");
  assert.ok(layout.lanes.every((lane) => lane.x < centre.x + centre.width / 2));
});
