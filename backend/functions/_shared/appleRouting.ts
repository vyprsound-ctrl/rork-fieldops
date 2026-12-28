/// Which database function owns an App Store product. The Inventory add-on is a
/// separate subscription and must never be applied to the company's plan.
export const INVENTORY_APPLE_PRODUCT = "com.harboursouth.fieldops.inventory.monthly";

export function appleTarget(productId: string): {
  table: "company_subscriptions" | "inventory_subscriptions";
  rpc: "apple_apply_transaction" | "inventory_apply_apple";
} {
  return productId === INVENTORY_APPLE_PRODUCT
    ? { table: "inventory_subscriptions", rpc: "inventory_apply_apple" }
    : { table: "company_subscriptions", rpc: "apple_apply_transaction" };
}

export function appleRpcArgs(
  companyId: string,
  transaction: { productId: string },
  renewal: unknown,
  source: "app" | "notification",
): Record<string, unknown> {
  const args = { p_company: companyId, p_transaction: transaction, p_renewal: renewal };
  return appleTarget(transaction.productId).rpc === "inventory_apply_apple" ? args : { ...args, p_source: source };
}
