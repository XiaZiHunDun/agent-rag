/**
 * Lightweight BM25 index over text + structured titles.
 *
 * Deliberately dependency-free: v1 stores text and structured JSON, and uses
 * this index in memory (or behind the JsonTextStore). A SQLite FTS5 / Postgres
 * tsvector adapter can implement the same TextMemoryStore contract later.
 */

import type { MemoryFacts } from "@agent-rag/core"

const K1 = 1.2
const B = 0.75
const TITLE_WEIGHT = 3

const CJK_STOPWORDS = new Set([
  "的", "了", "是", "我", "你", "他", "她", "它", "们", "在", "有", "和", "与", "及", "或",
  "吗", "呢", "吧", "啊", "哦", "呀", "什", "么", "什么", "哪", "哪里", "哪个", "哪些", "哪儿",
  "怎", "怎么", "怎样", "多", "多少", "几", "可", "可以", "能", "会", "要", "就", "也", "都",
  "很", "最", "这", "那", "一", "个", "把", "被", "给", "对", "从", "到", "里", "中", "上", "下",
  "去", "来", "用", "做", "说", "看", "想", "知道", "一下", "一些", "一个", "我们", "你们", "他们",
  "平时", "现在", "目前", "一般", "通常", "如果", "时候", "应该", "需要", "是否", "有没有",
])

/**
 * Lightweight domain synonym groups for query-side expansion (M4).
 * Expanded terms receive a lower weight (0.45) so exact lexical matches always
 * outrank synonym hits, and only multi-char / Latin tokens are expanded so
 * negative-sample false positives stay flat.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["忌口", "过敏", "海鲜", "饮食", "点菜", "聚餐", "餐厅"],
  ["拿铁", "咖啡", "饮品", "牛奶", "乳糖", "燕麦奶"],
  ["风格", "篇幅", "简短", "长篇大论", "表达", "回答", "行文"],
  ["操作系统", "系统", "linux", "ubuntu", "宿主机", "发行版"],
  ["生产", "线上", "发布", "重启", "审批", "权限", "上线"],
  ["深夜", "晚上", "夜间", "睡觉", "作息", "告警", "免打扰"],
  ["依赖", "第三方", "外部", "npm", "原生", "重型"],
  ["验收", "交付", "测试", "新鲜", "纪律"],
  ["git", "分支", "main", "提交", "工作流", "仓库"],
  ["github", "海外", "托管", "网络", "代理", "连通", "超时"],
  ["重构", "演进", "拆片", "小步", "改动", "独立"],
  ["阅读", "读物", "小说", "书", "科幻"],
  ["运动", "锻炼", "有氧", "跑步", "游泳", "骑车", "膝盖", "旧伤"],
  ["宠物", "毛孩子", "猫", "布偶猫", "狗", "寄养", "掉毛"],
  ["下午茶", "奶茶", "糖", "三分糖", "无糖", "甜", "饮品"],
  ["开会", "会议", "评审会", "时长", "半小时", "一小时", "走神"],
  ["发布窗口", "发版", "排期", "周二", "深度思考", "杂事"],
]

const EXPANDED_TERM_WEIGHT = 0.45

function expandQueryTerms(normalizedQuery: string, baseTerms: readonly string[]): Map<string, number> {
  const weights = new Map<string, number>()
  const hasSpecific = baseTerms.some((term) => !isSingleCjk(term))
  for (const term of baseTerms) {
    weights.set(term, hasSpecific && isSingleCjk(term) ? 0.25 : 1)
  }
  for (const group of SYNONYM_GROUPS) {
    const matched = group.some((word) => normalizedQuery.includes(word))
    if (!matched) continue
    for (const word of group) {
      for (const token of tokenize(word)) {
        if (isSingleCjk(token) || CJK_STOPWORDS.has(token)) continue
        if (!weights.has(token)) weights.set(token, EXPANDED_TERM_WEIGHT)
      }
    }
  }
  return weights
}

function isSingleCjk(term: string): boolean {
  return term.length === 1 && /[\u3400-\u9fff]/.test(term)
}

export function tokenize(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase()
  const tokens: string[] = []
  for (const match of normalized.matchAll(/[a-z0-9_]+|[\u3400-\u9fff]+/g)) {
    const part = match[0]
    if (/^[a-z0-9_]+$/.test(part)) {
      tokens.push(part)
      continue
    }
    const chars = [...part]
    for (let index = 0; index < chars.length; index += 1) {
      tokens.push(chars[index] as string)
      const next = chars[index + 1]
      if (next) tokens.push(`${chars[index]}${next}`)
    }
  }
  return tokens
}

/**
 * Searchable text for structured facts: primitive values only, joined with
 * spaces. `null` is skipped; keys are metadata and are not indexed.
 */
