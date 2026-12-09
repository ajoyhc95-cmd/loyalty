import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/api";
import { db } from "@/lib/db";

const expectedScores = [0, 25, 50, 75, 100];

export async function GET(request: NextRequest) {
  const auth = requireUser(request, ["admin"]);
  if (auth.response) return auth.response;
  const [plans, charges] = await Promise.all([
    db.query("SELECT correct_answers_percentage AS score, customer_percentage AS customer, admins_commission_percentage AS admin, agents_commission_percentage AS agent FROM plans ORDER BY correct_answers_percentage"),
    db.query("SELECT setting_key AS key, setting_value AS value FROM system_settings WHERE setting_key IN ('customer_wallet_to_primary_charge', 'merchant_wallet_to_primary_charge', 'agent_wallet_to_primary_charge')"),
  ]);
  const chargeMap = Object.fromEntries(charges.rows.map((row) => [row.key, Number(row.value)]));
  return NextResponse.json({
    plans: plans.rows,
    charges: {
      customer: chargeMap.customer_wallet_to_primary_charge ?? 3,
      merchant: chargeMap.merchant_wallet_to_primary_charge ?? 1,
      agent: chargeMap.agent_wallet_to_primary_charge ?? 2,
    },
  });
}

export async function PUT(request: NextRequest) {
  const auth = requireUser(request, ["admin"]);
  if (auth.response) return auth.response;
  const body: unknown = await request.json().catch(() => null);
  const rows = body && typeof body === "object" ? (body as Record<string, unknown>).plans : null;
  const charges = body && typeof body === "object" ? (body as Record<string, unknown>).charges : null;
  if (!Array.isArray(rows) || rows.length !== expectedScores.length) {
    return NextResponse.json({ error: "Provide all five score plans." }, { status: 400 });
  }

  const validated: Array<{ score: number; customer: number; admin: number; agent: number }> = [];
  for (const [index, raw] of rows.entries()) {
    if (typeof raw !== "object" || raw === null) return NextResponse.json({ error: "Invalid plan data." }, { status: 400 });
    const row = raw as Record<string, unknown>;
    const score = Number(row.score);
    const customer = Number(row.customer);
    const admin = Number(row.admin);
    const agent = Number(row.agent);
    if (
      score !== expectedScores[index] ||
      [customer, admin, agent].some((value) => !Number.isFinite(value) || value < 0 || value > 100) ||
      Math.round((customer + admin + agent) * 100) !== 10_000 ||
      customer + admin === 0
    ) return NextResponse.json({ error: "Each plan must use the listed score and shares totaling exactly 100%." }, { status: 400 });
    validated.push({ score, customer, admin, agent });
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    for (const plan of validated) {
      const result = await client.query(
        `UPDATE plans SET customer_percentage = $1, admins_commission_percentage = $2, agents_commission_percentage = $3
         WHERE correct_answers_percentage = $4`,
        [plan.customer, plan.admin, plan.agent, plan.score],
      );
      if (result.rowCount !== 1) throw new Error(`Missing plan for ${plan.score}% correct answers.`);
    }
    if (charges && typeof charges === "object") {
      const chargeRows = charges as Record<string, unknown>;
      for (const role of ["customer", "merchant", "agent"] as const) {
        const value = Number(chargeRows[role]);
        if (!Number.isFinite(value) || value < 0 || value > 100) {
          throw new Error(`Invalid ${role} wallet transfer charge.`);
        }
        await client.query(
          "UPDATE system_settings SET setting_value = $1 WHERE setting_key = $2",
          [value, `${role}_wallet_to_primary_charge`],
        );
      }
    }
    await client.query("COMMIT");
    return NextResponse.json({ ok: true });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Plan update failed:", error);
    return NextResponse.json({ error: "Could not save point plans." }, { status: 500 });
  } finally {
    client.release();
  }
}
