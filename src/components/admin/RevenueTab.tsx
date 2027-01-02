'use client'
import { useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, Download } from 'lucide-react'
import { Booking } from '@/types'
import { BlockedSlot } from '@/lib/api'
import { bangkokMonth, isPaid } from '@/lib/admin'
import {
  Period, baht, bookedAhead, cameraRows, cashByDay, cashIn, comparison, inPeriod, insights, money, monthShort,
  otherIncome, pace, periodLabel, rentalMix, revenueCsv, shiftMonth, shiftPeriod, sumNet,
  taxCsv, taxMonths, type TaxRange,
} from '@/lib/revenue'
import { dayLabel, weekdayLabel } from '@/lib/admin'
import { DailyChart, ProfitCard, RoiCard, useExpenses, useIncome } from '@/components/admin/MoneyCards'

// Utilisation hints (CFO rule of thumb): busy most of the time → a second unit
// would pay; idle most of the time → price or keep it under review.
const HIGH_UTIL = 60
const LOW_UTIL = 20
// Too little of the period has passed for a utilisation % to mean anything
const MIN_UTIL_DAYS = 5

interface Props {
  pin: string
  bookings: Booking[]
  blockedSlots: BlockedSlot[]
  onJumpToPending: () => void
}

export default function RevenueTab({ pin, bookings, blockedSlots, onJumpToPending }: Props) {
  const expenses = useExpenses(pin)
  const income = useIncome(pin)
  const thisMonth = bangkokMonth(Date.now())
  const [period, setPeriod] = useState<Period>({ kind: 'month', key: thisMonth })
  const [picked, setPicked] = useState<string | null>(null) // trend bar the user tapped
  const [more, setMore] = useState(false)
  const [showDays, setShowDays] = useState(false)
  const [openDay, setOpenDay] = useState<string | null>(null)

  const isCurrent = period.key === (period.kind === 'month' ? thisMonth : thisMonth.slice(0, 4))
  const label = periodLabel(period)

  const data = useMemo(() => {
    const paid = bookings.filter(isPaid)
    const paidHere = paid.filter((b) => inPeriod(b.pickupDatetime, period))
    const pending = bookings.filter((b) => b.bookingStatus === 'pending' && inPeriod(b.pickupDatetime, period))
    const months = period.kind === 'month'
      ? Array.from({ length: 6 }, (_, i) => shiftMonth(period.key, i - 5))
      : Array.from({ length: 12 }, (_, i) => `${period.key}-${String(i + 1).padStart(2, '0')}`)
    // One pass over paid bookings, grouped by pickup month
    const byMonth = new Map<string, { net: number; count: number }>()
    for (const b of paid) {
      const key = bangkokMonth(String(b.pickupDatetime))
      const cur = byMonth.get(key) ?? { net: 0, count: 0 }
      cur.net += sumNet([b])
      cur.count++
      byMonth.set(key, cur)
    }
    const trend = months.map((m) => ({ month: m, net: byMonth.get(m)?.net ?? 0, count: byMonth.get(m)?.count ?? 0 }))
    return {
      m: money(paidHere),
      cmp: comparison(paid, period),
      cash: cashIn(bookings, period),
      pending: { count: pending.length, total: pending.reduce((s, b) => s + (Number(b.totalAmount) || 0), 0) },
      cams: cameraRows(bookings, blockedSlots, period),
      ins: insights(bookings, period),
      pace: pace(bookings, period),
      ahead: bookedAhead(bookings, period),
      days: cashByDay(bookings, period),
      mix: rentalMix(bookings, period),
      trend,
    }
  }, [bookings, blockedSlots, period])

  const { m, cmp, cash, pending, cams, ins, trend, pace: pc, ahead, days, mix } = data
  const extra = otherIncome(income.income ?? [], period).reduce((s, e) => s + e.amount, 0)
  const paceTotal = Math.max(1, pc.ceiling)
  const mixMax = Math.max(1, ...mix.weekdays.map((w) => w.count))
  const trendMax = Math.max(1, ...trend.map((t) => t.net))
  const selectedMonth = period.kind === 'month' ? period.key : thisMonth.startsWith(period.key) ? thisMonth : `${period.key}-12`
  const shown = trend.find((t) => t.month === (picked ?? selectedMonth)) ?? trend[trend.length - 1]
  const camMax = Math.max(1, ...cams.rows.map((c) => c.net))
  const showUtil = cams.utilDays >= MIN_UTIL_DAYS

  const switchKind = (kind: Period['kind']) => {
    setPicked(null)
    setPeriod(kind === 'month'
      ? { kind, key: period.kind === 'year' && period.key !== thisMonth.slice(0, 4) ? `${period.key}-12` : thisMonth }
      : { kind, key: period.key.slice(0, 4) })
  }
  const go = (delta: number) => { setPicked(null); setPeriod(shiftPeriod(period, delta)) }

  // Never hand over a tax file that is quietly missing expenses or income
  const taxReady = Boolean(expenses.expenses && income.income && !expenses.error && !income.error)
  const downloadTax = (range: TaxRange) => {
    if (!expenses.expenses || !income.income) return
    const { from, to, label } = taxMonths(period, range)
    saveCsv(taxCsv(bookings, expenses.expenses, income.income, from, to, label), `miwvie-tax-${from === to ? from : `${from}_${to}`}.csv`)
  }

  const saveCsv = (text: string, name: string) => {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <div className="space-y-4 tabular-nums">
      {/* Period picker */}
      <div className="glass rounded-xl p-2 space-y-2">
        <div className="grid grid-cols-2 gap-1 bg-pink-50 rounded-lg p-1" role="tablist" aria-label="ช่วงเวลา">
          {(['month', 'year'] as const).map((k) => (
            <button
              key={k}
              role="tab"
              aria-selected={period.kind === k}
              onClick={() => switchKind(k)}
              className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                period.kind === k ? 'bg-white text-ink shadow-sm' : 'text-gray-600'
              }`}
            >
              {k === 'month' ? 'รายเดือน' : 'ทั้งปี'}
            </button>
          ))}
        </div>
        <div className="flex items-center justify-between">
          <button onClick={() => go(-1)} className="p-2 rounded-lg hover:bg-pink-50" aria-label="ช่วงก่อนหน้า">
            <ChevronLeft size={18} />
          </button>
          <div className="text-center">
            <p className="font-bold text-ink">{label}</p>
            {isCurrent ? (
              <p className="text-xs text-gray-600">ยังไม่จบ{period.kind === 'month' ? 'เดือน' : 'ปี'}</p>
            ) : (
              <button
                onClick={() => { setPicked(null); setPeriod({ kind: period.kind, key: period.kind === 'month' ? thisMonth : thisMonth.slice(0, 4) }) }}
                className="text-xs text-pink font-medium"
              >
                กลับ{period.kind === 'month' ? 'เดือนนี้' : 'ปีนี้'}
              </button>
            )}
          </div>
          <button
            onClick={() => go(1)}
            disabled={isCurrent}
            className="p-2 rounded-lg hover:bg-pink-50 disabled:opacity-30 disabled:hover:bg-transparent"
            aria-label="ช่วงถัดไป"
          >
            <ChevronRight size={18} />
          </button>
        </div>
      </div>

      {/* Headline */}
      <div className="glass rounded-xl p-4">
        <p className="text-gray-600 text-xs">ค่าเช่าสุทธิ · ยืนยันเงินแล้ว</p>
        {m.count === 0 ? (
          <p className="text-sm text-gray-600 mt-2">ยังไม่มีการเช่าที่ยืนยันเงินใน {label}</p>
        ) : (
          <>
            <p className="text-3xl font-bold text-ink mt-1">{baht(m.net)}</p>
            <Delta cmp={cmp} />
            {extra > 0 && <p className="text-xs text-gray-600 mt-1">+ รายรับอื่น {baht(extra)} · รวม <b className="text-ink">{baht(m.net + extra)}</b></p>}
            <div className="grid grid-cols-2 gap-2 mt-3 pt-3 border-t border-pink-100 text-sm">
              <div>
                <p className="text-xs text-gray-600">จำนวนการเช่า</p>
                <p className="font-semibold text-ink">{m.count} ครั้ง</p>
              </div>
              <div>
                <p className="text-xs text-gray-600">เฉลี่ยต่อครั้ง</p>
                <p className="font-semibold text-ink">{baht(m.net / m.count)}</p>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Pace: locked in vs still to come */}
      {(pc.bookedCount > 0 || pc.pendingCount > 0 || ahead.count > 0) && (
        <section className="glass rounded-xl p-4">
          <h3 className="font-bold text-sm mb-3">{isCurrent ? 'คาดการณ์' : 'ภาพรวม'} {periodLabel(period, 'short')}</h3>
          {pc.ceiling > 0 && (
            <>
              <div
                className="flex h-3 rounded-full overflow-hidden bg-pink-50"
                role="img"
                aria-label={`รับกล้องแล้ว ${baht(pc.done)} จองแล้วรอรับ ${baht(pc.booked)} รอยืนยันเงิน ${baht(pc.pending)}`}
              >
                <div className="bg-pink" style={{ width: `${(pc.done / paceTotal) * 100}%` }} />
                <div className="bg-pink-300" style={{ width: `${(pc.booked / paceTotal) * 100}%` }} />
                <div className="bg-brass-light" style={{ width: `${(pc.pending / paceTotal) * 100}%` }} />
              </div>
              <dl className="text-sm space-y-1.5 mt-3">
                <Line label={<Dot className="bg-pink">รับกล้องไปแล้ว · {pc.doneCount} ครั้ง</Dot>} value={baht(pc.done)} />
                <Line label={<Dot className="bg-pink-300">จ่ายแล้ว รอรับกล้อง · {pc.bookedCount} ครั้ง</Dot>} value={baht(pc.booked)} />
                {pc.pendingCount > 0 && (
                  <Line label={<Dot className="bg-brass-light">รอยืนยันเงิน · {pc.pendingCount} ครั้ง</Dot>} value={baht(pc.pending)} muted />
                )}
                <Line
                  label={pc.pendingCount > 0 ? 'สูงสุดถ้ายืนยันเงินครบ' : `รวมทั้ง${period.kind === 'month' ? 'เดือน' : 'ปี'}`}
                  value={baht(pc.ceiling)}
                  strong
                  rule
                />
              </dl>
            </>
          )}
          {ahead.count > 0 && (
            <p className={`text-xs text-gray-600 flex justify-between gap-3 ${pc.ceiling > 0 ? 'mt-3 pt-3 border-t border-pink-100' : ''}`}>
              <span>จ่ายแล้ว รับกล้องหลัง{periodLabel(period, 'short')} · {ahead.count} ครั้ง</span>
              <b className="text-ink whitespace-nowrap">{baht(ahead.total)}</b>
            </p>
          )}
        </section>
      )}

      {pending.count > 0 && (
        <button
          onClick={onJumpToPending}
          className="w-full flex items-center gap-2 rounded-xl border border-brass bg-brass-light/30 px-4 py-3 text-left text-sm text-ink"
        >
          <AlertTriangle size={16} className="text-brass-dark shrink-0" />
          <span className="flex-1">
            ค้างยืนยันเงิน <b>{pending.count} รายการ · {baht(pending.total)}</b>
            <span className="block text-xs text-gray-600">ยังไม่นับรวมในยอดด้านบน</span>
          </span>
          <ChevronRight size={16} className="text-brass-dark" />
        </button>
      )}

      {/* Statement */}
      {m.count > 0 && (
        <section className="glass rounded-xl p-4">
          <h3 className="font-bold text-sm mb-3">สรุปเงิน · {periodLabel(period, 'short')}</h3>
          <dl className="text-sm space-y-1.5">
            <Line label="ค่าเช่าเต็ม" value={baht(m.gross)} />
            <Line label="หัก ส่วนลดรีวิว" value={baht(-m.discount)} muted />
            <Line label="ค่าเช่าสุทธิ" value={baht(m.net)} strong rule />
            <Line label="ค่าส่งในพื้นที่ (รายได้)" value={baht(m.localFees)} />
            <Line label="รายได้ร้าน" value={baht(m.net + m.localFees)} strong rule />
            <Line label="ค่าส่งต่างจังหวัด (จ่ายต่อขนส่ง)" value={baht(m.provincialFees)} muted />
            <Line label="เงินรับจากลูกค้าทั้งหมด" value={baht(m.totalIn)} strong rule />
          </dl>
          <div className="mt-3 pt-3 border-t border-pink-100 space-y-1 text-xs text-gray-600">
            <button
              onClick={() => setShowDays(!showDays)}
              aria-expanded={showDays}
              className="w-full flex justify-between gap-3 text-left"
            >
              <span>
                เงินโอนเข้าใน {periodLabel(period, 'short')} (ตามวันกดยืนยันรับเงิน · ไว้เทียบกับบัญชีธนาคาร)
                <span className="block text-pink font-medium">{showDays ? 'ซ่อนรายวัน' : 'ดูรายวัน'}</span>
              </span>
              <span className="text-ink font-semibold whitespace-nowrap flex items-start gap-1">
                {baht(cash.total)}
                <ChevronDown size={14} className={`mt-0.5 transition-transform ${showDays ? 'rotate-180' : ''}`} />
              </span>
            </button>
            {showDays && (
              <ul className="divide-y divide-pink-100 rounded-lg border border-pink-100 bg-white/60 my-2">
                {days.length === 0 && <li className="px-3 py-2">ไม่มีเงินเข้าในช่วงนี้</li>}
                {days.map((d) => (
                  <li key={d.day}>
                    <button
                      onClick={() => setOpenDay(openDay === d.day ? null : d.day)}
                      aria-expanded={openDay === d.day}
                      className="w-full flex justify-between gap-3 px-3 py-2 text-left"
                    >
                      <span className="text-ink">
                        {weekdayLabel(`${d.day}T12:00:00+07:00`)} {dayLabel(`${d.day}T12:00:00+07:00`)}
                        <span className="text-gray-600"> · {d.items.length} รายการ</span>
                      </span>
                      <b className="text-ink whitespace-nowrap">{baht(d.total)}</b>
                    </button>
                    {openDay === d.day && (
                      <ul className="px-3 pb-2 space-y-1">
                        {d.items.map((it) => (
                          <li key={it.id} className="flex justify-between gap-3 pl-3">
                            <span className="truncate min-w-0">
                              {it.id} · {it.name}{it.estimated && ' *'}
                            </span>
                            <span className="whitespace-nowrap">{baht(it.amount)}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {cash.estimated > 0 && <p>{showDays && '* '}{cash.estimated} รายการเก่าไม่มีวันยืนยันรับเงิน ใช้วันที่จองแทน</p>}
            {ins.cancelledPaid.count > 0 && (
              <p className="text-red-700">
                ยกเลิกหลังจ่ายแล้ว {ins.cancelledPaid.count} รายการ · {baht(ins.cancelledPaid.total)} — ไม่นับเป็นรายได้ ตรวจเองว่าคืนเงินแล้วหรือยัง
              </p>
            )}
            {m.mismatched > 0 && <p>{m.mismatched} รายการเก่ายอดรวมไม่ตรงสูตร (ค่าเช่า − ส่วนลด + ค่าส่ง)</p>}
          </div>
        </section>
      )}

      <ProfitCard bookings={bookings} period={period} data={expenses} incomeData={income} />

      {period.kind === 'month' && <DailyChart bookings={bookings} month={period.key} />}

      {/* By model */}
      {m.count > 0 && (
        <section className="glass rounded-xl p-4">
          <div className="flex items-baseline justify-between mb-3 gap-2">
            <h3 className="font-bold text-sm">แยกตามรุ่น</h3>
            {showUtil && (
              <p className="text-[11px] text-gray-600 flex items-center gap-2">
                <span className="flex items-center gap-1"><i className="inline-block w-2.5 h-2.5 rounded-sm bg-pink" />เช่า</span>
                <span className="flex items-center gap-1"><i className="inline-block w-2.5 h-2.5 rounded-sm bg-pink-200" />ไม่ว่าง</span>
              </p>
            )}
          </div>
          <ul className="space-y-3">
            {cams.rows.map((c) => (
              <li key={c.id}>
                <div className="flex items-baseline justify-between gap-2 text-xs mb-1">
                  <span className="text-ink font-medium truncate min-w-0">
                    {c.name}{c.units > 1 && <span className="text-gray-600 font-normal"> · {c.units} ตัว</span>}
                  </span>
                  <span className="text-gray-600 whitespace-nowrap">
                    {c.count} ครั้ง · <span className="text-ink font-semibold">{baht(c.net)}</span>
                  </span>
                </div>
                {showUtil && c.rentedPct !== null && c.busyPct !== null ? (
                  <>
                    <div
                      className="relative h-2.5 rounded-full bg-pink-50 overflow-hidden"
                      role="img"
                      aria-label={`${c.name} ถูกเช่า ${c.rentedPct}% ไม่ว่างรวม ${c.busyPct}%`}
                    >
                      <div className="absolute inset-y-0 left-0 bg-pink-200" style={{ width: `${Math.min(c.busyPct, 100)}%` }} />
                      <div className="absolute inset-y-0 left-0 bg-pink" style={{ width: `${Math.min(c.rentedPct, 100)}%` }} />
                    </div>
                    <div className="flex items-center justify-between mt-1 text-[11px] text-gray-600">
                      <span>
                        ถูกเช่า <b className="text-ink">{c.rentedPct}%</b> · ไม่ว่างรวม {c.busyPct}%
                        {c.units > 1 && c.count > 0 && <> · {baht(c.net / c.units)}/ตัว</>}
                      </span>
                      {period.kind === 'month' && c.rentedPct >= HIGH_UTIL && (
                        <span className="rounded-full bg-brass-light/50 text-brass-dark px-2 py-0.5 font-medium">พิจารณาเพิ่มเครื่อง</span>
                      )}
                      {period.kind === 'month' && c.rentedPct < LOW_UTIL && (
                        <span className="rounded-full bg-gray-100 text-gray-700 px-2 py-0.5 font-medium">ว่างเยอะ · พิจารณาลดราคา</span>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="h-2 rounded-full bg-pink-50">
                    <div className="h-2 rounded-full bg-pink" style={{ width: `${(c.net / camMax) * 100}%` }} />
                  </div>
                )}
              </li>
            ))}
          </ul>
          {!showUtil && <p className="text-[11px] text-gray-600 mt-3">% การเช่าจะขึ้นเมื่อผ่านไปอย่างน้อย {MIN_UTIL_DAYS} วัน</p>}
        </section>
      )}

      <RoiCard bookings={bookings} data={expenses} />

      {/* Trend */}
      <section className="glass rounded-xl p-4">
        <div className="flex items-baseline justify-between mb-3 gap-2">
          <h3 className="font-bold text-sm">ค่าเช่าสุทธิ{period.kind === 'month' ? ' 6 เดือนล่าสุด' : `รายเดือน ${label}`}</h3>
          <p className="text-xs text-gray-600 whitespace-nowrap">
            {monthShort(shown.month)}: <b className="text-ink">{baht(shown.net)}</b> · {shown.count} ครั้ง
          </p>
        </div>
        <div className="relative">
          <div className="absolute inset-x-0 top-0 border-t border-dashed border-gray-300" aria-hidden />
          <span className="absolute left-0 top-0.5 text-[10px] text-gray-600 bg-white/70 px-0.5 rounded" aria-hidden>{baht(trendMax)}</span>
          <ul className={`flex items-end h-36 border-b border-gray-300 ${period.kind === 'year' ? 'gap-1' : 'gap-2'}`}>
            {trend.map((t) => {
              const active = t.month === shown.month
              const h = (t.net / trendMax) * 100
              return (
                <li key={t.month} className="flex-1 h-full">
                  <button
                    onClick={() => setPicked(t.month)}
                    aria-label={`${monthShort(t.month)} ${baht(t.net)} ${t.count} ครั้ง`}
                    aria-pressed={active}
                    className="w-full h-full flex items-end justify-center"
                  >
                    <span
                      className={`w-full max-w-10 rounded-t ${active ? 'bg-pink-700' : 'bg-pink-400'}`}
                      style={{ height: `${Math.max(h, t.net > 0 ? 2 : 0)}%` }}
                    />
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
        <div className={`flex mt-1.5 ${period.kind === 'year' ? 'gap-1' : 'gap-2'}`} aria-hidden>
          {trend.map((t) => (
            <span key={t.month} className={`flex-1 text-center text-[11px] ${t.month === shown.month ? 'text-ink font-semibold' : 'text-gray-600'}`}>
              {period.kind === 'year' ? monthShort(t.month).replace('.', '').slice(0, 2) : monthShort(t.month)}
            </span>
          ))}
        </div>
      </section>

      {/* Drill-down */}
      <section className="glass rounded-xl">
        <button
          onClick={() => setMore(!more)}
          aria-expanded={more}
          className="w-full flex items-center justify-between px-4 py-3 text-sm font-bold"
        >
          ดูเพิ่ม
          <ChevronDown size={16} className={`transition-transform ${more ? 'rotate-180' : ''}`} />
        </button>
        {more && (
          <div className="px-4 pb-4 space-y-4 text-sm">
            <dl className="space-y-1.5">
              <Line
                label="ลูกค้าเก่ากลับมาเช่า"
                value={ins.repeatPct === null ? '-' : `${ins.repeatPct}% (${ins.repeat}/${ins.known})`}
              />
              <Line label="ส่วนลดเทียบค่าเช่าเต็ม" value={ins.discountPct === null ? '-' : `${ins.discountPct}%`} />
              <Line label="ในพื้นที่" value={`${ins.local.count} ครั้ง · ${baht(ins.local.net)}`} />
              <Line label="ต่างจังหวัด" value={`${ins.provincial.count} ครั้ง · ${baht(ins.provincial.net)}`} />
              <Line label="ยกเลิก" value={ins.cancelPct === null ? '-' : `${ins.cancelled} รายการ (${ins.cancelPct}%)`} />
              <Line label="เช่าเฉลี่ย" value={mix.avgDays === null ? '-' : `${mix.avgDays.toFixed(1)} วัน/ครั้ง`} />
              <Line
                label="จองล่วงหน้าเฉลี่ย"
                value={mix.avgLeadDays === null ? '-' : `${mix.avgLeadDays.toFixed(1)} วัน · จองวันเดียวกัน ${mix.sameDayPct}%`}
              />
            </dl>
            {mix.count > 0 && (
              <div className="border-t border-pink-100 pt-3">
                <p className="font-semibold text-ink text-xs mb-2">แยกตามระยะเวลาเช่า</p>
                <dl className="space-y-1.5">
                  {mix.lengths.filter((x) => x.count > 0).map((x) => (
                    <Line
                      key={x.key}
                      label={`${x.label} · ${Math.round((x.count / mix.count) * 100)}%`}
                      value={`${x.count} ครั้ง · ${baht(x.net)}`}
                    />
                  ))}
                </dl>
              </div>
            )}
            {mix.count > 0 && (
              <div className="border-t border-pink-100 pt-3">
                <p className="font-semibold text-ink text-xs mb-2">วันที่ลูกค้ารับกล้อง</p>
                <ul className="flex items-end gap-1.5 h-20" aria-label="จำนวนการเช่าตามวันรับกล้อง">
                  {mix.weekdays.map((w) => (
                    <li key={w.label} className="flex-1 h-full flex flex-col justify-end items-center gap-1">
                      <span className="text-[10px] text-gray-600">{w.count || ''}</span>
                      <span
                        className="w-full max-w-8 rounded-t bg-pink-400"
                        style={{ height: `${(w.count / mixMax) * 70}%`, minHeight: w.count ? 2 : 0 }}
                        aria-label={`${w.label} ${w.count} ครั้ง ${baht(w.net)}`}
                      />
                    </li>
                  ))}
                </ul>
                <div className="flex gap-1.5 mt-1 border-t border-gray-300 pt-1" aria-hidden>
                  {mix.weekdays.map((w) => (
                    <span key={w.label} className="flex-1 text-center text-[11px] text-gray-600">{w.label}</span>
                  ))}
                </div>
              </div>
            )}
            <div className="text-xs text-gray-600 space-y-1 border-t border-pink-100 pt-3">
              <p className="font-semibold text-ink">วิธีคิดตัวเลข</p>
              <p>• นับตามวันที่ลูกค้ารับกล้อง เฉพาะรายการที่ยืนยันเงินแล้วและไม่ถูกยกเลิก</p>
              <p>• ค่าส่งในพื้นที่ร้านไปส่งเอง จึงนับเป็นรายได้ ส่วนค่าส่งต่างจังหวัดจ่ายต่อให้ขนส่ง จึงไม่นับ</p>
              <p>• ถูกเช่า % = ชั่วโมงที่ลูกค้าเช่า ÷ (จำนวนเครื่อง × ชั่วโมงที่ผ่านไปของช่วงนี้)</p>
              <p>• ไม่ว่าง % รวมเวลาส่งพัสดุ ±3 วัน, ชาร์จแบต 1 ชม., ใบจองที่ยังไม่จ่าย และวันที่บล็อกเอง</p>
              <p>• ลูกค้าเก่า = เบอร์โทร (หรือ IG) นี้เคยเช่าและจ่ายแล้วมาก่อน</p>
              <p>• จองล่วงหน้า = วันรับกล้อง − วันที่ลูกค้ากดจอง</p>
              <p>• คาดการณ์ = แยกยอดของช่วงนี้ตามว่ารับกล้องไปแล้วหรือยัง ส่วน &quot;รอยืนยันเงิน&quot; ยังไม่นับเป็นรายได้</p>
            </div>
          </div>
        )}
      </section>

      <section className="glass rounded-xl p-4 space-y-2">
        <h3 className="font-bold text-sm">ส่งออกไฟล์ CSV</h3>
        <p className="text-xs text-gray-600">
          รายงานเงินสดรับ-จ่ายสำหรับภาษี นับตามวันที่เงินเข้า รวมรายรับอื่นและรายจ่าย ยอดจึงไม่ตรงกับรายได้ด้านบนซึ่งนับตามวันรับกล้อง
        </p>
        <div className="flex flex-wrap gap-2">
          {(period.kind === 'month' ? ['month'] as const : ['half', 'year'] as const).map((r) => (
            <button
              key={r}
              onClick={() => downloadTax(r)}
              disabled={!taxReady}
              className="flex-1 flex items-center justify-center gap-1.5 rounded-lg bg-pink text-white text-xs font-medium px-3 min-h-[44px] disabled:opacity-50"
            >
              <Download size={14} /> ภาษี · {taxMonths(period, r).label}
            </button>
          ))}
        </div>
        {!taxReady && (
          <p className="text-xs text-gray-600" role="status">
            {expenses.error || income.error ? 'โหลดรายรับหรือรายจ่ายไม่สำเร็จ กรุณาโหลดหน้าใหม่ก่อนส่งออก' : 'กำลังโหลดรายรับและรายจ่าย…'}
          </p>
        )}
        <button
          onClick={() => saveCsv(revenueCsv(bookings, period), `miwvie-revenue-${period.key}.csv`)}
          className="w-full flex items-center justify-center gap-1.5 text-xs text-gray-600 hover:text-pink min-h-[44px]"
        >
          <Download size={14} /> รายละเอียดการจอง · {label}
        </button>
      </section>
    </div>
  )
}

function Delta({ cmp }: { cmp: ReturnType<typeof comparison> }) {
  if (!cmp.hasPrev) return <p className="text-xs text-gray-600 mt-1">ยังไม่มีรายการให้{cmp.rangeNote}</p>
  const pct = cmp.pct ?? 0
  const tone = pct > 0 ? 'text-emerald-700' : pct < 0 ? 'text-red-700' : 'text-gray-600'
  const arrow = pct > 0 ? '▲' : pct < 0 ? '▼' : '—'
  const sign = cmp.diff > 0 ? '+' : ''
  return (
    <p className={`text-xs mt-1 ${tone}`}>
      {arrow} {pct > 0 ? '+' : ''}{pct}% ({sign}{baht(cmp.diff)}) <span className="text-gray-600">{cmp.rangeNote}</span>
    </p>
  )
}

function Dot({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <i className={`inline-block w-2.5 h-2.5 rounded-sm shrink-0 ${className}`} />
      {children}
    </span>
  )
}

function Line({ label, value, strong, muted, rule }: { label: React.ReactNode; value: string; strong?: boolean; muted?: boolean; rule?: boolean }) {
  return (
    <div className={`flex justify-between gap-3 ${rule ? 'border-t border-pink-100 pt-1.5' : ''}`}>
      <dt className={muted ? 'text-gray-600' : strong ? 'text-ink font-semibold' : 'text-ink'}>{label}</dt>
      <dd className={`text-right whitespace-nowrap ${strong ? 'font-bold text-ink' : muted ? 'text-gray-600' : 'text-ink'}`}>{value}</dd>
    </div>
  )
}
