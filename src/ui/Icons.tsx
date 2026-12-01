import * as React from "react";
type Props = React.SVGProps<SVGSVGElement> & { size?: number };
const base = ({ size = 16, ...p }: Props) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
  ...p,
});
export const IconPlus = (p: Props) => (
  <svg {...base(p)}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);
export const IconSearch = (p: Props) => (
  <svg {...base(p)}>
    <circle cx="11" cy="11" r="7" />
    <path d="M20 20l-4.3-4.3" />
  </svg>
);
export const IconChevronDown = (p: Props) => (
  <svg {...base(p)}>
    <path d="M6 9l6 6 6-6" />
  </svg>
);
export const IconChevronRight = (p: Props) => (
  <svg {...base(p)}>
    <path d="M9 6l6 6-6 6" />
  </svg>
);
export const IconChevronUp = (p: Props) => (
  <svg {...base(p)}>
    <path d="M18 15l-6-6-6 6" />
  </svg>
);
export const IconGear = (p: Props) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1-1.5 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1 1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z" />
  </svg>
);
export const IconMoon = (p: Props) => (
  <svg {...base(p)}>
    <path d="M20.3 14.5A8.5 8.5 0 019.5 3.7a8.5 8.5 0 1010.8 10.8z" />
  </svg>
);
export const IconSun = (p: Props) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </svg>
);
export const IconCommand = (p: Props) => (
  <svg {...base(p)}>
    <path d="M18 3a3 3 0 00-3 3v12a3 3 0 003 3 3 3 0 003-3 3 3 0 00-3-3H6a3 3 0 00-3 3 3 3 0 003 3 3 3 0 003-3V6a3 3 0 00-3-3 3 3 0 00-3 3 3 3 0 003 3h12a3 3 0 003-3 3 3 0 00-3-3z" />
  </svg>
);
export const IconServer = (p: Props) => (
  <svg {...base(p)}>
    <rect x="3" y="4" width="18" height="7" rx="2" />
    <rect x="3" y="13" width="18" height="7" rx="2" />
    <path d="M7 7.5h.01M7 16.5h.01" />
  </svg>
);
export const IconGrip = (p: Props) => (
  <svg {...base(p)}>
    <circle cx="9" cy="6" r="1" fill="currentColor" stroke="none" />
    <circle cx="15" cy="6" r="1" fill="currentColor" stroke="none" />
    <circle cx="9" cy="12" r="1" fill="currentColor" stroke="none" />
    <circle cx="15" cy="12" r="1" fill="currentColor" stroke="none" />
    <circle cx="9" cy="18" r="1" fill="currentColor" stroke="none" />
    <circle cx="15" cy="18" r="1" fill="currentColor" stroke="none" />
  </svg>
);
export const IconMaximize = (p: Props) => (
  <svg {...base(p)}>
    <path d="M8 3H5a2 2 0 00-2 2v3M16 3h3a2 2 0 012 2v3M8 21H5a2 2 0 01-2-2v-3M16 21h3a2 2 0 002-2v-3" />
  </svg>
);
export const IconMinimize = (p: Props) => (
  <svg {...base(p)}>
    <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
  </svg>
);
export const IconMore = (p: Props) => (
  <svg {...base(p)}>
    <circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none" />
  </svg>
);
export const IconClose = (p: Props) => (
  <svg {...base(p)}>
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);
export const IconRefresh = (p: Props) => (
  <svg {...base(p)}>
    <path d="M20 11a8 8 0 10-2.3 6.3" />
    <path d="M20 5v6h-6" />
  </svg>
);
export const IconPower = (p: Props) => (
  <svg {...base(p)}>
    <path d="M12 3v9" />
    <path d="M6.3 6.3a8 8 0 1011.4 0" />
  </svg>
);
export const IconFolder = (p: Props) => (
  <svg {...base(p)}>
    <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z" />
  </svg>
);
export const IconTerminal = (p: Props) => (
  <svg {...base(p)}>
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M7 9l3 3-3 3M13 15h4" />
  </svg>
);
export const IconSplitRight = (p: Props) => (
  <svg {...base(p)}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M12 4v16" />
  </svg>
);
export const IconSplitDown = (p: Props) => (
  <svg {...base(p)}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M3 12h18" />
  </svg>
);
export const IconLayers = (p: Props) => (
  <svg {...base(p)}>
    <path d="M12 3l9 4.5-9 4.5-9-4.5L12 3z" />
    <path d="M3 12l9 4.5 9-4.5" />
    <path d="M3 16.5L12 21l9-4.5" />
  </svg>
);
export const IconPin = (p: Props) => (
  <svg {...base(p)}>
    <path d="M12 17v5M9 4h6l1 6 3 2v1H5v-1l3-2 1-6z" />
  </svg>
);
export const IconAlert = (p: Props) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v4M12 16h.01" />
  </svg>
);
export const IconCopy = (p: Props) => (
  <svg {...base(p)}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
  </svg>
);
export const IconSpinner = (p: Props) => (
  <svg {...base(p)} className={`hd-spin${p.className ? " " + p.className : ""}`}>
    <path d="M21 12a9 9 0 11-6.2-8.56" />
  </svg>
);
export const IconWorkbench = (p: Props) => (
  <svg {...base(p)}>
    <rect x="2.5" y="4" width="19" height="16" rx="3" />
    <path d="M15 4v16M15 12h6.5M6.5 9.5l2.5 2.5-2.5 2.5" />
  </svg>
);
export const IconPanelLeft = (p: Props) => (
  <svg {...base(p)}>
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M9 4v16" />
  </svg>
);
export const IconChevronsLeft = (p: Props) => (
  <svg {...base(p)}>
    <path d="M11 7l-5 5 5 5M18 7l-5 5 5 5" />
  </svg>
);
export const IconChevronsRight = (p: Props) => (
  <svg {...base(p)}>
    <path d="M13 7l5 5-5 5M6 7l5 5-5 5" />
  </svg>
);
export const IconChevronLeft = (p: Props) => (
  <svg {...base(p)}>
    <path d="M15 6l-6 6 6 6" />
  </svg>
);
export const IconArrowDown = (p: Props) => (
  <svg {...base(p)}>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </svg>
);
export const IconKeyboard = (p: Props) => (
  <svg {...base(p)}>
    <rect x="2.5" y="5" width="19" height="14" rx="2.5" />
    <path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M6.5 13h.01M10 13h.01M13.5 13h.01M17 13h.01M8.5 16h7" />
  </svg>
);
export const IconPencil = (p: Props) => (
  <svg {...base(p)}>
    <path d="M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4L16.5 3.5z" />
  </svg>
);
export const IconClipboard = (p: Props) => (
  <svg {...base(p)}>
    <rect x="8.5" y="2.5" width="7" height="3.5" rx="1" />
    <path d="M8.5 4.5H6a2 2 0 00-2 2V19a2 2 0 002 2h12a2 2 0 002-2V6.5a2 2 0 00-2-2h-2.5" />
  </svg>
);
export const IconPaperclip = (p: Props) => (
  <svg {...base(p)}>
    <path d="M21 11.5l-8.8 8.8a5 5 0 01-7.1-7.1l9.2-9.2a3.3 3.3 0 014.7 4.7l-9.2 9.2a1.7 1.7 0 01-2.4-2.4l8.1-8.1" />
  </svg>
);
export const IconMic = (p: Props) => (
  <svg {...base(p)}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0013 0M12 18v3.5" />
  </svg>
);
export const IconReturn = (p: Props) => (
  <svg {...base(p)}>
    <path d="M19 6v4a3 3 0 01-3 3H5" />
    <path d="M9 9l-4 4 4 4" />
  </svg>
);
export const IconDpad = (p: Props) => (
  <svg {...base(p)}>
    <path d="M12 3l3 3.5H9L12 3z" fill="currentColor" stroke="none" />
    <path d="M12 21l3-3.5H9L12 21z" fill="currentColor" stroke="none" />
    <path d="M3 12l3.5-3v6L3 12z" fill="currentColor" stroke="none" />
    <path d="M21 12l-3.5-3v6L21 12z" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
  </svg>
);
