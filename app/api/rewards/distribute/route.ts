import { NextRequest, NextResponse } from "next/server";
import { ApiError, errorResponse, requireUser } from "@/lib/api";
import { db } from "@/lib/db";
import { newTransactionCode, parsePoints, splitPoints } from "@/lib/points";

export async function POST(request: NextRequest) {
  const auth = requireUser(request, ["agent"]);
  if (auth.response) return auth.response;
  const body: unknown = await request.json().catch(() => null);
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const points = parsePoints(data.points);
  const recipient = typeof data.recipient === "string" ? data.recipient.trim() : "";
  const answers = data.answers;
  if (!points || !recipient || !Array.isArray(answers) || answers.length !== 4 || answers.some((answer) => typeof answer !== "object" || answer === null)) {
    return NextResponse.json({ error: "Provide a recipient, points, and answers to all four questions." }, { status: 400 });
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const questions = await client.query<{ id: string; correct_answer: string; answers: string[] }>(
      "SELECT id, correct_answer, answers FROM questions WHERE active = TRUE ORDER BY id LIMIT 4",
    );
    if (questions.rowCount !== 4) throw new ApiError("The quiz must have exactly four active questions configured.", 503);
    const submitted = new Map<string, string>(
      (answers as Array<{ questionId?: unknown; answer?: unknown }>).map((answer) => [String(answer.questionId), String(answer.answer)] as const),
    );
    if (new Set(submitted.keys()).size !== 4 || questions.rows.some((question) => !submitted.has(question.id))) {
      throw new ApiError("Answer each current quiz question exactly once.", 400);
    }
    if (questions.rows.some((question) => !question.answers.includes(submitted.get(question.id) ?? ""))) {
      throw new ApiError("Choose one of the listed answers for every question.", 400);
    }
    const correct = questions.rows.filter((question) => submitted.get(question.id) === question.correct_answer).length;
    const score = correct * 25;
    const plan = await client.query(
      `SELECT customer_percentage AS customer, admins_commission_percentage AS admin, agents_commission_percentage AS agent
       FROM plans WHERE correct_answers_percentage = $1`,
      [score],
    );
    if (!plan.rowCount) throw new ApiError(`No point plan is configured for a ${score}% score.`, 503);

    const customer = await client.query(
      `SELECT w.id AS "walletId", w.wallet_id AS "walletNumber", w.points AS "walletPoints",
              u.id AS "userId", u.user_id AS "targetUserId"
       FROM users u
       JOIN wallets w ON w.owner_user_id = u.id
       LEFT JOIN accounts a ON a.owner_user_id = u.id AND a.account_type = 'customer'
       WHERE u.status = 'active'
         AND (lower(u.user_id) = lower($1) OR lower(w.wallet_id) = lower($1) OR lower(a.account_number) = lower($1))
       LIMIT 1`,
      [recipient],
    );
    const agent = await client.query(
      "SELECT id, balance FROM accounts WHERE owner_user_id = $1 AND account_type = 'agent' FOR UPDATE",
      [auth.user!.id],
    );
    const secondary = await client.query(
      "SELECT id, balance FROM accounts WHERE account_type = 'admin_secondary' AND owner_user_id IS NOT NULL LIMIT 1 FOR UPDATE",
    );
    if (!customer.rowCount) throw new ApiError("No active customer matches that ID or account number.", 404);
    if (!agent.rowCount || !secondary.rowCount) throw new Error("Required points accounts are missing.");

    const percentages = plan.rows[0];
    const [customerShare, adminShare, agentShare] = splitPoints(points, [
      Number(percentages.customer),
      Number(percentages.admin),
      Number(percentages.agent),
    ]);
    const wallet = await client.query("SELECT id, wallet_id, points FROM wallets WHERE id = $1 FOR UPDATE", [customer.rows[0].walletId]);
    if (!wallet.rowCount) throw new ApiError("The customer's Wallet is missing.", 500);
    const agentBalance = Number(agent.rows[0].balance);
    const secondaryBalance = Number(secondary.rows[0].balance);
    const customerWalletBalance = Number(wallet.rows[0].points);
    const nextAgentBalance = Number((agentBalance - points + agentShare).toFixed(2));
    if (nextAgentBalance < 0) throw new ApiError("Insufficient Agent points balance.", 409);
    const nextSecondaryBalance = Number((secondaryBalance + adminShare).toFixed(2));
    const nextCustomerWalletBalance = Number((customerWalletBalance + customerShare).toFixed(2));
    await client.query("UPDATE accounts SET balance = $1 WHERE id = $2", [nextAgentBalance, agent.rows[0].id]);
    await client.query("UPDATE accounts SET balance = $1 WHERE id = $2", [nextSecondaryBalance, secondary.rows[0].id]);
    await client.query("UPDATE wallets SET points = $1 WHERE id = $2", [nextCustomerWalletBalance, wallet.rows[0].id]);

    const transactionCode = newTransactionCode();
    const pointTransaction = await client.query(
      `INSERT INTO point_transactions (transaction_code, category, points, created_by, description)
       VALUES ($1, 'agent_reward_distribution', $2, $3, $4) RETURNING id`,
      [transactionCode, points, auth.user!.id, `${points.toFixed(2)} points · ${score}% quiz · customer ${customerShare} · admin ${adminShare} · agent ${agentShare} · ${recipient}`],
    );
    await client.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, points_delta, balance_after)
       VALUES
         ($1, $2, $3, $4),
         ($1, $5, $6, $7)`,
      [pointTransaction.rows[0].id, agent.rows[0].id, -points + agentShare, nextAgentBalance, secondary.rows[0].id, adminShare, nextSecondaryBalance],
    );
    await client.query(
      `INSERT INTO wallet_transactions
       (wallet_transaction_id, from_user, to_user, wallet_transaction_date, points_transfered, points_balance, category, destination_wallet_id, created_by)
       VALUES ($1, $2, $3, NOW(), $4, $5, 'agent_reward', $6, $7)`,
      [transactionCode, auth.user!.userId, customer.rows[0].targetUserId ?? customer.rows[0].walletNumber, customerShare, nextCustomerWalletBalance, wallet.rows[0].id, auth.user!.id],
    );
    await client.query("COMMIT");
    return NextResponse.json({ ok: true, score, customerShare, adminShare, agentShare, transactionCode });
  } catch (error) {
    await client.query("ROLLBACK");
    return errorResponse(error, "Could not distribute reward points.");
  } finally {
    client.release();
  }
}
