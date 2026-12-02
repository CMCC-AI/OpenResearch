import { landingAsset } from "./landingAssets";

export function WorkflowJourney({ onOpen }: { onOpen: () => void }) {
  return (
    <figure className="doubao-showcase-frame workflow-journey-art">
      <button className="workflow-journey-zoom" type="button" aria-label="放大查看科研全流程图" onClick={onOpen}>
        <img
        src={landingAsset("workflow-journey-1440.webp")}
        srcSet={`${landingAsset("workflow-journey-760.webp")} 760w, ${landingAsset("workflow-journey-1440.webp")} 1440w`}
        sizes="(max-width: 760px) 94vw, (max-width: 1000px) 62vw, 850px"
        width="1440"
        height="1056"
        alt="科研全流程：01 发现与理解（论文发现、文献精读、文献综述）；02 构思与定义（Idea 澄清、新颖性检查、假设形成）；03 方法与实验设计（方法设计、实验设计、指标与基线）；04 实现与验证（论文复现、实验执行、失败诊断）；05 分析与表达（结果分析、科研绘图、论文写作）。箭头从左向右推进，再向下回转，串联五大阶段。"
        loading="lazy"
        decoding="async"
        />
        <span className="workflow-journey-zoom-label">放大查看完整流程 ↗</span>
      </button>
    </figure>
  );
}
