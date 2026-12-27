import { BookedSlot, ClosedSlot, BookingFormData, Booking, CameraId, DeliveryType, PaymentStatus, BookingStatus, RentalArea } from '@/types'
import { calcPrice, calcDeliveryFee, getCameraById, PROVINCIAL_SHIPPING_FEE } from './cameras'
import { BlockMode, normaliseMode } from './closures'

// Apps Script ส่งมาเป็น snake_case → แปลงเป็น camelCase
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapBooking(r: Record<string, any>): Booking {
  return {
    bookingId:      String(r.booking_id ?? ''),
    createdAt:      String(r.created_at ?? ''),
    cameraId:       (r.camera_id as CameraId),
    rentalArea:     (r.rental_area as RentalArea) || 'local',
    pickupDatetime: r.pickup_datetime as unknown as Date,
    returnDatetime: r.return_datetime as unknown as Date,
    durationHours:  Number(r.duration_hours) || 0,
    price:          Number(r.price) || 0,
    deliveryFee:    Number(r.delivery_fee) || 0,
    totalAmount:    Number(r.total_amount) || 0,
    pickupType:     (r.pickup_type as DeliveryType) || 'self',
    pickupAddress:  String(r.pickup_address ?? ''),
    returnType:     (r.return_type as DeliveryType) || 'self',
    returnAddress:  String(r.return_address ?? ''),
    shippingAddress:    String(r.shipping_address ?? ''),
    shippingSubdistrict: String(r.shipping_subdistrict ?? ''),
    shippingDistrict:   String(r.shipping_district ?? ''),
    shippingProvince:   String(r.shipping_province ?? ''),
    shippingPostalCode: String(r.shipping_postal_code ?? ''),
    customerName:   String(r.customer_name ?? ''),
    customerPhone:  String(r.customer_phone ?? ''),
    customerIG:     String(r.customer_ig ?? ''),
    contactChannel: r.contact_channel === 'ig' || r.contact_channel === 'line' ? r.contact_channel : '',
    idCardImage:    String(r.id_card_url ?? ''),
    igProfileImage: String(r.ig_profile_url ?? ''),
    paymentStatus:  (r.payment_status as PaymentStatus) || 'pending',
    bookingStatus:  (r.booking_status as BookingStatus) || 'pending',
    adminNotes:     String(r.admin_notes ?? ''),
    discountCode:   String(r.discount_code ?? ''),
    discountAmount: Number(r.discount_amount) || 0,
    returnedAt:     r.returned_at ? String(r.returned_at) : undefined,
    paidAt:         r.paid_at ? String(r.paid_at) : undefined,
    pickedUpAt:     r.picked_up_at ? String(r.picked_up_at) : undefined,
    queueReleasedAt: r.queue_released_at ? String(r.queue_released_at) : undefined,
    accessToken:    r.access_token ? String(r.access_token) : undefined,
  }
}

const BASE = '/api/sheets'

/**
 * A call that did not succeed. The distinction that matters is `retryable`:
 * an outage is not the same answer as "there are no bookings", and the old
 * helpers collapsed both into an empty object — which is how a failed read
 * ended up drawing a fully-booked camera as free.
 */
