// ============================================================
// MIWVIE SHOP — Google Apps Script Backend
// Deploy as Web App: Execute as Me | Access: Anyone
// ============================================================

const BOOKING_HEADERS = [
  'booking_id', 'created_at', 'camera_id', 'camera_name',
  'pickup_datetime', 'return_datetime', 'duration_hours',
  'price', 'delivery_fee', 'total_amount',
  'pickup_type', 'pickup_address', 'return_type', 'return_address',
  'customer_name', 'customer_phone', 'customer_ig',
  'id_card_url', 'ig_profile_url',
  'payment_status', 'booking_status', 'admin_notes',
  'discount_code', 'discount_amount',
  'rental_area', 'shipping_address', 'shipping_subdistrict', 'shipping_district', 'shipping_province', 'shipping_postal_code',
  'returned_at',
  'access_token', 'request_key',
  'contact_channel',
  'paid_at', // when the admin pressed "ยืนยันรับเงิน" — the day money reached the account
  'picked_up_at', // when the admin pressed "ส่งกล้องแล้ว" — a record only; the return time stays as booked
  'line_user_id', // customer's LINE userId, set by linkLine after Vercel verified their LIFF login
  'messages_sent',
  'queue_released_at', // admin's "ปล่อยคิว": a returned unit counts as free from this moment
]

// Provincial rentals ship both ways, so the physical unit is off the market for
// 3 extra days on each side; local rentals only need a short battery-charge gap.
const PROVINCIAL_SHIP_BUFFER_MS = 3 * 24 * 60 * 60 * 1000
const MIN_PROVINCIAL_DURATION_HOURS = 72
// Days of lead time the shop needs to ship a unit out so it lands in the
// customer's hands on their chosen start day. Kept separate from the buffer
// constant above in case the two ever need to diverge.
const PROVINCIAL_SHIP_LEAD_DAYS = 3

// `mode` (added Nov 2026; empty on older rows = 'hold'):
//   hold     — takes `quantity` units for the whole span (walk-in, repair)
//   closed   — shop shut: takes no units, but no pickup and no return may fall
//              inside [start, end); a rental may run across it
//   nopickup — takes no units; pickups inside are refused, returns allowed
const BLOCKED_HEADERS = ['id', 'camera_id', 'start_datetime', 'end_datetime', 'reason', 'created_at', 'quantity', 'request_key', 'mode']
const BLOCK_MODES = { hold: 1, closed: 1, nopickup: 1 }
const EXPENSE_HEADERS = ['id', 'date', 'category', 'amount', 'camera_id', 'note', 'created_at', 'request_key']
const EXPENSE_CATEGORIES = { camera: 1, gear: 1, repair: 1, travel: 1, marketing: 1, other: 1 }
const INCOME_HEADERS = ['id', 'date', 'amount', 'note', 'created_at', 'request_key']
const DISCOUNT_HEADERS = ['code', 'source_booking_id', 'created_at', 'used_by_booking_id', 'used_at', 'status']

const CAMERA_NAMES = {
  IXY10s: 'Canon IXY 10s',
  IXY30s: 'Canon IXY 30s',
  IXY930IS: 'Canon IXY 930 IS',
  IXY510IS: 'Canon IXY 510 IS',
  IXY200: 'Canon IXY 200 (IXUS 185)'
}

const CAMERA_QUANTITY = {
  IXY10s: 1,
  IXY30s: 3,
  IXY930IS: 2,
  IXY510IS: 1,
  IXY200: 1
}

// The browser computes prices too (src/lib/cameras.ts) so it can show a total
// before submitting, but it is never the source of truth: the server recomputes
// every figure it stores. Keep these tables in lock-step with cameras.ts.
const PRICE_TABLES = {
  A: { hourly6: 130, day1: 220, day2: 390, day3: 560, day4: 640, day5: 730, day6: 800, day7: 860 },
  B: { hourly6: 110, day1: 190, day2: 340, day3: 490, day4: 560, day5: 640, day6: 700, day7: 750 },
  C: { hourly6: 100, day1: 150, day2: 260, day3: 370, day4: 440, day5: 520, day6: 600, day7: 670 },
}
const EXTRA_DAY_RATE = { A: 120, B: 100, C: 90 }
const CAMERA_GROUP = {
  IXY10s: 'A', IXY30s: 'A', IXY930IS: 'B', IXY510IS: 'B', IXY200: 'C',
}
const PROVINCIAL_SHIPPING_FEE = 50
const LOCAL_DELIVERY_FEE = 20
// Delivery (drop-off/collection) runs 10:00–22:00 Bangkok time only; self
// pickup/return has no limit. Must match src/lib/cameras.ts.
const DELIVERY_FIRST_HOUR = 10
const DELIVERY_LAST_HOUR = 22

function isDeliveryTimeServer(d) {
  const h = Number(Utilities.formatDate(d, 'Asia/Bangkok', 'H'))
  const m = Number(Utilities.formatDate(d, 'Asia/Bangkok', 'm'))
  if (h === DELIVERY_LAST_HOUR) return m === 0
  return h >= DELIVERY_FIRST_HOUR && h < DELIVERY_LAST_HOUR
}

// Days with no local drop-offs or collections (end is exclusive). Must match
// DELIVERY_PAUSE in src/lib/cameras.ts.
const DELIVERY_PAUSE_START = Date.parse('2026-12-29T00:00:00+07:00')
const DELIVERY_PAUSE_END = Date.parse('2027-01-05T00:00:00+07:00')
const DELIVERY_PAUSE_LABEL = '29 ธ.ค. – 4 ม.ค.'

function isDeliveryPausedServer(d) {
  return d.getTime() >= DELIVERY_PAUSE_START && d.getTime() < DELIVERY_PAUSE_END
}

const REVIEW_DISCOUNT_RATE = 0.1

// Input ceilings. A booking longer than two months or an image bigger than this
// is a malformed or hostile request, not a customer.
const MAX_DURATION_HOURS = 24 * 62
const MAX_IMAGE_CHARS = 4 * 1024 * 1024
const MAX_TEXT_LEN = 500

function calcPriceServer(group, durationHours) {
  const t = PRICE_TABLES[group] || PRICE_TABLES.A
  if (durationHours <= 6) return t.hourly6
  const days = Math.ceil(durationHours / 24)
  if (days <= 7) return t['day' + days]
  return t.day7 + (days - 7) * (EXTRA_DAY_RATE[group] || EXTRA_DAY_RATE.A)
}

function getAdminPin() {
  // Deliberately no fallback. An unset property must lock admin actions out
  // rather than hand every visitor a default PIN — the public /api/sheets proxy
  // forwards any action, so this string is the only gate in front of them.
  return PropertiesService.getScriptProperties().getProperty('ADMIN_PIN') || null
}

// Returns an error object to hand straight back, or null when the PIN is good.
function checkPin(pin) {
  const real = getAdminPin()
  if (!real) return { error: 'ระบบยังไม่ได้ตั้งรหัสแอดมิน' }
  if (String(pin || '') !== String(real)) return { error: 'Invalid PIN' }
  return null
}

// One-shot bootstrap so the very first PIN can be set on a script that has none.
// Closes itself permanently the moment a PIN exists.
function bootstrapAdminPin(newPin) {
  const props = PropertiesService.getScriptProperties()
  if (props.getProperty('ADMIN_PIN')) return { error: 'ตั้งรหัสไว้แล้ว ใช้ setAdminPin แทน' }
  if (!newPin || String(newPin).length < 4) return { error: 'รหัสต้องยาวอย่างน้อย 4 ตัว' }
  props.setProperty('ADMIN_PIN', String(newPin))
  return { success: true }
}

function setAdminPin(pin, newPin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  if (!newPin || String(newPin).length < 4) return { error: 'รหัสต้องยาวอย่างน้อย 4 ตัว' }
  PropertiesService.getScriptProperties().setProperty('ADMIN_PIN', String(newPin))
  return { success: true }
}

// Names of the Script Properties that are set, for checking configuration
// without ever handing back a value.
function listConfigKeys(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  return { keys: PropertiesService.getScriptProperties().getKeys().sort() }
}

// Documents uploaded before the private-by-default change are still shared
// ANYONE_WITH_LINK, so the Drive URL on an old booking row opens a photograph of
// someone's ID card for anybody holding it. Walks the rows, reports what it
// finds, and — only when `apply` is true — locks each one down.
//
// Runs in slices because Apps Script stops an execution at six minutes and Drive
// calls are slow: pass the returned `nextStart` back to continue.
function migrateDocumentSharing(pin, apply, start, limit) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet || sheet.getLastRow() < 2) return { checked: 0, files: [], done: true }

  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
  const iId = header.indexOf('booking_id')
  const cols = [header.indexOf('id_card_url'), header.indexOf('ig_profile_url')]

  const first = Math.max(2, Number(start) || 2)
  const batch = Math.max(1, Math.min(Number(limit) || 40, 200))
  const lastRow = sheet.getLastRow()
  if (first > lastRow) return { checked: 0, files: [], done: true }

  const rows = sheet.getRange(first, 1, Math.min(batch, lastRow - first + 1), header.length).getValues()

  const out = { checked: 0, public: 0, changed: 0, alreadyPrivate: 0, missing: 0, files: [] }
  for (var r = 0; r < rows.length; r++) {
    for (var c = 0; c < cols.length; c++) {
      if (cols[c] < 0) continue
      const url = String(rows[r][cols[c]] || '')
      const m = url.match(/\/d\/([A-Za-z0-9_-]+)/)
      if (!m) continue
      out.checked++
      try {
        const file = DriveApp.getFileById(m[1])
        const access = file.getSharingAccess()
        const isPublic = access === DriveApp.Access.ANYONE ||
                         access === DriveApp.Access.ANYONE_WITH_LINK
        if (!isPublic) { out.alreadyPrivate++; continue }
        out.public++
        if (apply) {
          file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.VIEW)
          out.changed++
        }
        out.files.push({ booking: String(rows[r][iId]), fileId: m[1] })
      } catch (e) {
        out.missing++
      }
    }
  }

  const nextStart = first + rows.length
  out.done = nextStart > lastRow
  out.nextStart = nextStart
  out.scannedRows = first + '-' + (nextStart - 1)
  return out
}

// Unguessable per-booking secret. The booking ID is sequential and public, so it
// is the token — never the ID — that authorises seeing a customer's own details.
function generateAccessToken() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 40)
}

// Everything the customer's own receipt page needs, and nothing more. The name
// is on the re-shown slip (token holders only — never the public list). Phone,
// IG, document links, admin notes and coupon codes stay admin-only on purpose.
const CUSTOMER_BOOKING_FIELDS = [
  'booking_id', 'created_at', 'camera_id', 'camera_name', 'customer_name',
  'pickup_datetime', 'return_datetime', 'duration_hours',
  'price', 'delivery_fee', 'total_amount', 'discount_amount',
  'pickup_type', 'pickup_address', 'return_type', 'return_address',
  'rental_area', 'shipping_address', 'shipping_subdistrict',
  'shipping_district', 'shipping_province', 'shipping_postal_code',
  'payment_status', 'booking_status', 'returned_at',
]

// What an old link with no token, or a wrong token, may still see: enough to
// check "is my booking confirmed yet", with no personal data attached.
const PUBLIC_BOOKING_FIELDS = [
  'booking_id', 'camera_id', 'camera_name', 'pickup_datetime', 'return_datetime',
  'duration_hours', 'total_amount', 'rental_area',
  'payment_status', 'booking_status', 'returned_at',
]

// Rejects a booking request before it can take a lock, upload anything, or write
// a row. The date checks matter beyond this request: a row whose dates don't
// parse makes readBookingSlotsAll throw on toISOString(), which takes down the
// calendar, createBooking and the LINE queue commands for everyone at once.
function validateBookingInput(data) {
  const errors = []

  if (!CAMERA_NAMES[data.cameraId]) errors.push('ไม่รู้จักกล้องรุ่นนี้')

  const area = data.rentalArea || 'local'
  if (area !== 'local' && area !== 'provincial') errors.push('พื้นที่เช่าไม่ถูกต้อง')

  const pickup = new Date(data.pickupDatetime)
  const ret = new Date(data.returnDatetime)
  if (isNaN(pickup.getTime())) errors.push('วันรับไม่ถูกต้อง')
  if (isNaN(ret.getTime())) errors.push('วันคืนไม่ถูกต้อง')
  if (!isNaN(pickup.getTime()) && !isNaN(ret.getTime())) {
    if (ret.getTime() <= pickup.getTime()) errors.push('วันคืนต้องอยู่หลังวันรับ')
    if ((ret.getTime() - pickup.getTime()) / 3600000 > MAX_DURATION_HOURS) {
      errors.push('ระยะเวลาเช่ายาวเกินที่ระบบรองรับ')
    }
    // The browser enforces this too, but an old tab or a direct POST must not
    // be able to book (and be charged for) a delivery the shop can't make.
    if (area === 'local') {
      const hours = DELIVERY_FIRST_HOUR + ':00–' + DELIVERY_LAST_HOUR + ':00 น.'
      if (data.pickupType === 'delivery' && !isDeliveryTimeServer(pickup)) {
        errors.push('Delivery ส่งได้เฉพาะ ' + hours)
      }
      if (data.returnType === 'delivery' && !isDeliveryTimeServer(ret)) {
        errors.push('ให้ร้านรับคืนได้เฉพาะ ' + hours)
      }
      if ((data.pickupType === 'delivery' && isDeliveryPausedServer(pickup)) ||
          (data.returnType === 'delivery' && isDeliveryPausedServer(ret))) {
        errors.push('งดบริการส่ง-รับถึงที่ วันที่ ' + DELIVERY_PAUSE_LABEL + ' กรุณาเลือกรับ-คืนเองที่ร้าน')
      }
    }
  }

  const name = String(data.customerName == null ? '' : data.customerName).trim()
  if (name.length < 2 || name.length > 120) errors.push('กรุณากรอกชื่อ-นามสกุลให้ถูกต้อง')

  const phone = String(data.customerPhone == null ? '' : data.customerPhone).replace(/[^0-9]/g, '')
  if (phone.length < 9 || phone.length > 10) errors.push('เบอร์โทรไม่ถูกต้อง')

  // The shop matches the slip to the chat by this name, so it's required. The
  // channel is checked only when sent: a tab opened before the IG/LINE choice
  // existed doesn't send one, and shouldn't be locked out of booking.
  if (!String(data.customerIG || '').trim()) errors.push('กรุณากรอกชื่อ IG หรือ LINE ที่ใช้ทักร้าน')
  if (data.contactChannel && data.contactChannel !== 'ig' && data.contactChannel !== 'line') {
    errors.push('ช่องทางติดต่อไม่ถูกต้อง')
  }

  if (area === 'provincial') {
    const required = [
      ['shippingAddress', 'ที่อยู่จัดส่ง'], ['shippingSubdistrict', 'ตำบล/แขวง'],
      ['shippingDistrict', 'อำเภอ/เขต'], ['shippingProvince', 'จังหวัด'],
    ]
    for (var i = 0; i < required.length; i++) {
      if (!String(data[required[i][0]] || '').trim()) errors.push('กรุณากรอก' + required[i][1])
    }
    if (String(data.shippingPostalCode || '').replace(/[^0-9]/g, '').length !== 5) {
      errors.push('รหัสไปรษณีย์ไม่ถูกต้อง')
    }
  }

  const textFields = ['pickupAddress', 'returnAddress', 'shippingAddress', 'customerIG',
                      'shippingSubdistrict', 'shippingDistrict', 'shippingProvince']
  for (var j = 0; j < textFields.length; j++) {
    if (String(data[textFields[j]] || '').length > MAX_TEXT_LEN) errors.push('ข้อมูลบางช่องยาวเกินกำหนด')
  }

  for (var k = 0, imgs = ['idCardImage', 'igProfileImage']; k < imgs.length; k++) {
    const img = data[imgs[k]]
    if (img && String(img).length > MAX_IMAGE_CHARS) errors.push('ไฟล์รูปใหญ่เกินไป')
  }

  return errors
}

