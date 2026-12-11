from pathlib import Path

import pandas as pd


PROJECT_ROOT = Path(__file__).resolve().parents[1]

SOURCE_CSV = PROJECT_ROOT / "database" / "metorigindb_database.csv"
TARGET_EXCEL = PROJECT_ROOT / "database" / "data2.xlsx"
OUTPUT_EXCEL = PROJECT_ROOT / "outputs" / "my_metabolites_with_origin2.xlsx"


ORIGIN_COLUMNS = [
    "Compound_name",
    "from_plant",
    "from_which_plant",
    "from_animal",
    "from_which_animal",
    "from_environment",
    "from_which_environment",
    "from_drug",
    "from_which_drug",
    "from_food",
    "from_which_food",
]


def read_csv_with_encoding(file_path: Path) -> pd.DataFrame:
    """
    尝试使用常见编码读取 CSV 文件。
    """
    encodings = ["utf-8-sig", "utf-8", "gbk", "gb18030"]

    for encoding in encodings:
        try:
            dataframe = pd.read_csv(
                file_path,
                encoding=encoding,
                low_memory=False,
            )
            print(f"CSV 文件读取成功，编码：{encoding}")
            return dataframe
        except UnicodeDecodeError:
            continue

    raise UnicodeDecodeError(
        "unknown",
        b"",
        0,
        1,
        f"无法识别 CSV 文件编码：{file_path}",
    )


def find_column(
    dataframe: pd.DataFrame,
    candidate_names: list[str],
    file_description: str,
) -> str:
    """
    忽略大小写查找列名，同时兼容 InChIKey 和 InChlKey 两种拼写。
    """
    column_mapping = {
        str(column).strip().lower(): column
        for column in dataframe.columns
    }

    for candidate in candidate_names:
        candidate_lower = candidate.strip().lower()

        if candidate_lower in column_mapping:
            return column_mapping[candidate_lower]

    raise KeyError(
        f"{file_description}中没有找到以下任一字段：{candidate_names}\n"
        f"实际字段为：{list(dataframe.columns)}"
    )


def normalize_inchikey(series: pd.Series) -> pd.Series:
    """
    标准化 InChIKey：
    1. 转换为字符串类型
    2. 删除首尾空格
    3. 转换为大写
    4. 将空字符串转换为空值
    """
    normalized = (
        series.astype("string")
        .str.strip()
        .str.upper()
    )

    return normalized.replace(
        {
            "": pd.NA,
            "NAN": pd.NA,
            "NONE": pd.NA,
            "<NA>": pd.NA,
        }
    )


def combine_unique_values(series: pd.Series):
    """
    当数据库中一个 InChIKey 对应多条记录时，
    将非空且不重复的内容使用 '; ' 合并。
    """
    unique_values = []
    seen = set()

    for value in series:
        if pd.isna(value):
            continue

        text = str(value).strip()

        if not text or text.lower() in {"nan", "none", "<na>"}:
            continue

        if text not in seen:
            seen.add(text)
            unique_values.append(text)

    if not unique_values:
        return pd.NA

    return "; ".join(unique_values)


