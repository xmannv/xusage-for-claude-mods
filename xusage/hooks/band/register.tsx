import type { EngineInterface, Register } from 'claude-code'

type Source = 'proxy' | 'claude'

type QuotaWindow = {
  key: string
  label: string
  used: number
  windowMinutes: number
  resetsAt: number | null
}

type Usage = {
  source: Source
  plan: string
  windows: QuotaWindow[]
  error?: string
  retryAt?: number
}

const EMPTY: Usage = { source: 'claude', plan: '', windows: [] }
const TTL_MS = 30_000
const PLAN_TTL_MS = 300_000
const RATE_LIMIT_TTL_MS = 300_000
const MAX_RATE_LIMIT_TTL_MS = 3_600_000

let windowsHost: boolean | undefined
const onWindows = async ($: EngineInterface) =>
  (windowsHost ??= (await $.env.get('OS').catch(() => undefined)) === 'Windows_NT')

// A Windows session started from Git Bash carries an MSYS HOME (/c/Users/...), which no Windows path API resolves.
const home = async ($: EngineInterface) =>
  (await onWindows($))
    ? (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
    : (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
const claudeDir = async ($: EngineInterface) =>
  (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await home($)}/.claude`

// Windows has none of the Unix tools this module runs, so every use goes through the helpers below: cmd.exe for
// mkdir/rmdir/move, $.fs for a file the host reads whole, and PowerShell only for a file too large for $.fs.read.
const TAIL_BYTES = 262_144
const READ_LIMIT = 4 * 1024 * 1024

const system32 = async ($: EngineInterface) => `${(await $.env.get('SystemRoot')) ?? 'C:\\Windows'}\\System32`

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// -EncodedCommand takes UTF-16LE base64, which sidesteps every layer of Windows argument quoting.
function utf16Base64(text: string): string {
  const bytes: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    bytes.push(code & 255, code >> 8)
  }
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] +
      (i + 1 < bytes.length ? BASE64[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? BASE64[n & 63] : '=')
  }
  return out
}

// PowerShell also closes a single-quoted string on the typographic quotes.
const psLiteral = (value: string) => `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, quote => quote + quote)}'`

async function powershell($: EngineInterface, script: string) {
  return await $.process
    .run([
      `${await system32($)}\\WindowsPowerShell\\v1.0\\powershell.exe`,
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', utf16Base64(`$ErrorActionPreference='Stop'\n${script}`),
    ])
    .catch(() => undefined)
}

// mkdir fails on an existing directory and rmdir on a non-empty one, which is what the cache lock relies on.
async function fileOp($: EngineInterface, op: 'mkdir' | 'rmdir' | 'move', ...paths: string[]): Promise<boolean> {
  if (!(await onWindows($))) {
    const run = await $.process.run([op === 'move' ? '/bin/mv' : `/bin/${op}`, ...paths]).catch(() => undefined)
    return run?.exitCode === 0
  }
  const native = paths.map(p => p.replace(/\//g, '\\'))
  // cmd.exe expands or splits these even inside an argument; PowerShell takes the path as a literal.
  if (native.some(p => /[%!^&|<>(),;=]/.test(p))) {
    const [from, to] = native.map(psLiteral)
    const script = op === 'mkdir'
      ? `New-Item -ItemType Directory -Path ${from} | Out-Null`
      : op === 'rmdir'
        ? `[IO.Directory]::Delete(${from})`
        : `Move-Item -LiteralPath ${from} -Destination ${to} -Force`
    return (await powershell($, script))?.exitCode === 0
  }
  const run = await $.process
    .run([`${await system32($)}\\cmd.exe`, '/d', '/c', ...(op === 'move' ? ['move', '/y'] : [op]), ...native])
    .catch(() => undefined)
  return run?.exitCode === 0
}

// A session transcript runs to tens of MB and is read every few seconds, so a PowerShell read is kept until the
// file changes. Finished agents are never read again, so only the most recently used reads are kept.
const LARGE_READS = 32
const largeReads = new Map<string, { size: number; mtimeMs: number; value: string | undefined }>()

async function windowsRead(
  $: EngineInterface,
  path: string,
  cut: (text: string) => string,
  script: string,
): Promise<string | undefined> {
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat === undefined) return undefined
  if (stat.size <= READ_LIMIT) {
    const text = await $.fs.read(path).catch(() => undefined)
    if (text !== undefined) return cut(text)
  }
  const key = `${path}\n${script}`
  const held = largeReads.get(key)
  // Re-inserted on every hit, so the Map's first key is the least recently used.
  largeReads.delete(key)
  if (held !== undefined && held.size === stat.size && held.mtimeMs === stat.mtimeMs) {
    largeReads.set(key, held)
    return held.value
  }
  // Shared for writing too: Claude Code may hold the transcript open while it appends.
  const run = await powershell($, [
    `$s=[IO.File]::Open(${psLiteral(path)},'Open','Read','ReadWrite, Delete')`,
    '$o=[Console]::OpenStandardOutput()',
    '$e=New-Object Text.UTF8Encoding($false)',
    'function emit($v){$b=$e.GetBytes($v+[char]10);$o.Write($b,0,$b.Length)}',
    script,
    '$o.Flush();$s.Close()',
  ].join('\n'))
  const value = run?.exitCode === 0 ? run.stdout : undefined
  largeReads.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, value })
  if (largeReads.size > LARGE_READS) largeReads.delete(largeReads.keys().next().value!)
  return value
}

/** The last 256 KB of a file, or undefined when it cannot be read. */
async function tailText($: EngineInterface, path: string): Promise<string | undefined> {
  if (!(await onWindows($))) {
    const out = await $.process.run(['/usr/bin/tail', '-c', String(TAIL_BYTES), path]).catch(() => undefined)
    return out?.exitCode === 0 ? out.stdout : undefined
  }
  return await windowsRead($, path, text => text.slice(-TAIL_BYTES), [
    `$n=[Math]::Min($s.Length,${TAIL_BYTES});[void]$s.Seek(-$n,'End')`,
    '$b=New-Object byte[] $n;$r=0',
    'while($r -lt $n){$k=$s.Read($b,$r,$n-$r);if($k -le 0){break};$r+=$k}',
    '$o.Write($b,0,$r)',
  ].join('\n'))
}

/** The bytes after `offset`, or undefined when the file cannot be read. */
async function readFrom($: EngineInterface, path: string, offset: number): Promise<string | undefined> {
  if (!(await onWindows($))) {
    const out = await $.process.run(['/usr/bin/tail', '-c', `+${offset + 1}`, path]).catch(() => undefined)
    return out?.exitCode === 0 ? out.stdout : undefined
  }
  const run = await powershell($, [
    `$s=[IO.File]::Open(${psLiteral(path)},'Open','Read','ReadWrite, Delete')`,
    `$n=$s.Length-${offset}`,
    'if($n -gt 0){',
    `  [void]$s.Seek(${offset},'Begin')`,
    '  $b=New-Object byte[] $n;$r=0',
    '  while($r -lt $n){$k=$s.Read($b,$r,$n-$r);if($k -le 0){break};$r+=$k}',
    '  $o=[Console]::OpenStandardOutput();$o.Write($b,0,$r);$o.Flush()',
    '}',
    '$s.Close()',
  ].join('\n'))
  return run?.exitCode === 0 ? run.stdout : undefined
}

async function headLine($: EngineInterface, path: string): Promise<string | undefined> {
  if (!(await onWindows($))) {
    const out = await $.process.run(['/usr/bin/head', '-n', '1', path]).catch(() => undefined)
    return out?.exitCode === 0 ? out.stdout : undefined
  }
  return await windowsRead($, path, text => text.split('\n', 1)[0], [
    '$t=New-Object IO.StreamReader($s,[Text.Encoding]::UTF8)',
    '$l=$t.ReadLine();if($l -ne $null){emit $l}',
  ].join('\n'))
}

/**
 * grep: the lines matching `pattern` (an ERE), or with `only` each match on its own line; '' for no match,
 * undefined when the file cannot be read.
 */
async function grepFile($: EngineInterface, path: string, pattern: string, only = false): Promise<string | undefined> {
  if (!(await onWindows($))) {
    const out = await $.process.run(['/usr/bin/grep', only ? '-Eo' : '-E', pattern, path]).catch(() => undefined)
    return out === undefined || out.exitCode > 1 ? undefined : out.stdout
  }
  const cut = (text: string) => {
    const re = new RegExp(pattern, only ? 'g' : '')
    const lines = text.split('\n')
    const hits = only ? lines.flatMap(line => [...line.matchAll(re)].map(m => m[0])) : lines.filter(line => re.test(line))
    return hits.map(line => `${line}\n`).join('')
  }
  return await windowsRead($, path, cut, [
    '$t=New-Object IO.StreamReader($s,[Text.Encoding]::UTF8)',
    `$re=[regex]${psLiteral(pattern)}`,
    only
      ? 'while(($l=$t.ReadLine()) -ne $null){foreach($m in $re.Matches($l)){emit $m.Value}}'
      : 'while(($l=$t.ReadLine()) -ne $null){if($re.IsMatch($l)){emit $l}}',
  ].join('\n'))
}

// Absent flag = shown, same convention as ponytail's band.
async function hidden($: EngineInterface): Promise<boolean> {
  try {
    return (await $.fs.read(`${await claudeDir($)}/.usage-band`)).trim() === 'off'
  } catch {
    return false
  }
}

async function baseUrl($: EngineInterface): Promise<string> {
  let fromEnv: string | undefined
  try {
    fromEnv = (await $.env.get('ANTHROPIC_BASE_URL')) || undefined
  } catch {
    fromEnv = undefined
  }
  if (fromEnv) return fromEnv
  try {
    const settings = JSON.parse(await $.fs.read(`${await claudeDir($)}/settings.json`))
    return typeof settings?.env?.ANTHROPIC_BASE_URL === 'string' ? settings.env.ANTHROPIC_BASE_URL : ''
  } catch {
    return ''
  }
}

const isLocalProxy = (url: string) =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/.test(url)

const isAnthropic = (url: string) => /^https?:\/\/([^/]*\.)?anthropic\.com(\/|$)/.test(url)

async function pickSource($: EngineInterface): Promise<Source> {
  let forced: string | undefined
  try {
    forced = (await $.env.get('USAGE_BAND_SOURCE'))?.toLowerCase()
  } catch {
    forced = undefined
  }
  if (forced === 'proxy' || forced === 'claude') return forced
  const url = await baseUrl($)
  if (url !== '' && !isAnthropic(url)) return 'proxy'
  return 'claude'
}

