'use client'
import { useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { addDays, format } from 'date-fns'
import { th } from 'date-fns/locale'
import { ExternalLink, Camera, Link2, Check, MessageCircle } from 'lucide-react'
import Image from 'next/image'
import { BookingFormData } from '@/types'
import { CAMERAS, calcPrice, calcDeliveryFee, PROMPTPAY_NUMBER, PROMPTPAY_NAME, PROVINCIAL_SHIPPING_FEE, PROVINCIAL_SHIP_LEAD_DAYS, SHOP_MAP_URL, LINE_URL } from '@/lib/cameras'
import { generatePromptPayPayload } from '@/lib/promptpay'
import Button from './ui/Button'

const IG_DM = 'https://ig.me/m/miwvie_shop'

interface Props {
  bookingId: string
  form: BookingFormData
  // The saved booking's amount, when re-showing the slip from the status page.
  // The server priced it, so it wins over recalculating from today's table.
  totalAmount?: number
  // The saved rental price before discount, for the same reason: a booking made
  // before a price change must show the price it was booked at.
  price?: number
  // Hide the screenshot note and the IG / LINE / copy-link buttons.
  showActions?: boolean
  // The booking's secret link token. When present the customer gets a button to
  // copy their booking link, so the slip and QR can be reopened later.
  accessToken?: string
}

export default function ReceiptCard({ bookingId, form, totalAmount, price: storedPrice, showActions = true, accessToken }: Props) {
  const [qrDataUrl, setQrDataUrl] = useState<string>('')
  const [linkCopied, setLinkCopied] = useState(false)
  const [igMsgCopied, setIgMsgCopied] = useState(false)
  const receiptRef = useRef<HTMLDivElement>(null)

  const isProvincial = form.rentalArea === 'provincial'
  const camera = CAMERAS.find((c) => c.id === form.cameraId)
  const basePrice = valid(storedPrice) ?? (camera ? calcPrice(camera.priceGroup, form.durationHours) : 0)
  const discountAmount = form.discountAmount ?? 0
  const price = basePrice - discountAmount
  const deliveryFee = isProvincial ? PROVINCIAL_SHIPPING_FEE : calcDeliveryFee(form.pickupType, form.returnType)
  const total = valid(totalAmount) ?? price + deliveryFee
  const dateFmt = isProvincial ? 'd MMM yy' : 'd MMM yy HH:mm'

  // qrcode is imported statically: the lazy chunk it used to come from could
  // fail to load (a tab left open across a deploy), and the slip then showed
  // no QR and no account number at all.
  useEffect(() => {
    let cancelled = false
    QRCode.toDataURL(generatePromptPayPayload(PROMPTPAY_NUMBER, total), {
      width: 192,
      margin: 1,
      color: { dark: '#1a0818', light: '#ffffff' },
    })
      .then((url) => { if (!cancelled) setQrDataUrl(url) })
      .catch(() => { /* the number below still lets them pay */ })
    return () => { cancelled = true }
  }, [total])

  async function copyBookingLink() {
    const link = `${window.location.origin}/booking/${encodeURIComponent(bookingId)}?t=${encodeURIComponent(accessToken ?? '')}`
    try {
      await navigator.clipboard.writeText(link)
    } catch {
      // Clipboard blocked (some in-app browsers) — show the link in a prompt
      // so the customer can still copy it by hand. Nothing was copied for
      // them, so don't claim it was.
      window.prompt('คัดลอกลิงก์ใบจองนี้เก็บไว้', link)
      return
    }
    setLinkCopied(true)
    setTimeout(() => setLinkCopied(false), 2500)
  }

  // Instagram can't prefill a DM, so copy a message carrying the booking ID
  // (and link) and open the shop's DM; the customer just pastes and sends.
  // Start the copy and the open in the same tap — awaiting first would make
  // Safari treat window.open as a blocked popup.
  function openIGDM() {
    copyIGMessage()
    window.open(IG_DM, '_blank')
  }

  function copyIGMessage() {
    const link = accessToken
      ? `${window.location.origin}/booking/${encodeURIComponent(bookingId)}?t=${encodeURIComponent(accessToken)}`
      : ''
    const msg = [`ส่งสลิปใบจอง ${bookingId}`, link].filter(Boolean).join('\n')
    navigator.clipboard?.writeText(msg).then(
      () => { setIgMsgCopied(true); setTimeout(() => setIgMsgCopied(false), 6000) },
      () => { /* clipboard blocked: the DM still opens, they type the ID */ },
    )
  }

  return (
    <div className="w-full max-w-sm mx-auto">
      {/* Receipt card */}
      <div
        ref={receiptRef}
        className="rounded-2xl overflow-hidden bg-white shadow-xl shadow-pink-100 border border-pink-100"
      >
        {/* Header — logo + title */}
        <div className="flex flex-col items-center pt-5 pb-4 px-6 border-b border-dashed border-pink-200">
          <div className="p-[3px] rounded-full mb-2 drop-shadow-lg" style={{ background: 'linear-gradient(135deg, #8C2B3F, #A8475A, #D9B3B7, #8C2B3F)' }}>
            <Image
              src="/logo.png"
              alt="MIWVIE SHOP"
              width={72}
              height={72}
              className="rounded-full block"
            />
          </div>
          <p className="text-pink-400 text-[10px] uppercase tracking-[0.2em]">MIWVIE SHOP</p>
          <h2 className="text-gradient font-display text-xl font-bold leading-tight">ใบจองกล้อง</h2>
          <p className="text-gray-400 text-xs mt-0.5">{bookingId}</p>
        </div>

        {/* Booking details */}
        <div className="px-6 py-4 space-y-2 text-sm border-b border-dashed border-pink-200">
          <Row label="พื้นที่" value={isProvincial ? 'ต่างจังหวัด (ส่งพัสดุ)' : 'ในพื้นที่ มมส.'} />
          <Row label="กล้อง" value={camera?.name ?? String(form.cameraId)} highlight />
          {isProvincial && (
            <Row
              label="ร้านส่งพัสดุ"
              value={format(addDays(form.pickupDatetime, -PROVINCIAL_SHIP_LEAD_DAYS), dateFmt, { locale: th })}
            />
          )}
          <Row
            label={isProvincial ? 'พัสดุถึงมือ' : 'รับ'}
            value={format(form.pickupDatetime, dateFmt, { locale: th }) + (isProvincial ? '' : ' น.')}
          />
          <Row
            label={isProvincial ? 'ส่งคืน (ไปรษณีย์/ขนส่งเอกชน)' : 'คืน'}
            value={format(form.returnDatetime, dateFmt, { locale: th }) + (isProvincial ? ' ก่อน 12:00 น.' : ' น.')}
          />
          {isProvincial ? (
            <>
              <Row
                label="ที่อยู่จัดส่ง"
                value={`${form.shippingAddress} ต.${form.shippingSubdistrict} อ./เขต ${form.shippingDistrict} จ.${form.shippingProvince} ${form.shippingPostalCode}`}
              />
              <Row
                label="แจ้งเลขพัสดุภายใน"
                value={`เที่ยงวันที่ ${format(addDays(form.returnDatetime, 1), 'd MMM yy', { locale: th })}`}
              />
            </>
          ) : (
            (() => {
              const pu = form.pickupType === 'delivery' ? form.pickupAddress : ''
              const ru = form.returnType === 'delivery' ? form.returnAddress : ''
              if (pu && ru && pu === ru) return <AddressRow label="ที่อยู่จัดส่ง" value={pu} />
              return (
                <>
                  {pu && <AddressRow label="ที่อยู่รับ" value={pu} />}
                  {ru && <AddressRow label="ที่อยู่คืน" value={ru} />}
                </>
              )
            })()
          )}
          {form.customerName && <Row label="ชื่อ" value={form.customerName} />}
          {!isProvincial && (form.pickupType === 'self' || form.returnType === 'self') && (
            <a
              href={SHOP_MAP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="block text-right text-xs text-pink font-semibold hover:underline pt-1"
            >
              📍 แผนที่จุดรับ-คืน หอพักเมธาเรสสิเดนท์ 3 →
            </a>
          )}
        </div>

        {/* Amount */}
        <div className="px-6 py-3 border-b border-dashed border-pink-200">
          {(deliveryFee > 0 || discountAmount > 0) && (
            <Row label="ค่าเช่า" value={`${basePrice.toLocaleString()} ฿`} />
          )}
          {discountAmount > 0 && (
            <Row label={form.discountCode ? `ส่วนลด 10% (${form.discountCode})` : 'ส่วนลด 10%'} value={`-${discountAmount.toLocaleString()} ฿`} highlight accent="emerald" />
          )}
          {deliveryFee > 0 && (
            <Row label={isProvincial ? 'ค่าส่ง (ขาไป)' : 'ค่าจัดส่ง'} value={`+${deliveryFee} ฿`} />
          )}
          <div className="flex justify-between items-baseline mt-1">
            <span className="text-gray-800 font-bold text-sm">ยอดชำระ</span>
            <span className="text-gold font-bold text-2xl">{total.toLocaleString()} ฿</span>
          </div>
        </div>

        {/* PromptPay QR — compact horizontal layout (same size as before), with a
            Thai QR Payment header on the QR so customers recognise it as a
            bank-app QR. The number and name show even before the QR renders. */}
        <div className="px-6 py-4 flex items-center gap-4 border-b border-dashed border-pink-200">
          <div className="shrink-0 rounded-xl overflow-hidden bg-white border border-[#113566]/25">
            <div className="bg-[#113566] text-white text-center py-0.5 text-[8px] font-bold tracking-[0.12em]">
              THAI QR
            </div>
            <div className="p-1.5">
              {qrDataUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qrDataUrl} alt="QR พร้อมเพย์" className="w-24 h-24" />
              ) : (
                <div className="w-24 h-24" />
              )}
            </div>
          </div>
          <div className="space-y-0.5 min-w-0">
            <p className="text-gray-500 text-[11px]">สแกนจ่ายผ่าน</p>
            <p className="text-base font-extrabold leading-tight tracking-tight" aria-label="PromptPay พร้อมเพย์">
              <span className="text-[#113566]">Prompt</span><span className="text-[#1C9AD6]">Pay</span>
              <span className="text-gray-400 text-[10px] font-normal ml-1">พร้อมเพย์</span>
            </p>
            <p className="text-pink text-sm font-semibold">{formatPromptPay(PROMPTPAY_NUMBER)}</p>
            <p className="text-gray-700 text-xs">ชื่อบัญชี {PROMPTPAY_NAME}</p>
            <p className="text-gray-400 text-[10px]">ยอด {total.toLocaleString()} บาท</p>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3 text-center">
          <p className="text-gray-500 text-xs">ส่งสลิปมาที่ IG หรือ LINE</p>
          <p className="text-pink text-sm font-semibold">
            <a
              href={IG_DM}
              target="_blank"
              rel="noopener noreferrer"
              onClick={copyIGMessage}
              className="underline underline-offset-2"
            >
              IG @miwvie_shop
            </a>
            {' · '}
            <a href={LINE_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">LINE ร้าน</a>
          </p>
          <p className="text-gray-400 text-[10px] mt-0.5">เพื่อยืนยันการจอง</p>
        </div>
      </div>

      {/* Action buttons */}
      {showActions && (
      <div className="flex flex-col gap-3 mt-4">
        {/* Screenshot instruction */}
        <div className="rounded-xl p-4 flex items-start gap-3" style={{ background: 'rgba(140,43,63,0.06)', border: '1px solid rgba(140,43,63,0.2)' }}>
          <Camera size={20} className="text-gold shrink-0 mt-0.5" />
          <div>
            <p className="text-gold font-semibold text-sm mb-0.5">แคปหน้าจอใบจองนี้</p>
            <p className="text-gray-500 text-xs leading-relaxed">ส่งรูปพร้อมสลิปการโอนเงินมาที่ IG หรือ LINE เพื่อยืนยันการจอง</p>
          </div>
        </div>
        <Button onClick={openIGDM} variant="primary" fullWidth>
          <ExternalLink size={16} />
          ส่งสลิปทาง IG @miwvie_shop
        </Button>
        <p className="text-gray-400 text-[11px] text-center -mt-1.5">
          {igMsgCopied
            ? 'คัดลอกเลขใบจองแล้ว วางในแชท IG พร้อมแนบสลิป'
            : `ระบบจะคัดลอกเลขใบจอง ${bookingId} ไว้ให้วางในแชท`}
        </p>
        <a
          href={LINE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-center gap-2 w-full rounded-xl px-6 py-3 font-medium text-white transition-all active:scale-95 hover:brightness-95"
          style={{ background: '#06C755' }}
        >
          <MessageCircle size={16} />
          ส่งสลิปทาง LINE
        </a>
        {accessToken && (
          <div>
            <Button onClick={copyBookingLink} variant="outline" fullWidth>
              {linkCopied ? <Check size={16} /> : <Link2 size={16} />}
              {linkCopied ? 'คัดลอกลิงก์แล้ว' : 'คัดลอกลิงก์ใบจอง'}
            </Button>
            <p className="text-gray-400 text-[11px] text-center mt-1.5">
              เก็บลิงก์ไว้เปิดดูใบจองและ QR ได้ภายหลัง
            </p>
          </div>
        )}
      </div>
      )}
    </div>
  )
}

function Row({
  label,
  value,
  highlight,
  accent,
}: {
  label: string
  value: string
  highlight?: boolean
  accent?: 'emerald'
}) {
  return (
    <div className="flex justify-between gap-2">
      <span className={`shrink-0 text-sm ${accent === 'emerald' ? 'text-emerald-500' : 'text-gray-500'}`}>{label}</span>
      <span className={`text-right text-sm ${accent === 'emerald' ? 'text-emerald-500 font-semibold' : highlight ? 'text-gray-800 font-semibold' : 'text-gray-700'}`}>
        {value}
      </span>
    </div>
  )
}

function AddressRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-sm text-gray-500">{label}</span>
      <span className="text-sm text-gray-700 whitespace-pre-wrap break-words">{value}</span>
    </div>
  )
}

// A stored amount we can trust (old rows may be blank → NaN)
function valid(n: number | undefined): number | undefined {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined
}

// 0981016683 -> 098-101-6683 so the number is easy to type into a bank app.
// Anything that isn't a 10-digit phone number (e.g. a national ID) is shown as is.
function formatPromptPay(n: string) {
  const d = n.replace(/\D/g, '')
  return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}` : n
}
