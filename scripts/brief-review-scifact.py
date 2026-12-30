"""Prepare a fixed 20-claim evaluation from the official SciFact data.tar.gz.

Read only the JSONL records, without extracting archive paths. No network access.
Run: python3 scripts/brief-review-scifact.py data.tar.gz > /tmp/claims.json
"""
import json
import sys
import tarfile

# Freeze selection before running the model. Preserve every cited document.
GROUPS = [
    ("原意一致", [397, 394, 766, 367]),
    ("方向与否定", [944, 765, 1370, 927]),
    ("数值", [22, 593, 1184, 854]),
    ("跨文献", [179, 597, 261, 873]),
    ("摘要未能判定", [13, 870, 945, 637]),
]


def prepare(archive):
    def read(name):
        with archive.extractfile(f"data/{name}.jsonl") as stream:
            yield from map(json.loads, stream)

    docs = {d["doc_id"]: d for d in read("corpus")}
    claims = {r["id"]: r for split in ("train", "dev") for r in read(f"claims_{split}")}
    cases = []
    for group, ids in GROUPS:
        for key in ids:
            row = claims[key]
            labels = {r["label"] for refs in row["evidence"].values() for r in refs}
            if len(labels) > 1:
                raise ValueError(f"Mixed labels for {key}")
            status = {"SUPPORT": "supported", "CONTRADICT": "contradicted",
                      None: "insufficient"}[next(iter(labels), None)]
            texts = [" ".join(docs[i]["abstract"]) for i in row["cited_doc_ids"]]
            cases.append([group, status, row["claim"], texts])
    return cases


if __name__ == "__main__":
    with tarfile.open(sys.argv[1], mode="r:gz") as data:
        json.dump(prepare(data), sys.stdout, ensure_ascii=False)