const label = (minutes: number): string => {
  if (minutes >= 10080) return '7d'
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}d`
  if (minutes >= 60) return `${Math.round(minutes / 60)}h`
  return `${minutes}m`
}

const secondsToMs = (value: unknown): number | null => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n * 1000 : null
}

// EasyCLIProxyAPI records the upstream Codex quota headers with every response.
async function proxyUsage($: EngineInterface): Promise<Usage> {
  let override: string | undefined
  try {
    override = (await $.env.get('USAGE_BAND_DB')) || undefined
  } catch {
    override = undefined
  }
  const windows = await onWindows($)
  const appData = windows ? await $.env.get('APPDATA') : undefined
  const candidates = [
    override,
    windows
      ? appData && `${appData}/com.cpa.gui/usage-records/usage.db`
      : `${await home($)}/Library/Application Support/com.cpa.gui/usage-records/usage.db`,
    `${await home($)}/.cli-proxy-api/usage.db`,
  ].filter((p): p is string => typeof p === 'string' && p !== '')
  // Windows ships no sqlite3, so it has to be on PATH there.
  const sqlite = windows ? 'sqlite3' : '/usr/bin/sqlite3'

  const sql = [
    'select',
    `json_extract(raw_message,'$.response_headers."X-Codex-Plan-Type"[0]') as plan,`,
    `json_extract(raw_message,'$.response_headers."X-Codex-Primary-Used-Percent"[0]') as p_used,`,
    `json_extract(raw_message,'$.response_headers."X-Codex-Primary-Window-Minutes"[0]') as p_win,`,
    `json_extract(raw_message,'$.response_headers."X-Codex-Primary-Reset-At"[0]') as p_reset,`,
    `json_extract(raw_message,'$.response_headers."X-Codex-Secondary-Used-Percent"[0]') as s_used,`,
    `json_extract(raw_message,'$.response_headers."X-Codex-Secondary-Window-Minutes"[0]') as s_win,`,
    `json_extract(raw_message,'$.response_headers."X-Codex-Secondary-Reset-At"[0]') as s_reset,`,
    'received_at from usage_inbox',
    `where json_extract(raw_message,'$.response_headers."X-Codex-Primary-Used-Percent"') is not null`,
    'order by id desc limit 1;',
  ].join(' ')

  let lastError = 'proxy database not found'
  for (const db of candidates) {
    const run = await $.process
      .run([sqlite, '-json', '-cmd', '.timeout 2000', db, sql])
      .catch(() => undefined)
    if (run === undefined) {
      lastError = 'sqlite3 unavailable'
      continue
    }
    if (run.exitCode !== 0) {
      const detail = String((run as any).stderr ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
      lastError = `sqlite3 exit ${run.exitCode}${detail ? `: ${detail}` : ''}`
      continue
    }
    if (run.stdout.trim() === '') {
      lastError = 'no quota recorded yet'
      continue
    }
    let row: Record<string, unknown>
    try {
      row = JSON.parse(run.stdout)[0]
    } catch {
      lastError = 'proxy database unreadable'
      continue
    }
    if (!row) {
      lastError = 'no quota recorded yet'
      continue
    }

    const windows: QuotaWindow[] = []
    for (const [prefix, key] of [['p', 'primary'], ['s', 'secondary']] as const) {
      const minutes = Number(row[`${prefix}_win`]) || 0
      const used = Number(row[`${prefix}_used`])
      const resetsAt = secondsToMs(row[`${prefix}_reset`])
      if (minutes <= 0 || !Number.isFinite(used) || resetsAt === null) continue
      windows.push({ key, label: label(minutes), used, windowMinutes: minutes, resetsAt })
    }
    if (windows.length === 0) {
      lastError = 'no quota recorded yet'
      continue
    }

    return {
      source: 'proxy',
      plan: typeof row.plan === 'string' ? row.plan : '',
      windows,
    }
  }
  return { ...EMPTY, source: 'proxy', error: lastError }
}

function planLabel(plan: unknown, tier: unknown): string {
  const base = typeof plan === 'string' ? plan : ''
  if (typeof tier !== 'string') return base
  const match = tier.match(/^default_claude_([^_]+)_(\d+(?:_\d+)?)x$/)
  if (match === null) return base
  // The host still issues the old 20x tier id for the plan now sold as Ultra; the 5x tier is plain Max.
  if (match[1] === 'max') {
    if (match[2] === '20') return 'ultra'
    if (match[2] === '5') return 'max'
  }
  return `${match[1]}${match[2].replace('_', '.')}`
}

async function claudeToken($: EngineInterface): Promise<{ token: string; plan: string } | undefined> {
  // Claude Code keeps the Windows credentials in the file alone.
  const raw = (await onWindows($))
    ? undefined
    : await $.process
      .run(['/usr/bin/security', 'find-generic-password', '-s', 'Claude Code-credentials', '-w'])
      .catch(() => undefined)
  if (raw !== undefined && raw.exitCode === 0 && raw.stdout.trim() !== '') {
    try {
      const creds = JSON.parse(raw.stdout)
      const token = creds?.claudeAiOauth?.accessToken
      if (typeof token === 'string' && token !== '') {
        return {
          token,
          plan: planLabel(creds.claudeAiOauth.subscriptionType, creds.claudeAiOauth.rateLimitTier),
        }
      }
    } catch {
      // fall through to the credentials file
    }
  }
  try {
    const creds = JSON.parse(await $.fs.read(`${await claudeDir($)}/.credentials.json`))
    const token = creds?.claudeAiOauth?.accessToken
    if (typeof token === 'string' && token !== '') {
      return {
        token,
        plan: planLabel(creds.claudeAiOauth.subscriptionType, creds.claudeAiOauth.rateLimitTier),
      }
    }
  } catch {
    // no credentials available
  }
  return undefined
}

let planCache: { at: number; value: string } | undefined

async function currentPlan($: EngineInterface, fallback: string): Promise<string> {
  const now = await $.clock.now()
  if (planCache !== undefined && now - planCache.at < PLAN_TTL_MS) return planCache.value || fallback
  const auth = await claudeToken($)
  const value = auth?.plan || fallback
  planCache = { at: now, value }
  return value
}

const NATIVE_WINDOWS: [string, string][] = [
  ['five_hour', '5h'],
  ['seven_day', '7d'],
  ['seven_day_opus', '7d opus'],
  ['seven_day_sonnet', '7d sonnet'],
]

function retryDelay(value: string | null, now: number): number {
  const seconds = value === null ? Number.NaN : Number(value)
  const date = value === null ? Number.NaN : Date.parse(value)
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? date - now : 0
  return Math.min(delay > 0 ? delay : RATE_LIMIT_TTL_MS, MAX_RATE_LIMIT_TTL_MS)
}

async function claudeUsage($: EngineInterface): Promise<Usage> {
  const auth = await claudeToken($)
  if (auth === undefined) return { ...EMPTY, source: 'claude', error: 'no Claude credentials' }

  const response = await $.http
    .fetch('https://api.anthropic.com/api/oauth/usage', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
      },
    })
    .catch(() => undefined)
  if (response === undefined || !response.ok) {
    const now = await $.clock.now()
    const retryAt = response?.status === 429
      ? now + retryDelay(response.headers['retry-after'] ?? null, now)
      : undefined
    return { ...EMPTY, source: 'claude', plan: auth.plan, error: 'usage request failed', retryAt }
  }

  let payload: Record<string, any>
  try {
    payload = JSON.parse(response.text)
  } catch {
    return { ...EMPTY, source: 'claude', plan: auth.plan, error: 'usage response unreadable' }
  }

  const windows: QuotaWindow[] = []
  for (const [key, windowLabel] of NATIVE_WINDOWS) {
    const bucket = payload?.[key]
    if (bucket == null || typeof bucket !== 'object') continue
    const used = Number(bucket.utilization)
    const resetsAt = typeof bucket.resets_at === 'string' ? Date.parse(bucket.resets_at) : Number.NaN
    if (!Number.isFinite(used)) continue
    windows.push({
      key,
      label: windowLabel,
      used,
      windowMinutes: key === 'five_hour' ? 300 : 10080,
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
    })
  }

  return { source: 'claude', plan: auth.plan, windows }
}

type Cache = { at: number; source: Source; value: Usage }

let cache: Cache | undefined
let pending: Promise<Usage> | undefined

function fresh(entry: Cache | undefined, source: Source, now: number): entry is Cache {
  if (entry === undefined || entry.source !== source) return false
  const expiresAt = entry.value.retryAt ?? entry.at +
    (entry.value.error !== undefined && entry.value.windows.length === 0 ? 5_000 : TTL_MS)
  return now < expiresAt
}

async function readCache($: EngineInterface, path: string): Promise<Cache | undefined> {
  try {
    const value = JSON.parse(await $.fs.read(path))
    return typeof value?.at === 'number' && typeof value?.value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

async function writeCache($: EngineInterface, path: string, entry: Cache): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  await $.fs.write(temporary, JSON.stringify(entry))
  if (!(await fileOp($, 'move', temporary, path))) throw new Error('usage cache write failed')
}

async function acquireLock($: EngineInterface, path: string, now: number): Promise<boolean> {
  const modified = (await $.fs.stat(path).catch(() => undefined))?.mtimeMs
  if (modified !== undefined && now - modified > 30_000) await fileOp($, 'rmdir', path)
  return await fileOp($, 'mkdir', path)
}

async function usage($: EngineInterface): Promise<Usage> {
  const now = await $.clock.now()
  if (cache !== undefined && fresh(cache, cache.source, now)) return cache.value
  if (pending !== undefined) return pending
  pending = (async () => {
    const source = await pickSource($)
    if (fresh(cache, source, now)) return cache.value
    const path = `${await claudeDir($)}/xusage-cache.json`
    const lock = `${path}.lock`
    let shared = await readCache($, path)
    if (fresh(shared, source, now)) {
      cache = shared
      return shared.value
    }

    if (!await acquireLock($, lock, now)) {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 50))
        shared = await readCache($, path)
        const waitedNow = await $.clock.now()
        if (fresh(shared, source, waitedNow)) {
          cache = shared
          return shared.value
        }
      }
      return shared?.value ?? cache?.value ?? { ...EMPTY, source, error: 'usage unavailable' }
    }

    try {
      shared = await readCache($, path)
      const fetchedAt = await $.clock.now()
      if (fresh(shared, source, fetchedAt)) {
        cache = shared
        return shared.value
      }
      const value = await (source === 'proxy' ? proxyUsage($) : claudeUsage($))
      const previous = shared?.source === source ? shared.value : cache?.value
      const cachedValue = value.retryAt !== undefined && previous?.source === value.source && previous.windows.length > 0
        ? { ...previous, error: value.error, retryAt: value.retryAt }
        : value
      cache = { at: fetchedAt, source, value: cachedValue }
      await writeCache($, path, cache)
      return cachedValue
    } finally {
      await fileOp($, 'rmdir', lock)
    }
  })()
  try {
    return await pending
  } finally {
    pending = undefined
  }
}

type AgentEntry = { id: string; name?: string; description?: string; type: string; status: string }

const AGENTS_PANE = 'usage-band-agents'
const isActive = (a: AgentEntry) => a.status === 'running' || a.status === 'waiting'

// $.agent.list() returns every subagent and teammate of this session with its status.
let agents: { at: number; list: AgentEntry[] } | undefined

async function agentList($: EngineInterface): Promise<AgentEntry[]> {
  const now = await $.clock.now()
  if (agents !== undefined && now - agents.at < 3_000) return agents.list
  // A failed listing says nothing about the agents; an empty one would blank them for a whole window.
  const list = await $.agent.list().catch(() => undefined)
  if (list === undefined) return agents?.list ?? []
  const value = Array.isArray(list) ? list : []
  agents = { at: now, list: value }
  return value
}

// agent.list() keeps a finished background agent at status "waiting" for the rest of the session. Its meta
// file is rewritten with "finished": true when the loop ends, and only a resumed agent writes the transcript
// after it, so a newer transcript means the agent is active again.
async function agentFinished($: EngineInterface, transcript: string): Promise<boolean> {
  const meta = transcript.replace(/\.jsonl$/, '.meta.json')
  let finished = false
  try {
    finished = JSON.parse(await $.fs.read(meta))?.finished === true
  } catch {
    return false
  }
  if (!finished) return false
  const [metaStat, transcriptStat] = await Promise.all([
    $.fs.stat(meta).catch(() => undefined),
    $.fs.stat(transcript).catch(() => undefined),
  ])
  if (metaStat === undefined || transcriptStat === undefined) return false
  // The flag lands just before the transcript's final flush, milliseconds apart on the real files.
  return metaStat.mtimeMs >= transcriptStat.mtimeMs - 2_000
}

async function liveAgents($: EngineInterface): Promise<AgentEntry[]> {
  const dir = await sessionDir($).catch(() => '')
  const active = (await agentList($).catch(() => [])).filter(isActive)
  if (dir === '') return active
  const live: AgentEntry[] = []
  for (const a of active) {
    if (!(await agentFinished($, `${dir}/subagents/agent-${a.id}.jsonl`))) live.push(a)
  }
  return live
}

const agentName = (a: AgentEntry) => a.name ?? a.description ?? a.id

type WorkflowRun = {
  id: string
  /** The task id the conversation calls the run by; absent until its launch result is found. */
  task?: string
  title: string
  startedAt: number
  at: number
  // The journal records only the spawn event; the agent's own transcript carries its start and last write.
  agents: {
    label: string
    phase: string
    model: string
    effort: string
    tokens: number | undefined
    startedAt: number
    at: number
    tool: string | undefined
  }[]
  done: number
  failed: number
}

// The script's later steps are not in the journal until they start, so a run has no known total.
const progress = (w: WorkflowRun) =>
  [`${w.agents.length} running`, w.done > 0 ? `${w.done} done` : '', w.failed > 0 ? `${w.failed} failed` : '']
    .filter(Boolean)
    .join(' · ')

// Workflow runs are invisible to $.agent.list (it keeps local_agent and teammates only), so read the engine's
// per-session run state: a wf dir exists while running and its final JSON appears when the run ends.
// A run killed with its process (crash, quit, restart) never gets that JSON, so a day bounds how long a run
// without one can stay listed.
// shortcut: private on-disk layout; if it changes, workflows silently disappear from the pane.
// shortcut: a silent run stays listed for that day even if its engine died; a single tool call can be silent for
// hours, so silence cannot tell a live run from a dead one.
const WF_KEEP_MS = 24 * 60 * 60_000
// The run row waits a day, but a key whose latest attempt has written nothing for this long is not running. A
// cancelled attempt is caught earlier by its transcript's end marker; this bounds the ones that died mid-turn.
const WF_QUIET_MS = 30 * 60_000
let workflows: { at: number; list: WorkflowRun[] } | undefined
let sessionDirCache: { session: string; dir: string } | undefined

// /resume inside a session launched with another id keeps that launch id as the live session id while the
// transcript, its subagents and its workflows stay under the resumed conversation's id. The live file is the
// recent one whose records name the runtime id; the folder lookup above cannot see that. A custom-title stub
// can sit at the runtime id's path without being the transcript, so only a record marker counts.
async function resumedDir(
  $: EngineInterface,
  projects: string,
  folder: string,
  session: string,
): Promise<string | undefined> {
  const now = await $.clock.now()
  const marker = `"session_id":"${session}"`
  const files: { path: string; mtimeMs: number }[] = []
  const seen = new Set<string>()
  for (const root of [folder, ...(await $.fs.list(projects).catch(() => [])).map(p => `${projects}/${p.name}`)]) {
    if (seen.has(root)) continue
    seen.add(root)
    for (const entry of await $.fs.list(root).catch(() => [])) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.jsonl')) continue
      if (now - entry.mtimeMs > BG_KEEP_MS) continue
      files.push({ path: `${root}/${entry.name}`, mtimeMs: entry.mtimeMs })
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const file of files) {
    const tail = await tailText($, file.path).catch(() => undefined)
    if (tail !== undefined && tail.includes(marker)) return file.path.slice(0, -'.jsonl'.length)
  }
  return undefined
}

// A title stub holds no records; treating it as the session transcript hides everything under the real one.
async function transcriptRecords($: EngineInterface, base: string): Promise<boolean> {
  const path = `${base}.jsonl`
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat === undefined) return false
  if (stat.size > READ_LIMIT) return true
  const text = await $.fs.read(path).catch(() => '')
  return text === '' || /"type":"(user|assistant)"/.test(text)
}

async function sessionDir($: EngineInterface): Promise<string> {
  const session = await $.session.id()
  if (sessionDirCache?.session === session) return sessionDirCache.dir
  const projects = `${await claudeDir($)}/projects`
  // root, not cwd: a shell cd moves cwd but never the session's project folder.
  const start = await $.session.root().catch(() => $.session.cwd())
  const folder = `${projects}/${start.replace(/[^a-zA-Z0-9]/g, '-')}`
  const encoded = `${folder}/${session}`
  let dir: string | undefined = encoded
  if (!(await transcriptRecords($, encoded))) {
    dir = undefined
    for (const p of await $.fs.list(projects).catch(() => [])) {
      const candidate = `${projects}/${p.name}/${session}`
      if (await transcriptRecords($, candidate)) {
        dir = candidate
        break
      }
    }
  }
  dir ??= await resumedDir($, projects, folder, session).catch(() => undefined)
  // A folder not there yet is looked up again next time instead of being held for the whole session.
  if (dir === undefined) return encoded
  sessionDirCache = { session, dir }
  return dir
}

// The engine writes one small file per live process under sessions/; the newest one naming this session carries
// the process start and the conversation name the resume list shows. A run whose newest write predates that
// process was hosted by an earlier one that is gone, so the final JSON it would end with can never arrive.
async function engineSession($: EngineInterface): Promise<{ at: number; name: string }> {
  const session = await $.session.id()
  const dir = `${await claudeDir($)}/sessions`
  let at = 0
  let name = ''
  // Not cached: this process may find only a crashed predecessor's file on its first render, and the newer start
  // that arrives next render must win over it; a rename also lands here.
  for (const entry of await $.fs.list(dir).catch(() => [])) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    try {
      const data = JSON.parse(await $.fs.read(`${dir}/${entry.name}`))
      if (data?.sessionId !== session) continue
      const started = Number(data?.startedAt)
      if (!Number.isFinite(started) || started < at) continue
      at = started
      name = typeof data?.name === 'string' ? data.name : ''
    } catch {
      // A file caught mid-write is read again next time.
    }
  }
  return { at, name }
}

// Same title Claude shows: the workflow's own description, not the prompt of whichever agent runs first.
// Only the script exists while a run is active; the run's final JSON is written when it ends.
// shortcut: the script is scanned as text, not evaluated.
function metaString(source: string, field: string): string {
  const start = source.search(/export\s+const\s+meta\s*=\s*\{/)
  if (start < 0) return ''
  const head = source.slice(start, start + 4000)
  const match = new RegExp(`(?:^|[\\s,{])${field}\\s*:\\s*`).exec(head)
  if (match === null) return ''
  let i = match.index + match[0].length
  const quote = head[i]
  if (quote !== "'" && quote !== '"' && quote !== '`') return ''
  let value = ''
  for (i += 1; i < head.length; i += 1) {
    const char = head[i]
    if (char === '\\') {
      value += head[i + 1] ?? ''
      i += 1
    } else if (char === quote) {
      return value.trim()
    } else {
      value += char
    }
  }
  return ''
}

