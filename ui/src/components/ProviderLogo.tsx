import { useId } from "react";
import { m } from "../paraglide/messages.js";
import type { HarnessModel } from "../api";
import { cn } from "./ui/cn";

export type ProviderKey =
  | "jiutian"
  | "moonshot"
  | "deepseek"
  | "openai"
  | "anthropic"
  | "zhipuai"
  | "dashscope"
  | "google"
  | "openrouter"
  | "siliconflow"
  | "opencode"
  | "local"
  | "other";

export interface ProviderMeta {
  key: ProviderKey;
  groupId: string;
  label: string;
}

const PROVIDER_META: Record<ProviderKey, Omit<ProviderMeta, "groupId">> = {
  jiutian: { key: "jiutian", get label() { return m.provider_jiutian(); } },
  moonshot: { key: "moonshot", label: "Kimi / Moonshot" },
  deepseek: { key: "deepseek", label: "DeepSeek" },
  openai: { key: "openai", label: "OpenAI" },
  anthropic: { key: "anthropic", label: "Anthropic" },
  zhipuai: { key: "zhipuai", get label() { return m.provider_zhipuai(); } },
  dashscope: { key: "dashscope", get label() { return m.provider_dashscope(); } },
  google: { key: "google", label: "Google Gemini" },
  openrouter: { key: "openrouter", label: "OpenRouter" },
  siliconflow: { key: "siliconflow", get label() { return m.provider_siliconflow(); } },
  opencode: { key: "opencode", get label() { return m.provider_free_models(); } },
  local: { key: "local", get label() { return m.provider_local_models(); } },
  other: { key: "other", get label() { return m.provider_other_models(); } },
};

function normalizeProviderKey(rawProvider: string, modelId: string, displayName?: string): ProviderKey {
  const p = rawProvider.toLowerCase();
  const id = modelId.toLowerCase();
  const name = displayName?.toLowerCase() ?? "";
  if (p.startsWith("orx-local-") || id.startsWith("orx-local-")) return "local";
  if (p === "jt236b" || p === "jiutian" || p.includes("jiutian")) return "jiutian";
  if (p.startsWith("moonshot") || p.includes("kimi")) return "moonshot";
  if (p.includes("deepseek")) return "deepseek";
  if (p === "openai" || p.startsWith("openai-")) return "openai";
  if (p === "anthropic" || p.startsWith("claude")) return "anthropic";
  if (p.startsWith("zhipu") || p === "glm") return "zhipuai";
  if (p === "dashscope" || p.includes("qwen") || p.includes("alibaba")) return "dashscope";
  if (p === "google" || p.includes("gemini")) return "google";
  if (p === "openrouter") return "openrouter";
  if (p === "siliconflow") return "siliconflow";
  if (p === "opencode") return "opencode";
  if (id.includes("deepseek") || name.includes("deepseek")) return "deepseek";
  return "other";
}