// Server-authoritative money. Never reads price/deliveryFee/totalAmount off the
// request — a client that sends its own total can otherwise store any number.
function quoteBooking(data, durationHours) {
  const price = calcPriceServer(CAMERA_GROUP[data.cameraId], durationHours)
  const deliveryFee = data.rentalArea === 'provincial'
    ? PROVINCIAL_SHIPPING_FEE
    : ((data.pickupType === 'delivery' ? LOCAL_DELIVERY_FEE : 0) +
       (data.returnType === 'delivery' ? LOCAL_DELIVERY_FEE : 0))
  return { price: price, deliveryFee: deliveryFee }
}

// ── Spreadsheet helper ───────────────────────────────────────

function getSpreadsheet() {
  const props = PropertiesService.getScriptProperties()
  let ssId = props.getProperty('SPREADSHEET_ID')
  if (ssId) {
    // Never fall through to create() here: one Google hiccup would then point
    // the shop at a brand-new empty sheet and every booking would "vanish".
    try { return SpreadsheetApp.openById(ssId) } catch (e) { Utilities.sleep(800) }
    try { return SpreadsheetApp.openById(ssId) } catch (e) {
      Logger.log('openById failed: ' + e.message)
      throw new Error('เปิดชีทข้อมูลไม่ได้ชั่วคราว กรุณาลองใหม่')
    }
  }
  const ss = SpreadsheetApp.create('MIWVIE SHOP — Bookings')
  props.setProperty('SPREADSHEET_ID', ss.getId())
  return ss
}

// Typed text on its way into a cell. Sheets would turn "12/5" (a house number)
// into a date and run "=..." as a formula; a leading apostrophe keeps it text
// and isn't part of the value read back.
function cellText_(value) {
  const s = String(value == null ? '' : value).trim()
  return /^[=+]/.test(s) || /^\d[\d\s\/\-.:,]*$/.test(s) ? "'" + s : s
}

// ── Entry points ────────────────────────────────────────────

function doGet(e) {
  try {
    const result = handleGet(e.parameter)
    return json(result)
  } catch (err) {
    return json({ error: err.message })
  }
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}')
    const result = handlePost(body)
    return json(result)
  } catch (err) {
    return json({ error: err.message })
  }
}

function json(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON)
}

// ── GET handlers ────────────────────────────────────────────

function handleGet(p) {
  switch (p.action) {
    case 'setup':              return setupSheets()
    case 'getAvailability':    return getAvailability(p.camera, p.month, p.from)
    case 'getAllAvailability':  return getAllAvailability(p.month)
    case 'getPublicAvailability': return getPublicAvailability()
    case 'getBooking':         return getBookingById(p.id, p.token)
    case 'validateDiscountCode': return validateDiscountCode(p.code)
    case 'getUpcomingQueue':    return getUpcomingQueue(p.pin)
    default: return { error: 'Unknown action: ' + p.action }
  }
}

// ── POST handlers ───────────────────────────────────────────

// Writes that change what the admin list shows. After one succeeds the data
// version moves, so open admin phones know to reload (getAdminVersion).
const DATA_WRITE_ACTIONS = {
  createBooking: 1, attachImages: 1, updateBookingStatus: 1, updateAdminNotes: 1,
  deleteBooking: 1, blockDates: 1, deleteBlockedSlot: 1, generateDiscountCode: 1,
  markMessageSent: 1, linkLine: 1, addExpense: 1, deleteExpense: 1, releaseQueue: 1,
  addIncome: 1, deleteIncome: 1,
}

function handlePost(body) {
  const result = handlePostAction(body)
  if (DATA_WRITE_ACTIONS[body.action] && result && !result.error) bumpDataVersion_()
  return result
}

function bumpDataVersion_() {
  PropertiesService.getScriptProperties().setProperty('DATA_VERSION', String(Date.now()))
}

// Cheap poll for admin phones: one property read instead of the whole sheet.
function getAdminVersion(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  return { version: PropertiesService.getScriptProperties().getProperty('DATA_VERSION') || '0' }
}

// Every admin write takes the same script lock createBooking uses, so two
// phones (or a phone and a customer booking) can't interleave row edits.
function withScriptLock_(fn) {
  const lock = LockService.getScriptLock()
  try {
    lock.waitLock(20000)
  } catch (e) {
    return { error: 'ระบบกำลังยุ่ง กรุณาลองอีกครั้ง' }
  }
  try {
    return fn()
  } finally {
    lock.releaseLock()
  }
}

function handlePostAction(body) {
  switch (body.action) {
    case 'createBooking':        return createBooking(body)
    case 'getBooking':           return getBookingById(body.id, body.token)
    case 'attachImages':         return attachImages(body.bookingId, body.idCardImage, body.igProfileImage, body.token)
    case 'getAdminBookings':     return getAdminBookings(body.pin)
    case 'updateBookingStatus':  return updateBookingStatus(body.bookingId, body.status, body.pin, body.expectedStatus)
    case 'getAdminVersion':      return getAdminVersion(body.pin)
    case 'updateAdminNotes':     return updateAdminNotes(body.bookingId, body.notes, body.pin)
    case 'markMessageSent':    return markMessageSent(body.pin, body.bookingId, body.templateId, body.sent)
    case 'deleteBooking':        return deleteBooking(body.bookingId, body.pin)
    case 'releaseQueue':         return releaseQueue(body.bookingId, body.at, body.pin)
    case 'blockDates':           return blockDates(body.cameraId, body.start, body.end, body.reason, body.pin, body.quantity, body.requestKey, body.mode)
    case 'listBlockedSlots':     return listBlockedSlots(body.pin)
    case 'deleteBlockedSlot':    return deleteBlockedSlot(body.id, body.pin)
    case 'generateDiscountCode': return generateDiscountCode(body.bookingId, body.pin)
    case 'listDiscountCodes':    return listDiscountCodes(body.pin)
    case 'listExpenses':         return listExpenses(body.pin)
    case 'addExpense':           return addExpense(body)
    case 'deleteExpense':        return deleteExpense(body.id, body.pin)
    case 'listIncome':           return listIncome(body.pin)
    case 'addIncome':            return addIncome(body)
    case 'deleteIncome':         return deleteIncome(body.id, body.pin)
    case 'getDayQueue':          return getDayQueue(body.pin, body.date)
    case 'getUpcomingQueue':     return getUpcomingQueue(body.pin)
    case 'lineReply':            return lineReply(body.pin, body.replyToken, body.text, body.texts)
    case 'linePush':             return linePush(body.pin, body.text, body.texts)
    case 'linkLine':             return linkLine(body.pin, body.bookingId, body.token, body.lineUserId, body.siteUrl)
    case 'bootstrapAdminPin':    return bootstrapAdminPin(body.newPin)
    case 'setAdminPin':          return setAdminPin(body.pin, body.newPin)
    case 'getCorruptRows':       return getCorruptRows(body.pin)
    case 'listConfigKeys':       return listConfigKeys(body.pin)
    case 'listTriggers':         return listTriggers(body.pin)
    case 'deleteTriggersFor':    return deleteTriggersFor(body.pin, body.handler)
    case 'migrateDocumentSharing':
      return migrateDocumentSharing(body.pin, body.apply === true, body.start, body.limit)
    default: return { error: 'Unknown action: ' + body.action }
  }
}

// ── Setup ───────────────────────────────────────────────────

function setupSheets() {
  const ss = getSpreadsheet()

  if (!ss.getSheetByName('bookings')) {
    const s = ss.insertSheet('bookings')
    s.getRange(1, 1, 1, BOOKING_HEADERS.length).setValues([BOOKING_HEADERS])
      .setBackground('#d4a227').setFontColor('#ffffff').setFontWeight('bold')
    s.setFrozenRows(1)
    s.setColumnWidth(1, 160)
    s.setColumnWidth(5, 180)
    s.setColumnWidth(6, 180)
    const sheet1 = ss.getSheetByName('Sheet1')
    if (sheet1) ss.deleteSheet(sheet1)
  } else {
    ensureColumns(ss.getSheetByName('bookings'), BOOKING_HEADERS)
  }

  if (!ss.getSheetByName('blocked_slots')) {
    const s = ss.insertSheet('blocked_slots')
    s.getRange(1, 1, 1, BLOCKED_HEADERS.length).setValues([BLOCKED_HEADERS])
      .setBackground('#374151').setFontColor('#ffffff').setFontWeight('bold')
    s.setFrozenRows(1)
  }

  if (!ss.getSheetByName('discount_codes')) {
    const s = ss.insertSheet('discount_codes')
    s.getRange(1, 1, 1, DISCOUNT_HEADERS.length).setValues([DISCOUNT_HEADERS])
      .setBackground('#b8860b').setFontColor('#ffffff').setFontWeight('bold')
    s.setFrozenRows(1)
    s.setColumnWidth(1, 140)
    s.setColumnWidth(2, 160)
  }

  const props = PropertiesService.getScriptProperties()
  let folderId = props.getProperty('DRIVE_FOLDER_ID')
  if (!folderId) {
    const folder = DriveApp.createFolder('MIWVIE SHOP Documents')
    folderId = folder.getId()
    props.setProperty('DRIVE_FOLDER_ID', folderId)
  }

  return {
    success: true,
    message: 'Setup complete!',
    spreadsheetId: ss.getId(),
    spreadsheetUrl: ss.getUrl()
  }
}

// ── Availability ─────────────────────────────────────────────

// Keep a local booking off the market for one extra hour AFTER its return, to
// charge the battery. Only the tail is padded: padding both sides would make
// two bookings on the same unit with exactly a 1hr gap look like they overlap,
// so they'd wrongly use up two units. New bookings get the same tail padding
// (see createBooking and the client's selectionConflict), so the 1hr gap holds
// no matter which of two adjacent bookings was created first.
const BATTERY_CHARGE_BUFFER_MS = 60 * 60 * 1000

// Raw readers — each hits its sheet exactly once, no matter how many camera
// models are being checked. Used directly by getAvailability/getAllAvailability
// below and by createBooking's own capacity check, so every caller always
// sees a live read (no caching involved anywhere).

function readBookingSlotsAll(month) {
  const sheet = getSpreadsheet().getSheetByName('bookings')
  const result = []
  if (!sheet || sheet.getLastRow() < 2) return result

  const data = sheet.getDataRange().getValues()
  const h = data[0]
  const iCamera = h.indexOf('camera_id')
  const iPickup = h.indexOf('pickup_datetime')
  const iReturn = h.indexOf('return_datetime')
  const iId = h.indexOf('booking_id')
  const iStatus = h.indexOf('booking_status')
  const iArea = h.indexOf('rental_area')
  const iReturnedAt = h.indexOf('returned_at')
  const iReleased = h.indexOf('queue_released_at')
  // Without the ID column every row would be skipped and the shop would look
  // empty, so createBooking would accept anything. Refuse instead.
  if (iId < 0 || iCamera < 0 || iPickup < 0 || iReturn < 0 || iStatus < 0) {
    throw new Error('หัวตาราง bookings ไม่ครบ (booking_id/camera_id/pickup/return/status) — ระบบหยุดรับจองไว้ก่อน')
  }

  const [mYear, mMonth] = month ? month.split('-').map(Number) : [0, 0]
  const monthStart = mYear ? new Date(mYear, mMonth - 1, 1) : null
  const monthEnd = mYear ? new Date(mYear, mMonth, 1) : null

  for (let i = 1; i < data.length; i++) {
    const row = data[i]
    if (!row[iId]) continue
    if (row[iStatus] === 'cancelled') continue

    // Buffer pads both sides so the gap holds regardless of which booking was
    // created first — only affects availability checks, not the stored times.
    // Provincial rentals ship both ways, so they need a much bigger buffer.
    const isProvincial = iArea >= 0 && row[iArea] === 'provincial'
    const buffer = isProvincial ? PROVINCIAL_SHIP_BUFFER_MS : BATTERY_CHARGE_BUFFER_MS
    const returnedAtRaw = iReturnedAt >= 0 ? row[iReturnedAt] : ''

    let pickup, ret
    if (isProvincial && row[iStatus] === 'returned' && returnedAtRaw) {
      // Provincial unit is physically back at the shop — both ship legs are done.
      // Collapse the whole window to a 1hr battery-charge gap from the actual
      // return moment, so the queue frees up right away instead of waiting out
      // the 3-day tail (and the ship-out reservation on the front is moot too).
      pickup = new Date(row[iPickup]) // keep the original start so past months still bucket right
      ret = new Date(new Date(returnedAtRaw).getTime() + BATTERY_CHARGE_BUFFER_MS)
      if (ret < pickup) pickup = ret // returned before the delivered date (shipped early) — collapse
    } else {
      // Head of the queue: reserve the ship-out leg before the start day for
      // provincial. Local needs no head padding (the 1hr charge gap sits on
      // the tail of whichever booking comes first).
      pickup = new Date(new Date(row[iPickup]).getTime() - (isProvincial ? buffer : 0))
      // Tail: return time + the same buffer. Provincial rows that predate the
      // returned_at column fall back to this too.
      ret = new Date(new Date(row[iReturn]).getTime() + buffer)
    }

    // "ปล่อยคิว": the admin marked a returned unit free from a set moment
    const releasedRaw = iReleased >= 0 && row[iStatus] === 'returned' ? row[iReleased] : ''
    if (releasedRaw) {
      const rel = new Date(releasedRaw)
      if (!isNaN(rel.getTime()) && rel < ret) {
        ret = rel
        if (ret < pickup) pickup = ret
      }
    }

    // A row whose dates don't parse would throw on toISOString() below and take
    // out the calendar, createBooking and the LINE queue commands all at once.
    // Validation now stops such rows at the door, but older rows may already be
    // on the sheet: skip them and let getCorruptRows() report them to the admin.
    if (isNaN(pickup.getTime()) || isNaN(ret.getTime())) continue

    if (monthStart && (ret <= monthStart || pickup >= monthEnd)) continue

    result.push({
      cameraId: row[iCamera],
      pickupDatetime: pickup.toISOString(),
      returnDatetime: ret.toISOString(),
      bookingId: row[iId],
    })
  }
  return result
}

