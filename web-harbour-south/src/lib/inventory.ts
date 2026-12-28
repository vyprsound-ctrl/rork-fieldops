import type { PostgrestError } from "@supabase/supabase-js";

import { AppError, rows, rpc } from "@/lib/api";
import { supabase } from "@/lib/supabase";

export interface InventoryStatus {
  visible: boolean;
  on_sale: boolean;
  active: boolean;
  can_manage: boolean;
  /** Office roles and inventory managers may read; managers and owners/admins may change. */
  can_view: boolean;
  is_manager: boolean;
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
  photo_path: string | null;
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

/** Reads every row, 1,000 at a time (the server's page size). */
async function all<T>(build: () => { range: (from: number, to: number) => PromiseLike<{ data: unknown; error: PostgrestError | null }> }): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const page = await rows<T>(build().range(from, from + 999));
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

export interface Barcode {
  code: string;
  product_id: string;
}
export interface StockLevel {
  product_id: string;
  location_id: string;
  quantity: number;
}

export const inventoryStatus = () => rpc<InventoryStatus | null>("inventory_status");
export const products = () => all<Product>(() => supabase.from("inventory_products").select("*").order("name").order("id"));
export const locations = () => all<Location>(() => supabase.from("inventory_locations").select("*").order("name").order("id"));
export const suppliers = () => all<Supplier>(() => supabase.from("inventory_suppliers").select("*").order("name").order("id"));
export const barcodes = () => all<Barcode>(() => supabase.from("inventory_barcodes").select("code,product_id").order("code"));
export const stock = () => all<StockLevel>(() => supabase.from("inventory_stock").select("product_id,location_id,quantity").order("product_id").order("location_id"));
export const movements = () => rows<Movement>(supabase.from("inventory_movements").select("*").order("created_at", { ascending: false }).limit(500));
/** Every entry between two dates (inclusive), for reports. */
export const movementsBetween = (from: string, to: string) =>
  all<Movement>(() =>
    supabase
      .from("inventory_movements")
      .select("*")
      .gte("created_at", new Date(`${from}T00:00:00`).toISOString())
      .lte("created_at", new Date(`${to}T23:59:59.999`).toISOString())
      .order("created_at", { ascending: false })
      .order("id"),
  );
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
  if (error && /fetch|network/i.test(error.message)) throw new AppError("Couldn't reach the server, so nothing was saved. Check your connection and try again.");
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

// ---------------------------------------------------------------- codes

/** QR labels carry this prefix, so a scan finds the product even without a barcode. */
export const labelCode = (productId: string) => `HSF:${productId}`;

/** Exact barcode, then our own QR label, then SKU. */
export function findByCode<P extends { id: string; sku: string }>(code: string, list: P[], codes: Barcode[]): P | undefined {
  const c = code.trim();
  if (!c) return undefined;
  const linked = codes.find((b) => b.code === c)?.product_id;
  const id = linked ?? (c.toUpperCase().startsWith("HSF:") ? c.slice(4).toLowerCase() : null);
  return (id ? list.find((p) => p.id === id) : undefined) ?? list.find((p) => p.sku !== "" && p.sku.toLowerCase() === c.toLowerCase());
}

export const UNKNOWN_CODE = "This barcode is not currently registered in your inventory.";

// ---------------------------------------------------------------- photos

const PHOTO_BUCKET = "inventory-photos";

/** Shrinks to 1,200 px on the long side and re-encodes as JPEG before uploading. */
async function shrink(file: File): Promise<Blob> {
  const image = await createImageBitmap(file).catch(() => {
    throw new AppError("That picture can't be read here. Use a JPEG or PNG.");
  });
  const scale = Math.min(1, 1200 / Math.max(image.width, image.height));
  const canvas = Object.assign(document.createElement("canvas"), {
    width: Math.round(image.width * scale),
    height: Math.round(image.height * scale),
  });
  const context = canvas.getContext("2d");
  if (!context) throw new AppError("Couldn't prepare the picture.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new AppError("Couldn't prepare the picture."))), "image/jpeg", 0.82));
}

export async function setPhoto(companyId: string, product: Product, file: File | null): Promise<void> {
  let path: string | null = null;
  if (file) {
    path = `${companyId}/${product.id}/${crypto.randomUUID()}.jpg`;
    const { error } = await supabase.storage.from(PHOTO_BUCKET).upload(path, await shrink(file), { contentType: "image/jpeg" });
    if (error) throw new AppError("Couldn't upload the picture. Check your connection and try again.");
  }
  await saveRecord("inventory_products", product.id, { photo_path: path });
  // The old picture is only removed once the product points elsewhere.
  if (product.photo_path) await supabase.storage.from(PHOTO_BUCKET).remove([product.photo_path]);
}

export async function photoUrls(paths: string[]): Promise<Record<string, string>> {
  if (!paths.length) return {};
  const { data, error } = await supabase.storage.from(PHOTO_BUCKET).createSignedUrls(paths, 3600);
  if (error) return {};
  return Object.fromEntries(data.flatMap((d) => (d.signedUrl && d.path ? [[d.path, d.signedUrl]] : [])));
}

// ---------------------------------------------------------------- purchase orders

export interface PurchaseOrder {
  id: string;
  number: string;
  supplier_id: string;
  location_id: string;
  status: "draft" | "sent" | "part_received" | "received" | "cancelled";
  notes: string;
  expected_on: string | null;
  created_at: string;
}
export interface PoLine {
  id: string;
  po_id: string;
  product_id: string;
  quantity: number;
  unit_cost: number;
  received_quantity: number;
}

export const purchaseOrders = () => all<PurchaseOrder>(() => supabase.from("inventory_purchase_orders").select("*").order("created_at", { ascending: false }).order("id"));
export const poLines = () => all<PoLine>(() => supabase.from("inventory_po_lines").select("*").order("po_id").order("id"));

export const savePo = (o: {
  id: string | null;
  supplier: string;
  location: string;
  lines: { product_id: string; quantity: number; unit_cost: number }[];
  notes: string;
  expected: string | null;
}) =>
  rpc<string>("inventory_po_save", {
    p_po: o.id,
    p_supplier: o.supplier,
    p_location: o.location,
    p_lines: o.lines,
    p_notes: o.notes,
    p_expected: o.expected,
  });
export const setPoStatus = (id: string, status: "sent" | "cancelled") => rpc("inventory_po_set_status", { p_po: id, p_status: status });
export const receivePo = (id: string, request: string, lines: { line_id: string; quantity: number }[]) =>
  rpc<string>("inventory_po_receive", { p_po: id, p_request: request, p_lines: lines });

export async function emailPo(orderId: string): Promise<void> {
  const { data, error } = await supabase.functions.invoke("inventory-po-email", { body: { orderId } });
  if (error) {
    const context = (error as { context?: Response }).context;
    const payload = context && typeof context.json === "function" ? ((await context.json().catch(() => null)) as { error?: string } | null) : null;
    throw new AppError(payload?.error ?? "Couldn't send the email. Check your connection and try again.");
  }
  if (!(data as { sent?: boolean })?.sent) throw new AppError((data as { error?: string })?.error ?? "Couldn't send the email.");
}

// ---------------------------------------------------------------- stocktakes

export interface Stocktake {
  id: string;
  location_id: string;
  status: "open" | "completed" | "cancelled";
  note: string;
  started_at: string;
  completed_at: string | null;
}
export interface StocktakeLine {
  stocktake_id: string;
  product_id: string;
  expected: number;
  counted: number | null;
}

export const stocktakes = () => rows<Stocktake>(supabase.from("inventory_stocktakes").select("*").order("started_at", { ascending: false }).limit(100));
export const stocktakeLines = (id: string) =>
  all<StocktakeLine>(() => supabase.from("inventory_stocktake_lines").select("stocktake_id,product_id,expected,counted").eq("stocktake_id", id).order("product_id"));
export const startStocktake = (location: string, note: string) => rpc<string>("inventory_stocktake_start", { p_location: location, p_note: note });
export const countStocktake = (id: string, product: string, counted: number) =>
  rpc("inventory_stocktake_count", { p_stocktake: id, p_product: product, p_counted: counted });
export const finishStocktake = (id: string, cancel: boolean) => rpc("inventory_stocktake_finish", { p_stocktake: id, p_cancel: cancel });

// ---------------------------------------------------------------- import

export interface ImportRow {
  name: string;
  sku: string;
  barcode: string;
  category: string;
  unit: string;
  cost: string;
  price: string;
  min_level: string;
  supplier: string;
  location: string;
  quantity: string;
}
export interface ImportResult {
  committed: boolean;
  errors: number;
  rows: { row: number; name: string; action: "create" | "update" | "error"; message: string | null }[];
}
export const importRows = (data: ImportRow[], commit: boolean) => rpc<ImportResult>("inventory_import", { p_rows: data, p_commit: commit });

// ---------------------------------------------------------------- invoices, managers, alerts

export interface UnbilledPart {
  product_id: string;
  name: string;
  quantity: number;
  unit_price: number;
}
export const unbilledParts = (invoiceId: string) => rpc<UnbilledPart[]>("inventory_unbilled_parts", { p_invoice: invoiceId });
export const billParts = (invoiceId: string) => rpc<number>("inventory_bill_parts", { p_invoice: invoiceId });

export const managers = () => rows<{ user_id: string }>(supabase.from("inventory_managers").select("user_id"));
export const setManager = (userId: string, on: boolean) => rpc("inventory_set_manager", { p_user: userId, p_on: on });

export const lowStockCount = async (): Promise<number> => {
  const { count, error } = await supabase.from("inventory_alerts").select("id", { count: "exact", head: true }).is("resolved_at", null);
  return error ? 0 : (count ?? 0);
};
