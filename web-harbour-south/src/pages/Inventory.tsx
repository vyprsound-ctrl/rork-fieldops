import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Download, Package, Plus, Search } from "lucide-react";
import { toast } from "sonner";

import { Page } from "@/components/hs/AppShell";
import { EmptyState, LoadingRows, PageHeader } from "@/components/hs/primitives";
import { Field } from "@/components/hs/crm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { money2, shortDate } from "@/lib/format";
import { useWorkspace } from "@/lib/session";
import { members } from "@/lib/team";
import * as inv from "@/lib/inventory";

const SELECT = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

type Values = Record<string, string>;
interface FieldDef {
  key: string;
  label: string;
  type?: "number" | "email";
  required?: boolean;
  options?: [string, string][];
}
interface FormState {
  title: string;
  fields: FieldDef[];
  values: Values;
  submit: (v: Values) => Promise<unknown>;
}

/** One dialog for every inventory form. Nothing shows as saved until the server says so. */
function FormDialog({ form, onClose }: { form: FormState; onClose: () => void }) {
  const qc = useQueryClient();
  const [values, setValues] = useState(form.values);
  const save = useMutation({
    mutationFn: () => form.submit(values),
    onSuccess: () => {
      toast.success("Saved");
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => qc.invalidateQueries({ queryKey: ["inventory"] }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{form.title}</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          {form.fields.map((f) => (
            <Field key={f.key} label={f.label}>
              {f.options ? (
                <select className={SELECT} required={f.required} value={values[f.key] ?? ""} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}>
                  <option value="">{f.required ? "Choose…" : "None"}</option>
                  {f.options.map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              ) : (
                <Input type={f.type ?? "text"} step={f.type === "number" ? "any" : undefined} required={f.required} value={values[f.key] ?? ""} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />
              )}
            </Field>
          ))}
          <DialogFooter className="sm:col-span-2">
            <Button type="submit" disabled={save.isPending} className="bg-brand-orange hover:bg-brand-orange/90">
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="card-surface overflow-x-auto">
      <table className="w-full min-w-[720px] text-sm [&_td]:px-4 [&_td]:py-3 [&_th]:px-4 [&_th]:py-2.5 [&_tbody_tr]:border-t [&_tbody_tr]:border-border">
        <thead className="bg-secondary/50 text-left text-xs text-muted-foreground">
          <tr>
            {head.map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export default function Inventory() {
  const ws = useWorkspace();
  const status = useQuery({ queryKey: ["inventory", "status"], queryFn: inv.inventoryStatus });
  const products = useQuery({ queryKey: ["inventory", "products"], queryFn: inv.products });
  const locations = useQuery({ queryKey: ["inventory", "locations"], queryFn: inv.locations });
  const suppliers = useQuery({ queryKey: ["inventory", "suppliers"], queryFn: inv.suppliers });
  const codes = useQuery({ queryKey: ["inventory", "barcodes"], queryFn: inv.barcodes });
  const stock = useQuery({ queryKey: ["inventory", "stock"], queryFn: inv.stock });
  const moves = useQuery({ queryKey: ["inventory", "movements"], queryFn: inv.movements });
  const team = useQuery({ queryKey: ["inventory", "team"], queryFn: members, enabled: ws.can("usersRead") });
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [lowOnly, setLowOnly] = useState(false);
  const [form, setForm] = useState<FormState | null>(null);
  const reverse = useReverse();

  const P = products.data ?? [];
  const L = (locations.data ?? []).filter((l) => !l.archived_at);
  const S = suppliers.data ?? [];
  const canManage = status.data?.can_manage ?? false;
  const total = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of stock.data ?? []) map.set(s.product_id, (map.get(s.product_id) ?? 0) + Number(s.quantity));
    return map;
  }, [stock.data]);
  const codesOf = (id: string) => (codes.data ?? []).filter((c) => c.product_id === id).map((c) => c.code);
  const locationName = (id: string) => (locations.data ?? []).find((l) => l.id === id)?.name ?? "—";
  const productName = (id: string) => P.find((p) => p.id === id)?.name ?? "—";
  const low = P.filter((p) => !p.archived_at && Number(p.min_level) > 0 && (total.get(p.id) ?? 0) <= Number(p.min_level));
  const out = P.filter((p) => !p.archived_at && (total.get(p.id) ?? 0) === 0);
  const value = P.reduce((sum, p) => sum + (total.get(p.id) ?? 0) * Number(p.cost_price), 0);

  const q = query.trim().toLowerCase();
  const list = P.filter((p) => (showArchived || !p.archived_at) && (!lowOnly || low.includes(p))).filter(
    (p) => !q || [p.name, p.sku, p.manufacturer, p.part_number, p.category, ...codesOf(p.id)].some((s) => s.toLowerCase().includes(q)),
  );
  // A keyboard barcode scanner types the code into the search box.
  const unknownCode = /^\d{8,14}$/.test(q) && !codes.isLoading && !(codes.data ?? []).some((c) => c.code.toLowerCase() === q);

  const locationOptions = L.map((l): [string, string] => [l.id, l.name]);

  const editProduct = (p?: inv.Product, barcode = "") =>
    setForm({
      title: p ? "Edit product" : "New product",
      fields: [
        { key: "name", label: "Name", required: true },
        { key: "sku", label: "SKU" },
        { key: "manufacturer", label: "Manufacturer" },
        { key: "part_number", label: "Manufacturer part number" },
        { key: "category", label: "Category (type your own)" },
        { key: "unit", label: "Unit", required: true },
        { key: "cost_price", label: "Cost price", type: "number", required: true },
        { key: "sell_price", label: "Selling price", type: "number", required: true },
        { key: "min_level", label: "Minimum stock level", type: "number", required: true },
        { key: "barcodes", label: "Barcodes (separate with commas)" },
        { key: "supplier_id", label: "Supplier", options: S.map((s) => [s.id, s.name]) },
        { key: "supplier_ref", label: "Supplier reference" },
        { key: "preferred_location_id", label: "Preferred location", options: locationOptions },
        { key: "notes", label: "Notes" },
        ...(p ? [{ key: "archived", label: "Status", options: [["yes", "Archived"]] as [string, string][] }] : []),
      ],
      values: p
        ? {
            ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v === null ? "" : String(v)])),
            barcodes: codesOf(p.id).join(", "),
            archived: p.archived_at ? "yes" : "",
          }
        : { unit: "each", cost_price: "0", sell_price: "0", min_level: "0", barcodes: barcode },
      submit: async (v) => {
        const text = (k: string) => (v[k] ?? "").trim();
        const id = await inv.saveRecord("inventory_products", p?.id ?? null, {
          name: text("name"),
          sku: text("sku"),
          manufacturer: text("manufacturer"),
          part_number: text("part_number"),
          category: text("category"),
          unit: text("unit"),
          cost_price: Number(v.cost_price),
          sell_price: Number(v.sell_price),
          min_level: Number(v.min_level),
          supplier_id: v.supplier_id || null,
          supplier_ref: text("supplier_ref"),
          preferred_location_id: v.preferred_location_id || null,
          notes: text("notes"),
          archived_at: v.archived === "yes" ? (p?.archived_at ?? new Date().toISOString()) : null,
        });
        const next = [...new Set(text("barcodes").split(",").map((c) => c.trim()).filter(Boolean))];
        await inv.setBarcodes(id, next, p ? codesOf(p.id) : []);
      },
    });

  const change = (p: inv.Product) => {
    const request = crypto.randomUUID();
    setForm({
      title: `Stock change: ${p.name}`,
      fields: [
        {
          key: "type",
          label: "What happened",
          required: true,
          options: [
            ["received", "Received"],
            ["opening", "Opening stock"],
            ["transfer", "Transfer to another location"],
            ["adjustment", "Adjustment (+ or −, needs a reason)"],
            ["damaged", "Damaged"],
            ["lost", "Lost"],
            ["returned", "Returned to stock"],
            ["supplier_return", "Returned to supplier"],
            ["stocktake", "Stock count (enter the total counted)"],
          ],
        },
        { key: "location", label: "Location", required: true, options: locationOptions },
        { key: "quantity", label: "Quantity", type: "number", required: true },
        { key: "to", label: "Destination (transfers only)", options: locationOptions },
        { key: "note", label: "Note or reason" },
      ],
      values: { type: "received", location: p.preferred_location_id ?? "" },
      submit: (v) => inv.moveStock({ request, type: v.type, product: p.id, location: v.location, quantity: Number(v.quantity), to: v.to || null, note: v.note }),
    });
  };

  const editLocation = (l?: inv.Location) =>
    setForm({
      title: l ? "Edit location" : "New location",
      fields: [
        { key: "name", label: "Name", required: true },
        { key: "kind", label: "Type", required: true, options: [["warehouse", "Warehouse"], ["shelf", "Shelf"], ["bin", "Bin"], ["vehicle", "Van / vehicle"], ["engineer", "Tech's own kit"]] },
        { key: "assigned_user_id", label: "Assigned tech (can use this stock on jobs)", options: (team.data ?? []).filter((m) => m.status === "active").map((m) => [m.id, m.name]) },
      ],
      values: { name: l?.name ?? "", kind: l?.kind ?? "warehouse", assigned_user_id: l?.assigned_user_id ?? "" },
      submit: (v) => inv.saveRecord("inventory_locations", l?.id ?? null, { name: v.name.trim(), kind: v.kind, assigned_user_id: v.assigned_user_id || null }),
    });

  const editSupplier = (s?: inv.Supplier) =>
    setForm({
      title: s ? "Edit supplier" : "New supplier",
      fields: [
        { key: "name", label: "Name", required: true },
        { key: "contact_name", label: "Contact" },
        { key: "email", label: "Email", type: "email" },
        { key: "phone", label: "Phone" },
        { key: "notes", label: "Notes" },
      ],
      values: { name: s?.name ?? "", contact_name: s?.contact_name ?? "", email: s?.email ?? "", phone: s?.phone ?? "", notes: s?.notes ?? "" },
      submit: (v) => inv.saveRecord("inventory_suppliers", s?.id ?? null, { name: v.name.trim(), contact_name: v.contact_name, email: v.email, phone: v.phone, notes: v.notes }),
    });

  const error = [status, products, locations, suppliers, stock, moves].find((r) => r.error)?.error as Error | undefined;
  const reversed = new Set((moves.data ?? []).map((m) => m.reverses_id));
  const exportStock = () =>
    inv.downloadCsv("inventory-stock.csv", [
      ["Product", "SKU", "Category", "Location", "Quantity", "Unit", "Cost price", "Value"],
      ...(stock.data ?? []).map((s) => {
        const p = P.find((x) => x.id === s.product_id);
        return [p?.name ?? "", p?.sku ?? "", p?.category ?? "", locationName(s.location_id), Number(s.quantity), p?.unit ?? "", Number(p?.cost_price ?? 0), Number(s.quantity) * Number(p?.cost_price ?? 0)];
      }),
    ]);
  const newButton = (label: string, onClick: () => void) =>
    canManage && (
      <Button onClick={onClick} className="press gap-1.5 bg-brand-orange hover:bg-brand-orange/90">
        <Plus className="h-4 w-4" /> {label}
      </Button>
    );

  return (
    <Page>
      <PageHeader
        title="Inventory"
        subtitle={`Stock value at cost ${money2(value, ws.company.currency_code)} · ${low.length} low · ${out.length} out of stock`}
        actions={
          <>
            <Button variant="outline" onClick={exportStock} className="gap-1.5">
              <Download className="h-4 w-4" /> Export CSV
            </Button>
            {newButton("Add product", () => editProduct())}
          </>
        }
      />
      {status.data && !status.data.active && (
        <p className="card-surface mb-4 px-5 py-4 text-sm">
          Inventory Management isn't active, so stock can't be changed. Your records are kept.{" "}
          {ws.me.role === "owner" && (
            <Link to="/billing" className="font-semibold text-primary">
              Go to Billing
            </Link>
          )}
        </p>
      )}
      {error && <p className="mb-4 text-sm text-destructive">{error.message}</p>}
      <Tabs defaultValue="stock">
        <TabsList>
          <TabsTrigger value="stock">Stock</TabsTrigger>
          <TabsTrigger value="locations">Locations</TabsTrigger>
          <TabsTrigger value="suppliers">Suppliers</TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
        </TabsList>

        <TabsContent value="stock" className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[240px] flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-meta" />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name, SKU, part number or barcode…" className="pl-9" />
            </div>
            <Button variant={lowOnly ? "default" : "outline"} onClick={() => setLowOnly(!lowOnly)}>
              Low stock ({low.length})
            </Button>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Archived
            </label>
          </div>
          {unknownCode && (
            <div className="card-surface flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-sm">
              This barcode is not currently registered in your inventory.
              {canManage && (
                <Button size="sm" variant="outline" onClick={() => editProduct(undefined, query.trim())}>
                  Create a product with it
                </Button>
              )}
            </div>
          )}
          {products.isLoading ? (
            <LoadingRows count={5} />
          ) : list.length === 0 ? (
            <EmptyState icon={Package} title={P.length ? "No products match" : "No products yet"} body={P.length ? "Try a different search or filter." : "Add a location, then your first product and its opening stock."} />
          ) : (
            <Table head={["Product", "Where", "In stock", "Cost", "Sell", ""]}>
              {list.map((p) => (
                <tr key={p.id}>
                  <td>
                    <p className="font-medium">
                      {p.name} {p.archived_at && <span className="text-xs text-meta">(archived)</span>}
                    </p>
                    <p className="text-xs text-muted-foreground">{[p.sku, p.manufacturer, p.part_number, p.category].filter(Boolean).join(" · ")}</p>
                  </td>
                  <td className="text-xs text-muted-foreground">
                    {(stock.data ?? []).filter((s) => s.product_id === p.id && Number(s.quantity) > 0).map((s) => `${locationName(s.location_id)}: ${Number(s.quantity)}`).join(", ") || "—"}
                  </td>
                  <td className={low.includes(p) || out.includes(p) ? "font-semibold text-destructive" : "font-semibold"}>
                    {total.get(p.id) ?? 0} {p.unit}
                    {out.includes(p) ? " · out" : low.includes(p) ? " · low" : ""}
                  </td>
                  <td>{money2(Number(p.cost_price), ws.company.currency_code)}</td>
                  <td>{money2(Number(p.sell_price), ws.company.currency_code)}</td>
                  <td className="whitespace-nowrap text-right">
                    {canManage && (
                      <>
                        <Button size="sm" variant="outline" onClick={() => (L.length ? change(p) : toast.error("Add a location first."))}>
                          Stock change
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => editProduct(p)}>
                          Edit
                        </Button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </TabsContent>

        <TabsContent value="locations" className="space-y-3">
          <div className="flex justify-end">{newButton("Add location", () => editLocation())}</div>
          <Table head={["Name", "Type", "Assigned to", ""]}>
            {L.map((l) => (
              <tr key={l.id}>
                <td className="font-medium">{l.name}</td>
                <td className="capitalize">{l.kind === "engineer" ? "tech" : l.kind}</td>
                <td>{(team.data ?? []).find((m) => m.id === l.assigned_user_id)?.name ?? "—"}</td>
                <td className="text-right">
                  {canManage && (
                    <Button size="sm" variant="ghost" onClick={() => editLocation(l)}>
                      Edit
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        </TabsContent>

        <TabsContent value="suppliers" className="space-y-3">
          <div className="flex justify-end">{newButton("Add supplier", () => editSupplier())}</div>
          <Table head={["Name", "Contact", "Email", "Phone", ""]}>
            {S.map((s) => (
              <tr key={s.id}>
                <td className="font-medium">{s.name}</td>
                <td>{s.contact_name}</td>
                <td>{s.email}</td>
                <td>{s.phone}</td>
                <td className="text-right">
                  {canManage && (
                    <Button size="sm" variant="ghost" onClick={() => editSupplier(s)}>
                      Edit
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        </TabsContent>

        <TabsContent value="history">
          <Table head={["Date", "Product", "Location", "Change", "Unit cost", "Note", ""]}>
            {(moves.data ?? []).map((m) => (
              <tr key={m.id}>
                <td className="whitespace-nowrap">{shortDate(m.created_at)}</td>
                <td>{productName(m.product_id)}</td>
                <td>{locationName(m.location_id)}</td>
                <td className="whitespace-nowrap capitalize">
                  {m.type.replace("_", " ")} {Number(m.quantity) > 0 ? "+" : ""}
                  {Number(m.quantity)}
                </td>
                <td>{money2(Number(m.unit_cost), ws.company.currency_code)}</td>
                <td className="text-muted-foreground">{m.note}</td>
                <td className="text-right">
                  {canManage && m.type !== "reversal" && !reversed.has(m.id) && (
                    <Button size="sm" variant="ghost" disabled={reverse.isPending} onClick={() => window.confirm("Add an opposite entry to reverse this? Both stay in the history.") && reverse.mutate(m.id)}>
                      Reverse
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
          <p className="pt-2 text-xs text-meta">Latest 500 entries. History can't be edited or deleted.</p>
        </TabsContent>
      </Tabs>
      {form && <FormDialog form={form} onClose={() => setForm(null)} />}
    </Page>
  );
}

function useReverse() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: inv.reverseMovement,
    onSuccess: () => toast.success("Reversed"),
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => qc.invalidateQueries({ queryKey: ["inventory"] }),
  });
}