export function factValuesText(facts: MemoryFacts | undefined): string {
  if (!facts) return ""
  const values: string[] = []
  for (const value of Object.values(facts)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      values.push(String(value))
    }
  }
  return values.join(" ")
}

interface IndexedDoc {
  readonly terms: Map<string, number>
  readonly length: number
  readonly normalizedText: string
}

export interface TextSearchHit {
  readonly id: string
  readonly score: number
  readonly matchedTerms: readonly string[]
}

export class TextIndex {
  private readonly docs = new Map<string, IndexedDoc>()
  private readonly postings = new Map<string, Set<string>>()
  private totalLength = 0

  get size(): number {
    return this.docs.size
  }

  add(
    id: string,
    fields: { title: string; text: string; facts?: string; tags?: readonly string[] },
  ): void {
    this.remove(id)
    const terms = new Map<string, number>()
    const addTokens = (text: string, weight: number): void => {
      for (const token of tokenize(text)) {
        terms.set(token, (terms.get(token) ?? 0) + weight)
      }
    }
    addTokens(fields.title, TITLE_WEIGHT)
    addTokens(fields.text, 1)
    addTokens(fields.facts ?? "", 1)
    for (const tag of fields.tags ?? []) addTokens(tag, 1)

    let length = 0
    for (const count of terms.values()) length += count
    const normalizedText =
      `${fields.title}\n${fields.text}\n${fields.facts ?? ""}\n${(fields.tags ?? []).join(" ")}`
        .normalize("NFKC")
        .toLowerCase()

    this.docs.set(id, { terms, length, normalizedText })
    this.totalLength += length
    for (const term of terms.keys()) {
      const bucket = this.postings.get(term) ?? new Set<string>()
      bucket.add(id)
      this.postings.set(term, bucket)
    }
  }

  remove(id: string): void {
    const existing = this.docs.get(id)
    if (!existing) return
    this.docs.delete(id)
    this.totalLength -= existing.length
    for (const term of existing.terms.keys()) {
      const bucket = this.postings.get(term)
      if (!bucket) continue
      bucket.delete(id)
      if (bucket.size === 0) this.postings.delete(term)
    }
  }

  search(queryText: string): readonly TextSearchHit[] {
    const normalizedQuery = queryText.normalize("NFKC").toLowerCase().trim()
    if (!normalizedQuery) return []
    const rawTerms = [...new Set(tokenize(queryText))]
    if (rawTerms.length === 0) return []
    const filteredTerms = rawTerms.filter((term) => !CJK_STOPWORDS.has(term))
    const baseTerms = filteredTerms.length > 0 ? filteredTerms : rawTerms
    const termWeights = expandQueryTerms(normalizedQuery, baseTerms)
    const hasSpecificTerm = [...termWeights.keys()].some((term) => !isSingleCjk(term))

    const total = this.docs.size
    if (total === 0) return []
    const avgLength = this.totalLength / total
    const scores = new Map<string, number>()
    const matched = new Map<string, Set<string>>()

    for (const [term, termWeight] of termWeights) {
      const bucket = this.postings.get(term)
      if (!bucket || bucket.size === 0) continue
      const df = bucket.size
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5))
      for (const id of bucket) {
        const doc = this.docs.get(id)
        if (!doc) continue
        const tf = doc.terms.get(term) ?? 0
        const denominator = tf + K1 * (1 - B + B * (doc.length / Math.max(avgLength, 1)))
        const score = termWeight * idf * ((tf * (K1 + 1)) / Math.max(denominator, 1e-9))
        scores.set(id, (scores.get(id) ?? 0) + score)
        const set = matched.get(id) ?? new Set<string>()
        set.add(term)
        matched.set(id, set)
      }
    }

    // Exact phrase bonus keeps "端口配置" ahead of scattered single characters.
    if (normalizedQuery.length >= 2) {
      for (const [id, doc] of this.docs) {
        if (doc.normalizedText.includes(normalizedQuery)) {
          scores.set(id, (scores.get(id) ?? 0) + 5)
        }
      }
    }

    // Drop ultra-weak tail hits caused by one low-IDF single CJK char when
    // multi-char/Latin terms exist (keeps meaningful single-char matches like
    // rare content chars while eliminating "护照/汽车" false positives).
    return [...scores.entries()]
      .filter(([id, score]) => {
        if (!hasSpecificTerm) return true
        const hitTerms = matched.get(id)
        if (!hitTerms || hitTerms.size === 0) return score >= 5
        let hasSpecific = false
        for (const t of hitTerms) {
          if (!isSingleCjk(t)) {
            hasSpecific = true
            break
          }
        }
        return hasSpecific || score >= 1.6
      })
      .map(([id, score]) => ({
        id,
        score,
        matchedTerms: [...(matched.get(id) ?? [])],
      }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  }
}
