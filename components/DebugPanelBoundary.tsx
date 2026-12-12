"use client";

import { Component, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

function PanelFailure({ onDismiss }: { onDismiss?: () => void }) {
  const { t } = useI18n();
  return (
    <div style={{
      padding: "10px 16px", background: "var(--bg-panel)", border: "1px solid var(--border)", color: "var(--text)", fontSize: 13,
      ...(onDismiss ? { position: "fixed", inset: "max(12px, env(safe-area-inset-top)) 12px auto", marginInline: "auto", maxWidth: 440, zIndex: 1101 } : {}),
    }}>
      <div role="alert">{t("panel.failed")}</div>
      {onDismiss && (
        <button type="button" onClick={onDismiss} style={{ marginTop: 8, minHeight: 24 }}>
          {t("i18n.close")}
        </button>
      )}
    </div>
  );
}

/** Keeps a lazy import rejection or render error inside its panel. */
export class PanelErrorBoundary extends Component<{ onDismiss?: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("Panel failed:", error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <PanelFailure onDismiss={this.props.onDismiss} />;
  }
}
