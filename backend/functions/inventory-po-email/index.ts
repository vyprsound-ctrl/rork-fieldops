/// Emails a purchase order to its supplier. The order is read as the signed-in
/// user, so row security and inventory_po_set_status() decide who may do this.
import { AuthError, corsHeaders, jsonResponse, requireAuth } from "../_shared/auth.ts";

const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const escapeHtml = (v: string) =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  try {
    const { supabase } = await requireAuth(req);
    const body = (await req.json().catch(() => ({}))) as { orderId?: string };
    const orderId = String(body.orderId ?? "");
    const { data: status } = await supabase.rpc("inventory_status");
    if ((status as { can_manage?: boolean } | null)?.can_manage !== true) {
      return jsonResponse({ error: "You don't have permission to send purchase orders." }, 403);
    }

    const { data: order } = await supabase.from("inventory_purchase_orders").select("*").eq("id", orderId).maybeSingle();
    if (!order) return jsonResponse({ error: "That order wasn't found." }, 404);
    if (!["draft", "sent"].includes(order.status)) return jsonResponse({ error: "That order can't be sent now." }, 400);

    const [{ data: supplier }, { data: company }, { data: lines, error: linesError }, { data: location }] = await Promise.all([
      supabase.from("inventory_suppliers").select("name,email,contact_name").eq("id", order.supplier_id).maybeSingle(),
      supabase.from("companies").select("name,business_email,currency_code").eq("id", order.company_id).maybeSingle(),
      supabase.from("inventory_po_lines").select("product_id,quantity,unit_cost").eq("po_id", order.id),
      supabase.from("inventory_locations").select("name").eq("id", order.location_id).maybeSingle(),
    ]);
    if (linesError || !lines?.length) return jsonResponse({ error: "That order has no items." }, 400);
    const to = String(supplier?.email ?? "").trim();
    if (!EMAIL.test(to)) return jsonResponse({ error: "Add an email address to this supplier first." }, 400);

    const apiKey = Deno.env.get("RESEND_API_KEY");
    const transport = Deno.env.get("RESEND_FROM_EMAIL");
    if (!apiKey || !transport) return jsonResponse({ error: "Email isn't set up yet. Print the order instead." }, 503);

    const { data: products } = await supabase.from("inventory_products")
      .select("id,name,sku,supplier_ref,unit").in("id", lines.map((l: { product_id: string }) => l.product_id));
    const byId = new Map((products ?? []).map((p: { id: string }) => [p.id, p]));
    const currency = company?.currency_code || "USD";
    const money = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency }).format(n);
    let total = 0;
    const rows = lines.map((l: { product_id: string; quantity: number; unit_cost: number }) => {
      const p = byId.get(l.product_id) as { name?: string; sku?: string; supplier_ref?: string; unit?: string } | undefined;
      const amount = Number(l.quantity) * Number(l.unit_cost);
      total += amount;
      return {
        ref: p?.supplier_ref || p?.sku || "",
        name: p?.name ?? "Item",
        qty: `${Number(l.quantity)} ${p?.unit ?? ""}`.trim(),
        cost: money(Number(l.unit_cost)),
        amount: money(amount),
      };
    });

    const business = String(company?.name ?? "Our business").replace(/[\r\n"<>;,]+/g, " ").trim().slice(0, 78);
    const address = (transport.match(/<([^>]+)>/)?.[1] ?? transport).trim();
    const heading = `Purchase order ${order.number} from ${business}`;
    const intro = [
      `Deliver to: ${location?.name ?? "our usual address"}`,
      order.expected_on ? `Required by: ${order.expected_on}` : "",
      order.notes ? `Notes: ${order.notes}` : "",
    ].filter(Boolean);
    const text = [heading, "", ...intro, "",
      ...rows.map((r: Record<string, string>) => `${r.qty} x ${r.name}${r.ref ? ` (${r.ref})` : ""} @ ${r.cost} = ${r.amount}`),
      "", `Total: ${money(total)}`].join("\n");
    const html = `<h2>${escapeHtml(heading)}</h2><p>${intro.map(escapeHtml).join("<br>")}</p>
<table cellpadding="6" style="border-collapse:collapse" border="1">
<tr><th align="left">Ref</th><th align="left">Item</th><th>Qty</th><th>Unit cost</th><th>Amount</th></tr>
${rows.map((r: Record<string, string>) =>
      `<tr><td>${escapeHtml(r.ref)}</td><td>${escapeHtml(r.name)}</td><td>${escapeHtml(r.qty)}</td><td>${escapeHtml(r.cost)}</td><td>${escapeHtml(r.amount)}</td></tr>`
    ).join("")}
</table><p><strong>Total: ${escapeHtml(money(total))}</strong></p>`;

    const reply = String(company?.business_email ?? "").trim();
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${business} <${address}>`,
        to: [to],
        subject: heading,
        html,
        text,
        ...(EMAIL.test(reply) ? { reply_to: reply } : {}),
      }),
    });
    if (!response.ok) {
      console.error("[inventory-po-email] provider refused", response.status);
      return jsonResponse({ error: "The email provider refused the message. The order was not marked as sent." }, 502);
    }
    const { error: markError } = await supabase.rpc("inventory_po_set_status", { p_po: order.id, p_status: "sent" });
    if (markError) console.error("[inventory-po-email] sent but not marked", markError.message);
    return jsonResponse({ sent: true });
  } catch (err) {
    if (err instanceof AuthError) return jsonResponse({ error: "Unauthorized" }, 401);
    console.error("[inventory-po-email]", err instanceof Error ? err.message : err);
    return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
  }
});
