import { describe, expect, it } from "vitest";
import { calculateWalletToPrimaryCharge } from "./wallet";

describe("Wallet to Primary transfer charges", () => {
  it.each([
    [100, 3, 3, 97],
    [100, 1, 1, 99],
    [50, 2, 1, 49],
    [1, 0.5, 0.01, 0.99],
  ])("calculates %s points at %s percent", (points, percentage, charge, netPoints) => {
    expect(calculateWalletToPrimaryCharge(points, percentage)).toEqual({ charge, netPoints });
  });

  it.each([
    [0, 3],
    [10, -1],
    [10, 100.01],
    [Number.NaN, 2],
  ])("rejects out-of-range values %s / %s", (points, percentage) => {
    expect(() => calculateWalletToPrimaryCharge(points, percentage)).toThrow(RangeError);
  });
});
