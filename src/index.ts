import "dotenv/config";
import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { Horizon } from "@stellar/stellar-sdk";

// ─── Types ────────────────────────────────────────────────────────────────────

interface Transfer {
  id: string;
  sender: string;
  recipient: string;
  tokenContract: string;
  amount: string;
  sourceCurrency: string;
  destCurrency: string;
  status: "pending" | "settled" | "refunded";
  createdAt: string;
  expiryLedger: number;
  txHash?: string;
}

interface FxRate {
  pair: string;
  rate: number;
  updatedAt: string;
}

// ─── In-Memory Store (replace with PostgreSQL / Redis in production) ──────────

const transferStore = new Map<string, Transfer>();

// Pre-seed with mock transfers for demonstration
const mockTransfers: Transfer[] = [
  {
    id: "xfer_001",
    sender: "GD6...ALICE",
    recipient: "GB2...BOB",
    tokenContract: "USDC_CONTRACT_TESTNET",
    amount: "250.00",
    sourceCurrency: "NGN",
    destCurrency: "USD",
    status: "pending",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    expiryLedger: 5200000,
  },
  {
    id: "xfer_002",
    sender: "GC7...CAROL",
    recipient: "GF9...DAVE",
    tokenContract: "USDC_CONTRACT_TESTNET",
    amount: "80.00",
    sourceCurrency: "GHS",
    destCurrency: "USD",
    status: "settled",
    createdAt: new Date(Date.now() - 7_200_000).toISOString(),
    expiryLedger: 5190000,
    txHash: "abc123def456",
  },
];
mockTransfers.forEach((t) => transferStore.set(t.id, t));

// ─── Mock FX Rates ─────────────────────────────────────────────────────────────

const FX_RATES: Record<string, number> = {
  "NGN/USD": 0.00065,
  "GHS/USD": 0.073,
  "KES/USD": 0.0077,
  "ZAR/USD": 0.055,
  "EUR/USD": 1.085,
  "GBP/USD": 1.27,
  "USD/USDC": 1.0,
};

function getFxRate(from: string, to: string): FxRate | null {
  const pair = `${from}/${to}`;
  const reversePair = `${to}/${from}`;
  if (FX_RATES[pair]) {
    return { pair, rate: FX_RATES[pair], updatedAt: new Date().toISOString() };
  }
  if (FX_RATES[reversePair]) {
    return {
      pair,
      rate: parseFloat((1 / FX_RATES[reversePair]).toFixed(6)),
      updatedAt: new Date().toISOString(),
    };
  }
  return null;
}

// ─── Stellar Horizon Client ───────────────────────────────────────────────────

const isTestnet = (process.env.STELLAR_NETWORK ?? "testnet") === "testnet";
const HORIZON_URLS = {
  testnet: "https://horizon-testnet.stellar.org",
  mainnet: "https://horizon.stellar.org",
};

const horizon = new Horizon.Server(
  isTestnet ? HORIZON_URLS.testnet : HORIZON_URLS.mainnet
);

async function fetchStellarLedger(): Promise<number> {
  try {
    const ledger = await horizon.ledgers().order("desc").limit(1).call();
    return ledger.records[0]?.sequence ?? 0;
  } catch {
    return 0;
  }
}

// ─── App Bootstrap ────────────────────────────────────────────────────────────

