// Help-desk calls: WebSocket signalling + WebRTC voice, shared with every page through context.
//
// Flow: employee presses "Call help desk" -> server rings all online admins -> one accepts ->
// the caller's browser sends a WebRTC "offer", the admin's browser replies with an "answer",
// both swap network candidates through the server, then audio flows directly between them.
import { api } from "./api/client";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export type CallStatus = "idle" | "calling" | "incoming" | "connecting" | "connected" | "ended";

interface Peer {
  name: string;
  role?: string;
}

interface CallState {
  status: CallStatus;
  peer: Peer | null;
  startedAt: number | null; // when audio connected, for the call timer
  muted: boolean;
  message: string | null; // why a call ended
  helpdeskOnline: boolean;
  available: boolean; // admins: taking calls right now
  setAvailable: (available: boolean) => void;
  call: () => void;
  accept: () => void;
  decline: () => void;
  hangUp: () => void;
  toggleMute: () => void;
}

// Fallback if the server list can't be loaded. The backend adds a TURN relay when one is
// configured in .env; without it, calls between different networks can be silent or choppy.
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
const RECONNECT_MS = 3000;

const CallContext = createContext<CallState | null>(null);

export function CallProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<CallStatus>("idle");
  const [peer, setPeer] = useState<Peer | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [helpdeskOnline, setHelpdeskOnline] = useState(false);
  const [available, setAvailableState] = useState(false);

  const socket = useRef<WebSocket | null>(null);
  const callId = useRef<number | null>(null);
  const connection = useRef<RTCPeerConnection | null>(null);
  const microphone = useRef<Promise<MediaStream> | null>(null);
  const pendingCandidates = useRef<RTCIceCandidateInit[]>([]); // arrived before the offer/answer
  const stopTone = useRef<(() => void) | null>(null);
  const remoteAudio = useRef<HTMLAudioElement>(null);
  const iceServers = useRef<RTCIceServer[]>(DEFAULT_ICE_SERVERS);

  useEffect(() => {
    api.iceServers().then((servers) => (iceServers.current = servers)).catch(() => {});
  }, []);

  const send = (payload: object) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(payload));
  };

  const silence = () => {
    stopTone.current?.();
    stopTone.current = null;
  };

  const finish = useCallback((reason: string | null) => {
    silence();
    connection.current?.close();
    connection.current = null;
    microphone.current?.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
    microphone.current = null;
    pendingCandidates.current = [];
    callId.current = null;
    setMuted(false);
    setStartedAt(null);
    setPeer(null);
    if (!reason) {
      setStatus("idle");
      setMessage(null);
      return;
    }
    setStatus("ended");
    setMessage(reason);
    // Show why the call ended for a moment, unless a new call has started since.
    setTimeout(() => setStatus((current) => (current === "ended" ? "idle" : current)), 3000);
  }, []);

  function openMicrophone(): Promise<MediaStream> {
    microphone.current ??= navigator.mediaDevices.getUserMedia({
      // Browser voice processing: removes echo from speakers, background noise and volume jumps.
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    return microphone.current;
  }

  function createConnection(stream: MediaStream): RTCPeerConnection {
    const peerConnection = new RTCPeerConnection({ iceServers: iceServers.current });
    stream.getTracks().forEach((track) => peerConnection.addTrack(track, stream));
    peerConnection.onicecandidate = (event) => {
      if (event.candidate) send({ type: "signal", call_id: callId.current, data: { candidate: event.candidate.toJSON() } });
    };
    peerConnection.ontrack = (event) => {
      const audio = remoteAudio.current;
      if (!audio) return;
      audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      // autoPlay alone is sometimes ignored by the browser, leaving the call silent; start it explicitly.
      audio.play().catch(() => {});
    };
    peerConnection.onconnectionstatechange = () => {
      if (peerConnection.connectionState === "connected") {
        setStatus("connected");
        setStartedAt(Date.now());
      } else if (peerConnection.connectionState === "failed") {
        send({ type: "hangup", call_id: callId.current });
        finish("The connection failed. Please try again.");
      }
    };
    connection.current = peerConnection;
    return peerConnection;
  }

  async function flushCandidates() {
    for (const candidate of pendingCandidates.current.splice(0)) await connection.current?.addIceCandidate(candidate);
  }

  async function handleSignal(data: { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) {
    if (data.sdp?.type === "offer") {
      // Admin side: the caller's browser describes the call; reply with an answer.
      const peerConnection = connection.current ?? createConnection(await openMicrophone());
      await peerConnection.setRemoteDescription(data.sdp);
      await flushCandidates();
      await peerConnection.setLocalDescription(await peerConnection.createAnswer());
      send({ type: "signal", call_id: callId.current, data: { sdp: peerConnection.localDescription } });
    } else if (data.sdp?.type === "answer") {
      await connection.current?.setRemoteDescription(data.sdp);
      await flushCandidates();
    } else if (data.candidate) {
      if (connection.current?.remoteDescription) await connection.current.addIceCandidate(data.candidate);
      else pendingCandidates.current.push(data.candidate);
    }
  }

  async function handle(event: { type: string; [key: string]: any }) {
    switch (event.type) {
      case "presence":
        setHelpdeskOnline(event.helpdesk_online);
        break;
      case "availability":
        setAvailableState(event.available);
        break;
      case "no_answer":
        finish("Nobody answered. The help desk can see your missed call and will get back to you.");
        break;
      case "ringing":
        callId.current = event.call_id;
        break;
      case "unavailable":
        finish("Nobody at the help desk is available right now. They can see your missed call and will get back to you.");
        break;
      case "incoming":
        if (callId.current !== null) {
          send({ type: "decline", call_id: event.call_id }); // already on a call
          break;
        }
        callId.current = event.call_id;
        setPeer(event.from);
        setStatus("incoming");
        stopTone.current = playTone("ring");
        break;
      case "accepted": {
        // Caller side: the help desk picked up, so start the WebRTC connection.
        if (event.call_id !== callId.current) break;
        silence();
        setPeer({ name: event.by.name, role: "admin" });
        setStatus("connecting");
        try {
          const peerConnection = createConnection(await openMicrophone());
          await peerConnection.setLocalDescription(await peerConnection.createOffer());
          send({ type: "signal", call_id: callId.current, data: { sdp: peerConnection.localDescription } });
        } catch {
          send({ type: "hangup", call_id: callId.current });
          finish("Microphone access is needed for calls.");
        }
        break;
      }
      case "signal":
        if (event.call_id === callId.current) await handleSignal(event.data);
        break;
      case "taken":
        if (event.call_id === callId.current) finish("A colleague answered this call.");
        break;
      case "declined":
        finish("The help desk can't take your call right now. Try again, or open a ticket.");
        break;
      case "ended":
        if (event.call_id === callId.current) finish("Call ended.");
        break;
    }
  }

  // The socket handler always calls the latest `handle`, which sees the latest state.
  const handler = useRef(handle);
  handler.current = handle;

  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    function connect() {
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${protocol}://${location.host}/api/calls/ws`);
      ws.onmessage = (event) => handler.current(JSON.parse(event.data));
      ws.onclose = (event) => {
        setHelpdeskOnline(false);
        if (!closed && event.code !== 4401) retry = setTimeout(connect, RECONNECT_MS); // 4401 = logged out
      };
      socket.current = ws;
    }
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      socket.current?.close();
    };
  }, []);

  const call = () => {
    if (status !== "idle" && status !== "ended") return;
    setMessage(null);
    setPeer({ name: "Help desk" });
    setStatus("calling");
    stopTone.current = playTone("ringback");
    send({ type: "call" });
  };

  const accept = () => {
    silence();
    setStatus("connecting");
    openMicrophone()
      .then(() => send({ type: "accept", call_id: callId.current }))
      .catch(() => {
        send({ type: "decline", call_id: callId.current });
        finish("Microphone access is needed to answer calls.");
      });
  };

  const decline = () => {
    send({ type: "decline", call_id: callId.current });
    finish(null);
  };

  const hangUp = () => {
    send({ type: "hangup", call_id: callId.current });
    finish(null);
  };

  const setAvailable = (value: boolean) => send({ type: "availability", available: value });

  const toggleMute = () => {
    microphone.current?.then((stream) => stream.getAudioTracks().forEach((track) => (track.enabled = muted)));
    setMuted(!muted);
  };

  return (
    <CallContext.Provider
      value={{ status, peer, startedAt, muted, message, helpdeskOnline, available, setAvailable, call, accept, decline, hangUp, toggleMute }}
    >
      {children}
      <audio ref={remoteAudio} autoPlay />
    </CallContext.Provider>
  );
}

export function useCalls(): CallState {
  const state = useContext(CallContext);
  if (!state) throw new Error("useCalls must be used inside <CallProvider>");
  return state;
}

/** Ring (incoming) or ring-back (outgoing) beeps with the Web Audio API. Returns a stop function. */
function playTone(kind: "ring" | "ringback"): () => void {
  const audio = new AudioContext();
  const beep = () => {
    const oscillator = audio.createOscillator();
    const volume = audio.createGain();
    oscillator.frequency.value = kind === "ring" ? 880 : 440;
    volume.gain.value = 0.08;
    oscillator.connect(volume).connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + 0.4);
  };
  beep();
  const timer = setInterval(beep, kind === "ring" ? 1200 : 3000);
  return () => {
    clearInterval(timer);
    audio.close();
  };
}
