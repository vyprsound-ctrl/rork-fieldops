import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Loader2, MapPin, Phone } from "lucide-react";
import { toast } from "sonner";

import { VanParts } from "@/components/hs/inventoryParts";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { addJobNote, allJobs, jobDetail, updateJobStatus } from "@/lib/api";
import { addressLine, isOpen, statusTitle, terminology, type JobStatus, type JobView, type Terminology } from "@/lib/domain";
import { dayAndTime } from "@/lib/format";
import { useSession } from "@/lib/session";

/** The next step a tech can take from each status. The database checks it again. */
const NEXT: Partial<Record<JobStatus, { to: JobStatus; label: string }>> = {
  workerAssigned: { to: "travelling", label: "Start travel" },
  travelling: { to: "arrived", label: "Mark arrived" },
  arrived: { to: "inProgress", label: "Start work" },
  inProgress: { to: "completed", label: "Complete job" },
};

interface Props {
  name: string;
  userId: string;
  companyId: string;
  trade: string;
}

/** Phone-browser job list for techs without the iPhone app. Row-level security limits it to their own work. */
export default function TechJobs({ name, userId, companyId, trade }: Props) {
  const { signOut } = useSession();
  const [open, setOpen] = useState<string | null>(null);
  const terms = terminology(trade);
  const jobs = useQuery({ queryKey: ["tech", "jobs", userId], queryFn: allJobs, refetchInterval: 60_000 });
  const list = (jobs.data ?? [])
    .filter((j) => isOpen(j.status))
    .sort((a, b) => (a.scheduled_start ?? "9999").localeCompare(b.scheduled_start ?? "9999"));

  return (
    <div className="h-full overflow-y-auto bg-background">
      <header className="flex items-center justify-between gap-3 bg-brand-navy px-4 py-3 text-white">
        <div className="min-w-0">
          <p className="text-lg font-bold">My jobs</p>
          <p className="truncate text-sm text-white/60">{name}</p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void signOut()}>
          Sign out
        </Button>
      </header>
      <main className="mx-auto max-w-xl space-y-3 p-4">
        {open ? (
          <Detail id={open} terms={terms} userId={userId} companyId={companyId} onBack={() => setOpen(null)} />
        ) : jobs.isLoading ? (
          <Loader2 className="mx-auto mt-10 h-6 w-6 animate-spin text-muted-foreground" />
        ) : jobs.error ? (
          <p className="card-surface p-4 text-sm text-destructive">{(jobs.error as Error).message}</p>
        ) : list.length === 0 ? (
          <p className="card-surface p-6 text-center text-sm text-muted-foreground">No open jobs assigned to you.</p>
        ) : (
          list.map((j) => <Row key={j.id} job={j} terms={terms} onOpen={() => setOpen(j.id)} />)
        )}
        <p className="pt-3 text-center text-xs text-muted-foreground">
          Photos, signatures and live travel-map tracking currently need the iPhone app.
        </p>
      </main>
    </div>
  );
}

function Row({ job, terms, onOpen }: { job: JobView; terms: Terminology; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="card-surface press flex w-full items-center gap-3 p-4 text-left">
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold text-primary">
          {dayAndTime(job.scheduled_start)} · {statusTitle(job.status, terms)}
        </p>
        <p className="mt-1 truncate font-semibold">{job.title}</p>
        <p className="truncate text-sm text-muted-foreground">{[job.customer?.name, addressLine(job.address)].filter(Boolean).join(" · ")}</p>
      </div>
      <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground" />
    </button>
  );
}

function Detail({ id, terms, userId, companyId, onBack }: { id: string; terms: Terminology; userId: string; companyId: string; onBack: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const detail = useQuery({ queryKey: ["tech", "job", id], queryFn: () => jobDetail(id, true, false) });
  const refresh = () => qc.invalidateQueries({ queryKey: ["tech"] });
  const onError = (e: Error) => toast.error(e.message);
  const advance = useMutation({ mutationFn: (to: JobStatus) => updateJobStatus(id, to), onSuccess: refresh, onError });
  const save = useMutation({
    mutationFn: () => addJobNote(companyId, userId, id, note, "internalOnly"),
    onSuccess: () => {
      setNote("");
      return refresh();
    },
    onError,
  });

  const d = detail.data;
  const next = d ? NEXT[d.job.status] : undefined;
  const address = addressLine(d?.job.address);

  return (
    <div className="space-y-3">
      <Button variant="ghost" size="sm" onClick={onBack} className="gap-1.5">
        <ArrowLeft className="h-4 w-4" /> All jobs
      </Button>
      {detail.error ? (
        <p className="card-surface p-4 text-sm text-destructive">{(detail.error as Error).message}</p>
      ) : !d ? (
        <Loader2 className="mx-auto mt-10 h-6 w-6 animate-spin text-muted-foreground" />
      ) : (
        <>
          <section className="card-surface space-y-2 p-4">
            <p className="text-xs font-semibold text-primary">
              {d.job.number} · {statusTitle(d.job.status, terms)}
            </p>
            <h1 className="text-xl font-bold">{d.job.title}</h1>
            <p className="text-sm text-muted-foreground">{dayAndTime(d.job.scheduled_start)}</p>
            {d.job.job_description && <p className="whitespace-pre-wrap text-sm">{d.job.job_description}</p>}
            <p className="text-sm font-medium">{d.job.customer?.name}</p>
            {address && (
              <a className="flex items-start gap-2 text-sm text-primary" target="_blank" rel="noreferrer" href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`}>
                <MapPin className="mt-0.5 h-4 w-4 shrink-0" /> {address}
              </a>
            )}
            {d.contact?.phone && (
              <a className="flex items-center gap-2 text-sm text-primary" href={`tel:${d.contact.phone}`}>
                <Phone className="h-4 w-4 shrink-0" /> {d.contact.name} · {d.contact.phone}
              </a>
            )}
          </section>
          {next && (
            <Button className="press h-12 w-full text-base font-semibold" disabled={advance.isPending} onClick={() => advance.mutate(next.to)}>
              {advance.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : next.label}
            </Button>
          )}
          <VanParts jobId={id} />
          <section className="card-surface space-y-3 p-4">
            <p className="font-semibold">Notes</p>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note for the office" />
            <Button variant="outline" disabled={!note.trim() || save.isPending} onClick={() => save.mutate()}>
              Save note
            </Button>
            {d.notes.map((n) => (
              <div key={n.id} className="border-t border-border pt-3 text-sm">
                <p className="whitespace-pre-wrap">{n.body}</p>
                <p className="mt-1 text-xs text-muted-foreground">{n.author}</p>
              </div>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