function readBlockedSlotsAll() {
  const blocked = getSpreadsheet().getSheetByName('blocked_slots')
  const result = []
  if (!blocked || blocked.getLastRow() < 2) return result

  const bData = blocked.getDataRange().getValues()
  const bh = bData[0]
  const biCamera = bh.indexOf('camera_id')
  const biStart = bh.indexOf('start_datetime')
  const biEnd = bh.indexOf('end_datetime')
  const biQuantity = bh.indexOf('quantity')
  const biMode = bh.indexOf('mode')

  for (let i = 1; i < bData.length; i++) {
    const row = bData[i]
    if (!row[0]) continue
    // A block whose dates don't parse would throw on toISOString() and take
    // down every customer's calendar and booking. Skip it instead.
    const bStart = new Date(row[biStart])
    const bEnd = new Date(row[biEnd])
    if (isNaN(bStart.getTime()) || isNaN(bEnd.getTime())) continue
    const rawMode = biMode >= 0 ? String(row[biMode] || '').trim() : ''
    const mode = BLOCK_MODES[rawMode] ? rawMode : 'hold'
    result.push({
      cameraId: row[biCamera], // a specific model id, or 'ALL'
      pickupDatetime: bStart.toISOString(),
      returnDatetime: bEnd.toISOString(),
      // Must be UNIQUE: the booking page merges slots from every fetch and
      // de-dupes on this id, so a shared literal like 'blocked' made every block
      // after the first one silently vanish from the customer's calendar.
      bookingId: String(row[0]),
      // Closures hold no unit: keep their 0. Older hold rows predate the
      // quantity column and default to 1 unit blocked.
      quantity: mode !== 'hold' ? 0 : biQuantity >= 0 ? (Number(row[biQuantity]) || 1) : 1,
      mode: mode,
    })
  }
  return result
}

// Blocks that take units off the market — the only ones capacity counts.
function holdBlocks(blocks) {
  return blocks.filter(function (b) { return b.mode === 'hold' })
}

// Closures ('closed' / 'nopickup') as plain {cameraId, start, end, mode} in ms,
// the shape handoverError() takes.
function closureBlocks(blocks) {
  return blocks.filter(function (b) { return b.mode !== 'hold' }).map(function (b) {
    return {
      cameraId: b.cameraId, start: new Date(b.pickupDatetime).getTime(),
      end: new Date(b.returnDatetime).getTime(), mode: b.mode, id: b.bookingId,
    }
  })
}

// ── Closure rules (pure; mirrored exactly in src/lib/closures.ts) ──
// Half-open: reopening exactly at `end` is allowed.
function closureInside_(t, c) {
  return t >= c.start && t < c.end
}

// '' when the handover times are fine, else a Thai reason. Local: no pickup
// inside any closure, no return inside a 'closed' one. Provincial: the shop
// must be able to post the parcel on some day of [pickup − 3d, pickup − 1d);
// returns come back by parcel, so they aren't checked.
function handoverError(closures, cameraId, area, pickupMs, returnMs) {
  const DAY = 24 * 60 * 60 * 1000
  const mine = closures.filter(function (c) { return c.cameraId === 'ALL' || c.cameraId === cameraId })
  if (!mine.length) return ''
  if (area === 'provincial') {
    const ws = pickupMs - PROVINCIAL_SHIP_LEAD_DAYS * DAY
    const we = pickupMs - DAY
    const list = mine.filter(function (c) { return c.end > ws && c.start < we })
      .sort(function (a, b) { return a.start - b.start })
    let cur = ws
    for (let i = 0; i < list.length; i++) {
      if (list[i].start > cur) break
      if (list[i].end > cur) cur = list[i].end
    }
    return cur >= we ? 'ร้านปิดช่วงส่งพัสดุ กรุณาเลือกวันอื่น' : ''
  }
  for (let i = 0; i < mine.length; i++) {
    if (closureInside_(pickupMs, mine[i])) return 'ร้านปิดช่วงเวลารับ กรุณาเลือกเวลาอื่น'
  }
  for (let i = 0; i < mine.length; i++) {
    if (mine[i].mode === 'closed' && closureInside_(returnMs, mine[i])) return 'ร้านปิดช่วงเวลาคืน กรุณาเลือกเวลาอื่น'
  }
  return ''
}

function slotsForCamera(cameraId, bookingSlots, blockedSlots) {
  return bookingSlots
    .filter((s) => s.cameraId === cameraId)
    .concat(
      blockedSlots
        .filter((s) => s.cameraId === cameraId || s.cameraId === 'ALL')
        // An 'ALL' block is re-emitted once per camera — suffix the id so the two
        // copies stay distinct in the client's de-dupe map.
        .map((s) => Object.assign({}, s, { cameraId: cameraId, bookingId: s.bookingId + '@' + cameraId }))
    )
}

// `from` (ISO) drops slots that ended before it — the booking page only needs
// what can still clash with a new booking, not the shop's whole history.
// Public queue reads must not reveal booking numbers (MIW-yyyyMMdd-NNN gives
// away how many bookings a day gets). The client only uses the id to de-dupe
// slots between fetches, so a stable opaque token works the same.
function publicSlotId_(id) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, 'miwvie-slot:' + String(id))
  return Utilities.base64EncodeWebSafe(bytes).slice(0, 12)
}
function anonymiseSlots_(slots) {
  return slots.map(function (s) {
    return { cameraId: s.cameraId, pickupDatetime: s.pickupDatetime, returnDatetime: s.returnDatetime,
      bookingId: publicSlotId_(s.bookingId), quantity: s.quantity }
  })
}

// Closures go in `closed`, NEVER in `slots`: older booking pages count every
// slot as a held unit and would show the shop's day off as fully booked.
function getAvailability(cameraId, month, from) {
  const blocks = readBlockedSlotsAll()
  let slots = slotsForCamera(cameraId, readBookingSlotsAll(month), holdBlocks(blocks))
  let closures = closureBlocks(blocks).filter(function (c) { return c.cameraId === 'ALL' || c.cameraId === cameraId })
  const fromDate = from ? new Date(from) : null
  if (fromDate && !isNaN(fromDate.getTime())) {
    slots = slots.filter((s) => new Date(s.returnDatetime) > fromDate)
    closures = closures.filter(function (c) { return c.end > fromDate.getTime() })
  }
  return {
    slots: anonymiseSlots_(slots),
    closed: closures.map(function (c) {
      return { id: publicSlotId_(c.id), cameraId: c.cameraId, start: new Date(c.start).toISOString(),
        end: new Date(c.end).toISOString(), mode: c.mode }
    }),
  }
}

function getAllAvailability(month) {
  const bookingSlots = readBookingSlotsAll(month)
  const blockedSlots = holdBlocks(readBlockedSlotsAll())
  const cameras = {}
  Object.keys(CAMERA_NAMES).forEach((id) => {
    cameras[id] = anonymiseSlots_(slotsForCamera(id, bookingSlots, blockedSlots))
  })
  return { cameras }
}

// Homepage "เช็กคิวว่าง": only how many units of each model are in use over the
// next PUBLIC_DAYS, as a step function — no booking ids, no customer data, no
// local/provincial split. Times are rounded outward to 30 min so the homepage
// can never call a slot free that the booking check would refuse.
const PUBLIC_DAYS = 90
function getPublicAvailability() {
  const HALF_HOUR = 30 * 60 * 1000
  const from = startOfTodayBangkok().getTime()
  const to = from + PUBLIC_DAYS * 24 * 60 * 60 * 1000
  const down = function (t) { return Math.floor(t / HALF_HOUR) * HALF_HOUR }
  const up = function (t) { return Math.ceil(t / HALF_HOUR) * HALF_HOUR }
  const bookingSlots = readBookingSlotsAll(null)
  const allBlocks = readBlockedSlotsAll()
  const blocks = holdBlocks(allBlocks)

  // Whole-shop 'closed' closures, so the page can say "ร้านหยุด"; `closures`
  // carries every closure (any model, both modes) for the handover rules.
  const closed = []
  const closures = []
  closureBlocks(allBlocks).forEach(function (c) {
    const s = down(c.start)
    const e = up(c.end)
    if (!(e > from && s < to)) return
    closures.push({ cam: c.cameraId, s: s, e: e, mode: c.mode })
    if (c.cameraId === 'ALL' && c.mode === 'closed') closed.push([Math.max(s, from), Math.min(e, to)])
  })

  const cameras = {}
  Object.keys(CAMERA_QUANTITY).forEach(function (id) {
    const units = CAMERA_QUANTITY[id]
    const events = []
    const add = function (startIso, endIso, weight) {
      const s = Math.max(down(new Date(startIso).getTime()), from)
      const e = Math.min(up(new Date(endIso).getTime()), to)
      if (!(e > s)) return
      events.push([s, weight], [e, -weight])
    }
    bookingSlots.forEach(function (b) { if (b.cameraId === id) add(b.pickupDatetime, b.returnDatetime, 1) })
    blocks.forEach(function (b) {
      if (b.cameraId !== id && b.cameraId !== 'ALL') return
      add(b.pickupDatetime, b.returnDatetime, b.cameraId === 'ALL' ? units : Math.min(b.quantity || 1, units))
    })
    events.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1] })
    // [[time, units in use from this time on], ...] starting at `from`
    const steps = [[from, 0]]
    let level = 0
    events.forEach(function (ev) {
      level += ev[1]
      const last = steps[steps.length - 1]
      if (last[0] === ev[0]) last[1] = level
      else if (last[1] !== level) steps.push([ev[0], level])
    })
    cameras[id] = { units: units, steps: steps }
  })
  return { from: from, to: to, generatedAt: Date.now(), cameras: cameras, closed: closed, closures: closures }
}

// ── Create booking ───────────────────────────────────────────

// Midnight (00:00) of "today" in Bangkok, as a Date. The booking calendar sends
// start days at 00:00, so provincial lead-time checks must anchor here rather
// than to the current clock time.
function startOfTodayBangkok() {
  return new Date(Utilities.formatDate(new Date(), 'Asia/Bangkok', "yyyy-MM-dd'T'00:00:00+07:00"))
}

