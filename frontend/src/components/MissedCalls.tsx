// Admin: calls nobody answered. Turn one into a "call back" ticket, or dismiss it.
import { useCallback, useEffect, useState } from "react";
import { api, messageOf } from "../api/client";
import type { MissedCall } from "../types";
import Avatar from "./Avatar";
import { PhoneIcon } from "./Icons";

export default function MissedCalls({ onTicketCreated }: { onTicketCreated: () => void }) {
  const [calls, setCalls] = useState<MissedCall[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.missedCalls().then(setCalls).catch((err) => setError(messageOf(err)));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function act(call: MissedCall, action: "ticket" | "dismiss") {
    setError(null);
    try {
      if (action === "ticket") {
        await api.missedCallToTicket(call.id);
        onTicketCreated();
      } else {
        await api.dismissMissedCall(call.id);
      }
      setCalls((current) => current.filter((c) => c.id !== call.id));
    } catch (err) {
      setError(messageOf(err));
    }
  }

  if (calls.length === 0 && !error) return null;
  return (
    <section className="missed" aria-label="Missed calls">
      <h2 className="missed-title">
        <PhoneIcon /> Missed calls <span className="tab-count">{calls.length}</span>
      </h2>
      {error && <p className="error-text">{error}</p>}
      <ul>
        {calls.map((call) => (
          <li key={call.id} className="missed-call">
            <Avatar name={call.caller_name} />
            <div className="missed-text">
              <span className="filename">{call.caller_name}</span>
              <span className="muted">{new Date(call.started_at).toLocaleString()}</span>
            </div>
            <button type="button" className="button button-primary" onClick={() => act(call, "ticket")}>
              Create call-back ticket
            </button>
            <button type="button" className="button button-quiet" onClick={() => act(call, "dismiss")}>
              Dismiss
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
