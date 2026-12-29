// Supabase Edge Function: verify-tilopay-payment
//
// Never trusts query params from the browser redirect. Authenticates with
// Tilopay's account login, calls the /consult endpoint to read the real
// transaction status, and only then updates the reservation's status using
// the service role key.
//
// Two entry points:
// - { orderNumber, transactionId? }: called by /pago/respuesta after the
//   Tilopay redirect. Only ever marks a reservation 'paid'; a declined or
//   in-process payment is reported to the customer but left 'pending'.
// - { action: 'reconcile', dryRun? }: called by the pg_cron job (migration
//   20261229000000_schedule_tilopay_reconcile.sql) with x-reconcile-secret.
//   Re-checks pending reservations so a payment the bank approves later
//   (3DS, issuer review) still ends up 'paid' and synced to FIGA.
//
// Self-contained on purpose (no ../_shared import): the Supabase bundler only
// packages this function's own directory, so cross-folder relative imports
// fail at deploy time.
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

const TILOPAY_BASE_URL = 'https://app.tilopay.com/api/v1'

interface TilopayCredentials {
  apiUser: string
  apiPassword: string
  apiKey: string
}

function getTilopayCredentials(): TilopayCredentials {
  const apiUser = Deno.env.get('TILOPAY_API_USER')
  const apiPassword = Deno.env.get('TILOPAY_API_PASSWORD')
  const apiKey = Deno.env.get('TILOPAY_API_KEY')

  if (!apiUser || !apiPassword || !apiKey) {
    throw new Error(
      'Missing Tilopay secrets. Set TILOPAY_API_USER, TILOPAY_API_PASSWORD and TILOPAY_API_KEY with `supabase secrets set`.',
    )
  }

  return { apiUser, apiPassword, apiKey }
}

interface TilopayLoginResponse {
  access_token: string
  token_type: string
  expires_in: string | number
}

async function loginToTilopay(credentials: TilopayCredentials): Promise<TilopayLoginResponse> {
  // /login (email + password) - NOT /loginSdk (apiuser + password + key).
  // loginSdk issues a token scoped to the embeddable SDK's processSdk /
  // processPaymentFAC calls; Tilopay's /consult endpoint rejects that token
  // with 401 Unauthorized. Confirmed empirically against a real transaction:
  // /login's token is what /consult actually accepts.
  const response = await fetch(`${TILOPAY_BASE_URL}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: credentials.apiUser,
      password: credentials.apiPassword,
    }),
  })

  if (!response.ok) {
    throw new Error(`Tilopay login failed with status ${response.status}`)
  }

  const data = (await response.json()) as TilopayLoginResponse

  if (!data.access_token) {
    throw new Error('Tilopay login response did not include an access_token.')
  }

  return data
}

interface RequestPayload {
  orderNumber?: string
  transactionId?: string
  action?: 'reconcile'
  // Reconcile only: report what would change without writing anything.
  dryRun?: boolean
}

interface TilopayConsultEntry {
  id_tilopay: number | string
  orderNumber: string
  amount: string
  currency: string
  code: string
  response: string
  environment?: string
}

interface TilopayConsultResponse {
  type: string
  message: string
  response: TilopayConsultEntry[]
}

interface FigaSyncPackage {
  title: string
  destination: string
}

interface FigaSyncRow {
  order_number: string
  name: string
  email: string
  phone: string | null
  travel_date: string | null
  pickup_time: string | null
  pickup_location: string | null
  dropoff_location: string | null
  travelers: number
  children: number | null
  distance_km: number | null
  amount: number
  currency: string
  travel_packages: FigaSyncPackage | FigaSyncPackage[] | null
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

// Pushes a confirmed-paid reservation into the FIGA operations system
// (Firestore, via app/api/integrations/reservas). Best-effort: any failure
// here is caught by the caller and never blocks the paid response to the
// customer. externalReservationId=order_number makes retries/replays safe.
async function syncReservationToFiga(row: FigaSyncRow, tilopayTransactionId: string): Promise<void> {
  const webhookUrl = Deno.env.get('FIGA_RESERVAS_WEBHOOK_URL')
  const webhookSecret = Deno.env.get('FIGA_RESERVAS_WEBHOOK_SECRET')

  if (!webhookUrl || !webhookSecret) {
    console.warn('syncReservationToFiga: FIGA_RESERVAS_WEBHOOK_URL/SECRET not configured, skipping.')
    return
  }

  const packageInfo = Array.isArray(row.travel_packages) ? row.travel_packages[0] : row.travel_packages
  // `travelers` is the total head count; children are stored separately.
  const children = row.children ?? 0
  const routeLabel = packageInfo?.title ?? (row.distance_km ? `Custom route (${row.distance_km} km)` : null)

  const body = JSON.stringify({
    source: 'figa-web',
    externalReservationId: row.order_number,
    cliente: row.name,
    fecha: row.travel_date,
    hora: row.pickup_time || '00:00',
    pickUp: row.pickup_location || 'Por confirmar',
    dropOff: row.dropoff_location || packageInfo?.destination || 'Por confirmar',
    proveedor: 'Figa Web',
    nota: [routeLabel, row.phone ? `Tel: ${row.phone}` : null].filter(Boolean).join(' | '),
    precio: row.amount,
    AD: row.travelers - children,
    NI: children,
    pago: true,
    fechaPago: new Date().toISOString().slice(0, 10),
    metadata: { tilopayTransactionId, email: row.email, currency: row.currency },
  })

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${webhookSecret}`,
  }

  const hmacSecret = Deno.env.get('FIGA_RESERVAS_WEBHOOK_HMAC_SECRET')
  if (hmacSecret) {
    const timestamp = Math.floor(Date.now() / 1000).toString()
    headers['x-webhook-timestamp'] = timestamp
    headers['x-webhook-signature'] = `sha256=${await hmacSha256Hex(hmacSecret, `${timestamp}.${body}`)}`
  }

  const response = await fetch(webhookUrl, { method: 'POST', headers, body })

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '<unreadable>')
    throw new Error(`FIGA webhook responded ${response.status}: ${errorBody}`)
  }
}


