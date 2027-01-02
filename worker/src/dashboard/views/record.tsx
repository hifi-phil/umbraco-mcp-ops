// An opened issue or PR: the record of its whole build (../record.ts), which
// is the same from the issue and from its PR. This only renders it.

import type { LogEntry } from "../../db/log-entries";
import { actorLabel, ago, effectText, githubHref, listHref, rowId, when, type Filters } from "../model";
import { MAX_RECORD_ITEMS, MAX_TRANSITIONS, type BuildRecord, type RecordItem, type RecordPart, type TimelineRow } from "../record";
import { KindTag, Running, StateTag } from "./tags";

type Open = { repo: string; n: number };

/** What the rows need to say where they came from and to link to each other. */
type Context = { repo: string; items: Map<number, RecordItem>; now: number; entryId: (id: number) => string; entries: Set<number> };

const Unread = ({ what }: { what: string }) => <span class="unread">{what} couldn't be read. Refresh to try again.</span>;

function By({ actor }: { actor?: string | null }) {
  const by = actorLabel(actor);
  if (!by) return null;
  return <> · by {by.person ? <span class="person">{by.text}</span> : by.text}</>;
}

const kindText = (kind: RecordItem["kind"] | undefined) => (kind === "pr" ? "PR " : kind === "issue" ? "Issue " : "");

/** The issue or PR a row came from. */
const From = ({ n, c }: { n: number; c: Context }) => (
  <a class="quiet" href={githubHref(c.repo, n)}>
    {kindText(c.items.get(n)?.kind)}#{n}
  </a>
);

const When = ({ at, now }: { at: string; now: number }) => (
  <td>
    {when(at)}
    <div class="sub">{ago(at, now)}</div>
  </td>
);

