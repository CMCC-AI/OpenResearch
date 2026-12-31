export type UniversityId = "pku" | "xjtu" | "bupt" | "seu" | "buaa";

export function UniversityBadge({
  universityId,
  size = 22,
  className = "",
}: {
  universityId: UniversityId;
  size?: number;
  className?: string;
}) {
  switch (universityId) {
    case "pku":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={`shrink-0 ${className}`.trim()}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="11" fill="#8C1515" />
          <circle cx="12" cy="12" r="8.6" stroke="#FFFFFF" strokeWidth="1.2" />
          <path
            d="M12 6.2V17.8M8.6 9.1H15.4M8.2 14.5C9.4 13.1 10.7 12.4 12 12.4C13.3 12.4 14.6 13.1 15.8 14.5"
            stroke="#FFFFFF"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "xjtu":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={`shrink-0 ${className}`.trim()}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="11" fill="#9B1B26" />
          <circle cx="12" cy="12" r="8.4" stroke="#F8D8DA" strokeWidth="1.2" strokeDasharray="2.2 1.4" />
          <path
            d="M7.6 14.8H16.4M9.2 14.8V10.6L12 8.2L14.8 10.6V14.8"
            stroke="#FFFFFF"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12.2" r="1.15" fill="#FFFFFF" />
        </svg>
      );
    case "bupt":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={`shrink-0 ${className}`.trim()}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="11" fill="#0E4A8F" />
          <circle cx="12" cy="12" r="8.5" stroke="#FFFFFF" strokeWidth="1.15" />
          <path
            d="M7 13.8C8.6 11.4 10.8 10.2 13.4 10.2C14.8 10.2 16 10.8 17 11.8M7.6 16C9.5 14.6 11.8 14.1 14.5 14.5C15.5 14.7 16.3 15.1 17 15.6"
            stroke="#FFFFFF"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
          <path
            d="M11.6 7.4C12.7 7.4 13.6 8.2 13.6 9.3C12.3 9.4 11.3 8.7 11.6 7.4Z"
            fill="#FFFFFF"
          />
        </svg>
      );
    case "seu":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={`shrink-0 ${className}`.trim()}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="11" fill="#235F3F" />
          <circle cx="12" cy="12" r="8.5" stroke="#E7C86E" strokeWidth="1.25" />
          <path
            d="M12 6.8V16.8M8.8 10.2L12 7.2L15.2 10.2M8.4 16.8H15.6"
            stroke="#FFFFFF"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "buaa":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          className={`shrink-0 ${className}`.trim()}
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="11" fill="#003E8C" />
          <circle cx="12" cy="12" r="8.5" stroke="#60A5FA" strokeWidth="1.2" />
          <path
            d="M7.4 15.2L12 6.8L16.6 15.2M9.4 12.8H14.6"
            stroke="#FFFFFF"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="15.8" r="1.2" fill="#38BDF8" />
        </svg>
      );
  }
}