// ---------------------------------------------------------------------------
// Payment resolution, shared by the customer redirect and the reconcile job.
// ---------------------------------------------------------------------------

// A reservation still unpaid this long after it was created is given up on and
// marked 'failed' by the reconcile job. Bank authorizations (3DS, manual
// issuer review) can take days, so keep this generous.
const PENDING_EXPIRY_DAYS = 7
// The reconcile job skips reservations younger than this: the customer is most
// likely still in the checkout or about to land on /pago/respuesta.
const RECONCILE_MIN_AGE_MINUTES = 15
// Upper bound of reservations checked per run (one Tilopay call each).
const RECONCILE_BATCH_SIZE = 50

const FIGA_SYNC_COLUMNS =
  'order_number, name, email, phone, travel_date, pickup_time, pickup_location, dropoff_location, travelers, children, distance_km, amount, currency, travel_packages(title, destination)'

type SupabaseAdmin = SupabaseClient

// approved: Tilopay approved a charge that covers the reservation amount.
// declined: every attempt for this order has a non-approved code.
// unknown:  no attempt yet, or one still without a code (in process).
type PaymentOutcome = 'approved' | 'declined' | 'unknown'

interface PaymentVerdict {
  outcome: PaymentOutcome
  transactionId: string | null
  message: string
  amountMismatch: boolean
}

interface PendingReservationRow {
  order_number: string
  amount: number | string | null
  created_at: string
}

interface ReconcileSummary {
  dryRun: boolean
  checked: number
  paid: number
  failed: number
  stillPending: number
  errors: number
  results: { orderNumber: string; action: 'paid' | 'failed' | 'pending' | 'error' }[]
}

// Tilopay can return orderNumber with "<merchant code>-" prepended; comparing
// with strict equality would wrongly conclude the order does not exist.
function isSameOrder(tilopayOrder: unknown, orderNumber: string): boolean {
  if (typeof tilopayOrder !== 'string') return false
  return tilopayOrder === orderNumber || tilopayOrder.endsWith(`-${orderNumber}`)
}

