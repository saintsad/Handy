import React from "react";
import { useTranslation } from "react-i18next";

interface VoiceSelfLogoProps {
  className?: string;
  compact?: boolean;
}

const VoiceSelfLogo: React.FC<VoiceSelfLogoProps> = ({
  className = "",
  compact = false,
}) => {
  const { t } = useTranslation();

  return (
    <div className={`flex items-center gap-2.5 select-none ${className}`}>
      <svg
        width={compact ? 32 : 34}
        height={compact ? 32 : 34}
        viewBox="0 0 36 36"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="shrink-0"
      >
        <defs>
          <linearGradient
            id="voiceSelfBadgeGrad"
            x1="0"
            y1="0"
            x2="36"
            y2="36"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#4F46E5" />
            <stop offset="100%" stopColor="#0EA5E9" />
          </linearGradient>
        </defs>
        <rect width="36" height="36" rx="10" fill="url(#voiceSelfBadgeGrad)" />
        {/* Voice waveform bars */}
        <rect x="8.5" y="14" width="2.8" height="8" rx="1.4" fill="#FFFFFF" />
        <rect
          x="13.5"
          y="9.5"
          width="2.8"
          height="17"
          rx="1.4"
          fill="#FFFFFF"
        />
        <rect x="18.5" y="12" width="2.8" height="12" rx="1.4" fill="#FFFFFF" />
        <rect
          x="23.5"
          y="7.5"
          width="2.8"
          height="15"
          rx="1.4"
          fill="#E0F2FE"
        />
        {/* Digital-self node dot */}
        <circle cx="24.9" cy="26.2" r="2.1" fill="#34D399" />
      </svg>
      <div className="flex flex-col leading-tight min-w-0">
        <span className="text-sm font-bold tracking-tight text-text truncate">
          {t("sidebar.brandTitle")}
        </span>
        <span className="text-[10px] font-semibold uppercase tracking-wider text-sky-500 dark:text-sky-400 truncate">
          {t("sidebar.brandSubtitle")}
        </span>
      </div>
    </div>
  );
};

export default VoiceSelfLogo;