function createBooking(data) {
  const ss = getSpreadsheet()
  const sheet = ss.getSheetByName('bookings')
  if (!sheet) return { error: 'Run setup first via ?action=setup' }

  // Shape and sanity first: nothing below this point should ever see a value
  // that could not have come from the real booking form.
  const problems = validateBookingInput(data)
  if (problems.length) return { error: problems[0], errors: problems }

  const isProvincial = data.rentalArea === 'provincial'
  const pickupDate = new Date(data.pickupDatetime)
  const returnDate = new Date(data.returnDatetime)

  // Derived, not trusted. The form always sends a duration matching the window
  // it picked, but pricing keys off this number so it must come from the dates.
  const durationHours = Math.round((returnDate.getTime() - pickupDate.getTime()) / 3600000)

  if (isProvincial && durationHours < MIN_PROVINCIAL_DURATION_HOURS) {
    return { error: 'เช่าต่างจังหวัดขั้นต่ำ 3 วัน' }
  }
  if (isProvincial) {
    // Compare against the START of today (Bangkok), not Date.now(): the calendar
    // sends a 00:00 start day, so anchoring to the current clock time would
    // reject the very first day the picker offers on every booking made after
    // midnight. Keep this in lock-step with DayRangePicker's earliestStart.
    const earliest = startOfTodayBangkok().getTime()
      + PROVINCIAL_SHIP_LEAD_DAYS * 24 * 60 * 60 * 1000
    if (pickupDate.getTime() < earliest) {
      return { error: 'เช่าต่างจังหวัดต้องจองล่วงหน้าอย่างน้อย 3 วัน เผื่อเวลาส่งพัสดุ' }
    }
  }

  ensureColumns(sheet, BOOKING_HEADERS)

  const quote = quoteBooking(data, durationHours)
  const requestKey = String(data.requestKey || '').slice(0, 64)

  // The two Drive uploads used to run here, inside the booking request, and cost
  // ~8s of the ~12s the customer spent staring at a spinner — long enough that a
  // mobile connection would often drop before the response came back, showing
  // "Network error" for a booking that had in fact been written. The client now
  // books first and sends the images afterwards via `attachImages`, so this only
  // still runs for an older client that posts the images inline.
  const uploadKey = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyyMMdd-HHmmss') +
    '-' + String(data.customerPhone || '').slice(-4)
  const idCardUrl = data.idCardImage ? uploadImage(data.idCardImage, uploadKey + '_id') : ''
  const igUrl = data.igProfileImage ? uploadImage(data.igProfileImage, uploadKey + '_ig') : ''

  // Everything from the duplicate check through the row write must be atomic:
  // two people submitting for the last unit at the same instant would otherwise
  // both read "1 free" and both get written. Serialise with a script lock.
  const lock = LockService.getScriptLock()
  try {
    lock.waitLock(20000)
  } catch (e) {
    return { error: 'ระบบกำลังยุ่ง มีคนกำลังจองพร้อมกัน กรุณาลองอีกครั้งใน 1-2 วินาที' }
  }

  let bookingId
  let accessToken
  let discountAmount = 0
  let totalAmount = 0
  try {
    const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]

    // Idempotency. A reply that never reached the browser used to leave the
    // customer with an error and a booking they could not see, so they booked
    // again — and on a single-unit camera the retry was then refused as "full"
    // by their own first booking. Replaying the same key returns the original.
    if (requestKey) {
      const existing = findBookingByRequestKey(sheet, header, requestKey)
      if (existing) {
        return {
          success: true,
          bookingId: existing.bookingId,
          accessToken: existing.accessToken,
          price: existing.price,
          totalAmount: existing.totalAmount,
          replayed: true,
        }
      }
    }

    // Validate the coupon inside the lock and consume it in the same critical
    // section as the write, so two people cannot both spend a single-use code.
    if (data.discountCode) {
      const validation = validateDiscountCode(data.discountCode)
      if (!validation.valid) {
        return { error: 'โค้ดส่วนลดไม่ถูกต้อง: ' + validation.error }
      }
      discountAmount = Math.floor(quote.price * REVIEW_DISCOUNT_RATE)
    }

    // Validate capacity: count concurrent overlapping bookings/blocks
    // (including admin blocks) against how many physical units this model has.
    // A provincial candidate also needs its own window padded — it independently
    // needs lead time to ship out before pickup and transit time after return,
    // on top of whatever buffer the neighboring booking already carries.
    // Always reads the live sheet (no cache) so the check can't miss a booking
    // that landed a moment earlier.
    const allBlocks = readBlockedSlotsAll()

    // Shop closures first: they hold no unit but forbid handing a camera over
    // (or taking one back) while the shop is shut.
    const closedErr = handoverError(closureBlocks(allBlocks), data.cameraId,
      isProvincial ? 'provincial' : 'local', pickupDate.getTime(), returnDate.getTime())
    if (closedErr) return { error: closedErr }

    const existingSlots = slotsForCamera(data.cameraId, readBookingSlotsAll(null), holdBlocks(allBlocks))
    // Local candidates carry the 1hr battery-charge tail, same as stored rows.
    const newPickup = new Date(pickupDate.getTime() - (isProvincial ? PROVINCIAL_SHIP_BUFFER_MS : 0))
    const newReturn = new Date(returnDate.getTime() + (isProvincial ? PROVINCIAL_SHIP_BUFFER_MS : BATTERY_CHARGE_BUFFER_MS))
    const quantity = CAMERA_QUANTITY[data.cameraId] || 1

    const events = []
    for (const slot of existingSlots) {
      const slotPickup = new Date(slot.pickupDatetime)
      const slotReturn = new Date(slot.returnDatetime)
      if (slotPickup < newReturn && slotReturn > newPickup) {
        // A booking always ties up exactly 1 unit; an admin block can cover more
        const w = slot.quantity || 1
        events.push({ t: Math.max(slotPickup.getTime(), newPickup.getTime()), delta: w })
        events.push({ t: Math.min(slotReturn.getTime(), newReturn.getTime()), delta: -w })
      }
    }
    events.sort((a, b) => a.t - b.t || a.delta - b.delta)
    let concurrent = 0
    for (const e of events) {
      concurrent += e.delta
      if (concurrent >= quantity) {
        return { error: 'กล้องรุ่นนี้ถูกจองเต็มจำนวนในช่วงเวลาที่เลือกแล้ว' }
      }
    }

    bookingId = generateBookingId()
    accessToken = generateAccessToken()
    const now = new Date().toISOString()

    // Money is recomputed here, never copied from the request: a client that
    // posts its own price/total could otherwise store any number it liked.
    totalAmount = quote.price - discountAmount + quote.deliveryFee

    // Write by header NAME, not by position — the live sheet has a stray unnamed
    // column, so a positional appendRow lands every field after it in the wrong
    // place. Map values onto whatever the actual header row says.
    const values = {
      booking_id: bookingId,
      created_at: now,
      camera_id: data.cameraId,
      camera_name: CAMERA_NAMES[data.cameraId] || data.cameraId,
      pickup_datetime: pickupDate.toISOString(),
      return_datetime: returnDate.toISOString(),
      duration_hours: durationHours,
      price: quote.price,
      delivery_fee: quote.deliveryFee,
      total_amount: totalAmount,
      pickup_type: data.pickupType === 'delivery' ? 'delivery' : 'self',
      pickup_address: cellText_(data.pickupAddress),
      return_type: data.returnType === 'delivery' ? 'delivery' : 'self',
      return_address: cellText_(data.returnAddress),
      customer_name: cellText_(data.customerName),
      customer_phone: String(data.customerPhone || '').trim(),
      customer_ig: cellText_(data.customerIG),
      contact_channel: data.contactChannel === 'line' ? 'line' : data.contactChannel === 'ig' ? 'ig' : '',
      id_card_url: idCardUrl,
      ig_profile_url: igUrl,
      payment_status: 'pending',
      booking_status: 'pending',
      admin_notes: '',
      discount_code: data.discountCode || '',
      discount_amount: discountAmount,
      rental_area: isProvincial ? 'provincial' : 'local',
      shipping_address: cellText_(data.shippingAddress),
      shipping_subdistrict: cellText_(data.shippingSubdistrict),
      shipping_district: cellText_(data.shippingDistrict),
      shipping_province: cellText_(data.shippingProvince),
      shipping_postal_code: String(data.shippingPostalCode || '').trim(),
      returned_at: '',
      access_token: accessToken,
      request_key: requestKey,
      paid_at: '',
      picked_up_at: '',
    }
    const rowArr = header.map(function (name) {
      return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : ''
    })
    const newRow = sheet.getLastRow() + 1
    // Store the phone as text, or Sheets turns 0812345678 into the number 812345678
    const phoneIdx = header.indexOf('customer_phone')
    if (phoneIdx >= 0) sheet.getRange(newRow, phoneIdx + 1).setNumberFormat('@')
    sheet.getRange(newRow, 1, 1, rowArr.length).setValues([rowArr])

    // Spend the coupon before the lock frees, so the booking and the code being
    // marked used cannot disagree if this execution dies a moment from now.
    if (data.discountCode && discountAmount > 0) {
      applyDiscountCode(data.discountCode, bookingId)
    }

    SpreadsheetApp.flush() // make sure the row is committed before the lock frees

    // Highlight pending row (booking_status column)
    const statusCol = header.indexOf('booking_status') + 1
    if (statusCol > 0) sheet.getRange(newRow, statusCol).setBackground('#fef3c7')
  } finally {
    lock.releaseLock()
  }

  // LINE notification — outside the lock, network call shouldn't block others.
  // Hand it the figures that were actually stored. The browser no longer sends
  // price or total (the server computes them), so reading them off `data` put
  // "💰 undefined ฿" in every new-booking message.
  sendLineNotify(bookingId, Object.assign({}, data, {
    price: quote.price,
    deliveryFee: quote.deliveryFee,
    totalAmount: totalAmount,
  }), discountAmount)

  // The slip's QR uses these, so the customer always pays the server's figure
  return { success: true, bookingId: bookingId, accessToken: accessToken, price: quote.price, totalAmount: totalAmount }
}

// Looks up a previous booking written under the same idempotency key.
function findBookingByRequestKey(sheet, header, requestKey) {
  const iKey = header.indexOf('request_key')
  const iId = header.indexOf('booking_id')
  const iToken = header.indexOf('access_token')
  const iPrice = header.indexOf('price')
  const iTotal = header.indexOf('total_amount')
  if (iKey < 0 || sheet.getLastRow() < 2) return null

  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, header.length).getValues()
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][iKey]) === String(requestKey)) {
      return {
        bookingId: String(rows[i][iId]),
        accessToken: iToken >= 0 ? String(rows[i][iToken] || '') : '',
        price: iPrice >= 0 && rows[i][iPrice] !== '' ? Number(rows[i][iPrice]) : undefined,
        totalAmount: iTotal >= 0 && rows[i][iTotal] !== '' ? Number(rows[i][iTotal]) : undefined,
      }
    }
  }
  return null
}

// Monotonic per-day sequence held in Script Properties, so an ID is never reused
// even if rows are later deleted (getLastRow-based numbering collided in prod).
// Callers hold the script lock, so the read-increment-write here is safe.
// Second leg of a booking: the ID card and IG profile shots, uploaded after the
// row already exists so the customer never waits on Drive. Called by the client
// straight after createBooking returns, and retried by it on failure.
//
// No PIN — the customer has to be able to call this. Two rules keep that safe:
// an empty cell is the only thing this will ever fill (a retry that arrives
// after a successful upload is a no-op, and nobody can swap out an existing
// document), and only a row created in the last half hour is eligible, so a
// leaked booking ID is not a way to attach anything later on.
function attachImages(bookingId, idCardImage, igProfileImage, token) {
  if (!bookingId) return { error: 'Missing bookingId' }

  for (var n = 0, imgs = [idCardImage, igProfileImage]; n < imgs.length; n++) {
    if (imgs[n] && String(imgs[n]).length > MAX_IMAGE_CHARS) return { error: 'ไฟล์รูปใหญ่เกินไป' }
    if (imgs[n] && !/^data:image\/(jpeg|jpg|png|webp);base64,/.test(String(imgs[n]))) {
      return { error: 'ไฟล์ต้องเป็นรูปภาพเท่านั้น' }
    }
  }

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet) return { error: 'Sheet not found' }

  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
  const idCol = header.indexOf('id_card_url') + 1
  const igCol = header.indexOf('ig_profile_url') + 1
  const createdCol = header.indexOf('created_at') + 1
  const phoneCol = header.indexOf('customer_phone') + 1
  const tokenCol = header.indexOf('access_token') + 1
  if (!idCol || !igCol) return { error: 'Columns missing' }

  const ids = sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), 1).getValues()
  let row = 0
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(bookingId)) { row = i + 2; break }
  }
  if (!row) return { error: 'Booking not found' }

  // The booking ID alone must not be enough to staple documents onto someone
  // else's rental — the token handed back by createBooking proves the caller is
  // the same person who just made this booking.
  if (tokenCol) {
    const stored = String(sheet.getRange(row, tokenCol).getValue() || '')
    if (!stored || !token || String(token) !== stored) return { error: 'ไม่มีสิทธิ์แนบรูปกับการจองนี้' }
  }

  const createdAt = createdCol ? new Date(sheet.getRange(row, createdCol).getValue()) : null
  if (createdAt && !isNaN(createdAt.getTime())) {
    if (Date.now() - createdAt.getTime() > 30 * 60 * 1000) {
      return { error: 'หมดเวลาแนบรูปแล้ว กรุณาส่งรูปให้ร้านทาง IG' }
    }
  }

  const uploadKey = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyyMMdd-HHmmss') +
    '-' + String(phoneCol ? sheet.getRange(row, phoneCol).getValue() : '').slice(-4)

  const result = { success: true }
  const legs = [
    { image: idCardImage,     col: idCol, suffix: '_id', key: 'idCardUrl' },
    { image: igProfileImage,  col: igCol, suffix: '_ig', key: 'igProfileUrl' },
  ]
  for (const leg of legs) {
    const cell = sheet.getRange(row, leg.col)
    const existing = String(cell.getValue() || '')
    if (existing) { result[leg.key] = existing; continue }   // already uploaded — retry is a no-op
    if (!leg.image) continue
    const url = uploadImage(leg.image, uploadKey + leg.suffix)
    if (!url) { result[leg.key] = ''; result.partial = true; continue }
    cell.setValue(url)
    result[leg.key] = url
  }
  SpreadsheetApp.flush()

  return result
}

function generateBookingId() {
  const date = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyyMMdd')
  const props = PropertiesService.getScriptProperties()
  const key = 'seq_' + date

  let current = Number(props.getProperty(key)) || 0
  if (current === 0) {
    // First booking of the day under the new scheme — seed from the highest
    // sequence already on the sheet for today so we never reuse an old ID.
    current = highestSeqForDate('MIW-' + date + '-')
  }

  const next = current + 1
  props.setProperty(key, String(next))
  return 'MIW-' + date + '-' + String(next).padStart(3, '0')
}

function highestSeqForDate(prefix) {
  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet || sheet.getLastRow() < 2) return 0
  const ids = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues()
  let max = 0
  for (let i = 0; i < ids.length; i++) {
    const id = String(ids[i][0] || '')
    if (id.indexOf(prefix) === 0) {
      const n = parseInt(id.slice(prefix.length), 10)
      if (n > max) max = n
    }
  }
  return max
}

// ── Get booking ──────────────────────────────────────────────

// Booking IDs are sequential and handed out in availability responses, so this
// endpoint used to be a way to walk the whole customer list — phone numbers,
// addresses and the Drive links to their ID cards included. The ID alone now
// buys only the status view; the per-booking token unlocks the customer's own
// details, and contact info and document URLs are admin-only either way.
function getBookingById(id, token) {
  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet || sheet.getLastRow() < 2) return { booking: null }

  const data = sheet.getDataRange().getValues()
  const headers = data[0]
  const iToken = headers.indexOf('access_token')

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) !== String(id)) continue

    const stored = iToken >= 0 ? String(data[i][iToken] || '') : ''
    const authorized = Boolean(stored) && Boolean(token) && String(token) === stored
    const allowed = authorized ? CUSTOMER_BOOKING_FIELDS : PUBLIC_BOOKING_FIELDS

    const booking = {}
    headers.forEach(function (h, j) {
      if (allowed.indexOf(h) >= 0) booking[h] = data[i][j]
    })
    return { booking: booking, limited: !authorized }
  }
  return { booking: null }
}

// Rows the sheet already holds that would break availability reads. Admin-only:
// it exists so a bad row can be found and repaired rather than silently skipped.
function getCorruptRows(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet || sheet.getLastRow() < 2) return { rows: [] }

  const data = sheet.getDataRange().getValues()
  const h = data[0]
  const iId = h.indexOf('booking_id')
  const iPickup = h.indexOf('pickup_datetime')
  const iReturn = h.indexOf('return_datetime')
  const bad = []
  for (let i = 1; i < data.length; i++) {
    if (!data[i][iId]) continue
    const p = new Date(data[i][iPickup])
    const r = new Date(data[i][iReturn])
    if (isNaN(p.getTime()) || isNaN(r.getTime())) {
      bad.push({ row: i + 1, bookingId: String(data[i][iId]),
                 pickup: String(data[i][iPickup]), return: String(data[i][iReturn]) })
    }
  }
  return { rows: bad }
}

