import { createCladeService } from "./app.ts";

const port = Number(process.env.PORT ?? "4021");
const host = process.env.HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535");

const service = await createCladeService(process.env);
setInterval(() => void service.reconcile(), 7000).unref();
void service.reconcile();

service.app.listen(port, host, () => {
  console.log(`Clade listening on http://${host}:${port} (${service.paid ? "Hedera testnet x402" : "free local mode"})`);
});
