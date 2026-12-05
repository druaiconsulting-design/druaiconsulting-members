// api/_lib/elevenlabs.ts — MEMBERS REPO
// ElevenLabs reads a script aloud for Travis when DeAnna picks an ElevenLabs voice.
// Same reading steps as the app's Video Hub (dru-clear-app api/_lib/hubShared.ts).

export const ELEVEN_MAX_CHARS = 10000;

// Finds the ElevenLabs key among the Shared variables. Only whether it exists is ever reported.
export function elevenKey(): string | null {
  for (const n of ["VITE_ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY", "XI_API_KEY"]) {
    if (process.env[n]) return process.env[n]!;
  }
  const other = Object.keys(process.env).sort().find(n => /ELEVEN/.test(n) && !/VOICE|MODEL|AGENT/.test(n) && process.env[n]);
  return other ? process.env[other]! : null;
}

function message(raw: string): string {
  try {
    const b: any = JSON.parse(raw);
    const m = b?.detail?.message || b?.detail?.status || b?.error?.message || b?.message || b?.detail;
    if (typeof m === "string" && m) return m;
  } catch { /* not JSON */ }
  return raw.slice(0, 300);
}

export async function elevenSpeak(
  key: string, voiceId: string, text: string
): Promise<{ audio: Buffer; error?: undefined } | { audio?: undefined; error: string }> {
  const speak = (model: string) =>
    fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({ text, model_id: model }),
    });
  let r = await speak("eleven_v4");
  if (!r.ok && [400, 404, 422].includes(r.status)) {
    const first = message(await r.text());
    if (!/model/i.test(first)) return { error: `ElevenLabs would not make the voice (${r.status}): ${first}` };
    r = await speak("eleven_multilingual_v2");
  }
  if (!r.ok) return { error: `ElevenLabs would not make the voice (${r.status}): ${message(await r.text())}` };
  const audio = Buffer.from(await r.arrayBuffer());
  if (!audio.length) return { error: "ElevenLabs returned an empty audio file." };
  return { audio };
}
