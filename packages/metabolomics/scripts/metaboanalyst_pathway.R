# MetaboAnalystR 适配脚本，仅在独立输出目录中运行。
# All project joins/cleaning/result audits are implemented in Python/pandas.
# Package/source references and tested contract are documented in README.md.
args <- commandArgs(trailingOnly = TRUE)
if (length(args) != 1L) stop("Usage: Rscript --vanilla metaboanalyst_pathway.R request.json")
if (!requireNamespace("jsonlite", quietly = TRUE)) stop("Install jsonlite and MetaboAnalystR first")
request <- jsonlite::fromJSON(args[[1]])
mode <- if (is.null(request$backend)) "local" else request$backend
report <- list(success = FALSE, backend = "MetaboAnalystR", schema_version = 1,
               organism = request$organism, library_version = request$library_version,
               execution_mode = mode, remote_database_snapshot = NULL,
               network_mode = if (mode == "local") "frozen_local_library" else "package_managed_remote_KEGG")

check_object <- function(value, step) {
  if (!is.list(value) || is.null(value$dataSet)) stop(paste("MetaboAnalystR failed at", step, paste(current.msg, collapse = "; ")))
  value
}
read_ids <- function(path) unique(scan(path, what = character(), quiet = TRUE))
write_json <- function(x, path) jsonlite::write_json(x, path, auto_unbox = TRUE, pretty = TRUE, null = "null")

