import { startLocalSimulatorCluster } from "../simulators/localSimulators.js";
import { createApp } from "./app.js";
import { PrimerWorkbenchStore } from "./db.js";

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 4520);
const pspAPort = process.env.PSP_A_PORT ? Number(process.env.PSP_A_PORT) : 4521;
const pspBPort = process.env.PSP_B_PORT ? Number(process.env.PSP_B_PORT) : 4522;
const authSimPort = process.env.AUTH_SIM_PORT ? Number(process.env.AUTH_SIM_PORT) : 4523;

async function main() {
  const store = new PrimerWorkbenchStore();
  const simulators = await startLocalSimulatorCluster({
    pspAPort,
    pspBPort,
    authSimPort
  });
  const app = createApp(store, simulators);

  const server = app.listen(port, host, () => {
    console.log(
      `Primer Payments Workbench listening on http://${host}:${port} (db: ${store.dbPath}, pspA: ${simulators.pspAUrl}, pspB: ${simulators.pspBUrl}, authSim: ${simulators.authSimUrl})`
    );
  });

  const shutdown = () => {
    server.close(() => {
      void simulators.closeAll().finally(() => {
        store.close();
        process.exit(0);
      });
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