// Returns every Tilopay attempt for this order (a customer may retry the card
// several times on the same order). Throws on network errors, HTTP errors or
// an unexpected body: those are "unknown", never proof that the payment failed.
async function consultTilopayOrder(
  accessToken: string,
  apiKey: string,
  orderNumber: string,
): Promise<TilopayConsultEntry[]> {
  const response = await fetch(`${TILOPAY_BASE_URL}/consult`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ key: apiKey, orderNumber, merchantId: '' }),
  })

  if (!response.ok) {
    const rawBody = await response.text().catch(() => '<unreadable>')
    throw new Error(`Tilopay consult failed with status ${response.status}: ${rawBody}`)
  }

  const data = (await response.json()) as Partial<TilopayConsultResponse>

  // "Does not exist" comes back as HTTP 200 with an empty list.
  if (!Array.isArray(data.response)) {
    throw new Error(`Unexpected Tilopay consult response (type=${data.type}, message=${data.message}).`)
  }

  return data.response.filter((entry) => isSameOrder(entry?.orderNumber, orderNumber))
}

function evaluateTransactions(
  entries: TilopayConsultEntry[],
  expectedAmount: number | string | null,
): PaymentVerdict {
  const expected = Number(expectedAmount)
  const codeOf = (entry: TilopayConsultEntry) => String(entry.code ?? '').trim()

  // The charged amount is set client-side in Tilopay.Init, so a tampered
  // browser could pay less than the stored price. An approved charge only
  // counts when it covers the reservation amount.
  const coversAmount = (entry: TilopayConsultEntry) => {
    const charged = Number(entry.amount)
    return !Number.isFinite(expected) || (Number.isFinite(charged) && charged + 0.01 >= expected)
  }

  const approvedEntries = entries.filter((entry) => codeOf(entry) === '1')
  const validApproval = approvedEntries.find(coversAmount)

  if (validApproval) {
    return {
      outcome: 'approved',
      transactionId: String(validApproval.id_tilopay),
      message: validApproval.response ?? '',
      amountMismatch: false,
    }
  }

  if (approvedEntries.length > 0) {
    return {
      outcome: 'declined',
      transactionId: String(approvedEntries[0].id_tilopay),
      message: 'The charged amount does not match your reservation. Please contact us.',
      amountMismatch: true,
    }
  }

  // Per Tilopay's docs an empty code must not be read as a decline: while any
  // attempt has no code yet, the bank may still approve it.
  const hasUndecidedAttempt = entries.some((entry) => codeOf(entry) === '')
  if (entries.length === 0 || hasUndecidedAttempt) {
    return { outcome: 'unknown', transactionId: null, message: '', amountMismatch: false }
  }

  const lastAttempt = entries[entries.length - 1]
  return {
    outcome: 'declined',
    transactionId: String(lastAttempt.id_tilopay),
    message: lastAttempt.response ?? '',
    amountMismatch: false,
  }
}

// Both updates are guarded by status='pending' so a reservation can't flip
// twice even if the redirect check and the reconcile job run concurrently.
async function markReservationPaid(
  supabaseAdmin: SupabaseAdmin,
  orderNumber: string,
  tilopayTransactionId: string,
): Promise<void> {
  const { data: updatedRows, error } = await supabaseAdmin
    .from('lead_requests')
    .update({ status: 'paid', tilopay_transaction_id: tilopayTransactionId })
    .eq('order_number', orderNumber)
    .eq('status', 'pending')
    .select(FIGA_SYNC_COLUMNS)

  if (error) {
    throw new Error(`Unable to update the reservation: ${error.message}`)
  }

  // Empty when a concurrent call already won the race: it also did the sync.
  const updatedReservation = updatedRows?.[0] as unknown as FigaSyncRow | undefined
  if (!updatedReservation) return

  // Never let a FIGA outage block confirming the payment.
  await syncReservationToFiga(updatedReservation, tilopayTransactionId).catch((syncError) => {
    console.error(`verify-tilopay-payment: failed to sync order ${orderNumber} to FIGA`, syncError)
  })
}

