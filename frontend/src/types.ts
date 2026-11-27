// Shared TypeScript types matching the backend schemas (backend/app/schemas.py).

export type Role = "employee" | "manager" | "admin";

export interface User {
  id: number;
  username: string;
  display_name: string;
  role: Role;
}

export interface UserAdmin extends User {
  manager_id: number | null;
  manager_name: string | null;
  team_size: number;
  is_active: boolean;
}

export interface NewUser {
  username: string;
  display_name: string;
  role: Role;
  password: string;
  manager_id: number | null;
}

// Only the fields being changed are sent.
export type UserChange = Partial<Pick<UserAdmin, "display_name" | "role" | "manager_id" | "is_active">> & {
  password?: string;
};

export type DocumentStatus = "processing" | "ready" | "failed";
export type Visibility = "everyone" | "managers";

export interface DocumentInfo {
  id: number;
  filename: string;
  mime_type: string;
  status: DocumentStatus;
  visibility: Visibility;
  error: string | null;
  chunk_count: number;
  created_at: string;
  updated_at: string;
}

export interface DocumentDetail extends DocumentInfo {
  full_text: string | null;
}

// One retrieved chunk the answer may cite as [n].
export interface Source {
  n: number;
  chunk_id: number;
  document_id: number;
  filename: string;
  content: string;
  start_char: number;
  end_char: number;
  page: number | null;
  score: number;
}

export type Rating = 1 | -1;

export interface AnswerLog {
  message_id: number;
  question: string;
  answer: string;
  user_name: string;
  created_at: string;
  latency_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_usd: number;
  no_answer: boolean;
  feedback: Rating | null;
}

export interface OnboardingTask {
  id: string;
  title: string;
  description: string;
  ask: string;
  done: boolean;
}

export interface Journey {
  tasks: OnboardingTask[];
  quiz_best: number | null;
  quiz_pass_percent: number;
}

export interface QuizItem {
  question: string;
  options: string[];
  answer: number;
  filename: string;
}

export interface MissedCall {
  id: number;
  caller_name: string;
  started_at: string;
}

export interface Gap {
  topic: string;
  count: number;
  examples: string[];
}

export interface AdminStats {
  answers: number;
  no_answers: number;
  no_answer_rate: number;
  avg_latency_ms: number | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_cost_usd: number;
  thumbs_up: number;
  thumbs_down: number;
  tickets: Record<string, number>;
  recent: AnswerLog[];
}

export interface StoredMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  citations: Source[];
  no_answer: boolean;
  feedback: Rating | null;
  created_at: string;
}

export interface Conversation {
  id: number;
  created_at: string;
  messages: StoredMessage[];
}

export interface DoneEvent {
  conversation_id: number;
  message_id: number;
  citations: Source[];
  no_answer: boolean;
  suggestions: string[];
}

// A message as the chat page shows it, including answers still streaming.
export type MessageStatus = "searching" | "thinking" | "streaming" | "done" | "no_answer" | "error";

export interface ChatMessage {
  key: string;
  role: "user" | "assistant";
  content: string;
  sources: Source[]; // everything sent to the LLM, numbered like the [n] markers
  citations: Source[]; // the ones the answer actually cited
  status: MessageStatus;
  offerTicket: boolean; // only for live no-answer replies, not ones loaded from history
  messageId: number | null; // database id, known once the answer is saved
  feedback: Rating | null;
  suggestions: string[]; // related questions shown under the answer
  spoken: boolean; // question asked by voice, so the answer is read aloud
}

export type TicketStatus = "open" | "in_progress" | "resolved";

export interface Ticket {
  id: number;
  title: string;
  question: string;
  user_id: number | null;
  user_name: string;
  conversation_id: number | null;
  status: TicketStatus;
  response: string | null;
  document_id: number | null; // reply published to the knowledge base
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface ConversationSummary {
  id: number;
  title: string;
  updated_at: string;
  message_count: number;
}

export interface NewTicket {
  title: string;
  question: string;
  conversation_id: number | null;
}