run_analysis <- function() {
  if (!requireNamespace("MetaboAnalystR", quietly = TRUE)) stop("MetaboAnalystR is not installed")
  suppressPackageStartupMessages(library(MetaboAnalystR))
  # The package's AddErrMsg otherwise masks API failures with current.msg missing.
  assign("current.msg", character(), envir = .GlobalEnv)
  assign("err.vec", character(), envir = .GlobalEnv)
  report$package_version <<- as.character(packageVersion("MetaboAnalystR"))
  description <- packageDescription("MetaboAnalystR")
  report$package_commit <<- if (is.null(description$RemoteSha)) NULL else description$RemoteSha
  if (!is.null(request$expected_package_version) &&
      report$package_version != request$expected_package_version) stop("MetaboAnalystR version does not match request")
  capture.output(sessionInfo(), file = "r_session_info.txt")
  query <- read_ids(request$query_file)
  background <- read_ids(request$background_file)
  if (!all(grepl("^C[0-9]{5}$", c(query, background))) || !all(query %in% background)) stop("Invalid input ID sets")
  mSet <- check_object(InitDataObjects("conc", "pathora", FALSE), "InitDataObjects")
  mSet <- check_object(Setup.MapData(mSet, query), "Setup.MapData")
  mSet <- check_object(CrossReferencing(mSet, "kegg"), "CrossReferencing")
  mSet <- check_object(CreateMappingResultTable(mSet), "CreateMappingResultTable")
  mSet <- check_object(SetKEGG.PathLib(mSet, request$organism, request$library_version), "SetKEGG.PathLib")
  mSet <- check_object(Setup.KEGGReferenceMetabolome(mSet, request$background_file), "Setup.KEGGReferenceMetabolome")
  mSet <- check_object(SetMetabolomeFilter(mSet, TRUE), "SetMetabolomeFilter")
  accepted <- unique(as.character(mSet$dataSet$metabo.filter.kegg))
  if (!length(accepted) || !all(accepted %in% background)) stop("Invalid accepted background")
  writeLines(accepted, "background_accepted.txt")
  mapped <- GetFinalNameMap(mSet)
  write.csv(mapped, "query_mapping_raw.csv", row.names = FALSE)
  query.accepted <- unique(na.omit(as.character(mapped$kegg)))
  if (!all(query.accepted %in% query)) stop("Package unexpectedly changed query IDs")
  writeLines(query.accepted, "query_accepted.txt")
  if (length(intersect(query.accepted, accepted)) < 3L) {
    report$status <<- "insufficient_library_coverage"
    return(invisible(NULL))
  }
  lib <- NULL
  calculate <- CalculateOraScore
  if (mode == "local") {
    lib <- MetaboAnalystR:::ov_qs_read(request$library_file)
    required <- c("mset.list", "rbc.list", "path.ids")
    if (!all(required %in% names(lib))) stop("Unsupported MetaboAnalyst library structure")
    if (!all(grepl(paste0("^", request$organism, "[0-9]{5}$"), names(lib$mset.list)))) stop("Library organism mismatch")
    # Run the installed package's unchanged calculation body in its library context.
    # Scope the web/local dispatch flag to this function only; do not alter the
    # installed namespace, global mode, mapping functions, or statistical method.
    context <- new.env(parent = environment(calculate))
    context$.on.public.web <- TRUE
    context$current.kegglib <- lib
    environment(calculate) <- context
    all.members <- do.call(rbind, lapply(names(lib$mset.list), function(id) {
      members <- unique(as.character(unname(lib$mset.list[[id]])))
      label <- names(lib$path.ids)[match(id, as.character(lib$path.ids))]
      data.frame(pathway_id = id, pathway_name = label, kegg_id = members,
                 node_importance = unname(lib$rbc.list[[id]][members]), stringsAsFactors = FALSE)
    }))
    write.csv(all.members, "library_membership.csv", row.names = FALSE)
  } else if (mode != "api") {
    stop("Unknown backend mode")
  }
  mSet <- check_object(calculate(mSet, "rbc", "hyperg"), "CalculateOraScore")
  saveRDS(mSet, "mSet_result.rds")
  # These are the ACTUAL sets used by CalculateOraScore after filtering. Do not
  # reconstruct them from a different library download or invent remote results.
  sets <- mSet$analSet$ora.filtered.mset
  if (is.null(sets) || !length(sets) || is.null(names(sets))) {
    stop("Backend contract: full ora.filtered.mset missing; cannot audit the universe/BH family")
  }
  mat <- mSet$analSet$ora.mat
  required <- c("Total", "Expected", "Hits", "Raw p", "FDR", "Impact")
  if (is.null(mat) || !all(required %in% colnames(mat)) || is.null(rownames(mat))) stop("Backend contract: invalid ora.mat")
  # Names are optional labels; stable pathway IDs remain the join key.
  path.names <- setNames(names(sets), names(sets))
  if (is.null(lib) && exists("current.kegglib", envir = .GlobalEnv, inherits = FALSE)) {
    lib <- get("current.kegglib", envir = .GlobalEnv)
  }
  if (!is.null(lib)) {
    labels <- names(lib$path.ids)[match(names(sets), as.character(lib$path.ids))]
    known <- !is.na(labels) & nzchar(labels)
    path.names[known] <- labels[known]
  }
  membership <- do.call(rbind, lapply(names(sets), function(id) {
    members <- unique(as.character(unname(sets[[id]])))
    data.frame(pathway_id = rep(id, length(members)), pathway_name = rep(path.names[[id]], length(members)),
               kegg_id = members, stringsAsFactors = FALSE)
  }))
  write.csv(membership, "pathway_membership.csv", row.names = FALSE)
  result <- data.frame(pathway_id = rownames(mat), pathway_size = mat[, "Total"],
                       hits = mat[, "Hits"], expected_hits = mat[, "Expected"],
                       p_value = mat[, "Raw p"], pathway_fdr_bh = mat[, "FDR"],
                       impact = mat[, "Impact"], stringsAsFactors = FALSE)
  write.csv(result, "ora_results.csv", row.names = FALSE)
  report$status <<- "completed"
  report$messages <<- mSet$msgSet
  report$background_filter_enabled <<- isTRUE(mSet$dataSet$use.metabo.filter)
  report$effective_background_count <<- length(unique(membership$kegg_id))
  report$tested_pathway_count <<- length(sets)
}

exit.code <- tryCatch({
  run_analysis()
  report$success <- TRUE
  0L
}, error = function(error) {
  report$error <<- conditionMessage(error)
  message(report$error)
  1L
})
write_json(report, "backend_report.json")
quit(save = "no", status = exit.code)
