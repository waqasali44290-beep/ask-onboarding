// Tickets page. Employees: their own tickets, the help desk's reply, "mark as solved".
// Managers: the same for their own tickets, plus their team's tickets (read-only).
// Admins: every ticket, filter by status, change status and write a reply.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, messageOf } from "../api/client";
import { useUser } from "../auth";
import MissedCalls from "../components/MissedCalls";
import { EmptyState, ErrorState, LoadingState } from "../components/States";
import type { Ticket, TicketStatus } from "../types";

const STATUS_LABELS: Record<TicketStatus, string> = { open: "Open", in_progress: "In progress", resolved: "Resolved" };
const FILTERS: (TicketStatus | "all")[] = ["all", "open", "in_progress", "resolved"];
type Owner = "all" | "mine" | "team";

export default function TicketsPage() {
  const user = useUser();
  const isAdmin = user.role === "admin";
  const isManager = user.role === "manager";
  const [owner, setOwner] = useState<Owner>("all");
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<TicketStatus | "all">(isAdmin ? "open" : "all");

  const load = useCallback(async () => {
    setError(null);
    try {
      setTickets(await api.listTickets());
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function replace(updated: Ticket) {
    setTickets((current) => current?.map((ticket) => (ticket.id === updated.id ? updated : ticket)) ?? null);
  }

  const ownerMatches = (ticket: Ticket) =>
    owner === "all" || (owner === "mine") === (ticket.user_id === user.id);
  const visible = tickets?.filter(ownerMatches) ?? [];
  const count = (status: TicketStatus | "all") =>
    visible.filter((ticket) => status === "all" || ticket.status === status).length;
  const shown = visible.filter((ticket) => filter === "all" || ticket.status === filter);

  return (
    <section className="page">
      <h1>{isAdmin ? "Help-desk tickets" : isManager ? "Team tickets" : "My tickets"}</h1>
      <p className="muted">
        {isAdmin
          ? "Questions employees couldn't answer from the documents. Reply, then mark them resolved."
          : isManager
            ? "Your tickets and your team's. The help desk replies here."
            : "Questions you sent to the help desk. Their reply appears here."}
      </p>

      {isAdmin && <MissedCalls onTicketCreated={load} />}

      {isManager && tickets && tickets.length > 0 && (
        <div className="segmented" role="group" aria-label="Whose tickets">
          {(["all", "mine", "team"] as Owner[]).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={owner === value}
              className={owner === value ? "segmented-active" : undefined}
              onClick={() => setOwner(value)}
            >
              {value === "all" ? "Everyone" : value === "mine" ? "Mine" : "My team"}
            </button>
          ))}
        </div>
      )}

      {tickets && tickets.length > 0 && (
        <div className="tabs" role="tablist" aria-label="Filter by status">
          {FILTERS.map((status) => (
            <button
              key={status}
              type="button"
              role="tab"
              aria-selected={filter === status}
              className={`tab${filter === status ? " tab-active" : ""}`}
              onClick={() => setFilter(status)}
            >
              {status === "all" ? "All" : STATUS_LABELS[status]} <span className="tab-count">{count(status)}</span>
            </button>
          ))}
        </div>
      )}

      {error && <ErrorState message={error} onRetry={load} />}
      {!error && tickets === null && <LoadingState label="Loading tickets…" />}
      {tickets?.length === 0 && (
        <EmptyState title="No tickets yet">
          <p className="muted">
            When the assistant can't answer a question in <Link to="/chat">Chat</Link>, it offers to open one.
          </p>
        </EmptyState>
      )}
      {tickets && tickets.length > 0 && shown.length === 0 && <EmptyState title="Nothing here" />}

      <ul className="ticket-list">
        {shown.map((ticket) => (
          <li key={ticket.id}>
            <TicketCard ticket={ticket} isAdmin={isAdmin} isOwn={ticket.user_id === user.id} onChange={replace} />
          </li>
        ))}
      </ul>
    </section>
  );
}

interface CardProps {
  ticket: Ticket;
  isAdmin: boolean;
  isOwn: boolean; // a manager viewing a team member's ticket can only read it
  onChange: (t: Ticket) => void;
}

function TicketCard({ ticket, isAdmin, isOwn, onChange }: CardProps) {
  const [status, setStatus] = useState<TicketStatus>(ticket.status);
  const [response, setResponse] = useState(ticket.response ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(change: { status?: TicketStatus; response?: string }) {
    setSaving(true);
    setError(null);
    try {
      onChange(await api.updateTicket(ticket.id, change));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setSaving(false);
    }
  }

  async function publish() {
    setSaving(true);
    setError(null);
    try {
      onChange(await api.publishTicket(ticket.id));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setSaving(false);
    }
  }

  const changed = status !== ticket.status || response.trim() !== (ticket.response ?? "");

  return (
    <article className="ticket">
      <header className="ticket-header">
        <div>
          <h2 className="ticket-title">
            <span className="muted">#{ticket.id}</span> {ticket.title}
          </h2>
          <p className="muted ticket-meta">
            {!isOwn && <>{ticket.user_name} · </>}
            opened {new Date(ticket.created_at).toLocaleString()}
            {ticket.resolved_at && <> · resolved {new Date(ticket.resolved_at).toLocaleString()}</>}
          </p>
        </div>
        <span className={`badge badge-${ticket.status}`}>{STATUS_LABELS[ticket.status]}</span>
      </header>

      {ticket.title !== ticket.question && <p className="ticket-question">“{ticket.question}”</p>}

      {isAdmin ? (
        <div className="ticket-admin">
          <label htmlFor={`response-${ticket.id}`} className="ticket-label">
            Reply to {ticket.user_name}
          </label>
          <textarea
            id={`response-${ticket.id}`}
            className="input"
            rows={2}
            value={response}
            onChange={(event) => setResponse(event.target.value)}
            placeholder="Write the answer the employee will see…"
          />
          <div className="ticket-row">
            <select
              className="input select"
              value={status}
              onChange={(event) => setStatus(event.target.value as TicketStatus)}
              aria-label="Status"
            >
              {Object.entries(STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="button button-primary"
              disabled={saving || !changed}
              onClick={() => save({ status, response: response.trim() })}
            >
              {saving ? "Saving…" : "Save"}
            </button>
            {ticket.response && !changed && (
              <button type="button" className="button button-learn" disabled={saving} onClick={publish}>
                {ticket.document_id ? "↻ Update in knowledge base" : "📚 Add answer to knowledge base"}
              </button>
            )}
          </div>
          {ticket.document_id && (
            <p className="learned">✓ In the knowledge base: the assistant now answers this question by itself.</p>
          )}
        </div>
      ) : (
        <>
          {ticket.response ? (
            <div className="ticket-response">
              <p className="ticket-label">Help desk reply</p>
              <p>{ticket.response}</p>
            </div>
          ) : (
            <p className="muted ticket-waiting">Waiting for the help desk to reply.</p>
          )}
          {isOwn && ticket.status !== "resolved" && (
            <button type="button" className="button" disabled={saving} onClick={() => save({ status: "resolved" })}>
              {saving ? "Saving…" : "Mark as solved"}
            </button>
          )}
        </>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}