export class ApiError extends Error {
  code: string
  retryable: boolean
  status: number
  constructor(code: string, message: string, retryable: boolean, status: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.retryable = retryable
    this.status = status
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseFailure(status: number, payload: any): ApiError {
  const err = payload?.error
  if (err && typeof err === 'object') {
    return new ApiError(err.code ?? 'UNKNOWN', err.message ?? 'เกิดข้อผิดพลาด', Boolean(err.retryable), status)
  }
  return new ApiError('UNKNOWN', 'เกิดข้อผิดพลาด กรุณาลองใหม่', status >= 500, status)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function send(input: RequestInfo, init?: RequestInit): Promise<any> {
  let res: Response
  try {
    res = await fetch(input, init)
  } catch {
    throw new ApiError('NETWORK', 'เชื่อมต่อไม่ได้ กรุณาตรวจสัญญาณแล้วลองใหม่', true, 0)
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let payload: any
  try {
    payload = await res.json()
  } catch {
    throw new ApiError('BAD_RESPONSE', 'ระบบตอบกลับไม่ถูกต้อง กรุณาลองใหม่', true, res.status)
  }
  if (!res.ok) throw parseFailure(res.status, payload)
  return payload
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function get(params: Record<string, string>): Promise<any> {
  const url = new URL(BASE, location.origin)
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
  // Queue reads may come from Vercel's CDN cache (see /api/sheets); 'no-store'
  // would send no-cache headers and force every read through to Apps Script.
  const queueRead = params.action === 'getAvailability' || params.action === 'getAllAvailability'
  return send(url.toString(), { cache: queueRead ? 'default' : 'no-store' })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function post(body: Record<string, unknown>): Promise<any> {
  return send(BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/**
 * Reads are safe to repeat, and Apps Script latency swings wildly enough
 * (measured 4s to 34s on identical calls) that a single failure means little.
 * Writes are deliberately excluded — they retry only where an idempotency key
 * makes a repeat provably harmless.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readWithRetry(params: Record<string, string>, attempts = 3): Promise<any> {
  let last: unknown
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1200 * i))
    try {
      return await get(params)
    } catch (e) {
      last = e
      if (e instanceof ApiError && !e.retryable) throw e
    }
  }
  throw last
}

function newRequestKey() {
  const c = typeof crypto !== 'undefined' ? crypto : undefined
  if (c && 'randomUUID' in c) return c.randomUUID()
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
}

// Start of yesterday (local time): anything that ended before it can't clash
// with a new booking. Shared by every caller so they ask for the exact same URL
// and hit the same CDN cache entry.
// The Saturday on or before yesterday: the URL (the CDN cache key) then
// changes once a week instead of every day, so the first visitor each day
// doesn't wait on Apps Script. A few extra old slots in the reply are harmless.
export function queueFromDate(): Date {
  const d = new Date()
  d.setDate(d.getDate() - d.getDay() - 1)
  d.setHours(0, 0, 0, 0)
  return d
}


// Without a month the backend returns every month for the camera in one read.
// That's one Apps Script execution instead of one per month, and Apps Script
// calls are the slow part (2-10s each), so fewer is much faster. `from` drops
// slots that ended before it, so the reply stays small as bookings pile up.
export async function getAvailability(
  cameraId: CameraId,
  opts: { year?: number; month?: number; from?: Date } = {},
): Promise<BookedSlot[]> {
  return (await getCameraQueue(cameraId, opts)).slots
}

// Same read, plus the shop closures (`closed`) that hold no unit but forbid
// pickups/returns inside them. An older Apps Script sends none: [].
export async function getCameraQueue(
  cameraId: CameraId,
  opts: { year?: number; month?: number; from?: Date } = {},
): Promise<{ slots: BookedSlot[]; closed: ClosedSlot[] }> {
  const params: Record<string, string> = { action: 'getAvailability', camera: cameraId }
  if (opts.year && opts.month) params.month = `${opts.year}-${String(opts.month).padStart(2, '0')}`
  if (opts.from) params.from = opts.from.toISOString()
  const data = await readWithRetry(params)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const closed: ClosedSlot[] = (Array.isArray(data.closed) ? data.closed : []).filter((c: any) =>
    c && typeof c === 'object' && (c.mode === 'closed' || c.mode === 'nopickup') &&
    !isNaN(new Date(c.start).getTime()) && !isNaN(new Date(c.end).getTime()))
  return { slots: data.slots ?? [], closed }
}

export async function getAllCamerasAvailability(
  year: number,
  month: number,
): Promise<Record<CameraId, BookedSlot[]>> {
  const data = await readWithRetry({
    action: 'getAllAvailability',
    month: `${year}-${String(month).padStart(2, '0')}`,
  })
  return data.cameras ?? {}
}

// price / totalAmount: what the server charged (absent from older servers)
export interface CreatedBooking { bookingId: string; accessToken: string; replayed?: boolean; price?: number; totalAmount?: number }

export async function createBooking(form: BookingFormData): Promise<CreatedBooking> {
  // Money is no longer sent. The server recomputes price, delivery fee and the
  // review discount from the camera, the dates and the coupon it validated
  // itself — a browser that posted its own total could otherwise store any
  // number, including a negative one.
  //
  // The two photos are deliberately not sent either. Uploading them to Drive
  // took ~8s of a ~12s request, and a phone that lost signal anywhere in that
  // window showed "Network error" for a booking that had already been written.
  // What secures the slot is the capacity check and the row write, so send only
  // that (~4s), then hand the photos over separately via attachImages.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { idCardImage, igProfileImage, discountAmount, ...booking } = form

  // One key for this submission, reused by every retry below. Replaying it
  // returns the original booking instead of making a second one, which is what
  // makes it safe to retry a request whose reply we never saw.
  const requestKey = newRequestKey()

  const payload = {
    action: 'createBooking',
    ...booking,
    pickupDatetime: form.pickupDatetime.toISOString(),
    returnDatetime: form.returnDatetime.toISOString(),
    requestKey,
  }

  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt))
    try {
      const data = await post(payload)
      if (!data.bookingId) throw new Error(data.error || 'จองไม่สำเร็จ กรุณาลองใหม่')
      return data as CreatedBooking
    } catch (e) {
      lastError = e
      // A transport failure is not proof the booking failed — Apps Script may
      // have written the row and lost the reply. Only retry the cases where the
      // request key makes a repeat harmless; a real refusal (camera full, bad
      // input) comes back as a plain Error and must surface immediately.
      if (!(e instanceof ApiError) || !e.retryable) throw e
    }
  }
  throw lastError
}

/**
 * Uploads the ID card and IG profile shots onto a booking that already exists.
 * Runs after the customer has their receipt, so it can afford to be patient:
 * Apps Script latency swings wildly (measured 4s–34s on identical calls) and
 * occasionally answers with an HTML error page, so retry a few times with a
 * growing gap. Filling an already-filled cell is a no-op server-side, which is
 * what makes retrying safe even when a "failed" attempt actually succeeded.
 */
export async function attachImages(
  bookingId: string,
  accessToken: string,
  idCardImage: string,
  igProfileImage: string,
  attempts = 3,
): Promise<{ success: boolean; error?: string }> {
  let lastError = ''
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 2000 * i))
    try {
      const data = await post({
        action: 'attachImages', bookingId, token: accessToken, idCardImage, igProfileImage,
      })
      if (data.success && !data.partial) return { success: true }
      lastError = data.error || 'อัปโหลดรูปไม่สำเร็จ'
      if (data.error) break   // a refusal (wrong token, expired) will not change on retry
    } catch (e) {
      lastError = e instanceof Error ? e.message : 'อัปโหลดรูปไม่สำเร็จ'
      if (e instanceof ApiError && !e.retryable) break
    }
  }
  return { success: false, error: lastError }
}

export async function getBooking(
  bookingId: string,
  accessToken?: string,
): Promise<{ booking: Booking; limited: boolean } | null> {
  // Sent as POST so the token stays out of URLs, referrers and access logs.
  const data = await post({ action: 'getBooking', id: bookingId, token: accessToken ?? '' })
  if (!data.booking || !data.booking.booking_id) return null
  return { booking: mapBooking(data.booking), limited: Boolean(data.limited) }
}

// Only a rejected PIN means "sign in again". Apps Script wraps timeouts and
// quota errors as {error} on HTTP 200 too, and treating those as a bad PIN used
// to log the owner out whenever the backend hiccupped.
const BAD_PIN = 'Invalid PIN'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function adminError(data: any): ApiError {
  return new ApiError('UPSTREAM', String(data.error || 'โหลดข้อมูลไม่สำเร็จ'), true, 200)
}

export async function getAdminBookings(pin: string): Promise<Booking[] | null> {
  const data = await post({ action: 'getAdminBookings', pin })
  if (data.error === BAD_PIN) return null
  if (data.error) throw adminError(data)
  return (data.bookings ?? []).map(mapBooking)
}

// Moves whenever anything the admin list shows was written. null = bad PIN.
export async function getAdminVersion(pin: string): Promise<string | null> {
  const data = await post({ action: 'getAdminVersion', pin })
  if (data.error === BAD_PIN) return null
  if (data.error) throw adminError(data)
  return String(data.version ?? '0')
}

export async function validateDiscountCode(code: string): Promise<{ valid: boolean; error?: string; discount?: number }> {
  const data = await get({ action: 'validateDiscountCode', code })
  return data
}

// A fresh review code, not tied to any booking
export async function generateDiscountCode(pin: string): Promise<{ code?: string; error?: string }> {
  return post({ action: 'generateDiscountCode', pin })
}

export interface DiscountCodeRow {
  code: string
  source: string // booking it was issued for, or 'manual'
  createdAt: string
  usedBy: string // booking that used it
  usedAt: string
  status: string // active | used | expired
}

export async function listDiscountCodes(pin: string): Promise<DiscountCodeRow[]> {
  const data = await post({ action: 'listDiscountCodes', pin })
  if (data.error) throw adminError(data)
  return data.codes ?? []
}

// `expectedStatus` is what this phone believes the booking is now; the server
// refuses with stale=true (and the fresh row) if the other owner changed it.
export async function updateBookingStatus(
  bookingId: string,
  status: string,
  pin: string,
  expectedStatus?: string,
): Promise<{ success?: boolean; error?: string; stale?: boolean; booking?: Booking }> {
  const data = await post({ action: 'updateBookingStatus', bookingId, status, pin, expectedStatus })
  return {
    ...data,
    stale: data.error === 'STALE',
    error: data.error === 'STALE' ? data.message : data.error,
    booking: data.booking ? mapBooking(data.booking) : undefined,
  }
}

// "ปล่อยคิว" on a returned booking: its unit counts as free from `at` (ISO).
// An empty `at` undoes it.
export async function releaseQueue(
  bookingId: string,
  at: string,
  pin: string,
): Promise<{ error?: string; booking?: Booking }> {
  const data = await post({ action: 'releaseQueue', bookingId, at, pin })
  return { error: data.error, booking: data.booking ? mapBooking(data.booking) : undefined }
}

export async function updateAdminNotes(
  bookingId: string,
  notes: string,
  pin: string,
): Promise<{ success?: boolean; error?: string; notes?: string }> {
  return post({ action: 'updateAdminNotes', bookingId, notes, pin })
}

export interface BlockedSlot {
  id: string
  cameraId: CameraId | 'ALL'
  startDatetime: string
  endDatetime: string
  reason: string
  createdAt: string
  quantity: number  // 0 for closures — they hold no unit
  mode: BlockMode   // older rows (empty) = 'hold'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapBlockedSlot(r: Record<string, any>): BlockedSlot {
  return {
    id: String(r.id ?? ''),
    cameraId: (r.camera_id as CameraId | 'ALL') ?? 'ALL',
    startDatetime: String(r.start_datetime ?? ''),
    endDatetime: String(r.end_datetime ?? ''),
    reason: String(r.reason ?? ''),
    createdAt: String(r.created_at ?? ''),
    // Closures hold no unit: keep 0. Old hold rows with no quantity = 1.
    quantity: normaliseMode(r.mode) === 'hold' ? Number(r.quantity) || 1 : 0,
    mode: normaliseMode(r.mode),
  }
}

export async function blockDates(
  cameraId: CameraId | 'ALL',
  start: Date,
  end: Date,
  reason: string,
  pin: string,
  quantity?: number,
  requestKey?: string,
  mode: BlockMode = 'hold',
): Promise<{ success?: boolean; id?: string; error?: string }> {
  return post({
    action: 'blockDates',
    cameraId,
    start: start.toISOString(),
    end: end.toISOString(),
    reason,
    pin,
    quantity,
    requestKey,
    mode,
  })
}

export { newRequestKey }

// Throws on failure: an empty list would claim "no blocks" during an outage.
export async function listBlockedSlots(pin: string): Promise<BlockedSlot[]> {
  const data = await post({ action: 'listBlockedSlots', pin })
  if (data.error) throw adminError(data)
  return (data.slots ?? []).map(mapBlockedSlot)
}

export async function deleteBlockedSlot(id: string, pin: string): Promise<{ success?: boolean; error?: string }> {
  return post({ action: 'deleteBlockedSlot', id, pin })
}

// ── Expenses (admin money tab) ───────────────────────────────

export type ExpenseCategory = 'camera' | 'gear' | 'repair' | 'travel' | 'marketing' | 'other'

export interface Expense {
  id: string
  date: string // yyyy-MM-dd (Bangkok)
  category: ExpenseCategory
  amount: number
  cameraId: CameraId | ''
  note: string
}

export async function listExpenses(pin: string): Promise<Expense[]> {
  const data = await post({ action: 'listExpenses', pin })
  if (data.error) throw adminError(data)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data.expenses ?? []).map((r: Record<string, any>) => ({
    id: String(r.id ?? ''),
    date: String(r.date ?? '').slice(0, 10),
    category: (String(r.category || 'other') as ExpenseCategory),
    amount: Number(r.amount) || 0,
    cameraId: (String(r.camera_id ?? '') as CameraId | ''),
    note: String(r.note ?? ''),
  }))
}

export async function addExpense(
  pin: string,
  e: Omit<Expense, 'id'>,
  requestKey = newRequestKey(),
): Promise<{ success?: boolean; id?: string; error?: string }> {
  return post({ action: 'addExpense', pin, requestKey, ...e })
}

export async function deleteExpense(id: string, pin: string): Promise<{ success?: boolean; error?: string }> {
  return post({ action: 'deleteExpense', id, pin })
}

// Money that isn't a camera booking (e.g. renting out a battery)
export interface Income {
  id: string
  date: string // yyyy-MM-dd (Bangkok)
  amount: number
  note: string
}

export async function listIncome(pin: string): Promise<Income[]> {
  const data = await post({ action: 'listIncome', pin })
  if (data.error) throw adminError(data)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data.income ?? []).map((r: Record<string, any>) => ({
    id: String(r.id ?? ''),
    date: String(r.date ?? '').slice(0, 10),
    amount: Number(r.amount) || 0,
    note: String(r.note ?? ''),
  }))
}

export async function addIncome(
  pin: string,
  e: Omit<Income, 'id'>,
  requestKey = newRequestKey(),
): Promise<{ success?: boolean; id?: string; error?: string }> {
  return post({ action: 'addIncome', pin, requestKey, ...e })
}

export async function deleteIncome(id: string, pin: string): Promise<{ success?: boolean; error?: string }> {
  return post({ action: 'deleteIncome', id, pin })
}
