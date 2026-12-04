//! Independent literature retrieval primitives for the main agent.

use crate::client::{
    discover_core, discover_crossref, discover_dblp, discover_europepmc, discover_huggingface,
    discover_openalex, discover_papers_by_embedding, discover_papers_by_keyword,
    discover_pubmed_with_feedback, discover_semanticscholar, discover_unpaywall,
    HuggingFaceDiscoveryOptions, LitDiscoveryOptions, LitHit, OpenAlexDiscoveryOptions,
    PaperDiscoveryOptions, PubmedDiscoveryOptions, SemanticScholarDiscoveryOptions,
    BIORXIV_SOURCE_ID,
};
use crate::error::{anyhow, Result};
use crate::LitSource;

pub async fn run(args: crate::DiscoverArgs) -> Result<()> {
    let disabled = crate::config::disabled_lit_sources();
    let results: Vec<LitHit> = match args.command {
        crate::DiscoverCommand::Keyword(args) => {
            ensure_source_enabled(LitSource::Alphaxiv, &disabled)?;
            discover_papers_by_keyword(&args.query, alphaxiv_options(&args))
                .await?
                .into_iter()
                .take(args.limit as usize)
                .map(LitHit::from)
                .collect()
        }
        crate::DiscoverCommand::Embedding(args) => {
            ensure_source_enabled(LitSource::Alphaxiv, &disabled)?;
            discover_papers_by_embedding(&args.query, alphaxiv_options(&args))
                .await?
                .into_iter()
                .take(args.limit as usize)
                .map(LitHit::from)
                .collect()
        }
        crate::DiscoverCommand::Openalex(args) => {
            ensure_source_enabled(LitSource::Openalex, &disabled)?;
            discover_openalex(&args.query, openalex_options(&args, None)).await?
        }
        crate::DiscoverCommand::Biorxiv(args) => {
            ensure_source_enabled(LitSource::Biorxiv, &disabled)?;
            discover_openalex(
                &args.query,
                openalex_options(&args, Some(BIORXIV_SOURCE_ID)),
            )
            .await?
        }
        crate::DiscoverCommand::Pubmed(args) => {
            ensure_source_enabled(LitSource::Pubmed, &disabled)?;
            let (hits, feedback) =
                discover_pubmed_with_feedback(&args.query, pubmed_options(&args)).await?;
            for line in feedback {
                eprintln!("{line}");
            }
            hits
        }
        crate::DiscoverCommand::Semanticscholar(args) => {
            ensure_source_enabled(LitSource::Semanticscholar, &disabled)?;
            discover_semanticscholar(&args.query, semanticscholar_options(&args)).await?
        }
        crate::DiscoverCommand::Huggingface(args) => {
            ensure_source_enabled(LitSource::Huggingface, &disabled)?;
            discover_huggingface(&args.query, huggingface_options(&args)).await?
        }
        crate::DiscoverCommand::Europepmc(args) => {
            ensure_source_enabled(LitSource::Europepmc, &disabled)?;
            discover_europepmc(&args.query, lit_options(&args)).await?
        }
        crate::DiscoverCommand::Dblp(args) => {
            ensure_source_enabled(LitSource::Dblp, &disabled)?;
            discover_dblp(&args.query, lit_options(&args)).await?
        }
        crate::DiscoverCommand::Crossref(args) => {
            ensure_source_enabled(LitSource::Crossref, &disabled)?;
            discover_crossref(&args.query, lit_options(&args)).await?
        }
        crate::DiscoverCommand::Core(args) => {
            ensure_source_enabled(LitSource::Core, &disabled)?;
            discover_core(&args.query, lit_options(&args)).await?
        }
        crate::DiscoverCommand::Unpaywall(args) => {
            ensure_source_enabled(LitSource::Unpaywall, &disabled)?;
            discover_unpaywall(&args.query, lit_options(&args)).await?
        }
    };

    println!("{}", serde_json::to_string_pretty(&results)?);
    Ok(())
}

fn alphaxiv_options(args: &crate::DiscoverySearchArgs) -> PaperDiscoveryOptions<'_> {
    PaperDiscoveryOptions {
        published_after: args.published_after.as_deref(),
        published_before: args.published_before.as_deref(),
        prioritize: args.prioritize.as_str(),
    }
}