async function markReservationFailed(
  supabaseAdmin: SupabaseAdmin,
  orderNumber: string,
  tilopayTransactionId: string | null,
): Promise<void> {
  const changes: Record<string, string> = { status: 'failed' }
  if (tilopayTransactionId) changes.tilopay_transaction_id = tilopayTransactionId

  const { error } = await supabaseAdmin
    .from('lead_requests')
    .update(changes)
    .eq('order_number', orderNumber)
    .eq('status', 'pending')

  if (error) {
    throw new Error(`Unable to update the reservation: ${error.message}`)
  }
}

// Re-checks reservations left in 'pending' (customer never came back, bank
// approved days later...). Marks 'paid' as soon as Tilopay approves; marks
// 'failed' only after PENDING_EXPIRY_DAYS. A Tilopay error never changes a row.
async function reconcilePendingReservations(
  supabaseAdmin: SupabaseAdmin,
  credentials: TilopayCredentials,
  dryRun: boolean,
): Promise<ReconcileSummary> {
  const now = Date.now()
  const newestCreatedAt = new Date(now - RECONCILE_MIN_AGE_MINUTES * 60_000).toISOString()
  const expiryCutoff = now - PENDING_EXPIRY_DAYS * 86_400_000

  const { data, error } = await supabaseAdmin
    .from('lead_requests')
    .select('order_number, amount, created_at')
    .eq('status', 'pending')
    .not('order_number', 'is', null)
    .lt('created_at', newestCreatedAt)
    .order('created_at', { ascending: true })
    .limit(RECONCILE_BATCH_SIZE)

  if (error) {
    throw new Error(`Unable to list pending reservations: ${error.message}`)
  }

  const summary: ReconcileSummary = { dryRun, checked: 0, paid: 0, failed: 0, stillPending: 0, errors: 0, results: [] }
  const rows = (data ?? []) as unknown as PendingReservationRow[]
  if (rows.length === 0) return summary

  const session = await loginToTilopay(credentials)

  // Sequential on purpose: keeps the load on Tilopay low and the logs readable.
  for (const row of rows) {
    summary.checked += 1

    try {
      const entries = await consultTilopayOrder(session.access_token, credentials.apiKey, row.order_number)
      const verdict = evaluateTransactions(entries, row.amount)
      const isExpired = Date.parse(row.created_at) < expiryCutoff

      if (verdict.amountMismatch) {
        console.error(`verify-tilopay-payment: amount mismatch for order ${row.order_number}`)
      }

      if (verdict.outcome === 'approved' && verdict.transactionId) {
        if (!dryRun) await markReservationPaid(supabaseAdmin, row.order_number, verdict.transactionId)
        summary.paid += 1
        summary.results.push({ orderNumber: row.order_number, action: 'paid' })
      } else if (isExpired) {
        if (!dryRun) await markReservationFailed(supabaseAdmin, row.order_number, verdict.transactionId)
        summary.failed += 1
        summary.results.push({ orderNumber: row.order_number, action: 'failed' })
      } else {
        summary.stillPending += 1
        summary.results.push({ orderNumber: row.order_number, action: 'pending' })
      }
    } catch (rowError) {
      summary.errors += 1
      summary.results.push({ orderNumber: row.order_number, action: 'error' })
      console.error(`verify-tilopay-payment: reconcile failed for order ${row.order_number}`, rowError)
    }
  }

  console.log(
    `verify-tilopay-payment: reconcile${dryRun ? ' (dry run)' : ''} checked=${summary.checked} paid=${summary.paid} failed=${summary.failed} pending=${summary.stillPending} errors=${summary.errors}`,
  )

  return summary
}

// Constant-time comparison so the secret can't be guessed via response timing.
function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  if (left.length !== right.length) return false

  let diff = 0
  for (let index = 0; index < left.length; index += 1) {
    diff |= left[index] ^ right[index]
  }
  return diff === 0
}

