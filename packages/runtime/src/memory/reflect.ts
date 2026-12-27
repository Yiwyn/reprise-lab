// ---------------------------------------------------------------------------
// Session-end reflection (M4 v1): deterministic extraction of explicit
// "记住 X" / "remember X" requests from the user's run text. No extra LLM call.
// ---------------------------------------------------------------------------

const ANCHORED_RE =
  /^(?:请|请你|请帮我|帮我|麻烦|麻烦你)?\s*(?:记住|记一下|记下|记得|别忘了|remember(?:\s+that)?)\s*[：:，,、\-—]?\s*([\s\S]+)$/i;

const INLINE_ZH_RE = /(?:^|[\s，,。；;！!])(?:请|请你|请帮我|帮我|麻烦|麻烦你)?(?:记住|记一下|记下|记得|别忘了)[：:，,\s]+([^\n]+)/;
const INLINE_EN_RE = /\bremember(?:\s+that)?[:\s]+([^\n]+)/i;

function cleanCandidate(raw: string): string | null {
  let text = raw.trim();
  text = text.replace(/^[：:，,、\-—\s]+/, "");
  text = text.replace(/[。.！!？?；;，,\s]+$/, "");
  text = text.replace(/[ \t]+/g, " ").trim();
  if (text.length < 2) return null;
  return Array.from(text).slice(0, 2000).join("");
}

/**
 * Extract a memory-worthy statement from an explicit request like
 * "请记住：项目代号是凤凰" / "记住我喜欢深色主题" / "Remember that my name is Ada".
 * Returns null when the text is not an explicit remember request.
 */
export function extractRememberContent(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const anchored = ANCHORED_RE.exec(trimmed);
  if (anchored) return cleanCandidate(anchored[1]);
  const zh = INLINE_ZH_RE.exec(trimmed);
  if (zh) return cleanCandidate(zh[1]);
  const en = INLINE_EN_RE.exec(trimmed);
  if (en) return cleanCandidate(en[1]);
  return null;
}
