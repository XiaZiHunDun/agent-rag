/**
 * OpenAI-compatible /v1/embeddings proxy for MiniMax embo-01.
 *
 * agentmemory's OpenAI provider speaks `/v1/embeddings` with
 * `{ model, input }`; MiniMax speaks `{ model, texts, type }` and returns
 * `{ vectors, total_tokens }`. This process translates between the two and
 * keeps the MiniMax key server-side.
 */
import { readFileSync } from "node:fs"
import { createServer } from "node:http"

const HOST = process.env["HOST"] ?? "127.0.0.1"
const PORT = Number(process.env["PORT"] ?? 3199)
const BASE = (process.env["MINIMAX_API_BASE"] ?? "https://api.minimax.chat/v1").replace(/\/+$/, "")
const MODEL = process.env["MINIMAX_EMBED_MODEL"] ?? "embo-01"
const TYPE = process.env["MINIMAX_EMBED_TYPE"] ?? "db"
const KEY_FILE = process.env["MINIMAX_API_KEY_FILE"] ?? "/etc/dsh-wfxm/minimax.key"
const TIMEOUT_MS = Number(process.env["MINIMAX_TIMEOUT_MS"] ?? 30_000)
const MAX_BODY_BYTES = 20 * 1024 * 1024

let cachedKey = process.env["MINIMAX_API_KEY"] ?? ""

function apiKey() {
  if (cachedKey === "") cachedKey = readFileSync(KEY_FILE, "utf8").trim()
  return cachedKey
}

function send(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  })
  response.end(payload)
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error("request body too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && (request.url === "/health" || request.url === "/v1/health")) {
    send(response, 200, { ok: true, model: MODEL, type: TYPE })
    return
  }
  if (request.method !== "POST" || !request.url?.startsWith("/v1/embeddings")) {
    send(response, 404, { error: { message: "not found" } })
    return
  }

  let parsed
  try {
    parsed = JSON.parse(await readBody(request))
  } catch (error) {
    send(response, 400, { error: { message: error instanceof Error ? error.message : "invalid json" } })
    return
  }

  const input = Array.isArray(parsed?.input) ? parsed.input : [parsed?.input]
  if (input.length === 0 || input.some((item) => typeof item !== "string")) {
    send(response, 400, { error: { message: "input must be a string or string array" } })
    return
  }

  let upstream
  try {
    upstream = await fetch(`${BASE}/embeddings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: MODEL, texts: input, type: TYPE }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    send(response, 502, {
      error: { message: `minimax request failed: ${error instanceof Error ? error.message : String(error)}` },
    })
    return
  }

  const text = await upstream.text()
  if (!upstream.ok) {
    send(response, 502, {
      error: { message: `minimax HTTP ${upstream.status}`, detail: text.slice(0, 300) },
    })
    return
  }

  let data
  try {
    data = JSON.parse(text)
  } catch {
    send(response, 502, { error: { message: "minimax returned invalid json" } })
    return
  }
  if (data?.base_resp?.status_code !== undefined && data.base_resp.status_code !== 0) {
    send(response, 502, {
      error: { message: `minimax error ${data.base_resp.status_code}: ${data.base_resp.status_msg ?? ""}` },
    })
    return
  }

  const vectors = data?.vectors
  if (!Array.isArray(vectors) || vectors.length !== input.length) {
    send(response, 502, { error: { message: "minimax returned an unexpected vector count" } })
    return
  }

  const tokens = typeof data?.total_tokens === "number" ? data.total_tokens : 0
  send(response, 200, {
    object: "list",
    data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
    model: MODEL,
    usage: { prompt_tokens: tokens, total_tokens: tokens },
  })
})

server.listen(PORT, HOST, () => {
  console.log(`minimax embedding proxy listening on ${HOST}:${PORT} model=${MODEL} type=${TYPE}`)
})

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
