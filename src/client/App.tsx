import React, { useEffect, useState } from "react";
import { resetAllDemo } from "./api";
import { AgenticCheckoutView } from "./components/AgenticCheckoutView";
import { VaultCutoverView } from "./components/VaultCutoverView";
import { WorkflowReviewView } from "./components/WorkflowReviewView";

const screens = [
  { id: "agentic", hash: "#checkout", title: "Checkout", View: AgenticCheckoutView },
  { id: "workflow", hash: "#workflows", title: "Workflows", View: WorkflowReviewView },
  { id: "vault", hash: "#vault", title: "Vault", View: VaultCutoverView }
] as const;

function currentScreen() {
  return screens.find(({ hash }) => hash === location.hash) ?? screens[1];
}

export const App: React.FC = () => {
  const [{ View, id }, setScreen] = useState(currentScreen);
  const [resetEpoch, setResetEpoch] = useState(0);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const sync = () => {
      setScreen(currentScreen());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  async function handleReset() {
    setResetting(true);
    setError("");
    try {
      await resetAllDemo();
      setResetEpoch((n) => n + 1);
      window.scrollTo(0, 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Reset failed. Try again.");
    } finally {
      setResetting(false);
    }
  }

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-group">
            <svg width="38" height="36" viewBox="0 0 38 36" aria-hidden="true">
              {[10, 21, 32, 18, 28, 14, 7].map((height, i) => (
                <rect key={i} x={i * 5.5} y={18 - height / 2} width="3.6" height={height}
                  rx="1.8" fill="var(--accent-orange)" />
              ))}
            </svg>
            <div>
              <h1 className="brand-title">Nordic Cloud Audio</h1>
              <span className="proto-pill" data-testid="prototype-disclosure">
                Independent prototype · simulated payments
              </span>
            </div>
          </div>
          <nav className="tab-nav" aria-label="Payment tools">
            {screens.map(screen => (
              <a key={screen.id} href={screen.hash} data-testid={`tab-${screen.id}`}
                aria-current={screen.id === id ? "page" : undefined} className="tab-btn">
                {screen.title}
              </a>
            ))}
          </nav>
          <button type="button" className="reset-button" data-testid="reset-demo-btn"
            disabled={resetting} onClick={() => void handleReset()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" aria-hidden="true">
              <path d="M3 4v6h6M3 10a9 9 0 1 1 2 8"/>
            </svg>
            {resetting ? "Resetting…" : "Reset demo"}
          </button>
        </div>
      </header>
      <main className="app-shell" aria-busy={resetting}>
        {error && <div role="alert">{error}</div>}
        <View key={resetEpoch} resetEpoch={resetEpoch} />
      </main>
    </>
  );
};
