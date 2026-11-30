// Full-screen call card (like a phone call): calling, incoming, connected with a timer, ended.
import { useEffect, useState } from "react";
import { useCalls } from "../calls";
import Avatar from "./Avatar";
import { MicIcon, MicOffIcon, PhoneIcon } from "./Icons";

function useTimer(startedAt: number | null): string {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!startedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  if (!startedAt) return "";
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export default function CallScreen() {
  const { status, peer, startedAt, muted, message, accept, decline, hangUp, toggleMute } = useCalls();
  const timer = useTimer(startedAt);
  if (status === "idle") return null;

  const label = {
    calling: "Calling the help desk…",
    incoming: "Incoming call",
    connecting: "Connecting…",
    connected: timer,
    ended: message ?? "Call ended",
  }[status];

  return (
    <div className="call-backdrop" role="dialog" aria-modal="true" aria-label="Call">
      <div className={`call-card call-${status}`}>
        <div className="call-avatar">
          <Avatar name={peer?.name ?? "Help desk"} />
        </div>
        <p className="call-name">{peer?.name ?? "Help desk"}</p>
        <p className="call-status" aria-live="polite">
          {label}
        </p>

        {status === "incoming" && (
          <div className="call-actions">
            <button type="button" className="call-button call-decline" onClick={decline} aria-label="Decline">
              <PhoneIcon />
            </button>
            <button type="button" className="call-button call-accept" onClick={accept} aria-label="Accept">
              <PhoneIcon />
            </button>
          </div>
        )}
        {(status === "calling" || status === "connecting" || status === "connected") && (
          <div className="call-actions">
            {status === "connected" && (
              <button
                type="button"
                className={`call-button call-mute${muted ? " call-muted" : ""}`}
                onClick={toggleMute}
                aria-pressed={muted}
                aria-label={muted ? "Unmute" : "Mute"}
              >
                {muted ? <MicOffIcon /> : <MicIcon />}
              </button>
            )}
            <button type="button" className="call-button call-decline" onClick={hangUp} aria-label="Hang up">
              <PhoneIcon />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Admin switch: appear available for calls or not (remembered on the server). */
export function AvailabilityToggle() {
  const { available, setAvailable } = useCalls();
  return (
    <label className={`availability${available ? " availability-on" : ""}`} title="Employees can call you while this is on">
      <input type="checkbox" role="switch" checked={available} onChange={(event) => setAvailable(event.target.checked)} />
      <span className="switch" aria-hidden="true" />
      {available ? "Taking calls" : "Calls off"}
    </label>
  );
}

/** Nav button for employees and managers; green dot when someone at the help desk is online. */
export function CallButton() {
  const { helpdeskOnline, status, call } = useCalls();
  return (
    <button
      type="button"
      className="call-nav"
      onClick={call}
      disabled={!helpdeskOnline || (status !== "idle" && status !== "ended")}
      title={helpdeskOnline ? "Call the help desk" : "Nobody at the help desk is online"}
    >
      <PhoneIcon /> Call help desk
      <span className={`presence${helpdeskOnline ? " presence-online" : ""}`} aria-hidden="true" />
      <span className="visually-hidden">{helpdeskOnline ? "(online)" : "(offline)"}</span>
    </button>
  );
}