fn openalex_options<'a>(
    args: &'a crate::DiscoverySearchArgs,
    source_filter: Option<&'a str>,
) -> OpenAlexDiscoveryOptions<'a> {
    OpenAlexDiscoveryOptions {
        limit: args.limit,
        published_after: args.published_after.as_deref(),
        published_before: args.published_before.as_deref(),
        prioritize: args.prioritize.as_str(),
        source_filter,
    }
}

fn pubmed_options(args: &crate::DiscoverySearchArgs) -> PubmedDiscoveryOptions<'_> {
    PubmedDiscoveryOptions {
        limit: args.limit,
        published_after: args.published_after.as_deref(),
        published_before: args.published_before.as_deref(),
        prioritize: args.prioritize.as_str(),
    }
}

fn semanticscholar_options(
    args: &crate::DiscoverySearchArgs,
) -> SemanticScholarDiscoveryOptions<'_> {
    SemanticScholarDiscoveryOptions {
        limit: args.limit,
        published_after: args.published_after.as_deref(),
        published_before: args.published_before.as_deref(),
        prioritize: args.prioritize.as_str(),
    }
}

fn huggingface_options(args: &crate::DiscoverySearchArgs) -> HuggingFaceDiscoveryOptions<'_> {
    HuggingFaceDiscoveryOptions {
        limit: args.limit,
        published_after: args.published_after.as_deref(),
        published_before: args.published_before.as_deref(),
        prioritize: args.prioritize.as_str(),
    }
}

fn lit_options(args: &crate::DiscoverySearchArgs) -> LitDiscoveryOptions<'_> {
    LitDiscoveryOptions {
        limit: args.limit,
        published_after: args.published_after.as_deref(),
        published_before: args.published_before.as_deref(),
        prioritize: args.prioritize.as_str(),
    }
}

fn ensure_source_enabled(source: LitSource, disabled: &[String]) -> Result<()> {
    if disabled.iter().any(|disabled| disabled == source.as_str()) {
        return Err(anyhow!(
            "{} is disabled by your OpenResearch literature-source configuration. Re-enable it to discover {} papers.",
            source.display_name(),
            source.display_name(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::ensure_source_enabled;
    use crate::LitSource;

    #[test]
    fn respects_disabled_discovery_source() {
        let error = ensure_source_enabled(LitSource::Alphaxiv, &["alphaxiv".to_string()])
            .expect_err("disabled alphaXiv should reject retrieval");
        assert!(error.to_string().contains("alphaXiv is disabled"));
        let error = ensure_source_enabled(LitSource::Biorxiv, &["biorxiv".to_string()])
            .expect_err("disabled bioRxiv should reject retrieval");
        assert!(error.to_string().contains("bioRxiv is disabled"));
        let error = ensure_source_enabled(LitSource::Pubmed, &["pubmed".to_string()])
            .expect_err("disabled PubMed should reject retrieval");
        assert!(error.to_string().contains("PubMed is disabled"));
        let error =
            ensure_source_enabled(LitSource::Semanticscholar, &["semanticscholar".to_string()])
                .expect_err("disabled Semantic Scholar should reject retrieval");
        assert!(error.to_string().contains("Semantic Scholar is disabled"));
        let error = ensure_source_enabled(LitSource::Huggingface, &["huggingface".to_string()])
            .expect_err("disabled HF Papers should reject retrieval");
        assert!(error.to_string().contains("HF Papers is disabled"));
        for (source, name) in [
            (LitSource::Europepmc, "Europe PMC"),
            (LitSource::Dblp, "DBLP"),
            (LitSource::Crossref, "Crossref"),
            (LitSource::Core, "CORE"),
            (LitSource::Unpaywall, "Unpaywall"),
        ] {
            let error = ensure_source_enabled(source, &[source.as_str().to_string()])
                .expect_err("disabled source should reject retrieval");
            assert!(error.to_string().contains(&format!("{name} is disabled")));
        }
        ensure_source_enabled(LitSource::Openalex, &[])
            .expect("enabled OpenAlex should permit retrieval");
    }
}
