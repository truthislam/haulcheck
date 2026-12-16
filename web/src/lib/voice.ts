import { sb, isDemo } from "../supabase";

// Voice in with the browser's Web Speech API; voice out with a natural voice from the
// speak edge function when it is set up, else the browser's own voice. Plus a plain
// word matcher for driver commands. Driver phrases are short and fixed, so they are
// matched here, offline; only free questions would need ask-haulcheck.

type Rec = {
  lang: string; interimResults: boolean; maxAlternatives: number; continuous: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
};
type RecCtor = new () => Rec;

const speechTag: Record<string, string> = { en: "en-US", es: "es-US", so: "so-SO", am: "am-ET", om: "om-ET", sw: "sw-KE" };

function recCtor(): RecCtor | null {
  const w = window as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}
export const canListen = () => typeof window !== "undefined" && !!recCtor();

// One open mic at a time. "finish" ends it and keeps what was said; "cancel" throws it away.
let session: { finish: () => void; cancel: () => void } | null = null;

/**
 * Opens the mic and keeps it open, like a modern voice chat: silence never ends it,
 * the user taps again to finish (finishListening). Chrome closes its recognizer on its
 * own after a pause, so we quietly restart it until the user is done.
 * untilPause: for short answers (yes / no), finish by itself after the first phrase.
 * Resolves with the text ("" if nothing); rejects only for a blocked or missing mic.
 */
export function listen(lang = "en", opts: { untilPause?: boolean } = {}): Promise<string> {
  const C = recCtor();
  if (!C) return Promise.reject(new Error("This browser can't hear you. Use the buttons, or try Chrome or Safari."));
  session?.cancel();
  stopSpeaking(); // tapping the mic cuts the voice off, like any voice assistant
  return new Promise((resolve, reject) => {
    let finals = "", interim = "", done = false, wantStop = false, restarts = 0;
    let r: Rec | null = null;
    const text = () => (finals + " " + interim).replace(/\s+/g, " ").trim();
    const end = (val: string | Error) => {
      if (done) return;
      done = true; session = null; clearTimeout(cap);
      if (val instanceof Error) reject(val); else resolve(val);
    };
    // Safety cap so a forgotten mic doesn't stay open forever.
    const cap = setTimeout(() => { wantStop = true; r?.stop(); }, opts.untilPause ? 10_000 : 90_000);
    const start = () => {
      const rec = new C();
      r = rec;
      rec.lang = speechTag[lang] ?? "en-US";
      rec.interimResults = true; rec.maxAlternatives = 1; rec.continuous = true;
      rec.onresult = (e) => {
        interim = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          if (res.isFinal) finals += " " + (res[0]?.transcript ?? "");
          else interim += " " + (res[0]?.transcript ?? "");
        }
        if (opts.untilPause && finals.trim()) { wantStop = true; rec.stop(); }
      };
      rec.onerror = (e) => {
        if (e.error === "not-allowed" || e.error === "service-not-allowed") end(new Error("Microphone is blocked. Allow it in the browser settings."));
        else if (e.error === "audio-capture") end(new Error("No microphone found."));
        // no-speech, aborted, network blips: onend decides whether to restart.
      };
      rec.onend = () => {
        if (done) return;
        if (wantStop || restarts > 30) { end(text()); return; }
        finals = text(); interim = ""; // keep anything half-heard before the restart
        restarts++;
        try { start(); } catch { end(text()); }
      };
      rec.start();
    };
    session = {
      finish: () => { wantStop = true; r?.stop(); },
      cancel: () => { wantStop = true; r?.abort(); end(""); },
    };
    try { start(); } catch (e) { end(new Error("Couldn't open the microphone (" + (e as Error).message + ").")); }
  });
}
/** Second tap: stop listening and use what was said. */
export function finishListening() { session?.finish(); }
/** Throw away what was heard (leaving the screen, starting over). */
export function stopListening() { session?.cancel(); }

