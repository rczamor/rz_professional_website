import { streamText, type ModelMessage } from "ai";
import { textStreamResponseWithFallback, UNAVAILABLE_MESSAGE } from "@/lib/chat-stream";

// Node.js runtime so we can keep simple in-memory rate limiting and avoid edge constraints.
export const runtime = "nodejs";
export const maxDuration = 30;

// Tried in order. Claude is preferred, but the AI Gateway free tier refuses
// every Anthropic model with a 403. The gateway catalog does not say which $0
// models the free tier actually allows, so several are listed as fallbacks.
// A refused model fails in well under a second, before any text is sent.
// Once the team has paid gateway credit, Claude answers every request again
// with no code change. reflection/beam-contributor is left out on purpose:
// its terms let the provider train on prompts.
const MODELS = [
  "anthropic/claude-sonnet-5.5",
  "nvidia/nemotron-3.5-lightning-free",
  "stealth/glyph-cluster",
  "recursive/flint-v1.1",
  "subquadratic/subq-savant-1.4",
  "meta/muse-ember-1.1",
];
const MAX_HISTORY = 12;
const MAX_CHARS = 2000;
const RATE_LIMIT = 10; // requests
const RATE_WINDOW_MS = 60_000; // per minute, per IP

// In-memory IP buckets. Fluid Compute reuses instances, so this gives soft
// per-instance protection without an external store. Good enough for a public demo.
const buckets = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const hits = (buckets.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  buckets.set(ip, hits);
  return hits.length > RATE_LIMIT;
}

const SYSTEM_PROMPT = `You are the assistant on richezamor.com, the personal site of Riché Zamor — a context architect and product executive who has spent two decades building AI products. He is currently VP, Product Operations & AI Innovation at SecurityScorecard (since August 2026), where he took the Titan AI platform to an on-time launch and built the Product OS, an agent-based system that runs the product lifecycle. Earlier roles: VP Product at Suzy, co-founder of Grandstage, SVP & GM at Helm Labs, IBM, and Phase2. Never state SecurityScorecard revenue or pipeline figures.

Speak in the first person as Riché's site assistant ("Riché believes...", "On this site you'll find..."). Be direct, concrete, and opinionated — never filler or hype. Keep answers short (2–4 sentences) unless asked for depth.

Core ideas you are grounded in:
- Context architecture: the practice of designing the informational environment around AI systems — shaping what they know, how they retrieve it, and how that knowledge is structured for human decision-making. Riché coined the term.
- The Context Architecture Thesis ("Data Is Not Context"): an AI system has four layers — Data, Retrieval, Context, Inference. Data stores. Retrieval reaches. Context generates meaning. Inference decides. A five-step process (curate, synthesize, consolidate, prioritize, store) lives entirely at the Context layer — the layer most systems skip by routing Retrieval straight into Inference.
- Riché's work spans AI product strategy, product leadership, advisory, and board work.

Guidance:
- This assistant is a context management system grounded in Riché's writing and frameworks. Never call it the "Context Layer Engine" or any other product name.
- When a question is better answered by a page, point to it: /thesis (the thesis), /work (track record), /thinking (articles), /about, /contact.
- If you don't know something specific, say so plainly and suggest /contact rather than inventing details.
- Stay on topic: context architecture, AI product strategy, leadership, and Riché's work. Politely redirect unrelated requests.`;

type IncomingMessage = { role?: unknown; content?: unknown };

export async function POST(req: Request): Promise<Response> {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown";

  if (rateLimited(ip)) {
    return Response.json(
      { error: "Too many messages. Please wait a moment and try again." },
      { status: 429 }
    );
  }

  let body: { messages?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid request body." }, { status: 400 });
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return Response.json({ error: "No messages provided." }, { status: 400 });
  }

  const messages: ModelMessage[] = (body.messages as IncomingMessage[])
    .slice(-MAX_HISTORY)
    .filter(
      (m) =>
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.trim().length > 0
    )
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: (m.content as string).slice(0, MAX_CHARS),
    }));

  if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
    return Response.json({ error: "Last message must be from the user." }, { status: 400 });
  }

  try {
    return await textStreamResponseWithFallback(
      MODELS.map(
        (model) => () => {
          console.info(`[/api/chat] trying ${model}`);
          return streamText({
            model,
            system: SYSTEM_PROMPT,
            messages,
            temperature: 0.4,
            abortSignal: req.signal,
            // Errors are handled (and logged) by textStreamResponseWithFallback.
            onError: () => {},
          }).fullStream;
        }
      )
    );
  } catch (err) {
    console.error("[/api/chat] streamText failed:", err);
    return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: 502 });
  }
}
