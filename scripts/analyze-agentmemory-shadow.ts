import { readFileSync } from "node:fs"
import { buildShadowReportFromJsonl } from "../packages/store-text/src/index.ts"

const args = process.argv.slice(2)
const asJson = args.includes("--json")
const file = args.find((arg) => !arg.startsWith("--"))

if (file === undefined) {
  console.error("usage: pnpm analyze:shadow <shadow.jsonl> [--json]")
  process.exit(1)
}

const report = buildShadowReportFromJsonl(readFileSync(file, "utf8"))
if (asJson) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`
console.log(`events             ${report.events}`)
console.log(`recalls            ${report.recalls}`)
console.log(`upserts / deletes  ${report.upserts} / ${report.deletes}`)
console.log(`errors             ${report.errors}`)
console.log(`reconciles         ${report.reconciles}`)
console.log(`local / remote hit ${report.localHits} / ${report.remoteHits}`)
console.log(`overlap            ${report.overlap} (coverage ${pct(report.coverage)})`)
console.log(`remote-only        ${report.remoteOnly}`)
console.log(`local-only         ${report.localOnly}`)
console.log(
  `latency ms         p50 ${report.latencyMs.p50} / p95 ${report.latencyMs.p95} / max ${report.latencyMs.max}`,
)
for (const [project, stats] of Object.entries(report.byProject)) {
  const coverage = stats.local === 0 ? 0 : stats.overlap / stats.local
  console.log(
    `  ${project}  recalls=${stats.recalls} local=${stats.local} remote=${stats.remote} overlap=${stats.overlap} coverage=${pct(coverage)}`,
  )
}
