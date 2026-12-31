import { useState, type CSSProperties } from "react";
import { ArrowUpRight } from "lucide-react";
import { m } from "../paraglide/messages.js";
import {
  benchmarkComparison,
  benchmarkProducts,
  getBenchmarkFieldNotes,
  getBenchmarkFields,
} from "./benchmarkResults";

export function BenchmarkComparison() {
  const benchmarkFields = getBenchmarkFields();
  const benchmarkFieldNotes = getBenchmarkFieldNotes();
  const [visibleProducts, setVisibleProducts] = useState<string[]>(benchmarkProducts.map(row => row.name));
  const [selection, setSelection] = useState<{ product: number; field: number } | null>(null);
  const selected = selection ? benchmarkProducts[selection.product] : null;
  const toggleProduct = (name: string) => {
    setVisibleProducts(current => current.includes(name) ? current.length === 1 ? current : current.filter(item => item !== name) : [...current, name]);
    setSelection(null);
  };
  return (
    <section className="section benchmark-comparison" id="benchmark" aria-labelledby="benchmark-title">
      <div className="benchmark-comparison-top">
        <div className="benchmark-copy">
          <span className="eyebrow">RESEARCH, PUT TO THE TEST</span>
          <p className="benchmark-name">ResearchClawBench</p>
          <h2 id="benchmark-title">{m.landing_bench_title_1()}<br />{m.landing_bench_title_2()}</h2>
          <p className="benchmark-lead">{m.landing_bench_lead_1()}<br />{m.landing_bench_lead_2()}<br />{m.landing_bench_lead_3()}</p>
          <a className="benchmark-source" href="https://internscience.github.io/ResearchClawBench-Home/" target="_blank" rel="noreferrer">{m.landing_bench_source()} <ArrowUpRight size={15} /></a>
        </div>
        <figure className="benchmark-chart" aria-labelledby="benchmark-chart-title">
          <figcaption>
            <h3 id="benchmark-chart-title">{m.landing_bench_chart_title()}</h3>
            <div className="benchmark-legend" aria-label={m.landing_bench_legend_aria()}>
              {benchmarkProducts.map((product, index) => (
                <button type="button" key={product.name} aria-pressed={visibleProducts.includes(product.name)} onClick={() => toggleProduct(product.name)}>
                  <i className={`benchmark-swatch product-${index}`} />{product.name}
                </button>
              ))}
            </div>
          </figcaption>
          <div className="benchmark-plot" role="group" aria-label={m.landing_bench_plot_aria()}>
            <div className="benchmark-grid" aria-hidden="true"><span>100</span><span>50</span><span>0</span></div>
            <div className="benchmark-columns">
              {benchmarkFields.map((field, fieldIndex) => (
                <div className="benchmark-column" key={fieldIndex}>
                  <div className="benchmark-bar-space">
                    {benchmarkProducts.map((product, productIndex) => visibleProducts.includes(product.name) && (
                      <button
                        type="button"
                        key={product.name}
                        className={`benchmark-bar product-${productIndex}`}
                        style={{ "--bar-height": `${product.values[fieldIndex]}%` } as CSSProperties}
                        aria-label={`${field} · ${product.name} · ${m.landing_bench_relative_score()} ${product.values[fieldIndex].toFixed(1)}`}
                        aria-pressed={selection?.product === productIndex && selection.field === fieldIndex}
                        title={`${product.name} | ${field}: ${product.values[fieldIndex].toFixed(1)}`}
                        onClick={() => setSelection({ product: productIndex, field: fieldIndex })}
                      >
                        <span className="benchmark-tooltip">{product.name}<strong>{product.values[fieldIndex].toFixed(1)}</strong></span>
                      </button>
                    ))}
                  </div>
                  <span className="benchmark-product">{field}</span>
                </div>
              ))}
            </div>
          </div>
          <p className="benchmark-chart-note">{m.landing_bench_note()}</p>
          <div className="benchmark-selection" role="status" aria-live="polite">
            {selection && selected ? (
              <>
                <strong><i className={`benchmark-swatch product-${selection.product}`} />{selected.name} · {benchmarkFields[selection.field]}<span>{selected.values[selection.field].toFixed(1)}</span></strong>
                <p>{benchmarkFieldNotes[selection.field]}</p>
              </>
            ) : (
              <>
                <strong>{m.landing_bench_empty_title()}</strong>
                <p>{m.landing_bench_empty_desc()}</p>
              </>
            )}
          </div>
        </figure>
      </div>
      <div className="benchmark-overall">
        <div className="benchmark-overall-label"><strong>{m.landing_bench_overall_title()}</strong><span>{m.landing_bench_overall_desc()}</span></div>
        {benchmarkComparison.map(row => (
          <div className="benchmark-metric" key={row.name}><span>vs {row.name}</span><strong>+{row.uplift.toFixed(1)}<small>%</small></strong></div>
        ))}
      </div>
    </section>
  );
}
