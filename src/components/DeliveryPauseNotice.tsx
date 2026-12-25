'use client'
import { useEffect, useState } from 'react'
import { DELIVERY_PAUSE } from '@/lib/cameras'

// Shown until the pause is over, then disappears by itself. Decided after
// mount because the page is prerendered and the build time isn't "now".
export default function DeliveryPauseNotice({ className = '' }: { className?: string }) {
  const [show, setShow] = useState(false)
  useEffect(() => setShow(Date.now() < DELIVERY_PAUSE.end), [])
  if (!show) return null
  return (
    <p role="note" className={`rounded-xl bg-[#FBF3E2] text-[#6F5220] px-4 py-3 text-sm leading-snug ${className}`}>
      งดบริการส่ง-รับถึงที่ในเขต มมส. วันที่ {DELIVERY_PAUSE.label} รับ-คืนเองที่ร้านได้ตามปกติ
    </p>
  )
}
