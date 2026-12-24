import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../lib/api";
import { EMAIL_ACCOUNT_LABEL, readReport, type ParsedReport, type ReportRow } from "../lib/emailReport";
import { fmtIso, type Slice } from "../lib/tracker";
import { Badge, Button, C, Modal, Note, Stat, csvCell, downloadFile, inputBase, stamp, tint } from "./ui";
import { DelayNoteModal, DelayStatusBadge, delayText } from "./DelayNote";

type Tab = "work" | "pending" | "carried" | "flagged" | "worked" | "history" | "audit";
type ListKey = "work" | "pending" | "carried" | "flagged" | "worked";

/** "3h 20m left" / "1d 2h overdue" against a TAT. */
function tatState(tat: string | null | undefined, now: number): { text: string; color: string; over: boolean } | null {
  if (!tat) return null;
  const m = (new Date(tat).getTime() - now) / 60000;
  const f = (x: number) => { x = Math.round(Math.abs(x)); const d = Math.floor(x / 1440), h = Math.floor((x % 1440) / 60), mm = x % 60;
    return d ? `${d}d ${h}h` : h ? `${h}h ${mm}m` : `${mm}m`; };
  if (m < 0) return { text: `${f(m)} overdue`, color: C.danger, over: true };
  return { text: `${f(m)} left`, color: m <= 60 ? C.warning : C.ink2, over: false };
}
/** The TAT that counts now: the soonest one not yet ticked. Null when there is none, or every one is ticked. */
const dueTat = (i: api.EmailItem) => api.emailTats(i).filter((t) => !t.done_at).map((t) => t.at).sort((a, b) => +new Date(a) - +new Date(b))[0] ?? null;
const after = (a: string, b: string) => +new Date(a) > +new Date(b);
/** Was any TAT passed before it was ticked (or, if never ticked, before the Req # was worked)? */
const workedLate = (i: api.EmailItem) => !!i.worked_at && api.emailTats(i).some((t) => after(t.done_at || i.worked_at!, t.at));

/** Reads a pasted or typed due date and time. The day comes first:
    "24/12/2026 14:30", "24/12/26 1430", "24-Dec-2026 2:30 pm", "2026-12-24 14:30", "24/12 14:30".
    No year means this year (next year if that day is long past); no time means the end of that day. */