async function buildApp() {
  const app = Fastify({
    logger: {
      transport: {
        target: "pino-pretty",
        options: { colorize: true, translateTime: "SYS:standard" },
      },
    },
  });

  // Security & middleware
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: process.env.ALLOWED_ORIGINS?.split(",") ?? ["http://localhost:3000"],
    methods: ["GET", "POST", "PATCH"],
  });
  await app.register(rateLimit, {
    max: 100,
    timeWindow: "1 minute",
    nameSpace: "global",
    keyGenerator: (req) => req.ip,
    errorResponseBuilder: (request, context) => ({
      statusCode: 429,
      error: "Too Many Requests",
      code: "RATE_LIMIT_EXCEEDED",
      message: `Rate limit exceeded for ${request.url}. Please try again later.`,
      retryAfter: context.after,
    }),
  });

  // OpenAPI docs
  await app.register(swagger, {
    openapi: {
      info: {
        title: "Cowrie-Remit API",
        description:
          "Off-chain FX oracle and transaction indexer for the Cowrie-Remit protocol.",
        version: "1.0.0",
        contact: { name: "Cowrie-Labs", url: "https://github.com/Cowrie-Labs" },
      },
      servers: [{ url: process.env.API_BASE_URL ?? "http://localhost:4000" }],
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  // ── Health ────────────────────────────────────────────────────────────────

  app.get(
    "/health",
    { schema: { description: "Health check", tags: ["System"] } },
    async (_req, reply) => {
      const ledger = await fetchStellarLedger();
      return reply.send({
        status: "ok",
        network: isTestnet ? "testnet" : "mainnet",
        latestLedger: ledger,
        timestamp: new Date().toISOString(),
      });
    }
  );

  // ── FX Rates ──────────────────────────────────────────────────────────────

  app.get<{ Querystring: { from: string; to: string } }>(
    "/fx/rate",
    {
      schema: {
        description: "Fetch mock FX conversion rate between two currencies.",
        tags: ["FX Oracle"],
        querystring: {
          type: "object",
          required: ["from", "to"],
          properties: {
            from: { type: "string" },
            to: { type: "string" },
          },
        },
      },
    },
    async (req, reply) => {
      const { from, to } = req.query;
      const rate = getFxRate(from.toUpperCase(), to.toUpperCase());
      if (!rate) {
        return reply.status(404).send({ error: `No rate found for ${from}/${to}` });
      }
      return reply.send(rate);
    }
  );

  app.get(
    "/fx/rates",
    { schema: { description: "List all supported FX rates.", tags: ["FX Oracle"] } },
    async (_req, reply) => {
      const rates: FxRate[] = Object.entries(FX_RATES).map(([pair, rate]) => ({
        pair,
        rate,
        updatedAt: new Date().toISOString(),
      }));
      return reply.send({ rates });
    }
  );

  // ── Transfers ─────────────────────────────────────────────────────────────

  app.get(
    "/transfers",
    {
      schema: {
        description: "List all cross-border transfer records.",
        tags: ["Transfers"],
      },
    },
    async (_req, reply) => {
      const transfers = Array.from(transferStore.values());
      return reply.send({ total: transfers.length, transfers });
    }
  );

  app.get(
    "/api/transactions",
    {
      schema: {
        description: "List recent transaction activity with stricter rate limiting.",
        tags: ["Transactions"],
      },
      config: {
        rateLimit: {
          max: 20,
          timeWindow: "1 minute",
          nameSpace: "transactions",
          keyGenerator: (req) => req.ip,
        },
      },
    },
    async (_req, reply) => {
      const transfers = Array.from(transferStore.values());
      return reply.send({ total: transfers.length, transactions: transfers });
    }
  );

  app.get<{ Params: { id: string } }>(
    "/transfers/:id",
    { schema: { description: "Get a single transfer by ID.", tags: ["Transfers"] } },
    async (req, reply) => {
      const record = transferStore.get(req.params.id);
      if (!record) {
        return reply.status(404).send({ error: "Transfer not found" });
      }
      return reply.send(record);
    }
  );

  app.post<{ Body: Omit<Transfer, "id" | "createdAt"> }>(
    "/transfers",
    {
      schema: {
        description: "Index a new pending transfer (called by the contract event listener).",
        tags: ["Transfers"],
        body: {
          type: "object",
          required: ["sender", "recipient", "tokenContract", "amount", "sourceCurrency", "destCurrency", "status", "expiryLedger"],
          properties: {
            sender: { type: "string" },
            recipient: { type: "string" },
            tokenContract: { type: "string" },
            amount: { type: "string" },
            sourceCurrency: { type: "string" },
            destCurrency: { type: "string" },
            status: { type: "string", enum: ["pending", "settled", "refunded"] },
            expiryLedger: { type: "number" },
            txHash: { type: "string" },
          },
        },
      },
    },
    async (req, reply) => {
      const id = `xfer_${Date.now()}`;
      const record: Transfer = {
        id,
        ...req.body,
        createdAt: new Date().toISOString(),
      };
      transferStore.set(id, record);
      return reply.status(201).send(record);
    }
  );

  app.patch<{ Params: { id: string }; Body: { status: Transfer["status"]; txHash?: string } }>(
    "/transfers/:id/status",
    {
      schema: {
        description: "Update the status of a transfer (settled / refunded).",
        tags: ["Transfers"],
      },
    },
    async (req, reply) => {
      const record = transferStore.get(req.params.id);
      if (!record) {
        return reply.status(404).send({ error: "Transfer not found" });
      }
      record.status = req.body.status;
      if (req.body.txHash) record.txHash = req.body.txHash;
      transferStore.set(req.params.id, record);
      return reply.send(record);
    }
  );

  return app;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const app = await buildApp();
  const port = parseInt(process.env.PORT ?? "4000", 10);
  const host = process.env.HOST ?? "0.0.0.0";

  try {
    await app.listen({ port, host });
    app.log.info(`Cowrie-Remit API running → http://${host}:${port}`);
    app.log.info(`OpenAPI docs         → http://${host}:${port}/docs`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

if (require.main === module) {
  void main();
}

export { buildApp, main };
