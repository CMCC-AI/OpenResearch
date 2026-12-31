import { createContext } from "react";

export const MaterialNavigationContext = createContext<((id?: string) => void) | null>(null);

/** 当前研究计划登记时冻结的材料包清单；undefined 表示旧计划没有记录清单，不做范围判断。 */
export interface MaterialScope {
  registeredIds?: readonly string[];
}

export const MaterialScopeContext = createContext<MaterialScope | null>(null);
