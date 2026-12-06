// pnpm control create | pause | resume
//
// The fleet kill switch on Hedera testnet. `create` makes an HCS topic whose submit key is the operator's key,
// so only the operator can post to it, and writes CLADE_CONTROL_TOPIC and CLADE_CONTROL_OPERATOR into .env.
// `pause` and `resume` post PAUSE or RESUME. Running agents poll the topic through Mirror Node every few seconds
// (src/control-topic.ts) and stop selling, or start again, without a restart.
import { Client, Hbar, PrivateKey, TopicCreateTransaction, TopicMessageSubmitTransaction } from "@hiero-ledger/sdk";
import { createControlTopic } from "./control-topic.ts";
import { setEnvValues } from "./env-file.ts";

const mirror = "https://testnet.mirrornode.hedera.com/api/v1";
const hashscan = (id: string) => `https://hashscan.io/testnet/transaction/${id}`;
const mirrorId = (id: string) => id.replace("@", "-").replace(/\.(\d{9})$/, "-$1");

async function control() {
  const [command, extra] = process.argv.slice(2);
  if (!command || extra || !["create", "pause", "resume"].includes(command)) throw new Error("Usage: pnpm control create|pause|resume");
  const operator = process.env.CLADE_HCS_OPERATOR?.trim();
  const key = process.env.CLADE_HCS_OPERATOR_KEY?.trim();
  if (!operator || !key) throw new Error("Set CLADE_HCS_OPERATOR and CLADE_HCS_OPERATOR_KEY in .env");
  const operatorKey = PrivateKey.fromStringECDSA(key);
  const client = Client.forTestnet().setOperator(operator, operatorKey);
  try {
    if (command === "create") {
      if (process.env.CLADE_CONTROL_TOPIC) throw new Error(`CLADE_CONTROL_TOPIC is already ${process.env.CLADE_CONTROL_TOPIC}; clear it first to make a new one`);
      const response = await new TopicCreateTransaction()
        .setTopicMemo("Clade fleet control: PAUSE / RESUME")
        .setSubmitKey(operatorKey.publicKey)
        .setMaxTransactionFee(new Hbar(5))
        .execute(client);
      const receipt = await response.getReceipt(client);
      const topic = receipt.topicId?.toString();
      if (!topic) throw new Error("No HCS topic was returned");
      await setEnvValues({ CLADE_CONTROL_TOPIC: topic, CLADE_CONTROL_OPERATOR: operator });
      console.log(JSON.stringify({
        topic, operator, status: receipt.status.toString(), transaction: response.transactionId.toString(),
        hashscan: hashscan(mirrorId(response.transactionId.toString())), topicLink: `https://hashscan.io/testnet/topic/${topic}`,
        env: "Updated .env: CLADE_CONTROL_TOPIC, CLADE_CONTROL_OPERATOR (restart the agents to load them)",
      }, null, 2));
      return;
    }

    const topic = process.env.CLADE_CONTROL_TOPIC?.trim();
    const controlOperator = process.env.CLADE_CONTROL_OPERATOR?.trim();
    if (!topic || controlOperator !== operator) throw new Error("Run pnpm control create first (the control operator must be CLADE_HCS_OPERATOR)");
    const action = command === "pause" ? "PAUSE" : "RESUME";
    const response = await new TopicMessageSubmitTransaction()
      .setTopicId(topic).setMessage(action).setMaxTransactionFee(new Hbar(1)).execute(client);
    const receipt = await response.getReceipt(client);
    const sequence = Number(receipt.topicSequenceNumber);

    // Confirm the message on Mirror Node through the same reader the agents use.
    const reader = createControlTopic(topic, operator);
    let seen = false;
    for (let attempt = 0; attempt < 20 && !seen; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      try {
        await reader.poll();
        const status = reader.status();
        seen = status.sequence === sequence && status.paused === (action === "PAUSE");
      } catch { /* Mirror Node lag; retry */ }
    }
    console.log(JSON.stringify({
      topic, action, sequence, status: receipt.status.toString(), mirrorVerified: seen,
      transaction: response.transactionId.toString(), hashscan: hashscan(mirrorId(response.transactionId.toString())),
      mirror: `${mirror}/topics/${topic}/messages/${sequence}`,
    }, null, 2));
    if (!seen) process.exitCode = 1;
  } finally {
    client.close();
  }
}

try {
  await control();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Control command failed");
  process.exitCode = 1;
}
