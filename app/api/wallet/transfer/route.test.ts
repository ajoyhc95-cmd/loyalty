import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { connectMock } = vi.hoisted(() => ({ connectMock: vi.fn() }));

vi.mock("@/lib/db", () => ({ db: { connect: connectMock } }));
vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {
    constructor(message: string, readonly status: number) {
      super(message);
    }
  },
  errorResponse: (_error: unknown, fallback: string) =>
    new Response(JSON.stringify({ error: fallback }), { status: 500 }),
  requireUser: () => ({
      user: { id: "customer-1", role: "customer", userId: "CUS-1" },
      response: null,
  }),
}));

import { POST } from "./route";

describe("wallet account transfers", () => {
  let queries: Array<{ sql: string; params: unknown[] }>;
  let chargePercentage: string;

  beforeEach(() => {
    queries = [];
    chargePercentage = "10";
    connectMock.mockResolvedValue({
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes("SELECT id, wallet_id, points FROM wallets")) {
          return { rows: [{ id: "wallet-1", wallet_id: "WAL-1", points: "100" }], rowCount: 1 };
        }
        if (sql.includes("SELECT id, account_number, balance FROM accounts")) {
          return { rows: [{ id: "account-1", account_number: "ACC-1", balance: "50" }], rowCount: 1 };
        }
        if (sql.includes("SELECT setting_value FROM system_settings")) {
          return { rows: [{ setting_value: chargePercentage }], rowCount: 1 };
        }
        if (sql.includes("account_type = 'admin_secondary'")) {
          return { rows: [{ id: "secondary-1", balance: "10" }], rowCount: 1 };
        }
        if (sql.includes("SELECT balance FROM accounts WHERE id")) {
          return { rows: [{ balance: "20" }], rowCount: 1 };
        }
        if (sql.includes("RETURNING id")) return { rows: [{ id: "transaction-1" }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    });
  });

  async function transfer(direction: string, points = 10) {
    const request = new NextRequest("http://localhost/api/wallet/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ direction, points }),
    });
    const response = await POST(request);
    return { response, body: await response.json() };
  }

  it("moves points from the primary account into the wallet", async () => {
    const { response, body } = await transfer("primary_to_wallet");

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, walletBalance: 110, primaryBalance: 40 });
    expect(queries).toContainEqual({
      sql: "UPDATE wallets SET points = $1 WHERE id = $2",
      params: [110, "wallet-1"],
    });
    expect(queries).toContainEqual({
      sql: "UPDATE accounts SET balance = $1 WHERE id = $2",
      params: [40, "account-1"],
    });
    expect(queries.some(({ sql }) => sql === "COMMIT")).toBe(true);
  });

  it("moves wallet points into the primary account and records the charge", async () => {
    const { response, body } = await transfer("wallet_to_primary");

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, charge: 1, netPoints: 9, walletBalance: 90, primaryBalance: 59 });
    expect(queries).toContainEqual({
      sql: "UPDATE wallets SET points = $1 WHERE id = $2",
      params: [90, "wallet-1"],
    });
    expect(queries).toContainEqual({
      sql: "UPDATE accounts SET balance = $1 WHERE id = $2",
      params: [59, "account-1"],
    });
    expect(queries.some(({ sql }) => sql.includes("account_type = 'admin_secondary'"))).toBe(true);
    expect(queries.some(({ sql }) => sql === "COMMIT")).toBe(true);
  });

  it("allows a 100% charge without attempting a zero-delta ledger entry", async () => {
    chargePercentage = "100";

    const { response, body } = await transfer("wallet_to_primary");

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, charge: 10, netPoints: 0, walletBalance: 90, primaryBalance: 50 });
    const ledgerInserts = queries.filter(({ sql }) => sql.includes("INSERT INTO ledger_entries"));
    expect(ledgerInserts).toHaveLength(1);
    expect(ledgerInserts[0].params).toEqual(["transaction-1", "secondary-1", 10, 20]);
    expect(queries.some(({ sql }) => sql === "COMMIT")).toBe(true);
  });
});