// The browser default voice is the old robotic one on most Windows/Chrome setups.
// Pick the most human-sounding English voice the device has instead.
const VOICE_RANK = [/natural/i, /neural/i, /google us english/i, /(aria|jenny|guy|ava|emma|andrew|brian)/i, /samantha|alex/i, /google/i];
let bestVoice: SpeechSynthesisVoice | null | undefined;
function pickVoice(): SpeechSynthesisVoice | null {
  if (bestVoice !== undefined) return bestVoice;
  const all = window.speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith("en"));
  if (!all.length) return null; // voices load async; try again next time
  const score = (v: SpeechSynthesisVoice) => {
    const i = VOICE_RANK.findIndex((re) => re.test(v.name));
    return (i < 0 ? 99 : i) * 2 + (v.lang === "en-US" ? 0 : 1);
  };
  bestVoice = [...all].sort((x, y) => score(x) - score(y))[0];
  return bestVoice;
}
if (typeof window !== "undefined" && "speechSynthesis" in window) {
  window.speechSynthesis.getVoices();
  window.speechSynthesis.addEventListener?.("voiceschanged", () => { bestVoice = undefined; });
}

// Natural voice (speak edge function). Off in the demo (no backend) and for the rest
// of the session once the function says it isn't set up or fails.
let natural = !isDemo;
let audio: HTMLAudioElement | null = null;
let endCurrent: (() => void) | null = null;
let turn = 0;

/** Cuts off whatever is being said right now. */
export function stopSpeaking() {
  turn++;
  if (audio) { audio.pause(); audio.src = ""; audio = null; }
  if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
  endCurrent?.(); endCurrent = null;
}

function browserSpeak(text: string, lang: string): Promise<void> {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = speechTag[lang] ?? "en-US";
    const v = pickVoice();
    if (v) { u.voice = v; u.lang = v.lang; }
    u.rate = 1.05;
    endCurrent = resolve;
    u.onend = () => resolve(); u.onerror = () => resolve();
    window.speechSynthesis.speak(u);
  });
}

async function naturalAudio(text: string): Promise<Blob | null> {
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), 5000)); // weak signal: don't leave the driver waiting
  const call = sb.functions.invoke("speak", { body: { text } })
    .then(({ data, error }) => {
      if (error || !(data instanceof Blob) || !data.size) { natural = false; return null; }
      return data;
    })
    .catch(() => { natural = false; return null; });
  return Promise.race([call, timeout]);
}

/** Says the text out loud. Resolves when done, when cut off, or right away if no voice is available. */
export async function speak(text: string, lang = "en"): Promise<void> {
  stopSpeaking();
  const mine = turn;
  if (natural && typeof Audio !== "undefined") {
    const blob = await naturalAudio(text);
    if (mine !== turn) return; // the mic opened or something newer was said meanwhile
    if (blob) {
      const url = URL.createObjectURL(blob);
      const a = new Audio(url);
      audio = a;
      const played = await new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => { URL.revokeObjectURL(url); if (audio === a) audio = null; resolve(ok); };
        endCurrent = () => done(true);
        a.onended = () => done(true);
        a.onerror = () => done(false);
        a.play().catch(() => done(false)); // autoplay blocked: use the browser voice instead
      });
      if (played || mine !== turn) return;
    }
  }
  return browserSpeak(text, lang);
}

// ---------- driver commands
export type DriverIntent =
  | { kind: "arrive" }
  | { kind: "depart" }
  | { kind: "door"; door: string }
  | { kind: "bol" }
  | { kind: "hos" }
  | { kind: "eta" }
  | { kind: "accept" }
  | { kind: "message"; body: string }
  | { kind: "help" }
  | { kind: "unknown"; text: string };

const WORD_NUM: Record<string, string> = {
  one: "1", two: "2", to: "2", too: "2", three: "3", four: "4", for: "4", five: "5", six: "6",
  seven: "7", eight: "8", ate: "8", nine: "9", ten: "10", eleven: "11", twelve: "12",
};

