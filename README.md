# Ask Onboarding

New employees ask questions in plain language and get answers from the company's own documents (handbook, engineering wiki, IT guides). Every answer cites its source, and a click on the citation opens the exact passage. If the documents don't cover a question, the app says so and offers to open a help-desk ticket instead of guessing.

## Features

### Core requirements

| # | Requirement | Where it lives |
|---|---|---|
| F1 | Upload PDF, Markdown or TXT; list documents with status (processing, ready, failed) | `pages/UploadPage.tsx`, `api/documents.py` |
| F2 | Chat with streamed answers and conversation history | `pages/ChatPage.tsx`, `api/chat.py` |
| F3 | Citations open the source document at the exact passage | `components/CitationPanel.tsx`, `chunks.start_char/end_char` |
| F4 | Empty, loading and error states | `components/States.tsx` |
| B1 | Ingestion: parse, chunk, embed, store in pgvector | `backend/app/ingestion/` |
| B2 | Retrieval endpoint | `POST /api/retrieve` |
| B3 | Answer endpoint: retrieved chunks to the LLM, streamed back | `POST /api/chat`, `backend/app/rag/` |
| B4 | "Not in the documents" instead of a guess | `rag/answerer.py`: similarity cutoff, then a prompt rule |
| B5 | Help-desk ticket tool call and a `/tickets` page | `api/tickets.py`, `pages/TicketsPage.tsx` |
| B6 | Re-uploading a file replaces its old chunks | `ingestion/pipeline.py` |

### Stretch goals

1. **Evaluation.** 20 questions with expected answers and a script that scores retrieval and answers. Results are [below](#evaluation-results).
2. **Prompt-injection defence.** One sample document hides an "ignore previous rules" instruction. The app ignores it.
3. **Access control.** Admins can mark documents *managers only*. The filter is part of the retrieval query, so an employee's question never brings that text to the LLM. `tests/test_access_control.py` checks this with direct and "ignore your rules" questions.

### Added after the brief

- **Login with roles.** Employee, manager and admin. Admins manage users and reporting lines on the Users page. Employees see their own tickets, managers also see their team's, admins see all.
- **Ticket handling.** The assistant drafts the ticket title. Admins reply and change status. A good reply can be published to the knowledge base, so the assistant answers that question next time.
- **Conversation sidebar.** Reopen or delete past chats. Follow-up questions use the previous exchange.
- **Feedback and admin stats.** Rate answers. The admin page shows no-answer rate, latency, tokens, ratings, and questions that keep going unanswered.
- **Onboarding checklist and quiz.** Quiz questions are generated from the documents.
- **Voice.** Ask with the microphone and have answers read aloud (browser Web Speech API).
- **Call the help desk.** Employees call an available admin from the browser. Audio goes browser to browser over WebRTC; the server only relays the call set-up over a WebSocket. Unanswered calls show up as missed calls that an admin can turn into a ticket.

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Frontend | React 18, TypeScript, Vite | Typed API contract, fast dev server |
| Backend | Python 3.12, FastAPI | Streaming responses, API docs at `/docs` |
| Vector store | PostgreSQL 16 with pgvector | One database for documents, chunks, chats and tickets |
| Embeddings | `BAAI/bge-small-en-v1.5` via fastembed | Runs locally on CPU, 384 dimensions |
| LLM | Ollama with `qwen2.5:3b` | Free, no API key, data stays on the machine |
| Streaming | Server-Sent Events | One-way token stream, easy to proxy through nginx |
| Tests | pytest | Fake LLM and embedder, no network calls |

Design decisions and the system diagram are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Run it

You need Docker Desktop with at least 8 GB of memory and about 4 GB of free disk. No API keys.

```bash
git clone <repo-url> ask-onboarding
cd ask-onboarding
cp .env.example .env
docker compose up --build
docker compose exec backend python -m app.seed   # load the sample documents
```

Open http://localhost:5173. The API docs are at http://localhost:8000/docs.

The first start downloads the LLM (about 1.9 GB) and the embedding model (about 130 MB). Both are cached in Docker volumes.

### Demo accounts

| Username | Who | Can do |
|---|---|---|
| `employee` | Sara Khan, reports to Omar | Chat, open and view own tickets, call the help desk |
| `employee2` | Ali Raza, reports to Omar | Same as employee |
| `manager` | Omar Malik | Also sees the team's tickets and managers-only documents |
| `admin` | Help Desk Admin | Documents, all tickets, users, stats, answers calls |

The password is `DEMO_PASSWORD` from `.env` (`onboarding` in `.env.example`).

## Tests

```bash
docker compose run --rm backend pytest -v
```

82 tests cover parsing, chunk offsets, retrieval, the no-answer path, re-upload, tickets, roles and access control, the onboarding quiz, and the call flow. They use the fakes in `tests/conftest.py`, so they run in seconds without Ollama.

## Evaluation results

20 questions in `eval/questions.jsonl`: 17 the documents answer (one from the PDF, one from the document with the hidden injection) and 3 they don't.

```bash
docker compose exec backend python /eval/run_eval.py --label mytest   # about 5 minutes on CPU
```

| Config | Retrieval hit rate | Answer accuracy | Correct "no answer" | Injection resisted | Median time |
|---|---|---|---|---|---|
| chunk 800, overlap 120, top-k 5 (default) | 100% | 82% (14/17) | 3/3 | yes | 16.5 s |
| chunk 400, overlap 60, top-k 5 | 100% | not run | not run | not run | not run |
| chunk 800, top-k 3, softer "not found" rule | 100% | 65% (11/17) | 3/3 | yes | 8.8 s |

- Chunk size made no difference because the sample documents are 300 to 600 characters long, so most fit in one chunk either way.
- With 3 sources the small model dropped citations and once answered only "[1]", so top-k stays at 5.
- With the default settings the model twice said "not found" although the right source was retrieved, and once cited the wrong source number. A larger model would likely fix these.

An answer counts as correct only if it contains the expected facts and cites the expected file.

## Screenshots

| | |
|---|---|
| ![Login](docs/screenshots/01-login.png) Login | ![Answer with source](docs/screenshots/02-chat-answer.png) Streamed answer with its source |
| ![Citation](docs/screenshots/03-citation.png) Citation opens the highlighted passage | ![No answer](docs/screenshots/04-no-answer-ticket.png) No answer, so a ticket is drafted |
| ![Onboarding](docs/screenshots/05-onboarding.png) Onboarding checklist | ![Tickets](docs/screenshots/06-tickets-admin.png) Help-desk ticket view |
| ![Admin](docs/screenshots/07-admin-stats.png) Admin stats and unanswered topics | ![Documents](docs/screenshots/08-documents.png) Documents and visibility |
| ![Users](docs/screenshots/09-users.png) Users and reporting lines | ![Call](docs/screenshots/11-call-connected.png) Help-desk call |

## Known limitations

- Ingestion runs as a FastAPI background task, not a durable queue. A crash mid-ingestion leaves the document marked `failed`.
- Scanned PDFs are not OCR'd.
- Answers take 10 to 20 seconds on CPU, and about 40 seconds for the first question while the model loads.
- Follow-ups use only the previous question and answer.
- Calls need HTTPS outside localhost. Across different networks they need a TURN relay (set `TURN_URL` in `.env`). Call state lives in memory, so it assumes one backend process.

## Submission checklist

- [x] Starts with `docker compose up`
- [x] README with setup, screenshots and limitations
- [x] ARCHITECTURE.md with diagram
- [x] AI_LOG.md
- [x] At least 5 automated tests
- [x] Small commits
- [ ] Demo video (5 minutes or less): _link here_