// The script is written once at launch, so its mtime doubles as the run's start time.
async function workflowInfo(
  $: EngineInterface,
  dir: string,
  name: string,
  workflow = '',
): Promise<{ title: string; startedAt: number }> {
  const scripts = await $.fs.list(`${dir}/workflows/scripts`).catch(() => [])
  // An inline script is saved per run under a run-id suffix; a saved workflow keeps one file per definition.
  const own = scripts.find(f => f.kind === 'file' && f.name.endsWith(`-${name}.js`))
  const script = own ?? (workflow === '' ? undefined : scripts.find(f => f.kind === 'file' && f.name === `${workflow}.js`))
  if (script === undefined) return { title: workflow !== '' ? workflow : name, startedAt: 0 }
  const path = `${dir}/workflows/scripts/${script.name}`
  const source = await $.fs.read(path).catch(() => '')
  return {
    title: metaString(source, 'description') || metaString(source, 'name') || (workflow !== '' ? workflow : name),
    // A shared definition's mtime is its own, not this run's start; 0 falls back to the run dir's oldest file.
    startedAt: own === undefined ? 0 : await mtime($, path),
  }
}

// The meta file is rewritten when an agent finishes, so the spawn time comes from the transcript's first line.
async function agentStart($: EngineInterface, path: string): Promise<number> {
  const line = await headLine($, path)
  if (line === undefined) return 0
  const match = line.match(/"timestamp":"([^"]+)"/)
  const ms = match === null ? Number.NaN : Date.parse(match[1])
  return Number.isNaN(ms) ? 0 : ms
}

// The conversation names a run by the task id its launch result carries; the run id only names the directory. That
// result is the one place the pair sits together, so a run launched before the pane looked needs a transcript scan.
// The same scan collects the host's task notifications: a run the host ends without a final JSON (session quit,
// kill) is named there, and that notification is the only trace it leaves.
// A miss is retried only after a pause: the result is written just after the run dir and may not be there yet.
const TASK_SCAN_MS = 30_000
const ENDED_SCAN_MS = 60_000
type RunNames = { task: string; workflow: string }
type TaskScan = { at: number; map: Map<string, RunNames>; ended: Set<string> }
let taskIds: TaskScan | undefined
const TASK_PAIR = '"taskId":"[^"]*","taskType":"local_workflow"[^}]*"runId":"[^"]*"'
const TASK_ENDED = '<task-id>[^<]*</task-id>'

async function taskIdMap($: EngineInterface, dir: string, names: readonly string[]): Promise<TaskScan> {
  const now = await $.clock.now()
  if (taskIds !== undefined) {
    const known = names.every(name => taskIds!.map.has(name))
    // A complete map still asks again for ended tasks, at a slower pace.
    if (now - taskIds.at < (known ? ENDED_SCAN_MS : TASK_SCAN_MS)) return taskIds
  }
  const map = taskIds?.map ?? new Map<string, RunNames>()
  const ended = taskIds?.ended ?? new Set<string>()
  const found = await grepFile($, `${dir}.jsonl`, `${TASK_PAIR}|${TASK_ENDED}`, true).catch(() => undefined)
  for (const line of (found ?? '').split('\n')) {
    if (line.startsWith('<task-id>')) {
      ended.add(line.slice('<task-id>'.length, -'</task-id>'.length))
      continue
    }
    const pair = /^"taskId":"([^"]+)".*"runId":"([^"]+)"$/.exec(line)
    if (pair === null) continue
    const workflow = /"workflowName":"([^"]*)"/.exec(line)?.[1] ?? ''
    map.set(pair[2], { task: pair[1], workflow })
  }
  taskIds = { at: now, map, ended }
  return taskIds
}