def main():
    # --------------------------------------------------------
    # 1. 检查输入文件
    # --------------------------------------------------------
    if not SOURCE_CSV.exists():
        raise FileNotFoundError(
            f"没有找到数据库文件：{SOURCE_CSV}"
        )

    if not TARGET_EXCEL.exists():
        raise FileNotFoundError(
            f"没有找到代谢物文件：{TARGET_EXCEL}"
        )

    # --------------------------------------------------------
    # 2. 读取文件
    # --------------------------------------------------------
    print(f"正在读取数据库：{SOURCE_CSV}")
    source_df = read_csv_with_encoding(SOURCE_CSV)

    print(f"正在读取代谢物表：{TARGET_EXCEL}")
    target_df = pd.read_excel(
        TARGET_EXCEL,
        engine="openpyxl",
    )

    # 清理列名首尾空格
    source_df.columns = [
        str(column).strip()
        for column in source_df.columns
    ]

    target_df.columns = [
        str(column).strip()
        for column in target_df.columns
    ]

    # --------------------------------------------------------
    # 3. 自动识别 InChIKey 列
    # CSV 中预期为 InChlKey，Excel 中预期为 InChIKey
    # 同时兼容两种拼写
    # --------------------------------------------------------
    source_key_column = find_column(
        source_df,
        ["INCHIKEY_ID_all"],
        "metorigindb_database.csv",
    )

    target_key_column = find_column(
        target_df,
        ["InChIKey"],
        "my_metabolites.xlsx",
    )

    print(f"CSV 匹配字段：{source_key_column}")
    print(f"Excel 匹配字段：{target_key_column}")

    # --------------------------------------------------------
    # 4. 检查需要合并的来源字段
    # --------------------------------------------------------
    missing_columns = [
        column
        for column in ORIGIN_COLUMNS
        if column not in source_df.columns
    ]

    if missing_columns:
        raise KeyError(
            "metorigindb_database.csv 中缺少以下字段：\n"
            + "\n".join(missing_columns)
        )

    # --------------------------------------------------------
    # 5. 标准化 InChIKey
    # 使用临时字段进行匹配，不修改原始 InChIKey 内容
    # --------------------------------------------------------
    match_key = "__normalized_inchikey__"

    source_df[match_key] = normalize_inchikey(
        source_df[source_key_column]
    )

    target_df[match_key] = normalize_inchikey(
        target_df[target_key_column]
    )

    # 删除数据库中 InChIKey 为空的记录
    source_df = source_df[
        source_df[match_key].notna()
    ].copy()

    # --------------------------------------------------------
    # 6. 处理数据库中重复的 InChIKey
    #
    # 如果一个 InChIKey 在数据库中出现多次，
    # 将对应字段的不同值使用 "; " 合并，
    # 避免 Excel 行数因为一对多匹配而增加
    # --------------------------------------------------------
    source_for_merge = source_df[
        [match_key] + ORIGIN_COLUMNS
    ].copy()

    source_aggregated = (
        source_for_merge
        .groupby(
            match_key,
            as_index=False,
            dropna=False,
        )
        .agg(
            {
                column: combine_unique_values
                for column in ORIGIN_COLUMNS
            }
        )
    )

    print(
        f"数据库有效记录数：{len(source_df)}，"
        f"唯一 InChIKey 数量：{len(source_aggregated)}"
    )

    # --------------------------------------------------------
    # 7. 避免重复运行脚本时产生重复字段
    # 如果目标表已经存在来源字段，先删除旧字段
    # --------------------------------------------------------
    existing_origin_columns = [
        column
        for column in ORIGIN_COLUMNS
        if column in target_df.columns
    ]

    if existing_origin_columns:
        print(
            "目标表中已经存在来源字段，将替换旧字段："
            f"{existing_origin_columns}"
        )
        target_df = target_df.drop(
            columns=existing_origin_columns
        )

    # --------------------------------------------------------
    # 8. 合并数据
    # how="left" 可以保持 my_metabolites.xlsx 原有全部记录
    # sort=False 可以保持原始行顺序
    # --------------------------------------------------------
    merged_df = target_df.merge(
        source_aggregated,
        on=match_key,
        how="left",
        sort=False,
        validate="many_to_one",
    )

    # --------------------------------------------------------
    # 9. 将新增来源字段移动到 InChIKey 左侧
    # --------------------------------------------------------
    merged_df = merged_df.drop(columns=[match_key])

    current_columns = list(merged_df.columns)

    # 先从当前位置移除新增字段
    for column in ORIGIN_COLUMNS:
        current_columns.remove(column)

    # 查找 Excel 原始 InChIKey 列的位置
    inchikey_position = current_columns.index(
        target_key_column
    )

    # 在 InChIKey 左侧插入来源字段
    final_columns = (
        current_columns[:inchikey_position]
        + ORIGIN_COLUMNS
        + current_columns[inchikey_position:]
    )

    merged_df = merged_df[final_columns]

    # --------------------------------------------------------
    # 10. 统计匹配结果
    # 只要任意一个来源字段非空，就视为匹配成功
    # --------------------------------------------------------
    matched_mask = merged_df[ORIGIN_COLUMNS].notna().any(axis=1)

    matched_count = int(matched_mask.sum())
    unmatched_count = int((~matched_mask).sum())
    total_count = len(merged_df)

    # --------------------------------------------------------
    # 11. 保存结果
    # --------------------------------------------------------
    OUTPUT_EXCEL.parent.mkdir(
        parents=True,
        exist_ok=True,
    )

    merged_df.to_excel(
        OUTPUT_EXCEL,
        index=False,
        engine="openpyxl",
    )

    print("\n数据合并完成")
    print(f"Excel 总记录数：{total_count}")
    print(f"成功匹配记录数：{matched_count}")
    print(f"未匹配记录数：{unmatched_count}")
    print(f"输出文件：{OUTPUT_EXCEL}")


if __name__ == "__main__":
    main()