// ── Admin ────────────────────────────────────────────────────

function getAdminBookings(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet || sheet.getLastRow() < 2) return { bookings: [] }

  const data = sheet.getDataRange().getValues()
  const headers = data[0]
  const bookings = []

  for (let i = 1; i < data.length; i++) {
    if (!data[i][0]) continue
    const b = {}
    headers.forEach((h, j) => { b[h] = data[i][j] })
    bookings.push(b)
  }

  return { bookings: bookings.reverse() }
}

// Build one queue row for the LINE bot. Provincial bookings need different
// "action days" than local ones: the shop physically ships the parcel out
// PROVINCIAL_SHIP_LEAD_DAYS before it lands in the customer's hands, so the
// pickup action belongs on that ship-out day, not the delivered-on day. Times
// are meaningless for provincial (the calendar only picks whole days), so they
// come back blank and the formatter omits them.
function buildQueueItem(row, col) {
  const pd = new Date(row[col['pickup_datetime']])
  const rd = new Date(row[col['return_datetime']])
  if (isNaN(pd.getTime()) || isNaN(rd.getTime())) return null

  const isProvincial = col['rental_area'] != null && row[col['rental_area']] === 'provincial'
  const shipOut = isProvincial
    ? new Date(pd.getTime() - PROVINCIAL_SHIP_BUFFER_MS)
    : pd

  const fmtDay = function (d) { return Utilities.formatDate(d, 'Asia/Bangkok', 'yyyy-MM-dd') }
  const fmtTime = function (d) { return Utilities.formatDate(d, 'Asia/Bangkok', 'HH:mm') }

  return {
    bookingId: row[col['booking_id']],
    cameraName: row[col['camera_name']] || row[col['camera_id']],
    rentalArea: isProvincial ? 'provincial' : 'local',
    // pickupDate/pickupTime = the day (and time) the shop must ACT on the pickup:
    // ship-out day for provincial, the booked pickup for local.
    pickupDate: fmtDay(shipOut),
    pickupTime: isProvincial ? '' : fmtTime(pd),
    // when the parcel is due to reach the customer (provincial only, else same)
    deliveredDate: fmtDay(pd),
    returnDate: fmtDay(rd),
    returnTime: isProvincial ? '' : fmtTime(rd),
    customerName: row[col['customer_name']],
    customerPhone: String(row[col['customer_phone']] || ''),
    customerIG: row[col['customer_ig']] || '',
    contactChannel: col['contact_channel'] != null ? (row[col['contact_channel']] || '') : '',
    pickupType: isProvincial ? 'ship' : row[col['pickup_type']],
    returnType: isProvincial ? 'ship' : row[col['return_type']],
    pickupAddress: row[col['pickup_address']] || '',
    returnAddress: row[col['return_address']] || '',
    shippingAddress: col['shipping_address'] != null
      ? [row[col['shipping_address']],
         col['shipping_subdistrict'] != null && row[col['shipping_subdistrict']] ? ('ต.' + row[col['shipping_subdistrict']]) : '',
         row[col['shipping_district']] ? ('อ./เขต ' + row[col['shipping_district']]) : '',
         row[col['shipping_province']] ? ('จ.' + row[col['shipping_province']]) : '',
         row[col['shipping_postal_code']] || '']
        .filter(function (s) { return s }).join(' ')
      : '',
    status: row[col['booking_status']],
  }
}

// คิวของวันหนึ่ง (สำหรับ LINE bot คำสั่ง "วันนี้"/"พรุ่งนี้"/"5/9/26")
// date = 'yyyy-MM-dd' (โซนเวลา Asia/Bangkok)
function getDayQueue(pin, date) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet || sheet.getLastRow() < 2) return { date: date, pickups: [], returns: [], active: [] }

  const data = sheet.getDataRange().getValues()
  const h = data[0]
  const col = {}
  h.forEach(function (name, i) { col[name] = i })

  const pickups = []
  const returns = []
  const active = []

  for (let i = 1; i < data.length; i++) {
    const row = data[i]
    if (!row[col['booking_id']]) continue
    if (row[col['booking_status']] === 'cancelled') continue

    const item = buildQueueItem(row, col)
    if (!item) continue

    if (item.pickupDate === date) pickups.push(item)
    if (item.returnDate === date) returns.push(item)
    if (item.pickupDate < date && item.returnDate > date) active.push(item)
  }

  pickups.sort(function (a, b) { return a.pickupTime < b.pickupTime ? -1 : 1 })
  returns.sort(function (a, b) { return a.returnTime < b.returnTime ? -1 : 1 })

  return { date: date, pickups: pickups, returns: returns, active: active }
}

// คิวทั้งหมดตั้งแต่วันนี้เป็นต้นไป — จัดกลุ่มตามวัน (สำหรับคำสั่ง "คิวทั้งหมด")
function getUpcomingQueue(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const today = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd')
  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet || sheet.getLastRow() < 2) return { today: today, days: [] }

  const data = sheet.getDataRange().getValues()
  const h = data[0]
  const col = {}
  h.forEach(function (name, i) { col[name] = i })

  const byDay = {}
  function bucket(d) {
    if (!byDay[d]) byDay[d] = { date: d, pickups: [], returns: [] }
    return byDay[d]
  }

  for (let i = 1; i < data.length; i++) {
    const row = data[i]
    if (!row[col['booking_id']]) continue
    if (row[col['booking_status']] === 'cancelled') continue

    const item = buildQueueItem(row, col)
    if (!item) continue

    if (item.pickupDate >= today) bucket(item.pickupDate).pickups.push(item)
    if (item.returnDate >= today) bucket(item.returnDate).returns.push(item)
  }

  const days = Object.keys(byDay).sort().map(function (k) {
    byDay[k].pickups.sort(function (a, b) { return a.pickupTime < b.pickupTime ? -1 : 1 })
    byDay[k].returns.sort(function (a, b) { return a.returnTime < b.returnTime ? -1 : 1 })
    return byDay[k]
  })
  return { today: today, days: days }
}

// ── LINE reply / push (ใช้ token ที่เก็บใน Script Properties) ──
// Vercel เรียกมา — Vercel ไม่ต้องรู้ token

function lineSend(kind, replyToken, msgs) {
  const token = PropertiesService.getScriptProperties().getProperty('LINE_CHANNEL_TOKEN')
  if (!token) return { error: 'no LINE_CHANNEL_TOKEN' }

  const messages = msgs.filter(function (t) { return t }).slice(0, 5).map(function (t) {
    return { type: 'text', text: String(t).slice(0, 4999) }
  })
  if (!messages.length) return { error: 'no text' }

  let endpoint, payload
  if (kind === 'reply') {
    endpoint = 'https://api.line.me/v2/bot/message/reply'
    payload = { replyToken: replyToken, messages: messages }
  } else {
    const userIds = (PropertiesService.getScriptProperties().getProperty('LINE_USER_ID') || '')
      .split(',').map(function (s) { return s.trim() }).filter(function (s) { return s })
    if (!userIds.length) return { error: 'no recipients' }
    if (userIds.length === 1) {
      endpoint = 'https://api.line.me/v2/bot/message/push'
      payload = { to: userIds[0], messages: messages }
    } else {
      endpoint = 'https://api.line.me/v2/bot/message/multicast'
      payload = { to: userIds, messages: messages }
    }
  }

  const res = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  })
  Logger.log('lineSend ' + kind + ' ' + res.getResponseCode() + ': ' + res.getContentText())
  return { ok: res.getResponseCode() === 200, code: res.getResponseCode() }
}

function lineReply(pin, replyToken, text, texts) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  if (!replyToken) return { error: 'missing replyToken' }
  return lineSend('reply', replyToken, texts && texts.length ? texts : [text])
}

function linePush(pin, text, texts) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  return lineSend('push', null, texts && texts.length ? texts : [text])
}

// ── ผูกการจองกับ LINE ของลูกค้า (LIFF) ───────────────────────
// Called only by Vercel /api/line/link, after it verified the customer's LIFF
// login with LINE — so the userId here is LINE's word, not the browser's. The
// PIN proves the caller is Vercel; the booking's access_token proves the caller
// made this booking (booking ids are sequential and easy to guess).
function linkLine(pin, bookingId, token, lineUserId, siteUrl) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  if (!/^U[0-9a-f]{32}$/.test(String(lineUserId || ''))) return { error: 'bad lineUserId' }
  if (!bookingId || !token) return { error: 'missing booking' }

  const found = withScriptLock_(function () {
    const sheet = getSpreadsheet().getSheetByName('bookings')
    if (!sheet || sheet.getLastRow() < 2) return { error: 'not found' }
    ensureColumns(sheet, BOOKING_HEADERS)
    const data = sheet.getDataRange().getValues()
    const h = data[0]
    const iId = h.indexOf('booking_id')
    const iToken = h.indexOf('access_token')
    const iLine = h.indexOf('line_user_id')
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][iId]) !== String(bookingId)) continue
      const stored = String(data[i][iToken] || '')
      if (!stored || stored !== String(token)) return { error: 'not found' }
      const current = String(data[i][iLine] || '')
      if (current === lineUserId) return { row: data[i], h: h, already: true }
      if (current) return { error: 'linked to another LINE' }
      sheet.getRange(i + 1, iLine + 1).setValue(lineUserId)
      return { row: data[i], h: h, already: false }
    }
    return { error: 'not found' }
  })
  if (found.error) return found
  // Linking twice (a retry) must not message the customer twice
  if (found.already) return { success: true, sent: false }

  const sent = lineSendTo_(lineUserId, [customerReceivedText_(found.row, found.h, siteUrl, token)])
  return { success: true, sent: sent.ok === true }
}

function lineSendTo_(userId, texts) {
  const token = PropertiesService.getScriptProperties().getProperty('LINE_CHANNEL_TOKEN')
  if (!token) return { error: 'no LINE_CHANNEL_TOKEN' }
  try {
    const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
      method: 'post',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
      payload: JSON.stringify({
        to: userId,
        messages: texts.slice(0, 5).map(function (t) { return { type: 'text', text: String(t).slice(0, 4999) } }),
      }),
      muteHttpExceptions: true,
    })
    Logger.log('lineSendTo ' + res.getResponseCode() + ': ' + res.getContentText())
    return { ok: res.getResponseCode() === 200 }
  } catch (e) {
    Logger.log('lineSendTo error: ' + e.message)
    return { ok: false }
  }
}

// What the customer gets in LINE right after booking
function customerReceivedText_(row, h, siteUrl, token) {
  const get = function (k) { const i = h.indexOf(k); return i >= 0 ? row[i] : '' }
  const id = String(get('booking_id'))
  const prov = get('rental_area') === 'provincial'
  const fmt = prov ? 'dd/MM/yyyy' : 'dd/MM HH:mm'
  const pickup = Utilities.formatDate(new Date(get('pickup_datetime')), 'Asia/Bangkok', fmt)
  const ret = Utilities.formatDate(new Date(get('return_datetime')), 'Asia/Bangkok', fmt)
  const cam = CAMERA_NAMES[get('camera_id')] || get('camera_id')
  const base = /^https:\/\/[^\s]+$/.test(String(siteUrl || '')) ? String(siteUrl).replace(/\/$/, '') : LINE_BOT_BASE
  const link = base + '/booking/' + encodeURIComponent(id) + '?t=' + encodeURIComponent(token)
  return [
    'MIWVIE SHOP ได้รับการจองแล้วค่ะ 📸',
    'รหัสจอง: ' + id,
    '📷 ' + cam,
    prov ? '📅 พัสดุถึงมือ: ' + pickup + ' → ส่งคืน: ' + ret : '📅 รับ: ' + pickup + ' → คืน: ' + ret,
    '💰 ยอดชำระ: ' + get('total_amount') + ' ฿',
    '',
    'ใบจอง / QR ชำระเงิน 👇',
    link,
    '',
    'ร้านจะแจ้งยืนยันคิวในแชทนี้นะคะ 🙏',
  ].join('\n')
}

// ── แจ้งเตือนคิวพรุ่งนี้อัตโนมัติ ทุกวันเวลา ~16:00 ──────────
// รัน setupSchedule() ครั้งเดียวจาก editor เพื่อสร้าง trigger

var LINE_BOT_BASE = 'https://miwvie-shop.vercel.app'

function pushTomorrow() {
  const pin = getAdminPin()
  if (!pin) { Logger.log('pushTomorrow: ADMIN_PIN not set'); return }
  try {
    const res = UrlFetchApp.fetch(
      LINE_BOT_BASE + '/api/line-webhook?q=' + encodeURIComponent('พรุ่งนี้') + '&pin=' + encodeURIComponent(pin),
      { muteHttpExceptions: true }
    )
    const data = JSON.parse(res.getContentText())
    const texts = (data.texts && data.texts.length) ? data.texts : (data.text ? [data.text] : [])
    if (!texts.length) { Logger.log('pushTomorrow: no texts ' + res.getContentText()); return }
    linePush(pin, null, texts)
  } catch (e) {
    Logger.log('pushTomorrow error: ' + e.message)
  }
}

function setupSchedule() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'pushTomorrow') ScriptApp.deleteTrigger(t)
  })
  ScriptApp.newTrigger('pushTomorrow').timeBased().everyDays(1).atHour(16).inTimezone('Asia/Bangkok').create()
  return 'ok — pushTomorrow ตั้งเวลาทุกวัน ~16:00 แล้ว'
}

// Removes every time trigger bound to a handler, so a scheduled job can be
// retired without opening the Apps Script editor — and so a trigger never
// outlives the function it calls.
function deleteTriggersFor(pin, handler) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  if (!handler) return { error: 'ต้องระบุชื่อ handler' }

  let removed = 0
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === handler) { ScriptApp.deleteTrigger(t); removed++ }
  })
  return { success: true, removed: removed }
}

function listTriggers(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  return {
    triggers: ScriptApp.getProjectTriggers().map(function (t) {
      return { handler: t.getHandlerFunction(), type: String(t.getEventType()) }
    }),
  }
}

