export type NormalizedKind = "date" | "number" | "boolean" | "text"

export interface NormalizedValue {
  value: string | number | boolean
  kind: NormalizedKind
}

const CHINESE_DATE = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/
const ISO_DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/
const NUMBER = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/

function formatDate(year: string, month: string, day: string): string {
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`
}

function isValidDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

/**
 * Normalize a raw scalar value into a typed { value, kind } pair.
 *
 * Supported shapes:
 * - "2026年12月21日" / "2026-12-21" -> ISO date string, kind "date"
 * - "3,000" / "3000" / "-1.5" -> number, kind "number"
 * - "是" / "否" / "true" / "false" -> boolean, kind "boolean"
 * - anything else -> original text, kind "text"
 */
export function normalizeValue(raw: string): NormalizedValue {
  if (typeof raw !== "string") {
    return { value: String(raw), kind: "text" }
  }

  const trimmed = raw.trim()

  const chineseDate = CHINESE_DATE.exec(trimmed)
  if (chineseDate) {
    const year = chineseDate[1]!
    const month = chineseDate[2]!
    const day = chineseDate[3]!
    if (isValidDate(Number(year), Number(month), Number(day))) {
      return { value: formatDate(year, month, day), kind: "date" }
    }
  }

  const isoDate = ISO_DATE.exec(trimmed)
  if (isoDate) {
    const year = isoDate[1]!
    const month = isoDate[2]!
    const day = isoDate[3]!
    if (isValidDate(Number(year), Number(month), Number(day))) {
      return { value: formatDate(year, month, day), kind: "date" }
    }
  }

  if (trimmed === "是" || trimmed.toLowerCase() === "true") {
    return { value: true, kind: "boolean" }
  }
  if (trimmed === "否" || trimmed.toLowerCase() === "false") {
    return { value: false, kind: "boolean" }
  }

  if (NUMBER.test(trimmed)) {
    const value = Number(trimmed.replace(/,/g, ""))
    if (Number.isFinite(value)) {
      return { value, kind: "number" }
    }
  }

  return { value: raw, kind: "text" }
}