/** A decision's journal entries, each a link when it's on this page. */
const Refs = ({ refs, c }: { refs: number[]; c: Context }) =>
  refs.length === 0 ? null : (
    <span class="sub">
      {" "}
      from journal{" "}
      {refs.map((r, i) => (
        <>
          {i > 0 && ", "}
          {c.entries.has(r) ? <a href={`#${c.entryId(r)}`}>#{r}</a> : `#${r}`}
        </>
      ))}
    </span>
  );

const EntryTag = ({ entry: e }: { entry: LogEntry }) => (
  <>
    <span class={`tag ${e.kind === "decision" ? "default" : "quiet"}`}>
      {e.kind}
      {e.category ? ` · ${e.category}` : ""}
    </span>{" "}
    <span class="muted">#{e.id}</span>
  </>
);

function Decisions({ record, c }: { record: BuildRecord; c: Context }) {
  const { decisions, failed } = record;
  return (
    <>
      <div class="panel-log-title">
        Decisions <span class="muted">({failed.includes("workLog") ? "unknown" : decisions.length})</span>
      </div>
      <div class="wrap">
        <table class="log work-log">
          <thead>
            <tr>
              <th>When</th>
              <th>Decision</th>
              <th>Routine</th>
              <th>From</th>
            </tr>
          </thead>
          <tbody>
            {decisions.length === 0 ? (
              <tr>
                <td colspan={4} class="empty">
                  {failed.includes("workLog") ? <Unread what="The work log" /> : "No decisions logged."}
                </td>
              </tr>
            ) : (
              decisions.map((e) => (
                <tr id={c.entryId(e.id)}>
                  <When at={e.created_at} now={c.now} />
                  <td>
                    <EntryTag entry={e} />
                    <Refs refs={e.refs} c={c} />
                    <pre class="entry">{e.body}</pre>
                  </td>
                  <td>{e.routine}</td>
                  <td>
                    <From n={e.item} c={c} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Row({ row, c }: { row: TimelineRow; c: Context }) {
  if (row.type === "entry") {
    const e = row.entry;
    return (
      <tr id={c.entryId(e.id)}>
        <When at={row.at} now={c.now} />
        <td>
          <EntryTag entry={e} />
        </td>
        <td>
          <pre class="entry">{e.body}</pre>
        </td>
        <td>{e.routine}</td>
        <td>
          <From n={row.item} c={c} />
        </td>
      </tr>
    );
  }
  if (row.type === "run") {
    const { session_id: id, session_url: url, routine } = row.run;
    return (
      <tr>
        <When at={row.at} now={c.now} />
        <td>
          <span class="tag positive">run started</span>
        </td>
        <td>{url.startsWith("https://") ? <a href={url}>Session {id}</a> : id ? `Session ${id} (no link recorded)` : "No session recorded"}</td>
        <td>{routine}</td>
        <td>
          <From n={row.item} c={c} />
        </td>
      </tr>
    );
  }
  const t = row.transition;
  return (
    <tr>
      <When at={row.at} now={c.now} />
      <td>
        <code>{t.event}</code>
        <div class="sub">
          from {t.from_state}
          <By actor={t.actor} />
        </div>
      </td>
      <td>
        {effectText(t.to_effect)}
        {t.dropped_reason && <div class="sub">{t.dropped_reason}</div>}
      </td>
      <td>
        {t.run ?? <span class="muted">—</span>}
        {row.noSession && <div class="sub">no session recorded</div>}
      </td>
      <td>
        <From n={row.item} c={c} />
        <div class="sub">
          <span class={`tag ${t.mode === "enforce" ? "default" : "quiet"}`}>{t.mode}</span> {t.delivery_id ? `delivery ${t.delivery_id.slice(0, 8)}` : "no delivery"}
        </div>
      </td>
    </tr>
  );
}

const TIMELINE_PARTS: [RecordPart, string][] = [
  ["workLog", "The work log"],
  ["transitions", "The label changes"],
  ["runs", "The runs"],
];

function Timeline({ record, c }: { record: BuildRecord; c: Context }) {
  const { timeline, failed, cut } = record;
  const unread = TIMELINE_PARTS.filter(([part]) => failed.includes(part));
  return (
    <>
      <div class="panel-log-title">
        Timeline <span class="muted">({timeline.length}, oldest first)</span>
      </div>
      {unread.map(([, what]) => (
        <p class="panel-note">
          <Unread what={what} />
        </p>
      ))}
      {cut.transitions && <p class="panel-note muted">Only the newest {MAX_TRANSITIONS} label changes are shown; there are older ones.</p>}
      <div class="wrap">
        <table class="log">
          <thead>
            <tr>
              <th>When</th>
              <th>What</th>
              <th>Detail</th>
              <th>Routine</th>
              <th>From</th>
            </tr>
          </thead>
          <tbody>
            {timeline.length === 0 && unread.length === 0 ? (
              <tr>
                <td colspan={5} class="empty">
                  Nothing logged.
                </td>
              </tr>
            ) : (
              timeline.map((row) => <Row row={row} c={c} />)
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

const Fact = ({ label, children }: { label: string; children?: unknown }) => (
  <div>
    <div class="label">{label}</div>
    {children}
  </div>
);

function Waiting({ waiting: w }: { waiting: NonNullable<NonNullable<RecordItem["live"]>["waiting"]> }) {
  if (w.kind === "rate_limited") {
    return (
      <>
        {w.routine}, rate-limited: starts at {when(w.startsAt)}
      </>
    );
  }
  return (
    <>
      {w.routine}, running{w.blocked ? " but waiting on a permission prompt" : ""}
      <div class="sub">{w.watchdogDueAt ? `watchdog due ${when(w.watchdogDueAt)}` : "its watchdog's time isn't known"}</div>
    </>
  );
}

/** One issue or PR: where it is now, and what it's waiting for. */
function ItemFacts({ item, record, open, filters, now }: { item: RecordItem; record: BuildRecord; open: Open; filters: Filters; now: number }) {
  const { status: s, live } = item;
  // "Not tracked" is only said when both reads behind it worked.
  const unreadState = !item.closed && !s && (record.failed.includes("status") || record.failed.includes("items"));
  return (
    <div class="panel-facts">
      <div class="panel-item">
        {item.kind && <KindTag item={item} />}{" "}
        {item.n === open.n ? `#${item.n}` : <a href={`${listHref(filters, { open: { repo: open.repo, n: item.n }, n: null })}#${rowId({ repo: open.repo, n: item.n })}`}>#{item.n}</a>}
        {item.title ? ` ${item.title}` : ""}
      </div>
      <div class="facts">
        <Fact label="State">{unreadState ? <Unread what="Its status" /> : <StateTag item={item} />}</Fact>
        {s && (
          <>
            <Fact label="Routine">
              {s.routine ?? "—"}
              {s.running ? <> <Running status={s} /></> : null}
            </Fact>
            <Fact label="Attempt">{s.attempt || "—"}</Fact>
            <Fact label="Last step">
              {s.last_step ? (
                <>
                  {s.last_step} <span class="sub">{ago(s.last_step_at, now)}</span>
                </>
              ) : (
                "—"
              )}
            </Fact>
          </>
        )}
        {!live && (
          <Fact label="Waiting for">
            <Unread what="What it's waiting for, its approved commit and its rework counts" />
          </Fact>
        )}
        {live?.waiting && (
          <Fact label="Waiting for">
            <Waiting waiting={live.waiting} />
          </Fact>
        )}
        {live?.approvedHead && (
          <Fact label="Approved commit">
            <code>{live.approvedHead.slice(0, 7)}</code>
          </Fact>
        )}
        {live && item.kind !== "issue" && (
          <>
            <Fact label="CI fixes">
              {live.ciFixes} <div class="sub">since the review last passed or restarted</div>
            </Fact>
            <Fact label="Review reworks">
              {live.reviewLoopReworks} from review-loop <div class="sub">since the review last passed or restarted</div>
              {live.requestedReworks} asked for by others
            </Fact>
          </>
        )}
      </div>
    </div>
  );
}

export function Panel({ record, open, place, now, filters: f }: { record: BuildRecord; open: Open; place: string; now: number; filters: Filters }) {
  const items = new Map(record.items.map((i) => [i.n, i]));
  const item = items.get(open.n);
  const c: Context = {
    repo: open.repo,
    items,
    now,
    entryId: (id) => `${place}-entry-${id}`,
    entries: new Set([...record.decisions, ...record.timeline.flatMap((r) => (r.type === "entry" ? [r.entry] : []))].map((e) => e.id)),
  };
  return (
    <div class="box panel">
      <div class="panel-head">
        <div>
          <div class="eyebrow">
            {open.repo} · {item?.kind && <KindTag item={item} />}
          </div>
          <h2>
            #{open.n}
            {item?.title ? ` ${item.title}` : ""}
          </h2>
        </div>
        <div class="panel-actions">
          <a class="button secondary" href={githubHref(open.repo, open.n)}>
            GitHub
          </a>
          <a class="button secondary" href={`${listHref(f, { open: null, n: null })}#${rowId(open)}`} aria-label="Close the log">
            Close
          </a>
        </div>
      </div>
      {record.failed.includes("links") && (
        <p class="panel-note">
          <Unread what="The issues and PRs linked to this one" />
        </p>
      )}
      {record.failed.includes("items") && (
        <p class="panel-note">
          <Unread what="Titles and GitHub states" />
        </p>
      )}
      {record.cut.items && <p class="panel-note muted">Only {MAX_RECORD_ITEMS} of the linked issues and PRs are shown; there are more.</p>}
      {record.severalIssuesOf !== null && <p class="panel-note muted">PR #{record.severalIssuesOf} closes several issues. Open one of them to see any other PRs it has.</p>}
      {record.items.map((i) => (
        <ItemFacts item={i} record={record} open={open} filters={f} now={now} />
      ))}
      <Decisions record={record} c={c} />
      <Timeline record={record} c={c} />
    </div>
  );
}
