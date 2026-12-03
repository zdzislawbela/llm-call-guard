// Type check only (npm run typecheck), never run: the official SDK client fits ModelClient as it is, so the guard
// needs no adapter and no SDK dependency of its own. Constructing the client makes no request.
import Anthropic from "@anthropic-ai/sdk";
import { createGuard, MemoryStore } from "../src/index.ts";

export const guard = createGuard({ client: new Anthropic({ apiKey: "not-used" }), store: new MemoryStore() });