// The run dirs holding a .jsonl written within WF_KEEP_MS; undefined when the scan itself failed, since an
// unreadable listing is not an empty one and must not blank the pane.
async function recentRuns($: EngineInterface, dir: string, now: number): Promise<Set<string> | undefined> {
  const root = `${dir}/subagents/workflows`
  if (await onWindows($)) {
    // No find: one listing per run dir, which carries each file's mtime without a stat.
    const runs = await $.fs.list(root).catch(() => undefined)
    if (runs === undefined) return undefined
    const names = new Set<string>()
    for (const run of runs) {
      if (run.kind !== 'dir') continue
      const files = await $.fs.list(`${root}/${run.name}`).catch(() => undefined)
      if (files === undefined) return undefined
      if (files.some(f => f.kind === 'file' && f.name.endsWith('.jsonl') && now - f.mtimeMs <= WF_KEEP_MS)) {
        names.add(run.name)
      }
    }
    return names
  }
  // One find instead of a stat per run dir: a session accumulates hundreds of finished runs.
  const recent = await $.process
    .run(['/usr/bin/find', root, '-mindepth', '2', '-maxdepth', '2', '-name', '*.jsonl', '-mmin', `-${WF_KEEP_MS / 60_000}`])
    .catch(() => undefined)
  if (recent === undefined || recent.exitCode !== 0) return undefined
  return new Set(
    recent.stdout.split('\n').flatMap(path => {
      const parts = path.split('/')
      return parts.length < 2 ? [] : [parts[parts.length - 2]]
    }),
  )
}

async function runningWorkflows($: EngineInterface): Promise<WorkflowRun[]> {
  const now = await $.clock.now()
  if (workflows !== undefined && now - workflows.at < 3_000) return workflows.list
  const prev = workflows?.list ?? []
  const prevById = new Map(prev.map(w => [w.id, w]))
  // A failed read says nothing about a run, so the last good row stays; only a positive signal drops it.
  const list: WorkflowRun[] = []
  const keep = (name: string) => {
    const old = prevById.get(name)
    if (old !== undefined) list.push(old)
  }
  const dir = await sessionDir($).catch(() => '')
  if (dir === '') {
    workflows = { at: now, list: prev }
    return prev
  }
  const names = await recentRuns($, dir, now)
  if (names === undefined) {
    workflows = { at: now, list: prev }
    return prev
  }
  const engine = await engineSession($).catch(() => ({ at: 0, name: '' }))
  // The host lists a run until its final JSON appears, so only the still-open ones are worth naming against the
  // transcript; a session accumulates hundreds of finished run dirs.
  const open: string[] = []
  for (const name of names) {
    const journalAt = await mtime($, `${dir}/subagents/workflows/${name}/journal.jsonl`)
    if (journalAt === 0) {
      keep(name)
      continue
    }
    // A resumed run keeps its id and appends to the old journal while the previous run's final JSON stays put,
    // so the run is over only once that JSON is at least as new as the journal.
    if ((await mtime($, `${dir}/workflows/${name}.json`)) >= journalAt) continue
    open.push(name)
  }
  // One transcript scan names every open run and tells a saved workflow's script apart from a per-run inline one.
  const tasks = open.length === 0 ? undefined : await taskIdMap($, dir, open).catch(() => undefined)
  for (const name of open) {
    // A run the host announced as ended has no final JSON to show it; the notification is its only marker.
    const launch = tasks?.map.get(name)
    if (launch !== undefined && tasks!.ended.has(launch.task)) continue
    const root = `${dir}/subagents/workflows/${name}`
    const journal = `${root}/journal.jsonl`
    let at = 0
    // Fallback only: agent metas are rewritten when an agent finishes, so their mtimes are not spawn times.
    let earliest = now
    for (const f of await $.fs.list(root).catch(() => [])) {
      if (f.kind !== 'file') continue
      const time = await mtime($, `${root}/${f.name}`)
      if (time === 0) continue
      earliest = Math.min(earliest, time)
      if (f.name.endsWith('.jsonl')) at = Math.max(at, time)
    }
    if (at === 0) {
      keep(name)
      continue
    }
    if (engine.at > 0 && at < engine.at) continue
    if (now - at > WF_KEEP_MS) continue
    // Result lines carry the agent's whole output, so only their keys are read; started/failed lines are small and
    // read in journal order, since a failed attempt may be retried under the same key.
    const events = await grepFile($, journal, '"type":"(started|failed)"').catch(() => undefined)
    const results = await grepFile($, journal, '"type":"result","key":"[^"]*"', true).catch(() => undefined)
    if (events === undefined || results === undefined) {
      keep(name)
      continue
    }
    const done = new Set(
      (results ?? '').split('\n').flatMap(line => {
        const at = line.indexOf('"key":"')
        return at < 0 ? [] : [line.slice(at + 7, -1)]
      }),
    )
    // A retried key is logged as started more than once; keep one row, for its latest attempt, until its result arrives.
    const pending = new Map<string, { label: string; phase: string; agentId: string }>()
    const failed = new Set<string>()
    for (const line of events.split('\n')) {
      if (line === '') continue
      try {
        const row = JSON.parse(line)
        const key = String(row.key)
        if (done.has(key)) continue
        if (row.type === 'failed') {
          if (pending.get(key)?.agentId !== String(row.agentId ?? '')) continue
          pending.delete(key)
          failed.add(key)
          continue
        }
        failed.delete(key)
        pending.set(key, { label: String(row.label ?? name), phase: String(row.phase ?? ''), agentId: String(row.agentId ?? '') })
      } catch {
        // the engine may be halfway through writing the last line
      }
    }
    const agents: WorkflowRun['agents'] = []
    for (const { agentId, ...a } of pending.values()) {
      const path = agentId === '' ? undefined : `${root}/agent-${agentId}.jsonl`
      const at = path === undefined ? 0 : await mtime($, path)
      if (at > 0 && now - at > WF_QUIET_MS) continue
      const usage = path === undefined ? undefined : await agentUsage($, path)
      if (usage?.stopped === true) continue
      agents.push({
        ...a,
        model: usage?.model ?? '',
        effort: usage?.effort ?? '',
        tokens: usage?.tokens,
        startedAt: path === undefined ? 0 : await agentStart($, path),
        at,
        tool: path === undefined ? undefined : await agentTool($, path),
      })
    }
    const info = await workflowInfo($, dir, name, launch?.workflow ?? '')
    list.push({
      id: name,
      task: launch?.task,
      title: info.title,
      startedAt: info.startedAt > 0 ? info.startedAt : earliest,
      at,
      agents,
      done: done.size,
      failed: failed.size,
    })
  }
  workflows = { at: now, list }
  return list
}

type Activity = { at: number; agents: Record<string, number>; workflows: Record<string, number> }

// The engine reports no timestamps for agents or runs, so file mtimes stand in for them: agent transcripts are
// appended per turn, workflow journals per launch/result. The session transcript gets rewritten for bookkeeping
// (cost-state lines carry no timestamp), so it is read from its last timestamped line instead of its mtime.
// shortcut: a long silent tool call still reads as idle.
let activity: { at: number; value: Activity } | undefined

const mtime = async ($: EngineInterface, path: string) =>
  (await $.fs.stat(path).catch(() => undefined))?.mtimeMs ?? 0

async function transcriptTime($: EngineInterface, path: string): Promise<number> {
  // A window of the tail, not the whole (tens of MB) transcript.
  const out = await tailText($, path)
  if (out === undefined) return 0
  const stamps = [...out.matchAll(/"timestamp":"([^"]+)"/g)]
  const last = stamps[stamps.length - 1]
  const ms = last === undefined ? Number.NaN : Date.parse(last[1])
  return Number.isNaN(ms) ? 0 : ms
}

// The model, effort and token count are recorded per assistant message. Claude's agent view shows the latest
// request's input side, i.e. the context the agent carries now, not the summed spend. Read the tail backwards.
// shortcut: a tail window smaller than the last tool result yields no model, effort or tokens.
async function agentUsage(
  $: EngineInterface,
  path: string,
): Promise<{ model: string; tokens: number | undefined; effort: string; stopped: boolean }> {
  const out = await tailText($, path)
  if (out === undefined) return { model: '', tokens: undefined, effort: '', stopped: false }
  const lines = out.split('\n')
  let model: string | undefined
  let tokens: number | undefined
  let effort: string | undefined
  for (let i = lines.length - 1; i >= 0 && (model === undefined || tokens === undefined || effort === undefined); i -= 1) {
    if (!lines[i].includes('"model"')) continue
    try {
      const record = JSON.parse(lines[i])
      const message = record.message
      if (model === undefined && typeof message?.model === 'string' && message.model !== '<synthetic>') {
        model = message.model
      }
      const usage = message?.usage
      if (tokens === undefined && usage !== undefined) {
        tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0)
      }
      if (effort === undefined && record?.type === 'assistant') {
        const value = record.perTurnEffort ?? record.effort
        if (typeof value === 'string' && value !== '') effort = value
      }
    } catch {
      // the window may start mid-line
    }
  }
  return { model: model ?? '', tokens, effort: effort ?? '', stopped: tailStopped(lines) }
}

// A cancelled attempt stops writing on the model's last answer or its Stop hook, and its key never gets a result
// line; a live one waits on a model request or a running tool. Only the transcript tells the two apart.
function tailStopped(lines: string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue
    let record: any
    try {
      record = JSON.parse(lines[i])
    } catch {
      // the last line may still be mid-write
      continue
    }
    if (record?.type === 'assistant') {
      const content = record.message?.content
      return !(Array.isArray(content) && content.some((part: any) => part?.type === 'tool_use'))
    }
    return record?.attachment?.hookEvent === 'SubagentStop'
  }
  return false
}

// The tool an agent started last, finished or not: most tools are shorter than the pane's refresh, so an
// in-flight-only line would flash for long calls and never appear for quick ones. The activity line below
// already says how old it is.
const AGENT_TOOLS = 32
const agentTools = new Map<string, { size: number; mtimeMs: number; tool: string | undefined }>()

// Same shape as the host's activity line: a verb plus its target ("Reading acquisition.py"), while a tool that
// already carries its own description keeps it bare.
const TOOL_ACTION: Record<string, string> = {
  Read: 'Reading',
  Write: 'Writing',
  Edit: 'Editing',
  NotebookEdit: 'Editing notebook',
  Glob: 'Finding',
  Grep: 'Searching for',
  WebFetch: 'Fetching',
  WebSearch: 'Searching for',
}

function toolLabel(name: string, input: unknown): string {
  const fields = (input ?? {}) as Record<string, unknown>
  const description = typeof fields.description === 'string' ? fields.description.trim() : ''
  if (description !== '') return description
  const command = typeof fields.command === 'string' ? fields.command.trim().split('\n')[0] : ''
  if (command !== '') return command.slice(0, 60)
  const path = typeof fields.file_path === 'string'
    ? fields.file_path
    : typeof fields.notebook_path === 'string' ? fields.notebook_path : ''
  const file = path === '' ? '' : path.split(/[\\/]/).pop() ?? path
  const action = TOOL_ACTION[name]
  if (action !== undefined) {
    const target = file !== ''
      ? file
      : typeof fields.pattern === 'string' ? fields.pattern
        : typeof fields.url === 'string' ? fields.url
          : typeof fields.query === 'string' ? fields.query : ''
    if (target !== '') return `${action} ${target}`
  }
  if (file !== '') return file
  return name
}

