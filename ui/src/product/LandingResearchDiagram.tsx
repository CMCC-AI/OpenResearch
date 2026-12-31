import { m } from "../paraglide/messages.js";
import { landingAsset } from "./landingAssets";

const diagrams = [
  { name: "harness", alt: m.landing_diagram_harness_alt },
  { name: "feedback", alt: m.landing_diagram_feedback_alt },
  { name: "collaboration", alt: m.landing_diagram_collab_alt },
  { name: "evidence", alt: m.landing_diagram_evidence_alt },
];

export function ResearchDiagram({ selected }: { selected: number }) {
  const { name, alt } = diagrams[selected];
  return (
    <img
      key={name}
      className="advantage-art restored-art"
      src={landingAsset(`advantage-${name}-labeled-1280.webp`)}
      srcSet={`${landingAsset(`advantage-${name}-labeled-640.webp`)} 640w, ${landingAsset(`advantage-${name}-labeled-1280.webp`)} 1280w`}
      sizes="(max-width:760px) 92vw, 65vw"
      width="1536"
      height="1024"
      alt={alt()}
      loading="lazy"
      decoding="async"
    />
  );
}
