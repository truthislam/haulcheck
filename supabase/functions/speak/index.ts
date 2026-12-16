// Natural voice: turns a short reply into speech with OpenAI's TTS.
// The key lives only here (OPENAI_API_KEY, set on the client's Supabase project).
// Without a key, or on any error, it answers 503 and the app falls back to the browser voice.
import { CORS, reply, requireUser, safeJson } from "../_shared/cors.ts";

const MAX_CHARS = 600; // voice replies are a sentence or two; this caps cost per call

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const { error } = await requireUser(req);
  if (error) return reply({ error }, 401);

  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) return reply({ error: "natural voice not set up" }, 503);

  const body = await safeJson(req);
  const text = String(body?.text ?? "").trim().slice(0, MAX_CHARS);
  if (!text) return reply({ error: "nothing to say" }, 400);

  const r = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: Deno.env.get("TTS_MODEL") ?? "gpt-4o-mini-tts",
      voice: Deno.env.get("TTS_VOICE") ?? "coral",
      input: text,
      instructions: "Warm, calm and friendly, like a good dispatcher on the phone. Plain American English, natural pace.",
      response_format: "mp3",
    }),
  }).catch(() => null);
  if (!r?.ok) return reply({ error: "voice service failed" }, 503);

  // octet-stream so supabase-js functions.invoke hands the app a Blob.
  return new Response(r.body, { headers: { ...CORS, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
});