function prettifyProviderId(rawProvider: string): string {
  if (!rawProvider) return PROVIDER_META.other.label;
  return rawProvider
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function resolveModelProvider(modelId: string, displayName?: string): ProviderMeta {
  const slashIndex = modelId.indexOf("/");
  const rawProvider = slashIndex > 0 ? modelId.slice(0, slashIndex) : "";
  const key = normalizeProviderKey(rawProvider, modelId, displayName);
  if (key === "other" && rawProvider) {
    return {
      key: "other",
      groupId: `other:${rawProvider.toLowerCase()}`,
      label: prettifyProviderId(rawProvider),
    };
  }
  const meta = PROVIDER_META[key];
  return { ...meta, groupId: key };
}

export interface ProviderModelGroup {
  groupId: string;
  key: ProviderKey;
  label: string;
  models: HarnessModel[];
}

export function groupModelsByProvider(models: HarnessModel[]): ProviderModelGroup[] {
  const groups: ProviderModelGroup[] = [];
  const byId = new Map<string, ProviderModelGroup>();

  for (const model of models) {
    const meta = resolveModelProvider(model.id, model.displayName);
    let group = byId.get(meta.groupId);
    if (!group) {
      group = {
        groupId: meta.groupId,
        key: meta.key,
        label: meta.label,
        models: [],
      };
      byId.set(meta.groupId, group);
      groups.push(group);
    }
    group.models.push(model);
  }

  return groups;
}

export function ProviderLogo({
  providerKey,
  size = 14,
  className,
}: {
  providerKey: ProviderKey;
  size?: number;
  className?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const props = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    xmlns: "http://www.w3.org/2000/svg",
    className: cn("shrink-0", className),
    "aria-hidden": true as const,
  };

  switch (providerKey) {
    case "jiutian": {
      const gradId = `jt-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 38 38"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={cn("shrink-0", className)}
          aria-hidden="true"
        >
          <path
            d="M18.6194 12.2951C17.7671 11.979 17.2094 12.2951 17.2094 12.2951C17.2094 12.2951 17.3314 11.1335 16.3001 10.4751C15.2686 9.81562 13.8098 9.29046 14.1191 9.89979C14.4831 10.6191 14.8004 11.6719 14.8004 11.6719C14.8004 11.6719 15.3026 12.5868 14.7543 12.7754C12.6669 13.4851 10.3436 14.5953 10.3436 14.5953C10.3436 14.5953 9.48443 15.1626 11.5256 15.9361C12.2423 16.2076 13.7989 15.4571 13.7989 15.4571C13.7989 15.4571 12.6616 18.4226 11.3438 19.0496C10.3613 19.5191 10.1739 20.0023 10.4344 20.1991C10.6964 20.3973 11.1646 21.2306 13.4813 18.9058C14.6444 17.74 16.3476 14.3078 16.3476 14.3078L17.4834 13.8286C17.4834 13.8286 15.9839 16.615 15.8481 18.1403C15.7369 19.3943 16.4426 20.7651 17.9843 21.1098C19.2219 21.3866 20.2236 21.1966 21.6228 20.9415C20.7854 24.3276 20.1529 25.412 17.2121 26.3306C15.7016 26.8151 17.9069 28.0136 20.8044 26.4746C23.3749 25.1093 22.8306 24.0005 22.8944 22.8821C22.9324 22.2158 23.0478 21.5563 23.2364 20.9185C23.2364 20.9185 24.1701 20.5005 28.2606 25.6128C31.4579 29.6081 32.2696 28.1466 34.8969 27.9606C37.5244 27.7733 34.6433 26.2615 32.6699 25.1336C30.6953 24.006 30.4401 24.2868 27.7136 21.9716C24.9871 19.6563 24.2598 19.2898 24.2598 19.2898C24.2598 19.2898 26.4609 17.7223 28.1683 17.3261C29.8783 16.9285 29.2159 16.372 28.1683 15.7001C27.1219 15.0285 26.7216 15.2931 25.6223 16.083C24.5244 16.8728 24.3506 16.562 24.3506 16.562C24.3506 16.562 24.1524 16.6435 24.0318 16.1793C23.9503 15.8645 23.6924 15.384 23.8959 14.9335C24.0996 14.4841 24.5298 14.2371 24.8501 13.9753C25.1718 13.7133 26.7189 12.4838 27.5318 12.0603C28.7396 11.4293 28.4955 10.5593 27.0784 9.90378C25.6589 9.24961 25.5679 9.23878 25.1689 9.66495C24.7699 10.0911 23.8906 10.8566 22.9406 11.1496C21.9906 11.4428 20.5778 10.7643 20.9863 11.9151C21.3934 13.0673 21.7273 13.1976 22.3041 13.4961C22.8809 13.7948 22.5076 16.2105 22.3041 17.3275C22.1698 18.101 20.8058 18.8256 19.5314 19.1486C18.2571 19.4703 16.7791 19.8598 17.4849 17.8553C18.1906 15.8495 18.8417 14.6688 19.3034 14.2141C19.7689 13.7595 20.1069 12.8475 18.6194 12.2951Z"
            fill={`url(#${gradId})`}
          />
          <path
            d="M27.1419 37.871L23.7356 36.2507L24.4181 34.4945L26.3046 35.3387C26.8569 33.9408 27.8518 31.4015 29.0704 28.371C29.3961 28.8365 29.7911 29.1718 30.5213 29.5965C28.4271 34.808 27.1419 37.871 27.1419 37.871ZM32.2746 24.2997C31.7236 24.001 31.4903 23.8885 30.5213 23.4175C31.9585 20.0797 33.3971 16.7425 34.8369 13.4058L32.7335 12.506L33.5164 10.7282L37.3069 12.3758C37.3069 12.3758 35.2021 17.3755 32.2746 24.2997ZM14.7838 3.24216L12.7996 2.37899L3.09346 24.4017L5.11012 25.2833L4.42061 26.8128L0.664117 25.2198L11.7873 0L15.51 1.615L14.7838 3.24216Z"
            fill="#666666"
          />
          <defs>
            <linearGradient id={gradId} x1="14.5394" y1="15.8595" x2="40.4855" y2="41.0177" gradientUnits="userSpaceOnUse">
              <stop stopColor="#00CDDE" />
              <stop offset="0.2" stopColor="#0BACE2" />
              <stop offset="0.56" stopColor="#248FED" />
              <stop offset="1" stopColor="#1F72F1" />
            </linearGradient>
          </defs>
        </svg>
      );
    }
    case "moonshot":
      return (
        <svg {...props} fillRule="evenodd">
          <path
            d="M1.052 16.916l9.539 2.552a21.007 21.007 0 00.06 2.033l5.956 1.593a11.997 11.997 0 01-5.586.865l-.18-.016-.044-.004-.084-.009-.094-.01a11.605 11.605 0 01-.157-.02l-.107-.014-.11-.016a11.962 11.962 0 01-.32-.051l-.042-.008-.075-.013-.107-.02-.07-.015-.093-.019-.075-.016-.095-.02-.097-.023-.094-.022-.068-.017-.088-.022-.09-.024-.095-.025-.082-.023-.109-.03-.062-.02-.084-.025-.093-.028-.105-.034-.058-.019-.08-.026-.09-.031-.066-.024a6.293 6.293 0 01-.044-.015l-.068-.025-.101-.037-.057-.022-.08-.03-.087-.035-.088-.035-.079-.032-.095-.04-.063-.028-.063-.027a5.655 5.655 0 01-.041-.018l-.066-.03-.103-.047-.052-.024-.096-.046-.062-.03-.084-.04-.086-.044-.093-.047-.052-.027-.103-.055-.057-.03-.058-.032a6.49 6.49 0 01-.046-.026l-.094-.053-.06-.034-.051-.03-.072-.041-.082-.05-.093-.056-.052-.032-.084-.053-.061-.039-.079-.05-.07-.047-.053-.035a7.785 7.785 0 01-.054-.036l-.044-.03-.044-.03a6.066 6.066 0 01-.04-.028l-.057-.04-.076-.054-.069-.05-.074-.054-.056-.042-.076-.057-.076-.059-.086-.067-.045-.035-.064-.052-.074-.06-.089-.073-.046-.039-.046-.039a7.516 7.516 0 01-.043-.037l-.045-.04-.061-.053-.07-.062-.068-.06-.062-.058-.067-.062-.053-.05-.088-.084a13.28 13.28 0 01-.099-.097l-.029-.028-.041-.042-.069-.07-.05-.051-.05-.053a6.457 6.457 0 01-.168-.179l-.08-.088-.062-.07-.071-.08-.042-.049-.053-.062-.058-.068-.046-.056a7.175 7.175 0 01-.027-.033l-.045-.055-.066-.082-.041-.052-.05-.064-.02-.025a11.99 11.99 0 01-1.44-2.402zm-1.02-5.794l11.353 3.037a20.468 20.468 0 00-.469 2.011l10.817 2.894a12.076 12.076 0 01-1.845 2.005L.657 15.923l-.016-.046-.035-.104a11.965 11.965 0 01-.05-.153l-.007-.023a11.896 11.896 0 01-.207-.741l-.03-.126-.018-.08-.021-.097-.018-.081-.018-.09-.017-.084-.018-.094c-.026-.141-.05-.283-.071-.426l-.017-.118-.011-.083-.013-.102a12.01 12.01 0 01-.019-.161l-.005-.047a12.12 12.12 0 01-.034-2.145zm1.593-5.15l11.948 3.196c-.368.605-.705 1.231-1.01 1.875l11.295 3.022c-.142.82-.368 1.612-.668 2.365l-11.55-3.09L.124 10.26l.015-.1.008-.049.01-.067.015-.087.018-.098c.026-.148.056-.295.088-.442l.028-.124.02-.085.024-.097c.022-.09.045-.18.07-.268l.028-.102.023-.083.03-.1.025-.082.03-.096.026-.082.031-.095a11.896 11.896 0 011.01-2.232zm4.442-4.4L17.352 4.59a20.77 20.77 0 00-1.688 1.721l7.823 2.093c.267.852.442 1.744.513 2.665L2.106 5.213l.045-.065.027-.04.04-.055.046-.065.055-.076.054-.072.064-.086.05-.065.057-.073.055-.07.06-.074.055-.069.065-.077.054-.066.066-.077.053-.06.072-.082.053-.06.067-.074.054-.058.073-.078.058-.06.063-.067.168-.17.1-.098.059-.056.076-.071a12.084 12.084 0 012.272-1.677zM12.017 0h.097l.082.001.069.001.054.002.068.002.046.001.076.003.047.002.06.003.054.002.087.005.105.007.144.011.088.007.044.004.077.008.082.008.047.005.102.012.05.006.108.014.081.01.042.006.065.01.207.032.07.012.065.011.14.026.092.018.11.022.046.01.075.016.041.01L14.7.3l.042.01.065.015.049.012.071.017.096.024.112.03.113.03.113.032.05.015.07.02.078.024.073.023.05.016.05.016.076.025.099.033.102.036.048.017.064.023.093.034.11.041.116.045.1.04.047.02.06.024.041.018.063.026.04.018.057.025.11.048.1.046.074.035.075.036.06.028.092.046.091.045.102.052.053.028.049.026.046.024.06.033.041.022.052.029.088.05.106.06.087.051.057.034.053.032.096.059.088.055.098.062.036.024.064.041.084.056.04.027.062.042.062.043.023.017c.054.037.108.075.161.114l.083.06.065.048.056.043.086.065.082.064.04.03.05.041.086.069.079.065.085.071c.712.6 1.353 1.283 1.909 2.031L7.222.994l.062-.027.065-.028.081-.034.086-.035c.113-.045.227-.09.341-.131l.096-.035.093-.033.084-.03.096-.031c.087-.03.176-.058.264-.085l.091-.027.086-.025.102-.03.085-.023.1-.026L9.04.37l.09-.023.091-.022.095-.022.09-.02.098-.021.091-.02.095-.018.092-.018.1-.018.091-.016.098-.017.092-.014.097-.015.092-.013.102-.013.091-.012.105-.012.09-.01.105-.01c.093-.01.186-.018.28-.024l.106-.008.09-.005.11-.006.093-.004.1-.004.097-.002.099-.002.197-.002z"
            fill="currentColor"
          />
        </svg>
      );
    case "deepseek":
      return (
        <svg {...props}>
          <path
            d="M4.2 13.6C4.2 9.4 7.5 6.4 12 6.4C15.6 6.4 18.6 8.6 19.3 11.7C20.2 11.4 21.1 10.9 21.8 10.1C21.5 13 19.8 15.2 17.5 16.3C15.9 17.2 14 17.6 11.7 17.6C7.4 17.6 4.2 16 4.2 13.6Z"
            fill="#4D6BFE"
          />
          <path
            d="M11.6 6.6C11.9 5.2 12.9 4.2 14.3 4C13.7 5 13.5 5.9 13.6 6.8"
            fill="#4D6BFE"
          />
          <circle cx="9.6" cy="11.4" r="1.15" fill="#FFFFFF" />
        </svg>
      );
    case "openai":
      return (
        <svg {...props}>
          <path
            d="M12 3.3C10.1 3.3 8.4 4.4 7.6 6.1C5.9 6.5 4.5 7.7 3.9 9.4C3.3 11.1 3.7 13 4.8 14.4C4.2 16.1 4.6 18 5.9 19.3C7.2 20.6 9.1 21 10.8 20.4C12.1 21.5 14 21.8 15.7 21.2C17.4 20.6 18.6 19.1 18.9 17.3C20.3 16.3 21 14.5 20.7 12.7C20.4 10.9 19.1 9.4 17.4 8.8C17.3 7 16.3 5.4 14.7 4.5C13.9 3.7 13 3.3 12 3.3Z"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M9.6 8.2L14.4 8.2L16.8 12.3L14.4 16.4L9.6 16.4L7.2 12.3L9.6 8.2Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "anthropic":
      return (
        <svg {...props}>
          <path
            d="M12 3.5V20.5M3.5 12H20.5M6 6L18 18M18 6L6 18M8.6 4.2L15.4 19.8M15.4 4.2L8.6 19.8M4.2 8.6L19.8 15.4M19.8 8.6L4.2 15.4"
            stroke="#D97757"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        </svg>
      );
    case "zhipuai":
      return (
        <svg {...props}>
          <circle cx="12" cy="5.5" r="1.4" fill="#4F8BFF" />
          <circle cx="12" cy="18.5" r="1.4" fill="#4F8BFF" />
          <circle cx="5.5" cy="12" r="1.4" fill="#4F8BFF" />
          <circle cx="18.5" cy="12" r="1.4" fill="#4F8BFF" />
          <circle cx="7.4" cy="7.4" r="1.3" fill="#4F8BFF" />
          <circle cx="16.6" cy="7.4" r="1.3" fill="#4F8BFF" />
          <circle cx="7.4" cy="16.6" r="1.3" fill="#4F8BFF" />
          <circle cx="16.6" cy="16.6" r="1.3" fill="#4F8BFF" />
          <circle cx="12" cy="12" r="2" fill="#4F8BFF" />
        </svg>
      );
    case "dashscope":
      return (
        <svg {...props}>
          <path
            d="M12 4.2C14.8 4.2 17 6.3 17 8.9C19.2 9.4 20.4 11.7 19.4 14C18.7 15.7 16.9 16.6 15.2 16.4C14.8 18.4 13.1 19.8 11 19.8C8.9 19.8 7.2 18.3 6.9 16.3C5.1 16 3.8 14.3 4.1 12.4C4.4 10.6 5.9 9.3 7.7 9.2C8.1 6.4 9.8 4.2 12 4.2Z"
            stroke="#615CED"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="2.5" fill="#615CED" />
        </svg>
      );
    case "google": {
      const gradId = `gem-${uid}`;
      return (
        <svg {...props}>
          <path
            d="M12 3.2C12.7 7.9 16.1 11.3 20.8 12C16.1 12.7 12.7 16.1 12 20.8C11.3 16.1 7.9 12.7 3.2 12C7.9 11.3 11.3 7.9 12 3.2Z"
            fill={`url(#${gradId})`}
          />
          <defs>
            <linearGradient id={gradId} x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse">
              <stop stopColor="#4285F4" />
              <stop offset="0.35" stopColor="#EA4335" />
              <stop offset="0.7" stopColor="#FBBC05" />
              <stop offset="1" stopColor="#34A853" />
            </linearGradient>
          </defs>
        </svg>
      );
    }
    case "openrouter":
      return (
        <svg {...props}>
          <path
            d="M9.5 16.5C7 16.5 5 14.5 5 12C5 9.5 7 7.5 9.5 7.5C11.5 7.5 13 8.8 14.5 10.2L17.5 8.2M14.5 13.8L17.5 15.8"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M16 6.8L18.8 7.8L17.8 10.5M16 17.2L18.8 16.2L17.8 13.5"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "siliconflow":
      return (
        <svg {...props}>
          <path
            d="M6.5 6.5H15.5L13 9.5H4L6.5 6.5ZM10.5 10.5H19.5L17 13.5H8L10.5 10.5ZM8.5 14.5H17.5L15 17.5H6L8.5 14.5Z"
            fill="#7C3AED"
          />
        </svg>
      );
    case "opencode":
      return (
        <svg {...props}>
          <path d="M15.6 17.4H8.4V10.2H15.6V17.4Z" fill="currentColor" fillOpacity="0.4" />
          <path d="M15.6 6.6H8.4V17.4H15.6V6.6ZM19.2 21H4.8V3H19.2V21Z" fill="currentColor" />
        </svg>
      );
    case "local":
      return (
        <svg {...props}>
          <rect x="6" y="6" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.6" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" fill="currentColor" />
          <path
            d="M9 3.5V6M15 3.5V6M9 18V20.5M15 18V20.5M3.5 9H6M3.5 15H6M18 9H20.5M18 15H20.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    default:
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.6" />
          <path
            d="M3.8 12H20.2M12 3.5C14.5 6.3 14.5 17.7 12 20.5C9.5 17.7 9.5 6.3 12 3.5Z"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      );
  }
}