async function agentTool($: EngineInterface, path: string): Promise<string | undefined> {
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat === undefined) return undefined
  const held = agentTools.get(path)
  if (held !== undefined && held.size === stat.size && held.mtimeMs === stat.mtimeMs) {
    agentTools.delete(path)
    agentTools.set(path, held)
    return held.tool
  }
  const out = await tailText($, path)
  if (out === undefined) return undefined
  let tool: string | undefined
  for (const line of out.split('\n')) {
    if (!line.includes('"tool_use"')) continue
    let record: any
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const content = record?.message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part?.type === 'tool_use') tool = toolLabel(part.name, part.input)
    }
  }
  agentTools.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, tool })
  if (agentTools.size > AGENT_TOOLS) agentTools.delete(agentTools.keys().next().value!)
  return tool
}

async function lastActivity($: EngineInterface, runs: WorkflowRun[]): Promise<Activity> {
  const now = await $.clock.now()
  if (activity !== undefined && now - activity.at < 3_000) return activity.value
  const dir = await sessionDir($)
  const value: Activity = { at: await transcriptTime($, `${dir}.jsonl`), agents: {}, workflows: {} }
  for (const a of (await agentList($).catch(() => [])).filter(isActive)) {
    const at = await mtime($, `${dir}/subagents/agent-${a.id}.jsonl`)
    value.agents[a.id] = at
    value.at = Math.max(value.at, at)
  }
  for (const run of runs) {
    value.workflows[run.id] = run.at
    value.at = Math.max(value.at, run.at)
  }
  activity = { at: now, value }
  return value
}

// An MCP task has no output file, so its path stays empty and only a notification or TaskStop can end it.
type BgStatus = 'starting' | 'running' | 'unknown' | 'stale'
type BgTask = { id: string; label: string; path: string; startedAt: number; at: number; status: BgStatus }
type BgOpen = Omit<BgTask, 'status'>
type BgFile = { seeded: boolean; offset: number; carry: string }
type BgState = {
  session: string
  open: Map<string, BgOpen>
  closed: Set<string>
  tools: Map<string, { label: string; command: string; at: number }>
  main: BgFile
  files: Map<string, BgFile>
  backfilledAt: number
  scanning: boolean
}

// Background tasks have no plugin API; the launch result in a transcript is the only record. A task is open until
// its <task-notification> or a TaskStop, and only a held output file proves it still runs: mtime stops while a
// silent task is alive, and the file survives after a task dies.
// shortcut: private transcript format; a changed shape hides tasks instead of showing wrong ones.
const BG_SCAN_MS = 30_000
const BG_RECENT_MS = 120_000
const BG_GRACE_MS = 10_000
const BG_KEEP_MS = 24 * 60 * 60_000
// A launch is read only while its transcript is recent, and the pane renders no scans while it is closed. A pass
// this often re-reads what landed since the last one, so a launch written in between still shows after a reopen.
const BG_RESCAN_MS = 120_000
// A launch from a previous supervisor cannot still be running after a restart; without a terminal record it
// would only resurface as a stale row the user cannot act on.
const BOOT_MS = Date.now()
const BG_PROBE_MAX = 64
// A whole-transcript grep answers oldest-first and the host caps its stdout, so a launch near the end of a huge
// transcript never arrives. Reading that many host-sized windows back from the end stays under the cap.
const BG_BACKFILL_WINDOWS = 16
const BG_ANCHOR =
  '"run_in_background":true|Command running in background with ID:|was moved to the background|manually backgrounded|<task-id>|"name":"TaskStop"'
const BG_LAUNCH =
  /Command running in background with ID: ([A-Za-z0-9]+)\. Output is being written to: ([\s\S]+?)\. You will be notified/
// Ctrl+B sets a foreground command aside without interrupting it, and the result has no completion sentence.
const BG_MANUAL =
  /Command was manually backgrounded by user with ID: ([A-Za-z0-9]+)\. Output is being written to: ([^\n]+?)\.(?:\s|$)/
// A foreground command the host gives up on is backgrounded after a timeout; the tool_use carries no
// run_in_background flag and can be many minutes older than this result.
const BG_TIMEOUT =
  /Command did not complete within its [^.]* timeout and was moved to the background \(ID: ([A-Za-z0-9]+)\)\./
// A message that arrives mid-command sets the foreground command aside without interrupting it; the output
// sentence and path that follow are the standard ones.
const BG_MOVED =
  /Command was moved to the background \(ID: ([A-Za-z0-9]+)\)[^.]*\./
// An MCP tool that outlives its foreground wait becomes a task with no output file of its own.
const BG_MCP =
  /MCP tool "([^"]+)" is still running after \d+s\. It was moved to the background as task ([A-Za-z0-9]+) and keeps running/

let bgCache: { at: number; list: BgTask[] } | undefined
let bgState: BgState | undefined
let lsof: string | null | undefined

const bgNewFile = (): BgFile => ({ seeded: false, offset: 0, carry: '' })
const bgNewState = (session: string): BgState => ({
  session,
  open: new Map(),
  closed: new Set(),
  tools: new Map(),
  main: bgNewFile(),
  files: new Map(),
  backfilledAt: 0,
  scanning: false,
})

function bgClose(state: BgState, id: string) {
  state.open.delete(id)
  state.closed.add(id)
}

function bgParse(text: string, state: BgState) {
  for (const line of text.split('\n')) {
    if (
      !line.includes('run_in_background') &&
      !line.includes('Command running in background with ID:') &&
      !line.includes('was moved to the background') &&
      !line.includes('manually backgrounded') &&
      !line.includes('<task-id>') &&
      !line.includes('TaskStop') &&
      !line.includes('"name":"Bash"') &&
      !line.includes('"name":"mcp__')
    ) continue
    let record: any
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (record?.type === 'assistant') {
      const content = record.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue
        const name = typeof block.name === 'string' ? block.name : ''
        if (name === 'Bash' || name.startsWith('mcp__')) {
          const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN
          state.tools.set(block.id, {
            // Only startedAt pairs a background MCP task with its call; the launch text already names the tool.
            label: name.startsWith('mcp__')
              ? name.slice('mcp__'.length).replace('__', '/')
              : typeof block.input?.description === 'string' ? block.input.description : '',
            command: typeof block.input?.command === 'string' ? block.input.command : '',
            at: Number.isNaN(at) ? 0 : at,
          })
        } else if (name === 'TaskStop' && typeof block.input?.task_id === 'string') {
          bgClose(state, block.input.task_id)
        }
      }
      continue
    }
    if (record?.type === 'user') {
      const content = record.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type !== 'tool_result') continue
        const body = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('')
            : ''
        const hit = BG_LAUNCH.exec(
          body
            .replace(BG_MOVED, 'Command running in background with ID: $1.')
            .replace(BG_TIMEOUT, 'Command running in background with ID: $1.'),
        )
        const mcp = BG_MCP.exec(body)
        const manual = BG_MANUAL.exec(body)
        const tool = typeof block.tool_use_id === 'string' ? state.tools.get(block.tool_use_id) : undefined
        if (typeof block.tool_use_id === 'string') state.tools.delete(block.tool_use_id)
        if (hit === null && mcp === null && manual === null) continue
        const id = hit?.[1] ?? mcp?.[2] ?? manual![1]
        if (state.closed.has(id) || state.open.has(id)) continue
        const started = tool !== undefined && tool.at > 0
          ? tool.at
          : typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN
        state.open.set(id, {
          id,
          label: mcp?.[1].trim() || tool?.label.trim() || tool?.command.split('\n')[0].trim() || id,
          path: hit?.[2] ?? manual?.[2] ?? '',
          startedAt: Number.isNaN(started) ? 0 : started,
          at: 0,
        })
      }
      continue
    }
    if (record?.type === 'queue-operation') {
      const body = typeof record.content === 'string' ? record.content : ''
      for (const hit of body.matchAll(/<task-id>([^<]+)<\/task-id>/g)) bgClose(state, hit[1])
    }
  }
}

async function bgRefreshFile($: EngineInterface, path: string, file: BgFile, state: BgState): Promise<void> {
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat === undefined) return
  if (file.seeded && stat.size < file.offset) {
    file.seeded = false
    file.offset = 0
    file.carry = ''
  }
  if (!file.seeded) {
    const before = await $.fs.stat(path).catch(() => undefined)
    if (before === undefined) return
    // The tail carries the newest launches and the matching tool_use for an auto-backgrounded one, so it is
    // parsed before anything else; re-parsing a line is idempotent.
    const tail = await readFrom($, path, Math.max(0, before.size - TAIL_BYTES)).catch(() => undefined)
    if (tail !== undefined) bgParse(tail, state)
    file.seeded = true
    file.offset = before.size
    file.carry = ''
    // Launches past the tail merge in off the render path.
    void bgScanBack($, path, before.size)
      .catch(() => undefined)
      .finally(() => {
        if (bgState === state) bgCache = undefined
      })
    return
  }
  if (stat.size === file.offset) return
  const chunk = await readFrom($, path, file.offset).catch(() => undefined)
  if (chunk === undefined) return
  const text = file.carry + chunk
  const cut = text.lastIndexOf('\n')
  if (cut < 0) {
    // A single line past the cap: keep reading inside it on the next refresh instead of holding the offset.
    file.offset += new TextEncoder().encode(chunk).length
    file.carry = text
    return
  }
  file.carry = text.slice(cut + 1)
  bgParse(text.slice(0, cut), state)
  // Advance by the bytes actually parsed, not stat.size: a capped stdout leaves the rest for the next refresh.
  file.offset += new TextEncoder().encode(chunk.slice(0, cut - (text.length - chunk.length) + 1)).length
  if (file.offset > stat.size) file.offset = stat.size
}

// The scan starts at most 16 host-sized windows before EOF and reads forward, so a tool_use still pairs with its
// result; the windows cover the last ~64 MB of the transcript.
async function bgScanBack($: EngineInterface, path: string, size: number): Promise<void> {
  const state = bgState
  if (state === undefined) return
  let offset = Math.max(0, size - BG_BACKFILL_WINDOWS * READ_LIMIT)
  let carry = ''
  for (let i = 0; offset < size && i < BG_BACKFILL_WINDOWS; i += 1) {
    const window = await readFrom($, path, offset).catch(() => undefined)
    if (window === undefined || window === '') return
    offset += new TextEncoder().encode(window).length
    const text = carry + window
    const cut = text.lastIndexOf('\n')
    if (cut < 0) {
      carry = text
      continue
    }
    carry = text.slice(cut + 1)
    bgParse(text.slice(0, cut), state)
  }
}

// Launches by subagents live only in their own transcripts; the completion notification still lands in the main one.
async function bgSubagentFiles($: EngineInterface, dir: string, now: number, windowMs: number): Promise<string[]> {
  const root = `${dir}/subagents`
  if (await onWindows($)) {
    const found: string[] = []
    const walk = async (path: string, depth: number) => {
      for (const entry of await $.fs.list(path).catch(() => [])) {
        if (entry.kind === 'file') {
          if (entry.name.endsWith('.jsonl') && now - entry.mtimeMs <= windowMs) found.push(`${path}/${entry.name}`)
        } else if (entry.kind === 'dir' && depth > 0) {
          await walk(`${path}/${entry.name}`, depth - 1)
        }
      }
    }
    await walk(root, 2)
    return found
  }
  const run = await $.process
    .run(['/usr/bin/find', root, '-name', '*.jsonl', '-mmin', `-${Math.max(1, Math.ceil(windowMs / 60_000))}`])
    .catch(() => undefined)
  return run?.exitCode === 0 ? run.stdout.split('\n').filter(Boolean) : []
}

