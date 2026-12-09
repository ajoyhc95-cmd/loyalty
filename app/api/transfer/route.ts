import { NextRequest, NextResponse } from "next/server";
import { ApiError, errorResponse, requireUser } from "@/lib/api";
import { db } from "@/lib/db";
import { recordLedgerTransaction } from "@/lib/ledger";
import { newTransactionCode, parsePoints } from "@/lib/points";

const targetRoles: Record<string, string[]> = {
  admin: ["agent", "merchant", "customer"],
  customer: ["merchant", "agent", "customer"],
  merchant: ["customer", "merchant"],
  agent: ["customer", "merchant", "agent"],
};

export async function POST(request: NextRequest) {
  const auth = requireUser(request, ["admin", "customer", "merchant"]);
  if (auth.response) return auth.response;
  const body: unknown = await request.json().catch(() => null);
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const points = parsePoints(data.points);
  const recipient = typeof data.recipient === "string" ? data.recipient.trim() : "";
  const destination = data.destination === "wallet" ? "wallet" : "primary";
  if (!points || !recipient) return NextResponse.json({ error: "Enter a recipient and a positive amount (up to two decimal places)." }, { status: 400 });

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const sourceType = auth.user!.role === "admin" ? "admin_primary" : auth.user!.role;
    const source = await client.query(
      "SELECT id, balance FROM accounts WHERE owner_user_id = $1 AND account_type = $2 FOR UPDATE",
      [auth.user!.id, sourceType],
    );
    if (!source.rowCount) throw new ApiError("Your points account is not available.", 404);

    const target = await client.query(
      `SELECT a.id AS "accountId", a.account_type AS "accountType", u.id AS "userId", u.user_id AS "targetUserId", u.name, u.role
       FROM accounts a JOIN users u ON u.id = a.owner_user_id
       WHERE u.status = 'active' AND (lower(u.user_id) = lower($1) OR lower(a.account_number) = lower($1))
       LIMIT 1`,
      [recipient],
    );
    let targetAccountId: string | null = null;
    let targetWalletId: string | null = null;
    let targetUser: { accountId?: string; walletId?: string; userId: string; targetUserId: string; name: string; role: string } | null = null;

    if (destination === "wallet") {
      const walletTarget = await client.query(
        `SELECT w.id AS "walletId", w.wallet_id AS "walletNumber", u.id AS "userId",
                u.user_id AS "targetUserId", u.name, u.role
         FROM wallets w JOIN users u ON u.id = w.owner_user_id
         WHERE u.status = 'active'
           AND (lower(u.user_id) = lower($1) OR lower(w.wallet_id) = lower($1))
         LIMIT 1`,
        [recipient],
      );
      if (!walletTarget.rowCount) throw new ApiError("No active wallet matches that user ID or wallet number.", 404);
      targetWalletId = walletTarget.rows[0].walletId;
      targetUser = walletTarget.rows[0];
    } else {
      if (!target.rowCount) throw new ApiError("No active primary account matches that ID or account number.", 404);
      targetAccountId = target.rows[0].accountId;
      targetUser = target.rows[0];
    }

    if (!targetUser) throw new ApiError("No active account matches that ID or account number.", 404);
    if (targetUser.userId === auth.user!.id) throw new ApiError("You cannot transfer points to yourself.", 400);
    const allowed = targetRoles[auth.user!.role] ?? [];
    if (!allowed.includes(targetUser.role)) throw new ApiError("Transfers to that account type are not allowed.", 403);

    if (targetWalletId) {
      if (auth.user!.role !== "admin") throw new ApiError("Only the Admin can distribute points directly to a Wallet.", 403);
      const walletTarget = await client.query("SELECT id, wallet_id, points FROM wallets WHERE id = $1 FOR UPDATE", [targetWalletId]);
      if (!walletTarget.rowCount) throw new ApiError("The destination wallet is no longer available.", 404);
      const reserved = await client.query("SELECT COALESCE(SUM(points), 0) AS points FROM coupons WHERE status = 'available'");
      const sourceBalance = Number(source.rows[0].balance);
      if (sourceBalance - points < Number(reserved.rows[0].points)) {
        throw new ApiError("That transfer would use points reserved for unredeemed product coupons.", 409);
      }
      const nextSourceBalance = Number((sourceBalance - points).toFixed(2));
      if (nextSourceBalance < 0) throw new ApiError("Insufficient points balance.", 409);
      await client.query("UPDATE accounts SET balance = $1 WHERE id = $2", [nextSourceBalance, source.rows[0].id]);
      const walletBalance = Number(walletTarget.rows[0].points) + points;
      await client.query("UPDATE wallets SET points = $1 WHERE id = $2", [walletBalance, targetWalletId]);
      const transactionCode = newTransactionCode();
      const pointTransaction = await client.query(
        `INSERT INTO point_transactions (transaction_code, category, points, created_by, description)
         VALUES ($1, 'admin_wallet_distribution', $2, $3, $4) RETURNING id`,
        [transactionCode, points, auth.user!.id, `Points distributed to ${targetUser.name} (${targetUser.targetUserId}) wallet`],
      );
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, points_delta, balance_after)
         VALUES ($1, $2, $3, $4)`,
        [pointTransaction.rows[0].id, source.rows[0].id, -points, nextSourceBalance],
      );
      await client.query(
        `INSERT INTO wallet_transactions
           (wallet_transaction_id, from_user, to_user, wallet_transaction_date, points_transfered, points_balance, category, destination_wallet_id, created_by)
         VALUES ($1, $2, $3, NOW(), $4, $5, 'admin_distribution', $6, $7)`,
        [transactionCode, auth.user!.userId, targetUser.targetUserId, points, walletBalance, targetWalletId, auth.user!.id],
      );
      await client.query("COMMIT");
      return NextResponse.json({ ok: true, transactionCode });
    }

    if (!targetAccountId) throw new ApiError("No active account matches that ID or account number.", 404);

    const txn = await recordLedgerTransaction(client, {
      category: auth.user!.role === "merchant" ? "merchant_discount" : auth.user!.role === "admin" ? "admin_distribution" : "customer_transfer",
      points,
      createdBy: auth.user!.id,
      description: `Points transferred to ${targetUser.name} (${targetUser.targetUserId})`,
      entries: [
        { accountId: source.rows[0].id, delta: -points },
        { accountId: targetAccountId, delta: points },
      ],
      validateBalances: auth.user!.role === "admin"
        ? async (balancesAfter) => {
            const reserved = await client.query("SELECT COALESCE(SUM(points), 0) AS points FROM coupons WHERE status = 'available'");
            if ((balancesAfter.get(source.rows[0].id) ?? 0) < Number(reserved.rows[0].points)) {
              throw new ApiError("That transfer would use points reserved for unredeemed product coupons.", 409);
            }
          }
        : undefined,
    });
    await client.query("COMMIT");
    return NextResponse.json({ ok: true, transactionCode: txn.transactionCode });
  } catch (error) {
    await client.query("ROLLBACK");
    return errorResponse(error, "Could not complete the transfer.");
  } finally {
    client.release();
  }
}
