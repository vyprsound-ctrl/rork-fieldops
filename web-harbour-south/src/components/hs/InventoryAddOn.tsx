import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { confirmCheckout, openPortal, startInventoryCheckout } from "@/lib/billing";
import { shortDate } from "@/lib/format";
import { inventoryStatus } from "@/lib/inventory";

const PROVIDER = { stripe: "Stripe (card)", apple: "Apple", comp: "Provided by Harbour South" } as const;

export function InventoryAddOn() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const sessionId = params.get("addon") === "success" ? params.get("session_id") : null;
  const status = useQuery({ queryKey: ["inventory", "status"], queryFn: inventoryStatus });
  const confirmed = useRef(false);
  useEffect(() => {
    if (!sessionId || confirmed.current) return;
    confirmed.current = true;
    confirmCheckout(sessionId)
      .then(() => qc.invalidateQueries({ queryKey: ["inventory"] }))
      .catch((e: Error) => toast.error(e.message));
  }, [sessionId, qc]);
  const go = useMutation({
    mutationFn: (to: () => Promise<{ url: string }>) => to(),
    onSuccess: ({ url }) => window.location.assign(url),
    onError: (e: Error) => toast.error(e.message),
  });
  const s = status.data;
  if (!s?.visible) return null;
  return (
    <section className="card-surface mt-6 flex flex-wrap items-center justify-between gap-4 px-6 py-5">
      <div className="space-y-1">
        <h2 className="font-semibold">Inventory Management add-on</h2>
        <p className="text-sm text-muted-foreground">$14.99 USD a month per business, additional to your subscription. No per-user or per-vehicle charge.</p>
        <p className="text-sm">
          {s.active ? "Active" : s.status ? "Not active. Your inventory records are kept." : "Not added"}
          {s.status === "past_due" && " · the last payment failed, please update your card"}
          {s.provider && ` · ${PROVIDER[s.provider]}`}
          {s.started_at && ` · started ${shortDate(s.started_at)}`}
          {s.renews_at && s.active && ` · next billing ${shortDate(s.renews_at)}`}
          {s.cancel_at_period_end && s.expires_at && ` · ends ${shortDate(s.expires_at)}`}
        </p>
      </div>
      <div className="flex gap-2">
        {s.active && (
          <Button variant="outline" asChild>
            <Link to="/inventory">Open inventory</Link>
          </Button>
        )}
        {s.provider === "stripe" && (
          <Button variant="outline" disabled={go.isPending} onClick={() => go.mutate(openPortal)}>
            Manage billing
          </Button>
        )}
        {!s.active && s.on_sale && (
          <Button disabled={go.isPending} onClick={() => go.mutate(startInventoryCheckout)} className="bg-brand-orange hover:bg-brand-orange/90">
            Add for $14.99/month
          </Button>
        )}
      </div>
    </section>
  );
}
