import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { money2 } from "@/lib/format";
import * as inv from "@/lib/inventory";

const SELECT = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

interface Choice {
  product: string;
  location: string;
  label: string;
}

/** Records stock used on a job. The request id stays the same on retry, so it can't count twice. */
function UsePart({ jobId, choices }: { jobId: string; choices: Choice[] }) {
  const qc = useQueryClient();
  const [pick, setPick] = useState("");
  const [qty, setQty] = useState("1");
  const [request, setRequest] = useState(() => crypto.randomUUID());
  const use = useMutation({
    mutationFn: () => {
      const [product, location] = pick.split("|");
      return inv.moveStock({ request, type: "job_use", product, location, quantity: Number(qty), job: jobId });
    },
    onSuccess: () => {
      toast.success("Part recorded on the job");
      setRequest(crypto.randomUUID());
      setPick("");
      setQty("1");
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ["inventory"] })]),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    use.mutate();
  };
  return (
    <form onSubmit={submit} className="flex flex-wrap gap-2">
      <select className={`${SELECT} min-w-[200px] flex-1`} required value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Part">
        <option value="">Choose a part…</option>
        {choices.map((c) => (
          <option key={`${c.product}|${c.location}`} value={`${c.product}|${c.location}`}>
            {c.label}
          </option>
        ))}
      </select>
      <Input className="w-20" type="number" step="any" min="0" required value={qty} onChange={(e) => setQty(e.target.value)} aria-label="Quantity" />
      <Button type="submit" disabled={use.isPending}>
        {use.isPending ? "Saving…" : "Use"}
      </Button>
    </form>
  );
}

/** Office view inside the job panel. */
export function JobMaterials({ jobId, currency }: { jobId: string; currency: string }) {
  const status = useQuery({ queryKey: ["inventory", "status"], queryFn: inv.inventoryStatus });
  const on = !!status.data?.visible;
  const manage = !!status.data?.can_manage;
  const used = useQuery({ queryKey: ["inventory", "job", jobId], queryFn: () => inv.jobMaterials(jobId), enabled: on });
  const products = useQuery({ queryKey: ["inventory", "products"], queryFn: inv.products, enabled: manage });
  const locations = useQuery({ queryKey: ["inventory", "locations"], queryFn: inv.locations, enabled: manage });
  const stock = useQuery({ queryKey: ["inventory", "stock"], queryFn: inv.stock, enabled: manage });
  if (!on) return null;
  const choices = (stock.data ?? [])
    .filter((s) => Number(s.quantity) > 0)
    .map((s) => ({
      product: s.product_id,
      location: s.location_id,
      label: `${products.data?.find((p) => p.id === s.product_id)?.name ?? "Part"} — ${locations.data?.find((l) => l.id === s.location_id)?.name ?? ""} (${Number(s.quantity)})`,
    }));
  const total = (used.data ?? []).reduce((sum, m) => sum + Number(m.quantity) * Number(m.unit_cost), 0);
  return (
    <section className="space-y-3 border-t border-border px-6 py-5">
      <h3 className="section-label">Materials and parts used</h3>
      {(used.data ?? []).map((m) => (
        <div key={m.id} className="flex justify-between gap-3 text-sm">
          <span>
            {Number(m.quantity)} × {m.description}
          </span>
          <span className="text-muted-foreground">{money2(Number(m.quantity) * Number(m.unit_cost), currency)}</span>
        </div>
      ))}
      <p className="text-sm font-semibold">Parts cost {money2(total, currency)}</p>
      {manage && <UsePart jobId={jobId} choices={choices} />}
    </section>
  );
}

/** A tech's phone view: only their own van or kit, no prices. */
export function VanParts({ jobId }: { jobId: string }) {
  const stock = useQuery({ queryKey: ["inventory", "mine"], queryFn: inv.myStock });
  if (!stock.data?.length) return null;
  return (
    <section className="card-surface space-y-3 p-4">
      <p className="font-semibold">Use a part from your stock</p>
      <UsePart
        jobId={jobId}
        choices={stock.data.map((s) => ({ product: s.product_id, location: s.location_id, label: `${s.name} — ${s.location_name} (${Number(s.quantity)} ${s.unit})` }))}
      />
    </section>
  );
}
