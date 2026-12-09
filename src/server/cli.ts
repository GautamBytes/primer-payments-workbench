import { PrimerWorkbenchStore } from "./db.js";

const command = process.argv[2] || "seed";
const store = new PrimerWorkbenchStore();

try {
  if (command === "reset") {
    store.resetDemo();
    console.log(`Reset Primer Payments Workbench SQLite DB at ${store.dbPath}`);
  } else if (command === "seed") {
    const wf = store.getWorkflowReviewPayload();
    const subs = store.listVaultSubscriptions();
    console.log(
      `Seeded Primer Payments Workbench DB at ${store.dbPath} (draft=${wf.draft.versionId}@r${wf.draft.draftRevision}, subscriptions=${subs.length})`
    );
  } else {
    console.error(`Unknown command: ${command}. Use "seed" or "reset".`);
    process.exitCode = 1;
  }
} finally {
  store.close();
}