// Which status may follow which. The admin UI only offers forward steps plus a
// one-step undo; anything else (a typo, a stale phone, a hand-made request) is
// refused here instead of being written to the sheet.
const STATUS_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['active', 'returned', 'cancelled', 'pending'], // pending = undo "ยืนยันรับเงิน"
  active: ['returned', 'cancelled', 'confirmed'],            // confirmed = undo "ส่งกล้องแล้ว"
  returned: ['active', 'confirmed'],                          // undo "รับคืนแล้ว" (to wherever it was)
  cancelled: [],
}

function updateBookingStatus(bookingId, status, pin, expectedStatus) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  if (!STATUS_TRANSITIONS.hasOwnProperty(status)) return { error: 'สถานะไม่ถูกต้อง' }

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet) return { error: 'Sheet not found' }

  ensureColumns(sheet, BOOKING_HEADERS) // guarantee the timestamp columns exist

  return withScriptLock_(function () {
    const data = sheet.getDataRange().getValues()
    const h = data[0]
    const col = function (name) { return h.indexOf(name) }
    const iId = col('booking_id')
    const iStatus = col('booking_status')
    const iPayment = col('payment_status')
    const iReturnedAt = col('returned_at')
    const iPaidAt = col('paid_at')
    const iPickedUpAt = col('picked_up_at')

    const rowObject = function (r) {
      const saved = sheet.getRange(r + 1, 1, 1, h.length).getValues()[0]
      const booking = {}
      h.forEach(function (name, j) { if (name) booking[name] = saved[j] })
      return booking
    }

    for (let i = 1; i < data.length; i++) {
      if (String(data[i][iId]) !== String(bookingId)) continue
      const current = String(data[i][iStatus] || 'pending')

      // Retried request whose first attempt already landed — nothing to do.
      if (current === status) return { success: true, booking: rowObject(i) }

      // The phone acted on an old copy of this booking (the other owner changed
      // it meanwhile). Hand back the fresh row instead of overwriting.
      if (expectedStatus && current !== String(expectedStatus)) {
        return { error: 'STALE', message: 'มีคนแก้ใบจองนี้ไปแล้ว', booking: rowObject(i) }
      }
      if ((STATUS_TRANSITIONS[current] || []).indexOf(status) === -1) {
        return { error: 'เปลี่ยนสถานะจาก ' + current + ' เป็น ' + status + ' ไม่ได้', booking: rowObject(i) }
      }

      const now = new Date().toISOString()
      const set = function (c, v) { if (c >= 0) sheet.getRange(i + 1, c + 1).setValue(v) }
      set(iStatus, status)

      if (status === 'confirmed' && current === 'pending') {
        sheet.getRange(i + 1, iPayment + 1).setValue('confirmed').setBackground('#d1fae5')
        // First confirmation only, so the day the money came in never moves
        // (the revenue tab reconciles against the bank).
        if (iPaidAt >= 0 && !data[i][iPaidAt]) set(iPaidAt, now)
      }
      if (status === 'pending' && current === 'confirmed') {
        // Undo of a mistaken "ยืนยันรับเงิน"
        sheet.getRange(i + 1, iPayment + 1).setValue('pending').setBackground(null)
        set(iPaidAt, '')
      }
      if (status === 'active' && current === 'confirmed') set(iPickedUpAt, now)
      if (status === 'confirmed' && current === 'active') set(iPickedUpAt, '')

      if (status === 'cancelled') sheet.getRange(i + 1, iStatus + 1).setBackground('#fee2e2')
      else sheet.getRange(i + 1, iStatus + 1).setBackground(status === 'returned' ? '#ede9fe' : null)

      if (status === 'returned') {
        // The moment the unit is physically back — readBookingSlotsAll uses this
        // to free the queue right away instead of waiting out the buffer.
        set(iReturnedAt, now)
      } else if (iReturnedAt >= 0 && data[i][iReturnedAt]) {
        // Walked back from returned: the unit is out again, keep the queue blocked.
        set(iReturnedAt, '')
      }
      // Same for "ปล่อยคิว": left behind, it would free the slot again by itself
      // the next time this booking is marked returned.
      if (current === 'returned') set(col('queue_released_at'), '')
      SpreadsheetApp.flush()

      // The row as saved, so the admin list picks up the new timestamps too.
      return { success: true, booking: rowObject(i) }
    }

    return { error: 'Booking not found' }
  })
}

// Free-text note the shop keeps per booking (e.g. "กล้องมีรอยตอนรับคืน").
// Writes only the admin_notes cell so it can never clobber a status change
// made at the same moment from another phone.
function updateAdminNotes(bookingId, notes, pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet) return { error: 'Sheet not found' }

  const text = String(notes == null ? '' : notes).slice(0, 2000)
  const data = sheet.getDataRange().getValues()
  const h = data[0]
  const iId = h.indexOf('booking_id')
  const iNotes = h.indexOf('admin_notes')
  if (iNotes < 0) return { error: 'admin_notes column not found' }

  return withScriptLock_(function () {
    const fresh = sheet.getRange(1, iId + 1, sheet.getLastRow(), 1).getValues()
    for (let i = 1; i < fresh.length; i++) {
      if (String(fresh[i][0]) !== String(bookingId)) continue
      sheet.getRange(i + 1, iNotes + 1).setValue(cellText_(text))
      return { success: true, notes: text }
    }
    return { error: 'Booking not found' }
  })
}

function deleteBooking(bookingId, pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet) return { error: 'Sheet not found' }

  // Find and delete inside the lock: a row deleted or appended in between
  // would otherwise shift the index and remove the wrong booking.
  return withScriptLock_(function () {
    const data = sheet.getDataRange().getValues()
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === String(bookingId)) {
        sheet.deleteRow(i + 1)
        return { success: true }
      }
    }
    return { error: 'Booking not found' }
  })
}

function blockDates(cameraId, start, end, reason, pin, requestedQuantity, requestKey, requestedMode) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  // Validate before anything is written: a bad row here would break the
  // capacity check for every customer (see readBlockedSlotsAll).
  const startMs = new Date(start).getTime()
  const endMs = new Date(end).getTime()
  if (isNaN(startMs) || isNaN(endMs)) return { error: 'วันที่ไม่ถูกต้อง' }
  if (endMs <= startMs) return { error: 'เวลาสิ้นสุดต้องอยู่หลังเวลาเริ่ม' }
  if (endMs - startMs > 180 * 24 * 60 * 60 * 1000) return { error: 'บล็อกได้ไม่เกิน 180 วันต่อครั้ง' }
  if (cameraId !== 'ALL' && !CAMERA_QUANTITY.hasOwnProperty(cameraId)) return { error: 'ไม่รู้จักรุ่นกล้องนี้' }
  const mode = requestedMode ? String(requestedMode) : 'hold'
  if (!BLOCK_MODES[mode]) return { error: 'ประเภทบล็อกไม่ถูกต้อง' }
  start = new Date(startMs).toISOString()
  end = new Date(endMs).toISOString()

  const sheet = getSpreadsheet().getSheetByName('blocked_slots')
  if (!sheet) return { error: 'Sheet not found' }

  ensureColumns(sheet, BLOCKED_HEADERS)

  // 'ALL' always means "take every unit of every model off the market" —
  // must cover the model with the most units (930 IS has 2) or that model's
  // second unit stays bookable. For a specific model, the admin picks how
  // many of that model's own units this block covers (1..its stock count).
  // Closures ('closed' / 'nopickup') hold no unit at all.
  const quantity = mode !== 'hold' ? 0 : cameraId === 'ALL'
    ? Math.max.apply(null, Object.keys(CAMERA_QUANTITY).map(function (k) { return CAMERA_QUANTITY[k] }))
    : Math.max(1, Math.min(Number(requestedQuantity) || 1, CAMERA_QUANTITY[cameraId] || 1))

  // Same global lock createBooking uses — a block added mid-booking must be
  // visible to that booking's capacity check, not race past it.
  const lock = LockService.getScriptLock()
  try {
    lock.waitLock(20000)
  } catch (e) {
    return { error: 'ระบบกำลังยุ่ง กรุณาลองอีกครั้ง' }
  }
  try {
    const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
    const key = String(requestKey || '').slice(0, 64)
    const iKey = header.indexOf('request_key')
    // A retry after a timeout that actually went through returns the same block
    // instead of adding a second one.
    if (key && iKey >= 0 && sheet.getLastRow() > 1) {
      const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, header.length).getValues()
      for (let r = 0; r < rows.length; r++) {
        if (String(rows[r][iKey]) === key) return { success: true, id: rows[r][0], replayed: true }
      }
    }
    const id = 'BLK-' + Date.now()
    const values = {
      id: id, camera_id: cameraId, start_datetime: start, end_datetime: end, reason: cellText_(reason),
      created_at: new Date().toISOString(), quantity: quantity, request_key: key, mode: mode,
    }
    sheet.appendRow(header.map(function (name) { return values.hasOwnProperty(name) ? values[name] : '' }))
    SpreadsheetApp.flush()
    return { success: true, id }
  } finally {
    lock.releaseLock()
  }
}

// Adds any header names from `headers` that the sheet's row 1 is missing yet,
// appended at the end — safe to run on live sheets created before a column existed.
function ensureColumns(sheet, headers) {
  const lastCol = sheet.getLastColumn()
  const existing = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
  // A typo over the first header once made this append a second, empty
  // booking_id column, and every admin read then saw blank IDs. Stop instead.
  if (headers[0] && existing[0] !== headers[0]) {
    throw new Error('หัวตารางช่อง A1 ต้องเป็น "' + headers[0] + '" แต่ตอนนี้เป็น "' + existing[0] + '" — แก้ในชีทก่อน')
  }
  const missing = headers.filter(function (h) { return existing.indexOf(h) === -1 })
  if (missing.length === 0) return
  sheet.getRange(1, lastCol + 1, 1, missing.length).setValues([missing])
}

// "ปล่อยคิว": a returned booking stops holding its unit from `at` (ISO string)
// instead of its booked return time + charge gap. Empty `at` undoes it.
function releaseQueue(bookingId, at, pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  if (!bookingId) return { error: 'ไม่มีรหัสใบจอง' }

  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet) return { error: 'Sheet not found' }
  ensureColumns(sheet, BOOKING_HEADERS)

  let when = ''
  if (at) {
    const d = new Date(at)
    if (isNaN(d.getTime())) return { error: 'เวลาไม่ถูกต้อง' }
    when = d.toISOString()
  }

  return withScriptLock_(function () {
    const data = sheet.getDataRange().getValues()
    const h = data[0]
    const iId = h.indexOf('booking_id')
    const iStatus = h.indexOf('booking_status')
    const iPickup = h.indexOf('pickup_datetime')
    const iReleased = h.indexOf('queue_released_at')
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][iId]) !== String(bookingId)) continue
      if (data[i][iStatus] !== 'returned') return { error: 'ปล่อยคิวได้เฉพาะใบที่กดรับคืนแล้ว' }
      if (when && new Date(when) < new Date(data[i][iPickup])) return { error: 'เวลาปล่อยคิวต้องหลังเวลารับกล้อง' }
      sheet.getRange(i + 1, iReleased + 1).setValue(when)
      SpreadsheetApp.flush()
      const saved = sheet.getRange(i + 1, 1, 1, h.length).getValues()[0]
      const booking = {}
      h.forEach(function (name, j) { if (name) booking[name] = saved[j] })
      return { success: true, booking: booking }
    }
    return { error: 'Booking not found' }
  })
}

function listBlockedSlots(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('blocked_slots')
  if (!sheet || sheet.getLastRow() < 2) return { slots: [] }

  const data = sheet.getDataRange().getValues()
  const headers = data[0]
  const slots = []

  for (let i = 1; i < data.length; i++) {
    if (!data[i][0]) continue
    const s = {}
    headers.forEach((h, j) => { s[h] = data[i][j] })
    slots.push(s)
  }

  return { slots: slots.reverse() }
}

function deleteBlockedSlot(id, pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const sheet = getSpreadsheet().getSheetByName('blocked_slots')
  if (!sheet) return { error: 'Sheet not found' }

  return withScriptLock_(function () {
    const data = sheet.getDataRange().getValues()
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === String(id)) {
        sheet.deleteRow(i + 1)
        return { success: true }
      }
    }
    return { error: 'Not found' }
  })
}

// ── Expenses (admin money tab: profit + ROI) ─────────────────

function expenseSheet_() {
  const ss = getSpreadsheet()
  let sheet = ss.getSheetByName('expenses')
  if (!sheet) {
    sheet = ss.insertSheet('expenses')
    sheet.getRange(1, 1, 1, EXPENSE_HEADERS.length).setValues([EXPENSE_HEADERS])
      .setBackground('#6E1F31').setFontColor('#ffffff').setFontWeight('bold')
    sheet.setFrozenRows(1)
  }
  return sheet
}

function listExpenses(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  const sheet = getSpreadsheet().getSheetByName('expenses')
  if (!sheet || sheet.getLastRow() < 2) return { expenses: [] }
  const data = sheet.getDataRange().getValues()
  const headers = data[0]
  const out = []
  for (let i = 1; i < data.length; i++) {
    if (!data[i][0]) continue
    const r = {}
    headers.forEach(function (h, j) {
      const v = data[i][j]
      // Sheets turns a typed date into a Date; hand back plain yyyy-MM-dd
      r[h] = v instanceof Date ? Utilities.formatDate(v, 'Asia/Bangkok', h === 'date' ? 'yyyy-MM-dd' : "yyyy-MM-dd'T'HH:mm:ssXXX") : v
    })
    out.push(r)
  }
  return { expenses: out }
}

function addExpense(body) {
  const authErr = checkPin(body.pin)
  if (authErr) return authErr
  const date = String(body.date || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'วันที่ไม่ถูกต้อง' }
  const amount = Math.round(Number(body.amount) * 100) / 100
  if (!(amount > 0) || amount > 1000000) return { error: 'จำนวนเงินไม่ถูกต้อง' }
  const category = String(body.category || '')
  if (!EXPENSE_CATEGORIES[category]) return { error: 'หมวดไม่ถูกต้อง' }
  const cameraId = String(body.cameraId || '').slice(0, 32)
  const note = String(body.note || '').slice(0, 200)
  const requestKey = String(body.requestKey || '').slice(0, 64)

  return withScriptLock_(function () {
    const sheet = expenseSheet_()
    if (requestKey && sheet.getLastRow() >= 2) {
      const data = sheet.getDataRange().getValues()
      const iKey = data[0].indexOf('request_key')
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][iKey]) === requestKey) return { success: true, id: String(data[i][0]) }
      }
    }
    const id = 'EX' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase()
    const row = { id: id, date: date, category: category, amount: amount, camera_id: cameraId, note: cellText_(note), created_at: new Date().toISOString(), request_key: requestKey }
    // Keep the date as text so Sheets doesn't shift it by timezone
    sheet.appendRow(EXPENSE_HEADERS.map(function (h) { return h === 'date' ? "'" + date : row[h] }))
    return { success: true, id: id }
  })
}

