import { Camera, CameraId, PriceGroup, PriceTable } from '@/types'
export type { PriceTable }

export const PRICE_TABLES: Record<PriceGroup, PriceTable> = {
  A: { hourly6: 130, day1: 220, day2: 390, day3: 560, day4: 640, day5: 730, day6: 800, day7: 860 },
  B: { hourly6: 110, day1: 190, day2: 340, day3: 490, day4: 560, day5: 640, day6: 700, day7: 750 },
  C: { hourly6: 100, day1: 150, day2: 260, day3: 370, day4: 440, day5: 520, day6: 600, day7: 670 },
}

export const ORIGINAL_PRICE_TABLES: Record<PriceGroup, PriceTable> = {
  A: { hourly6: 179, day1: 299, day2: 529, day3: 749, day4: 849, day5: 979, day6: 1069, day7: 1149 },
  B: { hourly6: 149, day1: 249, day2: 449, day3: 649, day4: 750, day5: 849, day6: 930, day7: 999 },
  C: { hourly6: 129, day1: 199, day2: 349, day3: 499, day4: 600, day5: 699, day6: 799, day7: 899 },
}

// Beyond 7 days, each extra day is charged flat on top of the 7-day price
export const EXTRA_DAY_RATE: Record<PriceGroup, number> = { A: 120, B: 100, C: 90 }

export const CAMERAS: Camera[] = [
  {
    id: 'IXY10s',
    name: 'Canon IXY 10s',
    shortName: 'IXY 10s',
    image: '/cameras/ixy10s-new.png',
    moodImages: ['/mood/ixy10s-1.jpg', '/mood/ixy10s-2.jpg', '/mood/ixy10s-3.jpg'],
    priceGroup: 'A',
    color: '#374151',
    quantity: 1,
    colorways: [{ name: 'ดำ', hex: '#1f1f1f' }],
  },
  {
    id: 'IXY30s',
    name: 'Canon IXY 30s',
    shortName: 'IXY 30s',
    image: '/cameras/ixy30s-new.png',
    moodImages: ['/mood/ixy30s-1.jpg', '/mood/ixy30s-2.jpg', '/mood/ixy30s-3.jpg'],
    priceGroup: 'A',
    color: '#6b7280',
    quantity: 3,
    colorways: [{ name: 'ดำ', hex: '#1f1f1f' }, { name: 'เงิน', hex: '#c8c8c8' }],
  },
  {
    id: 'IXY930IS',
    name: 'Canon IXY 930 IS',
    shortName: 'IXY 930 IS',
    image: '/cameras/ixy930is-new.png',
    moodImages: ['/mood/ixy930is-1.jpg', '/mood/ixy930is-2.jpg', '/mood/ixy930is-3.jpg'],
    priceGroup: 'B',
    color: '#b45309',
    quantity: 2,
    colorways: [{ name: 'ฟ้า', hex: '#9fd3df' }, { name: 'แชมเปญ', hex: '#c9a45c' }],
  },
  {
    id: 'IXY510IS',
    name: 'Canon IXY 510 IS',
    shortName: 'IXY 510 IS',
    image: '/cameras/ixy510is-new.png',
    moodImages: ['/mood/ixy510is-1.jpg', '/mood/ixy510is-2.jpg', '/mood/ixy510is-3.jpg'],
    priceGroup: 'B',
    color: '#a8a29e',
    quantity: 1,
    colorways: [{ name: 'เงิน', hex: '#c8c8c8' }],
  },
  {
    id: 'IXY200',
    name: 'Canon IXY 200 (IXUS 185)',
    shortName: 'IXY 200',
    image: '/cameras/ixy200-new.png',
    moodImages: ['/mood/ixy200-1.jpg', '/mood/ixy200-2.jpg', '/mood/ixy200-3.jpg'],
    priceGroup: 'C',
    color: '#dc2626',
    quantity: 1,
    colorways: [{ name: 'แดง', hex: '#b3122a' }],
  },
]

export function getCameraById(id: CameraId): Camera | undefined {
  return CAMERAS.find((c) => c.id === id)
}

export function calcPrice(priceGroup: PriceGroup, durationHours: number): number {
  const t = PRICE_TABLES[priceGroup]
  if (durationHours <= 6) return t.hourly6
  const days = Math.ceil(durationHours / 24)
  if (days === 1) return t.day1
  if (days === 2) return t.day2
  if (days === 3) return t.day3
  if (days === 4) return t.day4
  if (days === 5) return t.day5
  if (days === 6) return t.day6
  if (days === 7) return t.day7
  return t.day7 + (days - 7) * EXTRA_DAY_RATE[priceGroup]
}

// Per leg, within the MSU area. Must match LOCAL_DELIVERY_FEE in apps-script/Code.gs
export const LOCAL_DELIVERY_FEE = 20

export function calcDeliveryFee(pickupType: string, returnType: string): number {
  const pickup = pickupType === 'delivery' ? LOCAL_DELIVERY_FEE : 0
  const ret = returnType === 'delivery' ? LOCAL_DELIVERY_FEE : 0
  return pickup + ret
}

// A local unit needs 1hr after each return to charge the battery. Stored slots
// already carry it on their tail (server-side); a new local selection must add
// it to its own return too. Must match BATTERY_CHARGE_BUFFER_MS in Code.gs.
export const BATTERY_CHARGE_BUFFER_MS = 60 * 60 * 1000

