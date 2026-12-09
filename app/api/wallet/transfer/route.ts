import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { ApiError, errorResponse, requireUser } from "@/lib/api";
import { db } from "@/lib/db";
import { parsePoints } from "@/lib/points";
import { calculateWalletToPrimaryCharge } from "@/lib/wallet";

export async function POST(request: NextRequest) {
  const auth = requireUser(request, ["customer", "merchant", "agent"]);
  if (auth.response) return auth.response;
  const body: unknown = await request.json().catch(() => null);
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const points = parsePoints(data.points);
  const direction = data.direction;
  if (!points) return NextResponse.json({ error: "Enter a positive transfer amount." }, { status: 400 });
  if (direction !== "primary_to_wallet" && direction !== "wallet_to_primary") {
    return NextResponse.json({ error: "Choose a valid transfer direction." }, { status: 400 });
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const walletResult = await client.query(
      "SELECT id, wallet_id, points FROM wallets WHERE owner_user_id = $1 FOR UPDATE",
      [auth.user!.id],
    );
    const primaryResult = await client.query(
      "SELECT id, account_number, balance FROM accounts WHERE owner_user_id = $1 AND account_type = $2 FOR UPDATE",
      [auth.user!.id, auth.user!.role],
    );
    const chargeResult = direction === "wallet_to_primary"
      ? await client.query("SELECT setting_value FROM system_settings WHERE setting_key = $1", [`${auth.user!.role}_wallet_to_primary_charge`])
      : { rows: [] };
    if (!walletResult.rowCount) throw new ApiError("Your Wallet is missing.", 404);
    if (!primaryResult.rowCount) throw new ApiError("Your Primary Account is missing.", 404);

    const wallet = walletResult.rows[0];
    const primary = primaryResult.rows[0];
    const walletBalance = Number(wallet.points);
    const primaryBalance = Number(primary.balance);
    let charge = 0;
    let netPoints = points;
    let nextWalletBalance = walletBalance;
    let nextPrimaryBalance = primaryBalance;

    if (direction === "primary_to_wallet") {
      if (primaryBalance < points) throw new ApiError("Insufficient Primary Account balance.", 409);
      nextPrimaryBalance = Number((primaryBalance - points).toFixed(2));
      nextWalletBalance = Number((walletBalance + points).toFixed(2));
    } else {
      if (walletBalance < points) throw new ApiError("Insufficient Wallet balance.", 409);
      const percentage = Number(chargeResult.rows[0]?.setting_value ?? 0);
      if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
        throw new ApiError("The configured Wallet transfer charge is invalid.", 500);
      }
      ({ charge, netPoints } = calculateWalletToPrimaryCharge(points, percentage));
      nextWalletBalance = Number((walletBalance - points).toFixed(2));
      nextPrimaryBalance = Number((primaryBalance + netPoints).toFixed(2));
    }

    await client.query("UPDATE wallets SET points = $1 WHERE id = $2", [nextWalletBalance, wallet.id]);
    await client.query("UPDATE accounts SET balance = $1 WHERE id = $2", [nextPrimaryBalance, primary.id]);

    let secondaryId: string | null = null;
    if (charge > 0) {
      const secondary = await client.query(
        "SELECT id, balance FROM accounts WHERE account_type = 'admin_secondary' AND owner_user_id IS NOT NULL LIMIT 1 FOR UPDATE",
      );
      if (!secondary.rowCount) throw new ApiError("Admin Secondary Account is missing.", 500);
      secondaryId = secondary.rows[0].id;
      await client.query(
        "UPDATE accounts SET balance = $1 WHERE id = $2",
        [Number((Number(secondary.rows[0].balance) + charge).toFixed(2)), secondaryId],
      );
    }

    const transactionCode = `WTX-${randomUUID().toUpperCase()}`;
    const pointTransaction = await client.query(
      `INSERT INTO point_transactions (transaction_code, category, points, created_by, description)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [
        transactionCode,
        direction,
        points,
        auth.user!.id,
        direction === "primary_to_wallet"
          ? `Primary Account to Wallet · ${primary.account_number} -> ${wallet.wallet_id}`
          : `Wallet to Primary Account · ${wallet.wallet_id} -> ${primary.account_number} · charge ${charge.toFixed(2)}`,
      ],
    );
    const primaryDelta = direction === "primary_to_wallet" ? -points : netPoints;
    if (primaryDelta !== 0) {
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, points_delta, balance_after)
         VALUES ($1, $2, $3, $4)`,
        [pointTransaction.rows[0].id, primary.id, primaryDelta, nextPrimaryBalance],
      );
    }
    if (secondaryId) {
      const secondaryBalance = await client.query("SELECT balance FROM accounts WHERE id = $1", [secondaryId]);
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, points_delta, balance_after)
         VALUES ($1, $2, $3, $4)`,
        [pointTransaction.rows[0].id, secondaryId, charge, Number(secondaryBalance.rows[0].balance)],
      );
    }

    await client.query(
      `INSERT INTO wallet_transactions
       (wallet_transaction_id, from_user, to_user, wallet_transaction_date, points_transfered, points_balance, category, source_wallet_id, destination_wallet_id, charge_points, created_by)
       VALUES ($1, $2, $3, NOW(), $4, $5, $6, $7, $8, $9, $10)`,
      [
        transactionCode,
        direction === "primary_to_wallet" ? primary.account_number : wallet.wallet_id,
        direction === "primary_to_wallet" ? wallet.wallet_id : primary.account_number,
        points,
        nextWalletBalance,
        direction,
        wallet.id,
        wallet.id,
        charge,
        auth.user!.id,
      ],
    );

    await client.query("COMMIT");
    return NextResponse.json({
      ok: true,
      transactionCode,
      charge,
      netPoints,
      walletBalance: nextWalletBalance,
      primaryBalance: nextPrimaryBalance,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    return errorResponse(error, "Could not transfer between accounts.");
  } finally {
    client.release();
  }
}
