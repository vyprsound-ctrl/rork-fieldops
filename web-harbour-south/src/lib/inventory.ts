import { AppError, rows, rpc } from "@/lib/api";
import { supabase } from "@/lib/supabase";

export interface InventoryStatus {
  visible: boolean;
  on_sale: boolean;
  active: boolean;
  can_manage: boolean;
  status: string | null;
  provider: "stripe" | "apple" | "comp" | null;
  started_at: string | null;
  renews_at: string | null;
  expires_at: string | null;
  cancel_at_period_end: boolean;
}

export interface Product {
  id: string;
  name: string;
  sku: string;
  manufacturer: string;
  part_number: string;
  category: string;
  supplier_id: string | null;
  supplier_ref: string;
  unit: string;
  cost_price: number;
  sell_price: number;
  min_level: number;
  preferred_location_id: string | null;
  notes: string;
  archived_at: string | null;
}

export interface Location {
  id: string;
  name: string;
  kind: "warehouse" | "shelf" | "bin" | "vehicle" | "engineer";
  assigned_user_id: string | null;
  archived_at: string | null;
}

export interface Supplier {
  id: string;
  name: string;
  contact_name: string;
  email: string;
  phone: string;
  notes: string;
  archived_at: string | null;
}

export interface Movement {
  id: string;
  product_id: string;
  location_id: string;
  type: string;
  quantity: number;
  unit_cost: number;
  job_id: string | null;
  reverses_id: string | null;
  note: string;
  created_at: string;
}

export const inventoryStatus = () => rpc<InventoryStatus | null>("inventory_status");
export const products = () => rows<Product>(supabase.from("inventory_products").select("*").order("name"));
export const locations = () => rows<Location>(supabase.from("inventory_locations").select("*").order("name"));
export const suppliers = () => rows<Supplier>(supabase.from("inventory_suppliers").select("*").order("name"));
export const barcodes = () => rows<{ code: string; product_id: string }>(supabase.from("inventory_barcodes").select("code,product_id"));
export const stock = () => rows<{ product_id: string; location_id: string; quantity: number }>(supabase.from("inventory_stock").select("product_id,location_id,quantity"));
export const movements = () => rows<Movement>(supabase.from("inventory_movements").select("*").order("created_at", { ascending: false }).limit(500));
export const jobMaterials = (jobId: string) =>
  rows<{ id: string; description: string; quantity: number; unit_cost: number }>(
    supabase.from("job_parts").select("id,description,quantity,unit_cost").eq("job_id", jobId).order("created_at"),
  );
export interface VanStock {
  product_id: string;
  name: string;
  sku: string;
  unit: string;
  barcodes: string[];
  location_id: string;
  location_name: string;
  quantity: number;
}
export const myStock = () => rpc<VanStock[]>("inventory_my_stock");

export const moveStock = (m: {
  request: string;
  type: string;
  product: string;
  location: string;
  quantity: number;
  to?: string | null;
  job?: string | null;
  note?: string;
}) =>
  rpc("inventory_move", {
    p_request: m.request,
    p_type: m.type,
    p_product: m.product,
    p_location: m.location,
    p_quantity: m.quantity,
    p_to_location: m.to ?? null,
    p_job: m.job ?? null,
    p_note: m.note ?? "",
  });

export const reverseMovement = (id: string) => rpc("inventory_reverse", { p_movement: id, p_request: crypto.randomUUID() });

type Table = "inventory_products" | "inventory_locations" | "inventory_suppliers";

/** Creates or updates one record; returns its id. The database checks the role and the add-on. */
export async function saveRecord(table: Table, id: string | null, values: Record<string, unknown>): Promise<string> {
  const client = supabase.from(table) as unknown as {
    insert: (v: unknown) => { select: (c: string) => Promise<{ data: { id: string }[] | null; error: { code: string; message: string } | null }> };
    update: (v: unknown) => { eq: (c: string, id: string) => { select: (c: string) => Promise<{ data: { id: string }[] | null; error: { code: string; message: string } | null }> } };
  };
  const { data, error } = id ? await client.update(values).eq("id", id).select("id") : await client.insert(values).select("id");
  if (error?.code === "23505") throw new AppError(table === "inventory_products" ? "Another product already uses that SKU." : "That name is already in use.");
  if (error || !data?.[0]) throw new AppError("Couldn't save. Only the owner or an admin can change inventory while the add-on is active.");
  return data[0].id;
}

export async function setBarcodes(productId: string, next: string[], current: string[]): Promise<void> {
  const added = next.filter((c) => !current.includes(c));
  const removed = current.filter((c) => !next.includes(c));
  if (added.length) {
    const { error } = await supabase.from("inventory_barcodes").insert(added.map((code) => ({ code, product_id: productId })));
    if (error) throw new AppError(error.code === "23505" ? "One of those barcodes already belongs to another product. The other details were saved." : "Couldn't save the barcodes.");
  }
  if (removed.length) {
    const { error } = await supabase.from("inventory_barcodes").delete().eq("product_id", productId).in("code", removed);
    if (error) throw new AppError("Couldn't remove a barcode.");
  }
}

export function downloadCsv(name: string, table: (string | number)[][]) {
  // A leading = + - @ in text would run as a formula when opened in a spreadsheet.
  const cell = (v: string | number) => `"${(typeof v === "string" && /^[=+\-@]/.test(v) ? `'${v}` : String(v)).replace(/"/g, '""')}"`;
  const url = URL.createObjectURL(new Blob([table.map((r) => r.map(cell).join(",")).join("\n")], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  URL.revokeObjectURL(url);
}