// A session can hold hundreds of subagent transcripts; one grep -l marks the few that carry any anchor, so the
// backfill reads their content only. Windows has no grep, so every file goes through the regular refresh.
async function bgPrefilter($: EngineInterface, files: readonly string[]): Promise<Set<string>> {
  if (await onWindows($)) return new Set(files)
  const hits = new Set<string>()
  for (let i = 0; i < files.length; i += 200) {
    const run = await $.process
      .run(['/usr/bin/grep', '-l', '-E', BG_ANCHOR, ...files.slice(i, i + 200)])
      .catch(() => undefined)
    if (run === undefined || run.exitCode > 1) continue
    for (const line of run.stdout.split('\n')) if (line !== '') hits.add(line)
  }
  return hits
}

// A pass over the transcripts the recent window does not reach. It runs off the render path and only seeds files
// it has not seen yet, so a repeated pass is cheap.
async function bgBackfill(
  $: EngineInterface,
  state: BgState,
  dir: string,
  now: number,
  windowMs: number,
): Promise<void> {
  const files = await bgSubagentFiles($, dir, now, windowMs)
  const hits = await bgPrefilter($, files)
  for (const path of files) {
    if (!hits.has(path)) continue
    let file = state.files.get(path)
    if (file === undefined) {
      file = bgNewFile()
      state.files.set(path, file)
    }
    await bgRefreshFile($, path, file, state)
  }
}

async function lsofPath($: EngineInterface): Promise<string | undefined> {
  if (lsof !== undefined) return lsof ?? undefined
  for (const path of ['/usr/sbin/lsof', '/usr/bin/lsof']) {
    if ((await $.fs.stat(path).catch(() => undefined)) !== undefined) {
      lsof = path
      return path
    }
  }
  lsof = null
  return undefined
}

async function bgProbe($: EngineInterface, tasks: BgOpen[]): Promise<Map<string, 'alive' | 'dead' | 'unknown'>> {
  const result = new Map<string, 'alive' | 'dead' | 'unknown'>()
  const batch = tasks.slice(0, BG_PROBE_MAX)
  for (const task of tasks.slice(BG_PROBE_MAX)) result.set(task.id, 'unknown')
  if (batch.length === 0) return result
  if (await onWindows($)) {
    const paths = batch.map(task => task.path.replace(/\//g, '\\'))
    const script = [
      `$paths=@(${paths.map(psLiteral).join(',')})`,
      '$o=[Console]::OpenStandardOutput()',
      '$e=New-Object Text.UTF8Encoding($false)',
      'for($i=0;$i -lt $paths.Length;$i++){',
      "  $r='dead'",
      "  try{$s=[IO.File]::Open($paths[$i],'Open','Read','None');$s.Close()}",
      "  catch [IO.FileNotFoundException]{$r='dead'}",
      "  catch [IO.IOException]{$r='alive'}",
      "  catch {$r='unknown'}",
      '  $b=$e.GetBytes("$i|$r`n");$o.Write($b,0,$b.Length)',
      '}',
      '$o.Flush()',
    ].join('\n')
    const run = await powershell($, script)
    if (run === undefined || run.exitCode !== 0) {
      for (const task of batch) result.set(task.id, 'unknown')
      return result
    }
    for (const line of run.stdout.split('\n')) {
      const [index, status] = line.trim().split('|')
      const task = batch[Number(index)]
      if (task !== undefined && (status === 'alive' || status === 'dead' || status === 'unknown')) {
        result.set(task.id, status)
      }
    }
    for (const task of batch) if (!result.has(task.id)) result.set(task.id, 'unknown')
    return result
  }
  const command = await lsofPath($)
  if (command === undefined) {
    for (const task of batch) result.set(task.id, 'unknown')
    return result
  }
  const run = await $.process.run([command, '-F', 'pn', '--', ...batch.map(task => task.path)]).catch(() => undefined)
  if (run === undefined || run.exitCode > 1) {
    for (const task of batch) result.set(task.id, 'unknown')
    return result
  }
  const held = new Set(
    run.stdout
      .split('\n')
      .filter(line => line.startsWith('n'))
      .map(line => line.slice(1).replace(/ \(deleted\)$/, '')),
  )
  for (const task of batch) result.set(task.id, held.has(task.path) ? 'alive' : 'dead')
  return result
}

const BG_RANK: Record<BgStatus, number> = { running: 0, starting: 1, unknown: 2, stale: 3 }

async function bgBuild($: EngineInterface, state: BgState, now: number): Promise<BgTask[]> {
  const open = [...state.open.values()]
  const probe: BgOpen[] = []
  const verdict = new Map<string, 'alive' | 'dead' | 'unknown'>()
  for (const task of open) {
    if (task.path === '') {
      // An MCP task leaves no file to probe; the host's notification or a TaskStop is its only end, so an open
      // one is reported running the way the host's own task view does.
      task.at = 0
      verdict.set(task.id, 'alive')
      continue
    }
    const stat = await $.fs.stat(task.path).catch(() => undefined)
    if (stat === undefined) {
      task.at = 0
      verdict.set(task.id, 'dead')
    } else {
      task.at = stat.mtimeMs
      probe.push(task)
    }
  }
  for (const [id, status] of await bgProbe($, probe)) verdict.set(id, status)
  const list: BgTask[] = []
  for (const task of open) {
    const probed = verdict.get(task.id) ?? 'unknown'
    const status: BgStatus = probed === 'alive'
      ? 'running'
      : now - task.startedAt < BG_GRACE_MS
        ? 'starting'
        : probed === 'dead'
          ? 'stale'
          : 'unknown'
    if (status === 'stale' || status === 'unknown') {
      if (task.path !== '' && task.startedAt < BOOT_MS) continue
      if (now - Math.max(task.at, task.startedAt) > BG_KEEP_MS) continue
    }
    // A task with no notification can linger after a session that died; the keep window is its only bound.
    if (task.path === '' && now - task.startedAt > BG_KEEP_MS) continue
    list.push({ ...task, status })
  }
  list.sort((a, b) => BG_RANK[a.status] - BG_RANK[b.status] || b.startedAt - a.startedAt)
  return list
}

async function bgTasks($: EngineInterface): Promise<BgTask[]> {
  const now = await $.clock.now()
  if (bgCache !== undefined && now - bgCache.at < BG_SCAN_MS) return bgCache.list
  const session = await $.session.id().catch(() => '')
  if (bgState === undefined || bgState.session !== session) bgState = bgNewState(session)
  const dir = await sessionDir($).catch(() => '')
  if (dir === '') return bgCache?.list ?? []
  await bgRefreshFile($, `${dir}.jsonl`, bgState.main, bgState)
  for (const path of await bgSubagentFiles($, dir, now, BG_RECENT_MS)) {
    let file = bgState.files.get(path)
    if (file === undefined) {
      file = bgNewFile()
      bgState.files.set(path, file)
    }
    await bgRefreshFile($, path, file, bgState)
  }
  if (!bgState.scanning && (bgState.backfilledAt === 0 || now - bgState.backfilledAt >= BG_RESCAN_MS)) {
    // Everything since the last pass, plus one cadence of slack for writes racing its find.
    const windowMs = bgState.backfilledAt === 0
      ? BG_KEEP_MS
      : Math.min(BG_KEEP_MS, now - bgState.backfilledAt + BG_RESCAN_MS)
    const state = bgState
    bgState.backfilledAt = now
    bgState.scanning = true
    void bgBackfill($, state, dir, now, windowMs)
      .catch(() => undefined)
      .finally(() => {
        state.scanning = false
        if (bgState === state) bgCache = undefined
      })
  }
  const list = await bgBuild($, bgState, now)
  bgCache = { at: now, list }
  return list
}

const bgText = (status: BgStatus) => status === 'unknown' ? 'unverified' : status
const bgSpan = (task: BgTask, now: number) =>
  [
    task.id,
    task.startedAt > 0 ? `started: ${ago(now - task.startedAt)}` : '',
    task.at > 0 ? `activity: ${activityText(now - task.at)}` : '',
  ]
    .filter(Boolean)
    .join(' · ')

// The state word is the one run of text worth color: green is live, yellow needs a look, red failed.
const statusTone = (status: string): string | undefined => {
  if (status === 'running') return 'success'
  if (status === 'waiting' || status === 'stale' || status === 'unknown') return 'warning'
  if (status === 'failed' || status === 'dead') return 'error'
  return undefined
}

function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 5) return 'now'
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return `${Math.floor(hours / 24)}d`
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h${rest}m`
}

const activityText = (ms: number) => {
  const value = ago(ms)
  return value === 'now' ? value : `${value} ago`
}

const tone = (used: number) => (used >= 90 ? 'error' : used >= 70 ? 'warning' : undefined)

function resetIn(resetsAt: number, now: number): string {
  const ms = resetsAt - now
  if (ms <= 0) return 'now'
  const minutes = Math.ceil(ms / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

function resetAt(resetsAt: number, now: number): string {
  const d = new Date(resetsAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  // The relative count beside it already says how far; within a day the clock alone names the moment, past that the date.
  return resetsAt - now < 24 * 60 * 60_000
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`
}

function tokenCount(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  return value < 1000 ? String(value) : `${Number((value / 1000).toFixed(1))}k`
}

const MIN_COMPACT = 100_000
const MAX_COMPACT = 1_000_000

const envFlag = (value: string | undefined): boolean =>
  value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim())

function compactSize(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
  if (typeof value !== 'string') return undefined
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*([km])?$/i)
  if (match === null) return undefined
  const unit = match[2]?.toLowerCase()
  const size = Number(match[1]) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1000 : 1)
  return Number.isFinite(size) && size > 0 ? Math.round(size) : undefined
}

// Window only, not the firing threshold: the summary buffer and CLAUDE_AUTOCOMPACT_PCT_OVERRIDE lower that further.
async function compactInfo($: EngineInterface, window: number | undefined): Promise<{ text: string; at?: number }> {
  if (typeof window !== 'number') return { text: '' }
  const settings = await compactSettings($)
  if (settings?.autoCompactEnabled === false) return { text: '' }
  let value: number | undefined
  try {
    const disabled = await $.env.get('DISABLE_AUTO_COMPACT')
    const noCompact = await $.env.get('DISABLE_COMPACT')
    if (envFlag(disabled) || envFlag(noCompact) ||
      envFlag(settings?.env?.DISABLE_AUTO_COMPACT) || envFlag(settings?.env?.DISABLE_COMPACT)) return { text: '' }
    value = compactSize(await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW')) ??
      compactSize(settings?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW)
  } catch {
    value = compactSize(settings?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW)
  }
  if (value === undefined) {
    let model: string | undefined
    try {
      const current = await $.session.model()
      model = typeof current === 'string' ? current : undefined
    } catch {
      model = undefined
    }
    const perModel = model === undefined ? undefined : settings?.modelSettings?.[model]?.autoCompactWindow
    value = compactSize(perModel) ?? compactSize(settings?.autoCompactWindow)
  }
  if (value === undefined) return { text: '' }
  const effective = Math.min(Math.max(value, MIN_COMPACT), MAX_COMPACT, window)
  return { text: ` (cp ${tokenCount(effective)})`, at: effective }
}

// settings.read can be refused by the runtime, so the files remain the source of truth.
async function compactSettings($: EngineInterface): Promise<any> {
  const layer = async (path: string) => {
    try {
      const value = JSON.parse(await $.fs.read(path))
      return value !== null && typeof value === 'object' ? value : undefined
    } catch {
      return undefined
    }
  }
  const dir = await claudeDir($)
  const layers = [await layer(`${dir}/settings.json`), await layer(`${dir}/settings.local.json`)]
  try {
    const merged = await $.settings.read()
    if (merged !== null && typeof merged === 'object') layers.push(merged)
  } catch {
    // fall back to the files above
  }
  return Object.assign({}, ...layers.filter(Boolean))
}

// The plugin API exposes no ultracode state, so the session transcript is the source of truth: /effort
// commands and their output. Ultracode is session-only, so a transition older than the running process
// belongs to a previous session and must not light the chip.
type UltraScan = { path: string; size: number; mtimeMs: number; at: number; on: boolean | undefined }
let ultraScan: UltraScan | undefined
let ultraOverride: { session: string; until: number; on: boolean } | undefined
const ULTRA_SCAN_MS = 3_000
const ULTRA_OVERRIDE_MS = 5_000
const EFFORT_LEVELS = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'off'])

