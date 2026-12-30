import { useState, type CSSProperties } from "react";
import { m } from "../paraglide/messages.js";
import { getLandingContent } from "./landingContent";
import { landingAsset } from "./landingAssets";

export function AnthropicInsightsSection() {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const { topics, footnote } = getLandingContent().anthropicInsights;
  const active = topics[selectedIndex] ?? topics[0];

  return (
    <section
      className="section insights-section"
      id="insights"
      aria-labelledby="insights-title"
    >
      <div className="section-heading">
        <p className="eyebrow">AI FOR SCIENCE INSIGHTS</p>
        <h2 id="insights-title">{m.landing_insights_title()}</h2>
        <p className="section-description">{m.landing_insights_desc()}</p>
      </div>

      <div className="insights-open-layout">
        <figure
          className="insights-open-chart"
          aria-labelledby="insights-chart-caption"
        >
          <figcaption id="insights-chart-caption" className="insights-chart-caption">
            <strong>{m.landing_insights_chart_title()}</strong>
            <span>{m.landing_insights_chart_sub()}</span>
          </figcaption>

          <div
            className="insights-plot"
            role="group"
            aria-label={m.landing_insights_plot_aria()}
          >
            <div className="insights-gridlines" aria-hidden="true">
              <span>40%</span>
              <span>20%</span>
              <span>0%</span>
            </div>
            <div className="insights-columns">
              {topics.map((topic, index) => {
                const heightPct = Math.round((topic.share / 40) * 100);
                const isSelected = index === selectedIndex;
                return (
                  <div className="insights-column" key={topic.id}>
                    <div className="insights-bar-space">
                      <button
                        type="button"
                        className={`insights-vbar bar-${index}`}
                        style={{ "--bar-height": `${heightPct}%` } as CSSProperties}
                        aria-pressed={isSelected}
                        aria-label={`${topic.label} ${topic.share.toFixed(1)}%`}
                        onClick={() => setSelectedIndex(index)}
                        onMouseEnter={() => setSelectedIndex(index)}
                      >
                        <strong>
                          {topic.share.toFixed(1)}
                          <span>%</span>
                        </strong>
                      </button>
                    </div>
                    <span className="insights-xlabel">{topic.label}</span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="insights-chart-detail" role="status" aria-live="polite">
            <strong>
              {active.label} · {active.share.toFixed(1)}%
            </strong>
            <span>{active.note}</span>
          </div>
        </figure>

        <figure className="insights-artwork-frame">
          <img
            src={landingAsset("insights-capabilities-1280.webp")}
            srcSet={`${landingAsset("insights-capabilities-760.webp")} 760w, ${landingAsset("insights-capabilities-1280.webp")} 1280w`}
            sizes="(max-width: 960px) 92vw, 560px"
            width="1280"
            height="956"
            alt={m.landing_insights_art_alt()}
            loading="lazy"
            decoding="async"
          />
        </figure>
      </div>

      <p className="insights-footnote">{footnote}</p>
    </section>
  );
}