/** Turns a spoken phrase into one driver command. Order matters: the most specific checks come first. */
export function parseDriver(raw: string): DriverIntent {
  const text = raw.trim();
  const t = text.toLowerCase().replace(/[.,!?]/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return { kind: "unknown", text };

  const msg = text.match(/^(?:message|tell|text|send)\s+(?:to\s+)?(?:dispatch|dispatcher|the office|office)[\s,:]*(?:that\s+)?([\s\S]*)$/i);
  if (msg) return { kind: "message", body: msg[1].trim() };

  const door = t.match(/\b(?:door|dock)\s*(?:number\s*)?(\d{1,4}|[a-z]+)\b/);
  if (door && (/^\d+$/.test(door[1]) || WORD_NUM[door[1]])) return { kind: "door", door: WORD_NUM[door[1]] ?? door[1] };

  if (/\b(bol|b o l|bill of lading|paperwork|papers)\b/.test(t) && /\b(send|snap|photo|picture|take|scan|upload)\b/.test(t)) return { kind: "bol" };
  if (/\b(hours|hos|clock|drive time|driving time)\b/.test(t) && /\b(left|have|remaining|much|got)\b/.test(t)) return { kind: "hos" };
  if (/\b(eta|how far|miles left|how long|when do i get|arrival)\b/.test(t)) return { kind: "eta" };
  if (/\baccept\b/.test(t) || /\b(take|taking) (the|this|that) load\b/.test(t)) return { kind: "accept" };
  if (/\b(loaded|unloaded|empty|leaving|departed|departing|pulling out|rolling|all done|done here)\b/.test(t)) return { kind: "depart" };
  if (/\b(checked in|check in|checking in|arrived|i'm here|i am here|im here|at the shipper|at the receiver|on site)\b/.test(t)) return { kind: "arrive" };
  if (/\b(help|what can i say|commands)\b/.test(t)) return { kind: "help" };
  return { kind: "unknown", text };
}

export const DRIVER_HELP = "You can say: checked in, loaded, door 12, send BOL, hours left, E T A, accept load, or message dispatch and what to say.";

/** Yes / no / unclear, for spoken confirmations. */
export function parseYesNo(raw: string): "yes" | "no" | null {
  const t = raw.toLowerCase();
  if (/\b(no|nope|cancel|stop|don't|do not|wait)\b/.test(t)) return "no";
  if (/\b(yes|yeah|yep|yup|confirm|correct|do it|go ahead|sure|ok|okay)\b/.test(t)) return "yes";
  return null;
}

// ---------- manager commands
export type ManagerIntent =
  | { kind: "where"; who: string }
  | { kind: "needs" }
  | { kind: "snooze" }
  | { kind: "assign"; load: string; driver: string }
  | { kind: "help" }
  | { kind: "ask"; text: string };

/** Turns a spoken phrase into one manager command. Anything not matched goes to ask-haulcheck as a free question. */
export function parseManager(raw: string): ManagerIntent {
  const text = raw.trim();
  const t = text.toLowerCase().replace(/[.,!?]/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return { kind: "ask", text };

  const asg = t.match(/^(?:assign|give|put)\s+(?:load\s+(?:number\s+)?)?([a-z]?[\s-]?\d[\d\s-]*?)\s+(?:to|on|with)\s+(.+)$/);
  if (asg) return { kind: "assign", load: asg[1].replace(/\D/g, ""), driver: asg[2].replace(/^(?:driver|the driver)\s+/, "").trim() };

  const where = t.match(/\bwhere(?:'s| is|s| are)\s+(?:truck|unit|driver)?\s*(?:number\s+)?(.+)$/);
  if (where) {
    const w = where[1].replace(/\b(right now|now|at|today)\b/g, "").trim();
    if (w) return { kind: "where", who: WORD_NUM[w] ?? w };
  }

  if (/\bsnooze\b/.test(t)) return { kind: "snooze" };
  if (/\b(what needs me|what needs my attention|needs me|what's next|whats next|what is next|next thing|my list|what do i have)\b/.test(t)) return { kind: "needs" };
  if (/^(help|what can i say|commands)$/.test(t)) return { kind: "help" };
  return { kind: "ask", text };
}

export const MANAGER_HELP = "You can say: what needs me, snooze that, where's truck 12, assign load 1072 to Mike, or ask any question.";