async function transcriptUltra($: EngineInterface, dir: string): Promise<boolean | undefined> {
  const path = `${dir}.jsonl`
  const now = await $.clock.now().catch(() => Date.now())
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat === undefined) return undefined
  const held = ultraScan?.path === path ? ultraScan : undefined
  if (held !== undefined) {
    if (held.size === stat.size && held.mtimeMs === stat.mtimeMs) return held.on
    // A turn rewrites the transcript constantly; this window is enough to spot an /effort the person typed.
    if (now - held.at < ULTRA_SCAN_MS) return held.on
  }
  const text = await tailText($, path)
  if (text === undefined) return held?.on
  const start = (await engineSession($).catch(() => undefined))?.at ?? 0
  let on = held?.on
  for (const line of text.split('\n')) {
    if (!line.includes('/effort') && !line.includes('Ultracode')) continue
    let record: any
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const stamp = typeof record?.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN
    if (start > 0 && Number.isFinite(stamp) && stamp < start) continue
    const content = record?.message?.content
    if (typeof content !== 'string') continue
    if (content.includes('<command-name>/effort</command-name>')) {
      const hit = /<command-args>([\s\S]*?)<\/command-args>/.exec(content)
      const args = hit === null ? '' : hit[1].trim().toLowerCase()
      const [name, option, ...extra] = args.split(/\s+/)
      if (args === '' || extra.length > 0) continue
      if (name === 'ultracode') {
        if (option === undefined || option === 'on') on = true
        else if (option === 'off') on = false
      } else if (option === undefined && EFFORT_LEVELS.has(name)) {
        // Setting a level also turns ultracode off; the output says so when it was on.
        on = false
      }
      continue
    }
    if (content.includes('<local-command-stdout>')) {
      if (/ultracode on/i.test(content)) on = true
      else if (/ultracode off/i.test(content)) on = false
    }
  }
  ultraScan = { path, size: stat.size, mtimeMs: stat.mtimeMs, at: now, on }
  return on
}

async function ultraMode($: EngineInterface): Promise<boolean> {
  const now = await $.clock.now().catch(() => Date.now())
  const session = await $.session.id().catch(() => '')
  if (ultraOverride !== undefined && ultraOverride.session === session && now < ultraOverride.until) {
    return ultraOverride.on
  }
  const settings = await compactSettings($)
  const dir = await sessionDir($).catch(() => '')
  const seen = dir === '' ? undefined : await transcriptUltra($, dir).catch(() => undefined)
  return seen ?? settings?.ultracode === true
}

async function setUltra($: EngineInterface, active: boolean): Promise<void> {
  const session = await $.session.id().catch(() => '')
  const now = await $.clock.now().catch(() => Date.now())
  ultraOverride = { session, until: now + ULTRA_OVERRIDE_MS, on: active }
}

// Remote Control writes a bridge-session record into the transcript when it starts, again as it syncs, and once
// more with an empty id when it stops, so the latest record in the tail carries the live state.
// shortcut: private transcript format, and the records carry no timestamp, so an on-record left by a crashed
// process reads as on until the resumed one writes the state it really starts with.
type RcScan = { path: string; size: number; mtimeMs: number; at: number; on: boolean | undefined }
let rcScan: RcScan | undefined
const RC_SCAN_MS = 3_000

async function transcriptRc($: EngineInterface, dir: string): Promise<boolean | undefined> {
  const path = `${dir}.jsonl`
  const now = await $.clock.now().catch(() => Date.now())
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat === undefined) return undefined
  const held = rcScan?.path === path ? rcScan : undefined
  if (held !== undefined) {
    if (held.size === stat.size && held.mtimeMs === stat.mtimeMs) return held.on
    // A turn rewrites the transcript constantly; this window is enough to spot an /rc the person ran.
    if (now - held.at < RC_SCAN_MS) return held.on
  }
  const text = await tailText($, path)
  if (text === undefined) return held?.on
  let on = held?.on
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"bridge-session"')) continue
    try {
      const id = JSON.parse(line)?.bridgeSessionId
      if (typeof id === 'string') on = id !== ''
    } catch {
      // the window may start mid-line
    }
  }
  rcScan = { path, size: stat.size, mtimeMs: stat.mtimeMs, at: now, on }
  return on
}

async function rcMode($: EngineInterface): Promise<boolean> {
  const dir = await sessionDir($).catch(() => '')
  if (dir === '') return false
  return (await transcriptRc($, dir).catch(() => undefined)) ?? false
}