function parseTat(raw: string, today = new Date()): { date: Date; noTime: boolean } | null {
  let s = raw.trim().replace(/\s+/g, " ");
  if (!s) return null;
  // Month names to numbers: "24 Dec 2026", "24-Dec-26", "Dec 24, 2026"
  const mon = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
  const monthNo = (m: string) => ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m.slice(0, 3).toLowerCase()) + 1;
  s = s.replace(new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?[\\s\\-/.]*${mon}[\\s\\-/.,]*(20\\d{2}|\\d{2}(?![:\\d]))?`, "i"),
      (_x, d: string, m: string, y?: string) => `${d}/${monthNo(m)}${y ? `/${y}` : ""} `)
    .replace(new RegExp(`${mon}\\s*(\\d{1,2})(?:st|nd|rd|th)?,?\\s*(20\\d{2})?`, "i"),
      (_x, m: string, d: string, y?: string) => `${d}/${monthNo(m)}${y ? `/${y}` : ""} `);
  // "5pm" to "5:00 pm"
  s = s.replace(/(^|[^:\d])(\d{1,2})\s*([ap])\.?m\b/gi, "$1$2:00 $3m");

  let h = 0, mi = 0, hasTime = false;
  const tm = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (tm) { h = Number(tm[1]); mi = Number(tm[2]); hasTime = true; s = s.replace(tm[0], " "); }
  const pm = /\bp\.?m\b/i.test(s), am = /\ba\.?m\b/i.test(s);
  const nums = s.match(/\d+/g) || [];
  // A time typed without a colon: "24/12/26 1430"
  if (!hasTime && nums.length >= 3) {
    const last = nums[nums.length - 1]!, v = Number(last);
    const looksTime = last.length >= 3 && last.length <= 4 && Math.floor(v / 100) <= 23 && v % 100 <= 59;
    if (looksTime && (nums.length >= 4 || !/^20\d\d$/.test(last))) { h = Math.floor(v / 100); mi = v % 100; hasTime = true; nums.pop(); }
  }
  if (nums.length < 2 || nums.length > 3) return null;
  let d: number, m: number, y: number | null;
  if (nums[0]!.length === 4) {
    if (nums.length < 3) return null;
    y = Number(nums[0]); m = Number(nums[1]); d = Number(nums[2]);
  } else {
    d = Number(nums[0]); m = Number(nums[1]); y = nums[2] != null ? Number(nums[2]) : null;
    if (m > 12 && d <= 12) [d, m] = [m, d];
  }
  if (y != null && y < 100) y += 2000;
  if (pm && h < 12) h += 12;
  if (am && h === 12) h = 0;
  if (!hasTime) { h = 23; mi = 59; }
  if (!d || !m || m > 12 || d > 31 || h > 23 || mi > 59 || (y != null && (y < 2020 || y > 2100))) return null;
  const make = (year: number) => new Date(year, m - 1, d, h, mi);
  let date = make(y ?? today.getFullYear());
  if (y == null && today.getTime() - date.getTime() > 180 * 86400e3) date = make(today.getFullYear() + 1);
  if (isNaN(date.getTime()) || date.getDate() !== d) return null;
  return { date, noTime: !hasTime };
}
const EMAIL_DEPT = "Email";
/** The shape the delay-reason form expects, for a carried-over Email Req #. */
function emailAsSlice(i: api.EmailItem): Slice {
  const tat = dueTat(i) || i.tat_at;
  return {
    id: `${i.r_number}__${EMAIL_DEPT}`, rNumber: i.r_number, patientId: i.r_number, clientRaw: "", clientDisplay: EMAIL_ACCOUNT_LABEL,
    isAlist: false, department: EMAIL_DEPT as Slice["department"], pair: "Heme-Micro" as Slice["pair"], tests: [], pendingTests: "",
    reportDate: fmtIso(tat), reportDateTime: tat || new Date().toISOString(), status: "Pending",
    lastSeen: new Date().toISOString(), dateAdded: i.carried_at || null, completedAt: null,
  };
}
type CheckState = Record<number, { r: string; acc: string; ok: boolean; skip: boolean }>;

/** What an upload would do, compared with what is stored (same rules as the database). */
function plan(rows: { r_number: string }[], items: api.EmailItem[], mode: "full" | "partial") {
  // Matched on Req # only: Acc # is not unique (the same Acc # can be on different requisitions)
  const byR = new Map(items.map((i) => [i.r_number, i]));
  const touched = new Set<number>();
  const seenNew = new Set<string>();
  const p = { new: 0, carried: 0, skipped: [] as string[], back: 0, cleared: 0 };
  for (const row of rows) {
    const it = byR.get(row.r_number);
    if (it && touched.has(it.id)) continue;
    if (!it) { if (!seenNew.has(row.r_number)) { seenNew.add(row.r_number); p.new++; } continue; }
    touched.add(it.id);
    if (it.status === "open") p.carried++; // still to work: kept once, never listed twice
    else if (it.status === "worked" || it.status === "removed" || it.worked_at) p.skipped.push(it.r_number); // already worked: skipped automatically
    else p.back++;
  }
  if (mode === "full") p.cleared = items.filter((i) => i.status !== "cleared" && !touched.has(i.id)).length;
  return p;
}

export default function EmailTrackingView({ toast, isAdmin }: { toast: (m: string, t?: "ok" | "err") => void; isAdmin: boolean }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.loadEmailTracking>> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("work");
  const [search, setSearch] = useState("");
  const [sel, setSel] = useState<Record<number, boolean>>({});
  const [reading, setReading] = useState<{ msg: string; pct: number } | null>(null);
  const [report, setReport] = useState<(ParsedReport & { fileName: string }) | null>(null);
  const [checks, setChecks] = useState<CheckState>({});
  const [groupsOn, setGroupsOn] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);

  const load = useCallback(async () => {
    try { setData(await api.loadEmailTracking()); setErr(null); } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => {
    load();
    let t: number | undefined;
    const unsub = api.subscribeEmail(() => { clearTimeout(t); t = window.setTimeout(load, 700); });
    return () => { unsub(); clearTimeout(t); };
  }, [load]);
  useEffect(() => { setSel({}); }, [tab]);

  /* ---------- upload ---------- */
  async function onFile(list?: FileList | null) {
    const files = list ? Array.from(list) : [];
    if (fileRef.current) fileRef.current.value = "";
    if (!files.length) return;
    const file = files.length === 1 ? files[0]! : { name: `${files.length} pictures (${files.map((f) => f.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(", ")})` } as File;
    setReading({ msg: "Opening the file…", pct: 0 });
    try {
      const r = await readReport(files, (msg, pct) => setReading({ msg, pct }));
      if (!r.rows.length && !r.unreadable.length) {
        toast(`No requisition rows found in "${file.name}". Check it is the Meditech report or the Patient Entry List.`, "err");
        return;
      }
      const c: CheckState = {};
      r.rows.forEach((row, i) => { if (row.needsCheck) c[i] = { r: row.r_number, acc: row.acc_number, ok: false, skip: false }; });
      setChecks(c);
      // Keep the EMAIL account's rows; if the report names no EMAIL account, start with every group ticked
      const hasEmail = r.groups.some((g) => g.isEmail);
      setGroupsOn(Object.fromEntries(r.groups.map((g) => [g.key, hasEmail ? g.isEmail : true])));
      setReport({ ...r, fileName: file.name });
    } catch (e: any) {
      toast(`Couldn't read "${file.name}": ${e.message}`, "err");
    } finally { setReading(null); }
  }

  const finalRows = useMemo(() => {
    if (!report) return [];
    return report.rows.flatMap((row, i) => {
      const c = checks[i];
      if (c?.skip || !groupsOn[row.group]) return [];
      const r = (c ? c.r : row.r_number).replace(/\D/g, "");
      return [{ r_number: r, acc_number: c ? c.acc.toUpperCase().replace(/[^A-Z0-9]/g, "") : row.acc_number,
        collection: row.collection, entered: row.entered }];
    });
  }, [report, checks, groupsOn]);

  // Only rows in the ticked groups need checking
  const activeChecks = Object.entries(checks).filter(([k]) => report && groupsOn[report.rows[Number(k)]?.group ?? ""]);
  const unresolved = activeChecks.filter(([, c]) => !c.ok && !c.skip).length;
  const badReq = activeChecks.filter(([, c]) => !c.skip && !/^\d{9}$/.test(c.r.replace(/\D/g, ""))).length;
  const unreadableOn = report ? report.unreadable.filter((u) => groupsOn[u.group]).length : 0;

  async function apply(mode: "full" | "partial") {
    if (!report) return;
    setSaving(true);
    try {
      const s = await api.emailApplyUpload(report.fileName, report.source, report.runDate, mode, finalRows);
      toast(`Upload saved: ${s.new} new, ${s.carried_over} already on the list (kept once), ${s.already_worked ?? 0} already worked (skipped)${mode === "full" ? `, ${s.cleared} cleared` : ""}.`);
      setReport(null);
      setTab("work");
      await load();
    } catch (e: any) { toast(`${e.message}. Nothing was saved.`, "err"); }
    finally { setSaving(false); }
  }

  async function undoUpload() {
    const b = data?.batches.find((x) => !x.undone_at);
    if (!b) return;
    if (!confirm(`Undo the upload of "${b.file_name}" (${fmtIso(b.uploaded_at)})?\n\nEvery requisition goes back to how it was before that upload.`)) return;
    try { await api.emailUndoUpload(); toast("Upload undone."); await load(); } catch (e: any) { toast(e.message, "err"); }
  }

  /* ---------- lists ---------- */
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const latest = data?.batches.find((b) => !b.undone_at) || null;
  const latestId = latest?.id ?? null;
  const batchMap = useMemo(() => new Map((data?.batches || []).map((b) => [b.id, b])), [data]);
  const lists = useMemo(() => {
    const items = data?.items || [];
    const q = search.replace(/\D/g, "");
    const m = (i: api.EmailItem) => !q || i.r_number.includes(q) || (i.acc_number || "").includes(q);
    return {
      // Today's list: not worked, first seen in the latest upload
      work: items.filter((i) => i.status === "open" && !i.carried_at && i.first_batch_id === latestId && m(i)).sort((a, b) => (a.collection || "").localeCompare(b.collection || "")),
      // Pending: not worked, carried over from an earlier upload (oldest first). Leaves this list once worked.
      pending: items.filter((i) => i.status === "open" && !i.carried_at && i.first_batch_id !== latestId && m(i))
        .sort((a, b) => (a.first_batch_id ?? 0) - (b.first_batch_id ?? 0) || (a.collection || "").localeCompare(b.collection || "")),
      // Carried over at the end of a day: needs a TAT. No TAT first, then soonest TAT.
      carried: items.filter((i) => i.status === "open" && !!i.carried_at && m(i))
        .sort((a, b) => (a.tat_at ? 1 : 0) - (b.tat_at ? 1 : 0) || (a.tat_at || "").localeCompare(b.tat_at || "") || (a.carried_at || "").localeCompare(b.carried_at || "")),
      flagged: items.filter((i) => i.duplicate_flag && m(i)).sort((a, b) => (a.flagged_at || "").localeCompare(b.flagged_at || "")),
      worked: items.filter((i) => ((i.status === "worked" && !i.duplicate_flag) || i.status === "removed") && m(i))
        .sort((a, b) => (b.removed_at || b.worked_at || "").localeCompare(a.removed_at || a.worked_at || "")),
    };
  }, [data, search, latestId]);
  const workedToday = (data?.items || []).filter((i) => i.worked_at && new Date(i.worked_at) >= today).length;

  const selected = Object.keys(sel).filter((k) => sel[Number(k)]).map(Number);
  async function markWorked(ids: number[]) {
    try { const n = await api.emailMarkWorked(ids); toast(`${n} marked as worked.`); setSel({}); await load(); } catch (e: any) { toast(e.message, "err"); }
  }
  async function markRemoved(ids: number[]) {
    if (!confirm(`Confirm ${ids.length} duplicate${ids.length === 1 ? " has" : "s have"} been removed from Meditech?`)) return;
    try { const n = await api.emailMarkRemoved(ids); toast(`${n} marked as removed.`); setSel({}); await load(); } catch (e: any) { toast(e.message, "err"); }
  }
  /* ---------- end of day: carry over and TAT ---------- */
  const leftToday = (data?.items || []).filter((i) => i.status === "open" && !i.carried_at).length;
  async function closeDay() {
    if (!leftToday) return toast("Nothing left to carry over: To work and Pending are empty.");
    if (!confirm(`Close the day?\n\n${leftToday} Req # ${leftToday === 1 ? "is" : "are"} still not worked (To work and Pending). ${leftToday === 1 ? "It" : "They"} will move to the Carried over tab, where you type in a TAT for each.`)) return;
    try { const n = await api.emailCloseDay(); toast(`${n} carried over. Now set their TATs.`); setTab("carried"); await load(); } catch (e: any) { toast(e.message, "err"); }
  }
  const [tatFor, setTatFor] = useState<number[] | null>(null);
  async function carry(ids: number[]) {
    try {
      const n = await api.emailCarry(ids);
      toast(`${n} Req #${n === 1 ? "" : "s"} carried over. Set ${n === 1 ? "its TAT" : "their TATs"} on the Carried over tab.`);
      setSel({}); await load();
    } catch (e: any) { toast(e.message, "err"); }
  }
  async function uncarry(ids: number[]) {
    if (!confirm(`Move ${ids.length} Req # back to To work / Pending? Any TAT set on ${ids.length === 1 ? "it" : "them"} is removed.`)) return;
    try { const n = await api.emailUncarry(ids); toast(`${n} moved back.`); setSel({}); await load(); } catch (e: any) { toast(e.message, "err"); }
  }
  async function tatDone(i: api.EmailItem, t: api.EmailTat, done: boolean) {
    try {
      await api.emailTatDone(i.id, t.at, done);
      if (done && api.emailTats(i).every((x) => x.at === t.at || x.done_at)) toast(`Every TAT for Req # ${i.r_number} is ticked. Press Worked to finish it.`);
      await load();
    } catch (e: any) { toast(e.message, "err"); }
  }
  const carriedOver = lists.carried.filter((i) => tatState(dueTat(i), now)?.over).length;
  const noTat = lists.carried.filter((i) => !i.tat_at).length;

  // Delay reasons for overdue carried-over Req #s (same notes as the Tracker, department "Email")
  const [notes, setNotes] = useState<Record<string, api.DelayNote>>({});
  const [delayItem, setDelayItem] = useState<api.EmailItem | null>(null);
  useEffect(() => {
    let alive = true;
    const loadNotes = () => api.loadDelayNotes(new Date(Date.now() - 180 * 86400e3).toISOString())
      .then((rows) => { if (alive) setNotes(Object.fromEntries(rows.filter((n) => n.department === EMAIL_DEPT).map((n) => [n.r_number, n]))); })
      .catch(() => { /* delay notes not set up */ });
    loadNotes();
    let t: number | undefined; let unsub = () => {};
    try { unsub = api.subscribeDelayNotes(() => { clearTimeout(t); t = window.setTimeout(loadNotes, 600); }); } catch { /* offline */ }
    return () => { alive = false; unsub(); clearTimeout(t); };
  }, []);

  function copyFlagged() {
    const txt = lists.flagged.map((i) => i.r_number).join("\n");
    navigator.clipboard?.writeText(txt).then(() => toast(`${lists.flagged.length} Req #s copied.`), () => toast("Couldn't copy; use Export instead.", "err"));
  }
  function exportCsv(which: ListKey) {
    const rows = [["Req #", "Acc #", "Collected", "Entered", "First uploaded", "Uploaded by", "Days pending", "Status", "Flagged for removal", "Times flagged", "Worked by", "Worked at", "Removed by", "Removed at",
      "Carried over", "Carried over by", "TAT(s)", "TAT set by", "TAT status", "Delay reason"].join(",")];
    lists[which].forEach((i) => {
      const b = i.first_batch_id != null ? batchMap.get(i.first_batch_id) : undefined;
      rows.push([i.r_number, i.acc_number || "", i.collection || "", i.entered || "", fmtIso(b?.uploaded_at), csvCell(b?.uploaded_by),
        i.status === "open" && b ? daysSince(b.uploaded_at) : "", i.status, i.duplicate_flag ? "Yes" : "",
        i.times_flagged, csvCell(i.worked_by), fmtIso(i.worked_at), csvCell(i.removed_by), fmtIso(i.removed_at),
        fmtIso(i.carried_at), csvCell(i.carried_by), csvCell(api.emailTats(i).map((t) => fmtIso(t.at) + (t.done_at ? ` (worked ${fmtIso(t.done_at)})` : "")).join("; ")), csvCell(i.tat_set_by),
        csvCell(i.tat_at ? (i.status === "open" ? (tatState(dueTat(i), now)?.text ?? "Every TAT ticked") : i.worked_at ? (workedLate(i) ? "Worked late" : "Worked on time") : "") : i.carried_at ? "No TAT yet" : ""),
        csvCell(notes[i.r_number]?.reason_category || "")].join(","));
    });
    downloadFile(`email_tracking_${which}_${stamp()}.csv`, rows.join("\n"), "text/csv;charset=utf-8;");
  }

  const p = report ? plan(finalRows, data?.items || [], "full") : null;
  const openNow = (data?.items || []).filter((i) => i.status !== "cleared").length;
  const bigClear = p ? p.cleared >= 10 && p.cleared > 0.4 * openNow : false;

  return (
    <div className="max-w-[1400px] mx-auto px-4 sm:px-6 py-5">
      {err && <Note tone="err">Couldn't load email tracking: {err}. Has 09_email_tracking.sql been run in Supabase?</Note>}

      <div className="flex items-start justify-between gap-4 flex-wrap mb-5">
        <div>
          <h1 className="text-xl font-semibold text-ink">Email tracking</h1>
          <p className="text-sm text-ink-2">{EMAIL_ACCOUNT_LABEL}. Upload each day's Meditech report: a scanned printout, a Meditech file, or Patient Entry List screen captures (PDF or pictures; choose several pictures at once).</p>
          {latest && <p className="text-sm text-ink-3 mt-0.5">Last upload: {latest.file_name} ({latest.run_date ? `run ${latest.run_date}, ` : ""}{fmtIso(latest.uploaded_at)} by {latest.uploaded_by.split("@")[0]}). <button className="text-accent underline cursor-pointer" onClick={undoUpload}>Undo it</button></p>}
        </div>
        <div>
          <input ref={fileRef} type="file" accept=".pdf,.txt,.png,.jpg,.jpeg,application/pdf,text/plain,image/*" multiple className="sr-only" id="email-upload" onChange={(e) => onFile(e.target.files)} />
          <div className="flex gap-2 flex-wrap justify-end">
            <Button className="px-4 py-2 text-base" onClick={closeDay} title="Move everything still not worked to the Carried over tab">Close the day ({leftToday})</Button>
            <label htmlFor="email-upload" className="inline-flex items-center rounded-md px-4 py-2 text-base font-semibold cursor-pointer bg-accent text-accent-ink">Upload today's report</label>
          </div>
        </div>
      </div>

      <div className="flex gap-8 sm:gap-12 flex-wrap mb-5">
        <Stat label="To work (today's list)" value={lists.work.length} color={lists.work.length ? C.accent : C.ink} />
        <Stat label="Pending from earlier lists" value={lists.pending.length} color={lists.pending.length ? C.warning : C.ink} />
        <Stat label="Carried over" value={lists.carried.length} color={lists.carried.length ? C.ink : C.ink3}
          sub={lists.carried.length ? `${carriedOver} overdue · ${noTat} without TAT` : undefined} />
        <Stat label="Already worked, skipped in latest upload" value={latest?.stats?.already_worked ?? 0} color={C.ink} />
        {lists.flagged.length > 0 && <Stat label="Flagged before (to remove)" value={lists.flagged.length} color={C.danger} />}
        <Stat label="Worked today" value={workedToday} color={C.success} />
      </div>

      <div className="flex flex-wrap gap-2 items-center mb-4">
        <div role="tablist" className="inline-flex rounded-lg border overflow-hidden" style={{ borderColor: C.line }}>
          {([["work", `To work (${lists.work.length})`], ["pending", `Pending (${lists.pending.length})`], ["carried", `Carried over (${lists.carried.length})`], ...(lists.flagged.length || tab === "flagged" ? [["flagged", `Flagged for removal (${lists.flagged.length})`]] : []), ["worked", "Worked"], ["history", "Uploads"],
            ...(isAdmin ? [["audit", "Audit trail"]] : [])] as [Tab, string][]).map(([k, label]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className="px-4 py-2 text-sm cursor-pointer"
              style={{ background: tab === k ? ((k === "flagged" && lists.flagged.length) || (k === "carried" && carriedOver) ? C.danger : C.ink) : C.surface, color: tab === k ? C.surface : C.ink, fontWeight: tab === k ? 600 : 400 }}>
              {label}
            </button>
          ))}
        </div>
        {tab !== "history" && tab !== "audit" && <input className={`${inputBase} w-56`} placeholder="Find Req # or Acc #" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Find" />}
        {tab !== "history" && tab !== "audit" && <Button tone="quiet" className="ml-auto" onClick={() => exportCsv(tab)}>Export (CSV)</Button>}
      </div>

      {tab === "work" && (
        <ItemTable items={lists.work} sel={sel} setSel={setSel} latestBatch={latest?.id ?? null} mode="work"
          bulk={selected.length > 0 && <>
            <Button tone="primary" onClick={() => markWorked(selected)}>Mark {selected.length} as worked</Button>
            <Button onClick={() => carry(selected)}>Carry over {selected.length}</Button>
          </>}
          rowAction={(i) => <span className="inline-flex gap-1.5 justify-end">
            <Button tone="quiet" onClick={() => carry([i.id])} title="Move to Carried over to give it a TAT">Carry over</Button>
            <Button onClick={() => markWorked([i.id])}>Worked</Button>
          </span>}
          empty={lists.pending.length ? `Today's list is done. ${lists.pending.length} pending from earlier lists: see the Pending tab.` : "Nothing waiting. Upload today's report to see what needs working."} />
      )}
      {tab === "pending" && (
        <>
          <Note tone="warn">Requisitions from <b>earlier lists</b> that have not been worked yet, oldest first, with the date of the list and who uploaded it. Each one leaves this tab as soon as it is marked worked.</Note>
          <ItemTable items={lists.pending} sel={sel} setSel={setSel} latestBatch={latestId} mode="pending" batchMap={batchMap}
            bulk={selected.length > 0 && <>
            <Button tone="primary" onClick={() => markWorked(selected)}>Mark {selected.length} as worked</Button>
            <Button onClick={() => carry(selected)}>Carry over {selected.length}</Button>
          </>}
            rowAction={(i) => <span className="inline-flex gap-1.5 justify-end">
            <Button tone="quiet" onClick={() => carry([i.id])} title="Move to Carried over to give it a TAT">Carry over</Button>
            <Button onClick={() => markWorked([i.id])}>Worked</Button>
          </span>}
            empty="Nothing pending from earlier lists." />
        </>
      )}
      <TatModal ids={tatFor} items={data?.items || []} onClose={() => setTatFor(null)}
        onSaved={async (n) => { toast(`TAT saved for ${n} Req #${n === 1 ? "" : "s"}.`); setSel({}); await load(); }} />
      <DelayNoteModal c={delayItem ? emailAsSlice(delayItem) : null} note={delayItem ? notes[delayItem.r_number] || null : null} now={now}
        onClose={() => setDelayItem(null)} onSaved={(m) => toast(m)} />
      {tab === "carried" && (
        <>
          <Note tone="info">Req #s still not worked when the day was closed. <b>Paste or type a TAT</b> for each one (tick several to set them together). A Req # with tests due at different times can have <b>more than one TAT</b>: tick each TAT as it is worked. Each shows time left or how long it is overdue, and the Req # leaves this tab when it is marked worked. Overdue ones can be given a delay reason, which admins see on the Delays page.</Note>
          <ItemTable items={lists.carried} sel={sel} setSel={setSel} latestBatch={latestId} mode="carried" now={now} notes={notes} onTatDone={tatDone}
            bulk={selected.length > 0 && <>
              <Button tone="primary" onClick={() => setTatFor(selected)}>Set TAT for {selected.length}</Button>
              <Button onClick={() => markWorked(selected)}>Mark {selected.length} as worked</Button>
              <Button tone="quiet" onClick={() => uncarry(selected)}>Move back</Button>
            </>}
            rowAction={(i) => <span className="inline-flex gap-1.5 flex-wrap justify-end">
              {tatState(dueTat(i), now)?.over && (notes[i.r_number]
                ? <button className="text-left cursor-pointer" onClick={() => setDelayItem(i)} title={notes[i.r_number].reason}>
                    <span className="block text-xs text-ink">{notes[i.r_number].reason_category}</span>
                    <span className="flex gap-1 items-center"><span className="num text-xs text-ink-2">+{delayText(notes[i.r_number].delay_minutes)}</span><DelayStatusBadge s={notes[i.r_number].status} /></span>
                  </button>
                : <Button tone="danger" onClick={() => setDelayItem(i)}>Delay reason</Button>)}
              <Button onClick={() => setTatFor([i.id])}>{i.tat_at ? "Change TAT" : "Set TAT"}</Button>
              <Button onClick={() => markWorked([i.id])}>Worked</Button>
            </span>}
            empty="Nothing carried over. At the end of the day, use Close the day to move everything still not worked here." />
        </>
      )}
      {tab === "audit" && isAdmin && <AuditTrail toast={toast} />}
      {tab === "flagged" && (
        <>
          <Note tone="warn">These were flagged as duplicates <b>before already-worked requisitions were skipped automatically</b>. Remove them in Meditech, then mark them here. New uploads no longer add to this list; the tab disappears once it is empty.</Note>
          <ItemTable items={lists.flagged} sel={sel} setSel={setSel} latestBatch={latest?.id ?? null} mode="flagged"
            bulk={<>
              {selected.length > 0 && <Button tone="primary" onClick={() => markRemoved(selected)}>Mark {selected.length} as removed</Button>}
              {lists.flagged.length > 0 && <Button onClick={copyFlagged}>Copy all Req #s</Button>}
            </>}
            rowAction={(i) => <Button onClick={() => markRemoved([i.id])}>Removed</Button>}
            empty="No duplicates flagged." />
        </>
      )}
      {tab === "worked" && (
        <ItemTable items={lists.worked} sel={{}} setSel={() => {}} latestBatch={latest?.id ?? null} mode="worked"
          rowAction={(i) => <Button tone="quiet" onClick={async () => {
            try { if (i.status === "removed") await api.emailUndoRemoved(i.id); else await api.emailUndoWorked(i.id); await load(); } catch (e: any) { toast(e.message, "err"); }
          }}>Undo</Button>}
          empty="Nothing worked yet." />
      )}
      {tab === "history" && (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-ink-3" style={{ background: C.raised }}>
              {["Uploaded", "By", "File", "Type", "Report run", "Rows", "New", "Already listed", "Already worked (skipped)", "Flagged", "Cleared", ""].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}
            </tr></thead>
            <tbody>
              {(data?.batches || []).map((b) => (
                <tr key={b.id} className="border-t" style={{ borderColor: C.line, opacity: b.undone_at ? 0.5 : 1 }}>
                  <td className="px-3 py-2 num">{fmtIso(b.uploaded_at)}</td>
                  <td className="px-3 py-2">{b.uploaded_by.split("@")[0]}</td>
                  <td className="px-3 py-2">{b.file_name}</td>
                  <td className="px-3 py-2">{b.source === "scan" ? "Scanned" : "Meditech file"}{b.mode === "partial" ? ", add only" : ""}</td>
                  <td className="px-3 py-2 num">{b.run_date || ""}</td>
                  <td className="px-3 py-2 num">{b.row_count}</td>
                  <td className="px-3 py-2 num">{b.stats?.new ?? ""}</td>
                  <td className="px-3 py-2 num">{b.stats?.carried_over ?? ""}</td>
                  <td className="px-3 py-2 num">{b.stats?.already_worked ?? ""}</td>
                  <td className="px-3 py-2 num">{b.stats?.flagged || ""}</td>
                  <td className="px-3 py-2 num">{b.stats?.cleared ?? ""}</td>
                  <td className="px-3 py-2">{b.undone_at && <Badge color={C.ink3}>Undone</Badge>}</td>
                </tr>
              ))}
              {!data?.batches.length && <tr><td className="px-3 py-6 text-ink-3" colSpan={12}>No uploads yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {/* Reading progress */}
      <Modal open={!!reading} onClose={() => {}} title="Reading the report">
        <p className="text-ink mb-2">{reading?.msg}</p>
        <div className="h-2 rounded-full overflow-hidden" style={{ background: "var(--track)" }}>
          <div className="h-full rounded-full transition-all" style={{ width: `${reading?.pct ?? 0}%`, background: C.accent }} />
        </div>
        <p className="text-xs text-ink-3 mt-2">Scanned printouts take about 10 seconds a page. Keep this window open.</p>
      </Modal>

      {/* Review before saving */}
      <Modal open={!!report} onClose={() => !saving && setReport(null)} wide title="Check this upload">
        {report && p && (
          <>
            <p className="text-sm text-ink-2 mb-3">
              <b>{report.fileName}</b>: {report.screen ? "Meditech screen captures" : report.source === "scan" ? "scanned printout (read by OCR)" : "Meditech file"}
              {report.runDate ? `, ${report.screen ? "list for" : "report run"} ${report.runDate}` : ""}, {report.pages} {report.pictures ? "picture" : "page"}{report.pages === 1 ? "" : "s"}.
              {" "}{finalRows.length} requisition{finalRows.length === 1 ? "" : "s"} will be uploaded.
              {!!report.overlapMerged && <> {report.overlapMerged} shown twice on overlapping captures were counted once.</>}
              {!!report.partialSkipped && <> {report.partialSkipped} half-visible line{report.partialSkipped === 1 ? " was" : "s were"} skipped at the edges of captures (each is normally shown in full on the next capture).</>}
            </p>

            <div className="mb-4">
              <p className="font-semibold text-ink mb-1">Which lists to upload</p>
              {!report.groups.some((g) => g.isEmail) && (
                <Note tone="warn">This file doesn't name the <b>{EMAIL_ACCOUNT_LABEL}</b> account. Untick any list below that isn't EMAIL-account patients.</Note>
              )}
              <ul className="space-y-1">
                {report.groups.filter((g) => g.rows > 0 || report.unreadable.some((u) => u.group === g.key)).map((g) => (
                  <li key={g.key}>
                    <label className="flex items-center gap-2 text-sm text-ink cursor-pointer">
                      <input type="checkbox" className="w-4 h-4" checked={!!groupsOn[g.key]} onChange={(e) => setGroupsOn({ ...groupsOn, [g.key]: e.target.checked })} />
                      <span><b>{g.label}</b>{g.isEmail && <Badge color={C.accent}>EMAIL</Badge>} <span className="text-ink-3">{g.rows} row{g.rows === 1 ? "" : "s"}, {report.pictures ? "picture" : "page"}{g.firstPage === g.lastPage ? ` ${g.firstPage}` : `s ${g.firstPage}–${g.lastPage}`}</span></span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>

            <dl className="text-sm mb-4">
              {([["New: will go on To work", p.new], ["Already on To work or Pending: kept once, not added again", p.carried],
                ["Already worked: skipped automatically (stays on Worked)", p.skipped.length],
                ...(p.back ? [["Back in the report after leaving it (never worked): to work again", p.back]] : []),
                ["No longer in the report: will be cleared", p.cleared]] as [string, number][]).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 py-1.5 border-b" style={{ borderColor: C.line }}>
                  <dt className="text-ink-2">{k}</dt><dd className="num font-semibold" style={{ color: k.startsWith("Already worked") && v ? C.success : C.ink }}>{v}</dd>
                </div>
              ))}
            </dl>

            {bigClear && <Note tone="warn"><b>Is this the whole report?</b> {p.cleared} requisitions would be cleared. If you uploaded only part of the report, use <b>Add / update only</b>.</Note>}

            {activeChecks.length > 0 && (
              <div className="mb-4">
                <p className="font-semibold text-ink mb-1">Please check {activeChecks.length} row{activeChecks.length === 1 ? "" : "s"} the scan couldn't read clearly</p>
                <p className="text-xs text-ink-3 mb-2">Compare the number with the picture. Correct it if needed, then tick <b>Correct</b>, or <b>Leave out</b> the row.</p>
                <ul className="space-y-2">
                  {activeChecks.map(([k, c]) => {
                    const row = report.rows[Number(k)] as ReportRow;
                    const valid = /^\d{9}$/.test(c.r.replace(/\D/g, ""));
                    return (
                      <li key={k} className="rounded-md p-2.5" style={{ background: c.ok ? tint(C.success, 8) : c.skip ? C.raised : tint(C.warning, 10), border: `1px solid ${C.line}` }}>
                        {row.crop && <img src={row.crop} alt={`Scanned line for Req # ${row.r_number}`} className="w-full max-w-xl rounded mb-2 border bg-white" style={{ borderColor: C.line }} />}
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="text-sm text-ink-2">Req # <input className={`${inputBase} num w-36 ml-1`} value={c.r} disabled={c.skip}
                            onChange={(e) => setChecks({ ...checks, [k]: { ...c, r: e.target.value, ok: false } })} style={!valid && !c.skip ? { borderColor: C.danger } : undefined} /></label>
                          <label className="text-sm text-ink-2">Acc # <input className={`${inputBase} num w-28 ml-1`} value={c.acc} disabled={c.skip}
                            onChange={(e) => setChecks({ ...checks, [k]: { ...c, acc: e.target.value, ok: false } })} /></label>
                          <label className="flex items-center gap-1.5 text-sm text-ink cursor-pointer">
                            <input type="checkbox" className="w-4 h-4" disabled={c.skip || !valid} checked={c.ok} onChange={(e) => setChecks({ ...checks, [k]: { ...c, ok: e.target.checked } })} /> Correct
                          </label>
                          <label className="flex items-center gap-1.5 text-sm text-ink-2 cursor-pointer">
                            <input type="checkbox" className="w-4 h-4" checked={c.skip} onChange={(e) => setChecks({ ...checks, [k]: { ...c, skip: e.target.checked, ok: false } })} /> Leave out
                          </label>
                          <span className="text-xs text-ink-3">page {row.page}: {row.why.join(", ")}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {unreadableOn > 0 && (
              <Note tone="err">{unreadableOn} line{unreadableOn === 1 ? "" : "s"} couldn't be read at all and will be left out. If one of them matters, upload a clearer scan or the Meditech file.</Note>
            )}

            {unresolved > 0 && <p className="text-sm mb-2" style={{ color: C.warning }}>Tick <b>Correct</b> or <b>Leave out</b> on every row above before saving ({unresolved} left).</p>}
            <div className="grid sm:grid-cols-[1fr_1fr_auto] gap-3 items-start">
              <div>
                <Button tone="primary" className="w-full" disabled={saving || unresolved > 0 || badReq > 0 || !finalRows.length} onClick={() => apply("full")}>{saving ? "Saving…" : "Apply full report"}</Button>
                <p className="text-xs text-ink-3 mt-1">This is today's complete report. Requisitions not in it are cleared.</p>
              </div>
              <div>
                <Button className="w-full" disabled={saving || unresolved > 0 || badReq > 0 || !finalRows.length} onClick={() => apply("partial")}>Add / update only</Button>
                <p className="text-xs text-ink-3 mt-1">Part of the report. Nothing is cleared.</p>
              </div>
              <Button tone="quiet" disabled={saving} onClick={() => setReport(null)}>Cancel</Button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}

const daysSince = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86400e3));

function ItemTable({ items, sel, setSel, mode, bulk, rowAction, empty, latestBatch, batchMap, now = Date.now(), onTatDone }: {
  onTatDone?: (i: api.EmailItem, t: api.EmailTat, done: boolean) => void;
  items: api.EmailItem[]; sel: Record<number, boolean>; setSel: (s: Record<number, boolean>) => void; mode: "work" | "pending" | "carried" | "flagged" | "worked";
  batchMap?: Map<number, api.EmailBatch>; now?: number; notes?: Record<string, api.DelayNote>;
  bulk?: React.ReactNode; rowAction: (i: api.EmailItem) => React.ReactNode; empty: string; latestBatch: number | null;
}) {
  const selectable = mode !== "worked";
  const all = items.length > 0 && items.every((i) => sel[i.id]);
  return (
    <div className="card overflow-hidden">
      {(bulk || selectable) && items.length > 0 && (
        <div className="flex items-center gap-3 px-4 py-2.5 border-b flex-wrap" style={{ borderColor: C.line, background: C.raised }}>
          {selectable && <label className="flex items-center gap-2 text-sm text-ink cursor-pointer">
            <input type="checkbox" className="w-4 h-4" checked={all} onChange={(e) => setSel(e.target.checked ? Object.fromEntries(items.map((i) => [i.id, true])) : {})} /> Select all
          </label>}
          {bulk}
        </div>
      )}
      {!items.length ? <p className="p-6 text-ink-3 text-sm">{empty}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-ink-3">
              {selectable && <th className="px-4 py-2 w-8"></th>}
              {["Req #", "Acc #", "Collected", "Entered", mode === "work" ? "On the list" : mode === "pending" ? "Pending since (list uploaded)" : mode === "carried" ? "Carried over" : mode === "flagged" ? "Worked" : "Done",
                mode === "flagged" ? "Flagged" : mode === "pending" ? "Uploaded by" : mode === "carried" ? "TAT" : "", ""].map((h, i) =>
                <th key={i} className="px-3 py-2 font-medium">{h}</th>)}
            </tr></thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id} className="border-t" style={{ borderColor: C.line, background: sel[i.id] ? tint(C.accent, 7) : undefined,
                  boxShadow: mode === "carried" && tatState(dueTat(i), now)?.over ? `inset 4px 0 0 ${C.danger}` : undefined }}>
                  {selectable && <td className="px-4 py-2"><input type="checkbox" className="w-4 h-4" checked={!!sel[i.id]} onChange={(e) => setSel({ ...sel, [i.id]: e.target.checked })} aria-label={`Select ${i.r_number}`} /></td>}
                  <td className="px-3 py-2 num font-semibold text-ink">{i.r_number}</td>
                  <td className="px-3 py-2 num text-ink-2">{i.acc_number}</td>
                  <td className="px-3 py-2 num text-ink-2">{i.collection}</td>
                  <td className="px-3 py-2 num text-ink-2">{i.entered}</td>
                  <td className="px-3 py-2 text-ink-2">
                    {mode === "work" && (i.first_batch_id === latestBatch ? <Badge color={C.accent}>New today</Badge> : <Badge color={C.warning}>Carried over</Badge>)}
                    {mode === "pending" && (() => {
                      const b = i.first_batch_id != null ? batchMap?.get(i.first_batch_id) : undefined;
                      if (!b) return <span className="text-ink-3">Earlier list</span>;
                      const d = daysSince(b.uploaded_at);
                      return <><span className="num">{fmtIso(b.uploaded_at)}</span> <Badge color={d >= 3 ? C.danger : C.warning}>{d === 0 ? "today" : `${d} day${d === 1 ? "" : "s"}`}</Badge>
                        {b.run_date && <span className="text-ink-3 text-xs"> report run {b.run_date}</span>}</>;
                    })()}
                    {mode === "flagged" && <>{(i.worked_by || "").split("@")[0]}, <span className="num">{fmtIso(i.worked_at)}</span></>}
                    {mode === "worked" && (i.status === "removed"
                      ? <>Duplicate removed by {(i.removed_by || "").split("@")[0]}, <span className="num">{fmtIso(i.removed_at)}</span></>
                      : <>Worked by {(i.worked_by || "").split("@")[0]}, <span className="num">{fmtIso(i.worked_at)}</span></>)}
                    {mode === "carried" && <><span className="num">{fmtIso(i.carried_at)}</span> <span className="text-xs text-ink-3">by {(i.carried_by || "").split("@")[0]}</span></>}
                    {mode === "worked" && i.tat_at && i.worked_at && (() => {
                      const tats = api.emailTats(i), late = workedLate(i);
                      return (
                        <span className="block text-xs" style={{ color: late ? C.danger : C.success }}>
                          {late ? (tats.length > 1 ? "Worked after a TAT" : "Worked after its TAT") : `Worked within its TAT${tats.length > 1 ? "s" : ""}`} (<span className="num">{tats.map((t) => fmtIso(t.at)).join(", ")}</span>)
                        </span>
                      );
                    })()}
                    {mode === "worked" && !!i.times_skipped && (
                      <span className="block text-xs text-ink-3">Skipped in {i.times_skipped} later {i.times_skipped === 1 ? "report" : "reports"}, last <span className="num">{fmtIso(i.last_skipped_at)}</span></span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-ink-2">{mode === "pending" && (() => { const b = i.first_batch_id != null ? batchMap?.get(i.first_batch_id) : undefined; return b ? b.uploaded_by.split("@")[0] : ""; })()}{mode === "flagged" && <>{i.times_flagged > 1 ? <Badge color={C.danger}>{i.times_flagged}× flagged</Badge> : "Since"} <span className="num">{fmtIso(i.flagged_at)}</span></>}
                    {mode === "carried" && (() => {
                      const tats = api.emailTats(i);
                      if (!tats.length) return <Badge color={C.warning}>No TAT yet</Badge>;
                      // One line per TAT. With several, each has a tick box for when that part is worked.
                      return (
                        <ul className="space-y-1.5">
                          {tats.map((t) => {
                            const s = tatState(t.at, now)!;
                            const late = !!t.done_at && after(t.done_at, t.at);
                            return (
                              <li key={t.at} className="flex items-start gap-2">
                                {tats.length > 1 && onTatDone && (
                                  <input type="checkbox" className="w-4 h-4 mt-0.5 cursor-pointer" checked={!!t.done_at} onChange={(e) => onTatDone(i, t, e.target.checked)}
                                    title="Tick when the results due at this TAT have been worked" aria-label={`TAT ${fmtIso(t.at)} of ${i.r_number} worked`} />
                                )}
                                <span>
                                  <span className="num" style={{ color: t.done_at ? C.ink3 : C.ink, textDecoration: t.done_at ? "line-through" : undefined }}>{fmtIso(t.at)}</span>
                                  <span className="block text-xs font-semibold" style={{ color: t.done_at ? (late ? C.danger : C.success) : s.color }}>
                                    {t.done_at ? `Worked ${fmtIso(t.done_at)}${late ? " (late)" : ""}` : s.text}
                                  </span>
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      );
                    })()}</td>
                  <td className="px-3 py-2 text-right">{rowAction(i)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ---------------- Audit trail (admins only) ---------------- */
const ACTION_COLOR: Record<string, string> = {
  "Uploaded report": C.accent, "Upload undone": C.danger, "Added from report": C.ink3, "Marked worked": C.success, "Worked undone": C.warning,
  "Flagged for duplicate removal": C.danger, "Marked removed in Meditech": C.success, "Removal undone": C.warning,
  "Cleared (no longer in report)": C.ink3, "Back in report": C.warning, "Already worked: skipped": C.ink2,
  "Carried over (end of day)": C.warning, "Moved back from Carried over": C.ink2, "TAT set": C.accent,
  "TAT worked": C.success, "TAT worked undone": C.warning,
};

/** Paste or type the TATs (due dates and times, one per line) for one or more carried-over Req #s. */
function TatModal({ ids, items, onClose, onSaved }: {
  ids: number[] | null; items: api.EmailItem[]; onClose: () => void; onSaved: (n: number) => void;
}) {
  // A plain text box, so a date copied from Meditech (or anywhere) can be pasted straight in. One TAT per line.
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const chosen = ids ? items.filter((i) => ids.includes(i.id)) : [];
  useEffect(() => {
    if (!ids) return;
    const one = chosen.length === 1 ? chosen[0] : null;
    setText(one ? api.emailTats(one).map((t) => fmtIso(t.at)).join("\n") : ""); setErr(null); setBusy(false);
  }, [ids?.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!ids) return null;

  const lines = text.split(/[\n;]+/).map((l) => l.trim()).filter(Boolean).map((line) => ({ line, tat: parseTat(line) }));
  const unread = lines.filter((l) => !l.tat).length;
  const isos = [...new Set(lines.flatMap((l) => (l.tat ? [l.tat.date.toISOString()] : [])))].sort();

  async function save(clear = false) {
    if (!ids) return;
    if (!clear) {
      if (!lines.length) return setErr("Paste or type the date and time the result is due.");
      if (unread) return setErr(`${unread} line${unread === 1 ? "" : "s"} can't be read as a date. Correct ${unread === 1 ? "it" : "them"}, for example 24/12/2026 14:30.`);
      if (isos.length > 12) return setErr("At most 12 TATs for one Req #.");
    }
    setBusy(true); setErr(null);
    try { const n = await api.emailSetTats(ids, clear ? [] : isos); onSaved(n); onClose(); } catch (e: any) { setErr(e.message); setBusy(false); }
  }
  return (
    <Modal open onClose={onClose} title={chosen.length === 1 ? `TAT for Req # ${chosen[0]!.r_number}` : `TAT for ${ids.length} Req #s`}>
      {chosen.length > 1 && <p className="text-sm text-ink-2 mb-3 num break-words">{chosen.slice(0, 12).map((i) => i.r_number).join(", ")}{chosen.length > 12 ? ` and ${chosen.length - 12} more` : ""}</p>}
      {chosen.length > 1 && chosen.some((i) => i.tat_at) && <Note tone="warn">This replaces the TATs already set on these Req #s.</Note>}
      <label className="block text-sm text-ink-2 mb-3">
        <span className="block mb-1 font-medium">Due date and time</span>
        <textarea className={`${inputBase} w-full num`} rows={3} value={text} onChange={(e) => { setText(e.target.value); setErr(null); }} autoFocus
          placeholder="24/12/2026 14:30" spellCheck={false} />
        <span className="block mt-1 text-xs text-ink-3">Paste or type it, day first: 24/12/2026 14:30, 24/12/26 1430 or 24 Dec 2026 2:30 pm. For more than one TAT, put each on its own line.</span>
      </label>
      {lines.length > 0 && (
        <ul className="text-sm mb-3 space-y-1">
          {lines.map((l, k) => {
            if (!l.tat) return <li key={k} style={{ color: C.danger }}><span className="num">{l.line}</span>: can't read this as a date</li>;
            const past = l.tat.date.getTime() < Date.now();
            return (
              <li key={k} className="text-ink">
                {lines.length > 1 && <span className="text-ink-3">TAT {k + 1}: </span>}
                {l.tat.date.toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" })}
                {l.tat.noTime && <span className="text-xs" style={{ color: C.warning }}> (no time given: end of the day)</span>}
                {past && <span className="text-xs" style={{ color: C.warning }}> (already past)</span>}
              </li>
            );
          })}
        </ul>
      )}
      {err && <Note tone="err">{err}</Note>}
      <div className="flex gap-2 justify-end flex-wrap mt-4">
        {chosen.some((i) => i.tat_at) && <Button tone="quiet" className="mr-auto" onClick={() => save(true)} disabled={busy}>Remove TAT</Button>}
        <Button tone="quiet" onClick={onClose}>Cancel</Button>
        <Button tone="primary" onClick={() => save()} disabled={busy}>{busy ? "Saving…" : "Save TAT"}</Button>
      </div>
    </Modal>
  );
}
const dayInput = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function describe(r: api.EmailAuditRow): string {
  const d = r.details || {};
  if (r.action === "Uploaded report")
    return `${d.file ?? ""} (${d.type === "scan" ? "scanned" : "Meditech file"}${d.mode === "partial" ? ", add only" : ""}${d.report_run ? `, run ${d.report_run}` : ""}): ${d.rows} rows, ${d.new} new, ${d.carried_over} already listed, ${d.already_worked != null ? `${d.already_worked} already worked (skipped)` : `${d.flagged} flagged`}, ${d.cleared} cleared`;
  if (r.action === "TAT set" && Array.isArray(d.tats)) { // several TATs (18_email_multi_tat.sql)
    const list = (a: unknown) => (Array.isArray(a) ? a.map((t) => fmtIso(String(t))).join(", ") : "");
    return d.tats.length ? `due ${list(d.tats)}${list(d.was_tats) ? ` (was ${list(d.was_tats)})` : ""}` : "TAT removed";
  }
  if (r.action === "TAT set") return d.tat ? `due ${fmtIso(d.tat)}${d.was ? ` (was ${fmtIso(d.was)})` : ""}` : "TAT removed";
  if (r.action === "TAT worked") return `the TAT due ${fmtIso(d.tat)}${d.late ? ", after it had passed" : ""}`;
  if (r.action === "TAT worked undone") return `the TAT due ${fmtIso(d.tat)}`;
  if (r.action === "Marked worked" && d.tat && d.count > 1) return d.late ? `after one of its ${d.count} TATs` : `within its ${d.count} TATs`;
  if (r.action === "Marked worked" && d.tat) return d.late ? `after its TAT (${fmtIso(d.tat)})` : `within its TAT (${fmtIso(d.tat)})`;
  if (r.action === "Already worked: skipped")
    return `worked by ${String(d.worked_by ?? "").split("@")[0]}${d.worked_at ? ` at ${fmtIso(d.worked_at)}` : ""}${d.times_skipped > 1 ? `; skipped ${d.times_skipped} times` : ""}`;
  if (r.action === "Upload undone") return `${d.file ?? ""}, uploaded by ${String(d.uploaded_by ?? "").split("@")[0]} at ${fmtIso(d.uploaded_at)}`;
  if (r.action === "Flagged for duplicate removal" && d.times_flagged > 1) return `flagged ${d.times_flagged} times`;
  if (r.action === "Cleared (no longer in report)" && d.was && d.was !== "open") return `was ${d.was}`;
  if (r.action === "Cleared (no longer in report)") return "was not worked";
  return "";
}

function AuditTrail({ toast }: { toast: (m: string, t?: "ok" | "err") => void }) {
  const [from, setFrom] = useState(() => dayInput(new Date(Date.now() - 6 * 86400e3)));
  const [to, setTo] = useState(() => dayInput(new Date()));
  const [rows, setRows] = useState<api.EmailAuditRow[] | null>(null);
  const [q, setQ] = useState("");
  const [who, setWho] = useState("");
  const [action, setAction] = useState("");
  const [showAdded, setShowAdded] = useState(false);
  const toastRef = useRef(toast); toastRef.current = toast;

  useEffect(() => {
    let live = true;
    setRows(null);
    const start = new Date(`${from}T00:00:00`), end = new Date(`${to}T00:00:00`); end.setDate(end.getDate() + 1);
    api.loadEmailAudit(start.toISOString(), end.toISOString())
      .then((r) => { if (live) setRows(r); })
      .catch((e) => { if (live) { setRows([]); toastRef.current(`${e.message}. Has 11_email_audit.sql been run?`, "err"); } });
    return () => { live = false; };
  }, [from, to]);

  const people = useMemo(() => [...new Set((rows || []).map((r) => r.actor))].sort(), [rows]);
  const actions = useMemo(() => [...new Set((rows || []).map((r) => r.action))].sort(), [rows]);
  const shown = useMemo(() => {
    const d = q.replace(/\D/g, "");
    return (rows || []).filter((r) => (!d || (r.r_number || "").includes(d)) && (!who || r.actor === who)
      && (action ? r.action === action : showAdded || d || r.action !== "Added from report"));
  }, [rows, q, who, action, showAdded]);

  function exportCsv() {
    const out = [["When", "Who", "Action", "Req #", "Upload #", "Details"].join(",")];
    shown.forEach((r) => out.push([fmtIso(r.at), csvCell(r.actor), csvCell(r.action), r.r_number || "", r.batch_id ?? "", csvCell(describe(r))].join(",")));
    downloadFile(`email_audit_${from}_to_${to}.csv`, out.join("\n"), "text/csv;charset=utf-8;");
  }

  return (
    <div className="card overflow-hidden">
      <div className="flex flex-wrap items-end gap-3 px-4 py-3 border-b" style={{ borderColor: C.line, background: C.raised }}>
        <label className="text-xs text-ink-3">From<input type="date" className={`${inputBase} block mt-1`} value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
        <label className="text-xs text-ink-3">To<input type="date" className={`${inputBase} block mt-1`} value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
        <label className="text-xs text-ink-3">Req #<input className={`${inputBase} block mt-1 w-40`} placeholder="Any" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="text-xs text-ink-3">Who<select className={`${inputBase} block mt-1`} value={who} onChange={(e) => setWho(e.target.value)}>
          <option value="">Everyone</option>{people.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
        <label className="text-xs text-ink-3">Action<select className={`${inputBase} block mt-1`} value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="">All actions</option>{actions.map((a) => <option key={a} value={a}>{a}</option>)}</select></label>
        {!action && !q && <label className="flex items-center gap-1.5 text-sm text-ink-2 cursor-pointer pb-2">
          <input type="checkbox" className="w-4 h-4" checked={showAdded} onChange={(e) => setShowAdded(e.target.checked)} /> Show each requisition added from a report</label>}
        <Button tone="quiet" className="ml-auto" onClick={exportCsv} disabled={!shown.length}>Export (CSV)</Button>
      </div>
      {rows === null ? <p className="p-6 text-ink-3 text-sm">Loading…</p> : !shown.length ? <p className="p-6 text-ink-3 text-sm">Nothing recorded for these filters.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-ink-3">
              {["When", "Who", "Action", "Req #", "Details"].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}
            </tr></thead>
            <tbody>
              {shown.slice(0, 2000).map((r) => (
                <tr key={r.id} className="border-t align-top" style={{ borderColor: C.line }}>
                  <td className="px-3 py-2 num whitespace-nowrap">{fmtIso(r.at)}</td>
                  <td className="px-3 py-2">{r.actor}</td>
                  <td className="px-3 py-2"><Badge color={ACTION_COLOR[r.action] || C.ink2}>{r.action}</Badge></td>
                  <td className="px-3 py-2 num font-semibold"><button className="cursor-pointer underline decoration-dotted" onClick={() => setQ(r.r_number || "")} title="Show this requisition's history">{r.r_number}</button></td>
                  <td className="px-3 py-2 text-ink-2">{describe(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {shown.length > 2000 && <p className="px-4 py-3 text-xs text-ink-3">Showing the latest 2,000 of {shown.length}. Narrow the dates or use Export for all.</p>}
        </div>
      )}
      <p className="px-4 py-2.5 text-xs text-ink-3 border-t" style={{ borderColor: C.line }}>Recorded automatically and cannot be edited or deleted. Only admins can see this tab.</p>
    </div>
  );
}
