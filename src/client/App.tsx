import React, { useState } from "react";
import { resetAllDemo } from "./api";
import { AgenticCheckoutView } from "./components/AgenticCheckoutView";
import { VaultCutoverView } from "./components/VaultCutoverView";
import { WorkflowReviewView } from "./components/WorkflowReviewView";

type TabId = "workflow" | "vault" | "agentic";

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>("workflow");
  const [resetEpoch, setResetEpoch] = useState(0);
  const [resetting, setResetting] = useState(false);

  const handleReset = async () => {
    setResetting(true);
    try {
      await resetAllDemo();
      setResetEpoch((n) => n + 1);
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-group">
            <div className="brand-mark" aria-hidden="true">
              PW
            </div>
            <h1 className="brand-title">Nordic Cloud Audio</h1>
            <span className="proto-pill" data-testid="prototype-disclosure">
              Independent prototype · simulated payments
            </span>
          </div>

          <nav className="tab-nav" aria-label="Workbench screens">
            <button
              type="button"
              data-testid="tab-workflow"
              aria-current={activeTab === "workflow" ? "page" : undefined}
              className={`tab-btn ${activeTab === "workflow" ? "active" : ""}`}
              onClick={() => setActiveTab("workflow")}
            >
              Workflow Release Review
            </button>
            <button
              type="button"
              data-testid="tab-vault"
              aria-current={activeTab === "vault" ? "page" : undefined}
              className={`tab-btn ${activeTab === "vault" ? "active" : ""}`}
              onClick={() => setActiveTab("vault")}
            >
              Vault Cutover Readiness
            </button>
            <button
              type="button"
              data-testid="tab-agentic"
              aria-current={activeTab === "agentic" ? "page" : undefined}
              className={`tab-btn ${activeTab === "agentic" ? "active" : ""}`}
              onClick={() => setActiveTab("agentic")}
            >
              Agentic Checkout Handoff
            </button>
          </nav>

          <div>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="reset-demo-btn"
              disabled={resetting}
              onClick={() => void handleReset()}
            >
              {resetting ? "Resetting..." : "Reset Demo"}
            </button>
          </div>
        </div>
      </header>

      <main className="app-shell">
        {activeTab === "workflow" && <WorkflowReviewView resetEpoch={resetEpoch} />}
        {activeTab === "vault" && <VaultCutoverView resetEpoch={resetEpoch} />}
        {activeTab === "agentic" && <AgenticCheckoutView resetEpoch={resetEpoch} />}
      </main>
    </>
  );
};