export const register: Register = on => {
  let ticker: ReturnType<typeof setInterval> | undefined
  let beat: ReturnType<typeof setInterval> | undefined
  let paneTicker: ReturnType<typeof setInterval> | undefined
  let live = false
  let beats = 0

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await hidden($))) return next(e)
    if (ticker === undefined) {
      ticker = setInterval(() => {
        Promise.resolve($.ui.invalidate('ui.render')).catch(() => undefined)
      }, 60_000)
    }
    // A live view of running work needs a finer tick than the once-a-minute usage refresh; when idle, 15s is
    // enough to notice a background agent starting.
    if (beat === undefined) {
      beat = setInterval(() => {
        beats += 1
        if (live || beats % 3 === 0) Promise.resolve($.ui.invalidate('ui.render')).catch(() => undefined)
      }, 5_000)
    }
    const below = await next(e).catch(() => undefined)
    const { Box, Text, Button } = $.ui.resolve(e)
    const stack = (mine: NonNullable<typeof below>) =>
      below ? <Box flexDirection="column">{mine}{below}</Box> : mine

    // One unreadable value must not take the whole band down with it.
    const now = await $.clock.now().catch(() => Date.now())
    let u: Usage
    try {
      u = await usage($)
    } catch {
      u = { ...EMPTY, source: 'claude', error: 'usage unavailable' }
    }
    // bodyColumns counts terminal cells; a graphical surface draws its buttons wider than their cells, so only a
    // terminal is measured in cells.
    const width = e.surface === 'terminal' ? e.props.bodyColumns : undefined
    const showWhen = width === undefined || width >= 100
    const narrow = width !== undefined && width < 72
    const context = await $.session.usage().then(result => result.context).catch(() => undefined)
    const contextLabel = typeof context?.tokens === 'number' && typeof context.window === 'number'
      ? `${tokenCount(context.tokens)}/${tokenCount(context.window)}`
      : ''
    const compact = contextLabel === '' ? { text: '' } : await compactInfo($, context.window)
    const contextText = `${contextLabel}${compact.text}`
    const ultraOn = await ultraMode($).catch(() => undefined)
    const toggleUltra = async () => {
      const active = await ultraMode($).catch(() => undefined)
      if (active === undefined) return
      const level = active ? 'ultracode off' : 'ultracode on'
      const ran = await $.command.run({ command: 'effort', args: level }).catch(() => undefined)
      if (ran === undefined) {
        $.ui.status('ultracode: /effort failed')
        return
      }
      await setUltra($, !active).catch(() => undefined)
      await $.ui.invalidate('ui.render').catch(() => undefined)
    }
    // /rc is a dialog command, so the click hands it to the host the way typing it would; the transcript's
    // bridge-session record reports what the dialog came to.
    const rcOn = await rcMode($).catch(() => undefined)
    const toggleRc = async () => {
      const ran = await $.command.run({ command: 'rc' }).catch(() => undefined)
      if (ran === undefined) {
        $.ui.status('rc: /rc failed')
        return
      }
      await $.ui.invalidate('ui.render').catch(() => undefined)
    }
    // The auto-compact window is the real pressure point, unlike the 70/90 quota thresholds.
    const contextHot = typeof context?.tokens === 'number' && compact.at !== undefined && context.tokens >= compact.at
    const agentRows = await liveAgents($).catch(() => [])
    const active = agentRows.length
    const wf = await runningWorkflows($).catch(() => [])
    const wfAgents = wf.reduce((n, w) => n + w.agents.length, 0)
    const totalAgents = active + wfAgents
    const bg = await bgTasks($).catch(() => [])
    const bgLive = bg.filter(t => t.status !== 'stale').length
    const bgStale = bg.length - bgLive
    const act = await lastActivity($, wf).catch(() => undefined)
    const latest = Math.max(act?.at ?? 0, ...bg.map(t => t.at))
    const conversation = (await engineSession($).catch(() => undefined))?.name ?? ''
    const activity = latest > 0 ? activityText(now - latest) : ''
    const trailing = [conversation, activity].filter(Boolean).join(' · ')
    // The middle tier keeps a single row, so its right side sheds the conversation name first.
    const trailText = width !== undefined && width >= 72 && width < 100 ? activity : trailing
    live = active > 0 || wf.length > 0 || bgLive > 0
    const badge = [
      wf.length > 0 ? `${wf.length} wf` : '',
      totalAgents > 0 ? `${totalAgents} agent${totalAgents === 1 ? '' : 's'}` : '',
      bgLive > 0 ? `${bgLive} bg` : '',
    ]
      .filter(Boolean)
      .join(' · ')

    const openAgents = async () => {
      const result = await $.ui
        .open({
          id: AGENTS_PANE,
          title: 'Agents',
          backgroundColor: 'transparent',
          focus: true,
          closeOnEscape: true,
          rows: Math.min(20, totalAgents + 2 * wf.length + 2 * bg.length + 3),
        })
        .catch(() => undefined)
      if (result !== undefined && result.isPlaced !== false) {
        await $.ui.invalidate('ui.render').catch(() => undefined)
        return
      }
      const lines = [
        ...agentRows.map(a => `${agentName(a)} · ${a.status}`),
        ...wf.flatMap(w => [
          `${w.title} · ${progress(w)}`,
          ...w.agents.map(a => `  ${[a.label, a.model, a.phase, a.tokens === undefined ? '' : `${tokenCount(a.tokens)} tokens`].filter(Boolean).join(' · ')}`),
        ]),
        ...bg.map(t => `${t.label} · ${bgText(t.status)}`),
      ]
      $.ui.toast(lines.join('\n'), 8000)
    }

    const shownPlan = u.source === 'proxy'
      ? `proxy${u.plan ? ` ${u.plan}` : ''}`
      : (await currentPlan($, u.plan).catch(() => u.plan)) || 'claude'

    const head = [
      <Text key="plan" bold>{shownPlan}</Text>,
      ...u.windows.map(w => (
        <Text key={w.key}>
          <Text dimColor>{w.label} </Text>
          <Text bold color={tone(w.used)}>{Math.round(w.used)}%</Text>
          {w.resetsAt !== null && (
            <Text dimColor>
              {' '}↻ {resetIn(w.resetsAt, now)}
              {showWhen ? ` (${resetAt(w.resetsAt, now)})` : ''}
            </Text>
          )}
        </Text>
      )),
      ...(contextText === ''
        ? []
        : [<Text key="context" dimColor={!contextHot} color={contextHot ? 'warning' : undefined}>{contextText}</Text>]),
      <Button key="ultra" plain onPress={toggleUltra}>
        <Text bold color={ultraOn === true ? 'suggestion' : undefined} dimColor={ultraOn !== true}>
          {ultraOn === true ? 'uc on' : 'uc off'}
        </Text>
      </Button>,
      <Button key="rc" plain onPress={toggleRc}>
        <Text bold color={rcOn === true ? 'suggestion' : undefined} dimColor={rcOn !== true}>
          {rcOn === true ? 'rc on' : 'rc off'}
        </Text>
      </Button>,
    ]
    const badgeButton = badge !== '' || bgStale > 0
      ? (
        <Button key="agents" plain onPress={openAgents}>
          {/* Clickable counts stay on suggestion; a stale count is a warning, so it gets its own tone. */}
          <Text bold color="suggestion">
            {badge}
            {bgStale > 0 && (
              <Text color="warning">{`${badge === '' ? '' : ' · '}${bgStale} stale`}</Text>
            )}
          </Text>
        </Button>
      )
      : null

    return stack(
      // No width: the band stretches the row; the tiers pick the layout, they do not size it.
      narrow ? (
        <Box flexDirection="column">
          {/* Wrap whole items onto the next line: squeezed Text breaks mid-word, a wrapped row keeps plan, windows and context intact. */}
          <Box flexDirection="row" columnGap={2} alignItems="center" flexWrap="wrap">{head}</Box>
          {(badgeButton !== null || trailing !== '') && (
            <Box flexDirection="row" columnGap={2} flexWrap="wrap" justifyContent={badgeButton !== null ? 'space-between' : 'flex-end'} alignItems="center">
              {badgeButton}
              {trailing !== '' && <Text dimColor>{trailing}</Text>}
            </Box>
          )}
        </Box>
      ) : (
        <Box flexDirection="row" columnGap={2} flexWrap="wrap" justifyContent="space-between" alignItems="center">
          <Box flexDirection="row" columnGap={2} flexWrap="wrap" alignItems="center">
            {head}
            {badgeButton}
          </Box>
          {trailText !== '' && <Text dimColor>{trailText}</Text>}
        </Box>
      ),
    )
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== AGENTS_PANE) return next(e)
    // The band's 60s tick is too coarse for a live view; refresh only while this pane is open.
    if (paneTicker === undefined) {
      paneTicker = setInterval(() => {
        void (async () => {
          const open = await $.ui.panes().catch(() => [])
          if (Array.isArray(open) && open.some(p => p.id === AGENTS_PANE)) {
            await $.ui.invalidate('ui.render').catch(() => undefined)
          }
        })()
      }, 3_000)
    }
    // Each section fails on its own: a missing read hides that section, never the whole pane.
    const rows = await liveAgents($).catch(() => [])
    const runs = await runningWorkflows($).catch(() => [])
    const bg = await bgTasks($).catch(() => [])
    const now = await $.clock.now().catch(() => Date.now())
    const act = await lastActivity($, runs).catch(() => undefined)
    const conversation = (await engineSession($).catch(() => undefined))?.name ?? ''
    // bodyColumns counts terminal cells; a graphical surface draws wider than its cells, so only a terminal is measured.
    const width = e.surface === 'terminal' ? e.props.bodyColumns : undefined
    const narrow = width !== undefined && width < 72
    const dir = await sessionDir($).catch(() => '')
    const modelText = new Map<string, string>()
    const effortText = new Map<string, string>()
    const tokenText = new Map<string, string>()
    const startedAt = new Map<string, number>()
    const toolText = new Map<string, string>()
    for (const a of rows) {
      const path = `${dir}/subagents/agent-${a.id}.jsonl`
      const { model, tokens, effort } = await agentUsage($, path)
      if (model !== '') modelText.set(a.id, model)
      if (effort !== '') effortText.set(a.id, effort)
      if (tokens !== undefined) tokenText.set(a.id, `${tokenCount(tokens)} tokens`)
      const started = await agentStart($, path)
      if (started > 0) startedAt.set(a.id, started)
      const tool = await agentTool($, path)
      if (tool !== undefined) toolText.set(a.id, tool)
    }
    const timeline = (started: number | undefined, at: number | undefined) =>
      [
        started !== undefined && started > 0 ? `started: ${ago(now - started)}` : '',
        at !== undefined && at > 0 ? `activity: ${activityText(now - at)}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    const { Box, Text, Button } = $.ui.resolve(e)
    const close = () => {
      $.ui.close({ id: AGENTS_PANE }).catch(() => undefined)
    }
    return (
      // No width: the host sizes the pane; the width above only picks the layout.
      <Box flexDirection="column" gap={1} paddingX={1}>
        {conversation !== '' && <Text bold>{conversation}</Text>}
        {rows.length === 0 ? (
          <Text dimColor>
            {runs.length > 0
              ? 'No direct agent — see Workflows below'
              : bg.length > 0
                ? 'No direct agent — see Background below'
                : 'No agent running'}
          </Text>
        ) : (
          <Box flexDirection="column" gap={1}>
            <Text bold color="inactive">
              Agents ({rows.length})
            </Text>
            {rows.map(a => {
              const span = timeline(startedAt.get(a.id), act?.agents[a.id])
              const state = statusTone(a.status)
              const rest = [modelText.get(a.id), effortText.get(a.id), tokenText.get(a.id)].filter(Boolean).join(' · ')
              return (
                <Box key={a.id} flexDirection="column">
                  {/* Same shape as a workflow: the name on top, id and the rest on the line below. */}
                  <Text bold wrap={narrow ? 'wrap' : 'truncate-end'}>
                    {agentName(a)}
                  </Text>
                  {narrow ? (
                    <Box flexDirection="column">
                      <Text wrap="wrap">
                        <Text dimColor>
                          {a.id.slice(0, 8)}
                          {' · '}
                          {a.type === 'in_process_teammate' ? 'teammate' : 'subagent'}
                          {' · '}
                        </Text>
                        <Text color={state} dimColor={state === undefined}>{a.status}</Text>
                      </Text>
                      {rest !== '' && <Text dimColor wrap="wrap">{rest}</Text>}
                    </Box>
                  ) : (
                    <Text wrap="truncate-end">
                      <Text dimColor>
                        {a.id.slice(0, 8)}
                        {' · '}
                        {a.type === 'in_process_teammate' ? 'teammate' : 'subagent'}
                      </Text>
                      {modelText.has(a.id) && <Text dimColor>{` · ${modelText.get(a.id)}`}</Text>}
                      {effortText.has(a.id) && <Text dimColor>{` · ${effortText.get(a.id)}`}</Text>}
                      {' · '}
                      <Text color={state} dimColor={state === undefined}>{a.status}</Text>
                      {tokenText.has(a.id) && <Text dimColor>{` · ${tokenText.get(a.id)}`}</Text>}
                    </Text>
                  )}
                  {toolText.has(a.id) && (
                    <Text color="inactive" wrap={narrow ? 'wrap' : 'truncate-end'}>
                      {toolText.get(a.id)}
                    </Text>
                  )}
                  {span !== '' && (
                    <Text dimColor wrap={narrow ? 'wrap' : 'truncate-end'}>
                      {span}
                    </Text>
                  )}
                </Box>
              )
            })}
          </Box>
        )}
        {bg.length > 0 && (
          <Box flexDirection="column" gap={1}>
            <Text bold color="inactive">
              Background ({bg.length})
            </Text>
            {bg.map(t => (
              <Box key={`bg-${t.id}`} flexDirection="column">
                <Text bold wrap={narrow ? 'wrap' : 'truncate-end'}>
                  {t.label}
                </Text>
                <Text wrap="truncate-end">
                  <Text dimColor>{bgSpan(t, now)} · </Text>
                  <Text color={statusTone(t.status)} dimColor={statusTone(t.status) === undefined}>
                    {bgText(t.status)}
                  </Text>
                </Text>
              </Box>
            ))}
          </Box>
        )}
        {runs.length > 0 && (
          <Box flexDirection="column" gap={1}>
            <Text bold color="inactive">
              Workflows ({runs.length})
            </Text>
            {runs.map(w => {
              const span = timeline(w.startedAt, act?.workflows[w.id])
              return (
                <Box key={w.id} flexDirection="column">
                  <Text bold wrap={narrow ? 'wrap' : 'truncate-end'}>
                    {w.title}
                  </Text>
                  {narrow ? (
                    <Box flexDirection="column">
                      <Text wrap="truncate-end">
                        <Text dimColor>{w.task ?? w.id} · </Text>
                        <Text color="success">{w.agents.length} running</Text>
                        {w.done > 0 && <Text dimColor>{` · ${w.done} done`}</Text>}
                        {w.failed > 0 && <Text color="error">{` · ${w.failed} failed`}</Text>}
                      </Text>
                      {span !== '' && <Text dimColor wrap="wrap">{span}</Text>}
                    </Box>
                  ) : (
                    <Text wrap="truncate-end">
                      <Text dimColor>{w.task ?? w.id} · </Text>
                      <Text color="success">{w.agents.length} running</Text>
                      {w.done > 0 && <Text dimColor>{` · ${w.done} done`}</Text>}
                      {w.failed > 0 && <Text color="error">{` · ${w.failed} failed`}</Text>}
                      {span !== '' && <Text dimColor>{` · ${span}`}</Text>}
                    </Text>
                  )}
                  {w.agents.map((a, i) => {
                    const agentSpan = timeline(a.startedAt, a.at)
                    const meta = [a.model, a.effort, a.phase, a.tokens === undefined ? '' : `${tokenCount(a.tokens)} tokens`]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <Box key={`${w.id}-${i}`} flexDirection="column">
                        {narrow ? (
                          <Box flexDirection="column">
                            <Text wrap="wrap">
                              <Text dimColor>{'- '}</Text>
                              <Text bold>{a.label}</Text>
                            </Text>
                            {meta !== '' && <Text dimColor wrap="wrap">{meta}</Text>}
                          </Box>
                        ) : (
                          <Text wrap="truncate-end">
                            <Text dimColor>{'- '}</Text>
                            <Text bold>{a.label}</Text>
                            <Text dimColor>{meta === '' ? '' : ` · ${meta}`}</Text>
                          </Text>
                        )}
                        {a.tool !== undefined && (
                          <Text color="inactive" wrap={narrow ? 'wrap' : 'truncate-end'}>{`  ${a.tool}`}</Text>
                        )}
                        {agentSpan !== '' && (
                          <Text dimColor wrap={narrow ? 'wrap' : 'truncate-end'}>{`  ${agentSpan}`}</Text>
                        )}
                      </Box>
                    )
                  })}
                </Box>
              )
            })}
          </Box>
        )}
        <Button key="close" plain label="Close" onPress={close} />
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