function deleteExpense(id, pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  const sheet = getSpreadsheet().getSheetByName('expenses')
  if (!sheet) return { error: 'Not found' }
  return withScriptLock_(function () {
    const data = sheet.getDataRange().getValues()
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === String(id)) {
        sheet.deleteRow(i + 1)
        return { success: true }
      }
    }
    return { error: 'Not found' }
  })
}

// ── Other income (money that isn't a camera booking, e.g. a battery rental) ──
// Its own sheet, not a negative expense, so older clients never miscount it.

function listIncome(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  const sheet = getSpreadsheet().getSheetByName('income')
  if (!sheet || sheet.getLastRow() < 2) return { income: [] }
  const data = sheet.getDataRange().getValues()
  const headers = data[0]
  const out = []
  for (let i = 1; i < data.length; i++) {
    if (!data[i][0]) continue
    const r = {}
    headers.forEach(function (h, j) {
      const v = data[i][j]
      r[h] = v instanceof Date ? Utilities.formatDate(v, 'Asia/Bangkok', h === 'date' ? 'yyyy-MM-dd' : "yyyy-MM-dd'T'HH:mm:ssXXX") : v
    })
    out.push(r)
  }
  return { income: out }
}

function addIncome(body) {
  const authErr = checkPin(body.pin)
  if (authErr) return authErr
  const date = String(body.date || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'วันที่ไม่ถูกต้อง' }
  const amount = Math.round(Number(body.amount) * 100) / 100
  if (!(amount > 0) || amount > 1000000) return { error: 'จำนวนเงินไม่ถูกต้อง' }
  const note = String(body.note || '').trim().slice(0, 200)
  if (!note) return { error: 'ใส่รายละเอียดรายรับ' }
  const requestKey = String(body.requestKey || '').slice(0, 64)

  return withScriptLock_(function () {
    const ss = getSpreadsheet()
    let sheet = ss.getSheetByName('income')
    if (!sheet) {
      sheet = ss.insertSheet('income')
      sheet.getRange(1, 1, 1, INCOME_HEADERS.length).setValues([INCOME_HEADERS])
        .setBackground('#6E1F31').setFontColor('#ffffff').setFontWeight('bold')
      sheet.setFrozenRows(1)
    }
    if (requestKey && sheet.getLastRow() >= 2) {
      const data = sheet.getDataRange().getValues()
      const iKey = data[0].indexOf('request_key')
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][iKey]) === requestKey) return { success: true, id: String(data[i][0]) }
      }
    }
    const id = 'IN' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase()
    // Text date, and a leading apostrophe on the note so "=..." stays text
    const row = { id: id, date: "'" + date, amount: amount, note: "'" + note, created_at: new Date().toISOString(), request_key: requestKey }
    sheet.appendRow(INCOME_HEADERS.map(function (h) { return row[h] }))
    return { success: true, id: id }
  })
}

function deleteIncome(id, pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  const sheet = getSpreadsheet().getSheetByName('income')
  if (!sheet) return { error: 'Not found' }
  return withScriptLock_(function () {
    const data = sheet.getDataRange().getValues()
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === String(id)) {
        sheet.deleteRow(i + 1)
        return { success: true }
      }
    }
    return { error: 'Not found' }
  })
}

// ── Discount codes ───────────────────────────────────────────

function generateDiscountCode(bookingId, pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr

  const ss = getSpreadsheet()
  let sheet = ss.getSheetByName('discount_codes')
  if (!sheet) {
    sheet = ss.insertSheet('discount_codes')
    sheet.getRange(1, 1, 1, DISCOUNT_HEADERS.length).setValues([DISCOUNT_HEADERS])
      .setBackground('#b8860b').setFontColor('#ffffff').setFontWeight('bold')
    sheet.setFrozenRows(1)
  }

  // Check-then-append under the lock, or two phones pressing at once each get
  // their own "only" code for the same booking.
  return withScriptLock_(function () { return issueDiscountCode_(sheet, bookingId) })
}

function issueDiscountCode_(sheet, bookingId) {
  // Return existing active code for this booking. Without a booking (the
  // admin's standalone "ออกโค้ด" button) every press is a new code.
  if (bookingId && sheet.getLastRow() > 1) {
    const data = sheet.getDataRange().getValues()
    for (let i = 1; i < data.length; i++) {
      if (data[i][1] === bookingId && data[i][5] === 'active') {
        return { code: data[i][0] }
      }
    }
  }

  // Generate new unique code: MIW-XXXXXX
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code
  do {
    code = 'MIW-'
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)]
  } while (codeExists(sheet, code))

  sheet.appendRow([code, bookingId || 'manual', new Date().toISOString(), '', '', 'active'])
  return { code }
}

// Code history for the admin, newest first
function listDiscountCodes(pin) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  const sheet = getSpreadsheet().getSheetByName('discount_codes')
  if (!sheet || sheet.getLastRow() < 2) return { codes: [] }
  const iso = (v) => (v instanceof Date ? v.toISOString() : String(v || ''))
  const codes = sheet.getDataRange().getValues().slice(1)
    .filter((r) => r[0])
    .map((r) => ({
      code: String(r[0]), source: String(r[1] || ''), createdAt: iso(r[2]),
      usedBy: String(r[3] || ''), usedAt: iso(r[4]), status: String(r[5] || ''),
    }))
  return { codes: codes.reverse().slice(0, 300) }
}

function codeExists(sheet, code) {
  if (sheet.getLastRow() < 2) return false
  const data = sheet.getDataRange().getValues()
  return data.slice(1).some(row => row[0] === code)
}

function validateDiscountCode(code) {
  if (!code) return { valid: false, error: 'ไม่ได้ระบุโค้ด' }

  const sheet = getSpreadsheet().getSheetByName('discount_codes')
  if (!sheet || sheet.getLastRow() < 2) return { valid: false, error: 'ไม่พบโค้ดนี้' }

  const data = sheet.getDataRange().getValues()
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] !== code) continue
    if (data[i][5] === 'used') return { valid: false, error: 'โค้ดนี้ถูกใช้แล้ว' }
    if (data[i][5] === 'expired') return { valid: false, error: 'โค้ดหมดอายุแล้ว' }
    if (data[i][5] === 'active') return { valid: true, discount: 10 }
  }
  return { valid: false, error: 'ไม่พบโค้ดนี้' }
}

function applyDiscountCode(code, usedByBookingId) {
  const sheet = getSpreadsheet().getSheetByName('discount_codes')
  if (!sheet || sheet.getLastRow() < 2) return false

  const data = sheet.getDataRange().getValues()
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === code && data[i][5] === 'active') {
      sheet.getRange(i + 1, 4).setValue(usedByBookingId)
      sheet.getRange(i + 1, 5).setValue(new Date().toISOString())
      sheet.getRange(i + 1, 6).setValue('used').setBackground('#d1fae5')
      return true
    }
  }
  return false
}

// ── LINE Messaging API notification ─────────────────────────
// Setup: Script Properties → LINE_CHANNEL_TOKEN + LINE_USER_ID
// Get token: developers.line.biz → your channel → Messaging API → Channel access token
// Get user ID: developers.line.biz → your channel → Basic settings → Your user ID
// LINE_USER_ID supports multiple recipients: comma-separated user IDs

function sendLineNotify(bookingId, data, discountAmount) {
  const props = PropertiesService.getScriptProperties()
  const token = props.getProperty('LINE_CHANNEL_TOKEN')
  const userIds = (props.getProperty('LINE_USER_ID') || '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id)
  if (!token || userIds.length === 0) return

  const isProvincial = data.rentalArea === 'provincial'
  const dateFmt = isProvincial ? 'dd/MM/yyyy' : 'dd/MM HH:mm'
  const pickup = Utilities.formatDate(new Date(data.pickupDatetime), 'Asia/Bangkok', dateFmt)
  const ret = Utilities.formatDate(new Date(data.returnDatetime), 'Asia/Bangkok', dateFmt)
  const camName = CAMERA_NAMES[data.cameraId] || data.cameraId
  const discount = discountAmount > 0 ? `\n🏷️ ส่วนลด: -${discountAmount} ฿ (${data.discountCode})` : ''

  let logisticsLines
  if (isProvincial) {
    const noticeDeadline = new Date(new Date(data.returnDatetime).getTime() + 24 * 60 * 60 * 1000)
    const noticeDate = Utilities.formatDate(noticeDeadline, 'Asia/Bangkok', 'dd/MM/yyyy')
    const shipOutBy = new Date(new Date(data.pickupDatetime).getTime() - PROVINCIAL_SHIP_BUFFER_MS)
    const shipOutDate = Utilities.formatDate(shipOutBy, 'Asia/Bangkok', 'dd/MM/yyyy')
    logisticsLines = [
      '🚚 ต่างจังหวัด (ส่งพัสดุ)',
      '📮 ร้านต้องส่งพัสดุภายใน ' + shipOutDate,
      '🏠 ' + (data.shippingAddress || '(ไม่ระบุที่อยู่)') +
        (data.shippingSubdistrict ? ' ต.' + data.shippingSubdistrict : '') +
        ' อ./เขต ' + (data.shippingDistrict || '-') +
        ' จ.' + (data.shippingProvince || '-') +
        ' ' + (data.shippingPostalCode || '-'),
      '⏰ ต้องแจ้งเลขพัสดุคืนในแชทก่อนเที่ยง ' + noticeDate,
    ]
  } else {
    logisticsLines = [
      '🛵 รับ: ' + (data.pickupType === 'delivery'
        ? 'Delivery → ' + (data.pickupAddress || '(ไม่ระบุที่อยู่)')
        : 'รับเอง'),
      '📦 คืน: ' + (data.returnType === 'delivery'
        ? 'Delivery → ' + (data.returnAddress || '(ไม่ระบุที่อยู่)')
        : 'คืนเอง'),
    ]
  }

  const msg = [
    '📸 จองใหม่! ' + bookingId,
    '📷 ' + camName,
    isProvincial
      ? '📅 พัสดุถึงมือลูกค้า: ' + pickup + ' → ส่งคืน: ' + ret + ' (ก่อน 12:00 น.)'
      : '📅 รับ: ' + pickup + ' → คืน: ' + ret,
    '👤 ' + data.customerName + ' | ' + data.customerPhone +
      (data.customerIG
        ? ' | ' + (data.contactChannel === 'line' ? 'LINE' : data.contactChannel === 'ig' ? 'IG' : 'IG/LINE') + ': ' + data.customerIG
        : ''),
    '💰 ' + data.totalAmount + ' ฿' + discount,
  ].concat(logisticsLines).join('\n')

  // Single recipient uses push; 2+ recipients use multicast
  const endpoint = userIds.length === 1
    ? 'https://api.line.me/v2/bot/message/push'
    : 'https://api.line.me/v2/bot/message/multicast'
  const payload = userIds.length === 1
    ? { to: userIds[0], messages: [{ type: 'text', text: msg }] }
    : { to: userIds, messages: [{ type: 'text', text: msg }] }

  try {
    const res = UrlFetchApp.fetch(endpoint, {
      method: 'post',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    })
    Logger.log('LINE notify response ' + res.getResponseCode() + ': ' + res.getContentText())
  } catch (e) {
    Logger.log('LINE notify error: ' + e.message)
  }
}

// ── Image upload ─────────────────────────────────────────────

function uploadImage(base64Data, filename) {
  try {
    const match = base64Data.match(/^data:([^;]+);base64,(.+)$/)
    if (!match) return ''

    const mimeType = match[1]
    const bytes = Utilities.base64Decode(match[2])
    const blob = Utilities.newBlob(bytes, mimeType, filename)

    const folderId = PropertiesService.getScriptProperties().getProperty('DRIVE_FOLDER_ID')
    const folder = folderId ? DriveApp.getFolderById(folderId) : DriveApp.getRootFolder()
    const file = folder.createFile(blob)
    // Private, not ANYONE_WITH_LINK: these are photographs of national ID cards.
    // The shop account owns the folder, so the admin still opens them while
    // signed in to that Google account; nobody holding the bare URL can.
    file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.VIEW)

    return 'https://drive.google.com/file/d/' + file.getId() + '/view'
  } catch (e) {
    Logger.log('Upload error: ' + e.message)
    return ''
  }
}


// ── One-off: restore the leading 0 on phone numbers ─────────
// Sheets stored older phones as numbers, dropping the 0 (0812345678 → 812345678).
// Run from the Apps Script editor (not exposed to the web app):
//   fixPhonesDryRun  — logs what would change, writes nothing
//   fixPhonesApply   — makes the column plain text and writes the fixed numbers
function fixPhoneNumbers_(apply) {
  const sheet = getSpreadsheet().getSheetByName('bookings')
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
  const col = header.indexOf('customer_phone') + 1
  const idCol = header.indexOf('booking_id') + 1
  const n = sheet.getLastRow() - 1
  if (!col || n < 1) return { changed: [], skipped: [] }

  const range = sheet.getRange(2, col, n, 1)
  const values = range.getValues()
  const ids = sheet.getRange(2, idCol, n, 1).getValues()
  const changed = []
  const skipped = []
  const out = values.map(function (r, i) {
    const raw = r[0]
    const digits = String(raw).replace(/[^0-9]/g, '')
    if (!digits) return [raw]
    // A Thai number lost only its leading 0: mobile 9 digits left, landline 8
    if (digits[0] !== '0' && (digits.length === 9 || digits.length === 8)) {
      const fixed = '0' + digits
      changed.push(ids[i][0] + ': ' + raw + ' → ' + fixed)
      return [fixed]
    }
    if (digits[0] !== '0') skipped.push(ids[i][0] + ': ' + raw + ' (ไม่แน่ใจ ไม่แก้)')
    return [typeof raw === 'number' ? String(raw) : raw]
  })

  if (apply) {
    range.setNumberFormat('@')
    range.setValues(out)
    SpreadsheetApp.flush()
  }
  return { changed: changed, skipped: skipped }
}

