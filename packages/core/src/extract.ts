/**
 * A fact extracted from free-form text by deterministic rules.
 */
export interface ExtractedFact {
  subject: string
  predicate: string
  value: string
  confidence: number
}

const FIRST_PERSON = new Set(["我", "用户"])

// Matches one "S 的 P 是 V" clause per sentence, allowing optional whitespace
// and common sentence punctuation as a terminator.
const FACT_PATTERN =
  /([^\s，。！？；,.!?;的]+)\s*的\s*([^\s，。！？；,.!?;]+?)\s*是\s*([^，。！？；,.!?;]+)/g

/**
 * Extract facts from Chinese sentences using deterministic rules.
 *
 * Supported shapes:
 * - "我的属性是值" / "用户的属性是值" (subject normalized to "用户")
 * - "X的Y是Z"
 *
 * Sentences that do not match return an empty array.
 */
export function extractFacts(text: string): ExtractedFact[] {
  if (typeof text !== "string" || text.trim().length === 0) return []

  const facts: ExtractedFact[] = []
  const seen = new Set<string>()

  for (const match of text.matchAll(FACT_PATTERN)) {
    const rawSubject = match[1]?.trim()
    const predicate = match[2]?.trim()
    const value = match[3]?.trim()
    if (!rawSubject || !predicate || !value) continue

    const subject = FIRST_PERSON.has(rawSubject) ? "用户" : rawSubject
    const key = `${subject}\u0000${predicate}\u0000${value}`
    if (seen.has(key)) continue
    seen.add(key)

    facts.push({ subject, predicate, value, confidence: 0.9 })
  }

  return facts
}
