import { m } from "../paraglide/messages.js";
import { landingAsset } from "./landingAssets";

export function WorkflowJourney({ onOpen }: { onOpen: () => void }) {
  return (
    <figure className="doubao-showcase-frame workflow-journey-art">
      <button
        className="workflow-journey-zoom"
        type="button"
        aria-label={m.landing_workflow_zoom_aria()}
        onClick={onOpen}
      >
        <img
          src={landingAsset("workflow-journey-1440.webp")}
          srcSet={`${landingAsset("workflow-journey-760.webp")} 760w, ${landingAsset("workflow-journey-1440.webp")} 1440w`}
          sizes="(max-width: 760px) 94vw, (max-width: 1000px) 62vw, 850px"
          width="1440"
          height="1056"
          alt={m.landing_workflow_alt()}
          loading="lazy"
          decoding="async"
        />
        <span className="workflow-journey-zoom-label">{m.landing_workflow_zoom_label()}</span>
      </button>
    </figure>
  );
}
