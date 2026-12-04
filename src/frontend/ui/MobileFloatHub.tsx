import * as React from "react";
import { statusLabel, useT, type MessageKey } from "../i18n.ts";
import type { WorkbenchTheme } from "../model/prefs.ts";
import {
  cleanMobileFabPos,
  computeFabTopPx,
  DEFAULT_MOBILE_FAB_POS,
  snapMobileFabPos,
  type MobileFabPos,
} from "../model/touch-input.ts";
import {
  IconChevronDown,
  IconClose,
  IconCommand,
  IconFolder,
  IconGear,
  IconKeyboard,
  IconLayers,
  IconMaximize,
  IconMinimize,
  IconMoon,
  IconMore,
  IconPanelLeft,
  IconPin,
  IconPlus,
  IconSearch,
  IconServer,
  IconSpinner,
  IconSplitDown,
  IconSun,
  IconTerminal,
} from "./Icons.tsx";

export interface MobileFloatTabItem {
  id: string;
  title: string;
  active: boolean;
  status?: "working" | "blocked" | "done";
}

export interface MobileFloatPaneInfo {
  id: string;
  title: string;
  cwd?: string;
  address?: string;
  status?: "working" | "blocked" | "done";
  isZoomed: boolean;
  isMultiPane: boolean;
}

export interface MobileFloatHubProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  containerRef: React.RefObject<HTMLElement | null>;
  viewportHeight: number;
  touchDockVisible: boolean;
  phase: string;
  spaceLabel: string;
  tabs: readonly MobileFloatTabItem[];
  settledCount: number;
  canCreateTab: boolean;
  activePane: MobileFloatPaneInfo | null;
  urgentBlocked: number;
  urgentWorking: number;
  theme: WorkbenchTheme;
  onOpenSidebar: () => void;
  onOpenPicker: () => void;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewTab: () => void;
  onFocusUrgent: () => void;
  onPaneZoom: () => void;
  onPaneSplitDown: () => void;
  onPaneFind: () => void;
  onPaneMenu: () => void;
  onToggleTouchBar: () => void;
  onOpenCommands: () => void;
  onOpenMachines: () => void;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
  onSwitchClassic: () => void;
}

const FAB_STORAGE_KEY = "herdr.mobileFabPos";
const FAB_HEIGHT = 36;
const FAB_TOP_MARGIN = 10;
const DRAG_THRESHOLD_PX = 16;

function loadFabPos(): MobileFabPos {
  try {
    const raw = localStorage.getItem(FAB_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MOBILE_FAB_POS };
    return cleanMobileFabPos(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_MOBILE_FAB_POS };
  }
}

function saveFabPos(pos: MobileFabPos) {
  try {
    localStorage.setItem(FAB_STORAGE_KEY, JSON.stringify(pos));
  } catch {}
}

