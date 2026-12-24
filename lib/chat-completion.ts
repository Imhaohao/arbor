import { parseOpenAIUsage, recordLlmCall, costOfUsage } from "./llm-usage";
import { chatCompletionsTransport, type ModelPurpose } from "./openai";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface ChatResponse {
  choices: Array<{ message: ChatMessage; finish_reason?: string }>;
}

/** One chat call on whichever model lane is funded for `purpose`, with its token cost recorded. */
export async function chatCompletion(
  body: Record<string, unknown>,
  timeoutMs: number,
  purpose: ModelPurpose = "agent",
): Promise<ChatResponse> {
  const transport = chatCompletionsTransport(purpose);
  const sanitized: Record<string, unknown> = { ...body, model: transport.model };
  // gpt-5.x rejects `reasoning_effort` together with `tools` on
  // /chat/completions. Strip it when tools are present; keep it on plain
  // calls where it prevents empty output. Azure deployments reject it always.
  if (
    (sanitized.tools && "reasoning_effort" in sanitized) ||
    transport.provider === "azure-openai" ||
    transport.provider === "foundry"
  ) {
    delete sanitized.reasoning_effort;
  }
  const started = Date.now();
  const res = await fetch(transport.url, {
    method: "POST",
    headers: { ...transport.headers, "content-type": "application/json" },
    body: JSON.stringify(sanitized),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`${transport.provider} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const reply = (await res.json()) as ChatResponse;
  const usage = parseOpenAIUsage(reply);
  if (usage) {
    recordLlmCall({
      provider: transport.provider === "azure-openai" ? "azure" : transport.provider,
      model: transport.model,
      usage,
      cost_usd: costOfUsage(usage, transport.model),
      duration_ms: Date.now() - started,
    });
  }
  return reply;
}
