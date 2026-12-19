/**
 * The text the storefront chat panel shows when /api/assistant/chat refuses a
 * request (AUDIT-0691-CHAT-LIMIT). The AI SDK's chat transport throws an
 * `APICallError` whose `message` and `responseBody` are the raw response text,
 * so without this the panel printed the JSON body itself. A refusal with a
 * known `code` gets a sentence in the shop's language; any other JSON body
 * shows its `error`; anything else its message.
 */

const LIMIT_TEXT: Record<string, { en: string; da: string }> = {
  chat_rate_limited: {
    en: "You are sending messages a little too fast. Wait a moment and try again.",
    da: "Du sender beskeder lidt for hurtigt. Vent et øjeblik, og prøv igen.",
  },
  chat_daily_cap: {
    en: "The assistant has reached today's limit. Please try again tomorrow.",
    da: "Assistenten har nået dagens grænse. Prøv igen i morgen.",
  },
  chat_unavailable: {
    en: "The assistant is unavailable right now. Please try again in a moment.",
    da: "Assistenten er ikke tilgængelig lige nu. Prøv igen om et øjeblik.",
  },
};

const FALLBACK = "Something went wrong. Try again in a moment, or refresh the page.";

function parseBody(text: unknown): { code?: unknown; error?: unknown } | null {
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as { code?: unknown; error?: unknown })
      : null;
  } catch {
    return null;
  }
}

/** Danish only on the `da` locale; every other locale reads English. */
export function chatErrorMessage(
  body: { code?: unknown; error?: unknown } | null,
  fallbackMessage: string | undefined,
  locale: string,
): string {
  const code = typeof body?.code === "string" ? body.code : null;
  if (code && Object.hasOwn(LIMIT_TEXT, code)) {
    return locale === "da" ? LIMIT_TEXT[code].da : LIMIT_TEXT[code].en;
  }
  if (typeof body?.error === "string" && body.error) return body.error;
  return fallbackMessage || FALLBACK;
}

/** Read the refusal out of whatever the chat transport threw. */
export async function chatErrorFromThrown(err: unknown, locale: string): Promise<string> {
  const e = (err ?? {}) as {
    message?: string;
    responseBody?: string;
    cause?: { response?: Response };
    response?: Response;
  };
  let body = parseBody(e.responseBody) ?? parseBody(e.message);
  const resp = e.cause?.response ?? e.response;
  if (!body && resp) {
    try {
      body = parseBody(await resp.text());
    } catch {
      // ignore — fall through to the message
    }
  }
  return chatErrorMessage(body, body ? undefined : e.message, locale);
}