export const MobileFloatHub = React.memo(function MobileFloatHub({
  open,
  onOpenChange,
  containerRef,
  viewportHeight,
  touchDockVisible,
  phase,
  spaceLabel,
  tabs,
  settledCount,
  canCreateTab,
  activePane,
  urgentBlocked,
  urgentWorking,
  theme,
  onOpenSidebar,
  onOpenPicker,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onFocusUrgent,
  onPaneZoom,
  onPaneSplitDown,
  onPaneFind,
  onPaneMenu,
  onToggleTouchBar,
  onOpenCommands,
  onOpenMachines,
  onCycleTheme,
  onOpenSettings,
  onSwitchClassic,
}: MobileFloatHubProps) {
  const t = useT();
  const [fabPos, setFabPos] = React.useState<MobileFabPos>(loadFabPos);
  const [dragVisual, setDragVisual] = React.useState<{ x: number; y: number } | null>(null);
  const fabRef = React.useRef<HTMLButtonElement>(null);
  const suppressClickUntilRef = React.useRef(0);
  const dragRef = React.useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originLeft: number;
    originTop: number;
    fabWidth: number;
    fabHeight: number;
    containerRect: DOMRect;
    moved: boolean;
    lastX: number;
    lastY: number;
  } | null>(null);

  const bottomMargin = touchDockVisible ? 72 : 16;
  const effectiveHeight =
    viewportHeight > 0 ? viewportHeight : typeof window !== "undefined" ? window.innerHeight : 720;
  const topPx = computeFabTopPx(
    fabPos.yRatio,
    effectiveHeight,
    FAB_HEIGHT,
    FAB_TOP_MARGIN,
    bottomMargin,
  );
  const activeTabIdx = tabs.findIndex((x) => x.active);
  const hasUrgent = urgentBlocked > 0;
  const hasWorking = urgentWorking > 0;
  const anchorBottom = fabPos.yRatio > 0.55;

  const closeAnd = (fn: () => void) => () => {
    onOpenChange(false);
    fn();
  };

  const onFabPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const container = containerRef.current;
    const fab = fabRef.current;
    if (!container || !fab) return;
    const containerRect = container.getBoundingClientRect();
    const fabRect = fab.getBoundingClientRect();
    // Do NOT call preventDefault() or setPointerCapture() yet: let normal taps
    // complete via the browser's native click recognizer on the very first tap.
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: fabRect.left - containerRect.left,
      originTop: fabRect.top - containerRect.top,
      fabWidth: fabRect.width,
      fabHeight: fabRect.height,
      containerRect,
      moved: false,
      lastX: fabRect.left - containerRect.left,
      lastY: fabRect.top - containerRect.top,
    };
  };

  const onFabPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    if (!state.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      state.moved = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    const trackHeight = Math.min(state.containerRect.height, effectiveHeight);
    const maxX = Math.max(8, state.containerRect.width - state.fabWidth - 8);
    const maxY = Math.max(FAB_TOP_MARGIN, trackHeight - state.fabHeight - bottomMargin);
    const nextX = Math.max(8, Math.min(maxX, state.originLeft + dx));
    const nextY = Math.max(FAB_TOP_MARGIN, Math.min(maxY, state.originTop + dy));
    state.lastX = nextX;
    state.lastY = nextY;
    setDragVisual({ x: nextX, y: nextY });
  };

  const finishFabPointer = (e: React.PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (state.moved) {
      suppressClickUntilRef.current = Date.now() + 120;
      setDragVisual(null);
      if (!cancelled) {
        const trackHeight = Math.min(state.containerRect.height, effectiveHeight);
        const snapped = snapMobileFabPos(
          state.lastX + state.fabWidth / 2,
          state.lastY,
          state.containerRect.width,
          trackHeight,
          state.fabHeight,
          FAB_TOP_MARGIN,
          bottomMargin,
        );
        setFabPos(snapped);
        saveFabPos(snapped);
      }
    }
  };

  const onFabClick = () => {
    if (Date.now() < suppressClickUntilRef.current) return;
    onOpenChange(!open);
  };

  const fabStyle: React.CSSProperties = dragVisual
    ? {
        left: `${dragVisual.x}px`,
        right: "auto",
        top: `${dragVisual.y}px`,
      }
    : fabPos.edge === "left"
      ? {
          left: "10px",
          right: "auto",
          top: `${topPx}px`,
        }
      : {
          right: "10px",
          left: "auto",
          top: `${topPx}px`,
        };

  return (
    <>
      <button
        ref={fabRef}
        type="button"
        className={`hd-mfloat-fab${hasUrgent ? " hd-urgent" : ""}`}
        data-open={open ? "true" : undefined}
        data-dragging={dragVisual ? "true" : undefined}
        data-edge={fabPos.edge}
        style={fabStyle}
        aria-expanded={open}
        aria-label={open ? t("mobileFloatClose") : t("mobileFloatOpen")}
        title={`${open ? t("mobileFloatClose") : t("mobileFloatOpen")} (${t("mobileFloatDragHint")})`}
        onPointerDown={onFabPointerDown}
        onPointerMove={onFabPointerMove}
        onPointerUp={(e) => finishFabPointer(e, false)}
        onPointerCancel={(e) => finishFabPointer(e, true)}
        onLostPointerCapture={(e) => finishFabPointer(e, true)}
        onClick={onFabClick}
      >
        {open ? <IconClose size={15} /> : <IconLayers size={15} />}
        {!open && tabs.length > 1 && (
          <span className="hd-mfloat-fab-count">
            {activeTabIdx >= 0 ? activeTabIdx + 1 : 1}/{tabs.length}
          </span>
        )}
        {!open &&
          (hasUrgent ? (
            <span className="hd-tab-dot" data-status="blocked" aria-hidden="true" />
          ) : hasWorking ? (
            <span className="hd-agent-badge-working" aria-hidden="true">
              <IconSpinner size={11} />
            </span>
          ) : phase !== "online" ? (
            <span className={"hd-mfloat-phase-dot hd-state-" + phase} aria-hidden="true" />
          ) : null)}
      </button>

      {open && (
        <>
          <div
            className="hd-mfloat-scrim"
            role="button"
            tabIndex={-1}
            aria-label={t("mobileFloatClose")}
            onClick={() => onOpenChange(false)}
          />
          <section
            className="hd-mfloat-panel"
            role="dialog"
            aria-label={t("mobileFloatAria")}
            data-anchor={anchorBottom ? "bottom" : "top"}
            style={
              anchorBottom
                ? {
                    bottom: `calc(${touchDockVisible ? 68 : 12}px + env(safe-area-inset-bottom, 0px) + var(--hd-kb-inset, 0px))`,
                  }
                : undefined
            }
          >
            {/* Header: Sidebar drawer + Space switcher + Phase + Close */}
            <div className="hd-mfloat-head">
              <button
                type="button"
                className="hd-icon-button hd-mfloat-head-btn"
                aria-label={t("expandSidebar")}
                title={t("expandSidebar")}
                onClick={closeAnd(onOpenSidebar)}
              >
                <IconPanelLeft size={16} />
              </button>
              <button
                type="button"
                className="hd-mfloat-space-btn"
                title={t("switchSpaceOrTab")}
                onClick={closeAnd(onOpenPicker)}
              >
                <IconFolder size={14} className="hd-space-folder" />
                <span className="hd-mfloat-space-name">{spaceLabel || t("name")}</span>
                <IconChevronDown size={12} className="hd-space-chev" />
              </button>
              <span
                className={"hd-state-pill hd-state-" + phase}
                title={t(phase as MessageKey)}
                aria-label={t(phase as MessageKey)}
              />
              <button
                type="button"
                className="hd-icon-button hd-mfloat-head-btn"
                aria-label={t("mobileFloatClose")}
                onClick={() => onOpenChange(false)}
              >
                <IconClose size={15} />
              </button>
            </div>

            {/* Urgent / working agent jump banner */}
            {(urgentBlocked > 0 || urgentWorking > 0) && (
              <button
                type="button"
                className={`hd-mfloat-urgent${urgentBlocked > 0 ? " hd-urgent" : ""}`}
                onClick={closeAnd(onFocusUrgent)}
              >
                {urgentBlocked > 0 ? (
                  <>
                    <span className="hd-tab-dot" data-status="blocked" aria-hidden="true" />
                    <span>{t("urgentBlockedCount", { count: urgentBlocked })}</span>
                  </>
                ) : (
                  <>
                    <IconSpinner size={12} />
                    <span>{t("urgentWorkingCount", { count: urgentWorking })}</span>
                  </>
                )}
              </button>
            )}

            {/* Tabs section */}
            <div className="hd-mfloat-section">
              <div className="hd-mfloat-sec-head">
                <span className="hd-mfloat-sec-title">
                  {t("tabsAria")}
                  <small className="hd-mfloat-sec-count">{tabs.length}</small>
                </span>
                <div className="hd-mfloat-sec-actions">
                  {settledCount > 0 && (
                    <button
                      type="button"
                      className="hd-mfloat-settled"
                      onClick={closeAnd(onOpenPicker)}
                    >
                      {t("settledCount", { count: settledCount })}
                    </button>
                  )}
                  <button
                    type="button"
                    className="hd-mfloat-add-tab"
                    disabled={!canCreateTab}
                    aria-label={t("newTab")}
                    title={t("newTab")}
                    onClick={closeAnd(onNewTab)}
                  >
                    <IconPlus size={13} />
                    <span>{t("newTab")}</span>
                  </button>
                </div>
              </div>
              {tabs.length > 0 && (
                <div className="hd-mfloat-tabs" role="list">
                  {tabs.map((tab) => (
                    <div
                      key={tab.id}
                      className="hd-mfloat-tab"
                      data-active={tab.active ? "true" : undefined}
                      role="listitem"
                    >
                      <button
                        type="button"
                        className="hd-mfloat-tab-main"
                        aria-pressed={tab.active}
                        onClick={() => {
                          onSelectTab(tab.id);
                          onOpenChange(false);
                        }}
                      >
                        <span className="hd-mfloat-tab-title">{tab.title}</span>
                        {tab.status === "working" ? (
                          <span className="hd-agent-badge-working" title={t("status.working")}>
                            <IconSpinner size={11} />
                          </span>
                        ) : tab.status === "blocked" || tab.status === "done" ? (
                          <span
                            className="hd-tab-dot"
                            data-status={tab.status}
                            title={statusLabel(t, tab.status)}
                          />
                        ) : null}
                      </button>
                      <button
                        type="button"
                        className="hd-mfloat-tab-close"
                        aria-label={t("closeTab")}
                        title={t("closeTab")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseTab(tab.id);
                        }}
                      >
                        <IconClose size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Active Pane info + quick pane actions */}
            {activePane && (
              <div
                className="hd-mfloat-section hd-mfloat-pane"
                aria-label={t("mobileFloatCurrentPane")}
              >
                <div className="hd-mfloat-pane-info">
                  <span className="hd-pane-icon" aria-hidden="true">
                    {activePane.address ? <IconTerminal size={13} /> : <IconLayers size={13} />}
                  </span>
                  <div className="hd-mfloat-pane-text">
                    <strong>{activePane.title}</strong>
                    {(activePane.cwd || activePane.address) && (
                      <small>{activePane.cwd || activePane.address}</small>
                    )}
                  </div>
                </div>
                <div className="hd-mfloat-pane-actions">
                  {(activePane.isMultiPane || activePane.isZoomed) && (
                    <button type="button" className="hd-mfloat-chip" onClick={closeAnd(onPaneZoom)}>
                      {activePane.isZoomed ? (
                        <IconMinimize size={13} />
                      ) : (
                        <IconMaximize size={13} />
                      )}
                      <span>{activePane.isZoomed ? t("restorePane") : t("zoomPane")}</span>
                    </button>
                  )}
                  {activePane.address && (
                    <>
                      <button
                        type="button"
                        className="hd-mfloat-chip"
                        onClick={closeAnd(onPaneSplitDown)}
                      >
                        <IconSplitDown size={13} />
                        <span>{t("splitDown")}</span>
                      </button>
                      <button
                        type="button"
                        className="hd-mfloat-chip"
                        onClick={closeAnd(onPaneFind)}
                      >
                        <IconSearch size={13} />
                        <span>{t("mobileFloatFind")}</span>
                      </button>
                    </>
                  )}
                  <button type="button" className="hd-mfloat-chip" onClick={closeAnd(onPaneMenu)}>
                    <IconMore size={13} />
                    <span>{t("paneActions")}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Quick toolbar actions (replaces .hd-top actions) */}
            <div className="hd-mfloat-tools">
              <button
                type="button"
                className="hd-mfloat-tool"
                data-active={touchDockVisible ? "true" : undefined}
                aria-pressed={touchDockVisible}
                onClick={onToggleTouchBar}
              >
                <IconKeyboard size={16} />
                <span>{t("mobileFloatTouchBar")}</span>
              </button>
              <button type="button" className="hd-mfloat-tool" onClick={closeAnd(onOpenCommands)}>
                <IconCommand size={16} />
                <span>{t("commands")}</span>
              </button>
              <button type="button" className="hd-mfloat-tool" onClick={closeAnd(onOpenMachines)}>
                <IconServer size={16} />
                <span>{t("machines")}</span>
              </button>
              <button type="button" className="hd-mfloat-tool" onClick={onCycleTheme}>
                {theme === "soft-dark" || theme === "warm-dark" ? (
                  <IconMoon size={16} />
                ) : (
                  <IconSun size={16} />
                )}
                <span>{t("mobileFloatTheme")}</span>
              </button>
              <button type="button" className="hd-mfloat-tool" onClick={closeAnd(onOpenSettings)}>
                <IconGear size={16} />
                <span>{t("settings")}</span>
              </button>
              <button
                type="button"
                className="hd-mfloat-tool"
                title={t("mobileFloatUseClassic")}
                onClick={closeAnd(onSwitchClassic)}
              >
                <IconPin size={16} />
                <span>{t("mobileFloatPinClassic")}</span>
              </button>
            </div>
          </section>
        </>
      )}
    </>
  );
});