function fixPhonesDryRun() {
  const r = fixPhoneNumbers_(false)
  Logger.log('จะแก้ ' + r.changed.length + ' แถว\n' + r.changed.join('\n'))
  Logger.log('ข้าม ' + r.skipped.length + ' แถว\n' + r.skipped.join('\n'))
}

function fixPhonesApply() {
  const r = fixPhoneNumbers_(true)
  Logger.log('แก้แล้ว ' + r.changed.length + ' แถว\n' + r.changed.join('\n'))
  Logger.log('ข้าม ' + r.skipped.length + ' แถว\n' + r.skipped.join('\n'))
}

// ── Secretary ────────────────────────────────────────────────
const SECRETARY_HOUR = 3600000
const DELIVERY_LOCATION = 'หอพักเมธาเรสสิเดนท์ 3'
const MESSAGE_IDS = ['docs', 'paid', 'ready', 'returnAddr', 'remind', 'overdue', 'review', 'pickupRemind']

function secretaryDate_(value, format) {
  const date = new Date(value)
  return value && isFinite(date.getTime()) ? Utilities.formatDate(date, 'Asia/Bangkok', format) : ''
}

function messageHistory_(value) {
  if (!value) return {}
  try {
    const history = JSON.parse(value)
    if (history && typeof history === 'object' && !Array.isArray(history)) return history
  } catch (e) { /* Keep unreadable history intact. */ }
  return null
}

function secretaryBookings_() {
  const sheet = getSpreadsheet().getSheetByName('bookings')
  if (!sheet) throw new Error('Bookings sheet missing')
  const data = sheet.getDataRange().getValues()
  const col = {}
  data[0].forEach(function (name, i) { col[name] = i })
  return { rows: data.slice(1), col: col }
}

// Resolve the row again under the lock in case an admin deleted or moved it.
function withMessageRow_(bookingId, fn) {
  return withScriptLock_(function () {
    const sheet = getSpreadsheet().getSheetByName('bookings')
    if (!sheet || sheet.getLastRow() < 2) return { error: 'Booking not found' }
    ensureColumns(sheet, BOOKING_HEADERS)
    const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
    const col = {}
    header.forEach(function (name, i) { col[name] = i })
    const ids = sheet.getRange(2, col.booking_id + 1, sheet.getLastRow() - 1, 1).getValues()
    const index = ids.findIndex(function (id) { return String(id[0]) === String(bookingId) })
    if (index < 0) return { error: 'Booking not found' }
    const row = sheet.getRange(index + 2, 1, 1, header.length).getValues()[0]
    const history = messageHistory_(row[col.messages_sent])
    if (!history) return { error: 'Invalid messages_sent' }
    return fn(row, col, history, sheet.getRange(index + 2, col.messages_sent + 1))
  })
}

function markMessageSent(pin, bookingId, templateId, sent) {
  const authErr = checkPin(pin)
  if (authErr) return authErr
  if (!bookingId || MESSAGE_IDS.indexOf(templateId) < 0 || typeof sent !== 'boolean') {
    return { error: 'Invalid message status' }
  }
  return withMessageRow_(bookingId, function (row, col, history, cell) {
    if (sent) history[templateId] = { at: new Date().toISOString(), by: 'admin' }
    else delete history[templateId]
    cell.setValue(JSON.stringify(history))
    SpreadsheetApp.flush()
    return { success: true, messagesSent: history }
  })
}

// Inclusive windows. The evening cutoff also applies to delayed hourly runs.
function reminderKeys_(row, col, history, from, until, allKeys) {
  const keys = []
  const status = row[col.booking_status]
  if (!history || (status !== 'confirmed' && status !== 'active')) return keys
  const day = secretaryDate_(from, 'yyyy-MM-dd')
  const open = Date.parse(day + 'T08:00:00+07:00')
  const close = open + 14 * SECRETARY_HOUR - 1
  function due(key, start, end) {
    if (!Object.prototype.hasOwnProperty.call(history, key) &&
        Math.max(start, open, from) <= Math.min(end, close, until)) keys.push(key)
  }
  const pickup = new Date(row[col.pickup_datetime]).getTime()
  const ret = new Date(row[col.return_datetime]).getTime()
  const provincial = row[col.rental_area] === 'provincial'
  // allKeys: the owner's by-hand list ignores the LINE quota setting
  const enabled = allKeys ? { pickupRemind: true, remind: true, overdue: true } : autoReminderKeys_()
  // Before 10:00 the quiet hours swallow the run-up, so remind the evening before
  function early(t) { return Number(secretaryDate_(t, 'H')) < 10 }
  function ahead(key, t) {
    if (early(t)) due(key, t - 14 * SECRETARY_HOUR, t - 10 * SECRETARY_HOUR)
    else due(key, t - 3 * SECRETARY_HOUR, t - 1)
  }
  if (!provincial && enabled.pickupRemind && status === 'confirmed') ahead('pickupRemind', pickup)
  if (status === 'active') {
    if (provincial) {
      if (enabled.remind && secretaryDate_(ret, 'yyyy-MM-dd') === day) {
        due('remind', open, open + 4 * SECRETARY_HOUR - 1) // ship back before 12:00
      }
      // No automatic "overdue" for parcels: the return leg is still in transit
      // for PROVINCIAL_SHIP_LEAD_DAYS, so the owner chases those by hand.
    } else {
      if (enabled.remind) ahead('remind', ret)
      if (enabled.overdue) due('overdue', ret + SECRETARY_HOUR, ret + 12 * SECRETARY_HOUR)
    }
  }
  return keys
}

// LINE's free plan has a small monthly push quota, so only these go out by
// default. Script Property AUTO_REMINDERS (e.g. "remind,overdue,pickupRemind")
// changes the set without a redeploy.
function autoReminderKeys_() {
  const raw = PropertiesService.getScriptProperties().getProperty('AUTO_REMINDERS') || 'remind,overdue'
  const out = {}
  raw.split(',').forEach(function (k) { if (k.trim()) out[k.trim()] = true })
  return out
}

function reminderText_(row, col, key) {
  const cam = row[col.camera_name] || row[col.camera_id]
  const pickup = key === 'pickupRemind'
  const provincial = row[col.rental_area] === 'provincial'
  const when = secretaryDate_(row[pickup ? col.pickup_datetime : col.return_datetime], provincial ? 'dd/MM' : 'dd/MM HH:mm')
  const token = row[col.access_token]
  const link = LINE_BOT_BASE + '/booking/' + encodeURIComponent(row[col.booking_id]) +
    (token ? '?t=' + encodeURIComponent(token) : '')
  let text
  if (pickup) {
    text = 'ใกล้ถึงเวลารับ ' + cam + ' แล้วค่ะ 📷\nนัด ' + when + ' น. ' +
      (row[col.pickup_type] === 'delivery' ? 'ร้านไปส่งที่ ' + (row[col.pickup_address] || 'จุดที่นัดไว้') : 'ที่' + DELIVERY_LOCATION)
  } else {
    text = key === 'overdue'
      ? cam + ' เลยกำหนดคืน ' + when + ' แล้วค่ะ รบกวนแจ้งเวลาที่สะดวกคืนด้วยนะคะ 🙏'
      : 'แจ้งเตือนคืนกล้อง ' + cam + ' ค่ะ ⏰\nกำหนดคืน ' + when + (provincial ? ' ก่อน 12:00 น.' : ' น.')
    text += provincial ? '\nส่งพัสดุคืนแล้วรบกวนแจ้งเลขพัสดุในแชทนี้นะคะ 📦\nใบจอง ' + link
      : '\n' + (row[col.return_type] === 'delivery'
        ? 'ร้านไปรับที่ ' + (row[col.return_address] || row[col.pickup_address] || 'จุดที่นัดไว้') : 'นัดคืนที่' + DELIVERY_LOCATION)
  }
  return text + '\n— MIWVIE SHOP (ข้อความอัตโนมัติ)'
}

function customerReminders() {
  const now = Date.now()
  const data = secretaryBookings_()
  const col = data.col
  data.rows.forEach(function (row) {
    const id = row[col.booking_id]
    if (!id || !row[col.line_user_id] ||
        !reminderKeys_(row, col, messageHistory_(row[col.messages_sent]), now, now).length) return
    const result = withMessageRow_(id, function (fresh, columns, history, cell) {
      const userId = fresh[columns.line_user_id]
      const time = Date.now()
      if (!userId) return
      reminderKeys_(fresh, columns, history, time, time).forEach(function (key) {
        if (!lineSendTo_(userId, [reminderText_(fresh, columns, key)]).ok) return
        history[key] = { at: new Date().toISOString(), by: 'line-auto' }
        cell.setValue(JSON.stringify(history))
        SpreadsheetApp.flush()
        bumpDataVersion_()
      })
    })
    if (result && result.error) Logger.log('customerReminders ' + id + ': ' + result.error)
  })
}

function previewSecretary() {
  const now = Date.now()
  const day = secretaryDate_(now, 'yyyy-MM-dd')
  const yesterday = secretaryDate_(now - 24 * SECRETARY_HOUR, 'yyyy-MM-dd')
  const end = Date.parse(day + 'T23:59:59.999+07:00')
  const data = secretaryBookings_()
  const col = data.col
  const queue = [], overdue = [], manual = [], reminders = []
  const labels = { pickupRemind: 'เตือนรับกล้อง', remind: 'เตือนคืน', overdue: 'เลยกำหนด' }
  let pending = 0, pendingAmount = 0, income = 0, payments = 0, auto = 0
  data.rows.forEach(function (row) {
    const id = row[col.booking_id]
    if (!id) return
    const history = messageHistory_(row[col.messages_sent])
    if (!history) Logger.log('Invalid messages_sent: ' + id)
    Object.keys(history || {}).forEach(function (key) {
      const mark = history[key]
      if (mark && mark.by === 'line-auto' && secretaryDate_(mark.at, 'yyyy-MM-dd') === yesterday) auto++
    })
    const amount = Number(row[col.total_amount]) || 0
    if (secretaryDate_(row[col.paid_at], 'yyyy-MM-dd') === yesterday) {
      income += amount
      payments++
    }
    const status = row[col.booking_status]
    if (status === 'cancelled') return
    if (status === 'pending') {
      pending++
      pendingAmount += amount
    }
    const item = buildQueueItem(row, col)
    if (item) {
      const who = item.cameraName + ' · ' + item.customerName
      if (item.pickupDate === day) queue.push(item.pickupTime + ' ' + (item.pickupType === 'ship' ? 'ส่งพัสดุ ' : item.pickupType === 'delivery' ? 'ไปส่ง ' : 'นัดรับ ') + who)
      if (item.returnDate === day) queue.push(item.returnTime + ' รับคืน ' + who)
    }
    const grace = row[col.rental_area] === 'provincial' ? PROVINCIAL_SHIP_LEAD_DAYS * 24 * SECRETARY_HOUR : 0
    if (status === 'active' && new Date(row[col.return_datetime]).getTime() + grace < now) {
      overdue.push(row[col.customer_name] + ' · ' + (row[col.camera_name] || row[col.camera_id]))
    }
    if (row[col.line_user_id]) {
      reminderKeys_(row, col, history, now, now).forEach(function (key) {
        reminders.push({ bookingId: id, key: key, text: reminderText_(row, col, key) })
      })
    } else {
      const keys = reminderKeys_(row, col, history, now, end, true)
      if (keys.length) manual.push(row[col.customer_name] + ' · IG ' + (row[col.customer_ig] || '—') +
        ' · ช่องทาง ' + (row[col.contact_channel] || 'ไม่ระบุ') + ' · ' + keys.map(function (k) { return labels[k] }).join('/'))
    }
  })
  let brief = 'วันนี้ว่าง ไม่มีคิว ☕'
  if (queue.length || overdue.length || manual.length || pending || payments || auto) {
    const sections = ['📅 วันนี้ ' + day, '💳 รอยืนยันเงิน ' + pending + ' ใบ · ' + pendingAmount.toLocaleString('en-US') + ' บาท',
      '💰 เงินเข้าเมื่อวาน ' + income.toLocaleString('en-US') + ' บาท', '🤖 เตือนอัตโนมัติเมื่อวาน ' + auto + ' ข้อความ']
    function addList(title, lines) {
      if (!lines.length) return
      sections.push(title + ' (' + lines.length + ')')
      let length = 0
      for (let i = 0; i < lines.length; i++) {
        length += lines[i].length + 1
        if (length > 1500) { sections.push('… อีก ' + (lines.length - i) + ' รายการ ดูในหน้าแอดมิน'); break }
        sections.push(lines[i].trim())
      }
    }
    addList('📷 ส่งและรับคืน', queue.sort())
    addList('⚠️ เลยกำหนดคืน', overdue)
    addList('📝 ต้องส่งเองวันนี้', manual)
    sections.push(LINE_BOT_BASE + '/admin')
    brief = sections.join('\n')
  }
  return { morningBrief: brief, reminders: reminders }
}

function morningBrief() {
  const result = linePush(getAdminPin(), previewSecretary().morningBrief)
  if (!result.ok) throw new Error(result.error || 'LINE push failed: ' + result.code)
  return result
}

function setupSecretary() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const handler = t.getHandlerFunction()
    if (handler === 'customerReminders' || handler === 'morningBrief') ScriptApp.deleteTrigger(t)
  })
  ScriptApp.newTrigger('customerReminders').timeBased().everyHours(1).create()
  ScriptApp.newTrigger('morningBrief').timeBased().everyDays(1).atHour(8).inTimezone('Asia/Bangkok').create()
  return 'ok'
}

// Morning brief only (admin chat) — customer reminders stay off until the
// owner has seen them; turn those on later with setupSecretary().
function setupMorningBrief() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'morningBrief') ScriptApp.deleteTrigger(t)
  })
  ScriptApp.newTrigger('morningBrief').timeBased().everyDays(1).atHour(8).inTimezone('Asia/Bangkok').create()
  return 'ok — morningBrief 08:00'
}

// Run from the editor: prints what the secretary would send now (sends nothing)
function logPreviewSecretary() {
  const p = previewSecretary()
  Logger.log('--- morningBrief ---\n' + p.morningBrief)
  Logger.log('--- reminders due now (LINE-linked) ---\n' + JSON.stringify(p.reminders.map(function (r) { return r.bookingId + ' ' + r.key }), null, 1))
}