// The reconcile action is only for the pg_cron job: it must send the
// TILOPAY_RECONCILE_SECRET in x-reconcile-secret. Unset secret = disabled.
function isAuthorizedReconcileCall(req: Request): boolean {
  const expected = Deno.env.get('TILOPAY_RECONCILE_SECRET')
  const provided = req.headers.get('x-reconcile-secret')
  if (!expected || !provided) return false
  return timingSafeEqual(provided, expected)
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405)
  }

  let payload: RequestPayload
  try {
    payload = (await req.json()) as RequestPayload
  } catch {
    return jsonResponse({ error: 'Invalid JSON body.' }, 400)
  }

  const isReconcile = payload.action === 'reconcile'
  if (isReconcile && !isAuthorizedReconcileCall(req)) {
    return jsonResponse({ error: 'Unauthorized.' }, 401)
  }

  const orderNumber = payload.orderNumber?.trim()
  if (!isReconcile && !orderNumber) {
    return jsonResponse({ error: 'orderNumber is required.' }, 400)
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Supabase service credentials are not configured.' }, 500)
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey)

  let credentials: TilopayCredentials
  try {
    credentials = getTilopayCredentials()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Tilopay credentials are not configured.'
    return jsonResponse({ error: message }, 500)
  }

  if (isReconcile) {
    try {
      const summary = await reconcilePendingReservations(supabaseAdmin, credentials, payload.dryRun === true)
      return jsonResponse(summary)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error reconciling payments.'
      console.error('verify-tilopay-payment: reconcile run failed', error)
      return jsonResponse({ error: message }, 502)
    }
  }

  // orderNumber is guaranteed here: the non-reconcile path returned 400 above.
  const order = orderNumber as string

  const { data: reservation, error: reservationError } = await supabaseAdmin
    .from('lead_requests')
    .select('id, status, order_number, amount')
    .eq('order_number', order)
    .maybeSingle()

  if (reservationError) {
    return jsonResponse({ error: `Unable to look up the reservation: ${reservationError.message}` }, 500)
  }

  if (!reservation) {
    return jsonResponse({ error: 'No reservation found for that orderNumber.' }, 404)
  }

  // Already resolved (paid/failed): return the stored result instead of
  // re-querying Tilopay or updating the row again.
  if (reservation.status !== 'pending') {
    return jsonResponse({
      status: reservation.status,
      message: 'This reservation was already verified.',
    })
  }

  try {
    const session = await loginToTilopay(credentials)
    const entries = await consultTilopayOrder(session.access_token, credentials.apiKey, order)
    const verdict = evaluateTransactions(entries, reservation.amount)

    if (verdict.amountMismatch) {
      console.error(`verify-tilopay-payment: amount mismatch for order ${order} (expected=${reservation.amount})`)
    }

    // The client-provided transactionId is never trusted for the status
    // decision; only logged if it disagrees with Tilopay's own record.
    if (payload.transactionId && verdict.transactionId && payload.transactionId !== verdict.transactionId) {
      console.warn(
        `verify-tilopay-payment: transactionId mismatch for order ${order} (client=${payload.transactionId}, tilopay=${verdict.transactionId})`,
      )
    }

    if (verdict.outcome === 'approved' && verdict.transactionId) {
      await markReservationPaid(supabaseAdmin, order, verdict.transactionId)
      return jsonResponse({ status: 'paid', message: verdict.message, transactionId: verdict.transactionId })
    }

    // The row is deliberately left 'pending' here, even when declined: a bank
    // authorization can still turn it into an approval later. The reconcile
    // job keeps checking and only marks it 'failed' after PENDING_EXPIRY_DAYS.
    if (verdict.outcome === 'declined') {
      return jsonResponse({
        status: 'failed',
        message: verdict.message,
        transactionId: verdict.transactionId ?? undefined,
      })
    }

    return jsonResponse({ status: 'pending', message: '' })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error verifying the payment with Tilopay.'
    return jsonResponse({ error: message }, 502)
  }
})