// Sweep-line: true if the number of slots overlapping at any point within
// [rangeStart, rangeEnd) reaches quantity (all units taken at once).
export function hasCapacityConflict(
  slots: { pickupDatetime: string; returnDatetime: string; quantity?: number }[],
  quantity: number,
  rangeStart: Date,
  rangeEnd: Date,
): boolean {
  const rangeStartMs = rangeStart.getTime()
  const rangeEndMs = rangeEnd.getTime()
  const events: { t: number; delta: number }[] = []

  for (const s of slots) {
    const start = new Date(s.pickupDatetime).getTime()
    const end = new Date(s.returnDatetime).getTime()
    if (start < rangeEndMs && end > rangeStartMs) {
      // A booking always ties up exactly 1 unit; an admin block can cover more
      const w = s.quantity || 1
      events.push({ t: Math.max(start, rangeStartMs), delta: w })
      events.push({ t: Math.min(end, rangeEndMs), delta: -w })
    }
  }

  events.sort((a, b) => a.t - b.t || a.delta - b.delta)

  let count = 0
  for (const e of events) {
    count += e.delta
    if (count >= quantity) return true
  }
  return false
}

// The shop only runs delivery (drop-off and collection) between 10:00 and
// 22:00 — nothing from 23:00 to 10:00. Self pickup/return isn't restricted.
// Must match DELIVERY_FIRST_HOUR/DELIVERY_LAST_HOUR in apps-script/Code.gs.
export const DELIVERY_FIRST_HOUR = 10
export const DELIVERY_LAST_HOUR = 22
export const DELIVERY_HOURS_LABEL = `${String(DELIVERY_FIRST_HOUR).padStart(2, '0')}:00–${DELIVERY_LAST_HOUR}:00`

// 22:00 itself is the last slot; 22:30 is already past it
export function isDeliveryTime(dt: Date): boolean {
  const h = dt.getHours()
  if (h === DELIVERY_LAST_HOUR) return dt.getMinutes() === 0
  return h >= DELIVERY_FIRST_HOUR && h < DELIVERY_LAST_HOUR
}

// Days the shop makes no local drop-offs or collections (Bangkok time, end is
// exclusive). Self pickup/return and provincial parcels carry on as usual.
// Must match DELIVERY_PAUSE_START/DELIVERY_PAUSE_END in apps-script/Code.gs.
export const DELIVERY_PAUSE = {
  start: Date.parse('2026-12-29T00:00:00+07:00'),
  end: Date.parse('2027-01-05T00:00:00+07:00'),
  label: '29 ธ.ค. – 4 ม.ค.',
}

export function isDeliveryPaused(dt: Date): boolean {
  const t = dt.getTime()
  return t >= DELIVERY_PAUSE.start && t < DELIVERY_PAUSE.end
}

// What comes in the bag with every rental
export const INCLUDED_ACCESSORIES = [
  'แบตเตอรี่ 2 ก้อน',
  'ที่ชาร์จแบต',
  'กระเป๋ากล้อง',
  'SD Card',
  'การ์ดรีดเดอร์',
  'กระเป๋าใส่อุปกรณ์',
]

export const DELIVERY_LOCATION = 'หอพักเมธาเรสสิเดนท์ 3'
// Where self pickup/return happens (the dorm above)
export const SHOP_MAP_URL = 'https://maps.app.goo.gl/pHcoGaLEbY3njikQ9'
// Where provincial customers ship the camera back to
export const RETURN_SHIPPING_ADDRESS = [
  'นายกฤษณัน พุทธมาตย์',
  '0820409263',
  '268 หอพักเมธาเรสสิเด้นท์ 3 ม.3 ต.ท่าขอนยาง อ.กันทรวิชัย จ.มหาสารคาม 44150',
].join('\n')
export const PROMPTPAY_NUMBER = '0981016683'
// Account holder name shown under the QR so customers can check it in their bank app before paying
export const PROMPTPAY_NAME = 'กุลธิดา นวลอาสา'
// The shop's LINE OA (@005vsebr) — customers can send slips here as well as IG
export const LINE_URL = 'https://lin.ee/s6beUHc'

// Provincial (ต่างจังหวัด) rentals: shipping fee for the outbound leg only (the customer
// pays for the return leg themselves), and a
// 3-day minimum since the unit needs to ship out and back either way.
export const PROVINCIAL_SHIPPING_FEE = 50
export const MIN_PROVINCIAL_DURATION_HOURS = 72
// Earliest a customer can pick as their start day — the shop needs this many
// days of lead time to ship the unit out before it's due to arrive.
export const PROVINCIAL_SHIP_LEAD_DAYS = 3

// Rough market value of each rentable unit, for the admin ROI card. Second-hand
// prices drift — update these (and MARKET_VALUE_AS_OF) when re-checking prices.
// Broken units (930 IS #3, 910 IS) are left out: worth ~0 until repaired.
export const MARKET_VALUE_AS_OF = 'ต.ค. 69'
export const MARKET_VALUES: { cameraId: CameraId; label: string; value: number }[] = [
  { cameraId: 'IXY30s', label: 'IXY 30S ตัวที่ 1', value: 11000 },
  { cameraId: 'IXY30s', label: 'IXY 30S ตัวที่ 2', value: 11000 },
  { cameraId: 'IXY30s', label: 'IXY 30S ตัวที่ 3', value: 11000 },
  { cameraId: 'IXY10s', label: 'IXY 10S', value: 11000 },
  { cameraId: 'IXY930IS', label: 'IXY 930IS ตัวที่ 1', value: 8500 },
  { cameraId: 'IXY930IS', label: 'IXY 930IS ตัวที่ 2', value: 8500 },
  { cameraId: 'IXY510IS', label: 'IXY 510IS', value: 8500 },
  { cameraId: 'IXY200', label: 'IXY 200', value: 3500 },
]
