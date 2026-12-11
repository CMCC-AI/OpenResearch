# MetaboAnalyst 人类通路参考库

这是程序默认本地通路后端使用的固定参考库，包含 `hsa.qs`、`compound_db.qs`、`manifest.json`。
文件从 `outputs/pathway_backend_acceptance_20261105/local_acceptance/library/` 中已验收的官方快照原样复制，
复制前已核对 SHA-256。来源 URL、原下载时间和文件哈希保留在 manifest 中。

本快照含 80 条人类通路、1,592 个唯一化合物及拓扑权重，不是 KEGG 全部人类通路。
提供方没有公布对应发布版本，`current` 是其下载库标签，不代表自动更新或最新 KEGG 数据。
分析运行不会自动更新这些文件；如需其他已固定快照，使用 `--library-dir`。

分析产物仍全部写入 `outputs/`。
