import { useEffect, useState, type ReactNode } from "react";
import { ShieldCheck, LogOut, Download, Search } from "lucide-react";
import { toast } from "sonner";
import { supabase as db } from "@/lib/supabase";
import { downloadCsv } from "@/lib/spreadsheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AffiliateAdmin } from "./Affiliates";

type Row = Record<string, unknown>;
type Info = {
  role: string;
  permissions: string[];
  expires: string;
  plans: Row[];
  inventory: Row[];
} & Row;
async function api<T = Row[]>(op: string, p: Row = {}) {
  const { data, error } = await db.rpc("hs_control_api", { op, p });
  if (error) throw new Error(error.message);
  return data as T;
}
const show = (x: unknown): string =>
  x == null ? "—" : typeof x === "object" ? JSON.stringify(x) : String(x);
const title = (x: string) => x.replace(/_/g, " ");
const selectClass = "rounded-md border bg-background p-2 text-sm";
function Grid({
  rows,
  actions,
  exportRows,
}: {
  rows: Row[] | null;
  actions?: (r: Row) => ReactNode;
  exportRows?: (r: Row[]) => void;
}) {
  const [q, setQ] = useState(""),
    [sort, setSort] = useState(""),
    [desc, reverse] = useState(false),
    [date, setDate] = useState(""),
    [to, end] = useState("");
  if (!rows?.length)
    return <p className="p-4 text-muted-foreground">No records.</p>;
  const keys = Object.keys(rows[0]);
  const stamp = keys.find((x) => ["ts", "created_at", "opened"].includes(x));
  const filtered = rows.filter(
    (r) =>
      JSON.stringify(r).toLowerCase().includes(q.toLowerCase()) &&
      (!stamp ||
        ((!date || show(r[stamp]) >= date) &&
          (!to || show(r[stamp]).slice(0, 10) <= to))),
  );
  if (sort)
    filtered.sort(
      (a, b) =>
        show(a[sort]).localeCompare(show(b[sort]), "en", { numeric: true }) *
        (desc ? -1 : 1),
    );
  return (
    <div className="min-w-0 rounded-xl border bg-card">
      <div className="flex flex-wrap items-center gap-2 p-3">
        <Search size={16} />
        <Input
          className="w-44"
          placeholder="Search records"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {stamp && (
          <>
            <Input
              aria-label="From"
              type="date"
              className="w-40"
              onChange={(e) => setDate(e.target.value)}
            />
            <Input
              aria-label="Until"
              type="date"
              className="w-40"
              onChange={(e) => end(e.target.value)}
            />
          </>
        )}
        <span className="text-sm text-muted-foreground">
          {filtered.length} records
        </span>
        {exportRows && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => exportRows(filtered)}
          >
            <Download size={14} />
            CSV
          </Button>
        )}
      </div>
      <div className="max-h-[60vh] overflow-auto">
        <table className="w-full text-left text-sm">
          <thead className="sticky top-0 bg-secondary">
            <tr>
              {actions && <th className="p-3">Actions</th>}
              {keys.map((k) => (
                <th className="whitespace-nowrap p-3 capitalize" key={k}>
                  <button
                    onClick={() => {
                      setSort(k);
                      reverse(sort === k && !desc);
                    }}
                  >
                    {title(k)} {sort === k ? (desc ? "↓" : "↑") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((r, i) => (
              <tr className="border-t align-top hover:bg-secondary/40" key={i}>
                {actions && (
                  <td className="p-2">
                    <div className="flex w-52 flex-wrap gap-1">
                      {actions(r)}
                    </div>
                  </td>
                )}
                {keys.map((k) => (
                  <td className="min-w-28 max-w-80 break-words p-3" key={k}>
                    {show(r[k])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
export default function Control() {
  const [info, set] = useState<Info>(),
    [factor, setFactor] = useState(""),
    [qr, setQr] = useState(""),
    [busy, wait] = useState(false),
    [page, select] = useState("Overview"),
    [rows, list] = useState<Row[]>([]),
    [view, open] = useState<Record<string, Row[]>>(),
    [business, choose] = useState(""),
    [editing, edit] = useState(false),
    [evidence, read] = useState<Row>(),
    [until, limit] = useState(0),
    [reason, note] = useState("");
  const owner = info?.role === "owner";
  const can = (x: string) =>
    owner || info?.role === x || info?.permissions.includes(x);
  async function run(fn: () => Promise<void>) {
    wait(true);
    try {
      await fn();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Request failed");
    } finally {
      wait(false);
    }
  }
  function clear() {
    set(undefined);
    open(undefined);
    list([]);
    read(undefined);
    select("Overview");
    limit(0);
    setFactor("");
    setQr("");
    note("");
    edit(false);
  }
  useEffect(() => {
    if (!info) return;
    const id = setInterval(() => {
      void api<Info>("home")
        .then(set)
        .catch(() => {
          clear();
          toast.error("Sign in again");
        });
    }, 30000);
    const expiry = setTimeout(
      clear,
      Math.max(0, Date.parse(info.expires) - Date.now()),
    );
    return () => {
      clearInterval(id);
      clearTimeout(expiry);
    };
  }, [info]);
  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(
      () => {
        open(undefined);
        edit(false);
        void api("end", { reason: "Support timeout" }).catch(() => undefined);
      },
      Math.max(0, until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [until]);
  async function auth(data: FormData) {
    if (!factor) {
      const { error } = await db.auth.signInWithPassword({
        email: String(data.get("email")).trim(),
        password: String(data.get("password")),
      });
      if (error) throw error;
      try {
        await api("eligible");
      } catch {
        await db.auth.signOut({ scope: "local" });
        throw new Error("Administrator access denied");
      }
      const factors = await db.auth.mfa.listFactors();
      if (factors.error) throw factors.error;
      const f = factors.data.totp[0];
      if (f) setFactor(f.id);
      else {
        const enroll = await db.auth.mfa.enroll({
          factorType: "totp",
          issuer: "Harbour South",
          friendlyName: `FieldOps ${Date.now()}`,
        });
        if (enroll.error) throw enroll.error;
        setQr(enroll.data.totp.qr_code);
        setFactor(enroll.data.id);
      }
      return;
    }
    const result = await db.auth.mfa.challengeAndVerify({
      factorId: factor,
      code: String(data.get("code")).trim(),
    });
    if (result.error) throw result.error;
    set(await api<Info>("login"));
    setQr("");
    setFactor("");
  }
  if (!info)
    return (
      <main className="grid min-h-screen place-items-center bg-brand-navy p-5">
        <form
          className="w-full max-w-sm space-y-5 rounded-2xl bg-card p-8 shadow-xl"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            void run(() => auth(data));
          }}
        >
          <ShieldCheck size={38} className="text-primary" />
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-primary">
              Harbour South · FieldOps
            </p>
            <h1 className="mt-2 text-2xl font-bold">
              {factor ? "Verify your identity" : "Administrator sign in"}
            </h1>
          </div>
          {factor ? (
            <div key="code" className="space-y-3">
              {qr && (
                <>
                  <p>Scan with your authenticator app.</p>
                  <img
                    className="mx-auto w-52"
                    alt="Authenticator enrolment"
                    src={qr}
                  />
                </>
              )}
              <Input
                required
                name="code"
                inputMode="numeric"
                pattern="[0-9]{6}"
                autoComplete="one-time-code"
                placeholder="Six-digit code"
              />
            </div>
          ) : (
            <div key="login" className="space-y-3">
              <Input
                required
                name="email"
                type="email"
                autoComplete="username"
                placeholder="Staff email"
              />
              <Input
                name="password"
                type="password"
                autoComplete="current-password"
                required
                placeholder="Password"
              />
            </div>
          )}
          <Button className="w-full" disabled={busy}>
            {factor ? "Verify" : "Continue"}
          </Button>
          <a className="block text-sm text-primary" href="/app/forgot-password">
            Reset password
          </a>
        </form>
      </main>
    );
  const tabs: Record<string, string> = {
    Overview: "home",
    ...(can("restrict") ? { Restrictions: "sanctions" } : {}),
    ...(can("support") ? { Businesses: "directory", Support: "cases" } : {}),
    ...(can("moderation") ? { Moderation: "reports" } : {}),
    ...(owner
      ? { Affiliates: "partners", Administrators: "staff", Audit: "audit" }
      : {}),
  };
  async function load(tab: string) {
    read(undefined);
    list([]);
    select(tab);
    if (tab === "Overview") set(await api<Info>("home"));
    else if (tab === "Restrictions") list(await access("list"));
    else if (tab !== "Affiliates") list(await api(tabs[tab]));
  }
  const action = (label: string, fn: () => Promise<void>) => (
    <Button
      key={label}
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={() => void run(fn)}
    >
      {label}
    </Button>
  );
  const ask = () => {
    const r = window.prompt("Reason and ticket reference")?.trim();
    if (!r) throw Error("A reason is required");
    return r;
  };
  async function change(op: string, p: Row) {
    await api(op, { ...p, reason: ask() });
    await load(page);
    toast.success("Recorded");
  }
  async function inspect(id: string, r: string) {
    open(
      await api<Record<string, Row[]>>("inspect", { business: id, reason: r }),
    );
  }
  async function access(op: string, p: Row = {}) {
    const { data, error } = await db.rpc("hs_access", { op, p });
    if (error) throw Error(error.message);
    return data as Row[];
  }
  function sanction(business: unknown, member?: unknown) {
    return (
      can("restrict") &&
      ["warning", "suspend", ...(owner ? ["block"] : [])].map((op) =>
        action(`${op} ${member ? "member" : "business"}`, async () => {
          const scope = member
            ? "this person"
            : "EVERY member of this business";
          if (!confirm(`${op} — ${scope}?`)) return;
          const confirmation =
            op === "block" ? prompt("Permanent block: type BLOCK") : undefined;
          if (op === "block" && confirmation !== "BLOCK") return;
          await access(op, {
            business,
            member,
            confirm: confirmation,
            days: op === "suspend" ? prompt("Days (1–365)") : undefined,
            reason: ask(),
          });
          toast.success("Action recorded");
        }),
      )
    );
  }
  function controls(r: Row) {
    if (page === "Restrictions")
      return !r.lifted && r.kind !== "warning" && (owner || r.kind !== "block")
        ? action("Lift", async () => {
            await access("lift", { target: r.id, reason: ask() });
            await load(page);
          })
        : null;
    const id = String(r.id);
    if (page === "Businesses")
      return (
        <>
          {sanction(id)}
          {action("Inspect", async () => {
            const why = ask();
            await api("start", { business: id, reason: why });
            choose(id);
            note(why);
            limit(Date.now() + 900000);
            await inspect(id, why);
          })}
          {action("Open case", async () => {
            const kind = prompt("Issue category");
            if (kind)
              await change("case", {
                business: id,
                kind,
                priority: prompt("Priority", "normal"),
                reference: prompt("Record reference"),
              });
          })}
        </>
      );
    if (page === "Support")
      return ["open", "investigating", "resolved"].map((kind) =>
        action(kind, () =>
          change("case", {
            target: id,
            business: r.business,
            kind,
            assigned: prompt("Assigned staff UUID (blank for me)") || undefined,
            priority: prompt("Priority", String(r.priority)) || r.priority,
          }),
        ),
      );
    if (page === "Administrators" && r.kind !== "owner")
      return ["revoke", "disable", "remove"].map((op) =>
        action(op, () => change(op, { target: r.uid })),
      );
    if (page === "Moderation")
      return (
        <>
          {action("Evidence", async () =>
            read(await api<Row>("evidence", { target: id, reason: ask() })),
          )}
          {["review", "escalate", "resolve", "dismiss"].map((op) =>
            action(op, () => change(op, { target: id })),
          )}
          {can("restrict") && !!r.reported_user_id && (
            <>
              {sanction(r.company_id, r.reported_user_id)}
              {action("Restrict chat", () =>
                change("restrict", {
                  target: r.reported_user_id,
                  days: prompt("Days (1–365)"),
                }),
              )}
              {action("Lift restriction", () =>
                change("lift", { target: r.reported_user_id }),
              )}
            </>
          )}
        </>
      );
  }
  return (
    <main className="min-h-screen bg-background">
      <header className="flex items-center justify-between gap-4 bg-brand-navy p-5 text-white">
        <div>
          <strong>Harbour South</strong> / Control Centre
          <p className="text-xs opacity-80">
            {info.role} · Session ends{" "}
            {new Date(info.expires).toLocaleTimeString()}
          </p>
        </div>
        <Button
          variant="ghost"
          onClick={() =>
            void run(async () => {
              try {
                await api("logout");
              } finally {
                clear();
                await db.auth.signOut({ scope: "local" });
              }
            })
          }
        >
          <LogOut size={16} /> Sign out
        </Button>
      </header>
      {view ? (
        <>
          <div className="sticky top-0 z-20 flex flex-wrap items-center gap-3 bg-amber-200 p-4 font-semibold text-black">
            Administrator support · {show(view.Business?.[0]?.name)} ·{" "}
            {editing ? "Correction mode" : "Read only"}
            {!editing &&
              can("edit") &&
              action("Enable corrections", async () => {
                await api("edit", { business, reason: ask() });
                edit(true);
              })}
            {action("End session", async () => {
              open(undefined);
              edit(false);
              limit(0);
              await api("end", { business, reason });
              await load(page);
            })}
          </div>
          <section className="space-y-6 p-5">
            {Object.entries(view).map(([k, data]) => (
              <div key={k}>
                <h2 className="mb-2 text-lg font-semibold">{k}</h2>
                <Grid
                  rows={data}
                  actions={
                    editing &&
                    ["Business", "Customers", "People", "Jobs"].includes(k)
                      ? (r) => (
                          <>
                            {k === "People" && sanction(business,r.id)}{(k === "Business"
                              ? ["name", "phone"]
                              : [
                                  k === "Jobs"
                                    ? "title"
                                    : k === "People"
                                      ? "phone"
                                      : "name",
                                ]
                            ).map((field) =>
                              action(`Edit ${field}`, async () => {
                                const value = prompt(
                                  `Correct ${field}`,
                                  String(r[field] ?? ""),
                                );
                                if (!value) return;
                                await api("correct", {
                                  business,
                                  target: r.id,
                                  kind: k,
                                  field,
                                  previous: r[field],
                                  value,
                                  reason: ask(),
                                });
                                await inspect(business, reason);
                              }),
                            )}
                          </>
                        )
                      : undefined
                  }
                />
              </div>
            ))}
          </section>
        </>
      ) : (
        <div className="mx-auto max-w-[1600px] space-y-6 p-4 md:p-8">
          <nav className="flex flex-wrap gap-1">
            {Object.keys(tabs).map((tab) => (
              <Button
                disabled={busy}
                key={tab}
                variant={page === tab ? "default" : "ghost"}
                onClick={() => void run(() => load(tab))}
              >
                {tab}
              </Button>
            ))}
          </nav>
          <h1 className="text-3xl font-bold">{page}</h1>
          {page === "Affiliates" ? (
            <AffiliateAdmin />
          ) : page === "Overview" ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {Object.entries(info)
                  .filter(([, x]) => typeof x === "number")
                  .map(([label, x]) => (
                    <div className="rounded-xl border bg-card p-5" key={label}>
                      <p className="capitalize text-muted-foreground">
                        {label}
                      </p>
                      <strong className="text-3xl text-primary">
                        {show(x)}
                      </strong>
                    </div>
                  ))}
              </div>
              {can("support") && (
                <>
                  <h2 className="font-semibold">
                    Subscription records by plan
                  </h2>
                  <Grid rows={info.plans} />
                  <h2 className="font-semibold">Inventory subscriptions</h2>
                  <Grid rows={info.inventory} />
                </>
              )}
            </>
          ) : (
            <>
              {page === "Administrators" && (
                <form
                  className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    void run(() =>
                      change("grant", {
                        email: f.get("email"),
                        kind: f.get("kind"),
                        permissions: f.getAll("permissions"),
                      }),
                    );
                  }}
                >
                  <Input
                    type="email"
                    name="email"
                    required
                    placeholder="Existing verified account"
                    className="max-w-xs"
                  />
                  <select className={selectClass} name="kind">
                    <option>support</option>
                    <option>moderation</option>
                  </select>
                  {["support", "moderation", "edit", "restrict", "export"].map(
                    (x) => (
                      <label key={x}>
                        <input type="checkbox" name="permissions" value={x} />{" "}
                        {x}
                      </label>
                    ),
                  )}
                  <Button disabled={busy}>Grant / replace access</Button>
                </form>
              )}
              {evidence && <Grid rows={[evidence]} />}
              <Grid
                key={page}
                rows={rows}
                actions={page === "Audit" ? undefined : controls}
                exportRows={
                  can("export")
                    ? (data) =>
                        void run(async () => {
                          if (!data.length) return;
                          await api("export", { kind: page, reason: ask() });
                          downloadCsv(page, [
                            Object.keys(data[0]),
                            ...data.map((r) => Object.values(r).map(show)),
                          ]);
                        })
                    : undefined
                }
              />
              {page === "Audit" &&
                rows.length >= 250 &&
                action("Older events", async () =>
                  list(
                    await api("audit", { cursor: rows[rows.length - 1]?.id }),
                  ),
                )}
            </>
          )}
        </div>
      )}
    </main>
  );
}
