export function calculateWalletToPrimaryCharge(points: number, percentage: number) {
  if (!Number.isFinite(points) || points <= 0 || !Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
    throw new RangeError("Points and charge percentage are out of range.");
  }
  const charge = Number((points * percentage / 100).toFixed(2));
  return {
    charge,
    netPoints: Number((points - charge).toFixed(2)),
  };
}
